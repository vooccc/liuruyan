"""Living Session Memory — 后台渐进式活检查点预热器（Phase 1）。

设计目标（融合 Claude Code Session Memory 与柳如烟既有 context_checkpoint 体系）：
- **零重复造轮子**：直接复用 `MemoryManager.compress_conversation_history_detailed()` 与
  `SessionManager.commit_context_checkpoint()`，保持 transcript 原文不可变、检查点哈希校验与
  Prompt Cache 字节稳定契约完全统一；
- **消除用户主链路卡顿**：当会话尾部 token 跨过软预热线（默认 `0.65 * warning_threshold`）且
  距上次检查点新增 ≥ 6 条非系统消息时，在后台趁用户阅读回复的间隙异步生成并提交
  `context_checkpoint.json`；下一轮用户发言时 `build_messages` 毫秒级直接命中已就绪检查点，
  避免在关键回复前原地阻塞等待 5~15 秒 LLM 摘要；
- **严格每会话并发去重**：同一 `session_id` 同一时刻最多 1 个后台预热任务，失败静默降级、
  绝不干扰主对话。
"""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from typing import Any, Dict, List, Optional, Set

logger = logging.getLogger(__name__)

_DEFAULT_SOFT_RATIO = 0.65
_DEFAULT_MIN_NEW_MESSAGES = 6

# Idle Compact：在 Prompt Cache TTL 到期前趁热预热检查点，降低用户回来首轮 cache miss 成本。
_DEFAULT_IDLE_COMPACT_RATIO = 0.50
_DEFAULT_IDLE_COMPACT_MIN_NEW_MESSAGES = 2
_DEFAULT_PROMPT_CACHE_TTL_SEC = 300.0
_IDLE_COMPACT_LEAD_SEC = 60.0
_IDLE_COMPACT_LEAD_SHARE = 0.2
_IDLE_COMPACT_MIN_LEFT_SEC = 10.0

_INFLIGHT_SESSIONS: Set[str] = set()
_INFLIGHT_LOCK = threading.Lock()

# 按 session_id 索引的空闲压缩状态（避免挂在全局单例实例上造成并发覆盖）
_CACHE_ACTIVITY_AT: Dict[str, float] = {}
_IDLE_TIMERS: Dict[str, asyncio.TimerHandle] = {}
_IDLE_GENERATIONS: Dict[str, int] = {}
_IDLE_LOCK = threading.Lock()


