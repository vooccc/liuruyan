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
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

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


def remove_worktree(
    raw_path: str,
    worktree_path: str,
    *,
    force: bool = False,
    delete_branch: bool = False,
) -> Dict[str, Any]:
    """移除一个已注册的非主 Worktree，可选一并删除其对应非主分支。"""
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

    removed_branch = matched.get("branch")
    cmd = ["worktree", "remove"]
    if force:
        cmd.append("--force")
    cmd.append(matched["path"])
    _run_git(main_root, cmd, check=True)

    deleted_branch: Optional[str] = None
    if (
        delete_branch
        and isinstance(removed_branch, str)
        and removed_branch.strip()
        and removed_branch not in ("main", "master")
    ):
        del_proc = _run_git(main_root, ["branch", "-D", removed_branch])
        if del_proc.returncode == 0:
            deleted_branch = removed_branch

    return {
        "removed_path": matched["path"],
        "removed_branch": removed_branch,
        "deleted_branch": deleted_branch,
        "main_repo_root": str(main_root),
        "status": get_git_status(str(main_root)),
    }


_DIFF_SKIP_PREFIXES = (
    ".lry/worktrees/",
    "node_modules/",
    ".git/",
    "__pycache__/",
    ".venv/",
    "venv/",
)
_MAX_UNTRACKED_PREVIEW_BYTES = 200_000
_MAX_VERIFY_OUTPUT_CHARS = 32_000


def _validate_managed_worktree(
    raw_path: str,
    worktree_path: str,
) -> Tuple[Path, Dict[str, Any]]:
    """严格校验目标路径为当前仓库下 `.lry/worktrees/` 内已注册的非主 Worktree。"""
    status = get_git_status(raw_path)
    if not status.get("is_git_repo"):
        raise GitWorkspaceError("当前工作区不是有效的 Git 仓库")

    main_root = Path(status["main_repo_root"]).resolve()
    target_key = _norm_path_key(worktree_path)
    matched: Optional[Dict[str, Any]] = None
    for wt in status.get("worktrees", []):
        if _norm_path_key(wt["path"]) == target_key:
            matched = wt
            break

    if matched is None:
        raise GitWorkspaceError("目标路径不是当前仓库的已注册 Worktree")
    if matched.get("is_main"):
        raise GitWorkspaceError("不允许对主工作区执行沙箱专属操作")

    wt_dir = Path(matched["path"]).resolve()
    managed_root = (main_root / ".lry" / "worktrees").resolve()
    try:
        wt_dir.relative_to(managed_root)
    except ValueError as exc:
        raise GitWorkspaceError("目标 Worktree 不在受管沙箱目录 .lry/worktrees/ 内") from exc

    if not wt_dir.exists() or not wt_dir.is_dir():
        raise GitWorkspaceError("目标 Worktree 目录不存在或已被清理")

    return main_root, matched


def _git_identity_args(repo_dir: Path) -> List[str]:
    """若仓库未配置 user.name / user.email，自动补充本地兜底身份以免沙箱暂存提交失败。"""
    extra: List[str] = []
    name_proc = _run_git(repo_dir, ["config", "--get", "user.name"])
    if name_proc.returncode != 0 or not (name_proc.stdout or "").strip():
        extra.extend(["-c", "user.name=Ruyan Council"])
    email_proc = _run_git(repo_dir, ["config", "--get", "user.email"])
    if email_proc.returncode != 0 or not (email_proc.stdout or "").strip():
        extra.extend(["-c", "user.email=council@liuruyan.local"])
    return extra


def _parse_porcelain_z_paths(raw_output: str) -> List[Tuple[str, str]]:
    """解析 `git status --porcelain=v1 -uall -z` 输出，安全保留含中文/空格路径。"""
    results: List[Tuple[str, str]] = []
    if not raw_output:
        return results
    tokens = raw_output.split("\x00")
    i = 0
    while i < len(tokens):
        entry = tokens[i]
        i += 1
        if len(entry) < 4:
            continue
        code = entry[:2]
        rel = entry[3:]
        if ("R" in code or "C" in code) and i < len(tokens):
            # -z 模式下重命名/复制后紧跟旧路径 token，跳过
            i += 1
        results.append((code, rel))
    return results


