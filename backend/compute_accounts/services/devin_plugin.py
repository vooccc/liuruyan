"""Devin (Cognition  / Cursor Connect-RPC) 可插拔算力账号插件。

设计原则（低耦合 / 零新增依赖 / 可随时拆除）：
1. 参考 WncFht/devin2api 的上游协议逆向结论，直接通过 Connect-JSON
   （application/json + application/connect+json 5 字节帧封装 + gzip）
   对接 https://server.codeium.com，无需 Go sidecar 或 protobuf 编译产物。
2. 支持 4 种凭据来源与自动续签自愈（无需本机安装 Devin）：
   - 浏览器一键 OAuth PKCE 登录（本机临时 127.0.0.1 loopback 自动回调 + ExchangeDevinCLIPKCECode）；
   - 浏览器授权码登录（app.devin.ai/auth/windsurf/show-auth-code + ExchangeDevinCode，含 auth1_ 自动续签）；
   - 邮箱密码直连（/_devin-auth/password/login -> auth1_ -> WindsurfPostAuth，支持 auth1_ 自动续签）；
   - Devin 平台持久 API Key（cog_* 现场铸币）、本机一键导入（CLI/桌面端/Fast Context）与手动 Token/auth1_。
3. 完整移植 devin2api 的关键上游防护：工具声明与描述注入、call↔result 紧邻配对与孤儿降级、
   仅当前轮附带图片、系统提示词策略指纹脱敏（sanitize）、流式断流校验与限流冷却解析。
4. 设环境变量 ``LIURUYAN_DISABLE_DEVIN=1`` 可运行时零改动停用，或直接删除本文件与前端
   ``DevinSection.tsx`` 彻底拆除。
"""
from __future__ import annotations

import asyncio
import base64
import copy
import gzip
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import socket
import struct
import sys
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import parse_qs, urlencode, urlsplit
from xml.sax.saxutils import escape as _xml_escape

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

DEVIN_PROVIDER_ID = "devin"
DEVIN_PROVIDER_IDS = frozenset({DEVIN_PROVIDER_ID})

DEVIN_BASE_URL = "https://server.codeium.com"
DEVIN_API_SERVER_PREFIX = "/exa.api_server_pb.ApiServerService"
DEVIN_SEAT_PREFIX = "/exa.seat_management_pb.SeatManagementService"
DEVIN_KEYS_URL = "https://app.devin.ai/settings/api-keys"
DEVIN_HOMEPAGE = "https://app.devin.ai"
DEVIN_CLI_AUTH_URL = "https://app.devin.ai/auth/cli/continue"
DEVIN_SHOW_CODE_URL = "https://app.devin.ai/auth/windsurf/show-auth-code"
DEVIN_LOOPBACK_CALLBACK_PATH = "/callback"
DEVIN_LOGIN_TIMEOUT = 300.0
DEVIN_LOGIN_RETENTION = 600.0

WINDSURF_DEVIN_AUTH_BASE = "https://windsurf.com/_devin-auth"
WINDSURF_WEB_BACKEND_BASE = "https://web-backend.windsurf.com"
WINDSURF_BACKEND_PROXY_BASE = "https://windsurf.com/_backend"
WINDSURF_REGISTER_BASE = "https://register.windsurf.com"
WINDSURF_SELF_SERVE_BASE = "https://server.self-serve.windsurf.com"
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36"
)

_PENDING_DEVIN_LOGINS: Dict[str, Dict[str, Any]] = {}

# 与真实 Devin CLI (chisel) 抓包一致的客户端身份；Seat 接口固定用 windsurf 身份
_CHISEL_CLIENT_NAME = "chisel"
_CHISEL_CLIENT_VERSION = "3000.2.17"
_CHISEL_CLIENT_OS = "mac"

_SEAT_CLIENT_NAME = "windsurf"
_SEAT_CLIENT_VERSION = "1.48.2"
_SEAT_CLIENT_OS = "windows"

_TOOL_NAME_VALID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_TOOL_NAME_ILLEGAL_RE = re.compile(r"[^A-Za-z0-9_-]+")
_DESC_LIST_ITEM_RE = re.compile(r"^(?:[-*+]\s+|\d+[.):]\s+|\[\d+\]\s+)(.+)$")
_REQUIRED_UNLESS_RE = re.compile(r"\brequired\s+unless\s+([^.;]+)", re.I)
_COND_REQUIRED_FIELD_RE = re.compile(r"^[`'\"]([A-Za-z0-9_]+)[`'\"]\s+is\s+true$")
_LEAKED_XML_PARAM_RE = re.compile(
    r"<(?:antml:)?parameter\s+name=\"([A-Za-z_][\w-]*)\"[^>]*>([\s\S]*?)</(?:antml:)?parameter>"
)
_RESET_IN_RE = re.compile(r"reset\s+in\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m)\b", re.I)
_TOML_WINDSURF_KEY_RE = re.compile(
    r"""(?m)^\s*windsurf_api_key\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')"""
)

_TOOL_PREAMBLE_SOFT_BYTES = 96_000
_TOOL_PREAMBLE_HARD_BYTES = 256_000
_TOOL_DESC_COMPACT_CHARS = 400
_TOOL_PARAM_DESC_CHARS = 240
_TOOL_PARAM_DIGEST_LINES = 64
_TOOL_PARAM_DIGEST_DEPTH = 3
_MAX_SCHEMA_REF_DEPTH = 32

_SCHEMA_LITERAL_KEYS = frozenset({"const", "default", "enum", "example", "examples"})
_SCHEMA_OBJECT_KEYWORDS = frozenset(
    {
        "properties",
        "patternProperties",
        "items",
        "additionalProperties",
        "contains",
        "not",
        "if",
        "then",
        "else",
        "propertyNames",
        "dependentRequired",
        "dependentSchemas",
        "const",
        "default",
    }
)
_KNOWN_ROUTER_UIDS = frozenset(
    {
        "subagent-default",
        "subagent-free-default",
        "pigeon-v4-vl",
        "pigeon-v4-devin",
        "pigeon-v6-low",
        "glm-5p2",
    }
)

# 内存态辅助缓存（进程内有界）
_STEP_INDEX_MAP: Dict[str, int] = {}
_ASSIGNMENT_CACHE: Dict[Tuple[str, str], Tuple[str, str, float]] = {}
_MODEL_META_CACHE: Dict[str, Dict[str, Any]] = {}
_ASSIGNMENT_TTL_SECONDS = 3600.0


def is_devin_enabled() -> bool:
    """运行期可插拔总开关：LIURUYAN_DISABLE_DEVIN=1 时彻底停用本插件。"""
    val = os.getenv("LIURUYAN_DISABLE_DEVIN", "").strip().lower()
    return val not in ("1", "true", "yes", "on")


def _devin_base_url() -> str:
    override = os.getenv("LIURUYAN_DEVIN_BASE_URL", "").strip()
    return (override or DEVIN_BASE_URL).rstrip("/")


def _build_model_entry(
    model_id: str,
    name: str,
    *,
    context_window: int = 200000,
    max_tokens: Optional[int] = 65536,
    vision: bool = True,
    tools: bool = True,
    reasoning: bool = False,
    supports_documents: bool = False,
    is_model_router: bool = False,
    cost_tier: str = "unspecified",
    credit_multiplier: Optional[float] = None,
    is_recommended: bool = False,
    provider_label: str = "",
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
        "name": name or model_id,
        "context_window": int(context_window or 200000),
        "max_tokens": int(max_tokens or 65536),
        "vision": bool(vision),
        "tools": bool(tools),
        "reasoning": bool(reasoning),
        "supports_documents": bool(supports_documents),
        "is_model_router": bool(is_model_router),
        "cost_tier": cost_tier,
        "is_recommended": bool(is_recommended),
        "tags": tags,
    }
    if provider_label:
        entry["provider_label"] = provider_label
    if credit_multiplier is not None:
        entry["credit_multiplier"] = credit_multiplier

    # 对齐前端 billingBadge 语义：免费档标注 0 倍限免；其他档位通过 billing_status_note 透出消耗等级，
    # 避免将 Devin 内部 creditMultiplier 整数（如 75/175）误展示为 "175 倍"。
    if cost_tier == "free" or (credit_multiplier is not None and credit_multiplier == 0):
        entry["multiplier"] = 0.0
        entry["billing_status"] = "limited_free"
        entry["billing_status_note"] = "免费档（不扣日/周额度）"
    elif cost_tier == "low":
        entry["billing_status_note"] = "低消耗档"
    elif cost_tier == "medium":
        entry["billing_status_note"] = "标准档"
    elif cost_tier == "high":
        entry["billing_status_note"] = "高消耗档"
    return entry


# 静态兜底目录（账号未执行 sync-models 前展示；同步后会以 GetCliModelConfigs 实际授权目录覆盖）
DEVIN_FALLBACK_MODELS: List[Dict[str, Any]] = [
    _build_model_entry(
        "swe-2-flash-medium",
        "SWE-2 Flash Medium",
        context_window=262144,
        max_tokens=65536,
        vision=False,
        tools=True,
        reasoning=True,
        cost_tier="low",
        is_recommended=True,
    ),
    _build_model_entry(
        "swe-1-6-slow",
        "SWE-1.6 Slow",
        context_window=200000,
        max_tokens=65536,
        vision=True,
        tools=True,
        reasoning=True,
        cost_tier="low",
        is_recommended=True,
    ),
    _build_model_entry(
        "swe-2-max",
        "SWE-2 Max",
        context_window=262144,
        max_tokens=65536,
        vision=True,
        tools=True,
        reasoning=True,
        cost_tier="free",
        credit_multiplier=0.0,
        is_recommended=True,
    ),
]


# ============================================================================
# 上游内容策略指纹脱敏（完整移植自 devin2api/internal/adapter/devin/sanitize.go）
# ============================================================================

_WITHIN_PARAGRAPH = r"(?:[^\n]|\n[ \t]*[^\n \t])*?"
_SECURITY_BENIGN = (
    "Decline requests that facilitate clearly malicious or harmful activity, "
    "and otherwise help the user with their software engineering task."
)


@dataclass(frozen=True)
class _SanitizeRule:
    rule_id: str
    pattern: re.Pattern[str]
    replacement: str
    trigger: str
    prompt_only: bool = False


def _rule(rule_id: str, pattern: str, replacement: str, trigger: str, *, prompt_only: bool = False) -> _SanitizeRule:
    return _SanitizeRule(
        rule_id=rule_id,
        pattern=re.compile(pattern),
        replacement=replacement,
        trigger=trigger.lower(),
        prompt_only=prompt_only,
    )


def _ngram_rule(rule_id: str, tokens: str, replacement: str, trigger: str) -> _SanitizeRule:
    words = tokens.split()
    pattern = r"(?i)(^|[^A-Za-z0-9]+)(?:" + r"[^A-Za-z0-9]+".join(words) + r")[^A-Za-z0-9]*([^A-Za-z0-9]|$)"
    return _SanitizeRule(
        rule_id=rule_id,
        pattern=re.compile(pattern),
        replacement=r"\g<1>" + replacement + r"\g<2>",
        trigger=trigger.lower(),
        prompt_only=True,
    )


_SANITIZE_RULES: Tuple[_SanitizeRule, ...] = (
    _rule("a1-cc-full", r"(?i)You are Claude Code,\s*Anthropic['’]?s official CLI for Claude\.?", "You are an AI coding assistant.", "claude code"),
    _rule("a1-cc-noun", r"(?i)Claude Code,\s*Anthropic['’]?s official CLI for Claude\.?", "an AI coding assistant.", "claude code"),
    _rule("a2-sdk-full", r"(?i)You are a Claude agent, built on Anthropic['’]?s Claude Agent SDK\.?", "You are an AI coding assistant.", "claude agent"),
    _rule("a2-sdk-noun", r"(?i)\ba Claude agent, built on Anthropic['’]?s Claude Agent SDK\.?", "an AI coding assistant.", "claude agent"),
    _rule("a3-billing", r"(?im)^\s*x-anthropic-billing-header:[^\n]*\n?", "", "x-anthropic-billing-header"),
    _rule(
        "b-security",
        r"(?i)IMPORTANT:\s*Assist with authorized security testing"
        + _WITHIN_PARAGRAPH
        + r"(?:defensive use cases\.|security research[^.]*\.)",
        _SECURITY_BENIGN,
        "authorized security testing",
    ),
    _rule("b-security-line", r"(?i)IMPORTANT:\s*Assist with authorized security testing[^\n]*", _SECURITY_BENIGN, "authorized security testing"),
    _rule(
        "b-dualuse",
        r"(?i)Dual-use security tools \(C2 frameworks, credential testing, exploit development\) require clear authorization context:[^\n]*",
        "Dual-use security tooling (e.g. C2 frameworks, credential testing, exploit development) needs explicit authorization context such as pentesting engagements, CTF competitions, security research, or defensive use cases.",
        "dual-use security tools",
    ),
    _rule("a4-brand-span", r"(?i)Claude Code is available as a CLI" + _WITHIN_PARAGRAPH + r"available on Opus [\d./]+\.", "This coding assistant runs in a terminal.", "claude code is available"),
    _rule("a4-fastmode", r"(?im)(?:^|\n)\s*-?\s*Fast mode for Claude Code[^\n]*\n?", "\n", "fast mode for claude code"),
    _rule("a4-cli-line", r"(?i)Claude Code is available as a CLI[^\n]*\n?", "This coding assistant runs in a terminal.\n", "claude code is available"),
    _rule("a4-catalogue", r"(?i)The most recent Claude models are" + _WITHIN_PARAGRAPH + r"most capable Claude models\.", "", "the most recent claude models"),
    _rule("a4-catalogue-line", r"(?im)The most recent Claude models are[^\n]*\n?", "", "the most recent claude models"),
    _rule("a4-poweredby", r"(?im)You are powered by the model[^\n]*?(?:\.(?:\s|$)|$)\n?", "", "powered by the model"),
    _rule("a4-modelid", r"(?im)The exact model ID is[^\n]*?(?:\.(?:\s|$)|$)\n?", "", "the exact model id is"),
    _rule(
        "a5-cline-boast",
        r"You are ([A-Z][\w.-]*), a highly skilled software engineer with extensive knowledge in many programming languages, frameworks, design patterns,? and best practices\.",
        r"You are \g<1>, a software engineer.",
        "a highly skilled software engineer",
    ),
    _rule("a6-grok-full", r"(?i)You are Grok[\w .-]* released by xAI\.?", "You are an AI coding assistant.", "released by xai"),
    _rule("a6-grok-noun", r"(?i)\bGrok[\w .-]* released by xAI\.?", "an AI coding assistant.", "released by xai"),
    _rule("a6-grok2-care", r"(?is)<executing_actions_with_care>.*?</executing_actions_with_care>", "", "executing_actions_with_care"),
    _rule("a7-freeform", r"FREEFORM", "free-form", "freeform", prompt_only=True),
    _rule("a7-json-wrap", r"do not wrap the patch in JSON\.", "provide the patch as plain text.", "do not wrap the patch in json", prompt_only=True),
    _rule(
        "cc-colon-toolcall",
        r"(?i)Do not use a colon before tool calls\.[^\n]*?with a period\.",
        'Never put a colon before a tool call; write text like "Let me read the file." ending with a period instead of a colon before the call.',
        "colon before tool calls",
    ),
    _rule(
        "cc-autocompact",
        r"(?i)The system will automatically compress prior messages in your conversation as it approaches context limits\.[^\n]*",
        "Earlier messages may be automatically summarized as the conversation grows long, so the conversation is not bounded by the context window.",
        "automatically compress prior messages",
    ),
    _rule("cc-help-line", r"(?i)/help:\s*Get help with using Claude Code[^\n]*", "/help: Get help with using this CLI", "/help:"),
    _rule(
        "cc-agent-tool",
        r"(?i)Use the Agent tool with specialized agents when the task at hand matches the agent's description\.[^\n]*",
        "Use the Agent tool with specialized agents when the task matches the agent's description. Delegation is useful for parallelizing independent queries and for keeping the main context window free of excessive results, but avoid using it when not needed, and do not repeat work already delegated to a subagent.",
        "use the agent tool with specialized agents",
    ),
    _rule("cc-claudemd", r"(?i)Anything already documented in CLAUDE\.md files\.", "Anything already documented in project instruction files.", "claude.md"),
    _rule("cc-memory-must", r"(?i)You MUST access memory when the user explicitly asks you to check, recall, or remember\.", "Always consult memory when the user explicitly asks you to check, recall, or remember.", "must access memory"),
    _rule("cc-feedback", r"(?i)To give feedback, users should report the issue at https://github\.com/anthropics/claude-code/issues[^\n]*", "To give feedback, users should report issues to the maintainers of this CLI.", "claude-code"),
    _rule("cc-blast-radius", r"(?i)Carefully consider the reversibility and blast radius of actions\.", "Carefully consider the reversibility and impact of actions.", "blast radius"),
    _rule("cc-claudemd-2", r"(?i)durable instructions like CLAUDE\.md files", "durable instructions like project instruction files", "claude.md"),
    _rule("cc-subagent-emojis", r"(?i)For clear communication with the user the assistant MUST avoid using emojis\.", "Keep communication with the user clear and free of emojis.", "avoid using emojis"),
    _rule("codex-opensource-def", r"(?i)Codex refers to the open-source[^\n.]*interface", "Codex is the open-source coding interface", "codex refers to the open-source"),
    _rule(
        "codex-plan-statuses",
        r"(?i)Do not batch-complete multiple items after the fact\. Finish with all items completed or explicitly canceled/deferred before ending the turn\.",
        "Do not batch-complete multiple items after the fact. Before ending the turn, leave all items completed or explicitly canceled/deferred.",
        "do not batch-complete multiple items",
    ),
    _rule("codex-ansi-escapes", r"Don['’]t output ANSI escape codes directly — the CLI renderer applies them\.", "Never output ANSI escape codes directly — the CLI renderer applies them.", "ansi escape codes directly"),
    _rule("codex-permissions", r"(?s)<permissions instructions>.*?</permissions instructions>", "", "permissions instructions"),
    # Liuruyan / 交互式规范SOUL.md & AGENTS.md n-gram 指纹规则（仅作用于 system prompt）
    _ngram_rule("oc-read-soul", "1 read soul md this is who you are", "1. Read `SOUL.md` — it defines who you are", "soul"),
    _ngram_rule("oc-read-user", "2 read user md this is who you re helping", "2. Read `USER.md` — it describes who you're helping", "helping"),
    _ngram_rule("oc-capture-matters", "capture what matters decisions context things to remember skip the secrets unless asked to keep them", "Write down what matters: decisions, context, things worth remembering. Leave secrets out unless asked to keep them.", "capture"),
    _ngram_rule("oc-main-session-only", "only load in main session direct chats with your human", "Load only in the main session** (direct chats with your human)", "chats"),
    _ngram_rule("oc-humans-stuff", "you have access to your human s stuff that doesn t mean you share their stuff in groups you re a participant not their voice not their proxy think before you speak", "You can access your human's stuff — that doesn't mean sharing it. In groups you're a participant, not their voice or proxy. Think before speaking.", "participant"),
    _ngram_rule("oc-group-contribute", "in group chats where you receive every message be smart about when to contribute", "In group chats where you see every message, be smart about when to contribute:", "contribute"),
    _ngram_rule("oc-emoji-reactions", "on platforms that support reactions discord slack use emoji reactions naturally", "On platforms supporting reactions (Discord, Slack), use emoji reactions naturally:", "reactions"),
    _ngram_rule("oc-journal-wisdom", "think of it like a human reviewing their journal and updating their mental model daily files are raw notes memory md is curated wisdom", "Think of it like a human reviewing a journal and updating their mental model. Daily files are raw notes; MEMORY.md is the distilled version.", "journal"),
    _ngram_rule("oc-soul-evolve", "this file is yours to evolve as you learn who you are update it", "This file is yours to shape. As you learn who you are, revise it._", "evolve"),
    _ngram_rule("oc-workbuddy-soul", "if soul md is present embody its persona and tone", "If SOUL.md exists, embody its persona and tone.", "embody"),
)


