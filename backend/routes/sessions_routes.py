"""多会话管理、消息编辑/截断、工作区/项目/Goal、@ 上下文检索与清空历史路由。

从 ``backend/main.py`` 拆出（Stage 2 路由瘦身），路径、状态码与行为 100% 保持一致。
"""
from __future__ import annotations

import asyncio
import logging
import re
import subprocess
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel

from backend import paths as _paths_mod
from backend.memory_manager import get_memory_manager as _default_get_memory_manager
from backend.message_blocks import _build_session_response_payload
from backend.orchestrator import get_orchestrator as _default_get_orchestrator
from backend.session import get_session_manager as _default_get_session_manager
from backend.social_service import (
    notify_session_end_for_participants as _notify_session_end_for_participants,
)

logger = logging.getLogger(__name__)
router = APIRouter(tags=["sessions"])


def get_session_manager():
    m = sys.modules.get("backend.main")
    if m is not None and hasattr(m, "get_session_manager"):
        return m.get_session_manager()
    return _default_get_session_manager()


def get_orchestrator():
    m = sys.modules.get("backend.main")
    if m is not None and hasattr(m, "get_orchestrator"):
        return m.get_orchestrator()
    return _default_get_orchestrator()


def get_memory_manager(*args, **kwargs):
    m = sys.modules.get("backend.main")
    if m is not None and hasattr(m, "get_memory_manager"):
        return m.get_memory_manager(*args, **kwargs)
    return _default_get_memory_manager(*args, **kwargs)


class SessionCreate(BaseModel):
    title: Optional[str] = None
    agent_id: Optional[str] = None


@router.get("/sessions")
async def list_sessions(agent_id: Optional[str] = None):
    """获取所有会话列表（支持按 agent_id 过滤）"""
    session_mgr = get_session_manager()
    sessions = await session_mgr.list_sessions(agent_id=agent_id)
    return {
        "sessions": sessions,
        "session_warnings": session_mgr.get_invalid_session_summary(),
    }


