"""Google Antigravity 算力账号适配器实现。

通过 Google OAuth2 PKCE 授权接入，自动获取/刷新 Google 访问令牌，
并提供 Antigravity 43 款 Gemini 系列模型的原生高速调用通道。
"""
import asyncio
import base64
import hashlib
import json
import logging
import os
import platform as _py_platform
import re
import secrets
import struct
import time
from typing import Any, AsyncGenerator, AsyncIterator, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlencode, urlparse

import httpx

from .base import (
    BaseAccountAdapter,
    TRANSIENT_TRANSPORT_RETRY_DELAYS,
    format_transport_error,
    is_timeout_transport_error,
    is_transient_transport_error,
)

logger = logging.getLogger(__name__)

# Google OAuth Client 凭证：内置默认值保证开箱即用，允许环境变量覆盖
DEFAULT_GOOGLE_CLIENT_ID = os.getenv(
    "GOOGLE_ANTIGRAVITY_CLIENT_ID",
    "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
).strip()
DEFAULT_GOOGLE_CLIENT_SECRET = os.getenv(
    "GOOGLE_ANTIGRAVITY_CLIENT_SECRET",
    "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",
).strip()
DEFAULT_GOOGLE_REDIRECT_URI = "http://localhost:8085/callback"

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo"
GOOGLE_GENAI_BASE = "https://generativelanguage.googleapis.com/v1beta"

# 官方 Antigravity 权限集合（与 Google 官方 IDE 一致）
GOOGLE_SCOPES = [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
]

# Google 官方跳过 thoughtSignature 校验的哨兵值（用于老历史缺失签名或跨模型切换回放）。
# 严禁使用真实会话抓取的签名常量——Google 服务端会解密该签名并将原会话的思考内容注入当前上下文。
SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator"
DEFAULT_FALLBACK_THOUGHT_SIGNATURE = SKIP_THOUGHT_SIGNATURE_VALIDATOR

# 端点熔断与冷却机制：记录异常端点的冷却截止时间戳，避免永久锁定某节点，支持自动重新探活
_ENDPOINT_COOLDOWNS: Dict[str, float] = {}  # endpoint -> cooldown_expire_timestamp
_DEFAULT_COOLDOWN_SECONDS: float = 300.0     # 5 分钟常规网络/鉴权异常避让期
_QUOTA_429_COOLDOWN_SECONDS: float = 30.0    # 30 秒 429 配额限流避让期（短周期退避，避免瞬时并发限流导致节点被长期锁定）

# Google Antigravity 官方 Hub 出站 User-Agent 基线（需匹配 Hub 指纹才能解锁 Gemini 4 系列正式目录与调用权限）
DEFAULT_ANTIGRAVITY_HUB_VERSION = "2.33.0"
ANTIGRAVITY_CL = os.getenv("GOOGLE_ANTIGRAVITY_CL", "1023160026")
_SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?$")
_PLACEHOLDER_PROJECT_IDS = frozenset({"", "aicode-consumers", "bamboo-precept-lgxtn"})
_BANNED_REASONS = frozenset({
    "ACCOUNT_DISABLED",
    "ACCOUNT_SUSPENDED",
    "ACCOUNT_BANNED",
    "USER_SUSPENDED",
    "ACCESS_REVOKED",
    "TOS_VIOLATION",
    "ABUSE_DETECTED",
    "INELIGIBLE_ACCOUNT",
})


def _extract_antigravity_version_from_pkg(pkg_data: Any) -> Optional[str]:
    """仅接受官方 Antigravity 本体 package.json 中的语义化版本号，避免误读 VS Code 内核版本。"""
    if not isinstance(pkg_data, dict):
        return None
    if str(pkg_data.get("name", "")).strip().lower() != "antigravity":
        return None
    ver = str(pkg_data.get("version", "")).strip()
    if ver and _SEMVER_RE.match(ver):
        return ver
    return None


def _read_asar_package_json(asar_path: str) -> Optional[Dict[str, Any]]:
    """按 Chromium Pickle 格式只读取 ASAR 头部索引和 package.json 字节切片，避免整包读入内存。"""
    try:
        with open(asar_path, "rb") as f:
            head = f.read(16)
            if len(head) < 16:
                return None
            _, header_pickle_size, _, header_json_len = struct.unpack("<4I", head)
            if header_json_len <= 0 or header_json_len > 16 * 1024 * 1024:
                return None
            if header_pickle_size < header_json_len + 8:
                return None
            hdr_bytes = f.read(header_json_len)
            if len(hdr_bytes) < header_json_len:
                return None
            hdr = json.loads(hdr_bytes.decode("utf-8"))
            pkg_meta = (hdr.get("files") or {}).get("package.json") if isinstance(hdr, dict) else None
            if not isinstance(pkg_meta, dict) or "offset" not in pkg_meta or "size" not in pkg_meta:
                return None
            offset = int(pkg_meta["offset"])
            size = int(pkg_meta["size"])
            if offset < 0 or size <= 0 or size > 1024 * 1024:
                return None
            # ASAR 数据区紧随 8 字节 Pickle 头部尺寸之后（已按 4 字节对齐）
            f.seek(8 + header_pickle_size + offset)
            pkg_bytes = f.read(size)
            if len(pkg_bytes) < size:
                return None
            parsed = json.loads(pkg_bytes.decode("utf-8"))
            return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def _default_antigravity_resource_roots() -> List[str]:
    """返回各操作系统下官方 Antigravity Desktop/Hub 的常见 resources 目录。"""
    sys_name = _py_platform.system().lower()
    candidates: List[str] = []
    if sys_name == "windows":
        local_app = os.getenv("LOCALAPPDATA", "")
        prog_files = os.getenv("ProgramFiles", "")
        if local_app:
            candidates.extend([
                os.path.join(local_app, "Programs", "antigravity", "resources"),
                os.path.join(local_app, "Programs", "Antigravity", "resources"),
            ])
        if prog_files:
            candidates.append(os.path.join(prog_files, "Antigravity", "resources"))
    elif sys_name == "darwin":
        candidates.append("/Applications/Antigravity.app/Contents/Resources")
    else:
        candidates.extend([
            "/usr/share/antigravity/resources",
            "/opt/Antigravity/resources",
            os.path.expanduser("~/.local/share/antigravity/resources"),
        ])

    deduped: List[str] = []
    seen = set()
    for p in candidates:
        norm = os.path.normcase(os.path.normpath(p))
        if norm not in seen:
            seen.add(norm)
            deduped.append(p)
    return deduped


def detect_local_antigravity_version(candidate_roots: Optional[Sequence[str]] = None) -> str:
    """优先读取环境变量，其次探测本机官方 Antigravity 版本，最后安全回退默认 Hub 基线。"""
    env_ver = os.getenv("GOOGLE_ANTIGRAVITY_VERSION", "").strip()
    if env_ver and _SEMVER_RE.match(env_ver):
        return env_ver

    roots = list(candidate_roots) if candidate_roots is not None else _default_antigravity_resource_roots()
    for root in roots:
        if not root:
            continue
        unpacked_pkg = os.path.join(root, "app", "package.json")
        if os.path.isfile(unpacked_pkg):
            try:
                with open(unpacked_pkg, "r", encoding="utf-8") as f:
                    ver = _extract_antigravity_version_from_pkg(json.load(f))
                if ver:
                    return ver
            except Exception:
                pass

        asar_path = os.path.join(root, "app.asar")
        if os.path.isfile(asar_path):
            ver = _extract_antigravity_version_from_pkg(_read_asar_package_json(asar_path))
            if ver:
                return ver

    return DEFAULT_ANTIGRAVITY_HUB_VERSION


def _detect_client_os_arch() -> Tuple[str, str, str]:
    """动态识别当前宿主机 OS 与架构，避免跨平台场景下硬编码为 windows/amd64。"""
    sys_name = _py_platform.system().lower()
    machine = _py_platform.machine().lower()
    if sys_name == "darwin":
        ua_os = "darwin"
    elif sys_name == "linux":
        ua_os = "linux"
    else:
        ua_os = "windows"
    ua_arch = "arm64" if machine in ("arm64", "aarch64") else "amd64"
    platform_enum = {
        ("darwin", "amd64"): "DARWIN_AMD64",
        ("darwin", "arm64"): "DARWIN_ARM64",
        ("linux", "amd64"): "LINUX_AMD64",
        ("linux", "arm64"): "LINUX_ARM64",
        ("windows", "amd64"): "WINDOWS_AMD64",
        ("windows", "arm64"): "WINDOWS_AMD64",
    }.get((ua_os, ua_arch), "WINDOWS_AMD64")
    return ua_os, ua_arch, platform_enum


ANTIGRAVITY_HUB_VERSION = detect_local_antigravity_version()
_OS_TYPE, _OS_ARCH, _CLIENT_PLATFORM = _detect_client_os_arch()
ANTIGRAVITY_USER_AGENT = (
    f"antigravity/hub/{ANTIGRAVITY_HUB_VERSION} "
    f"(aidev_client; os_type={_OS_TYPE}; arch={_OS_ARCH}; cl={ANTIGRAVITY_CL})"
)
ANTIGRAVITY_LOAD_USER_AGENT = (
    f"antigravity/{ANTIGRAVITY_HUB_VERSION} {_OS_TYPE}/{_OS_ARCH} google-api-nodejs-client/10.3.0"
)
ANTIGRAVITY_X_GOOG_API_CLIENT = "gl-node/22.21.1"


def build_oauth_headers() -> Dict[str, str]:
    """构造 Google OAuth2 /token 请求头，避免 httpx 暴露 python-httpx 默认 UA。"""
    return {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        "User-Agent": ANTIGRAVITY_LOAD_USER_AGENT,
    }


def build_userinfo_headers(access_token: str) -> Dict[str, str]:
    """构造 Google OAuth2 userinfo 请求头。"""
    return {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
        "User-Agent": ANTIGRAVITY_LOAD_USER_AGENT,
        "X-Goog-Api-Client": ANTIGRAVITY_X_GOOG_API_CLIENT,
    }


