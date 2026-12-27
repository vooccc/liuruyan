"""`.lry/` 项目认知工作区 API

供前端工作区驾驶舱展示与协同管理当前工作区的：
rules / workflows / memory / NOTES / CODE_MAP / archive / audit / compiled-prompt。

特点：
- 支持显式 `?workspace=<dir>` 切换任意本地项目（缺省时回退 `resolve_workspace_root()`，兼容既有调用）
- 精准透出每条规则的 Prompt 注入预算与状态（injected / truncated / dropped）
- 支持人类轻编辑、模板新建、可逆软归档/恢复、健康自检与一键修复
- 所有写操作自动写入审计日志 `lry_writes.jsonl` 并同步 `.lry/INDEX.md`
"""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
from typing import Any, Dict, Iterator, List, Literal, Optional

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from backend.lry_workspace import (
    ARCHIVE_SUBDIR,
    CODE_MAP_FILE,
    INDEX_FILE,
    LRY_DIR_NAME,
    MEMORY_SUBDIR,
    NOTES_FILE,
    NOTES_MAX_CHARS,
    PRIVATE_SUBDIR,
    RULES_MAX_CHARS,
    RULES_SUBDIR,
    WORKFLOWS_SUBDIR,
    _INDEX_MARKER,
    ensure_lry_gitignore,
    extract_markdown_preview,
    extract_markdown_title,
    inspect_rules_injection,
    load_codemap_pointer,
    load_project_notes,
    load_project_rules,
    load_workflow_index,
    lry_private_memory_dir,
    parse_frontmatter,
    regenerate_index_file,
    resolve_workspace_root,
)


router = APIRouter(prefix="/api/lry", tags=["lry"])


# === 共用工具 ===

# slug 安全校验：允许中英文字符、数字、常用标点，严禁路径分隔符、控制字符与非法文件名符号
_SAFE_NAME_RE = re.compile(r"^[^/\\:\*\?\"<>\|\x00-\x1f]+$")
_VALID_SEVERITIES = {"critical", "high", "warning", "info"}
_ARCHIVED_SUFFIX_RE = re.compile(r"\.archived_\d{8}T\d{6}Z(\.[^.]+)?$")


def _resolve_root(workspace: Optional[str] = None) -> Optional[Path]:
    """解析目标工作区根目录：优先显式 `workspace` 参数，否则回退 ContextVar / 默认根。"""
    if workspace and workspace.strip():
        candidate = Path(workspace.strip()).expanduser().resolve()
        if not candidate.exists() or not candidate.is_dir():
            raise HTTPException(status_code=400, detail=f"工作区目录不存在: {candidate}")
        return candidate
    return resolve_workspace_root()


@contextmanager
def _workspace_context(root: Path) -> Iterator[None]:
    """在当前执行上下文临时绑定工作区根目录，执行完毕严格 reset（遵守并发隔离红线）。"""
    from backend.tools.builtin.file_tools import _current_working_directory_var

    token = _current_working_directory_var.set(str(root))
    try:
        yield
    finally:
        _current_working_directory_var.reset(token)


def _validate_safe_name(name: str) -> None:
    if (
        not name
        or not _SAFE_NAME_RE.match(name)
        or name.startswith(".")
        or name in (".", "..")
        or ".." in name
    ):
        raise HTTPException(status_code=400, detail=f"invalid name: {name!r}")


def _safe_subpath(
    root: Path,
    subdir: str,
    name: str,
    allow_md_suffix: bool = True,
    *,
    create_dir: bool = False,
) -> Path:
    """在 root/.lry/subdir/ 下安全解析 name 子路径。任何越界 → HTTPException(400)。"""
    _validate_safe_name(name)

    base_dir = (root / LRY_DIR_NAME / subdir).resolve()
    if create_dir:
        base_dir.mkdir(parents=True, exist_ok=True)
    elif not base_dir.is_dir():
        raise HTTPException(
            status_code=404, detail=f".lry/{subdir}/ does not exist"
        )

    candidate = name if (not allow_md_suffix or name.endswith(".md")) else f"{name}.md"
    target = (base_dir / candidate).resolve()
    try:
        target.relative_to(base_dir)
    except ValueError:
        raise HTTPException(status_code=400, detail="path escapes base directory")

    return target


def _safe_private_memory_path(
    root: Path, filename: str, *, create_dir: bool = False
) -> Path:
    if not filename.endswith(".md"):
        filename = f"{filename}.md"
    _validate_safe_name(filename)
    base_dir = lry_private_memory_dir(root).resolve()
    if create_dir:
        base_dir.mkdir(parents=True, exist_ok=True)
    elif not base_dir.is_dir():
        raise HTTPException(status_code=404, detail=".lry/private/memory/ does not exist")
    target = (base_dir / filename).resolve()
    try:
        target.relative_to(base_dir)
    except ValueError:
        raise HTTPException(status_code=400, detail="path escapes base directory")
    return target


def _read_file_or_404(path: Path) -> str:
    if not path.is_file():
        raise HTTPException(status_code=404, detail=f"not found: {path.name}")
    try:
        return path.read_text(encoding="utf-8-sig")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"read failed: {exc}")


