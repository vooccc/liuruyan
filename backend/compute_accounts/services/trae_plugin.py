"""Trae (Trae CN 国内版 + Trae Global 国际版) 可插拔算力账号插件。

设计原则（低耦合 / 零新增依赖 / 可随时拆除）：
1. 参考 @magpie-community/opencode-trae-auth (MIT) 协议实现，单模块自包含：
   - 浏览器一键授权（本机临时 127.0.0.1 loopback /authorize 回调，无需安装 Trae 客户端）；
   - CN 设备绑定 ECDSA P-256 续签（/trae/api/v3/oauth/ExchangeToken）与标准续签回退；
   - 跨多 function 聚合同步官方模型目录（含 -max 大上下文、reasoning_effort、视觉标识、
     套餐权限过滤与动态消费倍率）；
   - /api/agent/v3/llm_utils_chat 自定义 SSE 流式推理、原生工具调用与文本工具调用兜底解析、
     Kimi Moonshot JSON Schema 规范化、4011 风控识别冷却；
   - CN 积分配额 + 单次对话商业结算回传（credit / cache_read_token）+ 手动每日签到；
   - Global 美元配额（SG / US 双区自动识别）。
2. 设环境变量 ``LIURUYAN_DISABLE_TRAE=1`` 可运行期零改动停用，或直接删除本文件与前端
   ``TraeSection.tsx`` 彻底拆除。
"""
from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import json
import logging
import math
import os
import random
import re
import secrets
import socket
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, Iterable, List, Optional, Sequence, Set, Tuple
from urllib.parse import parse_qs, urlencode, urlsplit
from zoneinfo import ZoneInfo

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .base import (
    BaseAccountAdapter,
    TRANSIENT_TRANSPORT_RETRY_DELAYS,
    build_transport_error_chunk,
    format_transport_error,
    is_transient_transport_error,
)

logger = logging.getLogger(__name__)

TRAE_PROVIDER_IDS: Tuple[str, ...] = ("trae-cn", "trae-global")
TRAE_FUNCTIONS: Tuple[str, ...] = (
    "chat_v3",
    "solo_work_lite",
    "solo_agent",
    "solo_agent_lite",
    "solo_coder",
    "builder_v3",
    "builder",
)
TRAE_ALLOWED_DOMAINS: Tuple[str, ...] = ("trae.cn", "trae.ai", "mchost.guru")
TRAE_LOOPBACK_CALLBACK_PATH = "/authorize"
TRAE_LOGIN_TIMEOUT = 600.0
TRAE_LOGIN_RETENTION = 900.0
TRAE_REFRESH_LEAD_S = 24 * 3600.0
TRAE_REFUSED_LONG_S = 30 * 60.0
TRAE_REFUSED_COOLDOWN_S = 1800
TRAE_PLAN_REFUSED_TTL_S = 6 * 3600.0
TRAE_LIST_CACHE_TTL_S = 300.0
TRAE_QUEUE_TIMEOUT_S = 35.0
TRAE_DEEP_QUEUE_POSITION = 100
TRAE_DEEP_QUEUE_FAST_FAIL_S = 15.0
TRAE_FIRST_ANSWER_TIMEOUT_S = 120.0

_TRAE_MAX_SUFFIX = "-max"
_TRAE_BILLING_PATH = "/api/v1/commercial/get_session_usage"
_TRAE_BILLING_TIMEOUT_S = 1.5
_TRAE_BILLING_WAIT_S = 2.6
_TRAE_BILLING_SETTLE_S = (0.15, 0.30, 0.55, 0.75)
_TRAE_BILLING_KEPT = 512

_TRAE_LEVEL_MAP: Dict[str, str] = {
    "light": "low",
    "medium": "medium",
    "high": "high",
    "extra_high": "xhigh",
    "max": "max",
}
_TRAE_LEVEL_REVERSE: Dict[str, str] = {v: k for k, v in _TRAE_LEVEL_MAP.items()}

_TRAE_PLAN_NAMES: Dict[int, str] = {
    0: "Free",
    1: "Pro",
    2: "Pro+",
    3: "Ultra",
    4: "Trial",
    5: "Lite",
    100: "Express",
}
_TRAE_PLAN_ORDER: Tuple[int, ...] = (0, 4, 5, 1, 2, 3, 100)

# 已在 Trae CN 实测支持突破 dev 上下文预算的基础模型
_TRAE_WIDENED_CN: Set[str] = {
    "deepseek-v4.1-flash",
    "deepseek-v4-flash",
    "glm-5.4",
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.3-flashx",
    "glm-5.2",
    "doubao-seed-2.1-pro",
    "doubao-seed-evolving",
}

_ANSWER_EVENTS = frozenset(
    {
        "",
        "output",
        "message",
        "delta",
        "content",
        "text",
        "answer",
        "chunk",
        "output_delta",
        "message_delta",
    }
)
_WRONG_FUNCTION_CODES = frozenset({"4001", "4023", "1005"})
_QUOTA_CODES = frozenset({"4008", "1005", "4011"})
_LAPSED_WORDS_RE = re.compile(
    r"not ?log(?:ged)? ?in|unauthori[sz]ed|token (?:is )?(?:expired|invalid)|jwt|未登录|登录(?:已)?(?:过期|失效)",
    re.I,
)
_QUOTA_WORDS_RE = re.compile(r"quota|credit|insufficient|exceed|limit|额度|积分|次数|上限|用完", re.I)
_PROGRESS_NOISE_RE = re.compile(r"^(?:Building prompt:|Completed building prompt)")

_PENDING_TRAE_LOGINS: Dict[str, Dict[str, Any]] = {}
_SESSION_SALT_CACHE: Optional[str] = None
# 进程内轻量运行态缓存（仅内存态，不污染持久化存储）
_ACCOUNT_LAST_FN: Dict[str, str] = {}
_ACCOUNT_4011_RUN: Dict[str, Dict[str, float]] = {}
_ACCOUNT_LAST_ASK: Dict[str, float] = {}
_MODEL_ROUTING_META: Dict[str, Dict[str, Dict[str, Any]]] = {}
_BILLING_BASELINES: Dict[str, Dict[str, Optional[float]]] = {}
_PLAN_REFUSED_MODELS: Dict[str, Dict[str, Tuple[float, Optional[int]]]] = {}


def is_trae_enabled() -> bool:
    """运行期可插拔总开关：LIURUYAN_DISABLE_TRAE=1 时彻底停用本插件。"""
    val = os.getenv("LIURUYAN_DISABLE_TRAE", "").strip().lower()
    return val not in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class TraeSiteConfig:
    provider_id: str
    display_name: str
    short_label: str
    sub_title: str
    web_host: str
    web_domain: str
    auth_host: str
    api_host: str
    us_api_host: str
    pay_host: str
    us_pay_host: str
    billing_host: str
    client_id: str
    app_id: str
    ide_version: str
    ide_version_code: str
    client_version: str
    client_version_code: str
    ide_client_version: str
    ide_client_version_code: str
    plugin_version: str
    brand: str
    device_id_digits: int
    machine_id_bytes: int
    supports_device_exchange: bool
    supports_checkin: bool
    hides_invisible: bool
    lapsed_codes: Tuple[str, ...]
    plans: Tuple[Tuple[int, int], ...]


TRAE_SITES: Dict[str, TraeSiteConfig] = {
    "trae-cn": TraeSiteConfig(
        provider_id="trae-cn",
        display_name="Trae CN (国内版)",
        short_label="国内版",
        sub_title="字节跳动 Trae 中国区 (trae.cn)",
        web_host="https://www.trae.cn",
        web_domain="trae.cn",
        auth_host="https://api.trae.cn",
        api_host="https://trae-api-cn.mchost.guru",
        us_api_host="",
        pay_host="https://api.trae.cn",
        us_pay_host="",
        billing_host="https://api5-normal.mchost.guru",
        client_id="ono9krqynydwx5",
        app_id="6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
        ide_version="3.3.65",
        ide_version_code="20260401",
        client_version="0.1.69",
        client_version_code="20260917",
        ide_client_version="3.4.30",
        ide_client_version_code="20261201",
        plugin_version="2.3.24254",
        brand="ASUS TUF Gaming A15 FA507RM_FA507RM",
        device_id_digits=15,
        machine_id_bytes=32,
        supports_device_exchange=True,
        supports_checkin=True,
        hides_invisible=False,
        lapsed_codes=("1001", "401"),
        plans=((100, 100), (6, 3), (4, 2), (1, 1), (8, 5), (0, 0)),
    ),
    "trae-global": TraeSiteConfig(
        provider_id="trae-global",
        display_name="Trae Global (国际版)",
        short_label="国际版",
        sub_title="Trae International (trae.ai · SG / US)",
        web_host="https://www.trae.ai",
        web_domain="trae.ai",
        auth_host="https://growsg-normal.trae.ai",
        api_host="https://coresg-normal.trae.ai",
        us_api_host="https://coreva-normal.trae.ai",
        pay_host="https://api-sg-central.trae.ai",
        us_pay_host="https://api-us-east.trae.ai",
        billing_host="",
        client_id="ono9krqynydwx5",
        app_id="6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
        ide_version="3.5.51",
        ide_version_code="20260401",
        client_version="0.1.69",
        client_version_code="20260917",
        ide_client_version="",
        ide_client_version_code="",
        plugin_version="2.3.62834",
        brand="ASUS TUF Gaming A15 FA507RM_FA507RM",
        device_id_digits=19,
        machine_id_bytes=16,
        supports_device_exchange=False,
        supports_checkin=False,
        hides_invisible=True,
        lapsed_codes=("1001", "20101", "401"),
        plans=(),
    ),
}

_CN_DEVICE_EXCHANGE_CLIENTS: Tuple[Dict[str, str], ...] = (
    {"client_id": "en1oxy7wnw8j9n", "platform": "SOLO_PC", "version": "0.1.64"},
    {"client_id": "ono9krqynydwx5", "platform": "IDE_PC", "version": "3.3.99"},
)


def _m(
    mid: str,
    name: str,
    context_window: int = 128000,
    *,
    vision: bool = False,
    tools: bool = True,
    reasoning: bool = True,
    max_tokens: int = 0,
    efforts: Optional[List[str]] = None,
    multiplier: Optional[float] = None,
    original_multiplier: Optional[float] = None,
    billing_status: Optional[str] = None,
    billing_status_note: Optional[str] = None,
    trae_function: Optional[str] = None,
    trae_model_name: Optional[str] = None,
    trae_client_mode: Optional[str] = None,
    trae_base_model: Optional[str] = None,
    trae_max_window: Optional[int] = None,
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
        "id": mid,
        "name": name or mid,
        "context_window": int(context_window or 128000),
        "max_tokens": int(max_tokens or 0),
        "vision": bool(vision),
        "tools": bool(tools),
        "reasoning": bool(reasoning),
        "supported_efforts": list(efforts or []),
        "tags": tags,
    }
    if multiplier is not None:
        entry["multiplier"] = multiplier
    if original_multiplier is not None:
        entry["original_multiplier"] = original_multiplier
    if billing_status:
        entry["billing_status"] = billing_status
    if billing_status_note:
        entry["billing_status_note"] = billing_status_note
    if trae_function:
        entry["trae_function"] = trae_function
    if trae_model_name:
        entry["trae_model_name"] = trae_model_name
    if trae_client_mode:
        entry["trae_client_mode"] = trae_client_mode
    if trae_base_model:
        entry["trae_base_model"] = trae_base_model
    if trae_max_window:
        entry["trae_max_window"] = int(trae_max_window)
    return entry


TRAE_CN_FALLBACK_MODELS: List[Dict[str, Any]] = [
    _m("DeepSeek-V4-Pro", "DeepSeek V4 Pro", 128000, vision=False, tools=True, reasoning=True),
    _m("DeepSeek-V4-Flash", "DeepSeek V4 Flash", 128000, vision=False, tools=True, reasoning=True),
    _m("glm-5.2", "GLM-5.2", 200000, vision=False, tools=True, reasoning=True, max_tokens=32000),
    _m("glm-5", "GLM-5", 128000, vision=False, tools=True, reasoning=True),
    _m("kimi-k2.6", "Kimi K2.6", 256000, vision=True, tools=True, reasoning=True),
    _m("qwen-3.7-plus", "Qwen 3.7 Plus", 128000, vision=True, tools=True, reasoning=True),
]

TRAE_GLOBAL_FALLBACK_MODELS: List[Dict[str, Any]] = [
    _m("gpt-5.4", "GPT-5.4", 128000, vision=True, tools=True, reasoning=True),
    _m("gemini-3-flash", "Gemini 3 Flash", 1000000, vision=True, tools=True, reasoning=True),
    _m("kimi-k2.5", "Kimi K2.5", 256000, vision=True, tools=True, reasoning=True),
    _m("minimax-m2", "MiniMax M2", 128000, vision=False, tools=True, reasoning=True),
    _m("deepseek-v3.2", "DeepSeek V3.2", 128000, vision=False, tools=True, reasoning=True),
]


# ---------------------------------------------------------------------------
# 基础工具：域名白名单、JWT / 时间解析、设备身份与 ECDSA P-256 签名
# ---------------------------------------------------------------------------

def _safe_json(val: Any) -> Dict[str, Any]:
    if isinstance(val, dict):
        return val
    if not val:
        return {}
    try:
        parsed = json.loads(str(val))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _named_host(raw: Any) -> str:
    text = str(raw or "").strip()
    if text and not re.match(r"^[a-z][a-z0-9+.-]*://", text, re.I):
        return f"https://{text}"
    return text


def _validate_trae_host(raw: Any) -> str:
    """严格校验回调或账户返回的 Host，仅接受 Trae 官方域名 HTTPS URL。"""
    text = str(raw or "").strip()
    if not text:
        return ""
    try:
        u = urlsplit(text)
    except Exception:
        return ""
    if u.scheme.lower() != "https" or u.username or u.password or u.port or u.query or u.fragment:
        return ""
    host = (u.hostname or "").lower()
    if not any(host == d or host.endswith("." + d) for d in TRAE_ALLOWED_DOMAINS):
        return ""
    return f"https://{host}{u.path}".rstrip("/")


def _validate_auth_host(raw: Any, site: TraeSiteConfig) -> str:
    h = _validate_trae_host(_named_host(raw))
    if not h:
        return ""
    hostname = (urlsplit(h).hostname or "").lower()
    if hostname == site.web_domain or hostname.endswith("." + site.web_domain):
        return h
    return ""


def _is_model_host(raw: Any, site: TraeSiteConfig) -> bool:
    h = _validate_trae_host(raw)
    if not h:
        return False
    hostname = (urlsplit(h).hostname or "").lower()
    if site.provider_id == "trae-cn":
        if hostname == "mchost.guru" or hostname.endswith(".mchost.guru") or hostname.startswith("trae-api-"):
            return True
        return hostname.endswith(".trae.cn") and not re.match(r"^(?:www|api|grow[^.]*)\.", hostname, re.I)
    return hostname == "trae.ai" or hostname.endswith(".trae.ai")


def _resolve_api_host(acc: Dict[str, Any], site: TraeSiteConfig) -> str:
    h = _validate_trae_host(acc.get("api_host"))
    hostname = (urlsplit(h).hostname or "").lower() if h else ""
    if site.provider_id == "trae-global":
        region = str(acc.get("region") or "").upper()
        if (
            "coreva" in hostname
            or re.search(r"api-us(?:[-.]|$)", hostname, re.I)
            or re.match(r"^US(?:[-_ ]|$)", region)
        ):
            return site.us_api_host or site.api_host
        if "coresg" in hostname and h:
            return h
        if hostname.endswith(".trae.ai") and not re.match(r"^(?:www\.|api[-.]|grow)", hostname, re.I):
            return h
        return site.api_host
    if h and _is_model_host(h, site):
        return h
    return site.api_host


def _resolve_auth_host(acc: Dict[str, Any], site: TraeSiteConfig) -> str:
    return _validate_auth_host(acc.get("auth_host"), site) or site.auth_host


def _resolve_pay_host(acc: Dict[str, Any], site: TraeSiteConfig) -> str:
    if site.provider_id == "trae-global":
        region = str(acc.get("region") or "").strip()
        api_h = str(acc.get("api_host") or "")
        if re.match(r"^US(?:[-_ ]|$)", region, re.I) or "api-us" in api_h.lower() or "coreva" in api_h.lower():
            return site.us_pay_host or site.pay_host
    return site.pay_host


def _parse_timestamp_s(val: Any) -> float:
    """将秒、毫秒或 ISO 字符串统一转为 Unix 秒；无效返回 0.0。"""
    if val is None or val == "":
        return 0.0
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return 0.0
        if not s.isdigit():
            try:
                dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
                return dt.timestamp()
            except ValueError:
                return 0.0
        val = s
    try:
        n = float(val)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(n) or n <= 0:
        return 0.0
    return n / 1000.0 if n >= 1e11 else n


def _future_timestamp_s(val: Any) -> float:
    t = _parse_timestamp_s(val)
    return t if t > time.time() else 0.0


def _decode_jwt_payload(token: str) -> Dict[str, Any]:
    if not isinstance(token, str) or token.count(".") < 2:
        return {}
    try:
        part = token.split(".")[1]
        padded = part + "=" * (-len(part) % 4)
        raw = base64.urlsafe_b64decode(padded.encode("ascii"))
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _jwt_exp_s(token: str) -> float:
    claims = _decode_jwt_payload(token)
    return _parse_timestamp_s(claims.get("exp"))


def _lead_from_life(life_s: float) -> float:
    if life_s > 0:
        return min(TRAE_REFRESH_LEAD_S, life_s / 2.0)
    return TRAE_REFRESH_LEAD_S


def _random_digits(length: int) -> str:
    if length <= 0:
        return ""
    first = str(secrets.randbelow(9) + 1)
    rest = "".join(str(secrets.randbelow(10)) for _ in range(length - 1))
    return first + rest


def _generate_device_keypair() -> Tuple[str, str]:
    """生成 ECDSA P-256 (prime256v1) 密钥对，用于 Trae CN 设备绑定续签。"""
    priv = ec.generate_private_key(ec.SECP256R1())
    pub_pem = priv.public_key().public_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    ).decode("ascii")
    priv_pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    return pub_pem, priv_pem


def _new_device(site: TraeSiteConfig) -> Dict[str, str]:
    pub_pem, priv_pem = _generate_device_keypair()
    return {
        "device_id": _random_digits(site.device_id_digits),
        "machine_id": secrets.token_hex(site.machine_id_bytes),
        "device_public_key": pub_pem,
        "device_private_key": priv_pem,
    }


def _sign_device_proof(
    path: str,
    client_id: str,
    refresh_token: str,
    private_key_pem: str,
    *,
    timestamp: Optional[int] = None,
    nonce: Optional[str] = None,
) -> Dict[str, Any]:
    """生成 Trae CN /trae/api/v3/oauth/ExchangeToken 所需的 ECDSA-SHA256 DeviceProof。"""
    ts = int(time.time()) if timestamp is None else int(timestamp)
    nc = nonce if nonce is not None else secrets.token_hex(16)
    msg = "\n".join(("POST", path, client_id, refresh_token, str(ts), nc)).encode("utf-8")
    priv = serialization.load_pem_private_key(private_key_pem.encode("ascii"), password=None)
    sig = priv.sign(msg, ec.ECDSA(hashes.SHA256()))
    return {
        "Signature": base64.b64encode(sig).decode("ascii"),
        "Timestamp": ts,
        "Nonce": nc,
    }


def _ug_device_id(acc: Dict[str, Any]) -> str:
    """为 CN 每日签到提供稳定的 15 位设备 ID（已有 15 位则原样使用，绝不随机轮换）。"""
    did = str(acc.get("device_id") or "").strip()
    if re.fullmatch(r"\d{15}", did):
        return did
    uid = str(acc.get("uid") or "").strip()
    if not did and not uid:
        return did
    digest = hashlib.sha256(f"trae-cn-device\0{did}\0{uid}".encode("utf-8")).hexdigest()[:30]
    n = int(digest, 16)
    return str(100_000_000_000_000 + (n % 900_000_000_000_000))