def _build_untracked_file_diff(wt_dir: Path, rel_path: str) -> Tuple[int, str]:
    """为未跟踪的新建文件构造只读统一 diff 片段，不触碰 git index。"""
    norm_rel = rel_path.replace("\\", "/")
    full_path = (wt_dir / rel_path).resolve()
    try:
        full_path.relative_to(wt_dir.resolve())
    except ValueError:
        return 0, ""
    if not full_path.is_file():
        return 0, ""

    try:
        size = full_path.stat().st_size
    except OSError:
        return 0, ""
    if size > _MAX_UNTRACKED_PREVIEW_BYTES:
        return 0, (
            f"diff --git a/{norm_rel} b/{norm_rel}\n"
            f"new file mode 100644\n"
            f"--- /dev/null\n"
            f"+++ b/{norm_rel}\n"
            f"@@ -0,0 +1,1 @@\n"
            f"+[文件体积 {size} 字节，超出预览上限，省略正文]\n"
        )

    try:
        raw_bytes = full_path.read_bytes()
    except OSError:
        return 0, ""
    if b"\x00" in raw_bytes[:4096]:
        return 0, (
            f"diff --git a/{norm_rel} b/{norm_rel}\n"
            f"new file mode 100644\n"
            f"Binary files /dev/null and b/{norm_rel} differ\n"
        )

    text = raw_bytes.decode("utf-8", errors="replace")
    lines = text.splitlines()
    line_count = len(lines)
    if line_count == 0:
        return 0, (
            f"diff --git a/{norm_rel} b/{norm_rel}\n"
            f"new file mode 100644\n"
            f"--- /dev/null\n"
            f"+++ b/{norm_rel}\n"
        )
    body = "\n".join(f"+{ln}" for ln in lines)
    return line_count, (
        f"diff --git a/{norm_rel} b/{norm_rel}\n"
        f"new file mode 100644\n"
        f"--- /dev/null\n"
        f"+++ b/{norm_rel}\n"
        f"@@ -0,0 +1,{line_count} @@\n"
        f"{body}\n"
    )