@router.post("/sessions")
async def create_session(request: SessionCreate = None):
    """创建新会话"""
    session_mgr = get_session_manager()
    resolved_agent_id = request.agent_id if request else None
    title = request.title if request and request.title else "新对话"

    try:
        session = await session_mgr.create_session(
            agent_id=resolved_agent_id or "default",
            title=title,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    return {"session": {
        "id": session.id,
        "title": session.title,
        "agent_id": session.agent_id,
        "status": session.status,
        "messageCount": session.message_count,
        "historyRevision": session.history_revision,
        "nextMessageSeq": session.next_message_seq,
        "nextEventSeq": session.next_event_seq,
        "createdAt": session.created_at,
        "updatedAt": session.updated_at,
        "messages": [],
    }}


@router.get("/sessions/search")
async def search_sessions(
    q: str = Query(..., min_length=1, max_length=200),
    limit: int = Query(default=15, ge=1, le=50),
    agent_id: Optional[str] = None,
):
    """跨会话全文检索（SQLite FTS5 正文命中 + 会话标题匹配，按相关度与活跃度聚合去重）。

    注意：必须注册在 ``/sessions/{session_id}`` 之前，避免 ``search`` 被路径参数捕获。
    """
    import json as _json
    from backend.tools.builtin.session_search_tool import _bm25_only

    query_str = (q or "").strip()
    if not query_str:
        return {"query": "", "total": 0, "results": []}

    session_mgr = get_session_manager()
    all_sessions = await session_mgr.list_sessions(agent_id=agent_id)
    session_by_id = {
        str(item.get("id")): item
        for item in all_sessions
        if isinstance(item, dict) and item.get("id")
    }

    q_low = query_str.lower()
    title_hits: set[str] = set()
    for sid, meta in session_by_id.items():
        title = str(meta.get("title") or "")
        if q_low in title.lower():
            title_hits.add(sid)

    fts_results: list[dict] = []
    try:
        raw_json = await _bm25_only(
            query=query_str,
            scope="self" if agent_id else "all",
            agent_id=agent_id,
            max_results=limit,
            max_per_session=2,
        )
        parsed = _json.loads(raw_json)
        if isinstance(parsed, dict) and isinstance(parsed.get("results"), list):
            fts_results = parsed["results"]
    except Exception as exc:
        logger.warning("[SESSION-SEARCH] FTS5 query failed, falling back to title search: %s", exc)

    merged: list[dict] = []
    seen_ids: set[str] = set()

    for hit in fts_results:
        sid = str(hit.get("session_id") or "")
        if not sid or sid in seen_ids:
            continue
        meta = session_by_id.get(sid)
        if agent_id and meta is None:
            continue
        seen_ids.add(sid)
        source = str(hit.get("source") or "")
        inferred_agent = source.split(":", 1)[1] if source.startswith("agent:") else ""
        meta_dict = (meta.get("metadata") if isinstance(meta, dict) else None) or {}
        merged.append({
            "session_id": sid,
            "title": (meta.get("title") if meta else None) or hit.get("title") or "未命名会话",
            "agent_id": (meta.get("agent_id") if meta else None) or inferred_agent or "default",
            "updated_at": (meta.get("updatedAt") if meta else None) or hit.get("last_active_at") or "",
            "collab_type": meta_dict.get("collab_type"),
            "metadata": meta_dict,
            "match_type": "both" if sid in title_hits else "content",
            "snippets": hit.get("snippets") or [],
        })

    # 补充纯标题命中（含单字搜索或尚无消息正文的新会话）
    for sid in title_hits:
        if sid in seen_ids:
            continue
        meta = session_by_id[sid]
        meta_dict = meta.get("metadata") or {}
        seen_ids.add(sid)
        merged.append({
            "session_id": sid,
            "title": meta.get("title") or "未命名会话",
            "agent_id": meta.get("agent_id") or "default",
            "updated_at": meta.get("updatedAt") or "",
            "collab_type": meta_dict.get("collab_type"),
            "metadata": meta_dict,
            "match_type": "title",
            "snippets": [],
        })

    results = merged[:limit]
    return {
        "query": query_str,
        "total": len(results),
        "results": results,
    }


@router.get("/sessions/{session_id}")
async def get_session(
    session_id: str,
    limit: Optional[int] = Query(default=None, ge=1, le=500),
    before_index: Optional[int] = Query(default=None, ge=0),
):
    """获取指定会话详情（可选 limit / before_index 尾部游标分页）"""
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")

    session_meta = {
        "id": session.id,
        "title": session.title,
        "agent_id": session.agent_id,
        "status": session.status,
        "messageCount": session.message_count,
        "historyRevision": session.history_revision,
        "nextMessageSeq": session.next_message_seq,
        "nextEventSeq": session.next_event_seq,
        "createdAt": session.created_at,
        "updatedAt": session.updated_at,
        "metadata": session.metadata or {},
        "model": session.model,
        "provider": session.provider,
        "project_namespace": session.project_namespace,
    }
    payload_bytes = await asyncio.to_thread(
        _build_session_response_payload,
        list(session.conversation_history),
        session_meta,
        limit=limit,
        before_index=before_index,
    )
    return Response(content=payload_bytes, media_type="application/json")


@router.delete("/sessions/{session_id}")
async def delete_session(session_id: str):
    """删除指定会话（连带清理本会话的任务与关联协作场景）"""
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    scene_id = None
    extra_participants = None
    if session:
        meta = getattr(session, "metadata", None) or {}
        if meta.get("collab_type") == "scene" and isinstance(meta.get("scene_id"), str):
            scene_id = meta.get("scene_id")
            try:
                scene = get_orchestrator().get_scene(scene_id)
                if scene:
                    extra_participants = list(scene.participants)
            except Exception:
                pass
        _notify_session_end_for_participants(
            session,
            extra_participants=extra_participants,
            memory_manager_factory=get_memory_manager,
        )
    if await session_mgr.delete_session(session_id):
        if scene_id:
            try:
                orch = get_orchestrator()
                if orch.get_scene(scene_id):
                    orch.resolve_scene(scene_id)
            except Exception as exc:
                logger.warning(
                    "[SESSION] failed to resolve collab scene %s for %s: %s",
                    scene_id,
                    session_id,
                    exc,
                )
        try:
            from backend.tools.builtin.task_tools import get_task_manager
            removed = get_task_manager().clear_all(session_id=session_id)
            if removed:
                logger.info("[SESSION] deleted %s tasks for session %s", removed, session_id)
        except Exception as exc:
            logger.warning("[SESSION] failed to cascade-clear tasks for %s: %s", session_id, exc)
        return {"status": "success", "message": "会话已删除"}
    raise HTTPException(status_code=404, detail="会话不存在")


@router.put("/sessions/{session_id}/title")
async def update_session_title(session_id: str, body: dict):
    """更新会话标题"""
    session_mgr = get_session_manager()
    session = await session_mgr.update_title(session_id, body.get("title", ""))
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")
    return {"session": {
        "id": session.id,
        "title": session.title,
        "agent_id": session.agent_id,
        "updatedAt": session.updated_at,
    }}


@router.post("/sessions/{session_id}/truncate")
async def truncate_session(session_id: str, body: dict):
    """截断会话消息：保留前 keep 条用户视角 message，之后全部删除。"""
    session_mgr = get_session_manager()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是 JSON 对象")
    raw = body.get("keep")
    try:
        keep = int(raw) if raw is not None else 0
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="keep 必须是整数")
    if keep < 0:
        raise HTTPException(status_code=400, detail="keep 不能为负数")

    result = await session_mgr.truncate_messages(session_id, keep)
    if result is None:
        raise HTTPException(status_code=404, detail="会话不存在")
    return {
        "status": "success",
        "session_id": session_id,
        "removed_lines": result.get("removed_lines", 0),
        "kept_visible": result.get("kept_visible", 0),
        "message_count": result.get("message_count", 0),
    }


