"""
记忆管理器 v3 — 支持多智能体隔离的记忆系统 + 记忆温度
每个智能体拥有独立的 MEMORY.md、日记目录和对话历史

v2: 基于 Claude Code 记忆系统源码分析改造
- 分层预算制：人格核心(必加载) + 记忆索引(截断加载) + 日记详情(按需选择)
- Token 估算：中英文混合计算
- MEMORY.md 硬限制：200行/25KB（来自 Claude Code 生产验证）
- 对话历史压缩：超阈值自动摘要

v3: 新增记忆温度系统
- 🔥燃烧: 反复想起的执念，始终加载
- 🌡️温热: 带情感的记忆，优先加载
- ❄️冷存: 事实记录，按需加载
- 温度自动衰减（燃→温→冷），重要标记可锁定
"""
import os
import json
import logging
import math
import re
import time

from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Optional, List, Dict, Any, Tuple

from .memory_provider import BaseMemoryProvider, build_file_memory_provider

logger = logging.getLogger(__name__)


# ===== 从 Claude Code 移植的常量 =====
# 来源: memdir.ts 第35-38行
MAX_ENTRYPOINT_LINES = 200      # MEMORY.md 最大行数
MAX_ENTRYPOINT_BYTES = 25_000   # MEMORY.md 最大字节数

# 来源: autoCompact.ts 第62-65行（适配我们的上下文窗口）
CONVERSATION_WARNING_TOKENS = 30_000   # 对话历史超过此值发出警告
CONVERSATION_MAX_TOKENS = 50_000       # 对话历史硬上限，超过则触发压缩
CONVERSATION_KEEP_RECENT_WARNING = 40
CONVERSATION_KEEP_RECENT_OVERFLOW = 20
CONVERSATION_SUMMARY_SOURCE_TOKEN_LIMIT = 12_000
CONVERSATION_SUMMARY_MAX_LINES = 120


@dataclass(frozen=True)
class ConversationCompressionResult:
    """一次上下文压缩的结构化结果，供检查点持久化使用。"""

    history: List[Dict[str, Any]]
    summary_data: Optional[Dict[str, Any]] = None
    summary_note: Optional[Dict[str, str]] = None
    covered_non_system_count: int = 0
    recent_non_system_count: int = 0
    used_fallback: bool = False


# ── 安全上限封顶配置（按窗口分级 + 支持配置覆盖）─────────
# 防止 1M/2M 超长上下文无上限线性放大至 70~80 万 token 导致网关 TPM 熔断、
# 首字延迟暴增（TTFT > 30s）以及本地代理连接解密校验错误（如 bad record MAC）。
# - 小模型（32k/128k/200k）：按 70% / 80% 动态收缩，并在 70k / 85k 封顶；
# - 中大窗口（250k~499k，如 262k/400k）：100k / 120k；
# - 超大窗口（>= 500k，如 500k/1M/1.05M）：175k / 200k（兼顾长窗口续航与代理稳健性）。
DEFAULT_MAX_SAFE_COMPACT_WARNING = 70_000
DEFAULT_MAX_SAFE_COMPACT_OVERFLOW = 85_000
DEFAULT_MEDIUM_SAFE_COMPACT_WARNING = 100_000
DEFAULT_MEDIUM_SAFE_COMPACT_OVERFLOW = 120_000
DEFAULT_LARGE_SAFE_COMPACT_WARNING = 175_000
DEFAULT_LARGE_SAFE_COMPACT_OVERFLOW = 200_000


def _read_configured_compact_ceiling() -> Optional[int]:
    """读取环境变量覆盖的上下文压缩上限（LIURUYAN_MAX_COMPACT_THRESHOLD）。"""
    env_val = (os.getenv("LIURUYAN_MAX_COMPACT_THRESHOLD") or "").strip()
    if env_val.isdigit() and int(env_val) > 0:
        return int(env_val)
    return None


def resolve_conversation_thresholds(
    context_length: Optional[int] = None,
    max_ceiling: Optional[int] = None,
) -> Tuple[int, int]:
    """按当前模型窗口计算自动压缩阈值；兼顾小模型自适应与大模型分级安全封顶。"""
    if isinstance(context_length, int) and context_length > 0:
        ceiling = max_ceiling if (isinstance(max_ceiling, int) and max_ceiling > 0) else _read_configured_compact_ceiling()
        if ceiling is not None:
            ratio = (
                DEFAULT_MAX_SAFE_COMPACT_WARNING / DEFAULT_MAX_SAFE_COMPACT_OVERFLOW
                if ceiling <= DEFAULT_MAX_SAFE_COMPACT_OVERFLOW
                else 0.875
            )
            warning_ceiling = int(ceiling * ratio)
        elif context_length >= 500_000:
            ceiling = DEFAULT_LARGE_SAFE_COMPACT_OVERFLOW
            warning_ceiling = DEFAULT_LARGE_SAFE_COMPACT_WARNING
        elif context_length >= 250_000:
            ceiling = DEFAULT_MEDIUM_SAFE_COMPACT_OVERFLOW
            warning_ceiling = DEFAULT_MEDIUM_SAFE_COMPACT_WARNING
        else:
            ceiling = DEFAULT_MAX_SAFE_COMPACT_OVERFLOW
            warning_ceiling = DEFAULT_MAX_SAFE_COMPACT_WARNING

        warning = min(int(context_length * 0.70), warning_ceiling)
        overflow = min(int(context_length * 0.80), ceiling)
        return warning, overflow
    return CONVERSATION_WARNING_TOKENS, CONVERSATION_MAX_TOKENS


def resolve_keep_recent_token_budget(overflow_threshold: Optional[int] = None) -> int:
    """按当前压缩上限动态缩放保留近期窗口的 token 预算（默认 25k，200k 档放宽至 40k）。"""
    if isinstance(overflow_threshold, int) and overflow_threshold > 100_000:
        return min(50_000, max(CONVERSATION_KEEP_RECENT_TOKEN_BUDGET, int(overflow_threshold * 0.20)))
    return CONVERSATION_KEEP_RECENT_TOKEN_BUDGET

# ── fix②（2026-06-09，压缩改 token 维度）─────────────────────────────
# 体检（_context_audit.py）坐实根因②：压缩"保留最近 N 条"是纯条数闸，若这
# N 条里混着几条 4~7 万 token 的 tool_result，压完仍 >> 窗口。这里给"最近
# 窗口"加 token 预算双闸：先按条数上限取，再按 token 预算回退条数，但不低于
# 地板，保证至少留住最新几轮上下文（也对齐 slim 的 protect_recent 语义）。
CONVERSATION_KEEP_RECENT_TOKEN_BUDGET = 25_000
CONVERSATION_KEEP_RECENT_MIN = 4

# ── 历史工具结果瘦身与微压缩（Microcompact）───────────────────────────
# 阶梯式微压缩（Microcompact）体系：
# - 阶梯 1（最近 protect_recent 条消息，默认 4 条）：完全保留原文，供模型当轮精准行动；
# - 阶梯 2（过渡期 intermediate_recent 条消息，默认 10 条）：单条截断至 1,200 token，采用首尾对称保留（头看命令，尾看堆栈）；
# - 阶梯 3（更久远历史，超过 10 条以前）：彻底清空长输出与脱水代码入参，释放 95% 以上的历史垃圾 token（单条 < 30 token）！
HISTORY_SLIM_PROTECT_RECENT = 4
HISTORY_SLIM_INTERMEDIATE_RECENT = 10
HISTORY_TOOL_RESULT_MAX_TOKENS = 1_200
HISTORY_TIER2_MESSAGE_MAX_TOKENS = 8_000
HISTORY_TIER2_TOOL_USE_MESSAGE_MAX_TOKENS = 6_000
HISTORY_TIER1_GIANT_MESSAGE_MAX_TOKENS = 40_000
HISTORY_MICROCOMPACT_MIN_SAVINGS = 100  # 本身小于 100 token 的微型输出不处理，避免越清空越长
HISTORY_TOOL_RESULT_CLEARED_MARKER = (
    "[历史工具输出已清空：调用已成功执行，详细结果已在本地 transcript 归档。]"
)

# 分层预算配置（单位: token）
# 注：v4 已废除 diary / special_files 注入（逐字层归 transcript.jsonl，跨会话归 v5 命名空间或 MEMORY.md）
MEMORY_BUDGET = {
    "identity_always": {
        # 三层人格架构：GENOME(0) → IDENTITY → SOUL(1) → PERSONALITY → REFLECTIONS(2) → USER
        "files": ["GENOME.md", "IDENTITY.md", "SOUL.md", "PERSONALITY.md", "REFLECTIONS.md", "USER.md"],
        "max_tokens": 4000,
        "selectable": False,
    },
    "memory_core": {
        "files": ["MEMORY.md"],
        "max_tokens": 2000,
        "selectable": False,
    },
}

# ===== 记忆温度系统 =====
# 温度级别定义（数值越大越"热"，加载优先级越高）
TEMP_BURNING = 3   # 🔥 燃烧 — 始终加载，不可衰减
TEMP_WARM = 2      # 🌡️ 温热 — 优先加载
TEMP_COLD = 1      # ❄️ 冷存 — 按需加载

# 温度标记正则：匹配行首或行尾的 <!-- temp:XX --> 标记
TEMP_TAG_PATTERN = re.compile(r'<!--\s*temp:\s*(burning|warm|cold|🔥|🌡️|❄️)\s*-->')

# 温度标记映射（支持 emoji 和文字两种写法）
TEMP_MAP = {
    "burning": TEMP_BURNING, "🔥": TEMP_BURNING,
    "warm": TEMP_WARM, "🌡️": TEMP_WARM,
    "cold": TEMP_COLD, "❄️": TEMP_COLD,
}

# 衰减周期：多少天后温度自动降一级
TEMP_DECAY_DAYS = 14

# 衰减扫描的最小间隔（秒）—— 防止频繁调用导致重复扫描
# 用独立的 _last_decay_ts 计时，不能用文件 mtime（save_to_memory 会频繁刷新 mtime 造成永久死锁）
TEMP_DECAY_MIN_INTERVAL_SEC = 3600

# 锁定标记：带此标记的记忆不参与衰减
TEMP_LOCKED = re.compile(r'<!--\s*locked\s*-->')

# 条目日期标题：### [YYYY-MM-DD] ... —— 用于温度衰减的"陈旧度"判定
ENTRY_DATE_PATTERN = re.compile(r'^###\s*\[(\d{4}-\d{2}-\d{2})\]')

# 在温度标签下方多少行内寻找日期标题（refiner 当前格式：标签紧跟空行 + ### [日期]）
TEMP_DATE_LOOKAHEAD = 5


def _find_entry_date(lines: List[str], start_idx: int) -> "datetime | None":
    """在 lines[start_idx+1 : start_idx+1+TEMP_DATE_LOOKAHEAD] 范围内寻找
    `### [YYYY-MM-DD]` 标题并解析出 datetime。

    找不到（或日期解析失败）→ 返回 None，调用方按"保守不衰减"处理。
    """
    end = min(len(lines), start_idx + 1 + TEMP_DATE_LOOKAHEAD)
    for j in range(start_idx + 1, end):
        m = ENTRY_DATE_PATTERN.match(lines[j])
        if not m:
            continue
        try:
            return datetime.strptime(m.group(1), "%Y-%m-%d")
        except ValueError:
            return None
    return None


def parse_line_temperature(line: str) -> int:
    """解析单行的记忆温度
    
    Returns:
        TEMP_BURNING / TEMP_WARM / TEMP_COLD (默认冷存)
    """
    match = TEMP_TAG_PATTERN.search(line)
    if match:
        temp_str = match.group(1).lower()
        return TEMP_MAP.get(temp_str, TEMP_COLD)
    return TEMP_COLD


def is_locked(line: str) -> bool:
    """检查该行是否被锁定（不受衰减影响）"""
    return bool(TEMP_LOCKED.search(line))


def parse_memory_blocks(content: str) -> Tuple[List[str], List[Tuple[int, str]]]:
    """按条目块解析 legacy MEMORY.md，避免旧版逐行排序拆散 `<!-- temp:xx -->` 与正文。

    支持两种书写形式：
    1. 块级条目：`<!-- temp:warm -->` 独占一行，紧随 `### [YYYY-MM-DD] ...` + 正文直至 `---` 或下一条目；
    2. 单行条目：`<!-- temp:burning -->- 重要事实` 或普通 `- ...` 列表项。

    Returns:
        (header_lines, [(temperature, block_text), ...])
    """
    if not content:
        return [], []

    lines = content.split("\n")
    header_lines: List[str] = []
    blocks: List[Tuple[int, str]] = []

    i = 0
    n = len(lines)
    # 头部标题（# / ##）在第一条实质条目之前保留在最前
    while i < n:
        stripped = lines[i].strip()
        if not stripped or (stripped.startswith("#") and not stripped.startswith("###")):
            header_lines.append(lines[i])
            i += 1
        else:
            break

    while i < n:
        raw = lines[i]
        stripped = raw.strip()
        if not stripped:
            i += 1
            continue

        # 顶层 / 二级分区标题保留为独立结构块（跟随之前或单独归位）
        if stripped.startswith("# ") or stripped.startswith("## "):
            header_lines.append(raw)
            i += 1
            continue

        # 情况 1：温度标签独占一行 → 吞入整个后续 ### 条目块直到 --- 或下一个温度标签 / ### / ##
        has_temp = bool(TEMP_TAG_PATTERN.search(raw))
        tag_only = has_temp and TEMP_TAG_PATTERN.sub("", stripped).strip() == ""
        if tag_only:
            temp = parse_line_temperature(raw)
            chunk = [raw]
            i += 1
            while i < n:
                nxt = lines[i]
                nxt_s = nxt.strip()
                if nxt_s == "---":
                    chunk.append(nxt)
                    i += 1
                    break
                if (
                    nxt_s.startswith("## ")
                    or nxt_s.startswith("# ")
                    or (TEMP_TAG_PATTERN.search(nxt) and len(chunk) > 1)
                    or (nxt_s.startswith("### ") and any(c.strip().startswith("### ") for c in chunk))
                ):
                    break
                chunk.append(nxt)
                i += 1
            blocks.append((temp, "\n".join(chunk).strip()))
            continue

        # 情况 2：### 标题开头的多行块（未带前置标签 → 默认 cold，除非标题行自身含标签）
        if stripped.startswith("### "):
            temp = parse_line_temperature(raw)
            chunk = [raw]
            i += 1
            while i < n:
                nxt = lines[i]
                nxt_s = nxt.strip()
                if nxt_s == "---":
                    chunk.append(nxt)
                    i += 1
                    break
                if (
                    nxt_s.startswith("### ")
                    or nxt_s.startswith("## ")
                    or nxt_s.startswith("# ")
                    or TEMP_TAG_PATTERN.search(nxt)
                ):
                    break
                chunk.append(nxt)
                i += 1
            blocks.append((temp, "\n".join(chunk).strip()))
            continue

        # 情况 3：单行条目（含行内 temp 标记或普通列表项）
        if stripped == "---":
            i += 1
            continue
        blocks.append((parse_line_temperature(raw), raw))
        i += 1

    return header_lines, blocks


