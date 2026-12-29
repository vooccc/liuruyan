"""Autonomous collaboration runtime data models and port protocols.

Zero imports from FastAPI / LLMClient / Agent / SessionManager so the entire
scheduling kernel stays self-contained, fast to unit-test, and cleanly removable.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Literal, Optional, Protocol

RunPhase = Literal[
    "running",
    "paused",
    "waiting_user",
    "completed",
    "failed",
    "cancelled",
]

MemberStatus = Literal[
    "idle",
    "queued",
    "running",
    "waiting_peer",
    "waiting_user",
    "paused",
    "failed",
]

WaitMode = Literal["all", "any"]
TaskStatus = Literal["open", "in_progress", "completed", "blocked"]
CompletionKind = Literal["full", "partial"]
MessageKind = Literal["peer", "user", "system", "handoff"]
ErrorKind = Literal["global_config", "transient_infra", "task_blocked"]

USER_ENDPOINT = "user"
SYSTEM_ENDPOINT = "system"


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


@dataclass
class BudgetLimits:
    """Hard and soft guardrails protecting cost, latency, and livelock."""

    max_budget_tokens: int = 1_500_000  # KV-weighted tokens (0 = unlimited)
    warn_ratio: float = 0.8
    max_wakes: int = 80                # total member wakes across run (0 = unlimited)
    max_concurrent: int = 3            # max concurrent member LLM wakes
    max_wall_seconds: int = 1800       # total active wall clock budget (0 = unlimited)
    coalesce_ms: int = 350             # short debounce window to batch burst messages
    max_deadlock_wakeups: int = 1      # recovery nudges to lead when room stalls
    max_consecutive_stagnant_wakes: int = 4  # wakes with no send/task/artifact progress

    def to_dict(self) -> Dict[str, Any]:
        return {
            "max_budget_tokens": self.max_budget_tokens,
            "warn_ratio": self.warn_ratio,
            "max_wakes": self.max_wakes,
            "max_concurrent": self.max_concurrent,
            "max_wall_seconds": self.max_wall_seconds,
            "coalesce_ms": self.coalesce_ms,
            "max_deadlock_wakeups": self.max_deadlock_wakeups,
            "max_consecutive_stagnant_wakes": self.max_consecutive_stagnant_wakes,
        }

    @classmethod
    def from_dict(cls, data: Optional[Dict[str, Any]]) -> "BudgetLimits":
        if not isinstance(data, dict):
            return cls()
        return cls(
            max_budget_tokens=int(data.get("max_budget_tokens", 1_500_000)),
            warn_ratio=float(data.get("warn_ratio", 0.8)),
            max_wakes=int(data.get("max_wakes", 80)),
            max_concurrent=max(1, int(data.get("max_concurrent", 3))),
            max_wall_seconds=int(data.get("max_wall_seconds", 1800)),
            coalesce_ms=max(0, int(data.get("coalesce_ms", 350))),
            max_deadlock_wakeups=max(0, int(data.get("max_deadlock_wakeups", 1))),
            max_consecutive_stagnant_wakes=max(
                1, int(data.get("max_consecutive_stagnant_wakes", 4))
            ),
        )


@dataclass
class UsageCounters:
    """Exact token usage plus KV-cache-weighted budget accounting."""

    input_tokens: int = 0
    cached_input_tokens: int = 0
    output_tokens: int = 0
    wakes: int = 0

    def add(
        self,
        *,
        input_tokens: int = 0,
        cached_input_tokens: int = 0,
        output_tokens: int = 0,
        wakes: int = 0,
    ) -> None:
        self.input_tokens += max(0, int(input_tokens))
        self.cached_input_tokens += max(0, int(cached_input_tokens))
        self.output_tokens += max(0, int(output_tokens))
        self.wakes += max(0, int(wakes))

    @property
    def uncached_input_tokens(self) -> int:
        return max(0, self.input_tokens - self.cached_input_tokens)

    @property
    def budget_tokens(self) -> int:
        """Cached prompt prefixes are discounted at 0.2x, matching cloud billing."""
        return (
            self.uncached_input_tokens
            + int(round(self.cached_input_tokens * 0.2))
            + self.output_tokens
        )

    @property
    def total_tokens(self) -> int:
        return self.input_tokens + self.output_tokens

    @property
    def cache_hit_rate(self) -> float:
        if self.input_tokens <= 0:
            return 0.0
        return round(min(1.0, self.cached_input_tokens / self.input_tokens), 4)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "input_tokens": self.input_tokens,
            "cached_input_tokens": self.cached_input_tokens,
            "output_tokens": self.output_tokens,
            "total_tokens": self.total_tokens,
            "budget_tokens": self.budget_tokens,
            "cache_hit_rate": self.cache_hit_rate,
            "wakes": self.wakes,
        }

    @classmethod
    def from_dict(cls, data: Optional[Dict[str, Any]]) -> "UsageCounters":
        if not isinstance(data, dict):
            return cls()
        return cls(
            input_tokens=int(data.get("input_tokens", 0)),
            cached_input_tokens=int(data.get("cached_input_tokens", 0)),
            output_tokens=int(data.get("output_tokens", 0)),
            wakes=int(data.get("wakes", 0)),
        )


@dataclass
class CollabMessage:
    """Directed message stored in a member mailbox."""

    id: str
    from_id: str
    to_id: str
    content: str
    urgent: bool = True
    kind: MessageKind = "peer"
    artifact_refs: List[str] = field(default_factory=list)
    timestamp: float = field(default_factory=time.time)
    transient: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "from_id": self.from_id,
            "to_id": self.to_id,
            "content": self.content,
            "urgent": self.urgent,
            "kind": self.kind,
            "artifact_refs": list(self.artifact_refs),
            "timestamp": self.timestamp,
            "transient": self.transient,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "CollabMessage":
        return cls(
            id=str(data["id"]),
            from_id=str(data["from_id"]),
            to_id=str(data["to_id"]),
            content=str(data.get("content", "")),
            urgent=bool(data.get("urgent", True)),
            kind=data.get("kind", "peer"),
            artifact_refs=[str(x) for x in (data.get("artifact_refs") or [])],
            timestamp=float(data.get("timestamp", time.time())),
            transient=bool(data.get("transient", False)),
        )


@dataclass
class WaitState:
    """Tracks what peers or tasks a sleeping member is waiting on."""

    targets: List[str]        # canonical targets: agent_id or "task:<task_id>"
    pending: List[str]        # remaining unsettled targets
    mode: WaitMode = "all"
    reason: str = ""
    created_at: float = field(default_factory=time.time)
    settled_summaries: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "targets": list(self.targets),
            "pending": list(self.pending),
            "mode": self.mode,
            "reason": self.reason,
            "created_at": self.created_at,
            "settled_summaries": list(self.settled_summaries),
        }

    @classmethod
    def from_dict(cls, data: Optional[Dict[str, Any]]) -> Optional["WaitState"]:
        if not isinstance(data, dict):
            return None
        return cls(
            targets=[str(x) for x in (data.get("targets") or [])],
            pending=[str(x) for x in (data.get("pending") or [])],
            mode="any" if data.get("mode") == "any" else "all",
            reason=str(data.get("reason", "")),
            created_at=float(data.get("created_at", time.time())),
            settled_summaries=[str(x) for x in (data.get("settled_summaries") or [])],
        )


@dataclass
class MemberSpec:
    """Static definition of a participant in an autonomous collaboration run."""

    agent_id: str
    name: str
    role: str = ""
    instruction: str = ""
    model: Optional[str] = None
    is_lead: bool = False
    can_ask_user: bool = False
    contacts: Optional[List[str]] = None
    runtime_type: str = "native"  # "native" | "acp"
    engine_id: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "agent_id": self.agent_id,
            "name": self.name,
            "role": self.role,
            "instruction": self.instruction,
            "model": self.model,
            "is_lead": self.is_lead,
            "can_ask_user": self.can_ask_user,
            "contacts": list(self.contacts) if self.contacts is not None else None,
        }
        if self.runtime_type and self.runtime_type != "native":
            out["runtime_type"] = self.runtime_type
        if self.engine_id:
            out["engine_id"] = self.engine_id
        return out

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "MemberSpec":
        raw_contacts = data.get("contacts")
        return cls(
            agent_id=str(data["agent_id"]),
            name=str(data.get("name") or data["agent_id"]),
            role=str(data.get("role") or ""),
            instruction=str(data.get("instruction") or ""),
            model=data.get("model"),
            is_lead=bool(data.get("is_lead", False)),
            can_ask_user=bool(data.get("can_ask_user", False)),
            contacts=[str(x) for x in raw_contacts] if isinstance(raw_contacts, list) else None,
            runtime_type=str(data.get("runtime_type") or "native"),
            engine_id=str(data["engine_id"]) if data.get("engine_id") else None,
        )


@dataclass
class MemberState:
    """Mutable per-member runtime state with strictly append-only LLM history."""

    spec: MemberSpec
    status: MemberStatus = "idle"
    note: str = ""
    last_reply: Optional[str] = None
    last_error: Optional[str] = None
    history: List[Dict[str, Any]] = field(default_factory=list)
    claimed_messages: List[CollabMessage] = field(default_factory=list)
    wait: Optional[WaitState] = None
    paused_by_user: bool = False
    stagnant_wakes: int = 0
    retry_attempts: int = 0
    usage: UsageCounters = field(default_factory=UsageCounters)
    last_active_at: float = field(default_factory=time.time)
    last_board_seq_seen: int = 0
    revision: int = 0
    read_artifact_versions: Dict[str, int] = field(default_factory=dict)
    resume_pending: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "spec": self.spec.to_dict(),
            "status": self.status,
            "note": self.note,
            "last_reply": self.last_reply,
            "last_error": self.last_error,
            "history": self.history,
            "claimed_messages": [m.to_dict() for m in self.claimed_messages],
            "wait": self.wait.to_dict() if self.wait else None,
            "paused_by_user": self.paused_by_user,
            "stagnant_wakes": self.stagnant_wakes,
            "retry_attempts": self.retry_attempts,
            "usage": self.usage.to_dict(),
            "last_active_at": self.last_active_at,
            "last_board_seq_seen": self.last_board_seq_seen,
            "revision": self.revision,
            "read_artifact_versions": dict(self.read_artifact_versions),
            "resume_pending": self.resume_pending,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "MemberState":
        raw_versions = data.get("read_artifact_versions")
        read_versions: Dict[str, int] = {}
        if isinstance(raw_versions, dict):
            for k, v in raw_versions.items():
                try:
                    read_versions[str(k)] = int(v)
                except (TypeError, ValueError):
                    continue
        return cls(
            spec=MemberSpec.from_dict(data["spec"]),
            status=data.get("status", "idle"),
            note=str(data.get("note") or ""),
            last_reply=data.get("last_reply"),
            last_error=data.get("last_error"),
            history=list(data.get("history") or []),
            claimed_messages=[
                CollabMessage.from_dict(m) for m in (data.get("claimed_messages") or [])
            ],
            wait=WaitState.from_dict(data.get("wait")),
            paused_by_user=bool(data.get("paused_by_user", False)),
            stagnant_wakes=int(data.get("stagnant_wakes", 0)),
            retry_attempts=int(data.get("retry_attempts", 0)),
            usage=UsageCounters.from_dict(data.get("usage")),
            last_active_at=float(data.get("last_active_at", time.time())),
            last_board_seq_seen=int(data.get("last_board_seq_seen", 0)),
            revision=int(data.get("revision", 0)),
            read_artifact_versions=read_versions,
            resume_pending=bool(data.get("resume_pending", False)),
        )


@dataclass
class TaskItem:
    """Structured work item on the shared room board."""

    id: str
    title: str
    description: str = ""
    status: TaskStatus = "open"
    owner_id: Optional[str] = None
    created_by: str = ""
    depends_on: List[str] = field(default_factory=list)
    artifact_refs: List[str] = field(default_factory=list)
    artifact_versions: Dict[str, int] = field(default_factory=dict)
    completed_by: Optional[str] = None
    required: bool = True
    note: str = ""
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "title": self.title,
            "description": self.description,
            "status": self.status,
            "owner_id": self.owner_id,
            "created_by": self.created_by,
            "depends_on": list(self.depends_on),
            "artifact_refs": list(self.artifact_refs),
            "artifact_versions": dict(self.artifact_versions),
            "completed_by": self.completed_by,
            "required": self.required,
            "note": self.note,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "TaskItem":
        raw_av = data.get("artifact_versions")
        artifact_versions: Dict[str, int] = {}
        if isinstance(raw_av, dict):
            for k, v in raw_av.items():
                try:
                    artifact_versions[str(k)] = int(v)
                except (TypeError, ValueError):
                    continue
        return cls(
            id=str(data["id"]),
            title=str(data["title"]),
            description=str(data.get("description") or ""),
            status=data.get("status", "open"),
            owner_id=data.get("owner_id"),
            created_by=str(data.get("created_by") or ""),
            depends_on=[str(x) for x in (data.get("depends_on") or [])],
            artifact_refs=[str(x) for x in (data.get("artifact_refs") or [])],
            artifact_versions=artifact_versions,
            completed_by=data.get("completed_by"),
            required=bool(data.get("required", True)),
            note=str(data.get("note") or ""),
            created_at=float(data.get("created_at", time.time())),
            updated_at=float(data.get("updated_at", time.time())),
        )


@dataclass
class ArtifactMeta:
    """Metadata for a versioned shared artifact in the run workspace."""

    name: str
    owner_id: str
    version: int = 1
    summary: str = ""
    size_bytes: int = 0
    content_type: str = "text/markdown"
    updated_at: float = field(default_factory=time.time)
    updated_by: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "owner_id": self.owner_id,
            "version": self.version,
            "summary": self.summary,
            "size_bytes": self.size_bytes,
            "content_type": self.content_type,
            "updated_at": self.updated_at,
            "updated_by": self.updated_by,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "ArtifactMeta":
        return cls(
            name=str(data["name"]),
            owner_id=str(data.get("owner_id") or ""),
            version=int(data.get("version", 1)),
            summary=str(data.get("summary") or ""),
            size_bytes=int(data.get("size_bytes", 0)),
            content_type=str(data.get("content_type") or "text/markdown"),
            updated_at=float(data.get("updated_at", time.time())),
            updated_by=str(data.get("updated_by") or ""),
        )


@dataclass
class PendingDecision:
    """Explicit Boss decision request emitted via collab_ask_user."""

    id: str
    asked_by: str
    question: str
    options: List[str] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)
    answered_at: Optional[float] = None
    answer: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "asked_by": self.asked_by,
            "question": self.question,
            "options": list(self.options),
            "created_at": self.created_at,
            "answered_at": self.answered_at,
            "answer": self.answer,
        }

    @classmethod
    def from_dict(cls, data: Optional[Dict[str, Any]]) -> Optional["PendingDecision"]:
        if not isinstance(data, dict):
            return None
        return cls(
            id=str(data["id"]),
            asked_by=str(data.get("asked_by") or ""),
            question=str(data.get("question") or ""),
            options=[str(x) for x in (data.get("options") or [])],
            created_at=float(data.get("created_at", time.time())),
            answered_at=data.get("answered_at"),
            answer=data.get("answer"),
        )


@dataclass
class CollabEvent:
    """Canonical event persisted to events.jsonl and streamed over /ws/events."""

    seq: int
    type: str
    ts: float = field(default_factory=time.time)
    actor_id: Optional[str] = None
    data: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "event_id": self.seq,
            "seq": self.seq,
            "type": self.type,
            "ts": self.ts,
            "actor_id": self.actor_id,
            "data": dict(self.data),
        }

    @classmethod
    def from_dict(cls, raw: Dict[str, Any]) -> "CollabEvent":
        seq = int(raw.get("seq", raw.get("event_id", 0)))
        return cls(
            seq=seq,
            type=str(raw.get("type") or "unknown"),
            ts=float(raw.get("ts", time.time())),
            actor_id=raw.get("actor_id"),
            data=dict(raw.get("data") or {}),
        )


@dataclass
class RunSpec:
    """Immutable specification of an autonomous collaboration run."""

    run_id: str
    goal: str
    members: List[MemberSpec]
    lead_id: str
    scene_id: Optional[str] = None
    session_id: Optional[str] = None
    workspace_path: Optional[str] = None
    plugin_name: str = "work_collab"
    clean_blind: bool = False
    permission_mode: str = "readonly"
    limits: BudgetLimits = field(default_factory=BudgetLimits)
    metadata: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "run_id": self.run_id,
            "goal": self.goal,
            "members": [m.to_dict() for m in self.members],
            "lead_id": self.lead_id,
            "scene_id": self.scene_id,
            "session_id": self.session_id,
            "workspace_path": self.workspace_path,
            "plugin_name": self.plugin_name,
            "clean_blind": self.clean_blind,
            "permission_mode": self.permission_mode,
            "limits": self.limits.to_dict(),
            "metadata": dict(self.metadata),
        }

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "RunSpec":
        return cls(
            run_id=str(data["run_id"]),
            goal=str(data.get("goal") or ""),
            members=[MemberSpec.from_dict(m) for m in (data.get("members") or [])],
            lead_id=str(data.get("lead_id") or ""),
            scene_id=data.get("scene_id"),
            session_id=data.get("session_id"),
            workspace_path=data.get("workspace_path"),
            plugin_name=str(data.get("plugin_name") or "work_collab"),
            clean_blind=bool(data.get("clean_blind", False)),
            permission_mode=str(data.get("permission_mode") or "readonly"),
            limits=BudgetLimits.from_dict(data.get("limits")),
            metadata=dict(data.get("metadata") or {}),
        )


# ─── Ports & Adapters boundary for executing one member wake ───


@dataclass
class TurnContext:
    """Everything a runner needs to execute one wake for a member."""

    run_id: str
    spec: RunSpec
    member: MemberState
    static_protocol_prompt: str
    roster_text: str
    incoming_messages: List[CollabMessage]
    delta_user_prompt: str
    history: List[Dict[str, Any]]
    cancel_event: asyncio.Event
    yield_requested: Callable[[], Optional[str]]
    emit_stream: Callable[[Dict[str, Any]], Awaitable[None]]
    runtime_port: Any  # AutonomousRoomRuntime (typed loosely to avoid cycle)
    on_usage: Optional[Callable[[int, int, int, Optional[str]], None]] = None


@dataclass
class TurnResult:
    """Outcome returned by an AgentTurnRunner after one member wake."""

    text: str = ""
    updated_history: Optional[List[Dict[str, Any]]] = None
    input_tokens: int = 0
    cached_input_tokens: int = 0
    output_tokens: int = 0
    model: Optional[str] = None
    error: Optional[str] = None
    error_kind: Optional[ErrorKind] = None
    made_progress: Optional[bool] = None
    usage_already_recorded: bool = False


class AgentTurnRunner(Protocol):
    """Port interface: executes a single LLM wake for a room member."""

    async def run_turn(self, ctx: TurnContext) -> TurnResult:
        ...
