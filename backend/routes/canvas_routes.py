"""共创画布（Co-Creation Canvas）安全预览、不可变版本快照与会话资源路由。

提供四类能力：
1. 临时 HTML / SVG 沙盒预览（POST /canvas/ephemeral → GET/HEAD /canvas/ephemeral/{token}）：
   - 解决 Tauri 生产 CSP (`script-src 'self'`) 阻止 <iframe srcdoc> 内联脚本的问题；
   - iframe 使用 opaque origin (`sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"`，
     刻意不给 `allow-same-origin`)，隔离父源 / Tauri IPC / API Token，同时允许网页内标准导出下载。
2. 不可变版本快照与目录能力令牌预览（POST /sessions/{session_id}/canvas-token → GET/HEAD /canvas/files/{token}/{rel_path}）：
   - 每次通过 `canvas_present` 提交本地 HTML/SVG 时，把入口文件及安全相对依赖资源固化到
     `{thread_dir}/canvas_snapshots/revs/{snapshot_id}/`，后续覆盖原工作文件不会破坏 v1/v2；
   - 令牌置于路径前缀中，HTML 内部相对路径 `./style.css`、`./card_01.png`、`./app.js`
     即使在 opaque origin 沙盒内也能自动携带同一能力令牌无损解析；
   - 严格限定在会话 `/mnt/user-data/outputs`、已绑定 `workspace_path` 或专属快照目录内，
     拒绝路径穿越、隐藏/敏感文件（`.env` / `.git` / `*.key` 等）及非白名单后缀。
3. 内容寻址图片快照（GET/HEAD /sessions/{session_id}/canvas-snapshot/blob/{blob_name}）：
   - 本地多图卡片按 SHA-256 去重落盘于 `{thread_dir}/canvas_snapshots/blobs/{h[:2]}/{h}{ext}`，
     同名覆盖图片三次后，三个历史版本依然各自返回原始图片内容且重启不丢。
4. 会话资产直读与结构化引用解析（GET/HEAD /sessions/{session_id}/canvas-asset、POST /sessions/{session_id}/canvas-resolve-quote）。
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import mimetypes
import re
import secrets
import shutil
import sys
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any, Dict, Literal, Optional, Set, Tuple
from urllib.parse import quote, unquote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel

from backend import paths
from backend.session import get_session_manager as _default_get_session_manager

logger = logging.getLogger(__name__)
router = APIRouter(tags=["canvas"])

# ── 安全白名单与限制常量 ────────────────────────────────────────────────

_SESSION_ID_RE = re.compile(r"^[\w-]+$")
_SNAPSHOT_ID_RE = re.compile(r"^[\w-]+$")
_TOKEN_RE = re.compile(r"^[a-f0-9]{64}$")
_BLOB_NAME_RE = re.compile(r"^[a-f0-9]{64}\.[a-z0-9]{1,8}$")

MAX_EPHEMERAL_BYTES = 2 * 1024 * 1024  # 2 MB
MAX_EPHEMERAL_ENTRIES = 120
MAX_FILE_TOKENS = 240
TOKEN_TTL_SECONDS = 6 * 3600  # 6 小时

MAX_SNAPSHOT_ASSET_FILES = 48
MAX_SNAPSHOT_TOTAL_BYTES = 20 * 1024 * 1024  # 20 MB

ALLOWED_IMAGE_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".ico", ".avif",
})

ALLOWED_PREVIEW_EXTS = ALLOWED_IMAGE_EXTS | frozenset({
    ".html", ".htm", ".css", ".js", ".mjs", ".json", ".md", ".markdown", ".mdx", ".txt",
    ".woff", ".woff2", ".ttf", ".otf", ".mp4", ".webm", ".csv",
})

# 受控交付文件白名单（供 /canvas-file 下载/PDF预览 与 /canvas-resolve-file 桌面端系统打开）：
# 刻意排除可执行脚本与二进制（.exe/.msi/.bat/.cmd/.ps1/.vbs/.sh/.dll/.lnk 等）以及敏感凭据/数据库后缀。
ALLOWED_DELIVERY_EXTS = ALLOWED_PREVIEW_EXTS | frozenset({
    ".pdf",
    ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
    ".odt", ".ods", ".odp", ".rtf", ".epub",
    ".tsv", ".xml", ".yaml", ".yml", ".toml", ".log",
    ".zip", ".tar", ".gz", ".tgz", ".7z",
    ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac", ".mov", ".mkv", ".avi",
})

# 仅允许无脚本执行风险的静态媒体/文档在 /canvas-file 端点 inline 展示；
# HTML/SVG 等含脚本能力的文件强制走 attachment（在线预览必须走 opaque-origin /canvas/files/{token}/ 沙盒）。
_INLINE_SAFE_DELIVERY_EXTS = frozenset({
    ".pdf",
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".ico", ".avif",
    ".txt", ".md", ".markdown", ".mdx", ".csv", ".tsv", ".json", ".log",
    ".mp4", ".webm", ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac",
})

_BLOCKED_SUFFIXES = frozenset({
    ".env", ".pem", ".key", ".p12", ".pfx", ".crt", ".cer", ".der",
    ".sqlite", ".sqlite3", ".db", ".kdbx", ".jks", ".keystore",
})

_HTML_REF_RE = re.compile(
    r"""(?:src|href|poster)\s*=\s*(?:"([^"]+)"|'([^']+)')|url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)""",
    re.IGNORECASE,
)
_HTML_SRCSET_RE = re.compile(
    r"""\bsrcset\s*=\s*(?:"([^"]+)"|'([^']+)')""",
    re.IGNORECASE,
)
_CSS_IMPORT_RE = re.compile(
    r"""@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)')\s*\)?""",
    re.IGNORECASE,
)
_JS_MODULE_REF_RE = re.compile(
    r"""(?:\b(?:import|export)\b[^;\n]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(?:"([^"]+)"|'([^']+)')""",
)
_INLINE_SCRIPT_RE = re.compile(
    r"""<script\b[^>]*>([\s\S]*?)</script>""",
    re.IGNORECASE,
)