def sort_memory_by_temperature(content: str) -> str:
    """按条目块温度降序重排 legacy MEMORY.md，保持每条记忆的标题/标签/正文完整不拆散。"""
    if not content:
        return ""
    header_lines, blocks = parse_memory_blocks(content)
    # Python sort 稳定：同温度内保持原相对顺序
    blocks.sort(key=lambda item: item[0], reverse=True)
    header_text = "\n".join(header_lines).strip()
    body_text = "\n\n".join(block for _, block in blocks if block.strip())
    if header_text and body_text:
        return header_text + "\n\n" + body_text
    return header_text or body_text


def classify_memory_lines(content: str) -> List[Tuple[int, str]]:
    """兼容旧接口：按条目块归类温度并展开为 [(temperature, line), ...]，按温度降序排列。"""
    if not content:
        return []
    _, blocks = parse_memory_blocks(content)
    blocks.sort(key=lambda item: item[0], reverse=True)
    classified: List[Tuple[int, str]] = []
    for temp, block in blocks:
        for line in block.split("\n"):
            if line.strip():
                classified.append((temp, line))
    return classified


def apply_temp_decay(content: str) -> Tuple[str, int]:
    """应用温度衰减逻辑
    
    规则：
    - 🔥燃烧 → 不衰减（除非手动降级）
    - 🌡️温热 → 超过 TEMP_DECAY_DAYS 天未更新且未锁定的 → 降到❄️
    - ❄️冷存 → 保持不变
    
    Returns:
        (衰减后的内容, 变更的行数)
    """
    if not content:
        return content, 0
    
    lines = content.split("\n")
    changed = 0
    now = datetime.now()
    cutoff = timedelta(days=TEMP_DECAY_DAYS)
    
    for i, line in enumerate(lines):
        temp = parse_line_temperature(line)
        
        if temp != TEMP_WARM:
            continue  # burning / cold 都不处理
        if is_locked(line):
            continue  # 锁定的不衰减
        
        match = TEMP_TAG_PATTERN.search(line)
        if not match:
            continue
        
        entry_date = _find_entry_date(lines, i)
        if entry_date is None:
            # 找不到日期：保守不动，避免把无日期块一刀切凉
            continue
        if (now - entry_date) < cutoff:
            continue  # 还没冷透
        
        old_tag = match.group(0)
        new_tag = "<!-- temp:cold -->"
        lines[i] = line.replace(old_tag, new_tag, 1)
        changed += 1
    
    return "\n".join(lines), changed


_HAN_RE = re.compile(r"[\u4e00-\u9fff]")


def estimate_tokens(text: str) -> int:
    """估算文本的 token 数（中英文混合）

    移植自 Claude Code microCompact.ts 的 roughTokenCountEstimation
    英文 ~4 chars/token, 中文 ~1.5-2 chars/token
    加 4/3 padding 做保守估计
    """
    if not text:
        return 0
    total = len(text)
    if text.isascii():
        return int((total / 4) * 4 / 3)
    chinese_chars = len(_HAN_RE.findall(text))
    other_chars = total - chinese_chars
    raw = chinese_chars / 1.5 + other_chars / 4
    return int(raw * 4 / 3)


def truncate_entrypoint(content: str) -> Tuple[str, bool]:
    """截断 MEMORY.md 到安全范围

    移植自 Claude Code memdir.ts truncateEntrypointContent()
    先按行数截断，再按字节数截断

    Returns:
        (截断后内容, 是否被截断)
    """
    if not content:
        return content, False

    lines = content.strip().split('\n')
    was_line_truncated = len(lines) > MAX_ENTRYPOINT_LINES
    was_byte_truncated = len(content.encode('utf-8')) > MAX_ENTRYPOINT_BYTES

    if was_line_truncated:
        content = '\n'.join(lines[:MAX_ENTRYPOINT_LINES])

    # 按字节截断（在行边界处切割）
    content_bytes = content.encode('utf-8')
    if len(content_bytes) > MAX_ENTRYPOINT_BYTES:
        cut_at = content_bytes.rfind(b'\n', 0, MAX_ENTRYPOINT_BYTES)
        if cut_at > 0:
            content = content_bytes[:cut_at].decode('utf-8', errors='ignore')
        else:
            content = content_bytes[:MAX_ENTRYPOINT_BYTES].decode('utf-8', errors='ignore')

    if was_line_truncated or was_byte_truncated:
        content += "\n\n> ⚠️ MEMORY.md 已截断至安全范围，部分内容未加载。"

    return content, was_line_truncated or was_byte_truncated


def truncate_to_tokens(content: str, max_tokens: int) -> str:
    """将内容截断到指定 token 预算内

    按行切割，保留前面的内容（通常前面是索引和核心信息）
    """
    if not content:
        return content

    if estimate_tokens(content) <= max_tokens:
        return content

    lines = content.split('\n')
    result_lines = []
    current_tokens = 0

    for line in lines:
        line_tokens = estimate_tokens(line)
        if current_tokens + line_tokens > max_tokens:
            break
        result_lines.append(line)
        current_tokens += line_tokens

    result = '\n'.join(result_lines)
    if len(result_lines) < len(lines):
        result += f"\n\n> ⚠️ 内容已截断（预算 {max_tokens} tokens，实际约 {current_tokens} tokens）"

    return result


def _slim_tool_result_text(text: str, max_tokens: int) -> str:
    """把单条 tool_result 文本截到 token 上限，采用首尾对称保留（Head + Tail）算法。

    - 头部（约 25~30%）：保留启动命令、参数与环境初始信息；
    - 中间折叠：提示省略行数与原始 token 量，注明完整输出在 transcript，可用 session_search 召回；
    - 尾部（约 70~75%）：保留关键报错堆栈、异常类型、失败断言与退出状态码。
    """
    if not text:
        return text
    original_tokens = estimate_tokens(text)
    if original_tokens <= max_tokens:
        return text

    def _char_slice_fallback() -> str:
        char_budget = max(120, max_tokens * 3)
        head_chars = max(30, int(char_budget * 0.25))
        tail_chars = max(50, char_budget - head_chars)
        marker = (
            f"\n\n[历史工具结果已瘦身：原约 {original_tokens} tokens，"
            f"仅保留首尾 ~{max_tokens} tokens。完整内容在 transcript 里，"
            f"需要时用 session_search 召回。]\n\n"
        )
        if len(text) > head_chars + tail_chars + len(marker):
            return text[:head_chars] + marker + text[-tail_chars:]
        return text

    lines = text.split('\n')
    if len(lines) <= 2:
        return _char_slice_fallback()

    # 预留 marker 预算
    marker_estimate_tokens = 50
    body_budget = max(50, max_tokens - marker_estimate_tokens)
    head_budget = max(20, int(body_budget * 0.30))

    # 1. 抓取头部行
    head_lines: List[str] = []
    head_used = 0
    for line in lines:
        lt = estimate_tokens(line) + 1
        if head_used + lt > head_budget and head_lines:
            break
        head_lines.append(line)
        head_used += lt

    head_end_idx = len(head_lines)

    # 2. 抓取尾部行
    tail_budget = max(30, body_budget - head_used)
    tail_lines: List[str] = []
    tail_used = 0
    for line in reversed(lines[head_end_idx:]):
        lt = estimate_tokens(line) + 1
        if tail_used + lt > tail_budget and tail_lines:
            break
        tail_lines.append(line)
        tail_used += lt
    tail_lines.reverse()

    omitted_lines = max(0, len(lines) - len(head_lines) - len(tail_lines))
    marker = (
        f"\n\n[... 历史工具结果已瘦身：中间 {omitted_lines} 行已折叠（原约 {original_tokens} tokens，"
        f"保留首尾 ~{max_tokens} tokens）。完整内容在 transcript 里，"
        f"需要时用 session_search 召回。...]\n\n"
    )

    result = '\n'.join(head_lines) + marker + '\n'.join(tail_lines)
    if estimate_tokens(result) > max_tokens:
        return _char_slice_fallback()
    return result


def _microcompact_tool_result_text(
    text: str,
    tier: int,  # 1: protect, 2: intermediate slim, 3: microcompact clear
    max_tokens: int = HISTORY_TOOL_RESULT_MAX_TOKENS,
) -> str:
    """按生命周期阶梯对工具输出做分级压缩或清空。"""
    if not text:
        return text
    if tier == 1:
        return text

    tokens = estimate_tokens(text)
    if tier == 3:
        # 久远历史：若输出本身很短（如 "OK", "created", 状态码等），清空反而增加体积，保留原文
        if tokens <= HISTORY_MICROCOMPACT_MIN_SAVINGS:
            return text
        return HISTORY_TOOL_RESULT_CLEARED_MARKER

    # Tier 2: 过渡期按 token 截断
    if tokens <= max_tokens:
        return text
    return _slim_tool_result_text(text, max_tokens)


def _slim_tool_use_input(inp: Any) -> Any:
    """在 Tier 3（深层历史）中对 assistant 的 tool_use 参数做脱水。

    保留核心语义（如 path, file_path, command, query 等关键检索/定位标识），
    对 edit/write_to_file/patch 等工具携带的巨大代码正文（new_string/content 等）脱水，
    消除长会话中成千上万行陈旧代码参数对上下文的无效挤占。
    """
    if not isinstance(inp, dict):
        return inp

    code_payload_keys = {
        "ReplacementContent", "TargetContent", "CodeContent", "replacement",
        "old_string", "new_string", "content", "file_text", "patch", "diff",
        "replacement_chunks", "ReplacementChunks", "edits", "Edits",
    }
    preserved_keys = {
        "path", "TargetFile", "file_path", "command", "CommandLine",
        "query", "Query", "SearchPath", "shell", "Action", "TaskId",
        "toolAction", "toolSummary", "StartLine", "EndLine", "offset", "limit",
    }

    modified = False
    new_inp = dict(inp)
    for k, v in inp.items():
        if k in preserved_keys:
            continue
        if k in code_payload_keys:
            if isinstance(v, str) and len(v) > 120:
                new_inp[k] = f"[code omitted: original {len(v)} chars]"
                modified = True
            elif isinstance(v, (list, dict)):
                if k in ("edits", "Edits") and isinstance(v, list):
                    try:
                        raw_len = len(json.dumps(v, ensure_ascii=False))
                    except Exception:
                        raw_len = 999
                    if raw_len > 120:
                        new_inp[k] = f"[edits omitted: {len(v)} items, original {raw_len} chars]"
                        modified = True
                else:
                    new_inp[k] = "[chunk details omitted]"
                    modified = True
        elif isinstance(v, str) and len(v) > 300:
            new_inp[k] = f"[omitted: original {len(v)} chars]"
            modified = True

    return new_inp if modified else inp


def _estimate_tool_use_payload_tokens(entry: Dict[str, Any]) -> int:
    """估算 assistant 消息中 tool_use / tool_calls 参数占用的 token 数。"""
    total = 0
    content = entry.get("content")
    if isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                inp = block.get("input")
                if isinstance(inp, str):
                    total += estimate_tokens(inp)
                elif isinstance(inp, dict):
                    for v in inp.values():
                        total += estimate_tokens(v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))
    tool_calls = entry.get("tool_calls")
    if isinstance(tool_calls, list):
        for call in tool_calls:
            if isinstance(call, dict) and isinstance(call.get("function"), dict):
                raw_args = call["function"].get("arguments")
                if isinstance(raw_args, str):
                    total += estimate_tokens(raw_args)
    return total


def _estimate_user_tool_result_tokens(entry: Dict[str, Any]) -> int:
    """估算 user 消息中 tool_result 块占用的文本 token 数。"""
    content = entry.get("content")
    if not isinstance(content, list):
        return 0
    total = 0
    for block in content:
        if not isinstance(block, dict) or block.get("type") != "tool_result":
            continue
        tr = block.get("content", "")
        if isinstance(tr, str):
            total += estimate_tokens(tr)
        elif isinstance(tr, list):
            for inner in tr:
                if isinstance(inner, dict) and inner.get("type") == "text" and isinstance(inner.get("text"), str):
                    total += estimate_tokens(inner["text"])
    return total


