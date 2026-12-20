"""第三方算力账号适配器抽象基类与公共传输层容错辅助。
"""
import asyncio
import errno
import ssl
from abc import ABC, abstractmethod
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

import httpx

try:
    import httpcore as _httpcore
except Exception:  # pragma: no cover
    _httpcore = None  # type: ignore[assignment]


TRANSIENT_TRANSPORT_RETRY_DELAYS: Tuple[float, ...] = (0.8, 1.8)

_TRANSIENT_ERR_MARKERS: Tuple[str, ...] = (
    "bad record mac",
    "decryption_failed_or_bad_record_mac",
    "unexpected eof",
    "eof occurred in violation of protocol",
    "ssl:",
    "tls",
    "forcibly closed",
    "connection reset",
    "connection aborted",
    "remoteprotocolerror",
    "broken pipe",
    "readtimeout",
    "writetimeout",
    "connecttimeout",
    "pooltimeout",
    "readerror",
    "writeerror",
    "connecterror",
    "incomplete chunked read",
    "peer closed connection",
    "server disconnected",
    "stream closed",
    "winerror 10054",
    "winerror 10053",
    "winerror 10060",
    "winerror 10061",
)

_TRANSIENT_OS_ERRNOS = frozenset({
    getattr(errno, "ECONNRESET", -1),
    getattr(errno, "ECONNABORTED", -1),
    getattr(errno, "EPIPE", -1),
    getattr(errno, "ETIMEDOUT", -1),
    getattr(errno, "ECONNREFUSED", -1),
    10053,  # WSAECONNABORTED
    10054,  # WSAECONNRESET
    10060,  # WSAETIMEDOUT
    10061,  # WSAECONNREFUSED
})


def _iter_exc_chain(exc: BaseException, max_depth: int = 5):
    seen: set[int] = set()
    cur: Optional[BaseException] = exc
    depth = 0
    while cur is not None and id(cur) not in seen and depth < max_depth:
        seen.add(id(cur))
        yield cur
        cur = cur.__cause__ or cur.__context__
        depth += 1


def format_transport_error(exc: BaseException) -> str:
    """格式化网络/TLS/超时异常，避免 httpx/httpcore 空 str(exc) 丢失真实异常类型。"""
    cls_name = type(exc).__name__
    detail = str(exc).strip()
    if detail:
        if cls_name.lower() in detail.lower():
            return detail
        return f"{cls_name}: {detail}"
    cause = exc.__cause__ or exc.__context__
    if cause is not None:
        cause_name = type(cause).__name__
        cause_detail = str(cause).strip()
        if cause_detail:
            if cause_name.lower() in cause_detail.lower():
                return f"{cls_name} ({cause_detail})"
            return f"{cls_name} ({cause_name}: {cause_detail})"
        return f"{cls_name} ({cause_name})"
    return cls_name


def is_timeout_transport_error(exc: BaseException) -> bool:
    """判断异常是否属于网络/读写超时。"""
    timeout_types: Tuple[type, ...] = (httpx.TimeoutException, TimeoutError, asyncio.TimeoutError)
    if _httpcore is not None and hasattr(_httpcore, "TimeoutException"):
        timeout_types = (*timeout_types, _httpcore.TimeoutException)
    for cur in _iter_exc_chain(exc):
        if isinstance(cur, timeout_types):
            return True
        if "timeout" in type(cur).__name__.lower() or "timed out" in str(cur).lower():
            return True
    return False


def is_transient_transport_error(exc: BaseException) -> bool:
    """判断异常是否属于可安全重建连接重试的瞬时网络/TLS/代理抖动。"""
    transient_types: Tuple[type, ...] = (
        httpx.TransportError,
        ssl.SSLError,
        ConnectionError,
        TimeoutError,
        asyncio.TimeoutError,
    )
    if _httpcore is not None:
        extra = tuple(
            getattr(_httpcore, name)
            for name in ("NetworkError", "TimeoutException", "ProtocolError", "ProxyError")
            if hasattr(_httpcore, name)
        )
        transient_types = (*transient_types, *extra)

    for cur in _iter_exc_chain(exc):
        if isinstance(cur, transient_types):
            return True
        if isinstance(cur, OSError):
            err_no = getattr(cur, "errno", None)
            win_err = getattr(cur, "winerror", None)
            if err_no in _TRANSIENT_OS_ERRNOS or win_err in _TRANSIENT_OS_ERRNOS:
                return True
        text = f"{type(cur).__name__} {cur}".lower()
        if any(marker in text for marker in _TRANSIENT_ERR_MARKERS):
            return True
    return False


def build_transport_error_chunk(
    prefix: str,
    exc: BaseException,
    *,
    error_code: Optional[str] = None,
    no_retry: bool = False,
) -> Dict[str, Any]:
    """构造带状态码、错误码与非空异常描述的标准错误事件。"""
    is_timeout = is_timeout_transport_error(exc)
    chunk: Dict[str, Any] = {
        "type": "error",
        "status_code": 504 if is_timeout else 502,
        "error_code": error_code or ("TRANSPORT_TIMEOUT" if is_timeout else "TRANSPORT_ERROR"),
        "transient": is_transient_transport_error(exc),
        "error": f"{prefix}: {format_transport_error(exc)}",
    }
    if no_retry:
        chunk["no_retry"] = True
    return chunk


class BaseAccountAdapter(ABC):
    """算力账号适配器基类"""

    provider_id: str = ""
    display_name: str = ""
    sub_title: str = ""
    author: str = ""
    icon: str = ""

    @abstractmethod
    def generate_auth_params(self, redirect_uri: str) -> Dict[str, Any]:
        """生成 OAuth2 授权 URL 与必要的 PKCE 校验参数 (verifier, challenge, state 等)"""
        pass

    @abstractmethod
    async def exchange_token(
        self,
        code: str,
        redirect_uri: str,
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        """通过授权码 code 兑换 access_token / refresh_token"""
        pass

    @abstractmethod
    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        """通过 refresh_token 刷新 access_token"""
        pass

    @abstractmethod
    async def fetch_user_info(self, access_token: str) -> Dict[str, Any]:
        """拉取该账号的基本信息（邮箱、头像、昵称等）"""
        pass

    @abstractmethod
    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        """获取该提供商激活的模型清单"""
        pass

    @abstractmethod
    async def test_connection(self, access_token: str) -> Dict[str, Any]:
        """测试当前 token 连通性与延迟"""
        pass

    @abstractmethod
    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        """向官方底层发起流式模型请求，yield 统一的事件片段"""
        pass