def inspect_worktree_diff(
    raw_path: str,
    worktree_path: str,
    *,
    base_ref: Optional[str] = None,
    max_diff_chars: int = 80_000,
) -> Dict[str, Any]:
    """只读检查指定泳道 Worktree 的完整改动（含已提交 + 工作区修改 + 未跟踪新文件）。"""
    try:
        main_root, matched = _validate_managed_worktree(raw_path, worktree_path)
    except GitWorkspaceError as exc:
        return {
            "exists": False,
            "worktree_path": worktree_path,
            "error": str(exc),
            "changed_files": [],
            "files_changed": 0,
            "insertions": 0,
            "deletions": 0,
            "commit_count": 0,
            "commits": [],
            "dirty_count": 0,
            "diff_text": "",
            "diff_truncated": False,
            "has_changes": False,
        }

    wt_dir = Path(matched["path"]).resolve()
    branch = matched.get("branch") or ""

    effective_base = "HEAD"
    if isinstance(base_ref, str) and base_ref.strip() and not base_ref.strip().startswith("-"):
        cand = base_ref.strip()
        verify = _run_git(wt_dir, ["rev-parse", "--verify", "--quiet", cand])
        if verify.returncode == 0:
            effective_base = cand

    commit_count = 0
    commits: List[str] = []
    if effective_base != "HEAD":
        cnt_proc = _run_git(wt_dir, ["rev-list", "--count", f"{effective_base}..HEAD"])
        if cnt_proc.returncode == 0:
            try:
                commit_count = int((cnt_proc.stdout or "0").strip())
            except ValueError:
                commit_count = 0
        if commit_count > 0:
            log_proc = _run_git(wt_dir, ["log", "--oneline", "-n", "10", f"{effective_base}..HEAD"])
            if log_proc.returncode == 0:
                commits = [ln.strip() for ln in log_proc.stdout.splitlines() if ln.strip()]

    # 已跟踪文件相对 base_ref 的全量改动（含已提交 + 已暂存 + 未暂存）
    status_by_path: Dict[str, str] = {}
    ns_proc = _run_git(wt_dir, ["-c", "core.quotepath=false", "diff", "--name-status", effective_base])
    if ns_proc.returncode == 0:
        for line in ns_proc.stdout.splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            if len(parts) >= 2:
                st_code = parts[0][:1]
                rel = parts[-1].replace("\\", "/")
                status_by_path[rel] = st_code

    numstat_by_path: Dict[str, Tuple[int, int]] = {}
    num_proc = _run_git(wt_dir, ["-c", "core.quotepath=false", "diff", "--numstat", effective_base])
    if num_proc.returncode == 0:
        for line in num_proc.stdout.splitlines():
            if not line.strip():
                continue
            parts = line.split("\t")
            if len(parts) >= 3:
                add_s, del_s, rel = parts[0], parts[1], parts[2].replace("\\", "/")
                add_n = int(add_s) if add_s.isdigit() else 0
                del_n = int(del_s) if del_s.isdigit() else 0
                numstat_by_path[rel] = (add_n, del_n)

    tracked_diff_proc = _run_git(wt_dir, ["-c", "core.quotepath=false", "diff", effective_base])
    diff_chunks: List[str] = []
    if tracked_diff_proc.returncode == 0 and tracked_diff_proc.stdout:
        diff_chunks.append(tracked_diff_proc.stdout)

    # 扫描未提交状态（统计 dirty_count 与未跟踪新文件）
    porcelain_proc = _run_git(wt_dir, ["status", "--porcelain=v1", "-uall", "-z"])
    porcelain_entries = _parse_porcelain_z_paths(porcelain_proc.stdout) if porcelain_proc.returncode == 0 else []
    dirty_count = len(porcelain_entries)

    changed_files: List[Dict[str, Any]] = []
    seen_paths: set[str] = set()
    total_insertions = 0
    total_deletions = 0

    for rel, st_code in status_by_path.items():
        add_n, del_n = numstat_by_path.get(rel, (0, 0))
        changed_files.append({
            "path": rel,
            "status": st_code,
            "additions": add_n,
            "deletions": del_n,
        })
        seen_paths.add(rel)
        total_insertions += add_n
        total_deletions += del_n

    for code, rel_raw in porcelain_entries:
        if code != "??":
            continue
        rel_norm = rel_raw.replace("\\", "/")
        if rel_norm in seen_paths or any(rel_norm.startswith(p) for p in _DIFF_SKIP_PREFIXES):
            continue
        add_n, synthetic = _build_untracked_file_diff(wt_dir, rel_raw)
        changed_files.append({
            "path": rel_norm,
            "status": "?",
            "additions": add_n,
            "deletions": 0,
        })
        seen_paths.add(rel_norm)
        total_insertions += add_n
        if synthetic:
            diff_chunks.append(synthetic)

    changed_files.sort(key=lambda item: item["path"])
    combined_diff = "\n".join(c.rstrip("\n") for c in diff_chunks if c.strip())
    diff_truncated = False
    limit = max(2_000, int(max_diff_chars or 80_000))
    if len(combined_diff) > limit:
        combined_diff = combined_diff[:limit] + "\n... [Diff 超出预览上限，已截断]"
        diff_truncated = True

    return {
        "exists": True,
        "worktree_path": str(wt_dir),
        "main_repo_root": str(main_root),
        "branch": branch,
        "base_ref": effective_base,
        "commit_count": commit_count,
        "commits": commits,
        "dirty_count": dirty_count,
        "changed_files": changed_files,
        "files_changed": len(changed_files),
        "insertions": total_insertions,
        "deletions": total_deletions,
        "diff_text": combined_diff,
        "diff_truncated": diff_truncated,
        "has_changes": bool(changed_files or commit_count > 0),
    }


