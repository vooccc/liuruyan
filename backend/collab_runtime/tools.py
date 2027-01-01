"""Task-local scoped collaboration tools (5 atomic primitives).

Architecture guarantees:
- Zero singleton mutable state: all active run bindings travel strictly via
  `contextvars.ContextVar` (asyncio task-local, concurrency-safe).
- Invisible outside autonomous collaboration runs: `is_collab_tool_visible()`
  returns False during normal 1v1 / legacy collab chat, preserving byte-identical
  normal tool schemas and Prompt Cache prefixes.
- Role-scoped schema exposure: non-lead peers only see the 3 peer tools
  (`collab_send`, `collab_board`, `collab_wait`), while lead sees all 5
  (adding `collab_ask_user`, `collab_finish`) — saving schema tokens and
  eliminating unauthorized tool-call churn.
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
import json
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

COLLAB_SCOPED_DOMAIN = "collab_autonomous"

COLLAB_TOOL_NAMES: Tuple[str, ...] = (
    "collab_send",
    "collab_board",
    "collab_wait",
    "collab_ask_user",
    "collab_finish",
)

COLLAB_TOOL_SET = frozenset(COLLAB_TOOL_NAMES)


@dataclass
class CollabTurnBinding:
    """Task-local runtime handle bound during a single member wake."""

    runtime: Any
    actor_id: str
    is_lead: bool
    can_ask_user: bool
    yield_check: Callable[[], Optional[str]]
    on_usage: Optional[Callable[[int, int, int, Optional[str]], None]] = None
    input_tokens: int = 0
    cached_input_tokens: int = 0
    output_tokens: int = 0
    usage_live_synced: bool = False
    turn_completed: bool = False
    acp_stop_reason: Optional[str] = None
    in_approval: bool = False
    seen_models: List[str] = field(default_factory=list)


_active_collab_turn_var: ContextVar[Optional[CollabTurnBinding]] = ContextVar(
    "_active_collab_turn_var",
    default=None,
)


@contextmanager
def bind_collab_turn(binding: CollabTurnBinding) -> Iterator[CollabTurnBinding]:
    token = _active_collab_turn_var.set(binding)
    try:
        yield binding
    finally:
        _active_collab_turn_var.reset(token)


def get_active_collab_binding() -> Optional[CollabTurnBinding]:
    return _active_collab_turn_var.get()


def is_collab_tool_visible(tool_name: str) -> bool:
    """Return True iff `tool_name` should be exposed in the current task's tool schema."""
    binding = _active_collab_turn_var.get()
    if binding is None:
        return False
    if tool_name == "collab_finish":
        return binding.is_lead
    if tool_name == "collab_ask_user":
        return binding.is_lead or binding.can_ask_user
    return tool_name in COLLAB_TOOL_SET


def should_yield_collab_turn() -> Optional[str]:
    """Return non-empty yield reason when current collab wake should stop tool loop immediately."""
    binding = _active_collab_turn_var.get()
    if binding is None:
        return None
    try:
        return binding.yield_check()
    except Exception:
        return None


_ACP_CLEAN_STOP_REASONS = frozenset({"end_turn", "stop", "completed"})


def set_collab_acp_stop_reason(stop_reason: Optional[str]) -> None:
    """Record the terminal ACP stopReason and mark turn_completed ONLY on clean completion."""
    binding = _active_collab_turn_var.get()
    if binding is None:
        return
    cleaned = str(stop_reason or "").strip().lower() or "missing"
    binding.acp_stop_reason = cleaned
    binding.turn_completed = cleaned in _ACP_CLEAN_STOP_REASONS


def mark_collab_turn_completed() -> None:
    """Mark the active collab wake as having finished clean model output (post-turn bookkeeping only)."""
    set_collab_acp_stop_reason("end_turn")


def set_collab_turn_approval_waiting(waiting: bool) -> None:
    """Track whether the active collab wake is paused on a human tool-approval prompt."""
    binding = _active_collab_turn_var.get()
    if binding is None:
        return
    flag = bool(waiting)
    binding.in_approval = flag
    rt = binding.runtime
    setter = getattr(rt, "set_member_approval_waiting", None)
    if callable(setter):
        try:
            setter(binding.actor_id, flag)
        except Exception:
            pass


def record_collab_turn_usage(
    *,
    uncached_input_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_create_tokens: int = 0,
    output_tokens: int = 0,
    model: Optional[str] = None,
) -> None:
    """Capture exact cloud API usage into the active collab wake binding (no-op outside collab)."""
    binding = _active_collab_turn_var.get()
    if binding is None:
        return
    total_in = max(0, int(uncached_input_tokens)) + max(0, int(cache_read_tokens)) + max(0, int(cache_create_tokens))
    cached_in = max(0, int(cache_read_tokens))
    out_tok = max(0, int(output_tokens))
    binding.input_tokens += total_in
    binding.cached_input_tokens += cached_in
    binding.output_tokens += out_tok
    if model and model not in binding.seen_models:
        binding.seen_models.append(model)
    if binding.on_usage is not None:
        try:
            binding.on_usage(total_in, cached_in, out_tok, model)
            binding.usage_live_synced = True
        except Exception:
            pass