def _session_salt() -> str:
    """持久化本机会话盐，避免重启后同一对话的 session_id 漂移导致多计会话。"""
    global _SESSION_SALT_CACHE
    if _SESSION_SALT_CACHE:
        return _SESSION_SALT_CACHE
    salt_path: Optional[Path] = None
    try:
        from backend.paths import data_dir
        salt_path = data_dir() / "trae_session_salt"
    except Exception:
        base = os.getenv("LIURUYAN_DATA_DIR", "").strip()
        salt_path = (Path(base) if base else Path("memory")) / "trae_session_salt"

    if salt_path is not None:
        try:
            if salt_path.exists():
                existing = salt_path.read_text(encoding="utf-8").strip()
                if re.fullmatch(r"[0-9a-f]{32}", existing):
                    _SESSION_SALT_CACHE = existing
                    return existing
            salt_path.parent.mkdir(parents=True, exist_ok=True)
            fresh = secrets.token_hex(16)
            salt_path.write_text(fresh + "\n", encoding="utf-8")
            _SESSION_SALT_CACHE = fresh
            return fresh
        except Exception:
            pass

    _SESSION_SALT_CACHE = secrets.token_hex(16)
    return _SESSION_SALT_CACHE


def _uuid_from_seed(seed: str) -> str:
    raw = bytearray(hashlib.sha256(f"{_session_salt()}|{seed}".encode("utf-8", "replace")).digest()[:16])
    raw[6] = (raw[6] & 0x0F) | 0x40
    raw[8] = (raw[8] & 0x3F) | 0x80
    hx = raw.hex()
    return f"{hx[:8]}-{hx[8:12]}-{hx[12:16]}-{hx[16:20]}-{hx[20:]}"


def _derive_trae_session_id(
    acc: Dict[str, Any],
    messages: List[Dict[str, Any]],
    kwargs: Dict[str, Any],
) -> str:
    who = str(acc.get("uid") or acc.get("id") or acc.get("name") or "").strip()
    raw_sid = str(kwargs.get("session_id") or kwargs.get("conversation_id") or "").strip()[:128]
    if raw_sid:
        return _uuid_from_seed(f"lry-trae-session|{who}|{raw_sid}")
    for msg in messages:
        if isinstance(msg, dict) and str(msg.get("role") or "").lower() == "user":
            txt = _stringify_content(msg.get("content")).strip()
            if txt:
                return _uuid_from_seed(f"lry-trae-first|{who}|{txt[:1024]}")
    return str(uuid.uuid4())


def _extract_error_parts(val: Any) -> Tuple[str, str]:
    obj = _safe_json(val)
    meta_err = (obj.get("ResponseMetadata") or {}).get("Error") if isinstance(obj.get("ResponseMetadata"), dict) else None
    if isinstance(meta_err, dict) and (meta_err.get("Code") or meta_err.get("Message")):
        code = str(meta_err.get("Code") or "")
        msg = str(meta_err.get("Message") or code)
        return code, msg
    inner = obj.get("error") if isinstance(obj.get("error"), dict) else obj
    code_raw = inner.get("code")
    if code_raw is None:
        code_raw = inner.get("Code")
    if code_raw is None:
        code_raw = obj.get("code")
    code = "" if code_raw is None else str(code_raw)
    msg = (
        inner.get("message")
        or inner.get("msg")
        or inner.get("Message")
        or (obj.get("error") if isinstance(obj.get("error"), str) else "")
        or ""
    )
    return code, str(msg)


def _extract_plan_from_error(obj: Any) -> Optional[int]:
    if not isinstance(obj, dict):
        obj = _safe_json(obj)
    inner = obj.get("error") if isinstance(obj.get("error"), dict) else obj
    extra = inner.get("extra") if isinstance(inner, dict) else None
    if isinstance(extra, str):
        extra = _safe_json(extra)
    if isinstance(extra, dict) and extra.get("plan") is not None:
        try:
            return int(extra["plan"])
        except (TypeError, ValueError):
            return None
    return None


def _is_lapsed_code(code: str, site: TraeSiteConfig) -> bool:
    return bool(code) and str(code) in site.lapsed_codes


def _ide_headers(
    acc: Dict[str, Any],
    site: TraeSiteConfig,
    *,
    access_token: str = "",
    extra: Optional[Dict[str, str]] = None,
    use_ide_client: bool = False,
) -> Dict[str, str]:
    tok = access_token or str(acc.get("access_token") or "")
    ver = site.ide_client_version if (use_ide_client and site.ide_client_version) else site.client_version
    ver_code = site.ide_client_version_code if (use_ide_client and site.ide_client_version_code) else site.client_version_code
    h: Dict[str, str] = {
        "Content-Type": "application/json",
        "Authorization": f"Cloud-IDE-JWT {tok}",
        "X-Cloudide-Token": tok,
        "x-ide-token": tok,
        "x-uid": str(acc.get("uid") or ""),
        "x-app-id": site.app_id,
        "x-device-id": str(acc.get("device_id") or ""),
        "x-machine-id": str(acc.get("machine_id") or ""),
        "x-request-id": str(uuid.uuid4()),
        "x-app-version": ver,
        "x-app-version-code": ver_code,
        "x-ide-version": ver,
        "x-ide-version-code": ver_code,
        "x-ide-version-type": "stable",
        "x-device-cpu": "AMD",
        "x-device-brand": site.brand,
        "x-device-type": "windows",
        "x-os-version": "Windows 10",
        "x-system-type": "Windows",
    }
    if extra:
        lower_to_key = {k.lower(): k for k in h}
        for ek, ev in extra.items():
            existing_k = lower_to_key.get(ek.lower())
            if existing_k and existing_k != ek:
                h.pop(existing_k, None)
            h[ek] = ev
            lower_to_key[ek.lower()] = ek
    return h


