"""多模态附件持久化（图片 sha256 内容寻址 + reinflate）。

Stage 1b 实现（docs/architecture_spec.md §3.1.4）：
- 写盘：tool_result.content 里的 image base64 block → sha256 → 写到
  `data/agents/<agent_id>/attachments/<sha256>.<ext>` → 替换为轻量 image_ref
- 读回：to_anthropic_messages adapter 翻译 messages 时遇到 image_ref →
  从盘读 → 重 inflate 回 Anthropic image base64 block

设计要点：
- 内容寻址（sha256）：同一张图被读 N 次只占一份磁盘空间，自然去重
- per-agent 目录：D6 决策（不同 agent 各存各，不全局共享）
- transcript 里永远是轻量引用，体积可控；conversation_history 内存里
  也是 image_ref（除非正在喂给 LLM 的瞬间才 inflate）
"""
from __future__ import annotations

import base64
import hashlib
import logging
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .paths import agent_attachments_dir

logger = logging.getLogger(__name__)


# media_type → 文件后缀（写盘用）
_MEDIA_TYPE_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/m4a": ".m4a",
    "audio/ogg": ".ogg",
    "audio/webm": ".webm",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-msvideo": ".avi",
    "video/x-matroska": ".mkv",
    "video/mpeg": ".mpeg",
    "video/x-m4v": ".m4v",
    "video/x-flv": ".flv",
    "video/x-ms-wmv": ".wmv",
}


def _ext_for(media_type: str) -> str:
    return _MEDIA_TYPE_EXT.get(media_type.lower(), ".bin")


def _persist_image_block(
    block: Dict[str, Any],
    agent_id: str,
) -> Optional[Dict[str, Any]]:
    """单个 Anthropic image block → 落盘 → 返回 image_ref block。

    block 形态：{"type": "image", "source": {"type": "base64", "media_type": "...", "data": "..."}}
    返回：{"type": "image_ref", "sha256": "...", "media_type": "...", "ext": "...", "size_bytes": N}
    解码失败 / 缺字段返 None（调用方应保留原 block 兜底）。
    """
    if not isinstance(block, dict) or block.get("type") != "image":
        return None
    src = block.get("source") or {}
    if not isinstance(src, dict):
        return None
    if src.get("type") != "base64":
        return None
    data = src.get("data")
    media_type = src.get("media_type") or "application/octet-stream"
    if not isinstance(data, str) or not data:
        return None
    try:
        raw = base64.b64decode(data, validate=True)
    except (ValueError, TypeError) as e:
        logger.warning("[attachments] base64 decode failed agent=%s: %s", agent_id, e)
        return None

    sha256 = hashlib.sha256(raw).hexdigest()
    ext = _ext_for(media_type)
    target = agent_attachments_dir(agent_id) / f"{sha256}{ext}"
    if not target.exists():
        try:
            target.write_bytes(raw)
        except OSError as e:
            logger.warning("[attachments] write failed path=%s: %s", target, e)
            return None
    return {
        "type": "image_ref",
        "sha256": sha256,
        "media_type": media_type,
        "ext": ext,
        "size_bytes": len(raw),
    }


def _persist_audio_block(
    block: Dict[str, Any],
    agent_id: str,
) -> Optional[Dict[str, Any]]:
    """单个 audio base64 block → 落盘 → 返回 audio_ref block。"""
    if not isinstance(block, dict) or block.get("type") != "audio":
        return None
    src = block.get("source") or {}
    if not isinstance(src, dict) or src.get("type") != "base64":
        return None
    data = src.get("data")
    media_type = src.get("media_type") or "audio/mp4"
    if not isinstance(data, str) or not data:
        return None
    try:
        raw = base64.b64decode(data, validate=True)
    except (ValueError, TypeError) as e:
        logger.warning("[attachments] audio base64 decode failed agent=%s: %s", agent_id, e)
        return None

    sha256 = hashlib.sha256(raw).hexdigest()
    ext = _ext_for(media_type)
    target = agent_attachments_dir(agent_id) / f"{sha256}{ext}"
    if not target.exists():
        try:
            target.write_bytes(raw)
        except OSError as e:
            logger.warning("[attachments] audio write failed path=%s: %s", target, e)
            return None
    ref: Dict[str, Any] = {
        "type": "audio_ref",
        "sha256": sha256,
        "media_type": media_type,
        "ext": ext,
        "size_bytes": len(raw),
    }
    if block.get("duration_seconds") is not None:
        ref["duration_seconds"] = block["duration_seconds"]
    if block.get("start_seconds") is not None:
        ref["start_seconds"] = block["start_seconds"]
    return ref


