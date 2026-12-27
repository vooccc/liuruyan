"""记忆系统 API（/memory/*）。

从 main.py 拆出（路由瘦身），路径与行为保持完全一致。
依赖均可直接 import，不反向依赖 main.py：
- get_memory_manager（backend.memory_manager）—— 日记/长期记忆/反思读写
- get_agent（backend.agent）—— 仅 POST /memory 写入记忆时用

端点：
- POST   /memory                       添加记忆
- GET    /memory/today                 今日日记
- GET    /memory/long-term             长期记忆
- GET    /memory/diaries               日记日期列表
- GET    /memory/diary/{date}          指定日期日记
- PUT    /memory/diary/{date}          更新指定日期日记
- PUT    /memory/long-term             更新长期记忆
- GET    /memory/reflections           行为洞察
- POST   /memory/reflections           保存行为洞察
- DELETE /memory/reflections/{agent_id} 删除某条洞察
- GET    /memory/temp-stats            记忆温度统计
- GET    /memory/report                记忆大小报告
- GET    /memory/user                  用户画像 USER.md
- PUT    /memory/user                  更新用户画像

v5 项目命名空间（2026-10-24，详见 backend/namespace_manager.py）：
- GET    /memory/namespaces            项目注册表（含启用状态与统计）
- POST   /memory/namespaces            注册项目
- PUT    /memory/namespaces/{ns_id}    更新项目（名称/别名/工作区/摘要）
- DELETE /memory/namespaces/{ns_id}    注销项目（数据归档不物理删除）
- GET    /memory/namespaces/{ns_id}    项目状态卡 + timeline 尾部
- PUT    /memory/namespaces/{ns_id}/card  覆写状态卡
- GET    /memory/global                全局层（关系记忆）
- PUT    /memory/global                覆写全局层
"""
from __future__ import annotations

from typing import List, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from backend.agent import get_agent, invalidate_session_context_snapshot
from backend.memory_manager import get_memory_manager

router = APIRouter(tags=["memory"])


class MemoryRequest(BaseModel):
    content: str
    memory_type: str = "diary"
    agent_id: Optional[str] = None


class MemoryUpdateRequest(BaseModel):
    content: str


class NamespaceCreateRequest(BaseModel):
    name: str
    aliases: List[str] = []
    workspace_path: Optional[str] = None
    agent_id: Optional[str] = None


class NamespaceUpdateRequest(BaseModel):
    name: Optional[str] = None
    aliases: Optional[List[str]] = None
    workspace_path: Optional[str] = None
    summary: Optional[str] = None
    status: Optional[str] = None
    agent_id: Optional[str] = None


class NamespaceRebuildRequest(BaseModel):
    agent_id: Optional[str] = None
    use_llm: bool = True


class NamespaceTopicMergeRequest(BaseModel):
    source_topic: str
    target_topic: str
    merged_content: Optional[str] = None
    agent_id: Optional[str] = None


class UserProfileEvolveRequest(BaseModel):
    insight: str
    reason: Optional[str] = ""
    agent_id: Optional[str] = None


class DreamRunRequest(BaseModel):
    agent_id: Optional[str] = None
    use_llm: bool = True
    dry_run: bool = False
    force: bool = True


class DreamConfigUpdateRequest(BaseModel):
    auto_enabled: Optional[bool] = None
    online_refine_enabled: Optional[bool] = None
    provider_id: Optional[str] = None
    model: Optional[str] = None
    min_interval_hours: Optional[float] = None
    min_new_sessions: Optional[int] = None


class PeerImpressionUpdateRequest(BaseModel):
    peer_name: Optional[str] = None
    impression: Optional[str] = None
    initial_note: Optional[str] = None
    strengths: Optional[List[str]] = None
    anchor_note: Optional[str] = None
    anchor_topic: Optional[str] = None
    stage_override: Optional[str] = None
    clear_stage_override: bool = False


class ReflectionLessonCreateRequest(BaseModel):
    category: str = "pitfall"
    trigger: str
    rule: str
    evidence: Optional[str] = None
    pinned: bool = False
    lesson_id: Optional[str] = None


