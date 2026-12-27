"""memory_hub — 统一高内聚记忆门面工具（Phase 2 · 治 Unread File Trap）。

背景（Anthropic 2026-11《The Components of Agent Memory》）：
此前向模型暴露了 10+ 个分散的记忆/档案入口（recall_memory / create_memory /
project_archive / save_project_memory / recall_project_memory / session_search /
memory_audit），导致模型容易写错仓、搜漏仓或干脆不读。

本模块作为极简统一门面（零重复存储逻辑，纯委托底层 Phase 0/1 引擎），仅暴露 4 个直观动作：
- `search`  ：一次并行横跨 KV 记忆 + v5 项目命名空间 + `.lry/memory/` + 可选历史会话 transcript，
              统一返回带稳定引用 ID（`cite_id`）、人话年龄与 Active Drift Guard 漂移标注的结果；
- `read`    ：按目标读项目总览（overview）、项目卡（card）、专题树叉（topic）、Wiki 互链图谱（graph）或全局层（global），
              自动附带 `<2ms` 现实锚点验真状态；
- `write`   ：按目标安全写入项目档案（project）、个人/共享 KV（kv）或工作区文档（workspace），全链路过 Secret Guard；
- `maintain`：一键运行 AutoDream 健康体检（默认 `dry_run=True`）或睡眠整理。

所有原有独立工具（recall_memory / create_memory / project_archive / session_search 等）
100% 保留兼容，本工具为其推荐的统一聚合入口。
"""
from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

_VALID_ACTIONS = {"search", "read", "write", "maintain"}


def _resolve_context(kwargs: Dict[str, Any]) -> tuple[Optional[str], str, Optional[Path]]:
    session_id = kwargs.get("session_id")
    agent_id = kwargs.get("agent_id")
    if not session_id or not agent_id:
        try:
            from backend.llm_client import _current_agent_id_var, _current_session_id_var

            session_id = session_id or _current_session_id_var.get()
            agent_id = agent_id or _current_agent_id_var.get()
        except Exception:
            pass

    ws_root: Optional[Path] = None
    try:
        from backend.lry_workspace import resolve_workspace_root

        ws_root = resolve_workspace_root()
    except Exception:
        ws_root = None

    return session_id, str(agent_id or "default"), ws_root


def _resolve_project_ns_and_ws(
    agent_id: str,
    session_id: Optional[str],
    project: Optional[str],
    fallback_ws: Optional[Path],
):
    from backend.memory_manager import get_memory_manager

    mm = get_memory_manager(agent_id=agent_id)
    ns = getattr(mm, "namespace_manager", None)
    session = None
    if session_id:
        try:
            from backend.session import get_session_manager

            session = get_session_manager()._sessions.get(session_id)
        except Exception:
            session = None

    target_name = (project or "").strip()
    if not target_name and session is not None:
        target_name = getattr(session, "project_namespace", None) or ""

    ns_id: Optional[str] = None
    entry: Optional[Dict[str, Any]] = None
    if ns is not None and ns.is_active() and target_name:
        entry = ns.resolve_id_or_alias(target_name, include_archived=True)
        if entry is not None:
            ns_id = entry["id"]

    ws = fallback_ws
    if entry and entry.get("workspace_path"):
        cand = Path(str(entry["workspace_path"]))
        if cand.exists() and cand.is_dir():
            ws = cand
    return mm, ns, ns_id, entry, ws