# 沙盒 HTML/SVG 独立 CSP：允许内联脚本/样式与外链字体/CDN，但禁止被任意第三方站点嵌套
SANDBOX_HTML_CSP = (
    "default-src 'self' data: blob: https: http:; "
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https: http: data: blob:; "
    "style-src 'self' 'unsafe-inline' https: http: data: blob:; "
    "img-src 'self' data: blob: https: http:; "
    "font-src 'self' data: blob: https: http:; "
    "media-src 'self' data: blob: https: http:; "
    "connect-src 'self' https: http: data: blob:; "
    "object-src 'none'; "
    "frame-ancestors 'self' tauri://localhost http://tauri.localhost https://tauri.localhost "
    "http://localhost:* http://127.0.0.1:*"
)

_MIME_OVERRIDES: Dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".md": "text/markdown; charset=utf-8",
    ".markdown": "text/markdown; charset=utf-8",
    ".mdx": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".tsv": "text/tab-separated-values; charset=utf-8",
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".zip": "application/zip",
    ".avif": "image/avif",
}


def _build_content_disposition(disposition: str, filename: str) -> str:
    """构造兼容中文文件名的 RFC 5987 Content-Disposition 响应头。"""
    clean_name = (filename or "download").replace("\r", "").replace("\n", "").replace('"', "_")
    ascii_fallback = "".join(ch if 32 <= ord(ch) < 127 and ch not in ('\\', ';') else "_" for ch in clean_name).strip(" ._")
    if not ascii_fallback:
        ascii_fallback = "download"
    utf8_quoted = quote(clean_name, safe="")
    return f'{disposition}; filename="{ascii_fallback}"; filename*=UTF-8\'\'{utf8_quoted}'

# ── 进程内有界能力令牌仓库 ──────────────────────────────────────────────

_STORE_LOCK = threading.Lock()
_EPHEMERAL_STORE: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
_FILE_ROOT_STORE: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
_FILE_ROOT_INDEX: Dict[Tuple[str, str, str], str] = {}


def _get_session_manager():
    m = sys.modules.get("backend.main")
    if m is not None and hasattr(m, "get_session_manager"):
        return m.get_session_manager()
    return _default_get_session_manager()


def _prune_locked(now: float) -> None:
    expired_eph = [
        tok for tok, entry in _EPHEMERAL_STORE.items()
        if entry["expires_at"] <= now
    ]
    for tok in expired_eph:
        _EPHEMERAL_STORE.pop(tok, None)

    expired_file = [
        tok for tok, entry in _FILE_ROOT_STORE.items()
        if entry["expires_at"] <= now
    ]
    for tok in expired_file:
        entry = _FILE_ROOT_STORE.pop(tok, None)
        if entry:
            idx_key = (entry["session_id"], entry["root_kind"], str(entry["root"]))
            if _FILE_ROOT_INDEX.get(idx_key) == tok:
                _FILE_ROOT_INDEX.pop(idx_key, None)


def _wrap_svg_document(svg_markup: str, title: str = "SVG Preview") -> str:
    safe_title = (title or "SVG Preview").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    return (
        "<!doctype html>\n"
        "<html lang=\"zh-CN\">\n<head>\n"
        "<meta charset=\"utf-8\" />\n"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n"
        f"<title>{safe_title}</title>\n"
        "<style>\n"
        "  html, body { margin: 0; padding: 0; width: 100%; height: 100%; "
        "background: #f8f7f4; display: flex; align-items: center; justify-content: center; "
        "overflow: auto; font-family: system-ui, -apple-system, sans-serif; }\n"
        "  .svg-stage { padding: 24px; max-width: 100%; max-height: 100%; box-sizing: border-box; "
        "display: flex; align-items: center; justify-content: center; }\n"
        "  .svg-stage > svg { max-width: 100%; height: auto; display: block; }\n"
        "</style>\n</head>\n<body>\n"
        f"<div class=\"svg-stage\">{svg_markup}</div>\n"
        "</body>\n</html>"
    )


def create_ephemeral_preview(
    content: str,
    fmt: str = "html",
    title: str = "",
    session_id: str = "",
) -> str:
    """写入临时预览缓存并返回 64 位 hex 能力令牌。"""
    if not isinstance(content, str):
        raise ValueError("content must be a string")
    raw_bytes = content.encode("utf-8")
    if len(raw_bytes) > MAX_EPHEMERAL_BYTES:
        raise ValueError(f"content exceeds max size ({MAX_EPHEMERAL_BYTES} bytes)")

    norm_fmt = "svg" if str(fmt or "").strip().lower() == "svg" else "html"
    rendered = content
    stripped_low = content.lstrip().lower()
    if norm_fmt == "svg" and not (stripped_low.startswith("<!doctype") or stripped_low.startswith("<html")):
        rendered = _wrap_svg_document(content, title or "SVG Preview")

    token = secrets.token_hex(32)
    now = time.time()
    with _STORE_LOCK:
        _prune_locked(now)
        while len(_EPHEMERAL_STORE) >= MAX_EPHEMERAL_ENTRIES:
            _EPHEMERAL_STORE.popitem(last=False)
        _EPHEMERAL_STORE[token] = {
            "html": rendered,
            "format": norm_fmt,
            "title": title[:120] if title else "",
            "session_id": session_id or "",
            "created_at": now,
            "expires_at": now + TOKEN_TTL_SECONDS,
        }
    return token


def get_ephemeral_preview(token: str) -> Optional[Dict[str, Any]]:
    if not token or not _TOKEN_RE.fullmatch(token):
        return None
    now = time.time()
    with _STORE_LOCK:
        _prune_locked(now)
        entry = _EPHEMERAL_STORE.get(token)
        if not entry:
            return None
        _EPHEMERAL_STORE.move_to_end(token)
        return dict(entry)