class ReflectionLessonUpdateRequest(BaseModel):
    category: Optional[str] = None
    trigger: Optional[str] = None
    rule: Optional[str] = None
    evidence: Optional[str] = None
    pinned: Optional[bool] = None


@router.post("/memory")
async def add_memory(request: MemoryRequest):
    """添加记忆"""
    agent_id = request.agent_id or "default"
    agent = get_agent(agent_id)
    agent.remember(request.content, request.memory_type)
    invalidate_session_context_snapshot(agent_id=agent_id)
    return {"status": "success", "message": "已记住"}


@router.get("/memory/today")
async def get_today_memory(agent_id: Optional[str] = None):
    """获取今日日记"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    content = memory_manager.read_diary()
    return {"date": memory_manager.get_today_diary_path().stem, "content": content}


@router.get("/memory/long-term")
async def get_long_term_memory(agent_id: Optional[str] = None):
    """获取长期记忆"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    content = memory_manager.read_long_term_memory()
    return {"content": content}


@router.get("/memory/diaries")
async def list_diaries(agent_id: Optional[str] = None):
    """列出所有日记日期"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    diaries = []
    for f in memory_manager.list_diary_files():
        diaries.append({"date": f.stem, "path": str(f)})
    return {"diaries": diaries}


@router.get("/memory/diary/{date}")
async def get_diary(date: str, agent_id: Optional[str] = None):
    """获取指定日期的日记"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    content = memory_manager.read_diary(date)
    if not content:
        raise HTTPException(status_code=404, detail="该日期无日记记录")
    return {"date": date, "content": content}


@router.put("/memory/diary/{date}")
async def update_diary(date: str, request: MemoryUpdateRequest, agent_id: Optional[str] = None):
    """更新指定日期的日记"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    memory_manager.write_diary(request.content, date=date, append=False)
    return {"status": "success"}


@router.put("/memory/long-term")
async def update_long_term_memory(request: MemoryUpdateRequest, agent_id: Optional[str] = None):
    """更新长期记忆"""
    aid = agent_id or "default"
    memory_manager = get_memory_manager(agent_id=aid)
    memory_manager.write_long_term_memory(request.content)
    invalidate_session_context_snapshot(agent_id=aid)
    return {"status": "success"}


@router.get("/memory/reflections")
async def get_reflections(agent_id: Optional[str] = None):
    """获取行为洞察 REFLECTIONS.md"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    return {"content": memory_manager.read_reflections()}


@router.post("/memory/reflections")
async def save_reflections(request: Request):
    """保存 REFLECTIONS.md 内容（用户手动编辑）"""
    data = await request.json()
    content = data.get("content", "")
    agent_id = data.get("agent_id", "default")
    memory_manager = get_memory_manager(agent_id=agent_id)
    memory_manager.write_reflections(content)
    invalidate_session_context_snapshot(agent_id=agent_id)
    return {"ok": True, "message": f"{agent_id} 的行为洞察已保存"}


@router.delete("/memory/reflections/{agent_id}")
async def delete_reflection_item(agent_id: str, request: Request):
    """删除 REFLECTIONS 中的某条洞察（按索引）"""
    data = await request.json()
    index = data.get("index", -1)
    memory_manager = get_memory_manager(agent_id=agent_id)
    text = memory_manager.read_reflections()

    if not text:
        raise HTTPException(status_code=404, detail="REFLECTIONS.md 不存在")

    # 按段落分割，找到 ## 开头的洞察条目
    lines = text.split("\n")
    sections = []
    current_section = []
    for line in lines:
        if line.startswith("## ") and current_section:
            sections.append(current_section)
            current_section = [line]
        else:
            current_section.append(line)
    if current_section:
        sections.append(current_section)

    # index 指向的是从0开始的第几个 ## 条目
    if 0 <= index < len(sections):
        removed_name = ""
        for s in sections[index]:
            if s.startswith("## "):
                removed_name = s[3:]
                break
        del sections[index]
        new_text = "\n".join(s for sec in sections for s in sec)
        memory_manager.write_reflections(new_text)
        invalidate_session_context_snapshot(agent_id=agent_id)
        return {"ok": True, "message": f'已删除洞察: "{removed_name}"'}
    else:
        raise HTTPException(status_code=400, detail=f"索引 {index} 超出范围（共 {len(sections)} 条）")