def _file_meta(path: Path) -> Dict[str, Any]:
    """通用文件元数据（故意不返回 name，避免覆盖调用方 slug/name/filename）。"""
    stat = path.stat()
    return {
        "size": stat.st_size,
        "mtime": stat.st_mtime,
        "mtime_iso": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
    }


def _parse_frontmatter(text: str, *, max_lines: int = 30) -> Dict[str, str]:
    """容错 YAML frontmatter 解析（委托给 lry_workspace.parse_frontmatter）。"""
    fm, _ = parse_frontmatter(text, max_lines=max_lines)
    return fm


def _fm_get(fm: Dict[str, str], key: str) -> Optional[str]:
    target = key.lower()
    for k, v in fm.items():
        if k.lower() == target and v:
            return v
    return None


def _strip_archived_suffix(filename: str) -> str:
    m = _ARCHIVED_SUFFIX_RE.search(filename)
    if m:
        ext = m.group(1) or ""
        return f"{filename[:m.start()]}{ext}"
    return filename


def _count_archived(lry: Path) -> int:
    arch = lry / ARCHIVE_SUBDIR
    if not arch.is_dir():
        return 0
    total = 0
    for sub in (
        arch / RULES_SUBDIR,
        arch / WORKFLOWS_SUBDIR,
        arch / MEMORY_SUBDIR,
        arch / PRIVATE_SUBDIR / MEMORY_SUBDIR,
    ):
        if sub.is_dir():
            total += sum(1 for p in sub.glob("*.md") if p.is_file())
    return total


def _find_codemap_import_source(root: Path) -> Optional[str]:
    """若 .lry/CODE_MAP.md 缺失，检查常见候选位置（如 CODE_MAP.md）。"""
    if (root / LRY_DIR_NAME / CODE_MAP_FILE).is_file():
        return None
    for rel in ("CODE_MAP.md", "docs/CODE_MAP.md", "CODE_MAP.md"):
        if (root / rel).is_file():
            return rel
    return None


def _build_health_report(
    root: Path,
    lry: Path,
    rules_insp: Dict[str, Any],
    notes_chars: int,
    rules_count: int,
    codemap_import_source: Optional[str],
) -> List[Dict[str, Any]]:
    issues: List[Dict[str, Any]] = []

    if rules_insp["dropped_count"] > 0 or rules_insp["truncated_count"] > 0:
        issues.append(
            {
                "code": "rules_truncated",
                "level": "error",
                "title": "部分规则超出注入上限",
                "detail": (
                    f"当前规则共 {rules_insp['total_chars']:,} 字，超出 {RULES_MAX_CHARS:,} 字静态上限："
                    f"{rules_insp['truncated_count']} 条被截断，{rules_insp['dropped_count']} 条未注入。"
                    "建议归档过时规则或精简内容。"
                ),
            }
        )
    elif rules_insp["total_chars"] >= int(RULES_MAX_CHARS * 0.85):
        issues.append(
            {
                "code": "rules_near_limit",
                "level": "warning",
                "title": "规则静态预算接近上限",
                "detail": (
                    f"已使用 {rules_insp['total_chars']:,} / {RULES_MAX_CHARS:,} 字"
                    f"（{round(rules_insp['total_chars'] / RULES_MAX_CHARS * 100)}%），建议保持规则精炼。"
                ),
            }
        )

    if notes_chars > NOTES_MAX_CHARS:
        issues.append(
            {
                "code": "notes_truncated",
                "level": "warning",
                "title": "PROJECT_NOTES.md 超出动态上限",
                "detail": (
                    f"当前 {notes_chars:,} 字，超出 {NOTES_MAX_CHARS:,} 字上限，尾部内容在对话时会被截断。"
                ),
            }
        )

    # 检查缺少 frontmatter 或 severity 非法的规则
    rules_dir = lry / RULES_SUBDIR
    missing_fm: List[str] = []
    if rules_dir.is_dir():
        for path in sorted(rules_dir.glob("*.md"), key=lambda p: p.name):
            if not path.is_file():
                continue
            text = path.read_text(encoding="utf-8-sig", errors="replace")
            fm, _ = parse_frontmatter(text)
            sev = (_fm_get(fm, "severity") or "").lower()
            if not fm or sev not in _VALID_SEVERITIES:
                missing_fm.append(path.stem)
    if missing_fm:
        sample = "、".join(missing_fm[:3])
        extra = f" 等 {len(missing_fm)} 条" if len(missing_fm) > 3 else ""
        issues.append(
            {
                "code": "missing_frontmatter",
                "level": "info",
                "title": "部分规则缺少规范头部元信息",
                "detail": f"{sample}{extra} 缺少 YAML frontmatter 或 severity 字段，建议补齐以准确分级。",
            }
        )

    # 检查 INDEX.md 是否过期（仅当含自动维护 marker 时检测）
    index_path = lry / INDEX_FILE
    if index_path.is_file():
        idx_text = index_path.read_text(encoding="utf-8-sig", errors="replace")
        first_line = idx_text.split("\n", 1)[0]
        if _INDEX_MARKER in first_line:
            m = re.search(r"## 规则（(\d+)）", idx_text)
            if m and int(m.group(1)) != rules_count:
                issues.append(
                    {
                        "code": "index_out_of_sync",
                        "level": "warning",
                        "title": "INDEX.md 索引已落后于磁盘文件",
                        "detail": f"INDEX.md 仅记录了 {m.group(1)} 条规则，实际存在 {rules_count} 条。",
                        "fix_action": "sync_index",
                        "fix_label": "立即同步索引",
                    }
                )
    elif rules_count > 0:
        issues.append(
            {
                "code": "index_missing",
                "level": "info",
                "title": "尚未生成 INDEX.md 概览索引",
                "detail": "生成自动索引便于人类与外部工具快速了解本项目积累的知识资产。",
                "fix_action": "sync_index",
                "fix_label": "生成 INDEX.md",
            }
        )

    if codemap_import_source:
        issues.append(
            {
                "code": "codemap_importable",
                "level": "info",
                "title": f"发现可导入的代码地图（{codemap_import_source}）",
                "detail": "项目已有代码地图文档但尚未纳入 .lry/CODE_MAP.md，导入后 AI 可在每轮对话按需索引。",
                "fix_action": "import_codemap",
                "fix_label": "一键导入",
            }
        )

    return issues


