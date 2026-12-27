"""持久化按角色串行化的后台记忆提炼队列（Phase 0 Concurrency & Durability）。

替代此前 `Agent._trigger_refine` 每轮直接裸起 `threading.Thread` 的 fire-and-forget 模式：
1. **按 `agent_id` 严格单工串行**：同一角色并发多会话/连续高信号轮次的提炼任务按 FIFO 排队执行，
   彻底消除对 `FACTS.md` / `topics/*.md` / `GLOBAL.md` / `USER.md` 读→LLM→写的 TOCTOU 覆盖丢更新；
2. **SQLite WAL 持久化**：任务入队即落盘；进程重启自动将未完成的 `running` 任务重置回 `pending`；
3. **有界指数退避重试**：瞬时 LLM / 网络错误自动重试（默认 3 次：30s / 120s / 300s），
   耗尽后标 `failed` 并自动清理历史已完成记录，零无限膨胀；
4. **惰性工作线程**：每个活跃 `agent_id` 最多 1 条 daemon worker，空闲超时自动回收退出。
"""
from __future__ import annotations

import json
import logging
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Sequence

logger = logging.getLogger(__name__)

_DEFAULT_RETRY_DELAYS = (30.0, 120.0, 300.0)
_DEFAULT_MAX_ATTEMPTS = 3
_DEFAULT_IDLE_TIMEOUT = 60.0
_RETAIN_FINISHED_ROWS = 200

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS refine_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at REAL NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refine_jobs_agent_status
    ON refine_jobs(agent_id, status, next_retry_at, id);