@router.get("/memory/temp-stats")
async def get_temp_stats(agent_id: Optional[str] = None):
    """获取记忆温度统计"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    return memory_manager.get_temp_stats()


@router.get("/memory/report")
async def get_memory_report(agent_id: Optional[str] = None):
    """获取记忆系统大小报告"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    return memory_manager.get_memory_size_report()


@router.get("/memory/user")
async def get_user_profile(agent_id: Optional[str] = None):
    """获取用户画像 USER.md"""
    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    content = memory_manager.read_user_profile()
    return {"content": content}


@router.put("/memory/user")
async def update_user_profile(request: MemoryUpdateRequest, agent_id: Optional[str] = None):
    """更新用户画像 USER.md"""
    aid = agent_id or "default"
    memory_manager = get_memory_manager(agent_id=aid)
    memory_manager.write_user_profile(request.content)
    invalidate_session_context_snapshot(agent_id=aid)
    return {"status": "success", "ok": True}


@router.post("/memory/user/reset")
async def reset_user_profile(agent_id: Optional[str] = None):
    """重置用户画像为默认模板（先留历史快照，支持撤销）"""
    from backend.agent_config import DEFAULT_USER_MD
    from backend.user_profile_evolver import UserProfileEvolver

    aid = agent_id or "default"
    memory_manager = get_memory_manager(agent_id=aid)
    evolver = UserProfileEvolver(None, memory_manager)
    prev = memory_manager.read_user_profile()
    if prev and prev.strip() != DEFAULT_USER_MD.strip():
        evolver._append_history(
            insight="重置用户画像为默认模板",
            reason="手动重置",
            session_id="",
            prev_content=prev,
            new_chars=len(DEFAULT_USER_MD),
            kind="reset",
        )
    memory_manager.write_user_profile(DEFAULT_USER_MD)
    invalidate_session_context_snapshot(agent_id=aid)
    return {"status": "success", "ok": True, "content": DEFAULT_USER_MD}


@router.get("/memory/user/history")
async def list_user_profile_history(agent_id: Optional[str] = None, limit: int = 20):
    """获取 USER.md 自动演进历史记录（支持回滚）。"""
    from backend.user_profile_evolver import UserProfileEvolver

    memory_manager = get_memory_manager(agent_id=agent_id or "default")
    evolver = UserProfileEvolver(None, memory_manager)
    return {"history": evolver.list_history(limit=limit)}


@router.post("/memory/user/rollback/{entry_id}")
async def rollback_user_profile(entry_id: str, agent_id: Optional[str] = None):
    """将 USER.md 回滚到指定历史条目修改前的版本。"""
    from backend.user_profile_evolver import UserProfileEvolver

    aid = agent_id or "default"
    memory_manager = get_memory_manager(agent_id=aid)
    evolver = UserProfileEvolver(None, memory_manager)
    restored = evolver.rollback(entry_id)
    if restored is None:
        raise HTTPException(status_code=404, detail=f"画像历史条目不存在: {entry_id}")
    invalidate_session_context_snapshot(agent_id=aid)
    return {"status": "success", "ok": True, "content": restored}


@router.post("/memory/user/evolve")
async def evolve_user_profile(request: UserProfileEvolveRequest, agent_id: Optional[str] = None):
    """手动补充一条偏好/习惯认知，由引擎去重融合进 USER.md 对应章节。"""
    from backend.user_profile_evolver import UserProfileEvolver

    aid = request.agent_id or agent_id or "default"
    memory_manager = get_memory_manager(agent_id=aid)
    try:
        llm_client = get_agent(aid).llm_client
    except Exception:
        llm_client = None
    evolver = UserProfileEvolver(llm_client, memory_manager)
    res = evolver.evolve(
        request.insight,
        reason=request.reason or "用户在记忆浏览器手动补充",
        kind="manual",
    )
    if res.get("updated"):
        invalidate_session_context_snapshot(agent_id=aid)
    return {
        "status": "success",
        "ok": True,
        "updated": res["updated"],
        "history_id": res.get("history_id"),
        "skipped_reason": res.get("skipped_reason", ""),
        "content": memory_manager.read_user_profile(),
    }


