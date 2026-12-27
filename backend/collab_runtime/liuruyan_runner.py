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
import json
import logging
from typing import Any, Dict, List, Optional

from .models import AgentTurnRunner, TurnContext, TurnResult
from .tools import CollabTurnBinding, bind_collab_turn

logger = logging.getLogger(__name__)

# Compact middle turns once a member's private history exceeds this many entries
_HISTORY_COMPACT_TRIGGER = 28
_HISTORY_KEEP_RECENT = 10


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

    async def run_turn(self, ctx: TurnContext) -> TurnResult:
        from backend.agent import _skip_memory_context_var, get_agent
        from backend.llm_call_config import ModelResolutionError, resolve_call_model_config
        from backend.llm_client import use_accounting_session, use_call_config
        from backend.tools.defense.permission_gate import (
            EXECUTION_PERMISSION_MODE,
            normalize_permission_mode,
        )

        agent_id = ctx.member.spec.agent_id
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
                            input_tokens=binding.input_tokens,
                            cached_input_tokens=binding.cached_input_tokens,
                            output_tokens=binding.output_tokens,
                            model=getattr(call_config, "model", None),
                            usage_already_recorded=binding.usage_live_synced,
                        )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            return TurnResult(
                error=str(exc),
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
