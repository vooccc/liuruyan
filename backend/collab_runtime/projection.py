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
    RoundState,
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
        "task.submitted",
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
        if d.get("takeover_by_lead"):
            return f"{actor} 接管「{d.get('title', '')}」", str(d.get("reason") or d.get("note") or "")
        return f"{actor} 开始推进「{d.get('title', '')}」", str(d.get("note") or "")
    if et == "task.submitted":
        arts = d.get("artifact_refs") or []
        art_txt = f" · 产出：{', '.join(arts)}" if arts else ""
        return f"{actor} 提交待验收「{d.get('title', '')}」", (str(d.get("note") or "") + art_txt).strip()
    if et == "task.completed":
        arts = d.get("artifact_refs") or []
        art_txt = f" · 产出：{', '.join(arts)}" if arts else ""
        if d.get("review_state") == "accepted" or d.get("accepted_by_lead"):
            verb = "已验收"
        elif d.get("completed_by_lead"):
            verb = "代结单"
        else:
            verb = "完成"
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
    paused_blocking_members: Optional[Sequence[Dict[str, Any]]] = None,
    stalled_members: Optional[Sequence[Dict[str, Any]]] = None,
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

    # Running: build crisp situation-first summary (avoid echoing raw done/total count already shown in header)
    running_ids = {m.spec.agent_id for m in members.values() if m.status == "running"}
    queued_ids = {m.spec.agent_id for m in members.values() if m.status == "queued"}
    running_names = [names[m.spec.agent_id] for m in members.values() if m.status == "running"]
    waiting_peer = [m for m in members.values() if m.status == "waiting_peer" and m.wait]
    in_progress_tasks = [t for t in tasks.values() if t.status == "in_progress"]
    open_tasks = [t for t in tasks.values() if t.status != "completed"]
    paused_by_user_members = [m for m in members.values() if m.paused_by_user]
    paused_user_ids = {m.spec.agent_id for m in paused_by_user_members}

    if not running_ids and not queued_ids:
        if paused_blocking_members is not None:
            if paused_blocking_members:
                p_names = "、".join(
                    str(item.get("name") or names.get(str(item.get("agent_id") or ""), ""))
                    for item in paused_blocking_members[:3]
                )
                return f"成员 {p_names} 已单独暂停，恢复后自动继续推进。", True
        elif paused_by_user_members:
            waited_member_ids: set[str] = set()
            waited_task_ids: set[str] = set()
            for w in waiting_peer:
                if w.wait:
                    for target in w.wait.pending:
                        if target.startswith("task:"):
                            waited_task_ids.add(target[len("task:") :])
                        else:
                            waited_member_ids.add(target)
            blocking_paused = [
                m
                for m in paused_by_user_members
                if m.resume_pending
                or m.spec.is_lead
                or m.spec.agent_id in waited_member_ids
                or any(t.owner_id == m.spec.agent_id for t in open_tasks)
                or any(t.id in waited_task_ids and t.owner_id == m.spec.agent_id for t in tasks.values())
            ]
            if blocking_paused:
                p_names = "、".join(names.get(m.spec.agent_id, m.spec.name) for m in blocking_paused[:3])
                return f"成员 {p_names} 已单独暂停，恢复后自动继续推进。", True

    if stalled_members:
        first_s = stalled_members[0]
        s_name = str(first_s.get("name") or names.get(str(first_s.get("agent_id") or ""), "成员"))
        s_reason = str(first_s.get("reason") or "长时间无新增进度")
        return f"{s_name}：{s_reason}。", True

    active_working_tasks = [
        t
        for t in in_progress_tasks
        if t.review_state != "pending_review" and t.owner_id not in paused_user_ids
    ]
    reviewing_tasks = [
        t
        for t in in_progress_tasks
        if t.review_state == "pending_review" and t.owner_id and t.owner_id in running_ids
    ]
    pending_review_tasks = [
        t
        for t in in_progress_tasks
        if t.review_state == "pending_review" and not (t.owner_id and t.owner_id in running_ids)
    ]

    lead_member = next((m for m in members.values() if m.spec.is_lead), None)
    lead_name = lead_member.spec.name if lead_member else "主理人"

    if active_working_tasks or reviewing_tasks:
        phrases: List[str] = []
        for t in active_working_tasks[:2]:
            owner = names.get(t.owner_id or "", "") if t.owner_id else ""
            if owner:
                phrases.append(f"{owner}正在推进「{t.title}」")
            else:
                phrases.append(f"正在推进「{t.title}」")
        for t in reviewing_tasks[: max(0, 2 - len(phrases))]:
            owner = names.get(t.owner_id or "", "") if t.owner_id else ""
            if owner:
                phrases.append(f"{owner}正在复核「{t.title}」")
            else:
                phrases.append(f"正在复核「{t.title}」")
        total_active = len(active_working_tasks) + len(reviewing_tasks)
        suffix = f" 等 {total_active} 项并行中" if total_active > 2 else ""
        return f"{'，'.join(phrases)}{suffix}。", False

    if pending_review_tasks:
        first_t = pending_review_tasks[0]
        owner = names.get(first_t.owner_id or "", "") if first_t.owner_id else ""
        if lead_member and lead_member.spec.agent_id in running_ids:
            return f"{lead_name}正在验收「{first_t.title}」。", False
        if owner:
            return f"{owner}已提交「{first_t.title}」，待{lead_name}验收。", False
        return f"「{first_t.title}」已提交，待{lead_name}验收。", False

    if running_names:
        return f"{'、'.join(running_names[:3])} 正在自主推进中，暂时不用你处理。", False

    if waiting_peer:
        w = waiting_peer[0]
        w_name = names.get(w.spec.agent_id, w.spec.agent_id)
        dep = w.wait.pending[0] if w.wait and w.wait.pending else ""
        dep_name = names.get(dep, dep)
        if dep.startswith("task:"):
            dep_task = tasks.get(dep[len("task:") :])
            if dep_task and dep_task.owner_id:
                dep_name = names.get(dep_task.owner_id, dep_task.title)
            elif dep_task:
                dep_name = dep_task.title
        return f"{w_name} 正等待 {dep_name} 完成后自动续接。", False

    if open_tasks:
        next_titles = "、".join(f"「{t.title}」" for t in open_tasks[:2])
        return f"待推进 {next_titles}，团队正在调度认领。", False

    return "全员协同运行中，暂时不用你处理。", False