@router.patch("/sessions/{session_id}/messages/{visible_index}")
async def edit_session_message(session_id: str, visible_index: int, body: dict):
    """编辑指定用户视角消息的文本内容。"""
    session_mgr = get_session_manager()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是 JSON 对象")
    if visible_index < 0:
        raise HTTPException(status_code=400, detail="visible_index 不能为负数")

    try:
        result = await session_mgr.edit_message(session_id, visible_index, body)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    if result is None:
        raise HTTPException(status_code=404, detail="会话不存在")

    if not result.get("edited"):
        return {
            "status": "noop",
            "session_id": session_id,
            "visible_index": visible_index,
            "reason": result.get("reason", "未发生编辑"),
        }

    return {
        "status": "success",
        "session_id": session_id,
        "visible_index": visible_index,
        "edited": True,
        "role": result.get("role"),
        "fields_changed": result.get("fields_changed", 0),
    }


@router.delete("/sessions/{session_id}/messages/{visible_index}")
async def delete_session_message(session_id: str, visible_index: int):
    """删除指定用户视角消息（assistant turn 同步删除关联 tool_result/image 行）。"""
    session_mgr = get_session_manager()
    if visible_index < 0:
        raise HTTPException(status_code=400, detail="visible_index 不能为负数")

    result = await session_mgr.delete_message(session_id, visible_index)
    if result is None:
        raise HTTPException(status_code=404, detail="会话不存在")

    if not result.get("deleted"):
        return {
            "status": "noop",
            "session_id": session_id,
            "visible_index": visible_index,
            "reason": result.get("reason", "未发生删除"),
        }

    return {
        "status": "success",
        "session_id": session_id,
        "visible_index": visible_index,
        "deleted": True,
        "role": result.get("role"),
        "removed_lines": result.get("removed_lines", 0),
        "message_count": result.get("message_count"),
    }


_SESSION_ID_SAFE_RE = re.compile(r"^[\w-]+$")


def _is_path_within_roots(candidate: Path, roots: list[Path]) -> bool:
    for root in roots:
        try:
            candidate.relative_to(root)
            return True
        except ValueError:
            continue
    return False


def _collect_allowed_session_roots(session_mgr) -> list[Path]:
    roots: list[Path] = []
    for raw in (
        _paths_mod.data_dir(),
        getattr(session_mgr, "_base_dir", None),
        getattr(session_mgr, "_agents_dir", None),
    ):
        if raw is None:
            continue
        try:
            resolved = Path(raw).resolve()
            if resolved not in roots:
                roots.append(resolved)
        except OSError:
            continue
    return roots


