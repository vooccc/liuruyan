"""Pure, zero-token deterministic ViewModel projection for the UI workbench.

Derives:
- One-sentence live `headline` and `needs_user_attention` flag
- Member roster with status, active task, waiting target, and usage
- Dynamic `work_groups` (task-centered grouping ready for both list & 2D spatial views)
- `since_last_seen` ("你离开后") milestone digest filtered by `seq > last_seen_seq`
- Filterable `timeline` (`all` / `message` / `task` / `artifact` / `system`)
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence

from .budget import BudgetTracker
from .models import (
    ArtifactMeta,
    CollabEvent,
    MemberState,
    PendingDecision,
    RunPhase,
    RunSpec,
    TaskItem,
)

PHASE_LABELS: Dict[str, str] = {
    "running": "自主推进中",
    "paused": "已暂停",
    "waiting_user": "等你拍板",
    "completed": "已交付",
    "failed": "运行异常",
    "cancelled": "已终止",
}

MEMBER_STATUS_LABELS: Dict[str, str] = {
    "idle": "待命",
    "queued": "排队中",
    "running": "执行中",
    "waiting_peer": "等待同伴",
    "waiting_user": "等你拍板",
    "paused": "已暂停",
    "failed": "异常",
}

_MILESTONE_TYPES = frozenset(
    {
        "task.created",
        "task.claimed",
        "task.completed",
        "task.reopened",
        "artifact.written",
        "user.decision_requested",
        "user.decision_answered",
        "budget.warning",
        "budget.exhausted",
        "runtime.stalled",
        "run.completed",
        "run.failed",
        "run.paused",
        "member.failed",
    }
)


def _event_category(event_type: str) -> str:
    if event_type.startswith("message.") or event_type == "user.interjected":
        return "message"
    if event_type.startswith("task."):
        return "task"
    if event_type.startswith("artifact."):
        return "artifact"
    return "system"


def _format_event_text(
    ev: CollabEvent,
    names: Dict[str, str],
) -> tuple[str, str]:
    """Return `(title, detail)` for one canonical event."""
    actor = names.get(ev.actor_id or "", ev.actor_id or "系统")
    d = ev.data
    et = ev.type

    if et == "run.started":
        return "协作已启动", str(d.get("goal") or "")[:140]
    if et == "message.sent":
        to_raw = d.get("to") or ""
        to_list = to_raw if isinstance(to_raw, list) else [to_raw]
        to_names = "、".join(names.get(str(t), str(t)) for t in to_list if t)
        urgent_tag = "" if d.get("urgent", True) else "（静默同步）"
        return f"{actor} → {to_names}{urgent_tag}", str(d.get("preview") or "")[:200]
    if et == "user.interjected":
        target = d.get("target_id")
        target_name = names.get(target, "全厅") if target else "全厅"
        return f"老板插话 → {target_name}", str(d.get("content") or "")[:200]
    if et == "task.created":
        return f"新建任务「{d.get('title', '')}」", f"由 {actor} 创建"
    if et == "task.claimed":
        return f"{actor} 认领「{d.get('title', '')}」", str(d.get("note") or "")
    if et == "task.completed":
        arts = d.get("artifact_refs") or []
        art_txt = f" · 产出：{', '.join(arts)}" if arts else ""
        verb = "代结单" if d.get("completed_by_lead") else "完成"
        return f"{actor} {verb}「{d.get('title', '')}」", (str(d.get("note") or "") + art_txt).strip()
    if et == "task.reopened":
        return f"{actor} 退回重做「{d.get('title', '')}」", str(d.get("reason") or "")
    if et == "artifact.written":
        return (
            f"{actor} 共享制品「{d.get('name', '')}」v{d.get('version', 1)}",
            str(d.get("summary") or ""),
        )
    if et == "member.waiting":
        pending = [names.get(str(t), str(t)) for t in (d.get("pending") or [])]
        return f"{actor} 等待 {'、'.join(pending)}", str(d.get("reason") or "")
    if et == "member.wait_settled":
        settled = [names.get(str(t), str(t)) for t in (d.get("settled_by") or [])]
        return f"{actor} 收到结果恢复执行", f"依赖已就绪：{'、'.join(settled)}"
    if et == "user.decision_requested":
        return f"{actor} 请求你拍板", str(d.get("question") or "")[:200]
    if et == "user.decision_answered":
        return "你已回复决策", str(d.get("answer") or "")[:200]
    if et == "budget.warning":
        return "预算预警（已用 ≥80%）", str(d.get("detail") or "")
    if et == "budget.exhausted":
        return "已达预算上限并暂停", str(d.get("reason") or "")
    if et == "runtime.stalled":
        return "协作停滞提醒", str(d.get("detail") or "")
    if et == "member.failed":
        return f"{actor} 执行遇到异常", str(d.get("error") or "")[:180]
    if et == "run.paused":
        return "协作已暂停", str(d.get("reason") or "")
    if et == "run.resumed":
        return "协作已恢复", ""
    if et == "run.completed":
        if d.get("completion_kind") == "partial":
            gaps = d.get("incomplete_required_tasks") or []
            return f"协作部分交付（缺 {len(gaps)} 项必选任务）", str(d.get("summary") or "")[:200]
        return "协作已交付完成", str(d.get("summary") or "")[:200]
    if et == "run.cancelled":
        return "协作已终止", str(d.get("reason") or "")
    if et == "run.failed":
        return "协作异常停止", str(d.get("error") or "")[:200]
    return et, str(d.get("detail") or d.get("reason") or "")


def _compute_headline(
    *,
    phase: RunPhase,
    members: Dict[str, MemberState],
    tasks: Dict[str, TaskItem],
    pending_decision: Optional[PendingDecision],
    names: Dict[str, str],
    pause_reason: Optional[str],
    final_summary: Optional[str],
    completion_kind: Optional[str] = None,
    incomplete_required_tasks: Optional[Sequence[Dict[str, Any]]] = None,
) -> tuple[str, bool]:
    """Return `(headline, needs_user_attention)` with zero LLM calls."""
    if phase == "waiting_user" and pending_decision:
        asker = names.get(pending_decision.asked_by, pending_decision.asked_by)
        q = pending_decision.question.strip().splitlines()[0][:64]
        return f"{asker} 等待你拍板：{q}", True

    if phase == "completed":
        first = (final_summary or "协作已完成并生成最终交付").strip().splitlines()[0][:72]
        if completion_kind == "partial" and incomplete_required_tasks:
            return (
                f"部分交付（尚有 {len(incomplete_required_tasks)} 项必选任务未完成）：{first}",
                True,
            )
        return f"已完成交付：{first}", False

    if phase == "failed":
        return f"协作因异常暂停：{pause_reason or '请查看异常详情'}", True

    if phase == "cancelled":
        return "本次自主协作已终止。", False

    if phase == "paused":
        return f"已暂停：{pause_reason or '可随时恢复或补充指示'}", bool(pause_reason)

    # Running: build crisp real-state summary
    running_names = [names[m.spec.agent_id] for m in members.values() if m.status == "running"]
    waiting_peer = [m for m in members.values() if m.status == "waiting_peer" and m.wait]
    open_tasks = [t for t in tasks.values() if t.status != "completed"]
    done_tasks = [t for t in tasks.values() if t.status == "completed"]

    if open_tasks:
        wait_part = ""
        if waiting_peer:
            w = waiting_peer[0]
            w_name = names.get(w.spec.agent_id, w.spec.agent_id)
            dep = w.wait.pending[0] if w.wait and w.wait.pending else ""
            dep_name = names.get(dep, dep)
            wait_part = f"，{w_name} 正等 {dep_name} 自动续接"
        return (
            f"任务已完成 {len(done_tasks)}/{len(tasks)} 项"
            f"（{len(running_names)} 人执行中）{wait_part}。",
            False,
        )

    if running_names:
        return f"{'、'.join(running_names[:3])} 正在自主推进中，暂时不用你处理。", False

    if waiting_peer:
        return f"有 {len(waiting_peer)} 位成员正在等待上游交接，完成后会自动继续。", False

    return "全员协同运行中，暂时不用你处理。", False


def _build_collaborations(
    *,
    events: Sequence[CollabEvent],
    members: Dict[str, MemberState],
    artifacts: Dict[str, ArtifactMeta],
    names: Dict[str, str],
    lead_id: str,
) -> Dict[str, Any]:
    """Deterministic zero-LLM projection of waits, peer exchanges, and artifact revisions."""
    active_waits: List[Dict[str, Any]] = []
    for m in members.values():
        if m.wait and m.wait.pending:
            active_waits.append(
                {
                    "from_id": m.spec.agent_id,
                    "from_name": m.spec.name,
                    "pending": list(m.wait.pending),
                    "pending_labels": [names.get(p, p) for p in m.wait.pending],
                    "mode": m.wait.mode,
                    "reason": m.wait.reason,
                }
            )

    # Collect artifact revisions (v2+) and track writes by author for exchange attribution
    revisions: List[Dict[str, Any]] = []
    writes_by_author: Dict[str, List[Dict[str, Any]]] = {}
    for ev in events:
        if ev.type != "artifact.written":
            continue
        ver = int(ev.data.get("version") or 1)
        art_name = str(ev.data.get("name") or "")
        author_id = ev.actor_id or str(ev.data.get("updated_by") or "")
        rec = {
            "seq": ev.seq,
            "ts": ev.ts,
            "name": art_name,
            "version": ver,
            "prev_version": max(1, ver - 1),
            "author_id": author_id,
            "author_name": names.get(author_id, author_id),
            "summary": str(ev.data.get("summary") or ""),
        }
        writes_by_author.setdefault(author_id, []).append(rec)
        if ver >= 2:
            revisions.append(rec)

    # Expand direct member-to-member message events (exclude initial multi-recipient lead broadcasts
    # so the collaboration graph spotlights real handoffs & peer requests)
    direct_msgs: List[Dict[str, Any]] = []
    for ev in events:
        if ev.type != "message.sent" or not ev.actor_id or ev.actor_id not in members:
            continue
        to_raw = ev.data.get("to") or []
        to_list = to_raw if isinstance(to_raw, list) else [to_raw]
        valid_targets = [str(t) for t in to_list if str(t) in members and str(t) != ev.actor_id]
        if not valid_targets:
            continue
        # Skip lead's broadcast fan-out (e.g. initial task dispatch to >=2 peers without artifacts)
        if ev.actor_id == lead_id and len(valid_targets) > 1 and not ev.data.get("artifact_refs"):
            continue
        preview = str(ev.data.get("preview") or "").strip()
        arts = [str(a) for a in (ev.data.get("artifact_refs") or []) if str(a).strip()]
        for tid in valid_targets:
            direct_msgs.append(
                {
                    "seq": ev.seq,
                    "ts": ev.ts,
                    "from_id": ev.actor_id,
                    "to_id": tid,
                    "preview": preview,
                    "artifact_refs": arts,
                }
            )

    # Pair A->B requests with subsequent B->A responses, collapsing duplicate follow-ups before response
    consumed_response_seqs: set[tuple[int, str]] = set()
    exchanges: List[Dict[str, Any]] = []
    latest_by_pair: Dict[tuple[str, str], Dict[str, Any]] = {}

    for idx, msg in enumerate(direct_msgs):
        msg_key = (msg["seq"], msg["to_id"])
        if msg_key in consumed_response_seqs:
            continue
        src = msg["from_id"]
        dst = msg["to_id"]
        is_peer = src != lead_id and dst != lead_id
        kind = "peer" if is_peer else ("report" if dst == lead_id else "lead_sync")

        # Fold follow-up messages from A->B sent before B's reply arrived (or while still unresponded)
        prev_ex = latest_by_pair.get((src, dst))
        if prev_ex is not None and (
            prev_ex["status"] == "sent"
            or (prev_ex["response_seq"] is not None and msg["seq"] < prev_ex["response_seq"])
        ):
            prev_ex["message_count"] += 1
            prev_ex["latest_seq"] = msg["seq"]
            prev_ex["latest_ts"] = msg["ts"]
            if msg["artifact_refs"]:
                had_arts = bool(prev_ex["artifact_refs"])
                prev_ex["artifact_refs"] = list(
                    dict.fromkeys([*prev_ex["artifact_refs"], *msg["artifact_refs"]])
                )
                if not had_arts and msg["preview"]:
                    prev_ex["preview"] = msg["preview"][:180]
            continue

        # Look ahead for B -> A reply
        reply: Optional[Dict[str, Any]] = None
        for nxt in direct_msgs[idx + 1 :]:
            nxt_key = (nxt["seq"], nxt["to_id"])
            if nxt_key in consumed_response_seqs:
                continue
            if nxt["from_id"] == dst and nxt["to_id"] == src:
                reply = nxt
                consumed_response_seqs.add(nxt_key)
                break

        attached_update: Optional[Dict[str, Any]] = None
        if reply is not None and reply["artifact_refs"]:
            # Only attribute an artifact update when the reply EXPLICITLY references that artifact!
            ref_set = set(reply["artifact_refs"])
            for w in writes_by_author.get(dst, []):
                if msg["seq"] < w["seq"] <= reply["seq"] and w["name"] in ref_set:
                    attached_update = {
                        "name": w["name"],
                        "version": w["version"],
                        "summary": w["summary"],
                    }

        if reply is None:
            ex_status = "sent"
        elif reply["artifact_refs"]:
            ex_status = "with_artifact"
        else:
            ex_status = "exchanged"

        entry: Dict[str, Any] = {
            "id": f"ex_{msg['seq']}_{src}_{dst}",
            "kind": kind,
            "from_id": src,
            "from_name": names.get(src, src),
            "to_id": dst,
            "to_name": names.get(dst, dst),
            "seq": msg["seq"],
            "latest_seq": msg["seq"],
            "ts": msg["ts"],
            "latest_ts": msg["ts"],
            "preview": msg["preview"][:180],
            "artifact_refs": list(msg["artifact_refs"]),
            "message_count": 1,
            "status": ex_status,
            "response_seq": reply["seq"] if reply else None,
            "response_ts": reply["ts"] if reply else None,
            "response_preview": reply["preview"][:180] if reply else None,
            "response_artifacts": list(reply["artifact_refs"]) if reply else [],
            "triggered_artifact": attached_update,
        }
        exchanges.append(entry)
        latest_by_pair[(src, dst)] = entry

    # Sort peer exchanges first (newest first within each group) for immediate scanability
    peer_exchanges = [e for e in exchanges if e["kind"] == "peer"]
    other_exchanges = [e for e in exchanges if e["kind"] != "peer"]

    return {
        "active_waits": active_waits,
        "exchanges": [*peer_exchanges, *other_exchanges][-24:],
        "peer_count": len(peer_exchanges),
        "revisions": revisions[-12:],
        "total_exchanges": len(exchanges),
    }


def project_run_view(
    *,
    spec: RunSpec,
    phase: RunPhase,
    members: Dict[str, MemberState],
    tasks: Dict[str, TaskItem],
    artifacts: Dict[str, ArtifactMeta],
    events: Sequence[CollabEvent],
    budget: BudgetTracker,
    pending_decision: Optional[PendingDecision],
    last_seq: int,
    last_seen_seq: int = 0,
    pause_reason: Optional[str] = None,
    final_summary: Optional[str] = None,
    deliverable_artifacts: Optional[List[str]] = None,
    completion_kind: Optional[str] = None,
    incomplete_required_tasks: Optional[Sequence[Dict[str, Any]]] = None,
    created_at: float = 0.0,
    updated_at: float = 0.0,
    member_telemetry: Optional[Dict[str, Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Build complete frontend workbench ViewModel purely from runtime state + log."""
    names: Dict[str, str] = {
        m.spec.agent_id: m.spec.name for m in members.values()
    }
    for tid, t in tasks.items():
        names[f"task:{tid}"] = f"任务「{t.title}」"

    inc_tasks = [
        {
            **t,
            "owner_name": names.get(str(t.get("owner_id") or ""), "未认领")
            if t.get("owner_id")
            else "未认领",
        }
        for t in (incomplete_required_tasks or [])
    ]
    resolved_completion_kind = (
        completion_kind
        if completion_kind in ("full", "partial")
        else ("full" if phase == "completed" else None)
    )

    headline, needs_attention = _compute_headline(
        phase=phase,
        members=members,
        tasks=tasks,
        pending_decision=pending_decision,
        names=names,
        pause_reason=pause_reason,
        final_summary=final_summary,
        completion_kind=resolved_completion_kind,
        incomplete_required_tasks=inc_tasks,
    )

    # Members view
    member_views: List[Dict[str, Any]] = []
    counts = {"running": 0, "waiting_peer": 0, "waiting_user": 0, "idle": 0, "paused": 0, "failed": 0}
    for m in members.values():
        if m.status in counts:
            counts[m.status] += 1
        elif m.status == "queued":
            counts["running"] += 1
        owned_tasks = [
            {"id": t.id, "title": t.title, "status": t.status}
            for t in tasks.values()
            if t.owner_id == m.spec.agent_id
        ]
        wait_view = None
        if m.wait:
            wait_view = {
                "pending": list(m.wait.pending),
                "pending_labels": [names.get(p, p) for p in m.wait.pending],
                "mode": m.wait.mode,
                "reason": m.wait.reason,
            }
        telem = (member_telemetry or {}).get(m.spec.agent_id) or {}
        member_views.append(
            {
                "agent_id": m.spec.agent_id,
                "name": m.spec.name,
                "role": m.spec.role,
                "model": m.spec.model,
                "is_lead": m.spec.is_lead,
                "status": m.status,
                "status_label": MEMBER_STATUS_LABELS.get(m.status, m.status),
                "note": m.note,
                "latest_action": telem.get("latest_action") or m.note,
                "tool_calls_count": int(telem.get("tool_calls_count") or 0),
                "active_tool": telem.get("active_tool"),
                "last_reply": (m.last_reply or "")[:240],
                "last_error": m.last_error,
                "paused_by_user": m.paused_by_user,
                "wait": wait_view,
                "tasks": owned_tasks,
                "usage": m.usage.to_dict(),
                "last_active_at": m.last_active_at,
            }
        )

    # Task-centric work_groups (ready for both list workbench and future 2D table layout)
    work_groups: List[Dict[str, Any]] = []
    for t in tasks.values():
        member_ids = [t.owner_id] if t.owner_id and t.owner_id in members else []
        waiting_on = [
            dep for dep in t.depends_on if dep in tasks and tasks[dep].status != "completed"
        ]
        stale_task_arts = [
            {
                "name": ref,
                "recorded_version": rec_v,
                "latest_version": artifacts[ref].version,
            }
            for ref, rec_v in t.artifact_versions.items()
            if ref in artifacts and artifacts[ref].version > rec_v
        ]
        work_groups.append(
            {
                "id": t.id,
                "title": t.title,
                "description": t.description,
                "status": t.status,
                "required": t.required,
                "owner_id": t.owner_id,
                "owner_name": names.get(t.owner_id or "", "未认领") if t.owner_id else "未认领",
                "completed_by": t.completed_by,
                "completed_by_name": names.get(t.completed_by, t.completed_by) if t.completed_by else None,
                "member_ids": member_ids,
                "depends_on": list(t.depends_on),
                "waiting_on": waiting_on,
                "artifact_refs": list(t.artifact_refs),
                "artifact_versions": dict(t.artifact_versions),
                "stale_artifacts": stale_task_arts,
                "note": t.note,
                "updated_at": t.updated_at,
            }
        )

    # Lightweight stale-reference hints: members who read an older version of an updated artifact
    stale_references: List[Dict[str, Any]] = []
    for m in members.values():
        for art_name, seen_ver in m.read_artifact_versions.items():
            art = artifacts.get(art_name)
            if art is not None and art.version > seen_ver:
                stale_references.append(
                    {
                        "agent_id": m.spec.agent_id,
                        "member_name": m.spec.name,
                        "artifact_name": art_name,
                        "read_version": seen_ver,
                        "latest_version": art.version,
                    }
                )

    # Timeline & "Since you left" digest
    timeline: List[Dict[str, Any]] = []
    all_since_last_seen: List[Dict[str, Any]] = []
    # Only include visible events (skip noisy internal wake/sleep churn from main timeline)
    for ev in events:
        if ev.type in ("member.woke", "member.slept"):
            continue
        title, detail = _format_event_text(ev, names)
        entry = {
            "seq": ev.seq,
            "type": ev.type,
            "category": _event_category(ev.type),
            "ts": ev.ts,
            "actor_id": ev.actor_id,
            "actor_name": names.get(ev.actor_id or "", ev.actor_id or "系统"),
            "title": title,
            "detail": detail,
            "data": ev.data,
        }
        timeline.append(entry)
        if ev.seq > last_seen_seq and (
            ev.type in _MILESTONE_TYPES
            or (ev.type == "message.sent" and bool(ev.data.get("artifact_refs")))
        ):
            all_since_last_seen.append(entry)

    # Count total unread milestones BEFORE truncating preview digest to latest 8!
    unread_milestones_total = len(all_since_last_seen)
    since_last_seen = all_since_last_seen[-8:]
    timeline = timeline[-150:]

    collaborations = _build_collaborations(
        events=events,
        members=members,
        artifacts=artifacts,
        names=names,
        lead_id=spec.lead_id,
    )

    # Derive live collaboration topology links (waits + recent inter-member handoffs)
    links: List[Dict[str, Any]] = []
    seen_link_keys: set[tuple[str, str, str]] = set()
    for m in members.values():
        if m.wait and m.wait.pending:
            for dep in m.wait.pending:
                target_mid = dep
                if dep.startswith("task:"):
                    t_obj = tasks.get(dep[len("task:") :])
                    target_mid = t_obj.owner_id if (t_obj and t_obj.owner_id) else ""
                if target_mid and target_mid in members and target_mid != m.spec.agent_id:
                    k = (m.spec.agent_id, target_mid, "waiting")
                    if k not in seen_link_keys:
                        seen_link_keys.add(k)
                        links.append(
                            {
                                "from_id": m.spec.agent_id,
                                "from_name": m.spec.name,
                                "to_id": target_mid,
                                "to_name": names.get(target_mid, target_mid),
                                "kind": "waiting",
                                "label": (m.wait.reason or f"等待 {names.get(target_mid, target_mid)}")[:42],
                                "ts": updated_at,
                                "active": True,
                            }
                        )
    for ev in reversed(events[-60:]):
        if ev.type == "message.sent" and ev.actor_id in members:
            to_raw = ev.data.get("to") or []
            to_list = to_raw if isinstance(to_raw, list) else [to_raw]
            arts = ev.data.get("artifact_refs") or []
            preview_line = str(ev.data.get("preview") or "").strip().splitlines()[0][:36] if ev.data.get("preview") else ""
            label = f"交付 {', '.join(arts)}" if arts else (preview_line or "发送消息")
            kind = "artifact" if arts else "message"
            for tgt in to_list:
                tid = str(tgt)
                if tid in members and tid != ev.actor_id:
                    k = (ev.actor_id, tid, kind)
                    if k not in seen_link_keys and len(links) < 8:
                        seen_link_keys.add(k)
                        links.append(
                            {
                                "from_id": ev.actor_id,
                                "from_name": names.get(ev.actor_id, ev.actor_id),
                                "to_id": tid,
                                "to_name": names.get(tid, tid),
                                "kind": kind,
                                "label": label[:42],
                                "ts": ev.ts,
                                "active": False,
                            }
                        )

    phase_label = (
        "部分交付"
        if phase == "completed" and resolved_completion_kind == "partial"
        else PHASE_LABELS.get(phase, phase)
    )

    return {
        "run_id": spec.run_id,
        "scene_id": spec.scene_id,
        "session_id": spec.session_id,
        "goal": spec.goal,
        "lead_id": spec.lead_id,
        "plugin_name": spec.plugin_name,
        "phase": phase,
        "phase_label": phase_label,
        "completion_kind": resolved_completion_kind,
        "incomplete_required_tasks": inc_tasks,
        "headline": headline,
        "needs_user_attention": needs_attention,
        "pause_reason": pause_reason,
        "final_summary": final_summary,
        "deliverable_artifacts": list(deliverable_artifacts or []),
        "last_seq": last_seq,
        "last_seen_seq": last_seen_seq,
        "unread_milestones": unread_milestones_total,
        "created_at": created_at,
        "updated_at": updated_at,
        "counts": {
            "members_total": len(members),
            "tasks_total": len(tasks),
            "tasks_completed": sum(1 for t in tasks.values() if t.status == "completed"),
            "artifacts_total": len(artifacts),
            **counts,
        },
        "members": member_views,
        "tasks": [t.to_dict() for t in tasks.values()],
        "work_groups": work_groups,
        "artifacts": [a.to_dict() for a in artifacts.values()],
        "stale_references": stale_references,
        "links": links,
        "collaborations": collaborations,
        "pending_decision": pending_decision.to_dict() if pending_decision else None,
        "since_last_seen": list(reversed(since_last_seen)),
        "timeline": timeline,
        "usage": budget.to_dict(),
    }
