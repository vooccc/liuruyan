"""Background lifecycle manager for autonomous collaboration runs.

Owns all running `AutonomousRoomRuntime` instances independent of HTTP request
lifetimes so browser refresh / tab switch / disconnect never kills an active
collaboration. Hydrates historical runs lazily from `<data_dir>/collab_runs`.
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .engine import AutonomousRoomRuntime
from .liuruyan_runner import LiuruyanAgentRunner
from .models import AgentTurnRunner, BudgetLimits, MemberSpec, RunSpec, new_id
from .store import CollabRunStore, list_persisted_run_ids, validate_run_id

logger = logging.getLogger(__name__)


def _default_runs_dir() -> Path:
    from backend.paths import data_dir
    return data_dir() / "collab_runs"


class CollabRunManager:
    """Process-wide registry for live & persisted autonomous collaboration runs."""

    def __init__(
        self,
        *,
        root_dir: Optional[Path] = None,
        runner_factory: Optional[Callable[[], AgentTurnRunner]] = None,
    ) -> None:
        self._root_dir = Path(root_dir) if root_dir is not None else _default_runs_dir()
        self._runner_factory = runner_factory or LiuruyanAgentRunner
        self._runs: Dict[str, AutonomousRoomRuntime] = {}
        self._crystallized_seq: Dict[str, int] = {}

    @property
    def root_dir(self) -> Path:
        return self._root_dir

    def create_and_start_run(
        self,
        *,
        goal: str,
        members: List[MemberSpec],
        lead_id: Optional[str] = None,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        workspace_path: Optional[str] = None,
        plugin_name: str = "work_collab",
        clean_blind: bool = False,
        permission_mode: str = "readonly",
        limits: Optional[BudgetLimits] = None,
        metadata: Optional[Dict[str, Any]] = None,
        auto_start_loop: bool = True,
    ) -> AutonomousRoomRuntime:
        if not str(goal or "").strip():
            raise ValueError("goal must not be empty")
        if not members:
            raise ValueError("At least 1 participant is required")

        resolved_lead = lead_id if lead_id and any(m.agent_id == lead_id for m in members) else members[0].agent_id
        normalized_members: List[MemberSpec] = []
        for m in members:
            is_lead = m.agent_id == resolved_lead
            normalized_members.append(
                MemberSpec(
                    agent_id=m.agent_id,
                    name=m.name,
                    role=m.role,
                    instruction=m.instruction,
                    model=m.model,
                    is_lead=is_lead,
                    can_ask_user=bool(m.can_ask_user or is_lead),
                    contacts=m.contacts,
                    runtime_type=m.runtime_type,
                    engine_id=m.engine_id,
                )
            )

        run_id = new_id("run")
        spec = RunSpec(
            run_id=run_id,
            goal=goal.strip(),
            members=normalized_members,
            lead_id=resolved_lead,
            scene_id=scene_id,
            session_id=session_id,
            workspace_path=workspace_path,
            plugin_name=plugin_name or "work_collab",
            clean_blind=bool(clean_blind),
            permission_mode=permission_mode or "readonly",
            limits=limits or BudgetLimits(),
            metadata=dict(metadata or {}),
        )
        store = CollabRunStore(self._root_dir, run_id)
        rt = AutonomousRoomRuntime(
            spec,
            runner=self._runner_factory(),
            store=store,
        )
        rt._on_completed = lambda runtime, rid=run_id: self._schedule_post_run_crystallize(rid)
        self._runs[run_id] = rt
        rt.start()

        if auto_start_loop:
            task = rt.ensure_background_loop()
            task.add_done_callback(lambda _t, rid=run_id: self._schedule_post_run_crystallize(rid))

        return rt

    def _schedule_post_run_crystallize(self, run_id: str) -> None:
        rt = self._runs.get(run_id)
        if rt is None or rt.phase != "completed":
            return
        if not rt.spec.session_id or not rt.final_summary:
            return
        if self._crystallized_seq.get(run_id, -1) >= rt._seq:
            return
        self._crystallized_seq[run_id] = rt._seq
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(self._crystallize_to_session(rt))
        except RuntimeError:
            pass

    async def _crystallize_to_session(self, rt: AutonomousRoomRuntime) -> None:
        """Persist ONE clean final delivery summary to bound collab session (never mid-run chatter)."""
        sid = rt.spec.session_id
        if not sid or not rt.final_summary:
            return
        try:
            from backend.session import get_session_manager
            session_mgr = get_session_manager()
            sess = await session_mgr.get_session(sid)
            if not sess:
                return
            art_note = ""
            if rt.deliverable_artifacts:
                links = "、".join(
                    f"[{name}](/social/collab-runs/{rt.spec.run_id}/artifacts/{name})"
                    for name in rt.deliverable_artifacts
                )
                art_note = f"\n\n**交付制品**：{links}"
            is_partial = rt.completion_kind == "partial" and bool(rt.incomplete_required_tasks)
            gap_note = ""
            if is_partial:
                gap_list = "、".join(
                    f"{t.get('id', '')}「{t.get('title', '')}」"
                    for t in rt.incomplete_required_tasks[:6]
                )
                gap_note = f"\n\n> ⚠️ **部分交付提示**：尚有 {len(rt.incomplete_required_tasks)} 项必选任务未完成（{gap_list}）。"
            title_prefix = "自主协作部分交付" if is_partial else "自主协作交付"
            body = f"【{title_prefix} · `{rt.spec.run_id}`】\n\n{rt.final_summary}{gap_note}{art_note}"
            await session_mgr.append_assistant_structured(
                sid,
                segments=[{"type": "text", "content": body}],
                text=body,
                agent_id=rt.spec.lead_id,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[collab_manager] post-run crystallize failed run=%s: %s", rt.spec.run_id, exc)

    def get_run(self, run_id: str) -> Optional[AutonomousRoomRuntime]:
        try:
            clean_id = validate_run_id(run_id)
        except ValueError:
            return None
        rt = self._runs.get(clean_id)
        if rt is not None:
            return rt
        store = CollabRunStore(self._root_dir, clean_id)
        state = store.load_state()
        if state is None:
            return None
        rt = AutonomousRoomRuntime.hydrate(
            state,
            runner=self._runner_factory(),
            store=store,
        )
        rt._on_completed = lambda runtime, rid=clean_id: self._schedule_post_run_crystallize(rid)
        if rt.phase == "completed":
            self._crystallized_seq[clean_id] = rt._seq
        # Hydrated runs after server restart come back paused until user explicitly resumes,
        # avoiding surprise background token spend right on startup!
        if rt.phase == "running":
            rt.phase = "paused"
            rt.pause_reason = "服务重启后已自动暂停，点击「继续」可从断点无缝恢复。"
            rt._persist_state()
        self._runs[clean_id] = rt
        self._evict_idle_runs()
        return rt

    def _evict_idle_runs(self, max_cached: int = 32) -> None:
        """按最旧优先驱逐无活跃驱动任务且无订阅者的历史协作运行，避免 list_runs 撑爆内存。"""
        if len(self._runs) <= max_cached:
            return
        candidates = []
        for rid, rt in list(self._runs.items()):
            driver_active = rt._driver_task is not None and not rt._driver_task.done()
            if rt.phase == "running" or driver_active or getattr(rt, "_subscribers", None):
                continue
            candidates.append((float(getattr(rt, "updated_at", 0.0) or 0.0), rid))
        candidates.sort(key=lambda x: x[0])
        for _, rid in candidates:
            if len(self._runs) <= max_cached:
                break
            self._runs.pop(rid, None)
            self._crystallized_seq.pop(rid, None)

    def list_runs(
        self,
        *,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        limit: int = 20,
    ) -> List[Dict[str, Any]]:
        seen_ids = set(self._runs.keys())
        ordered_ids = list(self._runs.keys())
        for disk_id in list_persisted_run_ids(self._root_dir):
            if disk_id not in seen_ids:
                ordered_ids.append(disk_id)
                seen_ids.add(disk_id)

        results: List[Dict[str, Any]] = []
        for rid in ordered_ids:
            rt = self.get_run(rid)
            if rt is None:
                continue
            if scene_id and rt.spec.scene_id != scene_id:
                continue
            if session_id and rt.spec.session_id != session_id:
                continue
            view = rt.get_view()
            results.append(
                {
                    "run_id": view["run_id"],
                    "scene_id": view["scene_id"],
                    "session_id": view["session_id"],
                    "goal": view["goal"],
                    "lead_id": view["lead_id"],
                    "phase": view["phase"],
                    "phase_label": view["phase_label"],
                    "headline": view["headline"],
                    "needs_user_attention": view["needs_user_attention"],
                    "unread_milestones": view["unread_milestones"],
                    "counts": view["counts"],
                    "usage": view["usage"],
                    "created_at": view["created_at"],
                    "updated_at": view["updated_at"],
                }
            )
            if len(results) >= max(1, limit):
                break

        results.sort(key=lambda r: float(r.get("updated_at") or 0.0), reverse=True)
        return results

    async def shutdown_all(self, *, timeout: float = 5.0) -> None:
        """Gracefully pause active runs and flush checkpoints on server shutdown."""
        driver_tasks: List[asyncio.Task] = []
        for rt in list(self._runs.values()):
            if rt.phase == "running":
                rt.pause("服务正在关闭，已保存断点快照")
            if rt._driver_task is not None and not rt._driver_task.done():
                rt._driver_task.cancel()
                driver_tasks.append(rt._driver_task)
        if driver_tasks:
            try:
                await asyncio.wait_for(
                    asyncio.gather(*driver_tasks, return_exceptions=True),
                    timeout=timeout,
                )
            except asyncio.TimeoutError:
                pass


_manager_singleton: Optional[CollabRunManager] = None


def get_collab_run_manager() -> CollabRunManager:
    global _manager_singleton
    if _manager_singleton is None:
        _manager_singleton = CollabRunManager()
    return _manager_singleton


def set_collab_run_manager_for_testing(manager: Optional[CollabRunManager]) -> None:
    global _manager_singleton
    _manager_singleton = manager
