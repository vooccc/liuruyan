"""Backend 侧 ``VideoResolver`` 实现，桥接 ``OpenAIResponsesApiClient`` 与本地视频引擎。

满足 ``liuruyan.llm.clients.openai_responses.VideoResolver`` Protocol，使 harness 层
无需 import ``backend.*`` 即可在 OpenAI Responses API 的 ``video_read`` 客户端执行循环中
按需读取本地视频元数据、指定区间帧（支持 crop/size/fps）与 M4A/WAV 音轨。
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from backend.attachments import resolve_video_ref_path
from backend.media.video_decoder import (
    extract_video_audio,
    probe_video,
    read_video_frames,
)


class LocalVideoResolver:
    """无状态本地视频解析器（所有方法为纯同步，由 OpenAIResponsesApiClient 放进线程池执行）。"""

    def resolve_video_path(self, ref: Dict[str, Any]) -> Optional[str]:
        resolved = resolve_video_ref_path(ref)
        return str(resolved) if resolved is not None else None

    def probe_metadata(self, path: str) -> Dict[str, Any]:
        meta = probe_video(path)
        return meta.to_openai_metadata()

    def read_video_interval(
        self,
        path: str,
        *,
        start_seconds: float,
        end_seconds: float,
        modalities: List[str],
        frames_options: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        meta = probe_video(path)
        mods = {str(m).lower() for m in (modalities or ["frames"])}
        out: Dict[str, Any] = {}

        if "frames" in mods and meta.has_video:
            opts = frames_options if isinstance(frames_options, dict) else {}
            req_fps: Optional[float] = None
            if opts.get("fps") is not None:
                try:
                    req_fps = max(0.05, float(opts["fps"]))
                except (TypeError, ValueError):
                    req_fps = None
            crop = opts.get("crop") if isinstance(opts.get("crop"), dict) else None
            size = opts.get("size") if isinstance(opts.get("size"), dict) else None

            decoded_frames = read_video_frames(
                path,
                start_seconds=start_seconds,
                end_seconds=end_seconds,
                fps=req_fps,
                max_frames=24,
                crop=crop,
                size=size,
                max_long_edge=None if size else 1024,
                metadata=meta,
            )
            if decoded_frames:
                out["frames"] = [
                    {
                        "timestamp_seconds": f.timestamp_seconds,
                        "image_url": f.to_data_url(),
                    }
                    for f in decoded_frames
                ]

        if "audio" in mods and meta.has_audio:
            # OpenAI video_read_call_output 规范接受 WAV 或 M4A（>= 12.5ms），
            # M4A 体积小 5x，优先 M4A，编码失败时回退 WAV
            audio_clip = None
            try:
                audio_clip = extract_video_audio(
                    path,
                    start_seconds=start_seconds,
                    end_seconds=end_seconds,
                    max_duration_seconds=300.0,
                    fmt="m4a",
                    sample_rate=16000,
                )
            except Exception:
                audio_clip = None
            if audio_clip is None:
                try:
                    audio_clip = extract_video_audio(
                        path,
                        start_seconds=start_seconds,
                        end_seconds=end_seconds,
                        max_duration_seconds=120.0,
                        fmt="wav",
                        sample_rate=16000,
                    )
                except Exception:
                    audio_clip = None
            if audio_clip is not None:
                out["audio"] = {
                    "start_seconds": round(max(0.0, float(start_seconds)), 4),
                    "audio_url": audio_clip.to_data_url(),
                }

        return out


_DEFAULT_RESOLVER = LocalVideoResolver()


def get_local_video_resolver() -> LocalVideoResolver:
    """获取进程级共享无状态 LocalVideoResolver 实例。"""
    return _DEFAULT_RESOLVER


__all__ = ["LocalVideoResolver", "get_local_video_resolver"]
