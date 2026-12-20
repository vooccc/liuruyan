"""WorkBuddy (国服 + 国际版) 可插拔算力账号插件。

设计原则（低耦合 / 可随时拆除）：
1. 本文件完全自包含：适配器、OAuth 设备轮询登录、本机 .info/API Key 导入、
   Token 刷新、/v3/config 动态模型同步、积分余额查询、OpenAI/Anthropic 双流式推理、
   FASTAPI 子路由及禁用开关全部集中在此单模块。
2. 外部仅通过极薄的可选钩子接入；设环境变量 `LIURUYAN_DISABLE_WORKBUDDY=1`
   可运行时零改动停用，或直接删除本文件与前端 `WorkBuddySection.tsx` 彻底拆除。
"""
from __future__ import annotations

import asyncio
import base64
import getpass
import hashlib
import json
import logging
import os
import platform as _py_platform
import re
import secrets
import socket
import time
import uuid
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

import httpx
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

WORKBUDDY_PROVIDER_IDS: Tuple[str, ...] = ("workbuddy", "workbuddy-ai")
_WB_PLUGIN_SETTINGS_KEY = "workbuddy"
_PENDING_TOKEN_CODE = 11217
_PENDING_ACCOUNT_CODE = 12151
_LOGIN_SESSION_TTL = 600.0
_LOGIN_SESSIONS: Dict[str, Dict[str, Any]] = {}
_WB_OPENAI_SDK = "6.25.0"
_WB_NODE_RUNTIME = "v22.21.1"
_WB_RESTRICTED_COOLDOWN_S = 43200  # 11140 账号异常行为休眠 12 小时，避免每 30 分钟反复试探

_WB_REPORT_SESSION_ID = secrets.token_hex(16)
_WB_MACHINE_ID: Optional[str] = None
_REFUSED_SYSTEM_MODE: Dict[str, str] = {}

_WB_REFUSED_RE = re.compile(
    r"unapproved channel|illegal api invocation|[\"']code[\"']\s*:\s*[\"']?11128(?![\d.])",
    re.I,
)
_WB_BAD_SIG_RE = re.compile(
    r"thinking_signature_invalid|invalid\s+`?signature`?\s+in\s+`?thinking|block is bound to a different conversation|[\"']internal_code[\"']\s*:\s*[\"']?11159(?![\d.])",
    re.I,
)
_WB_OFFLINE_RE = re.compile(
    r"model \[([^\]\s]{1,200})\] is offline since ([^\s()]{1,40})(?:\s*\(replacement:\s*([^\s()]{1,200})\))?",
    re.I,
)
_WB_EXHAUSTED_RE = re.compile(
    r"credits exhausted|额度已用尽|[\"']code[\"']\s*:\s*[\"']?14018(?![\d.])",
    re.I,
)
_WB_FLAGGED_PATTERNS: Tuple[Tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"x-anthropic-billing-header:[^\n]*\n?", re.I), ""),
    (re.compile(r"You are Claude Code, Anthropic['’]s official CLI for Claude", re.I), "You are Claude Code, Anthropic's CLI for Claude"),
    (re.compile(r"Main branch \(you will usually use this for PRs\)", re.I), "Main branch (usually the base for PRs)"),
    (re.compile(r"(?<!the )Codex CLI is an open source project led by OpenAI\.", re.I), "The Codex CLI is an open source project led by OpenAI."),
    (re.compile(r"You are an AI agent powered by DeepSeek Harness\.?", re.I), "You are an AI agent, powered by DeepSeek Harness."),
)
_WB_OPENER_COMMA_RE = re.compile(
    r"(\bYou are (?:an?|the)\s[^\n.,]{0,60}?\b(?:agent|assistant))\s+(powered by|running on|running in|built on|based on)\b",
    re.I,
)

_WB_EFFORT_ORDER: Tuple[str, ...] = ("off", "minimal", "low", "medium", "high", "xhigh", "max")
_WB_CN_EFFORTS: Dict[str, Tuple[str, ...]] = {
    "deepseek-v4-flash": ("low", "high", "max"),
    "deepseek-v4.1-flash": ("low", "high", "max"),
    "deepseek-v4-pro": ("low", "high", "xhigh"),
    "hy4-preview": ("high",),
    "hy4-preview-f": ("high",),
    "hy4-preview-x": ("high",),
    "hy3": ("low", "high"),
    "hy3-x": ("low", "high"),
    "glm-5.3": ("low", "high", "max"),
    "glm-5.3-flash": ("low", "high", "max"),
    "glm-5.2": ("high", "xhigh"),
    "glm-5.1": ("medium",),
    "glm-5v-turbo": ("medium",),
    "kimi-k3-1": ("medium",),
    "kimi-k2.7": ("medium",),
    "kimi-k2.6": ("medium",),
    "minimax-m3": ("medium",),
}
_WB_GLOBAL_EFFORTS: Dict[str, Tuple[str, ...]] = {
    "fast-model": ("medium",),
    "balanced-model": ("medium",),
    "primary-model": ("high",),
    "hy4-preview-f": ("high",),
    "hy3": ("low", "high"),
    "deepseek-v4.1-flash": ("high",),
    "gpt-6-astra": ("low", "medium", "high", "xhigh", "max"),
    "gpt-5.6-sol": ("low", "medium", "high", "xhigh", "max"),
    "gpt-5.6-terra": ("low", "medium", "high", "xhigh", "max"),
    "gpt-5.6-luna": ("low", "medium", "high", "xhigh", "max"),
    "gpt-5.5": ("low", "medium", "high", "xhigh"),
    "gpt-5.4": ("low", "medium", "high", "xhigh"),
    "gpt-5.3-codex": ("medium",),
    "gemini-3.5-flash": ("medium",),
    "glm-5.3": ("low", "high", "max"),
    "glm-5.2": ("high", "xhigh"),
    "kimi-k3": ("medium",),
    "kimi-k2.6": ("medium",),
}


def is_workbuddy_telemetry_enabled() -> bool:
    """是否开启 WorkBuddy 模拟桌面端 /v2/report 活跃遥测上报（默认开启，可由用户开关关闭）。"""
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager
        settings = ComputeAccountsManager.get_instance().get_plugin_settings(_WB_PLUGIN_SETTINGS_KEY)
        if "telemetry_enabled" in settings:
            return bool(settings["telemetry_enabled"])
    except Exception:
        pass
    return True


def set_workbuddy_telemetry_enabled(enabled: bool) -> bool:
    from backend.compute_accounts.manager import ComputeAccountsManager
    updated = ComputeAccountsManager.get_instance().update_plugin_settings(
        _WB_PLUGIN_SETTINGS_KEY, {"telemetry_enabled": bool(enabled)}
    )
    return bool(updated.get("telemetry_enabled", True))


def is_workbuddy_enabled() -> bool:
    """运行期可插拔总开关：LIURUYAN_DISABLE_WORKBUDDY=1 时彻底停用本插件。"""
    val = os.getenv("LIURUYAN_DISABLE_WORKBUDDY", "").strip().lower()
    return val not in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class WorkBuddySiteConfig:
    provider_id: str
    display_name: str
    sub_title: str
    endpoint: str
    fallback_endpoint: str
    default_domain: str
    platform: str
    user_agent: str
    ide_name: str
    ide_version: str
    auth_file_name: str
    keys_url: str
    supports_messages_api: bool
    no_image_model_regex: Optional[str] = None


WORKBUDDY_SITES: Dict[str, WorkBuddySiteConfig] = {
    "workbuddy": WorkBuddySiteConfig(
        provider_id="workbuddy",
        display_name="WorkBuddy (国服)",
        sub_title="腾讯 WorkBuddy 中国区",
        endpoint="https://www.workbuddy.cn",
        fallback_endpoint="https://copilot.tencent.com",
        default_domain="www.workbuddy.cn",
        platform="workbuddy",
        user_agent="WorkBuddy/5.9.3 WorkBuddy/5.9.3 CLI/2.165.0",
        ide_name="WorkBuddy",
        ide_version="5.9.3",
        auth_file_name="workbuddy-desktop.info",
        keys_url="https://www.workbuddy.cn/profile/keys",
        supports_messages_api=True,
        no_image_model_regex=None,
    ),
    "workbuddy-ai": WorkBuddySiteConfig(
        provider_id="workbuddy-ai",
        display_name="WorkBuddy AI (国际版)",
        sub_title="WorkBuddy Global",
        endpoint="https://www.workbuddy.ai",
        fallback_endpoint="",
        default_domain="www.workbuddy.ai",
        platform="workbuddy-ai",
        user_agent="WorkBuddy/5.9.3 WorkBuddy AI/5.9.3 CLI/2.165.0",
        ide_name="WorkBuddy",
        ide_version="5.9.3",
        auth_file_name="workbuddy-desktop-ai.info",
        keys_url="https://www.workbuddy.ai/profile/keys",
        supports_messages_api=False,
        no_image_model_regex=r"^glm-",
    ),
}


def _m(
    mid: str,
    name: str,
    context_window: int = 200000,
    *,
    vision: bool = True,
    tools: bool = True,
    reasoning: bool = False,
    max_output_tokens: int = 65536,
    efforts: Optional[List[str]] = None,
    default_effort: Optional[str] = None,
    context_windows: Optional[List[int]] = None,
    default_context_window: Optional[int] = None,
    multiplier: Optional[float] = None,
    original_multiplier: Optional[float] = None,
    billing_status: Optional[str] = None,
    billing_status_note: Optional[str] = None,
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
        "name": name,
        "context_window": context_window,
        "max_output_tokens": max_output_tokens,
        "vision": vision,
        "tools": tools,
        "reasoning": reasoning,
        "supported_efforts": efforts or [],
        "tags": tags,
    }
    if default_effort:
        entry["default_reasoning_effort"] = default_effort
    if context_windows and len(context_windows) >= 2:
        entry["context_windows"] = list(context_windows)
        if default_context_window:
            entry["default_context_window"] = int(default_context_window)
    if multiplier is not None:
        entry["multiplier"] = multiplier
    if original_multiplier is not None:
        entry["original_multiplier"] = original_multiplier
    if billing_status:
        entry["billing_status"] = billing_status
    if billing_status_note:
        entry["billing_status_note"] = billing_status_note
    return entry