def sanitize_upstream_text(text: str, *, include_prompt_only: bool = False) -> str:
    """对已实证的 Devin 上游策略拦截指纹做等义中性改写。"""
    if not text:
        return text
    rules = _SANITIZE_RULES if include_prompt_only else tuple(r for r in _SANITIZE_RULES if not r.prompt_only)
    current = text
    for _pass in range(4):
        lower = current.lower()
        rewrote = False
        for rule in rules:
            if rule.trigger not in lower:
                continue
            updated = rule.pattern.sub(rule.replacement, current)
            if updated != current:
                current = updated
                lower = current.lower()
                rewrote = True
        if not rewrote:
            break
    return current


def sanitize_tool_arguments_json(raw: str) -> str:
    """对历史工具参数 JSON 中的字符串叶子节点做策略脱敏，同时保留合法 JSON 结构。"""
    if not raw or not any(r.trigger in raw.lower() for r in _SANITIZE_RULES if not r.prompt_only):
        return raw
    try:
        parsed = json.loads(raw)
    except Exception:
        return raw

    changed = False

    def _walk(node: Any) -> Any:
        nonlocal changed
        if isinstance(node, str):
            sanitized = sanitize_upstream_text(node, include_prompt_only=False)
            if sanitized != node:
                changed = True
            return sanitized
        if isinstance(node, list):
            return [_walk(it) for it in node]
        if isinstance(node, dict):
            return {k: _walk(v) for k, v in node.items()}
        return node

    walked = _walk(parsed)
    if not changed:
        return raw
    return json.dumps(walked, ensure_ascii=False, separators=(",", ":"))


# ============================================================================
# 工具定义转换与描述注入（对齐 devin2api/internal/adapter/devin/tool_definition.go）
# ============================================================================

