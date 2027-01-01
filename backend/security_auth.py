"""后端统一安全鉴权与跨站防护层（Stage 0 Security Lockdown）。

双层纵深防御：
1. Origin / Sec-Fetch-Site 跨站拦截（始终开启）：
   - 拦截来自任意第三方网页对 127.0.0.1 / 局域网后端的跨站 fetch 与简单表单 CSRF；
   - 仅放行受信任桌面壳（tauri://localhost / http(s)://tauri.localhost）、本地回环开发源，
     以及与当前 Host 同源的远程 PWA 源。
2. 会话令牌鉴权（Tauri 生产包、启动.bat 开发态、远程 0.0.0.0 模式强制启用）：
   - 桌面生产态：Rust 侧车启动器每次生成 256-bit 随机 LIURUYAN_API_TOKEN 注入后端，
     前端通过 Tauri IPC `get_api_token` 读取；agent 子进程环境经 `_sanitize_env` 剥离，
     无法自调 `/guardian/config` 等管理接口越狱。
   - 远程 0.0.0.0 模式：自动生成并持久化 `~/.liuruyan/remote_auth_token`（0600），
     绝不允许远程端口裸奔；同时对真实非回环 IP 封禁高危本机管理端点（Guardian / MCP /
     Computer Use / open-folder / 明文 secret 导出）。
"""
from __future__ import annotations

import hmac
import ipaddress
import logging
import os
import re
import secrets
import sys
from pathlib import Path
from typing import Iterable, List, Optional
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Request, Response, WebSocket
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from starlette.middleware.base import BaseHTTPMiddleware

from backend import paths

logger = logging.getLogger(__name__)

AUTH_HEADER_NAME = "X-Lry-Token"
AUTH_COOKIE_NAME = "lry_auth"
REMOTE_TOKEN_FILENAME = "remote_auth_token"

_EPHEMERAL_PROD_TOKEN: Optional[str] = None

_LOOPBACK_NETS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("::1/128"),
)

_TRUSTED_STATIC_ORIGINS = frozenset(
    {
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
    }
)

_LOCAL_ORIGIN_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

_OAUTH_CALLBACK_RE = re.compile(r"^/api/(?:pro/)?compute-accounts/[^/]+/callback$")
_COLLAB_BRIDGE_RE = re.compile(r"^/social/collab-runs/[^/]+/bridge/(?:status|send|board)$")
_CANVAS_PREVIEW_RE = re.compile(r"^/canvas/(?:ephemeral|files)/[a-f0-9]{64}(?:/.*)?$")
_AGENT_OPEN_FOLDER_RE = re.compile(r"^/agents/[^/]+/open-folder$")
_PROVIDER_SECRET_RE = re.compile(r"^/providers/[^/]+/secret$")

_AUTH_EXEMPT_EXACT = frozenset(
    {
        "/health",
        "/healthz",
        "/readyz",
        "/auth/status",
        "/auth/session",
        "/auth/logout",
    }
)

_STATIC_EXACT = frozenset(
    {
        "/",
        "/index.html",
        "/favicon.ico",
        "/favicon.svg",
        "/manifest.json",
        "/manifest.webmanifest",
        "/sw.js",
        "/robots.txt",
    }
)

_STATIC_PREFIXES = ("/assets/", "/icons/")

_LOOPBACK_ADMIN_PREFIXES = (
    "/guardian/",
    "/api/mcp/",
    "/api/computer_use/",
    "/remote/admin/",
    "/gateway/admin/",
)

_LOOPBACK_ADMIN_EXACT = frozenset(
    {
        "/guardian/config",
        "/workspace/open-folder",
        "/export/open-dir",
        "/internal/shutdown",
    }
)


def _chmod_owner_only(path: Path) -> None:
    if os.name != "nt":
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass


def get_remote_auth_token_path() -> Path:
    return paths.data_dir() / REMOTE_TOKEN_FILENAME