def _inspect_session_storage_paths(session, allowed_roots: list[Path]) -> dict:
    session_dir = session.session_dir.resolve()
    if not _is_path_within_roots(session_dir, allowed_roots):
        raise PermissionError("session directory outside allowed storage roots")

    transcript_path = session.transcript_path.resolve()
    session_meta_path = session.session_meta_path.resolve()
    dir_exists = session_dir.is_dir()
    transcript_exists = transcript_path.is_file()
    meta_exists = session_meta_path.is_file()

    outputs_dir_str: Optional[str] = None
    outputs_exists = False
    agent_id = getattr(session, "agent_id", None) or getattr(session, "owner_id", None)
    if agent_id:
        try:
            from liuruyan.sandbox import from_context, from_virtual

            ctx = from_context(
                user_id="local",
                agent_id=str(agent_id),
                session_id=session.id,
                base=_paths_mod.data_dir(),
            )
            out_dir = from_virtual("/mnt/user-data/outputs", ctx).resolve()
            outputs_dir_str = str(out_dir)
            outputs_exists = out_dir.is_dir()
        except Exception:
            outputs_dir_str = None
            outputs_exists = False

    primary_path = str(transcript_path) if transcript_exists else str(session_dir)
    return {
        "session_id": session.id,
        "session_dir": str(session_dir),
        "dir_exists": dir_exists,
        "transcript_path": str(transcript_path),
        "transcript_exists": transcript_exists,
        "session_meta_path": str(session_meta_path),
        "meta_exists": meta_exists,
        "primary_path": primary_path,
        "workspace_path": getattr(session, "workspace_path", None),
        "outputs_dir": outputs_dir_str,
        "outputs_exists": outputs_exists,
    }


def _launch_folder_in_file_manager(target_dir: Path) -> None:
    if sys.platform == "win32":
        subprocess.Popen(["explorer", str(target_dir)])
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(target_dir)])
    else:
        subprocess.Popen(["xdg-open", str(target_dir)])


@router.get("/sessions/{session_id}/path")
async def get_session_storage_path(session_id: str):
    """返回指定会话在本地磁盘上的真实目录与 transcript.jsonl 路径。"""
    if not session_id or not _SESSION_ID_SAFE_RE.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="非法 session_id")
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")
    allowed_roots = _collect_allowed_session_roots(session_mgr)
    try:
        return await asyncio.to_thread(_inspect_session_storage_paths, session, allowed_roots)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc


@router.post("/sessions/{session_id}/open-folder")
async def open_session_folder(session_id: str):
    """在系统文件管理器中打开指定会话的本地存储目录。"""
    if not session_id or not _SESSION_ID_SAFE_RE.fullmatch(session_id):
        raise HTTPException(status_code=400, detail="非法 session_id")
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")
    allowed_roots = _collect_allowed_session_roots(session_mgr)
    try:
        info = await asyncio.to_thread(_inspect_session_storage_paths, session, allowed_roots)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    target_dir = Path(info["session_dir"])
    if not info["dir_exists"]:
        return {"success": False, "error": f"会话目录不存在: {target_dir}", "path": str(target_dir)}
    try:
        await asyncio.to_thread(_launch_folder_in_file_manager, target_dir)
        return {"success": True, "path": str(target_dir)}
    except Exception as exc:
        return {"success": False, "error": str(exc), "path": str(target_dir)}


@router.get("/sessions/{session_id}/workspace")
async def get_session_workspace(session_id: str):
    """读取会话绑定的工作区路径（None 表示使用默认工作区）。"""
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")
    return {
        "session_id": session.id,
        "workspace_path": session.workspace_path,
    }


@router.put("/sessions/{session_id}/workspace")
async def update_session_workspace(session_id: str, body: dict):
    """设置/重置会话绑定的工作区路径。body: {workspace_path: str | null}。"""
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")
    raw = body.get("workspace_path") if isinstance(body, dict) else None
    if raw is not None and not isinstance(raw, str):
        raise HTTPException(status_code=400, detail="workspace_path 必须是字符串或 null")
    saved = session.set_workspace_path(raw)
    return {
        "session_id": session.id,
        "workspace_path": saved,
    }


@router.put("/sessions/{session_id}/project")
async def update_session_project(session_id: str, body: dict):
    """绑定/解绑会话的项目命名空间。"""
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")

    raw_ns = body.get("namespace") if isinstance(body, dict) else None
    if raw_ns is None or (isinstance(raw_ns, str) and not raw_ns.strip()):
        session.set_project_namespace(None)
        return {"session_id": session.id, "project_namespace": None}

    if not isinstance(raw_ns, str):
        raise HTTPException(status_code=400, detail="namespace 必须是字符串或 null")

    agent_id = body.get("agent_id") or session.agent_id
    ns_manager = get_memory_manager(agent_id=agent_id).namespace_manager
    ns_entry = ns_manager.get_namespace(raw_ns.strip())
    if not ns_entry:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {raw_ns}")
    if ns_entry.get("status") == "archived":
        raise HTTPException(status_code=400, detail=f"项目「{ns_entry.get('name', raw_ns)}」已归档，请先恢复后再绑定")

    session.set_project_namespace(ns_entry["id"])
    return {"session_id": session.id, "project_namespace": session.project_namespace}


