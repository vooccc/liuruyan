"""场景编排 API（/social/scenes*，Phase 3.3）。

从 main.py 拆出（路由瘦身），路径与行为保持完全一致。
依赖均可直接 import，不反向依赖 main.py：
- get_orchestrator / VALID_SCENE_TYPES / SCENE_TYPE_LABELS / END_RESOLVED（backend.orchestrator）
- get_agent_manager（backend.agent_config）/ get_session_manager（backend.session）

不含 /social/collab-chat（SSE 协作对话流，深度耦合 chat 流式与多角色编排，
仍留在 main.py）。

端点：场景创建/列表/详情/推进/解决/取消/召唤。
"""
from __future__ import annotations

import inspect
import logging
from typing import Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.agent_config import get_agent_manager
from backend.memory_manager import get_memory_manager
from backend.orchestrator import (
    END_RESOLVED, SCENE_TYPE_LABELS, VALID_SCENE_TYPES, get_orchestrator,
)
from backend.session import get_session_manager
from backend.social_service import (
    notify_session_end_for_participants as _notify_session_end_for_participants,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["social-scenes"])


class SceneCreateRequest(BaseModel):
    scene_type: str                         # 场景类型
    participants: List[str]                 # 参与角色
    trigger: str = ""                       # 触发描述
    shared_context: Optional[Dict] = None   # 场景上下文
    linked_task_id: Optional[str] = None    # 关联任务
    ttl: int = 12                           # 最大轮数
    force: bool = False                     # 跳过冷却检查
    title: Optional[str] = None             # 可选自定义议题标题（如单聊带入的评审议题）
    workspace_path: Optional[str] = None    # 可选继承的工作区目录
    source_session_id: Optional[str] = None # 可选来源单聊 session_id（支持议事厅拍板后回原单聊）
    source_agent_id: Optional[str] = None   # 可选来源单聊主角色 agent_id
    source_session_title: Optional[str] = None  # 可选来源单聊标题
    playbook_id: Optional[str] = None       # 可选生产力议事剧本 ID（如 arch_review / red_blue / model_arena / brainstorm）
    playbook_label: Optional[str] = None    # 可选生产力议事剧本显示名
    playbook_instruction: Optional[str] = None  # 可选剧本全局规则指令
    role_assignments: Optional[Dict[str, Dict[str, str]]] = None  # 可选每角色专属分工视角 {agent_id: {role, instruction}}
    game_type: Optional[str] = None         # 可选趣味游戏类型（如 undercover）
    game_config: Optional[Dict] = None      # 可选游戏初始配置（如 human_mode / undercover_count / custom_words）


class SceneRolesUpdateRequest(BaseModel):
    role_assignments: Dict[str, Dict[str, str]] = {}


class SceneWorktreeStatusUpdateRequest(BaseModel):
    parallel_group_id: str
    agent_id: str
    status: str  # active | merged | removed


class SceneAdvanceRequest(BaseModel):
    speaker_response: Optional[str] = None  # 发言者回复内容


