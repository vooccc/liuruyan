"""Autonomous Multi-Agent Collaboration Runtime (`backend/collab_runtime`).

Self-contained, hexagonal event-driven collaboration engine:
- Zero coupling to FastAPI/LLMClient inside the core kernel.
- Per-member Append-Only history + static prefix for high Prompt Cache hit rate.
- Lazy-wake two-tier mailboxes + debounce coalescing + DAG deadlock detection.
- Pluggable `RoomPlugin` policy layer (work collaboration today, games tomorrow).
"""

from .budget import BudgetTracker
from .engine import AutonomousRoomRuntime, PermissionErrorCollab
from .mailbox import MailboxError, MailboxHub
from .models import (
    AgentTurnRunner,
    ArtifactMeta,
    BudgetLimits,
    CollabEvent,
    CollabMessage,
    MemberSpec,
    MemberState,
    PendingDecision,
    RunPhase,
    RunSpec,
    TaskItem,
    TurnContext,
    TurnResult,
    UsageCounters,
    WaitState,
    new_id,
)
from .plugin import RoomPlugin, WorkCollabPlugin, get_plugin, register_plugin
from .projection import project_run_view
from .store import ArtifactError, CollabRunStore, list_persisted_run_ids, validate_artifact_name
from .wait_graph import WaitCycleError, assert_resolvable

__all__ = [
    "AgentTurnRunner",
    "ArtifactError",
    "ArtifactMeta",
    "AutonomousRoomRuntime",
    "BudgetLimits",
    "BudgetTracker",
    "CollabEvent",
    "CollabMessage",
    "CollabRunStore",
    "MailboxError",
    "MailboxHub",
    "MemberSpec",
    "MemberState",
    "PendingDecision",
    "PermissionErrorCollab",
    "RoomPlugin",
    "RunPhase",
    "RunSpec",
    "TaskItem",
    "TurnContext",
    "TurnResult",
    "UsageCounters",
    "WaitCycleError",
    "WaitState",
    "WorkCollabPlugin",
    "assert_resolvable",
    "get_plugin",
    "list_persisted_run_ids",
    "new_id",
    "project_run_view",
    "register_plugin",
    "validate_artifact_name",
]