# ====== v5 项目命名空间（2026-10-24）======


def _ns_manager(agent_id: Optional[str]):
    return get_memory_manager(agent_id=agent_id or "default").namespace_manager


@router.get("/memory/namespaces")
async def list_namespaces(agent_id: Optional[str] = None):
    """项目注册表 + 启用状态。namespaces 未启用（无 REGISTRY.json）时 active=false，
    前端据此提示先跑迁移/创建首个项目。"""
    manager = _ns_manager(agent_id)
    return {
        "active": manager.is_active(),
        "namespaces": manager.list_namespaces(),
        "stats": manager.stats(),
    }


@router.post("/memory/namespaces")
async def create_namespace(request: NamespaceCreateRequest):
    """注册新项目命名空间。首个项目创建时自动落盘 REGISTRY.json（启用 v5 模式）。"""
    if not request.name.strip():
        raise HTTPException(status_code=400, detail="项目名不能为空")
    manager = _ns_manager(request.agent_id)
    entry = manager.create_namespace(
        name=request.name,
        aliases=request.aliases,
        workspace_path=request.workspace_path,
    )
    invalidate_session_context_snapshot(agent_id=request.agent_id or "default")
    return {"status": "success", "namespace": entry, "active": manager.is_active()}


@router.put("/memory/namespaces/{ns_id}")
async def update_namespace(ns_id: str, request: NamespaceUpdateRequest):
    """更新项目元数据（名称/别名/工作区锚/一行摘要/归档状态）。"""
    manager = _ns_manager(request.agent_id)
    entry = manager.update_namespace(
        ns_id,
        name=request.name,
        aliases=request.aliases,
        workspace_path=request.workspace_path,
        summary=request.summary,
        status=request.status,
    )
    if entry is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    invalidate_session_context_snapshot(agent_id=request.agent_id or "default")
    return {"status": "success", "namespace": entry}


@router.delete("/memory/namespaces/{ns_id}")
async def delete_namespace(ns_id: str, agent_id: Optional[str] = None):
    """注销项目：摘注册表 + 数据挪 _archived/ 留底（可手工恢复）。"""
    manager = _ns_manager(agent_id)
    if not manager.delete_namespace(ns_id):
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    invalidate_session_context_snapshot(agent_id=agent_id or "default")
    return {"status": "success", "message": f"项目 {ns_id} 已注销（数据已归档）"}


@router.get("/memory/namespaces/{ns_id}")
async def get_namespace(
    ns_id: str,
    agent_id: Optional[str] = None,
    timeline_limit: int = 50,
    timeline_offset: int = 0,
    q: Optional[str] = None,
    newest_first: bool = False,
):
    """读取项目详情：注册表项 + 状态卡 + timeline（支持分页与搜索）。"""
    manager = _ns_manager(agent_id)
    entry = manager.get_namespace(ns_id)
    if entry is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    card_text = manager.read_card(ns_id)
    card_drift = None
    ws_path = entry.get("workspace_path")
    if ws_path and card_text.strip():
        try:
            from backend.memory_anchor_guard import verify_anchors

            card_p = manager._ns_dir(ns_id) / "FACTS.md"
            mtime = card_p.stat().st_mtime if card_p.exists() else None
            card_drift = verify_anchors(card_text, ws_path, doc_mtime=mtime)
        except Exception:
            card_drift = None
    return {
        "namespace": entry,
        "card": card_text,
        "card_drift": card_drift,
        "topics": manager.list_topics(ns_id),
        "topic_links": manager.get_topic_link_graph(ns_id),
        "timeline": manager.read_timeline(
            ns_id,
            limit=timeline_limit,
            offset=timeline_offset,
            query=q,
            newest_first=newest_first,
        ),
        "timeline_total": manager.count_timeline(ns_id, query=q),
    }


