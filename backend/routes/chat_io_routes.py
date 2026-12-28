"""聊天 I/O、附件上传、审批回流、目录打开与系统健康检查路由。

从 ``backend/main.py`` 拆出（Stage 2 路由瘦身），路径、校验与返回结构 100% 保持一致。
"""
from __future__ import annotations

import asyncio
import logging
import mimetypes
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

from backend import paths
from backend.agent_config import get_agent_manager as _default_get_agent_manager
from backend.session import get_session_manager as _default_get_session_manager

logger = logging.getLogger(__name__)
router = APIRouter(tags=["chat-io-health"])


def _get_session_manager():
    m = sys.modules.get("backend.main")
    if m is not None and hasattr(m, "get_session_manager"):
        return m.get_session_manager()
    return _default_get_session_manager()


def _get_agent_manager():
    m = sys.modules.get("backend.main")
    if m is not None and hasattr(m, "get_agent_manager"):
        return m.get_agent_manager()
    return _default_get_agent_manager()

_UPLOAD_MAX_SIZE = 50 * 1024 * 1024  # 50 MB（普通附件上限）
_UPLOAD_VIDEO_MAX_SIZE = 100 * 1024 * 1024  # 100 MB（视频附件上限）
_UPLOAD_FILENAME_UNSAFE_RE = re.compile(r"[^\w\u4e00-\u9fff.\-]+")
_AUDIO_ATTACHMENT_EXTS = frozenset({
    ".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac",
    ".opus", ".wma", ".aiff", ".mpga", ".amr", ".webm",
})
_VIDEO_ATTACHMENT_EXTS = frozenset({
    ".mp4", ".mov", ".avi", ".mkv", ".wmv", ".flv", ".m4v", ".mpeg", ".mpg",
})
_IMAGE_ATTACHMENT_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp",
    ".svg", ".ico", ".tiff", ".tif", ".heic", ".heif",
})


def _is_audio_attachment_path(path: str) -> bool:
    return Path(str(path or "")).suffix.lower() in _AUDIO_ATTACHMENT_EXTS


def _is_video_attachment_path(path: str) -> bool:
    return Path(str(path or "")).suffix.lower() in _VIDEO_ATTACHMENT_EXTS


def _is_image_attachment_path(path: str) -> bool:
    return Path(str(path or "")).suffix.lower() in _IMAGE_ATTACHMENT_EXTS


def _build_chat_attachment_footer(attachments: List[str], *, has_vision: bool) -> str:
    if not attachments:
        return ""
    image_paths = [p for p in attachments if _is_image_attachment_path(p)]
    video_paths = [p for p in attachments if _is_video_attachment_path(p)]
    non_image_paths = [p for p in attachments if not _is_image_attachment_path(p)]
    bullet_lines = "\n".join(f"- {p}" for p in attachments)

    if image_paths and not has_vision and not non_image_paths:
        return (
            f"\n\n[附件 / 用户上传]\n{bullet_lines}\n"
            "（当前模型无 vision 能力，无法识别图片内容。如需生成或编辑图片，可使用已装载的技能）"
        )

    footer = f"\n\n[附件 / 用户上传，请用 read_file 工具读取]\n{bullet_lines}"
    if (image_paths or video_paths) and not has_vision:
        if video_paths and image_paths:
            footer += "\n（当前模型无 vision 能力，无法识别图片和视频画面；视频元信息/音频/文档/文本附件仍可用 read_file 读取）"
        elif video_paths:
            footer += "\n（当前模型无 vision 能力，无法识别视频画面；视频元信息/音频/文档/文本附件仍可用 read_file 读取）"
        else:
            footer += "\n（当前模型无 vision 能力，无法识别图片内容；音频/文档/文本附件仍可用 read_file 读取）"
    return footer


def _sanitize_upload_filename(name: str) -> str:
    """上传文件名安全化：防 path traversal / 保留扩展名 / 清理特殊字符。"""
    name = os.path.basename((name or "").strip())
    if not name:
        return "upload.bin"
    stem, dot, ext = name.rpartition(".")
    if not dot:
        stem, ext = name, ""
    stem = _UPLOAD_FILENAME_UNSAFE_RE.sub("_", stem).strip("._-") or "upload"
    if len(stem) > 80:
        stem = stem[:80]
    if ext:
        ext = _UPLOAD_FILENAME_UNSAFE_RE.sub("", ext)[:10]
        return f"{stem}.{ext}" if ext else stem
    return stem