def build_load_code_assist_headers(access_token: str) -> Dict[str, str]:
    """构造 v1internal:loadCodeAssist 请求头（对齐官方 Node client + X-Goog-Api-Client 指纹）。"""
    return {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Accept": "*/*",
        "User-Agent": ANTIGRAVITY_LOAD_USER_AGENT,
        "X-Goog-Api-Client": ANTIGRAVITY_X_GOOG_API_CLIENT,
    }


def build_cloudcode_headers(
    access_token: str,
    *,
    accept: str = "*/*",
    model_name: Optional[str] = None,
) -> Dict[str, str]:
    """构造 CloudCode Hub 请求头（fetchAvailableModels / retrieveUserQuotaSummary / streamGenerateContent）。"""
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": "application/json",
        "Accept": accept,
        "User-Agent": ANTIGRAVITY_USER_AGENT,
    }
    if model_name and "claude" in model_name.lower():
        headers["anthropic-beta"] = (
            "claude-code-20250219,interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14"
        )
    return headers


def valid_cloudcode_project_id(raw: Any) -> str:
    """校验并过滤掉历史占位/公共 project_id（如 bamboo-precept-lgxtn、aicode-consumers）。"""
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip()
    if not cleaned or cleaned in _PLACEHOLDER_PROJECT_IDS:
        return ""
    return cleaned


def _extract_cloudcode_project_id(val: Any) -> str:
    """兼容字符串或嵌套字典格式的 cloudaicompanionProject 字段提取。"""
    if not val:
        return ""
    if isinstance(val, str):
        return valid_cloudcode_project_id(val)
    if isinstance(val, dict):
        for key in ("cloudaicompanionProject", "projectId", "project", "id", "value"):
            if key in val and val[key] is not None:
                hit = _extract_cloudcode_project_id(val[key])
                if hit:
                    return hit
    return ""


def _sanitize_validation_url(raw_url: Any) -> str:
    if not isinstance(raw_url, str):
        return ""
    url = raw_url.strip()
    if not url:
        return ""
    try:
        parsed = urlparse(url)
    except Exception:
        return ""
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return ""
    return url


def parse_cloudcode_error(status_code: int, raw_text: str = "") -> Dict[str, Any]:
    """统一分类 Google CloudCode 异常（TOS_VIOLATION / VALIDATION_REQUIRED / 401 / 429）。"""
    text = str(raw_text or "").strip()
    message = text or f"HTTP {status_code}"
    reason = ""
    err_status = ""
    validation_url = ""

    try:
        parsed = json.loads(text)
        err_obj = parsed.get("error") if isinstance(parsed, dict) else None
        if isinstance(err_obj, dict):
            if err_obj.get("message"):
                message = str(err_obj["message"])
            if isinstance(err_obj.get("status"), str):
                err_status = err_obj["status"].strip().upper()
            for det in (err_obj.get("details") or []):
                if not isinstance(det, dict):
                    continue
                if not reason and isinstance(det.get("reason"), str):
                    reason = det["reason"].strip().upper()
                if not validation_url:
                    meta = det.get("metadata") if isinstance(det.get("metadata"), dict) else {}
                    candidate = (
                        meta.get("validation_url")
                        or meta.get("appeal_url")
                        or meta.get("verification_url")
                        or ""
                    )
                    if not candidate and isinstance(det.get("links"), list):
                        for link in det["links"]:
                            if not isinstance(link, dict):
                                continue
                            u = str(link.get("url") or "")
                            ul = u.lower()
                            if (
                                ("accounts.google.com" in ul or "myaccount.google.com" in ul or "verify" in ul or "appeal" in ul or "challenge" in ul)
                                and "/docs/" not in ul
                                and "request-license" not in ul
                            ):
                                candidate = u
                                break
                    if candidate:
                        validation_url = _sanitize_validation_url(candidate)
    except Exception:
        pass

    lower_msg = message.lower()
    lower_raw = text.lower()
    is_tos = (
        reason in _BANNED_REASONS
        or "tos_violation" in lower_raw
        or "violation of terms of service" in lower_msg
        or "terms of service" in lower_msg
        or "account has been disabled" in lower_msg
        or "account has been suspended" in lower_msg
        or "account has been banned" in lower_msg
    )
    is_validation = (
        reason == "VALIDATION_REQUIRED"
        or bool(validation_url)
        or "validation_required" in lower_raw
        or "verify your account" in lower_msg
        or "verification required" in lower_msg
    )
    is_subscription = (
        reason == "SUBSCRIPTION_REQUIRED"
        or "subscription required" in lower_msg
        or "request-license" in lower_raw
        or "not licensed" in lower_msg
    )

    if is_validation and not is_tos:
        code = "VALIDATION_REQUIRED"
        human_msg = "Google 要求验证该账号身份，请完成账号验证后再重试"
        blocking = True
    elif is_tos:
        code = "TOS_VIOLATION"
        human_msg = "该账号已被 Google 停用 Antigravity 服务 (TOS_VIOLATION)，已自动暂停调度与查询"
        blocking = True
    elif is_subscription:
        code = "SUBSCRIPTION_REQUIRED"
        human_msg = "该账号暂无有效的 Antigravity 订阅或使用资格"
        blocking = True
    elif status_code == 401 or err_status == "UNAUTHENTICATED":
        code = "AT_EXPIRED"
        human_msg = "Access Token 已过期或失效 (HTTP 401)，请刷新或重新授权"
        blocking = False
    elif status_code == 429:
        code = "RATE_LIMITED"
        human_msg = "配额查询遭遇 Google 限流 (HTTP 429)"
        blocking = False
    else:
        code = "API_ERROR"
        compact = " ".join(message.split())[:160]
        human_msg = f"Google 配额接口返回错误 (HTTP {status_code}): {compact}"
        blocking = False

    return {
        "status_code": status_code,
        "error_code": code,
        "blocking": blocking,
        "error": human_msg,
        "validation_url": validation_url,
        "raw_reason": reason,
    }

# Google Antigravity 原生模型目录清单（严格与官方 Antigravity IDE 对齐）
# 包含 Gemini 4 Hydrogen (XHigh/High/Medium/Low/Sonar)、Gemini 3.x、Claude 4.6 及 GPT-OSS
ANTIGRAVITY_MODELS: List[Dict[str, Any]] = [
    # --- 0. Gemini 4 Hydrogen (XHigh, High, Medium, Low, Sonar) ---
    {"id": "gemini-4-hydrogen-xhigh", "name": "Gemini 4 Hydrogen (XHigh)", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-4-hydrogen-high", "name": "Gemini 4 Hydrogen (High)", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-4-hydrogen-medium", "name": "Gemini 4 Hydrogen (Medium)", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-4-hydrogen-low", "name": "Gemini 4 Hydrogen (Low)", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-4-hydrogen-sonar", "name": "Gemini 4 Hydrogen Sonar (轻量低耗)", "context_window": 1048576, "vision": True, "tools": True},

    # --- 0.1 Gemini 3.5 Flash-Lite - 快速解答 ---
    {"id": "gemini-3.5-flash-lite", "name": "Gemini 3.5 Flash-Lite", "context_window": 1048576, "vision": True, "tools": True},

    # --- 1. Gemini 3.8 Flash (High, Medium, Low) ---
    {"id": "gemini-3.8-flash-high", "name": "Gemini 3.8 Flash High", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-3.8-flash-medium", "name": "Gemini 3.8 Flash Medium", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-3.8-flash-low", "name": "Gemini 3.8 Flash Low", "context_window": 1048576, "vision": True, "tools": True},

    # --- 2. Gemini 3.7 Flash (High, Medium, Low) ---
    {"id": "gemini-3.7-flash-high", "name": "Gemini 3.7 Flash High", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-3.7-flash-medium", "name": "Gemini 3.7 Flash Medium", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-3.7-flash-low", "name": "Gemini 3.7 Flash Low", "context_window": 1048576, "vision": True, "tools": True},

    # --- 3. Gemini 3.6 Flash (High, Medium, Low) ---
    {"id": "gemini-3.6-flash-high", "name": "Gemini 3.6 Flash High", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-3.6-flash-medium", "name": "Gemini 3.6 Flash Medium", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-3.6-flash-low", "name": "Gemini 3.6 Flash Low", "context_window": 1048576, "vision": True, "tools": True},

    # --- 4. Gemini 3.1 Pro (官方仅提供 High 和 Low，严格无 Medium) ---
    {"id": "gemini-3.1-pro-high", "name": "Gemini 3.1 Pro High", "context_window": 1048576, "vision": True, "tools": True},
    {"id": "gemini-3.1-pro-low", "name": "Gemini 3.1 Pro Low", "context_window": 1048576, "vision": True, "tools": True},

    # --- 5. Claude Sonnet 4.6 (Thinking) ---
    {"id": "claude-sonnet-4-6", "name": "Claude Sonnet 4.6 (Thinking)", "context_window": 200000, "vision": True, "tools": True},

    # --- 6. Claude Opus 4.6 (Thinking) ---
    {"id": "claude-opus-4-6-thinking", "name": "Claude Opus 4.6 (Thinking)", "context_window": 200000, "vision": True, "tools": True},

    # --- 7. GPT-OSS 120B (Medium) ---
    {"id": "gpt-oss-120b-medium", "name": "GPT-OSS 120B (Medium)", "context_window": 131072, "vision": False, "tools": True},
]
ANTIGRAVITY_43_MODELS = ANTIGRAVITY_MODELS  # 兼容现有引用名称


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


_IMAGE_DROPPED_PLACEHOLDER = "[图片附件未能加载]"
_VIDEO_DROPPED_PLACEHOLDER = "[视频附件未能加载]"
_AUDIO_DROPPED_PLACEHOLDER = "[音频附件未能加载]"

# Gemini CloudCode 单请求 inlineData 限制约 20MB（base64 膨胀约 1.33x → 原始文件上限 15MB）
GEMINI_VIDEO_INLINE_MAX_BYTES = 15 * 1024 * 1024
GEMINI_NATIVE_VIDEO_MIMES = frozenset({
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/mpeg",
    "video/x-msvideo",
    "video/x-matroska",
    "video/x-flv",
    "video/x-ms-wmv",
    "video/3gpp",
})


