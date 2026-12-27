"""结构化行为准则与错题本（Reflection Lessons v2）。

设计目标（治旧版反思流水账 + 30% 盲目骰子抽查 + 暴力截尾）：
1. 精准定位：不记用户画像（归 USER.md）、不记伙伴印象（归 peers.json）、不记项目流水账；
   只沉淀能直接改变下次行为的可执行准则：`触发场景 (trigger) → 下次怎么做 (rule)`。
2. 定长去重护栏：
   - 每角色硬上限 15 条（MAX_LESSONS = 15）；
   - 同分类且触发场景高度相似时自动覆写合并并累加 `hits`（印证次数），避免重复流水账；
   - 超限时仅淘汰非置顶、最低频、最久未更新的条目，置顶（pinned）铁律永不淘汰；
   - 全链路过 Secret Guard（scrub_text）。
3. 零破坏兼容投影：
   - 权威结构存储于 `<agent_dir>/memory/reflections.json`；
   - 每次变更自动将精简高密度的 Markdown 清单投影写入 `REFLECTIONS.md`，
     无缝复用既有 System Prompt 注入、会话快照冻结与 AutoDream 资产快照体系。
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .memory_secret_guard import scrub_text

logger = logging.getLogger(__name__)

_LESSONS_FILENAME = "reflections.json"
_SCHEMA_VERSION = 1

CAT_PITFALL = "pitfall"
CAT_COLLAB = "collab"
CAT_STYLE = "style"

VALID_CATEGORIES = (CAT_PITFALL, CAT_COLLAB, CAT_STYLE)

CATEGORY_LABELS: Dict[str, str] = {
    CAT_PITFALL: "避坑",
    CAT_COLLAB: "协作",
    CAT_STYLE: "表达",
}

_CATEGORY_ALIASES: Dict[str, str] = {
    "pitfall": CAT_PITFALL,
    "bug": CAT_PITFALL,
    "error": CAT_PITFALL,
    "lesson": CAT_PITFALL,
    "避坑": CAT_PITFALL,
    "踩坑": CAT_PITFALL,
    "教训": CAT_PITFALL,
    "collab": CAT_COLLAB,
    "workflow": CAT_COLLAB,
    "process": CAT_COLLAB,
    "协作": CAT_COLLAB,
    "约定": CAT_COLLAB,
    "流程": CAT_COLLAB,
    "style": CAT_STYLE,
    "tone": CAT_STYLE,
    "communication": CAT_STYLE,
    "表达": CAT_STYLE,
    "沟通": CAT_STYLE,
    "风格": CAT_STYLE,
}

MAX_LESSONS = 15
MAX_TRIGGER_CHARS = 48
MAX_RULE_CHARS = 120
MAX_EVIDENCE_CHARS = 70

_SIMILARITY_MERGE_THRESHOLD = 0.58

_MANAGED_HEADER_MARKER = "<!-- reflection-lessons:v2 -->"

_AGENT_LOCKS: Dict[str, threading.RLock] = {}
_AGENT_LOCKS_GUARD = threading.Lock()


def _lock_for(agent_id: str) -> threading.RLock:
    key = str(agent_id or "default")
    with _AGENT_LOCKS_GUARD:
        lock = _AGENT_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _AGENT_LOCKS[key] = lock
        return lock


def _now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def normalize_category(raw: Optional[str]) -> str:
    cleaned = str(raw or "").strip().lower()
    return _CATEGORY_ALIASES.get(cleaned, CAT_PITFALL)


def _clean_text(text: Any, limit: int) -> str:
    if text is None:
        return ""
    cleaned = scrub_text(str(text))
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > limit:
        return cleaned[: limit - 1].rstrip() + "…"
    return cleaned


def _bigrams(text: str) -> set[str]:
    norm = re.sub(r"[\s，,。\.：:；;、！？!\?「」『』（）()\[\]`'\"_-]+", "", (text or "").lower())
    if len(norm) < 2:
        return {norm} if norm else set()
    return {norm[i : i + 2] for i in range(len(norm) - 1)}


def _trigger_similarity(a: str, b: str) -> float:
    sa, sb = _bigrams(a), _bigrams(b)
    if not sa or not sb:
        return 0.0
    inter = len(sa & sb)
    union = len(sa | sb)
    return inter / union if union else 0.0


def _resolve_lessons_path(agent_id: str) -> Path:
    aid = str(agent_id or "default").strip() or "default"
    try:
        from backend.agent_config import get_agent_manager

        cfg = get_agent_manager().get_agent_config(aid)
        if cfg is not None:
            mem_dir = cfg.memory_dir
            mem_dir.mkdir(parents=True, exist_ok=True)
            return mem_dir / _LESSONS_FILENAME
    except Exception as exc:
        logger.debug("[reflection_lessons] agent_config resolve failed for %s: %s", aid, exc)

    from backend import paths

    fallback_dir = paths.memory_dir() / "reflections"
    fallback_dir.mkdir(parents=True, exist_ok=True)
    return fallback_dir / f"{aid}.json"


def _normalize_lesson(raw: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    trigger = _clean_text(raw.get("trigger"), MAX_TRIGGER_CHARS)
    rule = _clean_text(raw.get("rule"), MAX_RULE_CHARS)
    if not trigger or not rule:
        return None
    cat = normalize_category(raw.get("category"))
    now = _now_iso()
    return {
        "id": str(raw.get("id") or f"les_{uuid.uuid4().hex[:8]}"),
        "category": cat,
        "category_label": CATEGORY_LABELS[cat],
        "trigger": trigger,
        "rule": rule,
        "evidence": _clean_text(raw.get("evidence"), MAX_EVIDENCE_CHARS),
        "pinned": bool(raw.get("pinned", False)),
        "hits": max(1, int(raw.get("hits") or 1)),
        "source": str(raw.get("source") or "agent"),
        "created_at": str(raw.get("created_at") or now),
        "updated_at": str(raw.get("updated_at") or now),
    }


def _sort_lessons(lessons: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """置顶优先 → 印证次数高优先 → 最近更新优先。"""
    return sorted(
        lessons,
        key=lambda x: (
            0 if x.get("pinned") else 1,
            -int(x.get("hits") or 1),
            str(x.get("updated_at") or ""),
        ),
    )


def _load_store(agent_id: str) -> List[Dict[str, Any]]:
    path = _resolve_lessons_path(agent_id)
    if not path.exists():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        items = raw.get("lessons") if isinstance(raw, dict) else []
        out: List[Dict[str, Any]] = []
        if isinstance(items, list):
            for it in items:
                norm = _normalize_lesson(it)
                if norm:
                    out.append(norm)
        return _sort_lessons(out)
    except Exception as exc:
        logger.warning("[reflection_lessons] failed to load %s: %s", path, exc)
        return []


def _save_store(agent_id: str, lessons: List[Dict[str, Any]]) -> None:
    path = _resolve_lessons_path(agent_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    payload = json.dumps(
        {"version": _SCHEMA_VERSION, "lessons": lessons},
        ensure_ascii=False,
        indent=2,
    )
    tmp.write_text(payload, encoding="utf-8")
    os.replace(tmp, path)


def render_lessons_markdown(lessons: List[Dict[str, Any]]) -> str:
    """将结构化准则渲染为极紧凑、高信噪比的 REFLECTIONS.md 投影。"""
    if not lessons:
        return ""
    lines = [
        _MANAGED_HEADER_MARKER,
        "# 行为准则与错题本",
        "",
        "> 命中以下触发场景时优先执行对应准则（限量沉淀，非流水账）。",
        "",
    ]
    for item in _sort_lessons(lessons):
        cat_label = CATEGORY_LABELS.get(item["category"], "避坑")
        badges = [cat_label]
        if item.get("pinned"):
            badges.append("置顶")
        if int(item.get("hits") or 1) >= 2:
            badges.append(f"×{item['hits']}")
        badge_str = " · ".join(badges)
        lines.append(f"- **[{badge_str}]** {item['trigger']} → {item['rule']}")
    return "\n".join(lines) + "\n"


def _sync_projection_to_markdown(agent_id: str, lessons: List[Dict[str, Any]]) -> None:
    try:
        from backend.memory_manager import get_memory_manager

        mm = get_memory_manager(agent_id=agent_id)
        mm.write_reflections(render_lessons_markdown(lessons))
    except Exception as exc:
        logger.debug("[reflection_lessons] projection write skipped for %s: %s", agent_id, exc)
    try:
        from backend.agent import invalidate_session_context_snapshot

        invalidate_session_context_snapshot(agent_id=agent_id)
    except Exception:
        pass


def is_managed_reflections_markdown(content: Optional[str]) -> bool:
    """判断 REFLECTIONS.md 文本是否由 v2 结构化行为准则投影生成。"""
    return bool(content and _MANAGED_HEADER_MARKER in content)


def _consolidate_raw_lessons(raw_items: List[Any]) -> Dict[str, Any]:
    """对原始准则列表执行确定性清洗、同类去重合并与上限裁剪（纯内存，不写盘）。"""
    normalized: List[Dict[str, Any]] = []
    dropped_invalid = 0
    for item in raw_items:
        norm = _normalize_lesson(item)
        if norm is not None:
            normalized.append(norm)
        else:
            dropped_invalid += 1

    # 优先保留：置顶 > 高频 hits > 最近更新
    candidates = sorted(normalized, key=lambda x: str(x.get("updated_at") or ""), reverse=True)
    candidates.sort(key=lambda x: (0 if x.get("pinned") else 1, -int(x.get("hits") or 1)))

    deduped: List[Dict[str, Any]] = []
    merged_count = 0
    for cand in candidates:
        matched_idx: Optional[int] = None
        best_score = 0.0
        for idx, kept in enumerate(deduped):
            if kept["category"] != cand["category"]:
                continue
            score = _trigger_similarity(kept["trigger"], cand["trigger"])
            if score >= _SIMILARITY_MERGE_THRESHOLD and score > best_score:
                best_score = score
                matched_idx = idx
        if matched_idx is not None:
            target = deduped[matched_idx]
            target["hits"] = int(target.get("hits") or 1) + int(cand.get("hits") or 1)
            target["pinned"] = bool(target.get("pinned")) or bool(cand.get("pinned"))
            if not target.get("evidence") and cand.get("evidence"):
                target["evidence"] = cand["evidence"]
            target["updated_at"] = max(
                str(target.get("updated_at") or ""),
                str(cand.get("updated_at") or ""),
            )
            merged_count += 1
        else:
            deduped.append(dict(cand))

    evicted_count = 0
    while len(deduped) > MAX_LESSONS:
        unpinned = [(idx, it) for idx, it in enumerate(deduped) if not it.get("pinned")]
        pool = unpinned if unpinned else list(enumerate(deduped))
        evict_idx, _ = min(
            pool,
            key=lambda pair: (
                int(pair[1].get("hits") or 1),
                str(pair[1].get("updated_at") or ""),
            ),
        )
        deduped.pop(evict_idx)
        evicted_count += 1

    consolidated = _sort_lessons(deduped)
    json_changed = (
        dropped_invalid > 0
        or merged_count > 0
        or evicted_count > 0
        or raw_items != consolidated
    )
    return {
        "lessons": consolidated,
        "merged_count": merged_count,
        "evicted_count": evicted_count,
        "dropped_invalid": dropped_invalid,
        "json_changed": json_changed,
    }


def _read_raw_lessons_file(lessons_path: Path) -> Optional[List[Any]]:
    if not lessons_path.is_file():
        return None
    try:
        raw = json.loads(lessons_path.read_text(encoding="utf-8"))
        items = raw.get("lessons") if isinstance(raw, dict) else None
        return items if isinstance(items, list) else []
    except Exception as exc:
        logger.warning("[reflection_lessons] failed to read %s: %s", lessons_path, exc)
        return None


def audit_lessons_at_path(lessons_path: Path, reflections_markdown: str = "") -> Dict[str, Any]:
    """供 AutoDream 体检阶段只读诊断 v2 行为准则与 REFLECTIONS.md 投影状态。"""
    marker_present = is_managed_reflections_markdown(reflections_markdown)
    raw_items = _read_raw_lessons_file(lessons_path)

    if raw_items is None:
        return {
            "managed_v2": marker_present,
            "lesson_count": 0,
            "duplicate_count": 0,
            "overflow_count": 0,
            "projection_out_of_sync": False,
            "needs_consolidate": False,
        }

    plan = _consolidate_raw_lessons(raw_items)
    consolidated = plan["lessons"]
    managed_v2 = marker_present or len(consolidated) > 0
    if not managed_v2:
        return {
            "managed_v2": False,
            "lesson_count": 0,
            "duplicate_count": 0,
            "overflow_count": 0,
            "projection_out_of_sync": False,
            "needs_consolidate": False,
        }

    expected_md = render_lessons_markdown(consolidated)
    projection_out_of_sync = (reflections_markdown or "").strip() != expected_md.strip()
    needs_consolidate = bool(plan["json_changed"] or projection_out_of_sync)
    return {
        "managed_v2": True,
        "lesson_count": len(consolidated),
        "duplicate_count": plan["merged_count"],
        "overflow_count": plan["evicted_count"],
        "projection_out_of_sync": projection_out_of_sync,
        "needs_consolidate": needs_consolidate,
    }


def consolidate_lessons_at_path(
    lessons_path: Path,
    *,
    agent_id: str = "default",
) -> Dict[str, Any]:
    """按显式路径对 reflections.json 做确定性清洗/去重/限容，并返回最新投影文本。"""
    aid = str(agent_id or "default").strip() or "default"
    with _lock_for(aid):
        raw_items = _read_raw_lessons_file(lessons_path)
        if raw_items is None:
            return {
                "changed_json": False,
                "merged_count": 0,
                "evicted_count": 0,
                "lessons": [],
                "markdown": "",
            }
        plan = _consolidate_raw_lessons(raw_items)
        consolidated = plan["lessons"]
        if plan["json_changed"]:
            lessons_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = lessons_path.with_suffix(".json.tmp")
            payload = json.dumps(
                {"version": _SCHEMA_VERSION, "lessons": consolidated},
                ensure_ascii=False,
                indent=2,
            )
            tmp.write_text(payload, encoding="utf-8")
            os.replace(tmp, lessons_path)
        return {
            "changed_json": bool(plan["json_changed"]),
            "merged_count": int(plan["merged_count"]),
            "evicted_count": int(plan["evicted_count"]),
            "lessons": consolidated,
            "markdown": render_lessons_markdown(consolidated),
        }


def get_legacy_reflections_markdown(agent_id: str) -> str:
    """若 REFLECTIONS.md 存在且并非 v2 托管投影，则返回旧版原始文本供用户查看/一键清理。"""
    try:
        from backend.memory_manager import get_memory_manager

        raw = (get_memory_manager(agent_id=agent_id).read_reflections() or "").strip()
        if not raw or is_managed_reflections_markdown(raw):
            return ""
        return raw
    except Exception:
        return ""


def clear_legacy_reflections(agent_id: str) -> bool:
    """清空旧版流水账 REFLECTIONS.md；若已有 v2 结构化准则则重新同步投影。"""
    aid = str(agent_id or "default")
    with _lock_for(aid):
        lessons = _load_store(aid)
        _sync_projection_to_markdown(aid, lessons)
        return True


def list_lessons(agent_id: str) -> Tuple[List[Dict[str, Any]], str]:
    """返回 `(结构化准则列表, 遗留旧版 markdown 或空串)`。"""
    aid = str(agent_id or "default")
    with _lock_for(aid):
        lessons = _load_store(aid)
        legacy = "" if lessons else get_legacy_reflections_markdown(aid)
        return lessons, legacy


def upsert_lesson(
    agent_id: str,
    *,
    trigger: str,
    rule: str,
    category: Optional[str] = None,
    evidence: Optional[str] = None,
    lesson_id: Optional[str] = None,
    pinned: Optional[bool] = None,
    source: str = "agent",
) -> Dict[str, Any]:
    """新增或合并精修一条行为准则，自动维护上限并同步 REFLECTIONS.md 投影。"""
    aid = str(agent_id or "default").strip() or "default"
    clean_trigger = _clean_text(trigger, MAX_TRIGGER_CHARS)
    clean_rule = _clean_text(rule, MAX_RULE_CHARS)
    if len(clean_trigger) < 2:
        raise ValueError("trigger（触发场景）不能为空且至少 2 个字")
    if len(clean_rule) < 4:
        raise ValueError("rule（下次怎么做）不能为空且至少 4 个字")

    cat = normalize_category(category)
    clean_evidence = _clean_text(evidence, MAX_EVIDENCE_CHARS) if evidence is not None else None
    now = _now_iso()

    with _lock_for(aid):
        lessons = _load_store(aid)
        target_idx: Optional[int] = None
        action_taken = "created"

        if lesson_id:
            for idx, item in enumerate(lessons):
                if item["id"] == lesson_id:
                    target_idx = idx
                    action_taken = "updated"
                    break

        if target_idx is None:
            # 同分类触发场景高度相似 → 覆写精修 + 印证次数 +1，拒绝制造重复流水账
            best_score = 0.0
            best_idx: Optional[int] = None
            for idx, item in enumerate(lessons):
                if item["category"] != cat:
                    continue
                score = _trigger_similarity(item["trigger"], clean_trigger)
                if score > best_score:
                    best_score = score
                    best_idx = idx
            if best_idx is not None and best_score >= _SIMILARITY_MERGE_THRESHOLD:
                target_idx = best_idx
                action_taken = "merged"

        if target_idx is not None:
            existing = dict(lessons[target_idx])
            existing["category"] = cat
            existing["category_label"] = CATEGORY_LABELS[cat]
            existing["trigger"] = clean_trigger
            existing["rule"] = clean_rule
            if clean_evidence is not None:
                existing["evidence"] = clean_evidence
            if pinned is not None:
                existing["pinned"] = bool(pinned)
            if action_taken == "merged" or source == "agent":
                existing["hits"] = int(existing.get("hits") or 1) + 1
            existing["source"] = source
            existing["updated_at"] = now
            lessons[target_idx] = existing
            saved_item = existing
        else:
            saved_item = {
                "id": f"les_{uuid.uuid4().hex[:8]}",
                "category": cat,
                "category_label": CATEGORY_LABELS[cat],
                "trigger": clean_trigger,
                "rule": clean_rule,
                "evidence": clean_evidence or "",
                "pinned": bool(pinned) if pinned is not None else False,
                "hits": 1,
                "source": source,
                "created_at": now,
                "updated_at": now,
            }
            lessons.append(saved_item)

            # 超限时淘汰最低价值（非置顶、最低 hits、最久未更新）的条目
            if len(lessons) > MAX_LESSONS:
                unpinned = [
                    (idx, it)
                    for idx, it in enumerate(lessons)
                    if not it.get("pinned") and it["id"] != saved_item["id"]
                ]
                if unpinned:
                    evict_idx, _ = min(
                        unpinned,
                        key=lambda pair: (
                            int(pair[1].get("hits") or 1),
                            str(pair[1].get("updated_at") or ""),
                        ),
                    )
                    lessons.pop(evict_idx)
                else:
                    # 极端情况全部置顶，退而求其次移除新插入以外最早的一条
                    lessons = lessons[-MAX_LESSONS:]

        lessons = _sort_lessons(lessons)
        _save_store(aid, lessons)
        _sync_projection_to_markdown(aid, lessons)
        return {
            "ok": True,
            "action": action_taken,
            "lesson": saved_item,
            "total": len(lessons),
            "max_lessons": MAX_LESSONS,
        }


def update_lesson(
    agent_id: str,
    lesson_id: str,
    *,
    trigger: Optional[str] = None,
    rule: Optional[str] = None,
    category: Optional[str] = None,
    evidence: Optional[str] = None,
    pinned: Optional[bool] = None,
) -> Optional[Dict[str, Any]]:
    """按 ID 局部编辑或置顶/取消置顶某条行为准则。"""
    aid = str(agent_id or "default").strip() or "default"
    with _lock_for(aid):
        lessons = _load_store(aid)
        for idx, item in enumerate(lessons):
            if item["id"] != lesson_id:
                continue
            updated = dict(item)
            if trigger is not None:
                ct = _clean_text(trigger, MAX_TRIGGER_CHARS)
                if len(ct) < 2:
                    raise ValueError("trigger（触发场景）不能为空且至少 2 个字")
                updated["trigger"] = ct
            if rule is not None:
                cr = _clean_text(rule, MAX_RULE_CHARS)
                if len(cr) < 4:
                    raise ValueError("rule（下次怎么做）不能为空且至少 4 个字")
                updated["rule"] = cr
            if category is not None:
                cat = normalize_category(category)
                updated["category"] = cat
                updated["category_label"] = CATEGORY_LABELS[cat]
            if evidence is not None:
                updated["evidence"] = _clean_text(evidence, MAX_EVIDENCE_CHARS)
            if pinned is not None:
                updated["pinned"] = bool(pinned)
            updated["updated_at"] = _now_iso()
            lessons[idx] = updated
            lessons = _sort_lessons(lessons)
            _save_store(aid, lessons)
            _sync_projection_to_markdown(aid, lessons)
            return updated
    return None


def delete_lesson(agent_id: str, lesson_id: str) -> bool:
    """按 ID 删除某条行为准则并刷新 REFLECTIONS.md 投影。"""
    aid = str(agent_id or "default").strip() or "default"
    with _lock_for(aid):
        lessons = _load_store(aid)
        next_lessons = [it for it in lessons if it["id"] != lesson_id]
        if len(next_lessons) == len(lessons):
            return False
        _save_store(aid, next_lessons)
        _sync_projection_to_markdown(aid, next_lessons)
        return True