def _audit_ui_write(target: Path, *, tool_name: str, action: str) -> None:
    try:
        from backend.lry_workspace_tools import _audit_lry_write

        _audit_lry_write(
            tool_name=tool_name,
            target=target,
            agent_id="user-ui",
            session_id=None,
            action=action,
        )
    except Exception:
        pass


# === GET /api/lry/status ===

@router.get("/status")
async def get_lry_status(
    workspace: Optional[str] = Query(None, description="可选：显式指定工作区绝对路径"),
) -> Dict[str, Any]:
    """返回 .lry/ 工作区总览、注入预算与健康诊断。"""
    default_root = resolve_workspace_root()
    root = _resolve_root(workspace)
    if root is None:
        return {
            "exists": False,
            "workspace_root": None,
            "default_workspace_root": None,
            "message": "workspace root unresolved",
        }

    lry = root / LRY_DIR_NAME
    if not lry.is_dir():
        return {
            "exists": False,
            "workspace_root": str(root),
            "default_workspace_root": str(default_root) if default_root else None,
            "codemap_import_source": _find_codemap_import_source(root),
        }

    rules_count = sum(1 for p in (lry / RULES_SUBDIR).glob("*.md") if p.is_file()) if (lry / RULES_SUBDIR).is_dir() else 0
    workflows_count = sum(1 for p in (lry / WORKFLOWS_SUBDIR).glob("*.md") if p.is_file()) if (lry / WORKFLOWS_SUBDIR).is_dir() else 0
    memory_count = sum(1 for p in (lry / MEMORY_SUBDIR).glob("*.md") if p.is_file()) if (lry / MEMORY_SUBDIR).is_dir() else 0
    priv_dir = lry / PRIVATE_SUBDIR / MEMORY_SUBDIR
    private_memory_count = sum(1 for p in priv_dir.glob("*.md") if p.is_file()) if priv_dir.is_dir() else 0
    archived_count = _count_archived(lry)

    rules_insp = inspect_rules_injection(root)
    notes_path = lry / NOTES_FILE
    notes_text = (
        notes_path.read_text(encoding="utf-8-sig", errors="replace").strip()
        if notes_path.is_file()
        else ""
    )
    notes_chars = len(notes_text)
    wf_index_chars = len(load_workflow_index(root))
    codemap_ptr_chars = len(load_codemap_pointer(root))
    static_total_chars = rules_insp["injected_chars"] + wf_index_chars + codemap_ptr_chars
    dynamic_total_chars = min(notes_chars, NOTES_MAX_CHARS)

    codemap_import_source = _find_codemap_import_source(root)
    health = _build_health_report(
        root, lry, rules_insp, notes_chars, rules_count, codemap_import_source
    )

    return {
        "exists": True,
        "workspace_root": str(root),
        "default_workspace_root": str(default_root) if default_root else None,
        "lry_root": str(lry),
        "counts": {
            "rules": rules_count,
            "workflows": workflows_count,
            "memory": memory_count,
            "private_memory": private_memory_count,
            "archived": archived_count,
        },
        "has_notes": notes_path.is_file(),
        "has_codemap": (lry / CODE_MAP_FILE).is_file(),
        "has_readme": (lry / "README.md").is_file(),
        "has_gitignore": (lry / ".gitignore").is_file(),
        "codemap_import_source": codemap_import_source,
        "budget": {
            "rules_chars": rules_insp["total_chars"],
            "rules_injected_chars": rules_insp["injected_chars"],
            "rules_max_chars": RULES_MAX_CHARS,
            "rules_truncated_count": rules_insp["truncated_count"],
            "rules_dropped_count": rules_insp["dropped_count"],
            "notes_chars": notes_chars,
            "notes_max_chars": NOTES_MAX_CHARS,
            "notes_truncated": notes_chars > NOTES_MAX_CHARS,
            "workflow_index_chars": wf_index_chars,
            "codemap_pointer_chars": codemap_ptr_chars,
            "static_total_chars": static_total_chars,
            "dynamic_total_chars": dynamic_total_chars,
        },
        "health": health,
    }


