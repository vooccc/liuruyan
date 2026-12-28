"""共享多轮工具循环编排（Anthropic / OpenAI 兼容协议共用）。

只收口两边完全一致的业务循环骨架（白名单/延迟工具刷新、轮中微压缩、chain_hook、
ask_user_question 挂起、ToolLoopGuard、max_rounds 收尾）；协议专属逻辑通过
轻量回调传入，不引入厚重的 Protocol / Adapter 样板类。
"""
from __future__ import annotations

import logging
import traceback
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

_LOOP_CTL_EVENT = "_tool_loop_ctl"
_BATCH_EXECUTED_EVENT = "_tool_batch_executed"


def loop_control(action: str) -> Dict[str, str]:
    return {"type": _LOOP_CTL_EVENT, "action": action}


async def execute_tool_batch_streaming(
    *,
    tool_registry: Any,
    tool_calls: List[Dict[str, Any]],
    stream: bool,
    agent_id: Optional[str],
    session_id: Optional[str],
    llm_client: Any,
    include_id_and_trace: bool = False,
    error_prefix: str = "Tool execution failed",
    downgrade_images: Optional[
        Callable[[str, List[Dict[str, Any]]], Tuple[str, List[Dict[str, Any]]]]
    ] = None,
) -> AsyncIterator[Dict[str, Any]]:
    """OpenAI / Anthropic 共用的单轮工具批调度、真流式事件推送与图片附件拆块。

    只负责完全一致的执行与事件发射阶段，末尾产出一个 `_tool_batch_executed` 内部摘要事件，
    由调用方按各自协议封装 `tool_result_msgs`（OpenAI: 多条 role=tool；Anthropic: 单条 role=user）。
    """
    from backend.llm_client import (
        _TOOL_RESULT_IMAGE_ANCHOR,
        _build_tool_image_user_message,
        _build_tool_result_stream_event,
        _extract_content_blocks_from_tool_result,
        _split_text_and_image_blocks,
    )
    from backend.tools.builtin.registry_core import (
        build_tool_call_meta_list,
        stream_dispatch_batch,
    )

    batch_meta_list = build_tool_call_meta_list(tool_registry, tool_calls)
    meta_by_id = {
        tc.get("id"): batch_meta_list[idx]
        for idx, tc in enumerate(tool_calls)
        if tc.get("id")
    }

    if stream:
        for idx, tc in enumerate(tool_calls):
            tid = tc.get("id")
            tc_event: Dict[str, Any] = {
                "type": "tool_call",
                "name": tc["name"],
                "input": tc["arguments"],
                "tool_use_id": tid,
                **batch_meta_list[idx],
            }
            if include_id_and_trace:
                tc_event["id"] = tid
                tc_event["trace_id"] = tid
            if tc.get("thought_signature"):
                tc_event["thought_signature"] = tc["thought_signature"]
            yield tc_event

    results_by_id: Dict[str, Dict[str, Any]] = {}
    streamed_result_ids: set[str] = set()
    async for batch_ev in stream_dispatch_batch(
        tool_registry,
        tool_calls,
        stream=stream,
        agent_id=agent_id,
        session_id=session_id,
        llm_client=llm_client,
    ):
        btype = batch_ev.get("type")
        if btype == "_batch_results":
            results_by_id = batch_ev.get("results_by_id") or {}
        elif btype == "tool_exec_started" and stream:
            yield batch_ev
        elif btype == "tool_exec_finished" and stream:
            tid = batch_ev.get("tool_use_id")
            entry = batch_ev.get("entry") or {}
            yield _build_tool_result_stream_event(
                batch_ev.get("name") or "",
                tid,
                entry,
                fallback_meta=meta_by_id.get(tid),
                include_trace_id=include_id_and_trace,
            )
            if tid:
                streamed_result_ids.add(tid)

    item_results: List[Dict[str, Any]] = []
    executed_tool_calls: List[Dict[str, Any]] = []
    executed_tool_results: List[str] = []
    deferred_image_blocks: List[Dict[str, Any]] = []
    deferred_image_tool_names: List[str] = []
    deferred_image_tool_use_ids: List[str] = []

    for idx, tc in enumerate(tool_calls):
        fn_name = tc["name"]
        fn_args = tc["arguments"]
        tc_id = tc.get("id")
        executed_tool_calls.append({"name": fn_name, "arguments": fn_args})

        try:
            res_entry = results_by_id.get(tc_id) or {}
            if "exception" in res_entry:
                raise res_entry["exception"]
            result = res_entry.get("result", "")

            content_blocks = _extract_content_blocks_from_tool_result(result)
            if content_blocks is not None:
                text_str, this_round_images = _split_text_and_image_blocks(content_blocks)
                if downgrade_images is not None:
                    text_str, this_round_images = downgrade_images(text_str, this_round_images)
                if this_round_images:
                    tool_result_content: Any = (
                        (text_str or "(image attached)") + _TOOL_RESULT_IMAGE_ANCHOR
                    )
                    deferred_image_blocks.extend(this_round_images)
                    deferred_image_tool_names.append(fn_name)
                    if tc_id:
                        deferred_image_tool_use_ids.append(tc_id)
                else:
                    tool_result_content = text_str or result
            else:
                tool_result_content = result

            if stream and (not tc_id or tc_id not in streamed_result_ids):
                yield _build_tool_result_stream_event(
                    fn_name,
                    tc_id,
                    res_entry,
                    fallback_meta=batch_meta_list[idx],
                    include_trace_id=include_id_and_trace,
                )

            item_results.append({"id": tc_id, "name": fn_name, "content": tool_result_content})
            executed_tool_results.append(str(result))
        except Exception as tool_exc:
            err_text = f"{error_prefix}: {type(tool_exc).__name__}: {tool_exc}"
            item_results.append({"id": tc_id, "name": fn_name, "content": err_text})
            executed_tool_results.append(err_text)
            if stream and (not tc_id or tc_id not in streamed_result_ids):
                yield _build_tool_result_stream_event(
                    fn_name,
                    tc_id,
                    {"exception": tool_exc, **(results_by_id.get(tc_id) or {})},
                    fallback_meta=batch_meta_list[idx],
                    include_trace_id=include_id_and_trace,
                )

    tool_image_user_msg: Optional[Dict[str, Any]] = None
    if deferred_image_blocks:
        tool_image_user_msg = _build_tool_image_user_message(
            deferred_image_blocks,
            deferred_image_tool_names,
        )
        if stream:
            yield {
                "type": "tool_image_attachment",
                "tool_use_ids": list(deferred_image_tool_use_ids),
                "tool_names": list(deferred_image_tool_names),
                "content_blocks": tool_image_user_msg["content"],
            }

    yield {
        "type": _BATCH_EXECUTED_EVENT,
        "item_results": item_results,
        "executed_tool_calls": executed_tool_calls,
        "executed_tool_results": executed_tool_results,
        "tool_image_user_msg": tool_image_user_msg,
    }


