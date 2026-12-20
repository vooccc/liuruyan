"""Qoder (Qoder CN 国内版 + Qoder Global 国际版 + Qoder Teams 团队版) 可插拔算力账号插件。

设计原则（低耦合 / 零新增依赖 / 可随时拆除）：
1. 参考 @magpie-community/opencode-qoder-auth (v0.2.104, MIT) 与 CLIProxyAPI (MIT) 协议实现，单模块自包含：
   - PKCE 设备码浏览器授权（无需回调端口，直接轮询 openapi /api/v1/deviceToken/poll，支持 Qoder / Qoder CN / Qoder Teams）；
   - Personal Access Token（PAT, pt-...）直连兑换（/api/v1/jobToken/exchange），refresh 失效时自动用 PAT 重换；
   - Qoder CN / Teams 企业 VPC 实例（*.vpc.qoder.com.cn）与企业版专属域（自动探测 Qoder CN 2.0 / 通义灵码 Lingma 1.0 本机 IDE 缓存）；
   - COSY 请求信封（RSA-1024 PKCS1v15 + AES-128-CBC + MD5）与混淆 Base64 + 三段置换 Body 编解码；
   - 动态模型目录同步（/algo/api/v2/model/list，合并 app/chat 与国际企业版 byok_enterprise，含 0x 限免/折扣倍率、多档上下文与思考强度）；
   - /algo/api/v2/service/pro/sse/agent_chat_generation 流式推理、原生/文本（XML & JSON）工具调用解析、
     Prompt Cache 标记与任务复用、10605 排队轮询/租约释放、145/146 Credits 续用开关、单次 credits 账单回传；
   - 积分余额查询（套餐/资源包/团队共享/专属积分包 + 国际企业版 /api/v2/quota/usage）与手动每日签到（自动探测本机 Qoder runtime-info 设备身份）。
2. 设环境变量 ``LIURUYAN_DISABLE_QODER=1`` 可运行期零改动停用，或直接删除本文件与前端 ``QoderSection.tsx`` 彻底拆除。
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
import platform as _py_platform
import re
import secrets
import socket
import sys
import time
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, Iterable, List, Optional, Sequence, Set, Tuple
from urllib.parse import quote, urlencode, urlsplit
from zoneinfo import ZoneInfo

import httpx
from cryptography.hazmat.primitives import padding as sym_padding
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import padding as asym_padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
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

QODER_PROVIDER_IDS: Tuple[str, ...] = ("qoder-cn", "qoder", "qoder-team")
_QODER_PLUGIN_SETTINGS_KEY = "qoder"

CHAT_PATH = "/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1"
MODELS_PATH = "/algo/api/v2/model/list?Encode=1"
QUEUE_STATUS_PATH = "/algo/api/v2/service/ask/queue/status"
QUEUE_FINISH_PATH = "/algo/api/v2/service/ask/finish?Encode=1"
CAMPAIGNS_PATH = "/sash/api/v1/me/campaigns"
DEDICATED_VERSION_PATH = "/algo/api/v1/version"
DEDICATED_CLIENT_ID = "f5a7f67c-11a8-491e-8b8e-a07f2d0df4b7"

# 对齐 Qoder Desktop 0.6.8 内置 worker runtime-info.json 版本（Cosy-ClientType: 10）
COSY_VERSION = "1.1.107-hotfix.5"
LINGMA_VERSION = "2.5.18"

SIGN_IN_TIMEOUT_S = 15 * 60.0
SIGN_IN_RETENTION_S = 20 * 60.0
REFRESH_LEAD_S = 5 * 60.0
KEEP_SPENT_S = 60 * 60.0
RELOGIN_GAP_S = 5 * 60.0
CAMPAIGN_MACHINE_TTL_S = 60 * 60.0
DAY_S = 24 * 60 * 60.0
SMALL_BUDGET = 1024

# 排队等待参数（单账号时短时轮询等待，多账号池时由上层优先切号）
QUEUE_BUDGET_S = 90.0
QUEUE_SHORTEST_S = 0.5
QUEUE_LONGEST_S = 15.0
QUEUE_UNSAID_S = 10.0
QUEUE_MAX_RECOVERIES = 6
QUEUE_MAX_STATUS_FAILURES = 3
QUEUE_ASK_TIMEOUT_S = 15.0
QUEUE_FINISH_TIMEOUT_S = 3.0
QUEUE_FIRST_EVENT_TIMEOUT_S = 120.0
QUEUE_STUCK_S = 60.0

QODER_RSA_PUBLIC_KEY_PEM = (
    "-----BEGIN PUBLIC KEY-----\n"
    "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc\n"
    "4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l\n"
    "6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17\n"
    "XcW+ML9FoCI6AOvOzwIDAQAB\n"
    "-----END PUBLIC KEY-----"
)
_QODER_RSA_PUBKEY = serialization.load_pem_public_key(QODER_RSA_PUBLIC_KEY_PEM.encode("ascii"))

QODER_SYS_PROMPT = (
    "You are a Qoder agent. Use the instructions below and the tools available to you to assist the user."
)

# 避免 Qoder 服务端按其他 Agent 固定开场白触发 400 "Cannot find model" 或死排队 10605
_CLAUDE_CODE_LINE_RE = re.compile(
    r"You\s+are\s+Claude\s+Code,\s+Anthropic's\s+official\s+CLI\s+for\s+Claude"
    r"(?:,\s+running\s+within\s+the\s+Claude\s+Agent\s+SDK)?\."
)
_AGENT_SDK_LINE = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
_HARNESS_OPENER_RE = re.compile(
    r"(\bYou are (?:an?|the)\s[^\n.,]{0,60}?\b(?:agent|assistant))\s+"
    r"(powered by|running on|running in|built on|based on)\b",
    re.I,
)
_KIMI_CODE_OPENER_RE = re.compile(r"(^|\n)([ \t]*)You\s+are\s+Kimi(?:\s+Code)?\b", re.I)
_AGENT_NAMED_RE = re.compile(
    r"\bYou are ((?!Qoder\b|Lingma\b|QwenWork\b)[A-Z][\w.+-]*(?:[ \t][A-Z][\w.+-]*){0,2}),[ \t]*"
    r"(?=(?:an?|the|based|built|powered|running|made|created|developed|trained)\b)"
)

_HOST_SAFE_RE = re.compile(r"^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$")
_VPC_NAME_RE = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?$", re.I)
_IPV4_RE = re.compile(r"^\d{1,3}(\.\d{1,3}){3}$")
_PHONE_EMAIL_RE = re.compile(r"^phone_[0-9a-f-]+@phone\.local$", re.I)
_ENTERPRISE_RATE_RE = re.compile(r"【\s*(\d+(?:\.\d+)?)\s*[x×]\s*】|\[\s*(\d+(?:\.\d+)?)\s*[x×]\s*\]", re.I)

_QUEUED_CODE = "10605"
_QUOTA_CODES = frozenset({"110", "112", "113", "114", "115", "116", "117", "118", "119", "122"})
_PAID_CONFIRM_CODES = frozenset({"145", "146"})
_REQUEST_CODES = frozenset({"406", "416", "430", "80411", "80412", "100400", "100401", "100403"})
_SENSITIVE_CODE = "406"
_UPSTREAM_FAILED_RE = re.compile(r"\berror in upstream response\b", re.I)
_ALLOWANCE_USED_RE = re.compile(
    r"\b(?:daily allowance exhausted|billing daily count exceeded|user quota exhausted)\b",
    re.I,
)
_MAX_TOKENS_RANGE_RE = re.compile(r"\brange of max_tokens should be \[\s*(\d+)\s*,\s*(\d+)\s*\]", re.I)
_LINGMA_LAPSED_RE = re.compile(r'"code"\s*:\s*"?105"?|Login (?:expired|timeout)', re.I)
_LINGMA_NOT_HERE_RE = re.compile(r"model_not_found|Model not exist", re.I)
_UNCACHED_BLOCK_TYPES = frozenset({"thinking", "redacted_thinking", "tool_use", "tool_result"})

_APP_CHAT_DEFAULTS: Dict[str, Any] = {
    "stream": True,
    "chat_task": "FREE_INPUT",
    "is_reply": True,
    "is_retry": False,
    "source": 1,
    "version": "3",
    "aliyun_user_type": "",
}

_EFFORT_ORDER: Tuple[str, ...] = ("minimal", "low", "medium", "high", "xhigh", "max")
_EFFORT_RANK: Tuple[str, ...] = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
_EFF5: Tuple[str, ...] = ("low", "medium", "high", "xhigh", "max")

_OUTPUT_CAPS: Dict[str, int] = {"lmodel": 131072}
_LEARNED_OUTPUT_CAPS: Dict[str, int] = {}

# 混淆 Base64 字母表与反查表
_CODEC_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!"
_CODEC_INDEX: Dict[str, int] = {ch: idx for idx, ch in enumerate(_CODEC_ALPHABET)}


@dataclass(frozen=True)
class QoderSiteConfig:
    provider_id: str
    display_name: str
    sub_title: str
    web_domain: str
    web: str
    openapi: str
    api: str
    client_id: str
    redirect: str = ""
    device_chat: bool = False
    vpc_domain: str = ""
    org_label: bool = False
    enterprise_models: bool = False
    enterprise_quota_path: str = ""
    paid_continue: bool = True
    free_credits_who: str = ""
    free_credits_page: str = ""
    # 动态覆写字段（VPC / 专属域 / Lingma 1.0）
    vpc: str = ""
    dedicated: str = ""
    lingma: bool = False
    client_type: str = "10"
    cosy_version: str = ""
    business_product: str = "app"
    model_scene: str = ""
    session_type: str = "app"
    business_model_key: bool = True


QODER_SITES: Dict[str, QoderSiteConfig] = {
    "qoder-cn": QoderSiteConfig(
        provider_id="qoder-cn",
        display_name="Qoder CN (国内版)",
        sub_title="qoder.cn · 阿里云/手机号/PAT/企业 VPC & 专属域",
        web_domain="qoder.cn",
        web="https://qoder.cn",
        openapi="https://openapi.qoder.com.cn",
        api="https://gateway.qoder.com.cn",
        client_id="e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
        device_chat=True,
        vpc_domain="vpc.qoder.com.cn",
        paid_continue=True,
        free_credits_who="试用、付费个人套餐与会员卡账号",
        free_credits_page="https://docs.qoder.cn/events/100credits",
    ),
    "qoder": QoderSiteConfig(
        provider_id="qoder",
        display_name="Qoder (国际版)",
        sub_title="qoder.com · 个人版 & 企业版（Google/GitHub/邮箱/PAT）",
        web_domain="qoder.com",
        web="https://qoder.com",
        openapi="https://openapi.qoder.sh",
        api="https://api3.qoder.sh",
        client_id="732aef47-9cf2-46a2-95fe-4cebb5d0d1fa",
        enterprise_models=True,
        enterprise_quota_path="/api/v2/quota/usage",
        paid_continue=True,
        free_credits_who="Pro 试用与付费个人套餐",
        free_credits_page="https://docs.qoder.com/events/100credits",
    ),
    "qoder-team": QoderSiteConfig(
        provider_id="qoder-team",
        display_name="Qoder Teams (团队版)",
        sub_title="qoder.com.cn · 企业团队席位（手机号/邮箱/组织 SSO/PAT）",
        web_domain="qoder.com.cn",
        web="https://qoder.com.cn",
        openapi="https://openapi.qoder.com.cn",
        api="https://gateway.qoder.com.cn",
        client_id="e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb",
        device_chat=True,
        vpc_domain="vpc.qoder.com.cn",
        org_label=True,
        paid_continue=False,
        free_credits_who="团队版与付费席位",
        free_credits_page="https://docs.qoder.cn/events/100credits",
    ),
}


@dataclass(frozen=True)
class _RuntimeSpec:
    name: str
    environment: str
    override_env: str
    app_name: str
    linux_dir: str
    cli_env_prefix: str
    cli_dir: str
    required: bool


_QODER_RUNTIMES: Dict[str, _RuntimeSpec] = {
    "qoder": _RuntimeSpec(
        name="Qoder",
        environment="3",
        override_env="QODER_RUNTIME_INFO",
        app_name="Qoder",
        linux_dir="Qoder",
        cli_env_prefix="QODER_",
        cli_dir=".qoder",
        required=True,
    ),
    "qoder-cn": _RuntimeSpec(
        name="Qoder CN",
        environment="0",
        override_env="QODERCN_RUNTIME_INFO",
        app_name="Qoder CN",
        linux_dir="Qoder-CN",
        cli_env_prefix="QODERCN_",
        cli_dir=".qoder-cn",
        required=False,
    ),
    "qoder-team": _RuntimeSpec(
        name="Qoder CN",
        environment="0",
        override_env="QODERCN_RUNTIME_INFO",
        app_name="Qoder CN",
        linux_dir="Qoder-CN",
        cli_env_prefix="QODERCN_",
        cli_dir=".qoder-cn",
        required=False,
    ),
}


def _make_fallback_model(
    mid: str,
    name: str,
    *,
    context_window: int = 180_000,
    vision: bool = True,
    efforts: Sequence[str] = (),
) -> Dict[str, Any]:
    tags: List[str] = ["function_calling"]
    if vision:
        tags.append("vision")
    if efforts:
        tags.append("reasoning")
    return {
        "id": mid,
        "name": name,
        "context_window": context_window,
        "max_tokens": 32_000,
        "vision": vision,
        "tools": True,
        "reasoning": bool(efforts),
        "efforts": list(efforts),
        "tags": tags,
    }


QODER_GLOBAL_FALLBACK_MODELS: List[Dict[str, Any]] = [
    _make_fallback_model("ultimate", "Ultimate", context_window=1_000_000, efforts=_EFF5),
    _make_fallback_model("fast", "Fast", context_window=1_000_000),
    _make_fallback_model("performance", "Performance", context_window=1_000_000, efforts=_EFF5),
    _make_fallback_model("efficient", "Efficient", context_window=200_000),
    _make_fallback_model("smodel", "Sonus", context_window=180_000, efforts=_EFF5),
    _make_fallback_model("cmodel", "Cantus", context_window=180_000, efforts=_EFF5),
    _make_fallback_model("qmodel_38max", "Qwen3.8-Max", context_window=180_000, efforts=("low", "medium", "xhigh")),
    _make_fallback_model("qfmodel", "Qwen3.8-Flash", context_window=180_000, efforts=("low", "medium", "xhigh")),
    _make_fallback_model("qmodel_latest", "Qwen3.7-Max", context_window=1_000_000),
    _make_fallback_model("qmodel", "Qwen3.7-Plus", context_window=1_000_000),
    _make_fallback_model("kmodel_latest", "Kimi-K3", context_window=180_000, efforts=("low", "high", "max")),
    _make_fallback_model("kmodel", "Kimi-K2.8-Preview", context_window=180_000, efforts=("low", "high", "max")),
    _make_fallback_model("gmodel", "GLM-5.3", context_window=180_000, efforts=("low", "high", "max")),
    _make_fallback_model("gfmodel", "GLM-5.3-Flash", context_window=1_000_000, efforts=("high", "max")),
    _make_fallback_model("dmodel", "DeepSeek-V4-Pro", context_window=1_000_000, efforts=("high", "max")),
    _make_fallback_model("dfmodel", "DeepSeek-Flash", context_window=1_000_000, efforts=("low", "high", "max")),
    _make_fallback_model("mmodel", "MiniMax-M3", context_window=180_000),
]

QODER_CN_FALLBACK_MODELS: List[Dict[str, Any]] = [
    _make_fallback_model("ultimate", "Ultimate", context_window=1_000_000, efforts=_EFF5),
    _make_fallback_model("performance", "Performance", context_window=1_000_000, efforts=_EFF5),
    _make_fallback_model("efficient", "Efficient", context_window=200_000),
    _make_fallback_model("lite", "Lite", context_window=180_000, vision=False),
]

LINGMA_MODELS: Tuple[Tuple[str, str], ...] = (
    ("qmodel_latest", "Qwen3.7-Max"),
    ("dashscope_qmodel", "Qwen3.7-Plus"),
    ("q36fmodel", "Qwen3.6-Flash"),
)


# 运行态内存缓存（进程内）
_PENDING_QODER_LOGINS: Dict[str, Dict[str, Any]] = {}
_SPENT_REFRESH_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_RELOGIN_STAMPS: Dict[str, float] = {}
_STILL_FREE_TOKENS: Set[str] = set()
_MODEL_LISTINGS_CACHE: Dict[str, Dict[str, Any]] = {}
_SERVED_KEYS_BY_PROVIDER: Dict[str, Set[str]] = {
    "qoder": {m["id"] for m in QODER_GLOBAL_FALLBACK_MODELS},
    "qoder-cn": {m["id"] for m in QODER_CN_FALLBACK_MODELS},
    "qoder-team": {m["id"] for m in QODER_CN_FALLBACK_MODELS},
}
_CAMPAIGN_MACHINE_CACHE: Dict[Tuple[str, str], Tuple[float, Dict[str, str]]] = {}
_CAMPAIGN_MACHINE_INFLIGHT: Dict[Tuple[str, str], asyncio.Task[Dict[str, str]]] = {}
_QODER_TASKS: Dict[str, Dict[str, Any]] = {}
_QODER_TASK_MAX = 512
_QODER_TASK_IDLE_S = 2 * 60 * 60.0
_ADAPTER_REFRESH_LOCKS: Dict[str, asyncio.Lock] = {}


def is_qoder_enabled() -> bool:
    """检查 Qoder 可选插件是否启用（设置 LIURUYAN_DISABLE_QODER=1 可停用）。"""
    return os.environ.get("LIURUYAN_DISABLE_QODER", "").strip().lower() not in ("1", "true", "yes", "on")


def _get_adapter_lock(key: str) -> asyncio.Lock:
    lock = _ADAPTER_REFRESH_LOCKS.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _ADAPTER_REFRESH_LOCKS[key] = lock
    return lock


def _hex_id() -> str:
    return uuid.uuid4().hex


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _safe_json(text: str) -> Dict[str, Any]:
    if not text:
        return {}
    try:
        v = json.loads(text.lstrip("\ufeff"))
        return v if isinstance(v, dict) else {}
    except Exception:
        return {}


def _to_float_or_none(v: Any) -> Optional[float]:
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        f = float(v)
        return f if math.isfinite(f) else None
    if isinstance(v, str) and v.strip():
        try:
            f = float(v.strip())
            return f if math.isfinite(f) else None
        except ValueError:
            return None
    return None


def _gfmt(n: float) -> str:
    if not math.isfinite(n):
        return "0"
    if n == 0:
        return "0"
    if float(int(n)) == n and abs(n) < 1e6:
        return str(int(n))
    return f"{n:g}"


# ---------------------------------------------------------------------------
# COSY 信封签名 & Body 编解码
# ---------------------------------------------------------------------------

def machine_os(arch: Optional[str] = None, plat: Optional[str] = None) -> str:
    raw_arch = (arch or _py_platform.machine() or "x86_64").lower()
    arch_map = {
        "amd64": "x86_64",
        "x64": "x86_64",
        "x86_64": "x86_64",
        "arm64": "aarch64",
        "aarch64": "aarch64",
    }
    norm_arch = arch_map.get(raw_arch, raw_arch)
    norm_plat = plat or sys.platform
    return f"{norm_arch}_{norm_plat}"


def machine_hostname(name: Optional[str] = None) -> str:
    v = (socket.gethostname() if name is None else str(name)).strip()
    if not v:
        return ""

    def _hash(s: str) -> str:
        return hashlib.sha256(s.encode("utf-8")).hexdigest()[:8]

    def _cap(s: str) -> str:
        if len(s) <= 96:
            return s
        head = re.sub(r"[-\s]+$", "", s[: 96 - 8 - 1])
        return f"{head}-{_hash(s)}" if head else f"unknown-{_hash(s)}"

    if _HOST_SAFE_RE.match(v):
        return _cap(v)
    try:
        ascii_name = v.encode("idna").decode("ascii")
        if ascii_name and _HOST_SAFE_RE.match(ascii_name):
            return _cap(ascii_name)
    except Exception:
        pass
    safe = re.sub(r"[^\x21-\x7e]+", "-", v)
    safe = re.sub(r"-{2,}", "-", safe).strip("-")
    return _cap(f"{safe}-{_hash(v)}" if safe else f"unknown-{_hash(v)}")


def user_blob(cred: Dict[str, Any]) -> Tuple[str, str]:
    raw = json.dumps(
        {
            "uid": str(cred.get("uid") or ""),
            "aid": "",
            "name": str(cred.get("name") or ""),
            "email": str(cred.get("email") or ""),
            "security_oauth_token": str(cred.get("access_token") or cred.get("access") or ""),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    key = _hex_id()[:16].encode("ascii")
    padder = sym_padding.PKCS7(128).padder()
    padded = padder.update(raw) + padder.finalize()
    cipher = Cipher(algorithms.AES(key), modes.CBC(key))
    enc = cipher.encryptor()
    ct = enc.update(padded) + enc.finalize()
    info = base64.b64encode(ct).decode("ascii")
    wrapped = base64.b64encode(
        _QODER_RSA_PUBKEY.encrypt(key, asym_padding.PKCS1v15())
    ).decode("ascii")
    return info, wrapped


def cosy_headers(
    url: str,
    cred: Dict[str, Any],
    body: str,
    site: QoderSiteConfig,
    *,
    ts: Optional[int] = None,
) -> Dict[str, str]:
    machine_id = str(cred.get("machine_id") or "").strip()
    if not machine_id:
        raise PermissionError(f"{site.display_name}: 账号缺少 machine_id，请重新登录")
    cosy_ver = site.cosy_version or COSY_VERSION
    info, wrapped_key = user_blob(cred)
    payload_json = json.dumps(
        {
            "version": "v1",
            "requestId": str(uuid.uuid4()),
            "info": info,
            "cosyVersion": cosy_ver,
            "ideVersion": "",
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    payload = base64.b64encode(payload_json).decode("ascii")
    path = urlsplit(url).path
    if path.startswith("/algo"):
        path = path[5:]
    now_ts = int(time.time()) if ts is None else int(ts)
    sig_input = f"{payload}\n{wrapped_key}\n{now_ts}\n{body}\n{path}"
    sig = hashlib.md5(sig_input.encode("utf-8")).hexdigest()
    return {
        "Accept": "application/json",
        "Accept-Encoding": "identity",
        "Content-Type": "application/json",
        "Authorization": f"Bearer COSY.{payload}.{sig}",
        "Cosy-Business-Product": site.business_product or "app",
        "Cosy-Business-Type": "agent",
        "Cosy-ClientIp": machine_id,
        "Cosy-ClientType": site.client_type or "10",
        "Cosy-Data-Policy": "disagree",
        "Cosy-Date": str(now_ts),
        "Cosy-Key": wrapped_key,
        "Cosy-MachineId": machine_id,
        "Cosy-MachineToken": machine_id,
        "Cosy-MachineType": "5",
        "Cosy-MachineOS": machine_os(),
        "Cosy-Scene": site.model_scene or "app",
        "Cosy-User": str(cred.get("uid") or ""),
        "Cosy-Version": cosy_ver,
        "Login-Version": "v2",
    }


def chat_headers(
    url: str,
    cred: Dict[str, Any],
    body: str,
    site: QoderSiteConfig,
    model_key: str,
    model_source: str,
    identity: Optional[Dict[str, str]] = None,
) -> Dict[str, str]:
    h = cosy_headers(url, cred, body, site)
    h.pop("Cosy-ClientIp", None)
    h.pop("Cosy-MachineToken", None)
    h.pop("Cosy-MachineType", None)
    if identity:
        for k in ("Cosy-MachineCode", "Cosy-MachineToken", "Cosy-MachineType"):
            if identity.get(k):
                h[k] = identity[k]
    host = machine_hostname()
    if host:
        h["Cosy-MachineHostname"] = host
    h["Accept"] = "text/event-stream"
    h["Cache-Control"] = "no-cache"
    h["X-Model-Key"] = model_key
    h["X-Model-Source"] = model_source
    return h


def lingma_headers(url: str, cred: Dict[str, Any], body: str, site: QoderSiteConfig) -> Dict[str, str]:
    h = cosy_headers(url, cred, body, site)
    h.pop("Cosy-Scene", None)
    h.pop("Cosy-Business-Product", None)
    h.pop("Cosy-Business-Type", None)
    h["Accept"] = "text/event-stream"
    h["Cache-Control"] = "no-cache"
    h["x-request-id"] = str(uuid.uuid4())
    return h


def _segment_encode(data: bytes) -> str:
    if not data:
        return ""
    out_len = 4 * ((len(data) + 2) // 3)
    out = bytearray(out_len)
    at = 0
    acc = 0
    nb = 0
    for b in data:
        acc = ((acc << 8) | b) & 0xFFFFFF
        nb += 8
        while nb >= 6:
            nb -= 6
            out[at] = ord(_CODEC_ALPHABET[(acc >> nb) & 63])
            at += 1
    if nb > 0:
        out[at] = ord(_CODEC_ALPHABET[(acc << (6 - nb)) & 63])
        at += 1
    while at < out_len:
        out[at] = 36  # '$'
        at += 1
    return out.decode("ascii")


def _swap_thirds(s: str) -> str:
    t = len(s) // 3
    if not t:
        return s
    return s[len(s) - t :] + s[t : len(s) - t] + s[:t]


def encode_body(text: str) -> str:
    return _swap_thirds(_segment_encode(text.encode("utf-8")))


def decode_body(wire: str) -> str:
    s = _swap_thirds(wire)
    out = bytearray()
    n_len = len(s)
    for g in range(0, n_len - (n_len % 4), 4):
        vals = [_CODEC_INDEX[ch] for ch in s[g : g + 4] if ch != "$" and ch in _CODEC_INDEX]
        if not vals:
            continue
        x = 0
        for v in vals:
            x = (x << 6) | v
        byte_count = (6 * len(vals)) // 8
        shift_base = 6 * len(vals)
        for k in range(byte_count):
            shift = shift_base - 8 * (k + 1)
            out.append((x >> shift) & 0xFF)
    return out.decode("utf-8")


# ---------------------------------------------------------------------------
# VPC / 企业版专属域 / 通义灵码 Lingma 1.0 站点与缓存解析
# ---------------------------------------------------------------------------

def vpc_instance(raw_input: str, domain: str) -> Optional[str]:
    e = str(raw_input or "").strip().lower()
    if not e or not domain:
        return None
    if re.match(r"^[a-z][a-z\d+.-]*://", e):
        parts = urlsplit(e)
        if (
            parts.scheme != "https"
            or parts.username
            or parts.password
            or parts.port
            or parts.query
            or parts.fragment
            or parts.path not in ("", "/")
        ):
            return None
        e_trim = e[:-1] if e.endswith("/") else e
        host = (parts.hostname or "").lower()
        if host != e_trim[len("https://") :]:
            return None
        e = host
    if _IPV4_RE.match(e):
        return None
    name = e
    suffix = "." + domain.lower()
    if e.endswith(suffix):
        name = e[: len(e) - len(suffix)]
        if name.endswith("-openapi") or name.endswith("-gateway"):
            name = name[:-8]
    elif "." in e:
        return None
    return name if _VPC_NAME_RE.match(name) else None


def vpc_site(site: QoderSiteConfig, instance: str) -> Optional[QoderSiteConfig]:
    name = vpc_instance(instance, site.vpc_domain)
    if not name:
        return None
    d = site.vpc_domain
    return replace(
        site,
        web=f"https://{name}.{d}",
        openapi=f"https://{name}-openapi.{d}",
        api=f"https://{name}-gateway.{d}",
        vpc=name,
    )


def dedicated_origin(raw_input: str) -> Optional[str]:
    e = str(raw_input or "").strip()
    if not e:
        return None
    if not re.match(r"^[a-z][a-z\d+.-]*://", e, re.I):
        e = f"https://{e}"
    try:
        parts = urlsplit(e)
    except Exception:
        return None
    if parts.scheme.lower() != "https" or parts.username or parts.password or not parts.hostname:
        return None
    host = parts.hostname
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port_part = f":{parts.port}" if parts.port else ""
    return f"https://{host}{port_part}"


def dedicated_host(origin: str, suffix: str) -> str:
    parts = urlsplit(origin)
    h = parts.hostname or ""
    if not h or ":" in h or _IPV4_RE.match(h):
        return origin
    idx = h.find(".")
    if idx <= 0 or idx == len(h) - 1:
        return origin
    host = f"{h[:idx]}{suffix}.{h[idx + 1 :]}"
    port_part = f":{parts.port}" if parts.port else ""
    return f"{parts.scheme}://{host}{port_part}"


def dedicated_site(site: QoderSiteConfig, domain: str, api_override: str = "") -> Optional[QoderSiteConfig]:
    origin = dedicated_origin(domain)
    if not origin:
        return None
    host = urlsplit(origin).netloc
    api_val = dedicated_origin(api_override) if api_override else None
    return replace(
        site,
        web=origin,
        openapi=dedicated_host(origin, "-openapi"),
        api=api_val or dedicated_host(origin, "-gateway"),
        client_id=DEDICATED_CLIENT_ID,
        redirect="",
        vpc=host,
        dedicated=host,
    )


def lingma_site(site: QoderSiteConfig, domain: str) -> Optional[QoderSiteConfig]:
    origin = dedicated_origin(domain)
    if not origin:
        return None
    host = urlsplit(origin).netloc
    return replace(
        site,
        web=origin,
        openapi=origin,
        api=origin,
        vpc=host,
        dedicated=host,
        lingma=True,
        client_type="0",
        cosy_version=LINGMA_VERSION,
        model_scene="assistant",
        session_type="assistant",
    )


def resolve_site_for_account(base_site: QoderSiteConfig, acc: Optional[Dict[str, Any]]) -> QoderSiteConfig:
    if not acc:
        return base_site
    dedicated = str(acc.get("dedicated") or "").strip()
    if dedicated and acc.get("lingma"):
        s = lingma_site(base_site, dedicated)
        if not s:
            raise PermissionError(f"{base_site.display_name}: 账号记录的专属域 '{dedicated}' 无效，请重新登录")
        return s
    if dedicated:
        s = dedicated_site(base_site, dedicated, str(acc.get("dedicated_api") or ""))
        if not s:
            raise PermissionError(f"{base_site.display_name}: 账号记录的专属域 '{dedicated}' 无效，请重新登录")
        return s
    vpc = str(acc.get("vpc") or "").strip()
    if vpc:
        s = vpc_site(base_site, vpc)
        if not s:
            raise PermissionError(f"{base_site.display_name}: 账号记录的 VPC 实例 '{vpc}' 无效，请重新登录")
        return s
    return base_site


def lingma_roots(
    env: Optional[Dict[str, str]] = None,
    plat: Optional[str] = None,
    home: Optional[str] = None,
) -> List[Path]:
    e = os.environ if env is None else env
    p = sys.platform if plat is None else plat
    h = home or e.get("HOME") or e.get("USERPROFILE") or str(Path.home())
    roots: List[Path] = []

    def _add(val: Optional[str | Path]) -> None:
        if not val:
            return
        cand = Path(val)
        if cand not in roots:
            roots.append(cand)

    custom = str(e.get("QODERCN_COSY_HOME") or "").strip()
    if custom:
        _add(custom)
    if p == "darwin":
        _add(Path(h) / "Library" / "Application Support" / "QoderCN" / "SharedClientCache")
    elif p == "win32":
        appdata = e.get("APPDATA") or str(Path(h) / "AppData" / "Roaming")
        _add(Path(appdata) / "QoderCN" / "SharedClientCache")
    else:
        xdg = e.get("XDG_CONFIG_HOME") or str(Path(h) / ".config")
        _add(Path(xdg) / "QoderCN" / "SharedClientCache")
    _add(Path(h) / ".config" / "QoderCN" / "SharedClientCache")
    _add(Path(h) / ".config" / "Qoder CN" / "SharedClientCache")
    _add(Path(h) / ".lingma")
    return roots


def _lingma_decode_sync(root: Path) -> Dict[str, Any]:
    def _read(path: Path) -> str:
        try:
            return path.read_text(encoding="utf-8").strip()
        except Exception:
            return ""

    machine_id = _read(root / "cache" / "id") or _read(root / "id")
    blob = _read(root / "cache" / "user")
    if not machine_id or not blob:
        return {"root": str(root), "reason": "no cache/id and cache/user"}
    key = machine_id[:16].encode("utf-8")
    if len(key) != 16:
        return {"root": str(root), "reason": "machine id too short"}
    try:
        raw_ct = base64.b64decode(blob)
        cipher = Cipher(algorithms.AES(key), modes.CBC(key))
        dec = cipher.decryptor()
        padded = dec.update(raw_ct) + dec.finalize()
        unpadder = sym_padding.PKCS7(128).unpadder()
        plain = unpadder.update(padded) + unpadder.finalize()
        data = json.loads(plain.decode("utf-8"))
    except Exception:
        return {"root": str(root), "reason": "cache/user decrypt failed"}
    if not isinstance(data, dict):
        return {"root": str(root), "reason": "invalid cache/user json"}
    access = str(data.get("security_oauth_token") or "").strip()
    uid = str(data.get("uid") or "").strip()
    if not access or not uid:
        return {"root": str(root), "reason": "no signed-in account in cache/user"}
    end_ms = _to_float_or_none(data.get("expire_time")) or 0.0
    expires_s = (end_ms / 1000.0) if end_ms > 1e12 else end_ms
    return {
        "root": str(root),
        "machine_id": machine_id,
        "uid": uid,
        "access_token": access,
        "email": str(data.get("email") or ""),
        "name": str(data.get("name") or ""),
        "org_id": str(data.get("organization_id") or ""),
        "expires_at": expires_s if expires_s > 0 else 0.0,
    }


def _lingma_read_sync(roots: Sequence[Path]) -> Tuple[Optional[Dict[str, Any]], List[str]]:
    seen: List[str] = []
    for r in roots:
        got = _lingma_decode_sync(r)
        if got.get("access_token"):
            return got, seen
        seen.append(f"{r}: {got.get('reason')}")
    return None, seen


async def read_lingma_cache(site: QoderSiteConfig, roots: Optional[Sequence[Path]] = None) -> Dict[str, Any]:
    target_roots = list(roots) if roots is not None else lingma_roots()
    got, seen = await asyncio.to_thread(_lingma_read_sync, target_roots)
    if got:
        return got
    raise PermissionError(
        f"{site.display_name}: 未在本机发现 Qoder CN IDE 专属域登录态。"
        "请先在 Qoder CN IDE（设置 → 企业版专属域登录）登录一次后再导入。"
        f"（已检查: {'; '.join(seen[:3])}）"
    )


# ---------------------------------------------------------------------------
# 身份名、手机号脱敏、组织信息、时间解析
# ---------------------------------------------------------------------------

def _when_said_s(v: Any) -> float:
    if v is None or isinstance(v, bool):
        return 0.0
    if isinstance(v, (int, float)):
        n = float(v)
        if not math.isfinite(n) or n <= 0:
            return 0.0
        return (n / 1000.0) if n > 1e12 else n
    s = str(v).strip()
    if not s:
        return 0.0
    if s.isdigit():
        n = float(s)
        if n <= 0:
            return 0.0
        return (n / 1000.0) if n > 1e12 else n
    try:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return 0.0


def _job_expires_at_s(jt: Optional[Dict[str, Any]]) -> float:
    now = time.time()
    if isinstance(jt, dict):
        for k in ("expire_time", "expires_at"):
            at_s = _when_said_s(jt.get(k))
            if at_s > now:
                return at_s
        exp_in = _to_float_or_none(jt.get("expires_in"))
        if exp_in and exp_in > 0:
            # Qoder jobToken expires_in 单位为毫秒
            return now + (exp_in / 1000.0 if exp_in > 86_400 else exp_in)
    return now + DAY_S


def _device_expires_at_s(dt: Optional[Dict[str, Any]]) -> float:
    now = time.time()
    if isinstance(dt, dict):
        at_s = _when_said_s(dt.get("expires_at"))
        if at_s > now:
            return at_s
        exp_in = _to_float_or_none(dt.get("expires_in"))
        if exp_in and exp_in > 0:
            # Qoder deviceToken expires_in 单位为秒
            return now + (exp_in / 1000.0 if exp_in > 1e9 else exp_in)
    return now + DAY_S


def mask_phone(raw: Any) -> str:
    digits = re.sub(r"\D", "", str(raw or ""))
    if digits.startswith("0086") and len(digits) - 4 >= 7:
        digits = digits[4:]
    elif digits.startswith("86") and len(digits) - 2 >= 7:
        digits = digits[2:]
    if len(digits) < 11:
        return ""
    return f"{digits[:3]}****{digits[-4:]}"


def real_email_of(email: Any) -> str:
    e = str(email or "").strip()
    if not e or _PHONE_EMAIL_RE.match(e):
        return ""
    return e


def phone_label_of(user: Optional[Dict[str, Any]], email: Any = "", name: Any = "") -> str:
    if isinstance(user, dict):
        for k in ("security_mobile", "phoneNumber", "phone", "mobile"):
            masked = mask_phone(user.get(k))
            if masked:
                return masked
    if _PHONE_EMAIL_RE.match(str(email or "")):
        tail = str(name or "").strip()
        if re.match(r"^\d{4}$", tail):
            return f"****{tail}"
    return ""


def org_of(user: Optional[Dict[str, Any]]) -> Dict[str, str]:
    u = user if isinstance(user, dict) else {}
    org = u.get("organization") if isinstance(u.get("organization"), dict) else {}
    org_id = ""
    for cand in (
        u.get("organization_id"),
        u.get("organizationId"),
        u.get("orgId"),
        org.get("id"),
        org.get("org_id"),
        org.get("orgId"),
    ):
        s = str(cand or "").strip()
        if s:
            org_id = s
            break
    org_name = ""
    for cand in (
        u.get("organization_name"),
        u.get("organizationName"),
        org.get("name"),
        org.get("org_name"),
        org.get("orgName"),
    ):
        s = str(cand or "").strip()
        if s:
            org_name = s
            break
    out: Dict[str, str] = {}
    if org_id:
        out["org_id"] = org_id
    if org_name:
        out["org_name"] = org_name
    return out


def team_of(site: QoderSiteConfig, user: Optional[Dict[str, Any]]) -> Dict[str, str]:
    if site.enterprise_models:
        return org_of(user)
    if not site.org_label:
        return {}
    org = org_of(user)
    if org.get("org_id") or org.get("org_name"):
        return {**org, "org_label": org.get("org_name") or org.get("org_id") or ""}
    return {}


def card_name_of(site: QoderSiteConfig, user: Optional[Dict[str, Any]], email: str, name: str) -> str:
    shown = real_email_of(email) or phone_label_of(user, email, name)
    if not shown:
        return ""
    vpc_sfx = f" ({site.vpc})" if site.vpc else ""
    org_lbl = team_of(site, user).get("org_label") or ""
    return f"{shown}{vpc_sfx}{f' · {org_lbl}' if org_lbl else ''}"


# ---------------------------------------------------------------------------
# OpenAPI 公共 HTTP 辅助
# ---------------------------------------------------------------------------

async def _openapi_call(
    site: QoderSiteConfig,
    path: str,
    *,
    method: str = "GET",
    token: str = "",
    body: Optional[Dict[str, Any]] = None,
    query: Optional[Dict[str, str]] = None,
    timeout: float = 20.0,
) -> Tuple[int, Optional[Dict[str, Any]], str]:
    url = site.openapi.rstrip("/") + path
    if query:
        url = f"{url}{'&' if '?' in url else '?'}{urlencode(query)}"
    headers: Dict[str, str] = {"Accept": "application/json", "User-Agent": "Qoder"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = f"Bearer {token}"
    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.request(method, url, headers=headers, json=body)
    text = resp.text
    parsed: Optional[Dict[str, Any]] = None
    try:
        j = json.loads(text)
        if isinstance(j, dict):
            parsed = j
    except Exception:
        parsed = None
    return resp.status_code, parsed, text


async def _dedicated_probe(origin: str) -> Optional[int]:
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                origin.rstrip("/") + DEDICATED_VERSION_PATH,
                headers={"User-Agent": "Qoder"},
            )
            return resp.status_code
    except Exception:
        return None


# ---------------------------------------------------------------------------
# 模型目录解析与定价倍率
# ---------------------------------------------------------------------------

def free_of(raw: Dict[str, Any]) -> bool:
    price = raw.get("price_factor") if "price_factor" in raw else raw.get("priceFactor")
    price_f = _to_float_or_none(price)
    if price_f is not None:
        if price_f != 0:
            return False
        p = raw.get("promotion") if isinstance(raw.get("promotion"), dict) else raw.get("prommotion")
        if isinstance(p, dict):
            before = _to_float_or_none(
                p.get("before_promotion_price_factor")
                if "before_promotion_price_factor" in p
                else p.get("beforePromotionPriceFactor")
            )
            if p.get("active") is True and before is not None and before > 0:
                return False
        return True
    return (raw.get("is_free") if "is_free" in raw else raw.get("isFree")) is True


def enterprise_rate(description: Any) -> Optional[float]:
    if not isinstance(description, str) or not description:
        return None
    rate: Optional[float] = None
    for m in _ENTERPRISE_RATE_RE.finditer(description):
        n = _to_float_or_none(m.group(1) or m.group(2))
        if n is None:
            continue
        if rate is not None and n != rate:
            return None
        rate = n
    return rate


def rate_of(raw: Dict[str, Any], enterprise: bool = False) -> Tuple[Optional[float], Optional[float]]:
    p = raw.get("promotion") if isinstance(raw.get("promotion"), dict) else raw.get("prommotion")
    p_dict = p if isinstance(p, dict) else {}
    before = _to_float_or_none(
        p_dict.get("before_promotion_price_factor")
        if "before_promotion_price_factor" in p_dict
        else p_dict.get("beforePromotionPriceFactor")
    )
    discount = _to_float_or_none(p_dict.get("discount_factor")) or _to_float_or_none(p_dict.get("discountFactor")) or 0.0
    discounted = p_dict.get("active") is True and before is not None and before > 0

    raw_price = raw.get("price_factor") if "price_factor" in raw else raw.get("priceFactor")
    price = _to_float_or_none(raw_price)
    if enterprise and price is None:
        if discounted and 0 < discount < 1 and before is not None:
            price = round(before * discount, 4)
        else:
            price = enterprise_rate(raw.get("description"))
    if price is None:
        return None, None
    rate = max(0.0, price)
    orig = max(
        _to_float_or_none(raw.get("original_price_factor")) or 0.0,
        _to_float_or_none(raw.get("originalPriceFactor")) or 0.0,
    )
    if discounted and before is not None:
        orig = before
        if rate == 0 and discount > 0:
            rate = round(before * discount, 4)
    rate_was = orig if orig > rate else None
    return rate, rate_was


def windows_of(raw: Dict[str, Any]) -> Tuple[List[int], int]:
    windows: List[int] = []
    default_win = 0
    cc = raw.get("context_config") if isinstance(raw.get("context_config"), dict) else raw.get("contextConfig")
    if isinstance(cc, dict):
        for e in cc.values():
            if not isinstance(e, dict):
                continue
            tc = e.get("token_count")
            if isinstance(tc, int) and not isinstance(tc, bool) and tc > 0:
                if tc not in windows:
                    windows.append(tc)
                if e.get("is_default") in (True, 1, "1"):
                    default_win = tc
    if not windows:
        arr = raw.get("available_context_windows")
        if not isinstance(arr, list):
            arr = raw.get("availableContextWindows")
        if isinstance(arr, list):
            for v in arr:
                if isinstance(v, int) and not isinstance(v, bool) and v > 0 and v not in windows:
                    windows.append(v)
        dv = raw.get("default_context_window")
        if dv is None:
            dv = raw.get("defaultContextWindow")
        if isinstance(dv, int) and not isinstance(dv, bool) and dv in windows:
            default_win = dv
    windows.sort()
    return windows, default_win


def parse_model_info(raw: Dict[str, Any], site: QoderSiteConfig) -> Dict[str, Any]:
    windows, default_win = windows_of(raw)
    enterprise = bool(site.enterprise_models and raw.get("source") == "organization")
    key = str(raw.get("key") or "").strip()
    display_name = str(raw.get("display_name") or key).strip() or key
    max_in = raw.get("max_input_tokens")
    max_in_int = max_in if isinstance(max_in, int) and not isinstance(max_in, bool) and max_in > 0 else 0
    context_window = windows[-1] if windows else (max_in_int or 180_000)

    thinks = bool(raw.get("is_reasoning"))
    always_thinks = False
    efforts: List[str] = [str(x) for x in raw.get("reasoning_efforts", [])] if isinstance(raw.get("reasoning_efforts"), list) else []
    default_effort = ""

    tc = raw.get("thinking_config")
    if isinstance(tc, dict):
        enabled_cfg = tc.get("enabled")
        thinks = enabled_cfg is not None
        always_thinks = thinks and (tc.get("disabled") is None)
        efforts = []
        if thinks and isinstance(enabled_cfg, dict):
            eff_map = enabled_cfg.get("efforts")
            if isinstance(eff_map, dict):
                for ename, ecfg in eff_map.items():
                    efforts.append(str(ename))
                    if isinstance(ecfg, dict) and ecfg.get("is_default"):
                        default_effort = str(ename)
                efforts.sort(
                    key=lambda s: (_EFFORT_ORDER.index(s) if s in _EFFORT_ORDER else len(_EFFORT_ORDER), s)
                )

    is_free = (not enterprise) and free_of(raw)
    rate, rate_was = rate_of(raw, enterprise=enterprise)
    vision = bool(raw.get("is_vl"))
    tags: List[str] = ["function_calling"]
    if vision:
        tags.append("vision")
    if thinks or efforts:
        tags.append("reasoning")

    max_out = raw.get("max_output_tokens") or raw.get("maxOutputTokens")
    max_out_int = max_out if isinstance(max_out, int) and not isinstance(max_out, bool) and max_out > 0 else 32_000

    entry: Dict[str, Any] = {
        "id": key,
        "key": key,
        "name": display_name,
        "source": str(raw.get("source") or "system"),
        "context_window": context_window,
        "max_tokens": max_out_int,
        "windows": windows,
        "default_window": default_win,
        "vision": vision,
        "tools": True,
        "reasoning": bool(thinks or efforts),
        "thinks": thinks,
        "always_thinks": always_thinks,
        "efforts": efforts,
        "default_effort": default_effort,
        "free": is_free,
        "tags": tags,
        "raw_config": raw,
    }
    if rate is not None:
        entry["multiplier"] = rate
        if rate_was is not None:
            entry["original_multiplier"] = rate_was
        if rate == 0:
            entry["billing_status"] = "limited_free"
        elif rate_was is not None and rate_was > rate:
            entry["billing_status"] = "discount"
    elif is_free:
        entry["multiplier"] = 0.0
        entry["billing_status"] = "limited_free"
    if enterprise:
        entry["billing_status_note"] = "企业模型"
    return entry


def scene_models(listing: Dict[str, Any]) -> List[Dict[str, Any]]:
    app_list = listing.get("app") if isinstance(listing.get("app"), list) else []
    chat_list = listing.get("chat") if isinstance(listing.get("chat"), list) else []
    out: List[Dict[str, Any]] = [m for m in app_list if isinstance(m, dict)]
    after = -1
    for m in chat_list:
        if not isinstance(m, dict):
            continue
        mkey = m.get("key")
        found = next((i for i, x in enumerate(out) if x.get("key") == mkey), -1)
        if found >= 0:
            after = found
            continue
        after += 1
        out.insert(after, m)
    return out


def catalog_entries(listing: Dict[str, Any], site: QoderSiteConfig) -> List[Dict[str, Any]]:
    if site.model_scene:
        arr = listing.get(site.model_scene)
        return [m for m in arr if isinstance(m, dict)] if isinstance(arr, list) else []
    entries = scene_models(listing)
    if not site.enterprise_models:
        return entries
    if not any(isinstance(listing.get(k), list) for k in ("app", "chat", "byok_enterprise", "byok_teams")):
        raise RuntimeError(f"{site.display_name}: 模型目录响应缺少有效列表字段")
    byok = listing.get("byok_enterprise")
    if isinstance(byok, list):
        for m in byok:
            if isinstance(m, dict) and m.get("source") == "organization":
                entries.append(m)
    seen: Set[str] = set()
    deduped: List[Dict[str, Any]] = []
    for m in entries:
        key = m.get("key")
        if not isinstance(key, str) or key.strip() != key or not key or key in seen:
            continue
        seen.add(key)
        deduped.append(m)
    return deduped


def is_free_view(entries: Sequence[Dict[str, Any]]) -> bool:
    has_off_paid = False
    for m in entries:
        if not isinstance(m, dict):
            continue
        key = str(m.get("key") or "").strip()
        if key in ("", "auto", "default") or free_of(m):
            continue
        if m.get("enable"):
            return False
        has_off_paid = True
    return has_off_paid


def _listing_cache_key(provider_id: str, acc: Dict[str, Any], site: QoderSiteConfig) -> str:
    vpc = str(acc.get("vpc") or acc.get("dedicated") or "")
    uid = str(acc.get("uid") or acc.get("id") or "")
    if site.enterprise_models:
        mid = str(acc.get("machine_id") or "")
        org = str(acc.get("org_id") or acc.get("org_name") or "")
        return f"{provider_id}\0{vpc}\0{uid}\0{mid}\0{org}"
    return f"{provider_id}\0{vpc}\0{uid}"


async def _fetch_listing_raw(site: QoderSiteConfig, cred: Dict[str, Any]) -> Dict[str, Any]:
    url = site.api.rstrip("/") + MODELS_PATH
    headers = cosy_headers(url, cred, "", site)
    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.get(url, headers=headers)
    if resp.status_code in (401, 403):
        raise PermissionError(f"{site.display_name} 模型列表鉴权失败 (HTTP {resp.status_code}): {resp.text[:300]}")
    if resp.status_code != 200:
        raise RuntimeError(f"{site.display_name} 模型列表请求失败 (HTTP {resp.status_code}): {resp.text[:300]}")
    try:
        parsed = resp.json()
    except Exception as exc:
        raise RuntimeError(f"{site.display_name} 模型列表 JSON 解析失败: {exc}") from exc
    if not isinstance(parsed, dict):
        raise RuntimeError(f"{site.display_name} 模型列表返回格式异常")
    return parsed


def _lingma_model_catalog() -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for k, name in LINGMA_MODELS:
        raw = {
            "key": k,
            "display_name": name,
            "format": "dashscope",
            "source": "system",
            "max_input_tokens": 180_000,
            "is_vl": False,
            "is_reasoning": False,
        }
        out.append(parse_model_info(raw, QODER_SITES["qoder-cn"]))
    return out


# ---------------------------------------------------------------------------
# Prompt 净化、消息转换、工具 Schema 兼容与请求体构造
# ---------------------------------------------------------------------------

def sanitize_system_text(text: str) -> str:
    s = _KIMI_CODE_OPENER_RE.sub(r"\1\2You are a coding agent", text)
    s = _CLAUDE_CODE_LINE_RE.sub(_AGENT_SDK_LINE, s)
    s = _HARNESS_OPENER_RE.sub(r"\1, \2", s)
    s = _AGENT_NAMED_RE.sub(r"You are \1. You are ", s)
    return s


def _fit_effort(want: str, levels: Sequence[str]) -> str:
    if want == "ultra" and want not in levels:
        want = "max"
    if not levels or want in levels:
        return want
    if want not in _EFFORT_RANK:
        return want
    at = _EFFORT_RANK.index(want)
    best = want
    best_dist = len(_EFFORT_RANK)
    for lvl in levels:
        if lvl == "none" or lvl not in _EFFORT_RANK:
            continue
        i = _EFFORT_RANK.index(lvl)
        d = abs(i - at)
        if d < best_dist or (d == best_dist and i > at):
            best = lvl
            best_dist = d
    return best


def effort_for(asked: Optional[str], model_meta: Dict[str, Any], budget: int = 0) -> Tuple[bool, str]:
    want = str(asked or "").strip().lower()
    if want not in _EFFORT_RANK:
        want = ""
    if want == "" and 0 < budget <= SMALL_BUDGET:
        want = "none"
    thinks = bool(model_meta.get("thinks", model_meta.get("reasoning", False)))
    always_thinks = bool(model_meta.get("always_thinks", False))
    efforts = list(model_meta.get("efforts") or [])
    default_effort = str(model_meta.get("default_effort") or "")
    if not thinks or (want == "none" and not always_thinks):
        return False, ""
    if not efforts:
        return True, ""
    if want == "":
        return True, default_effort
    if want == "none":
        return True, efforts[0]
    return True, _fit_effort(want, efforts)


def _image_block(part: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    img = part.get("image_url")
    url = img if isinstance(img, str) else (img.get("url") if isinstance(img, dict) else "")
    if isinstance(url, str) and url:
        return {"type": "image_url", "image_url": {"url": url}}
    return None


def _blocks_of(content: Any) -> List[Dict[str, Any]]:
    if isinstance(content, str):
        return [{"type": "text", "text": content}] if content else []
    out: List[Dict[str, Any]] = []
    if isinstance(content, list):
        for p in content:
            if not isinstance(p, dict):
                continue
            ptype = p.get("type")
            if ptype == "text" and p.get("text") is not None:
                out.append({"type": "text", "text": str(p.get("text"))})
            elif ptype == "image_url":
                b = _image_block(p)
                if b:
                    out.append(b)
    return out


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "".join(b["text"] for b in _blocks_of(content) if b.get("type") == "text")


def _synthetic_call_id(msg_idx: int, call_idx: int, call: Dict[str, Any]) -> str:
    fn = call.get("function") if isinstance(call.get("function"), dict) else {}
    args = fn.get("arguments")
    said = args if isinstance(args, str) else json.dumps(args if args is not None else {}, ensure_ascii=False)
    seed = f"{msg_idx}\0{call_idx}\0{fn.get('name') or ''}\0{said}"
    return "call_" + hashlib.sha256(seed.encode("utf-8")).hexdigest()[:32]


def _reasoning_of(msg: Dict[str, Any]) -> str:
    text = ""
    for k in ("reasoning_content", "reasoning"):
        v = msg.get(k)
        if not text and isinstance(v, str):
            text = v
    if not text and isinstance(msg.get("reasoning_details"), list):
        parts = []
        for d in msg["reasoning_details"]:
            if isinstance(d, dict):
                if isinstance(d.get("text"), str):
                    parts.append(d["text"])
                elif isinstance(d.get("summary"), str):
                    parts.append(d["summary"])
        text = "".join(parts)
    return text if text.strip() else ""


def _is_kimi_model(model_meta: Dict[str, Any]) -> bool:
    key = str(model_meta.get("key") or model_meta.get("id") or "")
    raw_name = str((model_meta.get("raw_config") or {}).get("display_name") or "")
    disp = str(model_meta.get("name") or "")
    return bool(re.match(r"^kmodel", key, re.I) or re.search(r"kimi", f"{key} {raw_name} {disp}", re.I))


def qoder_messages(messages: Sequence[Dict[str, Any]], *, call_text: str = "") -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    names: Dict[str, str] = {}
    seen: List[Dict[str, Any]] = []

    def _flush_seen() -> None:
        nonlocal seen
        if seen:
            out.append({"role": "user", "content": seen})
            seen = []

    def _as_text(txt: str, ims: List[Dict[str, Any]]) -> None:
        said = txt.strip()
        if not said and not ims:
            return
        if seen:
            seen.append({"type": "text", "text": "\n\n"})
        if said:
            seen.append({"type": "text", "text": said})
        seen.extend(ims)

    turn: Optional[Dict[str, Any]] = None
    n_msgs = len(messages)
    for i, m in enumerate(messages):
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "")
        if role in ("system", "developer"):
            continue
        if role == "user":
            turn = None
        if role not in ("user", "tool"):
            _flush_seen()
        if role == "tool":
            txt = _text_of(m.get("content"))
            raw_c = m.get("content")
            ims: List[Dict[str, Any]] = []
            if isinstance(raw_c, list):
                for p in raw_c:
                    if isinstance(p, dict) and p.get("type") == "image_url":
                        b = _image_block(p)
                        if b:
                            ims.append(b)
            named = str(m.get("tool_call_id") or "").strip()
            pick = -1
            if turn is not None:
                open_ids: List[str] = turn["open"]
                kept_ids: Set[str] = turn["kept"]
                if named and named in open_ids:
                    pick = open_ids.index(named)
                else:
                    for idx_o, oid in enumerate(open_ids):
                        if oid not in kept_ids:
                            pick = idx_o
                            break
            if pick < 0 or turn is None:
                _as_text(txt, ims)
                continue
            answered = turn["open"].pop(pick)
            if ims:
                of_str = f"tool call {answered}"
                tname = names.get(answered) or str(m.get("name") or "")
                if tname:
                    of_str = f"{tname} ({of_str})"
                seen.append({"type": "text", "text": f"[From the result of {of_str}:]"})
                seen.extend(ims)
                note = (
                    "[The tool returned an image; it follows in the next message.]"
                    if len(ims) == 1
                    else f"[The tool returned {len(ims)} images; they follow in the next message.]"
                )
                txt = (txt + "\n\n" + note) if txt.strip() else (txt + note)
            out.append({"role": "tool", "tool_call_id": answered, "content": txt})
            continue

        if role == "assistant" and isinstance(m.get("tool_calls"), list) and m["tool_calls"]:
            calls: List[Dict[str, Any]] = []
            for k, c in enumerate(m["tool_calls"]):
                if not isinstance(c, dict):
                    continue
                fn = c.get("function") if isinstance(c.get("function"), dict) else {}
                cid = str(c.get("id") or "").strip() or _synthetic_call_id(i, k, c)
                fname = str(fn.get("name") or "")
                names[cid] = fname
                args = fn.get("arguments")
                args_str = args if isinstance(args, str) else json.dumps(args if args is not None else {}, ensure_ascii=False)
                calls.append({"id": cid, "type": "function", "function": {"name": fname, "arguments": args_str}})
            think = _reasoning_of(m)
            entry: Dict[str, Any] = {
                "role": "assistant",
                "content": _text_of(m.get("content")) or call_text,
                "tool_calls": calls,
            }
            if think:
                entry["reasoning_content"] = think
            out.append(entry)
            open_ids = [c["id"] for c in calls]
            kept_ids = set()
            j = i + 1
            while j < n_msgs and isinstance(messages[j], dict) and messages[j].get("role") == "tool":
                tid = str(messages[j].get("tool_call_id") or "").strip()
                if tid in open_ids:
                    kept_ids.add(tid)
                j += 1
            turn = {"open": open_ids, "kept": kept_ids}
            continue

        blocks = _blocks_of(m.get("content"))
        if role == "assistant":
            blocks = [b for b in blocks if b.get("type") == "text"]
        if not blocks:
            continue
        if role == "user" and seen:
            blocks = [*seen, *blocks]
            seen = []
        think = _reasoning_of(m) if role == "assistant" else ""
        msg_obj: Dict[str, Any] = {"role": role, "content": blocks}
        if think:
            msg_obj["reasoning_content"] = think
        out.append(msg_obj)
        turn = None

    _flush_seen()
    return out


def cache_marked(msgs: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    out = [
        ({**m, "contents": m["content"]} if m.get("role") == "user" and isinstance(m.get("content"), list) else dict(m))
        for m in msgs
    ]
    if not out:
        return out
    last = out[-1]
    if last.get("role") != "user" or not isinstance(last.get("content"), list):
        return out
    blocks = list(last["content"])
    at = -1
    for idx in range(len(blocks) - 1, -1, -1):
        b = blocks[idx]
        if isinstance(b, dict) and b.get("type") and b["type"] not in _UNCACHED_BLOCK_TYPES:
            at = idx
            break
    if at < 0:
        return out
    blocks[at] = {**blocks[at], "cache_control": {"type": "ephemeral"}}
    out[-1] = {**last, "content": blocks, "contents": blocks}
    return out


def typed_unions(schema: Any) -> Any:
    """为全对象分支但缺省 type 的 oneOf 补齐 type='object'（修复 Kimi 工具 schema 502）。"""
    if not isinstance(schema, dict):
        return schema
    root = copy.deepcopy(schema)

    def _target(ref: str) -> Optional[Dict[str, Any]]:
        if not ref.startswith("#/"):
            return None
        cur: Any = root
        for part in ref[2:].split("/"):
            key = part.replace("~1", "/").replace("~0", "~")
            if isinstance(cur, dict) and key in cur:
                cur = cur[key]
            else:
                return None
        return cur if isinstance(cur, dict) else None

    def _is_obj(node: Any, seen: Tuple[str, ...] = ()) -> bool:
        if not isinstance(node, dict):
            return False
        if "type" in node:
            return node.get("type") == "object"
        ref = node.get("$ref")
        if not isinstance(ref, str) or ref in seen or len(seen) > 16:
            return False
        return _is_obj(_target(ref), seen + (ref,))

    sub_one = (
        "items",
        "additionalItems",
        "unevaluatedItems",
        "contains",
        "not",
        "if",
        "then",
        "else",
        "propertyNames",
        "additionalProperties",
        "unevaluatedProperties",
    )
    sub_list = ("anyOf", "oneOf", "allOf", "prefixItems")
    sub_map = ("properties", "patternProperties", "$defs", "definitions", "dependentSchemas")

    def _walk(node: Any, depth: int = 0) -> None:
        if not isinstance(node, dict) or depth > 64:
            return
        if "type" not in node and isinstance(node.get("oneOf"), list) and node["oneOf"]:
            if all(_is_obj(b) for b in node["oneOf"]):
                node["type"] = "object"
        for k in sub_one:
            _walk(node.get(k), depth + 1)
        for k in sub_list:
            arr = node.get(k)
            if isinstance(arr, list):
                for item in arr:
                    _walk(item, depth + 1)
        for k in sub_map:
            mp = node.get(k)
            if isinstance(mp, dict):
                for v in mp.values():
                    _walk(v, depth + 1)

    _walk(root, 0)
    return root


def _output_cap(model_meta: Dict[str, Any]) -> int:
    key = str(model_meta.get("key") or model_meta.get("id") or "")
    raw = model_meta.get("raw_config") if isinstance(model_meta.get("raw_config"), dict) else {}
    for cand in (
        _LEARNED_OUTPUT_CAPS.get(key),
        raw.get("max_output_tokens"),
        raw.get("maxOutputTokens"),
        _OUTPUT_CAPS.get(key),
    ):
        if isinstance(cand, int) and not isinstance(cand, bool) and cand > 0:
            return cand
    return 0


def _window_for(
    messages: Sequence[Dict[str, Any]],
    tools: Sequence[Dict[str, Any]],
    model_meta: Dict[str, Any],
    reply_tokens: int,
    forced_window: Optional[int] = None,
) -> int:
    raw = model_meta.get("raw_config") if isinstance(model_meta.get("raw_config"), dict) else {}
    raw_max = raw.get("max_input_tokens") if isinstance(raw.get("max_input_tokens"), int) and raw.get("max_input_tokens") > 0 else 0
    ctx = int(model_meta.get("context_window") or raw_max or 0)
    windows = sorted({int(w) for w in (model_meta.get("windows") or []) if isinstance(w, int) and w > 0})
    if isinstance(forced_window, int) and not isinstance(forced_window, bool) and forced_window > 0:
        if not windows:
            return min(ctx, forced_window) if ctx > 0 else forced_window
        if forced_window in windows:
            return forced_window
        for w in windows:
            if w >= forced_window:
                return w
        return windows[-1]
    if not windows:
        return ctx
    base = int(model_meta.get("default_window") or raw_max or ctx)
    payload_bytes = len(json.dumps({"m": messages, "t": tools}, ensure_ascii=False).encode("utf-8"))
    need = math.ceil(payload_bytes / 3.0) + max(0, reply_tokens)
    if base > 0 and need <= base:
        return base
    for w in windows:
        if w >= need:
            return w
    return windows[-1]


def _build_model_config(model_meta: Dict[str, Any], thinking: bool, site: QoderSiteConfig) -> Dict[str, Any]:
    raw = model_meta.get("raw_config") if isinstance(model_meta.get("raw_config"), dict) else {}
    key = str(raw.get("key") or model_meta.get("key") or model_meta.get("id") or "").strip()
    if not key or key in ("auto", "default"):
        raise ValueError(f"无效的 Qoder 模型 ID: {key!r}")
    max_in = raw.get("max_input_tokens")
    max_in_int = max_in if isinstance(max_in, int) and not isinstance(max_in, bool) and max_in > 0 else int(model_meta.get("context_window") or 200_000)
    cfg: Dict[str, Any] = {
        "key": key,
        "display_name": str(raw.get("display_name") or model_meta.get("name") or key),
        "format": str(raw.get("format") or "openai"),
        "is_vl": bool(raw.get("is_vl", model_meta.get("vision", False))),
        "is_reasoning": bool(raw.get("is_reasoning", model_meta.get("thinks", False))) and bool(thinking),
        "api_key": "",
        "url": "",
        "source": str(raw.get("source") or model_meta.get("source") or "system"),
        "max_input_tokens": max_in_int,
    }
    if site.enterprise_models and raw.get("source") == "organization" and raw.get("enterprise_model_id") is not None:
        cfg["enterprise_model_id"] = raw["enterprise_model_id"]
    if raw.get("outer_provider"):
        cfg["outer_provider"] = raw["outer_provider"]
    else:
        cfg["model"] = ""
    return cfg


def session_of(messages: Sequence[Dict[str, Any]], named_session: str = "") -> str:
    if named_session and named_session.strip():
        seed = "session\0" + named_session.strip()[:128]
    else:
        sys_parts = [
            _text_of(m.get("content"))
            for m in messages
            if isinstance(m, dict) and m.get("role") in ("system", "developer")
        ]
        first_user = next((m for m in messages if isinstance(m, dict) and m.get("role") == "user"), None)
        seed = "chat\0" + json.dumps([sys_parts, first_user.get("content", "") if first_user else ""], ensure_ascii=False)
    h = hashlib.sha256(seed.encode("utf-8")).hexdigest()
    return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"


async def _queue_finish(lease: Dict[str, Any]) -> None:
    cred = lease.get("cred") or {}
    if not cred.get("uid"):
        return
    try:
        site: QoderSiteConfig = lease["site"]
        url = lease["api"].rstrip("/") + QUEUE_FINISH_PATH
        payload_str = json.dumps(
            {
                "model_key": lease["model_key"],
                "request_set_id": lease["request_set_id"],
                "user_id": str(cred["uid"]),
                "time_consumed": max(0, int(round((time.time() - float(lease["began"])) * 1000))),
            },
            ensure_ascii=False,
            separators=(",", ":"),
        )
        wire = encode_body(json.dumps({"payload": payload_str, "encodeVersion": "1"}, ensure_ascii=False, separators=(",", ":")))
        headers = cosy_headers(url, cred, wire, site)
        async with httpx.AsyncClient(timeout=QUEUE_FINISH_TIMEOUT_S) as client:
            await client.post(url, headers=headers, content=wire.encode("utf-8"))
    except Exception:
        pass


def _schedule_release_task_leases(task: Dict[str, Any], lease_key: Optional[str] = None) -> None:
    leases: Dict[str, Dict[str, Any]] = task.get("leases") or {}
    if not leases:
        return
    if lease_key is None:
        to_finish = list(leases.values())
        leases.clear()
    else:
        item = leases.pop(lease_key, None)
        to_finish = [item] if item else []
    for lease in to_finish:
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(_queue_finish(lease))
        except RuntimeError:
            pass


def _end_task(task: Optional[Dict[str, Any]]) -> None:
    if not task:
        return
    if int(task.get("inflight") or 0) > 0:
        task["ended"] = True
    else:
        _schedule_release_task_leases(task)


def _task_of(sid: str, messages: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    now = time.time()
    last_user_idx = -1
    for idx in range(len(messages) - 1, -1, -1):
        if isinstance(messages[idx], dict) and messages[idx].get("role") == "user":
            last_user_idx = idx
            break
    last_content = messages[last_user_idx].get("content") if last_user_idx >= 0 else None
    key = hashlib.sha256(json.dumps([sid, last_user_idx, last_content], ensure_ascii=False, default=str).encode("utf-8")).hexdigest()

    for k in list(_QODER_TASKS.keys()):
        if now - float(_QODER_TASKS[k].get("used") or 0) > _QODER_TASK_IDLE_S:
            _end_task(_QODER_TASKS.pop(k, None))

    task = _QODER_TASKS.pop(key, None)
    if task is None:
        for other in _QODER_TASKS.values():
            if other.get("sid") == sid:
                _end_task(other)
        prompt_text = _text_of(last_content) if last_user_idx >= 0 else ""
        task = {
            "id": str(uuid.uuid4()),
            "sid": sid,
            "begin_ms": int(now * 1000),
            "answered": False,
            "name": prompt_text[:10],
            "inflight": 0,
            "ended": False,
            "leases": {},
        }
    task["used"] = now
    _QODER_TASKS[key] = task
    while len(_QODER_TASKS) > _QODER_TASK_MAX:
        oldest_key = next(iter(_QODER_TASKS))
        _end_task(_QODER_TASKS.pop(oldest_key, None))
    return task


def build_qoder_body(
    *,
    messages: Sequence[Dict[str, Any]],
    model_meta: Dict[str, Any],
    site: QoderSiteConfig,
    tools: Optional[Sequence[Dict[str, Any]]] = None,
    reasoning_effort: Optional[str] = None,
    context_window: Optional[int] = None,
    max_tokens: Optional[int] = None,
    tool_choice: Any = None,
    session_id: str = "",
    task: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    sys_raw = "\n\n".join(
        t
        for m in messages
        if isinstance(m, dict) and m.get("role") in ("system", "developer")
        for t in (_text_of(m.get("content")),)
        if t
    )
    sanitized_sys = sanitize_system_text(sys_raw) if sys_raw else ""
    valid_tools: List[Dict[str, Any]] = []
    if tool_choice != "none" and tools:
        for t in tools:
            if not isinstance(t, dict):
                continue
            fn = t.get("function") if isinstance(t.get("function"), dict) else t
            name = str(fn.get("name") or "").strip()
            if not name:
                continue
            params = fn.get("parameters") if "parameters" in fn else fn.get("input_schema")
            valid_tools.append(
                {
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": str(fn.get("description") or ""),
                        "parameters": typed_unions(params) if isinstance(params, dict) else {"type": "object", "properties": {}},
                    },
                }
            )

    sys_text = f"{QODER_SYS_PROMPT}\n\n{sanitized_sys}" if sanitized_sys else QODER_SYS_PROMPT
    if tool_choice == "required" and valid_tools:
        sys_text += "\nYou must call an available function in this response."
    sys_block = {"type": "text", "text": sys_text}

    budget = int(max_tokens) if isinstance(max_tokens, (int, float)) and max_tokens > 0 else 0
    thinking, effort = effort_for(reasoning_effort, model_meta, budget)
    asked_out = budget or 32_000
    cap = _output_cap(model_meta)
    eff_max_tokens = cap if (cap > 0 and asked_out > cap) else asked_out

    params: Dict[str, Any] = {"enable_thinking": thinking, "max_tokens": eff_max_tokens}
    if effort:
        params["reasoning_effort"] = effort
    win = _window_for(messages, valid_tools, model_meta, eff_max_tokens, forced_window=context_window)
    if win > 0:
        params["context_length"] = win

    req_id = str(uuid.uuid4())
    sid = session_of(messages, session_id)
    active_task = task if task is not None else _task_of(sid, messages)
    model_key = str(model_meta.get("key") or model_meta.get("id") or "")

    business: Dict[str, Any] = {
        "product": site.business_product or "app",
        "version": site.cosy_version or COSY_VERSION,
        "type": "agent",
        "id": active_task["id"],
        "name": active_task.get("name") or "",
        "begin_at": active_task["begin_ms"],
        "stage": "processing" if active_task.get("answered") else "start",
    }
    if site.business_model_key:
        business["model_key"] = model_key

    converted = cache_marked(qoder_messages(messages, call_text=" " if _is_kimi_model(model_meta) else ""))
    body: Dict[str, Any] = {
        "request_id": req_id,
        "request_set_id": active_task["id"],
        "chat_record_id": req_id,
        "session_id": sid,
        **({} if site.cosy_version else _APP_CHAT_DEFAULTS),
        "parameters": params,
        "business": business,
        "agent_id": "agent_common",
        "task_id": "common",
        "session_type": site.session_type or "app",
        "model_config": _build_model_config(model_meta, thinking, site),
        "system": [sys_block],
        "messages": [{"role": "system", "content": [sys_block]}, *converted],
    }
    if valid_tools:
        body["tools"] = valid_tools
    return body, active_task


# ---------------------------------------------------------------------------
# 错误分类与排队状态解析
# ---------------------------------------------------------------------------

def classify_failure(status: int, text: str) -> Dict[str, Any]:
    if status < 400 or status > 599:
        status = 502
    raw_text = str(text or "").strip()
    msg = raw_text
    code = ""
    queue: Optional[Dict[str, Any]] = None

    j = _safe_json(raw_text)
    if j:
        outer_code = "" if j.get("code") is None else str(j.get("code"))
        if outer_code in ("", "401", "403") and isinstance(j.get("message"), str):
            inner = _safe_json(j["message"].strip())
            if inner and str(inner.get("code") or "") == _QUEUED_CODE:
                j = inner
        code = "" if j.get("code") is None else str(j.get("code"))
        if j.get("message"):
            msg = str(j["message"])
        if code == "101400" and j.get("upstream_code") == "insufficient_quota":
            m_data = re.search(r"^data:\s*(.+)$", msg, re.M)
            if m_data:
                d_obj = _safe_json(m_data.group(1))
                err_msg = (d_obj.get("error") or {}).get("message") if isinstance(d_obj.get("error"), dict) else None
                if err_msg:
                    msg = str(err_msg)
            return {
                "status": 429,
                "error_code": "QODER_QUOTA",
                "message": f"额度不足: {msg} (Qoder {code}: insufficient_quota)",
            }
        details = j.get("details")
        if isinstance(details, str):
            details = _safe_json(details.strip())
        if isinstance(details, dict):
            err_sub = details.get("error")
            if isinstance(err_sub, dict) and err_sub.get("message"):
                msg = f"{msg}: {err_sub['message']}"
        if isinstance(j.get("queue"), dict):
            queue = j["queue"]
        elif isinstance(j.get("message"), str) and j["message"].strip().startswith("{"):
            q_obj = _safe_json(j["message"].strip())
            if q_obj and any(k in q_obj for k in ("isQueued", "serviceAvailable", "retryAfterSeconds")):
                queue = q_obj

    msg = msg or f"HTTP {status}"

    if code == _QUEUED_CODE or (queue and (queue.get("isQueued") is True or queue.get("serviceAvailable") is False)):
        wait_f = _to_float_or_none((queue or {}).get("retryAfterSeconds"))
        wait_s = int(math.ceil(wait_f)) if (wait_f and wait_f > 0) else 30
        mkey = (queue or {}).get("modelKey")
        qcnt = _to_float_or_none((queue or {}).get("queueCount"))
        qtype = (queue or {}).get("queueType")
        ahead = f"，前方约 {int(qcnt)} 人排队" if (qcnt and qcnt > 0) else ""
        tier = f"（队列 {qtype}{ahead}）" if qtype else (f"（{ahead[1:]}）" if ahead else "")
        model_part = f" [{mkey}]" if mkey else ""
        return {
            "status": 503,
            "error_code": "QODER_QUEUED",
            "message": f"Qoder{model_part} 当前繁忙排队中{tier}，建议 {wait_s}s 后重试",
            "retry_after": wait_s,
            "queue": queue or {},
        }

    if code in _QUOTA_CODES:
        return {"status": 429, "error_code": "QODER_QUOTA", "message": f"配额已用尽 (code {code}): {msg}"}

    if code in _PAID_CONFIRM_CODES:
        return {
            "status": 429,
            "error_code": "QODER_PAID_CONFIRM",
            "paid_confirm": code,
            "message": f"当日免费额度已用完 (Qoder {code}): {msg}",
        }

    if code == _SENSITIVE_CODE or (status == 406 and not code.isdigit()):
        return {
            "status": 400,
            "error_code": "QODER_CONTENT_FILTER",
            "no_retry": True,
            "message": f"Qoder 内容安全拦截 (406): {msg}（请尝试新建对话或调整上下文）",
        }

    if code in _REQUEST_CODES:
        return {
            "status": 400,
            "error_code": f"QODER_REQ_{code}",
            "no_retry": True,
            "message": f"Qoder 拒绝了当前请求 (code {code}): {msg}",
        }

    m_range = _MAX_TOKENS_RANGE_RE.search(msg)
    if m_range:
        return {
            "status": 400,
            "error_code": "QODER_MAX_TOKENS",
            "no_retry": True,
            "max_tokens_cap": int(m_range.group(2)),
            "message": f"Qoder 拒绝了 max_tokens 参数: {msg}",
        }

    if _UPSTREAM_FAILED_RE.search(msg):
        return {"status": 502, "error_code": "QODER_UPSTREAM", "message": msg}

    if status in (401, 403) or code == "105":
        if code != "105" and _ALLOWANCE_USED_RE.search(msg):
            return {
                "status": 429,
                "error_code": "QODER_QUOTA",
                "message": f"额度已用尽 (HTTP {status}): {msg}",
            }
        return {
            "status": 401,
            "error_code": "AT_EXPIRED",
            "lapsed": True,
            "message": f"登录态已失效，请重新授权 (HTTP {status}: {msg[:240]})",
        }

    if status == 429 or "quota" in msg.lower():
        return {"status": 429, "error_code": "QODER_QUOTA", "message": f"配额受限 (HTTP {status}): {msg}"}

    return {"status": status, "error_code": f"QODER_{code or status}", "message": msg}


def parse_queue_state(text: str) -> Optional[Dict[str, Any]]:
    root = _safe_json(text)
    if not root:
        return None
    todo: List[Dict[str, Any]] = [root]
    seen_ids: Set[int] = set()
    while todo:
        o = todo.pop(0)
        if not isinstance(o, dict) or id(o) in seen_ids:
            continue
        seen_ids.add(id(o))

        def _flag(v: Any) -> Optional[bool]:
            if isinstance(v, bool):
                return v
            if v == "true":
                return True
            if v == "false":
                return False
            return None

        iq = _flag(o.get("isQueued"))
        sa = _flag(o.get("serviceAvailable"))
        if iq is not None or sa is not None:
            return {
                "isQueued": iq,
                "serviceAvailable": sa,
                "modelKey": str(o["modelKey"]) if isinstance(o.get("modelKey"), str) and o.get("modelKey") else None,
                "queueType": str(o["queueType"]) if isinstance(o.get("queueType"), str) and o.get("queueType") else None,
                "retryAfterSeconds": _to_float_or_none(o.get("retryAfterSeconds")),
                "queueCount": _to_float_or_none(o.get("queueCount")),
                "waitTime": _to_float_or_none(o.get("waitTime")),
                "subCode": str(o["subCode"]) if isinstance(o.get("subCode"), str) and o.get("subCode") else None,
            }
        for k in ("data", "result", "message", "body"):
            v = o.get(k)
            if isinstance(v, dict):
                todo.append(v)
            elif isinstance(v, str) and v.strip().startswith("{"):
                sub = _safe_json(v.strip())
                if sub:
                    todo.append(sub)
    return None


def _queue_ready(st: Dict[str, Any]) -> bool:
    return st.get("isQueued") is False and st.get("serviceAvailable") is not False


def _queue_pause_s(seconds: Optional[float]) -> float:
    val = seconds if (seconds is not None and math.isfinite(seconds)) else QUEUE_UNSAID_S
    return min(QUEUE_LONGEST_S, max(QUEUE_SHORTEST_S, val))


def _stuck_key(st: Dict[str, Any]) -> str:
    cnt = st.get("queueCount")
    if isinstance(cnt, (int, float)) and cnt > 1:
        return ""
    return json.dumps(
        [
            st.get("isQueued"),
            st.get("serviceAvailable"),
            cnt if isinstance(cnt, (int, float)) else None,
            st.get("queueType"),
            st.get("subCode"),
            st.get("retryAfterSeconds"),
        ],
        ensure_ascii=False,
    )


async def _wait_in_queue(
    client: httpx.AsyncClient,
    site: QoderSiteConfig,
    cred: Dict[str, Any],
    ask_info: Dict[str, str],
    first_queue: Dict[str, Any],
    deadline: float,
) -> Tuple[bool, bool]:
    """轮询 Qoder 排队状态；返回 (ready, stuck)。"""
    q = dict(first_queue or {})
    asked = False
    failures = 0
    same_key = _stuck_key(q)
    same_since = time.monotonic()

    while True:
        now = time.monotonic()
        if now >= deadline:
            return False, False
        if asked:
            pause = min(_queue_pause_s(q.get("retryAfterSeconds")), max(0.0, deadline - now))
            if pause > 0:
                await asyncio.sleep(pause)
        asked = True
        now = time.monotonic()
        if now >= deadline:
            return False, False

        params = {
            "requestSetId": ask_info["request_set_id"],
            "modelKey": str(q.get("modelKey") or ask_info["model_key"]),
        }
        qtype = q.get("queueType") or ask_info.get("queue_type")
        if qtype:
            params["queueType"] = str(qtype)
        url = f"{site.api.rstrip('/')}{QUEUE_STATUS_PATH}?{urlencode(params)}"
        headers = cosy_headers(url, cred, "", site)
        headers.pop("Content-Type", None)
        headers["X-Request-ID"] = ask_info["request_id"]
        headers["X-Session-ID"] = ask_info["session_id"]

        left = min(QUEUE_ASK_TIMEOUT_S, deadline - now)
        if left <= 0:
            return False, False
        try:
            resp = await client.get(url, headers=headers, timeout=left)
            if resp.status_code == 404:
                return False, False
            if resp.status_code != 200:
                raise RuntimeError(f"HTTP {resp.status_code}")
            st = parse_queue_state(resp.text)
            if not st:
                return False, False
        except Exception:
            failures += 1
            if failures >= QUEUE_MAX_STATUS_FAILURES:
                return False, False
            q = {**q, "retryAfterSeconds": None}
            continue

        failures = 0
        q = {
            **st,
            "modelKey": st.get("modelKey") or q.get("modelKey"),
            "queueType": st.get("queueType") or q.get("queueType"),
        }
        cur_key = _stuck_key(q)
        if not cur_key or cur_key != same_key:
            same_key = cur_key
            same_since = time.monotonic()
        elif time.monotonic() - same_since >= QUEUE_STUCK_S and not _queue_ready(st):
            return False, True

        if _queue_ready(st):
            ra = st.get("retryAfterSeconds")
            if isinstance(ra, (int, float)) and ra > 0:
                await asyncio.sleep(min(_queue_pause_s(ra), max(0.0, deadline - time.monotonic())))
            return time.monotonic() < deadline, False

        if st.get("serviceAvailable") is False or st.get("isQueued") is True:
            continue
        return False, False


# ---------------------------------------------------------------------------
# 文本工具调用解析器（对齐 opencode-qoder-auth Splitter）
# ---------------------------------------------------------------------------

_CALL_OPEN = "<tool_call>"
_CALL_CLOSE = "</tool_call>"
_FUNC_RE = re.compile(r"<function=([^>]+)>([\s\S]*?)</function>")
_PARAM_RE = re.compile(r"<parameter=([^>]+)>([\s\S]*?)</parameter>")
_XML_AT_RE = re.compile(r"<(?:antml:)?(?:function_calls>|invoke\s+name\s*=|function=)")
_XML_HOLD_RE = re.compile(r"<(?:antml:)?(?:invoke\s[^<>]{0,300}|function=[^<>]{0,300})$")
_XML_STARTS = ("<invoke ", "<antml:invoke ", "<function=")
_XML_MARKS = ("<function_calls>", "<antml:function_calls>", *_XML_STARTS)
_XML_NEXT_RE = re.compile(r"<(?:antml:)?invoke\s+name\s*=|<function=")
_XML_PARAM_RE = re.compile(r'<(?:antml:)?parameter(?:\s+name\s*=\s*"([^"]+)"|=([^\s>]+))\s*>')
_XML_CLOSES = ("</function_calls>", "</antml:function_calls>", "</invoke>", "</antml:invoke>", "</function>")
_XML_LEFT_RE = re.compile(r"^(?:\s+|</(?:antml:)?(?:function_calls|invoke|function)>)+")
_JSON_KEY = '{"tool_calls"'
_JSON_AT_ALL_RE = re.compile(r'(^|\n)[ \t]*\{\s*"tool_calls"\s*:')

_CUT_SHORT_MSG = "模型输出的文本工具调用被截断，已中止本轮避免落入正文"
_UNREADABLE_MSG = "模型输出的文本工具调用格式无法解析，已中止本轮避免落入正文"


def _props_of(tools: Sequence[Dict[str, Any]], name: str) -> Dict[str, Any]:
    for t in tools:
        if not isinstance(t, dict):
            continue
        fn = t.get("function") if isinstance(t.get("function"), dict) else t
        if fn.get("name") == name:
            params = fn.get("parameters")
            if isinstance(params, dict) and isinstance(params.get("properties"), dict):
                return params["properties"]
    return {}


def _value_of(v: str, prop: Any) -> Any:
    if isinstance(prop, dict) and prop.get("type") == "string":
        return v
    try:
        return json.loads(v.strip())
    except Exception:
        return v


def _parse_call_block(v: str, tools: Sequence[Dict[str, Any]]) -> Optional[Dict[str, str]]:
    try:
        f = json.loads(v.strip())
        if isinstance(f, dict) and str(f.get("name") or "").strip() and isinstance(f.get("arguments"), dict):
            return {
                "name": str(f["name"]).strip(),
                "args": json.dumps(f["arguments"], ensure_ascii=False),
            }
    except Exception:
        pass
    m = _FUNC_RE.search(v)
    if not m or not m.group(1).strip():
        return None
    name = m.group(1).strip()
    props = _props_of(tools, name)
    args: Dict[str, Any] = {}
    for pm in _PARAM_RE.finditer(m.group(2)):
        key = pm.group(1).strip()
        if key:
            args[key] = _value_of(pm.group(2).strip(), props.get(key))
    return {"name": name, "args": json.dumps(args, ensure_ascii=False)}


def _xml_args(s: str, props: Dict[str, Any]) -> Tuple[Dict[str, Any], bool]:
    opens = list(_XML_PARAM_RE.finditer(s))
    args: Dict[str, Any] = {}
    closed = len(opens) > 0
    for k, m in enumerate(opens):
        end_pos = opens[k + 1].start() if k + 1 < len(opens) else len(s)
        val = s[m.end() : end_pos]
        c = re.search(r"</(?:antml:)?parameter>", val)
        if c:
            val = val[: c.start()]
        else:
            closed = False
        pname = m.group(1) or m.group(2)
        val = re.sub(r"^\r?\n|\r?\n$", "", val)
        args[pname] = _value_of(val, props.get(pname))
    return args, closed


def _xml_call(s: str, end: bool, tools: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    w = re.match(r"^<(?:antml:)?function_calls>", s)
    if w:
        rest = s[w.end() :].lstrip()
        if not end and (not rest or any(k.startswith(rest) for k in _XML_STARTS)):
            return {"wait": True}
        s = rest
    m = re.match(r'^<(?:antml:)?invoke\s+name\s*=\s*"([^"<>]+)"\s*>', s)
    close_re = re.compile(r"</(?:antml:)?invoke\s*>")
    if not m:
        m = re.match(r"^<function=([^\s<>]+?)\s*>", s)
        close_re = re.compile(r"</function\s*>")
    if not m:
        if not end and (
            any(k.startswith(s) for k in _XML_STARTS)
            or re.match(r"^<(?:antml:)?(?:invoke\s|function=)[^<>]{0,300}$", s)
        ):
            return {"wait": True}
        return {"text": True}
    name = m.group(1).strip()
    declared = {str((t.get("function") if isinstance(t.get("function"), dict) else t).get("name") or "") for t in tools}
    if name not in declared:
        return {"text": True}
    body = s[m.end() :]
    c = close_re.search(body)
    n = _XML_NEXT_RE.search(body)
    stop = c.start() if c else -1
    if n and (stop < 0 or n.start() < stop):
        stop = n.start()
    if stop < 0:
        if not end:
            return {"wait": True}
        stop = len(body)
    whole = bool(c and c.start() == stop)
    args, closed = _xml_args(body[:stop], _props_of(tools, name))
    if not whole and not closed:
        if not re.search(r"<(?:antml:)?parameter\b", body[:stop]):
            return {"text": True}
        return {"error": _CUT_SHORT_MSG}
    rest = body[stop + len(c.group(0)) :] if whole and c else body[stop:]
    return {"call": {"name": name, "args": json.dumps(args, ensure_ascii=False)}, "rest": rest}


def _is_quoted(text: str) -> bool:
    if text.count("```") % 2 == 1:
        return True
    line = text[text.rfind("\n") + 1 :].replace("```", "")
    return line.count("`") % 2 == 1


def _callish(v: str) -> bool:
    return v.lstrip().startswith("{") or "<function=" in v


def _json_hold(comb: str, start: bool) -> int:
    n = comb.rfind("\n")
    if n < 0 and not start:
        return 0
    line = comb[n + 1 :]
    compact = re.sub(r"\s+", "", line)
    if not _JSON_KEY.startswith(compact):
        return 0
    return len(line)


def _json_end(v: str) -> int:
    depth = 0
    in_str = False
    k = 0
    n = len(v)
    while k < n:
        c = v[k]
        if in_str:
            if c == "\\":
                k += 2
                continue
            if c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c in "{[":
            depth += 1
        elif c in "}]":
            depth -= 1
            if depth == 0:
                return k + 1
        k += 1
    return -1


def _json_calls(v: str) -> Any:
    try:
        f = json.loads(v)
    except Exception:
        return False
    arr = f.get("tool_calls") if isinstance(f, dict) else None
    if not isinstance(arr, list) or not arr:
        return None
    calls: List[Dict[str, str]] = []
    for e in arr:
        if not isinstance(e, dict):
            return False
        fn = e.get("function") if isinstance(e.get("function"), dict) else e
        args = fn.get("arguments")
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except Exception:
                return False
        fname = str(fn.get("name") or "").strip()
        if not fname or not isinstance(args, dict):
            return False
        calls.append({"name": fname, "args": json.dumps(args, ensure_ascii=False)})
    return calls


class QoderTextToolSplitter:
    """从流式正文中提取 <tool_call>、裸 XML 工具标签与顶层 {"tool_calls": [...]}。"""

    def __init__(self, tools: Optional[Sequence[Dict[str, Any]]] = None) -> None:
        self.tools = [
            t
            for t in (tools or [])
            if isinstance(t, dict) and str((t.get("function") if isinstance(t.get("function"), dict) else t).get("name") or "")
        ]
        self.text_buf = ""
        self.call_buf = ""
        self.in_call = False
        self.saw_tool = False
        self.after = False
        self.sent = ""
        self.json_buf: Optional[str] = None

    def _emit_text(self, out: List[Dict[str, Any]], t: str) -> None:
        self.sent += t
        out.append({"text": t})

    def _bare(self, out: List[Dict[str, Any]], comb: str, x: int, end: bool) -> Any:
        head = comb[:x]
        at = comb[x:]
        op_m = re.match(r"^<[^<>]*>?", at)
        opener = op_m.group(0) if op_m else "<"
        if _is_quoted(self.sent + head):
            self._emit_text(out, head + opener)
            return at[len(opener) :]
        b = _xml_call(at, end, self.tools)
        if b.get("wait"):
            if head:
                self._emit_text(out, head)
            self.text_buf = at
            return None
        if b.get("text"):
            self._emit_text(out, head + opener)
            return at[len(opener) :]
        if head:
            self._emit_text(out, head)
        if b.get("error"):
            out.append({"error": b["error"]})
            return False
        self.saw_tool = True
        out.append({"call": b["call"]})
        self.after = True
        return b["rest"]

    def _left(self, comb: str, end: bool) -> Optional[str]:
        rest = _XML_LEFT_RE.sub("", comb)
        if not end and (not rest or any(len(c) > len(rest) and c.startswith(rest) for c in _XML_CLOSES)):
            return None
        self.after = False
        return rest

    def _json(self, out: List[Dict[str, Any]], end: bool) -> Any:
        v = self.json_buf or ""
        e = _json_end(v)
        if e < 0:
            if not end:
                return None
            self.json_buf = None
            out.append({"error": _CUT_SHORT_MSG})
            return False
        self.json_buf = None
        calls = _json_calls(v[:e])
        if calls is False:
            out.append({"error": _UNREADABLE_MSG})
            return False
        if not calls:
            self._emit_text(out, v[:e])
            return v[e:]
        self.saw_tool = True
        for c in calls:
            out.append({"call": c})
        return v[e:].lstrip()

    def feed(self, inp: str) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        while inp:
            if self.json_buf is not None:
                self.json_buf += inp
                nxt = self._json(out, False)
                if nxt is False:
                    return out
                if nxt is None:
                    break
                inp = nxt
                continue
            if not self.in_call:
                comb = self.text_buf + inp
                self.text_buf = ""
                if self.after:
                    rest = self._left(comb, False)
                    if rest is None:
                        self.text_buf = comb
                        break
                    comb = rest
                    if not comb:
                        break
                i = comb.find(_CALL_OPEN)
                x_m = _XML_AT_RE.search(comb) if self.tools else None
                x = x_m.start() if x_m else -1
                start = (not self.sent) or self.sent.endswith("\n")
                k = -1
                for jm in _JSON_AT_ALL_RE.finditer(comb):
                    at = jm.start() + len(jm.group(1))
                    if (jm.group(1) or start) and not _is_quoted(self.sent + comb[:at]):
                        k = at
                        break
                if k >= 0 and (i < 0 or k < i) and (x < 0 or k < x):
                    if k > 0:
                        self._emit_text(out, comb[:k])
                    self.json_buf = comb[k:].lstrip(" \t")
                    inp = ""
                    nxt = self._json(out, False)
                    if nxt is False:
                        return out
                    if nxt is None:
                        break
                    inp = nxt
                    continue
                if x >= 0 and (i < 0 or x < i):
                    nxt = self._bare(out, comb, x, False)
                    if nxt is False:
                        return out
                    if nxt is None:
                        break
                    inp = nxt
                    continue
                if i < 0:
                    keep = 0
                    marks = (_CALL_OPEN, *_XML_MARKS) if self.tools else (_CALL_OPEN,)
                    for mark in marks:
                        for n in range(min(len(mark) - 1, len(comb)), keep, -1):
                            if comb.endswith(mark[:n]):
                                keep = n
                                break
                    if self.tools:
                        hm = _XML_HOLD_RE.search(comb)
                        if hm:
                            keep = max(keep, len(comb) - hm.start())
                    keep = max(keep, _json_hold(comb, (not self.sent) or self.sent.endswith("\n")))
                    if keep < len(comb):
                        self._emit_text(out, comb[: len(comb) - keep])
                    self.text_buf = comb[len(comb) - keep :]
                    break
                if _is_quoted(self.sent + comb[:i]):
                    self._emit_text(out, comb[: i + len(_CALL_OPEN)])
                    inp = comb[i + len(_CALL_OPEN) :]
                    continue
                if i > 0:
                    self._emit_text(out, comb[:i])
                inp = comb[i + len(_CALL_OPEN) :]
                self.in_call = True
                continue

            comb = self.call_buf + inp
            self.call_buf = ""
            j = comb.find(_CALL_CLOSE)
            if j < 0:
                self.call_buf = comb
                break
            body = comb[:j]
            c = _parse_call_block(body, self.tools)
            if c:
                self.saw_tool = True
                out.append({"call": c})
            elif _callish(body) and not _is_quoted(self.sent):
                self.in_call = False
                out.append({"error": _UNREADABLE_MSG})
                return out
            else:
                self._emit_text(out, _CALL_OPEN + body + _CALL_CLOSE)
            inp = comb[j + len(_CALL_CLOSE) :]
            self.in_call = False
        return out

    def flush(self) -> List[Dict[str, Any]]:
        if self.json_buf is not None:
            out: List[Dict[str, Any]] = []
            nxt = self._json(out, True)
            if isinstance(nxt, str) and nxt:
                self._emit_text(out, nxt)
            return out
        if self.in_call:
            body = self.call_buf
            self.in_call = False
            self.call_buf = ""
            if _callish(body) and not _is_quoted(self.sent):
                c = _parse_call_block(body, self.tools)
                if not c:
                    return [{"error": _CUT_SHORT_MSG}]
                self.saw_tool = True
                return [{"call": c}]
            t = _CALL_OPEN + body
            self.sent += t
            return [{"text": t}]
        if self.text_buf:
            t = self.text_buf
            self.text_buf = ""
            if self.after:
                t = self._left(t, True) or ""
            out = []
            while t:
                xm = _XML_AT_RE.search(t) if self.tools else None
                if not xm:
                    self._emit_text(out, t)
                    break
                nxt = self._bare(out, t, xm.start(), True)
                if nxt is False or nxt is None:
                    break
                t = (self._left(nxt, True) or "") if self.after else nxt
            return out
        return []


# ---------------------------------------------------------------------------
# 本机 runtime-info 设备身份发现（供每日签到与可选 chat_headers 复用）
# ---------------------------------------------------------------------------

class RuntimeMissingError(RuntimeError):
    pass


def _find_campaign_runtime_sync(
    spec: _RuntimeSpec,
    *,
    home: Optional[str] = None,
    plat: Optional[str] = None,
    arch: Optional[str] = None,
    env: Optional[Dict[str, str]] = None,
) -> Path:
    e = os.environ if env is None else env
    p = sys.platform if plat is None else plat
    raw_arch = (arch or _py_platform.machine() or "x86_64").lower()
    node_arch = {"amd64": "x64", "x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(raw_arch, raw_arch)
    h = Path(home or e.get("HOME") or e.get("USERPROFILE") or str(Path.home()))

    override = str(e.get(spec.override_env) or "").strip()
    if override:
        return Path(override).resolve()

    exe_name = "runtime-info.exe" if p == "win32" else "runtime-info"
    candidates: List[Path] = []
    if p == "win32":
        local_app = Path(e.get("LOCALAPPDATA") or (h / "AppData" / "Local"))
        candidates.append(local_app / "Programs" / spec.app_name / "resources" / "umid" / exe_name)
        for pf_key in ("ProgramFiles", "PROGRAMFILES", "ProgramW6432"):
            pf = e.get(pf_key)
            if pf:
                candidates.append(Path(pf) / spec.app_name / "resources" / "umid" / exe_name)
    elif p == "darwin":
        for base in (Path("/Applications"), h / "Applications"):
            candidates.append(base / f"{spec.app_name}.app" / "Contents" / "Resources" / "umid" / exe_name)
    else:
        candidates.append(Path("/opt") / spec.linux_dir / "resources" / "umid" / exe_name)

    for c in candidates:
        if c.is_file():
            return c

    cli_cfg = e.get(f"{spec.cli_env_prefix}CONFIG_DIR")
    if cli_cfg:
        cfg_dir = Path(cli_cfg)
    else:
        cli_home = e.get(f"{spec.cli_env_prefix}CLI_HOME") or e.get("GEMINI_CLI_HOME") or str(h)
        cli_name = e.get(f"{spec.cli_env_prefix}CONFIG_DIR_NAME") or spec.cli_dir
        cfg_dir = Path(cli_home) / cli_name
    cache_dir = cfg_dir / ".bin"
    found: List[Tuple[float, Path]] = []
    if cache_dir.is_dir():
        try:
            for item in cache_dir.iterdir():
                target: Optional[Path] = None
                if p == "win32" and item.is_dir() and item.name.startswith(f"umid-win32-{node_arch}-"):
                    target = item / exe_name
                elif p == "win32" and item.is_file() and item.name.startswith(f"runtime-info-win32-{node_arch}-") and item.name.lower().endswith(".exe"):
                    target = item
                elif p != "win32" and item.is_file() and item.name.startswith(f"runtime-info-{p}-{node_arch}-") and not item.name.endswith(".tmp"):
                    target = item
                if target and target.is_file():
                    found.append((target.stat().st_mtime, target))
        except OSError:
            pass
    if found:
        found.sort(key=lambda pair: pair[0], reverse=True)
        return found[0][1]

    raise RuntimeMissingError(
        f"未在本机找到 {spec.name} 设备身份组件（runtime-info）。"
        f"{spec.name} 仅向安装了桌面端或 CLI 的设备开放每日签到，请先安装 {spec.name} 桌面端（或安装 CLI 并登录一次），"
        f"或设置环境变量 {spec.override_env} 指向 runtime-info 可执行文件。"
    )


async def _read_campaign_machine_headers(provider_id: str, uid: str) -> Dict[str, str]:
    spec = _QODER_RUNTIMES.get(provider_id, _QODER_RUNTIMES["qoder"])
    if not uid:
        raise RuntimeError(f"{spec.name} 签到需要账号 uid，请重新登录")
    cache_key = (provider_id, uid)
    cached = _CAMPAIGN_MACHINE_CACHE.get(cache_key)
    now = time.time()
    if cached and now - cached[0] < CAMPAIGN_MACHINE_TTL_S:
        return dict(cached[1])

    inflight = _CAMPAIGN_MACHINE_INFLIGHT.get(cache_key)
    if inflight is not None:
        return dict(await inflight)

    async def _run() -> Dict[str, str]:
        exe = await asyncio.to_thread(_find_campaign_runtime_sync, spec)
        args = [spec.environment] if sys.platform == "linux" else [spec.environment, "--account-stdin"]
        stdin_bytes = None if sys.platform == "linux" else (json.dumps({"account": uid}) + "\n").encode("utf-8")
        kwargs: Dict[str, Any] = {
            "stdin": asyncio.subprocess.PIPE if stdin_bytes is not None else asyncio.subprocess.DEVNULL,
            "stdout": asyncio.subprocess.PIPE,
            "stderr": asyncio.subprocess.PIPE,
        }
        if sys.platform == "win32":
            import subprocess as _sp
            kwargs["creationflags"] = getattr(_sp, "CREATE_NO_WINDOW", 0)
        try:
            proc = await asyncio.create_subprocess_exec(str(exe), *args, **kwargs)
            stdout, _ = await asyncio.wait_for(proc.communicate(stdin_bytes), timeout=20.0)
            if proc.returncode != 0:
                raise RuntimeError(f"runtime-info exited {proc.returncode}")
        except RuntimeMissingError:
            raise
        except Exception as exc:
            raise RuntimeError(
                f"读取 {spec.name} 设备身份失败，请检查或更新 {spec.name} 客户端（或检查 {spec.override_env}）: {exc}"
            ) from exc

        first_line = stdout.decode("utf-8", errors="ignore").strip().splitlines()[0] if stdout else ""
        identity = _safe_json(first_line)
        headers: Dict[str, str] = {}
        for hkey, field_name in (("Cosy-MachineToken", "machineToken"), ("Cosy-MachineType", "machineType")):
            val = str(identity.get(field_name) or "").strip()
            if not val or len(val) > 4096 or not re.match(r"^[\x20-\x7e]+$", val):
                raise RuntimeError(f"{spec.name} runtime-info 返回无效的设备身份，请更新客户端后重试")
            headers[hkey] = val
        code = str(identity.get("machineCode") or "").strip()
        if code and len(code) <= 4096 and re.match(r"^[\x20-\x7e]+$", code):
            headers["Cosy-MachineCode"] = code
        _CAMPAIGN_MACHINE_CACHE[cache_key] = (time.time(), headers)
        return headers

    task = asyncio.create_task(_run())
    _CAMPAIGN_MACHINE_INFLIGHT[cache_key] = task
    try:
        return dict(await task)
    finally:
        if _CAMPAIGN_MACHINE_INFLIGHT.get(cache_key) is task:
            _CAMPAIGN_MACHINE_INFLIGHT.pop(cache_key, None)


def _cached_chat_identity(provider_id: str, uid: str) -> Dict[str, str]:
    cached = _CAMPAIGN_MACHINE_CACHE.get((provider_id, uid))
    return dict(cached[1]) if cached else {}


# ---------------------------------------------------------------------------
# 账号元数据检索 & Token 刷新（严格防单次 refresh_token 重复消费）
# ---------------------------------------------------------------------------

def _lookup_account_meta(
    provider_id: str,
    *,
    access_token: str = "",
    refresh_token: str = "",
    account_id: str = "",
) -> Optional[Dict[str, Any]]:
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        mgr = ComputeAccountsManager.get_instance()
        accs = mgr._accounts.get(provider_id, [])
        if account_id:
            for a in accs:
                if a.get("id") == account_id:
                    return a
        if access_token:
            for a in accs:
                if a.get("access_token") == access_token:
                    return a
        if refresh_token:
            for a in accs:
                if a.get("refresh_token") == refresh_token:
                    return a
        return accs[0] if accs else None
    except Exception:
        return None


def _remember_spent_refresh(old_refresh: str, pair: Dict[str, Any]) -> None:
    if not old_refresh:
        return
    now = time.time()
    for k in list(_SPENT_REFRESH_CACHE.keys()):
        if now - _SPENT_REFRESH_CACHE[k][0] > KEEP_SPENT_S:
            _SPENT_REFRESH_CACHE.pop(k, None)
    _SPENT_REFRESH_CACHE[old_refresh] = (now, dict(pair))
    if pair.get("access_token"):
        _RELOGIN_STAMPS[str(pair["access_token"])] = now


def _resolve_spent_refresh(refresh_token: str) -> Optional[Dict[str, Any]]:
    cur = refresh_token
    resolved: Optional[Dict[str, Any]] = None
    for _ in range(16):
        hit = _SPENT_REFRESH_CACHE.get(cur)
        if not hit:
            break
        resolved = hit[1]
        nxt = str(resolved.get("refresh_token") or "")
        if not nxt or nxt == cur:
            break
        cur = nxt
    return dict(resolved) if resolved else None


async def _refresh_job_token_http(site: QoderSiteConfig, refresh_token: str, who: str) -> Dict[str, Any]:
    if not refresh_token.strip():
        raise PermissionError(f"invalid_grant: {site.display_name} 缺少 refresh_token，请重新登录")
    status, j, text = await _openapi_call(
        site,
        "/api/v1/jobToken/refresh",
        method="POST",
        body={"refresh_token": refresh_token},
    )
    if status in (401, 403):
        raise PermissionError(f"invalid_grant: {who} 的 {site.display_name} 登录态已过期 (HTTP {status})，请重新授权")
    if status != 200 or not isinstance(j, dict):
        raise RuntimeError(f"Qoder jobToken 刷新失败 (HTTP {status}): {text[:200]}")
    tok = str(j.get("token") or "").strip()
    ref = str(j.get("refresh_token") or "").strip()
    if not tok or not ref:
        raise RuntimeError("Qoder jobToken 刷新返回不完整的令牌对")
    return {"access_token": tok, "refresh_token": ref, "expires_at": _job_expires_at_s(j)}


async def _refresh_device_token_http(
    site: QoderSiteConfig,
    device_refresh: str,
    *,
    for_chat: bool = False,
) -> Dict[str, Any]:
    if not device_refresh.strip():
        msg = "invalid_grant: " if for_chat else ""
        raise PermissionError(f"{msg}{site.display_name} 缺少 device_refresh，请重新登录")
    status, j, text = await _openapi_call(
        site,
        "/api/v1/deviceToken/refresh",
        method="POST",
        body={"refresh_token": device_refresh},
    )
    if status in (401, 403):
        if for_chat:
            raise PermissionError(f"invalid_grant: {site.display_name} 设备登录态已过期 (HTTP {status})，请重新授权")
        raise PermissionError(f"{site.display_name} 设备凭证已失效 (HTTP {status})，对话不受影响，重新授权后可查看配额")
    if status != 200 or not isinstance(j, dict):
        raise RuntimeError(f"Qoder deviceToken 刷新失败 (HTTP {status}): {text[:200]}")
    tok = str(j.get("token") or j.get("device_token") or "").strip()
    ref = str(j.get("refresh_token") or "").strip()
    if not tok or not ref:
        raise RuntimeError("Qoder deviceToken 刷新返回不完整的令牌对")
    return {"device_token": tok, "device_refresh": ref, "expires_at": _device_expires_at_s(j)}


async def _exchange_pat_http(site: QoderSiteConfig, pat: str) -> Dict[str, Any]:
    status, j, text = await _openapi_call(
        site,
        "/api/v1/jobToken/exchange",
        method="POST",
        body={"personal_token": pat},
    )
    if status in (400, 401, 403):
        raise PermissionError(f"invalid_grant: {site.display_name} 拒绝了该 PAT，请检查 PAT 是否有效或已过期 (HTTP {status})")
    if status != 200 or not isinstance(j, dict):
        raise RuntimeError(f"{site.display_name} PAT 兑换失败 (HTTP {status}): {text[:200]}")
    token = str(j.get("token") or j.get("device_token") or j.get("access_token") or "").strip()
    if not token:
        raise RuntimeError(f"{site.display_name} PAT 兑换返回空 Token")
    refresh = str(j.get("refresh_token") or j.get("refreshToken") or "").strip()
    expires_at = _job_expires_at_s(j)

    email = ""
    name = ""
    uid = ""
    user_obj: Optional[Dict[str, Any]] = None
    try:
        ui_status, ui_json, _ = await _openapi_call(site, "/api/v1/userinfo", token=token)
        if 200 <= ui_status < 300 and isinstance(ui_json, dict):
            user_obj = ui_json
            email = str(ui_json.get("email") or "")
            name = str(ui_json.get("name") or "")
            uid = str(ui_json.get("id") or ui_json.get("user_id") or ui_json.get("uid") or "")
    except Exception:
        pass
    if not uid:
        raise RuntimeError(f"{site.display_name} PAT 校验失败：无法获取账号 UID")
    return {
        "access_token": token,
        "refresh_token": refresh,
        "expires_at": expires_at,
        "uid": uid,
        "email": email,
        "name": name,
        "user": user_obj,
    }


async def _renew_account_tokens(
    provider_id: str,
    base_site: QoderSiteConfig,
    acc: Dict[str, Any],
    *,
    refresh_token_override: str = "",
) -> Dict[str, Any]:
    lock_id = f"{provider_id}:{acc.get('id') or acc.get('uid') or refresh_token_override[:12]}"
    async with _get_adapter_lock(lock_id):
        ref_tok = str(acc.get("refresh_token") or refresh_token_override or "").strip()
        cached = _resolve_spent_refresh(ref_tok)
        if cached:
            return cached

        site = resolve_site_for_account(base_site, acc)
        if acc.get("lingma"):
            got = await read_lingma_cache(site)
            if str(got.get("uid") or "") != str(acc.get("uid") or ""):
                raise PermissionError(
                    f"invalid_grant: Qoder CN IDE 当前登录了其他账号 ({got.get('email') or got.get('uid')})，请重新导入"
                )
            if got["access_token"] == acc.get("access_token") or (
                got.get("expires_at") and float(got["expires_at"]) - time.time() <= REFRESH_LEAD_S
            ):
                raise PermissionError(
                    f"invalid_grant: {site.display_name} 专属域令牌已过期且 IDE 暂无新令牌，请打开 Qoder CN IDE 重新登录"
                )
            return {
                "access_token": got["access_token"],
                "refresh_token": "",
                "expires_at": float(got.get("expires_at") or (time.time() + DAY_S)),
                "machine_id": got["machine_id"],
            }

        if acc.get("device_chat"):
            dt = await _refresh_device_token_http(site, ref_tok, for_chat=True)
            pair = {
                "access_token": dt["device_token"],
                "refresh_token": dt["device_refresh"],
                "expires_at": dt["expires_at"],
                "device_token": dt["device_token"],
                "device_refresh": dt["device_refresh"],
            }
            _remember_spent_refresh(ref_tok, pair)
            return pair

        who = str(acc.get("email") or acc.get("uid") or "Qoder 账号")
        try:
            pair = await _refresh_job_token_http(site, ref_tok, who)
        except PermissionError:
            pat = str(acc.get("pat") or "").strip()
            if not (acc.get("pat_auth") and pat):
                raise
            ex = await _exchange_pat_http(site, pat)
            if site.enterprise_models and str(ex.get("uid") or "") != str(acc.get("uid") or ""):
                raise PermissionError(f"invalid_grant: {site.display_name} PAT 对应了其他账号，请重新导入")
            pair = {
                "access_token": ex["access_token"],
                "refresh_token": ex["refresh_token"],
                "expires_at": ex["expires_at"],
            }
            org = org_of(ex.get("user"))
            if org.get("org_id"):
                pair["org_id"] = org["org_id"]
            if org.get("org_name"):
                pair["org_name"] = org["org_name"]

        # 顺带更新组织与脱敏手机号信息（失败不阻断续签）
        if site.enterprise_models and "org_id" not in pair:
            try:
                ui_s, ui_j, _ = await _openapi_call(site, "/api/v1/userinfo", token=pair["access_token"])
                if 200 <= ui_s < 300 and isinstance(ui_j, dict):
                    uid_chk = str(ui_j.get("id") or ui_j.get("user_id") or ui_j.get("uid") or "")
                    if not uid_chk or uid_chk == str(acc.get("uid") or ""):
                        org = org_of(ui_j)
                        if org.get("org_id") != acc.get("org_id") or org.get("org_name") != acc.get("org_name"):
                            _MODEL_LISTINGS_CACHE.pop(_listing_cache_key(provider_id, acc, site), None)
                            pair["org_id"] = org.get("org_id", "")
                            pair["org_name"] = org.get("org_name", "")
            except Exception:
                pass

        _remember_spent_refresh(ref_tok, pair)
        return pair


def _apply_refreshed_to_account(provider_id: str, acc: Optional[Dict[str, Any]], pair: Dict[str, Any]) -> None:
    if not acc:
        return
    for k in ("access_token", "refresh_token", "expires_at", "device_token", "device_refresh", "machine_id", "org_id", "org_name"):
        if k in pair and pair[k] is not None:
            if k == "refresh_token" and pair[k] == "" and acc.get("refresh_token") and not acc.get("lingma"):
                continue
            acc[k] = pair[k]
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        ComputeAccountsManager.get_instance()._save()
    except Exception:
        pass


async def _rotate_device_token_for_account(provider_id: str, base_site: QoderSiteConfig, acc: Dict[str, Any]) -> str:
    lock_id = f"{provider_id}:dev:{acc.get('id') or acc.get('uid')}"
    async with _get_adapter_lock(lock_id):
        dev_ref = str(acc.get("device_refresh") or "").strip()
        site = resolve_site_for_account(base_site, acc)
        dt = await _refresh_device_token_http(site, dev_ref, for_chat=bool(acc.get("device_chat")))
        acc["device_token"] = dt["device_token"]
        acc["device_refresh"] = dt["device_refresh"]
        if acc.get("device_chat"):
            old_ref = str(acc.get("refresh_token") or "")
            pair = {
                "access_token": dt["device_token"],
                "refresh_token": dt["device_refresh"],
                "expires_at": dt["expires_at"],
                "device_token": dt["device_token"],
                "device_refresh": dt["device_refresh"],
            }
            _remember_spent_refresh(old_ref, pair)
            acc["access_token"] = dt["device_token"]
            acc["refresh_token"] = dt["device_refresh"]
            acc["expires_at"] = dt["expires_at"]
        try:
            from backend.compute_accounts.manager import ComputeAccountsManager

            ComputeAccountsManager.get_instance()._save()
        except Exception:
            pass
        return dt["device_token"]


# ---------------------------------------------------------------------------
# 配额查询与快照构建（兼容 AccountQuotaResult）
# ---------------------------------------------------------------------------

def _fmt_ts_cn(ts_s: float) -> str:
    if ts_s <= 0:
        return ""
    try:
        return datetime.fromtimestamp(ts_s, tz=ZoneInfo("Asia/Shanghai")).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return datetime.fromtimestamp(ts_s, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")


def _package_title(b: Dict[str, Any]) -> str:
    labels = b.get("displayLabels") if "displayLabels" in b else b.get("display_labels")
    if not isinstance(labels, list):
        return ""
    title_obj = None
    for x in labels:
        if isinstance(x, dict) and str(x.get("dimension") or "").strip().lower() == "title":
            title_obj = x
            break
    if not title_obj:
        return ""
    i18n = title_obj.get("valueI18n") if "valueI18n" in title_obj else title_obj.get("value_i18n")
    if not isinstance(i18n, dict):
        return ""
    pairs = [
        (k.strip().replace("_", "-").lower(), v.strip())
        for k, v in i18n.items()
        if isinstance(v, str) and v.strip()
    ]
    for pred in (
        lambda k: k in ("zh-cn", "zh"),
        lambda k: k.startswith("zh-"),
        lambda k: k == "en-us",
        lambda k: k == "en" or k.startswith("en-"),
    ):
        for k, v in pairs:
            if pred(k):
                return v
    return pairs[0][1] if pairs else ""


def parse_usage_snapshot(
    env: Dict[str, Any],
    site: QoderSiteConfig,
    *,
    enterprise_quota: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    enterprise = env.get("displayMode") == "enterprise"
    u = enterprise_quota if enterprise else env.get("qoderUsage")
    if not isinstance(u, dict):
        if enterprise:
            return {
                "ok": True,
                "fetched_at": time.time(),
                "groups": [
                    {
                        "display_name": f"{site.display_name} · Enterprise",
                        "buckets": [
                            {
                                "bucket_id": "qoder_enterprise",
                                "display_name": "企业版账号（Enterprise）",
                                "window": "credits",
                                "remaining_fraction": 1.0,
                                "percentage": 100.0,
                                "reset_time": "",
                                "reset_in": "企业共享池",
                                "reset_formatted": "由企业管理员统一配额",
                                "description": "当前为 Qoder Enterprise 企业版席位",
                            }
                        ],
                    }
                ],
            }
        return {"ok": False, "error": f"{site.display_name}: 上游未返回配额数据"}

    def _f(a: str, b: str) -> Any:
        return u.get(a) if a in u else u.get(b)

    raw_plan = _f("userType", "user_type")
    if enterprise:
        plan_label = "Enterprise"
    elif isinstance(raw_plan, str) and raw_plan.strip():
        plan_map = {
            "personal_standard": "Free",
            "personal_pro": "Pro",
            "personal_ultra": "Ultra",
            "personal_professional_trial": "Pro Trial",
        }
        plan_label = plan_map.get(raw_plan.strip(), raw_plan.strip())
    else:
        plan_label = "Qoder"

    until_s = _when_said_s(_f("expiresAt", "expires_at"))
    until_str = _fmt_ts_cn(until_s)

    buckets: List[Dict[str, Any]] = []
    turn_pools: List[Tuple[float, float, str]] = []

    def _add_pool(b: Any, bucket_id: str, default_label: str, *, is_plan: bool = False, is_addon: bool = False, is_dedicated: bool = False) -> None:
        if not isinstance(b, dict):
            return
        total = _to_float_or_none(b.get("total") if b.get("total") is not None else b.get("cap"))
        if total is None or total <= 0:
            return
        used = _to_float_or_none(b.get("used"))
        rem_raw = _to_float_or_none(b.get("remaining"))
        if used is None and rem_raw is None:
            return
        if used is None and rem_raw is not None:
            used = total - rem_raw
        if used is None or used < 0:
            return
        remain = max(0.0, total - used)
        pct = round(max(0.0, min(100.0, (remain / total) * 100.0)), 1)
        unit = str(b.get("unit") or "credits")
        label = (_package_title(b) if is_dedicated else "") or str(b.get("name") or "") or default_label
        lapses_s = _when_said_s(b.get("expiresAt") if "expiresAt" in b else b.get("expires_at")) if is_dedicated else (until_s if is_plan else 0.0)
        lapses_str = _fmt_ts_cn(lapses_s)
        extra = ""
        if is_plan and until_str:
            extra = f" · 刷新 {until_str[:10]}"
        elif is_addon and remain > 0:
            extra = " · 含每日签到/赠分资源包"
        elif is_dedicated and lapses_str:
            extra = f" · 到期 {lapses_str[:10]}"
        buckets.append(
            {
                "bucket_id": bucket_id,
                "display_name": label,
                "window": "credits",
                "remaining_fraction": round(pct / 100.0, 4),
                "percentage": pct,
                "reset_time": lapses_str,
                "reset_in": f"剩余 {_gfmt(remain)} {unit}",
                "reset_formatted": f"已用 {_gfmt(used)} / {_gfmt(total)} {unit}{extra}",
                "description": f"剩余 {_gfmt(remain)} / {_gfmt(total)} {unit}{extra}",
            }
        )
        if not is_dedicated:
            turn_pools.append((min(used, total), total, unit))

    _add_pool(_f("userQuota", "user_quota"), "qoder_plan", f"套餐积分（{plan_label}）", is_plan=True)
    _add_pool(_f("addOnQuota", "add_on_quota"), "qoder_addon", "资源包 / 赠分", is_addon=True)
    _add_pool(_f("orgResourcePackage", "org_resource_package"), "qoder_shared", "团队共享积分")

    if len(turn_pools) > 1 and all(p[2] == turn_pools[0][2] for p in turn_pools):
        sum_used = sum(p[0] for p in turn_pools)
        sum_total = sum(p[1] for p in turn_pools)
        sum_remain = max(0.0, sum_total - sum_used)
        pct = round(max(0.0, min(100.0, (sum_remain / sum_total) * 100.0)), 1) if sum_total > 0 else 0.0
        unit = turn_pools[0][2]
        buckets.insert(
            0,
            {
                "bucket_id": "qoder_total",
                "display_name": f"可用总积分（{plan_label}）",
                "window": "credits",
                "remaining_fraction": round(pct / 100.0, 4),
                "percentage": pct,
                "reset_time": until_str,
                "reset_in": f"剩余 {_gfmt(sum_remain)} {unit}",
                "reset_formatted": f"已用 {_gfmt(sum_used)} / {_gfmt(sum_total)} {unit}",
                "description": f"总剩余 {_gfmt(sum_remain)} / {_gfmt(sum_total)} {unit}" + (f" · 套餐刷新 {until_str[:10]}" if until_str else ""),
            },
        )

    if not enterprise and not buckets:
        pools = [_f("userQuota", "user_quota"), _f("addOnQuota", "add_on_quota"), _f("orgResourcePackage", "org_resource_package")]
        if any(isinstance(p, dict) and (_to_float_or_none(p.get("total") if p.get("total") is not None else p.get("cap")) == 0) for p in pools):
            buckets.append(
                {
                    "bucket_id": "qoder_free_zero",
                    "display_name": f"套餐积分（{plan_label}）",
                    "window": "credits",
                    "remaining_fraction": 0.0,
                    "percentage": 0.0,
                    "reset_time": until_str,
                    "reset_in": "0 credits",
                    "reset_formatted": "0 credits left · 0x 免费基础模型仍可用",
                    "description": "当前积分为 0（0x 免费基础模型仍可继续使用）",
                }
            )

    if enterprise and _f("isQuotaExceeded", "is_quota_exceeded") is True and not any(b["percentage"] == 0.0 for b in buckets):
        buckets.append(
            {
                "bucket_id": "qoder_ent_exceeded",
                "display_name": "企业配额状态",
                "window": "credits",
                "remaining_fraction": 0.0,
                "percentage": 0.0,
                "reset_time": "",
                "reset_in": "已达上限",
                "reset_formatted": "Quota exceeded",
                "description": "企业配额已用尽",
            }
        )

    dedicated = _f("dedicatedResourcePackages", "dedicated_resource_packages")
    if isinstance(dedicated, list):
        for idx, pkg in enumerate(dedicated):
            _add_pool(pkg, f"qoder_ded_{idx}", "专属积分包", is_dedicated=True)

    return {
        "ok": True,
        "fetched_at": time.time(),
        "plan": plan_label,
        "groups": [
            {
                "display_name": f"{site.display_name} · {plan_label}",
                "buckets": buckets,
            }
        ],
    }


def _spent_summary_from_env(env: Dict[str, Any]) -> str:
    if env.get("displayMode") != "qoder":
        return ""
    u = env.get("qoderUsage")
    if not isinstance(u, dict):
        return ""
    used = 0.0
    total = 0.0
    pools = 0
    for a, b in (("userQuota", "user_quota"), ("addOnQuota", "add_on_quota"), ("orgResourcePackage", "org_resource_package")):
        p = u.get(a) if a in u else u.get(b)
        if not isinstance(p, dict):
            continue
        t = _to_float_or_none(p.get("total") if p.get("total") is not None else p.get("cap"))
        if t is None or t < 0:
            continue
        n = _to_float_or_none(p.get("used"))
        if n is None:
            rem = _to_float_or_none(p.get("remaining"))
            n = (t - rem) if rem is not None else None
        if t > 0 and n is None:
            return ""
        pools += 1
        total += t
        if t > 0 and n is not None:
            used += min(max(n, 0.0), t)
    if pools == 0 or used < total:
        return ""
    return f"{_gfmt(used)} / {_gfmt(total)} credits"


def _is_free_plan_env(env: Dict[str, Any]) -> bool:
    if env.get("displayMode") != "qoder":
        return False
    u = env.get("qoderUsage")
    if not isinstance(u, dict):
        return False
    ut = u.get("userType") if "userType" in u else u.get("user_type")
    return ut == "personal_standard"


async def _fetch_usage_env_for_account(
    provider_id: str,
    base_site: QoderSiteConfig,
    acc: Dict[str, Any],
) -> Tuple[Dict[str, Any], str, QoderSiteConfig]:
    site = resolve_site_for_account(base_site, acc)
    pat_only = bool(acc.get("pat_auth") and not acc.get("device_token"))
    token = str(acc.get("access_token") if pat_only else (acc.get("device_token") or acc.get("access_token") or "")).strip()
    if not token:
        raise PermissionError(f"{site.display_name}: 缺少查询配额的凭证，请重新登录")

    async def _call(tok: str) -> Tuple[int, Dict[str, Any], str]:
        url = site.openapi.rstrip("/") + "/sash/api/v2/me/usage"
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {tok}",
            "Cosy-ClientType": "10",
            "User-Agent": "Qoder",
        }
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.get(url, headers=headers)
        return resp.status_code, _safe_json(resp.text), resp.text

    status, data, raw = await _call(token)
    if status in (401, 403) and not pat_only and acc.get("device_refresh"):
        token = await _rotate_device_token_for_account(provider_id, base_site, acc)
        status, data, raw = await _call(token)

    if status in (401, 403):
        raise PermissionError(f"AT_EXPIRED: {site.display_name} 配额查询鉴权失败 (HTTP {status})")
    if status == 429:
        raise RuntimeError("RATE_LIMITED: 配额查询过于频繁 (429)")
    if status != 200:
        raise RuntimeError(f"{site.display_name} 配额查询失败 (HTTP {status}): {raw[:200]}")
    if data.get("displayMode") not in ("qoder", "enterprise"):
        raise RuntimeError(f"{site.display_name} 配额响应 displayMode 未知")
    return data, token, site


async def _fetch_enterprise_quota(site: QoderSiteConfig, acc: Dict[str, Any], token: str) -> Optional[Dict[str, Any]]:
    if not site.enterprise_quota_path or site.vpc:
        return None
    try:
        url = site.openapi.rstrip("/") + site.enterprise_quota_path
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
            "Cosy-ClientType": "10",
            "User-Agent": "Qoder",
        }
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.get(url, headers=headers)
        if resp.status_code != 200:
            return None
        q = _safe_json(resp.text)
        uid = q.get("userId") if "userId" in q else q.get("user_id")
        if uid is not None and str(uid) != str(acc.get("uid") or ""):
            return None
        q_org = org_of(q).get("org_id")
        if q_org and acc.get("org_id") and q_org != acc.get("org_id"):
            return None
        return q
    except Exception:
        return None


# ---------------------------------------------------------------------------
# 插件设置（Continue with Credits 开关）
# ---------------------------------------------------------------------------

def get_qoder_settings() -> Dict[str, Any]:
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        raw = ComputeAccountsManager.get_instance().get_plugin_settings(_QODER_PLUGIN_SETTINGS_KEY)
        return {"continue_with_credits": bool(raw.get("continue_with_credits", False))}
    except Exception:
        return {"continue_with_credits": False}


def update_qoder_settings(continue_with_credits: bool) -> Dict[str, Any]:
    from backend.compute_accounts.manager import ComputeAccountsManager

    updated = ComputeAccountsManager.get_instance().update_plugin_settings(
        _QODER_PLUGIN_SETTINGS_KEY,
        {"continue_with_credits": bool(continue_with_credits)},
    )
    return {"continue_with_credits": bool(updated.get("continue_with_credits", False))}


# ---------------------------------------------------------------------------
# Qoder 算力账号适配器
# ---------------------------------------------------------------------------

class QoderAdapter(BaseAccountAdapter):
    """Qoder（国内版 / 国际版 / 团队版）统一适配器。"""

    def __init__(self, site: QoderSiteConfig) -> None:
        self.site = site
        self.provider_id = site.provider_id
        self.display_name = site.display_name
        self.sub_title = site.sub_title
        self.author = "Alibaba / Qoder"
        self.icon = site.provider_id

    def generate_auth_params(self, redirect_uri: str) -> Dict[str, Any]:
        verifier = _b64url(secrets.token_bytes(64))
        challenge = _b64url(hashlib.sha256(verifier.encode("ascii")).digest())
        nonce = str(uuid.uuid4())
        machine_id = str(uuid.uuid4())
        q = {
            "challenge": challenge,
            "challenge_method": "S256",
            "nonce": nonce,
            "machine_id": machine_id,
            "client_id": self.site.client_id,
        }
        if self.site.redirect:
            q["redirect_uri"] = self.site.redirect
        return {
            "auth_url": f"{self.site.web.rstrip('/')}/device/selectAccounts?{urlencode(q)}",
            "state": nonce,
            "code_verifier": verifier,
            "machine_id": machine_id,
        }

    async def exchange_token(
        self,
        code: str,
        redirect_uri: str,
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        raise RuntimeError("Qoder 请使用专属设备授权或 PAT 登录接口（/qoder-plugin/{provider_id}/login/start）。")

    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        acc = _lookup_account_meta(self.provider_id, refresh_token=refresh_token)
        work_acc = dict(acc) if acc else {"refresh_token": refresh_token}
        work_acc["refresh_token"] = refresh_token
        refreshed = await _renew_account_tokens(self.provider_id, self.site, work_acc, refresh_token_override=refresh_token)
        _apply_refreshed_to_account(self.provider_id, acc, refreshed)
        return refreshed

    async def fetch_user_info(self, access_token: str) -> Dict[str, Any]:
        acc = _lookup_account_meta(self.provider_id, access_token=access_token)
        site = resolve_site_for_account(self.site, acc)
        status, j, _ = await _openapi_call(site, "/api/v1/userinfo", token=access_token)
        if 200 <= status < 300 and isinstance(j, dict):
            uid = str(j.get("id") or j.get("user_id") or j.get("uid") or (acc or {}).get("uid") or "")
            email = str(j.get("email") or "")
            name = str(j.get("name") or "")
            return {
                "id": uid or f"qoder_{secrets.token_hex(6)}",
                "uid": uid,
                "email": real_email_of(email) or phone_label_of(j, email, name) or uid,
                "name": name or real_email_of(email) or uid,
            }
        return {
            "id": str((acc or {}).get("id") or f"qoder_{secrets.token_hex(6)}"),
            "email": str((acc or {}).get("email") or self.site.display_name),
            "name": str((acc or {}).get("name") or self.site.display_name),
        }

    async def _ensure_fresh_account(self, acc: Dict[str, Any]) -> Dict[str, Any]:
        exp = float(acc.get("expires_at") or 0)
        if exp > 0 and exp - time.time() <= REFRESH_LEAD_S and (acc.get("refresh_token") or acc.get("lingma") or acc.get("pat")):
            pair = await _renew_account_tokens(self.provider_id, self.site, acc)
            _apply_refreshed_to_account(self.provider_id, acc, pair)
        return acc

    async def _try_relogin_once(self, acc: Dict[str, Any], refused_token: str) -> Optional[Dict[str, Any]]:
        last_ts = _RELOGIN_STAMPS.get(refused_token)
        if last_ts and (time.time() - last_ts < RELOGIN_GAP_S):
            return None
        if not (acc.get("refresh_token") or acc.get("lingma") or acc.get("pat")):
            return None
        pair = await _renew_account_tokens(self.provider_id, self.site, acc)
        _apply_refreshed_to_account(self.provider_id, acc, pair)
        return acc

    async def _read_models_for_account(self, acc: Dict[str, Any], *, force: bool = False) -> Dict[str, Any]:
        site = resolve_site_for_account(self.site, acc)
        cache_key = _listing_cache_key(self.provider_id, acc, site)
        if not force and cache_key in _MODEL_LISTINGS_CACHE:
            return _MODEL_LISTINGS_CACHE[cache_key]

        if acc.get("lingma"):
            bundle = {
                "models": _lingma_model_catalog(),
                "off": set(),
                "free_view": False,
                "renew_missing": False,
            }
            _MODEL_LISTINGS_CACHE[cache_key] = bundle
            return bundle

        listing = await _fetch_listing_raw(site, acc)
        entries = [
            m
            for m in catalog_entries(listing, site)
            if str(m.get("key") or "").strip() not in ("", "auto", "default")
        ]
        personal = [m for m in entries if m.get("source") != "organization"] if site.enterprise_models else entries
        enabled_models = [parse_model_info(m, site) for m in entries if m.get("enable")]
        off_keys: Set[str] = set()
        served_set = _SERVED_KEYS_BY_PROVIDER.setdefault(self.provider_id, set())
        for m in personal:
            k = str(m.get("key") or "").strip()
            if k:
                served_set.add(k)
                if not m.get("enable"):
                    off_keys.add(k)
        fv = is_free_view(personal) if not site.model_scene else False
        bundle = {
            "models": enabled_models,
            "off": off_keys,
            "free_view": fv,
            "renew_missing": (not site.enterprise_models) or (len(personal) > 0 and len(personal) == len(entries)),
        }
        return bundle

    async def fetch_recommended_models(
        self,
        access_token: str,
        project_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if not access_token:
            return list(get_qoder_default_models(self.provider_id))
        acc = _lookup_account_meta(self.provider_id, access_token=access_token)
        if not acc:
            return list(get_qoder_default_models(self.provider_id))
        await self._ensure_fresh_account(acc)
        site = resolve_site_for_account(self.site, acc)
        bundle = await self._read_models_for_account(acc, force=True)

        # 若返回仅免费模型的 freeView，按 magpie 0.2.52 规则续签一次并重读目录
        tok = str(acc.get("access_token") or "")
        if bundle.get("free_view") and tok and tok not in _STILL_FREE_TOKENS:
            try:
                renewed = await self._try_relogin_once(acc, tok)
                if renewed:
                    if str(renewed.get("access_token") or "") == tok:
                        _STILL_FREE_TOKENS.add(tok)
                    else:
                        bundle = await self._read_models_for_account(renewed, force=True)
                        if bundle.get("free_view"):
                            _STILL_FREE_TOKENS.add(str(renewed.get("access_token") or ""))
            except Exception as exc:
                logger.debug("[Qoder] freeView 续签重读跳过: %s", exc)

        _MODEL_LISTINGS_CACHE[_listing_cache_key(self.provider_id, acc, site)] = bundle
        models = bundle.get("models") or []
        if not models and not site.enterprise_models:
            return list(get_qoder_default_models(self.provider_id))
        # 持久化给 manager.set_synced_models 时剥离冗余 raw_config，完整 raw_config 保留在内存缓存中
        return [
            {k: v for k, v in m.items() if k != "raw_config"}
            for m in models
        ]

    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        if not access_token:
            return list(get_qoder_default_models(self.provider_id))
        try:
            models = await self.fetch_recommended_models(access_token)
            if models:
                return models
        except Exception as exc:
            logger.debug("[Qoder] %s 拉取在线模型失败，回退静态目录: %s", self.provider_id, exc)
        return list(get_qoder_default_models(self.provider_id))

    async def test_connection(self, access_token: str) -> Dict[str, Any]:
        t0 = time.time()
        acc = _lookup_account_meta(self.provider_id, access_token=access_token)
        try:
            models = await self.fetch_recommended_models(access_token)
            latency_ms = int((time.time() - t0) * 1000)
            return {
                "ok": True,
                "latency_ms": latency_ms,
                "email": (acc or {}).get("email") or (acc or {}).get("name") or self.site.display_name,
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
        if not acc:
            return {"ok": False, "error": "未找到对应的 Qoder 账号"}
        if acc.get("lingma"):
            return {
                "ok": True,
                "fetched_at": time.time(),
                "groups": [
                    {
                        "display_name": f"{self.site.display_name} · Lingma 1.0 专属域",
                        "buckets": [
                            {
                                "bucket_id": "qoder_lingma",
                                "display_name": "企业版专属域（Lingma 1.0）",
                                "window": "credits",
                                "remaining_fraction": 1.0,
                                "percentage": 100.0,
                                "reset_time": "",
                                "reset_in": "企业托管",
                                "reset_formatted": "Lingma 1.0 专属域不提供独立配额查询",
                                "description": "登录态由本机 Qoder CN IDE 自动维护",
                            }
                        ],
                    }
                ],
            }
        try:
            await self._ensure_fresh_account(acc)
            env, used_tok, eff_site = await _fetch_usage_env_for_account(self.provider_id, self.site, acc)
            ent_q = await _fetch_enterprise_quota(eff_site, acc, used_tok) if env.get("displayMode") == "enterprise" else None
            return parse_usage_snapshot(env, eff_site, enterprise_quota=ent_q)
        except PermissionError as exc:
            msg = str(exc)
            return {
                "ok": False,
                "error_code": "AT_EXPIRED",
                "status_code": 401,
                "error": msg.replace("AT_EXPIRED: ", ""),
            }
        except Exception as exc:
            msg = str(exc)
            if msg.startswith("RATE_LIMITED:"):
                return {"ok": False, "rate_limited": True, "status_code": 429, "error": msg}
            return {"ok": False, "error": msg}

    def _has_backup_account(self, current_acc: Dict[str, Any]) -> bool:
        try:
            from backend.compute_accounts.manager import ComputeAccountsManager

            mgr = ComputeAccountsManager.get_instance()
            now = time.time()
            cur_id = current_acc.get("id")
            for a in mgr._accounts.get(self.provider_id, []):
                if a.get("id") == cur_id:
                    continue
                if a.get("enabled", True) is False:
                    continue
                if float(a.get("cooling_until") or 0) > now:
                    continue
                if a.get("access_token"):
                    return True
        except Exception:
            pass
        return False

    async def _resolve_model_for_chat(self, acc: Dict[str, Any], model_id: str) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
        site = resolve_site_for_account(self.site, acc)
        cache_key = _listing_cache_key(self.provider_id, acc, site)
        cached = _MODEL_LISTINGS_CACHE.get(cache_key)
        bundle = cached if cached else await self._read_models_for_account(acc, force=True)

        def _find(b: Dict[str, Any]) -> Optional[Dict[str, Any]]:
            for m in b.get("models") or []:
                if m.get("key") == model_id or m.get("id") == model_id:
                    return m
            return None

        found = _find(bundle)
        if not found and cached is not None:
            bundle = await self._read_models_for_account(acc, force=True)
            found = _find(bundle)

        served_set = _SERVED_KEYS_BY_PROVIDER.get(self.provider_id, set())
        tok = str(acc.get("access_token") or "")
        hidden = bool(site.enterprise_models and bundle.get("free_view") and tok not in _STILL_FREE_TOKENS)
        if not found and (model_id in (bundle.get("off") or set()) or (bundle.get("renew_missing") and (model_id in served_set or hidden))):
            if model_id in (bundle.get("off") or set()):
                try:
                    env, _, _ = await _fetch_usage_env_for_account(self.provider_id, self.site, acc)
                    spent = _spent_summary_from_env(env)
                    if spent:
                        _MODEL_LISTINGS_CACHE[cache_key] = bundle
                        return None, {
                            "type": "error",
                            "status_code": 429,
                            "error_code": "QODER_QUOTA",
                            "no_retry": True,
                            "error": f"{site.display_name} 账号积分已用尽（{spent}），模型 {model_id} 暂不可用，请等待刷新或切换 0x 免费模型。",
                        }
                except Exception:
                    pass
            try:
                renewed = await self._try_relogin_once(acc, tok)
                if renewed:
                    bundle = await self._read_models_for_account(renewed, force=True)
                    if bundle.get("free_view"):
                        _STILL_FREE_TOKENS.add(str(renewed.get("access_token") or ""))
                    found = _find(bundle)
            except PermissionError as exc:
                return None, {"type": "error", "status_code": 401, "error_code": "AT_EXPIRED", "error": str(exc)}
            except Exception:
                pass

        _MODEL_LISTINGS_CACHE[cache_key] = bundle
        if not found:
            return None, {
                "type": "error",
                "status_code": 400,
                "error_code": "QODER_MODEL_DISABLED",
                "no_retry": True,
                "error": f"{site.display_name} 当前账号未启用或不支持模型 `{model_id}`，请先点击「同步官方目录」刷新可用模型。",
            }
        return found, None

    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        acc = _lookup_account_meta(self.provider_id, access_token=access_token)
        if not acc:
            yield {
                "type": "error",
                "status_code": 401,
                "error_code": "AT_EXPIRED",
                "error": f"【{self.site.display_name}】未找到有效凭据，请先添加账号。",
            }
            return

        try:
            await self._ensure_fresh_account(acc)
        except PermissionError as exc:
            yield {"type": "error", "status_code": 401, "error_code": "AT_EXPIRED", "error": str(exc)}
            return
        except Exception as exc:
            logger.debug("[Qoder] 预刷新跳过，继续使用现有 token: %s", exc)

        site = resolve_site_for_account(self.site, acc)
        tools = kwargs.get("tools")
        valid_tools_for_parser = (
            [t for t in tools if isinstance(t, dict) and (t.get("type") == "function" or "name" in t)]
            if kwargs.get("tool_choice") != "none" and isinstance(tools, list)
            else []
        )

        # Lingma 1.0 专属域分支：支持按模型顺序回退
        if acc.get("lingma"):
            lingma_list = _lingma_model_catalog()
            want = next((m for m in lingma_list if m["key"] == model), None)
            if not want:
                yield {
                    "type": "error",
                    "status_code": 400,
                    "no_retry": True,
                    "error": f"Lingma 1.0 专属域仅支持 {', '.join(m['key'] for m in lingma_list)}",
                }
                return
            order = [want, *[m for m in lingma_list if m["key"] != model]]
            async for ev in self._stream_lingma(acc, site, order, messages, valid_tools_for_parser, kwargs):
                yield ev
            return

        try:
            model_meta, err_ev = await self._resolve_model_for_chat(acc, model)
        except PermissionError as exc:
            yield {"type": "error", "status_code": 401, "error_code": "AT_EXPIRED", "error": str(exc)}
            return
        except Exception as exc:
            yield {"type": "error", "status_code": 502, "error": f"{site.display_name} 获取模型目录失败: {exc}"}
            return

        if err_ev or not model_meta:
            yield err_ev or {"type": "error", "status_code": 400, "no_retry": True, "error": f"未知模型: {model}"}
            return

        try:
            body, task = build_qoder_body(
                messages=messages,
                model_meta=model_meta,
                site=site,
                tools=tools if isinstance(tools, list) else None,
                reasoning_effort=kwargs.get("reasoning_effort"),
                context_window=kwargs.get("context_window"),
                max_tokens=kwargs.get("max_tokens"),
                tool_choice=kwargs.get("tool_choice"),
                session_id=str(kwargs.get("session_id") or ""),
            )
        except Exception as exc:
            yield {"type": "error", "status_code": 400, "no_retry": True, "error": str(exc)}
            return

        chat_url = site.api.rstrip("/") + CHAT_PATH
        paid_confirmed = False
        relogged = False
        renamed_retry = False
        reclamped = False
        waited = 0
        transient_retries = 0
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)
        deadline = time.monotonic() + QUEUE_BUDGET_S
        task["inflight"] = int(task.get("inflight") or 0) + 1

        stream_timeout = httpx.Timeout(connect=20.0, read=QUEUE_FIRST_EVENT_TIMEOUT_S, write=60.0, pool=10.0)
        try:
            async with httpx.AsyncClient(timeout=stream_timeout, http2=False) as client:
                for sent in range(QUEUE_MAX_RECOVERIES + max_transient_retries + 4):
                    if sent > 0:
                        new_req_id = str(uuid.uuid4())
                        body["request_id"] = new_req_id
                        body["chat_record_id"] = new_req_id

                    wire = encode_body(json.dumps(body, ensure_ascii=False, separators=(",", ":")))
                    identity = _cached_chat_identity(self.provider_id, str(acc.get("uid") or ""))
                    headers = chat_headers(
                        chat_url,
                        acc,
                        wire,
                        site,
                        model_meta["key"],
                        model_meta.get("source") or "system",
                        identity=identity,
                    )
                    if paid_confirmed:
                        headers["Cosy-Paid-Confirmed"] = "true"

                    has_effective_output = False
                    attempt_had_thinking = False
                    try:
                        # 每次流式尝试建立独立 AsyncClient（禁用 h2），避免复用可能已损坏的 TLS 连接
                        async with httpx.AsyncClient(timeout=stream_timeout, http2=False) as stream_client:
                            async with stream_client.stream("POST", chat_url, headers=headers, content=wire.encode("utf-8")) as resp:
                                if resp.status_code != 200:
                                    raw_err = (await resp.aread()).decode("utf-8", errors="ignore")[: 1 << 20]
                                    f = classify_failure(resp.status_code, raw_err)
                                else:
                                    f = None
                                    splitter = QoderTextToolSplitter(valid_tools_for_parser)
                                    native_by_idx: Dict[int, Dict[str, Any]] = {}
                                    begun_native: List[Dict[str, Any]] = []
                                    emitted_any = False
                                    last_usage: Optional[Dict[str, Any]] = None
                                    pending_stream_error: Optional[Dict[str, Any]] = None

                                    async for raw_line in resp.aiter_lines():
                                        line = raw_line.strip()
                                        if not line.startswith("data:"):
                                            continue
                                        payload_str = line[5:].strip()
                                        env = _safe_json(payload_str)
                                        if not env:
                                            continue
                                        inner = env.get("body") if isinstance(env.get("body"), str) else ""
                                        sc = env.get("statusCodeValue")
                                        if sc is not None and int(sc) != 200:
                                            pending_stream_error = classify_failure(int(sc), inner or payload_str)
                                            break
                                        if inner.strip() == "[DONE]":
                                            break
                                        chunk = _safe_json(inner.strip())
                                        if not chunk:
                                            continue
                                        if not isinstance(chunk.get("choices"), list) and (
                                            chunk.get("error") or (chunk.get("code") is not None and chunk.get("message"))
                                        ):
                                            pending_stream_error = classify_failure(502, inner)
                                            break

                                        choices = chunk.get("choices") if isinstance(chunk.get("choices"), list) else []
                                        delta = choices[0].get("delta") if (choices and isinstance(choices[0], dict) and isinstance(choices[0].get("delta"), dict)) else {}

                                        rc = delta.get("reasoning_content")
                                        if isinstance(rc, str) and rc:
                                            emitted_any = True
                                            attempt_had_thinking = True
                                            yield {"type": "thinking", "content": rc}

                                        content_piece = delta.get("content")
                                        if isinstance(content_piece, str) and content_piece:
                                            for piece in splitter.feed(content_piece):
                                                if piece.get("error"):
                                                    pending_stream_error = {"status": 502, "error_code": "QODER_BAD_TOOL", "message": piece["error"]}
                                                    break
                                                if piece.get("text"):
                                                    emitted_any = True
                                                    has_effective_output = True
                                                    yield {"type": "delta", "content": piece["text"]}
                                                elif piece.get("call"):
                                                    emitted_any = True
                                                    has_effective_output = True
                                                    yield {
                                                        "type": "tool_call",
                                                        "id": "call_" + _hex_id(),
                                                        "name": piece["call"]["name"],
                                                        "arguments": piece["call"]["args"],
                                                    }
                                            if pending_stream_error:
                                                break

                                        raw_tcs = delta.get("tool_calls")
                                        if isinstance(raw_tcs, list):
                                            for tc in raw_tcs:
                                                if not isinstance(tc, dict):
                                                    continue
                                                idx_i = int(tc.get("index") or 0)
                                                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                                                t_name = str(fn.get("name") or "").strip()
                                                t_args = fn.get("arguments") if isinstance(fn.get("arguments"), str) else ""
                                                t_id = str(tc.get("id") or "").strip()
                                                if not t_id and not t_name and not t_args:
                                                    continue
                                                cur_call = native_by_idx.get(idx_i)
                                                if cur_call is None or (t_id and cur_call["id"] and t_id != cur_call["id"]):
                                                    cur_call = {"id": "", "name": "", "args": ""}
                                                    native_by_idx[idx_i] = cur_call
                                                    begun_native.append(cur_call)
                                                if t_id:
                                                    cur_call["id"] = t_id
                                                if t_name and not cur_call["name"]:
                                                    cur_call["name"] = t_name
                                                if t_args:
                                                    cur_call["args"] += t_args

                                        u = chunk.get("usage")
                                        if isinstance(u, dict):
                                            prompt_t = int(u.get("prompt_tokens") or 0)
                                            comp_t = int(u.get("completion_tokens") or 0)
                                            u_out: Dict[str, Any] = {
                                                "prompt_tokens": prompt_t,
                                                "completion_tokens": comp_t,
                                                "total_tokens": prompt_t + comp_t,
                                            }
                                            ptd = u.get("prompt_tokens_details")
                                            if isinstance(ptd, dict) and ptd.get("cached_tokens"):
                                                u_out["prompt_tokens_details"] = {"cached_tokens": int(ptd["cached_tokens"])}
                                            ctd = u.get("completion_tokens_details")
                                            if isinstance(ctd, dict) and ctd.get("reasoning_tokens"):
                                                u_out["completion_tokens_details"] = {"reasoning_tokens": int(ctd["reasoning_tokens"])}
                                            cr = _to_float_or_none(u.get("credits"))
                                            if cr is not None and cr >= 0:
                                                u_out["credits"] = round(cr, 4)
                                            elif last_usage and "credits" in last_usage:
                                                u_out["credits"] = last_usage["credits"]
                                            last_usage = u_out

                                    if pending_stream_error is not None:
                                        if emitted_any:
                                            yield {
                                                "type": "error",
                                                "status_code": pending_stream_error.get("status", 502),
                                                "error_code": pending_stream_error.get("error_code", "QODER_STREAM_ERR"),
                                                "error": pending_stream_error.get("message", "流式响应异常"),
                                            }
                                            return
                                        f = pending_stream_error
                                    else:
                                        # 冲刷残留正文/文本工具调用
                                        for piece in splitter.flush():
                                            if piece.get("error"):
                                                yield {"type": "error", "status_code": 502, "error": piece["error"]}
                                                return
                                            if piece.get("text"):
                                                emitted_any = True
                                                has_effective_output = True
                                                yield {"type": "delta", "content": piece["text"]}
                                            elif piece.get("call"):
                                                emitted_any = True
                                                has_effective_output = True
                                                yield {
                                                    "type": "tool_call",
                                                    "id": "call_" + _hex_id(),
                                                    "name": piece["call"]["name"],
                                                    "arguments": piece["call"]["args"],
                                                }

                                        # 输出聚合后的原生工具调用（丢弃从未收到 name 的幽灵调用，plugins#579）
                                        named_calls = [c for c in begun_native if c.get("name")]
                                        nameless_count = len(begun_native) - len(named_calls)
                                        if nameless_count > 0 and not emitted_any and not named_calls:
                                            if not renamed_retry:
                                                renamed_retry = True
                                                continue
                                            yield {
                                                "type": "error",
                                                "status_code": 502,
                                                "error": f"{site.display_name} 模型返回了无名称的原生工具调用，请重试。",
                                            }
                                            return
                                        for c in named_calls:
                                            emitted_any = True
                                            has_effective_output = True
                                            yield {
                                                "type": "tool_call",
                                                "id": c["id"] or ("call_" + _hex_id()),
                                                "name": c["name"],
                                                "arguments": c["args"] or "{}",
                                            }
                                        if not emitted_any and not last_usage:
                                            yield {
                                                "type": "error",
                                                "status_code": 502,
                                                "error": f"{site.display_name} 返回了空响应（未收到模型输出）。",
                                            }
                                            return
                                        task["answered"] = True
                                        if last_usage:
                                            yield {"type": "usage", "usage": last_usage}
                                        return

                    except httpx.ReadTimeout as exc:
                        err_desc = format_transport_error(exc)
                        logger.warning("[%s] stream_chat 响应超时: %s", site.display_name, err_desc)
                        yield {
                            "type": "error",
                            "status_code": 504,
                            "error_code": "QODER_TIMEOUT",
                            "no_retry": True,
                            "transient": True,
                            "error": f"{site.display_name} 响应超时（{int(QUEUE_FIRST_EVENT_TIMEOUT_S)}s 无首包输出）: {err_desc}",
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
                                "[%s] stream_chat 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/%d)",
                                site.display_name,
                                err_desc,
                                delay,
                                transient_retries,
                                max_transient_retries,
                            )
                            if attempt_had_thinking:
                                yield {"type": "thinking", "content": "\n\n"}
                            await asyncio.sleep(delay)
                            continue
                        logger.warning("[%s] stream_chat 网络/传输异常: %s", site.display_name, err_desc, exc_info=True)
                        yield build_transport_error_chunk(f"{site.display_name} 网络传输异常", exc)
                        return

                    # ── 统一处理首包/HTTP 错误 ──
                    assert f is not None

                    if f.get("lapsed") and not relogged:
                        relogged = True
                        try:
                            renewed = await self._try_relogin_once(acc, str(acc.get("access_token") or ""))
                            if renewed:
                                continue
                        except PermissionError as exc:
                            yield {"type": "error", "status_code": 401, "error_code": "AT_EXPIRED", "error": str(exc)}
                            return
                        except Exception:
                            pass

                    if f.get("paid_confirm") and not paid_confirmed:
                        if site.paid_continue and get_qoder_settings().get("continue_with_credits"):
                            paid_confirmed = True
                            continue
                        if site.paid_continue:
                            f["message"] = (
                                f"{f['message']}（可在 Qoder 算力账号面板开启「额度用完后使用 Credits 继续」开关以自动确认扣费）"
                            )

                    cap_val = f.get("max_tokens_cap")
                    if not reclamped and isinstance(cap_val, int) and cap_val > 0 and body["parameters"]["max_tokens"] > cap_val:
                        _LEARNED_OUTPUT_CAPS[model_meta["key"]] = cap_val
                        body["parameters"]["max_tokens"] = cap_val
                        reclamped = True
                        continue

                    if f.get("queue") is not None:
                        lease_key = json.dumps([body["request_set_id"], model_meta["key"]])
                        task.setdefault("leases", {}).setdefault(
                            lease_key,
                            {
                                "api": site.api,
                                "cred": dict(acc),
                                "site": site,
                                "request_set_id": body["request_set_id"],
                                "model_key": model_meta["key"],
                                "began": time.time(),
                            },
                        )
                        if self._has_backup_account(acc):
                            _schedule_release_task_leases(task, lease_key)
                            yield {
                                "type": "error",
                                "status_code": 503,
                                "error_code": "QODER_QUEUED",
                                "no_retry": True,
                                "error": f["message"],
                            }
                            return
                        if waited >= QUEUE_MAX_RECOVERIES:
                            _schedule_release_task_leases(task, lease_key)
                            yield {
                                "type": "error",
                                "status_code": 503,
                                "error_code": "QODER_QUEUED",
                                "no_retry": True,
                                "error": f"{f['message']}（排队多次重发仍被队列拦截，请稍后重试或切换模型）",
                            }
                            return
                        ready, stuck = await _wait_in_queue(
                            client,
                            site,
                            acc,
                            {
                                "request_set_id": body["request_set_id"],
                                "request_id": body["request_id"],
                                "session_id": body["session_id"],
                                "model_key": model_meta["key"],
                                "queue_type": str((f["queue"] or {}).get("queueType") or ""),
                            },
                            f["queue"],
                            deadline,
                        )
                        if not ready:
                            _schedule_release_task_leases(task, lease_key)
                            extra_msg = "（队列长时间未前进且前方无人，已中止等待）" if stuck else ""
                            yield {
                                "type": "error",
                                "status_code": 503,
                                "error_code": "QODER_QUEUED",
                                "no_retry": True,
                                "error": f"{f['message']}{extra_msg}",
                            }
                            return
                        waited += 1
                        continue

                    err_payload: Dict[str, Any] = {
                        "type": "error",
                        "status_code": f.get("status", 502),
                        "error_code": f.get("error_code", "QODER_ERROR"),
                        "error": f["message"],
                    }
                    if f.get("no_retry") or f.get("status") in (400, 429):
                        err_payload["no_retry"] = True
                    yield err_payload
                    return
        finally:
            task["inflight"] = max(0, int(task.get("inflight") or 1) - 1)
            if task["inflight"] == 0 and task.get("ended"):
                _schedule_release_task_leases(task)

    async def _stream_lingma(
        self,
        acc: Dict[str, Any],
        site: QoderSiteConfig,
        model_order: List[Dict[str, Any]],
        messages: List[Dict[str, Any]],
        valid_tools_for_parser: List[Dict[str, Any]],
        kwargs: Dict[str, Any],
    ) -> AsyncGenerator[Dict[str, Any], None]:
        chat_url = site.api.rstrip("/") + CHAT_PATH
        relogged = False
        idx = 0
        transient_retries = 0
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)
        stream_timeout = httpx.Timeout(connect=20.0, read=120.0, write=60.0, pool=10.0)
        while idx < len(model_order):
            m_meta = model_order[idx]
            body, task = build_qoder_body(
                messages=messages,
                model_meta=m_meta,
                site=site,
                tools=kwargs.get("tools") if isinstance(kwargs.get("tools"), list) else None,
                reasoning_effort=kwargs.get("reasoning_effort"),
                max_tokens=kwargs.get("max_tokens"),
                tool_choice=kwargs.get("tool_choice"),
                session_id=str(kwargs.get("session_id") or ""),
            )
            wire = encode_body(json.dumps(body, ensure_ascii=False, separators=(",", ":")))
            headers = lingma_headers(chat_url, acc, wire, site)
            has_effective_output = False
            attempt_had_thinking = False
            try:
                async with httpx.AsyncClient(timeout=stream_timeout, http2=False) as client:
                    async with client.stream("POST", chat_url, headers=headers, content=wire.encode("utf-8")) as resp:
                        if resp.status_code != 200:
                            raw_err = (await resp.aread()).decode("utf-8", errors="ignore")[: 1 << 20]
                            f = classify_failure(resp.status_code, raw_err)
                        else:
                            f = None
                            splitter = QoderTextToolSplitter(valid_tools_for_parser)
                            emitted = False
                            last_usage: Optional[Dict[str, Any]] = None
                            async for raw_line in resp.aiter_lines():
                                line = raw_line.strip()
                                if not line.startswith("data:"):
                                    continue
                                env = _safe_json(line[5:].strip())
                                inner = env.get("body") if isinstance(env.get("body"), str) else ""
                                if env.get("statusCodeValue") is not None and int(env["statusCodeValue"]) != 200:
                                    f = classify_failure(int(env["statusCodeValue"]), inner or line[5:])
                                    break
                                if inner.strip() == "[DONE]":
                                    break
                                chunk = _safe_json(inner.strip())
                                if not chunk:
                                    continue
                                if not isinstance(chunk.get("choices"), list) and (chunk.get("error") or chunk.get("message")):
                                    f = classify_failure(502, inner)
                                    break
                                delta = (chunk.get("choices") or [{}])[0].get("delta") or {}
                                if isinstance(delta.get("reasoning_content"), str) and delta["reasoning_content"]:
                                    emitted = True
                                    attempt_had_thinking = True
                                    yield {"type": "thinking", "content": delta["reasoning_content"]}
                                if isinstance(delta.get("content"), str) and delta["content"]:
                                    for piece in splitter.feed(delta["content"]):
                                        if piece.get("text"):
                                            emitted = True
                                            has_effective_output = True
                                            yield {"type": "delta", "content": piece["text"]}
                                        elif piece.get("call"):
                                            emitted = True
                                            has_effective_output = True
                                            yield {
                                                "type": "tool_call",
                                                "id": "call_" + _hex_id(),
                                                "name": piece["call"]["name"],
                                                "arguments": piece["call"]["args"],
                                            }
                                if isinstance(chunk.get("usage"), dict):
                                    u = chunk["usage"]
                                    last_usage = {
                                        "prompt_tokens": int(u.get("prompt_tokens") or 0),
                                        "completion_tokens": int(u.get("completion_tokens") or 0),
                                        "total_tokens": int(u.get("prompt_tokens") or 0) + int(u.get("completion_tokens") or 0),
                                    }
                            if f is None:
                                for piece in splitter.flush():
                                    if piece.get("text"):
                                        emitted = True
                                        has_effective_output = True
                                        yield {"type": "delta", "content": piece["text"]}
                                    elif piece.get("call"):
                                        emitted = True
                                        has_effective_output = True
                                        yield {
                                            "type": "tool_call",
                                            "id": "call_" + _hex_id(),
                                            "name": piece["call"]["name"],
                                            "arguments": piece["call"]["args"],
                                        }
                                if emitted or last_usage:
                                    task["answered"] = True
                                    if last_usage:
                                        yield {"type": "usage", "usage": last_usage}
                                    return
                                f = {"status": 502, "message": "Lingma 1.0 返回空响应"}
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
                        "[Lingma] stream_chat 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/%d)",
                        err_desc,
                        delay,
                        transient_retries,
                        max_transient_retries,
                    )
                    if attempt_had_thinking:
                        yield {"type": "thinking", "content": "\n\n"}
                    await asyncio.sleep(delay)
                    continue
                logger.warning("[Lingma] stream_chat 网络/传输异常: %s", err_desc, exc_info=True)
                yield build_transport_error_chunk("Lingma 1.0 网络传输异常", exc)
                return

            if f and (f.get("lapsed") or _LINGMA_LAPSED_RE.search(f.get("message", ""))) and not relogged:
                relogged = True
                try:
                    renewed = await self._try_relogin_once(acc, str(acc.get("access_token") or ""))
                    if renewed:
                        continue
                except Exception as exc:
                    yield {"type": "error", "status_code": 401, "error_code": "AT_EXPIRED", "error": str(exc)}
                    return
            if f and _LINGMA_NOT_HERE_RE.search(f.get("message", "")) and idx + 1 < len(model_order):
                idx += 1
                transient_retries = 0
                continue
            yield {
                "type": "error",
                "status_code": (f or {}).get("status", 502),
                "error": (f or {}).get("message", "Lingma 1.0 调用失败"),
            }
            return


# ---------------------------------------------------------------------------
# 登录流程（PKCE 设备轮询 / PAT 导入 / 企业 VPC & 专属域）
# ---------------------------------------------------------------------------

def _build_account_record(
    *,
    site: QoderSiteConfig,
    uid: str,
    email: str,
    name: str,
    user_obj: Optional[Dict[str, Any]],
    access_token: str,
    refresh_token: str,
    expires_at: float,
    machine_id: str,
    device_token: str = "",
    device_refresh: str = "",
    device_chat: bool = False,
    pat_auth: bool = False,
    pat: str = "",
    dedicated_api: str = "",
    lingma: bool = False,
    label_override: str = "",
) -> Dict[str, Any]:
    team = team_of(site, user_obj)
    org_lbl = team.get("org_label") or ""
    org_tag = f" ({org_lbl})" if org_lbl else ""
    base_ident = real_email_of(email) or phone_label_of(user_obj, email, name) or uid
    vpc_sfx = f" ({site.vpc})" if site.vpc else ""
    account_email = f"{base_ident}{vpc_sfx}{org_tag}"

    id_parts = [uid]
    if site.dedicated:
        id_parts.append(f"dedicated:{site.dedicated}")
    elif site.vpc:
        id_parts.append(f"vpc:{site.vpc}")
    if site.org_label and team.get("org_id"):
        id_parts.append(f"org:{team['org_id']}")
    acc_id = "::".join(id_parts)

    card = card_name_of(site, user_obj, email, name)
    display_name = label_override.strip() or card or name or account_email

    domain_bits = [site.dedicated or (f"{site.vpc}.{site.vpc_domain}" if site.vpc and site.vpc_domain else site.web_domain)]
    if lingma:
        domain_bits.append("Lingma 1.0")
    elif pat_auth:
        domain_bits.append("PAT")
    elif device_chat:
        domain_bits.append("Device")
    if team.get("org_name"):
        domain_bits.append(team["org_name"])

    rec: Dict[str, Any] = {
        "id": acc_id,
        "uid": uid,
        "email": account_email,
        "name": display_name,
        "auth_type": "lingma" if lingma else ("pat" if pat_auth else "oauth"),
        "domain": " · ".join(b for b in domain_bits if b),
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_at": expires_at,
        "machine_id": machine_id,
        "device_token": device_token,
        "device_refresh": device_refresh,
        "device_chat": device_chat,
        "pat_auth": pat_auth,
        "pat": pat,
        "enabled": True,
    }
    if team.get("org_id"):
        rec["org_id"] = team["org_id"]
    if team.get("org_name"):
        rec["org_name"] = team["org_name"]
    if site.vpc and not site.dedicated:
        rec["vpc"] = site.vpc
    if site.dedicated:
        rec["dedicated"] = site.dedicated
        if dedicated_api:
            rec["dedicated_api"] = dedicated_api
    if lingma:
        rec["lingma"] = True
    return rec


async def _save_account_and_sync_models(provider_id: str, acc_info: Dict[str, Any]) -> Dict[str, Any]:
    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    saved = mgr.add_or_update_account(provider_id, acc_info)
    try:
        adapter = mgr.get_adapter(provider_id)
        if adapter and hasattr(adapter, "fetch_recommended_models"):
            live_models = await adapter.fetch_recommended_models(saved["access_token"])
            if live_models:
                mgr.set_synced_models(provider_id, live_models)
    except Exception as exc:
        logger.debug("[Qoder] 登录后自动同步模型跳过: %s", exc)
    return saved


async def _poll_device_sign_in_task(login_id: str) -> None:
    entry = _PENDING_QODER_LOGINS.get(login_id)
    if not entry:
        return
    provider_id: str = entry["provider_id"]
    site: QoderSiteConfig = entry["site"]
    nonce: str = entry["nonce"]
    verifier: str = entry["verifier"]
    machine_id: str = entry["machine_id"]
    dedicated_api: str = entry.get("dedicated_api") or ""
    deadline = float(entry["created_at"]) + SIGN_IN_TIMEOUT_S

    try:
        dt: Optional[Dict[str, Any]] = None
        while time.time() < deadline and entry.get("status") == "pending":
            try:
                status, j, _ = await _openapi_call(
                    site,
                    "/api/v1/deviceToken/poll",
                    query={"nonce": nonce, "verifier": verifier, "challenge_method": "S256"},
                )
                if status == 200 and isinstance(j, dict) and str(j.get("token") or "").strip():
                    dt = j
                    break
            except asyncio.CancelledError:
                entry["status"] = "cancelled"
                return
            except Exception:
                pass
            await asyncio.sleep(2.0)

        if entry.get("status") != "pending":
            return
        if not dt:
            entry["status"] = "timeout"
            entry["error"] = f"{site.display_name} 授权超时，请重新发起登录。"
            return

        entry["status"] = "exchanging"
        dev_tok = str(dt.get("token") or "").strip()
        dev_ref = str(dt.get("refresh_token") or "").strip()

        jr_status, jr_json, jr_text = await _openapi_call(
            site,
            "/api/v1/me/jobToken",
            method="POST",
            token=dev_tok,
            body={"clientId": site.client_id},
        )
        device_chat = False
        if jr_status == 200 and isinstance(jr_json, dict):
            chat_tok = str(jr_json.get("token") or "").strip()
            if not chat_tok:
                raise RuntimeError(f"{site.display_name} jobToken 返回空令牌")
            chat_ref = str(jr_json.get("refresh_token") or "").strip()
            expires_at = _job_expires_at_s(jr_json)
        elif site.device_chat and 400 <= jr_status < 500:
            chat_tok = dev_tok
            chat_ref = dev_ref
            expires_at = _device_expires_at_s(dt)
            device_chat = True
        else:
            raise RuntimeError(f"{site.display_name} 获取 jobToken 失败 (HTTP {jr_status}): {jr_text[:240]}")

        email = ""
        name = ""
        uid = str(dt.get("user_id") or "").strip()
        user_obj: Optional[Dict[str, Any]] = None
        try:
            ui_s, ui_j, _ = await _openapi_call(site, "/api/v1/userinfo", token=dev_tok)
            if 200 <= ui_s < 300 and isinstance(ui_j, dict):
                user_obj = ui_j
                email = str(ui_j.get("email") or "")
                name = str(ui_j.get("name") or "")
                if not uid:
                    uid = str(ui_j.get("id") or ui_j.get("user_id") or ui_j.get("uid") or "").strip()
        except Exception:
            pass
        if not uid:
            raise RuntimeError(f"{site.display_name} 授权完成但未能获取账号 UID")

        acc_info = _build_account_record(
            site=site,
            uid=uid,
            email=email,
            name=name or str(dt.get("user_name") or ""),
            user_obj=user_obj,
            access_token=chat_tok,
            refresh_token=chat_ref,
            expires_at=expires_at,
            machine_id=machine_id,
            device_token=dev_tok,
            device_refresh=dev_ref,
            device_chat=device_chat,
            dedicated_api=dedicated_api,
        )
        saved = await _save_account_and_sync_models(provider_id, acc_info)
        entry["status"] = "success"
        entry["account"] = {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")}
    except asyncio.CancelledError:
        entry["status"] = "cancelled"
    except Exception as exc:
        logger.warning("[Qoder] 设备授权流程异常: %s", exc)
        entry["status"] = "error"
        entry["error"] = str(exc)


async def start_qoder_login(
    provider_id: str,
    *,
    mode: str = "standard",
    vpc_input: str = "",
    dedicated_input: str = "",
) -> Dict[str, Any]:
    base_site = QODER_SITES.get(provider_id)
    if not base_site:
        raise ValueError(f"未知 Qoder 站点: {provider_id}")

    now = time.time()
    for stale_id, stale in list(_PENDING_QODER_LOGINS.items()):
        if now - float(stale.get("created_at") or 0) > SIGN_IN_RETENTION_S:
            t = stale.get("task")
            if isinstance(t, asyncio.Task) and not t.done():
                t.cancel()
            _PENDING_QODER_LOGINS.pop(stale_id, None)

    eff_site = base_site
    dedicated_api = ""

    if mode == "vpc":
        if not base_site.vpc_domain:
            raise ValueError(f"{base_site.display_name} 不支持企业 VPC 模式")
        vs = vpc_site(base_site, vpc_input)
        if not vs:
            raise ValueError(f"无效的企业 VPC 实例名或地址（示例: acme 或 acme.{base_site.vpc_domain}）")
        eff_site = vs
    elif mode == "dedicated":
        if not base_site.vpc_domain:
            raise ValueError(f"{base_site.display_name} 不支持企业版专属域模式")
        origin = dedicated_origin(dedicated_input)
        if not origin:
            raise ValueError("无效的企业版专属域地址（请输入域名或 https:// 地址，例如 your-corp.rdc.aliyuncs.com）")
        probe_status = await _dedicated_probe(origin)
        if probe_status is None:
            raise RuntimeError(f"无法连接专属域 {origin} ({DEDICATED_VERSION_PATH})，请检查域名与网络")
        if probe_status == 404:
            # Lingma 1.0 专属域：直接读取本机 Qoder CN IDE 缓存
            ls = lingma_site(base_site, origin)
            assert ls is not None
            got = await read_lingma_cache(ls)
            if got.get("expires_at") and float(got["expires_at"]) - time.time() <= REFRESH_LEAD_S:
                raise RuntimeError(
                    f"本机 Qoder CN IDE 中的专属域登录态（{got.get('email') or got.get('uid')}）已过期，请先打开 Qoder CN IDE 刷新登录"
                )
            acc_info = _build_account_record(
                site=ls,
                uid=got["uid"],
                email=got["email"],
                name=got["name"],
                user_obj={"organization_id": got.get("org_id")} if got.get("org_id") else None,
                access_token=got["access_token"],
                refresh_token="",
                expires_at=float(got.get("expires_at") or (time.time() + DAY_S)),
                machine_id=got["machine_id"],
                lingma=True,
            )
            saved = await _save_account_and_sync_models(provider_id, acc_info)
            return {
                "ok": True,
                "completed": True,
                "mode": "lingma",
                "message": f"检测到通义灵码 Lingma 1.0 专属域，已直接导入本机 Qoder CN IDE 账号（{saved.get('name') or saved.get('email')}）",
                "account": {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")},
            }
        gw = dedicated_host(origin, "-gateway")
        if gw != origin and (await _dedicated_probe(gw)) is None:
            dedicated_api = origin
        ds = dedicated_site(base_site, origin, dedicated_api)
        assert ds is not None
        eff_site = ds

    adapter = QoderAdapter(eff_site)
    auth_params = adapter.generate_auth_params("")
    login_id = secrets.token_urlsafe(24)
    entry: Dict[str, Any] = {
        "provider_id": provider_id,
        "site": eff_site,
        "nonce": auth_params["state"],
        "verifier": auth_params["code_verifier"],
        "machine_id": auth_params["machine_id"],
        "dedicated_api": dedicated_api,
        "status": "pending",
        "created_at": now,
    }
    _PENDING_QODER_LOGINS[login_id] = entry
    entry["task"] = asyncio.create_task(_poll_device_sign_in_task(login_id))
    return {
        "ok": True,
        "completed": False,
        "login_id": login_id,
        "auth_url": auth_params["auth_url"],
        "expires_in": int(SIGN_IN_TIMEOUT_S),
    }


def poll_qoder_login(login_id: str) -> Dict[str, Any]:
    entry = _PENDING_QODER_LOGINS.get(login_id)
    if not entry:
        raise KeyError("登录会话已失效，请重新发起授权")
    if time.time() - float(entry.get("created_at") or 0) > SIGN_IN_TIMEOUT_S and entry.get("status") == "pending":
        entry["status"] = "timeout"
        t = entry.get("task")
        if isinstance(t, asyncio.Task) and not t.done():
            t.cancel()
    return {
        "ok": True,
        "status": entry["status"],
        "error": entry.get("error"),
        "account": entry.get("account"),
    }


def cancel_qoder_login(login_id: str) -> Dict[str, Any]:
    entry = _PENDING_QODER_LOGINS.get(login_id)
    if entry:
        if entry.get("status") == "pending":
            entry["status"] = "cancelled"
        t = entry.get("task")
        if isinstance(t, asyncio.Task) and not t.done():
            t.cancel()
    return {"ok": True}


async def import_qoder_pat(provider_id: str, pat: str, label: str = "") -> Dict[str, Any]:
    site = QODER_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 Qoder 站点: {provider_id}")
    raw_pat = str(pat or "").strip()
    if not raw_pat.startswith("pt-"):
        raise ValueError("PAT 必须以 pt- 开头（可在 Qoder 账号设置 → Integrations 页面生成）")
    ex = await _exchange_pat_http(site, raw_pat)
    acc_info = _build_account_record(
        site=site,
        uid=ex["uid"],
        email=ex["email"],
        name=ex["name"],
        user_obj=ex.get("user"),
        access_token=ex["access_token"],
        refresh_token=ex["refresh_token"],
        expires_at=ex["expires_at"],
        machine_id=str(uuid.uuid4()),
        pat_auth=True,
        pat=raw_pat,
        label_override=label,
    )
    saved = await _save_account_and_sync_models(provider_id, acc_info)
    return {
        "ok": True,
        "account": {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")},
    }


# ---------------------------------------------------------------------------
# 每日签到（/sash/api/v1/me/campaigns + POST .../claim）
# ---------------------------------------------------------------------------

async def checkin_qoder_account(provider_id: str, account_id: Optional[str] = None) -> Dict[str, Any]:
    base_site = QODER_SITES.get(provider_id)
    if not base_site:
        raise ValueError(f"未知 Qoder 站点: {provider_id}")

    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    accs = list(mgr._accounts.get(provider_id, []))
    target: Optional[Dict[str, Any]] = None
    if account_id:
        target = next((a for a in accs if a.get("id") == account_id), None)
    else:
        target = next((a for a in accs if a.get("enabled", True)), None) or (accs[0] if accs else None)
    if not target:
        raise KeyError(f"未找到可签到的 {base_site.display_name} 账号")
    if target.get("lingma"):
        return {"ok": False, "status": "inactive", "message": "Lingma 1.0 专属域账号不支持每日签到活动。"}

    adapter = mgr.get_adapter(provider_id)
    if isinstance(adapter, QoderAdapter):
        try:
            await adapter._ensure_fresh_account(target)
        except Exception as exc:
            return {"ok": False, "status": "auth_expired", "message": f"登录态已失效，请重新授权: {exc}"}

    eff_site = resolve_site_for_account(base_site, target)
    spec = _QODER_RUNTIMES.get(provider_id, _QODER_RUNTIMES["qoder"])
    uid = str(target.get("uid") or "")

    async def _is_on_free_plan() -> bool:
        if not eff_site.free_credits_who:
            return False
        try:
            env, _, _ = await _fetch_usage_env_for_account(provider_id, base_site, target)
            return _is_free_plan_env(env)
        except Exception:
            return False

    def _free_plan_msg() -> str:
        return (
            f"当前账号为 {eff_site.display_name} 免费版（Free），官方自 2026-11-19 起仅向"
            f"{eff_site.free_credits_who}开放每日签到赠分（{eff_site.free_credits_page}）。"
        )

    machine_headers: Dict[str, str] = {}
    unread_err: Optional[Exception] = None
    try:
        machine_headers = await _read_campaign_machine_headers(provider_id, uid)
    except RuntimeMissingError as exc:
        if spec.required:
            if await _is_on_free_plan():
                return {"ok": False, "status": "ineligible", "message": _free_plan_msg()}
            return {"ok": False, "status": "ineligible", "message": str(exc)}
        unread_err = exc
    except Exception as exc:
        if spec.required:
            if await _is_on_free_plan():
                return {"ok": False, "status": "ineligible", "message": _free_plan_msg()}
            return {"ok": False, "status": "failed", "message": str(exc)}
        unread_err = exc

    pat_only = bool(target.get("pat_auth") and not target.get("device_token"))
    active_tok = str(target.get("access_token") if pat_only else (target.get("device_token") or target.get("access_token") or "")).strip()
    if not active_tok:
        return {"ok": False, "status": "auth_expired", "message": "账号凭证缺失，请重新授权。"}

    campaigns_url = eff_site.openapi.rstrip("/") + CAMPAIGNS_PATH

    async def _campaign_call(client: httpx.AsyncClient, method: str, url: str) -> httpx.Response:
        nonlocal active_tok
        hdrs = {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {active_tok}",
            "Cosy-ClientType": "10",
            "User-Agent": "Qoder",
            **machine_headers,
        }
        resp = await client.request(method, url, headers=hdrs, content=(b"{}" if method == "POST" else None))
        if not pat_only and resp.status_code in (401, 403) and target.get("device_refresh"):
            active_tok = await _rotate_device_token_for_account(provider_id, base_site, target)
            hdrs["Authorization"] = f"Bearer {active_tok}"
            resp = await client.request(method, url, headers=hdrs, content=(b"{}" if method == "POST" else None))
        return resp

    async with httpx.AsyncClient(timeout=20.0) as client:
        try:
            list_resp = await _campaign_call(client, "GET", campaigns_url)
        except Exception as exc:
            return {"ok": False, "status": "error", "message": f"签到活动查询失败: {exc}"}

        if list_resp.status_code in (401, 403):
            return {"ok": False, "status": "auth_expired", "message": "签到鉴权失败，请重新授权。"}
        if list_resp.status_code != 200:
            return {"ok": False, "status": "failed", "message": f"签到活动查询异常 (HTTP {list_resp.status_code})"}

        list_json = _safe_json(list_resp.text)
        raw_camps = list_json.get("campaigns") if isinstance(list_json.get("campaigns"), list) else []
        daily = [c for c in raw_camps if isinstance(c, dict) and c.get("actionType") == "CLAIM_BENEFIT"]
        now_s = time.time()

        def _active(c: Dict[str, Any]) -> bool:
            st = _when_said_s(c.get("startAt"))
            en = _when_said_s(c.get("endAt"))
            return (st == 0 or st <= now_s) and (en == 0 or now_s < en)

        claimable = next((c for c in daily if c.get("claimStatus") == "CLAIMABLE" and c.get("campaignId")), None)
        if not claimable:
            done = next((c for c in daily if c.get("claimStatus") == "CLAIMED" and _active(c)), None)
            if done:
                amt = _to_float_or_none((done.get("benefit") or {}).get("amount")) or 0.0
                amt_txt = f"（今日 +{amt:g} credits）" if amt > 0 else ""
                return {
                    "ok": True,
                    "already_checked_in": True,
                    "status": "already_checked",
                    "credit": amt,
                    "message": f"今日已完成签到{amt_txt}",
                }
            if daily:
                if any(_when_said_s(c.get("startAt")) > now_s for c in daily):
                    return {"ok": False, "status": "failed", "message": "今日签到窗口尚未开启（通常为北京时间 10:00 开启）"}
                if await _is_on_free_plan():
                    return {"ok": False, "status": "ineligible", "message": _free_plan_msg()}
                return {"ok": False, "status": "failed", "message": "当前暂无可领取的每日签到积分，请稍后再试"}
            if await _is_on_free_plan():
                return {"ok": False, "status": "ineligible", "message": _free_plan_msg()}
            if isinstance(unread_err, RuntimeMissingError):
                return {"ok": False, "status": "ineligible", "message": str(unread_err)}
            if unread_err is not None:
                return {"ok": False, "status": "failed", "message": str(unread_err)}
            return {
                "ok": False,
                "status": "inactive",
                "message": f"{eff_site.display_name} 暂未向当前设备开放每日签到活动（如官方桌面端可见，请直接在桌面端领取）。",
            }

        cid = quote(str(claimable["campaignId"]), safe="")
        try:
            claim_resp = await _campaign_call(client, "POST", f"{campaigns_url}/{cid}/claim")
        except Exception as exc:
            return {"ok": False, "status": "error", "message": f"提交签到领取失败: {exc}"}

        if claim_resp.status_code != 200:
            return {"ok": False, "status": "failed", "message": f"签到领取失败 (HTTP {claim_resp.status_code})"}

        claim_json = _safe_json(claim_resp.text)
        data_sub = claim_json.get("data") if isinstance(claim_json.get("data"), dict) else claim_json
        said_status = str(data_sub.get("status") or "")
        if said_status != "CLAIMED":
            return {"ok": False, "status": "failed", "message": f"签到返回状态异常: {said_status or 'unknown'}"}

        amt = (
            _to_float_or_none((data_sub.get("benefit") or {}).get("amount"))
            or _to_float_or_none((claimable.get("benefit") or {}).get("amount"))
            or 0.0
        )
        refreshed_quota = None
        try:
            refreshed_quota = await mgr.get_account_quota(provider_id, str(target.get("id") or ""), force_refresh=True)
        except Exception:
            pass
        amt_txt = f"获得 {amt:g} credits" if amt > 0 else "积分已到账"
        return {
            "ok": True,
            "already_checked_in": False,
            "status": "success",
            "credit": amt,
            "message": f"签到成功！{amt_txt}",
            "quota": refreshed_quota,
        }


# ---------------------------------------------------------------------------
# 插件注册钩子（供 ComputeAccountsManager / models_provider / router 可选调用）
# ---------------------------------------------------------------------------

def register_qoder_adapters(manager: Any) -> None:
    if not is_qoder_enabled():
        return
    for pid, site in QODER_SITES.items():
        manager._adapters[pid] = QoderAdapter(site)
        manager._accounts.setdefault(pid, [])
        manager._active_index.setdefault(pid, 0)


def get_qoder_default_models(provider_id: str) -> List[Dict[str, Any]]:
    if not is_qoder_enabled():
        return []
    if provider_id == "qoder":
        return list(QODER_GLOBAL_FALLBACK_MODELS)
    if provider_id in ("qoder-cn", "qoder-team"):
        return list(QODER_CN_FALLBACK_MODELS)
    return []


def get_qoder_overview_entries(manager: Any) -> List[Dict[str, Any]]:
    if not is_qoder_enabled():
        return []
    out: List[Dict[str, Any]] = []
    for pid, site in QODER_SITES.items():
        accs = manager._accounts.get(pid, [])
        models = manager.get_active_models(pid) or get_qoder_default_models(pid)
        out.append(
            {
                "id": pid,
                "display_name": site.display_name,
                "sub_title": site.sub_title,
                "author": "Alibaba / Qoder",
                "status": "configured" if accs else "unconfigured",
                "account_count": len(accs),
                "model_count": len(models),
                "icon": pid,
                "can_add": True,
            }
        )
    return out


def get_qoder_pro_providers(manager: Any) -> List[Dict[str, Any]]:
    if not is_qoder_enabled():
        return []
    providers: List[Dict[str, Any]] = []
    for pid, site in QODER_SITES.items():
        accs = manager.list_accounts(pid)
        if not accs:
            continue
        enabled_models = manager.get_enabled_models(pid)
        active_models = manager.get_active_models(pid) or get_qoder_default_models(pid)
        model_entries: List[Dict[str, Any]] = []
        for m in active_models:
            mid = m.get("id")
            if not mid or (enabled_models is not None and mid not in enabled_models):
                continue
            m_entry: Dict[str, Any] = {
                "id": mid,
                "name": m.get("name", mid),
                "tags": list(m.get("tags") or ["function_calling"]),
                "icon": "⚡",
                "added_by_user": False,
                "context_length": m.get("context_window", 180_000),
                "context_length_source": "configured",
                "context_window": m.get("context_window", 180_000),
                "vision": m.get("vision", False),
                "tools": m.get("tools", True),
                "provider": pid,
                "pricing": None,
            }
            for bkey in ("multiplier", "original_multiplier", "billing_status", "billing_status_note"):
                if m.get(bkey) is not None:
                    m_entry[bkey] = m[bkey]
            efforts = m.get("efforts") or m.get("reasoning_efforts")
            if isinstance(efforts, list) and efforts:
                m_entry["reasoning_efforts"] = [str(e) for e in efforts if e]
            if m.get("default_effort"):
                m_entry["default_reasoning_effort"] = str(m["default_effort"])
            wins = sorted({int(w) for w in (m.get("windows") or []) if isinstance(w, int) and w > 0})
            if len(wins) >= 2:
                m_entry["context_windows"] = wins
                if m.get("default_window"):
                    m_entry["default_context_window"] = int(m["default_window"])
            model_entries.append(m_entry)

        providers.append(
            {
                "id": pid,
                "name": site.display_name,
                "display_name": f"{site.display_name} (算力账号池)",
                "base_url": site.api,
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
                "homepage": site.web,
                "api_key_url": "",
                "has_api_key": True,
                "models": model_entries,
            }
        )
    return providers


class _QoderLoginStartBody(BaseModel):
    mode: str = "standard"  # standard | vpc | dedicated
    vpc_instance: str = ""
    dedicated_domain: str = ""


class _QoderImportPatBody(BaseModel):
    pat: str
    label: str = ""


class _QoderSettingsBody(BaseModel):
    continue_with_credits: bool = False


def register_qoder_routes(router: APIRouter) -> None:
    """把 Qoder 专属端点挂到 compute_accounts router；禁用时不注册路由。"""
    if not is_qoder_enabled():
        return

    @router.get("/qoder-plugin/status")
    async def qoder_plugin_status():
        return {
            "ok": True,
            "enabled": is_qoder_enabled(),
            "sites": [
                {
                    "id": s.provider_id,
                    "display_name": s.display_name,
                    "web": s.web,
                    "supports_vpc": bool(s.vpc_domain),
                    "supports_paid_continue": s.paid_continue,
                }
                for s in QODER_SITES.values()
            ],
        }

    @router.get("/qoder-plugin/settings")
    async def qoder_get_settings():
        return {"ok": True, **get_qoder_settings()}

    @router.put("/qoder-plugin/settings")
    async def qoder_put_settings(body: _QoderSettingsBody):
        return {"ok": True, **update_qoder_settings(body.continue_with_credits)}

    @router.post("/qoder-plugin/{provider_id}/login/start")
    async def qoder_login_start(provider_id: str, body: Optional[_QoderLoginStartBody] = None):
        req = body or _QoderLoginStartBody()
        try:
            return await start_qoder_login(
                provider_id,
                mode=req.mode,
                vpc_input=req.vpc_instance,
                dedicated_input=req.dedicated_domain,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @router.get("/qoder-plugin/login/poll/{login_id}")
    async def qoder_login_poll(login_id: str):
        try:
            return poll_qoder_login(login_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    @router.post("/qoder-plugin/login/cancel/{login_id}")
    async def qoder_login_cancel(login_id: str):
        return cancel_qoder_login(login_id)

    @router.post("/qoder-plugin/{provider_id}/import-pat")
    async def qoder_import_pat_endpoint(provider_id: str, body: _QoderImportPatBody):
        try:
            return await import_qoder_pat(provider_id, body.pat, body.label)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @router.post("/qoder-plugin/{provider_id}/checkin")
    async def qoder_checkin_endpoint(provider_id: str, account_id: Optional[str] = None):
        try:
            return await checkin_qoder_account(provider_id, account_id)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc))
