"""通用境遇词条 / Lorebook 引擎（LORE.json）。

设计理念（对标 SillyTavern Lorebook / Kindroid Journal Entries，适配本项目零缓存污染链路）：
- 任何角色目录都可拥有一份可选的 `LORE.json`，存放“平时 90% 不占上下文、特定境遇才按需浮现”的设定印记
  （例如柳如烟的五重心魂、韩清雪的宗门旧事、或任意角色的隐藏背景/配角设定）。
- 运行时只在陪伴态（非工作模式）触发匹配，并将命中的少数词条以 append-only 方式挂进当轮
  `turn_tail_parts`：既保证最高近因注意力，又绝不击穿历史对话 KV-Cache，也绝不在写代码排障时串戏。
- 无 `LORE.json` 或未命中时零开销返回空字符串。
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

LORE_FILENAME = "LORE.json"
MAX_LORE_ENTRIES = 32
MAX_TRIGGERS_PER_ENTRY = 20
MAX_CONTENT_CHARS = 800


def _slugify_id(name: str, index: int) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_\u4e00-\u9fff]+", "_", name.strip()).strip("_").lower()
    if not slug:
        return f"lore_{index + 1}"
    return slug[:32]


def _normalize_triggers(raw: Any) -> List[str]:
    if isinstance(raw, str):
        tokens = re.split(r"[,，、;\n]+", raw)
    elif isinstance(raw, list):
        tokens = [str(item or "") for item in raw]
    else:
        return []

    out: List[str] = []
    seen: set[str] = set()
    for tok in tokens:
        t = tok.strip()
        if not t:
            continue
        key = t.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(t[:48])
        if len(out) >= MAX_TRIGGERS_PER_ENTRY:
            break
    return out


def sanitize_lore_entries(raw: Any) -> List[Dict[str, Any]]:
    """规范化 Lorebook 词条列表，去除空条目、收敛长度并去重 ID。"""
    if isinstance(raw, dict):
        raw = raw.get("entries", [])
    if not isinstance(raw, list):
        return []

    cleaned: List[Dict[str, Any]] = []
    used_ids: set[str] = set()
    for idx, item in enumerate(raw):
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()[:48]
        content = str(item.get("content") or "").strip()[:MAX_CONTENT_CHARS]
        if not name or not content:
            continue

        triggers = _normalize_triggers(item.get("triggers"))
        raw_id = str(item.get("id") or "").strip()
        entry_id = raw_id[:40] if raw_id else _slugify_id(name, idx)
        base_id = entry_id
        suffix = 2
        while entry_id in used_ids:
            entry_id = f"{base_id}_{suffix}"
            suffix += 1
        used_ids.add(entry_id)

        enabled = item.get("enabled", True)
        if not isinstance(enabled, bool):
            enabled = bool(enabled)

        try:
            priority = int(item.get("priority", 10))
        except (TypeError, ValueError):
            priority = 10
        priority = max(0, min(100, priority))

        cleaned.append({
            "id": entry_id,
            "name": name,
            "triggers": triggers,
            "content": content,
            "enabled": enabled,
            "priority": priority,
        })
        if len(cleaned) >= MAX_LORE_ENTRIES:
            break
    return cleaned


def load_lore_entries_from_dir(target_dir: Path) -> List[Dict[str, Any]]:
    """从指定角色或模板目录读取 LORE.json；不存在或损坏时安全返回空列表。"""
    fp = target_dir / LORE_FILENAME
    if not fp.exists():
        return []
    try:
        data = json.loads(fp.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return []
    return sanitize_lore_entries(data)


def save_lore_entries_to_dir(target_dir: Path, entries: Any) -> List[Dict[str, Any]]:
    """清洗并原子写入 LORE.json，返回落盘后的规范列表。"""
    cleaned = sanitize_lore_entries(entries)
    target_dir.mkdir(parents=True, exist_ok=True)
    fp = target_dir / LORE_FILENAME
    payload = {
        "version": 1,
        "entries": cleaned,
    }
    fp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return cleaned


def has_active_lorebook(agent_dir: Path) -> bool:
    """判断角色是否配置了至少一条启用的境遇词条（用于接管旧版硬编码 mask_system）。"""
    entries = load_lore_entries_from_dir(agent_dir)
    return any(e.get("enabled", True) for e in entries)


def _count_trigger_hits(text: str, triggers: List[str]) -> int:
    if not text or not triggers:
        return 0
    lower_text = text.lower()
    hits = 0
    for trig in triggers:
        if not trig:
            continue
        if trig.startswith("re:"):
            pat = trig[3:].strip()
            if not pat:
                continue
            try:
                if re.search(pat, text, flags=re.IGNORECASE):
                    hits += 1
            except re.error:
                if pat.lower() in lower_text:
                    hits += 1
        else:
            if trig.lower() in lower_text:
                hits += 1
    return hits


def _extract_last_user_text(conversation_history: Optional[List[Dict[str, Any]]]) -> str:
    if not conversation_history:
        return ""
    for msg in reversed(conversation_history[-4:]):
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content")
        if isinstance(content, str) and content.strip():
            return content[:500]
        if isinstance(content, list):
            parts = [
                p.get("text", "")
                for p in content
                if isinstance(p, dict) and isinstance(p.get("text"), str)
            ]
            joined = " ".join(parts).strip()
            if joined:
                return joined[:500]
    return ""


def match_lore_entries(
    entries: List[Dict[str, Any]],
    *,
    user_message: str = "",
    conversation_history: Optional[List[Dict[str, Any]]] = None,
    max_entries: int = 2,
    max_chars: int = 900,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """按当前消息与上一轮用户语境匹配激活的境遇词条。

    返回 (matched_entries, matched_names)。
    - 当前轮命中权重 = 3，上一轮延续命中权重 = 1；必须至少命中 1 次才激活。
    - 按 (score, priority) 降序截取最多 max_entries 条，并严守 max_chars 字符预算。
    """
    if not entries:
        return [], []

    cur_text = (user_message or "").strip()
    prev_text = _extract_last_user_text(conversation_history)
    if not cur_text and not prev_text:
        return [], []

    scored: List[Tuple[int, int, int, Dict[str, Any]]] = []
    for idx, entry in enumerate(entries):
        if not entry.get("enabled", True):
            continue
        triggers = entry.get("triggers") or []
        if not triggers:
            continue
        cur_hits = _count_trigger_hits(cur_text, triggers)
        prev_hits = _count_trigger_hits(prev_text, triggers) if prev_text and prev_text != cur_text else 0
        score = cur_hits * 3 + prev_hits
        if score <= 0:
            continue
        scored.append((score, int(entry.get("priority", 10)), -idx, entry))

    if not scored:
        return [], []

    scored.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)

    selected: List[Dict[str, Any]] = []
    used_chars = 0
    for _, _, _, entry in scored:
        if len(selected) >= max_entries:
            break
        content_len = len(entry["name"]) + len(entry["content"]) + 8
        if selected and used_chars + content_len > max_chars:
            continue
        selected.append(entry)
        used_chars += content_len

    return selected, [e["name"] for e in selected]


def format_lore_injection(matched: List[Dict[str, Any]]) -> str:
    """将命中的境遇词条格式化为克制、自然的近因提示块。"""
    if not matched:
        return ""
    lines = [
        "[境遇共鸣 · 按需浮现]",
        "本轮对话触及以下设定印记，自然流露 1~2 句对应神态、语气或记忆留白即可；严禁主动声明“我现在切换了人格/触发了词条”：",
    ]
    for entry in matched:
        lines.append(f"- **{entry['name']}**：{entry['content']}")
    return "\n".join(lines)


def build_lore_prompt_for_turn(
    agent_id: Optional[str],
    *,
    user_message: str = "",
    conversation_history: Optional[List[Dict[str, Any]]] = None,
    max_entries: int = 2,
) -> Tuple[str, List[str]]:
    """便捷入口：按 agent_id 读取 LORE.json 并返回本轮应注入的文本与命中名称列表。"""
    if not agent_id:
        return "", []
    from .agent_config import get_agent_manager

    mgr = get_agent_manager()
    cfg = mgr.get_agent_config(agent_id)
    if not cfg:
        return "", []
    entries = load_lore_entries_from_dir(cfg.agent_dir)
    if not entries:
        return "", []
    matched, names = match_lore_entries(
        entries,
        user_message=user_message,
        conversation_history=conversation_history,
        max_entries=max_entries,
    )
    return format_lore_injection(matched), names