def _inline_data(mime: str, data: str) -> Dict[str, Any]:
    """Gemini inlineData part 的唯一构造点。"""
    return {"inlineData": {"mimeType": mime or "image/png", "data": data}}


def _is_image_block(block: Any) -> bool:
    """判断消息块是否承载图片/文档/音视频负载（含各协议形态）。"""
    if not isinstance(block, dict):
        return False
    if block.get("type") in (
        "image", "image_url", "document", "image_ref",
        "video", "video_ref", "audio", "audio_ref", "input_audio",
    ):
        return True
    return "inlineData" in block or "inline_data" in block


def _placeholder_for_media_block(block: Any) -> str:
    if isinstance(block, dict):
        btype = block.get("type")
        if btype in ("video", "video_ref"):
            return _VIDEO_DROPPED_PLACEHOLDER
        if btype in ("audio", "audio_ref", "input_audio"):
            return _AUDIO_DROPPED_PLACEHOLDER
    return _IMAGE_DROPPED_PLACEHOLDER


def _extract_inline_data_from_block(block: Any) -> Optional[Dict[str, Any]]:
    """从消息块中提取 Gemini 协议所需的 inlineData (mimeType + base64 data)。

    兼容以下多种上游格式：
    1. Gemini 原生格式:
       - {"type": "inlineData", "inlineData": {"mimeType": "image/png", "data": "..."}}
       - {"inlineData": {"mimeType": "video/mp4", "data": "..."}}
       - {"inline_data": {"mime_type": "image/png", "data": "..."}}
    2. Anthropic / 柳如烟标准多模态块:
       - {"type": "image"|"document"|"audio"|"video", "source": {"type": "base64", "media_type": "...", "data": "..."}}
       - {"type": "video_ref", ...}（按需从本地附件/源路径读盘，受 15MB inline 上限保护）
    3. OpenAI vision / audio data URL 格式:
       - {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
       - {"type": "input_audio", "audio_url": "data:audio/mp4;base64,..."}
    """
    if not isinstance(block, dict):
        return None

    btype = block.get("type")

    # 1. Gemini 原生 inlineData / inline_data
    if "inlineData" in block and isinstance(block["inlineData"], dict):
        idat = block["inlineData"]
        if idat.get("data"):
            return _inline_data(idat.get("mimeType") or idat.get("mime_type") or "image/png", idat["data"])
    if "inline_data" in block and isinstance(block["inline_data"], dict):
        idat = block["inline_data"]
        if idat.get("data"):
            return _inline_data(idat.get("mime_type") or idat.get("mimeType") or "image/png", idat["data"])

    # 2. Anthropic / 柳如烟标准 image / document / audio / video block
    if btype in ("image", "document", "audio", "video"):
        default_mime = {
            "document": "application/pdf",
            "audio": "audio/mp4",
            "video": "video/mp4",
        }.get(btype, "image/png")
        src = block.get("source")
        if isinstance(src, dict) and src.get("type") == "base64" and src.get("data"):
            return _inline_data(src.get("media_type") or default_mime, src["data"])
        if block.get("data"):
            return _inline_data(
                block.get("media_type") or block.get("mime_type") or default_mime,
                block["data"],
            )

    # 2b. 轻量 video_ref → 按需从本地读盘直传 Gemini 原生 inlineData（<= 15MB）
    if btype == "video_ref":
        mime = str(block.get("media_type") or "video/mp4").lower()
        if mime not in GEMINI_NATIVE_VIDEO_MIMES:
            logger.debug("[GEMINI-VIDEO] unsupported video mime dropped: %s", mime)
            return None
        try:
            from backend.attachments import resolve_video_ref_path
            vpath = resolve_video_ref_path(block)
            if vpath is None or not vpath.is_file():
                logger.warning("[GEMINI-VIDEO] video_ref path unavailable: %s", block.get("video_id"))
                return None
            size = vpath.stat().st_size
            if size <= 0 or size > GEMINI_VIDEO_INLINE_MAX_BYTES:
                logger.info(
                    "[GEMINI-VIDEO] video_ref exceeds inline cap (%d > %d), skipped",
                    size, GEMINI_VIDEO_INLINE_MAX_BYTES,
                )
                return None
            raw = vpath.read_bytes()
            return _inline_data(mime, base64.b64encode(raw).decode("ascii"))
        except Exception as exc:
            logger.warning("[GEMINI-VIDEO] failed to read video_ref: %s", exc)
            return None

    # 3. OpenAI image_url / input_audio block（仅 data URL 可解析）
    if btype == "image_url":
        img_info = block.get("image_url")
        url = img_info.get("url", "") if isinstance(img_info, dict) else str(img_info or "")
        if url.startswith("data:"):
            header, _, data = url.partition(",")
            if ";" not in header:
                # 无 ";base64" 标记 → 载荷是 URL 编码文本，塞 inlineData 是错的
                logger.debug("[GEMINI-IMAGE] non-base64 data URL dropped (mime=%s)", header[5:])
                return None
            mime = header[5:].split(";", 1)[0] or "image/png"
            if data:
                return _inline_data(mime, data)
        elif url:
            logger.debug("[GEMINI-IMAGE] http(s) image URL not supported, dropped: %s", url[:120])
        return None

    if btype == "input_audio":
        url = str(block.get("audio_url") or "")
        if url.startswith("data:"):
            header, _, data = url.partition(",")
            if ";base64" in header.lower() and data:
                mime = header[5:].split(";", 1)[0] or "audio/mp4"
                return _inline_data(mime, data)
        return None

    return None


def _image_parts_from_block(block: Any) -> List[Dict[str, Any]]:
    """消息块 → Gemini parts。

    媒体块可解析则产出 inlineData；解析失败但确为媒体块时降级为文字占位符
    （模型知道"这里曾有附件"，而不是静默失明）；非媒体块返回空。
    """
    part = _extract_inline_data_from_block(block)
    if part:
        return [part]
    if _is_image_block(block):
        logger.debug(
            "[GEMINI-MEDIA] media block unresolvable, degraded to placeholder: type=%s",
            block.get("type") if isinstance(block, dict) else type(block).__name__,
        )
        return [{"text": _placeholder_for_media_block(block)}]
    return []


def _stringify_tool_content(content: Any) -> str:
    """functionResponse.result 的文本化。

    list 形态 content 里的媒体块绝不能跟着 json.dumps 进 result——否则 base64
    以"文本拷贝 + inlineData"双份进入请求体，请求暴涨且白烧 token。媒体块
    替换为占位符（真身由调用方另以 inlineData 附加），文本块直接拼接，其余
    结构原样 JSON 化。
    """
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out: List[str] = []
        for b in content:
            if isinstance(b, dict) and _is_image_block(b):
                out.append(_placeholder_for_media_block(b))
            elif isinstance(b, dict) and b.get("type") == "text":
                out.append(str(b.get("text") or ""))
            elif b is not None:
                try:
                    out.append(json.dumps(b, ensure_ascii=False))
                except Exception:
                    out.append(str(b))
        return "\n".join(p for p in out if p)
    try:
        return json.dumps(content, ensure_ascii=False)
    except Exception:
        return str(content)


