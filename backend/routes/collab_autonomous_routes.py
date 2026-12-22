"""REST API for Autonomous Multi-Agent Collaboration Runs (`/social/collab-runs/*`).

Real-time updates flow over the unified `/ws/events` socket via `collab:<run_id>`
channels — keeping HTTP endpoints stateless, fast, and immune to tab disconnects.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from backend.collab_runtime.mailbox import MailboxError
from backend.collab_runtime.manager import get_collab_run_manager
from backend.collab_runtime.models import BudgetLimits, MemberSpec
from backend.collab_runtime.store import ArtifactError

logger = logging.getLogger(__name__)

router = APIRouter(tags=["social-collab-autonomous"])


class CreateCollabRunRequest(BaseModel):
    goal: str = Field(..., min_length=1, description="协作总目标")
    scene_id: Optional[str] = None
    session_id: Optional[str] = None
    participants: Optional[List[str]] = None
    lead_id: Optional[str] = None
    workspace_path: Optional[str] = None
    plugin_name: str = "work_collab"
    clean_blind: bool = False
    permission_mode: str = "readonly"
    max_budget_tokens: Optional[int] = None
    max_wakes: Optional[int] = None
    max_concurrent: Optional[int] = None
    max_wall_seconds: Optional[int] = None


class InterjectMessageRequest(BaseModel):
    content: str = Field(..., min_length=1)
    target_id: Optional[str] = None


class AnswerDecisionRequest(BaseModel):
    answer: str = Field(..., min_length=1)
    decision_id: Optional[str] = None


class MarkSeenRequest(BaseModel):
    seq: Optional[int] = None


class PauseReasonRequest(BaseModel):
    reason: Optional[str] = None


class ResumeRunRequest(BaseModel):
    add_budget_tokens: Optional[int] = None
    unlimited_budget: bool = False


def _build_member_specs(
    *,
    scene_id: Optional[str],
    participants: Optional[List[str]],
    lead_id: Optional[str],
) -> tuple[List[MemberSpec], Optional[str]]:
    """Resolve participant display names, role assignments, and lead from Orchestrator + AgentManager."""
    from backend.agent_config import get_agent_manager
    from backend.orchestrator import get_orchestrator

    agent_mgr = get_agent_manager()
    orch = get_orchestrator()
    scene = orch.get_scene(scene_id) if scene_id else None

    role_assignments: Dict[str, Dict[str, Any]] = {}
    if scene and isinstance(getattr(scene, "shared_context", None), dict):
        raw_roles = scene.shared_context.get("role_assignments")
        if isinstance(raw_roles, dict):
            role_assignments = raw_roles

    raw_ids = list(participants or [])
    if not raw_ids and scene and scene.participants:
        raw_ids = list(scene.participants)
    # Deduplicate while preserving order
    member_ids = list(dict.fromkeys(str(aid).strip() for aid in raw_ids if str(aid).strip()))
    if not member_ids:
        raise HTTPException(status_code=400, detail="请至少指定 1 位参与成员或有效的 scene_id")

    specs: List[MemberSpec] = []
    for aid in member_ids:
        info = agent_mgr.get_agent(aid) or {}
        name = str(info.get("name") or aid)
        ra = role_assignments.get(aid) if isinstance(role_assignments.get(aid), dict) else {}
        specs.append(
            MemberSpec(
                agent_id=aid,
                name=name,
                role=str(ra.get("role") or ""),
                instruction=str(ra.get("instruction") or ""),
            )
        )

    resolved_lead = lead_id if lead_id in member_ids else member_ids[0]
    return specs, resolved_lead


@router.post("/social/collab-runs")
async def create_collab_run(body: CreateCollabRunRequest):
    specs, resolved_lead = _build_member_specs(
        scene_id=body.scene_id,
        participants=body.participants,
        lead_id=body.lead_id,
    )
    limits = BudgetLimits()
    if body.max_budget_tokens is not None:
        limits.max_budget_tokens = max(0, int(body.max_budget_tokens))
    if body.max_wakes is not None:
        limits.max_wakes = max(0, int(body.max_wakes))
    if body.max_concurrent is not None:
        limits.max_concurrent = max(1, min(8, int(body.max_concurrent)))
    if body.max_wall_seconds is not None:
        limits.max_wall_seconds = max(0, int(body.max_wall_seconds))

    # Resolve workspace path from bound session if omitted
    ws_path = body.workspace_path
    if not ws_path and body.session_id:
        try:
            from backend.session import get_session_manager
            sess = await get_session_manager().get_session(body.session_id)
            if sess and hasattr(sess, "get_workspace_directory"):
                ws_path = sess.get_workspace_directory()
        except Exception:
            ws_path = None

    mgr = get_collab_run_manager()
    try:
        rt = mgr.create_and_start_run(
            goal=body.goal,
            members=specs,
            lead_id=resolved_lead,
            scene_id=body.scene_id,
            session_id=body.session_id,
            workspace_path=ws_path,
            plugin_name=body.plugin_name,
            clean_blind=body.clean_blind,
            permission_mode=body.permission_mode,
            limits=limits,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return {"status": "ok", "run": rt.get_view()}


@router.get("/social/collab-runs")
async def list_collab_runs(
    scene_id: Optional[str] = Query(default=None),
    session_id: Optional[str] = Query(default=None),
    limit: int = Query(default=20, ge=1, le=100),
):
    mgr = get_collab_run_manager()
    runs = mgr.list_runs(scene_id=scene_id, session_id=session_id, limit=limit)
    return {"status": "ok", "runs": runs}


@router.get("/social/collab-runs/{run_id}")
async def get_collab_run(
    run_id: str,
    last_seen_seq: Optional[int] = Query(default=None, ge=0),
):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    return {"status": "ok", "run": rt.get_view(last_seen_seq=last_seen_seq)}


@router.get("/social/collab-runs/{run_id}/events")
async def get_collab_run_events(
    run_id: str,
    since_seq: int = Query(default=0, ge=0),
    limit: int = Query(default=200, ge=1, le=1000),
):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    if rt.store is not None:
        events = [e.to_dict() for e in rt.store.read_events(since_seq=since_seq, limit=limit)]
    else:
        events = [e.to_dict() for e in rt._event_ring if e.seq > since_seq][:limit]
    return {"status": "ok", "run_id": run_id, "events": events, "last_seq": rt._seq}


@router.get("/social/collab-runs/{run_id}/artifacts/{name}")
async def get_collab_run_artifact(run_id: str, name: str):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None or rt.store is None:
        raise HTTPException(status_code=404, detail="协作运行或制品存储不存在")
    try:
        raw_bytes, content_type = rt.store.read_artifact_bytes(name)
    except ArtifactError as exc:
        raise HTTPException(status_code=404 if "not found" in str(exc).lower() else 400, detail=str(exc)) from exc
    return Response(content=raw_bytes, media_type=content_type)


@router.post("/social/collab-runs/{run_id}/pause")
async def pause_collab_run(run_id: str, body: Optional[PauseReasonRequest] = None):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    rt.pause(reason=(body.reason if body and body.reason else "老板手动暂停"))
    return {"status": "ok", "run": rt.get_view()}


@router.post("/social/collab-runs/{run_id}/resume")
async def resume_collab_run(run_id: str, body: Optional[ResumeRunRequest] = None):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    rt.resume(
        add_budget_tokens=body.add_budget_tokens if body else None,
        unlimited_budget=bool(body.unlimited_budget) if body else False,
    )
    return {"status": "ok", "run": rt.get_view()}


@router.get("/social/collab-runs/{run_id}/members/{agent_id}/trace")
async def get_collab_member_trace(
    run_id: str,
    agent_id: str,
    limit: int = Query(default=200, ge=1, le=500),
):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    try:
        trace = rt.get_member_trace(agent_id, limit=limit)
    except MailboxError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"status": "ok", "run_id": run_id, **trace}


@router.post("/social/collab-runs/{run_id}/stop")
async def stop_collab_run(run_id: str, body: Optional[PauseReasonRequest] = None):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    rt.stop(reason=(body.reason if body and body.reason else "老板终止协作"))
    return {"status": "ok", "run": rt.get_view()}


@router.post("/social/collab-runs/{run_id}/members/{agent_id}/pause")
async def pause_collab_member(run_id: str, agent_id: str):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    try:
        rt.pause_member(agent_id)
    except MailboxError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"status": "ok", "run": rt.get_view()}


@router.post("/social/collab-runs/{run_id}/members/{agent_id}/resume")
async def resume_collab_member(run_id: str, agent_id: str):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    try:
        rt.resume_member(agent_id)
    except MailboxError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"status": "ok", "run": rt.get_view()}


@router.post("/social/collab-runs/{run_id}/message")
async def interject_collab_run(run_id: str, body: InterjectMessageRequest):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    try:
        rt.inject_user_message(body.content, target_id=body.target_id)
    except (ValueError, MailboxError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"status": "ok", "run": rt.get_view()}


@router.post("/social/collab-runs/{run_id}/decision")
async def answer_collab_decision(run_id: str, body: AnswerDecisionRequest):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    try:
        rt.answer_decision(body.answer, decision_id=body.decision_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"status": "ok", "run": rt.get_view()}


@router.post("/social/collab-runs/{run_id}/seen")
async def mark_collab_seen(run_id: str, body: Optional[MarkSeenRequest] = None):
    rt = get_collab_run_manager().get_run(run_id)
    if rt is None:
        raise HTTPException(status_code=404, detail=f"协作运行不存在: {run_id}")
    seen_seq = rt.mark_seen(body.seq if body else None)
    return {"status": "ok", "run_id": run_id, "last_seen_seq": seen_seq}