@router.post("/social/scenes")
async def create_scene(body: SceneCreateRequest):
    """创建叙事场景

    同时立即创建对应的 collab session（collab_type='scene'），保证场景一被创建
    就在 listSessions() 中可见 —— 否则前端议事厅侧栏看不到这个场景，直到用户
    在 collab-chat 流里发出第一条消息为止。
    """
    if body.scene_type not in VALID_SCENE_TYPES:
        raise HTTPException(status_code=400, detail=f"无效场景类型: {body.scene_type}，可选: {', '.join(VALID_SCENE_TYPES)}")

    merged_shared_context = dict(body.shared_context or {})
    if body.source_session_id:
        merged_shared_context["source_session_id"] = body.source_session_id
    if body.source_agent_id:
        merged_shared_context["source_agent_id"] = body.source_agent_id
    if body.source_session_title:
        merged_shared_context["source_session_title"] = body.source_session_title
    if body.playbook_id and body.playbook_id.strip():
        merged_shared_context["playbook_id"] = body.playbook_id.strip()
    if body.playbook_label and body.playbook_label.strip():
        merged_shared_context["playbook_label"] = body.playbook_label.strip()
    if body.playbook_instruction and body.playbook_instruction.strip():
        merged_shared_context["playbook_instruction"] = body.playbook_instruction.strip()
    if body.game_type and body.game_type.strip():
        merged_shared_context["game_type"] = body.game_type.strip()
    if isinstance(body.game_config, dict) and body.game_config:
        merged_shared_context["game_config"] = dict(body.game_config)
    if isinstance(body.role_assignments, dict) and body.role_assignments:
        cleaned_roles: Dict[str, Dict[str, str]] = {}
        for aid, spec in body.role_assignments.items():
            if not isinstance(aid, str) or not aid.strip() or not isinstance(spec, dict):
                continue
            r_label = str(spec.get("role") or "").strip()
            r_inst = str(spec.get("instruction") or "").strip()
            if r_label or r_inst:
                cleaned_roles[aid.strip()] = {"role": r_label, "instruction": r_inst}
        if cleaned_roles:
            merged_shared_context["role_assignments"] = cleaned_roles

    orch = get_orchestrator()
    scene, reason = orch.create_scene(
        scene_type=body.scene_type,
        participants=body.participants,
        trigger=body.trigger,
        shared_context=merged_shared_context,
        linked_task_id=body.linked_task_id,
        ttl=body.ttl,
        force=body.force,
    )
    if not scene:
        raise HTTPException(status_code=409, detail=reason)

    # 立即建对应 session（collab-chat 懒创建分支会因 metadata.scene_id 已有匹配 session 而复用）
    session_id = None
    try:
        agent_mgr = get_agent_manager()
        session_mgr = get_session_manager()
        participant_names = []
        for pid in scene.participants:
            info = agent_mgr.get_agent(pid)
            participant_names.append(info.get("name", pid) if info else pid)
        # 标题优先使用传入的议题名，否则回退参与者列表
        _ = SCENE_TYPE_LABELS  # 保留 import 以防其它路径仍依赖
        custom_title = (body.title or "").strip()
        title = custom_title or ('、'.join(participant_names) if participant_names else "协作")
        extra_meta = {}
        if body.source_session_id:
            extra_meta["source_session_id"] = body.source_session_id
        if body.source_agent_id:
            extra_meta["source_agent_id"] = body.source_agent_id
        if body.source_session_title:
            extra_meta["source_session_title"] = body.source_session_title
        if body.playbook_id and body.playbook_id.strip():
            extra_meta["playbook_id"] = body.playbook_id.strip()
        if body.playbook_label and body.playbook_label.strip():
            extra_meta["playbook_label"] = body.playbook_label.strip()
        if body.game_type and body.game_type.strip():
            extra_meta["game_type"] = body.game_type.strip()
        if isinstance(body.game_config, dict) and body.game_config:
            extra_meta["game_config"] = dict(body.game_config)
        session = await session_mgr.create_session(
            agent_id=scene.participants[0] if scene.participants else "default",
            title=title,
            model=None,
            collab_type="scene",
            scene_id=scene.id,
            scene_type=scene.scene_type,
            participants=list(scene.participants or []),
            metadata=extra_meta or None,
        )
        if body.workspace_path and body.workspace_path.strip() and hasattr(session, "set_workspace_path"):
            try:
                session.set_workspace_path(body.workspace_path.strip())
            except Exception as ws_exc:
                logger.warning("[create_scene] bind workspace_path failed: %s", ws_exc)
        session_id = session.id
    except Exception as exc:
        # session 建失败不影响场景创建本身；collab-chat 懒创建仍可作为 fallback
        logger.warning("[create_scene] failed to create companion session: %s", exc)

    scene_payload = scene.to_dict()
    if body.title and body.title.strip():
        scene_payload["title"] = body.title.strip()
    return {"status": "created", "scene": scene_payload, "session_id": session_id}


@router.get("/social/scenes/active")
async def get_active_scenes():
    """获取活跃场景列表"""
    orch = get_orchestrator()
    scenes = orch.get_active_scenes()
    return {"scenes": [s.to_dict() for s in scenes], "count": len(scenes)}


@router.get("/social/scenes/{scene_id}")
async def get_scene_detail(scene_id: str):
    """获取场景详情"""
    orch = get_orchestrator()
    scene = orch.get_scene(scene_id)
    if not scene:
        raise HTTPException(status_code=404, detail="场景不存在")
    return {"scene": scene.to_dict()}


@router.put("/social/scenes/{scene_id}/advance")
async def advance_scene(scene_id: str, body: SceneAdvanceRequest):
    """推进场景（下一轮）"""
    orch = get_orchestrator()
    scene, reason = orch.advance_scene(scene_id, body.speaker_response)
    if not scene:
        raise HTTPException(status_code=400, detail=reason)
    return {"status": "advanced", "scene": scene.to_dict()}


