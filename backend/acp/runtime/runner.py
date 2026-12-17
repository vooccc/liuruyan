"""AcpRoleAgent —— 与柳如烟 `Agent.chat()` 契约完全兼容的 ACP 角色执行器。

设计目标：
- 单聊（`backend/main.py`）和议事厅（`backend/routes/social_collab_routes.py`）只需调用
  `agent.chat(...)`，即可透明驱动 Antigravity / Claude Code / Codex / Gemini CLI。
- 原生模式零风控：
  - 绝不注入柳如烟 SOUL/GENOME/PERSONALITY/情感/记忆系统提示词。
  - 若用户在角色卡配置了「工作职责（instructions）」，仅在新 ACP 会话首轮用户消息中附带
    一段简洁 `<role_brief>`，不篡改 CLI 官方系统提示词。
- 上下文智能增量：
  - 单聊复用同一原生 ACP 会话，每轮只发本轮新消息（支持原生图片附件）。
  - 议事厅依次发言自动抽取「本角色上次发言之后」的新增他人观点，盲答与泳道追问严格隔离。
  - 冷恢复失败或 Gemini CLI 重建时自动补发一次精简历史移交。
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import logging
import mimetypes
import os
import re
import time
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Sequence, Tuple

from .accounts import DEFAULT_ACCOUNT_ID, get_account_profile, normalize_account_id
from .client import TurnChannel
from .engines import get_engine_spec
from .pool import AcpAuthRequiredError, AcpEngineUnavailableError, ManagedAcpSession, get_acp_host_pool
from .translator import AcpTurnEventTranslator, extract_config_catalog

logger = logging.getLogger(__name__)

# 附件路径提取（兼容 main.py 与 collab 注入的附件脚注）
_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
_MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MiB
_MAX_HANDOFF_CHARS = 24000
_TURN_HARD_TIMEOUT_SEC = 1800.0  # 30 分钟硬上限（不含人类审批等待时长）


def _extract_plain_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: List[str] = []
        for blk in content:
            if isinstance(blk, dict) and blk.get("type") == "text":
                t = blk.get("text")
                if isinstance(t, str) and t.strip():
                    parts.append(t.strip())
        return "\n".join(parts).strip()
    return ""


def _build_history_excerpt(
    entries: Sequence[Dict[str, Any]],
    *,
    max_chars: int = _MAX_HANDOFF_CHARS,
) -> str:
    """将对话历史整理为紧凑可读的移交文本（保留最新内容，超出预算截断较早轮次）。"""
    lines: List[str] = []
    for item in entries:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "")
        text = _extract_plain_text(item.get("content"))
        if not text:
            continue
        if role == "assistant":
            lines.append(f"[你之前的回复]\n{text}")
        elif role == "user":
            lines.append(text)
    if not lines:
        return ""

    # 从后往前收集，确保保留最近上下文
    kept: List[str] = []
    total = 0
    for line in reversed(lines):
        if total + len(line) + 2 > max_chars and kept:
            break
        kept.append(line)
        total += len(line) + 2
    kept.reverse()
    return "\n\n".join(kept)


def _extract_unseen_collab_delta(
    conversation_history: Optional[Sequence[Dict[str, Any]]],
    current_user_message: str,
) -> str:
    """在已热命中/恢复的议事厅 ACP 会话中，只提取「本角色上次发言之后」的新增他人消息。

    数学依据：经 `_project_collab_history_for_agent` 投影后，当前角色自己的发言是仅有的
    `role == 'assistant'` 记录；其后所有 `role == 'user'` 记录正是本角色尚未见过的增量上下文。
    """
    if not conversation_history:
        return ""
    last_self_idx = -1
    for idx, entry in enumerate(conversation_history):
        if isinstance(entry, dict) and entry.get("role") == "assistant":
            last_self_idx = idx

    unseen = list(conversation_history[last_self_idx + 1 :])
    if not unseen:
        return ""

    # 避免末尾与 current_user_message 重复
    norm_cur = current_user_message.strip()
    filtered: List[Dict[str, Any]] = []
    for entry in unseen:
        if not isinstance(entry, dict):
            continue
        txt = _extract_plain_text(entry.get("content"))
        if not txt:
            continue
        if txt == norm_cur or norm_cur.startswith(txt):
            continue
        filtered.append(entry)

    return _build_history_excerpt(filtered, max_chars=12000)


def _build_prompt_blocks(
    text: str,
    *,
    attachments: Optional[Sequence[str]] = None,
    supports_image: bool = False,
) -> List[Any]:
    """构造标准 ACP Prompt ContentBlock 列表（纯文本 + 可选原生图片块）。"""
    from acp.schema import ImageContentBlock, TextContentBlock

    blocks: List[Any] = [TextContentBlock(type="text", text=text)]
    if not supports_image or not attachments:
        return blocks

    for raw_path in attachments:
        if not isinstance(raw_path, str) or not raw_path.strip():
            continue
        p = Path(raw_path.strip())
        if p.suffix.lower() not in _IMAGE_EXTS or not p.is_file():
            continue
        try:
            size = p.stat().st_size
            if size <= 0 or size > _MAX_IMAGE_BYTES:
                continue
            mime, _ = mimetypes.guess_type(str(p))
            mime = mime or "image/png"
            b64 = base64.b64encode(p.read_bytes()).decode("ascii")
            blocks.append(ImageContentBlock(type="image", data=b64, mime_type=mime))
        except Exception as exc:  # noqa: BLE001
            logger.debug("[ACP-RUNNER] skip image attachment %s: %s", raw_path, exc)
    return blocks


def _resolve_cwd_and_permission(role_permission_mode: Optional[str]) -> Tuple[str, str]:
    """从柳如烟现有 ContextVar 读取当前工作目录（含议事厅 Worktree 沙箱）与执行权限档位。"""
    cwd = ""
    try:
        from backend.tools.builtin.file_tools import _current_working_directory_var
        cwd = _current_working_directory_var.get() or ""
    except Exception:
        cwd = ""
    if not cwd:
        cwd = os.getcwd()

    perm = "auto"
    try:
        from backend.tools.defense.permission_gate import get_execution_permission_mode
        perm = get_execution_permission_mode()
    except Exception:
        perm = "auto"

    # 若角色显式限定了更严格的默认权限（例如专属只读审校角色），尊重更严档位
    rank = {"readonly": 0, "confirm": 1, "auto": 2}
    if role_permission_mode in rank and rank[role_permission_mode] < rank.get(perm, 2):
        perm = role_permission_mode

    return cwd, perm


async def _load_saved_binding(session_id: Optional[str], agent_id: str) -> Dict[str, Any]:
    if not session_id:
        return {}
    try:
        from backend.session import get_session_manager
        sess = await get_session_manager().get_session(session_id)
        if not sess or not isinstance(sess.metadata, dict):
            return {}
        bindings = sess.metadata.get("acp_bindings")
        if isinstance(bindings, dict) and isinstance(bindings.get(agent_id), dict):
            return dict(bindings[agent_id])
    except Exception:
        pass
    return {}


async def _save_binding(session_id: Optional[str], agent_id: str, binding: Dict[str, Any]) -> None:
    if not session_id:
        return
    try:
        from backend.session import get_session_manager
        sess = await get_session_manager().get_session(session_id)
        if not sess:
            return
        if not isinstance(sess.metadata, dict):
            sess.metadata = {}
        bindings = sess.metadata.setdefault("acp_bindings", {})
        if isinstance(bindings, dict):
            bindings[agent_id] = binding
            sess.save_meta()
    except Exception as exc:  # noqa: BLE001
        logger.debug("[ACP-RUNNER] save binding failed sid=%s agent=%s: %s", session_id, agent_id, exc)


class AcpRoleAgent:
    """代表一个基于官方 ACP CLI 的工作角色（单聊 & 议事厅通用）。"""

    is_acp: bool = True

    def __init__(self, agent_id: str, meta: Dict[str, Any]) -> None:
        self.agent_id = agent_id
        self.meta = meta
        rt = meta.get("runtime") if isinstance(meta.get("runtime"), dict) else {}
        self.engine_id: str = str(rt.get("engine") or "")
        self.account_id: str = normalize_account_id(rt.get("account_id"))
        self.default_model: Optional[str] = rt.get("model") or None
        self.default_thought_level: Optional[str] = rt.get("thought_level") or None
        self.role_permission_mode: Optional[str] = rt.get("permission_mode") or None
        self.instructions: str = str(rt.get("instructions") or "").strip()
        self.include_default_customizations: bool = bool(rt.get("include_default_customizations", False))
        self.last_resolved_model: Optional[str] = self.default_model

    @property
    def active_model(self) -> Optional[str]:
        return self.last_resolved_model or self.default_model or f"acp:{self.engine_id}"

    @property
    def display_model_label(self) -> str:
        spec = get_engine_spec(self.engine_id)
        engine_label = spec.name if spec else self.engine_id
        model = self.last_resolved_model or self.default_model
        if model and model != "default":
            return f"{engine_label} · {model}"
        return f"{engine_label} (ACP)"

    def trigger_refine_for_turn(self, *args: Any, **kwargs: Any) -> None:  # noqa: ARG002
        """ACP 角色不走柳如烟记忆提炼管道，保持空操作兼容 `main.py` 尾钩。"""
        return None

    def _compose_turn_prompt(
        self,
        *,
        user_message: str,
        managed: ManagedAcpSession,
        conversation_history: Optional[Sequence[Dict[str, Any]]],
        collab_mode: Optional[str],
        already_briefed: bool,
    ) -> str:
        """按场景拼装最干净、最低干扰的用户输入（绝不触碰官方系统提示词）。"""
        sections: List[str] = []

        # 1. 新会话首轮：若用户配置了职责说明（Antumi 风格），或首次进议事厅，附简洁工作说明
        need_brief = managed.is_fresh or not already_briefed
        if need_brief:
            brief_lines: List[str] = []
            if self.instructions:
                brief_lines.append(self.instructions)
            if collab_mode:
                brief_lines.append(
                    "你当前正在参与多人协作讨论。以下带「某角色说：」前缀的内容是其他参与者的发言，请基于你的专业能力直接作答或动手执行，无需客套或角色扮演。"
                )
            if brief_lines:
                sections.append("<role_brief>\n" + "\n".join(brief_lines) + "\n</role_brief>")

        # 2. 上下文衔接
        if collab_mode == "blind_parallel":
            # 盲答模式：严禁带入同波他人回复；仅冷恢复时如有更早历史才移交
            if managed.needs_handoff and conversation_history:
                excerpt = _build_history_excerpt(conversation_history)
                if excerpt:
                    sections.append(f"<prior_context>\n{excerpt}\n</prior_context>")
        elif collab_mode in ("sequential", "lane"):
            if managed.is_fresh and conversation_history:
                excerpt = _build_history_excerpt(conversation_history)
                if excerpt:
                    sections.append(f"<prior_discussion>\n{excerpt}\n</prior_discussion>")
            elif not managed.is_fresh and conversation_history:
                delta = _extract_unseen_collab_delta(conversation_history, user_message)
                if delta:
                    sections.append(f"<new_messages_since_your_last_turn>\n{delta}\n</new_messages_since_your_last_turn>")
        else:
            # 单聊模式：仅在冷恢复失败/重建时补发精简历史移交，常规热/恢复会话只发本轮新消息
            if managed.needs_handoff and conversation_history:
                # 排除末尾重复的当前 user 消息
                prior = list(conversation_history)
                if prior and isinstance(prior[-1], dict) and prior[-1].get("role") == "user":
                    if _extract_plain_text(prior[-1].get("content")) == user_message.strip():
                        prior = prior[:-1]
                excerpt = _build_history_excerpt(prior)
                if excerpt:
                    sections.append(f"<previous_conversation>\n{excerpt}\n</previous_conversation>")

        sections.append(user_message)
        return "\n\n".join(s for s in sections if s)

    async def chat(
        self,
        user_message: str,
        stream: bool = True,  # noqa: ARG002
        session_id: Optional[str] = None,
        conversation_history: Optional[List[Dict[str, Any]]] = None,
        system_extra: Optional[str] = None,  # noqa: ARG002  故意忽略柳如烟人设/社交提示
        requested_model: Optional[str] = None,
        requested_thought_level: Optional[str] = None,
        collab_mode: Optional[str] = None,
        attachments: Optional[Sequence[str]] = None,
        **kwargs: Any,  # noqa: ARG002
    ) -> AsyncIterator[Dict[str, Any]]:
        """执行一轮 ACP 原生对话并产出柳如烟标准运行时事件流。"""
        spec = get_engine_spec(self.engine_id)
        if spec is None:
            raise AcpEngineUnavailableError(f"角色 `{self.meta.get('name', self.agent_id)}` 绑定的 ACP 引擎 `{self.engine_id}` 不存在。")

        lry_sid = session_id or f"ephemeral_{self.agent_id}"
        cwd, perm_mode = _resolve_cwd_and_permission(self.role_permission_mode)
        saved_binding = await _load_saved_binding(session_id, self.agent_id)
        saved_account_id = normalize_account_id(saved_binding.get("account_id"))
        saved_acp_sid = (
            saved_binding.get("acp_session_id")
            if saved_binding.get("engine") == self.engine_id
            and saved_account_id == self.account_id
            and (not saved_binding.get("cwd") or os.path.abspath(str(saved_binding["cwd"])) == os.path.abspath(cwd))
            else None
        )

        pool = get_acp_host_pool()
        sem = pool.get_engine_semaphore(self.engine_id)
        effective_model = requested_model or self.default_model
        effective_thought = requested_thought_level or self.default_thought_level

        async with sem:
            try:
                managed = await pool.acquire_session(
                    engine_id=self.engine_id,
                    lry_session_id=lry_sid,
                    agent_id=self.agent_id,
                    cwd=cwd,
                    account_id=self.account_id,
                    saved_acp_session_id=saved_acp_sid,
                    include_default_customizations=self.include_default_customizations,
                    use_sandbox=(perm_mode == "readonly" and spec.supports_sandbox_flag),
                )
            except AcpAuthRequiredError as auth_err:
                acc_prof = get_account_profile(spec.id, self.account_id)
                acc_tag = (
                    f"（账号：{acc_prof.label}）"
                    if (acc_prof and not acc_prof.is_default)
                    else ""
                )
                notice = (
                    f"{spec.name}{acc_tag} 尚未完成官方登录。请前往「设置 → ACP」点击对应账号的「官方登录」，登录完成后重试。\n"
                    f"原始提示：{auth_err.raw_message}"
                )
                yield {
                    "type": "system_notice",
                    "kind": "acp_auth_required",
                    "content": notice,
                    "payload": {
                        "engine_id": spec.id,
                        "engine_name": spec.name,
                        "account_id": self.account_id,
                        "login_hint": spec.login_hint,
                    },
                }
                raise RuntimeError(notice) from auth_err

            async with managed.lock:
                await pool.apply_session_preferences(
                    managed,
                    model=effective_model,
                    thought_level=effective_thought,
                    lry_permission_mode=perm_mode,
                )
                self.last_resolved_model = managed.applied_model or effective_model or self.default_model

                prompt_text = self._compose_turn_prompt(
                    user_message=user_message,
                    managed=managed,
                    conversation_history=conversation_history,
                    collab_mode=collab_mode,
                    already_briefed=bool(saved_binding.get("briefed")) and not managed.is_fresh,
                )
                prompt_blocks = _build_prompt_blocks(
                    prompt_text,
                    attachments=attachments,
                    supports_image=bool(managed.host.capabilities.get("image")),
                )

                channel = TurnChannel(
                    acp_session_id=managed.acp_session_id,
                    lry_session_id=session_id,
                    agent_id=self.agent_id,
                    permission_mode=perm_mode,
                    cwd=cwd,
                    on_config_options=lambda upd: _refresh_catalog_inplace(managed, upd),
                )
                managed.host.client.register_turn(channel)
                managed.active_channel = channel
                translator = AcpTurnEventTranslator()

                async def _run_prompt_rpc() -> None:
                    try:
                        await managed.host.conn.prompt(
                            prompt=prompt_blocks,
                            session_id=managed.acp_session_id,
                        )
                        await channel.queue.put(("done", None))
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        await channel.queue.put(("error", exc))

                prompt_task = asyncio.create_task(_run_prompt_rpc())
                turn_started = time.monotonic()

                try:
                    while True:
                        # 审批等待期间免超时，其余按硬上限保护
                        effective_elapsed = (time.monotonic() - turn_started) - channel.approval_wait_seconds
                        remaining = max(1.0, _TURN_HARD_TIMEOUT_SEC - effective_elapsed)
                        try:
                            kind, item = await asyncio.wait_for(
                                channel.queue.get(),
                                timeout=min(5.0, remaining) if channel.in_approval else remaining,
                            )
                        except asyncio.TimeoutError:
                            if channel.in_approval:
                                continue
                            with contextlib.suppress(Exception):
                                await pool.cancel_turn(lry_sid, self.agent_id)
                            raise TimeoutError(f"ACP 角色 `{spec.name}` 响应超时（>{int(_TURN_HARD_TIMEOUT_SEC)}s）")

                        if kind == "done":
                            break
                        if kind == "error":
                            raise item
                        if kind == "steer_notice":
                            yield {
                                "type": "system_notice",
                                "kind": "acp_steer",
                                "content": f"已插话引导：{item}",
                                "payload": {
                                    "message": str(item),
                                    "engine_id": spec.id,
                                },
                            }
                            continue
                        if kind == "steer_error":
                            yield {
                                "type": "system_notice",
                                "kind": "acp_steer_error",
                                "content": f"插话未能送达：{item}",
                                "payload": {
                                    "error": str(item),
                                    "engine_id": spec.id,
                                },
                            }
                            continue
                        if kind == "update":
                            for ev in translator.translate(item):
                                yield ev

                    for ev in translator.finalize_pending_tools():
                        yield ev

                    managed.last_used_at = time.monotonic()
                    managed.host.last_used_at = managed.last_used_at
                    managed.is_fresh = False
                    managed.needs_handoff = False

                    await _save_binding(
                        session_id,
                        self.agent_id,
                        {
                            "engine": self.engine_id,
                            "account_id": self.account_id,
                            "acp_session_id": managed.acp_session_id,
                            "cwd": managed.cwd,
                            "model": managed.applied_model,
                            "thought_level": managed.applied_thought_level,
                            "briefed": True,
                            "updated_at": time.time(),
                        },
                    )
                except asyncio.CancelledError:
                    # 收到用户停止 / 前端断开 → 立即发 ACP session/cancel 并重新抛出，让外层 persist_if_needed 写盘
                    with contextlib.suppress(Exception):
                        await asyncio.shield(pool.cancel_turn(lry_sid, self.agent_id))
                    raise
                finally:
                    if managed.active_channel is channel:
                        managed.active_channel = None
                    managed.host.client.unregister_turn(channel)
                    if not prompt_task.done():
                        prompt_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await prompt_task
                    for st in list(managed.steer_tasks):
                        if not st.done():
                            st.cancel()
                            with contextlib.suppress(asyncio.CancelledError, Exception):
                                await st
                    managed.steer_tasks.clear()


def _refresh_catalog_inplace(managed: ManagedAcpSession, update: Any) -> None:
    updated = extract_config_catalog(update)
    if updated.models or updated.thought_levels or updated.modes:
        if updated.models:
            managed.catalog.models = updated.models
            managed.catalog.model_config_id = updated.model_config_id or managed.catalog.model_config_id
            managed.catalog.current_model = updated.current_model or managed.catalog.current_model
        if updated.thought_levels:
            managed.catalog.thought_levels = updated.thought_levels
            managed.catalog.thought_config_id = updated.thought_config_id or managed.catalog.thought_config_id
            managed.catalog.current_thought_level = updated.current_thought_level or managed.catalog.current_thought_level
        if updated.modes:
            managed.catalog.modes = updated.modes
            managed.catalog.mode_config_id = updated.mode_config_id or managed.catalog.mode_config_id
            managed.catalog.current_mode = updated.current_mode or managed.catalog.current_mode