def issue_file_root_token(root: Path, *, session_id: str, root_kind: str) -> str:
    """为受信任目录签发只读 256-bit 能力令牌（同会话同根目录自动复用未过期令牌）。"""
    resolved_root = root.resolve()
    now = time.time()
    idx_key = (session_id, root_kind, str(resolved_root))
    with _STORE_LOCK:
        _prune_locked(now)
        existing = _FILE_ROOT_INDEX.get(idx_key)
        if existing and existing in _FILE_ROOT_STORE:
            entry = _FILE_ROOT_STORE[existing]
            entry["expires_at"] = now + TOKEN_TTL_SECONDS
            _FILE_ROOT_STORE.move_to_end(existing)
            return existing

        while len(_FILE_ROOT_STORE) >= MAX_FILE_TOKENS:
            old_tok, old_entry = _FILE_ROOT_STORE.popitem(last=False)
            old_idx = (old_entry["session_id"], old_entry["root_kind"], str(old_entry["root"]))
            if _FILE_ROOT_INDEX.get(old_idx) == old_tok:
                _FILE_ROOT_INDEX.pop(old_idx, None)

        token = secrets.token_hex(32)
        _FILE_ROOT_STORE[token] = {
            "root": resolved_root,
            "session_id": session_id,
            "root_kind": root_kind,
            "created_at": now,
            "expires_at": now + TOKEN_TTL_SECONDS,
        }
        _FILE_ROOT_INDEX[idx_key] = token
        return token


def lookup_file_root_token(token: str) -> Optional[Dict[str, Any]]:
    if not token or not _TOKEN_RE.fullmatch(token):
        return None
    now = time.time()
    with _STORE_LOCK:
        _prune_locked(now)
        entry = _FILE_ROOT_STORE.get(token)
        if not entry:
            return None
        _FILE_ROOT_STORE.move_to_end(token)
        return dict(entry)


def clear_canvas_stores_for_test() -> None:
    """仅供单元测试清空进程内缓存。"""
    with _STORE_LOCK:
        _EPHEMERAL_STORE.clear()
        _FILE_ROOT_STORE.clear()
        _FILE_ROOT_INDEX.clear()


# ── 安全路径解析与不可变快照落盘 ────────────────────────────────────────


def is_sensitive_relative_path(rel: Path) -> bool:
    """拦截隐藏文件/目录（.env / .git / .ssh 等）与凭据/密钥/数据库后缀。"""
    parts = rel.parts
    if not parts:
        return True
    for part in parts:
        if not part or part in (".", ".."):
            return True
        if part.startswith("."):
            return True
        if any(ord(ch) < 32 for ch in part):
            return True
    name_low = parts[-1].lower()
    if name_low == ".env" or name_low.startswith(".env."):
        return True
    suffix = Path(name_low).suffix.lower()
    if suffix in _BLOCKED_SUFFIXES:
        return True
    return False


def _resolve_default_workspace_root() -> Optional[Path]:
    """当会话未显式绑定自定义 workspace_path 时，解析默认工作区根目录（与 WorkspaceBar / lry_workspace 一致）。"""
    try:
        proj = paths.legacy_project_root().resolve()
        if proj.exists() and proj.is_dir():
            return proj
    except OSError:
        return None
    return None


def resolve_session_acp_cwd_roots(session: Any) -> list[Path]:
    """解析会话在默认工作区模式下已记录的 ACP 本地 cwd 目录（仅作只读预览兜底）。"""
    raw_ws_path = str(getattr(session, "workspace_path", None) or "").strip()
    if raw_ws_path:
        return []
    metadata = getattr(session, "metadata", None)
    if not isinstance(metadata, dict):
        return []
    bindings = metadata.get("acp_bindings")
    if not isinstance(bindings, dict):
        return []

    agent_ids: list[str] = []
    for raw_aid in (
        getattr(session, "agent_id", None),
        getattr(session, "owner_id", None),
        *(getattr(session, "participants", None) or ()),
    ):
        aid = str(raw_aid or "").strip()
        if aid and aid not in agent_ids:
            agent_ids.append(aid)

    roots: list[Path] = []
    seen: Set[str] = set()
    for aid in agent_ids:
        entry = bindings.get(aid)
        if not isinstance(entry, dict):
            continue
        raw_cwd = str(entry.get("cwd") or "").strip()
        if not raw_cwd or "://" in raw_cwd or raw_cwd.startswith("\\\\"):
            continue
        try:
            cand = Path(raw_cwd).expanduser().resolve()
            if cand.exists() and cand.is_dir():
                key = str(cand).lower()
                if key not in seen:
                    seen.add(key)
                    roots.append(cand)
        except OSError:
            continue
    return roots


async def resolve_session_preview_roots(
    session_id: str,
) -> Tuple[Any, Optional[Path], Optional[Path], Optional[Path]]:
    """返回 (session, outputs_root, virtual_workspace_root, bound_workspace_root)。"""
    if not session_id or not _SESSION_ID_RE.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="invalid session_id")

    session = await _get_session_manager().get_session(session_id)
    if not session or session.id != session_id:
        raise HTTPException(status_code=404, detail="session not found")

    outputs_root: Optional[Path] = None
    virtual_ws_root: Optional[Path] = None
    agent_id = getattr(session, "agent_id", None) or getattr(session, "owner_id", None)
    if agent_id:
        try:
            from liuruyan.sandbox import from_context, from_virtual

            ctx = from_context(
                user_id="local",
                agent_id=str(agent_id),
                session_id=session.id,
                base=paths.data_dir(),
            )
            outputs_root = from_virtual("/mnt/user-data/outputs", ctx).resolve()
            virtual_ws_root = from_virtual("/mnt/user-data/workspace", ctx).resolve()
        except Exception:
            outputs_root = None
            virtual_ws_root = None

    raw_ws_path = str(getattr(session, "workspace_path", None) or "").strip()
    bound_ws_root: Optional[Path] = None
    if hasattr(session, "get_workspace_directory"):
        ws_dir = session.get_workspace_directory()
        if ws_dir:
            try:
                bound_ws_root = Path(ws_dir).resolve()
            except OSError:
                bound_ws_root = None
    # 会话未显式指定外部 workspace_path（即处于默认工作区模式，WorkspaceBar 显示默认项目目录）时，
    # 回退到默认工作区根目录；若用户显式绑定了远程/失效路径，绝不越权回退。
    if bound_ws_root is None and not raw_ws_path:
        bound_ws_root = _resolve_default_workspace_root()

    return session, outputs_root, virtual_ws_root, bound_ws_root


