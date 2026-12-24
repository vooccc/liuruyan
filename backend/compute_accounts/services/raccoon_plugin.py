"""Optional SenseNova Raccoon (商汤小浣熊) compute-account plugin.

设计原则：
1. 与 WorkBuddy 插件一致，本模块自包含适配器、loopback 授权、模型目录同步、
   积分余额查询、OpenAI SSE 流式适配与可选开关（LIURUYAN_DISABLE_RACCOON=1）。
2. 模型列表、同步、测速、配额、启停用、删除均直接复用 router.py 标准接口，
   不重复注册会被通配路由截胡的冗余端点。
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
import secrets
import socket
import time
import uuid
from datetime import datetime, timedelta
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlencode, urlsplit

import httpx
from fastapi import APIRouter, HTTPException

from .base import (
    BaseAccountAdapter,
    TRANSIENT_TRANSPORT_RETRY_DELAYS,
    build_transport_error_chunk,
    format_transport_error,
    is_transient_transport_error,
)

logger = logging.getLogger(__name__)

RACCOON_PROVIDER_ID = "raccoon"
RACCOON_PROVIDER_IDS = frozenset({RACCOON_PROVIDER_ID})
RACCOON_BASE = "https://xiaohuanxiong.com"
RACCOON_AUTH_PREFIX = "/api/web/auth/v1"
RACCOON_LLM_PREFIX = "/api/web/llm/v2"
RACCOON_POINTS_PREFIX = "/api/web/points/v1"
RACCOON_POINTS_V2_PREFIX = "/api/web/points/v2"
RACCOON_OFFICE_PREFIX = "/api/web/office/v3"
RACCOON_CLIENT_NAME = "raccoon-work"
RACCOON_CLIENT_VERSION = "1.3.0"
RACCOON_AUTHORIZE_PATH = "/authorize"
RACCOON_AUTH_APPNAME = "办公小浣熊客户端"
RACCOON_LOOPBACK_CALLBACK_PATH = "/auth/callback"
RACCOON_QR_TIMEOUT = 300.0
RACCOON_LOGIN_RETENTION = 600.0
RACCOON_AUTHORIZATION_CODE_NOT_FOUND = 200035
RACCOON_RESTRICTED_CODE = 200109
RACCOON_RESTRICTED_COOLDOWN_S = 10800
_RACCOON_EFFORT_RANK = {
    "minimal": 1,
    "low": 2,
    "medium": 3,
    "high": 4,
    "max": 5,
    "xhigh": 5,
}

# 参考 dsh-connect-sensenova-token-plan 实测基线：
# sn-glm-5-3 目录虽含 vision tag 但实际网关拒绝图片；
# sn-deepseek-v4-1-flash / -1017 / sn-glm-5-3-flash 实测支持图片输入。
RACCOON_VISION_DENYLIST = frozenset({"sn-glm-5-3"})
RACCOON_VISION_WHITELIST = frozenset({
    "sn-deepseek-v4-1-flash",
    "sn-deepseek-v4-1-flash-1017",
    "sn-glm-5-3-flash",
})

_PENDING_LOGINS: Dict[str, Dict[str, Any]] = {}


def is_raccoon_enabled() -> bool:
    return os.getenv("LIURUYAN_DISABLE_RACCOON", "").strip().lower() not in {"1", "true", "yes", "on"}


def _normalize_thinking_config(thinking_cfg: Any) -> Tuple[List[str], bool]:
    """提取模型 params.raccoon_thinking 中可用的 thinking level 列表与关闭能力。"""
    if not isinstance(thinking_cfg, dict) or not thinking_cfg.get("supported"):
        return [], False
    raw_levels = thinking_cfg.get("display_levels")
    if not isinstance(raw_levels, list):
        raw_levels = thinking_cfg.get("levels") if isinstance(thinking_cfg.get("levels"), list) else []
    parsed: List[Tuple[int, str]] = []
    seen = set()
    for item in raw_levels:
        val = str(item.get("value") if isinstance(item, dict) else item or "").strip().lower()
        if not val.startswith("level_"):
            continue
        suffix = val.split("_", 1)[1]
        if not suffix.isdigit() or val in seen:
            continue
        seen.add(val)
        parsed.append((int(suffix), val))
    parsed.sort(key=lambda pair: pair[0])
    return [val for _, val in parsed], bool(thinking_cfg.get("can_disable"))


def _build_model_entry(
    model_id: str,
    name: str,
    *,
    context_window: int = 256000,
    max_tokens: Optional[int] = None,
    vision: bool = True,
    tools: bool = True,
    reasoning: bool = False,
    multiplier: Optional[float] = None,
    original_multiplier: Optional[float] = None,
    billing_status: Optional[str] = None,
    billing_status_note: Optional[str] = None,
    thinking_levels: Optional[List[str]] = None,
    thinking_can_disable: Optional[bool] = None,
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
    if thinking_levels:
        entry["thinking_levels"] = list(thinking_levels)
    if thinking_can_disable is not None:
        entry["thinking_can_disable"] = bool(thinking_can_disable)
    return entry


RACCOON_FALLBACK_MODELS: List[Dict[str, Any]] = [
    _build_model_entry("sn-sensenova-6-8-flash", "SenseNova 6.8 Flash", context_window=256000, max_tokens=63999, vision=True, multiplier=0.0, original_multiplier=0.5, billing_status="limited_free"),
    _build_model_entry("sn-sensenova-6-8-flash-lite", "SenseNova 6.8 Flash Lite", context_window=256000, max_tokens=63999, vision=True, multiplier=0.0, original_multiplier=0.2, billing_status="limited_free"),
    _build_model_entry("sn-glm-5-3", "GLM-5.3", context_window=1000000, max_tokens=65536, vision=False, reasoning=True, multiplier=0.75),
    _build_model_entry("sn-kimi-k3-1-pro", "Kimi K3.1 Pro", context_window=1000000, max_tokens=100000, vision=True, reasoning=True, multiplier=1.0),
    _build_model_entry("sn-glm-5-3-flash", "GLM-5.3 Flash", context_window=1000000, max_tokens=100000, vision=True, multiplier=0.2),
    _build_model_entry("sn-deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash", context_window=1000000, max_tokens=100000, vision=True, reasoning=True, multiplier=0.25),
]


def _envelope_parts(body: Any) -> Tuple[Optional[int], str, Dict[str, Any]]:
    if not isinstance(body, dict):
        return None, "", {}
    raw_code = body.get("code")
    code: Optional[int]
    try:
        code = int(raw_code) if raw_code is not None else None
    except (TypeError, ValueError):
        code = None
    message = str(body.get("message") or body.get("msg") or "").strip()
    data = body.get("data")
    return code, message, (data if isinstance(data, dict) else {})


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


def _jwt_exp(token: str) -> float:
    claims = _decode_jwt_payload(token)
    exp = claims.get("exp")
    try:
        if exp is not None and float(exp) > 0:
            return float(exp)
    except (TypeError, ValueError):
        pass
    return time.time() + 30 * 86400


def _is_iam_token(token: str) -> bool:
    iss = _decode_jwt_payload(token).get("iss")
    return isinstance(iss, str) and iss.endswith("/iam")


def _vision_verdict(model_id: str, item: Dict[str, Any]) -> bool:
    if model_id in RACCOON_VISION_DENYLIST:
        return False
    if model_id in RACCOON_VISION_WHITELIST:
        return True
    tags = item.get("tags") if isinstance(item.get("tags"), list) else []
    if any(t in ("vision", "image", "image-understanding") for t in tags):
        return True
    if item.get("vision") is True:
        return True
    modalities = item.get("input_modalities")
    if isinstance(modalities, list) and "image" in modalities:
        return True
    return True


def _effective_multiplier(item: Dict[str, Any]) -> Tuple[Optional[float], Optional[float], Optional[str], Optional[str]]:
    raw_base = item.get("billing_multiplier")
    if not isinstance(raw_base, (int, float)):
        raw_base = item.get("multiplier") if isinstance(item.get("multiplier"), (int, float)) else None
    base = float(raw_base) if raw_base is not None else None
    raw_status = item.get("billing_status")
    status = raw_status if raw_status in ("discount", "limited_free") else None
    eff = item.get("billing_effective_multiplier")
    effective = float(eff) if isinstance(eff, (int, float)) else None
    note = str(item.get("billing_status_note") or "").strip() or None
    promoted = status is not None and effective is not None
    multiplier = effective if promoted else base
    original = base if (promoted and base is not None and base != effective) else None
    return multiplier, original, status, (note if promoted else None)


def _parse_model_catalog(body: Any) -> List[Dict[str, Any]]:
    _, _, data = _envelope_parts(body)
    categories = data.get("categories") or (body.get("categories", []) if isinstance(body, dict) else [])
    if isinstance(categories, dict):
        categories = [
            dict(value, type=value.get("type", key))
            for key, value in categories.items()
            if isinstance(value, dict)
        ]
    if not isinstance(categories, list):
        return []

    result: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for category in categories:
        if not isinstance(category, dict) or category.get("type", "chat") != "chat":
            continue
        for item in category.get("models") or []:
            if not isinstance(item, dict) or item.get("visible") is False:
                continue
            model_id = str(item.get("model_name") or item.get("id") or item.get("name") or "").strip()
            if not model_id or model_id in seen:
                continue
            seen.add(model_id)

            params = item.get("params") if isinstance(item.get("params"), dict) else {}
            tags = item.get("tags") if isinstance(item.get("tags"), list) else []
            ctx_raw = params.get("context_window") or item.get("context_window") or item.get("context_length") or 256000
            max_tok_raw = params.get("max_tokens") or params.get("max_output_tokens") or item.get("max_tokens") or item.get("max_output_tokens") or item.get("max_output_length")
            try:
                ctx_window = int(ctx_raw)
            except (TypeError, ValueError):
                ctx_window = 256000
            try:
                max_tokens = int(max_tok_raw) if max_tok_raw is not None else None
            except (TypeError, ValueError):
                max_tokens = None

            thinking_cfg = params.get("raccoon_thinking") if isinstance(params.get("raccoon_thinking"), dict) else {}
            thinking_levels, thinking_can_disable = _normalize_thinking_config(thinking_cfg)
            is_reasoning = ("reasoning" in tags) or bool(thinking_cfg.get("supported"))
            multiplier, original_multiplier, b_status, b_note = _effective_multiplier(item)
            display_name = str(item.get("name") or model_id).strip()

            result.append(
                _build_model_entry(
                    model_id,
                    display_name,
                    context_window=ctx_window,
                    max_tokens=max_tokens,
                    vision=_vision_verdict(model_id, item),
                    tools=bool(item.get("tools", True)),
                    reasoning=is_reasoning,
                    multiplier=multiplier,
                    original_multiplier=original_multiplier,
                    billing_status=b_status,
                    billing_status_note=b_note,
                    thinking_levels=thinking_levels or None,
                    thinking_can_disable=thinking_can_disable if thinking_cfg.get("supported") else None,
                )
            )
    return result


def _lookup_account_meta(access_token: str) -> Dict[str, Any]:
    try:
        from ..manager import ComputeAccountsManager
        mgr = ComputeAccountsManager.get_instance()
        for acc in mgr._accounts.get(RACCOON_PROVIDER_ID, []):
            if acc.get("access_token") == access_token:
                return acc
    except Exception:
        pass
    return {}


def _lookup_model_meta(model_id: str) -> Dict[str, Any]:
    try:
        from ..manager import ComputeAccountsManager
        mgr = ComputeAccountsManager.get_instance()
        models = mgr.get_active_models(RACCOON_PROVIDER_ID) or RACCOON_FALLBACK_MODELS
        for item in models:
            if item.get("id") == model_id:
                return item
    except Exception:
        pass
    for item in RACCOON_FALLBACK_MODELS:
        if item.get("id") == model_id:
            return item
    return {}


def _resolve_raccoon_thinking_level(reasoning_effort: Any, model: str) -> Optional[str]:
    """将通用 reasoning_effort 映射到小浣熊私有 raccoon_thinking_level（off/none 时返回 None）。"""
    raw = str(reasoning_effort or "").strip().lower()
    if not raw or raw in {"off", "none", "disabled", "false", "0"}:
        return None

    target_rank: Optional[int] = None
    if raw.startswith("level_") and raw.split("_", 1)[1].isdigit():
        target_rank = int(raw.split("_", 1)[1])
    elif raw in _RACCOON_EFFORT_RANK:
        target_rank = _RACCOON_EFFORT_RANK[raw]
    if target_rank is None:
        return None

    model_meta = _lookup_model_meta(model)
    levels = model_meta.get("thinking_levels") if isinstance(model_meta.get("thinking_levels"), list) else []
    if levels:
        ranked: List[Tuple[int, str]] = []
        for lv in levels:
            s = str(lv).strip().lower()
            if s.startswith("level_") and s.split("_", 1)[1].isdigit():
                ranked.append((int(s.split("_", 1)[1]), s))
        if ranked:
            ranked.sort(key=lambda pair: pair[0])
            for r, lv in ranked:
                if r >= target_rank:
                    return lv
            return ranked[-1][1]

    if model_meta and model_meta.get("reasoning") is False:
        return None
    return f"level_{max(1, min(5, target_rank))}"


_RACCOON_RANK_TO_EFFORT = {
    1: "minimal",
    2: "low",
    3: "medium",
    4: "high",
    5: "max",
}


def _raccoon_levels_to_efforts(model: Dict[str, Any]) -> List[str]:
    """将小浣熊 level_1..5 与 can_disable 转成前端统一思考强度列表。"""
    raw_levels = model.get("thinking_levels") if isinstance(model.get("thinking_levels"), list) else []
    out: List[str] = []
    if model.get("thinking_can_disable"):
        out.append("none")
    ranks: List[int] = []
    for lv in raw_levels:
        s = str(lv).strip().lower()
        if s.startswith("level_") and s.split("_", 1)[1].isdigit():
            r = int(s.split("_", 1)[1])
            if r not in ranks:
                ranks.append(r)
    ranks.sort()
    for r in ranks:
        mapped = _RACCOON_RANK_TO_EFFORT.get(r)
        if mapped and mapped not in out:
            out.append(mapped)
    return out


def _mask_phone(raw_phone: Any) -> str:
    digits = "".join(ch for ch in str(raw_phone or "") if ch.isdigit())
    if digits.startswith("0086") and len(digits) > 11:
        digits = digits[4:]
    elif digits.startswith("86") and len(digits) > 11:
        digits = digits[2:]
    if len(digits) >= 11:
        return f"{digits[:3]}****{digits[-4:]}"
    if len(digits) >= 7:
        return f"{digits[:3]}****{digits[-2:]}"
    return digits


def _sanitize_header_id(raw: Any) -> str:
    cleaned = "".join(ch for ch in str(raw or "").strip() if ch.isascii() and ch.isprintable() and ch not in "\r\n")
    return cleaned[:96]


def _derive_session_and_turn_ids(
    access_token: str,
    messages: List[Dict[str, Any]],
    kwargs: Dict[str, Any],
    meta: Dict[str, Any],
) -> Tuple[str, str]:
    """生成官方桌面端对齐的 X-RACCOON-Session-ID 与 X-RACCOON-Turn-ID。"""
    explicit_sid = _sanitize_header_id(kwargs.get("session_id") or kwargs.get("conversation_id"))
    if explicit_sid:
        session_id = explicit_sid
    else:
        acct_seed = str(meta.get("id") or "") or hashlib.sha256(access_token.encode("utf-8")).hexdigest()[:16]
        first_user_text = ""
        for msg in messages:
            if isinstance(msg, dict) and msg.get("role") == "user":
                first_user_text = _stringify_content(msg.get("content")).strip()
                break
        seed = f"{acct_seed}\n{first_user_text}".encode("utf-8", "replace")
        session_id = str(uuid.UUID(bytes=hashlib.sha256(seed).digest()[:16]))

    explicit_tid = _sanitize_header_id(kwargs.get("turn_id"))
    if explicit_tid:
        return session_id, explicit_tid

    last_role = ""
    last_text = ""
    if messages and isinstance(messages[-1], dict):
        last_role = str(messages[-1].get("role") or "")
        last_text = _stringify_content(messages[-1].get("content")).strip()
    turn_seed = f"{session_id}|{len(messages)}|{last_role}|{last_text}".encode("utf-8", "replace")
    turn_id = str(uuid.UUID(bytes=hashlib.sha256(turn_seed).digest()[:16]))
    return session_id, turn_id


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
                if btype == "text" and block.get("text"):
                    parts.append(str(block["text"]))
                elif btype in ("image", "image_url"):
                    parts.append("[图片附件]")
            elif isinstance(block, str):
                parts.append(block)
        return "\n".join(parts)
    if isinstance(content, dict):
        return json.dumps(content, ensure_ascii=False)
    return str(content)


def _normalize_openai_messages(
    messages: List[Dict[str, Any]],
    *,
    allow_images: bool = True,
) -> List[Dict[str, Any]]:
    """规整消息以适配小浣熊 OpenAI 兼容网关：
    1. 将网关不支持的 role='developer' 转为 'system'。
    2. 对已知不支持视觉的模型剥离 image 块，避免模型拒答或浪费配额。
    3. 清洗 tool_calls 中的非标准字段并保留 reasoning_content。
    """
    out: List[Dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        if role == "developer":
            role = "system"
        raw_content = msg.get("content")

        if role == "system":
            text = _stringify_content(raw_content).strip()
            if text:
                out.append({"role": "system", "content": text})
            continue

        if role == "assistant":
            entry: Dict[str, Any] = {"role": "assistant"}
            reasoning = msg.get("reasoning_content")
            if isinstance(reasoning, str) and reasoning.strip():
                entry["reasoning_content"] = reasoning

            cleaned_tcs: List[Dict[str, Any]] = []
            raw_tcs = msg.get("tool_calls")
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
                    cleaned_tcs.append({
                        "id": str(tc.get("id") or f"call_{idx}"),
                        "type": "function",
                        "function": {"name": str(fn_name), "arguments": fn_args},
                    })

            text = _stringify_content(raw_content)
            if cleaned_tcs:
                entry["content"] = text if text else None
                entry["tool_calls"] = cleaned_tcs
            else:
                entry["content"] = text if text else " "
            out.append(entry)
            continue

        if role == "tool":
            tool_item: Dict[str, Any] = {
                "role": "tool",
                "tool_call_id": str(msg.get("tool_call_id") or ""),
                "content": _stringify_content(raw_content),
            }
            if msg.get("name"):
                tool_item["name"] = str(msg["name"])
            out.append(tool_item)
            continue

        if isinstance(raw_content, list):
            oai_blocks: List[Dict[str, Any]] = []
            for block in raw_content:
                if not isinstance(block, dict):
                    if isinstance(block, str) and block:
                        oai_blocks.append({"type": "text", "text": block})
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
                            oai_blocks.append({
                                "type": "image_url",
                                "image_url": {"url": f"data:{mt};base64,{src['data']}"},
                            })
                        else:
                            oai_blocks.append({"type": "text", "text": "[当前模型不支持图片输入，已省略图片]"})
            out.append({"role": "user", "content": oai_blocks or ""})
        else:
            out.append({"role": "user", "content": _stringify_content(raw_content)})
    return out


def _clean_openai_tools(tools: Any) -> Optional[List[Dict[str, Any]]]:
    if not isinstance(tools, list) or not tools:
        return None
    cleaned: List[Dict[str, Any]] = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        if t.get("type") == "function" and isinstance(t.get("function"), dict):
            cleaned.append(t)
        elif "name" in t:
            cleaned.append({
                "type": "function",
                "function": {
                    "name": t["name"],
                    "description": t.get("description", ""),
                    "parameters": t.get("parameters") or t.get("input_schema") or {"type": "object", "properties": {}},
                },
            })
    return cleaned or None


def _parse_iso_dt(raw: Any, *, end_of_day_if_date_only: bool = False) -> Optional[datetime]:
    s = str(raw or "").strip()
    if not s:
        return None
    local_tz = datetime.now().astimezone().tzinfo
    if len(s) == 10 and s[4:5] == "-" and s[7:8] == "-":
        s = f"{s}T23:59:59" if end_of_day_if_date_only else f"{s}T00:00:00"
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=local_tz)
    return dt.astimezone()


def _safe_bill_points(val: Any, *, default: float = 300.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _inspect_daily_grant_bills(
    bills: List[Dict[str, Any]],
    *,
    daily_points: Optional[float] = None,
    truncated: bool = False,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """解析积分流水中的 daily_grant，判定今日有效期、未过期总上限及 FIFO 最早到期积分。"""
    local_tz = datetime.now().astimezone().tzinfo
    if now is None:
        now_dt = datetime.now().astimezone()
    elif now.tzinfo is None:
        now_dt = now.replace(tzinfo=local_tz)
    else:
        now_dt = now.astimezone()

    today_str = now_dt.strftime("%Y-%m-%d")
    today_grant: Optional[Dict[str, Any]] = None
    latest_grant: Optional[Dict[str, Any]] = None
    latest_grant_dt: Optional[datetime] = None
    unexpired_grants: List[Dict[str, Any]] = []

    for item in bills:
        if not isinstance(item, dict) or item.get("biz_type") != "daily_grant":
            continue
        grant_raw = item.get("grant_at") or item.get("created_at") or ""
        grant_dt = _parse_iso_dt(grant_raw)
        grant_day = str(grant_raw)[:10]
        expire_raw = item.get("expire_at") or ""
        expire_dt = _parse_iso_dt(expire_raw, end_of_day_if_date_only=True)
        expire_day = str(expire_raw)[:10]

        if latest_grant is None or (grant_dt and (latest_grant_dt is None or grant_dt > latest_grant_dt)):
            latest_grant = item
            latest_grant_dt = grant_dt
        if grant_day == today_str and today_grant is None:
            today_grant = item

        pts = _safe_bill_points(item.get("points"), default=300.0)
        if pts > 0 and (expire_dt is None or expire_dt > now_dt):
            unexpired_grants.append({
                "pts": pts,
                "grant_dt": grant_dt or datetime.min.replace(tzinfo=local_tz),
                "expire_dt": expire_dt or datetime.max.replace(tzinfo=local_tz),
                "expire_day": expire_day,
                "expire_short": expire_day[5:] if len(expire_day) == 10 else expire_day,
            })

    unexpired_total = int(round(sum(g["pts"] for g in unexpired_grants)))
    if not truncated and daily_points is not None and unexpired_total >= daily_points and unexpired_total > 0:
        daily_cap = unexpired_total
    else:
        daily_cap = int(max(2100.0, float(daily_points or 0.0), float(unexpired_total)))

    next_expire_date = ""
    next_expire_short = ""
    next_expire_points = 0
    if unexpired_grants and daily_points is not None and daily_points > 0:
        ordered = sorted(unexpired_grants, key=lambda g: (g["expire_dt"], g["grant_dt"]))
        remaining = float(daily_points)
        held_slices: List[Tuple[Dict[str, Any], float]] = []
        for g in reversed(ordered):
            if remaining <= 0:
                break
            take = min(g["pts"], remaining)
            if take > 0:
                held_slices.append((g, take))
                remaining -= take
        if held_slices:
            earliest_grant = held_slices[-1][0]
            next_expire_date = earliest_grant["expire_day"]
            next_expire_short = earliest_grant["expire_short"]
            next_expire_points = int(
                round(sum(t for g, t in held_slices if g["expire_day"] == next_expire_date))
            )

    target = today_grant or latest_grant
    if not target:
        return {
            "today_granted": False,
            "seven_day_active": False,
            "daily_unexpired_total": unexpired_total,
            "daily_cap": daily_cap,
            "next_expire_date": next_expire_date,
            "next_expire_short": next_expire_short,
            "next_expire_points": next_expire_points,
            "summary": "暂无每日发放记录",
        }

    grant_day = str(target.get("grant_at") or target.get("created_at") or "")[:10]
    expire_day = str(target.get("expire_at") or "")[:10]
    target_pts = int(round(_safe_bill_points(target.get("points"), default=300.0)))
    is_seven_day = bool(grant_day and expire_day and expire_day > grant_day)
    is_today = grant_day == today_str
    short_grant = grant_day[5:] if len(grant_day) == 10 else grant_day
    short_exp = expire_day[5:] if len(expire_day) == 10 else expire_day

    if is_today and is_seven_day:
        summary = f"今日 +{target_pts} · 7天有效(至 {short_exp})"
    elif is_today:
        summary = f"今日 +{target_pts} · 仅当日有效"
    else:
        exp_part = f"(至{short_exp})" if short_exp else ""
        summary = f"最近 {short_grant} +{target_pts}{exp_part} · 今日待触发"

    if next_expire_points > 0 and next_expire_short:
        summary = f"{summary} · 最早 {next_expire_short} 到期 {next_expire_points} pts"

    return {
        "today_granted": is_today,
        "seven_day_active": is_today and is_seven_day,
        "grant_date": grant_day,
        "expire_date": expire_day,
        "daily_unexpired_total": unexpired_total,
        "daily_cap": daily_cap,
        "next_expire_date": next_expire_date,
        "next_expire_short": next_expire_short,
        "next_expire_points": next_expire_points,
        "summary": summary,
    }


def _build_quota_groups(
    data: Dict[str, Any],
    daily_info: Optional[Dict[str, Any]] = None,
    claim_info: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    def _num(key: str) -> Optional[float]:
        val = data.get(key)
        try:
            num = float(val)
            return num if num >= 0 else None
        except (TypeError, ValueError):
            return None

    available = _num("available_points")
    daily = _num("daily_points")
    reward = _num("reward_points")
    monthly = _num("monthly_points")
    topup = _num("topup_points")
    if isinstance(claim_info, dict) and claim_info.get("enabled") is True and claim_info.get("status") == "claimable":
        pts = int(claim_info.get("points") or 300)
        daily_summary = f"今日 +{pts} 待领取（官网/客户端验证后享 7 天有效）"
        if (daily_info or {}).get("next_expire_points") and (daily_info or {}).get("next_expire_short"):
            daily_summary += f" · 最早 {daily_info['next_expire_short']} 到期 {int(daily_info['next_expire_points'])} pts"
    else:
        daily_summary = (daily_info or {}).get("summary") or "每日发放 300 积分（领取后享 7 天有效）"

    daily_cap = float((daily_info or {}).get("daily_cap") or max(2100.0, float(daily or 0.0)))
    buckets: List[Dict[str, Any]] = []
    items = [
        ("raccoon_daily", "每日免费额度", "5h", daily, daily_cap, daily_summary),
        ("raccoon_reward", "活动/赠礼积分", "credits", reward, None, "长期/活动赠礼积分"),
        ("raccoon_monthly", "月度订阅积分", "weekly", monthly, None, "月度额度"),
        ("raccoon_topup", "充值积分", "credits", topup, None, "长期有效"),
    ]
    for bid, label, window, val, cap, desc in items:
        if val is None or (bid != "raccoon_daily" and val == 0):
            continue
        pct = round(min(100.0, (val / cap) * 100.0), 1) if cap and cap > 0 else (100.0 if val > 0 else 0.0)
        buckets.append({
            "bucket_id": bid,
            "display_name": label,
            "window": window,
            "remaining_fraction": round(pct / 100.0, 4),
            "percentage": pct,
            "reset_time": "",
            "reset_in": f"{int(val)} pts",
            "reset_formatted": desc,
            "description": desc if bid == "raccoon_daily" else f"{label}: {int(val)} pts",
        })

    if not buckets:
        total_val = available or 0.0
        buckets.append({
            "bucket_id": "raccoon_total",
            "display_name": "当前可用积分",
            "window": "credits",
            "remaining_fraction": 1.0 if total_val > 0 else 0.0,
            "percentage": 100.0 if total_val > 0 else 0.0,
            "reset_time": "",
            "reset_in": f"{int(total_val)} pts",
            "reset_formatted": "可用余额",
            "description": f"总可用积分: {int(total_val)}",
        })

    total_str = f"{int(available)}" if available is not None else "未知"
    return {
        "ok": True,
        "cached": False,
        "fetched_at": time.time(),
        "gemini": {},
        "claude": {},
        "groups": [
            {
                "display_name": "小浣熊积分余额",
                "description": f"当前总可用积分：{total_str} pts",
                "buckets": buckets,
            }
        ],
    }


def _client_platform() -> str:
    sys_name = _py_platform.system().lower()
    if sys_name == "windows":
        return "desktop-windows"
    if sys_name == "darwin":
        return "desktop-macos"
    return "desktop-linux"


class RaccoonAdapter(BaseAccountAdapter):
    provider_id = RACCOON_PROVIDER_ID
    display_name = "小浣熊"
    sub_title = "SenseNova Raccoon"
    author = "SenseNova"
    icon = "raccoon"

    @staticmethod
    def _headers(access_token: str, office_identity: str = "") -> Dict[str, str]:
        return {
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Authorization": f"Bearer {access_token}",
            "X-Org-Code": office_identity,
            "X-Raccoon-Language": "zh",
            "X-Client-Name": RACCOON_CLIENT_NAME,
            "X-Client-Platform": _client_platform(),
            "X-Client-Version": RACCOON_CLIENT_VERSION,
        }

    def generate_auth_params(self, redirect_uri: str) -> Dict[str, Any]:
        state = secrets.token_hex(32)
        query = urlencode({
            "login_source": "desktop",
            "appname": RACCOON_AUTH_APPNAME,
            "desktop_callback": "loopback",
            "redirect": redirect_uri,
            "state": state,
        })
        return {"auth_url": f"{RACCOON_BASE}{RACCOON_AUTHORIZE_PATH}?{query}", "state": state}

    async def exchange_token(
        self,
        code: str,
        redirect_uri: str,
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(
                f"{RACCOON_BASE}{RACCOON_AUTH_PREFIX}/login_with_authorization_code",
                json={"authorization_code": code},
                headers={"Accept": "application/json", "Content-Type": "application/json"},
            )
        body = response.json() if response.content else {}
        code_num, message, data = _envelope_parts(body)
        if response.status_code == 401:
            raise RuntimeError("小浣熊授权会话已失效，请重新发起登录")
        if code_num == RACCOON_AUTHORIZATION_CODE_NOT_FOUND:
            raise RuntimeError("小浣熊授权码无效、已过期或已被使用，请重新登录")
        if response.status_code >= 400 or code_num != 0:
            raise RuntimeError(message or f"授权码兑换失败 (HTTP {response.status_code})")

        token = str(data.get("access_token") or "")
        refresh_token = str(data.get("refresh_token") or "")
        if not token:
            raise RuntimeError("小浣熊授权响应未返回 access_token")
        if not _is_iam_token(token) and not refresh_token:
            raise RuntimeError("小浣熊授权响应缺少 refresh_token，请重新登录")

        return {
            "access_token": token,
            "refresh_token": refresh_token,
            "expires_at": _jwt_exp(token),
            "office_identity": str(data.get("office_identity") or "").strip(),
        }

    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        if not refresh_token:
            raise RuntimeError("invalid_grant: 小浣熊账号缺少 refresh_token，请重新登录")
        async with httpx.AsyncClient(timeout=25.0) as client:
            response = await client.post(
                f"{RACCOON_BASE}{RACCOON_AUTH_PREFIX}/refresh",
                json={"refresh_token": refresh_token},
                headers={"Accept": "application/json", "Content-Type": "application/json"},
            )
        body = response.json() if response.content else {}
        code_num, message, data = _envelope_parts(body)
        if response.status_code == 401 or code_num in (401, 10001, 200001):
            raise RuntimeError(f"invalid_grant: 小浣熊会话已过期 ({message or response.status_code})，请重新登录")
        if response.status_code >= 400 or code_num != 0 or not data.get("access_token"):
            raise RuntimeError(message or f"小浣熊 token 刷新失败 (HTTP {response.status_code})")

        new_access = str(data["access_token"])
        new_refresh = str(data.get("refresh_token") or refresh_token)
        return {
            "access_token": new_access,
            "refresh_token": new_refresh,
            "expires_at": _jwt_exp(new_access),
        }

    async def _fetch_user_info_remote(
        self,
        client: httpx.AsyncClient,
        access_token: str,
        office_identity: str = "",
    ) -> Dict[str, Any]:
        headers = self._headers(access_token, office_identity)
        try:
            resp = await client.get(
                f"{RACCOON_BASE}{RACCOON_AUTH_PREFIX}/user_info",
                headers=headers,
            )
            if resp.status_code != 200:
                return {}
            body = resp.json() if resp.content else {}
            code_num, _, data = _envelope_parts(body)
            return data if code_num == 0 and isinstance(data, dict) else {}
        except Exception:
            return {}

    async def _maybe_backfill_phone_name(
        self,
        access_token: str,
        info_data: Dict[str, Any],
    ) -> None:
        masked = _mask_phone(info_data.get("phone"))
        if not masked:
            return
        try:
            from ..manager import ComputeAccountsManager
            mgr = ComputeAccountsManager.get_instance()
            changed = False
            for acc in mgr._accounts.get(RACCOON_PROVIDER_ID, []):
                if acc.get("access_token") != access_token:
                    continue
                cur_name = str(acc.get("name") or "").strip()
                if cur_name in {"", "小浣熊账号", str(acc.get("id") or "")}:
                    acc["name"] = masked
                    changed = True
            if changed:
                mgr._save()
        except Exception:
            pass

    async def fetch_user_info(self, access_token: str) -> Dict[str, Any]:
        claims = _decode_jwt_payload(access_token)
        name = "小浣熊账号"
        for key in ("nickname", "nick_name", "display_name", "preferred_username", "name"):
            val = str(claims.get(key) or "").strip()
            if val:
                name = val
                break
        subject = ""
        for key in ("sub", "email", "user_id"):
            val = str(claims.get(key) or "").strip()
            if val:
                subject = val
                break
        if not subject:
            subject = "token-" + hashlib.sha256(access_token.encode("utf-8")).hexdigest()[:24]

        meta = _lookup_account_meta(access_token)
        try:
            async with httpx.AsyncClient(timeout=8.0) as client:
                remote = await self._fetch_user_info_remote(
                    client, access_token, str(meta.get("office_identity") or "")
                )
        except Exception:
            remote = {}

        if remote:
            masked = _mask_phone(remote.get("phone"))
            remote_name = str(remote.get("name") or "").strip()
            if masked:
                name = masked
            elif name == "小浣熊账号" and remote_name:
                name = remote_name

        return {"id": subject, "email": subject, "name": name}

    async def _fetch_live_catalog(self, access_token: str) -> List[Dict[str, Any]]:
        meta = _lookup_account_meta(access_token)
        headers = self._headers(access_token, str(meta.get("office_identity") or ""))
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.get(
                f"{RACCOON_BASE}{RACCOON_LLM_PREFIX}/model_catalog",
                headers=headers,
            )
        body = response.json() if response.content else {}
        code_num, message, _ = _envelope_parts(body)
        if response.status_code in (401, 403):
            raise RuntimeError(f"小浣熊登录态已失效 (HTTP {response.status_code})，请重新登录")
        if response.status_code >= 400:
            raise RuntimeError(f"小浣熊模型目录请求失败 (HTTP {response.status_code}): {message or response.text[:200]}")
        if code_num not in (None, 0):
            raise RuntimeError(f"小浣熊模型目录返回错误 (code={code_num}): {message}")
        return _parse_model_catalog(body)

    async def fetch_recommended_models(
        self,
        access_token: str,
        project_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        if not access_token:
            return list(RACCOON_FALLBACK_MODELS)
        return await self._fetch_live_catalog(access_token)

    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        if not access_token:
            return list(RACCOON_FALLBACK_MODELS)
        models = await self._fetch_live_catalog(access_token)
        return models or list(RACCOON_FALLBACK_MODELS)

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

    async def fetch_daily_claim_status(self, access_token: str) -> Dict[str, Any]:
        meta = _lookup_account_meta(access_token)
        org = str(meta.get("office_identity") or "")
        headers = self._headers(access_token, org)
        url = (
            f"{RACCOON_BASE}/api/web/org/user/office/{org}/setting_info"
            if org
            else f"{RACCOON_BASE}{RACCOON_OFFICE_PREFIX}/setting_info"
        )
        try:
            async with httpx.AsyncClient(timeout=12.0) as client:
                resp = await client.get(url, headers=headers)
            if resp.status_code != 200:
                return {}
            body = resp.json() if resp.content else {}
            code_num, _, data = _envelope_parts(body)
            if code_num != 0:
                return {}
            claim = data.get("daily_point_claim")
            return claim if isinstance(claim, dict) else {}
        except Exception:
            return {}

    async def _fetch_income_bills(
        self,
        client: httpx.AsyncClient,
        headers: Dict[str, str],
        max_pages: int = 5,
    ) -> Tuple[List[Dict[str, Any]], bool, bool]:
        """优先分页拉取 v2 收入流水（不掺消费流水），失败时回退 v1。返回 (items, truncated, ok)。"""
        all_items: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        for page_idx in range(max_pages):
            params: Dict[str, Any] = {"type": "income", "paging.limit": 100}
            if cursor:
                params["paging.cursor"] = cursor
            try:
                resp = await client.get(
                    f"{RACCOON_BASE}{RACCOON_POINTS_V2_PREFIX}/bills",
                    params=params,
                    headers=headers,
                )
            except Exception:
                resp = None

            if resp is None or resp.status_code != 200:
                if page_idx == 0:
                    all_items.clear()
                    break
                return all_items, True, True

            body = resp.json() if resp.content else {}
            code_num, _, data = _envelope_parts(body)
            if code_num != 0:
                if page_idx == 0:
                    all_items.clear()
                    break
                return all_items, True, True

            items = data.get("items") if isinstance(data.get("items"), list) else []
            all_items.extend(it for it in items if isinstance(it, dict))
            paging = data.get("paging") if isinstance(data.get("paging"), dict) else {}
            has_more = bool(data.get("has_more") if data.get("has_more") is not None else paging.get("has_more"))
            next_cursor = str(data.get("next_cursor") or paging.get("next_cursor") or "").strip()
            if not has_more:
                return all_items, False, True
            if not next_cursor or next_cursor == cursor:
                return all_items, True, True
            cursor = next_cursor
        else:
            return all_items, True, True

        # v2 不可用时，依次回退 v1 income 与全量分页
        for url, params, is_trunc in (
            (f"{RACCOON_BASE}{RACCOON_POINTS_PREFIX}/bills", {"type": "income", "paging.limit": 200}, False),
            (f"{RACCOON_BASE}{RACCOON_POINTS_PREFIX}/bills", {"page": 1, "page_size": 20}, True),
        ):
            try:
                fb_resp = await client.get(url, params=params, headers=headers)
                if fb_resp.status_code != 200:
                    continue
                fb_body = fb_resp.json() if fb_resp.content else {}
                fb_code, _, fb_data = _envelope_parts(fb_body)
                if fb_code == 0 and isinstance(fb_data.get("items"), list):
                    fb_paging = fb_data.get("paging") if isinstance(fb_data.get("paging"), dict) else {}
                    fb_more = bool(fb_data.get("has_more") or fb_paging.get("has_more"))
                    return (
                        [it for it in fb_data["items"] if isinstance(it, dict)],
                        is_trunc or fb_more,
                        True,
                    )
            except Exception:
                continue
        return [], True, False

    async def fetch_bills_status(self, access_token: str) -> Dict[str, Any]:
        meta = _lookup_account_meta(access_token)
        headers = self._headers(access_token, str(meta.get("office_identity") or ""))
        try:
            async with httpx.AsyncClient(timeout=12.0) as client:
                items, truncated, ok = await self._fetch_income_bills(client, headers)
            if not ok:
                return {"today_granted": False, "seven_day_active": False, "summary": "流水暂不可用"}
            return _inspect_daily_grant_bills(items, truncated=truncated)
        except Exception:
            return {"today_granted": False, "seven_day_active": False, "summary": "流水暂不可用"}

    async def fetch_user_quota_summary(
        self,
        access_token: str,
        project_id: Optional[str] = None,
        force_refresh: bool = False,
        account_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        meta = _lookup_account_meta(access_token)
        org = str(meta.get("office_identity") or "")
        headers = self._headers(access_token, org)
        setting_url = (
            f"{RACCOON_BASE}/api/web/org/user/office/{org}/setting_info"
            if org
            else f"{RACCOON_BASE}{RACCOON_OFFICE_PREFIX}/setting_info"
        )
        needs_phone_backfill = str(meta.get("name") or "").strip() in {"", "小浣熊账号", str(meta.get("id") or "")}
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                tasks: List[Any] = [
                    client.get(f"{RACCOON_BASE}{RACCOON_POINTS_PREFIX}/balance", headers=headers),
                    self._fetch_income_bills(client, headers),
                    client.get(setting_url, headers=headers),
                ]
                if needs_phone_backfill:
                    tasks.append(self._fetch_user_info_remote(client, access_token, org))
                results = await asyncio.gather(*tasks, return_exceptions=True)

            resp = results[0]
            bills_res = results[1]
            setting_resp = results[2]
            remote_user = results[3] if needs_phone_backfill and len(results) > 3 else None

            if isinstance(resp, Exception):
                return {"ok": False, "error": f"积分查询异常: {resp}"}
            if resp.status_code in (401, 403):
                return {"ok": False, "error_code": "AT_EXPIRED", "error": f"小浣熊登录态已失效 (HTTP {resp.status_code})", "status_code": resp.status_code}
            if resp.status_code == 429:
                return {"ok": False, "rate_limited": True, "error_code": "RATE_LIMITED", "error": "积分查询过于频繁 (429)", "status_code": 429}
            if resp.status_code >= 400:
                return {"ok": False, "error": f"小浣熊积分接口异常 (HTTP {resp.status_code})"}
            body = resp.json() if resp.content else {}
            code_num, message, data = _envelope_parts(body)
            if code_num != 0:
                return {"ok": False, "error": message or f"小浣熊积分接口错误 (code={code_num})"}

            if isinstance(remote_user, dict) and remote_user:
                await self._maybe_backfill_phone_name(access_token, remote_user)

            daily_points_val: Optional[float] = None
            try:
                if data.get("daily_points") is not None:
                    daily_points_val = float(data["daily_points"])
            except (TypeError, ValueError):
                daily_points_val = None

            daily_info: Optional[Dict[str, Any]] = None
            if not isinstance(bills_res, Exception) and isinstance(bills_res, tuple) and bills_res[2]:
                bill_items, bills_truncated, _ = bills_res
                daily_info = _inspect_daily_grant_bills(
                    bill_items,
                    daily_points=daily_points_val,
                    truncated=bills_truncated,
                )

            claim_info: Optional[Dict[str, Any]] = None
            if not isinstance(setting_resp, Exception) and setting_resp.status_code == 200:
                s_body = setting_resp.json() if setting_resp.content else {}
                s_code, _, s_data = _envelope_parts(s_body)
                if s_code == 0 and isinstance(s_data.get("daily_point_claim"), dict):
                    claim_info = s_data["daily_point_claim"]

            return _build_quota_groups(data, daily_info=daily_info, claim_info=claim_info)
        except Exception as exc:
            return {"ok": False, "error": f"积分查询异常: {exc}"}

    @staticmethod
    def _classify_http_error(status_code: int, raw_body: str) -> Dict[str, Any]:
        detail = raw_body.strip()[:400]
        try:
            parsed = json.loads(raw_body)
            if isinstance(parsed, dict):
                err_obj = parsed.get("error") if isinstance(parsed.get("error"), dict) else {}
                raw_code = err_obj.get("code") if err_obj.get("code") is not None else parsed.get("code")
                err_type = str(err_obj.get("type") or raw_code or "")
                err_msg = str(err_obj.get("message") or parsed.get("message") or parsed.get("msg") or detail)
                if (
                    raw_code == RACCOON_RESTRICTED_CODE
                    or str(raw_code) == str(RACCOON_RESTRICTED_CODE)
                    or f"[{RACCOON_RESTRICTED_CODE}]" in raw_body
                    or f"[{RACCOON_RESTRICTED_CODE}]" in err_msg
                ):
                    return {
                        "type": "error",
                        "status_code": 429,
                        "error_code": "RACCOON_RESTRICTED",
                        "cooldown_seconds": RACCOON_RESTRICTED_COOLDOWN_S,
                        "no_retry": True,
                        "error": f"小浣熊账号触发风控 (200109)，已自动休眠 3 小时避免连续撞网关: {err_msg or detail}",
                    }
                # 商汤网关偶发把 429 限频误命名为 quota_exceeded_error
                if status_code == 429 or err_type == "quota_exceeded_error" or "rate limit" in err_msg.lower():
                    return {"type": "error", "status_code": 429, "error": f"小浣熊网关限频 (429): {err_msg}"}
                detail = err_msg or detail
        except (ValueError, TypeError):
            if f"[{RACCOON_RESTRICTED_CODE}]" in raw_body:
                return {
                    "type": "error",
                    "status_code": 429,
                    "error_code": "RACCOON_RESTRICTED",
                    "cooldown_seconds": RACCOON_RESTRICTED_COOLDOWN_S,
                    "no_retry": True,
                    "error": f"小浣熊账号触发风控 (200109)，已自动休眠 3 小时避免连续撞网关: {detail}",
                }

        if status_code in (401, 403):
            return {"type": "error", "status_code": status_code, "error": f"小浣熊鉴权失效 (HTTP {status_code}): {detail}"}
        if status_code == 429:
            return {"type": "error", "status_code": 429, "error": f"小浣熊请求频率受限 (429): {detail}"}
        return {"type": "error", "status_code": status_code, "error": f"小浣熊网关 HTTP {status_code}: {detail}"}

    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        if not access_token:
            yield {"type": "error", "status_code": 401, "error": "小浣熊未提供有效凭据，请先登录。"}
            return

        meta = _lookup_account_meta(access_token)
        headers = self._headers(access_token, str(meta.get("office_identity") or ""))
        headers["Accept"] = "text/event-stream"
        session_id, turn_id = _derive_session_and_turn_ids(access_token, messages, kwargs, meta)
        headers["X-RACCOON-Call-Kind"] = "session_turn"
        headers["X-RACCOON-Session-ID"] = session_id
        headers["X-RACCOON-Turn-ID"] = turn_id

        allow_images = model not in RACCOON_VISION_DENYLIST
        payload: Dict[str, Any] = {
            "model": model,
            "messages": _normalize_openai_messages(messages, allow_images=allow_images),
            "stream": True,
        }
        for key in ("temperature", "top_p", "max_tokens", "tool_choice"):
            if kwargs.get(key) is not None:
                payload[key] = kwargs[key]
        thinking_level = _resolve_raccoon_thinking_level(kwargs.get("reasoning_effort"), model)
        if thinking_level:
            payload["raccoon_thinking_level"] = thinking_level
        cleaned_tools = _clean_openai_tools(kwargs.get("tools"))
        if cleaned_tools:
            payload["tools"] = cleaned_tools

        timeout = httpx.Timeout(connect=20.0, read=180.0, write=60.0, pool=10.0)
        has_effective_output = False
        transient_retries = 0
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)

        while True:
            tool_acc: Dict[int, Dict[str, str]] = {}
            saw_done = False
            saw_finish_reason = False
            last_usage: Optional[Dict[str, Any]] = None
            attempt_had_thinking = False
            attempt_has_output = False

            try:
                # 每次尝试使用独立 AsyncClient（且禁用 h2），避免复用已损坏的 TLS/代理连接
                async with httpx.AsyncClient(timeout=timeout, http2=False) as client:
                    async with client.stream(
                        "POST",
                        f"{RACCOON_BASE}{RACCOON_LLM_PREFIX}/chat/completions",
                        json=payload,
                        headers=headers,
                    ) as response:
                        if response.status_code >= 400:
                            raw_err = (await response.aread()).decode("utf-8", "replace")
                            if (
                                response.status_code in (502, 503, 504)
                                and not has_effective_output
                                and transient_retries < max_transient_retries
                            ):
                                delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                                transient_retries += 1
                                logger.warning(
                                    "[Raccoon] 上游返回 HTTP %d，%.1fs 后重建连接自动重试 (%d/%d)",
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
                                saw_done = True
                                break
                            try:
                                chunk = json.loads(raw)
                            except json.JSONDecodeError:
                                continue
                            if not isinstance(chunk, dict):
                                continue

                            if chunk.get("code") not in (None, 0) and not chunk.get("choices"):
                                yield self._classify_http_error(400, json.dumps(chunk, ensure_ascii=False))
                                return

                            usage = chunk.get("usage")
                            if isinstance(usage, dict) and usage:
                                last_usage = usage

                            choices = chunk.get("choices") or []
                            if not isinstance(choices, list) or not choices:
                                continue
                            choice = choices[0] if isinstance(choices[0], dict) else {}
                            if choice.get("finish_reason"):
                                saw_finish_reason = True

                            delta = choice.get("delta") if isinstance(choice.get("delta"), dict) else {}
                            reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                            if isinstance(reasoning, str) and reasoning:
                                attempt_had_thinking = True
                                yield {"type": "thinking", "content": reasoning}

                            content = delta.get("content")
                            if isinstance(content, str) and content:
                                attempt_has_output = True
                                has_effective_output = True
                                yield {"type": "delta", "content": content}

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

                for idx in sorted(tool_acc.keys()):
                    slot = tool_acc[idx]
                    if slot["name"]:
                        attempt_has_output = True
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
                    if not has_effective_output and not attempt_has_output and transient_retries < max_transient_retries:
                        delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                        transient_retries += 1
                        logger.warning(
                            "[Raccoon] 流式输出未收到结束标记（尚未产出正文/工具），%.1fs 后重建连接自动重试 (%d/%d)",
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
                        "error": "小浣熊流式输出中途断流（未收到 [DONE] 或 finish_reason）",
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
                        "[Raccoon] stream_chat 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/%d)",
                        err_desc,
                        delay,
                        transient_retries,
                        max_transient_retries,
                    )
                    if attempt_had_thinking:
                        yield {"type": "thinking", "content": "\n\n"}
                    await asyncio.sleep(delay)
                    continue
                logger.warning("[Raccoon] stream_chat 请求失败: %s", err_desc, exc_info=True)
                yield build_transport_error_chunk("小浣熊请求失败", exc)
                return


def register_raccoon_adapters(manager: Any) -> None:
    if not is_raccoon_enabled():
        return
    manager._adapters[RACCOON_PROVIDER_ID] = RaccoonAdapter()
    manager._accounts.setdefault(RACCOON_PROVIDER_ID, [])
    manager._active_index.setdefault(RACCOON_PROVIDER_ID, 0)


def get_raccoon_default_models(provider_id: str) -> List[Dict[str, Any]]:
    if not is_raccoon_enabled() or provider_id != RACCOON_PROVIDER_ID:
        return []
    return list(RACCOON_FALLBACK_MODELS)


def get_raccoon_overview_entries(manager: Any) -> List[Dict[str, Any]]:
    if not is_raccoon_enabled():
        return []
    accounts = manager._accounts.get(RACCOON_PROVIDER_ID, [])
    models = manager.get_active_models(RACCOON_PROVIDER_ID) or list(RACCOON_FALLBACK_MODELS)
    return [{
        "id": RACCOON_PROVIDER_ID,
        "display_name": "小浣熊",
        "sub_title": "SenseNova Raccoon",
        "author": "SenseNova",
        "status": "configured" if accounts else "unconfigured",
        "account_count": len(accounts),
        "model_count": len(models),
        "icon": "raccoon",
        "can_add": True,
    }]


def get_raccoon_pro_providers(manager: Any) -> List[Dict[str, Any]]:
    if not is_raccoon_enabled():
        return []
    accounts = manager.list_accounts(RACCOON_PROVIDER_ID)
    if not accounts:
        return []
    enabled = manager.get_enabled_models(RACCOON_PROVIDER_ID)
    models = manager.get_active_models(RACCOON_PROVIDER_ID) or list(RACCOON_FALLBACK_MODELS)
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
            if model.get("reasoning", False):
                tags.append("reasoning")
            if not tags:
                tags.append("chat")
        ctx_len = model.get("context_window") or 256000
        entry: Dict[str, Any] = {
            "id": mid,
            "name": model.get("name", mid),
            "tags": tags,
            "icon": "⚡",
            "added_by_user": False,
            "context_length": ctx_len,
            "context_window": ctx_len,
            "vision": model.get("vision", True),
            "tools": model.get("tools", True),
            "provider": RACCOON_PROVIDER_ID,
            "pricing": None,
        }
        if model.get("multiplier") is not None:
            entry["multiplier"] = model["multiplier"]
        if model.get("original_multiplier") is not None:
            entry["original_multiplier"] = model["original_multiplier"]
        if model.get("billing_status"):
            entry["billing_status"] = model["billing_status"]
        if model.get("billing_status_note"):
            entry["billing_status_note"] = model["billing_status_note"]
        efforts = _raccoon_levels_to_efforts(model)
        if efforts:
            entry["reasoning_efforts"] = efforts
        entries.append(entry)
    return [{
        "id": RACCOON_PROVIDER_ID,
        "name": "SenseNova Raccoon",
        "display_name": "小浣熊（算力账号）",
        "base_url": f"{RACCOON_BASE}{RACCOON_LLM_PREFIX}",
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
        "description": "商汤小浣熊算力账号池（实验性）",
        "icon": "⚡",
        "homepage": RACCOON_BASE,
        "api_key_url": "",
        "has_api_key": True,
        "models": entries,
    }]


async def _finish_login(login_id: str, state: str, code: str) -> None:
    pending = _PENDING_LOGINS.get(login_id)
    if not pending or not hmac.compare_digest(str(pending.get("state") or ""), state):
        return
    try:
        adapter = RaccoonAdapter()
        token_data = await adapter.exchange_token(code=code, redirect_uri=pending["redirect_uri"])
        token = token_data["access_token"]
        refresh_token = token_data.get("refresh_token", "")
        profile = await adapter.fetch_user_info(token)
        if profile["id"].startswith("token-") and refresh_token:
            profile["id"] = "token-" + hashlib.sha256(refresh_token.encode("utf-8")).hexdigest()[:24]
            profile["email"] = profile["id"]

        manager = pending["manager"]
        manager.add_or_update_account(
            RACCOON_PROVIDER_ID,
            {
                **profile,
                "access_token": token,
                "refresh_token": refresh_token,
                "expires_at": token_data.get("expires_at") or _jwt_exp(token),
                "office_identity": token_data.get("office_identity", ""),
                "enabled": True,
            },
        )
        # 绑定后顺手同步一次实时模型目录（失败不阻断登录成功态）
        try:
            live_models = await adapter.fetch_recommended_models(token)
            if live_models:
                manager.set_synced_models(RACCOON_PROVIDER_ID, live_models)
        except Exception as sync_exc:
            logger.debug("[Raccoon] 登录后自动同步模型目录跳过: %s", sync_exc)

        pending["status"] = "success"
    except Exception as exc:
        logger.warning("[Raccoon] 授权处理失败: %s", exc)
        pending["status"] = "error"
        pending["error"] = str(exc)


def _close_loopback(entry: Dict[str, Any]) -> None:
    sock = entry.get("sock")
    if sock:
        try:
            sock.close()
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


def _validate_loopback_request(raw: bytes, expected_port: int, expected_state: str, peer_ip: str) -> Tuple[Optional[str], str]:
    if peer_ip not in {"127.0.0.1", "::1"}:
        return None, "source"
    head = raw.split(b"\r\n\r\n", 1)[0].decode("ascii", "ignore")
    lines = head.split("\r\n")
    if not lines:
        return None, "url"
    parts = lines[0].split()
    if len(parts) != 3 or parts[0] != "GET" or not parts[2].startswith("HTTP/"):
        return None, "method"

    headers: Dict[str, str] = {}
    for hdr in lines[1:]:
        if ":" in hdr:
            k, v = hdr.split(":", 1)
            headers[k.strip().lower()] = v.strip()

    expected_host = f"127.0.0.1:{expected_port}"
    if headers.get("host") and headers["host"] != expected_host:
        return None, "host"
    if "origin" in headers and headers["origin"] != RACCOON_BASE:
        return None, "origin"
    if "sec-fetch-dest" in headers and headers["sec-fetch-dest"] != "document":
        return None, "fetch-dest"

    parsed = urlsplit(parts[1])
    if parsed.path != RACCOON_LOOPBACK_CALLBACK_PATH or parsed.fragment:
        return None, "path"

    query = parse_qs(parsed.query, keep_blank_values=True)
    if not set(query).issubset({"code", "state"}) or len(query.get("code", [])) != 1 or len(query.get("state", [])) != 1:
        return None, "keys"

    recv_state = query["state"][0]
    recv_code = query["code"][0].strip()
    if len(recv_state) != 64 or not hmac.compare_digest(recv_state, expected_state):
        return None, "state"
    if not recv_code or len(recv_code) > 4096:
        return None, "code"
    return recv_code, ""


async def _serve_loopback(login_id: str) -> None:
    entry = _PENDING_LOGINS.get(login_id)
    if not entry:
        return
    loop = asyncio.get_running_loop()
    sock = entry["sock"]
    deadline = time.monotonic() + RACCOON_QR_TIMEOUT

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
                raw = await _read_http_head(loop, client)
                code, reason = _validate_loopback_request(raw, entry["port"], entry["state"], peer_ip)
                if code is None:
                    status_line = "405 Method Not Allowed" if reason == "method" else "400 Bad Request"
                    resp = (
                        f"HTTP/1.1 {status_line}\r\n"
                        "Content-Type: text/plain; charset=utf-8\r\n"
                        "Cache-Control: no-store\r\n"
                        "Connection: close\r\n\r\n"
                        f"rejected: {reason}"
                    ).encode("utf-8")
                    await loop.sock_sendall(client, resp)
                    continue

                html = (
                    "<!doctype html><html><head><meta charset='utf-8'><title>授权成功</title></head>"
                    "<body style='font-family:sans-serif;text-align:center;padding:60px;background:#09090b;color:#f4f4f5;'>"
                    "<h2>小浣熊授权完成，可关闭此页面返回柳如烟。</h2></body></html>"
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
                await _finish_login(login_id, entry["state"], code)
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


def register_raccoon_routes(router: APIRouter) -> None:
    if not is_raccoon_enabled():
        return

    @router.post("/raccoon/login/start")
    async def raccoon_login_start():
        from ..manager import ComputeAccountsManager

        now = time.time()
        for stale_id, stale in list(_PENDING_LOGINS.items()):
            if stale.get("status") == "pending" or now - stale["created_at"] > RACCOON_LOGIN_RETENTION:
                if stale.get("status") == "pending":
                    stale["status"] = "cancelled"
                _close_loopback(stale)
                if now - stale["created_at"] > RACCOON_LOGIN_RETENTION:
                    _PENDING_LOGINS.pop(stale_id, None)

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind(("127.0.0.1", 0))
            sock.listen(4)
            sock.setblocking(False)
            port = sock.getsockname()[1]
        except OSError as exc:
            sock.close()
            raise HTTPException(status_code=500, detail=f"无法绑定本机回调端口: {exc}") from exc

        redirect_uri = f"http://127.0.0.1:{port}{RACCOON_LOOPBACK_CALLBACK_PATH}"
        auth_params = RaccoonAdapter().generate_auth_params(redirect_uri)
        login_id = secrets.token_urlsafe(24)

        _PENDING_LOGINS[login_id] = {
            "state": auth_params["state"],
            "redirect_uri": redirect_uri,
            "status": "pending",
            "manager": ComputeAccountsManager.get_instance(),
            "created_at": now,
            "sock": sock,
            "port": port,
        }
        asyncio.create_task(_serve_loopback(login_id))
        return {
            "ok": True,
            "login_id": login_id,
            "auth_url": auth_params["auth_url"],
            "expires_in": int(RACCOON_QR_TIMEOUT),
        }

    @router.get("/raccoon/login/poll/{login_id}")
    async def raccoon_login_poll(login_id: str):
        entry = _PENDING_LOGINS.get(login_id)
        if not entry:
            raise HTTPException(status_code=404, detail="登录会话已失效")
        if time.time() - entry["created_at"] > RACCOON_QR_TIMEOUT and entry["status"] == "pending":
            entry["status"] = "timeout"
            _close_loopback(entry)
        return {"status": entry["status"], "error": entry.get("error")}

    @router.post("/raccoon/points/checkin")
    async def raccoon_points_checkin(account_id: Optional[str] = None):
        """只读核验今日每日积分资格与流水状态（新版领取接口受阿里云验证码保护，需在官方端完成人机校验）。"""
        from ..manager import ComputeAccountsManager

        mgr = ComputeAccountsManager.get_instance()
        accounts = mgr._accounts.get(RACCOON_PROVIDER_ID, [])
        if not accounts:
            raise HTTPException(status_code=400, detail="请先绑定小浣熊账号")

        target = next((a for a in accounts if account_id and a.get("id") == account_id), accounts[0])
        token = await mgr.get_valid_access_token(RACCOON_PROVIDER_ID) or str(target.get("access_token") or "")
        adapter = RaccoonAdapter()

        bills_info, claim_info, quota = await asyncio.gather(
            adapter.fetch_bills_status(token),
            adapter.fetch_daily_claim_status(token),
            mgr.get_account_quota(RACCOON_PROVIDER_ID, account_id=target.get("id"), force_refresh=True),
        )
        seven_day = bool(bills_info.get("seven_day_active"))
        today_granted = bool(bills_info.get("today_granted"))
        claim_status = str(claim_info.get("status") or "")
        claimable = bool(claim_info.get("enabled") is True and claim_status == "claimable")
        claim_points = int(claim_info.get("points") or 300)

        if claimable:
            msg = (
                f"今日有 {claim_points} 积分待领取（领取后可用 7 天）。"
                "由于官方领取接口启用了阿里云图形验证码（/api/web/points/v2/daily-claim），"
                "请直接在小浣熊官方客户端或官网点击「领取积分」完成验证。"
            )
        elif seven_day or claim_status == "claimed":
            exp = bills_info.get("expire_date") or ""
            exp_hint = f"（到期：{exp}）" if exp else ""
            msg = f"今日 {claim_points} 积分已领取并享 7 天有效期{exp_hint}"
        elif today_granted:
            msg = "今日每日积分已到账，但当前流水显示仅当日有效。"
        else:
            msg = "已同步最新积分与流水状态；当前未检测到可一键无感领取状态，可在官方客户端确认。"

        return {
            "ok": True,
            "claimable": claimable,
            "claim_status": claim_status or ("claimed" if seven_day else "unknown"),
            "claim_points": claim_points,
            "today_granted": today_granted,
            "seven_day_active": seven_day,
            "daily_info": bills_info,
            "daily_point_claim": claim_info,
            "quota": quota,
            "message": msg,
            "portal_url": RACCOON_BASE,
        }