@router.get("/memory/namespaces/{ns_id}/topics/{topic_name}")
async def get_namespace_topic(
    ns_id: str, topic_name: str, agent_id: Optional[str] = None
):
    """读取项目下单个专题树叉正文。"""
    manager = _ns_manager(agent_id)
    entry = manager.get_namespace(ns_id)
    if entry is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    content = manager.read_topic(ns_id, topic_name)
    if not content:
        raise HTTPException(status_code=404, detail=f"专题树叉不存在: {topic_name}")
    drift = None
    ws_path = entry.get("workspace_path")
    if ws_path:
        try:
            from backend.memory_anchor_guard import verify_anchors

            tp = manager._ns_dir(ns_id) / "topics" / f"{topic_name}.md"
            mtime = tp.stat().st_mtime if tp.exists() else None
            drift = verify_anchors(content, ws_path, doc_mtime=mtime)
        except Exception:
            drift = None
    return {"topic": topic_name, "content": content, "drift": drift}


@router.put("/memory/namespaces/{ns_id}/topics/{topic_name}")
async def update_namespace_topic(
    ns_id: str,
    topic_name: str,
    request: MemoryUpdateRequest,
    agent_id: Optional[str] = None,
):
    """创建或覆写项目下单个专题树叉正文。"""
    manager = _ns_manager(agent_id)
    if manager.get_namespace(ns_id) is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    try:
        saved_name = manager.write_topic(ns_id, topic_name, request.content)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    invalidate_session_context_snapshot(agent_id=agent_id or "default")
    return {"status": "success", "ok": True, "topic": saved_name, "topics": manager.list_topics(ns_id)}


@router.delete("/memory/namespaces/{ns_id}/topics/{topic_name}")
async def delete_namespace_topic(
    ns_id: str, topic_name: str, agent_id: Optional[str] = None
):
    """删除项目下单个专题树叉。"""
    manager = _ns_manager(agent_id)
    if manager.get_namespace(ns_id) is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    ok = manager.delete_topic(ns_id, topic_name)
    if not ok:
        raise HTTPException(status_code=404, detail=f"专题树叉不存在: {topic_name}")
    invalidate_session_context_snapshot(agent_id=agent_id or "default")
    return {"status": "success", "ok": True, "topics": manager.list_topics(ns_id)}


@router.post("/memory/namespaces/{ns_id}/topics/merge")
async def merge_namespace_topics(
    ns_id: str,
    request: NamespaceTopicMergeRequest,
    agent_id: Optional[str] = None,
):
    """将源树叉合并或重命名到目标树叉。"""
    manager = _ns_manager(request.agent_id or agent_id)
    if manager.get_namespace(ns_id) is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    try:
        merged_name = manager.merge_topics(
            ns_id,
            request.source_topic,
            request.target_topic,
            merged_content=request.merged_content,
        )
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    invalidate_session_context_snapshot(agent_id=request.agent_id or agent_id or "default")
    return {
        "status": "success",
        "ok": True,
        "target_topic": merged_name,
        "topics": manager.list_topics(ns_id),
    }


@router.put("/memory/namespaces/{ns_id}/card")
async def update_namespace_card(
    ns_id: str, request: MemoryUpdateRequest, agent_id: Optional[str] = None
):
    """覆写项目状态卡（用户在记忆面板手动编辑）。timeline 不受影响，并同步刷新摘要。"""
    from backend.namespace_manager import extract_card_summary

    manager = _ns_manager(agent_id)
    if manager.get_namespace(ns_id) is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")
    manager.write_card(ns_id, request.content)
    summary = extract_card_summary(request.content, max_len=100)
    updated_entry = manager.update_namespace(ns_id, summary=summary) if summary else manager.get_namespace(ns_id)
    invalidate_session_context_snapshot(agent_id=agent_id or "default")
    return {"status": "success", "ok": True, "namespace": updated_entry}


