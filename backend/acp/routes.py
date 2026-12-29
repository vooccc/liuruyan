"""ACP 原生角色与引擎管理路由。

设计理念：
- 完全独立于「模型服务」与「算力账号」，走官方未修改 CLI 的原生 ACP 协议与本机登录态。
- 支持四大内置引擎（Antigravity / Claude Code / Codex / Gemini CLI）及用户自定义引擎。
- 支持同一引擎创建多个工作角色（各自独立名字、头像、默认模型、思考强度、权限档位与可选职责说明）。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from .runtime import (
    DEFAULT_ACCOUNT_ID,
    ROLE_INSTRUCTION_PRESETS,
    clear_account_probe_cache,
    create_account_profile,
    create_acp_role,
    delete_account_profile,
    delete_acp_role,
    delete_custom_engine,
    get_account_profile,
    get_acp_host_pool,
    get_acp_role_meta,
    get_cached_probe,
    get_engine_spec,
    inspect_engine_quick,
    launch_engine_login,
    list_acp_roles,
    list_engine_accounts,
    list_engine_specs,
    normalize_account_id,
    probe_engine,
    reset_roles_for_deleted_account,
    save_custom_engine,
    update_acp_role,
)

from .runtime.engines import ensure_engine_quota_fresh

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/acp", tags=["acp"])


class AcpRoleCreateRequest(BaseModel):
    engine: str = Field(..., description="ACP 引擎 ID，例如 antigravity / claude / codex / gemini")
    name: Optional[str] = None
    description: Optional[str] = None
    avatar: Optional[str] = None
    account_id: Optional[str] = None
    model: Optional[str] = None
    thought_level: Optional[str] = None
    permission_mode: Optional[str] = None  # readonly | confirm | auto | null(跟随会话)
    instructions: str = ""
    include_default_customizations: bool = False


class AcpRoleUpdateRequest(BaseModel):
    engine: Optional[str] = None
    name: Optional[str] = None
    description: Optional[str] = None
    avatar: Optional[str] = None
    account_id: Optional[str] = None
    model: Optional[str] = None
    thought_level: Optional[str] = None
    permission_mode: Optional[str] = None
    instructions: Optional[str] = None
    include_default_customizations: Optional[bool] = None


class AcpAccountCreateRequest(BaseModel):
    label: str = Field(..., min_length=1, max_length=40, description="隔离账号备注名称，如：工作号 / 备用号")


class AcpSteerRequest(BaseModel):
    message: str = Field(..., min_length=1, description="插话引导内容")
    agent_id: Optional[str] = None


class CustomEngineCreateRequest(BaseModel):
    id: str
    name: str
    command: str
    args: List[str] = Field(default_factory=list)
    vendor: str = "Custom"
    tagline: str = "自定义 ACP 引擎"
    description: str = ""
    default_avatar: str = ""
    accent_color: str = "#6366F1"
    login_command: Optional[str] = None
    login_args: List[str] = Field(default_factory=list)
    docs_url: str = "https://agentclientprotocol.com/"


def _serialize_engine_accounts(
    spec,
    roles: List[Dict[str, Any]],
    *,
    install_state: Optional[tuple] = None,
    profiles: Optional[List[Any]] = None,
    account_snaps: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    acc_counts: Dict[str, int] = {}
    for r in roles:
        rt = r.get("runtime") or {}
        if rt.get("engine") == spec.id:
            aid = normalize_account_id(rt.get("account_id"))
            acc_counts[aid] = acc_counts.get(aid, 0) + 1

    rows: List[Dict[str, Any]] = []
    prof_list = profiles if profiles is not None else list_engine_accounts(spec.id)
    for prof in prof_list:
        if account_snaps is not None and prof.id in account_snaps:
            snap = account_snaps[prof.id]
        else:
            snap = inspect_engine_quick(spec, account_id=prof.id, _install_state=install_state)
        item = prof.to_public_dict()
        item["role_count"] = acc_counts.get(prof.id, 0)
        item["status"] = snap.to_dict()
        rows.append(item)
    return rows


def _serialize_engine_row(
    spec,
    snap,
    role_count: int,
    roles: Optional[List[Dict[str, Any]]] = None,
    *,
    profiles: Optional[List[Any]] = None,
    account_snaps: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    row = spec.to_public_dict()
    row["status"] = snap.to_dict()
    row["role_count"] = role_count
    if spec.supports_multi_account:
        install_state = (snap.installed, snap.resolved_command, snap.using_fallback_npx)
        row["accounts"] = _serialize_engine_accounts(
            spec,
            roles if roles is not None else list_acp_roles(),
            install_state=install_state,
            profiles=profiles,
            account_snaps=account_snaps,
        )
    else:
        row["accounts"] = []
    return row


def _collect_acp_engines_snapshot_sync():
    """在工作线程中一次性收集引擎规格、角色列表、多账号档案与快速安装快照，绝不阻塞事件循环。"""
    specs = list_engine_specs()
    roles = list_acp_roles()
    counts: Dict[str, int] = {}
    for r in roles:
        eid = str((r.get("runtime") or {}).get("engine") or "")
        counts[eid] = counts.get(eid, 0) + 1

    snaps_by_engine: Dict[str, Any] = {}
    profiles_by_engine: Dict[str, List[Any]] = {}
    account_snaps_by_engine: Dict[str, Dict[str, Any]] = {}

    for spec in specs:
        default_snap = inspect_engine_quick(spec)
        snaps_by_engine[spec.id] = default_snap
        install_state = (default_snap.installed, default_snap.resolved_command, default_snap.using_fallback_npx)
        if spec.supports_multi_account:
            profs = list_engine_accounts(spec.id)
            profiles_by_engine[spec.id] = profs
            acc_map: Dict[str, Any] = {}
            for prof in profs:
                if prof.is_default:
                    acc_map[prof.id] = default_snap
                else:
                    acc_map[prof.id] = inspect_engine_quick(
                        spec,
                        account_id=prof.id,
                        _install_state=install_state,
                    )
            account_snaps_by_engine[spec.id] = acc_map

    return specs, roles, counts, snaps_by_engine, profiles_by_engine, account_snaps_by_engine


@router.get("/overview")
async def get_acp_overview() -> Dict[str, Any]:
    """一次返回引擎状态（非阻塞快检 + 已有探测缓存）、多账号列表、ACP 角色列表与职责快捷模板。"""
    specs, roles, counts, snaps_by_engine, profiles_by_engine, account_snaps_by_engine = (
        await asyncio.to_thread(_collect_acp_engines_snapshot_sync)
    )

    # 对已就绪且支持官方配额接口的引擎（Antigravity / Codex），若额度为空或超过 5 分钟，后台静默补拉（须在事件循环线程创建 task）
    for spec in specs:
        if spec.id in ("antigravity", "codex"):
            for prof in profiles_by_engine.get(spec.id, ()):
                ensure_engine_quota_fresh(spec.id, prof.id)

    engines = [
        _serialize_engine_row(
            spec,
            snaps_by_engine[spec.id],
            counts.get(spec.id, 0),
            roles=roles,
            profiles=profiles_by_engine.get(spec.id),
            account_snaps=account_snaps_by_engine.get(spec.id),
        )
        for spec in specs
    ]
    return {
        "engines": engines,
        "roles": roles,
        "instruction_presets": ROLE_INSTRUCTION_PRESETS,
    }


@router.get("/engines")
async def list_acp_engines() -> Dict[str, Any]:
    """列出所有内置与自定义 ACP 引擎及当前快检状态。"""
    specs, roles, counts, snaps_by_engine, profiles_by_engine, account_snaps_by_engine = (
        await asyncio.to_thread(_collect_acp_engines_snapshot_sync)
    )
    return {
        "engines": [
            _serialize_engine_row(
                spec,
                snaps_by_engine[spec.id],
                counts.get(spec.id, 0),
                roles=roles,
                profiles=profiles_by_engine.get(spec.id),
                account_snaps=account_snaps_by_engine.get(spec.id),
            )
            for spec in specs
        ]
    }


@router.post("/engines/{engine_id}/probe")
async def probe_acp_engine(
    engine_id: str,
    account_id: Optional[str] = None,
    force_quota: bool = False,
    include_accounts: bool = False,
) -> Dict[str, Any]:
    """对指定引擎（及可选账号）发起无提示词 ACP 握手探测，获取登录态与原生可用模型/思考档位。

    当 `include_accounts=True` 且该引擎支持多账号隔离时，同时并发探测所有已配置账号档案，
    避免重启应用后非默认隔离账号一直停留在「待检测」状态。
    """
    spec = get_engine_spec(engine_id)
    if spec is None:
        raise HTTPException(status_code=404, detail=f"未知 ACP 引擎: {engine_id}")

    if include_accounts and account_id is None and spec.supports_multi_account:
        profiles = list_engine_accounts(engine_id)
        snaps = await asyncio.gather(
            *(probe_engine(engine_id, account_id=p.id, force_quota=force_quota) for p in profiles)
        )
        default_snap = snaps[0]
    else:
        norm_acc = normalize_account_id(account_id)
        if norm_acc != DEFAULT_ACCOUNT_ID and get_account_profile(engine_id, norm_acc) is None:
            raise HTTPException(status_code=404, detail=f"账号不存在: {norm_acc}")
        snap = await probe_engine(engine_id, account_id=norm_acc, force_quota=force_quota)
        default_snap = snap if norm_acc == DEFAULT_ACCOUNT_ID else inspect_engine_quick(spec)

    roles = list_acp_roles()
    role_count = sum(1 for r in roles if (r.get("runtime") or {}).get("engine") == engine_id)
    return _serialize_engine_row(spec, default_snap, role_count, roles=roles)


@router.post("/engines/probe-all")
async def probe_all_installed_engines(force_quota: bool = False) -> Dict[str, Any]:
    """并发探测所有本机已安装的 ACP 引擎（含已配置的多账号隔离档案，未安装项跳过直接返回）。"""
    specs = list_engine_specs()
    roles = list_acp_roles()
    counts: Dict[str, int] = {}
    for r in roles:
        eid = str((r.get("runtime") or {}).get("engine") or "")
        counts[eid] = counts.get(eid, 0) + 1

    async def _one(spec):
        quick = await asyncio.to_thread(inspect_engine_quick, spec)
        if not quick.installed:
            return _serialize_engine_row(spec, quick, counts.get(spec.id, 0), roles=roles)
        if spec.supports_multi_account:
            profiles = list_engine_accounts(spec.id)
            snaps = await asyncio.gather(
                *(probe_engine(spec.id, account_id=p.id, force_quota=force_quota) for p in profiles)
            )
            default_snap = snaps[0]
        else:
            default_snap = await probe_engine(spec.id, force_quota=force_quota)
        return _serialize_engine_row(spec, default_snap, counts.get(spec.id, 0), roles=roles)

    rows = await asyncio.gather(*(_one(s) for s in specs))
    return {"engines": list(rows)}


@router.post("/engines/{engine_id}/login")
async def launch_acp_engine_login(engine_id: str, account_id: Optional[str] = None) -> Dict[str, Any]:
    """在系统原生终端拉起官方 CLI 登录命令（零凭据截获），同时释放该账号旧常驻进程以便切号立即生效。"""
    try:
        res = launch_engine_login(engine_id, account_id=account_id)
        await get_acp_host_pool().release_account(engine_id, normalize_account_id(account_id))
        return res
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"无法拉起终端登录：{exc}") from exc


# ────────────────────────────────────────────────────────────────────
# 多账号隔离档案管理（Antigravity --gemini-dir）
# ────────────────────────────────────────────────────────────────────

@router.post("/engines/{engine_id}/accounts")
async def create_acp_engine_account(engine_id: str, body: AcpAccountCreateRequest) -> Dict[str, Any]:
    """为支持多账号隔离的引擎创建一个独立的官方档案目录。"""
    spec = get_engine_spec(engine_id)
    if spec is None:
        raise HTTPException(status_code=404, detail=f"未知 ACP 引擎: {engine_id}")
    try:
        prof = create_account_profile(engine_id, body.label)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    roles = list_acp_roles()
    role_count = sum(1 for r in roles if (r.get("runtime") or {}).get("engine") == engine_id)
    return {
        "account": prof.to_public_dict(),
        "engine": _serialize_engine_row(spec, inspect_engine_quick(spec), role_count, roles=roles),
    }


@router.delete("/engines/{engine_id}/accounts/{account_id}")
async def delete_acp_engine_account(engine_id: str, account_id: str) -> Dict[str, Any]:
    """删除指定的隔离账号，自动回收其常驻进程并将关联角色回落到本机默认账号。"""
    spec = get_engine_spec(engine_id)
    if spec is None:
        raise HTTPException(status_code=404, detail=f"未知 ACP 引擎: {engine_id}")
    await get_acp_host_pool().release_account(engine_id, account_id)
    clear_account_probe_cache(engine_id, account_id)
    reset_count = reset_roles_for_deleted_account(engine_id, account_id)
    try:
        deleted = delete_account_profile(engine_id, account_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail=f"账号不存在: {account_id}")
    roles = list_acp_roles()
    role_count = sum(1 for r in roles if (r.get("runtime") or {}).get("engine") == engine_id)
    return {
        "deleted": True,
        "account_id": account_id,
        "reset_roles": reset_count,
        "engine": _serialize_engine_row(spec, inspect_engine_quick(spec), role_count, roles=roles),
    }


@router.post("/engines/{engine_id}/accounts/{account_id}/probe")
async def probe_acp_engine_account(
    engine_id: str,
    account_id: str,
    force_quota: bool = False,
) -> Dict[str, Any]:
    """探测指定隔离账号的登录态、套餐与剩余额度。"""
    spec = get_engine_spec(engine_id)
    if spec is None:
        raise HTTPException(status_code=404, detail=f"未知 ACP 引擎: {engine_id}")
    norm_acc = normalize_account_id(account_id)
    if norm_acc != DEFAULT_ACCOUNT_ID and get_account_profile(engine_id, norm_acc) is None:
        raise HTTPException(status_code=404, detail=f"账号不存在: {norm_acc}")

    snap = await probe_engine(engine_id, account_id=norm_acc, force_quota=force_quota)
    roles = list_acp_roles()
    role_count = sum(1 for r in roles if (r.get("runtime") or {}).get("engine") == engine_id)
    default_snap = snap if norm_acc == DEFAULT_ACCOUNT_ID else inspect_engine_quick(spec)
    return {
        "account_id": norm_acc,
        "status": snap.to_dict(),
        "engine": _serialize_engine_row(spec, default_snap, role_count, roles=roles),
    }


@router.post("/engines/{engine_id}/accounts/{account_id}/login")
async def launch_acp_account_login(engine_id: str, account_id: str) -> Dict[str, Any]:
    """在系统独立终端为指定隔离账号拉起官方登录命令（零凭据截获），并释放该账号旧常驻进程。"""
    try:
        res = launch_engine_login(engine_id, account_id=account_id)
        await get_acp_host_pool().release_account(engine_id, normalize_account_id(account_id))
        return res
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"无法拉起终端登录：{exc}") from exc


@router.post("/custom-engines")
async def add_custom_acp_engine(body: CustomEngineCreateRequest) -> Dict[str, Any]:
    try:
        spec = save_custom_engine(body.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    snap = inspect_engine_quick(spec)
    return _serialize_engine_row(spec, snap, 0, roles=[])


@router.delete("/custom-engines/{engine_id}")
async def remove_custom_acp_engine(engine_id: str) -> Dict[str, Any]:
    try:
        deleted = delete_custom_engine(engine_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail=f"自定义引擎不存在: {engine_id}")
    return {"deleted": True, "engine_id": engine_id}


# ────────────────────────────────────────────────────────────────────
# ACP 角色 CRUD 与实时原生模型/思考选项
# ────────────────────────────────────────────────────────────────────

@router.get("/roles")
async def list_acp_roles_route() -> Dict[str, Any]:
    return {"roles": list_acp_roles()}


@router.post("/roles")
async def create_acp_role_route(body: AcpRoleCreateRequest) -> Dict[str, Any]:
    try:
        role = create_acp_role(
            engine=body.engine,
            name=body.name,
            description=body.description,
            avatar=body.avatar,
            account_id=body.account_id,
            model=body.model,
            thought_level=body.thought_level,
            permission_mode=body.permission_mode,
            instructions=body.instructions,
            include_default_customizations=body.include_default_customizations,
        )
        return {"role": role}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.put("/roles/{agent_id}")
async def update_acp_role_route(agent_id: str, body: AcpRoleUpdateRequest) -> Dict[str, Any]:
    payload = body.model_dump(exclude_unset=True)
    try:
        role = update_acp_role(agent_id, payload)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if role is None:
        raise HTTPException(status_code=404, detail=f"ACP 角色不存在: {agent_id}")
    return {"role": role}


@router.delete("/roles/{agent_id}")
async def delete_acp_role_route(agent_id: str) -> Dict[str, Any]:
    ok = await delete_acp_role(agent_id)
    if not ok:
        raise HTTPException(status_code=404, detail=f"ACP 角色不存在: {agent_id}")
    return {"deleted": True, "agent_id": agent_id}


@router.get("/roles/{agent_id}/options")
async def get_acp_role_options(agent_id: str, refresh: bool = False) -> Dict[str, Any]:
    """返回指定 ACP 角色所属引擎（及绑定账号）的实时原生模型 / 思考强度 / 模式列表。

    若底层引擎支持目录隔离多账号，一并返回全部已配置账号快照，供聊天底栏与议事厅原地手动切号。
    与普通模型服务 / 算力账号完全隔离。
    """
    meta = get_acp_role_meta(agent_id)
    if meta is None:
        raise HTTPException(status_code=404, detail=f"ACP 角色不存在: {agent_id}")
    rt = meta.get("runtime") or {}
    engine_id = str(rt.get("engine") or "")
    account_id = normalize_account_id(rt.get("account_id"))
    spec = get_engine_spec(engine_id)
    if spec is None:
        raise HTTPException(status_code=404, detail=f"绑定的 ACP 引擎不存在: {engine_id}")

    snap = get_cached_probe(engine_id, account_id=account_id)
    if refresh or snap is None or not snap.probed:
        snap = await probe_engine(engine_id, account_id=account_id, force_quota=refresh)
    elif snap.connected and engine_id in ("antigravity", "codex"):
        ensure_engine_quota_fresh(engine_id, account_id=account_id)

    def _collect_role_accounts_sync():
        prof = get_account_profile(engine_id, account_id)
        if not spec.supports_multi_account:
            return prof, []
        roles = list_acp_roles()
        profiles = list_engine_accounts(engine_id)
        install_state = (snap.installed, snap.resolved_command, snap.using_fallback_npx)
        rows = _serialize_engine_accounts(
            spec,
            roles,
            install_state=install_state,
            profiles=profiles,
            account_snaps={account_id: snap},
        )
        return prof, rows

    prof, accounts_rows = await asyncio.to_thread(_collect_role_accounts_sync)

    if spec.supports_multi_account and engine_id in ("antigravity", "codex"):
        for acc_row in accounts_rows:
            acc_id = str(acc_row.get("id") or "")
            acc_st = acc_row.get("status") or {}
            if acc_id and acc_id != account_id and acc_st.get("connected"):
                ensure_engine_quota_fresh(engine_id, account_id=acc_id)

    return {
        "agent_id": agent_id,
        "engine": spec.to_public_dict(),
        "account": prof.to_public_dict() if prof else None,
        "accounts": accounts_rows,
        "runtime": rt,
        "status": snap.to_dict(),
    }


@router.post("/sessions/{session_id}/steer")
async def steer_acp_session_route(session_id: str, body: AcpSteerRequest) -> Dict[str, Any]:
    """向正在执行中的 ACP 轮次发送中途实时插话引导（Live Steering）。"""
    try:
        return await get_acp_host_pool().steer_turn(
            session_id,
            body.message,
            agent_id=body.agent_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/sessions/{session_id}/cancel")
async def cancel_acp_session_route(session_id: str, agent_id: Optional[str] = None) -> Dict[str, Any]:
    ok = await get_acp_host_pool().cancel_turn(session_id, agent_id=agent_id)
    return {"session_id": session_id, "cancelled": ok}
