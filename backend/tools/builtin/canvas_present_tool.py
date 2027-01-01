"""canvas_present：让 agent 主动把多图卡片、HTML/SVG、网页或 Markdown 推到右侧共创画布。

协议：
- 返回带 `_runtime_block: "canvas_artifact"` sentinel 的 JSON 字符串
  （与 `browser_preview` / `generated_image` / `file_diff` / `ask_user_question` 同源）。
- 不可变版本快照（V1.1）：
  - 本地图片按 SHA-256 固化到会话专属 `canvas_snapshots/blobs/`，同名覆盖原图多次后，
    v1/v2/v3 依然各自返回当时的原始图片；
  - 本地 HTML/SVG 入口文件及其相对依赖资源固化到 `canvas_snapshots/revs/{canvas_id}/`，
    同名覆盖 `demo.html` 多次后，各历史版本仍各自返回当时的快照且重启后端可自动恢复。
- 安全边界：
  - URL 仅放行 http/https（复用 browser_preview_tool._validate_url）
  - 本地文件/图片路径严格校验在会话 outputs 或绑定 workspace 内（复用 canvas_routes 安全解析器），
    屏蔽 `.env` / `.git` / 密钥等敏感文件与路径穿越。
"""
from __future__ import annotations

import json
import logging
import re
import time
import uuid
from typing import Any, Dict, List, Optional
from urllib.parse import quote, urlparse

from fastapi import HTTPException

from backend.routes.canvas_routes import (
    ALLOWED_IMAGE_EXTS,
    ALLOWED_PREVIEW_EXTS,
    compute_root_binding,
    create_ephemeral_preview,
    issue_file_root_token,
    resolve_safe_session_file,
    resolve_session_snapshot_root,
    snapshot_blob_from_file,
    snapshot_html_revision_from_file,
    snapshot_inline_revision,
)
from backend.tools.builtin.browser_preview_tool import _DEV_PORTS, _validate_url

logger = logging.getLogger(__name__)

_ALLOWED_KINDS = frozenset({"gallery", "html", "svg", "web", "markdown"})
_ALLOWED_VIEWPORTS = frozenset({"desktop", "tablet", "mobile", "card"})
_MAX_INLINE_CHARS = 300_000
_MAX_GALLERY_IMAGES = 32
_SLUG_UNSAFE_RE = re.compile(r"[^a-zA-Z0-9_\u4e00-\u9fff-]+")


def _slugify_artifact_id(kind: str, title: str, fallback: str = "") -> str:
    seed = (fallback or title or kind).strip().lower()
    cleaned = _SLUG_UNSAFE_RE.sub("-", seed).strip("-")[:48]
    return cleaned or f"{kind}-{uuid.uuid4().hex[:6]}"


def _is_remote_or_data_image(value: str) -> bool:
    low = value.strip().lower()
    return low.startswith("http://") or low.startswith("https://") or low.startswith("data:image/")