def _env_timeout_s(name: str, default: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if math.isfinite(val) and val >= 0 else default
    except ValueError:
        return default


def _ug_headers(acc: Dict[str, Any], site: TraeSiteConfig, *, access_token: str = "") -> Dict[str, str]:
    """Trae CN 成长/签到页专用请求头（对齐官方客户端，不读取本机其它应用存储）。"""
    tok = access_token or str(acc.get("access_token") or "")
    ua = (
        f"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        f"(KHTML, like Gecko) TRAE-SOLO-CN/{site.client_version} "
        f"Chrome/120.0.6099.291 Electron/28.2.10 Safari/537.36"
    )
    return {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": f"Cloud-IDE-JWT {tok}",
        "User-Agent": ua,
        "x-device-id": _ug_device_id(acc),
        "x-device-brand": site.brand,
        "x-device-type": "Windows",
        "x-os-version": "10.0.22631",
        "x-app-version": site.client_version,
    }


def _lookup_account_meta(provider_id: str, *, access_token: str = "", refresh_token: str = "", account_id: str = "") -> Dict[str, Any]:
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager
        mgr = ComputeAccountsManager.get_instance()
        accs = mgr._accounts.get(provider_id, [])
        for acc in accs:
            if account_id and acc.get("id") == account_id:
                return acc
            if access_token and acc.get("access_token") == access_token:
                return acc
            if refresh_token and acc.get("refresh_token") == refresh_token:
                return acc
    except Exception:
        pass
    return {}


# ---------------------------------------------------------------------------
# Token 兑换与续签（CN 设备绑定优先 + 标准 ExchangeToken 兜底）
# ---------------------------------------------------------------------------

async def _exchange_token_standard(
    refresh_token: str,
    client_id: str,
    site: TraeSiteConfig,
    *,
    auth_host: str = "",
) -> Dict[str, Any]:
    host = (auth_host or site.auth_host).rstrip("/")
    url = f"{host}/cloudide/api/v3/trae/oauth/ExchangeToken"
    async with httpx.AsyncClient(timeout=20.0) as client:
        resp = await client.post(
            url,
            headers={"Content-Type": "application/json"},
            json={
                "ClientID": client_id or site.client_id,
                "RefreshToken": refresh_token,
                "ClientSecret": "-",
                "UserID": "",
            },
        )
    text = resp.text
    v = _safe_json(text)
    r = v.get("Result") or v.get("result") or v
    if not isinstance(r, dict):
        r = {}
    token = str(r.get("Token") or r.get("token") or "").strip()
    if resp.status_code == 200 and token:
        info = _safe_json(r.get("UserInfo") or r.get("userInfo"))
        exp_s = _parse_timestamp_s(r.get("TokenExpireAt") or r.get("tokenExpireAt")) or _jwt_exp_s(token) or (time.time() + 86400)
        ref_exp = _future_timestamp_s(r.get("RefreshExpireAt") or r.get("refreshExpireAt"))
        new_refresh = str(r.get("RefreshToken") or r.get("refreshToken") or refresh_token).strip()
        region = str(
            info.get("region") or info.get("aiRegion") or info.get("Region") or info.get("AIRegion") or ""
        ).strip()
        return {
            "access_token": token,
            "refresh_token": new_refresh,
            "expires_at": exp_s,
            "expires_in": max(60, int(exp_s - time.time())),
            "refresh_expires_at": ref_exp,
            "refresh_lead": _lead_from_life(ref_exp - time.time()) if ref_exp else 0.0,
            "refresh_end_settled": False,
            "client_id": str(r.get("ClientID") or r.get("clientId") or client_id or site.client_id),
            "uid": str(info.get("UserID") or info.get("userId") or r.get("UserID") or "").strip(),
            "name": str(info.get("ScreenName") or info.get("screenName") or "").strip(),
            "api_host": _validate_trae_host(_named_host(info.get("Host"))),
            "region": region,
        }

    code, msg = _extract_error_parts(text)
    err_detail = msg or text.strip()[:200] or f"HTTP {resp.status_code}"
    if (
        resp.status_code in (400, 401, 403)
        or code == "10101"
        or re.search(r"refresh|expired|invalid|not matched|revoked|unauthori", err_detail, re.I)
    ):
        raise RuntimeError(f"invalid_grant: {site.display_name} 登录已失效 ({err_detail})，请重新授权")
    raise RuntimeError(f"{site.display_name} 刷新令牌失败 (HTTP {resp.status_code}): {err_detail}")


async def _exchange_token_device_bound(
    acc: Dict[str, Any],
    site: TraeSiteConfig,
    *,
    auth_host: str = "",
) -> Dict[str, Any]:
    """Trae CN 设备绑定续签（不消耗 refresh_token，续签后的 JWT 绑定当前设备）。"""
    host = (auth_host or site.auth_host).rstrip("/")
    path = "/trae/api/v3/oauth/ExchangeToken"
    url = f"{host}{path}"
    pub_pem = str(acc.get("device_public_key") or "").strip()
    priv_pem = str(acc.get("device_private_key") or "").strip()
    if not pub_pem or not priv_pem:
        pub_pem, priv_pem = _generate_device_keypair()

    refresh_tok = str(acc.get("refresh_token") or "").strip()
    old_token = str(acc.get("access_token") or "").strip()
    device_id = str(acc.get("device_id") or "").strip() or _random_digits(site.device_id_digits)
    machine_id = str(acc.get("machine_id") or "").strip() or secrets.token_hex(site.machine_id_bytes)

    last_err = ""
    async with httpx.AsyncClient(timeout=20.0) as client:
        for cli in _CN_DEVICE_EXCHANGE_CLIENTS:
            headers = {"Content-Type": "application/json"}
            if old_token:
                headers["Authorization"] = f"Cloud-IDE-JWT {old_token}"
            proof = _sign_device_proof(path, cli["client_id"], refresh_tok, priv_pem)
            payload = {
                "ClientID": cli["client_id"],
                "ClientSecret": "",
                "RefreshToken": refresh_tok,
                "DeviceInfo": {
                    "DeviceID": device_id,
                    "MachineID": machine_id,
                    "PlatformCode": cli["platform"],
                    "DeviceType": "PC",
                    "DeviceName": "",
                    "DeviceModel": "",
                    "ClientVersion": cli["version"],
                    "DevicePublicKey": pub_pem,
                    "DeviceBrand": site.brand,
                    "DeviceCPU": "AMD",
                    "OSInfo": "Windows",
                    "OSVersion": "10.0.22631",
                },
                "DeviceProof": proof,
                "IDEVersion": cli["version"],
            }
            try:
                resp = await client.post(url, headers=headers, json=payload)
            except Exception as exc:
                last_err = str(exc)
                continue
            text = resp.text
            v = _safe_json(text)
            r = v.get("Result") or v.get("result") or {}
            if not isinstance(r, dict):
                r = {}
            token = str(r.get("Token") or r.get("token") or "").strip()
            if resp.status_code == 200 and token:
                new_refresh = str(r.get("RefreshToken") or r.get("refreshToken") or refresh_tok).strip()
                exp_s = _parse_timestamp_s(r.get("TokenExpireAt") or r.get("tokenExpireAt")) or _jwt_exp_s(token) or (time.time() + 86400)
                new_ref_exp = _future_timestamp_s(r.get("RefreshExpireAt") or r.get("refreshExpireAt"))
                old_ref_exp = float(acc.get("refresh_expires_at") or 0)
                kept_same = new_refresh == refresh_tok
                eff_ref_exp = new_ref_exp or (old_ref_exp if kept_same else 0.0)
                eff_lead = (
                    _lead_from_life(new_ref_exp - time.time())
                    if new_ref_exp
                    else (float(acc.get("refresh_lead") or 0) if kept_same else 0.0)
                )
                return {
                    "access_token": token,
                    "refresh_token": new_refresh,
                    "expires_at": exp_s,
                    "expires_in": max(60, int(exp_s - time.time())),
                    "refresh_expires_at": eff_ref_exp,
                    "refresh_lead": eff_lead,
                    "refresh_end_settled": bool(kept_same and eff_ref_exp and not (new_ref_exp > old_ref_exp)),
                    "device_id": device_id,
                    "machine_id": machine_id,
                    "device_public_key": pub_pem,
                    "device_private_key": priv_pem,
                }
            _, msg = _extract_error_parts(text)
            last_err = msg or text.strip()[:160] or f"HTTP {resp.status_code}"

    raise RuntimeError(f"Trae CN 设备绑定续签失败: {last_err}")


async def _renew_trae_token(acc: Dict[str, Any], site: TraeSiteConfig) -> Dict[str, Any]:
    refresh_tok = str(acc.get("refresh_token") or "").strip()
    if not refresh_tok:
        raise RuntimeError(f"invalid_grant: {site.display_name} 缺少 refresh_token，请重新授权")
    auth_host = _resolve_auth_host(acc, site)
    if site.supports_device_exchange:
        try:
            return await _exchange_token_device_bound(acc, site, auth_host=auth_host)
        except Exception as exc:
            logger.debug("[Trae] CN 设备绑定续签回退至标准 ExchangeToken: %s", exc)
    res = await _exchange_token_standard(
        refresh_tok,
        str(acc.get("client_id") or site.client_id),
        site,
        auth_host=auth_host,
    )
    if site.supports_device_exchange and not acc.get("device_private_key"):
        pub_pem, priv_pem = _generate_device_keypair()
        res["device_public_key"] = pub_pem
        res["device_private_key"] = priv_pem
    return res


# ---------------------------------------------------------------------------
# 模型目录解析：跨 function 聚合、套餐权限、Max 模型、倍率与思考档位
# ---------------------------------------------------------------------------

def _is_chat_model(item: Any, site: TraeSiteConfig) -> bool:
    if not isinstance(item, dict):
        return False
    cid = str(item.get("config_name") or "").strip()
    if not cid:
        return False
    usage = item.get("usage")
    if usage and usage != "chat_completion":
        return False
    if item.get("config_switch") is False:
        return False
    if re.match(r"^custom_model", cid, re.I):
        return False
    display_cfg = item.get("display_config") if isinstance(item.get("display_config"), dict) else {}
    if item.get("is_custom_model") is True or display_cfg.get("is_custom_model") is True:
        return False
    if site.hides_invisible and item.get("is_invisible_to_user") is True:
        return False
    return True


def _dev_model_detail(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    details = item.get("model_detail_list")
    if not isinstance(details, list):
        return None
    for d in details:
        if isinstance(d, dict) and str(d.get("model_name") or "").endswith("__dev"):
            return d
    return None


def _max_model_info(entries: Sequence[Tuple[Dict[str, Any], str]]) -> Optional[Dict[str, Any]]:
    at_entry = None
    at_fn = ""
    max_detail = None
    for m, fn in entries:
        details = m.get("model_detail_list")
        if not isinstance(details, list):
            continue
        for d in details:
            if isinstance(d, dict) and str(d.get("model_name") or "").endswith("__max"):
                at_entry = m
                at_fn = fn
                max_detail = d
                break
        if at_entry is not None:
            break
    if at_entry is None or max_detail is None:
        return None

    ordered = [at_entry] + [m for m, _ in entries if m is not at_entry]

    def _first_ctx(key: str) -> int:
        for m in ordered:
            cwt = m.get("context_window_tokens")
            if isinstance(cwt, dict):
                try:
                    n = int(cwt.get(key) or 0)
                    if n > 0:
                        return n
                except (TypeError, ValueError):
                    pass
        return 0

    max_win = _first_ctx("max")
    dev_win = _first_ctx("dev")
    if max_win <= dev_win:
        return None
    try:
        most = int(max_detail.get("max_tokens") or 0)
    except (TypeError, ValueError):
        most = 0
    return {
        "model_name": str(max_detail.get("model_name") or ""),
        "max_tokens": most,
        "window": max_win,
        "fn": at_fn,
    }


def _sees_of(item: Dict[str, Any]) -> Optional[bool]:
    if isinstance(item.get("multimodal"), bool):
        return item["multimodal"]
    dc = item.get("display_config")
    if isinstance(dc, dict) and isinstance(dc.get("multimodal"), bool):
        return dc["multimodal"]
    return None


def _levels_of(item: Optional[Dict[str, Any]]) -> List[str]:
    """返回模型原生声明的思考档位（不含合成的 max 别名，供 _resolve_trae_effort 精确映射）。"""
    if not isinstance(item, dict):
        return []
    cfg = item.get("reasoning_effort_config")
    if not isinstance(cfg, dict):
        return []
    opts = cfg.get("options")
    if not isinstance(opts, list):
        return []
    levels: List[str] = []
    for o in opts:
        if isinstance(o, str) and o in _TRAE_LEVEL_MAP:
            mapped = _TRAE_LEVEL_MAP[o]
            if mapped not in levels:
                levels.append(mapped)
    return levels


def _resolve_trae_effort(supported_levels: Sequence[str], requested: Any) -> Optional[str]:
    """将统一思考档位（low/medium/high/xhigh/max 或 Trae 原词）映射为该模型支持的 Trae 拼写。"""
    if not isinstance(requested, str) or not requested.strip() or not supported_levels:
        return None
    req = requested.strip().lower()
    if req in _TRAE_LEVEL_MAP:
        canonical = _TRAE_LEVEL_MAP[req]
    elif req in _TRAE_LEVEL_REVERSE:
        canonical = req
    else:
        return None
    tops_xhigh = "xhigh" in supported_levels and "max" not in supported_levels
    if canonical == "max" and tops_xhigh:
        return "extra_high"
    if canonical not in supported_levels:
        return None
    return _TRAE_LEVEL_REVERSE.get(canonical)


def _identities_of(item: Dict[str, Any]) -> Optional[List[int]]:
    cfg = _safe_json(item.get("display_contact_config"))
    access = cfg.get("access") if isinstance(cfg.get("access"), dict) else {}
    data = access.get("data") if isinstance(access.get("data"), dict) else {}
    raw_list = data.get("identity_list")
    if not isinstance(raw_list, list):
        return None
    ids: List[int] = []
    for x in raw_list:
        try:
            ids.append(int(x))
        except (TypeError, ValueError):
            continue
    return ids if ids else None


def _identity_from_usage(usage_body: Dict[str, Any], site: TraeSiteConfig) -> Optional[int]:
    if not site.plans:
        return None
    packs = usage_body.get("user_entitlement_pack_list")
    if not isinstance(packs, list) and isinstance(usage_body.get("data"), dict):
        packs = usage_body["data"].get("user_entitlement_pack_list")
    if not isinstance(packs, list):
        return None
    rank_map = {ptype: idx for idx, (ptype, _) in enumerate(site.plans)}
    id_map = {ptype: ident for ptype, ident in site.plans}

    candidates: List[Tuple[int, float, int]] = []
    for p in packs:
        if not isinstance(p, dict) or p.get("is_hide"):
            continue
        bi = p.get("entitlement_base_info") if isinstance(p.get("entitlement_base_info"), dict) else {}
        try:
            ptype = int(bi.get("product_type"))
        except (TypeError, ValueError):
            continue
        if ptype not in rank_map:
            continue
        start_t = _parse_timestamp_s(bi.get("start_time"))
        candidates.append((rank_map[ptype], -start_t, id_map[ptype]))
    if candidates:
        candidates.sort()
        return candidates[0][2]
    return id_map.get(0)


def _in_off_peak_windows(windows: Sequence[Any], tz_name: str, now_ts: float) -> bool:
    try:
        tz = ZoneInfo(tz_name or "Asia/Shanghai")
    except Exception:
        tz = ZoneInfo("Asia/Shanghai")
    dt = datetime.fromtimestamp(now_ts, tz=tz)
    weekday = dt.isoweekday()  # 1=Mon .. 7=Sun
    mins = dt.hour * 60 + dt.minute
    for w in windows:
        if not isinstance(w, dict):
            continue
        wds = w.get("weekdays")
        if not isinstance(wds, list) or weekday not in wds:
            continue
        try:
            sm = int(w.get("start_minute"))
            em = int(w.get("end_minute"))
        except (TypeError, ValueError):
            continue
        if sm <= mins < em:
            return True
    return False


def _parse_trae_billing_rate(item: Dict[str, Any], now_ts: Optional[float] = None) -> Dict[str, Any]:
    cfg = _safe_json(item.get("display_contact_config"))
    if not cfg:
        return {}
    now = time.time() if now_ts is None else now_ts

    def _num(v: Any) -> Optional[float]:
        if v is None or v == "" or isinstance(v, bool):
            return None
        try:
            f = float(v)
            return f if math.isfinite(f) else None
        except (TypeError, ValueError):
            return None

    cons = cfg.get("consumption_rate") if isinstance(cfg.get("consumption_rate"), dict) else {}
    rate: Optional[float] = None
    if cons.get("enable") is not False:
        cons_data = cons.get("data") if isinstance(cons.get("data"), dict) else {}
        rate = _num(cons_data.get("rate"))

    discount = cfg.get("discount") if isinstance(cfg.get("discount"), dict) else {}
    discount_data = discount.get("data") if isinstance(discount.get("data"), dict) else {}
    if discount.get("enable"):
        after = _num(discount_data.get("consumption_rate"))
        if after is not None:
            rate = after

    activity = cfg.get("activity_discount") if isinstance(cfg.get("activity_discount"), dict) else {}
    act_data = activity.get("data") if isinstance(activity.get("data"), dict) else {}
    off_peak = act_data.get("off_peak") if isinstance(act_data.get("off_peak"), dict) else {}
    cur_act = act_data.get("current") if isinstance(act_data.get("current"), dict) else {}

    was = (
        _num(cur_act.get("before_consumption_rate"))
        or _num(off_peak.get("before_consumption_rate"))
        or _num(discount_data.get("original_consumption_rate"))
    )
    windows = off_peak.get("time_windows")
    if activity.get("enable") and isinstance(windows, list) and windows:
        tz_name = str(off_peak.get("time_zone") or "Asia/Shanghai")
        if _in_off_peak_windows(windows, tz_name, now):
            after = _num(off_peak.get("after_consumption_rate"))
            if after is not None:
                rate = after
        else:
            before = _num(off_peak.get("before_consumption_rate"))
            if before is not None:
                rate = before

    out: Dict[str, Any] = {}
    if rate is not None:
        out["multiplier"] = round(rate, 4)
        if rate == 0:
            out["billing_status"] = "limited_free"
        elif was is not None and was > rate:
            out["original_multiplier"] = round(was, 4)
            out["billing_status"] = "discount"
    return out


def _display_name_of(item: Dict[str, Any]) -> str:
    dc = item.get("display_config") if isinstance(item.get("display_config"), dict) else {}
    return str(
        dc.get("display_name")
        or item.get("display_name")
        or item.get("display_model_name")
        or item.get("config_name")
        or ""
    ).strip()


def _merge_function_model_lists(
    lists: Dict[str, List[Dict[str, Any]]],
    site: TraeSiteConfig,
    *,
    ide_only_ids: Optional[Set[str]] = None,
    plan_identity: Optional[int] = None,
) -> List[Dict[str, Any]]:
    """按 Magpie 算法跨 function 聚合 Trae 模型清单，生成主模型与 -max 模型。"""
    ide_only = ide_only_ids or set()
    name_votes: Dict[str, Dict[str, int]] = {}
    for fn in TRAE_FUNCTIONS:
        for m in lists.get(fn) or []:
            if not _is_chat_model(m, site):
                continue
            mid = str(m["config_name"])
            dname = _display_name_of(m)
            bucket = name_votes.setdefault(mid, {})
            bucket[dname] = bucket.get(dname, 0) + 1

    agreed_name: Dict[str, str] = {}
    for mid, counts in name_votes.items():
        top = max(counts.values())
        winners = [n for n, c in counts.items() if c == top]
        agreed_name[mid] = winners[0] if len(winners) == 1 else ""

    def _misnamed(fn: str, m: Dict[str, Any]) -> bool:
        mid = str(m["config_name"])
        if len(name_votes.get(mid, {})) <= 1:
            return False
        dname = _display_name_of(m)
        for other in lists.get(fn) or []:
            if _is_chat_model(other, site) and str(other["config_name"]) != mid and _display_name_of(other) == dname:
                return True
        return False

    def _worth(fn: str, m: Dict[str, Any]) -> int:
        mid = str(m["config_name"])
        score = (
            (2 if _dev_model_detail(m) else 0)
            + (0 if _misnamed(fn, m) else 1)
            + (1 if _display_name_of(m) == agreed_name.get(mid) else 0)
        )
        return score * 2 + (1 if _levels_of(m) else 0)

    best: Dict[str, Tuple[Dict[str, Any], str, int]] = {}
    all_entries: Dict[str, List[Tuple[Dict[str, Any], str]]] = {}
    for fn in TRAE_FUNCTIONS:
        for m in lists.get(fn) or []:
            if not _is_chat_model(m, site):
                continue
            mid = str(m["config_name"])
            all_entries.setdefault(mid, []).append((m, fn))
            w = _worth(fn, m)
            prev = best.get(mid)
            if prev is None or w > prev[2]:
                best[mid] = (m, fn, w)

    catalog: List[Dict[str, Any]] = []
    routing_cache = _MODEL_ROUTING_META.setdefault(site.provider_id, {})

    for mid, (m, fn, _) in best.items():
        if plan_identity is not None:
            idents = _identities_of(m)
            if idents is not None and plan_identity not in idents:
                continue

        dev = _dev_model_detail(m)
        cwt = m.get("context_window_tokens") if isinstance(m.get("context_window_tokens"), dict) else {}
        cws = m.get("context_window_size") if isinstance(m.get("context_window_size"), dict) else {}
        cws_max = cws.get("max")
        if isinstance(cws_max, list) and cws_max:
            cws_max = cws_max[0]
        ctx_raw = cwt.get("dev") or cws_max or cwt.get("max") or m.get("prompt_max_tokens") or 128000
        try:
            ctx = int(ctx_raw or 128000)
        except (TypeError, ValueError):
            ctx = 128000

        try:
            out_max = int((dev or {}).get("max_tokens") or 0)
        except (TypeError, ValueError):
            out_max = 0

        sees = _sees_of(m)
        vision = bool(sees) if sees is not None else False
        efforts = _levels_of(m)
        rate_info = _parse_trae_billing_rate(m)
        dname = _display_name_of(m) or mid
        client_mode = "ide" if mid in ide_only else "solo"

        # 组装 Max 候选（优先按共识名排序）
        entries_for_max = sorted(
            all_entries.get(mid, [(m, fn)]),
            key=lambda pair: 0 if _display_name_of(pair[0]) == agreed_name.get(mid) else 1,
        )
        max_info = _max_model_info(entries_for_max)
        if max_info and site.provider_id == "trae-cn" and mid.lower() in _TRAE_WIDENED_CN:
            ctx = max(ctx, int(max_info["window"]))

        base_entry = _m(
            mid,
            dname,
            ctx,
            vision=vision,
            tools=True,
            reasoning=True,
            max_tokens=out_max,
            efforts=efforts,
            multiplier=rate_info.get("multiplier"),
            original_multiplier=rate_info.get("original_multiplier"),
            billing_status=rate_info.get("billing_status"),
            trae_function=fn,
            trae_model_name=str(dev["model_name"]) if dev and dev.get("model_name") else None,
            trae_client_mode=client_mode,
        )
        catalog.append(base_entry)
        routing_cache[mid] = dict(base_entry)

        max_id = f"{mid}{_TRAE_MAX_SUFFIX}"
        if max_info and max_id not in best:
            max_entry = _m(
                max_id,
                f"{dname} (Max)",
                int(max_info["window"]),
                vision=vision,
                tools=True,
                reasoning=True,
                max_tokens=int(max_info["max_tokens"] or out_max),
                efforts=efforts,
                multiplier=rate_info.get("multiplier"),
                original_multiplier=rate_info.get("original_multiplier"),
                billing_status=rate_info.get("billing_status"),
                trae_function=str(max_info["fn"] or fn),
                trae_model_name=str(max_info["model_name"]),
                trae_client_mode=client_mode,
                trae_base_model=mid,
                trae_max_window=int(max_info["window"]),
            )
            catalog.append(max_entry)
            routing_cache[max_id] = dict(max_entry)

    return catalog


# ---------------------------------------------------------------------------
# 消息转换与 Moonshot (Kimi) JSON Schema 规范化
# ---------------------------------------------------------------------------

def _stringify_content(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for p in content:
            if isinstance(p, str):
                if p:
                    parts.append(p)
            elif isinstance(p, dict):
                pt = p.get("type")
                if pt in ("text", "input_text") and p.get("text"):
                    parts.append(str(p["text"]))
                elif pt in ("image", "image_url", "input_image"):
                    parts.append("[当前模型不支持图片输入，已省略图片]")
        return "\n".join(parts)
    if isinstance(content, dict):
        return json.dumps(content, ensure_ascii=False)
    return str(content)


def _extract_image_part(part: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(part, dict):
        return None
    pt = part.get("type")
    if pt in ("image_url", "input_image"):
        raw = part.get("image_url")
        url = raw.get("url") if isinstance(raw, dict) else (raw if isinstance(raw, str) else part.get("url"))
        if isinstance(url, str) and url.strip():
            return {"type": "image_url", "image_url": {"url": url.strip()}}
    elif pt == "image" and isinstance(part.get("source"), dict):
        src = part["source"]
        if src.get("type") == "base64" and src.get("data"):
            mt = src.get("media_type") or "image/png"
            return {"type": "image_url", "image_url": {"url": f"data:{mt};base64,{src['data']}"}}
    return None


def _split_text_and_images(content: Any, allow_images: bool) -> Tuple[str, List[Dict[str, Any]]]:
    if not allow_images or not isinstance(content, list):
        return _stringify_content(content), []
    images: List[Dict[str, Any]] = []
    text_parts: List[str] = []
    for p in content:
        img = _extract_image_part(p)
        if img is not None:
            images.append(img)
        elif isinstance(p, str):
            if p:
                text_parts.append(p)
        elif isinstance(p, dict):
            pt = p.get("type")
            if pt in ("text", "input_text") and p.get("text"):
                text_parts.append(str(p["text"]))
            elif pt == "tool_result":
                txt = _stringify_content(p.get("content"))
                if txt:
                    text_parts.append(txt)
    return "\n".join(text_parts), images


def _build_trae_messages(
    messages: List[Dict[str, Any]],
    *,
    allow_images: bool = False,
    native_tools_active: bool = False,
) -> List[Dict[str, Any]]:
    """将标准 OpenAI 消息数组转换为 Trae /api/agent/v3/llm_utils_chat 契约。"""
    call_names: Dict[str, str] = {}
    dropped_ids: Set[str] = set()
    pending_tool_images: List[Dict[str, Any]] = []
    raw_items: List[Dict[str, Any]] = []

    def _flush_tool_images() -> None:
        if pending_tool_images:
            raw_items.append({"role": "user", "text": "", "images": list(pending_tool_images)})
            pending_tool_images.clear()

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        if role == "developer":
            role = "system"
        text, images = _split_text_and_images(msg.get("content"), allow_images)

        raw_tcs = msg.get("tool_calls")
        if role == "assistant" and isinstance(raw_tcs, list) and raw_tcs:
            _flush_tool_images()
            if not native_tools_active:
                blocks: List[str] = []
                for tc in raw_tcs:
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    name = str(fn.get("name") or tc.get("name") or "").strip()
                    if not name:
                        continue
                    call_names[str(tc.get("id") or "")] = name
                    raw_args = fn.get("arguments") if "arguments" in fn else tc.get("arguments", "{}")
                    parsed_args: Any = raw_args
                    if isinstance(raw_args, str):
                        try:
                            parsed_args = json.loads(raw_args)
                        except Exception:
                            parsed_args = raw_args
                    blocks.append(f"<tool_call>{json.dumps({'name': name, 'arguments': parsed_args}, ensure_ascii=False)}</tool_call>")
                joined = "\n".join([p for p in [text, *blocks] if p])
                raw_items.append({"role": "assistant", "text": joined, "images": images})
                continue

            calls: List[Dict[str, Any]] = []
            for tc in raw_tcs:
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                name = str(fn.get("name") or tc.get("name") or "").strip()
                tc_id = str(tc.get("id") or "")
                if not name:
                    if tc_id:
                        dropped_ids.add(tc_id)
                    continue
                if not tc_id:
                    tc_id = f"call_{len(call_names) + 1}"
                call_names[tc_id] = name
                args = fn.get("arguments") if "arguments" in fn else tc.get("arguments", "{}")
                if not isinstance(args, str):
                    try:
                        args = json.dumps(args, ensure_ascii=False)
                    except Exception:
                        args = "{}"
                calls.append(
                    {
                        "id": tc_id,
                        "type": "function",
                        "function_call": {"name": name, "arguments": args},
                    }
                )
            if calls:
                raw_items.append({"role": "assistant", "text": text, "images": images, "calls": calls})
            elif text or images:
                raw_items.append({"role": "assistant", "text": text, "images": images})
            continue

        if role == "assistant":
            _flush_tool_images()
            raw_items.append({"role": "assistant", "text": text, "images": images})
        elif role == "tool":
            tid = str(msg.get("tool_call_id") or "")
            if tid in dropped_ids:
                continue
            if not native_tools_active or tid not in call_names:
                _flush_tool_images()
                tname = call_names.get(tid) or str(msg.get("name") or "tool")
                raw_items.append(
                    {
                        "role": "user",
                        "text": f"Result of {tname} (call {tid or '?'}):\n{text}",
                        "images": images,
                    }
                )
                continue
            if images:
                pending_tool_images.extend(images)
            # Trae 拒绝空 tool result（4027）
            tool_text = text or ("(the result's image follows)" if images else "(no output)")
            raw_items.append({"role": "tool", "tool_call_id": tid, "text": tool_text, "images": []})
        else:
            _flush_tool_images()
            raw_items.append({"role": "system" if role == "system" else "user", "text": text, "images": images})

    _flush_tool_images()

    # 合并连续同角色消息（Trae 不接受相邻两条 assistant / user）
    merged: List[Dict[str, Any]] = []
    for item in raw_items:
        role = item["role"]
        imgs = item.get("images") or []
        if role == "tool":
            merged.append(item)
            continue
        if role == "assistant":
            if merged and merged[-1]["role"] == "assistant":
                last = merged[-1]
                last["text"] = "\n\n".join(p for p in (last.get("text"), item.get("text")) if p)
                last["images"] = [*last.get("images", []), *imgs]
                if item.get("calls"):
                    last["calls"] = [*last.get("calls", []), *item["calls"]]
                if not last["text"] and not last["images"] and not last.get("calls"):
                    merged.pop()
                continue
            if not item.get("text") and not imgs and not item.get("calls"):
                continue
            merged.append(dict(item))
            continue

        if not item.get("text") and not imgs:
            continue
        if merged and merged[-1]["role"] == role and role != "system":
            last = merged[-1]
            last["text"] = "\n\n".join(p for p in (last.get("text"), item.get("text")) if p)
            last["images"] = [*last.get("images", []), *imgs]
        else:
            merged.append(dict(item))

    out: List[Dict[str, Any]] = []
    for item in merged:
        blocks: List[Dict[str, Any]] = []
        if item.get("text"):
            blocks.append({"type": "text", "text": item["text"]})
        if item.get("images"):
            blocks.extend(item["images"])
        if item.get("calls"):
            out.append({"role": "assistant", "content": blocks if blocks else None, "tool_calls": item["calls"]})
        elif item["role"] == "tool":
            out.append({"role": "tool", "tool_call_id": item["tool_call_id"], "content": blocks})
        else:
            out.append({"role": item["role"], "content": blocks})

    if not out:
        out.append({"role": "user", "content": [{"type": "text", "text": " "}]})
    return out


_MS_MAP_KEYS = ("properties", "$defs", "definitions", "dependentSchemas", "patternProperties")
_MS_SUB_KEYS = (
    "items",
    "additionalProperties",
    "contains",
    "propertyNames",
    "not",
    "if",
    "then",
    "else",
    "allOf",
    "anyOf",
    "oneOf",
    "prefixItems",
    "unevaluatedProperties",
    "unevaluatedItems",
    "contentSchema",
)
_MS_ALL_TYPES = ("string", "number", "integer", "boolean", "object", "array", "null")


def _ms_each_schema(node: Any, fn: Any) -> None:
    if isinstance(node, list):
        for v in node:
            _ms_each_schema(v, fn)
        return
    if not isinstance(node, dict):
        return
    fn(node)
    for k in _MS_MAP_KEYS:
        sub = node.get(k)
        if isinstance(sub, dict):
            for v in sub.values():
                _ms_each_schema(v, fn)
    for k in _MS_SUB_KEYS:
        if k in node:
            _ms_each_schema(node[k], fn)


def _ms_ref_target(root: Dict[str, Any], ref: str) -> Any:
    if not isinstance(ref, str) or (ref != "#" and not ref.startswith("#/")):
        return None
    cur: Any = root
    for tok in ref.split("/")[1:]:
        tok = tok.replace("~1", "/").replace("~0", "~")
        if isinstance(cur, dict) and tok in cur:
            cur = cur[tok]
        else:
            return None
    return cur


def _ms_value_type(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, int):
        return "integer"
    if isinstance(v, float):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, list):
        return "array"
    return "object"


def _ms_enum_type(vals: Sequence[Any]) -> Optional[Any]:
    found: Optional[str] = None
    has_null = False
    for v in vals:
        vt = _ms_value_type(v)
        if vt == "null":
            has_null = True
            continue
        if vt in ("array", "object"):
            return None
        if found is None or found == vt:
            found = vt
        elif {found, vt} == {"integer", "number"}:
            found = "number"
        else:
            return None
    if found is None:
        return None
    return [found, "null"] if has_null else found


def _ms_schema_types(root: Dict[str, Any], s: Any, depth: int = 0) -> Optional[Set[str]]:
    if depth > 16 or not isinstance(s, dict):
        return None
    if "type" in s:
        t = s["type"]
        return set(str(x) for x in (t if isinstance(t, list) else [t]))
    if "$ref" in s:
        target = _ms_ref_target(root, s["$ref"])
        return None if target is None else _ms_schema_types(root, target, depth + 1)
    if isinstance(s.get("enum"), list) or "const" in s:
        vals = [s["const"]] if "const" in s else s["enum"]
        return {_ms_value_type(v) for v in vals}
    for k in ("oneOf", "anyOf", "allOf"):
        branches = s.get(k)
        if not isinstance(branches, list):
            continue
        acc: Set[str] = set()
        for b in branches:
            bt = _ms_schema_types(root, b, depth + 1)
            if not bt:
                if k != "allOf":
                    return None
                continue
            acc.update(bt)
        if acc:
            return acc
    if any(k in s for k in ("properties", "required", "additionalProperties", "patternProperties")):
        return {"object"}
    if any(k in s for k in ("items", "prefixItems", "minItems", "maxItems")):
        return {"array"}
    if any(k in s for k in ("minLength", "maxLength", "pattern", "format")):
        return {"string"}
    if any(k in s for k in ("minimum", "maximum", "multipleOf")):
        return {"number"}
    return None


def _normalize_moonshot_schema(root: Dict[str, Any]) -> Dict[str, Any]:
    """兼容 Kimi/Moonshot 的 JSON Schema 校验规则，避免 Trae 4027 拒单。"""
    cloned = copy.deepcopy(root)

    def _fix_conflicts(s: Dict[str, Any]) -> None:
        if "$ref" in s and "type" in s:
            t = _ms_ref_target(cloned, s["$ref"])
            if isinstance(t, dict) and '"$ref"' not in json.dumps(t):
                own = {k: v for k, v in s.items() if k != "$ref"}
                s.clear()
                s.update(copy.deepcopy(t))
                s.update(own)
            else:
                s.pop("type", None)
        if isinstance(s.get("anyOf"), list) and "type" in s:
            s.pop("type", None)

    def _fix_enum_const(s: Dict[str, Any]) -> None:
        if "type" in s:
            return
        if isinstance(s.get("enum"), list):
            t = _ms_enum_type(s["enum"])
            if t is not None:
                s["type"] = t
        elif "const" in s:
            t = _ms_enum_type([s["const"]])
            if t is not None:
                s["type"] = t

    def _fix_ref_targets(s: Dict[str, Any]) -> None:
        ref = s.get("$ref")
        if not isinstance(ref, str):
            return
        t = _ms_ref_target(cloned, ref)
        if not isinstance(t, dict) or not t or any(k in t for k in ("type", "anyOf", "$ref")):
            return
        if isinstance(t.get("enum"), list):
            typ = _ms_enum_type(t["enum"])
        elif "const" in t:
            typ = _ms_enum_type([t["const"]])
        else:
            ts = _ms_schema_types(cloned, t)
            if not ts:
                typ = list(_MS_ALL_TYPES)
            else:
                if "integer" in ts and "number" in ts:
                    ts.discard("integer")
                ordered = [x for x in _MS_ALL_TYPES if x in ts]
                typ = ordered[0] if len(ordered) == 1 else ordered
        if typ is not None:
            t["type"] = typ

    _ms_each_schema(cloned, _fix_conflicts)
    _ms_each_schema(cloned, _fix_enum_const)
    _ms_each_schema(cloned, _fix_ref_targets)
    return cloned


def _is_moonshot_model(*names: Any) -> bool:
    return any(re.search(r"kimi|moonshot", str(n or ""), re.I) for n in names)


def _format_trae_tools(tools: Optional[List[Dict[str, Any]]], *, moonshot: bool = False) -> List[Dict[str, Any]]:
    if not tools:
        return []
    out: List[Dict[str, Any]] = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        fn = t.get("function") if isinstance(t.get("function"), dict) else t
        name = str(fn.get("name") or "").strip()
        if not name:
            continue
        params = fn.get("parameters") if "parameters" in fn else fn.get("input_schema")
        if moonshot and isinstance(params, dict):
            params = _normalize_moonshot_schema(params)
        param_str = params if isinstance(params, str) else json.dumps(params if params is not None else {}, ensure_ascii=False)
        out.append(
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": str(fn.get("description") or ""),
                    "parameters": param_str,
                },
            }
        )
    return out


# ---------------------------------------------------------------------------
# SSE 解析、推理去重、原生工具调用聚合与文本工具调用兜底解析
# ---------------------------------------------------------------------------

def _norm_event_name(raw: str) -> str:
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(raw or ""))
    s = re.sub(r"[^A-Za-z0-9]+", "_", s).lower().strip("_")
    return s


