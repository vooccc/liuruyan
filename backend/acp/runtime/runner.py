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
import json
import logging
import mimetypes
import os
import re
import time
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional, Sequence, Tuple

from .accounts import DEFAULT_ACCOUNT_ID, get_account_profile, normalize_account_id
from .client import TurnChannel
from .engines import (
    clear_account_verification_required,
    extract_latest_agy_validation_url,
    extract_validation_url_from_text,
    get_engine_spec,
    record_account_verification_required,
)
from .pool import (
    AcpAuthRequiredError,
    AcpEngineUnavailableError,
    ManagedAcpSession,
    get_acp_host_pool,
    is_session_not_found_error,
)
from .translator import (
    AcpTurnEventTranslator,
    extract_acp_turn_usage_entries,
    extract_config_catalog,
)

logger = logging.getLogger(__name__)

# 附件路径提取（兼容 main.py 与 collab 注入的附件脚注）
_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif"})
_MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MiB
_MAX_HANDOFF_CHARS = 24000
_TURN_HARD_TIMEOUT_SEC = 1800.0  # 30 分钟硬上限（不含人类审批等待时长）
_AGY_VERIFICATION_TEXT_RE = re.compile(
    r"^(?:⚠️?|error[:\s]*)?\s*(?:verification required|verify your account(?:\s+to\s+continue)?\.?|permission_denied.*verify your account)",
    re.IGNORECASE,
)


def _is_agy_verification_error_text(text: str) -> bool:
    cleaned = (text or "").strip()
    if not cleaned or len(cleaned) > 320:
        return False
    return bool(_AGY_VERIFICATION_TEXT_RE.search(cleaned))


def _is_agy_verification_exception(exc: BaseException) -> bool:
    parts = [str(exc or "")]
    data = getattr(exc, "data", None)
    if data is not None:
        parts.append(str(data))
    low = " ".join(parts).lower()
    return any(
        marker in low
        for marker in ("verification required", "verify your account", "validation_required")
    )


def _extract_validation_url_from_exc(exc: BaseException) -> Optional[str]:
    data = getattr(exc, "data", None)
    if data is not None:
        try:
            blob = data if isinstance(data, str) else repr(data)
            url = extract_validation_url_from_text(blob.replace("'", '"'))
            if url:
                return url
        except Exception:
            pass
    return extract_validation_url_from_text(str(exc or ""))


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


def _sync_acp_todo_event(
    ev: Dict[str, Any],
    *,
    session_id: Optional[str],
    agent_id: str,
    pending_merge_by_call: Dict[str, bool],
) -> bool:
    """将 ACP 翻译产出的 `todo_write` 事件同步到柳如烟 `TaskManager` 并回填权威任务视图。

    返回值表示本事件是否实际写入了 `TaskManager`（供轮次结束 `close_stale_tasks` 兜底判断是否需要收口）。
    """
    if ev.get("name") != "todo_write":
        return False

    ev_type = ev.get("type")
    tc_id = str(ev.get("tool_use_id") or ev.get("id") or "")
    if ev_type == "tool_call":
        inp = ev.get("input")
        if tc_id and isinstance(inp, dict) and inp.get("merge") is True:
            pending_merge_by_call[tc_id] = True
        return False

    if ev_type != "tool_result":
        return False

    merge = pending_merge_by_call.pop(tc_id, False) if tc_id else False
    if not session_id:
        return False

    raw_res = ev.get("result")
    if not isinstance(raw_res, str) or not raw_res.lstrip().startswith("{"):
        return False
    try:
        parsed = json.loads(raw_res)
    except Exception:
        return False
    if not isinstance(parsed, dict) or parsed.get("success") is not True:
        return False
    raw_todos = parsed.get("todos")
    if not isinstance(raw_todos, list):
        return False

    try:
        from backend.tools.builtin.task_tools import (
            _compact_todo_view,
            _emit_tasks_changed,
            get_task_manager,
        )

        result_tasks, summary = get_task_manager().replace_todos(
            raw_todos,
            session_id=session_id,
            agent_id=agent_id,
            merge=merge,
        )
        _emit_tasks_changed(
            "sync",
            session_id=session_id,
            agent_id=agent_id,
        )
        ev["result"] = json.dumps(
            {
                "success": True,
                "summary": summary,
                "todos": [
                    _compact_todo_view(t, idx)
                    for idx, t in enumerate(result_tasks)
                ],
            },
            ensure_ascii=False,
        )
        return True
    except Exception as exc:  # noqa: BLE001
        logger.warning(
            "[ACP-RUNNER] sync todo_write to TaskManager failed sid=%s agent=%s: %s",
            session_id,
            agent_id,
            exc,
        )
        return False


