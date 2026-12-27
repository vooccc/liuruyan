"""协作社交 API（/social/consult + /social/collab-chat[+DELETE]）。

从 main.py 拆出（路由瘦身收尾），路径与行为保持完全一致。这三条端点与 chat
流式深度耦合（多角色协作流式引擎 + 副流合并 + 关系/游戏化收尾联动），是 social
域最后迁出的部分。依赖均可直接 import，不反向依赖 main.py：
- 流式：runtime_protocol / runtime_segments / sse_manager / llm_client
- 会话收尾结算：social_service（参与者记忆收尾结算）
- 编排/会话/角色/记忆：orchestrator / session / agent / agent_config / memory_manager

引擎 _stream_collab_agent_turn 与 consult/collab 的持久化 helper 仅这三条端点使用，
故一并迁入本模块。
"""
from __future__ import annotations

import asyncio
from contextvars import ContextVar
import inspect
import json
import logging
from pathlib import Path
import re
import time
import uuid
from datetime import datetime
from typing import Any, Callable, Dict, List, Literal, Optional, Sequence, Tuple, Union

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from backend.agent import _skip_memory_context_var, get_agent
from backend.agent_config import get_agent_manager
from backend.llm_adapters.history_to_openai_std import (
    _is_deferred_tool_image_user_entry,
    _is_user_tool_result_entry,
)
from backend.llm_call_config import ModelResolutionError, resolve_call_model_config
from backend.llm_client import use_call_config
from backend.memory_manager import get_memory_manager
from backend.orchestrator import get_orchestrator
from backend.providers.capabilities import resolve_model_capabilities
from backend.runtime_protocol import (
    build_runtime_transport_event as _build_runtime_transport_event,
)
from backend.runtime_segments import (
    build_session_payload_from_segments as _build_session_payload_from_segments,
    collect_runtime_event as _collect_runtime_event,
    encode_sse as _encode_sse,
    extract_assistant_text as _extract_assistant_text,
    needs_empty_assistant_fallback as _needs_empty_assistant_fallback,
)
from backend.session import get_session_manager
from backend.social_service import (
    notify_session_end_for_participants as _notify_session_end_for_participants,
)
from backend.sse_manager import (
    _current_agent_id_var,
    get_sse_manager,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["social-collab"])

# 与 main.py 一致：协作副流订阅用的 SSE 管理器单例。
sse_manager = get_sse_manager()

# 并行盲答最大同时在途 LLM 路数：人多时（如 10 人评审）避免瞬间触发上游 429 限流，其余自动排队。
PARALLEL_MAX_CONCURRENCY = 4

# 并发盲答 / 独立泳道时启用严格副流归属过滤（ContextVar 保证 task-local 隔离，不触碰单例实例态）。
_collab_strict_sidecar_var: ContextVar[bool] = ContextVar(
    "_collab_strict_sidecar_var",
    default=False,
)

# 独立泳道追问时指定需要隔离的 parallel_group_id（只看本角色自己在该泳道内的消息，过滤他角支线）。
_collab_isolated_group_var: ContextVar[Optional[str]] = ContextVar(
    "_collab_isolated_group_var",
    default=None,
)

# 单列重试标识：为 True 时避免把历史末尾已落盘的同题 user 消息再重复塞进 LLM 上下文。
_collab_retry_lane_var: ContextVar[bool] = ContextVar(
    "_collab_retry_lane_var",
    default=False,
)

# 泳道独立 Git Worktree 沙箱目录覆盖（ContextVar 保证并发任务间物理目录隔离，绝不污染全局单例）。
_collab_lane_worktree_var: ContextVar[Optional[str]] = ContextVar(
    "_collab_lane_worktree_var",
    default=None,
)

# ACP 协作模式与附件路径透传（ContextVar 保持 _stream_collab_agent_turn 签名完全向后兼容）。
_collab_turn_mode_var: ContextVar[str] = ContextVar(
    "_collab_turn_mode_var",
    default="sequential",
)
_collab_turn_attachments_var: ContextVar[Tuple[str, ...]] = ContextVar(
    "_collab_turn_attachments_var",
    default=(),
)

_IMAGE_ATTACHMENT_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".tif", ".tiff", ".heic", ".heif",
})

_DEFAULT_ATTACHMENT_ONLY_PROMPT = "请查看上传的附件并结合内容给出你的分析。"


def _is_image_attachment_path(path: str) -> bool:
    return Path(str(path or "")).suffix.lower() in _IMAGE_ATTACHMENT_EXTS


def _build_collab_attachment_footer(
    attachments: Sequence[str],
    *,
    has_vision: Optional[bool] = None,
) -> str:
    """构造与单聊 1:1 对齐的附件 footer（保持与 frontend/userAttachmentFooter.ts 契约一致）。

    has_vision=None 用于落盘中性格式（不把某单一模型的无 vision 限制污染给其他具备 vision 的角色）；
    has_vision=True/False 用于喂给具体角色 LLM 时按该角色模型能力动态提示。
    """
    if not attachments:
        return ""
    bullet_lines = "\n".join(f"- {p}" for p in attachments)
    if has_vision is None or has_vision is True:
        return f"\n\n[附件 / 用户上传，请用 read_file 工具读取]\n{bullet_lines}"

    image_paths = [p for p in attachments if _is_image_attachment_path(p)]
    non_image_paths = [p for p in attachments if not _is_image_attachment_path(p)]
    if image_paths and not non_image_paths:
        return (
            f"\n\n[附件 / 用户上传]\n{bullet_lines}\n"
            "（当前模型无 vision 能力，无法识别图片内容。如需生成或编辑图片，可使用已装载的技能）"
        )
    footer = f"\n\n[附件 / 用户上传，请用 read_file 工具读取]\n{bullet_lines}"
    if image_paths:
        footer += "\n（当前模型无 vision 能力，无法识别图片内容；音频/文档/文本附件仍可用 read_file 读取）"
    return footer


def _call_config_has_vision(call_config: Any) -> bool:
    if call_config is None:
        return True
    tags = getattr(call_config, "tags", None)
    if tags:
        return "vision" in list(tags)
    model_id = getattr(call_config, "model", None)
    if not model_id:
        return True
    try:
        caps = resolve_model_capabilities(
            str(model_id),
            provider_id=getattr(call_config, "provider_id", None),
        )
        return "vision" in list(caps or ())
    except Exception:
        return True


def _format_agent_message_with_attachments(
    base_message: str,
    attachments: Sequence[str],
    call_config: Any,
) -> str:
    if not attachments:
        return base_message
    has_vision = _call_config_has_vision(call_config)
    return base_message + _build_collab_attachment_footer(attachments, has_vision=has_vision)


def _resolve_collab_agent(agent_id: str) -> Any:
    """议事厅角色解析：ACP 角色返回 AcpRoleAgent，其余仍走 get_agent（保留单测 monkeypatch 兼容）。"""
    try:
        from backend.acp.runtime import AcpRoleAgent, get_acp_role_meta
        acp_meta = get_acp_role_meta(agent_id)
        if acp_meta is not None:
            return AcpRoleAgent(agent_id=agent_id, meta=acp_meta)
    except Exception:
        pass
    return get_agent(agent_id)


def _resolve_collab_model_hint(agent_id: str, cfg: Any, fallback_model: Optional[str]) -> Optional[str]:
    """解析议事厅卡片头部展示用的模型标识（ACP 角色返回 `引擎 · 模型` 标签）。"""
    try:
        from backend.acp.runtime import AcpRoleAgent, get_acp_role_meta
        acp_meta = get_acp_role_meta(agent_id)
        if acp_meta is not None:
            return AcpRoleAgent(agent_id=agent_id, meta=acp_meta).display_model_label
    except Exception:
        pass
    return getattr(cfg, "model", None) or (fallback_model or None)


def _resolve_collab_call_config_safe(
    agent_id: str,
    requested_model: Optional[str],
    collab_session: Any,
) -> Any:
    try:
        from backend.acp.runtime import is_acp_agent
        if is_acp_agent(agent_id):
            return None
    except Exception:
        pass
    try:
        return resolve_call_model_config(
            agent_id=agent_id,
            override=requested_model or None,
            session=collab_session,
        )
    except (ModelResolutionError, Exception):
        return None


def _strip_user_speech_prefix(text: str) -> str:
    cleaned = (text or "").strip()
    if cleaned.startswith("用户说："):
        return cleaned[len("用户说："):].strip()
    return cleaned


class ConsultRequest(BaseModel):
    from_agent: str
    from_session: str
    to_agent: str
    question: str = ""
    reason: str = ""
    stream: bool = False
    persist_user_message: bool = False
    raw_user_message: Optional[str] = None
    user_client_id: Optional[str] = None
    assistant_client_id: Optional[str] = None
    permission_mode: Optional[str] = None
    attachments: Optional[List[str]] = None

class CollabChatRequest(BaseModel):
    scene_id: str                           # 场景 ID
    message: str = ""                       # 用户消息（允许仅上传附件时留空）
    from_agent: Optional[str] = None        # 指定发言角色（None=按轮次）— 兼容旧前端
    speakers: Optional[List[str]] = None    # 指定发言序列（None/空=按 turn_order；非空=只让这些人按这个顺序发言，允许重复）
    model: Optional[str] = None             # 指定模型
    session_id: Optional[str] = None        # 复用已有 session
    mode: Literal["sequential", "parallel", "lane"] = "sequential"  # sequential=依次轮答 | parallel=并行盲答多视角 | lane=独立泳道单角色追问
    parallel_group_id: Optional[str] = None # lane 模式下必填：归属哪一波并行泳道
    clean_blind: bool = False               # 纯净盲审：跳过角色长期历史记忆（MEMORY.md）与跨会话感知注入
    attachments: Optional[List[str]] = None # 上传后的附件绝对路径列表（由 POST /chat/upload 返回）
    workspace_path: Optional[str] = None    # 可选工作区路径（懒建会话或首轮携带绑定）
    retry_lane: bool = False                # lane 模式下为 True 表示单列原地重试（不重复落盘首轮 user 消息）
    permission_mode: Optional[str] = None   # 执行权限档位：readonly | confirm | auto（默认兼容 auto）
    read_only_blind: bool = False           # 并行盲答/独立泳道是否强制只读调研护栏（防并发改脏同一工作区）
    worktree_sandbox: bool = False          # 并行盲答/泳道追问是否开启每泳道独立 Git Worktree 沙箱隔离