@router.post("/chat/upload")
async def chat_upload(file: UploadFile = File(...)):
    """前端聊天输入框上传的文件落盘到 data/uploads/ 并返回绝对路径。"""
    if not file or not file.filename:
        raise HTTPException(status_code=400, detail="No file provided")

    is_video_upload = (
        _is_video_attachment_path(file.filename)
        or (file.content_type or "").lower().startswith("video/")
    )
    max_upload_size = _UPLOAD_VIDEO_MAX_SIZE if is_video_upload else _UPLOAD_MAX_SIZE
    chunks: List[bytes] = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_upload_size:
            await file.close()
            raise HTTPException(
                status_code=413,
                detail=(
                    f"File too large: {total / 1024 / 1024:.1f} MB exceeds "
                    f"{max_upload_size / 1024 / 1024:.0f} MB limit"
                ),
            )
        chunks.append(chunk)
    content = b"".join(chunks)

    safe_name = _sanitize_upload_filename(file.filename)
    timestamp = int(time.time() * 1000)
    dest = paths.uploads_dir() / f"{timestamp}_{safe_name}"
    dest.write_bytes(content)

    logger.info("[CHAT-UPLOAD] saved: %s (%s bytes, original=%r)", dest, total, file.filename)
    return {
        "path": str(dest.resolve()),
        "original_name": file.filename,
        "size": total,
        "mime": file.content_type or "application/octet-stream",
    }


class _AskAnswerItem(BaseModel):
    question: str
    answer: str


class _AskAnswerRequest(BaseModel):
    session_id: str
    ask_id: str
    tool_use_id: Optional[str] = None
    answers: Optional[List[_AskAnswerItem]] = None
    cancelled: bool = False
    cancel_reason: Optional[str] = None


@router.post("/chat/ask/answer")
async def chat_ask_answer(req: _AskAnswerRequest):
    """ask_user_question 阻塞等待的答案回流端点。"""
    from backend.tools.builtin.ask_user_question_tool import resolve_pending_ask

    ok = resolve_pending_ask(
        req.session_id,
        req.ask_id,
        answers=[item.model_dump() for item in req.answers] if req.answers else None,
        cancelled=req.cancelled,
        cancel_reason=req.cancel_reason,
    )
    if not ok:
        raise HTTPException(status_code=404, detail="pending ask not found or already resolved")
    return {"ok": True}


class _PermissionRespondRequest(BaseModel):
    session_id: str
    approval_id: str
    decision: str


@router.post("/chat/permission/respond")
async def chat_permission_respond(req: _PermissionRespondRequest):
    """变更前确认（confirm）模式的用户审批回流端点。"""
    from backend.tools.defense.permission_gate import resolve_pending_approval

    ok = resolve_pending_approval(req.session_id, req.approval_id, req.decision)
    if not ok:
        raise HTTPException(status_code=404, detail="pending approval not found or already resolved")
    return {"ok": True}


@router.get("/sessions/{session_id}/output-image")
async def session_output_image(session_id: str, path: str):
    from liuruyan.sandbox import from_context, from_virtual

    if not re.fullmatch(r"[\w-]+", session_id):
        raise HTTPException(400, "invalid session")
    if re.search(r"[\\:\x00-\x1f]", path) or any(part in ("", ".", "..") for part in path.split("/")):
        raise HTTPException(403, "invalid image path")
    session = await _get_session_manager().get_session(session_id)
    if not session or not session.agent_id or session.id != session_id:
        raise HTTPException(404, "session not found")
    ctx = from_context(user_id="local", agent_id=session.agent_id, session_id=session.id, base=paths.data_dir())
    try:
        image = from_virtual("/mnt/user-data/outputs/" + path, ctx)
    except (ValueError, OSError, RuntimeError) as exc:
        raise HTTPException(403, "invalid image path") from exc
    mime = {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
    }.get(image.suffix.lower())
    if not mime:
        raise HTTPException(403, "unsupported image format")
    if not image.is_file():
        raise HTTPException(404, "image not found")
    return FileResponse(image, media_type=mime, headers={
        "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
    })


@router.api_route("/chat/upload/file", methods=["GET", "HEAD"])
async def chat_upload_get(path: str):
    """以 HTTP 形式回吐已上传文件（安全约束：严格落在 paths.uploads_dir() 之内）。"""
    try:
        requested = Path(path).resolve()
        root = paths.uploads_dir().resolve()
    except Exception:
        raise HTTPException(status_code=400, detail="invalid path")
    try:
        requested.relative_to(root)
    except ValueError:
        raise HTTPException(status_code=403, detail="path outside uploads dir")
    if not requested.is_file():
        raise HTTPException(status_code=404, detail="file not found")
    mime, _ = mimetypes.guess_type(str(requested))
    return FileResponse(
        requested,
        media_type=mime or "application/octet-stream",
        headers={"Vary": "Origin"},
    )


@router.post("/v2/ide_tool_result")
async def ide_tool_result(payload: Dict[str, Any]):
    call_id = payload.get("call_id")
    if not isinstance(call_id, str) or not call_id:
        raise HTTPException(status_code=400, detail="call_id (string) required")
    from backend.ide_tool_bridge import get_ide_tool_bridge
    delivered = get_ide_tool_bridge().receive_result(
        call_id,
        ok=bool(payload.get("ok")),
        result=payload.get("result"),
        error=payload.get("error"),
    )
    if not delivered:
        raise HTTPException(status_code=404, detail=f"unknown or expired call_id: {call_id}")
    return {"ok": True, "call_id": call_id}


