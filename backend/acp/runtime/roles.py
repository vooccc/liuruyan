"""ACP 原生角色的持久化 CRUD 与唯一聊天分流入口。

设计原则：
- ACP 角色就是柳如烟标准 `agents/<agent_id>/meta.json` 角色，唯一区别是带有
  `runtime: {"type": "acp", "engine": "...", ...}` 字段。
- 这样侧边栏、新建会话、议事厅选人、单聊转议事厅、会话列表、Transcript 持久化全部天然兼容，
  不需要维护第二套角色表。
- 严格不向 ACP 角色目录写入 SOUL.md / GENOME.md / PERSONALITY.md / EMOTION.json 冗余人设文件。
- 对外提供 `get_chat_agent(agent_id)` 作为单聊与议事厅的唯一分流入口；普通 `get_agent()` 保持不动，
  避免记忆提炼/梦境等后台模块误调用 `.llm_client`。
"""

from __future__ import annotations

import json
import logging
import re
import time
import uuid
from typing import Any, Dict, List, Optional

from .accounts import DEFAULT_ACCOUNT_ID, get_account_profile, normalize_account_id
from .engines import get_engine_spec

logger = logging.getLogger(__name__)

VALID_PERMISSION_MODES = frozenset({"readonly", "confirm", "auto"})

# 常用工作职责快捷模板（类似 Antumi 的角色职责短简报，纯可选、不改写官方系统提示词）
ROLE_INSTRUCTION_PRESETS: List[Dict[str, str]] = [
    {
        "id": "pure",
        "label": "纯原生（零附加）",
        "instructions": "",
    },
    {
        "id": "architect",
        "label": "架构与方案评审",
        "instructions": "你负责架构评审与技术方案拆解。优先识别隐藏风险、边界条件与耦合问题，给出利弊对比和可落地步骤，结论先行。",
    },
    {
        "id": "coder",
        "label": "全栈工程实现",
        "instructions": "你负责高质量代码实现。先阅读相关上下文再动手，保持低耦合、遵循仓库既有规范，改动后主动运行必要检查并如实汇报结果。",
    },
    {
        "id": "reviewer",
        "label": "严格代码审校",
        "instructions": "你负责严格的代码审查（Code Review）。聚焦正确性、并发安全、边界异常处理与潜在回归，按严重程度分级列出问题与精确修改建议。",
    },
    {
        "id": "tester",
        "label": "测试与排障专家",
        "instructions": "你负责定位根因、复现问题与补全自动化测试。先基于代码与日志定位真实根因，再提供最小化修复与高覆盖率回归测试。",
    },
]


def is_acp_role_meta(meta: Optional[Dict[str, Any]]) -> bool:
    if not isinstance(meta, dict):
        return False
    rt = meta.get("runtime")
    return isinstance(rt, dict) and rt.get("type") == "acp" and bool(rt.get("engine"))


def get_acp_role_meta(agent_id: str) -> Optional[Dict[str, Any]]:
    if not agent_id:
        return None
    from backend.agent_config import get_agent_manager
    meta = get_agent_manager().get_agent(agent_id)
    return meta if is_acp_role_meta(meta) else None


def is_acp_agent(agent_id: Optional[str]) -> bool:
    if not agent_id:
        return False
    return get_acp_role_meta(agent_id) is not None


def list_acp_roles() -> List[Dict[str, Any]]:
    """列出所有 ACP 角色元数据（按 order 排序）。"""
    from backend.agent_config import get_agent_manager
    all_agents = get_agent_manager().list_agents()
    return [a for a in all_agents if is_acp_role_meta(a)]


