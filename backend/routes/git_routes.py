"""本地工作区 Git 分支与 Worktree 管理路由（`/api/git/*`）。

端点：
- `GET  /api/git/status?path=...`       → 仓库状态、本地分支、Worktree 列表与未提交变更数
- `POST /api/git/checkout`              → 切换到已有本地分支
- `POST /api/git/branch`                → 创建并检出新分支
- `POST /api/git/worktree`              → 创建独立 Worktree（不改动主工作区）
- `POST /api/git/worktree/remove`       → 移除非主 Worktree（可选删除分支）
- `POST /api/git/worktree/diff`         → 只读检查泳道 Worktree 全量 Diff 与文件统计
- `POST /api/git/worktree/verify`       → 在受管 Worktree 内执行验证/单测命令
- `POST /api/git/worktree/merge`        → 安全合并获胜 Worktree 至主工作区（squash / merge）
"""
from __future__ import annotations

import asyncio
from typing import Optional

from fastapi import APIRouter, HTTPException, Query

from backend.git_workspace import (
    GitWorkspaceError,
    checkout_branch,
    create_and_checkout_branch,
    create_worktree,
    get_git_status,
    inspect_worktree_diff,
    merge_worktree_to_main,
    remove_worktree,
    run_worktree_verification,
)
from backend.lry_workspace import resolve_workspace_root

router = APIRouter(prefix="/api/git", tags=["git"])


def _effective_path(raw_path: Optional[str]) -> str:
    if isinstance(raw_path, str) and raw_path.strip():
        return raw_path.strip()
    return str(resolve_workspace_root())


@router.get("/status")
async def api_git_status(path: Optional[str] = Query(default=None)):
    """获取指定工作区目录的 Git 分支与 Worktree 状态。"""
    target = _effective_path(path)
    return await asyncio.to_thread(get_git_status, target)


@router.post("/checkout")
async def api_git_checkout(body: dict):
    """切换到已有本地分支。body: {path?: str, branch: str}。"""
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    branch = body.get("branch")
    if not isinstance(branch, str) or not branch.strip():
        raise HTTPException(status_code=400, detail="branch 不能为空")
    target = _effective_path(body.get("path"))
    try:
        return await asyncio.to_thread(checkout_branch, target, branch)
    except GitWorkspaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/branch")
async def api_git_create_branch(body: dict):
    """创建并检出新分支。body: {path?: str, branch: str, start_point?: str}。"""
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    branch = body.get("branch")
    if not isinstance(branch, str) or not branch.strip():
        raise HTTPException(status_code=400, detail="branch 不能为空")
    start_point = body.get("start_point")
    if start_point is not None and not isinstance(start_point, str):
        raise HTTPException(status_code=400, detail="start_point 必须是字符串")
    target = _effective_path(body.get("path"))
    try:
        return await asyncio.to_thread(create_and_checkout_branch, target, branch, start_point)
    except GitWorkspaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/worktree")
async def api_git_create_worktree(body: dict):
    """在 .lry/worktrees/ 下创建独立 Worktree。body: {path?: str, branch?: str, base_ref?: str}。"""
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    branch = body.get("branch")
    if branch is not None and not isinstance(branch, str):
        raise HTTPException(status_code=400, detail="branch 必须是字符串")
    base_ref = body.get("base_ref")
    if base_ref is not None and not isinstance(base_ref, str):
        raise HTTPException(status_code=400, detail="base_ref 必须是字符串")
    target = _effective_path(body.get("path"))
    try:
        return await asyncio.to_thread(create_worktree, target, branch, base_ref)
    except GitWorkspaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/worktree/remove")
async def api_git_remove_worktree(body: dict):
    """移除非主 Worktree。body: {path?: str, worktree_path: str, force?: bool, delete_branch?: bool}。"""
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    wt_path = body.get("worktree_path")
    if not isinstance(wt_path, str) or not wt_path.strip():
        raise HTTPException(status_code=400, detail="worktree_path 不能为空")
    force = bool(body.get("force", False))
    delete_branch = bool(body.get("delete_branch", False))
    target = _effective_path(body.get("path"))
    try:
        return await asyncio.to_thread(
            remove_worktree,
            target,
            wt_path,
            force=force,
            delete_branch=delete_branch,
        )
    except GitWorkspaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/worktree/diff")
async def api_git_worktree_diff(body: dict):
    """只读检查受管 Worktree 相对基线的完整 Diff 与文件统计。"""
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    wt_path = body.get("worktree_path")
    if not isinstance(wt_path, str) or not wt_path.strip():
        raise HTTPException(status_code=400, detail="worktree_path 不能为空")
    base_ref = body.get("base_ref")
    if base_ref is not None and not isinstance(base_ref, str):
        raise HTTPException(status_code=400, detail="base_ref 必须是字符串")
    max_diff_chars = body.get("max_diff_chars", 80_000)
    try:
        max_diff_chars = int(max_diff_chars)
    except (TypeError, ValueError):
        max_diff_chars = 80_000
    target = _effective_path(body.get("path"))
    try:
        return await asyncio.to_thread(
            inspect_worktree_diff,
            target,
            wt_path,
            base_ref=base_ref,
            max_diff_chars=max_diff_chars,
        )
    except GitWorkspaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/worktree/verify")
async def api_git_worktree_verify(body: dict):
    """在受管 Worktree 沙箱内运行验证/单测命令并返回通过态与输出。"""
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    wt_path = body.get("worktree_path")
    if not isinstance(wt_path, str) or not wt_path.strip():
        raise HTTPException(status_code=400, detail="worktree_path 不能为空")
    command = body.get("command")
    if not isinstance(command, str) or not command.strip():
        raise HTTPException(status_code=400, detail="command 不能为空")
    timeout_sec = body.get("timeout_sec", 90.0)
    try:
        timeout_sec = float(timeout_sec)
    except (TypeError, ValueError):
        timeout_sec = 90.0
    target = _effective_path(body.get("path"))
    try:
        return await asyncio.to_thread(
            run_worktree_verification,
            target,
            wt_path,
            command,
            timeout_sec=timeout_sec,
        )
    except GitWorkspaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/worktree/merge")
async def api_git_worktree_merge(body: dict):
    """将获胜沙箱 Worktree 安全合并入主工作区（squash 或 merge），冲突自动回滚。"""
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="body 必须是对象")
    wt_path = body.get("worktree_path")
    if not isinstance(wt_path, str) or not wt_path.strip():
        raise HTTPException(status_code=400, detail="worktree_path 不能为空")
    strategy = body.get("strategy", "squash")
    if not isinstance(strategy, str):
        raise HTTPException(status_code=400, detail="strategy 必须是字符串")
    commit_message = body.get("commit_message")
    if commit_message is not None and not isinstance(commit_message, str):
        raise HTTPException(status_code=400, detail="commit_message 必须是字符串")
    cleanup = bool(body.get("cleanup", False))
    target = _effective_path(body.get("path"))
    try:
        return await asyncio.to_thread(
            merge_worktree_to_main,
            target,
            wt_path,
            strategy=strategy,
            commit_message=commit_message,
            cleanup=cleanup,
        )
    except GitWorkspaceError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