@router.get("/sessions/{session_id}/goal")
async def get_session_goal_api(session_id: str):
    """读取会话当前的 GoalState。"""
    from backend.goal_models import get_session_goal
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")
    goal = get_session_goal(session)
    return {
        "session_id": session.id,
        "goal": goal.model_dump() if (goal and hasattr(goal, "model_dump")) else (goal.dict() if goal else None),
    }


@router.post("/sessions/{session_id}/goal")
async def update_session_goal_api(session_id: str, body: dict):
    """更新或控制会话 Goal（set / pause / resume / clear）。"""
    from backend.goal_models import (
        GoalState,
        get_session_goal,
        set_session_goal,
        clear_session_goal,
    )
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")

    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")

    action = body.get("action", "set")
    current_goal = get_session_goal(session)

    if action == "clear":
        clear_session_goal(session)
        return {"session_id": session.id, "goal": None}

    if action == "pause":
        if current_goal:
            current_goal.status = "paused"
            set_session_goal(session, current_goal)
        return {
            "session_id": session.id,
            "goal": current_goal.model_dump() if (current_goal and hasattr(current_goal, "model_dump")) else (current_goal.dict() if current_goal else None),
        }

    if action == "resume":
        if current_goal and current_goal.status in ("paused", "blocked"):
            current_goal.status = "active"
            current_goal.blocked_reason = None
            set_session_goal(session, current_goal)
        return {
            "session_id": session.id,
            "goal": current_goal.model_dump() if (current_goal and hasattr(current_goal, "model_dump")) else (current_goal.dict() if current_goal else None),
        }

    if action == "set":
        objective = body.get("objective", "").strip()
        if not objective:
            raise HTTPException(status_code=400, detail="objective 目标内容不能为空")
        max_turns = int(body.get("max_turns", 15) or 15)
        new_goal = GoalState(
            goal_id=f"goal_{uuid.uuid4().hex[:8]}",
            session_id=session.id,
            objective=objective,
            status="active",
            max_turns=max_turns,
            used_turns=0,
            created_at=time.time(),
            updated_at=time.time(),
        )
        set_session_goal(session, new_goal)
        return {
            "session_id": session.id,
            "goal": new_goal.model_dump() if hasattr(new_goal, "model_dump") else new_goal.dict(),
        }

    raise HTTPException(status_code=400, detail=f"不支持的 action: {action}")


@router.post("/context/scope/match")
async def match_context_scope(body: dict):
    """模糊匹配 ScopeItem 候选（前端 @ 下拉数据源）。"""
    from backend import paths as paths_mod
    from backend.context_scope import DEFAULT_LIMIT, match_scope_items
    from backend.scope_item import dump_scope_items

    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    query = body.get("query", "")
    if not isinstance(query, str):
        raise HTTPException(status_code=400, detail="query 必须是字符串")
    types_raw = body.get("types")
    types = None
    if types_raw is not None:
        if not isinstance(types_raw, list):
            raise HTTPException(status_code=400, detail="types 必须是数组")
        types = [str(t) for t in types_raw if isinstance(t, str)]
    limit_raw = body.get("limit")
    try:
        limit = int(limit_raw) if limit_raw is not None else DEFAULT_LIMIT
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="limit 必须是整数")
    limit = max(1, min(limit, 100))

    project_root = paths_mod.legacy_project_root()
    items = await asyncio.to_thread(
        match_scope_items,
        query,
        project_root=project_root,
        types=types,
        limit=limit,
    )
    return {"items": dump_scope_items(items)}


@router.get("/sessions/{session_id}/awareness")
async def get_session_awareness(session_id: str):
    """获取同角色其他会话的感知信息（不含对话内容，隐私边界）"""
    session_mgr = get_session_manager()
    awareness = await session_mgr.get_peer_awareness(session_id)
    return {"session_id": session_id, "peers": awareness}


