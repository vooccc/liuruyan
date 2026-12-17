"""记忆实效引用溯源与健康遥测（Phase 2 · Citation Provenance & Telemetry）。

职责：
1. 解析与剥离模型回复中的轻量记忆引用标记：
   - `<lry-mem-cite id="ns_topic_xxx" />` / `<lry-mem-cite id="ns_topic_xxx">说明</lry-mem-cite>`
   - `[mem:ns_topic_xxx]`
   （自动跳过代码块与行内反引号，防止误匹配示例文本）
2. 轻量统计每条记忆的检索/引用/漂移告警计数（`<memory_dir>/.memory_telemetry.json`，
   上限 500 条目防膨胀），量化识别「只写不读（Unread File Trap）」与高频核心记忆，
   为桌面端 `/memory/telemetry` 观测面板与 AutoDream 清理提供真实依据。
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

logger = logging.getLogger(__name__)

_TELEMETRY_FILENAME = ".memory_telemetry.json"
_MAX_TRACKED_ITEMS = 500

_CODE_MASK_RE = re.compile(r"```[\s\S]*?```|`[^`\n]+`")
_XML_CITE_RE = re.compile(
    r"""<lry-mem-cite\s+id=["']([A-Za-z0-9_:\-./\u4e00-\u9fff]{2,120})["']\s*(?:/>|>([^<]{0,120})</lry-mem-cite>)"""
)
_BRACKET_CITE_RE = re.compile(r"\[mem:([A-Za-z0-9_:\-./\u4e00-\u9fff]{2,120})\]")


def extract_memory_citations(text: str) -> List[str]:
    """提取文本中出现的所有记忆引用 ID（去重保序，忽略代码块与行内代码）。"""
    if not text or ("lry-mem-cite" not in text and "[mem:" not in text):
        return []
    scrubbed = _CODE_MASK_RE.sub("", text)
    found: List[str] = []
    seen: set[str] = set()
    for pattern in (_XML_CITE_RE, _BRACKET_CITE_RE):
        for m in pattern.finditer(scrubbed):
            cid = m.group(1).strip()
            if cid and cid not in seen:
                seen.add(cid)
                found.append(cid)
    return found


def strip_memory_citations(text: str) -> str:
    """剥离正文中的记忆引用标签，保留纯可读文本（代码块内原样保留）。"""
    if not text or ("lry-mem-cite" not in text and "[mem:" not in text):
        return text or ""

    def _clean_seg(seg: str) -> str:
        s = _XML_CITE_RE.sub(lambda m: m.group(2) or "", seg)
        s = _BRACKET_CITE_RE.sub("", s)
        return s

    parts: List[str] = []
    last = 0
    for cm in _CODE_MASK_RE.finditer(text):
        if cm.start() > last:
            parts.append(_clean_seg(text[last : cm.start()]))
        parts.append(cm.group(0))
        last = cm.end()
    if last < len(text):
        parts.append(_clean_seg(text[last:]))
    return "".join(parts)


class MemoryTelemetryStore:
    """单个 Agent 的轻量记忆检索与引用遥测账本。"""

    def __init__(self, memory_dir: Path) -> None:
        self.path = Path(memory_dir) / _TELEMETRY_FILENAME
        self._lock = threading.Lock()

    def _read_unlocked(self) -> Dict[str, Any]:
        if not self.path.exists():
            return {
                "searches": 0,
                "total_returned": 0,
                "total_citations": 0,
                "drift_alerts": 0,
                "items": {},
                "updated_at": 0.0,
            }
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("items", {})
                return data
        except (OSError, json.JSONDecodeError):
            pass
        return {
            "searches": 0,
            "total_returned": 0,
            "total_citations": 0,
            "drift_alerts": 0,
            "items": {},
            "updated_at": 0.0,
        }

    def _write_unlocked(self, data: Dict[str, Any]) -> None:
        items = data.get("items") or {}
        if len(items) > _MAX_TRACKED_ITEMS:
            # 淘汰最久未活跃的条目
            ranked = sorted(
                items.items(),
                key=lambda kv: (kv[1].get("cited", 0), kv[1].get("last_seen", 0.0)),
                reverse=True,
            )
            data["items"] = dict(ranked[:_MAX_TRACKED_ITEMS])
        data["updated_at"] = time.time()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".{self.path.name}.tmp.{os.getpid()}")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, self.path)

    def record_search(
        self,
        *,
        returned_ids: Sequence[str],
        drift_alerts: int = 0,
    ) -> None:
        now = time.time()
        with self._lock:
            data = self._read_unlocked()
            data["searches"] = int(data.get("searches") or 0) + 1
            data["total_returned"] = int(data.get("total_returned") or 0) + len(returned_ids)
            data["drift_alerts"] = int(data.get("drift_alerts") or 0) + max(0, int(drift_alerts))
            items = data.setdefault("items", {})
            for cid in returned_ids:
                if not cid:
                    continue
                rec = items.setdefault(cid, {"returned": 0, "cited": 0, "last_seen": now})
                rec["returned"] = int(rec.get("returned") or 0) + 1
                rec["last_seen"] = now
            self._write_unlocked(data)

    def record_citations(self, cited_ids: Sequence[str]) -> int:
        clean = [c for c in cited_ids if c]
        if not clean:
            return 0
        now = time.time()
        with self._lock:
            data = self._read_unlocked()
            data["total_citations"] = int(data.get("total_citations") or 0) + len(clean)
            items = data.setdefault("items", {})
            for cid in clean:
                rec = items.setdefault(cid, {"returned": 0, "cited": 0, "last_seen": now})
                rec["cited"] = int(rec.get("cited") or 0) + 1
                rec["last_seen"] = now
            self._write_unlocked(data)
        return len(clean)

    def summary(self, top_n: int = 10) -> Dict[str, Any]:
        with self._lock:
            data = self._read_unlocked()
        items = data.get("items") or {}
        total_ret = int(data.get("total_returned") or 0)
        total_cit = int(data.get("total_citations") or 0)
        top_cited = sorted(
            (
                {"id": k, "cited": int(v.get("cited") or 0), "returned": int(v.get("returned") or 0)}
                for k, v in items.items()
                if int(v.get("cited") or 0) > 0
            ),
            key=lambda x: (x["cited"], x["returned"]),
            reverse=True,
        )[:top_n]
        unread_candidates = sorted(
            (
                {"id": k, "returned": int(v.get("returned") or 0)}
                for k, v in items.items()
                if int(v.get("returned") or 0) >= 3 and int(v.get("cited") or 0) == 0
            ),
            key=lambda x: x["returned"],
            reverse=True,
        )[:top_n]
        return {
            "searches": int(data.get("searches") or 0),
            "total_returned": total_ret,
            "total_citations": total_cit,
            "citation_rate": round(total_cit / total_ret, 4) if total_ret > 0 else 0.0,
            "drift_alerts": int(data.get("drift_alerts") or 0),
            "tracked_items": len(items),
            "top_cited": top_cited,
            "unread_candidates": unread_candidates,
        }


_STORE_CACHE: Dict[str, MemoryTelemetryStore] = {}
_STORE_CACHE_LOCK = threading.Lock()


def get_memory_telemetry(agent_id: Optional[str] = None) -> MemoryTelemetryStore:
    from .memory_manager import get_memory_manager

    mm = get_memory_manager(agent_id=agent_id or "default")
    mdir = Path(mm.memory_dir).resolve()
    key = str(mdir)
    with _STORE_CACHE_LOCK:
        store = _STORE_CACHE.get(key)
        if store is None:
            store = MemoryTelemetryStore(mdir)
            _STORE_CACHE[key] = store
        return store