def _normalize_runtime_patch(
    engine_id: str,
    raw: Dict[str, Any],
    existing_rt: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    base = dict(existing_rt or {})
    rt: Dict[str, Any] = {
        "type": "acp",
        "engine": engine_id,
        "account_id": base.get("account_id") or None,
        "model": base.get("model"),
        "thought_level": base.get("thought_level"),
        "permission_mode": base.get("permission_mode"),
        "instructions": base.get("instructions") or "",
        "include_default_customizations": bool(base.get("include_default_customizations", False)),
    }

    if "account_id" in raw:
        acc_norm = normalize_account_id(raw.get("account_id"))
        if acc_norm == DEFAULT_ACCOUNT_ID:
            rt["account_id"] = None
        else:
            if get_account_profile(engine_id, acc_norm) is None:
                raise ValueError(f"引擎 `{engine_id}` 下不存在账号 `{acc_norm}`")
            rt["account_id"] = acc_norm
    elif existing_rt and existing_rt.get("engine") != engine_id:
        # 切换引擎时清空旧引擎的账号绑定
        rt["account_id"] = None

    if "model" in raw:
        v = raw.get("model")
        rt["model"] = str(v).strip() if isinstance(v, str) and v.strip() else None
    if "thought_level" in raw:
        v = raw.get("thought_level")
        rt["thought_level"] = str(v).strip() if isinstance(v, str) and v.strip() else None
    if "permission_mode" in raw:
        v = raw.get("permission_mode")
        if isinstance(v, str) and v.strip().lower() in VALID_PERMISSION_MODES:
            rt["permission_mode"] = v.strip().lower()
        else:
            rt["permission_mode"] = None
    if "instructions" in raw:
        v = raw.get("instructions")
        rt["instructions"] = str(v).strip() if isinstance(v, str) else ""
    if "include_default_customizations" in raw:
        rt["include_default_customizations"] = bool(raw.get("include_default_customizations"))

    return rt


def create_acp_role(
    *,
    engine: str,
    name: Optional[str] = None,
    description: Optional[str] = None,
    avatar: Optional[str] = None,
    account_id: Optional[str] = None,
    model: Optional[str] = None,
    thought_level: Optional[str] = None,
    permission_mode: Optional[str] = None,
    instructions: str = "",
    include_default_customizations: bool = False,
    agent_id: Optional[str] = None,
) -> Dict[str, Any]:
    """创建一个新的 ACP 工作角色（支持同一引擎创建多个不同职责的角色）。"""
    spec = get_engine_spec(engine)
    if spec is None:
        raise ValueError(f"未知的 ACP 引擎: {engine}")

    from backend.agent_config import get_agent_manager
    mgr = get_agent_manager()

    if agent_id:
        clean_id = re.sub(r"[^a-zA-Z0-9_-]+", "_", agent_id.strip()).strip("_")
        if not clean_id:
            raise ValueError("角色 ID 不合法")
        aid = clean_id
    else:
        slug = re.sub(r"[^a-z0-9]+", "", engine.lower())[:12] or "acp"
        aid = f"acp_{slug}_{uuid.uuid4().hex[:6]}"

    existing = mgr.get_agent(aid)
    if existing is not None:
        raise ValueError(f"角色 ID '{aid}' 已存在")

    # 同引擎若已有同名角色，自动给出区分名称
    existing_roles = list_acp_roles()
    same_engine_count = sum(1 for r in existing_roles if (r.get("runtime") or {}).get("engine") == engine)
    final_name = (name or "").strip() or (
        spec.name if same_engine_count == 0 else f"{spec.name} #{same_engine_count + 1}"
    )
    final_avatar = (avatar or "").strip() or spec.default_avatar
    final_desc = (description or "").strip() or spec.tagline

    rt = _normalize_runtime_patch(
        engine,
        {
            "account_id": account_id,
            "model": model,
            "thought_level": thought_level,
            "permission_mode": permission_mode,
            "instructions": instructions,
            "include_default_customizations": include_default_customizations,
        },
    )

    config = mgr._get_config(aid)
    config.agent_dir.mkdir(parents=True, exist_ok=True)
    meta: Dict[str, Any] = {
        "id": aid,
        "name": final_name,
        "description": final_desc,
        "avatar": final_avatar,
        "order": 80 + len(existing_roles),
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "runtime": rt,
    }
    config.save_meta(meta)
    logger.info("[ACP-ROLE] created id=%s engine=%s name=%s", aid, engine, final_name)
    return mgr.get_agent(aid) or meta


def update_acp_role(agent_id: str, updates: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """更新 ACP 角色的名称、头像、描述及 runtime 参数（模型/思考深度/职责说明等）。"""
    from backend.agent_config import get_agent_manager

    mgr = get_agent_manager()
    config = mgr._get_config(agent_id)
    if not config.agent_dir.exists():
        return None
    meta = config.load_meta()
    if not is_acp_role_meta(meta):
        raise ValueError(f"角色 '{agent_id}' 不是 ACP 角色")

    existing_rt = meta.get("runtime") or {}
    next_engine = str(updates.get("engine") or existing_rt.get("engine") or "").strip()
    if not get_engine_spec(next_engine):
        raise ValueError(f"未知的 ACP 引擎: {next_engine}")

    if "name" in updates and isinstance(updates["name"], str) and updates["name"].strip():
        meta["name"] = updates["name"].strip()
    if "description" in updates and isinstance(updates["description"], str):
        meta["description"] = updates["description"].strip()
    if "avatar" in updates and isinstance(updates["avatar"], str) and updates["avatar"].strip():
        meta["avatar"] = updates["avatar"].strip()

    rt_patch = dict(updates.get("runtime") or {}) if isinstance(updates.get("runtime"), dict) else {}
    for flat_key in (
        "account_id",
        "model",
        "thought_level",
        "permission_mode",
        "instructions",
        "include_default_customizations",
    ):
        if flat_key in updates and flat_key not in rt_patch:
            rt_patch[flat_key] = updates[flat_key]

    meta["runtime"] = _normalize_runtime_patch(next_engine, rt_patch, existing_rt=existing_rt)
    config.save_meta(meta)
    logger.info("[ACP-ROLE] updated id=%s engine=%s", agent_id, next_engine)
    return mgr.get_agent(agent_id) or meta


async def delete_acp_role(agent_id: str) -> bool:
    """删除 ACP 角色并回收其在途会话。"""
    from backend.agent_config import get_agent_manager
    from .pool import get_acp_host_pool

    meta = get_acp_role_meta(agent_id)
    if meta is None:
        return False
    await get_acp_host_pool().release_agent(agent_id)
    return bool(get_agent_manager().delete_agent(agent_id))


def reset_roles_for_deleted_account(engine_id: str, account_id: str) -> int:
    """删除隔离账号时，自动将绑定该账号的角色回落到本机默认账号，避免孤立引用。"""
    norm = normalize_account_id(account_id)
    if norm == DEFAULT_ACCOUNT_ID:
        return 0
    changed = 0
    for role in list_acp_roles():
        rt = role.get("runtime") or {}
        if rt.get("engine") == engine_id and normalize_account_id(rt.get("account_id")) == norm:
            update_acp_role(str(role["id"]), {"account_id": None})
            changed += 1
    return changed


def set_acp_role_active_model(
    agent_id: str,
    model: Optional[str],
    thought_level: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """快捷更新 ACP 角色的默认模型（供单聊/议事厅模型切换器调用）。"""
    patch: Dict[str, Any] = {"model": model}
    if thought_level is not None:
        patch["thought_level"] = thought_level
    return update_acp_role(agent_id, patch)


def get_chat_agent(agent_id: Optional[str] = None, config_dir: Optional[str] = None) -> Any:
    """单聊与议事厅的唯一角色解析入口。

    - 若 `agent_id` 是 ACP 角色：返回轻量 `AcpRoleAgent`
    - 否则：原样返回 `backend.agent.get_agent(agent_id, config_dir)`
    """
    aid = agent_id or "default"
    meta = get_acp_role_meta(aid)
    if meta is not None:
        from .runner import AcpRoleAgent
        return AcpRoleAgent(agent_id=aid, meta=meta)
    from backend.agent import get_agent
    return get_agent(agent_id=aid, config_dir=config_dir)
