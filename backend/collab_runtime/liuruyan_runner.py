"""Production `AgentTurnRunner` adapter bridging `collab_runtime` to 柳如烟 `Agent`.

Preserves every core engineering discipline of 柳如烟:
- Prompt Cache stability: static system prefix (`system_extra` built once per
  member, never mutated across wakes) + per-member Append-Only `history`.
- Concurrency isolation: all per-wake state (`call_config`, `permission_mode`,
  `working_directory`, `collab_turn_binding`, `skip_memory`) set exclusively via
  `ContextVar`s.
- Memory hygiene: `defer_refine=True` during autonomous runs so mid-run chatter
  never pollutes `MEMORY.md` or social affinity.
- Real cloud usage accounting via `CollabTurnBinding` usage sink.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from .models import (
    SYSTEM_ENDPOINT,
    USER_ENDPOINT,
    AgentTurnRunner,
    ErrorKind,
    TurnContext,
    TurnResult,
)
from .tools import CollabTurnBinding, bind_collab_turn

logger = logging.getLogger(__name__)

# Compact middle turns once a member's private history exceeds this many entries
_HISTORY_COMPACT_TRIGGER = 28
_HISTORY_KEEP_RECENT = 10
# 外部原生智能体单轮输出达到此长度（或名下有指派任务）时自动沉淀为共享制品，避免长文撑爆主理人邮箱
_ACP_ARTIFACT_THRESHOLD_CHARS = 600
_ACP_HANDOFF_PREVIEW_CHARS = 1200
_SAFE_ARTIFACT_SLUG_RE = re.compile(r"[^A-Za-z0-9\u4e00-\u9fff_\-]+")
_ACP_SILENT_MARKERS = frozenset({"[[no_reply]]", "[no_reply]"})


def _is_acp_silent_reply(text: str) -> bool:
    return (text or "").strip().lower() in _ACP_SILENT_MARKERS


def _extract_concise_summary(text: str, max_len: int = 120) -> str:
    for raw_line in (text or "").splitlines():
        line = raw_line.strip().lstrip("#*- >").strip()
        if not line or line.startswith("```") or line.startswith("---"):
            continue
        line = re.sub(r"^\*+|\*+$|^_+|_+$", "", line).strip()
        if not line:
            continue
        return line[:max_len]
    cleaned = (text or "").strip()
    return cleaned[:max_len]


def _make_acp_artifact_name(ctx: TurnContext) -> str:
    """为外部原生智能体生成稳定、可读且符合沙箱校验规则的共享制品文件名。"""
    spec = ctx.member.spec
    raw_base = (spec.name or spec.engine_id or spec.agent_id).strip()
    slug = _SAFE_ARTIFACT_SLUG_RE.sub("_", raw_base).strip("_.-")
    if not slug or not re.match(r"^[A-Za-z0-9\u4e00-\u9fff]", slug):
        slug = _SAFE_ARTIFACT_SLUG_RE.sub("_", spec.agent_id).strip("_.-") or "external"

    # 若协作室内存在多个同名归一化前缀，附加 agent_id 尾段防止互相碰撞
    same_slug_count = 0
    for m in ctx.spec.members:
        m_raw = (m.name or m.engine_id or m.agent_id).strip()
        m_slug = _SAFE_ARTIFACT_SLUG_RE.sub("_", m_raw).strip("_.-")
        if m_slug.lower() == slug.lower():
            same_slug_count += 1
    if same_slug_count > 1:
        suffix = re.sub(r"[^A-Za-z0-9]+", "", spec.agent_id)[-6:] or "ext"
        slug = f"{slug[:36]}_{suffix}"
    else:
        slug = slug[:48]
    return f"{slug}_report.md"


def _build_acp_static_context(
    ctx: TurnContext,
    perm_mode: str,
    *,
    bridge_ctx_path: Optional[Path] = None,
) -> str:
    """构造外部原生智能体的静态协作上下文块（首轮注入，及冷恢复重建时自动补注）。"""
    spec = ctx.member.spec
    member_names = {m.agent_id: m.name or m.agent_id for m in ctx.spec.members}
    lead_name = member_names.get(ctx.spec.lead_id, ctx.spec.lead_id)
    perm_note = (
        "当前为【只读审查模式】，严禁修改工作区任何文件或执行会产生变更的命令。"
        if perm_mode == "readonly"
        else (
            "当前为【变更前确认模式】，修改文件或执行变更命令前会触发人工审批。"
            if perm_mode == "confirm"
            else "当前为【自动执行模式】，可直接按需读取并修改工作区文件。"
        )
    )
    peers = [
        f"{m.name}（{'主理人' if m.agent_id == ctx.spec.lead_id else (m.role or '协作成员')}）"
        for m in ctx.spec.members
        if m.agent_id != spec.agent_id
    ]
    ctx_lines = [
        f"你正在参与一次多智能体自主协作，主理人是「{lead_name}」。",
        f"本次协作总目标：{ctx.spec.goal}",
    ]
    if spec.role or spec.instruction:
        angle = " — ".join(p for p in (spec.role, spec.instruction) if p)
        ctx_lines.append(f"你的专属分工：{angle}")
    if peers:
        ctx_lines.append("其他成员：" + "、".join(peers))
    ctx_lines.append(f"权限边界：{perm_note}")
    ctx_lines.append(
        "工作方式：请充分发挥你原生的读文件、代码搜索与分析能力完成委派任务（主理人附带的文件路径仅作起点线索，你可以按调用链自由扩展查证），并输出完整、结构化、附带精确文件路径与行号依据的结论。"
        "首次交付正式报告时，系统会自动将你的报告归档为共享制品并回传给主理人，无需你调用额外协作工具；"
        "后续若收到主理人或同伴的定向复核/短评追问，请直接给出清晰简短的明确表态（系统会作为协作消息或独立补充制品回传，绝不会覆盖你已产出的正式报告）；若确需修订既有报告正文，请通过协作 CLI `board write-artifact` 显式指定文件名与版本号更新。"
        "仅当收到无需回应的纯通知消息时，回复 `[[NO_REPLY]]`；收到明确复核提问时请勿静默。"
    )
    if bridge_ctx_path is not None:
        from .bridge import COLLAB_CLI_SCRIPT_PATH

        py_exe = sys.executable
        cli_prefix = (
            f'& "{py_exe}" "{COLLAB_CLI_SCRIPT_PATH}"'
            if os.name == "nt"
            else f'"{py_exe}" "{COLLAB_CLI_SCRIPT_PATH}"'
        )
        ctx_lines.append(
            f"可选横向协作 CLI（仅当需要主动找其他成员讨论、认领/结单任务或中途读写制品时按需运行，任意工作目录可用）："
            f'{cli_prefix} --ctx "{bridge_ctx_path}" <status|send|board>'
            f"（可加 `--help` 查看参数；`send --to <成员ID或名字> --content ...` / `board claim|complete|write-artifact|read-artifact`；"
            f"含换行或 `|` `>` `$` 等特殊符号的长正文请优先写入临时文件再用 `--content-file <路径>` 传入；"
            f"重要顺序：若需写制品并发消息交接，务必先完成全部 `write-artifact` 与 `send`，最后一步再调用 `board complete` 结单，避免结单触发主理人提前收口打断后续命令）。"
        )
    return "<collab_task_context>\n" + "\n".join(ctx_lines) + "\n</collab_task_context>"


def _build_acp_turn_prompt(
    ctx: TurnContext,
    perm_mode: str,
    *,
    bridge_ctx_path: Optional[Path] = None,
    static_context_block: Optional[str] = None,
) -> str:
    """为外部原生智能体构造极简零工具任务上下文（绝不注入 5 工具原生协议，0 MCP 开销）。"""
    rt = ctx.runtime_port
    spec = ctx.member.spec
    member_names = {m.agent_id: m.name or m.agent_id for m in ctx.spec.members}
    sections: List[str] = []

    # 1. 首轮仅注入精简静态上下文；后续唤醒沿用原生常驻 ACP 会话，只传增量消息
    #    （若上游会话因超时回收或重启被迫冷新建，AcpRoleAgent 会通过 recovery_context 自动补注该静态块）
    if not ctx.history:
        sections.append(
            static_context_block
            if static_context_block is not None
            else _build_acp_static_context(ctx, perm_mode, bridge_ctx_path=bridge_ctx_path)
        )

    # 2. 本轮新增的协作消息
    referenced_artifacts: List[str] = []
    msg_blocks: List[str] = []
    for msg in ctx.incoming_messages:
        if msg.from_id == USER_ENDPOINT:
            sender = "老板"
        elif msg.from_id == SYSTEM_ENDPOINT:
            sender = "系统"
        else:
            sender = member_names.get(msg.from_id, msg.from_id)
        for ref in msg.artifact_refs or []:
            if ref and ref not in referenced_artifacts:
                referenced_artifacts.append(ref)
        ref_line = (
            f"\n（附带共享制品：{', '.join(msg.artifact_refs)}）"
            if msg.artifact_refs
            else ""
        )
        msg_blocks.append(f"[来自 {sender}]\n{msg.content}{ref_line}")
    if msg_blocks:
        sections.append("\n\n".join(msg_blocks))
    elif ctx.delta_user_prompt:
        sections.append(ctx.delta_user_prompt)

    # 3. 名下未完任务提示
    tasks_dict = getattr(rt, "tasks", None) or {}
    owned_open = [
        t
        for t in tasks_dict.values()
        if t.owner_id == spec.agent_id and t.status in ("open", "in_progress")
    ]
    if owned_open:
        task_lines = [
            f"- {t.id}: {t.title}" + (f"（{t.description}）" if t.description else "")
            for t in owned_open[:6]
        ]
        sections.append("[分配给你的当前任务]\n" + "\n".join(task_lines))

    # 4. 共享制品的本地只读文件路径（外部 Agent 用原生 read_file 直接查阅，0 MCP / 0 CLI）
    store = getattr(rt, "store", None)
    artifacts_dict = getattr(rt, "artifacts", None) or {}
    if store is not None and artifacts_dict:
        # 优先放本轮显式引用的制品，其余已有他人制品最多附 4 份作为参考索引
        ordered_refs = list(referenced_artifacts)
        for name, meta in artifacts_dict.items():
            if name not in ordered_refs and meta.owner_id != spec.agent_id:
                ordered_refs.append(name)
            if len(ordered_refs) >= 6:
                break
        path_lines: List[str] = []
        for ref in ordered_refs:
            meta = artifacts_dict.get(ref)
            if meta is None:
                continue
            try:
                p = store.resolve_artifact_path(ref)
                if p.is_file():
                    owner_label = member_names.get(meta.owner_id, meta.owner_id)
                    path_lines.append(f"- {ref} (v{meta.version}, by {owner_label}): {p}")
            except Exception:
                continue
        if path_lines:
            sections.append(
                "[可直读的共享制品本地路径（可直接用原生读文件工具查阅）]\n"
                + "\n".join(path_lines)
            )

    # 5. 统一动态运行时上下文（异常恢复说明等，与内部智能体同源消费，永不因有消息而被跳过）
    for dyn_block in (ctx.dynamic_context_blocks or []):
        clean_dyn = str(dyn_block or "").strip()
        if clean_dyn:
            sections.append(clean_dyn)

    return "\n\n".join(s for s in sections if s)


def _deliver_acp_turn_result(
    ctx: TurnContext,
    final_text: str,
    *,
    conclusion_text: Optional[str] = None,
) -> Dict[str, Any]:
    """宿主代理闭环：为外部原生智能体自动归档制品、推进指派任务、回传摘要并唤醒主理人。

    若外部智能体本轮已通过 P1 极简 CLI 主动写入制品或向目标发送消息，自动去重避免重复落盘与重复刷屏。
    """
    rt = ctx.runtime_port
    agent_id = ctx.member.spec.agent_id
    tasks_dict = getattr(rt, "tasks", None) or {}
    owned_open = [
        t
        for t in tasks_dict.values()
        if t.owner_id == agent_id and t.status in ("open", "in_progress")
    ]
    summary_source = (
        conclusion_text
        if conclusion_text and len(conclusion_text.strip()) >= 40
        else final_text
    )
    summary_line = _extract_concise_summary(summary_source, max_len=120) or "已完成本轮分析"

    already_written: List[str] = (
        list(rt.get_wake_written_artifacts(agent_id))
        if hasattr(rt, "get_wake_written_artifacts")
        else []
    )
    already_sent: set[str] = (
        set(rt.get_wake_sent_targets(agent_id))
        if hasattr(rt, "get_wake_sent_targets")
        else set()
    )

    written_refs: List[str] = list(dict.fromkeys(already_written))
    auto_archived_artifact: Optional[str] = None
    store = getattr(rt, "store", None)
    artifacts_dict = getattr(rt, "artifacts", None) or {}
    candidate_name = _make_acp_artifact_name(ctx)
    existing_meta = artifacts_dict.get(candidate_name)
    cleaned_text = final_text.strip()
    target_artifact_name: Optional[str] = None

    # ─── 第一步：先按结构化契约裁定本轮任务归属范围（最高优先级，绝不允许正文提及编号突破结构化范围！） ───
    # 契约优先级：
    # 1) 全为 purpose='info' 知悉消息 → 本轮不自动改动任何任务状态（也不因存在 open 任务把“收到”归档为报告）；
    # 2) 存在结构化 `task_ids` → 本轮仅允许在指定 task_ids 范围内处理，回复正文提到的范围外编号绝不扩大归属；
    # 3) purpose='review' 且未指定 task_ids → 仅限已处于 pending_review 的唯一任务，绝不触碰无关 open 任务；
    # 4) 无结构化范围（历史兼容路径）→ 单开放任务直接归属；多任务按回复正文显式编号 / 唯一 in_progress 推断；仍不明确则不改状态。
    completed_task_ids: List[str] = []
    ambiguous_unassigned_tasks: List[str] = []
    has_structured_directive = any(
        bool(getattr(m, "task_ids", None)) or bool(getattr(m, "purpose", None))
        for m in ctx.incoming_messages
    )
    non_info_messages = [
        m
        for m in ctx.incoming_messages
        if (getattr(m, "purpose", None) or "").strip().lower() != "info"
    ]
    all_info_only = bool(ctx.incoming_messages) and not non_info_messages
    all_review_only = bool(non_info_messages) and all(
        (getattr(m, "purpose", None) or "").strip().lower() == "review"
        for m in non_info_messages
    )
    structured_task_ids = list(
        dict.fromkeys(
            str(tid).strip()
            for m in non_info_messages
            for tid in (getattr(m, "task_ids", None) or [])
            if str(tid).strip()
        )
    )

    if all_info_only:
        scoped_tasks = []
    elif structured_task_ids:
        allowed_tasks = [t for t in owned_open if t.id in structured_task_ids]
        if len(allowed_tasks) <= 1:
            scoped_tasks = allowed_tasks
        else:
            reply_narrowed = [
                t
                for t in allowed_tasks
                if re.search(rf"(?<![A-Za-z0-9_]){re.escape(t.id)}(?![A-Za-z0-9_])", final_text)
            ]
            scoped_tasks = reply_narrowed or allowed_tasks
    elif has_structured_directive and all_review_only:
        pending_only = [t for t in owned_open if getattr(t, "review_state", None) == "pending_review"]
        scoped_tasks = pending_only if len(pending_only) == 1 else []
    elif len(owned_open) <= 1:
        scoped_tasks = list(owned_open)
    else:
        reply_matched = [
            t
            for t in owned_open
            if re.search(rf"(?<![A-Za-z0-9_]){re.escape(t.id)}(?![A-Za-z0-9_])", final_text)
        ]
        if reply_matched:
            scoped_tasks = reply_matched
        else:
            in_progress_owned = [t for t in owned_open if t.status == "in_progress"]
            if len(in_progress_owned) == 1:
                scoped_tasks = in_progress_owned
            else:
                scoped_tasks = []
                ambiguous_unassigned_tasks = [t.id for t in owned_open]

    # ─── 第二步：仅在达到长文阈值，或本轮确有非纯复核的执行类归属任务时，自动归档共享制品 ───
    should_auto_archive_for_task = bool(scoped_tasks) and not all_info_only and not all_review_only
    if not written_refs and store is not None and cleaned_text:
        if existing_meta is None:
            if len(cleaned_text) >= _ACP_ARTIFACT_THRESHOLD_CHARS or should_auto_archive_for_task:
                target_artifact_name = candidate_name
        else:
            # 已有同名正式报告时，宿主彻底禁止任何基于字数的自动覆写！
            # 明确修订原报告必须由成员显式调用 write_artifact；普通长篇补充一律存为独立补充制品。
            if len(cleaned_text) >= _ACP_ARTIFACT_THRESHOLD_CHARS:
                base_stem = candidate_name[:-3] if candidate_name.endswith(".md") else candidate_name
                wake_no = max(1, int(getattr(ctx.member.usage, "wakes", 1) or 1))
                alt_name = f"{base_stem}_reply_w{wake_no}.md"
                suffix_i = 2
                while alt_name in artifacts_dict:
                    alt_name = f"{base_stem}_reply_w{wake_no}_{suffix_i}.md"
                    suffix_i += 1
                target_artifact_name = alt_name

    if target_artifact_name:
        try:
            rt.op_board(
                agent_id,
                action="write_artifact",
                artifact_name=target_artifact_name,
                artifact_content=final_text,
                artifact_summary=summary_line,
            )
            auto_archived_artifact = target_artifact_name
            written_refs.append(target_artifact_name)
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[collab_runner] auto write_artifact failed run=%s agent=%s: %s",
                ctx.run_id,
                agent_id,
                exc,
            )

    # 决定触发本轮唤醒的同伴（通常是主理人）
    members_map = getattr(rt, "members", None) or {}
    reply_targets: List[str] = []
    for msg in ctx.incoming_messages:
        if (
            msg.from_id not in (USER_ENDPOINT, SYSTEM_ENDPOINT, agent_id)
            and msg.from_id in members_map
            and msg.from_id not in reply_targets
        ):
            reply_targets.append(msg.from_id)
    if not reply_targets and ctx.spec.lead_id != agent_id and ctx.spec.lead_id in members_map:
        reply_targets.append(ctx.spec.lead_id)

    pending_acceptance_ids: List[str] = [t.id for t in scoped_tasks]
    if pending_acceptance_ids and hasattr(rt, "record_wake_reported_tasks"):
        rt.record_wake_reported_tasks(agent_id, pending_acceptance_ids)
    is_supplemental_reply = bool(
        auto_archived_artifact
        and existing_meta is not None
        and auto_archived_artifact != candidate_name
    )
    formal_task_refs: List[str] = (
        [candidate_name]
        if is_supplemental_reply and existing_meta is not None
        else list(written_refs)
    )
    for task_item in scoped_tasks:
        if task_item.status in ("open", "in_progress"):
            submit_note = (
                f"已提交本轮复核补充待主理人验收：{summary_line}"
                if is_supplemental_reply
                else f"已提交本轮回报待主理人验收：{summary_line}"
            )
            try:
                if hasattr(rt, "mark_task_pending_review"):
                    rt.mark_task_pending_review(
                        agent_id,
                        task_item.id,
                        note=submit_note,
                        artifact_refs=formal_task_refs or None,
                    )
                elif task_item.status == "open":
                    rt.op_board(
                        agent_id,
                        action="claim_task",
                        task_id=task_item.id,
                        note=submit_note,
                    )
            except Exception as exc:  # noqa: BLE001
                logger.debug(
                    "[collab_runner] mark pending_review skipped run=%s agent=%s task=%s: %s",
                    ctx.run_id,
                    agent_id,
                    task_item.id,
                    exc,
                )

    # 路由去重：
    # - 若外部智能体本轮已通过 CLI 主动调用 send（横向协作或定向回复），尊重其显式路由，不额外合成宿主代发消息；
    # - 若本轮未调用 CLI send，则执行 P0 宿主零工具代发回传，确保协作室永不卡死。
    sent_to: List[str] = list(already_sent)
    if not already_sent and reply_targets:
        primary_artifact = auto_archived_artifact or (written_refs[-1] if written_refs else None)
        pending_hint = ""
        if pending_acceptance_ids:
            tid_list = "、".join(pending_acceptance_ids)
            hint_refs = (
                [candidate_name]
                if is_supplemental_reply and existing_meta is not None
                else (written_refs or ([candidate_name] if existing_meta is not None else []))
            )
            pending_hint = (
                f"注意：任务 {tid_list} 已提交待验收（尚未自动结单），请核实内容是否真正达标后再由主理人调用 "
                f"`collab_board(action='complete_task', task_id=..., artifact_refs={hint_refs})` 验收结单，若失败或未完成请打回重试。"
            )
        elif ambiguous_unassigned_tasks:
            amb_list = "、".join(ambiguous_unassigned_tasks)
            pending_hint = (
                f"注意：该成员名下存在多个未完任务（{amb_list}），且本轮未通过结构化 `task_ids` 或回复正文明确归属，"
                "系统未自动更改任务状态，请主理人核验后显式验收或指定归属任务。"
            )
        if primary_artifact:
            if len(final_text) <= _ACP_HANDOFF_PREVIEW_CHARS:
                preview = final_text
            else:
                preview = final_text[:_ACP_HANDOFF_PREVIEW_CHARS].rstrip() + "\n…（正文较长，已截断）"
            extra_tail = f" {pending_hint}" if pending_hint else ""
            if is_supplemental_reply:
                handoff_body = (
                    f"{preview}\n\n"
                    f"[本轮复核补充已作为过程制品归档至 `{primary_artifact}`（原正式报告 `{candidate_name}` 保持不变）；"
                    f"如需查阅完整补充请调用 `collab_board(action='read_artifact', artifact_name='{primary_artifact}')`，"
                    f"最终 `collab_finish.deliverable_artifacts` 一般保留主报告与正式专题报告，无需把此类过程复核记录放入正式交付。{extra_tail}]"
                )
            else:
                handoff_body = (
                    f"{preview}\n\n"
                    f"[完整报告已归档至共享制品 `{primary_artifact}`，"
                    f"请通过 `collab_board(action='read_artifact', artifact_name='{primary_artifact}')` 查阅全文并独立核验。{extra_tail}]"
                )
        else:
            handoff_body = (
                f"{final_text}\n\n[系统提示：{pending_hint}]"
                if pending_hint
                else final_text
            )
        try:
            rt.op_send(
                agent_id,
                to=reply_targets,
                content=handoff_body,
                urgent=True,
                artifact_refs=written_refs or None,
            )
            sent_to.extend(reply_targets)
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "[collab_runner] auto op_send failed run=%s agent=%s to=%s: %s",
                ctx.run_id,
                agent_id,
                reply_targets,
                exc,
            )

    return {
        "artifact_name": auto_archived_artifact or (written_refs[-1] if written_refs else None),
        "completed_task_ids": completed_task_ids,
        "sent_to": list(dict.fromkeys(sent_to)),
    }


def _truncate_text(val: Any, limit: int = 1200) -> str:
    if val is None:
        return ""
    if isinstance(val, (dict, list)):
        try:
            text = json.dumps(val, ensure_ascii=False)
        except Exception:
            text = str(val)
    else:
        text = str(val)
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[:limit] + "…"


def _truncate_args_obj(raw: Any, max_val_len: int = 360) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        if raw is None or raw == "":
            return {}
        return {"raw": _truncate_text(raw, max_val_len)}
    out: Dict[str, Any] = {}
    for idx, (k, v) in enumerate(raw.items()):
        if idx >= 12:
            out["…"] = f"+{len(raw) - 12} more"
            break
        key = str(k)
        if isinstance(v, str):
            out[key] = v if len(v) <= max_val_len else v[:max_val_len] + "…"
        elif isinstance(v, (int, float, bool)) or v is None:
            out[key] = v
        else:
            out[key] = _truncate_text(v, max_val_len)
    return out


def _summarize_tool_args(tool_name: str, raw: Any) -> str:
    """Produce a crisp 1-line human-readable preview of a tool invocation."""
    if not isinstance(raw, dict):
        return _truncate_text(raw, 90)
    priority_keys = (
        "query",
        "url",
        "path",
        "file_path",
        "command",
        "cmd",
        "action",
        "artifact_name",
        "title",
        "task_id",
        "to",
        "question",
        "pattern",
        "symbol",
        "summary",
    )
    parts: List[str] = []
    if tool_name == "collab_board":
        act = raw.get("action")
        if act:
            parts.append(str(act))
        for k in ("artifact_name", "task_id", "title"):
            if raw.get(k):
                parts.append(str(raw[k])[:48])
        if parts:
            return " · ".join(parts)[:110]
    for k in priority_keys:
        v = raw.get(k)
        if v is not None and v != "":
            s = _truncate_text(v, 70).replace("\n", " ")
            parts.append(s if k in ("query", "url", "path", "file_path", "command", "title") else f"{k}={s}")
            if len(parts) >= 2:
                break
    if not parts:
        for k, v in raw.items():
            if v is not None and v != "":
                parts.append(f"{k}={_truncate_text(v, 50).replace(chr(10), ' ')}")
                if len(parts) >= 2:
                    break
    return " · ".join(parts)[:110]


def _compact_member_history_if_needed(history: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Deterministic zero-LLM middle-turn compaction when private history grows long."""
    if len(history) <= _HISTORY_COMPACT_TRIGGER:
        return history
    head = history[:2]
    middle = history[2:-_HISTORY_KEEP_RECENT]
    tail = history[-_HISTORY_KEEP_RECENT:]
    snippets: List[str] = []
    for entry in middle:
        role = entry.get("role", "")
        raw = entry.get("content", "")
        if isinstance(raw, list):
            text_parts = [
                str(b.get("text", ""))
                for b in raw
                if isinstance(b, dict) and b.get("type") == "text"
            ]
            text = " ".join(text_parts).strip()
        else:
            text = str(raw or "").strip()
        if text:
            snippets.append(f"- [{role}] {text[:160]}")
    digest = "\n".join(snippets[:16])
    compacted_block = {
        "role": "user",
        "content": (
            f"[系统历史压缩] 以上省略了本成员早期的 {len(middle)} 条协作轮次摘要：\n"
            f"{digest}\n（完整制品仍可通过 collab_board(action='read_artifact') 读取）"
        ),
    }
    return [*head, compacted_block, *tail]