@router.post("/memory/namespaces/{ns_id}/rebuild-card")
async def rebuild_namespace_card(
    ns_id: str,
    request: Optional[NamespaceRebuildRequest] = None,
    agent_id: Optional[str] = None,
):
    """从 timeline.jsonl 重算项目状态卡（物化视图重建）。"""
    from backend.memory_refiner_v2 import MemoryRefinerV2

    aid = (request.agent_id if request else None) or agent_id or "default"
    use_llm = request.use_llm if request is not None else True
    manager = _ns_manager(aid)
    if manager.get_namespace(ns_id) is None:
        raise HTTPException(status_code=404, detail=f"项目命名空间不存在: {ns_id}")

    mm = get_memory_manager(agent_id=aid)
    llm_client = None
    if use_llm:
        try:
            llm_client = get_agent(aid).llm_client
        except Exception:
            llm_client = None
    refiner = MemoryRefinerV2(llm_client, mm)
    card = refiner.rebuild_card_from_timeline(ns_id, use_llm=use_llm)
    invalidate_session_context_snapshot(agent_id=aid)
    return {
        "status": "success",
        "ok": True,
        "card": card,
        "namespace": manager.get_namespace(ns_id),
    }


@router.get("/memory/namespaces-archived")
async def list_archived_namespaces(agent_id: Optional[str] = None):
    """列出 _archived/ 中被注销留底的项目备份（供误删恢复）。"""
    manager = _ns_manager(agent_id)
    return {"archived": manager.list_archived_backups()}


@router.post("/memory/namespaces-archived/{folder_name}/restore")
async def restore_archived_namespace(folder_name: str, agent_id: Optional[str] = None):
    """从 _archived/ 恢复被注销的项目备份。"""
    manager = _ns_manager(agent_id)
    entry = manager.restore_archived_backup(folder_name)
    if entry is None:
        raise HTTPException(status_code=404, detail=f"归档备份不存在: {folder_name}")
    invalidate_session_context_snapshot(agent_id=agent_id or "default")
    return {"status": "success", "ok": True, "namespace": entry}


@router.get("/memory/global")
async def get_global_memory(agent_id: Optional[str] = None):
    """读取全局层（关系里程碑 + 跨项目认知）GLOBAL.md"""
    return {"content": _ns_manager(agent_id).read_global()}


@router.put("/memory/global")
async def update_global_memory(
    request: MemoryUpdateRequest, agent_id: Optional[str] = None
):
    """覆写全局层（用户在记忆面板手动编辑）"""
    aid = agent_id or "default"
    _ns_manager(aid).write_global(request.content)
    invalidate_session_context_snapshot(agent_id=aid)
    return {"status": "success", "ok": True}


# ====== Phase 1 AutoDream 睡眠记忆整合与一键回滚 ======


def _dream_engine(agent_id: Optional[str], *, with_llm: bool = False):
    from backend.memory_dream import MemoryDreamEngine, resolve_dream_llm_client

    aid = agent_id or "default"
    mm = get_memory_manager(agent_id=aid)
    llm_client = None
    if with_llm:
        llm_client, _ = resolve_dream_llm_client(aid)
    return MemoryDreamEngine(mm, llm_client=llm_client, agent_id=aid)


@router.get("/memory/dream/config")
async def get_dream_config_endpoint():
    """读取 AutoDream 全局开关、专用模型与触发门槛配置。"""
    import asyncio
    from backend.memory_dream import load_dream_config

    return await asyncio.to_thread(load_dream_config)


@router.put("/memory/dream/config")
async def update_dream_config_endpoint(request: DreamConfigUpdateRequest):
    """更新并持久化 AutoDream 全局开关、专用模型与触发门槛配置。"""
    import asyncio
    from backend.memory_dream import save_dream_config

    patch = {k: v for k, v in request.model_dump().items() if v is not None}
    return await asyncio.to_thread(save_dream_config, patch)


@router.get("/memory/dream/status")
async def get_dream_status(agent_id: Optional[str] = None):
    """查询 AutoDream 睡眠整合水位、新增会话计数与触发就绪状态。"""
    import asyncio

    engine = _dream_engine(agent_id, with_llm=False)
    return await asyncio.to_thread(engine.get_status)


