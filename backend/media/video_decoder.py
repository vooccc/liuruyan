"""本地视频解码与音视频切片引擎（PyAV 主路径 + ffmpeg CLI 兜底）。

职责：
1. ``probe_video(path)``：读取视频元信息（时长、显示分辨率、帧率、音视频轨存在性、编码格式）。
2. ``read_video_frames(path, ...)``：按时间区间 ``[start_seconds, end_seconds)`` 与目标 fps /
   最大帧数提取严格递增时间戳的 JPEG 帧，支持 OpenAI ``video_read_call`` 规范的
   ``crop``（源显示坐标先裁切）与 ``size``（后缩放），自动尊重旋转元数据。
3. ``extract_video_audio(path, ...)``：按时间区间提取单声道音频（紧凑 AAC-in-M4A 或 16kHz PCM WAV），
   供 Codex / OpenAI Responses ``input_audio``、``video_read_call_output`` 与语音转写复用。

设计原则：
- 零外部二进制硬依赖：优先使用 ``av`` (PyAV，wheel 内置 FFmpeg 动态库)；缺失时优雅回退本机 ``ffmpeg`` / ``ffprobe``。
- 面向 async 调用方：所有公开函数均为纯同步 CPU/I/O 函数，调用方应通过 ``asyncio.to_thread`` 在工作线程执行，
  绝不阻塞 FastAPI 事件循环。
"""
from __future__ import annotations

import base64
import io
import json
import logging
import math
import shutil
import subprocess
import sys
import tempfile
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

# OpenAI video_read_call_output 要求 client audio 至少 12.5ms
_MIN_AUDIO_DURATION_SEC = 0.015
_DEFAULT_MAX_FRAMES = 8
_HARD_MAX_FRAMES = 24
_DEFAULT_MAX_LONG_EDGE = 768
_DEFAULT_JPEG_QUALITY = 82


class VideoDecodeError(RuntimeError):
    """视频探测、抽帧或音轨提取失败（错误文案面向用户与模型）。"""


@dataclass(frozen=True)
class VideoMetadata:
    """视频文件基础元信息（显示坐标系：已计入旋转元数据）。"""

    duration_seconds: float
    width: int
    height: int
    source_fps: float
    has_audio: bool
    has_video: bool
    video_codec: str = ""
    audio_codec: str = ""
    size_bytes: int = 0
    rotation: int = 0

    def to_openai_metadata(self) -> Dict[str, Any]:
        """转换为 OpenAI Responses ``video_metadata_call_output.output`` 结构。"""
        return {
            "duration_seconds": round(max(0.0, float(self.duration_seconds)), 4),
            "width": int(self.width),
            "height": int(self.height),
            "source_fps": round(float(self.source_fps) if self.source_fps > 0 else 30.0, 4),
            "has_audio": bool(self.has_audio),
        }


@dataclass(frozen=True)
class DecodedFrame:
    """单帧解码产物（时间戳严格对应源视频秒数）。"""

    timestamp_seconds: float
    jpeg_bytes: bytes
    width: int
    height: int

    def to_data_url(self) -> str:
        b64 = base64.b64encode(self.jpeg_bytes).decode("ascii")
        return f"data:image/jpeg;base64,{b64}"

    def to_anthropic_image_block(self) -> Dict[str, Any]:
        b64 = base64.b64encode(self.jpeg_bytes).decode("ascii")
        return {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": "image/jpeg",
                "data": b64,
            },
        }


@dataclass(frozen=True)
class DecodedAudio:
    """视频音轨片段解码产物。"""

    start_seconds: float
    duration_seconds: float
    media_type: str  # "audio/mp4" | "audio/wav"
    audio_bytes: bytes

    def to_data_url(self) -> str:
        b64 = base64.b64encode(self.audio_bytes).decode("ascii")
        return f"data:{self.media_type};base64,{b64}"

    def to_audio_block(self) -> Dict[str, Any]:
        b64 = base64.b64encode(self.audio_bytes).decode("ascii")
        return {
            "type": "audio",
            "source": {
                "type": "base64",
                "media_type": self.media_type,
                "data": b64,
            },
            "duration_seconds": round(self.duration_seconds, 3),
            "start_seconds": round(self.start_seconds, 3),
        }