def resolve_agent_tool_scope(
    agent_id: Optional[str],
    allowed_tools_override: Optional[List[str]],
    *,
    log_tag: str,
) -> Tuple[Optional[List[str]], str]:
    """解析本轮生效的 `(allowed_tools, deferred_policy)`。"""
    if allowed_tools_override is not None:
        return list(allowed_tools_override), "auto"
    try:
        from backend.agent_config import get_agent_manager

        mgr = get_agent_manager()
        return mgr.get_allowed_tools(agent_id), mgr.get_deferred_tools_mode(agent_id)
    except Exception as exc:
        logger.warning("[%s] tool whitelist lookup failed, fallthrough: %s", log_tag, exc)
        return None, "auto"


def _supports_deferred(tool_registry: Any) -> bool:
    return callable(getattr(type(tool_registry), "get_tool_definitions_for_session", None))


def _load_round_tools(
    tool_registry: Any,
    *,
    tool_format: str,
    allowed_tools: Optional[List[str]],
    session_id: Optional[str],
    deferred_policy: str,
) -> List[Dict[str, Any]]:
    if _supports_deferred(tool_registry):
        return tool_registry.get_tool_definitions_for_session(
            format=tool_format,
            allowed_tools=allowed_tools,
            session_id=session_id,
            deferred_policy=deferred_policy,
        )
    if tool_format == "openai":
        return tool_registry.get_tool_definitions(format="openai", allowed_tools=allowed_tools)
    return tool_registry.get_tool_definitions(allowed_tools=allowed_tools)


