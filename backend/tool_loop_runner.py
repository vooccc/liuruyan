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


def loop_control(action: str) -> Dict[str, str]:
    return {"type": _LOOP_CTL_EVENT, "action": action}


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
                maybe_microcompact_mid_turn,
                resolve_active_context_length,
            )

            mc = maybe_microcompact_mid_turn(
                messages,
                system_text=system_text,
                context_length=resolve_active_context_length(model_name),
            )
            if mc is not None:
                logger.info(
                    "[%s] mid-turn microcompact applied (round=%s level=%s pre=%s post=%s saved=%s)",
                    log_tag, round_num, mc.level, mc.pre_tokens, mc.post_tokens, mc.tokens_saved,
                )
                messages[:] = mc.messages

            round_done: Optional[Dict[str, Any]] = None
            async for event in run_one_round(round_num, tools):
                if event.get("type") == "_round_done":
                    round_done = event
                    continue
                yield event

            if round_done is None:
                return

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