def is_living_checkpoint_enabled() -> bool:
    raw = (os.getenv("LIURUYAN_LIVING_CHECKPOINT", "1") or "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def is_idle_compact_enabled() -> bool:
    raw = (os.getenv("LIURUYAN_IDLE_COMPACT", "1") or "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def get_prompt_cache_ttl_sec() -> float:
    raw = (os.getenv("LIURUYAN_PROMPT_CACHE_TTL_SEC") or "").strip()
    if raw:
        try:
            val = float(raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return _DEFAULT_PROMPT_CACHE_TTL_SEC


def _get_idle_compact_min_ratio() -> float:
    raw = (os.getenv("LIURUYAN_IDLE_COMPACT_MIN_RATIO") or "").strip()
    if raw:
        try:
            val = float(raw)
            if 0.0 < val <= 1.0:
                return val
        except ValueError:
            pass
    return _DEFAULT_IDLE_COMPACT_RATIO


def record_cache_activity(session_id: Optional[str], *, now: Optional[float] = None) -> None:
    """记录某会话刚刚发生过真实的 Prompt Cache 读/写活动（O(1)、无阻塞）。"""
    clean_sid = str(session_id or "").strip()
    if not clean_sid:
        return
    ts = time.monotonic() if now is None else float(now)
    with _IDLE_LOCK:
        _CACHE_ACTIVITY_AT[clean_sid] = ts


def compute_idle_compact_delay(
    last_activity_at: float,
    *,
    ttl_sec: float,
    now: float,
) -> Optional[float]:
    """计算距 Prompt Cache 到期前触发空闲压缩的等待秒数；若已过期或窗口不足则返回 None。"""
    if ttl_sec <= _IDLE_COMPACT_MIN_LEFT_SEC:
        return None
    expires_at = last_activity_at + ttl_sec
    remaining_ttl = expires_at - now
    if remaining_ttl < _IDLE_COMPACT_MIN_LEFT_SEC:
        return None
    lead = min(_IDLE_COMPACT_LEAD_SEC, ttl_sec * _IDLE_COMPACT_LEAD_SHARE)
    due = expires_at - lead
    delay = due - now
    if delay <= 0.0:
        return 0.0
    return delay


def cancel_idle_compact(session_id: Optional[str]) -> None:
    """取消指定会话已预约的空闲压缩定时器并递增代数，杜绝竞态误触。"""
    clean_sid = str(session_id or "").strip()
    if not clean_sid:
        return
    with _IDLE_LOCK:
        _IDLE_GENERATIONS[clean_sid] = _IDLE_GENERATIONS.get(clean_sid, 0) + 1
        handle = _IDLE_TIMERS.pop(clean_sid, None)
    if handle is not None:
        try:
            handle.cancel()
        except Exception:
            pass


def _advance_history_index_by_non_system(
    history: List[Dict[str, Any]],
    start_index: int,
    non_system_count: int,
) -> int:
    index = max(0, min(start_index, len(history)))
    remaining = max(0, int(non_system_count or 0))
    while index < len(history) and remaining > 0:
        if history[index].get("role") != "system":
            remaining -= 1
        index += 1
    return index


async def run_living_checkpoint_pass(
    agent: Any,
    session_id: str,
    *,
    session_manager: Any = None,
    soft_ratio: float = _DEFAULT_SOFT_RATIO,
    min_new_messages: int = _DEFAULT_MIN_NEW_MESSAGES,
) -> Optional[Dict[str, Any]]:
    """检查并按需后台预热提交指定会话的 `context_checkpoint.json`。

    Returns:
        成功提交的新检查点 dict；未达预热阈值或跳过时返回 None。
    """
    if not session_id or agent is None:
        return None

    from .context_checkpoint import make_context_checkpoint
    from .memory_manager import (
        CONVERSATION_KEEP_RECENT_MIN,
        CONVERSATION_KEEP_RECENT_WARNING,
        estimate_history_tokens,
        estimate_tokens,
        resolve_conversation_thresholds,
        resolve_keep_recent_token_budget,
        slim_history_epoch_pinned,
    )

    mgr = session_manager
    if mgr is None:
        from .session import get_session_manager

        mgr = get_session_manager()

    sessions_map = getattr(mgr, "_sessions", None) or {}
    session = sessions_map.get(session_id)
    if session is None:
        return None

    raw_history = list(getattr(session, "conversation_history", None) or [])
    if len(raw_history) <= CONVERSATION_KEEP_RECENT_MIN:
        return None

    checkpoint = await mgr.load_context_checkpoint(session_id, raw_history)
    covered_count = int((checkpoint or {}).get("covered_message_count") or 0)
    active_summary = str((checkpoint or {}).get("summary") or "").strip() or None

    history_tail = raw_history[covered_count:]
    non_system_tail = sum(1 for item in history_tail if item.get("role") != "system")
    if non_system_tail <= CONVERSATION_KEEP_RECENT_MIN:
        return None

    # 距上一次检查点新增消息不足 min_new_messages → 暂不重复预热
    prev_recent = (checkpoint or {}).get("recent_non_system_count")
    if isinstance(prev_recent, int) and prev_recent > 0:
        if (non_system_tail - prev_recent) < max(2, int(min_new_messages)):
            return None

    context_length = (
        agent.get_active_context_length()
        if callable(getattr(agent, "get_active_context_length", None))
        else None
    )
    warning_threshold, max_threshold = resolve_conversation_thresholds(context_length)
    soft_threshold = max(1, int(warning_threshold * float(soft_ratio)))

    slimmed_tail = slim_history_epoch_pinned(history_tail, pinned_cutoff=0)
    tail_tokens = estimate_history_tokens(slimmed_tail)
    if active_summary:
        tail_tokens += estimate_tokens(active_summary)
    if tail_tokens < soft_threshold:
        return None

    keep_budget = min(
        resolve_keep_recent_token_budget(max_threshold),
        max(1000, int(soft_threshold * 0.45)),
    )
    compression = await agent.memory_manager.compress_conversation_history_detailed(
        slimmed_tail,
        agent.llm_client,
        keep_recent=CONVERSATION_KEEP_RECENT_WARNING,
        prior_summary=active_summary,
        original_non_system_count=sum(
            1 for item in raw_history if item.get("role") != "system"
        ),
        token_budget=keep_budget,
    )
    if (
        compression.used_fallback
        or compression.summary_note is None
        or compression.covered_non_system_count <= 0
    ):
        return None

    new_covered = _advance_history_index_by_non_system(
        raw_history,
        covered_count,
        compression.covered_non_system_count,
    )
    if new_covered <= covered_count:
        return None

    old_gen = int((checkpoint or {}).get("generation") or 0)
    summary_model = getattr(agent.llm_client, "model", None)
    provisional_after = estimate_history_tokens(compression.history)
    candidate = make_context_checkpoint(
        session_id=session_id,
        history=raw_history,
        covered_message_count=new_covered,
        covered_non_system_count=sum(
            1 for item in raw_history[:new_covered] if item.get("role") != "system"
        ),
        summary=compression.summary_note["content"],
        summary_data=compression.summary_data,
        generation=old_gen + 1,
        summary_model=summary_model,
        tokens_before=tail_tokens,
        tokens_after=provisional_after,
        recent_non_system_count=compression.recent_non_system_count,
    )
    committed = await mgr.commit_context_checkpoint(session_id, candidate, raw_history)
    if committed is not None:
        try:
            from .agent import invalidate_session_context_snapshot

            invalidate_session_context_snapshot(session_id=session_id)
        except Exception:
            pass
        logger.info(
            "[LivingSessionMemory] pre-warmed checkpoint session=%s gen=%d covered=%d/%d tokens=%d->%d",
            session_id,
            committed.get("generation", old_gen + 1),
            new_covered,
            len(raw_history),
            tail_tokens,
            provisional_after,
        )
    return committed


def maybe_schedule_living_checkpoint(
    agent: Any,
    session_id: Optional[str],
) -> Optional[asyncio.Task]:
    """非阻塞调度一次后台活检查点预热（无事件循环或同会话已在跑时零开销跳过）。"""
    if not session_id or not is_living_checkpoint_enabled():
        return None
    try:
        loop = asyncio.get_running_loop()
        if loop.is_closed():
            return None
    except RuntimeError:
        return None

    with _INFLIGHT_LOCK:
        if session_id in _INFLIGHT_SESSIONS:
            return None
        _INFLIGHT_SESSIONS.add(session_id)

    async def _runner() -> None:
        try:
            await run_living_checkpoint_pass(agent, session_id)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("[LivingSessionMemory] background pre-warm skipped (%s): %s", session_id, exc)
        finally:
            with _INFLIGHT_LOCK:
                _INFLIGHT_SESSIONS.discard(session_id)

    return loop.create_task(_runner(), name=f"living-checkpoint-{session_id[:12]}")


def maybe_schedule_idle_compact(
    agent: Any,
    session_id: Optional[str],
    *,
    now: Optional[float] = None,
) -> Optional[asyncio.TimerHandle]:
    """在 Prompt Cache TTL 到期前预约一次空闲检查点预热。

    仅当该会话存在近期真实的缓存读/写活动（由 `record_cache_activity` 登记）时才会调度，
    因此纯本地模型或不支持缓存的接口零额外 LLM 开销。
    """
    clean_sid = str(session_id or "").strip()
    if not clean_sid or agent is None or not is_idle_compact_enabled():
        return None
    if not is_living_checkpoint_enabled():
        return None
    try:
        loop = asyncio.get_running_loop()
        if loop.is_closed():
            return None
    except RuntimeError:
        return None

    with _IDLE_LOCK:
        last_cache_at = _CACHE_ACTIVITY_AT.get(clean_sid)
        prev_handle = _IDLE_TIMERS.pop(clean_sid, None)
        gen = _IDLE_GENERATIONS.get(clean_sid, 0) + 1
        _IDLE_GENERATIONS[clean_sid] = gen

    if prev_handle is not None:
        try:
            prev_handle.cancel()
        except Exception:
            pass

    if last_cache_at is None:
        return None

    ttl_sec = get_prompt_cache_ttl_sec()
    cur_now = time.monotonic() if now is None else float(now)
    delay = compute_idle_compact_delay(last_cache_at, ttl_sec=ttl_sec, now=cur_now)
    if delay is None:
        return None

    def _on_fire() -> None:
        with _IDLE_LOCK:
            if _IDLE_GENERATIONS.get(clean_sid) != gen:
                return
            _IDLE_TIMERS.pop(clean_sid, None)
            latest_cache_at = _CACHE_ACTIVITY_AT.get(clean_sid)
        # 若期间机器休眠或缓存已经冷掉，绝不在 cache miss 后再白跑摘要
        if latest_cache_at is None:
            return
        fire_now = time.monotonic()
        if (latest_cache_at + get_prompt_cache_ttl_sec() - fire_now) < _IDLE_COMPACT_MIN_LEFT_SEC:
            return

        with _INFLIGHT_LOCK:
            if clean_sid in _INFLIGHT_SESSIONS:
                return
            _INFLIGHT_SESSIONS.add(clean_sid)

        async def _idle_runner() -> None:
            try:
                await run_living_checkpoint_pass(
                    agent,
                    clean_sid,
                    soft_ratio=_get_idle_compact_min_ratio(),
                    min_new_messages=_DEFAULT_IDLE_COMPACT_MIN_NEW_MESSAGES,
                )
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("[IdleCompact] skipped (%s): %s", clean_sid, exc)
            finally:
                with _INFLIGHT_LOCK:
                    _INFLIGHT_SESSIONS.discard(clean_sid)

        loop.create_task(_idle_runner(), name=f"idle-compact-{clean_sid[:12]}")

    handle = loop.call_later(delay, _on_fire)
    with _IDLE_LOCK:
        if _IDLE_GENERATIONS.get(clean_sid) != gen:
            handle.cancel()
            return None
        _IDLE_TIMERS[clean_sid] = handle
    return handle