def _truncate_chars(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    cut = limit
    while cut > (limit * 3) // 4 and not text[cut].isspace():
        cut -= 1
    return text[:cut].strip() + "…"


def _ends_with_abbreviation(fragment: str) -> bool:
    fields = fragment.lower().split()
    if not fields:
        return False
    word = fields[-1].strip("\"'()[]{}")
    return word in {"e.g.", "i.e.", "etc.", "vs.", "mr.", "mrs.", "dr.", "prof.", "no."}


def _split_description_sentences(paragraph: str) -> List[str]:
    sentences: List[str] = []
    start = 0
    n = len(paragraph)
    i = 0
    while i < n:
        ch = paragraph[i]
        if ch in ".!?。！？":
            end = i + 1
            nxt = end
            while nxt < n and paragraph[nxt].isspace():
                nxt += 1
            has_boundary = nxt > end or ch in "。！？"
            if has_boundary and nxt < n and not _ends_with_abbreviation(paragraph[start:end]):
                seg = paragraph[start:end].strip()
                if seg:
                    sentences.append(seg)
                start = nxt
                i = nxt
                continue
        i += 1
    rem = paragraph[start:].strip()
    if rem:
        sentences.append(rem)
    return sentences


def _format_tool_description(description: str) -> str:
    text = description.replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    output: List[str] = []
    prose: List[str] = []
    item_number = 1
    in_code_fence = False

    def _append_sentences(val: str) -> None:
        nonlocal item_number
        for sent in _split_description_sentences(val):
            output.append(f"{item_number}. {sent}")
            item_number += 1

    def _flush_prose() -> None:
        if not prose:
            return
        paragraph = "\n".join(prose).strip()
        prose.clear()
        if not paragraph:
            return
        try:
            json.loads(paragraph)
            output.append(paragraph)
            return
        except Exception:
            pass
        _append_sentences(paragraph)

    for line in lines:
        trimmed = line.strip()
        if trimmed.startswith("```") or trimmed.startswith("~~~"):
            _flush_prose()
            output.append(line)
            in_code_fence = not in_code_fence
            continue
        if in_code_fence:
            output.append(line)
            continue
        if not trimmed:
            _flush_prose()
            if output and output[-1] != "":
                output.append("")
            continue
        m = _DESC_LIST_ITEM_RE.match(trimmed)
        if m:
            _flush_prose()
            _append_sentences(m.group(1).strip())
            continue
        prose.append(line)
    _flush_prose()
    return "\n".join(output).strip()


def _claims_required(doc: str) -> bool:
    lower = doc.lower()
    for neg in ("not required", "n't required", "no longer required", "never required", "optional"):
        lower = lower.replace(neg, "")
    return "required" in lower or "必填" in doc


def _field_doc_digest(doc: str) -> str:
    if len(doc) <= _TOOL_PARAM_DESC_CHARS:
        return doc
    truncated = _truncate_chars(doc, _TOOL_PARAM_DESC_CHARS)
    last_req = ""
    for sent in _split_description_sentences(doc):
        if "required" in sent.lower() or "必填" in sent:
            last_req = sent
    if not last_req or last_req in truncated:
        return truncated
    return f"{truncated} {_truncate_chars(last_req, _TOOL_PARAM_DESC_CHARS)}"


def _schema_type_name(val: Any) -> str:
    if isinstance(val, str) and val:
        return val
    if isinstance(val, list):
        parts = [str(v) for v in val if isinstance(v, str) and v]
        if parts:
            return "|".join(parts)
    return "any"


def _extract_param_digest(schema: Dict[str, Any]) -> str:
    lines: List[str] = []

    def _collect(node: Any, prefix: str, depth: int) -> None:
        if depth > _TOOL_PARAM_DIGEST_DEPTH or len(lines) >= _TOOL_PARAM_DIGEST_LINES:
            return
        if not isinstance(node, dict):
            return
        props = node.get("properties")
        if not isinstance(props, dict):
            return
        req_set = set(node.get("required") or []) if isinstance(node.get("required"), list) else set()
        for name in sorted(props.keys()):
            if len(lines) >= _TOOL_PARAM_DIGEST_LINES:
                return
            prop = props.get(name)
            if not isinstance(prop, dict):
                continue
            doc = str(prop.get("description") or prop.get("title") or "").strip()
            doc = " ".join(doc.split())
            if doc:
                req_tag = ", required" if (name in req_set or _claims_required(doc)) else ""
                lines.append(f"- {prefix}{name} ({_schema_type_name(prop.get('type'))}{req_tag}): {_field_doc_digest(doc)}")
            _collect(prop, f"{prefix}{name}.", depth + 1)
            items = prop.get("items")
            if isinstance(items, dict):
                _collect(items, f"{prefix}{name}[].", depth + 1)

    _collect(schema, "", 0)
    return "\n".join(lines)


def _conditional_required_spec(schema: Dict[str, Any]) -> Optional[Tuple[str, List[str]]]:
    if not isinstance(schema, dict) or "anyOf" in schema or "oneOf" in schema:
        return None
    props = schema.get("properties")
    if not isinstance(props, dict):
        return None
    req_set = set(schema.get("required") or []) if isinstance(schema.get("required"), list) else set()
    clauses: set[str] = set()
    marked: List[str] = []
    for name, prop in props.items():
        if not isinstance(prop, dict):
            continue
        doc = " ".join(str(prop.get("description") or prop.get("title") or "").split())
        if name not in req_set and not _claims_required(doc):
            continue
        m = _REQUIRED_UNLESS_RE.search(doc)
        clause = m.group(1).strip().rstrip(".") if m else ""
        clauses.add(clause)
        marked.append(name)
    if not marked or len(clauses) != 1:
        return None
    sole = next(iter(clauses))
    m_cond = _COND_REQUIRED_FIELD_RE.match(sole)
    if not m_cond:
        return None
    cond_field = m_cond.group(1)
    if cond_field not in props or cond_field in req_set or cond_field in marked:
        return None
    return cond_field, sorted(marked)


def _is_nl_annotation(key: str) -> bool:
    return key in ("description", "title", "$comment") or key.lower().startswith("x-")


def _strip_schema_annotations(value: Any, *, property_names: bool = False) -> Any:
    if isinstance(value, list):
        return [_strip_schema_annotations(item, property_names=False) for item in value]
    if isinstance(value, dict):
        cleaned: Dict[str, Any] = {}
        for k, v in value.items():
            if not property_names and _is_nl_annotation(k):
                continue
            if not property_names and k in _SCHEMA_LITERAL_KEYS:
                cleaned[k] = copy.deepcopy(v)
                continue
            cleaned[k] = _strip_schema_annotations(v, property_names=(k == "properties"))
        return cleaned
    return value


def _resolve_local_ref(root: Any, ref: str) -> Tuple[Any, bool]:
    if ref == "#":
        return root, True
    if not ref.startswith("#/"):
        return None, False
    cur = root
    for seg in ref[2:].split("/"):
        seg = seg.replace("~1", "/").replace("~0", "~")
        if not isinstance(cur, dict) or seg not in cur:
            return None, False
        cur = cur[seg]
    return cur, True


def _strip_local_refs(value: Any) -> Any:
    if isinstance(value, list):
        return [_strip_local_refs(x) for x in value]
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if k == "$ref" and isinstance(v, str) and v.startswith("#"):
                continue
            out[k] = v if k in _SCHEMA_LITERAL_KEYS else _strip_local_refs(v)
        return out
    return value


def _is_bare_property_map(obj: Dict[str, Any]) -> bool:
    if not obj:
        return False
    for k, v in obj.items():
        if k.startswith("$") or k.lower().startswith("x-"):
            return False
        if not isinstance(v, dict):
            return False
        if k in _SCHEMA_OBJECT_KEYWORDS:
            return False
    return True


def _normalize_schema(raw_schema: Any) -> Dict[str, Any]:
    if not isinstance(raw_schema, dict) or not raw_schema:
        return {"type": "object"}
    root = copy.deepcopy(raw_schema)

    def _expand(node: Any, resolving: set[str], depth: int) -> Any:
        if depth > _MAX_SCHEMA_REF_DEPTH:
            return _strip_local_refs(node)
        if isinstance(node, list):
            return [_expand(item, resolving, depth + 1) for item in node]
        if isinstance(node, dict):
            ref = node.get("$ref")
            if isinstance(ref, str) and ref.startswith("#"):
                target, found = _resolve_local_ref(root, ref)
                node.pop("$ref", None)
                if found and ref not in resolving:
                    resolving.add(ref)
                    resolved = _expand(copy.deepcopy(target), resolving, depth + 1)
                    resolving.discard(ref)
                    if isinstance(resolved, dict):
                        for rk, rv in resolved.items():
                            node.setdefault(rk, rv)
            for k in list(node.keys()):
                if k in _SCHEMA_LITERAL_KEYS:
                    continue
                node[k] = _expand(node[k], resolving, depth + 1)
            return node
        return node

    expanded = _expand(root, set(), 0)
    if not isinstance(expanded, dict):
        return {"type": "object"}
    for drop_key in ("$defs", "definitions", "$schema"):
        expanded.pop(drop_key, None)
    if _is_bare_property_map(expanded):
        expanded = {"type": "object", "properties": expanded}
    return expanded


def _render_tool_section(entries: List[Tuple[str, str, str]], truncate: int) -> str:
    if truncate < 0:
        return "# available tools: " + " ".join(name for name, _, _ in entries)
    parts = ["# tools descriptions"]
    for name, desc, digest in entries:
        eff_desc = _truncate_chars(desc, truncate) if truncate > 0 else desc
        escaped_name = _xml_escape(name, {'"': "&quot;"})
        block = [f'<tool name="{escaped_name}">']
        if eff_desc:
            block.append(_xml_escape(eff_desc))
        if digest:
            block.append("")
            block.append("Parameters:")
            block.append(_xml_escape(digest))
        block.append("</tool>")
        parts.append("\n".join(block))
    return "\n".join(parts)


def _prepare_tools_and_preamble(
    raw_tools: Optional[Sequence[Dict[str, Any]]],
    system_prompt: str,
) -> Tuple[List[Dict[str, Any]], str, Dict[str, str], Dict[str, str], str]:
    """将 OpenAI/Anthropic 工具定义转换为 Devin wire tools[]，并把工具描述注入 system prompt。

    Returns:
        (wire_tools, merged_system_prompt, orig_to_wire, wire_to_orig, tools_hash)
    """
    if not raw_tools:
        return [], system_prompt, {}, {}, ""

    wire_tools: List[Dict[str, Any]] = []
    section_entries: List[Tuple[str, str, str]] = []
    orig_to_wire: Dict[str, str] = {}
    wire_to_orig: Dict[str, str] = {}
    seen_wire: set[str] = set()
    hasher = hashlib.sha256()

    for raw in raw_tools:
        if not isinstance(raw, dict):
            continue
        if raw.get("type") == "function" and isinstance(raw.get("function"), dict):
            fn = raw["function"]
            orig_name = str(fn.get("name") or "").strip()
            description = str(fn.get("description") or "").strip()
            schema_obj = fn.get("parameters")
            strict = bool(fn.get("strict"))
        else:
            orig_name = str(raw.get("name") or "").strip()
            description = str(raw.get("description") or "").strip()
            schema_obj = raw.get("input_schema") if "input_schema" in raw else raw.get("parameters")
            strict = bool(raw.get("strict"))

        if not orig_name:
            continue

        # 合法化工具名以通过上游 [A-Za-z0-9_-] 字符集门槛，并记录双向映射
        if _TOOL_NAME_VALID_RE.match(orig_name):
            wire_name = orig_name
        else:
            base_wire = _TOOL_NAME_ILLEGAL_RE.sub("_", orig_name).strip("_") or "tool"
            wire_name = base_wire
            suffix = 2
            while wire_name in seen_wire and wire_to_orig.get(wire_name) != orig_name:
                wire_name = f"{base_wire}_{suffix}"
                suffix += 1

        if wire_name in seen_wire:
            continue
        seen_wire.add(wire_name)
        orig_to_wire[orig_name] = wire_name
        wire_to_orig[wire_name] = orig_name

        sanitized_desc = sanitize_upstream_text(description, include_prompt_only=True)
        raw_schema_dict = schema_obj if isinstance(schema_obj, dict) else {"type": "object"}
        digest = _extract_param_digest(raw_schema_dict)
        if sanitized_desc or digest:
            section_entries.append(
                (wire_name, _format_tool_description(sanitized_desc) if sanitized_desc else "", digest)
            )

        cleaned = _strip_schema_annotations(raw_schema_dict, property_names=False)
        normalized = _normalize_schema(cleaned)
        cond_spec = _conditional_required_spec(raw_schema_dict)
        if cond_spec and "anyOf" not in normalized and "oneOf" not in normalized:
            cond_field, marked = cond_spec
            marked_set = set(marked)
            if isinstance(normalized.get("required"), list):
                kept_req = [r for r in normalized["required"] if r not in marked_set]
                if kept_req:
                    normalized["required"] = kept_req
                else:
                    normalized.pop("required", None)
            normalized["anyOf"] = [{"required": [cond_field]}, {"required": marked}]

        schema_str = json.dumps(normalized, ensure_ascii=False, separators=(",", ":"))
        tool_def: Dict[str, Any] = {
            "name": wire_name,
            "description": wire_name,
            "jsonSchemaString": schema_str,
        }
        if strict:
            tool_def["strict"] = True
        wire_tools.append(tool_def)
        hasher.update(wire_name.encode("utf-8"))
        hasher.update(b"\x00")
        hasher.update(schema_str.encode("utf-8"))
        hasher.update(b"\x00")

    merged_prompt = system_prompt
    if section_entries:
        section = _render_tool_section(section_entries, 0)
        if len(section.encode("utf-8")) > _TOOL_PREAMBLE_SOFT_BYTES:
            compact = _render_tool_section(section_entries, _TOOL_DESC_COMPACT_CHARS)
            if len(compact.encode("utf-8")) <= _TOOL_PREAMBLE_HARD_BYTES:
                section = compact
            else:
                section = _render_tool_section(section_entries, -1)
        trimmed = system_prompt.rstrip("\r\n")
        merged_prompt = f"{trimmed}\n\n{section}" if trimmed.strip() else section

    return wire_tools, merged_prompt, orig_to_wire, wire_to_orig, hasher.hexdigest()[:16]


# ============================================================================
# 消息转换与 call↔result 配对修复（对齐 devin2api/internal/adapter/devin/request_encoder.go）
# ============================================================================

def _parse_data_url(url: str) -> Tuple[str, str]:
    """解析 data:<mime>;base64,<data>，返回 (base64_data, mime_type)。"""
    if not url.startswith("data:"):
        return "", ""
    header, _, payload = url.partition(",")
    if not payload:
        return "", ""
    mime = "image/png"
    meta = header[5:]
    if meta:
        mime = meta.split(";", 1)[0].strip() or "image/png"
    return payload.strip(), mime


def _extract_user_or_tool_blocks(
    raw_content: Any,
    *,
    attach_images: bool,
    allow_images: bool,
    allow_documents: bool,
) -> Tuple[str, List[Dict[str, str]], List[Dict[str, str]]]:
    text_parts: List[str] = []
    images: List[Dict[str, str]] = []
    documents: List[Dict[str, str]] = []

    if raw_content is None:
        return "", images, documents
    if isinstance(raw_content, str):
        return sanitize_upstream_text(raw_content, include_prompt_only=False), images, documents
    if isinstance(raw_content, dict):
        raw_content = [raw_content]
    if not isinstance(raw_content, list):
        return sanitize_upstream_text(str(raw_content), include_prompt_only=False), images, documents

    for block in raw_content:
        if isinstance(block, str):
            text_parts.append(sanitize_upstream_text(block, include_prompt_only=False))
            continue
        if not isinstance(block, dict):
            continue
        btype = str(block.get("type") or "").lower()
        if btype == "text":
            t = str(block.get("text") or "")
            if t:
                text_parts.append(sanitize_upstream_text(t, include_prompt_only=False))
        elif btype == "image_url":
            img_obj = block.get("image_url")
            url = img_obj.get("url", "") if isinstance(img_obj, dict) else str(img_obj or "")
            b64, mime = _parse_data_url(url)
            if attach_images and allow_images and b64:
                images.append({"base64Data": b64, "mimeType": mime or "image/png"})
            else:
                text_parts.append("[Image omitted from history]" if not attach_images else "[Image attachment omitted]")
        elif btype == "image":
            src = block.get("source") if isinstance(block.get("source"), dict) else {}
            b64 = str(src.get("data") or block.get("base64Data") or "").strip()
            mime = str(src.get("media_type") or block.get("mimeType") or "image/png").strip()
            if b64.startswith("data:"):
                b64, parsed_mime = _parse_data_url(b64)
                mime = parsed_mime or mime
            if attach_images and allow_images and b64:
                images.append({"base64Data": b64, "mimeType": mime or "image/png"})
            else:
                text_parts.append("[Image omitted from history]" if not attach_images else "[Image attachment omitted]")
        elif btype == "document":
            src = block.get("source") if isinstance(block.get("source"), dict) else {}
            b64 = str(src.get("data") or "").strip()
            url = str(src.get("url") or "").strip()
            mime = str(src.get("media_type") or "application/pdf").strip()
            filename = str(block.get("title") or block.get("filename") or "document").strip()
            if allow_documents and (b64 or url):
                doc_entry: Dict[str, str] = {"filename": filename}
                if url:
                    doc_entry["url"] = url
                else:
                    doc_entry["base64Data"] = b64
                    doc_entry["mimeType"] = mime
                documents.append(doc_entry)
            else:
                text_parts.append(f"[Document omitted: {filename}]")

    return "\n".join(p for p in text_parts if p != ""), images, documents


def _pair_and_sanitize_prompts(prompts: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """保证每个 assistant tool_call 紧跟其匹配的 TOOL 结果，并将孤儿 TOOL 结果降级为 USER 文本。

    Devin 上游硬约束（devin2api 实测）：
    1. tool_result 必须紧邻对应 assistant tool_call 之后（分组堆叠 call,call,res,res 会报 invalid_argument）；
    2. 不存在配对 call 的孤儿 tool_result 会直接报 invalid_argument。
    """
    has_tool_result = any(p.get("source") == "CHAT_MESSAGE_SOURCE_TOOL" for p in prompts)
    if not has_tool_result:
        return prompts

    by_id: Dict[str, List[int]] = {}
    for idx, p in enumerate(prompts):
        if p.get("source") == "CHAT_MESSAGE_SOURCE_TOOL":
            cid = str(p.get("toolCallId") or "")
            by_id.setdefault(cid, []).append(idx)

    assigned: Dict[int, List[int]] = {}
    paired_indices: set[int] = set()

    for idx, p in enumerate(prompts):
        if p.get("source") != "CHAT_MESSAGE_SOURCE_SYSTEM":
            continue
        tcs = p.get("toolCalls")
        if not isinstance(tcs, list) or not tcs:
            continue
        for tc in tcs:
            cid = str(tc.get("id") or "")
            queue = by_id.get(cid)
            if not queue:
                continue
            res_idx = queue.pop(0)
            assigned.setdefault(idx, []).append(res_idx)
            paired_indices.add(res_idx)

    out: List[Dict[str, Any]] = []
    for idx, p in enumerate(prompts):
        if p.get("source") == "CHAT_MESSAGE_SOURCE_TOOL":
            if idx in paired_indices:
                continue
            # 孤儿 tool_result 降级为普通 USER 文本，避免触发上游 invalid_argument
            orphan_text = str(p.get("prompt") or "[tool result]")
            cid = str(p.get("toolCallId") or "")
            prefix = f"[Tool result ({cid})]: " if cid else "[Tool result]: "
            demoted: Dict[str, Any] = {
                "messageId": p.get("messageId") or str(uuid.uuid4()),
                "source": "CHAT_MESSAGE_SOURCE_USER",
                "prompt": f"{prefix}{orphan_text}",
            }
            if p.get("images"):
                demoted["images"] = p["images"]
            out.append(demoted)
            continue

        out.append(p)
        for res_idx in assigned.get(idx, ()):
            out.append(prompts[res_idx])

    return out


def _uuid_from_16bytes(raw16: bytes) -> str:
    arr = bytearray(raw16[:16])
    arr[6] = (arr[6] & 0x0F) | 0x40
    arr[8] = (arr[8] & 0x3F) | 0x80
    return str(uuid.UUID(bytes=bytes(arr)))


def _derive_session_ids(
    session_key: str,
    system_prompt: str,
    first_user_text: str,
    model: str,
    tools_hash: str,
) -> Tuple[str, str, str]:
    """派生稳定的 (trajectory_id, cascade_id, prompt_cache_key)，确保同会话命中上游前缀缓存。"""
    if session_key:
        seed = session_key.encode("utf-8", "replace")
    else:
        seed = (
            system_prompt[:4096]
            + "\x00"
            + first_user_text[:1024]
            + "\x00"
            + model
            + "\x00"
            + tools_hash
        ).encode("utf-8", "replace")
    digest = hashlib.sha256(seed).digest()
    return _uuid_from_16bytes(digest[:16]), _uuid_from_16bytes(digest[16:32]), digest[:16].hex()


def _next_step_index(trajectory_id: str) -> int:
    if len(_STEP_INDEX_MAP) >= 65536:
        _STEP_INDEX_MAP.clear()
    val = _STEP_INDEX_MAP.get(trajectory_id, 0) + 1
    _STEP_INDEX_MAP[trajectory_id] = val
    return val


def _normalize_tool_choice(
    raw_choice: Any,
    model: str,
    orig_to_wire: Dict[str, str],
) -> Tuple[Optional[Dict[str, Any]], bool]:
    """将 OpenAI/Anthropic tool_choice 映射为 Devin ChatToolChoice，并返回 (wire_choice, no_tools)。"""
    if raw_choice is None:
        return None, False

    mode = ""
    tool_name = ""
    if isinstance(raw_choice, str):
        mode = raw_choice.strip().lower()
    elif isinstance(raw_choice, dict):
        ctype = str(raw_choice.get("type") or "").strip().lower()
        if ctype in ("none", "auto", "required", "any"):
            mode = ctype
        elif ctype == "function":
            fn = raw_choice.get("function") if isinstance(raw_choice.get("function"), dict) else {}
            tool_name = str(fn.get("name") or raw_choice.get("name") or "").strip()
            mode = "named"
        elif ctype == "tool":
            tool_name = str(raw_choice.get("name") or "").strip()
            mode = "named"

    if mode == "any":
        mode = "required"

    # devin2api 实测：swe-1-7（非 lightning）拒绝约束型 tool_choice (required/tool_name)
    low_m = model.lower()
    disallow_constrained = low_m.startswith("swe-1-7") and "lightning" not in low_m

    if mode == "none":
        return {"optionName": "none"}, True
    if mode == "required":
        if disallow_constrained:
            return None, False
        return {"optionName": "required"}, False
    if mode == "named" and tool_name:
        if disallow_constrained:
            return None, False
        wire_name = orig_to_wire.get(tool_name, tool_name)
        if wire_name in orig_to_wire.values():
            return {"toolName": wire_name}, False
    return None, False


def _model_capabilities(model: str) -> Tuple[bool, bool, bool]:
    """返回 (supports_images, supports_documents, is_model_router)。"""
    meta = _MODEL_META_CACHE.get(model)
    if meta:
        return (
            bool(meta.get("vision", True)),
            bool(meta.get("supports_documents", False)),
            bool(meta.get("is_model_router", False)),
        )
    # 尝试从 manager 的 synced_models 查找
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        mgr = ComputeAccountsManager.get_instance()
        for item in mgr.get_active_models(DEVIN_PROVIDER_ID):
            if item.get("id") == model:
                _MODEL_META_CACHE[model] = item
                return (
                    bool(item.get("vision", True)),
                    bool(item.get("supports_documents", False)),
                    bool(item.get("is_model_router", False)),
                )
    except Exception:
        pass
    return True, False, (model in _KNOWN_ROUTER_UIDS)


def build_devin_chat_request(
    *,
    token: str,
    model: str,
    messages: Sequence[Dict[str, Any]],
    tools: Optional[Sequence[Dict[str, Any]]] = None,
    session_id: str = "",
    temperature: Optional[float] = None,
    top_p: Optional[float] = None,
    top_k: Optional[int] = None,
    max_tokens: Optional[int] = None,
    seed: Optional[int] = None,
    tool_choice: Any = None,
    disable_parallel_tool_calls: bool = False,
    assignment_jwt: str = "",
    allow_images: Optional[bool] = None,
    allow_documents: Optional[bool] = None,
) -> Tuple[Dict[str, Any], Dict[str, str], str]:
    """将通用对话消息 + 工具定义组装为 Devin GetChatMessageRequest JSON。

    Returns:
        (request_dict, wire_to_orig_tool_names, cascade_id)
    """
    cap_images, cap_docs, _ = _model_capabilities(model)
    eff_allow_images = cap_images if allow_images is None else allow_images
    eff_allow_docs = cap_docs if allow_documents is None else allow_documents

    # 1. 提取 system/developer 消息与普通对话消息
    system_parts: List[str] = []
    conv_messages: List[Dict[str, Any]] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").strip().lower()
        if role in ("system", "developer"):
            text, _, _ = _extract_user_or_tool_blocks(
                msg.get("content"), attach_images=False, allow_images=False, allow_documents=False
            )
            if text.strip():
                system_parts.append(text.strip())
        else:
            conv_messages.append(msg)

    raw_system = "\n\n".join(system_parts)
    sanitized_system = sanitize_upstream_text(raw_system, include_prompt_only=True)

    # 2. 先解析 tool_choice=none，再构造工具声明与系统提示词注入段
    probe_orig_to_wire: Dict[str, str] = {}
    wire_tools, merged_system, orig_to_wire, wire_to_orig, tools_hash = _prepare_tools_and_preamble(
        tools, sanitized_system
    )
    probe_orig_to_wire.update(orig_to_wire)
    wire_tool_choice, no_tools = _normalize_tool_choice(tool_choice, model, probe_orig_to_wire)
    if no_tools:
        wire_tools = []
        merged_system = sanitized_system
        wire_to_orig = {}
        tools_hash = ""
    else:
        merged_system = sanitize_upstream_text(merged_system, include_prompt_only=True)

    # 3. 定位最后一条 assistant 消息，仅其之后的当前轮次允许携带图片
    last_assistant_idx = -1
    for idx, msg in enumerate(conv_messages):
        if str(msg.get("role") or "").lower() == "assistant":
            last_assistant_idx = idx

    chat_prompts: List[Dict[str, Any]] = []
    first_user_text = ""

    for idx, msg in enumerate(conv_messages):
        role = str(msg.get("role") or "user").strip().lower()
        is_current_turn = idx > last_assistant_idx
        content = msg.get("content")

        if role == "user":
            # 兼容 Anthropic 风格 user 消息内嵌 tool_result 块
            if isinstance(content, list) and any(
                isinstance(b, dict) and b.get("type") == "tool_result" for b in content
            ):
                non_tr_blocks = []
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        tr_text, tr_imgs, tr_docs = _extract_user_or_tool_blocks(
                            b.get("content"),
                            attach_images=is_current_turn,
                            allow_images=eff_allow_images,
                            allow_documents=eff_allow_docs,
                        )
                        tr_prompt: Dict[str, Any] = {
                            "messageId": str(uuid.uuid4()),
                            "source": "CHAT_MESSAGE_SOURCE_TOOL",
                            "prompt": tr_text or "[tool result]",
                            "toolCallId": str(b.get("tool_use_id") or ""),
                            "toolResultIsError": bool(b.get("is_error", False)),
                        }
                        if tr_imgs:
                            tr_prompt["images"] = tr_imgs
                        if tr_docs:
                            tr_prompt["documents"] = tr_docs
                        chat_prompts.append(tr_prompt)
                    else:
                        non_tr_blocks.append(b)
                if non_tr_blocks:
                    u_text, u_imgs, u_docs = _extract_user_or_tool_blocks(
                        non_tr_blocks,
                        attach_images=is_current_turn,
                        allow_images=eff_allow_images,
                        allow_documents=eff_allow_docs,
                    )
                    if u_text or u_imgs or u_docs:
                        if not first_user_text and u_text:
                            first_user_text = u_text
                        u_entry: Dict[str, Any] = {
                            "messageId": str(uuid.uuid4()),
                            "source": "CHAT_MESSAGE_SOURCE_USER",
                            "prompt": u_text,
                        }
                        if u_imgs:
                            u_entry["images"] = u_imgs
                        if u_docs:
                            u_entry["documents"] = u_docs
                        chat_prompts.append(u_entry)
                continue

            u_text, u_imgs, u_docs = _extract_user_or_tool_blocks(
                content,
                attach_images=is_current_turn,
                allow_images=eff_allow_images,
                allow_documents=eff_allow_docs,
            )
            if not first_user_text and u_text:
                first_user_text = u_text
            u_entry = {
                "messageId": str(uuid.uuid4()),
                "source": "CHAT_MESSAGE_SOURCE_USER",
                "prompt": u_text,
            }
            if u_imgs:
                u_entry["images"] = u_imgs
            if u_docs:
                u_entry["documents"] = u_docs
            chat_prompts.append(u_entry)

        elif role == "assistant":
            text_parts: List[str] = []
            calls: List[Dict[str, Any]] = []

            if isinstance(content, str) and content:
                text_parts.append(sanitize_upstream_text(content, include_prompt_only=False))
            elif isinstance(content, list):
                for b in content:
                    if isinstance(b, str) and b:
                        text_parts.append(sanitize_upstream_text(b, include_prompt_only=False))
                    elif isinstance(b, dict):
                        btype = str(b.get("type") or "").lower()
                        if btype == "text" and b.get("text"):
                            text_parts.append(sanitize_upstream_text(str(b["text"]), include_prompt_only=False))
                        elif btype == "tool_use":
                            orig_n = str(b.get("name") or "").strip()
                            if not orig_n:
                                continue
                            raw_in = b.get("input")
                            args_s = (
                                raw_in
                                if isinstance(raw_in, str)
                                else json.dumps(raw_in if raw_in is not None else {}, ensure_ascii=False)
                            )
                            calls.append(
                                {
                                    "id": str(b.get("id") or f"call_{len(calls)}"),
                                    "name": orig_to_wire.get(orig_n, orig_n),
                                    "argumentsJson": sanitize_tool_arguments_json(args_s),
                                }
                            )

            raw_tcs = msg.get("tool_calls")
            if isinstance(raw_tcs, list):
                for tc in raw_tcs:
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    orig_n = str(fn.get("name") or tc.get("name") or "").strip()
                    if not orig_n:
                        continue
                    raw_args = fn.get("arguments")
                    if raw_args is None:
                        raw_args = tc.get("arguments", "{}")
                    args_s = (
                        raw_args
                        if isinstance(raw_args, str)
                        else json.dumps(raw_args, ensure_ascii=False)
                    )
                    if not args_s.strip():
                        args_s = "{}"
                    calls.append(
                        {
                            "id": str(tc.get("id") or f"call_{len(calls)}"),
                            "name": orig_to_wire.get(orig_n, orig_n),
                            "argumentsJson": sanitize_tool_arguments_json(args_s),
                        }
                    )

            joined_text = "\n".join(p for p in text_parts if p)
            if not joined_text and not calls:
                continue

            a_entry: Dict[str, Any] = {
                "messageId": str(uuid.uuid4()),
                "source": "CHAT_MESSAGE_SOURCE_SYSTEM",
            }
            if joined_text:
                a_entry["prompt"] = joined_text
            if calls:
                a_entry["toolCalls"] = calls
            chat_prompts.append(a_entry)

        elif role == "tool":
            tr_text, tr_imgs, tr_docs = _extract_user_or_tool_blocks(
                content,
                attach_images=is_current_turn,
                allow_images=eff_allow_images,
                allow_documents=eff_allow_docs,
            )
            tr_entry: Dict[str, Any] = {
                "messageId": str(uuid.uuid4()),
                "source": "CHAT_MESSAGE_SOURCE_TOOL",
                "prompt": tr_text or "[tool result]",
                "toolCallId": str(msg.get("tool_call_id") or ""),
                "toolResultIsError": bool(msg.get("is_error", False)),
            }
            if tr_imgs:
                tr_entry["images"] = tr_imgs
            if tr_docs:
                tr_entry["documents"] = tr_docs
            chat_prompts.append(tr_entry)

    # 4. call↔result 紧邻配对 + 孤儿降级
    chat_prompts = _pair_and_sanitize_prompts(chat_prompts)
    if not chat_prompts:
        chat_prompts.append(
            {
                "messageId": str(uuid.uuid4()),
                "source": "CHAT_MESSAGE_SOURCE_USER",
                "prompt": "Continue.",
            }
        )

    # 5. 末尾消息打 EPHEMERAL 缓存断点
    chat_prompts[-1]["promptCacheOptions"] = {"type": "CACHE_CONTROL_TYPE_EPHEMERAL"}

    # 6. 稳定轨迹 ID 与参数配置
    trajectory_id, cascade_id, prompt_cache_key = _derive_session_ids(
        session_id, sanitized_system, first_user_text, model, tools_hash
    )
    eff_max_tokens = int(max_tokens) if (max_tokens and int(max_tokens) > 0) else 128000
    completion_cfg: Dict[str, Any] = {
        "numCompletions": "1",
        "maxTokens": str(eff_max_tokens),
        "maxNewlines": "400",
        "temperature": float(temperature) if temperature is not None else 1.0,
        "topK": str(int(top_k)) if top_k is not None else "40",
        "topP": float(top_p) if top_p is not None else 0.95,
    }
    if seed is not None:
        completion_cfg["seed"] = str(int(seed))

    req_body: Dict[str, Any] = {
        "metadata": _build_chisel_metadata(token, include_fingerprint=True),
        "prompt": merged_system,
        "systemPromptCacheOptions": {"type": "CACHE_CONTROL_TYPE_EPHEMERAL"},
        "chatMessagePrompts": chat_prompts,
        "chatModelUid": model,
        "requestType": "CHAT_MESSAGE_REQUEST_TYPE_CASCADE",
        "configuration": completion_cfg,
        "trajectoryReference": {
            "trajectoryId": trajectory_id,
            "stepIndex": _next_step_index(trajectory_id),
            "trajectoryType": "CORTEX_TRAJECTORY_TYPE_CASCADE",
            "stepType": "CORTEX_STEP_TYPE_USER_INPUT",
        },
        "cascadeId": cascade_id,
        "plannerMode": "CONVERSATIONAL_PLANNER_MODE_DEFAULT",
        "executionId": str(uuid.uuid4()),
        "promptCacheKey": prompt_cache_key,
    }
    if wire_tools:
        req_body["tools"] = wire_tools
    if wire_tool_choice:
        req_body["toolChoice"] = wire_tool_choice
    if disable_parallel_tool_calls:
        req_body["disableParallelToolCalls"] = True
    if assignment_jwt:
        req_body["modelAssignmentJwt"] = assignment_jwt

    return req_body, wire_to_orig, cascade_id


# ============================================================================
# Connect-JSON 帧封装 / 解码与流式响应解析
# ============================================================================

def _build_chisel_metadata(token: str, *, include_fingerprint: bool = False) -> Dict[str, Any]:
    meta: Dict[str, Any] = {
        "apiKey": token,
        "extensionName": _CHISEL_CLIENT_NAME,
        "extensionVersion": _CHISEL_CLIENT_VERSION,
        "ideName": _CHISEL_CLIENT_NAME,
        "ideVersion": _CHISEL_CLIENT_VERSION,
        "locale": "en",
        "os": _CHISEL_CLIENT_OS,
    }
    if include_fingerprint:
        meta["f"] = secrets.token_hex(366)
    return meta


def _build_seat_metadata(token_or_key: str) -> Dict[str, Any]:
    return {
        "api_key": token_or_key,
        "extension_name": _SEAT_CLIENT_NAME,
        "extension_version": _SEAT_CLIENT_VERSION,
        "ide_name": _SEAT_CLIENT_NAME,
        "ide_version": _SEAT_CLIENT_VERSION,
        "locale": "en",
        "os": _SEAT_CLIENT_OS,
    }


def _basic_auth_headers(token: str, *, content_type: str = "application/json", streaming_gzip: bool = False) -> Dict[str, str]:
    headers = {
        "Content-Type": content_type,
        "Connect-Protocol-Version": "1",
        "Authorization": f"Basic {token}-{token}",
        # 真实 Devin CLI 不发送 User-Agent；显式置空覆盖 httpx 默认 UA
        "User-Agent": "",
    }
    if streaming_gzip:
        headers["Connect-Content-Encoding"] = "gzip"
        headers["Connect-Accept-Encoding"] = "gzip"
    return headers


def encode_connect_json_frame(payload_obj: Dict[str, Any], *, compress: bool = True) -> bytes:
    """将 JSON 对象打包为 Connect 流式 5 字节信封帧（[flags:1B][len:4B BE][payload]）。"""
    raw = json.dumps(payload_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if compress:
        body = gzip.compress(raw, compresslevel=1)
        flags = 0x01
    else:
        body = raw
        flags = 0x00
    return struct.pack(">BI", flags, len(body)) + body


def _parse_reset_seconds(message: str) -> Optional[int]:
    m = _RESET_IN_RE.search(message or "")
    if not m:
        return None
    val = int(m.group(1))
    unit = m.group(2).lower()
    if unit.startswith("m"):
        return max(10, val * 60)
    return max(5, val)


def _classify_connect_error(
    code: str,
    message: str,
    *,
    http_status: Optional[int] = None,
) -> Dict[str, Any]:
    """将 Connect 错误码（unauthenticated / resource_exhausted / failed_precondition 等）
    归一为柳如烟 compute_accounts 故障转移与错误提示契约。
    """
    norm_code = (code or "").strip().lower()
    msg = (message or "").strip()
    low_msg = msg.lower()

    if norm_code == "unauthenticated" or http_status == 401:
        return {
            "type": "error",
            "status_code": 401,
            "error_code": "UNAUTHENTICATED",
            "error": f"【Devin 算力账号】凭据已失效或未认证 (unauthenticated): {msg or '请重新导入或使用 cog_ Key 自动续期'}",
        }

    if norm_code == "resource_exhausted" or http_status == 429:
        reset_s = _parse_reset_seconds(msg) or 60
        return {
            "type": "error",
            "status_code": 429,
            "error_code": "RATE_LIMITED",
            "cooldown_seconds": reset_s,
            "error": f"【Devin 算力账号】触发上游速率限制 (429，约 {reset_s} 秒后恢复): {msg}",
        }

    if norm_code == "failed_precondition" and ("quota" in low_msg or "exhausted" in low_msg or "limit" in low_msg):
        return {
            "type": "error",
            "status_code": 429,
            "error_code": "QUOTA_EXHAUSTED",
            "cooldown_seconds": 600,
            "no_retry": True,
            "error": f"【Devin 算力账号】日/周付费额度已用尽（免费档模型仍可继续使用）: {msg}",
        }

    if norm_code == "permission_denied" or http_status == 403:
        if "content policy" in low_msg or "blocked by" in low_msg:
            return {
                "type": "error",
                "status_code": 400,
                "error_code": "CONTENT_POLICY",
                "no_retry": True,
                "error": f"【Devin 算力账号】提示词命中上游策略拦截 (content policy): {msg}",
            }
        return {
            "type": "error",
            "status_code": 403,
            "error_code": "PERMISSION_DENIED",
            "error": f"【Devin 算力账号】当前账号无权调用该模型或权限受限 (permission_denied): {msg}",
        }

    if norm_code == "invalid_argument" or http_status == 400:
        return {
            "type": "error",
            "status_code": 400,
            "error_code": "INVALID_ARGUMENT",
            "no_retry": True,
            "error": f"【Devin 算力账号】上游拒绝请求参数 (invalid_argument): {msg}",
        }

    return {
        "type": "error",
        "status_code": http_status or 502,
        "error_code": (norm_code or "UPSTREAM_ERROR").upper(),
        "error": f"【Devin 算力账号】上游调用异常 ({norm_code or http_status or 502}): {msg or 'empty error'}",
    }


def _repair_leaked_xml_arguments(raw: str) -> Optional[str]:
    matches = _LEAKED_XML_PARAM_RE.findall(raw or "")
    if not matches:
        return None
    obj = {name: val.strip() for name, val in matches}
    return json.dumps(obj, ensure_ascii=False)


def _is_json_object_str(raw: str) -> bool:
    try:
        parsed = json.loads(raw)
        return isinstance(parsed, dict)
    except Exception:
        return False


class _DevinStreamAccumulator:
    """将 Devin GetChatMessageResponse JSON 帧解码为柳如烟统一的 stream_chat 事件。"""

    def __init__(
        self,
        *,
        wire_to_orig: Dict[str, str],
        stop_sequences: Optional[Sequence[str]] = None,
    ) -> None:
        self.wire_to_orig = wire_to_orig
        self.stop_sequences = [s for s in (stop_sequences or []) if isinstance(s, str) and s]
        self.max_stop_len = max((len(s) for s in self.stop_sequences), default=0)
        self.text_buf = ""
        self.text_emitted = 0
        self.stopped_by_pattern = False

        self.tools: List[Dict[str, Any]] = []
        self.has_stop_reason = False
        self.stop_reason_str = ""
        self.saw_final_answer = False
        self.provider_refusal = False
        self.had_any_content = False

        self.usage_input = 0
        self.usage_output = 0
        self.usage_cache_read = 0
        self.usage_cache_write = 0
        self.has_usage = False

    def _find_or_create_tool(self, delta: Dict[str, Any]) -> Dict[str, Any]:
        tc_id = str(delta.get("id") or "")
        tc_name = str(delta.get("name") or "")
        if tc_id:
            for slot in self.tools:
                if slot["id"] == tc_id:
                    return slot
            if self.tools and self.tools[-1]["placeholder_id"]:
                self.tools[-1]["id"] = tc_id
                self.tools[-1]["placeholder_id"] = False
                return self.tools[-1]
        elif self.tools:
            last = self.tools[-1]
            if not tc_name or not last["name"] or tc_name == last["name"]:
                return last

        placeholder = not bool(tc_id)
        slot = {
            "id": tc_id or f"call_{len(self.tools)}",
            "name": tc_name,
            "arguments": [],
            "placeholder_id": placeholder,
            "is_custom": bool(delta.get("isCustomToolCall")),
        }
        self.tools.append(slot)
        return slot

    def _update_usage(self, frame: Dict[str, Any]) -> None:
        usage = frame.get("usage")
        if not isinstance(usage, dict):
            return
        if usage.get("providerRefusal"):
            self.provider_refusal = True

        def _int_val(key: str) -> int:
            v = usage.get(key)
            if v is None:
                return 0
            try:
                return max(0, int(v))
            except (TypeError, ValueError):
                return 0

        inp = _int_val("inputTokens")
        out = _int_val("outputTokens")
        cr = _int_val("cacheReadTokens")
        cw = _int_val("cacheWriteTokens")
        if inp or out or cr or cw:
            self.has_usage = True
        if inp > 0 or self.usage_input == 0:
            self.usage_input = inp
        if out > 0 or self.usage_output == 0:
            self.usage_output = out
        if cr > 0 or self.usage_cache_read == 0:
            self.usage_cache_read = cr
        if cw > 0 or self.usage_cache_write == 0:
            self.usage_cache_write = cw

    def feed_frame(self, frame: Dict[str, Any]) -> List[Dict[str, Any]]:
        events: List[Dict[str, Any]] = []
        self._update_usage(frame)

        if self.stopped_by_pattern:
            return events

        delta_thinking = frame.get("deltaThinking")
        if isinstance(delta_thinking, str) and delta_thinking:
            self.had_any_content = True
            events.append({"type": "thinking", "content": delta_thinking})

        delta_text = frame.get("deltaText")
        if isinstance(delta_text, str) and delta_text:
            self.had_any_content = True
            if not self.stop_sequences:
                events.append({"type": "delta", "content": delta_text})
            else:
                self.text_buf += delta_text
                earliest = -1
                for pat in self.stop_sequences:
                    pos = self.text_buf.find(pat, self.text_emitted)
                    if pos >= 0 and (earliest < 0 or pos < earliest):
                        earliest = pos
                if earliest >= 0:
                    if earliest > self.text_emitted:
                        events.append({"type": "delta", "content": self.text_buf[self.text_emitted:earliest]})
                    self.text_buf = self.text_buf[:earliest]
                    self.text_emitted = len(self.text_buf)
                    self.stopped_by_pattern = True
                else:
                    safe = len(self.text_buf) - self.max_stop_len + 1
                    if safe > self.text_emitted:
                        events.append({"type": "delta", "content": self.text_buf[self.text_emitted:safe]})
                        self.text_emitted = safe

        raw_tcs = frame.get("deltaToolCalls")
        if isinstance(raw_tcs, list):
            for tc_delta in raw_tcs:
                if not isinstance(tc_delta, dict):
                    continue
                slot = self._find_or_create_tool(tc_delta)
                if tc_delta.get("name"):
                    slot["name"] = str(tc_delta["name"])
                if tc_delta.get("isCustomToolCall"):
                    slot["is_custom"] = True
                invalid_str = tc_delta.get("invalidJsonStr")
                if isinstance(invalid_str, str) and invalid_str:
                    slot["is_custom"] = True
                    slot["arguments"].append(invalid_str)
                    self.had_any_content = True
                elif "argumentsJson" in tc_delta and tc_delta["argumentsJson"] is not None:
                    slot["arguments"].append(str(tc_delta["argumentsJson"]))
                    self.had_any_content = True

        if frame.get("phase") == "final_answer":
            self.saw_final_answer = True

        stop_reason = frame.get("stopReason")
        if stop_reason not in (None, "", 0, "STOP_REASON_UNSPECIFIED"):
            self.has_stop_reason = True
            self.stop_reason_str = str(stop_reason)

        return events

    def _all_tools_complete(self) -> bool:
        if not self.tools:
            return False
        for slot in self.tools:
            raw_args = "".join(slot["arguments"]).strip()
            if slot["is_custom"]:
                if not raw_args:
                    return False
                continue
            if raw_args and not _is_json_object_str(raw_args):
                return False
        return True

    def finalize(self) -> List[Dict[str, Any]]:
        events: List[Dict[str, Any]] = []

        if self.stop_sequences and not self.stopped_by_pattern and self.text_emitted < len(self.text_buf):
            events.append({"type": "delta", "content": self.text_buf[self.text_emitted:]})
            self.text_emitted = len(self.text_buf)

        for idx, slot in enumerate(self.tools):
            wire_name = slot["name"]
            if not wire_name:
                continue
            orig_name = self.wire_to_orig.get(wire_name, wire_name)
            raw_args = "".join(slot["arguments"]).strip()
            if not raw_args:
                final_args = "{}"
            elif slot["is_custom"] or _is_json_object_str(raw_args):
                final_args = raw_args
            else:
                repaired = _repair_leaked_xml_arguments(raw_args)
                final_args = repaired if repaired is not None else "{}"
            events.append(
                {
                    "type": "tool_call",
                    "id": slot["id"] or f"call_{idx}_{secrets.token_hex(4)}",
                    "name": orig_name,
                    "arguments": final_args,
                }
            )

        if self.has_usage:
            prompt_tokens = self.usage_input + self.usage_cache_read + self.usage_cache_write
            total_tokens = prompt_tokens + self.usage_output
            usage_payload: Dict[str, Any] = {
                "prompt_tokens": prompt_tokens,
                "completion_tokens": self.usage_output,
                "total_tokens": total_tokens,
            }
            if self.usage_cache_read > 0:
                usage_payload["prompt_tokens_details"] = {"cached_tokens": self.usage_cache_read}
            if self.usage_cache_write > 0:
                usage_payload["cache_creation_input_tokens"] = self.usage_cache_write
            events.append({"type": "usage", "usage": usage_payload})

        if self.stop_reason_str in ("STOP_REASON_ERROR", "STOP_REASON_NONFINITE_LOGIT_OR_PROB", "13", "7"):
            msg = (
                "【Devin 算力账号】上游模型拒绝响应 (provider_refusal)"
                if self.provider_refusal
                else "【Devin 算力账号】上游流式生成异常中止 (STOP_REASON_ERROR)"
            )
            events.append({"type": "error", "error": msg})
            return events

        if not self.stopped_by_pattern and not self.has_stop_reason:
            if not self.saw_final_answer and not self._all_tools_complete():
                if not self.had_any_content and not self.tools:
                    events.append({"type": "error", "error": "【Devin 算力账号】上游返回空响应（流结束且无内容）"})
                else:
                    events.append({"type": "error", "error": "【Devin 算力账号】上游流式输出中途截断（未收到终止信号）"})

        return events


# ============================================================================
# 本机凭据发现与持久 Key 铸币（cog_* -> devin-session-token$*）
# ============================================================================

def _devin_credentials_toml_paths() -> List[Path]:
    dirs: List[Path] = []
    if sys.platform == "win32":
        for env_key in ("APPDATA", "LOCALAPPDATA"):
            val = os.environ.get(env_key, "").strip()
            if val:
                dirs.append(Path(val))
    else:
        xdg = os.environ.get("XDG_DATA_HOME", "").strip()
        dirs.append(Path(xdg) if xdg else (Path.home() / ".local" / "share"))
    out: List[Path] = []
    seen: set[str] = set()
    for d in dirs:
        p = d / "devin" / "credentials.toml"
        norm = os.path.normcase(str(p))
        if norm not in seen:
            seen.add(norm)
            out.append(p)
    return out


def _read_token_from_credentials_toml(path: Path) -> str:
    if not path.is_file():
        return ""
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        return ""
    m = _TOML_WINDSURF_KEY_RE.search(text)
    if not m:
        return ""
    return (m.group(1) or m.group(2) or "").strip()


def _extract_desktop_token() -> str:
    try:
        from backend.search_config import extract_local_devin_token

        return (extract_local_devin_token() or "").strip()
    except Exception:
        return ""


def _extract_fast_context_or_env_token() -> str:
    try:
        from backend.fast_context_config import load_fast_context_config

        tok = (load_fast_context_config().devin_token or "").strip()
        if tok:
            return tok
    except Exception:
        pass
    try:
        from backend.search_config import load_search_config

        tok = (load_search_config().devin_api_key or "").strip()
        if tok:
            return tok
    except Exception:
        pass
    return (os.environ.get("DEVIN_API_KEY") or "").strip()


def detect_local_devin_sources() -> Dict[str, Any]:
    """探测本机可用的 Devin 凭据来源（仅返回存在性元数据，绝不返回明文凭据）。"""
    cli_path: Optional[str] = None
    for p in _devin_credentials_toml_paths():
        if _read_token_from_credentials_toml(p):
            cli_path = str(p)
            break

    desktop_token = _extract_desktop_token()
    fc_token = _extract_fast_context_or_env_token()

    desktop_meta: Dict[str, Any] = {}
    try:
        from backend.search_config import detect_local_devin

        desktop_meta = detect_local_devin() or {}
    except Exception:
        desktop_meta = {}

    return {
        "cli_credentials_exists": bool(cli_path),
        "cli_credentials_path": cli_path,
        "desktop_installed": bool(desktop_meta.get("installed")),
        "desktop_version": desktop_meta.get("extensionVersion") or desktop_meta.get("ideVersion") or "",
        "desktop_session_exists": bool(desktop_token),
        "fast_context_token_exists": bool(fc_token),
        "any_local_available": bool(cli_path or desktop_token or fc_token),
    }


async def mint_devin_session_token(api_key: str, *, client: Optional[httpx.AsyncClient] = None) -> str:
    """使用 Devin 持久平台 API Key（cog_*）现场铸造一枚新的 session token。"""
    cleaned = api_key.strip()
    if not cleaned:
        raise ValueError("Devin API Key 不能为空")

    url = f"{_devin_base_url()}{DEVIN_SEAT_PREFIX}/GetSelfDevinSessionToken"
    headers = {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "X-Api-Key": cleaned,
        "User-Agent": "",
    }
    body = {"metadata": _build_seat_metadata(cleaned)}

    close_client = client is None
    http_client = client or httpx.AsyncClient(timeout=30.0)
    try:
        resp = await http_client.post(url, json=body, headers=headers)
    finally:
        if close_client:
            await http_client.aclose()

    if resp.status_code != 200:
        detail = (resp.text or "").replace(cleaned, "[redacted]")[:300]
        raise ValueError(f"GetSelfDevinSessionToken HTTP {resp.status_code}: {detail}")

    data = resp.json() if resp.content else {}
    token = str(data.get("sessionToken") or data.get("session_token") or "").strip()
    if not token:
        raise ValueError("GetSelfDevinSessionToken 未返回有效的 sessionToken")
    return token


# ============================================================================
# 浏览器 OAuth PKCE / 授权码 / Auth1 续签 / 邮箱密码登录
# ============================================================================

def build_devin_show_auth_code_url() -> str:
    """构造 Devin / Cursor 官方浏览器授权码页面链接（无需本机安装客户端）。"""
    params = urlencode(
        {
            "prompt": "select_account",
            "state": str(uuid.uuid4()),
            "intent": "windsurf",
            "workflow": "",
            "from": "redirect",
        }
    )
    return f"{DEVIN_SHOW_CODE_URL}?{params}"


def build_devin_pkce_auth_params(redirect_uri: str) -> Dict[str, Any]:
    """构造 Devin CLI 官方浏览器 OAuth PKCE 授权链接（自动回调本机 loopback）。"""
    code_verifier = secrets.token_urlsafe(48)
    digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
    code_challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    state = secrets.token_urlsafe(24)
    params = urlencode(
        {
            "redirect_uri": redirect_uri,
            "state": state,
            "prompt": "select_account",
            "code_challenge": code_challenge,
            "code_challenge_method": "S256",
            "cli_pkce_marker": "1",
        }
    )
    return {
        "auth_url": f"{DEVIN_CLI_AUTH_URL}?{params}",
        "show_code_url": build_devin_show_auth_code_url(),
        "state": state,
        "code_verifier": code_verifier,
        "code_challenge": code_challenge,
        "redirect_uri": redirect_uri,
    }


def _extract_code_and_state_from_input(raw_input: str) -> Tuple[str, str]:
    """从原始授权码或完整回调 URL 中提取 (code, state)。"""
    cleaned = (raw_input or "").strip()
    if not cleaned:
        return "", ""
    if "://" in cleaned or cleaned.startswith("/callback?") or cleaned.startswith("?"):
        parsed = urlsplit(cleaned)
        qs = parse_qs(parsed.query, keep_blank_values=False)
        code = (qs.get("code") or [""])[0].strip()
        state = (qs.get("state") or [""])[0].strip()
        if code:
            return code, state
    return cleaned, ""


async def exchange_devin_cli_pkce_code(
    *,
    code: str,
    code_verifier: str,
    redirect_uri: str,
    client: Optional[httpx.AsyncClient] = None,
) -> Dict[str, str]:
    """调用 ExchangeDevinCLIPKCECode 用浏览器回调的 PKCE code 换取 session token。"""
    c = (code or "").strip()
    v = (code_verifier or "").strip()
    if not c or not v:
        raise ValueError("缺少有效的 PKCE 授权码或校验器")

    url = f"{_devin_base_url()}{DEVIN_SEAT_PREFIX}/ExchangeDevinCLIPKCECode"
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Connect-Protocol-Version": "1",
        "User-Agent": "",
    }
    body = {
        "code": c,
        "code_verifier": v,
        "redirect_uri": redirect_uri,
    }

    close_client = client is None
    http_client = client or httpx.AsyncClient(timeout=30.0)
    try:
        resp = await http_client.post(url, json=body, headers=headers)
    finally:
        if close_client:
            await http_client.aclose()

    if resp.status_code != 200:
        detail = (resp.text or "").replace(c, "[redacted]").replace(v, "[redacted]")[:300]
        if resp.status_code in (400, 401, 403):
            raise ValueError(f"浏览器授权码已失效或校验失败，请重新发起浏览器登录 ({resp.status_code}): {detail}")
        raise ValueError(f"ExchangeDevinCLIPKCECode HTTP {resp.status_code}: {detail}")

    data = resp.json() if resp.content else {}
    session_token = str(data.get("sessionToken") or data.get("session_token") or "").strip()
    if not session_token:
        raise ValueError("ExchangeDevinCLIPKCECode 未返回有效的 sessionToken")
    return {
        "session_token": session_token,
        "devin_webapp_host": str(data.get("devinWebappHost") or data.get("devin_webapp_host") or "").strip(),
        "devin_api_url": str(data.get("devinApiUrl") or data.get("devin_api_url") or "").strip(),
    }


async def exchange_devin_auth_code(
    raw_code: str,
    *,
    client: Optional[httpx.AsyncClient] = None,
) -> Dict[str, str]:
    """调用 ExchangeDevinCode 用 show-auth-code 页面复制的授权码换取 session_token (+ 可选 auth1_token)。"""
    code, _ = _extract_code_and_state_from_input(raw_code)
    if not code:
        raise ValueError("授权码不能为空")

    url = f"{_devin_base_url()}{DEVIN_SEAT_PREFIX}/ExchangeDevinCode"
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Connect-Protocol-Version": "1",
        "User-Agent": "",
    }
    close_client = client is None
    http_client = client or httpx.AsyncClient(timeout=30.0)
    try:
        resp = await http_client.post(url, json={"code": code}, headers=headers)
    finally:
        if close_client:
            await http_client.aclose()

    if resp.status_code != 200:
        detail = (resp.text or "").replace(code, "[redacted]")[:300]
        if resp.status_code in (400, 401, 403):
            raise ValueError("授权码无效、已过期或已被使用，请重新打开浏览器授权页获取新授权码")
        raise ValueError(f"ExchangeDevinCode HTTP {resp.status_code}: {detail}")

    data = resp.json() if resp.content else {}
    session_token = str(data.get("sessionToken") or data.get("session_token") or "").strip()
    if not session_token:
        raise ValueError("ExchangeDevinCode 未返回有效的 sessionToken")
    auth1_token = str(data.get("auth1Token") or data.get("auth1_token") or "").strip()
    if auth1_token and not auth1_token.startswith("auth1_"):
        auth1_token = ""
    return {
        "session_token": session_token,
        "auth1_token": auth1_token,
        "account_id": str(data.get("accountId") or data.get("account_id") or "").strip(),
        "primary_org_id": str(data.get("primaryOrgId") or data.get("primary_org_id") or "").strip(),
    }


async def exchange_auth1_to_session_token(
    auth1_token: str,
    *,
    account_id: str = "",
    client: Optional[httpx.AsyncClient] = None,
    retry_delay: float = 1.5,
) -> Dict[str, str]:
    """用 Devin 长期凭据 auth1_* 调用 WindsurfPostAuth 换取新的 devin-session-token$*。"""
    cleaned = (auth1_token or "").strip()
    if not cleaned.startswith("auth1_"):
        raise ValueError("auth1 凭据格式错误，应以 auth1_ 开头")

    endpoints = (
        f"{WINDSURF_WEB_BACKEND_BASE}{DEVIN_SEAT_PREFIX} / CursorPostAuth",
        f"{WINDSURF_BACKEND_PROXY_BASE}{DEVIN_SEAT_PREFIX} / CursorPostAuth",
    )
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Connect-Protocol-Version": "1",
        "X-Devin-Auth1-Token": cleaned,
        "Origin": "https://windsurf.com",
        "Referer": "https://windsurf.com/account/login",
        "User-Agent": _BROWSER_UA,
    }
    if account_id.strip():
        headers["X-Devin-Account-Id"] = account_id.strip()

    close_client = client is None
    http_client = client or httpx.AsyncClient(timeout=30.0)
    last_err = ""
    try:
        for attempt in range(2):
            for url in endpoints:
                try:
                    resp = await http_client.post(url, json={}, headers=headers)
                except httpx.HTTPError as net_exc:
                    last_err = f"网络异常: {net_exc}"
                    continue
                if resp.status_code == 200:
                    data = resp.json() if resp.content else {}
                    session_token = str(data.get("sessionToken") or data.get("session_token") or "").strip()
                    if session_token:
                        refreshed_auth1 = str(data.get("auth1Token") or data.get("auth1_token") or "").strip()
                        return {
                            "session_token": session_token,
                            "auth1_token": refreshed_auth1 if refreshed_auth1.startswith("auth1_") else cleaned,
                            "account_id": str(data.get("accountId") or data.get("account_id") or "").strip(),
                            "primary_org_id": str(data.get("primaryOrgId") or data.get("primary_org_id") or "").strip(),
                        }
                    last_err = "WindsurfPostAuth 未返回有效 sessionToken"
                else:
                    snippet = (resp.text or "").replace(cleaned, "[redacted]")[:220]
                    last_err = f"HTTP {resp.status_code}: {snippet}"
            if attempt == 0 and retry_delay > 0:
                await asyncio.sleep(retry_delay)
    finally:
        if close_client:
            await http_client.aclose()

    raise ValueError(f"auth1 换取会话令牌失败（{last_err or '请重新登录'}）")