@router.post("/agents/{agent_id}/open-folder")
async def open_agent_folder(agent_id: str):
    """在文件管理器中打开智能体工作目录"""
    if not agent_id or "/" in agent_id or "\\" in agent_id or ".." in agent_id:
        raise HTTPException(status_code=400, detail="非法 agent_id")
    manager = _get_agent_manager()
    agents_root = manager.agents_dir.resolve()
    agent_dir = (agents_root / agent_id).resolve()
    try:
        agent_dir.relative_to(agents_root)
    except ValueError:
        raise HTTPException(status_code=403, detail="禁止越权目录访问")
    if not agent_dir.is_dir():
        return {"success": False, "error": f"目录不存在: {agent_dir}"}
    try:
        if sys.platform == "win32":
            subprocess.Popen(["explorer", str(agent_dir)])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(agent_dir)])
        else:
            subprocess.Popen(["xdg-open", str(agent_dir)])
        return {"success": True, "path": str(agent_dir)}
    except Exception as e:
        return {"success": False, "error": str(e)}


@router.post("/workspace/open-folder")
async def open_workspace_folder(body: dict):
    """在文件管理器中打开指定工作目录（仅允许已存在的目录）"""
    target_path = body.get("path") if isinstance(body, dict) else None
    if not target_path:
        try:
            from backend.lry_workspace import resolve_workspace_root
            root = resolve_workspace_root()
            target_path = str(root) if root else None
        except Exception:
            target_path = None
    if not isinstance(target_path, str) or not target_path.strip():
        return {"success": False, "error": "目录路径不能为空"}
    resolved = Path(target_path.strip()).expanduser().resolve()
    if not resolved.is_dir():
        return {"success": False, "error": f"目标路径不是有效目录: {resolved}"}
    try:
        if sys.platform == "win32":
            subprocess.Popen(["explorer", str(resolved)])
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(resolved)])
        else:
            subprocess.Popen(["xdg-open", str(resolved)])
        return {"success": True, "path": str(resolved)}
    except Exception as e:
        return {"success": False, "error": str(e)}


@router.post("/internal/shutdown")
async def internal_graceful_shutdown():
    """供 Tauri 桌面壳退出前调用的优雅停机端点（仅限本机回环 + 会话令牌认证）。"""
    def _trigger_exit() -> None:
        try:
            os.kill(os.getpid(), signal.SIGTERM)
        except Exception:
            os._exit(0)

    loop = asyncio.get_running_loop()
    loop.call_later(0.05, _trigger_exit)
    return {"ok": True, "shutting_down": True}


@router.get("/health")
async def health_check():
    """健康检查（v1 兼容路径）"""
    manager = _get_agent_manager()
    return {
        "status": "healthy",
        "timestamp": datetime.now().isoformat(),
        "agents_count": len(manager.list_agents()),
    }


@router.get("/healthz")
async def healthz():
    """v2 liveness probe — FastAPI 起来即 200。"""
    response: dict[str, object] = {"status": "ok"}

    try:
        from backend.v2_bootstrap import get_v2_channels_handle, is_enabled
        handle = get_v2_channels_handle()
        if not is_enabled():
            response["v2_channels"] = "not_configured"
        elif handle is None:
            response["v2_channels"] = "setup_failed"
        else:
            response["v2_channels"] = "running"
            response["v2_channels_web"] = handle.web_channel is not None
            try:
                response["v2_channels_count"] = len(handle.manager.list_status())
            except Exception:
                pass
    except Exception:
        response["v2_channels"] = "unknown"

    try:
        from liuruyan.subagents import get_default_registry
        response["v2_subagent_kinds"] = get_default_registry().list_kinds()
    except Exception:
        response["v2_subagent_kinds"] = "unknown"

    try:
        from liuruyan.subagents import get_default_executor_pool
        pool = get_default_executor_pool()
        if pool is None:
            response["v2_executor_pool"] = "not_configured"
        else:
            response["v2_executor_pool"] = pool.snapshot().to_dict()
    except Exception:
        response["v2_executor_pool"] = "unknown"

    return response


@router.get("/readyz")
async def readyz():
    """v2 readiness probe — 依赖就绪才 200，否则 503。"""
    checks: dict[str, bool] = {}

    try:
        with tempfile.NamedTemporaryFile(dir=paths.data_dir(), prefix=".readyz_probe-") as probe:
            probe.write(b"ok")
            probe.flush()
        checks["data_dir_writable"] = True
    except OSError:
        logger.debug("Readiness data directory check failed", exc_info=True)
        checks["data_dir_writable"] = False

    try:
        manager = _get_agent_manager()
        checks["at_least_one_agent"] = len(manager.list_agents()) > 0
    except Exception:
        checks["at_least_one_agent"] = False

    if all(checks.values()):
        return {"status": "ready", "checks": checks}
    return JSONResponse({"status": "not_ready", "checks": checks}, status_code=503)
