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
import json
import logging
import os
import platform as _py_platform
import re
import secrets
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .base import BaseAccountAdapter

logger = logging.getLogger(__name__)

WORKBUDDY_PROVIDER_IDS: Tuple[str, ...] = ("workbuddy", "workbuddy-ai")
_PENDING_TOKEN_CODE = 11217
_PENDING_ACCOUNT_CODE = 12151
_LOGIN_SESSION_TTL = 600.0
_LOGIN_SESSIONS: Dict[str, Dict[str, Any]] = {}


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
    return {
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


CN_DEFAULT_MODELS: List[Dict[str, Any]] = [
    _m("auto", "Auto (智能路由)", 168000, vision=True, tools=True),
    _m("deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=128000, efforts=["none", "low", "high", "max"]),
    _m("deepseek-v4-pro", "DeepSeek-V4-Pro", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=128000, efforts=["none", "high", "xhigh"]),
    _m("glm-5.3", "GLM-5.3", 1000000, vision=True, tools=True, reasoning=True, efforts=["low", "high", "max"]),
    _m("glm-5.3-flash", "GLM-5.3-Flash", 1000000, vision=True, tools=True, reasoning=True, max_output_tokens=131072, efforts=["low", "high", "max"]),
    _m("glm-5.2", "GLM-5.2", 1000000, vision=True, tools=True, reasoning=True, efforts=["high", "xhigh"]),
    _m("kimi-k3-1", "Kimi-K3", 1000000, vision=True, tools=True, reasoning=True, efforts=["low", "high", "xhigh"]),
    _m("kimi-k2.7", "Kimi-K2.7-Code", 256000, vision=True, tools=True),
    _m("minimax-m3", "MiniMax-M3", 512000, vision=True, tools=True),
    _m("hy4-preview-f", "Hy4 Preview", 1000000, vision=True, tools=True, reasoning=True, efforts=["high"]),
    _m("hy3", "Hy3", 192000, vision=True, tools=True, reasoning=True, efforts=["low", "high"]),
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


def _base_headers(
    site: WorkBuddySiteConfig,
    *,
    domain: Optional[str] = None,
    access_token: Optional[str] = None,
    auth_type: str = "oauth",
    uid: str = "",
    enterprise_id: str = "",
    conversation_id: Optional[str] = None,
) -> Dict[str, str]:
    eff_domain = (domain or site.default_domain or "").strip() or site.default_domain
    h: Dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/plain, */*",
        "User-Agent": site.user_agent,
        "X-Domain": eff_domain,
        "X-Product": "SaaS",
        "X-Product-Code": "workbuddy",
        "X-IDE-Name": site.ide_name,
        "X-IDE-Type": site.ide_name,
        "X-IDE-Version": site.ide_version,
        "X-Agent-Purpose": "conversation",
        "X-Agent-Runtime": "local-agent",
        "X-Requested-With": "XMLHttpRequest",
    }
    if access_token:
        h["Authorization"] = f"Bearer {access_token}"
        if auth_type == "api_key":
            h["X-API-Key"] = access_token
    if uid:
        h["X-User-Id"] = uid
    if enterprise_id:
        h["X-Enterprise-Id"] = enterprise_id
        h["X-Tenant-Id"] = enterprise_id
    if conversation_id:
        h["X-Conversation-ID"] = conversation_id
        h["X-Conversation-Message-ID"] = str(uuid.uuid4())
        h["X-Conversation-Request-ID"] = str(uuid.uuid4())
    return h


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


def _normalize_openai_messages(
    messages: List[Dict[str, Any]],
    *,
    allow_images: bool = True,
) -> List[Dict[str, Any]]:
    """规整消息以符合 WorkBuddy /v2/chat/completions 严格契约：
    1. 首条必须是 role='system'（缺失时自动补全，防止 code 11128）。
    2. 不支持视觉的模型自动剔除 image 块避免上游过滤报错。
    3. 清洗非标准 tool_calls 扩展字段，保留 DeepSeek 思考回填 reasoning_content。
    """
    out: List[Dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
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

            text = _stringify_content(raw_content)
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
                    "input_schema": fn.get("parameters") or fn.get("input_schema") or {"type": "object", "properties": {}},
                }
            )

    return "\n\n".join(system_parts), anth_msgs, anth_tools


def _clean_openai_tools(tools: Optional[List[Dict[str, Any]]]) -> Optional[List[Dict[str, Any]]]:
    if not tools:
        return None
    cleaned: List[Dict[str, Any]] = []
    for t in tools:
        if not isinstance(t, dict):
            continue
        if t.get("type") == "function" and isinstance(t.get("function"), dict):
            fn = t["function"]
            cleaned.append(
                {
                    "type": "function",
                    "function": {
                        "name": fn.get("name"),
                        "description": fn.get("description") or "",
                        "parameters": fn.get("parameters") or {"type": "object", "properties": {}},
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
                        "parameters": t.get("parameters") or {"type": "object", "properties": {}},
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


def _parse_workbuddy_catalog(
    raw_data: Dict[str, Any],
    site: WorkBuddySiteConfig,
) -> List[Dict[str, Any]]:
    """解析 /v3/config（及可选 enterprise overlay）为标准模型目录。"""
    raw_models = raw_data.get("models") or []
    if not isinstance(raw_models, list):
        return []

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

        ctx = int(m.get("maxInputTokens") or m.get("contextWindow") or 200000)
        max_out = int(m.get("maxOutputTokens") or 65536)
        supports_images = bool(m.get("supportsImages", True))
        if no_img_re and no_img_re.search(mid):
            supports_images = False
        supports_tools = bool(m.get("supportsToolCall", True))
        supports_reasoning = bool(m.get("supportsReasoning", False))
        reasoning_cfg = m.get("reasoning") if isinstance(m.get("reasoning"), dict) else {}
        efforts = [str(e) for e in (reasoning_cfg.get("supportedEfforts") or []) if e]
        if efforts:
            supports_reasoning = True

        name = str(m.get("name") or mid).strip()
        credits_str = str(m.get("credits") or "").strip()
        if credits_str and credits_str not in name:
            # 将倍率作为副标签提示放在 name 或保留原名
            pass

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
            )
        )
    return parsed


def _build_workbuddy_quota_groups(
    billing_data: Dict[str, Any],
    site: WorkBuddySiteConfig,
) -> Dict[str, Any]:
    """把 WorkBuddy /v2/billing/meter/get-user-resource 响应映射到 AccountQuotaCard 兼容 groups 结构。"""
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
    buckets: List[Dict[str, Any]] = []

    for idx, pkg in enumerate(accounts):
        if not isinstance(pkg, dict):
            continue
        # Status == 3 表示已过期
        if pkg.get("Status") == 3:
            continue

        def _f(key_p: str, key_n: str) -> float:
            val = pkg.get(key_p)
            if val is None or val == "":
                val = pkg.get(key_n, 0)
            try:
                return float(val or 0)
            except (TypeError, ValueError):
                return 0.0

        cycle_remain = _f("CycleCapacityRemainPrecise", "CycleCapacityRemain")
        cycle_size = _f("CycleCapacitySizePrecise", "CycleCapacitySize")
        if cycle_size <= 0:
            cycle_remain = _f("CapacityRemainPrecise", "CapacityRemain")
            cycle_size = _f("CapacitySizePrecise", "CapacitySize")

        total_remain += max(0.0, cycle_remain)
        total_size += max(0.0, cycle_size)

        pkg_name = (
            pkg.get("PackageName")
            or pkg.get("SubProductName")
            or pkg.get("ProductName")
            or pkg.get("PackageCode")
            or f"积分包 #{idx + 1}"
        )
        expired_time = str(pkg.get("ExpiredTime") or pkg.get("CycleEndTime") or "").strip()
        pct = round((cycle_remain / cycle_size) * 100.0, 1) if cycle_size > 0 else 0.0
        pct = max(0.0, min(100.0, pct))
        frac = round(pct / 100.0, 4)

        buckets.append(
            {
                "bucket_id": str(pkg.get("ResourceId") or f"wb_pkg_{idx}"),
                "display_name": str(pkg_name),
                "window": "credits",
                "remaining_fraction": frac,
                "percentage": pct,
                "reset_time": expired_time,
                "reset_in": f"{cycle_remain:.1f} / {cycle_size:.1f} 积分",
                "reset_formatted": expired_time[:16] if expired_time else "长期有效",
                "description": f"剩余 {cycle_remain:.2f} / {cycle_size:.2f} credits",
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
                "description": f"总剩余 {total_remain:.2f} / {total_size:.2f} credits（活跃资源包 {len(buckets)} 个）",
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
        conv_id = str(kwargs.get("conversation_id") or acc.get("id") or uuid.uuid4())
        headers = _base_headers(
            self.site,
            domain=acc.get("domain"),
            access_token=access_token,
            auth_type=acc.get("auth_type", "oauth"),
            uid=acc.get("uid", ""),
            enterprise_id=acc.get("enterprise_id", ""),
            conversation_id=conv_id,
        )
        headers["Accept"] = "text/event-stream"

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

        reasoning_effort = kwargs.get("reasoning_effort")
        if reasoning_effort and "deepseek" in model.lower():
            payload["reasoning_effort"] = reasoning_effort

        async for chunk in self._stream_openai_completions(payload, headers):
            yield chunk

    async def _stream_openai_completions(
        self,
        payload: Dict[str, Any],
        headers: Dict[str, str],
    ) -> AsyncGenerator[Dict[str, Any], None]:
        timeout = httpx.Timeout(connect=20.0, read=180.0, write=30.0, pool=10.0)
        endpoints = self._chat_endpoints()

        last_err: Optional[Dict[str, Any]] = None
        for ep_idx, ep in enumerate(endpoints):
            url = f"{ep}/v2/chat/completions"
            tool_acc: Dict[int, Dict[str, str]] = {}
            saw_done = False
            saw_finish_reason = False
            emitted_any = False
            last_usage: Optional[Dict[str, Any]] = None

            try:
                async with httpx.AsyncClient(timeout=timeout) as client:
                    async with client.stream("POST", url, headers=headers, json=payload) as resp:
                        if resp.status_code != 200:
                            raw_err = (await resp.aread()).decode("utf-8", errors="replace")
                            parsed_err = self._classify_http_error(resp.status_code, raw_err)
                            # 若主路由 5xx 且还有备用路由，自动尝试备用路由
                            if resp.status_code >= 500 and ep_idx + 1 < len(endpoints):
                                last_err = parsed_err
                                continue
                            yield parsed_err
                            return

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
                                err_code = evt.get("code")
                                err_msg = evt.get("msg") or str(evt)
                                yield self._classify_http_error(400, json.dumps(evt, ensure_ascii=False), code_hint=err_code, msg_hint=err_msg)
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

                            rc = delta.get("reasoning_content")
                            if isinstance(rc, str) and rc:
                                emitted_any = True
                                yield {"type": "thinking", "content": rc}

                            txt = delta.get("content")
                            if isinstance(txt, str) and txt:
                                emitted_any = True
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

                for idx in sorted(tool_acc.keys()):
                    slot = tool_acc[idx]
                    if slot["name"]:
                        emitted_any = True
                        yield {
                            "type": "tool_call",
                            "id": slot["id"] or f"call_{idx}_{secrets.token_hex(4)}",
                            "name": slot["name"],
                            "arguments": slot["arguments"] or "{}",
                        }

                if last_usage:
                    yield {"type": "usage", "usage": last_usage}

                if not saw_done and not saw_finish_reason:
                    if not emitted_any and ep_idx + 1 < len(endpoints):
                        last_err = {"type": "error", "error": "WorkBuddy 流式连接被意外掐断（未收到结束标记）"}
                        continue
                    yield {"type": "error", "error": "WorkBuddy 流式输出中途断流（未收到 [DONE] 或 finish_reason）"}
                return
            except httpx.HTTPError as e:
                last_err = {"type": "error", "error": f"WorkBuddy 网络通信异常: {e}"}
                if not emitted_any and ep_idx + 1 < len(endpoints):
                    continue
                yield last_err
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

        timeout = httpx.Timeout(connect=20.0, read=180.0, write=30.0, pool=10.0)
        url = f"{self.site.endpoint}/v1/messages"
        active_tools: Dict[int, Dict[str, str]] = {}

        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                async with client.stream("POST", url, headers=req_headers, json=payload) as resp:
                    if resp.status_code != 200:
                        raw_err = (await resp.aread()).decode("utf-8", errors="replace")
                        yield self._classify_http_error(resp.status_code, raw_err)
                        return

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
                        if etype == "content_block_start":
                            idx = int(evt.get("index", 0) or 0)
                            cb = evt.get("content_block") if isinstance(evt.get("content_block"), dict) else {}
                            if cb.get("type") == "tool_use":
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
                                yield {"type": "delta", "content": str(delta["text"])}
                            elif dtype == "thinking_delta" and delta.get("thinking"):
                                yield {"type": "thinking", "content": str(delta["thinking"])}
                            elif dtype == "input_json_delta" and idx in active_tools:
                                active_tools[idx]["arguments"] += str(delta.get("partial_json") or "")
                        elif etype == "content_block_stop":
                            idx = int(evt.get("index", 0) or 0)
                            if idx in active_tools:
                                slot = active_tools.pop(idx)
                                if slot["name"]:
                                    yield {
                                        "type": "tool_call",
                                        "id": slot["id"],
                                        "name": slot["name"],
                                        "arguments": slot["arguments"] or "{}",
                                    }
                        elif etype == "message_delta":
                            u = evt.get("usage")
                            if isinstance(u, dict) and u:
                                yield {"type": "usage", "usage": u}
                        elif etype == "error":
                            err = evt.get("error") if isinstance(evt.get("error"), dict) else {}
                            yield {"type": "error", "error": err.get("message") or str(evt)}
                            return
        except httpx.HTTPError as e:
            yield {"type": "error", "error": f"WorkBuddy Claude 通道异常: {e}"}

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
                if code_val is None:
                    code_val = obj.get("code")
                msg_val = str(obj.get("displayMsg") or obj.get("msg") or obj.get("message") or msg_val)
        except Exception:
            pass

        if str(code_val) == "11140" or "unusual activity" in msg_val.lower() or "restricted" in msg_val.lower():
            return {
                "type": "error",
                "status_code": 403,
                "error_code": "WBRestricted",
                "error": f"WorkBuddy 账号触发官方风控限制 (11140)：{msg_val}",
            }
        if str(code_val) == "10085":
            return {
                "type": "error",
                "status_code": 403,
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
            model_entries.append(
                {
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
            )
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


def register_workbuddy_routes(router: APIRouter) -> None:
    """把 WorkBuddy 专属端点挂到 compute_accounts router；禁用时不注册路由。"""
    if not is_workbuddy_enabled():
        return

    @router.get("/workbuddy-plugin/status")
    async def workbuddy_plugin_status():
        return {
            "ok": True,
            "enabled": is_workbuddy_enabled(),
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