def _escape_raw_json_controls(s: str) -> str:
    out: List[str] = []
    in_str = False
    esc = False
    for ch in s:
        if in_str and not esc and ord(ch) < 32:
            if ch == "\n":
                out.append("\\n")
            elif ch == "\r":
                out.append("\\r")
            elif ch == "\t":
                out.append("\\t")
            else:
                out.append(f"\\u{ord(ch):04x}")
            continue
        if in_str and ch == "\\" and not esc:
            esc = True
        else:
            if ch == '"' and not esc:
                in_str = not in_str
            esc = False
        out.append(ch)
    return "".join(out)


def _loose_json_obj(s: str) -> Optional[Dict[str, Any]]:
    if not isinstance(s, str) or not s.strip():
        return None
    for candidate in (s, _escape_raw_json_controls(s)):
        try:
            v = json.loads(candidate)
            if isinstance(v, dict):
                return v
        except Exception:
            pass
    return None


def _is_whole_json_obj(s: str) -> bool:
    return bool(s) and s.lstrip().startswith("{") and _loose_json_obj(s) is not None


def _object_end(s: str, start: int = 0) -> int:
    k = start
    n = len(s)
    while k < n and s[k].isspace():
        k += 1
    if k >= n:
        return -1
    if s[k] != "{":
        return -2
    depth = 0
    in_str = False
    esc = False
    while k < n:
        ch = s[k]
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
        else:
            if ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    return k + 1
        k += 1
    return -1


def _resolve_tool_name(name: str, tools: Sequence[Dict[str, Any]]) -> str:
    declared = [str((t.get("function") if isinstance(t.get("function"), dict) else t).get("name") or "") for t in tools if isinstance(t, dict)]
    declared = [d for d in declared if d]
    if not declared or name in declared:
        return name
    norm = lambda x: re.sub(r"[^a-z0-9]", "", x.lower())
    target = norm(name)
    for d in declared:
        if norm(d) == target:
            return d
    return name


def _unwrap_tool_args(args_str: str, tool_name: str, tools: Sequence[Dict[str, Any]]) -> str:
    """剥离部分模型误多包一层 {"arguments": {...}} / {"input": {...}} 的外层外壳。"""
    props: Dict[str, Any] = {}
    for t in tools:
        if not isinstance(t, dict):
            continue
        f = t.get("function") if isinstance(t.get("function"), dict) else t
        if f.get("name") == tool_name:
            params = f.get("parameters")
            if isinstance(params, dict) and isinstance(params.get("properties"), dict):
                props = params["properties"]
            break
    obj = _loose_json_obj(args_str)
    if obj is None:
        return args_str
    changed = False
    for _ in range(3):
        if len(obj) != 1:
            break
        only_key = next(iter(obj.keys()))
        if only_key not in ("arguments", "input", "parameters", "args") or only_key in props:
            break
        inner = obj[only_key]
        if isinstance(inner, str):
            inner = _loose_json_obj(inner)
        if not isinstance(inner, dict):
            break
        obj = inner
        changed = True
    return json.dumps(obj, ensure_ascii=False) if changed else args_str