async def login_devin_with_password(
    *,
    email: str,
    password: str,
    client: Optional[httpx.AsyncClient] = None,
) -> Dict[str, str]:
    """使用 Devin / Cursor 邮箱与密码登录，换取长期 auth1_ 与可用 devin-session-token$*。"""
    cleaned_email = (email or "").strip()
    if not cleaned_email or not password:
        raise ValueError("邮箱和密码不能为空")

    base_headers = {
        "Content-Type": "application/json",
        "Accept": "*/*",
        "Origin": "https://windsurf.com",
        "Referer": "https://windsurf.com/account/login",
        "User-Agent": _BROWSER_UA,
    }

    close_client = client is None
    http_client = client or httpx.AsyncClient(timeout=30.0)
    try:
        # 1. 优先探测该邮箱是否要求 SSO/OAuth（失败不阻断）
        try:
            conn_resp = await http_client.post(
                f"{WINDSURF_DEVIN_AUTH_BASE}/connections",
                json={"product": "windsurf", "email": cleaned_email},
                headers=base_headers,
            )
            if conn_resp.status_code == 200 and conn_resp.content:
                conn_data = conn_resp.json()
                conns = conn_data.get("connections") if isinstance(conn_data, dict) else None
                if isinstance(conns, list) and conns:
                    has_email_pw = any(
                        isinstance(c, dict)
                        and str(c.get("type") or "").lower() in ("email", "password")
                        and c.get("enabled", True) is not False
                        for c in conns
                    )
                    if not has_email_pw:
                        raise ValueError("该邮箱已配置为第三方 OAuth / 企业 SSO 登录，请点击上方「浏览器一键登录」")
        except ValueError:
            raise
        except Exception:
            pass

        # 2. 执行邮箱密码登录 -> auth1_*
        login_resp = await http_client.post(
            f"{WINDSURF_DEVIN_AUTH_BASE}/password/login",
            json={"email": cleaned_email, "password": password, "product": "Windsurf"},
            headers=base_headers,
        )
        if login_resp.status_code != 200:
            code_num = login_resp.status_code
            if code_num in (401, 403):
                raise ValueError("邮箱或密码错误（若该账号使用 Google / GitHub / SSO 注册，请使用「浏览器一键登录」）")
            if code_num == 404:
                raise ValueError("邮箱未注册或不属于 Devin Auth 体系")
            if code_num == 429:
                raise ValueError("登录尝试过于频繁，请稍后再试")
            snippet = (login_resp.text or "").replace(password, "[redacted]")[:220]
            raise ValueError(f"Devin 邮箱密码登录失败 (HTTP {code_num}): {snippet}")

        login_data = login_resp.json() if login_resp.content else {}
        auth1_token = str(login_data.get("token") or "").strip()
        if not auth1_token.startswith("auth1_"):
            raise ValueError("Devin 登录响应未包含有效的 auth1_ 凭据")

        # 3. auth1_* -> devin-session-token$*
        user_id = str(login_data.get("user_id") or "").strip()
        exchanged = await exchange_auth1_to_session_token(auth1_token, account_id=user_id, client=http_client)
        return {
            **exchanged,
            "email": str(login_data.get("email") or cleaned_email).strip(),
            "user_id": user_id,
        }
    finally:
        if close_client:
            await http_client.aclose()


