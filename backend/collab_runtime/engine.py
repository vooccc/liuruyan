"""Single-flight event-driven autonomous collaboration scheduler.

Design highlights:
- Strictly zero-coupling core (depends only on `AgentTurnRunner` Protocol).
- Per-member Append-Only history + static protocol prefix → high KV Cache hit.
- Two-tier mailboxes (`urgent=True` wakes, `urgent=False` lazy-buffers) +
  short-window debounce coalescing to cut redundant LLM calls.
- Exact DAG wait-graph cycle detection (`all` / `any` wait modes) + early
  settlement when waited peers/tasks are already finished.
- `claimed_messages` crash-safe checkpoints & full `hydrate()` recovery.
- Unified ordered event stream (`subscribe_events`) feeding `/ws/events` with
  ring-buffer + disk `events.jsonl` replay for seamless reconnects.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from pathlib import Path
from typing import Any, AsyncIterator, Deque, Dict, List, Optional, Sequence, Tuple

from .budget import BudgetTracker
from .mailbox import MailboxError, MailboxHub
from .models import (
    AgentTurnRunner,
    ArtifactMeta,
    CollabEvent,
    CollabMessage,
    CompletionKind,
    ErrorKind,
    MemberSpec,
    MemberState,
    PendingDecision,
    RunPhase,
    RunSpec,
    SYSTEM_ENDPOINT,
    TaskItem,
    TurnContext,
    TurnResult,
    USER_ENDPOINT,
    WaitMode,
    WaitState,
    new_id,
)
from .plugin import RoomPlugin, get_plugin
from .projection import project_run_view
from .store import ArtifactError, CollabRunStore
from .wait_graph import WaitCycleError, assert_resolvable, build_effective_wait_graph

logger = logging.getLogger(__name__)

_RING_BUFFER_SIZE = 500
_SUBSCRIBER_QUEUE_SIZE = 1024
_MAX_TRANSIENT_RETRIES = 2


class PermissionErrorCollab(PermissionError):
    """Raised when a non-authorized member invokes a lead-only tool."""


class AutonomousRoomRuntime:
    """Event-driven autonomous multi-agent collaboration runtime."""

    def __init__(
        self,
        spec: RunSpec,
        *,
        runner: AgentTurnRunner,
        store: Optional[CollabRunStore] = None,
        plugin: Optional[RoomPlugin] = None,
    ) -> None:
        self.spec = spec
        self.runner = runner
        self.store = store
        self.plugin: RoomPlugin = plugin or get_plugin(spec.plugin_name)

        self.phase: RunPhase = "running"
        self.pause_reason: Optional[str] = None
        self.final_summary: Optional[str] = None
        self.deliverable_artifacts: List[str] = []
        self.completion_kind: Optional[CompletionKind] = None
        self.incomplete_required_tasks: List[Dict[str, Any]] = []
        self.pending_decision: Optional[PendingDecision] = None
        self.created_at: float = time.time()
        self.updated_at: float = self.created_at

        self.mail = MailboxHub()
        self.members: Dict[str, MemberState] = {}
        self.tasks: Dict[str, TaskItem] = {}
        self.artifacts: Dict[str, ArtifactMeta] = {}
        self.budget = BudgetTracker(limits=spec.limits)

        self._seq: int = 0
        self._board_seq: int = 0
        self._last_seen_seq: int = 0
        self._deadlock_wakeups: int = 0
        self._started: bool = False
        self._finished_event = asyncio.Event()
        self._wakeup_event = asyncio.Event()

        # Active in-flight member wake tasks and cancellation signals
        self._active_tasks: Dict[str, asyncio.Task] = {}
        self._member_cancel: Dict[str, asyncio.Event] = {}
        self._wake_yield_reason: Dict[str, Optional[str]] = {}
        self._wake_progress_flag: Dict[str, bool] = {}
        self._wake_sent_to: Dict[str, set[str]] = {}
        self._wake_written_artifacts: Dict[str, List[str]] = {}
        self._wake_reported_tasks: Dict[str, List[str]] = {}
        self._coalesce_ready_at: Dict[str, float] = {}
        self._driver_task: Optional[asyncio.Task] = None

        # Ordered event pub/sub (ring buffer + fan-out queues for /ws/events)
        self._event_ring: Deque[CollabEvent] = deque(maxlen=_RING_BUFFER_SIZE)
        self._subscribers: List[asyncio.Queue[Optional[Dict[str, Any]]]] = []
        self._terminal_closed: bool = False
        self._on_completed: Optional[Any] = None

        # Per-member execution trace & live telemetry (isolated from LLM context & events.jsonl)
        self._member_traces: Dict[str, Deque[Dict[str, Any]]] = {}
        self._member_tool_counts: Dict[str, int] = {}
        self._member_active_tool: Dict[str, Optional[Dict[str, Any]]] = {}
        self._member_active_wake: Dict[str, Optional[Dict[str, Any]]] = {}
        self._member_last_action: Dict[str, str] = {}
        self._wake_action_recorded: Dict[str, bool] = {}

        # Initialize members and contact graph
        for mspec in spec.members:
            self.members[mspec.agent_id] = MemberState(spec=mspec)
            self.mail.add_member(mspec.agent_id)
            if mspec.is_lead or mspec.can_ask_user:
                self.mail.connect(mspec.agent_id, USER_ENDPOINT)

        # Configure peer contacts: explicit contacts if set, otherwise full room mesh
        all_ids = list(self.members.keys())
        has_custom = any(m.spec.contacts is not None for m in self.members.values())
        if not has_custom:
            self.mail.connect_mesh(all_ids)
        else:
            for m in self.members.values():
                peers = m.spec.contacts if m.spec.contacts is not None else all_ids
                for peer in peers:
                    if peer in self.members and peer != m.spec.agent_id:
                        self.mail.connect(m.spec.agent_id, peer)

    # ─── Identity helpers ───

    def resolve_member_id(self, ref: str) -> str:
        cleaned = str(ref or "").strip()
        if cleaned in self.members:
            return cleaned
        low = cleaned.lower()
        for mid, m in self.members.items():
            if m.spec.name.strip().lower() == low or mid.lower() == low:
                return mid
        raise MailboxError(
            f"Unknown member {ref!r}. Available: "
            + ", ".join(f"{m.spec.name}({mid})" for mid, m in self.members.items())
        )

    def _member_names_map(self) -> Dict[str, str]:
        return {mid: m.spec.name for mid, m in self.members.items()}

    def get_wake_sent_targets(self, member_id: str) -> set[str]:
        """Return peers already messaged by `member_id` during its currently active wake."""
        return set(self._wake_sent_to.get(member_id, ()))

    def get_wake_written_artifacts(self, member_id: str) -> List[str]:
        """Return artifact names already written by `member_id` during its currently active wake."""
        return list(self._wake_written_artifacts.get(member_id, ()))

    def record_wake_reported_tasks(self, member_id: str, task_ids: Sequence[str]) -> None:
        """Record tasks explicitly reported by an external member during the current wake."""
        bucket = self._wake_reported_tasks.setdefault(member_id, [])
        for tid in task_ids:
            clean = str(tid or "").strip()
            if clean and clean not in bucket:
                bucket.append(clean)

    def _cleanup_bridges(self) -> None:
        try:
            from .bridge import revoke_run_bridges
            run_dir = self.store.run_dir if self.store is not None else None
            revoke_run_bridges(self.spec.run_id, run_dir=run_dir)
        except Exception:
            pass

    def _build_static_roster_text(self) -> str:
        lines = ["## 本次协作室成员"]
        for m in self.members.values():
            lead_tag = " [主理人/Lead]" if m.spec.is_lead else ""
            ext_tag = ""
            if m.spec.runtime_type == "acp":
                eng = f" · {m.spec.engine_id}" if m.spec.engine_id else ""
                ext_tag = f" [外部原生智能体{eng}]"
            role_tag = f"（{m.spec.role}）" if m.spec.role else ""
            lines.append(f"- `{m.spec.agent_id}` · {m.spec.name}{lead_tag}{ext_tag}{role_tag}")
        return "\n".join(lines)

    # ─── Event emission, persistence, and /ws/events fan-out ───

    def _emit(
        self,
        event_type: str,
        *,
        actor_id: Optional[str] = None,
        data: Optional[Dict[str, Any]] = None,
    ) -> CollabEvent:
        self._seq += 1
        now = time.time()
        self.updated_at = now
        ev = CollabEvent(
            seq=self._seq,
            type=event_type,
            ts=now,
            actor_id=actor_id,
            data=dict(data or {}),
        )
        self._event_ring.append(ev)
        if self.store is not None:
            try:
                self.store.append_event(ev)
            except Exception as exc:  # noqa: BLE001
                logger.warning("[collab_runtime] append_event failed: %s", exc)
        self._fanout_raw(ev.to_dict())
        return ev

    def _record_trace(self, member_id: str, entry: Dict[str, Any]) -> None:
        buf = self._member_traces.setdefault(member_id, deque(maxlen=400))
        buf.append(entry)
        if self.store is not None:
            try:
                self.store.append_trace(member_id, entry)
            except Exception as exc:  # noqa: BLE001
                logger.debug("[collab_runtime] append_trace failed: %s", exc)

    def _record_member_action(self, member_id: str, action_text: str) -> None:
        clean = str(action_text or "").strip()[:120]
        if not clean:
            return
        self._member_last_action[member_id] = clean
        self._wake_action_recorded[member_id] = True
        member = self.members.get(member_id)
        if member is not None:
            member.note = clean

    async def _emit_ephemeral_stream(self, actor_id: str, chunk: Dict[str, Any]) -> None:
        """Broadcast live thinking/text/tool_call deltas WITHOUT polluting events.jsonl."""
        now = time.time()
        kind = str(chunk.get("kind") or "")
        active = self._member_active_wake.get(actor_id)

        if kind == "text" and active is not None:
            delta = str(chunk.get("text") or "")
            if delta and active["text_len"] < 24000:
                active["text_parts"].append(delta)
                active["text_len"] += len(delta)
        elif kind == "thinking" and active is not None:
            delta = str(chunk.get("text") or "")
            if delta and active["thinking_len"] < 12000:
                active["thinking_parts"].append(delta)
                active["thinking_len"] += len(delta)
        elif kind == "tool_start":
            tname = str(chunk.get("name") or "")
            tid = str(chunk.get("tool_use_id") or "")
            if tname:
                self._member_active_tool[actor_id] = {
                    "name": tname,
                    "args_preview": "",
                    "tool_use_id": tid,
                    "started_at": now,
                }
        elif kind == "tool_call":
            tname = str(chunk.get("name") or "")
            tid = str(chunk.get("tool_use_id") or "") or new_id("tc")
            args_preview = str(chunk.get("args_preview") or "")
            args_obj = chunk.get("args") if isinstance(chunk.get("args"), dict) else {}
            self._member_tool_counts[actor_id] = self._member_tool_counts.get(actor_id, 0) + 1
            self._member_active_tool[actor_id] = {
                "name": tname,
                "args_preview": args_preview,
                "tool_use_id": tid,
                "started_at": now,
            }
            if active is not None:
                active["tool_starts"][tid] = time.monotonic()
                active["tool_previews"][tid] = args_preview
            trace_entry = {
                "kind": "tool_call",
                "wake": active["wake"] if active else self.members[actor_id].usage.wakes,
                "tool_use_id": tid,
                "name": tname,
                "args_preview": args_preview,
                "args": args_obj,
                "ts": now,
            }
            self._record_trace(actor_id, trace_entry)
            chunk = {**chunk, "tool_use_id": tid, "ts": now}
        elif kind == "tool_result":
            tname = str(chunk.get("name") or "")
            tid = str(chunk.get("tool_use_id") or "")
            duration_ms: Optional[int] = None
            saved_preview = ""
            if active is not None and tid:
                if tid in active["tool_starts"]:
                    duration_ms = int(round((time.monotonic() - active["tool_starts"].pop(tid)) * 1000))
                saved_preview = str(active["tool_previews"].pop(tid, "") or "")
            if active is not None:
                raw_res = " ".join(str(chunk.get("result_preview") or "").split())
                res_snip = raw_res[:160] + ("…" if len(raw_res) > 160 else "")
                active["tools_done"].append(
                    {
                        "name": tname,
                        "args_preview": saved_preview[:90],
                        "result_preview": res_snip,
                        "is_error": bool(chunk.get("is_error")),
                    }
                )
                active["tools_done_total"] = int(active.get("tools_done_total") or 0) + 1
            cur_tool = self._member_active_tool.get(actor_id)
            if cur_tool is not None and (not tid or cur_tool.get("tool_use_id") == tid or cur_tool.get("name") == tname):
                self._member_active_tool[actor_id] = None
            trace_entry = {
                "kind": "tool_result",
                "wake": active["wake"] if active else self.members[actor_id].usage.wakes,
                "tool_use_id": tid,
                "name": tname,
                "result_preview": str(chunk.get("result_preview") or ""),
                "is_error": bool(chunk.get("is_error")),
                "duration_ms": duration_ms,
                "ts": now,
            }
            self._record_trace(actor_id, trace_entry)
            chunk = {**chunk, "duration_ms": duration_ms, "ts": now}

        payload = {
            "event_id": None,
            "seq": self._seq,
            "type": "member.streaming",
            "ts": now,
            "actor_id": actor_id,
            "data": dict(chunk),
            "ephemeral": True,
        }
        self._fanout_raw(payload)

    @staticmethod
    def _signal_subscriber_close(q: asyncio.Queue) -> None:
        """队列满时先弹出 1 条最旧事件再推 None 哨兵，防止慢消费者永久挂死。"""
        try:
            q.put_nowait(None)
            return
        except asyncio.QueueFull:
            pass
        try:
            q.get_nowait()
        except asyncio.QueueEmpty:
            pass
        try:
            q.put_nowait(None)
        except asyncio.QueueFull:
            pass

    def _fanout_raw(self, payload: Dict[str, Any]) -> None:
        dead: List[asyncio.Queue] = []
        for q in list(self._subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                dead.append(q)
        for q in dead:
            if q in self._subscribers:
                self._subscribers.remove(q)
            self._signal_subscriber_close(q)

    def _mark_stream_terminal(self) -> None:
        if self._terminal_closed:
            return
        self._terminal_closed = True
        for q in list(self._subscribers):
            self._signal_subscriber_close(q)

    async def subscribe_events(
        self,
        last_event_id: Optional[int] = None,
    ) -> AsyncIterator[Dict[str, Any]]:
        """Ordered event stream compatible with `/ws/events` multiplexing."""
        queue: asyncio.Queue[Optional[Dict[str, Any]]] = asyncio.Queue(
            maxsize=_SUBSCRIBER_QUEUE_SIZE
        )
        self._subscribers.append(queue)
        try:
            # 1) Replay missed events from memory ring or disk fallback
            cursor = last_event_id if last_event_id is not None else 0
            backlog: List[CollabEvent] = []
            if last_event_id is not None:
                oldest_in_ring = self._event_ring[0].seq if self._event_ring else None
                if (
                    self.store is not None
                    and (oldest_in_ring is None or cursor < oldest_in_ring - 1)
                ):
                    backlog = self.store.read_events(since_seq=cursor)
                else:
                    backlog = [e for e in self._event_ring if e.seq > cursor]

            yield {
                "type": "replay_control",
                "resume_mode": "tail" if last_event_id is not None else "live",
                "cursor": last_event_id,
                "latest_event_id": self._seq,
                "phase": self.phase,
            }
            seen_seq = cursor
            for ev in backlog:
                if ev.seq > seen_seq:
                    seen_seq = ev.seq
                    yield ev.to_dict()

            if self._terminal_closed:
                return

            # 2) Live tail
            while True:
                item = await queue.get()
                if item is None:
                    return
                ev_seq = item.get("event_id")
                if isinstance(ev_seq, int) and ev_seq <= seen_seq:
                    continue
                if isinstance(ev_seq, int):
                    seen_seq = ev_seq
                yield item
        finally:
            if queue in self._subscribers:
                self._subscribers.remove(queue)

    # ─── Snapshot & Crash Hydration ───

    def snapshot_state(self) -> Dict[str, Any]:
        return {
            "version": 1,
            "spec": self.spec.to_dict(),
            "phase": self.phase,
            "pause_reason": self.pause_reason,
            "final_summary": self.final_summary,
            "deliverable_artifacts": list(self.deliverable_artifacts),
            "completion_kind": self.completion_kind,
            "incomplete_required_tasks": list(self.incomplete_required_tasks),
            "pending_decision": (
                self.pending_decision.to_dict() if self.pending_decision else None
            ),
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "seq": self._seq,
            "board_seq": self._board_seq,
            "last_seen_seq": self._last_seen_seq,
            "deadlock_wakeups": self._deadlock_wakeups,
            "started": self._started,
            "budget": self.budget.to_dict(),
            "mail": self.mail.snapshot(),
            "members": {mid: m.to_dict() for mid, m in self.members.items()},
            "tasks": {tid: t.to_dict() for tid, t in self.tasks.items()},
            "artifacts": {name: a.to_dict() for name, a in self.artifacts.items()},
        }

    def _persist_state(self) -> None:
        if self.store is not None:
            try:
                self.store.save_state(self.snapshot_state())
            except Exception as exc:  # noqa: BLE001
                logger.warning("[collab_runtime] save_state failed: %s", exc)

    @classmethod
    def hydrate(
        cls,
        state: Dict[str, Any],
        *,
        runner: AgentTurnRunner,
        store: Optional[CollabRunStore] = None,
        plugin: Optional[RoomPlugin] = None,
    ) -> "AutonomousRoomRuntime":
        """Restore a run from `state.json`, requeuing any uncheckpointed claimed messages."""
        spec = RunSpec.from_dict(state["spec"])
        rt = cls(spec, runner=runner, store=store, plugin=plugin)
        rt.phase = state.get("phase", "paused")
        rt.pause_reason = state.get("pause_reason")
        rt.final_summary = state.get("final_summary")
        rt.deliverable_artifacts = list(state.get("deliverable_artifacts") or [])
        raw_ck = state.get("completion_kind")
        if raw_ck in ("full", "partial"):
            rt.completion_kind = raw_ck
        else:
            rt.completion_kind = "full" if rt.phase == "completed" else None
        rt.incomplete_required_tasks = list(state.get("incomplete_required_tasks") or [])
        rt.pending_decision = PendingDecision.from_dict(state.get("pending_decision"))
        rt.created_at = float(state.get("created_at", time.time()))
        rt.updated_at = float(state.get("updated_at", rt.created_at))
        rt._seq = int(state.get("seq", 0))
        rt._board_seq = int(state.get("board_seq", 0))
        rt._last_seen_seq = int(state.get("last_seen_seq", 0))
        rt._deadlock_wakeups = int(state.get("deadlock_wakeups", 0))
        rt._started = bool(state.get("started", True))
        rt.budget = BudgetTracker.from_dict(
            state.get("budget"),
            spec.limits,
            is_running=(rt.phase == "running"),
        )
        rt.mail.hydrate(state.get("mail"))

        rt.members = {
            mid: MemberState.from_dict(mdata)
            for mid, mdata in (state.get("members") or {}).items()
        }
        rt.tasks = {
            tid: TaskItem.from_dict(tdata)
            for tid, tdata in (state.get("tasks") or {}).items()
        }
        rt.artifacts = {
            name: ArtifactMeta.from_dict(adata)
            for name, adata in (state.get("artifacts") or {}).items()
        }

        # Crash recovery: any member that was mid-wake has uncheckpointed claimed_messages.
        # Put them back at the front of its mailbox so zero work is lost!
        for mid, member in rt.members.items():
            if member.claimed_messages:
                rt.mail.requeue_front(mid, member.claimed_messages)
                member.claimed_messages = []
            if member.status == "running":
                member.status = "queued" if rt.mail.has_urgent(mid) else "idle"

        if rt.store is not None:
            for ev in rt.store.read_events(since_seq=max(0, rt._seq - _RING_BUFFER_SIZE)):
                rt._event_ring.append(ev)
            for mid in rt.members:
                persisted_trace = rt.store.read_trace(mid, limit=400)
                if persisted_trace:
                    rt._member_traces[mid] = deque(persisted_trace, maxlen=400)
                    rt._member_tool_counts[mid] = sum(
                        1 for e in persisted_trace if e.get("kind") == "tool_call"
                    )
            rt._rebuild_member_actions_from_events()

        if rt.phase in ("completed", "failed", "cancelled"):
            rt._terminal_closed = True
            rt._finished_event.set()
        return rt

    def _rebuild_member_actions_from_events(self) -> None:
        """Recover concise per-member latest action strings from event log on hydrate."""
        names = self._member_names_map()
        for ev in self._event_ring:
            aid = ev.actor_id
            if not aid or aid not in self.members:
                continue
            d = ev.data
            if ev.type == "task.created":
                self._member_last_action[aid] = f"新建任务 {d.get('task_id', '')}「{d.get('title', '')}」"[:120]
            elif ev.type == "task.claimed":
                self._member_last_action[aid] = f"认领任务 {d.get('task_id', '')}「{d.get('title', '')}」"[:120]
            elif ev.type == "task.completed":
                arts = d.get("artifact_refs") or []
                suffix = f" · 产出 {', '.join(arts)}" if arts else ""
                self._member_last_action[aid] = f"已完成 {d.get('task_id', '')}「{d.get('title', '')}」{suffix}"[:120]
            elif ev.type == "artifact.written":
                self._member_last_action[aid] = f"写入制品 {d.get('name', '')} v{d.get('version', 1)}"[:120]
            elif ev.type == "message.sent":
                to_list = d.get("to") if isinstance(d.get("to"), list) else [d.get("to")]
                to_str = "、".join(names.get(str(t), str(t)) for t in to_list if t)
                arts = d.get("artifact_refs") or []
                suffix = f"（附 {', '.join(arts)}）" if arts else ""
                self._member_last_action[aid] = f"已同步给 {to_str}{suffix}"[:120]
            elif ev.type == "member.waiting":
                pending = [names.get(str(t), str(t)) for t in (d.get("pending") or [])]
                self._member_last_action[aid] = f"等待 {'、'.join(pending)}"[:120]
            elif ev.type == "member.wait_settled":
                settled = [names.get(str(t), str(t)) for t in (d.get("settled_by") or [])]
                self._member_last_action[aid] = f"已收到 {'、'.join(settled)} 结果，准备继续"[:120]
            elif ev.type == "run.completed":
                self._member_last_action[aid] = "已完成最终交付"

    def _synthesize_fallback_trace(self, member_id: str) -> List[Dict[str, Any]]:
        """Synthesize readable trace entries from events + last_reply for pre-trace runs."""
        member = self.members[member_id]
        names = self._member_names_map()
        events = (
            self.store.read_events(since_seq=0, limit=300)
            if self.store is not None
            else list(self._event_ring)
        )
        entries: List[Dict[str, Any]] = []
        wake_idx = 0
        for ev in events:
            if ev.actor_id != member_id:
                continue
            d = ev.data
            if ev.type == "member.woke":
                wake_idx += 1
                entries.append(
                    {
                        "kind": "wake_start",
                        "wake": wake_idx,
                        "ts": ev.ts,
                        "trigger": f"收到 {d.get('messages', 1)} 条协作消息",
                    }
                )
            elif ev.type in ("task.created", "task.claimed", "task.completed", "task.reopened", "artifact.written"):
                act_map = {
                    "task.created": ("create_task", f"{d.get('task_id', '')} · {d.get('title', '')}"),
                    "task.claimed": ("claim_task", f"{d.get('task_id', '')} · {d.get('title', '')}"),
                    "task.completed": ("complete_task", f"{d.get('task_id', '')} · {d.get('title', '')}"),
                    "task.reopened": ("reopen_task", f"{d.get('task_id', '')} · {d.get('title', '')}"),
                    "artifact.written": ("write_artifact", f"{d.get('name', '')} v{d.get('version', 1)}"),
                }
                act, preview = act_map[ev.type]
                tid = f"hist_{ev.seq}"
                entries.append(
                    {
                        "kind": "tool_call",
                        "wake": max(1, wake_idx),
                        "tool_use_id": tid,
                        "name": "collab_board",
                        "args_preview": f"{act} · {preview}",
                        "args": d,
                        "ts": ev.ts,
                    }
                )
                entries.append(
                    {
                        "kind": "tool_result",
                        "wake": max(1, wake_idx),
                        "tool_use_id": tid,
                        "name": "collab_board",
                        "result_preview": str(d.get("summary") or d.get("note") or "已完成"),
                        "is_error": False,
                        "duration_ms": None,
                        "ts": ev.ts,
                    }
                )
            elif ev.type == "message.sent":
                to_list = d.get("to") if isinstance(d.get("to"), list) else [d.get("to")]
                to_str = "、".join(names.get(str(t), str(t)) for t in to_list if t)
                tid = f"hist_{ev.seq}"
                entries.append(
                    {
                        "kind": "tool_call",
                        "wake": max(1, wake_idx),
                        "tool_use_id": tid,
                        "name": "collab_send",
                        "args_preview": f"→ {to_str}",
                        "args": d,
                        "ts": ev.ts,
                    }
                )
                entries.append(
                    {
                        "kind": "tool_result",
                        "wake": max(1, wake_idx),
                        "tool_use_id": tid,
                        "name": "collab_send",
                        "result_preview": str(d.get("preview") or "已送达"),
                        "is_error": False,
                        "duration_ms": None,
                        "ts": ev.ts,
                    }
                )
            elif ev.type == "member.slept":
                entries.append(
                    {
                        "kind": "wake_end",
                        "wake": max(1, wake_idx),
                        "ts": ev.ts,
                        "duration_ms": d.get("duration_ms"),
                        "status": d.get("status") or member.status,
                        "text": "",
                    }
                )
        if member.last_reply:
            attached = False
            for item in reversed(entries):
                if item.get("kind") == "wake_end" and not item.get("text"):
                    item["text"] = member.last_reply
                    attached = True
                    break
            if not attached:
                entries.append(
                    {
                        "kind": "wake_end",
                        "wake": max(1, wake_idx or member.usage.wakes),
                        "ts": member.last_active_at or self.updated_at,
                        "status": member.status,
                        "text": member.last_reply,
                    }
                )
        return entries

    def get_member_trace(self, member_id: str, *, limit: int = 200) -> Dict[str, Any]:
        mid = self.resolve_member_id(member_id)
        member = self.members[mid]
        buf = self._member_traces.get(mid)
        if buf:
            entries = list(buf)
        elif self.store is not None:
            entries = self.store.read_trace(mid, limit=max(limit, 250))
            if entries:
                self._member_traces[mid] = deque(entries, maxlen=400)
        else:
            entries = []

        if not entries:
            entries = self._synthesize_fallback_trace(mid)
        if limit > 0 and len(entries) > limit:
            entries = entries[-limit:]

        active = self._member_active_wake.get(mid)
        active_snapshot: Optional[Dict[str, Any]] = None
        if active is not None and mid in self._active_tasks:
            active_snapshot = {
                "wake": active["wake"],
                "started_at": active["started_at"],
                "trigger": active["trigger"],
                "text": "".join(active["text_parts"]),
                "thinking": "".join(active["thinking_parts"]),
                "active_tool": self._member_active_tool.get(mid),
            }

        return {
            "agent_id": mid,
            "name": member.spec.name,
            "status": member.status,
            "tool_calls_count": self._member_tool_counts.get(mid, 0),
            "entries": entries,
            "active_wake": active_snapshot,
        }

    # ─── Public ViewModel & Seen Cursor ───

    def get_view(self, *, last_seen_seq: Optional[int] = None) -> Dict[str, Any]:
        seen = self._last_seen_seq if last_seen_seq is None else max(0, int(last_seen_seq))
        events: Sequence[CollabEvent]
        min_needed_seq = max(1, self._seq - 500 + 1)
        ring_covers = bool(self._event_ring) and self._event_ring[0].seq <= min_needed_seq
        if self.store is not None and self._seq > 0 and not ring_covers:
            events = self.store.read_events(since_seq=max(0, self._seq - 500))
        else:
            events = list(self._event_ring)
        member_telemetry: Dict[str, Dict[str, Any]] = {}
        for mid, m in self.members.items():
            member_telemetry[mid] = {
                "latest_action": self._member_last_action.get(mid) or m.note,
                "tool_calls_count": self._member_tool_counts.get(mid, 0),
                "active_tool": self._member_active_tool.get(mid) if m.status == "running" else None,
            }
        return project_run_view(
            spec=self.spec,
            phase=self.phase,
            members=self.members,
            tasks=self.tasks,
            artifacts=self.artifacts,
            events=events,
            budget=self.budget,
            pending_decision=self.pending_decision,
            last_seq=self._seq,
            last_seen_seq=seen,
            pause_reason=self.pause_reason,
            final_summary=self.final_summary,
            deliverable_artifacts=self.deliverable_artifacts,
            completion_kind=self.completion_kind,
            incomplete_required_tasks=self.incomplete_required_tasks,
            created_at=self.created_at,
            updated_at=self.updated_at,
            member_telemetry=member_telemetry,
        )

    def mark_seen(self, seq: Optional[int] = None) -> int:
        target = self._seq if seq is None else min(self._seq, max(0, int(seq)))
        if target > self._last_seen_seq:
            self._last_seen_seq = target
            self._persist_state()
        return self._last_seen_seq

    # ─── Lifecycle & Scheduling Loop ───

    def start(self) -> None:
        """Seed initial goal into lead's mailbox and emit `run.started`."""
        if self._started:
            return
        self._started = True
        self.phase = "running"
        self.budget.resume_clock()
        lead_id = self.spec.lead_id
        if lead_id not in self.members:
            lead_id = next(iter(self.members.keys()))
            self.spec.lead_id = lead_id

        self._emit(
            "run.started",
            actor_id=USER_ENDPOINT,
            data={
                "goal": self.spec.goal,
                "lead_id": lead_id,
                "members": [m.spec.agent_id for m in self.members.values()],
            },
        )
        init_msg = CollabMessage(
            id=new_id("msg"),
            from_id=USER_ENDPOINT,
            to_id=lead_id,
            content=f"老板下达协作目标：\n{self.spec.goal}\n\n请作为主理人组织团队推进并最终交付。",
            urgent=True,
            kind="user",
        )
        self.mail.enqueue(init_msg)
        self.members[lead_id].status = "queued"
        self._coalesce_ready_at[lead_id] = 0.0  # immediate start for boss goal
        self._persist_state()
        self._wakeup_event.set()

    def ensure_background_loop(self) -> asyncio.Task:
        if self._driver_task is None or self._driver_task.done():
            self._wakeup_event = asyncio.Event()
            if not self._finished_event.is_set():
                self._finished_event = asyncio.Event()
            self._driver_task = asyncio.create_task(
                self.run_until_terminal(),
                name=f"collab-run:{self.spec.run_id}",
            )
        return self._driver_task

    async def run_until_terminal(self, *, stop_on_pause: bool = False) -> RunPhase:
        """Single-flight event loop: wakes ready members concurrently, 0 polling."""
        if not self._started:
            self.start()

        while self.phase not in ("completed", "failed", "cancelled"):
            if stop_on_pause and self.phase in ("paused", "waiting_user"):
                break
            self._wakeup_event.clear()

            if self.phase == "running":
                # 1) Evaluate budget & wall time
                if self.budget.is_exhausted:
                    self._pause_internal(self.budget.exhausted_reason or "已达到运行预算上限")
                    self._emit(
                        "budget.exhausted",
                        data={"reason": self.budget.exhausted_reason},
                    )
                    self._persist_state()
                    continue

                # 2) Dispatch eligible members up to max_concurrent
                earliest_coalesce: Optional[float] = None
                now = time.monotonic()

                while len(self._active_tasks) < self.spec.limits.max_concurrent:
                    candidate, next_ready = self._pick_next_schedulable(now)
                    if candidate is None:
                        earliest_coalesce = next_ready
                        break
                    self._spawn_member_wake(candidate)

                # 3) Check idle / stall condition when nothing is active and nothing queued
                if not self._active_tasks and earliest_coalesce is None:
                    handled = self._handle_room_quiescent()
                    if handled:
                        continue

                # 4) Sleep until a wake finishes, coalesce expires, or external signal arrives
                wait_timeout: Optional[float] = None
                if earliest_coalesce is not None:
                    wait_timeout = max(0.01, earliest_coalesce - time.monotonic())
                elif self.spec.limits.max_wall_seconds > 0 and not self._active_tasks:
                    remaining = self.budget.limits.max_wall_seconds - self.budget.elapsed_seconds()
                    wait_timeout = max(0.05, remaining)

                try:
                    await asyncio.wait_for(self._wakeup_event.wait(), timeout=wait_timeout)
                except asyncio.TimeoutError:
                    pass
            else:
                # paused or waiting_user: zero-CPU sleep until user resumes/answers/stops
                await self._wakeup_event.wait()

        # Drain any in-flight tasks cleanly on terminal exit
        if self._active_tasks:
            for ev in self._member_cancel.values():
                ev.set()
            await asyncio.gather(*self._active_tasks.values(), return_exceptions=True)
            self._active_tasks.clear()

        self._persist_state()
        self._mark_stream_terminal()
        self._finished_event.set()
        return self.phase

    def _pick_next_schedulable(self, now: float) -> Tuple[Optional[str], Optional[float]]:
        """Fair FIFO selection by oldest urgent message timestamp, respecting coalesce window."""
        best_id: Optional[str] = None
        best_ts: float = float("inf")
        earliest_pending_coalesce: Optional[float] = None

        for mid, member in self.members.items():
            if mid in self._active_tasks:
                continue
            if member.paused_by_user or member.status in ("paused", "failed", "waiting_peer", "waiting_user"):
                continue
            if not self.mail.has_urgent(mid):
                continue

            ready_at = self._coalesce_ready_at.get(mid, 0.0)
            if ready_at > now:
                if earliest_pending_coalesce is None or ready_at < earliest_pending_coalesce:
                    earliest_pending_coalesce = ready_at
                continue

            oldest = self.mail.oldest_urgent_ts(mid) or 0.0
            if oldest < best_ts:
                best_ts = oldest
                best_id = mid

        return best_id, earliest_pending_coalesce

    def _spawn_member_wake(self, member_id: str) -> None:
        self._coalesce_ready_at.pop(member_id, None)
        cancel_ev = asyncio.Event()
        self._member_cancel[member_id] = cancel_ev
        task = asyncio.create_task(
            self._execute_member_wake(member_id, cancel_ev),
            name=f"collab-wake:{self.spec.run_id}:{member_id}",
        )
        self._active_tasks[member_id] = task

    async def _execute_member_wake(self, member_id: str, cancel_ev: asyncio.Event) -> None:
        member = self.members[member_id]
        drained = self.mail.drain(member_id)
        if not drained:
            self._active_tasks.pop(member_id, None)
            self._member_cancel.pop(member_id, None)
            self._wakeup_event.set()
            return

        # Persist claimed_messages BEFORE running LLM for crash recovery
        member.claimed_messages = list(drained)
        member.resume_pending = False
        member.status = "running"
        member.last_active_at = time.time()
        self._wake_yield_reason[member_id] = None
        self._wake_progress_flag[member_id] = False
        self._wake_sent_to[member_id] = set()
        self._wake_written_artifacts[member_id] = []
        self._wake_reported_tasks[member_id] = []
        self._wake_action_recorded[member_id] = False
        self._member_active_tool[member_id] = None
        self.budget.record_wake_start()
        member.usage.wakes += 1

        names_map = self._member_names_map()
        trigger_bits = []
        for msg in drained[:2]:
            who = (
                "老板"
                if msg.from_id == USER_ENDPOINT
                else ("系统" if msg.from_id == SYSTEM_ENDPOINT else names_map.get(msg.from_id, msg.from_id))
            )
            first_ln = (msg.content or "").strip().splitlines()[0][:64] if msg.content else ""
            trigger_bits.append(f"{who}: {first_ln}" if first_ln else who)
        trigger_summary = "；".join(trigger_bits) or f"收到 {len(drained)} 条协作消息"
        wake_no = member.usage.wakes
        wake_ts = time.time()
        self._member_active_wake[member_id] = {
            "wake": wake_no,
            "started_at": wake_ts,
            "trigger": trigger_summary,
            "text_parts": [],
            "text_len": 0,
            "thinking_parts": [],
            "thinking_len": 0,
            "tool_starts": {},
            "tool_previews": {},
            "tools_done": deque(maxlen=24),
            "tools_done_total": 0,
            "usage_in": 0,
            "usage_cached": 0,
            "usage_out": 0,
        }
        self._record_trace(
            member_id,
            {
                "kind": "wake_start",
                "wake": wake_no,
                "ts": wake_ts,
                "trigger": trigger_summary,
                "messages": len(drained),
            },
        )

        self._emit(
            "member.woke",
            actor_id=member_id,
            data={"messages": len(drained), "concurrent": len(self._active_tasks), "wake": wake_no},
        )
        self._persist_state()

        delta_prompt = self._build_delta_prompt(member, drained)
        static_protocol = self.plugin.build_static_protocol(self.spec, member)
        roster_text = self._build_static_roster_text()
        started = time.monotonic()

        async def _emit_stream(chunk: Dict[str, Any]) -> None:
            await self._emit_ephemeral_stream(member_id, chunk)

        def _on_live_usage(in_tok: int, cached_tok: int, out_tok: int, model_name: Optional[str]) -> None:
            member.usage.add(
                input_tokens=in_tok,
                cached_input_tokens=cached_tok,
                output_tokens=out_tok,
            )
            if model_name:
                member.spec.model = str(model_name)
            cur_active = self._member_active_wake.get(member_id)
            if cur_active is not None:
                cur_active["usage_in"] += max(0, int(in_tok))
                cur_active["usage_cached"] += max(0, int(cached_tok))
                cur_active["usage_out"] += max(0, int(out_tok))
            signal = self.budget.record_usage(
                input_tokens=in_tok,
                cached_input_tokens=cached_tok,
                output_tokens=out_tok,
            )
            if signal == "warn":
                self._emit(
                    "budget.warning",
                    data={
                        "detail": self.budget.tail_hint(True) or "预算已达 80%",
                        "usage": self.budget.total.to_dict(),
                    },
                )
            elif signal == "exhausted":
                self._wakeup_event.set()
            self._fanout_raw(
                {
                    "event_id": None,
                    "seq": self._seq,
                    "type": "member.streaming",
                    "ts": time.time(),
                    "actor_id": member_id,
                    "data": {
                        "kind": "usage_tick",
                        "total_usage": self.budget.total.to_dict(),
                        "member_usage": member.usage.to_dict(),
                        "limits": self.budget.limits.to_dict(),
                    },
                    "ephemeral": True,
                }
            )

        ctx = TurnContext(
            run_id=self.spec.run_id,
            spec=self.spec,
            member=member,
            static_protocol_prompt=static_protocol,
            roster_text=roster_text,
            incoming_messages=drained,
            delta_user_prompt=delta_prompt,
            history=list(member.history),
            cancel_event=cancel_ev,
            yield_requested=lambda: (
                "budget_exhausted"
                if self.budget.is_exhausted
                else self._wake_yield_reason.get(member_id)
            ),
            emit_stream=_emit_stream,
            runtime_port=self,
            on_usage=_on_live_usage,
        )

        result: Optional[TurnResult] = None
        raised_exc: Optional[BaseException] = None
        try:
            result = await self.runner.run_turn(ctx)
        except asyncio.CancelledError:
            self._member_active_tool[member_id] = None
            aborted_active = self._member_active_wake.pop(member_id, None)
            made_progress = self._wake_progress_flag.pop(member_id, False)
            written_arts = self._wake_written_artifacts.pop(member_id, [])
            self._wake_action_recorded.pop(member_id, None)
            self._wake_yield_reason.pop(member_id, None)
            self._wake_sent_to.pop(member_id, None)
            self._wake_reported_tasks.pop(member_id, None)

            partial_text = "".join(aborted_active["text_parts"]).strip() if aborted_active else ""
            partial_thinking = "".join(aborted_active["thinking_parts"])[:2000] if aborted_active else ""
            tools_done = list(aborted_active.get("tools_done") or []) if aborted_active else []
            tools_done_total = int(aborted_active.get("tools_done_total") or len(tools_done)) if aborted_active else 0
            had_work = bool(made_progress or written_arts or tools_done or partial_text)
            is_terminal_phase = self.phase in ("cancelled", "completed", "failed")

            if had_work:
                # Preserve recency-biased interrupted progress in append-only history so resuming
                # continues from the latest findings instead of amnesia-restarting!
                cp_parts: List[str] = []
                if partial_text:
                    if len(partial_text) <= 2000:
                        cp_parts.append(partial_text)
                    else:
                        cp_parts.append(
                            partial_text[:600] + "\n…（中间输出省略）…\n" + partial_text[-1300:]
                        )
                if tools_done:
                    recent_tools = tools_done[-12:]
                    omitted = max(0, tools_done_total - len(recent_tools))
                    tool_lines: List[str] = []
                    if omitted > 0:
                        tool_lines.append(
                            f"- …（已省略较早的 {omitted} 次调用，以下为最近 {len(recent_tools)} 次工具结果）"
                        )
                    for t in recent_tools:
                        call_sig = f"{t['name']}({t['args_preview']})" if t.get("args_preview") else t["name"]
                        err_tag = " [失败]" if t.get("is_error") else ""
                        res_tag = f" => {t['result_preview']}" if t.get("result_preview") else ""
                        tool_lines.append(f"- {call_sig}{err_tag}{res_tag}")
                    cp_parts.append("中断前最近工具调用与结果：\n" + "\n".join(tool_lines))
                if written_arts:
                    art_labels = [
                        f"{name} (v{self.artifacts[name].version})" if name in self.artifacts else name
                        for name in dict.fromkeys(written_arts)
                    ]
                    cp_parts.append("中断前已写入制品：" + "、".join(art_labels))
                active_owned = [
                    f"{t.id}「{t.title}」[{t.status}]"
                    for t in self.tasks.values()
                    if t.owner_id == member_id and t.status != "completed"
                ]
                if active_owned:
                    cp_parts.append("当前未完任务：" + "、".join(active_owned[:6]))
                cp_parts.append(
                    "[系统断点保存] 本轮因暂停或预算触顶中断；恢复后请直接承接以上进度继续推进，不要重复已完成的工作。"
                )
                member.history.append({"role": "user", "content": delta_prompt})
                member.history.append({"role": "assistant", "content": "\n\n".join(cp_parts)})
                member.claimed_messages = []
                member.last_board_seq_seen = self._board_seq
                if is_terminal_phase:
                    member.resume_pending = False
                else:
                    member.resume_pending = True
                    # If room/member already resumed before cleanup finished (fast resume race),
                    # consume resume_pending immediately so the member schedules right after exit!
                    self._consume_resume_pending(member_id)
            elif member.claimed_messages:
                if is_terminal_phase:
                    member.claimed_messages = []
                    member.resume_pending = False
                else:
                    self.mail.requeue_front(member_id, member.claimed_messages)
                    member.claimed_messages = []
                    self._coalesce_ready_at[member_id] = 0.0

            if member.paused_by_user or self.phase == "paused":
                member.status = "paused"
            elif is_terminal_phase:
                member.status = "idle"
            else:
                member.status = "queued" if self.mail.has_urgent(member_id) else "idle"
            cancel_dur_ms = int(round((time.monotonic() - started) * 1000))
            self._record_trace(
                member_id,
                {
                    "kind": "wake_end",
                    "wake": wake_no,
                    "ts": time.time(),
                    "duration_ms": cancel_dur_ms,
                    "status": member.status,
                    "interrupted": True,
                    "text": partial_text[:4000],
                    "thinking": partial_thinking,
                },
            )
            self._emit(
                "member.slept",
                actor_id=member_id,
                data={
                    "duration_ms": cancel_dur_ms,
                    "status": member.status,
                    "wake": wake_no,
                    "interrupted": True,
                },
            )
            self._persist_state()
            raise
        except Exception as exc:  # noqa: BLE001
            raised_exc = exc
            logger.exception("[collab_runtime] runner error run=%s member=%s", self.spec.run_id, member_id)
        finally:
            self._active_tasks.pop(member_id, None)
            self._member_cancel.pop(member_id, None)
            self._member_active_tool[member_id] = None
            self._wakeup_event.set()

        duration_ms = int(round((time.monotonic() - started) * 1000))
        finished_active = self._member_active_wake.pop(member_id, None)
        made_tool_progress = self._wake_progress_flag.pop(member_id, False)
        had_action_note = self._wake_action_recorded.pop(member_id, False)
        self._wake_yield_reason.pop(member_id, None)
        self._wake_sent_to.pop(member_id, None)
        self._wake_written_artifacts.pop(member_id, None)
        reported_task_ids = self._wake_reported_tasks.pop(member_id, [])

        # Record usage & check budget thresholds (only if runner didn't already live-sync via on_usage)
        if result is not None:
            if result.model:
                member.spec.model = result.model
            if not result.usage_already_recorded:
                member.usage.add(
                    input_tokens=result.input_tokens,
                    cached_input_tokens=result.cached_input_tokens,
                    output_tokens=result.output_tokens,
                )
                budget_signal = self.budget.record_usage(
                    input_tokens=result.input_tokens,
                    cached_input_tokens=result.cached_input_tokens,
                    output_tokens=result.output_tokens,
                )
                if budget_signal == "warn":
                    self._emit(
                        "budget.warning",
                        data={
                            "detail": self.budget.tail_hint(True) or "预算已达 80%",
                            "usage": self.budget.total.to_dict(),
                        },
                    )

        # Handle errors via 3-tier classification
        if raised_exc is not None or (result is not None and result.error):
            err_msg = str(raised_exc) if raised_exc is not None else str(result.error)
            err_kind: ErrorKind = (
                result.error_kind
                if (result and result.error_kind)
                else self._classify_error(err_msg)
            )
            self._handle_member_failure(member, drained, err_msg, err_kind)
            self._record_trace(
                member_id,
                {
                    "kind": "wake_end",
                    "wake": wake_no,
                    "ts": time.time(),
                    "duration_ms": duration_ms,
                    "status": member.status,
                    "error": err_msg[:400],
                },
            )
            self._emit("member.slept", actor_id=member_id, data={"duration_ms": duration_ms, "error": err_msg, "wake": wake_no})
            self._persist_state()
            self._wakeup_event.set()
            return

        # Commit Append-Only history & clear claimed_messages
        assert result is not None
        if result.updated_history is not None:
            member.history = list(result.updated_history)
        else:
            member.history.append({"role": "user", "content": delta_prompt})
            if result.text:
                member.history.append({"role": "assistant", "content": result.text})

        member.claimed_messages = []
        member.last_board_seq_seen = self._board_seq
        member.retry_attempts = 0
        member.last_error = None
        if result.text and result.text.strip():
            trimmed = result.text.strip()
            member.last_reply = trimmed[:2000]
            if not had_action_note:
                meaningful = [
                    ln.strip().lstrip("#*- ").strip()
                    for ln in trimmed.splitlines()
                    if ln.strip() and not ln.strip().startswith("http") and not ln.strip().startswith("- [")
                ]
                pick = meaningful[-1] if meaningful else trimmed.splitlines()[0]
                member.note = pick[:120]
                self._member_last_action[member_id] = member.note

        progressed = made_tool_progress if result.made_progress is None else (made_tool_progress or result.made_progress)
        if progressed:
            member.stagnant_wakes = 0
            self._deadlock_wakeups = 0
        else:
            member.stagnant_wakes += 1

        # Determine post-wake status
        self.mail.drop_transient_only(member_id)
        if member.paused_by_user:
            member.status = "paused"
        elif self.phase == "waiting_user" and self.pending_decision and self.pending_decision.asked_by == member_id:
            member.status = "waiting_user"
        elif member.wait is not None and member.wait.pending:
            member.status = "waiting_peer"
        elif self.mail.has_urgent(member_id):
            member.status = "queued"
        else:
            member.status = "idle"

        # If member finished cleanly into idle, settle any peers waiting on it!
        if member.status == "idle":
            self._settle_waiters_for(member_id, summary=member.last_reply or member.note)
            # 外部原生智能体取消了盲目自动结单：仅对本轮明确关联并汇报的未结单任务，
            # 只唤醒主理人（only_lead=True）前来核验验收或打回，绝不碰无关任务，也绝不误唤醒等待任务完成的下游成员。
            if member.spec.runtime_type == "acp" and progressed and reported_task_ids:
                for tid in reported_task_ids:
                    task_item = self.tasks.get(tid)
                    if task_item is not None and task_item.owner_id == member_id and task_item.status != "completed":
                        self._settle_waiters_for(
                            f"task:{task_item.id}",
                            summary=(
                                f"外部成员 {member.spec.name} 已提交本轮回报（任务 {task_item.id} 尚未自动结单），"
                                "请独立核验回复与制品是否真正完成，再决定验收结单或要求重试。"
                            ),
                            only_lead=True,
                        )

        # Guard against per-member stagnant spinning
        if (
            member.stagnant_wakes >= self.spec.limits.max_consecutive_stagnant_wakes
            and self.phase == "running"
        ):
            member.status = "idle"
            self._emit(
                "runtime.stalled",
                actor_id=member_id,
                data={"detail": f"{member.spec.name} 连续 {member.stagnant_wakes} 次唤醒未产生协作进展，已转为待命。"},
            )

        self._record_trace(
            member_id,
            {
                "kind": "wake_end",
                "wake": wake_no,
                "ts": time.time(),
                "duration_ms": duration_ms,
                "status": member.status,
                "text": (result.text or "").strip()[:4000],
                "thinking": "".join(finished_active["thinking_parts"])[:2000] if finished_active else "",
                "usage": {
                    "input_tokens": result.input_tokens,
                    "cached_input_tokens": result.cached_input_tokens,
                    "output_tokens": result.output_tokens,
                },
            },
        )

        self._emit(
            "member.slept",
            actor_id=member_id,
            data={"duration_ms": duration_ms, "status": member.status, "wake": wake_no},
        )
        self._persist_state()
        self._wakeup_event.set()

    def _build_delta_prompt(self, member: MemberState, messages: List[CollabMessage]) -> str:
        """Build ONLY the incremental delta for this wake (preserves static prefix cache!)."""
        names = self._member_names_map()
        blocks: List[str] = []
        for msg in messages:
            if msg.from_id == USER_ENDPOINT:
                sender_label = "老板"
            elif msg.from_id == SYSTEM_ENDPOINT:
                sender_label = "系统"
            else:
                sender_label = f"{names.get(msg.from_id, msg.from_id)}({msg.from_id})"
            ref_tail = (
                f"\n[附带制品引用: {', '.join(msg.artifact_refs)} — 可用 collab_board(action='read_artifact') 按需查看]"
                if msg.artifact_refs
                else ""
            )
            blocks.append(f"[来自 {sender_label}]\n{msg.content}{ref_tail}")

        board_delta = self.plugin.format_board_delta(
            tasks=self.tasks,
            artifacts=self.artifacts,
            member_names=names,
            member=member,
            board_seq=self._board_seq,
        )
        if board_delta:
            blocks.append(board_delta)

        budget_hint = self.budget.tail_hint(member.spec.is_lead)
        if budget_hint:
            blocks.append(budget_hint)

        return "\n\n".join(blocks)

    @staticmethod
    def _classify_error(err: str) -> ErrorKind:
        low = err.lower()
        if any(k in low for k in ("401", "403", "invalid api key", "quota", "insufficient", "authentication")):
            return "global_config"
        if any(k in low for k in ("429", "rate limit", "timeout", "timed out", "connection", "502", "503", "504", "ssl")):
            return "transient_infra"
        return "task_blocked"

    def _handle_member_failure(
        self,
        member: MemberState,
        drained: List[CollabMessage],
        err_msg: str,
        err_kind: ErrorKind,
    ) -> None:
        mid = member.spec.agent_id
        if err_kind == "global_config":
            # System-level circuit breaker: put messages back, pause room, notify boss once
            self.mail.requeue_front(mid, drained)
            member.claimed_messages = []
            member.status = "paused"
            member.last_error = err_msg[:300]
            self._pause_internal(f"模型认证或额度异常（{member.spec.name}）：{err_msg[:160]}")
            self._emit("member.failed", actor_id=mid, data={"error": err_msg[:300], "kind": err_kind})
            return

        if err_kind == "transient_infra" and member.retry_attempts < _MAX_TRANSIENT_RETRIES:
            member.retry_attempts += 1
            self.mail.requeue_front(mid, drained)
            member.claimed_messages = []
            member.status = "queued"
            member.last_error = f"临时重试({member.retry_attempts}/{_MAX_TRANSIENT_RETRIES}): {err_msg[:180]}"
            self._coalesce_ready_at[mid] = time.monotonic() + (1.0 * member.retry_attempts)
            return

        # task_blocked or retries exhausted: mark failed, notify lead once (never storm peers)
        member.claimed_messages = []
        member.status = "failed"
        member.last_error = err_msg[:300]
        self._emit("member.failed", actor_id=mid, data={"error": err_msg[:300], "kind": err_kind})

        if mid == self.spec.lead_id:
            self._pause_internal(f"主理人 {member.spec.name} 执行失败：{err_msg[:160]}")
            return

        # Wake lead with concise failure report & unblock lead if it was waiting on this member
        lead = self.members.get(self.spec.lead_id)
        if lead is not None:
            if lead.wait and mid in lead.wait.pending:
                self._settle_waiters_for(mid, summary=f"[失败] {err_msg[:200]}", only_lead=True)
            self._enqueue_internal(
                CollabMessage(
                    id=new_id("msg"),
                    from_id=SYSTEM_ENDPOINT,
                    to_id=self.spec.lead_id,
                    content=f"成员 {member.spec.name}({mid}) 执行失败：{err_msg[:240]}。请重新安排或调整方案。",
                    urgent=True,
                    kind="system",
                ),
                immediate=True,
            )

    def _handle_room_quiescent(self) -> bool:
        """Called when 0 tasks are active and 0 urgent messages are pending."""
        if self.phase != "running":
            return False

        # First check if any waiter is waiting on already-idle peers or already-completed tasks
        reconciled = self._reconcile_already_settled_waiters()
        if reconciled:
            return True

        # Room has stalled without calling collab_finish: nudge lead up to max_deadlock_wakeups
        lead = self.members.get(self.spec.lead_id)
        if (
            lead is not None
            and not lead.paused_by_user
            and lead.status != "failed"
            and self._deadlock_wakeups < self.spec.limits.max_deadlock_wakeups
        ):
            self._deadlock_wakeups += 1
            open_tasks = [t for t in self.tasks.values() if t.status != "completed"]
            names = self._member_names_map()
            status_bits = [
                f"{names[mid]}={m.status}" for mid, m in self.members.items()
            ]
            detail = (
                f"当前全员已静默但尚未交付（{', '.join(status_bits)}；"
                f"未完成任务 {len(open_tasks)} 项）。"
                "请检查进展：若可收口请调用 collab_finish；若需推进请分派任务；若需老板决定请调用 collab_ask_user。"
            )
            lead.wait = None
            lead.status = "queued"
            self._enqueue_internal(
                CollabMessage(
                    id=new_id("msg"),
                    from_id=SYSTEM_ENDPOINT,
                    to_id=lead.spec.agent_id,
                    content=detail,
                    urgent=True,
                    kind="system",
                ),
                immediate=True,
            )
            self._emit("runtime.stalled", actor_id=lead.spec.agent_id, data={"detail": detail, "recovery": True})
            self._persist_state()
            return True

        # Recovery exhausted: cleanly pause & surface to Boss instead of hanging
        reason = "全员已空闲或相互等待，协作暂停等待你的指示。"
        self._pause_internal(reason)
        self._emit("runtime.stalled", data={"detail": reason, "recovery": False})
        self._persist_state()
        return True

    def _enqueue_internal(self, msg: CollabMessage, *, immediate: bool = False) -> None:
        self.mail.enqueue(msg)
        recipient = self.members.get(msg.to_id)
        if recipient is None:
            return
        if msg.urgent and not recipient.paused_by_user and recipient.status not in ("running", "waiting_peer", "waiting_user", "failed"):
            recipient.status = "queued"
            if immediate or self.spec.limits.coalesce_ms <= 0:
                self._coalesce_ready_at[msg.to_id] = 0.0
            else:
                # Set debounce deadline ONLY on first urgent message in a burst
                if msg.to_id not in self._coalesce_ready_at:
                    self._coalesce_ready_at[msg.to_id] = (
                        time.monotonic() + self.spec.limits.coalesce_ms / 1000.0
                    )
        self._wakeup_event.set()

    # ─── Tool Operations (invoked by the 5 atomic collab tools) ───

    def op_send(
        self,
        actor_id: str,
        *,
        to: Any,
        content: str,
        urgent: Optional[bool] = None,
        artifact_refs: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        if actor_id not in self.members:
            raise MailboxError(f"Unknown sender: {actor_id}")
        text = str(content or "").strip()
        if not text:
            raise ValueError("content must not be empty")

        # Normalize targets (`"all"` or list or single member id/name)
        is_broadcast = False
        if isinstance(to, str) and to.strip().lower() in ("all", "everyone", "全体"):
            is_broadcast = True
            targets = [mid for mid in self.members if mid != actor_id]
        elif isinstance(to, list):
            targets = list(dict.fromkeys(self.resolve_member_id(x) for x in to if str(x).strip()))
            targets = [t for t in targets if t != actor_id]
        else:
            t_id = self.resolve_member_id(str(to))
            if t_id == actor_id:
                raise ValueError("Cannot send a message to yourself")
            targets = [t_id]

        if not targets:
            raise ValueError("No valid recipients resolved")

        # Anti-storm rule: broadcast defaults urgent=False unless sender is lead
        if urgent is None:
            effective_urgent = (not is_broadcast) or self.members[actor_id].spec.is_lead
        else:
            effective_urgent = bool(urgent)

        clean_refs = [str(r).strip() for r in (artifact_refs or []) if str(r).strip()]
        delivered_ids: List[str] = []
        for tid in targets:
            msg = CollabMessage(
                id=new_id("msg"),
                from_id=actor_id,
                to_id=tid,
                content=text,
                urgent=effective_urgent,
                kind="handoff" if clean_refs else "peer",
                artifact_refs=clean_refs,
            )
            self._enqueue_internal(msg, immediate=False)
            delivered_ids.append(tid)
            # If recipient was waiting on sender, settle wait without duplicating message body
            recipient = self.members[tid]
            if recipient.wait and actor_id in recipient.wait.pending:
                self._settle_waiters_for(actor_id, summary="", only_target_waiter=tid)

        self._wake_progress_flag[actor_id] = True
        self._wake_sent_to.setdefault(actor_id, set()).update(delivered_ids)
        names = self._member_names_map()
        to_str = "、".join(names[t] for t in delivered_ids)
        ref_suffix = f"（附 {', '.join(clean_refs)}）" if clean_refs else ""
        self._record_member_action(actor_id, f"已同步给 {to_str}{ref_suffix}")
        self._emit(
            "message.sent",
            actor_id=actor_id,
            data={
                "to": delivered_ids,
                "urgent": effective_urgent,
                "preview": text[:240],
                "artifact_refs": clean_refs,
            },
        )
        self._persist_state()
        return {
            "ok": True,
            "delivered_to": [f"{names[t]}({t})" for t in delivered_ids],
            "urgent": effective_urgent,
        }

    def _find_missing_artifacts(self, refs: Sequence[str]) -> List[str]:
        """Return artifact names that are not registered in this run or not readable on disk."""
        missing: List[str] = []
        for raw in refs:
            name = str(raw or "").strip()
            if not name:
                continue
            if name not in self.artifacts:
                missing.append(name)
                continue
            if self.store is not None:
                try:
                    path = self.store.resolve_artifact_path(name)
                    if not path.is_file():
                        missing.append(name)
                        continue
                    with open(path, "rb") as fh:
                        fh.read(1)
                except (ArtifactError, OSError):
                    missing.append(name)
        return missing

    def op_board(
        self,
        actor_id: str,
        *,
        action: str,
        task_id: Optional[str] = None,
        title: Optional[str] = None,
        description: Optional[str] = None,
        owner_id: Optional[str] = None,
        depends_on: Optional[List[str]] = None,
        required: bool = True,
        note: Optional[str] = None,
        artifact_name: Optional[str] = None,
        artifact_content: Optional[str] = None,
        artifact_summary: Optional[str] = None,
        expected_version: Optional[int] = None,
        artifact_refs: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        act = str(action or "").strip().lower()
        now = time.time()

        if act == "list":
            return {
                "ok": True,
                "tasks": [t.to_dict() for t in self.tasks.values()],
                "artifacts": [a.to_dict() for a in self.artifacts.values()],
            }

        if act == "create_task":
            clean_title = str(title or "").strip()
            if not clean_title:
                raise ValueError("create_task requires `title`")
            resolved_owner = self.resolve_member_id(owner_id) if owner_id else None
            tid = f"T{len(self.tasks) + 1:02d}"
            clean_deps: List[str] = []
            for raw_dep in depends_on or []:
                d = str(raw_dep).strip()
                if d.startswith("task:"):
                    d = d[len("task:") :].strip()
                if d and d not in clean_deps:
                    clean_deps.append(d)
            invalid_deps = [d for d in clean_deps if d == tid or d not in self.tasks]
            if invalid_deps:
                avail_tasks = "、".join(self.tasks.keys()) or "无"
                raise ValueError(
                    f"任务 {tid} 声明的前置依赖不存在或无效：{', '.join(invalid_deps)}。"
                    f"当前已有任务：{avail_tasks}。请先创建上游任务再引用。"
                )
            item = TaskItem(
                id=tid,
                title=clean_title,
                description=str(description or "").strip(),
                status="in_progress" if resolved_owner == actor_id else "open",
                owner_id=resolved_owner,
                created_by=actor_id,
                depends_on=clean_deps,
                required=bool(required),
                note=str(note or "").strip(),
                created_at=now,
                updated_at=now,
            )
            self.tasks[tid] = item
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            self._record_member_action(actor_id, f"新建任务 {tid}「{item.title}」")
            self._emit(
                "task.created",
                actor_id=actor_id,
                data={
                    "task_id": tid,
                    "title": item.title,
                    "owner_id": item.owner_id,
                    "depends_on": list(item.depends_on),
                    "required": item.required,
                },
            )
            self._persist_state()
            return {"ok": True, "task": item.to_dict()}

        if act == "claim_task":
            actor = self.members.get(actor_id)
            if actor is None:
                raise MailboxError(f"Unknown member: {actor_id}")
            tid = str(task_id or "").strip()
            item = self.tasks.get(tid)
            if not item:
                raise ValueError(f"Task not found: {tid!r}")
            if item.status == "completed":
                raise ValueError(f"Task {tid} is already completed")

            prev_owner = item.owner_id
            if prev_owner and prev_owner != actor_id and not actor.spec.is_lead:
                owner_name = self.members[prev_owner].spec.name if prev_owner in self.members else prev_owner
                raise PermissionErrorCollab(
                    f"任务 {tid}({item.title}) 当前由 {owner_name}({prev_owner}) 负责，不能直接改领。"
                    "如需协助或申请交接，请用 collab_send 联系负责人或主理人。"
                )

            takeover_by_lead = bool(prev_owner and prev_owner != actor_id and actor.spec.is_lead)
            takeover_reason = str(note or description or "").strip()
            item.owner_id = actor_id
            item.status = "in_progress"
            if note:
                item.note = str(note).strip()
            elif takeover_by_lead and takeover_reason:
                item.note = takeover_reason
            item.updated_at = now
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            action_label = f"接管 {tid}「{item.title}」" if takeover_by_lead else f"正在处理 {tid}「{item.title}」"
            self._record_member_action(actor_id, action_label)
            self._emit(
                "task.claimed",
                actor_id=actor_id,
                data={
                    "task_id": tid,
                    "title": item.title,
                    "note": item.note,
                    "previous_owner_id": prev_owner,
                    "new_owner_id": actor_id,
                    "takeover_by_lead": takeover_by_lead,
                    "reason": takeover_reason if takeover_by_lead else "",
                },
            )
            self._persist_state()
            return {"ok": True, "task": item.to_dict()}

        if act == "complete_task":
            actor = self.members.get(actor_id)
            if actor is None:
                raise MailboxError(f"Unknown member: {actor_id}")
            tid = str(task_id or "").strip()
            item = self.tasks.get(tid)
            if not item:
                raise ValueError(f"Task not found: {tid!r}")

            # 1) Ownership check: only task owner, unclaimed task, or Lead (audited takeover) may complete
            original_owner = item.owner_id
            if original_owner and original_owner != actor_id and not actor.spec.is_lead:
                owner_name = self.members[original_owner].spec.name if original_owner in self.members else original_owner
                raise PermissionErrorCollab(
                    f"任务 {tid}({item.title}) 负责人为 {owner_name}({original_owner})，仅负责人或主理人可结单。"
                    "如需补充依据或建议，请用 collab_send 发给负责人。"
                )

            # 2) Explicit dependency check: reject unknown/self deps AND unfinished upstream tasks
            invalid_deps = [
                dep for dep in item.depends_on if dep == tid or dep not in self.tasks
            ]
            if invalid_deps:
                raise ValueError(
                    f"任务 {tid}({item.title}) 声明的前置依赖不存在或无效：{', '.join(invalid_deps)}，无法结单。"
                )
            unmet_deps = [
                dep
                for dep in item.depends_on
                if self.tasks[dep].status != "completed"
            ]
            if unmet_deps:
                dep_summary = "、".join(
                    f"{dep}({self.tasks[dep].title}:{self.tasks[dep].status})"
                    for dep in unmet_deps
                )
                raise ValueError(
                    f"任务 {tid}({item.title}) 声明的前置依赖尚未完成：{dep_summary}。"
                    "请先等待上游结单（可调用 collab_wait）后再结单。"
                )

            # 3) Validate declared artifact_refs exist and are readable in this run
            explicit_refs = list(
                dict.fromkeys(str(r).strip() for r in (artifact_refs or []) if str(r).strip())
            )
            if explicit_refs:
                missing_refs = self._find_missing_artifacts(explicit_refs)
                if missing_refs:
                    avail = "、".join(self.artifacts.keys()) or "无"
                    raise ArtifactError(
                        f"结单声明的制品不存在或不可读：{', '.join(missing_refs)}。"
                        f"本轮已有制品：{avail}。请先写入制品或核对文件名后再结单。"
                    )

            # 4) Auto-attach ONLY when unambiguous (strictly 1 unlinked artifact written in this wake)
            auto_attached: List[str] = []
            ambiguous_candidates: List[str] = []
            if not explicit_refs and not item.artifact_refs:
                already_linked = {
                    ref
                    for other_id, other_task in self.tasks.items()
                    if other_id != tid
                    for ref in other_task.artifact_refs
                }
                candidates = list(
                    dict.fromkeys(
                        c
                        for c in self._wake_written_artifacts.get(actor_id, [])
                        if c in self.artifacts and c not in already_linked
                    )
                )
                if len(candidates) == 1:
                    auto_attached = candidates
                elif len(candidates) > 1:
                    ambiguous_candidates = candidates

            refs_to_merge = explicit_refs or auto_attached
            if refs_to_merge:
                item.artifact_refs = list(dict.fromkeys([*item.artifact_refs, *refs_to_merge]))
            for ref in item.artifact_refs:
                if ref in self.artifacts:
                    item.artifact_versions[ref] = self.artifacts[ref].version

            completed_by_lead = bool(actor.spec.is_lead and original_owner and original_owner != actor_id)
            item.status = "completed"
            if not item.owner_id:
                item.owner_id = actor_id
            item.completed_by = actor_id
            if note:
                item.note = str(note).strip()
            item.updated_at = now
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            art_tag = f" · {', '.join(item.artifact_refs)}" if item.artifact_refs else ""
            action_verb = "代结单" if completed_by_lead else "已完成"
            self._record_member_action(actor_id, f"{action_verb} {tid}「{item.title}」{art_tag}")
            self._emit(
                "task.completed",
                actor_id=actor_id,
                data={
                    "task_id": tid,
                    "title": item.title,
                    "note": item.note,
                    "artifact_refs": list(item.artifact_refs),
                    "artifact_versions": dict(item.artifact_versions),
                    "auto_attached_artifacts": list(auto_attached),
                    "completed_by_lead": completed_by_lead,
                    "original_owner_id": original_owner,
                },
            )
            # Wake anyone waiting on `task:<tid>`!
            self._settle_waiters_for(
                f"task:{tid}",
                summary=f"任务 {tid}({item.title}) 已由 {self.members[actor_id].spec.name} 完成：{item.note}",
            )
            self._persist_state()
            resp: Dict[str, Any] = {"ok": True, "task": item.to_dict()}
            if auto_attached:
                resp["auto_attached_artifacts"] = list(auto_attached)
            elif ambiguous_candidates:
                resp["hint"] = (
                    f"本轮写入了多个未关联制品（{'、'.join(ambiguous_candidates)}），"
                    "为避免错挂未自动绑定；如需挂接请显式传入 artifact_refs。"
                )
            return resp

        if act == "reopen_task":
            actor = self.members.get(actor_id)
            if actor is None:
                raise MailboxError(f"Unknown member: {actor_id}")
            tid = str(task_id or "").strip()
            item = self.tasks.get(tid)
            if not item:
                raise ValueError(f"Task not found: {tid!r}")
            if item.owner_id and item.owner_id != actor_id and not actor.spec.is_lead:
                owner_name = self.members[item.owner_id].spec.name if item.owner_id in self.members else item.owner_id
                raise PermissionErrorCollab(
                    f"任务 {tid}({item.title}) 负责人为 {owner_name}({item.owner_id})，仅负责人或主理人可直接退回重做。"
                    "如需提出复核意见，请用 collab_send 发给负责人或主理人。"
                )
            item.status = "open"
            item.completed_by = None
            reason = str(note or description or "需要补充修订").strip()
            item.note = reason
            item.updated_at = now
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            self._emit(
                "task.reopened",
                actor_id=actor_id,
                data={"task_id": tid, "title": item.title, "reason": reason},
            )
            if item.owner_id and item.owner_id != actor_id:
                self._enqueue_internal(
                    CollabMessage(
                        id=new_id("msg"),
                        from_id=actor_id,
                        to_id=item.owner_id,
                        content=f"任务 {tid}({item.title}) 已退回修改：{reason}",
                        urgent=True,
                        kind="peer",
                    )
                )
            self._persist_state()
            return {"ok": True, "task": item.to_dict()}

        if act == "write_artifact":
            if self.store is None:
                raise ArtifactError("Artifact storage is not configured for this run")
            if not artifact_name or artifact_content is None:
                raise ValueError("write_artifact requires `artifact_name` and `artifact_content`")
            existing = self.artifacts.get(artifact_name.strip())
            meta = self.store.write_artifact(
                artifact_name,
                str(artifact_content),
                author_id=actor_id,
                summary=str(artifact_summary or ""),
                existing=existing,
                expected_version=expected_version,
                allow_overwrite_by_non_owner=self.members[actor_id].spec.is_lead,
            )
            self.artifacts[meta.name] = meta
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            self._wake_written_artifacts.setdefault(actor_id, []).append(meta.name)
            if actor_id in self.members:
                self.members[actor_id].read_artifact_versions[meta.name] = meta.version
            self._record_member_action(actor_id, f"已写入制品 {meta.name} v{meta.version}")
            self._emit(
                "artifact.written",
                actor_id=actor_id,
                data=meta.to_dict(),
            )
            self._persist_state()
            return {"ok": True, "artifact": meta.to_dict()}

        if act == "read_artifact":
            if self.store is None:
                raise ArtifactError("Artifact storage is not configured for this run")
            if not artifact_name:
                raise ValueError("read_artifact requires `artifact_name`")
            clean_name = artifact_name.strip()
            text, _ = self.store.read_artifact(clean_name)
            meta = self.artifacts.get(clean_name)
            ver = meta.version if meta else 1
            if actor_id in self.members and meta is not None:
                self.members[actor_id].read_artifact_versions[meta.name] = ver
            return {
                "ok": True,
                "name": clean_name,
                "version": ver,
                "content": text,
            }

        raise ValueError(
            f"Unsupported collab_board action {action!r}. "
            "Use create_task/claim_task/complete_task/reopen_task/write_artifact/read_artifact/list."
        )

    def op_wait(
        self,
        actor_id: str,
        *,
        targets: Sequence[str],
        mode: WaitMode = "all",
        reason: str = "",
    ) -> Dict[str, Any]:
        if actor_id not in self.members:
            raise MailboxError(f"Unknown member: {actor_id}")
        raw_targets = [str(t).strip() for t in (targets or []) if str(t).strip()]
        if not raw_targets:
            raise ValueError("collab_wait requires non-empty `targets`")

        canonical: List[str] = []
        for t in raw_targets:
            if t.startswith("task:"):
                tid = t[len("task:") :].strip()
                if tid not in self.tasks:
                    raise ValueError(f"Unknown task target: {t!r}")
                canonical.append(f"task:{tid}")
            elif t in self.tasks:
                canonical.append(f"task:{t}")
            else:
                mid = self.resolve_member_id(t)
                if mid == actor_id:
                    raise ValueError("A member cannot wait on itself")
                canonical.append(mid)
        canonical = list(dict.fromkeys(canonical))
        wait_mode: WaitMode = "any" if mode == "any" else "all"

        # Separate already-settled targets from genuinely pending ones
        pending: List[str] = []
        already_settled: List[Dict[str, str]] = []
        for tgt in canonical:
            if tgt.startswith("task:"):
                tid = tgt[len("task:") :]
                task_item = self.tasks[tid]
                if task_item.status == "completed":
                    already_settled.append({"target": tgt, "summary": task_item.note or "已完成"})
                else:
                    pending.append(tgt)
            else:
                peer = self.members[tgt]
                is_active = (
                    tgt in self._active_tasks
                    or peer.status in ("running", "queued", "waiting_peer", "waiting_user")
                    or self.mail.has_urgent(tgt)
                )
                if is_active:
                    pending.append(tgt)
                else:
                    already_settled.append(
                        {"target": tgt, "summary": (peer.last_reply or peer.note or "已待命")[:400]}
                    )

        if not pending or (wait_mode == "any" and already_settled):
            return {
                "ok": True,
                "waiting": False,
                "pending": pending,
                "settled": already_settled,
            }

        # Exact DAG cycle check BEFORE entering waiting state!
        existing_waits: Dict[str, Tuple[List[str], WaitMode]] = {
            mid: (list(m.wait.pending), m.wait.mode)
            for mid, m in self.members.items()
            if m.wait and m.wait.pending and mid != actor_id
        }
        task_owners = {
            tid: t.owner_id for tid, t in self.tasks.items() if t.owner_id
        }
        graph = build_effective_wait_graph(
            existing_waits, actor_id, pending, wait_mode, task_owners
        )
        assert_resolvable(graph)  # raises WaitCycleError if circular!

        member = self.members[actor_id]
        member.wait = WaitState(
            targets=canonical,
            pending=pending,
            mode=wait_mode,
            reason=str(reason or "").strip(),
        )
        self._wake_yield_reason[actor_id] = "waiting_peer"
        self._wake_progress_flag[actor_id] = True
        names_w = self._member_names_map()
        wait_labels = "、".join(names_w.get(p, p) for p in pending)
        self._record_member_action(actor_id, f"等待 {wait_labels}")
        self._emit(
            "member.waiting",
            actor_id=actor_id,
            data={"targets": canonical, "pending": pending, "mode": wait_mode, "reason": member.wait.reason},
        )
        self._persist_state()
        return {
            "ok": True,
            "waiting": True,
            "pending": pending,
            "settled": already_settled,
            "note": "已进入零消耗等待状态，依赖完成后系统将自动唤醒你。",
        }

    def op_ask_user(
        self,
        actor_id: str,
        *,
        question: str,
        options: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        member = self.members.get(actor_id)
        if member is None:
            raise MailboxError(f"Unknown member: {actor_id}")
        if not (member.spec.is_lead or member.spec.can_ask_user):
            lead_name = self.members[self.spec.lead_id].spec.name
            raise PermissionErrorCollab(
                f"仅主理人 {lead_name}({self.spec.lead_id}) 可直接请示老板。"
                "请先用 collab_send 将问题与选项发给主理人汇总。"
            )
        clean_q = str(question or "").strip()
        if not clean_q:
            raise ValueError("question must not be empty")
        clean_opts = [str(o).strip() for o in (options or []) if str(o).strip()][:6]

        decision = PendingDecision(
            id=new_id("dec"),
            asked_by=actor_id,
            question=clean_q,
            options=clean_opts,
        )
        self.pending_decision = decision
        self.phase = "waiting_user"
        self.budget.pause_clock()
        self._wake_yield_reason[actor_id] = "waiting_user"
        self._wake_progress_flag[actor_id] = True
        self._emit(
            "user.decision_requested",
            actor_id=actor_id,
            data=decision.to_dict(),
        )
        self._persist_state()
        return {
            "ok": True,
            "decision_id": decision.id,
            "status": "waiting_user",
            "note": "已向老板发出决策卡片并暂停等待答复。",
        }

    def op_finish(
        self,
        actor_id: str,
        *,
        summary: str,
        deliverable_artifacts: Optional[List[str]] = None,
        force: bool = False,
    ) -> Dict[str, Any]:
        member = self.members.get(actor_id)
        if member is None:
            raise MailboxError(f"Unknown member: {actor_id}")
        if not member.spec.is_lead:
            lead_name = self.members[self.spec.lead_id].spec.name
            raise PermissionErrorCollab(
                f"仅主理人 {lead_name}({self.spec.lead_id}) 可调用 collab_finish 收口交付。"
                "请用 collab_send 向主理人汇报你的阶段成果。"
            )
        clean_summary = str(summary or "").strip()
        if not clean_summary:
            raise ValueError("summary must not be empty")

        clean_deliverables = list(
            dict.fromkeys(str(a).strip() for a in (deliverable_artifacts or []) if str(a).strip())
        )
        if clean_deliverables:
            missing_deliverables = self._find_missing_artifacts(clean_deliverables)
            if missing_deliverables:
                avail = "、".join(self.artifacts.keys()) or "无"
                return {
                    "ok": False,
                    "accepted": False,
                    "reason": (
                        f"声明的交付制品不存在或不可读：{', '.join(missing_deliverables)}。"
                        f"本轮已有制品：{avail}。请核对 deliverable_artifacts 后重试。"
                    ),
                }

        ok, gate_msg = self.plugin.validate_finish(
            tasks=self.tasks,
            artifacts=self.artifacts,
            force=bool(force),
        )
        if not ok:
            return {"ok": False, "accepted": False, "reason": gate_msg}

        unfinished_required = [
            {
                "id": t.id,
                "title": t.title,
                "status": t.status,
                "owner_id": t.owner_id,
            }
            for t in self.tasks.values()
            if t.required and t.status != "completed"
        ]
        is_partial = bool(unfinished_required)
        self.completion_kind = "partial" if is_partial else "full"
        self.incomplete_required_tasks = unfinished_required

        self.final_summary = clean_summary
        self.deliverable_artifacts = clean_deliverables
        self.phase = "completed"
        self.budget.pause_clock()
        self.pause_reason = None
        self.pending_decision = None
        self._wake_yield_reason[actor_id] = "completed"
        self._wake_progress_flag[actor_id] = True
        self._record_member_action(
            actor_id,
            f"已完成部分交付（尚缺 {len(unfinished_required)} 项必选任务）" if is_partial else "已完成最终交付",
        )

        # Cancel any other running wakes cleanly and clear pending resume/wait markers
        for mid, m in self.members.items():
            m.resume_pending = False
            m.wait = None
            if (
                mid != actor_id
                and mid not in self._active_tasks
                and m.status in ("queued", "waiting_peer", "waiting_user")
            ):
                m.status = "idle"
        for mid, ev in self._member_cancel.items():
            if mid != actor_id:
                ev.set()

        deliverable_versions = {
            name: self.artifacts[name].version
            for name in self.deliverable_artifacts
            if name in self.artifacts
        }
        self._emit(
            "run.completed",
            actor_id=actor_id,
            data={
                "summary": clean_summary,
                "deliverable_artifacts": list(self.deliverable_artifacts),
                "deliverable_versions": deliverable_versions,
                "completion_kind": self.completion_kind,
                "forced": bool(force),
                "incomplete_required_tasks": list(self.incomplete_required_tasks),
                "usage": self.budget.total.to_dict(),
            },
        )
        self._cleanup_bridges()
        self._persist_state()
        self._wakeup_event.set()
        if callable(self._on_completed):
            try:
                self._on_completed(self)
            except Exception as exc:  # noqa: BLE001
                logger.debug("[collab_runtime] on_completed hook error: %s", exc)
        return {
            "ok": True,
            "accepted": True,
            "phase": "completed",
            "completion_kind": self.completion_kind,
            "incomplete_required_tasks": list(self.incomplete_required_tasks),
        }

    # ─── Wait Settlement Helpers ───

    def _settle_waiters_for(
        self,
        settled_target: str,
        *,
        summary: str = "",
        only_lead: bool = False,
        only_target_waiter: Optional[str] = None,
    ) -> bool:
        woke_any = False
        names = self._member_names_map()
        label = names.get(settled_target, settled_target)

        for mid, waiter in self.members.items():
            if only_lead and mid != self.spec.lead_id:
                continue
            if only_target_waiter and mid != only_target_waiter:
                continue
            if waiter.wait is None or settled_target not in waiter.wait.pending:
                continue
            waiter.wait.pending.remove(settled_target)
            if summary:
                waiter.wait.settled_summaries.append(f"- {label}: {summary[:500]}")

            if waiter.wait.mode == "any" or not waiter.wait.pending:
                settled_by = [t for t in waiter.wait.targets if t not in waiter.wait.pending]
                details = "\n".join(waiter.wait.settled_summaries) or f"{label} 已就绪。"
                waiter.wait = None
                if not waiter.paused_by_user and waiter.status != "failed":
                    waiter.status = "queued"
                    self._enqueue_internal(
                        CollabMessage(
                            id=new_id("msg"),
                            from_id=SYSTEM_ENDPOINT,
                            to_id=mid,
                            content=f"等待条件已满足，请继续推进：\n{details}",
                            urgent=True,
                            kind="system",
                        ),
                        immediate=True,
                    )
                    self._emit(
                        "member.wait_settled",
                        actor_id=mid,
                        data={"settled_by": settled_by},
                    )
                    woke_any = True
        return woke_any

    def _reconcile_already_settled_waiters(self) -> bool:
        settled_any = False
        for mid, waiter in list(self.members.items()):
            if not waiter.wait or not waiter.wait.pending:
                continue
            for dep in list(waiter.wait.pending):
                if dep.startswith("task:"):
                    tid = dep[len("task:") :]
                    t = self.tasks.get(tid)
                    if t and t.status == "completed":
                        settled_any |= self._settle_waiters_for(dep, summary=t.note or "已完成", only_target_waiter=mid)
                elif dep in self.members:
                    peer = self.members[dep]
                    if (
                        dep not in self._active_tasks
                        and peer.status == "idle"
                        and not self.mail.has_urgent(dep)
                    ):
                        settled_any |= self._settle_waiters_for(
                            dep,
                            summary=peer.last_reply or peer.note or "已空闲",
                            only_target_waiter=mid,
                        )
        return settled_any

    # ─── Boss Interactive Controls ───

    def _consume_resume_pending(self, member_id: str) -> bool:
        """Deliver one deduplicated resume trigger iff member has an unfinished checkpoint and may run."""
        member = self.members.get(member_id)
        if member is None or not member.resume_pending:
            return False
        if self.phase != "running" or member.paused_by_user or member.status == "failed":
            return False
        member.resume_pending = False
        if not self.mail.has_urgent(member_id):
            self.mail.enqueue(
                CollabMessage(
                    id=new_id("msg"),
                    from_id=SYSTEM_ENDPOINT,
                    to_id=member_id,
                    content="协作已恢复。请承接上一轮中断前已保存的进度继续推进，勿重复已完成的操作。",
                    urgent=True,
                    kind="system",
                    transient=True,
                )
            )
        self._coalesce_ready_at[member_id] = 0.0
        if member_id not in self._active_tasks:
            member.status = "queued"
        return True

    def _pause_internal(self, reason: str) -> None:
        self.phase = "paused"
        self.pause_reason = reason
        self.budget.pause_clock()
        for ev in self._member_cancel.values():
            ev.set()
        for mid, m in self.members.items():
            if m.status == "running":
                m.status = "paused"
            self._member_active_tool[mid] = None
        # 暂停态同步吊销临时桥接令牌；恢复后由下一次唤醒无缝重签发至同一路径
        self._cleanup_bridges()

    def _lift_exhausted_limits(
        self,
        *,
        add_budget_tokens: Optional[int] = None,
        unlimited_budget: bool = False,
    ) -> None:
        """Ensure an explicit user resume/interjection never immediately re-pauses on stale limits."""
        now = time.time()
        elapsed = self.budget.elapsed_seconds(now)
        if unlimited_budget:
            self.budget.limits.max_budget_tokens = 0
            self.budget.limits.max_wall_seconds = 0
            self.budget.limits.max_wakes = 0
            self.budget.exhausted_reason = None
            self.budget.warn_emitted = False
            return

        if add_budget_tokens is not None and add_budget_tokens > 0:
            base = max(self.budget.total.budget_tokens, self.budget.limits.max_budget_tokens)
            self.budget.limits.max_budget_tokens = base + int(add_budget_tokens)
            self.budget.warn_emitted = False
        elif (
            self.budget.limits.max_budget_tokens > 0
            and self.budget.total.budget_tokens >= self.budget.limits.max_budget_tokens
        ):
            self.budget.limits.max_budget_tokens = self.budget.total.budget_tokens + 500_000
            self.budget.warn_emitted = False

        if self.budget.limits.max_wakes > 0 and self.budget.total.wakes >= self.budget.limits.max_wakes:
            self.budget.limits.max_wakes = self.budget.total.wakes + 30
            self.budget.warn_emitted = False

        if self.budget.limits.max_wall_seconds > 0 and elapsed >= self.budget.limits.max_wall_seconds:
            self.budget.limits.max_wall_seconds = int(elapsed) + 1800

        self.budget.exhausted_reason = None

    def pause(self, reason: str = "老板手动暂停") -> None:
        if self.phase in ("completed", "failed", "cancelled"):
            return
        self._pause_internal(reason)
        self._emit("run.paused", actor_id=USER_ENDPOINT, data={"reason": reason})
        self._persist_state()
        self._wakeup_event.set()

    def resume(
        self,
        *,
        add_budget_tokens: Optional[int] = None,
        unlimited_budget: bool = False,
    ) -> None:
        if self.phase not in ("paused", "failed"):
            return
        self.phase = "running"
        self.pause_reason = None
        self._deadlock_wakeups = 0
        self._lift_exhausted_limits(
            add_budget_tokens=add_budget_tokens,
            unlimited_budget=unlimited_budget,
        )
        self.budget.resume_clock()
        for mid, m in self.members.items():
            if m.claimed_messages and mid not in self._active_tasks:
                self.mail.requeue_front(mid, m.claimed_messages)
                m.claimed_messages = []
            if not m.paused_by_user and mid not in self._active_tasks:
                self._consume_resume_pending(mid)
                if m.status in ("paused", "running", "idle"):
                    m.status = "queued" if self.mail.has_urgent(mid) else "idle"
        self._emit("run.resumed", actor_id=USER_ENDPOINT)
        self._persist_state()
        self._wakeup_event.set()
        self.ensure_background_loop()

    def stop(self, reason: str = "老板终止协作") -> None:
        if self.phase in ("completed", "cancelled"):
            return
        self.phase = "cancelled"
        self.pause_reason = reason
        self.budget.pause_clock()
        for mid, m in self.members.items():
            m.resume_pending = False
            m.wait = None
            if (
                mid not in self._active_tasks
                and m.status in ("queued", "waiting_peer", "waiting_user", "paused")
            ):
                m.status = "idle"
        for ev in self._member_cancel.values():
            ev.set()
        self._emit("run.cancelled", actor_id=USER_ENDPOINT, data={"reason": reason})
        self._cleanup_bridges()
        self._persist_state()
        self._wakeup_event.set()

    def pause_member(self, member_id: str) -> MemberState:
        mid = self.resolve_member_id(member_id)
        member = self.members[mid]
        member.paused_by_user = True
        member.status = "paused"
        ev = self._member_cancel.get(mid)
        if ev is not None:
            ev.set()
        self._emit("member.paused", actor_id=mid, data={"paused": True})
        self._persist_state()
        return member

    def resume_member(self, member_id: str) -> MemberState:
        mid = self.resolve_member_id(member_id)
        member = self.members[mid]
        member.paused_by_user = False
        if self.phase == "running":
            if mid not in self._active_tasks:
                self._consume_resume_pending(mid)
                member.status = "queued" if self.mail.has_urgent(mid) else "idle"
        elif self.phase == "paused":
            member.status = "paused"
        else:
            member.status = "idle"
        self._emit("member.paused", actor_id=mid, data={"paused": False})
        self._persist_state()
        self._wakeup_event.set()
        return member

    def inject_user_message(
        self,
        content: str,
        *,
        target_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        text = str(content or "").strip()
        if not text:
            raise ValueError("content must not be empty")

        if target_id and target_id.strip().lower() not in ("all", "everyone"):
            resolved = [self.resolve_member_id(target_id)]
            single_target: Optional[str] = resolved[0]
        else:
            # Broadcast interjection: wake lead urgently, buffer silently to others so 6 models don't stampede!
            resolved = list(self.members.keys())
            single_target = None

        for mid in resolved:
            is_urgent = (single_target is not None) or (mid == self.spec.lead_id)
            m = self.members[mid]
            if is_urgent and m.wait is not None:
                m.wait = None
            self._enqueue_internal(
                CollabMessage(
                    id=new_id("msg"),
                    from_id=USER_ENDPOINT,
                    to_id=mid,
                    content=text,
                    urgent=is_urgent,
                    kind="user",
                ),
                immediate=is_urgent,
            )

        self._emit(
            "user.interjected",
            actor_id=USER_ENDPOINT,
            data={"target_id": single_target, "content": text},
        )
        # Auto-resume if paused/completed/waiting_user so boss can steer or follow up!
        if self.phase in ("paused", "completed", "failed"):
            if self.phase == "completed":
                self.completion_kind = None
                self.incomplete_required_tasks = []
            self.phase = "running"
            self.pause_reason = None
            self._lift_exhausted_limits()
            self.budget.resume_clock()
            self._terminal_closed = False
            self._finished_event.clear()
            for mid, m in self.members.items():
                if not m.paused_by_user and mid not in self._active_tasks:
                    self._consume_resume_pending(mid)
                    if m.status == "paused":
                        m.status = "queued" if self.mail.has_urgent(mid) else "idle"
        self._persist_state()
        self._wakeup_event.set()
        self.ensure_background_loop()
        return {"ok": True, "target_id": single_target, "phase": self.phase}

    def answer_decision(self, answer: str, *, decision_id: Optional[str] = None) -> Dict[str, Any]:
        clean = str(answer or "").strip()
        if not clean:
            raise ValueError("answer must not be empty")
        dec = self.pending_decision
        if dec is None:
            raise ValueError("No pending decision to answer")
        if decision_id and dec.id != decision_id:
            raise ValueError(f"Decision ID mismatch: expected {dec.id}, got {decision_id}")

        dec.answer = clean
        dec.answered_at = time.time()
        asker_id = dec.asked_by
        self.pending_decision = None
        self.phase = "running"
        self.budget.resume_clock()

        asker = self.members.get(asker_id)
        if asker is not None:
            asker.status = "queued"
            self._enqueue_internal(
                CollabMessage(
                    id=new_id("msg"),
                    from_id=USER_ENDPOINT,
                    to_id=asker_id,
                    content=f"老板对你的请示「{dec.question}」回复：\n{clean}\n\n请据此继续推进。",
                    urgent=True,
                    kind="user",
                ),
                immediate=True,
            )

        self._emit(
            "user.decision_answered",
            actor_id=USER_ENDPOINT,
            data={"decision_id": dec.id, "asked_by": asker_id, "answer": clean},
        )
        self._persist_state()
        self._wakeup_event.set()
        self.ensure_background_loop()
        return {"ok": True, "decision_id": dec.id, "phase": self.phase}