_RUNNER_QUOTA_OR_AUTH_CODES = frozenset(
    {
        "CODEX_QUOTA_EXCEEDED",
        "CODEX_PLAN_RESTRICTED",
        "QODER_QUOTA",
        "QODER_PAID_CONFIRM",
        "QODER_MODEL_DISABLED",
        "AT_EXPIRED",
        "TRAE_PLAN_RESTRICTED",
        "AUTHENTICATION",
    }
)

_RUNNER_QUOTA_TEXT_MARKERS = (
    "usage limit",
    "usage_limit_reached",
    "freeusagelimit",
    "insufficient_quota",
    "quota exhausted",
    "quota_exhausted",
    "exceeded your current quota",
    "resource has been exhausted",
    "resource_exhausted",
    "billing",
    "payment required",
    "codex_quota_exceeded",
    "无可用已启用账号",
    "额度",
    "配额",
)


def _classify_runner_error_kind(
    err_text: str,
    *,
    ev: Optional[Dict[str, Any]] = None,
    exc: Optional[BaseException] = None,
) -> Optional[ErrorKind]:
    """Translate structured upstream error metadata (`error_code`/`no_retry`/`LLMError`) into ErrorKind."""
    low = (err_text or "").lower()
    has_quota_text = any(m in low for m in _RUNNER_QUOTA_TEXT_MARKERS)

    if isinstance(ev, dict):
        err_code = str(ev.get("error_code") or "").strip().upper()
        status_code = ev.get("status_code")
        no_retry = bool(ev.get("no_retry"))
        if err_code in _RUNNER_QUOTA_OR_AUTH_CODES or status_code in (401, 402, 403):
            return "global_config"
        if no_retry:
            if status_code == 429 or has_quota_text:
                return "global_config"
            return "task_blocked"

    if exc is not None:
        raw_code = getattr(exc, "code", None)
        exc_code = str(getattr(raw_code, "value", raw_code) or "").strip().lower()
        exc_retryable = getattr(exc, "retryable", None)
        if exc_code in ("authentication", "auth", "quota", "billing"):
            return "global_config"
        if exc_retryable is False and (exc_code == "rate_limit" or has_quota_text):
            return "global_config"

    if has_quota_text:
        return "global_config"
    return None


