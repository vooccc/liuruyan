"""
Anthropic provider client.
Supports streaming output, tool use, and heartbeat detection.
"""
import asyncio
import importlib.util
import os
import json
import logging
import time
from typing import AsyncIterator, Awaitable, Callable, List, Dict, Any, Optional
from dataclasses import dataclass
from enum import StrEnum

logger = logging.getLogger(__name__)

# 延迟导入 anthropic SDK（顶层 import 耗时 ~900ms，拖慢后端冷启与 /health 就绪）。
# 保留模块级 AsyncAnthropic 符号占位以 100% 兼容 unittest.mock.patch("backend.anthropic_client.AsyncAnthropic")。
HAS_ANTHROPIC: bool = importlib.util.find_spec("anthropic") is not None
AsyncAnthropic: Any = None


def _resolve_async_anthropic() -> Any:
    global AsyncAnthropic, HAS_ANTHROPIC
    if AsyncAnthropic is not None:
        return AsyncAnthropic
    try:
        from anthropic import AsyncAnthropic as _RealAsyncAnthropic
        AsyncAnthropic = _RealAsyncAnthropic
        HAS_ANTHROPIC = True
        return AsyncAnthropic
    except ImportError:
        HAS_ANTHROPIC = False
        return None

from .tools import get_tool_registry
from .tool_id_contract import ensure_tool_id
from .tool_loop_guard import (
    ToolLoopGuard,
    ToolLoopStop,
    build_tool_loop_notice_event,
    build_tool_loop_user_message,
)


class LLMErrorCode(StrEnum):
    RATE_LIMIT = "rate_limit"
    OVERLOADED = "overloaded"
    CONTEXT_TOO_LONG = "context_too_long"
    AUTHENTICATION = "authentication"
    NETWORK_ERROR = "network_error"
    RESPONSE_FORMAT = "response_format_error"
    UPSTREAM_ERROR = "upstream_error"
    UNKNOWN = "unknown"


@dataclass
class LLMError(Exception):
    """LLM 错误分类"""
    message: str
    code: LLMErrorCode
    retryable: bool = False
    retry_after_ms: int | None = None

    def __post_init__(self):
        super().__init__(self.message)

    def __str__(self) -> str:
        return self.message


def _is_anthropic_connect_error(exc: BaseException) -> bool:
    """识别底层网络/代理连接错误（区别于 5xx/429 这类 API 层错误）。

    覆盖：anthropic.APIConnectionError、httpx.ConnectError/ReadError/RemoteProtocolError、
    httpcore.ConnectError、socket OSError。这些都属于 "请求还没真正到 API" 或 "连接半路断了" 的
    场景，对幂等的 LLM 请求重试是安全的。
    """
    try:
        from anthropic import APIConnectionError as _AnthAPIConnectErr  # type: ignore
    except Exception:
        _AnthAPIConnectErr = ()  # type: ignore
    try:
        import httpx as _httpx  # type: ignore
        _httpx_errs = (
            _httpx.ConnectError,
            _httpx.ReadError,
            _httpx.WriteError,
            _httpx.RemoteProtocolError,
            _httpx.ConnectTimeout,
            _httpx.ReadTimeout,
            _httpx.ProxyError,
        )
    except Exception:
        _httpx_errs = ()  # type: ignore
    try:
        import httpcore as _httpcore  # type: ignore
        _httpcore_errs = (_httpcore.ConnectError, _httpcore.ReadError, _httpcore.WriteError)
    except Exception:
        _httpcore_errs = ()  # type: ignore

    if isinstance(exc, _AnthAPIConnectErr):  # type: ignore[arg-type]
        return True
    if _httpx_errs and isinstance(exc, _httpx_errs):
        return True
    if _httpcore_errs and isinstance(exc, _httpcore_errs):
        return True
    # 兜底：消息层面识别（SDK 把 "Connection error." 包成普通 Exception 的情况）
    msg = str(exc).lower()
    if "connection error" in msg or "connect error" in msg or "tls handshake" in msg:
        return True
    return False


def classify_anthropic_error(status_code: int, message: str) -> LLMError:
    """Classify Anthropic API errors."""
    lowered = (message or "").lower()
    if status_code == 429:
        return LLMError(message, LLMErrorCode.RATE_LIMIT, retryable=True, retry_after_ms=5000)
    if status_code in (529, 503):
        return LLMError(message, LLMErrorCode.OVERLOADED, retryable=True, retry_after_ms=5000)
    if status_code == 401:
        return LLMError(message, LLMErrorCode.AUTHENTICATION, retryable=False)
    if status_code == 403:
        if "subscription_not_found" in lowered or "no active subscription" in lowered:
            return LLMError("Anthropic 账户没有可用订阅，当前模型无法调用。请切换到 OpenAI 兼容 provider，或检查 Anthropic 账号订阅状态。", LLMErrorCode.AUTHENTICATION, retryable=False)
        return LLMError(message, LLMErrorCode.AUTHENTICATION, retryable=False)
    if status_code == 400 and "context" in lowered:
        return LLMError(message, LLMErrorCode.CONTEXT_TOO_LONG, retryable=False)
    return LLMError(message, LLMErrorCode.UNKNOWN, retryable=False)


def _split_system_and_chat_messages(
    messages: List[Dict[str, Any]],
) -> tuple[str, List[Dict[str, Any]]]:
    """从 messages 中剥离 system 消息，返回 (system_prompt, chat_messages)。

    Phase B/C 改造：兼容两种 content 形态。
    - str content：按原逻辑用 \\n\\n 拼接
    - list[ContentBlock] content（v2 路径）：合并所有 type=text 的 block

    非 system 消息直接透传（不解构 content），这样 SDK 拿到的就是原始结构：
    - v2=0：content 永远是 str（旧行为完全等价）
    - v2=1：content 可能是 list，Anthropic SDK 原生支持
    """
    system_parts: List[str] = []
    chat_messages: List[Dict[str, Any]] = []
    for m in messages:
        role = m.get("role", "user")
        content = m.get("content", "")
        if role == "system":
            if isinstance(content, str):
                if content:
                    system_parts.append(content)
            elif isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "text":
                        txt = block.get("text", "")
                        if txt:
                            system_parts.append(txt)
            else:
                system_parts.append(str(content))
        else:
            chat_messages.append(m)

    system_prompt = "\n\n".join(system_parts) + ("\n\n" if system_parts else "")
    return system_prompt, chat_messages


