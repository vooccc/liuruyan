"""Windows ProactorEventLoop 监听套接字容错护栏（CPython gh-93821 兼容补丁）。

背景（2027-01-01 线上/开发态复现）：
在 Python 3.11 / 3.12 的 Windows 标准库 `asyncio/proactor_events.py` 中，
`BaseProactorEventLoop._start_serving()` 的 accept 回调把所有 `OSError` 一律当成
监听套接字致命错误，直接调用 `sock.close()` 并退出 accept 循环。

当本地客户端（如 WebView2 预连接、被中止的 fetch、切页取消的请求）在 `AcceptEx`
完成前重置连接时，Windows 会抛出 `WinError 64 (ERROR_NETNAME_DELETED)`、
`WinError 10054 (WSAECONNRESET)`、`WinError 10053 (WSAECONNABORTED)` 或
`WinError 10057 (WSAENOTCONN)`。触发该 bug 后：
- `127.0.0.1:8002`（或 `8001`）监听端口被永久关死，所有新请求（`/health`、`/tasks`、
  `/sessions`）全部 `ECONNREFUSED`；
- 但 Uvicorn 不会退出，已建立的 `/chat` SSE 流和 `/ws/events` 仍继续运行，表现为
  “顶栏显示后端服务离线，正文却还在正常吐字，底部执行计划永久卡死”。

CPython 官方在 gh-93821 中已修复（仅合入 3.13+ / 3.14+，未回移 3.11/3.12）。
本模块在不切换到 `WindowsSelectorEventLoopPolicy`（Windows 下 `create_subprocess_exec`
强依赖 ProactorEventLoop）的前提下，为 `BaseProactorEventLoop._start_serving` 补齐
同款容错：单客户端瞬态异常仅记日志并重挂 accept，绝不关闭监听套接字。
"""
from __future__ import annotations

import asyncio
import errno
import logging
import sys
from typing import Any

logger = logging.getLogger(__name__)

# Windows IOCP AcceptEx / getpeername 在客户端提前重置连接时常见的瞬态 WinError 码
_TRANSIENT_ACCEPT_WINERRORS = frozenset({
    64,     # ERROR_NETNAME_DELETED (CPython gh-93821)
    10053,  # WSAECONNABORTED
    10054,  # WSAECONNRESET
    10057,  # WSAENOTCONN
})

_TRANSIENT_ACCEPT_ERRNOS = frozenset({
    errno.ECONNRESET,
    errno.ECONNABORTED,
    errno.ENOTCONN,
})

# 连续瞬态异常达到阈值时退避 10ms，避免极端情况下 call_soon 忙等占满 CPU
_BACKOFF_STREAK_THRESHOLD = 16
_BACKOFF_DELAY_SEC = 0.01

_applied = False


def is_transient_accept_error(exc: BaseException) -> bool:
    """判断 accept 阶段抛出的异常是否属于单客户端瞬态断连（监听套接字仍健康）。"""
    if isinstance(exc, (ConnectionResetError, ConnectionAbortedError)):
        return True
    if isinstance(exc, OSError):
        if getattr(exc, "winerror", None) in _TRANSIENT_ACCEPT_WINERRORS:
            return True
        if getattr(exc, "errno", None) in _TRANSIENT_ACCEPT_ERRNOS:
            return True
    return False


def _guarded_start_serving(
    self: Any,
    protocol_factory: Any,
    sock: Any,
    sslcontext: Any = None,
    server: Any = None,
    backlog: int = 100,
    ssl_handshake_timeout: Any = None,
    ssl_shutdown_timeout: Any = None,
) -> None:
    from asyncio import trsock

    consecutive_transient = 0

    def _safe_close_conn(conn: Any) -> None:
        if conn is None:
            return
        try:
            conn.close()
        except OSError:
            pass

    def loop(f: Any = None) -> None:
        nonlocal consecutive_transient
        conn = None
        try:
            if f is not None:
                conn, addr = f.result()
                consecutive_transient = 0
                if self._debug:
                    logger.debug(
                        "%r got a new connection from %r: %r",
                        server,
                        addr,
                        conn,
                    )
                protocol = protocol_factory()
                if sslcontext is not None:
                    ssl_kwargs: dict[str, Any] = {
                        "server_side": True,
                        "extra": {"peername": addr},
                        "server": server,
                        "ssl_handshake_timeout": ssl_handshake_timeout,
                    }
                    if ssl_shutdown_timeout is not None:
                        ssl_kwargs["ssl_shutdown_timeout"] = ssl_shutdown_timeout
                    self._make_ssl_transport(conn, protocol, sslcontext, **ssl_kwargs)
                else:
                    self._make_socket_transport(
                        conn,
                        protocol,
                        extra={"peername": addr},
                        server=server,
                    )
                conn = None  # 连接已移交 transport 接管

            if self.is_closed() or sock.fileno() == -1:
                return
            next_f = self._proactor.accept(sock)
        except asyncio.CancelledError:
            _safe_close_conn(conn)
            sock.close()
        except OSError as exc:
            _safe_close_conn(conn)
            fd = sock.fileno()
            if fd != -1 and not self.is_closed() and is_transient_accept_error(exc):
                consecutive_transient += 1
                self._accept_futures.pop(fd, None)
                logger.warning(
                    "[win_proactor_guard] transient accept error ignored (listener kept open): %s (winerror=%s, streak=%d)",
                    exc,
                    getattr(exc, "winerror", None),
                    consecutive_transient,
                )
                if consecutive_transient >= _BACKOFF_STREAK_THRESHOLD:
                    self.call_later(_BACKOFF_DELAY_SEC, loop)
                else:
                    self.call_soon(loop)
                return

            if fd != -1:
                self.call_exception_handler({
                    "message": "Accept failed on a socket",
                    "exception": exc,
                    "socket": trsock.TransportSocket(sock),
                })
                sock.close()
            elif self._debug:
                logger.debug("Accept failed on socket %r", sock, exc_info=True)
        else:
            self._accept_futures[sock.fileno()] = next_f
            next_f.add_done_callback(loop)

    self.call_soon(loop)


def apply() -> bool:
    """幂等安装 Windows ProactorEventLoop accept 容错补丁。非 Windows 平台为 no-op。"""
    global _applied
    if _applied or sys.platform != "win32":
        return False

    try:
        from asyncio.proactor_events import BaseProactorEventLoop
    except Exception as exc:  # noqa: BLE001
        logger.debug("[win_proactor_guard] BaseProactorEventLoop unavailable: %s", exc)
        return False

    if getattr(BaseProactorEventLoop._start_serving, "_lry_proactor_guarded", False):
        _applied = True
        return False

    setattr(_guarded_start_serving, "_lry_proactor_guarded", True)
    BaseProactorEventLoop._start_serving = _guarded_start_serving  # type: ignore[method-assign]
    _applied = True
    logger.info("[win_proactor_guard] installed ProactorEventLoop accept resilience guard")
    return True