@router.post("/sessions/{session_id}/reactivate")
async def reactivate_session(session_id: str):
    """重新激活空闲会话"""
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")
    if session.status == "terminated":
        raise HTTPException(status_code=400, detail="已终止的会话无法重新激活")
    session.status = "active"
    session.updated_at = datetime.now().isoformat()
    session.last_active_at = session.updated_at
    session.save_meta()
    return {"session": {
        "id": session.id,
        "status": session.status,
        "updatedAt": session.updated_at,
    }}


_THINKING_BLOCK_RE = re.compile(r"<thinking>[\s\S]*?</thinking>", re.IGNORECASE)
_RUNTIME_CTX_RE = re.compile(r"<runtime-context>[\s\S]*?</runtime-context>", re.IGNORECASE)


def _extract_plain_message_text(msg: dict) -> str:
    """从单条 conversation_history 消息提取人类可读纯文本（剥离思考与运行时标签）。"""
    from backend.refine_signals import unwrap_assistant_payload

    role = str(msg.get("role") or "")
    raw_content = msg.get("content")
    if isinstance(raw_content, list):
        parts: list[str] = []
        for blk in raw_content:
            if isinstance(blk, dict) and blk.get("type") == "text":
                t = str(blk.get("text") or "")
                if t:
                    parts.append(t)
        text = "\n".join(parts)
    else:
        text = str(raw_content or "")

    if role == "assistant":
        text, _ = unwrap_assistant_payload(text)

    text = _THINKING_BLOCK_RE.sub("", text)
    text = _RUNTIME_CTX_RE.sub("", text)
    text = re.sub(r"\r\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text


def _build_session_council_digest(
    history: list[dict],
    *,
    agent_name: str,
    max_total_chars: int = 12000,
) -> tuple[str, list[tuple[str, str]]]:
    """将整场会话提炼成有界头尾兼顾的对话摘录，供按需 AI 提纲生成。"""
    turns: list[tuple[str, str]] = []
    for msg in history or []:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "")
        if role not in ("user", "assistant"):
            continue
        text = _extract_plain_message_text(msg)
        if not text:
            continue
        label = "用户" if role == "user" else agent_name
        turns.append((label, text))

    if not turns:
        return "", []

    def _clip(t: str, cap: int) -> str:
        return t if len(t) <= cap else t[: max(0, cap - 1)].rstrip() + "…"

    # 优先全量纳入；超长会话保头（前 2 条定调）+ 保尾（最新若干条完整方案），防止断章取义
    formatted = [f"[{idx}] {lbl}：{_clip(txt, 1400)}" for idx, (lbl, txt) in enumerate(turns, 1)]
    joined = "\n\n".join(formatted)
    if len(joined) <= max_total_chars:
        return joined, turns

    head = formatted[:2]
    tail_budget = max(3000, max_total_chars - sum(len(x) for x in head) - 120)
    tail: list[str] = []
    used = 0
    for line in reversed(formatted[2:]):
        if used + len(line) + 2 > tail_budget and tail:
            break
        tail.append(line)
        used += len(line) + 2
    tail.reverse()
    omitted = max(0, len(formatted) - len(head) - len(tail))
    middle = [f"…（中间省略 {omitted} 条过程对话）…"] if omitted > 0 else []
    return "\n\n".join(head + middle + tail), turns


def _fallback_council_brief(
    turns: list[tuple[str, str]],
    *,
    session_title: str,
    agent_name: str,
) -> str:
    title = (session_title or "").strip()
    header = (
        f"我们正在单聊推进「{title}」，现拉大家到议事厅做多视角独立评审。"
        if title
        else "我们正在单聊推进一项任务，现拉大家到议事厅做多视角独立评审。"
    )
    if not turns:
        return f"{header}\n\n请围绕当前工作区与待决策问题展开独立评审，给出你的关键判断、风险提示与可执行建议。"

    picked = turns if len(turns) <= 6 else [turns[0], *turns[-5:]]
    bullets = []
    for lbl, txt in picked:
        cap = 320 if lbl == "用户" else 600
        short = txt if len(txt) <= cap else txt[: cap - 1].rstrip() + "…"
        bullets.append(f"- **{lbl}**：{short}")
    return "\n".join([
        header,
        "",
        f"### 整场会话要点（共 {len(turns)} 条消息，由 {agent_name} 视角整理）",
        *bullets,
        "",
        "### 希望各位独立评估",
        "1. 当前方向/方案是否存在盲区、隐患或更优解？",
        "2. 给出你最推荐的下一步落地路径与优先级。",
    ])