def _slim_assistant_tool_use_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
    """对 assistant 消息中的 tool_use / tool_calls 大代码参数做脱水；无改动时原样返回。"""
    content = entry.get("content")
    if isinstance(content, list):
        new_blocks = None
        for b_idx, block in enumerate(content):
            if isinstance(block, dict) and block.get("type") == "tool_use":
                inp = block.get("input")
                slimmed_inp = _slim_tool_use_input(inp)
                if slimmed_inp is not inp and slimmed_inp != inp:
                    if new_blocks is None:
                        new_blocks = list(content)
                    new_blocks[b_idx] = {**block, "input": slimmed_inp}
        if new_blocks is not None:
            return {**entry, "content": new_blocks}

    tool_calls = entry.get("tool_calls")
    if isinstance(tool_calls, list):
        new_calls = None
        for c_idx, call in enumerate(tool_calls):
            if isinstance(call, dict) and isinstance(call.get("function"), dict):
                fn = call["function"]
                raw_args = fn.get("arguments")
                if isinstance(raw_args, str) and len(raw_args) > 120:
                    try:
                        parsed = json.loads(raw_args)
                        if isinstance(parsed, dict):
                            slimmed = _slim_tool_use_input(parsed)
                            if slimmed != parsed:
                                if new_calls is None:
                                    new_calls = list(tool_calls)
                                new_fn = {**fn, "arguments": json.dumps(slimmed, ensure_ascii=False)}
                                new_calls[c_idx] = {**call, "function": new_fn}
                    except Exception:
                        pass
        if new_calls is not None:
            return {**entry, "tool_calls": new_calls}

    return entry


def _apply_tier_to_user_blocks(
    content: List[Any],
    block_budgets: Dict[int, Tuple[int, int]],
) -> Optional[List[Any]]:
    """按 block 级 (tier, max_tokens) 预算对 user content 列表中的 tool_result 做瘦身。"""
    new_blocks: Optional[List[Any]] = None
    for b_idx, (b_tier, b_limit) in block_budgets.items():
        block = content[b_idx]
        tr = block.get("content", "")
        if isinstance(tr, str):
            slimmed = _microcompact_tool_result_text(tr, b_tier, b_limit)
            if slimmed is not tr and slimmed != tr:
                if new_blocks is None:
                    new_blocks = list(content)
                new_blocks[b_idx] = {**block, "content": slimmed}
        elif isinstance(tr, list):
            inner_new = None
            for i_idx, inner in enumerate(tr):
                if (
                    isinstance(inner, dict)
                    and inner.get("type") == "text"
                    and isinstance(inner.get("text"), str)
                ):
                    slimmed = _microcompact_tool_result_text(inner["text"], b_tier, b_limit)
                    if slimmed != inner["text"]:
                        if inner_new is None:
                            inner_new = list(tr)
                        inner_new[i_idx] = {**inner, "text": slimmed}
            if inner_new is not None:
                if new_blocks is None:
                    new_blocks = list(content)
                new_blocks[b_idx] = {**block, "content": inner_new}
    return new_blocks


def _slim_user_tool_result_entry(
    entry: Dict[str, Any],
    tier: int,
    max_result_tokens: int,
    max_message_tokens: int,
) -> Dict[str, Any]:
    """对 user content=list[tool_result] 做单块 + 整条消息总预算双重控制。"""
    content = entry.get("content")
    if not isinstance(content, list):
        return entry

    tr_indices = [
        b_idx
        for b_idx, block in enumerate(content)
        if isinstance(block, dict) and block.get("type") == "tool_result"
    ]
    if not tr_indices:
        return entry

    first_pass_budgets = {b_idx: (tier, max_result_tokens) for b_idx in tr_indices}
    new_blocks = _apply_tier_to_user_blocks(content, first_pass_budgets)
    candidate = {**entry, "content": new_blocks} if new_blocks is not None else entry

    # 多并发工具包（如单条消息含 30~111 个 tool_result）：即使单块截到 1200 tokens，
    # 整条仍可达数万~十余万 tokens。Tier 2 / Tier 1 巨载荷保护下必须再受整条消息总预算约束。
    if tier != 3 and max_message_tokens > 0 and len(tr_indices) > 1:
        total_after = _estimate_user_tool_result_tokens(candidate)
        if total_after > max_message_tokens:
            per_block = max_message_tokens // len(tr_indices)
            if per_block >= 250:
                second_budgets = {
                    b_idx: (2, min(max_result_tokens, per_block))
                    for b_idx in tr_indices
                }
            else:
                # 极多并发块：保留靠后若干块的首尾摘要，更早块走 Tier 3 紧凑归档标记
                marker_cost = 35
                tail_budget_each = 400
                tail_keep = max(
                    1,
                    (max_message_tokens - len(tr_indices) * marker_cost) // tail_budget_each,
                )
                cutoff = max(0, len(tr_indices) - tail_keep)
                second_budgets = {
                    b_idx: (3, max_result_tokens) if pos < cutoff else (2, min(max_result_tokens, tail_budget_each))
                    for pos, b_idx in enumerate(tr_indices)
                }
            tightened_blocks = _apply_tier_to_user_blocks(content, second_budgets)
            if tightened_blocks is not None:
                return {**entry, "content": tightened_blocks}

    return candidate