async def _do_search(
    *,
    query: str,
    tags: Optional[List[str]],
    top_k: int,
    scope: str,
    include_sessions: bool,
    include_workspace: bool,
    agent_id: str,
    ws_root: Optional[Path],
) -> Dict[str, Any]:
    from backend.memory_anchor_guard import format_drift_guard_note, format_memory_age, verify_anchors
    from backend.tools.builtin.agent_memory_tool import recall_memory_async

    q = (query or "").strip()
    k = max(1, min(int(top_k or 8), 30))

    tasks: Dict[str, Any] = {
        "memory": recall_memory_async(
            query=q or None,
            tags=tags,
            top_k=k,
            agent_id=agent_id,
            scope=scope if scope in ("private", "shared", "all") else "all",
            mode="auto",
        )
    }

    if include_workspace and q and ws_root is not None:
        from backend.lry_workspace_tools import recall_project_memory

        tasks["workspace"] = asyncio.to_thread(recall_project_memory, q, min(k, 5))

    if include_sessions and q:
        from backend.tools.builtin.session_search_tool import session_search_tool

        tasks["sessions"] = session_search_tool(
            query=q,
            scope="self",
            agent_id=agent_id,
            max_results=min(k, 4),
            max_per_session=2,
        )

    keys = list(tasks.keys())
    raw_results = await asyncio.gather(*[tasks[key] for key in keys], return_exceptions=True)
    parsed: Dict[str, Dict[str, Any]] = {}
    for key, val in zip(keys, raw_results):
        if isinstance(val, Exception):
            logger.warning("[memory_hub] %s search failed: %s", key, val)
            continue
        try:
            obj = json.loads(val) if isinstance(val, str) else val
            if isinstance(obj, dict):
                parsed[key] = obj
        except Exception:
            continue

    items: List[Dict[str, Any]] = []
    mem_obj = parsed.get("memory") or {}
    for rec in mem_obj.get("results") or []:
        rid = str(rec.get("id") or "")
        src = str(rec.get("source") or f"kv:{rec.get('_scope', scope)}")
        content = str(rec.get("content") or "")
        ts_val = rec.get("ts")
        entry: Dict[str, Any] = {
            "cite_id": rid,
            "source": src,
            "content": content,
            "tags": rec.get("tags") or [],
            "age": format_memory_age(ts_val) if ts_val else None,
        }
        if rec.get("title"):
            entry["title"] = rec["title"]
        if rec.get("namespace_id"):
            entry["project"] = rec["namespace_id"]
        if rec.get("topic"):
            entry["topic"] = rec["topic"]
        if rec.get("match_reason"):
            entry["match_reason"] = rec["match_reason"]
        if ws_root is not None and content:
            rep = verify_anchors(content, ws_root, doc_mtime=float(ts_val) if ts_val else None)
            if rep["status"] in ("drifted", "missing"):
                entry["drift_status"] = rep["status"]
                entry["drift_note"] = format_drift_guard_note(rep, only_on_alert=True)
        items.append(entry)

    ws_obj = parsed.get("workspace") or {}
    for hit in ws_obj.get("results") or ws_obj.get("matches") or []:
        if not isinstance(hit, dict):
            continue
        fname = str(hit.get("filename") or hit.get("path") or hit.get("topic") or "")
        snippet = str(hit.get("snippet") or hit.get("preview") or hit.get("content") or "")
        items.append({
            "cite_id": f"lry:{fname}",
            "source": "lry_memory",
            "title": hit.get("topic") or fname,
            "content": snippet,
            "path": hit.get("path"),
        })

    sess_obj = parsed.get("sessions") or {}
    for sres in sess_obj.get("results") or []:
        sid = str(sres.get("session_id") or "")
        snips = sres.get("snippets") or []
        joined = "\n".join(f"[{s.get('role')}] {s.get('content')}" for s in snips if isinstance(s, dict))
        if joined:
            items.append({
                "cite_id": f"session:{sid}",
                "source": "session_transcript",
                "title": sres.get("title") or sid,
                "content": joined,
                "last_active_at": sres.get("last_active_at"),
            })

    # 记录检索遥测（非致命）
    try:
        from backend.memory_citations import get_memory_telemetry

        mem_ids = [it["cite_id"] for it in items if it.get("cite_id")]
        drift_hits = sum(1 for it in items if it.get("drift_status") in ("drifted", "missing"))
        get_memory_telemetry(agent_id).record_search(
            returned_ids=mem_ids,
            drift_alerts=drift_hits,
        )
    except Exception:
        pass

    return {
        "ok": True,
        "action": "search",
        "query": q,
        "returned": len(items),
        "sources_queried": keys,
        "results": items,
    }