def run_worktree_verification(
    raw_path: str,
    worktree_path: str,
    command: str,
    *,
    timeout_sec: float = 90.0,
) -> Dict[str, Any]:
    """在受管沙箱 Worktree 内执行验证/单测命令并返回结构化结果（横评多泳道通过率）。"""
    clean_cmd = (command or "").strip()
    if not clean_cmd:
        raise GitWorkspaceError("验证命令不能为空")
    if len(clean_cmd) > 1000:
        raise GitWorkspaceError("验证命令过长（上限 1000 字符）")

    _main_root, matched = _validate_managed_worktree(raw_path, worktree_path)
    wt_dir = Path(matched["path"]).resolve()
    clamped_timeout = max(5.0, min(180.0, float(timeout_sec or 90.0)))

    run_kwargs: Dict[str, Any] = {
        "cwd": str(wt_dir),
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": clamped_timeout,
        "shell": True,
    }
    if sys.platform == "win32":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

    started = time.monotonic()
    timed_out = False
    returncode = -1
    stdout_text = ""
    stderr_text = ""
    try:
        proc = subprocess.run(clean_cmd, **run_kwargs)
        returncode = int(proc.returncode)
        stdout_text = proc.stdout or ""
        stderr_text = proc.stderr or ""
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        returncode = -1
        out_raw = exc.stdout
        err_raw = exc.stderr
        stdout_text = out_raw.decode("utf-8", errors="replace") if isinstance(out_raw, bytes) else (out_raw or "")
        stderr_text = err_raw.decode("utf-8", errors="replace") if isinstance(err_raw, bytes) else (err_raw or "")
        stderr_text = (stderr_text + f"\n命令执行超过 {int(clamped_timeout)} 秒已超时中止").strip()
    except OSError as exc:
        raise GitWorkspaceError(f"执行验证命令失败: {exc}") from exc

    duration_ms = max(0, int(round((time.monotonic() - started) * 1000)))
    if len(stdout_text) > _MAX_VERIFY_OUTPUT_CHARS:
        stdout_text = stdout_text[:_MAX_VERIFY_OUTPUT_CHARS] + "\n... [stdout 已截断]"
    if len(stderr_text) > _MAX_VERIFY_OUTPUT_CHARS:
        stderr_text = stderr_text[:_MAX_VERIFY_OUTPUT_CHARS] + "\n... [stderr 已截断]"

    return {
        "ok": (not timed_out) and returncode == 0,
        "returncode": returncode,
        "timed_out": timed_out,
        "duration_ms": duration_ms,
        "command": clean_cmd,
        "worktree_path": str(wt_dir),
        "branch": matched.get("branch"),
        "stdout": stdout_text,
        "stderr": stderr_text,
    }