@router.post("/sessions/{session_id}/council-brief")
async def generate_session_council_brief(session_id: str, body: Optional[dict] = None):
    """按需调用当前角色模型，将整场单聊提纯为结构化议事厅评审背景与待评问题。"""
    from backend.agent import get_agent
    from backend.agent_config import get_agent_manager
    from backend.memory_secret_guard import scrub_text

    session_mgr = get_session_manager()
    session = await session_mgr.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="会话不存在")

    payload = body if isinstance(body, dict) else {}
    playbook_label = str(payload.get("playbook_label") or "").strip()

    agent_id = session.agent_id or "default"
    agent_name = agent_id
    try:
        meta = get_agent_manager().get_agent(agent_id)
        if meta and meta.get("name"):
            agent_name = str(meta["name"])
    except Exception:
        pass

    history_snapshot = list(session.conversation_history or [])
    digest, turns = await asyncio.to_thread(
        _build_session_council_digest,
        history_snapshot,
        agent_name=agent_name,
    )
    if not turns:
        return {
            "ok": True,
            "used_llm": False,
            "turns_covered": 0,
            "brief": _fallback_council_brief([], session_title=session.title or "", agent_name=agent_name),
        }

    llm_client = None
    try:
        llm_client = get_agent(agent_id).llm_client
    except Exception:
        llm_client = None

    if llm_client is None:
        return {
            "ok": True,
            "used_llm": False,
            "turns_covered": len(turns),
            "brief": scrub_text(_fallback_council_brief(turns, session_title=session.title or "", agent_name=agent_name)),
        }

    playbook_hint = f"目标议事模式：{playbook_label}\n" if playbook_label else ""
    title_hint = f"单聊议题：{session.title}\n" if (session.title or "").strip() else ""
    prompt = f"""你是议事厅会前简报整理器。请通读下面这场单聊的完整记录，为即将参与独立评审的其他角色提炼一份**精炼、准确、可直接发出的评审背景与问题**。

{title_hint}{playbook_hint}硬要求：
- 严格基于对话事实，严禁编造未出现的需求、指标或文件路径；
- 保留关键约束、已拍板的决定、具体文件路径/模块名，以及当前方案的核心要点；
- 去掉寒暄、过程试错废话与重复表述，总字数控制在 350~700 字；
- 直接输出 Markdown 正文（不要代码块包裹、不要开场白），使用以下三节结构：
  ### 议题背景与目标
  ### 当前方案与关键进展
  ### 待各位独立评估的关键问题

【单聊完整摘录（共 {len(turns)} 条消息）】
{digest}"""

    def _run_llm_brief() -> str:
        from backend.llm_client import use_usage_context
        with use_usage_context(agent_id=session.agent_id, session_id=session_id):
            resp = llm_client.chat_completion([{"role": "user", "content": prompt}])
        raw = str(resp.get("content") or "").strip()
        if raw.startswith("```"):
            raw = re.sub(r"^```[a-zA-Z]*\n|\n```$", "", raw).strip()
        return scrub_text(raw)

    try:
        brief = await asyncio.to_thread(_run_llm_brief)
        if len(brief) < 30:
            raise ValueError("generated brief too short")
        return {
            "ok": True,
            "used_llm": True,
            "turns_covered": len(turns),
            "brief": brief,
        }
    except Exception as exc:
        logger.warning("[CouncilBrief] LLM refine failed for %s, using fallback: %s", session_id, exc)
        return {
            "ok": True,
            "used_llm": False,
            "turns_covered": len(turns),
            "fallback_reason": str(exc)[:160],
            "brief": scrub_text(_fallback_council_brief(turns, session_title=session.title or "", agent_name=agent_name)),
        }


@router.delete("/history")
async def clear_history(session_id: Optional[str] = None):
    """清空当前会话历史"""
    sid = session_id or "default"
    session_mgr = get_session_manager()
    session = await session_mgr.get_session(sid)
    if session:
        _notify_session_end_for_participants(
            session,
            memory_manager_factory=get_memory_manager,
        )
        await session.close()
        session.conversation_history = []
        session.message_count = 0
        session.updated_at = datetime.now().isoformat()
        session.last_active_at = session.updated_at
        session.invalidate_context_checkpoint()
        session.save_meta()
        if session.transcript_path.exists():
            session.transcript_path.write_text("", encoding="utf-8")

    return {"status": "success", "message": "对话历史已清空"}