async def _do_read(
    *,
    target: str,
    project: Optional[str],
    topic: Optional[str],
    agent_id: str,
    session_id: Optional[str],
    ws_root: Optional[Path],
) -> Dict[str, Any]:
    from backend.memory_anchor_guard import format_drift_guard_note, format_memory_age, verify_anchors

    mm, ns, ns_id, entry, eff_ws = await asyncio.to_thread(
        _resolve_project_ns_and_ws, agent_id, session_id, project, ws_root
    )
    tgt = (target or "overview").strip().lower()

    if tgt in ("reflection", "reflections", "lessons"):
        from backend.reflection_lessons import list_lessons, MAX_LESSONS

        lessons, legacy = await asyncio.to_thread(list_lessons, agent_id)
        return {
            "ok": True,
            "target": "reflections",
            "total": len(lessons),
            "max_lessons": MAX_LESSONS,
            "lessons": lessons,
            "has_legacy_markdown": bool(legacy),
        }

    if tgt in ("user", "user_profile", "profile"):
        from backend.user_profile_evolver import USER_PROFILE_MAX_CHARS, extract_profile_sections

        content = await asyncio.to_thread(mm.read_user_profile)
        text = content or ""
        return {
            "ok": True,
            "target": "user",
            "chars": len(text),
            "max_chars": USER_PROFILE_MAX_CHARS,
            "sections": extract_profile_sections(text),
            "content": text,
        }

    if tgt == "global":
        if ns is None or not ns.is_active():
            return {"ok": True, "target": "global", "content": mm.read_long_term_memory()}
        return {"ok": True, "target": "global", "content": ns.read_global()}

    if tgt == "overview":
        active = bool(ns is not None and ns.is_active())
        projects = ns.list_namespaces(include_archived=False) if active else []
        out: Dict[str, Any] = {
            "ok": True,
            "target": "overview",
            "namespaces_active": active,
            "current_project": ns_id,
            "projects": [
                {
                    "id": e["id"],
                    "name": e["name"],
                    "summary": e.get("summary") or "",
                    "workspace_path": e.get("workspace_path"),
                }
                for e in projects
            ],
        }
        if active and ns_id:
            out["topics"] = ns.list_topics(ns_id)
            out["topic_links"] = ns.get_topic_link_graph(ns_id)
        return out

    if ns is None or not ns.is_active():
        return {"ok": False, "error": "当前角色尚未启用项目命名空间记忆"}
    if not ns_id:
        return {"ok": False, "error": "请指定 project 或先绑定当前会话的项目"}

    if tgt == "graph":
        return {
            "ok": True,
            "target": "graph",
            "project": ns_id,
            "topic_links": ns.get_topic_link_graph(ns_id),
        }

    if tgt == "card":
        content = ns.read_card(ns_id)
        card_p = ns._ns_dir(ns_id) / "FACTS.md"
        mtime = card_p.stat().st_mtime if card_p.exists() else None
        drift = verify_anchors(content, eff_ws, doc_mtime=mtime)
        return {
            "ok": True,
            "target": "card",
            "project": ns_id,
            "cite_id": f"ns_card_{ns_id}",
            "age": format_memory_age(mtime),
            "drift": drift,
            "drift_note": format_drift_guard_note(drift, label=ns_id, doc_mtime=mtime),
            "topics": ns.list_topics(ns_id),
            "topic_links": ns.get_topic_link_graph(ns_id),
            "content": content,
        }

    if tgt == "topic":
        t_name = (topic or "").strip()
        if not t_name:
            return {
                "ok": False,
                "error": "read target='topic' 需要提供 topic 名称",
                "available_topics": [t["name"] for t in ns.list_topics(ns_id)],
            }
        content = ns.read_topic(ns_id, t_name)
        if not content:
            return {
                "ok": False,
                "error": f"专题「{t_name}」不存在",
                "available_topics": [t["name"] for t in ns.list_topics(ns_id)],
            }
        tp = ns._ns_dir(ns_id) / "topics" / f"{t_name}.md"
        mtime = tp.stat().st_mtime if tp.exists() else None
        drift = verify_anchors(content, eff_ws, doc_mtime=mtime)
        graph = ns.get_topic_link_graph(ns_id)
        return {
            "ok": True,
            "target": "topic",
            "project": ns_id,
            "topic": t_name,
            "cite_id": f"ns_topic_{ns_id}_{t_name}",
            "age": format_memory_age(mtime),
            "drift": drift,
            "drift_note": format_drift_guard_note(drift, label=t_name, doc_mtime=mtime),
            "links_out": (graph.get("outgoing") or {}).get(t_name, []),
            "links_in": (graph.get("incoming") or {}).get(t_name, []),
            "content": content,
        }

    return {"ok": False, "error": f"不支持的 read target: {target!r}（可选: overview/card/topic/graph/global/reflections/user）"}