# === GET / PUT /api/lry/rules ===

@router.get("/rules")
async def list_rules(
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    """列所有 rules 元数据与逐条注入状态（空目录严格返回 {items:[], total:0}）。"""
    root = _resolve_root(workspace)
    if root is None:
        return {"items": [], "total": 0}
    rules_dir = root / LRY_DIR_NAME / RULES_SUBDIR
    if not rules_dir.is_dir():
        return {"items": [], "total": 0}

    insp = inspect_rules_injection(root)
    per_slug = insp["per_slug"]

    items: List[Dict[str, Any]] = []
    for path in sorted(rules_dir.glob("*.md"), key=lambda p: p.name):
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8-sig", errors="replace")
        fm, body = parse_frontmatter(text)
        meta = _file_meta(path)
        slug = path.stem
        sev = _fm_get(fm, "severity") or "unknown"
        topic_fm = _fm_get(fm, "topic")
        h1 = extract_markdown_title(body)
        title = topic_fm if (topic_fm and topic_fm != slug) else (h1 or topic_fm or slug)
        inj = per_slug.get(slug, {"chars": len(text.strip()), "injected_chars": len(text.strip()), "injection_status": "injected"})
        items.append(
            {
                "slug": slug,
                **meta,
                "severity": sev,
                "topic": topic_fm or slug,
                "title": title,
                "added": _fm_get(fm, "added"),
                "by": _fm_get(fm, "by"),
                "has_frontmatter": bool(fm),
                "chars": inj["chars"],
                "injected_chars": inj["injected_chars"],
                "injection_status": inj["injection_status"],
                "preview": extract_markdown_preview(body),
            }
        )
    return {"items": items, "total": len(items)}


@router.get("/rules/{slug}")
async def get_rule(
    slug: str,
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = _safe_subpath(root, RULES_SUBDIR, slug, allow_md_suffix=True)
    text = _read_file_or_404(target)
    fm, body = parse_frontmatter(text)
    clean_slug = slug.removesuffix(".md")
    insp = inspect_rules_injection(root)["per_slug"].get(clean_slug, {})
    topic_fm = _fm_get(fm, "topic")
    h1 = extract_markdown_title(body)
    title = topic_fm if (topic_fm and topic_fm != clean_slug) else (h1 or topic_fm or clean_slug)
    return {
        "slug": clean_slug,
        "path": str(target),
        "content": text,
        "body": body,
        "frontmatter": fm,
        "title": title,
        "severity": _fm_get(fm, "severity") or "unknown",
        "has_frontmatter": bool(fm),
        "chars": insp.get("chars", len(text.strip())),
        "injected_chars": insp.get("injected_chars", len(text.strip())),
        "injection_status": insp.get("injection_status", "injected"),
        **_file_meta(target),
    }


class LryFileWriteRequest(BaseModel):
    content: str
    workspace: Optional[str] = None
    private: bool = False


@router.put("/rules/{slug}")
async def put_rule(slug: str, body: LryFileWriteRequest) -> Dict[str, Any]:
    """新建或保存单个规则文档，并自动同步 INDEX.md 与审计日志。"""
    if not (body.content or "").strip():
        raise HTTPException(status_code=400, detail="规则内容不能为空")
    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = _safe_subpath(root, RULES_SUBDIR, slug, allow_md_suffix=True, create_dir=True)
    existed = target.is_file()
    final_text = body.content.rstrip() + "\n"
    target.write_text(final_text, encoding="utf-8")
    _audit_ui_write(target, tool_name="ui_edit_rule", action="updated" if existed else "created")
    regenerate_index_file(root)
    return await get_rule(slug=slug, workspace=str(root))


# === GET / PUT /api/lry/workflows ===

@router.get("/workflows")
async def list_workflows(
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        return {"items": [], "total": 0}
    wf_dir = root / LRY_DIR_NAME / WORKFLOWS_SUBDIR
    if not wf_dir.is_dir():
        return {"items": [], "total": 0}

    items: List[Dict[str, Any]] = []
    for path in sorted(wf_dir.glob("*.md"), key=lambda p: p.name):
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8-sig", errors="replace")
        fm, body = parse_frontmatter(text)
        meta = _file_meta(path)
        h1 = extract_markdown_title(body)
        items.append(
            {
                "name": path.stem,
                **meta,
                "title": h1 or path.stem,
                "description": _fm_get(fm, "description"),
                "added": _fm_get(fm, "added"),
                "by": _fm_get(fm, "by"),
                "chars": len(text.strip()),
                "preview": extract_markdown_preview(body),
            }
        )
    return {"items": items, "total": len(items)}


@router.get("/workflows/{name}")
async def get_workflow(
    name: str,
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = _safe_subpath(root, WORKFLOWS_SUBDIR, name, allow_md_suffix=True)
    text = _read_file_or_404(target)
    fm, body = parse_frontmatter(text)
    clean_name = name.removesuffix(".md")
    return {
        "name": clean_name,
        "path": str(target),
        "content": text,
        "body": body,
        "frontmatter": fm,
        "title": extract_markdown_title(body) or clean_name,
        "chars": len(text.strip()),
        **_file_meta(target),
    }


@router.put("/workflows/{name}")
async def put_workflow(name: str, body: LryFileWriteRequest) -> Dict[str, Any]:
    if not (body.content or "").strip():
        raise HTTPException(status_code=400, detail="工作流内容不能为空")
    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = _safe_subpath(root, WORKFLOWS_SUBDIR, name, allow_md_suffix=True, create_dir=True)
    existed = target.is_file()
    target.write_text(body.content.rstrip() + "\n", encoding="utf-8")
    _audit_ui_write(target, tool_name="ui_edit_workflow", action="updated" if existed else "created")
    regenerate_index_file(root)
    return await get_workflow(name=name, workspace=str(root))


# === GET / PUT /api/lry/notes ===

@router.get("/notes")
async def get_notes(
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = root / LRY_DIR_NAME / NOTES_FILE
    if not target.is_file():
        return {
            "exists": False,
            "content": "",
            "path": str(target),
            "chars": 0,
            "max_chars": NOTES_MAX_CHARS,
            "truncated": False,
        }
    text = _read_file_or_404(target)
    fm, body = parse_frontmatter(text)
    chars = len(text.strip())
    return {
        "exists": True,
        "path": str(target),
        "content": text,
        "body": body,
        "frontmatter": fm,
        "title": extract_markdown_title(body) or "PROJECT_NOTES.md",
        "chars": chars,
        "max_chars": NOTES_MAX_CHARS,
        "truncated": chars > NOTES_MAX_CHARS,
        **_file_meta(target),
    }


@router.put("/notes")
async def put_notes(body: LryFileWriteRequest) -> Dict[str, Any]:
    if not (body.content or "").strip():
        raise HTTPException(status_code=400, detail="进度笔记内容不能为空")
    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = root / LRY_DIR_NAME / NOTES_FILE
    target.parent.mkdir(parents=True, exist_ok=True)
    existed = target.is_file()
    target.write_text(body.content.rstrip() + "\n", encoding="utf-8")
    _audit_ui_write(target, tool_name="ui_edit_notes", action="updated" if existed else "created")
    regenerate_index_file(root)
    return await get_notes(workspace=str(root))


# === GET / PUT /api/lry/codemap ===

@router.get("/codemap")
async def get_codemap(
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = root / LRY_DIR_NAME / CODE_MAP_FILE
    if not target.is_file():
        return {
            "exists": False,
            "content": "",
            "path": str(target),
            "chars": 0,
            "importable_source": _find_codemap_import_source(root),
        }
    text = _read_file_or_404(target)
    fm, body = parse_frontmatter(text)
    return {
        "exists": True,
        "path": str(target),
        "content": text,
        "body": body,
        "frontmatter": fm,
        "title": extract_markdown_title(body) or "CODE_MAP.md",
        "chars": len(text.strip()),
        **_file_meta(target),
    }


@router.put("/codemap")
async def put_codemap(body: LryFileWriteRequest) -> Dict[str, Any]:
    if not (body.content or "").strip():
        raise HTTPException(status_code=400, detail="代码地图内容不能为空")
    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    target = root / LRY_DIR_NAME / CODE_MAP_FILE
    target.parent.mkdir(parents=True, exist_ok=True)
    existed = target.is_file()
    target.write_text(body.content.rstrip() + "\n", encoding="utf-8")
    _audit_ui_write(target, tool_name="ui_edit_codemap", action="updated" if existed else "created")
    regenerate_index_file(root)
    return await get_codemap(workspace=str(root))


# === GET / PUT /api/lry/memory ===

def _collect_memory_items(mem_dir: Path, *, is_private: bool) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    if not mem_dir.is_dir():
        return out
    for path in mem_dir.glob("*.md"):
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8-sig", errors="replace")
        fm, body = parse_frontmatter(text)
        meta = _file_meta(path)
        topic = _fm_get(fm, "topic")
        h1 = extract_markdown_title(body)
        entry: Dict[str, Any] = {
            "filename": path.name,
            **meta,
            "kind": _fm_get(fm, "kind"),
            "topic": topic,
            "title": h1 or topic or path.stem,
            "added": _fm_get(fm, "added"),
            "by": _fm_get(fm, "by"),
            "chars": len(text.strip()),
            "preview": extract_markdown_preview(body),
        }
        if is_private:
            entry["private"] = True
        out.append(entry)
    return out


@router.get("/memory")
async def list_memory(
    include_private: bool = Query(
        False,
        description="If true, merge .lry/private/memory/ items with `private: true` flag.",
    ),
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        return {"items": [], "total": 0}

    items = _collect_memory_items(root / LRY_DIR_NAME / MEMORY_SUBDIR, is_private=False)
    if include_private:
        items.extend(_collect_memory_items(lry_private_memory_dir(root), is_private=True))

    items.sort(key=lambda x: x.get("filename", ""), reverse=True)
    return {"items": items, "total": len(items)}


@router.get("/memory/{filename}")
async def get_memory_file(
    filename: str,
    private: bool = Query(
        False,
        description="If true, read from .lry/private/memory/ instead of the public memory dir.",
    ),
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    if not filename.endswith(".md"):
        filename = f"{filename}.md"

    if private:
        target = _safe_private_memory_path(root, filename, create_dir=False)
    else:
        target = _safe_subpath(root, MEMORY_SUBDIR, filename, allow_md_suffix=True)

    text = _read_file_or_404(target)
    fm, body = parse_frontmatter(text)
    response: Dict[str, Any] = {
        "filename": filename,
        "path": str(target),
        "content": text,
        "body": body,
        "frontmatter": fm,
        "title": extract_markdown_title(body) or _fm_get(fm, "topic") or target.stem,
        "chars": len(text.strip()),
        **_file_meta(target),
    }
    if private:
        response["private"] = True
    return response


@router.put("/memory/{filename}")
async def put_memory_file(filename: str, body: LryFileWriteRequest) -> Dict[str, Any]:
    if not (body.content or "").strip():
        raise HTTPException(status_code=400, detail="记忆内容不能为空")
    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    if not filename.endswith(".md"):
        filename = f"{filename}.md"
    if body.private:
        ensure_lry_gitignore(root)
        target = _safe_private_memory_path(root, filename, create_dir=True)
    else:
        target = _safe_subpath(root, MEMORY_SUBDIR, filename, allow_md_suffix=True, create_dir=True)
    existed = target.is_file()
    target.write_text(body.content.rstrip() + "\n", encoding="utf-8")
    _audit_ui_write(target, tool_name="ui_edit_memory", action="updated" if existed else "created")
    regenerate_index_file(root)
    return await get_memory_file(filename=filename, private=body.private, workspace=str(root))


# === 归档回收站：GET /api/lry/archive, POST /api/lry/archive, POST /api/lry/restore ===

class ArchiveActionRequest(BaseModel):
    kind: Literal["rule", "workflow", "memory"]
    name: str
    workspace: Optional[str] = None


def _collect_archive_dir(
    directory: Path, *, kind: str, is_private: bool
) -> List[Dict[str, Any]]:
    if not directory.is_dir():
        return []
    out: List[Dict[str, Any]] = []
    for path in directory.glob("*.md"):
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8-sig", errors="replace")
        fm, body = parse_frontmatter(text)
        meta = _file_meta(path)
        original = _strip_archived_suffix(path.name)
        title = (
            _fm_get(fm, "topic")
            or extract_markdown_title(body)
            or Path(original).stem
        )
        out.append(
            {
                "kind": kind,
                "filename": path.name,
                "original_name": original,
                "title": title,
                "private": is_private,
                "severity": _fm_get(fm, "severity"),
                "chars": len(text.strip()),
                "preview": extract_markdown_preview(body),
                **meta,
            }
        )
    return out


@router.get("/archive")
async def list_archive(
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        return {"items": [], "total": 0}
    arch = root / LRY_DIR_NAME / ARCHIVE_SUBDIR
    if not arch.is_dir():
        return {"items": [], "total": 0}
    items: List[Dict[str, Any]] = []
    items.extend(_collect_archive_dir(arch / RULES_SUBDIR, kind="rule", is_private=False))
    items.extend(_collect_archive_dir(arch / WORKFLOWS_SUBDIR, kind="workflow", is_private=False))
    items.extend(_collect_archive_dir(arch / MEMORY_SUBDIR, kind="memory", is_private=False))
    items.extend(
        _collect_archive_dir(
            arch / PRIVATE_SUBDIR / MEMORY_SUBDIR, kind="memory", is_private=True
        )
    )
    items.sort(key=lambda x: x.get("mtime", 0), reverse=True)
    return {"items": items, "total": len(items)}


@router.get("/archive/{kind}/{filename}")
async def get_archived_file(
    kind: Literal["rule", "workflow", "memory"],
    filename: str,
    private: bool = Query(False),
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    root = _resolve_root(workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    _validate_safe_name(filename)
    if not filename.endswith(".md"):
        filename = f"{filename}.md"
    arch_root = root / LRY_DIR_NAME / ARCHIVE_SUBDIR
    if kind == "rule":
        base_dir = (arch_root / RULES_SUBDIR).resolve()
    elif kind == "workflow":
        base_dir = (arch_root / WORKFLOWS_SUBDIR).resolve()
    else:
        base_dir = (
            (arch_root / PRIVATE_SUBDIR / MEMORY_SUBDIR).resolve()
            if private
            else (arch_root / MEMORY_SUBDIR).resolve()
        )
    if not base_dir.is_dir():
        raise HTTPException(status_code=404, detail="archive directory does not exist")
    target = (base_dir / filename).resolve()
    try:
        target.relative_to(base_dir)
    except ValueError:
        raise HTTPException(status_code=400, detail="path escapes archive directory")
    text = _read_file_or_404(target)
    fm, body = parse_frontmatter(text)
    original = _strip_archived_suffix(filename)
    return {
        "kind": kind,
        "filename": filename,
        "original_name": original,
        "private": private,
        "path": str(target),
        "content": text,
        "body": body,
        "frontmatter": fm,
        "title": _fm_get(fm, "topic") or extract_markdown_title(body) or Path(original).stem,
        "chars": len(text.strip()),
        **_file_meta(target),
    }


@router.post("/archive")
async def archive_item(body: ArchiveActionRequest) -> Dict[str, Any]:
    """软归档单条规则 / 工作流 / 记忆到 .lry/archive/（可一键恢复）。"""
    from backend.lry_workspace_tools import archive_lry_file

    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")

    def _run() -> Dict[str, Any]:
        with _workspace_context(root):
            ensure_lry_gitignore(root)
            raw = archive_lry_file(kind=body.kind, name=body.name, agent_id="user-ui")
        return json.loads(raw)

    result = await asyncio.to_thread(_run)
    if not result.get("success"):
        raise HTTPException(status_code=400, detail=result.get("error") or "归档失败")
    return result


@router.post("/restore")
async def restore_item(body: ArchiveActionRequest) -> Dict[str, Any]:
    """从 .lry/archive/ 恢复规则 / 工作流 / 记忆。"""
    from backend.lry_workspace_tools import restore_lry_file

    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")

    def _run() -> Dict[str, Any]:
        with _workspace_context(root):
            raw = restore_lry_file(kind=body.kind, name=body.name, agent_id="user-ui")
        return json.loads(raw)

    result = await asyncio.to_thread(_run)
    if not result.get("success"):
        raise HTTPException(status_code=400, detail=result.get("error") or "恢复失败")
    return result


# === 编译后 Prompt 透视 / 审计时间线 / 初始化 / 健康修复 ===

@router.get("/compiled-prompt")
async def get_compiled_prompt(
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    """返回下一轮对话实际注入模型的 .lry/ 静态缓存段与动态段原文。"""
    root = _resolve_root(workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")

    rules_text = load_project_rules(root)
    wf_text = load_workflow_index(root)
    codemap_text = load_codemap_pointer(root)
    static_parts = [p for p in (rules_text, wf_text, codemap_text) if p]
    static_text = "\n\n---\n\n".join(static_parts)
    dynamic_text = load_project_notes(root)

    return {
        "workspace_root": str(root),
        "static_text": static_text,
        "dynamic_text": dynamic_text,
        "static_chars": len(static_text),
        "dynamic_chars": len(dynamic_text),
        "static_approx_tokens": round(len(static_text) * 0.5),
        "dynamic_approx_tokens": round(len(dynamic_text) * 0.5),
        "rules_max_chars": RULES_MAX_CHARS,
        "notes_max_chars": NOTES_MAX_CHARS,
        "has_truncation": "<!-- WARNING:" in static_text or "<!-- WARNING:" in dynamic_text,
    }


@router.get("/audit")
async def get_lry_audit(
    limit: int = Query(50, ge=1, le=200),
    workspace: Optional[str] = Query(None),
) -> Dict[str, Any]:
    """读取 data_dir/lry_writes.jsonl 中与当前工作区相关的最近写入审计记录。"""
    from backend import paths

    root = _resolve_root(workspace)
    jsonl_path = paths.data_dir() / "lry_writes.jsonl"
    if not jsonl_path.is_file():
        return {"items": [], "total": 0}

    root_norm = str(root.resolve()).lower() if root else None
    records: List[Dict[str, Any]] = []
    try:
        lines = jsonl_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return {"items": [], "total": 0}

    for line in reversed(lines):
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        raw_path = str(rec.get("path") or "")
        rel_path = raw_path
        if root_norm and raw_path:
            try:
                p_res = Path(raw_path).resolve()
                if not str(p_res).lower().startswith(root_norm):
                    continue
                rel_path = str(p_res.relative_to(root.resolve())).replace("\\", "/")
            except Exception:
                pass
        records.append(
            {
                "ts": rec.get("ts"),
                "agent_id": rec.get("agent_id") or "unknown",
                "session_id": rec.get("session_id"),
                "tool_name": rec.get("tool_name") or "",
                "action": rec.get("action") or "updated",
                "path": raw_path,
                "relative_path": rel_path,
            }
        )
        if len(records) >= limit:
            break

    return {"items": records, "total": len(records)}


class WorkspaceInitRequest(BaseModel):
    workspace: Optional[str] = None


@router.post("/init")
async def init_lry_workspace(body: WorkspaceInitRequest) -> Dict[str, Any]:
    """为尚未初始化的项目创建标准 `.lry/` 骨架。"""
    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")
    lry = root / LRY_DIR_NAME
    (lry / RULES_SUBDIR).mkdir(parents=True, exist_ok=True)
    (lry / WORKFLOWS_SUBDIR).mkdir(parents=True, exist_ok=True)
    (lry / MEMORY_SUBDIR).mkdir(parents=True, exist_ok=True)
    ensure_lry_gitignore(root)
    regenerate_index_file(root)
    return {"success": True, "workspace_root": str(root), "lry_root": str(lry)}


class HealthFixRequest(BaseModel):
    action: Literal["sync_index", "import_codemap"]
    workspace: Optional[str] = None


@router.post("/health/fix")
async def fix_lry_health(body: HealthFixRequest) -> Dict[str, Any]:
    """执行健康检查项的一键安全修复。"""
    root = _resolve_root(body.workspace)
    if root is None:
        raise HTTPException(status_code=404, detail="workspace root unresolved")

    if body.action == "sync_index":
        result_path = regenerate_index_file(root)
        if result_path is None:
            raise HTTPException(
                status_code=400,
                detail="未写入 INDEX.md（可能不存在 .lry/ 目录或 INDEX.md 为用户手写版本）",
            )
        _audit_ui_write(result_path, tool_name="ui_sync_index", action="updated")
        return {"success": True, "action": "sync_index", "path": str(result_path)}

    if body.action == "import_codemap":
        src_rel = _find_codemap_import_source(root)
        if not src_rel:
            raise HTTPException(status_code=404, detail="未找到可导入的 CODE_MAP.md 源文件")
        src = root / src_rel
        dst = root / LRY_DIR_NAME / CODE_MAP_FILE
        dst.parent.mkdir(parents=True, exist_ok=True)
        content = src.read_text(encoding="utf-8-sig")
        dst.write_text(content, encoding="utf-8")
        _audit_ui_write(dst, tool_name="ui_import_codemap", action="created")
        regenerate_index_file(root)
        return {
            "success": True,
            "action": "import_codemap",
            "source": src_rel,
            "path": str(dst),
        }

    raise HTTPException(status_code=400, detail=f"unsupported action: {body.action}")


# === POST /api/lry/council-notes（保留既有议事厅沉淀契约） ===

class CouncilNoteSaveRequest(BaseModel):
    topic: str
    content: str
    target: Literal["memory", "notes"] = "memory"
    workspace_path: Optional[str] = None
    session_id: Optional[str] = None
    participants: Optional[List[str]] = None
    private: bool = False


def _slugify_council_topic(raw_topic: str) -> str:
    """将议题名规范化为符合 lry_workspace_tools 的 kebab-case slug（纯中文标题附稳定短哈希）。"""
    text = (raw_topic or "").strip()
    ascii_part = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    if ascii_part and re.match(r"^[a-z0-9]", ascii_part):
        slug = ascii_part[:48].rstrip("-")
        if len(slug) >= 2:
            return slug
    digest = hashlib.sha1((text or "council").encode("utf-8")).hexdigest()[:8]
    return f"council-{digest}"


def _write_council_note_sync(body: CouncilNoteSaveRequest) -> Dict[str, Any]:
    from backend.lry_workspace_tools import save_project_memory, update_project_notes
    from backend.tools.builtin.file_tools import _current_working_directory_var

    wd_token = None
    resolved_ws: Optional[Path] = None
    if body.workspace_path and body.workspace_path.strip():
        candidate = Path(body.workspace_path.strip()).expanduser().resolve()
        if not candidate.exists() or not candidate.is_dir():
            raise HTTPException(status_code=400, detail=f"工作区目录不存在: {candidate}")
        resolved_ws = candidate
        wd_token = _current_working_directory_var.set(str(candidate))
    else:
        resolved_ws = resolve_workspace_root()
        if resolved_ws is None:
            raise HTTPException(status_code=400, detail="未能解析项目工作区路径")

    by_label = "council"
    if body.participants:
        cleaned_names = [str(p).strip() for p in body.participants if str(p).strip()]
        if cleaned_names:
            by_label = ",".join(cleaned_names[:8])

    try:
        if body.target == "notes":
            raw_result = update_project_notes(
                content=body.content,
                append=True,
                auto_archive=True,
                agent_id=by_label,
                session_id=body.session_id,
            )
        else:
            slug = _slugify_council_topic(body.topic)
            raw_result = save_project_memory(
                topic=slug,
                content=body.content,
                kind="adr",
                private=bool(body.private),
                agent_id=by_label,
                session_id=body.session_id,
            )
    finally:
        if wd_token is not None:
            _current_working_directory_var.reset(wd_token)

    try:
        parsed = json.loads(raw_result)
    except Exception:
        parsed = {"error": raw_result}

    if not parsed.get("success"):
        raise HTTPException(status_code=400, detail=parsed.get("error") or "写入 .lry/ 失败")

    saved_path = Path(str(parsed.get("path", "")))
    rel_path = str(saved_path)
    if resolved_ws is not None:
        try:
            rel_path = str(saved_path.resolve().relative_to(resolved_ws.resolve())).replace("\\", "/")
        except ValueError:
            rel_path = str(saved_path)

    return {
        "success": True,
        "target": body.target,
        "action": parsed.get("action", "created"),
        "path": str(saved_path),
        "relative_path": rel_path,
        "workspace_root": str(resolved_ws) if resolved_ws else None,
        "archived_to": parsed.get("archived_to"),
    }


@router.post("/council-notes")
async def save_council_note(body: CouncilNoteSaveRequest) -> Dict[str, Any]:
    """将议事厅决议纪要一键沉淀到当前工作区的 `.lry/memory/`（ADR）或 `.lry/PROJECT_NOTES.md`。"""
    if not (body.content or "").strip():
        raise HTTPException(status_code=400, detail="纪要内容不能为空")
    return await asyncio.to_thread(_write_council_note_sync, body)


__all__ = ["router"]
