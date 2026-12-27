"""上下文构成精确拆分、分项下钻明细与轮中刷新（单一真相）。

解决旧版 compute_context_breakdown 的 5 类数据口径问题，并提供 P2 点击下钻明细：
1. 消除主 system（messages[0]）与 base_system / system_extra 的重复计数；
2. 覆盖默认开启的 v2 Middleware（UserMemoryInject / SkillsInject）注入内容；
3. 按 tool_loop_runner 每轮实际下发的 tools 列表统计（反映 Deferred Tool Loading、
   tool_search 按需激活及 MCP 工具真实体积）；
4. 随工具循环每轮消息增长与轮中微压缩（maybe_microcompact_mid_turn）实时刷新；
5. 与 memory_manager.check_conversation_overflow 完全对齐的真实历史压缩水位；
6. 为 8 个分项提供真实、零伪造的二级下钻明细（details），便于一眼定位上下文占用大户。

设计红线：
- 纯函数、无实例状态（遵守 01-singleton-no-instance-state）；
- 绝不原地修改 messages / tools / prompt 内容（遵守 03-prompt-cache-discipline）；
- 任何局部估算异常静默降级为 0，绝不阻断主对话流程。
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

from backend.token_estimation import approx_tokens, message_tokens, tool_token_estimate

logger = logging.getLogger(__name__)

CONTEXT_BREAKDOWN_VERSION = 2

# 仅锚定消息尾部的非嵌套闭合匹配，绝不跨用户正文中的同名标签误吞正常发言。
_TURN_MEMORY_TAIL_RE = re.compile(
    r"(?:^|\n\n)(<turn-memory>(?:(?!</?turn-memory>).)*</turn-memory>)\s*$",
    re.DOTALL | re.IGNORECASE,
)
_RUNTIME_CONTEXT_TAIL_RE = re.compile(
    r"(?:^|\n\n)(<runtime-context>(?:(?!</?runtime-context>).)*</runtime-context>)\s*$",
    re.DOTALL | re.IGNORECASE,
)
_SKILLS_BLOCK_RE = re.compile(
    r"<skills>\s*.*?\s*</skills>",
    re.DOTALL | re.IGNORECASE,
)
_MEMORY_CONTEXT_MARKER = "以下是你的记忆上下文："


def _merge_detail_items(
    items: Iterable[Dict[str, Any]],
    *,
    sort_desc: bool = True,
    max_items: Optional[int] = None,
    rollup_label_fn=None,
) -> List[Dict[str, Any]]:
    """合并同名明细项、过滤 0 值、可选按体积降序排列并收口长尾。"""
    merged: Dict[str, Dict[str, Any]] = {}
    order: List[str] = []
    for raw in items:
        if not isinstance(raw, dict):
            continue
        label = str(raw.get("label") or "").strip()
        tok = int(raw.get("tokens") or 0)
        if not label or tok <= 0:
            continue
        meta = raw.get("meta")
        if label not in merged:
            order.append(label)
            entry: Dict[str, Any] = {"label": label, "tokens": tok}
            if isinstance(meta, str) and meta.strip():
                entry["meta"] = meta.strip()
            merged[label] = entry
        else:
            merged[label]["tokens"] += tok
            if isinstance(meta, str) and meta.strip() and "meta" not in merged[label]:
                merged[label]["meta"] = meta.strip()

    result = [merged[k] for k in order]
    if sort_desc:
        result.sort(key=lambda x: x["tokens"], reverse=True)

    if max_items is not None and len(result) > max_items:
        head = result[:max_items]
        tail = result[max_items:]
        tail_tokens = sum(item["tokens"] for item in tail)
        if tail_tokens > 0:
            lbl = (
                rollup_label_fn(len(tail))
                if callable(rollup_label_fn)
                else f"其余 {len(tail)} 项"
            )
            head.append({"label": lbl, "tokens": tail_tokens})
        return head
    return result


def _is_tool_image_user_message(message: Dict[str, Any]) -> bool:
    """判断是否为 多模态延迟图像投递机制 拆出的工具图片附带 user message。"""
    if message.get("role") != "user":
        return False
    content = message.get("content")
    if not isinstance(content, list) or not content:
        return False
    first = content[0]
    if not isinstance(first, dict) or first.get("type") != "text":
        return False
    text = str(first.get("text") or "")
    return text.startswith("Attached ") and "tool result(s) above:" in text


def _is_pure_tool_result_user_message(message: Dict[str, Any]) -> bool:
    """判断是否为 Anthropic 风格的纯 tool_result user 消息（非人类发言）。"""
    if message.get("role") != "user":
        return False
    content = message.get("content")
    if not isinstance(content, list) or not content:
        return False
    return all(isinstance(p, dict) and p.get("type") == "tool_result" for p in content)


def _strip_system_injected_tails(
    text: str,
    *,
    expected_runtime_tail: Optional[str] = None,
    expected_turn_memory_tail: Optional[str] = None,
) -> Tuple[str, int, int, bool, bool]:
    """仅从当前轮用户消息末尾精确剥离系统追加的 <turn-memory> 与 <runtime-context>。

    剥离顺序与注入顺序相反（先剥最后追加的 <turn-memory>，再剥其前的 <runtime-context>）：
    - 当调用方提供了精确的 `expected_runtime_tail` / `expected_turn_memory_tail`
      （来自 build_messages / get_memory_context_split 独立元数据）时，仅执行严格后缀匹配；
      若为 ""（明确无注入）则绝不误匹配用户正文中的同名标签。
    - 仅在对应参数为 None（无元数据兜底路径）时才启用尾部非嵌套正则。

    返回 (remaining_text, runtime_dynamic_tokens, turn_memory_tokens, runtime_matched, memory_matched)。
    """
    if not text or "<" not in text:
        return text, 0, 0, False, False

    cur = text.rstrip()
    dynamic_tokens = 0
    memory_tokens = 0
    runtime_matched = False
    memory_matched = False

    def _try_strip_turn_memory() -> None:
        nonlocal cur, memory_tokens, memory_matched
        if memory_matched:
            return
        if expected_turn_memory_tail is not None:
            clean_mem = expected_turn_memory_tail.strip()
            if clean_mem and cur.endswith(clean_mem):
                memory_tokens += approx_tokens(clean_mem)
                cur = cur[: len(cur) - len(clean_mem)].rstrip()
                memory_matched = True
        else:
            m_mem = _TURN_MEMORY_TAIL_RE.search(cur)
            if m_mem:
                memory_tokens += approx_tokens(m_mem.group(1))
                cur = cur[: m_mem.start()].rstrip()
                memory_matched = True

    # 1) 先尝试剥离最后追加的 <turn-memory>（由 UserMemoryInjectMiddleware 尾部挂载）
    _try_strip_turn_memory()

    # 2) 再剥离 <runtime-context>（优先使用 build_messages 记录的精确后缀，避免吞掉用户正文）
    if expected_runtime_tail is not None:
        clean_expected = expected_runtime_tail.strip()
        if clean_expected and cur.endswith(clean_expected):
            dynamic_tokens += approx_tokens(clean_expected)
            cur = cur[: len(cur) - len(clean_expected)].rstrip()
            runtime_matched = True
    else:
        m_rt = _RUNTIME_CONTEXT_TAIL_RE.search(cur)
        if m_rt:
            dynamic_tokens += approx_tokens(m_rt.group(1))
            cur = cur[: m_rt.start()].rstrip()
            runtime_matched = True

    # 3) 兼容顺序互换场景：若 <runtime-context> 之后还有一层 <turn-memory>
    _try_strip_turn_memory()

    return cur.strip(), dynamic_tokens, memory_tokens, runtime_matched, memory_matched


def _classify_extra_system_text(text: str) -> Tuple[int, int, int]:
    """把主 system 之外的附加 system 文本归类为 (system_tokens, rules_skills_tokens, memory_tokens)。"""
    cleaned = (text or "").strip()
    if not cleaned:
        return 0, 0, 0

    rules_skills_tokens = 0
    memory_tokens = 0
    system_tokens = 0

    def _collect_skills(match: re.Match[str]) -> str:
        nonlocal rules_skills_tokens
        rules_skills_tokens += approx_tokens(match.group(0))
        return ""

    rem = _SKILLS_BLOCK_RE.sub(_collect_skills, cleaned).strip()
    if not rem:
        return system_tokens, rules_skills_tokens, memory_tokens

    idx = rem.find(_MEMORY_CONTEXT_MARKER)
    if idx >= 0:
        before = rem[:idx].strip()
        mem_part = rem[idx:].strip()
        if before:
            system_tokens += approx_tokens(before)
        if mem_part:
            memory_tokens += approx_tokens(mem_part)
    else:
        system_tokens += approx_tokens(rem)

    return system_tokens, rules_skills_tokens, memory_tokens


def _extract_system_message_text(message: Dict[str, Any]) -> str:
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for part in content:
            if isinstance(part, dict) and part.get("type") == "text":
                txt = str(part.get("text") or "")
                if txt:
                    parts.append(txt)
        return "\n\n".join(parts)
    return str(content or "")


def _estimate_content_part_tokens(part: Dict[str, Any]) -> int:
    ptype = part.get("type")
    if ptype == "text":
        return approx_tokens(str(part.get("text") or ""))
    if ptype == "thinking":
        return approx_tokens(str(part.get("thinking") or ""))
    if ptype == "tool_use":
        t = approx_tokens(str(part.get("name") or ""))
        inp = part.get("input")
        if inp:
            t += approx_tokens(json.dumps(inp, ensure_ascii=False))
        return t
    if ptype == "tool_result":
        inner = part.get("content")
        if isinstance(inner, str):
            return approx_tokens(inner)
        if isinstance(inner, list):
            total = 0
            for sub in inner:
                if isinstance(sub, dict) and sub.get("type") == "text":
                    total += approx_tokens(str(sub.get("text") or ""))
                else:
                    total += 250
            return total
        return approx_tokens(str(inner or ""))
    return 250


def _build_tools_details(
    per_tool: List[Tuple[str, int]],
) -> List[Dict[str, Any]]:
    """按 MCP Server 分组 + 延迟索引单独拆出 + 内置工具 Top 5 收口。"""
    if not per_tool:
        return []

    mcp_servers: Dict[str, Tuple[int, int]] = {}  # server -> (tokens, count)
    builtins: List[Tuple[str, int]] = []
    deferred_tok = 0

    for name, tok in per_tool:
        if tok <= 0:
            continue
        if name == "tool_search":
            deferred_tok += tok
        elif name.startswith("mcp__"):
            parts = name.split("__")
            server = parts[1] if len(parts) >= 3 and parts[1] else "mcp"
            prev_tok, prev_cnt = mcp_servers.get(server, (0, 0))
            mcp_servers[server] = (prev_tok + tok, prev_cnt + 1)
        else:
            builtins.append((name or "unnamed", tok))

    entries: List[Dict[str, Any]] = []
    for server, (tok, cnt) in sorted(mcp_servers.items(), key=lambda kv: kv[1][0], reverse=True):
        entries.append({"label": f"MCP · {server}", "tokens": tok, "meta": f"{cnt} 个"})

    if deferred_tok > 0:
        entries.append({"label": "tool_search（延迟目录）", "tokens": deferred_tok})

    builtins.sort(key=lambda x: x[1], reverse=True)
    top_n = 5
    for bname, btok in builtins[:top_n]:
        entries.append({"label": bname, "tokens": btok})

    entries.sort(key=lambda x: x["tokens"], reverse=True)

    rest = builtins[top_n:]
    if rest:
        rest_tok = sum(t for _, t in rest)
        if rest_tok > 0:
            entries.append({"label": f"其余 {len(rest)} 个内置工具", "tokens": rest_tok})

    return entries


def estimate_tool_defs_tokens(
    tools: Optional[Iterable[Dict[str, Any]]],
    *,
    return_details: bool = False,
) -> Any:
    """按实际下发给 LLM 的 tools 列表估算 token（兼容 OpenAI 与 Anthropic 格式）。"""
    if not tools:
        empty_meta = {"count": 0, "mcp_count": 0, "deferred_active": False}
        return (0, empty_meta, []) if return_details else (0, empty_meta)

    total = 0
    count = 0
    mcp_count = 0
    deferred_active = False
    per_tool: List[Tuple[str, int]] = []

    for item in tools:
        if not isinstance(item, dict):
            continue
        count += 1
        if item.get("type") == "function" and isinstance(item.get("function"), dict):
            fn = item["function"]
            name = str(fn.get("name") or "")
            desc = str(fn.get("description") or "")
            schema = fn.get("parameters") or {}
        else:
            name = str(item.get("name") or "")
            desc = str(item.get("description") or "")
            schema = item.get("input_schema") or item.get("parameters") or {}

        if name.startswith("mcp__"):
            mcp_count += 1
        if name == "tool_search":
            deferred_active = True

        one_tok = 0
        try:
            schema_dict = schema if isinstance(schema, dict) else {}
            one_tok = tool_token_estimate(f"{name}\n{desc}" if name else desc, schema_dict)
        except Exception:
            try:
                one_tok = approx_tokens(json.dumps(item, ensure_ascii=False))
            except Exception:
                one_tok = 0
        total += one_tok
        per_tool.append((name, one_tok))

    meta = {
        "count": count,
        "mcp_count": mcp_count,
        "deferred_active": deferred_active,
    }
    if return_details:
        return total, meta, _build_tools_details(per_tool)
    return total, meta


def _estimate_tools_from_registry(
    agent_id: Optional[str],
    session_id: Optional[str] = None,
) -> Tuple[int, Dict[str, Any], List[Dict[str, Any]]]:
    """无现成 tools 列表时（例如 build_messages 初期或无工具直聊），按与
    tool_loop_runner 相同的 session 级策略读取工具定义估算。"""
    try:
        from backend.agent_config import get_agent_manager
        from backend.tools.builtin.clean_registry import registry

        mgr = get_agent_manager()
        allowed = mgr.get_allowed_tools(agent_id) if agent_id else None
        deferred_policy = mgr.get_deferred_tools_mode(agent_id) if agent_id else "auto"

        if callable(getattr(type(registry), "get_tool_definitions_for_session", None)):
            defs = registry.get_tool_definitions_for_session(
                format="anthropic",
                allowed_tools=allowed,
                session_id=session_id,
                deferred_policy=deferred_policy,
            )
            return estimate_tool_defs_tokens(defs, return_details=True)

        names = list(registry.tools.keys()) if allowed is None else [n for n in allowed if n in registry.tools]
        total = 0
        mcp_count = 0
        deferred_active = False
        per_tool: List[Tuple[str, int]] = []
        for n in names:
            t = registry.tools.get(n) or {}
            if n.startswith("mcp__"):
                mcp_count += 1
            if n == "tool_search":
                deferred_active = True
            one = tool_token_estimate(
                t.get("description") or "", t.get("input_schema") or {}
            )
            total += one
            per_tool.append((n, one))
        return total, {
            "count": len(names),
            "mcp_count": mcp_count,
            "deferred_active": deferred_active,
        }, _build_tools_details(per_tool)
    except Exception:
        return 0, {"count": 0, "mcp_count": 0, "deferred_active": False}, []


def _build_compaction_snapshot(
    non_system_messages: List[Dict[str, Any]],
    *,
    checkpoint_summary: str,
    context_length: Optional[int],
    compaction_meta: Optional[Dict[str, Any]] = None,
) -> Tuple[Optional[int], Optional[int], Optional[Dict[str, Any]]]:
    """按 memory_manager.check_conversation_overflow 同源口径计算历史压缩状态。"""
    if not context_length or context_length <= 0:
        return None, None, None

    try:
        from backend.memory_manager import (
            estimate_history_tokens,
            estimate_tokens,
            resolve_conversation_thresholds,
        )

        warning_threshold, overflow_threshold = resolve_conversation_thresholds(context_length)
        history_tokens = estimate_history_tokens(non_system_messages)
        if checkpoint_summary:
            history_tokens += estimate_tokens(checkpoint_summary)

        if history_tokens > overflow_threshold:
            status = "overflow"
        elif history_tokens > warning_threshold:
            status = "warning"
        else:
            status = "ok"

        meta = compaction_meta or {}
        count = max(0, int(meta.get("count") or 0))
        last_before = meta.get("last_tokens_before")
        last_after = meta.get("last_tokens_after")
        last_before_int = int(last_before) if isinstance(last_before, (int, float)) else None
        last_after_int = int(last_after) if isinstance(last_after, (int, float)) else None
        last_freed = (
            max(0, last_before_int - last_after_int)
            if last_before_int is not None and last_after_int is not None
            else None
        )
        covered_messages = max(0, int(meta.get("covered_messages") or 0))

        last_decision_tokens = meta.get("last_decision_tokens")
        last_decision_tokens_int = (
            int(last_decision_tokens) if isinstance(last_decision_tokens, (int, float)) else None
        )
        raw_last_status = meta.get("last_decision_status")
        last_decision_status = (
            str(raw_last_status)
            if raw_last_status in ("ok", "warning", "overflow")
            else None
        )

        compaction = {
            "status": status,
            "history_tokens": int(history_tokens),
            "warning_threshold": int(warning_threshold),
            "overflow_threshold": int(overflow_threshold),
            "count": count,
            "last_tokens_before": last_before_int,
            "last_tokens_after": last_after_int,
            "last_freed": last_freed,
            "covered_messages": covered_messages,
            "last_decision_tokens": last_decision_tokens_int,
            "last_decision_status": last_decision_status,
        }
        return int(warning_threshold), int(overflow_threshold), compaction
    except Exception:
        logger.debug("[context_breakdown] compaction snapshot failed", exc_info=True)
        return None, None, None


def compute_context_breakdown_v2(
    *,
    messages: Optional[List[Dict[str, Any]]] = None,
    system_text: str = "",
    base_system: str = "",
    system_extra: str = "",
    prompt_segments: Optional[Dict[str, Any]] = None,
    tools: Optional[List[Dict[str, Any]]] = None,
    use_tools: bool = True,
    agent_id: Optional[str] = None,
    session_id: Optional[str] = None,
    model_id: Optional[str] = None,
    context_length: Optional[int] = None,
    compaction_meta: Optional[Dict[str, Any]] = None,
    checkpoint_summary: str = "",
    round_num: int = 0,
) -> Dict[str, Any]:
    """按「稳定前缀 → 动态尾部」严格互斥计算本轮上下文构成及二级下钻明细。

    所有内容块只归属一个统计分类，保证：
    total == tools + system + checkpoint + rules_skills + memory + messages + tool_results + dynamic
    """
    msgs = list(messages or [])

    system_tokens = 0
    checkpoint_tokens = 0
    rules_skills_tokens = 0
    memory_tokens = 0
    messages_tokens = 0
    tool_results_tokens = 0
    dynamic_tokens = 0

    # ── 二级下钻明细收集器 ──
    system_detail_raw: List[Dict[str, Any]] = []
    rules_detail_raw: List[Dict[str, Any]] = []
    dynamic_detail_raw: List[Dict[str, Any]] = []
    stable_memory_tokens = 0
    turn_memory_tokens = 0

    user_msg_tokens = 0
    user_msg_count = 0
    assistant_text_tokens = 0
    assistant_msg_count = 0
    thinking_tokens = 0
    tool_call_args_tokens = 0
    tool_call_args_count = 0

    # 工具结果按调用工具名归组：tool_id -> tool_name
    tool_id_to_name: Dict[str, str] = {}
    tool_result_by_name: Dict[str, List[int]] = {}  # name -> [tokens, count]

    def _add_tool_result(name: str, tok: int) -> None:
        if tok <= 0:
            return
        bucket = tool_result_by_name.get(name)
        if bucket is None:
            tool_result_by_name[name] = [tok, 1]
        else:
            bucket[0] += tok
            bucket[1] += 1

    # ── 1. 主系统提示（来自 prompt_segments 或 base_system / system_extra）──
    primary_system_handled = False
    primary_system_text = ""
    expected_runtime_tail: Optional[str] = None
    expected_turn_memory_tail: Optional[str] = None

    if isinstance(prompt_segments, dict) and prompt_segments:
        system_tokens += max(0, int(prompt_segments.get("system") or 0))
        checkpoint_tokens += max(0, int(prompt_segments.get("checkpoint") or 0))
        rules_skills_tokens += max(0, int(prompt_segments.get("rules_skills") or 0))
        dynamic_tokens += max(0, int(prompt_segments.get("dynamic") or 0))
        primary_system_text = str(prompt_segments.get("primary_system_text") or "")
        if "runtime_tail_text" in prompt_segments:
            expected_runtime_tail = str(prompt_segments.get("runtime_tail_text") or "")
        if "turn_memory_tail_text" in prompt_segments:
            expected_turn_memory_tail = str(prompt_segments.get("turn_memory_tail_text") or "")
        primary_system_handled = True
        if isinstance(prompt_segments.get("system_items"), list):
            system_detail_raw.extend(prompt_segments["system_items"])
        if isinstance(prompt_segments.get("rules_items"), list):
            rules_detail_raw.extend(prompt_segments["rules_items"])
        if isinstance(prompt_segments.get("dynamic_items"), list):
            dynamic_detail_raw.extend(prompt_segments["dynamic_items"])
    elif base_system or system_extra:
        if base_system:
            try:
                system_tokens += approx_tokens(base_system)
            except Exception:
                pass
        if system_extra:
            try:
                dynamic_tokens += approx_tokens(system_extra)
            except Exception:
                pass
        primary_system_handled = True

    # ── 2. 扫描 messages（按 role 分类，彻底避免主 system 重复计数与用户正文标签误吞）──
    has_system_msg_in_list = any(
        isinstance(m, dict) and m.get("role") == "system" for m in msgs
    )
    # 仅定位最后一条人类 user 消息用于识别系统追加的尾部运行上下文 / 动态记忆；
    # 历史上用户发言中的技术标签绝不误归入动态注入。
    last_human_user_idx = -1
    for _i in range(len(msgs) - 1, -1, -1):
        _cand = msgs[_i]
        if (
            isinstance(_cand, dict)
            and _cand.get("role") == "user"
            and not _is_tool_image_user_message(_cand)
            and not _is_pure_tool_result_user_message(_cand)
        ):
            last_human_user_idx = _i
            break

    skipped_primary_system_msg = False
    compaction_history_msgs: List[Dict[str, Any]] = []

    for msg_idx, m in enumerate(msgs):
        if not isinstance(m, dict):
            continue
        role = m.get("role")

        if role == "system":
            if primary_system_handled and not skipped_primary_system_msg:
                skipped_primary_system_msg = True
                continue
            s_tok, rs_tok, mem_tok = _classify_extra_system_text(_extract_system_message_text(m))
            system_tokens += s_tok
            rules_skills_tokens += rs_tok
            memory_tokens += mem_tok
            if s_tok > 0:
                system_detail_raw.append({"label": "附加系统指令", "tokens": s_tok})
            if rs_tok > 0:
                rules_detail_raw.append({"label": "技能清单", "tokens": rs_tok})
            if mem_tok > 0:
                stable_memory_tokens += mem_tok
            continue

        if role == "tool":
            compaction_history_msgs.append(m)
            try:
                tok = message_tokens(m)
            except Exception:
                tok = 0
            tool_results_tokens += tok
            tc_id = str(m.get("tool_call_id") or "")
            tname = tool_id_to_name.get(tc_id) or str(m.get("name") or "工具返回")
            _add_tool_result(tname, tok)
            continue

        if _is_tool_image_user_message(m):
            compaction_history_msgs.append(m)
            try:
                tok = message_tokens(m)
            except Exception:
                tok = 0
            tool_results_tokens += tok
            _add_tool_result("工具图片/媒体附件", tok)
            continue

        content = m.get("content")
        is_tail_target = msg_idx == last_human_user_idx
        if role == "user":
            if isinstance(content, str):
                if is_tail_target:
                    rem_text, d_tok, mem_tok, _, _ = _strip_system_injected_tails(
                        content,
                        expected_runtime_tail=expected_runtime_tail,
                        expected_turn_memory_tail=expected_turn_memory_tail,
                    )
                else:
                    rem_text, d_tok, mem_tok = content, 0, 0
                dynamic_tokens += d_tok
                memory_tokens += mem_tok
                turn_memory_tokens += mem_tok
                compaction_history_msgs.append(
                    {"role": "user", "content": rem_text} if (d_tok or mem_tok) else m
                )
                if rem_text:
                    u_tok = approx_tokens(rem_text) + 4
                    messages_tokens += u_tok
                    user_msg_tokens += u_tok
                    user_msg_count += 1
                elif d_tok == 0 and mem_tok == 0:
                    messages_tokens += 4
                    user_msg_tokens += 4
                    user_msg_count += 1
            elif isinstance(content, list):
                user_part_tokens = 0
                tool_part_tokens = 0
                msg_d_tok = 0
                msg_mem_tok = 0
                has_tool_result = False
                has_user_content = False
                per_block_tool_results: List[Tuple[str, int]] = []
                cleaned_blocks_for_compaction: List[Any] = []
                # 反向扫描 text block，仅剥离真正附在末尾的 <turn-memory> 与 <runtime-context>
                remaining_expected_rt = expected_runtime_tail if is_tail_target else ""
                remaining_expected_tm = expected_turn_memory_tail if is_tail_target else ""
                tail_scan_open = is_tail_target
                stripped_texts_by_idx: Dict[int, str] = {}
                if is_tail_target:
                    for b_idx in range(len(content) - 1, -1, -1):
                        b = content[b_idx]
                        if not isinstance(b, dict) or b.get("type") != "text":
                            break
                        if not tail_scan_open:
                            break
                        raw_txt = str(b.get("text") or "")
                        rem_txt, d_tok, mem_tok, rt_hit, mem_hit = _strip_system_injected_tails(
                            raw_txt,
                            expected_runtime_tail=remaining_expected_rt,
                            expected_turn_memory_tail=remaining_expected_tm,
                        )
                        if d_tok or mem_tok:
                            stripped_texts_by_idx[b_idx] = rem_txt
                            msg_d_tok += d_tok
                            msg_mem_tok += mem_tok
                            if rt_hit:
                                remaining_expected_rt = ""
                            if mem_hit:
                                remaining_expected_tm = ""
                            # 若整块都是尾部注入（剥离后为空），允许继续向上检查紧邻的前一块
                            if rem_txt:
                                tail_scan_open = False
                        else:
                            tail_scan_open = False

                for b_idx, part in enumerate(content):
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    if ptype == "tool_result":
                        has_tool_result = True
                        ptok = _estimate_content_part_tokens(part)
                        tool_part_tokens += ptok
                        tu_id = str(part.get("tool_use_id") or "")
                        tname = tool_id_to_name.get(tu_id) or "工具返回"
                        per_block_tool_results.append((tname, ptok))
                        cleaned_blocks_for_compaction.append(part)
                    elif ptype == "text":
                        txt_val = (
                            stripped_texts_by_idx[b_idx]
                            if b_idx in stripped_texts_by_idx
                            else str(part.get("text") or "")
                        )
                        if txt_val:
                            has_user_content = True
                            user_part_tokens += approx_tokens(txt_val)
                            cleaned_blocks_for_compaction.append({"type": "text", "text": txt_val})
                    else:
                        has_user_content = True
                        user_part_tokens += _estimate_content_part_tokens(part)
                        cleaned_blocks_for_compaction.append(part)

                compaction_history_msgs.append(
                    {"role": "user", "content": cleaned_blocks_for_compaction}
                    if (msg_d_tok or msg_mem_tok)
                    else m
                )
                dynamic_tokens += msg_d_tok
                memory_tokens += msg_mem_tok
                turn_memory_tokens += msg_mem_tok
                if has_tool_result and not has_user_content:
                    tool_results_tokens += tool_part_tokens + 4
                    overhead_added = False
                    for tname, ptok in per_block_tool_results:
                        _add_tool_result(tname, ptok + (4 if not overhead_added else 0))
                        overhead_added = True
                else:
                    tool_results_tokens += tool_part_tokens
                    for tname, ptok in per_block_tool_results:
                        _add_tool_result(tname, ptok)
                    if has_user_content or (msg_d_tok == 0 and msg_mem_tok == 0 and not has_tool_result):
                        u_tok = user_part_tokens + 4
                        messages_tokens += u_tok
                        user_msg_tokens += u_tok
                        user_msg_count += 1
            else:
                compaction_history_msgs.append(m)
                try:
                    u_tok = message_tokens(m)
                except Exception:
                    u_tok = 0
                messages_tokens += u_tok
                user_msg_tokens += u_tok
                user_msg_count += 1
            continue

        # assistant（文本 + thinking + tool_calls/tool_use）
        if role == "assistant":
            compaction_history_msgs.append(m)
            a_text_tok = 0
            a_think_tok = 0
            a_tc_tok = 0
            if isinstance(content, str):
                a_text_tok += approx_tokens(content)
            elif isinstance(content, list):
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    ptok = _estimate_content_part_tokens(part)
                    if ptype == "thinking":
                        a_think_tok += ptok
                    elif ptype == "tool_use":
                        a_tc_tok += ptok
                        tool_call_args_count += 1
                        tu_id = str(part.get("id") or "")
                        tu_name = str(part.get("name") or "")
                        if tu_id and tu_name:
                            tool_id_to_name[tu_id] = tu_name
                    else:
                        a_text_tok += ptok
            reasoning = m.get("reasoning_content")
            if isinstance(reasoning, str) and reasoning:
                a_think_tok += approx_tokens(reasoning)
            tool_calls = m.get("tool_calls")
            if isinstance(tool_calls, list):
                for tc in tool_calls:
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") or {}
                    fn_name = str(fn.get("name") or "")
                    tc_id = str(tc.get("id") or "")
                    if tc_id and fn_name:
                        tool_id_to_name[tc_id] = fn_name
                    a_tc_tok += approx_tokens(fn_name) + approx_tokens(str(fn.get("arguments") or ""))
                    tool_call_args_count += 1

            total_a = a_text_tok + a_think_tok + a_tc_tok + 4
            messages_tokens += total_a
            assistant_msg_count += 1
            assistant_text_tokens += a_text_tok + 4
            thinking_tokens += a_think_tok
            tool_call_args_tokens += a_tc_tok
            continue

        compaction_history_msgs.append(m)
        try:
            other_tok = message_tokens(m)
        except Exception:
            other_tok = 0
        messages_tokens += other_tok
        user_msg_tokens += other_tok

    # ── 3. Anthropic 路径：所有 system 已被 _split_system_and_chat_messages 抽到 system_text ──
    if system_text and not has_system_msg_in_list:
        clean_sys = system_text.strip()
        if primary_system_handled:
            primary_clean = primary_system_text.strip()
            if primary_clean and clean_sys.startswith(primary_clean):
                tail_sys = clean_sys[len(primary_clean):].strip()
                if tail_sys:
                    s_tok, rs_tok, mem_tok = _classify_extra_system_text(tail_sys)
                    system_tokens += s_tok
                    rules_skills_tokens += rs_tok
                    memory_tokens += mem_tok
                    if s_tok > 0:
                        system_detail_raw.append({"label": "附加系统指令", "tokens": s_tok})
                    if rs_tok > 0:
                        rules_detail_raw.append({"label": "技能清单", "tokens": rs_tok})
                    if mem_tok > 0:
                        stable_memory_tokens += mem_tok
            else:
                m_idx = clean_sys.find(_MEMORY_CONTEXT_MARKER)
                if m_idx >= 0 and _MEMORY_CONTEXT_MARKER not in primary_clean:
                    extra_sys = clean_sys[m_idx:]
                    s_tok, rs_tok, mem_tok = _classify_extra_system_text(extra_sys)
                    system_tokens += s_tok
                    rules_skills_tokens += rs_tok
                    memory_tokens += mem_tok
                    if s_tok > 0:
                        system_detail_raw.append({"label": "附加系统指令", "tokens": s_tok})
                    if rs_tok > 0:
                        rules_detail_raw.append({"label": "技能清单", "tokens": rs_tok})
                    if mem_tok > 0:
                        stable_memory_tokens += mem_tok
                elif "<skills>" in clean_sys and "<skills>" not in primary_clean:
                    for match in _SKILLS_BLOCK_RE.finditer(clean_sys):
                        sk_tok = approx_tokens(match.group(0))
                        rules_skills_tokens += sk_tok
                        if sk_tok > 0:
                            rules_detail_raw.append({"label": "技能清单", "tokens": sk_tok})
        else:
            s_tok, rs_tok, mem_tok = _classify_extra_system_text(clean_sys)
            system_tokens += s_tok
            rules_skills_tokens += rs_tok
            memory_tokens += mem_tok
            if s_tok > 0:
                system_detail_raw.append({"label": "系统提示正文", "tokens": s_tok})
            if rs_tok > 0:
                rules_detail_raw.append({"label": "技能清单", "tokens": rs_tok})
            if mem_tok > 0:
                stable_memory_tokens += mem_tok

    # ── 4. 工具定义：优先按当轮真实下发 tools 列表估算 ──
    if not use_tools:
        tools_tokens = 0
        tools_meta = {"count": 0, "mcp_count": 0, "deferred_active": False}
        tools_details: List[Dict[str, Any]] = []
    elif tools is not None:
        tools_tokens, tools_meta, tools_details = estimate_tool_defs_tokens(tools, return_details=True)
    else:
        tools_tokens, tools_meta, tools_details = _estimate_tools_from_registry(agent_id, session_id=session_id)

    # ── 5. 历史压缩状态（剥离尾部运行时/动态记忆后与 memory_manager 同口径）──
    warning_threshold, compact_threshold, compaction = _build_compaction_snapshot(
        compaction_history_msgs,
        checkpoint_summary=checkpoint_summary,
        context_length=context_length,
        compaction_meta=compaction_meta,
    )

    # ── 6. 汇总各分项二级下钻明细（按观察目的决定顺序：拼装/注入序 vs 体积降序）──
    details: Dict[str, List[Dict[str, Any]]] = {}

    if tools_details:
        details["tools"] = tools_details

    # 系统提示按真实文件拼装顺序展示
    sys_details = _merge_detail_items(system_detail_raw, sort_desc=False)
    if sys_details:
        details["system"] = sys_details

    if checkpoint_tokens > 0:
        cp_meta_parts: List[str] = []
        if isinstance(compaction, dict):
            if compaction.get("count", 0) > 0:
                cp_meta_parts.append(f"第 {compaction['count']} 次")
            if compaction.get("covered_messages", 0) > 0:
                cp_meta_parts.append(f"覆盖 {compaction['covered_messages']} 条")
        cp_item: Dict[str, Any] = {"label": "历史上下文摘要", "tokens": checkpoint_tokens}
        if cp_meta_parts:
            cp_item["meta"] = " · ".join(cp_meta_parts)
        details["checkpoint"] = [cp_item]

    # 规则与技能按实际注入顺序展示
    rs_details = _merge_detail_items(rules_detail_raw, sort_desc=False)
    if rs_details:
        details["rules_skills"] = rs_details

    mem_items: List[Dict[str, Any]] = []
    if stable_memory_tokens > 0:
        mem_items.append({"label": "会话稳定记忆", "tokens": stable_memory_tokens})
    if turn_memory_tokens > 0:
        mem_items.append({"label": "本轮动态记忆", "tokens": turn_memory_tokens})
    if mem_items:
        details["memory"] = _merge_detail_items(mem_items, sort_desc=False)

    msg_items: List[Dict[str, Any]] = []
    if user_msg_tokens > 0:
        msg_items.append({
            "label": "用户消息",
            "tokens": user_msg_tokens,
            **({"meta": f"{user_msg_count} 条"} if user_msg_count > 0 else {}),
        })
    if assistant_text_tokens > 0:
        msg_items.append({
            "label": "助手回复",
            "tokens": assistant_text_tokens,
            **({"meta": f"{assistant_msg_count} 条"} if assistant_msg_count > 0 else {}),
        })
    if tool_call_args_tokens > 0:
        msg_items.append({
            "label": "工具调用参数",
            "tokens": tool_call_args_tokens,
            **({"meta": f"{tool_call_args_count} 次"} if tool_call_args_count > 0 else {}),
        })
    if thinking_tokens > 0:
        msg_items.append({"label": "模型思考", "tokens": thinking_tokens})
    if msg_items:
        details["messages"] = _merge_detail_items(msg_items, sort_desc=True)

    if tool_result_by_name:
        tr_raw = [
            {"label": name, "tokens": tok, "meta": f"{cnt} 次"}
            for name, (tok, cnt) in tool_result_by_name.items()
            if tok > 0
        ]
        tr_details = _merge_detail_items(
            tr_raw,
            sort_desc=True,
            max_items=6,
            rollup_label_fn=lambda n: f"其余 {n} 类工具结果",
        )
        if tr_details:
            details["tool_results"] = tr_details

    # 动态注入按实际追加顺序展示
    dyn_details = _merge_detail_items(dynamic_detail_raw, sort_desc=False)
    if dyn_details:
        details["dynamic"] = dyn_details

    total = (
        tools_tokens
        + system_tokens
        + checkpoint_tokens
        + rules_skills_tokens
        + memory_tokens
        + messages_tokens
        + tool_results_tokens
        + dynamic_tokens
    )

    return {
        "version": CONTEXT_BREAKDOWN_VERSION,
        "tools": tools_tokens,
        "system": system_tokens,
        "checkpoint": checkpoint_tokens,
        "rules_skills": rules_skills_tokens,
        "memory": memory_tokens,
        "messages": messages_tokens,
        "tool_results": tool_results_tokens,
        "dynamic": dynamic_tokens,
        # 兼容旧消费方：extra 镜像 dynamic，绝不参与二次累加
        "extra": dynamic_tokens,
        "total": total,
        "model": model_id,
        "context_length": context_length,
        "compact_threshold": compact_threshold,
        "compact_warning_threshold": warning_threshold,
        "compaction": compaction,
        "tools_meta": tools_meta,
        "details": details,
        "round": max(0, int(round_num or 0)),
    }


def refresh_round_context_breakdown(
    *,
    session_id: Optional[str],
    messages: List[Dict[str, Any]],
    system_text: str = "",
    tools: Optional[List[Dict[str, Any]]] = None,
    agent_id: Optional[str] = None,
    model_name: Optional[str] = None,
    round_num: int = 0,
) -> Optional[Dict[str, Any]]:
    """在 tool_loop_runner 每轮发请求前刷新会话上下文构成与分项下钻明细。

    此时 v2 before_model 中间件已注入、当轮 tools 已按 deferred 策略加载、
    轮中微压缩已执行完毕——与真正发给模型的 payload 100% 同步。
    """
    if not session_id:
        return None
    try:
        from backend.llm_client import _active_call_config_var
        from backend.memory_manager import resolve_active_context_length
        from backend.session import get_session_manager

        mgr = get_session_manager()
        ctx_meta = mgr.get_context_breakdown_context(session_id) or {}

        cc = _active_call_config_var.get()
        effective_model = (
            (getattr(cc, "model", None) if cc is not None else None)
            or ctx_meta.get("model")
            or model_name
            or None
        )
        effective_ctx_len = ctx_meta.get("context_length")
        if not effective_ctx_len:
            effective_ctx_len = resolve_active_context_length(effective_model or "")

        bd = compute_context_breakdown_v2(
            messages=messages,
            system_text=system_text,
            prompt_segments=ctx_meta.get("prompt_segments"),
            tools=tools,
            use_tools=True,
            agent_id=agent_id,
            session_id=session_id,
            model_id=effective_model,
            context_length=effective_ctx_len,
            compaction_meta=ctx_meta.get("compaction_meta"),
            checkpoint_summary=str(ctx_meta.get("checkpoint_summary") or ""),
            round_num=round_num,
        )
        mgr.set_latest_context_breakdown(session_id, bd)
        return bd
    except Exception:
        logger.debug("[context_breakdown] round refresh failed sid=%s", session_id, exc_info=True)
        return None


__all__ = [
    "CONTEXT_BREAKDOWN_VERSION",
    "compute_context_breakdown_v2",
    "estimate_tool_defs_tokens",
    "refresh_round_context_breakdown",
]