def _has_pyav() -> bool:
    try:
        import av  # noqa: F401
        return True
    except ImportError:
        return False


def _find_ffmpeg_pair() -> Tuple[Optional[str], Optional[str]]:
    """查找本机 ffmpeg / ffprobe 可执行路径。"""
    ffmpeg_bin: Optional[str] = None
    try:
        from backend.voice_transcription.audio_decode import find_ffmpeg
        ffmpeg_bin = find_ffmpeg()
    except Exception:
        ffmpeg_bin = shutil.which("ffmpeg")
    ffprobe_bin = shutil.which("ffprobe")
    if not ffprobe_bin and ffmpeg_bin:
        cand = Path(ffmpeg_bin).with_name("ffprobe.exe" if sys.platform == "win32" else "ffprobe")
        if cand.is_file():
            ffprobe_bin = str(cand)
    return ffmpeg_bin, ffprobe_bin


def _subprocess_kwargs() -> Dict[str, Any]:
    kw: Dict[str, Any] = {"capture_output": True}
    if sys.platform == "win32":
        kw["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
    return kw


def _extract_rotation_deg(vstream: Any) -> int:
    """从 PyAV video stream 提取规范化旋转角度（0 / 90 / 180 / 270）。"""
    rot = 0
    try:
        md = getattr(vstream, "metadata", None) or {}
        if "rotate" in md:
            rot = int(round(float(md["rotate"])))
    except Exception:
        rot = 0
    if rot == 0:
        try:
            for sd in getattr(vstream, "side_data", ()) or ():
                if getattr(sd, "type", "").upper() == "DISPLAYMATRIX":
                    # 部分 PyAV 版本暴露 rotation 属性或通过 bytes 解析
                    r_attr = getattr(sd, "rotation", None)
                    if r_attr is not None:
                        rot = int(round(float(r_attr)))
                        break
        except Exception:
            pass
    rot = rot % 360
    if rot not in (0, 90, 180, 270):
        # 归并到最近直角
        rot = (round(rot / 90) * 90) % 360
    return rot


def _apply_rotation_pil(img: Any, rotation: int) -> Any:
    """将编码帧旋转到正常显示方向。"""
    from PIL import Image

    rot = rotation % 360
    if rot == 90:
        return img.transpose(Image.Transpose.ROTATE_270)
    if rot == 180:
        return img.transpose(Image.Transpose.ROTATE_180)
    if rot == 270:
        return img.transpose(Image.Transpose.ROTATE_90)
    return img


def _crop_and_resize_pil(
    img: Any,
    *,
    crop: Optional[Dict[str, Any]] = None,
    size: Optional[Dict[str, Any]] = None,
    max_long_edge: Optional[int] = _DEFAULT_MAX_LONG_EDGE,
) -> Any:
    """先按全分辨率显示坐标 crop，再按 size 或 max_long_edge 缩放。"""
    from PIL import Image

    w, h = img.size
    if isinstance(crop, dict):
        try:
            cx = max(0, int(crop.get("x", 0)))
            cy = max(0, int(crop.get("y", 0)))
            cw = int(crop.get("width", 0))
            ch = int(crop.get("height", 0))
            if cw > 0 and ch > 0 and cx < w and cy < h:
                x2 = min(w, cx + cw)
                y2 = min(h, cy + ch)
                if x2 > cx and y2 > cy:
                    img = img.crop((cx, cy, x2, y2))
                    w, h = img.size
        except (TypeError, ValueError):
            pass

    if isinstance(size, dict):
        try:
            tw = int(size.get("width", 0))
            th = int(size.get("height", 0))
            if tw > 0 and th > 0:
                tw = max(1, min(tw, 4096))
                th = max(1, min(th, 4096))
                if (tw, th) != (w, h):
                    img = img.resize((tw, th), Image.Resampling.LANCZOS)
                return img
        except (TypeError, ValueError):
            pass

    if max_long_edge and max_long_edge > 0 and max(w, h) > max_long_edge:
        scale = max_long_edge / float(max(w, h))
        nw = max(1, int(round(w * scale)))
        nh = max(1, int(round(h * scale)))
        img = img.resize((nw, nh), Image.Resampling.LANCZOS)
    return img


def _encode_pil_jpeg(img: Any, quality: int = _DEFAULT_JPEG_QUALITY) -> bytes:
    if img.mode != "RGB":
        img = img.convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=max(30, min(95, int(quality))), optimize=True)
    return buf.getvalue()