def _require_binding() -> CollabTurnBinding:
    binding = _active_collab_turn_var.get()
    if binding is None:
        raise RuntimeError("Collaboration tools are only available inside an active autonomous collaboration run.")
    return binding


# ─── 5 Atomic Tool Handlers ───


def _handle_collab_send(
    to: Any,
    content: str,
    urgent: Optional[bool] = None,
    artifact_refs: Optional[List[str]] = None,
    task_ids: Optional[List[str]] = None,
    purpose: Optional[str] = None,
) -> str:
    b = _require_binding()
    res = b.runtime.op_send(
        b.actor_id,
        to=to,
        content=content,
        urgent=urgent,
        artifact_refs=artifact_refs,
        task_ids=task_ids,
        purpose=purpose,
    )
    return json.dumps(res, ensure_ascii=False)


def _handle_collab_board(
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
) -> str:
    b = _require_binding()
    res = b.runtime.op_board(
        b.actor_id,
        action=action,
        task_id=task_id,
        title=title,
        description=description,
        owner_id=owner_id,
        depends_on=depends_on,
        required=required,
        note=note,
        artifact_name=artifact_name,
        artifact_content=artifact_content,
        artifact_summary=artifact_summary,
        expected_version=expected_version,
        artifact_refs=artifact_refs,
    )
    return json.dumps(res, ensure_ascii=False)


def _handle_collab_wait(
    targets: List[str],
    mode: str = "all",
    reason: str = "",
) -> str:
    b = _require_binding()
    res = b.runtime.op_wait(
        b.actor_id,
        targets=targets,
        mode="any" if mode == "any" else "all",
        reason=reason,
    )
    return json.dumps(res, ensure_ascii=False)


def _handle_collab_ask_user(
    question: str,
    options: Optional[List[str]] = None,
    task_id: Optional[str] = None,
) -> str:
    b = _require_binding()
    res = b.runtime.op_ask_user(
        b.actor_id,
        question=question,
        options=options,
        task_id=task_id,
    )
    return json.dumps(res, ensure_ascii=False)


def _handle_collab_finish(
    summary: str,
    deliverable_artifacts: Optional[List[str]] = None,
    force: bool = False,
) -> str:
    b = _require_binding()
    res = b.runtime.op_finish(
        b.actor_id,
        summary=summary,
        deliverable_artifacts=deliverable_artifacts,
        force=force,
    )
    return json.dumps(res, ensure_ascii=False)