@router.post("/memory/dream/run")
async def run_memory_dream(
    request: Optional[DreamRunRequest] = None,
    agent_id: Optional[str] = None,
):
    """手动触发或预检（dry_run=true）一轮 AutoDream 睡眠记忆整合。"""
    import asyncio

    aid = (request.agent_id if request else None) or agent_id or "default"
    use_llm = request.use_llm if request is not None else True
    dry_run = request.dry_run if request is not None else False
    force = request.force if request is not None else True
    engine = _dream_engine(aid, with_llm=use_llm and not dry_run)
    return await asyncio.to_thread(engine.run, use_llm=use_llm, dry_run=dry_run, force=force)


@router.get("/memory/dream/history")
async def list_dream_history(agent_id: Optional[str] = None, limit: int = 20):
    """列出历史梦境整理简报及可回滚快照列表。"""
    import asyncio

    engine = _dream_engine(agent_id, with_llm=False)
    return {"history": await asyncio.to_thread(engine.list_history, limit)}


@router.post("/memory/dream/rollback/{dream_id}")
async def rollback_memory_dream(dream_id: str, agent_id: Optional[str] = None):
    """一键将记忆文件原子回滚至指定梦境整理执行前的快照。"""
    import asyncio

    engine = _dream_engine(agent_id, with_llm=False)
    res = await asyncio.to_thread(engine.rollback, dream_id)
    if not res.get("ok"):
        raise HTTPException(status_code=404, detail=res.get("error", "回滚失败"))
    return res


@router.get("/memory/telemetry")
async def get_memory_telemetry_report(agent_id: Optional[str] = None):
    """获取角色记忆系统综合健康遥测（引用率、漂移告警、AutoDream 状态、串行队列与模型治理档位）。"""
    import asyncio

    aid = agent_id or "default"

    def _collect():
        from backend.memory_citations import get_memory_telemetry
        from backend.memory_dream import load_dream_config
        from backend.memory_governance import get_governance_policy
        from backend.memory_refine_queue import get_refine_queue

        model_id = None
        try:
            from backend.llm_call_config import resolve_call_model_config

            model_id = resolve_call_model_config(agent_id=aid).model
        except Exception:
            try:
                model_id = getattr(get_agent(aid).llm_client, "model", None)
            except Exception:
                model_id = None
        policy = get_governance_policy(model_id)
        dream_status = _dream_engine(aid, with_llm=False).get_status()
        dream_config = load_dream_config()
        telemetry = get_memory_telemetry(aid).summary()
        try:
            queue_stats = get_refine_queue().stats()
        except Exception:
            queue_stats = {}
        return {
            "agent_id": aid,
            "telemetry": telemetry,
            "dream": dream_status,
            "dream_config": dream_config,
            "refine_queue": queue_stats,
            "governance": {
                "model": model_id,
                "tier": policy.tier,
                "topics_soft_limit": policy.topics_soft_limit,
                "allow_wiki_linking": policy.allow_wiki_linking,
                "prompt_style": policy.prompt_style,
            },
        }

    return await asyncio.to_thread(_collect)


# ====== 第一人称伙伴印象记忆（Peer Memory）======


@router.get("/memory/peers")
async def get_peer_impressions(agent_id: Optional[str] = None, include_strangers: bool = True):
    """获取当前角色视角下的所有伙伴印象卡（已结识在前，陌生伙伴在后）。"""
    import asyncio
    from backend.peer_impressions import list_peer_impressions

    aid = agent_id or "default"
    items = await asyncio.to_thread(
        list_peer_impressions, aid, include_strangers=include_strangers
    )
    known_count = sum(1 for item in items if item.get("stage") != "stranger")
    return {
        "agent_id": aid,
        "known_count": known_count,
        "total_count": len(items),
        "peers": items,
    }