def _probe_video_pyav(path: Path) -> VideoMetadata:
    import av

    size_bytes = path.stat().st_size
    try:
        container = av.open(str(path))
    except Exception as exc:
        raise VideoDecodeError(f"无法打开媒体文件 '{path.name}': {exc}") from exc

    try:
        vstream = next((s for s in container.streams if s.type == "video"), None)
        astream = next((s for s in container.streams if s.type == "audio"), None)

        has_video = vstream is not None
        has_audio = astream is not None

        duration_sec = 0.0
        if container.duration is not None and container.duration > 0:
            duration_sec = float(container.duration) / float(av.time_base)
        elif vstream is not None and vstream.duration is not None and vstream.time_base:
            duration_sec = float(vstream.duration * vstream.time_base)
        elif astream is not None and astream.duration is not None and astream.time_base:
            duration_sec = float(astream.duration * astream.time_base)

        width = 0
        height = 0
        source_fps = 0.0
        video_codec = ""
        rotation = 0

        if vstream is not None:
            width = int(getattr(vstream.codec_context, "width", 0) or 0)
            height = int(getattr(vstream.codec_context, "height", 0) or 0)
            rotation = _extract_rotation_deg(vstream)
            if rotation in (90, 270):
                width, height = height, width
            rate = vstream.average_rate or vstream.guessed_rate
            if rate is not None and float(rate) > 0:
                source_fps = float(rate)
            video_codec = str(getattr(vstream.codec_context, "name", "") or "")

            # 部分 WebM/MKV 容器头不含 duration，做轻扫描估算
            if duration_sec <= 0.0:
                last_ts = 0.0
                frame_count = 0
                for pkt in container.demux(vstream):
                    if pkt.pts is not None and pkt.time_base:
                        ts = float(pkt.pts * pkt.time_base)
                        if ts > last_ts:
                            last_ts = ts
                    if pkt.dts is not None:
                        frame_count += 1
                if last_ts > 0:
                    step = (1.0 / source_fps) if source_fps > 0 else 0.04
                    duration_sec = last_ts + step
                elif frame_count > 0 and source_fps > 0:
                    duration_sec = frame_count / source_fps

        audio_codec = ""
        if astream is not None:
            audio_codec = str(getattr(astream.codec_context, "name", "") or "")

        return VideoMetadata(
            duration_seconds=max(0.0, duration_sec),
            width=width,
            height=height,
            source_fps=source_fps,
            has_audio=has_audio,
            has_video=has_video,
            video_codec=video_codec,
            audio_codec=audio_codec,
            size_bytes=size_bytes,
            rotation=rotation,
        )
    finally:
        try:
            container.close()
        except Exception:
            pass