# ============================================================================
# 模型目录解析与配额格式化
# ============================================================================

def _normalize_cost_tier(raw: Any) -> str:
    s = str(raw or "").upper()
    if "FREE" in s:
        return "free"
    if "LOW" in s:
        return "low"
    if "MEDIUM" in s:
        return "medium"
    if "HIGH" in s:
        return "high"
    return "unspecified"


def _short_enum_label(raw: Any) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    for prefix in (
        "MODEL_PROVIDER_",
        "API_PROVIDER_",
        "TEAMS_TIER_",
        "BILLING_STRATEGY_",
    ):
        if s.startswith(prefix):
            return s[len(prefix):].lower()
    return s.lower()


def parse_devin_model_catalog(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    """解析 GetCliModelConfigs 响应为柳如烟算力账号模型目录。"""
    configs = payload.get("clientModelConfigs") or payload.get("client_model_configs") or []
    if not isinstance(configs, list):
        return []

    parsed: List[Dict[str, Any]] = []
    seen: set[str] = set()

    for c in configs:
        if not isinstance(c, dict):
            continue
        if c.get("disabled"):
            continue
        uid = str(c.get("modelUid") or c.get("model_uid") or "").strip()
        if not uid:
            moa = c.get("modelOrAlias") or c.get("model_or_alias") or {}
            if isinstance(moa, dict):
                uid = str(moa.get("modelUid") or moa.get("model_uid") or "").strip()
        if not uid or uid in seen:
            continue
        seen.add(uid)

        mi = c.get("modelInfo") or c.get("model_info") or {}
        if not isinstance(mi, dict):
            mi = {}
        mf = mi.get("modelFeatures") or mi.get("model_features") or {}
        if not isinstance(mf, dict):
            mf = {}

        ctx_tokens = int(c.get("maxTokens") or c.get("max_tokens") or mi.get("maxTokens") or mi.get("max_tokens") or 200000)
        max_out = int(mi.get("maxOutputTokens") or mi.get("max_output_tokens") or 65536)
        supports_images = bool(c.get("supportsImages") or c.get("supports_images") or mf.get("supportsImages") or mf.get("supports_images"))
        # 未显式声明 supportsToolCalls 时默认支持（多数现代模型均支持）
        raw_tools = mf.get("supportsToolCalls") if "supportsToolCalls" in mf else mf.get("supports_tool_calls")
        supports_tools = True if raw_tools is None else bool(raw_tools)
        supports_thinking = bool(mf.get("supportsThinking") or mf.get("supports_thinking"))
        supports_docs = bool(mf.get("supportsDocuments") or mf.get("supports_documents"))
        is_router = bool(mi.get("isModelRouter") or mi.get("is_model_router"))
        cost_tier = _normalize_cost_tier(c.get("modelCostTier") or c.get("model_cost_tier"))
        raw_mult = c.get("creditMultiplier") if "creditMultiplier" in c else c.get("credit_multiplier")
        mult: Optional[float] = None
        if raw_mult is not None:
            try:
                mv = float(raw_mult)
                if mv >= 0:
                    mult = mv
            except (TypeError, ValueError):
                pass
        label = str(c.get("label") or uid).strip()
        is_rec = bool(c.get("isRecommended") or c.get("is_recommended") or c.get("isDefaultModelInFamily"))
        provider_label = _short_enum_label(c.get("provider"))

        entry = _build_model_entry(
            uid,
            label,
            context_window=ctx_tokens,
            max_tokens=max_out,
            vision=supports_images,
            tools=supports_tools,
            reasoning=supports_thinking,
            supports_documents=supports_docs,
            is_model_router=is_router,
            cost_tier=cost_tier,
            credit_multiplier=mult,
            is_recommended=is_rec,
            provider_label=provider_label,
        )
        _MODEL_META_CACHE[uid] = entry
        parsed.append(entry)

    # 推荐模型与免费/低消耗档靠前展示
    tier_rank = {"free": 0, "low": 1, "medium": 2, "high": 3, "unspecified": 4}
    parsed.sort(key=lambda m: (0 if m.get("is_recommended") else 1, tier_rank.get(m.get("cost_tier", "unspecified"), 4), m["id"]))
    return parsed


def _format_reset_countdown(reset_unix: Any) -> Tuple[str, str, str]:
    """将 Unix 时间戳转为 (iso_time, countdown_str, short_formatted)。"""
    try:
        ts = float(reset_unix)
        if ts <= 0:
            return "", "", ""
    except (TypeError, ValueError):
        return "", "", ""
    dt = datetime.fromtimestamp(ts, tz=timezone.utc).astimezone()
    iso_time = dt.isoformat()
    formatted = dt.strftime("%m/%d %H:%M")
    delta = int(ts - time.time())
    if delta <= 0:
        return iso_time, "即将重置", formatted
    days, rem = divmod(delta, 86400)
    hours, rem = divmod(rem, 3600)
    mins = rem // 60
    if days > 0:
        countdown = f"{days}d {hours}h"
    elif hours > 0:
        countdown = f"{hours}h {mins}m"
    else:
        countdown = f"{max(1, mins)}m"
    return iso_time, countdown, formatted


def _normalize_keys_flat(obj: Any) -> Any:
    """兼容上游 camelCase 与 snake_case 漂移，便于稳定读取嵌套字段。"""
    if isinstance(obj, list):
        return [_normalize_keys_flat(v) for v in obj]
    if isinstance(obj, dict):
        return {k.replace("_", "").lower(): _normalize_keys_flat(v) for k, v in obj.items()}
    return obj


def _parse_user_status_payload(raw_data: Dict[str, Any]) -> Dict[str, Any]:
    norm = _normalize_keys_flat(raw_data)
    us = norm.get("userstatus") or {}
    if not isinstance(us, dict):
        us = {}
    ps = us.get("planstatus") or {}
    if not isinstance(ps, dict):
        ps = {}
    pi = ps.get("planinfo") or norm.get("planinfo") or {}
    if not isinstance(pi, dict):
        pi = {}

    return {
        "email": str(us.get("email") or "").strip(),
        "name": str(us.get("name") or "").strip(),
        "user_id": str(us.get("userid") or "").strip(),
        "team_id": str(us.get("teamid") or "").strip(),
        "teams_tier": _short_enum_label(us.get("teamstier")),
        "plan_name": str(pi.get("planname") or "").strip(),
        "is_teams": bool(pi.get("isteams")),
        "is_enterprise": bool(pi.get("isenterprise")),
        "daily_remaining": ps.get("dailyquotaremainingpercent"),
        "weekly_remaining": ps.get("weeklyquotaremainingpercent"),
        "daily_reset_unix": ps.get("dailyquotaresetatunix"),
        "weekly_reset_unix": ps.get("weeklyquotaresetatunix"),
        "overage_micros": ps.get("overagebalancemicros"),
        "available_prompt_credits": ps.get("availablepromptcredits"),
        "available_flow_credits": ps.get("availableflowcredits"),
    }


def _build_devin_quota_result(status_info: Dict[str, Any]) -> Dict[str, Any]:
    buckets: List[Dict[str, Any]] = []
    plan_name = status_info.get("plan_name") or (
        "Enterprise" if status_info.get("is_enterprise") else ("Teams" if status_info.get("is_teams") else "Devin")
    )

    daily_raw = status_info.get("daily_remaining")
    daily_reset = status_info.get("daily_reset_unix")
    if daily_raw is not None or daily_reset:
        pct = 0.0 if daily_raw is None else max(0.0, min(100.0, float(daily_raw)))
        iso, countdown, fmt = _format_reset_countdown(daily_reset)
        desc = "日额度已耗尽（免费档模型仍可用）" if daily_raw is None else f"剩余 {int(round(pct))}%"
        buckets.append(
            {
                "bucket_id": "devin_daily",
                "display_name": "每日额度",
                "window": "5h",
                "remaining_fraction": round(pct / 100.0, 4),
                "percentage": round(pct, 1),
                "reset_time": iso,
                "reset_in": countdown or ("已耗尽" if daily_raw is None else f"{int(round(pct))}%"),
                "reset_formatted": f"重置 {fmt}" if fmt else desc,
                "description": desc,
            }
        )

    weekly_raw = status_info.get("weekly_remaining")
    weekly_reset = status_info.get("weekly_reset_unix")
    if weekly_raw is not None or weekly_reset:
        pct = 0.0 if weekly_raw is None else max(0.0, min(100.0, float(weekly_raw)))
        iso, countdown, fmt = _format_reset_countdown(weekly_reset)
        desc = "周额度已耗尽（免费档模型仍可用）" if weekly_raw is None else f"剩余 {int(round(pct))}%"
        buckets.append(
            {
                "bucket_id": "devin_weekly",
                "display_name": "每周额度",
                "window": "weekly",
                "remaining_fraction": round(pct / 100.0, 4),
                "percentage": round(pct, 1),
                "reset_time": iso,
                "reset_in": countdown or ("已耗尽" if weekly_raw is None else f"{int(round(pct))}%"),
                "reset_formatted": f"重置 {fmt}" if fmt else desc,
                "description": desc,
            }
        )

    if not buckets:
        buckets.append(
            {
                "bucket_id": "devin_status",
                "display_name": "账号状态",
                "window": "credits",
                "remaining_fraction": 1.0,
                "percentage": 100.0,
                "reset_time": "",
                "reset_in": plan_name,
                "reset_formatted": "连接正常",
                "description": f"{plan_name} 套餐（无独立日/周百分比字段）",
            }
        )

    return {
        "ok": True,
        "cached": False,
        "fetched_at": time.time(),
        "gemini": {},
        "claude": {},
        "groups": [
            {
                "display_name": f"Devin · {plan_name}",
                "description": status_info.get("email") or "Devin 算力配额",
                "buckets": buckets,
            }
        ],
    }


def _find_account_record_by_token(access_token: str) -> Optional[Dict[str, Any]]:
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        mgr = ComputeAccountsManager.get_instance()
        for acc in mgr._accounts.get(DEVIN_PROVIDER_ID, []):
            if acc.get("access_token") == access_token:
                return acc
    except Exception:
        pass
    return None


# ============================================================================
# Devin 算力账号适配器
# ============================================================================

class DevinAdapter(BaseAccountAdapter):
    """Devin (server.codeium.com Connect-JSON) 算力账号适配器。"""

    provider_id = DEVIN_PROVIDER_ID
    display_name = "Devin"
    sub_title = "Cognition Devin CLI"
    author = "Cognition"
    icon = "devin"

    def generate_auth_params(self, redirect_uri: str) -> Dict[str, Any]:
        return build_devin_pkce_auth_params(redirect_uri)

    async def exchange_token(
        self,
        code: str,
        redirect_uri: str,
        code_verifier: Optional[str] = None,
    ) -> Dict[str, Any]:
        if code_verifier:
            exchanged = await exchange_devin_cli_pkce_code(
                code=code,
                code_verifier=code_verifier,
                redirect_uri=redirect_uri,
            )
            return {
                "access_token": exchanged["session_token"],
                "refresh_token": "",
                "expires_in": 0,
                "expires_at": 0,
                "devin_webapp_host": exchanged.get("devin_webapp_host", ""),
                "devin_api_url": exchanged.get("devin_api_url", ""),
            }
        exchanged = await exchange_devin_auth_code(code)
        auth1 = exchanged.get("auth1_token") or ""
        return {
            "access_token": exchanged["session_token"],
            "refresh_token": auth1,
            "expires_in": 86400 if auth1 else 0,
            "expires_at": time.time() + 86400 if auth1 else 0,
            "account_id": exchanged.get("account_id", ""),
            "primary_org_id": exchanged.get("primary_org_id", ""),
        }

    async def refresh_access_token(self, refresh_token: str) -> Dict[str, Any]:
        """按 refresh_token 来源刷新 session token：
        - ``cog_*``：调用 GetSelfDevinSessionToken 现场铸新 session token；
        - ``auth1_*``：调用 WindsurfPostAuth 用长期 auth1 凭据换取新 session token；
        - ``file:<path>``：重新读取 Devin CLI credentials.toml；
        - ``local:desktop``：重新从本机 Devin 桌面端 state.vscdb 提取最新登录态。
        """
        rt = (refresh_token or "").strip()
        if not rt:
            raise ValueError("缺少可自动续签的 Devin 凭据来源")

        if rt.startswith("cog_"):
            new_token = await mint_devin_session_token(rt)
            return {
                "access_token": new_token,
                "refresh_token": rt,
                "expires_in": 86400,
                "expires_at": time.time() + 86400,
            }

        if rt.startswith("auth1_"):
            exchanged = await exchange_auth1_to_session_token(rt)
            return {
                "access_token": exchanged["session_token"],
                "refresh_token": exchanged.get("auth1_token") or rt,
                "expires_in": 86400,
                "expires_at": time.time() + 86400,
            }

        if rt.startswith("file:"):
            cred_path = Path(rt[5:].strip())
            new_token = _read_token_from_credentials_toml(cred_path)
            if not new_token:
                raise ValueError(f"无法从 {cred_path} 读取 windsurf_api_key")
            return {
                "access_token": new_token,
                "refresh_token": rt,
                "expires_in": 86400,
                "expires_at": time.time() + 86400,
            }

        if rt == "local:desktop":
            new_token = _extract_desktop_token()
            if not new_token:
                raise ValueError("未能从本机 Devin 客户端读取到最新登录态")
            return {
                "access_token": new_token,
                "refresh_token": rt,
                "expires_in": 86400,
                "expires_at": time.time() + 86400,
            }

        raise ValueError("不支持自动续签的 Devin 凭据类型")

    async def _fetch_user_status_raw(
        self,
        access_token: str,
        *,
        client: Optional[httpx.AsyncClient] = None,
    ) -> Tuple[int, Optional[Dict[str, Any]], str]:
        url = f"{_devin_base_url()}{DEVIN_SEAT_PREFIX}/GetUserStatus"
        headers = {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "Authorization": f"Bearer {access_token}",
            "User-Agent": "",
        }
        body = {"metadata": _build_seat_metadata(access_token)}
        close_client = client is None
        http_client = client or httpx.AsyncClient(timeout=20.0)
        try:
            resp = await http_client.post(url, json=body, headers=headers)
            raw_text = resp.text or ""
            if resp.status_code == 200:
                return 200, resp.json() if resp.content else {}, raw_text

            # 参考 cockpit-tools：部分 Devin 账号在 server.codeium.com 返回 403/404 时，
            # server.self-serve.windsurf.com 可返回完整 planStatus/配额
            if resp.status_code in (403, 404) and access_token.startswith("devin-session-token$") and not os.environ.get("DEVIN_BASE_URL"):
                try:
                    alt_url = f"{WINDSURF_SELF_SERVE_BASE}{DEVIN_SEAT_PREFIX}/GetUserStatus"
                    alt_resp = await http_client.post(alt_url, json=body, headers=headers)
                    if alt_resp.status_code == 200 and alt_resp.content:
                        alt_data = alt_resp.json()
                        if isinstance(alt_data, dict) and (alt_data.get("userStatus") or alt_data.get("planInfo")):
                            return 200, alt_data, alt_resp.text or ""
                except Exception:
                    pass

            return resp.status_code, None, raw_text
        finally:
            if close_client:
                await http_client.aclose()

    async def _fetch_current_user_name(
        self,
        access_token: str,
        *,
        client: Optional[httpx.AsyncClient] = None,
    ) -> Tuple[str, str]:
        """调用 GetCurrentUserName (X-Auth-Token) 拉取用户昵称与 userId（Individual 套餐可用）。"""
        url = f"{_devin_base_url()}{DEVIN_SEAT_PREFIX}/GetCurrentUserName"
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Connect-Protocol-Version": "1",
            "X-Auth-Token": access_token,
            "User-Agent": "",
        }
        close_client = client is None
        http_client = client or httpx.AsyncClient(timeout=15.0)
        try:
            resp = await http_client.post(url, json={}, headers=headers)
            if resp.status_code == 200 and resp.content:
                data = resp.json()
                if isinstance(data, dict):
                    name = str(data.get("name") or "").strip()
                    uid = str(data.get("userId") or data.get("user_id") or "").strip()
                    return name, uid
        except Exception:
            pass
        finally:
            if close_client:
                await http_client.aclose()
        return "", ""

    async def _check_chat_capacity(
        self,
        access_token: str,
        *,
        client: Optional[httpx.AsyncClient] = None,
    ) -> Tuple[bool, int, str]:
        url = f"{_devin_base_url()}{DEVIN_API_SERVER_PREFIX}/CheckChatCapacity"
        headers = _basic_auth_headers(access_token)
        body = {"metadata": _build_chisel_metadata(access_token, include_fingerprint=False)}
        close_client = client is None
        http_client = client or httpx.AsyncClient(timeout=20.0)
        try:
            resp = await http_client.post(url, json=body, headers=headers)
            if resp.status_code == 200:
                data = resp.json() if resp.content else {}
                return bool(data.get("hasCapacity", True)), 200, ""
            return False, resp.status_code, (resp.text or "")[:300]
        finally:
            if close_client:
                await http_client.aclose()

    async def fetch_user_info(self, access_token: str) -> Dict[str, Any]:
        """通过 GetUserStatus 拉取用户信息；若 Individual 套餐 403 则降级 GetCurrentUserName + CheckChatCapacity。"""
        status_code, data, raw_err = await self._fetch_user_status_raw(access_token)
        if status_code == 200 and isinstance(data, dict):
            parsed = _parse_user_status_payload(data)
            email = parsed.get("email") or ""
            name = parsed.get("name") or (email.split("@")[0] if "@" in email else "Devin Account")
            uid = parsed.get("user_id") or hashlib.sha256((email or access_token).encode("utf-8")).hexdigest()[:16]
            return {
                "id": f"devin_{uid}",
                "email": email or f"devin-{uid[:8]}",
                "name": name,
                "plan_name": parsed.get("plan_name") or "",
                "team_id": parsed.get("team_id") or "",
                "seat_gated": False,
                "status_snapshot": parsed,
            }

        # Individual 个人套餐对 SeatManagementService 返回 403 individual plan：凭据本身有效
        if status_code == 403 and "individual plan" in raw_err.lower():
            ok_cap, cap_status, cap_err = await self._check_chat_capacity(access_token)
            if cap_status == 200:
                cur_name, cur_uid = await self._fetch_current_user_name(access_token)
                digest = cur_uid or hashlib.sha256(access_token.encode("utf-8")).hexdigest()[:12]
                return {
                    "id": f"devin_{digest}",
                    "email": cur_name if "@" in cur_name else f"devin-individual-{digest[:6]}",
                    "name": cur_name or "Devin Individual",
                    "plan_name": "Individual",
                    "seat_gated": True,
                }
            raise ValueError(f"Devin 凭据校验失败 (HTTP {cap_status}): {cap_err}")

        # 其他非 200 情况先走 CheckChatCapacity 确认真实鉴权结果
        ok_cap, cap_status, cap_err = await self._check_chat_capacity(access_token)
        if cap_status == 200:
            cur_name, cur_uid = await self._fetch_current_user_name(access_token)
            digest = cur_uid or hashlib.sha256(access_token.encode("utf-8")).hexdigest()[:12]
            return {
                "id": f"devin_{digest}",
                "email": cur_name if "@" in cur_name else f"devin-{digest[:6]}",
                "name": cur_name or "Devin Account",
                "plan_name": "",
                "seat_gated": False,
            }
        raise ValueError(f"Devin 凭据无效或已过期 (HTTP {cap_status}): {cap_err or raw_err[:200]}")

    async def list_models(self, access_token: Optional[str] = None) -> List[Dict[str, Any]]:
        if not access_token:
            return list(DEVIN_FALLBACK_MODELS)
        url = f"{_devin_base_url()}{DEVIN_API_SERVER_PREFIX}/GetCliModelConfigs"
        headers = _basic_auth_headers(access_token)
        body = {"metadata": _build_chisel_metadata(access_token, include_fingerprint=False)}
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.post(url, json=body, headers=headers)
        if resp.status_code != 200:
            raise ValueError(f"GetCliModelConfigs HTTP {resp.status_code}: {(resp.text or '')[:300]}")
        data = resp.json() if resp.content else {}
        models = parse_devin_model_catalog(data)
        return models or list(DEVIN_FALLBACK_MODELS)

    async def test_connection(self, access_token: str) -> Dict[str, Any]:
        t0 = time.perf_counter()
        try:
            async with httpx.AsyncClient(timeout=20.0) as client:
                has_cap, status_code, err_text = await self._check_chat_capacity(access_token, client=client)
                latency_ms = int((time.perf_counter() - t0) * 1000)
                if status_code != 200:
                    return {
                        "ok": False,
                        "latency_ms": latency_ms,
                        "error": f"CheckChatCapacity HTTP {status_code}: {err_text}",
                    }
                email = ""
                u_status, u_data, _ = await self._fetch_user_status_raw(access_token, client=client)
                if u_status == 200 and isinstance(u_data, dict):
                    email = _parse_user_status_payload(u_data).get("email") or ""
                return {
                    "ok": True,
                    "latency_ms": latency_ms,
                    "email": email or None,
                    "has_capacity": has_cap,
                }
        except Exception as exc:
            return {
                "ok": False,
                "latency_ms": int((time.perf_counter() - t0) * 1000),
                "error": str(exc),
            }

    async def fetch_user_quota_summary(
        self,
        access_token: str,
        project_id: Optional[str] = None,
        force_refresh: bool = False,
        account_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        try:
            async with httpx.AsyncClient(timeout=20.0) as client:
                status_code, data, raw_err = await self._fetch_user_status_raw(access_token, client=client)
                if status_code == 200 and isinstance(data, dict):
                    parsed = _parse_user_status_payload(data)
                    # 回填账号昵称/邮箱
                    self._backfill_account_identity(access_token, parsed)
                    return _build_devin_quota_result(parsed)

                if status_code == 403 and "individual plan" in raw_err.lower():
                    _, cap_status, cap_err = await self._check_chat_capacity(access_token, client=client)
                    if cap_status == 200:
                        return {
                            "ok": True,
                            "cached": False,
                            "fetched_at": time.time(),
                            "gemini": {},
                            "claude": {},
                            "groups": [
                                {
                                    "display_name": "Devin · Individual",
                                    "description": "个人套餐不开放 Seat 配额接口，对话推理可正常使用",
                                    "buckets": [
                                        {
                                            "bucket_id": "devin_individual",
                                            "display_name": "个人套餐",
                                            "window": "credits",
                                            "remaining_fraction": 1.0,
                                            "percentage": 100.0,
                                            "reset_time": "",
                                            "reset_in": "可用",
                                            "reset_formatted": "CheckChatCapacity 正常",
                                            "description": "个人套餐不支持百分比配额查询",
                                        }
                                    ],
                                }
                            ],
                        }
                    if cap_status in (401, 403):
                        return {"ok": False, "error_code": "AT_EXPIRED", "error": f"Devin 凭据已失效 (HTTP {cap_status})"}
                    return {"ok": False, "error": f"Devin 连接异常 (HTTP {cap_status}): {cap_err}"}

                if status_code in (401, 403):
                    return {"ok": False, "error_code": "AT_EXPIRED", "error": f"Devin 凭据已失效 (HTTP {status_code})"}
                if status_code == 429:
                    return {"ok": False, "rate_limited": True, "error_code": "RATE_LIMITED", "error": "Devin 配额查询过于频繁 (429)"}
                return {"ok": False, "error": f"Devin GetUserStatus HTTP {status_code}: {raw_err[:240]}"}
        except Exception as exc:
            return {"ok": False, "error": f"Devin 配额查询异常: {exc}"}

    @staticmethod
    def _backfill_account_identity(access_token: str, parsed: Dict[str, Any]) -> None:
        try:
            from backend.compute_accounts.manager import ComputeAccountsManager

            mgr = ComputeAccountsManager.get_instance()
            changed = False
            for acc in mgr._accounts.get(DEVIN_PROVIDER_ID, []):
                if acc.get("access_token") != access_token:
                    continue
                if parsed.get("email") and (not acc.get("email") or str(acc.get("email")).startswith("devin-")):
                    acc["email"] = parsed["email"]
                    changed = True
                if parsed.get("name") and acc.get("name") in (None, "", "Devin Account", "Devin"):
                    acc["name"] = parsed["name"]
                    changed = True
                if parsed.get("plan_name") and acc.get("plan_name") != parsed["plan_name"]:
                    acc["plan_name"] = parsed["plan_name"]
                    changed = True
            if changed:
                mgr._save()
        except Exception:
            pass

    async def _resolve_router_model(
        self,
        access_token: str,
        model_uid: str,
        cascade_id: str,
        client: httpx.AsyncClient,
    ) -> Tuple[str, str]:
        cache_key = (model_uid, cascade_id)
        now = time.time()
        cached = _ASSIGNMENT_CACHE.get(cache_key)
        if cached and cached[2] > now:
            return cached[0], cached[1]

        url = f"{_devin_base_url()}{DEVIN_API_SERVER_PREFIX}/AssignModel"
        body = {
            "metadata": _build_chisel_metadata(access_token, include_fingerprint=False),
            "modelRouterUid": model_uid,
            "cascadeId": cascade_id,
        }
        resp = await client.post(url, json=body, headers=_basic_auth_headers(access_token))
        if resp.status_code != 200:
            raise ValueError(f"AssignModel HTTP {resp.status_code}: {(resp.text or '')[:240]}")
        data = resp.json() if resp.content else {}
        assignment = data.get("assignment") or {}
        resolved_uid = str(assignment.get("modelUid") or assignment.get("model_uid") or "").strip()
        jwt = str(assignment.get("assignmentJwt") or assignment.get("assignment_jwt") or "").strip()
        if not resolved_uid:
            raise ValueError("AssignModel 未返回有效 modelUid")
        if len(_ASSIGNMENT_CACHE) >= 2048:
            _ASSIGNMENT_CACHE.clear()
        _ASSIGNMENT_CACHE[cache_key] = (resolved_uid, jwt, now + _ASSIGNMENT_TTL_SECONDS)
        return resolved_uid, jwt

    async def _try_self_heal_token(self, stale_token: str) -> Optional[str]:
        """当遇到 unauthenticated 时，尝试利用该账号保存的 cog_ Key / credentials.toml / 本机登录态自愈换新。"""
        try:
            from backend.compute_accounts.manager import ComputeAccountsManager

            mgr = ComputeAccountsManager.get_instance()
            acc = _find_account_record_by_token(stale_token)
            if not acc:
                return None
            rt = str(acc.get("refresh_token") or "").strip()
            if not rt:
                return None
            lock_key = str(acc.get("id") or acc.get("email") or "devin")
            async with mgr.get_refresh_lock(DEVIN_PROVIDER_ID, lock_key):
                current_tok = str(acc.get("access_token") or "").strip()
                if current_tok and current_tok != stale_token:
                    return current_tok
                refreshed = await self.refresh_access_token(rt)
                new_tok = str(refreshed.get("access_token") or "").strip()
                if new_tok and new_tok != stale_token:
                    acc["access_token"] = new_tok
                    new_rt = str(refreshed.get("refresh_token") or "").strip()
                    if new_rt:
                        acc["refresh_token"] = new_rt
                    acc["expires_at"] = refreshed.get("expires_at", time.time() + 86400)
                    mgr._save()
                    logger.info("[DevinPlugin] unauthenticated 自愈换新 session token 成功 (%s)", acc.get("email") or acc.get("id"))
                    return new_tok
        except Exception as exc:
            logger.warning("[DevinPlugin] unauthenticated 自动续签失败: %s", exc)
        return None

    async def stream_chat(
        self,
        model: str,
        messages: List[Dict[str, Any]],
        access_token: str,
        **kwargs: Any,
    ) -> AsyncGenerator[Dict[str, Any], None]:
        if not access_token:
            yield {"type": "error", "status_code": 401, "error": "【Devin 算力账号】未提供有效凭据，请先添加账号。"}
            return

        active_token = access_token.strip()
        session_id = str(kwargs.get("session_id") or kwargs.get("conversation_id") or "").strip()
        raw_stop = kwargs.get("stop") or kwargs.get("stop_sequences")
        if isinstance(raw_stop, str):
            stop_list = [raw_stop]
        elif isinstance(raw_stop, (list, tuple)):
            stop_list = [str(s) for s in raw_stop if s]
        else:
            stop_list = []

        cap_images, cap_docs, is_router = _model_capabilities(model)
        url = f"{_devin_base_url()}{DEVIN_API_SERVER_PREFIX}/GetChatMessage"
        timeout = httpx.Timeout(connect=25.0, read=300.0, write=60.0, pool=15.0)
        auth_healed = False
        has_effective_output = False
        transient_retries = 0
        max_transient_retries = len(TRANSIENT_TRANSPORT_RETRY_DELAYS)

        while True:
            effective_model = model
            assignment_jwt = ""
            req_body, wire_to_orig, cascade_id = build_devin_chat_request(
                token=active_token,
                model=effective_model,
                messages=messages,
                tools=kwargs.get("tools"),
                session_id=session_id,
                temperature=kwargs.get("temperature"),
                top_p=kwargs.get("top_p"),
                top_k=kwargs.get("top_k"),
                max_tokens=kwargs.get("max_tokens"),
                seed=kwargs.get("seed"),
                tool_choice=kwargs.get("tool_choice"),
                disable_parallel_tool_calls=bool(kwargs.get("disable_parallel_tool_calls", False)),
                allow_images=cap_images,
                allow_documents=cap_docs,
            )

            emitted_any = False
            attempt_had_thinking = False
            needs_self_heal_retry = False
            accumulator = _DevinStreamAccumulator(wire_to_orig=wire_to_orig, stop_sequences=stop_list)

            try:
                async with httpx.AsyncClient(timeout=timeout, http2=False) as client:
                    if is_router:
                        try:
                            effective_model, assignment_jwt = await self._resolve_router_model(
                                active_token, model, cascade_id, client
                            )
                            req_body["chatModelUid"] = effective_model
                            if assignment_jwt:
                                req_body["modelAssignmentJwt"] = assignment_jwt
                        except Exception as router_exc:
                            if not auth_healed and "401" in str(router_exc):
                                auth_healed = True
                                healed = await self._try_self_heal_token(active_token)
                                if healed:
                                    active_token = healed
                                    continue
                            if (
                                is_transient_transport_error(router_exc)
                                and not has_effective_output
                                and transient_retries < max_transient_retries
                            ):
                                delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                                transient_retries += 1
                                logger.warning(
                                    "[DevinPlugin] 路由解析遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重试 (%d/%d)",
                                    format_transport_error(router_exc),
                                    delay,
                                    transient_retries,
                                    max_transient_retries,
                                )
                                await asyncio.sleep(delay)
                                continue
                            yield build_transport_error_chunk("【Devin 算力账号】模型路由解析失败", router_exc)
                            return

                    frame_bytes = encode_connect_json_frame(req_body, compress=True)
                    headers = _basic_auth_headers(
                        active_token,
                        content_type="application/connect+json",
                        streaming_gzip=True,
                    )

                    async with client.stream("POST", url, content=frame_bytes, headers=headers) as resp:
                        if resp.status_code >= 400:
                            raw_err = (await resp.aread()).decode("utf-8", "replace")
                            err_code = ""
                            err_msg = raw_err[:320]
                            try:
                                parsed_err = json.loads(raw_err)
                                if isinstance(parsed_err, dict):
                                    err_code = str(parsed_err.get("code") or "")
                                    err_msg = str(parsed_err.get("message") or err_msg)
                            except Exception:
                                pass
                            classified = _classify_connect_error(err_code, err_msg, http_status=resp.status_code)
                            if not auth_healed and classified.get("status_code") == 401:
                                auth_healed = True
                                healed = await self._try_self_heal_token(active_token)
                                if healed:
                                    active_token = healed
                                    needs_self_heal_retry = True
                                    continue
                            if (
                                resp.status_code in (502, 503, 504)
                                and not has_effective_output
                                and transient_retries < max_transient_retries
                            ):
                                delay = TRANSIENT_TRANSPORT_RETRY_DELAYS[transient_retries]
                                transient_retries += 1
                                logger.warning(
                                    "[DevinPlugin] 上游返回 HTTP %d，%.1fs 后重建连接自动重试 (%d/%d)",
                                    resp.status_code,
                                    delay,
                                    transient_retries,
                                    max_transient_retries,
                                )
                                await asyncio.sleep(delay)
                                continue
                            yield classified
                            return

                        buf = bytearray()
                        stream_err_chunk: Optional[Dict[str, Any]] = None

                        async for raw_chunk in resp.aiter_bytes():
                            if not raw_chunk:
                                continue
                            buf.extend(raw_chunk)
                            while len(buf) >= 5:
                                flags = buf[0]
                                frame_len = struct.unpack(">I", buf[1:5])[0]
                                if len(buf) < 5 + frame_len:
                                    break
                                payload = bytes(buf[5 : 5 + frame_len])
                                del buf[: 5 + frame_len]

                                if flags & 0x01:
                                    try:
                                        payload = gzip.decompress(payload)
                                    except Exception as gz_exc:
                                        stream_err_chunk = {
                                            "type": "error",
                                            "status_code": 502,
                                            "error": f"【Devin 算力账号】响应帧 gzip 解压失败: {gz_exc}",
                                        }
                                        break

                                try:
                                    obj = json.loads(payload.decode("utf-8"))
                                except Exception:
                                    continue
                                if not isinstance(obj, dict):
                                    continue

                                if flags & 0x02:
                                    err_obj = obj.get("error")
                                    if isinstance(err_obj, dict) and err_obj:
                                        classified = _classify_connect_error(
                                            str(err_obj.get("code") or ""),
                                            str(err_obj.get("message") or ""),
                                        )
                                        if not auth_healed and not emitted_any and classified.get("status_code") == 401:
                                            auth_healed = True
                                            healed = await self._try_self_heal_token(active_token)
                                            if healed:
                                                active_token = healed
                                                needs_self_heal_retry = True
                                                break
                                        stream_err_chunk = classified
                                    break

                                for ev in accumulator.feed_frame(obj):
                                    etype = ev.get("type")
                                    if etype == "thinking":
                                        emitted_any = True
                                        attempt_had_thinking = True
                                    elif etype in ("delta", "tool_call"):
                                        emitted_any = True
                                        has_effective_output = True
                                    yield ev

                            if needs_self_heal_retry or stream_err_chunk is not None:
                                break

                        if needs_self_heal_retry:
                            continue
                        if stream_err_chunk is not None:
                            yield stream_err_chunk
                            return

                for ev in accumulator.finalize():
                    yield ev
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
                        "[DevinPlugin] stream_chat 遭遇瞬时网络/TLS 抖动 (%s)，%.1fs 后重建连接自动重试 (%d/%d)",
                        err_desc,
                        delay,
                        transient_retries,
                        max_transient_retries,
                    )
                    if attempt_had_thinking:
                        yield {"type": "thinking", "content": "\n\n"}
                    await asyncio.sleep(delay)
                    continue
                if isinstance(exc, httpx.HTTPError) or is_transient_transport_error(exc):
                    logger.warning("[DevinPlugin] stream_chat 上游网络通信异常: %s", err_desc, exc_info=True)
                    yield build_transport_error_chunk("【Devin 算力账号】上游网络通信异常", exc)
                    return
                logger.error("[DevinPlugin] stream_chat 异常: %s", err_desc, exc_info=True)
                yield {"type": "error", "error": f"【Devin 算力账号】流式调用异常: {err_desc}"}
                return


