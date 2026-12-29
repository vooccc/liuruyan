"""ACP 协议事件与配置选项的纯函数翻译层。

职责边界：
- 把 ACP `session/update` 通知翻译为柳如烟统一运行时事件：
  `content` / `thinking` / `tool_call` / `tool_result` / `system_notice` / `turn_usage`
- 把 ACP `session/new` / `session/load` 返回的 `configOptions` / `modes` / `models`
  按标准 `category`（model / thought_level / mode）归一提取，屏蔽各家字段命名差异
  （例如 agy=`thought_level`、Claude=`effort`、Codex=`reasoning_effort`）。
- 纯函数 + 轻量按轮次去重器，不依赖任何全局单例或网络 I/O。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

_WIN_SLASH_DRIVE_RE = re.compile(r"^/([A-Za-z]:[\\/].*)$")

# 已知思考强度 config_id 兜底集合（当上游未填 category 字段时）
_THOUGHT_LEVEL_IDS = frozenset({"thought_level", "effort", "reasoning_effort", "thinking_level"})
_MODEL_IDS = frozenset({"model", "model_id"})
_MODE_IDS = frozenset({"mode", "permission_mode"})

# 映射到前端展示友好的标准工具名
_KIND_TO_TOOL_NAME = {
    "read": "read_file",
    "edit": "edit_file",
    "delete": "delete_file",
    "move": "move_file",
    "search": "grep",
    "execute": "execute_command",
    "fetch": "web_extract",
    "think": "thinking",
}


_SUBAGENT_TITLES = frozenset({
    "running start_subagent",
    "run start_subagent?",
    "run start_subagent",
    "running invoke_subagent",
    "run invoke_subagent?",
    "run invoke_subagent",
    "start_subagent",
    "invoke_subagent",
    "spawn_subagent",
    "spawn_agent",
})

_SWARM_ACTION_TOOL_NAMES = {
    "post_message": "swarm_post",
    "read_board": "swarm_board",
    "swarm_wait": "swarm_wait",
    "send_message": "subagent_message",
    "manage_subagents": "manage_subagents",
}

# 跨 ACP 引擎的声明式步骤/待办工具名集合（Antigravity / Claude Code / Codex）
_TODO_TOOL_TITLES = frozenset({
    "update_steps",
    "todo_write",
    "todowrite",
    "update_plan",
})

_TODO_STATUS_ALIASES = {
    "pending": "pending",
    "todo": "pending",
    "queued": "pending",
    "not_started": "pending",
    "open": "pending",
    "in_progress": "in_progress",
    "in-progress": "in_progress",
    "inprogress": "in_progress",
    "doing": "in_progress",
    "running": "in_progress",
    "working": "in_progress",
    "active": "in_progress",
    "completed": "completed",
    "complete": "completed",
    "done": "completed",
    "finished": "completed",
    "success": "completed",
    "succeeded": "completed",
    "failed": "failed",
    "fail": "failed",
    "error": "failed",
    "blocked": "failed",
    "stale": "stale",
    "cancelled": "stale",
    "canceled": "stale",
    "skipped": "stale",
}

_TODO_VALID_PRIORITIES = frozenset({"high", "medium", "low"})


def _strip_run_prefix(title: str) -> str:
    t = (title or "").strip()
    t = re.sub(r"^(?:running|run)\s+", "", t, flags=re.IGNORECASE)
    return t.rstrip("?").strip()


def _normalize_todo_items(raw_items: Any) -> Optional[List[Dict[str, Any]]]:
    """将各 ACP 引擎的 steps / plan / todos 条目归一为柳如烟 `todo_write` 标准项列表。"""
    if not isinstance(raw_items, list):
        return None
    normalized: List[Dict[str, Any]] = []
    for raw in raw_items:
        item = _to_plain(raw)
        if not isinstance(item, dict):
            continue
        title = ""
        for key in ("title", "content", "step", "subject", "name"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                title = val.strip()
                break
        if not title:
            continue

        raw_status = item.get("status")
        status = (
            _TODO_STATUS_ALIASES.get(raw_status.strip().lower(), "pending")
            if isinstance(raw_status, str) and raw_status.strip()
            else "pending"
        )
        entry: Dict[str, Any] = {"title": title, "status": status}

        raw_id = item.get("id")
        if raw_id is None:
            raw_id = item.get("task_id")
        if raw_id is not None:
            cleaned_id = str(raw_id).lstrip("#").strip()
            if cleaned_id:
                entry["id"] = cleaned_id

        raw_desc = item.get("description")
        if isinstance(raw_desc, str) and raw_desc.strip():
            entry["description"] = raw_desc.strip()

        raw_prio = item.get("priority")
        if isinstance(raw_prio, str) and raw_prio.strip().lower() in _TODO_VALID_PRIORITIES:
            prio = raw_prio.strip().lower()
            if prio != "medium":
                entry["priority"] = prio

        raw_owner = item.get("owner")
        if isinstance(raw_owner, str) and raw_owner.strip():
            entry["owner"] = raw_owner.strip()

        normalized.append(entry)
    return normalized


def _extract_todo_items_from_input(raw_input: Any) -> Optional[List[Dict[str, Any]]]:
    """从工具入参字典中提取 steps / todos / plan / tasks / entries 列表。"""
    plain = _to_plain(raw_input)
    if not isinstance(plain, dict):
        return None
    for key in ("todos", "steps", "plan", "tasks", "entries", "items"):
        if key in plain and isinstance(plain[key], list):
            return _normalize_todo_items(plain[key])
    return None


def _todo_items_signature(todos: List[Dict[str, Any]]) -> Tuple[Tuple[str, str, str], ...]:
    return tuple((t["title"], t["status"], str(t.get("priority") or "")) for t in todos)


def _build_todo_write_result_json(todos: List[Dict[str, Any]]) -> str:
    """构造与原生 `_handle_todo_write` 同口径的结构化 JSON 结果（纯函数兜底视图）。"""
    summary: Dict[str, int] = {
        "total": len(todos),
        "pending": 0,
        "in_progress": 0,
        "completed": 0,
        "failed": 0,
    }
    stale = 0
    compact: List[Dict[str, Any]] = []
    for idx, t in enumerate(todos):
        st = str(t.get("status") or "pending")
        if st in summary:
            summary[st] += 1
        elif st == "stale":
            stale += 1
        view: Dict[str, Any] = {
            "title": t["title"],
            "status": st,
            "position": idx,
        }
        if t.get("id"):
            view["id"] = str(t["id"])
        if t.get("description"):
            view["description"] = t["description"]
        if t.get("priority") and t["priority"] != "medium":
            view["priority"] = t["priority"]
        if t.get("owner"):
            view["owner"] = t["owner"]
        compact.append(view)
    if stale:
        summary["stale"] = stale
    return json.dumps(
        {"success": True, "summary": summary, "todos": compact},
        ensure_ascii=False,
    )


def _detect_todo_tool(
    tool_kind: str,
    title: str,
    plain_in: Any,
    meta: Any = None,
) -> bool:
    """识别非 MCP 的声明式执行计划工具（Antigravity update_steps / Claude TodoWrite / Codex update_plan）。"""
    kind_l = (tool_kind or "").strip().lower()
    if kind_l not in ("", "other", "think"):
        return False
    if isinstance(meta, dict) and meta.get("is_mcp_tool_call") is True:
        return False
    stripped_l = _strip_run_prefix(title).lower()
    if stripped_l in _TODO_TOOL_TITLES:
        return True
    head = stripped_l.split(":", 1)[0].strip()
    if head in _TODO_TOOL_TITLES and _extract_todo_items_from_input(plain_in) is not None:
        return True
    return False


def _detect_subagent_or_swarm(
    tool_kind: str,
    title: str,
    plain_in: Any,
    meta: Any = None,
) -> Optional[str]:
    """识别 Antigravity / Claude Code / Codex 的内部子代理与 Swarm 协同调用。"""
    kind_l = (tool_kind or "").strip().lower()
    if kind_l not in ("", "other", "think", "read"):
        return None

    # 跳过外部 MCP 同名工具
    if isinstance(meta, dict) and meta.get("is_mcp_tool_call") is True:
        return None

    title_l = (title or "").strip().lower()
    stripped_l = _strip_run_prefix(title).lower()
    in_dict = plain_in if isinstance(plain_in, dict) else {}

    # 1. Antigravity invoke_subagent / start_subagent
    if title_l in _SUBAGENT_TITLES or stripped_l in _SUBAGENT_TITLES:
        return "spawn_subagent"

    # 2. Antigravity swarm（区分 add 拉起子 worker vs 其它协同动作）
    agy_meta = meta.get("antigravity") if isinstance(meta, dict) else None
    swarm_meta = agy_meta.get("swarm") if isinstance(agy_meta, dict) else None
    swarm_tool = str(swarm_meta.get("tool") or "").strip().lower() if isinstance(swarm_meta, dict) else ""
    if not swarm_tool and stripped_l in ("swarm", "post_message", "read_board", "swarm_wait"):
        swarm_tool = stripped_l

    if swarm_tool == "swarm":
        action = str(
            (swarm_meta.get("action") if isinstance(swarm_meta, dict) else None)
            or in_dict.get("action")
            or ""
        ).strip().lower()
        return "spawn_subagent" if action == "add" else "swarm"

    if swarm_tool in _SWARM_ACTION_TOOL_NAMES:
        return _SWARM_ACTION_TOOL_NAMES[swarm_tool]

    if stripped_l in _SWARM_ACTION_TOOL_NAMES:
        return _SWARM_ACTION_TOOL_NAMES[stripped_l]

    # 3. Claude Code / Codex 子代理（Agent / Task，含 subagent_type 或 prompt+description）
    if (
        stripped_l in ("agent", "task", "subagent")
        or title_l.startswith("agent:")
        or title_l.startswith("task:")
        or (
            isinstance(in_dict.get("subagent_type"), str)
            and bool(in_dict.get("subagent_type", "").strip())
        )
    ):
        if any(k in in_dict for k in ("prompt", "Prompt", "description", "task", "subagent_type")):
            return "spawn_subagent"

    return None


def _infer_display_tool_name(
    tool_kind: str,
    title: str,
    raw_input: Any,
    meta: Any = None,
) -> str:
    """区分同属 ACP `kind=search` 的联网搜索与本地代码 grep，并识别子代理/Swarm 活动。"""
    kind_l = (tool_kind or "").strip().lower()
    title_l = (title or "").strip().lower()
    plain_in = _to_plain(raw_input)

    subagent_name = _detect_subagent_or_swarm(kind_l, title, plain_in, meta=meta)
    if subagent_name:
        return subagent_name

    if _detect_todo_tool(kind_l, title, plain_in, meta=meta):
        return "todo_write"

    if kind_l == "search":
        is_web = (
            "web" in title_l
            or "search_web" in title_l
            or "google" in title_l
            or (
                isinstance(plain_in, dict)
                and ("query" in plain_in or "search_query" in plain_in or "q" in plain_in)
                and "pattern" not in plain_in
                and "glob" not in plain_in
            )
        )
        return "web_search" if is_web else "grep"

    if kind_l == "fetch":
        return "web_extract"

    mapped = _KIND_TO_TOOL_NAME.get(kind_l)
    if mapped:
        return mapped

    cleaned = _strip_run_prefix(title)
    if cleaned:
        return cleaned.split()[0]
    return kind_l or "tool"


def normalize_acp_path(file_path: str) -> str:
    """修正部分 ACP server 在 Windows 上吐出的 `/C:/foo` 前导斜杠路径。"""
    if not file_path:
        return file_path
    m = _WIN_SLASH_DRIVE_RE.match(file_path)
    if m:
        return m.group(1).replace("/", "\\")
    return file_path


def _get(obj: Any, *names: str, default: Any = None) -> Any:
    """兼容 Pydantic model（snake_case）与原始 dict（camelCase / snake_case）。"""
    if obj is None:
        return default
    for name in names:
        if isinstance(obj, dict):
            if name in obj and obj[name] is not None:
                return obj[name]
        else:
            val = getattr(obj, name, None)
            if val is not None:
                return val
    return default


def _to_plain(obj: Any) -> Any:
    if obj is None or isinstance(obj, (str, int, float, bool)):
        return obj
    if hasattr(obj, "model_dump"):
        return obj.model_dump(exclude_none=True)
    if isinstance(obj, dict):
        return {k: _to_plain(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_to_plain(v) for v in obj]
    return str(obj)


@dataclass
class ConfigOptionItem:
    value: str
    name: str
    description: str = ""

    def to_dict(self) -> Dict[str, str]:
        return {
            "value": self.value,
            "name": self.name,
            "description": self.description,
        }


@dataclass
class AcpConfigCatalog:
    """按标准 category 归一后的会话可选配置目录。"""

    model_config_id: Optional[str] = None
    current_model: Optional[str] = None
    models: List[ConfigOptionItem] = field(default_factory=list)

    thought_config_id: Optional[str] = None
    current_thought_level: Optional[str] = None
    thought_levels: List[ConfigOptionItem] = field(default_factory=list)

    mode_config_id: Optional[str] = None
    current_mode: Optional[str] = None
    modes: List[ConfigOptionItem] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "model_config_id": self.model_config_id,
            "current_model": self.current_model,
            "models": [m.to_dict() for m in self.models],
            "thought_config_id": self.thought_config_id,
            "current_thought_level": self.current_thought_level,
            "thought_levels": [t.to_dict() for t in self.thought_levels],
            "mode_config_id": self.mode_config_id,
            "current_mode": self.current_mode,
            "modes": [m.to_dict() for m in self.modes],
        }

    @classmethod
    def from_dict(cls, raw: Any) -> "AcpConfigCatalog":
        if not isinstance(raw, dict):
            return cls()

        def _parse_items(rows: Any) -> List[ConfigOptionItem]:
            out: List[ConfigOptionItem] = []
            if not isinstance(rows, list):
                return out
            for item in rows:
                if not isinstance(item, dict):
                    continue
                val = str(item.get("value") or "").strip()
                if not val:
                    continue
                out.append(
                    ConfigOptionItem(
                        value=val,
                        name=str(item.get("name") or val),
                        description=str(item.get("description") or ""),
                    )
                )
            return out

        return cls(
            model_config_id=raw.get("model_config_id") or None,
            current_model=raw.get("current_model") or None,
            models=_parse_items(raw.get("models")),
            thought_config_id=raw.get("thought_config_id") or None,
            current_thought_level=raw.get("current_thought_level") or None,
            thought_levels=_parse_items(raw.get("thought_levels")),
            mode_config_id=raw.get("mode_config_id") or None,
            current_mode=raw.get("current_mode") or None,
            modes=_parse_items(raw.get("modes")),
        )


def _extract_select_options(raw_options: Any) -> List[ConfigOptionItem]:
    """解析 ACP SessionConfigSelectOption（平铺列表或分组列表）。"""
    items: List[ConfigOptionItem] = []
    if not isinstance(raw_options, list):
        return items
    for entry in raw_options:
        # 分组结构：{group, name, options: [...]}
        sub = _get(entry, "options")
        if isinstance(sub, list):
            items.extend(_extract_select_options(sub))
            continue
        val = _get(entry, "value", "id")
        if not val:
            continue
        name = _get(entry, "name", "label") or str(val)
        desc = _get(entry, "description") or ""
        items.append(ConfigOptionItem(value=str(val), name=str(name), description=str(desc)))
    return items


def extract_config_catalog(session_resp: Any) -> AcpConfigCatalog:
    """从 `session/new` / `session/load` / `session/resume` 响应中提取统一配置目录。

    优先级：
    1. 标准 `config_options`（按 `category` 精确识别 model / thought_level / mode，再按 id 兜底）
    2. 兼容老字段 `modes` / `models`
    """
    catalog = AcpConfigCatalog()

    config_options = _get(session_resp, "config_options", "configOptions") or []
    if isinstance(config_options, list):
        for opt in config_options:
            opt_id = str(_get(opt, "id") or "")
            category = str(_get(opt, "category") or "").lower()
            cur_val = _get(opt, "current_value", "currentValue")
            raw_opts = _get(opt, "options")
            parsed = _extract_select_options(raw_opts)

            if category == "model" or (not category and opt_id in _MODEL_IDS):
                catalog.model_config_id = opt_id or "model"
                catalog.current_model = str(cur_val) if cur_val is not None else None
                catalog.models = parsed
            elif category == "thought_level" or (not category and opt_id in _THOUGHT_LEVEL_IDS):
                catalog.thought_config_id = opt_id
                catalog.current_thought_level = str(cur_val) if cur_val is not None else None
                catalog.thought_levels = parsed
            elif category == "mode" or (not category and opt_id in _MODE_IDS):
                catalog.mode_config_id = opt_id or "mode"
                catalog.current_mode = str(cur_val) if cur_val is not None else None
                catalog.modes = parsed

    # 兜底：若 config_options 没含 modes，尝试读顶层 modes
    if not catalog.modes:
        modes_block = _get(session_resp, "modes")
        if modes_block is not None:
            cur_mode = _get(modes_block, "current_mode_id", "currentModeId")
            avail = _get(modes_block, "available_modes", "availableModes") or []
            catalog.current_mode = str(cur_mode) if cur_mode else catalog.current_mode
            catalog.modes = [
                ConfigOptionItem(
                    value=str(_get(m, "id", "value") or ""),
                    name=str(_get(m, "name") or _get(m, "id", "value") or ""),
                    description=str(_get(m, "description") or ""),
                )
                for m in avail
                if _get(m, "id", "value")
            ]

    # 兜底：若 config_options 没含 models，尝试读顶层 models
    if not catalog.models:
        models_block = _get(session_resp, "models")
        if models_block is not None:
            cur_model = _get(models_block, "current_model_id", "currentModelId")
            avail = _get(models_block, "available_models", "availableModels") or []
            catalog.current_model = str(cur_model) if cur_model else catalog.current_model
            catalog.models = [
                ConfigOptionItem(
                    value=str(_get(m, "model_id", "modelId", "id") or ""),
                    name=str(_get(m, "name") or _get(m, "model_id", "modelId", "id") or ""),
                    description=str(_get(m, "description") or ""),
                )
                for m in avail
                if _get(m, "model_id", "modelId", "id")
            ]

    return catalog


def _extract_tool_input(
    raw_input: Any,
    title: str,
    locations: Any,
    tool_name: str = "",
) -> Dict[str, Any]:
    """把各家 ACP 工具的 rawInput + locations 归一为简洁可读的 input dict。"""
    plain = _to_plain(raw_input)
    if tool_name == "todo_write":
        todos = _extract_todo_items_from_input(plain)
        clean_todo_in: Dict[str, Any] = {}
        if todos is not None:
            clean_todo_in["todos"] = todos
        if isinstance(plain, dict) and plain.get("merge") is True:
            clean_todo_in["merge"] = True
        return clean_todo_in

    result: Dict[str, Any] = {}
    if isinstance(plain, dict):
        result.update(plain)
        # 规范化常见路径字段
        for k in ("path", "Path", "file_path", "filePath", "TargetFile", "target_file", "AbsolutePath"):
            if isinstance(result.get(k), str):
                result[k] = normalize_acp_path(result[k])
    elif plain is not None and str(plain).strip():
        result["input"] = str(plain)

    # 子代理 / Swarm Worker 活动标准化：让前端 toolDisplayLabel 呈现清晰的「角色: 任务」摘要
    if tool_name == "spawn_subagent":
        role = (
            result.get("role")
            or result.get("Role")
            or result.get("subagent_type")
            or result.get("TypeName")
        )
        swarm_name = str(result.get("name") or "").strip().lstrip("@")
        if not role and swarm_name:
            tasks_list = result.get("tasks") if isinstance(result.get("tasks"), list) else []
            n_val = result.get("n") if isinstance(result.get("n"), int) else 0
            count = max(len(tasks_list), n_val)
            role = f"@{swarm_name} (×{count})" if count > 1 else f"@{swarm_name}"
        if role and "role" not in result:
            result["role"] = str(role).strip()

        task_text = (
            result.get("task")
            or result.get("description")
            or result.get("brief")
            or result.get("Prompt")
            or result.get("prompt")
        )
        if isinstance(task_text, str) and task_text.strip() and "task" not in result:
            first_line = task_text.strip().splitlines()[0].strip()
            result["task"] = first_line[:160]

    if isinstance(locations, list) and locations:
        first_path = _get(locations[0], "path")
        if first_path and "path" not in result:
            result["path"] = normalize_acp_path(str(first_path))

    if title and "title" not in result and "command" not in result and "CommandLine" not in result:
        result["_title"] = title
    return result


def _extract_tool_result_payload(
    update: Any,
    tool_name: str,
    *,
    buffered_output: str = "",
    exit_code: Optional[int] = None,
) -> str:
    """将 ACP `tool_call_update` 的 content / rawOutput 转为字符串结果（支持原生 FileDiffCard）。"""
    status = str(_get(update, "status") or "completed").lower()
    content_blocks = _get(update, "content") or []

    # 1. 优先检测 diff 块 → 构造柳如烟 FileDiffCard 原生 sentinel JSON
    if isinstance(content_blocks, list):
        for blk in content_blocks:
            btype = str(_get(blk, "type") or "").lower()
            if btype == "diff":
                diff_path = normalize_acp_path(str(_get(blk, "path") or ""))
                old_text = str(_get(blk, "old_text", "oldText") or "")
                new_text = str(_get(blk, "new_text", "newText") or "")
                if diff_path:
                    try:
                        from backend.tools.builtin.file_diff import build_file_diff_payload
                        diff_obj = build_file_diff_payload(
                            path=diff_path,
                            before=old_text,
                            after=new_text,
                            extra={"success": status != "failed", "source": "acp"},
                        )
                        return json.dumps(diff_obj, ensure_ascii=False)
                    except Exception:
                        pass

    # 2. 收集文本内容块
    text_parts: List[str] = []
    if isinstance(content_blocks, list):
        for blk in content_blocks:
            btype = str(_get(blk, "type") or "").lower()
            if btype == "content":
                inner = _get(blk, "content")
                inner_text = _get(inner, "text")
                if inner_text:
                    text_parts.append(str(inner_text))
            elif btype == "text":
                t = _get(blk, "text")
                if t:
                    text_parts.append(str(t))
            elif btype == "terminal":
                tid = _get(blk, "terminal_id", "terminalId")
                if tid:
                    text_parts.append(f"[terminal {tid}]")

    if text_parts:
        joined = "\n".join(text_parts).strip()
        if status == "failed" and not joined.lower().startswith("error"):
            return f"[failed] {joined}"
        return joined

    # 3. 回退到 rawOutput
    raw_out = _get(update, "raw_output", "rawOutput")
    if raw_out is not None:
        plain = _to_plain(raw_out)
        if isinstance(plain, dict):
            for key in ("output", "combinedOutput", "formatted_output", "text", "stdout", "stderr", "error"):
                val = plain.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()
            return json.dumps(plain, ensure_ascii=False)[:4000]
        if isinstance(plain, str) and plain.strip():
            return plain.strip()[:4000]

    # 4. 回退到流式 _meta.terminal_output_delta / terminal_output 累积缓冲（如 @agentclientprotocol/codex-acp）
    if buffered_output and buffered_output.strip():
        out = buffered_output.strip()
        if len(out) > 4000:
            out = out[:4000] + "\n…（输出已截断）"
        if exit_code is not None and exit_code != 0 and f"exit {exit_code}" not in out.lower():
            return f"[exit {exit_code}]\n{out}"
        if status == "failed" and not out.lower().startswith("error"):
            return f"[failed] {out}"
        return out

    if status == "failed":
        return (
            f"工具 {tool_name} 执行失败 (exit {exit_code})"
            if exit_code is not None
            else f"工具 {tool_name} 执行失败"
        )
    if status == "cancelled":
        return f"工具 {tool_name} 已取消"
    if exit_code is not None:
        return f"已完成 (exit {exit_code})"
    return "已完成"


_MAX_BUFFERED_TOOL_OUTPUT_CHARS = 16000


class AcpTurnEventTranslator:
    """单轮次有状态翻译器（每轮实例化一个，绝不跨轮复用或共享）。

    职责：
    - 跟踪本轮已开启的 tool_call_id 对应的展示名
    - 累积 `_meta.terminal_output_delta` / `terminal_output` / `terminal_exit` 等流式终端输出
    - 避免重复的 tool_call_update(in_progress) 产出多余 tool_result
    - 当流结束时补齐仍未闭环的工具卡片，避免前端永远转圈
    """

    def __init__(self) -> None:
        self._tool_names: Dict[str, str] = {}
        self._emitted_tool_calls: set[str] = set()
        self._emitted_tool_results: set[str] = set()
        self._tool_output_buffers: Dict[str, List[str]] = {}
        self._tool_output_lens: Dict[str, int] = {}
        self._tool_exit_codes: Dict[str, int] = {}
        self._todo_items_by_call: Dict[str, List[Dict[str, Any]]] = {}
        self._plan_seq: int = 0
        self._last_plan_signature: Optional[Tuple[Tuple[str, str, str], ...]] = None
        self.last_usage_model: Optional[str] = None
        self.last_turn_usage: Optional[Dict[str, Any]] = None

    def _remember_todo_input(self, tc_id: str, tool_name: str, raw_in: Any) -> None:
        if tool_name != "todo_write":
            return
        todos = _extract_todo_items_from_input(raw_in)
        if todos is not None:
            self._todo_items_by_call[tc_id] = todos

    def _resolve_tool_result_text(
        self,
        tc_id: str,
        tool_name: str,
        update: Any,
        *,
        buffered_output: str,
        exit_code: Optional[int],
    ) -> str:
        status = str(_get(update, "status") or "completed").lower()
        cached_todos = self._todo_items_by_call.pop(tc_id, None)
        if tool_name == "todo_write" and status not in ("failed", "cancelled") and cached_todos is not None:
            self._last_plan_signature = _todo_items_signature(cached_todos)
            return _build_todo_write_result_json(cached_todos)
        return _extract_tool_result_payload(
            update,
            tool_name,
            buffered_output=buffered_output,
            exit_code=exit_code,
        )

    def _collect_meta_output(self, tc_id: str, meta: Any) -> None:
        if not tc_id or not isinstance(meta, dict):
            return
        for key in ("terminal_output_delta", "terminal_output", "mcp_output_delta"):
            entry = meta.get(key)
            if isinstance(entry, dict):
                chunk = entry.get("data")
                if chunk is None:
                    chunk = entry.get("output") or entry.get("text")
            elif isinstance(entry, str):
                chunk = entry
            else:
                chunk = None
            if isinstance(chunk, str) and chunk:
                cur_len = self._tool_output_lens.get(tc_id, 0)
                if cur_len < _MAX_BUFFERED_TOOL_OUTPUT_CHARS:
                    remain = _MAX_BUFFERED_TOOL_OUTPUT_CHARS - cur_len
                    piece = chunk[:remain]
                    self._tool_output_buffers.setdefault(tc_id, []).append(piece)
                    self._tool_output_lens[tc_id] = cur_len + len(piece)
        term_exit = meta.get("terminal_exit")
        if isinstance(term_exit, dict):
            ec = term_exit.get("exit_code")
            if ec is None:
                ec = term_exit.get("exitCode")
            if isinstance(ec, int) and not isinstance(ec, bool):
                self._tool_exit_codes[tc_id] = ec

    def _consume_buffered_output(self, tc_id: str) -> tuple[str, Optional[int]]:
        chunks = self._tool_output_buffers.pop(tc_id, None) or []
        self._tool_output_lens.pop(tc_id, None)
        exit_code = self._tool_exit_codes.pop(tc_id, None)
        return "".join(chunks), exit_code

    def translate(self, update: Any) -> List[Dict[str, Any]]:
        kind = str(_get(update, "session_update", "sessionUpdate", "type") or "")
        events: List[Dict[str, Any]] = []

        if kind == "agent_message_chunk":
            content = _get(update, "content")
            text = _get(content, "text")
            if text:
                events.append({"type": "content", "text": str(text)})
            return events

        if kind == "agent_thought_chunk":
            content = _get(update, "content")
            text = _get(content, "text")
            if text:
                events.append({"type": "thinking", "text": str(text)})
            return events

        if kind == "tool_call":
            tc_id = str(_get(update, "tool_call_id", "toolCallId") or "")
            if not tc_id:
                return events
            tool_kind = str(_get(update, "kind") or "other").lower()
            title = str(_get(update, "title") or "")
            raw_in = _get(update, "raw_input", "rawInput")
            meta = _to_plain(_get(update, "field_meta", "_meta", "meta"))
            self._collect_meta_output(tc_id, meta)
            tool_name = _infer_display_tool_name(tool_kind, title, raw_in, meta=meta)
            self._tool_names[tc_id] = tool_name
            self._remember_todo_input(tc_id, tool_name, raw_in)
            if tc_id not in self._emitted_tool_calls:
                self._emitted_tool_calls.add(tc_id)
                locations = _get(update, "locations")
                events.append({
                    "type": "tool_call",
                    "id": tc_id,
                    "tool_use_id": tc_id,
                    "name": tool_name,
                    "input": _extract_tool_input(raw_in, title, locations, tool_name=tool_name),
                })
            # 某些实现会在首次 tool_call 直接带 completed/failed 状态
            status = str(_get(update, "status") or "").lower()
            if status in ("completed", "failed", "cancelled") and tc_id not in self._emitted_tool_results:
                self._emitted_tool_results.add(tc_id)
                buf_out, exit_code = self._consume_buffered_output(tc_id)
                events.append({
                    "type": "tool_result",
                    "tool_use_id": tc_id,
                    "name": tool_name,
                    "result": self._resolve_tool_result_text(
                        tc_id,
                        tool_name,
                        update,
                        buffered_output=buf_out,
                        exit_code=exit_code,
                    ),
                })
            return events

        if kind == "tool_call_update":
            tc_id = str(_get(update, "tool_call_id", "toolCallId") or "")
            if not tc_id:
                return events
            tool_kind = str(_get(update, "kind") or "").lower()
            title = str(_get(update, "title") or "")
            raw_in = _get(update, "raw_input", "rawInput")
            meta = _to_plain(_get(update, "field_meta", "_meta", "meta"))
            self._collect_meta_output(tc_id, meta)
            tool_name = (
                self._tool_names.get(tc_id)
                or _infer_display_tool_name(tool_kind, title, raw_in, meta=meta)
            )
            self._tool_names.setdefault(tc_id, tool_name)
            self._remember_todo_input(tc_id, tool_name, raw_in)

            # 若之前未收到 tool_call，先补发一个 tool_call 避免前端孤儿 tool_result
            if tc_id not in self._emitted_tool_calls:
                self._emitted_tool_calls.add(tc_id)
                events.append({
                    "type": "tool_call",
                    "id": tc_id,
                    "tool_use_id": tc_id,
                    "name": tool_name,
                    "input": _extract_tool_input(raw_in, title, _get(update, "locations"), tool_name=tool_name),
                })

            status = str(_get(update, "status") or "").lower()
            if status in ("completed", "failed", "cancelled") and tc_id not in self._emitted_tool_results:
                self._emitted_tool_results.add(tc_id)
                buf_out, exit_code = self._consume_buffered_output(tc_id)
                events.append({
                    "type": "tool_result",
                    "tool_use_id": tc_id,
                    "name": tool_name,
                    "result": self._resolve_tool_result_text(
                        tc_id,
                        tool_name,
                        update,
                        buffered_output=buf_out,
                        exit_code=exit_code,
                    ),
                })
            return events

        if kind == "plan":
            # 标准 ACP `plan` 通知（Claude Code TodoWrite/Task*、Codex turn/plan/updated、
            # 以及合规自定义 ACP 引擎）统一翻译为柳如烟原生 `todo_write` 契约，直接复用任务卡片全链路。
            raw_entries = _get(update, "entries")
            todos = _normalize_todo_items(raw_entries)
            if todos is None:
                return events
            if not todos and self._last_plan_signature is None:
                return events
            sig = _todo_items_signature(todos)
            if sig == self._last_plan_signature:
                return events
            self._last_plan_signature = sig
            self._plan_seq += 1
            tc_id = f"acp_plan_{self._plan_seq}"
            events.append({
                "type": "tool_call",
                "id": tc_id,
                "tool_use_id": tc_id,
                "name": "todo_write",
                "input": {"todos": todos},
            })
            events.append({
                "type": "tool_result",
                "tool_use_id": tc_id,
                "name": "todo_write",
                "result": _build_todo_write_result_json(todos),
            })
            return events

        if kind == "usage_update":
            used = _get(update, "used")
            size = _get(update, "size")
            meta = _to_plain(_get(update, "field_meta", "_meta", "meta"))
            if isinstance(meta, dict):
                hint_model = meta.get("_claude/model") or meta.get("model")
                if isinstance(hint_model, str) and hint_model.strip():
                    self.last_usage_model = hint_model.strip()
                # Antigravity (agy v1.6.4+) 通过 usage_update._meta.antigravity.turnUsage
                # 传递本轮真实 Token 明细（其 PromptResult 本身不携带 usage 字段）。
                # 严禁将 usage_update.used（上下文窗口占用量）当成本轮增量消耗。
                turn_usage_raw = None
                agy_meta = meta.get("antigravity")
                if isinstance(agy_meta, dict):
                    turn_usage_raw = agy_meta.get("turnUsage") or agy_meta.get("turn_usage")
                if turn_usage_raw is None:
                    turn_usage_raw = meta.get("turnUsage") or meta.get("turn_usage")
                if isinstance(turn_usage_raw, dict):
                    if any(
                        _nonneg_int(turn_usage_raw, k) > 0
                        for k in (
                            "inputTokens", "input_tokens",
                            "outputTokens", "output_tokens",
                            "cachedReadTokens", "cached_read_tokens",
                            "cachedWriteTokens", "cached_write_tokens",
                            "thoughtTokens", "thought_tokens",
                            "totalTokens", "total_tokens",
                        )
                    ):
                        self.last_turn_usage = dict(turn_usage_raw)
            if used is not None:
                events.append({
                    "type": "acp_usage",
                    "used": int(used),
                    "size": int(size) if size is not None else 0,
                })
            return events

        return events

    def finalize_pending_tools(self) -> List[Dict[str, Any]]:
        """轮次结束时，为尚未收到终态的工具调用补发 completed，防止卡片永久挂起。"""
        events: List[Dict[str, Any]] = []
        for tc_id in list(self._emitted_tool_calls):
            if tc_id not in self._emitted_tool_results:
                self._emitted_tool_results.add(tc_id)
                buf_out, exit_code = self._consume_buffered_output(tc_id)
                tool_name = self._tool_names.get(tc_id, "tool")
                cached_todos = self._todo_items_by_call.pop(tc_id, None)
                if tool_name == "todo_write" and cached_todos is not None:
                    self._last_plan_signature = _todo_items_signature(cached_todos)
                    result_text = _build_todo_write_result_json(cached_todos)
                else:
                    result_text = (
                        buf_out.strip()[:4000]
                        if buf_out and buf_out.strip()
                        else (f"已完成 (exit {exit_code})" if exit_code is not None else "已完成")
                    )
                events.append({
                    "type": "tool_result",
                    "tool_use_id": tc_id,
                    "name": tool_name,
                    "result": result_text,
                })
        return events


def _nonneg_int(obj: Any, *names: str) -> int:
    val = _get(obj, *names)
    if val is None or isinstance(val, bool):
        return 0
    try:
        n = int(val)
    except (TypeError, ValueError):
        return 0
    return n if n > 0 else 0


def _normalize_acp_usage_bucket(raw: Any, *, engine_id: str) -> Optional[Dict[str, int]]:
    """将 ACP `Usage` / `_meta.quota.token_count` 归一为柳如烟统一四项口径（不重复算缓存，不漏思考 token）。

    跨引擎实测口径：
    - claude (`claude-agent-acp`): `inputTokens` 已排除缓存；`outputTokens` 已含思考。
    - codex (`codex-acp`): `toTokenCount` 已排除缓存；`outputTokens` 已含 `reasoningOutputTokens`。
    - gemini (`gemini --acp`): `inputTokens` = `promptTokenCount`（含缓存）；`outputTokens` = `candidatesTokenCount`（不含 `thoughtTokens`）。
    - antigravity / 其他自定义 ACP 引擎: 结合 `totalTokens` 代数一致性自动消歧。
    """
    if raw is None:
        return None
    if not isinstance(raw, dict) and not hasattr(raw, "__dict__") and not hasattr(raw, "model_dump"):
        return None

    in_raw = _nonneg_int(raw, "input_tokens", "inputTokens", "prompt_tokens", "promptTokens")
    out_raw = _nonneg_int(raw, "output_tokens", "outputTokens", "completion_tokens", "completionTokens")
    cr_raw = _nonneg_int(
        raw,
        "cached_read_tokens",
        "cachedReadTokens",
        "cached_input_tokens",
        "cachedInputTokens",
        "cache_read_input_tokens",
        "cacheReadInputTokens",
        "cached_tokens",
        "cachedTokens",
    )
    cc_raw = _nonneg_int(
        raw,
        "cached_write_tokens",
        "cachedWriteTokens",
        "cache_write_input_tokens",
        "cacheWriteInputTokens",
        "cache_creation_input_tokens",
        "cacheCreationInputTokens",
    )
    thought_raw = _nonneg_int(
        raw,
        "thought_tokens",
        "thoughtTokens",
        "reasoning_output_tokens",
        "reasoningOutputTokens",
        "reasoning_tokens",
        "reasoningTokens",
    )
    total_raw = _nonneg_int(raw, "total_tokens", "totalTokens")

    eid = (engine_id or "").strip().lower()
    if eid == "gemini":
        # gemini-cli 的 inputTokens 含 cachedReadTokens，outputTokens 不含 thoughtTokens
        input_tokens = (in_raw - cr_raw - cc_raw) if in_raw >= (cr_raw + cc_raw) else in_raw
        output_tokens = out_raw + thought_raw
    elif eid in ("claude", "codex"):
        # claude-agent-acp 与 codex-acp 均已将 inputTokens 扣除缓存且 outputTokens 含推理
        input_tokens = in_raw
        output_tokens = out_raw
        if (
            total_raw > 0
            and thought_raw > 0
            and (in_raw + cr_raw + cc_raw + out_raw + thought_raw) == total_raw
        ):
            output_tokens = out_raw + thought_raw
    else:
        # antigravity 或自定义引擎：按 totalTokens 一致性精确消歧
        cache_sum = cr_raw + cc_raw
        sum_excl_in_incl_thought = in_raw + cache_sum + out_raw
        sum_excl_in_excl_thought = in_raw + cache_sum + out_raw + thought_raw
        can_subtract_cache = cache_sum > 0 and in_raw >= cache_sum
        sum_incl_in_incl_thought = in_raw + out_raw
        sum_incl_in_excl_thought = in_raw + out_raw + thought_raw

        if total_raw > 0:
            if total_raw == sum_excl_in_incl_thought:
                input_tokens, output_tokens = in_raw, out_raw
            elif thought_raw > 0 and total_raw == sum_excl_in_excl_thought:
                input_tokens, output_tokens = in_raw, out_raw + thought_raw
            elif can_subtract_cache and thought_raw > 0 and total_raw == sum_incl_in_excl_thought:
                input_tokens, output_tokens = in_raw - cache_sum, out_raw + thought_raw
            elif can_subtract_cache and total_raw == sum_incl_in_incl_thought:
                input_tokens, output_tokens = in_raw - cache_sum, out_raw
            else:
                input_tokens, output_tokens = in_raw, out_raw
        else:
            input_tokens = in_raw
            output_tokens = out_raw

    if not (input_tokens or output_tokens or cr_raw or cc_raw):
        return None
    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read": cr_raw,
        "cache_create": cc_raw,
    }


def extract_acp_turn_usage_entries(
    prompt_response: Any,
    *,
    engine_id: str,
    fallback_model: Optional[str] = None,
    fallback_turn_usage: Optional[Any] = None,
) -> List[Dict[str, Any]]:
    """从 ACP `PromptResponse` 或 `usage_update._meta.antigravity.turnUsage` 提取本轮真实 Token 消耗明细。

    原则：
    - 绝不估算或伪造；上游未返回真实用量时返回空列表。
    - 绝不拿 `usage_update.used`（上下文窗口占用量）冒充本轮新增消耗。
    - 当 `_meta.quota.model_usage` 含完整分模型统计（例如 Claude Code 主模型 + Haiku 子代理）
      且未丢失缓存/总量时，按实际模型分别入账；否则使用顶层 `PromptResponse.usage`。
    - 当 `PromptResponse` 不带 `usage`（如 Antigravity `agy` v1.6.4）时，回退到本轮
      `usage_update._meta.antigravity.turnUsage`（若两者同时存在只取 `PromptResponse`，绝不双算）。
    """
    if prompt_response is None and fallback_turn_usage is None:
        return []

    clean_fallback = str(fallback_model or "").strip()
    if not clean_fallback or clean_fallback == "default":
        clean_fallback = f"acp:{engine_id}"

    usage_obj = _get(prompt_response, "usage") if prompt_response is not None else None
    meta = _get(prompt_response, "field_meta", "_meta", "meta") if prompt_response is not None else None
    primary = _normalize_acp_usage_bucket(usage_obj, engine_id=engine_id)

    quota = _get(meta, "quota") if meta is not None else None
    if quota is not None:
        raw_model_usage = _get(quota, "model_usage", "modelUsage")
        if isinstance(raw_model_usage, list) and raw_model_usage and (engine_id or "").lower() != "gemini":
            parsed_rows: List[Dict[str, Any]] = []
            for row in raw_model_usage:
                tc = _get(row, "token_count", "tokenCount", "usage")
                bucket = _normalize_acp_usage_bucket(tc, engine_id=engine_id)
                if bucket is None:
                    continue
                m_name = str(_get(row, "model", "model_id", "modelId") or "").strip() or clean_fallback
                parsed_rows.append({"model": m_name, **bucket})
            if parsed_rows:
                mu_total = sum(
                    r["input_tokens"] + r["output_tokens"] + r["cache_read"] + r["cache_create"]
                    for r in parsed_rows
                )
                mu_cache = sum(r["cache_read"] + r["cache_create"] for r in parsed_rows)
                primary_total = sum(primary.values()) if primary else 0
                primary_cache = (primary["cache_read"] + primary["cache_create"]) if primary else 0
                if mu_total >= primary_total and mu_cache >= primary_cache:
                    return parsed_rows

        if primary is None:
            primary = _normalize_acp_usage_bucket(_get(quota, "token_count", "tokenCount"), engine_id=engine_id)

    if primary is None and meta is not None:
        agy_meta = _get(meta, "antigravity")
        meta_turn = (
            _get(agy_meta, "turnUsage", "turn_usage")
            if agy_meta is not None
            else None
        ) or _get(meta, "turnUsage", "turn_usage") or _get(meta, "usage")
        primary = _normalize_acp_usage_bucket(meta_turn, engine_id=engine_id)

    if primary is None and fallback_turn_usage is not None:
        primary = _normalize_acp_usage_bucket(fallback_turn_usage, engine_id=engine_id)

    if primary is None:
        return []
    return [{"model": clean_fallback, **primary}]