def _write_token_atomic(path: Path, token: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(token + "\n", encoding="utf-8")
    _chmod_owner_only(tmp)
    tmp.replace(path)
    _chmod_owner_only(path)


def load_or_create_remote_auth_token() -> str:
    """读取或首次生成持久化远程访问令牌（256-bit hex）。"""
    path = get_remote_auth_token_path()
    if path.is_file():
        try:
            existing = path.read_text(encoding="utf-8").strip()
            if len(existing) >= 32:
                return existing
        except OSError:
            pass
    token = secrets.token_hex(32)
    try:
        _write_token_atomic(path, token)
    except OSError as exc:
        logger.warning("[Security] 写入 remote_auth_token 失败: %s", exc)
    return token


def rotate_remote_auth_token() -> str:
    """轮换持久化远程访问令牌并立即落盘。"""
    token = secrets.token_hex(32)
    _write_token_atomic(get_remote_auth_token_path(), token)
    return token


def is_remote_mode_active() -> bool:
    """判断当前后端是否处于非回环监听（远程访问）状态。"""
    env_host = os.environ.get("LIURUYAN_HOST", "").strip().lower()
    if env_host and env_host not in ("127.0.0.1", "localhost", "::1"):
        return True
    try:
        from backend.remote import config as _remote_cfg

        return bool(_remote_cfg.load_config().enabled)
    except Exception:
        return False


def resolve_expected_api_tokens() -> List[str]:
    """解析当前进程生效的全部合法会话令牌。

    - 有环境变量 LIURUYAN_API_TOKEN：加入合法列表
    - 远程模式开启（0.0.0.0）：强制加载/生成持久化 remote_auth_token
    - 生产打包态（LIURUYAN_PROD=1 / frozen）且未配任何令牌：自动生成进程级随机令牌
    - 纯本地开发 / pytest 未配令牌且未开远程：返回空列表（仍执行跨站 Origin / Sec-Fetch-Site 拦截）
    """
    global _EPHEMERAL_PROD_TOKEN
    tokens: List[str] = []

    env_tok = os.environ.get("LIURUYAN_API_TOKEN", "").strip()
    if env_tok:
        tokens.append(env_tok)

    if is_remote_mode_active():
        remote_tok = load_or_create_remote_auth_token()
        if remote_tok and remote_tok not in tokens:
            tokens.append(remote_tok)

    is_prod = os.environ.get("LIURUYAN_PROD") == "1" or getattr(sys, "frozen", False)
    if is_prod and not tokens:
        if _EPHEMERAL_PROD_TOKEN is None:
            _EPHEMERAL_PROD_TOKEN = secrets.token_hex(32)
            logger.warning(
                "[Security] 生产模式未检测到 LIURUYAN_API_TOKEN，已自动生成进程级隔离令牌"
            )
        tokens.append(_EPHEMERAL_PROD_TOKEN)

    return tokens


def is_loopback_ip(client_host: Optional[str]) -> Optional[bool]:
    """区分真实回环 IP / 真实远端 IP / 合成测试主机名。

    返回：
    - True: 127.0.0.0/8 或 ::1
    - False: 合法 IP 且非回环（真实远端客户端）
    - None: 空值或非 IP 字面量（如 FastAPI TestClient 的 "testclient"）
    """
    if not client_host:
        return None
    try:
        ip = ipaddress.ip_address(client_host)
    except ValueError:
        return None
    return any(ip in net for net in _LOOPBACK_NETS)


def is_trusted_origin(origin: str, request_host: Optional[str]) -> bool:
    """严格校验浏览器 Origin / Referer 头（允许受信任桌面壳、本地回环源与远程同源）。"""
    cleaned = (origin or "").strip()
    if not cleaned:
        return True
    low = cleaned.lower().rstrip("/")
    if low in _TRUSTED_STATIC_ORIGINS:
        return True
    try:
        parsed = urlparse(cleaned)
    except Exception:
        return False
    if parsed.scheme == "tauri" and (parsed.hostname or "").lower() == "localhost":
        return True
    if parsed.scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    if host in _LOCAL_ORIGIN_HOSTS or host == "tauri.localhost":
        return True
    # 远程同源访问（如 http://100.x.y.z:8001 或反代域名）
    if request_host and parsed.netloc.lower() == request_host.strip().lower():
        return True
    return False


def is_loopback_only_admin_path(path: str) -> bool:
    if path in _LOOPBACK_ADMIN_EXACT:
        return True
    if any(path.startswith(prefix) for prefix in _LOOPBACK_ADMIN_PREFIXES):
        return True
    if _AGENT_OPEN_FOLDER_RE.match(path) or _PROVIDER_SECRET_RE.match(path):
        return True
    return False


def is_static_frontend_request(path: str, method: str) -> bool:
    if method.upper() not in ("GET", "HEAD"):
        return False
    if path in _STATIC_EXACT:
        return True
    return any(path.startswith(prefix) for prefix in _STATIC_PREFIXES)


def is_auth_exempt_path(path: str, method: str) -> bool:
    if method.upper() == "OPTIONS":
        return True
    if path in _AUTH_EXEMPT_EXACT:
        return True
    if path.startswith("/gateway/v1/"):
        return True
    if _OAUTH_CALLBACK_RE.match(path):
        return True
    if is_static_frontend_request(path, method):
        return True
    return False


def extract_request_token(
    *,
    headers: dict[str, str] | Any,
    query_params: Any,
    cookies: Any,
) -> Optional[str]:
    direct = headers.get(AUTH_HEADER_NAME) or headers.get(AUTH_HEADER_NAME.lower())
    if direct and str(direct).strip():
        return str(direct).strip()

    auth_hdr = headers.get("authorization") or headers.get("Authorization")
    if auth_hdr and isinstance(auth_hdr, str):
        parts = auth_hdr.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].strip():
            return parts[1].strip()

    q_tok = query_params.get("token") if query_params is not None else None
    if q_tok and str(q_tok).strip():
        return str(q_tok).strip()

    c_tok = cookies.get(AUTH_COOKIE_NAME) if cookies is not None else None
    if c_tok and str(c_tok).strip():
        return str(c_tok).strip()

    return None


