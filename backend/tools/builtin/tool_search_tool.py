"""Deferred Tool Loading（延迟工具加载）+ `tool_search` 内置工具。

核心动机：
- 注册表已有 64+ 工具（含 MCP 工具可达 100+），全量下发单轮即消耗 ~32,000+ token，
  拖慢 TTFT、稀释模型注意力、挤压上下文窗口。
- 对齐 Claude Code `ToolSearch`：默认只发送高频核心工具（~20 个，~12.7K token），
  其余低频/专用工具（IDE / Cron / SkillPack / Project / ComputerUse / MCP 等）
  保持已注册可执行状态，通过 `tool_search` 按需激活其完整 schema。

Prompt Cache 纪律（铁律）：
1. 核心工具永远按确定性注册顺序排在 `tools` 列表头部；
2. `tool_search` 的 description 携带当前 allowed_tools 下完整的已排序 deferred 名字清单，
   会话内永不因激活某工具而改写（避免修改头部 tool description 击穿整条工具缓存前缀）；
3. 被 `tool_search` 激活的扩展工具严格 **Append-Only** 追加在 `tools` 列表尾部，
   已有前缀字节完全不变；
4. 所有扩展工具均在注册表中直接可执行，即使用户/模型已知参数直接调用也无缝放行。
"""
from __future__ import annotations

import json
import os
import re
import threading
from collections import OrderedDict
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

# 高频核心工具：默认首轮即加载完整 JSON schema
CORE_TOOL_NAMES: frozenset[str] = frozenset({
    # 文件与代码搜索
    "read_file",
    "write_file",
    "edit",
    "multi_edit",
    "grep",
    "glob_search",
    # 终端执行
    "execute_command",
    "command_status",
    # 联网 / 记忆 / 技能
    "web_search",
    "web_extract",
    "recall_memory",
    "create_memory",
    "memory_hub",
    "load_skill",
    # 编排与交互
    "spawn_subagent",
    "ask_user_question",
    "todo_write",
    "canvas_present",
    # 扩展工具发现器自身
    "tool_search",
})

TOOL_SEARCH_NAME = "tool_search"

_TOKEN_RE = re.compile(r"[a-z0-9_]+|[\u4e00-\u9fff]{1,4}")
_MAX_TRACKED_SESSIONS = 512

# 常用中文→英文检索同义词扩展，提升中文指令命中扩展工具的准确率
_ZH_SYNONYMS: Dict[str, Tuple[str, ...]] = {
    "定时": ("cron", "schedule", "sleep"),
    "闹钟": ("cron", "schedule"),
    "日志": ("log", "logs", "frontend_events"),
    "前端": ("frontend", "browser", "preview", "canvas"),
    "浏览器": ("browser", "preview", "web", "canvas"),
    "画布": ("canvas_present", "browser_preview", "canvas"),
    "展示": ("canvas_present", "browser_preview"),
    "预览": ("canvas_present", "browser_preview", "preview"),
    "图集": ("canvas_present", "gallery"),
    "卡片": ("canvas_present", "gallery"),
    "桌面": ("computer_use", "screen", "mouse"),
    "屏幕": ("computer_use", "screen"),
    "音频": ("transcribe", "audio"),
    "语音": ("transcribe", "audio"),
    "转写": ("transcribe", "audio"),
    "历史": ("session_search", "git_log"),
    "会话": ("session_search",),
    "代码": ("code_intelligence", "outline_file", "diagnostics", "typescript", "fast_context"),
    "大纲": ("outline_file",),
    "诊断": ("diagnostics", "typescript"),
    "报错": ("diagnostics", "typescript", "logs"),
    "类型": ("typescript", "diagnostics"),
    "技能": ("skill_pack", "skill"),
    "插件": ("skill_pack", "mcp"),
    "规则": ("project_rules", "project_rule", "memory_hub"),
    "准则": ("memory_hub",),
    "反思": ("memory_hub",),
    "记忆": ("memory_hub", "recall_memory", "create_memory"),
    "工作流": ("project_workflow",),
    "归档": ("archive", "lry_file"),
    "记忆": ("memory_audit", "project_memory"),
    "编辑器": ("ide_",),
    "终端": ("ide_open_terminal", "ide_run_command"),
    "笔记本": ("notebook_edit",),
    "提交": ("git_log", "git_diff", "git_status", "git_blame"),
    "差异": ("git_diff",),
}


def is_deferred_tools_enabled() -> bool:
    """是否启用延迟工具加载（默认开启；设 LIURUYAN_DEFERRED_TOOLS=0 可关闭）。"""
    raw = (os.getenv("LIURUYAN_DEFERRED_TOOLS", "1") or "1").strip().lower()
    return raw not in ("0", "false", "no", "off")


