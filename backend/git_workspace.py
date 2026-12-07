"""本地 Git 仓库状态、分支切换与 Worktree 管理服务。

设计原则：
- 全程 `subprocess.run([...], shell=False)` 列表传参，杜绝命令注入；
- 分支名通过 `git check-ref-format --branch` 严格校验；
- Windows 下设置 `CREATE_NO_WINDOW`，防止 Tauri/后台调用闪出黑框；
- Worktree 统一建在 `<main_repo_root>/.lry/worktrees/<slug>`，并自动把
  `.lry/worktrees/` 写入 `<git_common_dir>/info/exclude`（不污染 `.gitignore`，也不弄脏 `git status`）；
- 非 Git 目录或远程路径安全降级返回 `{"is_git_repo": False}`，绝不抛异常。
"""
from __future__ import annotations

import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

_GIT_TIMEOUT_SEC = 10.0
_SAFE_SLUG_RE = re.compile(r"[^a-zA-Z0-9._-]+")


class GitWorkspaceError(ValueError):
    """可控的 Git 操作错误（供路由层映射为 HTTP 400）。"""


def _subprocess_kwargs() -> Dict[str, Any]:
    kwargs: Dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": _GIT_TIMEOUT_SEC,
        "shell": False,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return kwargs


def _run_git(cwd: Path, args: List[str], *, check: bool = False) -> subprocess.CompletedProcess:
    try:
        proc = subprocess.run(["git", *args], cwd=str(cwd), **_subprocess_kwargs())
    except FileNotFoundError as exc:
        raise GitWorkspaceError("系统未安装 git 或不在 PATH 中") from exc
    except subprocess.TimeoutExpired as exc:
        raise GitWorkspaceError(f"git {args[0] if args else ''} 执行超时") from exc
    if check and proc.returncode != 0:
        msg = (proc.stderr or proc.stdout or "").strip() or f"git {' '.join(args)} 失败"
        raise GitWorkspaceError(msg)
    return proc


def _resolve_local_dir(raw_path: Optional[str]) -> Optional[Path]:
    if not raw_path or not isinstance(raw_path, str):
        return None
    s = raw_path.strip()
    if not s or "://" in s or s.startswith("\\\\"):
        return None
    try:
        p = Path(s).expanduser().resolve()
        if p.exists() and p.is_dir():
            return p
    except Exception:
        return None
    return None


def _norm_path_key(p: str) -> str:
    try:
        resolved = str(Path(p).resolve())
    except Exception:
        resolved = p
    return os.path.normcase(os.path.normpath(resolved))


def _validate_branch_name(cwd: Path, branch: str) -> str:
    name = (branch or "").strip()
    if not name or name.startswith("-"):
        raise GitWorkspaceError("分支名无效")
    proc = _run_git(cwd, ["check-ref-format", "--branch", name])
    if proc.returncode != 0:
        raise GitWorkspaceError(f"无效的分支名: {name}")
    return name


def _parse_worktrees(repo_root: Path) -> List[Dict[str, Any]]:
    proc = _run_git(repo_root, ["worktree", "list", "--porcelain"])
    if proc.returncode != 0:
        return []

    current_key = _norm_path_key(str(repo_root))
    entries: List[Dict[str, Any]] = []
    cur: Dict[str, Any] = {}

    def _flush() -> None:
        if not cur.get("path"):
            return
        wt_path = str(cur["path"])
        try:
            wt_resolved = str(Path(wt_path).resolve())
        except Exception:
            wt_resolved = wt_path
        entries.append(
            {
                "path": wt_resolved,
                "branch": cur.get("branch"),
                "head": (cur.get("head") or "")[:7],
                "detached": bool(cur.get("detached", False)),
                "bare": bool(cur.get("bare", False)),
                "prunable": bool(cur.get("prunable", False)),
                "is_main": len(entries) == 0,
                "is_current": _norm_path_key(wt_resolved) == current_key,
            }
        )

    for raw_line in proc.stdout.splitlines():
        line = raw_line.strip()
        if not line:
            _flush()
            cur = {}
            continue
        if line.startswith("worktree "):
            cur["path"] = line[len("worktree "):].strip()
        elif line.startswith("HEAD "):
            cur["head"] = line[len("HEAD "):].strip()
        elif line.startswith("branch "):
            ref = line[len("branch "):].strip()
            if ref.startswith("refs/heads/"):
                ref = ref[len("refs/heads/"):]
            cur["branch"] = ref
        elif line == "detached":
            cur["detached"] = True
        elif line == "bare":
            cur["bare"] = True
        elif line.startswith("prunable"):
            cur["prunable"] = True

    _flush()
    return [e for e in entries if not e.get("bare") and not e.get("prunable")]