def verify_token_constant_time(candidate: Optional[str], expected_tokens: Iterable[str]) -> bool:
    if not candidate:
        return False
    cand_bytes = candidate.encode("utf-8")
    for exp in expected_tokens:
        if exp and hmac.compare_digest(cand_bytes, exp.encode("utf-8")):
            return True
    return False


def verify_websocket_auth(ws: WebSocket) -> tuple[bool, int, str]:
    """校验 WebSocket 握手的 Origin 与会话令牌。返回 (ok, close_code, reason)。"""
    origin = ws.headers.get("origin")
    req_host = ws.headers.get("host")
    if origin and not is_trusted_origin(origin, req_host):
        return False, 1008, "Untrusted Origin"

    has_trusted_origin = bool(origin and is_trusted_origin(origin, req_host))
    sec_fetch_site = (ws.headers.get("sec-fetch-site") or "").strip().lower()
    if sec_fetch_site == "cross-site" and not has_trusted_origin:
        return False, 1008, "Cross-site WebSocket blocked"

    expected = resolve_expected_api_tokens()
    if not expected:
        return True, 1000, ""

    candidate = extract_request_token(
        headers=ws.headers,
        query_params=ws.query_params,
        cookies=ws.cookies,
    )
    if not verify_token_constant_time(candidate, expected):
        return False, 1008, "Unauthorized"
    return True, 1000, ""