def get_deferred_tools_threshold() -> int:
    """候选工具数超过该阈值时才启用延迟裁剪。

    默认 32：用户手工精挑的 20~32 个自定义白名单（如 25~27 工具）直接全量直出，
    尊重用户的逐项勾选且省去额外发现轮次；而 50+ 工具白名单或「全开」（含上百个 MCP 工具）
    自动触发延迟加载，防止 10万+ token 工具 schema 爆窗。
    """
    raw = (os.getenv("LIURUYAN_DEFERRED_TOOLS_THRESHOLD", "32") or "32").strip()
    try:
        return max(1, int(raw))
    except ValueError:
        return 32


class SessionToolActivationStore:
    """按 session_id 记录已激活的延迟工具（有界 LRU + Append-Only 顺序保证）。"""

    def __init__(self, max_sessions: int = _MAX_TRACKED_SESSIONS) -> None:
        self._max_sessions = max_sessions
        self._lock = threading.Lock()
        self._sessions: "OrderedDict[str, List[str]]" = OrderedDict()

    def activate(self, session_id: Optional[str], tool_names: Iterable[str]) -> List[str]:
        """追加激活工具，返回本次新激活的工具名列表（不重排旧项，保护缓存前缀）。"""
        if not session_id:
            return []
        newly_added: List[str] = []
        with self._lock:
            existing = self._sessions.get(session_id)
            if existing is None:
                existing = []
                self._sessions[session_id] = existing
            else:
                self._sessions.move_to_end(session_id)
            seen = set(existing)
            for name in tool_names:
                s = str(name).strip()
                if s and s not in seen:
                    existing.append(s)
                    seen.add(s)
                    newly_added.append(s)
            while len(self._sessions) > self._max_sessions:
                self._sessions.popitem(last=False)
        return newly_added

    def get_activated(self, session_id: Optional[str]) -> Tuple[str, ...]:
        """返回该 session 已激活的工具名元组（保持 Append-Only 激活顺序）。"""
        if not session_id:
            return ()
        with self._lock:
            existing = self._sessions.get(session_id)
            if not existing:
                return ()
            self._sessions.move_to_end(session_id)
            return tuple(existing)

    def clear(self, session_id: Optional[str]) -> None:
        if not session_id:
            return
        with self._lock:
            self._sessions.pop(session_id, None)

    def clear_all(self) -> None:
        with self._lock:
            self._sessions.clear()


_STORE = SessionToolActivationStore()


def get_tool_activation_store() -> SessionToolActivationStore:
    return _STORE


def parse_mcp_server(tool_name: str) -> Optional[str]:
    """从 `mcp__<server>__<tool>` 提取 MCP server 名；非 MCP 工具返回 None。"""
    if not tool_name or not tool_name.startswith("mcp__"):
        return None
    parts = tool_name.split("__", 2)
    return parts[1] if len(parts) >= 3 and parts[1] else "unknown"


def format_deferred_catalog(deferred_names: Sequence[str]) -> str:
    """生成稳定的延迟工具目录段（附加在 tool_search 描述末尾）。

    - 内置 / IDE 延迟工具：逐名列出（有序、稳定）
    - MCP 延迟工具：≤24 个逐名列出；>24 个（如挂了上百个 MCP 工具）按 server 紧凑聚合，
      把 200 个 MCP 的目录从 ~2000 token 压到 ~150 token，模型仍可用 server 名或功能词检索。
    """
    if not deferred_names:
        return ""
    sorted_names = sorted(deferred_names)
    non_mcp: List[str] = []
    mcp_by_server: Dict[str, List[str]] = {}
    for name in sorted_names:
        srv = parse_mcp_server(name)
        if srv is None:
            non_mcp.append(name)
        else:
            mcp_by_server.setdefault(srv, []).append(name)

    parts: List[str] = []
    if non_mcp:
        parts.append(
            "Deferred builtin/IDE tools: " + ", ".join(non_mcp)
        )

    total_mcp = sum(len(v) for v in mcp_by_server.values())
    if total_mcp > 0:
        if total_mcp <= 24:
            all_mcp = [n for srv in sorted(mcp_by_server) for n in mcp_by_server[srv]]
            parts.append("Deferred MCP tools: " + ", ".join(all_mcp))
        else:
            srv_summaries = [
                f"{srv} ({len(mcp_by_server[srv])} tools)"
                for srv in sorted(mcp_by_server)
            ]
            parts.append(
                f"Deferred MCP tools ({total_mcp} total across {len(mcp_by_server)} servers; "
                f"search by server name or capability): " + ", ".join(srv_summaries)
            )

    if not parts:
        return ""
    return (
        "\n\nAvailable deferred tools (call `tool_search` with keywords or "
        "`select:name1,name2` to load full schemas before calling):\n"
        + "\n".join(parts)
    )