def _parse_glm_arg_pairs(body: str, tools: Sequence[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    cleaned = re.sub(r"</tool_?call>\s*$", "", str(body or ""))
    idx = cleaned.find("<arg_key>")
    if idx < 0:
        return None
    name = cleaned[:idx].strip()
    if not name:
        return None
    resolved_name = _resolve_tool_name(name, tools)
    props: Dict[str, Any] = {}
    for t in tools:
        if not isinstance(t, dict):
            continue
        f = t.get("function") if isinstance(t.get("function"), dict) else t
        if f.get("name") == resolved_name and isinstance(f.get("parameters"), dict):
            props = f["parameters"].get("properties") or {}
            break

    args: Dict[str, Any] = {}
    for m in re.finditer(r"<arg_key>([\s\S]*?)</arg_key>\s*<arg_value>([\s\S]*?)(?:</arg_value>|(?=<arg_key>)|$)", cleaned[idx:]):
        k = m.group(1).strip()
        v = m.group(2)
        if not k:
            continue
        ptype = (props.get(k) or {}).get("type") if isinstance(props.get(k), dict) else None
        if ptype == "string":
            args[k] = v
        else:
            try:
                args[k] = json.loads(v.strip())
            except Exception:
                args[k] = v
    return {"name": name, "arguments": args}


def _call_args_json(obj: Dict[str, Any]) -> str:
    a = obj.get("arguments")
    if a is None:
        a = obj.get("input")
    if a is None:
        a = obj.get("parameters")
    if a is None:
        a = {k: v for k, v in obj.items() if k not in ("name", "type", "id")}
    if isinstance(a, str):
        stripped = a.strip()
        if not stripped:
            return "{}"
        parsed = _loose_json_obj(stripped)
        return json.dumps(parsed, ensure_ascii=False) if parsed is not None else stripped
    return json.dumps(a if a is not None else {}, ensure_ascii=False)


def _in_code_context(text_so_far: str) -> bool:
    """判断当前位置是否处于 Markdown 代码块或行内反引号中，避免误把示例文本当工具调用。"""
    fences = len(re.findall(r"(?:^|\n)[ \t]*```", text_so_far))
    if fences % 2 == 1:
        return True
    last_nl = text_so_far.rfind("\n")
    line = text_so_far[last_nl + 1:]
    return line.count("`") % 2 == 1


class _ThoughtDedup:
    def __init__(self) -> None:
        self._all = ""
        self._last = ""

    def add(self, piece: str) -> str:
        prev = self._last
        self._last = piece
        if piece == prev and len(piece) >= 8:
            return ""
        if len(self._all) >= 8 and len(piece) >= 8 and self._all.endswith(piece):
            return ""
        if len(self._all) >= 8 and piece.startswith(self._all):
            piece = piece[len(self._all):]
        self._all += piece
        return piece


class _NativeCallAssembler:
    """聚合 Trae SSE 中的原生 tool_calls（兼容增量片段、累积快照与重发）。"""

    def __init__(self) -> None:
        self.calls: List[Dict[str, Any]] = []

    @staticmethod
    def _first_key(s: str) -> Optional[str]:
        m = re.match(r'^\s*\{\s*"([^"\\]+)"\s*:', s)
        return m.group(1) if m else None

    def push(self, raw_tc: Any) -> None:
        if not isinstance(raw_tc, dict):
            return
        fn = raw_tc.get("function") or raw_tc.get("function_call") or raw_tc
        if not isinstance(fn, dict):
            fn = {}
        name = str(fn.get("name") or raw_tc.get("tool_name") or "")
        idx = raw_tc.get("index") if isinstance(raw_tc.get("index"), int) else None
        raw_a = fn.get("arguments")
        if raw_a is None:
            raw_a = fn.get("args")
        if raw_a is None:
            raw_a = raw_tc.get("params")
        if raw_a is None:
            raw_a = raw_tc.get("input")
        if raw_a is None:
            raw_a = raw_tc.get("parameters")
        args = raw_a if isinstance(raw_a, str) else ("" if raw_a is None else json.dumps(raw_a, ensure_ascii=False))
        cid = str(raw_tc.get("id") or raw_tc.get("tool_call_id") or "")
        if not name and idx is None and not cid and not args:
            return

        slot = None
        for existing in self.calls:
            if (cid and existing["id"] == cid) or (not cid and idx is not None and existing["index"] == idx):
                slot = existing
                break
        if slot is None and not cid and idx is None:
            for existing in reversed(self.calls):
                if existing["name"] == name and (
                    existing["arguments"] == args
                    or (not _is_whole_json_obj(existing["arguments"]) and args.startswith(existing["arguments"]))
                ):
                    slot = existing
                    break
        if slot is None and not name and not cid:
            for existing in reversed(self.calls):
                if not _is_whole_json_obj(existing["arguments"]):
                    if idx is not None and existing["index"] is not None and existing["index"] != idx:
                        continue
                    slot = existing
                    break

        if slot is None:
            if not name:
                return
            self.calls.append({"id": cid, "index": idx, "name": name, "arguments": args})
            return

        if not slot["name"]:
            slot["name"] = name
        elif name and name.startswith(slot["name"]) and name != slot["name"]:
            slot["name"] = name
        if idx is not None and slot["index"] is None:
            slot["index"] = idx
        if not args:
            return

        prev = slot["arguments"]
        if prev.startswith(args) and (
            _is_whole_json_obj(prev)
            or (self._first_key(prev) is not None and self._first_key(prev) == self._first_key(args))
            or (args == prev and len(args) >= 8)
        ):
            return
        if (args != prev and args.startswith(prev)) or _is_whole_json_obj(prev):
            slot["arguments"] = args
        elif (
            args.lstrip().startswith("{")
            and _is_whole_json_obj(args)
            and not _is_whole_json_obj(prev + args)
            and self._first_key(prev)
            and self._first_key(prev) == self._first_key(args)
        ):
            slot["arguments"] = args
        else:
            slot["arguments"] = prev + args

    def finalize(self, tools: Sequence[Dict[str, Any]]) -> List[Dict[str, str]]:
        out: List[Dict[str, str]] = []
        for slot in self.calls:
            name = slot["name"]
            if not name:
                continue
            args = slot["arguments"]
            wrapper = None
            if name.lstrip().startswith("{"):
                wrapper = _loose_json_obj(name)
            elif "<arg_key>" in name:
                wrapper = _parse_glm_arg_pairs(name, tools)
            if isinstance(wrapper, dict) and wrapper.get("name"):
                name = str(wrapper["name"])
                from_name = _call_args_json(wrapper)
                if not args.strip() or args.strip() == "{}":
                    args = from_name
                else:
                    own_obj = _loose_json_obj(args)
                    side_obj = _loose_json_obj(from_name)
                    if isinstance(own_obj, dict) and isinstance(side_obj, dict):
                        args = json.dumps({**side_obj, **own_obj}, ensure_ascii=False)
            if args and not _is_whole_json_obj(args):
                repaired = _loose_json_obj(args)
                if repaired is not None:
                    args = json.dumps(repaired, ensure_ascii=False)
            resolved_name = _resolve_tool_name(name, tools)
            final_args = _unwrap_tool_args(args or "{}", resolved_name, tools)
            out.append(
                {
                    "id": slot["id"] or f"call_{secrets.token_hex(8)}",
                    "name": resolved_name,
                    "arguments": final_args,
                }
            )
        return out


_TEXT_OPEN_RE = re.compile(r"<tool_?call(?:\s+name\s*=\s*\"([^\"]+)\"\s*>|>|(?=\s*\{))")
_TEXT_CLOSE_RE = re.compile(r"</tool_?call>")
_DSML_INVOKE_RE = re.compile(
    r"<\s*[|｜][\s|｜]*DSML[\s|｜]*invoke\s+name\s*=\s*\"([^\"]+)\"\s*>([\s\S]*?)<\s*/\s*[|｜][\s|｜]*DSML[\s|｜]*invoke\s*>"
)
_DSML_PARAM_RE = re.compile(
    r"<\s*[|｜][\s|｜]*DSML[\s|｜]*parameter\s+name\s*=\s*\"([^\"]+)\"((?:\s+\w+\s*=\s*\"[^\"]*\")*)\s*>([\s\S]*?)<\s*/?\s*[|｜][\s|｜]*DSML[\s|｜]*parameter\s*>"
)
_REASON_JSON_RE = re.compile(r'\{\s*"reasoning_content"\s*:')
_HOLD_MARKS = (
    "<tool_call",
    "<toolcall",
    "</tool_call>",
    "<｜DSML｜",
    "<|DSML|",
    '{"reasoning_content"',
)
_HOLD_MAX = max(len(m) for m in _HOLD_MARKS)


class _TextToolParser:
    """增量剥离模型以文本输出的 <tool_call> / GLM <arg_key> / DSML / reasoning_content 块。"""

    def __init__(self, tools: Sequence[Dict[str, Any]]) -> None:
        self.tools = tools
        self.buf = ""
        self.sent = ""

    def push(self, chunk: str, *, end: bool = False) -> Tuple[str, str, List[Dict[str, str]]]:
        self.buf += chunk
        text_out: List[str] = []
        reason_out: List[str] = []
        calls: List[Dict[str, str]] = []

        while self.buf:
            # 1. 检测 {"reasoning_content": ...}
            rm = _REASON_JSON_RE.search(self.buf)
            om = _TEXT_OPEN_RE.search(self.buf)
            dm = _DSML_INVOKE_RE.search(self.buf)

            candidates = [
                (rm.start(), "reason", rm) if rm else None,
                (om.start(), "tool", om) if om else None,
                (dm.start(), "dsml", dm) if dm else None,
            ]
            active = [c for c in candidates if c is not None]
            if not active:
                break
            active.sort(key=lambda x: x[0])
            pos, kind, match = active[0]
            head = self.buf[:pos]

            if kind == "reason":
                end_idx = _object_end(self.buf, pos)
                if end_idx == -1 and not end:
                    text_out.append(head)
                    self.buf = self.buf[pos:]
                    break
                obj = _loose_json_obj(self.buf[pos:end_idx]) if end_idx > 0 else None
                if isinstance(obj, dict) and isinstance(obj.get("reasoning_content"), str):
                    text_out.append(head)
                    reason_out.append(obj["reasoning_content"])
                    self.buf = self.buf[end_idx:]
                    continue
                text_out.append(self.buf[: pos + 1])
                self.buf = self.buf[pos + 1:]
                continue

            if kind == "dsml":
                if _in_code_context(self.sent + "".join(text_out) + head):
                    text_out.append(self.buf[: match.end()])
                    self.buf = self.buf[match.end():]
                    continue
                tname = _resolve_tool_name(match.group(1).strip(), self.tools)
                args_dict: Dict[str, Any] = {}
                for pm in _DSML_PARAM_RE.finditer(match.group(2)):
                    k = pm.group(1)
                    attrs = pm.group(2)
                    val = pm.group(3)
                    if re.search(r'string\s*=\s*"true"', attrs):
                        args_dict[k] = val
                    else:
                        try:
                            args_dict[k] = json.loads(val.strip())
                        except Exception:
                            args_dict[k] = val
                text_out.append(head)
                calls.append(
                    {
                        "id": f"call_{secrets.token_hex(8)}",
                        "name": tname,
                        "arguments": _unwrap_tool_args(json.dumps(args_dict, ensure_ascii=False), tname, self.tools),
                    }
                )
                self.buf = self.buf[match.end():]
                continue

            # kind == "tool"
            if _in_code_context(self.sent + "".join(text_out) + head):
                text_out.append(head + match.group(0))
                self.buf = self.buf[match.end():]
                continue

            named_attr = match.group(1)
            body = self.buf[match.end():]
            cm = _TEXT_CLOSE_RE.search(body)
            if cm is None and not end:
                text_out.append(head)
                self.buf = self.buf[pos:]
                break

            region = body[: cm.start()] if cm else body
            rest = body[cm.end():] if cm else ""
            parsed_call: Optional[Dict[str, str]] = None
            stripped = region.strip()
            if stripped.startswith("{"):
                obj = _loose_json_obj(stripped)
                if isinstance(obj, dict) and (obj.get("name") or named_attr):
                    cname = _resolve_tool_name(str(obj.get("name") or named_attr), self.tools)
                    cargs = _call_args_json(obj) if obj.get("name") else json.dumps(obj, ensure_ascii=False)
                    parsed_call = {
                        "id": f"call_{secrets.token_hex(8)}",
                        "name": cname,
                        "arguments": _unwrap_tool_args(cargs, cname, self.tools),
                    }
            elif "<arg_key>" in region:
                glm = _parse_glm_arg_pairs((named_attr or "") + region, self.tools)
                if glm and glm.get("name"):
                    cname = _resolve_tool_name(str(glm["name"]), self.tools)
                    parsed_call = {
                        "id": f"call_{secrets.token_hex(8)}",
                        "name": cname,
                        "arguments": _unwrap_tool_args(json.dumps(glm["arguments"], ensure_ascii=False), cname, self.tools),
                    }

            if parsed_call is not None:
                text_out.append(head)
                calls.append(parsed_call)
                self.buf = rest.lstrip("\r\n")
                continue

            # 解析失败则按普通文本放出，避免无限死循环
            text_out.append(head + match.group(0))
            self.buf = body

        if end:
            if self.buf:
                text_out.append(self.buf)
                self.buf = ""
        else:
            # 若尾部可能是未闭合标记前缀则暂存等待下一 chunk
            keep = 0
            if any(marker in self.buf for marker in ("<tool_call", "<toolcall", "<｜DSML｜", "<|DSML|", '{"reasoning_content"')):
                idxs = [
                    self.buf.find(m)
                    for m in ("<tool_call", "<toolcall", "<｜DSML｜", "<|DSML|", '{"reasoning_content"')
                    if self.buf.find(m) >= 0
                ]
                if idxs:
                    keep = len(self.buf) - min(idxs)
            else:
                for k in range(min(_HOLD_MAX - 1, len(self.buf)), 0, -1):
                    tail = self.buf[-k:]
                    if any(m.startswith(tail) for m in _HOLD_MARKS):
                        keep = k
                        break
            if keep < len(self.buf):
                text_out.append(self.buf[: len(self.buf) - keep])
                self.buf = self.buf[len(self.buf) - keep:]

        emitted_text = "".join(text_out)
        self.sent += emitted_text
        return emitted_text, "".join(reason_out), calls


def _extract_trae_tokens(u: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(u, dict):
        return None

    def _num(*vals: Any) -> int:
        for v in vals:
            if v is not None and not isinstance(v, bool):
                try:
                    return int(v)
                except (TypeError, ValueError):
                    continue
        return 0

    p = _num(u.get("prompt_tokens"), u.get("input_tokens"), u.get("promptTokens"), u.get("inputTokens"))
    c = _num(u.get("completion_tokens"), u.get("output_tokens"), u.get("completionTokens"), u.get("outputTokens"))
    if not p and not c:
        return None
    total = _num(u.get("total_tokens"), u.get("totalTokens")) or (p + c)
    out: Dict[str, Any] = {
        "prompt_tokens": p,
        "completion_tokens": c,
        "total_tokens": total,
    }
    ptd = u.get("prompt_tokens_details") if isinstance(u.get("prompt_tokens_details"), dict) else {}
    itd = u.get("input_tokens_details") if isinstance(u.get("input_tokens_details"), dict) else {}
    cached = max(
        _num(ptd.get("cached_tokens")),
        _num(itd.get("cached_tokens")),
        _num(u.get("prompt_cache_hit_tokens")),
        _num(u.get("cached_tokens")),
        _num(u.get("cache_read_input_tokens"), u.get("cacheReadInputTokens")),
    )
    if cached > 0:
        out["prompt_tokens_details"] = {"cached_tokens": cached}
    thought = _num(
        u.get("reasoning_tokens"),
        (u.get("completion_tokens_details") or {}).get("reasoning_tokens")
        if isinstance(u.get("completion_tokens_details"), dict)
        else None,
    )
    if thought > 0:
        out["completion_tokens_details"] = {"reasoning_tokens": thought}
    return out


# ---------------------------------------------------------------------------
# Trae CN 单轮商业结算查询（/api/v1/commercial/get_session_usage）
# ---------------------------------------------------------------------------

def _to_float_or_none(v: Any) -> Optional[float]:
    if v is None or isinstance(v, bool):
        return None
    try:
        f = float(str(v).strip())
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


async def _fetch_session_billing_once(
    client: httpx.AsyncClient,
    token: str,
    site: TraeSiteConfig,
    session_id: str,
) -> Optional[Dict[str, Optional[float]]]:
    host = os.getenv("TRAE_USAGE_API_HOST", "").strip() or site.billing_host
    if not host:
        return None
    url = f"{host.rstrip('/')}{_TRAE_BILLING_PATH}"
    try:
        resp = await client.post(
            url,
            headers={"Content-Type": "application/json", "Authorization": f"Cloud-IDE-JWT {token}"},
            json={"session_id": session_id},
            timeout=_TRAE_BILLING_TIMEOUT_S,
        )
    except Exception:
        return None
    if resp.status_code != 200:
        return None
    payload = _safe_json(resp.text)
    data = payload.get("data") if isinstance(payload.get("data"), dict) else payload
    code = str(data.get("code") if data.get("code") is not None else payload.get("code", 0))
    if code != "0":
        return None
    bill = data.get("user_usage_group_by_session") or data.get("userUsageGroupBySession") or data
    if not isinstance(bill, dict):
        return None
    info = bill.get("extra_info") or bill.get("extraInfo") or {}
    if not isinstance(info, dict):
        info = {}

    credits_val: Optional[float] = None
    by_source = bill.get("credits_by_source") or bill.get("creditsBySource")
    if isinstance(by_source, dict):
        nums = [_to_float_or_none(x) for x in by_source.values()]
        valid = [x for x in nums if x is not None]
        if valid:
            credits_val = sum(valid)
    if credits_val is None:
        for k in (
            "credits_float",
            "creditsFloat",
            "credits_consumed",
            "consumed_credits",
            "credit_cost",
            "credits_cost",
            "amount_float",
            "amountFloat",
        ):
            v = _to_float_or_none(bill.get(k))
            if v is not None:
                credits_val = v
                break

    cache_read = _to_float_or_none(info.get("cache_read_token") or info.get("cacheReadToken"))
    inp = _to_float_or_none(info.get("input_token") or info.get("inputToken"))
    outp = _to_float_or_none(info.get("output_token") or info.get("outputToken"))
    if (credits_val or 0) > 0 or (inp or 0) > 0 or (outp or 0) > 0 or (cache_read or 0) > 0:
        return {"credits": credits_val, "cache_read": cache_read, "input": inp, "output": outp}
    return None


async def _settle_turn_billing(
    acc: Dict[str, Any],
    token: str,
    site: TraeSiteConfig,
    session_id: str,
    usage: Optional[Dict[str, Any]],
) -> Optional[Dict[str, Optional[float]]]:
    """轮次结束后在有界时间内读取本次对话新增的真实积分消耗与缓存命中。"""
    if not session_id or not (os.getenv("TRAE_USAGE_API_HOST", "").strip() or site.billing_host):
        return None

    key = f"{acc.get('uid') or acc.get('id') or ''}|{session_id}"
    before = _BILLING_BASELINES.get(key)

    def _total(rec: Optional[Dict[str, Optional[float]]]) -> float:
        if not rec:
            return 0.0
        return float((rec.get("input") or 0) + (rec.get("output") or 0) + (rec.get("cache_read") or 0) + (rec.get("credits") or 0))

    def _own_charge(rec: Dict[str, Optional[float]]) -> bool:
        asked = float((usage or {}).get("prompt_tokens") or 0)
        wrote = float((usage or {}).get("completion_tokens") or 0)
        if asked <= 0 or rec.get("input") is None:
            return False
        if abs(float(rec["input"] or 0) - asked) > max(64.0, asked * 0.02):
            return False
        return rec.get("output") is None or float(rec["output"] or 0) <= wrote + 64.0

    def _settled(rec: Dict[str, Optional[float]]) -> bool:
        if before is not None:
            return (rec.get("cache_read") or 0) > (before.get("cache_read") or 0) or (rec.get("credits") or 0) > (before.get("credits") or 0)
        return (rec.get("cache_read") or 0) > 0 or (rec.get("credits") or 0) > 0 or not _own_charge(rec)

    saw = _total(before) if before is not None else None
    deadline = time.monotonic() + _TRAE_BILLING_WAIT_S
    record: Optional[Dict[str, Optional[float]]] = None

    async with httpx.AsyncClient(timeout=_TRAE_BILLING_TIMEOUT_S) as client:
        for attempt in range(len(_TRAE_BILLING_SETTLE_S) + 1):
            record = await _fetch_session_billing_once(client, token, site, session_id)
            if record is not None and saw is not None and _total(record) < saw:
                _remember_billing_baseline(key, record)
                return None
            moved = record is not None and (saw is None or _total(record) > saw)
            if moved and record is not None and _settled(record):
                break
            left = deadline - time.monotonic() - 0.25
            if left <= 0:
                break
            await asyncio.sleep(min(left, _TRAE_BILLING_SETTLE_S[min(attempt, len(_TRAE_BILLING_SETTLE_S) - 1)]))

    moved = record is not None and (saw is None or _total(record) > saw)
    if not (moved and record is not None and _settled(record)):
        if saw is None and moved and record is not None:
            _remember_billing_baseline(key, record)
        return None

    _remember_billing_baseline(key, record)
    asked = float((usage or {}).get("prompt_tokens") or 0)

    def _clamp_cache(v: Optional[float]) -> Optional[int]:
        if v is None:
            return None
        val = int(round(max(0.0, v)))
        return min(val, int(asked)) if asked > 0 else val

    if before is None:
        if not _own_charge(record):
            return None
        return {"credits": record.get("credits"), "cache_read": _clamp_cache(record.get("cache_read"))}

    delta_credits = max(0.0, (record.get("credits") or 0.0) - (before.get("credits") or 0.0))
    delta_cache = None if record.get("cache_read") is None else _clamp_cache(max(0.0, (record.get("cache_read") or 0.0) - (before.get("cache_read") or 0.0)))
    return {"credits": delta_credits, "cache_read": delta_cache}


def _remember_billing_baseline(key: str, record: Dict[str, Optional[float]]) -> None:
    if key not in _BILLING_BASELINES and len(_BILLING_BASELINES) >= _TRAE_BILLING_KEPT:
        _BILLING_BASELINES.pop(next(iter(_BILLING_BASELINES)), None)
    _BILLING_BASELINES[key] = record


# ---------------------------------------------------------------------------
# 配额汇总（CN 积分包 + Global 美元额度 -> AccountQuotaCard 兼容结构）
# ---------------------------------------------------------------------------

def _fmt_expiry_short(ts_s: float) -> str:
    if ts_s <= 0:
        return ""
    try:
        dt = datetime.fromtimestamp(ts_s, tz=ZoneInfo("Asia/Shanghai"))
        return dt.strftime("%Y-%m-%d %H:%M")
    except Exception:
        return datetime.fromtimestamp(ts_s, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")


def _build_cn_quota_snapshot(body: Dict[str, Any], site: TraeSiteConfig) -> Dict[str, Any]:
    now = time.time()
    packs = body.get("user_entitlement_pack_list")
    if not isinstance(packs, list) and isinstance(body.get("data"), dict):
        packs = body["data"].get("user_entitlement_pack_list")
    if not isinstance(packs, list):
        packs = []

    paid_types = {ptype for ptype, ident in site.plans if ident != 0}
    total_limit = 0.0
    total_used = 0.0
    unlimited = False
    soonest_end = 0.0
    soonest_lapsing = 0.0
    free_left = 0.0
    active_packs = 0

    for p in packs:
        if not isinstance(p, dict):
            continue
        bi = p.get("entitlement_base_info") if isinstance(p.get("entitlement_base_info"), dict) else {}
        quota = bi.get("quota") if isinstance(bi.get("quota"), dict) else {}
        limit_val = _to_float_or_none(quota.get("credits_limit"))
        if limit_val is None:
            continue
        usage_obj = p.get("usage") if isinstance(p.get("usage"), dict) else {}
        used_val = max(0.0, _to_float_or_none(usage_obj.get("credits_amount")) or 0.0)
        if limit_val == -1:
            unlimited = True
        elif limit_val >= 0:
            total_limit += limit_val
        total_used += used_val
        end_s = _parse_timestamp_s(bi.get("end_time") or bi.get("expire_time") or p.get("end_time"))
        has_left = limit_val == -1 or (limit_val > 0 and used_val < limit_val)
        if has_left and (end_s == 0 or end_s > now):
            active_packs += 1
            rest = 0.0 if limit_val == -1 else max(0.0, limit_val - used_val)
            charge_amt = _to_float_or_none(bi.get("charge_amount"))
            try:
                ptype = int(bi.get("product_type"))
            except (TypeError, ValueError):
                ptype = -1
            if limit_val > 0 and charge_amt == 0 and ptype not in paid_types:
                free_left += rest
            if end_s > now:
                if soonest_end == 0 or end_s < soonest_end:
                    soonest_end = end_s
                    soonest_lapsing = rest
                elif abs(end_s - soonest_end) < 1.0:
                    soonest_lapsing += rest

    ident = _identity_from_usage(body, site)
    plan_label = _TRAE_PLAN_NAMES.get(ident, "Credits" if body.get("is_credits_billing") else "Free") if ident is not None else ("Credits" if body.get("is_credits_billing") else "Free")

    buckets: List[Dict[str, Any]] = []
    if unlimited:
        buckets.append(
            {
                "bucket_id": "trae_cn_unlimited",
                "display_name": f"Trae CN 积分（{plan_label}）",
                "window": "credits",
                "remaining_fraction": 1.0,
                "percentage": 100.0,
                "reset_time": _fmt_expiry_short(soonest_end),
                "reset_in": "无限额度",
                "reset_formatted": _fmt_expiry_short(soonest_end) or "长期有效",
                "description": f"当前套餐 {plan_label} · 无限积分额度（已用 {total_used:.2f} credits）",
            }
        )
    elif total_limit > 0:
        remain = max(0.0, total_limit - total_used)
        pct = round(max(0.0, min(100.0, (remain / total_limit) * 100.0)), 1)
        exp_str = _fmt_expiry_short(soonest_end)
        exp_hint = f" · 最早 {exp_str[:10]} 到期 {soonest_lapsing:.2f}" if (exp_str and soonest_lapsing > 0) else ""
        free_hint = f"（含赠分 {free_left:.1f}）" if free_left > 0 else ""
        buckets.append(
            {
                "bucket_id": "trae_cn_credits",
                "display_name": f"积分余额（{plan_label}）",
                "window": "credits",
                "remaining_fraction": round(pct / 100.0, 4),
                "percentage": pct,
                "reset_time": exp_str,
                "reset_in": f"{remain:.1f} / {total_limit:.1f} 积分",
                "reset_formatted": f"最早到期 {exp_str[:10]}" if exp_str else "长期有效",
                "description": f"剩余 {remain:.2f} / {total_limit:.2f} credits{free_hint}{exp_hint}",
            }
        )
    else:
        buckets.append(
            {
                "bucket_id": "trae_cn_empty",
                "display_name": f"积分余额（{plan_label}）",
                "window": "credits",
                "remaining_fraction": 0.0,
                "percentage": 0.0,
                "reset_time": "",
                "reset_in": "0 / 0 积分",
                "reset_formatted": "暂无有效积分包",
                "description": "当前无可用积分包，可尝试每日签到或在官网领取额度",
            }
        )

    return {
        "ok": True,
        "cached": False,
        "fetched_at": now,
        "gemini": {},
        "claude": {},
        "groups": [
            {
                "display_name": f"{site.display_name} 积分余额",
                "description": f"当前套餐 {plan_label} · 活跃资源包 {active_packs} 个",
                "buckets": buckets,
            }
        ],
    }


def _build_global_quota_snapshot(body: Dict[str, Any], site: TraeSiteConfig) -> Dict[str, Any]:
    now = time.time()
    packs = body.get("user_entitlement_pack_list")
    if not isinstance(packs, list) and isinstance(body.get("data"), dict):
        packs = body["data"].get("user_entitlement_pack_list")
    if not isinstance(packs, list):
        packs = []

    pack = None
    for p in packs:
        if isinstance(p, dict) and (p.get("usage") or (isinstance(p.get("entitlement_base_info"), dict) and p["entitlement_base_info"].get("quota"))):
            pack = p
            break
    if not pack:
        return {"ok": False, "error": "Trae Global 配额响应中未找到有效权益包"}

    bi = pack.get("entitlement_base_info") if isinstance(pack.get("entitlement_base_info"), dict) else {}
    quota = bi.get("quota") if isinstance(bi.get("quota"), dict) else {}
    usage_obj = pack.get("usage") if isinstance(pack.get("usage"), dict) else {}

    basic = _to_float_or_none(quota.get("basic_usage_limit")) or 0.0
    bonus = _to_float_or_none(quota.get("bonus_usage_limit")) or 0.0
    used_basic = _to_float_or_none(usage_obj.get("basic_usage_amount")) or 0.0
    used_bonus = _to_float_or_none(usage_obj.get("bonus_usage_amount")) or 0.0

    total = max(0.0, basic + bonus)
    used = max(0.0, used_basic + used_bonus)
    remain = max(0.0, total - used)
    pct = round(max(0.0, min(100.0, (remain / total) * 100.0)), 1) if total > 0 else 0.0
    end_s = _parse_timestamp_s(bi.get("end_time"))
    exp_str = _fmt_expiry_short(end_s)
    plan_label = str(pack.get("display_desc") or "Free").strip() or "Free"

    return {
        "ok": True,
        "cached": False,
        "fetched_at": now,
        "gemini": {},
        "claude": {},
        "groups": [
            {
                "display_name": f"{site.display_name} 额度",
                "description": f"当前方案 {plan_label}",
                "buckets": [
                    {
                        "bucket_id": "trae_global_usd",
                        "display_name": f"Dollar Usage（{plan_label}）",
                        "window": "usd",
                        "remaining_fraction": round(pct / 100.0, 4),
                        "percentage": pct,
                        "reset_time": exp_str,
                        "reset_in": f"${remain:.2f} / ${total:.2f}",
                        "reset_formatted": f"重置于 {exp_str[:10]}" if exp_str else "周期重置",
                        "description": f"剩余 ${remain:.2f} / ${total:.2f}（已用 ${used:.2f}）"
                        + (f" · 重置 {exp_str[:10]}" if exp_str else ""),
                    }
                ],
            }
        ],
    }


# ---------------------------------------------------------------------------
# TraeAdapter（实现 BaseAccountAdapter 全部接口）
# ---------------------------------------------------------------------------

class TraeAdapter(BaseAccountAdapter):
    """Trae CN / Global 算力账号适配器。"""

    def __init__(self, site: TraeSiteConfig):
        self.site = site
        self.provider_id = site.provider_id
        self.display_name = site.display_name
        self.sub_title = site.sub_title
        self.author = "ByteDance / Trae"
        self.icon = site.provider_id

    def generate_auth_params(self, redirect_uri: str, *, device: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        dev = device or _new_device(self.site)
        trace_id = str(uuid.uuid4())
        params = {
            "login_version": "1",
            "auth_from": "solo",
            "login_channel": "native_ide",
            "plugin_version": self.site.plugin_version,
            "auth_type": "local",
            "client_id": self.site.client_id,
            "redirect": "0",
            "login_trace_id": trace_id,
            "auth_callback_url": redirect_uri,
            "machine_id": dev["machine_id"],
            "device_id": dev["device_id"],
            "x_device_id": dev["device_id"],
            "x_machine_id": dev["machine_id"],
            "x_device_brand": self.site.brand,
            "x_device_type": "windows",
            "x_os_version": "Windows 10 Pro",
            "x_env": "",
            "x_app_version": self.site.ide_version,
            "x_app_type": "stable",
            "hide_saas_login": "false",
        }
        return {
            "auth_url": f"{self.site.web_host}/authorization?{urlencode(params)}",
            "state": trace_id,
            "device": dev,
        }

    async def exchange_token(
        self,
        code: str,
        redirect_uri: str,
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        raise RuntimeError("Trae 请使用专属的浏览器 loopback 授权流程（/trae-plugin/{provider_id}/login/start）。")

    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        if not refresh_token:
            raise RuntimeError(f"invalid_grant: 缺少 refresh_token，请重新登录 {self.site.display_name}")
        acc = _lookup_account_meta(self.provider_id, refresh_token=refresh_token)
        work_acc = dict(acc) if acc else {"refresh_token": refresh_token, "client_id": self.site.client_id}
        work_acc["refresh_token"] = refresh_token
        refreshed = await _renew_trae_token(work_acc, self.site)
        # 同步写回设备密钥与刷新令牌到期元信息（供 manager._save 落盘）
        if acc:
            for k in (
                "device_id",
                "machine_id",
                "device_public_key",
                "device_private_key",
                "refresh_expires_at",
                "refresh_lead",
                "refresh_end_settled",
                "client_id",
            ):
                if refreshed.get(k) not in (None, ""):
                    acc[k] = refreshed[k]
                elif k == "refresh_end_settled" and k in refreshed:
                    acc[k] = refreshed[k]
        return refreshed

    async def fetch_user_info(self, access_token: str) -> Dict[str, Any]:
        claims = _decode_jwt_payload(access_token)
        data_claims = claims.get("data") if isinstance(claims.get("data"), dict) else {}
        uid = str(claims.get("uid") or claims.get("sub") or data_claims.get("uid") or data_claims.get("user_id") or "").strip()
        name = str(claims.get("name") or claims.get("screen_name") or data_claims.get("screen_name") or "").strip()
        acc_id = uid or f"trae_{secrets.token_hex(6)}"
        return {
            "id": acc_id,
            "uid": uid or acc_id,
            "email": name or acc_id,
            "name": name or acc_id,
        }

    async def _post_batch_models(
        self,
        client: httpx.AsyncClient,
        acc: Dict[str, Any],
        access_token: str,
        *,
        use_ide_client: bool = False,
    ) -> Optional[Dict[str, List[Dict[str, Any]]]]:
        api_host = _resolve_api_host(acc, self.site)
        url = f"{api_host}/api/ide/v1/batch_get_detail_param"
        headers = _ide_headers(acc, self.site, access_token=access_token, extra={"Accept": "application/json"}, use_ide_client=use_ide_client)
        resp = await client.post(
            url,
            headers=headers,
            json={
                "functions": list(TRAE_FUNCTIONS),
                "agent_type": "",
                "current_config_info": {"config_name": "", "is_custom_model": False},
                "mode_type": 0,
                "access_type": 0,
                "ab_force_vids": "",
                "ab_autotest_advanced_mode": 0,
                "show_custom_model": True,
            },
        )
        v = _safe_json(resp.text)
        code, msg = _extract_error_parts(v)
        if resp.status_code == 401 or _is_lapsed_code(code, self.site):
            raise PermissionError(f"{self.site.display_name} 登录已失效 ({msg or code or resp.status_code})")
        if resp.status_code != 200:
            raise RuntimeError(f"{self.site.display_name} 模型列表请求失败 (HTTP {resp.status_code}): {msg}")
        groups = v.get("function_configs")
        if not isinstance(groups, list) and isinstance(v.get("data"), dict):
            groups = v["data"].get("function_configs")
        if not isinstance(groups, list):
            return None
        out: Dict[str, List[Dict[str, Any]]] = {}
        for g in groups:
            if not isinstance(g, dict):
                continue
            fn = str(g.get("function") or "")
            items = g.get("config_info_list")
            if fn not in TRAE_FUNCTIONS or not isinstance(items, list):
                continue
            out.setdefault(fn, []).extend([m for m in items if isinstance(m, dict) and m.get("config_name")])
        return out if any(out.values()) else None

    async def _post_single_fn_models(
        self,
        client: httpx.AsyncClient,
        acc: Dict[str, Any],
        access_token: str,
        fn: str,
    ) -> List[Dict[str, Any]]:
        api_host = _resolve_api_host(acc, self.site)
        url = f"{api_host}/api/ide/v1/get_detail_param"
        headers = _ide_headers(acc, self.site, access_token=access_token, extra={"Accept": "application/json"})
        resp = await client.post(
            url,
            headers=headers,
            json={
                "function": fn,
                "config_names": None,
                "need_prompt": False,
                "current_config_info": None,
                "poly_prompt": True,
                "mode_type": None,
                "agent_type": None,
            },
        )
        v = _safe_json(resp.text)
        code, msg = _extract_error_parts(v)
        if resp.status_code == 401 or _is_lapsed_code(code, self.site):
            raise PermissionError(f"{self.site.display_name} 登录已失效 ({msg or code or resp.status_code})")
        if resp.status_code != 200:
            raise RuntimeError(f"HTTP {resp.status_code}: {msg}")
        items = v.get("config_info_list")
        if not isinstance(items, list) and isinstance(v.get("data"), dict):
            items = v["data"].get("config_info_list")
        return [m for m in (items or []) if isinstance(m, dict) and m.get("config_name")]

    async def _fetch_plan_identity(self, client: httpx.AsyncClient, acc: Dict[str, Any], access_token: str) -> Optional[int]:
        if not self.site.plans:
            return None
        try:
            url = f"{_resolve_pay_host(acc, self.site)}/trae/api/v2/pay/ide_user_ent_usage"
            headers = _ide_headers(acc, self.site, access_token=access_token, extra={"Accept": "application/json"})
            resp = await client.post(url, headers=headers, json={"require_usage": True, "req_source": 0})
            if resp.status_code != 200:
                return None
            v = _safe_json(resp.text)
            code, _ = _extract_error_parts(v)
            if code and code != "0":
                return None
            return _identity_from_usage(v, self.site)
        except Exception:
            return None

    async def fetch_recommended_models(
        self,
        access_token: str,
        project_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if not access_token:
            return list(get_trae_default_models(self.provider_id))
        acc = _lookup_account_meta(self.provider_id, access_token=access_token)
        async with httpx.AsyncClient(timeout=20.0) as client:
            tasks: List[Any] = [self._post_batch_models(client, acc, access_token, use_ide_client=False)]
            if self.site.ide_client_version:
                tasks.append(self._post_batch_models(client, acc, access_token, use_ide_client=True))
            else:
                tasks.append(asyncio.sleep(0, result=None))
            tasks.append(self._fetch_plan_identity(client, acc, access_token))
            results = await asyncio.gather(*tasks, return_exceptions=True)

            primary_res, ide_res, plan_res = results[0], results[1], results[2]
            if isinstance(primary_res, PermissionError):
                raise RuntimeError(str(primary_res)) from primary_res

            lists = primary_res if isinstance(primary_res, dict) else None
            if not lists:
                single_results = await asyncio.gather(
                    *[self._post_single_fn_models(client, acc, access_token, fn) for fn in TRAE_FUNCTIONS],
                    return_exceptions=True,
                )
                for sr in single_results:
                    if isinstance(sr, PermissionError):
                        raise RuntimeError(str(sr)) from sr
                lists = {}
                for fn, sr in zip(TRAE_FUNCTIONS, single_results):
                    if isinstance(sr, list) and sr:
                        lists[fn] = sr
                if not any(lists.values()):
                    if isinstance(primary_res, Exception):
                        raise RuntimeError(str(primary_res)) from primary_res
                    raise RuntimeError(f"{self.site.display_name} 上游未返回可用模型列表")

            ide_only: Set[str] = set()
            if isinstance(ide_res, dict):
                own_ids = {str(m["config_name"]) for arr in lists.values() for m in arr if m.get("config_name")}
                for fn in TRAE_FUNCTIONS:
                    extra_items = [m for m in (ide_res.get(fn) or []) if str(m.get("config_name") or "") not in own_ids]
                    if extra_items:
                        lists.setdefault(fn, []).extend(extra_items)
                        for m in extra_items:
                            ide_only.add(str(m["config_name"]))

            plan_identity = plan_res if isinstance(plan_res, int) else None
            catalog = _merge_function_model_lists(lists, self.site, ide_only_ids=ide_only, plan_identity=plan_identity)
            return catalog

    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        if not access_token:
            return list(get_trae_default_models(self.provider_id))
        try:
            models = await self.fetch_recommended_models(access_token)
            if models:
                return models
        except Exception as exc:
            logger.debug("[Trae] %s 拉取在线模型失败，回退默认目录: %s", self.provider_id, exc)
        return list(get_trae_default_models(self.provider_id))

    async def test_connection(self, access_token: str) -> Dict[str, Any]:
        t0 = time.time()
        acc = _lookup_account_meta(self.provider_id, access_token=access_token)
        try:
            models = await self.fetch_recommended_models(access_token)
            latency_ms = int((time.time() - t0) * 1000)
            return {
                "ok": True,
                "latency_ms": latency_ms,
                "email": acc.get("email") or acc.get("name") or self.site.display_name,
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
        acc = _lookup_account_meta(self.provider_id, access_token=access_token, account_id=account_id or "")
        pay_host = _resolve_pay_host(acc, self.site)
        headers = _ide_headers(acc, self.site, access_token=access_token, extra={"Accept": "application/json"})

        if self.provider_id == "trae-cn":
            url = f"{pay_host}/trae/api/v2/pay/ide_user_ent_usage"
            payload: Dict[str, Any] = {"require_usage": True, "req_source": 0}
        else:
            url = f"{pay_host}/trae/api/v1/pay/user_current_entitlement_list"
            payload = {}

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(url, headers=headers, json=payload)
        except Exception as exc:
            return {"ok": False, "error": f"{self.site.display_name} 配额查询异常: {exc}"}

        v = _safe_json(resp.text)
        code, msg = _extract_error_parts(v)
        if resp.status_code == 401 or _is_lapsed_code(code, self.site):
            return {
                "ok": False,
                "error_code": "AT_EXPIRED",
                "status_code": 401,
                "error": f"{self.site.display_name} 登录已失效 ({msg or code or resp.status_code})，请重新授权",
            }
        if resp.status_code == 429:
            return {"ok": False, "rate_limited": True, "status_code": 429, "error": "配额查询过于频繁 (429)"}
        if resp.status_code != 200 or (code and code != "0"):
            return {"ok": False, "error": f"{self.site.display_name} 配额接口异常: {msg or f'HTTP {resp.status_code}'}"}

        if self.provider_id == "trae-cn":
            return _build_cn_quota_snapshot(v, self.site)
        return _build_global_quota_snapshot(v, self.site)

    def _lookup_model_meta(self, model: str) -> Dict[str, Any]:
        cached = (_MODEL_ROUTING_META.get(self.provider_id) or {}).get(model)
        if cached:
            return cached
        try:
            from backend.compute_accounts.manager import ComputeAccountsManager
            mgr = ComputeAccountsManager.get_instance()
            for m in mgr.get_active_models(self.provider_id):
                if m.get("id") == model:
                    return m
        except Exception:
            pass
        for m in get_trae_default_models(self.provider_id):
            if m.get("id") == model:
                return m
        return {}

    def _classify_stream_error(
        self,
        *,
        status_code: int,
        code: str,
        message: str,
        who: str,
        model: str,
        plan: Optional[int],
        asked_from: float,
        asked_before: Optional[float],
    ) -> Dict[str, Any]:
        msg = message or f"HTTP {status_code}"
        if status_code == 401 or _is_lapsed_code(code, self.site) or (status_code == 403 and _LAPSED_WORDS_RE.search(msg)):
            return {
                "type": "error",
                "status_code": 401,
                "error_code": "AT_EXPIRED",
                "error": f"{self.site.display_name} 登录已失效（{msg}），请重新「浏览器授权」。",
            }
        if plan is not None:
            plan_name = _TRAE_PLAN_NAMES.get(plan, f"plan {plan}")
            _PLAN_REFUSED_MODELS.setdefault(who, {})[model] = (time.time(), plan)
            return {
                "type": "error",
                "status_code": 403,
                "error_code": "TRAE_PLAN_RESTRICTED",
                "no_retry": True,
                "error": f"{self.site.display_name} 当前账号套餐（{plan_name}）不可用模型 {model}（code {code or '1005'}），请切换套餐内模型。",
            }
        if code == "4011" and self.provider_id == "trae-cn":
            now = time.time()
            run = _ACCOUNT_4011_RUN.get(who)
            if not run:
                run = {"since": asked_from, "idle": 0.0 if asked_before is None else max(0.0, asked_from - asked_before)}
                _ACCOUNT_4011_RUN[who] = run
            is_long = (now - run["since"] >= TRAE_REFUSED_LONG_S) or (run["idle"] >= TRAE_REFUSED_LONG_S)
            if is_long:
                return {
                    "type": "error",
                    "status_code": 429,
                    "error_code": "TRAE_REFUSED_4011",
                    "cooldown_seconds": TRAE_REFUSED_COOLDOWN_S,
                    "no_retry": True,
                    "error": (
                        f"Trae CN 持续对该账号返回 4011（{msg}），非短暂限流；"
                        "官方可能正限制该账号的非客户端调用，已自动冷却 30 分钟，建议改用 Trae 官方客户端或切换备用账号。"
                    ),
                }
            return {
                "type": "error",
                "status_code": 429,
                "error_code": "TRAE_RATE_LIMIT_4011",
                "cooldown_seconds": 300,
                "no_retry": True,
                "error": f"Trae CN 限流/风控拦截 (4011): {msg}",
            }
        if status_code == 429 or code in _QUOTA_CODES or (status_code == 403 and _QUOTA_WORDS_RE.search(msg)):
            return {
                "type": "error",
                "status_code": 429,
                "error_code": f"TRAE_{code or '429'}",
                "cooldown_seconds": 300,
                "no_retry": True,
                "error": f"{self.site.display_name} 配额或频控受限 ({code or status_code}): {msg}",
            }
        return {
            "type": "error",
            "status_code": status_code if status_code >= 400 else 502,
            "error": f"{self.site.display_name} 调用失败 ({code or status_code}): {msg}",
        }

    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        if not access_token:
            yield {"type": "error", "status_code": 401, "error": f"{self.site.display_name} 未提供有效凭据，请先登录。"}
            return

        acc = _lookup_account_meta(self.provider_id, access_token=access_token)
        who = str(acc.get("uid") or acc.get("id") or acc.get("name") or self.provider_id)
        model_meta = self._lookup_model_meta(model)
        if not model_meta and (model.endswith(_TRAE_MAX_SUFFIX) or self.site.ide_client_version):
            try:
                live = await self.fetch_recommended_models(access_token)
                if live:
                    model_meta = self._lookup_model_meta(model)
            except Exception:
                pass

        base_model = str(model_meta.get("trae_base_model") or (model[: -len(_TRAE_MAX_SUFFIX)] if model.endswith(_TRAE_MAX_SUFFIX) else model))
        is_max = bool(model_meta.get("trae_max_window"))
        use_ide_client = model_meta.get("trae_client_mode") == "ide"
        allow_images = bool(model_meta.get("vision", True)) if model_meta else True
        supported_efforts = list(model_meta.get("supported_efforts") or [])
        listed_fn = str(model_meta.get("trae_function") or "").strip()
        listed_model_name = str(model_meta.get("trae_model_name") or "").strip()
        meta_max_tokens = int(model_meta.get("max_tokens") or 0)

        raw_tools = kwargs.get("tools")
        tool_choice = kwargs.get("tool_choice")
        native_tools_active = isinstance(raw_tools, list) and len(raw_tools) > 0 and tool_choice != "none"
        trae_messages = _build_trae_messages(messages, allow_images=allow_images, native_tools_active=native_tools_active)
        trae_tools = (
            _format_trae_tools(raw_tools, moonshot=_is_moonshot_model(base_model, listed_model_name, model))
            if native_tools_active
            else []
        )

        session_id = _derive_trae_session_id(acc, messages, kwargs)
        api_host = _resolve_api_host(acc, self.site)
        chat_url = f"{api_host}/api/agent/v3/llm_utils_chat"

        fn_candidates: List[str] = []
        for cand in (listed_fn, _ACCOUNT_LAST_FN.get(who, ""), *TRAE_FUNCTIONS):
            if cand and cand not in fn_candidates:
                fn_candidates.append(cand)

        asked_from = time.time()
        asked_before = _ACCOUNT_LAST_ASK.get(who)
        _ACCOUNT_LAST_ASK[who] = asked_from

        last_err: Optional[Dict[str, Any]] = None
        last_plan: Optional[int] = None
        queue_timeout_s = _env_timeout_s("TRAE_QUEUE_TIMEOUT_SECONDS", TRAE_QUEUE_TIMEOUT_S)
        deep_queue_fast_fail_s = _env_timeout_s("TRAE_DEEP_QUEUE_FAST_FAIL_SECONDS", TRAE_DEEP_QUEUE_FAST_FAIL_S)
        first_answer_timeout_s = _env_timeout_s("TRAE_FIRST_ANSWER_TIMEOUT_SECONDS", TRAE_FIRST_ANSWER_TIMEOUT_S)
        timeout = httpx.Timeout(connect=20.0, read=120.0, write=60.0, pool=10.0)

        for fn in fn_candidates:
            body: Dict[str, Any] = {
                "messages": trae_messages,
                "function": fn,
                "config_name": base_model,
                "model": base_model,
                "stream": True,
                "request_id": str(uuid.uuid4()),
                "session_id": session_id,
            }
            if listed_model_name and (fn == listed_fn or is_max):
                body["model_name"] = listed_model_name

            effort = _resolve_trae_effort(supported_efforts, kwargs.get("reasoning_effort"))
            if effort:
                body["reasoning_effort"] = effort

            asked_max = kwargs.get("max_tokens")
            if isinstance(asked_max, (int, float)) and asked_max > 0:
                body["max_tokens"] = min(int(asked_max), meta_max_tokens) if meta_max_tokens > 0 else int(asked_max)
            elif meta_max_tokens > 0:
                body["max_tokens"] = meta_max_tokens

            if is_max and model_meta.get("trae_max_window"):
                max_win = int(model_meta["trae_max_window"])
                body["user_message_context"] = {
                    "model_info": {"prompt_max_tokens": max(1024, max_win - int(body.get("max_tokens") or 0))}
                }

            if isinstance(kwargs.get("temperature"), (int, float)):
                body["temperature"] = float(kwargs["temperature"])

            if trae_tools:
                body["tools"] = trae_tools
                if isinstance(tool_choice, dict):
                    tc_fn = tool_choice.get("function") if isinstance(tool_choice.get("function"), dict) else {}
                    body["tool_choice"] = tc_fn.get("name") or tool_choice.get("name") or "auto"
                elif isinstance(tool_choice, str):
                    body["tool_choice"] = tool_choice

            # 仅在未收到有效正文/工具前的网络/TLS/502/503/504 故障进行有限重试（不重试 429/4011/排队超时）
            retry_next_fn = False
            for attempt in range(1, 4):
                rid = str(uuid.uuid4())
                headers = _ide_headers(
                    acc,
                    self.site,
                    access_token=access_token,
                    extra={"Accept": "text/event-stream", "x-request-id": rid},
                    use_ide_client=use_ide_client,
                )
                emitted_any = False
                has_effective_output = False
                attempt_had_thinking = False
                thought_dedup = _ThoughtDedup()
                native_calls = _NativeCallAssembler()
                text_parser = _TextToolParser(raw_tools if isinstance(raw_tools, list) else [])
                last_usage: Optional[Dict[str, Any]] = None
                saw_done = False

                try:
                    async with httpx.AsyncClient(timeout=timeout, http2=False) as client:
                        async with client.stream("POST", chat_url, headers=headers, json=body) as resp:
                            if resp.status_code in (502, 503, 504) and attempt < 3:
                                await resp.aread()
                                await asyncio.sleep((0.4 if attempt == 1 else 1.2) + random.uniform(0.0, 0.2))
                                continue

                            if resp.status_code >= 400:
                                raw_err = (await resp.aread()).decode("utf-8", "replace")
                                code, msg = _extract_error_parts(raw_err)
                                plan = _extract_plan_from_error(raw_err)
                                if plan is not None:
                                    last_plan = plan
                                last_err = self._classify_stream_error(
                                    status_code=resp.status_code,
                                    code=code,
                                    message=msg or raw_err.strip()[:300],
                                    who=who,
                                    model=model,
                                    plan=last_plan,
                                    asked_from=asked_from,
                                    asked_before=asked_before,
                                )
                                if resp.status_code == 400 and code in _WRONG_FUNCTION_CODES and plan is None:
                                    retry_next_fn = True
                                break

                            ct = (resp.headers.get("content-type") or "").lower()
                            if "event-stream" not in ct and "json" in ct:
                                raw_json = (await resp.aread()).decode("utf-8", "replace")
                                code, msg = _extract_error_parts(raw_json)
                                plan = _extract_plan_from_error(raw_json)
                                if plan is not None:
                                    last_plan = plan
                                last_err = self._classify_stream_error(
                                    status_code=502,
                                    code=code,
                                    message=msg or raw_json.strip()[:300],
                                    who=who,
                                    model=model,
                                    plan=last_plan,
                                    asked_from=asked_from,
                                    asked_before=asked_before,
                                )
                                if code in _WRONG_FUNCTION_CODES and plan is None:
                                    retry_next_fn = True
                                break

                            cur_event = ""
                            data_lines: List[str] = []

                            async def _iter_sse() -> AsyncGenerator[Tuple[str, Any], None]:
                                nonlocal cur_event, data_lines
                                async for raw_line in resp.aiter_lines():
                                    line = raw_line.rstrip("\r")
                                    if not line:
                                        if data_lines:
                                            raw_data = "\n".join(data_lines)
                                            data_lines = []
                                            try:
                                                parsed_data: Any = json.loads(raw_data)
                                            except Exception:
                                                parsed_data = raw_data
                                            ev = cur_event or (
                                                str(parsed_data.get("event") or parsed_data.get("type") or "")
                                                if isinstance(parsed_data, dict)
                                                else ""
                                            )
                                            cur_event = ""
                                            yield ev, parsed_data
                                        continue
                                    if line.startswith(":"):
                                        continue
                                    if line.startswith("event:"):
                                        if data_lines:
                                            raw_data = "\n".join(data_lines)
                                            data_lines = []
                                            try:
                                                parsed_data = json.loads(raw_data)
                                            except Exception:
                                                parsed_data = raw_data
                                            ev = cur_event or (
                                                str(parsed_data.get("event") or parsed_data.get("type") or "")
                                                if isinstance(parsed_data, dict)
                                                else ""
                                            )
                                            yield ev, parsed_data
                                        cur_event = line[6:].strip()
                                    elif line.startswith("data:"):
                                        data_lines.append(line[5:].lstrip())
                                if data_lines:
                                    raw_data = "\n".join(data_lines)
                                    data_lines = []
                                    try:
                                        parsed_data = json.loads(raw_data)
                                    except Exception:
                                        parsed_data = raw_data
                                    ev = cur_event or (
                                        str(parsed_data.get("event") or parsed_data.get("type") or "")
                                        if isinstance(parsed_data, dict)
                                        else ""
                                    )
                                    cur_event = ""
                                    yield ev, parsed_data

                            stream_failed = False
                            stream_opened_at = time.monotonic()
                            queue_started_at: Optional[float] = None
                            queue_position: Optional[int] = None
                            queue_logged = False
                            async for ev_raw, payload_ev in _iter_sse():
                                if payload_ev == "[DONE]":
                                    saw_done = True
                                    break
                                ev_name = _norm_event_name(ev_raw)
                                d = payload_ev if isinstance(payload_ev, dict) else {}

                                if ev_name == "error" or (
                                    ev_name != "output"
                                    and d.get("code") not in (None, 0, "0")
                                    and d.get("message")
                                    and not d.get("response")
                                    and not d.get("content")
                                ):
                                    code, msg = _extract_error_parts(d)
                                    plan = _extract_plan_from_error(d)
                                    if plan is not None:
                                        last_plan = plan
                                    last_err = self._classify_stream_error(
                                        status_code=502,
                                        code=code,
                                        message=msg,
                                        who=who,
                                        model=model,
                                        plan=last_plan,
                                        asked_from=asked_from,
                                        asked_before=asked_before,
                                    )
                                    if not emitted_any and code in _WRONG_FUNCTION_CODES and plan is None:
                                        retry_next_fn = True
                                    stream_failed = True
                                    break

                                if ev_name in ("queue_timeout", "queue_cancel", "queue_failed"):
                                    pos_raw = d.get("position")
                                    try:
                                        if pos_raw is not None:
                                            queue_position = int(pos_raw)
                                    except (TypeError, ValueError):
                                        pass
                                    qmsg = str(d.get("message") or "").strip()
                                    pos_txt = f"当前排在第 {queue_position} 位，" if queue_position is not None else ""
                                    last_err = {
                                        "type": "error",
                                        "status_code": 429,
                                        "error_code": "TRAE_QUEUE_TIMEOUT",
                                        "no_retry": True,
                                        "error": (
                                            f"{self.site.display_name} 服务端排队中止（{pos_txt}{qmsg or ev_name}）；"
                                            "请稍后再试、切换其他模型或改用 Trae 官方客户端。"
                                        ),
                                    }
                                    stream_failed = True
                                    break

                                if ev_name in ("queue_begin", "request_wait_in_queue"):
                                    now_mono = time.monotonic()
                                    if queue_started_at is None:
                                        queue_started_at = now_mono
                                    pos_raw = d.get("position")
                                    if pos_raw is not None:
                                        try:
                                            queue_position = int(pos_raw)
                                        except (TypeError, ValueError):
                                            pass
                                    if not queue_logged and queue_position is not None:
                                        queue_logged = True
                                        logger.info(
                                            "[Trae] %s 模型 %s 进入服务端排队 (fn=%s, position=%s)",
                                            self.site.display_name,
                                            model,
                                            fn,
                                            queue_position,
                                        )

                                if ev_name == "token_usage":
                                    u = _extract_trae_tokens(d.get("usage") if isinstance(d.get("usage"), dict) else d)
                                    if u:
                                        last_usage = u
                                    continue

                                if ev_name in ("done", "response_done", "stream_done"):
                                    u = _extract_trae_tokens(d.get("usage"))
                                    if u:
                                        last_usage = u
                                    saw_done = True
                                    break

                                if ev_name not in _ANSWER_EVENTS:
                                    # Trae 在排队时每 1-3 秒推送 request_wait_in_queue / progress_notice，
                                    # 会持续重置底层 socket read timeout；此处显式按排队/首字上限快速中止，
                                    # 避免 Free/限免深队列（如排队 2500+ 位）无反馈卡死数分钟。
                                    if not emitted_any:
                                        now_mono = time.monotonic()
                                        if queue_started_at is not None and queue_timeout_s > 0:
                                            waited_q = now_mono - queue_started_at
                                            eff_limit = (
                                                min(queue_timeout_s, deep_queue_fast_fail_s)
                                                if (queue_position is not None and queue_position >= TRAE_DEEP_QUEUE_POSITION)
                                                else queue_timeout_s
                                            )
                                            if waited_q >= eff_limit:
                                                pos_txt = (
                                                    f"当前排在第 {queue_position} 位，"
                                                    if queue_position is not None
                                                    else ""
                                                )
                                                last_err = {
                                                    "type": "error",
                                                    "status_code": 429,
                                                    "error_code": "TRAE_QUEUE_TIMEOUT",
                                                    "no_retry": True,
                                                    "error": (
                                                        f"{self.site.display_name} 服务端排队拥堵（{pos_txt}已等待 {int(round(waited_q))} 秒仍未出队；"
                                                        "Free/限免模型在该接口高峰期队列较长），已停止等待。"
                                                        "请稍后再试、切换其他模型或改用 Trae 官方客户端。"
                                                    ),
                                                }
                                                stream_failed = True
                                                break
                                        elif first_answer_timeout_s > 0 and (now_mono - stream_opened_at) >= first_answer_timeout_s:
                                            waited_all = int(round(now_mono - stream_opened_at))
                                            last_err = {
                                                "type": "error",
                                                "status_code": 504,
                                                "error_code": "TRAE_FIRST_EVENT_TIMEOUT",
                                                "no_retry": True,
                                                "error": (
                                                    f"{self.site.display_name} 等待首字输出超时（已等待 {waited_all} 秒仅收到心跳事件），"
                                                    "请稍后重试或切换其他模型。"
                                                ),
                                            }
                                            stream_failed = True
                                            break
                                    continue

                                delta_obj = d.get("delta") if isinstance(d.get("delta"), dict) else {}
                                for r_cand in (
                                    d.get("reasoning_content"),
                                    d.get("reasoning"),
                                    delta_obj.get("reasoning_content"),
                                    delta_obj.get("reasoning"),
                                ):
                                    if isinstance(r_cand, str) and r_cand:
                                        deduped = thought_dedup.add(r_cand)
                                        if deduped:
                                            emitted_any = True
                                            attempt_had_thinking = True
                                            yield {"type": "thinking", "content": deduped}
                                        break

                                txt = ""
                                for t_cand in (
                                    d.get("response"),
                                    d.get("content"),
                                    delta_obj.get("content"),
                                    d.get("delta") if isinstance(d.get("delta"), str) else None,
                                ):
                                    if isinstance(t_cand, str) and t_cand:
                                        txt = t_cand
                                        break
                                if txt and _PROGRESS_NOISE_RE.match(txt):
                                    txt = ""
                                if txt:
                                    out_txt, out_reason, out_calls = text_parser.push(txt)
                                    if out_reason:
                                        deduped = thought_dedup.add(out_reason)
                                        if deduped:
                                            emitted_any = True
                                            attempt_had_thinking = True
                                            yield {"type": "thinking", "content": deduped}
                                    if out_txt:
                                        emitted_any = True
                                        has_effective_output = True
                                        yield {"type": "delta", "content": out_txt}
                                    for c in out_calls:
                                        emitted_any = True
                                        has_effective_output = True
                                        yield {"type": "tool_call", **c}

                                if isinstance(d.get("tool_calls"), list):
                                    for tc in d["tool_calls"]:
                                        native_calls.push(tc)

                                u = _extract_trae_tokens(d.get("usage"))
                                if u:
                                    last_usage = u

                            if stream_failed:
                                if emitted_any and last_err is not None:
                                    yield last_err
                                    return
                                break

                            # 刷出文本缓冲与原生聚合工具调用
                            tail_txt, tail_reason, tail_calls = text_parser.push("", end=True)
                            if tail_reason:
                                deduped = thought_dedup.add(tail_reason)
                                if deduped:
                                    emitted_any = True
                                    attempt_had_thinking = True
                                    yield {"type": "thinking", "content": deduped}
                            if tail_txt:
                                emitted_any = True
                                has_effective_output = True
                                yield {"type": "delta", "content": tail_txt}
                            for c in tail_calls:
                                emitted_any = True
                                has_effective_output = True
                                yield {"type": "tool_call", **c}
                            for c in native_calls.finalize(raw_tools if isinstance(raw_tools, list) else []):
                                emitted_any = True
                                has_effective_output = True
                                yield {"type": "tool_call", **c}

                            if not emitted_any and not saw_done:
                                last_err = {"type": "error", "error": f"{self.site.display_name} 返回空响应，未收到有效事件。"}
                                break

                            _ACCOUNT_LAST_FN[who] = fn
                            _ACCOUNT_4011_RUN.pop(who, None)

                            # Trae CN 轮次结算：补齐真实 credit 消耗与 cache_read_token
                            if last_usage is not None and self.site.billing_host:
                                try:
                                    settled = await _settle_turn_billing(acc, access_token, self.site, session_id, last_usage)
                                    if settled:
                                        if settled.get("credits") is not None:
                                            last_usage["credit"] = settled["credits"]
                                            last_usage["credits"] = settled["credits"]
                                        if settled.get("cache_read") is not None:
                                            ptd = dict(last_usage.get("prompt_tokens_details") or {})
                                            if not ptd.get("cached_tokens"):
                                                ptd["cached_tokens"] = int(settled["cache_read"])
                                                last_usage["prompt_tokens_details"] = ptd
                                except Exception as bill_exc:
                                    logger.debug("[Trae] 商业结算查询跳过: %s", bill_exc)

                            if last_usage:
                                yield {"type": "usage", "usage": last_usage}
                            return

                except httpx.ReadTimeout as timeout_exc:
                    err_desc = format_transport_error(timeout_exc)
                    logger.warning("[%s] stream_chat 响应超时: %s", self.site.display_name, err_desc)
                    yield {
                        "type": "error",
                        "status_code": 504,
                        "error_code": "TRAE_READ_TIMEOUT",
                        "no_retry": True,
                        "transient": True,
                        "error": f"{self.site.display_name} 响应超时（上游长时间无输出）: {err_desc}",
                    }
                    return
                except Exception as exc:
                    err_desc = format_transport_error(exc)
                    if is_transient_transport_error(exc) and not has_effective_output and attempt < 3:
                        delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[min(attempt - 1, len(TRANSIENT_TRANSPORT_RETRY_DELAYS) - 1)]
                        logger.warning(
                            "[%s] stream_chat 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/2)",
                            self.site.display_name,
                            err_desc,
                            delay,
                            attempt,
                        )
                        if attempt_had_thinking:
                            yield {"type": "thinking", "content": "\n\n"}
                        await asyncio.sleep(delay + random.uniform(0.0, 0.15))
                        continue
                    if isinstance(exc, httpx.HTTPError) or is_transient_transport_error(exc):
                        logger.warning("[%s] stream_chat 网络传输异常: %s", self.site.display_name, err_desc, exc_info=True)
                        yield build_transport_error_chunk(f"{self.site.display_name} 网络传输异常", exc)
                        return
                    logger.warning("[%s] stream_chat 流式调用异常: %s", self.site.display_name, err_desc, exc_info=True)
                    yield {"type": "error", "error": f"{self.site.display_name} 流式调用异常: {err_desc}"}
                    return

            if not retry_next_fn:
                break

        yield last_err or {"type": "error", "error": f"{self.site.display_name} 调用失败，所有候选通道均未响应。"}


# ---------------------------------------------------------------------------
# 浏览器 Loopback 授权服务（http://127.0.0.1:<port>/authorize）
# ---------------------------------------------------------------------------

def _close_loopback(entry: Dict[str, Any]) -> None:
    sock = entry.get("sock")
    if sock is not None:
        try:
            sock.close()
        except OSError:
            pass
        entry["sock"] = None


def _render_callback_html(ok: bool, title: str, text: str) -> bytes:
    safe_title = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    safe_text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    color = "#10b981" if ok else "#ef4444"
    html = (
        f"<!doctype html><html><head><meta charset='utf-8'><title>{safe_title}</title>"
        "<style>body{margin:0;min-height:100vh;display:grid;place-items:center;"
        "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;"
        "background:#09090b;color:#f4f4f5;text-align:center}"
        ".card{background:#18181b;border:1px solid #27272a;border-radius:16px;padding:32px 28px;max-width:440px}"
        f".dot{{width:48px;height:48px;line-height:48px;border-radius:50%;background:{color};color:#fff;font-size:24px;margin:0 auto 14px}}"
        "h2{margin:0 0 8px;font-size:19px}p{margin:0;color:#a1a1aa;font-size:14px;line-height:1.5}</style></head>"
        f"<body><div class='card'><div class='dot'>{'✓' if ok else '!'}</div>"
        f"<h2>{safe_title}</h2><p>{safe_text}</p></div></body></html>"
    )
    return html.encode("utf-8")


async def _parse_trae_callback_and_save(
    provider_id: str,
    query: Dict[str, List[str]],
    device: Dict[str, str],
) -> Dict[str, Any]:
    site = TRAE_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 Trae 站点: {provider_id}")

    def _qget(key: str) -> str:
        vals = query.get(key)
        return str(vals[0]) if vals else ""

    if _qget("error"):
        raise RuntimeError(_qget("error_description") or _qget("error"))

    jwt_obj = _safe_json(_qget("userJwt"))
    info_obj = _safe_json(_qget("userInfo"))

    host_candidates = (_qget("host"), info_obj.get("Host"))
    resolved_host = ""
    for cand in host_candidates:
        h = _validate_trae_host(_named_host(cand))
        if h:
            resolved_host = h
            break

    auth_host = _validate_auth_host(
        _qget("authHost") or _qget("auth_host") or info_obj.get("AuthHost") or info_obj.get("authHost"),
        site,
    )
    token = str(jwt_obj.get("Token") or jwt_obj.get("token") or "").strip()
    refresh = str(jwt_obj.get("RefreshToken") or jwt_obj.get("refreshToken") or _qget("refreshToken") or "").strip()
    expires_at = _parse_timestamp_s(jwt_obj.get("TokenExpireAt") or jwt_obj.get("tokenExpireAt"))
    ref_exp = _future_timestamp_s(
        jwt_obj.get("RefreshExpireAt") or jwt_obj.get("refreshExpireAt") or _qget("refreshExpireAt")
    )
    client_id = str(jwt_obj.get("ClientID") or jwt_obj.get("clientId") or _qget("clientId") or site.client_id).strip()
    uid = str(info_obj.get("UserID") or info_obj.get("userId") or _qget("userId") or "").strip()
    name = str(info_obj.get("ScreenName") or info_obj.get("screenName") or "").strip()
    region = str(
        info_obj.get("region") or info_obj.get("aiRegion") or info_obj.get("Region") or info_obj.get("AIRegion") or ""
    ).strip()

    eff_auth_host = auth_host or site.auth_host
    if not token and refresh:
        ex = await _exchange_token_standard(refresh, client_id, site, auth_host=eff_auth_host)
        token = ex["access_token"]
        refresh = ex.get("refresh_token") or refresh
        expires_at = ex.get("expires_at") or expires_at
        ref_exp = ex.get("refresh_expires_at") or ref_exp
        uid = ex.get("uid") or uid
        name = ex.get("name") or name
        resolved_host = resolved_host or ex.get("api_host") or ""
        region = ex.get("region") or region

    if not token:
        raise RuntimeError(f"{site.web_domain} 回调未返回有效 Token")
    if not refresh:
        raise RuntimeError(f"{site.web_domain} 回调未返回有效 Refresh Token")
    if not expires_at:
        expires_at = _jwt_exp_s(token) or (time.time() + 86400)

    domain_label = f"{site.web_domain} · {region}" if region else site.web_domain
    acc_info: Dict[str, Any] = {
        "id": uid or f"trae_{secrets.token_hex(6)}",
        "uid": uid,
        "email": name or uid or site.display_name,
        "name": name or uid or site.display_name,
        "auth_type": "oauth",
        "domain": domain_label,
        "access_token": token,
        "refresh_token": refresh,
        "expires_at": expires_at,
        "refresh_expires_at": ref_exp,
        "refresh_lead": _lead_from_life(ref_exp - time.time()) if ref_exp else 0.0,
        "refresh_end_settled": False,
        "client_id": client_id,
        "device_id": device["device_id"],
        "machine_id": device["machine_id"],
        "device_public_key": device["device_public_key"],
        "device_private_key": device["device_private_key"],
        "api_host": resolved_host if _is_model_host(resolved_host, site) else "",
        "auth_host": auth_host,
        "region": region,
        "enabled": True,
    }

    # CN 立即尝试设备绑定续签，使 JWT 绑定当前设备
    if site.supports_device_exchange:
        try:
            bound = await _exchange_token_device_bound(acc_info, site, auth_host=eff_auth_host)
            acc_info["access_token"] = bound["access_token"]
            acc_info["refresh_token"] = bound["refresh_token"]
            acc_info["expires_at"] = bound["expires_at"]
            acc_info["refresh_expires_at"] = bound.get("refresh_expires_at") or acc_info["refresh_expires_at"]
            acc_info["refresh_lead"] = bound.get("refresh_lead") or acc_info["refresh_lead"]
        except Exception as exc:
            logger.debug("[Trae] 登录后设备绑定续签跳过（保留回调令牌）: %s", exc)

    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    saved = mgr.add_or_update_account(provider_id, acc_info)

    # 登录后尝试同步一次实时模型目录（失败不阻断成功态）
    try:
        adapter = mgr.get_adapter(provider_id)
        if adapter and hasattr(adapter, "fetch_recommended_models"):
            live_models = await adapter.fetch_recommended_models(saved["access_token"])
            if live_models:
                mgr.set_synced_models(provider_id, live_models)
    except Exception as sync_exc:
        logger.debug("[Trae] 登录后自动同步模型跳过: %s", sync_exc)

    return saved


async def _read_http_head(loop: asyncio.AbstractEventLoop, client: socket.socket) -> bytes:
    chunks: List[bytes] = []
    total = 0
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline and total < 65536:
        rem = max(0.1, deadline - time.monotonic())
        try:
            data = await asyncio.wait_for(loop.sock_recv(client, 8192), timeout=rem)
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


async def _serve_trae_loopback(login_id: str) -> None:
    entry = _PENDING_TRAE_LOGINS.get(login_id)
    if not entry:
        return
    loop = asyncio.get_running_loop()
    sock = entry["sock"]
    site = TRAE_SITES[entry["provider_id"]]
    deadline = time.monotonic() + TRAE_LOGIN_TIMEOUT
    cors_headers = (
        "Access-Control-Allow-Origin: *\r\n"
        "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
        "Access-Control-Allow-Headers: Content-Type\r\n"
    )

    try:
        while time.monotonic() < deadline and entry["status"] == "pending":
            try:
                client, _ = await asyncio.wait_for(loop.sock_accept(sock), timeout=1.0)
            except asyncio.TimeoutError:
                continue
            except OSError:
                return

            try:
                client.setblocking(False)
                peer_ip = client.getpeername()[0]
                if peer_ip not in ("127.0.0.1", "::1"):
                    continue
                raw = await _read_http_head(loop, client)
                head = raw.split(b"\r\n\r\n", 1)[0].decode("utf-8", "ignore")
                first_line = head.split("\r\n", 1)[0]
                parts = first_line.split()
                if len(parts) < 2:
                    continue
                method, target = parts[0].upper(), parts[1]

                if method == "OPTIONS":
                    resp = f"HTTP/1.1 204 No Content\r\n{cors_headers}Connection: close\r\n\r\n".encode("ascii")
                    await loop.sock_sendall(client, resp)
                    continue

                parsed = urlsplit(target)
                if method != "GET" or parsed.path != TRAE_LOOPBACK_CALLBACK_PATH:
                    resp = f"HTTP/1.1 404 Not Found\r\n{cors_headers}Connection: close\r\n\r\n".encode("ascii")
                    await loop.sock_sendall(client, resp)
                    continue

                qs = parse_qs(parsed.query, keep_blank_values=True)
                if not qs.get("userJwt") and not qs.get("refreshToken") and not qs.get("error"):
                    body = _render_callback_html(False, "未收到授权凭据", f"{site.web_domain} 未返回 Token，请在柳如烟重新发起授权。")
                    resp = (
                        f"HTTP/1.1 200 OK\r\n{cors_headers}"
                        "Content-Type: text/html; charset=utf-8\r\n"
                        f"Content-Length: {len(body)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                    ).encode("ascii") + body
                    await loop.sock_sendall(client, resp)
                    continue

                entry["status"] = "exchanging"
                try:
                    saved = await _parse_trae_callback_and_save(entry["provider_id"], qs, entry["device"])
                    entry["status"] = "success"
                    entry["account"] = {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")}
                    body = _render_callback_html(
                        True,
                        f"{site.display_name} 授权成功",
                        f"账号 {saved.get('name') or saved.get('email')} 已入池，可以关闭此标签页返回柳如烟。",
                    )
                except Exception as exc:
                    entry["status"] = "error"
                    entry["error"] = str(exc)
                    body = _render_callback_html(False, "授权失败", str(exc))

                resp = (
                    f"HTTP/1.1 200 OK\r\n{cors_headers}"
                    "Content-Type: text/html; charset=utf-8\r\n"
                    f"Content-Length: {len(body)}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                ).encode("ascii") + body
                await loop.sock_sendall(client, resp)
                _close_loopback(entry)
                return
            except (OSError, asyncio.TimeoutError):
                continue
            finally:
                try:
                    client.close()
                except OSError:
                    pass
    finally:
        if entry["status"] == "pending":
            entry["status"] = "timeout"
        _close_loopback(entry)


async def start_trae_login(provider_id: str) -> Dict[str, Any]:
    site = TRAE_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 Trae 站点: {provider_id}")

    now = time.time()
    for stale_id, stale in list(_PENDING_TRAE_LOGINS.items()):
        if stale.get("status") == "pending" or now - float(stale.get("created_at") or 0) > TRAE_LOGIN_RETENTION:
            if stale.get("status") == "pending":
                stale["status"] = "cancelled"
            _close_loopback(stale)
            if now - float(stale.get("created_at") or 0) > TRAE_LOGIN_RETENTION:
                _PENDING_TRAE_LOGINS.pop(stale_id, None)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        sock.listen(4)
        sock.setblocking(False)
        port = sock.getsockname()[1]
    except OSError as exc:
        sock.close()
        raise RuntimeError(f"无法绑定本机回调端口: {exc}") from exc

    redirect_uri = f"http://127.0.0.1:{port}{TRAE_LOOPBACK_CALLBACK_PATH}"
    adapter = TraeAdapter(site)
    auth_params = adapter.generate_auth_params(redirect_uri)
    login_id = secrets.token_urlsafe(24)

    _PENDING_TRAE_LOGINS[login_id] = {
        "provider_id": provider_id,
        "state": auth_params["state"],
        "device": auth_params["device"],
        "redirect_uri": redirect_uri,
        "status": "pending",
        "created_at": now,
        "sock": sock,
        "port": port,
    }
    asyncio.create_task(_serve_trae_loopback(login_id))
    return {
        "ok": True,
        "login_id": login_id,
        "auth_url": auth_params["auth_url"],
        "expires_in": int(TRAE_LOGIN_TIMEOUT),
    }


def poll_trae_login(login_id: str) -> Dict[str, Any]:
    entry = _PENDING_TRAE_LOGINS.get(login_id)
    if not entry:
        raise KeyError("登录会话已失效，请重新发起授权")
    if time.time() - float(entry.get("created_at") or 0) > TRAE_LOGIN_TIMEOUT and entry["status"] == "pending":
        entry["status"] = "timeout"
        _close_loopback(entry)
    return {
        "ok": True,
        "status": entry["status"],
        "error": entry.get("error"),
        "account": entry.get("account"),
    }


def cancel_trae_login(login_id: str) -> Dict[str, Any]:
    entry = _PENDING_TRAE_LOGINS.get(login_id)
    if entry:
        if entry["status"] == "pending":
            entry["status"] = "cancelled"
        _close_loopback(entry)
    return {"ok": True}


async def manual_complete_trae_callback(
    provider_id: str,
    callback_url: str,
    login_id: Optional[str] = None,
) -> Dict[str, Any]:
    site = TRAE_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 Trae 站点: {provider_id}")
    parsed = urlsplit(callback_url.strip())
    qs = parse_qs(parsed.query, keep_blank_values=True)
    if not qs.get("userJwt") and not qs.get("refreshToken"):
        raise ValueError("未在链接中解析到 userJwt 或 refreshToken，请粘贴完整的 http://127.0.0.1:.../authorize?... 回调地址")

    entry = _PENDING_TRAE_LOGINS.get(login_id) if login_id else None
    device = entry["device"] if (entry and entry.get("provider_id") == provider_id) else _new_device(site)
    saved = await _parse_trae_callback_and_save(provider_id, qs, device)
    if entry:
        entry["status"] = "success"
        entry["account"] = {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")}
        _close_loopback(entry)
    return {"ok": True, "account": {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")}}


# ---------------------------------------------------------------------------
# Trae CN 每日签到（手动触发，不做激进重试或设备号轮换）
# ---------------------------------------------------------------------------

async def _query_trae_checkin_status(
    client: httpx.AsyncClient,
    site: TraeSiteConfig,
    headers: Dict[str, str],
) -> Dict[str, Any]:
    url = f"{site.auth_host}/trae/api/v2/ug/checkin_credits/status"
    try:
        resp = await client.post(url, headers=headers, json={"req_source": 1})
    except Exception as exc:
        return {"ok": False, "status": "error", "error": f"连接异常: {exc}"}
    v = _safe_json(resp.text)
    code, msg = _extract_error_parts(v)
    if resp.status_code == 401 or _is_lapsed_code(code, site):
        return {"ok": False, "status": "auth_expired", "error": "登录态已失效，请重新「浏览器授权」。"}
    if resp.status_code != 200 or (code and code != "0"):
        return {"ok": False, "status": "error", "code": code, "error": msg or f"HTTP {resp.status_code}"}
    return {
        "ok": True,
        "enable": bool(v.get("enable", False)),
        "checked_in": bool(v.get("checked_in", False)),
        "credits": _to_float_or_none(v.get("credits")) or 0.0,
        "extra_credits": _to_float_or_none(v.get("extra_credits")) or 0.0,
    }


async def checkin_trae_account(provider_id: str, account_id: Optional[str] = None) -> Dict[str, Any]:
    site = TRAE_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 Trae 站点: {provider_id}")
    if not site.supports_checkin:
        return {"ok": False, "status": "unsupported", "message": "当前仅 Trae CN（国内版）支持每日签到活动。"}

    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    accs = list(mgr._accounts.get(provider_id, []))
    target: Optional[Dict[str, Any]] = None
    if account_id:
        target = next((a for a in accs if a.get("id") == account_id), None)
    else:
        target = next((a for a in accs if a.get("enabled", True)), None) or (accs[0] if accs else None)
    if not target:
        raise KeyError("未找到可签到的 Trae CN 账号")

    acc_id = str(target.get("id") or "")
    token = str(target.get("access_token") or "")
    exp = float(target.get("expires_at") or 0)
    ref_tok = str(target.get("refresh_token") or "")
    if (not token or (exp and time.time() >= exp - 120)) and ref_tok:
        adapter = mgr.get_adapter(provider_id)
        if adapter:
            try:
                async with mgr.get_refresh_lock(provider_id, acc_id):
                    tok_data = await adapter.refresh_access_token(ref_tok)
                    if tok_data.get("access_token"):
                        token = str(tok_data["access_token"])
                        target["access_token"] = token
                        target["expires_at"] = tok_data.get("expires_at") or (time.time() + float(tok_data.get("expires_in", 3600)))
                        if tok_data.get("refresh_token"):
                            target["refresh_token"] = str(tok_data["refresh_token"])
                        mgr._save()
            except Exception as exc:
                logger.warning("[Trae] 签到前刷新 Token 失败: %s", exc)

    if not token:
        return {"ok": False, "status": "auth_expired", "message": "账号凭证缺失，请重新「浏览器授权」。"}

    headers = _ug_headers(target, site, access_token=token)
    async with httpx.AsyncClient(timeout=15.0) as client:
        st = await _query_trae_checkin_status(client, site, headers)
        if not st.get("ok"):
            return {"ok": False, "status": st.get("status", "error"), "message": f"签到状态查询失败：{st.get('error')}"}
        if st.get("checked_in"):
            credit = st.get("credits") or 0.0
            credit_txt = f"（今日 +{credit:g} credits）" if credit > 0 else ""
            return {
                "ok": True,
                "already_checked_in": True,
                "status": "already_checked",
                "credit": credit,
                "message": f"今日已完成签到{credit_txt}",
            }
        if not st.get("enable"):
            return {"ok": False, "already_checked_in": False, "status": "inactive", "message": "当前 Trae CN 签到活动暂未开启"}

        claim_url = f"{site.auth_host}/trae/api/v2/ug/checkin_credits/claim"
        try:
            resp = await client.post(claim_url, headers=headers, json={"req_source": 1})
        except Exception as exc:
            return {"ok": False, "status": "error", "message": f"签到请求失败: {exc}"}

        v = _safe_json(resp.text)
        code, msg = _extract_error_parts(v)
        if resp.status_code == 401 or _is_lapsed_code(code, site):
            return {"ok": False, "status": "auth_expired", "message": "登录态已失效，请重新「浏览器授权」。"}
        if code == "9095":
            return {"ok": False, "status": "ineligible", "code": 9095, "message": f"本设备今日已签到（9095）：{msg or 'Trae 按设备每日限签 1 次'}"}
        if code == "9074":
            return {
                "ok": False,
                "status": "ineligible",
                "code": 9074,
                "message": f"Trae CN 拒绝了本次签到（9074：{msg or '当前参与用户太多'}），请直接在 Trae CN 官方客户端内完成签到。",
            }
        if resp.status_code != 200 or (code and code != "0"):
            return {"ok": False, "status": "failed", "code": code, "message": f"签到失败：{msg or f'HTTP {resp.status_code}'}"}

        # 签到返回 code=0 后回查 status 确认真实落账（与 Magpie 0.2.22 对齐）
        verify = await _query_trae_checkin_status(client, site, headers)
        if not verify.get("ok"):
            return {
                "ok": False,
                "status": "ineligible",
                "message": f"签到请求已提交，但回查状态失败（{verify.get('error')}），为避免重复提交今日不再重试。",
            }
        if not verify.get("checked_in"):
            return {
                "ok": False,
                "status": "ineligible",
                "message": "Trae CN 返回成功但回查显示未入账，建议在 Trae CN 官方客户端确认签到。",
            }

        credit = _to_float_or_none(v.get("credits")) or _to_float_or_none(v.get("extra_credits")) or verify.get("credits") or 0.0
        refreshed_quota = None
        try:
            refreshed_quota = await mgr.get_account_quota(provider_id, acc_id, force_refresh=True)
        except Exception as exc:
            logger.debug("[Trae] 签到后刷新配额缓存跳过: %s", exc)

        credit_text = f"获得 {credit:g} credits" if credit > 0 else "积分已到账"
        return {
            "ok": True,
            "already_checked_in": False,
            "status": "success",
            "credit": credit,
            "message": f"签到成功！{credit_text}",
            "quota": refreshed_quota,
        }


# ---------------------------------------------------------------------------
# 插件注册钩子（供 ComputeAccountsManager / models_provider / router 可选调用）
# ---------------------------------------------------------------------------

def register_trae_adapters(manager: Any) -> None:
    if not is_trae_enabled():
        return
    for pid, site in TRAE_SITES.items():
        manager._adapters[pid] = TraeAdapter(site)
        manager._accounts.setdefault(pid, [])
        manager._active_index.setdefault(pid, 0)


def get_trae_default_models(provider_id: str) -> List[Dict[str, Any]]:
    if not is_trae_enabled():
        return []
    if provider_id == "trae-cn":
        return list(TRAE_CN_FALLBACK_MODELS)
    if provider_id == "trae-global":
        return list(TRAE_GLOBAL_FALLBACK_MODELS)
    return []


def get_trae_overview_entries(manager: Any) -> List[Dict[str, Any]]:
    if not is_trae_enabled():
        return []
    out: List[Dict[str, Any]] = []
    for pid, site in TRAE_SITES.items():
        accs = manager._accounts.get(pid, [])
        models = manager.get_active_models(pid) or get_trae_default_models(pid)
        out.append(
            {
                "id": pid,
                "display_name": site.display_name,
                "sub_title": site.sub_title,
                "author": "ByteDance / Trae",
                "status": "configured" if accs else "unconfigured",
                "account_count": len(accs),
                "model_count": len(models),
                "icon": pid,
                "can_add": True,
            }
        )
    return out


def get_trae_pro_providers(manager: Any) -> List[Dict[str, Any]]:
    if not is_trae_enabled():
        return []
    providers: List[Dict[str, Any]] = []
    for pid, site in TRAE_SITES.items():
        accs = manager.list_accounts(pid)
        if not accs:
            continue
        enabled_models = manager.get_enabled_models(pid)
        active_models = manager.get_active_models(pid) or get_trae_default_models(pid)
        model_entries: List[Dict[str, Any]] = []
        for m in active_models:
            mid = m.get("id")
            if not mid or (enabled_models is not None and mid not in enabled_models):
                continue
            m_entry: Dict[str, Any] = {
                "id": mid,
                "name": m.get("name", mid),
                "tags": list(m.get("tags") or ["function_calling", "reasoning"]),
                "icon": "⚡",
                "added_by_user": False,
                "context_length": m.get("context_window", 128000),
                "context_length_source": "configured",
                "context_window": m.get("context_window", 128000),
                "vision": m.get("vision", False),
                "tools": m.get("tools", True),
                "provider": pid,
                "pricing": None,
            }
            for bkey in ("multiplier", "original_multiplier", "billing_status", "billing_status_note"):
                if m.get(bkey) is not None:
                    m_entry[bkey] = m[bkey]
            efforts = m.get("supported_efforts") or m.get("reasoning_efforts")
            if isinstance(efforts, list) and efforts:
                m_entry["reasoning_efforts"] = [str(e) for e in efforts if e]
            model_entries.append(m_entry)

        providers.append(
            {
                "id": pid,
                "name": site.display_name,
                "display_name": f"{site.display_name} (算力账号池)",
                "base_url": site.api_host,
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
                "description": f"{site.display_name} 算力账号池（实验性可插拔通道）",
                "icon": "⚡",
                "homepage": site.web_host,
                "api_key_url": "",
                "has_api_key": True,
                "models": model_entries,
            }
        )
    return providers


class _TraeManualCallbackBody(BaseModel):
    callback_url: str
    login_id: Optional[str] = None


def register_trae_routes(router: APIRouter) -> None:
    """把 Trae 专属端点挂到 compute_accounts router；禁用时不注册路由。"""
    if not is_trae_enabled():
        return

    @router.get("/trae-plugin/status")
    async def trae_plugin_status():
        return {
            "ok": True,
            "enabled": is_trae_enabled(),
            "sites": [
                {
                    "id": s.provider_id,
                    "display_name": s.display_name,
                    "web_host": s.web_host,
                    "supports_checkin": s.supports_checkin,
                }
                for s in TRAE_SITES.values()
            ],
        }

    @router.post("/trae-plugin/{provider_id}/login/start")
    async def trae_login_start(provider_id: str):
        try:
            return await start_trae_login(provider_id)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @router.get("/trae-plugin/login/poll/{login_id}")
    async def trae_login_poll(login_id: str):
        try:
            return poll_trae_login(login_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    @router.post("/trae-plugin/login/cancel/{login_id}")
    async def trae_login_cancel(login_id: str):
        return cancel_trae_login(login_id)

    @router.post("/trae-plugin/{provider_id}/login/manual")
    async def trae_login_manual(provider_id: str, body: _TraeManualCallbackBody):
        try:
            return await manual_complete_trae_callback(provider_id, body.callback_url, body.login_id)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @router.post("/trae-plugin/{provider_id}/checkin")
    async def trae_checkin(provider_id: str, account_id: Optional[str] = None):
        try:
            return await checkin_trae_account(provider_id, account_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))