async def _do_write(
    *,
    target: str,
    content: str,
    project: Optional[str],
    topic: Optional[str],
    title: Optional[str],
    tags: Optional[List[str]],
    scope: str,
    mode: str,
    agent_id: str,
    session_id: Optional[str],
) -> Dict[str, Any]:
    tgt = (target or "kv").strip().lower()
    text = (content or "").strip()
    if not text and not (tgt in ("reflection", "reflections", "lesson") and mode == "delete"):
        return {"ok": False, "error": "write 需要提供非空 content"}

    if tgt in ("reflection", "reflections", "lesson"):
        from backend.reflection_lessons import delete_lesson, upsert_lesson

        lesson_id = None
        for tag in (tags or []):
            s = str(tag or "").strip()
            if s.startswith("id:"):
                lesson_id = s[3:].strip()
                break

        if mode == "delete":
            if not lesson_id:
                return {"ok": False, "error": "删除行为准则需在 tags 中传入 'id:<lesson_id>'"}
            removed = await asyncio.to_thread(delete_lesson, agent_id, lesson_id)
            return {"ok": removed, "deleted_id": lesson_id}

        trigger_text = (title or "").strip()
        if not trigger_text:
            return {
                "ok": False,
                "error": "写入行为准则需提供 title（触发场景，如「在 Windows PowerShell 跑命令时」）与 content（下次具体怎么做）。",
            }
        try:
            return await asyncio.to_thread(
                upsert_lesson,
                agent_id,
                trigger=trigger_text,
                rule=text,
                category=topic or "pitfall",
                lesson_id=lesson_id,
                source="agent",
            )
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}

    if tgt in ("user", "user_profile", "profile"):
        from backend.memory_manager import get_memory_manager
        from backend.user_profile_evolver import UserProfileEvolver

        mm = get_memory_manager(agent_id=agent_id)
        evolver = UserProfileEvolver(None, mm)
        res = await asyncio.to_thread(
            evolver.apply_direct_update,
            text,
            mode="replace" if mode == "replace" else "append",
            section=(topic or "").strip(),
            reason=(title or "").strip(),
            session_id=session_id or "",
            kind="agent",
        )
        if res.get("updated"):
            try:
                from backend.agent import invalidate_session_context_snapshot

                invalidate_session_context_snapshot(agent_id=agent_id)
            except Exception:
                pass
        return {"ok": bool(res.get("updated") or res.get("skipped_reason") in ("duplicate", "identical")), "target": "user", **res}

    if tgt == "kv":
        from backend.tools.builtin.agent_memory_tool import save_memory_async

        raw = await save_memory_async(
            content=text,
            title=title,
            tags=tags,
            agent_id=agent_id,
            scope=scope if scope in ("private", "shared") else "private",
        )
        return json.loads(raw)

    if tgt == "project":
        from backend.tools.builtin.project_binding_tool import _handle_project_archive

        if topic and topic.strip():
            if mode == "replace":
                raw = await _handle_project_archive(
                    action="update_topic",
                    project=project,
                    topic=topic.strip(),
                    topic_content=text,
                    agent_id=agent_id,
                    session_id=session_id,
                )
            else:
                raw = await _handle_project_archive(
                    action="update_topic",
                    project=project,
                    topic=topic.strip(),
                    append_line=text,
                    agent_id=agent_id,
                    session_id=session_id,
                )
            return json.loads(raw)

        if mode == "replace":
            raw = await _handle_project_archive(
                action="update_card",
                project=project,
                card_content=text,
                agent_id=agent_id,
                session_id=session_id,
            )
            return json.loads(raw)

        raw = await _handle_project_archive(
            action="append_timeline",
            project=project,
            event=title or text[:120],
            detail=text if title or len(text) > 120 else None,
            tags=tags,
            agent_id=agent_id,
            session_id=session_id,
        )
        return json.loads(raw)

    if tgt == "workspace":
        from backend.lry_workspace_tools import save_project_memory

        slug = (topic or title or "note").strip().lower().replace(" ", "-")
        raw = await asyncio.to_thread(
            save_project_memory,
            slug,
            text,
            "note",
            False,
            agent_id,
            session_id,
        )
        return json.loads(raw)

    return {"ok": False, "error": f"不支持的 write target: {target!r}（可选: project/kv/workspace/reflection/user）"}