async def resolve_session_snapshot_root(session_id: str) -> Path:
    """解析该会话专属的不可变画布快照根目录（独立于 /mnt/user-data/outputs，避免与工作文件冲突）。"""
    session, outputs_root, _, _ = await resolve_session_preview_roots(session_id)
    if outputs_root is not None:
        return (outputs_root.parent / "canvas_snapshots").resolve()
    agent_id = str(getattr(session, "agent_id", None) or getattr(session, "owner_id", None) or "shared")
    return (paths.data_dir() / "users" / "local" / "agents" / agent_id / "threads" / session.id / "canvas_snapshots").resolve()


def _match_inside_root(candidate: Path, root: Optional[Path]) -> Optional[Path]:
    if root is None:
        return None
    try:
        resolved = candidate.resolve()
        rel = resolved.relative_to(root.resolve())
    except (ValueError, OSError):
        return None
    if is_sensitive_relative_path(rel):
        return None
    return rel


def resolve_session_acp_image_roots(session: Any) -> list[Path]:
    """解析会话所涉 ACP Antigravity 角色专属的 `brain/` 产物目录（仅限图片只读预览，绝不触碰凭据或日志）。"""
    agent_ids: list[str] = []
    for raw_aid in (
        getattr(session, "agent_id", None),
        getattr(session, "owner_id", None),
        *(getattr(session, "participants", None) or ()),
    ):
        aid = str(raw_aid or "").strip()
        if aid and aid not in agent_ids:
            agent_ids.append(aid)

    if not agent_ids:
        return []

    try:
        from backend.acp.runtime.accounts import resolve_effective_account_profile
        from backend.acp.runtime.roles import get_acp_role_meta
    except Exception:
        return []

    roots: list[Path] = []
    seen: Set[str] = set()
    for aid in agent_ids:
        try:
            meta = get_acp_role_meta(aid)
        except Exception:
            meta = None
        if not isinstance(meta, dict):
            continue
        rt = meta.get("runtime")
        if not isinstance(rt, dict) or rt.get("engine") != "antigravity":
            continue
        prof = resolve_effective_account_profile("antigravity", rt.get("account_id"))
        base_gemini = (
            Path.home() / ".gemini"
            if (prof.is_default or prof.gemini_dir is None)
            else prof.gemini_dir
        )
        for sub in ("antigravity-cli", "antigravity"):
            cand = base_gemini / sub / "brain"
            try:
                if cand.is_dir():
                    resolved = cand.resolve()
                    key = str(resolved).lower()
                    if key not in seen:
                        seen.add(key)
                        roots.append(resolved)
            except OSError:
                continue
    return roots


def snapshot_blob_from_file(src_file: Path, snapshot_root: Path) -> Tuple[str, Path]:
    """把图片按 SHA-256 去重固化为不可变快照 blob，返回 (blob_name, dest_path)。"""
    ext = src_file.suffix.lower()
    if ext not in ALLOWED_IMAGE_EXTS:
        raise ValueError(f"unsupported snapshot image extension: {ext or '(none)'}")
    data = src_file.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    blob_name = f"{digest}{ext}"
    dest = snapshot_root / "blobs" / digest[:2] / blob_name
    if not dest.is_file():
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(dest.suffix + f".{secrets.token_hex(4)}.tmp")
        tmp.write_bytes(data)
        tmp.replace(dest)
    return blob_name, dest


def compute_root_binding(root: Path) -> str:
    """为受信任根目录生成稳定绑定指纹，用于在工作区解绑/换绑时阻断误定位。"""
    return hashlib.sha256(str(root.resolve()).encode("utf-8")).hexdigest()[:16]


def _extract_srcset_refs(srcset_val: str) -> list[str]:
    out: list[str] = []
    for part in srcset_val.split(","):
        candidate = part.strip()
        if not candidate:
            continue
        url_token = candidate.split(None, 1)[0].strip()
        if url_token:
            out.append(url_token)
    return out


def _extract_js_module_refs(text: str) -> list[str]:
    refs: list[str] = []
    for m in _JS_MODULE_REF_RE.finditer(text):
        val = next((g for g in m.groups() if g), "")
        if val:
            refs.append(val.strip())
    return refs


def _extract_local_refs(text: str, *, ext: str = ".html") -> list[str]:
    refs: list[str] = []
    if ext in (".js", ".mjs"):
        refs.extend(_extract_js_module_refs(text))
        return refs

    for m in _HTML_REF_RE.finditer(text):
        val = next((g for g in m.groups() if g), "")
        if val:
            refs.append(val.strip())
    if ext in (".html", ".htm", ".svg"):
        for m in _HTML_SRCSET_RE.finditer(text):
            val = next((g for g in m.groups() if g), "")
            if val:
                refs.extend(_extract_srcset_refs(val))
        for m in _INLINE_SCRIPT_RE.finditer(text):
            script_body = m.group(1) or ""
            if script_body:
                refs.extend(_extract_js_module_refs(script_body))
    if ext == ".css":
        for m in _CSS_IMPORT_RE.finditer(text):
            val = next((g for g in m.groups() if g), "")
            if val:
                refs.append(val.strip())
    return refs


def _is_relative_local_ref(raw_ref: str) -> bool:
    cleaned = raw_ref.strip()
    if not cleaned:
        return False
    low = cleaned.lower()
    if low.startswith(("http://", "https://", "data:", "blob:", "mailto:", "tel:", "javascript:", "#", "//", "/")):
        return False
    return True