async def _normalize_gallery_images(
    images: Any,
    file_path: Optional[str],
    url: Optional[str],
    session_id: Optional[str],
) -> tuple[List[Dict[str, Any]], Optional[str]]:
    raw_list: List[Any] = []
    if isinstance(images, list) and images:
        raw_list = images[:_MAX_GALLERY_IMAGES]
    elif file_path:
        raw_list = [{"path": file_path}]
    elif url:
        raw_list = [{"url": url}]

    if not raw_list:
        return [], "gallery requires non-empty 'images' list (or 'file_path' / 'url')"

    snapshot_root = None
    normalized: List[Dict[str, Any]] = []
    for idx, item in enumerate(raw_list):
        if isinstance(item, str):
            raw_ref = item.strip()
            item_title = ""
            item_caption = ""
        elif isinstance(item, dict):
            raw_ref = str(item.get("path") or item.get("url") or item.get("src") or "").strip()
            item_title = str(item.get("title") or "").strip()[:80]
            item_caption = str(item.get("caption") or "").strip()[:240]
        else:
            continue

        if not raw_ref:
            continue

        if _is_remote_or_data_image(raw_ref):
            normalized.append({
                "id": f"img-{idx + 1}",
                "url": raw_ref,
                "title": item_title or f"#{idx + 1}",
                "caption": item_caption,
            })
            continue

        # 本地路径：要求绑定会话并做严格沙盒路径校验 + 内容寻址不可变快照
        if not session_id:
            return [], f"local image path '{raw_ref}' requires an active session_id"
        try:
            resolved_file, root_kind, matched_root, rel_posix = await resolve_safe_session_file(
                session_id,
                raw_ref,
                allowed_exts=ALLOWED_IMAGE_EXTS,
                must_exist=True,
            )
            if snapshot_root is None:
                snapshot_root = await resolve_session_snapshot_root(session_id)
            blob_name, _ = snapshot_blob_from_file(resolved_file, snapshot_root)
        except HTTPException as exc:
            return [], f"image #{idx + 1} rejected ({raw_ref}): {exc.detail}"
        except (OSError, ValueError) as exc:
            return [], f"image #{idx + 1} snapshot failed ({raw_ref}): {exc}"

        canonical_ref = (
            f"/mnt/user-data/outputs/{rel_posix}"
            if root_kind == "outputs"
            else rel_posix
        )
        snapshot_url = (
            f"/sessions/{quote(session_id, safe='')}/canvas-snapshot/blob/{quote(blob_name, safe='')}"
        )
        normalized.append({
            "id": f"img-{idx + 1}",
            "url": snapshot_url,
            "asset_path": canonical_ref,
            "snapshot_blob": blob_name,
            "root_kind": root_kind,
            "source_root": root_kind,
            "source_rel_path": rel_posix,
            "source_binding": compute_root_binding(matched_root),
            "title": item_title or resolved_file.name,
            "caption": item_caption,
        })

    if not normalized:
        return [], "no valid images resolved for gallery"
    return normalized, None