class SecurityAuthMiddleware(BaseHTTPMiddleware):
    """全站安全中间件：跨站拦截 + 远端管理面隔离 + 令牌鉴权。"""

    async def dispatch(self, request: Request, call_next):
        path = request.url.path
        method = request.method.upper()

        # Gateway OpenAI/Anthropic 协议面自带独立 Bearer Token 体系，允许外部 CLI / SDK 接入
        if path.startswith("/gateway/v1/"):
            return await call_next(request)

        # 共创画布沙盒预览端点（GET/HEAD 携带 256-bit 只读能力令牌）：
        # iframe 运行在 opaque origin（无 allow-same-origin），子资源请求会带 Origin: null
        # 与 Sec-Fetch-Site: cross-site 且无法附带全局 API Token，由路由内校验 64 位随机能力令牌放行。
        if method in ("GET", "HEAD") and _CANVAS_PREVIEW_RE.match(path):
            return await call_next(request)

        # 1) 浏览器 Origin 严格校验（拦截恶意网页跨站探测/劫持 127.0.0.1）
        req_host = request.headers.get("host")
        origin = request.headers.get("origin")
        if origin and not is_trusted_origin(origin, req_host):
            return JSONResponse(
                status_code=403,
                content={"detail": "Forbidden: untrusted Origin"},
            )

        # 2) Sec-Fetch-Site: cross-site 拦截未授权跨站请求
        # 注意：Chromium / WebView2 下 localhost:1420 → 127.0.0.1:8002 及
        # tauri.localhost → 127.0.0.1:8001 均属不同站点，浏览器会附带
        # Sec-Fetch-Site: cross-site，但同时携带不可伪造的受信任 Origin（或 GET/HEAD
        # 图片/媒体请求携带受信任 Referer）；此类本地受信任壳请求应放行并继续走令牌鉴权。
        sec_fetch_site = (request.headers.get("sec-fetch-site") or "").strip().lower()
        has_trusted_origin = bool(origin and is_trusted_origin(origin, req_host))
        referer = request.headers.get("referer")
        has_trusted_get_referer = bool(
            method in ("GET", "HEAD") and referer and is_trusted_origin(referer, req_host)
        )
        if sec_fetch_site == "cross-site" and not (
            method == "OPTIONS"
            or has_trusted_origin
            or has_trusted_get_referer
            or _OAUTH_CALLBACK_RE.match(path)
            or path in ("/health", "/healthz", "/readyz")
            or is_static_frontend_request(path, method)
        ):
            return JSONResponse(
                status_code=403,
                content={"detail": "Forbidden: cross-site request blocked"},
            )

        # 3) 真实远端非回环 IP 禁止访问高危本机控制/敏感导出接口
        client_host = request.client.host if request.client else None
        if is_loopback_ip(client_host) is False and is_loopback_only_admin_path(path):
            return JSONResponse(
                status_code=403,
                content={"detail": "Forbidden: admin endpoint is restricted to loopback"},
            )

        # 3b) 自主协作外部 Agent 临时本地桥接端点：
        # 严格仅限本机真实回环访问（拒绝非回环或未知来源），跳过全局 LIURUYAN_API_TOKEN 校验，
        # 由路由内强校验 per-(run, member) 256-bit 临时令牌。
        if _COLLAB_BRIDGE_RE.match(path):
            if is_loopback_ip(client_host) is not True:
                return JSONResponse(
                    status_code=403,
                    content={"detail": "Forbidden: collab bridge is loopback-only"},
                )
            return await call_next(request)

        # 4) 会话令牌校验（Tauri 生产包 / 启动.bat / 远程 0.0.0.0 强制生效）
        expected = resolve_expected_api_tokens()
        if expected and not is_auth_exempt_path(path, method):
            candidate = extract_request_token(
                headers=request.headers,
                query_params=request.query_params,
                cookies=request.cookies,
            )
            if not verify_token_constant_time(candidate, expected):
                return JSONResponse(
                    status_code=401,
                    content={"detail": "Unauthorized: missing or invalid API token"},
                )

        return await call_next(request)


# ── 前端远程登录门禁路由 (/auth/*) ─────────────────────────────────────

auth_router = APIRouter(prefix="/auth", tags=["auth"])


class AuthSessionPayload(BaseModel):
    token: str


@auth_router.get("/status")
async def auth_status(request: Request) -> dict:
    expected = resolve_expected_api_tokens()
    if not expected:
        return {"auth_required": False, "authenticated": True}
    candidate = extract_request_token(
        headers=request.headers,
        query_params=request.query_params,
        cookies=request.cookies,
    )
    return {
        "auth_required": True,
        "authenticated": verify_token_constant_time(candidate, expected),
    }


@auth_router.post("/session")
async def create_auth_session(payload: AuthSessionPayload, response: Response) -> dict:
    expected = resolve_expected_api_tokens()
    if expected and not verify_token_constant_time(payload.token.strip(), expected):
        raise HTTPException(status_code=401, detail="Invalid API token")
    if expected:
        response.set_cookie(
            key=AUTH_COOKIE_NAME,
            value=payload.token.strip(),
            httponly=True,
            samesite="strict",
            path="/",
        )
    return {"ok": True}


@auth_router.post("/logout")
async def clear_auth_session(response: Response) -> dict:
    response.delete_cookie(key=AUTH_COOKIE_NAME, path="/")
    return {"ok": True}


__all__ = [
    "AUTH_COOKIE_NAME",
    "AUTH_HEADER_NAME",
    "SecurityAuthMiddleware",
    "auth_router",
    "extract_request_token",
    "get_remote_auth_token_path",
    "is_loopback_ip",
    "is_loopback_only_admin_path",
    "is_remote_mode_active",
    "is_trusted_origin",
    "load_or_create_remote_auth_token",
    "resolve_expected_api_tokens",
    "rotate_remote_auth_token",
    "verify_token_constant_time",
    "verify_websocket_auth",
]