def snapshot_html_revision_from_file(
    src_file: Path,
    matched_root: Path,
    rel_posix: str,
    snapshot_root: Path,
    snapshot_id: str,
) -> Tuple[Path, list[str]]:
    """固化本地 HTML/SVG 入口文件及其安全本地相对依赖资产（含 JS 静态模块与 srcset）到不可变版本快照目录。"""
    if not _SNAPSHOT_ID_RE.fullmatch(snapshot_id):
        raise ValueError("invalid snapshot_id")

    rev_root = (snapshot_root / "revs" / snapshot_id).resolve()
    rev_root.mkdir(parents=True, exist_ok=True)

    entry_dest = rev_root / Path(rel_posix)
    entry_dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src_file, entry_dest)

    # 递归抓取 HTML/SVG / CSS / JS(ESM) 本地相对资源依赖（图片/srcset/样式/模块脚本/字体）
    total_bytes = entry_dest.stat().st_size if entry_dest.is_file() else 0
    copied_rels: Set[str] = {rel_posix}
    warnings: list[str] = []
    cap_warned = False
    queue: list[Tuple[Path, int]] = [(src_file, 0)]

    while queue:
        cur_file, depth = queue.pop(0)
        if depth > 4:
            continue
        ext = cur_file.suffix.lower()
        if ext not in (".html", ".htm", ".svg", ".css", ".js", ".mjs"):
            continue
        try:
            text = cur_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue

        for raw_ref in _extract_local_refs(text, ext=ext):
            if not _is_relative_local_ref(raw_ref):
                continue
            ref_clean = unquote(raw_ref.split("?", 1)[0].split("#", 1)[0]).strip()
            if not ref_clean:
                continue
            cand = (cur_file.parent / ref_clean).resolve()
            rel = _match_inside_root(cand, matched_root)
            if rel is None:
                continue
            if cand.suffix.lower() not in ALLOWED_PREVIEW_EXTS or not cand.is_file():
                continue
            cand_rel_posix = rel.as_posix()
            if cand_rel_posix in copied_rels:
                continue
            if len(copied_rels) >= MAX_SNAPSHOT_ASSET_FILES:
                if not cap_warned:
                    warnings.append(f"snapshot asset file limit ({MAX_SNAPSHOT_ASSET_FILES}) reached; some local assets were not copied")
                    cap_warned = True
                break
            try:
                sz = cand.stat().st_size
            except OSError:
                continue
            if total_bytes + sz > MAX_SNAPSHOT_TOTAL_BYTES:
                if not cap_warned:
                    warnings.append(f"snapshot total byte limit ({MAX_SNAPSHOT_TOTAL_BYTES}) reached; some local assets were not copied")
                    cap_warned = True
                continue
            dest_asset = rev_root / rel
            dest_asset.parent.mkdir(parents=True, exist_ok=True)
            try:
                shutil.copy2(cand, dest_asset)
            except OSError:
                continue
            copied_rels.add(cand_rel_posix)
            total_bytes += sz
            if cand.suffix.lower() in (".css", ".html", ".htm", ".svg", ".js", ".mjs"):
                queue.append((cand, depth + 1))

    return rev_root, warnings


def snapshot_inline_revision(
    content: str,
    fmt: str,
    title: str,
    snapshot_root: Path,
    snapshot_id: str,
) -> Tuple[Path, str]:
    """把内联 HTML/SVG 源码也落盘为不可变版本快照，重启后无需依赖内存缓存即可恢复。"""
    if not _SNAPSHOT_ID_RE.fullmatch(snapshot_id):
        raise ValueError("invalid snapshot_id")
    norm_fmt = "svg" if str(fmt or "").strip().lower() == "svg" else "html"
    rendered = content
    stripped_low = content.lstrip().lower()
    if norm_fmt == "svg" and not (stripped_low.startswith("<!doctype") or stripped_low.startswith("<html")):
        rendered = _wrap_svg_document(content, title or "SVG Preview")

    rev_root = (snapshot_root / "revs" / snapshot_id).resolve()
    rev_root.mkdir(parents=True, exist_ok=True)
    entry_name = "index.html"
    (rev_root / entry_name).write_text(rendered, encoding="utf-8")
    return rev_root, entry_name


async def resolve_safe_file_in_bound_root(
    session_id: str,
    source_root: str,
    source_rel_path: str,
    *,
    source_binding: Optional[str] = None,
    allowed_exts: frozenset[str] = ALLOWED_PREVIEW_EXTS,
    must_exist: bool = True,
) -> Tuple[Optional[Path], Optional[str]]:
    """严格按作品原始来源目录（source_root + source_rel_path + source_binding）定位文件。

    绝不跨目录回落猜测同名文件；原工作区解绑、换绑或文件已删除时返回 (None, reason)。
    """
    cleaned_rel = (source_rel_path or "").strip()
    if cleaned_rel.startswith("sandbox:"):
        cleaned_rel = cleaned_rel[len("sandbox:"):]
    if cleaned_rel.startswith("/mnt/user-data/outputs/"):
        cleaned_rel = cleaned_rel[len("/mnt/user-data/outputs/"):]
    elif cleaned_rel.startswith("/mnt/user-data/workspace/"):
        cleaned_rel = cleaned_rel[len("/mnt/user-data/workspace/"):]
    cleaned_rel = cleaned_rel.replace("\\", "/").lstrip("/")
    if not cleaned_rel or ":" in cleaned_rel or any(ord(ch) < 32 for ch in cleaned_rel):
        return None, "invalid_source_rel_path"

    _, outputs_root, virtual_ws_root, bound_ws_root = await resolve_session_preview_roots(session_id)
    root_map: Dict[str, Optional[Path]] = {
        "outputs": outputs_root,
        "workspace": bound_ws_root,
        "virtual_workspace": virtual_ws_root,
    }
    target_root = root_map.get(source_root)
    if target_root is None:
        return None, f"source_root_unavailable:{source_root}"

    if source_binding:
        if compute_root_binding(target_root) != source_binding:
            return None, "source_workspace_rebound"

    cand = target_root / Path(cleaned_rel)
    rel = _match_inside_root(cand, target_root)
    if rel is None:
        return None, "source_path_forbidden"

    resolved = cand.resolve()
    if resolved.suffix.lower() not in allowed_exts:
        return None, "unsupported_file_type"
    if must_exist and not resolved.is_file():
        return None, "source_file_missing"
    return resolved, None


