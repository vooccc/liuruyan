"""Google Antigravity / Pro 算力账号 ApiClient 适配器。

将 Google Antigravity 原生 CloudCode 流式通道桥接至柳如烟 v2 ApiClient Protocol，
从而原生复用 _chat_with_tools 完整工具循环（工具调用、多轮对话、参数自愈、并发调度等）。
"""
from __future__ import annotations

import logging
from typing import Any, AsyncIterator, Dict, List, Optional

from liuruyan.llm.api_client import CoreRequest, RequestContext
from liuruyan.llm.events import (
    ParsedEvent,
    ContentDelta,
    ReasoningDelta,
    ToolCallStarted,
    ToolCallComplete,
    RoundEnd,
    Usage,
)
from backend.anthropic_client import LLMError, LLMErrorCode
from .services.base import format_transport_error, is_transient_transport_error

logger = logging.getLogger(__name__)


class AntigravityApiClient:
    """满足 ApiClient Protocol 的 Google Antigravity 适配器。"""

    name = "google_antigravity"

    def __init__(self, model: str, provider_id: str = "google-antigravity"):
        self.model = model
        self.provider_id = provider_id

    async def send_stream(
        self,
        req: CoreRequest,
        ctx: RequestContext,
    ) -> AsyncIterator[ParsedEvent]:
        from .models_provider import stream_pro_chat

        target_model = req.model or self.model
        had_tool_call = False
        extra_kwargs: Dict[str, Any] = {}
        if self.provider_id in ("raccoon", "workbuddy", "workbuddy-ai", "devin", "trae-cn", "trae-global", "qoder", "qoder-cn", "qoder-team", "codex"):
            sid = getattr(ctx, "session_id", None)
            if sid:
                extra_kwargs["session_id"] = sid
            extras = getattr(req, "extras", None)
            if isinstance(extras, dict) and extras.get("reasoning_effort") is not None:
                extra_kwargs["reasoning_effort"] = extras["reasoning_effort"]
        if self.provider_id in ("devin", "trae-cn", "trae-global", "qoder", "qoder-cn", "qoder-team", "codex"):
            extras = getattr(req, "extras", None)
            extras_dict = extras if isinstance(extras, dict) else {}
            for attr in ("temperature", "top_p", "max_tokens", "tool_choice", "stop", "context_window"):
                val = getattr(req, attr, None)
                if val is None:
                    val = extras_dict.get(attr)
                if val is not None:
                    extra_kwargs[attr] = val

        effective_messages = req.messages
        if self.provider_id in ("devin", "trae-cn", "trae-global", "qoder", "qoder-cn", "qoder-team", "codex") and getattr(req, "system", None):
            sys_val = req.system
            if isinstance(sys_val, str) and sys_val.strip():
                effective_messages = [{"role": "system", "content": sys_val}, *list(req.messages)]

        try:
            async for chunk in stream_pro_chat(
                self.provider_id,
                target_model,
                effective_messages,
                tools=req.tools,
                **extra_kwargs,
            ):
                ctype = chunk.get("type")
                if ctype == "delta":
                    text = chunk.get("content", "")
                    if text:
                        yield ContentDelta(text=text)
                elif ctype == "thinking":
                    text = chunk.get("content", "")
                    if text:
                        raw_dur = chunk.get("duration_ms")
                        dur_ms = raw_dur if isinstance(raw_dur, int) and not isinstance(raw_dur, bool) and raw_dur >= 0 else None
                        yield ReasoningDelta(text=text, duration_ms=dur_ms)
                elif ctype == "tool_call":
                    had_tool_call = True
                    tc_id = chunk.get("id") or "call_unknown"
                    tc_name = chunk.get("name") or ""
                    tc_args = chunk.get("arguments") or "{}"
                    thought_sig = chunk.get("thought_signature")
                    yield ToolCallStarted(id=tc_id, name=tc_name)
                    yield ToolCallComplete(
                        id=tc_id,
                        name=tc_name,
                        arguments_raw=tc_args,
                        thought_signature=thought_sig,
                    )
                elif ctype == "usage":
                    u = chunk.get("usage", {})
                    yield Usage(payload=u)
                elif ctype == "error":
                    err_msg = chunk.get("error", "Google Antigravity error")
                    err_code = str(chunk.get("error_code") or "")
                    status_code = chunk.get("status_code")
                    logger.error("[AntigravityApiClient] 上游错误: %s", err_msg)
                    lower_err = str(err_msg).lower()
                    if (
                        status_code == 429
                        or err_code in ("TRAE_RATE_LIMIT_4011", "TRAE_REFUSED_4011", "TRAE_QUEUE_TIMEOUT", "QODER_QUOTA", "QODER_PAID_CONFIRM", "QODER_QUEUED", "CODEX_QUOTA_EXCEEDED")
                        or "429" in str(err_msg)
                        or "4011" in str(err_msg)
                        or "配额" in str(err_msg)
                        or "排队" in str(err_msg)
                        or "quota" in lower_err
                    ):
                        raise LLMError(err_msg, LLMErrorCode.RATE_LIMIT, retryable=False)
                    if status_code in (401, 403) or err_code in ("AT_EXPIRED", "TRAE_PLAN_RESTRICTED", "QODER_MODEL_DISABLED", "CODEX_PLAN_RESTRICTED"):
                        raise LLMError(err_msg, LLMErrorCode.AUTHENTICATION, retryable=False)
                    is_transport_error = (
                        bool(chunk.get("transient"))
                        or err_code in (
                            "TRANSPORT_ERROR",
                            "TRANSPORT_TIMEOUT",
                            "STREAM_TRUNCATED",
                            "TRAE_READ_TIMEOUT",
                            "QODER_TIMEOUT",
                        )
                        or any(
                            k in lower_err
                            for k in (
                                "bad record mac",
                                "decryption_failed",
                                "ssl:",
                                "readtimeout",
                                "writetimeout",
                                "connecttimeout",
                                "readerror",
                                "writeerror",
                                "connecterror",
                                "remoteprotocolerror",
                                "connection reset",
                                "broken pipe",
                                "forcibly closed",
                                "中途断流",
                                "意外掐断",
                                "网络传输异常",
                                "网络通信异常",
                                "响应超时",
                                "timeout",
                            )
                        )
                    )
                    if is_transport_error:
                        raise LLMError(
                            err_msg,
                            LLMErrorCode.NETWORK_ERROR,
                            retryable=not bool(chunk.get("no_retry")),
                        )
                    is_retryable_upstream = (not chunk.get("no_retry")) and any(
                        k in lower_err for k in ("空响应", "capacity", "503", "502", "504", "500")
                    )
                    raise LLMError(err_msg, LLMErrorCode.UPSTREAM_ERROR, retryable=is_retryable_upstream)

        except LLMError:
            raise
        except Exception as e:
            err_desc = format_transport_error(e)
            logger.error("[AntigravityApiClient] send_stream 异常: %s", err_desc, exc_info=True)
            if is_transient_transport_error(e):
                raise LLMError(
                    f"Pro 算力网络传输异常: {err_desc}",
                    LLMErrorCode.NETWORK_ERROR,
                    retryable=True,
                ) from e
            raise LLMError(f"Google Antigravity 调用异常: {err_desc}", LLMErrorCode.UNKNOWN) from e

        yield RoundEnd(finish_reason="tool_calls" if had_tool_call else "stop")

    async def send_completion(
        self,
        req: CoreRequest,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        """非流式调用，累积 send_stream 输出拼成 OpenAI std message-like dict
        （fallback / 健康检查路径用）。
        """
        content_parts: List[str] = []
        reasoning_parts: List[str] = []
        tool_calls: List[Dict[str, Any]] = []
        finish_reason: Optional[str] = None
        usage: Any = None

        async for ev in self.send_stream(req, ctx):
            ev_type = ev.type
            if ev_type == "content_delta":
                content_parts.append(ev.text)
            elif ev_type == "reasoning_delta":
                reasoning_parts.append(ev.text)
            elif ev_type == "tool_call_complete":
                tc_item = {
                    "id": ev.id,
                    "type": "function",
                    "function": {
                        "name": ev.name,
                        "arguments": ev.arguments_raw,
                    },
                }
                if getattr(ev, "thought_signature", None):
                    tc_item["thought_signature"] = ev.thought_signature
                tool_calls.append(tc_item)
            elif ev_type == "round_end":
                finish_reason = ev.finish_reason
            elif ev_type == "usage":
                usage = ev.payload

        result: Dict[str, Any] = {
            "content": "".join(content_parts) if content_parts else None,
            "tool_calls": tool_calls if tool_calls else None,
            "finish_reason": finish_reason,
            "usage": usage,
            "model": req.model or self.model,
        }
        if reasoning_parts:
            result["reasoning_content"] = "".join(reasoning_parts)
        return result
