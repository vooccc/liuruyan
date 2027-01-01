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
import re
import time
from collections import deque
from pathlib import Path
from typing import Any, AsyncIterator, Deque, Dict, List, Optional, Sequence, Tuple

from .budget import BudgetTracker
from .mailbox import MailboxError, MailboxHub
from .models import (
    AgentTurnRunner,
    ArtifactMeta,
    BudgetLimits,
    CollabEvent,
    CollabMessage,
    CompletionKind,
    ErrorKind,
    MemberSpec,
    MemberState,
    PendingDecision,
    RoundState,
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
from .store import ArtifactError, CollabRunStore, MAX_ARTIFACT_BYTES
from .wait_graph import WaitCycleError, assert_resolvable, build_effective_wait_graph

logger = logging.getLogger(__name__)

_RING_BUFFER_SIZE = 500
_SUBSCRIBER_QUEUE_SIZE = 1024
_MAX_TRANSIENT_RETRIES = 2
_RECOVERY_GAP_NOTICE_SECONDS = 15 * 60

_HTTP_STATUS_RE = re.compile(r"\b(401|402|403|408|429|500|502|503|504)\b")
_SUPPLEMENTAL_REPLY_ARTIFACT_RE = re.compile(r"_(?:reply|draft)_w\d+(?:_\d+)?\.md$", re.IGNORECASE)


def _is_supplemental_reply_artifact(name: str) -> bool:
    return bool(_SUPPLEMENTAL_REPLY_ARTIFACT_RE.search(str(name or "").strip()))


_MAX_TRACE_WAKE_TEXT_CHARS = 24_000


def _truncate_trace_text(text: str, max_chars: int = _MAX_TRACE_WAKE_TEXT_CHARS) -> str:
    """Safely bound wake_end trace prose without tearing Markdown links or leaving unclosed code fences."""
    clean = str(text or "").strip()
    if len(clean) <= max_chars:
        return clean
    notice = "\n\n…（正文超长，此处仅展示前段；完整内容请查阅关联共享制品）"
    budget = max(256, max_chars - len(notice) - 16)
    head = clean[:budget]
    nl_pos = head.rfind("\n")
    if nl_pos >= int(budget * 0.75):
        head = head[:nl_pos]
    # Avoid slicing inside a Markdown link `[label](url)` even on a single very long line.
    last_open_link = head.rfind("](")
    if last_open_link != -1 and ")" not in head[last_open_link:]:
        bracket_start = head.rfind("[", 0, last_open_link)
        head = head[:bracket_start] if bracket_start != -1 else head[:last_open_link]
    head = head.rstrip()
    if head.count("```") % 2 == 1:
        head += "\n```"
    return head + notice


def _summarize_structured_reason(raw: Optional[str], *, is_pause_reason: bool = False) -> str:
    """Map raw pause/upstream error strings into a fixed safe structured summary.

    Never forwards arbitrary raw error text, headers, API keys, emails, URLs,
    or account identifiers into other models' recovery prompts.
    """
    text = " ".join(str(raw or "").split()).strip()
    if not text:
        return ""
    low = text.lower()
    status_match = _HTTP_STATUS_RE.search(text)
    http_tag = f"（HTTP {status_match.group(1)}）" if status_match else ""

    if is_pause_reason:
        if "手动暂停" in text or "manual" in low:
            return "老板手动暂停"
        if "预算已达上限" in text or ("budget" in low and "limit" in low):
            return "预算达到上限暂停"
        if "运行时间已达上限" in text or "时间已达" in text:
            return "运行时长达到上限暂停"
        if "总唤醒次数已达上限" in text or "唤醒次数" in text:
            return "唤醒次数达到上限暂停"

    if any(
        k in low
        for k in (
            "401",
            "402",
            "403",
            "invalid api key",
            "authentication",
            "unauthorized",
            "forbidden",
            "quota",
            "insufficient",
            "usage limit",
            "usage_limit_reached",
            "freeusagelimit",
            "resource has been exhausted",
            "resource_exhausted",
            "billing",
            "payment required",
            "codex_quota_exceeded",
            "无可用已启用账号",
            "额度",
            "配额",
            "登录",
            "认证",
        )
    ):
        return f"上游额度或认证受限{http_tag}"
    if "stop_reason=cancelled" in low:
        return "外部智能体回合被取消（未作为正式成果提交）"
    if "stop_reason=max_tokens" in low:
        return "外部智能体输出触发长度上限截断（已保存草稿，未正式提交）"
    if "stop_reason=max_turn_requests" in low:
        return "外部智能体达到单轮请求次数上限（未正式提交）"
    if "stop_reason=refusal" in low:
        return "外部智能体拒绝回答（未正式提交）"
    if "stop_reason=missing" in low:
        return "外部智能体未返回明确完成终态（未正式提交）"
    if any(k in low for k in ("429", "rate limit", "too many requests", "速率")):
        return f"上游请求速率受限{http_tag or '（HTTP 429）'}"
    if any(k in low for k in ("timeout", "timed out", "connection", "502", "503", "504", "ssl", "超时")):
        return f"上游网络连接或超时异常{http_tag}"
    if is_pause_reason and "执行失败" in text:
        return f"成员执行异常触发暂停{http_tag}"
    return f"上游模型或工具调用异常{http_tag}"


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
        self.rounds: List[RoundState] = [
            RoundState(
                round_index=1,
                start_seq=0,
                start_ts=self.created_at,
                status="running",
            )
        ]
        self.budget = BudgetTracker(limits=BudgetLimits.from_dict(spec.limits.to_dict()))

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
        self._last_event_persisted: bool = True
        self._state_dirty: bool = False

        # Per-member execution trace & live telemetry (isolated from LLM context & events.jsonl)
        self._member_traces: Dict[str, Deque[Dict[str, Any]]] = {}
        self._member_tool_counts: Dict[str, int] = {}
        self._member_active_tool: Dict[str, Optional[Dict[str, Any]]] = {}
        self._member_active_wake: Dict[str, Optional[Dict[str, Any]]] = {}
        self._member_last_action: Dict[str, str] = {}
        self._wake_action_recorded: Dict[str, bool] = {}
        self._no_progress_warn_seconds: float = 120.0
        self._save_draft_on_cancel: set[str] = set()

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

    @property
    def current_round(self) -> RoundState:
        if not self.rounds:
            self.rounds.append(
                RoundState(round_index=1, start_seq=0, start_ts=self.created_at, status="running")
            )
        return self.rounds[-1]

    @property
    def current_round_index(self) -> int:
        return self.current_round.round_index

    def _apply_event_to_rounds(
        self,
        ev: CollabEvent,
        *,
        names: Optional[Dict[str, str]] = None,
        is_replay: bool = False,
    ) -> int:
        """Canonical round state reducer (shared by live `_emit`, legacy hydration, and recovery)."""
        member_names = names if names is not None else self._member_names_map()
        cur = self.current_round
        et = ev.type
        d = ev.data or {}

        # Real round boundary: a user interjection AFTER the current round already completed!
        if et == "user.interjected":
            target_id = d.get("target_id")
            target_name = member_names.get(str(target_id), "全厅") if target_id else "全厅"
            content = str(d.get("content") or "")
            if cur.status == "completed":
                new_round = RoundState(
                    round_index=cur.round_index + 1,
                    start_seq=ev.seq,
                    start_ts=ev.ts,
                    status="running",
                    trigger={
                        "seq": ev.seq,
                        "ts": ev.ts,
                        "content": content,
                        "target_id": target_id,
                        "target_name": target_name,
                    },
                )
                self.rounds.append(new_round)
                cur = new_round
                # Clear prior-round action telemetry at the real round boundary (both live & replay!)
                self._member_last_action.clear()
            else:
                # Mid-round interjection stays inside the active round without splitting it
                if not any(m.get("seq") == ev.seq for m in cur.mid_interjections):
                    cur.mid_interjections.append(
                        {
                            "seq": ev.seq,
                            "ts": ev.ts,
                            "title": f"老板插话 → {target_name}",
                            "content": content,
                            "target_id": target_id,
                            "target_name": target_name,
                        }
                    )
            ev.round_index = cur.round_index
            return cur.round_index

        ev.round_index = cur.round_index
        if et == "run.started":
            if cur.start_seq == 0:
                cur.start_seq = ev.seq
            if cur.start_ts <= 0:
                cur.start_ts = ev.ts
            return cur.round_index

        aid = ev.actor_id
        if aid and aid in self.members:
            if et in (
                "task.created",
                "task.claimed",
                "task.submitted",
                "task.completed",
                "task.reopened",
                "artifact.written",
                "message.sent",
                "member.woke",
                "member.waiting",
                "user.decision_requested",
                "run.completed",
                "member.failed",
            ):
                if aid not in cur.participant_ids:
                    cur.participant_ids.append(aid)

        if et == "member.wait_settled":
            for raw_sid in (d.get("settled_by") or []):
                sid = str(raw_sid or "").strip()
                if sid and sid in self.members:
                    if sid not in cur.participant_ids:
                        cur.participant_ids.append(sid)
                    if sid not in cur.member_summaries:
                        cur.member_summaries[sid] = {
                            "seq": ev.seq,
                            "ts": ev.ts,
                            "preview": "",
                            "artifact_refs": [],
                            "source": "settled",
                        }

        if et == "task.created":
            tid = str(d.get("task_id") or "").strip()
            if tid and tid not in cur.task_ids:
                cur.task_ids.append(tid)
            if aid and aid in self.members:
                action_txt = f"新建任务 {tid}「{d.get('title', '')}」"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
        elif et == "task.claimed":
            tid = str(d.get("task_id") or "").strip()
            if tid and tid not in cur.task_ids and not any(tid in r.task_ids for r in self.rounds):
                cur.task_ids.append(tid)
            if aid and aid in self.members:
                action_txt = f"正在处理 {tid}「{d.get('title', '')}」"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
        elif et == "task.submitted":
            tid = str(d.get("task_id") or "").strip()
            if tid and tid not in cur.task_ids and not any(tid in r.task_ids for r in self.rounds):
                cur.task_ids.append(tid)
            if aid and aid in self.members:
                action_txt = f"已提交 {tid}「{d.get('title', '')}」待验收"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
        elif et == "task.completed":
            tid = str(d.get("task_id") or "").strip()
            arts = [str(a) for a in (d.get("artifact_refs") or []) if str(a).strip()]
            suffix = f" · 产出 {', '.join(arts)}" if arts else ""
            if aid and aid in self.members:
                if d.get("review_state") == "accepted" or d.get("accepted_by_lead"):
                    verb = "已验收"
                elif d.get("completed_by_lead"):
                    verb = "代结单"
                else:
                    verb = "已完成"
                action_txt = f"{verb} {tid}「{d.get('title', '')}」{suffix}"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
        elif et == "artifact.written":
            art_name = str(d.get("name") or "").strip()
            art_ver = int(d.get("version") or 1)
            if art_name:
                cur.written_artifacts[art_name] = art_ver
            if aid and aid in self.members:
                action_txt = f"写入制品 {art_name} v{art_ver}"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
                prev_ms = cur.member_summaries.get(aid) or {
                    "seq": ev.seq,
                    "ts": ev.ts,
                    "preview": str(d.get("summary") or "")[:240],
                    "artifact_refs": [],
                    "source": "artifact",
                }
                art_list = list(prev_ms.get("artifact_refs") or [])
                if art_name and art_name not in art_list:
                    art_list.append(art_name)
                prev_ms["artifact_refs"] = art_list
                if not prev_ms.get("ts"):
                    prev_ms["ts"] = ev.ts
                cur.member_summaries[aid] = prev_ms
        elif et == "message.sent":
            if aid and aid in self.members:
                to_raw = d.get("to") or []
                to_list = to_raw if isinstance(to_raw, list) else [to_raw]
                to_str = "、".join(member_names.get(str(t), str(t)) for t in to_list if t)
                arts = [str(a) for a in (d.get("artifact_refs") or []) if str(a).strip()]
                suffix = f"（附 {', '.join(arts)}）" if arts else ""
                action_txt = f"已同步给 {to_str}{suffix}"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
                cur.record_message_sent(
                    seq=ev.seq,
                    ts=ev.ts,
                    actor_id=aid,
                    to_raw=to_raw,
                    lead_id=self.spec.lead_id,
                    artifact_refs=arts,
                    valid_member_ids=list(self.members.keys()),
                )
                is_lead_broadcast = aid == self.spec.lead_id and len([t for t in to_list if t]) > 1
                existing_ms = cur.member_summaries.get(aid)
                if not is_lead_broadcast or existing_ms is None:
                    prev_arts = list(existing_ms.get("artifact_refs") or []) if existing_ms else []
                    merged_arts = list(dict.fromkeys([*prev_arts, *arts]))
                    cur.member_summaries[aid] = {
                        "seq": ev.seq,
                        "ts": ev.ts,
                        "preview": str(d.get("preview") or "")[:240],
                        "artifact_refs": merged_arts,
                        "source": "message",
                    }
        elif et == "member.waiting":
            if aid and aid in self.members:
                pending = [member_names.get(str(t), str(t)) for t in (d.get("pending") or [])]
                action_txt = f"等待 {'、'.join(pending)}"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
        elif et == "member.wait_settled":
            if aid and aid in self.members:
                settled = [member_names.get(str(t), str(t)) for t in (d.get("settled_by") or [])]
                action_txt = f"已收到 {'、'.join(settled)} 结果，准备继续"[:120]
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt
        elif et == "run.completed":
            cur.status = "completed"
            cur.end_seq = ev.seq
            cur.end_ts = ev.ts
            comp_kind = (
                d.get("completion_kind")
                if d.get("completion_kind") in ("full", "partial")
                else "full"
            )
            raw_inc = d.get("incomplete_required_tasks") or []
            formatted_inc = [
                {
                    **t,
                    "owner_name": member_names.get(str(t.get("owner_id") or ""), "未认领")
                    if t.get("owner_id")
                    else "未认领",
                }
                for t in raw_inc
                if isinstance(t, dict)
            ]
            raw_deliv_arts = [
                str(a) for a in (d.get("deliverable_artifacts") or []) if str(a).strip()
            ]
            raw_deliv_vers = {
                str(k): int(v)
                for k, v in (d.get("deliverable_versions") or {}).items()
                if str(k).strip()
            }
            cur.delivery = {
                "round_index": cur.round_index,
                "seq": ev.seq,
                "ts": ev.ts,
                "summary": str(d.get("summary") or ""),
                "deliverable_artifacts": raw_deliv_arts,
                "deliverable_versions": raw_deliv_vers,
                "written_artifacts": [
                    {"name": n, "version": v} for n, v in cur.written_artifacts.items()
                ],
                "completion_kind": comp_kind,
                "incomplete_required_tasks": formatted_inc,
                "trigger": dict(cur.trigger) if isinstance(cur.trigger, dict) else None,
            }
            if aid and aid in self.members:
                action_txt = "已完成最终交付"
                cur.latest_actions[aid] = action_txt
                if is_replay:
                    self._member_last_action[aid] = action_txt

        return cur.round_index

    def _append_ring_idempotent(self, ev: CollabEvent) -> None:
        """Append event to `_event_ring` strictly idempotently by `seq` (P1-10: never duplicate)."""
        if self._event_ring and ev.seq <= self._event_ring[-1].seq:
            if any(existing.seq == ev.seq for existing in self._event_ring):
                return
        self._event_ring.append(ev)

    @staticmethod
    def _wire_event_dict(ev: CollabEvent) -> Dict[str, Any]:
        """Serialize event for live WebSocket/SSE fanout without bloating wire frames with full bodies (P1-10B)."""
        payload = ev.to_dict()
        if ev.type == "message.sent":
            raw_data = payload.get("data")
            if isinstance(raw_data, dict) and "content" in raw_data:
                slim_data = dict(raw_data)
                slim_data.pop("content", None)
                payload["data"] = slim_data
        return payload

    def _emit(
        self,
        event_type: str,
        *,
        actor_id: Optional[str] = None,
        data: Optional[Dict[str, Any]] = None,
        fanout: bool = True,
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
        self._apply_event_to_rounds(ev)
        self._append_ring_idempotent(ev)
        self._last_event_persisted = True
        if self.store is not None:
            try:
                self.store.append_event(ev)
            except Exception as exc:  # noqa: BLE001
                self._last_event_persisted = False
                logger.warning("[collab_runtime] append_event failed: %s", exc)
        if fanout:
            self._fanout_raw(self._wire_event_dict(ev))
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
        if member_id in self.members:
            self.current_round.latest_actions[member_id] = clean
        member = self.members.get(member_id)
        if member is not None:
            member.note = clean

    def set_member_approval_waiting(self, member_id: str, waiting: bool) -> None:
        """Mark whether an active member is blocked on a human approval prompt (exempt from no-progress stall)."""
        active = self._member_active_wake.get(member_id)
        if active is None:
            return
        flag = bool(waiting)
        prev = bool(active.get("in_approval"))
        was_stalled = bool(active.get("stall_notified"))
        active["in_approval"] = flag
        if flag:
            if was_stalled:
                active["stall_notified"] = False
                self._fanout_raw(
                    {
                        "event_id": None,
                        "seq": self._seq,
                        "type": "member.progress_resumed",
                        "ts": time.time(),
                        "actor_id": member_id,
                        "data": {
                            "wake": int(active.get("wake") or 1),
                            "stall_generation": int(active.get("stall_generation") or 0),
                            "reason": "approval_waiting",
                        },
                        "ephemeral": True,
                    }
                )
        else:
            active["last_progress_at"] = time.time()
            active["stall_notified"] = False
            if prev:
                active["stall_generation"] = int(active.get("stall_generation") or 0) + 1
                self._wakeup_event.set()

    async def _emit_ephemeral_stream(self, actor_id: str, chunk: Dict[str, Any]) -> None:
        """Broadcast live thinking/text/tool_call deltas WITHOUT polluting events.jsonl."""
        now = time.time()
        kind = str(chunk.get("kind") or "")
        active = self._member_active_wake.get(actor_id)

        is_progress_chunk = kind in ("tool_start", "tool_call", "tool_result") or (
            kind in ("text", "thinking") and bool(str(chunk.get("text") or ""))
        )
        if active is not None and is_progress_chunk:
            was_stalled = bool(active.get("stall_notified"))
            active["last_progress_at"] = now
            active["stall_notified"] = False
            if was_stalled:
                active["stall_generation"] = int(active.get("stall_generation") or 0) + 1
                self._wakeup_event.set()
                self._fanout_raw(
                    {
                        "event_id": None,
                        "seq": self._seq,
                        "type": "member.progress_resumed",
                        "ts": now,
                        "actor_id": actor_id,
                        "data": {
                            "wake": int(active.get("wake") or 1),
                            "stall_generation": int(active.get("stall_generation") or 0),
                            "reason": kind,
                        },
                        "ephemeral": True,
                    }
                )

        if kind == "text" and active is not None:
            delta = str(chunk.get("text") or "")
            if delta:
                if active["text_len"] < 24000:
                    active["text_parts"].append(delta)
                    active["text_len"] += len(delta)
                # Separate full recoverable draft channel (up to store MAX_ARTIFACT_BYTES ceiling)
                # so manual "interrupt & keep draft" never silently loses the tail of >24k prose.
                # Once truncated at the UTF-8 byte boundary, never append later shorter chunks so
                # the saved draft always remains a contiguous prefix of the original output.
                max_draft_bytes = MAX_ARTIFACT_BYTES - 512
                if not active.get("draft_truncated"):
                    cur_draft_bytes = int(active.get("draft_bytes") or 0)
                    delta_raw = delta.encode("utf-8")
                    delta_bytes = len(delta_raw)
                    if cur_draft_bytes + delta_bytes <= max_draft_bytes:
                        active["draft_parts"].append(delta)
                        active["draft_bytes"] = cur_draft_bytes + delta_bytes
                    else:
                        remain = max(0, max_draft_bytes - cur_draft_bytes)
                        if remain > 0:
                            clipped = delta_raw[:remain].decode("utf-8", errors="ignore")
                            if clipped:
                                active["draft_parts"].append(clipped)
                                active["draft_bytes"] = cur_draft_bytes + len(clipped.encode("utf-8"))
                        active["draft_truncated"] = True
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
                active.setdefault("tool_names", {})[tid] = tname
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
                active.get("tool_names", {}).pop(tid, None)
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
                    yield self._wire_event_dict(ev)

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
            "rounds": [r.to_dict() for r in self.rounds],
        }

    def _persist_state(self) -> bool:
        if self.store is not None:
            try:
                self.store.save_state(self.snapshot_state())
                self._state_dirty = False
                return True
            except Exception as exc:  # noqa: BLE001
                self._state_dirty = True
                logger.warning("[collab_runtime] save_state failed: %s", exc)
                return False
        return True

    def _enqueue_wal_message(self, msg: CollabMessage, *, immediate: bool = False) -> None:
        """Enqueue a WAL-recovered message idempotently without waking live tasks during hydrate."""
        existing = self.mail.peek(msg.to_id)
        if any(m.id == msg.id for m in existing):
            return
        self._enqueue_internal(msg, immediate=immediate, wake=False)

    def _replay_tail_event_to_runtime(self, ev: CollabEvent) -> None:
        """WAL crash-recovery reducer for events committed to `events.jsonl` after `state.json` checkpoint (P1-10)."""
        et = ev.type
        d = ev.data or {}
        self.updated_at = max(self.updated_at, ev.ts)

        if et == "user.interjected":
            text = str(d.get("content") or "").strip()
            target_id = d.get("target_id")
            if target_id and str(target_id) in self.members:
                resolved = [str(target_id)]
                single_target: Optional[str] = str(target_id)
            else:
                resolved = list(self.members.keys())
                single_target = None

            if text:
                for mid in resolved:
                    is_urgent = (single_target is not None) or (mid == self.spec.lead_id)
                    m = self.members[mid]
                    if is_urgent and m.wait is not None:
                        m.wait = None
                    if (
                        self.phase == "running"
                        and is_urgent
                        and not m.paused_by_user
                        and m.status == "failed"
                    ):
                        prev_err = m.last_error
                        self._prepare_recovery_notes_on_resume(
                            prev_pause_reason=None,
                            prev_phase="running",
                            failed_members={mid: prev_err or "上次执行失败"},
                            event_ts=ev.ts,
                            only_member_id=mid,
                        )
                        m.retry_attempts = 0
                        m.last_error = None
                        m.status = "idle"
                    self._enqueue_wal_message(
                        CollabMessage(
                            id=f"wal_{ev.seq}_{mid}",
                            from_id=USER_ENDPOINT,
                            to_id=mid,
                            content=text,
                            urgent=is_urgent,
                            kind="user",
                            timestamp=ev.ts,
                        ),
                        immediate=is_urgent,
                    )

            # Separate sending a message from authorizing resume / budget top-up:
            # - While paused/failed: keep room paused & preserve pause_reason/last_error/limits (message stays queued for resume).
            # - While completed: open a new round ONLY if budget limits are not exhausted (never silently lift limits).
            if self.phase == "completed":
                if self.budget.is_exhausted:
                    self.phase = "paused"
                    self.pause_reason = self.budget.exhausted_reason or "预算已达上限"
                    self.budget.pause_clock(ev.ts)
                else:
                    self.completion_kind = None
                    self.incomplete_required_tasks = []
                    for mid, m in self.members.items():
                        m.note = ""
                        self._member_last_action.pop(mid, None)
                    self.phase = "running"
                    self.pause_reason = None
                    self.budget.resume_clock(ev.ts)
                    self._terminal_closed = False
                    self._finished_event.clear()
                    for mid, m in self.members.items():
                        if not m.paused_by_user:
                            if m.status == "failed":
                                m.retry_attempts = 0
                                m.last_error = None
                            self._consume_resume_pending(mid)
                            if m.status in ("paused", "idle", "failed") and self.mail.has_urgent(mid):
                                m.status = "queued"
                            elif m.status in ("paused", "failed"):
                                m.status = "idle"
            elif self.phase == "running":
                for mid in resolved:
                    m = self.members[mid]
                    if not m.paused_by_user and m.status in ("idle", "failed") and self.mail.has_urgent(mid):
                        m.retry_attempts = 0
                        m.last_error = None
                        m.status = "queued"
            return

        if et == "user.decision_requested":
            self.pending_decision = PendingDecision.from_dict(d)
            self.phase = "waiting_user"
            self.budget.pause_clock()
            if ev.actor_id and ev.actor_id in self.members:
                self.members[ev.actor_id].status = "waiting_user"
            return

        if et == "user.decision_answered":
            asker_id = str(d.get("asked_by") or (self.pending_decision.asked_by if self.pending_decision else ""))
            question = self.pending_decision.question if self.pending_decision else ""
            answer = str(d.get("answer") or "")
            self.pending_decision = None
            self.phase = "running"
            self.pause_reason = None
            self._terminal_closed = False
            self._finished_event.clear()
            self.budget.resume_clock()
            if asker_id and asker_id in self.members:
                asker = self.members[asker_id]
                asker.status = "queued"
                self._enqueue_wal_message(
                    CollabMessage(
                        id=f"wal_{ev.seq}_{asker_id}",
                        from_id=USER_ENDPOINT,
                        to_id=asker_id,
                        content=f"老板对你的请示「{question}」回复：\n{answer}\n\n请据此继续推进。",
                        urgent=True,
                        kind="user",
                        timestamp=ev.ts,
                    ),
                    immediate=True,
                )
            return

        if et == "run.completed":
            self.phase = "completed"
            self.pause_reason = None
            self.pending_decision = None
            self.final_summary = str(d.get("summary") or self.final_summary or "")
            self.deliverable_artifacts = [
                str(a) for a in (d.get("deliverable_artifacts") or []) if str(a).strip()
            ]
            ck = d.get("completion_kind")
            self.completion_kind = ck if ck in ("full", "partial") else "full"
            self.incomplete_required_tasks = list(d.get("incomplete_required_tasks") or [])
            self.budget.pause_clock()
            for m in self.members.values():
                m.resume_pending = False
                m.wait = None
                if m.status in ("queued", "waiting_peer", "waiting_user", "running"):
                    m.status = "idle"
            return

        if et == "run.paused":
            self.phase = "paused"
            self.pause_reason = str(d.get("reason") or self.pause_reason or "")
            self.budget.pause_clock()
            return

        if et == "run.resumed":
            prev_pause_reason = self.pause_reason
            prev_phase = self.phase
            failed_members = {
                mid: m.last_error or "上次执行失败"
                for mid, m in self.members.items()
                if m.status == "failed" or m.last_error
            }
            self._prepare_recovery_notes_on_resume(
                prev_pause_reason=prev_pause_reason,
                prev_phase=prev_phase,
                failed_members=failed_members,
                event_ts=ev.ts,
            )
            self.phase = "running"
            self.pause_reason = None
            self._terminal_closed = False
            self._finished_event.clear()
            raw_add = d.get("add_budget_tokens")
            add_tok = int(raw_add) if isinstance(raw_add, (int, float)) and raw_add > 0 else None
            raw_wall = d.get("add_wall_seconds")
            add_wall = int(raw_wall) if isinstance(raw_wall, (int, float)) and raw_wall > 0 else None
            raw_wakes = d.get("add_wakes")
            add_wakes = int(raw_wakes) if isinstance(raw_wakes, (int, float)) and raw_wakes > 0 else None
            if self.completion_kind is not None:
                self.completion_kind = None
                self.incomplete_required_tasks = []
                for mid_c, m_c in self.members.items():
                    m_c.note = ""
                    self._member_last_action.pop(mid_c, None)
            self._lift_exhausted_limits(
                add_budget_tokens=add_tok,
                add_wall_seconds=add_wall,
                add_wakes=add_wakes,
                unlimited_budget=bool(d.get("unlimited_budget", False)),
                unlimited_tokens=bool(d.get("unlimited_tokens", False)),
            )
            self.budget.resume_clock(ev.ts)
            for mid, m in self.members.items():
                if not m.paused_by_user and m.status in ("paused", "failed", "idle"):
                    if m.status in ("paused", "failed"):
                        m.retry_attempts = 0
                        m.last_error = None
                    self._consume_resume_pending(mid)
                    m.status = "queued" if self.mail.has_urgent(mid) else "idle"
            return

        if et == "member.failed" and ev.actor_id and ev.actor_id in self.members:
            m = self.members[ev.actor_id]
            m.last_error = str(d.get("error") or m.last_error or "")[:300]
            if d.get("kind") == "global_config":
                m.status = "paused"
            else:
                m.status = "failed"
                safe_err = _summarize_structured_reason(m.last_error) or "上游模型或工具调用异常"
                m.last_wake_no = m.usage.wakes
                m.last_wake_outcome = f"[失败] {safe_err}"
            return

        if et == "member.paused" and ev.actor_id and ev.actor_id in self.members:
            m = self.members[ev.actor_id]
            paused_flag = bool(d.get("paused", True))
            if paused_flag:
                m.paused_by_user = True
                m.status = "paused"
            else:
                if m.status == "failed" or m.last_error:
                    self._prepare_recovery_notes_on_resume(
                        prev_pause_reason=None,
                        prev_phase=self.phase,
                        failed_members={ev.actor_id: m.last_error or "上次执行失败"},
                        event_ts=ev.ts,
                        only_member_id=ev.actor_id,
                    )
                m.paused_by_user = False
                m.retry_attempts = 0
                m.last_error = None
                if self.phase == "running":
                    self._consume_resume_pending(ev.actor_id)
                    m.status = "queued" if self.mail.has_urgent(ev.actor_id) else "idle"
                elif self.phase == "paused":
                    m.status = "paused"
                else:
                    m.status = "idle"
            return

        if et == "run.cancelled":
            self.phase = "cancelled"
            self.pause_reason = str(d.get("reason") or "")
            self.budget.pause_clock()
            return

        if et == "run.failed":
            self.phase = "failed"
            self.pause_reason = str(d.get("error") or "")
            self.budget.pause_clock()
            return

        if et == "task.created":
            tid = str(d.get("task_id") or "").strip()
            if tid:
                raw_owner = d.get("owner_id")
                owner_id = str(raw_owner) if raw_owner else None
                raw_status = d.get("status")
                status = (
                    raw_status
                    if raw_status in ("open", "in_progress", "blocked", "completed")
                    else ("in_progress" if owner_id and owner_id == ev.actor_id else "open")
                )
                if tid not in self.tasks:
                    self.tasks[tid] = TaskItem(
                        id=tid,
                        title=str(d.get("title") or tid),
                        description=str(d.get("description") or ""),
                        status=status,
                        owner_id=owner_id,
                        created_by=ev.actor_id or "",
                        depends_on=[str(x) for x in (d.get("depends_on") or [])],
                        required=bool(d.get("required", True)),
                        note=str(d.get("note") or ""),
                        round_index=ev.round_index or self.current_round_index,
                        created_at=ev.ts,
                        updated_at=ev.ts,
                    )
                bseq = d.get("board_seq")
                self._board_seq = (
                    max(self._board_seq, int(bseq))
                    if isinstance(bseq, int)
                    else (self._board_seq + 1)
                )
            return

        if et == "task.claimed":
            tid = str(d.get("task_id") or "").strip()
            t = self.tasks.get(tid)
            if t is not None:
                new_owner = d.get("new_owner_id") or ev.actor_id
                if new_owner:
                    t.owner_id = str(new_owner)
                t.status = "in_progress"
                if d.get("takeover_by_lead"):
                    t.review_state = None
                    t.submitted_at = None
                if "note" in d and d.get("note") is not None:
                    t.note = str(d.get("note") or "")
                elif d.get("takeover_by_lead") and d.get("reason"):
                    t.note = str(d.get("reason") or "")
                t.updated_at = ev.ts
            bseq = d.get("board_seq")
            self._board_seq = (
                max(self._board_seq, int(bseq))
                if isinstance(bseq, int)
                else (self._board_seq + 1)
            )
            return

        if et == "task.submitted":
            tid = str(d.get("task_id") or "").strip()
            t = self.tasks.get(tid)
            if t is not None and t.status != "completed":
                t.status = "in_progress"
                t.review_state = "pending_review"
                raw_sub = d.get("submitted_at")
                t.submitted_at = float(raw_sub) if isinstance(raw_sub, (int, float)) else ev.ts
                if "note" in d and d.get("note") is not None:
                    t.note = str(d.get("note") or "")
                if "artifact_refs" in d and isinstance(d.get("artifact_refs"), list):
                    merged = [str(a) for a in d["artifact_refs"] if str(a).strip()]
                    if merged:
                        t.artifact_refs = list(dict.fromkeys([*t.artifact_refs, *merged]))
                if isinstance(d.get("artifact_versions"), dict):
                    for k, v in d["artifact_versions"].items():
                        try:
                            t.artifact_versions[str(k)] = int(v)
                        except (TypeError, ValueError):
                            continue
                t.updated_at = ev.ts
            bseq = d.get("board_seq")
            self._board_seq = (
                max(self._board_seq, int(bseq))
                if isinstance(bseq, int)
                else (self._board_seq + 1)
            )
            return

        if et == "task.completed":
            tid = str(d.get("task_id") or "").strip()
            t = self.tasks.get(tid)
            if t is not None:
                t.status = "completed"
                if d.get("owner_id"):
                    t.owner_id = str(d["owner_id"])
                elif not t.owner_id and ev.actor_id:
                    t.owner_id = ev.actor_id
                if "note" in d and d.get("note") is not None:
                    t.note = str(d.get("note") or "")
                if "artifact_refs" in d:
                    t.artifact_refs = [
                        str(a) for a in (d.get("artifact_refs") or []) if str(a).strip()
                    ]
                if isinstance(d.get("artifact_versions"), dict):
                    t.artifact_versions = {str(k): int(v) for k, v in d["artifact_versions"].items()}
                t.completed_by = ev.actor_id or t.completed_by
                raw_rs = d.get("review_state")
                if raw_rs in ("accepted", "takeover"):
                    t.review_state = raw_rs
                elif d.get("accepted_by_lead"):
                    t.review_state = "accepted"
                elif d.get("completed_by_lead"):
                    t.review_state = "takeover"
                else:
                    t.review_state = None
                t.updated_at = ev.ts
            bseq = d.get("board_seq")
            self._board_seq = (
                max(self._board_seq, int(bseq))
                if isinstance(bseq, int)
                else (self._board_seq + 1)
            )
            return

        if et == "task.reopened":
            tid = str(d.get("task_id") or "").strip()
            t = self.tasks.get(tid)
            reason = str(d.get("reason") or "需要补充修订").strip()
            if t is not None:
                t.status = "open"
                t.completed_by = None
                t.review_state = None
                t.submitted_at = None
                t.note = reason
                t.updated_at = ev.ts
                owner = str(d.get("owner_id") or t.owner_id or "").strip() or None
                if owner and owner != ev.actor_id and owner in self.members:
                    self._enqueue_wal_message(
                        CollabMessage(
                            id=f"wal_{ev.seq}_{owner}",
                            from_id=ev.actor_id or SYSTEM_ENDPOINT,
                            to_id=owner,
                            content=f"任务 {tid}({t.title}) 已退回修改：{reason}",
                            urgent=True,
                            kind="peer",
                            timestamp=ev.ts,
                        ),
                        immediate=False,
                    )
            bseq = d.get("board_seq")
            self._board_seq = (
                max(self._board_seq, int(bseq))
                if isinstance(bseq, int)
                else (self._board_seq + 1)
            )
            return

        if et == "artifact.written":
            art_name = str(d.get("name") or "").strip()
            if art_name:
                meta = ArtifactMeta.from_dict(d)
                self.artifacts[meta.name] = meta
                if ev.actor_id and ev.actor_id in self.members:
                    self.members[ev.actor_id].read_artifact_versions[meta.name] = meta.version
            bseq = d.get("board_seq")
            self._board_seq = (
                max(self._board_seq, int(bseq))
                if isinstance(bseq, int)
                else (self._board_seq + 1)
            )
            return

        if et == "member.waiting" and ev.actor_id and ev.actor_id in self.members:
            pending = [str(x) for x in (d.get("pending") or []) if str(x).strip()]
            targets = [str(x) for x in (d.get("targets") or pending) if str(x).strip()]
            mode: WaitMode = "any" if d.get("mode") == "any" else "all"
            m = self.members[ev.actor_id]
            m.wait = WaitState(
                targets=targets,
                pending=pending,
                mode=mode,
                reason=str(d.get("reason") or ""),
            )
            m.status = "waiting_peer"
            return

        if et == "member.wait_settled" and ev.actor_id and ev.actor_id in self.members:
            m = self.members[ev.actor_id]
            m.wait = None
            if not m.paused_by_user and m.status == "waiting_peer":
                m.status = "queued" if self.mail.has_urgent(ev.actor_id) else "idle"
            return

        if et == "message.sent" and ev.actor_id and ev.actor_id in self.members:
            to_raw = d.get("to") or []
            to_list = to_raw if isinstance(to_raw, list) else [to_raw]
            raw_content = d.get("content")
            body = str(raw_content) if raw_content is not None else str(d.get("preview") or "")
            arts = [str(a) for a in (d.get("artifact_refs") or []) if str(a).strip()]
            urgent = bool(d.get("urgent", True))
            for tid in to_list:
                tid_s = str(tid)
                if tid_s in self.members and tid_s != ev.actor_id:
                    recipient = self.members[tid_s]
                    if recipient.wait and ev.actor_id in recipient.wait.pending:
                        if recipient.wait.mode == "any":
                            recipient.wait = None
                        else:
                            recipient.wait.pending = [
                                p for p in recipient.wait.pending if p != ev.actor_id
                            ]
                            if not recipient.wait.pending:
                                recipient.wait = None
                        if recipient.wait is None and recipient.status == "waiting_peer":
                            recipient.status = "idle"
                    self._enqueue_wal_message(
                        CollabMessage(
                            id=f"wal_{ev.seq}_{tid_s}",
                            from_id=ev.actor_id,
                            to_id=tid_s,
                            content=body,
                            urgent=urgent,
                            kind="handoff" if arts else "peer",
                            artifact_refs=arts,
                            timestamp=ev.ts,
                        ),
                        immediate=False,
                    )

    @classmethod
    def hydrate(
        cls,
        state: Dict[str, Any],
        *,
        runner: AgentTurnRunner,
        store: Optional[CollabRunStore] = None,
        plugin: Optional[RoomPlugin] = None,
    ) -> "AutonomousRoomRuntime":
        """Restore a run from `state.json` + WAL tail events in `events.jsonl` (crash-safe & idempotent)."""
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
        checkpoint_seq = int(state.get("seq", 0))
        rt._seq = checkpoint_seq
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

        tail_events: List[CollabEvent] = []
        if rt.store is not None:
            recent = rt.store.read_events(since_seq=max(0, checkpoint_seq - _RING_BUFFER_SIZE))
            for ev in recent:
                if ev.seq <= checkpoint_seq:
                    rt._append_ring_idempotent(ev)
                else:
                    tail_events.append(ev)
            for mid in rt.members:
                persisted_trace = rt.store.read_trace(mid, limit=400)
                if persisted_trace:
                    rt._member_traces[mid] = deque(persisted_trace, maxlen=400)
                    rt._member_tool_counts[mid] = sum(
                        1 for e in persisted_trace if e.get("kind") == "tool_call"
                    )

        names = rt._member_names_map()
        raw_rounds = state.get("rounds")
        has_persisted_collab_counters = (
            isinstance(raw_rounds, list)
            and len(raw_rounds) > 0
            and all(isinstance(rd, dict) and "collab_tracker" in rd for rd in raw_rounds)
        )

        if isinstance(raw_rounds, list) and len(raw_rounds) > 0 and has_persisted_collab_counters:
            rt.rounds = [RoundState.from_dict(rd) for rd in raw_rounds if isinstance(rd, dict)]
            rt._member_last_action = dict(rt.current_round.latest_actions)
            if tail_events:
                for ev in tail_events:
                    rt._seq = max(rt._seq, ev.seq)
                    rt._apply_event_to_rounds(ev, names=names, is_replay=True)
                    rt._replay_tail_event_to_runtime(ev)
                    rt._append_ring_idempotent(ev)
                rt._member_last_action = dict(rt.current_round.latest_actions)
        else:
            # Legacy state.json migration (missing `rounds` or missing P2 `collab_tracker`):
            # replay FULL events.jsonl cleanly into first-class rounds + exact peer collab counts!
            all_events = (
                rt.store.read_events(since_seq=0)
                if rt.store is not None
                else list(rt._event_ring)
            )
            rt.rounds = [
                RoundState(round_index=1, start_seq=0, start_ts=rt.created_at, status="running")
            ]
            rt._member_last_action.clear()
            for ev in all_events:
                rt._apply_event_to_rounds(ev, names=names, is_replay=True)
                if ev.seq > checkpoint_seq:
                    rt._seq = max(rt._seq, ev.seq)
                    rt._replay_tail_event_to_runtime(ev)
                    rt._append_ring_idempotent(ev)
            for rd in rt.rounds:
                for tid in rd.task_ids:
                    if tid in rt.tasks:
                        rt.tasks[tid].round_index = rd.round_index
            rt._member_last_action = dict(rt.current_round.latest_actions)

        # Backfill missing round_index on loaded ring events using canonical RoundState ranges (P1-9)
        round_ranges = [(r.start_seq, r.round_index) for r in rt.rounds]
        if round_ranges:
            for ev in rt._event_ring:
                if ev.round_index is None:
                    resolved_ri = round_ranges[0][1]
                    for start_s, r_idx in round_ranges:
                        if ev.seq >= start_s:
                            resolved_ri = r_idx
                        else:
                            break
                    ev.round_index = resolved_ri

        # Ensure phase / round / terminal flags are 100% consistent after WAL recovery
        if rt.phase == "completed" and rt.current_round.status == "running":
            rt.phase = "running"
        if rt.phase in ("completed", "failed", "cancelled"):
            rt._terminal_closed = True
            rt._finished_event.set()
        else:
            rt._terminal_closed = False
            rt._finished_event.clear()

        if tail_events:
            rt._persist_state()
        return rt

    def _rebuild_member_actions_from_events(self) -> None:
        """Recover ONLY current-round member actions from event log (respecting real round boundaries)."""
        names = self._member_names_map()
        self._member_last_action.clear()
        round_completed = False
        for ev in self._event_ring:
            if ev.type == "user.interjected" and round_completed:
                self._member_last_action.clear()
                round_completed = False
                continue
            aid = ev.actor_id
            d = ev.data or {}
            if ev.type == "run.completed":
                round_completed = True
                if aid and aid in self.members:
                    self._member_last_action[aid] = "已完成最终交付"
                continue
            if not aid or aid not in self.members:
                continue
            if ev.type == "task.created":
                self._member_last_action[aid] = f"新建任务 {d.get('task_id', '')}「{d.get('title', '')}」"[:120]
            elif ev.type == "task.claimed":
                self._member_last_action[aid] = f"正在处理 {d.get('task_id', '')}「{d.get('title', '')}」"[:120]
            elif ev.type == "task.submitted":
                self._member_last_action[aid] = f"已提交 {d.get('task_id', '')}「{d.get('title', '')}」待验收"[:120]
            elif ev.type == "task.completed":
                arts = d.get("artifact_refs") or []
                suffix = f" · 产出 {', '.join(arts)}" if arts else ""
                if d.get("review_state") == "accepted" or d.get("accepted_by_lead"):
                    verb = "已验收"
                elif d.get("completed_by_lead"):
                    verb = "代结单"
                else:
                    verb = "已完成"
                self._member_last_action[aid] = f"{verb} {d.get('task_id', '')}「{d.get('title', '')}」{suffix}"[:120]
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
            elif ev.type in ("task.created", "task.claimed", "task.submitted", "task.completed", "task.reopened", "artifact.written"):
                act_map = {
                    "task.created": ("create_task", f"{d.get('task_id', '')} · {d.get('title', '')}"),
                    "task.claimed": ("claim_task", f"{d.get('task_id', '')} · {d.get('title', '')}"),
                    "task.submitted": ("submit_task", f"{d.get('task_id', '')} · {d.get('title', '')}"),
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
        paused_blocking_members = self._compute_paused_blocking_members()
        stalled_members = self._collect_stalled_active_members()
        return project_run_view(
            spec=self.spec,
            phase=self.phase,
            members=self.members,
            tasks=self.tasks,
            artifacts=self.artifacts,
            events=events,
            rounds=self.rounds,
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
            paused_blocking_members=paused_blocking_members,
            stalled_members=stalled_members,
        )

    def build_handoff_bundle(
        self,
        *,
        round_index: Optional[int] = None,
        max_primary_chars: int = 24000,
    ) -> Dict[str, Any]:
        """Build a self-contained handoff/archive payload preserving exact round & version truth.

        Contract invariants:
        - Explicit `round_index` MUST exist and be delivered (never silently falls back to latest round).
        - A summary-only round (`deliverable_artifacts == []`) NEVER borrows future or global artifacts.
        - Supplemental follow-up notes (`*_reply_wN.md`) NEVER become `primary_artifact` or formal deliverables.
        - Historical versions (`rec_ver < latest_ver`) NEVER impersonate the missing snapshot with the latest body,
          and derive historical `summary` / `size_bytes` strictly from the historical version itself.
        """
        names = self._member_names_map()
        lead_id = self.spec.lead_id
        lead_name = names.get(lead_id, lead_id)

        target_round: Optional[RoundState] = None
        if round_index is not None:
            for r in self.rounds:
                if r.round_index == round_index:
                    target_round = r
                    break
            if target_round is None:
                raise LookupError(f"协作轮次不存在：第 {round_index} 轮")
            if not isinstance(target_round.delivery, dict):
                raise ValueError(f"第 {round_index} 轮尚未交付，无法构建交接包")
        else:
            for r in reversed(self.rounds):
                if isinstance(r.delivery, dict):
                    target_round = r
                    break

        delivery = (
            target_round.delivery
            if (target_round is not None and isinstance(target_round.delivery, dict))
            else None
        )
        resolved_round_index = (
            target_round.round_index
            if target_round is not None
            else (self.rounds[-1].round_index if self.rounds else 1)
        )
        summary = str(
            (delivery.get("summary") if delivery is not None else self.final_summary) or ""
        ).strip()
        completion_kind = (
            delivery.get("completion_kind")
            if delivery is not None and delivery.get("completion_kind") in ("full", "partial")
            else (self.completion_kind if self.completion_kind in ("full", "partial") else "full")
        )
        raw_incomplete = (
            delivery.get("incomplete_required_tasks")
            if delivery is not None and isinstance(delivery.get("incomplete_required_tasks"), list)
            else self.incomplete_required_tasks
        )
        incomplete_tasks = [
            {
                **t,
                "owner_name": names.get(str(t.get("owner_id") or ""), "未认领")
                if t.get("owner_id")
                else "未认领",
            }
            for t in (raw_incomplete or [])
            if isinstance(t, dict)
        ]

        if delivery is not None:
            raw_deliv_source = (
                delivery.get("deliverable_artifacts")
                if "deliverable_artifacts" in delivery
                else []
            )
        else:
            raw_deliv_source = self.deliverable_artifacts or []

        raw_formal_names: List[str] = list(
            dict.fromkeys(
                str(a).strip()
                for a in (raw_deliv_source or [])
                if str(a).strip() and str(a).strip() in self.artifacts
            )
        )
        recorded_versions: Dict[str, int] = {}
        if delivery is not None and isinstance(delivery.get("deliverable_versions"), dict):
            for k, v in delivery["deliverable_versions"].items():
                try:
                    recorded_versions[str(k)] = int(v)
                except (TypeError, ValueError):
                    continue
        if target_round is not None:
            for k, v in target_round.written_artifacts.items():
                recorded_versions.setdefault(str(k), int(v))

        # Hard tiering: supplemental `*_reply_wN.md` NEVER stays in formal deliverables or becomes primary!
        formal_deliverables = [
            n for n in raw_formal_names if not _is_supplemental_reply_artifact(n)
        ]
        demoted_supplements = [
            n for n in raw_formal_names if _is_supplemental_reply_artifact(n)
        ]

        primary_name: Optional[str] = None
        for n in formal_deliverables:
            if self.artifacts[n].owner_id == lead_id:
                primary_name = n
                break
        if primary_name is None and formal_deliverables:
            primary_name = formal_deliverables[0]
        # Only fall back to round-local written artifacts for legacy runs with NO `delivery` record
        if primary_name is None and delivery is None:
            lead_arts = [
                a.name
                for a in self.artifacts.values()
                if a.owner_id == lead_id and not _is_supplemental_reply_artifact(a.name)
            ]
            if lead_arts:
                primary_name = lead_arts[-1]
            else:
                non_reply_arts = [
                    a.name
                    for a in self.artifacts.values()
                    if not _is_supplemental_reply_artifact(a.name)
                ]
                if non_reply_arts:
                    primary_name = non_reply_arts[0]

        # Lazily index historical `artifact.written` events so old version metadata never leaks v2+ summary/size
        historical_meta_cache: Optional[Dict[Tuple[str, int], Dict[str, Any]]] = None

        def _lookup_historical_event_meta(art_name: str, version: int) -> Optional[Dict[str, Any]]:
            nonlocal historical_meta_cache
            if historical_meta_cache is None:
                historical_meta_cache = {}
                if self.store is not None and (
                    not self._event_ring or self._event_ring[0].seq > 1
                ):
                    ev_source: Sequence[CollabEvent] = self.store.read_events(since_seq=0)
                else:
                    ev_source = self._event_ring
                for ev in ev_source:
                    if ev.type != "artifact.written":
                        continue
                    en = str(ev.data.get("name") or "").strip()
                    try:
                        ev_ver = int(ev.data.get("version") or 1)
                    except (TypeError, ValueError):
                        ev_ver = 1
                    if en:
                        historical_meta_cache[(en, ev_ver)] = ev.data
            return historical_meta_cache.get((art_name, version))

        def _derive_summary_from_text(text: str) -> str:
            first_line = next(
                (ln.strip("# ").strip() for ln in text.splitlines() if ln.strip()),
                "",
            )
            return first_line[:120]

        def _resolve_artifact_entry(
            art_name: str,
            *,
            include_content: bool = False,
            tier: Optional[str] = None,
        ) -> Optional[Dict[str, Any]]:
            meta = self.artifacts.get(art_name)
            if meta is None:
                return None
            rec_ver = int(recorded_versions.get(art_name) or meta.version)
            latest_ver = int(meta.version)
            is_historical = rec_ver < latest_ver
            disk_path: Optional[str] = None
            content_text: Optional[str] = None
            truncated = False
            snapshot_missing = False

            resolved_summary = meta.summary
            resolved_size = meta.size_bytes
            resolved_owner_id = meta.owner_id

            if is_historical:
                hist_ev = _lookup_historical_event_meta(art_name, rec_ver)
                resolved_summary = (
                    str(hist_ev.get("summary") or "") if isinstance(hist_ev, dict) else ""
                )
                resolved_size = (
                    int(hist_ev.get("size_bytes") or 0)
                    if isinstance(hist_ev, dict) and hist_ev.get("size_bytes") is not None
                    else 0
                )
                if isinstance(hist_ev, dict) and hist_ev.get("owner_id"):
                    resolved_owner_id = str(hist_ev["owner_id"])

            if self.store is not None:
                # 方案 A（不可变快照优先）：无论目标版本是否等于当前最新版本，优先直接读取 `.history/<name>.v<rec_ver>`
                # 不可变快照，彻底消除「先判 latest_ver == rec_ver、后读工作文件」与并发写入新版之间的 TOCTOU 竞态。
                snapshot_loaded = False
                try:
                    raw_txt, snap_path = self.store.read_artifact_version(art_name, rec_ver)
                    snapshot_loaded = True
                    disk_path = str(snap_path)
                    resolved_size = len(raw_txt.encode("utf-8"))
                    if not resolved_summary:
                        resolved_summary = _derive_summary_from_text(raw_txt)
                    if include_content:
                        content_text = raw_txt
                except ArtifactError as snap_exc:
                    if is_historical:
                        snapshot_missing = True
                        if include_content:
                            raise FileNotFoundError(
                                f"历史版本快照缺失或不可读取：{art_name} @ v{rec_ver}（当前最新为 v{latest_ver}）"
                            ) from snap_exc
                    else:
                        # 仅兼容无 `.history` 的早期归档：回退读当前工作文件，但读后必须复查不可变快照与版本号防并发串用
                        try:
                            live_path = self.store.resolve_artifact_path(art_name)
                            if live_path.is_file():
                                disk_path = str(live_path)
                            if include_content:
                                live_txt, live_path = self.store.read_artifact(art_name)
                                disk_path = str(live_path)
                                # store.write_artifact 必先落盘旧版不可变快照，再原子替换工作文件；
                                # 读完工作文件后再查一次目标版本快照，可封闭「工作文件已换新版、内存元信息尚未更新」的时间窗。
                                try:
                                    raw_txt, snap_path = self.store.read_artifact_version(art_name, rec_ver)
                                except ArtifactError:
                                    cur_meta = self.artifacts.get(art_name)
                                    newer_disk_snapshot = False
                                    try:
                                        self.store.read_artifact_version(art_name, rec_ver + 1)
                                        newer_disk_snapshot = True
                                    except ArtifactError:
                                        newer_disk_snapshot = False
                                    if (
                                        (cur_meta is not None and int(cur_meta.version) != rec_ver)
                                        or newer_disk_snapshot
                                    ):
                                        observed_ver = (
                                            int(cur_meta.version)
                                            if cur_meta is not None and int(cur_meta.version) != rec_ver
                                            else rec_ver + 1
                                        )
                                        raise FileNotFoundError(
                                            f"读取 {art_name} @ v{rec_ver} 时发生并发版本更新（当前已升至 v{observed_ver}），且旧版快照不可用"
                                        )
                                    content_text = live_txt
                                    resolved_size = len(live_txt.encode("utf-8"))
                                else:
                                    disk_path = str(snap_path)
                                    content_text = raw_txt
                                    resolved_size = len(raw_txt.encode("utf-8"))
                                    hist_ev = _lookup_historical_event_meta(art_name, rec_ver)
                                    resolved_summary = (
                                        str(hist_ev.get("summary") or "")
                                        if isinstance(hist_ev, dict)
                                        else _derive_summary_from_text(raw_txt)
                                    ) or _derive_summary_from_text(raw_txt)
                        except ArtifactError as live_exc:
                            if include_content:
                                raise FileNotFoundError(
                                    f"交付制品不可读取：{art_name} @ v{rec_ver}"
                                ) from live_exc
                if snapshot_loaded and not is_historical:
                    # 仍为当前版本且工作文件存在时，保持可读路径（快照路径永远稳定可用）
                    pass
            elif is_historical:
                snapshot_missing = True
                if include_content:
                    raise FileNotFoundError(
                        f"历史版本快照缺失或不可读取：{art_name} @ v{rec_ver}（当前最新为 v{latest_ver}）"
                    )

            if include_content and content_text is not None and max_primary_chars > 0:
                if len(content_text) > max_primary_chars:
                    content_text = content_text[:max_primary_chars].rstrip()
                    truncated = True

            entry: Dict[str, Any] = {
                "name": meta.name,
                "version": rec_ver,
                "latest_version": latest_ver,
                "owner_id": resolved_owner_id,
                "owner_name": names.get(resolved_owner_id, resolved_owner_id),
                "summary": resolved_summary,
                "size_bytes": resolved_size,
                "path": disk_path,
            }
            if snapshot_missing:
                entry["snapshot_missing"] = True
            if tier is not None:
                entry["tier"] = tier
            if include_content:
                entry["content"] = content_text or ""
                entry["truncated"] = truncated
            return entry

        primary_artifact = (
            _resolve_artifact_entry(primary_name, include_content=True, tier="primary")
            if primary_name
            else None
        )

        # Build ordered supporting artifacts strictly scoped to THIS round (never import future rounds)
        supporting_artifacts: List[Dict[str, Any]] = []
        seen_names = {primary_name} if primary_name else set()
        for art_name in formal_deliverables:
            if art_name in seen_names:
                continue
            seen_names.add(art_name)
            item = _resolve_artifact_entry(art_name, include_content=False, tier="formal_supporting")
            if item is not None:
                supporting_artifacts.append(item)

        for art_name in demoted_supplements:
            if art_name in seen_names:
                continue
            seen_names.add(art_name)
            item = _resolve_artifact_entry(art_name, include_content=False, tier="process_reference")
            if item is not None:
                supporting_artifacts.append(item)

        scope_names: List[str] = (
            list(target_round.written_artifacts.keys())
            if target_round is not None
            else list(self.artifacts.keys())
        )
        for art_name in scope_names:
            if art_name in seen_names or art_name not in self.artifacts:
                continue
            seen_names.add(art_name)
            item = _resolve_artifact_entry(art_name, include_content=False, tier="process_reference")
            if item is not None:
                supporting_artifacts.append(item)

        return {
            "run_id": self.spec.run_id,
            "round_index": resolved_round_index,
            "goal": self.spec.goal,
            "lead_id": lead_id,
            "lead_name": lead_name,
            "summary": summary,
            "completion_kind": completion_kind,
            "incomplete_required_tasks": incomplete_tasks,
            "primary_artifact": primary_artifact,
            "supporting_artifacts": supporting_artifacts,
            "deliverable_artifacts": formal_deliverables,
        }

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

                # 3b) Non-destructive no-progress notification for active members (e.g. hung ACP tool)
                stall_wait: Optional[float] = None
                if self._active_tasks and self._no_progress_warn_seconds > 0:
                    now_wall = time.time()
                    for mid in list(self._active_tasks.keys()):
                        act = self._member_active_wake.get(mid)
                        if act is None or act.get("in_approval"):
                            continue
                        last_prog = float(act.get("last_progress_at") or act.get("started_at") or now_wall)
                        idle_sec = max(0.0, now_wall - last_prog)
                        if idle_sec >= self._no_progress_warn_seconds:
                            if not act.get("stall_notified"):
                                act["stall_notified"] = True
                                self._fanout_raw(
                                    {
                                        "event_id": None,
                                        "seq": self._seq,
                                        "type": "member.no_progress",
                                        "ts": now_wall,
                                        "actor_id": mid,
                                        "data": {
                                            "wake": int(act.get("wake") or 1),
                                            "idle_seconds": int(idle_sec),
                                            "pending_tools_count": len(act.get("tool_starts") or {}),
                                            "has_text_output": bool(act.get("text_len", 0) > 0),
                                            "stall_generation": int(act.get("stall_generation") or 0),
                                        },
                                        "ephemeral": True,
                                    }
                                )
                        else:
                            rem_stall = max(0.05, self._no_progress_warn_seconds - idle_sec)
                            stall_wait = rem_stall if stall_wait is None else min(stall_wait, rem_stall)

                # 4) Sleep until a wake finishes, coalesce expires, wall-time cap hits, or stall warning fires
                wait_timeout: Optional[float] = None
                if earliest_coalesce is not None:
                    wait_timeout = max(0.01, earliest_coalesce - time.monotonic())
                if (
                    self.budget.limits.max_wall_seconds > 0
                    and self.budget.active_since is not None
                ):
                    remaining = self.budget.limits.max_wall_seconds - self.budget.elapsed_seconds()
                    wall_wait = max(0.05, remaining)
                    wait_timeout = wall_wait if wait_timeout is None else min(wait_timeout, wall_wait)
                if stall_wait is not None:
                    wait_timeout = stall_wait if wait_timeout is None else min(wait_timeout, stall_wait)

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
        if self.phase == "running":
            self.budget.resume_clock()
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
            "last_progress_at": wake_ts,
            "in_approval": False,
            "stall_notified": False,
            "stall_generation": 0,
            "trigger": trigger_summary,
            "text_parts": [],
            "text_len": 0,
            "draft_parts": [],
            "draft_bytes": 0,
            "draft_truncated": False,
            "thinking_parts": [],
            "thinking_len": 0,
            "tool_starts": {},
            "tool_previews": {},
            "tool_names": {},
            "tools_done": deque(maxlen=24),
            "tools_done_total": 0,
            "usage_in": 0,
            "usage_cached": 0,
            "usage_out": 0,
        }
        # Notify the scheduler loop now that active wake telemetry is registered so it arms the
        # no-progress deadline immediately (fixes spawn-before-coro-entry timer race).
        if self._no_progress_warn_seconds > 0:
            self._wakeup_event.set()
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
        self._auto_start_acp_tasks(member_id, drained)
        self._persist_state()

        dynamic_blocks = self._collect_member_dynamic_context(member)
        delta_prompt = self._build_delta_prompt(member, drained, dynamic_blocks=dynamic_blocks)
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
                        "detail": self.budget.user_warning_text()
                        or "本轮协作已使用 80% 预算。达到上限后将暂停后续推进，已生成的制品与进度均会保留。",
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
            dynamic_context_blocks=list(dynamic_blocks),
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
            full_draft_text = (
                "".join(aborted_active.get("draft_parts") or aborted_active["text_parts"]).strip()
                if aborted_active
                else ""
            )
            draft_was_truncated = bool(aborted_active.get("draft_truncated")) if aborted_active else False
            partial_thinking = "".join(aborted_active["thinking_parts"])[:2000] if aborted_active else ""
            tools_done = list(aborted_active.get("tools_done") or []) if aborted_active else []
            tools_done_total = int(aborted_active.get("tools_done_total") or len(tools_done)) if aborted_active else 0
            should_save_draft = member_id in self._save_draft_on_cancel
            self._save_draft_on_cancel.discard(member_id)
            if should_save_draft and full_draft_text and self.store is not None:
                slug = re.sub(r"[^A-Za-z0-9\u4e00-\u9fff_\-]+", "_", member.spec.name or member_id).strip("_") or member_id
                draft_name = f"{slug}_draft_w{wake_no}.md"
                suffix_i = 2
                while draft_name in self.artifacts:
                    draft_name = f"{slug}_draft_w{wake_no}_{suffix_i}.md"
                    suffix_i += 1
                trunc_footer = (
                    "\n\n> ⚠️ **[草稿达存储上限已截断]** 原始输出超过 512 KiB 制品上限，尾部内容已省略。"
                    if draft_was_truncated
                    else ""
                )
                draft_body = (
                    "> ⚠️ **[中断保留草稿]** 本轮执行被手动中断并保留当前草稿，仅供续写或核查，不可视为正式交付。\n\n"
                    + full_draft_text
                    + trunc_footer
                )
                try:
                    self.op_board(
                        member_id,
                        action="write_artifact",
                        artifact_name=draft_name,
                        artifact_content=draft_body,
                        artifact_summary=f"[草稿·手动中断保留] {member.spec.name} 第 {wake_no} 次唤醒",
                    )
                    written_arts.append(draft_name)
                except Exception as draft_exc:  # noqa: BLE001
                    logger.debug("[collab_runtime] save interrupted draft failed: %s", draft_exc)
            had_work = bool(made_progress or written_arts or tools_done or partial_text or full_draft_text)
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
                    "text": _truncate_trace_text(partial_text),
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
        self._save_draft_on_cancel.discard(member_id)
        made_tool_progress = self._wake_progress_flag.pop(member_id, False)
        had_action_note = self._wake_action_recorded.pop(member_id, False)
        self._wake_yield_reason.pop(member_id, None)
        sent_to_ids = self._wake_sent_to.pop(member_id, set())
        written_arts = self._wake_written_artifacts.pop(member_id, [])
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
                            "detail": self.budget.user_warning_text()
                            or "本轮协作已使用 80% 预算。达到上限后将暂停后续推进，已生成的制品与进度均会保留。",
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
            if (
                err_kind == "task_blocked"
                and result is not None
                and result.updated_history is not None
            ):
                member.history = list(result.updated_history)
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
        member.pending_recovery_note = None
        current_wake_reply = ""
        if result.text and result.text.strip():
            trimmed = result.text.strip()
            current_wake_reply = trimmed[:2000]
            member.last_reply = current_wake_reply
            cur_rd = self.current_round
            if member_id not in cur_rd.participant_ids:
                cur_rd.participant_ids.append(member_id)
            existing_ms = cur_rd.member_summaries.get(member_id)
            if existing_ms is None or not existing_ms.get("preview"):
                cur_rd.member_summaries[member_id] = {
                    "seq": existing_ms.get("seq", self._seq) if existing_ms else self._seq,
                    "ts": member.last_active_at or time.time(),
                    "preview": trimmed[:240],
                    "artifact_refs": list(existing_ms.get("artifact_refs") or []) if existing_ms else [],
                    "source": "reply",
                }
            if not had_action_note:
                meaningful = [
                    ln.strip().lstrip("#*- ").strip()
                    for ln in trimmed.splitlines()
                    if ln.strip() and not ln.strip().startswith("http") and not ln.strip().startswith("- [")
                ]
                pick = meaningful[-1] if meaningful else trimmed.splitlines()[0]
                member.note = pick[:120]
                self._member_last_action[member_id] = member.note
                cur_rd.latest_actions[member_id] = member.note

        progressed = made_tool_progress if result.made_progress is None else (made_tool_progress or result.made_progress)
        if progressed:
            member.stagnant_wakes = 0
            self._deadlock_wakeups = 0
        else:
            member.stagnant_wakes += 1

        # Determine post-wake status
        self.mail.drop_transient_only(member_id)
        if progressed:
            self._demote_satisfied_inflight_nudges(
                member_id,
                wake_ts=wake_ts,
                sent_to=sent_to_ids,
                reported_task_ids=reported_task_ids,
                written_arts=written_arts,
            )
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

        # Record this wake's authoritative outcome (decoupled from historical `last_reply`)
        # so ALL 3 wait-settlement paths return identical results regardless of wake/wait ordering.
        settle_summary = current_wake_reply or (
            member.note if had_action_note else "（本轮无新增回复）"
        )
        member.last_wake_no = wake_no
        member.last_wake_outcome = settle_summary

        # If member finished cleanly into idle, settle any peers waiting on it using THIS wake's
        # actual outcome (never replay a stale previous-round `member.last_reply` on silent/[[NO_REPLY]] wakes!).
        if member.status == "idle":
            self._settle_waiters_for(member_id, summary=member.last_wake_outcome)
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
                "text": _truncate_trace_text(result.text or ""),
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

    def _collect_member_dynamic_context(self, member: MemberState) -> List[str]:
        """Single source of truth for per-wake dynamic runtime blocks shared by native & ACP agents.

        Budget pressure is intentionally NOT injected into agents (spending control belongs solely
        to the Boss in the UI so agents never sandbag or rush deliverables).
        """
        blocks: List[str] = []
        if member.pending_recovery_note:
            clean = member.pending_recovery_note.strip()
            if clean:
                blocks.append(clean)
        return blocks

    def _prepare_recovery_notes_on_resume(
        self,
        *,
        prev_pause_reason: Optional[str],
        prev_phase: str,
        failed_members: Dict[str, str],
        event_ts: float,
        only_member_id: Optional[str] = None,
    ) -> None:
        """Build two-tier structured recovery notes before clearing pause_reason / last_error.

        Uses fixed safe error categories + optional HTTP status codes so raw upstream error
        payloads (keys, headers, account IDs, emails) can never leak into model prompts.
        """
        clean_pause = _summarize_structured_reason(prev_pause_reason, is_pause_reason=True)
        clean_failed = {
            mid: _summarize_structured_reason(err, is_pause_reason=False) or "上游模型或工具调用异常"
            for mid, err in failed_members.items()
            if mid in self.members
        }
        if not clean_pause and not clean_failed and prev_phase not in ("paused", "failed"):
            return

        names = self._member_names_map()
        open_tasks = [t for t in self.tasks.values() if t.status != "completed"]

        def _gap_hint(member_obj: MemberState) -> str:
            ref_ts = member_obj.last_active_at or self.updated_at
            if ref_ts and event_ts > ref_ts and (event_ts - ref_ts) >= _RECOVERY_GAP_NOTICE_SECONDS:
                mins = int(round((event_ts - ref_ts) / 60))
                if mins >= 60:
                    return f"距上次活动已间隔约 {mins // 60} 小时，引用源码行号前请快速复核。"
                return f"距上次活动已间隔约 {mins} 分钟，引用源码行号前请快速复核。"
            return ""

        targets = [only_member_id] if (only_member_id and only_member_id in self.members) else list(self.members.keys())
        for mid in targets:
            m = self.members[mid]
            if m.paused_by_user and only_member_id is None:
                continue

            if mid == self.spec.lead_id:
                parts: List[str] = ["[系统恢复说明]"]
                if clean_pause:
                    parts.append(f"中断类别：{clean_pause}；现已由老板授权恢复。")
                elif clean_failed:
                    parts.append("中断类别：成员执行异常；现已由老板授权恢复。")
                else:
                    parts.append("协作已由老板从暂停状态恢复。")
                if clean_failed:
                    err_bits = [
                        f"{names.get(fid, fid)}（{ferr}）"
                        for fid, ferr in list(clean_failed.items())[:4]
                    ]
                    parts.append("异常成员：" + "；".join(err_bits) + "。")
                if open_tasks:
                    task_bits = [
                        f"{t.id}:{t.title}[{t.status}@{names.get(t.owner_id, t.owner_id) if t.owner_id else '未认领'}]"
                        for t in open_tasks[:6]
                    ]
                    parts.append("当前未完任务：" + " | ".join(task_bits) + "。")
                gap = _gap_hint(m)
                if gap:
                    parts.append(gap)
                parts.append("既有共享制品与已完成任务均已保留，请核对当前任务板与制品后继续推进，避免重复已完成的工作。")
                m.pending_recovery_note = "\n".join(parts)
                continue

            if mid in clean_failed:
                own_open = [t for t in open_tasks if t.owner_id == mid]
                parts = [
                    "[系统恢复说明]",
                    f"异常类别：{clean_failed[mid]}；现已恢复执行。",
                ]
                if own_open:
                    parts.append(
                        "受影响未完任务：" + "、".join(f"{t.id}「{t.title}」[{t.status}]" for t in own_open[:4]) + "。"
                    )
                gap = _gap_hint(m)
                if gap:
                    parts.append(gap)
                parts.append("既有共享制品均已保留，请承接既有进展继续完成任务。")
                m.pending_recovery_note = "\n".join(parts)
                continue

            # Other non-lead members: only notify if they actually had in-progress work affected by a room pause
            own_in_progress = [t for t in open_tasks if t.owner_id == mid and t.status == "in_progress"]
            if (m.resume_pending or own_in_progress) and clean_pause:
                parts = [
                    "[系统恢复说明]",
                    f"协作室曾因「{clean_pause}」暂停，现已恢复。",
                ]
                gap = _gap_hint(m)
                if gap:
                    parts.append(gap)
                parts.append("请承接既有进展与共享制品继续推进。")
                m.pending_recovery_note = "\n".join(parts)

    def _build_delta_prompt(
        self,
        member: MemberState,
        messages: List[CollabMessage],
        *,
        dynamic_blocks: Optional[Sequence[str]] = None,
    ) -> str:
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

        extra_blocks = (
            list(dynamic_blocks)
            if dynamic_blocks is not None
            else self._collect_member_dynamic_context(member)
        )
        for dyn in extra_blocks:
            if dyn and str(dyn).strip():
                blocks.append(str(dyn).strip())

        return "\n\n".join(blocks)

    @staticmethod
    def _classify_error(err: str) -> ErrorKind:
        low = err.lower()
        # Quota / usage-limit / billing / auth exhaustion must short-circuit as `global_config`
        # BEFORE checking generic "429" / "rate limit" so we never hammer exhausted accounts.
        if any(
            k in low
            for k in (
                "401",
                "402",
                "403",
                "invalid api key",
                "authentication",
                "quota",
                "insufficient",
                "usage limit",
                "usage_limit_reached",
                "freeusagelimit",
                "resource has been exhausted",
                "resource_exhausted",
                "billing",
                "payment required",
                "codex_quota_exceeded",
                "无可用已启用账号",
                "额度",
                "配额",
            )
        ):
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
            member.retry_attempts = 0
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

        # task_blocked or retries exhausted: preserve undelivered context on lead or transient-exhausted failures
        # so Boss clicking "继续" or interjecting recovers cleanly without losing peer reports!
        if mid == self.spec.lead_id or err_kind == "transient_infra":
            self.mail.requeue_front(mid, drained)
        safe_reason = _summarize_structured_reason(err_msg) or "上游模型或工具调用异常"
        member.claimed_messages = []
        member.status = "failed"
        member.last_error = err_msg[:300]
        member.last_wake_no = member.usage.wakes
        member.last_wake_outcome = f"[失败] {safe_reason}"
        self._emit("member.failed", actor_id=mid, data={"error": err_msg[:300], "kind": err_kind})

        if mid == self.spec.lead_id:
            self._pause_internal(f"主理人 {member.spec.name} 执行失败：{err_msg[:160]}")
            return

        # Wake lead with structured safe failure summary (never leak raw secrets/headers into lead prompt)
        # & unblock lead if it was waiting on this member
        lead = self.members.get(self.spec.lead_id)
        if lead is not None:
            if lead.wait and mid in lead.wait.pending:
                self._settle_waiters_for(mid, summary=member.last_wake_outcome, only_lead=True)
            self._enqueue_internal(
                CollabMessage(
                    id=new_id("msg"),
                    from_id=SYSTEM_ENDPOINT,
                    to_id=self.spec.lead_id,
                    content=f"成员 {member.spec.name}({mid}) 执行失败：{safe_reason}。请重新安排或调整方案。",
                    urgent=True,
                    kind="system",
                ),
                immediate=True,
            )

    def _compute_paused_blocking_members(self) -> List[Dict[str, Any]]:
        """Single source of truth for manually-paused members actively blocking remaining progress."""
        paused = [m for m in self.members.values() if m.paused_by_user]
        if not paused:
            return []
        waited_members: set[str] = set()
        waited_tasks: set[str] = set()
        for other in self.members.values():
            if other.wait and other.wait.pending:
                for target in other.wait.pending:
                    if target.startswith("task:"):
                        waited_tasks.add(target[len("task:") :])
                    else:
                        waited_members.add(target)
        open_owners = {
            t.owner_id
            for t in self.tasks.values()
            if t.status != "completed" and t.owner_id
        }
        waited_task_owners = {
            self.tasks[tid].owner_id
            for tid in waited_tasks
            if tid in self.tasks and self.tasks[tid].owner_id
        }
        blocking: List[Dict[str, Any]] = []
        for m in paused:
            mid = m.spec.agent_id
            reasons: List[str] = []
            if m.resume_pending:
                reasons.append("pending_resume")
            if self.mail.has_urgent(mid):
                reasons.append("urgent_mail")
            if mid == self.spec.lead_id:
                reasons.append("is_lead")
            if mid in waited_members or mid in waited_task_owners:
                reasons.append("waited_by_peer")
            if mid in open_owners:
                reasons.append("open_task")
            if reasons:
                blocking.append(
                    {
                        "agent_id": mid,
                        "name": m.spec.name,
                        "reasons": reasons,
                    }
                )
        return blocking

    def _user_paused_blocking_members(self) -> List[MemberState]:
        """Return manually-paused MemberState list actively holding up remaining room progress."""
        ids = {item["agent_id"] for item in self._compute_paused_blocking_members()}
        return [self.members[mid] for mid in ids if mid in self.members]

    def _collect_stalled_active_members(self, now: Optional[float] = None) -> List[Dict[str, Any]]:
        """Identify active running members with prolonged no-progress silence (excluding approval waits)."""
        if self.phase != "running" or self._no_progress_warn_seconds <= 0:
            return []
        ts_now = time.time() if now is None else now
        stalled: List[Dict[str, Any]] = []
        for mid in list(self._active_tasks.keys()):
            member = self.members.get(mid)
            act = self._member_active_wake.get(mid)
            if member is None or act is None or member.status != "running":
                continue
            if act.get("in_approval"):
                continue
            last_prog = float(act.get("last_progress_at") or act.get("started_at") or ts_now)
            idle_sec = max(0.0, ts_now - last_prog)
            if idle_sec < self._no_progress_warn_seconds:
                continue
            tool_starts = act.get("tool_starts") or {}
            tool_names_map = act.get("tool_names") or {}
            pending_cnt = len(tool_starts)
            pending_names = [str(tool_names_map.get(tid) or "工具") for tid in list(tool_starts.keys())[:3]]
            has_text = bool(act.get("text_len", 0) > 0)
            idle_int = int(idle_sec)
            idle_label = (
                f"{idle_int // 60} 分钟"
                if idle_int >= 60 and idle_int % 60 < 10
                else (f"{idle_int // 60} 分 {idle_int % 60} 秒" if idle_int >= 60 else f"{idle_int} 秒")
            )
            if has_text and pending_cnt > 0:
                reason = f"正文已输出，仍有 {pending_cnt} 个外部工具未结束，已连续 {idle_label} 无新增进度"
            elif pending_cnt > 0:
                reason = f"仍有 {pending_cnt} 个外部工具未结束，已连续 {idle_label} 无新增进度"
            else:
                reason = f"已连续 {idle_label} 无新增输出或工具进度"
            stalled.append(
                {
                    "agent_id": mid,
                    "name": member.spec.name,
                    "wake": int(act.get("wake") or member.usage.wakes or 1),
                    "stall_generation": int(act.get("stall_generation") or 0),
                    "idle_seconds": idle_int,
                    "pending_tools_count": pending_cnt,
                    "pending_tool_names": pending_names,
                    "has_text_output": has_text,
                    "reason": reason,
                }
            )
        return stalled

    def _demote_satisfied_inflight_nudges(
        self,
        member_id: str,
        *,
        wake_ts: float,
        sent_to: set[str],
        reported_task_ids: Sequence[str],
        written_arts: Sequence[str],
    ) -> int:
        """Demote in-flight execution nudges already satisfied by the deliverable just submitted in this wake.

        Strictly structural (zero keyword guessing):
        - Never touches user interjections, review/critique requests, or messages attaching new artifacts.
        - Demotes urgent=False (message stays preserved in mailbox) only when an in-flight execution nudge
          from a recipient we just delivered to was satisfied by tasks submitted/completed AFTER msg.timestamp.
        """
        if not sent_to or not reported_task_ids:
            return 0
        delivered_task_ts: Dict[str, float] = {}
        for tid in reported_task_ids:
            t_item = self.tasks.get(tid)
            if t_item is None:
                continue
            if t_item.status == "completed" or t_item.review_state == "pending_review":
                ts_val = float(t_item.submitted_at or t_item.updated_at or 0.0)
                if ts_val >= wake_ts:
                    delivered_task_ts[tid] = ts_val
        if not delivered_task_ts:
            return 0

        has_other_unsubmitted_open = any(
            t.owner_id == member_id
            and t.id not in delivered_task_ts
            and t.status != "completed"
            and t.review_state != "pending_review"
            for t in self.tasks.values()
        )
        max_delivery_ts = max(delivered_task_ts.values())
        formal_arts = [a for a in written_arts if not _is_supplemental_reply_artifact(a)]

        def _is_satisfied_nudge(msg: CollabMessage) -> bool:
            # Strictly require explicit structured `purpose="nudge"` + `task_ids` so genuine new
            # execution requirements (`purpose="execute"` or untyped), review requests, and boss
            # interjections can NEVER be silently suppressed as stale nudges.
            if msg.from_id == USER_ENDPOINT or msg.kind == "user":
                return False
            if msg.purpose != "nudge":
                return False
            if msg.from_id not in sent_to:
                return False
            if msg.artifact_refs:
                return False
            if not msg.task_ids:
                return False
            if msg.timestamp < wake_ts:
                return False
            return all(
                tid in delivered_task_ts and delivered_task_ts[tid] >= msg.timestamp
                for tid in msg.task_ids
            )

        return self.mail.demote_matching_urgent(member_id, _is_satisfied_nudge)

    def _handle_room_quiescent(self) -> bool:
        """Called when 0 tasks are active and 0 urgent messages are pending."""
        if self.phase != "running":
            return False

        # First check if any waiter is waiting on already-idle peers or already-completed tasks
        reconciled = self._reconcile_already_settled_waiters()
        if reconciled:
            return True

        # Remaining work is intentionally held by manually-paused member(s): wait quietly for
        # the boss to resume them without breaking lead's wait or emitting a false stall alarm.
        if self._user_paused_blocking_members():
            self.budget.pause_clock()
            return False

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

        # Recovery exhausted: cleanly pause & surface accurate cause (never mask failed lead as "all idle"!)
        if lead is not None and lead.status == "failed":
            lead_err = (lead.last_error or "执行异常")[:160]
            reason = f"主理人 {lead.spec.name} 执行失败（{lead_err}），点击「继续」或发送指示可重试恢复。"
        else:
            failed_members = [m for m in self.members.values() if m.status == "failed"]
            if failed_members:
                names_failed = "、".join(m.spec.name for m in failed_members)
                sample_err = (failed_members[0].last_error or "执行异常")[:140]
                reason = f"成员 {names_failed} 执行失败（{sample_err}），协作暂停等待你的指示。"
            else:
                reason = "全员已空闲或相互等待，协作暂停等待你的指示。"
        self._pause_internal(reason)
        self._emit("runtime.stalled", data={"detail": reason, "recovery": False})
        self._persist_state()
        return True

    def _enqueue_internal(
        self,
        msg: CollabMessage,
        *,
        immediate: bool = False,
        wake: bool = True,
    ) -> None:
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
        if wake:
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
        task_ids: Optional[List[str]] = None,
        purpose: Optional[str] = None,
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
        clean_task_ids: List[str] = []
        for raw_tid in (task_ids or []):
            s = str(raw_tid or "").strip()
            if s.startswith("task:"):
                s = s[len("task:") :].strip()
            if s and s not in clean_task_ids:
                clean_task_ids.append(s)
        clean_purpose = str(purpose or "").strip().lower() or None
        if clean_purpose not in ("execute", "review", "info", "nudge"):
            clean_purpose = None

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
                task_ids=clean_task_ids,
                purpose=clean_purpose,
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
        event_data: Dict[str, Any] = {
            "to": delivered_ids,
            "urgent": effective_urgent,
            "preview": text[:240],
            "content": text,
            "artifact_refs": clean_refs,
        }
        if clean_task_ids:
            event_data["task_ids"] = clean_task_ids
        if clean_purpose:
            event_data["purpose"] = clean_purpose
        self._emit(
            "message.sent",
            actor_id=actor_id,
            data=event_data,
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

    def _auto_start_acp_tasks(self, member_id: str, drained: Sequence[CollabMessage]) -> None:
        """Move unambiguous unblocked open task(s) of an external ACP member into `in_progress` at wake start.

        Strict no-guess contract (zero natural-language negation regex):
        1) If incoming messages carry explicit structured `task_ids` / `purpose`, obey them strictly
           (messages marked `purpose='review'` or `'info'` NEVER start open tasks).
        2) Otherwise (unstructured wake): NEVER auto-start a new open task if the member already has
           an active/pending-review task (e.g. waking to review T01 must never auto-start T02) OR
           if the member has multiple open unblocked tasks. Only auto-start when there is strictly
           1 open unblocked task AND zero in-progress/pending-review tasks on this member.
        Keeps `_wake_progress_flag` untouched so stagnant/failed wakes are not miscounted as real progress.
        """
        member = self.members.get(member_id)
        if member is None or member.spec.runtime_type != "acp":
            return
        open_unblocked = [
            t
            for t in self.tasks.values()
            if t.owner_id == member_id
            and t.status == "open"
            and all(dep in self.tasks and self.tasks[dep].status == "completed" for dep in t.depends_on)
        ]
        if not open_unblocked:
            return

        has_structured_directive = any(
            bool(getattr(m, "task_ids", None)) or bool(getattr(m, "purpose", None))
            for m in drained
        )
        if has_structured_directive:
            explicit_exec_ids: set[str] = set()
            for m in drained:
                purp = (getattr(m, "purpose", None) or "").strip().lower()
                if purp in ("review", "info"):
                    continue
                for tid in (getattr(m, "task_ids", None) or []):
                    explicit_exec_ids.add(str(tid).strip())
            targets = [t for t in open_unblocked if t.id in explicit_exec_ids]
        else:
            has_active_or_pending = any(
                t.owner_id == member_id and t.status == "in_progress"
                for t in self.tasks.values()
            )
            if has_active_or_pending or len(open_unblocked) != 1:
                targets = []
            else:
                targets = open_unblocked
        if not targets:
            return
        now = time.time()
        for item in targets:
            item.status = "in_progress"
            item.updated_at = now
            self._board_seq += 1
            action_txt = f"正在处理 {item.id}「{item.title}」"[:120]
            self._member_last_action[member_id] = action_txt
            self.current_round.latest_actions[member_id] = action_txt
            member.note = action_txt
            self._emit(
                "task.claimed",
                actor_id=member_id,
                data={
                    "task_id": item.id,
                    "title": item.title,
                    "status": item.status,
                    "note": item.note,
                    "previous_owner_id": member_id,
                    "new_owner_id": member_id,
                    "takeover_by_lead": False,
                    "auto_started": True,
                    "reason": "",
                    "board_seq": self._board_seq,
                },
            )

    def mark_task_pending_review(
        self,
        actor_id: str,
        task_id: str,
        *,
        note: str = "",
        artifact_refs: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        """Mark a member's active task as submitted and awaiting Lead acceptance (without auto-completing)."""
        actor = self.members.get(actor_id)
        if actor is None:
            raise MailboxError(f"Unknown member: {actor_id}")
        tid = str(task_id or "").strip()
        item = self.tasks.get(tid)
        if not item:
            raise ValueError(f"Task not found: {tid!r}")
        if item.status == "completed":
            return {"ok": True, "task": item.to_dict()}
        if item.owner_id and item.owner_id != actor_id and not actor.spec.is_lead:
            owner_name = self.members[item.owner_id].spec.name if item.owner_id in self.members else item.owner_id
            raise PermissionErrorCollab(
                f"任务 {tid}({item.title}) 当前由 {owner_name}({item.owner_id}) 负责，无法代为提交待验收。"
            )
        now = time.time()
        if not item.owner_id:
            item.owner_id = actor_id
        item.status = "in_progress"
        item.review_state = "pending_review"
        item.submitted_at = now
        if note:
            item.note = str(note).strip()
        valid_refs = [
            str(r).strip()
            for r in (artifact_refs or [])
            if str(r).strip() and str(r).strip() in self.artifacts
        ]
        if valid_refs:
            item.artifact_refs = list(dict.fromkeys([*item.artifact_refs, *valid_refs]))
            for ref in item.artifact_refs:
                if ref in self.artifacts:
                    item.artifact_versions[ref] = self.artifacts[ref].version
        item.updated_at = now
        self._board_seq += 1
        self._wake_progress_flag[actor_id] = True
        art_tag = f" · {', '.join(valid_refs)}" if valid_refs else ""
        self._record_member_action(actor_id, f"已提交 {tid}「{item.title}」待验收{art_tag}")
        self._emit(
            "task.submitted",
            actor_id=actor_id,
            data={
                "task_id": tid,
                "title": item.title,
                "owner_id": item.owner_id,
                "status": item.status,
                "review_state": item.review_state,
                "submitted_at": item.submitted_at,
                "note": item.note,
                "artifact_refs": list(item.artifact_refs),
                "artifact_versions": dict(item.artifact_versions),
                "board_seq": self._board_seq,
            },
        )
        self._persist_state()
        return {"ok": True, "task": item.to_dict()}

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
                round_index=self.current_round_index,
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
                    "description": item.description,
                    "note": item.note,
                    "status": item.status,
                    "owner_id": item.owner_id,
                    "depends_on": list(item.depends_on),
                    "required": item.required,
                    "board_seq": self._board_seq,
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
            if takeover_by_lead:
                item.review_state = None
                item.submitted_at = None
            if note:
                item.note = str(note).strip()
            elif takeover_by_lead and takeover_reason:
                item.note = takeover_reason
            item.updated_at = now
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            self.record_wake_reported_tasks(actor_id, [tid])
            action_label = f"接管 {tid}「{item.title}」" if takeover_by_lead else f"正在处理 {tid}「{item.title}」"
            self._record_member_action(actor_id, action_label)
            self._emit(
                "task.claimed",
                actor_id=actor_id,
                data={
                    "task_id": tid,
                    "title": item.title,
                    "status": item.status,
                    "note": item.note,
                    "previous_owner_id": prev_owner,
                    "new_owner_id": actor_id,
                    "takeover_by_lead": takeover_by_lead,
                    "reason": takeover_reason if takeover_by_lead else "",
                    "board_seq": self._board_seq,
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
            owner_has_submitted = bool(
                item.review_state == "pending_review"
                or item.submitted_at is not None
                or any(
                    ref in self.artifacts and self.artifacts[ref].owner_id == original_owner
                    for ref in item.artifact_refs
                )
            )
            accepted_by_lead = bool(completed_by_lead and owner_has_submitted)
            item.status = "completed"
            if not item.owner_id:
                item.owner_id = actor_id
            item.completed_by = actor_id
            if completed_by_lead:
                item.review_state = "accepted" if accepted_by_lead else "takeover"
            else:
                item.review_state = None
            if note:
                item.note = str(note).strip()
            item.updated_at = now
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            self.record_wake_reported_tasks(actor_id, [tid])
            art_tag = f" · {', '.join(item.artifact_refs)}" if item.artifact_refs else ""
            if accepted_by_lead:
                action_verb = "已验收"
            elif completed_by_lead:
                action_verb = "代结单"
            else:
                action_verb = "已完成"
            self._record_member_action(actor_id, f"{action_verb} {tid}「{item.title}」{art_tag}")
            self._emit(
                "task.completed",
                actor_id=actor_id,
                data={
                    "task_id": tid,
                    "title": item.title,
                    "owner_id": item.owner_id,
                    "note": item.note,
                    "artifact_refs": list(item.artifact_refs),
                    "artifact_versions": dict(item.artifact_versions),
                    "auto_attached_artifacts": list(auto_attached),
                    "completed_by_lead": completed_by_lead,
                    "accepted_by_lead": accepted_by_lead,
                    "review_state": item.review_state,
                    "original_owner_id": original_owner,
                    "board_seq": self._board_seq,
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
            item.review_state = None
            item.submitted_at = None
            reason = str(note or description or "需要补充修订").strip()
            item.note = reason
            item.updated_at = now
            self._board_seq += 1
            self._wake_progress_flag[actor_id] = True
            self.record_wake_reported_tasks(actor_id, [tid])
            self._emit(
                "task.reopened",
                actor_id=actor_id,
                data={
                    "task_id": tid,
                    "title": item.title,
                    "owner_id": item.owner_id,
                    "reason": reason,
                    "board_seq": self._board_seq,
                },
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
                data={**meta.to_dict(), "board_seq": self._board_seq},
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
                        {"target": tgt, "summary": self._resolve_peer_wait_outcome(peer)[:400]}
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
        task_id: Optional[str] = None,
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

        resolved_task_id: Optional[str] = None
        if task_id:
            cand = str(task_id).strip()
            if cand.startswith("task:"):
                cand = cand[len("task:") :]
            if cand in self.tasks:
                resolved_task_id = cand
        else:
            # Auto-bind only when the asker has a single unambiguous active task
            active_owned = [
                t.id
                for t in self.tasks.values()
                if t.owner_id == actor_id and t.status in ("in_progress", "blocked")
            ]
            if len(active_owned) == 1:
                resolved_task_id = active_owned[0]

        decision = PendingDecision(
            id=new_id("dec"),
            asked_by=actor_id,
            question=clean_q,
            options=clean_opts,
            task_id=resolved_task_id,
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

        formal_deliverables = [
            a for a in clean_deliverables if not _is_supplemental_reply_artifact(a)
        ]
        demoted_process_artifacts = [
            a for a in clean_deliverables if _is_supplemental_reply_artifact(a)
        ]

        self.final_summary = clean_summary
        self.deliverable_artifacts = formal_deliverables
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
        resp: Dict[str, Any] = {
            "ok": True,
            "accepted": True,
            "phase": "completed",
            "completion_kind": self.completion_kind,
            "incomplete_required_tasks": list(self.incomplete_required_tasks),
        }
        if demoted_process_artifacts:
            resp["demoted_process_artifacts"] = demoted_process_artifacts
        return resp

    # ─── Wait Settlement Helpers ───

    @staticmethod
    def _resolve_peer_wait_outcome(peer: MemberState) -> str:
        """Unified outcome reader for all wait-settlement paths.

        Guards against stale replay across BOTH silent ([[NO_REPLY]]) wakes AND
        failed wakes by verifying `last_wake_no == usage.wakes`.
        """
        if peer.last_wake_no == peer.usage.wakes and peer.last_wake_outcome is not None:
            return peer.last_wake_outcome
        if peer.status == "failed":
            safe = _summarize_structured_reason(peer.last_error) or "上游模型或工具调用异常"
            return f"[失败] {safe}"
        if peer.usage.wakes > 0 and peer.last_wake_no != peer.usage.wakes:
            return "（本轮无可用结论）"
        return peer.note or "已待命"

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
                        and peer.status in ("idle", "failed")
                        and not self.mail.has_urgent(dep)
                    ):
                        settled_any |= self._settle_waiters_for(
                            dep,
                            summary=self._resolve_peer_wait_outcome(peer),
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
        add_wall_seconds: Optional[int] = None,
        add_wakes: Optional[int] = None,
        unlimited_budget: bool = False,
        unlimited_tokens: bool = False,
    ) -> None:
        """Apply ONLY explicitly user-authorized limit increases (zero implicit auto-topup)."""
        now = time.time()
        elapsed = self.budget.elapsed_seconds(now)
        changed = False
        if unlimited_budget:
            exhausted_before = self.budget.exhausted_limits(now)
            self.budget.limits.max_budget_tokens = 0
            self.budget.limits.max_wall_seconds = 0
            # Keep max_wakes livelock safeguard intact unless wakes itself was exhausted
            # (in which case extend wakes by +80 instead of dropping the safety net completely).
            if "wakes" in exhausted_before and self.budget.limits.max_wakes > 0:
                base_wakes = max(self.budget.total.wakes, self.budget.limits.max_wakes)
                self.budget.limits.max_wakes = base_wakes + 80
            self.budget.exhausted_reason = None
            self.budget.warn_emitted = False
            self.budget.evaluate(now)
            return

        if unlimited_tokens:
            self.budget.limits.max_budget_tokens = 0
            self.budget.warn_emitted = False
            changed = True
        if add_budget_tokens is not None and add_budget_tokens > 0:
            base = max(self.budget.total.budget_tokens, self.budget.limits.max_budget_tokens)
            self.budget.limits.max_budget_tokens = base + int(add_budget_tokens)
            self.budget.warn_emitted = False
            changed = True

        if add_wakes is not None and add_wakes > 0:
            base_wakes = max(self.budget.total.wakes, self.budget.limits.max_wakes)
            self.budget.limits.max_wakes = base_wakes + int(add_wakes)
            self.budget.warn_emitted = False
            changed = True

        if add_wall_seconds is not None and add_wall_seconds > 0:
            base_wall = max(int(elapsed), self.budget.limits.max_wall_seconds)
            self.budget.limits.max_wall_seconds = base_wall + int(add_wall_seconds)
            changed = True

        if changed:
            self.budget.exhausted_reason = None
            # Re-evaluate immediately so another unlifted cap (e.g. wakes or wall-time) remains enforced!
            self.budget.evaluate(now)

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
        add_wall_seconds: Optional[int] = None,
        add_wakes: Optional[int] = None,
        unlimited_budget: bool = False,
        unlimited_tokens: bool = False,
    ) -> Dict[str, Any]:
        if self.phase not in ("paused", "failed"):
            return {
                "ok": False,
                "resumed": False,
                "budget_exhausted": False,
                "phase": self.phase,
                "pause_reason": self.pause_reason,
            }
        now = time.time()
        # Apply ONLY explicitly authorized top-ups and check if any limit is still exhausted BEFORE resuming.
        budget_snap = self.budget.to_dict()
        self._lift_exhausted_limits(
            add_budget_tokens=add_budget_tokens,
            add_wall_seconds=add_wall_seconds,
            add_wakes=add_wakes,
            unlimited_budget=unlimited_budget,
            unlimited_tokens=unlimited_tokens,
        )
        if self.budget.is_exhausted:
            exhausted_msg = self.budget.exhausted_reason or self.pause_reason or "预算或运行上限已达限制"
            self.budget = BudgetTracker.from_dict(
                budget_snap,
                self.spec.limits,
                is_running=(budget_snap.get("active_since") is not None),
            )
            return {
                "ok": False,
                "resumed": False,
                "budget_exhausted": True,
                "exhausted_limits": self.budget.exhausted_limits(now),
                "phase": self.phase,
                "pause_reason": exhausted_msg,
            }

        prev_pause_reason = self.pause_reason
        prev_phase = self.phase
        failed_members = {
            mid: m.last_error or "上次执行失败"
            for mid, m in self.members.items()
            if m.status == "failed" or m.last_error
        }
        self._prepare_recovery_notes_on_resume(
            prev_pause_reason=prev_pause_reason,
            prev_phase=prev_phase,
            failed_members=failed_members,
            event_ts=now,
        )
        if self.completion_kind is not None:
            # Transitioning out of a post-completion budget-paused follow-up starts a fresh round cleanly
            self.completion_kind = None
            self.incomplete_required_tasks = []
            for mid_c, m_c in self.members.items():
                m_c.note = ""
                self._member_last_action.pop(mid_c, None)
        self.phase = "running"
        self.pause_reason = None
        self._deadlock_wakeups = 0
        self._terminal_closed = False
        self._finished_event.clear()
        self.budget.resume_clock(now)
        for mid, m in self.members.items():
            if m.claimed_messages and mid not in self._active_tasks:
                self.mail.requeue_front(mid, m.claimed_messages)
                m.claimed_messages = []
            if not m.paused_by_user and mid not in self._active_tasks:
                was_failed = m.status == "failed"
                if m.status in ("paused", "running", "idle", "failed"):
                    m.retry_attempts = 0
                    m.last_error = None
                    if was_failed:
                        m.status = "idle"
                self._consume_resume_pending(mid)
                if was_failed and mid == self.spec.lead_id and not self.mail.has_urgent(mid):
                    # Rescue legacy failed-lead runs whose drained inbox was previously dropped
                    self.mail.enqueue(
                        CollabMessage(
                            id=new_id("msg"),
                            from_id=SYSTEM_ENDPOINT,
                            to_id=mid,
                            content="老板已点击「继续」恢复协作。请检查当前任务板与已有制品进展，继续推进并收口交付。",
                            urgent=True,
                            kind="system",
                            transient=True,
                        )
                    )
                if m.status in ("paused", "running", "idle", "failed"):
                    m.status = "queued" if self.mail.has_urgent(mid) else "idle"
                    if m.status == "queued":
                        self._coalesce_ready_at[mid] = 0.0
        resume_data: Dict[str, Any] = {}
        if add_budget_tokens is not None and add_budget_tokens > 0:
            resume_data["add_budget_tokens"] = int(add_budget_tokens)
        if add_wall_seconds is not None and add_wall_seconds > 0:
            resume_data["add_wall_seconds"] = int(add_wall_seconds)
        if add_wakes is not None and add_wakes > 0:
            resume_data["add_wakes"] = int(add_wakes)
        if unlimited_budget:
            resume_data["unlimited_budget"] = True
        if unlimited_tokens:
            resume_data["unlimited_tokens"] = True
        self._emit("run.resumed", actor_id=USER_ENDPOINT, data=resume_data)
        self._persist_state()
        self._wakeup_event.set()
        self.ensure_background_loop()
        return {
            "ok": True,
            "resumed": True,
            "budget_exhausted": False,
            "phase": self.phase,
            "pause_reason": None,
        }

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

    def pause_member(self, member_id: str, *, save_draft: bool = False) -> MemberState:
        mid = self.resolve_member_id(member_id)
        member = self.members[mid]
        member.paused_by_user = True
        member.status = "paused"
        if save_draft:
            self._save_draft_on_cancel.add(mid)
        ev = self._member_cancel.get(mid)
        if ev is not None:
            ev.set()
        self._emit("member.paused", actor_id=mid, data={"paused": True, **({"save_draft": True} if save_draft else {})})
        self._persist_state()
        return member

    def resume_member(self, member_id: str) -> MemberState:
        mid = self.resolve_member_id(member_id)
        member = self.members[mid]
        was_failed = member.status == "failed"
        prev_err = member.last_error
        if was_failed or prev_err:
            self._prepare_recovery_notes_on_resume(
                prev_pause_reason=None,
                prev_phase=self.phase,
                failed_members={mid: prev_err or "上次执行失败"},
                event_ts=time.time(),
                only_member_id=mid,
            )
        member.paused_by_user = False
        member.retry_attempts = 0
        member.last_error = None
        if self.phase == "running":
            self.budget.resume_clock()
            if mid not in self._active_tasks:
                if was_failed:
                    member.status = "idle"
                self._consume_resume_pending(mid)
                member.status = "queued" if self.mail.has_urgent(mid) else "idle"
                if member.status == "queued":
                    self._coalesce_ready_at[mid] = 0.0
        elif self.phase == "paused":
            member.status = "paused"
        else:
            member.status = "idle"
        self._emit("member.paused", actor_id=mid, data={"paused": False})
        self._persist_state()
        self._wakeup_event.set()
        return member

    def _capture_user_mutation_rollback(self) -> Dict[str, Any]:
        """Capture lightweight pre-mutation checkpoint (zero history copy) for atomic double-write rollback (P1-10A)."""
        return {
            "seq": self._seq,
            "updated_at": self.updated_at,
            "phase": self.phase,
            "pause_reason": self.pause_reason,
            "completion_kind": self.completion_kind,
            "incomplete_required_tasks": list(self.incomplete_required_tasks),
            "pending_decision": (
                PendingDecision.from_dict(self.pending_decision.to_dict())
                if self.pending_decision is not None
                else None
            ),
            "terminal_closed": self._terminal_closed,
            "finished_set": self._finished_event.is_set(),
            "budget": self.budget.to_dict(),
            "rounds": [RoundState.from_dict(r.to_dict()) for r in self.rounds],
            "member_last_action": dict(self._member_last_action),
            "event_ring": list(self._event_ring),
            "coalesce_ready_at": dict(self._coalesce_ready_at),
            "mail": self.mail.snapshot(),
            "members_meta": {
                mid: (
                    m.status,
                    m.note,
                    WaitState.from_dict(m.wait.to_dict()) if m.wait is not None else None,
                    m.resume_pending,
                    m.retry_attempts,
                    m.last_error,
                    m.pending_recovery_note,
                )
                for mid, m in self.members.items()
            },
            "last_event_persisted": self._last_event_persisted,
            "state_dirty": self._state_dirty,
        }

    def _restore_user_mutation_rollback(self, snap: Dict[str, Any]) -> None:
        """Atomically revert all in-memory side effects when both WAL and snapshot fail (P1-10A)."""
        self._seq = snap["seq"]
        self.updated_at = snap["updated_at"]
        self.phase = snap["phase"]
        self.pause_reason = snap["pause_reason"]
        self.completion_kind = snap["completion_kind"]
        self.incomplete_required_tasks = list(snap["incomplete_required_tasks"])
        self.pending_decision = snap["pending_decision"]
        self._terminal_closed = snap["terminal_closed"]
        if snap["finished_set"]:
            self._finished_event.set()
        else:
            self._finished_event.clear()
        budget_data = snap["budget"]
        self.budget = BudgetTracker.from_dict(
            budget_data,
            self.spec.limits,
            is_running=(budget_data.get("active_since") is not None),
        )
        self.rounds = snap["rounds"]
        self._member_last_action = dict(snap["member_last_action"])
        self._event_ring = deque(snap["event_ring"], maxlen=_RING_BUFFER_SIZE)
        self._coalesce_ready_at = dict(snap["coalesce_ready_at"])
        self.mail.hydrate(snap["mail"])
        for mid, (status, note, wait_obj, resume_pending, retry_attempts, last_error, pending_recovery_note) in snap["members_meta"].items():
            m = self.members.get(mid)
            if m is not None:
                m.status = status
                m.note = note
                m.wait = wait_obj
                m.resume_pending = resume_pending
                m.retry_attempts = retry_attempts
                m.last_error = last_error
                m.pending_recovery_note = pending_recovery_note
        self._last_event_persisted = snap["last_event_persisted"]
        self._state_dirty = snap["state_dirty"]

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

        rollback = self._capture_user_mutation_rollback()
        now = time.time()
        queued_while_paused = False

        for mid in resolved:
            is_urgent = (single_target is not None) or (mid == self.spec.lead_id)
            m = self.members[mid]
            if is_urgent and m.wait is not None:
                m.wait = None
            if (
                self.phase == "running"
                and is_urgent
                and not m.paused_by_user
                and m.status == "failed"
                and mid not in self._active_tasks
            ):
                prev_err = m.last_error
                self._prepare_recovery_notes_on_resume(
                    prev_pause_reason=None,
                    prev_phase="running",
                    failed_members={mid: prev_err or "上次执行失败"},
                    event_ts=now,
                    only_member_id=mid,
                )
                m.retry_attempts = 0
                m.last_error = None
                m.status = "idle"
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
                wake=False,
            )

        ev = self._emit(
            "user.interjected",
            actor_id=USER_ENDPOINT,
            data={"target_id": single_target, "content": text},
            fanout=False,
        )
        wal_persisted = self._last_event_persisted

        # Strictly decouple sending a message from authorizing resume / budget top-up:
        # - paused / failed: queue message for the next explicit resume without touching limits, pause_reason, or last_error!
        # - completed: open a new round ONLY if budget limits are not exhausted (never call _lift_exhausted_limits here).
        if self.phase in ("paused", "failed"):
            queued_while_paused = True
        elif self.phase == "completed":
            if self.budget.is_exhausted:
                self.phase = "paused"
                self.pause_reason = self.budget.exhausted_reason or "预算已达上限"
                self.budget.pause_clock(now)
                queued_while_paused = True
            else:
                self.completion_kind = None
                self.incomplete_required_tasks = []
                # Clear stale prior-round live status notes so the new round starts clean
                for mid, m in self.members.items():
                    m.note = ""
                    self._member_last_action.pop(mid, None)
                self.phase = "running"
                self.pause_reason = None
                self._deadlock_wakeups = 0
                self.budget.resume_clock(now)
                self._terminal_closed = False
                self._finished_event.clear()
                for mid, m in self.members.items():
                    if not m.paused_by_user and mid not in self._active_tasks:
                        if m.status in ("paused", "failed"):
                            m.retry_attempts = 0
                            m.last_error = None
                            if m.status == "failed":
                                m.status = "idle"
                        self._consume_resume_pending(mid)
                        if m.status in ("paused", "idle"):
                            m.status = "queued" if self.mail.has_urgent(mid) else "idle"
                            if m.status == "queued":
                                self._coalesce_ready_at[mid] = 0.0
        state_persisted = self._persist_state()
        if self.store is not None and not wal_persisted and not state_persisted:
            self._restore_user_mutation_rollback(rollback)
            raise RuntimeError("用户指令持久化失败（事件日志与状态快照均无法写入），请检查磁盘状态后重试。")
        self._fanout_raw(self._wire_event_dict(ev))
        if not queued_while_paused:
            if self.phase == "running" and any(
                not self.members[mid].paused_by_user and self.mail.has_urgent(mid)
                for mid in resolved
            ):
                self.budget.resume_clock(now)
            self._wakeup_event.set()
            self.ensure_background_loop()
        return {
            "ok": True,
            "target_id": single_target,
            "phase": self.phase,
            "queued_while_paused": queued_while_paused,
            "pause_reason": self.pause_reason,
            "state_persisted": state_persisted,
        }

    def answer_decision(self, answer: str, *, decision_id: Optional[str] = None) -> Dict[str, Any]:
        clean = str(answer or "").strip()
        if not clean:
            raise ValueError("answer must not be empty")
        dec = self.pending_decision
        if dec is None:
            raise ValueError("No pending decision to answer")
        if decision_id and dec.id != decision_id:
            raise ValueError(f"Decision ID mismatch: expected {dec.id}, got {decision_id}")

        rollback = self._capture_user_mutation_rollback()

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
                wake=False,
            )

        ev = self._emit(
            "user.decision_answered",
            actor_id=USER_ENDPOINT,
            data={"decision_id": dec.id, "asked_by": asker_id, "answer": clean},
            fanout=False,
        )
        wal_persisted = self._last_event_persisted
        state_persisted = self._persist_state()
        if self.store is not None and not wal_persisted and not state_persisted:
            self._restore_user_mutation_rollback(rollback)
            raise RuntimeError("拍板回复持久化失败（事件日志与状态快照均无法写入），请检查磁盘状态后重试。")
        self._fanout_raw(self._wire_event_dict(ev))
        self._wakeup_event.set()
        self.ensure_background_loop()
        return {
            "ok": True,
            "decision_id": dec.id,
            "phase": self.phase,
            "state_persisted": state_persisted,
        }
