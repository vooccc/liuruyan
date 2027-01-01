"""OpenAI Codex (ChatGPT 订阅直连) 可插拔算力账号插件。

设计原则（与小浣熊 / WorkBuddy / Devin / Trae 插件同构）：
1. 继承 ``BaseAccountAdapter``，完全接入 ``ComputeAccountsManager`` 多账号池、Token 自动续期、
   401/429 冷却避让与故障转移、模型目录同步、配额查询及 ``router.py`` 标准接口。
2. 支持多种官方接入方式（零外部 CLI 进程依赖）：
   - 浏览器一键 OAuth2 PKCE 登录（本机 localhost:1455 loopback 回调 + 自动轮询，
     端口被占用时支持粘贴回调链接完成兑换）；
   - 设备码授权（Device Code Auth，适用于无本机回调端口或远程浏览器场景）；
   - 本机 ``~/.codex/auth.json`` 一键导入及 JSON / Refresh Token 手动导入。
3. 直接请求官方 ``https://chatgpt.com/backend-api/codex/responses`` 与
   ``/backend-api/codex/models``、``/backend-api/wham/usage``：
   - 原生支持多模态图片输入、并发工具调用、思考强度（reasoning_effort）与 Token/缓存统计；
   - 自动清洗工具名（``^[a-zA-Z0-9_.-]+$``）、固定 ``strict=false``、限制 ``call_id <= 64``、
     孤儿 tool_result 降级以及会话级 ``prompt_cache_key`` 亲和头。
4. 设环境变量 ``LIURUYAN_DISABLE_CODEX=1`` 可运行期零改动停用，或直接删除本文件与前端
   ``CodexSection.tsx`` 彻底拆除。
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import platform as _py_platform
import re
import secrets
import socket
import sys as _sys
import threading
import time
import uuid
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, Iterable, List, Optional, Tuple
from urllib.parse import parse_qs, parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

try:
    import zstandard as _zstd
except Exception:
    _zstd = None  # type: ignore[assignment]

from liuruyan.llm.clients.openai_responses import ResponsesReasoningFormatter

from .base import (
    BaseAccountAdapter,
    TRANSIENT_TRANSPORT_RETRY_DELAYS,
    build_transport_error_chunk,
    format_transport_error,
    is_transient_transport_error,
)

logger = logging.getLogger(__name__)

CODEX_PROVIDER_ID = "codex"
CODEX_PROVIDER_IDS = frozenset({CODEX_PROVIDER_ID})

CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
CODEX_ISSUER = "https://auth.openai.com"
CODEX_AUTHORIZE_URL = f"{CODEX_ISSUER}/oauth/authorize"
CODEX_TOKEN_URL = f"{CODEX_ISSUER}/oauth/token"
CODEX_DEVICE_CODE_URL = f"{CODEX_ISSUER}/api/accounts/deviceauth/usercode"
CODEX_DEVICE_TOKEN_URL = f"{CODEX_ISSUER}/api/accounts/deviceauth/token"
CODEX_DEVICE_VERIFY_URL = f"{CODEX_ISSUER}/codex/device"
CODEX_DEVICE_REDIRECT_URI = f"{CODEX_ISSUER}/deviceauth/callback"

CODEX_CALLBACK_PORT = 1455
CODEX_CALLBACK_PATH = "/auth/callback"
CODEX_REDIRECT_URI = f"http://localhost:{CODEX_CALLBACK_PORT}{CODEX_CALLBACK_PATH}"
CODEX_SCOPES = "openid profile email offline_access api.connectors.read api.connectors.invoke"
CODEX_ORIGINATOR = "codex_cli_rs"

CODEX_BACKEND_BASE = "https://chatgpt.com/backend-api/codex"
CODEX_RESPONSES_URL = f"{CODEX_BACKEND_BASE}/responses"
CODEX_MODELS_URL = f"{CODEX_BACKEND_BASE}/models"
CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"

CODEX_CLIENT_VERSION = os.getenv("LIURUYAN_CODEX_CLIENT_VERSION", "").strip() or "0.177.4"
_VERSION_CACHE: Dict[str, Any] = {"v": "", "at": 0.0}
_ZSTD_PARAMS = (
    _zstd.ZstdCompressionParameters.from_level(3, window_log=21, write_checksum=False)
    if _zstd is not None
    else None
)
_EXPIRED_401_RE = re.compile(
    r"\btoken_expired\b|authentication token (?:is|has) expired|please try refreshing it",
    re.I,
)
_PERMANENT_REFRESH_MARKERS = (
    "invalid_grant",
    "refresh_token_reused",
    "refresh_token_invalidated",
    "refresh_token_expired",
    "token_revoked",
    "revoked",
)
CODEX_LOGIN_TIMEOUT = 600.0
CODEX_LOGIN_RETENTION = 900.0

_PENDING_LOGINS: Dict[str, Dict[str, Any]] = {}
_TOOL_NAME_OK_RE = re.compile(r"^[a-zA-Z0-9_.-]+$")
_GPT_VERSION_RE = re.compile(r"^gpt-(\d+)(?:\.(\d+))?(?:$|-)", re.I)
_VALID_REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh", "max"})
_DROPPED_QUOTA_PHRASES = (
    "insufficient_quota",
    "usage_limit_reached",
    "exceeded your current quota",
    "quota_exceeded",
    "rate_limit_exceeded",
)

_PLAN_LABELS: Dict[str, str] = {
    "plus": "ChatGPT Plus",
    "pro": "ChatGPT Pro",
    "team": "ChatGPT Team",
    "business": "ChatGPT Business",
    "enterprise": "ChatGPT Enterprise",
    "free": "ChatGPT Free",
    "go": "ChatGPT Go",
    "edu": "ChatGPT Edu",
    "edu_plus": "ChatGPT Edu Plus",
    "edu_pro": "ChatGPT Edu Pro",
}


def is_codex_enabled() -> bool:
    return os.getenv("LIURUYAN_DISABLE_CODEX", "").strip().lower() not in {"1", "true", "yes", "on"}


def _build_model_entry(
    model_id: str,
    name: str,
    *,
    context_window: int = 272000,
    context_windows: Optional[List[int]] = None,
    default_context_window: Optional[int] = None,
    max_tokens: Optional[int] = 128000,
    vision: bool = True,
    tools: bool = True,
    reasoning: bool = True,
    audio_input: bool = False,
    supports_search_tool: bool = True,
    reasoning_efforts: Optional[List[str]] = None,
    service_tiers: Optional[List[str]] = None,
    description: Optional[str] = None,
) -> Dict[str, Any]:
    tags: List[str] = []
    if vision:
        tags.append("vision")
    if tools:
        tags.append("function_calling")
    if reasoning:
        tags.append("reasoning")
    if not tags:
        tags.append("chat")

    entry: Dict[str, Any] = {
        "id": model_id,
        "name": name,
        "context_window": context_window,
        "max_tokens": max_tokens,
        "vision": vision,
        "tools": tools,
        "reasoning": reasoning,
        "supports_search_tool": bool(supports_search_tool),
        "tags": tags,
    }
    if context_windows:
        uniq_wins = sorted({
            int(w) for w in context_windows
            if isinstance(w, (int, float)) and not isinstance(w, bool) and int(w) > 0
        })
        if len(uniq_wins) >= 2:
            entry["context_windows"] = uniq_wins
            def_win = (
                int(default_context_window)
                if isinstance(default_context_window, (int, float))
                and not isinstance(default_context_window, bool)
                and int(default_context_window) in uniq_wins
                else uniq_wins[0]
            )
            entry["default_context_window"] = def_win
    if audio_input:
        entry["audio_input"] = True
    if reasoning_efforts:
        entry["reasoning_efforts"] = list(reasoning_efforts)
    if service_tiers:
        entry["service_tiers"] = list(service_tiers)
    if description:
        entry["description"] = description
    return entry


CODEX_FALLBACK_MODELS: List[Dict[str, Any]] = [
    _build_model_entry("gpt-6.3-astra", "GPT-6.3-Astra", context_window=872000, context_windows=[272000, 872000], default_context_window=272000, max_tokens=128000, vision=True, reasoning=True, audio_input=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-6.2-astra", "GPT-6.2-Astra", context_window=872000, context_windows=[272000, 872000], default_context_window=272000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-6.2-sol", "GPT-6.2-Sol", context_window=872000, context_windows=[500000, 872000], default_context_window=500000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-6.1-terra", "GPT-6.1 Terra", context_window=872000, context_windows=[500000, 872000], default_context_window=500000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-6.1-sol", "GPT-6.1-Sol", context_window=872000, context_windows=[500000, 872000], default_context_window=500000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-6-astra", "GPT-6-Astra", context_window=872000, context_windows=[272000, 872000], default_context_window=272000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-6-sol", "GPT-6-Sol", context_window=872000, context_windows=[272000, 872000], default_context_window=272000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-6-luna", "GPT-6-Luna", context_window=872000, context_windows=[272000, 872000], default_context_window=272000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high"]),
    _build_model_entry("gpt-5.4", "GPT-5.4", context_window=272000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
    _build_model_entry("gpt-5.4-mini", "GPT-5.4 Mini", context_window=272000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high"]),
    _build_model_entry("gpt-5.3-codex", "GPT-5.3-Codex", context_window=272000, max_tokens=128000, vision=True, reasoning=True, reasoning_efforts=["low", "medium", "high", "xhigh"]),
]


def _semver_key(ver: str) -> Tuple[int, ...]:
    m = re.match(r"^\s*(\d+(?:\.\d+)*)", str(ver or ""))
    if not m:
        return ()
    return tuple(int(p) for p in m.group(1).split("."))


def _resolve_codex_client_version() -> str:
    env_ver = os.getenv("LIURUYAN_CODEX_CLIENT_VERSION", "").strip()
    if env_ver:
        return env_ver
    now = time.time()
    cached_v = str(_VERSION_CACHE.get("v") or "")
    if cached_v and (now - float(_VERSION_CACHE.get("at") or 0.0)) < 60.0:
        return cached_v

    best = CODEX_CLIENT_VERSION
    candidates: List[Path] = []
    codex_home = os.getenv("CODEX_HOME", "").strip()
    if codex_home:
        candidates.append(Path(codex_home) / "models_cache.json")
    candidates.append(Path.home() / ".codex" / "models_cache.json")
    for p in candidates:
        try:
            if not p.is_file():
                continue
            raw = json.loads(p.read_text(encoding="utf-8"))
            cv = str(raw.get("client_version") or "").strip() if isinstance(raw, dict) else ""
            if cv and _semver_key(cv) > _semver_key(best):
                best = cv
            break
        except Exception:
            continue

    _VERSION_CACHE["v"] = best
    _VERSION_CACHE["at"] = now
    return best


def _three_segment_ver(raw: str) -> str:
    parts = [p for p in str(raw or "").strip().split(".") if p]
    if not parts or len(parts) > 3 or not all(p.isdigit() for p in parts):
        return str(raw or "").strip() or "0.0.0"
    while len(parts) < 3:
        parts.append("0")
    return ".".join(parts[:3])


@lru_cache(maxsize=4)
def _codex_os_arch() -> Tuple[str, str, str]:
    sys_name = _py_platform.system()
    machine = (_py_platform.machine() or "x86_64").lower()
    if machine in ("amd64", "x86_64"):
        arch = "x86_64"
    elif machine in ("arm64", "aarch64"):
        arch = "arm64" if sys_name == "Darwin" else "aarch64"
    else:
        arch = machine

    if sys_name == "Windows":
        winver = getattr(_sys, "getwindowsversion", None)
        if callable(winver):
            try:
                v = winver()
                os_str = f"Windows {v.major}.{v.minor}.{v.build}"
                return os_str, arch, "WindowsTerminal"
            except Exception:
                pass
        ver_str = _py_platform.version() or ""
        m = re.search(r"\d+(?:\.\d+)+", ver_str)
        if m:
            seg = ".".join(m.group(0).split(".")[:3])
            return f"Windows {seg}", arch, "WindowsTerminal"
        return f"Windows {_py_platform.release() or '10'}", arch, "WindowsTerminal"

    if sys_name == "Darwin":
        mac_ver = _py_platform.mac_ver()[0] or "15.0.0"
        return f"Mac OS {_three_segment_ver(mac_ver)}", arch, "Apple_Terminal/455"

    # Linux：与 os_info crate 对齐，优先读取 /etc/os-release 发行版与三段版本号
    linux_names = {
        "ubuntu": "Ubuntu", "debian": "Debian", "fedora": "Fedora", "arch": "Arch Linux",
        "centos": "CentOS", "rhel": "Red Hat Enterprise Linux", "rocky": "Rocky Linux",
        "almalinux": "AlmaLinux", "alpine": "Alpine Linux", "opensuse": "openSUSE",
        "opensuse-leap": "openSUSE", "opensuse-tumbleweed": "openSUSE", "linuxmint": "Linux Mint",
        "manjaro-arm": "Manjaro", "nixos": "NixOS", "kali": "Kali Linux", "zorin": "Zorin OS",
    }
    try:
        os_rel = Path("/etc/os-release")
        if os_rel.is_file():
            kv: Dict[str, str] = {}
            for ln in os_rel.read_text(encoding="utf-8", errors="ignore").splitlines():
                if "=" in ln:
                    k, v = ln.split("=", 1)
                    kv[k.strip()] = v.strip().strip('"').strip("'")
            distro = linux_names.get(kv.get("ID", ""), "")
            if distro:
                ver_id = kv.get("VERSION_ID", "")
                os_str = f"{distro} {_three_segment_ver(ver_id)}" if ver_id else f"{distro} Unknown"
                return os_str, arch, "xterm-256color"
    except Exception:
        pass
    rel = _three_segment_ver(_py_platform.release().split("-")[0] or "6.0.0")
    return f"Linux {rel}", arch, "xterm-256color"


def _codex_user_agent(version: Optional[str] = None) -> str:
    ver = version or _resolve_codex_client_version()
    os_str, arch, term = _codex_os_arch()
    return f"{CODEX_ORIGINATOR}/{ver} ({os_str}; {arch}) {term}"


def _is_token_expired_401(status_code: int, body_text: str) -> bool:
    if status_code != 401:
        return False
    return bool(_EXPIRED_401_RE.search(body_text or ""))


def _is_permanent_refresh_error(text: str) -> bool:
    low = str(text or "").lower()
    return any(m in low for m in _PERMANENT_REFRESH_MARKERS)


def _encode_responses_body(payload: Dict[str, Any]) -> Tuple[bytes, Optional[str]]:
    raw_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    zstd_flag = os.getenv("LIURUYAN_CODEX_ZSTD", "1").strip().lower()
    if zstd_flag in {"0", "false", "no", "off"} or _zstd is None or _ZSTD_PARAMS is None:
        return raw_bytes, None
    compressor = _zstd.ZstdCompressor(compression_params=_ZSTD_PARAMS)
    return compressor.compress(raw_bytes), "zstd"


def _decode_jwt_payload(token: str) -> Dict[str, Any]:
    if not isinstance(token, str) or "." not in token:
        return {}
    parts = token.split(".")
    if len(parts) < 2:
        return {}
    try:
        padded = parts[1] + "=" * (-len(parts[1]) % 4)
        claims = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        return claims if isinstance(claims, dict) else {}
    except (ValueError, TypeError, UnicodeDecodeError, json.JSONDecodeError):
        return {}


def _jwt_exp(token: str, expires_in: Any = None) -> float:
    claims = _decode_jwt_payload(token)
    exp = claims.get("exp")
    try:
        if exp is not None and float(exp) > 0:
            return float(exp)
    except (TypeError, ValueError):
        pass
    try:
        if expires_in is not None and float(expires_in) > 0:
            return time.time() + float(expires_in)
    except (TypeError, ValueError):
        pass
    return time.time() + 3600.0


def _plan_label(raw_plan: Any) -> str:
    s = str(raw_plan or "").strip().lower()
    if not s:
        return ""
    return _PLAN_LABELS.get(s, str(raw_plan).strip())


def _extract_account_identity(
    access_token: str,
    id_token: str = "",
    explicit_account_id: str = "",
    explicit_email: str = "",
) -> Dict[str, Any]:
    id_claims = _decode_jwt_payload(id_token)
    at_claims = _decode_jwt_payload(access_token)

    def _from_both(fn) -> str:
        for claims in (id_claims, at_claims):
            if claims:
                val = str(fn(claims) or "").strip()
                if val:
                    return val
        return ""

    account_id = explicit_account_id.strip() or _from_both(
        lambda c: (
            (c.get("https://api.openai.com/auth") or {}).get("chatgpt_account_id")
            if isinstance(c.get("https://api.openai.com/auth"), dict)
            else None
        )
        or c.get("chatgpt_account_id")
        or (
            c.get("organizations")[0].get("id")
            if isinstance(c.get("organizations"), list)
            and c.get("organizations")
            and isinstance(c.get("organizations")[0], dict)
            else None
        )
    )
    email = explicit_email.strip() or _from_both(
        lambda c: c.get("email")
        or (
            (c.get("https://api.openai.com/profile") or {}).get("email")
            if isinstance(c.get("https://api.openai.com/profile"), dict)
            else None
        )
    )
    sub = _from_both(lambda c: c.get("sub"))
    plan_raw = _from_both(
        lambda c: (
            (c.get("https://api.openai.com/auth") or {}).get("chatgpt_plan_type")
            if isinstance(c.get("https://api.openai.com/auth"), dict)
            else None
        )
    )
    plan_lbl = _plan_label(plan_raw)
    name_claim = _from_both(
        lambda c: c.get("name") or c.get("preferred_username") or c.get("nickname")
    )

    stable_key = account_id or sub or email or hashlib.sha256(access_token.encode("utf-8")).hexdigest()[:24]
    acc_id = stable_key if stable_key.startswith("codex_") else f"codex_{stable_key}"
    display_email = email or sub or account_id or acc_id
    display_name = name_claim or display_email
    if plan_lbl and plan_lbl.lower() not in display_name.lower():
        display_name = f"{display_name} · {plan_lbl}"

    return {
        "id": acc_id,
        "email": display_email,
        "name": display_name,
        "chatgpt_account_id": account_id,
        "plan_type": plan_raw,
    }


def _lookup_account_meta(access_token: str) -> Dict[str, Any]:
    try:
        from ..manager import ComputeAccountsManager
        mgr = ComputeAccountsManager.get_instance()
        for acc in mgr._accounts.get(CODEX_PROVIDER_ID, []):
            if acc.get("access_token") == access_token:
                return acc
    except Exception:
        pass
    return {}


def _lookup_model_meta(model_id: str) -> Dict[str, Any]:
    try:
        from ..manager import ComputeAccountsManager
        mgr = ComputeAccountsManager.get_instance()
        models = mgr.get_active_models(CODEX_PROVIDER_ID) or CODEX_FALLBACK_MODELS
        for item in models:
            if item.get("id") == model_id:
                return item
    except Exception:
        pass
    for item in CODEX_FALLBACK_MODELS:
        if item.get("id") == model_id:
            return item
    return {}


def _generate_pkce() -> Tuple[str, str]:
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).decode("ascii").rstrip("=")
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")
    return verifier, challenge


def _parse_codex_models(body: Any) -> List[Dict[str, Any]]:
    if isinstance(body, dict):
        raw_list = body.get("models") if isinstance(body.get("models"), list) else body.get("data")
    elif isinstance(body, list):
        raw_list = body
    else:
        return []
    if not isinstance(raw_list, list):
        return []

    items = [m for m in raw_list if isinstance(m, dict)]
    if any("priority" in m for m in items):
        items.sort(key=lambda m: int(m.get("priority") or 0) if isinstance(m.get("priority"), (int, float)) else 9999)

    result: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for item in items:
        if item.get("supported_in_api") is False or item.get("supportedInApi") is False:
            continue
        vis = str(item.get("visibility") or "").strip().lower()
        if vis in {"hide", "hidden", "internal"} or item.get("hidden") is True:
            continue
        slug = str(item.get("slug") or item.get("id") or item.get("model") or "").strip()
        if not slug or slug in seen:
            continue
        seen.add(slug)

        display_name = str(item.get("display_name") or item.get("displayName") or item.get("name") or slug).strip()

        def _parse_ctx_int(val: Any) -> Optional[int]:
            if isinstance(val, bool) or val is None:
                return None
            try:
                iv = int(val)
                return iv if iv >= 1024 else None
            except (TypeError, ValueError):
                return None

        default_ctx = _parse_ctx_int(
            item.get("context_window")
            or item.get("contextWindow")
            or item.get("context_length")
            or item.get("contextLength")
        )
        max_ctx = _parse_ctx_int(
            item.get("max_context_window")
            or item.get("maxContextWindow")
        )
        win_set: set[int] = set()
        if default_ctx is not None:
            win_set.add(default_ctx)
        if max_ctx is not None and (default_ctx is None or max_ctx > default_ctx):
            win_set.add(max_ctx)
        raw_extra_wins = item.get("context_windows") or item.get("contextWindows")
        if isinstance(raw_extra_wins, list):
            for w in raw_extra_wins:
                wi = _parse_ctx_int(w)
                if wi is not None:
                    win_set.add(wi)

        sorted_wins = sorted(win_set)
        if len(sorted_wins) >= 2:
            ctx_windows: Optional[List[int]] = sorted_wins
            default_ctx_window: Optional[int] = (
                default_ctx if default_ctx in sorted_wins else sorted_wins[0]
            )
            ctx_window = sorted_wins[-1]
        else:
            ctx_windows = None
            default_ctx_window = None
            ctx_window = sorted_wins[0] if sorted_wins else 272000

        max_out_raw = item.get("max_output_tokens") or item.get("max_completion_tokens") or 128000
        try:
            max_tokens = int(max_out_raw) if max_out_raw is not None else 128000
        except (TypeError, ValueError):
            max_tokens = 128000

        modalities = item.get("input_modalities")
        if isinstance(modalities, list):
            vision = "image" in modalities
            audio_input = "audio" in modalities
        else:
            vision = bool(item.get("vision", True))
            audio_input = _model_is_gpt_63_plus(slug)

        efforts_raw = (
            item.get("supported_reasoning_levels")
            or item.get("supportedReasoningLevels")
            or item.get("reasoning_levels")
            or []
        )
        efforts: List[str] = []
        if isinstance(efforts_raw, list):
            for lv in efforts_raw:
                val = str(lv.get("effort") if isinstance(lv, dict) else lv or "").strip().lower()
                if val and val not in efforts:
                    efforts.append(val)
        default_effort = str(
            item.get("default_reasoning_level")
            or item.get("defaultReasoningLevel")
            or item.get("default_reasoning_effort")
            or item.get("defaultReasoningEffort")
            or item.get("default_effort")
            or ""
        ).strip().lower()
        if default_effort not in _VALID_REASONING_EFFORTS:
            default_effort = ""

        tiers_raw = item.get("service_tiers")
        tiers: List[str] = []
        if isinstance(tiers_raw, list):
            for t in tiers_raw:
                tid = str(t.get("id") if isinstance(t, dict) else t or "").strip()
                if tid and tid not in tiers:
                    tiers.append(tid)

        is_reasoning = bool(efforts) or any(
            k in slug.lower() for k in ("gpt-5", "gpt-6", "codex", "o1", "o3", "o4", "astra", "sol", "luna", "terra")
        )
        supports_search = item.get("supports_search_tool")
        if supports_search is None:
            supports_search = True
        entry_item = _build_model_entry(
            slug,
            display_name,
            context_window=ctx_window,
            context_windows=ctx_windows,
            default_context_window=default_ctx_window,
            max_tokens=max_tokens,
            vision=vision,
            tools=True,
            reasoning=is_reasoning,
            audio_input=audio_input,
            supports_search_tool=bool(supports_search),
            reasoning_efforts=efforts or None,
            service_tiers=tiers or None,
            description=str(item.get("description") or "").strip() or None,
        )
        if default_effort:
            entry_item["default_reasoning_effort"] = default_effort
        result.append(entry_item)
    return result


def _bound_call_id(raw_id: Any) -> str:
    s = str(raw_id or "").strip()
    if not s:
        return f"call_{secrets.token_hex(8)}"
    if len(s) <= 64:
        return s
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def _codex_tool_name(name: str) -> str:
    if _TOOL_NAME_OK_RE.match(name):
        return name
    cleaned = "".join(ch if _TOOL_NAME_OK_RE.match(ch) else "_" for ch in name)[:55]
    suffix = hashlib.sha256(name.encode("utf-8")).hexdigest()[:8]
    return f"{cleaned}_{suffix}"


def _stringify_content(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for block in content:
            if isinstance(block, dict):
                btype = block.get("type")
                if btype in ("text", "input_text", "output_text") and block.get("text"):
                    parts.append(str(block["text"]))
                elif btype in ("image", "image_url", "input_image", "image_ref"):
                    parts.append("[图片附件]")
                elif btype in ("audio", "input_audio", "audio_ref"):
                    parts.append("[音频附件]")
                elif btype in ("video", "video_ref", "input_video_reference"):
                    parts.append("[视频附件]")
            elif isinstance(block, str):
                parts.append(block)
        return "\n".join(parts)
    if isinstance(content, dict):
        return json.dumps(content, ensure_ascii=False)
    return str(content)


def _model_is_gpt_63_plus(model: str) -> bool:
    slug = str(model or "").strip()
    if "/" in slug:
        slug = slug.rsplit("/", 1)[-1].strip()
    m = _GPT_VERSION_RE.match(slug.lower())
    if not m:
        return False
    major = int(m.group(1))
    minor = int(m.group(2) or 0)
    return major > 6 or (major == 6 and minor >= 3)


def codex_model_supports_audio(model: str) -> bool:
    """判断 Codex 模型是否支持原生 ``input_audio``（如 GPT-6.3-Astra）。"""
    meta = _lookup_model_meta(model)
    if "audio_input" in meta:
        return bool(meta.get("audio_input"))
    return _model_is_gpt_63_plus(model)


def codex_model_supports_web_search(model: str) -> bool:
    """判断 Codex 模型是否支持原生 ``web_search`` 工具。"""
    meta = _lookup_model_meta(model)
    if "supports_search_tool" in meta:
        return bool(meta.get("supports_search_tool"))
    return True


def _codex_native_web_search_enabled() -> bool:
    flag = (os.getenv("LIURUYAN_CODEX_NATIVE_WEB_SEARCH", "1") or "1").strip().lower()
    return flag not in ("0", "false", "no", "off")


def _format_web_search_sources_line(action: Dict[str, Any]) -> str:
    """将 ``web_search_call.action.sources`` 规整为一行去重域名摘要。"""
    raw_sources = action.get("sources")
    if not isinstance(raw_sources, list) or not raw_sources:
        return ""
    seen_urls: set[str] = set()
    domains: List[str] = []
    seen_domains: set[str] = set()
    for src in raw_sources:
        url = str(src.get("url") if isinstance(src, dict) else src or "").strip()
        if not url or url in seen_urls:
            continue
        seen_urls.add(url)
        host = (urlsplit(url).hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        if host and host not in seen_domains:
            seen_domains.add(host)
            domains.append(host)
    if not domains:
        return ""
    shown = " · ".join(domains[:5])
    total = len(seen_urls)
    if len(domains) > 5:
        return f"来源：{shown} 等 {total} 个网页\n"
    if total > len(domains):
        return f"来源：{shown}（{total} 个网页）\n"
    return f"来源：{shown}\n"


def _format_web_search_action_note(item: Dict[str, Any]) -> Optional[str]:
    """将 Codex Responses API 原生 ``web_search_call`` 转为简洁可读的搜索进度提示。"""
    action = item.get("action")
    if not isinstance(action, dict):
        return None
    atype = str(action.get("type") or "").strip().lower()
    if atype == "search":
        queries = action.get("queries")
        qs = [str(q).strip() for q in queries if str(q).strip()] if isinstance(queries, list) else []
        if not qs and action.get("query"):
            qs = [str(action["query"]).strip()]
        sources_line = _format_web_search_sources_line(action)
        if qs:
            shown = " / ".join(qs)
            return f"\n🔍 [联网搜索] {shown}\n{sources_line}"
        return f"\n🔍 [联网搜索]\n{sources_line}"
    if atype == "open_page":
        url = str(action.get("url") or "").strip()
        if url:
            return f"\n🌐 [打开网页] {url}\n"
    if atype == "find_in_page":
        url = str(action.get("url") or "").strip()
        pat = str(action.get("pattern") or "").strip()
        if pat:
            return f"\n🔎 [页内查找] {pat}" + (f" ({url})" if url else "") + "\n"
    return None


def _convert_content_parts(
    raw_content: Any,
    *,
    text_type: str = "input_text",
    allow_images: bool = True,
    allow_audio: bool = False,
) -> List[Dict[str, Any]]:
    if raw_content is None:
        return []
    if isinstance(raw_content, str):
        return [{"type": text_type, "text": raw_content}] if raw_content else []
    if not isinstance(raw_content, list):
        txt = _stringify_content(raw_content)
        return [{"type": text_type, "text": txt}] if txt else []

    parts: List[Dict[str, Any]] = []
    for block in raw_content:
        if isinstance(block, str):
            if block:
                parts.append({"type": text_type, "text": block})
            continue
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype in ("text", "input_text", "output_text"):
            txt = str(block.get("text") or "")
            if txt:
                parts.append({"type": text_type, "text": txt})
        elif btype in ("image_url", "input_image") and text_type == "input_text":
            img_obj = block.get("image_url")
            url_val = img_obj.get("url") if isinstance(img_obj, dict) else str(img_obj or "")
            if url_val and allow_images:
                parts.append({"type": "input_image", "image_url": url_val, "detail": "auto"})
            elif url_val:
                parts.append({"type": "input_text", "text": "[当前模型不支持图片输入，已省略图片]"})
        elif btype == "image" and text_type == "input_text" and isinstance(block.get("source"), dict):
            src = block["source"]
            if src.get("type") == "base64" and src.get("data"):
                if allow_images:
                    mt = src.get("media_type") or "image/png"
                    parts.append({
                        "type": "input_image",
                        "image_url": f"data:{mt};base64,{src['data']}",
                        "detail": "auto",
                    })
                else:
                    parts.append({"type": "input_text", "text": "[当前模型不支持图片输入，已省略图片]"})
        elif btype == "audio" and text_type == "input_text" and isinstance(block.get("source"), dict):
            src = block["source"]
            if src.get("type") == "base64" and src.get("data"):
                if allow_audio:
                    mt = src.get("media_type") or "audio/mp4"
                    parts.append({
                        "type": "input_audio",
                        "audio_url": f"data:{mt};base64,{src['data']}",
                    })
                else:
                    parts.append({"type": "input_text", "text": "[当前模型不支持原生音频输入，已省略音频]"})
        elif btype == "input_audio" and text_type == "input_text":
            aurl = block.get("audio_url")
            if isinstance(aurl, str) and aurl:
                if allow_audio:
                    parts.append({"type": "input_audio", "audio_url": aurl})
                else:
                    parts.append({"type": "input_text", "text": "[当前模型不支持原生音频输入，已省略音频]"})
        elif btype in ("video_ref", "input_video_reference", "video") and text_type == "input_text":
            vid = str(block.get("video_id") or block.get("sha256") or "?")[:16]
            parts.append({
                "type": "input_text",
                "text": f"[视频引用 id={vid}（Codex 通道不支持 video_read，可调用 read_file 读取该视频关键帧与音轨）]",
            })
        elif btype in ("image_ref", "audio_ref") and text_type == "input_text":
            sha = str(block.get("sha256") or "?")[:8]
            label = "图片" if btype == "image_ref" else "音频"
            parts.append({"type": "input_text", "text": f"[{label}附件未加载: sha256={sha}...]"})
    return parts


def _instructions_after_input(model: str) -> bool:
    """GPT-6.2 及以上型号会将顶层 instructions 拼到 input 之后（不参与前缀缓存）；
    返回 True 时应将客户端/柳如烟的系统指令放到 input 首条 developer 消息中。
    """
    slug = str(model or "").strip()
    if "/" in slug:
        slug = slug.rsplit("/", 1)[-1].strip()
    m = _GPT_VERSION_RE.match(slug.lower())
    if not m:
        return False
    major = int(m.group(1))
    minor = int(m.group(2) or 0)
    return major > 6 or (major == 6 and minor >= 2)


def _build_responses_payload(
    model: str,
    messages: List[Dict[str, Any]],
    *,
    allow_images: bool = True,
    allow_audio: bool = False,
    enable_native_web_search: bool = False,
    tools: Any = None,
    tool_choice: Any = None,
    reasoning_effort: Any = None,
    session_id: Optional[str] = None,
) -> Tuple[Dict[str, Any], Dict[str, str], str]:
    """将柳如烟内部消息列表与工具定义转换为 Codex Responses API 请求体。"""
    instructions_parts: List[str] = []
    seen_system: set[str] = set()
    input_items: List[Dict[str, Any]] = []
    known_call_ids: set[str] = set()
    tool_name_reverse: Dict[str, str] = {}

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        raw_content = msg.get("content")

        if role == "system":
            sys_txt = _stringify_content(raw_content).strip()
            if sys_txt and sys_txt not in seen_system:
                seen_system.add(sys_txt)
                instructions_parts.append(sys_txt)
            continue

        if role == "developer":
            parts = _convert_content_parts(raw_content, text_type="input_text", allow_images=allow_images, allow_audio=allow_audio)
            if parts:
                input_items.append({"type": "message", "role": "developer", "content": parts})
            continue

        if role == "assistant":
            parts = _convert_content_parts(raw_content, text_type="output_text", allow_images=False)
            if parts:
                input_items.append({"type": "message", "role": "assistant", "content": parts})
            if isinstance(raw_content, list):
                for idx, block in enumerate(raw_content):
                    if not isinstance(block, dict) or block.get("type") != "tool_use":
                        continue
                    orig_name = str(block.get("name") or "").strip()
                    if not orig_name:
                        continue
                    safe_name = _codex_tool_name(orig_name)
                    tool_name_reverse.setdefault(safe_name, orig_name)
                    call_id = _bound_call_id(block.get("id") or f"call_{idx}")
                    fn_args = block.get("input", {})
                    if not isinstance(fn_args, str):
                        fn_args = json.dumps(fn_args, ensure_ascii=False)
                    known_call_ids.add(call_id)
                    input_items.append({
                        "type": "function_call",
                        "call_id": call_id,
                        "name": safe_name,
                        "arguments": fn_args,
                    })
            raw_tcs = msg.get("tool_calls")
            if isinstance(raw_tcs, list):
                for idx, tc in enumerate(raw_tcs):
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    orig_name = str(fn.get("name") or tc.get("name") or "").strip()
                    if not orig_name:
                        continue
                    safe_name = _codex_tool_name(orig_name)
                    tool_name_reverse.setdefault(safe_name, orig_name)
                    call_id = _bound_call_id(tc.get("id") or f"call_{idx}")
                    fn_args = fn.get("arguments")
                    if fn_args is None:
                        fn_args = tc.get("arguments", "{}")
                    if not isinstance(fn_args, str):
                        fn_args = json.dumps(fn_args, ensure_ascii=False)
                    known_call_ids.add(call_id)
                    input_items.append({
                        "type": "function_call",
                        "call_id": call_id,
                        "name": safe_name,
                        "arguments": fn_args,
                    })
            continue

        if role == "tool":
            call_id = _bound_call_id(msg.get("tool_call_id"))
            out_txt = _stringify_content(raw_content)
            if call_id in known_call_ids:
                input_items.append({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": out_txt,
                })
            else:
                tname = str(msg.get("name") or "tool")
                snippet = out_txt[:16000] + ("\n...[truncated]" if len(out_txt) > 16000 else "")
                input_items.append({
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": f"[Previous {tname} result; call_id={call_id}]: {snippet}"}],
                })
            continue

        if isinstance(raw_content, list):
            pending_user_blocks: List[Dict[str, Any]] = []
            for block in raw_content:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    if pending_user_blocks:
                        parts = _convert_content_parts(pending_user_blocks, text_type="input_text", allow_images=allow_images, allow_audio=allow_audio)
                        if parts:
                            input_items.append({"type": "message", "role": "user", "content": parts})
                        pending_user_blocks = []
                    call_id = _bound_call_id(block.get("tool_use_id") or block.get("call_id"))
                    out_txt = _stringify_content(block.get("content"))
                    if call_id in known_call_ids:
                        input_items.append({
                            "type": "function_call_output",
                            "call_id": call_id,
                            "output": out_txt,
                        })
                    else:
                        snippet = out_txt[:16000] + ("\n...[truncated]" if len(out_txt) > 16000 else "")
                        input_items.append({
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": f"[Previous tool result; call_id={call_id}]: {snippet}"}],
                        })
                else:
                    pending_user_blocks.append(block)
            if pending_user_blocks:
                parts = _convert_content_parts(pending_user_blocks, text_type="input_text", allow_images=allow_images, allow_audio=allow_audio)
                if parts:
                    input_items.append({"type": "message", "role": "user", "content": parts})
        else:
            parts = _convert_content_parts(raw_content, text_type="input_text", allow_images=allow_images, allow_audio=allow_audio)
            if parts:
                input_items.append({"type": "message", "role": "user", "content": parts})

    raw_sys = "\n\n".join(instructions_parts).strip()
    cache_sys = raw_sys or "You are a helpful AI assistant."
    after_input = _instructions_after_input(model)

    if after_input:
        dev_text = raw_sys or (
            ""
            if any(it.get("role") == "developer" for it in input_items)
            else "You are a helpful AI assistant."
        )
        if dev_text:
            input_items.insert(
                0,
                {
                    "type": "message",
                    "role": "developer",
                    "content": [{"type": "input_text", "text": dev_text}],
                },
            )

    # 会话缓存亲和键：与 Codex CLI 一致，保证前缀缓存稳定命中
    if session_id and str(session_id).strip():
        seed = str(session_id).strip().encode("utf-8", "replace")
    else:
        first_user = next(
            (json.dumps(it, ensure_ascii=False, sort_keys=True) for it in input_items if it.get("role") == "user"),
            "",
        )
        seed = f"{cache_sys}\n{first_user}".encode("utf-8", "replace")
    cache_key = str(uuid.UUID(bytes=hashlib.sha256(seed).digest()[:16]))

    payload: Dict[str, Any] = {
        "model": model,
        **({} if after_input else {"instructions": cache_sys}),
        "input": input_items,
        "stream": True,
        "store": False,
        "prompt_cache_key": cache_key,
        "text": {"verbosity": "medium"},
    }

    cleaned_tools: List[Dict[str, Any]] = []
    native_web_search_added = False
    replaced_web_search_fn = False
    if isinstance(tools, list):
        for t in tools:
            if not isinstance(t, dict):
                continue
            ttype = str(t.get("type") or "").strip()
            if ttype in ("web_search", "web_search_2025_08_26"):
                if not native_web_search_added:
                    cleaned_tools.append(dict(t))
                    native_web_search_added = True
                continue
            fn = t.get("function") if ttype == "function" and isinstance(t.get("function"), dict) else t
            orig_name = str(fn.get("name") or "").strip()
            if not orig_name:
                continue
            if enable_native_web_search and orig_name == "web_search":
                if not native_web_search_added:
                    cleaned_tools.append({
                        "type": "web_search",
                        "external_web_access": True,
                    })
                    native_web_search_added = True
                replaced_web_search_fn = True
                continue
            safe_name = _codex_tool_name(orig_name)
            tool_name_reverse[safe_name] = orig_name
            params = fn.get("parameters") or fn.get("input_schema") or {"type": "object", "properties": {}}
            cleaned_tools.append({
                "type": "function",
                "name": safe_name,
                "description": str(fn.get("description") or ""),
                "parameters": params,
                "strict": False,
            })

    if cleaned_tools:
        payload["tools"] = cleaned_tools
        payload["parallel_tool_calls"] = True
        if isinstance(tool_choice, dict):
            fn_obj = tool_choice.get("function") if isinstance(tool_choice.get("function"), dict) else tool_choice
            tc_name = str(fn_obj.get("name") or "").strip()
            if replaced_web_search_fn and tc_name == "web_search":
                payload["tool_choice"] = {"type": "web_search"}
            elif tc_name:
                payload["tool_choice"] = {"type": "function", "name": _codex_tool_name(tc_name)}
            else:
                payload["tool_choice"] = "auto"
        elif tool_choice in ("auto", "none", "required"):
            payload["tool_choice"] = tool_choice
        else:
            payload["tool_choice"] = "auto"

    effort = str(reasoning_effort or "").strip().lower()
    if effort in _VALID_REASONING_EFFORTS:
        if effort == "none":
            payload["reasoning"] = {"effort": "none"}
        else:
            if effort == "max":
                model_meta = _lookup_model_meta(model)
                supported = set(model_meta.get("reasoning_efforts") or [])
                if supported and "max" not in supported and "xhigh" in supported:
                    effort = "xhigh"
            payload["reasoning"] = {"effort": effort, "summary": "auto"}
            payload["include"] = ["reasoning.encrypted_content"]
    else:
        payload["include"] = ["reasoning.encrypted_content"]

    if native_web_search_added:
        inc = payload.setdefault("include", [])
        if "web_search_call.action.sources" not in inc:
            inc.append("web_search_call.action.sources")

    return payload, tool_name_reverse, cache_key


def _format_reset_window(reset_at: Any, reset_after_sec: Any) -> Tuple[str, str, str]:
    now_ts = time.time()
    target_ts: Optional[float] = None
    try:
        if reset_at is not None:
            num = float(reset_at)
            if num > 0:
                target_ts = num / 1000.0 if num > 10_000_000_000 else num
    except (TypeError, ValueError):
        if isinstance(reset_at, str) and reset_at.strip():
            try:
                s = reset_at.strip()
                if s.endswith("Z"):
                    s = s[:-1] + "+00:00"
                target_ts = datetime.fromisoformat(s).timestamp()
            except ValueError:
                target_ts = None

    rem_sec: Optional[float] = None
    if target_ts is not None:
        rem_sec = max(0.0, target_ts - now_ts)
    else:
        try:
            if reset_after_sec is not None:
                rem_sec = max(0.0, float(reset_after_sec))
                target_ts = now_ts + rem_sec
        except (TypeError, ValueError):
            rem_sec = None

    reset_in = ""
    if rem_sec is not None:
        total_mins = int(rem_sec // 60)
        days, rem_m = divmod(total_mins, 24 * 60)
        hours, mins = divmod(rem_m, 60)
        if days > 0:
            reset_in = f"{days}d {hours}h"
        elif hours > 0:
            reset_in = f"{hours}h {mins}m"
        else:
            reset_in = f"{max(1, mins)}m" if rem_sec > 0 else "即将重置"

    reset_formatted = ""
    reset_iso = ""
    if target_ts is not None:
        dt = datetime.fromtimestamp(target_ts).astimezone()
        reset_formatted = dt.strftime("%m/%d %H:%M")
        reset_iso = dt.isoformat()

    return reset_iso, reset_in, reset_formatted


def _build_quota_summary(data: Dict[str, Any]) -> Dict[str, Any]:
    plan_raw = data.get("plan_type")
    plan_lbl = _plan_label(plan_raw) or "ChatGPT"
    rate_limit = data.get("rate_limit") if isinstance(data.get("rate_limit"), dict) else {}

    buckets: List[Dict[str, Any]] = []

    def _add_window(win: Any, bid: str, default_label: str, default_window: str) -> None:
        if not isinstance(win, dict):
            return
        try:
            used_pct = float(win.get("used_percent"))
        except (TypeError, ValueError):
            return
        rem_pct = round(max(0.0, min(100.0, 100.0 - used_pct)), 1)
        sec_span = win.get("limit_window_seconds")
        label = default_label
        window_tag = default_window
        try:
            secs = int(sec_span)
            if secs >= 6 * 86400:
                label = f"{secs // 86400} 天周窗口"
                window_tag = "weekly"
            elif secs >= 3600:
                label = f"{secs // 3600} 小时窗口"
                window_tag = "5h"
        except (TypeError, ValueError):
            pass

        reset_iso, reset_in, reset_fmt = _format_reset_window(
            win.get("reset_at"),
            win.get("reset_after_seconds"),
        )
        buckets.append({
            "bucket_id": bid,
            "display_name": label,
            "window": window_tag,
            "remaining_fraction": round(rem_pct / 100.0, 4),
            "percentage": rem_pct,
            "reset_time": reset_iso,
            "reset_in": reset_in or "充裕",
            "reset_formatted": reset_fmt,
            "description": f"已用 {round(used_pct, 1)}%" + (f" · 重置 {reset_fmt}" if reset_fmt else ""),
        })

    _add_window(rate_limit.get("primary_window"), "codex_5h", "5 小时窗口", "5h")
    _add_window(rate_limit.get("secondary_window"), "codex_weekly", "7 天周窗口", "weekly")

    credits = data.get("credits") if isinstance(data.get("credits"), dict) else {}
    if credits.get("has_credits") or credits.get("unlimited"):
        bal = credits.get("balance")
        bal_str = "无限" if credits.get("unlimited") else (str(bal) if bal is not None else "可用")
        buckets.append({
            "bucket_id": "codex_credits",
            "display_name": "附加 Credits",
            "window": "credits",
            "remaining_fraction": 1.0,
            "percentage": 100.0,
            "reset_time": "",
            "reset_in": f"{bal_str}",
            "reset_formatted": "超额自动抵扣",
            "description": f"余额: {bal_str}",
        })

    reset_credits = data.get("rate_limit_reset_credits") if isinstance(data.get("rate_limit_reset_credits"), dict) else {}
    avail_cards = reset_credits.get("available_count")
    if avail_cards is not None:
        try:
            cards_n = int(avail_cards)
            buckets.append({
                "bucket_id": "codex_reset_cards",
                "display_name": "重置卡",
                "window": "credits",
                "remaining_fraction": 1.0 if cards_n > 0 else 0.0,
                "percentage": 100.0 if cards_n > 0 else 0.0,
                "reset_time": "",
                "reset_in": f"{cards_n} 张",
                "reset_formatted": "可用重置卡",
                "description": f"当前可用重置卡: {cards_n} 张",
            })
        except (TypeError, ValueError):
            pass

    allowed = rate_limit.get("allowed")
    status_note = f"订阅类型：{plan_lbl}"
    if allowed is False:
        status_note += " · 当前窗口已达上限"

    return {
        "ok": True,
        "cached": False,
        "fetched_at": time.time(),
        "gemini": {},
        "claude": {},
        "groups": [
            {
                "display_name": f"Codex 订阅配额 ({plan_lbl})",
                "description": status_note,
                "buckets": buckets,
            }
        ],
    }


def _extract_reset_seconds(body_text: str) -> int:
    m_after = re.search(
        r'"?resets?_(?:in|after)_seconds"?\s*[:=]\s*"?(\d+(?:\.\d+)?)"?',
        body_text,
        re.I,
    )
    if m_after:
        try:
            return max(60, int(float(m_after.group(1))))
        except ValueError:
            pass
    m_at = re.search(r'"?resets?_at"?\s*[:=]\s*"?(\d+(?:\.\d+)?)"?', body_text, re.I)
    if m_at:
        try:
            ts = float(m_at.group(1))
            if ts > 10_000_000_000:
                ts /= 1000.0
            delta = int(ts - time.time())
            if delta > 0:
                return max(60, delta)
        except ValueError:
            pass
    return 1800


def _local_codex_auth_path() -> Optional[Path]:
    candidates: List[Path] = []
    codex_home = os.getenv("CODEX_HOME", "").strip()
    if codex_home:
        candidates.append(Path(codex_home) / "auth.json")
    candidates.append(Path.home() / ".codex" / "auth.json")
    for p in candidates:
        try:
            if p.is_file():
                return p
        except OSError:
            continue
    return None


def _parse_codex_auth_payload(raw_data: Any) -> Dict[str, Any]:
    if not isinstance(raw_data, dict):
        raise ValueError("凭据 JSON 必须为对象")
    if str(raw_data.get("auth_mode") or "").strip().lower() == "apikey":
        raise ValueError("检测到 API Key 模式配置；请改用 ChatGPT 订阅账号登录或导入")
    tokens = raw_data.get("tokens") if isinstance(raw_data.get("tokens"), dict) else raw_data
    access_token = str(tokens.get("access_token") or tokens.get("accessToken") or "").strip()
    refresh_token = str(tokens.get("refresh_token") or tokens.get("refreshToken") or "").strip()
    id_token = str(tokens.get("id_token") or tokens.get("idToken") or "").strip()
    account_id = str(
        tokens.get("account_id")
        or tokens.get("accountId")
        or tokens.get("chatgpt_account_id")
        or ""
    ).strip()
    email = str(raw_data.get("email") or tokens.get("email") or "").strip()
    if not access_token and not refresh_token:
        raise ValueError("未在 JSON 中找到有效的 access_token 或 refresh_token")
    return {
        "access_token": access_token,
        "refresh_token": refresh_token,
        "id_token": id_token,
        "account_id": account_id,
        "email": email,
    }


class CodexAdapter(BaseAccountAdapter):
    provider_id = CODEX_PROVIDER_ID
    display_name = "OpenAI Codex"
    sub_title = "ChatGPT 订阅实验通道"
    author = "OpenAI"
    icon = "codex"

    @staticmethod
    def _headers(
        access_token: str,
        account_id: str = "",
        *,
        stream: bool = False,
        include_version: bool = True,
        cache_key: Optional[str] = None,
        model: Optional[str] = None,
        request_id: Optional[str] = None,
        service_tier: Optional[str] = None,
    ) -> Dict[str, str]:
        ver = _resolve_codex_client_version()
        headers: Dict[str, str] = {
            "Authorization": f"Bearer {access_token}",
            "originator": CODEX_ORIGINATOR,
            "User-Agent": _codex_user_agent(ver),
            "Accept": "text/event-stream" if stream else "application/json",
        }
        if include_version:
            headers["version"] = ver
            headers["OpenAI-Beta"] = "responses=experimental"
        if account_id:
            headers["ChatGPT-Account-Id"] = account_id
        if stream:
            headers["Content-Type"] = "application/json"
            headers["x-client-request-id"] = request_id or str(uuid.uuid4())
            if cache_key:
                headers["session-id"] = cache_key
                headers["thread-id"] = cache_key
            if model:
                hint = f"model={model}"
                if service_tier:
                    hint += f";tier={service_tier}"
                headers["X-Codex-Routing-Hint"] = hint
        return headers

    def generate_auth_params(self, redirect_uri: str = CODEX_REDIRECT_URI) -> Dict[str, Any]:
        verifier, challenge = _generate_pkce()
        state = secrets.token_hex(32)
        query = urlencode({
            "response_type": "code",
            "client_id": CODEX_CLIENT_ID,
            "redirect_uri": redirect_uri,
            "scope": CODEX_SCOPES,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "id_token_add_organizations": "true",
            "codex_cli_simplified_flow": "true",
            "state": state,
            "originator": CODEX_ORIGINATOR,
        })
        return {
            "auth_url": f"{CODEX_AUTHORIZE_URL}?{query}",
            "state": state,
            "code_verifier": verifier,
        }

    async def exchange_token(
        self,
        code: str,
        redirect_uri: str = CODEX_REDIRECT_URI,
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        if not code_verifier:
            raise RuntimeError("缺少 PKCE code_verifier，请重新发起登录")
        form_data = {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "client_id": CODEX_CLIENT_ID,
            "code_verifier": code_verifier,
        }
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                CODEX_TOKEN_URL,
                data=form_data,
                headers={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Accept": "application/json",
                    "originator": CODEX_ORIGINATOR,
                    "User-Agent": _codex_user_agent(),
                },
            )
        body = response.json() if response.content else {}
        if response.status_code >= 400 or not isinstance(body, dict) or not body.get("access_token"):
            err_msg = ""
            if isinstance(body, dict):
                err_obj = body.get("error")
                err_msg = str(
                    body.get("error_description")
                    or (err_obj.get("message") if isinstance(err_obj, dict) else err_obj)
                    or body.get("message")
                    or ""
                ).strip()
            raise RuntimeError(err_msg or f"Codex 授权码兑换失败 (HTTP {response.status_code})")

        access_token = str(body["access_token"])
        refresh_token = str(body.get("refresh_token") or "")
        id_token = str(body.get("id_token") or "")
        return {
            "access_token": access_token,
            "refresh_token": refresh_token,
            "id_token": id_token,
            "expires_at": _jwt_exp(access_token, body.get("expires_in")),
        }

    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        if not refresh_token:
            raise RuntimeError("invalid_grant: Codex 账号缺少 refresh_token，请重新登录")
        async with httpx.AsyncClient(timeout=25.0) as client:
            response = await client.post(
                CODEX_TOKEN_URL,
                json={
                    "client_id": CODEX_CLIENT_ID,
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_token,
                    "refresh_reason": "proactive_expiry",
                },
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "originator": CODEX_ORIGINATOR,
                    "User-Agent": _codex_user_agent(),
                },
            )
        body = response.json() if response.content else {}
        if response.status_code >= 400 or not isinstance(body, dict) or not body.get("access_token"):
            raw_text = response.text[:300] if hasattr(response, "text") else ""
            if response.status_code in (400, 401, 403) and _is_permanent_refresh_error(raw_text):
                raise RuntimeError(f"invalid_grant: Codex 登录态已过期或撤销 ({response.status_code})，请重新登录")
            raise RuntimeError(f"Codex Token 刷新失败 (HTTP {response.status_code}): {raw_text}")

        new_access = str(body["access_token"])
        new_refresh = str(body.get("refresh_token") or refresh_token)
        new_id = str(body.get("id_token") or "")
        return {
            "access_token": new_access,
            "refresh_token": new_refresh,
            "id_token": new_id,
            "expires_at": _jwt_exp(new_access, body.get("expires_in")),
        }

    async def _force_refresh_for_token(
        self, stale_access_token: str
    ) -> Tuple[Optional[str], str, Optional[str]]:
        """遇到 401 token_expired 时加锁执行单次强制续签；若 RT 永久失效则落盘标记，避免死循环重刷。"""
        try:
            from ..manager import ComputeAccountsManager

            mgr = ComputeAccountsManager.get_instance()
        except Exception:
            return None, "", None

        accs = mgr._accounts.get(CODEX_PROVIDER_ID, [])
        target = next((a for a in accs if a.get("access_token") == stale_access_token), None)
        if not target:
            return None, "", None

        lock_key = str(target.get("id") or target.get("email") or "codex")
        async with mgr.get_refresh_lock(CODEX_PROVIDER_ID, lock_key):
            live_accs = mgr._accounts.get(CODEX_PROVIDER_ID, [])
            acc = next(
                (a for a in live_accs if target.get("id") and a.get("id") == target.get("id")),
                target,
            )
            cur_tok = str(acc.get("access_token") or "")
            if cur_tok and cur_tok != stale_access_token:
                return cur_tok, str(acc.get("chatgpt_account_id") or ""), None

            if acc.get("auth_error_code") == "RT_EXPIRED":
                return None, "", str(acc.get("auth_error") or "Refresh Token 已失效，请重新登录")

            rt = str(acc.get("refresh_token") or "")
            if not rt:
                return None, "", None

            try:
                refreshed = await self.refresh_access_token(rt)
                new_at = str(refreshed["access_token"])
                acc["access_token"] = new_at
                acc["expires_at"] = refreshed.get("expires_at") or _jwt_exp(new_at)
                if refreshed.get("refresh_token"):
                    acc["refresh_token"] = refreshed["refresh_token"]
                if refreshed.get("id_token"):
                    acc["id_token"] = refreshed["id_token"]
                acc.pop("auth_error", None)
                acc.pop("auth_error_code", None)
                mgr._save()
                ident = _extract_account_identity(
                    new_at,
                    id_token=str(acc.get("id_token") or ""),
                    explicit_account_id=str(acc.get("chatgpt_account_id") or ""),
                )
                return new_at, str(ident.get("chatgpt_account_id") or acc.get("chatgpt_account_id") or ""), None
            except Exception as exc:
                if _is_permanent_refresh_error(str(exc)):
                    acc["auth_error_code"] = "RT_EXPIRED"
                    acc["auth_error"] = "Codex 登录态已撤销或在其他端被轮换失效，请重新登录"
                    mgr._save()
                    return None, "", acc["auth_error"]
                logger.debug("[Codex] 401 强制单次刷新失败: %s", exc)
                return None, "", None

    async def fetch_user_info(self, access_token: str, id_token: str = "", account_id: str = "") -> Dict[str, Any]:
        meta = _lookup_account_meta(access_token)
        eff_id_token = id_token or str(meta.get("id_token") or "")
        eff_account_id = account_id or str(meta.get("chatgpt_account_id") or "")
        ident = _extract_account_identity(
            access_token,
            id_token=eff_id_token,
            explicit_account_id=eff_account_id,
            explicit_email=str(meta.get("email") or ""),
        )
        return ident

    async def _fetch_live_catalog(self, access_token: str) -> List[Dict[str, Any]]:
        meta = _lookup_account_meta(access_token)
        ident = _extract_account_identity(
            access_token,
            id_token=str(meta.get("id_token") or ""),
            explicit_account_id=str(meta.get("chatgpt_account_id") or ""),
        )
        headers = self._headers(access_token, ident.get("chatgpt_account_id") or "")
        ver = _resolve_codex_client_version()
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.get(
                f"{CODEX_MODELS_URL}?client_version={ver}",
                headers=headers,
            )
        if response.status_code in (401, 403):
            raise RuntimeError(f"Codex 登录态已失效 (HTTP {response.status_code})，请重新登录")
        if response.status_code >= 400:
            raise RuntimeError(f"Codex 模型目录请求失败 (HTTP {response.status_code}): {response.text[:200]}")
        body = response.json() if response.content else {}
        models = _parse_codex_models(body)
        if not models:
            raise RuntimeError("Codex 上游未返回可用模型列表")
        return models

    async def fetch_recommended_models(
        self,
        access_token: str,
        project_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if not access_token:
            return list(CODEX_FALLBACK_MODELS)
        return await self._fetch_live_catalog(access_token)

    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        if not access_token:
            return list(CODEX_FALLBACK_MODELS)
        models = await self._fetch_live_catalog(access_token)
        return models or list(CODEX_FALLBACK_MODELS)

    async def test_connection(self, access_token: str) -> Dict[str, Any]:
        started = time.monotonic()
        try:
            models = await self._fetch_live_catalog(access_token)
            return {
                "ok": True,
                "latency_ms": int((time.monotonic() - started) * 1000),
                "model_count": len(models),
            }
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    async def fetch_user_quota_summary(
        self,
        access_token: str,
        project_id: Optional[str] = None,
        force_refresh: bool = False,
        account_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        meta = _lookup_account_meta(access_token)
        ident = _extract_account_identity(
            access_token,
            id_token=str(meta.get("id_token") or ""),
            explicit_account_id=str(meta.get("chatgpt_account_id") or ""),
        )
        headers = self._headers(
            access_token,
            ident.get("chatgpt_account_id") or "",
            include_version=False,
        )
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(CODEX_USAGE_URL, headers=headers)
                if resp.status_code == 401 and _is_token_expired_401(resp.status_code, resp.text):
                    new_tok, new_acct_id, refresh_err = await self._force_refresh_for_token(access_token)
                    if refresh_err:
                        return {
                            "ok": False,
                            "error_code": "RT_EXPIRED",
                            "error": refresh_err,
                            "status_code": 401,
                        }
                    if new_tok:
                        headers = self._headers(
                            new_tok,
                            new_acct_id or ident.get("chatgpt_account_id") or "",
                            include_version=False,
                        )
                        resp = await client.get(CODEX_USAGE_URL, headers=headers)
            if resp.status_code in (401, 403):
                return {
                    "ok": False,
                    "error_code": "AT_EXPIRED",
                    "error": f"Codex 登录态已失效 (HTTP {resp.status_code})",
                    "status_code": resp.status_code,
                }
            if resp.status_code == 429:
                return {
                    "ok": False,
                    "rate_limited": True,
                    "error_code": "RATE_LIMITED",
                    "error": "Codex 配额查询过于频繁 (429)",
                    "status_code": 429,
                }
            if resp.status_code >= 400:
                return {"ok": False, "error": f"Codex 配额接口异常 (HTTP {resp.status_code})"}
            body = resp.json() if resp.content else {}
            if not isinstance(body, dict):
                return {"ok": False, "error": "Codex 配额接口返回格式异常"}
            return _build_quota_summary(body)
        except Exception as exc:
            return {"ok": False, "error": f"Codex 配额查询异常: {exc}"}

    @staticmethod
    def _classify_http_error(status_code: int, raw_body: str) -> Dict[str, Any]:
        detail = raw_body.strip()[:400]
        err_code_raw = ""
        try:
            parsed = json.loads(raw_body)
            if isinstance(parsed, dict):
                err_obj = parsed.get("error") if isinstance(parsed.get("error"), dict) else {}
                err_code_raw = str(err_obj.get("code") or err_obj.get("type") or parsed.get("code") or "").strip()
                detail = str(err_obj.get("message") or parsed.get("detail") or parsed.get("message") or detail).strip()
        except (ValueError, TypeError):
            pass

        low = f"{err_code_raw} {detail}".lower()
        if status_code in (401, 403):
            return {
                "type": "error",
                "status_code": status_code,
                "error_code": "AT_EXPIRED",
                "error": f"Codex 鉴权失效 (HTTP {status_code}): {detail}",
            }
        if status_code == 429 or any(p in low for p in _DROPPED_QUOTA_PHRASES):
            cooldown = _extract_reset_seconds(raw_body)
            return {
                "type": "error",
                "status_code": 429,
                "error_code": "CODEX_QUOTA_EXCEEDED",
                "cooldown_seconds": cooldown,
                "no_retry": True,
                "error": f"Codex 账号额度或速率受限 (429): {detail}",
            }
        if status_code == 400 and "not supported when using codex with a chatgpt account" in low:
            return {
                "type": "error",
                "status_code": 400,
                "error_code": "CODEX_PLAN_RESTRICTED",
                "no_retry": True,
                "error": f"当前 ChatGPT 订阅账号不支持该模型: {detail}",
            }
        return {"type": "error", "status_code": status_code, "error": f"Codex 网关 HTTP {status_code}: {detail}"}

    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        if not access_token:
            yield {"type": "error", "status_code": 401, "error": "Codex 未提供有效凭据，请先登录。"}
            return

        meta = _lookup_account_meta(access_token)
        ident = _extract_account_identity(
            access_token,
            id_token=str(meta.get("id_token") or ""),
            explicit_account_id=str(meta.get("chatgpt_account_id") or ""),
        )
        model_meta = _lookup_model_meta(model)
        allow_images = bool(model_meta.get("vision", True))
        allow_audio = codex_model_supports_audio(model)
        enable_native_ws = kwargs.get("enable_native_web_search")
        if enable_native_ws is None:
            enable_native_ws = codex_model_supports_web_search(model) and _codex_native_web_search_enabled()

        payload, tool_name_reverse, cache_key = _build_responses_payload(
            model,
            messages,
            allow_images=allow_images,
            allow_audio=allow_audio,
            enable_native_web_search=bool(enable_native_ws),
            tools=kwargs.get("tools"),
            tool_choice=kwargs.get("tool_choice"),
            reasoning_effort=kwargs.get("reasoning_effort"),
            session_id=kwargs.get("session_id") or kwargs.get("conversation_id"),
        )
        current_token = access_token
        current_acct_id = ident.get("chatgpt_account_id") or ""
        headers = self._headers(
            current_token,
            current_acct_id,
            stream=True,
            cache_key=cache_key,
            model=model,
        )
        body_bytes, content_encoding = _encode_responses_body(payload)
        if content_encoding:
            headers["Content-Encoding"] = content_encoding

        # Responses API 工具状态追踪：key 为 output_index（或 item_id）
        timeout = httpx.Timeout(connect=20.0, read=180.0, write=60.0, pool=10.0)
        has_effective_output = False
        refreshed_401 = False
        transient_retries = 0
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)

        while True:
            tool_slots: Dict[str, Dict[str, Any]] = {}
            tool_order: List[str] = []
            emitted_tool_keys: set[str] = set()
            ws_started_at: Dict[str, float] = {}
            streamed_text = ""
            last_usage: Optional[Dict[str, Any]] = None
            terminal_done = False
            attempt_had_thinking = False
            attempt_has_output = False
            reasoning_fmt = ResponsesReasoningFormatter()

            def _get_slot(event: Dict[str, Any], item: Optional[Dict[str, Any]] = None) -> Tuple[str, Dict[str, Any]]:
                key = ""
                if event.get("output_index") is not None:
                    key = f"idx:{event['output_index']}"
                elif event.get("item_id"):
                    key = f"id:{event['item_id']}"
                elif isinstance(item, dict) and item.get("id"):
                    key = f"id:{item['id']}"
                else:
                    key = f"seq:{len(tool_order)}"
                if key not in tool_slots:
                    tool_slots[key] = {"call_id": "", "name": "", "arguments": ""}
                    tool_order.append(key)
                return key, tool_slots[key]

            def _emit_slot(key: str) -> Optional[Dict[str, Any]]:
                if key in emitted_tool_keys:
                    return None
                slot = tool_slots.get(key)
                if not slot or not slot.get("name"):
                    return None
                emitted_tool_keys.add(key)
                safe_name = str(slot["name"])
                orig_name = tool_name_reverse.get(safe_name, safe_name)
                return {
                    "type": "tool_call",
                    "id": str(slot.get("call_id") or f"call_{secrets.token_hex(6)}"),
                    "name": orig_name,
                    "arguments": str(slot.get("arguments") or "{}"),
                }

            req_headers = dict(headers)
            if refreshed_401 or transient_retries > 0:
                req_headers["Authorization"] = f"Bearer {current_token}"
                req_headers["x-client-request-id"] = str(uuid.uuid4())
                if current_acct_id:
                    req_headers["ChatGPT-Account-Id"] = current_acct_id

            try:
                # 每次尝试使用独立 AsyncClient（且禁用 h2），避免复用已损坏的 TLS/代理连接
                async with httpx.AsyncClient(timeout=timeout, http2=False) as client:
                    async with client.stream(
                        "POST",
                        CODEX_RESPONSES_URL,
                        content=body_bytes,
                        headers=req_headers,
                    ) as response:
                        if response.status_code >= 400:
                            raw_err = (await response.aread()).decode("utf-8", "replace")
                            if not refreshed_401 and _is_token_expired_401(response.status_code, raw_err):
                                refreshed_401 = True
                                new_tok, new_acct_id, refresh_err = await self._force_refresh_for_token(current_token)
                                if refresh_err:
                                    yield {
                                        "type": "error",
                                        "status_code": 401,
                                        "error_code": "RT_EXPIRED",
                                        "error": refresh_err,
                                    }
                                    return
                                if new_tok:
                                    current_token = new_tok
                                    if new_acct_id:
                                        current_acct_id = new_acct_id
                                    continue
                            if (
                                response.status_code in (502, 503, 504)
                                and not has_effective_output
                                and transient_retries < max_transient_retries
                            ):
                                delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                                transient_retries += 1
                                logger.warning(
                                    "[Codex] 上游返回 HTTP %d，%.1fs 后重建连接自动重试 (%d/%d)",
                                    response.status_code,
                                    delay,
                                    transient_retries,
                                    max_transient_retries,
                                )
                                await asyncio.sleep(delay)
                                continue
                            yield self._classify_http_error(response.status_code, raw_err)
                            return

                        async for line in response.aiter_lines():
                            if not line or line.startswith(":") or not line.startswith("data:"):
                                continue
                            raw = line[5:].strip()
                            if not raw:
                                continue
                            if raw == "[DONE]":
                                terminal_done = True
                                break
                            try:
                                event = json.loads(raw)
                            except json.JSONDecodeError:
                                continue
                            if not isinstance(event, dict):
                                continue

                            etype = str(event.get("type") or "")

                            if etype == "response.output_text.delta":
                                delta = event.get("delta")
                                if isinstance(delta, str) and delta:
                                    reasoning_fmt.reset_segment()
                                    streamed_text += delta
                                    attempt_has_output = True
                                    has_effective_output = True
                                    yield {"type": "delta", "content": delta}

                            elif etype == "response.output_text.done":
                                final_txt = event.get("text")
                                if isinstance(final_txt, str) and final_txt.startswith(streamed_text):
                                    tail = final_txt[len(streamed_text):]
                                    if tail:
                                        reasoning_fmt.reset_segment()
                                        streamed_text += tail
                                        attempt_has_output = True
                                        has_effective_output = True
                                        yield {"type": "delta", "content": tail}

                            elif etype in (
                                "response.reasoning_summary_part.added",
                                "response.reasoning_summary_part.done",
                                "response.reasoning_summary_text.delta",
                                "response.reasoning_summary_text.done",
                                "response.reasoning_text.delta",
                                "response.reasoning_text.done",
                            ):
                                out_text = reasoning_fmt.handle_event(etype, event)
                                if out_text:
                                    attempt_had_thinking = True
                                    yield {"type": "thinking", "content": out_text}

                            elif etype == "response.output_item.added":
                                item = event.get("item")
                                if isinstance(item, dict) and item.get("type") == "reasoning":
                                    reasoning_fmt.mark_boundary()
                                elif isinstance(item, dict) and item.get("type") == "function_call":
                                    _, slot = _get_slot(event, item)
                                    if item.get("call_id"):
                                        slot["call_id"] = str(item["call_id"])
                                    if item.get("name"):
                                        slot["name"] = str(item["name"])
                                    if isinstance(item.get("arguments"), str) and item["arguments"]:
                                        slot["arguments"] = item["arguments"]
                                elif isinstance(item, dict) and item.get("type") == "web_search_call":
                                    now_mono = time.monotonic()
                                    if event.get("output_index") is not None:
                                        ws_started_at[f"idx:{event['output_index']}"] = now_mono
                                    raw_id = str(item.get("id") or event.get("item_id") or "").strip()
                                    if raw_id:
                                        ws_started_at[f"id:{raw_id}"] = now_mono

                            elif etype == "response.function_call_arguments.delta":
                                delta = event.get("delta")
                                if isinstance(delta, str) and delta:
                                    _, slot = _get_slot(event)
                                    slot["arguments"] += delta

                            elif etype == "response.function_call_arguments.done":
                                args_snap = event.get("arguments")
                                if isinstance(args_snap, str) and args_snap:
                                    _, slot = _get_slot(event)
                                    slot["arguments"] = args_snap

                            elif etype == "response.output_item.done":
                                item = event.get("item")
                                if not isinstance(item, dict):
                                    continue
                                itype = item.get("type")
                                if itype == "reasoning":
                                    reasoning_fmt.mark_boundary()
                                elif itype == "function_call":
                                    key, slot = _get_slot(event, item)
                                    if item.get("call_id"):
                                        slot["call_id"] = str(item["call_id"])
                                    if item.get("name"):
                                        slot["name"] = str(item["name"])
                                    if isinstance(item.get("arguments"), str) and item["arguments"]:
                                        slot["arguments"] = item["arguments"]
                                    tc_ev = _emit_slot(key)
                                    if tc_ev:
                                        reasoning_fmt.reset_segment()
                                        attempt_has_output = True
                                        has_effective_output = True
                                        yield tc_ev
                                elif itype == "web_search_call":
                                    ws_note = _format_web_search_action_note(item)
                                    started = (
                                        ws_started_at.pop(f"idx:{event['output_index']}", None)
                                        if event.get("output_index") is not None
                                        else None
                                    )
                                    raw_id = str(item.get("id") or event.get("item_id") or "").strip()
                                    if raw_id:
                                        started_by_id = ws_started_at.pop(f"id:{raw_id}", None)
                                        if started is None:
                                            started = started_by_id
                                    if ws_note:
                                        reasoning_fmt.note_external_thinking(ws_note)
                                        attempt_had_thinking = True
                                        chunk: Dict[str, Any] = {"type": "thinking", "content": ws_note}
                                        if isinstance(started, float):
                                            chunk["duration_ms"] = max(0, int(round((time.monotonic() - started) * 1000)))
                                        yield chunk
                                elif itype == "message":
                                    content_arr = item.get("content")
                                    if isinstance(content_arr, list):
                                        full_msg = "".join(
                                            str(p.get("text") or "")
                                            for p in content_arr
                                            if isinstance(p, dict) and p.get("type") in ("output_text", "text")
                                        )
                                        if full_msg and full_msg.startswith(streamed_text):
                                            tail = full_msg[len(streamed_text):]
                                            if tail:
                                                reasoning_fmt.reset_segment()
                                                streamed_text += tail
                                                attempt_has_output = True
                                                has_effective_output = True
                                                yield {"type": "delta", "content": tail}

                            elif etype in ("response.completed", "response.incomplete"):
                                terminal_done = True
                                resp_obj = event.get("response") if isinstance(event.get("response"), dict) else {}
                                u = resp_obj.get("usage")
                                if isinstance(u, dict) and u:
                                    last_usage = {
                                        "prompt_tokens": int(u.get("input_tokens") or u.get("prompt_tokens") or 0),
                                        "completion_tokens": int(u.get("output_tokens") or u.get("completion_tokens") or 0),
                                        "total_tokens": int(u.get("total_tokens") or 0),
                                    }
                                    if not last_usage["total_tokens"]:
                                        last_usage["total_tokens"] = (
                                            last_usage["prompt_tokens"] + last_usage["completion_tokens"]
                                        )
                                    input_details = u.get("input_tokens_details")
                                    if isinstance(input_details, dict) and input_details.get("cached_tokens") is not None:
                                        last_usage["cached_tokens"] = int(input_details["cached_tokens"])

                            elif etype in ("response.failed", "error"):
                                err_payload = event.get("error") if isinstance(event.get("error"), dict) else (
                                    (event.get("response") or {}).get("error")
                                    if isinstance(event.get("response"), dict)
                                    else {}
                                )
                                raw_err_str = json.dumps(err_payload or event, ensure_ascii=False)
                                status_guess = 429 if any(p in raw_err_str.lower() for p in _DROPPED_QUOTA_PHRASES) else 400
                                yield self._classify_http_error(status_guess, raw_err_str)
                                return

                for key in tool_order:
                    tc_ev = _emit_slot(key)
                    if tc_ev:
                        attempt_has_output = True
                        has_effective_output = True
                        yield tc_ev

                if last_usage:
                    yield {"type": "usage", "usage": last_usage}

                if not terminal_done:
                    if not has_effective_output and not attempt_has_output and transient_retries < max_transient_retries:
                        delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                        transient_retries += 1
                        logger.warning(
                            "[Codex] 流式响应未收到完成事件（尚未产出正文/工具），%.1fs 后重建连接自动重试 (%d/%d)",
                            delay,
                            transient_retries,
                            max_transient_retries,
                        )
                        if attempt_had_thinking:
                            yield {"type": "thinking", "content": "\n\n"}
                        await asyncio.sleep(delay)
                        continue
                    yield {
                        "type": "error",
                        "status_code": 502,
                        "error_code": "STREAM_TRUNCATED",
                        "transient": True,
                        "error": "Codex 流式响应中途断流（未收到完成事件）",
                    }
                return
            except Exception as exc:
                err_desc = format_transport_error(exc)
                if (
                    is_transient_transport_error(exc)
                    and not has_effective_output
                    and transient_retries < max_transient_retries
                ):
                    delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                    transient_retries += 1
                    logger.warning(
                        "[Codex] stream_chat 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/%d)",
                        err_desc,
                        delay,
                        transient_retries,
                        max_transient_retries,
                    )
                    if attempt_had_thinking:
                        yield {"type": "thinking", "content": "\n\n"}
                    await asyncio.sleep(delay)
                    continue
                logger.warning("[Codex] stream_chat 请求失败: %s", err_desc, exc_info=True)
                yield build_transport_error_chunk("Codex 请求失败", exc)
                return


def register_codex_adapters(manager: Any) -> None:
    if not is_codex_enabled():
        return
    manager._adapters[CODEX_PROVIDER_ID] = CodexAdapter()
    manager._accounts.setdefault(CODEX_PROVIDER_ID, [])
    manager._active_index.setdefault(CODEX_PROVIDER_ID, 0)


def get_codex_default_models(provider_id: str) -> List[Dict[str, Any]]:
    if not is_codex_enabled() or provider_id != CODEX_PROVIDER_ID:
        return []
    return list(CODEX_FALLBACK_MODELS)


def get_codex_overview_entries(manager: Any) -> List[Dict[str, Any]]:
    if not is_codex_enabled():
        return []
    accounts = manager._accounts.get(CODEX_PROVIDER_ID, [])
    models = manager.get_active_models(CODEX_PROVIDER_ID) or list(CODEX_FALLBACK_MODELS)
    return [{
        "id": CODEX_PROVIDER_ID,
        "display_name": "Codex",
        "sub_title": "OpenAI Codex · ChatGPT",
        "author": "OpenAI",
        "status": "configured" if accounts else "unconfigured",
        "account_count": len(accounts),
        "model_count": len(models),
        "icon": "codex",
        "can_add": True,
    }]


def get_codex_pro_providers(manager: Any) -> List[Dict[str, Any]]:
    if not is_codex_enabled():
        return []
    accounts = manager.list_accounts(CODEX_PROVIDER_ID)
    if not accounts:
        return []
    enabled = manager.get_enabled_models(CODEX_PROVIDER_ID)
    models = manager.get_active_models(CODEX_PROVIDER_ID) or list(CODEX_FALLBACK_MODELS)
    entries = []
    for model in models:
        mid = model.get("id")
        if not mid or (enabled is not None and mid not in enabled):
            continue
        tags = list(model.get("tags") or [])
        if not tags:
            if model.get("vision", True):
                tags.append("vision")
            if model.get("tools", True):
                tags.append("function_calling")
            if model.get("reasoning", True):
                tags.append("reasoning")
            if not tags:
                tags.append("chat")
        ctx_len = model.get("context_window") or 272000
        entry: Dict[str, Any] = {
            "id": mid,
            "name": model.get("name", mid),
            "tags": tags,
            "icon": "⚡",
            "added_by_user": False,
            "context_length": ctx_len,
            "context_length_source": "configured",
            "context_window": ctx_len,
            "vision": model.get("vision", True),
            "tools": model.get("tools", True),
            "provider": CODEX_PROVIDER_ID,
            "pricing": None,
        }
        if model.get("reasoning_efforts"):
            entry["reasoning_efforts"] = list(model["reasoning_efforts"])
        if model.get("default_reasoning_effort"):
            entry["default_reasoning_effort"] = model["default_reasoning_effort"]
        wins = model.get("context_windows")
        if isinstance(wins, list) and len(wins) >= 2:
            clean_wins = sorted({
                int(w) for w in wins
                if isinstance(w, (int, float)) and not isinstance(w, bool) and int(w) > 0
            })
            if len(clean_wins) >= 2:
                entry["context_windows"] = clean_wins
                def_win = model.get("default_context_window")
                if (
                    isinstance(def_win, (int, float))
                    and not isinstance(def_win, bool)
                    and int(def_win) in clean_wins
                ):
                    entry["default_context_window"] = int(def_win)
                else:
                    entry["default_context_window"] = clean_wins[0]
        entries.append(entry)

    return [{
        "id": CODEX_PROVIDER_ID,
        "name": "OpenAI Codex",
        "display_name": "Codex（ChatGPT 算力账号池）",
        "base_url": CODEX_BACKEND_BASE,
        "api_key": "PRO_ACCOUNT_MANAGED",
        "api_key_prefix": "",
        "transport": "compute_account",
        "require_api_key": False,
        "freeze_url": True,
        "enabled": True,
        "is_aggregator": False,
        "is_builtin": True,
        "is_virtual": True,
        "is_pro": True,
        "extra_headers": {},
        "description": "OpenAI Codex 订阅账号池（实验性，PKCE OAuth / 设备码 / 多账号自动容灾）",
        "icon": "⚡",
        "homepage": "https://chatgpt.com/codex",
        "api_key_url": "",
        "has_api_key": True,
        "models": entries,
    }]


async def _save_account_and_sync(
    manager: Any,
    *,
    access_token: str,
    refresh_token: str,
    id_token: str = "",
    account_id: str = "",
    email: str = "",
    expires_at: Optional[float] = None,
    auth_type: str = "browser_oauth",
) -> Tuple[Dict[str, Any], int]:
    adapter = CodexAdapter()
    profile = await adapter.fetch_user_info(access_token, id_token=id_token, account_id=account_id)
    if email and ("@" in email or not profile.get("email")):
        profile["email"] = email

    eff_acct_id = str(profile.get("chatgpt_account_id") or account_id or "").strip()
    existing_accs = manager._accounts.get(CODEX_PROVIDER_ID, [])
    if eff_acct_id and profile.get("email"):
        for acc in existing_accs:
            other_acct_id = str(acc.get("chatgpt_account_id") or "").strip()
            if (
                other_acct_id
                and other_acct_id != eff_acct_id
                and acc.get("email") == profile["email"]
            ):
                profile["email"] = f"{profile['email']} · {eff_acct_id[:8]}"
                break

    saved = manager.add_or_update_account(
        CODEX_PROVIDER_ID,
        {
            "id": profile["id"],
            "email": profile["email"],
            "name": profile["name"],
            "chatgpt_account_id": profile.get("chatgpt_account_id") or account_id,
            "plan_type": profile.get("plan_type") or "",
            "id_token": id_token,
            "access_token": access_token,
            "refresh_token": refresh_token,
            "expires_at": expires_at or _jwt_exp(access_token),
            "auth_type": auth_type,
            "enabled": True,
        },
    )

    synced_count = 0
    try:
        live_models = await adapter.fetch_recommended_models(access_token)
        if live_models:
            manager.set_synced_models(CODEX_PROVIDER_ID, live_models)
            synced_count = len(live_models)
    except Exception as sync_exc:
        logger.debug("[Codex] 登录后自动同步模型目录跳过: %s", sync_exc)
    return saved, synced_count


async def _finish_browser_login(login_id: str, state: str, code: str) -> None:
    pending = _PENDING_LOGINS.get(login_id)
    if not pending or not hmac.compare_digest(str(pending.get("state") or ""), state):
        return
    try:
        adapter = CodexAdapter()
        token_data = await adapter.exchange_token(
            code=code,
            redirect_uri=pending["redirect_uri"],
            code_verifier=pending["code_verifier"],
        )
        saved, synced_count = await _save_account_and_sync(
            pending["manager"],
            access_token=token_data["access_token"],
            refresh_token=token_data.get("refresh_token", ""),
            id_token=token_data.get("id_token", ""),
            expires_at=token_data.get("expires_at"),
            auth_type="browser_oauth",
        )
        pending["account"] = {"id": saved.get("id"), "email": saved.get("email"), "name": saved.get("name")}
        pending["synced_models"] = synced_count
        pending["status"] = "success"
    except Exception as exc:
        logger.warning("[Codex] 浏览器授权处理失败: %s", exc)
        pending["status"] = "error"
        pending["error"] = str(exc)


def _close_loopback(entry: Dict[str, Any]) -> None:
    socks = entry.get("socks")
    if isinstance(socks, list):
        for sock in socks:
            try:
                sock.close()
            except OSError:
                pass
        entry["socks"] = []
    sock = entry.get("sock")
    if sock:
        try:
            sock.close()
        except OSError:
            pass
        finally:
            entry["sock"] = None


async def _read_http_head(loop: asyncio.AbstractEventLoop, client: socket.socket) -> bytes:
    chunks: List[bytes] = []
    total = 0
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline and total < 16384:
        remaining = max(0.1, deadline - time.monotonic())
        try:
            data = await asyncio.wait_for(loop.sock_recv(client, 4096), timeout=remaining)
        except asyncio.TimeoutError:
            break
        if not data:
            break
        chunks.append(data)
        total += len(data)
        joined = b"".join(chunks)
        if b"\r\n\r\n" in joined:
            return joined
    return b"".join(chunks)


def _validate_loopback_request(
    raw: bytes,
    expected_state: str,
    peer_ip: str,
) -> Tuple[Optional[str], Optional[str], str]:
    """校验本机 OAuth 回调请求；返回 (code, oauth_error, reject_reason)。"""
    if peer_ip not in {"127.0.0.1", "::1"}:
        return None, None, "source"
    head = raw.split(b"\r\n\r\n", 1)[0].decode("ascii", "ignore")
    lines = head.split("\r\n")
    if not lines:
        return None, None, "url"
    parts = lines[0].split()
    if len(parts) != 3 or parts[0] != "GET" or not parts[2].startswith("HTTP/"):
        return None, None, "method"

    parsed = urlsplit(parts[1])
    if parsed.path != CODEX_CALLBACK_PATH or parsed.fragment:
        return None, None, "path"

    query = parse_qs(parsed.query, keep_blank_values=True)
    if "error" in query:
        err_msg = str(query.get("error_description", query["error"])[0] or "授权已取消").strip()
        return None, err_msg, ""

    recv_state = (query.get("state") or [""])[0]
    recv_code = (query.get("code") or [""])[0].strip()
    if not recv_state or not hmac.compare_digest(recv_state, expected_state):
        return None, None, "state"
    if not recv_code or len(recv_code) > 4096:
        return None, None, "code"
    return recv_code, None, ""


async def _handle_loopback_socket(login_id: str, sock: socket.socket) -> None:
    entry = _PENDING_LOGINS.get(login_id)
    if not entry:
        return
    loop = asyncio.get_running_loop()
    deadline = entry["created_at"] + CODEX_LOGIN_TIMEOUT

    while time.time() < deadline and entry.get("status") == "pending":
        try:
            client, _ = await asyncio.wait_for(loop.sock_accept(sock), timeout=1.0)
        except asyncio.TimeoutError:
            continue
        except OSError:
            return

        try:
            client.setblocking(False)
            peer_ip = client.getpeername()[0]
            raw = await _read_http_head(loop, client)
            code, oauth_err, reject_reason = _validate_loopback_request(raw, entry["state"], peer_ip)

            if oauth_err:
                html = (
                    "<!doctype html><html><head><meta charset='utf-8'><title>授权失败</title></head>"
                    "<body style='font-family:sans-serif;text-align:center;padding:60px;background:#09090b;color:#f87171;'>"
                    f"<h2>Codex 授权未完成</h2><p>{oauth_err}</p></body></html>"
                )
                body_bytes = html.encode("utf-8")
                err_resp = (
                    "HTTP/1.1 400 Bad Request\r\n"
                    "Content-Type: text/html; charset=utf-8\r\n"
                    f"Content-Length: {len(body_bytes)}\r\n"
                    "Cache-Control: no-store\r\n"
                    "Connection: close\r\n\r\n"
                ).encode("utf-8") + body_bytes
                await loop.sock_sendall(client, err_resp)
                entry["status"] = "error"
                entry["error"] = oauth_err
                _close_loopback(entry)
                return

            if code is None:
                status_line = "405 Method Not Allowed" if reject_reason == "method" else "400 Bad Request"
                resp = (
                    f"HTTP/1.1 {status_line}\r\n"
                    "Content-Type: text/plain; charset=utf-8\r\n"
                    "Cache-Control: no-store\r\n"
                    "Connection: close\r\n\r\n"
                    f"rejected: {reject_reason}"
                ).encode("utf-8")
                await loop.sock_sendall(client, resp)
                continue

            html = (
                "<!doctype html><html><head><meta charset='utf-8'><title>授权成功</title></head>"
                "<body style='font-family:-apple-system,BlinkMacSystemFont,sans-serif;text-align:center;padding:60px;background:#09090b;color:#f4f4f5;'>"
                "<div style='max-width:420px;margin:0 auto;background:#18181b;border:1px solid #27272a;border-radius:16px;padding:32px 24px;'>"
                "<h2 style='margin:0 0 10px;color:#fff;'>Codex 授权成功！</h2>"
                "<p style='margin:0;color:#a1a1aa;font-size:14px;'>正在同步模型目录，您可以关闭此页面返回柳如烟。</p>"
                "</div></body></html>"
            )
            body_bytes = html.encode("utf-8")
            ok_resp = (
                "HTTP/1.1 200 OK\r\n"
                "Content-Type: text/html; charset=utf-8\r\n"
                f"Content-Length: {len(body_bytes)}\r\n"
                "Cache-Control: no-store\r\n"
                "Referrer-Policy: no-referrer\r\n"
                "Connection: close\r\n\r\n"
            ).encode("utf-8") + body_bytes
            await loop.sock_sendall(client, ok_resp)
            entry["status"] = "exchanging"
            _close_loopback(entry)
            await _finish_browser_login(login_id, entry["state"], code)
            return
        except (OSError, asyncio.TimeoutError):
            continue
        finally:
            try:
                client.close()
            except OSError:
                pass


async def _serve_loopback(login_id: str) -> None:
    entry = _PENDING_LOGINS.get(login_id)
    if not entry:
        return
    socks: List[socket.socket] = list(entry.get("socks") or [])
    try:
        if socks:
            await asyncio.gather(*(_handle_loopback_socket(login_id, s) for s in socks))
    finally:
        if entry.get("status") == "pending":
            entry["status"] = "timeout"
        _close_loopback(entry)


async def _poll_device_login(login_id: str) -> None:
    entry = _PENDING_LOGINS.get(login_id)
    if not entry:
        return
    deadline = entry["created_at"] + float(entry.get("expires_in") or 900.0)
    interval = max(2.0, float(entry.get("interval") or 5.0))
    misses = 0

    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            while time.time() < deadline and entry.get("status") == "pending":
                await asyncio.sleep(interval)
                if entry.get("status") != "pending":
                    return
                try:
                    resp = await client.post(
                        CODEX_DEVICE_TOKEN_URL,
                        json={
                            "device_auth_id": entry["device_auth_id"],
                            "user_code": entry["user_code"],
                        },
                        headers={
                            "Accept": "application/json",
                            "Content-Type": "application/json",
                            "originator": CODEX_ORIGINATOR,
                            "User-Agent": _codex_user_agent(),
                        },
                    )
                except Exception as exc:
                    misses += 1
                    if misses >= 5:
                        entry["status"] = "error"
                        entry["error"] = f"设备码轮询网络异常: {exc}"
                        return
                    continue

                if resp.status_code in (403, 404):
                    misses = 0
                    continue

                body = resp.json() if resp.content else {}
                if not isinstance(body, dict):
                    continue
                err_code = str(
                    body.get("error", {}).get("code")
                    if isinstance(body.get("error"), dict)
                    else body.get("error") or body.get("status") or ""
                ).lower()
                if err_code in ("authorization_pending", "pending", "waiting", "in_progress"):
                    misses = 0
                    continue
                if err_code == "slow_down":
                    interval = min(15.0, interval + 3.0)
                    continue
                if err_code in ("expired_token", "expired"):
                    entry["status"] = "timeout"
                    entry["error"] = "设备授权码已过期，请重新获取"
                    return
                if err_code in ("access_denied", "denied"):
                    entry["status"] = "cancelled"
                    entry["error"] = "用户取消了授权"
                    return

                if resp.status_code == 200 and body.get("authorization_code") and body.get("code_verifier"):
                    entry["status"] = "exchanging"
                    token_data = await CodexAdapter().exchange_token(
                        code=str(body["authorization_code"]),
                        redirect_uri=CODEX_DEVICE_REDIRECT_URI,
                        code_verifier=str(body["code_verifier"]),
                    )
                    saved, synced_count = await _save_account_and_sync(
                        entry["manager"],
                        access_token=token_data["access_token"],
                        refresh_token=token_data.get("refresh_token", ""),
                        id_token=token_data.get("id_token", ""),
                        expires_at=token_data.get("expires_at"),
                        auth_type="device_code",
                    )
                    entry["account"] = {"id": saved.get("id"), "email": saved.get("email"), "name": saved.get("name")}
                    entry["synced_models"] = synced_count
                    entry["status"] = "success"
                    return

                if resp.status_code >= 400:
                    entry["status"] = "error"
                    entry["error"] = str(body.get("error_description") or body.get("message") or f"设备授权失败 ({resp.status_code})")
                    return

        if entry.get("status") == "pending":
            entry["status"] = "timeout"
            entry["error"] = "设备授权超时，请重新发起"
    except Exception as exc:
        logger.warning("[Codex] 设备码授权失败: %s", exc)
        entry["status"] = "error"
        entry["error"] = str(exc)


def _bind_callback_sockets(port: int) -> List[socket.socket]:
    bound: List[socket.socket] = []
    for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        sock = socket.socket(family, socket.SOCK_STREAM)
        try:
            if family == socket.AF_INET6:
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            sock.bind((host, port))
            sock.listen(4)
            sock.setblocking(False)
            bound.append(sock)
        except OSError:
            sock.close()
    return bound


def _cleanup_stale_logins() -> None:
    now = time.time()
    for stale_id, stale in list(_PENDING_LOGINS.items()):
        if stale.get("status") == "pending" or now - stale["created_at"] > CODEX_LOGIN_RETENTION:
            if stale.get("status") == "pending":
                stale["status"] = "cancelled"
            _close_loopback(stale)
            if now - stale["created_at"] > CODEX_LOGIN_RETENTION:
                _PENDING_LOGINS.pop(stale_id, None)


class _ManualCallbackBody(BaseModel):
    callback_url: str
    login_id: Optional[str] = None


class _ImportTokenBody(BaseModel):
    credential: str
    email: Optional[str] = None


def register_codex_routes(router: APIRouter) -> None:
    if not is_codex_enabled():
        return

    @router.get("/codex-plugin/status")
    async def codex_plugin_status():
        local_path = _local_codex_auth_path()
        return {
            "ok": True,
            "enabled": is_codex_enabled(),
            "callback_port": CODEX_CALLBACK_PORT,
            "local_auth_exists": local_path is not None,
            "local_auth_path": str(local_path) if local_path else None,
        }

    @router.post("/codex-plugin/login/start")
    async def codex_login_start():
        from ..manager import ComputeAccountsManager

        _cleanup_stale_logins()
        socks = _bind_callback_sockets(CODEX_CALLBACK_PORT)
        callback_busy = len(socks) == 0

        auth_params = CodexAdapter().generate_auth_params(CODEX_REDIRECT_URI)
        login_id = secrets.token_urlsafe(24)
        _PENDING_LOGINS[login_id] = {
            "kind": "browser",
            "state": auth_params["state"],
            "code_verifier": auth_params["code_verifier"],
            "redirect_uri": CODEX_REDIRECT_URI,
            "status": "pending",
            "manager": ComputeAccountsManager.get_instance(),
            "created_at": time.time(),
            "socks": socks,
        }
        if socks:
            asyncio.create_task(_serve_loopback(login_id))

        return {
            "ok": True,
            "login_id": login_id,
            "auth_url": auth_params["auth_url"],
            "redirect_uri": CODEX_REDIRECT_URI,
            "callback_port_busy": callback_busy,
            "expires_in": int(CODEX_LOGIN_TIMEOUT),
        }

    @router.post("/codex-plugin/device/start")
    async def codex_device_start():
        from ..manager import ComputeAccountsManager

        _cleanup_stale_logins()
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(
                CODEX_DEVICE_CODE_URL,
                json={"client_id": CODEX_CLIENT_ID},
                headers={
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                    "originator": CODEX_ORIGINATOR,
                    "User-Agent": _codex_user_agent(),
                },
            )
        body = resp.json() if resp.content else {}
        if resp.status_code >= 400 or not isinstance(body, dict):
            raise HTTPException(status_code=502, detail=f"获取 OpenAI 设备码失败 (HTTP {resp.status_code})")

        device_auth_id = str(body.get("device_auth_id") or body.get("device_code") or "").strip()
        user_code = str(body.get("user_code") or body.get("usercode") or "").strip()
        if not device_auth_id or not user_code:
            raise HTTPException(status_code=502, detail="OpenAI 未返回完整设备授权码")

        try:
            interval = float(body.get("interval") or 5.0)
        except (TypeError, ValueError):
            interval = 5.0
        try:
            expires_in = float(body.get("expires_in") or 900.0)
        except (TypeError, ValueError):
            expires_in = 900.0

        login_id = secrets.token_urlsafe(24)
        _PENDING_LOGINS[login_id] = {
            "kind": "device",
            "device_auth_id": device_auth_id,
            "user_code": user_code,
            "interval": interval,
            "expires_in": expires_in,
            "status": "pending",
            "manager": ComputeAccountsManager.get_instance(),
            "created_at": time.time(),
            "socks": [],
        }
        asyncio.create_task(_poll_device_login(login_id))
        return {
            "ok": True,
            "login_id": login_id,
            "user_code": user_code,
            "verification_url": CODEX_DEVICE_VERIFY_URL,
            "expires_in": int(expires_in),
            "interval": int(interval),
        }

    @router.get("/codex-plugin/login/poll/{login_id}")
    async def codex_login_poll(login_id: str):
        entry = _PENDING_LOGINS.get(login_id)
        if not entry:
            raise HTTPException(status_code=404, detail="登录会话已失效")
        limit = float(entry.get("expires_in") or CODEX_LOGIN_TIMEOUT)
        if time.time() - entry["created_at"] > limit and entry["status"] == "pending":
            entry["status"] = "timeout"
            _close_loopback(entry)
        return {
            "status": entry["status"],
            "error": entry.get("error"),
            "account": entry.get("account"),
            "synced_models": entry.get("synced_models", 0),
        }

    @router.post("/codex-plugin/login/cancel/{login_id}")
    async def codex_login_cancel(login_id: str):
        entry = _PENDING_LOGINS.get(login_id)
        if entry:
            if entry.get("status") == "pending":
                entry["status"] = "cancelled"
            _close_loopback(entry)
        return {"ok": True}

    @router.post("/codex-plugin/login/manual")
    async def codex_login_manual(body: _ManualCallbackBody):
        raw = body.callback_url.strip()
        if not raw:
            raise HTTPException(status_code=400, detail="请粘贴浏览器回调链接或授权码")

        code = ""
        state = ""
        if "://" in raw or "code=" in raw:
            parsed = urlsplit(raw if "://" in raw else f"http://localhost/auth/callback?{raw.lstrip('?')}")
            qs = parse_qs(parsed.query)
            code = (qs.get("code") or [""])[0].strip()
            state = (qs.get("state") or [""])[0].strip()
        else:
            code = raw

        if not code:
            raise HTTPException(status_code=400, detail="未解析到授权码 code，请粘贴包含 ?code=... 的完整回调地址")

        entry = _PENDING_LOGINS.get(body.login_id) if body.login_id else None
        if not entry and state:
            entry = next(
                (
                    v for v in reversed(list(_PENDING_LOGINS.values()))
                    if v.get("kind") == "browser" and v.get("state") == state
                ),
                None,
            )
        if not entry:
            entry = next(
                (
                    v for v in reversed(list(_PENDING_LOGINS.values()))
                    if v.get("kind") == "browser" and v.get("status") == "pending"
                ),
                None,
            )
        if not entry:
            raise HTTPException(status_code=400, detail="未找到对应的待完成登录会话，请先点击「浏览器登录」重新发起")

        if state and entry.get("state") and not hmac.compare_digest(state, entry["state"]):
            raise HTTPException(status_code=400, detail="回调链接与当前登录会话 state 不匹配，请重新登录")

        _close_loopback(entry)
        entry["status"] = "exchanging"
        try:
            token_data = await CodexAdapter().exchange_token(
                code=code,
                redirect_uri=entry["redirect_uri"],
                code_verifier=entry["code_verifier"],
            )
            saved, synced_count = await _save_account_and_sync(
                entry["manager"],
                access_token=token_data["access_token"],
                refresh_token=token_data.get("refresh_token", ""),
                id_token=token_data.get("id_token", ""),
                expires_at=token_data.get("expires_at"),
                auth_type="browser_oauth",
            )
            entry["status"] = "success"
            return {"ok": True, "account": saved, "synced_models": synced_count}
        except Exception as exc:
            entry["status"] = "error"
            entry["error"] = str(exc)
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/codex-plugin/import-local")
    async def codex_import_local():
        from ..manager import ComputeAccountsManager

        local_path = _local_codex_auth_path()
        if not local_path:
            raise HTTPException(status_code=404, detail="未检测到本机 ~/.codex/auth.json")
        try:
            parsed = json.loads(local_path.read_text(encoding="utf-8"))
            creds = _parse_codex_auth_payload(parsed)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"读取本机 Codex 凭据失败: {exc}") from exc

        access_token = creds["access_token"]
        refresh_token = creds["refresh_token"]
        id_token = creds["id_token"]
        expires_at = _jwt_exp(access_token) if access_token else 0.0

        if (not access_token or expires_at <= time.time() + 60) and refresh_token:
            refreshed = await CodexAdapter().refresh_access_token(refresh_token)
            access_token = refreshed["access_token"]
            refresh_token = refreshed.get("refresh_token") or refresh_token
            id_token = refreshed.get("id_token") or id_token
            expires_at = refreshed.get("expires_at") or _jwt_exp(access_token)

        saved, synced_count = await _save_account_and_sync(
            ComputeAccountsManager.get_instance(),
            access_token=access_token,
            refresh_token=refresh_token,
            id_token=id_token,
            account_id=creds["account_id"],
            email=creds["email"],
            expires_at=expires_at,
            auth_type="local_cli",
        )
        return {"ok": True, "account": saved, "synced_models": synced_count, "source": str(local_path)}

    @router.post("/codex-plugin/import-token")
    async def codex_import_token(body: _ImportTokenBody):
        from ..manager import ComputeAccountsManager

        raw = body.credential.strip()
        if not raw:
            raise HTTPException(status_code=400, detail="请粘贴 auth.json 内容或 Refresh Token")

        access_token = ""
        refresh_token = ""
        id_token = ""
        account_id = ""
        email = (body.email or "").strip()

        if raw.startswith("{"):
            try:
                creds = _parse_codex_auth_payload(json.loads(raw))
                access_token = creds["access_token"]
                refresh_token = creds["refresh_token"]
                id_token = creds["id_token"]
                account_id = creds["account_id"]
                email = email or creds["email"]
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"解析凭据 JSON 失败: {exc}") from exc
        elif raw.count(".") == 2 and len(raw) > 80:
            access_token = raw
        else:
            refresh_token = raw

        expires_at = _jwt_exp(access_token) if access_token else 0.0
        if (not access_token or expires_at <= time.time() + 60) and refresh_token:
            try:
                refreshed = await CodexAdapter().refresh_access_token(refresh_token)
                access_token = refreshed["access_token"]
                refresh_token = refreshed.get("refresh_token") or refresh_token
                id_token = refreshed.get("id_token") or id_token
                expires_at = refreshed.get("expires_at") or _jwt_exp(access_token)
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"使用 Refresh Token 兑换凭证失败: {exc}") from exc

        if not access_token:
            raise HTTPException(status_code=400, detail="未能获取有效的 access_token")

        saved, synced_count = await _save_account_and_sync(
            ComputeAccountsManager.get_instance(),
            access_token=access_token,
            refresh_token=refresh_token,
            id_token=id_token,
            account_id=account_id,
            email=email,
            expires_at=expires_at,
            auth_type="manual_token",
        )
        return {"ok": True, "account": saved, "synced_models": synced_count}


# ---------------------------------------------------------------------------
# 供全局 web_search 借用的 Codex 原生搜索后端（零模型配置，自动选最轻模型）
# ---------------------------------------------------------------------------

_CODEX_SEARCH_FALLBACK_MODELS: Tuple[str, ...] = tuple(
    str(m["id"]) for m in CODEX_FALLBACK_MODELS if m.get("supports_search_tool", True)
)
_MD_LINK_RE = re.compile(r"\[([^\]]{1,200})\]\((https?://[^\s\)\"'>]+)\)")

# 借用 Codex 搜索熔断保护（仅在遇到 429/403/封禁信号时立刻熔断避让，不做冗余并发/频次限制）
_CODEX_SEARCH_GUARD_LOCK = threading.Lock()
_CODEX_SEARCH_BREAKER_UNTIL: float = 0.0
_CODEX_SEARCH_BREAKER_REASON: str = ""


def _reset_codex_search_guard() -> None:
    """仅供单测重置熔断状态。"""
    global _CODEX_SEARCH_BREAKER_UNTIL, _CODEX_SEARCH_BREAKER_REASON
    with _CODEX_SEARCH_GUARD_LOCK:
        _CODEX_SEARCH_BREAKER_UNTIL = 0.0
        _CODEX_SEARCH_BREAKER_REASON = ""


def _codex_search_breaker_remaining(now: Optional[float] = None) -> Tuple[float, str]:
    ts = time.time() if now is None else now
    with _CODEX_SEARCH_GUARD_LOCK:
        rem = _CODEX_SEARCH_BREAKER_UNTIL - ts
        if rem > 0:
            return rem, _CODEX_SEARCH_BREAKER_REASON
        return 0.0, ""


def _trip_codex_search_breaker(cooldown_seconds: float, reason: str) -> None:
    global _CODEX_SEARCH_BREAKER_UNTIL, _CODEX_SEARCH_BREAKER_REASON
    until = time.time() + max(60.0, float(cooldown_seconds))
    with _CODEX_SEARCH_GUARD_LOCK:
        if until > _CODEX_SEARCH_BREAKER_UNTIL:
            _CODEX_SEARCH_BREAKER_UNTIL = until
            _CODEX_SEARCH_BREAKER_REASON = reason
    logger.warning(
        "[web_search] Codex 搜索熔断保护触发：%.0fs (%s)，期间自动让路给其他搜索引擎",
        max(60.0, float(cooldown_seconds)),
        reason,
    )


def pick_codex_search_model_candidates() -> List[str]:
    """严格遵循 Codex 服务端 ``/models`` 返回的官方 ``priority`` 顺序返回搜索候选模型。

    与官方 Codex 客户端保持一致：
    - Plus / Pro 账号官方排第 1 的是当前旗舰模型（如 ``gpt-6.3-astra``），搜索查询改写与多源引用质量最好；
    - Free / Go 账号服务端只会下发该等级可用模型，同样按官方优先级自动取第 1 个（如 ``gpt-6-luna``）；
    - 未来 OpenAI 上新模型时无需改代码即可自动对齐官方默认优先级。
    """
    ordered: List[str] = []
    try:
        from ..manager import ComputeAccountsManager
        mgr = ComputeAccountsManager.get_instance()
        active_models = mgr.get_active_models(CODEX_PROVIDER_ID) or []
        for item in active_models:
            if not isinstance(item, dict):
                continue
            mid = str(item.get("id") or "").strip()
            if mid and item.get("supports_search_tool", True) and mid not in ordered:
                ordered.append(mid)
    except Exception:
        pass

    if not ordered:
        for mid in _CODEX_SEARCH_FALLBACK_MODELS:
            if mid not in ordered:
                ordered.append(mid)
    return ordered or ["gpt-6.3-astra"]


def pick_codex_search_model() -> str:
    """返回按官方优先级选出的默认 Codex 搜索模型名。"""
    return pick_codex_search_model_candidates()[0]


def get_codex_search_status() -> Dict[str, Any]:
    """轻量探测当前是否已配置可用的 Codex 算力账号（不发起网络请求）。"""
    default_model = pick_codex_search_model()
    if not is_codex_enabled():
        return {
            "available": False,
            "configured": False,
            "account_label": "",
            "plan_label": "",
            "default_model": default_model,
        }
    breaker_rem, _ = _codex_search_breaker_remaining()
    try:
        from ..manager import ComputeAccountsManager
        mgr = ComputeAccountsManager.get_instance()
        accounts = mgr._accounts.get(CODEX_PROVIDER_ID) or []
        now = time.time()
        configured_label = ""
        configured_plan = ""
        has_healthy_account = False
        for acc in accounts:
            if not isinstance(acc, dict) or not acc.get("enabled", True):
                continue
            if acc.get("disabled_reason"):
                continue
            if not (acc.get("access_token") or acc.get("refresh_token")):
                continue
            email = str(acc.get("email") or "").strip()
            plan_lbl = _plan_label(acc.get("plan_type") or "") or "ChatGPT"
            label = f"{plan_lbl} ({email})" if email else plan_lbl
            if not configured_label:
                configured_label = label
                configured_plan = plan_lbl
            if float(acc.get("cooling_until") or 0) <= now:
                has_healthy_account = True
        if configured_label:
            return {
                "available": has_healthy_account and breaker_rem <= 0,
                "configured": True,
                "account_label": configured_label,
                "plan_label": configured_plan,
                "default_model": default_model,
            }
    except Exception:
        pass
    return {
        "available": False,
        "configured": False,
        "account_label": "",
        "plan_label": "",
        "default_model": default_model,
    }


def _strip_openai_utm(url: str) -> str:
    """移除 OpenAI url_citation 自动附加的 utm_source=openai 参数，保留其余查询参数。"""
    raw = str(url or "").strip()
    if not raw or "utm_source=" not in raw:
        return raw
    try:
        parsed = urlsplit(raw)
        pairs = [
            (k, v)
            for k, v in parse_qsl(parsed.query, keep_blank_values=True)
            if not (k.lower() == "utm_source" and v.lower() == "openai")
        ]
        new_query = urlencode(pairs, doseq=True)
        return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, new_query, parsed.fragment))
    except Exception:
        return raw


def _extract_codex_search_citations(
    output_items: List[Dict[str, Any]],
    answer_text: str,
    limit: int,
) -> List[Dict[str, Any]]:
    """从 Codex Responses API ``output_item.done`` 注解与正文链接提取结构化网页列表。"""
    seen_urls: set[str] = set()
    hits: List[Dict[str, Any]] = []

    def _add(title: str, url: str) -> None:
        clean_url = _strip_openai_utm(url)
        if not clean_url or not clean_url.startswith(("http://", "https://")):
            return
        norm_key = clean_url.rstrip("/")
        if norm_key in seen_urls:
            return
        seen_urls.add(norm_key)
        clean_title = (title or "").strip()
        if not clean_title:
            try:
                clean_title = urlsplit(clean_url).netloc or clean_url
            except Exception:
                clean_title = clean_url
        hits.append({
            "title": clean_title,
            "url": clean_url,
            "position": len(hits) + 1,
        })

    for item in output_items:
        if not isinstance(item, dict) or item.get("type") != "message":
            continue
        content_arr = item.get("content")
        if not isinstance(content_arr, list):
            continue
        for part in content_arr:
            if not isinstance(part, dict):
                continue
            anns = part.get("annotations")
            if not isinstance(anns, list):
                continue
            for ann in anns:
                if not isinstance(ann, dict):
                    continue
                if ann.get("type") == "url_citation":
                    _add(str(ann.get("title") or ""), str(ann.get("url") or ""))

    if len(hits) < limit and answer_text:
        for m in _MD_LINK_RE.finditer(answer_text):
            _add(m.group(1), m.group(2))
            if len(hits) >= limit:
                break

    return hits[:limit]


async def run_codex_web_search(
    query: str,
    *,
    limit: int = 5,
    topic: str = "general",
    time_range: Optional[str] = None,
    include_domains: Optional[List[str]] = None,
    exclude_domains: Optional[List[str]] = None,
    timeout_seconds: float = 40.0,
) -> Dict[str, Any]:
    """借用当前已登录的 Codex 算力账号执行一次原生 ``web_search``，供全模型共享。"""
    if not is_codex_enabled():
        raise ValueError("Codex compute account plugin is disabled")

    breaker_rem, breaker_reason = _codex_search_breaker_remaining()
    if breaker_rem > 0:
        raise ValueError(
            f"Codex search circuit breaker active ({int(breaker_rem)}s remaining: {breaker_reason})"
        )

    from ..manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    adapter = mgr._adapters.get(CODEX_PROVIDER_ID)
    if adapter is None:
        adapter = CodexAdapter()
    token = await mgr.get_valid_access_token(CODEX_PROVIDER_ID)
    if not token:
        raise ValueError("No enabled Codex compute account available")

    meta = _lookup_account_meta(token)
    if meta.get("disabled_reason") or float(meta.get("cooling_until") or 0) > time.time():
        raise ValueError("Codex account is currently cooling or disabled")
    ident = _extract_account_identity(
        token,
        id_token=str(meta.get("id_token") or ""),
        explicit_account_id=str(meta.get("chatgpt_account_id") or ""),
    )
    current_token = token
    current_acct_id = ident.get("chatgpt_account_id") or ""

    lim = max(1, min(int(limit or 5), 15))
    constraints: List[str] = []
    if topic and topic != "general":
        constraints.append(f"Topic focus: {topic}.")
    if time_range:
        constraints.append(f"Time range: past {time_range}.")
    if include_domains:
        constraints.append("Restrict sources to domains: " + ", ".join(include_domains) + ".")
    if exclude_domains:
        constraints.append("Exclude domains: " + ", ".join(exclude_domains) + ".")
    constraint_str = (" " + " ".join(constraints)) if constraints else ""

    search_messages = [
        {
            "role": "system",
            "content": (
                "You are a concise web research assistant. Always call the web_search tool to verify facts "
                f"and gather up to {lim} authoritative, directly relevant sources. Reply with a brief, factual "
                "synthesis (2-5 sentences) citing each source inline."
            ),
        },
        {
            "role": "user",
            "content": f"Search the web for: {query.strip()}{constraint_str}",
        },
    ]

    candidates = pick_codex_search_model_candidates()
    last_err: Optional[Exception] = None
    timeout = httpx.Timeout(connect=15.0, read=timeout_seconds, write=20.0, pool=10.0)

    async with httpx.AsyncClient(timeout=timeout) as client:
        for cand_model in candidates[:3]:
            payload, _, cache_key = _build_responses_payload(
                cand_model,
                search_messages,
                allow_images=False,
                allow_audio=False,
                enable_native_web_search=False,
                tools=[{"type": "web_search", "external_web_access": True}],
                reasoning_effort="low",
            )
            payload["text"] = {"verbosity": "low"}
            body_bytes, content_encoding = _encode_responses_body(payload)

            try:
                for attempt in range(2):
                    headers = adapter._headers(
                        current_token,
                        current_acct_id,
                        stream=True,
                        cache_key=cache_key,
                        model=cand_model,
                    )
                    if content_encoding:
                        headers["Content-Encoding"] = content_encoding

                    async with client.stream(
                        "POST",
                        CODEX_RESPONSES_URL,
                        content=body_bytes,
                        headers=headers,
                    ) as resp:
                        if resp.status_code >= 400:
                            raw_err = (await resp.aread()).decode("utf-8", "replace")
                            if attempt == 0 and _is_token_expired_401(resp.status_code, raw_err):
                                new_tok, new_acct_id, refresh_err = await adapter._force_refresh_for_token(current_token)
                                if refresh_err or not new_tok:
                                    raise ValueError(refresh_err or "Codex token refresh failed")
                                current_token = new_tok
                                if new_acct_id:
                                    current_acct_id = new_acct_id
                                continue
                            low_err = raw_err.lower()
                            if resp.status_code == 429 or any(p in low_err for p in _DROPPED_QUOTA_PHRASES):
                                cd = max(300, min(int(_extract_reset_seconds(raw_err) or 900), 3600))
                                _trip_codex_search_breaker(cd, f"HTTP {resp.status_code} quota/rate-limit")
                                if hasattr(mgr, "mark_cooling"):
                                    mgr.mark_cooling(CODEX_PROVIDER_ID, cooldown_seconds=cd, failed_token=current_token)
                                raise ValueError(f"Codex web search rate-limited (HTTP {resp.status_code}): {raw_err[:200]}")
                            if resp.status_code == 403 or any(
                                kw in low_err for kw in ("account_deactivated", "tos_violation", "suspended", "banned")
                            ):
                                _trip_codex_search_breaker(43200, f"HTTP {resp.status_code} security/account block")
                                if any(kw in low_err for kw in ("account_deactivated", "tos_violation", "suspended", "banned")) and hasattr(mgr, "disable_account_by_token"):
                                    mgr.disable_account_by_token(CODEX_PROVIDER_ID, current_token, reason="TOS_VIOLATION")
                                raise ValueError(f"Codex web search blocked (HTTP {resp.status_code}): {raw_err[:200]}")
                            if resp.status_code in (400, 404) and (
                                "model_not_found" in low_err or "not supported" in low_err or "not_in_accessible_catalog" in low_err
                            ):
                                last_err = ValueError(f"Codex model {cand_model} unavailable: {raw_err[:200]}")
                                break
                            raise ValueError(f"Codex web search HTTP {resp.status_code}: {raw_err[:240]}")

                        output_items: List[Dict[str, Any]] = []
                        text_parts: List[str] = []
                        async for line in resp.aiter_lines():
                            if not line or line.startswith(":") or not line.startswith("data:"):
                                continue
                            raw = line[5:].strip()
                            if not raw or raw == "[DONE]":
                                continue
                            try:
                                ev = json.loads(raw)
                            except json.JSONDecodeError:
                                continue
                            if not isinstance(ev, dict):
                                continue
                            et = str(ev.get("type") or "")
                            if et == "response.output_text.delta":
                                delta = ev.get("delta")
                                if isinstance(delta, str) and delta:
                                    text_parts.append(delta)
                            elif et == "response.output_item.done":
                                it = ev.get("item")
                                if isinstance(it, dict):
                                    output_items.append(it)
                            elif et in ("response.failed", "error"):
                                raise ValueError(f"Codex web search stream error: {json.dumps(ev, ensure_ascii=False)[:240]}")

                        answer_text = "".join(text_parts).strip()
                        hits = _extract_codex_search_citations(output_items, answer_text, lim)
                        if not hits and not answer_text:
                            raise ValueError("Codex web search returned empty response")
                        logger.info(
                            "[web_search] codex (%s) '%s' returned %d citation(s)",
                            cand_model, query[:50], len(hits),
                        )
                        return {
                            "success": True,
                            "backend": "codex",
                            "model": cand_model,
                            "answer": answer_text,
                            "data": {"web": hits},
                        }
            except Exception as exc:
                last_err = exc
                logger.warning("[web_search] Codex search via %s failed: %s", cand_model, format_transport_error(exc))
                # 仅在模型不可用时尝试下一候选；网络/配额/认证错误直接冒泡让上层降级到下一搜索引擎
                if "unavailable" not in str(exc).lower():
                    raise

    raise last_err or ValueError("Codex web search failed for all candidate models")