def persist_video_file_ref(
    file_path: Path | str,
    *,
    agent_id: Optional[str],
    media_type: str = "video/mp4",
    duration_seconds: Optional[float] = None,
    width: Optional[int] = None,
    height: Optional[int] = None,
    source_fps: Optional[float] = None,
    has_audio: Optional[bool] = None,
) -> Dict[str, Any]:
    """将本地视频文件按 sha256 内容寻址落盘（或仅引用），返回轻量 ``video_ref`` block。

    设计要点：
    - transcript 和 conversation_history 中只存轻量元数据 + sha256 / video_id，
      绝不把几十 MB 的视频 base64 写进 JSONL。
    - ``video_id`` 取 sha256 前 24 位十六进制（24 字节，严格满足 OpenAI Responses
      ``input_video_reference.video_id`` 1..64 UTF-8 bytes 约束且同视频全局稳定）。
    - 有 ``agent_id`` 时在 ``agents/<id>/attachments/<sha256><ext>`` 保留一份去重副本
      （硬链接优先、失败回退流式复制），避免原路径被用户移动后跨轮回放断链。
    """
    import os
    import shutil

    src_path = Path(file_path).resolve()
    h = hashlib.sha256()
    size_bytes = 0
    with open(src_path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
            size_bytes += len(chunk)
    sha256 = h.hexdigest()
    ext = src_path.suffix.lower() or _ext_for(media_type)
    persisted_path: Optional[Path] = None

    if agent_id:
        try:
            target = agent_attachments_dir(agent_id) / f"{sha256}{ext}"
            if not target.exists():
                try:
                    os.link(src_path, target)
                except OSError:
                    shutil.copyfile(src_path, target)
            persisted_path = target
        except OSError as e:
            logger.warning("[attachments] video persist failed path=%s: %s", src_path, e)

    ref: Dict[str, Any] = {
        "type": "video_ref",
        "video_id": f"vid_{sha256[:20]}",
        "sha256": sha256,
        "media_type": media_type,
        "ext": ext,
        "size_bytes": size_bytes,
        "source_path": str(persisted_path or src_path),
        "original_path": str(src_path),
    }
    if agent_id:
        ref["agent_id"] = agent_id
    if duration_seconds is not None:
        ref["duration_seconds"] = round(float(duration_seconds), 4)
    if width is not None:
        ref["width"] = int(width)
    if height is not None:
        ref["height"] = int(height)
    if source_fps is not None:
        ref["source_fps"] = round(float(source_fps), 4)
    if has_audio is not None:
        ref["has_audio"] = bool(has_audio)
    return ref


def resolve_video_ref_path(
    ref: Dict[str, Any],
    agent_id: Optional[str] = None,
) -> Optional[Path]:
    """将 ``video_ref`` 解析回可读的本地视频文件路径（优先 attachments 内容寻址目录）。"""
    if not isinstance(ref, dict) or ref.get("type") != "video_ref":
        return None
    eff_agent = agent_id or ref.get("agent_id")
    sha256 = ref.get("sha256")
    media_type = ref.get("media_type") or "video/mp4"
    ext = ref.get("ext") or _ext_for(media_type)

    if eff_agent and isinstance(sha256, str) and sha256:
        cand = agent_attachments_dir(str(eff_agent)) / f"{sha256}{ext}"
        if cand.is_file():
            return cand

    for key in ("source_path", "original_path"):
        raw = ref.get(key)
        if isinstance(raw, str) and raw:
            cand = Path(raw)
            if cand.is_file():
                return cand
    return None


def persist_image_blocks_in_content(
    content: Any,
    agent_id: Optional[str],
) -> Any:
    """递归扫 tool_result 等 content 字段，把 image/audio base64 block 替换为轻量 *_ref。

    传入：可能是 str / list[block] / dict
    返回：同结构但所有 image/audio block 已替换为 image_ref/audio_ref（如果落盘成功）；
    video_ref 本身已是轻量引用，原样保留。
    无 agent_id 时跳过持久化（保留原 base64 block，per-turn 仍可用）。
    """
    if not agent_id:
        return content
    if isinstance(content, list):
        new_list: List[Any] = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "image":
                ref = _persist_image_block(item, agent_id)
                new_list.append(ref if ref is not None else item)
            elif isinstance(item, dict) and item.get("type") == "audio":
                ref = _persist_audio_block(item, agent_id)
                new_list.append(ref if ref is not None else item)
            else:
                new_list.append(item)
        return new_list
    return content


def _reinflate_image_ref(
    ref: Dict[str, Any],
    agent_id: Optional[str],
) -> Optional[Dict[str, Any]]:
    """image_ref → 读盘 → Anthropic image base64 block。

    缺字段 / 找不到文件 / 读失败返 None（调用方应降级为文字 placeholder）。
    """
    if not isinstance(ref, dict) or ref.get("type") != "image_ref":
        return None
    sha256 = ref.get("sha256")
    media_type = ref.get("media_type") or "application/octet-stream"
    ext = ref.get("ext") or _ext_for(media_type)
    if not isinstance(sha256, str) or not sha256:
        return None
    if not agent_id:
        return None
    path = agent_attachments_dir(agent_id) / f"{sha256}{ext}"
    if not path.exists():
        logger.warning("[attachments] reinflate miss agent=%s sha256=%s", agent_id, sha256)
        return None
    try:
        raw = path.read_bytes()
    except OSError as e:
        logger.warning("[attachments] reinflate read failed path=%s: %s", path, e)
        return None
    return {
        "type": "image",
        "source": {
            "type": "base64",
            "media_type": media_type,
            "data": base64.b64encode(raw).decode("ascii"),
        },
    }


def _reinflate_audio_ref(
    ref: Dict[str, Any],
    agent_id: Optional[str],
) -> Optional[Dict[str, Any]]:
    """audio_ref → 读盘 → audio base64 block。"""
    if not isinstance(ref, dict) or ref.get("type") != "audio_ref":
        return None
    sha256 = ref.get("sha256")
    media_type = ref.get("media_type") or "audio/mp4"
    ext = ref.get("ext") or _ext_for(media_type)
    if not isinstance(sha256, str) or not sha256 or not agent_id:
        return None
    path = agent_attachments_dir(agent_id) / f"{sha256}{ext}"
    if not path.exists():
        logger.warning("[attachments] audio reinflate miss agent=%s sha256=%s", agent_id, sha256)
        return None
    try:
        raw = path.read_bytes()
    except OSError as e:
        logger.warning("[attachments] audio reinflate read failed path=%s: %s", path, e)
        return None
    out: Dict[str, Any] = {
        "type": "audio",
        "source": {
            "type": "base64",
            "media_type": media_type,
            "data": base64.b64encode(raw).decode("ascii"),
        },
    }
    if ref.get("duration_seconds") is not None:
        out["duration_seconds"] = ref["duration_seconds"]
    if ref.get("start_seconds") is not None:
        out["start_seconds"] = ref["start_seconds"]
    return out


def reinflate_image_refs_in_content(
    content: Any,
    agent_id: Optional[str],
) -> Tuple[Any, int]:
    """tool_result / user 消息 content 里所有 image_ref / audio_ref → 读盘 → base64 block。

    video_ref 保持轻量引用（供 OpenAI Responses video_read 或 Gemini 按需读盘），不在此处
    整文件塞进 base64。
    返回 (new_content, missed_count)。missed_count > 0 表示有 ref 找不到文件，
    上层可以决定是否打点 / 替换为文字 placeholder。
    """
    if not isinstance(content, list):
        return content, 0
    new_list: List[Any] = []
    missed = 0
    for item in content:
        if isinstance(item, dict) and item.get("type") == "image_ref":
            inflated = _reinflate_image_ref(item, agent_id)
            if inflated is not None:
                new_list.append(inflated)
            else:
                missed += 1
                # 降级：替换为文字提示，避免下游 Anthropic SDK 收到陌生 type 报错
                sha = (item.get("sha256") or "?")[:8]
                new_list.append({
                    "type": "text",
                    "text": f"[image attachment unavailable: sha256={sha}...]",
                })
        elif isinstance(item, dict) and item.get("type") == "audio_ref":
            inflated = _reinflate_audio_ref(item, agent_id)
            if inflated is not None:
                new_list.append(inflated)
            else:
                missed += 1
                sha = (item.get("sha256") or "?")[:8]
                new_list.append({
                    "type": "text",
                    "text": f"[audio attachment unavailable: sha256={sha}...]",
                })
        elif isinstance(item, dict) and item.get("type") == "video_ref":
            # 补全 agent_id 上下文（不展开视频字节，交由目标适配器按需解码或 inlineData 读盘）
            if agent_id and not item.get("agent_id"):
                new_list.append({**item, "agent_id": agent_id})
            else:
                new_list.append(item)
        else:
            new_list.append(item)
    return new_list, missed


__all__ = [
    "persist_image_blocks_in_content",
    "persist_video_file_ref",
    "reinflate_image_refs_in_content",
    "resolve_video_ref_path",
]
