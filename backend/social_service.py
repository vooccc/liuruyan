"""跨角色会话参与者收尾记忆结算共享服务。

纯函数工具模块，供 sessions_routes / social_scenes_routes / social_collab_routes / main 复用，
无任何社交图谱或游戏化数值依赖。
"""
from __future__ import annotations

import logging
from typing import Any, Callable, Iterable, List, Optional

logger = logging.getLogger(__name__)


def collect_session_participant_ids(
    session: Any,
    extra_participants: Optional[Iterable[str]] = None,
) -> List[str]:
    """收集会话关联的全部去重角色 ID（保序）。

    协作会话（collab_type='scene'）有多个参与角色，需为每个参与者结算收尾记忆；
    普通单聊仅返回 [session.agent_id]，保持完全一致的行为。
    合并优先级：extra_participants（如 scene.participants）→ session.metadata['participants']
    → 历史 assistant 发言里的 agent_id → session.agent_id（主归属兜底）。
    """
    ordered: List[str] = []
    seen: set[str] = set()

    def _add(aid: Any) -> None:
        if isinstance(aid, str):
            cleaned = aid.strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                ordered.append(cleaned)

    for aid in extra_participants or ():
        _add(aid)

    if session is not None:
        meta = getattr(session, "metadata", None) or {}
        raw_participants = meta.get("participants")
        if isinstance(raw_participants, (list, tuple, set)):
            for aid in raw_participants:
                _add(aid)

        history = getattr(session, "conversation_history", None) or []
        for entry in history:
            if isinstance(entry, dict) and entry.get("role") == "assistant":
                _add(entry.get("agent_id"))

        _add(getattr(session, "agent_id", None))

    return ordered


def notify_session_end_for_participants(
    session: Any,
    *,
    extra_participants: Optional[Iterable[str]] = None,
    memory_manager_factory: Optional[Callable[..., Any]] = None,
) -> List[str]:
    """为会话涉及的所有参与角色触发 memory_manager.on_session_end（单角色异常隔离）。"""
    if session is None:
        return []
    if memory_manager_factory is None:
        from backend.memory_manager import get_memory_manager
        memory_manager_factory = get_memory_manager

    session_id = getattr(session, "id", None)
    metadata = getattr(session, "metadata", None) or {}
    notified: List[str] = []

    for aid in collect_session_participant_ids(session, extra_participants=extra_participants):
        try:
            memory_manager_factory(agent_id=aid).on_session_end(
                session_id=session_id,
                metadata=metadata,
            )
            notified.append(aid)
        except Exception as exc:
            logger.warning(
                "[SOCIAL] on_session_end failed for agent=%s session=%s: %s",
                aid,
                session_id,
                exc,
            )
    return notified


__all__ = [
    "collect_session_participant_ids",
    "notify_session_end_for_participants",
]