def _normalize_tool_input(raw_input: Any, tool_name: str) -> Dict[str, Any]:
    """Convert tool input into a JSON object or raise a clear format error."""
    if raw_input is None or raw_input == "":
        return {}
    if isinstance(raw_input, dict):
        return raw_input
    if isinstance(raw_input, str):
        try:
            parsed = json.loads(raw_input)
        except json.JSONDecodeError as exc:
            preview = raw_input[:200].replace("\n", "\\n")
            raise LLMError(
                f"Tool input JSON parse failed for '{tool_name}': {exc}. Raw: {preview}",
                LLMErrorCode.RESPONSE_FORMAT,
                retryable=False,
            ) from exc
        if isinstance(parsed, dict):
            return parsed
        raise LLMError(
            f"Tool input for '{tool_name}' must be a JSON object, got {type(parsed).__name__}",
            LLMErrorCode.RESPONSE_FORMAT,
            retryable=False,
        )
    raise LLMError(
        f"Tool input for '{tool_name}' must be an object or JSON string, got {type(raw_input).__name__}",
        LLMErrorCode.RESPONSE_FORMAT,
        retryable=False,
    )


# Anthropic model presets.
ANTHROPIC_MODELS = [
    {"id": "claude-sonnet-4-6", "name": "Sonnet (1M context)", "icon": "🟠"},
    {"id": "claude-opus-4-6", "name": "Opus (1M context)", "icon": "🟣"},
    {"id": "claude-haiku-4-5", "name": "Haiku", "icon": "⚡"},
]


# Anthropic budgeted thinking budgets keyed by standardized reasoning effort.
_ANTHROPIC_EFFORT_BUDGETS = {
    "minimal": 1024,
    "low": 2048,
    "medium": 6000,
    "high": 12000,
    "xhigh": 24576,
    "max": 32000,
}


def _inject_anthropic_effort(req_extras: Dict[str, Any], model: str, effort: Optional[str]) -> None:
    """Translate user-selected reasoning effort into safe Anthropic thinking kwargs."""
    if not effort or "thinking" in req_extras or "temperature" in req_extras:
        return
    if effort == "none":
        req_extras["temperature"] = 0.0
        return
    model_id = (model or "").lower()
    if "claude" not in model_id:
        return
    # Opus 4.6 / 4.7 use adaptive thinking in AnthropicThinkingPlugin; avoid legacy budget_tokens errors.
    if "opus" in model_id and any(v in model_id for v in ("4-6", "4.6", "4-7", "4.7")):
        return
    budget = _ANTHROPIC_EFFORT_BUDGETS.get(effort)
    if budget:
        req_extras["thinking"] = {"type": "enabled", "budget_tokens": budget}