def _expand_terms(query: str) -> Tuple[List[str], List[str]]:
    """把 query 拆成 (required_terms, optional_terms)，含中文同义词扩展。"""
    required: List[str] = []
    optional: List[str] = []
    raw_parts = query.strip().split()
    for part in raw_parts:
        is_req = part.startswith("+") and len(part) > 1
        clean = part[1:] if is_req else part
        low = clean.lower()
        tokens = _TOKEN_RE.findall(low)
        if not tokens and low:
            tokens = [low]
        target = required if is_req else optional
        for tok in tokens:
            if tok not in target:
                target.append(tok)
        # 中文关键词附加英文同义词到 optional
        for zh_key, en_list in _ZH_SYNONYMS.items():
            if zh_key in clean:
                for en in en_list:
                    if en not in optional:
                        optional.append(en)
    return required, optional


def search_deferred_tools(
    tools_map: Dict[str, Dict[str, Any]],
    query: str,
    *,
    allowed_tools: Optional[Iterable[str]] = None,
    max_results: int = 8,
) -> List[Dict[str, Any]]:
    """从注册表中按关键词或 `select:a,b` 检索工具定义。"""
    q = (query or "").strip()
    if not q:
        return []

    allowed_set = {str(n) for n in allowed_tools} if allowed_tools is not None else None
    limit = max(1, min(int(max_results or 8), 20))

    # 1. 精确选择语法：select:tool_a,tool_b
    if q.lower().startswith("select:"):
        raw_names = q[len("select:"):].split(",")
        matched: List[Dict[str, Any]] = []
        seen: set[str] = set()
        for item in raw_names:
            name = item.strip()
            if not name or name in seen or name == TOOL_SEARCH_NAME:
                continue
            if allowed_set is not None and name not in allowed_set:
                continue
            tool = tools_map.get(name)
            if tool is not None:
                matched.append(tool)
                seen.add(name)
                if len(matched) >= limit:
                    break
        return matched

    # 2. 关键词打分检索
    required, optional = _expand_terms(q)
    all_terms = required + optional
    if not all_terms:
        return []

    q_low = q.lower()
    scored: List[Tuple[int, str, Dict[str, Any]]] = []
    for name, tool in tools_map.items():
        if name == TOOL_SEARCH_NAME:
            continue
        if allowed_set is not None and name not in allowed_set:
            continue
        name_low = name.lower()
        name_parts = set(name_low.split("_"))
        desc_low = str(tool.get("description") or "").lower()
        schema = tool.get("input_schema") or {}
        props = schema.get("properties") if isinstance(schema, dict) else {}
        prop_names = " ".join(str(k).lower() for k in props.keys()) if isinstance(props, dict) else ""
        haystack = f"{name_low} {prop_names} {desc_low}"

        # required terms (+term) 必须全部命中
        if required and not all(rt in haystack for rt in required):
            continue

        score = 0
        if q_low == name_low:
            score += 200
        elif q_low in name_low:
            score += 80

        for term in all_terms:
            if term == name_low:
                score += 120
            elif term in name_parts:
                score += 50
            elif term in name_low:
                score += 35
            elif term in prop_names:
                score += 15
            elif term in desc_low:
                score += 10

        # 轻微偏向非核心的延迟工具（核心工具已经加载）
        if score > 0 and name not in CORE_TOOL_NAMES:
            score += 5

        if score > 0:
            scored.append((score, name, tool))

    scored.sort(key=lambda item: (-item[0], item[1]))
    return [item[2] for item in scored[:limit]]


def handle_tool_search(
    query: str,
    max_results: int = 8,
    session_id: Optional[str] = None,
    agent_id: Optional[str] = None,
    **_context: Any,
) -> str:
    """`tool_search` 工具处理器：检索并按会话激活延迟工具的完整 schema。"""
    from .clean_registry import registry

    allowed: Optional[List[str]] = None
    if agent_id:
        try:
            from backend.agent_config import get_agent_manager
            allowed = get_agent_manager().get_allowed_tools(agent_id)
        except Exception:
            allowed = None

    # 兜底从 ContextVar 取 session_id
    sid = session_id
    if not sid:
        try:
            from backend.llm_client import _current_session_id_var
            sid = _current_session_id_var.get()
        except Exception:
            sid = None

    matches = search_deferred_tools(
        registry.tools,
        query,
        allowed_tools=allowed,
        max_results=max_results,
    )

    if not matches:
        return json.dumps(
            {
                "query": query,
                "matched_count": 0,
                "activated": [],
                "message": "No matching tools found. Try broader keywords or check the available deferred tools list.",
            },
            ensure_ascii=False,
        )

    matched_names = [m["name"] for m in matches]
    newly_activated = _STORE.activate(sid, matched_names) if sid else []

    summaries = []
    for tool in matches:
        desc = str(tool.get("description") or "").strip()
        first_line = desc.splitlines()[0][:240] if desc else ""
        schema = tool.get("input_schema") or {}
        summaries.append({
            "name": tool["name"],
            "summary": first_line,
            "input_schema": schema,
        })

    return json.dumps(
        {
            "query": query,
            "matched_count": len(summaries),
            "activated": matched_names,
            "newly_activated_for_session": newly_activated,
            "note": "Full schemas for these tools are now active for subsequent turns in this session and ready to call.",
            "tools": summaries,
        },
        ensure_ascii=False,
    )