async def resolve_safe_session_file(
    session_id: str,
    raw_path: str,
    *,
    allowed_exts: frozenset[str] = ALLOWED_PREVIEW_EXTS,
    must_exist: bool = True,
) -> Tuple[Path, str, Path, str]:
    """将虚拟路径 / 相对路径 / 绝对路径严格收敛到会话允许的预览目录内。

    返回 (resolved_file_path, root_kind, matched_root, rel_posix)。
    """
    cleaned = (raw_path or "").strip()
    if not cleaned or any(ord(ch) < 32 for ch in cleaned):
        raise HTTPException(status_code=403, detail="invalid file path")

    if cleaned.startswith("sandbox:"):
        cleaned = cleaned[len("sandbox:"):]

    session, outputs_root, virtual_ws_root, bound_ws_root = await resolve_session_preview_roots(session_id)

    matched: Optional[Tuple[Path, str, Path, Path]] = None

    # 1) 显式虚拟路径前缀
    if cleaned.startswith("/mnt/user-data/outputs/"):
        rel_str = cleaned[len("/mnt/user-data/outputs/"):].lstrip("/")
        if outputs_root is not None:
            cand = outputs_root / Path(rel_str)
            rel = _match_inside_root(cand, outputs_root)
            if rel is not None:
                matched = (cand.resolve(), "outputs", outputs_root, rel)
    elif cleaned.startswith("/mnt/user-data/workspace/"):
        rel_str = cleaned[len("/mnt/user-data/workspace/"):].lstrip("/")
        if virtual_ws_root is not None:
            cand = virtual_ws_root / Path(rel_str)
            rel = _match_inside_root(cand, virtual_ws_root)
            if rel is not None:
                matched = (cand.resolve(), "virtual_workspace", virtual_ws_root, rel)
    else:
        # 2) 绝对路径（必须在任一受信任根目录内）或相对路径（依次匹配 outputs / bound workspace / virtual workspace）
        p = Path(cleaned)
        if p.is_absolute():
            for kind, root in (
                ("outputs", outputs_root),
                ("workspace", bound_ws_root),
                ("virtual_workspace", virtual_ws_root),
            ):
                rel = _match_inside_root(p, root)
                if rel is not None and root is not None:
                    matched = (p.resolve(), kind, root, rel)
                    break
            # 2a) 默认工作区模式下若 ACP 绑定记录的本地 cwd 与默认项目根不同（如打包运行目录差异），允许按受控规则只读预览
            if matched is None:
                for acp_cwd in resolve_session_acp_cwd_roots(session):
                    rel = _match_inside_root(p, acp_cwd)
                    if rel is not None:
                        matched = (p.resolve(), "workspace", acp_cwd, rel)
                        break
            # 2b) ACP Antigravity 生图原生产物目录（仅放行图片后缀，严格拦截隐藏目录与非图片文件）
            if matched is None and p.suffix.lower() in (allowed_exts & ALLOWED_IMAGE_EXTS):
                acp_roots = await asyncio.to_thread(resolve_session_acp_image_roots, session)
                for brain_root in acp_roots:
                    rel = _match_inside_root(p, brain_root)
                    if rel is not None:
                        matched = (p.resolve(), "acp_artifact", brain_root, rel)
                        break
        else:
            if ":" in cleaned:
                raise HTTPException(status_code=403, detail="invalid relative path")
            rel_norm = cleaned.replace("\\", "/").lstrip("/")
            candidates: list[Tuple[str, Optional[Path]]] = [
                ("outputs", outputs_root),
                ("workspace", bound_ws_root),
                ("virtual_workspace", virtual_ws_root),
            ]
            fallback_match: Optional[Tuple[Path, str, Path, Path]] = None
            for kind, root in candidates:
                if root is None:
                    continue
                cand = root / Path(rel_norm)
                rel = _match_inside_root(cand, root)
                if rel is None:
                    continue
                resolved = cand.resolve()
                if resolved.is_file():
                    matched = (resolved, kind, root, rel)
                    break
                if fallback_match is None:
                    fallback_match = (resolved, kind, root, rel)
            if matched is None:
                matched = fallback_match

    if matched is None:
        raise HTTPException(status_code=403, detail="path outside allowed session preview roots")

    resolved_file, root_kind, matched_root, rel_path = matched
    suffix = resolved_file.suffix.lower()
    if suffix not in allowed_exts:
        raise HTTPException(status_code=403, detail=f"unsupported preview file type: {suffix or '(none)'}")
    if must_exist and not resolved_file.is_file():
        raise HTTPException(status_code=404, detail="preview file not found")

    return resolved_file, root_kind, matched_root, rel_path.as_posix()