async def canvas_present_tool(
    kind: str,
    title: Optional[str] = None,
    artifact_id: Optional[str] = None,
    summary: Optional[str] = None,
    viewport: Optional[str] = None,
    images: Optional[List[Any]] = None,
    content: Optional[str] = None,
    file_path: Optional[str] = None,
    url: Optional[str] = None,
    agent_id: Optional[str] = None,
    session_id: Optional[str] = None,
) -> str:
    norm_kind = str(kind or "").strip().lower()
    if norm_kind not in _ALLOWED_KINDS:
        return json.dumps(
            {"error": f"invalid kind {kind!r}; expected one of {sorted(_ALLOWED_KINDS)}"},
            ensure_ascii=False,
        )

    norm_viewport = str(viewport or "").strip().lower()
    if norm_viewport not in _ALLOWED_VIEWPORTS:
        norm_viewport = ""

    clean_title = (title or "").strip()[:80]
    clean_summary = (summary or "").strip()[:240]
    canvas_id = f"cvs_{uuid.uuid4().hex[:10]}"

    payload: Dict[str, Any] = {
        "_runtime_block": "canvas_artifact",
        "canvas_id": canvas_id,
        "kind": norm_kind,
        "title": clean_title,
        "summary": clean_summary,
        "viewport": norm_viewport or None,
        "ts": time.time(),
        "agent_id": agent_id,
        "session_id": session_id,
    }

    if norm_kind == "gallery":
        norm_images, err = await _normalize_gallery_images(images, file_path, url, session_id)
        if err:
            return json.dumps({"error": err}, ensure_ascii=False)
        payload["title"] = clean_title or (
            norm_images[0]["title"] if len(norm_images) == 1 else f"图集 ({len(norm_images)} 张)"
        )
        payload["artifact_id"] = (artifact_id or "").strip()[:64] or _slugify_artifact_id(
            "gallery", payload["title"]
        )
        payload["images"] = norm_images
        payload["instruction"] = (
            f"已在右侧共创画布展示图集「{payload['title']}」（共 {len(norm_images)} 张，已生成不可变版本快照）。"
            f"后续若修改同一组卡片，请复用 artifact_id='{payload['artifact_id']}' 以便自动生成新版本供用户对比。"
        )
        return json.dumps(payload, ensure_ascii=False)

    if norm_kind in ("html", "svg"):
        src_text = (content or "") if isinstance(content, str) else ""
        resolved_rel_path: Optional[str] = None
        resolved_root_kind: Optional[str] = None
        resolved_source_rel: Optional[str] = None
        resolved_source_binding: Optional[str] = None
        preview_url: Optional[str] = None
        snapshot_id: Optional[str] = None
        snapshot_entry: Optional[str] = None
        snapshot_warnings: list[str] = []

        if file_path and str(file_path).strip():
            if not session_id:
                return json.dumps(
                    {"error": "file_path requires an active session_id"},
                    ensure_ascii=False,
                )
            try:
                resolved_file, root_kind, matched_root, rel_posix = await resolve_safe_session_file(
                    session_id,
                    str(file_path).strip(),
                    allowed_exts=ALLOWED_PREVIEW_EXTS,
                    must_exist=True,
                )
                snapshot_root = await resolve_session_snapshot_root(session_id)
                rev_root, snapshot_warnings = snapshot_html_revision_from_file(
                    resolved_file,
                    matched_root,
                    rel_posix,
                    snapshot_root,
                    canvas_id,
                )
            except HTTPException as exc:
                return json.dumps({"error": f"file_path rejected: {exc.detail}"}, ensure_ascii=False)
            except (OSError, ValueError) as exc:
                return json.dumps({"error": f"snapshot creation failed: {exc}"}, ensure_ascii=False)

            resolved_rel_path = (
                f"/mnt/user-data/outputs/{rel_posix}" if root_kind == "outputs" else rel_posix
            )
            resolved_root_kind = root_kind
            resolved_source_rel = rel_posix
            resolved_source_binding = compute_root_binding(matched_root)
            snapshot_id = canvas_id
            snapshot_entry = rel_posix
            token = issue_file_root_token(
                rev_root,
                session_id=session_id,
                root_kind=f"snapshot:{canvas_id}",
            )
            preview_url = f"/canvas/files/{token}/{rel_posix}"
            if not src_text:
                try:
                    raw_text = resolved_file.read_text(encoding="utf-8", errors="replace")
                    src_text = raw_text[:_MAX_INLINE_CHARS]
                except OSError:
                    src_text = ""
            if not clean_title:
                clean_title = resolved_file.name
        elif src_text.strip():
            if len(src_text) > _MAX_INLINE_CHARS:
                return json.dumps(
                    {"error": f"inline content too large (max {_MAX_INLINE_CHARS} chars); write to a file and pass file_path instead"},
                    ensure_ascii=False,
                )
            try:
                token = create_ephemeral_preview(
                    src_text,
                    fmt=norm_kind,
                    title=clean_title or norm_kind.upper(),
                    session_id=session_id or "",
                )
                preview_url = f"/canvas/ephemeral/{token}"
            except ValueError as exc:
                return json.dumps({"error": str(exc)}, ensure_ascii=False)
            # 若有活跃会话，同步把内联源码落盘快照，重启后端也能直接恢复
            if session_id:
                try:
                    snapshot_root = await resolve_session_snapshot_root(session_id)
                    _, entry_name = snapshot_inline_revision(
                        src_text,
                        norm_kind,
                        clean_title or norm_kind.upper(),
                        snapshot_root,
                        canvas_id,
                    )
                    snapshot_id = canvas_id
                    snapshot_entry = entry_name
                except Exception:
                    snapshot_id = None
                    snapshot_entry = None
        else:
            return json.dumps(
                {"error": f"kind={norm_kind!r} requires 'content' or 'file_path'"},
                ensure_ascii=False,
            )

        payload["title"] = clean_title or ("SVG 预览" if norm_kind == "svg" else "HTML 实时预览")
        payload["artifact_id"] = (artifact_id or "").strip()[:64] or _slugify_artifact_id(
            norm_kind, payload["title"], resolved_rel_path or ""
        )
        payload["format"] = norm_kind
        payload["content"] = src_text
        payload["file_path"] = resolved_rel_path
        payload["root_kind"] = resolved_root_kind
        payload["source_root"] = resolved_root_kind
        payload["source_rel_path"] = resolved_source_rel
        payload["source_binding"] = resolved_source_binding
        payload["snapshot_id"] = snapshot_id
        payload["snapshot_entry"] = snapshot_entry
        if snapshot_warnings:
            payload["snapshot_warnings"] = snapshot_warnings
        payload["preview_url"] = preview_url
        payload["instruction"] = (
            f"已在右侧共创画布实时渲染「{payload['title']}」（{norm_kind.upper()}，已固化版本快照）。"
            f"用户可切换预览/源码/手机视口。后续迭代请复用 artifact_id='{payload['artifact_id']}'。"
        )
        return json.dumps(payload, ensure_ascii=False)

    if norm_kind == "web":
        clean_url = (url or "").strip()
        ok, reason = _validate_url(clean_url)
        if not ok:
            return json.dumps({"error": f"URL rejected: {reason}"}, ensure_ascii=False)
        parsed = urlparse(clean_url)
        is_localhost = parsed.hostname in ("localhost", "127.0.0.1", "0.0.0.0", "::1")
        is_dev_port = bool(parsed.port and parsed.port in _DEV_PORTS)
        default_name = f"{parsed.hostname}{f':{parsed.port}' if parsed.port else ''}{parsed.path or ''}"[:60]

        payload["title"] = clean_title or default_name
        payload["artifact_id"] = (artifact_id or "").strip()[:64] or _slugify_artifact_id(
            "web", f"{parsed.hostname}-{parsed.port or ''}"
        )
        payload["url"] = clean_url
        payload["is_localhost"] = is_localhost
        payload["is_dev_port"] = is_dev_port
        payload["instruction"] = (
            f"已在右侧共创画布打开网页调试视图「{payload['title']}」（{clean_url}）。"
            "用户可直接在画布内切路由、切换桌面/手机视口或刷新。"
        )
        return json.dumps(payload, ensure_ascii=False)

    # markdown
    md_text = (content or "") if isinstance(content, str) else ""
    md_rel_path: Optional[str] = None
    md_root_kind: Optional[str] = None
    md_source_rel: Optional[str] = None
    md_source_binding: Optional[str] = None
    if file_path and str(file_path).strip():
        if not session_id:
            return json.dumps({"error": "file_path requires an active session_id"}, ensure_ascii=False)
        try:
            resolved_file, root_kind, matched_root, rel_posix = await resolve_safe_session_file(
                session_id,
                str(file_path).strip(),
                allowed_exts=frozenset({".md", ".txt"}),
                must_exist=True,
            )
            md_rel_path = f"/mnt/user-data/outputs/{rel_posix}" if root_kind == "outputs" else rel_posix
            md_root_kind = root_kind
            md_source_rel = rel_posix
            md_source_binding = compute_root_binding(matched_root)
            if not md_text:
                md_text = resolved_file.read_text(encoding="utf-8", errors="replace")[:_MAX_INLINE_CHARS]
            if not clean_title:
                clean_title = resolved_file.name
        except HTTPException as exc:
            return json.dumps({"error": f"file_path rejected: {exc.detail}"}, ensure_ascii=False)
        except OSError as exc:
            return json.dumps({"error": f"failed reading markdown file: {exc}"}, ensure_ascii=False)
    elif not md_text.strip():
        return json.dumps({"error": "kind='markdown' requires 'content' or 'file_path'"}, ensure_ascii=False)

    payload["title"] = clean_title or "文档预览"
    payload["artifact_id"] = (artifact_id or "").strip()[:64] or _slugify_artifact_id(
        "markdown", payload["title"], md_rel_path or ""
    )
    payload["content"] = md_text[:_MAX_INLINE_CHARS]
    payload["file_path"] = md_rel_path
    payload["root_kind"] = md_root_kind
    payload["source_root"] = md_root_kind
    payload["source_rel_path"] = md_source_rel
    payload["source_binding"] = md_source_binding
    payload["instruction"] = (
        f"已在右侧共创画布打开文档「{payload['title']}」。"
        f"后续修改请复用 artifact_id='{payload['artifact_id']}'。"
    )
    return json.dumps(payload, ensure_ascii=False)


_CONTEXT_KEYS = {"session_id", "llm_client", "trace_id", "agent_id"}


async def _handle_canvas_present(**kwargs: Any) -> str:
    args = {k: v for k, v in kwargs.items() if k not in _CONTEXT_KEYS}
    return await canvas_present_tool(
        kind=args.get("kind", ""),
        title=args.get("title"),
        artifact_id=args.get("artifact_id"),
        summary=args.get("summary"),
        viewport=args.get("viewport"),
        images=args.get("images"),
        content=args.get("content"),
        file_path=args.get("file_path"),
        url=args.get("url"),
        agent_id=kwargs.get("agent_id"),
        session_id=kwargs.get("session_id"),
    )


__all__ = ["canvas_present_tool", "_handle_canvas_present"]