async def _evict_stale_managed_session(
    pool: Any,
    lry_sid: str,
    agent_id: str,
    managed: ManagedAcpSession,
) -> None:
    """安全驱逐已在上游失效的热缓存会话（不影响并发创建的新会话，也不再调远端 close）。"""
    release = getattr(pool, "release_session", None)
    if release is None:
        return
    try:
        await release(
            lry_sid,
            agent_id,
            expected_session=managed,
            notify_remote=False,
        )
    except Exception as exc:  # noqa: BLE001
        logger.debug("[ACP-RUNNER] evict stale session failed sid=%s agent=%s: %s", lry_sid, agent_id, exc)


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
        recovery_context: Optional[str] = None,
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

        # 1b. 自主协作冷恢复防丢背景：仅当会话全新重建/移交且本轮增量消息尚未包含静态上下文时补注
        if (
            recovery_context
            and (managed.is_fresh or managed.needs_handoff)
            and recovery_context not in user_message
            and "<collab_task_context>" not in user_message
        ):
            sections.append(recovery_context)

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
        saved_binding: Optional[Dict[str, Any]] = None,
        on_save_binding: Optional[Any] = None,
        recovery_context: Optional[str] = None,
        **kwargs: Any,  # noqa: ARG002
    ) -> AsyncIterator[Dict[str, Any]]:
        """执行一轮 ACP 原生对话并产出柳如烟标准运行时事件流。"""
        spec = get_engine_spec(self.engine_id)
        if spec is None:
            raise AcpEngineUnavailableError(f"角色 `{self.meta.get('name', self.agent_id)}` 绑定的 ACP 引擎 `{self.engine_id}` 不存在。")

        lry_sid = session_id or f"ephemeral_{self.agent_id}"
        cwd, perm_mode = _resolve_cwd_and_permission(self.role_permission_mode)
        resolved_saved_binding = (
            dict(saved_binding)
            if isinstance(saved_binding, dict)
            else await _load_saved_binding(session_id, self.agent_id)
        )
        saved_account_id = normalize_account_id(resolved_saved_binding.get("account_id"))
        saved_acp_sid = (
            resolved_saved_binding.get("acp_session_id")
            if resolved_saved_binding.get("engine") == self.engine_id
            and saved_account_id == self.account_id
            and (not resolved_saved_binding.get("cwd") or os.path.abspath(str(resolved_saved_binding["cwd"])) == os.path.abspath(cwd))
            else None
        )
        # 同一对话中途手动切换账号/工作目录时，目标账号上不存在旧 ACP 会话，需向新会话移交近期历史
        switched_session_context = bool(resolved_saved_binding.get("acp_session_id")) and saved_acp_sid is None

        pool = get_acp_host_pool()
        sem = pool.get_engine_semaphore(self.engine_id)
        effective_model = requested_model or self.default_model
        effective_thought = requested_thought_level or self.default_thought_level

        async with sem:
            retried_cold_restore = False
            retried_fresh_session = False
            emitted_recovery_notice = False
            acquire_saved_sid = saved_acp_sid
            force_new_session = False

            while True:
                try:
                    managed = await pool.acquire_session(
                        engine_id=self.engine_id,
                        lry_session_id=lry_sid,
                        agent_id=self.agent_id,
                        cwd=cwd,
                        account_id=self.account_id,
                        saved_acp_session_id=acquire_saved_sid,
                        include_default_customizations=self.include_default_customizations,
                        use_sandbox=(perm_mode == "readonly" and spec.supports_sandbox_flag),
                        force_new=force_new_session,
                    )
                    if switched_session_context and managed.is_fresh:
                        managed.needs_handoff = True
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

                retry_action: Optional[str] = None
                stale_sid = managed.acp_session_id

                async with managed.lock:
                    seed_fn = getattr(managed.host.conn, "seed_thread_usage_baseline", None)
                    if (
                        callable(seed_fn)
                        and not managed.is_fresh
                        and isinstance(resolved_saved_binding.get("codex_total_tokens"), dict)
                    ):
                        seed_fn(managed.acp_session_id, resolved_saved_binding["codex_total_tokens"])
                    await pool.apply_session_preferences(
                        managed,
                        model=effective_model,
                        thought_level=effective_thought,
                        lry_permission_mode=perm_mode,
                    )
                    self.last_resolved_model = managed.applied_model or effective_model or self.default_model

                    if (
                        (retried_cold_restore or retried_fresh_session)
                        and managed.needs_handoff
                        and not emitted_recovery_notice
                    ):
                        emitted_recovery_notice = True
                        yield {
                            "type": "system_notice",
                            "kind": "acp_session_recovered",
                            "content": "原 ACP 会话已失效，已自动重建会话并移交近期上下文继续回复。",
                            "payload": {
                                "engine_id": spec.id,
                                "previous_session_id": acquire_saved_sid,
                                "new_session_id": managed.acp_session_id,
                            },
                        }

                    prompt_text = self._compose_turn_prompt(
                        user_message=user_message,
                        managed=managed,
                        conversation_history=conversation_history,
                        collab_mode=collab_mode,
                        already_briefed=bool(resolved_saved_binding.get("briefed")) and not managed.is_fresh,
                        recovery_context=recovery_context,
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

                    async def _run_prompt_rpc() -> Any:
                        try:
                            resp = await managed.host.conn.prompt(
                                prompt=prompt_blocks,
                                session_id=managed.acp_session_id,
                            )
                            await channel.queue.put(("done", resp))
                            return resp
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:  # noqa: BLE001
                            await channel.queue.put(("error", exc))
                            return None

                    from backend.llm_stream_utils import UsageSettler

                    usage_settler = UsageSettler()
                    deferred_collab_entries: List[Dict[str, Any]] = []

                    def _flush_deferred_collab_usage() -> None:
                        if not deferred_collab_entries:
                            return
                        pending_entries = list(deferred_collab_entries)
                        deferred_collab_entries.clear()
                        try:
                            from backend.collab_runtime.tools import record_collab_turn_usage
                        except Exception:
                            return
                        for entry in pending_entries:
                            try:
                                record_collab_turn_usage(
                                    uncached_input_tokens=entry["input_tokens"],
                                    cache_read_tokens=entry["cache_read"],
                                    cache_create_tokens=entry["cache_create"],
                                    output_tokens=entry["output_tokens"],
                                    model=entry["model"],
                                )
                            except Exception:
                                pass

                    async def _record_acp_turn_usage(
                        prompt_resp: Any,
                        *,
                        interrupted: bool = False,
                        defer_collab_sync: bool = False,
                    ) -> None:
                        fallback_model = (
                            translator.last_usage_model
                            or self.last_resolved_model
                            or (managed.catalog.current_model if managed.catalog else None)
                            or effective_model
                            or self.default_model
                            or f"acp:{self.engine_id}"
                        )
                        entries = extract_acp_turn_usage_entries(
                            prompt_resp,
                            engine_id=self.engine_id,
                            fallback_model=fallback_model,
                            fallback_turn_usage=translator.last_turn_usage,
                        )
                        if not entries:
                            logger.info(
                                "[ACP-RUNNER] prompt completed without token usage payload engine=%s agent=%s model=%s",
                                self.engine_id,
                                self.agent_id,
                                fallback_model,
                            )
                            return

                        accounting_sid: Optional[str] = None
                        try:
                            from backend.llm_client import _accounting_session_id_var
                            accounting_sid = _accounting_session_id_var.get()
                        except Exception:
                            accounting_sid = None
                        effective_sid = (accounting_sid or session_id or "").strip() or None

                        from backend.session import get_session_manager
                        mgr = get_session_manager()

                        for entry in entries:
                            in_tok = entry["input_tokens"]
                            out_tok = entry["output_tokens"]
                            cr_tok = entry["cache_read"]
                            cc_tok = entry["cache_create"]
                            entry_model = entry["model"]
                            if defer_collab_sync:
                                deferred_collab_entries.append(entry)
                            else:
                                try:
                                    from backend.collab_runtime.tools import record_collab_turn_usage
                                    record_collab_turn_usage(
                                        uncached_input_tokens=in_tok,
                                        cache_read_tokens=cr_tok,
                                        cache_create_tokens=cc_tok,
                                        output_tokens=out_tok,
                                        model=entry_model,
                                    )
                                except Exception:
                                    pass
                            try:
                                await mgr.record_token_usage(
                                    effective_sid,
                                    input_tokens=in_tok,
                                    output_tokens=out_tok,
                                    cache_read=cr_tok,
                                    cache_create=cc_tok,
                                    agent_id=self.agent_id,
                                    model=entry_model,
                                    update_context_breakdown=False,
                                    interrupted=interrupted,
                                )
                            except Exception as exc:  # noqa: BLE001
                                logger.warning(
                                    "[ACP-RUNNER] record_token_usage failed sid=%s agent=%s model=%s: %s",
                                    effective_sid,
                                    self.agent_id,
                                    entry_model,
                                    exc,
                                )

                    prompt_task = asyncio.create_task(_run_prompt_rpc())
                    prompt_response: Any = None
                    turn_started = time.monotonic()
                    turn_wall_start = time.time()
                    emitted_text_chunks: List[str] = []
                    emitted_text_len = 0
                    had_tool_activity = False
                    emitted_visible_output = False
                    synced_todos_in_turn = False
                    pending_todo_merge: Dict[str, bool] = {}

                    def _build_verification_notice(validation_url: Optional[str]) -> Dict[str, Any]:
                        acc_prof = get_account_profile(spec.id, self.account_id)
                        acc_tag = (
                            f"（账号：{acc_prof.label}）"
                            if (acc_prof and not acc_prof.is_default)
                            else ""
                        )
                        content = (
                            f"Google 要求验证该 {spec.name} 账号{acc_tag}的身份。"
                            + (
                                "点击下方按钮前往 Google 完成验证后，即可恢复对话与额度显示。"
                                if validation_url
                                else "请前往「设置 → ACP」点击该账号右侧刷新获取验证链接，或登录该 Google 账号完成安全验证。"
                            )
                        )
                        return {
                            "type": "system_notice",
                            "kind": "acp_verification_required",
                            "content": content,
                            "payload": {
                                "engine_id": spec.id,
                                "engine_name": spec.name,
                                "account_id": self.account_id,
                                "account_label": acc_prof.label if acc_prof else None,
                                "validation_url": validation_url,
                            },
                        }

                    async def _settle_aborted_turn_usage(*, send_cancel: bool) -> None:
                        """统一处理用户取消 / 硬超时 / 错误中断时的取消通知、尾帧排空与单次补记。"""
                        if usage_settler.started:
                            await usage_settler.settle_on_abort()
                            return
                        if send_cancel:
                            with contextlib.suppress(Exception):
                                await asyncio.shield(pool.cancel_turn(lry_sid, self.agent_id))
                        aborted_resp: Any = None
                        if prompt_task.done():
                            with contextlib.suppress(BaseException):
                                aborted_resp = prompt_task.result()
                        elif send_cancel:
                            with contextlib.suppress(BaseException):
                                async with asyncio.timeout(1.5):
                                    aborted_resp = await asyncio.shield(prompt_task)
                        # 把取消/错误窗口内已入队的尾帧 usage_update（如 Antigravity turnUsage）一并读入 translator
                        while not channel.queue.empty():
                            try:
                                q_kind, q_item = channel.queue.get_nowait()
                            except asyncio.QueueEmpty:
                                break
                            if q_kind == "update":
                                with contextlib.suppress(Exception):
                                    translator.translate(q_item)
                            elif q_kind == "done" and aborted_resp is None:
                                aborted_resp = q_item
                        if aborted_resp is not None or translator.last_turn_usage is not None:
                            await usage_settler.settle_on_abort(
                                lambda: _record_acp_turn_usage(aborted_resp, interrupted=True)
                            )

                    try:
                        while True:
                            # 审批等待期间免超时，其余按硬上限保护
                            effective_elapsed = (time.monotonic() - turn_started) - channel.approval_wait_seconds
                            remaining = max(1.0, _TURN_HARD_TIMEOUT_SEC - effective_elapsed)
                            wait_sec = min(5.0, remaining) if channel.in_approval else remaining
                            try:
                                async with asyncio.timeout(wait_sec):
                                    kind, item = await channel.queue.get()
                            except TimeoutError:
                                if channel.in_approval:
                                    continue
                                await _settle_aborted_turn_usage(send_cancel=True)
                                raise TimeoutError(f"ACP 角色 `{spec.name}` 响应超时（>{int(_TURN_HARD_TIMEOUT_SEC)}s）")

                            if kind == "done":
                                prompt_response = item
                                break
                            if kind == "error":
                                await _settle_aborted_turn_usage(send_cancel=False)
                                if is_session_not_found_error(item, managed.acp_session_id):
                                    logger.warning(
                                        "[ACP-RUNNER] stale ACP session detected engine=%s lry_sid=%s agent=%s acp_sid=%s reused=%s emitted=%s: %s",
                                        self.engine_id,
                                        lry_sid,
                                        self.agent_id,
                                        managed.acp_session_id,
                                        managed.reused_from_cache,
                                        emitted_visible_output,
                                        item,
                                    )
                                    if not emitted_visible_output:
                                        if managed.reused_from_cache and not retried_cold_restore:
                                            retry_action = "cold_restore"
                                            break
                                        if not retried_fresh_session:
                                            retry_action = "force_new"
                                            break
                                    await _evict_stale_managed_session(pool, lry_sid, self.agent_id, managed)
                                if self.engine_id == "antigravity" and _is_agy_verification_exception(item):
                                    v_url = (
                                        _extract_validation_url_from_exc(item)
                                        or await asyncio.to_thread(extract_latest_agy_validation_url, self.account_id)
                                    )
                                    record_account_verification_required(
                                        self.engine_id,
                                        self.account_id,
                                        validation_url=v_url,
                                    )
                                    yield _build_verification_notice(v_url)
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
                            if kind == "approval_state":
                                try:
                                    from backend.collab_runtime.tools import set_collab_turn_approval_waiting
                                    set_collab_turn_approval_waiting(bool(item))
                                except Exception:
                                    pass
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
                                    if _sync_acp_todo_event(
                                        ev,
                                        session_id=session_id,
                                        agent_id=self.agent_id,
                                        pending_merge_by_call=pending_todo_merge,
                                    ):
                                        synced_todos_in_turn = True
                                    ev_type = ev.get("type")
                                    if ev_type in ("content", "thinking", "tool_call", "tool_result"):
                                        emitted_visible_output = True
                                    if ev_type == "content" and emitted_text_len < 512:
                                        chunk_txt = str(ev.get("text") or "")
                                        emitted_text_chunks.append(chunk_txt)
                                        emitted_text_len += len(chunk_txt)
                                    elif ev_type in ("tool_call", "tool_result"):
                                        had_tool_activity = True
                                    yield ev

                        if retry_action is None:
                            for ev in translator.finalize_pending_tools():
                                if _sync_acp_todo_event(
                                    ev,
                                    session_id=session_id,
                                    agent_id=self.agent_id,
                                    pending_merge_by_call=pending_todo_merge,
                                ):
                                    synced_todos_in_turn = True
                                yield ev

                            stop_reason_val = str(
                                getattr(prompt_response, "stop_reason", None)
                                or (prompt_response.get("stopReason") if isinstance(prompt_response, dict) else "")
                                or (prompt_response.get("stop_reason") if isinstance(prompt_response, dict) else "")
                                or ""
                            ).strip().lower()
                            is_cancelled_stop = stop_reason_val == "cancelled"

                            # 按真实 ACP stopReason 登记终态：仅 end_turn/stop/completed 视为完整收尾，
                            # cancelled / max_tokens / max_turn_requests / refusal / missing 绝不误标已完成。
                            try:
                                from backend.collab_runtime.tools import set_collab_acp_stop_reason
                                set_collab_acp_stop_reason(stop_reason_val or "missing")
                            except Exception:
                                pass

                            # 统一结算本轮 ACP 真实 Token 消耗（受 shield 保护单次结算，防取消漏记/双算）
                            if prompt_response is not None or translator.last_turn_usage is not None:
                                await usage_settler.settle(
                                    lambda: _record_acp_turn_usage(
                                        prompt_response,
                                        interrupted=is_cancelled_stop,
                                        defer_collab_sync=True,
                                    )
                                )

                            if self.engine_id == "antigravity":
                                full_head = "".join(emitted_text_chunks).strip()
                                if not had_tool_activity and _is_agy_verification_error_text(full_head):
                                    v_url = await asyncio.to_thread(extract_latest_agy_validation_url, self.account_id)
                                    record_account_verification_required(
                                        self.engine_id,
                                        self.account_id,
                                        validation_url=v_url,
                                    )
                                    yield _build_verification_notice(v_url)
                                elif full_head or had_tool_activity:
                                    clear_account_verification_required(self.engine_id, self.account_id)

                            managed.last_used_at = time.monotonic()
                            managed.host.last_used_at = managed.last_used_at
                            managed.is_fresh = False
                            managed.needs_handoff = False
                            managed.reused_from_cache = True

                            binding_payload = {
                                "engine": self.engine_id,
                                "account_id": self.account_id,
                                "acp_session_id": managed.acp_session_id,
                                "cwd": managed.cwd,
                                "model": managed.applied_model,
                                "thought_level": managed.applied_thought_level,
                                "briefed": True,
                                "updated_at": time.time(),
                            }
                            usage_snap_fn = getattr(managed.host.conn, "get_thread_usage_snapshot", None)
                            if callable(usage_snap_fn):
                                snap_toks = usage_snap_fn(managed.acp_session_id)
                                if isinstance(snap_toks, dict):
                                    binding_payload["codex_total_tokens"] = snap_toks
                            if callable(on_save_binding):
                                try:
                                    maybe_coro = on_save_binding(binding_payload)
                                    if asyncio.iscoroutine(maybe_coro):
                                        await maybe_coro
                                except Exception as exc:  # noqa: BLE001
                                    logger.debug("[ACP-RUNNER] on_save_binding failed sid=%s agent=%s: %s", session_id, self.agent_id, exc)
                            else:
                                await _save_binding(session_id, self.agent_id, binding_payload)

                            # 所有异步收尾（会话账本与绑定保存）均已完成后，再同步上报协作预算，
                            # 避免预算触顶事件在 await 间隙反向打断本轮已完成的输出交付。
                            _flush_deferred_collab_usage()
                    except GeneratorExit:
                        _flush_deferred_collab_usage()
                        raise
                    except asyncio.CancelledError:
                        await _settle_aborted_turn_usage(send_cancel=True)
                        _flush_deferred_collab_usage()
                        raise
                    finally:
                        _flush_deferred_collab_usage()
                        if synced_todos_in_turn and session_id:
                            try:
                                from backend.tools.builtin.task_tools import (
                                    _emit_tasks_changed,
                                    get_task_manager,
                                )
                                closed = get_task_manager().close_stale_tasks(
                                    session_id=session_id,
                                    agent_id=self.agent_id,
                                    cutoff_ts=turn_wall_start,
                                )
                                if closed:
                                    _emit_tasks_changed(
                                        "stale",
                                        session_id=session_id,
                                        agent_id=self.agent_id,
                                    )
                            except Exception as _exc:  # noqa: BLE001
                                logger.warning("[ACP-RUNNER] close_stale_tasks failed: %s", _exc)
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

                if retry_action is not None:
                    await _evict_stale_managed_session(pool, lry_sid, self.agent_id, managed)
                    acquire_saved_sid = saved_acp_sid or stale_sid
                    if retry_action == "cold_restore":
                        retried_cold_restore = True
                        force_new_session = False
                    else:
                        retried_fresh_session = True
                        force_new_session = True
                    continue
                return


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