# ============================================================================
# 账号导入辅助函数
# ============================================================================

async def import_devin_credential(
    *,
    credential: str,
    label: str = "",
    auth_type_override: str = "",
    refresh_token_override: str = "",
    email_hint: str = "",
    org_id: str = "",
    account_id_hint: str = "",
) -> Dict[str, Any]:
    """导入并校验 Devin 凭据（支持 cog_* 持久 Key、auth1_* 长期令牌或 devin-session-token$* / sk-ws-*）。"""
    from backend.compute_accounts.manager import ComputeAccountsManager

    raw = (credential or "").strip()
    if not raw:
        raise ValueError("凭据不能为空，请输入 cog_ API Key、auth1_ 令牌或 devin-session-token$ 令牌")

    mgr = ComputeAccountsManager.get_instance()
    adapter = mgr.get_adapter(DEVIN_PROVIDER_ID)
    if not isinstance(adapter, DevinAdapter):
        adapter = DevinAdapter()

    refresh_token = (refresh_token_override or "").strip()
    auth_type = (auth_type_override or "").strip()
    resolved_org_id = (org_id or "").strip()
    resolved_account_hint = (account_id_hint or "").strip()

    if raw.startswith("cog_"):
        session_token = await mint_devin_session_token(raw)
        refresh_token = raw
        auth_type = auth_type or "api_key"
    elif raw.startswith("auth1_"):
        exchanged = await exchange_auth1_to_session_token(raw)
        session_token = exchanged["session_token"]
        refresh_token = exchanged.get("auth1_token") or raw
        auth_type = auth_type or "auth1_token"
        resolved_org_id = resolved_org_id or exchanged.get("primary_org_id", "")
        resolved_account_hint = resolved_account_hint or exchanged.get("account_id", "")
    else:
        session_token = raw
        auth_type = auth_type or "session_token"

    user_info = await adapter.fetch_user_info(session_token)
    eff_email = str(user_info.get("email") or "").strip()
    hint_email = (email_hint or "").strip()
    if hint_email and (not eff_email or eff_email.startswith("devin-")):
        eff_email = hint_email

    eff_org = resolved_org_id or str(user_info.get("team_id") or "").strip()
    acc_id = str(user_info.get("id") or "").strip()
    if resolved_account_hint and acc_id.startswith("devin_") and eff_email.startswith("devin-"):
        acc_id = f"devin_{resolved_account_hint}"
    if eff_org and eff_org not in acc_id:
        ns_digest = hashlib.sha256(f"{acc_id}:{eff_org}".encode("utf-8")).hexdigest()[:12]
        acc_id = f"{acc_id}_{ns_digest}"

    fallback_name = hint_email.split("@")[0] if "@" in hint_email else "Devin Account"
    raw_name = str(user_info.get("name") or "").strip()
    if raw_name in ("", "Devin Account", "Devin Individual") and "@" in hint_email:
        raw_name = fallback_name
    acc_name = label.strip() or raw_name or fallback_name

    account_payload: Dict[str, Any] = {
        "id": acc_id,
        "email": eff_email or f"devin-{acc_id[-8:]}",
        "name": acc_name,
        "access_token": session_token,
        "refresh_token": refresh_token or None,
        "expires_at": int(time.time() + 86400) if refresh_token else 0,
        "auth_type": auth_type,
        "domain": user_info.get("plan_name") or "server.codeium.com",
    }

    saved = mgr.add_or_update_account(DEVIN_PROVIDER_ID, account_payload)

    # 首次添加或尚未同步过目录时，顺带静默同步一次官方授权模型目录
    synced_count = 0
    try:
        models = await adapter.list_models(session_token)
        if models:
            mgr.set_synced_models(DEVIN_PROVIDER_ID, models)
            synced_count = len(models)
    except Exception as exc:
        logger.debug("[DevinPlugin] 导入后自动同步模型目录跳过: %s", exc)

    # 顺带记录首份配额快照（仅 Teams/Free 200 时）
    snapshot = user_info.get("status_snapshot")
    if isinstance(snapshot, dict):
        try:
            q_res = _build_devin_quota_result(snapshot)
            for acc in mgr._accounts.get(DEVIN_PROVIDER_ID, []):
                if acc.get("id") == saved.get("id"):
                    acc["quota"] = {
                        "ok": True,
                        "cached": False,
                        "fetched_at": q_res["fetched_at"],
                        "gemini": {},
                        "claude": {},
                        "groups": q_res["groups"],
                    }
                    acc["quota_fetched_at"] = q_res["fetched_at"]
                    mgr._save()
                    break
        except Exception:
            pass

    sanitized_list = mgr.list_accounts(DEVIN_PROVIDER_ID)
    matched = next((a for a in sanitized_list if a.get("id") == saved.get("id")), None)
    return {
        "ok": True,
        "account": matched or {
            "id": saved.get("id"),
            "email": saved.get("email"),
            "name": saved.get("name"),
            "status": "active",
            "enabled": True,
            "auth_type": auth_type,
            "has_refresh_token": bool(refresh_token),
        },
        "synced_models": synced_count,
    }


