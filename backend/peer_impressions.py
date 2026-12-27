"""第一人称伙伴印象记忆（Peer Memory）。

设计原则：
1. 第一人称、非对称存储：每个角色维护自己私有的 `<agent_dir>/memory/peers.json`，
   记录“我眼中的其他伙伴”，不依赖全局硬编码好感度公式。
2. 0 Token 确定性骨架：共同参会次数（按 scene_id / run_id 去重）、最近共事时间、
   合作议题与对方担任的角色由代码精确记账，熟悉度自然演进：
   stranger（陌生）→ acquaintance（初识）→ familiar（熟络）→ close（默契）。
3. 防流水账铁律：对每位伙伴只维护一张定长印象卡（impression 硬上限 160 字，覆写精修
   而非无限追加；最多 4 个具体能力标签、最多 3 条关键经历锚点），全链路过 Secret Guard。
4. Prompt Cache 友好：
   - 单聊 `semi_stable` 前缀只列已结识伙伴（跳过陌生人），每人一行超短索引并附身份锚定；
   - 单聊当轮提及某熟人名字时，走 Lorebook 风格的尾部按需召回（不改 system 前缀）；
   - 议事厅只注入本场同台参会者的第一人称印象，开启 clean_blind 时彻底跳过。
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

from .memory_secret_guard import scrub_text

logger = logging.getLogger(__name__)

_PEERS_FILENAME = "peers.json"
_SCHEMA_VERSION = 1

STAGE_STRANGER = "stranger"
STAGE_ACQUAINTANCE = "acquaintance"
STAGE_FAMILIAR = "familiar"
STAGE_CLOSE = "close"

VALID_STAGES = (STAGE_STRANGER, STAGE_ACQUAINTANCE, STAGE_FAMILIAR, STAGE_CLOSE)

STAGE_LABELS: Dict[str, str] = {
    STAGE_STRANGER: "陌生",
    STAGE_ACQUAINTANCE: "初识",
    STAGE_FAMILIAR: "熟络",
    STAGE_CLOSE: "默契",
}

MAX_IMPRESSION_CHARS = 160
MAX_INITIAL_NOTE_CHARS = 120
MAX_STRENGTHS = 4
MAX_STRENGTH_CHARS = 14
MAX_ANCHORS = 3
MAX_ANCHOR_NOTE_CHARS = 60
MAX_RECENT_TOPICS = 4
MAX_OBSERVED_ROLES = 4
MAX_SEEN_SCENES = 40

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


def _today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _clean_text(text: Any, limit: int) -> str:
    if text is None:
        return ""
    cleaned = scrub_text(str(text))
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    if len(cleaned) > limit:
        return cleaned[: limit - 1].rstrip() + "…"
    return cleaned


def _clean_tags(tags: Optional[Iterable[Any]], *, max_items: int, max_len: int) -> List[str]:
    if not tags:
        return []
    out: List[str] = []
    seen = set()
    for raw in tags:
        val = _clean_text(raw, max_len)
        if not val or val in seen:
            continue
        seen.add(val)
        out.append(val)
        if len(out) >= max_items:
            break
    return out


def _resolve_peers_path(agent_id: str) -> Path:
    """解析角色私有 peers.json 路径：优先 `<agent_dir>/memory/peers.json`。"""
    aid = str(agent_id or "default").strip() or "default"
    try:
        from backend.agent_config import get_agent_manager

        cfg = get_agent_manager().get_agent_config(aid)
        if cfg is not None:
            mem_dir = cfg.memory_dir
            mem_dir.mkdir(parents=True, exist_ok=True)
            return mem_dir / _PEERS_FILENAME
    except Exception as exc:
        logger.debug("[peer_impressions] agent_config resolve failed for %s: %s", aid, exc)

    from backend import paths

    fallback_dir = paths.memory_dir() / "peers"
    fallback_dir.mkdir(parents=True, exist_ok=True)
    return fallback_dir / f"{aid}.json"


def compute_stage(
    *,
    co_sessions: int = 0,
    initial_note: str = "",
    impression: str = "",
    stage_override: Optional[str] = None,
) -> str:
    """按共事次数与手动初设推导熟悉度阶梯。"""
    if stage_override in VALID_STAGES:
        return stage_override
    count = max(0, int(co_sessions or 0))
    if count >= 7:
        return STAGE_CLOSE
    if count >= 3:
        return STAGE_FAMILIAR
    if count >= 1 or bool((initial_note or "").strip()) or bool((impression or "").strip()):
        return STAGE_ACQUAINTANCE
    return STAGE_STRANGER


def _empty_peer_entry(peer_id: str, peer_name: str = "") -> Dict[str, Any]:
    return {
        "peer_id": peer_id,
        "peer_name": peer_name or peer_id,
        "co_sessions": 0,
        "seen_scenes": [],
        "stage": STAGE_STRANGER,
        "stage_override": None,
        "initial_note": "",
        "impression": "",
        "strengths": [],
        "anchors": [],
        "recent_topics": [],
        "observed_roles": [],
        "last_collab_at": None,
        "updated_at": None,
        "updated_by": None,
    }


def _normalize_entry(peer_id: str, raw: Optional[Dict[str, Any]], peer_name_hint: str = "") -> Dict[str, Any]:
    base = _empty_peer_entry(peer_id, peer_name_hint)
    if not isinstance(raw, dict):
        return base

    base["peer_name"] = (
        str(peer_name_hint or "").strip()
        or str(raw.get("peer_name") or "").strip()
        or peer_id
    )
    seen_scenes = [str(s).strip() for s in (raw.get("seen_scenes") or []) if str(s).strip()]
    base["seen_scenes"] = seen_scenes[-MAX_SEEN_SCENES:]
    co_sessions = max(int(raw.get("co_sessions") or 0), len(base["seen_scenes"]))
    base["co_sessions"] = co_sessions

    override = raw.get("stage_override")
    base["stage_override"] = override if override in VALID_STAGES else None
    base["initial_note"] = _clean_text(raw.get("initial_note"), MAX_INITIAL_NOTE_CHARS)
    base["impression"] = _clean_text(raw.get("impression"), MAX_IMPRESSION_CHARS)
    base["strengths"] = _clean_tags(raw.get("strengths"), max_items=MAX_STRENGTHS, max_len=MAX_STRENGTH_CHARS)

    anchors_out: List[Dict[str, str]] = []
    for item in (raw.get("anchors") or []):
        if not isinstance(item, dict):
            continue
        note = _clean_text(item.get("note"), MAX_ANCHOR_NOTE_CHARS)
        if not note:
            continue
        anchors_out.append({
            "date": str(item.get("date") or _today_str())[:10],
            "topic": _clean_text(item.get("topic"), 40),
            "note": note,
        })
    base["anchors"] = anchors_out[-MAX_ANCHORS:]

    base["recent_topics"] = _clean_tags(
        raw.get("recent_topics"),
        max_items=MAX_RECENT_TOPICS,
        max_len=40,
    )
    base["observed_roles"] = _clean_tags(
        raw.get("observed_roles"),
        max_items=MAX_OBSERVED_ROLES,
        max_len=24,
    )
    base["last_collab_at"] = raw.get("last_collab_at") or None
    base["updated_at"] = raw.get("updated_at") or None
    base["updated_by"] = raw.get("updated_by") or None
    base["stage"] = compute_stage(
        co_sessions=base["co_sessions"],
        initial_note=base["initial_note"],
        impression=base["impression"],
        stage_override=base["stage_override"],
    )
    return base


def _load_store(agent_id: str) -> Dict[str, Any]:
    path = _resolve_peers_path(agent_id)
    if not path.exists():
        return {"version": _SCHEMA_VERSION, "peers": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and isinstance(data.get("peers"), dict):
            return {"version": _SCHEMA_VERSION, "peers": dict(data["peers"])}
    except Exception as exc:
        logger.warning("[peer_impressions] failed to load %s: %s", path, exc)
    return {"version": _SCHEMA_VERSION, "peers": {}}


def _save_store(agent_id: str, store: Dict[str, Any]) -> None:
    path = _resolve_peers_path(agent_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    payload = json.dumps(
        {"version": _SCHEMA_VERSION, "peers": store.get("peers", {})},
        ensure_ascii=False,
        indent=2,
    )
    tmp.write_text(payload, encoding="utf-8")
    os.replace(tmp, path)


def _invalidate_snapshot(agent_id: str) -> None:
    try:
        from backend.agent import invalidate_session_context_snapshot

        invalidate_session_context_snapshot(agent_id=agent_id)
    except Exception:
        pass


def _resolve_agent_directory() -> Tuple[Dict[str, str], List[Dict[str, Any]]]:
    """返回当前实例花名册映射 {agent_id: name} 与原始实例列表。"""
    try:
        from backend.agent_config import get_agent_manager

        agents = get_agent_manager().list_agents()
        name_map: Dict[str, str] = {}
        for a in agents:
            aid = str(a.get("id") or "").strip()
            if aid:
                name_map[aid] = str(a.get("name") or aid)
        return name_map, agents
    except Exception:
        return {}, []


def get_peer_impression(owner_agent_id: str, peer_id: str, peer_name: str = "") -> Dict[str, Any]:
    """读取 owner 眼中的单个 peer 印象卡（未记录时返回标准陌生态结构）。"""
    owner = str(owner_agent_id or "default")
    peer = str(peer_id or "").strip()
    if not peer or peer == owner:
        return _empty_peer_entry(peer, peer_name)
    with _lock_for(owner):
        store = _load_store(owner)
        raw = store["peers"].get(peer)
        entry = _normalize_entry(peer, raw, peer_name_hint=peer_name)
        entry["stage_label"] = STAGE_LABELS.get(entry["stage"], "陌生")
        return entry


def list_peer_impressions(owner_agent_id: str, *, include_strangers: bool = True) -> List[Dict[str, Any]]:
    """列出当前角色视角下的所有其他实例角色印象（已结识优先，陌生人在后）。"""
    owner = str(owner_agent_id or "default")
    name_map, agents = _resolve_agent_directory()
    with _lock_for(owner):
        store = _load_store(owner)
        raw_peers: Dict[str, Any] = store.get("peers") or {}

    seen_ids = set()
    items: List[Dict[str, Any]] = []

    for a in agents:
        pid = str(a.get("id") or "").strip()
        if not pid or pid == owner:
            continue
        seen_ids.add(pid)
        entry = _normalize_entry(pid, raw_peers.get(pid), peer_name_hint=str(a.get("name") or pid))
        entry["stage_label"] = STAGE_LABELS.get(entry["stage"], "陌生")
        if include_strangers or entry["stage"] != STAGE_STRANGER:
            items.append(entry)

    # 保留磁盘上有记录但暂不在花名册里的历史伙伴（仅非陌生条目，避免噪音）
    for pid, raw in raw_peers.items():
        if not pid or pid == owner or pid in seen_ids:
            continue
        entry = _normalize_entry(pid, raw, peer_name_hint=name_map.get(pid, ""))
        if entry["stage"] == STAGE_STRANGER:
            continue
        entry["stage_label"] = STAGE_LABELS.get(entry["stage"], "陌生")
        items.append(entry)

    stage_rank = {STAGE_CLOSE: 3, STAGE_FAMILIAR: 2, STAGE_ACQUAINTANCE: 1, STAGE_STRANGER: 0}
    items.sort(
        key=lambda x: (
            -stage_rank.get(x["stage"], 0),
            -int(x.get("co_sessions") or 0),
            x.get("peer_name") or x.get("peer_id") or "",
        )
    )
    return items


def record_collab_encounter(
    owner_agent_id: str,
    peer_id: str,
    *,
    scene_id: str,
    peer_name: str = "",
    topic: str = "",
    peer_role: str = "",
) -> Dict[str, Any]:
    """0 Token 确定性记账：记录一次同台共事（同一 scene_id / run_id 内去重只计 1 次）。"""
    owner = str(owner_agent_id or "default").strip()
    peer = str(peer_id or "").strip()
    sid = str(scene_id or "").strip()
    if not owner or not peer or owner == peer:
        return _empty_peer_entry(peer, peer_name)

    with _lock_for(owner):
        store = _load_store(owner)
        entry = _normalize_entry(peer, store["peers"].get(peer), peer_name_hint=peer_name)

        changed = False
        if sid and sid not in entry["seen_scenes"]:
            entry["seen_scenes"] = (entry["seen_scenes"] + [sid])[-MAX_SEEN_SCENES:]
            entry["co_sessions"] = max(entry["co_sessions"] + 1, len(entry["seen_scenes"]))
            changed = True
        elif not sid:
            entry["co_sessions"] += 1
            changed = True

        clean_topic = _clean_text(topic, 40)
        if clean_topic:
            topics = [t for t in entry["recent_topics"] if t != clean_topic]
            topics.append(clean_topic)
            entry["recent_topics"] = topics[-MAX_RECENT_TOPICS:]
            changed = True

        clean_role = _clean_text(peer_role, 24)
        if clean_role:
            roles = [r for r in entry["observed_roles"] if r != clean_role]
            roles.append(clean_role)
            entry["observed_roles"] = roles[-MAX_OBSERVED_ROLES:]
            changed = True

        if changed:
            now = _now_iso()
            entry["last_collab_at"] = now
            entry["stage"] = compute_stage(
                co_sessions=entry["co_sessions"],
                initial_note=entry["initial_note"],
                impression=entry["impression"],
                stage_override=entry["stage_override"],
            )
            store["peers"][peer] = entry
            _save_store(owner, store)
            _invalidate_snapshot(owner)

        result = dict(entry)
        result["stage_label"] = STAGE_LABELS.get(entry["stage"], "陌生")
        return result


def upsert_peer_impression(
    owner_agent_id: str,
    peer_id: str,
    *,
    peer_name: str = "",
    impression: Optional[str] = None,
    initial_note: Optional[str] = None,
    strengths: Optional[Iterable[str]] = None,
    anchor_note: Optional[str] = None,
    anchor_topic: Optional[str] = None,
    stage_override: Optional[str] = None,
    clear_stage_override: bool = False,
    updated_by: str = "agent",
) -> Dict[str, Any]:
    """覆写精修某位伙伴的印象卡（供角色自驱工具或用户记忆浏览器编辑调用）。"""
    owner = str(owner_agent_id or "default").strip()
    peer = str(peer_id or "").strip()
    if not owner or not peer or owner == peer:
        raise ValueError("无效的伙伴 ID（不能记录对自己的印象）")

    with _lock_for(owner):
        store = _load_store(owner)
        entry = _normalize_entry(peer, store["peers"].get(peer), peer_name_hint=peer_name)

        if impression is not None:
            entry["impression"] = _clean_text(impression, MAX_IMPRESSION_CHARS)
        if initial_note is not None:
            entry["initial_note"] = _clean_text(initial_note, MAX_INITIAL_NOTE_CHARS)
        if strengths is not None:
            entry["strengths"] = _clean_tags(
                strengths,
                max_items=MAX_STRENGTHS,
                max_len=MAX_STRENGTH_CHARS,
            )
        if clear_stage_override:
            entry["stage_override"] = None
        elif stage_override is not None:
            if stage_override == "":
                entry["stage_override"] = None
            elif stage_override in VALID_STAGES:
                entry["stage_override"] = stage_override

        clean_anchor = _clean_text(anchor_note, MAX_ANCHOR_NOTE_CHARS)
        if clean_anchor:
            clean_topic = _clean_text(anchor_topic, 40)
            anchors = [a for a in entry["anchors"] if a.get("note") != clean_anchor]
            anchors.append({
                "date": _today_str(),
                "topic": clean_topic,
                "note": clean_anchor,
            })
            entry["anchors"] = anchors[-MAX_ANCHORS:]

        entry["stage"] = compute_stage(
            co_sessions=entry["co_sessions"],
            initial_note=entry["initial_note"],
            impression=entry["impression"],
            stage_override=entry["stage_override"],
        )
        entry["updated_at"] = _now_iso()
        entry["updated_by"] = updated_by

        store["peers"][peer] = entry
        _save_store(owner, store)
        _invalidate_snapshot(owner)

        result = dict(entry)
        result["stage_label"] = STAGE_LABELS.get(entry["stage"], "陌生")
        return result


def reset_peer_impression(owner_agent_id: str, peer_id: str) -> bool:
    """重置对某位伙伴的印象（回到陌生状态）。"""
    owner = str(owner_agent_id or "default").strip()
    peer = str(peer_id or "").strip()
    if not owner or not peer:
        return False
    with _lock_for(owner):
        store = _load_store(owner)
        if peer in store["peers"]:
            del store["peers"][peer]
            _save_store(owner, store)
            _invalidate_snapshot(owner)
            return True
    return False


# ============================================================================
# Prompt 构建（严格守 Prompt Cache 纪律 + 去陌生人噪音）
# ============================================================================


def build_peer_summary_prompt(agent_id: str) -> str:
    """构建单聊 `semi_stable` 段的极简伙伴索引（含身份锚定；仅列已结识伙伴，跳过陌生人）。"""
    aid = str(agent_id or "default")
    name_map, _ = _resolve_agent_directory()
    known = list_peer_impressions(aid, include_strangers=False)

    # 单角色环境或未注册测试替身且无已结识伙伴时，不额外注入身份锚定段（零无效 token）
    if not known and (aid not in name_map or len(name_map) < 2):
        return ""

    self_name = name_map.get(aid, aid)
    lines = [
        f"## 身份锚定与伙伴印象（你是{self_name}）",
        "> 你有独立的人格与身份。即使你在项目文件里读到其他角色的设定或记忆，那也是**他人**的故事，不是你的。",
    ]

    if known:
        lines.append("\n你目前已结识的伙伴（仅列有过交集或初设的同伴，未列出的均视为陌生）：")
        for item in known[:12]:
            pname = item["peer_name"]
            stage_label = item["stage_label"]
            co = int(item.get("co_sessions") or 0)
            brief = item.get("impression") or item.get("initial_note") or ""
            if len(brief) > 42:
                brief = brief[:41].rstrip() + "…"
            tags = "、".join(item.get("strengths") or [])
            parts = [stage_label]
            if co > 0:
                parts.append(f"共事{co}次")
            if tags:
                parts.append(f"擅长:{tags}")
            meta = " · ".join(parts)
            line = f"- **{pname}**（{meta}）"
            if brief:
                line += f"：{brief}"
            lines.append(line)

    return "\n".join(lines)


def build_peer_recall_for_turn(
    agent_id: str,
    *,
    user_message: str,
) -> Tuple[str, List[str]]:
    """单聊当轮 Lorebook 风格按需召回：仅当用户本轮明确提到已结识伙伴名时，返回其完整印象卡。"""
    msg = (user_message or "").strip()
    if not msg:
        return "", []
    known = list_peer_impressions(agent_id, include_strangers=False)
    if not known:
        return "", []

    msg_lower = msg.lower()
    matched: List[Dict[str, Any]] = []
    for item in known:
        pname = str(item.get("peer_name") or "").strip()
        pid = str(item.get("peer_id") or "").strip()
        hit = False
        if pname and len(pname) >= 2 and pname.lower() in msg_lower:
            hit = True
        elif pid and len(pid) >= 3 and re.search(rf"\b{re.escape(pid.lower())}\b", msg_lower):
            hit = True
        if hit and (item.get("impression") or item.get("initial_note") or item.get("anchors")):
            matched.append(item)
        if len(matched) >= 3:
            break

    if not matched:
        return "", []

    blocks = ["[按需召回 · 你对本轮提及伙伴的私人印象]"]
    names: List[str] = []
    for item in matched:
        pname = item["peer_name"]
        names.append(pname)
        stage_label = item["stage_label"]
        co = int(item.get("co_sessions") or 0)
        head = f"- **{pname}**（{stage_label}" + (f"，共事 {co} 次" if co > 0 else "") + "）"
        detail_lines = [head]
        if item.get("initial_note"):
            detail_lines.append(f"  初始关系：{item['initial_note']}")
        if item.get("impression"):
            detail_lines.append(f"  你的印象：{item['impression']}")
        if item.get("strengths"):
            detail_lines.append(f"  观察到的特点：{'、'.join(item['strengths'])}")
        anchors = item.get("anchors") or []
        if anchors:
            anchor_strs = [
                f"{a.get('date', '')}「{a.get('topic') or '协作'}」{a.get('note', '')}"
                for a in anchors[-2:]
            ]
            detail_lines.append(f"  记得的事：{'；'.join(anchor_strs)}")
        blocks.append("\n".join(detail_lines))

    return "\n".join(blocks), names


def build_collab_peer_info(
    owner_agent_id: str,
    peer_ids: Iterable[str],
    *,
    peer_names: Optional[Dict[str, str]] = None,
    clean_blind: bool = False,
) -> Dict[str, Dict[str, Any]]:
    """为议事厅 / 自主协作室构建本场同台参会者的第一人称伙伴上下文。"""
    name_map, _ = _resolve_agent_directory()
    names = dict(name_map)
    if peer_names:
        names.update({k: v for k, v in peer_names.items() if v})

    out: Dict[str, Dict[str, Any]] = {}
    for pid in peer_ids:
        if not pid or pid == owner_agent_id:
            continue
        pname = names.get(pid, pid)
        if clean_blind:
            out[pid] = {
                "name": pname,
                "clean_blind": True,
                "stage": STAGE_STRANGER,
                "stage_label": "盲审隔离",
                "co_sessions": 0,
                "impression": "",
                "initial_note": "",
                "strengths": [],
                "anchors": [],
                "recent_topics": [],
            }
            continue
        card = get_peer_impression(owner_agent_id, pid, peer_name=pname)
        out[pid] = {
            "name": pname,
            "clean_blind": False,
            "stage": card["stage"],
            "stage_label": card["stage_label"],
            "co_sessions": card["co_sessions"],
            "impression": card["impression"],
            "initial_note": card["initial_note"],
            "strengths": card["strengths"],
            "anchors": card["anchors"],
            "recent_topics": card["recent_topics"],
        }
    return out


def format_collab_peers_section(
    owner_agent_id: str,
    peer_ids: Iterable[str],
    *,
    peer_names: Optional[Dict[str, str]] = None,
    clean_blind: bool = False,
    allow_peer_notes: bool = False,
) -> str:
    """格式化成可直接拼入自主协作室 / 议事厅 system prompt 的第一人称同伴印象段。"""
    if clean_blind:
        return ""
    peer_info = build_collab_peer_info(
        owner_agent_id,
        peer_ids,
        peer_names=peer_names,
        clean_blind=False,
    )
    if not peer_info:
        return ""

    lines = ["## 你对本场同台伙伴的印象"]
    for pid, info in peer_info.items():
        pname = info["name"]
        stage = info["stage"]
        stage_label = info["stage_label"]
        co = int(info.get("co_sessions") or 0)
        if stage == STAGE_STRANGER:
            lines.append(f"- **{pname}**（`{pid}` · 陌生）：你此前从未与 TA 共事过，还不了解对方风格。")
            continue

        meta = f"`{pid}` · {stage_label}" + (f" · 共事{co}次" if co > 0 else "")
        parts: List[str] = []
        if info.get("initial_note"):
            parts.append(f"渊源：{info['initial_note']}")
        if info.get("impression"):
            parts.append(info["impression"])
        elif info.get("recent_topics"):
            parts.append(f"曾一起处理过：{'、'.join(info['recent_topics'][-2:])}")
        if info.get("strengths"):
            parts.append(f"特点：{'、'.join(info['strengths'])}")
        summary = "；".join(parts) if parts else "有过初步交集，仍在了解中。"
        lines.append(f"- **{pname}**（{meta}）：{summary}")

    if allow_peer_notes:
        lines.append(
            "\n> 私人印象本（完全自愿）：若某位同台伙伴本轮的表现真正刷新了你对 TA 的认知"
            "（例如发现突出的长板/盲区、一次尖锐交锋或关键兜底），可按自己意愿调用 `note_peer_impression` "
            "精修你对 TA 的第一人称印象卡；平淡配合无需记录，禁止凑流水账或空洞客套。"
        )
    return "\n".join(lines)
