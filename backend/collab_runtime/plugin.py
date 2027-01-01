"""Pluggable room policy layer (`RoomPlugin`) + default `WorkCollabPlugin`.

Separates deterministic domain rules (task board, artifacts, acceptance gates —
or future game rules like Undercover / Werewolf) from the event-driven runtime
kernel. Adding a new room mode or game requires implementing a `RoomPlugin`
without changing a single line of `engine.py`.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Protocol, Tuple

from .models import ArtifactMeta, MemberState, RunSpec, TaskItem


class RoomPlugin(Protocol):
    """Domain policy contract plugged into `AutonomousRoomRuntime`."""

    name: str

    def build_static_protocol(self, spec: RunSpec, member: MemberState) -> str:
        """Return the static (KV-cacheable) collaboration protocol text."""
        ...

    def format_board_delta(
        self,
        *,
        tasks: Dict[str, TaskItem],
        artifacts: Dict[str, ArtifactMeta],
        member_names: Dict[str, str],
        member: MemberState,
        board_seq: int,
    ) -> Optional[str]:
        """Compact tail-injected board digest ONLY when board changed since last wake."""
        ...

    def validate_finish(
        self,
        *,
        tasks: Dict[str, TaskItem],
        artifacts: Dict[str, ArtifactMeta],
        force: bool = False,
    ) -> Tuple[bool, str]:
        """Check objective acceptance gates before finalizing the run."""
        ...


class WorkCollabPlugin:
    """Default work collaboration policy: Task Board + Artifact CAS + Gate."""

    name: str = "work_collab"

    def build_static_protocol(self, spec: RunSpec, member: MemberState) -> str:
        role_line = (
            f"你是本次协作的**主理人 (Lead)**，负责拆解推进、协调分歧，并在条件达成后调用 `collab_finish` 向老板交付；只有你有权调用 `collab_ask_user` 请示老板与 `collab_finish` 结项。"
            if member.spec.is_lead
            else f"你是本次协作的成员（主理人：{spec.lead_id}）。你可以直接通过 `collab_send` 与任何同伴横向交流、求助、复核，无需事事经过主理人；遇到必须老板拍板的问题时，请通过 `collab_send` 汇报主理人由其统一请示。"
        )
        angle_line = ""
        if member.spec.role or member.spec.instruction:
            angle_parts = [p for p in (member.spec.role, member.spec.instruction) if p]
            angle_line = f"\n- 你的专属分工视角：{' — '.join(angle_parts)}"

        lead_quality_note = ""
        if member.spec.is_lead:
            lead_quality_note = (
                "\n- **三层成果与主交付质量契约**：\n"
                "  - 第一层（`collab_finish.summary` 首屏摘要）：克制精炼，呈现核心结论、优先级拍板、边界说明与下一步。\n"
                "  - 第二层（主交付报告，由你用 `write_artifact` 写入）：是老板可脱离协作过程独立阅读、理解与落地的**自包含正式成果**，绝非聊天摘要的扩写。对已采纳的重要发现，必须完整保留问题表现、关键依据（文件路径/行号/数据）、影响范围、建议方案与可验证验收方式；允许合并去重与纠错，但**不得因追求简短而丢失独立问题或关键证据**；对存在分歧的关键方案，须说明最终取舍及理由。\n"
                "  - 第三层（交付分层与依据索引）：调用 `collab_finish` 时，`deliverable_artifacts` **必须把你的综合主报告排在第一位**，仅收录面向老板的正式成品（主报告 + 确需随附的独立正式专题报告）；**定向复核短评、过程补充或中间草稿（例如 `*_reply_wN.md`）已由系统留档在过程制品区，不要放入 `deliverable_artifacts`**，避免让最终交付区被过程文件淹没。主报告正文里请通过制品名、版本与章节清晰索引所依据的原始报告与复核记录。\n"
                "- **派单起点线索与按分歧定向互审**：\n"
                "  - 派工（`create_task` / `collab_send`）时，若你已定位到相关文件或符号，请直接附带作为**起点线索**帮成员省去重复找目录，但明确允许对方顺着调用链自由扩展查证，不要强行框死其读取范围或步数。\n"
                "  - 纯查证或明确执行类任务单轮直达、不强行空转；涉及设计改版、架构选型或存在实质取舍分歧时，若你拟做出结构性调整或与成员结论有优先级分歧，应针对 1–2 个具体争议点发起 1 轮短平快定向复核（要求对方基于已有证据给出明确简短表态，无需重新全仓扫描），最多 1–2 轮交锋即裁决收口。"
            )

        external_note = ""
        if member.spec.is_lead and any(m.runtime_type == "acp" for m in spec.members):
            external_note = (
                "\n- **调度外部原生智能体**：花名册标有「外部原生智能体」的成员（如 Codex / Antigravity）运行在各自原厂 CLI 中，"
                "擅长深度代码审查、调研与实现；首次交付正式报告后系统会自动归档为共享制品并回传摘要与引用给你，但**不会替它盲目结单**（除非对方显式通过内置 CLI 执行了 `board complete`）。"
                "后续如果你向它发起定向复核/短评追问，它的简短回复会直接作为协作消息回传，不会覆盖已归档的正式报告；它也支持按需使用轻量本地协作 CLI（`status` / `send` / `board`）进行跨成员横向互审或主动修订指定制品。"
                "请先建好任务（`owner_id` 指派给对应成员），用 `collab_send` 派发清晰独立、带起点线索与验收标准的指令，再调用 `collab_wait`（优先等对应成员 ID）休眠等待结果，切勿替它们编造结论；收到报告后请通过 `collab_board(action='read_artifact')` 独立核验内容确实达标，再由你调用 `collab_board(action='complete_task')` 验收结单（若对方报告失败或未完成，切勿结单，应打回重试或请示老板）。"
            )

        return (
            "## 自主协作协议（静态纪律）\n"
            f"- {role_line}{angle_line}{lead_quality_note}{external_note}\n"
            "- **用工具产生真实行动**：不要在文本里假装对话或替他人回答，必须调用协作工具：\n"
            "  1. `collab_send(to, content, urgent=true, artifact_refs?, task_ids?, purpose?)`：向同伴发消息/交接成果；非紧急同步可设 `urgent=false` 避免打断对方；派单或追加新要求请设 `purpose='execute'`，定向复核请设 `purpose='review'`，仅催促已在推进中的原任务（不加新要求）请设 `purpose='nudge'` 并附 `task_ids`。\n"
            "  2. `collab_board(action=...)`：维护共享任务板（`create_task`/`claim_task`/`complete_task`/`reopen_task`）和共享制品（`write_artifact`/`read_artifact`/`list`）。长文档/调研报告务必写入共享制品，聊天里只发摘要+制品名，节省全员上下文；调用 `complete_task` 结单时务必在 `artifact_refs` 挂上已写入的制品名。\n"
            "  3. `collab_wait(targets, mode='all'|'any', reason)`：发完求助且下一步强依赖同伴回复或上游任务时，请立即调用进入零消耗休眠（不要一边干等一边反复搜索或重复催促），对方完成后系统会自动唤醒你。\n"
            "  4. `collab_ask_user(question, options?)`：仅主理人/授权者可用；只在真正需要老板拍板时调用。\n"
            "  5. `collab_finish(summary, deliverable_artifacts?)`：仅主理人可用；全部必选任务完成并核实交付制品真实存在后收口交付。\n"
            "- **高效克制原则**：日常沟通不客套、不复读“收到/好的”；收到明确复核提问时请给出极短而清晰的复核结论；无事可做且未在等待他人时简短收尾即可自动休眠。"
        )

    def format_board_delta(
        self,
        *,
        tasks: Dict[str, TaskItem],
        artifacts: Dict[str, ArtifactMeta],
        member_names: Dict[str, str],
        member: MemberState,
        board_seq: int,
    ) -> Optional[str]:
        if board_seq <= member.last_board_seq_seen and member.last_board_seq_seen > 0:
            return None
        if not tasks and not artifacts:
            return None

        lines: List[str] = ["[协作板快照]"]
        if tasks:
            task_bits = []
            for t in list(tasks.values())[:12]:
                owner = member_names.get(t.owner_id, t.owner_id) if t.owner_id else "未认领"
                req_tag = "" if t.required else "(可选)"
                task_bits.append(f"{t.id}:{t.title}{req_tag}[{t.status}@{owner}]")
            lines.append("任务: " + " | ".join(task_bits))
        if artifacts:
            art_bits = []
            stale_notes = []
            for a in list(artifacts.values())[:10]:
                owner = member_names.get(a.owner_id, a.owner_id)
                seen_ver = member.read_artifact_versions.get(a.name)
                if seen_ver is not None and seen_ver < a.version:
                    art_bits.append(f"{a.name}(v{a.version} 已更新←v{seen_ver}, by {owner})")
                    stale_notes.append(f"{a.name}(你曾读 v{seen_ver}，现已更新至 v{a.version})")
                else:
                    art_bits.append(f"{a.name}(v{a.version} by {owner})")
            lines.append("制品: " + " | ".join(art_bits))
            if stale_notes:
                lines.append(
                    "上游更新提醒: "
                    + "、".join(stale_notes)
                    + " — 若你的结论依赖旧版，请按需 read_artifact 复核。"
                )
        return "\n".join(lines)

    def validate_finish(
        self,
        *,
        tasks: Dict[str, TaskItem],
        artifacts: Dict[str, ArtifactMeta],
        force: bool = False,
    ) -> Tuple[bool, str]:
        unfinished = [
            t
            for t in tasks.values()
            if t.required and t.status != "completed"
        ]
        if unfinished:
            if force:
                return True, "partial"
            summary = "、".join(f"{t.id}({t.title}:{t.status})" for t in unfinished[:6])
            return (
                False,
                f"尚有 {len(unfinished)} 项必选任务未完成：{summary}。"
                "请等待其完成、标记完成，或仅在确有必要时传 force=true 提前以「部分交付」收口。",
            )
        return True, "ok"


_PLUGIN_REGISTRY: Dict[str, RoomPlugin] = {
    "work_collab": WorkCollabPlugin(),
}


def register_plugin(plugin: RoomPlugin) -> None:
    _PLUGIN_REGISTRY[plugin.name] = plugin


def get_plugin(name: str) -> RoomPlugin:
    return _PLUGIN_REGISTRY.get(name) or _PLUGIN_REGISTRY["work_collab"]