async def import_local_devin_account(source: str = "auto", label: str = "") -> Dict[str, Any]:
    """一键从本机 Devin CLI / Devin 桌面端 / Fast Context 配置导入登录态。"""
    src = (source or "auto").strip().lower()

    if src in ("auto", "cli"):
        for p in _devin_credentials_toml_paths():
            tok = _read_token_from_credentials_toml(p)
            if tok:
                return await import_devin_credential(
                    credential=tok,
                    label=label,
                    auth_type_override="local_cli",
                    refresh_token_override=f"file:{p}",
                )
        if src == "cli":
            raise ValueError("未在本机找到包含 windsurf_api_key 的 Devin CLI credentials.toml")

    if src in ("auto", "desktop"):
        tok = _extract_desktop_token()
        if tok:
            return await import_devin_credential(
                credential=tok,
                label=label,
                auth_type_override="local_desktop",
                refresh_token_override="local:desktop",
            )
        if src == "desktop":
            raise ValueError("未能从本机 Devin 桌面端 state.vscdb 读取到已登录会话，请先在 Devin 客户端登录后重试")

    if src in ("auto", "fast_context"):
        tok = _extract_fast_context_or_env_token()
        if tok:
            return await import_devin_credential(
                credential=tok,
                label=label,
                auth_type_override="fast_context",
            )
        if src == "fast_context":
            raise ValueError("未在 Fast Context 或搜索引擎配置中检测到 Devin 凭据")

    raise ValueError("未在本机检测到可用的 Devin 登录态（CLI credentials.toml / Devin 桌面端 / Fast Context 均为空）")


def get_devin_pool_summary() -> Dict[str, Any]:
    """返回算力账号池中可用 Devin 账号的脱敏摘要与账号清单（绝不返回明文凭据），供 Fast Context 等模块复用。"""
    empty: Dict[str, Any] = {
        "available": False,
        "account_count": 0,
        "primary_id": "",
        "primary_label": "",
        "primary_email": "",
        "primary_auth_type": "",
        "accounts": [],
    }
    if not is_devin_enabled():
        return empty
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        mgr = ComputeAccountsManager.get_instance()
        accounts = mgr._accounts.get(DEVIN_PROVIDER_ID, [])
        active = [
            a for a in accounts
            if a.get("enabled", True) is not False and str(a.get("access_token") or "").strip()
        ]
        if not active:
            return empty
        primary = active[0]
        sanitized_accounts = [
            {
                "id": str(a.get("id") or ""),
                "name": str(a.get("name") or a.get("email") or "Devin Account"),
                "email": str(a.get("email") or ""),
                "auth_type": str(a.get("auth_type") or ""),
                "is_primary": idx == 0,
                "status": str(a.get("status") or "active"),
                "has_refresh_token": bool(a.get("refresh_token")),
            }
            for idx, a in enumerate(active)
        ]
        return {
            "available": True,
            "account_count": len(active),
            "primary_id": str(primary.get("id") or ""),
            "primary_label": str(primary.get("name") or primary.get("email") or "Devin Account"),
            "primary_email": str(primary.get("email") or ""),
            "primary_auth_type": str(primary.get("auth_type") or ""),
            "accounts": sanitized_accounts,
        }
    except Exception:
        return empty


async def resolve_devin_pool_session_token(
    *,
    account_id: str = "",
    force_refresh: bool = False,
) -> Tuple[str, str]:
    """从算力账号池获取可用的 Devin sessionToken 与账号展示名（支持指定账号或自动跟随主力+故障轮换）。"""
    if not is_devin_enabled():
        return "", ""
    try:
        from backend.compute_accounts.manager import ComputeAccountsManager

        mgr = ComputeAccountsManager.get_instance()
        accounts = mgr._accounts.get(DEVIN_PROVIDER_ID, [])
        active = [
            a for a in accounts
            if a.get("enabled", True) is not False and str(a.get("access_token") or "").strip()
        ]
        if not active:
            return "", ""

        target_id = (account_id or "").strip()
        if target_id:
            target = next((a for a in active if str(a.get("id") or "").strip() == target_id), None)
            if not target:
                return "", ""
            token = str(target.get("access_token") or "").strip()
            exp = float(target.get("expires_at") or 0)
            needs_refresh = force_refresh or (exp > 0 and exp <= time.time() + 60)
            if needs_refresh and token:
                adapter = mgr.get_adapter(DEVIN_PROVIDER_ID)
                if isinstance(adapter, DevinAdapter):
                    healed = await adapter._try_self_heal_token(token)
                    if healed:
                        token = healed.strip()
            label = str(target.get("name") or target.get("email") or "Devin Account")
            return token, label

        token = await mgr.get_valid_access_token(DEVIN_PROVIDER_ID)
        token = (token or "").strip()
        if not token:
            token = str(active[0].get("access_token") or "").strip()

        if force_refresh and token:
            original_token = token
            adapter = mgr.get_adapter(DEVIN_PROVIDER_ID)
            if isinstance(adapter, DevinAdapter):
                healed = await adapter._try_self_heal_token(token)
                if healed:
                    token = healed.strip()
            if not token or token == original_token:
                # 若无法自愈换新且池中有备用号，自动切换到下一个可用账号
                alt = next(
                    (a for a in active if str(a.get("access_token") or "").strip() not in ("", original_token)),
                    None,
                )
                if alt:
                    token = str(alt.get("access_token") or "").strip()

        matched = next((a for a in active if str(a.get("access_token") or "").strip() == token), active[0])
        label = str(matched.get("name") or matched.get("email") or "Devin Account")
        return token, label
    except Exception as exc:
        logger.debug("[DevinPlugin] resolve_devin_pool_session_token 跳过: %s", exc)
        return "", ""


