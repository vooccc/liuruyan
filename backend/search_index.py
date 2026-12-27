"""嵌入式 SQLite FTS5 统一检索引擎（跨会话 transcript + KV 记忆）。

设计目标：
- 零外部依赖：直接使用 Python 3.11 内置 sqlite3 + FTS5（WAL 模式）
- 源真相不变：磁盘上的 `session.json` / `transcript.jsonl` / `kv_memories.jsonl` 仍是唯一真相，
  `search_index.db` 只是可随时重建的派生加速索引（删库即重建）
- 增量同步：按 `(mtime_ns, size)` 对比，未改动文件零磁盘 JSONL 解析
- 中英混合零漏召：CJK 2-gram + ASCII 词/3-gram 预分词写入 FTS5 `unicode61`，
  确保 2 字中文词（如“架构”“缓存”）与英文子串都能毫秒级命中并由原评分函数精排
- 测试隔离友好：按 DB 绝对路径分桶缓存连接，且支持 monkeypatch `agents_dir()` 时自动落在 tmp 目录，
  绝不污染生产 `data/search_index.db`
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

_SCHEMA_VERSION = 4
_MAX_CACHED_ENGINES = 8
_MAX_INDEX_CHARS = 32_768

_CJK_RUN_RE = re.compile(r"[\u4e00-\u9fff]+")
_ASCII_RUN_RE = re.compile(r"[A-Za-z0-9_]+")
_CAMEL_SPLIT_RE = re.compile(r"[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|\d|\b)|\d+")


def is_fts5_enabled() -> bool:
    raw = (os.getenv("LIURUYAN_DISABLE_FTS5", "") or "").strip().lower()
    return raw not in ("1", "true", "yes", "on")


def to_fts_tokens(text: str) -> str:
    """将中英文混合文本转为精简、高召回的 FTS5 unicode61 token 串。

    - CJK 连续串：拆重叠 2-gram（单字保留），任意 ≥2 字中文子串毫秒级命中且零漏召
    - ASCII 标识符：保留完整小写词 + snake_case / CamelCase 子词（不爆炸 3-gram，索引体积降 4x）
    """
    if not text:
        return ""
    sample = text[:_MAX_INDEX_CHARS]
    out: List[str] = []

    for m in _CJK_RUN_RE.finditer(sample):
        run = m.group(0)
        n = len(run)
        if n == 1:
            out.append(run)
        else:
            for i in range(n - 1):
                out.append(run[i : i + 2])

    for m in _ASCII_RUN_RE.finditer(sample):
        raw = m.group(0)
        low = raw.lower()
        if len(low) <= 64:
            out.append(low)
        else:
            out.append(low[:64])
        # 拆 snake_case 与 CamelCase 子词（如 SessionManager -> session, manager）
        if "_" in raw or any("A" <= ch <= "Z" for ch in raw):
            for seg in raw.split("_"):
                if not seg:
                    continue
                seg_low = seg.lower()
                if seg_low != low and len(seg_low) <= 64:
                    out.append(seg_low)
                for sub in _CAMEL_SPLIT_RE.findall(seg):
                    sub_low = sub.lower()
                    if sub_low != seg_low and sub_low != low:
                        out.append(sub_low)

    return " ".join(out)


def _keyword_to_fts_clause(kw: str) -> Tuple[Optional[str], Optional[str]]:
    """把单个查询词转为 (fts_clause, like_fallback_kw)。

    - CJK 词：拆 2-gram AND 精确匹配（零漏召）
    - ASCII 词：前缀匹配 `"tok"*`（0.5ms 极速命中）；同时标记短/单段 ASCII 在 FTS 命中偏少时可用 LIKE 补词中子串
    """
    kw_low = (kw or "").strip().lower()
    if not kw_low:
        return None, None

    parts: List[str] = []
    has_ascii = False

    for m in _CJK_RUN_RE.finditer(kw_low):
        run = m.group(0)
        if len(run) == 1:
            parts.append(f'"{run}"')
        else:
            for i in range(len(run) - 1):
                parts.append(f'"{run[i : i + 2]}"')

    for m in _ASCII_RUN_RE.finditer(kw_low):
        tok = m.group(0)
        has_ascii = True
        if len(tok) >= 2:
            parts.append(f'"{tok[:48]}"*')

    fts_clause = f"({' '.join(parts)})" if parts else None
    # 仅纯 ASCII 短词（<=5 字符，如 auth/db）可能需要词中子串兜底（如 reauthentication/mydb）
    like_kw = kw_low if (has_ascii and len(kw_low) <= 5 and not _CJK_RUN_RE.search(kw_low)) else None
    return fts_clause, like_kw


class SQLiteSearchIndex:
    """单库 FTS5 索引管理器（线程安全，WAL 模式）。"""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self._lock = threading.RLock()
        self._conn: Optional[sqlite3.Connection] = None

    def _ensure_conn(self) -> sqlite3.Connection:
        if self._conn is not None:
            return self._conn
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(
            str(self.db_path),
            timeout=5.0,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA temp_store=MEMORY")
        conn.execute("PRAGMA busy_timeout=5000")
        self._init_schema(conn)
        self._conn = conn
        return conn

    def _init_schema(self, conn: sqlite3.Connection) -> None:
        cur = conn.execute("PRAGMA user_version")
        ver = cur.fetchone()[0]
        if ver != _SCHEMA_VERSION:
            conn.executescript(
                """
                DROP TABLE IF EXISTS session_files;
                DROP TABLE IF EXISTS session_messages;
                DROP TABLE IF EXISTS session_messages_fts;
                DROP TABLE IF EXISTS memory_files;
                DROP TABLE IF EXISTS memory_records;
                DROP TABLE IF EXISTS memory_records_fts;
                """
            )
            conn.execute("VACUUM")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS session_files (
                session_dir TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                source TEXT NOT NULL,
                session_id TEXT NOT NULL,
                title TEXT NOT NULL,
                session_type TEXT NOT NULL,
                last_active_at TEXT,
                last_active_epoch REAL,
                meta_mtime_ns INTEGER NOT NULL,
                transcript_mtime_ns INTEGER NOT NULL,
                transcript_size INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS session_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_dir TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                ts_raw TEXT,
                ts_epoch REAL
            );
            CREATE INDEX IF NOT EXISTS idx_session_messages_dir
                ON session_messages(session_dir);

            CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5(
                tokens,
                tokenize='unicode61'
            );

            CREATE TABLE IF NOT EXISTS memory_files (
                file_path TEXT PRIMARY KEY,
                mtime_ns INTEGER NOT NULL,
                size INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS memory_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_path TEXT NOT NULL,
                mem_id TEXT NOT NULL,
                record_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_memory_records_file
                ON memory_records(file_path);

            CREATE VIRTUAL TABLE IF NOT EXISTS memory_records_fts USING fts5(
                tokens,
                tokenize='unicode61'
            );

            CREATE TABLE IF NOT EXISTS memory_recall_stats (
                file_path TEXT NOT NULL,
                mem_id TEXT NOT NULL,
                recall_count INTEGER NOT NULL DEFAULT 0,
                last_recalled_at REAL,
                PRIMARY KEY (file_path, mem_id)
            );
            CREATE INDEX IF NOT EXISTS idx_memory_recall_stats_file
                ON memory_recall_stats(file_path);
            """
        )
        conn.execute(f"PRAGMA user_version = {_SCHEMA_VERSION}")
        conn.commit()

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None

    # ── Session Transcript 索引与查询 ────────────────────────────────────

    def sync_and_search_sessions(
        self,
        session_dirs: Sequence[Tuple[Path, str]],
        keywords: Sequence[str],
        *,
        read_meta_fn: Callable[[Path], Optional[Dict[str, Any]]],
        read_messages_fn: Callable[[Path], List[Dict[str, Any]]],
        extract_text_fn: Callable[[Any], str],
        ts_to_epoch_fn: Callable[[Any], Optional[float]],
        valid_roles: Iterable[str] = ("user", "assistant"),
        role: Optional[str] = None,
        cutoff_ts: Optional[float] = None,
        candidate_limit: int = 250,
    ) -> List[Dict[str, Any]]:
        """增量同步当前作用域内的 session 目录，并执行 FTS5 候选检索。

        返回列表元素字段：
        session_dir, session_id, title, source, last_active_at, last_active_epoch,
        role, content, ts_raw, ts_epoch
        """
        if not session_dirs or not keywords:
            return []

        valid_role_set = set(valid_roles)

        # 1. 收集磁盘 stat（仅 stat，不读文件内容）
        disk_map: Dict[str, Tuple[Path, str, int, int, int]] = {}
        for sdir, kind in session_dirs:
            meta_p = sdir / "session.json"
            trans_p = sdir / "transcript.jsonl"
            try:
                meta_st = meta_p.stat()
            except OSError:
                continue
            try:
                trans_st = trans_p.stat()
                t_mtime = trans_st.st_mtime_ns
                t_size = trans_st.st_size
            except OSError:
                t_mtime = 0
                t_size = 0
            key = os.path.normcase(os.path.abspath(str(sdir)))
            disk_map[key] = (sdir, kind, meta_st.st_mtime_ns, t_mtime, t_size)

        if not disk_map:
            return []

        with self._lock:
            conn = self._ensure_conn()

            # 2. 查库中已有 stat，识别需要增量重建的 session
            existing_stats: Dict[str, Tuple[int, int, int]] = {}
            for row in conn.execute(
                "SELECT session_dir, meta_mtime_ns, transcript_mtime_ns, transcript_size FROM session_files"
            ):
                existing_stats[row["session_dir"]] = (
                    row["meta_mtime_ns"],
                    row["transcript_mtime_ns"],
                    row["transcript_size"],
                )

            to_reindex: List[Tuple[str, Path, str, int, int, int]] = []
            for key, (sdir, kind, m_mtime, t_mtime, t_size) in disk_map.items():
                prev = existing_stats.get(key)
                if prev != (m_mtime, t_mtime, t_size):
                    to_reindex.append((key, sdir, kind, m_mtime, t_mtime, t_size))

            # 3. 仅解析新增/变化的 session（事务批量写入）
            if to_reindex:
                with conn:
                    for key, sdir, kind, m_mtime, t_mtime, t_size in to_reindex:
                        self._delete_session_rows(conn, key)
                        meta = read_meta_fn(sdir)
                        if meta is None:
                            continue
                        session_type = str(meta.get("session_type") or "main")
                        if kind == "room":
                            source = f"room:{sdir.parent.parent.name}"
                        else:
                            source = f"agent:{meta.get('agent_id') or sdir.parent.parent.name}"
                        sid = str(meta.get("id") or sdir.name)
                        title = str(meta.get("title") or "未命名会话")
                        last_active_at = meta.get("last_active_at")
                        last_active_epoch = ts_to_epoch_fn(
                            meta.get("last_active_at") or meta.get("updated_at")
                        )

                        conn.execute(
                            """
                            INSERT OR REPLACE INTO session_files
                            (session_dir, kind, source, session_id, title, session_type,
                             last_active_at, last_active_epoch, meta_mtime_ns,
                             transcript_mtime_ns, transcript_size)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                key,
                                kind,
                                source,
                                sid,
                                title,
                                session_type,
                                last_active_at,
                                last_active_epoch,
                                m_mtime,
                                t_mtime,
                                t_size,
                            ),
                        )

                        if session_type == "worker" or t_size == 0:
                            continue

                        msgs = read_messages_fn(sdir / "transcript.jsonl")
                        ordinal = 0
                        for m in msgs:
                            mrole = m.get("role")
                            if mrole not in valid_role_set:
                                continue
                            text = extract_text_fn(m.get("content")).strip()
                            if not text:
                                continue
                            ts_raw = m.get("timestamp")
                            ts_epoch = ts_to_epoch_fn(ts_raw)
                            cur = conn.execute(
                                """
                                INSERT INTO session_messages
                                (session_dir, ordinal, role, content, ts_raw, ts_epoch)
                                VALUES (?, ?, ?, ?, ?, ?)
                                """,
                                (key, ordinal, mrole, text, ts_raw, ts_epoch),
                            )
                            rowid = cur.lastrowid
                            tokens = to_fts_tokens(text)
                            if tokens:
                                conn.execute(
                                    "INSERT INTO session_messages_fts(rowid, tokens) VALUES (?, ?)",
                                    (rowid, tokens),
                                )
                            ordinal += 1

            # 4. 构造 FTS5 + 可选 2-char ASCII LIKE 联合查询
            fts_clauses: List[str] = []
            like_kws: List[str] = []
            for kw in keywords:
                clause, like_kw = _keyword_to_fts_clause(kw)
                if clause:
                    fts_clauses.append(clause)
                if like_kw:
                    like_kws.append(like_kw)

            allowed_keys = set(disk_map.keys())
            hits_by_id: Dict[int, Dict[str, Any]] = {}

            where_extra = ["sf.session_type != 'worker'"]
            base_params: List[Any] = []
            if role:
                where_extra.append("sm.role = ?")
                base_params.append(role)
            if cutoff_ts is not None:
                where_extra.append("(sf.last_active_epoch IS NULL OR sf.last_active_epoch >= ?)")
                base_params.append(cutoff_ts)
            extra_sql = " AND ".join(where_extra)

            if fts_clauses:
                match_expr = " OR ".join(fts_clauses)
                sql = f"""
                    SELECT sm.id, sm.session_dir, sm.ordinal, sm.role, sm.content, sm.ts_raw, sm.ts_epoch,
                           sf.session_id, sf.title, sf.source, sf.last_active_at, sf.last_active_epoch,
                           -bm25(session_messages_fts) AS bm25_score
                    FROM session_messages_fts f
                    JOIN session_messages sm ON sm.id = f.rowid
                    JOIN session_files sf ON sf.session_dir = sm.session_dir
                    WHERE session_messages_fts MATCH ? AND {extra_sql}
                    ORDER BY bm25(session_messages_fts)
                    LIMIT ?
                """
                try:
                    rows = conn.execute(sql, [match_expr, *base_params, candidate_limit]).fetchall()
                    for r in rows:
                        if r["session_dir"] in allowed_keys:
                            row_dict = dict(r)
                            row_dict["bm25_score"] = max(0.0, float(row_dict.get("bm25_score") or 0.0))
                            hits_by_id[r["id"]] = row_dict
                except sqlite3.OperationalError as exc:
                    logger.warning("FTS5 session query fallback (%s): %s", match_expr, exc)
                    like_kws.extend(k.lower() for k in keywords)

            if like_kws and len(hits_by_id) < 20:
                like_conds = " OR ".join("lower(sm.content) LIKE ?" for _ in like_kws)
                like_params = [f"%{kw}%" for kw in like_kws]
                sql_like = f"""
                    SELECT sm.id, sm.session_dir, sm.ordinal, sm.role, sm.content, sm.ts_raw, sm.ts_epoch,
                           sf.session_id, sf.title, sf.source, sf.last_active_at, sf.last_active_epoch,
                           0.0 AS bm25_score
                    FROM session_messages sm
                    JOIN session_files sf ON sf.session_dir = sm.session_dir
                    WHERE ({like_conds}) AND {extra_sql}
                    LIMIT ?
                """
                for r in conn.execute(sql_like, [*like_params, *base_params, candidate_limit]):
                    if r["session_dir"] in allowed_keys and r["id"] not in hits_by_id:
                        hits_by_id[r["id"]] = dict(r)

            return list(hits_by_id.values())

    @staticmethod
    def _delete_session_rows(conn: sqlite3.Connection, session_dir_key: str) -> None:
        conn.execute(
            """
            DELETE FROM session_messages_fts
            WHERE rowid IN (SELECT id FROM session_messages WHERE session_dir = ?)
            """,
            (session_dir_key,),
        )
        conn.execute("DELETE FROM session_messages WHERE session_dir = ?", (session_dir_key,))
        conn.execute("DELETE FROM session_files WHERE session_dir = ?", (session_dir_key,))

    # ── KV Memory 索引与查询 ──────────────────────────────────────────────

    def _replace_memory_bucket_rows(
        self,
        conn: sqlite3.Connection,
        key: str,
        fp_mtime: int,
        fp_size: int,
        records: List[Dict[str, Any]],
    ) -> None:
        with conn:
            conn.execute(
                """
                DELETE FROM memory_records_fts
                WHERE rowid IN (SELECT id FROM memory_records WHERE file_path = ?)
                """,
                (key,),
            )
            conn.execute("DELETE FROM memory_records WHERE file_path = ?", (key,))
            conn.execute(
                "INSERT OR REPLACE INTO memory_files(file_path, mtime_ns, size) VALUES (?, ?, ?)",
                (key, fp_mtime, fp_size),
            )
            for rec in records:
                mem_id = str(rec.get("id") or "")
                rec_json = json.dumps(rec, ensure_ascii=False)
                cur = conn.execute(
                    "INSERT INTO memory_records(file_path, mem_id, record_json) VALUES (?, ?, ?)",
                    (key, mem_id, rec_json),
                )
                rowid = cur.lastrowid
                searchable = " ".join(
                    filter(
                        None,
                        [
                            str(rec.get("title") or ""),
                            str(rec.get("content") or ""),
                            " ".join(str(t) for t in (rec.get("tags") or [])),
                        ],
                    )
                )
                tokens = to_fts_tokens(searchable)
                if tokens:
                    conn.execute(
                        "INSERT INTO memory_records_fts(rowid, tokens) VALUES (?, ?)",
                        (rowid, tokens),
                    )

    def _query_memory_bucket(
        self,
        conn: sqlite3.Connection,
        key: str,
        query_tokens: Sequence[str],
        candidate_limit: int,
    ) -> Optional[List[Dict[str, Any]]]:
        fts_clauses: List[str] = []
        like_kws: List[str] = []
        for tok in query_tokens:
            clause, like_kw = _keyword_to_fts_clause(tok)
            if clause:
                fts_clauses.append(clause)
            if like_kw:
                like_kws.append(like_kw)

        hits_by_id: Dict[int, Dict[str, Any]] = {}
        if fts_clauses:
            match_expr = " OR ".join(fts_clauses)
            try:
                rows = conn.execute(
                    """
                    SELECT mr.id, mr.record_json, -bm25(memory_records_fts) AS bm25_score
                    FROM memory_records_fts f
                    JOIN memory_records mr ON mr.id = f.rowid
                    WHERE memory_records_fts MATCH ? AND mr.file_path = ?
                    ORDER BY bm25(memory_records_fts)
                    LIMIT ?
                    """,
                    (match_expr, key, candidate_limit),
                ).fetchall()
                for r in rows:
                    rec = json.loads(r["record_json"])
                    rec["_bm25_score"] = max(0.0, float(r["bm25_score"] or 0.0))
                    hits_by_id[r["id"]] = rec
            except sqlite3.OperationalError as exc:
                logger.warning("FTS5 memory query fallback: %s", exc)
                return None

        if like_kws and len(hits_by_id) < 20:
            like_conds = " OR ".join("lower(mr.record_json) LIKE ?" for _ in like_kws)
            like_params = [f"%{kw}%" for kw in like_kws]
            for r in conn.execute(
                f"""
                SELECT mr.id, mr.record_json
                FROM memory_records mr
                WHERE mr.file_path = ? AND ({like_conds})
                LIMIT ?
                """,
                [key, *like_params, candidate_limit],
            ):
                if r["id"] not in hits_by_id:
                    rec = json.loads(r["record_json"])
                    rec["_bm25_score"] = 0.0
                    hits_by_id[r["id"]] = rec

        return list(hits_by_id.values())

    def sync_and_search_memory_file(
        self,
        file_path: Path,
        query_tokens: Sequence[str],
        *,
        load_records_fn: Callable[[Path], List[Dict[str, Any]]],
        candidate_limit: int = 300,
    ) -> Optional[List[Dict[str, Any]]]:
        """增量同步单个 kv_memories.jsonl 并用 FTS5 真 BM25 召回候选记录。

        返回 None 表示无需/无法使用 FTS5（由调用方平滑回退全量列表）。
        """
        if not query_tokens or not file_path.exists():
            return None
        try:
            st = file_path.stat()
        except OSError:
            return None

        key = os.path.normcase(os.path.abspath(str(file_path)))

        with self._lock:
            conn = self._ensure_conn()
            row = conn.execute(
                "SELECT mtime_ns, size FROM memory_files WHERE file_path = ?",
                (key,),
            ).fetchone()
            if row is None or row["mtime_ns"] != st.st_mtime_ns or row["size"] != st.st_size:
                records = load_records_fn(file_path)
                self._replace_memory_bucket_rows(conn, key, st.st_mtime_ns, st.st_size, records)
            return self._query_memory_bucket(conn, key, query_tokens, candidate_limit)

    # ── KV 记忆召回统计（SQLite WAL 侧表：O(K) 更新，彻底消除读触发全量 JSONL 重写与 FTS5 重建）──

    @staticmethod
    def _norm_memory_key(file_path: Path) -> str:
        return os.path.normcase(os.path.abspath(str(file_path)))

    def record_memory_recall_hits(
        self,
        file_path: Path,
        hit_seed_counts: Dict[str, int],
        ts: float,
    ) -> None:
        """在 SQLite WAL 中以 O(K) 增量累加命中记忆的 recall_count 与 last_recalled_at。"""
        if not hit_seed_counts:
            return
        key = self._norm_memory_key(file_path)
        rows = [
            (key, str(mid), max(0, int(seed or 0)) + 1, float(ts))
            for mid, seed in hit_seed_counts.items()
            if mid
        ]
        if not rows:
            return
        with self._lock:
            conn = self._ensure_conn()
            conn.executemany(
                """
                INSERT INTO memory_recall_stats (file_path, mem_id, recall_count, last_recalled_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(file_path, mem_id) DO UPDATE SET
                    recall_count = MAX(memory_recall_stats.recall_count, excluded.recall_count - 1) + 1,
                    last_recalled_at = excluded.last_recalled_at
                """,
                rows,
            )
            conn.commit()

    def get_memory_recall_stats(
        self,
        file_path: Path,
    ) -> Dict[str, Tuple[int, Optional[float]]]:
        """批量读取单个 kv_memories.jsonl 对应的全部召回统计 {mem_id: (recall_count, last_recalled_at)}。"""
        key = self._norm_memory_key(file_path)
        with self._lock:
            conn = self._ensure_conn()
            cur = conn.execute(
                "SELECT mem_id, recall_count, last_recalled_at FROM memory_recall_stats WHERE file_path = ?",
                (key,),
            )
            return {
                str(r["mem_id"]): (int(r["recall_count"] or 0), r["last_recalled_at"])
                for r in cur.fetchall()
            }

    def delete_memory_recall_stat(self, file_path: Path, mem_id: str) -> None:
        """记忆删除时同步清理 WAL 侧表统计行。"""
        if not mem_id:
            return
        key = self._norm_memory_key(file_path)
        with self._lock:
            conn = self._ensure_conn()
            conn.execute(
                "DELETE FROM memory_recall_stats WHERE file_path = ? AND mem_id = ?",
                (key, str(mem_id)),
            )
            conn.commit()

    @staticmethod
    def _fingerprint_namespace_dir(ns_dir: Path) -> Tuple[int, int]:
        """计算 v5 namespaces 目录的轻量 stat 指纹（不读正文）。"""
        entries: List[str] = []
        total_size = 0

        def _add_file(p: Path, rel: str) -> None:
            nonlocal total_size
            try:
                st = p.stat()
                entries.append(f"{rel}:{st.st_mtime_ns}:{st.st_size}")
                total_size += st.st_size
            except OSError:
                pass

        _add_file(ns_dir / "REGISTRY.json", "REGISTRY.json")
        _add_file(ns_dir / "GLOBAL.md", "GLOBAL.md")
        try:
            with os.scandir(ns_dir) as it:
                for de in sorted(it, key=lambda e: e.name):
                    if not de.is_dir() or de.name.startswith("_"):
                        continue
                    sub = Path(de.path)
                    _add_file(sub / "FACTS.md", f"{de.name}/FACTS.md")
                    _add_file(sub / "timeline.jsonl", f"{de.name}/timeline.jsonl")
                    topics_dir = sub / "topics"
                    if topics_dir.is_dir():
                        try:
                            with os.scandir(topics_dir) as tit:
                                for te in sorted(tit, key=lambda e: e.name):
                                    if te.is_file() and te.name.endswith(".md"):
                                        _add_file(Path(te.path), f"{de.name}/topics/{te.name}")
                        except OSError:
                            pass
        except OSError:
            pass

        digest = hashlib.blake2b("|".join(entries).encode("utf-8"), digest_size=8).digest()
        fp_int = int.from_bytes(digest, "big") & ((1 << 63) - 1)
        return fp_int, total_size

    def sync_and_search_namespaces(
        self,
        ns_dir: Path,
        query_tokens: Sequence[str],
        *,
        load_records_fn: Callable[[], List[Dict[str, Any]]],
        candidate_limit: int = 300,
    ) -> Optional[List[Dict[str, Any]]]:
        """增量同步 v5 namespaces 目录（GLOBAL + FACTS + topics + timeline）并执行 FTS5 真 BM25 检索。"""
        if not query_tokens or not ns_dir.exists():
            return None

        fp_hash, total_size = self._fingerprint_namespace_dir(ns_dir)
        key = "ns::" + os.path.normcase(os.path.abspath(str(ns_dir)))

        with self._lock:
            conn = self._ensure_conn()
            row = conn.execute(
                "SELECT mtime_ns, size FROM memory_files WHERE file_path = ?",
                (key,),
            ).fetchone()
            if row is None or row["mtime_ns"] != fp_hash or row["size"] != total_size:
                records = load_records_fn()
                self._replace_memory_bucket_rows(conn, key, fp_hash, total_size, records)
            return self._query_memory_bucket(conn, key, query_tokens, candidate_limit)


_ENGINES_LOCK = threading.Lock()
_ENGINES: "OrderedDict[str, SQLiteSearchIndex]" = OrderedDict()


def resolve_search_db_path(hint_dir: Optional[Path] = None) -> Path:
    """解析 SQLite 索引库路径。

    正常运行时返回 `paths.data_dir() / "search_index.db"`；
    若单测 monkeypatch 了 `paths.agents_dir()` 到 tmp 目录（不在 data_dir 下），
    自动将索引库落在 `agents_dir().parent / "search_index.db"`，防止单测污染生产库。
    """
    from backend import paths

    data_root = paths.data_dir().resolve()
    if hint_dir is not None:
        try:
            resolved_hint = hint_dir.resolve()
            resolved_hint.relative_to(data_root)
            return data_root / "search_index.db"
        except ValueError:
            return hint_dir.resolve().parent / "search_index.db"

    try:
        agents_root = paths.agents_dir().resolve()
        agents_root.relative_to(data_root)
        return data_root / "search_index.db"
    except ValueError:
        return agents_root.parent / "search_index.db"


def get_search_index(db_path: Optional[Path] = None, *, hint_dir: Optional[Path] = None) -> SQLiteSearchIndex:
    target = (db_path or resolve_search_db_path(hint_dir=hint_dir)).resolve()
    key = os.path.normcase(str(target))
    with _ENGINES_LOCK:
        eng = _ENGINES.get(key)
        if eng is not None:
            _ENGINES.move_to_end(key)
            return eng
        eng = SQLiteSearchIndex(target)
        _ENGINES[key] = eng
        while len(_ENGINES) > _MAX_CACHED_ENGINES:
            _, evicted = _ENGINES.popitem(last=False)
            evicted.close()
        return eng