def _build_collaborations(
    *,
    events: Sequence[CollabEvent],
    members: Dict[str, MemberState],
    artifacts: Dict[str, ArtifactMeta],
    names: Dict[str, str],
    lead_id: str,
    rounds: Optional[Sequence[RoundState]] = None,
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

    # Assign canonical round_index to every event (P1-9):
    # 1. Explicit `ev.round_index` if present
    # 2. Otherwise map `ev.seq` against authoritative `rounds` start_seq ranges (never mis-starts at Round 1 on >500-event legacy archives!)
    # 3. Fallback boundary scan only when `rounds` is unavailable
    round_ranges: List[tuple[int, int]] = (
        sorted((r.start_seq, r.round_index) for r in rounds) if rounds else []
    )
    event_rounds: List[tuple[int, CollabEvent]] = []
    scan_round = 1
    scan_completed = False
    for ev in events:
        if ev.round_index is not None:
            r_idx = ev.round_index
            scan_round = r_idx
            if ev.type == "run.completed":
                scan_completed = True
            elif ev.type == "user.interjected" and scan_completed:
                scan_completed = False
        elif round_ranges:
            r_idx = round_ranges[0][1]
            for start_s, candidate_r in round_ranges:
                if ev.seq >= start_s:
                    r_idx = candidate_r
                else:
                    break
        else:
            if ev.type == "user.interjected" and scan_completed:
                scan_round += 1
                scan_completed = False
            elif ev.type == "run.completed":
                scan_completed = True
            r_idx = scan_round
        event_rounds.append((r_idx, ev))

    # Collect artifact revisions (v2+) and track writes by author with round_index for exchange attribution
    revisions: List[Dict[str, Any]] = []
    writes_by_author: Dict[str, List[Dict[str, Any]]] = {}
    for ev_round, ev in event_rounds:
        if ev.type != "artifact.written":
            continue
        ver = int(ev.data.get("version") or 1)
        art_name = str(ev.data.get("name") or "")
        author_id = ev.actor_id or str(ev.data.get("updated_by") or "")
        rec = {
            "round_index": ev_round,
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

    # Expand direct member-to-member message events strictly scoped by round_index (P1-6):
    # - Group discussions merge ONLY within the SAME round_index & participant set
    # - Bilateral request/reply pairing & follow-up folding occur ONLY within the SAME round_index
    direct_msgs: List[Dict[str, Any]] = []
    group_exchanges: List[Dict[str, Any]] = []
    active_group_by_key: Dict[tuple[int, frozenset[str]], Dict[str, Any]] = {}
    _GROUP_MERGE_WINDOW_SEC = 600.0

    for ev_round, ev in event_rounds:
        if ev.type != "message.sent" or not ev.actor_id or ev.actor_id not in members:
            continue
        to_raw = ev.data.get("to") or []
        to_list = to_raw if isinstance(to_raw, list) else [to_raw]
        valid_targets = list(
            dict.fromkeys(str(t) for t in to_list if str(t) in members and str(t) != ev.actor_id)
        )
        if not valid_targets:
            continue
        # Skip lead's broadcast fan-out (e.g. initial task dispatch to >=2 peers without artifacts)
        if ev.actor_id == lead_id and len(valid_targets) > 1 and not ev.data.get("artifact_refs"):
            continue
        preview = str(ev.data.get("preview") or "").strip()
        arts = [str(a) for a in (ev.data.get("artifact_refs") or []) if str(a).strip()]
        if ev.actor_id != lead_id and len(valid_targets) > 1:
            group_key = (ev_round, frozenset([ev.actor_id, *valid_targets]))
            prev_group = active_group_by_key.get(group_key)
            if (
                prev_group is not None
                and (ev.ts - float(prev_group["latest_ts"] or 0.0)) <= _GROUP_MERGE_WINDOW_SEC
            ):
                prev_group["message_count"] += 1
                prev_group["latest_seq"] = ev.seq
                prev_group["latest_ts"] = ev.ts
                if ev.actor_id != prev_group["from_id"]:
                    prev_group["response_seq"] = ev.seq
                    prev_group["response_ts"] = ev.ts
                    prev_group["response_preview"] = preview[:180]
                    if arts:
                        prev_group["response_artifacts"] = list(
                            dict.fromkeys([*prev_group["response_artifacts"], *arts])
                        )
                    prev_group["status"] = (
                        "with_artifact"
                        if (prev_group["response_artifacts"] or arts)
                        else "exchanged"
                    )
                elif arts:
                    prev_group["artifact_refs"] = list(
                        dict.fromkeys([*prev_group["artifact_refs"], *arts])
                    )
                prev_group["messages"].append(
                    {
                        "seq": ev.seq,
                        "ts": ev.ts,
                        "from_id": ev.actor_id,
                        "from_name": names.get(ev.actor_id, ev.actor_id),
                        "preview": preview[:180],
                        "artifact_refs": arts,
                    }
                )
                continue

            to_names = [names.get(tid, tid) for tid in valid_targets]
            participant_ids = [ev.actor_id, *valid_targets]
            participant_names = [names.get(pid, pid) for pid in participant_ids]
            grp_entry: Dict[str, Any] = {
                "id": f"ex_{ev.seq}_{ev.actor_id}_group",
                "round_index": ev_round,
                "kind": "peer",
                "is_group": True,
                "from_id": ev.actor_id,
                "from_name": names.get(ev.actor_id, ev.actor_id),
                "to_id": valid_targets[0],
                "to_name": "、".join(to_names),
                "to_ids": valid_targets,
                "to_names": to_names,
                "participant_ids": participant_ids,
                "participant_names": participant_names,
                "seq": ev.seq,
                "latest_seq": ev.seq,
                "ts": ev.ts,
                "latest_ts": ev.ts,
                "preview": preview[:180],
                "artifact_refs": arts,
                "message_count": 1,
                "status": "with_artifact" if arts else "sent",
                "response_seq": None,
                "response_ts": None,
                "response_preview": None,
                "response_artifacts": [],
                "triggered_artifact": None,
                "messages": [
                    {
                        "seq": ev.seq,
                        "ts": ev.ts,
                        "from_id": ev.actor_id,
                        "from_name": names.get(ev.actor_id, ev.actor_id),
                        "preview": preview[:180],
                        "artifact_refs": arts,
                    }
                ],
            }
            group_exchanges.append(grp_entry)
            active_group_by_key[group_key] = grp_entry
            continue
        for tid in valid_targets:
            direct_msgs.append(
                {
                    "round_index": ev_round,
                    "seq": ev.seq,
                    "ts": ev.ts,
                    "from_id": ev.actor_id,
                    "to_id": tid,
                    "preview": preview,
                    "artifact_refs": arts,
                }
            )

    # Pair A->B requests with subsequent B->A responses strictly within the SAME round_index
    consumed_response_seqs: set[tuple[int, str]] = set()
    exchanges: List[Dict[str, Any]] = []
    latest_by_pair: Dict[tuple[int, str, str], Dict[str, Any]] = {}

    for idx, msg in enumerate(direct_msgs):
        msg_key = (msg["seq"], msg["to_id"])
        if msg_key in consumed_response_seqs:
            continue
        msg_round = msg["round_index"]
        src = msg["from_id"]
        dst = msg["to_id"]
        is_peer = src != lead_id and dst != lead_id
        kind = "peer" if is_peer else ("report" if dst == lead_id else "lead_sync")

        # Fold follow-up messages from A->B ONLY within the same round before B's reply arrived
        prev_ex = latest_by_pair.get((msg_round, src, dst))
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

        # Look ahead for B -> A reply ONLY within the SAME round_index (P1-6: never pair across rounds!)
        reply: Optional[Dict[str, Any]] = None
        for nxt in direct_msgs[idx + 1 :]:
            if nxt["round_index"] != msg_round:
                break
            nxt_key = (nxt["seq"], nxt["to_id"])
            if nxt_key in consumed_response_seqs:
                continue
            if nxt["from_id"] == dst and nxt["to_id"] == src:
                reply = nxt
                consumed_response_seqs.add(nxt_key)
                break

        attached_update: Optional[Dict[str, Any]] = None
        if reply is not None and reply["artifact_refs"]:
            # Only attribute an artifact update when the reply EXPLICITLY references that artifact in the same round!
            ref_set = set(reply["artifact_refs"])
            for w in writes_by_author.get(dst, []):
                if (
                    w["round_index"] == msg_round
                    and msg["seq"] < w["seq"] <= reply["seq"]
                    and w["name"] in ref_set
                ):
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
            "round_index": msg_round,
            "kind": kind,
            "is_group": False,
            "from_id": src,
            "from_name": names.get(src, src),
            "to_id": dst,
            "to_name": names.get(dst, dst),
            "to_ids": [dst],
            "to_names": [names.get(dst, dst)],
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
        latest_by_pair[(msg_round, src, dst)] = entry

    all_exchanges = sorted([*exchanges, *group_exchanges], key=lambda item: item["seq"])

    # Prioritize recent peer exchanges first so heavy lead-reporting traffic never evicts peer collaboration!
    peer_exchanges = [e for e in all_exchanges if e["kind"] == "peer"]
    other_exchanges = [e for e in all_exchanges if e["kind"] != "peer"]
    max_items = 24
    peer_cap = 16 if len(other_exchanges) > (max_items - 16) else max_items
    kept_peers = peer_exchanges[-peer_cap:]
    other_cap = max(0, max_items - len(kept_peers))
    kept_others = other_exchanges[-other_cap:] if other_cap > 0 else []
    visible_items = [*kept_peers, *kept_others]

    # P2: Sum persisted per-round collaboration counters across ALL rounds (immune to 500-event ring & 24-item cap!)
    cumulative_peer = sum(r.peer_collab_count for r in rounds) if rounds else 0
    cumulative_total = (
        sum(r.peer_collab_count + r.other_exchange_count for r in rounds) if rounds else 0
    )
    true_peer_count = max(cumulative_peer, len(peer_exchanges))
    true_total_exchanges = max(cumulative_total, len(all_exchanges))

    return {
        "active_waits": active_waits,
        "exchanges": visible_items,
        "peer_count": true_peer_count,
        "visible_peer_count": len(kept_peers),
        "revisions": revisions[-12:],
        "total_exchanges": true_total_exchanges,
        "visible_exchanges": len(visible_items),
    }


def _build_round_deliveries(
    *,
    events: Sequence[CollabEvent],
    names: Dict[str, str],
) -> List[Dict[str, Any]]:
    """Project per-round delivery snapshots from the full event stream (never truncated by timeline window)."""
    deliveries: List[Dict[str, Any]] = []
    round_idx = 1
    cur_completed: Optional[Dict[str, Any]] = None
    cur_written_artifacts: Dict[str, int] = {}
    cur_trigger: Optional[Dict[str, Any]] = None

    for ev in events:
        if ev.type == "user.interjected" and cur_completed is not None:
            deliveries.append(cur_completed)
            round_idx += 1
            cur_completed = None
            cur_written_artifacts = {}
            target_id = ev.data.get("target_id")
            cur_trigger = {
                "seq": ev.seq,
                "ts": ev.ts,
                "content": str(ev.data.get("content") or ""),
                "target_id": target_id,
                "target_name": names.get(str(target_id), "全厅") if target_id else "全厅",
            }
            continue

        if ev.type == "artifact.written":
            art_name = str(ev.data.get("name") or "").strip()
            if art_name:
                cur_written_artifacts[art_name] = int(ev.data.get("version") or 1)
            continue

        if ev.type == "run.completed":
            comp_kind = (
                ev.data.get("completion_kind")
                if ev.data.get("completion_kind") in ("full", "partial")
                else "full"
            )
            raw_inc = ev.data.get("incomplete_required_tasks") or []
            formatted_inc = [
                {
                    **t,
                    "owner_name": names.get(str(t.get("owner_id") or ""), "未认领")
                    if t.get("owner_id")
                    else "未认领",
                }
                for t in raw_inc
                if isinstance(t, dict)
            ]
            raw_deliv_arts = [
                str(a) for a in (ev.data.get("deliverable_artifacts") or []) if str(a).strip()
            ]
            raw_deliv_vers = {
                str(k): int(v)
                for k, v in (ev.data.get("deliverable_versions") or {}).items()
                if str(k).strip()
            }
            cur_completed = {
                "round_index": round_idx,
                "seq": ev.seq,
                "ts": ev.ts,
                "summary": str(ev.data.get("summary") or ""),
                "deliverable_artifacts": raw_deliv_arts,
                "deliverable_versions": raw_deliv_vers,
                "written_artifacts": [
                    {"name": n, "version": v} for n, v in cur_written_artifacts.items()
                ],
                "completion_kind": comp_kind,
                "incomplete_required_tasks": formatted_inc,
                "trigger": cur_trigger,
            }

    if cur_completed is not None:
        deliveries.append(cur_completed)

    return deliveries


def _derive_round_views_from_events(
    *,
    events: Sequence[CollabEvent],
    members: Dict[str, MemberState],
    names: Dict[str, str],
    lead_id: str,
    created_at: float,
) -> List[Dict[str, Any]]:
    """Fallback round derivation when `project_run_view` is called directly without persisted `rounds`."""
    derived: List[RoundState] = [
        RoundState(round_index=1, start_seq=0, start_ts=created_at, status="running")
    ]
    for ev in events:
        cur = derived[-1]
        et = ev.type
        d = ev.data or {}
        if et == "user.interjected":
            target_id = d.get("target_id")
            target_name = names.get(str(target_id), "全厅") if target_id else "全厅"
            content = str(d.get("content") or "")
            if cur.status == "completed":
                derived.append(
                    RoundState(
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
                )
            else:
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
            continue

        if et == "run.started" and cur.start_seq == 0:
            cur.start_seq = ev.seq
            cur.start_ts = ev.ts
            continue

        aid = ev.actor_id
        if aid and aid in members and et in (
            "task.created",
            "task.claimed",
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
                if sid and sid in members:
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
        elif et == "task.created":
            tid = str(d.get("task_id") or "").strip()
            if tid and tid not in cur.task_ids:
                cur.task_ids.append(tid)
        elif et == "artifact.written":
            art_name = str(d.get("name") or "").strip()
            if art_name:
                cur.written_artifacts[art_name] = int(d.get("version") or 1)
        elif et == "message.sent" and aid and aid in members:
            to_raw = d.get("to") or []
            to_list = to_raw if isinstance(to_raw, list) else [to_raw]
            arts = [str(a) for a in (d.get("artifact_refs") or []) if str(a).strip()]
            cur.record_message_sent(
                seq=ev.seq,
                ts=ev.ts,
                actor_id=aid,
                to_raw=to_raw,
                lead_id=lead_id,
                artifact_refs=arts,
                valid_member_ids=list(members.keys()),
            )
            is_lead_broadcast = aid == lead_id and len([t for t in to_list if t]) > 1
            if not is_lead_broadcast or aid not in cur.member_summaries:
                cur.member_summaries[aid] = {
                    "seq": ev.seq,
                    "ts": ev.ts,
                    "preview": str(d.get("preview") or "")[:240],
                    "artifact_refs": arts,
                    "source": "message",
                }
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
                    "owner_name": names.get(str(t.get("owner_id") or ""), "未认领")
                    if t.get("owner_id")
                    else "未认领",
                }
                for t in raw_inc
                if isinstance(t, dict)
            ]
            cur.delivery = {
                "round_index": cur.round_index,
                "seq": ev.seq,
                "ts": ev.ts,
                "summary": str(d.get("summary") or ""),
                "deliverable_artifacts": [
                    str(a) for a in (d.get("deliverable_artifacts") or []) if str(a).strip()
                ],
                "deliverable_versions": {
                    str(k): int(v)
                    for k, v in (d.get("deliverable_versions") or {}).items()
                    if str(k).strip()
                },
                "written_artifacts": [
                    {"name": n, "version": v} for n, v in cur.written_artifacts.items()
                ],
                "completion_kind": comp_kind,
                "incomplete_required_tasks": formatted_inc,
                "trigger": dict(cur.trigger) if isinstance(cur.trigger, dict) else None,
            }

    return [_serialize_round_view(r) for r in derived]


def _serialize_round_view(r: RoundState) -> Dict[str, Any]:
    return {
        "round_index": r.round_index,
        "start_seq": r.start_seq,
        "end_seq": r.end_seq,
        "start_ts": r.start_ts,
        "end_ts": r.end_ts,
        "status": r.status,
        "trigger": dict(r.trigger) if isinstance(r.trigger, dict) else None,
        "participant_ids": list(r.participant_ids),
        "task_ids": list(r.task_ids),
        "written_artifacts": [
            {"name": n, "version": v} for n, v in r.written_artifacts.items()
        ],
        "member_summaries": {
            k: dict(v) for k, v in r.member_summaries.items() if isinstance(v, dict)
        },
        "mid_interjections": [
            dict(m) for m in r.mid_interjections if isinstance(m, dict)
        ],
        "delivery": dict(r.delivery) if isinstance(r.delivery, dict) else None,
        "peer_collab_count": int(r.peer_collab_count),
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
    rounds: Optional[Sequence[RoundState]] = None,
    pause_reason: Optional[str] = None,
    final_summary: Optional[str] = None,
    deliverable_artifacts: Optional[List[str]] = None,
    completion_kind: Optional[str] = None,
    incomplete_required_tasks: Optional[Sequence[Dict[str, Any]]] = None,
    created_at: float = 0.0,
    updated_at: float = 0.0,
    member_telemetry: Optional[Dict[str, Dict[str, Any]]] = None,
    paused_blocking_members: Optional[Sequence[Dict[str, Any]]] = None,
    stalled_members: Optional[Sequence[Dict[str, Any]]] = None,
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
        paused_blocking_members=paused_blocking_members,
        stalled_members=stalled_members,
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
            {"id": t.id, "title": t.title, "status": t.status, "review_state": t.review_state}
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

    # Count reopen rounds per task and derive downstream handoff recipients deterministically
    reopen_counts: Dict[str, int] = {}
    for ev in events:
        if ev.type == "task.reopened":
            tid = str(ev.data.get("task_id") or "")
            if tid:
                reopen_counts[tid] = reopen_counts.get(tid, 0) + 1

    downstream_by_task: Dict[str, List[str]] = {}
    downstream_task_objs: Dict[str, List[TaskItem]] = {}
    for dt in tasks.values():
        for dep_id in dt.depends_on:
            downstream_task_objs.setdefault(dep_id, []).append(dt)
            if dt.owner_id:
                arr = downstream_by_task.setdefault(dep_id, [])
                if dt.owner_id not in arr:
                    arr.append(dt.owner_id)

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
        ds_ids = [mid for mid in downstream_by_task.get(t.id, []) if mid != t.owner_id]
        ds_tasks = [
            {
                "id": dt.id,
                "title": dt.title,
                "owner_id": dt.owner_id,
                "owner_name": names.get(dt.owner_id or "", "未认领") if dt.owner_id else "未认领",
                "status": dt.status,
                "waiting_on": [
                    dep for dep in dt.depends_on if dep in tasks and tasks[dep].status != "completed"
                ],
            }
            for dt in downstream_task_objs.get(t.id, [])
            if dt.id != t.id
        ]
        created_by_name = (
            names.get(t.created_by, "你" if t.created_by == "user" else t.created_by)
            if t.created_by
            else ""
        )
        work_groups.append(
            {
                "id": t.id,
                "title": t.title,
                "description": t.description,
                "status": t.status,
                "required": t.required,
                "owner_id": t.owner_id,
                "owner_name": names.get(t.owner_id or "", "未认领") if t.owner_id else "未认领",
                "created_by": t.created_by,
                "created_by_name": created_by_name,
                "downstream_ids": ds_ids,
                "downstream_names": [names.get(mid, mid) for mid in ds_ids],
                "downstream_tasks": ds_tasks,
                "reopened_count": reopen_counts.get(t.id, 0),
                "completed_by": t.completed_by,
                "completed_by_name": names.get(t.completed_by, t.completed_by) if t.completed_by else None,
                "review_state": t.review_state,
                "submitted_at": t.submitted_at,
                "member_ids": member_ids,
                "depends_on": list(t.depends_on),
                "waiting_on": waiting_on,
                "artifact_refs": list(t.artifact_refs),
                "artifact_versions": dict(t.artifact_versions),
                "stale_artifacts": stale_task_arts,
                "note": t.note,
                "round_index": t.round_index,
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
        ev_data = ev.data
        if ev.type == "message.sent" and isinstance(ev_data, dict) and "content" in ev_data:
            ev_data = {k: v for k, v in ev_data.items() if k != "content"}
        entry = {
            "seq": ev.seq,
            "type": ev.type,
            "category": _event_category(ev.type),
            "ts": ev.ts,
            "actor_id": ev.actor_id,
            "actor_name": names.get(ev.actor_id or "", ev.actor_id or "系统"),
            "title": title,
            "detail": detail,
            "data": ev_data,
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
        rounds=rounds,
    )
    round_views = (
        [_serialize_round_view(r) for r in rounds]
        if rounds
        else _derive_round_views_from_events(
            events=events,
            members=members,
            names=names,
            lead_id=spec.lead_id,
            created_at=created_at,
        )
    )
    round_deliveries = [
        rv["delivery"] for rv in round_views if isinstance(rv.get("delivery"), dict)
    ]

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
        "paused_blocking_members": list(paused_blocking_members) if paused_blocking_members is not None else [],
        "stalled_members": list(stalled_members) if stalled_members is not None else [],
        "pause_reason": pause_reason,
        "final_summary": final_summary,
        "deliverable_artifacts": list(deliverable_artifacts or []),
        "rounds": round_views,
        "round_deliveries": round_deliveries,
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