def _ensure_local_exclude(repo_root: Path, pattern: str = ".lry/worktrees/") -> None:
    """把本地 worktree 目录写入 <git_common_dir>/info/exclude，避免污染 .gitignore 和 git status。"""
    proc = _run_git(repo_root, ["rev-parse", "--git-common-dir"])
    if proc.returncode != 0:
        return
    raw_common = proc.stdout.strip()
    if not raw_common:
        return
    common_dir = Path(raw_common)
    if not common_dir.is_absolute():
        common_dir = (repo_root / common_dir).resolve()
    exclude_file = common_dir / "info" / "exclude"
    try:
        exclude_file.parent.mkdir(parents=True, exist_ok=True)
        existing = exclude_file.read_text(encoding="utf-8", errors="replace") if exclude_file.exists() else ""
        lines = [ln.strip() for ln in existing.splitlines()]
        if pattern not in lines:
            sep = "" if (not existing or existing.endswith("\n")) else "\n"
            exclude_file.write_text(f"{existing}{sep}{pattern}\n", encoding="utf-8")
    except OSError:
        # 写入失败不阻断 worktree 创建
        pass


def get_git_status(raw_path: Optional[str]) -> Dict[str, Any]:
    """查询指定本地目录的 Git 仓库状态、本地分支列表与 Worktree 列表。"""
    target_dir = _resolve_local_dir(raw_path)
    if target_dir is None:
        return {"is_git_repo": False}

    try:
        top_proc = _run_git(target_dir, ["rev-parse", "--show-toplevel"])
    except GitWorkspaceError:
        return {"is_git_repo": False}
    if top_proc.returncode != 0 or not top_proc.stdout.strip():
        return {"is_git_repo": False}

    repo_root = Path(top_proc.stdout.strip()).resolve()

    # 当前分支与 HEAD
    branch_proc = _run_git(repo_root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    detached = branch_proc.returncode != 0
    current_branch = branch_proc.stdout.strip() if not detached else ""

    head_proc = _run_git(repo_root, ["rev-parse", "--short", "HEAD"])
    head_commit = head_proc.stdout.strip() if head_proc.returncode == 0 else ""

    if detached and not current_branch:
        current_branch = head_commit or "HEAD"

    # 未提交变更文件数（忽略未跟踪的大目录遍历过慢？-unormal 是 git 默认，已足够快）
    status_proc = _run_git(repo_root, ["status", "--porcelain=v1"])
    dirty_count = 0
    if status_proc.returncode == 0:
        dirty_count = sum(1 for ln in status_proc.stdout.splitlines() if ln.strip())

    # Worktree 列表（首项即主仓库）
    worktrees = _parse_worktrees(repo_root)
    main_repo_root = worktrees[0]["path"] if worktrees else str(repo_root)
    is_worktree = _norm_path_key(str(repo_root)) != _norm_path_key(main_repo_root)

    wt_by_branch: Dict[str, str] = {}
    for wt in worktrees:
        b = wt.get("branch")
        if b and b not in wt_by_branch:
            wt_by_branch[b] = wt["path"]

    # 本地分支列表
    fmt = "%(refname:short)\t%(HEAD)\t%(upstream:trackshort)"
    branches_proc = _run_git(
        repo_root,
        ["for-each-ref", "--sort=-committerdate", f"--format={fmt}", "refs/heads"],
    )
    branches: List[Dict[str, Any]] = []
    if branches_proc.returncode == 0:
        for line in branches_proc.stdout.splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            name = parts[0].strip()
            is_cur = (len(parts) > 1 and parts[1].strip() == "*") or (
                not detached and name == current_branch
            )
            wt_path = wt_by_branch.get(name)
            in_other_wt = bool(
                wt_path and _norm_path_key(wt_path) != _norm_path_key(str(repo_root))
            )
            branches.append(
                {
                    "name": name,
                    "is_current": is_cur,
                    "worktree_path": wt_path if in_other_wt else None,
                }
            )

    # 排序：当前分支置顶 → main/master → 普通本地分支 → 已在其它 Worktree 检出的分支
    def _branch_sort_key(item: Dict[str, Any]):
        if item["is_current"]:
            return (0, 0)
        if item["name"] in ("main", "master"):
            return (1, 0 if item["name"] == "main" else 1)
        if item["worktree_path"] is None:
            return (2, 0)
        return (3, 0)

    branches.sort(key=_branch_sort_key)

    return {
        "is_git_repo": True,
        "repo_root": str(repo_root),
        "main_repo_root": main_repo_root,
        "is_worktree": is_worktree,
        "current_branch": current_branch,
        "head_commit": head_commit,
        "detached": detached,
        "dirty_count": dirty_count,
        "branches": branches,
        "worktrees": worktrees,
    }


def checkout_branch(raw_path: str, branch: str) -> Dict[str, Any]:
    """切换到已有本地分支。"""
    target_dir = _resolve_local_dir(raw_path)
    if target_dir is None:
        raise GitWorkspaceError("工作区目录不存在或不是本地目录")
    branch_name = _validate_branch_name(target_dir, branch)

    proc = _run_git(target_dir, ["switch", branch_name])
    if proc.returncode != 0:
        # 兜底兼容老版本 git（无 switch 子命令）
        if "not a git command" in (proc.stderr or "").lower():
            _run_git(target_dir, ["checkout", branch_name], check=True)
        else:
            msg = (proc.stderr or proc.stdout or "").strip() or f"切换分支 {branch_name} 失败"
            raise GitWorkspaceError(msg)
    return get_git_status(str(target_dir))


def create_and_checkout_branch(
    raw_path: str,
    branch: str,
    start_point: Optional[str] = None,
) -> Dict[str, Any]:
    """基于当前 HEAD 或指定起点创建并检出新分支。"""
    target_dir = _resolve_local_dir(raw_path)
    if target_dir is None:
        raise GitWorkspaceError("工作区目录不存在或不是本地目录")
    branch_name = _validate_branch_name(target_dir, branch)

    args = ["switch", "-c", branch_name]
    if start_point and start_point.strip():
        sp = start_point.strip()
        if sp.startswith("-"):
            raise GitWorkspaceError("起点分支/提交名无效")
        args.append(sp)

    proc = _run_git(target_dir, args)
    if proc.returncode != 0:
        if "not a git command" in (proc.stderr or "").lower():
            fallback = ["checkout", "-b", branch_name]
            if start_point and start_point.strip():
                fallback.append(start_point.strip())
            _run_git(target_dir, fallback, check=True)
        else:
            msg = (proc.stderr or proc.stdout or "").strip() or f"创建分支 {branch_name} 失败"
            raise GitWorkspaceError(msg)
    return get_git_status(str(target_dir))


def create_worktree(
    raw_path: str,
    branch: Optional[str] = None,
    base_ref: Optional[str] = None,
) -> Dict[str, Any]:
    """在 `<main_repo_root>/.lry/worktrees/<slug>` 创建独立 Worktree 并检出新分支。"""
    status = get_git_status(raw_path)
    if not status.get("is_git_repo"):
        raise GitWorkspaceError("当前工作区不是有效的 Git 仓库")

    main_root = Path(status["main_repo_root"]).resolve()
    branch_raw = (branch or "").strip()
    if not branch_raw:
        branch_raw = f"wt/{datetime.now().strftime('%m%d-%H%M%S')}"
    branch_name = _validate_branch_name(main_root, branch_raw)

    slug = _SAFE_SLUG_RE.sub("-", branch_name).strip("-.") or "worktree"
    wt_base = main_root / ".lry" / "worktrees"
    wt_base.mkdir(parents=True, exist_ok=True)
    _ensure_local_exclude(main_root)

    wt_dir = (wt_base / slug).resolve()
    # 防止路径逃逸出 .lry/worktrees
    try:
        wt_dir.relative_to(wt_base.resolve())
    except ValueError as exc:
        raise GitWorkspaceError("Worktree 路径非法") from exc

    if wt_dir.exists():
        suffix = datetime.now().strftime("%H%M%S")
        wt_dir = (wt_base / f"{slug}-{suffix}").resolve()

    # 若分支尚不存在则 -b 新建；若分支已存在且未被检出则直接检出到该 worktree
    exists_proc = _run_git(main_root, ["show-ref", "--verify", "--quiet", f"refs/heads/{branch_name}"])
    if exists_proc.returncode == 0:
        _run_git(main_root, ["worktree", "add", str(wt_dir), branch_name], check=True)
    else:
        cmd = ["worktree", "add", "-b", branch_name, str(wt_dir)]
        if base_ref and base_ref.strip():
            br = base_ref.strip()
            if br.startswith("-"):
                raise GitWorkspaceError("基础引用无效")
            cmd.append(br)
        _run_git(main_root, cmd, check=True)

    return {
        "worktree_path": str(wt_dir),
        "branch": branch_name,
        "status": get_git_status(str(wt_dir)),
    }


def remove_worktree(raw_path: str, worktree_path: str, *, force: bool = False) -> Dict[str, Any]:
    """移除一个已注册的非主 Worktree。"""
    status = get_git_status(raw_path)
    if not status.get("is_git_repo"):
        raise GitWorkspaceError("当前工作区不是有效的 Git 仓库")

    main_root = Path(status["main_repo_root"]).resolve()
    target_key = _norm_path_key(worktree_path)
    matched = None
    for wt in status.get("worktrees", []):
        if _norm_path_key(wt["path"]) == target_key:
            matched = wt
            break

    if matched is None:
        raise GitWorkspaceError("目标路径不是当前仓库的已注册 Worktree")
    if matched.get("is_main"):
        raise GitWorkspaceError("不能移除主仓库工作区")

    cmd = ["worktree", "remove"]
    if force:
        cmd.append("--force")
    cmd.append(matched["path"])
    _run_git(main_root, cmd, check=True)

    return {
        "removed_path": matched["path"],
        "main_repo_root": str(main_root),
        "status": get_git_status(str(main_root)),
    }