def _sanitize_worktree_slug(raw: str, fallback: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", str(raw or "")).strip("-.")
    return (cleaned[:24] or fallback)


def _resolve_collab_git_base_dir(
    collab_session_obj: Any,
    body_workspace_path: Optional[str],
) -> Optional[str]:
    """解析议事厅用于创建泳道 Worktree 的基准本地目录。

    优先级：
    1. 会话显式绑定的本地工作区目录（session.get_workspace_directory()）；
    2. 若会话未显式绑定且请求带本地 workspace_path，直接校验该目录；
    3. 均未显式绑定时，回落到默认项目工作区根（resolve_workspace_root()）。
    注意：若会话显式绑定了某个本地路径但路径无效/非本地，不偷偷回落主项目根，防止误操作其它仓库。
    """
    raw_session_ws = getattr(collab_session_obj, "workspace_path", None) if collab_session_obj is not None else None
    if isinstance(raw_session_ws, str) and raw_session_ws.strip():
        if hasattr(collab_session_obj, "get_workspace_directory"):
            try:
                return collab_session_obj.get_workspace_directory()
            except Exception:
                return None
        p = Path(raw_session_ws.strip()).expanduser()
        return str(p.resolve()) if p.exists() and p.is_dir() else None

    if isinstance(body_workspace_path, str) and body_workspace_path.strip():
        cand = body_workspace_path.strip()
        if "://" in cand or cand.startswith("\\\\"):
            return None
        p = Path(cand).expanduser()
        return str(p.resolve()) if p.exists() and p.is_dir() else None

    try:
        from backend.lry_workspace import resolve_workspace_root
        root = resolve_workspace_root()
        return str(root.resolve()) if root.exists() and root.is_dir() else None
    except Exception:
        return None


def _persist_scene_lane_worktrees(
    orch: Any,
    scene: Any,
    parallel_group_id: str,
    *,
    repo_root: str,
    base_branch: str,
    base_commit: str,
    lanes: Dict[str, Dict[str, Any]],
) -> None:
    """持久化波次泳道 Worktree 清单到 scene.shared_context（兼容单测 FakeOrch）。"""
    if hasattr(orch, "upsert_lane_worktrees"):
        try:
            orch.upsert_lane_worktrees(
                scene.id,
                parallel_group_id,
                repo_root=repo_root,
                base_branch=base_branch,
                base_commit=base_commit,
                lanes=lanes,
            )
            return
        except Exception as exc:
            logger.warning("[COLLAB-WORKTREE] orchestrator upsert failed: %s", exc)
    ctx = getattr(scene, "shared_context", None)
    if not isinstance(ctx, dict):
        ctx = {}
        try:
            scene.shared_context = ctx
        except Exception:
            return
    all_waves = ctx.setdefault("lane_worktrees", {})
    wave = all_waves.setdefault(
        parallel_group_id,
        {
            "repo_root": repo_root,
            "base_branch": base_branch,
            "base_commit": base_commit,
            "lanes": {},
        },
    )
    wave_lanes = wave.setdefault("lanes", {})
    for aid, info in lanes.items():
        wave_lanes[aid] = dict(info)


async def _provision_lane_worktrees(
    base_dir: Optional[str],
    parallel_group_id: str,
    agent_ids: Sequence[str],
    *,
    base_ref_override: Optional[str] = None,
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """为一批并行泳道在受管 `.lry/worktrees/` 下串行建出独立 Git Worktree（避免 .git 锁竞争）。"""
    if not base_dir:
        return None, "当前会话未绑定有效的本地目录，无法启用 Git Worktree 沙箱（已回落只读护栏）"

    from backend.git_workspace import GitWorkspaceError, create_worktree, get_git_status

    git_status = await asyncio.to_thread(get_git_status, base_dir)
    if not git_status.get("is_git_repo"):
        return None, "当前工作区不是有效的 Git 仓库，无法启用泳道沙箱（已回落只读护栏）"

    main_repo_root = str(git_status.get("main_repo_root") or git_status.get("repo_root") or base_dir)
    base_branch = str(git_status.get("current_branch") or "")
    head_commit = str(git_status.get("head_commit") or "")
    effective_base_ref = (base_ref_override or "").strip() or head_commit or "HEAD"
    pg_short = _sanitize_worktree_slug(parallel_group_id.replace("pg_", ""), "wave")[:10]

    lanes_out: Dict[str, Dict[str, Any]] = {}
    errors: List[str] = []
    now_iso = datetime.now().isoformat()

    for idx, aid in enumerate(agent_ids):
        agent_slug = _sanitize_worktree_slug(aid, f"lane-{idx + 1}")
        branch_name = f"council/{pg_short}/{agent_slug}"
        try:
            created = await asyncio.to_thread(
                create_worktree,
                main_repo_root,
                branch_name,
                effective_base_ref,
            )
            lanes_out[aid] = {
                "worktree_path": created["worktree_path"],
                "branch": created["branch"],
                "base_commit": effective_base_ref,
                "base_branch": base_branch,
                "repo_root": main_repo_root,
                "status": "active",
                "created_at": now_iso,
            }
        except GitWorkspaceError as exc:
            errors.append(f"{aid}: {exc}")
        except Exception as exc:
            errors.append(f"{aid}: {exc}")

    if not lanes_out:
        return None, f"创建泳道沙箱失败：{'; '.join(errors) or '未知错误'}（已回落只读护栏）"

    manifest = {
        "parallel_group_id": parallel_group_id,
        "repo_root": main_repo_root,
        "base_branch": base_branch,
        "base_commit": effective_base_ref,
        "lanes": lanes_out,
    }
    warn_msg = f"部分泳道创建沙箱失败：{'; '.join(errors)}" if errors else None
    return manifest, warn_msg

def _resolve_agent_display_name(agent_id: Optional[str]) -> str:
    if not agent_id:
        return "其他角色"
    try:
        info = get_agent_manager().get_agent(agent_id)
        if isinstance(info, dict) and info.get("name"):
            return str(info["name"])
    except Exception:
        pass
    return str(agent_id)


def _extract_visible_speech_text(content: Any) -> str:
    """提取角色发言的可见正文（剥离 thinking 块，遵守“不读心”原则）。"""
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: List[str] = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                text = str(block.get("text") or "").strip()
                if text:
                    parts.append(text)
            elif isinstance(block, str) and block.strip():
                parts.append(block.strip())
        return "\n".join(parts).strip()
    return ""


def _extract_tool_use_names(content: Any) -> List[str]:
    if not isinstance(content, list):
        return []
    names: List[str] = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "tool_use":
            name = str(block.get("name") or "").strip()
            if name and name not in names:
                names.append(name)
    return names


def _copy_history_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
    copied = dict(entry)
    content = copied.get("content")
    if isinstance(content, list):
        copied["content"] = [dict(b) if isinstance(b, dict) else b for b in content]
    return copied


def _prefix_user_history_entry(
    entry: Dict[str, Any],
    prefix: str = "用户说：",
) -> Dict[str, Any]:
    """为协作历史中的普通 user 消息补齐归属前缀，避免与他角发言混淆。"""
    copied = _copy_history_entry(entry)
    content = copied.get("content")
    if isinstance(content, str):
        if content and not content.startswith(prefix) and not content.startswith("用户说："):
            copied["content"] = f"{prefix}{content}"
        return copied
    if isinstance(content, list):
        prefixed = False
        new_blocks: List[Any] = []
        for block in content:
            if not prefixed and isinstance(block, dict) and block.get("type") == "text":
                text = str(block.get("text") or "")
                if text:
                    nb = dict(block)
                    if not text.startswith(prefix) and not text.startswith("用户说："):
                        nb["text"] = f"{prefix}{text}"
                    new_blocks.append(nb)
                    prefixed = True
                    continue
            new_blocks.append(block)
        if not prefixed:
            new_blocks.insert(0, {"type": "text", "text": prefix})
        copied["content"] = new_blocks
    return copied


def _project_collab_history_for_agent(
    history: Optional[List[Dict[str, Any]]],
    current_agent_id: str,
    agent_name_resolver: Callable[[Optional[str]], str] = _resolve_agent_display_name,
    isolated_parallel_group_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """将多人协作共享历史投影到 current_agent_id 的第一人称视角（纯只读）。

    - 当前角色自己的 assistant 消息（entry.agent_id == current_agent_id）及其紧随的
      配套 tool / user(tool_result) / deferred-image 条目：保持原样（自己说过的话与调用过的工具）。
    - 当 isolated_parallel_group_id 非空（独立泳道追问模式）：
      属于该 parallel_group_id 但归属其他角色的 assistant（含其 companion tool_result）
      以及指向其他角色的泳道追问 user 消息会被彻底过滤，确保合流前严格盲隔离。
    - 合并后的其他角色（或缺失 agent_id）assistant 消息：只提取可见正文（不泄露对方 thinking），
      转为带说话人归属的 user 观测消息 `{other_name}说：{text}`，并吞掉其配套 tool_result
      与延迟工具图片，防止下游出现孤儿 tool_result 或把别人发言错认成自己说的。
    - 普通 user 消息：补齐「用户说：」归属前缀；合流后他角泳道的追问 user 消息补齐
      「用户（单独追问{other_name}）说：」前缀，语义清晰。
    - system 消息：原样保留。
    """
    if not history:
        return []

    projected: List[Dict[str, Any]] = []
    n = len(history)
    i = 0

    while i < n:
        entry = history[i]
        if not isinstance(entry, dict):
            i += 1
            continue

        role = entry.get("role")
        entry_group = entry.get("parallel_group_id")
        entry_lane = entry.get("lane_agent_id")
        in_isolated_group = bool(isolated_parallel_group_id) and entry_group == isolated_parallel_group_id

        if role == "assistant":
            entry_agent_id = entry.get("agent_id")
            is_self = bool(entry_agent_id) and entry_agent_id == current_agent_id

            # 收集紧随该 assistant 的工具结果 / 延迟图片配套工件
            j = i + 1
            companions: List[Dict[str, Any]] = []
            while j < n:
                nxt = history[j]
                if not isinstance(nxt, dict):
                    j += 1
                    continue
                if nxt.get("role") == "tool" or _is_user_tool_result_entry(nxt):
                    companions.append(nxt)
                    j += 1
                elif companions and _is_deferred_tool_image_user_entry(nxt):
                    companions.append(nxt)
                    j += 1
                else:
                    break

            # 独立泳道隔离：同一未合流波次内，其他角色的发言与工具结果对本角色完全不可见
            if in_isolated_group and not is_self:
                i = j
                continue

            if is_self:
                projected.append(_copy_history_entry(entry))
                for comp in companions:
                    projected.append(_copy_history_entry(comp))
            else:
                other_name = agent_name_resolver(entry_agent_id)
                spoken = _extract_visible_speech_text(entry.get("content"))
                if spoken:
                    obs_text = f"{other_name}说：{spoken}"
                else:
                    tool_names = _extract_tool_use_names(entry.get("content"))
                    obs_text = (
                        f"{other_name}调用了工具：{'、'.join(tool_names)}"
                        if tool_names
                        else ""
                    )
                if obs_text:
                    obs_entry: Dict[str, Any] = {
                        "role": "user",
                        "content": obs_text,
                    }
                    if entry.get("timestamp") is not None:
                        obs_entry["timestamp"] = entry.get("timestamp")
                    if entry.get("message_seq") is not None:
                        obs_entry["message_seq"] = entry.get("message_seq")
                    projected.append(obs_entry)

                # 防御性检查：若 companion user(tool_result) 混有非 tool_result 正文块，不丢弃
                for comp in companions:
                    if _is_user_tool_result_entry(comp) and isinstance(comp.get("content"), list):
                        leftover = [
                            b for b in comp["content"]
                            if not (isinstance(b, dict) and b.get("type") == "tool_result")
                        ]
                        if leftover:
                            projected.append(_prefix_user_history_entry({
                                "role": "user",
                                "content": leftover,
                                **({"timestamp": comp["timestamp"]} if comp.get("timestamp") is not None else {}),
                            }))
            i = j
            continue

        if role == "user":
            # 孤立的 tool_result 不带归属前缀，直接透传交由下游清理；普通用户发言补前缀
            if _is_user_tool_result_entry(entry):
                projected.append(_copy_history_entry(entry))
            elif in_isolated_group and entry_lane and entry_lane != current_agent_id:
                # 独立泳道隔离：跳过用户发给其他角色泳道的单独追问
                i += 1
                continue
            elif entry_lane and entry_lane != current_agent_id:
                lane_owner_name = agent_name_resolver(entry_lane)
                projected.append(
                    _prefix_user_history_entry(entry, prefix=f"用户（单独追问{lane_owner_name}）说：")
                )
            else:
                projected.append(_prefix_user_history_entry(entry))
            i += 1
            continue

        projected.append(_copy_history_entry(entry))
        i += 1

    return projected


async def _stream_collab_agent_turn(
    agent,
    agent_id: str,
    user_message: str,
    session_id: str,
    system_extra: str,
    requested_model: Optional[str],
    turn_state: Dict[str, Any],
):
    is_acp_role = bool(getattr(agent, "is_acp", False))
    collab_session = None
    try:
        collab_session = await get_session_manager().get_session(session_id)
    except Exception:
        collab_session = None
    collab_call_config = None
    if not is_acp_role:
        try:
            collab_call_config = resolve_call_model_config(
                agent_id=agent_id,
                override=requested_model or None,
                session=collab_session,
            )
        except ModelResolutionError as exc:
            logger.warning("[COLLAB-RESOLVE-FAIL] agent=%s override=%r err=%s", agent_id, requested_model, exc)

    # 2026-05-22 修：协作回合补传 conversation_history，对齐单聊路径（main.py:2117-2210）。
    # 2026-12-08 修：做多角色第一人称视角投影（_project_collab_history_for_agent），
    # 让当前角色自己的发言保持 assistant，其他角色的发言转为带发言人前缀的观测消息，
    # 避免跨轮多条 assistant 合并导致串人设 / 混淆归属 / 暴露他人 thinking / 孤儿 tool_result。
    collab_history = None
    if collab_session is not None:
        try:
            collab_history = _project_collab_history_for_agent(
                collab_session.conversation_history,
                current_agent_id=agent_id,
                agent_name_resolver=_resolve_agent_display_name,
                isolated_parallel_group_id=_collab_isolated_group_var.get(),
            )
            # 单列重试（retry_lane）场景：同波其他角色成功时已把原始 user 消息落盘，
            # 投影后末尾可能就是同一条 user 消息；去掉末尾重复项，避免给 LLM 连续喂两条完全一样的 user prompt。
            if _collab_retry_lane_var.get() and collab_history:
                last_entry = collab_history[-1]
                if isinstance(last_entry, dict) and last_entry.get("role") == "user":
                    last_text = _strip_user_speech_prefix(_extract_visible_speech_text(last_entry.get("content")))
                    curr_text = _strip_user_speech_prefix(user_message)
                    if last_text and curr_text and last_text == curr_text:
                        collab_history = collab_history[:-1]
        except Exception as exc:
            logger.warning("[COLLAB-HISTORY-FAIL] session=%s err=%s", session_id, exc)
            collab_history = None

    ws_dir: Optional[str] = _collab_lane_worktree_var.get() or None
    if not ws_dir and collab_session is not None and hasattr(collab_session, "get_workspace_directory"):
        try:
            ws_dir = collab_session.get_workspace_directory()
        except Exception:
            ws_dir = None

    response_text = ""
    collected_segments: List[Dict[str, Any]] = []
    collected_credits_used: Optional[float] = None
    started_monotonic = time.monotonic()
    turn_state.clear()

    async def _consume_with_sidecar():
        """stream=True + 副流合并：跑 agent.chat() 同时订阅 sse_manager，
        把工具内部推的 command_chunk / acp_delegate_chunk 实时混入响应。

        参考 chat /chat 的 pump_agent + pump_sidecar 双协程模式（main.py:2200-2255）。
        议事厅 session_id 是 collab_session.id；sse_manager 推的事件不带 agent_id，
        转发时强制注入当轮 agent_id 让前端 applyEventToCollabBubble 路由到对应角色 bubble。
        """
        nonlocal response_text, collected_credits_used
        AGENT_DONE = object()
        AGENT_ERROR = object()
        merged_queue: "asyncio.Queue[Any]" = asyncio.Queue()
        strict_sidecar = _collab_strict_sidecar_var.get()
        owned_tool_use_ids: set[str] = set()

        async def pump_agent():
            agent_id_token = _current_agent_id_var.set(agent_id)
            wd_token = None
            ask_interactive_token = None
            if ws_dir:
                try:
                    from backend.tools.builtin.file_tools import _current_working_directory_var
                    wd_token = _current_working_directory_var.set(ws_dir)
                except Exception:
                    wd_token = None
            try:
                try:
                    from backend.tools.builtin.ask_user_question_tool import _INTERACTIVE_TURN as _ASK_INTERACTIVE
                    ask_interactive_token = _ASK_INTERACTIVE.set(True)
                except Exception:
                    ask_interactive_token = None
                _acp_chat_kw = (
                    {
                        "collab_mode": _collab_turn_mode_var.get() or "sequential",
                        "attachments": list(_collab_turn_attachments_var.get() or ()),
                    }
                    if is_acp_role
                    else {}
                )
                with use_call_config(collab_call_config):
                    async for event in agent.chat(
                        user_message=user_message,
                        stream=True,
                        session_id=session_id,
                        conversation_history=collab_history,
                        system_extra=system_extra,
                        **_acp_chat_kw,
                    ):
                        await merged_queue.put(("agent", event))
            except asyncio.CancelledError as e:
                merged_queue.put_nowait((AGENT_ERROR, e))
                raise
            except Exception as e:
                merged_queue.put_nowait((AGENT_ERROR, e))
            finally:
                if ask_interactive_token is not None:
                    try:
                        from backend.tools.builtin.ask_user_question_tool import _INTERACTIVE_TURN as _ASK_INTERACTIVE
                        _ASK_INTERACTIVE.reset(ask_interactive_token)
                    except Exception:
                        pass
                if wd_token is not None:
                    try:
                        from backend.tools.builtin.file_tools import _current_working_directory_var
                        _current_working_directory_var.reset(wd_token)
                    except Exception:
                        pass
                _current_agent_id_var.reset(agent_id_token)
                merged_queue.put_nowait((AGENT_DONE, None))

        async def pump_sidecar():
            try:
                async for event in sse_manager.subscribe(session_id, last_event_id=None):
                    await merged_queue.put(("sidecar", event))
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.error("[COLLAB-SIDECAR] error agent=%s sid=%s: %s", agent_id, session_id, e)

        agent_task = asyncio.create_task(pump_agent())
        sidecar_task = asyncio.create_task(pump_sidecar())

        try:
            agent_finished = False
            while not agent_finished:
                kind, item = await merged_queue.get()
                if kind is AGENT_DONE:
                    agent_finished = True
                    continue
                if kind is AGENT_ERROR:
                    raise item
                if kind == "agent":
                    if isinstance(item, dict):
                        if item.get("type") in ("tool_call", "tool_call_started", "tool_exec_started"):
                            tid = item.get("tool_use_id") or item.get("id")
                            if tid:
                                owned_tool_use_ids.add(str(tid))
                        elif item.get("type") == "turn_usage" and item.get("credits_used") is not None:
                            try:
                                collected_credits_used = round(float(item["credits_used"]), 4)
                            except (TypeError, ValueError):
                                pass
                    response_text += _collect_runtime_event(collected_segments, item, agent_id=agent_id)
                    payload = _build_runtime_transport_event(
                        item,
                        agent_id=agent_id,
                        content_type="agent_content",
                    )
                    if payload:
                        yield _encode_sse(payload)
                elif kind == "sidecar":
                    if isinstance(item, dict):
                        if strict_sidecar:
                            ev_agent = item.get("agent_id")
                            ev_tid = item.get("tool_use_id") or item.get("id")
                            if ev_agent:
                                if ev_agent != agent_id:
                                    continue
                            elif ev_tid:
                                if str(ev_tid) not in owned_tool_use_ids:
                                    continue
                            else:
                                continue
                        sidecar_payload = dict(item)
                        sidecar_payload.setdefault("agent_id", agent_id)
                        yield _encode_sse(sidecar_payload)
        finally:
            sidecar_task.cancel()
            try:
                await sidecar_task
            except (asyncio.CancelledError, Exception):
                pass
            if not agent_task.done():
                agent_task.cancel()
                try:
                    await agent_task
                except (asyncio.CancelledError, Exception):
                    pass

    async def _consume_no_stream():
        """stream=False 兜底路径：不开 sidecar（一次性返回，无中途副流事件）。"""
        nonlocal response_text, collected_credits_used
        wd_token = None
        if ws_dir:
            try:
                from backend.tools.builtin.file_tools import _current_working_directory_var
                wd_token = _current_working_directory_var.set(ws_dir)
            except Exception:
                wd_token = None
        try:
            with use_call_config(collab_call_config):
                async for event in agent.chat(
                    user_message=user_message,
                    stream=False,
                    session_id=session_id,
                    conversation_history=collab_history,
                    system_extra=system_extra,
                ):
                    if isinstance(event, dict) and event.get("type") == "turn_usage" and event.get("credits_used") is not None:
                        try:
                            collected_credits_used = round(float(event["credits_used"]), 4)
                        except (TypeError, ValueError):
                            pass
                    response_text += _collect_runtime_event(collected_segments, event, agent_id=agent_id)
                    payload = _build_runtime_transport_event(
                        event,
                        agent_id=agent_id,
                        content_type="agent_content",
                    )
                    if payload and payload.get("type") != "agent_content":
                        yield _encode_sse(payload)
        finally:
            if wd_token is not None:
                try:
                    from backend.tools.builtin.file_tools import _current_working_directory_var
                    _current_working_directory_var.reset(wd_token)
                except Exception:
                    pass

        if response_text:
            yield _encode_sse({
                "type": "agent_content",
                "agent_id": agent_id,
                "content": response_text,
            })

    try:
        async for chunk in _consume_with_sidecar():
            yield chunk
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        if is_acp_role:
            # ACP 角色遵循“已投递输入绝不静默重放”红线，直接回报真实错误
            turn_state["error"] = str(exc)
            turn_state["duration_ms"] = max(0, int(round((time.monotonic() - started_monotonic) * 1000)))
            return
        try:
            async for chunk in _consume_no_stream():
                yield chunk
        except asyncio.CancelledError:
            raise
        except Exception as exc2:
            turn_state["error"] = str(exc2)
            turn_state["duration_ms"] = max(0, int(round((time.monotonic() - started_monotonic) * 1000)))
            return

    duration_ms = max(0, int(round((time.monotonic() - started_monotonic) * 1000)))
    resolved_model = (
        getattr(agent, "display_model_label", None)
        if is_acp_role
        else (getattr(collab_call_config, "model", None) or (requested_model or None))
    )
    turn_state["duration_ms"] = duration_ms
    if resolved_model:
        turn_state["model"] = str(resolved_model)
    if collected_credits_used is not None:
        turn_state["credits_used"] = collected_credits_used

    # 空回检测（对齐单聊 main.py）：调完工具或模型异常静默结束导致零可见正文时，
    # 不再把残缺空记录落盘污染历史，而是显式标注 empty_reply 引导前端单列重试。
    if _needs_empty_assistant_fallback(collected_segments, response_text):
        turn_state["empty_reply"] = True
        notice_text = "本轮未输出有效正文（可能模型空返回或中途中断），可点击「重试本列」单独重跑。"
        yield _encode_sse({
            "type": "system_notice",
            "kind": "empty_assistant_fallback",
            "agent_id": agent_id,
            "content": notice_text,
        })
        return

    turn_state["response_text"] = response_text
    built_payload = _build_session_payload_from_segments(
        collected_segments,
        response_text,
        agent_id,
    )
    if resolved_model:
        built_payload["model"] = str(resolved_model)
    built_payload["duration_ms"] = duration_ms
    if collected_credits_used is not None:
        built_payload["credits_used"] = collected_credits_used
    turn_state["payload"] = built_payload


async def _persist_collab_messages(
    session_id: str,
    user_message: str,
    responses: Union[Sequence[Tuple[str, str]], Dict[str, str]],
    payloads: Union[Sequence[Optional[Dict[str, Any]]], Dict[str, Dict[str, Any]], None] = None,
    parallel_group_id: Optional[str] = None,
    lane_agent_id: Optional[str] = None,
    skip_user_message: bool = False,
) -> None:
    session_mgr = get_session_manager()
    collab_session = await session_mgr.get_session(session_id)
    if not collab_session:
        return

    # 仅在独立泳道追问（lane_agent_id + parallel_group_id）时给 user 消息打上泳道归属，
    # 刷新后才能还原到对应角色的列内部；首轮并行议题 user 消息仍留在主时间线（不带 group_id）。
    # 单列重试（skip_user_message=True）时跳过重复落盘 user 消息，仅补写该角色自己的 assistant 记录。
    if not skip_user_message:
        user_extra_kwargs: Dict[str, Any] = {}
        if parallel_group_id and lane_agent_id:
            user_extra_kwargs["parallel_group_id"] = parallel_group_id
            user_extra_kwargs["lane_agent_id"] = lane_agent_id
        await session_mgr.append_message(session_id, "user", user_message, **user_extra_kwargs)

    # 兼容新旧两种调用形态：
    # - 新形态：有序序列 [(agent_id, response_text), ...]，支持同轮同一角色多次发言（如 a→b→a）
    # - 旧形态：Dict[agent_id, response_text]
    if isinstance(responses, dict):
        ordered_items: List[Tuple[str, str]] = list(responses.items())
    else:
        ordered_items = list(responses)

    for idx, (agent_id, response_text) in enumerate(ordered_items):
        raw_payload: Optional[Dict[str, Any]] = None
        if isinstance(payloads, dict):
            raw_payload = payloads.get(agent_id)
        elif isinstance(payloads, (list, tuple)) and idx < len(payloads):
            raw_payload = payloads[idx]
        payload = _resolve_runtime_message_payload(raw_payload, response_text, agent_id)
        # 协作消息走 OpenAI std 写盘（仅并行盲答 / 独立泳道轮或携带元数据时附加字段，保持旧桩兼容）
        extra_kwargs: Dict[str, Any] = {}
        if parallel_group_id:
            extra_kwargs["parallel_group_id"] = parallel_group_id
        if lane_agent_id:
            extra_kwargs["lane_agent_id"] = lane_agent_id
        if isinstance(raw_payload, dict):
            if raw_payload.get("model"):
                extra_kwargs["model"] = str(raw_payload["model"])
            dur = raw_payload.get("duration_ms")
            if isinstance(dur, int) and not isinstance(dur, bool) and dur >= 0:
                extra_kwargs["duration_ms"] = dur
            cred = raw_payload.get("credits_used")
            if isinstance(cred, (int, float)) and not isinstance(cred, bool):
                extra_kwargs["credits_used"] = float(cred)
        await session_mgr.append_assistant_structured(
            session_id,
            segments=payload.get("segments", []),
            text=response_text,
            agent_id=agent_id,
            **extra_kwargs,
        )


def _resolve_runtime_message_payload(
    payload: Optional[Dict[str, Any]],
    response_text: str,
    agent_id: str,
) -> Dict[str, Any]:
    if isinstance(payload, dict) and isinstance(payload.get("segments"), list) and payload.get("segments"):
        return payload
    return _build_session_payload_from_segments(None, response_text, agent_id)


def _build_consult_message_payload(
    agent_id: str,
    agent_name: str,
    response_text: str,
    timestamp: Optional[str] = None,
    runtime_events: Optional[List[Dict[str, Any]]] = None,
) -> Dict:
    """构造征求意见消息的标准返回/持久化结构。"""
    safe_response = (response_text or "").strip()
    display_content = f"【征求意见 · {agent_name}】\n{safe_response}"
    segments: List[Dict[str, Any]] = []
    for event in runtime_events or []:
        if not isinstance(event, dict) or event.get("type") == "content":
            continue
        _collect_runtime_event(segments, event, agent_id=agent_id)
    segments.append({
        "id": len(segments),
        "type": "text",
        "content": display_content,
        "agent_id": agent_id,
    })
    payload = _build_session_payload_from_segments(segments, display_content, agent_id)
    return {
        "role": "assistant",
        "content": payload["content"],
        "timestamp": timestamp or datetime.now().isoformat(),
        "segments": payload["segments"],
    }

@router.post("/social/consult")
async def consult_agent(body: ConsultRequest):
    """征求另一角色的一次性意见，并回流到当前主聊天。"""
    if not body.from_agent or not body.from_session or not body.to_agent:
        raise HTTPException(status_code=400, detail="缺少 from_agent / from_session / to_agent")

    session_mgr = get_session_manager()
    session = await session_mgr.get_session(body.from_session)
    if not session:
        raise HTTPException(status_code=404, detail="原会话不存在")

    agent_mgr = get_agent_manager()
    to_agent_info = agent_mgr.get_agent(body.to_agent)
    if not to_agent_info:
        raise HTTPException(status_code=404, detail=f"角色 {body.to_agent} 不存在")

    from_agent_info = agent_mgr.get_agent(body.from_agent) or {}
    from_agent_name = str(from_agent_info.get("name") or body.from_agent)
    consulted_name = str(to_agent_info.get("name") or body.to_agent)
    consult_question = (body.question or body.reason or "").strip() or "请基于当前对话，补充你最值得参考的一点意见。"

    clean_attachments = [str(p).strip() for p in (body.attachments or []) if str(p).strip()]

    # @ 召唤路径：把用户的 `@角色 问题` 原样落盘到当前会话，确保刷新后对话完整可回溯
    if body.persist_user_message:
        raw_user_text = (body.raw_user_message or "").strip() or f"@{consulted_name} {consult_question}"
        if clean_attachments:
            raw_user_text = _format_agent_message_with_attachments(raw_user_text, clean_attachments, None)
        await session_mgr.append_message(
            session.id,
            "user",
            raw_user_text,
            client_id=body.user_client_id,
        )
        session = await session_mgr.get_session(body.from_session) or session

    normalized_history = []
    for item in session.conversation_history:
        role = item.get("role")
        content = item.get("content", "")
        if role == "assistant":
            content = _extract_assistant_text(content)
        if role in ("user", "assistant") and isinstance(content, str) and content.strip():
            normalized_history.append({"role": role, "content": content})

    # 若刚刚落盘了本次 @ 用户消息，避免在 conversation_history 与 consult_prompt 里重复两份
    if body.persist_user_message and normalized_history and normalized_history[-1].get("role") == "user":
        normalized_history = normalized_history[:-1]

    consulted_agent = _resolve_collab_agent(body.to_agent)
    if not consulted_agent:
        raise HTTPException(status_code=404, detail=f"角色 {body.to_agent} 不可用")

    # per-agent model routing 阶段 3 Commit 3.3：consult LLM 调用用新 resolve 路径
    # 老调用 _configure_runtime_model(consulted_agent) 不传 override，走全局默认；
    # 新路径 resolve 不传 override，同义。
    consult_call_config = None
    try:
        consult_call_config = resolve_call_model_config(
            agent_id=body.to_agent,
            override=None,
        )
    except ModelResolutionError as exc:
        logger.warning("[CONSULT-RESOLVE-FAIL] agent=%s err=%s", body.to_agent, exc)

    # 注入被召唤角色对主聊角色的第一人称伙伴印象（陌生 / 初识 / 熟络 / 默契）
    peer_section = ""
    try:
        from backend.peer_impressions import format_collab_peers_section

        peer_section = format_collab_peers_section(
            body.to_agent,
            [body.from_agent],
            peer_names={body.from_agent: from_agent_name},
            clean_blind=False,
            allow_peer_notes=True,
        )
    except Exception as exc:
        logger.debug("[CONSULT] peer_impressions skipped: %s", exc)

    system_extra_parts = [
        "## 临时召唤 · 征求意见任务\n"
        f"你现在不是来接管主聊天，而是用户在与 {from_agent_name} 的单聊中通过 @{consulted_name} 临时喊你进来说一句。\n"
        "请基于已有对话上下文和工作区事实，以你自己的性格给出直接、有价值的补充意见或独立判断。\n"
        "不要假装自己已经接管整个对话，也不要要求切换模式。",
    ]
    if peer_section:
        system_extra_parts.append(peer_section)
    system_extra = "\n\n".join(system_extra_parts)

    formatted_question = (
        _format_agent_message_with_attachments(consult_question, clean_attachments, consult_call_config)
        if clean_attachments
        else consult_question
    )
    consult_prompt = (
        f"用户在与主聊角色 {from_agent_name} 的对话中 @{consulted_name} 征求你的看法：\n"
        f"{formatted_question}"
    )
    display_prefix = f"【征求意见 · {consulted_name}】\n"

    consult_ws = getattr(session, "workspace_path", None)
    if isinstance(consult_ws, str):
        consult_ws = consult_ws.strip() or None
    else:
        consult_ws = None
    consult_scene_topic = str(getattr(session, "title", None) or consult_question[:40]).strip()[:40]

    async def persist_consult_response(
        response_text: str,
        timestamp: Optional[str] = None,
        runtime_events: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict:
        message_payload = _build_consult_message_payload(
            body.to_agent,
            consulted_name,
            response_text,
            timestamp=timestamp,
            runtime_events=runtime_events,
        )
        # 协作场景的 consult 响应也走 OpenAI std 写盘（带 client_id 供前端乐观气泡一对一对账）
        await session_mgr.append_assistant_structured(
            session.id,
            segments=message_payload.get("segments", []),
            text=message_payload["content"],
            client_id=body.assistant_client_id,
            agent_id=body.to_agent,
        )
        # 0 Token 确定性共事骨架：同一会话内的 @ 召唤去重计 1 次共事
        try:
            from backend.peer_impressions import record_collab_encounter

            if hasattr(agent_mgr, "get_agent_config"):
                if agent_mgr.get_agent_config(body.to_agent) is not None:
                    await asyncio.to_thread(
                        record_collab_encounter,
                        body.to_agent,
                        body.from_agent,
                        scene_id=f"consult_{session.id}",
                        peer_name=from_agent_name,
                        topic=consult_scene_topic,
                        peer_role="主聊伙伴",
                    )
                if agent_mgr.get_agent_config(body.from_agent) is not None:
                    await asyncio.to_thread(
                        record_collab_encounter,
                        body.from_agent,
                        body.to_agent,
                        scene_id=f"consult_{session.id}",
                        peer_name=consulted_name,
                        topic=consult_scene_topic,
                        peer_role="临时顾问",
                    )
        except Exception as exc:
            logger.debug("[CONSULT] record_collab_encounter skipped: %s", exc)
        return message_payload

    def build_success_response(response_text: str, message_payload: Dict) -> Dict:
        return {
            "status": "success",
            "session_id": session.id,
            "question": consult_question,
            "agent_id": body.to_agent,
            "agent_name": consulted_name,
            "response": response_text,
            "message": message_payload,
        }

    def build_error_payload(exc: Exception) -> tuple[int, Dict]:
        status_code = 502
        error_message = getattr(exc, "message", None) or str(exc)
        error_code = getattr(getattr(exc, "code", None), "value", None)
        retryable = bool(getattr(exc, "retryable", False))
        retry_after_ms = getattr(exc, "retry_after_ms", None)

        if isinstance(exc, HTTPException):
            status_code = exc.status_code
            error_message = str(exc.detail)
            error_code = "http_error"
            retryable = False
            retry_after_ms = None
        elif error_code == "authentication":
            status_code = 401
        elif error_code == "rate_limit":
            status_code = 429
        elif error_code == "overloaded":
            status_code = 503
        elif error_code == "context_too_long":
            status_code = 400
        elif error_code == "response_format_error":
            status_code = 422
        elif error_code == "network_error":
            status_code = 502

        payload = {
            "status": "error",
            "session_id": session.id,
            "question": consult_question,
            "agent_id": body.to_agent,
            "agent_name": consulted_name,
            "error": error_message,
            "error_code": error_code or "unknown",
            "retryable": retryable,
        }
        if retry_after_ms is not None:
            payload["retry_after_ms"] = retry_after_ms
        return status_code, payload

    from backend.tools.builtin.peer_impression_tool import bind_peer_impression_scope

    def _enter_consult_runtime_context():
        wd_tok = None
        perm_tok = None
        if consult_ws:
            try:
                from backend.tools.builtin.file_tools import _current_working_directory_var
                wd_tok = _current_working_directory_var.set(consult_ws)
            except Exception:
                wd_tok = None
        if body.permission_mode:
            try:
                from backend.tools.defense.permission_gate import (
                    EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR,
                    normalize_permission_mode as _norm_perm,
                )
                perm_tok = _PERM_MODE_VAR.set(_norm_perm(body.permission_mode))
            except Exception:
                perm_tok = None
        return wd_tok, perm_tok

    def _exit_consult_runtime_context(wd_tok, perm_tok):
        if perm_tok is not None:
            try:
                from backend.tools.defense.permission_gate import EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR
                _PERM_MODE_VAR.reset(perm_tok)
            except Exception:
                pass
        if wd_tok is not None:
            try:
                from backend.tools.builtin.file_tools import _current_working_directory_var
                _current_working_directory_var.reset(wd_tok)
            except Exception:
                pass

    if not body.stream:
        wd_tok, perm_tok = _enter_consult_runtime_context()
        try:
            with (
                use_call_config(consult_call_config),
                bind_peer_impression_scope(
                    body.to_agent,
                    [body.from_agent],
                    peer_names={body.from_agent: from_agent_name},
                    scene_topic=consult_scene_topic,
                    allow_note=True,
                ),
            ):
                run_result = await consulted_agent.run_collected(
                    user_message=consult_prompt,
                    session_id=body.from_session,
                    conversation_history=normalized_history,
                    system_extra=system_extra,
                    collect_events=True,
                )
            response_text = (run_result.get("text") or "").strip()
            runtime_events = [
                event
                for event in (run_result.get("events") or [])
                if isinstance(event, dict)
            ]
            response_text = response_text.strip()
            if not response_text:
                raise ValueError("征求意见失败：未获得有效回复")

            message_payload = await persist_consult_response(
                response_text,
                runtime_events=runtime_events,
            )
            return build_success_response(response_text, message_payload)
        except Exception as e:
            status_code, payload = build_error_payload(e)
            return JSONResponse(status_code=status_code, content=payload)
        finally:
            _exit_consult_runtime_context(wd_tok, perm_tok)

    def encode_sse(payload: Dict) -> str:
        return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"

    async def generate():
        response_text = ""
        runtime_events: List[Dict[str, Any]] = []
        start_timestamp = datetime.now().isoformat()
        wd_tok, perm_tok = _enter_consult_runtime_context()
        try:
            yield encode_sse({
                "type": "consult_start",
                "session_id": session.id,
                "agent_id": body.to_agent,
                "agent_name": consulted_name,
                "question": consult_question,
                "display_prefix": display_prefix,
                "timestamp": start_timestamp,
            })

            with (
                use_call_config(consult_call_config),
                bind_peer_impression_scope(
                    body.to_agent,
                    [body.from_agent],
                    peer_names={body.from_agent: from_agent_name},
                    scene_topic=consult_scene_topic,
                    allow_note=True,
                ),
            ):
                async for event in consulted_agent.chat(
                    user_message=consult_prompt,
                    stream=True,
                    session_id=body.from_session,
                    conversation_history=normalized_history,
                    system_extra=system_extra,
                ):
                    etype = event.get("type", "content")
                    payload = _build_runtime_transport_event(
                        event,
                        agent_id=body.to_agent,
                        session_id=session.id,
                    )
                    if payload is None:
                        continue
                    runtime_events.append(dict(event))
                    if etype == "content":
                        response_text += event.get("text", "")
                    yield encode_sse(payload)

            response_text_stripped = response_text.strip()
            if not response_text_stripped:
                raise ValueError("征求意见失败：未获得有效回复")

            message_payload = await persist_consult_response(
                response_text_stripped,
                timestamp=start_timestamp,
                runtime_events=runtime_events,
            )
            yield encode_sse({
                "type": "consult_end",
                "status": "success",
                "session_id": session.id,
                "question": consult_question,
                "agent_id": body.to_agent,
                "agent_name": consulted_name,
                "response": response_text_stripped,
                "message": message_payload,
            })
            yield "data: [DONE]\n\n"
        except Exception as e:
            _, payload = build_error_payload(e)
            payload["type"] = "error"
            yield encode_sse(payload)
            yield "data: [DONE]\n\n"
        finally:
            _exit_consult_runtime_context(wd_tok, perm_tok)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        }
    )

@router.post("/social/collab-chat")
async def collab_chat(body: CollabChatRequest):
    """协作对话 SSE 流

    用户发消息 → Orchestrator 安排发言顺序
    → 各角色依次流式回复 → 回复注入下一个角色的上下文
    → 所有角色回复完毕 → 场景推进
    首次请求创建正式 session，解散时删除。
    """
    orch = get_orchestrator()
    agent_mgr = get_agent_manager()
    session_mgr = get_session_manager()

    # 确定 scene_id：优先从请求体，其次从 session metadata
    scene_id = body.scene_id
    if not scene_id and body.session_id:
        # 从 session metadata 恢复 scene_id
        existing_session = await session_mgr.get_session(body.session_id)
        if existing_session and existing_session.metadata.get("scene_id"):
            scene_id = existing_session.metadata["scene_id"]

    if not scene_id:
        raise HTTPException(status_code=400, detail="缺少 scene_id 且无法从 session 恢复")

    scene = orch.get_scene(scene_id)
    if not scene:
        raise HTTPException(status_code=404, detail=f"场景 {scene_id} 不存在")

    clean_attachments = [
        str(p).strip()
        for p in (body.attachments or [])
        if isinstance(p, str) and p.strip()
    ]
    raw_message = (body.message or "").strip()
    if not raw_message and not clean_attachments:
        raise HTTPException(status_code=400, detail="消息内容与附件不能同时为空")
    effective_base_message = body.message if raw_message else _DEFAULT_ATTACHMENT_ONLY_PROMPT
    persisted_user_message = (
        effective_base_message + _build_collab_attachment_footer(clean_attachments, has_vision=None)
        if clean_attachments
        else effective_base_message
    )

    # Session 管理
    session_id = body.session_id
    collab_session_obj = None
    if not body.session_id:
        # 首次请求，创建正式 session
        participant_names = []
        for pid in scene.participants:
            info = agent_mgr.get_agent(pid)
            participant_names.append(info.get("name", pid) if info else pid)
        # 同上方 create_collab_scene：标题只放参与者，场景类型走前端 tag。
        title = '、'.join(participant_names) if participant_names else "协作"
        lazy_meta: Dict[str, Any] = {}
        raw_ctx = getattr(scene, "shared_context", None)
        if isinstance(raw_ctx, dict):
            for meta_key in (
                "source_session_id",
                "source_agent_id",
                "source_session_title",
                "playbook_id",
                "playbook_label",
            ):
                val = raw_ctx.get(meta_key)
                if isinstance(val, str) and val.strip():
                    lazy_meta[meta_key] = val.strip()
        collab_session_obj = await session_mgr.create_session(
            agent_id=scene.participants[0] if scene.participants else "default",
            title=title,
            model=body.model,
            collab_type="scene",
            scene_id=scene_id,
            scene_type=scene.scene_type,
            participants=list(scene.participants or []),
            metadata=lazy_meta or None,
        )
        session_id = collab_session_obj.id
    else:
        try:
            collab_session_obj = await session_mgr.get_session(session_id)
        except Exception:
            collab_session_obj = None

    if (
        body.workspace_path
        and collab_session_obj is not None
        and hasattr(collab_session_obj, "set_workspace_path")
    ):
        try:
            if getattr(collab_session_obj, "workspace_path", None) != body.workspace_path.strip():
                collab_session_obj.set_workspace_path(body.workspace_path)
        except Exception as ws_exc:
            logger.warning("[collab_chat] bind workspace_path failed: %s", ws_exc)

    orch = get_orchestrator()
    scene = orch.get_scene(scene_id)
    if not scene:
        raise HTTPException(status_code=404, detail="场景不存在")
    if not scene.is_active:
        raise HTTPException(status_code=400, detail="场景已结束")

    session_mgr = get_session_manager()
    agent_mgr = get_agent_manager()

    async def stream_collab():
        """协作聊天 SSE 流"""
        import asyncio as _asyncio

        # 首条事件返回 session_id
        yield _encode_sse({"type": "session_info", "session_id": session_id})

        # 确定发言顺序
        # 优先级：speakers（新版多选+排序）> from_agent（旧版单人插队）> 默认 turn_order
        # speakers 语义：只让列表里的人按指定顺序发言，允许同一角色重复出现（如 a→b→a）。
        # 校验：每项必须是当前场景参与者；非参与者直接丢弃，避免后端拒绝整条请求带来糟糕 UX。
        participant_set = set(scene.participants or [])
        if body.speakers:
            turn_order = [aid for aid in body.speakers if aid in participant_set]
            # 全被过滤光（前端传了一堆 stale id）→ 退回默认顺序，至少能让群里有人发言。
            if not turn_order:
                turn_order = list(scene.turn_order)
        else:
            turn_order = list(scene.turn_order)
            if body.from_agent and body.from_agent in turn_order:
                # 指定角色先发言（旧版单人插队语义）
                turn_order.remove(body.from_agent)
                turn_order.insert(0, body.from_agent)

        def _build_scene_prompt_for(
            agent_id: str,
            agent_name: str,
            *,
            blind_parallel: bool = False,
            read_only_guard: bool = False,
            worktree_info: Optional[Dict[str, Any]] = None,
        ) -> str:
            from backend.peer_impressions import build_collab_peer_info

            peer_names: Dict[str, str] = {}
            for other_id in scene.participants:
                if other_id != agent_id:
                    other_agents = agent_mgr.get_agent(other_id)
                    peer_names[other_id] = other_agents.get("name", other_id) if other_agents else other_id

            other_info = build_collab_peer_info(
                agent_id,
                scene.participants,
                peer_names=peer_names,
                clean_blind=bool(body.clean_blind),
            )
            allow_peer_notes = bool(not body.clean_blind and not blind_parallel and len(peer_names) > 0)
            prompt_text = orch.build_scene_system_prompt(
                scene=scene,
                agent_id=agent_id,
                agent_name=agent_name,
                other_agents_info=other_info,
                blind_parallel=blind_parallel,
                clean_blind=bool(body.clean_blind),
                allow_peer_notes=allow_peer_notes,
            )
            if blind_parallel and worktree_info and worktree_info.get("worktree_path"):
                wt_path = worktree_info["worktree_path"]
                wt_branch = worktree_info.get("branch") or ""
                wt_base = worktree_info.get("base_branch") or worktree_info.get("base_commit") or "HEAD"
                prompt_text += (
                    f"\n- 【独立 Git Worktree 沙箱】你当前工作在专属隔离沙箱目录 `{wt_path}`"
                    f"（独立分支 `{wt_branch}`，基线 `{wt_base}`）。"
                    "你在此目录中的文件修改、新建与命令验证完全隔离于主工作区及其他并行角色，不会互相覆盖。"
                    "如需落地方案或实证验证，请直接修改代码并运行单测，并在最终回复中简述改动的路径与验证结果。"
                )
            elif blind_parallel and read_only_guard:
                prompt_text += (
                    "\n- 【并行盲审只读护栏】当前处于多角色并发只读调研模式，仅允许读取文件、检索代码、只读分析与回答；"
                    "写文件、改代码、执行有副作用命令会被系统安全拦截以防多角色互相覆盖工作区。请专注给出基于实证的判断与方案，拍板后再由指定角色落地执行。"
                )
            return prompt_text

        def _attach_turn_meta(
            event_payload: Dict[str, Any],
            turn_state: Dict[str, Any],
            fallback_model: Optional[str],
            fallback_duration_ms: Optional[int],
        ) -> None:
            model_val = turn_state.get("model") or fallback_model
            if model_val:
                event_payload["model"] = str(model_val)
            dur_val = turn_state.get("duration_ms")
            if dur_val is None:
                dur_val = fallback_duration_ms
            if isinstance(dur_val, int) and dur_val >= 0:
                event_payload["duration_ms"] = dur_val
            cred_val = turn_state.get("credits_used")
            if isinstance(cred_val, (int, float)) and not isinstance(cred_val, bool):
                event_payload["credits_used"] = float(cred_val)

        def _enrich_resolved_payload(
            resolved_payload: Dict[str, Any],
            turn_state: Dict[str, Any],
            fallback_model: Optional[str],
        ) -> Dict[str, Any]:
            model_val = turn_state.get("model") or fallback_model
            dur_val = turn_state.get("duration_ms")
            cred_val = turn_state.get("credits_used")
            if not (model_val or dur_val is not None or cred_val is not None):
                return resolved_payload
            enriched = dict(resolved_payload)
            if model_val:
                enriched["model"] = str(model_val)
            if isinstance(dur_val, int) and dur_val >= 0:
                enriched["duration_ms"] = dur_val
            if isinstance(cred_val, (int, float)) and not isinstance(cred_val, bool):
                enriched["credits_used"] = float(cred_val)
            return enriched

        # 收集各角色回复（按真实发言顺序保留，允许同轮同一角色重复发言如 a→b→a），注入后续角色上下文
        accumulated_turns: List[Tuple[str, str, Dict[str, Any]]] = []
        parallel_group_id: Optional[str] = None
        lane_agent_id: Optional[str] = None
        skip_user_message_persist = False
        parallel_order = list(dict.fromkeys(turn_order)) if body.mode == "parallel" else []
        use_parallel = body.mode == "parallel" and len(parallel_order) >= 2
        use_lane = (
            not use_parallel
            and body.mode == "lane"
            and bool(body.parallel_group_id)
            and len(turn_order) >= 1
        )

        # 解析本轮生效的执行权限档位：
        # - 并行盲答 / 独立泳道开启 read_only_blind 时强制只读调研（防止多角色并发写坏同一工作区）
        # - 其余按请求显式传入的 permission_mode（默认向下兼容 auto）
        try:
            from backend.tools.defense.permission_gate import (
                normalize_permission_mode as _norm_perm,
                set_session_auto_approved as _set_session_auto_approved,
            )
            requested_perm_mode = _norm_perm(body.permission_mode)
            effective_perm_mode = (
                "readonly"
                if (body.read_only_blind and (use_parallel or use_lane))
                else requested_perm_mode
            )
            if effective_perm_mode in ("readonly", "confirm") and session_id:
                _set_session_auto_approved(session_id, False)
        except Exception:
            requested_perm_mode = "auto"
            effective_perm_mode = "auto"

        blind_read_only_active = bool(body.read_only_blind and (use_parallel or use_lane) and effective_perm_mode == "readonly")

        if use_parallel:
            # ===== 并行盲答模式：全部目标角色并发独立思考与流式输出，互不见本轮他人回复 =====
            parallel_entries: List[Tuple[int, str, str, Any]] = []
            for aid in parallel_order:
                info = agent_mgr.get_agent(aid)
                if not info:
                    continue
                cfg = _resolve_collab_call_config_safe(aid, body.model, collab_session_obj)
                parallel_entries.append((len(parallel_entries), aid, info.get("name", aid), cfg))

            if len(parallel_entries) >= 2:
                parallel_group_id = f"pg_{uuid.uuid4().hex[:10]}"
                total_parallel = len(parallel_entries)

                yield _encode_sse({
                    "type": "parallel_start",
                    "parallel_group_id": parallel_group_id,
                    "participants": [aid for _, aid, _, _ in parallel_entries],
                    "total_turns": total_parallel,
                })

                # 沙箱并跑（每泳道独立 Git Worktree）：开启时为每个角色在 .lry/worktrees/ 建出隔离目录与分支
                wave_worktrees: Dict[str, Dict[str, Any]] = {}
                if body.worktree_sandbox:
                    base_git_dir = _resolve_collab_git_base_dir(collab_session_obj, body.workspace_path)
                    manifest, wt_warn = await _provision_lane_worktrees(
                        base_git_dir,
                        parallel_group_id,
                        [aid for _, aid, _, _ in parallel_entries],
                    )
                    if manifest and manifest.get("lanes"):
                        wave_worktrees = manifest["lanes"]
                        _persist_scene_lane_worktrees(
                            orch,
                            scene,
                            parallel_group_id,
                            repo_root=manifest["repo_root"],
                            base_branch=manifest["base_branch"],
                            base_commit=manifest["base_commit"],
                            lanes=wave_worktrees,
                        )
                        yield _encode_sse({
                            "type": "worktree_ready",
                            "parallel_group_id": parallel_group_id,
                            "repo_root": manifest["repo_root"],
                            "base_branch": manifest["base_branch"],
                            "base_commit": manifest["base_commit"],
                            "lanes": wave_worktrees,
                        })
                    if wt_warn:
                        yield _encode_sse({
                            "type": "worktree_error",
                            "parallel_group_id": parallel_group_id,
                            "error": wt_warn,
                        })

                # 按确定顺序预先推送全部 agent_start（含各自模型标识），前端立即固定出左到右并列对比卡片
                for slot_idx, aid, aname, cfg in parallel_entries:
                    start_ev: Dict[str, Any] = {
                        "type": "agent_start",
                        "agent_id": aid,
                        "agent_name": aname,
                        "turn": slot_idx + 1,
                        "total_turns": total_parallel,
                        "mode": "parallel",
                        "parallel_group_id": parallel_group_id,
                    }
                    start_model = _resolve_collab_model_hint(aid, cfg, body.model)
                    if start_model:
                        start_ev["model"] = str(start_model)
                    yield _encode_sse(start_ev)

                out_queue: "asyncio.Queue[Tuple[str, Any]]" = asyncio.Queue()
                results_by_slot: Dict[int, Tuple[str, str, Dict[str, Any]]] = {}
                parallel_sem = asyncio.Semaphore(PARALLEL_MAX_CONCURRENCY)

                async def _run_parallel_worker(slot_idx: int, aid: str, aname: str, cfg: Any) -> None:
                    strict_token = _collab_strict_sidecar_var.set(True)
                    clean_token = _skip_memory_context_var.set(bool(body.clean_blind))
                    lane_wt = wave_worktrees.get(aid)
                    wt_token = _collab_lane_worktree_var.set(
                        lane_wt["worktree_path"] if lane_wt and lane_wt.get("worktree_path") else None
                    )
                    # 已物理隔离到独立 Worktree 的泳道解除只读盲审拦截，按用户所选权限档位执行；
                    # 未隔离的泳道（普通盲审或沙箱创建失败）仍受只读护栏保护。
                    worker_perm_mode = requested_perm_mode if lane_wt else effective_perm_mode
                    worker_ro_guard = bool(blind_read_only_active and not lane_wt)
                    perm_token = None
                    try:
                        from backend.tools.defense.permission_gate import EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR
                        perm_token = _PERM_MODE_VAR.set(worker_perm_mode)
                    except Exception:
                        perm_token = None
                    resolved_model_hint = _resolve_collab_model_hint(aid, cfg, body.model)
                    try:
                        async with parallel_sem:
                            worker_started = time.monotonic()
                            scene_prompt = _build_scene_prompt_for(
                                aid,
                                aname,
                                blind_parallel=True,
                                read_only_guard=worker_ro_guard,
                                worktree_info=lane_wt,
                            )
                            agent = _resolve_collab_agent(aid)
                            if not agent:
                                await out_queue.put(("chunk", _encode_sse({
                                    "type": "agent_error",
                                    "agent_id": aid,
                                    "error": "角色不可用",
                                    "parallel_group_id": parallel_group_id,
                                })))
                                return

                            blind_user_message = f"用户说：{_format_agent_message_with_attachments(effective_base_message, clean_attachments, cfg)}"
                            turn_state: Dict[str, Any] = {}
                            _mode_tok = _collab_turn_mode_var.set("blind_parallel")
                            _att_tok = _collab_turn_attachments_var.set(tuple(clean_attachments))
                            try:
                                async for chunk in _stream_collab_agent_turn(
                                    agent=agent,
                                    agent_id=aid,
                                    user_message=blind_user_message,
                                    session_id=session_id,
                                    system_extra=scene_prompt,
                                    requested_model=body.model,
                                    turn_state=turn_state,
                                ):
                                    await out_queue.put(("chunk", chunk))
                            finally:
                                _collab_turn_mode_var.reset(_mode_tok)
                                _collab_turn_attachments_var.reset(_att_tok)

                            elapsed_ms = max(0, int(round((time.monotonic() - worker_started) * 1000)))
                            if turn_state.get("error"):
                                err_ev: Dict[str, Any] = {
                                    "type": "agent_error",
                                    "agent_id": aid,
                                    "error": turn_state["error"],
                                    "parallel_group_id": parallel_group_id,
                                }
                                _attach_turn_meta(err_ev, turn_state, resolved_model_hint, elapsed_ms)
                                await out_queue.put(("chunk", _encode_sse(err_ev)))
                                return

                            if turn_state.get("empty_reply"):
                                empty_end_ev: Dict[str, Any] = {
                                    "type": "agent_end",
                                    "agent_id": aid,
                                    "agent_name": aname,
                                    "parallel_group_id": parallel_group_id,
                                    "empty_reply": True,
                                }
                                _attach_turn_meta(empty_end_ev, turn_state, resolved_model_hint, elapsed_ms)
                                await out_queue.put(("chunk", _encode_sse(empty_end_ev)))
                                return

                            response_text = turn_state.get("response_text", "")
                            resolved_payload = _enrich_resolved_payload(
                                _resolve_runtime_message_payload(
                                    turn_state.get("payload"),
                                    response_text,
                                    aid,
                                ),
                                turn_state,
                                resolved_model_hint,
                            )
                            results_by_slot[slot_idx] = (aid, response_text, resolved_payload)
                            end_ev: Dict[str, Any] = {
                                "type": "agent_end",
                                "agent_id": aid,
                                "agent_name": aname,
                                "parallel_group_id": parallel_group_id,
                            }
                            _attach_turn_meta(end_ev, turn_state, resolved_model_hint, elapsed_ms)
                            await out_queue.put(("chunk", _encode_sse(end_ev)))
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        await out_queue.put(("chunk", _encode_sse({
                            "type": "agent_error",
                            "agent_id": aid,
                            "error": str(exc),
                            "parallel_group_id": parallel_group_id,
                        })))
                    finally:
                        if perm_token is not None:
                            try:
                                from backend.tools.defense.permission_gate import EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR
                                _PERM_MODE_VAR.reset(perm_token)
                            except Exception:
                                pass
                        _collab_lane_worktree_var.reset(wt_token)
                        _skip_memory_context_var.reset(clean_token)
                        _collab_strict_sidecar_var.reset(strict_token)
                        await out_queue.put(("done", slot_idx))

                worker_tasks = [
                    asyncio.create_task(_run_parallel_worker(slot_idx, aid, aname, cfg))
                    for slot_idx, aid, aname, cfg in parallel_entries
                ]
                try:
                    finished = 0
                    while finished < len(worker_tasks):
                        kind, payload_item = await out_queue.get()
                        if kind == "done":
                            finished += 1
                            continue
                        if kind == "chunk" and payload_item:
                            yield payload_item
                finally:
                    for task in worker_tasks:
                        if not task.done():
                            task.cancel()
                    if worker_tasks:
                        await asyncio.gather(*worker_tasks, return_exceptions=True)

                # 按原始左到右 slot 顺序落盘，确保刷新后重放顺序与并发展示一致
                for slot_idx in range(total_parallel):
                    if slot_idx in results_by_slot:
                        accumulated_turns.append(results_by_slot[slot_idx])

                yield _encode_sse({
                    "type": "parallel_end",
                    "parallel_group_id": parallel_group_id,
                    "completed_agents": [aid for aid, _, _ in accumulated_turns],
                })
            else:
                use_parallel = False

        if use_lane:
            # ===== 独立泳道单角色追问 / 单列重试模式：仅该角色回应，历史严格隔离（看不见同波次他角支线）=====
            target_lane_agent = turn_order[0]
            parallel_group_id = body.parallel_group_id
            is_retry_lane = bool(body.retry_lane)
            lane_agent_id = target_lane_agent

            if is_retry_lane:
                # 区分「首轮并行失败/空回的单列补答」与「第 2+ 轮泳道追问失败重试」：
                # 若历史里尚无该角色在 parallel_group_id 下的 assistant 记录，属于首轮补答：
                # - 同波其他角色已落盘时跳过重复写 user 消息；
                # - 落盘 assistant 不写 lane_agent_id，刷新后与同波兄弟列平级还原为首轮。
                existing_history = getattr(collab_session_obj, "conversation_history", None) or []
                has_own_wave_turn = any(
                    isinstance(m, dict)
                    and m.get("role") == "assistant"
                    and m.get("parallel_group_id") == parallel_group_id
                    and m.get("agent_id") == target_lane_agent
                    for m in existing_history
                )
                has_any_wave_turn = any(
                    isinstance(m, dict) and m.get("parallel_group_id") == parallel_group_id
                    for m in existing_history
                )
                if not has_own_wave_turn:
                    lane_agent_id = None
                    skip_user_message_persist = has_any_wave_turn

            agent_info = agent_mgr.get_agent(target_lane_agent)
            if agent_info:
                agent_name = agent_info.get("name", target_lane_agent)
                cfg = _resolve_collab_call_config_safe(target_lane_agent, body.model, collab_session_obj)
                resolved_model_hint = _resolve_collab_model_hint(target_lane_agent, cfg, body.model)

                # 独立泳道追问 / 补跑：自动复用该波次下该角色已有的 Git Worktree；
                # 若本波次已启用沙箱（如会中拉新专家补跑）或显式开启 worktree_sandbox 且尚无此列沙箱，则懒建一个同基线沙箱。
                lane_wt_entry: Optional[Dict[str, Any]] = None
                raw_ctx = getattr(scene, "shared_context", None)
                existing_wave_wt = (
                    raw_ctx.get("lane_worktrees", {}).get(parallel_group_id)
                    if isinstance(raw_ctx, dict) and isinstance(raw_ctx.get("lane_worktrees"), dict)
                    else None
                )
                if isinstance(existing_wave_wt, dict) and isinstance(existing_wave_wt.get("lanes"), dict):
                    cand_wt = existing_wave_wt["lanes"].get(target_lane_agent)
                    if (
                        isinstance(cand_wt, dict)
                        and cand_wt.get("status") != "removed"
                        and isinstance(cand_wt.get("worktree_path"), str)
                        and Path(cand_wt["worktree_path"]).is_dir()
                    ):
                        lane_wt_entry = cand_wt

                if lane_wt_entry is None and (body.worktree_sandbox or isinstance(existing_wave_wt, dict)):
                    base_git_dir = (
                        existing_wave_wt.get("repo_root")
                        if isinstance(existing_wave_wt, dict) and existing_wave_wt.get("repo_root")
                        else _resolve_collab_git_base_dir(collab_session_obj, body.workspace_path)
                    )
                    base_ref_hint = (
                        existing_wave_wt.get("base_commit")
                        if isinstance(existing_wave_wt, dict)
                        else None
                    )
                    manifest, wt_warn = await _provision_lane_worktrees(
                        base_git_dir,
                        parallel_group_id,
                        [target_lane_agent],
                        base_ref_override=base_ref_hint,
                    )
                    if manifest and target_lane_agent in manifest.get("lanes", {}):
                        lane_wt_entry = manifest["lanes"][target_lane_agent]
                        _persist_scene_lane_worktrees(
                            orch,
                            scene,
                            parallel_group_id,
                            repo_root=manifest["repo_root"],
                            base_branch=manifest["base_branch"],
                            base_commit=manifest["base_commit"],
                            lanes={target_lane_agent: lane_wt_entry},
                        )
                        yield _encode_sse({
                            "type": "worktree_ready",
                            "parallel_group_id": parallel_group_id,
                            "repo_root": manifest["repo_root"],
                            "base_branch": manifest["base_branch"],
                            "base_commit": manifest["base_commit"],
                            "lanes": {target_lane_agent: lane_wt_entry},
                        })
                    elif wt_warn:
                        yield _encode_sse({
                            "type": "worktree_error",
                            "parallel_group_id": parallel_group_id,
                            "error": wt_warn,
                        })

                lane_perm_mode = requested_perm_mode if lane_wt_entry else effective_perm_mode
                lane_ro_guard = bool(blind_read_only_active and not lane_wt_entry)
                strict_token = _collab_strict_sidecar_var.set(True)
                isolated_token = _collab_isolated_group_var.set(parallel_group_id)
                clean_token = _skip_memory_context_var.set(bool(body.clean_blind))
                retry_token = _collab_retry_lane_var.set(is_retry_lane)
                wt_token = _collab_lane_worktree_var.set(
                    lane_wt_entry["worktree_path"] if lane_wt_entry and lane_wt_entry.get("worktree_path") else None
                )
                perm_token = None
                try:
                    from backend.tools.defense.permission_gate import EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR
                    perm_token = _PERM_MODE_VAR.set(lane_perm_mode)
                except Exception:
                    perm_token = None
                try:
                    lane_started = time.monotonic()
                    scene_prompt = _build_scene_prompt_for(
                        target_lane_agent,
                        agent_name,
                        blind_parallel=True,
                        read_only_guard=lane_ro_guard,
                        worktree_info=lane_wt_entry,
                    )
                    start_ev = {
                        "type": "agent_start",
                        "agent_id": target_lane_agent,
                        "agent_name": agent_name,
                        "turn": 1,
                        "total_turns": 1,
                        "mode": "lane",
                        "parallel_group_id": parallel_group_id,
                    }
                    if lane_agent_id:
                        start_ev["lane_agent_id"] = lane_agent_id
                    if is_retry_lane:
                        start_ev["retry_lane"] = True
                    if resolved_model_hint:
                        start_ev["model"] = str(resolved_model_hint)
                    yield _encode_sse(start_ev)

                    agent = _resolve_collab_agent(target_lane_agent)
                    if not agent:
                        err_ev = {
                            "type": "agent_error",
                            "agent_id": target_lane_agent,
                            "error": "角色不可用",
                            "parallel_group_id": parallel_group_id,
                        }
                        if lane_agent_id:
                            err_ev["lane_agent_id"] = lane_agent_id
                        if is_retry_lane:
                            err_ev["retry_lane"] = True
                        yield _encode_sse(err_ev)
                    else:
                        lane_user_msg = f"用户说：{_format_agent_message_with_attachments(effective_base_message, clean_attachments, cfg)}"
                        turn_state: Dict[str, Any] = {}
                        _mode_tok = _collab_turn_mode_var.set("lane")
                        _att_tok = _collab_turn_attachments_var.set(tuple(clean_attachments))
                        try:
                            async for chunk in _stream_collab_agent_turn(
                                agent=agent,
                                agent_id=target_lane_agent,
                                user_message=lane_user_msg,
                                session_id=session_id,
                                system_extra=scene_prompt,
                                requested_model=body.model,
                                turn_state=turn_state,
                            ):
                                yield chunk
                        finally:
                            _collab_turn_mode_var.reset(_mode_tok)
                            _collab_turn_attachments_var.reset(_att_tok)

                        elapsed_ms = max(0, int(round((time.monotonic() - lane_started) * 1000)))
                        if turn_state.get("error"):
                            err_ev = {
                                "type": "agent_error",
                                "agent_id": target_lane_agent,
                                "error": turn_state["error"],
                                "parallel_group_id": parallel_group_id,
                            }
                            if lane_agent_id:
                                err_ev["lane_agent_id"] = lane_agent_id
                            if is_retry_lane:
                                err_ev["retry_lane"] = True
                            _attach_turn_meta(err_ev, turn_state, resolved_model_hint, elapsed_ms)
                            yield _encode_sse(err_ev)
                        elif turn_state.get("empty_reply"):
                            empty_end_ev = {
                                "type": "agent_end",
                                "agent_id": target_lane_agent,
                                "agent_name": agent_name,
                                "parallel_group_id": parallel_group_id,
                                "empty_reply": True,
                            }
                            if lane_agent_id:
                                empty_end_ev["lane_agent_id"] = lane_agent_id
                            if is_retry_lane:
                                empty_end_ev["retry_lane"] = True
                            _attach_turn_meta(empty_end_ev, turn_state, resolved_model_hint, elapsed_ms)
                            yield _encode_sse(empty_end_ev)
                        else:
                            response_text = turn_state.get("response_text", "")
                            resolved_payload = _enrich_resolved_payload(
                                _resolve_runtime_message_payload(
                                    turn_state.get("payload"),
                                    response_text,
                                    target_lane_agent,
                                ),
                                turn_state,
                                resolved_model_hint,
                            )
                            accumulated_turns.append((target_lane_agent, response_text, resolved_payload))
                            end_ev = {
                                "type": "agent_end",
                                "agent_id": target_lane_agent,
                                "agent_name": agent_name,
                                "parallel_group_id": parallel_group_id,
                            }
                            if lane_agent_id:
                                end_ev["lane_agent_id"] = lane_agent_id
                            if is_retry_lane:
                                end_ev["retry_lane"] = True
                            _attach_turn_meta(end_ev, turn_state, resolved_model_hint, elapsed_ms)
                            yield _encode_sse(end_ev)
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    err_ev = {
                        "type": "agent_error",
                        "agent_id": target_lane_agent,
                        "error": str(e),
                        "parallel_group_id": parallel_group_id,
                    }
                    if lane_agent_id:
                        err_ev["lane_agent_id"] = lane_agent_id
                    if is_retry_lane:
                        err_ev["retry_lane"] = True
                    yield _encode_sse(err_ev)
                finally:
                    if perm_token is not None:
                        try:
                            from backend.tools.defense.permission_gate import EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR
                            _PERM_MODE_VAR.reset(perm_token)
                        except Exception:
                            pass
                    _collab_lane_worktree_var.reset(wt_token)
                    _collab_retry_lane_var.reset(retry_token)
                    _skip_memory_context_var.reset(clean_token)
                    _collab_isolated_group_var.reset(isolated_token)
                    _collab_strict_sidecar_var.reset(strict_token)

        if not use_parallel and not use_lane:
            clean_token = _skip_memory_context_var.set(bool(body.clean_blind))
            perm_token = None
            try:
                from backend.tools.defense.permission_gate import EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR
                perm_token = _PERM_MODE_VAR.set(effective_perm_mode)
            except Exception:
                perm_token = None
            try:
                for idx, agent_id in enumerate(turn_order):
                    try:
                        # 获取角色信息
                        agent_info = agent_mgr.get_agent(agent_id)
                        if not agent_info:
                            continue

                        agent_name = agent_info.get("name", agent_id)
                        cfg = _resolve_collab_call_config_safe(agent_id, body.model, collab_session_obj)
                        resolved_model_hint = _resolve_collab_model_hint(agent_id, cfg, body.model)
                        scene_prompt = _build_scene_prompt_for(agent_id, agent_name, blind_parallel=False)

                        # 构建用户消息（按时间序包含本轮之前所有发言；同轮自己再次发言时标明“你刚才”）
                        context_parts = []
                        context_parts.append(
                            f"用户说：{_format_agent_message_with_attachments(effective_base_message, clean_attachments, cfg)}"
                        )
                        for prev_id, prev_resp, _prev_payload in accumulated_turns:
                            prev_agent = agent_mgr.get_agent(prev_id)
                            prev_name = prev_agent.get("name", prev_id) if prev_agent else prev_id
                            if prev_id == agent_id:
                                context_parts.append(f"{prev_name}（你刚才）说：{prev_resp}")
                            else:
                                context_parts.append(f"{prev_name}说：{prev_resp}")

                        full_message = "\n\n".join(context_parts)

                        # 发送 SSE 事件：角色开始发言
                        start_ev = {
                            "type": "agent_start",
                            "agent_id": agent_id,
                            "agent_name": agent_name,
                            "turn": idx + 1,
                            "total_turns": len(turn_order),
                        }
                        if resolved_model_hint:
                            start_ev["model"] = str(resolved_model_hint)
                        yield _encode_sse(start_ev)

                        # 调用角色 LLM
                        agent = _resolve_collab_agent(agent_id)
                        if not agent:
                            yield _encode_sse({
                                "type": "agent_error",
                                "agent_id": agent_id,
                                "error": "角色不可用",
                            })
                            continue

                        seq_started = time.monotonic()
                        turn_state: Dict[str, Any] = {}
                        _mode_tok = _collab_turn_mode_var.set("sequential")
                        _att_tok = _collab_turn_attachments_var.set(tuple(clean_attachments))
                        from backend.tools.builtin.peer_impression_tool import bind_peer_impression_scope

                        peer_names_for_scope = {
                            pid: (agent_mgr.get_agent(pid) or {}).get("name", pid)
                            for pid in scene.participants
                            if pid != agent_id
                        }
                        scene_shared_ctx = getattr(scene, "shared_context", None)
                        if not isinstance(scene_shared_ctx, dict):
                            scene_shared_ctx = {}
                        scene_topic = str(
                            getattr(scene, "title", None)
                            or scene_shared_ctx.get("playbook_label")
                            or getattr(scene, "trigger", "")
                            or ""
                        )[:40]
                        try:
                            with bind_peer_impression_scope(
                                agent_id,
                                scene.participants,
                                peer_names=peer_names_for_scope,
                                scene_topic=scene_topic,
                                allow_note=not bool(body.clean_blind),
                            ):
                                async for chunk in _stream_collab_agent_turn(
                                    agent=agent,
                                    agent_id=agent_id,
                                    user_message=full_message,
                                    session_id=session_id,
                                    system_extra=scene_prompt,
                                    requested_model=body.model,
                                    turn_state=turn_state,
                                ):
                                    yield chunk
                        finally:
                            _collab_turn_mode_var.reset(_mode_tok)
                            _collab_turn_attachments_var.reset(_att_tok)

                        elapsed_ms = max(0, int(round((time.monotonic() - seq_started) * 1000)))
                        if turn_state.get("error"):
                            err_ev = {
                                "type": "agent_error",
                                "agent_id": agent_id,
                                "error": turn_state["error"],
                            }
                            _attach_turn_meta(err_ev, turn_state, resolved_model_hint, elapsed_ms)
                            yield _encode_sse(err_ev)
                            continue

                        if turn_state.get("empty_reply"):
                            empty_end_ev = {
                                "type": "agent_end",
                                "agent_id": agent_id,
                                "agent_name": agent_name,
                                "empty_reply": True,
                            }
                            _attach_turn_meta(empty_end_ev, turn_state, resolved_model_hint, elapsed_ms)
                            yield _encode_sse(empty_end_ev)
                            continue

                        response_text = turn_state.get("response_text", "")
                        resolved_payload = _enrich_resolved_payload(
                            _resolve_runtime_message_payload(
                                turn_state.get("payload"),
                                response_text,
                                agent_id,
                            ),
                            turn_state,
                            resolved_model_hint,
                        )
                        accumulated_turns.append((agent_id, response_text, resolved_payload))

                        # 发送 SSE 事件：角色发言结束
                        end_ev = {
                            "type": "agent_end",
                            "agent_id": agent_id,
                            "agent_name": agent_name,
                        }
                        _attach_turn_meta(end_ev, turn_state, resolved_model_hint, elapsed_ms)
                        yield _encode_sse(end_ev)

                    except Exception as e:
                        yield _encode_sse({
                            "type": "agent_error",
                            "agent_id": agent_id,
                            "error": str(e),
                        })
                        continue
            finally:
                if perm_token is not None:
                    try:
                        from backend.tools.defense.permission_gate import EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR
                        _PERM_MODE_VAR.reset(perm_token)
                    except Exception:
                        pass
                _skip_memory_context_var.reset(clean_token)

        # ===== 收尾：持久化 + 关系更新 + 推进场景 =====
        # 关键：所有步骤必须容错，确保末尾的 [DONE] 一定被 yield，
        # 否则前端会收到 TypeError: network error（流被异常截断）。
        try:
            if accumulated_turns:
                try:
                    persist_kwargs: Dict[str, Any] = {
                        "session_id": session_id,
                        "user_message": persisted_user_message,
                        "responses": [(aid, text) for aid, text, _ in accumulated_turns],
                        "payloads": [payload for _, _, payload in accumulated_turns],
                    }
                    if parallel_group_id:
                        persist_kwargs["parallel_group_id"] = parallel_group_id
                    if lane_agent_id:
                        persist_kwargs["lane_agent_id"] = lane_agent_id
                    if skip_user_message_persist:
                        persist_kwargs["skip_user_message"] = True
                    await _persist_collab_messages(**persist_kwargs)
                except Exception as e:
                    logger.error("[collab_chat] 持久化协作消息失败: %s", e, exc_info=True)

                try:
                    spoke_ids = {aid for aid, _, _ in accumulated_turns}
                    participants = [pid for pid in scene.participants if pid in spoke_ids]
                    if len(participants) >= 2 and not body.clean_blind:
                        # 0 Token 确定性共事骨架：按 scene_id 去重记录同台共事次数与视角（纯净盲审跳过）
                        from backend.peer_impressions import record_collab_encounter

                        scene_shared_ctx = getattr(scene, "shared_context", None)
                        if not isinstance(scene_shared_ctx, dict):
                            scene_shared_ctx = {}
                        role_assignments = scene_shared_ctx.get("role_assignments")
                        if not isinstance(role_assignments, dict):
                            role_assignments = {}
                        topic_title = str(
                            getattr(scene, "title", None)
                            or scene_shared_ctx.get("playbook_label")
                            or (effective_base_message or "")[:40]
                        ).strip()
                        for agent_a in participants:
                            if not hasattr(agent_mgr, "get_agent_config") or agent_mgr.get_agent_config(agent_a) is None:
                                continue
                            for agent_b in participants:
                                if agent_a == agent_b:
                                    continue
                                b_info = agent_mgr.get_agent(agent_b) or {}
                                b_role_obj = role_assignments.get(agent_b)
                                b_role = (
                                    str(b_role_obj.get("role") or "").strip()
                                    if isinstance(b_role_obj, dict)
                                    else ""
                                )
                                await asyncio.to_thread(
                                    record_collab_encounter,
                                    agent_a,
                                    agent_b,
                                    scene_id=scene_id,
                                    peer_name=str(b_info.get("name") or agent_b),
                                    topic=topic_title,
                                    peer_role=b_role,
                                )
                except Exception as e:
                    logger.error("[collab_chat] 伙伴共事记账失败: %s", e, exc_info=True)

            # 推进场景（用 local scene_id；body.scene_id 在续聊时可能为空）
            # 并行盲答 / 独立泳道阶段不把单人回复写入 scene.shared_context["dialogue_history"]，
            # 防止未合流前通过 system prompt 里的“之前的对话”泄露给兄弟泳道。
            try:
                last_response = (
                    None
                    if (use_parallel or use_lane)
                    else (accumulated_turns[-1][1] if accumulated_turns else None)
                )
                orch.advance_scene(scene_id, last_response)
                updated_scene = orch.get_scene(scene_id)
                is_still_active = updated_scene.is_active if updated_scene else False
                if not is_still_active:
                    try:
                        ended_session = await session_mgr.get_session(session_id)
                        _notify_session_end_for_participants(
                            ended_session,
                            extra_participants=scene.participants,
                            memory_manager_factory=get_memory_manager,
                        )
                    except Exception as end_exc:
                        logger.warning("[collab_chat] 场景自然结束记忆结算失败: %s", end_exc)
                yield _encode_sse({
                    "type": "scene_update",
                    "scene_id": scene_id,
                    "is_active": is_still_active,
                    "phase": updated_scene.phase if updated_scene else "resolved",
                    # 2026-09-29：补 current_turn，前端 header 轮次才能随流实时走。
                    # advance_scene 原地更新 scene 对象；场景被 resolve 移出 _scenes 后
                    # get_scene 返回 None，用路由开头取到的同一对象兜底（同一实例）。
                    "current_turn": (updated_scene.current_turn if updated_scene else scene.current_turn),
                })
            except Exception as e:
                logger.error("[collab_chat] 推进场景失败: %s", e, exc_info=True)
        finally:
            try:
                from backend.tools.defense.permission_gate import (
                    cancel_pending_approvals_for_session as _cancel_perm,
                )
                _cancel_perm(session_id)
            except Exception:
                pass
            # 无论如何都送出终止哨兵，前端才能干净关流
            yield "data: [DONE]\n\n"

    return StreamingResponse(
        stream_collab(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        }
    )

@router.delete("/social/collab-chat/{scene_id}")
async def dismiss_collab_scene(scene_id: str):
    """解散叙事场景（为所有参与角色结算记忆 + 解决场景 + 删除关联 session）"""
    orch = get_orchestrator()
    session_mgr = get_session_manager()
    scene = orch.get_scene(scene_id)
    extra_participants = list(scene.participants) if scene else None

    # 确保磁盘上的协作会话已加载进内存索引（防止重启后未 list_sessions 时漏删导致列表残留）
    load_all = getattr(session_mgr, "_load_all_sessions", None)
    if callable(load_all):
        maybe_coro = load_all()
        if inspect.isawaitable(maybe_coro):
            await maybe_coro

    # 通过 metadata.collab_type + scene_id 查找并清理所有关联 session（即便场景已先 resolve 也能完成收尾）
    sessions_map = getattr(session_mgr, "_sessions", None) or {}
    matched = [
        (sid, sess)
        for sid, sess in list(sessions_map.items())
        if (getattr(sess, "metadata", None) or {}).get("collab_type") == "scene"
        and (getattr(sess, "metadata", None) or {}).get("scene_id") == scene_id
    ]
    for sid, sess in matched:
        _notify_session_end_for_participants(
            sess,
            extra_participants=extra_participants,
            memory_manager_factory=get_memory_manager,
        )
        await session_mgr.delete_session(sid)

    if scene:
        # 解决场景
        orch.resolve_scene(scene_id)
    return {"status": "success", "scene_id": scene_id}
