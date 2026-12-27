"""Prompt cache 命中统计：每次 LLM 调用的 token 增量追加到 jsonl。

设计目的：
    `提示词缓存调度规范` § 五监控指标需要能算出
    `cache_hit_ratio`。session.meta 只存累加值，时间维度丢失；为了能：
    - 对比优化前后（commit e98fb91 / 1a4d2ab 落地前后）
    - 按 provider / model / agent 切片分析
    - 定位某次命中率骤降对应的改动
    需要一份**原始增量**的 append-only 日志。参考 `tool_stats.jsonl` 模式。

数据形态（每行 JSON）：
    {
        "ts": 1777700000.123,       # UNIX 秒（float）
        "session_id": "abc",
        "agent_id": "liuruyan",
        "model": "claude-sonnet-4",
        "input_tokens": 1234,       # 归一化后的 uncached input
        "output_tokens": 567,
        "cache_read": 8000,         # 命中缓存读入（Anthropic / OpenAI 兼容 cached_tokens）
        "cache_create": 0,          # 写入缓存（Anthropic only；OpenAI 协议无字段恒 0）
    }

调用方：`session.SessionManager.record_token_usage` 的副作用。失败静默。

非目标：
    - 不做实时聚合（跑的时候每次算 hit_ratio 太费）
    - 不做文件轮转（短期够用；如果 jsonl 涨到 100 MB 级别再考虑按日切片）
    - 不做并发安全强保证（append-only + 单行 JSON 足够；丢个别行不致命）
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
import json
import logging
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

logger = logging.getLogger(__name__)

_ROTATE_BYTES = 50 * 1024 * 1024  # 50 MB 自动轮转一次（保留 .1）

# 允许测试显式覆盖；None 时动态解析到 paths.data_dir()/prompt_cache_stats.jsonl
_STATS_FILE: Optional[Path] = None

# 线程级写锁（与 asyncio.to_thread 配合，既不阻塞事件循环又保护并发追加/轮转/序号递增）
_FILE_LOCK = threading.Lock()
# 按账本文件绝对路径维护单调递增记账序号（跨重启从文件尾部恢复）
_PATH_SEQ_STATE: Dict[str, int] = {}


def _default_stats_file() -> Path:
    try:
        from backend import paths
        return paths.data_dir() / "prompt_cache_stats.jsonl"
    except Exception:
        return Path(__file__).resolve().parent.parent / "prompt_cache_stats.jsonl"


def _get_stats_file() -> Path:
    """测试路径可以通过环境变量或 set_stats_file 覆盖。"""
    env_override = os.environ.get("LRY_PROMPT_CACHE_STATS_FILE")
    if env_override:
        return Path(env_override)
    return _STATS_FILE if _STATS_FILE is not None else _default_stats_file()


def set_stats_file(path: Optional[Path]) -> None:
    """测试专用：重置落盘目标。传 None 恢复默认。"""
    global _STATS_FILE
    _STATS_FILE = path
    with _FILE_LOCK:
        _PATH_SEQ_STATE.clear()


def _read_tail_max_seq_sync(path: Path) -> int:
    """扫描账本尾部获取已知最大整数 seq（用于进程重启后恢复单调序号）。"""
    max_seq = 0
    for candidate in (path, path.with_suffix(path.suffix + ".1")):
        if not candidate.exists() or not candidate.is_file():
            continue
        try:
            size = candidate.stat().st_size
            if size <= 0:
                continue
            read_len = min(size, 131072)
            with candidate.open("rb") as f:
                f.seek(size - read_len)
                chunk = f.read(read_len)
            for raw in reversed(chunk.splitlines()):
                line = raw.decode("utf-8", errors="ignore").strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(obj, dict):
                    s = obj.get("seq")
                    if isinstance(s, int) and not isinstance(s, bool) and s > max_seq:
                        max_seq = s
            if max_seq > 0:
                break
        except OSError:
            continue
    return max_seq


def _append_row_with_seq_sync(path: Path, row: Dict[str, Any]) -> Dict[str, Any]:
    """在全局文件锁保护下分配单调递增 seq + 唯一 record_id 并原子追加落盘。"""
    with _FILE_LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        key = str(path.resolve())
        prev_seq = _PATH_SEQ_STATE.get(key)
        if prev_seq is None:
            prev_seq = _read_tail_max_seq_sync(path)
        next_seq = prev_seq + 1
        persisted_row = dict(row)
        persisted_row["seq"] = next_seq
        persisted_row["record_id"] = uuid.uuid4().hex[:16]
        line = json.dumps(persisted_row, ensure_ascii=False) + "\n"
        try:
            if path.exists() and path.stat().st_size >= _ROTATE_BYTES:
                rotated = path.with_suffix(path.suffix + ".1")
                os.replace(path, rotated)
        except OSError:
            pass
        # 崩溃/强杀残行保护：若已有文件尾部未以换行结束，先补 '\n' 隔离残行，
        # 不删除原取证痕迹，同时避免新记录拼到残行末尾导致合法行被吞。
        prefix = ""
        if path.exists():
            size = path.stat().st_size
            if size > 0:
                with path.open("rb") as rf:
                    rf.seek(size - 1)
                    if rf.read(1) != b"\n":
                        prefix = "\n"
                        logger.warning(
                            "[prompt_cache_stats] isolated unterminated trailing line in %s before seq=%d",
                            path,
                            next_seq,
                        )
        with path.open("a", encoding="utf-8") as f:
            f.write(prefix + line)
            f.flush()
        _PATH_SEQ_STATE[key] = next_seq
        return persisted_row


async def record_cache_stat(
    *,
    session_id: str,
    agent_id: Optional[str],
    model: Optional[str],
    input_tokens: int,
    output_tokens: int,
    cache_read: int,
    cache_create: int,
    interrupted: bool = False,
) -> Optional[Dict[str, Any]]:
    """异步追加一行 JSON 到 prompt_cache_stats.jsonl（不阻塞事件循环）。

    Returns:
        落盘成功时返回包含 `seq` / `record_id` 的完整落盘行字典；
        全 0 输入跳过或写入失败时返回 None（写入失败记录 warning 日志，不抛到主 LLM 流程）。
    """
    d_in = max(int(input_tokens or 0), 0)
    d_out = max(int(output_tokens or 0), 0)
    d_cr = max(int(cache_read or 0), 0)
    d_cc = max(int(cache_create or 0), 0)
    if not (d_in or d_out or d_cr or d_cc):
        return None

    row: Dict[str, Any] = {
        "ts": time.time(),
        "session_id": session_id or "",
        "agent_id": agent_id or "",
        "model": model or "",
        "input_tokens": d_in,
        "output_tokens": d_out,
        "cache_read": d_cr,
        "cache_create": d_cc,
    }
    if interrupted:
        row["interrupted"] = True

    try:
        path = _get_stats_file()
        return await asyncio.to_thread(_append_row_with_seq_sync, path, row)
    except Exception as exc:
        logger.warning("[prompt_cache_stats] failed to persist token usage row: %s", exc)
        return None


def load_recent_rows(limit: int = 1000) -> List[Dict[str, Any]]:
    """从文件尾部倒序读取最近 N 行供 API / 分析，避免把数十 MB 文件全量读入 RAM。"""
    try:
        path = _get_stats_file()
        if not path.exists() or limit <= 0:
            return []
        file_size = path.stat().st_size
        if file_size == 0:
            return []
        # 典型单行 ~180B；预留足够窗口从文件尾分块回退读取
        chunk_size = min(file_size, max(65536, limit * 320))
        raw_lines: List[bytes] = []
        with path.open("rb") as f:
            pos = file_size
            buf = b""
            while pos > 0 and len(raw_lines) <= limit:
                read_len = min(chunk_size, pos)
                pos -= read_len
                f.seek(pos)
                buf = f.read(read_len) + buf
                parts = buf.splitlines()
                if pos > 0 and parts:
                    # 块首可能是半行，留给下一次拼接
                    buf = parts[0]
                    raw_lines = parts[1:] + raw_lines
                else:
                    buf = b""
                    raw_lines = parts + raw_lines
                chunk_size = min(chunk_size * 2, 4 * 1024 * 1024)
        rows: List[Dict[str, Any]] = []
        for raw in raw_lines[-limit:]:
            line = raw.decode("utf-8", errors="ignore").strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue  # 坏行跳过
        return rows
    except Exception:
        return []


def compute_summary(rows: List[Dict[str, Any]]) -> Dict[str, Any]:
    """聚合命中率 / 省下的 token / 按 agent × model 切片。

    公式：
        total_read_or_billed = cache_read + cache_create + input_tokens
        hit_ratio = cache_read / total_read_or_billed
            (cache_create 算"付费首次写入"，不计命中；input 是未缓存的原 prompt)

        estimated_savings_tokens = cache_read * 0.9
            (Anthropic cache 读 0.1x，省 0.9x；OpenAI GPT 省 0.5x——这里取
            Anthropic 口径偏乐观，前端标注清楚语义即可)

    Returns:
        {
            "call_count": int,
            "total_input": int,
            "total_output": int,
            "total_cache_read": int,
            "total_cache_create": int,
            "hit_ratio": float,             # 0..1
            "estimated_savings_tokens": int,
            "by_agent_model": {
                "<agent_id>|<model>": {...同上...},
            },
        }
    """
    total_in = total_out = total_cr = total_cc = 0
    by_key: Dict[str, Dict[str, int]] = {}
    for r in rows:
        i = int(r.get("input_tokens", 0) or 0)
        o = int(r.get("output_tokens", 0) or 0)
        cr = int(r.get("cache_read", 0) or 0)
        cc = int(r.get("cache_create", 0) or 0)
        total_in += i
        total_out += o
        total_cr += cr
        total_cc += cc
        key = f"{r.get('agent_id', '')}|{r.get('model', '')}"
        slot = by_key.setdefault(
            key,
            {"call_count": 0, "total_input": 0, "total_output": 0,
             "total_cache_read": 0, "total_cache_create": 0},
        )
        slot["call_count"] += 1
        slot["total_input"] += i
        slot["total_output"] += o
        slot["total_cache_read"] += cr
        slot["total_cache_create"] += cc

    def _ratio(cr: int, cc: int, i: int) -> float:
        denom = cr + cc + i
        return (cr / denom) if denom > 0 else 0.0

    # 给每个 slot 补命中率字段
    for slot in by_key.values():
        slot["hit_ratio"] = _ratio(
            slot["total_cache_read"], slot["total_cache_create"], slot["total_input"],
        )
        slot["estimated_savings_tokens"] = int(slot["total_cache_read"] * 0.9)

    return {
        "call_count": len(rows),
        "total_input": total_in,
        "total_output": total_out,
        "total_cache_read": total_cr,
        "total_cache_create": total_cc,
        "hit_ratio": _ratio(total_cr, total_cc, total_in),
        "estimated_savings_tokens": int(total_cr * 0.9),
        "by_agent_model": by_key,
    }


def _read_file_tail_since(
    path: Path,
    since_ts: Optional[float],
    max_rows: Optional[int],
) -> tuple[List[Dict[str, Any]], bool]:
    """从文件尾部回读满足 ts >= since_ts 的行。

    Args:
        max_rows: 最大保留条数；None 表示按 since_ts 时间窗口完整读取不截断。

    Returns:
        (rows_in_chronological_order, reached_before_since)
        reached_before_since=True 表示已经读到比 since_ts 更早的历史，无需再读 .1 轮转文件。
    """
    if not path.exists():
        return [], False
    if max_rows is not None and max_rows <= 0:
        return [], False
    file_size = path.stat().st_size
    if file_size == 0:
        return [], False

    # 为异步并发写留 5 分钟安全裕量，防止乱序行被早停截断
    stop_ts = (since_ts - 300.0) if since_ts is not None else None
    chunk_size = min(file_size, 65536)
    collected_chunks: List[List[Dict[str, Any]]] = []
    total_kept = 0
    reached_before = False

    with path.open("rb") as f:
        pos = file_size
        buf = b""
        while pos > 0 and (max_rows is None or total_kept < max_rows):
            read_len = min(chunk_size, pos)
            pos -= read_len
            f.seek(pos)
            buf = f.read(read_len) + buf
            parts = buf.splitlines()
            if pos > 0 and parts:
                buf = parts[0]
                lines = parts[1:]
            else:
                buf = b""
                lines = parts

            parsed_chunk: List[Dict[str, Any]] = []
            chunk_min_ts: Optional[float] = None
            for raw in lines:
                line = raw.decode("utf-8", errors="ignore").strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(obj, dict):
                    continue
                ts_val = obj.get("ts")
                if isinstance(ts_val, (int, float)):
                    if chunk_min_ts is None or ts_val < chunk_min_ts:
                        chunk_min_ts = float(ts_val)
                    if since_ts is not None and ts_val < since_ts:
                        continue
                elif since_ts is not None:
                    continue
                parsed_chunk.append(obj)

            if parsed_chunk:
                collected_chunks.append(parsed_chunk)
                total_kept += len(parsed_chunk)

            if stop_ts is not None and chunk_min_ts is not None and chunk_min_ts < stop_ts:
                reached_before = True
                break

            chunk_size = min(chunk_size * 2, 4 * 1024 * 1024)

    # collected_chunks 是从尾到头追加的，反转还原时间先后顺序
    rows: List[Dict[str, Any]] = []
    for chunk in reversed(collected_chunks):
        rows.extend(chunk)
    if max_rows is not None and len(rows) > max_rows:
        rows = rows[-max_rows:]
    return rows, reached_before


def load_rows_since(
    since_ts: Optional[float] = None,
    *,
    max_rows: Optional[int] = 200_000,
    raise_on_error: bool = False,
) -> List[Dict[str, Any]]:
    """按时间下限高效读取调用记录（支持跨 50MB 轮转文件 .1 拼接）。

    - since_ts=None 读取全部历史（最多保留最近 max_rows 条；max_rows=None 不截断）
    - since_ts=float 从文件尾部回扫，读到安全裕量之前立刻停止（O(近期条数)）
    - raise_on_error=True 时，文件存在但读取异常（如权限/占用 OSError）向上抛出，
      避免将读取失败误报为「今日 0 消耗」。
    """
    try:
        path = _get_stats_file()
        primary_rows, reached_before = _read_file_tail_since(path, since_ts, max_rows)
        if reached_before:
            return primary_rows
        remaining: Optional[int]
        if max_rows is not None:
            remaining = max_rows - len(primary_rows)
            if remaining <= 0:
                return primary_rows
        else:
            remaining = None
        rotated = path.with_suffix(path.suffix + ".1")
        if rotated.exists():
            older_rows, _ = _read_file_tail_since(rotated, since_ts, remaining)
            return older_rows + primary_rows
        return primary_rows
    except OSError as exc:
        logger.warning("[prompt_cache_stats] failed to read ledger: %s", exc)
        if raise_on_error:
            raise
        return []
    except Exception as exc:
        logger.warning("[prompt_cache_stats] unexpected error reading ledger: %s", exc)
        if raise_on_error:
            raise
        return []


def _empty_token_bucket() -> Dict[str, Any]:
    return {
        "call_count": 0,
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_read": 0,
        "cache_create": 0,
        "total_tokens": 0,
    }


def _add_to_token_bucket(
    bucket: Dict[str, Any],
    i: int,
    o: int,
    cr: int,
    cc: int,
) -> None:
    bucket["call_count"] += 1
    bucket["input_tokens"] += i
    bucket["output_tokens"] += o
    bucket["cache_read"] += cr
    bucket["cache_create"] += cc
    bucket["total_tokens"] += i + o + cr + cc


def _finalize_token_bucket(bucket: Dict[str, Any]) -> Dict[str, Any]:
    denom = bucket["cache_read"] + bucket["cache_create"] + bucket["input_tokens"]
    bucket["hit_ratio"] = (bucket["cache_read"] / denom) if denom > 0 else 0.0
    bucket["estimated_savings_tokens"] = int(bucket["cache_read"] * 0.9)
    return bucket


def _local_day_start(now_dt: datetime) -> datetime:
    return now_dt.replace(hour=0, minute=0, second=0, microsecond=0)


def compute_token_usage_summary(
    rows: List[Dict[str, Any]],
    *,
    days: Optional[int] = 14,
    range_key: Optional[str] = None,
    now: Optional[float] = None,
) -> Dict[str, Any]:
    """按自然日（本地时区）聚合 Token 用量，供运行观测「Token 用量」页展示。

    口径与 Session.add_token_usage 保持一致：
        total_tokens = input_tokens + output_tokens + cache_read + cache_create
    """
    now_ts = time.time() if now is None else float(now)
    now_dt = datetime.fromtimestamp(now_ts)
    today_dt = _local_day_start(now_dt)
    today_key = today_dt.strftime("%Y-%m-%d")
    yesterday_key = (today_dt - timedelta(days=1)).strftime("%Y-%m-%d")

    range_start_ts: Optional[float] = None
    if days is not None and days > 0:
        range_start_dt = today_dt - timedelta(days=days - 1)
        range_start_ts = range_start_dt.timestamp()

    today_bucket = _empty_token_bucket()
    today_sessions: Set[str] = set()
    today_max_seq: int = 0
    today_by_model: Dict[str, Dict[str, Any]] = {}
    today_by_agent: Dict[str, Dict[str, Any]] = {}

    yesterday_bucket = _empty_token_bucket()

    range_bucket = _empty_token_bucket()
    range_sessions: Set[str] = set()
    daily_map: Dict[str, Dict[str, Any]] = {}
    hourly_today: List[Dict[str, Any]] = [
        {"hour": h, "label": f"{h:02d}:00", **_empty_token_bucket()}
        for h in range(24)
    ]
    by_model: Dict[str, Dict[str, Any]] = {}
    by_agent: Dict[str, Dict[str, Any]] = {}

    for r in rows:
        ts_val = r.get("ts")
        if not isinstance(ts_val, (int, float)):
            continue
        i = max(int(r.get("input_tokens", 0) or 0), 0)
        o = max(int(r.get("output_tokens", 0) or 0), 0)
        cr = max(int(r.get("cache_read", 0) or 0), 0)
        cc = max(int(r.get("cache_create", 0) or 0), 0)
        if not (i or o or cr or cc):
            continue

        dt = datetime.fromtimestamp(float(ts_val))
        day_key = dt.strftime("%Y-%m-%d")
        agent_id = str(r.get("agent_id") or "")
        model = str(r.get("model") or "")
        session_id = str(r.get("session_id") or "")

        if day_key == today_key:
            _add_to_token_bucket(today_bucket, i, o, cr, cc)
            if session_id:
                today_sessions.add(session_id)
            row_seq = r.get("seq")
            if isinstance(row_seq, int) and not isinstance(row_seq, bool) and row_seq > today_max_seq:
                today_max_seq = row_seq
            _add_to_token_bucket(hourly_today[dt.hour], i, o, cr, cc)
            m_slot = today_by_model.setdefault(model or "(未知模型)", {"model": model or "(未知模型)", **_empty_token_bucket()})
            _add_to_token_bucket(m_slot, i, o, cr, cc)
            a_slot = today_by_agent.setdefault(agent_id or "(未知角色)", {"agent_id": agent_id or "(未知角色)", **_empty_token_bucket()})
            _add_to_token_bucket(a_slot, i, o, cr, cc)
        elif day_key == yesterday_key:
            _add_to_token_bucket(yesterday_bucket, i, o, cr, cc)

        if range_start_ts is not None and float(ts_val) < range_start_ts:
            continue

        _add_to_token_bucket(range_bucket, i, o, cr, cc)
        if session_id:
            range_sessions.add(session_id)
        d_slot = daily_map.setdefault(day_key, {"date": day_key, **_empty_token_bucket()})
        _add_to_token_bucket(d_slot, i, o, cr, cc)
        rm_slot = by_model.setdefault(model or "(未知模型)", {"model": model or "(未知模型)", **_empty_token_bucket()})
        _add_to_token_bucket(rm_slot, i, o, cr, cc)
        ra_slot = by_agent.setdefault(agent_id or "(未知角色)", {"agent_id": agent_id or "(未知角色)", **_empty_token_bucket()})
        _add_to_token_bucket(ra_slot, i, o, cr, cc)

    # 生成连续自然日序列（固定天数窗口补齐 0 天，all 模式按有数据的日期排序）
    daily_list: List[Dict[str, Any]] = []
    if days is not None and days > 0:
        for offset in range(days - 1, -1, -1):
            d_key = (today_dt - timedelta(days=offset)).strftime("%Y-%m-%d")
            slot = daily_map.get(d_key) or {"date": d_key, **_empty_token_bucket()}
            daily_list.append(_finalize_token_bucket(slot))
    else:
        for d_key in sorted(daily_map.keys()):
            daily_list.append(_finalize_token_bucket(daily_map[d_key]))

    active_days = sum(1 for d in daily_list if d["call_count"] > 0)
    _finalize_token_bucket(today_bucket)
    _finalize_token_bucket(yesterday_bucket)
    _finalize_token_bucket(range_bucket)

    today_models_sorted = sorted(
        (_finalize_token_bucket(v) for v in today_by_model.values()),
        key=lambda x: x["total_tokens"],
        reverse=True,
    )
    today_agents_sorted = sorted(
        (_finalize_token_bucket(v) for v in today_by_agent.values()),
        key=lambda x: x["total_tokens"],
        reverse=True,
    )
    models_sorted = sorted(
        (_finalize_token_bucket(v) for v in by_model.values()),
        key=lambda x: x["total_tokens"],
        reverse=True,
    )
    agents_sorted = sorted(
        (_finalize_token_bucket(v) for v in by_agent.values()),
        key=lambda x: x["total_tokens"],
        reverse=True,
    )

    return {
        "range": range_key or (f"{days}d" if days else "all"),
        "generated_at": now_ts,
        "today": {
            "date": today_key,
            **today_bucket,
            "ledger_seq": today_max_seq,
            "active_sessions": len(today_sessions),
            "active_session_ids": sorted(today_sessions),
            "by_model": today_models_sorted,
            "by_agent": today_agents_sorted,
        },
        "yesterday": {
            "date": yesterday_key,
            **yesterday_bucket,
        },
        "range_totals": {
            **range_bucket,
            "active_days": active_days,
            "active_sessions": len(range_sessions),
            "avg_daily_tokens": int(range_bucket["total_tokens"] / active_days) if active_days > 0 else 0,
        },
        "daily": daily_list,
        "hourly_today": hourly_today,
        "by_model": models_sorted,
        "by_agent": agents_sorted,
    }


def get_today_token_usage(now: Optional[float] = None) -> Dict[str, Any]:
    """轻量读取今日实时 Token 用量（从文件尾完整回扫到今日零点，不设单日 5 万行人为截断）。

    返回完整排序的 `top_models` / `top_agents`（不再在数据层截断前 5，由 UI 展示层决定显示条数），
    并附带单调记账水位 `ledger_seq`，供前端与实时增量事件精确对齐、避免刷新覆盖或重复累加。
    若账本文件存在但发生读取失败（权限/占用等 OSError），直接抛出异常而不伪装为 0。
    """
    now_ts = time.time() if now is None else float(now)
    now_dt = datetime.fromtimestamp(now_ts)
    today_start_ts = _local_day_start(now_dt).timestamp()
    rows = load_rows_since(since_ts=today_start_ts, max_rows=None, raise_on_error=True)
    summary = compute_token_usage_summary(rows, days=1, range_key="today", now=now_ts)
    today = summary["today"]
    return {
        "date": today["date"],
        "ledger_seq": today["ledger_seq"],
        "call_count": today["call_count"],
        "input_tokens": today["input_tokens"],
        "output_tokens": today["output_tokens"],
        "cache_read": today["cache_read"],
        "cache_create": today["cache_create"],
        "total_tokens": today["total_tokens"],
        "hit_ratio": today["hit_ratio"],
        "estimated_savings_tokens": today["estimated_savings_tokens"],
        "active_sessions": today["active_sessions"],
        "active_session_ids": today.get("active_session_ids", []),
        "top_models": today["by_model"],
        "top_agents": today["by_agent"],
        "updated_at": now_ts,
    }


__all__ = [
    "record_cache_stat",
    "load_recent_rows",
    "load_rows_since",
    "compute_summary",
    "compute_token_usage_summary",
    "get_today_token_usage",
    "set_stats_file",
]