def _detect_antigravity_proxy() -> Optional[str]:
    """智能检测网络代理配置（支持环境变量、系统注册表及本地常见代理客户端端口 Clash / Clash Verge / v2rayN 等）"""
    for env_k in ("HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "ALL_PROXY", "all_proxy"):
        val = os.getenv(env_k)
        if val:
            return val
    try:
        import urllib.request
        proxies = urllib.request.getproxies()
        sys_p = proxies.get("https") or proxies.get("http")
        if sys_p:
            return sys_p
    except Exception:
        pass
    import socket
    # 常用代理端口探测：7897 (Clash Verge Rev 默认), 7890 (Clash 经典), 10809 (v2rayN http)
    for port in (7897, 7890, 10809):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
                s.settimeout(0.1)
                if s.connect_ex(("127.0.0.1", port)) == 0:
                    return f"http://127.0.0.1:{port}"
        except Exception:
            pass
    return None


class GoogleAntigravityAdapter(BaseAccountAdapter):
    """Google Antigravity / Gemini 账号适配器"""

    provider_id = "google"
    display_name = "Google"
    sub_title = "Google Antigravity"
    author = "@masudranaxpert"
    icon = "google"

    def __init__(self, client_id: str = "", client_secret: str = ""):
        self.client_id = client_id or DEFAULT_GOOGLE_CLIENT_ID
        self.client_secret = client_secret or DEFAULT_GOOGLE_CLIENT_SECRET

    def generate_auth_params(self, redirect_uri: str = "") -> Dict[str, Any]:
        """生成符合 PKCE 标准的 Google OAuth2 授权链接及对应参数"""
        effective_redirect = redirect_uri or DEFAULT_GOOGLE_REDIRECT_URI
        verifier = _b64url(secrets.token_bytes(32))
        challenge = _b64url(hashlib.sha256(verifier.encode("utf-8")).digest())
        state = _b64url(secrets.token_bytes(32))

        params = {
            "client_id": self.client_id,
            "redirect_uri": effective_redirect,
            "response_type": "code",
            "scope": " ".join(GOOGLE_SCOPES),
            "access_type": "offline",
            "prompt": "consent",
            "include_granted_scopes": "true",
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
        auth_url = f"{GOOGLE_AUTH_URL}?{urlencode(params)}"
        return {
            "auth_url": auth_url,
            "state": state,
            "code_verifier": verifier,
            "redirect_uri": effective_redirect,
        }

    async def exchange_token(
        self,
        code: str,
        redirect_uri: str = "",
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        """使用授权码换取 access_token 与 refresh_token"""
        effective_redirect = redirect_uri or DEFAULT_GOOGLE_REDIRECT_URI
        payload: Dict[str, Any] = {
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "code": code,
            "grant_type": "authorization_code",
            "redirect_uri": effective_redirect,
        }
        if code_verifier:
            payload["code_verifier"] = code_verifier

        headers = build_oauth_headers()
        proxy = _detect_antigravity_proxy()
        async with httpx.AsyncClient(timeout=30.0, proxy=proxy, trust_env=True) as client:
            resp = await client.post(GOOGLE_TOKEN_URL, data=payload, headers=headers)
            if resp.status_code != 200:
                logger.error("[GoogleAntigravity] 换取 Token 失败: %s - %s", resp.status_code, resp.text)
                raise RuntimeError(f"Google Token 换取失败 ({resp.status_code}): {resp.text}")
            data = resp.json()
            # 计算过期时间绝对时间戳
            expires_in = data.get("expires_in", 3599)
            data["expires_at"] = time.time() + expires_in
            return data

    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        """通过 refresh_token 刷新 access_token"""
        payload = {
            "client_id": self.client_id,
            "client_secret": self.client_secret,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        }
        headers = build_oauth_headers()
        proxy = _detect_antigravity_proxy()
        async with httpx.AsyncClient(timeout=30.0, proxy=proxy, trust_env=True) as client:
            resp = await client.post(GOOGLE_TOKEN_URL, data=payload, headers=headers)
            if resp.status_code != 200:
                logger.error("[GoogleAntigravity] 刷新 Token 失败: %s - %s", resp.status_code, resp.text)
                raise RuntimeError(f"Google Token 刷新失败 ({resp.status_code}): {resp.text}")
            data = resp.json()
            expires_in = data.get("expires_in", 3599)
            data["expires_at"] = time.time() + expires_in
            return data

    async def resolve_project_id(
        self,
        access_token: str,
        cached_project_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """仅在本地未缓存有效 project_id 时调用一次 loadCodeAssist，避免反复触发资格校验。"""
        valid_cached = valid_cloudcode_project_id(cached_project_id)
        if valid_cached:
            return {"ok": True, "project_id": valid_cached, "from_cache": True}
        if not access_token:
            return {"ok": False, "project_id": "", "error_code": "AT_EXPIRED", "error": "缺少有效 access_token"}

        cloudcode_headers = build_load_code_assist_headers(access_token)
        assist_payload = {
            "metadata": {
                "ideType": "ANTIGRAVITY",
                "ideVersion": ANTIGRAVITY_HUB_VERSION,
                "platform": _CLIENT_PLATFORM,
                "pluginType": "GEMINI",
            },
        }
        proxy = _detect_antigravity_proxy()
        async with httpx.AsyncClient(timeout=15.0, proxy=proxy, trust_env=True) as client:
            try:
                cresp = await client.post(
                    "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
                    headers=cloudcode_headers,
                    json=assist_payload,
                )
                if cresp.status_code == 200:
                    cdata = cresp.json()
                    proj = _extract_cloudcode_project_id(
                        cdata.get("cloudaicompanionProject") if isinstance(cdata, dict) else None
                    )
                    return {"ok": True, "project_id": proj, "from_cache": False}
                parsed_err = parse_cloudcode_error(cresp.status_code, cresp.text)
                if parsed_err.get("blocking") or parsed_err.get("error_code") == "AT_EXPIRED":
                    return {"ok": False, "project_id": "", **parsed_err}
            except Exception as e:
                logger.debug("[GoogleAntigravity] loadCodeAssist 异常: %s", e)

        return {"ok": True, "project_id": "", "from_cache": False}

    async def fetch_user_info(self, access_token: str) -> Dict[str, Any]:
        """拉取 Google 账号基本信息与关联 CloudCode Project ID（禁止硬编码假项目 ID 兜底）"""
        headers = build_userinfo_headers(access_token)
        user_info = {
            "id": str(time.time()),
            "email": "google_user@gmail.com",
            "name": "Google User",
            "picture": "",
            "project_id": "",
        }
        proxy = _detect_antigravity_proxy()
        async with httpx.AsyncClient(timeout=15.0, proxy=proxy, trust_env=True) as client:
            try:
                resp = await client.get(GOOGLE_USERINFO_URL, headers=headers)
                if resp.status_code == 200:
                    info = resp.json()
                    user_info["id"] = info.get("id", str(time.time()))
                    user_info["email"] = info.get("email", "")
                    user_info["name"] = info.get("name", info.get("email", "Google User"))
                    user_info["picture"] = info.get("picture", "")
            except Exception as e:
                logger.warning("[GoogleAntigravity] 获取 Google userinfo 异常: %s", e)

        resolved = await self.resolve_project_id(access_token)
        if resolved.get("project_id"):
            user_info["project_id"] = resolved["project_id"]

        return user_info

    # 配额防风控安全缓存（按 account_id 索引；TTL 300 秒 / 5 分钟；强刷设 5 秒冷却）
    _quota_cache: Dict[str, Dict[str, Any]] = {}

    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        """返回 Antigravity 支持的原生思考分级模型列表（默认静态保底）"""
        return ANTIGRAVITY_MODELS

    async def fetch_recommended_models(
        self,
        access_token: str,
        project_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """从 Google 官方 v1internal:fetchAvailableModels 动态拉取 Recommended 模型列表。

        严格与 Antigravity 官方 IDE 保持一致：
        1. 优先提取 agentModelSorts 中标记为 Recommended 的模型分组；
        2. 结合 models 元数据，提取 displayName、maxTokens、supportedMimeTypes 等属性；
        3. 若网络或上游异常，平滑降级回本地预置 ANTIGRAVITY_MODELS。
        """
        if not access_token:
            return ANTIGRAVITY_MODELS

        headers = build_cloudcode_headers(access_token, accept="*/*")
        valid_pid = valid_cloudcode_project_id(project_id)
        body: Dict[str, Any] = {"project": valid_pid} if valid_pid else {}
        proxy = _detect_antigravity_proxy()

        endpoints = [
            "https://daily-cloudcode-pa.googleapis.com",
        ]

        raw_data = None
        async with httpx.AsyncClient(timeout=15.0, proxy=proxy, trust_env=True) as client:
            for ep in endpoints:
                try:
                    resp = await client.post(
                        f"{ep}/v1internal:fetchAvailableModels",
                        headers=headers,
                        json=body,
                    )
                    if resp.status_code == 200:
                        raw_data = resp.json()
                        break
                    else:
                        logger.warning("[GoogleAntigravity] %s 拉取模型失败: %s", ep, resp.status_code)
                except Exception as e:
                    logger.debug("[GoogleAntigravity] 端点 %s 拉取模型异常: %s", ep, e)

        if not raw_data or not isinstance(raw_data, dict):
            logger.info("[GoogleAntigravity] 未能拉取到云端模型，降级为默认预置模型列表")
            return ANTIGRAVITY_MODELS

        agent_sorts = raw_data.get("agentModelSorts", [])
        recommended_ids: List[str] = []

        # 1. 查找 Recommended 组
        for sort_item in agent_sorts:
            if str(sort_item.get("displayName", "")).strip().lower() == "recommended":
                for grp in sort_item.get("groups", []):
                    for mid in grp.get("modelIds", []):
                        if mid and mid not in recommended_ids:
                            recommended_ids.append(mid)

        # 2. 兜底：若没有明确 Recommended 标签，取第一组
        if not recommended_ids and agent_sorts:
            for grp in agent_sorts[0].get("groups", []):
                for mid in grp.get("modelIds", []):
                    if mid and mid not in recommended_ids:
                        recommended_ids.append(mid)

        if not recommended_ids:
            return ANTIGRAVITY_MODELS

        models_dict = raw_data.get("models", {})
        parsed_models: List[Dict[str, Any]] = []

        for mid in recommended_ids:
            meta = models_dict.get(mid, {}) if isinstance(models_dict, dict) else {}
            if mid.endswith("-disabled") or meta.get("disabled"):
                continue
            display_name = meta.get("displayName")
            if not display_name:
                display_name = mid.replace("-", " ").title()
                display_name = display_name.replace("Gpt", "GPT").replace("Oss", "OSS")

            max_tokens = meta.get("maxTokens") or 1048576
            supported_mimes = meta.get("supportedMimeTypes", {})
            has_vision = any(
                "image" in mime or "video" in mime for mime in supported_mimes
            ) if supported_mimes else True

            parsed_models.append({
                "id": mid,
                "name": display_name,
                "context_window": int(max_tokens),
                "vision": has_vision,
                "tools": True,
                "recommended": True,
            })

        # 补充推荐中未列出的官方可用模型（如 XHigh、低消耗 Sonar 与 3.5 Flash-Lite）
        hydrogen_entries = [
            {"id": "gemini-4-hydrogen-xhigh", "name": "Gemini 4 Hydrogen (XHigh)", "context_window": 1048576, "vision": True, "tools": True, "recommended": True},
            {"id": "gemini-4-hydrogen-high", "name": "Gemini 4 Hydrogen (High)", "context_window": 1048576, "vision": True, "tools": True, "recommended": True},
            {"id": "gemini-4-hydrogen-medium", "name": "Gemini 4 Hydrogen (Medium)", "context_window": 1048576, "vision": True, "tools": True, "recommended": True},
            {"id": "gemini-4-hydrogen-low", "name": "Gemini 4 Hydrogen (Low)", "context_window": 1048576, "vision": True, "tools": True, "recommended": True},
            {"id": "gemini-4-hydrogen-sonar", "name": "Gemini 4 Hydrogen Sonar (轻量低耗)", "context_window": 1048576, "vision": True, "tools": True, "recommended": True},
            {"id": "gemini-3.5-flash-lite", "name": "Gemini 3.5 Flash-Lite", "context_window": 1048576, "vision": True, "tools": True, "recommended": True},
        ]
        existing_ids = {m["id"] for m in parsed_models}
        prefix_entries = [m for m in hydrogen_entries if m["id"] not in existing_ids]
        parsed_models = prefix_entries + parsed_models

        logger.info(
            "[GoogleAntigravity] 成功从云端动态同步 %d 款 Recommended 模型: %s",
            len(parsed_models),
            [m["id"] for m in parsed_models],
        )
        return parsed_models

    async def test_connection(self, access_token: str) -> Dict[str, Any]:
        """测试 Token 连通性并测量网络往返延迟 (ms)"""
        t0 = time.time()
        user_info = await self.fetch_user_info(access_token)
        latency_ms = int((time.time() - t0) * 1000)
        return {
            "ok": True,
            "latency_ms": latency_ms,
            "email": user_info.get("email"),
            "project_id": user_info.get("project_id"),
            "model_count": len(ANTIGRAVITY_MODELS),
        }

    async def fetch_user_quota_summary(
        self,
        access_token: str,
        project_id: Optional[str] = None,
        force_refresh: bool = False,
        *,
        account_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """获取 Google Antigravity 配额概览（按 account_id 缓存 300s、5s 强刷冷却、异常熔断分类）"""
        clean_acct_id = str(account_id or "").strip()
        cache_key = (
            f"acct:{clean_acct_id}"
            if clean_acct_id
            else f"tok:{hashlib.md5(access_token.encode('utf-8')).hexdigest()}"
        )
        now = time.time()

        # 1. 命中缓存直接返回，避免频繁调用 Google 造成账号风控
        cached_entry = self._quota_cache.get(cache_key)
        if cached_entry and not force_refresh:
            if now < cached_entry.get("expires_at", 0):
                return {**cached_entry["data"], "cached": True}

        # 强刷最小间隔限制（至少 5 秒，防止暴力狂点触发 429）
        if cached_entry and force_refresh:
            last_fetch = cached_entry.get("fetched_at", 0)
            if now - last_fetch < 5.0:
                return {**cached_entry["data"], "cached": True, "rate_limited": True}

        headers = build_cloudcode_headers(access_token, accept="*/*")
        valid_pid = valid_cloudcode_project_id(project_id)
        body: Dict[str, Any] = {"project": valid_pid} if valid_pid else {}
        proxy = _detect_antigravity_proxy()

        endpoints = (
            "https://daily-cloudcode-pa.googleapis.com",
        )

        quota_data = None
        last_error_info: Optional[Dict[str, Any]] = None
        async with httpx.AsyncClient(timeout=15.0, proxy=proxy, trust_env=True) as client:
            for ep in endpoints:
                try:
                    resp = await client.post(
                        f"{ep}/v1internal:retrieveUserQuotaSummary",
                        headers=headers,
                        json=body,
                    )
                    if resp.status_code == 200:
                        quota_data = resp.json()
                        break
                    last_error_info = parse_cloudcode_error(resp.status_code, resp.text)
                    logger.warning(
                        "[GoogleAntigravity] 配额查询响应 %s (%s): %s",
                        resp.status_code,
                        last_error_info.get("error_code"),
                        resp.text[:200],
                    )
                    if last_error_info.get("blocking") or last_error_info.get("error_code") == "AT_EXPIRED":
                        # 遇到封禁 / 需验证 / Token 失效，清除该号本地缓存并立即透出给上层熔断
                        self._quota_cache.pop(cache_key, None)
                        return {"ok": False, **last_error_info, "groups": []}
                    if resp.status_code == 429:
                        if cached_entry:
                            return {
                                **cached_entry["data"],
                                "cached": True,
                                "rate_limited": True,
                                "status_code": 429,
                                "error_code": "RATE_LIMITED",
                                "warning": "429 限流，已展示最近一次缓存配额",
                            }
                        return {"ok": False, **last_error_info, "groups": []}
                except Exception as e:
                    logger.debug("[GoogleAntigravity] 端点 %s 查询配额异常: %s", ep, e)
                    last_error_info = {
                        "status_code": 0,
                        "error_code": "NETWORK_ERROR",
                        "blocking": False,
                        "error": f"连接 Google 配额服务失败: {e}",
                    }

        if not quota_data:
            if last_error_info:
                return {"ok": False, **last_error_info, "groups": []}
            if cached_entry:
                return {**cached_entry["data"], "cached": True}
            return {
                "ok": False,
                "error_code": "API_ERROR",
                "error": "未能从 Google 接口拉取到最新配额数据",
                "groups": [],
            }

        parsed = self._parse_quota_summary(quota_data)
        result = {
            "ok": True,
            "cached": False,
            "fetched_at": now,
            **parsed,
        }

        # 写入缓存：默认安全缓存 300 秒（5 分钟静默保护期）
        self._quota_cache[cache_key] = {
            "data": result,
            "fetched_at": now,
            "expires_at": now + 300.0,
        }
        return result

    @staticmethod
    def _parse_quota_summary(raw: Dict[str, Any]) -> Dict[str, Any]:
        """解析 Google 原始 retrieveUserQuotaSummary 响应为前端友好结构"""
        groups = raw.get("groups", [])
        parsed_groups = []
        gemini_info: Dict[str, Any] = {}
        claude_info: Dict[str, Any] = {}

        for g in groups:
            g_name = g.get("displayName", "")
            is_gemini = "gemini" in g_name.lower()
            buckets = []
            target_dict = gemini_info if is_gemini else claude_info

            for b in g.get("buckets", []):
                bid = b.get("bucketId", "")
                window = b.get("window", "")  # "weekly" or "5h"
                rem_frac = float(b.get("remainingFraction", 1.0))
                pct = max(0, min(100, round(rem_frac * 100)))
                reset_iso = b.get("resetTime", "")

                reset_in_desc = ""
                reset_formatted = ""
                if reset_iso:
                    try:
                        from datetime import datetime, timezone
                        iso_clean = reset_iso.replace("Z", "+00:00")
                        dt = datetime.fromisoformat(iso_clean)
                        diff_sec = int((dt - datetime.now(timezone.utc)).total_seconds())
                        local_dt = dt.astimezone()
                        reset_formatted = local_dt.strftime("%m/%d %H:%M")

                        if diff_sec > 0:
                            days = diff_sec // 86400
                            hours = (diff_sec % 86400) // 3600
                            mins = (diff_sec % 3600) // 60
                            if days > 0:
                                reset_in_desc = f"{days}d {hours}h"
                            elif hours > 0:
                                reset_in_desc = f"{hours}h {mins}m"
                            else:
                                reset_in_desc = f"{mins}m"
                        else:
                            reset_in_desc = "已重置"
                    except Exception:
                        pass

                bucket_parsed = {
                    "bucket_id": bid,
                    "display_name": b.get("displayName", ""),
                    "window": window,
                    "remaining_fraction": rem_frac,
                    "percentage": pct,
                    "reset_time": reset_iso,
                    "reset_in": reset_in_desc,
                    "reset_formatted": reset_formatted,
                    "description": b.get("description", ""),
                }
                buckets.append(bucket_parsed)

                if window == "5h" or "5h" in bid:
                    target_dict["five_hour"] = bucket_parsed
                elif window == "weekly" or "weekly" in bid:
                    target_dict["weekly"] = bucket_parsed

            parsed_groups.append({
                "display_name": g_name,
                "description": g.get("description", ""),
                "buckets": buckets,
            })

        return {
            "groups": parsed_groups,
            "gemini": gemini_info,
            "claude": claude_info,
            "raw": raw,
        }

    @classmethod
    def _convert_messages_to_contents(
        cls,
        messages: List[Dict[str, Any]],
        target_model: str = "",
    ) -> Tuple[str, List[Dict[str, Any]]]:
        """将 OpenAI / 柳如烟统一 messages 转换到 Gemini CloudCode 格式 (systemInstruction + contents)。"""
        # 建立 tool_call_id 到工具名的映射，供 tool role 构造 functionResponse 时关联
        # 兼容两种来源：1. OpenAI std 的 msg["tool_calls"]；2. Anthropic v3 content 里的 tool_use blocks
        id_to_name: Dict[str, str] = {}
        for msg in messages:
            for tc in msg.get("tool_calls") or []:
                tid = tc.get("id")
                fn = tc.get("function") or {}
                tname = fn.get("name") or tc.get("name")
                if tid and tname:
                    id_to_name[tid] = tname
            content = msg.get("content")
            if isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        tid = block.get("id")
                        tname = block.get("name")
                        if tid and tname:
                            id_to_name[tid] = tname

        system_instruction_text = ""
        contents: List[Dict[str, Any]] = []

        for msg in messages:
            role = msg.get("role", "user")
            content = msg.get("content", "")

            if role == "system":
                if isinstance(content, list):
                    s_text = "".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
                else:
                    s_text = str(content or "")
                system_instruction_text += (s_text + "\n")
            elif role in ("assistant", "model"):
                parts = []
                tool_calls = list(msg.get("tool_calls") or [])

                # 处理 content 是 block 数组的情况（Anthropic v3 格式）
                if isinstance(content, list):
                    for block in content:
                        if not isinstance(block, dict):
                            continue
                        btype = block.get("type")
                        if btype == "text" and block.get("text"):
                            parts.append({"text": block["text"]})
                        elif btype == "tool_use":
                            fn_name = block.get("name", "")
                            fn_args = block.get("input", {})
                            if isinstance(fn_args, str):
                                try:
                                    fn_args = json.loads(fn_args)
                                except Exception:
                                    fn_args = {"raw": fn_args}
                            # 仅读取本 block 自身携带的签名；缺失时暂不填充，统一交由文末“签名收敛”按 turn 兜底
                            sig = block.get("thought_signature") or block.get("thoughtSignature")
                            part_dict: Dict[str, Any] = {
                                "functionCall": {
                                    "name": fn_name,
                                    "args": fn_args or {},
                                },
                            }
                            if sig:
                                part_dict["thoughtSignature"] = sig
                            if "claude" in target_model.lower() and block.get("id"):
                                part_dict["functionCall"]["id"] = block["id"]
                            parts.append(part_dict)
                        else:
                            parts.extend(_image_parts_from_block(block))
                elif content:
                    parts.append({"text": str(content)})

                for tc in tool_calls:
                    fn = tc.get("function") or {}
                    fn_name = fn.get("name") or tc.get("name", "")
                    raw_args = fn.get("arguments") if "arguments" in fn else tc.get("arguments", {})
                    if isinstance(raw_args, str):
                        try:
                            fn_args = json.loads(raw_args)
                        except Exception:
                            fn_args = {"raw": raw_args}
                    else:
                        fn_args = raw_args or {}
                    # 仅读取本 tool_call 自身携带的签名；缺失交由文末“签名收敛”按 turn 兜底
                    sig = tc.get("thought_signature") or tc.get("thoughtSignature")
                    part_dict = {
                        "functionCall": {
                            "name": fn_name,
                            "args": fn_args or {},
                        },
                    }
                    if sig:
                        part_dict["thoughtSignature"] = sig
                    if "claude" in target_model.lower() and tc.get("id"):
                        part_dict["functionCall"]["id"] = tc["id"]
                    parts.append(part_dict)

                # 若本轮历史既无 functionCall / inlineData，又没有任何非空白文本（如旧版中断落盘的仅思考轮或 "\n"），
                # 用明确中断占位替代空白，避免向 Gemini 注入“工具后只回复空白即可结束”的上下文示范。
                has_structured_part = any(
                    isinstance(p, dict) and ("functionCall" in p or "inlineData" in p)
                    for p in parts
                )
                has_non_ws_text = any(
                    isinstance(p, dict) and "text" in p and str(p["text"]).strip()
                    for p in parts
                )
                if not parts or (not has_structured_part and not has_non_ws_text):
                    parts = [{"text": "[上轮响应中断，未生成有效正文]"}]
                contents.append({"role": "model", "parts": parts})
            elif role == "tool":
                tid = msg.get("tool_call_id", "")
                tool_name = msg.get("name") or id_to_name.get(tid, "tool")
                # 图片块不能 json.dumps 进 result（base64 双份进请求体）：
                # 文本化时替换为占位符，真身另以 inlineData 附加
                c_str = _stringify_tool_content(content)
                parts = [{
                    "functionResponse": {
                        "name": tool_name,
                        "response": {
                            "result": c_str,
                        },
                    }
                }]
                if isinstance(content, list):
                    for b in content:
                        parts.extend(_image_parts_from_block(b))
                contents.append({
                    "role": "user",
                    "parts": parts,
                })
            else:
                # role == "user"
                parts = []
                if isinstance(content, list):
                    for block in content:
                        if not isinstance(block, dict):
                            continue
                        btype = block.get("type")
                        if btype == "text" and block.get("text"):
                            parts.append({"text": block["text"]})
                        elif btype == "tool_result":
                            tid = block.get("tool_use_id", "")
                            tool_name = id_to_name.get(tid, "tool")
                            # 同 tool role：list content 文本化时剔除图片块，
                            # 避免 base64 双份（占位符 + inlineData）
                            res_content = _stringify_tool_content(block.get("content", ""))
                            parts.append({
                                "functionResponse": {
                                    "name": tool_name,
                                    "response": {
                                        "result": res_content,
                                    },
                                }
                            })
                            if isinstance(block.get("content"), list):
                                for sub_b in block["content"]:
                                    parts.extend(_image_parts_from_block(sub_b))
                        else:
                            parts.extend(_image_parts_from_block(block))
                elif content:
                    parts.append({"text": str(content)})

                # 兼容外置 images 字段（如部分 UI 或外部适配器传入）
                for img in msg.get("images") or []:
                    if isinstance(img, str):
                        if not img.startswith("data:"):
                            continue  # 非 data URL 字符串语义不明，维持旧行为跳过
                        img = {"type": "image_url", "image_url": {"url": img}}
                    parts.extend(_image_parts_from_block(img))

                if not parts:
                    parts = [{"text": " "}]
                contents.append({"role": "user", "parts": parts})

        # 合并相邻同角色消息（Gemini 协议要求严格按 role 交替）
        merged_contents: List[Dict[str, Any]] = []
        for c in contents:
            if merged_contents and merged_contents[-1]["role"] == c["role"]:
                prev_parts = merged_contents[-1]["parts"]
                curr_parts = c["parts"]
                if prev_parts == [{"text": " "}] and curr_parts:
                    merged_contents[-1]["parts"] = list(curr_parts)
                elif curr_parts == [{"text": " "}] and prev_parts:
                    pass
                else:
                    merged_contents[-1]["parts"].extend(curr_parts)
            else:
                merged_contents.append(c)
        contents = merged_contents

        # 保证交替出现且首条为 user
        if not contents:
            contents.append({"role": "user", "parts": [{"text": " "}]})
        elif contents[0]["role"] != "user":
            contents.insert(0, {"role": "user", "parts": [{"text": " "}]})

        # ----- 签名收敛（方案B，探针实测 4/4 恢复正常调工具） -----
        # 每个含 functionCall 的 model 轮次：仅首个 functionCall 保留 thoughtSignature
        # （真实签名或官方哨兵），其余 functionCall 一律移除签名字段。
        # 1) Google 仅强制校验首个签名，后续缺失不会 400（探针 split 变体实证）；
        # 2) 全部携带真实签名会被服务端逐条解密，把原会话思考注入当前上下文（幽灵思考），
        #    模型"继承完成记忆"后拒绝调用工具并幻觉汇报任务完成（2026-11-20 探针实证 0/4）。
        for c in contents:
            if c.get("role") != "model":
                continue
            first_fc_seen = False
            for p in c["parts"]:
                if not (isinstance(p, dict) and "functionCall" in p):
                    continue
                if not first_fc_seen:
                    first_fc_seen = True
                    if not p.get("thoughtSignature"):
                        p["thoughtSignature"] = DEFAULT_FALLBACK_THOUGHT_SIGNATURE
                else:
                    p.pop("thoughtSignature", None)

        return system_instruction_text, contents

    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        project_id: Optional[str] = None,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        """向 Google Antigravity CloudCode 内部通道发起原生流式调用"""
        import uuid

        if not access_token:
            yield {
                "type": "error",
                "error": "Google 算力账号未提供有效 access_token，请重新登录。",
            }
            return

        # 模型名标准化与别名映射
        target_model = model
        if target_model.startswith("models/"):
            target_model = target_model[7:]

        # Gemini 4 Hydrogen 系列映射与思考等级判定（直连官方 Gemini 4 Hydrogen Low/Medium/High/XHigh，保留 Sonar 轻量低耗通道）
        lower_target = target_model.lower()
        hydrogen_level = None
        if target_model == "gemini-4-hydrogen-sonar":
            # 显式选择 Sonar 变体时保持原样透传（默认轻量思考，消耗配额慢）
            hydrogen_level = "SONAR"
        elif "hydrogen" in lower_target or lower_target in ("gemini-4", "4-hydrogen", "gemini-4-default"):
            if "xhigh" in lower_target or "extra-high" in lower_target or "extra_high" in lower_target:
                target_model = "gemini-4-hydrogen-xhigh"
                hydrogen_level = "XHIGH"
            elif "low" in lower_target:
                target_model = "gemini-4-hydrogen-low"
                hydrogen_level = "LOW"
            elif "medium" in lower_target:
                target_model = "gemini-4-hydrogen-medium"
                hydrogen_level = "MEDIUM"
            else:  # high 或默认档位，严格对齐官方默认勾选的 High
                target_model = "gemini-4-hydrogen-high"
                hydrogen_level = "HIGH"
        elif target_model in ("gemini-3.5-flash-lite", "3.5-flash-lite", "flash-lite"):
            target_model = "gemini-3.5-flash-lite"
        # 兼容简写别名映射到对应的默认思考分级
        elif target_model in ("gemini-3.8-flash", "gemini-3.8-flash-default"):
            target_model = "gemini-3.8-flash-medium"
        elif target_model in ("gemini-3.7-flash", "gemini-3.7-flash-default"):
            target_model = "gemini-3.7-flash-medium"
        elif target_model in ("gemini-3.6-flash", "gemini-3.6-flash-default"):
            target_model = "gemini-3.6-flash-medium"
        elif target_model in ("gemini-pro-agent", "gemini-3.1-pro", "gemini-3.1-pro-default", "gemini-3.1-pro-high"):
            # 目前 Google daily 端点上 Gemini 3.1 Pro 稳定开放 low 档位，high 档位上游易报 400，自动平滑兼容
            target_model = "gemini-3.1-pro-low"
        elif target_model in ("claude-opus-4-6", "claude-4-6-opus"):
            target_model = "claude-opus-4-6-thinking"
        elif target_model in ("gpt-oss-120b", "gpt-oss-120b-default"):
            target_model = "gpt-oss-120b-medium"
        elif "3-7-sonnet" in target_model.lower() or "3-5-sonnet" in target_model.lower() or "claude-sonnet" in target_model.lower():
            target_model = "claude-sonnet-4-6"
        elif "argon" in target_model.lower() and not any(k in target_model.lower() for k in ("high", "medium", "low")):
            target_model = f"{target_model}-high"

        # 动态获取当前调用账号关联的真实 Google Cloud Companion 项目 ID（过滤历史假占位值）
        project_id = valid_cloudcode_project_id(project_id)
        if not project_id:
            try:
                from backend.compute_accounts.manager import ComputeAccountsManager
                mgr = ComputeAccountsManager.get_instance()
                google_accs = mgr._accounts.get("google", [])
                matched_acc = next(
                    (a for a in google_accs if a.get("access_token") == access_token),
                    None,
                )
                if matched_acc:
                    project_id = valid_cloudcode_project_id(matched_acc.get("project_id"))
                if not project_id:
                    for acc in google_accs:
                        candidate_pid = valid_cloudcode_project_id(acc.get("project_id"))
                        if candidate_pid:
                            project_id = candidate_pid
                            break
            except Exception:
                pass
        project_id = project_id or "aicode-consumers"

        # 转换 OpenAI/柳如烟标准 messages 格式到 Gemini 协议 (含多模态 inlineData；
        # video_ref 可能触发本地读盘，放进工作线程保持事件循环零阻塞)
        system_instruction_text, contents = await asyncio.to_thread(
            self._convert_messages_to_contents, messages, target_model
        )

        temperature = kwargs.get("temperature", 0.7)
        max_tokens = kwargs.get("max_tokens") or 8192
        # Gemini 系列原生支持 65536 上限。开启 thinking 时若 maxOutputTokens 只有 8192，
        # 思考 token (往往占用 2k-6k) 会极易将总配额耗尽，导致模型在输出正文途中被硬件级截断。
        if "gemini" in target_model.lower():
            effective_max_tokens = max(max_tokens, 65536)
        else:
            effective_max_tokens = max_tokens

        # Antigravity 官方 identity 标识（CloudCode 内部通道校验所需）
        antigravity_identity = (
            "<identity>\n"
            "You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.\n"
            "You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.\n"
            "The USER will send you requests, which you must always prioritize addressing. Along with each USER request, we will attach additional metadata about their current state, such as what files they have open and where their cursor is.\n"
            "This information may or may not be relevant to the coding task, it is up for you to decide.\n"
            "</identity>"
        )
        if "You are Antigravity" not in system_instruction_text:
            system_instruction_text = (antigravity_identity + "\n\n" + system_instruction_text).strip()


        # 构建官方 Antigravity CloudCode 载荷
        cloudcode_payload: Dict[str, Any] = {
            "project": project_id,
            "model": target_model,
            "userAgent": "antigravity",
            "requestType": "agent",
            "requestId": f"agent-{uuid.uuid4()}",
            "request": {
                "contents": contents,
                "generationConfig": {
                    "temperature": temperature,
                    "maxOutputTokens": effective_max_tokens,
                },
            }
        }

        # 转换并注入工具定义（Function Calling）
        tools = kwargs.get("tools")
        if tools:
            fdecls = []
            for t in tools:
                fn = t.get("function", t)
                params = fn.get("parameters", {})
                p_clean = {
                    "type": params.get("type", "object"),
                    "properties": params.get("properties", {}),
                }
                if "required" in params:
                    p_clean["required"] = params["required"]
                fdecls.append({
                    "name": fn.get("name", ""),
                    "description": fn.get("description", ""),
                    "parameters": p_clean,
                })
            if fdecls:
                cloudcode_payload["request"]["tools"] = [{"functionDeclarations": fdecls}]
                cloudcode_payload["request"]["toolConfig"] = {
                    "functionCallingConfig": {
                        "mode": "AUTO"
                    }
                }

        if system_instruction_text.strip():
            cloudcode_payload["request"]["systemInstruction"] = {
                "parts": [{"text": system_instruction_text.strip()}]
            }

        # 如果模型带 -xhigh / -high / -medium / -low 等思考分级，注入 thinkingConfig
        # 必须显式携带 includeThoughts=True，否则 Google 端点默认将思考流剥离隐藏
        if hydrogen_level == "SONAR":
            # Sonar 沿用上游轻量预设（不强塞高 budget，保持低配额消耗同时流式返回思考）
            cloudcode_payload["request"]["generationConfig"]["thinkingConfig"] = {
                "includeThoughts": True,
            }
        elif hydrogen_level is not None:
            cloudcode_payload["request"]["generationConfig"]["thinkingConfig"] = {
                "thinkingLevel": hydrogen_level,
                "includeThoughts": True,
            }
        else:
            thinking_budget = None
            if "high" in target_model.lower():
                thinking_budget = 24576
            elif "medium" in target_model.lower():
                thinking_budget = 8192
            elif "low" in target_model.lower():
                thinking_budget = 4096
            elif "thinking" in target_model.lower() or "claude" in target_model.lower():
                thinking_budget = 8192

            if thinking_budget is not None:
                # 开启思考时，必须保证 maxOutputTokens 严格大于 thinkingBudget，
                # 否则 Anthropic/Claude 等模型会上报 400 错误 (max_tokens must be greater than thinking.budget_tokens)，
                # 同时避免思考 token 耗尽总输出配额导致回答截断
                effective_max_tokens = max(effective_max_tokens, thinking_budget + 4096)
                cloudcode_payload["request"]["generationConfig"]["maxOutputTokens"] = effective_max_tokens
                cloudcode_payload["request"]["generationConfig"]["thinkingConfig"] = {
                    "thinkingBudget": thinking_budget,
                    "includeThoughts": True,
                }

        cloudcode_headers = build_cloudcode_headers(
            access_token,
            accept="text/event-stream",
            model_name=target_model,
        )

        # 端点路由策略（严格与官方 Antigravity IDE 对齐）：
        # Antigravity 专享全系模型（Gemini 3.x、Claude 4.6 及 GPT-OSS）原生归属于 daily 预览集群
        endpoints_pool = [
            "https://daily-cloudcode-pa.googleapis.com",
        ]
        # 冷却表写入用 time.time() + cooldown（见下方 429/异常分支），比较基准必须同源。
        # 修复 NameError: 本方法此前引用了 fetch_user_quota_summary 作用域里的同名局部变量。
        now = time.time()
        healthy_endpoints = [ep for ep in endpoints_pool if now >= _ENDPOINT_COOLDOWNS.get(ep, 0)]
        cooling_endpoints = [ep for ep in endpoints_pool if ep not in healthy_endpoints]
        cloudcode_endpoints = healthy_endpoints + cooling_endpoints

        has_effective_output = False
        last_status_code = None
        last_error_msg = ""
        last_error_transient = False
        last_error_timeout = False
        last_finish_reason = ""
        had_429 = False
        last_429_msg = ""

        proxy = _detect_antigravity_proxy()
        if proxy:
            logger.info("[GoogleAntigravity] 检测到可用代理，已自动接入: %s", proxy)

        client_timeout = httpx.Timeout(connect=15.0, read=60.0, write=60.0, pool=15.0)
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)
        max_empty_retries = 1
        for ep_idx, ep in enumerate(cloudcode_endpoints):
            url = f"{ep}/v1internal:streamGenerateContent?alt=sse"
            transient_retries = 0
            empty_retries = 0
            attempt = 0
            while True:
                attempt += 1
                # 仅暂存紧邻 functionCall 之前、挂在非 functionCall part（如 thought/text）上的未消费签名；
                # 一旦被首个 functionCall 消费即刻清零，绝不向同批或跨 chunk 后续工具复制扩散。
                pending_thought_sig: Optional[str] = None
                attempt_had_thinking = False
                attempt_finish_reason = ""
                pending_whitespace_deltas: List[str] = []
                try:
                    # 每次尝试独立建立 AsyncClient，避免复用可能已损坏的 TLS/代理连接
                    async with httpx.AsyncClient(timeout=client_timeout, proxy=proxy, trust_env=True, http2=False) as client:
                        async with client.stream("POST", url, headers=cloudcode_headers, json=cloudcode_payload) as response:
                            if response.status_code == 200:
                                if ep in _ENDPOINT_COOLDOWNS:
                                    _ENDPOINT_COOLDOWNS.pop(ep, None)
                                    logger.info("[GoogleAntigravity] 端点 %s 已恢复健康，成功解除冷却锁定", ep)
                                async for line in response.aiter_lines():
                                    if not line:
                                        continue
                                    if line.startswith("data:"):
                                        data_str = line[5:].strip()
                                        if data_str == "[DONE]":
                                            break
                                        try:
                                            chunk_json = json.loads(data_str)
                                            resp_obj = chunk_json.get("response") or chunk_json
                                            err_obj = (
                                                chunk_json.get("error")
                                                or (resp_obj.get("error") if isinstance(resp_obj, dict) else None)
                                            )
                                            if isinstance(err_obj, dict) and err_obj:
                                                err_code = err_obj.get("code")
                                                err_message = str(err_obj.get("message") or err_obj)
                                                if isinstance(err_code, int):
                                                    last_status_code = err_code
                                                last_error_msg = err_message[:300]
                                                if err_code == 429 or "quota" in err_message.lower():
                                                    had_429 = True
                                                    last_429_msg = last_error_msg
                                            candidates = resp_obj.get("candidates", []) if isinstance(resp_obj, dict) else []
                                            if candidates:
                                                cand = candidates[0]
                                                fr = cand.get("finishReason")
                                                if fr:
                                                    attempt_finish_reason = str(fr)
                                                    last_finish_reason = attempt_finish_reason
                                                parts = cand.get("content", {}).get("parts", [])

                                                for part in parts:
                                                    if not isinstance(part, dict):
                                                        continue
                                                    fc = part.get("functionCall")
                                                    text = part.get("text", "")
                                                    if text:
                                                        if part.get("thought"):
                                                            attempt_had_thinking = True
                                                            yield {"type": "thinking", "content": text}
                                                        elif has_effective_output:
                                                            yield {"type": "delta", "content": text}
                                                        elif text.strip():
                                                            for ws in pending_whitespace_deltas:
                                                                yield {"type": "delta", "content": ws}
                                                            pending_whitespace_deltas.clear()
                                                            has_effective_output = True
                                                            yield {"type": "delta", "content": text}
                                                        else:
                                                            pending_whitespace_deltas.append(text)
                                                    if not fc:
                                                        part_sig = part.get("thoughtSignature")
                                                        if part_sig:
                                                            pending_thought_sig = part_sig
                                                        continue
                                                    pending_whitespace_deltas.clear()
                                                    has_effective_output = True
                                                    fn_name = fc.get("name", "")
                                                    fn_args = fc.get("args", {})
                                                    fn_id = fc.get("id") or f"call_{uuid.uuid4().hex[:8]}"
                                                    thought_sig = part.get("thoughtSignature") or pending_thought_sig
                                                    pending_thought_sig = None
                                                    tc_chunk: Dict[str, Any] = {
                                                        "type": "tool_call",
                                                        "id": fn_id,
                                                        "name": fn_name,
                                                        "arguments": fn_args if isinstance(fn_args, str) else json.dumps(fn_args, ensure_ascii=False),
                                                    }
                                                    if thought_sig:
                                                        tc_chunk["thought_signature"] = thought_sig
                                                    yield tc_chunk
                                            usage_meta = resp_obj.get("usageMetadata") if isinstance(resp_obj, dict) else None
                                            if usage_meta:
                                                # Gemini 的 promptTokenCount 含 cached 部分，
                                                # cachedContentTokenCount 单列 → 按 OpenAI 语义
                                                # 塞进 prompt_tokens_details.cached_tokens，
                                                # 让 llm_client 归一化时剥出 cache_read。
                                                # 若存在 thoughtsTokenCount 且 totalTokenCount 证实未计入
                                                # candidatesTokenCount，则并入 completion_tokens 并标注 reasoning_tokens。
                                                prompt_tok = int(usage_meta.get("promptTokenCount", 0) or 0)
                                                cand_tok = int(usage_meta.get("candidatesTokenCount", 0) or 0)
                                                thoughts_tok = int(usage_meta.get("thoughtsTokenCount", 0) or 0)
                                                total_tok = int(usage_meta.get("totalTokenCount", 0) or 0)
                                                completion_tok = cand_tok
                                                if thoughts_tok > 0 and total_tok >= prompt_tok + cand_tok + thoughts_tok:
                                                    completion_tok = cand_tok + thoughts_tok
                                                usage_payload: Dict[str, Any] = {
                                                    "prompt_tokens": prompt_tok,
                                                    "completion_tokens": completion_tok,
                                                    "total_tokens": total_tok,
                                                    "prompt_tokens_details": {
                                                        "cached_tokens": int(usage_meta.get("cachedContentTokenCount", 0) or 0),
                                                    },
                                                }
                                                if thoughts_tok > 0:
                                                    usage_payload["completion_tokens_details"] = {
                                                        "reasoning_tokens": thoughts_tok,
                                                    }
                                                yield {
                                                    "type": "usage",
                                                    "usage": usage_payload,
                                                }
                                        except Exception as e:
                                            logger.debug("[GoogleAntigravity] 解析 chunk 异常: %s", e)
                                if has_effective_output:
                                    return
                                logger.warning(
                                    "[GoogleAntigravity] 端点 %s 返回 200 但未产出有效正文或工具调用 (attempt=%d/%d, had_thinking=%s, finishReason=%s)",
                                    ep,
                                    empty_retries + 1,
                                    max_empty_retries + 1,
                                    attempt_had_thinking,
                                    attempt_finish_reason or last_finish_reason or "NONE",
                                )
                                if not last_error_msg:
                                    last_error_msg = (
                                        f"上游返回空响应 (finishReason={attempt_finish_reason or last_finish_reason or 'NONE'})"
                                    )
                                if empty_retries < max_empty_retries:
                                    empty_retries += 1
                                    if attempt_had_thinking:
                                        yield {"type": "thinking", "content": "\n\n"}
                                    await asyncio.sleep(0.5)
                                    continue
                                break
                            elif response.status_code in (401, 403):
                                err_text = (await response.aread()).decode("utf-8", "ignore")
                                logger.warning("[GoogleAntigravity] 端点 %s 响应 %s: %s", ep, response.status_code, err_text[:300])
                                parsed_err = parse_cloudcode_error(response.status_code, err_text)
                                err_code = parsed_err.get("error_code") or "AUTH_FAILED"
                                if err_code == "TOS_VIOLATION":
                                    yield {
                                        "type": "error",
                                        "status_code": 403,
                                        "error_code": "TOS_VIOLATION",
                                        "error": (
                                            "【Google 算力账号】该账号已被 Google 停用 Antigravity 服务 (HTTP 403 TOS_VIOLATION)，"
                                            "已自动暂停调度该账号。请前往 [设置 → 算力账号] 移除或申诉。"
                                        ),
                                    }
                                    return
                                if err_code == "VALIDATION_REQUIRED":
                                    vurl = parsed_err.get("validation_url") or ""
                                    url_tip = f"\n验证链接：{vurl}" if vurl else "\n请前往 [设置 → 算力账号] 点击「查询配额 / 刷新」获取验证链接。"
                                    yield {
                                        "type": "error",
                                        "status_code": 403,
                                        "error_code": "VALIDATION_REQUIRED",
                                        "validation_url": vurl,
                                        "error": (
                                            "【Google 算力账号】Google 要求验证该账号身份 (HTTP 403 VALIDATION_REQUIRED: Verify your account to continue.)，"
                                            f"仅重新 OAuth 授权无法解除此验证，请在浏览器完成验证后重试。{url_tip}"
                                        ),
                                    }
                                    return

                                g_msg = ""
                                g_reason = parsed_err.get("raw_reason") or ""
                                try:
                                    err_data = json.loads(err_text).get("error", {})
                                    g_msg = str(err_data.get("message") or "")
                                except Exception:
                                    g_msg = err_text[:240].strip()

                                # 401/403 属于单账号认证/权限故障，不污染公共端点的全局冷却状态
                                if ep_idx < len(cloudcode_endpoints) - 1:
                                    next_ep = cloudcode_endpoints[ep_idx + 1]
                                    logger.info("[GoogleAntigravity] 端点 %s 响应 %s，尝试备用端点: %s", ep, response.status_code, next_ep)
                                    break
                                detail_suffix = f": {g_msg[:180]}" if g_msg else ""
                                yield {
                                    "type": "error",
                                    "status_code": response.status_code,
                                    "error_code": g_reason or "AUTH_FAILED",
                                    "error": f"【Google 算力账号】账号认证失效或权限不足 (HTTP {response.status_code}{detail_suffix})。请前往 [设置 → 算力账号] 重新授权登录您的 Google 账号。",
                                }
                                return
                            else:
                                err_bytes = await response.aread()
                                err_text = err_bytes.decode("utf-8", "ignore")
                                logger.warning("[GoogleAntigravity] 端点 %s 响应 %s: %s", ep, response.status_code, err_text[:300])

                                try:
                                    err_data = json.loads(err_text)
                                    g_msg = err_data.get("error", {}).get("message", "")
                                except Exception:
                                    g_msg = err_text[:300]

                                last_status_code = response.status_code
                                last_error_msg = g_msg or err_text[:300]

                                if response.status_code == 429:
                                    had_429 = True
                                    last_429_msg = last_error_msg
                                    _ENDPOINT_COOLDOWNS[ep] = time.time() + _QUOTA_429_COOLDOWN_SECONDS
                                    if ep_idx < len(cloudcode_endpoints) - 1:
                                        next_ep = cloudcode_endpoints[ep_idx + 1]
                                        logger.info("[GoogleAntigravity] 端点 %s 遭遇 429 限流，已标记避让 %.0f 秒，自动无缝切换至下一端点: %s", ep, _QUOTA_429_COOLDOWN_SECONDS, next_ep)
                                    break
                                elif response.status_code in (500, 502, 503, 504):
                                    if ep_idx < len(cloudcode_endpoints) - 1:
                                        logger.info("[GoogleAntigravity] 端点 %s 繁忙 (%s)，尝试备用端点: %s", ep, response.status_code, cloudcode_endpoints[ep_idx + 1])
                                    break
                except Exception as e:
                    err_desc = format_transport_error(e)
                    is_transient = is_transient_transport_error(e)
                    if is_transient and transient_retries < max_transient_retries and not has_effective_output:
                        delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                        transient_retries += 1
                        logger.warning(
                            "[GoogleAntigravity] 端点 %s 遭遇瞬时网络/TLS连接抖动 (%s)，%.1fs 后重建连接自动重试 (第 %d/%d 次)...",
                            ep,
                            err_desc,
                            delay,
                            transient_retries + 1,
                            max_transient_retries + 1,
                        )
                        if attempt_had_thinking:
                            yield {"type": "thinking", "content": "\n\n"}
                        await asyncio.sleep(delay)
                        continue
                    logger.warning("[GoogleAntigravity] 端点 %s 连接失败: %s", ep, err_desc)
                    last_error_msg = err_desc
                    last_error_transient = is_transient
                    last_error_timeout = is_timeout_transport_error(e)
                    _ENDPOINT_COOLDOWNS[ep] = time.time() + _DEFAULT_COOLDOWN_SECONDS
                    if ep_idx < len(cloudcode_endpoints) - 1:
                        next_ep = cloudcode_endpoints[ep_idx + 1]
                        logger.info("[GoogleAntigravity] 端点 %s 连接异常 (%s)，临时避让并切换至下一端点: %s", ep, err_desc, next_ep)
                    break

        if not has_effective_output:
            if last_status_code in (500, 502, 503, 504) or "capacity" in (last_error_msg or "").lower():
                yield {
                    "type": "error",
                    "error": (
                        f"【Google 算力账号】Google 官方服务节点暂时容量超载 ({last_status_code or 503}: {last_error_msg})。"
                        f"\n\n[提示] Google 服务器当前该模型算力负荷超载 (MODEL_CAPACITY_EXHAUSTED)。"
                        f"\n由于该模型属于最新实验性预览版本，建议稍等 1-2 分钟重试，或直接切换为全天候高可用的 Claude Sonnet 4.6 (claude-sonnet-4-6) 或 Gemini 2.5 (gemini-2.5-flash) 继续对话！"
                    ),
                }
                return
            elif had_429:
                yield {
                    "type": "error",
                    "error": (
                        f"【Google 算力账号】当前 Google 账号每日免费配额已用尽 (429: {last_429_msg or 'Resource has been exhausted'})。"
                        f"\n\n[原因说明] Google Cloud Code 给每个个人账号分配了滚动周期免费配额。当配额耗尽时，上游会对该账号的所有模型请求拦截并返回 429。"
                        f"\n\n[解决建议]："
                        f"\n1. 前往 [设置 → 算力账号] 添加新的 Google 账号或切换到其他账号使用；"
                        f"\n2. 等待 Google 每日配额自动重置；"
                        f"\n3. 切换为系统中的其他第三方/本地模型渠道继续对话。"
                    ),
                }
                return
            err_ev: Dict[str, Any] = {
                "type": "error",
                "error": f"【Google 算力账号】请求上游失败: {last_error_msg or '无法连接至 Google Antigravity 服务'}",
            }
            if last_error_transient:
                err_ev["status_code"] = 504 if last_error_timeout else 502
                err_ev["error_code"] = "TRANSPORT_TIMEOUT" if last_error_timeout else "TRANSPORT_ERROR"
                err_ev["transient"] = True
            yield err_ev