async def run_tool_loop(
    *,
    log_tag: str,
    tool_format: str,
    model_name: str,
    messages: List[Dict[str, Any]],
    tool_registry: Any,
    guard: Any,
    build_notice_event: Callable[[Any], Dict[str, Any]],
    agent_id: Optional[str],
    session_id: Optional[str],
    stream: bool,
    run_one_round: Callable[[int, List[Dict[str, Any]]], AsyncIterator[Dict[str, Any]]],
    append_round_messages: Callable[[Dict[str, Any]], None],
    finalize: Callable[[Any], Awaitable[str]],
    system_text: str = "",
    chain_hook: Optional[Callable[[Dict[str, Any]], Awaitable[bool]]] = None,
    allowed_tools_override: Optional[List[str]] = None,
    on_valid_tool_round: Optional[Callable[[], None]] = None,
    after_round_continued: Optional[Callable[[Dict[str, Any]], None]] = None,
    handle_invalid_tool_calls: Optional[Callable[[Dict[str, Any]], AsyncIterator[Dict[str, Any]]]] = None,
    handle_no_tool_calls: Optional[Callable[[Dict[str, Any], List[Dict[str, Any]]], AsyncIterator[Dict[str, Any]]]] = None,
    handle_exception: Optional[Callable[[Exception, List[Dict[str, Any]]], AsyncIterator[Dict[str, Any]]]] = None,
) -> AsyncIterator[Dict[str, Any]]:
    """统一多轮工具循环执行器。"""
    allowed, deferred_policy = resolve_agent_tool_scope(
        agent_id, allowed_tools_override, log_tag=log_tag
    )
    has_deferred = _supports_deferred(tool_registry)
    tools = _load_round_tools(
        tool_registry,
        tool_format=tool_format,
        allowed_tools=allowed,
        session_id=session_id,
        deferred_policy=deferred_policy,
    )

    round_num = -1
    last_mc_raw_post_tokens: Optional[int] = None
    last_mc_threshold_tokens: int = 0
    token_calibration_scale: float = 1.0
    calibration_samples: int = 0
    cached_tools_ref: Any = None
    cached_tools_len: int = -1
    tools_tokens: int = 0
    while True:
        round_num += 1
        if guard.max_rounds is not None and round_num >= guard.max_rounds:
            break

        if has_deferred and round_num > 0 and session_id:
            tools = _load_round_tools(
                tool_registry,
                tool_format=tool_format,
                allowed_tools=allowed,
                session_id=session_id,
                deferred_policy=deferred_policy,
            )

        try:
            from backend.memory_manager import (
                MID_TURN_CALIBRATION_MAX,
                MID_TURN_CALIBRATION_MIN,
                MID_TURN_FLOOR_RUNWAY_RATIO,
                estimate_history_tokens,
                estimate_tokens,
                maybe_microcompact_mid_turn,
                resolve_active_context_length,
            )

            cur_tools_len = len(tools) if isinstance(tools, list) else 0
            if tools is not cached_tools_ref or cur_tools_len != cached_tools_len:
                try:
                    from backend.context_breakdown import estimate_tool_defs_tokens

                    tools_tokens, _ = estimate_tool_defs_tokens(tools)
                except Exception:
                    tools_tokens = 0
                cached_tools_ref = tools
                cached_tools_len = cur_tools_len

            trigger_override: Optional[int] = None
            if last_mc_raw_post_tokens is not None and last_mc_threshold_tokens > 0:
                calibrated_post = max(0, int(round(last_mc_raw_post_tokens * token_calibration_scale)))
                runway = max(8_000, int(last_mc_threshold_tokens * MID_TURN_FLOOR_RUNWAY_RATIO))
                trigger_override = max(last_mc_threshold_tokens, calibrated_post + runway)

            mc = maybe_microcompact_mid_turn(
                messages,
                system_text=system_text,
                context_length=resolve_active_context_length(model_name),
                trigger_override_tokens=trigger_override,
                tools_tokens=tools_tokens,
                token_calibration_scale=token_calibration_scale,
            )
            if mc is not None:
                logger.info(
                    "[%s] mid-turn microcompact applied (round=%s level=%s pre=%s post=%s saved=%s target=%s kept_rounds=%s cleared=%s scale=%.2f tools=%s)",
                    log_tag, round_num, mc.level, mc.pre_tokens, mc.post_tokens, mc.tokens_saved,
                    mc.target_tokens, mc.kept_rounds, mc.cleared_count, token_calibration_scale, tools_tokens,
                )
                messages[:] = mc.messages
                last_mc_raw_post_tokens = mc.raw_post_tokens or mc.post_tokens
                last_mc_threshold_tokens = mc.threshold_tokens

            pre_call_raw_non_tool_tokens = estimate_tokens(system_text) + estimate_history_tokens(messages)

            if session_id:
                from backend.context_breakdown import refresh_round_context_breakdown

                refresh_round_context_breakdown(
                    session_id=session_id,
                    messages=messages,
                    system_text=system_text,
                    tools=tools,
                    agent_id=agent_id,
                    model_name=model_name,
                    round_num=round_num,
                )

            round_done: Optional[Dict[str, Any]] = None
            async for event in run_one_round(round_num, tools):
                if event.get("type") == "_round_done":
                    round_done = event
                    continue
                yield event

            if round_done is None:
                return

            # 用上一轮上游返回的真实 prompt usage 局部校准 estimate_tokens（零单例状态，不改全局统计口径）
            tu = round_done.get("token_usage")
            if isinstance(tu, dict) and pre_call_raw_non_tool_tokens >= 2_000:
                try:
                    actual_prompt = (
                        max(0, int(tu.get("input_tokens") or 0))
                        + max(0, int(tu.get("cache_read") or 0))
                        + max(0, int(tu.get("cache_create") or 0))
                    )
                    actual_non_tool = actual_prompt - tools_tokens
                    if actual_non_tool >= 1_000:
                        raw_ratio = actual_non_tool / pre_call_raw_non_tool_tokens
                        clamped = max(MID_TURN_CALIBRATION_MIN, min(MID_TURN_CALIBRATION_MAX, raw_ratio))
                        if calibration_samples == 0:
                            token_calibration_scale = clamped
                        else:
                            token_calibration_scale = 0.6 * clamped + 0.4 * token_calibration_scale
                        calibration_samples += 1
                except Exception:
                    pass

            if chain_hook is not None:
                should_stop = False
                try:
                    should_stop = bool(await chain_hook(round_done))
                except Exception:
                    logger.error("[%s] chain_hook failed: %s", log_tag, traceback.format_exc())
                if should_stop:
                    if round_done.get("has_tool_calls"):
                        append_round_messages(round_done)
                        stop = guard.max_rounds_stop()
                        yield build_notice_event(stop)
                        yield {"type": "content", "text": await finalize(stop)}
                    return

            if round_done.get("has_tool_calls"):
                from backend.tools.builtin.ask_user_question_tool import pause_for_ask_user_answers

                ask_updates, ask_action = await pause_for_ask_user_answers(round_done)
                for upd in ask_updates:
                    if stream:
                        yield {
                            "type": "tool_result_update",
                            "name": "ask_user_question",
                            "tool_use_id": upd["tool_use_id"],
                            "result": upd["result"],
                        }
                if ask_action == "append_then_stop":
                    append_round_messages(round_done)
                    return

            if round_done.get("has_invalid_tool_calls") and handle_invalid_tool_calls is not None:
                action = "return"
                async for ev in handle_invalid_tool_calls(round_done):
                    if ev.get("type") == _LOOP_CTL_EVENT:
                        action = ev.get("action", "return")
                        continue
                    yield ev
                if action == "continue":
                    continue
                return

            if round_done.get("has_tool_calls"):
                append_round_messages(round_done)
                if on_valid_tool_round is not None:
                    on_valid_tool_round()
                try:
                    from backend.collab_runtime.tools import should_yield_collab_turn
                    if should_yield_collab_turn():
                        return
                except Exception:
                    pass
                stop = guard.observe_round(
                    round_done["executed_tool_calls"],
                    round_done["executed_tool_results"],
                )
                if stop:
                    yield build_notice_event(stop)
                    yield {"type": "content", "text": await finalize(stop)}
                    return
                if after_round_continued is not None:
                    after_round_continued(round_done)
                continue

            if handle_no_tool_calls is None:
                return
            action = "return"
            async for ev in handle_no_tool_calls(round_done, tools):
                if ev.get("type") == _LOOP_CTL_EVENT:
                    action = ev.get("action", "return")
                    continue
                yield ev
            if action == "continue":
                continue
            return

        except Exception as exc:
            if handle_exception is None:
                raise
            action = "return"
            async for ev in handle_exception(exc, tools):
                if ev.get("type") == _LOOP_CTL_EVENT:
                    action = ev.get("action", "return")
                    continue
                yield ev
            if action == "continue":
                continue
            return

    stop = guard.max_rounds_stop()
    yield build_notice_event(stop)
    yield {"type": "content", "text": await finalize(stop)}
