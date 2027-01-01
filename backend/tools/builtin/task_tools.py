#!/usr/bin/env python3
"""
会话待办与执行计划管理工具（`todo_write`）。

设计要点：
1. 单工具声明式整表更新：一次调用即可创建全部步骤并标好首个 `in_progress`，
   可直接与首个业务工具同轮并行发出，无需额外往返。
2. 身份与耗时保留：整表替换时按 `id` / `step_key` / 归一化 `title` 与既有条目对齐，
   复用 `id`、`created_at`、`started_at`（未变更条目亦保留 `updated_at`），
   让前端 `InlineTasksPanel` 的计时器与动画平滑不跳动，并按 `position` 严格保序。
3. 多角色协作兼容：
   - 线程安全 `RLock` + 原子落盘（临时文件 + `os.replace`），避免并发写坏 `tasks.json`；
   - 默认模式（`merge=False`）按 `(session_id, agent_id)` 隔离替换，同会话多角色互不覆盖；
   - 共享协作模式（`merge=True`）按 `id`/`step_key`/`title` 局部 upsert，可携带 `owner`；
   - 允许同时存在多个 `in_progress`（适配多角色/并行子代理同时推进）。
4. 协议兼容：`TaskManager` 对接 `/tasks/*` 路由、`tasks_changed` 事件与 `close_stale_tasks` 兜底收口。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

VALID_STATUSES = frozenset({"pending", "in_progress", "completed", "failed", "stale"})
ENDED_STATUSES = frozenset({"completed", "failed", "stale"})
VALID_PRIORITIES = frozenset({"high", "medium", "low"})

_STATUS_ALIASES: Dict[str, str] = {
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


def _snapshot_session_tasks_for_event(session_id: str) -> Optional[List[Dict[str, Any]]]:
    """构建随 `tasks_changed` 推送的会话任务快照（只读浅拷贝，避免并发写竞争）。

    仅在 `session_id` 非空且全局 `TaskManager` 已初始化时返回快照；
    不主动触发磁盘懒加载，保持纯事件单测零副作用。
    """
    if not session_id or _task_manager is None:
        return None
    try:
        tasks = _task_manager.list_tasks(session_id=session_id, limit=50)
    except Exception:
        return None
    snapshot: List[Dict[str, Any]] = []
    for idx, t in enumerate(tasks):
        item: Dict[str, Any] = {
            "id": t["id"],
            "title": t["title"],
            "description": t.get("description") or "",
            "status": t["status"],
            "position": t.get("position", idx),
            "created_at": t.get("created_at"),
            "started_at": t.get("started_at"),
            "updated_at": t.get("updated_at"),
            "session_id": t.get("session_id"),
            "agent_id": t.get("agent_id"),
        }
        if t.get("step_key"):
            item["step_key"] = t["step_key"]
        if t.get("priority"):
            item["priority"] = t["priority"]
        if t.get("owner") is not None:
            item["owner"] = t["owner"]
        snapshot.append(item)
    return snapshot


def _emit_tasks_changed(
    action: str,
    *,
    task: Optional[dict] = None,
    session_id: Optional[str] = None,
    agent_id: Optional[str] = None,
    task_id: Optional[str] = None,
) -> None:
    """前端 InlineTasksPanel 订阅这个事件做免轮询刷新。

    bus 没装配（test/CI）或不在 event loop 中（sync 单测）静默跳过；
    publish 异常 swallow 不影响主路径。

    2027-01-01：当 `session_id` 非空且 `TaskManager` 已就绪时，在 payload 中附带
    当前会话的权威任务快照 `tasks`，前端拿到事件即可直接更新 `tasksStore`，
    不再强依赖额外一次 `GET /tasks?session_id=` 短连接往返。

    范式参考：cron_scheduler._emit_changed (backend/cron_scheduler.py:128)
    """
    try:
        from liuruyan.buses import AgentEvent, get_event_bus
        bus = get_event_bus()
        if bus is None:
            return
        sid = (task and task.get("session_id")) or session_id or ""
        aid = (task and task.get("agent_id")) or agent_id or ""
        tid = (task and task.get("id")) or task_id
        payload: Dict[str, Any] = {
            "action": action,
            "task_id": tid,
            "session_id": sid,
            "agent_id": aid,
        }
        tasks_snapshot = _snapshot_session_tasks_for_event(sid)
        if tasks_snapshot is not None:
            payload["tasks"] = tasks_snapshot
        event = AgentEvent(
            type="tasks_changed",
            trace_id=f"task-{action}-{uuid.uuid4().hex[:6]}",
            session_id=sid,
            agent_id=aid,
            user_id="local",
            payload=payload,
        )
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        loop.create_task(bus.publish(event))
    except Exception as e:
        logger.warning("[task_tools] tasks_changed publish failed: %s", e)


def _normalize_title_key(title: str) -> str:
    return " ".join(title.strip().split()).casefold()


def _normalize_todo_item(
    raw: Any,
    index: int,
) -> Dict[str, Any]:
    """校验并归一化单条 todo 输入（兼容主流模型字段习惯）。"""
    if not isinstance(raw, dict):
        raise ValueError(f"todos[{index}] must be an object")

    raw_title = None
    for key in ("title", "content", "step", "subject", "name"):
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            raw_title = val.strip()
            break
    if not raw_title:
        raise ValueError(
            f"todos[{index}] is missing a non-empty 'title' (or 'content')"
        )

    raw_status = raw.get("status")
    if raw_status is None or (isinstance(raw_status, str) and not raw_status.strip()):
        status = "pending"
    elif isinstance(raw_status, str):
        mapped = _STATUS_ALIASES.get(raw_status.strip().lower())
        if not mapped:
            raise ValueError(
                f"todos[{index}].status={raw_status!r} is invalid; "
                "expected one of: pending, in_progress, completed, failed"
            )
        status = mapped
    else:
        raise ValueError(f"todos[{index}].status must be a string")

    has_description = "description" in raw and raw.get("description") is not None
    raw_desc = raw.get("description")
    description = raw_desc.strip() if isinstance(raw_desc, str) else ""

    has_priority = "priority" in raw and raw.get("priority") is not None
    raw_priority = raw.get("priority")
    if raw_priority is None or (isinstance(raw_priority, str) and not raw_priority.strip()):
        priority = "medium"
        has_priority = False
    elif isinstance(raw_priority, str) and raw_priority.strip().lower() in VALID_PRIORITIES:
        priority = raw_priority.strip().lower()
    else:
        raise ValueError(
            f"todos[{index}].priority={raw_priority!r} is invalid; "
            "expected one of: high, medium, low"
        )

    raw_id = raw.get("id")
    if raw_id is None:
        raw_id = raw.get("task_id")
    step_key: Optional[str] = None
    if raw_id is not None:
        cleaned_id = str(raw_id).lstrip("#").strip()
        if cleaned_id:
            step_key = cleaned_id

    raw_owner = raw.get("owner")
    owner: Optional[str] = None
    if isinstance(raw_owner, str) and raw_owner.strip():
        owner = raw_owner.strip()

    raw_meta = raw.get("metadata")
    metadata = dict(raw_meta) if isinstance(raw_meta, dict) else {}

    return {
        "step_key": step_key,
        "title": raw_title,
        "description": description,
        "has_description": has_description,
        "status": status,
        "priority": priority,
        "has_priority": has_priority,
        "owner": owner,
        "metadata": metadata,
    }


def summarize_tasks(tasks: Sequence[Dict[str, Any]]) -> Dict[str, int]:
    """统计任务列表各状态数量。"""
    summary = {
        "total": len(tasks),
        "pending": 0,
        "in_progress": 0,
        "completed": 0,
        "failed": 0,
    }
    stale = 0
    for task in tasks:
        st = task.get("status")
        if st in summary:
            summary[st] += 1
        elif st == "stale":
            stale += 1
    if stale:
        summary["stale"] = stale
    return summary


def sort_tasks_deterministically(tasks: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """确定性排序：
    - 多角色共存同一会话时，按各角色最早任务时间分组，避免不同角色的 position 交错；
    - 角色内优先按 `position` 升序，历史旧数据兜底 `created_at` + 数字 `id`。
    """
    items = list(tasks)
    if len(items) <= 1:
        return items

    group_earliest: Dict[str, float] = {}
    for task in items:
        group_key = str(task.get("agent_id") or "")
        ts = float(task.get("created_at") or 0.0)
        prev = group_earliest.get(group_key)
        if prev is None or ts < prev:
            group_earliest[group_key] = ts

    multi_group = len(group_earliest) > 1

    def _sort_key(task: Dict[str, Any]):
        group_key = str(task.get("agent_id") or "")
        pos = task.get("position")
        has_pos = isinstance(pos, (int, float)) and not isinstance(pos, bool)
        ts = float(task.get("created_at") or 0.0)
        raw_id = str(task.get("id") or "")
        try:
            num_id = (0, int(raw_id))
        except ValueError:
            num_id = (1, raw_id)
        return (
            group_earliest[group_key] if multi_group else 0.0,
            group_key if multi_group else "",
            0 if has_pos else 1,
            int(pos) if has_pos else 0,
            ts,
            num_id,
        )

    items.sort(key=_sort_key)
    return items


def format_todos_for_context(
    tasks: Sequence[Dict[str, Any]],
    *,
    current_agent_id: Optional[str] = None,
    heading: Optional[str] = None,
) -> str:
    """将活跃执行计划格式化为紧凑文本，供续轮尾部挂载或压缩摘要保活。

    全部任务已处于终态（或列表为空）时返回空串，避免把过期计划带进新对话。
    """
    if not tasks:
        return ""
    has_active = any(t.get("status") in ("pending", "in_progress") for t in tasks)
    if not has_active:
        return ""

    ordered = sort_tasks_deterministically(tasks)
    owners = {str(t.get("owner") or "") for t in ordered if t.get("owner")}
    show_owner = len(owners) > 1 or (
        bool(current_agent_id) and any(o != current_agent_id for o in owners)
    )

    lines = [heading or "## 当前执行计划（系统权威状态，推进时请用 `todo_write` 同步）"]
    for idx, task in enumerate(ordered, 1):
        status = task.get("status") or "pending"
        title = str(task.get("title") or "").strip()
        tags = [status]
        prio = task.get("priority")
        if prio in ("high", "low"):
            tags.append(prio)
        owner = task.get("owner")
        if show_owner and owner:
            tags.append(f"owner={owner}")
        tag_str = "][".join(tags)
        desc = str(task.get("description") or "").strip()
        line = f"{idx}. [{tag_str}] {title}"
        if desc and status in ("in_progress", "failed"):
            line += f" — {desc}"
        lines.append(line)
    return "\n".join(lines)


class TaskManager:
    """线程安全、支持原子整表替换与多角色隔离/共享合并的任务管理器。"""

    def __init__(self, storage_path: str = None):
        if storage_path is None:
            from backend import paths
            storage_path = paths.tasks_json_path()

        self.storage_path = Path(storage_path)
        self._lock = threading.RLock()
        self.tasks: Dict[str, Dict[str, Any]] = {}
        self.next_id = 1

        self._load_tasks()

    def _load_tasks(self) -> None:
        with self._lock:
            if self.storage_path.exists():
                try:
                    with open(self.storage_path, "r", encoding="utf-8") as f:
                        data = json.load(f)
                        self.tasks = data.get("tasks", {})
                        self.next_id = data.get("next_id", 1)
                    logger.info(
                        "Loaded %d tasks from %s", len(self.tasks), self.storage_path
                    )
                except Exception as e:
                    logger.warning("Failed to load tasks: %s", e)

    def _save_tasks(self) -> None:
        """原子写盘：先写同目录临时文件再 os.replace，防止并发写或崩溃损坏 JSON。"""
        with self._lock:
            payload = json.dumps(
                {"tasks": self.tasks, "next_id": self.next_id},
                indent=2,
                ensure_ascii=False,
            )
            tmp_path: Optional[str] = None
            try:
                self.storage_path.parent.mkdir(parents=True, exist_ok=True)
                fd, tmp_path = tempfile.mkstemp(
                    prefix=".tasks-",
                    suffix=".tmp",
                    dir=str(self.storage_path.parent),
                )
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    f.write(payload)
                    f.flush()

                replaced = False
                for attempt in range(3):
                    try:
                        os.replace(tmp_path, self.storage_path)
                        replaced = True
                        break
                    except PermissionError:
                        # Windows 杀软短时占锁兜底
                        if attempt < 2:
                            time.sleep(0.015 * (attempt + 1))
                if not replaced:
                    with open(self.storage_path, "w", encoding="utf-8") as f:
                        f.write(payload)
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass
                tmp_path = None
            except Exception as e:
                logger.error("Failed to save tasks: %s", e)
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass

    def replace_todos(
        self,
        todos: Sequence[Any],
        *,
        session_id: Optional[str] = None,
        agent_id: Optional[str] = None,
        merge: bool = False,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
        """原子更新任务列表。

        Args:
            todos: 新任务条目数组（空列表在 merge=False 时清空当前作用域）。
            session_id: 归属会话 ID。
            agent_id: 归属角色 ID。
            merge:
                - False（默认）：整表替换 `(session_id, agent_id)` 作用域，
                  同会话其他角色的任务不受影响。
                - True（多角色共享模式）：在 `session_id` 范围内按 `id`/`step_key`/`title`
                  局部 upsert，保留其他未被提及的任务不动。

        Returns:
            `(result_tasks, summary)` —— 已确定性排序的当前列表及状态统计。
        """
        if not isinstance(todos, list):
            raise ValueError("'todos' must be an array of todo objects")

        normalized_items = [
            _normalize_todo_item(item, idx)
            for idx, item in enumerate(todos)
        ]

        now = time.time()
        with self._lock:
            def _in_replace_scope(task: Dict[str, Any]) -> bool:
                if session_id is not None and task.get("session_id") != session_id:
                    return False
                if agent_id is not None and task.get("agent_id") != agent_id:
                    return False
                return True

            def _in_merge_scope(task: Dict[str, Any]) -> bool:
                if session_id is not None:
                    return task.get("session_id") == session_id
                if agent_id is not None:
                    return task.get("agent_id") == agent_id
                return True

            scope_predicate = _in_merge_scope if merge else _in_replace_scope
            existing_scoped = sort_tasks_deterministically(
                [t for t in self.tasks.values() if scope_predicate(t)]
            )

            by_id: Dict[str, Dict[str, Any]] = {}
            by_step_key: Dict[str, Dict[str, Any]] = {}
            by_title: Dict[str, List[Dict[str, Any]]] = {}
            for existing in existing_scoped:
                by_id[str(existing["id"])] = existing
                sk = existing.get("step_key")
                if sk:
                    by_step_key[str(sk)] = existing
                tkey = _normalize_title_key(str(existing.get("title") or ""))
                if tkey:
                    by_title.setdefault(tkey, []).append(existing)

            matched_ids: set[str] = set()
            next_merge_pos = (
                max(
                    (
                        int(t["position"])
                        for t in existing_scoped
                        if isinstance(t.get("position"), (int, float))
                        and not isinstance(t.get("position"), bool)
                    ),
                    default=len(existing_scoped) - 1,
                )
                + 1
            )

            def _find_prev(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
                sk = item.get("step_key")
                if sk:
                    cand = by_id.get(sk) or by_step_key.get(sk)
                    if cand is not None and str(cand["id"]) not in matched_ids:
                        return cand
                tkey = _normalize_title_key(item["title"])
                for cand in by_title.get(tkey, ()):
                    if str(cand["id"]) not in matched_ids:
                        return cand
                return None

            upserted: List[Dict[str, Any]] = []
            for pos, item in enumerate(normalized_items):
                prev = _find_prev(item)
                if prev is not None:
                    task_id = str(prev["id"])
                    matched_ids.add(task_id)
                    prev_status = prev.get("status")
                    new_status = item["status"]

                    started_at = prev.get("started_at")
                    if not started_at:
                        if prev_status == "in_progress":
                            started_at = prev.get("updated_at") or now
                        elif new_status == "in_progress":
                            started_at = now

                    owner = item["owner"] or prev.get("owner") or agent_id
                    description = (
                        item["description"]
                        if (not merge or item["has_description"])
                        else (prev.get("description") or "")
                    )
                    priority = (
                        item["priority"]
                        if (not merge or item["has_priority"])
                        else (prev.get("priority") or "medium")
                    )
                    merged_meta = dict(prev.get("metadata") or {})
                    if item["metadata"]:
                        merged_meta.update(item["metadata"])

                    step_key = item["step_key"] or prev.get("step_key")
                    if step_key == task_id:
                        step_key = None

                    position = (
                        prev.get("position")
                        if merge
                        and isinstance(prev.get("position"), (int, float))
                        and not isinstance(prev.get("position"), bool)
                        else (next_merge_pos if merge else pos)
                    )
                    if merge and position == next_merge_pos:
                        next_merge_pos += 1

                    changed = (
                        prev.get("title") != item["title"]
                        or (prev.get("description") or "") != description
                        or prev_status != new_status
                        or (prev.get("priority") or "medium") != priority
                        or prev.get("owner") != owner
                        or (prev.get("metadata") or {}) != merged_meta
                    )
                    updated_at = now if changed else (prev.get("updated_at") or now)

                    task_record: Dict[str, Any] = {
                        "id": task_id,
                        "title": item["title"],
                        "description": description,
                        "status": new_status,
                        "priority": priority,
                        "owner": owner,
                        "position": int(position),
                        "created_at": prev.get("created_at") or now,
                        "started_at": started_at,
                        "updated_at": updated_at,
                        "metadata": merged_meta,
                        "session_id": prev.get("session_id") if merge else session_id,
                        "agent_id": (
                            prev.get("agent_id") or agent_id if merge else agent_id
                        ),
                    }
                    if step_key:
                        task_record["step_key"] = step_key
                else:
                    task_id = str(self.next_id)
                    self.next_id += 1
                    position = next_merge_pos if merge else pos
                    if merge:
                        next_merge_pos += 1
                    task_record = {
                        "id": task_id,
                        "title": item["title"],
                        "description": item["description"],
                        "status": item["status"],
                        "priority": item["priority"],
                        "owner": item["owner"] or agent_id,
                        "position": int(position),
                        "created_at": now,
                        "started_at": now if item["status"] == "in_progress" else None,
                        "updated_at": now,
                        "metadata": item["metadata"],
                        "session_id": session_id,
                        "agent_id": agent_id,
                    }
                    if item["step_key"] and item["step_key"] != task_id:
                        task_record["step_key"] = item["step_key"]

                upserted.append(task_record)

            if not merge:
                for old in existing_scoped:
                    old_id = str(old["id"])
                    if old_id not in matched_ids:
                        self.tasks.pop(old_id, None)

            for rec in upserted:
                self.tasks[str(rec["id"])] = rec

            self._save_tasks()

            if merge:
                result_tasks = sort_tasks_deterministically(
                    [t for t in self.tasks.values() if scope_predicate(t)]
                )
            else:
                result_tasks = upserted

            summary = summarize_tasks(result_tasks)
            logger.info(
                "Synced %d todos (merge=%s, session=%s, agent=%s): %s",
                len(result_tasks),
                merge,
                session_id,
                agent_id,
                summary,
            )
            return result_tasks, summary

    def get_task(self, task_id: str) -> Dict[str, Any]:
        """获取任务详情。"""
        with self._lock:
            task_id = str(task_id).lstrip("#").strip() if task_id is not None else ""
            if task_id not in self.tasks:
                raise ValueError(f"Task #{task_id} not found")
            return self.tasks[task_id]

    def list_tasks(
        self,
        status: str = None,
        limit: int = None,
        session_id: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """列出任务。"""
        with self._lock:
            tasks = list(self.tasks.values())

            if status:
                tasks = [t for t in tasks if t.get("status") == status]
            if session_id is not None:
                tasks = [t for t in tasks if t.get("session_id") == session_id]
            if agent_id is not None:
                tasks = [t for t in tasks if t.get("agent_id") == agent_id]

            if session_id is not None:
                tasks = sort_tasks_deterministically(tasks)
            else:
                tasks.sort(key=lambda t: t.get("created_at", 0), reverse=True)

            if limit:
                tasks = tasks[:limit]

            return tasks

    def clear_all(
        self,
        session_id: Optional[str] = None,
        agent_id: Optional[str] = None,
    ) -> int:
        """批量删除匹配的任务。"""
        with self._lock:
            to_delete = []
            for task_id, task in self.tasks.items():
                if session_id is not None and task.get("session_id") != session_id:
                    continue
                if agent_id is not None and task.get("agent_id") != agent_id:
                    continue
                to_delete.append(task_id)

            for task_id in to_delete:
                del self.tasks[task_id]

            if to_delete:
                self._save_tasks()
            logger.info(
                "clear_all removed %d tasks (session=%s, agent=%s)",
                len(to_delete),
                session_id,
                agent_id,
            )
            return len(to_delete)

    def close_stale_tasks(
        self,
        session_id: Optional[str] = None,
        agent_id: Optional[str] = None,
        cutoff_ts: float = 0.0,
    ) -> int:
        """把匹配范围内仍处于 pending/in_progress 的任务归档为 stale。"""
        with self._lock:
            closed = 0
            now = time.time()
            for task in self.tasks.values():
                if task.get("status") not in ("pending", "in_progress"):
                    continue
                if session_id is not None and task.get("session_id") != session_id:
                    continue
                if agent_id is not None and task.get("agent_id") != agent_id:
                    continue
                if task.get("created_at", 0) < cutoff_ts:
                    continue
                task["status"] = "stale"
                task["updated_at"] = now
                closed += 1

            if closed:
                self._save_tasks()
                logger.info(
                    "close_stale_tasks archived %d tasks (session=%s, agent=%s, cutoff=%s)",
                    closed,
                    session_id,
                    agent_id,
                    cutoff_ts,
                )
            return closed

    def delete_task(self, task_id: str) -> None:
        """删除单条任务。"""
        with self._lock:
            task_id = str(task_id).lstrip("#").strip() if task_id is not None else ""
            if task_id not in self.tasks:
                raise ValueError(f"Task #{task_id} not found")

            del self.tasks[task_id]
            self._save_tasks()
            logger.info("Deleted task #%s", task_id)

    def clear_ended(self, session_id: Optional[str] = None) -> int:
        """清除所有处于终态的任务（completed / failed / stale）。"""
        with self._lock:
            ended_ids = [
                task_id
                for task_id, task in self.tasks.items()
                if task.get("status") in ENDED_STATUSES
                and (session_id is None or task.get("session_id") == session_id)
            ]

            for task_id in ended_ids:
                del self.tasks[task_id]

            if ended_ids:
                self._save_tasks()
            logger.info(
                "Cleared %d ended tasks (session_id=%s)",
                len(ended_ids),
                session_id,
            )
            return len(ended_ids)


# 全局任务管理器实例
_task_manager: Optional[TaskManager] = None
_manager_lock = threading.Lock()


def get_task_manager() -> TaskManager:
    """获取全局任务管理器实例（线程安全懒初始化）。"""
    global _task_manager
    if _task_manager is None:
        with _manager_lock:
            if _task_manager is None:
                _task_manager = TaskManager()
    return _task_manager


# ============================================================================
# 工具处理函数
# ============================================================================

def _compact_todo_view(task: Dict[str, Any], index: int) -> Dict[str, Any]:
    """裁剪返回给 LLM 与前端归档回放的紧凑任务视图，减少上下文 token 噪音。"""
    view: Dict[str, Any] = {
        "id": task["id"],
        "title": task["title"],
        "status": task["status"],
        "position": task.get("position", index),
        "created_at": task.get("created_at"),
        "started_at": task.get("started_at"),
        "updated_at": task.get("updated_at"),
    }
    if task.get("step_key"):
        view["step_key"] = task["step_key"]
    if task.get("description"):
        view["description"] = task["description"]
    if task.get("priority") and task["priority"] != "medium":
        view["priority"] = task["priority"]
    if task.get("owner"):
        view["owner"] = task["owner"]
    return view


def _handle_todo_write(
    todos: Any,
    merge: bool = False,
    *,
    session_id: Optional[str] = None,
    agent_id: Optional[str] = None,
    **_,
) -> str:
    """声明式写入当前会话执行计划（单次调用即可建表、更新状态或清空）。"""
    try:
        manager = get_task_manager()
        result_tasks, summary = manager.replace_todos(
            todos,
            session_id=session_id,
            agent_id=agent_id,
            merge=bool(merge),
        )
        _emit_tasks_changed(
            "sync",
            session_id=session_id,
            agent_id=agent_id,
        )

        return json.dumps(
            {
                "success": True,
                "summary": summary,
                "todos": [
                    _compact_todo_view(t, idx)
                    for idx, t in enumerate(result_tasks)
                ],
            },
            ensure_ascii=False,
        )
    except Exception as e:
        logger.warning("[todo_write] failed: %s", e)
        return json.dumps(
            {
                "success": False,
                "error": str(e),
            },
            ensure_ascii=False,
        )