class AnthropicClient:
    """Anthropic native API client."""

    _auth_mode_cache: Dict[str, str] = {}

    def __init__(self, api_key: str = None, model: str = None, base_url: str = None, auth_mode: str = None, default_headers: Dict[str, str] = None):
        if not HAS_ANTHROPIC:
            raise ImportError("请安装 anthropic 包: pip install anthropic")

        self.api_key = api_key or os.getenv("ANTHROPIC_API_KEY") or os.getenv("ANTHROPIC_AUTH_TOKEN")
        self.model = model or os.getenv("ANTHROPIC_MODEL", "claude-sonnet-4-20250514")
        # 对齐 Cherry：尾部版本号 /v1 /v2beta /v3alpha 等自动剥；# 后缀是 escape hatch。
        # 完整规则见 backend.utils.api_host。SDK 会在 base_url 后自动追加 /v1/messages。
        from backend.utils.api_host import normalize_anthropic_base_url
        self.base_url = normalize_anthropic_base_url(base_url)  # 可选，用于代理
        # default_headers：getrouter 等反代网关靠 User-Agent / HTTP-Referer / X-Title
        # 鉴别合法客户端，缺则返 "Your request was blocked" / 401。
        # 走 merge_default_llm_headers 注入项目级默认头（标准兼容 User-Agent）+ caller override。
        # 注：anthropic-beta 不在这里注入，留给 _build_client() 按当前 self.model
        # 即时计算——支持 set_model 切换模型时重新嗅探 beta flag。
        from backend.utils.llm_headers import merge_default_llm_headers
        self.default_headers = dict(default_headers) if default_headers is not None else None
        self.timeout = int(os.getenv("ANTHROPIC_API_TIMEOUT_MS", "600000")) / 1000  # 默认 10 分钟，转为秒
        self.stream_idle_timeout = int(
            os.getenv("ANTHROPIC_STREAM_IDLE_TIMEOUT_MS")
            or os.getenv("LLM_STREAM_IDLE_TIMEOUT_MS")
            or "180000"
        ) / 1000
        cached_auth_mode = self._auth_mode_cache.get(self.base_url or "")
        self.auth_mode = (auth_mode or cached_auth_mode or os.getenv("ANTHROPIC_AUTH_MODE") or "api_key").lower()
        if self.auth_mode not in ("api_key", "auth_token"):
            self.auth_mode = "api_key"

        if not self.api_key:
            raise ValueError("请设置 ANTHROPIC_API_KEY 环境变量或传入 api_key 参数")

        self.client = self._build_client()
        self.tool_registry = get_tool_registry()

    def _build_client(self):
        client_kwargs: Dict[str, Any] = {"timeout": self.timeout}
        if self.auth_mode == "auth_token":
            client_kwargs["auth_token"] = self.api_key
        else:
            client_kwargs["api_key"] = self.api_key
        if self.base_url:
            # 注意：Anthropic SDK 会在 base_url 后自动追加 /v1/messages
            # 所以如果用户提供了 /anthropic，SDK 会请求 /anthropic/v1/messages
            client_kwargs["base_url"] = self.base_url
        # 拼最终 headers：base default_headers + 按 self.model 嗅探的 anthropic-beta。
        # 每次 _build_client() 都重算，保证 set_model 切换模型后 beta 也跟着切。
        # caller 在 self.default_headers 显式设了 anthropic-beta 时 merge 函数会尊重不覆盖。
        from backend.utils.anthropic_beta import merge_anthropic_beta_into_headers
        from backend.utils.llm_headers import merge_default_llm_headers
        headers = merge_default_llm_headers(self.default_headers, transport="anthropic_messages")
        merge_anthropic_beta_into_headers(headers, self.model)
        if headers:
            client_kwargs["default_headers"] = headers
        sdk_cls = _resolve_async_anthropic()
        if sdk_cls is None:
            raise ImportError("请安装 anthropic 包: pip install anthropic")
        return sdk_cls(**client_kwargs)

    def _switch_auth_mode(self, auth_mode: str):
        self.auth_mode = auth_mode
        if self.base_url:
            self._auth_mode_cache[self.base_url] = auth_mode
        self.client = self._build_client()

    def _should_retry_with_auth_token(self, exc: Exception) -> bool:
        if self.auth_mode == "auth_token" or not self.base_url or not self.api_key:
            return False
        if getattr(exc, "status_code", None) != 401:
            return False
        error_text = str(exc).lower()
        return "apikey not found" in error_text or "hmac signature cannot be verified" in error_text

    def _get_api_client(self):
        """拿 ApiClient（api_key 与 auth_token 统一走 registry LRU，复用底层 httpx 连接池）。

        ProviderRegistry cache key 已纳入 auth_token hash，api_key 与 auth_token 模式
        严格隔离不会互相串台，同时彻底修复旧版 auth_token 模式每轮直构新连接导致的
        TCP/TLS 重握手开销与 socket 泄漏。

        Returns:
            ApiClient 实例（满足 ApiClient Protocol）
        Raises:
            LLMError: registry provider lookup 失败（fail-fast）
        """
        from liuruyan.llm import (
            ProviderNotFoundError,
            get_default_registry,
        )
        default_headers = getattr(self, "default_headers", None)
        try:
            if self.auth_mode == "auth_token":
                return get_default_registry().get_client(
                    "anthropic",
                    self.model,
                    api_key="",
                    auth_token=self.api_key,
                    base_url_override=self.base_url,
                    timeout=self.timeout,
                    default_headers=default_headers,
                )
            return get_default_registry().get_client(
                "anthropic",
                self.model,
                api_key=self.api_key,
                base_url_override=self.base_url,
                default_headers=default_headers,
            )
        except ProviderNotFoundError as exc:
            raise LLMError(
                f"Unknown provider 'anthropic': {exc}",
                LLMErrorCode.RESPONSE_FORMAT,
                retryable=False,
            ) from exc

    def set_model(self, model: str, base_url: str = None, api_key: str = None, auth_mode: str = None, default_headers: Dict[str, str] = None):
        """切换模型。"""
        self.model = model
        if api_key is not None:
            self.api_key = api_key
        if base_url is not None:
            from backend.utils.api_host import normalize_anthropic_base_url
            self.base_url = normalize_anthropic_base_url(base_url)
        # default_headers 语义同 set_model 其他参数：None = 保留旧值；
        # {} / 非空 dict = 显式赋值。这里汽车在 "探测周期" 传 None 不会清除。
        if default_headers is not None:
            from backend.utils.llm_headers import merge_default_llm_headers
            self.default_headers = dict(default_headers) if default_headers else None
        cached_auth_mode = self._auth_mode_cache.get(self.base_url or "")
        self.auth_mode = (auth_mode or cached_auth_mode or os.getenv("ANTHROPIC_AUTH_MODE") or "api_key").lower()
        if self.auth_mode not in ("api_key", "auth_token"):
            self.auth_mode = "api_key"
        self.client = self._build_client()

    async def chat(
        self,
        messages: List[Dict[str, str]],
        stream: bool = True,
        use_tools: bool = True,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        prompt_cache_info: Dict = None,
        chain_hook: Optional[Callable[[Dict[str, Any]], Awaitable[bool]]] = None,
        allowed_tools_override: Optional[List[str]] = None,
    ) -> AsyncIterator[Dict]:
        """发送聊天请求

        Args:
            prompt_cache_info: Prompt caching 配置信息，包含:
                - enable_caching: 是否启用缓存
                - static: 静态部分（可缓存）
                - dynamic: 动态部分（不缓存）
            chain_hook: 可选，v2 chain runner 反向注入的 after_model 钩子；
                每轮 LLM 完成后被调，返 True 时立即终止工具循环。详见
                _chat_with_tools 的 chain_hook 参数说明。
        """
        # 2026-05-12 P3 方案：标记本次 LLM 调用走 Anthropic 原生路径，PDF document
        # block 可以 base64 直传给 Claude（file_tools._read_pdf 读这个 var 决定形态）。
        # ContextVar.set 在当前 asyncio task context 内生效，不污染并发的 OpenAI 路径。
        from backend.llm_client import _provider_supports_pdf_native_var
        _provider_supports_pdf_native_var.set(True)

        if use_tools:
            async for event in self._chat_with_tools(
                messages, stream,
                agent_id=agent_id, session_id=session_id,
                prompt_cache_info=prompt_cache_info,
                chain_hook=chain_hook,
                allowed_tools_override=allowed_tools_override,
            ):
                yield event
        else:
            if stream:
                async for event in self._chat_stream(
                    messages,
                    prompt_cache_info=prompt_cache_info,
                    agent_id=agent_id,
                    session_id=session_id,
                ):
                    yield event
            else:
                result = await self._chat_complete(
                    messages,
                    prompt_cache_info=prompt_cache_info,
                    agent_id=agent_id,
                    session_id=session_id,
                )
                yield {"type": "content", "text": result}

    async def _chat_stream(
        self,
        messages: List[Dict[str, str]],
        prompt_cache_info: Dict = None,
        allow_auth_retry: bool = True,
        *,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> AsyncIterator[Dict]:
        """流式输出（无工具，但同样统一采集真实 token 用量）。

        v2 A:迁移：内部从直调 self.client.messages.stream 切到 ApiClient.send_stream。
        thinking_kwargs / system cache_control 由 plugin 在 ApiClient.send_stream
        时自动注入（AnthropicThinkingPlugin / AnthropicCachePlugin），caller
        只透传 prompt_cache_info。
        """
        # 分离 system 消息（兼容 str / list content，详见 _split_system_and_chat_messages）
        system_prompt, chat_messages = _split_system_and_chat_messages(messages)

        api_client = self._get_api_client()
        from liuruyan.llm import CoreRequest, RequestContext, use_stream_usage_slot
        from .llm_stream_utils import (
            UsageSettler,
            get_effective_max_output_tokens,
            get_effective_stream_idle_timeout,
            iter_stream_with_idle_timeout,
        )

        req_extras: Dict[str, Any] = {}
        if prompt_cache_info:
            req_extras["prompt_cache_info"] = prompt_cache_info

        # 2026-05-25：辅助任务（思考块翻译等）关 reasoning。
        # 显式塞 temperature=0 → 触发 AnthropicThinkingPlugin 的 "caller 已塞
        # temperature 时尊重不覆盖"逃生舱（@anthropic_thinking.py:67），跳过
        # 自动注入 thinking={enabled, ...}。temperature=0 + non-thinking 是
        # Anthropic SDK 唯一支持的"不开 thinking"的合法组合（thinking 字段
        # 不接受 {"type": "disabled"}）。
        from backend.llm_client import _disable_thinking_var, _active_reasoning_effort_var
        if _disable_thinking_var.get():
            req_extras["temperature"] = 0.0
        else:
            _inject_anthropic_effort(req_extras, self.model, _active_reasoning_effort_var.get())

        core_req = CoreRequest(
            messages=chat_messages,
            system=system_prompt,
            tools=None,
            model=self.model,
            max_tokens=get_effective_max_output_tokens("anthropic"),
            extras=req_extras,
        )
        core_ctx = RequestContext(
            agent_id=agent_id,
            session_id=session_id,
            cancel_event=None,
        )

        # chunk-level idle timeout —— 必须用 wait_for 包 __anext__，不能在
        # async for 循环体内打 last_heartbeat 时间差判断（那种写法在上游静默
        # 挂死时无法触发，详见 backend/llm_stream_utils.py 文件头注释）。
        # P3-stream-timeout-cfg
        timeout = get_effective_stream_idle_timeout("anthropic")
        final_message = None
        stream_usage = None
        usage_settler = UsageSettler()

        with use_stream_usage_slot() as usage_slot:
            try:
                async for ev in iter_stream_with_idle_timeout(
                    api_client.send_stream(core_req, core_ctx),
                    timeout,
                    label="anthropic",
                ):
                    if ev.type == "content_delta":
                        yield {"type": "content", "text": ev.text}
                    elif ev.type == "reasoning_delta":
                        yield {"type": "thinking", "text": ev.text}
                    elif ev.type == "final_assistant_content":
                        final_message = ev.final_message
                    elif ev.type == "usage":
                        if self._has_positive_usage(ev.payload):
                            stream_usage = ev.payload

                if stream_usage is None and self._has_positive_usage(usage_slot.get("usage")):
                    stream_usage = usage_slot.get("usage")

                # 流结束统一入账一次（单次受 shield 保护结算任务，等待锁/IO 期间取消仍完整落账且绝不双算）
                if final_message is not None or stream_usage is not None:
                    await usage_settler.settle(
                        lambda: self._record_session_token_usage(
                            session_id,
                            final_message,
                            usage_override=stream_usage,
                            agent_id=agent_id,
                            update_context_breakdown=False,
                        )
                    )

            except GeneratorExit:
                raise
            except BaseException as e:
                effective_usage = stream_usage
                if effective_usage is None and self._has_positive_usage(usage_slot.get("usage")):
                    effective_usage = usage_slot.get("usage")
                has_usage = final_message is not None or effective_usage is not None
                await usage_settler.settle_on_abort(
                    (
                        lambda: self._record_session_token_usage(
                            session_id,
                            final_message,
                            usage_override=effective_usage,
                            agent_id=agent_id,
                            update_context_breakdown=False,
                            interrupted=True,
                        )
                    )
                    if has_usage
                    else None
                )
                if not isinstance(e, Exception):
                    raise
                if allow_auth_retry and self._should_retry_with_auth_token(e):
                    self._switch_auth_mode("auth_token")
                    async for event in self._chat_stream(
                        messages,
                        prompt_cache_info=prompt_cache_info,
                        allow_auth_retry=False,
                        agent_id=agent_id,
                        session_id=session_id,
                    ):
                        yield event
                    return
                if isinstance(e, LLMError):
                    raise
                if isinstance(e, json.JSONDecodeError):
                    raise LLMError(
                        f"Anthropic response JSON parse failed: {e}",
                        LLMErrorCode.RESPONSE_FORMAT,
                        retryable=False,
                    ) from e
                # 分类错误
                if hasattr(e, "status_code"):
                    raise classify_anthropic_error(e.status_code, str(e))
                raise LLMError(str(e), LLMErrorCode.NETWORK_ERROR, retryable=True)

    async def _chat_complete(
        self,
        messages: List[Dict[str, str]],
        prompt_cache_info: Dict = None,
        allow_auth_retry: bool = True,
        *,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> str:
        """非流式输出（累积 _chat_stream 的所有 content delta 拼成完整 str）。

        v2 A 迁移：原版用 messages.create(stream=False) 拿单一 Message，
        现版用 _chat_stream 累积。两条路径共用 ApiClient + plugin 链 → 等价
        且少一个 SDK 调用形态。auth retry 与 token 记账均由 _chat_stream 内部
        统一完成（一次请求只入账一次）。
        """
        parts: List[str] = []
        async for event in self._chat_stream(
            messages,
            prompt_cache_info=prompt_cache_info,
            allow_auth_retry=allow_auth_retry,
            agent_id=agent_id,
            session_id=session_id,
        ):
            if event.get("type") == "content":
                parts.append(event.get("text", ""))
        return "".join(parts)

    async def _finalize_after_tool_loop(
        self,
        system_prompt: str,
        chat_messages: List[Dict[str, Any]],
        stop: ToolLoopStop,
        *,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
    ) -> str:
        final_messages: List[Dict[str, Any]] = []
        if system_prompt.strip():
            final_messages.append({"role": "system", "content": system_prompt.strip()})
        final_messages.extend(chat_messages)
        final_messages.append({
            "role": "user",
            "content": build_tool_loop_user_message(stop),
        })
        return await self._chat_complete(
            final_messages,
            agent_id=agent_id,
            session_id=session_id,
        )

    @staticmethod
    def _usage_field(usage_obj: Any, key: str, default: Any = 0) -> Any:
        if isinstance(usage_obj, dict):
            return usage_obj.get(key, default)
        return getattr(usage_obj, key, default)

    @classmethod
    def _has_positive_usage(cls, usage_obj: Any) -> bool:
        if not usage_obj:
            return False
        for key in (
            "input_tokens",
            "output_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
        ):
            try:
                if int(cls._usage_field(usage_obj, key, 0) or 0) > 0:
                    return True
            except (TypeError, ValueError):
                continue
        return False

    async def _record_session_token_usage(
        self,
        session_id: Optional[str],
        final_message,
        *,
        usage_override: Any = None,
        agent_id: Optional[str] = None,
        update_context_breakdown: bool = True,
        interrupted: bool = False,
    ) -> None:
        """从 Anthropic final_message.usage（或流末 usage 事件）提取真实 token 数 → 统一记账入口。

        - 解耦对正式 session_id 的强依赖：无 session_id 或虚拟会话同样计入全局实时统计。
        - 无真实 usage 或全 0 直接返回，不伪造数据。
        - 失败留 warning 日志，不污染 LLM 调用主流程。
        """
        usage = getattr(final_message, "usage", None) if final_message is not None else None
        if usage is None or not self._has_positive_usage(usage):
            if self._has_positive_usage(usage_override):
                usage = usage_override
        if not usage:
            return
        _get = self._usage_field
        in_tok = max(int(_get(usage, "input_tokens", 0) or 0), 0)
        out_tok = max(int(_get(usage, "output_tokens", 0) or 0), 0)
        cr_tok = max(int(_get(usage, "cache_read_input_tokens", 0) or 0), 0)
        cc_tok = max(int(_get(usage, "cache_creation_input_tokens", 0) or 0), 0)
        if not (in_tok or out_tok or cr_tok or cc_tok):
            return

        from backend.llm_client import (
            _accounting_session_id_var,
            _active_call_config_var,
            _current_agent_id_var,
            _current_session_id_var,
        )
        runtime_sid = session_id if session_id is not None else _current_session_id_var.get()
        accounting_sid = _accounting_session_id_var.get()
        effective_sid = (accounting_sid or runtime_sid or "").strip() or None
        raw_ctx_agent = _current_agent_id_var.get()
        effective_agent = (
            str(agent_id).strip()
            if agent_id is not None and str(agent_id).strip()
            else (str(raw_ctx_agent).strip() if raw_ctx_agent is not None and str(raw_ctx_agent).strip() else None)
        )
        cc = _active_call_config_var.get()
        effective_model = (
            (str(getattr(cc, "model", "") or "").strip() if cc is not None else "")
            or str(getattr(self, "model", "") or "").strip()
            or (str(getattr(final_message, "model", "") or "").strip() if final_message is not None else "")
            or None
        )
        effective_update_breakdown = bool(
            update_context_breakdown
            and (not accounting_sid or accounting_sid == runtime_sid)
        )

        try:
            from .session import get_session_manager
            await get_session_manager().record_token_usage(
                effective_sid,
                input_tokens=in_tok,
                output_tokens=out_tok,
                cache_read=cr_tok,
                cache_create=cc_tok,
                agent_id=effective_agent,
                model=effective_model,
                update_context_breakdown=effective_update_breakdown,
                interrupted=interrupted,
            )
        except Exception as exc:
            logger.warning("[AnthropicClient] record_token_usage failed sid=%s: %s", effective_sid, exc)
        finally:
            try:
                from backend.collab_runtime.tools import record_collab_turn_usage
                record_collab_turn_usage(
                    uncached_input_tokens=in_tok,
                    cache_read_tokens=cr_tok,
                    cache_create_tokens=cc_tok,
                    output_tokens=out_tok,
                    model=effective_model,
                )
            except Exception:
                pass

    @staticmethod
    def _extract_round_token_usage(final_message) -> dict | None:
        """从 Anthropic final_message.usage 提取本轮 token 增量给 mw 10 用。

        跟 _record_session_token_usage 用同一份 usage 对象（保持一致），但只
        提取数据返出来不调 SessionManager。失败返 None（mw 10 跳过 emit）。
        """
        if not final_message:
            return None
        usage = getattr(final_message, "usage", None)
        if not usage:
            return None
        try:
            return {
                "input_tokens": int(getattr(usage, "input_tokens", 0) or 0),
                "output_tokens": int(getattr(usage, "output_tokens", 0) or 0),
                "cache_read": int(getattr(usage, "cache_read_input_tokens", 0) or 0),
                "cache_create": int(getattr(usage, "cache_creation_input_tokens", 0) or 0),
            }
        except Exception:
            return None

    async def _chat_one_round(
        self,
        chat_messages: List[Dict[str, Any]],
        system_param,
        anthropic_tools,
        *,
        agent_id: str,
        session_id: Optional[str],
        stream: bool,
        round_num: int = 0,
        api_client: Optional[Any] = None,
        prompt_cache_info: Optional[Dict] = None,
    ) -> AsyncIterator[Dict[str, Any]]:
        """v2 C2-a / P1-E-2：单轮 Anthropic LLM stream + 工具 dispatch（async generator）。

        v2 P1-E-2：内部从直调 SDK + 手装 parser 切到 ApiClient.send_stream；
        ApiClient 实例由 ProviderRegistry 按 (provider, model, key, base_url)
        LRU 缓存。auth_token 模式直构 bypass cache。可选 ``api_client`` 注入参数
        用于测试 / future LeadAgent 接管循环。

        从 _chat_with_tools 抽出来作为公开 API，让 v2 chain（LeadAgent）将来能够
        自己跑工具循环时调本方法做"一轮"——chain 接管循环外的 budget/guard/spawn
        决策逻辑，本方法只管"跑一轮"。

        yield: content / thinking / tool_call / tool_result / system_notice 事件透传给调用方。
        最后 yield 一个 type='_round_done' 内部事件携带 round 状态：
            - finish_reason: str | None
            - has_tool_calls: bool
            - assistant_msg: dict | None    （调用方 append 到 chat_messages）
            - tool_result_msg: dict | None
            - executed_tool_calls: list[dict]
            - executed_tool_results: list[str]
            - spawn_dispatched: bool

        ``_round_done`` 是内部约定（前缀下划线）— 调用方据此决策；不该泄露给
        外部 chat() 调用方。

        异常**不**捕获（auth retry / classify error 由外层 _chat_with_tools 接住）。
        例外：registry provider lookup 失败时直接抛 LLMError（fail-fast，不让
        fallback 误认 SDK 错误）。

        chat_messages 不在此 in-place 修改；通过 _round_done 事件返出 assistant_msg
        和 tool_result_msg，调用方决定何时 append。

        参数：
        - chat_messages: 当前对话上下文（不含 system，已分离）
        - system_param: prepare_system_with_cache 输出（str 或 list[block]
          带 cache_control 结构化形式）
        - anthropic_tools: get_tool_definitions(allowed) 输出
        - agent_id / session_id: 透传给 dispatch_batch + token usage 记账
        - stream: 是否 yield 流事件给调用方
        - round_num: 仅日志用
        - api_client: 可注入的 ApiClient 实例（测试 / 自定义路由用）；None 时
          按 self.auth_mode 走 registry 或直构。
        """
        import asyncio as _asyncio

        # P1-E-2 / A 迁移：用 _get_api_client() helper 共用三个调用点
        # （_chat_one_round / _chat_stream / _chat_complete）
        if api_client is None:
            api_client = self._get_api_client()

        from liuruyan.llm import CoreRequest, RequestContext

        # CoreRequest 等价性映射（vs 原 SDK 入参）：
        # - messages = chat_messages 直传
        # - system_param 是 plain str 或 None（P2-C 起 caller 不再传 list[block]，
        #   prompt cache 由 AnthropicCachePlugin 接管：把 prompt_cache_info 塞
        #   extras → plugin 在 ApiClient.send_stream 时改 req.system / extras["system"])
        # - tools = anthropic_tools 直传（已是 Anthropic 格式 input_schema）
        # - max_tokens = 8192 显式（原硬编码）
        # - thinking_kwargs / temperature 由 AnthropicThinkingPlugin 自动按 model 注入
        # - prompt_cache_info（caller 透传）→ extras["prompt_cache_info"]，
        #   AnthropicCachePlugin 消费后转 list[block] cache_control 结构
        req_extras: Dict[str, Any] = {}
        if prompt_cache_info:
            req_extras["prompt_cache_info"] = prompt_cache_info
        from backend.llm_client import _disable_thinking_var, _active_reasoning_effort_var
        if _disable_thinking_var.get():
            req_extras["temperature"] = 0.0
        else:
            _inject_anthropic_effort(req_extras, self.model, _active_reasoning_effort_var.get())

        from liuruyan.llm import use_stream_usage_slot
        from .llm_stream_utils import (
            UsageSettler,
            get_effective_max_output_tokens,
            get_effective_stream_idle_timeout,
            iter_stream_with_idle_timeout,
        )
        core_req = CoreRequest(
            messages=chat_messages,
            system=system_param,
            tools=anthropic_tools,
            model=self.model,
            max_tokens=get_effective_max_output_tokens("anthropic"),
            extras=req_extras,
        )
        core_ctx = RequestContext(
            agent_id=agent_id,
            session_id=session_id,
            cancel_event=None,
        )

        # chunk-level idle timeout helper：详见 backend/llm_stream_utils.py
        # P3-stream-timeout-cfg
        timeout = get_effective_stream_idle_timeout("anthropic")

        # 内层重试：只对未 yield 过有用事件的网络错误重试（round_yielded_useful 锁）
        # 2026-05-21 上限 3→2：外层 llm_client._chat_with_retry 之前也会把
        # NETWORK_ERROR 当 retryable 再开 1+2=3 轮，最坏 3×3=9 次。同日已在外层
        # 短路 NETWORK_ERROR（@backend/llm_client.py:_is_retryable_upstream_error），
        # 现在网络错只由本层负责，2 次足够覆盖瞬时抖动。
        inner_attempt = 0
        inner_max_retries = 2
        current_content = ""
        current_thinking = ""
        current_tool_calls: Dict[int, Dict] = {}
        finish_reason = None
        final_message = None
        stream_usage = None
        usage_settler = UsageSettler()
        while True:
            current_content = ""
            current_thinking = ""
            current_tool_calls = {}
            finish_reason = None
            final_message = None
            stream_usage = None
            round_yielded_useful = False
            with use_stream_usage_slot() as usage_slot:
                try:
                    async for ev in iter_stream_with_idle_timeout(
                        api_client.send_stream(core_req, core_ctx),
                        timeout,
                        label="anthropic_tools",
                    ):
                        ev_type = ev.type
                        if ev_type == "content_delta":
                            current_content += ev.text
                            if stream:
                                yield {"type": "content", "text": ev.text}
                                round_yielded_useful = True
                        elif ev_type == "reasoning_delta":
                            current_thinking += ev.text
                            if stream:
                                yield {"type": "thinking", "text": ev.text}
                                round_yielded_useful = True
                        elif ev_type == "tool_call_delta":
                            idx = ev.index
                            if idx not in current_tool_calls:
                                current_tool_calls[idx] = {
                                    "id": ensure_tool_id(ev.id, origin="anthropic_client_stream_toolcall"),
                                    "name": ev.name or "unknown",
                                    "input": ""
                                }
                                if stream and ev.name:
                                    from backend.llm_client import _safe_registry_concurrency_class
                                    started_ev: Dict[str, Any] = {
                                        "type": "tool_call_started",
                                        "name": ev.name,
                                        "tool_use_id": current_tool_calls[idx]["id"],
                                        "id": current_tool_calls[idx]["id"],
                                    }
                                    cls_val = _safe_registry_concurrency_class(self.tool_registry, ev.name)
                                    if cls_val:
                                        started_ev["concurrency_class"] = cls_val
                                    yield started_ev
                                round_yielded_useful = True
                            else:
                                if ev.id:
                                    current_tool_calls[idx]["id"] = ev.id
                                if ev.name:
                                    current_tool_calls[idx]["name"] = ev.name
                            if ev.arguments:
                                current_tool_calls[idx]["input"] += ev.arguments
                        elif ev_type == "final_assistant_content":
                            final_message = ev.final_message
                        elif ev_type == "usage":
                            if self._has_positive_usage(ev.payload):
                                stream_usage = ev.payload
                        elif ev_type == "round_end":
                            finish_reason = ev.finish_reason
                        elif ev_type == "error":
                            logger.error("[anthropic_client] stream parser error: %s", ev.message)
                    if stream_usage is None and self._has_positive_usage(usage_slot.get("usage")):
                        stream_usage = usage_slot.get("usage")
                    break
                except GeneratorExit:
                    raise
                except BaseException as inner_e:
                    effective_usage = stream_usage
                    if effective_usage is None and self._has_positive_usage(usage_slot.get("usage")):
                        effective_usage = usage_slot.get("usage")
                    is_network_retryable = isinstance(inner_e, Exception) and (
                        _is_anthropic_connect_error(inner_e)
                        or (
                            isinstance(inner_e, LLMError)
                            and inner_e.code == LLMErrorCode.NETWORK_ERROR
                            and inner_e.retryable
                        )
                    )
                    if (
                        not round_yielded_useful
                        and final_message is None
                        and effective_usage is None
                        and inner_attempt < inner_max_retries
                        and is_network_retryable
                    ):
                        inner_attempt += 1
                        delay = min(2 ** inner_attempt, 8)
                        logger.warning(
                            "[anthropic_client] round %s stream connect failed (%s: %s); retry %s/%s in %ss",
                            round_num, type(inner_e).__name__, inner_e, inner_attempt, inner_max_retries, delay,
                        )
                        yield {
                            "type": "system_notice",
                            "kind": "network_retry",
                            "content": (
                                f"上游连接异常（{type(inner_e).__name__}），"
                                f"第 {inner_attempt}/{inner_max_retries} 次重试，{delay}s 后重连…"
                            ),
                        }
                        await _asyncio.sleep(delay)
                        last_heartbeat = time.time()
                        continue
                    has_usage = final_message is not None or effective_usage is not None
                    await usage_settler.settle_on_abort(
                        (
                            lambda: self._record_session_token_usage(
                                session_id,
                                final_message,
                                usage_override=effective_usage,
                                agent_id=agent_id,
                                update_context_breakdown=True,
                                interrupted=True,
                            )
                        )
                        if has_usage
                        else None
                    )
                    raise

        # token usage 算账（单次受 shield 保护结算任务，等待锁/IO 期间取消仍完整落账且绝不双算）
        if final_message is not None or stream_usage is not None:
            await usage_settler.settle(
                lambda: self._record_session_token_usage(
                    session_id,
                    final_message,
                    usage_override=stream_usage,
                    agent_id=agent_id,
                    update_context_breakdown=True,
                )
            )

        # mw 10 TokenUsage chain 镜像：把本轮 usage 增量提取出来挂在 _round_done
        # payload，让 LeadAgent chain_hook 写 state["last_round_token_usage"]，
        # mw 10 在 after_model emit token_usage_recorded 事件做 trace journal 标记
        # （v1 仍真算账写 per-session usage.json + token_usage_updated；mw 10
        # 是观察者形态不重复算账）
        round_token_usage = self._extract_round_token_usage(final_message)

        finish_reason = finish_reason or getattr(final_message, "stop_reason", None)
        has_tool_calls = (
            finish_reason == "tool_use"
            and (current_tool_calls or final_message is not None)
        )

        if not has_tool_calls:
            yield {
                "type": "_round_done",
                "finish_reason": finish_reason,
                "has_tool_calls": False,
                "assistant_msg": None,
                "tool_result_msg": None,
                "executed_tool_calls": [],
                "executed_tool_results": [],
                "spawn_dispatched": False,
                "token_usage": round_token_usage,
            }
            return

        # ── 组装 finalized_tool_calls ────────────────────────────────────
        finalized_tool_calls: List[Dict[str, Any]] = []
        if final_message is not None:
            for block in getattr(final_message, "content", []):
                if getattr(block, "type", None) != "tool_use":
                    continue
                # P0 契约：getattr(block, "id", default) 对 block.id=None 不触发
                # default（只有 AttributeError 才触发）——必须 ensure_tool_id 兜底，
                # 否则 None 会顺着 assistant_msg(model_dump exclude_none) 被吞掉，
                # 只剩 tool_result 侧有 id → 历史回放时孤儿，触发 Anthropic 400
                finalized_tool_calls.append({
                    "id": ensure_tool_id(
                        getattr(block, "id", None),
                        origin="anthropic_client_final_block",
                    ),
                    "name": getattr(block, "name", "unknown"),
                    "input": _normalize_tool_input(
                        getattr(block, "input", {}),
                        getattr(block, "name", "unknown"),
                    ),
                })
        if not finalized_tool_calls:
            for idx in sorted(current_tool_calls.keys()):
                tc = current_tool_calls[idx]
                finalized_tool_calls.append({
                    "id": tc["id"],
                    "name": tc["name"],
                    "input": _normalize_tool_input(tc["input"], tc["name"]),
                })

        # ── 组装 assistant 消息（保留 thinking blocks 完整 — extended thinking 协议要求）
        # P0 契约：tool_use block 的 id 必须与 finalized_tool_calls 对齐。
        # model_dump(exclude_none=True) 会把 block.id=None 的字段吞掉，导致
        # assistant 侧缺 id 而 tool_result 侧有 synthesize id → 配对失真 400。
        # 按 final_message.content 中 tool_use block 的出现顺序与 finalized_tool_calls
        # zip，把 ensure_tool_id 的结果回填（顺序严格一致，构造时是同一循环）。
        assistant_content: List[Dict[str, Any]] = []
        if final_message is not None and getattr(final_message, "content", None):
            _tool_use_id_iter = iter(tc["id"] for tc in finalized_tool_calls)
            for block in final_message.content:
                if hasattr(block, "model_dump"):
                    block_dict = block.model_dump(exclude_none=True)
                elif hasattr(block, "dict"):
                    block_dict = block.dict(exclude_none=True)
                elif isinstance(block, dict):
                    block_dict = dict(block)
                else:
                    continue
                if block_dict.get("type") == "tool_use":
                    # 强制回填 ensure_tool_id 的结果（即使 model_dump 保留了原 id，
                    # 跟 finalized_tool_calls 保持 bit-identical；上游给 None 时也有值）
                    try:
                        block_dict["id"] = next(_tool_use_id_iter)
                    except StopIteration:
                        block_dict["id"] = ensure_tool_id(
                            block_dict.get("id"),
                            origin="anthropic_client_assistant_content",
                        )
                assistant_content.append(block_dict)
        else:
            # final_message 拿不到的兜底分支（极罕见）
            if current_content:
                assistant_content.append({"type": "text", "text": current_content})
            for tc in finalized_tool_calls:
                assistant_content.append({
                    "type": "tool_use",
                    "id": tc["id"],
                    "name": tc["name"],
                    "input": tc["input"],
                })

        assistant_msg = {"role": "assistant", "content": assistant_content}

        from backend.tool_loop_runner import (
            _BATCH_EXECUTED_EVENT,
            execute_tool_batch_streaming,
        )

        # ── 工具 dispatch 计划与真流式推送（复用 tool_loop_runner 共享执行器） ──
        _batch_view = [
            {"id": tc["id"], "name": tc["name"], "arguments": tc["input"]}
            for tc in finalized_tool_calls
        ]
        batch_summary: Optional[Dict[str, Any]] = None
        async for batch_ev in execute_tool_batch_streaming(
            tool_registry=self.tool_registry,
            tool_calls=_batch_view,
            stream=stream,
            agent_id=agent_id or "default",
            session_id=session_id,
            llm_client=self,
            include_id_and_trace=True,
            error_prefix="Error",
        ):
            if batch_ev.get("type") == _BATCH_EXECUTED_EVENT:
                batch_summary = batch_ev
                continue
            yield batch_ev

        batch_summary = batch_summary or {}
        tool_results = [
            {
                "type": "tool_result",
                "tool_use_id": item["id"],
                "content": item["content"],
            }
            for item in batch_summary.get("item_results", ())
        ]
        tool_result_msg = {"role": "user", "content": tool_results}
        tool_image_user_msg = batch_summary.get("tool_image_user_msg")
        executed_tool_calls = batch_summary.get("executed_tool_calls", [])
        executed_tool_results = batch_summary.get("executed_tool_results", [])
        spawn_dispatched = False

        yield {
            "type": "_round_done",
            "finish_reason": finish_reason,
            "has_tool_calls": True,
            "assistant_msg": assistant_msg,
            "tool_result_msg": tool_result_msg,
            "tool_image_user_msg": tool_image_user_msg,
            "executed_tool_calls": executed_tool_calls,
            "executed_tool_results": executed_tool_results,
            "spawn_dispatched": spawn_dispatched,
            "token_usage": round_token_usage,
        }

    async def _chat_with_tools(
        self,
        messages: List[Dict[str, Any]],
        stream: bool = True,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        prompt_cache_info: Dict = None,
        allow_auth_retry: bool = True,
        chain_hook: Optional[Callable[[Dict[str, Any]], Awaitable[bool]]] = None,
        allowed_tools_override: Optional[List[str]] = None,
    ) -> AsyncIterator[Dict]:
        """带工具调用的聊天（多轮工具循环），复用 `run_tool_loop` 共享编排。"""
        from backend.tool_loop_runner import loop_control, run_tool_loop

        system_prompt, chat_messages = _split_system_and_chat_messages(messages)

        async def _run_one_round(round_num: int, tools: List[Dict[str, Any]]):
            async for ev in self._chat_one_round(
                chat_messages, system_prompt, tools or None,
                agent_id=agent_id, session_id=session_id,
                stream=stream, round_num=round_num,
                prompt_cache_info=prompt_cache_info,
            ):
                yield ev

        def _append_msgs(rd: Dict[str, Any]) -> None:
            if rd.get("assistant_msg") is not None:
                chat_messages.append(rd["assistant_msg"])
            if rd.get("tool_result_msg") is not None:
                chat_messages.append(rd["tool_result_msg"])

        def _after_continued(rd: Dict[str, Any]) -> None:
            # 多模态延迟图像分块投递机制
            if rd.get("tool_image_user_msg") is not None:
                chat_messages.append(rd["tool_image_user_msg"])

        async def _handle_exc(exc: Exception, _tools: List[Dict[str, Any]]):
            if allow_auth_retry and self._should_retry_with_auth_token(exc):
                self._switch_auth_mode("auth_token")
                async for retry_ev in self._chat_with_tools(
                    messages, stream, agent_id=agent_id, session_id=session_id,
                    prompt_cache_info=prompt_cache_info, allow_auth_retry=False,
                    chain_hook=chain_hook, allowed_tools_override=allowed_tools_override,
                ):
                    yield retry_ev
                yield loop_control("return")
                return
            if isinstance(exc, LLMError):
                raise exc
            if isinstance(exc, json.JSONDecodeError):
                raise LLMError(f"Anthropic tool-call JSON parse failed: {exc}", LLMErrorCode.RESPONSE_FORMAT, retryable=False) from exc
            if hasattr(exc, "status_code"):
                raise classify_anthropic_error(exc.status_code, str(exc))
            if _is_anthropic_connect_error(exc):
                raise LLMError(
                    f"上游连接失败（可能是代理 / 反代 / 网络抖动）。请检查 HTTP_PROXY/HTTPS_PROXY、代理是否在线，或先关闭代理重试。原始错误：{type(exc).__name__}: {exc}",
                    LLMErrorCode.NETWORK_ERROR, retryable=True,
                ) from exc
            raise LLMError(str(exc), LLMErrorCode.NETWORK_ERROR, retryable=True)

        async for event in run_tool_loop(
            log_tag="anthropic_client",
            tool_format="anthropic",
            model_name=self.model,
            messages=chat_messages,
            system_text=system_prompt if isinstance(system_prompt, str) else "",
            tool_registry=self.tool_registry,
            guard=ToolLoopGuard.from_env("anthropic"),
            build_notice_event=build_tool_loop_notice_event,
            agent_id=agent_id or "default",
            session_id=session_id,
            stream=stream,
            run_one_round=_run_one_round,
            append_round_messages=_append_msgs,
            finalize=lambda stop: self._finalize_after_tool_loop(
                system_prompt,
                chat_messages,
                stop,
                agent_id=agent_id,
                session_id=session_id,
            ),
            chain_hook=chain_hook,
            allowed_tools_override=allowed_tools_override,
            after_round_continued=_after_continued,
            handle_exception=_handle_exc,
        ):
            yield event