def _probe_video_ffprobe(path: Path, ffprobe_bin: str) -> VideoMetadata:
    size_bytes = path.stat().st_size
    cmd = [
        ffprobe_bin,
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    proc = subprocess.run(cmd, timeout=30, **_subprocess_kwargs())
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise VideoDecodeError(f"ffprobe 解析失败: {err or f'exit={proc.returncode}'}")
    data = json.loads(proc.stdout.decode("utf-8", errors="replace") or "{}")
    streams = data.get("streams") or []
    fmt = data.get("format") or {}
    vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
    astream = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration_sec = 0.0
    for cand in (
        fmt.get("duration"),
        vstream.get("duration") if isinstance(vstream, dict) else None,
        astream.get("duration") if isinstance(astream, dict) else None,
    ):
        try:
            if cand is not None and float(cand) > 0:
                duration_sec = float(cand)
                break
        except (TypeError, ValueError):
            pass

    width = int(vstream.get("width") or 0) if isinstance(vstream, dict) else 0
    height = int(vstream.get("height") or 0) if isinstance(vstream, dict) else 0
    rotation = 0
    if isinstance(vstream, dict):
        tags = vstream.get("tags") or {}
        try:
            if tags.get("rotate") is not None:
                rotation = int(round(float(tags["rotate"]))) % 360
        except (TypeError, ValueError):
            rotation = 0
        if rotation in (90, 270):
            width, height = height, width

    source_fps = 0.0
    if isinstance(vstream, dict):
        raw_rate = vstream.get("avg_frame_rate") or vstream.get("r_frame_rate") or ""
        if isinstance(raw_rate, str) and "/" in raw_rate:
            num, _, den = raw_rate.partition("/")
            try:
                if float(den) > 0:
                    source_fps = float(num) / float(den)
            except (TypeError, ValueError):
                pass

    return VideoMetadata(
        duration_seconds=max(0.0, duration_sec),
        width=width,
        height=height,
        source_fps=source_fps,
        has_audio=astream is not None,
        has_video=vstream is not None,
        video_codec=str(vstream.get("codec_name") or "") if isinstance(vstream, dict) else "",
        audio_codec=str(astream.get("codec_name") or "") if isinstance(astream, dict) else "",
        size_bytes=size_bytes,
        rotation=rotation,
    )


def probe_video(path: Path | str) -> VideoMetadata:
    """读取视频元信息（优先 PyAV，缺失时回退 ffprobe）。"""
    resolved = Path(path)
    if not resolved.is_file():
        raise VideoDecodeError(f"视频文件不存在: {resolved}")
    if _has_pyav():
        return _probe_video_pyav(resolved)
    _, ffprobe_bin = _find_ffmpeg_pair()
    if ffprobe_bin:
        return _probe_video_ffprobe(resolved, ffprobe_bin)
    raise VideoDecodeError(
        "当前环境缺少视频解码依赖（未安装 PyAV 且未检测到 ffprobe/ffmpeg）。"
        "请运行 `pip install av` 或安装 ffmpeg。"
    )


def _compute_sample_timestamps(
    *,
    duration_seconds: float,
    start_seconds: float,
    end_seconds: Optional[float],
    fps: Optional[float],
    max_frames: int,
) -> Tuple[float, float, List[float]]:
    """计算严格递增的采样时间戳列表（全部落在 ``[start, eff_end)`` 内）。"""
    dur = max(0.0, float(duration_seconds))
    s = max(0.0, float(start_seconds))
    if dur > 0 and s >= dur:
        s = max(0.0, dur - 0.05)

    if end_seconds is None:
        e = dur if dur > 0 else s + 10.0
    else:
        e = float(end_seconds)
        if dur > 0:
            e = min(e, dur)
    if e <= s:
        e = min(dur, s + 0.5) if dur > 0 else s + 0.5

    span = max(0.001, e - s)
    cap = max(1, min(int(max_frames), _HARD_MAX_FRAMES))

    # 仅留极小安全边距，保证严格满足 timestamp < end（OpenAI video_read exclusive end 契约）
    upper_bound = e - min(1e-3, span * 0.01)
    if upper_bound < s:
        upper_bound = s

    if fps is not None and fps > 0:
        step = 1.0 / float(fps)
        n_req = max(1, int(math.ceil(span * float(fps))))
        if n_req <= cap:
            ts_list: List[float] = []
            cur = s
            while cur < e and len(ts_list) < cap:
                t_clamped = min(cur, upper_bound)
                if not ts_list or t_clamped > ts_list[-1] + 1e-4:
                    ts_list.append(round(t_clamped, 4))
                cur += step
            return s, e, ts_list or [round(s, 4)]
        # 请求帧数超过上限：均匀降采样到 cap 帧
        count = cap
    else:
        # 自适应帧数：极短视频不盲目抽太多帧，长视频封顶 cap 帧
        if span <= 1.5:
            count = min(cap, 2)
        elif span <= 5.0:
            count = min(cap, 4)
        else:
            count = cap

    if count <= 1:
        mid = min(s + span * 0.5, upper_bound)
        return s, e, [round(mid, 4)]

    # 在 [s, upper_bound] 内均匀取点，略微内缩首尾避免纯黑片头/越界
    margin = min(0.15, span * 0.04)
    lo = s + margin if (upper_bound - s) > margin * 2.5 else s
    hi = upper_bound - margin if (upper_bound - lo) > margin * 1.5 else upper_bound
    if hi <= lo:
        return s, e, [round(s, 4)]

    step = (hi - lo) / float(count - 1)
    ts_list = []
    for i in range(count):
        t = round(lo + i * step, 4)
        if t >= e:
            t = round(upper_bound, 4)
        if not ts_list or t > ts_list[-1] + 1e-4:
            ts_list.append(t)
    return s, e, ts_list or [round(s, 4)]


def _read_frames_pyav(
    path: Path,
    *,
    meta: VideoMetadata,
    start_sec: float,
    end_sec: float,
    targets: List[float],
    crop: Optional[Dict[str, Any]],
    size: Optional[Dict[str, Any]],
    max_long_edge: Optional[int],
    jpeg_quality: int,
) -> List[DecodedFrame]:
    import av

    try:
        container = av.open(str(path))
    except Exception as exc:
        raise VideoDecodeError(f"无法打开视频 '{path.name}': {exc}") from exc

    frames_out: List[DecodedFrame] = []
    try:
        vstream = next((s for s in container.streams if s.type == "video"), None)
        if vstream is None:
            raise VideoDecodeError(f"文件 '{path.name}' 不包含视频轨")
        try:
            vstream.thread_type = "AUTO"
        except Exception:
            pass

        tb = vstream.time_base
        fps_fallback = meta.source_fps if meta.source_fps > 0 else 25.0

        def _extract_single(target_ts: float, prev_ts: float) -> Optional[DecodedFrame]:
            # Seek 到目标点之前的关键帧（容器支持 seek 时）
            seek_ts = max(0.0, target_ts - 0.5)
            try:
                container.seek(int(seek_ts * av.time_base), backward=True, any_frame=False)
            except Exception:
                try:
                    container.seek(0)
                except Exception:
                    pass

            best_img = None
            best_ts = -1.0
            best_diff = float("inf")
            idx_fallback = 0

            for frame in container.decode(vstream):
                if frame.pts is not None and tb:
                    pts_sec = float(frame.pts * tb)
                elif frame.time is not None:
                    pts_sec = float(frame.time)
                else:
                    pts_sec = seek_ts + idx_fallback / fps_fallback
                idx_fallback += 1

                # 跳过远早于目标点的帧以加速
                if pts_sec < target_ts - 1.5 and best_img is not None:
                    continue

                # 严格遵守 [start_sec, end_sec) 边界（当有候选落在区间内时）
                in_window = (pts_sec >= start_sec - 1e-3) and (pts_sec < end_sec)
                diff = abs(pts_sec - target_ts)

                if in_window:
                    if best_img is None or diff < best_diff:
                        best_img = frame.to_image()
                        best_ts = max(start_sec, min(pts_sec, end_sec - 1e-4))
                        best_diff = diff
                elif best_img is None and pts_sec < end_sec:
                    # 尚无窗口内帧时暂存最近帧作为兜底
                    best_img = frame.to_image()
                    best_ts = max(start_sec, min(pts_sec, end_sec - 1e-4))
                    best_diff = diff

                if pts_sec >= target_ts + 0.05 and best_img is not None:
                    break
                if pts_sec >= end_sec:
                    break

            if best_img is None:
                return None

            # 保证严格递增时间戳
            if prev_ts >= 0.0 and best_ts <= prev_ts:
                nudged = round(prev_ts + 0.001, 4)
                if nudged >= end_sec:
                    return None
                best_ts = nudged

            img = _apply_rotation_pil(best_img, meta.rotation)
            img = _crop_and_resize_pil(
                img,
                crop=crop,
                size=size,
                max_long_edge=max_long_edge,
            )
            jpg = _encode_pil_jpeg(img, quality=jpeg_quality)
            return DecodedFrame(
                timestamp_seconds=round(best_ts, 4),
                jpeg_bytes=jpg,
                width=img.size[0],
                height=img.size[1],
            )

        prev_ts = -1.0
        for target_ts in targets:
            df = _extract_single(target_ts, prev_ts)
            if df is not None:
                frames_out.append(df)
                prev_ts = df.timestamp_seconds
    finally:
        try:
            container.close()
        except Exception:
            pass

    return frames_out


def _read_frames_ffmpeg(
    path: Path,
    *,
    ffmpeg_bin: str,
    targets: List[float],
    start_sec: float,
    end_sec: float,
    crop: Optional[Dict[str, Any]],
    size: Optional[Dict[str, Any]],
    max_long_edge: Optional[int],
    jpeg_quality: int,
) -> List[DecodedFrame]:
    from PIL import Image

    frames_out: List[DecodedFrame] = []
    prev_ts = -1.0
    with tempfile.TemporaryDirectory(prefix="lry_vframes_") as tmpdir:
        for i, target_ts in enumerate(targets):
            out_path = Path(tmpdir) / f"f_{i:03d}.jpg"
            cmd = [
                ffmpeg_bin,
                "-hide_banner",
                "-loglevel", "error",
                "-ss", f"{max(0.0, target_ts):.4f}",
                "-i", str(path),
                "-frames:v", "1",
                "-q:v", "3",
                str(out_path),
            ]
            proc = subprocess.run(cmd, timeout=30, **_subprocess_kwargs())
            if proc.returncode != 0 or not out_path.is_file():
                continue
            with Image.open(out_path) as raw_im:
                img = raw_im.convert("RGB")
            img = _crop_and_resize_pil(img, crop=crop, size=size, max_long_edge=max_long_edge)
            jpg = _encode_pil_jpeg(img, quality=jpeg_quality)
            ts = max(start_sec, min(target_ts, end_sec - 1e-4))
            if prev_ts >= 0.0 and ts <= prev_ts:
                ts = round(prev_ts + 0.001, 4)
                if ts >= end_sec:
                    continue
            frames_out.append(
                DecodedFrame(
                    timestamp_seconds=round(ts, 4),
                    jpeg_bytes=jpg,
                    width=img.size[0],
                    height=img.size[1],
                )
            )
            prev_ts = ts
    return frames_out


def read_video_frames(
    path: Path | str,
    *,
    start_seconds: float = 0.0,
    end_seconds: Optional[float] = None,
    fps: Optional[float] = None,
    max_frames: int = _DEFAULT_MAX_FRAMES,
    crop: Optional[Dict[str, Any]] = None,
    size: Optional[Dict[str, Any]] = None,
    max_long_edge: Optional[int] = _DEFAULT_MAX_LONG_EDGE,
    jpeg_quality: int = _DEFAULT_JPEG_QUALITY,
    metadata: Optional[VideoMetadata] = None,
) -> List[DecodedFrame]:
    """抽取指定区间内的视频关键帧（严格递增时间戳）。"""
    resolved = Path(path)
    meta = metadata or probe_video(resolved)
    if not meta.has_video:
        raise VideoDecodeError(f"文件 '{resolved.name}' 不包含视频轨")

    eff_start, eff_end, targets = _compute_sample_timestamps(
        duration_seconds=meta.duration_seconds,
        start_seconds=start_seconds,
        end_seconds=end_seconds,
        fps=fps,
        max_frames=max_frames,
    )

    if _has_pyav():
        return _read_frames_pyav(
            resolved,
            meta=meta,
            start_sec=eff_start,
            end_sec=eff_end,
            targets=targets,
            crop=crop,
            size=size,
            max_long_edge=max_long_edge,
            jpeg_quality=jpeg_quality,
        )

    ffmpeg_bin, _ = _find_ffmpeg_pair()
    if ffmpeg_bin:
        return _read_frames_ffmpeg(
            resolved,
            ffmpeg_bin=ffmpeg_bin,
            targets=targets,
            start_sec=eff_start,
            end_sec=eff_end,
            crop=crop,
            size=size,
            max_long_edge=max_long_edge,
            jpeg_quality=jpeg_quality,
        )

    raise VideoDecodeError(
        "当前环境缺少视频解码依赖（未安装 PyAV 且未检测到 ffmpeg）。"
        "请运行 `pip install av` 或安装 ffmpeg。"
    )


def _encode_pcm_to_wav_bytes(samples_i16: Any, sample_rate: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(samples_i16.tobytes())
    return buf.getvalue()


def _encode_pcm_to_m4a_bytes(samples_f32: Any, sample_rate: int) -> bytes:
    import av
    import numpy as np

    buf = io.BytesIO()
    out_container = av.open(buf, mode="w", format="ipod")
    try:
        out_stream = out_container.add_stream("aac", rate=sample_rate)
        out_stream.layout = "mono"
        try:
            out_stream.bit_rate = 48000
        except Exception:
            pass

        chunk = 1024
        pts = 0
        total = int(samples_f32.shape[0])
        for i in range(0, total, chunk):
            seg = samples_f32[i : i + chunk]
            if seg.shape[0] < chunk:
                seg = np.pad(seg, (0, chunk - seg.shape[0]))
            af = av.AudioFrame.from_ndarray(
                seg.astype(np.float32, copy=False).reshape(1, -1),
                format="fltp",
                layout="mono",
            )
            af.sample_rate = sample_rate
            af.pts = pts
            pts += chunk
            for pkt in out_stream.encode(af):
                out_container.mux(pkt)
        for pkt in out_stream.encode():
            out_container.mux(pkt)
    finally:
        out_container.close()
    return buf.getvalue()


def _extract_audio_pyav(
    path: Path,
    *,
    start_seconds: float,
    end_seconds: Optional[float],
    max_duration_seconds: float,
    fmt: str,
    sample_rate: int,
) -> Optional[DecodedAudio]:
    import av
    import numpy as np

    try:
        container = av.open(str(path))
    except Exception as exc:
        raise VideoDecodeError(f"无法打开媒体音轨 '{path.name}': {exc}") from exc

    try:
        astream = next((s for s in container.streams if s.type == "audio"), None)
        if astream is None:
            return None

        req_start = max(0.0, float(start_seconds))
        req_end = float(end_seconds) if end_seconds is not None else None
        if req_end is not None:
            req_end = min(req_end, req_start + max_duration_seconds)
        else:
            req_end = req_start + max_duration_seconds

        if req_end <= req_start:
            return None

        if req_start > 0.2:
            try:
                container.seek(int(max(0.0, req_start - 0.25) * av.time_base), backward=True)
            except Exception:
                pass

        resampler = av.AudioResampler(format="flt", layout="mono", rate=sample_rate)
        tb = astream.time_base
        collected: List[np.ndarray] = []
        collected_samples = 0
        max_samples = int(math.ceil((req_end - req_start) * sample_rate))
        cursor_sec = 0.0

        for frame in container.decode(astream):
            if frame.pts is not None and tb:
                frame_start = float(frame.pts * tb)
            elif frame.time is not None:
                frame_start = float(frame.time)
            else:
                frame_start = cursor_sec

            for out_frame in resampler.resample(frame):
                arr = out_frame.to_ndarray().reshape(-1).astype(np.float32, copy=False)
                if arr.size == 0:
                    continue
                frame_dur = float(arr.size) / float(sample_rate)
                frame_end = frame_start + frame_dur
                cursor_sec = frame_end

                if frame_end <= req_start:
                    frame_start = frame_end
                    continue
                if frame_start >= req_end:
                    break

                # 按样本精确裁切窗口
                trim_l = max(0, int(round((req_start - frame_start) * sample_rate))) if frame_start < req_start else 0
                trim_r = arr.size
                if frame_end > req_end:
                    trim_r = max(trim_l, int(round((req_end - frame_start) * sample_rate)))
                sliced = arr[trim_l:trim_r]
                if sliced.size > 0:
                    remaining = max_samples - collected_samples
                    if remaining <= 0:
                        break
                    if sliced.size > remaining:
                        sliced = sliced[:remaining]
                    collected.append(sliced)
                    collected_samples += int(sliced.size)
                frame_start = frame_end

            if collected_samples >= max_samples or cursor_sec >= req_end + 0.05:
                break

        # Flush resampler
        if collected_samples < max_samples:
            try:
                for out_frame in resampler.resample(None):
                    arr = out_frame.to_ndarray().reshape(-1).astype(np.float32, copy=False)
                    if arr.size > 0:
                        rem = max_samples - collected_samples
                        if rem <= 0:
                            break
                        collected.append(arr[:rem])
                        collected_samples += min(int(arr.size), rem)
            except Exception:
                pass

        if not collected:
            return None

        pcm_f32 = np.clip(np.concatenate(collected), -1.0, 1.0)
        actual_dur = float(pcm_f32.shape[0]) / float(sample_rate)
        if actual_dur < _MIN_AUDIO_DURATION_SEC:
            return None

        norm_fmt = fmt.lower().strip()
        if norm_fmt == "wav":
            pcm_i16 = (pcm_f32 * 32767.0).astype("<i2")
            raw_bytes = _encode_pcm_to_wav_bytes(pcm_i16, sample_rate)
            media_type = "audio/wav"
        else:
            raw_bytes = _encode_pcm_to_m4a_bytes(pcm_f32, sample_rate)
            media_type = "audio/mp4"

        return DecodedAudio(
            start_seconds=round(req_start, 4),
            duration_seconds=round(actual_dur, 4),
            media_type=media_type,
            audio_bytes=raw_bytes,
        )
    finally:
        try:
            container.close()
        except Exception:
            pass


def _extract_audio_ffmpeg(
    path: Path,
    *,
    ffmpeg_bin: str,
    start_seconds: float,
    end_seconds: Optional[float],
    max_duration_seconds: float,
    fmt: str,
    sample_rate: int,
) -> Optional[DecodedAudio]:
    req_start = max(0.0, float(start_seconds))
    dur_limit = max_duration_seconds
    if end_seconds is not None:
        dur_limit = min(dur_limit, max(0.0, float(end_seconds) - req_start))
    if dur_limit < _MIN_AUDIO_DURATION_SEC:
        return None

    norm_fmt = fmt.lower().strip()
    is_wav = norm_fmt == "wav"
    ext = ".wav" if is_wav else ".m4a"
    media_type = "audio/wav" if is_wav else "audio/mp4"

    with tempfile.TemporaryDirectory(prefix="lry_vaudio_") as tmpdir:
        out_path = Path(tmpdir) / f"clip{ext}"
        cmd = [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel", "error",
            "-ss", f"{req_start:.4f}",
            "-t", f"{dur_limit:.4f}",
            "-i", str(path),
            "-vn",
            "-ac", "1",
            "-ar", str(sample_rate),
        ]
        if is_wav:
            cmd += ["-c:a", "pcm_s16le", str(out_path)]
        else:
            cmd += ["-c:a", "aac", "-b:a", "48k", "-movflags", "+faststart", str(out_path)]
        proc = subprocess.run(cmd, timeout=120, **_subprocess_kwargs())
        if proc.returncode != 0 or not out_path.is_file():
            return None
        data = out_path.read_bytes()
        if not data:
            return None
        return DecodedAudio(
            start_seconds=round(req_start, 4),
            duration_seconds=round(dur_limit, 4),
            media_type=media_type,
            audio_bytes=data,
        )


def extract_video_audio(
    path: Path | str,
    *,
    start_seconds: float = 0.0,
    end_seconds: Optional[float] = None,
    max_duration_seconds: float = 600.0,
    fmt: str = "m4a",
    sample_rate: int = 16000,
) -> Optional[DecodedAudio]:
    """提取视频中的音轨片段（无音轨或短于 15ms 返回 None）。"""
    resolved = Path(path)
    if not resolved.is_file():
        raise VideoDecodeError(f"视频文件不存在: {resolved}")
    if _has_pyav():
        return _extract_audio_pyav(
            resolved,
            start_seconds=start_seconds,
            end_seconds=end_seconds,
            max_duration_seconds=max_duration_seconds,
            fmt=fmt,
            sample_rate=sample_rate,
        )
    ffmpeg_bin, _ = _find_ffmpeg_pair()
    if ffmpeg_bin:
        return _extract_audio_ffmpeg(
            resolved,
            ffmpeg_bin=ffmpeg_bin,
            start_seconds=start_seconds,
            end_seconds=end_seconds,
            max_duration_seconds=max_duration_seconds,
            fmt=fmt,
            sample_rate=sample_rate,
        )
    return None


def format_timestamp(seconds: float) -> str:
    """将秒数格式化为可读时间戳，如 ``01:23.4`` 或 ``00:05.0``。"""
    s = max(0.0, float(seconds))
    mins = int(s // 60)
    rem = s - mins * 60
    if mins >= 60:
        hrs = mins // 60
        mins = mins % 60
        return f"{hrs:02d}:{mins:02d}:{rem:04.1f}"
    return f"{mins:02d}:{rem:04.1f}"


__all__ = [
    "VideoDecodeError",
    "VideoMetadata",
    "DecodedFrame",
    "DecodedAudio",
    "probe_video",
    "read_video_frames",
    "extract_video_audio",
    "format_timestamp",
]