"""


def _default_db_path() -> Path:
    from . import paths

    return paths.data_dir() / "memory_refine_queue.db"


class MemoryRefineQueue:
    """SQLite 支持的 per-agent 串行持久化提炼队列。"""

    def __init__(
        self,
        db_path: Optional[Path] = None,
        *,
        executor: Optional[Callable[[str, Dict[str, Any], Dict[str, Any]], Any]] = None,
        retry_delays: Sequence[float] = _DEFAULT_RETRY_DELAYS,
        max_attempts: int = _DEFAULT_MAX_ATTEMPTS,
        idle_timeout: float = _DEFAULT_IDLE_TIMEOUT,
    ) -> None:
        self._db_path = Path(db_path) if db_path is not None else _default_db_path()
        self._executor = executor or self._default_execute
        self._retry_delays = tuple(float(d) for d in retry_delays) or (30.0,)
        self._max_attempts = max(1, int(max_attempts))
        self._idle_timeout = max(0.2, float(idle_timeout))

        self._db_lock = threading.Lock()
        self._workers_lock = threading.Lock()
        self._workers: Dict[str, threading.Thread] = {}
        self._wake_events: Dict[str, threading.Event] = {}
        self._ephemeral_ctx: Dict[int, Dict[str, Any]] = {}
        self._stop_event = threading.Event()

        self._init_db()
        self._recover_inflight_jobs()

    def _connect(self) -> sqlite3.Connection:
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self._db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    def _init_db(self) -> None:
        with self._db_lock:
            conn = self._connect()
            try:
                conn.executescript(_SCHEMA_SQL)
                conn.commit()
            finally:
                conn.close()

    def _recover_inflight_jobs(self) -> int:
        """进程重启后，把异常中断遗留的 running 任务恢复为 pending。"""
        now = time.time()
        with self._db_lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    "UPDATE refine_jobs SET status = 'pending', next_retry_at = ?, updated_at = ? "
                    "WHERE status = 'running'",
                    (now, now),
                )
                recovered = cur.rowcount or 0
                conn.commit()
            finally:
                conn.close()
        if recovered:
            logger.info("[MemoryRefineQueue] recovered %d interrupted job(s) -> pending", recovered)
        return recovered

    def enqueue(
        self,
        agent_id: str,
        payload: Dict[str, Any],
        *,
        session_id: str = "",
        ephemeral_ctx: Optional[Dict[str, Any]] = None,
        start_worker: bool = True,
    ) -> int:
        """持久化入队一条提炼任务并唤醒该 agent 的串行 worker。"""
        aid = (agent_id or "default").strip() or "default"
        now = time.time()
        payload_json = json.dumps(payload, ensure_ascii=False)

        with self._db_lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    "INSERT INTO refine_jobs "
                    "(agent_id, session_id, payload_json, status, attempts, next_retry_at, created_at, updated_at) "
                    "VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)",
                    (aid, session_id or "", payload_json, now, now, now),
                )
                job_id = int(cur.lastrowid)
                conn.commit()
            finally:
                conn.close()

        if ephemeral_ctx:
            with self._workers_lock:
                self._ephemeral_ctx[job_id] = dict(ephemeral_ctx)
                # 防极端内存堆积
                if len(self._ephemeral_ctx) > 512:
                    oldest = next(iter(self._ephemeral_ctx))
                    self._ephemeral_ctx.pop(oldest, None)

        if start_worker:
            self.ensure_worker(aid)
        return job_id

    def ensure_worker(self, agent_id: str) -> None:
        """确保指定 agent 有且仅有 1 条存活中的串行 worker，并立即唤醒。"""
        aid = (agent_id or "default").strip() or "default"
        if self._stop_event.is_set():
            return
        with self._workers_lock:
            ev = self._wake_events.get(aid)
            if ev is None:
                ev = threading.Event()
                self._wake_events[aid] = ev
            ev.set()

            existing = self._workers.get(aid)
            if existing is not None and existing.is_alive():
                return

            t = threading.Thread(
                target=self._worker_loop,
                args=(aid, ev),
                name=f"memory-refine-{aid}",
                daemon=True,
            )
            self._workers[aid] = t
            t.start()

    def _claim_next_job(self, agent_id: str) -> tuple[Optional[Dict[str, Any]], Optional[float]]:
        """原子认领一条到期 pending 任务；若无到期任务则返回下次重试等待秒数。"""
        now = time.time()
        with self._db_lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT id, agent_id, session_id, payload_json, attempts "
                    "FROM refine_jobs "
                    "WHERE agent_id = ? AND status = 'pending' AND next_retry_at <= ? "
                    "ORDER BY id ASC LIMIT 1",
                    (agent_id, now),
                ).fetchone()
                if row is not None:
                    job_id = int(row["id"])
                    attempts = int(row["attempts"]) + 1
                    conn.execute(
                        "UPDATE refine_jobs SET status = 'running', attempts = ?, updated_at = ? "
                        "WHERE id = ?",
                        (attempts, now, job_id),
                    )
                    conn.commit()
                    return (
                        {
                            "id": job_id,
                            "agent_id": row["agent_id"],
                            "session_id": row["session_id"],
                            "payload_json": row["payload_json"],
                            "attempts": attempts,
                        },
                        None,
                    )

                next_row = conn.execute(
                    "SELECT MIN(next_retry_at) AS ts FROM refine_jobs "
                    "WHERE agent_id = ? AND status = 'pending'",
                    (agent_id,),
                ).fetchone()
                if next_row is not None and next_row["ts"] is not None:
                    wait_sec = max(0.02, float(next_row["ts"]) - now)
                    return None, wait_sec
                return None, None
            finally:
                conn.close()

    def _mark_done(self, job_id: int) -> None:
        now = time.time()
        with self._db_lock:
            conn = self._connect()
            try:
                conn.execute(
                    "UPDATE refine_jobs SET status = 'done', last_error = '', updated_at = ? "
                    "WHERE id = ?",
                    (now, job_id),
                )
                # 仅保留最近 _RETAIN_FINISHED_ROWS 条历史终态记录，防表膨胀
                conn.execute(
                    "DELETE FROM refine_jobs WHERE status IN ('done', 'failed') "
                    "AND id NOT IN ("
                    "  SELECT id FROM refine_jobs WHERE status IN ('done', 'failed') "
                    "  ORDER BY id DESC LIMIT ?"
                    ")",
                    (_RETAIN_FINISHED_ROWS,),
                )
                conn.commit()
            finally:
                conn.close()

    def _mark_retry_or_failed(self, job_id: int, attempts: int, error: str) -> None:
        now = time.time()
        err_text = (error or "")[:500]
        if attempts < self._max_attempts:
            delay_idx = min(max(0, attempts - 1), len(self._retry_delays) - 1)
            next_at = now + self._retry_delays[delay_idx]
            status = "pending"
        else:
            next_at = now
            status = "failed"
        with self._db_lock:
            conn = self._connect()
            try:
                conn.execute(
                    "UPDATE refine_jobs SET status = ?, next_retry_at = ?, last_error = ?, updated_at = ? "
                    "WHERE id = ?",
                    (status, next_at, err_text, now, job_id),
                )
                conn.commit()
            finally:
                conn.close()

    def _worker_loop(self, agent_id: str, wake_event: threading.Event) -> None:
        idle_started: Optional[float] = None
        while not self._stop_event.is_set():
            wake_event.clear()
            job, next_wait = self._claim_next_job(agent_id)
            if job is not None:
                idle_started = None
                job_id = job["id"]
                with self._workers_lock:
                    ephemeral = self._ephemeral_ctx.pop(job_id, {})
                try:
                    payload = json.loads(job["payload_json"])
                    self._executor(agent_id, payload, ephemeral)
                    self._mark_done(job_id)
                except Exception as exc:
                    logger.warning(
                        "[MemoryRefineQueue] job=%d agent=%s attempt=%d/%d failed: %s",
                        job_id,
                        agent_id,
                        job["attempts"],
                        self._max_attempts,
                        exc,
                    )
                    # 重试时保留瞬态上下文（如 refiner / on_namespace_created）
                    if ephemeral and job["attempts"] < self._max_attempts:
                        with self._workers_lock:
                            self._ephemeral_ctx[job_id] = ephemeral
                    self._mark_retry_or_failed(job_id, job["attempts"], str(exc))
                continue

            if next_wait is not None:
                idle_started = None
                wake_event.wait(timeout=min(next_wait, 1.0))
                continue

            # 队列已空：等待新任务或空闲超时退出
            if idle_started is None:
                idle_started = time.monotonic()
            remaining_idle = self._idle_timeout - (time.monotonic() - idle_started)
            if remaining_idle <= 0:
                break
            wake_event.wait(timeout=min(remaining_idle, 1.0))

        with self._workers_lock:
            if self._workers.get(agent_id) is threading.current_thread():
                self._workers.pop(agent_id, None)

    @staticmethod
    def _default_execute(
        agent_id: str,
        payload: Dict[str, Any],
        ephemeral: Dict[str, Any],
    ) -> Any:
        refiner = ephemeral.get("refiner")
        on_namespace_created = ephemeral.get("on_namespace_created")
        if refiner is None:
            from .agent import get_agent

            agent = get_agent(agent_id)
            refiner = agent._get_refiner()
            if refiner is None:
                raise RuntimeError(f"refiner unavailable for agent {agent_id}")

        from .llm_client import use_usage_context

        with use_usage_context(
            agent_id=agent_id,
            session_id=payload.get("session_id"),
        ):
            result = refiner.process_and_save(
                payload.get("user_message", ""),
                payload.get("assistant_message", ""),
                session_id=payload.get("session_id"),
                message_span=payload.get("message_span"),
                session_ns=payload.get("session_ns"),
                on_namespace_created=on_namespace_created,
                tool_summary=payload.get("tool_summary"),
                recent_context=payload.get("recent_context"),
                already_archived_project=bool(payload.get("already_archived_project", False)),
            )
        if result.get("memory_saved") or result.get("reflection_saved") or result.get("profile_updated"):
            logger.info(
                "[Agent:%s] ✅ 记忆提炼完成: memory=%s, reflection=%s, profile=%s",
                agent_id,
                result.get("memory_saved"),
                result.get("reflection_saved"),
                result.get("profile_updated"),
            )
        else:
            logger.info("[Agent:%s] ⏭️ 本次对话无需沉淀", agent_id)
        return result

    def pending_count(self, agent_id: Optional[str] = None) -> int:
        """返回处于 pending 或 running 状态的任务数量。"""
        with self._db_lock:
            conn = self._connect()
            try:
                if agent_id is not None:
                    row = conn.execute(
                        "SELECT COUNT(*) AS c FROM refine_jobs "
                        "WHERE agent_id = ? AND status IN ('pending', 'running')",
                        (agent_id,),
                    ).fetchone()
                else:
                    row = conn.execute(
                        "SELECT COUNT(*) AS c FROM refine_jobs "
                        "WHERE status IN ('pending', 'running')"
                    ).fetchone()
                return int(row["c"]) if row else 0
            finally:
                conn.close()

    def stats(self) -> Dict[str, int]:
        """返回队列各状态计数，用于健康观测与测试断言。"""
        counts = {"pending": 0, "running": 0, "done": 0, "failed": 0}
        with self._db_lock:
            conn = self._connect()
            try:
                for row in conn.execute(
                    "SELECT status, COUNT(*) AS c FROM refine_jobs GROUP BY status"
                ):
                    st = str(row["status"])
                    if st in counts:
                        counts[st] = int(row["c"])
            finally:
                conn.close()
        return counts

    def drain(self, agent_id: Optional[str] = None, timeout: float = 10.0) -> bool:
        """等待指定 agent（或全局）所有 pending/running 任务排空（测试与优雅停机用）。"""
        if agent_id:
            if self.pending_count(agent_id) > 0:
                self.ensure_worker(agent_id)
        else:
            # 唤醒所有有 pending 任务的 agent
            with self._db_lock:
                conn = self._connect()
                try:
                    aids = [
                        str(r["agent_id"])
                        for r in conn.execute(
                            "SELECT DISTINCT agent_id FROM refine_jobs WHERE status = 'pending'"
                        )
                    ]
                finally:
                    conn.close()
            for aid in aids:
                self.ensure_worker(aid)

        deadline = time.monotonic() + max(0.05, float(timeout))
        while time.monotonic() < deadline:
            if self.pending_count(agent_id) == 0:
                return True
            time.sleep(0.02)
        return self.pending_count(agent_id) == 0

    def close(self, timeout: float = 2.0) -> None:
        self._stop_event.set()
        with self._workers_lock:
            events = list(self._wake_events.values())
            workers = list(self._workers.values())
        for ev in events:
            ev.set()
        deadline = time.monotonic() + timeout
        for w in workers:
            rem = max(0.01, deadline - time.monotonic())
            w.join(timeout=rem)


_QUEUE_SINGLETON: Optional[MemoryRefineQueue] = None
_QUEUE_SINGLETON_LOCK = threading.Lock()


def get_refine_queue() -> MemoryRefineQueue:
    """获取进程级持久化提炼队列单例（惰性初始化）。"""
    global _QUEUE_SINGLETON
    if _QUEUE_SINGLETON is None:
        with _QUEUE_SINGLETON_LOCK:
            if _QUEUE_SINGLETON is None:
                _QUEUE_SINGLETON = MemoryRefineQueue()
    return _QUEUE_SINGLETON


def reset_refine_queue_for_tests() -> None:
    """仅测试用：关闭并重置全局队列单例。"""
    global _QUEUE_SINGLETON
    with _QUEUE_SINGLETON_LOCK:
        if _QUEUE_SINGLETON is not None:
            _QUEUE_SINGLETON.close(timeout=1.0)
            _QUEUE_SINGLETON = None