def _find_companion_collab_session(scene_id: str):
    session_mgr = get_session_manager()
    sessions_map = getattr(session_mgr, "_sessions", None) or {}
    for sess in list(sessions_map.values()):
        meta = getattr(sess, "metadata", None) or {}
        if meta.get("collab_type") == "scene" and meta.get("scene_id") == scene_id:
            return sess
    return None


@router.put("/social/scenes/{scene_id}/resolve")
async def resolve_scene(scene_id: str, body: Optional[Dict] = None):
    """解决场景（同步为关联协作会话的所有参与角色触发记忆收尾）"""
    end_condition = (body or {}).get("end_condition", END_RESOLVED)
    orch = get_orchestrator()
    scene, reason = orch.resolve_scene(scene_id, end_condition)
    if not scene:
        raise HTTPException(status_code=400, detail=reason)
    companion = _find_companion_collab_session(scene_id)
    if companion is not None:
        _notify_session_end_for_participants(
            companion,
            extra_participants=scene.participants,
            memory_manager_factory=get_memory_manager,
        )
    return {"status": "resolved", "scene": scene.to_dict()}


@router.delete("/social/scenes/{scene_id}")
async def cancel_scene(scene_id: str):
    """取消场景（同步为关联协作会话的所有参与角色触发记忆收尾）"""
    orch = get_orchestrator()
    scene, reason = orch.cancel_scene(scene_id)
    if not scene:
        raise HTTPException(status_code=400, detail=reason)
    companion = _find_companion_collab_session(scene_id)
    if companion is not None:
        _notify_session_end_for_participants(
            companion,
            extra_participants=scene.participants,
            memory_manager_factory=get_memory_manager,
        )
    return {"status": "cancelled", "scene": scene.to_dict()}


@router.post("/social/scenes/{scene_id}/summon")
async def summon_to_scene(scene_id: str, body: dict):
    """召唤角色加入场景（同步更新关联协作会话 metadata.participants）"""
    agent_id = (body.get("agent_id") or "").strip() if isinstance(body, dict) else ""
    if not agent_id:
        raise HTTPException(status_code=400, detail="缺少 agent_id")

    agent_mgr = get_agent_manager()
    if not agent_mgr.get_agent(agent_id):
        raise HTTPException(status_code=404, detail=f"角色 {agent_id} 不存在")

    orch = get_orchestrator()
    existing_scene = orch.get_scene(scene_id)
    already_in = bool(existing_scene and agent_id in (existing_scene.participants or []))
    scene, reason = orch.add_participant(scene_id, agent_id)
    if not scene:
        raise HTTPException(status_code=400, detail=reason)

    session_mgr = get_session_manager()
    load_all = getattr(session_mgr, "_load_all_sessions", None)
    if callable(load_all):
        maybe_coro = load_all()
        if inspect.isawaitable(maybe_coro):
            await maybe_coro

    companion = _find_companion_collab_session(scene_id)
    if companion is not None and isinstance(getattr(companion, "metadata", None), dict):
        companion.metadata["participants"] = list(scene.participants)
        if hasattr(companion, "save_meta"):
            try:
                companion.save_meta()
            except Exception as exc:
                logger.warning("[summon_to_scene] sync companion session meta failed: %s", exc)
    return {"status": "joined", "already_in": already_in, "scene": scene.to_dict()}


@router.put("/social/scenes/{scene_id}/roles")
async def update_scene_roles(scene_id: str, body: SceneRolesUpdateRequest):
    """会中更新或调整议事厅各角色的差异化视角分工。"""
    orch = get_orchestrator()
    scene, reason = orch.update_role_assignments(scene_id, body.role_assignments)
    if not scene:
        raise HTTPException(status_code=400, detail=reason)
    return {"status": "updated", "scene": scene.to_dict()}


@router.patch("/social/scenes/{scene_id}/worktrees")
async def update_scene_worktree_status(scene_id: str, body: SceneWorktreeStatusUpdateRequest):
    """同步更新场景中某泳道 Git Worktree 的合并/清理状态（持久化到 shared_context）。"""
    orch = get_orchestrator()
    scene, reason = orch.update_lane_worktree_status(
        scene_id,
        body.parallel_group_id,
        body.agent_id,
        body.status,
    )
    if not scene:
        raise HTTPException(status_code=400, detail=reason)
    return {"status": "updated", "scene": scene.to_dict()}