def slim_history_tool_results(
    history: List[Dict[str, Any]],
    max_result_tokens: int = HISTORY_TOOL_RESULT_MAX_TOKENS,
    protect_recent: int = HISTORY_SLIM_PROTECT_RECENT,
    intermediate_recent: int = HISTORY_SLIM_INTERMEDIATE_RECENT,
    max_tier2_message_tokens: int = HISTORY_TIER2_MESSAGE_MAX_TOKENS,
    max_tier2_tool_use_tokens: int = HISTORY_TIER2_TOOL_USE_MESSAGE_MAX_TOKENS,
    max_tier1_giant_message_tokens: int = HISTORY_TIER1_GIANT_MESSAGE_MAX_TOKENS,
) -> List[Dict[str, Any]]:
    """对"发给模型的历史副本"里的旧 tool_result 及 tool_use 参数进行阶梯式瘦身与微压缩（Microcompact）。

    工业界上下文微压缩实践：
    - 最近 protect_recent 条消息：Tier 1 原文保护（最后 1 条无条件原样保留；其余非末条仅在单条超巨型载荷时做安全护栏）；
    - protect_recent ~ intermediate_recent 条消息：Tier 2 单块截断至 max_result_tokens 且受整条多块总预算约束，同时对巨型 tool_use 参数脱水；
    - 超过 intermediate_recent 条消息：Tier 3 彻底微压缩清空（Microcompact Cleared），消除长会话中
      累积的陈旧工具巨量占用；同时对 assistant 的 tool_use 参数做长代码脱水，解除老轮次对上下文的占用。

    保证：
    - 不修改盘上 transcript（只返回新 list，原 entry/block 浅拷贝后改）。
    - 不影响前端展示（前端走独立 SSE / 读盘路径）。
    - 最近 ``protect_recent`` 条常规输出不动 —— 模型完整看到最新工具输出能据此动手。
    - 图片等非 text block 原样保留。
    - 兼容 Anthropic content blocks 与 OpenAI role="tool" 消息格式。

    Returns:
        新的 history list（仅被瘦身的 entry/block 是新对象，其余原样引用）。
    """
    if not history or max_result_tokens <= 0:
        return history

    n = len(history)
    out: List[Dict[str, Any]] = []
    for idx, entry in enumerate(history):
        dist = n - 1 - idx
        if dist < protect_recent:
            tier = 1
        elif dist < intermediate_recent:
            tier = 2
        else:
            tier = 3

        if tier == 1:
            # 最新一条（dist == 0）无条件原样保留；其余 Tier 1 条目仅在单条自身超巨型安全限（如 40k+）时兜底瘦身
            if dist == 0 or max_tier1_giant_message_tokens <= 0:
                out.append(entry)
                continue
            role_t1 = entry.get("role")
            if role_t1 == "assistant":
                if _estimate_tool_use_payload_tokens(entry) > max_tier1_giant_message_tokens:
                    out.append(_slim_assistant_tool_use_entry(entry))
                else:
                    out.append(entry)
                continue
            if role_t1 == "tool":
                tr = entry.get("content", "")
                if isinstance(tr, str) and estimate_tokens(tr) > max_tier1_giant_message_tokens:
                    slimmed = _microcompact_tool_result_text(tr, 2, max(max_result_tokens, max_tier1_giant_message_tokens // 2))
                    out.append({**entry, "content": slimmed} if slimmed != tr else entry)
                else:
                    out.append(entry)
                continue
            if _estimate_user_tool_result_tokens(entry) > max_tier1_giant_message_tokens:
                out.append(_slim_user_tool_result_entry(
                    entry,
                    2,
                    max(max_result_tokens, 4_000),
                    max(max_tier2_message_tokens, max_tier1_giant_message_tokens // 2),
                ))
            else:
                out.append(entry)
            continue

        role = entry.get("role")
        if role == "system":
            out.append(entry)
            continue

        # 0. 兼容 assistant 角色：Tier 3 全量脱水；Tier 2 仅当单条工具入参超预算时脱水
        if role == "assistant":
            if tier == 2 and (
                max_tier2_tool_use_tokens <= 0
                or _estimate_tool_use_payload_tokens(entry) <= max_tier2_tool_use_tokens
            ):
                out.append(entry)
                continue
            out.append(_slim_assistant_tool_use_entry(entry))
            continue

        # 1. 兼容 OpenAI 格式：{"role": "tool", "content": "..."}
        if role == "tool":
            tr = entry.get("content", "")
            if isinstance(tr, str):
                slimmed = _microcompact_tool_result_text(tr, tier, max_result_tokens)
                if slimmed != tr:
                    out.append({**entry, "content": slimmed})
                    continue
            out.append(entry)
            continue

        # 2. 兼容 Anthropic v3 格式：{"role": "user", "content": [{"type": "tool_result", ...}]}
        out.append(_slim_user_tool_result_entry(entry, tier, max_result_tokens, max_tier2_message_tokens))
    return out


def slim_history_epoch_pinned(
    history: List[Dict[str, Any]],
    *,
    pinned_cutoff: int = 0,
    max_result_tokens: int = HISTORY_TOOL_RESULT_MAX_TOKENS,
    max_tier2_message_tokens: int = HISTORY_TIER2_MESSAGE_MAX_TOKENS,
    max_tier1_giant_message_tokens: int = HISTORY_TIER1_GIANT_MESSAGE_MAX_TOKENS,
) -> List[Dict[str, Any]]:
    """缓存友好的 Epoch-Pinned 历史微压缩（Append-Only Prefix Preserving）。

    与逐轮滑动的 ``slim_history_tool_results`` 不同：
    - ``idx < pinned_cutoff``：固定按 Tier 3 脱水/清空（结果完全不依赖 ``len(history)``），
      保证随着新轮次追加，已冻结前缀的每个字节 100% 稳定。
    - ``idx >= pinned_cutoff``：纯追加原文保留（仅当非末尾单条超过 40K 超巨型安全限时做一次性护栏），
      避免每发一条新消息就推动 ``dist=4/10`` 边界改写历史前缀、击穿 KV-Cache。
    """
    if not history or max_result_tokens <= 0:
        return history

    n = len(history)
    cutoff = max(0, min(int(pinned_cutoff or 0), n))
    out: List[Dict[str, Any]] = []

    if cutoff > 0:
        # 冻结前缀与轮中微压缩共享同一套两态确定性清空（带轻量指纹 + 默认保留真实报错）：
        # 仅扫描 history[:cutoff] 收集 tool_meta，确保结果完全不依赖 len(history) 或后续追加内容，
        # 跨轮与轮中前缀 100% 字节一致。
        prefix_slice = history[:cutoff]
        prefix_tool_meta = _collect_tool_call_meta(prefix_slice)
        cleared_prefix, _ = _apply_mid_turn_epoch_clear(
            prefix_slice,
            cutoff_idx=cutoff,
            tool_meta=prefix_tool_meta,
            clear_errors=False,
        )
        out.extend(cleared_prefix)

    for idx in range(cutoff, n):
        entry = history[idx]
        role = entry.get("role")
        if role == "system":
            out.append(entry)
            continue

        # Append-only 区域：最新一条无条件原样保留；非末条仅防御 >40K 单条巨型载荷
        if idx == n - 1 or max_tier1_giant_message_tokens <= 0:
            out.append(entry)
            continue
        if role == "assistant":
            if _estimate_tool_use_payload_tokens(entry) > max_tier1_giant_message_tokens:
                out.append(_slim_assistant_tool_use_entry(entry))
            else:
                out.append(entry)
            continue
        if role == "tool":
            tr = entry.get("content", "")
            if isinstance(tr, str) and estimate_tokens(tr) > max_tier1_giant_message_tokens:
                slimmed = _microcompact_tool_result_text(
                    tr, 2, max(max_result_tokens, max_tier1_giant_message_tokens // 2)
                )
                out.append({**entry, "content": slimmed} if slimmed != tr else entry)
            else:
                out.append(entry)
            continue
        if _estimate_user_tool_result_tokens(entry) > max_tier1_giant_message_tokens:
            out.append(_slim_user_tool_result_entry(
                entry,
                2,
                max(max_result_tokens, 4_000),
                max(max_tier2_message_tokens, max_tier1_giant_message_tokens // 2),
            ))
        else:
            out.append(entry)
    return out


# 轮中微压缩（MidTurn Microcompact，按完整并发批分组保底 + Epoch-Pinned + 滞回）：
# - 工具循环支持高并发工具调用，按“完整并发工具批”而非单条消息计保留轮数（最多保 5 组）；
# - 叠加 token 目标水位（滞回跑道）：平时不动前缀；触线后一次性清到 target_tokens（留出只追加跑道），避免每轮滑 1 步击穿 KV-Cache。
MID_TURN_KEEP_RECENT_ROUNDS = 5
MID_TURN_L1_MIN_ROUNDS = 2
MID_TURN_L2_MIN_ROUNDS = 1
MID_TURN_HYSTERESIS_RATIO = 0.65
MID_TURN_OVERFLOW_TARGET_RATIO = 0.60
MID_TURN_FLOOR_RUNWAY_RATIO = 0.25
MID_TURN_MIN_SAVINGS_RATIO = 0.10
MID_TURN_WINDOW_DANGER_RATIO = 0.85
MID_TURN_WINDOW_CRITICAL_RATIO = 0.90
MID_TURN_EMERGENCY_TARGET_RATIO = 0.80
MID_TURN_EMERGENCY_MIN_BLOCK_TOKENS = 400
MID_TURN_L2_GRACE_OVERFLOW_CAP = 60_000
MID_TURN_CALIBRATION_MIN = 0.55
MID_TURN_CALIBRATION_MAX = 1.35

_TOOL_ERROR_PREFIX_RE = re.compile(r"^\[tool=[^\]]+\s+error\]")


@dataclass(frozen=True)
class MidTurnMicrocompactResult:
    """工具循环单步前的轻量微压缩结果（仅作用于发给模型的在途消息副本）。"""

    messages: List[Dict[str, Any]]
    pre_tokens: int
    post_tokens: int
    tokens_saved: int
    threshold_tokens: int
    level: int
    target_tokens: int = 0
    kept_rounds: int = 0
    cleared_count: int = 0
    raw_post_tokens: int = 0


def resolve_active_context_length(fallback_model: Optional[str] = None) -> Optional[int]:
    """解析当前活跃调用上下文窗口（复用 ContextVar，避免客户端与 Agent 逻辑漂移）。"""
    try:
        from .llm_client import _active_call_config_var
        from .providers.capabilities import infer_context_length

        cc = _active_call_config_var.get()
        if cc is not None:
            if getattr(cc, "context_length", None):
                return cc.context_length
            if getattr(cc, "model", None):
                return infer_context_length(cc.model)
        if fallback_model:
            return infer_context_length(fallback_model)
    except Exception:
        pass
    return None


def _has_tool_invocations(msg: Dict[str, Any]) -> bool:
    if msg.get("tool_calls"):
        return True
    content = msg.get("content")
    if isinstance(content, list):
        return any(
            isinstance(block, dict) and block.get("type") == "tool_use"
            for block in content
        )
    return False


def _is_already_cleared_tool_text(text: str) -> bool:
    return bool(text) and text.startswith(HISTORY_TOOL_RESULT_CLEARED_MARKER)


def _is_tool_result_error_text(text: str) -> bool:
    """识别工具真实错误返回（对齐内置工具、异常兜底与 ToolErrorRecoveryMiddleware），不误判含 error 字样的普通源码。"""
    if not text:
        return False
    stripped = text.lstrip()
    if not stripped:
        return False
    if stripped.startswith((
        "Error:",
        "ERROR:",
        "Tool execution failed:",
        "Traceback (most recent call last)",
    )):
        return True
    if _TOOL_ERROR_PREFIX_RE.match(stripped):
        return True
    if stripped.startswith("{") and len(stripped) <= 200_000:
        try:
            obj = json.loads(stripped)
        except Exception:
            return False
        if isinstance(obj, dict):
            if obj.get("is_error") is True:
                return True
            exit_code = obj.get("exit_code")
            if isinstance(exit_code, int) and not isinstance(exit_code, bool) and exit_code != 0:
                return True
            if obj.get("ok") is False or obj.get("success") is False:
                return True
            if obj.get("ok") is not True and obj.get("success") is not True:
                err_val = obj.get("error")
                if isinstance(err_val, str) and err_val.strip():
                    return True
                if isinstance(err_val, (dict, list)) and bool(err_val):
                    return True
                if err_val is True:
                    return True
    return False


def _is_system_tool_attachment_text(text: str) -> bool:
    """判断 text block 是否属于系统生成的工具附件提示（而非人类自然语言发言）。"""
    clean = text.strip()
    if not clean:
        return True
    if clean.startswith("Attached ") and "tool result(s) above:" in clean:
        return True
    if clean == "Image attachment":
        return True
    return False


def _is_tool_attachment_user_msg(msg: Dict[str, Any]) -> bool:
    """识别紧跟 tool_result 的工具结果/系统图片附件 user 消息，绝不把人类发截图的普通提问误并入上一轮工具批。"""
    if msg.get("role") != "user":
        return False
    content = msg.get("content")
    if not isinstance(content, list) or not content:
        return False
    has_media = False
    for block in content:
        if not isinstance(block, dict):
            return False
        btype = block.get("type")
        if btype == "tool_result":
            return True
        if btype in (
            "image",
            "image_url",
            "image_ref",
            "document",
            "video",
            "video_ref",
            "input_video_reference",
            "audio",
            "audio_ref",
            "input_audio",
        ):
            has_media = True
        elif btype == "text":
            if not _is_system_tool_attachment_text(str(block.get("text") or "")):
                return False
        else:
            return False
    return has_media


def _collect_tool_call_meta(body: List[Dict[str, Any]]) -> Dict[str, Tuple[str, Dict[str, Any]]]:
    """收集 tool_call_id -> (tool_name, args_dict) 映射，用于生成确定性占位指纹。"""
    meta: Dict[str, Tuple[str, Dict[str, Any]]] = {}
    for msg in body:
        if msg.get("role") != "assistant":
            continue
        content = msg.get("content")
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_use":
                    cid = block.get("id")
                    name = str(block.get("name") or "")
                    inp = block.get("input")
                    if cid:
                        meta[str(cid)] = (name, inp if isinstance(inp, dict) else {})
        tool_calls = msg.get("tool_calls")
        if isinstance(tool_calls, list):
            for call in tool_calls:
                if not isinstance(call, dict):
                    continue
                cid = call.get("id")
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                name = str(fn.get("name") or "")
                raw_args = fn.get("arguments")
                args: Dict[str, Any] = {}
                if isinstance(raw_args, dict):
                    args = raw_args
                elif isinstance(raw_args, str) and raw_args.lstrip().startswith("{") and len(raw_args) <= 64_000:
                    try:
                        parsed = json.loads(raw_args)
                        if isinstance(parsed, dict):
                            args = parsed
                    except Exception:
                        pass
                if cid:
                    meta[str(cid)] = (name, args)
    return meta


def _truncate_fingerprint_value(val: str, limit: int = 80) -> str:
    clean = " ".join(str(val).split())
    if len(clean) <= limit:
        return clean
    return "..." + clean[-(limit - 3):]


def _build_mid_turn_cleared_marker(
    orig_text: str,
    *,
    tool_name: str = "",
    tool_args: Optional[Dict[str, Any]] = None,
    is_error: bool = False,
) -> str:
    """生成确定性、紧凑且保留轻量元信息的清空占位符（零时间戳/随机值，保缓存）。"""
    orig_tokens = estimate_tokens(orig_text)
    args = tool_args or {}
    parts: List[str] = []
    if tool_name:
        parts.append(tool_name)
    path_val = args.get("path") or args.get("file_path") or args.get("TargetFile")
    if isinstance(path_val, str) and path_val:
        parts.append(f"path={_truncate_fingerprint_value(path_val, 80)}")
    cmd_val = args.get("command") or args.get("CommandLine")
    if isinstance(cmd_val, str) and cmd_val:
        parts.append(f"cmd={_truncate_fingerprint_value(cmd_val, 60)}")
    query_val = args.get("query") or args.get("pattern") or args.get("Query")
    if isinstance(query_val, str) and query_val:
        parts.append(f"query={_truncate_fingerprint_value(query_val, 50)}")

    # 补充 read_file 的行号范围元信息（纯从原始结果读取，确定性稳定）
    if tool_name == "read_file" and orig_text.lstrip().startswith("{") and len(orig_text) <= 200_000:
        try:
            obj = json.loads(orig_text)
            if isinstance(obj, dict):
                showing = obj.get("showing_lines")
                total_lines = obj.get("total_lines")
                if showing and total_lines:
                    parts.append(f"lines={showing}/{total_lines}")
                elif total_lines:
                    parts.append(f"total_lines={total_lines}")
        except Exception:
            pass

    if is_error:
        parts.append("error=true")
    parts.append(f"orig~{orig_tokens}tok")
    suffix = f" ({', '.join(parts)})" if parts else ""
    if tool_name == "read_file" and not is_error:
        return f"{HISTORY_TOOL_RESULT_CLEARED_MARKER}{suffix} [若文件未改动，请按需读取关键行]"
    return f"{HISTORY_TOOL_RESULT_CLEARED_MARKER}{suffix}"


def _segment_body_into_rounds(body: List[Dict[str, Any]]) -> List[Tuple[int, int, bool]]:
    """把 body 切分为完整逻辑段 (start, end, has_tools)，绝不拦腰切断并发 tool_calls 批。"""
    segments: List[Tuple[int, int, bool]] = []
    n = len(body)
    idx = 0
    while idx < n:
        msg = body[idx]
        if msg.get("role") == "assistant" and _has_tool_invocations(msg):
            start = idx
            idx += 1
            while idx < n:
                nxt = body[idx]
                nxt_role = nxt.get("role")
                if nxt_role == "assistant" and _has_tool_invocations(nxt):
                    break
                if nxt_role == "tool" or _is_tool_attachment_user_msg(nxt):
                    idx += 1
                    continue
                break
            segments.append((start, idx, True))
        elif msg.get("role") == "tool":
            start = idx
            idx += 1
            while idx < n and body[idx].get("role") == "tool":
                idx += 1
            segments.append((start, idx, True))
        else:
            start = idx
            idx += 1
            while idx < n:
                nxt = body[idx]
                if nxt.get("role") == "assistant" and _has_tool_invocations(nxt):
                    break
                if nxt.get("role") == "tool":
                    break
                idx += 1
            segments.append((start, idx, False))
    return segments


def _select_mid_turn_cutoff(
    body: List[Dict[str, Any]],
    segments: List[Tuple[int, int, bool]],
    *,
    min_keep_rounds: int,
    max_keep_rounds: int,
    target_body_tokens: int,
) -> Tuple[int, int]:
    """自后向前挑选完整工具批：在目标 token 预算内尽量保满 max_keep_rounds（默认 5 组）。

    返回 ``(cutoff_idx, kept_rounds)``；``idx < cutoff_idx`` 属于一次性清空的冻结前缀。
    """
    tool_segments = [seg for seg in segments if seg[2]]
    if not tool_segments:
        return 0, 0

    kept_rounds = 0
    tail_tokens = 0
    cutoff_idx = len(body)
    for start, end, _ in reversed(tool_segments):
        if kept_rounds >= max_keep_rounds:
            break
        seg_tokens = sum(estimate_message_tokens(body[i]) for i in range(start, end))
        # 也计入该段之后到上一个已选段之间的非工具文本消息
        inter_tokens = (
            sum(estimate_message_tokens(body[i]) for i in range(end, cutoff_idx))
            if cutoff_idx < len(body)
            else sum(estimate_message_tokens(body[i]) for i in range(end, len(body)))
        )
        if kept_rounds >= min_keep_rounds and (tail_tokens + seg_tokens + inter_tokens) > target_body_tokens:
            break
        tail_tokens += seg_tokens + inter_tokens
        cutoff_idx = start
        kept_rounds += 1
    return cutoff_idx, kept_rounds


def _apply_mid_turn_epoch_clear(
    body: List[Dict[str, Any]],
    *,
    cutoff_idx: int,
    tool_meta: Dict[str, Tuple[str, Dict[str, Any]]],
    clear_errors: bool,
) -> Tuple[List[Dict[str, Any]], int]:
    """对 ``idx < cutoff_idx`` 做一次性两态清空（无中间 Tier 2 滑动改写），返回 (新 body, 清空条数)。"""
    if cutoff_idx <= 0:
        return body, 0

    out: List[Dict[str, Any]] = []
    cleared_count = 0
    for idx, entry in enumerate(body):
        if idx >= cutoff_idx:
            out.append(entry)
            continue

        role = entry.get("role")
        if role == "system":
            out.append(entry)
            continue
        if role == "assistant":
            out.append(_slim_assistant_tool_use_entry(entry))
            continue
        if role == "tool":
            tr = entry.get("content", "")
            if isinstance(tr, str) and tr and not _is_already_cleared_tool_text(tr):
                orig_tokens = estimate_tokens(tr)
                is_err = bool(entry.get("is_error")) or _is_tool_result_error_text(tr)
                if orig_tokens > HISTORY_MICROCOMPACT_MIN_SAVINGS and (clear_errors or not is_err):
                    cid = str(entry.get("tool_call_id") or "")
                    tname, targs = tool_meta.get(cid, (str(entry.get("name") or ""), {}))
                    marker = _build_mid_turn_cleared_marker(
                        tr, tool_name=tname, tool_args=targs, is_error=is_err
                    )
                    if estimate_tokens(marker) < orig_tokens:
                        out.append({**entry, "content": marker})
                        cleared_count += 1
                        continue
            out.append(entry)
            continue

        # Anthropic user content=[{"type": "tool_result", ...}]
        content = entry.get("content")
        if not isinstance(content, list):
            out.append(entry)
            continue
        new_blocks: Optional[List[Any]] = None
        for b_idx, block in enumerate(content):
            if not isinstance(block, dict) or block.get("type") != "tool_result":
                continue
            cid = str(block.get("tool_use_id") or block.get("call_id") or "")
            tname, targs = tool_meta.get(cid, ("", {}))
            block_err = bool(block.get("is_error"))
            tr = block.get("content", "")
            if isinstance(tr, str) and tr and not _is_already_cleared_tool_text(tr):
                orig_tokens = estimate_tokens(tr)
                is_err = block_err or _is_tool_result_error_text(tr)
                if orig_tokens > HISTORY_MICROCOMPACT_MIN_SAVINGS and (clear_errors or not is_err):
                    marker = _build_mid_turn_cleared_marker(
                        tr, tool_name=tname, tool_args=targs, is_error=is_err
                    )
                    if estimate_tokens(marker) < orig_tokens:
                        if new_blocks is None:
                            new_blocks = list(content)
                        new_blocks[b_idx] = {**block, "content": marker}
                        cleared_count += 1
            elif isinstance(tr, list):
                inner_new: Optional[List[Any]] = None
                for i_idx, inner in enumerate(tr):
                    if not (isinstance(inner, dict) and inner.get("type") == "text" and isinstance(inner.get("text"), str)):
                        continue
                    txt = inner["text"]
                    if not txt or _is_already_cleared_tool_text(txt):
                        continue
                    orig_tokens = estimate_tokens(txt)
                    is_err = block_err or _is_tool_result_error_text(txt)
                    if orig_tokens > HISTORY_MICROCOMPACT_MIN_SAVINGS and (clear_errors or not is_err):
                        marker = _build_mid_turn_cleared_marker(
                            txt, tool_name=tname, tool_args=targs, is_error=is_err
                        )
                        if estimate_tokens(marker) < orig_tokens:
                            if inner_new is None:
                                inner_new = list(tr)
                            inner_new[i_idx] = {**inner, "text": marker}
                            cleared_count += 1
                if inner_new is not None:
                    if new_blocks is None:
                        new_blocks = list(content)
                    new_blocks[b_idx] = {**block, "content": inner_new}
        out.append({**entry, "content": new_blocks} if new_blocks is not None else entry)
    return out, cleared_count


def align_cutoff_to_round_boundary(
    body: List[Dict[str, Any]],
    raw_cutoff: int,
) -> int:
    """将任意消息索引 cutoff 对齐到完整并发工具批边界，避免拦腰切断一组并发调用。"""
    n = len(body)
    cutoff = max(0, min(int(raw_cutoff or 0), n))
    if cutoff <= 0 or cutoff >= n:
        return cutoff
    for start, end, has_tools in _segment_body_into_rounds(body):
        if has_tools and start < cutoff < end:
            return start
    return cutoff


def _cutoff_for_last_k_tool_rounds(
    body: List[Dict[str, Any]],
    segments: List[Tuple[int, int, bool]],
    keep_rounds: int,
) -> Tuple[int, int]:
    """返回精确保留最后 keep_rounds 组完整工具批时的 (cutoff_idx, actual_kept_rounds)。"""
    tool_segments = [seg for seg in segments if seg[2]]
    if not tool_segments or keep_rounds <= 0:
        return len(body), 0
    actual_keep = min(keep_rounds, len(tool_segments))
    cutoff_idx = tool_segments[-actual_keep][0]
    return cutoff_idx, actual_keep


def _compute_water_filling_cap(
    sizes: List[int],
    target_total: int,
    min_cap: int,
) -> int:
    """对多个超长工具槽位做注水封顶，优先压最胖的块，尽量少伤正常体积的结果。"""
    if not sizes:
        return min_cap
    remaining_budget = max(0, target_total)
    sorted_sizes = sorted(sizes)
    count = len(sorted_sizes)
    for idx, sz in enumerate(sorted_sizes):
        left = count - idx
        fair = remaining_budget // left
        if sz <= fair:
            remaining_budget -= sz
        else:
            return max(min_cap, fair)
    return max(min_cap, sorted_sizes[-1])


def _emergency_trim_retained_tail(
    body: List[Dict[str, Any]],
    *,
    cutoff_idx: int,
    raw_body_budget: int,
) -> Tuple[List[Dict[str, Any]], int]:
    """物理窗口逼近 >=90% 临界线时的尾部巨型载荷应急护栏（不原地污染入参）。

    仅在 L2 清完旧轮次后仍会爆窗（如单轮 9 并发读取超大文件）时触发：
    1) 先对尾部保留区中的巨型 assistant tool_use 入参（>8k raw tokens）脱水；
    2) 再对尾部保留区中的巨型 tool / tool_result 文本按注水封顶做首尾对称截断
       （保留命令头与报错尾，不直接清空成无内容），防止触发上游 400 爆窗。
    """
    out = list(body)
    trimmed_count = 0
    start_idx = max(0, min(cutoff_idx, len(out)))

    # 1) 脱水尾部保留区内超巨型 assistant tool_use 参数（如巨长 write_file/multi_edit）
    for idx in range(start_idx, len(out)):
        entry = out[idx]
        if entry.get("role") == "assistant" and _estimate_tool_use_payload_tokens(entry) > 8_000:
            slimmed_asst = _slim_assistant_tool_use_entry(entry)
            if slimmed_asst is not entry:
                out[idx] = slimmed_asst
                trimmed_count += 1

    cur_raw_total = estimate_history_tokens(out)
    if cur_raw_total <= raw_body_budget:
        return out, trimmed_count

    # 2) 收集尾部保留区所有可截断的大文本 tool_result 槽位
    #    每项: (msg_idx, block_idx_or_None, inner_idx_or_None, text, orig_tok)
    slots: List[Tuple[int, Optional[int], Optional[int], str, int]] = []
    for idx in range(start_idx, len(out)):
        entry = out[idx]
        role = entry.get("role")
        if role == "tool":
            tr = entry.get("content", "")
            if isinstance(tr, str) and tr and not _is_already_cleared_tool_text(tr):
                tok = estimate_tokens(tr)
                if tok > MID_TURN_EMERGENCY_MIN_BLOCK_TOKENS:
                    slots.append((idx, None, None, tr, tok))
        elif role == "user" and isinstance(entry.get("content"), list):
            for b_idx, block in enumerate(entry["content"]):
                if not isinstance(block, dict) or block.get("type") != "tool_result":
                    continue
                tr = block.get("content", "")
                if isinstance(tr, str) and tr and not _is_already_cleared_tool_text(tr):
                    tok = estimate_tokens(tr)
                    if tok > MID_TURN_EMERGENCY_MIN_BLOCK_TOKENS:
                        slots.append((idx, b_idx, None, tr, tok))
                elif isinstance(tr, list):
                    for i_idx, inner in enumerate(tr):
                        if (
                            isinstance(inner, dict)
                            and inner.get("type") == "text"
                            and isinstance(inner.get("text"), str)
                        ):
                            txt = inner["text"]
                            if txt and not _is_already_cleared_tool_text(txt):
                                tok = estimate_tokens(txt)
                                if tok > MID_TURN_EMERGENCY_MIN_BLOCK_TOKENS:
                                    slots.append((idx, b_idx, i_idx, txt, tok))

    if not slots:
        return out, trimmed_count

    sum_slots = sum(s[4] for s in slots)
    non_slot_tokens = max(0, cur_raw_total - sum_slots)
    target_slots_total = max(len(slots) * 200, raw_body_budget - non_slot_tokens)
    min_cap = min(MID_TURN_EMERGENCY_MIN_BLOCK_TOKENS, max(200, target_slots_total // max(1, len(slots))))
    cap = _compute_water_filling_cap([s[4] for s in slots], target_slots_total, min_cap=min_cap)

    # 按消息分组应用截断，保持原对象不可变
    by_msg: Dict[int, List[Tuple[Optional[int], Optional[int], str, int]]] = {}
    for m_idx, b_idx, i_idx, txt, tok in slots:
        if tok > cap:
            by_msg.setdefault(m_idx, []).append((b_idx, i_idx, txt, tok))

    for m_idx, items in by_msg.items():
        entry = out[m_idx]
        if entry.get("role") == "tool":
            _, _, txt, _ = items[0]
            slimmed = _slim_tool_result_text(txt, cap)
            if slimmed != txt:
                out[m_idx] = {**entry, "content": slimmed}
                trimmed_count += 1
            continue

        content = entry.get("content")
        if not isinstance(content, list):
            continue
        new_blocks = list(content)
        msg_changed = False
        # 同一 block 内多个 inner text 需合并拷贝
        inner_copies: Dict[int, List[Any]] = {}
        for b_idx, i_idx, txt, _ in items:
            if b_idx is None:
                continue
            block = new_blocks[b_idx]
            slimmed = _slim_tool_result_text(txt, cap)
            if slimmed == txt:
                continue
            if i_idx is None:
                new_blocks[b_idx] = {**block, "content": slimmed}
            else:
                if b_idx not in inner_copies:
                    inner_copies[b_idx] = list(block["content"])
                inner_copies[b_idx][i_idx] = {**inner_copies[b_idx][i_idx], "text": slimmed}
            msg_changed = True
            trimmed_count += 1
        for b_idx, new_inner in inner_copies.items():
            new_blocks[b_idx] = {**new_blocks[b_idx], "content": new_inner}
        if msg_changed:
            out[m_idx] = {**entry, "content": new_blocks}

    return out, trimmed_count


def _sanitize_calibration_scale(scale: float) -> float:
    if isinstance(scale, bool) or not isinstance(scale, (int, float)):
        return 1.0
    if not math.isfinite(scale) or scale <= 0:
        return 1.0
    return max(MID_TURN_CALIBRATION_MIN, min(MID_TURN_CALIBRATION_MAX, float(scale)))


def maybe_microcompact_mid_turn(
    messages: List[Dict[str, Any]],
    *,
    system_text: str = "",
    context_length: Optional[int] = None,
    min_token_savings: int = 512,
    trigger_override_tokens: Optional[int] = None,
    tools_tokens: int = 0,
    token_calibration_scale: float = 1.0,
) -> Optional[MidTurnMicrocompactResult]:
    """轮中 0-LLM 微压缩：Epoch-Pinned 两态清空 + 滞回跑道 + 并发分组保底 + 临界防爆窗护栏。

    设计原则：
    1. 平时不动前缀（低于阈值直接返回 None），保持 100% KV-Cache 命中；
    2. 触线后按完整并发工具批保留最近 2~5 组（受 target_tokens 预算限制），
       将更早批次一次性清空至目标水位（默认阈值的 65%），留出只追加跑道，
       绝不走逐轮滑动 Tier 2（T1→T2→T3）反复击穿前缀；
    3. 防“不可压底座”抖动：调用方可在每轮循环内传入 ``trigger_override_tokens``
       与基于上一轮真实 usage 的 ``token_calibration_scale``，以及当前下发的 ``tools_tokens``；
    4. L1 内优先从 5 组逐步收紧到 2 组（保留真实错误结果），仅当收紧到 2 组后仍超安全上限
       或逼近物理窗口 90% 临界线时才升级 Level 2（保 1 轮并允许清错）；
    5. 仅在 Level 2 清空旧轮次后仍逼近物理窗口 >=90% 临界线（如单轮 9 并发巨型载荷）时，
       触发尾部应急首尾对称截断护栏，防止 400 爆窗；
    6. 已清空占位符带轻量元信息（工具名/路径/行号/原 token），且幂等跳过不再改写。
    """
    if not messages:
        return None

    sys_end = 0
    while sys_end < len(messages) and messages[sys_end].get("role") == "system":
        sys_end += 1
    leading_sys = messages[:sys_end]
    body = messages[sys_end:]
    if len(body) < 3:
        return None

    scale = _sanitize_calibration_scale(token_calibration_scale)

    def _cal(raw_tokens: int) -> int:
        return max(0, int(round(raw_tokens * scale)))

    eff_tools_tokens = (
        max(0, int(tools_tokens))
        if isinstance(tools_tokens, int) and not isinstance(tools_tokens, bool)
        else 0
    )

    warning_threshold, overflow_threshold = resolve_conversation_thresholds(context_length)
    microcompact_threshold = max(warning_threshold, int(overflow_threshold * 0.90))
    effective_trigger = (
        max(microcompact_threshold, int(trigger_override_tokens))
        if isinstance(trigger_override_tokens, int) and trigger_override_tokens > 0
        else microcompact_threshold
    )

    body_raw_tokens = estimate_history_tokens(body)
    sys_raw_tokens = estimate_tokens(system_text) + estimate_history_tokens(leading_sys)
    body_tokens = _cal(body_raw_tokens)
    fixed_overhead_tokens = _cal(sys_raw_tokens) + eff_tools_tokens
    total_tokens = fixed_overhead_tokens + body_tokens

    window_pressure = (
        isinstance(context_length, int)
        and context_length > 0
        and total_tokens >= int(context_length * MID_TURN_WINDOW_DANGER_RATIO)
    )
    if body_tokens < effective_trigger and not window_pressure:
        return None

    segments = _segment_body_into_rounds(body)
    tool_meta = _collect_tool_call_meta(body)
    target_body_tokens = min(
        int(microcompact_threshold * MID_TURN_HYSTERESIS_RATIO),
        int(overflow_threshold * MID_TURN_OVERFLOW_TARGET_RATIO),
    )
    raw_target_body_tokens = max(1_000, int(round(target_body_tokens / scale)))

    # Level 1：在目标水位内尽量保满 5 组完整并发批（至少保 2 轮），不抹错误输出
    cutoff_l1, kept_rounds = _select_mid_turn_cutoff(
        body,
        segments,
        min_keep_rounds=MID_TURN_L1_MIN_ROUNDS,
        max_keep_rounds=MID_TURN_KEEP_RECENT_ROUNDS,
        target_body_tokens=raw_target_body_tokens,
    )
    slimmed_body, cleared_count = _apply_mid_turn_epoch_clear(
        body,
        cutoff_idx=cutoff_l1,
        tool_meta=tool_meta,
        clear_errors=False,
    )
    post_body_raw = estimate_history_tokens(slimmed_body)
    post_body_tokens = _cal(post_body_raw)
    active_cutoff = cutoff_l1
    level = 1

    def _is_over_critical(cur_body_tokens: int) -> bool:
        return (
            isinstance(context_length, int)
            and context_length > 0
            and (fixed_overhead_tokens + cur_body_tokens) >= int(context_length * MID_TURN_WINDOW_CRITICAL_RATIO)
        )

    still_over_window = _is_over_critical(post_body_tokens)
    if isinstance(context_length, int) and context_length > 0:
        l2_body_limit = max(
            overflow_threshold,
            min(int(context_length * 0.65), overflow_threshold + MID_TURN_L2_GRACE_OVERFLOW_CAP),
        )
    else:
        l2_body_limit = overflow_threshold

    # L1 渐进收紧：底座较大导致保 5 组后仍超 l2_body_limit / 临界线时，
    # 先在 L1 内按 4 → 3 → 2 组优雅收缩（仍保留错误结果），避免从 5 组直接跳崖进 L2(1 组)。
    if (post_body_tokens >= l2_body_limit or still_over_window) and kept_rounds > MID_TURN_L1_MIN_ROUNDS:
        for cand_keep in range(kept_rounds - 1, MID_TURN_L1_MIN_ROUNDS - 1, -1):
            cand_cutoff, actual_keep = _cutoff_for_last_k_tool_rounds(body, segments, cand_keep)
            cand_body, cand_cleared = _apply_mid_turn_epoch_clear(
                body,
                cutoff_idx=cand_cutoff,
                tool_meta=tool_meta,
                clear_errors=False,
            )
            cand_raw = estimate_history_tokens(cand_body)
            cand_tokens = _cal(cand_raw)
            if cand_tokens < post_body_tokens:
                slimmed_body = cand_body
                post_body_raw = cand_raw
                post_body_tokens = cand_tokens
                kept_rounds = actual_keep
                cleared_count = cand_cleared
                active_cutoff = cand_cutoff
                still_over_window = _is_over_critical(post_body_tokens)
                if post_body_tokens < l2_body_limit and not still_over_window:
                    break

    # Level 2：仅当 L1 收到最少 2 组后仍逼近物理窗口 90% 或越过安全上限时，才降级为保 1 轮并允许清错
    if post_body_tokens >= l2_body_limit or still_over_window:
        cutoff_l2, kept_l2 = _select_mid_turn_cutoff(
            body,
            segments,
            min_keep_rounds=MID_TURN_L2_MIN_ROUNDS,
            max_keep_rounds=MID_TURN_L2_MIN_ROUNDS,
            target_body_tokens=raw_target_body_tokens,
        )
        aggressive_body, aggressive_cleared = _apply_mid_turn_epoch_clear(
            body,
            cutoff_idx=cutoff_l2,
            tool_meta=tool_meta,
            clear_errors=True,
        )
        aggressive_raw = estimate_history_tokens(aggressive_body)
        aggressive_tokens = _cal(aggressive_raw)
        if aggressive_tokens < post_body_tokens:
            slimmed_body = aggressive_body
            post_body_raw = aggressive_raw
            post_body_tokens = aggressive_tokens
            kept_rounds = kept_l2
            cleared_count = aggressive_cleared
            active_cutoff = cutoff_l2
            level = 2
            still_over_window = _is_over_critical(post_body_tokens)
        elif still_over_window:
            # 旧轮次已无可清但物理窗口依然 >=90%（例如单轮 9 并发巨型载荷）
            active_cutoff = cutoff_l2

    # 尾部应急护栏：仅当 L2 清完旧批后物理窗口仍 >=90% 临界线时，对保留轮次巨型载荷做首尾对称截断防 400 爆窗
    if still_over_window and isinstance(context_length, int) and context_length > 0:
        emergency_cal_budget = max(
            4_000,
            int(context_length * MID_TURN_EMERGENCY_TARGET_RATIO) - fixed_overhead_tokens,
        )
        emergency_raw_budget = max(4_000, int(round(emergency_cal_budget / scale)))
        trimmed_body, trimmed_n = _emergency_trim_retained_tail(
            slimmed_body,
            cutoff_idx=active_cutoff,
            raw_body_budget=emergency_raw_budget,
        )
        if trimmed_n > 0:
            trimmed_raw = estimate_history_tokens(trimmed_body)
            trimmed_tokens = _cal(trimmed_raw)
            if trimmed_tokens < post_body_tokens:
                slimmed_body = trimmed_body
                post_body_raw = trimmed_raw
                post_body_tokens = trimmed_tokens
                cleared_count += trimmed_n
                level = 2
                still_over_window = _is_over_critical(post_body_tokens)

    tokens_saved = body_tokens - post_body_tokens
    if window_pressure or still_over_window:
        effective_min_savings = 1 if level == 2 else min_token_savings
    else:
        # 物理窗口尚有充足余量时，只有省下的 token 足以抵消一次前缀重建成本才执行清理
        effective_min_savings = max(
            min_token_savings,
            int(microcompact_threshold * MID_TURN_MIN_SAVINGS_RATIO),
        )
    if tokens_saved < effective_min_savings:
        return None

    return MidTurnMicrocompactResult(
        messages=list(leading_sys) + slimmed_body,
        pre_tokens=body_tokens,
        post_tokens=post_body_tokens,
        tokens_saved=tokens_saved,
        threshold_tokens=microcompact_threshold,
        level=level,
        target_tokens=target_body_tokens,
        kept_rounds=kept_rounds,
        cleared_count=cleared_count,
        raw_post_tokens=post_body_raw,
    )


def _estimate_json_value_tokens(val: Any) -> int:
    """估算单个 JSON 字段值（如 tool_use input 的某个参数值）的 token，避免整包二次转义膨胀。"""
    if val is None:
        return 1
    if isinstance(val, str):
        return estimate_tokens(val)
    if isinstance(val, (int, float, bool)):
        return 2
    if isinstance(val, dict):
        total = 4
        for k, v in val.items():
            total += estimate_tokens(str(k)) + _estimate_json_value_tokens(v) + 3
        return total
    if isinstance(val, list):
        return 2 + sum(_estimate_json_value_tokens(item) + 1 for item in val)
    return estimate_tokens(str(val))


def estimate_message_tokens(msg: Any) -> int:
    """按模型真实可见内容估算单条历史消息的 token 数。

    与旧版 ``estimate_tokens(json.dumps(msg))`` 的关键区别：
    1. 跳过不回传或非文本上下文载荷（``thinking`` 块、``thought_signature``、
       ``timestamp`` / ``client_id`` / ``message_seq`` 等 UI 元数据）；
    2. 对图片块（``image`` / ``image_url`` / ``image_ref`` / ``document``）按固定开销计，
       避免 base64 字符串被当正文算成数十万 token；
    3. 不对外层做 ``json.dumps`` 序列化，消除代码块内 ``\\n`` / ``\\"`` / ``\\\\``
       双重转义造成的 30%~80% 虚高膨胀。
    """
    if not isinstance(msg, dict):
        return estimate_tokens(str(msg)) if msg else 0

    total = 11  # role + 消息包装结构开销（与纯文本消息 json.dumps 结构对齐）
    content = msg.get("content")
    if isinstance(content, str):
        total += estimate_tokens(content)
    elif isinstance(content, list):
        for block in content:
            if isinstance(block, str):
                total += estimate_tokens(block)
                continue
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "thinking":
                continue
            if btype == "text":
                total += estimate_tokens(block.get("text") or "")
            elif btype in ("image", "image_url", "image_ref", "document"):
                total += 333
            elif btype in ("video", "video_ref", "input_video_reference"):
                total += 256
            elif btype in ("audio", "audio_ref", "input_audio"):
                dur = block.get("duration_seconds")
                total += max(128, int(float(dur) * 25)) if isinstance(dur, (int, float)) and dur > 0 else 256
            elif btype == "tool_use":
                total += 8 + estimate_tokens(str(block.get("name") or ""))
                total += _estimate_json_value_tokens(block.get("input"))
            elif btype == "tool_result":
                total += 8
                tr = block.get("content", "")
                if isinstance(tr, str):
                    total += estimate_tokens(tr)
                elif isinstance(tr, list):
                    for inner in tr:
                        if isinstance(inner, dict):
                            itype = inner.get("type")
                            if itype == "text":
                                total += estimate_tokens(inner.get("text") or "")
                            elif itype in ("image", "image_url", "image_ref", "document"):
                                total += 333
                            elif itype in ("video", "video_ref", "input_video_reference"):
                                total += 256
                            elif itype in ("audio", "audio_ref", "input_audio"):
                                total += 256
                            else:
                                total += _estimate_json_value_tokens(inner)
                        elif isinstance(inner, str):
                            total += estimate_tokens(inner)
                elif tr is not None:
                    total += _estimate_json_value_tokens(tr)
            else:
                total += _estimate_json_value_tokens(block)
    elif content is not None:
        total += _estimate_json_value_tokens(content)

    tool_calls = msg.get("tool_calls")
    if isinstance(tool_calls, list):
        for call in tool_calls:
            if not isinstance(call, dict):
                continue
            fn = call.get("function")
            if isinstance(fn, dict):
                total += 8 + estimate_tokens(str(fn.get("name") or ""))
                raw_args = fn.get("arguments")
                if isinstance(raw_args, str):
                    try:
                        parsed_args = json.loads(raw_args)
                        total += _estimate_json_value_tokens(parsed_args)
                    except Exception:
                        total += estimate_tokens(raw_args)
                elif raw_args is not None:
                    total += _estimate_json_value_tokens(raw_args)

    return total


def estimate_history_tokens(history: List[Dict[str, Any]]) -> int:
    """估算整段对话历史对模型实际可见的 token 总量。"""
    if not history:
        return 0
    return sum(estimate_message_tokens(msg) for msg in history)


def resolve_keep_recent_by_tokens(
    messages: List[Dict[str, Any]],
    max_count: int,
    token_budget: int = CONVERSATION_KEEP_RECENT_TOKEN_BUDGET,
    floor: int = CONVERSATION_KEEP_RECENT_MIN,
) -> int:
    """决定"保留最近多少条"——条数上限与 token 预算双闸，取更紧者，但不低于 floor。

    动机（fix②，handover 根因②）：纯按条数保留会被"单条巨大 tool_result"击穿
    （最近 20 条里几条 4~7 万 token，压完仍爆窗）。这里从最新一条往回累加 token，
    超预算就停；但至少保留 ``floor`` 条，避免把最新上下文（含活跃任务/工具结果）
    也丢光。``max_count`` 是硬上限（对齐 warning/overflow 的既定条数）。

    Args:
        messages: 非 system 消息列表（时间正序，末尾最新）。
        max_count: 条数硬上限（如 CONVERSATION_KEEP_RECENT_OVERFLOW）。
        token_budget: 最近窗口的 token 预算。
        floor: 至少保留的条数地板。

    Returns:
        建议保留的"最近 N 条"数量（0 <= N <= min(max_count, len)）。
    """
    n = len(messages)
    if n == 0:
        return 0
    cap = min(max_count, n)
    eff_floor = min(max(0, floor), cap)
    used = 0
    kept = 0
    for msg in reversed(messages):
        if kept >= cap:
            break
        used += estimate_message_tokens(msg)
        # 已超预算且已满足地板 → 停在这里（不含当前这条）。
        if used > token_budget and kept >= eff_floor:
            break
        kept += 1
    return max(kept, eff_floor)


def truncate_to_lines(content: str, max_lines: int) -> str:
    """将内容截断到指定行数内"""
    if not content:
        return content

    lines = content.split('\n')
    if len(lines) <= max_lines:
        return content

    result = '\n'.join(lines[:max_lines])
    result += f"\n\n> ⚠️ 内容已截断至 {max_lines} 行"

    return result


class MemoryManager:
    """管理智能体的记忆系统（支持多智能体隔离）

    v2 改造要点:
    1. get_context_for_chat() 增加预算控制，不再无限制加载
    2. MEMORY.md 使用 truncate_entrypoint() 硬限制
    3. 日记文件按预算加载，超限截断
    4. 对话历史增加 token 检查和压缩触发
    """

    def __init__(
        self,
        agent_id: str = None,
        base_dir: str = None,
        provider: Optional[BaseMemoryProvider] = None,
    ):
        """初始化记忆管理器

        Args:
            agent_id: 智能体 ID，为 None 时使用项目根目录（兼容旧版）
            base_dir: 基础目录（仅在 agent_id 为 None 时使用）
        """
        self.agent_id = agent_id
        self.provider = provider or build_file_memory_provider(
            agent_id=agent_id,
            base_dir=base_dir,
        )
        self.base_dir = self.provider.base_dir
        self.memory_dir = self.provider.memory_dir
        self.long_term_memory_file = self.provider.long_term_memory_file
        self.conversation_history_file = self.provider.conversation_history_file
        self.reflections_file = self.provider.reflections_file
        # v5 记忆分层（2026-10-24）：项目命名空间（注册表 + 状态卡 + timeline）。
        # REGISTRY.json 落盘即启用（is_active），否则 get_context_for_chat 走
        # legacy MEMORY.md 路径，行为与 v4 完全一致。见 namespace_manager.py。
        # base_dir 容错：provider（含测试 stub）可能给 str。
        from .namespace_manager import NamespaceManager
        self.namespace_manager = NamespaceManager(Path(str(self.base_dir)) / "namespaces")
        # 衰减扫描节流：进程内累计的上次扫描完成时间戳
        # 进程重启会丢失，但启动钩子会立刻补一次扫描，闭环不出现盲区
        self._last_decay_ts: float = 0.0

    # ===== 基础读写方法（保持不变） =====

    def get_today_diary_path(self) -> Path:
        """获取今天的日记文件路径"""
        return self.provider.get_today_diary_path()

    def read_diary(self, date: str = None) -> str:
        """读取指定日期的日记，默认今天"""
        return self.provider.read_diary(date)

    def write_diary(self, content: str, date: str = None, append: bool = True):
        """写入日记"""
        from .memory_secret_guard import scrub_text
        self.provider.write_diary(scrub_text(content), date=date, append=append)

    def append_to_diary(self, entry: str):
        """追加一条日记记录"""
        from .memory_secret_guard import scrub_text
        timestamp = datetime.now().strftime("%H:%M:%S")
        formatted_entry = f"\n### [{timestamp}]\n{scrub_text(entry)}\n"
        self.provider.append_to_diary_entry(formatted_entry)

    def read_long_term_memory(self) -> str:
        """读取长期记忆"""
        return self.provider.read_long_term_memory()

    def write_long_term_memory(self, content: str) -> None:
        """覆盖写入长期记忆。"""
        from .memory_secret_guard import scrub_text
        self.provider.write_long_term_memory(scrub_text(content))

    def update_long_term_memory(self, content: str, section: str = None):
        """更新长期记忆"""
        existing = self.read_long_term_memory()

        if section:
            new_content = f"\n\n{content}"
            self.write_long_term_memory(existing + new_content)
        else:
            self.write_long_term_memory(content)

    def read_reflections(self) -> str:
        """读取行为洞察。"""
        return self.provider.read_reflections()

    def write_reflections(self, content: str) -> None:
        """写入行为洞察。"""
        from .memory_secret_guard import scrub_text
        self.provider.write_reflections(scrub_text(content))

    def read_user_profile(self) -> str:
        """读取用户画像 USER.md。"""
        return self.provider.read_user_profile()

    def write_user_profile(self, content: str) -> None:
        """写入用户画像 USER.md。"""
        from .memory_secret_guard import scrub_text
        self.provider.write_user_profile(scrub_text(content))

    def list_diary_files(self) -> List[Path]:
        """列出全部日记文件。"""
        return self.provider.list_diary_files()

    def prefetch(self, **kwargs) -> Dict[str, Any]:
        """预取后端可能需要的记忆数据。"""
        return self.provider.prefetch(**kwargs)

    def sync_turn(
        self,
        *,
        user_message: str,
        assistant_response: str,
        session_id: Optional[str] = None,
        message_span: Optional[List[int]] = None,
        diary_entry: Optional[str] = None,
    ) -> None:
        """同步本轮对话到后端。"""
        self.provider.sync_turn(
            user_message=user_message,
            assistant_response=assistant_response,
            session_id=session_id,
            message_span=message_span,
            diary_entry=diary_entry,
        )

    def on_session_end(
        self,
        *,
        session_id: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> None:
        """会话收尾钩子。"""
        self.provider.on_session_end(session_id=session_id, metadata=metadata)

    def add_event_log(self, event: str):
        """添加事件日志到 MEMORY.md"""
        today = datetime.now().strftime("%Y-%m-%d")
        log_entry = f"- **{today}**：{event}"

        existing = self.read_long_term_memory()

        # 查找事件日志部分并插入
        if "## 事件日志" in existing:
            lines = existing.split("\n")
            new_lines = []
            inserted = False

            for i, line in enumerate(lines):
                new_lines.append(line)
                if line.startswith("## 事件日志") and not inserted:
                    if i + 1 < len(lines) and lines[i + 1].startswith("-"):
                        new_lines.append(log_entry)
                        inserted = True

            if not inserted:
                new_lines.append(log_entry)

            self.write_long_term_memory("\n".join(new_lines))

    def add_memory(self, memory: str):
        """添加沉淀记忆到 MEMORY.md"""
        existing = self.read_long_term_memory()

        if "## 记忆" in existing:
            lines = existing.split("\n")
            new_lines = []
            inserted = False

            for i, line in enumerate(lines):
                new_lines.append(line)
                if line.startswith("## 记忆") and not inserted:
                    new_lines.append(f"- **{memory}**")
                    inserted = True

            if not inserted:
                new_lines.append(f"- **{memory}**")

            self.write_long_term_memory("\n".join(new_lines))

    # ===== 核心改造：带预算的上下文构建 =====

    def get_context_for_chat_split(
        self,
        budget_tokens: int = 8000,
        session_ns: Optional[str] = None,
        workspace: Optional[str] = None,
        turn_ns: Optional[str] = None,
        user_message: Optional[str] = None,
        surfaced_keys: Optional[set] = None,
    ) -> Tuple[str, str, List[str]]:
        """获取拆分为「会话稳定段」与「本轮动态挂载段」的记忆上下文（KV-Cache 友好）。

        Returns:
            (stable_context, turn_delta_context, newly_surfaced_keys)
        """
        # ── v5: 命名空间模式 ──────────────────────────────────
        if self.namespace_manager.is_active():
            stable, turn_delta, newly_surfaced = self.namespace_manager.render_chat_context_split(
                session_ns=session_ns,
                workspace=workspace,
                turn_ns=turn_ns,
                user_text=user_message or "",
                surfaced_keys=surfaced_keys,
            )
            stable_budget = max(500, int(budget_tokens * 0.75)) if turn_delta else budget_tokens
            if estimate_tokens(stable) > stable_budget:
                stable = truncate_to_tokens(stable, stable_budget)
            if turn_delta:
                delta_budget = max(500, budget_tokens - estimate_tokens(stable))
                if estimate_tokens(turn_delta) > delta_budget:
                    turn_delta = truncate_to_tokens(turn_delta, delta_budget)
            return stable, turn_delta, newly_surfaced

        # ── legacy: 扁平 MEMORY.md 路径（块级温度排序 + 安全截断） ──
        long_term = self.read_long_term_memory()
        if not long_term:
            return "", "", []

        memory_budget = min(MEMORY_BUDGET["memory_core"]["max_tokens"], budget_tokens)
        sorted_content = sort_memory_by_temperature(long_term)
        truncated, _ = truncate_entrypoint(sorted_content)
        truncated = truncate_to_tokens(truncated, memory_budget)
        result = f"## 长期记忆\n{truncated}"
        if estimate_tokens(result) > budget_tokens:
            result = truncate_to_tokens(result, budget_tokens)
        return result, "", []

    def get_context_for_chat(
        self,
        budget_tokens: int = 8000,
        session_ns: Optional[str] = None,
        workspace: Optional[str] = None,
        turn_ns: Optional[str] = None,
        user_message: Optional[str] = None,
    ) -> str:
        """获取用于聊天的完整记忆上下文（兼容入口，内部委托 get_context_for_chat_split）。"""
        stable, turn_delta, _ = self.get_context_for_chat_split(
            budget_tokens=budget_tokens,
            session_ns=session_ns,
            workspace=workspace,
            turn_ns=turn_ns,
            user_message=user_message,
        )
        combined = "\n\n".join(p for p in (stable, turn_delta) if p)
        if estimate_tokens(combined) > budget_tokens:
            combined = truncate_to_tokens(combined, budget_tokens)
        return combined

    def get_memory_size_report(self) -> Dict[str, Any]:
        """获取记忆系统各文件的大小报告

        用于诊断和监控，不注入到 prompt 中
        """
        report = {
            "agent_id": self.agent_id,
            "files": {},
            "conversation_history_tokens": 0,
            "total_tokens_estimate": 0,
        }

        # 检查 MEMORY.md
        memory_content = self.read_long_term_memory()
        if memory_content:
            report["files"]["MEMORY.md"] = {
                "bytes": len(memory_content.encode('utf-8')),
                "lines": len(memory_content.split('\n')),
                "tokens": estimate_tokens(memory_content),
                "exceeds_limit": len(memory_content.split('\n')) > MAX_ENTRYPOINT_LINES
                                 or len(memory_content.encode('utf-8')) > MAX_ENTRYPOINT_BYTES,
            }

        # 检查日记文件
        for f in self.list_diary_files():
            content = f.read_text(encoding="utf-8")
            report["files"][f"memory/{f.name}"] = {
                "bytes": len(content.encode('utf-8')),
                "lines": len(content.split('\n')),
                "tokens": estimate_tokens(content),
            }

        # 检查 v5 命名空间档案（若启用）
        try:
            ns_mgr = self.namespace_manager
            if ns_mgr.is_active():
                global_text = ns_mgr.read_global()
                if global_text:
                    report["files"]["namespaces/GLOBAL.md"] = {
                        "bytes": len(global_text.encode("utf-8")),
                        "lines": len(global_text.split("\n")),
                        "tokens": estimate_tokens(global_text),
                    }
                for entry in ns_mgr.list_namespaces():
                    nid = entry["id"]
                    card_text = ns_mgr.read_card(nid)
                    if card_text:
                        report["files"][f"namespaces/{nid}/FACTS.md"] = {
                            "bytes": len(card_text.encode("utf-8")),
                            "lines": len(card_text.split("\n")),
                            "tokens": estimate_tokens(card_text),
                        }
                report["namespaces"] = ns_mgr.stats()
        except Exception:
            pass

        # 检查对话历史
        history = self.load_conversation_history()
        if history:
            history_text = json.dumps(history, ensure_ascii=False)
            report["conversation_history_tokens"] = estimate_tokens(history_text)
            report["conversation_history_messages"] = len(history)

        # 总估算
        total = sum(f["tokens"] for f in report["files"].values())
        total += report["conversation_history_tokens"]
        report["total_tokens_estimate"] = total

        return report

    # ===== 记忆温度操作 =====

    def tag_memory_entry(self, entry_pattern: str, temperature: str = "warm") -> bool:
        """给匹配的 MEMORY.md 条目添加温度标记
        
        Args:
            entry_pattern: 匹配条目的关键字（模糊匹配，包含该字串的行会被标记）
            temperature: "burning"/"warm"/"cold"
        
        Returns:
            是否成功修改
        """
        content = self.read_long_term_memory()
        if not content:
            return False
        
        lines = content.split("\n")
        modified = False
        
        for i, line in enumerate(lines):
            if not line.strip() or line.strip().startswith("#"):
                continue
            if entry_pattern in line:
                # 如果已有温度标记则替换
                if TEMP_TAG_PATTERN.search(line):
                    temp_emoji = {"burning": "🔥", "warm": "🌡️", "cold": "❄️"}
                    new_tag = f"<!-- temp:{temp_emoji.get(temperature, '🌡️')} -->"
                    lines[i] = TEMP_TAG_PATTERN.sub(new_tag, line)
                else:
                    lines[i] = f"<!-- temp:{temperature} -->{line}"
                modified = True
        
        if modified:
            self.write_long_term_memory("\n".join(lines))
        
        return modified

    def apply_temp_decay(self, force: bool = False) -> int:
        """对当前智能体的 MEMORY.md 执行温度衰减

        Args:
            force: 强制扫描，绕过 TEMP_DECAY_MIN_INTERVAL_SEC 节流闸
                   （A 启动钩子可传 True 确保启动必跑；C refiner 钩子保持默认 False）

        Returns:
            变更的行数（被节流早退时返回 0）
        """
        # 节流闸：距上次扫描不到 TEMP_DECAY_MIN_INTERVAL_SEC 秒就直接早退
        # 早退分支无 IO 无计算，多余调用零成本——所以上层可以无脑调用
        now = time.time()
        if not force and (now - self._last_decay_ts) < TEMP_DECAY_MIN_INTERVAL_SEC:
            return 0

        content = self.read_long_term_memory()
        if not content:
            self._last_decay_ts = now
            return 0

        decayed, changed = apply_temp_decay(content)
        if changed > 0:
            self.write_long_term_memory(decayed)
            logger.info("[MemoryManager] 温度衰减完成: 变更 %s 行", changed)

        # 无论是否变更都更新时间戳——"我扫过了"是事实，节流的语义是"避免重复扫"
        self._last_decay_ts = now
        return changed

    def get_temp_stats(self) -> Dict[str, Any]:
        """获取记忆温度统计"""
        content = self.read_long_term_memory()
        if not content:
            return {"total": 0, "burning": 0, "warm": 0, "cold": 0, "unlabeled": 0}
        
        classified = classify_memory_lines(content)
        stats = {"total": len(classified), "burning": 0, "warm": 0, "cold": 0, "unlabeled": 0}
        
        for temp, line in classified:
            if temp == TEMP_BURNING:
                stats["burning"] += 1
            elif temp == TEMP_WARM:
                stats["warm"] += 1
            else:
                if TEMP_TAG_PATTERN.search(line):
                    stats["cold"] += 1
                else:
                    stats["unlabeled"] += 1
        
        return stats

    # ===== 对话历史持久化 + 压缩触发 =====

    def save_conversation_history(self, history: List[Dict[str, str]]) -> None:
        """保存对话历史到文件"""
        try:
            self.provider.save_conversation_history(history)
        except Exception as e:
            logger.error("[MemoryManager] 保存对话历史失败: %s", e)

    def load_conversation_history(self) -> List[Dict[str, str]]:
        """从文件加载对话历史"""
        try:
            return self.provider.load_conversation_history()
        except Exception as e:
            logger.error("[MemoryManager] 加载对话历史失败: %s", e)
            return []

    def check_conversation_overflow(
        self,
        history: List[Dict[str, str]],
        context_length: Optional[int] = None,
    ) -> Dict[str, Any]:
        """检查对话历史是否溢出，返回压缩建议

        移植自 Claude Code autoCompact.ts 的阈值计算逻辑

        Returns:
            {
                "status": "ok" | "warning" | "overflow",
                "tokens": int,
                "threshold_warning": int,
                "threshold_max": int,
                "suggested_action": str  # "none" | "trim_old" | "summarize"
            }
        """
        tokens = estimate_history_tokens(history)
        warning_tokens, max_tokens = resolve_conversation_thresholds(context_length)

        if tokens > max_tokens:
            return {
                "status": "overflow",
                "tokens": tokens,
                "threshold_warning": warning_tokens,
                "threshold_max": max_tokens,
                "suggested_action": "summarize",
            }
        elif tokens > warning_tokens:
            return {
                "status": "warning",
                "tokens": tokens,
                "threshold_warning": warning_tokens,
                "threshold_max": max_tokens,
                "suggested_action": "trim_old",
            }
        else:
            return {
                "status": "ok",
                "tokens": tokens,
                "threshold_warning": warning_tokens,
                "threshold_max": max_tokens,
                "suggested_action": "none",
            }

    def _format_history_for_summary(self, messages: List[Dict[str, Any]]) -> str:
        """把待压缩的历史消息整理成适合摘要的纯文本（跳过 thinking 等冗余结构）。"""
        lines = []
        for idx, msg in enumerate(messages, 1):
            role = msg.get("role", "user")
            role_label = {
                "user": "用户",
                "assistant": "助手",
                "system": "系统",
                "tool": "工具",
            }.get(role, role)
            raw_content = msg.get("content", "")
            if isinstance(raw_content, str):
                content = raw_content.strip()
            elif isinstance(raw_content, list):
                parts: List[str] = []
                for block in raw_content:
                    if isinstance(block, str):
                        if block.strip():
                            parts.append(block.strip())
                        continue
                    if not isinstance(block, dict):
                        continue
                    btype = block.get("type")
                    if btype == "thinking":
                        continue
                    if btype == "text":
                        txt = str(block.get("text") or "").strip()
                        if txt:
                            parts.append(txt)
                    elif btype == "tool_use":
                        name = str(block.get("name") or "tool")
                        inp = block.get("input")
                        hint = ""
                        if isinstance(inp, dict):
                            for k in ("path", "TargetFile", "file_path", "command", "query", "pattern"):
                                if inp.get(k):
                                    hint = f" {k}={str(inp[k])[:80]}"
                                    break
                        parts.append(f"[调用工具 {name}{hint}]")
                    elif btype == "tool_result":
                        tr = block.get("content", "")
                        if isinstance(tr, list):
                            tr = " ".join(
                                str(b.get("text") or "")
                                for b in tr
                                if isinstance(b, dict) and b.get("type") == "text"
                            )
                        tr_s = str(tr or "").strip().replace("\n", " ")
                        if len(tr_s) > 240:
                            tr_s = tr_s[:240] + "..."
                        if tr_s:
                            parts.append(f"[工具返回] {tr_s}")
                content = "\n".join(parts).strip()
            else:
                content = str(raw_content).strip()
            if not content:
                continue
            lines.append(f"[{idx}] {role_label}: {content}")

        if not lines:
            return ""

        joined = "\n".join(lines)
        joined = truncate_to_lines(joined, CONVERSATION_SUMMARY_MAX_LINES)
        joined = truncate_to_tokens(joined, CONVERSATION_SUMMARY_SOURCE_TOKEN_LIMIT)
        return joined

    def _extract_summary_json(self, text: str) -> Dict[str, Any]:
        """从模型输出中解析结构化摘要 JSON。"""
        if not text:
            return {}

        text = text.strip()
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass

        match = re.search(r"\{[\s\S]*\}", text)
        if not match:
            return {}

        try:
            parsed = json.loads(match.group(0))
            return parsed if isinstance(parsed, dict) else {}
        except json.JSONDecodeError:
            return {}

    def _render_summary_note(self, summary: Dict[str, Any], original_count: int, keep_recent: int) -> str:
        """把结构化摘要渲染成注入历史用的 system note。"""
        active_task = str(summary.get("active_task", "")).strip() or "未明确"
        emotional_state = str(summary.get("emotional_state", "")).strip() or "未突出"

        def _normalize_items(items: Any) -> List[str]:
            if isinstance(items, list):
                return [str(item).strip() for item in items if str(item).strip()]
            if isinstance(items, str) and items.strip():
                return [items.strip()]
            return []

        key_facts = _normalize_items(summary.get("key_facts"))
        decisions = _normalize_items(summary.get("decisions"))
        open_threads = _normalize_items(summary.get("open_threads"))
        key_files = _normalize_items(summary.get("key_files"))

        parts = [
            f"[系统] 早期对话已压缩为摘要（原共 {original_count} 条非系统消息，保留最近 {keep_recent} 条原文）。",
            "",
            "## 压缩摘要",
            f"- 当前任务：{active_task}",
            f"- 情绪/关系状态：{emotional_state}",
            "- 关键事实：",
        ]
        parts.extend([f"  - {item}" for item in key_facts[:5]] or ["  - 无"])
        parts.append("- 重要决定：")
        parts.extend([f"  - {item}" for item in decisions[:4]] or ["  - 无"])
        parts.append("- 未完成事项：")
        parts.extend([f"  - {item}" for item in open_threads[:4]] or ["  - 无"])
        if key_files:
            parts.append("- 关键文件与路径：")
            parts.extend([f"  - {item}" for item in key_files[:6]])
        parts.append("")
        parts.append("以上为早期上下文摘要，仅供延续任务和关系语义，不代表新的用户输入。")
        rendered = "\n".join(parts)
        try:
            from .memory_secret_guard import scrub_text
            return scrub_text(rendered)
        except Exception:
            return rendered

    async def compress_conversation_history(
        self,
        history: List[Dict[str, str]],
        llm_client,
        keep_recent: int = CONVERSATION_KEEP_RECENT_OVERFLOW,
    ) -> List[Dict[str, str]]:
        """兼容旧调用方：返回压缩后的 history 列表。"""
        result = await self.compress_conversation_history_detailed(
            history,
            llm_client,
            keep_recent=keep_recent,
        )
        return result.history

    async def compress_conversation_history_detailed(
        self,
        history: List[Dict[str, Any]],
        llm_client,
        keep_recent: int = CONVERSATION_KEEP_RECENT_OVERFLOW,
        *,
        prior_summary: Optional[str] = None,
        original_non_system_count: Optional[int] = None,
        token_budget: Optional[int] = None,
    ) -> ConversationCompressionResult:
        """压缩旧消息并返回可持久化的摘要边界元数据。

        fix②（2026-06-09）：``keep_recent`` 不再是纯条数。先用
        ``resolve_keep_recent_by_tokens`` 按 token 预算把"最近 N 条"收紧到不爆窗
        （条数上限仍是传入的 ``keep_recent``，地板 CONVERSATION_KEEP_RECENT_MIN），
        再据此切 older/recent，避免\"20 条里几条巨型 tool_result\"压完仍 >> 窗口。

        ``prior_summary`` 是已经持久化的旧检查点。它只作为摘要输入，不与新摘要
        同时留在模型上下文里，避免每次压缩多叠一层 system message。
        """
        history = self.provider.on_pre_compress(history) or history

        system_msgs = [m for m in history if m.get("role") == "system"]
        non_system = [m for m in history if m.get("role") != "system"]
        prior_message = (
            {"role": "system", "content": prior_summary.strip()}
            if isinstance(prior_summary, str) and prior_summary.strip()
            else None
        )

        eff_budget = (
            token_budget
            if isinstance(token_budget, int) and token_budget > 0
            else CONVERSATION_KEEP_RECENT_TOKEN_BUDGET
        )

        def _slim_giant_retained_tail(tail_msgs: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
            # 若保留区（如 floor=4）仍因巨型多块工具输出超预算，仅对内存副本做安全瘦身，
            # 防止压完后水位依然卡在阈值之上造成连环重压。
            if len(tail_msgs) <= 1 or estimate_history_tokens(tail_msgs) <= int(eff_budget * 1.5):
                return tail_msgs
            return slim_history_tool_results(
                tail_msgs,
                max_result_tokens=800,
                protect_recent=1,
                intermediate_recent=2,
                max_tier2_message_tokens=4_000,
                max_tier2_tool_use_tokens=3_000,
                max_tier1_giant_message_tokens=max(8_000, eff_budget // 2),
            )

        # token 维度收紧"最近窗口"——条数上限 keep_recent，但 token 超预算就少留几条。
        effective_keep = resolve_keep_recent_by_tokens(
            non_system,
            keep_recent,
            token_budget=eff_budget,
        )
        if len(non_system) <= effective_keep:
            safe_tail = _slim_giant_retained_tail(non_system)
            preserved = list(system_msgs)
            if prior_message is not None:
                preserved.append(prior_message)
            preserved.extend(safe_tail)
            return ConversationCompressionResult(
                history=preserved,
                recent_non_system_count=len(safe_tail),
            )

        older_messages = non_system[:-effective_keep]
        recent_messages = _slim_giant_retained_tail(non_system[-effective_keep:])
        summary_source = list(older_messages)
        if prior_message is not None:
            summary_source.insert(0, {
                "role": "system",
                "content": "以下是更早历史的已验证检查点，请与新增旧消息合并：\n\n"
                + prior_message["content"],
            })
        older_text = self._format_history_for_summary(summary_source)

        def fallback_result() -> ConversationCompressionResult:
            trimmed = self.trim_conversation_history(
                system_msgs + older_messages + recent_messages,
                keep_recent=effective_keep,
            )
            if prior_message is not None:
                trimmed = (
                    trimmed[:len(system_msgs)]
                    + [prior_message]
                    + trimmed[len(system_msgs):]
                )
            return ConversationCompressionResult(
                history=trimmed,
                recent_non_system_count=len(recent_messages),
                used_fallback=True,
            )

        if not older_text:
            return fallback_result()

        try:
            response = await llm_client.chat_completion_async([
                {
                    "role": "system",
                    "content": (
                        "你是一个对话上下文压缩器。你的任务不是继续聊天，而是把较早对话压成结构化摘要，"
                        "供同一个角色稍后继续回答用户。请严格输出 JSON，不要输出额外解释。"
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        "请压缩下面的较早对话，生成一个结构化摘要。\n\n"
                        "要求：\n"
                        "1. 只总结已经发生过的内容，不新增推测。\n"
                        "2. 优先保留：当前任务、用户明确提出的事实、重要决定、情绪/关系变化、未完成事项。\n"
                        "3. 不要复述无关闲聊，不要逐句重写。\n"
                        "4. 输出必须是 JSON，字段如下：\n"
                        "{\n"
                        '  "active_task": "一句话说明当前仍在推进的任务或主题，没有则写未明确",\n'
                        '  "key_facts": ["最多5条关键事实"],\n'
                        '  "decisions": ["最多4条已经做出的决定或结论"],\n'
                        '  "emotional_state": "一句话概括情绪、关系或互动状态",\n'
                        '  "open_threads": ["最多4条仍未完成或后续可能继续的话题"],\n'
                        '  "key_files": ["如有涉及具体代码文件/文档路径，最多列出6条关键路径或符号，无则空数组"]\n'
                        "}\n\n"
                        f"待压缩对话：\n{older_text}\n"
                    ),
                },
            ])
        except Exception as exc:
            logger.warning("[MemoryManager] 上下文摘要调用失败，降级为裁剪兜底: %s", exc)
            return fallback_result()

        summary = self._extract_summary_json(response.get("content", ""))
        if not summary:
            return fallback_result()

        summary_note = {
            "role": "system",
            "content": self._render_summary_note(
                summary,
                original_non_system_count or len(non_system),
                effective_keep,
            ),
        }
        return ConversationCompressionResult(
            history=system_msgs + [summary_note] + recent_messages,
            summary_data=summary,
            summary_note=summary_note,
            covered_non_system_count=len(older_messages),
            recent_non_system_count=len(recent_messages),
            used_fallback=False,
        )

    def trim_conversation_history(self, history: List[Dict[str, str]],
                                   keep_recent: int = CONVERSATION_KEEP_RECENT_OVERFLOW) -> List[Dict[str, str]]:
        """裁剪对话历史，只保留最近的消息

        Args:
            history: 原始对话历史
            keep_recent: 保留最近N条消息

        Returns:
            裁剪后的对话历史
        """
        if len(history) <= keep_recent:
            return history

        # 保留系统消息 + 最近N条
        system_msgs = [m for m in history if m.get("role") == "system"]
        non_system = [m for m in history if m.get("role") != "system"]

        trimmed = non_system[-keep_recent:]

        # 在裁剪点添加摘要提示
        summary_note = {
            "role": "system",
            "content": f"[系统] 之前的对话已裁剪（原有 {len(non_system)} 条消息，保留最近 {keep_recent} 条）。如需回顾历史，请查看记忆文件。"
        }

        return system_msgs + [summary_note] + trimmed

    def clear_conversation_history_file(self) -> None:
        """删除对话历史持久化文件"""
        self.provider.clear_conversation_history()


# ===== 兼容旧版的全局单例 API =====

_memory_manager: Optional[MemoryManager] = None
_agent_memory_managers: Dict[str, MemoryManager] = {}


def get_memory_manager(
    base_dir: str = None,
    agent_id: str = None,
    provider: Optional[BaseMemoryProvider] = None,
) -> MemoryManager:
    """获取记忆管理器（按 agent_id 复用实例以保持 RLock 与衰减节流生效）。"""
    if agent_id:
        if provider is not None:
            return MemoryManager(agent_id=agent_id, provider=provider)
        cached = _agent_memory_managers.get(agent_id)
        if cached is None:
            cached = MemoryManager(agent_id=agent_id)
            _agent_memory_managers[agent_id] = cached
        return cached

    # 兼容旧版：全局单例
    global _memory_manager
    if _memory_manager is None:
        _memory_manager = MemoryManager(base_dir=base_dir, provider=provider)
    return _memory_manager