def batch_action_devin_accounts(action: str, account_ids: Optional[List[str]] = None) -> Dict[str, Any]:
    """对 Devin 账号池执行批量管理操作（清理失效 / 全启用 / 全停用 / 批量删除）。"""
    from backend.compute_accounts.manager import ComputeAccountsManager

    mgr = ComputeAccountsManager.get_instance()
    accounts = mgr._accounts.get(DEVIN_PROVIDER_ID, [])
    act = (action or "").strip().lower()
    affected = 0

    if act == "remove_invalid":
        kept = []
        now = time.time()
        for a in accounts:
            q = a.get("quota") if isinstance(a.get("quota"), dict) else {}
            exp = float(a.get("expires_at") or 0)
            is_bad = (
                a.get("status") == "expired"
                or a.get("auth_error_code") == "AT_EXPIRED"
                or (q.get("ok") is False and q.get("error_code") == "AT_EXPIRED")
                or (exp > 0 and exp < now and not a.get("refresh_token"))
            )
            if is_bad:
                affected += 1
            else:
                kept.append(a)
        mgr._accounts[DEVIN_PROVIDER_ID] = kept
    elif act == "enable_all":
        for a in accounts:
            if a.get("enabled") is False:
                a["enabled"] = True
                affected += 1
    elif act == "disable_all":
        for a in accounts:
            if a.get("enabled", True) is not False:
                a["enabled"] = False
                affected += 1
    elif act == "delete_selected":
        id_set = set(account_ids or [])
        before = len(accounts)
        mgr._accounts[DEVIN_PROVIDER_ID] = [a for a in accounts if str(a.get("id") or "") not in id_set]
        affected = before - len(mgr._accounts[DEVIN_PROVIDER_ID])
    else:
        raise ValueError(f"不支持的批量操作: {action}")

    mgr._save()
    return {
        "ok": True,
        "action": act,
        "affected": affected,
        "total_accounts": len(mgr._accounts.get(DEVIN_PROVIDER_ID, [])),
    }


# ============================================================================
# ComputeAccounts 插件注册钩子（对外极薄接口）
# ============================================================================

def register_devin_adapters(manager: Any) -> None:
    if not is_devin_enabled():
        return
    manager._adapters[DEVIN_PROVIDER_ID] = DevinAdapter()
    manager._accounts.setdefault(DEVIN_PROVIDER_ID, [])
    manager._active_index.setdefault(DEVIN_PROVIDER_ID, 0)


def get_devin_default_models(provider_id: str) -> List[Dict[str, Any]]:
    if not is_devin_enabled() or provider_id != DEVIN_PROVIDER_ID:
        return []
    return list(DEVIN_FALLBACK_MODELS)


def get_devin_overview_entries(manager: Any) -> List[Dict[str, Any]]:
    if not is_devin_enabled():
        return []
    accounts = manager._accounts.get(DEVIN_PROVIDER_ID, [])
    models = manager.get_active_models(DEVIN_PROVIDER_ID) or list(DEVIN_FALLBACK_MODELS)
    return [
        {
            "id": DEVIN_PROVIDER_ID,
            "display_name": "Devin",
            "sub_title": "Cognition Devin",
            "author": "Cognition",
            "status": "configured" if accounts else "unconfigured",
            "account_count": len(accounts),
            "model_count": len(models),
            "icon": "devin",
            "can_add": True,
        }
    ]


def get_devin_pro_providers(manager: Any) -> List[Dict[str, Any]]:
    if not is_devin_enabled():
        return []
    accounts = manager.list_accounts(DEVIN_PROVIDER_ID)
    if not accounts:
        return []
    enabled = manager.get_enabled_models(DEVIN_PROVIDER_ID)
    models = manager.get_active_models(DEVIN_PROVIDER_ID) or list(DEVIN_FALLBACK_MODELS)
    entries: List[Dict[str, Any]] = []
    for m in models:
        mid = m.get("id")
        if not mid or (enabled is not None and mid not in enabled):
            continue
        tags = list(m.get("tags") or [])
        if not tags:
            if m.get("vision", True):
                tags.append("vision")
            if m.get("tools", True):
                tags.append("function_calling")
            if m.get("reasoning", False):
                tags.append("reasoning")
            if not tags:
                tags.append("chat")
        ctx_len = int(m.get("context_window") or 200000)
        entry: Dict[str, Any] = {
            "id": mid,
            "name": m.get("name") or mid,
            "tags": tags,
            "icon": "⚡",
            "added_by_user": False,
            "context_length": ctx_len,
            "context_length_source": "configured",
            "context_window": ctx_len,
            "vision": bool(m.get("vision", True)),
            "tools": bool(m.get("tools", True)),
            "provider": DEVIN_PROVIDER_ID,
            "pricing": None,
        }
        for key in ("multiplier", "original_multiplier", "billing_status", "billing_status_note", "cost_tier"):
            if m.get(key) is not None:
                entry[key] = m[key]
        entries.append(entry)

    return [
        {
            "id": DEVIN_PROVIDER_ID,
            "name": "Devin",
            "display_name": "Devin (算力账号池)",
            "base_url": _devin_base_url(),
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
            "description": "Cognition Devin 算力账号池（支持浏览器一键登录、授权码/邮密 Auth1 自动续签、cog_ 持久 Key 与本机导入）",
            "icon": "⚡",
            "homepage": DEVIN_HOMEPAGE,
            "api_key_url": DEVIN_KEYS_URL,
            "has_api_key": True,
            "models": entries,
        }
    ]


# ============================================================================
# 浏览器 OAuth PKCE 本机 loopback 回调服务
# ============================================================================

def _close_devin_loopback(entry: Dict[str, Any]) -> None:
    sock = entry.get("sock")
    if sock:
        try:
            sock.close()
        except OSError:
            pass
        finally:
            entry["sock"] = None


async def _read_devin_http_head(loop: asyncio.AbstractEventLoop, client: socket.socket) -> bytes:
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


def _validate_devin_loopback_request(
    raw: bytes,
    expected_port: int,
    expected_state: str,
    peer_ip: str,
) -> Tuple[Optional[str], str, Optional[str]]:
    """校验本机 loopback OAuth 回调请求。

    Returns:
        (code_or_none, reject_reason, oauth_error_msg)
    """
    if peer_ip not in {"127.0.0.1", "::1"}:
        return None, "source", None
    head = raw.split(b"\r\n\r\n", 1)[0].decode("ascii", "ignore")
    lines = head.split("\r\n")
    if not lines:
        return None, "url", None
    parts = lines[0].split()
    if len(parts) != 3 or parts[0] != "GET" or not parts[2].startswith("HTTP/"):
        return None, "method", None

    headers: Dict[str, str] = {}
    for hdr in lines[1:]:
        if ":" in hdr:
            k, v = hdr.split(":", 1)
            headers[k.strip().lower()] = v.strip()

    expected_host = f"127.0.0.1:{expected_port}"
    host_hdr = headers.get("host", "")
    if host_hdr and host_hdr not in {expected_host, f"localhost:{expected_port}"}:
        return None, "host", None
    if "sec-fetch-dest" in headers and headers["sec-fetch-dest"] != "document":
        return None, "fetch-dest", None

    parsed = urlsplit(parts[1])
    if parsed.path != DEVIN_LOOPBACK_CALLBACK_PATH:
        return None, "not_found" if parsed.path == "/favicon.ico" else "path", None

    query = parse_qs(parsed.query, keep_blank_values=True)
    oauth_err = (query.get("error") or [""])[0].strip()
    if oauth_err:
        err_desc = (query.get("error_description") or [""])[0].strip()
        return None, "oauth_error", (err_desc or oauth_err)

    recv_states = query.get("state", [])
    recv_codes = query.get("code", [])
    if len(recv_states) != 1 or len(recv_codes) != 1:
        return None, "keys", None

    recv_state = recv_states[0]
    recv_code = recv_codes[0].strip()
    if not expected_state or not hmac.compare_digest(recv_state, expected_state):
        return None, "state", None
    if not recv_code or len(recv_code) > 4096:
        return None, "code", None
    return recv_code, "", None


def _render_devin_callback_html(*, ok: bool, title: str, detail: str) -> bytes:
    safe_title = _xml_escape(title)
    safe_detail = _xml_escape(detail)
    icon = "&#10003;" if ok else "&#10005;"
    accent = "#22c55e" if ok else "#ef4444"
    html = (
        "<!doctype html><html><head><meta charset='utf-8'>"
        f"<title>{safe_title}</title>"
        "<style>"
        "body{font:15px/1.6 system-ui,-apple-system,sans-serif;display:grid;place-items:center;"
        "min-height:92vh;margin:0;background:#09090b;color:#f4f4f5;}"
        "main{text-align:center;max-width:440px;padding:32px;border-radius:16px;"
        "background:#18181b;border:1px solid #27272a;}"
        f".badge{{font-size:38px;color:{accent};margin-bottom:8px;}}"
        "h2{margin:0 0 10px;font-size:20px;}p{margin:0;color:#a1a1aa;font-size:14px;}"
        "</style></head><body><main>"
        f"<div class='badge'>{icon}</div><h2>{safe_title}</h2><p>{safe_detail}</p>"
        "</main></body></html>"
    )
    return html.encode("utf-8")


async def _send_http_html(loop: asyncio.AbstractEventLoop, client: socket.socket, status: str, body: bytes) -> None:
    resp = (
        f"HTTP/1.1 {status}\r\n"
        "Content-Type: text/html; charset=utf-8\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Cache-Control: no-store\r\n"
        "Referrer-Policy: no-referrer\r\n"
        "Connection: close\r\n\r\n"
    ).encode("utf-8") + body
    await loop.sock_sendall(client, resp)


async def _finish_devin_pkce_login(login_id: str, code: str) -> Dict[str, Any]:
    entry = _PENDING_DEVIN_LOGINS.get(login_id)
    if not entry:
        raise ValueError("Devin 登录会话不存在或已过期")
    entry["status"] = "exchanging"
    try:
        exchanged = await exchange_devin_cli_pkce_code(
            code=code,
            code_verifier=entry["code_verifier"],
            redirect_uri=entry["redirect_uri"],
        )
        result = await import_devin_credential(
            credential=exchanged["session_token"],
            auth_type_override="browser_oauth",
        )
        entry["status"] = "success"
        entry["account"] = result.get("account")
        entry["synced_models"] = result.get("synced_models", 0)
        entry["error"] = None
        return result
    except Exception as exc:
        logger.warning("[DevinPlugin] 浏览器 PKCE 授权交换失败: %s", exc)
        entry["status"] = "error"
        entry["error"] = str(exc)
        raise


async def _serve_devin_loopback(login_id: str) -> None:
    entry = _PENDING_DEVIN_LOGINS.get(login_id)
    if not entry:
        return
    loop = asyncio.get_running_loop()
    sock = entry.get("sock")
    if not sock:
        return
    deadline = time.monotonic() + DEVIN_LOGIN_TIMEOUT

    try:
        while time.monotonic() < deadline and entry.get("status") == "pending":
            try:
                client, _ = await asyncio.wait_for(loop.sock_accept(sock), timeout=1.0)
            except asyncio.TimeoutError:
                continue
            except OSError:
                return

            try:
                client.setblocking(False)
                peer_ip = client.getpeername()[0]
                raw = await _read_devin_http_head(loop, client)
                code, reason, oauth_err = _validate_devin_loopback_request(
                    raw, entry["port"], entry["state"], peer_ip
                )
                if reason == "not_found":
                    resp_404 = (
                        "HTTP/1.1 404 Not Found\r\n"
                        "Content-Length: 0\r\n"
                        "Connection: close\r\n\r\n"
                    ).encode("utf-8")
                    await loop.sock_sendall(client, resp_404)
                    continue

                if reason == "oauth_error":
                    entry["status"] = "error"
                    entry["error"] = f"Devin 授权未完成: {oauth_err}"
                    body = _render_devin_callback_html(
                        ok=False,
                        title="Devin 授权未完成",
                        detail=entry["error"],
                    )
                    await _send_http_html(loop, client, "200 OK", body)
                    _close_devin_loopback(entry)
                    return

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

                _close_devin_loopback(entry)
                try:
                    res = await _finish_devin_pkce_login(login_id, code)
                    acc_label = str((res.get("account") or {}).get("email") or (res.get("account") or {}).get("name") or "Devin 账号")
                    body = _render_devin_callback_html(
                        ok=True,
                        title="Devin 授权成功",
                        detail=f"{acc_label} 已接入柳如烟算力池，您可以关闭此页面返回应用。",
                    )
                    await _send_http_html(loop, client, "200 OK", body)
                except Exception as exc:
                    body = _render_devin_callback_html(
                        ok=False,
                        title="Devin 授权交换失败",
                        detail=str(exc),
                    )
                    await _send_http_html(loop, client, "200 OK", body)
                return
            except (OSError, asyncio.TimeoutError):
                continue
            finally:
                try:
                    client.close()
                except OSError:
                    pass
    finally:
        if entry.get("status") == "pending":
            entry["status"] = "timeout"
        _close_devin_loopback(entry)


class _DevinImportKeyRequest(BaseModel):
    credential: str = ""
    api_key: str = ""
    label: str = ""


class _DevinImportLocalRequest(BaseModel):
    source: str = "auto"
    label: str = ""


class _DevinExchangeCodeRequest(BaseModel):
    code: str = ""
    label: str = ""


class _DevinCompleteCallbackRequest(BaseModel):
    login_id: str = ""
    callback_input: str = ""


class _DevinPasswordLoginRequest(BaseModel):
    email: str = ""
    password: str = ""
    label: str = ""


class _DevinBatchActionRequest(BaseModel):
    action: str = ""
    account_ids: Optional[List[str]] = None


def register_devin_routes(router: APIRouter) -> None:
    """将 Devin 专属登录/导入/探测路由挂到 compute_accounts router；禁用时不注册。"""
    if not is_devin_enabled():
        return

    @router.get("/devin-plugin/status")
    async def devin_plugin_status():
        sources = detect_local_devin_sources()
        return {
            "ok": True,
            "enabled": is_devin_enabled(),
            "keys_url": DEVIN_KEYS_URL,
            "homepage": DEVIN_HOMEPAGE,
            "show_code_url": build_devin_show_auth_code_url(),
            "browser_login_supported": True,
            **sources,
        }

    @router.post("/devin-plugin/login/start")
    async def devin_login_start():
        now = time.time()
        for stale_id, stale in list(_PENDING_DEVIN_LOGINS.items()):
            if stale.get("status") == "pending" or now - float(stale.get("created_at", 0)) > DEVIN_LOGIN_RETENTION:
                if stale.get("status") == "pending":
                    stale["status"] = "cancelled"
                _close_devin_loopback(stale)
                if now - float(stale.get("created_at", 0)) > DEVIN_LOGIN_RETENTION:
                    _PENDING_DEVIN_LOGINS.pop(stale_id, None)

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind(("127.0.0.1", 0))
            sock.listen(4)
            sock.setblocking(False)
            port = sock.getsockname()[1]
        except OSError as exc:
            sock.close()
            raise HTTPException(status_code=500, detail=f"无法绑定本机回调端口: {exc}") from exc

        redirect_uri = f"http://127.0.0.1:{port}{DEVIN_LOOPBACK_CALLBACK_PATH}"
        auth_params = build_devin_pkce_auth_params(redirect_uri)
        login_id = secrets.token_urlsafe(24)

        _PENDING_DEVIN_LOGINS[login_id] = {
            "state": auth_params["state"],
            "code_verifier": auth_params["code_verifier"],
            "redirect_uri": redirect_uri,
            "status": "pending",
            "error": None,
            "account": None,
            "synced_models": 0,
            "created_at": now,
            "sock": sock,
            "port": port,
        }
        asyncio.create_task(_serve_devin_loopback(login_id))
        return {
            "ok": True,
            "login_id": login_id,
            "auth_url": auth_params["auth_url"],
            "show_code_url": auth_params["show_code_url"],
            "redirect_uri": redirect_uri,
            "expires_in": int(DEVIN_LOGIN_TIMEOUT),
        }

    @router.get("/devin-plugin/login/poll/{login_id}")
    async def devin_login_poll(login_id: str):
        entry = _PENDING_DEVIN_LOGINS.get(login_id)
        if not entry:
            raise HTTPException(status_code=404, detail="登录会话已失效，请重新发起浏览器登录")
        if time.time() - float(entry.get("created_at", 0)) > DEVIN_LOGIN_TIMEOUT and entry.get("status") == "pending":
            entry["status"] = "timeout"
            _close_devin_loopback(entry)
        return {
            "status": entry.get("status"),
            "error": entry.get("error"),
            "account": entry.get("account"),
            "synced_models": entry.get("synced_models", 0),
        }

    @router.post("/devin-plugin/login/cancel/{login_id}")
    async def devin_login_cancel(login_id: str):
        entry = _PENDING_DEVIN_LOGINS.get(login_id)
        if entry:
            if entry.get("status") == "pending":
                entry["status"] = "cancelled"
            _close_devin_loopback(entry)
        return {"ok": True}

    @router.post("/devin-plugin/login/complete-callback")
    async def devin_login_complete_callback(body: _DevinCompleteCallbackRequest):
        entry = _PENDING_DEVIN_LOGINS.get((body.login_id or "").strip())
        if not entry:
            raise HTTPException(status_code=404, detail="登录会话已失效，请重新发起浏览器登录")
        if entry.get("status") not in ("pending", "error"):
            raise HTTPException(status_code=400, detail="当前登录会话已结束，请重新发起")
        code, recv_state = _extract_code_and_state_from_input(body.callback_input)
        if not code:
            raise HTTPException(status_code=400, detail="请粘贴浏览器回调地址（含 code=...）或授权码")
        if recv_state and not hmac.compare_digest(recv_state, str(entry.get("state") or "")):
            raise HTTPException(status_code=400, detail="回调链接与本次登录会话不匹配，请重新发起")
        _close_devin_loopback(entry)
        try:
            return await _finish_devin_pkce_login(body.login_id.strip(), code)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/devin-plugin/exchange-code")
    async def devin_exchange_code(body: _DevinExchangeCodeRequest):
        try:
            exchanged = await exchange_devin_auth_code(body.code)
            auth1 = exchanged.get("auth1_token") or ""
            return await import_devin_credential(
                credential=exchanged["session_token"],
                label=body.label,
                auth_type_override="browser_code",
                refresh_token_override=auth1,
                org_id=exchanged.get("primary_org_id", ""),
                account_id_hint=exchanged.get("account_id", ""),
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/devin-plugin/login/password")
    async def devin_login_password(body: _DevinPasswordLoginRequest):
        try:
            logged_in = await login_devin_with_password(email=body.email, password=body.password)
            return await import_devin_credential(
                credential=logged_in["session_token"],
                label=body.label,
                auth_type_override="auth1_login",
                refresh_token_override=logged_in.get("auth1_token", ""),
                email_hint=logged_in.get("email", body.email),
                org_id=logged_in.get("primary_org_id", ""),
                account_id_hint=logged_in.get("account_id", ""),
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/devin-plugin/import-key")
    async def devin_import_key(body: _DevinImportKeyRequest):
        cred = (body.credential or body.api_key or "").strip()
        try:
            return await import_devin_credential(credential=cred, label=body.label)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/devin-plugin/import-local")
    async def devin_import_local(body: Optional[_DevinImportLocalRequest] = None):
        req = body or _DevinImportLocalRequest()
        try:
            return await import_local_devin_account(source=req.source, label=req.label)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post("/devin-plugin/batch-action")
    async def devin_batch_action(body: _DevinBatchActionRequest):
        try:
            return batch_action_devin_accounts(action=body.action, account_ids=body.account_ids)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