def _resolve_mime(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in _MIME_OVERRIDES:
        return _MIME_OVERRIDES[ext]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


# ── HTTP 端点 ───────────────────────────────────────────────────────────


class EphemeralPreviewRequest(BaseModel):
    content: str
    format: Literal["html", "svg"] = "html"
    title: Optional[str] = None
    session_id: Optional[str] = None


@router.post("/canvas/ephemeral")
async def post_canvas_ephemeral(req: EphemeralPreviewRequest):
    try:
        token = create_ephemeral_preview(
            req.content,
            fmt=req.format,
            title=req.title or "",
            session_id=req.session_id or "",
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "token": token,
        "preview_url": f"/canvas/ephemeral/{token}",
    }


@router.api_route("/canvas/ephemeral/{token}", methods=["GET", "HEAD"])
async def get_canvas_ephemeral(token: str):
    entry = get_ephemeral_preview(token)
    if not entry:
        raise HTTPException(status_code=404, detail="ephemeral preview not found or expired")
    return HTMLResponse(
        content=entry["html"],
        status_code=200,
        headers={
            "Content-Security-Policy": SANDBOX_HTML_CSP,
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
        },
    )


class SessionCanvasTokenRequest(BaseModel):
    root: Optional[Literal["outputs", "workspace", "virtual_workspace"]] = None
    file_path: Optional[str] = None
    snapshot_id: Optional[str] = None
    snapshot_entry: Optional[str] = None


@router.post("/sessions/{session_id}/canvas-token")
async def post_session_canvas_token(session_id: str, req: SessionCanvasTokenRequest):
    # 1) 优先恢复不可变版本快照（即使原工作文件已被后续版本覆盖，仍精准回到该历史版本）
    if req.snapshot_id:
        if not _SNAPSHOT_ID_RE.fullmatch(req.snapshot_id):
            raise HTTPException(status_code=400, detail="invalid snapshot_id")
        snapshot_root = await resolve_session_snapshot_root(session_id)
        rev_root = (snapshot_root / "revs" / req.snapshot_id).resolve()
        if not rev_root.is_dir():
            raise HTTPException(status_code=404, detail="canvas revision snapshot not found")
        entry_rel = (req.snapshot_entry or "index.html").strip().lstrip("/").replace("\\", "/")
        cand = (rev_root / Path(entry_rel)).resolve()
        rel = _match_inside_root(cand, rev_root)
        if rel is None or not cand.is_file():
            raise HTTPException(status_code=404, detail="canvas revision entry not found")
        token = issue_file_root_token(
            rev_root,
            session_id=session_id,
            root_kind=f"snapshot:{req.snapshot_id}",
        )
        rel_posix = rel.as_posix()
        return {
            "token": token,
            "root_kind": "snapshot",
            "snapshot_id": req.snapshot_id,
            "base_url": f"/canvas/files/{token}",
            "entry_url": f"/canvas/files/{token}/{rel_posix}",
            "rel_path": rel_posix,
        }

    # 2) 指定实时工作文件
    if req.file_path:
        _, root_kind, matched_root, rel_posix = await resolve_safe_session_file(
            session_id,
            req.file_path,
            allowed_exts=ALLOWED_PREVIEW_EXTS,
            must_exist=True,
        )
        token = issue_file_root_token(matched_root, session_id=session_id, root_kind=root_kind)
        return {
            "token": token,
            "root_kind": root_kind,
            "base_url": f"/canvas/files/{token}",
            "entry_url": f"/canvas/files/{token}/{rel_posix}",
            "rel_path": rel_posix,
        }

    _, outputs_root, virtual_ws_root, bound_ws_root = await resolve_session_preview_roots(session_id)
    target_kind = req.root or "outputs"
    root_map = {
        "outputs": outputs_root,
        "workspace": bound_ws_root,
        "virtual_workspace": virtual_ws_root,
    }
    target_root = root_map.get(target_kind)
    if target_root is None:
        raise HTTPException(status_code=404, detail=f"session root '{target_kind}' is not available")
    token = issue_file_root_token(target_root, session_id=session_id, root_kind=target_kind)
    return {
        "token": token,
        "root_kind": target_kind,
        "base_url": f"/canvas/files/{token}",
    }


@router.api_route("/canvas/files/{token}/{rel_path:path}", methods=["GET", "HEAD"])
async def get_canvas_file(token: str, rel_path: str, request: Request):
    entry = lookup_file_root_token(token)
    if not entry:
        raise HTTPException(status_code=404, detail="canvas preview token not found or expired")

    cleaned = (rel_path or "").strip().lstrip("/")
    if not cleaned or any(ord(ch) < 32 for ch in cleaned) or "\\" in cleaned:
        raise HTTPException(status_code=403, detail="invalid preview path")

    root: Path = entry["root"]
    candidate = root / Path(cleaned)
    rel = _match_inside_root(candidate, root)
    if rel is None:
        raise HTTPException(status_code=403, detail="forbidden preview path")

    resolved = candidate.resolve()
    suffix = resolved.suffix.lower()
    if suffix not in ALLOWED_PREVIEW_EXTS:
        raise HTTPException(status_code=403, detail=f"unsupported preview file type: {suffix or '(none)'}")
    if not resolved.is_file():
        raise HTTPException(status_code=404, detail="preview file not found")

    headers = {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Vary": "Origin",
    }
    if suffix in (".html", ".htm", ".svg"):
        headers["Content-Security-Policy"] = SANDBOX_HTML_CSP

    # 仅在已通过 256-bit 能力令牌校验的沙盒预览文件路由上，针对不透明源沙盒 iframe
    # 发出的无凭据 CORS 请求（如 <script type="module"> / ES Module import，携带 Origin: null）
    # 返回无凭据 Access-Control-Allow-Origin: *；不触碰全局 CORS、不放开普通业务 API、不附带 Allow-Credentials。
    if (request.headers.get("origin") or "").strip().lower() == "null":
        headers["Access-Control-Allow-Origin"] = "*"

    return FileResponse(resolved, media_type=_resolve_mime(resolved), headers=headers)


@router.api_route("/sessions/{session_id}/canvas-snapshot/blob/{blob_name}", methods=["GET", "HEAD"])
async def get_session_canvas_snapshot_blob(session_id: str, blob_name: str):
    """按 SHA-256 不可变内容寻址返回会话图集历史快照图片。"""
    if not _BLOB_NAME_RE.fullmatch(blob_name or ""):
        raise HTTPException(status_code=400, detail="invalid snapshot blob name")
    ext = Path(blob_name).suffix.lower()
    if ext not in ALLOWED_IMAGE_EXTS:
        raise HTTPException(status_code=403, detail="unsupported snapshot image format")

    snapshot_root = await resolve_session_snapshot_root(session_id)
    blob_path = (snapshot_root / "blobs" / blob_name[:2] / blob_name).resolve()
    try:
        blob_path.relative_to((snapshot_root / "blobs").resolve())
    except ValueError as exc:
        raise HTTPException(status_code=403, detail="invalid snapshot blob path") from exc
    if not blob_path.is_file():
        raise HTTPException(status_code=404, detail="snapshot blob not found")

    return FileResponse(
        blob_path,
        media_type=_resolve_mime(blob_path),
        headers={
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, max-age=31536000, immutable",
        },
    )


@router.api_route("/sessions/{session_id}/canvas-asset", methods=["GET", "HEAD"])
async def get_session_canvas_asset(session_id: str, path: str):
    """以常规鉴权方式回吐会话 outputs 或绑定工作区内的图片/静态预览资产。"""
    resolved, _, _, _ = await resolve_safe_session_file(
        session_id,
        path,
        allowed_exts=ALLOWED_PREVIEW_EXTS,
        must_exist=True,
    )
    headers = {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
    }
    if resolved.suffix.lower() in (".html", ".htm", ".svg"):
        headers["Content-Security-Policy"] = SANDBOX_HTML_CSP
    return FileResponse(resolved, media_type=_resolve_mime(resolved), headers=headers)


@router.api_route("/sessions/{session_id}/canvas-file", methods=["GET", "HEAD"])
async def get_session_canvas_file(session_id: str, path: str, download: bool = False):
    """受控交付文件端点（支持 PDF/Office/ZIP/文档等下载或安全 inline 打开，HTML/SVG 强制 attachment 防同源执行）。"""
    resolved, _, _, _ = await resolve_safe_session_file(
        session_id,
        path,
        allowed_exts=ALLOWED_DELIVERY_EXTS,
        must_exist=True,
    )
    suffix = resolved.suffix.lower()
    disposition = "attachment" if (download or suffix not in _INLINE_SAFE_DELIVERY_EXTS) else "inline"
    headers = {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
        "Content-Disposition": _build_content_disposition(disposition, resolved.name),
    }
    return FileResponse(resolved, media_type=_resolve_mime(resolved), headers=headers)


class SessionCanvasResolveFileRequest(BaseModel):
    path: str


@router.post("/sessions/{session_id}/canvas-resolve-file")
async def post_session_canvas_resolve_file(session_id: str, req: SessionCanvasResolveFileRequest):
    """校验并解析会话交付文件（兼容虚拟路径 /mnt/user-data/... 与本地路径），返回真实路径与受控下载/预览地址。"""
    resolved, root_kind, _, rel_posix = await resolve_safe_session_file(
        session_id,
        req.path,
        allowed_exts=ALLOWED_DELIVERY_EXTS,
        must_exist=True,
    )
    suffix = resolved.suffix.lower()
    try:
        size_bytes = resolved.stat().st_size
    except OSError:
        size_bytes = 0
    encoded_path = quote(req.path, safe="")
    inline_safe = suffix in _INLINE_SAFE_DELIVERY_EXTS
    return {
        "exists": True,
        "local_path": str(resolved),
        "root_kind": root_kind,
        "rel_path": rel_posix,
        "file_name": resolved.name,
        "mime_type": _resolve_mime(resolved),
        "size_bytes": size_bytes,
        "inline_safe": inline_safe,
        "can_canvas_preview": suffix in ALLOWED_PREVIEW_EXTS,
        "download_url": f"/sessions/{quote(session_id, safe='')}/canvas-file?path={encoded_path}&download=1",
        "inline_url": (
            f"/sessions/{quote(session_id, safe='')}/canvas-file?path={encoded_path}"
            if inline_safe
            else None
        ),
    }


class CanvasQuoteResolveRequest(BaseModel):
    artifact_id: str
    version_id: str
    kind: Literal["gallery", "html", "web", "markdown"]
    title: Optional[str] = None
    producer_id: Optional[str] = None
    producer_name: Optional[str] = None
    source_message_id: Optional[str] = None
    image_id: Optional[str] = None
    image_index: Optional[int] = None
    image_title: Optional[str] = None
    asset_path: Optional[str] = None
    file_path: Optional[str] = None
    source_root: Optional[Literal["outputs", "workspace", "virtual_workspace"]] = None
    source_rel_path: Optional[str] = None
    source_binding: Optional[str] = None
    snapshot_id: Optional[str] = None
    snapshot_entry: Optional[str] = None
    snapshot_blob: Optional[str] = None
    url: Optional[str] = None
    viewport: Optional[str] = None


@router.post("/sessions/{session_id}/canvas-resolve-quote")
async def post_session_canvas_resolve_quote(session_id: str, req: CanvasQuoteResolveRequest):
    """解析结构化画布引用对应的真实快照与可编辑工作路径，供模型精准定位修改对象。

    当携带 `source_root`（outputs / workspace / virtual_workspace）时严格锁定原始目录，
    绝不因另一目录存在同名文件而静默串台；若原目录已解绑或文件缺失则显式返回不可用原因。
    """
    snapshot_root = await resolve_session_snapshot_root(session_id)
    resolved_snapshot_path: Optional[str] = None
    resolved_editable_path: Optional[str] = None
    snapshot_exists = False
    editable_available = False
    editable_unavailable_reason: Optional[str] = None

    if req.snapshot_blob and _BLOB_NAME_RE.fullmatch(req.snapshot_blob):
        cand = (snapshot_root / "blobs" / req.snapshot_blob[:2] / req.snapshot_blob).resolve()
        if cand.is_file():
            resolved_snapshot_path = str(cand)
            snapshot_exists = True
    elif req.snapshot_id and _SNAPSHOT_ID_RE.fullmatch(req.snapshot_id):
        rev_root = (snapshot_root / "revs" / req.snapshot_id).resolve()
        entry = (req.snapshot_entry or "index.html").strip().lstrip("/").replace("\\", "/")
        cand = (rev_root / Path(entry)).resolve()
        rel = _match_inside_root(cand, rev_root)
        if rel is not None and cand.is_file():
            resolved_snapshot_path = str(cand)
            snapshot_exists = True

    raw_editable = req.file_path or req.asset_path
    if req.source_root:
        rel_candidate = req.source_rel_path or raw_editable or ""
        if rel_candidate:
            bound_file, reason = await resolve_safe_file_in_bound_root(
                session_id,
                req.source_root,
                rel_candidate,
                source_binding=req.source_binding,
                allowed_exts=ALLOWED_PREVIEW_EXTS,
                must_exist=True,
            )
            if bound_file is not None:
                resolved_editable_path = str(bound_file)
                editable_available = True
            else:
                editable_unavailable_reason = reason
    elif raw_editable:
        try:
            real_file, _, _, _ = await resolve_safe_session_file(
                session_id,
                raw_editable,
                allowed_exts=ALLOWED_PREVIEW_EXTS,
                must_exist=False,
            )
            resolved_editable_path = str(real_file)
            editable_available = real_file.is_file()
            if not editable_available:
                editable_unavailable_reason = "source_file_missing"
        except HTTPException:
            resolved_editable_path = None
            editable_unavailable_reason = "source_path_forbidden"

    return {
        "artifact_id": req.artifact_id,
        "version_id": req.version_id,
        "kind": req.kind,
        "title": req.title,
        "producer_id": req.producer_id,
        "producer_name": req.producer_name,
        "source_message_id": req.source_message_id,
        "image_id": req.image_id,
        "image_index": req.image_index,
        "image_title": req.image_title,
        "source_root": req.source_root,
        "source_rel_path": req.source_rel_path,
        "source_binding": req.source_binding,
        "editable_path": raw_editable,
        "resolved_editable_path": resolved_editable_path,
        "editable_available": editable_available,
        "editable_unavailable_reason": editable_unavailable_reason,
        "snapshot_id": req.snapshot_id,
        "snapshot_blob": req.snapshot_blob,
        "resolved_snapshot_path": resolved_snapshot_path,
        "snapshot_exists": snapshot_exists,
        "url": req.url,
        "viewport": req.viewport,
    }