def merge_worktree_to_main(
    raw_path: str,
    worktree_path: str,
    *,
    strategy: str = "squash",
    commit_message: Optional[str] = None,
    cleanup: bool = False,
) -> Dict[str, Any]:
    """安全将获胜泳道 Worktree 的改动合并回主工作区。

    strategy:
    - 'squash'（默认推荐）：将泳道全部改动压缩合并至主工作区暂存区（staged），方便用户复核后统一提交，不污染提交历史；
    - 'merge'：生成 `--no-ff` 合并提交写入当前主分支。

    安全红线：
    - 主工作区若有未提交的已跟踪改动则提前拒绝，绝不覆盖用户手头改动；
    - 一旦发生合并冲突，立即自动 `git reset --merge` / `git merge --abort` 回滚并回报冲突文件，
      保证主仓库绝不处于半合并破坏态。
    """
    clean_strategy = (strategy or "squash").strip().lower()
    if clean_strategy not in ("squash", "merge"):
        raise GitWorkspaceError("不支持的合并策略，仅支持 squash 或 merge")

    main_root, matched = _validate_managed_worktree(raw_path, worktree_path)
    wt_dir = Path(matched["path"]).resolve()
    lane_branch = (matched.get("branch") or "").strip()
    if not lane_branch:
        raise GitWorkspaceError("目标 Worktree 处于游离 HEAD 状态，无法合并")

    # 1. 守卫：检查主工作区是否干净（只检查已跟踪/已暂存改动，避免覆盖用户手头工作）
    main_porcelain = _run_git(main_root, ["status", "--porcelain=v1", "-z"])
    main_entries = _parse_porcelain_z_paths(main_porcelain.stdout) if main_porcelain.returncode == 0 else []
    blocking_main_files = [rel for code, rel in main_entries if code != "??"]
    if blocking_main_files:
        preview = ", ".join(blocking_main_files[:4])
        more = f" 等 {len(blocking_main_files)} 个文件" if len(blocking_main_files) > 4 else ""
        raise GitWorkspaceError(
            f"主工作区存在未提交改动（{preview}{more}），请先提交或暂存后再合并沙箱，避免覆盖主分支代码"
        )

    # 2. 泳道内若有未提交的改动/新文件，先自动提交到该泳道自己的临时分支上
    wt_porcelain = _run_git(wt_dir, ["status", "--porcelain=v1", "-z"])
    wt_entries = _parse_porcelain_z_paths(wt_porcelain.stdout) if wt_porcelain.returncode == 0 else []
    auto_committed = False
    if wt_entries:
        _run_git(wt_dir, ["add", "-A"], check=True)
        lane_msg = (commit_message or "").strip() or f"council sandbox snapshot ({lane_branch})"
        id_args = _git_identity_args(wt_dir)
        _run_git(wt_dir, [*id_args, "commit", "-m", lane_msg], check=True)
        auto_committed = True

    # 3. 检查泳道分支相对主分支 HEAD 是否有新增提交
    ahead_proc = _run_git(main_root, ["rev-list", "--count", f"HEAD..{lane_branch}"])
    ahead_count = 0
    if ahead_proc.returncode == 0:
        try:
            ahead_count = int((ahead_proc.stdout or "0").strip())
        except ValueError:
            ahead_count = 0
    if ahead_count == 0:
        return {
            "merged": False,
            "no_changes": True,
            "strategy": clean_strategy,
            "branch": lane_branch,
            "main_repo_root": str(main_root),
            "cleaned_up": False,
            "staged_files": [],
            "message": "该泳道相对当前主分支暂无新增代码改动",
            "status": get_git_status(str(main_root)),
        }

    # 4. 执行合并，冲突时立即回滚确保主仓零污染
    merge_commit_hash: Optional[str] = None
    staged_files: List[str] = []
    if clean_strategy == "squash":
        proc = _run_git(main_root, ["merge", "--squash", lane_branch])
        if proc.returncode != 0:
            conf_proc = _run_git(main_root, ["diff", "--name-only", "--diff-filter=U"])
            conflicts = [ln.strip() for ln in (conf_proc.stdout or "").splitlines() if ln.strip()]
            _run_git(main_root, ["reset", "--merge"])
            detail = ", ".join(conflicts[:6]) if conflicts else (proc.stderr or proc.stdout or "").strip()
            raise GitWorkspaceError(f"合并存在冲突（已自动回滚，主仓未改动）：{detail}")
        staged_proc = _run_git(main_root, ["-c", "core.quotepath=false", "diff", "--cached", "--name-only"])
        if staged_proc.returncode == 0:
            staged_files = [ln.strip() for ln in staged_proc.stdout.splitlines() if ln.strip()]
    else:
        merge_msg = (commit_message or "").strip() or f"Merge council sandbox branch '{lane_branch}'"
        id_args = _git_identity_args(main_root)
        proc = _run_git(main_root, [*id_args, "merge", "--no-ff", lane_branch, "-m", merge_msg])
        if proc.returncode != 0:
            conf_proc = _run_git(main_root, ["diff", "--name-only", "--diff-filter=U"])
            conflicts = [ln.strip() for ln in (conf_proc.stdout or "").splitlines() if ln.strip()]
            _run_git(main_root, ["merge", "--abort"])
            detail = ", ".join(conflicts[:6]) if conflicts else (proc.stderr or proc.stdout or "").strip()
            raise GitWorkspaceError(f"合并存在冲突（已自动回滚，主仓未改动）：{detail}")
        head_proc = _run_git(main_root, ["rev-parse", "--short", "HEAD"])
        if head_proc.returncode == 0:
            merge_commit_hash = head_proc.stdout.strip()

    cleaned_up = False
    if cleanup:
        try:
            remove_worktree(str(main_root), matched["path"], force=True, delete_branch=True)
            cleaned_up = True
        except GitWorkspaceError:
            cleaned_up = False

    return {
        "merged": True,
        "no_changes": False,
        "strategy": clean_strategy,
        "branch": lane_branch,
        "main_repo_root": str(main_root),
        "auto_committed_lane": auto_committed,
        "staged_files": staged_files,
        "commit_hash": merge_commit_hash,
        "cleaned_up": cleaned_up,
        "status": get_git_status(str(main_root)),
    }