def register_collab_tools(registry: Any) -> None:
    """Register the 5 scoped autonomous collaboration tools on CleanToolRegistry."""
    from backend.tools.builtin.registry_core import CONCURRENCY_WRITE

    registry.register(
        name="collab_send",
        description=(
            "Send a direct message or handoff to one or more teammates in the current autonomous collaboration room. "
            "Use `to` as a member agent_id, member name, list of members, or 'all'. "
            "Set `urgent=false` for FYI broadcasts that shouldn't wake recipients immediately. "
            "Attach shared artifact names via `artifact_refs` instead of pasting long text."
        ),
        input_schema={
            "type": "object",
            "required": ["to", "content"],
            "properties": {
                "to": {
                    "oneOf": [
                        {"type": "string"},
                        {"type": "array", "items": {"type": "string"}},
                    ],
                    "description": "Recipient agent_id, display name, list of recipients, or 'all'.",
                },
                "content": {
                    "type": "string",
                    "description": "Concise message, question, review feedback, or handoff summary.",
                },
                "urgent": {
                    "type": "boolean",
                    "description": "True to wake recipient(s) immediately; false to buffer silently until their next wake.",
                },
                "artifact_refs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional list of shared artifact names referenced by this message.",
                },
                "task_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional explicit task IDs (e.g. ['T01']) scoped to this dispatch or review so task status stays unambiguous.",
                },
                "purpose": {
                    "type": "string",
                    "enum": ["execute", "review", "info", "nudge"],
                    "description": (
                        "Optional intent of this message: 'execute' (start/do task or add new requirement), "
                        "'review' (follow-up check without starting new tasks), 'info' (FYI), or "
                        "'nudge' (remind an already-assigned task without adding new scope; auto-suppressed if the task submits before wake)."
                    ),
                },
            },
        },
        handler=_handle_collab_send,
        concurrency_class=CONCURRENCY_WRITE,
        run_inline=True,
        scoped_domain=COLLAB_SCOPED_DOMAIN,
    )

    registry.register(
        name="collab_board",
        description=(
            "Manage the shared collaboration task board and versioned artifact blackboard. "
            "Actions: create_task, claim_task, complete_task, reopen_task, write_artifact, read_artifact, list. "
            "Always put lengthy reports/specs into `write_artifact` so peers read on demand without bloating chat context."
        ),
        input_schema={
            "type": "object",
            "required": ["action"],
            "properties": {
                "action": {
                    "type": "string",
                    "enum": [
                        "create_task",
                        "claim_task",
                        "complete_task",
                        "reopen_task",
                        "write_artifact",
                        "read_artifact",
                        "list",
                    ],
                },
                "task_id": {"type": "string", "description": "Task ID (e.g. 'T01') for claim/complete/reopen."},
                "title": {"type": "string", "description": "Short task title for create_task."},
                "description": {"type": "string", "description": "Task details or reopen reason."},
                "owner_id": {"type": "string", "description": "Optional assignee agent_id or name for create_task."},
                "depends_on": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional upstream task IDs.",
                },
                "required": {"type": "boolean", "description": "Whether task must complete before collab_finish (default true)."},
                "note": {"type": "string", "description": "Progress/completion/reopen note."},
                "artifact_name": {"type": "string", "description": "Simple filename (e.g. 'pricing.md') for write/read_artifact."},
                "artifact_content": {"type": "string", "description": "Full text content for write_artifact."},
                "artifact_summary": {"type": "string", "description": "One-line summary of the artifact."},
                "expected_version": {"type": "integer", "description": "Optional CAS version guard when updating an artifact."},
                "artifact_refs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Existing shared artifact names produced by a completed task (must be written via write_artifact first).",
                },
            },
        },
        handler=_handle_collab_board,
        concurrency_class=CONCURRENCY_WRITE,
        run_inline=True,
        scoped_domain=COLLAB_SCOPED_DOMAIN,
    )

    registry.register(
        name="collab_wait",
        description=(
            "Enter zero-token sleep until specified teammates or tasks settle. "
            "Pass member agent_ids/names or task IDs (e.g. ['T01'] or ['wind']). "
            "The scheduler rejects cyclic waits immediately and automatically wakes you once dependencies finish."
        ),
        input_schema={
            "type": "object",
            "required": ["targets"],
            "properties": {
                "targets": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "List of member IDs/names or task IDs ('T01' / 'task:T01') to wait on.",
                },
                "mode": {
                    "type": "string",
                    "enum": ["all", "any"],
                    "description": "'all' waits for every target (default); 'any' wakes on the first settled target.",
                },
                "reason": {
                    "type": "string",
                    "description": "Short human-readable reason shown in the collaboration workbench.",
                },
            },
        },
        handler=_handle_collab_wait,
        concurrency_class=CONCURRENCY_WRITE,
        run_inline=True,
        scoped_domain=COLLAB_SCOPED_DOMAIN,
    )

    registry.register(
        name="collab_ask_user",
        description=(
            "Pause collaboration and present a structured decision card to the Boss (Lead / authorized members only). "
            "Use ONLY when a real decision cannot be made autonomously."
        ),
        input_schema={
            "type": "object",
            "required": ["question"],
            "properties": {
                "question": {"type": "string", "description": "Clear, concise decision question for the Boss."},
                "options": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional 2-5 concrete choice options.",
                },
                "task_id": {
                    "type": "string",
                    "description": "Optional task ID (e.g. 'T02') that this decision applies to.",
                },
            },
        },
        handler=_handle_collab_ask_user,
        concurrency_class=CONCURRENCY_WRITE,
        run_inline=True,
        scoped_domain=COLLAB_SCOPED_DOMAIN,
    )

    registry.register(
        name="collab_finish",
        description=(
            "Submit the final deliverable and conclude this autonomous collaboration run (Lead only). "
            "Validates that every declared deliverable artifact exists and all required tasks are completed; "
            "if force=true is used while required tasks remain open, the run closes as a PARTIAL delivery."
        ),
        input_schema={
            "type": "object",
            "required": ["summary"],
            "properties": {
                "summary": {"type": "string", "description": "Final executive summary & actionable conclusions for the Boss."},
                "deliverable_artifacts": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": (
                        "Ordered list of formal deliverable artifact names: put the primary synthesis report FIRST, "
                        "followed only by formal standalone reports meant for the user. "
                        "Omit process drafts or follow-up review notes (e.g. *_reply_w*.md), which remain preserved in process artifacts."
                    ),
                },
                "force": {"type": "boolean", "description": "Set true only if intentionally closing as a partial delivery with open required tasks."},
            },
        },
        handler=_handle_collab_finish,
        concurrency_class=CONCURRENCY_WRITE,
        run_inline=True,
        scoped_domain=COLLAB_SCOPED_DOMAIN,
    )