async def _do_maintain(
    *,
    dry_run: bool,
    use_llm: bool,
    agent_id: str,
) -> Dict[str, Any]:
    from backend.memory_dream import MemoryDreamEngine
    from backend.memory_manager import get_memory_manager

    mm = get_memory_manager(agent_id=agent_id)
    llm_client = None
    if use_llm and not dry_run:
        try:
            from backend.agent import get_agent

            llm_client = get_agent(agent_id).llm_client
        except Exception:
            llm_client = None
    engine = MemoryDreamEngine(mm, llm_client=llm_client, agent_id=agent_id)
    return await asyncio.to_thread(engine.run, use_llm=use_llm, dry_run=dry_run, force=True)


async def memory_hub_tool(
    action: str = "search",
    query: Optional[str] = None,
    target: Optional[str] = None,
    project: Optional[str] = None,
    topic: Optional[str] = None,
    content: Optional[str] = None,
    title: Optional[str] = None,
    tags: Optional[List[str]] = None,
    scope: str = "all",
    mode: str = "append",
    top_k: int = 8,
    include_sessions: bool = False,
    include_workspace: bool = True,
    dry_run: bool = True,
    use_llm: bool = True,
    **kwargs,
) -> str:
    """统一记忆门面：search / read / write / maintain。"""
    act = (action or "").strip().lower()
    if act not in _VALID_ACTIONS:
        return json.dumps(
            {"ok": False, "error": f"invalid action {action!r}; use one of {sorted(_VALID_ACTIONS)}"},
            ensure_ascii=False,
        )

    session_id, agent_id, ws_root = _resolve_context(kwargs)

    if act == "search":
        res = await _do_search(
            query=query or "",
            tags=tags,
            top_k=top_k,
            scope=scope,
            include_sessions=bool(include_sessions),
            include_workspace=bool(include_workspace),
            agent_id=agent_id,
            ws_root=ws_root,
        )
        return json.dumps(res, ensure_ascii=False)

    if act == "read":
        res = await _do_read(
            target=target or "overview",
            project=project,
            topic=topic,
            agent_id=agent_id,
            session_id=session_id,
            ws_root=ws_root,
        )
        return json.dumps(res, ensure_ascii=False)

    if act == "write":
        res = await _do_write(
            target=target or ("project" if (project or topic) else "kv"),
            content=content or "",
            project=project,
            topic=topic,
            title=title,
            tags=tags,
            scope=scope,
            mode=mode,
            agent_id=agent_id,
            session_id=session_id,
        )
        return json.dumps(res, ensure_ascii=False)

    res = await _do_maintain(dry_run=bool(dry_run), use_llm=bool(use_llm), agent_id=agent_id)
    return json.dumps(res, ensure_ascii=False)


async def _handle_memory_hub(**kwargs) -> str:
    return await memory_hub_tool(**kwargs)


__all__ = ["memory_hub_tool", "_handle_memory_hub"]
