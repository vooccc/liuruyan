"""
save_memory / recall_memory：跨会话经验累积的轻量 KV 工具

定位（和现有 memory 系统的关系）：
- 现有 `memory_dir() / *.md` 是"日记 / 长期记忆 / 反思"风格——人写的、半结构化
- 现有 `MEMORY.md` / 反思文件 → 角色启动时整篇加载到 prompt
- 这套 KV 工具是"角色按需主动 save/recall 的事实型经验"——结构化、按需查询、不进 prompt

为啥分两套：
- prompt 注入版（MEMORY.md）容量小 / 全局污染大；适合人格设定 + 关键背景
- 工具调用版（这套）容量大 / 按需检索；适合 "上次跑 frontend tsc 的命令是 X" 这类琐事

存储：
- 每 agent 一份 JSONL：<agent_dir>/memory/kv_memories.jsonl
  没 agent_id（脚本场景）→ paths.memory_dir() / kv_memories.jsonl
- 每行：{id, ts, content, tags: [str], updated_at?}
- 检索：query 走子串 + tags 子集匹配；按 ts 倒序，topK 默认 8

设计取舍：
- sync 版本（save_memory_tool / recall_memory_tool）保持原 BM25 兜底语义
- async 版本（save_memory_async / recall_memory_async）在 sync 之上叠加 embedding：
  embedding_config 启用 + provider 就绪 → 向量化 + 混合检索；否则跟 sync 等价
- 没做 update-by-id：先 delete + save，简单可靠（虽然多一次 I/O）
- 软上限 1000 条/agent；超了警告但不删（角色看到提示自己清）

v2 升级（embedding + scope + 可解释性，2026-05-14）：
- scope='private' / 'shared' / 'all'：跨角色私有 ✕ 共享 双轨
  → ./backend\paths.py:222 shared_memory_dir()
- mode='auto' / 'bm25' / 'vector'：检索模式（auto = 自动混合）
- recall 结果带 match_reason：vector_sim / tag_match / temp_boost / time_decay
  让 LLM 知道"为什么这条被推上来"
- embedding 失败兜底：API 挂了 → save 仍写 jsonl，recall 退化 BM25
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

_KV_FILE_NAME = "kv_memories.jsonl"
_DEFAULT_TOP_K = 8
_MAX_TOP_K = 50
_SOFT_LIMIT = 1000
_MAX_NS_EMBED_PER_CALL = 64


# ============================================================================
# 记忆温度系统（v3 升级，2026-05-14）
# ============================================================================
#
# 跟 memory_manager.py:74-89 三档温度系统语义对齐，但实现独立——
# memory_manager 处理的是 MEMORY.md（人写的半结构化），靠 <!-- temp:xx --> 标记；
# 这里处理的是 KV jsonl 的结构化记录，靠 record.temp 整数字段。
#
# 升温自动规则（每次 recall 命中触发）：
#   recall_count: 0..2 → cold (1)
#   recall_count: 3..9 → warm (2)
#   recall_count: 10+ → burning (3)
# 用户/LLM 显式传 temp 时跳过自动规则（尊重用户判断）。
#
# 衰减：在 memory_audit 工具里集中跑，不在 recall 路径里实时算（性能 + 简单）。
#
# locked=True 不参与衰减（重要笔记永不冷却），但仍能升温。

_TEMP_COLD = 1        # ❄️ 冷存：默认状态
_TEMP_WARM = 2        # 🌡️ 温热：被反复想起
_TEMP_BURNING = 3     # 🔥 燃烧：执念级别

_TEMP_LABELS = {_TEMP_COLD: "❄️", _TEMP_WARM: "🌡️", _TEMP_BURNING: "🔥"}
_TEMP_NAMES = {_TEMP_COLD: "cold", _TEMP_WARM: "warm", _TEMP_BURNING: "burning"}
_TEMP_PARSE = {  # 接受用户/LLM 传的多种写法
    "cold": _TEMP_COLD, "❄️": _TEMP_COLD, "1": _TEMP_COLD,
    "warm": _TEMP_WARM, "🌡️": _TEMP_WARM, "2": _TEMP_WARM,
    "burning": _TEMP_BURNING, "🔥": _TEMP_BURNING, "3": _TEMP_BURNING,
}

# 自动升温阈值
_AUTO_WARM_AT = 3      # recall_count >= 3 → warm
_AUTO_BURNING_AT = 10  # recall_count >= 10 → burning

# 召回评分加权：温度高 → 排前面
# 注意：vector_sim ∈ [-1, 1]、bm25_score ∈ N+，rrf_score ∈ (0, 1)
# 温度权重作用在 RRF 融合后的最终 score 上，所以乘性放大（1.0/1.2/1.5）
_TEMP_WEIGHT = {_TEMP_COLD: 1.0, _TEMP_WARM: 1.2, _TEMP_BURNING: 1.5}


def _parse_temp(value: Any) -> Optional[int]:
    """把用户传的温度值（int / str / emoji）规范化为 int 1/2/3，无效返 None。"""
    if value is None:
        return None
    if isinstance(value, int):
        return value if value in (_TEMP_COLD, _TEMP_WARM, _TEMP_BURNING) else None
    if isinstance(value, str):
        return _TEMP_PARSE.get(value.strip().lower())
    return None


def _auto_temp_from_count(recall_count: int) -> int:
    """根据被命中次数自动推导温度。"""
    if recall_count >= _AUTO_BURNING_AT:
        return _TEMP_BURNING
    if recall_count >= _AUTO_WARM_AT:
        return _TEMP_WARM
    return _TEMP_COLD


# ============================================================================
# 路径解析
# ============================================================================

def _resolve_kv_path(agent_id: Optional[str], scope: str = "private") -> Path:
    """决定写哪个 kv 文件。

    scope:
        'private' (默认) — agent 私有，落 <agent_dir>/memory/kv_memories.jsonl
        'shared'         — 跨角色共享，落 paths.shared_memory_dir()/kv_memories.jsonl

    'all' 不在这里处理（'all' 是 recall 时的多 bucket 读取语义，写入必须明确 scope）。
    """
    try:
        from backend import paths
        from backend.agent_config import get_agent_manager
    except Exception:
        # 项目上下文不可用 → 临时目录兜底
        from tempfile import gettempdir
        sub = scope if scope in ("private", "shared") else "private"
        return Path(gettempdir()) / "liuruyan_kv" / sub / (agent_id or "_global") / _KV_FILE_NAME

    if scope == "shared":
        return paths.shared_memory_dir() / _KV_FILE_NAME

    if agent_id:
        try:
            manager = get_agent_manager()
            cfg = manager.get_agent_config(agent_id)
            if cfg:
                memory_dir = cfg.memory_dir
                memory_dir.mkdir(parents=True, exist_ok=True)
                return memory_dir / _KV_FILE_NAME
        except Exception as exc:
            logger.warning(f"resolve agent memory dir failed for {agent_id}: {exc}")

    # 全局兜底
    base = paths.memory_dir() / "kv"
    base.mkdir(parents=True, exist_ok=True)
    return base / _KV_FILE_NAME


def _resolve_embedding_bucket(agent_id: Optional[str], scope: str) -> tuple:
    """返回 (bucket_key, bucket_dir)，给 EmbeddingIndex 单例缓存用。

    bucket_key 是 (scope, agent_id) 复合键，shared 的所有 agent 共用一个 bucket，
    private 每个 agent 独立。
    """
    try:
        from backend import paths
    except Exception:
        # 项目上下文不可用 → 走临时目录（embedding 在测试沙盒里也能跑）
        from tempfile import gettempdir
        sub = "shared" if scope == "shared" else f"private:{agent_id or '_global'}"
        return sub, Path(gettempdir()) / "liuruyan_embeddings" / sub

    if scope == "shared":
        return "shared", paths.shared_embedding_dir()

    # private
    aid = agent_id or "_global"
    if agent_id:
        return f"private:{aid}", paths.agent_embedding_dir(aid)
    # 没 agent_id → 用 memory_dir 下的 _global 子目录
    base = paths.memory_dir() / "embeddings_global"
    base.mkdir(parents=True, exist_ok=True)
    return "private:_global", base


_KV_RECORDS_CACHE: Dict[str, tuple[int, int, List[Dict[str, Any]]]] = {}
_KV_CACHE_MAX_ENTRIES = 64


def _overlay_recall_stats(p: Path, records: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """将 SQLite WAL 侧表中的 recall_count / last_recalled_at / 自动升温叠加到内存记录副本上。"""
    if not records:
        return records
    try:
        from backend.search_index import get_search_index
        stats = get_search_index(hint_dir=p.parent).get_memory_recall_stats(p)
    except Exception:
        return records
    if not stats:
        return records
    for rec in records:
        mid = rec.get("id")
        if not mid or mid not in stats:
            continue
        db_count, db_last = stats[mid]
        base_count = int(rec.get("recall_count", 0) or 0)
        eff_count = max(base_count, db_count)
        rec["recall_count"] = eff_count
        if db_last is not None:
            base_last = rec.get("last_recalled_at")
            if base_last is None or float(db_last) > float(base_last):
                rec["last_recalled_at"] = db_last
        if not rec.get("temp_user_set"):
            cur = rec.get("temp", _TEMP_COLD) or _TEMP_COLD
            target = _auto_temp_from_count(eff_count)
            if target > cur:
                rec["temp"] = target
    return records


def _norm_kv_path_key(p: Path) -> str:
    """稳定规范化 KV 文件路径键：避免 Windows Path.resolve() 在并发 os.replace 瞬间抖动返回 \\\\?\\ 前缀导致锁分裂。"""
    raw = os.path.abspath(str(p))
    if raw.startswith("\\\\?\\UNC\\"):
        raw = "\\\\" + raw[8:]
    elif raw.startswith("\\\\?\\"):
        raw = raw[4:]
    return os.path.normcase(raw)


def _load_records(p: Path) -> List[Dict[str, Any]]:
    if not p.exists():
        return []
    try:
        st = p.stat()
        cache_key = _norm_kv_path_key(p)
        cached = _KV_RECORDS_CACHE.get(cache_key)
        if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
            return _overlay_recall_stats(p, [dict(r) for r in cached[2]])
    except OSError:
        st = None
        cache_key = ""

    out: List[Dict[str, Any]] = []
    try:
        with p.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                    if isinstance(rec, dict) and rec.get("id"):
                        out.append(rec)
                except (ValueError, TypeError):
                    continue
    except Exception as exc:
        logger.warning(f"load kv memories failed: {exc}")
        return out

    if st is not None and cache_key:
        if len(_KV_RECORDS_CACHE) >= _KV_CACHE_MAX_ENTRIES:
            _KV_RECORDS_CACHE.clear()
        _KV_RECORDS_CACHE[cache_key] = (st.st_mtime_ns, st.st_size, [dict(r) for r in out])
    return _overlay_recall_stats(p, out)


import threading as _threading

_KV_FILE_LOCKS: Dict[str, _threading.RLock] = {}
_KV_LOCKS_GUARD = _threading.Lock()
_KV_LOCKS_MAX_ENTRIES = 256


def _get_kv_lock(p: Path) -> _threading.RLock:
    key = _norm_kv_path_key(p)
    with _KV_LOCKS_GUARD:
        lk = _KV_FILE_LOCKS.get(key)
        if lk is None:
            if len(_KV_FILE_LOCKS) >= _KV_LOCKS_MAX_ENTRIES:
                # 仅清理当前未被持有的旧锁，防多路径测试/多角色长运行锁表膨胀
                for old_k, old_lk in list(_KV_FILE_LOCKS.items()):
                    if old_lk.acquire(blocking=False):
                        try:
                            _KV_FILE_LOCKS.pop(old_k, None)
                        finally:
                            old_lk.release()
                        if len(_KV_FILE_LOCKS) < _KV_LOCKS_MAX_ENTRIES:
                            break
            lk = _threading.RLock()
            _KV_FILE_LOCKS[key] = lk
        return lk


def _save_records(p: Path, records: List[Dict[str, Any]]) -> None:
    from liuruyan.persistence.atomic import atomic_write_text

    with _get_kv_lock(p):
        content = "".join(
            json.dumps(rec, ensure_ascii=False) + "\n"
            for rec in records
        )
        atomic_write_text(p, content, encoding="utf-8")
        _KV_RECORDS_CACHE.pop(_norm_kv_path_key(p), None)


# ============================================================================
# save_memory
# ============================================================================

def save_memory_tool(
    content: str,
    tags: Optional[List[str]] = None,
    agent_id: Optional[str] = None,
    memory_id: Optional[str] = None,
    title: Optional[str] = None,
    user_triggered: Optional[bool] = None,
    scope: str = "private",
    temp: Optional[Any] = None,       # 'cold'/'warm'/'burning'/1/2/3/emoji
    locked: Optional[bool] = None,    # True = 不参与温度衰减
) -> str:
    if not content or not isinstance(content, str):
        return json.dumps({"error": "content must be a non-empty string"})
    from backend.memory_secret_guard import scrub_text

    content = scrub_text(content).strip()
    if not content:
        return json.dumps({"error": "content is empty after strip"})
    if len(content) > 10_000:
        return json.dumps({"error": "content too long (>10000 chars). Split into smaller memories."})

    if tags is not None and not isinstance(tags, list):
        return json.dumps({"error": "tags must be a list of strings"})
    norm_tags = [str(t).strip().lower() for t in (tags or []) if str(t).strip()]
    norm_title = scrub_text(title).strip() if isinstance(title, str) and title.strip() else None

    if scope not in ("private", "shared"):
        return json.dumps({"error": f"invalid scope: {scope!r}. Use 'private' or 'shared'."})

    norm_temp = _parse_temp(temp)
    if temp is not None and norm_temp is None:
        return json.dumps({
            "error": f"invalid temp: {temp!r}. Use 'cold'/'warm'/'burning' or 1/2/3."
        })

    p = _resolve_kv_path(agent_id, scope=scope)
    # 读-改-写全链路持锁，根除并发 save_memory 的 TOCTOU 丢失更新竞争
    with _get_kv_lock(p):
        records = _load_records(p)

        now_ts = time.time()
        if memory_id:
            # 更新现有
            existing = next((r for r in records if r.get("id") == memory_id), None)
            if existing is None:
                return json.dumps({"error": f"memory not found: {memory_id}"})
            existing["content"] = content
            existing["tags"] = norm_tags or existing.get("tags", [])
            if norm_title is not None:
                existing["title"] = norm_title
            if isinstance(user_triggered, bool):
                existing["user_triggered"] = user_triggered
            if norm_temp is not None:
                existing["temp"] = norm_temp
                existing["temp_user_set"] = True  # 用户显式设过 → 后续 auto-promote 不动
            if isinstance(locked, bool):
                existing["locked"] = locked
            existing["updated_at"] = now_ts
            rec = existing
            action = "updated"
        else:
            rec = {
                "id": uuid.uuid4().hex[:12],
                "ts": now_ts,
                "content": content,
                "tags": norm_tags,
                "temp": norm_temp if norm_temp is not None else _TEMP_COLD,
                "recall_count": 0,
                "last_recalled_at": None,
                "locked": bool(locked) if locked is not None else False,
            }
            if norm_temp is not None:
                rec["temp_user_set"] = True
            if norm_title is not None:
                rec["title"] = norm_title
            if isinstance(user_triggered, bool):
                rec["user_triggered"] = user_triggered
            records.append(rec)
            action = "created"

        soft_warning = None
        if len(records) > _SOFT_LIMIT:
            soft_warning = (
                f"You have {len(records)} memories — exceeds soft limit {_SOFT_LIMIT}. "
                "Consider deleting stale entries via create_memory(action='delete', id=...)."
            )

        _save_records(p, records)
        total_after = len(records)

    return json.dumps({
        "success": True,
        "action": action,
        "memory": rec,
        "store": str(p),
        "scope": scope,
        "total": total_after,
        "warning": soft_warning,
    }, ensure_ascii=False)


# ============================================================================
# recall_memory
# ============================================================================

def _expand_cjk_bigrams(tokens: List[str]) -> List[str]:
    """为无空格中文长词补充 2-gram 子串，提升命名空间/长句召回率。"""
    bigrams: List[str] = []
    seen = set(tokens)
    for tok in tokens:
        # 提取连续中文段
        for seg in re.findall(r"[\u4e00-\u9fff]{3,}", tok):
            for i in range(len(seg) - 1):
                bg = seg[i : i + 2]
                if bg not in seen:
                    seen.add(bg)
                    bigrams.append(bg)
    return bigrams


def _score(rec: Dict[str, Any], query_tokens: List[str], required_tags: List[str]) -> int:
    """简单子串/标签打分。0 = 不匹配，>0 越大越相关。

    注意：这是基础分（int），不含温度权重。温度加权在 _apply_temp_weight 里做（float）——
    保持 int 基础分让 RRF 排名稳定（rank 是排序后位置，不依赖绝对值），温度只放大最终输出排序。
    """
    content_lc = rec.get("content", "").lower()
    rec_tags = set(rec.get("tags", []) or [])
    rec_tags_lc = {str(t).lower() for t in rec_tags}
    score = 0
    # 必备 tag 全命中才算上场
    for t in required_tags:
        if t not in rec_tags and t not in rec_tags_lc:
            return 0
        score += 5
    # query token 子串命中
    for tok in query_tokens:
        if tok in content_lc:
            score += 3
        if tok in rec_tags or tok in rec_tags_lc:
            score += 4
    # 中文长查询无空格时，补充 2-gram 命中（权重低于完整词，避免压过精确命中）
    for bg in _expand_cjk_bigrams(query_tokens):
        if bg in content_lc:
            score += 1
        if bg in rec_tags_lc:
            score += 2
    return score


def _lexical_score(
    rec: Dict[str, Any],
    query_tokens: List[str],
    required_tags: List[str],
) -> float:
    """结合精确子串/标签打分与 SQLite FTS5 真 BM25（IDF + 长度归一化）。"""
    rec_tags = {str(t).lower() for t in (rec.get("tags") or [])}
    for t in required_tags:
        if t not in rec_tags:
            return 0.0
    base = float(_score(rec, query_tokens, required_tags))
    bm25 = max(0.0, float(rec.get("_bm25_score") or 0.0))
    if base <= 0.0 and bm25 <= 0.0:
        return 0.0
    return base + min(bm25, 20.0) * 0.5


def _strip_internal_fields(rec: Dict[str, Any]) -> Dict[str, Any]:
    """返回剥离内部检索元数据后的浅拷贝，避免泄漏给 LLM 或测试断言。"""
    out = dict(rec)
    out.pop("_bm25_score", None)
    out.pop("_content_hash", None)
    return out


def _temp_weight(rec: Dict[str, Any]) -> float:
    """读 record 的温度权重；缺失或非法值默认 cold (1.0)。"""
    temp = rec.get("temp") or _TEMP_COLD
    return _TEMP_WEIGHT.get(temp, 1.0)


def _get_namespace_manager(agent_id: Optional[str]):
    try:
        from backend.memory_manager import get_memory_manager

        ns = get_memory_manager(agent_id=agent_id).namespace_manager
        return ns if ns.is_active() else None
    except Exception:
        return None


def _short_hash(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8", errors="ignore")).hexdigest()[:12]


def _load_namespace_records(agent_id: Optional[str]) -> List[Dict[str, Any]]:
    """v5 命名空间记忆 → recall 伪记录（带稳定 ID 与内容指纹，供 FTS5 + 向量增量同步）。

    让 recall_memory 不只搜 create_memory 的 KV 存储：全局层条目、项目状态卡、
    专题树叉、timeline 事件全部参与 FTS5 真 BM25 + 语义向量混合检索。
    伪记录只读不写（recall_count/温度升温只作用于 KV 记录，id 前缀隔离天然跳过）。
    """
    ns = _get_namespace_manager(agent_id)
    if ns is None:
        return []

    def _ts_from_date(value: Any, fallback: int = 0) -> int:
        try:
            from datetime import datetime

            return int(datetime.fromisoformat(str(value)[:19]).timestamp())
        except Exception:
            try:
                from datetime import datetime

                return int(datetime.fromisoformat(str(value)[:10]).timestamp())
            except Exception:
                return fallback

    records: List[Dict[str, Any]] = []
    seen_ids: set[str] = set()

    def _unique_id(base_id: str) -> str:
        rid = base_id
        suffix = 2
        while rid in seen_ids:
            rid = f"{base_id}_{suffix}"
            suffix += 1
        seen_ids.add(rid)
        return rid

    # 全局层：### [date] title 条目
    global_text = ns.read_global()
    for m in re.finditer(r"^### \[(\d{4}-\d{2}-\d{2})\]\s*(.+)$", global_text, re.M):
        start = m.end()
        nxt = global_text.find("\n### [", start)
        body = global_text[start: nxt if nxt != -1 else len(global_text)].strip()
        title_line = m.group(2).strip()
        content = (title_line + ("\n" + body if body else "")).strip()
        rid = _unique_id(f"ns_global_{_short_hash(m.group(1) + '|' + title_line)}")
        records.append({
            "id": rid,
            "content": content,
            "tags": ["global", "relationship"],
            "ts": _ts_from_date(m.group(1)),
            "temp": _TEMP_WARM,
            "source": "namespace_global",
            "_content_hash": _short_hash(content),
        })

    # 项目状态卡（每项目一条）+ 专题树叉 + timeline 事件
    for entry in ns.list_namespaces():
        if entry.get("status") == "archived":
            continue
        ns_id = entry.get("id") or ""
        tags = [entry.get("name", ns_id)] + list(entry.get("aliases") or [])
        card = ns.read_card(ns_id).strip()
        if card:
            rid = _unique_id(f"ns_card_{ns_id}")
            records.append({
                "id": rid,
                "content": card,
                "tags": tags,
                "ts": _ts_from_date(entry.get("updated_at"), fallback=int(time.time())),
                "temp": _TEMP_WARM,
                "source": "namespace_card",
                "namespace_id": ns_id,
                "_content_hash": _short_hash(card),
            })
        for t in ns.list_topics(ns_id):
            t_name = t.get("name") or ""
            t_body = ns.read_topic(ns_id, t_name).strip()
            if not t_body:
                continue
            content = f"[{t_name}]\n{t_body}"
            rid = _unique_id(f"ns_topic_{ns_id}_{t_name}")
            records.append({
                "id": rid,
                "content": content,
                "tags": tags + [t_name],
                "ts": _ts_from_date(t.get("updated_at"), fallback=_ts_from_date(entry.get("updated_at"))),
                "temp": _TEMP_WARM,
                "source": "namespace_topic",
                "namespace_id": ns_id,
                "topic": t_name,
                "_content_hash": _short_hash(content),
            })
        for tl in ns.read_timeline(ns_id, limit=200):
            content = "。".join(
                str(tl.get(k, "")) for k in ("event", "decision", "cognition", "detail") if tl.get(k)
            )
            if not content:
                continue
            tl_key = f"{tl.get('ts', '')}|{tl.get('event', '')}|{content[:80]}"
            rid = _unique_id(f"ns_tl_{ns_id}_{_short_hash(tl_key)}")
            records.append({
                "id": rid,
                "content": content,
                "tags": tags,
                "ts": _ts_from_date(tl.get("ts")),
                "temp": _TEMP_COLD,
                "source": "namespace_timeline",
                "namespace_id": ns_id,
                "_content_hash": _short_hash(content),
            })

    return records


def _record_recall_hits(
    hit_records: List[Dict[str, Any]],
    bucket_paths: Dict[str, Path],
) -> None:
    """记录召回命中：更新 recall_count + last_recalled_at + 自动 promote 温度，按 scope 分桶写盘。

    Args:
        hit_records: 本次返给 LLM 的记忆列表（dict，每个含 _scope 标注来源 bucket）。
        bucket_paths: scope 名 → 该 bucket 的 jsonl 路径。

    设计：
    - 一次 recall 多条命中 → 按 scope 分组 → 每个 bucket 仅 load+save 一次（IO 最小化）
    - 用户显式设过 temp（temp_user_set=True）的记忆不参与自动升温
    - 写盘失败 logger.warning 不抛——recall 主流程不能因为温度统计写不进去就破
    """
    if not hit_records:
        return

    now = time.time()
    by_scope: Dict[str, set] = {}
    for r in hit_records:
        s = r.get("_scope") or "private"
        mid = r.get("id")
        if not mid:
            continue
        by_scope.setdefault(s, {})[mid] = int(r.get("recall_count", 0) or 0)

    for scope_name, hit_seed_counts in by_scope.items():
        path = bucket_paths.get(scope_name)
        if not path or not hit_seed_counts:
            continue
        # 优先写入 SQLite WAL 侧表（O(K) < 0.5ms）：零 JSONL 重写、零缓存失效、零 FTS5 重建
        try:
            from backend.search_index import get_search_index

            idx = get_search_index(hint_dir=path.parent)
            idx.record_memory_recall_hits(path, hit_seed_counts, now)
            continue
        except Exception as exc:
            logger.debug("SQLite recall stats write failed, falling back to JSONL (%s): %s", path, exc)

        # 兜底：SQLite 不可用时再退回持锁 JSONL 写回
        try:
            with _get_kv_lock(path):
                records = _load_records(path)
                changed = False
                for rec in records:
                    if rec.get("id") not in hit_seed_counts:
                        continue
                    rec["recall_count"] = int(rec.get("recall_count", 0) or 0) + 1
                    rec["last_recalled_at"] = now
                    if not rec.get("temp_user_set"):
                        cur = rec.get("temp", _TEMP_COLD) or _TEMP_COLD
                        target = _auto_temp_from_count(rec["recall_count"])
                        if target > cur:
                            rec["temp"] = target
                    changed = True
                if changed:
                    _save_records(path, records)
        except Exception as exc:
            logger.warning("save records for recall hit update failed (%s): %s", path, exc)


def _decay_cold_records(
    records: List[Dict[str, Any]],
    decay_days: int = 14,
) -> int:
    """对长时间没被 recall 的 warm/burning 记录降一档。返回被改动的条目数。

    跟 memory_manager.py:178-205 同语义（每 14 天降一档），但作用在 KV jsonl 而非 MEMORY.md。
    locked=True 跳过；temp_user_set=True 也跳过（用户显式标的执念不衰减）。

    被 memory_audit 工具调用（不在 recall 路径里跑，避免无关开销）。
    """
    now = time.time()
    threshold = decay_days * 86400
    changed = 0
    for r in records:
        if r.get("locked"):
            continue
        if r.get("temp_user_set"):
            continue
        last = r.get("last_recalled_at") or r.get("ts") or now
        if now - last < threshold:
            continue
        cur = r.get("temp", _TEMP_COLD) or _TEMP_COLD
        if cur > _TEMP_COLD:
            r["temp"] = cur - 1
            changed += 1
    return changed


def recall_memory_tool(
    query: Optional[str] = None,
    tags: Optional[List[str]] = None,
    top_k: int = _DEFAULT_TOP_K,
    agent_id: Optional[str] = None,
    scope: str = "private",
) -> str:
    """BM25 检索（单 bucket）。scope='all' 请走 recall_memory_async。"""
    top_k = max(1, min(int(top_k or _DEFAULT_TOP_K), _MAX_TOP_K))
    query_tokens = [t for t in (query or "").lower().split() if t]
    required_tags = [str(t).strip().lower() for t in (tags or []) if str(t).strip()]
    list_mode = not query_tokens and not required_tags

    if scope not in ("private", "shared"):
        # sync 路径不支持 'all'（多 bucket 读需要联动 RRF，走 async）
        return json.dumps({
            "error": f"sync recall_memory_tool requires scope in (private, shared); got {scope!r}. Use recall_memory_async for scope='all'."
        })

    p = _resolve_kv_path(agent_id, scope=scope)
    if list_mode:
        records = _load_records(p)
        if not records:
            return json.dumps({"results": [], "total": 0, "returned": 0, "store": str(p), "scope": scope})
        # 无过滤 → 按时间倒序列出 (替代旧 list_memories)
        records.sort(key=lambda r: r.get("ts", 0), reverse=True)
        top = records[:top_k]
        return json.dumps({
            "results": top,
            "total": len(records),
            "returned": len(top),
            "mode": "list",
            "store": str(p),
            "scope": scope,
        }, ensure_ascii=False)

    # 非 list 模式：优先用 SQLite FTS5 增量索引做候选预筛（包含 query、CJK 2-gram 与 tags），再走真 BM25 精排
    records: Optional[List[Dict[str, Any]]] = None
    fts_terms = list(query_tokens) + _expand_cjk_bigrams(query_tokens) + list(required_tags)
    if fts_terms and p.exists():
        try:
            from backend.search_index import get_search_index, is_fts5_enabled
            if is_fts5_enabled():
                idx = get_search_index(hint_dir=p.parent)
                records = idx.sync_and_search_memory_file(
                    p, fts_terms, load_records_fn=_load_records
                )
                if records is not None:
                    records = _overlay_recall_stats(p, records)
        except Exception as exc:
            logger.warning("recall_memory FTS5 fallback: %s", exc)
            records = None

    if records is None:
        records = _load_records(p)
        if not records:
            return json.dumps({"results": [], "total": 0, "returned": 0, "store": str(p), "scope": scope})

    scored: List[tuple[float, Dict[str, Any]]] = []
    for rec in records:
        s = _lexical_score(rec, query_tokens, required_tags)
        if s > 0:
            # 温度加权：burning 记忆排前面
            weighted = float(s) * _temp_weight(rec)
            scored.append((weighted, rec))

    # score 降序，相同分数下 ts 降序（最近的优先）
    scored.sort(key=lambda x: (x[0], x[1].get("ts", 0)), reverse=True)
    top_pairs = scored[:top_k]
    top = [_strip_internal_fields(rec) for _, rec in top_pairs]

    # 写盘：被命中的记忆 recall_count++ + last_recalled_at + 可能升温
    # sync 路径单 bucket 简单：所有 hit 都来自 scope 这个 bucket
    for r in top:
        r["_scope"] = scope
    _record_recall_hits(top, {scope: p})

    return json.dumps({
        "results": top,
        "total": len(scored),
        "returned": len(top),
        "store": str(p),
        "scope": scope,
        "mode": "bm25",
    }, ensure_ascii=False)


# ============================================================================
# list_memories / delete_memory（合并到一个工具签名内）
# ============================================================================

def list_memories_tool(agent_id: Optional[str] = None, limit: int = 20) -> str:
    limit = max(1, min(int(limit or 20), 100))
    p = _resolve_kv_path(agent_id)
    records = _load_records(p)
    records.sort(key=lambda r: r.get("ts", 0), reverse=True)
    return json.dumps({
        "results": records[:limit],
        "total": len(records),
        "returned": min(len(records), limit),
        "store": str(p),
    }, ensure_ascii=False)


def delete_memory_tool(
    memory_id: str,
    agent_id: Optional[str] = None,
    scope: str = "private",
) -> str:
    """删除记忆。scope='private'/'shared'：在指定 bucket 找；'auto'：先 private 再 shared。

    embedding 启用时会顺带从向量索引里清理对应条目，避免"jsonl 删了但向量还在"的孤儿。
    """
    if not memory_id:
        return json.dumps({"error": "memory_id required"})

    if scope == "auto":
        scopes_to_try = ["private", "shared"]
    elif scope in ("private", "shared"):
        scopes_to_try = [scope]
    else:
        return json.dumps({"error": f"invalid scope: {scope!r}"})

    last_err = None
    for s in scopes_to_try:
        p = _resolve_kv_path(agent_id, scope=s)
        with _get_kv_lock(p):
            records = _load_records(p)
            new_records = [r for r in records if r.get("id") != memory_id]
            if len(new_records) == len(records):
                last_err = f"memory not found in scope={s}: {memory_id}"
                continue
            _save_records(p, new_records)
            remaining_count = len(new_records)

        # 同步清理 SQLite WAL 召回统计侧表
        try:
            from backend.search_index import get_search_index
            get_search_index(hint_dir=p.parent).delete_memory_recall_stat(p, memory_id)
        except Exception:
            pass

        # 同步清理 embedding 索引（如果启用了）
        try:
            from backend.embedding_index import get_index
            bucket_key, bucket_dir = _resolve_embedding_bucket(agent_id, s)
            idx = get_index(bucket_key, bucket_dir)
            if idx is not None:
                idx.remove(memory_id)
        except Exception as exc:
            logger.warning("embedding index cleanup failed for %s: %s", memory_id, exc)

        return json.dumps({
            "success": True,
            "deleted_id": memory_id,
            "scope": s,
            "remaining": remaining_count,
        }, ensure_ascii=False)

    return json.dumps({"error": last_err or f"memory not found: {memory_id}"})


# ============================================================================
# handler
# ============================================================================

_CONTEXT_KEYS = {"session_id", "llm_client", "trace_id", "agent_id"}


def _drop(kwargs):
    return {k: v for k, v in kwargs.items() if k not in _CONTEXT_KEYS}


async def _handle_save_memory(**kwargs):
    args = _drop(kwargs)
    return await save_memory_async(
        content=args.get("content", ""),
        tags=args.get("tags"),
        agent_id=kwargs.get("agent_id"),
        memory_id=args.get("memory_id") or args.get("id"),
        title=args.get("title"),
        user_triggered=args.get("user_triggered"),
        scope=args.get("scope") or "private",
        temp=args.get("temp"),
        locked=args.get("locked"),
    )


async def _handle_recall_memory(**kwargs):
    args = _drop(kwargs)
    return await recall_memory_async(
        query=args.get("query"),
        tags=args.get("tags"),
        top_k=args.get("top_k", _DEFAULT_TOP_K),
        agent_id=kwargs.get("agent_id"),
        scope=args.get("scope") or "private",
        mode=args.get("mode") or "auto",
    )


def _handle_list_memories(**kwargs):
    args = _drop(kwargs)
    return list_memories_tool(
        agent_id=kwargs.get("agent_id"),
        limit=args.get("limit", 20),
    )


async def _handle_delete_memory(**kwargs):
    args = _drop(kwargs)
    # delete 不需要 await（无网络调用），但为了跟 save/recall handler 签名一致改 async
    return delete_memory_tool(
        memory_id=args.get("memory_id") or args.get("id", ""),
        agent_id=kwargs.get("agent_id"),
        scope=args.get("scope") or "auto",  # 默认 auto：先 private 找不到再试 shared
    )


# ============================================================================
# create_memory: 对齐 Cascade create_memory(Action) 接口的统一写工具
# ============================================================================

_CREATE_MEMORY_ACTIONS = {"create", "update", "delete"}


async def _handle_create_memory(**kwargs):
    args = _drop(kwargs)
    action = (args.get("action") or "").strip().lower()
    if action not in _CREATE_MEMORY_ACTIONS:
        return json.dumps({
            "error": f"action must be one of {sorted(_CREATE_MEMORY_ACTIONS)}, got: {action!r}"
        })

    agent_id = kwargs.get("agent_id")
    scope = args.get("scope") or "private"

    if action == "delete":
        mid = args.get("id") or args.get("memory_id") or ""
        if not mid:
            return json.dumps({"error": "id required for action='delete'"})
        # delete 默认 auto：用户/LLM 不知道在 private 还是 shared 时自动两边找
        return delete_memory_tool(memory_id=mid, agent_id=agent_id, scope=args.get("scope") or "auto")

    # create / update
    content = args.get("content") or ""
    if not content:
        return json.dumps({"error": "content required for action='create'/'update'"})

    if action == "update":
        mid = args.get("id") or args.get("memory_id")
        if not mid:
            return json.dumps({"error": "id required for action='update'"})
    else:
        mid = None  # create: 新建

    return await save_memory_async(
        content=content,
        tags=args.get("tags"),
        agent_id=agent_id,
        memory_id=mid,
        title=args.get("title"),
        user_triggered=args.get("user_triggered"),
        scope=scope,
        temp=args.get("temp"),
        locked=args.get("locked"),
    )


# ============================================================================
# v2: async 路径 — sync 之上叠加 embedding + 多 bucket + 可解释 match_reason
# ============================================================================

def _embed_text_for_memory(rec: Dict[str, Any]) -> str:
    """构造 embedding 输入文本：title + content + tags 拼接。

    标题往往是高质量摘要，tag 提供领域信号；空 title 时只用 content + tags。
    """
    parts = []
    title = (rec.get("title") or "").strip()
    if title:
        parts.append(title)
    parts.append(rec.get("content", ""))
    tags = rec.get("tags") or []
    if tags:
        parts.append(" ".join(tags))
    return "\n".join(parts).strip()


async def save_memory_async(
    content: str,
    tags: Optional[List[str]] = None,
    agent_id: Optional[str] = None,
    memory_id: Optional[str] = None,
    title: Optional[str] = None,
    user_triggered: Optional[bool] = None,
    scope: str = "private",
    temp: Optional[Any] = None,
    locked: Optional[bool] = None,
) -> str:
    """async save：sync 之上叠加 embedding 向量化。

    embedding 失败兜底：jsonl 已经写入，下次 recall BM25 仍然能命中；
    重新启用 embedding 后 reindex 路径会把这条补上向量。
    """
    # 先调 sync 写 jsonl（这一步必须成功，否则 embedding 也没意义）
    sync_result = save_memory_tool(
        content=content,
        tags=tags,
        agent_id=agent_id,
        memory_id=memory_id,
        title=title,
        user_triggered=user_triggered,
        scope=scope,
        temp=temp,
        locked=locked,
    )

    # 解析返回，拿 memory_id；error 路径直接透传
    try:
        result = json.loads(sync_result)
    except Exception:
        return sync_result
    if not result.get("success"):
        return sync_result

    rec = result.get("memory") or {}
    mid = rec.get("id")
    if not mid:
        return sync_result

    # 算 embedding 写索引（embedding 未启用时短路）
    embedding_status = "skipped (not enabled)"
    try:
        from backend.embedding_client import get_client
        from backend.embedding_index import get_index

        client = get_client()
        if client is not None:
            text = _embed_text_for_memory(rec)
            vec = await client.embed(text)
            if vec is not None:
                bucket_key, bucket_dir = _resolve_embedding_bucket(agent_id, scope)
                idx = get_index(bucket_key, bucket_dir)
                if idx is not None:
                    idx.add(mid, vec)
                    embedding_status = "indexed"
                else:
                    embedding_status = "skipped (index unavailable)"
            else:
                embedding_status = "skipped (embed returned None)"
    except Exception as exc:
        # 任何 embedding 异常都不能影响 save 主流程
        logger.warning("embedding indexing failed for %s: %s", mid, exc)
        embedding_status = f"failed: {exc}"

    # 把 embedding 状态注回返回 json
    result["embedding"] = embedding_status
    return json.dumps(result, ensure_ascii=False)


def _rrf_fuse(
    bm25_ranked: List[Dict[str, Any]],
    vector_ranked: List[tuple],
    records_by_id: Dict[str, Dict[str, Any]],
    k: int = 60,
) -> List[Dict[str, Any]]:
    """Reciprocal Rank Fusion：融合 BM25 排名和 vector 排名。

    对每个候选 id：
        rrf_score = sum(1 / (k + rank_in_each_list))
    rank 从 1 开始；不在某个列表里 → 该项贡献为 0。
    业界默认 k=60，让靠后的 rank 权重快速衰减。

    bm25_ranked: List[record dict]，已按 BM25 score 降序
    vector_ranked: List[(memory_id, similarity)]，已按 sim 降序
    """
    fused: Dict[str, Dict[str, Any]] = {}

    for rank, rec in enumerate(bm25_ranked, start=1):
        mid = rec.get("id")
        if not mid:
            continue
        entry = fused.setdefault(mid, {
            "record": rec,
            "rrf_score": 0.0,
            "bm25_rank": None,
            "vector_rank": None,
            "vector_sim": None,
        })
        entry["bm25_rank"] = rank
        entry["rrf_score"] += 1.0 / (k + rank)

    for rank, (mid, sim) in enumerate(vector_ranked, start=1):
        if not mid:
            continue
        rec = records_by_id.get(mid)
        if rec is None:
            # vector 索引里有但 jsonl 已删 → 跳过（孤儿）
            continue
        entry = fused.setdefault(mid, {
            "record": rec,
            "rrf_score": 0.0,
            "bm25_rank": None,
            "vector_rank": None,
            "vector_sim": None,
        })
        entry["vector_rank"] = rank
        entry["vector_sim"] = float(sim)
        entry["rrf_score"] += 1.0 / (k + rank)

    # 按 rrf_score 降序
    return sorted(fused.values(), key=lambda x: x["rrf_score"], reverse=True)


async def _sync_and_search_namespace_vectors(
    agent_id: Optional[str],
    ns_records: List[Dict[str, Any]],
    client: Any,
    qvec: Any,
    top_k: int,
) -> List[Tuple[str, float]]:
    """v5 命名空间记忆的懒批量向量索引（按内容指纹增量更新，仅落盘一次）与语义检索。"""
    if not ns_records or client is None or qvec is None:
        return []
    try:
        from backend.embedding_index import get_index

        _, priv_dir = _resolve_embedding_bucket(agent_id, "private")
        ns_bucket_key = f"ns:{agent_id or '_global'}"
        ns_bucket_dir = priv_dir / "namespaces"
        ns_idx = get_index(ns_bucket_key, ns_bucket_dir)
        if ns_idx is None:
            return []

        valid_ids = {str(r["id"]) for r in ns_records if r.get("id")}

        def _plan_sync() -> List[Dict[str, Any]]:
            # 清理已删除/已归档的孤儿命名空间向量
            if callable(getattr(ns_idx, "prune_missing", None)):
                ns_idx.prune_missing(valid_ids)
            needs_fn = getattr(ns_idx, "needs_update", None)
            to_update: List[Dict[str, Any]] = []
            for r in ns_records:
                if len(to_update) >= _MAX_NS_EMBED_PER_CALL:
                    break
                rid = str(r.get("id") or "")
                if not rid:
                    continue
                chash = str(r.get("_content_hash") or _short_hash(r.get("content", "")))
                if callable(needs_fn):
                    if needs_fn(rid, chash):
                        to_update.append(r)
                elif not ns_idx.has(rid):
                    to_update.append(r)
            return to_update

        to_update = await asyncio.to_thread(_plan_sync)
        if to_update:
            texts = [_embed_text_for_memory(r) for r in to_update]
            embed_batch_fn = getattr(client, "embed_batch", None)
            vecs: List[Any] = []
            if callable(embed_batch_fn):
                try:
                    vecs = list(await embed_batch_fn(texts))
                except Exception as exc:
                    logger.warning("namespace embed_batch failed, fallback single: %s", exc)
                    vecs = []
            if len(vecs) != len(to_update):
                vecs = []
                for t in texts:
                    try:
                        vecs.append(await client.embed(t))
                    except Exception:
                        vecs.append(None)

            batch_items = [
                (
                    str(r["id"]),
                    vec,
                    str(r.get("_content_hash") or _short_hash(r.get("content", ""))),
                )
                for r, vec in zip(to_update, vecs)
                if vec is not None
            ]
            if batch_items:
                add_batch_fn = getattr(ns_idx, "add_batch", None)
                if callable(add_batch_fn):
                    await asyncio.to_thread(add_batch_fn, batch_items)
                else:
                    for rid, vec, _ in batch_items:
                        await asyncio.to_thread(ns_idx.add, rid, vec)

        return list(await asyncio.to_thread(ns_idx.search, qvec, top_k))
    except Exception as exc:
        logger.warning("namespace vector recall failed: %s", exc)
        return []


def _prepare_recall_candidates_sync(
    *,
    agent_id: Optional[str],
    scopes: List[str],
    scope: str,
    query_tokens: List[str],
    required_tags: List[str],
    list_mode: bool,
    need_full_lookup: bool,
) -> Dict[str, Any]:
    """在工作线程完成全部磁盘/SQLite FTS5 加载与词法候选筛排，避免阻塞事件循环。"""
    from backend.search_index import get_search_index, is_fts5_enabled

    fts_on = is_fts5_enabled()
    fts_terms = list(query_tokens) + _expand_cjk_bigrams(query_tokens) + list(required_tags)

    stores: List[str] = []
    bucket_paths: Dict[str, Path] = {}
    records_by_id: Dict[str, Dict[str, Any]] = {}
    lexical_candidates: Dict[str, Dict[str, Any]] = {}
    all_records: List[Dict[str, Any]] = []
    ns_records: List[Dict[str, Any]] = []

    for s in scopes:
        p = _resolve_kv_path(agent_id, scope=s)
        bucket_paths[s] = p
        stores.append(str(p))

        fts_hits: Optional[List[Dict[str, Any]]] = None
        if not list_mode and fts_on and fts_terms and p.exists():
            try:
                sidx = get_search_index(hint_dir=p.parent)
                fts_hits = sidx.sync_and_search_memory_file(
                    p, fts_terms, load_records_fn=_load_records
                )
                if fts_hits is not None:
                    fts_hits = _overlay_recall_stats(p, fts_hits)
            except Exception as exc:
                logger.warning("recall_memory_async KV FTS5 fallback: %s", exc)
                fts_hits = None

        if fts_hits is not None:
            for r in fts_hits:
                mid = r.get("id")
                if not mid:
                    continue
                rc = dict(r)
                rc["_scope"] = s
                lexical_candidates[mid] = rc
                records_by_id.setdefault(mid, rc)

        if list_mode or need_full_lookup or fts_hits is None:
            for r in _load_records(p):
                mid = r.get("id")
                if not mid:
                    continue
                rc = dict(r)
                rc["_scope"] = s
                if mid not in records_by_id:
                    records_by_id[mid] = rc
                all_records.append(rc)
                if fts_hits is None:
                    lexical_candidates.setdefault(mid, rc)

    # v5 命名空间记忆（全局层 / 项目状态卡 / 专题树叉 / timeline）
    if scope in ("private", "all"):
        ns_mgr = _get_namespace_manager(agent_id)
        if ns_mgr is not None:
            ns_dir = getattr(ns_mgr, "dir", None) or getattr(ns_mgr, "base_dir", None)
            fts_ns_hits: Optional[List[Dict[str, Any]]] = None
            loaded_ns_once: Optional[List[Dict[str, Any]]] = None

            def _load_ns_cached() -> List[Dict[str, Any]]:
                nonlocal loaded_ns_once
                if loaded_ns_once is None:
                    loaded_ns_once = _load_namespace_records(agent_id)
                return loaded_ns_once

            if not list_mode and fts_on and fts_terms and isinstance(ns_dir, Path) and ns_dir.exists():
                try:
                    sidx = get_search_index(hint_dir=ns_dir)
                    fts_ns_hits = sidx.sync_and_search_namespaces(
                        ns_dir, fts_terms, load_records_fn=_load_ns_cached
                    )
                except Exception as exc:
                    logger.warning("recall_memory_async namespace FTS5 fallback: %s", exc)
                    fts_ns_hits = None

            if fts_ns_hits is not None:
                for r in fts_ns_hits:
                    mid = r.get("id")
                    if not mid:
                        continue
                    rc = dict(r)
                    rc["_scope"] = "private"
                    lexical_candidates[mid] = rc
                    records_by_id.setdefault(mid, rc)

            if list_mode or need_full_lookup or fts_ns_hits is None:
                ns_records = _load_ns_cached()
                for r in ns_records:
                    mid = r.get("id")
                    if not mid:
                        continue
                    rc = dict(r)
                    rc["_scope"] = "private"
                    records_by_id.setdefault(mid, rc)
                    all_records.append(rc)
                    if fts_ns_hits is None:
                        lexical_candidates.setdefault(mid, rc)
        stores.append("namespaces(global+cards+timeline)")

    # 词法真 BM25 精排
    bm25_scored: List[Tuple[float, Dict[str, Any]]] = []
    if not list_mode:
        for rec in lexical_candidates.values():
            s_val = _lexical_score(rec, query_tokens, required_tags)
            if s_val > 0:
                bm25_scored.append((s_val, rec))
        bm25_scored.sort(key=lambda x: (x[0], x[1].get("ts", 0)), reverse=True)

    return {
        "stores": stores,
        "bucket_paths": bucket_paths,
        "records_by_id": records_by_id,
        "all_records": all_records,
        "ns_records": ns_records,
        "bm25_scored": bm25_scored,
    }


async def recall_memory_async(
    query: Optional[str] = None,
    tags: Optional[List[str]] = None,
    top_k: int = _DEFAULT_TOP_K,
    agent_id: Optional[str] = None,
    scope: str = "private",
    mode: str = "auto",
) -> str:
    """async recall：全异步零阻塞 + FTS5 真 BM25 + KV/v5命名空间混合向量 RRF + match_reason。

    scope:
        'private' (默认) — 仅查 agent 私有（含 v5 命名空间记忆）
        'shared'         — 仅查跨角色共享
        'all'            — 私有 + 共享 RRF 融合

    mode:
        'auto'   (默认) — embedding 启用 → 混合；未启用 → BM25
        'bm25'         — 强制 BM25（调试用）
        'vector'       — 强制向量；未启用 → 空结果 + 提示
    """
    top_k = max(1, min(int(top_k or _DEFAULT_TOP_K), _MAX_TOP_K))
    query_tokens = [t for t in (query or "").lower().split() if t]
    required_tags = [str(t).strip().lower() for t in (tags or []) if str(t).strip()]
    list_mode = not query_tokens and not required_tags

    if mode not in ("auto", "bm25", "vector"):
        return json.dumps({"error": f"invalid mode: {mode!r}. Use 'auto'/'bm25'/'vector'."})
    if scope not in ("private", "shared", "all"):
        return json.dumps({"error": f"invalid scope: {scope!r}. Use 'private'/'shared'/'all'."})

    scopes = ["private", "shared"] if scope == "all" else [scope]

    # 先检查 embedding 客户端是否就绪，决定是否需要全量 lookup 表与命名空间向量同步
    emb_client = None
    vector_status = "not_attempted"
    if not list_mode and mode in ("auto", "vector") and query:
        try:
            from backend.embedding_client import get_client

            emb_client = get_client()
            if emb_client is None:
                vector_status = "embedding_disabled"
        except Exception as exc:
            logger.warning("get embedding client failed: %s", exc)
            vector_status = f"failed: {exc}"

    need_full_lookup = list_mode or (emb_client is not None)
    prep = await asyncio.to_thread(
        _prepare_recall_candidates_sync,
        agent_id=agent_id,
        scopes=scopes,
        scope=scope,
        query_tokens=query_tokens,
        required_tags=required_tags,
        list_mode=list_mode,
        need_full_lookup=need_full_lookup,
    )

    stores = prep["stores"]
    bucket_paths = prep["bucket_paths"]
    records_by_id: Dict[str, Dict[str, Any]] = prep["records_by_id"]
    all_records: List[Dict[str, Any]] = prep["all_records"]
    ns_records: List[Dict[str, Any]] = prep["ns_records"]
    bm25_scored: List[Tuple[float, Dict[str, Any]]] = prep["bm25_scored"]

    # 空 query+tags → list 模式（按时间倒序）
    if list_mode:
        if not all_records:
            return json.dumps({
                "results": [],
                "total": 0,
                "returned": 0,
                "stores": stores,
                "scope": scope,
                "mode": mode,
            }, ensure_ascii=False)
        all_records.sort(key=lambda r: r.get("ts", 0), reverse=True)
        top = [_strip_internal_fields(r) for r in all_records[:top_k]]
        return json.dumps({
            "results": top,
            "total": len(all_records),
            "returned": len(top),
            "mode": "list",
            "stores": stores,
            "scope": scope,
        }, ensure_ascii=False)

    if not records_by_id and not bm25_scored:
        return json.dumps({
            "results": [],
            "total": 0,
            "returned": 0,
            "stores": stores,
            "scope": scope,
            "mode": mode,
        }, ensure_ascii=False)

    bm25_ranked: List[Dict[str, Any]] = [rec for _, rec in bm25_scored]
    bm25_score_map: Dict[str, float] = {
        str(rec["id"]): s_val for s_val, rec in bm25_scored if rec.get("id")
    }

    # ── vector 召回（KV buckets + v5 命名空间 bucket，全部零阻塞异步）──
    vector_ranked: List[Tuple[str, float]] = []
    if emb_client is not None and query:
        try:
            from backend.embedding_index import get_index

            qvec = await emb_client.embed(query)
            if qvec is None:
                vector_status = "embed_query_failed"
            else:
                merged: Dict[str, float] = {}

                def _search_kv_buckets() -> Dict[str, float]:
                    local_merged: Dict[str, float] = {}
                    for s in scopes:
                        bucket_key, bucket_dir = _resolve_embedding_bucket(agent_id, s)
                        idx = get_index(bucket_key, bucket_dir)
                        if idx is None:
                            continue
                        for mid, sim in idx.search(qvec, top_k=top_k * 2):
                            if mid not in local_merged or sim > local_merged[mid]:
                                local_merged[mid] = sim
                    return local_merged

                merged.update(await asyncio.to_thread(_search_kv_buckets))

                # v5 命名空间记忆向量检索（仅 private / all 视角）
                if scope in ("private", "all") and ns_records:
                    ns_hits = await _sync_and_search_namespace_vectors(
                        agent_id, ns_records, emb_client, qvec, top_k * 2
                    )
                    for mid, sim in ns_hits:
                        if mid not in merged or sim > merged[mid]:
                            merged[mid] = sim

                # 若指定了必备 tags，过滤向量召回结果保持语义一致
                if required_tags:
                    req_set = set(required_tags)
                    merged = {
                        mid: sim
                        for mid, sim in merged.items()
                        if mid in records_by_id
                        and req_set.issubset({str(t).lower() for t in (records_by_id[mid].get("tags") or [])})
                    }

                vector_ranked = sorted(merged.items(), key=lambda x: x[1], reverse=True)
                vector_status = f"hits={len(vector_ranked)}"
        except Exception as exc:
            logger.warning("vector recall failed: %s", exc)
            vector_status = f"failed: {exc}"

    def _temp_meta(rec: Dict[str, Any]) -> Dict[str, Any]:
        """match_reason 里要展示的温度元信息。"""
        t = rec.get("temp", _TEMP_COLD) or _TEMP_COLD
        return {
            "temp": _TEMP_NAMES.get(t, "cold"),
            "temp_icon": _TEMP_LABELS.get(t, "❄️"),
            "recall_count": int(rec.get("recall_count", 0) or 0),
            "locked": bool(rec.get("locked")),
        }

    # ── 决定最终输出 ──
    if mode == "vector":
        if not vector_ranked:
            return json.dumps({
                "results": [],
                "total": 0,
                "returned": 0,
                "mode": "vector",
                "vector_status": vector_status,
                "scope": scope,
                "stores": stores,
                "hint": "vector mode requires embedding enabled and configured. Use mode='auto' for graceful fallback.",
            }, ensure_ascii=False)
        vector_weighted = sorted(
            ((mid, sim, sim * _temp_weight(records_by_id.get(mid, {}))) for mid, sim in vector_ranked),
            key=lambda x: x[2],
            reverse=True,
        )
        out = []
        for rank, (mid, sim, _) in enumerate(vector_weighted[:top_k], start=1):
            rec = records_by_id.get(mid)
            if rec is None:
                continue
            r = _strip_internal_fields(rec)
            r["match_reason"] = {
                "vector_sim": round(sim, 4),
                "vector_rank": rank,
                "tag_match": [t for t in (rec.get("tags") or []) if t in required_tags] if required_tags else [],
                "scope": rec.get("_scope"),
                **_temp_meta(rec),
            }
            out.append(r)
        await asyncio.to_thread(_record_recall_hits, out, bucket_paths)
        return json.dumps({
            "results": out,
            "total": len(vector_ranked),
            "returned": len(out),
            "mode": "vector",
            "vector_status": vector_status,
            "scope": scope,
            "stores": stores,
        }, ensure_ascii=False)

    if mode == "bm25" or not vector_ranked:
        bm25_weighted = sorted(
            (
                (rec, bm25_score_map.get(str(rec.get("id") or ""), 0.0) * _temp_weight(rec))
                for rec in bm25_ranked
            ),
            key=lambda x: (x[1], x[0].get("ts", 0)),
            reverse=True,
        )
        top = []
        for rank, (rec, _) in enumerate(bm25_weighted[:top_k], start=1):
            r = _strip_internal_fields(rec)
            r["match_reason"] = {
                "bm25_rank": rank,
                "tag_match": [t for t in (rec.get("tags") or []) if t in required_tags] if required_tags else [],
                "scope": rec.get("_scope"),
                "vector_status": vector_status,
                **_temp_meta(rec),
            }
            top.append(r)
        await asyncio.to_thread(_record_recall_hits, top, bucket_paths)
        return json.dumps({
            "results": top,
            "total": len(bm25_ranked),
            "returned": len(top),
            "mode": "bm25" if mode == "bm25" else "bm25_fallback",
            "vector_status": vector_status,
            "scope": scope,
            "stores": stores,
        }, ensure_ascii=False)

    # mode='auto' 且 vector + bm25 都有 → RRF 融合 + 温度加权
    fused = _rrf_fuse(bm25_ranked, vector_ranked, records_by_id, k=60)
    for entry in fused:
        entry["weighted_rrf"] = entry["rrf_score"] * _temp_weight(entry["record"])
    fused.sort(key=lambda e: e["weighted_rrf"], reverse=True)
    out = []
    for entry in fused[:top_k]:
        rec = entry["record"]
        r = _strip_internal_fields(rec)
        r["match_reason"] = {
            "bm25_rank": entry["bm25_rank"],
            "vector_rank": entry["vector_rank"],
            "vector_sim": round(entry["vector_sim"], 4) if entry["vector_sim"] is not None else None,
            "rrf_score": round(entry["rrf_score"], 6),
            "weighted_rrf": round(entry["weighted_rrf"], 6),
            "tag_match": [t for t in (rec.get("tags") or []) if t in required_tags] if required_tags else [],
            "scope": rec.get("_scope"),
            **_temp_meta(rec),
        }
        out.append(r)
    await asyncio.to_thread(_record_recall_hits, out, bucket_paths)

    return json.dumps({
        "results": out,
        "total": len(fused),
        "returned": len(out),
        "mode": "hybrid_rrf",
        "vector_status": vector_status,
        "scope": scope,
        "stores": stores,
    }, ensure_ascii=False)
