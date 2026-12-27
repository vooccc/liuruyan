"""确定性敏感凭据清洗器（Phase 0 Secret Guard）。

所有长期记忆持久化入口（MemoryRefinerV2、UserProfileEvolver、save_memory、
project_archive、.lry 公开笔记/记忆）在落盘前统一过此过滤器，避免 API Key、
Token、JWT、私钥、数据库密码等敏感凭据被沉淀进 Markdown / JSONL 并反复注入上下文
或意外提交到 Git。

设计原则：
- 纯正则 + 轻量启发式，零外部依赖、零 LLM 调用、亚毫秒级开销；
- 宁可精准命中真实凭据，避免误伤普通代码标识符与中文文档；
- 命中后原地替换为 `[REDACTED_SECRET]`，保留上下文语义可读性。
"""
from __future__ import annotations

import re
from typing import Any, Tuple

REDACTED_PLACEHOLDER = "[REDACTED_SECRET]"

# 1. 多行 PEM 私钥块
_PEM_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)

# 2. 常见厂商/平台确定性前缀凭据
_KNOWN_PREFIX_PATTERNS = (
    # OpenAI / Anthropic / Stripe / DeepSeek / Moonshot / xAI 等 sk-* 密钥
    re.compile(r"\bsk-(?:proj-|ant-|live-|test-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}\b"),
    # GitHub Classic / Fine-grained PAT
    re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b"),
    # GitLab Personal Access Token
    re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b"),
    # Google / Firebase API Key
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"),
    # AWS Access Key ID
    re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    # Slack Bot/User/App Token
    re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{16,}\b"),
    # 3 段式 JWT（header.payload.signature）
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"),
    # 带凭据的数据库连接串 user:pass@host（仅隐藏密码部分）
)

# 3. Authorization Bearer <token>
_BEARER_TOKEN_RE = re.compile(r"(?i)(\bBearer\s+)([A-Za-z0-9._~+/=-]{20,})")

# 4. 数据库 / Redis / AMQP URL 中的密码段：scheme://user:password@host
_CONN_URL_PASS_RE = re.compile(
    r"(?i)(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps)://[^/\s:@]{1,64}:)([^/\s@]{8,})(@)"
)

# 5. 内联凭据赋值：api_key = "...", password: "...", client_secret=...
_ASSIGNMENT_RE = re.compile(
    r"""(?i)(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|db[_-]?password|database[_-]?password|password|passwd|token)\s*[:=]\s*["']?)([A-Za-z0-9_+/.~=-]{16,})(["']?)"""
)

_PLACEHOLDER_HINTS = (
    "your_",
    "your-",
    "example",
    "placeholder",
    "redacted",
    "changeme",
    "dummy",
    "replace_me",
    "replace-me",
    "xxxx",
    "****",
)


def _looks_like_real_secret_value(val: str) -> bool:
    """区分真实高熵凭据与普通代码标识符/占位符。"""
    low = val.lower()
    if any(hint in low for hint in _PLACEHOLDER_HINTS):
        return False
    if val == REDACTED_PLACEHOLDER:
        return False
    # 纯小写字母+下划线的标识符（如 default_api_key_name）多为代码变量名，放行
    if re.fullmatch(r"[a-z_]+", val):
        return False
    # 含数字、大小写混合或特殊字符（- / + . =），视作真实凭据
    has_digit = any(ch.isdigit() for ch in val)
    has_upper = any(ch.isupper() for ch in val)
    has_lower = any(ch.islower() for ch in val)
    has_sym = any(ch in "-/+._=~" for ch in val)
    return has_digit or (has_upper and has_lower) or (has_sym and len(val) >= 20)


def redact_secrets(text: str) -> Tuple[str, int]:
    """清洗文本中的敏感凭据，返回 `(清洗后文本, 脱敏次数)`。"""
    if not text or not isinstance(text, str):
        return text if isinstance(text, str) else "", 0

    total = 0
    out = text

    out, n = _PEM_PRIVATE_KEY_RE.subn(REDACTED_PLACEHOLDER, out)
    total += n

    for pattern in _KNOWN_PREFIX_PATTERNS:
        out, n = pattern.subn(REDACTED_PLACEHOLDER, out)
        total += n

    def _replace_bearer(m: re.Match) -> str:
        nonlocal total
        val = m.group(2)
        if not _looks_like_real_secret_value(val):
            return m.group(0)
        total += 1
        return f"{m.group(1)}{REDACTED_PLACEHOLDER}"

    out = _BEARER_TOKEN_RE.sub(_replace_bearer, out)

    def _replace_conn_url(m: re.Match) -> str:
        nonlocal total
        val = m.group(2)
        if val == REDACTED_PLACEHOLDER or any(h in val.lower() for h in _PLACEHOLDER_HINTS):
            return m.group(0)
        total += 1
        return f"{m.group(1)}{REDACTED_PLACEHOLDER}{m.group(3)}"

    out = _CONN_URL_PASS_RE.sub(_replace_conn_url, out)

    def _replace_assignment(m: re.Match) -> str:
        nonlocal total
        val = m.group(2)
        if not _looks_like_real_secret_value(val):
            return m.group(0)
        total += 1
        return f"{m.group(1)}{REDACTED_PLACEHOLDER}{m.group(3)}"

    out = _ASSIGNMENT_RE.sub(_replace_assignment, out)
    return out, total


def scrub_text(text: str | None) -> str:
    """便捷封装：清洗敏感凭据，None 返回空串。"""
    if not text:
        return ""
    cleaned, _ = redact_secrets(str(text))
    return cleaned


def redact_dict(obj: Any) -> Tuple[Any, int]:
    """递归清洗 dict / list 中的所有字符串字段（返回新对象，不原地修改入参）。"""
    if isinstance(obj, str):
        return redact_secrets(obj)
    if isinstance(obj, list):
        total = 0
        new_list = []
        for item in obj:
            cleaned, n = redact_dict(item)
            total += n
            new_list.append(cleaned)
        return new_list, total
    if isinstance(obj, dict):
        total = 0
        new_dict = {}
        for k, v in obj.items():
            cleaned, n = redact_dict(v)
            total += n
            new_dict[k] = cleaned
        return new_dict, total
    return obj, 0