class LiuruyanAgentRunner(AgentTurnRunner):
    """Bridges `AutonomousRoomRuntime` wakes to native 柳如烟 `Agent.chat()`."""

    def __init__(self) -> None:
        self._static_system_cache: Dict[tuple[str, str], str] = {}

    def _build_static_system_extra(self, ctx: TurnContext) -> str:
        """Build ONCE per `(run_id, agent_id)` so system prefix stays byte-identical."""
        key = (ctx.run_id, ctx.member.spec.agent_id)
        cached = self._static_system_cache.get(key)
        if cached is not None:
            return cached
        peer_block = ""
        if not ctx.spec.clean_blind:
            try:
                from backend.peer_impressions import format_collab_peers_section

                other_ids = [
                    m.agent_id for m in ctx.spec.members if m.agent_id != ctx.member.spec.agent_id
                ]
                peer_names = {
                    m.agent_id: m.name or m.agent_id
                    for m in ctx.spec.members
                    if m.agent_id != ctx.member.spec.agent_id
                }
                peer_block = format_collab_peers_section(
                    ctx.member.spec.agent_id,
                    other_ids,
                    peer_names=peer_names,
                    clean_blind=False,
                    allow_peer_notes=True,
                )
            except Exception as exc:
                logger.debug("[collab_runner] peer_impressions block skipped: %s", exc)

        parts = [
            ctx.static_protocol_prompt,
            ctx.roster_text,
            f"## 本次协作总目标\n{ctx.spec.goal}",
        ]
        if peer_block:
            parts.append(peer_block)
        extra = "\n\n".join(parts)
        self._static_system_cache[key] = extra
        return extra

    async def _run_acp_turn(self, ctx: TurnContext) -> TurnResult:
        """Execute one autonomous wake for an external native ACP agent (0 MCP, host-mediated delivery)."""
        from backend.acp.runtime.pool import (
            AcpAuthRequiredError,
            AcpEngineUnavailableError,
            get_acp_host_pool,
        )
        from backend.acp.runtime.roles import get_chat_agent
        from backend.llm_client import use_accounting_session
        from backend.tools.defense.permission_gate import (
            EXECUTION_PERMISSION_MODE,
            normalize_permission_mode,
        )

        agent_id = ctx.member.spec.agent_id
        agent = get_chat_agent(agent_id)
        if agent is None or not getattr(agent, "is_acp", False):
            return TurnResult(error=f"外部智能体角色 {agent_id} 不存在或不可用", error_kind="task_blocked")

        base_history = _compact_member_history_if_needed(list(ctx.history))
        virtual_sid = f"collab_{ctx.run_id}_{agent_id}"
        accounting_sid = (ctx.spec.session_id or "").strip() or f"collab_{ctx.run_id}"
        perm_mode = normalize_permission_mode(ctx.spec.permission_mode or "readonly")

        bridge_ctx_path: Optional[Path] = None
        store = getattr(ctx.runtime_port, "store", None)
        if store is not None:
            try:
                from .bridge import provision_member_bridge
                bridge_ctx_path = await asyncio.to_thread(
                    provision_member_bridge,
                    run_id=ctx.run_id,
                    actor_id=agent_id,
                    run_dir=store.run_dir,
                    virtual_session_id=virtual_sid,
                )
            except Exception as exc:  # noqa: BLE001
                logger.debug("[collab_runner] provision bridge skipped run=%s agent=%s: %s", ctx.run_id, agent_id, exc)

        static_ctx_block = _build_acp_static_context(ctx, perm_mode, bridge_ctx_path=bridge_ctx_path)
        acp_prompt = _build_acp_turn_prompt(
            ctx,
            perm_mode,
            bridge_ctx_path=bridge_ctx_path,
            static_context_block=static_ctx_block,
        )

        # 按 (run, member) 在协作运行态持久化 ACP 绑定（绝不含桥接明文令牌），防止空闲回收或重启后无法 resume/load
        raw_bindings = ctx.spec.metadata.get("acp_bindings")
        existing_acp_binding = (
            dict(raw_bindings[agent_id])
            if isinstance(raw_bindings, dict) and isinstance(raw_bindings.get(agent_id), dict)
            else {}
        )

        def _save_collab_acp_binding(new_binding: Dict[str, Any]) -> None:
            if not isinstance(new_binding, dict):
                return
            bmap = ctx.spec.metadata.setdefault("acp_bindings", {})
            if isinstance(bmap, dict):
                bmap[agent_id] = dict(new_binding)
                persist_fn = getattr(ctx.runtime_port, "_persist_state", None)
                if callable(persist_fn):
                    try:
                        persist_fn()
                    except Exception:
                        pass

        binding = CollabTurnBinding(
            runtime=ctx.runtime_port,
            actor_id=agent_id,
            is_lead=ctx.member.spec.is_lead,
            can_ask_user=ctx.member.spec.can_ask_user,
            yield_check=ctx.yield_requested,
            on_usage=ctx.on_usage,
        )

        perm_token = EXECUTION_PERMISSION_MODE.set(perm_mode)
        wd_token = None
        if ctx.spec.workspace_path:
            try:
                from backend.tools.builtin.file_tools import _current_working_directory_var
                wd_token = _current_working_directory_var.set(ctx.spec.workspace_path)
            except Exception:
                wd_token = None

        text_chunks: List[str] = []
        post_tool_chunks: List[str] = []
        saw_tool_since_last_text = False
        tool_summaries: List[str] = []
        auth_or_verify_notice: Optional[str] = None
        stream_error_text: Optional[str] = None

        def _should_honor_cancel_now() -> bool:
            if not ctx.cancel_event.is_set():
                return False
            # 若 ACP 已收到本轮完整终态（turn_completed=True），仅剩本地记账/保存绑定，
            # 且取消仅由预算触顶引起（非手动暂停该成员/终止整场协作），让本轮完整结果先正常交付，
            # 再由引擎主循环暂停后续唤醒，避免“刚写完报告却被自己的账单自杀打断”。
            if (
                binding.turn_completed
                and ctx.yield_requested() == "budget_exhausted"
                and not ctx.member.paused_by_user
                and getattr(ctx.runtime_port, "phase", None) != "cancelled"
            ):
                return False
            return True

        async def _consume_acp_stream() -> None:
            nonlocal saw_tool_since_last_text, auth_or_verify_notice, stream_error_text
            gen = agent.chat(
                user_message=acp_prompt,
                stream=True,
                session_id=virtual_sid,
                conversation_history=base_history,
                collab_mode=None,
                saved_binding=existing_acp_binding,
                on_save_binding=_save_collab_acp_binding,
                recovery_context=static_ctx_block,
            )
            try:
                async for ev in gen:
                    if _should_honor_cancel_now():
                        try:
                            await gen.athrow(asyncio.CancelledError("collab external agent wake cancelled"))
                        except StopAsyncIteration:
                            pass
                        raise asyncio.CancelledError("collab external agent wake cancelled")
                    if not isinstance(ev, dict):
                        continue
                    etype = ev.get("type")
                    if etype == "content":
                        delta = str(ev.get("text") or "")
                        if delta:
                            # Codex 等引擎会在工具调用前输出过程播报到 content 流；工具返回后续写正文前补齐段落分隔，避免 Markdown 标题/加粗黏连
                            if saw_tool_since_last_text and text_chunks and not delta.startswith("\n"):
                                tail = text_chunks[-1]
                                sep = "\n" if tail.endswith("\n") else "\n\n"
                                if not tail.endswith("\n\n"):
                                    text_chunks.append(sep)
                                    await ctx.emit_stream({"kind": "text", "text": sep})
                            saw_tool_since_last_text = False
                            text_chunks.append(delta)
                            post_tool_chunks.append(delta)
                            await ctx.emit_stream({"kind": "text", "text": delta})
                    elif etype == "thinking":
                        think = str(ev.get("text") or "")
                        if think:
                            await ctx.emit_stream({"kind": "thinking", "text": think})
                    elif etype == "tool_call_started":
                        if text_chunks:
                            saw_tool_since_last_text = True
                        post_tool_chunks.clear()
                        tname = str(ev.get("name") or "")
                        if tname:
                            await ctx.emit_stream(
                                {
                                    "kind": "tool_start",
                                    "tool_use_id": ev.get("tool_use_id") or ev.get("id") or "",
                                    "name": tname,
                                }
                            )
                    elif etype == "tool_call":
                        if text_chunks:
                            saw_tool_since_last_text = True
                        post_tool_chunks.clear()
                        tname = str(ev.get("name") or "")
                        if tname:
                            tool_summaries.append(tname)
                            raw_args = ev.get("input") if "input" in ev else ev.get("arguments")
                            await ctx.emit_stream(
                                {
                                    "kind": "tool_call",
                                    "tool_use_id": ev.get("tool_use_id") or ev.get("id") or "",
                                    "name": tname,
                                    "args_preview": _summarize_tool_args(tname, raw_args),
                                    "args": _truncate_args_obj(raw_args),
                                }
                            )
                    elif etype == "tool_result":
                        if text_chunks:
                            saw_tool_since_last_text = True
                        post_tool_chunks.clear()
                        tname = str(ev.get("name") or "")
                        res_raw = ev.get("result")
                        res_preview = _truncate_text(res_raw, 1200)
                        is_err = bool(ev.get("is_error")) or res_preview.startswith("Tool execution failed:")
                        await ctx.emit_stream(
                            {
                                "kind": "tool_result",
                                "tool_use_id": ev.get("tool_use_id") or ev.get("id") or "",
                                "name": tname,
                                "result_preview": res_preview,
                                "is_error": is_err,
                            }
                        )
                    elif etype == "system_notice":
                        kind = str(ev.get("kind") or "")
                        if kind in ("acp_auth_required", "acp_verification_required"):
                            auth_or_verify_notice = str(ev.get("content") or kind)
                    elif etype == "error":
                        stream_error_text = str(ev.get("error") or ev.get("message") or "ACP agent error")
                        return
            finally:
                with contextlib.suppress(BaseException):
                    await gen.aclose()

        try:
            with bind_collab_turn(binding), use_accounting_session(accounting_sid):
                if ctx.cancel_event.is_set():
                    raise asyncio.CancelledError("collab external agent wake cancelled")
                # 在活体 bind_collab_turn 上下文内把流消费任务与 cancel_event 竞态：
                # 一旦主理人提前 finish / pause / stop，立即向 agent.chat 注入真正的 CancelledError，
                # 让 AcpRoleAgent._settle_aborted_turn_usage 趁 binding 仍有效时把中断用量与模型名实时同步给引擎。
                stream_task = asyncio.create_task(_consume_acp_stream())
                cancel_waiter = asyncio.create_task(ctx.cancel_event.wait())
                delegated_cancel = False
                try:
                    done, _ = await asyncio.wait(
                        {stream_task, cancel_waiter},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if cancel_waiter in done and not stream_task.done():
                        if _should_honor_cancel_now():
                            delegated_cancel = True
                            stream_task.cancel()
                            with contextlib.suppress(asyncio.CancelledError):
                                await stream_task
                            raise asyncio.CancelledError("collab external agent wake cancelled")
                    await stream_task
                except asyncio.CancelledError:
                    if not stream_task.done():
                        delegated_cancel = True
                        stream_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await stream_task
                    if not delegated_cancel:
                        with contextlib.suppress(Exception):
                            await asyncio.shield(get_acp_host_pool().cancel_turn(virtual_sid, agent_id=agent_id))
                    raise
                finally:
                    if not cancel_waiter.done():
                        cancel_waiter.cancel()
                        with contextlib.suppress(asyncio.CancelledError, Exception):
                            await cancel_waiter
        except asyncio.CancelledError:
            raise
        except AcpAuthRequiredError as exc:
            return TurnResult(
                error=str(exc),
                error_kind="global_config",
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=getattr(agent, "display_model_label", None),
                usage_already_recorded=binding.usage_live_synced,
            )
        except AcpEngineUnavailableError as exc:
            return TurnResult(
                error=str(exc),
                error_kind="task_blocked",
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=getattr(agent, "display_model_label", None),
                usage_already_recorded=binding.usage_live_synced,
            )
        except Exception as exc:  # noqa: BLE001
            err_msg = auth_or_verify_notice or str(exc)
            err_kind = "global_config" if auth_or_verify_notice else None
            return TurnResult(
                error=err_msg,
                error_kind=err_kind,
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=getattr(agent, "display_model_label", None),
                usage_already_recorded=binding.usage_live_synced,
            )
        finally:
            if not ctx.member.spec.model:
                fallback_model = (
                    (binding.seen_models[-1] if binding.seen_models else None)
                    or getattr(agent, "last_resolved_model", None)
                    or getattr(agent, "default_model", None)
                    or getattr(agent, "display_model_label", None)
                )
                if fallback_model:
                    ctx.member.spec.model = str(fallback_model)
            if wd_token is not None:
                try:
                    from backend.tools.builtin.file_tools import _current_working_directory_var
                    _current_working_directory_var.reset(wd_token)
                except Exception:
                    pass
            EXECUTION_PERMISSION_MODE.reset(perm_token)

        if stream_error_text:
            return TurnResult(
                error=stream_error_text,
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=ctx.member.spec.model or getattr(agent, "display_model_label", None),
                usage_already_recorded=binding.usage_live_synced,
            )

        if auth_or_verify_notice:
            return TurnResult(
                error=auth_or_verify_notice,
                error_kind="global_config",
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=getattr(agent, "display_model_label", None),
                usage_already_recorded=binding.usage_live_synced,
            )

        final_text = "".join(text_chunks).strip()
        resolved_model = (
            binding.seen_models[-1]
            if binding.seen_models
            else getattr(agent, "display_model_label", None)
        )

        # 校验外部 ACP 真实终态：仅 clean 完成（end_turn / stop / completed，或单测 mock 未设置 stop_reason）
        # 允许进入正式报告归档与 pending_review；cancelled / max_tokens / max_turn_requests / refusal / missing
        # 一律禁止冒充正式成果提交，按终态语义保留断点或截断草稿并显式回报。
        acp_stop_reason = binding.acp_stop_reason
        if acp_stop_reason is not None and acp_stop_reason not in ("end_turn", "stop", "completed"):
            draft_name: Optional[str] = None
            reason_labels = {
                "cancelled": "外部回合被取消",
                "max_tokens": "输出长度触发上限截断",
                "max_turn_requests": "单轮请求次数达到上限",
                "refusal": "外部模型拒绝回答",
                "missing": "未收到明确的完成终态",
            }
            reason_label = reason_labels.get(acp_stop_reason, f"非正常结束 ({acp_stop_reason})")
            rt_cur = ctx.runtime_port
            if (
                acp_stop_reason in ("max_tokens", "max_turn_requests", "missing")
                and final_text
                and getattr(rt_cur, "store", None) is not None
            ):
                base_cand = _make_acp_artifact_name(ctx)
                base_stem = base_cand[:-3] if base_cand.endswith(".md") else base_cand
                wake_no = max(1, int(getattr(ctx.member.usage, "wakes", 1) or 1))
                artifacts_dict = getattr(rt_cur, "artifacts", None) or {}
                cand_draft = f"{base_stem}_draft_w{wake_no}.md"
                suffix_i = 2
                while cand_draft in artifacts_dict:
                    cand_draft = f"{base_stem}_draft_w{wake_no}_{suffix_i}.md"
                    suffix_i += 1
                draft_header = (
                    f"> ⚠️ **[未完成草稿 · {reason_label} (`stop_reason={acp_stop_reason}`)]** "
                    "本输出未正常收尾，仅供续写或核查，不可视为正式交付。\n\n"
                )
                try:
                    rt_cur.op_board(
                        agent_id,
                        action="write_artifact",
                        artifact_name=cand_draft,
                        artifact_content=draft_header + final_text,
                        artifact_summary=f"[草稿·未完成] {reason_label}",
                    )
                    draft_name = cand_draft
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "[collab_runner] write incomplete draft failed run=%s agent=%s: %s",
                        ctx.run_id,
                        agent_id,
                        exc,
                    )

            updated_history = list(base_history)
            updated_history.append({"role": "user", "content": acp_prompt})
            cp_body = final_text[:2000] if final_text else "（无可见正文输出）"
            draft_note = f"；截断草稿已存为过程制品 `{draft_name}`" if draft_name else ""
            updated_history.append(
                {
                    "role": "assistant",
                    "content": (
                        f"{cp_body}\n\n"
                        f"[系统断点保存 · stop_reason={acp_stop_reason}] 本轮因「{reason_label}」未正常完成"
                        f"{draft_note}，未作为正式成果提交。"
                    ),
                }
            )
            return TurnResult(
                text="",
                updated_history=updated_history,
                error=f"{reason_label}（stop_reason={acp_stop_reason}）{draft_note}，未作为正式成果提交。",
                error_kind="task_blocked",
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=str(resolved_model) if resolved_model else None,
                made_progress=False,
                usage_already_recorded=binding.usage_live_synced,
            )

        # [[NO_REPLY]] 静默协议：不写制品、不刷消息、不触发下游唤醒
        if _is_acp_silent_reply(final_text):
            updated_history = list(base_history)
            updated_history.append({"role": "user", "content": acp_prompt})
            updated_history.append({"role": "assistant", "content": "[[NO_REPLY]]"})
            return TurnResult(
                text="",
                updated_history=updated_history,
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=str(resolved_model) if resolved_model else None,
                made_progress=False,
                usage_already_recorded=binding.usage_live_synced,
            )

        delivered: Dict[str, Any] = {}
        if final_text:
            post_tool_text = "".join(post_tool_chunks).strip()
            delivered = _deliver_acp_turn_result(
                ctx,
                final_text,
                conclusion_text=post_tool_text or None,
            )

        assistant_record = final_text
        if not assistant_record and tool_summaries:
            assistant_record = f"[已执行原生工具: {', '.join(tool_summaries)}]"

        updated_history = list(base_history)
        updated_history.append({"role": "user", "content": acp_prompt})
        if assistant_record:
            updated_history.append({"role": "assistant", "content": assistant_record})

        made_progress = bool(
            delivered.get("sent_to")
            or delivered.get("artifact_name")
            or delivered.get("completed_task_ids")
            or final_text
        )
        return TurnResult(
            text=final_text,
            updated_history=updated_history,
            input_tokens=binding.input_tokens,
            cached_input_tokens=binding.cached_input_tokens,
            output_tokens=binding.output_tokens,
            model=str(resolved_model) if resolved_model else None,
            made_progress=made_progress,
            usage_already_recorded=binding.usage_live_synced,
        )

    async def run_turn(self, ctx: TurnContext) -> TurnResult:
        from backend.acp.runtime.roles import is_acp_agent

        agent_id = ctx.member.spec.agent_id
        if is_acp_agent(agent_id):
            return await self._run_acp_turn(ctx)

        from backend.agent import _skip_memory_context_var, get_agent
        from backend.llm_call_config import ModelResolutionError, resolve_call_model_config
        from backend.llm_client import use_accounting_session, use_call_config
        from backend.tools.defense.permission_gate import (
            EXECUTION_PERMISSION_MODE,
            normalize_permission_mode,
        )

        agent = get_agent(agent_id)
        if agent is None:
            return TurnResult(error=f"角色 {agent_id} 不存在或不可用", error_kind="task_blocked")

        # Resolve per-agent model config cleanly
        call_config = None
        try:
            call_config = resolve_call_model_config(
                agent_id=agent_id,
                override=ctx.member.spec.model or None,
            )
        except ModelResolutionError as exc:
            return TurnResult(error=f"模型配置解析失败: {exc}", error_kind="global_config")
        except Exception as exc:  # noqa: BLE001
            logger.warning("[collab_runner] model resolve fallback agent=%s: %s", agent_id, exc)

        static_extra = self._build_static_system_extra(ctx)
        # Keep private Append-Only history bounded without touching prefix head
        base_history = _compact_member_history_if_needed(list(ctx.history))
        # Synthetic per-(run, member) session id so tool caches & activations stay isolated
        virtual_sid = f"collab_{ctx.run_id}_{agent_id}"
        # Accounting归属父级议事厅会话（无父会话时按整次 run 归一，不按成员虚增 N 个会话）
        accounting_sid = (ctx.spec.session_id or "").strip() or f"collab_{ctx.run_id}"

        binding = CollabTurnBinding(
            runtime=ctx.runtime_port,
            actor_id=agent_id,
            is_lead=ctx.member.spec.is_lead,
            can_ask_user=ctx.member.spec.can_ask_user,
            yield_check=ctx.yield_requested,
            on_usage=ctx.on_usage,
        )

        perm_mode = normalize_permission_mode(ctx.spec.permission_mode or "readonly")
        perm_token = EXECUTION_PERMISSION_MODE.set(perm_mode)
        clean_token = _skip_memory_context_var.set(bool(ctx.spec.clean_blind))
        wd_token = None
        if ctx.spec.workspace_path:
            try:
                from backend.tools.builtin.file_tools import _current_working_directory_var
                wd_token = _current_working_directory_var.set(ctx.spec.workspace_path)
            except Exception:
                wd_token = None

        from backend.tools.builtin.peer_impression_tool import bind_peer_impression_scope

        other_ids = [m.agent_id for m in ctx.spec.members if m.agent_id != agent_id]
        peer_names = {m.agent_id: m.name or m.agent_id for m in ctx.spec.members if m.agent_id != agent_id}

        # 0 Token 确定性共事骨架：按 run_id 去重记录同台共事（非盲审）
        if not ctx.spec.clean_blind and other_ids:
            try:
                from backend.peer_impressions import record_collab_encounter

                topic = str(ctx.spec.goal or "")[:40]
                for m in ctx.spec.members:
                    if m.agent_id == agent_id:
                        continue
                    await asyncio.to_thread(
                        record_collab_encounter,
                        agent_id,
                        m.agent_id,
                        scene_id=f"auto_{ctx.run_id}",
                        peer_name=m.name or m.agent_id,
                        topic=topic,
                        peer_role=str(getattr(m, "role", "") or ""),
                    )
            except Exception as exc:
                logger.debug("[collab_runner] record_collab_encounter skipped: %s", exc)

        text_chunks: List[str] = []
        tool_summaries: List[str] = []

        try:
            with (
                bind_collab_turn(binding),
                bind_peer_impression_scope(
                    agent_id,
                    other_ids,
                    peer_names=peer_names,
                    scene_topic=str(ctx.spec.goal or "")[:40],
                    allow_note=not bool(ctx.spec.clean_blind),
                ),
                use_call_config(call_config),
                use_accounting_session(accounting_sid),
            ):
                async for ev in agent.chat(
                    user_message=ctx.delta_user_prompt,
                    stream=True,
                    session_id=virtual_sid,
                    conversation_history=base_history,
                    system_extra=static_extra,
                    defer_refine=True,  # Strictly isolate mid-run chatter from MEMORY.md!
                ):
                    if ctx.cancel_event.is_set():
                        raise asyncio.CancelledError("collab member wake cancelled")
                    if not isinstance(ev, dict):
                        continue
                    etype = ev.get("type")
                    if etype == "content":
                        delta = str(ev.get("text") or "")
                        if delta:
                            text_chunks.append(delta)
                            await ctx.emit_stream({"kind": "text", "text": delta})
                    elif etype == "thinking":
                        think = str(ev.get("text") or "")
                        if think:
                            await ctx.emit_stream({"kind": "thinking", "text": think})
                    elif etype == "tool_call_started":
                        tname = str(ev.get("name") or "")
                        if tname:
                            await ctx.emit_stream(
                                {
                                    "kind": "tool_start",
                                    "tool_use_id": ev.get("tool_use_id") or ev.get("id") or "",
                                    "name": tname,
                                }
                            )
                    elif etype == "tool_call":
                        tname = str(ev.get("name") or "")
                        if tname:
                            tool_summaries.append(tname)
                            raw_args = ev.get("input") if "input" in ev else ev.get("arguments")
                            await ctx.emit_stream(
                                {
                                    "kind": "tool_call",
                                    "tool_use_id": ev.get("tool_use_id") or ev.get("id") or "",
                                    "name": tname,
                                    "args_preview": _summarize_tool_args(tname, raw_args),
                                    "args": _truncate_args_obj(raw_args),
                                }
                            )
                    elif etype == "tool_result":
                        tname = str(ev.get("name") or "")
                        res_raw = ev.get("result")
                        res_preview = _truncate_text(res_raw, 1200)
                        is_err = bool(ev.get("is_error")) or res_preview.startswith("Tool execution failed:")
                        await ctx.emit_stream(
                            {
                                "kind": "tool_result",
                                "tool_use_id": ev.get("tool_use_id") or ev.get("id") or "",
                                "name": tname,
                                "result_preview": res_preview,
                                "is_error": is_err,
                            }
                        )
                    elif etype == "error":
                        err_text = str(ev.get("error") or ev.get("message") or "LLM error")
                        return TurnResult(
                            error=err_text,
                            error_kind=_classify_runner_error_kind(err_text, ev=ev),
                            input_tokens=binding.input_tokens,
                            cached_input_tokens=binding.cached_input_tokens,
                            output_tokens=binding.output_tokens,
                            model=getattr(call_config, "model", None),
                            usage_already_recorded=binding.usage_live_synced,
                        )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            err_text = str(exc)
            return TurnResult(
                error=err_text,
                error_kind=_classify_runner_error_kind(err_text, exc=exc),
                input_tokens=binding.input_tokens,
                cached_input_tokens=binding.cached_input_tokens,
                output_tokens=binding.output_tokens,
                model=getattr(call_config, "model", None),
                usage_already_recorded=binding.usage_live_synced,
            )
        finally:
            if wd_token is not None:
                try:
                    from backend.tools.builtin.file_tools import _current_working_directory_var
                    _current_working_directory_var.reset(wd_token)
                except Exception:
                    pass
            _skip_memory_context_var.reset(clean_token)
            EXECUTION_PERMISSION_MODE.reset(perm_token)

        final_text = "".join(text_chunks).strip()
        assistant_record = final_text
        if not assistant_record and tool_summaries:
            assistant_record = f"[已执行协作动作: {', '.join(tool_summaries)}]"

        updated_history = list(base_history)
        updated_history.append({"role": "user", "content": ctx.delta_user_prompt})
        if assistant_record:
            updated_history.append({"role": "assistant", "content": assistant_record})

        resolved_model = (
            binding.seen_models[-1]
            if binding.seen_models
            else getattr(call_config, "model", None)
        )
        return TurnResult(
            text=final_text,
            updated_history=updated_history,
            input_tokens=binding.input_tokens,
            cached_input_tokens=binding.cached_input_tokens,
            output_tokens=binding.output_tokens,
            model=str(resolved_model) if resolved_model else None,
            usage_already_recorded=binding.usage_live_synced,
        )