@router.put("/memory/peers/{peer_id}")
async def update_peer_impression(
    peer_id: str,
    body: PeerImpressionUpdateRequest,
    agent_id: Optional[str] = None,
):
    """手动编辑某位伙伴的初始设定、第一人称印象或特点标签。"""
    import asyncio
    from backend.peer_impressions import upsert_peer_impression

    aid = agent_id or "default"
    try:
        card = await asyncio.to_thread(
            upsert_peer_impression,
            aid,
            peer_id,
            peer_name=body.peer_name or "",
            impression=body.impression,
            initial_note=body.initial_note,
            strengths=body.strengths,
            anchor_note=body.anchor_note,
            anchor_topic=body.anchor_topic,
            stage_override=body.stage_override,
            clear_stage_override=body.clear_stage_override,
            updated_by="user",
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"ok": True, "peer": card}


@router.delete("/memory/peers/{peer_id}")
async def delete_peer_impression(peer_id: str, agent_id: Optional[str] = None):
    """重置对某位伙伴的印象（回到陌生状态）。"""
    import asyncio
    from backend.peer_impressions import reset_peer_impression

    aid = agent_id or "default"
    removed = await asyncio.to_thread(reset_peer_impression, aid, peer_id)
    return {"ok": True, "removed": removed, "peer_id": peer_id}


# ====== 结构化行为准则与错题本（Reflection Lessons v2）======


@router.get("/memory/reflections/lessons")
async def get_reflection_lessons(agent_id: Optional[str] = None):
    """获取当前角色的结构化行为准则列表，以及可能存在的旧版 REFLECTIONS.md 遗留内容。"""
    import asyncio
    from backend.reflection_lessons import MAX_LESSONS, list_lessons

    aid = agent_id or "default"
    lessons, legacy_markdown = await asyncio.to_thread(list_lessons, aid)
    return {
        "agent_id": aid,
        "total": len(lessons),
        "max_lessons": MAX_LESSONS,
        "lessons": lessons,
        "legacy_markdown": legacy_markdown,
    }


@router.post("/memory/reflections/lessons")
async def create_reflection_lesson(
    body: ReflectionLessonCreateRequest,
    agent_id: Optional[str] = None,
):
    """新增或合并精修一条行为准则。"""
    import asyncio
    from backend.reflection_lessons import upsert_lesson

    aid = agent_id or "default"
    try:
        return await asyncio.to_thread(
            upsert_lesson,
            aid,
            trigger=body.trigger,
            rule=body.rule,
            category=body.category,
            evidence=body.evidence,
            lesson_id=body.lesson_id,
            pinned=body.pinned,
            source="user",
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/memory/reflections/lessons/{lesson_id}")
async def update_reflection_lesson(
    lesson_id: str,
    body: ReflectionLessonUpdateRequest,
    agent_id: Optional[str] = None,
):
    """编辑或置顶/取消置顶一条行为准则。"""
    import asyncio
    from backend.reflection_lessons import update_lesson

    aid = agent_id or "default"
    try:
        updated = await asyncio.to_thread(
            update_lesson,
            aid,
            lesson_id,
            trigger=body.trigger,
            rule=body.rule,
            category=body.category,
            evidence=body.evidence,
            pinned=body.pinned,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if updated is None:
        raise HTTPException(status_code=404, detail="行为准则不存在")
    return {"ok": True, "lesson": updated}


@router.delete("/memory/reflections/lessons/{lesson_id}")
async def delete_reflection_lesson(lesson_id: str, agent_id: Optional[str] = None):
    """删除一条行为准则。"""
    import asyncio
    from backend.reflection_lessons import delete_lesson

    aid = agent_id or "default"
    removed = await asyncio.to_thread(delete_lesson, aid, lesson_id)
    if not removed:
        raise HTTPException(status_code=404, detail="行为准则不存在")
    return {"ok": True, "deleted_id": lesson_id}


@router.post("/memory/reflections/clear-legacy")
async def clear_legacy_reflections_endpoint(agent_id: Optional[str] = None):
    """一键清空旧版流水账 REFLECTIONS.md（若已有 v2 结构化准则则保持同步投影）。"""
    import asyncio
    from backend.reflection_lessons import clear_legacy_reflections

    aid = agent_id or "default"
    await asyncio.to_thread(clear_legacy_reflections, aid)
    return {"ok": True}