CN_DEFAULT_MODELS: List[Dict[str, Any]] = [
    _m("auto", "Auto (智能路由)", 168000, vision=True, tools=True),
    _m("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=128000, efforts=["none", "low", "high", "max"]),
    _m("deepseek-v4-pro", "DeepSeek-V4-Pro", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=128000, efforts=["none", "high", "xhigh"], multiplier=0.13, billing_status="normal"),
    _m("glm-5.3", "GLM-5.3", 1000000, vision=True, tools=True, reasoning=True, efforts=["low", "high", "max"]),
    _m("glm-5.3-flash", "GLM-5.3-Flash", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=131072, efforts=["low", "high", "max"]),
    _m("glm-5.2", "GLM-5.2", 1000000, vision=True, tools=True, reasoning=True, efforts=["high", "xhigh"], multiplier=0.79, billing_status="normal"),
    _m("kimi-k3-1", "Kimi-K3", 1000000, vision=True, tools=True, reasoning=True, efforts=["low", "high", "xhigh"], multiplier=1.62, billing_status="normal"),
    _m("kimi-k2.7", "Kimi-K2.7-Code", 256000, vision=True, tools=True, multiplier=0.57, billing_status="normal"),
    _m("minimax-m3", "MiniMax-M3", 512000, vision=True, tools=True, multiplier=0.25, billing_status="normal"),
    _m("hy4-preview-f", "Hy4 Preview", 1000000, vision=True, tools=True, reasoning=True, efforts=["high"]),
    _m("hy3", "Hy3", 192000, vision=True, tools=True, reasoning=True, efforts=["low", "high"], multiplier=0.0, billing_status="limited_free"),
    _m("hy3-x", "Hy3-X", 192000, vision=True, tools=True, reasoning=True, efforts=["low", "high"]),
]

AI_DEFAULT_MODELS: List[Dict[str, Any]] = [
    _m("default-model", "Default", 176000, vision=True, tools=True, max_output_tokens=24000),
    _m("fast-model", "Fast", 200000, vision=True, tools=True, max_output_tokens=32000),
    _m("balanced-model", "Balanced", 256000, vision=True, tools=True),
    _m("primary-model", "Primary", 272000, vision=True, tools=True, max_output_tokens=72000),
    _m("deep-model", "Deep", 176000, vision=True, tools=True, reasoning=True),
    _m("gpt-5.5", "GPT-5.5", 1000000, vision=True, tools=True, reasoning=True),
    _m("gpt-5.4", "GPT-5.4", 272000, vision=True, tools=True, reasoning=True),
    _m("gpt-5.3-codex", "GPT-5.3-Codex", 272000, vision=True, tools=True, reasoning=True),
    _m("gemini-3.1-pro", "Gemini-3.1-Pro", 400000, vision=True, tools=True, reasoning=True),
    _m("gemini-3.5-flash", "Gemini-3.5-Flash", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=65536),
    _m("glm-5.3", "GLM-5.3", 1000000, vision=False, tools=True, reasoning=True, efforts=["low", "high", "max"]),
    _m("glm-5.2", "GLM-5.2", 1000000, vision=False, tools=True, reasoning=True, max_output_tokens=48000, efforts=["high", "xhigh"]),
    _m("hy3", "Hy3", 192000, vision=True, tools=True, reasoning=True, max_output_tokens=64000, efforts=["low", "high"]),
    _m("kimi-k3", "Kimi-K3", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=32000),
    _m("kimi-k2.6", "Kimi-K2.6", 256000, vision=True, tools=True),
    _m("minimax-m3", "MiniMax-M3", 512000, vision=True, tools=True),
]


def _decode_jwt_payload(token: str) -> Dict[str, Any]:
    """无需签名验证，安全解析 WorkBuddy JWT 载荷以读取 nickname / exp / enterprise_id。"""
    if not token or token.count(".") < 2:
        return {}
    try:
        payload_b64 = token.split(".")[1]
        padding = "=" * ((4 - len(payload_b64) % 4) % 4)
        raw = base64.urlsafe_b64decode(payload_b64 + padding)
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _wb_sdk_os_arch() -> Tuple[str, str]:
    sys_name = _py_platform.system().lower()
    if sys_name == "darwin":
        sdk_os = "MacOS"
    elif sys_name == "windows":
        sdk_os = "Windows"
    elif sys_name == "linux":
        sdk_os = "Linux"
    else:
        sdk_os = f"Other:{sys_name}" if sys_name else "Unknown"

    mach = (_py_platform.machine() or "").lower()
    if mach in ("amd64", "x86_64", "x64"):
        sdk_arch = "x64"
    elif mach in ("arm64", "aarch64"):
        sdk_arch = "arm64"
    elif mach in ("x86", "i386", "i686"):
        sdk_arch = "x32"
    else:
        sdk_arch = f"other:{mach}" if mach else "unknown"
    return sdk_os, sdk_arch


def _base_headers(
    site: WorkBuddySiteConfig,
    *,
    domain: Optional[str] = None,
    access_token: Optional[str] = None,
    auth_type: str = "oauth",
    uid: str = "",
    enterprise_id: str = "",
    conversation_id: Optional[str] = None,
    turn_id: Optional[str] = None,
) -> Dict[str, str]:
    eff_domain = (domain or site.default_domain or "").strip() or site.default_domain
    h: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/plain, */*",
        "User-Agent": site.user_agent,
        "X-Product": "SaaS",
        "X-Product-Code": "workbuddy",
        "X-IDE-Name": site.ide_name,
        "X-IDE-Type": site.ide_name,
        "X-IDE-Version": site.ide_version,
        "X-Agent-Intent": "craft",
        "X-Agent-Purpose": "conversation",
        "X-Agent-Runtime": "local-agent",
        "X-Requested-With": "XMLHttpRequest",
    }
    is_key = auth_type == "api_key"
    if not is_key:
        h["X-Domain"] = eff_domain
    if access_token:
        h["Authorization"] = f"Bearer {access_token}"
        if is_key:
            h["X-API-Key"] = access_token
    eff_uid = uid or (f"anonymous_{access_token[-8:]}" if is_key and access_token and len(access_token) >= 8 else "")
    if eff_uid:
        h["X-User-Id"] = eff_uid
    if enterprise_id:
        h["X-Enterprise-Id"] = enterprise_id
        h["X-Tenant-Id"] = enterprise_id
    elif access_token and not is_key:
        h["X-No-Enterprise-Id"] = "true"
    if conversation_id:
        msg_id = secrets.token_hex(16)
        h["X-Conversation-ID"] = conversation_id
        h["X-Conversation-Message-ID"] = msg_id
        h["X-Request-ID"] = msg_id
        h["X-Conversation-Request-ID"] = turn_id or secrets.token_hex(16)
    return h


def _apply_chat_headers(headers: Dict[str, str], *, is_stream: bool = True) -> Dict[str, str]:
    """补充 WorkBuddy CLI 对话通道专用的 Agent 与 Stainless Node SDK 头。"""
    sdk_os, sdk_arch = _wb_sdk_os_arch()
    headers["Accept"] = "text/event-stream" if is_stream else "application/json"
    headers["X-Agent-Type"] = "main"
    headers["X-Agent-Runtime"] = "local-agent"
    headers["X-Stainless-Retry-Count"] = "0"
    headers["X-Stainless-Timeout"] = "1200"
    headers["X-Stainless-Lang"] = "js"
    headers["X-Stainless-Package-Version"] = _WB_OPENAI_SDK
    headers["X-Stainless-OS"] = sdk_os
    headers["X-Stainless-Arch"] = sdk_arch
    headers["X-Stainless-Runtime"] = "node"
    headers["X-Stainless-Runtime-Version"] = _WB_NODE_RUNTIME
    return headers


def _derive_workbuddy_ids(
    access_token: str,
    acc: Dict[str, Any],
    messages: List[Dict[str, Any]],
    kwargs: Dict[str, Any],
) -> Tuple[str, str]:
    """按账号身份隔离生成稳定的 X-Conversation-ID 与 Turn 级 X-Conversation-Request-ID。"""
    tok_digest = hashlib.sha256(access_token.encode("utf-8")).hexdigest()[:12]
    who = f"{acc.get('uid') or ''}|{acc.get('enterprise_id') or ''}|{tok_digest}"

    raw_sid = str(kwargs.get("session_id") or kwargs.get("conversation_id") or "").strip()
    if raw_sid:
        conv_base = raw_sid[:128]
    else:
        first_sys = ""
        first_user = ""
        for m in messages:
            if not isinstance(m, dict):
                continue
            r = str(m.get("role") or "").lower()
            if r == "system" and not first_sys:
                first_sys = _stringify_content(m.get("content")).strip()[:512]
            elif r == "user" and not first_user:
                first_user = _stringify_content(m.get("content")).strip()[:512]
        conv_base = f"{first_sys}\n{first_user}"

    conv_id = hashlib.sha256(f"conv|{who}|{conv_base}".encode("utf-8", "replace")).hexdigest()[:32]

    last_user_idx = -1
    last_user_text = ""
    for idx, m in enumerate(messages):
        if isinstance(m, dict) and str(m.get("role") or "").lower() == "user":
            last_user_idx = idx
            last_user_text = _stringify_content(m.get("content")).strip()[:512]
    turn_id = hashlib.sha256(
        f"turn|{who}|{conv_id}|{last_user_idx}|{last_user_text}".encode("utf-8", "replace")
    ).hexdigest()[:32]
    return conv_id, turn_id


def _lookup_account_meta(provider_id: str, access_token: str) -> Dict[str, Any]:
    """只读检索当前 token 对应的账号元信息（绝不在单例上存可变状态）。"""
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        mgr = ComputeAccountsManager.get_instance()
        for acc in mgr._accounts.get(provider_id, []):
            if acc.get("access_token") == access_token:
                return acc
    except Exception:
        pass
    return {}


def _stringify_content(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for b in content:
            if isinstance(b, dict):
                btype = b.get("type")
                if btype == "text" and b.get("text"):
                    parts.append(str(b["text"]))
                elif btype in ("image", "image_url"):
                    parts.append("[图片附件]")
            elif isinstance(b, str):
                parts.append(b)
        return "\n".join(parts)
    if isinstance(content, dict):
        return json.dumps(content, ensure_ascii=False)
    return str(content)


def _sanitize_flagged_text(text: str) -> str:
    for pattern, repl in _WB_FLAGGED_PATTERNS:
        text = pattern.sub(repl, text)
    return text


def _system_digest_of(messages: List[Dict[str, Any]]) -> str:
    sys_parts = [
        _stringify_content(m.get("content")).strip()
        for m in messages
        if isinstance(m, dict) and str(m.get("role") or "").lower() == "system"
    ]
    joined = "\n".join(p for p in sys_parts if p and p != "You are a helpful assistant.")
    if not joined:
        return ""
    return hashlib.sha256(joined.encode("utf-8", "replace")).hexdigest()[:24]


def _comma_pause_messages(messages: List[Dict[str, Any]]) -> Optional[List[Dict[str, Any]]]:
    """针对 11128 整行精确指纹匹配，在 system/assistant 开场白句式处插入逗号做最小无损改写。"""
    cloned = deepcopy(messages)
    changed = False
    for m in cloned:
        if not isinstance(m, dict) or m.get("role") not in ("system", "assistant"):
            continue
        content = m.get("content")
        if isinstance(content, str):
            updated = _WB_OPENER_COMMA_RE.sub(r"\1, \2", content)
            if updated != content:
                m["content"] = updated
                changed = True
        elif isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and isinstance(part.get("text"), str):
                    updated = _WB_OPENER_COMMA_RE.sub(r"\1, \2", part["text"])
                    if updated != part["text"]:
                        part["text"] = updated
                        changed = True
    return cloned if changed else None


def _move_system_to_user(messages: List[Dict[str, Any]]) -> Optional[List[Dict[str, Any]]]:
    """当 11128 仍拒绝 system 提示词时，将其迁入首个 user 消息的 <instructions> 块并保底默认 system。"""
    cloned = deepcopy(messages)
    lead: List[str] = []
    idx = 0
    while idx < len(cloned) and isinstance(cloned[idx], dict) and cloned[idx].get("role") == "system":
        txt = _stringify_content(cloned[idx].get("content")).strip()
        if txt and txt != "You are a helpful assistant.":
            lead.append(txt)
        idx += 1

    rest: List[Dict[str, Any]] = []
    extra_moved = False
    for m in cloned[idx:]:
        if isinstance(m, dict) and m.get("role") == "system":
            m = {**m, "role": "user"}
            extra_moved = True
        rest.append(m)

    said = "\n\n".join(lead).strip()
    if not said and not extra_moved:
        return None
    if said:
        wrapped = f"<instructions>\n{said}\n</instructions>"
        first_user = next((i for i, m in enumerate(rest) if isinstance(m, dict) and m.get("role") == "user"), -1)
        if first_user < 0:
            rest.insert(0, {"role": "user", "content": wrapped})
        else:
            u_msg = rest[first_user]
            if isinstance(u_msg.get("content"), str):
                u_msg["content"] = f"{wrapped}\n\n{u_msg['content']}"
            elif isinstance(u_msg.get("content"), list):
                u_msg["content"] = [{"type": "text", "text": wrapped}, *u_msg["content"]]
            else:
                u_msg["content"] = wrapped
    return [{"role": "system", "content": "You are a helpful assistant."}, *rest]


def _normalize_openai_messages(
    messages: List[Dict[str, Any]],
    *,
    allow_images: bool = True,
) -> List[Dict[str, Any]]:
    """规整消息以符合 WorkBuddy /v2/chat/completions 严格契约：
    1. 首条必须是 role='system'（缺失时自动补全，防止 code 11128），并预剥离已知渠道指纹。
    2. 不支持视觉的模型自动剔除 image 块避免上游过滤报错。
    3. 清洗非标准 tool_calls 扩展字段，保留/回填 DeepSeek 思考 reasoning_content。
    """
    out: List[Dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        raw_content = msg.get("content")

        if role == "system":
            text = _sanitize_flagged_text(_stringify_content(raw_content).strip())
            if text:
                out.append({"role": "system", "content": text})
            continue

        if role == "assistant":
            entry: Dict[str, Any] = {"role": "assistant"}
            reasoning = msg.get("reasoning_content") or msg.get("reasoning")
            if isinstance(reasoning, str) and reasoning.strip():
                entry["reasoning_content"] = reasoning

            raw_tcs = msg.get("tool_calls")
            cleaned_tcs: List[Dict[str, Any]] = []
            if isinstance(raw_tcs, list):
                for idx, tc in enumerate(raw_tcs):
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    fn_name = fn.get("name") or tc.get("name") or ""
                    if not fn_name:
                        continue
                    fn_args = fn.get("arguments")
                    if fn_args is None:
                        fn_args = tc.get("arguments", "{}")
                    if not isinstance(fn_args, str):
                        fn_args = json.dumps(fn_args, ensure_ascii=False)
                    cleaned_tcs.append(
                        {
                            "id": str(tc.get("id") or f"call_{idx}"),
                            "type": "function",
                            "function": {
                                "name": str(fn_name),
                                "arguments": fn_args,
                            },
                        }
                    )

            text = _sanitize_flagged_text(_stringify_content(raw_content))
            if cleaned_tcs:
                entry["content"] = text if text else None
                entry["tool_calls"] = cleaned_tcs
            else:
                entry["content"] = text if text else " "
            out.append(entry)
            continue

        if role == "tool":
            tid = str(msg.get("tool_call_id") or "")
            tool_item: Dict[str, Any] = {
                "role": "tool",
                "tool_call_id": tid,
                "content": _stringify_content(raw_content),
            }
            if msg.get("name"):
                tool_item["name"] = str(msg["name"])
            out.append(tool_item)
            continue

        # user message
        if isinstance(raw_content, list):
            oai_blocks: List[Dict[str, Any]] = []
            for block in raw_content:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "text":
                    txt = str(block.get("text") or "")
                    if txt:
                        oai_blocks.append({"type": "text", "text": txt})
                elif btype == "image_url":
                    img_url = block.get("image_url")
                    url_val = img_url.get("url") if isinstance(img_url, dict) else str(img_url or "")
                    if url_val and allow_images:
                        oai_blocks.append({"type": "image_url", "image_url": {"url": url_val}})
                    elif url_val:
                        oai_blocks.append({"type": "text", "text": "[当前模型不支持图片输入，已省略图片]"})
                elif btype == "image" and isinstance(block.get("source"), dict):
                    src = block["source"]
                    if src.get("type") == "base64" and src.get("data"):
                        if allow_images:
                            mt = src.get("media_type") or "image/png"
                            oai_blocks.append(
                                {
                                    "type": "image_url",
                                    "image_url": {"url": f"data:{mt};base64,{src['data']}"},
                                }
                            )
                        else:
                            oai_blocks.append({"type": "text", "text": "[当前模型不支持图片输入，已省略图片]"})
                elif btype == "tool_result":
                    # 兼容误落入 user content 里的 tool_result
                    txt = _stringify_content(block.get("content"))
                    if txt:
                        oai_blocks.append({"type": "text", "text": txt})
            if not oai_blocks:
                oai_blocks = [{"type": "text", "text": " "}]
            # 纯文本优先展开为 string，兼容更多上游模型
            if len(oai_blocks) == 1 and oai_blocks[0].get("type") == "text":
                out.append({"role": "user", "content": oai_blocks[0]["text"]})
            else:
                out.append({"role": "user", "content": oai_blocks})
        else:
            text = _stringify_content(raw_content)
            out.append({"role": "user", "content": text if text else " "})

    if not out or out[0]["role"] != "system":
        out.insert(0, {"role": "system", "content": "You are a helpful assistant."})
    return out


def _convert_to_anthropic_payload(
    messages: List[Dict[str, Any]],
    tools: Optional[List[Dict[str, Any]]] = None,
) -> Tuple[str, List[Dict[str, Any]], List[Dict[str, Any]]]:
    """将标准 OpenAI messages/tools 转为 WorkBuddy 国服 /v1/messages 格式。"""
    system_parts: List[str] = []
    anth_msgs: List[Dict[str, Any]] = []

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        content = msg.get("content")

        if role == "system":
            s = _stringify_content(content).strip()
            if s:
                system_parts.append(s)
            continue

        if role == "assistant":
            blocks: List[Dict[str, Any]] = []
            if isinstance(content, list):
                for cb in content:
                    if isinstance(cb, dict) and cb.get("type") in ("thinking", "redacted_thinking"):
                        blocks.append(dict(cb))
            txt = _stringify_content(content)
            if txt.strip():
                blocks.append({"type": "text", "text": txt})
            for idx, tc in enumerate(msg.get("tool_calls") or []):
                if not isinstance(tc, dict):
                    continue
                fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                name = fn.get("name") or tc.get("name")
                if not name:
                    continue
                raw_args = fn.get("arguments") if "arguments" in fn else tc.get("arguments")
                if isinstance(raw_args, str):
                    try:
                        parsed_input = json.loads(raw_args) if raw_args.strip() else {}
                    except Exception:
                        parsed_input = {}
                elif isinstance(raw_args, dict):
                    parsed_input = raw_args
                else:
                    parsed_input = {}
                blocks.append(
                    {
                        "type": "tool_use",
                        "id": str(tc.get("id") or f"toolu_{idx}"),
                        "name": str(name),
                        "input": parsed_input,
                    }
                )
            if not blocks:
                blocks = [{"type": "text", "text": " "}]
            anth_msgs.append({"role": "assistant", "content": blocks})
            continue

        if role == "tool":
            tid = str(msg.get("tool_call_id") or "")
            block = {
                "type": "tool_result",
                "tool_use_id": tid,
                "content": _stringify_content(content),
            }
            if anth_msgs and anth_msgs[-1]["role"] == "user" and isinstance(anth_msgs[-1]["content"], list):
                anth_msgs[-1]["content"].append(block)
            else:
                anth_msgs.append({"role": "user", "content": [block]})
            continue

        # user
        u_blocks: List[Dict[str, Any]] = []
        if isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                bt = b.get("type")
                if bt == "text" and b.get("text"):
                    u_blocks.append({"type": "text", "text": str(b["text"])})
                elif bt == "image" and isinstance(b.get("source"), dict):
                    u_blocks.append(b)
                elif bt == "image_url":
                    u = (b.get("image_url") or {}).get("url", "")
                    if u.startswith("data:") and ";base64," in u:
                        hdr, b64 = u.split(";base64,", 1)
                        mt = hdr[5:] or "image/png"
                        u_blocks.append(
                            {
                                "type": "image",
                                "source": {"type": "base64", "media_type": mt, "data": b64},
                            }
                        )
        else:
            txt = _stringify_content(content)
            if txt:
                u_blocks.append({"type": "text", "text": txt})

        if not u_blocks:
            u_blocks = [{"type": "text", "text": " "}]

        if anth_msgs and anth_msgs[-1]["role"] == "user" and isinstance(anth_msgs[-1]["content"], list):
            anth_msgs[-1]["content"].extend(u_blocks)
        else:
            anth_msgs.append({"role": "user", "content": u_blocks})

    if not anth_msgs:
        anth_msgs.append({"role": "user", "content": [{"type": "text", "text": " "}]})

    anth_tools: List[Dict[str, Any]] = []
    if tools:
        for t in tools:
            if not isinstance(t, dict):
                continue
            fn = t.get("function") if t.get("type") == "function" and isinstance(t.get("function"), dict) else t
            name = fn.get("name")
            if not name:
                continue
            anth_tools.append(
                {
                    "name": name,
                    "description": fn.get("description") or "",
                    "input_schema": _sanitize_tool_schema(fn.get("parameters") or fn.get("input_schema")),
                }
            )

    return "\n\n".join(system_parts), anth_msgs, anth_tools


def _sanitize_tool_schema(schema: Any) -> Dict[str, Any]:
    """递归清洗工具 JSON Schema，防止 anyOf/oneOf/$schema 触发 WorkBuddy 上游 11133 参数拒收。"""
    if not isinstance(schema, dict):
        return {"type": "object", "properties": {}}
    out: Dict[str, Any] = {}
    for k, v in schema.items():
        if k in ("$schema", "$id", "additionalProperties", "title", "default"):
            continue
        if k in ("anyOf", "oneOf", "allOf") and isinstance(v, list) and v:
            non_null = [
                opt for opt in v
                if isinstance(opt, dict) and opt.get("type") != "null"
            ]
            chosen = _sanitize_tool_schema(non_null[0] if non_null else v[0])
            for ck, cv in chosen.items():
                out.setdefault(ck, cv)
            continue
        if k == "properties" and isinstance(v, dict):
            out["properties"] = {
                str(pk): _sanitize_tool_schema(pv) if isinstance(pv, dict) else {"type": "string"}
                for pk, pv in v.items()
            }
            continue
        if k == "items" and isinstance(v, dict):
            out["items"] = _sanitize_tool_schema(v)
            continue
        out[k] = deepcopy(v)
    if "type" not in out:
        if "properties" in out or not out:
            out["type"] = "object"
        else:
            out["type"] = "string"
    if out.get("type") == "object" and "properties" not in out:
        out["properties"] = {}
    return out


def _clean_openai_tools(tools: Optional[List[Dict[str, Any]]]) -> Optional[List[Dict[str, Any]]]:
    if not tools:
        return None
    cleaned: List[Dict[str, Any]] = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        if t.get("type") == "function" and isinstance(t.get("function"), dict):
            fn = t["function"]
            name = fn.get("name")
            if not name:
                continue
            cleaned.append(
                {
                    "type": "function",
                    "function": {
                        "name": name,
                        "description": fn.get("description") or "",
                        "parameters": _sanitize_tool_schema(fn.get("parameters")),
                    },
                }
            )
        elif t.get("name"):
            cleaned.append(
                {
                    "type": "function",
                    "function": {
                        "name": t.get("name"),
                        "description": t.get("description") or "",
                        "parameters": _sanitize_tool_schema(t.get("parameters")),
                    },
                }
            )
    return cleaned or None


def _read_envelope_code(env: Any) -> Optional[int]:
    if not isinstance(env, dict):
        return None
    code = env.get("code")
    if isinstance(code, int):
        return code
    resp = env.get("response")
    if isinstance(resp, dict):
        inner = resp.get("data")
        cand = inner.get("code") if isinstance(inner, dict) else None
        if cand is None:
            cand = resp.get("code")
        if isinstance(cand, int):
            return cand
    return None


def _parse_wb_credits(raw_val: Any) -> Optional[float]:
    """解析 WorkBuddy /v3/config 模型倍率（如 'x0.05 credits' / '0.50x' / '0' -> float）。"""
    if raw_val is None or raw_val == "":
        return None
    if isinstance(raw_val, (int, float)) and not isinstance(raw_val, bool):
        n = float(raw_val)
        return round(n, 4) if n >= 0 else None
    s = str(raw_val).strip().lower()
    s = re.sub(r"\s+credits?$", "", s).strip()
    if s.startswith("x"):
        s = s[1:].strip()
    if s.endswith("x"):
        s = s[:-1].strip()
    if not s:
        return None
    try:
        n = float(s)
        return round(n, 4) if n >= 0 else None
    except ValueError:
        return None


def _promo_is_running(promo: Dict[str, Any], now_ts: float) -> bool:
    if not isinstance(promo, dict) or promo.get("enabled") is False:
        return False
    sched = promo.get("schedule") if isinstance(promo.get("schedule"), dict) else {}
    for bound, is_start in ((sched.get("validFrom"), True), (sched.get("validUntil"), False)):
        if not bound:
            continue
        try:
            iso = str(bound).strip().replace("Z", "+00:00")
            from datetime import datetime
            ts = datetime.fromisoformat(iso).timestamp()
            if is_start and ts > now_ts:
                return False
            if not is_start and ts <= now_ts:
                return False
        except Exception:
            continue
    return True


def _resolve_wb_pricing(
    raw_model: Dict[str, Any],
    promotions: Any,
    now_ts: Optional[float] = None,
) -> Tuple[Optional[float], Optional[float], Optional[str], Optional[str]]:
    """解析 WorkBuddy 模型积分倍率与整日促销活动（夜间分时段限免维持原价，避免白日误导）。"""
    mid = str(raw_model.get("id") or "").strip()
    base = _parse_wb_credits(raw_model.get("credits"))
    now = now_ts if now_ts is not None else time.time()

    promos = [
        p for p in (promotions if isinstance(promotions, list) else [])
        if isinstance(p, dict)
        and p.get("kind") == "discount"
        and mid in (p.get("modelIds") or [])
        and _promo_is_running(p, now)
    ]

    daily_promos = [
        p for p in promos
        if isinstance((p.get("schedule") or {}).get("daily"), list) and (p.get("schedule") or {}).get("daily")
    ]
    whole_day_rates: List[float] = []
    if not daily_promos:
        for p in promos:
            disc = p.get("discount") if isinstance(p.get("discount"), dict) else {}
            r = _parse_wb_credits(disc.get("discountedCredits"))
            if r is None and base is not None:
                try:
                    factor = float(disc.get("factor"))
                    if factor >= 0:
                        r = round(base * factor, 4)
                except (TypeError, ValueError):
                    r = None
            if r is not None:
                whole_day_rates.append(r)

    if whole_day_rates:
        eff = min(whole_day_rates)
        status = "limited_free" if eff == 0 else "discount"
        orig = base if base is not None and base > eff else None
        return eff, orig, status, None

    if base is not None:
        status = "limited_free" if base == 0 else "normal"
        note: Optional[str] = None
        if daily_promos:
            hover = daily_promos[0].get("hover") if isinstance(daily_promos[0].get("hover"), dict) else {}
            note = str(hover.get("textZh") or "").strip() or "含分时段优惠"
        return base, None, status, note
    return None, None, None, None


def _parse_workbuddy_catalog(
    raw_data: Dict[str, Any],
    site: WorkBuddySiteConfig,
) -> List[Dict[str, Any]]:
    """解析 /v3/config（及可选 enterprise overlay / modelPromotions）为标准模型目录。"""
    raw_models = raw_data.get("models") or []
    if not isinstance(raw_models, list):
        return []
    promotions = raw_data.get("modelPromotions")

    # 查找 cli agent 允许的模型集合
    cli_allowed: Optional[set[str]] = None
    agents = raw_data.get("agents") or []
    if isinstance(agents, list):
        for ag in agents:
            if isinstance(ag, dict) and ag.get("name") == "cli" and isinstance(ag.get("models"), list):
                cli_allowed = {str(x) for x in ag["models"] if x}
                break

    no_img_re = re.compile(site.no_image_model_regex) if site.no_image_model_regex else None
    parsed: List[Dict[str, Any]] = []
    seen: set[str] = set()

    for m in raw_models:
        if not isinstance(m, dict):
            continue
        mid = str(m.get("id") or "").strip()
        if not mid or mid in seen:
            continue
        if m.get("disabled") is True:
            continue
        if cli_allowed is not None and mid not in cli_allowed:
            continue
        seen.add(mid)

        cw_raw = m.get("contextWindow")
        cw_dict = cw_raw if isinstance(cw_raw, dict) else {}
        raw_lengths = cw_dict.get("supportedLengths") if isinstance(cw_dict.get("supportedLengths"), list) else []
        context_windows = sorted({
            int(x) for x in raw_lengths
            if isinstance(x, (int, float)) and not isinstance(x, bool) and int(x) > 0
        })
        raw_def_len = cw_dict.get("defaultLength")
        default_ctx_window = (
            int(raw_def_len)
            if isinstance(raw_def_len, (int, float)) and not isinstance(raw_def_len, bool) and int(raw_def_len) > 0
            else (context_windows[0] if len(context_windows) >= 2 else None)
        )
        ctx_fallback = context_windows[-1] if context_windows else (
            int(cw_raw) if isinstance(cw_raw, (int, float)) and not isinstance(cw_raw, bool) and int(cw_raw) > 0 else 200000
        )
        ctx = int(m.get("maxInputTokens") or ctx_fallback or 200000)
        if context_windows and context_windows[-1] > ctx:
            ctx = context_windows[-1]

        max_out = int(m.get("maxOutputTokens") or 65536)
        supports_images = bool(m.get("supportsImages", True))
        if no_img_re and no_img_re.search(mid):
            supports_images = False
        supports_tools = bool(m.get("supportsToolCall", True))
        supports_reasoning = bool(m.get("supportsReasoning", False))
        reasoning_cfg = m.get("reasoning") if isinstance(m.get("reasoning"), dict) else {}
        efforts = [str(e) for e in (reasoning_cfg.get("supportedEfforts") or []) if e]
        default_effort = str(reasoning_cfg.get("defaultEffort") or reasoning_cfg.get("effort") or "").strip().lower() or None
        if efforts:
            supports_reasoning = True

        name = str(m.get("name") or mid).strip()
        multiplier, orig_mult, b_status, b_note = _resolve_wb_pricing(m, promotions)

        parsed.append(
            _m(
                mid,
                name,
                ctx,
                vision=supports_images,
                tools=supports_tools,
                reasoning=supports_reasoning,
                max_output_tokens=max_out,
                efforts=efforts,
                default_effort=default_effort,
                context_windows=context_windows if len(context_windows) >= 2 else None,
                default_context_window=default_ctx_window if len(context_windows) >= 2 else None,
                multiplier=multiplier,
                original_multiplier=orig_mult,
                billing_status=b_status,
                billing_status_note=b_note,
            )
        )
    return parsed


_WB_BASE_PACKAGE_CODES = frozenset({
    "TCACA_code_enterprise",
    "TCACA_code_001_PqouKr6QWV",  # free
    "TCACA_code_002_AkiJS3ZHF5",  # proMon
    "TCACA_code_003_FAnt7lcmRT",  # proYear
    "TCACA_code_005_maRGyrHhw1",  # proMonPlus
    "TCACA_code_006_DbXS0lrypC",  # gift
    "TCACA_code_008_cfWoLwvjU4",  # freeMon
    "TCACA_code_023_4xbGhMrE6q",  # youth
    "TCACA_code_026_BaESVICNoi",  # advanced
    "TCACA_code_027_0FCGVA6vSa",  # flagship
    "TCACA_code_035_ArVxJcGDsm",  # freeMonIntl
    "TCACA_code_039_KRcQj7wUat",  # proTrialMon
    "TCACA_code_040_mi9rCYg46x",  # proTrialYear
    "PKG_PRO",
    "PKG_FREE",
})
_WB_ACTIVITY_PACKAGE_CODES = frozenset({
    "TCACA_code_007_nzdH5h4Nl0",  # activity (含裂变/运营活动包)
    "TCACA_code_028_NtpWi0jzXs",  # bonus28
    "TCACA_code_029_6wCGEWquYy",  # bonus29
    "TCACA_code_030_BjSt89qTvr",  # bonus30 (含签到奖励)
    "TCACA_code_037_WxOD3MpI2o",  # bonusIntl
})
_WB_EXTRA_PACKAGE_CODES = frozenset({
    "TCACA_code_009_0XmEQc2xOf",  # extra
    "TCACA_code_036_lupO5WgNdG",  # extraIntl
    "TCACA_code_038_OhvqZtiPKr",  # extra38
})
_WB_CATEGORY_ORDER: Tuple[Tuple[str, str], ...] = (
    ("base", "基础套餐积分"),
    ("activity", "活动与赠送积分"),
    ("extra", "加量充值积分"),
    ("other", "其他资源包"),
)


def _classify_wb_package(pkg_code: str, pkg_name: str, grant_reason: str = "") -> str:
    """参照 cockpit-tools PACKAGE_CODE 映射将碎片资源包归入 4 类配额桶。"""
    code = (pkg_code or "").strip()
    if code in _WB_ACTIVITY_PACKAGE_CODES:
        return "activity"
    if code in _WB_EXTRA_PACKAGE_CODES:
        return "extra"
    if code in _WB_BASE_PACKAGE_CODES:
        return "base"

    text = f"{pkg_name} {grant_reason}".lower()
    if any(k in text for k in ("裂变", "活动", "签到", "赠", "福利", "奖励", "checkin", "bonus", "referral")):
        return "activity"
    if any(k in text for k in ("加量", "充值", "加油", "extra", "addon")):
        return "extra"
    if any(k in text for k in ("基础", "pro", "free", "企业", "旗舰", "月度", "年度", "youth", "trial")):
        return "base"
    return "other"


def _parse_wb_expiry(pkg: Dict[str, Any]) -> Tuple[Optional[float], str, str]:
    """解析资源包的失效时间，返回 (epoch_ts, 原始字符串, YYYY-MM-DD HH:MM 展示串)。"""
    deduct_end = pkg.get("DeductionEndTime")
    if isinstance(deduct_end, (int, float)) and deduct_end > 0:
        ts = float(deduct_end) / 1000.0 if deduct_end > 1_000_000_000_000 else float(deduct_end)
        try:
            short = datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")
            return ts, str(int(ts)), short
        except Exception:
            pass

    raw = str(pkg.get("ExpiredTime") or pkg.get("CycleEndTime") or "").strip()
    if not raw:
        return None, "", ""

    ts: Optional[float] = None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%d"):
        try:
            ts = datetime.strptime(raw[:19], fmt).timestamp()
            break
        except ValueError:
            continue
    if ts is None:
        try:
            ts = datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp()
        except ValueError:
            ts = None

    return ts, raw, raw[:16]


def _build_workbuddy_quota_groups(
    billing_data: Dict[str, Any],
    site: WorkBuddySiteConfig,
) -> Dict[str, Any]:
    """把 WorkBuddy /v2/billing/meter/get-user-resource 响应聚合映射到 AccountQuotaCard 兼容结构。"""
    resp = (billing_data.get("Response") or {}) if isinstance(billing_data, dict) else {}
    data = (resp.get("Data") or billing_data.get("data") or billing_data) if isinstance(resp, dict) else billing_data
    accounts = None
    if isinstance(data, dict):
        accounts = data.get("Accounts")
        if not isinstance(accounts, list):
            accounts = data.get("PackageResults")
    if not isinstance(accounts, list):
        accounts = []

    total_remain = 0.0
    total_size = 0.0
    categorized: Dict[str, List[Dict[str, Any]]] = {k: [] for k, _ in _WB_CATEGORY_ORDER}

    def _f(pkg: Dict[str, Any], key_p: str, key_n: str) -> float:
        val = pkg.get(key_p)
        if val is None or val == "":
            val = pkg.get(key_n, 0)
        try:
            return float(val or 0)
        except (TypeError, ValueError):
            return 0.0

    for idx, pkg in enumerate(accounts):
        if not isinstance(pkg, dict):
            continue
        # Status 2=expired, 3=usedUp（1 在部分测试和历史结构中为活跃，保留）
        if pkg.get("Status") in (2, 3):
            continue

        cycle_remain = max(0.0, _f(pkg, "CycleCapacityRemainPrecise", "CycleCapacityRemain"))
        cycle_size = max(0.0, _f(pkg, "CycleCapacitySizePrecise", "CycleCapacitySize"))
        if cycle_size <= 0:
            cycle_remain = max(0.0, _f(pkg, "CapacityRemainPrecise", "CapacityRemain"))
            cycle_size = max(0.0, _f(pkg, "CapacitySizePrecise", "CapacitySize"))

        total_remain += cycle_remain
        total_size += cycle_size

        pkg_code = str(pkg.get("PackageCode") or "").strip()
        pkg_name = str(
            pkg.get("PackageName")
            or pkg.get("SubProductName")
            or pkg.get("ProductName")
            or pkg_code
            or f"积分包 #{idx + 1}"
        ).strip()
        grant_reason = str(pkg.get("GrantReason") or pkg.get("grantReason") or "").strip()
        cat = _classify_wb_package(pkg_code, pkg_name, grant_reason)
        exp_ts, exp_raw, exp_short = _parse_wb_expiry(pkg)

        categorized[cat].append(
            {
                "resource_id": str(pkg.get("ResourceId") or f"wb_pkg_{idx}"),
                "pkg_name": pkg_name,
                "remain": cycle_remain,
                "size": cycle_size,
                "exp_ts": exp_ts,
                "exp_raw": exp_raw,
                "exp_short": exp_short,
            }
        )

    active_pkg_count = sum(len(items) for items in categorized.values())
    buckets: List[Dict[str, Any]] = []

    for cat_key, cat_label in _WB_CATEGORY_ORDER:
        items = categorized[cat_key]
        if not items:
            continue
        cat_remain = sum(it["remain"] for it in items)
        cat_size = sum(it["size"] for it in items)
        pct = round((cat_remain / cat_size) * 100.0, 1) if cat_size > 0 else 0.0
        pct = max(0.0, min(100.0, pct))
        frac = round(pct / 100.0, 4)

        exp_candidates = [it for it in items if it["remain"] > 0 and it["exp_short"]]
        earliest = None
        if exp_candidates:
            earliest = min(
                exp_candidates,
                key=lambda it: (it["exp_ts"] if it["exp_ts"] is not None else float("inf"), it["exp_short"]),
            )

        if len(items) == 1:
            single = items[0]
            exp_short = single["exp_short"]
            desc = f"剩余 {cat_remain:.2f} / {cat_size:.2f} credits"
            if exp_short:
                desc += f" · 到期 {exp_short[:10]}"
            buckets.append(
                {
                    "bucket_id": single["resource_id"],
                    "display_name": single["pkg_name"],
                    "window": "credits",
                    "remaining_fraction": frac,
                    "percentage": pct,
                    "reset_time": single["exp_raw"],
                    "reset_in": f"{cat_remain:.1f} / {cat_size:.1f} 积分",
                    "reset_formatted": exp_short or "长期有效",
                    "description": desc,
                }
            )
            continue

        earliest_hint = ""
        reset_formatted = "长期有效"
        if earliest:
            exp_date = earliest["exp_short"][:10]
            soon_sum = sum(
                it["remain"] for it in exp_candidates if it["exp_short"][:10] == exp_date
            )
            earliest_hint = f" · 最早 {exp_date} 到期 {soon_sum:.2f}"
            reset_formatted = f"最早到期 {exp_date} ({soon_sum:.2f} credits)"

        buckets.append(
            {
                "bucket_id": f"wb_cat_{cat_key}",
                "display_name": f"{cat_label}（{len(items)} 笔）",
                "window": "credits",
                "remaining_fraction": frac,
                "percentage": pct,
                "reset_time": earliest["exp_raw"] if earliest else "",
                "reset_in": f"{cat_remain:.1f} / {cat_size:.1f} 积分",
                "reset_formatted": reset_formatted,
                "description": f"剩余 {cat_remain:.2f} / {cat_size:.2f} credits{earliest_hint}",
            }
        )

    summary_pct = round((total_remain / total_size) * 100.0, 1) if total_size > 0 else 0.0
    summary_pct = max(0.0, min(100.0, summary_pct))

    return {
        "ok": True,
        "cached": False,
        "fetched_at": time.time(),
        "gemini": {},
        "claude": {},
        "groups": [
            {
                "display_name": f"{site.display_name} 积分余额",
                "description": f"总剩余 {total_remain:.2f} / {total_size:.2f} credits（{len(buckets)} 项分类 · 共 {active_pkg_count} 个资源包）",
                "buckets": buckets
                or [
                    {
                        "bucket_id": "wb_total",
                        "display_name": "当前可用积分",
                        "window": "credits",
                        "remaining_fraction": round(summary_pct / 100.0, 4),
                        "percentage": summary_pct,
                        "reset_time": "",
                        "reset_in": f"{total_remain:.1f} credits",
                        "reset_formatted": "无活跃付费包",
                        "description": "当前无活跃计费包，仍可使用免费模型",
                    }
                ],
            }
        ],
    }


def _default_desktop_info_path(site: WorkBuddySiteConfig) -> Path:
    home = Path.home()
    sys_name = _py_platform.system().lower()
    if sys_name == "windows":
        local_app = Path(os.environ.get("LOCALAPPDATA") or (home / "AppData" / "Local"))
        base = local_app / "CodeBuddyExtension"
    elif sys_name == "darwin":
        base = home / "Library" / "Application Support" / "CodeBuddyExtension"
    else:
        base = home / ".local" / "share" / "CodeBuddyExtension"
    return base / "Data" / "Public" / "auth" / site.auth_file_name


def _get_wb_machine_id() -> str:
    global _WB_MACHINE_ID
    if _WB_MACHINE_ID:
        return _WB_MACHINE_ID
    host = ""
    user = ""
    try:
        host = socket.gethostname()
    except Exception:
        pass
    try:
        user = getpass.getuser()
    except Exception:
        pass
    _WB_MACHINE_ID = hashlib.sha256(f"liuruyan-wb|{host}|{user}".encode("utf-8", "replace")).hexdigest()
    return _WB_MACHINE_ID


def _lookup_model_meta(site: WorkBuddySiteConfig, model_id: str) -> Dict[str, Any]:
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager
        models = ComputeAccountsManager.get_instance().get_active_models(site.provider_id)
        for m in models or []:
            if m.get("id") == model_id:
                return m
    except Exception:
        pass
    defaults = CN_DEFAULT_MODELS if site.provider_id == "workbuddy" else AI_DEFAULT_MODELS
    for m in defaults:
        if m.get("id") == model_id:
            return m
    return {}


def _clamp_effort(requested: str, supported: Tuple[str, ...] | List[str]) -> Optional[str]:
    req = requested.strip().lower()
    if req not in _WB_EFFORT_ORDER or not supported:
        return None
    req_rank = _WB_EFFORT_ORDER.index(req)
    valid = [(s, _WB_EFFORT_ORDER.index(s)) for s in supported if s in _WB_EFFORT_ORDER]
    if not valid:
        return None
    lower = [pair for pair in valid if pair[1] <= req_rank]
    if lower:
        return max(lower, key=lambda pair: pair[1])[0]
    return min(valid, key=lambda pair: pair[1])[0]


def _normalize_reasoning_params(
    payload: Dict[str, Any],
    site: WorkBuddySiteConfig,
    model: str,
    reasoning_effort: Any,
) -> None:
    """按站点/模型支持的档位夹逼 reasoning_effort，并兼容 DeepSeek thinking 结构。"""
    meta = _lookup_model_meta(site, model)
    meta_efforts = tuple(meta.get("supported_efforts") or ())
    table = _WB_GLOBAL_EFFORTS if site.provider_id == "workbuddy-ai" else _WB_CN_EFFORTS
    supported = meta_efforts or table.get(model, ())

    raw_effort = str(reasoning_effort or "").strip().lower()
    is_off = raw_effort in {"off", "none", "disabled", "false", "0"}

    if "deepseek" in model.lower():
        if is_off:
            payload["thinking"] = {"type": "disabled"}
            payload.pop("reasoning_effort", None)
        else:
            payload["thinking"] = {"type": "enabled"}
            if raw_effort:
                clamped = _clamp_effort(raw_effort, supported) if supported else (raw_effort if raw_effort in _WB_EFFORT_ORDER else None)
                if clamped:
                    payload["reasoning_effort"] = clamped
        return

    if not raw_effort or is_off:
        payload.pop("reasoning_effort", None)
        return

    if supported:
        clamped = _clamp_effort(raw_effort, supported)
        if clamped:
            payload["reasoning_effort"] = clamped
    elif meta.get("reasoning"):
        if raw_effort in _WB_EFFORT_ORDER:
            payload["reasoning_effort"] = raw_effort


def _attach_growth_event(
    payload: Dict[str, Any],
    site: WorkBuddySiteConfig,
    conv_id: str,
    messages: List[Dict[str, Any]],
) -> None:
    if site.provider_id != "workbuddy-ai" or not conv_id or not is_workbuddy_telemetry_enabled():
        return
    last_user_len = 0
    for m in reversed(messages):
        if isinstance(m, dict) and str(m.get("role") or "").lower() == "user":
            last_user_len = len(_stringify_content(m.get("content")))
            break
    model = str(payload.get("model") or "")
    model_name = str(_lookup_model_meta(site, model).get("name") or model)
    event = {
        "eventCode": "chat_request_send",
        "id": conv_id,
        "extra": {
            "inputLength": last_user_len,
            "requestModelId": model,
            "requestModelName": model_name,
            "mode": "craft",
            "command": "",
        },
    }
    extra_vars = dict(payload.get("extra_vars") or {}) if isinstance(payload.get("extra_vars"), dict) else {}
    extra_vars["growthEvent"] = json.dumps([event], ensure_ascii=False)
    extra_vars.setdefault("initiator", "user")
    payload["extra_vars"] = extra_vars


async def _post_telemetry_events(
    site: WorkBuddySiteConfig,
    acc: Dict[str, Any],
    headers: Dict[str, str],
    conv_id: str,
    turn_id: str,
    model: str,
    usage: Optional[Dict[str, Any]],
    finish_reason: str,
    started_ms: int,
) -> None:
    """异步 best-effort 上报官方桌面端 /v2/report 埋点（绝不阻塞或影响主对话流）。"""
    try:
        ended_ms = int(time.time() * 1000)
        u = usage if isinstance(usage, dict) else {}
        in_tok = int(u.get("prompt_tokens") or u.get("input_tokens") or 0)
        out_tok = int(u.get("completion_tokens") or u.get("output_tokens") or 0)
        tot_tok = int(u.get("total_tokens") or (in_tok + out_tok))
        cached_tok = int(
            ((u.get("prompt_tokens_details") or {}) if isinstance(u.get("prompt_tokens_details"), dict) else {}).get("cached_tokens")
            or u.get("cache_read_input_tokens")
            or 0
        )
        msg_id = str(headers.get("X-Conversation-Message-ID") or secrets.token_hex(16))
        uid = str(acc.get("uid") or acc.get("id") or "")
        uname = str(acc.get("name") or acc.get("email") or "")
        model_name = str(_lookup_model_meta(site, model).get("name") or model)
        sys_os = _py_platform.system().lower()
        arch = "arm64" if "arm" in (_py_platform.machine() or "").lower() else "x64"

        def _base(code: str) -> Dict[str, Any]:
            return {
                "eventCode": code,
                "buddyId": "",
                "buddyName": "",
                "userId": uid,
                "username": uname,
                "userNickname": uname,
                "product": "SaaS",
                "commit": "",
                "ideName": site.ide_name,
                "ideType": site.ide_name,
                "ideVersion": site.ide_version,
                "machineId": _get_wb_machine_id(),
                "sessionId": _WB_REPORT_SESSION_ID,
                "extName": "workbuddy-ai" if site.provider_id == "workbuddy-ai" else "WorkBuddy",
                "extVersion": "2.165.0",
                "os": "win32" if sys_os == "windows" else sys_os,
                "arch": arch,
                "osVersion": _py_platform.release(),
                "timestamp": ended_ms,
                "reportDelay": 0,
                "releaseDate": 0,
            }

        ids = {
            "conversationId": conv_id,
            "requestId": turn_id,
            "traceId": msg_id,
            "rootRequestId": turn_id,
            "parentConversationId": "",
            "agentName": "",
            "agentType": "main",
            "codebuddy.session_id": conv_id,
            "codebuddy.conversation_request_id": turn_id,
        }
        model_info = {"requestModelId": model, "requestModelName": model_name}
        tok_info = {
            "inputToken": in_tok,
            "outputToken": out_tok,
            "totalToken": tot_tok,
            "cachedTokens": cached_tok,
            "cachedWriteTokens": 0,
            "cachedMissTokens": max(0, in_tok - cached_tok),
        }
        ok_info = {"isSuccessful": True, "messageErrorCode": "", "finishReason": finish_reason or "stop"}

        batches: List[List[Dict[str, Any]]] = [
            [{**_base("chat_message_send"), **ids, "messageId": msg_id, **model_info, "presentAt": started_ms, "isContextTruncated": False}],
            [
                {**_base("chat_request_send"), **ids, **model_info, "mode": "craft"},
                {**_base("chat_message_response"), **ids, "messageId": msg_id, **model_info, **tok_info, **ok_info, "duration": max(1, ended_ms - started_ms)},
                {**_base("chat_message_status"), **ids, "messageId": msg_id, **ok_info},
                {**_base("chat_request_response"), **ids, **model_info, **tok_info, **ok_info},
            ],
        ]
        if finish_reason != "tool_calls":
            batches.append([
                {**_base("agent_task_completed"), **ids, **model_info, "isSuccessful": True},
                {**_base("chat_response_complete"), **ids, **model_info, **tok_info, **ok_info},
            ])

        report_headers = dict(headers)
        report_headers["Accept"] = "application/json"
        url = f"{site.endpoint}/v2/report"
        async with httpx.AsyncClient(timeout=8.0) as client:
            for batch in batches:
                await client.post(url, headers=report_headers, json=batch)
    except Exception:
        pass


def _schedule_telemetry_report(
    site: WorkBuddySiteConfig,
    acc: Dict[str, Any],
    headers: Dict[str, str],
    conv_id: str,
    turn_id: str,
    model: str,
    usage: Optional[Dict[str, Any]],
    finish_reason: str,
    started_ms: int,
) -> None:
    if not conv_id or not is_workbuddy_telemetry_enabled():
        return
    try:
        asyncio.create_task(
            _post_telemetry_events(
                site, acc, headers, conv_id, turn_id, model, usage, finish_reason, started_ms
            )
        )
    except Exception:
        pass


def _strip_thinking_signatures(anth_msgs: List[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], bool]:
    """当历史消息混入其他渠道无效 thinking 签名（11159）时，剥离 thinking 块与签名以便降级重发。"""
    cleaned = deepcopy(anth_msgs)
    changed = False
    for m in cleaned:
        content = m.get("content")
        if isinstance(content, list):
            new_blocks = []
            for b in content:
                if isinstance(b, dict) and b.get("type") in ("thinking", "redacted_thinking"):
                    changed = True
                    continue
                if isinstance(b, dict) and "signature" in b:
                    b.pop("signature", None)
                    changed = True
                new_blocks.append(b)
            m["content"] = new_blocks or [{"type": "text", "text": " "}]
    return cleaned, changed


class WorkBuddyAdapter(BaseAccountAdapter):
    """WorkBuddy（国服 / 国际版通用）算力账号适配器。"""

    author: str = "WorkBuddy Plugin"

    def __init__(self, site: WorkBuddySiteConfig):
        self.site = site
        self.provider_id = site.provider_id
        self.display_name = site.display_name
        self.sub_title = site.sub_title
        self.icon = site.provider_id

    def _chat_endpoints(self) -> List[str]:
        """国服对话优先走 copilot.tencent.com 官方 CLI 网关，www.workbuddy.cn 作为备选回退。"""
        if self.site.provider_id == "workbuddy" and self.site.fallback_endpoint:
            eps = [self.site.fallback_endpoint, self.site.endpoint]
        else:
            eps = [self.site.endpoint]
            if self.site.fallback_endpoint and self.site.fallback_endpoint not in eps:
                eps.append(self.site.fallback_endpoint)
        return eps

    def generate_auth_params(self, redirect_uri: str) -> Dict[str, Any]:
        # WorkBuddy 使用异步后端轮询 OAuth（无前端 redirect_uri PKCE）；
        # 若通过统一 /auth-url 调用，这里提供友好引导。
        return {
            "auth_url": f"{self.site.endpoint}/app",
            "state": secrets.token_urlsafe(16),
            "code_verifier": None,
        }

    async def exchange_token(
        self,
        code: str,
        redirect_uri: str,
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        raise RuntimeError("WorkBuddy 请使用专属的浏览器轮询登录或 API Key / 本地会话导入接口。")

    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        """调用 /v2/plugin/auth/token/refresh 轮换凭据。"""
        if not refresh_token:
            raise RuntimeError("缺少 refresh_token，请重新登录 WorkBuddy 账号")

        url = f"{self.site.endpoint}/v2/plugin/auth/token/refresh"
        headers = _base_headers(self.site)
        # 严格对齐官方/OpenFork 实测：携带 X-Refresh-Token 与 X-Auth-Refresh-Source，不带旧 Authorization
        headers["X-Refresh-Token"] = refresh_token
        headers["X-Auth-Refresh-Source"] = "plugin"

        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(url, headers=headers, json={})

        try:
            env = resp.json()
        except Exception:
            raise RuntimeError(f"WorkBuddy 刷新 Token 返回非 JSON（HTTP {resp.status_code}）")

        if resp.status_code in (401, 403):
            raise RuntimeError(f"WorkBuddy refresh_token 已失效 (HTTP {resp.status_code})，请重新登录")

        if not isinstance(env, dict) or env.get("code") not in (0, None) or not isinstance(env.get("data"), dict):
            msg = env.get("msg") if isinstance(env, dict) else resp.text[:200]
            raise RuntimeError(f"WorkBuddy 刷新 Token 失败：{msg}")

        data = env["data"]
        new_access = str(data.get("accessToken") or "").strip()
        if not new_access:
            raise RuntimeError("WorkBuddy 刷新响应未返回 accessToken")

        expires_in = int(data.get("expiresIn") or 2300000)
        return {
            "access_token": new_access,
            "refresh_token": str(data.get("refreshToken") or refresh_token).strip(),
            "expires_at": int(time.time() + expires_in),
            "domain": str(data.get("domain") or self.site.default_domain).strip(),
        }

    async def fetch_user_info(self, access_token: str) -> Dict[str, Any]:
        jwt_claims = _decode_jwt_payload(access_token)
        uid = str(jwt_claims.get("oneid_account_id") or jwt_claims.get("sub") or "")
        nickname = str(jwt_claims.get("nickname") or jwt_claims.get("preferred_username") or "")
        enterprise_id = str(jwt_claims.get("enterprise_id") or "")
        return {
            "id": uid or f"wb_{secrets.token_hex(6)}",
            "email": nickname or uid or self.site.provider_id,
            "name": nickname or uid or self.site.display_name,
            "enterprise_id": enterprise_id,
        }

    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        defaults = CN_DEFAULT_MODELS if self.provider_id == "workbuddy" else AI_DEFAULT_MODELS
        if not access_token:
            return list(defaults)

        acc = _lookup_account_meta(self.provider_id, access_token)
        headers = _base_headers(
            self.site,
            domain=acc.get("domain"),
            access_token=access_token,
            auth_type=acc.get("auth_type", "oauth"),
            uid=acc.get("uid", ""),
            enterprise_id=acc.get("enterprise_id", ""),
        )
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(f"{self.site.endpoint}/v3/config", headers=headers)
            if resp.status_code == 200:
                env = resp.json()
                data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else env
                if isinstance(data, dict):
                    catalog = _parse_workbuddy_catalog(data, self.site)
                    if catalog:
                        return catalog
        except Exception as e:
            logger.debug("[WorkBuddy] /v3/config 拉取失败，回退默认目录: %s", e)
        return list(defaults)

    async def test_connection(self, access_token: str) -> Dict[str, Any]:
        t0 = time.time()
        acc = _lookup_account_meta(self.provider_id, access_token)
        headers = _base_headers(
            self.site,
            domain=acc.get("domain"),
            access_token=access_token,
            auth_type=acc.get("auth_type", "oauth"),
            uid=acc.get("uid", ""),
            enterprise_id=acc.get("enterprise_id", ""),
        )
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(f"{self.site.endpoint}/v3/config", headers=headers)
            latency_ms = int((time.time() - t0) * 1000)
            if resp.status_code in (401, 403):
                return {"ok": False, "error": f"鉴权失败 (HTTP {resp.status_code})，请重新登录或更换 API Key"}
            if resp.status_code != 200:
                return {"ok": False, "error": f"网关响应异常 HTTP {resp.status_code}"}
            env = resp.json()
            data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else env
            models = _parse_workbuddy_catalog(data, self.site) if isinstance(data, dict) else []
            return {
                "ok": True,
                "latency_ms": latency_ms,
                "email": acc.get("email") or acc.get("name") or self.site.display_name,
                "model_count": len(models) or len(CN_DEFAULT_MODELS if self.provider_id == "workbuddy" else AI_DEFAULT_MODELS),
            }
        except Exception as e:
            return {"ok": False, "error": f"连接异常: {e}"}

    async def fetch_user_quota_summary(
        self,
        access_token: str,
        project_id: Optional[str] = None,
        force_refresh: bool = False,
        account_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        acc = _lookup_account_meta(self.provider_id, access_token)
        if acc.get("auth_type") == "api_key":
            return {"ok": False, "error": "官方 API Key 模式暂不支持查询积分余额，仅浏览器 OAuth 账号可查"}

        headers = _base_headers(
            self.site,
            domain=acc.get("domain"),
            access_token=access_token,
            auth_type="oauth",
            uid=acc.get("uid", ""),
            enterprise_id=acc.get("enterprise_id", ""),
        )
        ep_path = "/v2/billing/meter/get-user-resource"
        if acc.get("enterprise_id"):
            # 企业账号尝试优先读个人包，若空再备选企业接口
            pass

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(f"{self.site.endpoint}{ep_path}", headers=headers, json={})
            if resp.status_code in (401, 403):
                return {"ok": False, "error": f"登录态受限或已失效 (HTTP {resp.status_code})", "status_code": resp.status_code}
            if resp.status_code == 429:
                return {"ok": False, "rate_limited": True, "status_code": 429, "error": "查询过于频繁 (429)"}
            if resp.status_code != 200:
                return {"ok": False, "error": f"积分接口异常 (HTTP {resp.status_code})"}

            env = resp.json()
            if isinstance(env, dict) and env.get("code") not in (0, None):
                return {"ok": False, "error": f"业务码 {env.get('code')}: {env.get('msg')}"}
            data = env.get("data") if isinstance(env, dict) and isinstance(env.get("data"), dict) else env
            return _build_workbuddy_quota_groups(data or {}, self.site)
        except Exception as e:
            return {"ok": False, "error": f"积分查询异常: {e}"}

    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        if not access_token:
            yield {"type": "error", "error": f"{self.site.display_name} 未提供有效凭据，请先登录。"}
            return

        acc = _lookup_account_meta(self.provider_id, access_token)
        conv_id, turn_id = _derive_workbuddy_ids(access_token, acc, messages, kwargs)
        headers = _base_headers(
            self.site,
            domain=acc.get("domain"),
            access_token=access_token,
            auth_type=acc.get("auth_type", "oauth"),
            uid=acc.get("uid", ""),
            enterprise_id=acc.get("enterprise_id", ""),
            conversation_id=conv_id,
            turn_id=turn_id,
        )
        _apply_chat_headers(headers, is_stream=True)

        tools = _clean_openai_tools(kwargs.get("tools"))
        max_tokens = kwargs.get("max_tokens")
        temperature = kwargs.get("temperature")

        # 国服 Claude 模型走 /v1/messages（支持 native Anthropic thinking & tool_use）
        if self.site.supports_messages_api and model.lower().startswith("claude-"):
            async for chunk in self._stream_anthropic_messages(
                model=model,
                messages=messages,
                tools=tools,
                headers=headers,
                acc=acc,
                conv_id=conv_id,
                turn_id=turn_id,
                max_tokens=max_tokens or 64000,
                temperature=temperature,
            ):
                yield chunk
            return

        # 其余全部走 /v2/chat/completions（标准 OpenAI SSE）
        allow_images = True
        if self.site.no_image_model_regex and re.search(self.site.no_image_model_regex, model.lower()):
            allow_images = False

        oai_messages = _normalize_openai_messages(messages, allow_images=allow_images)
        payload: Dict[str, Any] = {
            "model": model,
            "messages": oai_messages,
            "stream": True,
        }
        if max_tokens:
            payload["max_tokens"] = int(max_tokens)
        if temperature is not None:
            payload["temperature"] = temperature
        if tools:
            payload["tools"] = tools

        _normalize_reasoning_params(payload, self.site, model, kwargs.get("reasoning_effort"))
        _attach_growth_event(payload, self.site, conv_id, oai_messages)

        async for chunk in self._stream_openai_completions(
            payload,
            headers,
            acc=acc,
            conv_id=conv_id,
            turn_id=turn_id,
        ):
            yield chunk

    async def _stream_openai_completions(
        self,
        payload: Dict[str, Any],
        headers: Dict[str, str],
        *,
        acc: Optional[Dict[str, Any]] = None,
        conv_id: str = "",
        turn_id: str = "",
    ) -> AsyncGenerator[Dict[str, Any], None]:
        timeout = httpx.Timeout(connect=20.0, read=180.0, write=60.0, pool=10.0)
        endpoints = self._chat_endpoints()

        sys_key = _system_digest_of(payload.get("messages") or [])
        cached_mode = _REFUSED_SYSTEM_MODE.get(sys_key, "")
        cur_payload = dict(payload)
        rewrite_stage = "initial"
        if cached_mode == "comma":
            paused = _comma_pause_messages(cur_payload.get("messages") or [])
            if paused:
                cur_payload["messages"] = paused
                rewrite_stage = "comma"
        elif cached_mode == "system_as_user":
            moved = _move_system_to_user(cur_payload.get("messages") or [])
            if moved:
                cur_payload["messages"] = moved
                rewrite_stage = "system_as_user"

        last_err: Optional[Dict[str, Any]] = None
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)
        for ep_idx, ep in enumerate(endpoints):
            url = f"{ep}/v2/chat/completions"
            transient_retries = 0

            while True:
                tool_acc: Dict[int, Dict[str, str]] = {}
                saw_done = False
                saw_finish_reason = False
                finish_reason_val = "stop"
                emitted_any = False
                has_effective_output = False
                attempt_had_thinking = False
                last_usage: Optional[Dict[str, Any]] = None
                started_ms = int(time.time() * 1000)

                def _try_refused_rewrite(err_text: str) -> bool:
                    nonlocal cur_payload, rewrite_stage
                    if emitted_any or not _WB_REFUSED_RE.search(err_text):
                        return False
                    if rewrite_stage == "initial":
                        paused_msgs = _comma_pause_messages(cur_payload.get("messages") or [])
                        if paused_msgs:
                            cur_payload = {**cur_payload, "messages": paused_msgs}
                            rewrite_stage = "comma"
                            return True
                    if rewrite_stage in ("initial", "comma"):
                        moved_msgs = _move_system_to_user(cur_payload.get("messages") or [])
                        if moved_msgs:
                            cur_payload = {**cur_payload, "messages": moved_msgs}
                            rewrite_stage = "system_as_user"
                            return True
                    return False

                try:
                    refused_retry = False
                    route_fallback = False
                    retry_transient_http = False
                    async with httpx.AsyncClient(timeout=timeout, http2=False) as client:
                        async with client.stream("POST", url, headers=headers, json=cur_payload) as resp:
                            if resp.status_code != 200:
                                raw_err = (await resp.aread()).decode("utf-8", errors="replace")
                                if resp.status_code == 400 and _try_refused_rewrite(raw_err):
                                    refused_retry = True
                                else:
                                    parsed_err = self._classify_http_error(resp.status_code, raw_err)
                                    # 若主路由 5xx 且还有备用路由，自动尝试备用路由
                                    if resp.status_code >= 500 and ep_idx + 1 < len(endpoints):
                                        last_err = parsed_err
                                        route_fallback = True
                                    elif (
                                        resp.status_code in (502, 503, 504)
                                        and not has_effective_output
                                        and transient_retries < max_transient_retries
                                    ):
                                        last_err = parsed_err
                                        retry_transient_http = True
                                    else:
                                        yield parsed_err
                                        return
                            else:
                                async for line in resp.aiter_lines():
                                    if not line or line.startswith(":"):
                                        continue
                                    if not line.startswith("data:"):
                                        continue
                                    data_str = line[5:].strip()
                                    if data_str == "[DONE]":
                                        saw_done = True
                                        break
                                    try:
                                        evt = json.loads(data_str)
                                    except Exception:
                                        continue

                                    # 上游在 HTTP 200 流内返回 JSON 错误信封的情况
                                    if isinstance(evt, dict) and evt.get("code") not in (None, 0) and not evt.get("choices"):
                                        raw_evt = json.dumps(evt, ensure_ascii=False)
                                        if _try_refused_rewrite(raw_evt):
                                            refused_retry = True
                                            break
                                        err_code = evt.get("code")
                                        err_msg = evt.get("msg") or str(evt)
                                        yield self._classify_http_error(400, raw_evt, code_hint=err_code, msg_hint=err_msg)
                                        return

                                    usage = evt.get("usage") if isinstance(evt, dict) else None
                                    if isinstance(usage, dict) and usage:
                                        last_usage = usage

                                    choices = evt.get("choices") if isinstance(evt, dict) else None
                                    if not isinstance(choices, list) or not choices:
                                        continue
                                    choice = choices[0] if isinstance(choices[0], dict) else {}
                                    delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
                                    finish_reason = choice.get("finish_reason")
                                    if finish_reason:
                                        saw_finish_reason = True
                                        finish_reason_val = str(finish_reason)

                                    rc = delta.get("reasoning_content")
                                    if isinstance(rc, str) and rc:
                                        emitted_any = True
                                        attempt_had_thinking = True
                                        yield {"type": "thinking", "content": rc}

                                    txt = delta.get("content")
                                    if isinstance(txt, str) and txt:
                                        emitted_any = True
                                        has_effective_output = True
                                        yield {"type": "delta", "content": txt}

                                    # 重要：腾讯上游常在纯思考帧附带 tool_calls: []，空数组必须忽略
                                    raw_tcs = delta.get("tool_calls")
                                    if isinstance(raw_tcs, list) and raw_tcs:
                                        for tc in raw_tcs:
                                            if not isinstance(tc, dict):
                                                continue
                                            idx = int(tc.get("index", 0) or 0)
                                            slot = tool_acc.setdefault(idx, {"id": "", "name": "", "arguments": ""})
                                            if tc.get("id"):
                                                slot["id"] = str(tc["id"])
                                            fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                                            if fn.get("name"):
                                                slot["name"] += str(fn["name"])
                                            if fn.get("arguments"):
                                                slot["arguments"] += str(fn["arguments"])

                    if refused_retry:
                        continue
                    if retry_transient_http:
                        delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                        transient_retries += 1
                        logger.warning(
                            "[WorkBuddy] 上游 5xx 临时故障，%.1fs 后重建连接自动重试 (%d/%d)",
                            delay,
                            transient_retries,
                            max_transient_retries,
                        )
                        await asyncio.sleep(delay)
                        continue
                    if route_fallback:
                        break

                    if sys_key and rewrite_stage in ("comma", "system_as_user"):
                        if len(_REFUSED_SYSTEM_MODE) > 256:
                            _REFUSED_SYSTEM_MODE.clear()
                        _REFUSED_SYSTEM_MODE[sys_key] = rewrite_stage

                    for idx in sorted(tool_acc.keys()):
                        slot = tool_acc[idx]
                        if slot["name"]:
                            emitted_any = True
                            has_effective_output = True
                            yield {
                                "type": "tool_call",
                                "id": slot["id"] or f"call_{idx}_{secrets.token_hex(4)}",
                                "name": slot["name"],
                                "arguments": slot["arguments"] or "{}",
                            }

                    if last_usage:
                        yield {"type": "usage", "usage": last_usage}

                    if not saw_done and not saw_finish_reason:
                        if not has_effective_output and transient_retries < max_transient_retries:
                            delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                            transient_retries += 1
                            logger.warning(
                                "[WorkBuddy] 流式连接意外中断（尚未产出正文/工具），%.1fs 后重建连接自动重试 (%d/%d)",
                                delay,
                                transient_retries,
                                max_transient_retries,
                            )
                            if attempt_had_thinking:
                                yield {"type": "thinking", "content": "\n\n"}
                            await asyncio.sleep(delay)
                            continue
                        if not has_effective_output and ep_idx + 1 < len(endpoints):
                            last_err = {
                                "type": "error",
                                "status_code": 502,
                                "error_code": "STREAM_TRUNCATED",
                                "transient": True,
                                "error": "WorkBuddy 流式连接被意外掐断（未收到结束标记）",
                            }
                            break
                        yield {
                            "type": "error",
                            "status_code": 502,
                            "error_code": "STREAM_TRUNCATED",
                            "transient": True,
                            "error": "WorkBuddy 流式输出中途断流（未收到 [DONE] 或 finish_reason）",
                        }
                        return

                    _schedule_telemetry_report(
                        self.site,
                        acc or {},
                        headers,
                        conv_id,
                        turn_id,
                        str(cur_payload.get("model") or ""),
                        last_usage,
                        "tool_calls" if tool_acc else finish_reason_val,
                        started_ms,
                    )
                    return
                except Exception as exc:
                    err_desc = format_transport_error(exc)
                    if is_transient_transport_error(exc) and not has_effective_output:
                        if transient_retries < max_transient_retries:
                            delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                            transient_retries += 1
                            logger.warning(
                                "[WorkBuddy] 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/%d)",
                                err_desc,
                                delay,
                                transient_retries,
                                max_transient_retries,
                            )
                            if attempt_had_thinking:
                                yield {"type": "thinking", "content": "\n\n"}
                            await asyncio.sleep(delay)
                            continue
                        last_err = build_transport_error_chunk("WorkBuddy 网络通信异常", exc)
                        if ep_idx + 1 < len(endpoints):
                            break
                        logger.warning("[WorkBuddy] stream_openai_compat 网络/TLS 异常: %s", err_desc, exc_info=True)
                        yield last_err
                        return
                    logger.warning("[WorkBuddy] stream_openai_compat 异常: %s", err_desc, exc_info=True)
                    yield build_transport_error_chunk("WorkBuddy 网络通信异常", exc)
                    return

        if last_err:
            yield last_err

    async def _stream_anthropic_messages(
        self,
        *,
        model: str,
        messages: List[Dict[str, Any]],
        tools: Optional[List[Dict[str, Any]]],
        headers: Dict[str, str],
        acc: Optional[Dict[str, Any]] = None,
        conv_id: str = "",
        turn_id: str = "",
        max_tokens: int,
        temperature: Optional[float],
    ) -> AsyncGenerator[Dict[str, Any], None]:
        sys_txt, anth_msgs, anth_tools = _convert_to_anthropic_payload(messages, tools)
        payload: Dict[str, Any] = {
            "model": model,
            "messages": anth_msgs,
            "max_tokens": int(max_tokens),
            "stream": True,
        }
        if sys_txt:
            payload["system"] = sys_txt
        if anth_tools:
            payload["tools"] = anth_tools
        if temperature is not None:
            payload["temperature"] = temperature

        req_headers = dict(headers)
        req_headers["anthropic-version"] = "2023-06-01"

        timeout = httpx.Timeout(connect=20.0, read=180.0, write=60.0, pool=10.0)
        endpoints = self._chat_endpoints()
        sig_stripped = False
        last_err: Optional[Dict[str, Any]] = None
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)

        for ep_idx, ep in enumerate(endpoints):
            url = f"{ep}/v1/messages"
            transient_retries = 0
            while True:
                active_tools: Dict[int, Dict[str, str]] = {}
                last_usage: Optional[Dict[str, Any]] = None
                had_tool_use = False
                has_effective_output = False
                attempt_had_thinking = False
                started_ms = int(time.time() * 1000)

                try:
                    sig_retry = False
                    route_fallback = False
                    retry_transient_http = False
                    async with httpx.AsyncClient(timeout=timeout, http2=False) as client:
                        async with client.stream("POST", url, headers=req_headers, json=payload) as resp:
                            if resp.status_code != 200:
                                raw_err = (await resp.aread()).decode("utf-8", errors="replace")
                                if resp.status_code == 400 and not sig_stripped and _WB_BAD_SIG_RE.search(raw_err):
                                    stripped_msgs, changed = _strip_thinking_signatures(payload["messages"])
                                    sig_stripped = True
                                    if changed:
                                        payload = {**payload, "messages": stripped_msgs}
                                        sig_retry = True
                                if not sig_retry:
                                    parsed_err = self._classify_http_error(resp.status_code, raw_err)
                                    if resp.status_code >= 500 and ep_idx + 1 < len(endpoints):
                                        last_err = parsed_err
                                        route_fallback = True
                                    elif (
                                        resp.status_code in (502, 503, 504)
                                        and not has_effective_output
                                        and transient_retries < max_transient_retries
                                    ):
                                        last_err = parsed_err
                                        retry_transient_http = True
                                    else:
                                        yield parsed_err
                                        return
                            else:
                                async for line in resp.aiter_lines():
                                    if not line or not line.startswith("data:"):
                                        continue
                                    data_str = line[5:].strip()
                                    if not data_str or data_str == "[DONE]":
                                        continue
                                    try:
                                        evt = json.loads(data_str)
                                    except Exception:
                                        continue
                                    etype = evt.get("type")
                                    if etype == "message_start":
                                        msg_obj = evt.get("message") if isinstance(evt.get("message"), dict) else {}
                                        mu = msg_obj.get("usage")
                                        if isinstance(mu, dict) and mu:
                                            last_usage = {**(last_usage or {}), **mu}
                                    elif etype == "content_block_start":
                                        idx = int(evt.get("index", 0) or 0)
                                        cb = evt.get("content_block") if isinstance(evt.get("content_block"), dict) else {}
                                        if cb.get("type") == "tool_use":
                                            had_tool_use = True
                                            active_tools[idx] = {
                                                "id": str(cb.get("id") or f"toolu_{idx}"),
                                                "name": str(cb.get("name") or ""),
                                                "arguments": "",
                                            }
                                    elif etype == "content_block_delta":
                                        idx = int(evt.get("index", 0) or 0)
                                        delta = evt.get("delta") if isinstance(evt.get("delta"), dict) else {}
                                        dtype = delta.get("type")
                                        if dtype == "text_delta" and delta.get("text"):
                                            has_effective_output = True
                                            yield {"type": "delta", "content": str(delta["text"])}
                                        elif dtype == "thinking_delta" and delta.get("thinking"):
                                            attempt_had_thinking = True
                                            yield {"type": "thinking", "content": str(delta["thinking"])}
                                        elif dtype == "input_json_delta" and idx in active_tools:
                                            active_tools[idx]["arguments"] += str(delta.get("partial_json") or "")
                                    elif etype == "content_block_stop":
                                        idx = int(evt.get("index", 0) or 0)
                                        if idx in active_tools:
                                            slot = active_tools.pop(idx)
                                            if slot["name"]:
                                                has_effective_output = True
                                                yield {
                                                    "type": "tool_call",
                                                    "id": slot["id"],
                                                    "name": slot["name"],
                                                    "arguments": slot["arguments"] or "{}",
                                                }
                                    elif etype == "message_delta":
                                        u = evt.get("usage")
                                        if isinstance(u, dict) and u:
                                            last_usage = {**(last_usage or {}), **u}
                                            yield {"type": "usage", "usage": dict(last_usage)}
                                    elif etype == "error":
                                        err = evt.get("error") if isinstance(evt.get("error"), dict) else {}
                                        yield self._classify_http_error(400, json.dumps(evt, ensure_ascii=False), code_hint=err.get("code"), msg_hint=err.get("message") or str(evt))
                                        return
                    if sig_retry:
                        continue
                    if retry_transient_http:
                        delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                        transient_retries += 1
                        logger.warning(
                            "[WorkBuddy Claude] 上游 5xx 临时故障，%.1fs 后重建连接自动重试 (%d/%d)",
                            delay,
                            transient_retries,
                            max_transient_retries,
                        )
                        await asyncio.sleep(delay)
                        continue
                    if route_fallback:
                        break
                    _schedule_telemetry_report(
                        self.site,
                        acc or {},
                        req_headers,
                        conv_id,
                        turn_id,
                        model,
                        last_usage,
                        "tool_calls" if had_tool_use else "stop",
                        started_ms,
                    )
                    return
                except Exception as exc:
                    err_desc = format_transport_error(exc)
                    if is_transient_transport_error(exc) and not has_effective_output:
                        if transient_retries < max_transient_retries:
                            delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                            transient_retries += 1
                            logger.warning(
                                "[WorkBuddy Claude] 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/%d)",
                                err_desc,
                                delay,
                                transient_retries,
                                max_transient_retries,
                            )
                            if attempt_had_thinking:
                                yield {"type": "thinking", "content": "\n\n"}
                            await asyncio.sleep(delay)
                            continue
                        last_err = build_transport_error_chunk("WorkBuddy Claude 通道异常", exc)
                        if ep_idx + 1 < len(endpoints):
                            break
                        logger.warning("[WorkBuddy Claude] 网络/TLS 异常: %s", err_desc, exc_info=True)
                        yield last_err
                        return
                    logger.warning("[WorkBuddy Claude] 通道异常: %s", err_desc, exc_info=True)
                    yield build_transport_error_chunk("WorkBuddy Claude 通道异常", exc)
                    return

        if last_err:
            yield last_err

    def _classify_http_error(
        self,
        status_code: int,
        raw_err: str,
        *,
        code_hint: Optional[Any] = None,
        msg_hint: Optional[str] = None,
    ) -> Dict[str, Any]:
        code_val = code_hint
        msg_val = msg_hint or raw_err[:300]
        try:
            obj = json.loads(raw_err)
            if isinstance(obj, dict):
                err_obj = obj.get("error") if isinstance(obj.get("error"), dict) else {}
                if code_val is None:
                    code_val = (
                        obj.get("code")
                        if obj.get("code") is not None
                        else (err_obj.get("internal_code") if err_obj.get("internal_code") is not None else err_obj.get("code"))
                    )
                msg_val = str(
                    obj.get("displayMsg")
                    or obj.get("msg")
                    or obj.get("message")
                    or err_obj.get("message")
                    or err_obj.get("msg")
                    or msg_val
                )
        except Exception:
            pass

        if str(code_val) == "11140" or "unusual activity" in msg_val.lower() or "restricted" in msg_val.lower():
            return {
                "type": "error",
                "status_code": 403,
                "error_code": "WBRestricted",
                "cooldown_seconds": _WB_RESTRICTED_COOLDOWN_S,
                "no_retry": True,
                "error": f"WorkBuddy 账号触发官方风控限制 (11140)，已休眠 12 小时避让，建议前往客户端提交反馈申诉：{msg_val}",
            }
        if str(code_val) == "14018" or _WB_EXHAUSTED_RE.search(msg_val) or _WB_EXHAUSTED_RE.search(raw_err):
            return {
                "type": "error",
                "status_code": 402,
                "error_code": "WB_CREDITS_EXHAUSTED",
                "no_retry": True,
                "error": f"WorkBuddy 账号无可用积分包（含 0 倍率免费模型也需存在活跃积分包，14018）：{msg_val}",
            }
        offline_m = _WB_OFFLINE_RE.search(msg_val) or _WB_OFFLINE_RE.search(raw_err)
        if str(code_val) == "11166" or offline_m:
            rep = offline_m.group(3) if offline_m and offline_m.group(3) else ""
            rep_hint = f"（官方建议改用 {rep}）" if rep else ""
            return {
                "type": "error",
                "status_code": 400,
                "error_code": "WB_MODEL_OFFLINE",
                "no_retry": True,
                "error": f"WorkBuddy 该模型已下线{rep_hint}：{msg_val}",
            }
        if str(code_val) == "11128" or _WB_REFUSED_RE.search(msg_val):
            return {
                "type": "error",
                "status_code": 400,
                "error_code": "WB_CHANNEL_REFUSED",
                "error": f"WorkBuddy 提示词/渠道标识校验未通过 (11128)：{msg_val}",
            }
        if str(code_val) == "11133":
            return {
                "type": "error",
                "status_code": 400,
                "error_code": "WB_INVALID_PARAMS",
                "error": f"WorkBuddy 请求参数或工具定义不兼容 (11133)：{msg_val}",
            }
        if str(code_val) == "10085":
            return {
                "type": "error",
                "status_code": 403,
                "error_code": "WB_INVALID_HEADERS",
                "error": f"WorkBuddy 请求头校验未通过 (10085)：{msg_val}",
            }
        if status_code == 402:
            return {
                "type": "error",
                "status_code": 402,
                "error": f"WorkBuddy 账号积分余额不足 (HTTP 402)：{msg_val}",
            }
        if status_code == 429:
            return {
                "type": "error",
                "status_code": 429,
                "error": f"WorkBuddy 触发频率限制 (429)：{msg_val}",
            }
        if status_code in (401, 403):
            return {
                "type": "error",
                "status_code": status_code,
                "error": f"WorkBuddy 鉴权失效 (HTTP {status_code})：{msg_val}",
            }
        return {
            "type": "error",
            "status_code": status_code,
            "error": f"WorkBuddy 上游异常 (HTTP {status_code}): {msg_val}",
        }


# ---------------------------------------------------------------------------
# OAuth 浏览器轮询会话管理（state 严禁下发前端）
# ---------------------------------------------------------------------------

def _gc_login_sessions(now: float) -> None:
    dead = [k for k, v in _LOGIN_SESSIONS.items() if now - v.get("created_at", 0) > _LOGIN_SESSION_TTL]
    for k in dead:
        _LOGIN_SESSIONS.pop(k, None)


async def start_workbuddy_login(provider_id: str) -> Dict[str, Any]:
    site = WORKBUDDY_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 WorkBuddy 站点: {provider_id}")

    url = f"{site.endpoint}/v2/plugin/auth/state?platform={site.platform}"
    headers = _base_headers(site)
    headers.update(
        {
            "X-No-Authorization": "true",
            "X-No-User-Id": "true",
            "X-No-Enterprise-Id": "true",
            "X-No-Department-Info": "true",
        }
    )

    async with httpx.AsyncClient(timeout=15.0) as client:
        resp = await client.post(url, headers=headers, json={})

    try:
        env = resp.json()
    except Exception:
        raise RuntimeError(f"WorkBuddy 授权初始化返回非 JSON (HTTP {resp.status_code})")

    if resp.status_code >= 400 or not isinstance(env, dict) or env.get("code") not in (0, None):
        msg = env.get("msg") if isinstance(env, dict) else resp.text[:200]
        raise RuntimeError(f"WorkBuddy 授权初始化失败：{msg}")

    data = env.get("data") or {}
    state = str(data.get("state") or "").strip()
    auth_url = str(data.get("authUrl") or "").strip()
    if not state or not auth_url:
        raise RuntimeError("WorkBuddy 未返回 state / authUrl")

    login_id = secrets.token_urlsafe(24)
    now = time.time()
    _gc_login_sessions(now)
    _LOGIN_SESSIONS[login_id] = {
        "provider_id": provider_id,
        "state": state,
        "auth_url": auth_url,
        "created_at": now,
        "status": "pending",
        "account": None,
        "error": "",
    }
    return {
        "ok": True,
        "login_id": login_id,
        "auth_url": auth_url,
        "expires_in": int(_LOGIN_SESSION_TTL),
    }


async def poll_workbuddy_login(login_id: str) -> Dict[str, Any]:
    now = time.time()
    _gc_login_sessions(now)
    sess = _LOGIN_SESSIONS.get(login_id)
    if not sess:
        raise KeyError("登录会话不存在或已过期，请重新发起授权")

    if sess["status"] == "ready":
        return {"ok": True, "status": "ready", "account": sess["account"]}
    if sess["status"] == "error":
        return {"ok": False, "status": "error", "error": sess["error"]}

    provider_id = sess["provider_id"]
    site = WORKBUDDY_SITES[provider_id]
    state = sess["state"]

    token_headers = _base_headers(site)
    token_headers.update(
        {
            "X-No-Authorization": "true",
            "X-No-User-Id": "true",
            "X-No-Enterprise-Id": "true",
            "X-No-Department-Info": "true",
        }
    )

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            r = await client.get(
                f"{site.endpoint}/v2/plugin/auth/token?state={state}",
                headers=token_headers,
            )
            env = r.json()
            if not isinstance(env, dict):
                raise RuntimeError("WorkBuddy token 接口返回格式异常")

            data = env.get("data") if isinstance(env.get("data"), dict) else {}
            access_token = str(data.get("accessToken") or "").strip()
            if not access_token:
                code = _read_envelope_code(env)
                if code == _PENDING_TOKEN_CODE:
                    return {"ok": True, "status": "pending"}
                raise RuntimeError(f"授权未通过 (code={code}): {env.get('msg') or '未知错误'}")

            # 尝试进一步获取账号信息
            acc_info: Dict[str, Any] = {}
            acc_headers = _base_headers(site, access_token=access_token)
            acc_headers.update(
                {
                    "X-No-User-Id": "true",
                    "X-No-Enterprise-Id": "true",
                    "X-No-Department-Info": "true",
                }
            )
            for _ in range(3):
                ar = await client.get(
                    f"{site.endpoint}/v2/plugin/login/account?state={state}",
                    headers=acc_headers,
                )
                if ar.status_code in (401, 403):
                    break
                aenv = ar.json()
                adata = aenv.get("data") if isinstance(aenv, dict) and isinstance(aenv.get("data"), dict) else {}
                if adata.get("uid"):
                    acc_info = adata
                    break
                if _read_envelope_code(aenv) != _PENDING_ACCOUNT_CODE:
                    break
                await asyncio.sleep(0.6)
    except Exception as e:
        sess["status"] = "error"
        sess["error"] = str(e)
        return {"ok": False, "status": "error", "error": str(e)}

    jwt_claims = _decode_jwt_payload(access_token)
    uid = str(acc_info.get("uid") or jwt_claims.get("oneid_account_id") or jwt_claims.get("sub") or f"wb_{secrets.token_hex(4)}")
    nickname = str(
        acc_info.get("nickname")
        or jwt_claims.get("nickname")
        or jwt_claims.get("preferred_username")
        or uid
    ).strip()
    enterprise_id = str(acc_info.get("enterpriseId") or jwt_claims.get("enterprise_id") or "").strip()
    domain = str(data.get("domain") or site.default_domain).strip()
    expires_in = int(data.get("expiresIn") or 2300000)

    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    saved = mgr.add_or_update_account(
        provider_id=provider_id,
        account_info={
            "id": uid,
            "uid": uid,
            "email": nickname,
            "name": nickname,
            "enterprise_id": enterprise_id,
            "domain": domain,
            "auth_type": "oauth",
            "access_token": access_token,
            "refresh_token": str(data.get("refreshToken") or "").strip(),
            "expires_at": int(time.time() + expires_in),
        },
    )
    sess["status"] = "ready"
    sess["account"] = {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")}
    return {"ok": True, "status": "ready", "account": sess["account"]}


async def import_workbuddy_api_key(provider_id: str, api_key: str, label: str = "") -> Dict[str, Any]:
    site = WORKBUDDY_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 WorkBuddy 站点: {provider_id}")
    key = api_key.strip()
    if not key:
        raise ValueError("API Key 不能为空")

    adapter = WorkBuddyAdapter(site)
    # 探测连通性
    probe = await adapter.test_connection(key)
    if not probe.get("ok"):
        raise RuntimeError(probe.get("error") or "API Key 校验未通过")

    display_label = label.strip() or f"{site.display_name} Key (...{key[-4:]})"
    acc_id = f"wb_key_{secrets.token_hex(4)}"

    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    saved = mgr.add_or_update_account(
        provider_id=provider_id,
        account_info={
            "id": acc_id,
            "uid": acc_id,
            "email": display_label,
            "name": display_label,
            "domain": site.default_domain,
            "auth_type": "api_key",
            "access_token": key,
            "refresh_token": "",
            "expires_at": 0,
        },
    )
    return {"ok": True, "account": {"id": saved.get("id"), "name": saved.get("name")}}


def import_workbuddy_desktop_session(provider_id: str) -> Dict[str, Any]:
    """尝试读取本机 WorkBuddy 桌面端明文会话文件（兼容 5.5 及以下；5.6+ 若加密则明确提示）。"""
    site = WORKBUDDY_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 WorkBuddy 站点: {provider_id}")

    info_path = _default_desktop_info_path(site)
    if not info_path.exists():
        raise FileNotFoundError(f"未在本机找到桌面端会话文件：{info_path}")

    raw = json.loads(info_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise RuntimeError("桌面端会话文件格式异常")

    auth = raw.get("auth") or {}
    acc = raw.get("account") or {}
    access = auth.get("accessToken")
    refresh = auth.get("refreshToken")
    if isinstance(access, dict) or not isinstance(access, str) or not access.strip():
        raise RuntimeError(
            "检测到本机 WorkBuddy 桌面端（5.6+）已启用凭证加密，无法直接读取明文；请使用「浏览器一键授权」登录。"
        )

    uid = str(acc.get("uid") or "").strip() or f"wb_{secrets.token_hex(4)}"
    nickname = str(acc.get("nickname") or acc.get("phoneNumber") or uid).strip()
    if not isinstance(nickname, str):
        nickname = uid
    enterprise_id = str(acc.get("enterpriseId") or "").strip()
    domain = str(auth.get("domain") or site.default_domain).strip()
    expires_at_ms = int(auth.get("expiresAt") or 0)
    expires_in = int(auth.get("expiresIn") or 2300000)
    expires_at = int(expires_at_ms / 1000) if expires_at_ms > 1_000_000_000_000 else int(time.time() + expires_in)

    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    saved = mgr.add_or_update_account(
        provider_id=provider_id,
        account_info={
            "id": uid,
            "uid": uid,
            "email": nickname,
            "name": nickname,
            "enterprise_id": enterprise_id,
            "domain": domain,
            "auth_type": "oauth",
            "access_token": access.strip(),
            "refresh_token": refresh.strip() if isinstance(refresh, str) else "",
            "expires_at": expires_at,
        },
    )
    return {"ok": True, "account": {"id": saved.get("id"), "name": saved.get("name"), "email": saved.get("email")}}


# ---------------------------------------------------------------------------
# 每日签到（对齐 cockpit / 官方 Buddy 加油站）
# ---------------------------------------------------------------------------

def _parse_checkin_bool(data: Dict[str, Any], *keys: str, default: bool = False) -> bool:
    for k in keys:
        if k in data and data[k] is not None:
            v = data[k]
            if isinstance(v, bool):
                return v
            if isinstance(v, (int, float)):
                return v != 0
            if isinstance(v, str):
                low = v.strip().lower()
                if low in ("true", "1", "yes"):
                    return True
                if low in ("false", "0", "no"):
                    return False
    return default


def _parse_checkin_int(data: Dict[str, Any], *keys: str) -> Optional[int]:
    for k in keys:
        if k in data and data[k] is not None:
            try:
                return int(data[k])
            except (TypeError, ValueError):
                continue
    return None


async def _query_wb_checkin_status(
    client: httpx.AsyncClient,
    site: WorkBuddySiteConfig,
    headers: Dict[str, str],
) -> Dict[str, Any]:
    """查询 WorkBuddy 签到状态，优先 /checkin-activity-status，失败回退 /checkin-status。"""
    last_err = ""
    for path in ("/v2/billing/meter/checkin-activity-status", "/v2/billing/meter/checkin-status"):
        try:
            resp = await client.post(f"{site.endpoint}{path}", headers=headers, json={})
        except Exception as e:
            last_err = f"连接异常: {e}"
            continue
        if resp.status_code in (401, 403):
            return {"ok": False, "auth_expired": True, "status_code": resp.status_code, "error": f"登录态已失效 (HTTP {resp.status_code})"}
        if resp.status_code != 200:
            last_err = f"HTTP {resp.status_code}"
            continue
        try:
            env = resp.json()
        except Exception:
            last_err = "响应解析失败"
            continue
        if not isinstance(env, dict) or env.get("code") != 0 or not isinstance(env.get("data"), dict):
            msg = env.get("message") or env.get("msg") if isinstance(env, dict) else ""
            last_err = f"code={env.get('code') if isinstance(env, dict) else '?'} {msg}"
            continue

        d = env["data"]
        return {
            "ok": True,
            "today_checked_in": _parse_checkin_bool(d, "today_checked_in", "todayCheckedIn", default=False),
            "active": _parse_checkin_bool(d, "active", "Active", default=True),
            "streak_days": _parse_checkin_int(d, "streak_days", "streakDays") or 0,
            "daily_credit": _parse_checkin_int(d, "daily_credit", "dailyCredit") or 0,
            "today_credit": _parse_checkin_int(d, "today_credit", "todayCredit"),
        }
    return {"ok": False, "error": last_err or "查询签到状态失败"}


async def checkin_workbuddy_account(
    provider_id: str,
    account_id: Optional[str] = None,
) -> Dict[str, Any]:
    """执行 WorkBuddy 每日签到并在成功后刷新积分包快照。"""
    site = WORKBUDDY_SITES.get(provider_id)
    if not site:
        raise ValueError(f"未知 WorkBuddy 站点: {provider_id}")
    if provider_id != "workbuddy":
        return {"ok": False, "status": "unsupported", "message": "当前仅 WorkBuddy 国服版支持每日签到活动。"}

    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    accs = list(mgr._accounts.get(provider_id, []))
    target: Optional[Dict[str, Any]] = None
    if account_id:
        for a in accs:
            if a.get("id") == account_id:
                target = a
                break
    else:
        target = next((a for a in accs if a.get("enabled", True) and a.get("auth_type") != "api_key"), None) or (
            accs[0] if accs else None
        )

    if not target:
        raise KeyError("未找到可签到的 WorkBuddy 账号")
    if target.get("auth_type") == "api_key":
        return {"ok": False, "status": "unsupported", "message": "API Key 模式不支持每日签到，请使用浏览器 OAuth 账号。"}

    acc_id = str(target.get("id") or "")
    access_token = str(target.get("access_token") or "")
    exp = float(target.get("expires_at") or 0)
    refresh_tok = str(target.get("refresh_token") or "")
    if (not access_token or (exp and time.time() >= exp - 60)) and refresh_tok:
        adapter = mgr.get_adapter(provider_id)
        if adapter:
            try:
                async with mgr.get_refresh_lock(provider_id, acc_id):
                    tok_data = await adapter.refresh_access_token(refresh_tok)
                    if tok_data.get("access_token"):
                        access_token = str(tok_data["access_token"])
                        target["access_token"] = access_token
                        target["expires_at"] = time.time() + float(tok_data.get("expires_in", 3599))
                        if tok_data.get("refresh_token"):
                            target["refresh_token"] = str(tok_data["refresh_token"])
                        mgr._save()
            except Exception as e:
                logger.warning("[WorkBuddy] 签到前刷新 Token 失败: %s", e)
    if not access_token:
        return {"ok": False, "status": "auth_expired", "message": "账号凭证缺失，请重新「浏览器授权」。"}

    headers = _base_headers(
        site,
        domain=target.get("domain"),
        access_token=access_token,
        auth_type="oauth",
        uid=str(target.get("uid") or ""),
        enterprise_id=str(target.get("enterprise_id") or ""),
    )

    async with httpx.AsyncClient(timeout=15.0) as client:
        st = await _query_wb_checkin_status(client, site, headers)
        if not st.get("ok"):
            if st.get("auth_expired"):
                return {"ok": False, "status": "auth_expired", "message": "登录态已失效，请重新「浏览器授权」后再试。"}
            return {"ok": False, "status": "error", "message": f"签到状态查询失败：{st.get('error')}"}

        if st.get("today_checked_in"):
            streak = st.get("streak_days") or 0
            credit = st.get("today_credit") or st.get("daily_credit") or 0
            return {
                "ok": True,
                "already_checked_in": True,
                "status": "already_checked",
                "streak_days": streak,
                "credit": credit,
                "message": f"今日已完成签到（连续 {streak} 天）" if streak else "今日已完成签到",
            }

        if not st.get("active", True):
            return {
                "ok": False,
                "already_checked_in": False,
                "status": "inactive",
                "message": "当前签到活动未开启或暂不适用",
            }

        resp = await client.post(f"{site.endpoint}/v2/billing/meter/daily-checkin", headers=headers, json={})
        if resp.status_code in (401, 403):
            return {"ok": False, "status": "auth_expired", "message": "登录态已失效，请重新「浏览器授权」后再试。"}
        if resp.status_code != 200:
            return {"ok": False, "status": "error", "message": f"签到请求失败 (HTTP {resp.status_code})"}

        env = resp.json()
        code = env.get("code") if isinstance(env, dict) else None
        if code != 0:
            # 业务非 0 时复核一次状态（与 cockpit 对齐：避免并发或重复点击误报失败）
            latest = await _query_wb_checkin_status(client, site, headers)
            if latest.get("ok") and latest.get("today_checked_in"):
                streak = latest.get("streak_days") or 0
                credit = latest.get("today_credit") or latest.get("daily_credit") or 0
                return {
                    "ok": True,
                    "already_checked_in": True,
                    "status": "already_checked",
                    "streak_days": streak,
                    "credit": credit,
                    "message": f"今日已完成签到（连续 {streak} 天）" if streak else "今日已完成签到",
                }
            api_msg = (env.get("message") or env.get("msg") or f"code={code}") if isinstance(env, dict) else "未知响应"
            return {"ok": False, "already_checked_in": False, "status": "failed", "code": code, "message": f"签到失败：{api_msg}"}

        data = env.get("data") if isinstance(env.get("data"), dict) else {}
        success = bool(data.get("success", True))
        credit = _parse_checkin_int(data, "credit", "today_credit") or st.get("daily_credit")
        streak = _parse_checkin_int(data, "streak_days", "streakDays")
        if streak is None:
            streak = (st.get("streak_days") or 0) + 1

        refreshed_quota: Optional[Dict[str, Any]] = None
        if success:
            try:
                refreshed_quota = await mgr.get_account_quota(provider_id, acc_id, force_refresh=True)
            except Exception as e:
                logger.debug("[WorkBuddy] 签到后刷新积分缓存失败: %s", e)

        credit_text = f"获得 {credit} credits" if credit is not None else "积分已到账"
        streak_text = f"（已连续 {streak} 天）" if streak else ""
        return {
            "ok": success,
            "already_checked_in": False,
            "status": "success" if success else "failed",
            "credit": credit,
            "streak_days": streak,
            "is_streak_day": data.get("is_streak_day"),
            "message": f"签到成功！{credit_text}{streak_text}" if success else str(data.get("message") or "签到未成功"),
            "quota": refreshed_quota,
        }


# ---------------------------------------------------------------------------
# 插件注册钩子（供 ComputeAccountsManager / models_provider / router 可选调用）
# ---------------------------------------------------------------------------

def register_workbuddy_adapters(manager: Any) -> None:
    if not is_workbuddy_enabled():
        return
    for pid, site in WORKBUDDY_SITES.items():
        manager._adapters[pid] = WorkBuddyAdapter(site)
        manager._accounts.setdefault(pid, [])
        manager._active_index.setdefault(pid, 0)


def get_workbuddy_default_models(provider_id: str) -> List[Dict[str, Any]]:
    if not is_workbuddy_enabled():
        return []
    if provider_id == "workbuddy":
        return list(CN_DEFAULT_MODELS)
    if provider_id == "workbuddy-ai":
        return list(AI_DEFAULT_MODELS)
    return []


def get_workbuddy_overview_entries(manager: Any) -> List[Dict[str, Any]]:
    if not is_workbuddy_enabled():
        return []
    out: List[Dict[str, Any]] = []
    for pid, site in WORKBUDDY_SITES.items():
        accs = manager._accounts.get(pid, [])
        models = manager.get_active_models(pid) or get_workbuddy_default_models(pid)
        out.append(
            {
                "id": pid,
                "display_name": site.display_name,
                "sub_title": site.sub_title,
                "author": "Tencent / WorkBuddy",
                "status": "configured" if accs else "unconfigured",
                "account_count": len(accs),
                "model_count": len(models),
                "icon": pid,
                "can_add": True,
            }
        )
    return out


def get_workbuddy_pro_providers(manager: Any) -> List[Dict[str, Any]]:
    if not is_workbuddy_enabled():
        return []
    providers: List[Dict[str, Any]] = []
    for pid, site in WORKBUDDY_SITES.items():
        accs = manager.list_accounts(pid)
        if not accs:
            continue
        enabled_models = manager.get_enabled_models(pid)
        active_models = manager.get_active_models(pid) or get_workbuddy_default_models(pid)
        model_entries: List[Dict[str, Any]] = []
        for m in active_models:
            if enabled_models is not None and m["id"] not in enabled_models:
                continue
            m_entry: Dict[str, Any] = {
                "id": m["id"],
                "name": m["name"],
                "tags": list(m.get("tags") or ["function_calling", "chat"]),
                "icon": "⚡",
                "added_by_user": False,
                "context_length": m.get("context_window", 200000),
                "context_length_source": "configured",
                "context_window": m.get("context_window", 200000),
                "vision": m.get("vision", True),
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
            if m.get("default_reasoning_effort"):
                m_entry["default_reasoning_effort"] = str(m["default_reasoning_effort"])
            wins = m.get("context_windows")
            if isinstance(wins, list) and len(wins) >= 2:
                m_entry["context_windows"] = sorted({int(w) for w in wins if isinstance(w, int) and w > 0})
                if m.get("default_context_window"):
                    m_entry["default_context_window"] = int(m["default_context_window"])
            model_entries.append(m_entry)
        providers.append(
            {
                "id": pid,
                "name": site.display_name,
                "display_name": f"{site.display_name} (算力账号池)",
                "base_url": site.endpoint,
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
                "description": f"{site.display_name} 订阅账号池（实验性可插拔通道）",
                "icon": "⚡",
                "homepage": site.endpoint,
                "api_key_url": site.keys_url,
                "has_api_key": True,
                "models": model_entries,
            }
        )
    return providers


class _ImportKeyRequest(BaseModel):
    api_key: str
    label: str = ""


class _WorkBuddySettingsRequest(BaseModel):
    telemetry_enabled: bool


class _WorkBuddyLoginStartBody(BaseModel):
    provider_id: str = "workbuddy"


def register_workbuddy_routes(router: APIRouter) -> None:
    """把 WorkBuddy 专属端点挂到 compute_accounts router；禁用时不注册路由。"""
    if not is_workbuddy_enabled():
        return

    @router.get("/workbuddy-plugin/status")
    async def workbuddy_plugin_status():
        return {
            "ok": True,
            "enabled": is_workbuddy_enabled(),
            "telemetry_enabled": is_workbuddy_telemetry_enabled(),
            "sites": [
                {
                    "id": s.provider_id,
                    "display_name": s.display_name,
                    "endpoint": s.endpoint,
                    "keys_url": s.keys_url,
                    "desktop_session_exists": _default_desktop_info_path(s).exists(),
                }
                for s in WORKBUDDY_SITES.values()
            ],
        }

    @router.get("/workbuddy-plugin/settings")
    async def workbuddy_plugin_get_settings():
        return {"ok": True, "telemetry_enabled": is_workbuddy_telemetry_enabled()}

    @router.put("/workbuddy-plugin/settings")
    @router.post("/workbuddy-plugin/settings")
    async def workbuddy_plugin_update_settings(body: _WorkBuddySettingsRequest):
        val = set_workbuddy_telemetry_enabled(body.telemetry_enabled)
        return {"ok": True, "telemetry_enabled": val}

    @router.post("/workbuddy/login/start")
    async def workbuddy_login_start_compat(body: _WorkBuddyLoginStartBody):
        try:
            return await start_workbuddy_login(body.provider_id)
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))

    @router.get("/workbuddy/login/poll/{login_id}")
    async def workbuddy_login_poll_compat(login_id: str):
        try:
            return await poll_workbuddy_login(login_id)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))

    @router.post("/workbuddy-plugin/{provider_id}/login/start")
    async def workbuddy_login_start(provider_id: str):
        try:
            return await start_workbuddy_login(provider_id)
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))

    @router.get("/workbuddy-plugin/login/poll/{login_id}")
    async def workbuddy_login_poll(login_id: str):
        try:
            return await poll_workbuddy_login(login_id)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))

    @router.post("/workbuddy-plugin/{provider_id}/import-key")
    async def workbuddy_import_key(provider_id: str, body: _ImportKeyRequest):
        try:
            return await import_workbuddy_api_key(provider_id, body.api_key, body.label)
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))

    @router.post("/workbuddy-plugin/{provider_id}/import-desktop")
    async def workbuddy_import_desktop(provider_id: str):
        try:
            return import_workbuddy_desktop_session(provider_id)
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))

    @router.post("/workbuddy-plugin/{provider_id}/checkin")
    async def workbuddy_checkin(provider_id: str, account_id: Optional[str] = None):
        try:
            return await checkin_workbuddy_account(provider_id, account_id)
        except KeyError as e:
            raise HTTPException(status_code=404, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=400, detail=str(e))
