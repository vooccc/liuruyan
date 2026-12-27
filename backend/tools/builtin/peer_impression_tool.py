"""任务级作用域受控工具：`note_peer_impression`（方案 A · 角色自驱伙伴印象本）。

架构保障：
- 零单例可变状态：作用域严格通过 `contextvars.ContextVar` 绑定（asyncio 并发安全）。
- 仅在允许记录印象的多角色协作轮次暴露（议事厅交锋/自由协作轮、非盲审自主协作室）；
  普通单聊、并行盲答隔离阶段与 `clean_blind` 纯净盲审中完全隐身，零 schema Token 开销，
  单聊 Prompt Cache 前缀保持字节级稳定。
- 仅写入角色自己的私有 `peers.json`，不碰宿主机工作区文件，在 readonly / confirm 权限下
  免审批静默放行。
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
import asyncio
import json
import logging
from typing import Any, Dict, Iterable, Iterator, List, Optional

logger = logging.getLogger(__name__)

PEER_IMPRESSION_SCOPED_DOMAIN = "peer_impression"
NOTE_PEER_IMPRESSION_TOOL_NAME = "note_peer_impression"


@dataclass(frozen=True)
class PeerImpressionScope:
    owner_agent_id: str
    allowed_peer_ids: frozenset[str]
    peer_names: Dict[str, str] = field(default_factory=dict)
    scene_topic: str = ""
    allow_note: bool = True


_active_peer_scope_var: ContextVar[Optional[PeerImpressionScope]] = ContextVar(
    "_active_peer_scope_var",
    default=None,
)


@contextmanager
def bind_peer_impression_scope(
    owner_agent_id: str,
    allowed_peer_ids: Iterable[str],
    *,
    peer_names: Optional[Dict[str, str]] = None,
    scene_topic: str = "",
    allow_note: bool = True,
) -> Iterator[Optional[PeerImpressionScope]]:
    """在当前异步任务中绑定 `note_peer_impression` 可见作用域。"""
    owner = str(owner_agent_id or "").strip()
    peers = frozenset(
        str(pid).strip()
        for pid in allowed_peer_ids
        if str(pid).strip() and str(pid).strip() != owner
    )
    if not allow_note or not owner or not peers:
        yield None
        return

    scope = PeerImpressionScope(
        owner_agent_id=owner,
        allowed_peer_ids=peers,
        peer_names=dict(peer_names or {}),
        scene_topic=str(scene_topic or "").strip(),
        allow_note=True,
    )
    token = _active_peer_scope_var.set(scope)
    try:
        yield scope
    finally:
        _active_peer_scope_var.reset(token)


def get_active_peer_impression_scope() -> Optional[PeerImpressionScope]:
    return _active_peer_scope_var.get()


def is_peer_impression_tool_visible(tool_name: str) -> bool:
    """仅当当前任务显式绑定了非空伙伴作用域时暴露 `note_peer_impression`。"""
    if tool_name != NOTE_PEER_IMPRESSION_TOOL_NAME:
        return False
    scope = _active_peer_scope_var.get()
    return bool(scope and scope.allow_note and scope.allowed_peer_ids)


def _resolve_target_peer(raw_peer: str, scope: PeerImpressionScope) -> Optional[str]:
    """容错解析模型传入的 peer_id 或中文名（优先精确 ID，再按名字大小写不敏感匹配）。"""
    candidate = str(raw_peer or "").strip()
    if not candidate:
        return None
    if candidate in scope.allowed_peer_ids:
        return candidate

    lower = candidate.lower()
    for pid in scope.allowed_peer_ids:
        if pid.lower() == lower:
            return pid

    for pid in scope.allowed_peer_ids:
        pname = str(scope.peer_names.get(pid) or "").strip()
        if pname and pname.lower() == lower:
            return pid

    # 尝试从全局 agent_manager 补查显示名
    try:
        from backend.agent_config import get_agent_manager

        am = get_agent_manager()
        for pid in scope.allowed_peer_ids:
            info = am.get_agent(pid)
            pname = str((info or {}).get("name") or "").strip()
            if pname and pname.lower() == lower:
                return pid
    except Exception:
        pass
    return None


async def _handle_note_peer_impression(
    peer_id: str = "",
    impression: str = "",
    strengths: Optional[List[str]] = None,
    anchor_note: str = "",
    **kwargs: Any,
) -> str:
    """执行 `note_peer_impression`：覆写更新当前角色对某位同台伙伴的私人印象卡。"""
    scope = _active_peer_scope_var.get()
    if scope is None or not scope.allow_note:
        return json.dumps(
            {"ok": False, "error": "当前上下文未启用伙伴印象本（仅在非盲审的多角色交互轮次可用）。"},
            ensure_ascii=False,
        )

    target_id = _resolve_target_peer(peer_id, scope)
    if not target_id:
        valid_hints = [
            f"{scope.peer_names.get(pid, pid)}({pid})"
            for pid in sorted(scope.allowed_peer_ids)
        ]
        return json.dumps(
            {
                "ok": False,
                "error": f"未找到同台伙伴 {peer_id!r}。可选伙伴：{', '.join(valid_hints)}",
            },
            ensure_ascii=False,
        )

    cleaned_imp = str(impression or "").strip()
    if len(cleaned_imp) < 6:
        return json.dumps(
            {"ok": False, "error": "impression 过于简短；若无真正触动无需记录，不记录请直接跳过工具调用。"},
            ensure_ascii=False,
        )

    from backend.peer_impressions import upsert_peer_impression

    peer_name = scope.peer_names.get(target_id, "")
    if not peer_name:
        try:
            from backend.agent_config import get_agent_manager

            info = get_agent_manager().get_agent(target_id)
            if info:
                peer_name = str(info.get("name") or target_id)
        except Exception:
            peer_name = target_id

    try:
        card = await asyncio.to_thread(
            upsert_peer_impression,
            scope.owner_agent_id,
            target_id,
            peer_name=peer_name,
            impression=cleaned_imp,
            strengths=strengths if isinstance(strengths, list) else None,
            anchor_note=anchor_note or None,
            anchor_topic=scope.scene_topic or None,
            updated_by="agent",
        )
    except Exception as exc:
        logger.warning("[note_peer_impression] failed: %s", exc)
        return json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)

    return json.dumps(
        {
            "ok": True,
            "peer_id": target_id,
            "peer_name": card["peer_name"],
            "stage": card["stage"],
            "stage_label": card["stage_label"],
            "impression": card["impression"],
            "strengths": card["strengths"],
        },
        ensure_ascii=False,
    )


def register_peer_impression_tool(registry: Any) -> None:
    """向 CleanToolRegistry 注册作用域受控工具 `note_peer_impression`。"""
    from backend.tools.builtin.registry_core import CONCURRENCY_WRITE

    registry.register(
        name=NOTE_PEER_IMPRESSION_TOOL_NAME,
        description=(
            "Update your own private first-person impression card of a teammate in this collaboration.\n"
            "STRICT VOLUNTARY RULE:\n"
            "- Most routine turns need NO call at all — stay silent if nothing genuinely stood out.\n"
            "- Call ONLY when a peer's concrete reasoning, blind spot, catch, or stance genuinely "
            "updates how you view or work with them next time.\n"
            "- Overwrite/refine the card (<=160 chars) in YOUR own persona voice with concrete evidence "
            "and actionable takeaway. NEVER write generic fluff like '沟通愉快/严谨专业/增进了信任'."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "peer_id": {
                    "type": "string",
                    "description": "Target teammate's agent_id or display name from this session.",
                },
                "impression": {
                    "type": "string",
                    "description": (
                        "Refined first-person impression overwriting the old card (<=160 chars, "
                        "concrete & actionable, in your own voice)."
                    ),
                },
                "strengths": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional up to 4 concise observed traits/strengths (each <=14 chars).",
                },
                "anchor_note": {
                    "type": "string",
                    "description": "Optional one-line concrete event anchor from this session (<=60 chars).",
                },
            },
            "required": ["peer_id", "impression"],
        },
        handler=_handle_note_peer_impression,
        concurrency_class=CONCURRENCY_WRITE,
        run_inline=True,
        scoped_domain=PEER_IMPRESSION_SCOPED_DOMAIN,
    )
