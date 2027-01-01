"""
LLM 客户端 - 支持多种后端提供商
- openai: OpenAI 兼容模式（默认）
- anthropic: Anthropic 原生模式
"""
import asyncio
import contextvars
import logging
import math
import os
import json
import re
import time
from typing import Optional, AsyncIterator, List, Dict, Any, Tuple
from dotenv import load_dotenv

# ⚠️ 必须在 .tools 等子模块 import 之前 load_dotenv()——
# clean_registry 模块顶部 _FEATURE_CRON_TOOL 等条件注册 flag 是 module-load 时
# 立刻求值，晚加载 .env 的话这些 flag 永远拿到空字符串 → flag-gated 工具
# 全部不注册（2026-05-01 实测：柳如烟数工具时 cron_* 看不见就是这个根因）
load_dotenv()

from .anthropic_client import LLMError, LLMErrorCode
from .tools import get_tool_registry
from .tools.builtin.registry_core import (
    CONCURRENCY_EXCLUSIVE,
    CONCURRENCY_READ,
    CONCURRENCY_WRITE,
    build_tool_call_meta_list,
    format_tool_result_for_display,
    is_tool_result_error,
    stream_dispatch_batch,
)


def _safe_registry_concurrency_class(tool_registry: Any, tool_name: Optional[str]) -> Optional[str]:
    if not tool_name:
        return None
    getter = getattr(tool_registry, "get_concurrency_class", None)
    if not callable(getter):
        return None
    try:
        val = getter(tool_name)
    except Exception:
        return None
    if isinstance(val, str) and val in (CONCURRENCY_READ, CONCURRENCY_WRITE, CONCURRENCY_EXCLUSIVE):
        return val
    return None


def _build_tool_result_stream_event(
    fn_name: str,
    tool_use_id: Optional[str],
    res_entry: Dict[str, Any],
    *,
    fallback_meta: Optional[Dict[str, Any]] = None,
    include_trace_id: bool = False,
) -> Dict[str, Any]:
    """把 dispatch_batch 单条结果组装成前端消费的 tool_result SSE 事件（带耗时/错误/调度元数据）。"""
    if "exception" in res_entry:
        tool_exc = res_entry["exception"]
        raw_result = f"Tool execution failed: {type(tool_exc).__name__}: {tool_exc}"
        display_result = format_tool_result_for_display(fn_name, raw_result)
        is_err = True
    else:
        raw_result = res_entry.get("result", "")
        content_blocks = _extract_content_blocks_from_tool_result(raw_result)
        if content_blocks is not None:
            display_result = _display_text_for_blocks(content_blocks, raw_result)
        else:
            display_result = format_tool_result_for_display(
                fn_name,
                raw_result if isinstance(raw_result, str) else str(raw_result),
            )
        if "is_error" in res_entry:
            is_err = bool(res_entry["is_error"])
        else:
            is_err = is_tool_result_error(raw_result)

    ev: Dict[str, Any] = {
        "type": "tool_result",
        "name": fn_name,
        "result": display_result,
        "tool_use_id": tool_use_id,
    }
    if include_trace_id and tool_use_id:
        ev["trace_id"] = tool_use_id
    if is_err:
        ev["is_error"] = True
    elif "is_error" in res_entry:
        ev["is_error"] = False
    duration_ms = res_entry.get("duration_ms")
    if isinstance(duration_ms, int) and not isinstance(duration_ms, bool) and duration_ms >= 0:
        ev["duration_ms"] = duration_ms
    meta_src = fallback_meta or {}
    for k in ("concurrency_class", "stage_index", "stage_mode", "stage_size"):
        val = res_entry.get(k)
        if val is None:
            val = meta_src.get(k)
        if val is not None:
            ev[k] = val
    return ev
from .tool_loop_guard import (
    ToolLoopGuard,
    ToolLoopStop,
    build_tool_loop_notice_event,
    build_tool_loop_user_message,
)

logger = logging.getLogger(__name__)


def _extract_content_blocks_from_tool_result(result: Any) -> "Optional[List[Dict[str, Any]]]":
    """探查工具返回值里有没有 `_content_blocks` 标记位。

    read_file 读图片时返回 JSON 字符串 `{"_content_blocks": [...], "_meta": {...}}`，
    本函数把它解开返 list[block]；没标记则返 None。

    协议见 docs/architecture_spec.md §3.1.2。
    """
    if isinstance(result, dict):
        blocks = result.get("_content_blocks")
        if isinstance(blocks, list) and blocks:
            return blocks
        return None
    if not isinstance(result, str):
        return None
    s = result.lstrip()
    # 快速 short-circuit：避免对每个文本 result 都走 json.loads
    if not s.startswith("{") or "_content_blocks" not in s:
        return None
    try:
        parsed = json.loads(s)
    except (json.JSONDecodeError, ValueError):
        return None
    if not isinstance(parsed, dict):
        return None
    blocks = parsed.get("_content_blocks")
    if isinstance(blocks, list) and blocks:
        return blocks
    return None


def _display_text_for_blocks(blocks: List[Dict[str, Any]], result: Any) -> str:
    """从 _content_blocks 派生一段不含 base64 的纯文本，供 SSE 推前端 / log 用。

    优先收集 text block；如果 result 是带 _meta 的 dict / JSON，也并入摘要。
    """
    parts: List[str] = []
    for b in blocks:
        if isinstance(b, dict):
            if b.get("type") == "text" and isinstance(b.get("text"), str):
                parts.append(b["text"])
            elif b.get("type") == "image":
                src = b.get("source") or {}
                mt = src.get("media_type") or "image"
                parts.append(f"[image attachment: {mt}]")
            elif b.get("type") == "document":
                # 2026-05-12 P3: PDF document block (Anthropic native PDF support)
                src = b.get("source") or {}
                mt = src.get("media_type") or "application/pdf"
                parts.append(f"[document attachment: {mt}]")
            elif b.get("type") in ("video", "video_ref"):
                mt = (
                    (b.get("source") or {}).get("media_type")
                    if isinstance(b.get("source"), dict)
                    else b.get("media_type")
                ) or "video/mp4"
                dur = b.get("duration_seconds")
                dur_s = f", {float(dur):.1f}s" if isinstance(dur, (int, float)) else ""
                parts.append(f"[video attachment: {mt}{dur_s}]")
            elif b.get("type") in ("audio", "audio_ref"):
                mt = (
                    (b.get("source") or {}).get("media_type")
                    if isinstance(b.get("source"), dict)
                    else b.get("media_type")
                ) or "audio/mp4"
                dur = b.get("duration_seconds")
                dur_s = f", {float(dur):.1f}s" if isinstance(dur, (int, float)) else ""
                parts.append(f"[audio attachment: {mt}{dur_s}]")
    meta_str = ""
    try:
        if isinstance(result, str) and "_meta" in result:
            parsed = json.loads(result)
            meta = parsed.get("_meta") if isinstance(parsed, dict) else None
            if isinstance(meta, dict):
                size = meta.get("size_bytes")
                path = meta.get("path")
                if path:
                    meta_str = f" (path={path}" + (f", size={size}B)" if size else ")")
    except (json.JSONDecodeError, ValueError, TypeError):
        pass
    return ("\n".join(parts) + meta_str) or "(image attached)"


def _split_text_and_image_blocks(
    blocks: List[Dict[str, Any]],
) -> Tuple[str, List[Dict[str, Any]]]:
    """从 _content_blocks 拆出 text 字符串和 image blocks 列表。

    多模态延迟图像投递机制 设计（2026-05-12 流派切换）：image 不再嵌 tool_result.content
    （某些反代如 llhub.top 在内部转 OpenAI 协议时会把 tool_result 里的 image
    block 剥光 → 模型只看到 base64 字符串噪声 → 自信瞎编。事故复现见
    scripts/llhub_probe_image_2026-05-12.py 跑出的 case A 对比 case B）。

    解法：image 拆出来当独立 user message 喂给模型，跟 多模态延迟图像投递机制 一致——
    任何反代（真 Anthropic 透传 / 伪 Anthropic 转 OpenAI）的 image-in-user-message
    路径都合法，不会再丢图。本函数负责把 _content_blocks 拆成两半：
    - text 部分聚合成字符串供 caller stuff 进 tool_result.content（含 anchor）
    - image 部分作为独立 list 让 caller 拼到下一条 user message

    Returns:
        (text_str, image_blocks_list)
        - text_str: 非空时含原 text block 内容（多个 text 用 \\n 连）
        - image_blocks_list: 0+ 个 image / image_ref block，原顺序保留
    """
    text_parts: List[str] = []
    image_blocks: List[Dict[str, Any]] = []
    for b in blocks:
        if not isinstance(b, dict):
            continue
        btype = b.get("type")
        if btype == "text":
            txt = b.get("text", "")
            if txt:
                text_parts.append(txt)
        elif btype in ("image", "image_ref", "document", "video", "video_ref", "audio", "audio_ref"):
            # 2026-05-12 P3 + 视频/音频多模态扩展：统一复用 deferred user message 路径，
            # 让图像、PDF、原生视频引用与原生音轨都落在合法的 user message.content 位置。
            image_blocks.append(b)
    return ("\n".join(text_parts) if text_parts else ""), image_blocks


def _active_call_supports_native_audio(cfg: Any) -> bool:
    """判定当前调用配置是否支持原生音频块（Codex GPT-6.3+ / OpenAI Responses / Gemini Antigravity）。"""
    if cfg is None:
        return False
    pid = (getattr(cfg, "provider_id", "") or "").lower()
    transport = (getattr(cfg, "transport", "") or "").lower()
    model_id = (getattr(cfg, "model", "") or "").lower()
    base_url = (getattr(cfg, "base_url", "") or "").lower()
    if pid in ("google", "google-antigravity") and "gemini" in model_id:
        return True
    if pid == "codex":
        try:
            from backend.compute_accounts.services.codex_plugin import codex_model_supports_audio
            return codex_model_supports_audio(model_id)
        except Exception:
            return "gpt-6.3" in model_id
    if transport == "openai_responses" or pid == "openai" or "api.openai.com" in base_url:
        try:
            from liuruyan.llm.clients.openai_responses import model_supports_responses_audio
            return model_supports_responses_audio(model_id)
        except Exception:
            return "gpt-6.3" in model_id
    return False


def _maybe_downgrade_images_for_non_vision_model(
    text_str: str,
    image_blocks: List[Dict[str, Any]],
) -> Tuple[str, List[Dict[str, Any]]]:
    """按当前模型能力过滤多模态块：非 vision 降级图/视频/文档，非原生音频模型降级音频块。"""
    if not image_blocks:
        return text_str, image_blocks
    has_vision = True
    has_audio = True
    model_id = ""
    try:
        cfg = _active_call_config_var.get()
        if cfg is None:
            return text_str, image_blocks  # fail-open: 无 cc
        model_id = getattr(cfg, "model", "") or ""
        if not model_id:
            return text_str, image_blocks  # fail-open: 无 model
        cfg_tags = getattr(cfg, "tags", None)
        if cfg_tags:
            has_vision = "vision" in cfg_tags
        else:
            from backend.providers.capabilities import infer_capabilities
            has_vision = "vision" in infer_capabilities(model_id)
        has_audio = _active_call_supports_native_audio(cfg)
    except Exception:
        return text_str, image_blocks  # fail-open: 判断失败不误杀

    kept: List[Dict[str, Any]] = []
    placeholders: List[str] = []
    for b in image_blocks:
        if not isinstance(b, dict):
            continue
        btype = b.get("type")
        if btype in ("audio", "audio_ref"):
            if has_audio:
                kept.append(b)
            else:
                mt = (
                    (b.get("source") or {}).get("media_type")
                    if isinstance(b.get("source"), dict)
                    else b.get("media_type")
                ) or "audio"
                placeholders.append(
                    f"[audio attachment: {mt} (native audio unsupported on current model)]"
                )
            continue

        if has_vision:
            kept.append(b)
            continue

        if btype == "image":
            src = b.get("source") or {}
            media = src.get("media_type") or "image/unknown"
            placeholders.append(
                f"[image attachment: {media} (pixels unavailable; current model has no vision capability)]"
            )
        elif btype == "document":
            src = b.get("source") or {}
            media = src.get("media_type") or "application/pdf"
            placeholders.append(
                f"[document attachment: {media} (vision/document unsupported on current model)]"
            )
        elif btype == "image_ref":
            sha = (b.get("sha256") or "?")[:8]
            placeholders.append(
                f"[image attachment: sha256={sha}... (pixels unavailable; current model has no vision capability)]"
            )
        elif btype in ("video", "video_ref"):
            vid = str(b.get("video_id") or b.get("sha256") or "?")[:16]
            placeholders.append(
                f"[video attachment: id={vid} (video unavailable; current model has no vision capability)]"
            )

    if not placeholders:
        return text_str, kept

    combined = "\n".join(placeholders)
    new_text = (text_str + "\n" + combined) if text_str else combined
    try:
        logger.warning(
            "[VISION-DOWNGRADE] model=%r 降级 %s 个不兼容媒体块（vision=%s, audio=%s）",
            model_id, len(placeholders), has_vision, has_audio,
        )
    except Exception:
        pass
    return new_text, kept


def _build_tool_image_user_message(
    image_blocks: List[Dict[str, Any]],
    tool_names: List[str],
) -> Dict[str, Any]:
    """组装 多模态延迟图像投递机制 的 deferred image user message。

    一条 user message 含 leading text + 1+ image block，紧跟在 tool_results
    user message 之后；模型看到这条 message 时知道是上一轮工具产出的图。

    Args:
        image_blocks: image / image_ref block 列表（一轮 N 个工具的所有图合并）
        tool_names: 关联的工具名列表（用于 leading text；空 / 重复自动归一）

    Returns:
        OpenAI std 格式的 user message dict（content 是 list[block]）。
        - Anthropic 路径：to_anthropic_messages 保留 list 透传
        - OpenAI 路径：to_openai_messages 把 image block 转 image_url
    """
    unique_names = sorted({n for n in tool_names if n})
    # 2026-05-12 P3: 混合 image / document blocks 时说 "file(s)" 更准。
    # 根据 blocks 内容动态选一个贴切措辞：全是 image 说 image(s)，
    # 全是 document 说 document(s)，混合说 file(s)。
    has_image = any(
        isinstance(b, dict) and b.get("type") in ("image", "image_ref")
        for b in image_blocks
    )
    has_document = any(
        isinstance(b, dict) and b.get("type") == "document"
        for b in image_blocks
    )
    has_video = any(
        isinstance(b, dict) and b.get("type") in ("video", "video_ref")
        for b in image_blocks
    )
    has_audio = any(
        isinstance(b, dict) and b.get("type") in ("audio", "audio_ref")
        for b in image_blocks
    )
    kinds = sum(bool(x) for x in (has_image, has_document, has_video, has_audio))
    if kinds > 1:
        kind_word = "media" if (has_video or has_audio) and not has_document else "file(s)"
    elif has_video:
        kind_word = "video(s)"
    elif has_audio:
        kind_word = "audio"
    elif has_document:
        kind_word = "document(s)"
    else:
        kind_word = "image(s)"
    if unique_names:
        leading = (
            f"Attached {kind_word} from {' / '.join(unique_names)} tool result(s) above:"
        )
    else:
        leading = f"Attached {kind_word} from tool result(s) above:"
    return {
        "role": "user",
        "content": [
            {"type": "text", "text": leading},
            *image_blocks,
        ],
    }


# tool_result.content 里 image / document 被拆走后追加的 anchor 文字。
# 2026-05-12 P3 后拆走的不只 image，还可能是 document（PDF），文字改成通用 attachment。
# 常量名保留 _TOOL_RESULT_IMAGE_ANCHOR 不改，避免联动修改 anthropic_client.py / 测试文件。
_TOOL_RESULT_IMAGE_ANCHOR = " [attachment(s) shown in following user message]"


# ── 工具调用 context（task-local）──
# LLMClient 是全局单例，必须用 ContextVar 隔离 per-task 状态；用实例变量会被
# 并发会话的 chat() 互相覆盖，造成工具/runtime 拿到错误 session_id 的 bug。
_current_agent_id_var: "contextvars.ContextVar[Optional[str]]" = contextvars.ContextVar(
    "llm_current_agent_id", default=None
)
_current_session_id_var: "contextvars.ContextVar[Optional[str]]" = contextvars.ContextVar(
    "llm_current_session_id", default=None
)
# 记账归属会话 ID（与运行时隔离 session_id 解耦）：
# 狼人杀 / 谁是卧底 / 自主协作会为每个角色分配独立虚拟会话 ID 隔离上下文，
# 记账时通过本 ContextVar 归属到父级议事厅会话（或按整局归一的逻辑 ID），
# 既不虚增活跃会话，也不污染父会话历史与上下文窗口估算。
_accounting_session_id_var: "contextvars.ContextVar[Optional[str]]" = contextvars.ContextVar(
    "llm_accounting_session_id", default=None
)

# 2026-05-12 P3 方案：当前 LLM 调用的 provider 是否原生支持 Anthropic PDF document block。
# - True：走 Anthropic 原生路径（anthropic_client.chat），PDF 可以 base64 直接喂给 Claude
#   自己解析（质量最高，复杂版式 / 表格 / 公式都能识别）
# - False（默认）：走 OpenAI 兼容路径（含伪 Anthropic 反代），file_tools 会用 pypdf
#   抽文本作为兜底（所有 provider 都能消费的纯文本形态）
#
# 设置点：anthropic_client.chat 入口 set True。llm_client._chat_with_tools 默认 False
# 不显式 set（保持 ContextVar default）。
# 读取点：file_tools._read_pdf 读 var 决定走哪条路径。
#
# 为什么是 ContextVar 而不是判断 self.provider：file_tools.py 是工具层 helper，
# 不持有 LLMClient/AnthropicNative 实例引用；用 ContextVar 解耦层级。同时
# ContextVar 按 asyncio task 隔离，并发会话不互串。
_provider_supports_pdf_native_var: "contextvars.ContextVar[bool]" = contextvars.ContextVar(
    "llm_provider_supports_pdf_native", default=False
)

# ── per-call model config（per-agent model routing 阶段 3 Commit 3.0）──
# 设计抉择 Q1'（混合 Y）：
#
# - LLMClient.chat 显式接 `call_config: Optional[CallModelConfig] = None` 参数
# - 同时维护这个 ContextVar，chat 一开头自动 set；`_get_api_client` 自动读
# - 调用点（worker / main.py 等）外层用 `with use_call_config(cfg):`
#   set 一次，让中间层（agent.chat / LeadAgent.run_streaming / subagent.engine）
#   不必逐层透传——它们最终落到 LLMClient.chat 时 ContextVar 已经 set 好
# - 全程**绝不写**任何 LLMClient 实例字段；并发会话之间 ContextVar 按 asyncio
#   task 隔离，零串扰
#
# 为什么是 ContextVar 而不是实例字段：跟 _current_session_id_var 同样的理由——
# LLMClient 是进程单例，实例字段并发改写会串扰（已踩过的坑，详见上面注释）。
_active_call_config_var: "contextvars.ContextVar[Optional[Any]]" = contextvars.ContextVar(
    "llm_active_call_config", default=None
)

# ── Disable-thinking ContextVar（per-task）──
# 2026-05-25 思考块翻译 v2：辅助任务（如思考块翻译）调用 LLM 时设 True，
# 让两条 provider 路径在构造 CoreRequest 时跳过 reasoning：
# - OpenAI 路径：extras["reasoning_effort"] = "none"（GPT-5/o-series/GLM 等支持）
# - Anthropic 路径：extras["temperature"] = 0.0 → 触发 AnthropicThinkingPlugin
#   "caller 已塞 temperature 时尊重不覆盖" 的逃生舱（plugin
#   @anthropic_thinking.py:67），跳过自动注入 thinking={enabled, ...}
# 不传则保持默认行为（reasoning model 会照常 reason），完全向后兼容。
# 主对话/工具调用/记忆压缩等其他场景**绝不**该设这个 var——
# 它纯粹是给"翻译/字符串处理"这种"不要让 model 自由发挥"的辅助任务用的。
_disable_thinking_var: "contextvars.ContextVar[bool]" = contextvars.ContextVar(
    "llm_disable_thinking", default=False
)

_VALID_REASONING_EFFORTS = frozenset({
    "none", "minimal", "low", "medium", "high", "xhigh", "max",
})

_active_reasoning_effort_var: "contextvars.ContextVar[Optional[str]]" = contextvars.ContextVar(
    "llm_reasoning_effort", default=None
)

_active_context_window_var: "contextvars.ContextVar[Optional[int]]" = contextvars.ContextVar(
    "llm_context_window", default=None
)


def normalize_reasoning_effort(effort: Optional[str]) -> Optional[str]:
    """Normalize user-selected reasoning effort; return None when unset/'default'/'auto'."""
    if not effort:
        return None
    val = str(effort).strip().lower()
    if val in ("", "default", "auto"):
        return None
    if val in _VALID_REASONING_EFFORTS:
        return val
    return None


def normalize_context_window(window: Optional[int]) -> Optional[int]:
    """Normalize optional positive context window override (in tokens); None means model default."""
    if window is None or isinstance(window, bool):
        return None
    try:
        val = int(window)
    except (TypeError, ValueError):
        return None
    return val if val > 0 else None


def use_reasoning_effort(effort: Optional[str]):
    """Context manager：为当前 asyncio task 作用域绑定用户选定的 reasoning_effort。"""
    from contextlib import contextmanager

    normalized = normalize_reasoning_effort(effort)

    @contextmanager
    def _ctx():
        token = _active_reasoning_effort_var.set(normalized)
        try:
            yield
        finally:
            _active_reasoning_effort_var.reset(token)

    return _ctx()


def use_context_window(window: Optional[int]):
    """Context manager：为当前 asyncio task 作用域绑定用户手选的 context_window。"""
    from contextlib import contextmanager

    normalized = normalize_context_window(window)

    @contextmanager
    def _ctx():
        token = _active_context_window_var.set(normalized)
        try:
            yield
        finally:
            _active_context_window_var.reset(token)

    return _ctx()


def use_disable_thinking():
    """Context manager：本块内的 LLM 调用一律关 reasoning。

    用法（典型场景：思考块翻译 / 短字符串处理）::

        with use_disable_thinking():
            result = await client.chat_completion_async(messages)

    与 use_call_config(cfg) 可叠加（ContextVar 互不影响）。
    嵌套安全：内层 set→reset 不污染外层。
    """
    from contextlib import contextmanager

    @contextmanager
    def _ctx():
        token = _disable_thinking_var.set(True)
        try:
            yield
        finally:
            _disable_thinking_var.reset(token)

    return _ctx()


def use_call_config(call_config):
    """上下文管理器：在作用域内把 call_config 注入 LLMClient 用的 ContextVar。

    用法（调用点外层）：
        from .llm_call_config import resolve_call_model_config
        from .llm_client import use_call_config

        cfg = resolve_call_model_config(agent_id=..., override=..., session=...)
        with use_call_config(cfg):
            async for event in agent.chat(...):
                ...

    设计：
    - call_config 可以是 None → no-op（让"未配 model 时直接走全局默认"自然降级）
    - 嵌套安全：内层 set 进入后内层生效；reset 后恢复外层
    - asyncio task 隔离：不同 task 之间 ContextVar 各自独立
    """
    from contextlib import contextmanager

    @contextmanager
    def _ctx():
        if call_config is None:
            yield
            return
        token = _active_call_config_var.set(call_config)
        try:
            yield
        finally:
            _active_call_config_var.reset(token)

    return _ctx()


def use_accounting_session(session_id: Optional[str]):
    """上下文管理器：绑定当前任务作用域的 Token 记账归属会话 ID（不改变运行时隔离 session_id）。"""
    from contextlib import contextmanager

    clean = str(session_id).strip() if session_id else None

    @contextmanager
    def _ctx():
        token = _accounting_session_id_var.set(clean)
        try:
            yield
        finally:
            _accounting_session_id_var.reset(token)

    return _ctx()


def use_usage_context(
    *,
    agent_id: Optional[str] = None,
    session_id: Optional[str] = None,
    accounting_session_id: Optional[str] = None,
):
    """上下文管理器：为后台辅助调用（chat_completion / chat_completion_async 等）绑定归因上下文，
    无需改变调用签名，兼容单测桩对象的极简方法签名。
    """
    from contextlib import contextmanager

    clean_agent = str(agent_id).strip() if agent_id is not None and str(agent_id).strip() else None
    clean_session = str(session_id).strip() if session_id is not None and str(session_id).strip() else None
    clean_acct = (
        str(accounting_session_id).strip()
        if accounting_session_id is not None and str(accounting_session_id).strip()
        else None
    )

    @contextmanager
    def _ctx():
        t_agent = _current_agent_id_var.set(clean_agent) if clean_agent is not None else None
        t_sess = _current_session_id_var.set(clean_session) if clean_session is not None else None
        t_acct = _accounting_session_id_var.set(clean_acct) if clean_acct is not None else None
        try:
            yield
        finally:
            if t_acct is not None:
                _accounting_session_id_var.reset(t_acct)
            if t_sess is not None:
                _current_session_id_var.reset(t_sess)
            if t_agent is not None:
                _current_agent_id_var.reset(t_agent)

    return _ctx()


_PROVIDER_ERR_MARKERS = (
    "no longer available",
    "transitioned to a paid",
    "error from provider",
    "上游错误",
    "provider returned error",
)


def _extract_provider_message(err_str: str) -> Optional[str]:
    """从 OpenAI SDK 包装的异常 str 里挖出 provider 给最终用户看的 message。

    OpenAI SDK 抛错形如：
        "Error code: 402 - {'error': {'message': '...真正人话...', 'code': 402, 'metadata': {...}}}"

    或纯文本：
        "Error from provider: ...真正人话... https://example.com/upgrade"

    返回提取出的 message（截断 600 字内），无法识别返 None。
    只在能明确识别"这是 provider 业务错误而非内部 SDK 报错"时才返回，避免假阳性。
    """
    if not err_str:
        return None
    text = err_str

    # 优先：尝试用 ast.literal_eval 解出 OpenAI SDK 错误体里的 dict
    # 形如 "Error code: 402 - {'error': {'message': '...', ...}}"
    import ast
    brace = text.find("{")
    if brace >= 0:
        try:
            parsed = ast.literal_eval(text[brace:])
            if isinstance(parsed, dict):
                err_obj = parsed.get("error") or parsed
                if isinstance(err_obj, dict):
                    msg = err_obj.get("message")
                    if isinstance(msg, str) and msg.strip():
                        return msg.strip()[:600]
        except (ValueError, SyntaxError, MemoryError):
            pass  # body 不是合法 dict literal，走下面正则兜底

    # 正则兜底（处理 message 内含撇号 / 半截 dict 情况——粗粒度即可，能识别就行）
    m = re.search(r"['\"]message['\"]\s*:\s*['\"]([^'\"]{6,800})['\"]", text)
    if m:
        msg = m.group(1).strip()
        if msg:
            return msg[:600]

    # 纯文本特征匹配（无 dict 包装的直白错误）
    lowered = text.lower()
    if any(marker in lowered for marker in _PROVIDER_ERR_MARKERS):
        cleaned = text.strip()
        return cleaned[:600] if len(cleaned) > 600 else cleaned
    return None


def _classify_llm_exception(err_type: str, err_str: str) -> tuple[str, str]:
    lowered = (err_str or "").lower()

    if "insufficient_user_quota" in err_str or "预扣费额度失败" in err_str:
        return "llm_quota_exhausted", "API 账户余额不足。请前往模型服务商后台充值，或切换到更便宜的模型。"
    if "invalid_api_key" in err_str or "incorrect api key" in lowered or err_type == "AuthenticationError":
        # missing Authorization: Bearer <key> ⇒ 用户配的 provider 根本没填 API Key（或填了空串）
        # 这类 provider 通常是 OpenAI 兼容的付费网关，必须配 key；区别于 ollama/lm-studio 本地无 key 场景。
        if "missing authorization" in lowered or "missing api key" in lowered:
            return "llm_auth_failed", "该 provider 需要 API Key，但当前模型对应的 provider 未配置 Key（或为空）。请到「模型管理」给它填上 Key，或切换到已配 Key 的模型。"
        return "llm_auth_failed", "API Key 无效或已过期，请在模型管理中检查（或确认该 provider 是否真的需要 Key）。"

    # OpenRouter / 各 provider 透传的业务错误（如“模型转付费”、“模型不可用”、“区域限制”）。
    # OpenAI SDK 把这类错误包成 BadRequestError / APIStatusError，err_str 形如：
    #   "Error code: 402 - {'error': {'message': '...', 'code': 402, 'metadata': {...}}}"
    # 友好文案直接用 provider 给的 message——它就是面向最终用户写的，通常有“前往 xxx 链接继续使用”等指引。
    _provider_msg = _extract_provider_message(err_str)
    if _provider_msg:
        return "llm_provider_error", _provider_msg
    if "rate_limit" in lowered or err_type == "RateLimitError":
        return "llm_rate_limited", "请求过于频繁，模型服务商限流。请稍等几秒后重试。"
    if (
        err_type in ("APITimeoutError", "ReadTimeout", "WriteTimeout", "ConnectTimeout", "PoolTimeout", "TimeoutError")
        or any(
            k in lowered
            for k in (
                "readtimeout",
                "writetimeout",
                "connecttimeout",
                "pooltimeout",
                "stream idle timeout",
                "响应超时",
                "timed out",
            )
        )
    ):
        return "llm_timeout", "模型请求超时。可能是网络/代理波动、推理耗时较长或上下文过长，请重试。"
    if any(
        k in lowered
        for k in (
            "bad record mac",
            "decryption_failed",
            "ssl:",
            "readerror",
            "writeerror",
            "connecterror",
            "remoteprotocolerror",
            "connection reset",
            "broken pipe",
            "forcibly closed",
            "中途断流",
            "意外掐断",
            "网络传输异常",
            "网络通信异常",
        )
    ):
        return "llm_network_error", "模型连接中途断开（网络/TLS 或代理抖动），自动重试后仍未恢复。请检查代理节点或稍后重试。"
    if "context_length_exceeded" in lowered or "maximum context length" in lowered:
        return "llm_context_overflow", "对话上下文过长，超出模型窗口。可以新建会话或清理一下历史。"

    # Schema 错误：工具定义格式问题
    if "schemacheckerror" in lowered or "schema" in lowered and "required" in lowered:
        return "llm_schema_error", "工具定义格式错误。这是系统内部问题，请联系开发者修复。"

    # 工具不支持错误
    if "tool" in lowered and ("not support" in lowered or "unsupported" in lowered or "不支持" in err_str):
        return "llm_tool_unsupported", "该模型不支持工具调用功能。请切换到支持工具的模型（如 GPT-4、Claude 等）。"

    if "上游返回空响应" in err_str:
        return (
            "llm_empty_response",
            "模型上游本次仅返回了思考过程或空响应，未生成有效正文。请重试，或切换为其他可用模型。",
        )

    if "容量超载" in err_str or "model_capacity_exhausted" in lowered:
        return (
            "llm_upstream_busy",
            "Google 上游模型节点当前算力容量超载，请稍后重试或切换其他模型。",
        )

    if (
        err_type == "InternalServerError"
        or "engineinternalerror" in lowered
        or "system is busy" in lowered
        or "please try again later" in lowered
        or "one_api_error" in lowered
    ):
        return "llm_upstream_busy", "模型服务暂时繁忙，请稍后重试；如果持续出现，可切换到其他模型。"
    return "llm_exception", f"调用模型时出错：{err_type}"


# 上游繁忙类错误的 message 特征串。用于兜底识别那些没有规范 retryable 标志
# 或 HTTP 状态码的错误（例如讯飞 Anthropic 协议把 10012 包在 500/200 响应里，
# classify_anthropic_error 会落到 UNKNOWN(retryable=False)）。
_UPSTREAM_BUSY_MARKERS = (
    "engineinternalerror",
    "one_api_error",
    "system is busy",
    "please try again later",
    "internal server error",
    "10012",
)

_RETRYABLE_BUSY_NOTICE_KINDS = frozenset({
    "llm_upstream_busy",
    "llm_rate_limited",
    "llm_timeout",
})


_QUOTA_EXHAUSTED_MARKERS = (
    "freeusagelimit",
    "insufficient_quota",
    "quota exhausted",
    "quota_exhausted",
    "billing",
    "payment required",
    "exceeded your current quota",
    "usage limit",
    "resource has been exhausted",
    "resource_exhausted",
    "额度已达免费上限",
    "配额已耗尽",
    "配额",
)


def _is_retryable_upstream_error(exc: BaseException) -> bool:
    """识别 upstream_busy / overloaded / rate_limit 类可重试错误。

    对讯飞两种接入都健壮：
    - Anthropic 原生协议：classify_anthropic_error 对讯飞 10012 / engineinternalerror
      通常落到 UNKNOWN(retryable=False)，不能只信 retryable flag，要对 message 兜底匹配
    - OpenAI 兼容协议：_classify_llm_exception 已能识别 one_api_error / engineinternalerror

    **配额耗尽短路**：FreeUsageLimitError / insufficient_quota / billing 类是
    "钱/额度问题"不是"短时拥塞"，retry 必然继续失败且白等 4.5s 还给上游加压。
    线上事故 2026-05-06：subagent 撞免费配额时 retry 2 次每次都失败，总耗时
    20s+，前端 20s 看不到任何事件。这类短路 → 立刻抛给上层标 FAILED。
    """
    err_str = str(exc) or ""
    lowered = err_str.lower()

    # 配额耗尽类：直接判定不可重试（必须先于其它分支判断）
    if any(marker in lowered for marker in _QUOTA_EXHAUSTED_MARKERS):
        return False

    if isinstance(exc, LLMError):
        # 2026-05-21 NETWORK_ERROR 短路：anthropic_client 内层已自己重试 2 次
        # （round_yielded_useful 锁 + exp backoff），外层不该把 NETWORK_ERROR 当
        # 业务繁忙再来 1+2=3 轮——之前的叠加最坏 9 次重试，前端 banner "1/3" 重复
        # 三次循环。OpenAI path 的 silent-stall 也走 NETWORK_ERROR；按相同语义
        # 一次失败即视为真断开，不重试。外层只负责"上游业务繁忙"（OVERLOADED /
        # RATE_LIMIT / 讯飞 10012 / one_api_error 等）。
        if exc.code == LLMErrorCode.NETWORK_ERROR:
            return False
        if exc.retryable:
            return True
        if exc.code in (LLMErrorCode.OVERLOADED, LLMErrorCode.RATE_LIMIT):
            return True
        if any(marker in lowered for marker in _UPSTREAM_BUSY_MARKERS):
            return True
        return False

    err_type = type(exc).__name__
    code, _ = _classify_llm_exception(err_type, err_str)
    if code in ("llm_upstream_busy", "llm_rate_limited", "llm_timeout"):
        return True
    return any(marker in lowered for marker in _UPSTREAM_BUSY_MARKERS)


def _parse_retry_backoffs(raw: str) -> List[float]:
    result: List[float] = []
    for part in (raw or "").split(","):
        part = part.strip()
        if not part:
            continue
        try:
            val = float(part)
        except ValueError:
            continue
        if val > 0:
            result.append(val)
    return result or [1.5, 3.0]


# load_dotenv() 已移到顶部 import 段（避免子模块 module-load 时拿不到 env）


class LLMClient:
    """LLM 客户端（支持多提供商）"""

    def __init__(self, api_key: str = None, base_url: str = None, model: str = None, provider: str = None, default_headers: Dict[str, str] = None):
        self.provider = provider or os.getenv("LLM_PROVIDER", "openai").lower()
        self.api_key = api_key
        self.base_url = base_url
        self.default_headers = dict(default_headers) if default_headers else None
        self.model = model or os.getenv("OPENAI_MODEL", "astron-code-latest")
        self.stream_idle_timeout = int(
            os.getenv("OPENAI_STREAM_IDLE_TIMEOUT_MS")
            or os.getenv("LLM_STREAM_IDLE_TIMEOUT_MS")
            or "180000"
        ) / 1000

        # 延迟初始化 Anthropic client（OpenAI 兼容路径走 ApiClient registry，
        # 不再需要 SDK instance 字段）
        # _anthropic_client 字段保留兼容性，但 _ensure_anthropic_client 实际逻辑
        # 已切到 _anthropic_client_pool（per-agent model routing 阶段 3.5 · Bug 3）。
        # 阶段 4 清理时一并删。
        self._anthropic_client = None
        # AnthropicClient pool（per-agent model routing 阶段 3.5 · Bug 3 修补）：
        # 老路径单坑位缓存 + 不读 ContextVar，导致并发用不同 Claude 配置时互踩。
        # dict pool 按 (api_key, base_url, model) 三元组缓存，LRU(10) 防泄漏。
        # 行为对齐 OpenAI 路径的 ProviderRegistry LRU——同 cc 跨 chat 复用
        # keep-alive，不同 cc 各自实例不串扰。
        self._anthropic_client_pool: Dict[Tuple[str, str, str], Any] = {}
        # 池上限对齐 OpenAI 路径的 ProviderRegistry._DEFAULT_CACHE_SIZE=10
        # （provider_registry.py:27），保持两条路径行为完全对称。
        self._anthropic_pool_max = 10
        self.tool_registry = get_tool_registry()

        # 工具调用 context：用 ContextVar 而非实例变量。
        # 之前用 self._current_* 是 BUG：LLMClient 是全局单例，多并发会话同时跑
        # use_tools=True 时后到的会话会覆盖前一个的 session_id，导致工具/runtime
        # 把状态挂到错误的 parent_session_id（A 的事件 → 跑到 B 的卡片）。
        # ContextVar 按 asyncio task 隔离上下文，每个 chat 调用的子任务拷贝独立 context。
        # 这两个 ContextVar 故意做成实例属性，方便测试中 reset；模块级单实例下行为等价。

    def _ensure_anthropic_client(self):
        """按当前 ContextVar cc 拿 / 建 AnthropicClient（dict pool LRU 命中 ~µs）。

        per-agent model routing 阶段 3.5 · Bug 3 修补（2026-05-11）：
        老路径单坑位缓存 + 不读 ContextVar，并发用不同 Claude 配置时互踩。
        改为 dict pool 按 (api_key, base_url, model) 三元组缓存，LRU(8) 防泄漏。

        cc 缺失时（无 use_call_config 包裹）fallback 到 self.{api_key,model,base_url}，
        保持向后兼容（worker 路径少数边角调用 + 兼容老测试）。

        并发安全：
        - 同 cc 命中同一 client → 共享 AsyncAnthropic + httpx 连接池（协程安全）
        - 不同 cc 各自的 cache_key → 各自实例，零互踩
        - 池满弹出时若该 client 仍被某 task 持有，引用计数不为 0，GC 不回收，
          task 用完正常释放。下次同 cc 来重建一次（极小窗口性能损失）

        与 OpenAI registry LRU 行为对等：跨 chat 同 cc 复用 HTTP keep-alive，
        无连接重建开销（海外 Claude 直连场景节省 0.6-1s/chat 的 TCP+TLS 握手）。
        """
        cc = _active_call_config_var.get()
        if cc is not None:
            api_key = cc.api_key or self.api_key
            model = cc.model
            base_url = cc.base_url or self.base_url
            default_headers = cc.headers_dict() or self.default_headers
        else:
            api_key = self.api_key
            model = self.model
            base_url = self.base_url
            default_headers = self.default_headers

        cache_key = (api_key or "", base_url or "", model or "")

        if cache_key in self._anthropic_client_pool:
            # LRU 触摸：移到末尾（dict 在 Python 3.7+ 保序，迭代顺序 = 插入顺序）
            client = self._anthropic_client_pool.pop(cache_key)
            self._anthropic_client_pool[cache_key] = client
            return client

        if len(self._anthropic_client_pool) >= self._anthropic_pool_max:
            # 池满，弹出最早的
            self._anthropic_client_pool.pop(next(iter(self._anthropic_client_pool)))

        from .anthropic_client import AnthropicClient
        client = AnthropicClient(
            api_key=api_key,
            model=model,
            base_url=base_url,
            default_headers=default_headers,
        )
        self._anthropic_client_pool[cache_key] = client
        return client

    def _resolve_active_model(self) -> str:
        """读当前 ContextVar 里的 cfg.model，缺失时回 self.model。

        per-agent model routing 阶段 3 Commit 3.0+ 修补（2026-05-09）：
        所有 CoreRequest 构造点都必须用这个 helper 而不是直接 self.model——
        否则 _get_api_client 已经按 cfg 选对 provider/url/key，但请求 body 里
        model 仍是 self.model（残留的全局 default 比如 'astron-code-latest'），
        会导致打到 deepseek 端点却带 model=astron-code-latest → 401 ModelError。
        这是 user 2026-05-09 23:18 报的真实事故根因。
        """
        cc = _active_call_config_var.get()
        if cc is not None and getattr(cc, "model", None):
            return cc.model
        return getattr(self, "model", None) or ""

    @staticmethod
    def _inject_reasoning_effort_extra(extras: Dict[str, Any]) -> Dict[str, Any]:
        """Inject active per-request reasoning_effort & compute-account context_window unless suppressed."""
        if _disable_thinking_var.get():
            return extras
        effort = _active_reasoning_effort_var.get()
        if effort and "reasoning_effort" not in extras:
            extras["reasoning_effort"] = effort
        cw = _active_context_window_var.get()
        if cw and "context_window" not in extras:
            cc = _active_call_config_var.get()
            transport = getattr(cc, "transport", None) if cc is not None else None
            if transport in ("compute_account", "google-antigravity"):
                extras["context_window"] = cw
        return extras

    def _get_api_client(self):
        """OpenAI 兼容路径拿 ApiClient（registry LRU cache 命中 ~µs；fail-fast on
        ProviderNotFoundError）。

        共用给 _chat_one_round / _chat_stream / _chat_complete。base_url 已
        进 cache key（v2 P1-E-2b），切讯飞反代 / 自建网关不会命中老实例。

        per-agent model routing 阶段 3 Commit 3.0：
        优先读 `_active_call_config_var`（ContextVar，per-task 隔离），有则用 cfg
        的字段；没有则 fallback 到 self.{provider,model,api_key,base_url,default_headers}。
        这是混合 Y 方案的核心——并发安全的 model 配置注入点。
        """
        from liuruyan.llm import (
            ProviderNotFoundError,
            get_default_registry,
        )

        # 优先读 ContextVar（per-call cfg）
        cc = _active_call_config_var.get()
        if cc is not None:
            provider = cc.provider_kind
            provider_id = getattr(cc, "provider_id", "")
            transport = getattr(cc, "transport", "")
            model = cc.model
            api_key = cc.api_key
            base_url = cc.base_url
            default_headers = cc.headers_dict()
        else:
            provider = self.provider
            provider_id = getattr(self, "provider", "")
            transport = ""
            model = self.model
            api_key = self.api_key
            base_url = self.base_url
            default_headers = self.default_headers

        try:
            from backend.compute_accounts.models_provider import is_pro_provider
            if is_pro_provider(provider_id) or is_pro_provider(provider):
                from backend.compute_accounts.antigravity_client import AntigravityApiClient
                effective_pid = provider_id if is_pro_provider(provider_id) else provider
                return AntigravityApiClient(model, provider_id=effective_pid)
        except ImportError:
            pass

        # 官方 OpenAI API + GPT-6.3+（或显式选 openai_responses 协议）走原生 Responses API
        # 以解锁 agentic video_read（client execution）与原生 input_audio。
        use_responses = (
            transport == "openai_responses"
            or provider == "openai_responses"
        )
        if not use_responses:
            try:
                from liuruyan.llm.clients.openai_responses import model_supports_responses_video_read
                norm_url = (base_url or "").strip().lower()
                is_official_openai = (
                    (provider_id or "").lower() == "openai"
                    or (not norm_url and (provider or "").lower() == "openai")
                    or "api.openai.com" in norm_url
                )
                if is_official_openai and model_supports_responses_video_read(model):
                    use_responses = True
            except ImportError:
                pass

        effective_registry_provider = "openai_responses" if use_responses else provider
        extra_factory_kwargs: Dict[str, Any] = {}
        if use_responses:
            try:
                from backend.media.video_resolver import get_local_video_resolver
                extra_factory_kwargs["video_resolver"] = get_local_video_resolver()
            except Exception:
                pass

        try:
            return get_default_registry().get_client(
                effective_registry_provider,
                model,
                api_key=api_key,
                base_url_override=base_url,
                # Slice 4: 注入工具名白名单 callable，给 text_leaked_tool_call
                # grammar 用（讯飞 GLM5 等文本泄漏 tool_call 救火）。
                # ⚠️ harness 永不 import backend，所以 callable 由 caller 提供
                # 延迟读取——self.tool_registry 是 LLMClient 单例字段，闭包安全。
                get_known_tool_names=lambda: set(self.tool_registry.tools.keys())
                if hasattr(self, "tool_registry") and self.tool_registry is not None
                else set(),
                default_headers=default_headers,
                **extra_factory_kwargs,
            )
        except ProviderNotFoundError as exc:
            raise LLMError(
                f"Unknown provider {provider!r}: {exc}",
                LLMErrorCode.RESPONSE_FORMAT,
                retryable=False,
            ) from exc

    def set_model(self, model: str, base_url: str = None, api_key: str = None, provider: str = None, default_headers: Dict[str, str] = None):
        """切换模型（运行时动态切换）

        Args:
            model: 模型 ID
            base_url: API 地址（可选）
            api_key: API Key（可选）
            provider: 提供商类型 "openai" 或 "anthropic"（可选）
        """
        self.model = model
        if provider:
            self.provider = provider.lower()
        if api_key is not None:
            self.api_key = api_key
        if base_url is not None:
            self.base_url = base_url
        self.default_headers = dict(default_headers) if default_headers else None

        # 重置 Anthropic client 实例，下次调用时重新初始化
        # （OpenAI 兼容路径走 ApiClient registry，cache key 含 base_url 自动区分）
        self._anthropic_client = None

    async def chat(
        self,
        messages: List[Dict[str, str]],
        stream: bool = True,
        use_tools: bool = True,
        agent_id: Optional[str] = None,
        session_id: str = None,
        prompt_cache_info: Dict = None,
        chain_hook=None,
        allowed_tools_override: Optional[List[str]] = None,
        call_config: Optional[Any] = None,
    ) -> AsyncIterator[Dict]:
        """发送聊天请求（外层 wrapper：处理 call_config ContextVar 注入）。

        per-agent model routing 阶段 3 Commit 3.0：
        - `call_config` 是单次调用的 model 配置快照（CallModelConfig），可选
        - 显式传入时这里 set ContextVar，整个 chat 流程用 cfg 的 provider/model/key/url
        - 不传时调用方应在外层用 ``with use_call_config(cfg):`` 设置（间接调用链场景）
        - 都不设时 fallback 到 self.{provider,model,...} 字段（向后兼容老路径）

        实际 LLM 流程逻辑在 `_chat_with_retry` 里，这里只负责 cfg 生命周期。
        """
        if call_config is None:
            async for ev in self._chat_with_retry(
                messages,
                stream=stream,
                use_tools=use_tools,
                agent_id=agent_id,
                session_id=session_id,
                prompt_cache_info=prompt_cache_info,
                chain_hook=chain_hook,
                allowed_tools_override=allowed_tools_override,
            ):
                yield ev
            return
        token = _active_call_config_var.set(call_config)
        try:
            async for ev in self._chat_with_retry(
                messages,
                stream=stream,
                use_tools=use_tools,
                agent_id=agent_id,
                session_id=session_id,
                prompt_cache_info=prompt_cache_info,
                chain_hook=chain_hook,
                allowed_tools_override=allowed_tools_override,
            ):
                yield ev
        finally:
            _active_call_config_var.reset(token)

    async def _chat_with_retry(
        self,
        messages: List[Dict[str, str]],
        stream: bool = True,
        use_tools: bool = True,
        agent_id: Optional[str] = None,
        session_id: str = None,
        prompt_cache_info: Dict = None,
        chain_hook=None,
        allowed_tools_override: Optional[List[str]] = None,
    ) -> AsyncIterator[Dict]:
        """发送聊天请求，支持流式输出和工具调用（返回结构化事件）。

        外层是一个轻量 retry wrapper，针对上游繁忙（讯飞 10012 / engineinternalerror
        / one_api_error / 429 / 529 等）在尚未产出有用事件的窗口内自动重试。工具循环
        一旦启动（首个 content / tool_call / tool_result / thinking 事件 yield 之后）
        即放弃重试以避免副作用重放。

        Args:
            agent_id: 代理 ID
            session_id: 会话 ID（用于工具调用上下文）
            prompt_cache_info: Prompt caching 配置信息，包含:
                - enable_caching: 是否启用缓存
                - static: 静态部分（可缓存）
                - dynamic: 动态部分（不缓存）
            chain_hook: v2 C2-c/C2-d 反向注入钩子（每轮 LLM 完成后调）。
                签名 ``async (round_done: dict) -> bool``。返 True 时立即终止
                工具循环（chain 决定 should_end）。透传给两条 provider 路径：
                - Anthropic provider: 经 AnthropicClient.chat → _chat_with_tools
                - OpenAI provider: 经 LLMClient._chat_with_tools → 每轮 _chat_one_round
                让 mw 08 LoopDetection / mw 14 TitleGen / mw 15 MemoryQueue /
                mw 16 SubagentLimit / mw 17 Clarification 等 after_model 钩子
                在两条 provider 路径上都真生效。
            allowed_tools_override: 可选工具白名单覆盖。当不为 None 时**绕过**
                ``get_agent_manager().get_allowed_tools(agent_id)`` 的查询，
                直接以本列表为白名单。
                Subagent 用法：engine 把 template["tools"] 减去 disallowed 后
                作为 override 传入，确保子代理不会调用模板外的工具。
                None 时维持老行为（按 agent_id 查 manager 白名单）。
                空列表 ``[]`` = 一个工具都不给（合法语义）。
        """
        # 保存当前 agent_id 和 session_id（task-local ContextVar，并发会话隔离）。
        # 约定：None = 未提供角色；显式传入的 "default" 视为真实默认智能体 ID。
        # - use_tools=True：无条件设置并退出时 reset
        # - use_tools=False：显式传入（非 None）时设置并退出时 reset；未传时保留外层任务已有上下文
        _agent_token = None
        _session_token = None
        if use_tools:
            _agent_token = _current_agent_id_var.set(agent_id)
            _session_token = _current_session_id_var.set(session_id)
        else:
            if session_id is not None:
                _session_token = _current_session_id_var.set(session_id)
            if agent_id is not None and str(agent_id).strip():
                _agent_token = _current_agent_id_var.set(str(agent_id).strip())

        max_retries = max(0, int(os.getenv("LLM_RETRY_ON_BUSY_MAX", "2") or 0))
        backoffs = _parse_retry_backoffs(os.getenv("LLM_RETRY_ON_BUSY_BACKOFFS", "1.5,3.0"))

        attempt = 0
        try:
            while True:
                yielded_useful = False
                retry_requested = False

                try:
                    async for event in self._chat_once(
                        messages,
                        stream=stream,
                        use_tools=use_tools,
                        agent_id=agent_id,
                        session_id=session_id,
                        prompt_cache_info=prompt_cache_info,
                        chain_hook=chain_hook,
                        allowed_tools_override=allowed_tools_override,
                    ):
                        etype = event.get("type")
                        kind = event.get("kind")

                        if (
                            etype == "system_notice"
                            and kind in _RETRYABLE_BUSY_NOTICE_KINDS
                            and not yielded_useful
                            and attempt < max_retries
                        ):
                            retry_requested = True
                            break

                        if etype in ("content", "tool_call", "tool_result", "thinking"):
                            yielded_useful = True
                        yield event

                    if not retry_requested:
                        return
                except Exception as exc:
                    if (
                        not yielded_useful
                        and attempt < max_retries
                        and _is_retryable_upstream_error(exc)
                    ):
                        retry_requested = True
                    else:
                        # C4-c-2：non-retryable 异常 raise 前调 chain_hook，让 mw 06
                        # 在 anthropic + OpenAI 任意 provider 的"未被内层归一化的异常"
                        # 路径上真生效（anthropic 路径异常直接 raise LLMError 不 yield，
                        # OpenAI 内层 fallback 已在 _chat_with_tools C4-c 调过一次但
                        # 外层兜底也调一次以覆盖罕见的内层 fallback 抛异常情况）。
                        # chain_hook 调用异常 swallow + log，不影响原异常 raise 语义。
                        if chain_hook is not None:
                            try:
                                err_type = type(exc).__name__
                                err_str = str(exc)
                                kind, friendly = _classify_llm_exception(err_type, err_str)
                                error_round_done = {
                                    "type": "_round_done",
                                    "finish_reason": None,
                                    "has_tool_calls": False,
                                    "has_invalid_tool_calls": False,
                                    "empty_response": False,
                                    "text_only": False,
                                    "current_content": "",
                                    "assistant_msg": None,
                                    "all_tool_call_ids": [],
                                    "tool_result_msgs": [],
                                    "executed_tool_calls": [],
                                    "executed_tool_results": [],
                                    "spawn_dispatched": False,
                                    "invalid_tool_calls": [],
                                    "llm_error": {
                                        "kind": kind,
                                        "friendly": friendly,
                                        "err_type": err_type,
                                        "err_str": err_str,
                                    },
                                }
                                await chain_hook(error_round_done)
                            except Exception:
                                import traceback
                                logger.error(
                                    "[LLMClient] chain_hook (chat outer error path) "
                                    "failed: %s",
                                    traceback.format_exc(),
                                )
                        raise

                backoff = backoffs[min(attempt, len(backoffs) - 1)]
                yield {
                    "type": "system_notice",
                    "kind": "llm_upstream_retry",
                    "content": (
                        f"模型上游繁忙，{backoff:.1f}s 后自动重试"
                        f"（第 {attempt + 1}/{max_retries} 次）"
                    ),
                }
                await asyncio.sleep(backoff)
                attempt += 1
        finally:
            if _session_token is not None:
                _current_session_id_var.reset(_session_token)
            if _agent_token is not None:
                _current_agent_id_var.reset(_agent_token)

    async def _chat_once(
        self,
        messages: List[Dict[str, str]],
        *,
        stream: bool,
        use_tools: bool,
        agent_id: str,
        session_id: Optional[str],
        prompt_cache_info: Optional[Dict],
        chain_hook=None,
        allowed_tools_override: Optional[List[str]] = None,
    ) -> AsyncIterator[Dict]:
        """单次 LLM 尝试（不含重试）。保留原 chat() 的 provider dispatch 逻辑。

        v2 C2-d-3：chain_hook 真透传到两条 provider 路径（Anthropic + OpenAI），
        让 mw 08/14/15/16/17 等 after_model 钩子在两条路径上都真生效。
        """
        # 入口 provider 分流必须读 ContextVar——self.provider 是全局 default，
        # 切 Claude 时 cc.provider_kind=="anthropic"，但 self.provider 残留 OpenAI
        # 会把 Claude 请求错误送进 OpenAI 路径 → AnthropicApiClient 收 OpenAI-only
        # 字段（stream_options / tool_choice）→ TypeError。
        # per-agent model routing 阶段 3.5 · Bug 1 修补（2026-05-11）：补阶段 3
        # 当年只覆盖 OpenAI 路径的遗漏。
        cc = _active_call_config_var.get()

        effective_provider = cc.provider_kind if cc is not None else self.provider
        effective_provider_id = getattr(cc, "provider_id", "") if cc is not None else getattr(self, "provider", "")

        # Anthropic 原生模式
        if effective_provider == "anthropic":
            _ctx_aid = _current_agent_id_var.get()
            eff_agent = _ctx_aid if _ctx_aid is not None else agent_id
            eff_session = _current_session_id_var.get()
            if eff_session is None:
                eff_session = session_id
            async for event in self._ensure_anthropic_client().chat(
                messages, stream, use_tools,
                agent_id=eff_agent,
                session_id=eff_session,
                prompt_cache_info=prompt_cache_info,
                chain_hook=chain_hook,
                allowed_tools_override=allowed_tools_override,
            ):
                yield event
            return

        # OpenAI 兼容模式（不支持缓存）
        if use_tools:
            async for event in self._chat_with_tools(
                messages, stream,
                chain_hook=chain_hook,
                allowed_tools_override=allowed_tools_override,
            ):
                yield event
        else:
            if stream:
                async for event in self._chat_stream(messages):
                    yield event
            else:
                result = await self._chat_complete(messages)
                yield {"type": "content", "text": result}

    @staticmethod
    def _usage_field(usage_obj, key: str, default=None):
        """usage 字段读取：OpenAI SDK 是属性对象，Antigravity/自研客户端给的是 dict。
        两种形态都要能取，否则 dict 形态的 usage 全部归零（bug：算力账号聊天
        顶栏用量徽章永远显示 '—'）。"""
        if isinstance(usage_obj, dict):
            return usage_obj.get(key, default)
        return getattr(usage_obj, key, default)

    @staticmethod
    def _normalize_openai_usage(usage_obj) -> dict | None:
        """OpenAI / 算力账号 / 兼容协议 usage 对象 → 统一 4 字段 dict。

        关键归一化：
        1. OpenAI ChatCompletions 形态（含 `prompt_tokens` / `completion_tokens`）：
           `prompt_tokens` 包含 cached（以及 Devin 的 `cache_creation_input_tokens`），
           剥离出 `cache_read` 与 `cache_create` 后余量入 `input_tokens`，保证
           `total = input + output + cache_read + cache_create` 不重复计数。
        2. Anthropic Messages 形态（如 Liuruyan Claude 通道直透 `input_tokens` /
           `output_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens`）：
           `input_tokens` 本身不含 cache，直接按原值归类。
        3. OpenAI Responses 形态（含 `input_tokens` + `input_tokens_details.cached_tokens`
           且无 Anthropic cache 字段）：`input_tokens` 包含 cached，剥出 `cache_read`。
        4. 全 0 或缺失时返回 None，绝不伪造估算值。

        Returns:
            None - usage_obj 为 None 或全 0
            dict - {input_tokens, output_tokens, cache_read, cache_create}
        """
        if not usage_obj:
            return None
        try:
            _get = LLMClient._usage_field
            raw_prompt = _get(usage_obj, "prompt_tokens", None)
            raw_completion = _get(usage_obj, "completion_tokens", None)

            if raw_prompt is not None or raw_completion is not None:
                prompt_total = max(int(raw_prompt or 0), 0)
                completion = max(int(raw_completion or 0), 0)
                details = _get(usage_obj, "prompt_tokens_details", None)
                cached = 0
                if details is not None:
                    cached = int(_get(details, "cached_tokens", 0) or 0)
                if not cached:
                    input_details = _get(usage_obj, "input_tokens_details", None)
                    if input_details is not None:
                        cached = int(_get(input_details, "cached_tokens", 0) or 0)
                if not cached:
                    cached = int(_get(usage_obj, "cached_tokens", 0) or 0)
                if not cached:
                    cached = int(_get(usage_obj, "cache_read_input_tokens", 0) or 0)
                if cached < 0:
                    cached = 0
                # cached 不能超过 prompt_total（防协议返脏数据）
                cached = min(cached, prompt_total)
                cache_create = int(_get(usage_obj, "cache_creation_input_tokens", 0) or 0)
                if cache_create < 0:
                    cache_create = 0
                cache_create = min(cache_create, max(prompt_total - cached, 0))
                uncached_input = max(prompt_total - cached - cache_create, 0)
                if not (uncached_input or completion or cached or cache_create):
                    return None
                norm = {
                    "input_tokens": uncached_input,
                    "output_tokens": completion,
                    "cache_read": cached,
                    "cache_create": cache_create,
                }
                LLMClient._warn_if_total_mismatch(usage_obj, norm)
                return norm

            # 兜底支持 Anthropic Messages / OpenAI Responses 原始字典形态（如 Liuruyan Claude 算力通道）
            raw_in = _get(usage_obj, "input_tokens", None)
            raw_out = _get(usage_obj, "output_tokens", None)
            raw_cr_anth = _get(usage_obj, "cache_read_input_tokens", None)
            raw_cc_anth = _get(usage_obj, "cache_creation_input_tokens", None)
            if (
                raw_in is None
                and raw_out is None
                and raw_cr_anth is None
                and raw_cc_anth is None
            ):
                return None

            in_val = max(int(raw_in or 0), 0)
            out_val = max(int(raw_out or 0), 0)
            input_details = _get(usage_obj, "input_tokens_details", None)
            if raw_cr_anth is None and raw_cc_anth is None and input_details is not None:
                # OpenAI Responses 原生形态：input_tokens 包含 input_tokens_details.cached_tokens
                cached = max(int(_get(input_details, "cached_tokens", 0) or 0), 0)
                cached = min(cached, in_val)
                uncached_input = max(in_val - cached, 0)
                cache_create = 0
            else:
                # Anthropic Messages 原生形态：input_tokens 不含 cache_read / cache_create
                uncached_input = in_val
                cached = max(int(raw_cr_anth or 0), 0)
                cache_create = max(int(raw_cc_anth or 0), 0)

            if not (uncached_input or out_val or cached or cache_create):
                return None
            norm = {
                "input_tokens": uncached_input,
                "output_tokens": out_val,
                "cache_read": cached,
                "cache_create": cache_create,
            }
            LLMClient._warn_if_total_mismatch(usage_obj, norm)
            return norm
        except Exception:
            return None

    @staticmethod
    def _warn_if_total_mismatch(usage_obj: Any, normalized: Dict[str, int]) -> None:
        """核验上游声明 total_tokens 与归一化四项之和是否一致；差异仅打诊断日志，绝不伪造补齐。"""
        raw_total = LLMClient._usage_field(usage_obj, "total_tokens", None)
        if raw_total is None or isinstance(raw_total, bool):
            return
        try:
            declared = int(raw_total)
        except (TypeError, ValueError):
            return
        if declared <= 0:
            return
        norm_sum = (
            normalized["input_tokens"]
            + normalized["output_tokens"]
            + normalized["cache_read"]
            + normalized["cache_create"]
        )
        if declared != norm_sum:
            logger.warning(
                "[token_usage] upstream declared total_tokens=%d differs from normalized sum=%d "
                "(input=%d output=%d cache_read=%d cache_create=%d)",
                declared,
                norm_sum,
                normalized["input_tokens"],
                normalized["output_tokens"],
                normalized["cache_read"],
                normalized["cache_create"],
            )

    @staticmethod
    def _extract_credit_usage(usage_obj) -> Optional[float]:
        """提取上游（如 Liuruyan）返回的单次积分消耗（credit/credits），未返回则返回 None。"""
        if not usage_obj:
            return None
        for key in ("credit", "credits"):
            raw = LLMClient._usage_field(usage_obj, key, None)
            if raw is None or isinstance(raw, bool):
                continue
            try:
                val = float(raw)
            except (TypeError, ValueError):
                continue
            if not math.isfinite(val) or val < 0:
                continue
            return round(val, 6)
        return None

    @staticmethod
    def _extract_openai_round_token_usage(usage_obj) -> dict | None:
        """从 OpenAI usage 对象提取本轮 token 增量给 mw 10 用。

        跟 _record_openai_usage 用同一份归一化逻辑（_normalize_openai_usage）。
        失败返 None（mw 10 跳过 emit）。
        """
        return LLMClient._normalize_openai_usage(usage_obj)

    async def _record_openai_usage(
        self,
        usage_obj,
        *,
        agent_id: Optional[str] = None,
        session_id: Optional[str] = None,
        model: Optional[str] = None,
        update_context_breakdown: bool = True,
        interrupted: bool = False,
    ) -> None:
        """从 OpenAI/算力账号 usage 对象累加真实 token（解耦工具开关与正式会话依赖）。

        - 无论 use_tools=True/False、无论是否有正式 session_id，只要上游返回真实非零用量，
          一律送入 SessionManager.record_token_usage（全局统计始终记录，有正式会话才记会话账）。
        - 失败留可追踪 warning 日志但不抛向主回复流程。
        """
        normalized = self._normalize_openai_usage(usage_obj)
        if not normalized:
            return
        runtime_sid = session_id if session_id is not None else _current_session_id_var.get()
        accounting_sid = _accounting_session_id_var.get()
        effective_sid = (accounting_sid or runtime_sid or "").strip() or None
        raw_ctx_agent = _current_agent_id_var.get()
        effective_agent = (
            str(agent_id).strip()
            if agent_id is not None and str(agent_id).strip()
            else (str(raw_ctx_agent).strip() if raw_ctx_agent is not None and str(raw_ctx_agent).strip() else None)
        )
        effective_model = (str(model or "").strip() or self._resolve_active_model() or None)
        effective_update_breakdown = bool(
            update_context_breakdown
            and (not accounting_sid or accounting_sid == runtime_sid)
        )
        try:
            from .session import get_session_manager
            await get_session_manager().record_token_usage(
                effective_sid,
                input_tokens=normalized["input_tokens"],
                output_tokens=normalized["output_tokens"],
                cache_read=normalized["cache_read"],
                cache_create=normalized["cache_create"],
                agent_id=effective_agent,
                model=effective_model,
                update_context_breakdown=effective_update_breakdown,
                interrupted=interrupted,
            )
        except Exception as exc:
            logger.warning("[LLMClient] record_token_usage failed sid=%s: %s", effective_sid, exc)
        finally:
            try:
                from backend.collab_runtime.tools import record_collab_turn_usage
                record_collab_turn_usage(
                    uncached_input_tokens=normalized["input_tokens"],
                    cache_read_tokens=normalized["cache_read"],
                    cache_create_tokens=normalized["cache_create"],
                    output_tokens=normalized["output_tokens"],
                    model=effective_model,
                )
            except Exception:
                pass

    def _normalize_tool_arguments(self, raw_args: Any, tool_name: str) -> tuple[Dict[str, Any], List[int]]:
        """
        标准化工具参数，返回 (解析后的参数, 触发的修复层列表)
        """
        repair_layers = []

        if raw_args is None or raw_args == "":
            return {}, repair_layers
        if isinstance(raw_args, dict):
            return raw_args, repair_layers
        if isinstance(raw_args, str):
            try:
                parsed = json.loads(raw_args)
            except json.JSONDecodeError as exc:
                # 尝试多种修复策略
                import re
                fixed = raw_args

                # 策略 1: 修复未转义的反斜杠（Windows 路径）
                try:
                    fixed = fixed.replace('\\', '\\\\').replace('\\\\\\\\', '\\\\')
                    parsed = json.loads(fixed)
                    repair_layers.append(1)
                except json.JSONDecodeError:
                    # 策略 2: 修复未闭合的字符串（尝试补全结尾引号和括号）
                    try:
                        # 检查是否缺少结尾引号
                        if fixed.count('"') % 2 == 1:
                            fixed = fixed + '"}'
                        # 检查是否缺少结尾括号
                        elif not fixed.rstrip().endswith('}'):
                            fixed = fixed + '}'
                        parsed = json.loads(fixed)
                        repair_layers.append(2)
                    except json.JSONDecodeError:
                        # 策略 3: 提取部分有效的 JSON（截断到最后一个完整的键值对）
                        try:
                            # 找到最后一个完整的键值对位置
                            last_complete = fixed.rfind('",')
                            if last_complete > 0:
                                fixed = fixed[:last_complete+1] + '}'
                                parsed = json.loads(fixed)
                                repair_layers.append(3)
                            else:
                                raise exc
                        except json.JSONDecodeError:
                            # 策略 4: 修复多键错误（合并到 command 字段）
                            try:
                                matches = re.findall(r'"([^"]+)":\s*"([^"]*)"', raw_args)
                                if matches and any(k == 'command' for k, _ in matches):
                                    command_parts = [v for k, v in matches]
                                    parsed = {"command": '\n'.join(command_parts)}
                                    repair_layers.append(4)
                                else:
                                    raise exc
                            except json.JSONDecodeError:
                                # 策略 5: 裸 glob/路径当值（如 **/*.py 没加引号）
                                # 模式：":  <非引号-非数字-非合法 JSON token 起始字符> <直到 , 或 }>"
                                # 命中后给值加引号；专门匹配 glob 通配符 / 含路径分隔符的裸 token。
                                try:
                                    fixed5 = re.sub(
                                        r':\s*([*?][^,}\]]*?)(?=\s*[,}\]])',
                                        lambda m: ': "' + m.group(1).strip() + '"',
                                        raw_args,
                                    )
                                    if fixed5 != raw_args:
                                        parsed = json.loads(fixed5)
                                        repair_layers.append(5)
                                    else:
                                        raise exc
                                except (json.JSONDecodeError, Exception):
                                    preview = raw_args[:200].replace("\n", "\\n")
                                    raise LLMError(
                                        f"Tool input JSON parse failed for '{tool_name}': {exc}. Raw: {preview}",
                                        LLMErrorCode.RESPONSE_FORMAT,
                                        retryable=False,
                                    ) from exc
            if isinstance(parsed, dict):
                return parsed, repair_layers
            raise LLMError(
                f"Tool input for '{tool_name}' must be a JSON object, got {type(parsed).__name__}",
                LLMErrorCode.RESPONSE_FORMAT,
                retryable=False,
            )
        raise LLMError(
            f"Tool input for '{tool_name}' must be an object or JSON string, got {type(raw_args).__name__}",
            LLMErrorCode.RESPONSE_FORMAT,
            retryable=False,
        )

    def _build_invalid_tool_call_notice(self, invalid_calls: List[Dict[str, str]]) -> str:
        count = len(invalid_calls)
        samples = []
        for item in invalid_calls[:3]:
            samples.append(f"- {item['name']}: {item['error']}")
        sample_text = "\n".join(samples)
        suffix = "" if count <= 3 else f"\n- 另有 {count - 3} 个工具调用同样无效"
        return (
            f"检测到 {count} 个工具调用参数格式无效，已跳过执行并请求模型重试。\n"
            f"{sample_text}{suffix}"
        )

    def _build_tool_retry_message(self, invalid_calls: List[Dict[str, str]]) -> str:
        details = []
        for item in invalid_calls[:3]:
            details.append(
                f"- 工具: {item['name']}\n"
                f"  错误: {item['error']}\n"
                f"  原始参数片段: {item['raw_arguments']}"
            )
        return (
            "[系统] 你上一轮发出的工具调用参数不是有效 JSON 对象，工具未执行。\n"
            "请只重新发送修正后的工具调用，参数必须是合法 JSON object，不要补充解释，不要把参数写成半截字符串。\n\n"
            + "\n".join(details)
        )

    def _sanitize_tool_call_pairing(self, messages: List[Dict[str, Any]]) -> int:
        """In-place 自愈历史 messages 里 assistant.tool_calls 缺对应 tool message 的残缺。

        历史残缺通常来自上一次 chat 的 tool execute 抛异常或被中断没补齐，
        新一轮 chat 复用同一份 history 时被 gpt-5 严格校验拒（"No tool output found
        for function call call_xxx" 400）。把缺的补成占位 tool message，让 LLM 看到
        旧调用没结果而不是直接 400。返回插入条数（用于日志/调试）。
        """
        inserted = 0
        i = 0
        while i < len(messages):
            msg = messages[i]
            if msg.get("role") == "assistant" and msg.get("tool_calls"):
                tool_calls = msg.get("tool_calls") or []
                ordered_ids: List[str] = []
                id_to_name: Dict[str, str] = {}
                for tc in tool_calls:
                    tc_id = tc.get("id") if isinstance(tc, dict) else None
                    if not tc_id:
                        continue
                    fn = tc.get("function", {}) if isinstance(tc, dict) else {}
                    name = fn.get("name") if isinstance(fn, dict) else None
                    ordered_ids.append(tc_id)
                    id_to_name[tc_id] = name or "?"
                pending = set(ordered_ids)
                j = i + 1
                while j < len(messages) and pending:
                    nxt = messages[j]
                    if nxt.get("role") == "tool":
                        tid = nxt.get("tool_call_id")
                        if tid in pending:
                            pending.discard(tid)
                        j += 1
                    else:
                        break
                if pending:
                    pad = [
                        {
                            "role": "tool",
                            "tool_call_id": tid,
                            "content": (
                                f"[recovered] Tool call '{id_to_name.get(tid, '?')}' "
                                f"(id={tid}) had no recorded output — likely the previous run was "
                                f"interrupted or the tool raised. Treat as failed."
                            ),
                        }
                        for tid in ordered_ids if tid in pending
                    ]
                    messages[j:j] = pad
                    inserted += len(pad)
                    j += len(pad)
                i = j
            else:
                i += 1
        return inserted

    def _pad_tool_messages_for_invalid_batch(
        self,
        messages: List[Dict[str, Any]],
        all_tool_call_ids: List[str],
        invalid_id_to_error: Dict[str, str],
    ) -> None:
        """invalid 分支补齐 messages 配对（gpt-5 严格校验：assistant.tool_calls 必须每个都有匹配 tool message）

        invalid 那些 → tool message content 写解析错误；同批次 valid 那些（部分 invalid 场景下不会执行）→ 写占位说明。
        Anthropic 路径不走此函数（其 native protocol 自带 args schema 校验，invalid_tool_calls 概念只在 OpenAI 兼容层）。
        """
        for tc_id in all_tool_call_ids:
            if not tc_id:
                continue
            err = invalid_id_to_error.get(tc_id)
            if err is not None:
                content = f"Error: invalid tool arguments — {err}"
            else:
                content = "Tool not executed: another tool call in this batch had invalid arguments; the batch will be retried."
            messages.append({
                "role": "tool",
                "tool_call_id": tc_id,
                "content": content,
            })

    def _build_invalid_tool_arguments_stop(
        self,
        invalid_calls: List[Dict[str, str]],
        retry_count: int,
        retry_limit: int,
    ) -> ToolLoopStop:
        return ToolLoopStop(
            reason="invalid_tool_arguments_exhausted",
            message=(
                f"工具调用参数连续 {retry_count} 次无效，已达到重试上限（{retry_limit} 次）。"
                "不要再继续请求工具，请基于当前已有信息直接给出结论，"
                "如果仍有缺口请明确说明。"
            ),
            payload={
                "invalid_tool_call_count": len(invalid_calls),
                "invalid_tool_retry_count": retry_count,
                "invalid_tool_retry_limit": retry_limit,
            },
        )

    async def _chat_stream(self, messages: List[Dict[str, str]]) -> AsyncIterator[Dict[str, str]]:
        """流式输出（无工具）。

        v2 A 迁移：内部从直调 self._ensure_openai_client().chat.completions.create
        切到 ApiClient.send_stream。reasoning_content（GLM 等）由 parser 自动
        翻译为 ParsedEvent.reasoning_delta。
        """
        api_client = self._get_api_client()
        from liuruyan.llm import CoreRequest, RequestContext, use_stream_usage_slot
        from .llm_stream_utils import (
            UsageSettler,
            get_effective_max_output_tokens,
            get_effective_stream_idle_timeout,
            iter_stream_with_idle_timeout,
        )

        # 2026-05-25：辅助任务（思考块翻译等）通过 _disable_thinking_var 关 reasoning。
        # 主对话路径用 _chat_with_tools / _chat_one_round 不走这里，无影响。
        #
        # 2026-05-26 踩坑：早期版本传 `reasoning_effort="none"` 触发了某些 provider
        # 的 schema 校验 400（"unknown variant `none`, expected one of `high/low/
        # medium/max/xhigh`"）。`none` 不是任何标准 provider 的合法值——
        # OpenAI 官方接 `minimal/low/medium/high`，第三方各家白名单不一。
        # 退一步用 `low` 也不行：纯 chat model 的 provider 看到陌生字段会 400。
        #
        # 当前策略：OpenAI 兼容路径**不**传 reasoning_effort，靠翻译 prompt 的
        # XML 硬边界 + 否定式约束 + few-shot 兜底；Anthropic 路径继续在
        # AnthropicClient.chat 里走 temperature=0 → AnthropicThinkingPlugin 逃生舱
        # （那条路是 plugin 内部读 caller-provided temperature 决定要不要注入
        # thinking={enabled,...}，行为完全可控，不会 schema 错）。
        # 真要彻底关 reasoning 的用户：去设置→模型服务→「辅助模型」选个
        # 非 reasoning 的 fast model，比 in-band 字段控制可靠多了。
        extras: Dict[str, Any] = self._inject_reasoning_effort_extra({
            "stream_options": {"include_usage": True},
        })

        core_req = CoreRequest(
            messages=messages,
            system=None,
            tools=None,
            model=self._resolve_active_model(),
            max_tokens=get_effective_max_output_tokens("openai"),
            extras=extras,
        )
        core_ctx = RequestContext(
            agent_id=_current_agent_id_var.get(),
            session_id=_current_session_id_var.get(),
            cancel_event=None,
        )

        # chunk-level idle timeout helper：详见 backend/llm_stream_utils.py
        idle_timeout = get_effective_stream_idle_timeout("openai")
        final_token_usage = None
        final_credits: Optional[float] = None
        usage_settler = UsageSettler()
        with use_stream_usage_slot() as usage_slot:
            try:
                async for ev in iter_stream_with_idle_timeout(
                    api_client.send_stream(core_req, core_ctx),
                    idle_timeout,
                    label="openai",
                ):
                    if ev.type == "content_delta":
                        yield {"type": "content", "text": ev.text}
                    elif ev.type == "reasoning_delta":
                        th_ev: Dict[str, Any] = {"type": "thinking", "text": ev.text}
                        if isinstance(getattr(ev, "duration_ms", None), int) and ev.duration_ms >= 0:
                            th_ev["duration_ms"] = ev.duration_ms
                        yield th_ev
                    elif ev.type == "usage":
                        # 分离有效 Token 用量与积分，避免仅含积分/全 0 的尾帧覆盖前面已收到的真实 Token
                        if self._normalize_openai_usage(ev.payload) is not None:
                            final_token_usage = ev.payload
                        cred = self._extract_credit_usage(ev.payload)
                        if cred is not None:
                            final_credits = cred
                    # tool_call_* / round_end / error 等其他事件类型本路径
                    # 不消费（无工具调用）

                if final_token_usage is None:
                    raw_snap = usage_slot.get("usage")
                    if raw_snap is not None and self._normalize_openai_usage(raw_snap) is not None:
                        final_token_usage = raw_snap

                # 正常结束统一入账一次（受 shield 保护的单次结算任务，等待锁/IO 期间取消仍完整落账且绝不双算）
                if final_token_usage is not None:
                    await usage_settler.settle(
                        lambda: self._record_openai_usage(
                            final_token_usage,
                            update_context_breakdown=False,
                        )
                    )
                if final_credits is not None:
                    yield {"type": "turn_usage", "credits_used": final_credits}
            except GeneratorExit:
                raise
            except BaseException:
                # 流中途断链/超时/取消：
                # - 若正常结算已启动，仅等待同一个受 shield 保护的任务完成，绝不重跑；
                # - 若尚未启动且已收到真实 Token 用量，则启动唯一一次 interrupted=True 补偿结算。
                fallback_usage = final_token_usage
                if fallback_usage is None:
                    raw_snap = usage_slot.get("usage")
                    if raw_snap is not None and self._normalize_openai_usage(raw_snap) is not None:
                        fallback_usage = raw_snap
                await usage_settler.settle_on_abort(
                    (
                        lambda: self._record_openai_usage(
                            fallback_usage,
                            update_context_breakdown=False,
                            interrupted=True,
                        )
                    )
                    if fallback_usage is not None
                    else None
                )
                raise

    async def _chat_complete(self, messages: List[Dict[str, str]]) -> str:
        """非流式输出。

        优先走 ApiClient.send_completion()（真正的 stream=False，避免某些 provider
        流式卡死导致超时）；没有 send_completion 的 client 退回累积 _chat_stream。
        """
        api_client = self._get_api_client()
        if hasattr(api_client, "send_completion"):
            from liuruyan.llm import CoreRequest, RequestContext
            from .llm_stream_utils import UsageSettler, get_effective_max_output_tokens
            active_model = self._resolve_active_model()
            req = CoreRequest(
                messages=messages,
                system=None,
                tools=None,
                model=active_model,
                max_tokens=get_effective_max_output_tokens("openai"),
                extras=self._inject_reasoning_effort_extra({}),
            )
            ctx = RequestContext(
                agent_id=_current_agent_id_var.get(),
                session_id=_current_session_id_var.get(),
                cancel_event=None,
            )
            result = await api_client.send_completion(req, ctx)
            if isinstance(result, dict):
                raw_usage = result.get("usage")
                if raw_usage is not None:
                    await UsageSettler().settle(
                        lambda: self._record_openai_usage(
                            raw_usage,
                            model=active_model or result.get("model"),
                            update_context_breakdown=False,
                        )
                    )
                return (result.get("content") or "").strip()
            return ""

        # 退回 _chat_stream 路径：_chat_stream 内部已在流结束记账一次，此处不再重复入账
        parts: List[str] = []
        async for event in self._chat_stream(messages):
            if event.get("type") == "content":
                parts.append(event.get("text", ""))
        return "".join(parts)

    async def _finalize_after_tool_loop(
        self,
        messages: List[Dict[str, Any]],
        stop: ToolLoopStop,
    ) -> str:
        final_messages = list(messages)
        final_messages.append({
            "role": "user",
            "content": build_tool_loop_user_message(stop)
        })
        return await self._chat_complete(final_messages)

    def chat_completion(self, messages: List[Dict[str, str]], **kwargs) -> Dict[str, Any]:
        """同步非流式调用（供记忆提炼等后台任务使用）

        Args:
            messages: 消息列表 [{"role": "...", "content": "..."}]
            **kwargs: 可选 call_config / agent_id / session_id 等

        Returns:
            {"content": "回复文本"} 或异常时返回 {"content": ""}
        """
        import asyncio

        call_config = kwargs.get("call_config")
        if call_config is None:
            call_config = _active_call_config_var.get()
        if call_config is None:
            try:
                from .llm_call_config import resolve_call_model_config
                call_config = resolve_call_model_config()
            except Exception:
                pass
        eff_agent_id = kwargs.get("agent_id")
        if eff_agent_id is None:
            eff_agent_id = _current_agent_id_var.get()
        eff_session_id = kwargs.get("session_id")
        if eff_session_id is None:
            eff_session_id = _current_session_id_var.get()

        async def _do_call():
            result = ""
            async for event in self.chat(
                messages,
                stream=False,
                use_tools=False,
                agent_id=eff_agent_id,
                session_id=eff_session_id,
                call_config=call_config,
            ):
                if event.get("type") == "content":
                    result += event.get("text", "")
            return result

        try:
            # 在新的事件循环中执行异步调用
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            try:
                content = loop.run_until_complete(_do_call())
                return {"content": content}
            finally:
                loop.close()
        except Exception as e:
            logger.error("[LLMClient] chat_completion 异常: %s", e)
            return {"content": ""}

    async def chat_completion_async(self, messages: List[Dict[str, str]], **kwargs) -> Dict[str, Any]:
        """异步非流式调用，适合在主事件循环里做摘要/压缩。"""
        call_config = kwargs.get("call_config")
        if call_config is None:
            call_config = _active_call_config_var.get()
        if call_config is None:
            try:
                from .llm_call_config import resolve_call_model_config
                call_config = resolve_call_model_config()
            except Exception:
                pass
        eff_agent_id = kwargs.get("agent_id")
        if eff_agent_id is None:
            eff_agent_id = _current_agent_id_var.get()
        eff_session_id = kwargs.get("session_id")
        if eff_session_id is None:
            eff_session_id = _current_session_id_var.get()
        try:
            result = ""
            async for event in self.chat(
                messages,
                stream=False,
                use_tools=False,
                agent_id=eff_agent_id,
                session_id=eff_session_id,
                call_config=call_config,
            ):
                if event.get("type") == "content":
                    result += event.get("text", "")
            return {"content": result}
        except Exception as e:
            logger.error("[LLMClient] chat_completion_async 异常: %s", e)
            return {"content": ""}

    def _parse_tool_call_from_text(
        self,
        text: str,
        *,
        strict_sigil_only: bool = False,
    ) -> List[Dict[str, Any]]:
        """从文本中解析工具调用（支持文本形式的工具调用）。

        Args:
            strict_sigil_only: 仅识别显式 sigil 格式（pattern6: ``<tool_call>NAME<tool_sep>...``）。
                启用场景：本轮已经向模型暴露了 native function-calling tools 但模型走了
                正文（罕见，比如混元3 / ChatGLM3 把训练数据里的 sigil 漏出来）。这种情况下
                ```execute_command 这类 markdown 代码块应被视为人类演示而非真工具调用——
                避免模型在「总结」段落写 `\`\`\`execute_command\\ngit log\\n\`\`\`` 演示用法
                被柳如烟当真执行（事故见 2026-05-16 session edd8839a 报告）。
                根因纪律：解析器宁可不解析，不要乱解析。
        """
        tools = []

        tool_name_map = {
            'bash': 'execute_command',
            'read': 'read_file',
            'read_file': 'read_file',
            'write': 'write_file',
            'write_file': 'write_file',
            'edit': 'edit',
            # edit_file 是 2026-05-11 apply_patch→edit 改名前的老名，registry 里
            # 没有这个工具；映射到 edit 而不是它自己，否则文本形态的 edit 调用会在
            # 「未知工具」过滤那一步被静默丢掉。
            'edit_file': 'edit',
            'multi_edit': 'multi_edit',
            'todowrite': 'todo_write',
            'todo_write': 'todo_write',
            'list': 'list_directory',
            'list_directory': 'list_directory',
            'ls': 'list_directory',
            'dir': 'list_directory',
            # 2026-05-20 老名 search_files/grep_content 彻底废弃 — 不作映射，
            # 让模型什么路径下调老名都 tool_not_found，作为诊断信号。
            'search': 'grep',
            'grep': 'grep',
            'execute': 'execute_command',
            'execute_command': 'execute_command',
            'web_search': 'web_search',
            'fetch': 'fetch_url',
            'fetch_url': 'fetch_url',
            'mkdir': 'create_directory',
            'create_directory': 'create_directory',
            'delete': 'delete',
            'copy': 'copy',
            'move': 'move',
        }

        # strict_sigil_only：本轮已暴露 native FC tools，跳过宽松的 markdown 风格匹配，
        # 仅信任显式 sigil（pattern6）。避免模型在总结里写 ```execute_command 演示用法
        # 被当真执行。
        if strict_sigil_only:
            matches1 = []
            matches2 = []
            matches3 = []
            matches4 = []
            matches5 = []
        else:
            # 格式1: ```tool_name\nparams\n```
            pattern1 = r'```(\w+)\s*\n(.*?)```'
            matches1 = re.findall(pattern1, text, re.DOTALL | re.IGNORECASE)

            # 格式2: [Tool_name\nparams\n``` 或 [Tool_name\nparams\n]
            pattern2 = r'\[(\w+)\s*\n(.*?)(?:```|\[|$)'
            matches2 = re.findall(pattern2, text, re.DOTALL | re.IGNORECASE)

            # 格式3: [Tool_name\nparams (没有结束标记)
            pattern3 = r'\[(\w+)\s*\n([^\[\]]+)\$'
            matches3 = re.findall(pattern3, text, re.DOTALL | re.IGNORECASE)

            # 格式4: [Tool_name\nparams (更宽松)
            pattern4 = r'\[(\w+)\s*\n(.+)'
            matches4 = re.findall(pattern4, text, re.DOTALL | re.IGNORECASE)

            # 格式5: tool_name\n{json} （无代码块包裹，如 GLM 输出的格式）
            pattern5 = r'(?<!\w)(\w+)\s*\n(\s*\{)'
            matches5_raw = re.finditer(pattern5, text, re.DOTALL | re.IGNORECASE)
            matches5 = []
            for m in matches5_raw:
                tool_name = m.group(1)
                start = m.start(2)
                # 尝试从 { 开始找到配对的 }
                brace_count = 0
                end = start
                for i in range(start, len(text)):
                    if text[i] == '{': brace_count += 1
                    elif text[i] == '}': brace_count -= 1
                    if brace_count == 0:
                        end = i + 1
                        break
                if brace_count == 0:
                    json_text = text[start:end]
                    matches5.append((tool_name, json_text))

        # 格式6: <tool_call>NAME<tool_sep><arg_key>K</arg_key><arg_value>V</arg_value>...</tool_call>
        # 混元3 / ChatGLM3 sigil 格式：在 OpenAI 兼容接口下，模型偶尔会"漏出"训练数据
        # 自带的工具调用模板格式而不是用 native function calling 协议（线上 2026-05-06
        # 混元3 plan/explore subagent 的工具调用就漏到正文里）。
        # 模型内部用此格式 → API 把它当 content 返 → native 解析路径错过 → 这里救场。
        pattern6 = r'<tool_call>\s*(\w+)\s*<tool_sep>(.*?)</tool_call>'
        matches6_raw = re.findall(pattern6, text, re.DOTALL | re.IGNORECASE)
        matches6 = []
        arg_pair_pattern = re.compile(
            r'<arg_key>(.*?)</arg_key>\s*<arg_value>(.*?)</arg_value>',
            re.DOTALL,
        )
        for tool_name, body in matches6_raw:
            args_dict: Dict[str, Any] = {}
            for k, v in arg_pair_pattern.findall(body):
                args_dict[k.strip()] = v.strip()
            try:
                params_text = json.dumps(args_dict, ensure_ascii=False)
            except Exception:
                continue
            matches6.append((tool_name, params_text))

        all_matches = (
            list(matches1) + list(matches2) + list(matches3)
            + list(matches4) + list(matches5) + list(matches6)
        )

        # 去重（同一段文本可能被多个 pattern 匹配）
        seen = set()
        unique_matches = []
        for tool_name, params_text in all_matches:
            key = (tool_name, params_text[:50])
            if key not in seen:
                seen.add(key)
                unique_matches.append((tool_name, params_text))
        all_matches = unique_matches

        for tool_name, params_text in all_matches:
            tool_name_lower = tool_name.lower()
            actual_tool = tool_name_map.get(tool_name_lower, tool_name_lower)

            # 检查是否是已知工具
            if actual_tool not in self.tool_registry.tools:
                continue

            # 解析参数：先尝试 JSON 格式，再尝试 key: value 行格式
            args = {}
            params_stripped = params_text.strip()
            # 尝试 JSON 解析
            try:
                parsed = json.loads(params_stripped)
                if isinstance(parsed, dict):
                    args = parsed
            except (json.JSONDecodeError, ValueError):
                # JSON 解析失败 → 尝试 "key: value\nkey: value" 行格式。
                # 红线（2026-05-15）：key 必须是简单标识符（字母数字下划线），
                # 否则会把命令字符串里的 `D:\path` / `http://x` / `time: 12:30:45`
                # 当成 key:value 拦腰切掉，污染 args 让下面 1502 行的兜底失效。
                # 此处宁可全部放弃也不要乱解析——后续兜底会把整段当 command 直传。
                _ident_re = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
                lines = params_stripped.split('\n')
                kv_dict: Dict[str, Any] = {}
                kv_valid = True
                for line in lines:
                    line_s = line.strip()
                    if not line_s:
                        continue
                    if ':' not in line_s:
                        # 行内没冒号 = 不是 key:value 行 → 整体放弃当键值对解析
                        kv_valid = False
                        break
                    key, value = line_s.split(':', 1)
                    k = key.strip().strip('"').strip("'")
                    if not _ident_re.match(k):
                        # key 不像标识符 = 多半是命令里的冒号（D:\...、URL、时间）
                        kv_valid = False
                        break
                    v = value.strip().strip('"').strip("'")
                    kv_dict[k] = v
                if kv_valid and kv_dict:
                    args = kv_dict
                # else: 留 args 为空，让下面的 execute_command 兜底把整段当 command

            # 特殊处理：Bash 命令
            if actual_tool == 'execute_command' and 'command' not in args:
                args['command'] = params_text.strip()

            # 特殊处理：read_file
            # 兜底键名必须是 canonical path（不是 file_path），否则会把模型传对的
            # 参数改错、在 dispatch 的 strict 门被拒。
            if actual_tool == 'read_file' and 'path' not in args:
                args['path'] = params_text.strip()

            # 特殊处理：list_directory
            if actual_tool == 'list_directory' and 'path' not in args:
                args['path'] = params_text.strip() or '.'

            tools.append({
                'name': actual_tool,
                'arguments': args
            })

        return tools

    async def _chat_one_round(
        self,
        messages: List[Dict[str, Any]],
        *,
        tools: Optional[List[Dict[str, Any]]],
        stream: bool,
        round_num: int = 0,
        api_client: Optional[Any] = None,
    ) -> AsyncIterator[Dict[str, Any]]:
        """v2 C2-d：OpenAI 兼容路径单轮 stream + valid 工具 dispatch（async generator）。

        v2 P1-E-1：内部从直调 SDK + 手装 parser 切到 ApiClient.send_stream；
        ApiClient 实例由 ProviderRegistry 按 (provider, model, key, base_url)
        LRU 缓存。可选 ``api_client`` 注入参数用于测试 / future LeadAgent 接管循环。

        从 _chat_with_tools 主流式分支抽出来作为公开 API，让 v2 chain
        （LeadAgent）将来能按 round 调本方法做"一轮"——chain 接管循环外的
        budget/guard/spawn/convergence/text-fallback/empty-fallback/异常 fallback
        决策；本方法只管"跑一轮 native stream + 工具 dispatch"。

        本方法**不**修改 messages（纯函数语义）；通过末尾 ``_round_done`` 事件
        返出 assistant_msg / tool_result_msgs / invalid_tool_calls / executed_*
        让调用方决定何时 append。

        invalid_tool_calls 路径**不进 dispatch_batch**，直接返出
        invalid_tool_calls + assistant_msg + all_tool_call_ids 让外层调
        ``_pad_tool_messages_for_invalid_batch`` + 决定 retry/失败终止。这跟
        anthropic _chat_one_round 的"valid 工具才进 dispatch"语义一致。

        异常**不**捕获——让外层 _chat_with_tools 接管（text-fallback / 空响应
        非流式 fallback / 异常 fallback / classify error）。例外：registry
        provider lookup 失败时直接抛 LLMError（fail-fast，不让 fallback 接住
        伪装成 SDK 错误）。

        yield 事件：
        - content / thinking / tool_call / tool_result（透传给调用方）
        - 末尾恰好一次 ``type='_round_done'`` 内部事件（前缀下划线表示内部约定）

        ``_round_done`` payload：
        - finish_reason: str | None
        - has_tool_calls: bool（valid native tool_calls 检测且 dispatch 完成）
        - has_invalid_tool_calls: bool（finish_reason=tool_calls 但 args 解析全失败）
        - empty_response: bool（既没 tool_calls 也没 content；外层走非流式 fallback）
        - text_only: bool（仅文本无工具；外层可走 text-fallback 解析）
        - current_content: str（外层 text-fallback 解析用）
        - assistant_msg: dict | None（外层 append；valid + invalid 路径都返出）
        - all_tool_call_ids: list[str]（invalid 时外层调 _pad_tool_messages_for_invalid_batch 用）
        - tool_result_msgs: list[dict]（valid 路径 dispatch 后；外层 extend 到 messages）
        - executed_tool_calls / executed_tool_results
        - spawn_dispatched: bool
        - invalid_tool_calls: list[dict]（结构化错误项；外层 retry 计数 + notice）

        参数：
        - messages: 当前对话上下文（不含 system；in-place 不修改）
        - tools: get_tool_definitions(format='openai', allowed_tools=...) 输出
        - stream: 是否 yield 流事件给调用方
        - round_num: 仅日志用
        - api_client: 可注入的 ApiClient 实例（测试 / 自定义路由用）；None 时
          走 ProviderRegistry 默认单例。
        """
        # v2 P1-E-1 / A 迁移：用 _get_api_client() helper 共用三个调用点
        # （_chat_one_round / _chat_stream / _chat_complete）；fail-fast on
        # ProviderNotFoundError，包成 LLMError 让外层 _chat_with_tools 异常
        # fallback 路径不会误认为 SDK 错误。
        if api_client is None:
            api_client = self._get_api_client()

        from liuruyan.llm import CoreRequest, RequestContext, use_stream_usage_slot
        from .llm_stream_utils import (
            UsageSettler,
            get_effective_max_output_tokens,
            get_effective_stream_idle_timeout,
            iter_stream_with_idle_timeout,
        )

        # CoreRequest 等价性映射（vs 原 SDK 入参）：
        # - messages: 直传（OpenAI 路径 system 已嵌在 messages 内）
        # - tools: 直传（OpenAI std 格式，ApiClient 内部 to_openai_messages 净化）
        # - max_tokens: 从 runtime_budget.json 读（P3-max-tokens-cfg），默认 32768
        # - extras["stream_options"]: 让末 chunk 带 usage（include_usage=True，
        #   OpenAI 兼容协议要求显式开启）—— ApiClient 已落代码不会自动加这个
        # - extras["tool_choice"]="auto": 跟原 SDK 入参对齐，避免 GLM/Astron 等
        #   vendor 默认行为差异
        core_req = CoreRequest(
            messages=messages,
            system=None,
            tools=tools,
            model=self._resolve_active_model(),
            max_tokens=get_effective_max_output_tokens("openai"),
            extras=self._inject_reasoning_effort_extra({
                "stream_options": {"include_usage": True},
                "tool_choice": "auto",
            }),
        )
        core_ctx = RequestContext(
            agent_id=_current_agent_id_var.get(),
            session_id=_current_session_id_var.get(),
            cancel_event=None,
        )

        current_content = ""
        current_reasoning = ""
        current_tool_calls: Dict[int, Dict] = {}  # index -> {id, name, arguments}

        finish_reason = None
        final_token_usage = None  # 最后一份有效 Token 用量（不被仅积分/空帧覆盖）
        final_credits: Optional[float] = None
        usage_settler = UsageSettler()

        # chunk-level idle timeout helper：详见 backend/llm_stream_utils.py
        # 必须用 wait_for 包 __anext__，不能在 async for 循环体内打时间差判断
        # —— 后者在上游静默挂死时无法触发，是 2026-05-13 聊天框光标卡死事故根因。
        idle_timeout = get_effective_stream_idle_timeout("openai")
        with use_stream_usage_slot() as usage_slot:
            try:
                async for ev in iter_stream_with_idle_timeout(
                    api_client.send_stream(core_req, core_ctx),
                    idle_timeout,
                    label="openai_tools",
                ):
                    ev_type = ev.type
                    if ev_type == "content_delta":
                        current_content += ev.text
                        if stream:
                            yield {"type": "content", "text": ev.text}
                    elif ev_type == "reasoning_delta":
                        current_reasoning += ev.text
                        if stream:
                            th_ev: Dict[str, Any] = {"type": "thinking", "text": ev.text}
                            if isinstance(getattr(ev, "duration_ms", None), int) and ev.duration_ms >= 0:
                                th_ev["duration_ms"] = ev.duration_ms
                            yield th_ev
                    elif ev_type == "tool_call_delta":
                        # 兜底路径：plugin 没装时（理论上不应该走这里，registry 默认装
                        # tool_call_accumulator）。按 vendor index 累积 —— 跟 Slice 1
                        # 行为完全等价，保留兼容性
                        idx = ev.index
                        if idx not in current_tool_calls:
                            current_tool_calls[idx] = {
                                "id": ev.id or "",
                                "name": "",
                                "arguments": ""
                            }
                        if ev.id:
                            current_tool_calls[idx]["id"] = ev.id
                        if ev.name:
                            current_tool_calls[idx]["name"] += ev.name
                        if ev.arguments:
                            current_tool_calls[idx]["arguments"] += ev.arguments
                    elif ev_type == "tool_call_started":
                        # P1 体感优化（2026-05-16）：accumulator plugin 在 name 一就位
                        # 时透传本事件；立即 yield 给前端，让 UI 在 args 还在累积的
                        # 1-3 秒里就渲染 calling 卡——而不是等 tool_call_complete 流末
                        # 才一次性 flash 出 N 张卡。前端按 tool_use_id 配对、收到完整
                        # tool_call 时覆盖更新即可（chatStreamMessage.ts）。
                        if stream:
                            started_ev: Dict[str, Any] = {
                                "type": "tool_call_started",
                                "name": ev.name,
                                "tool_use_id": ev.id,
                                "id": ev.id,
                            }
                            cls_val = _safe_registry_concurrency_class(self.tool_registry, ev.name)
                            if cls_val:
                                started_ev["concurrency_class"] = cls_val
                            yield started_ev
                    elif ev_type == "tool_call_complete":
                        # Slice 3+ 主路径：plugin 累积完成，按 toolCallId 索引（修按
                        # array index 累积可能在同名 tool_call 跨 chunk 时不稳定的 bug）
                        current_tool_calls[ev.id] = {
                            "id": ev.id,
                            "name": ev.name,
                            "arguments": ev.arguments_raw,
                            "thought_signature": getattr(ev, "thought_signature", None),
                        }
                    elif ev_type == "usage":
                        if self._normalize_openai_usage(ev.payload) is not None:
                            final_token_usage = ev.payload
                        cred = self._extract_credit_usage(ev.payload)
                        if cred is not None:
                            final_credits = cred
                    elif ev_type == "round_end":
                        finish_reason = ev.finish_reason
                    elif ev_type == "error":
                        # 单 chunk 解析失败：parser 转 ParseError 事件继续；这里仅日志
                        logger.warning(f"[stream_parser] {ev.message}")

                if final_token_usage is None:
                    raw_snap = usage_slot.get("usage")
                    if raw_snap is not None and self._normalize_openai_usage(raw_snap) is not None:
                        final_token_usage = raw_snap

                # 流结束 → token usage 算账（单次受 shield 保护结算任务，防取消漏记与双算）
                if final_token_usage is not None:
                    await usage_settler.settle(lambda: self._record_openai_usage(final_token_usage))
            except GeneratorExit:
                raise
            except BaseException:
                fallback_usage = final_token_usage
                if fallback_usage is None:
                    raw_snap = usage_slot.get("usage")
                    if raw_snap is not None and self._normalize_openai_usage(raw_snap) is not None:
                        fallback_usage = raw_snap
                await usage_settler.settle_on_abort(
                    (lambda: self._record_openai_usage(fallback_usage, interrupted=True))
                    if fallback_usage is not None
                    else None
                )
                raise

        # mw 10 TokenUsage chain 镜像：本轮 usage 增量挂 _round_done payload，
        # LeadAgent chain_hook 写 state["last_round_token_usage"] 让 mw 10 emit
        # token_usage_recorded 事件做 trace journal 标记（v1 仍真算账）
        round_token_usage = self._extract_openai_round_token_usage(final_token_usage)
        if final_credits is not None:
            yield {"type": "turn_usage", "credits_used": final_credits}

        # ── 分类决策 ──────────────────────────────────────────────────
        if (finish_reason in ("tool_calls", "function_call") or current_tool_calls) and current_tool_calls:
            # native 工具调用：组装 assistant_msg + 校验 args
            assistant_msg = {
                "role": "assistant",
                "tool_calls": [
                    {
                        "id": tc["id"],
                        "type": "function",
                        "function": {
                            "name": tc["name"],
                            "arguments": tc["arguments"]
                        },
                        **({"thought_signature": tc["thought_signature"]} if tc.get("thought_signature") else {})
                    }
                    for tc in current_tool_calls.values()
                ]
            }
            if current_content:
                assistant_msg["content"] = current_content
            # DeepSeek thinking 模式协议要求：上轮 assistant 必须带 reasoning_content
            # 回传，否则 400 "The reasoning_content in the thinking mode must be
            # passed back to the API"。current_reasoning 由上面 reasoning_delta
            # 事件累积；工具循环 append 这条 assistant_msg 进 messages，下一轮发出
            # 去时 to_openai_messages 会透传该字段（参 openai_message_converter
            # TestReasoningContentPassthrough 契约）。
            if current_reasoning:
                assistant_msg["reasoning_content"] = current_reasoning

            parsed_tool_calls = []
            invalid_tool_calls = []
            for tc in current_tool_calls.values():
                function_name = tc["name"]
                raw_args = tc["arguments"]
                try:
                    function_args, repair_layers = self._normalize_tool_arguments(raw_args, function_name)
                    if repair_layers:
                        tc["_json_repair_layers"] = repair_layers
                except LLMError as exc:
                    invalid_tool_calls.append({
                        "id": tc["id"],
                        "name": function_name,
                        "error": str(exc),
                        "raw_arguments": (raw_args or "")[:200].replace("\n", "\\n"),
                    })
                    continue
                tc_item = {
                    "id": tc["id"],
                    "name": function_name,
                    "arguments": function_args,
                    "_json_repair_layers": repair_layers,
                }
                if tc.get("thought_signature"):
                    tc_item["thought_signature"] = tc["thought_signature"]
                parsed_tool_calls.append(tc_item)

            all_tool_call_ids = [
                tc["id"]
                for tc in current_tool_calls.values()
                if tc.get("id")
            ]

            if invalid_tool_calls:
                # invalid 路径不进 dispatch；让外层调 _pad_tool_messages_for_invalid_batch
                # + 决定 retry / 失败终止
                yield {
                    "type": "_round_done",
                    "finish_reason": finish_reason,
                    "has_tool_calls": False,
                    "has_invalid_tool_calls": True,
                    "empty_response": False,
                    "text_only": False,
                    "current_content": current_content,
                    "assistant_msg": assistant_msg,
                    "all_tool_call_ids": all_tool_call_ids,
                    "tool_result_msgs": [],
                    "executed_tool_calls": [],
                    "executed_tool_results": [],
                    "spawn_dispatched": False,
                    "invalid_tool_calls": invalid_tool_calls,
                    "token_usage": round_token_usage,
                }
                return

            from backend.tool_loop_runner import (
                _BATCH_EXECUTED_EVENT,
                execute_tool_batch_streaming,
            )

            batch_summary: Optional[Dict[str, Any]] = None
            async for batch_ev in execute_tool_batch_streaming(
                tool_registry=self.tool_registry,
                tool_calls=parsed_tool_calls,
                stream=stream,
                agent_id=_current_agent_id_var.get() or "default",
                session_id=_current_session_id_var.get(),
                llm_client=self,
                include_id_and_trace=False,
                error_prefix="Tool execution failed",
                downgrade_images=_maybe_downgrade_images_for_non_vision_model,
            ):
                if batch_ev.get("type") == _BATCH_EXECUTED_EVENT:
                    batch_summary = batch_ev
                    continue
                yield batch_ev

            batch_summary = batch_summary or {}
            tool_result_msgs: List[Dict[str, Any]] = [
                {
                    "role": "tool",
                    "tool_call_id": item["id"],
                    "content": item["content"],
                }
                for item in batch_summary.get("item_results", ())
            ]
            # 多模态延迟图像分块投递机制
            if batch_summary.get("tool_image_user_msg") is not None:
                tool_result_msgs.append(batch_summary["tool_image_user_msg"])
            executed_tool_calls = batch_summary.get("executed_tool_calls", [])
            executed_tool_results = batch_summary.get("executed_tool_results", [])

            yield {
                "type": "_round_done",
                "finish_reason": finish_reason,
                "has_tool_calls": True,
                "has_invalid_tool_calls": False,
                "empty_response": False,
                "text_only": False,
                "current_content": current_content,
                "assistant_msg": assistant_msg,
                "all_tool_call_ids": [],
                "tool_result_msgs": tool_result_msgs,
                "executed_tool_calls": executed_tool_calls,
                "executed_tool_results": executed_tool_results,
                "spawn_dispatched": False,
                "invalid_tool_calls": [],
                "token_usage": round_token_usage,
            }
            return

        # 没 native 工具调用 → 让外层决定 text-fallback / 空响应 fallback
        is_empty = not current_content.strip()
        yield {
            "type": "_round_done",
            "finish_reason": finish_reason,
            "has_tool_calls": False,
            "has_invalid_tool_calls": False,
            "empty_response": is_empty,
            "text_only": not is_empty,
            "current_content": current_content,
            "assistant_msg": None,
            "all_tool_call_ids": [],
            "tool_result_msgs": [],
            "executed_tool_calls": [],
            "executed_tool_results": [],
            "spawn_dispatched": False,
            "invalid_tool_calls": [],
            "token_usage": round_token_usage,
        }

    async def _dispatch_completion_fallback(self, messages, message, *, guard, chain_hook, stream, ctl):
        """send_completion 兜底分支的共享 dispatch/retry/stop 逻辑（空响应 & 异常两条兜底共用）。

        message: send_completion 返回的 {content, tool_calls, finish_reason, usage}。
        ctl: 可变控制字典 {"action": None, "retry_count": int, "retry_limit": int}；
        本方法据情设 ctl["action"]="return"（终止整个工具循环）或 "continue"（续轮），并原地更新 retry_count。
        """
        content = message["content"] or ""
        reasoning_content = message.get("reasoning_content") or ""
        if message.get("tool_calls"):
            assistant_msg: Dict[str, Any] = {
                "role": "assistant",
                "content": content,
                "tool_calls": message["tool_calls"],
            }
            if reasoning_content:
                assistant_msg["reasoning_content"] = reasoning_content
            messages.append(assistant_msg)
            parsed_tool_calls = []
            invalid_tool_calls = []
            for tc in message["tool_calls"]:
                fn_name = tc["function"]["name"]
                raw_args = tc["function"]["arguments"]
                try:
                    fn_args, repair_layers = self._normalize_tool_arguments(raw_args, fn_name)
                except LLMError as exc:
                    invalid_tool_calls.append({
                        "id": tc["id"],
                        "name": fn_name,
                        "error": str(exc),
                        "raw_arguments": (raw_args or "")[:200].replace("\n", "\\n"),
                    })
                    continue
                tc_item: Dict[str, Any] = {
                    "id": tc["id"],
                    "name": fn_name,
                    "arguments": fn_args,
                    "_json_repair_layers": repair_layers,
                }
                tsig = tc.get("thought_signature") or tc.get("thoughtSignature")
                if tsig:
                    tc_item["thought_signature"] = tsig
                parsed_tool_calls.append(tc_item)
            if invalid_tool_calls:
                self._pad_tool_messages_for_invalid_batch(
                    messages,
                    all_tool_call_ids=[tc["id"] for tc in message["tool_calls"] if tc.get("id")],
                    invalid_id_to_error={ic["id"]: ic["error"] for ic in invalid_tool_calls if ic.get("id")},
                )
                notice = self._build_invalid_tool_call_notice(invalid_tool_calls)
                if stream:
                    yield {"type": "system_notice", "kind": "invalid_tool_arguments", "content": notice}
                ctl["retry_count"] += 1
                if ctl["retry_count"] > ctl["retry_limit"]:
                    stop = self._build_invalid_tool_arguments_stop(
                        invalid_tool_calls,
                        retry_count=ctl["retry_count"],
                        retry_limit=ctl["retry_limit"],
                    )
                    final_response = await self._finalize_after_tool_loop(messages, stop)
                    yield build_tool_loop_notice_event(stop)
                    yield {"type": "content", "text": final_response}
                    ctl["action"] = "return"
                    return
                messages.append({"role": "user", "content": self._build_tool_retry_message(invalid_tool_calls)})
                ctl["action"] = "continue"
                return
            if stream:
                if reasoning_content:
                    yield {"type": "thinking", "text": reasoning_content}
                if content:
                    yield {"type": "content", "text": content}
            from backend.tool_loop_runner import (
                _BATCH_EXECUTED_EVENT,
                execute_tool_batch_streaming,
            )

            batch_summary: Optional[Dict[str, Any]] = None
            async for batch_ev in execute_tool_batch_streaming(
                tool_registry=self.tool_registry,
                tool_calls=parsed_tool_calls,
                stream=stream,
                agent_id=_current_agent_id_var.get() or "default",
                session_id=_current_session_id_var.get(),
                llm_client=self,
                include_id_and_trace=False,
                error_prefix="Tool execution failed",
                downgrade_images=_maybe_downgrade_images_for_non_vision_model,
            ):
                if batch_ev.get("type") == _BATCH_EXECUTED_EVENT:
                    batch_summary = batch_ev
                    continue
                yield batch_ev

            batch_summary = batch_summary or {}
            for item in batch_summary.get("item_results", ()):
                raw_content = item["content"]
                messages.append({
                    "role": "tool",
                    "tool_call_id": item["id"],
                    "content": raw_content if isinstance(raw_content, str) else str(raw_content),
                })
            if batch_summary.get("tool_image_user_msg") is not None:
                messages.append(batch_summary["tool_image_user_msg"])
            executed_tool_calls = batch_summary.get("executed_tool_calls", [])
            executed_tool_results = batch_summary.get("executed_tool_results", [])
            ctl["retry_count"] = 0
            if chain_hook is not None:
                should_stop_by_hook = False
                try:
                    should_stop_by_hook = await chain_hook({
                        "type": "_round_done",
                        "finish_reason": "tool_calls",
                        "has_tool_calls": True,
                        "has_invalid_tool_calls": False,
                        "executed_tool_calls": executed_tool_calls,
                        "executed_tool_results": executed_tool_results,
                        "token_usage": self._extract_openai_round_token_usage(message.get("usage")),
                    })
                except Exception:
                    import traceback
                    logger.error("[llm_client] chain_hook failed: %s", traceback.format_exc())
                if should_stop_by_hook:
                    stop = guard.max_rounds_stop()
                    final_response = await self._finalize_after_tool_loop(messages, stop)
                    yield build_tool_loop_notice_event(stop)
                    yield {"type": "content", "text": final_response}
                    ctl["action"] = "return"
                    return
            stop = guard.observe_round(executed_tool_calls, executed_tool_results)
            if stop:
                final_response = await self._finalize_after_tool_loop(messages, stop)
                yield build_tool_loop_notice_event(stop)
                yield {"type": "content", "text": final_response}
                ctl["action"] = "return"
                return
            ctl["action"] = "continue"
            return
        else:
            if not content.strip():
                finish_reason = message.get("finish_reason") or "unknown"
                logger.warning(
                    "[LLMClient] send_completion fallback 仍返回空响应 (finish_reason=%s)",
                    finish_reason,
                )
                notice_text = (
                    f"上游模型未返回有效回复内容（finish_reason={finish_reason}），"
                    "可能因上下文过长或上游节点瞬时截断，请重试或新建精简会话。"
                )
                yield {
                    "type": "system_notice",
                    "kind": "empty_response",
                    "content": notice_text,
                    "payload": {"finish_reason": finish_reason},
                }
                yield {
                    "type": "content",
                    "text": f"⚠️ {notice_text}",
                }
            elif stream:
                if reasoning_content:
                    yield {"type": "thinking", "text": reasoning_content}
                for i in range(0, len(content), 10):
                    yield {"type": "content", "text": content[i:i+10]}
            else:
                yield {"type": "content", "text": content}
            ctl["action"] = "return"
            return

    async def _chat_with_tools(
        self,
        messages: List[Dict[str, Any]],
        stream: bool = True,
        *,
        chain_hook=None,
        allowed_tools_override: Optional[List[str]] = None,
    ) -> AsyncIterator[Dict]:
        """带工具调用的聊天（流式），复用 `run_tool_loop` 共享编排。"""
        from backend.tool_loop_runner import loop_control, run_tool_loop

        recovered = self._sanitize_tool_call_pairing(messages)
        if recovered:
            logger.warning("[llm_client] sanitized %s unpaired tool_call(s) from history", recovered)

        guard = ToolLoopGuard.from_env("openai")
        invalid_retry_limit = max(
            0,
            int(os.getenv("OPENAI_MAX_INVALID_TOOL_ARGUMENT_RETRIES") or os.getenv("LLM_MAX_INVALID_TOOL_ARGUMENT_RETRIES") or "3"),
        )
        invalid_retry = [0]

        async def _run_one_round(round_num: int, tools: List[Dict[str, Any]]):
            async for ev in self._chat_one_round(messages, tools=tools, stream=stream, round_num=round_num):
                yield ev

        def _append_msgs(rd: Dict[str, Any]) -> None:
            if rd.get("assistant_msg") is not None:
                messages.append(rd["assistant_msg"])
            messages.extend(rd.get("tool_result_msgs") or ())

        async def _send_completion_raw(tools_arg: Any, *, extras: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
            from liuruyan.llm import CoreRequest, RequestContext

            api_client = self._get_api_client()
            req = CoreRequest(
                messages=messages, system=None, tools=tools_arg,
                model=self._resolve_active_model(),
                extras=self._inject_reasoning_effort_extra(dict(extras) if extras else {}),
            )
            ctx = RequestContext(agent_id=_current_agent_id_var.get(), session_id=_current_session_id_var.get())
            msg = await api_client.send_completion(req, ctx)
            if not isinstance(msg, dict):
                raise LLMError(f"send_completion returned invalid result: {type(msg).__name__}", LLMErrorCode.RESPONSE_FORMAT, retryable=False)
            raw_usage = msg.get("usage")
            if raw_usage is not None:
                from .llm_stream_utils import UsageSettler
                await UsageSettler().settle(lambda: self._record_openai_usage(raw_usage))
            return msg

        async def _handle_invalid(rd: Dict[str, Any]):
            messages.append(rd["assistant_msg"])
            invalid_tool_calls = rd["invalid_tool_calls"]
            if invalid_tool_calls:
                self._pad_tool_messages_for_invalid_batch(
                    messages,
                    all_tool_call_ids=rd["all_tool_call_ids"],
                    invalid_id_to_error={ic["id"]: ic["error"] for ic in invalid_tool_calls if ic.get("id")},
                )
                notice = self._build_invalid_tool_call_notice(invalid_tool_calls)
                if stream:
                    yield {"type": "system_notice", "kind": "invalid_tool_arguments", "content": notice}
                invalid_retry[0] += 1
                if invalid_retry[0] > invalid_retry_limit:
                    stop = self._build_invalid_tool_arguments_stop(
                        invalid_tool_calls, retry_count=invalid_retry[0], retry_limit=invalid_retry_limit
                    )
                    yield build_tool_loop_notice_event(stop)
                    yield {"type": "content", "text": await self._finalize_after_tool_loop(messages, stop)}
                    yield loop_control("return")
                    return
                messages.append({"role": "user", "content": self._build_tool_retry_message(invalid_tool_calls)})
                yield loop_control("continue")
                return
            yield loop_control("return")

        async def _handle_no_tools(rd: Dict[str, Any], tools: List[Dict[str, Any]]):
            current_content = rd["current_content"]
            if current_content and current_content.strip():
                _force_loose = os.getenv("LIURUYAN_TEXT_FALLBACK_LOOSE", "").strip() in ("1", "true", "True")
                try:
                    parsed_tools = self._parse_tool_call_from_text(current_content, strict_sigil_only=bool(tools) and not _force_loose)
                except TypeError:
                    parsed_tools = self._parse_tool_call_from_text(current_content)
                if parsed_tools:
                    for idx, tc in enumerate(parsed_tools):
                        if not tc.get("id"):
                            tc["id"] = f"text-fallback-{idx}"
                    fb_meta_list = build_tool_call_meta_list(self.tool_registry, parsed_tools)
                    fb_meta_by_id = {
                        tc.get("id"): fb_meta_list[idx]
                        for idx, tc in enumerate(parsed_tools)
                        if tc.get("id")
                    }
                    if stream:
                        for idx, tc in enumerate(parsed_tools):
                            yield {
                                "type": "tool_call",
                                "name": tc["name"],
                                "input": tc["arguments"],
                                "tool_use_id": tc.get("id"),
                                **fb_meta_list[idx],
                            }
                    results_by_id = {}
                    streamed_fb_ids = set()
                    async for batch_ev in stream_dispatch_batch(
                        self.tool_registry,
                        parsed_tools,
                        stream=stream,
                        agent_id=_current_agent_id_var.get() or "default",
                        session_id=_current_session_id_var.get(),
                        llm_client=self,
                    ):
                        btype = batch_ev.get("type")
                        if btype == "_batch_results":
                            results_by_id = batch_ev.get("results_by_id") or {}
                        elif btype == "tool_exec_started" and stream:
                            yield batch_ev
                        elif btype == "tool_exec_finished" and stream:
                            tid = batch_ev.get("tool_use_id")
                            entry = batch_ev.get("entry") or {}
                            yield _build_tool_result_stream_event(
                                batch_ev.get("name") or "",
                                tid,
                                entry,
                                fallback_meta=fb_meta_by_id.get(tid),
                            )
                            if tid:
                                streamed_fb_ids.add(tid)
                    raw_results, structured_results = [], []
                    for idx, tc in enumerate(parsed_tools):
                        fn_name = tc["name"]
                        tc_id = tc.get("id")
                        entry = results_by_id.get(tc_id) or {}
                        result = f"Error: {type(entry['exception']).__name__}: {entry['exception']}" if "exception" in entry else entry.get("result", "")
                        blocks = _extract_content_blocks_from_tool_result(result)
                        if blocks is not None:
                            disp = _display_text_for_blocks(blocks, result)
                            eff: Any = disp + " [note: image not visible in text-fallback mode]"
                        else:
                            eff = result
                        if stream and (not tc_id or tc_id not in streamed_fb_ids):
                            yield _build_tool_result_stream_event(
                                fn_name,
                                tc_id,
                                entry,
                                fallback_meta=fb_meta_list[idx],
                            )
                        structured_results.append({"name": fn_name, "arguments": tc["arguments"], "result": eff})
                        raw_results.append(str(eff))
                    stop = guard.observe_round(parsed_tools, raw_results)
                    if stop:
                        yield build_tool_loop_notice_event(stop)
                        yield {"type": "content", "text": await self._finalize_after_tool_loop(messages, stop)}
                        yield loop_control("return")
                        return
                    messages.append({"role": "assistant", "content": current_content})
                    messages.append({
                        "role": "user",
                        "content": (
                            "[系统] 已执行上述工具调用，结果如下。结果已用 JSON 序列化，避免因为换行或引号导致后续解析异常。\n\n"
                            "```json\n" + json.dumps(structured_results, ensure_ascii=False)
                            + "\n```\n\n请根据工具结果继续回复，不要再重复工具调用。"
                        ),
                    })
                    if chain_hook is not None:
                        try:
                            if await chain_hook({
                                "type": "_round_done", "finish_reason": "text_tool_call",
                                "has_tool_calls": True, "has_invalid_tool_calls": False,
                                "executed_tool_calls": parsed_tools, "executed_tool_results": raw_results,
                            }):
                                stop = guard.max_rounds_stop()
                                yield build_tool_loop_notice_event(stop)
                                yield {"type": "content", "text": await self._finalize_after_tool_loop(messages, stop)}
                                yield loop_control("return")
                                return
                        except Exception:
                            import traceback
                            logger.error("[llm_client] chain_hook failed: %s", traceback.format_exc())
                    yield loop_control("continue")
                    return
                if not stream:
                    yield {"type": "content", "text": current_content}
                yield loop_control("return")
                return

            # 空响应非流式回退
            fb_msg = await _send_completion_raw(tools, extras={"tool_choice": "auto"})
            fb_credits = self._extract_credit_usage(fb_msg.get("usage"))
            if fb_credits is not None:
                yield {"type": "turn_usage", "credits_used": fb_credits}
            ctl = {"action": None, "retry_count": invalid_retry[0], "retry_limit": invalid_retry_limit}
            async for ev in self._dispatch_completion_fallback(messages, fb_msg, guard=guard, chain_hook=chain_hook, stream=stream, ctl=ctl):
                yield ev
            invalid_retry[0] = ctl["retry_count"]
            yield loop_control("return" if ctl["action"] == "return" else "continue")

        async def _handle_exc(exc: Exception, tools: List[Dict[str, Any]]):
            import traceback
            traceback.print_exc()
            err_low, err_cls, status = str(exc).lower(), type(exc).__name__, getattr(exc, "status_code", None)
            llm_code = getattr(exc, "code", None)
            if (
                status in (400, 401, 403, 404, 413, 422, 429)
                or llm_code in (
                    LLMErrorCode.RATE_LIMIT,
                    LLMErrorCode.AUTHENTICATION,
                    LLMErrorCode.CONTEXT_TOO_LONG,
                    LLMErrorCode.OVERLOADED,
                    LLMErrorCode.NETWORK_ERROR,
                )
                or isinstance(exc, (asyncio.TimeoutError, TimeoutError))
                or any(k in err_cls.lower() for k in ("ratelimit", "timeout", "authentication", "permission"))
                or any(k in err_low for k in ("429", "rate limit", "freeusagelimit", "quota", "insufficient_quota", "context_length_exceeded", "maximum context length", "prompt is too long", "invalid_api_key"))
            ):
                logger.warning("[LLMClient] 不可回退异常跳过 send_completion fallback (类型=%s, status=%s, code=%s)", err_cls, status, llm_code)
                raise exc
            has_tool_msgs = any(m.get("role") == "tool" for m in messages)
            has_native_tcs = any(m.get("role") == "assistant" and m.get("tool_calls") for m in messages)
            try:
                strip_tools = has_tool_msgs and getattr(self._get_api_client(), "name", "") != "google_antigravity" and not has_native_tcs
                fb_msg = await _send_completion_raw(None if strip_tools else (tools or None))
                fb_credits = self._extract_credit_usage(fb_msg.get("usage"))
                if fb_credits is not None:
                    yield {"type": "turn_usage", "credits_used": fb_credits}
                ctl = {"action": None, "retry_count": invalid_retry[0], "retry_limit": invalid_retry_limit}
                async for ev in self._dispatch_completion_fallback(messages, fb_msg, guard=guard, chain_hook=chain_hook, stream=stream, ctl=ctl):
                    yield ev
                invalid_retry[0] = ctl["retry_count"]
                yield loop_control("return" if ctl["action"] == "return" else "continue")
            except Exception as fb_exc:
                logger.error(
                    "[LLMClient] 工具循环异常 (首错=%s: %s; fallback=%s: %s)\n%s",
                    err_cls,
                    exc,
                    type(fb_exc).__name__,
                    fb_exc,
                    traceback.format_exc(),
                )
                err_type = type(fb_exc).__name__
                err_str = str(fb_exc).strip() or f"{err_type} (原异常: {err_cls}: {exc})"
                kind, friendly = _classify_llm_exception(err_type, err_str)
                yield {"type": "system_notice", "kind": kind, "content": friendly, "payload": {"error_type": err_type, "error_message": err_str}}
                yield {"type": "content", "text": f"⚠️ {friendly}\n\n**原始错误**：`{err_type}`\n\n```\n{err_str}\n```"}
                if chain_hook is not None:
                    try:
                        await chain_hook({
                            "type": "_round_done", "finish_reason": None,
                            "has_tool_calls": False, "has_invalid_tool_calls": False,
                            "empty_response": False, "text_only": False, "current_content": "",
                            "assistant_msg": None, "all_tool_call_ids": [], "tool_result_msgs": [],
                            "executed_tool_calls": [], "executed_tool_results": [],
                            "spawn_dispatched": False, "invalid_tool_calls": [],
                            "llm_error": {"kind": kind, "friendly": friendly, "err_type": err_type, "err_str": err_str},
                        })
                    except Exception:
                        logger.error("[llm_client] chain_hook (error path) failed: %s", traceback.format_exc())
                yield loop_control("return")

        turn_credits: Optional[float] = None
        async for event in run_tool_loop(
            log_tag="llm_client",
            tool_format="openai",
            model_name=self.model,
            messages=messages,
            tool_registry=self.tool_registry,
            guard=guard,
            build_notice_event=build_tool_loop_notice_event,
            agent_id=_current_agent_id_var.get() or "default",
            session_id=_current_session_id_var.get(),
            stream=stream,
            run_one_round=_run_one_round,
            append_round_messages=_append_msgs,
            finalize=lambda stop: self._finalize_after_tool_loop(messages, stop),
            chain_hook=chain_hook,
            allowed_tools_override=allowed_tools_override,
            on_valid_tool_round=lambda: invalid_retry.__setitem__(0, 0),
            handle_invalid_tool_calls=_handle_invalid,
            handle_no_tool_calls=_handle_no_tools,
            handle_exception=_handle_exc,
        ):
            if event.get("type") == "turn_usage" and event.get("credits_used") is not None:
                turn_credits = round((turn_credits or 0.0) + float(event["credits_used"]), 4)
                yield {"type": "turn_usage", "credits_used": turn_credits}
                continue
            yield event


# 全局客户端实例
_llm_client: Optional[LLMClient] = None


def _sync_llm_client_to_global_default(client: "LLMClient") -> None:
    """单例首次创建后同步 self.* 字段到 providers config 的 current_model/provider。

    为什么必须做：
    - LLMClient.__init__ 默认 model='astron-code-latest'（line 286 历史遗留 default）
    - 启动后**没人调** set_model 的话，self.model 就一直是这个 stale 值
    - 老路径 _configure_runtime_model 改 self.* 字段，每次 chat 都同步一次——所以
      之前没暴露这个问题
    - 阶段 3 把业务调用点切到 ContextVar 后，ContextVar 缺失时 fallback 到 self.*
      就回退到 stale default → user 2026-05-09 23:18 报的 401 ModelError 事故
    - 修补：单例首次创建立刻按全局 current_* 同步一次，作为正确的 fallback baseline。

    本函数 fail-safe：providers config 读不到 / 损坏时静默忽略，让 self.* 保留
    __init__ 的 default（不会比 stale default 更糟）。
    """
    try:
        from .providers.store import find_model, load_providers_config_cached
        config = load_providers_config_cached()
        current_model = config.get("current_model")
        current_provider = config.get("current_provider")
        if not current_model:
            return

        try:
            from backend.compute_accounts.models_provider import is_pro_provider
            if is_pro_provider(current_provider):
                client.set_model(
                    current_model,
                    base_url="https://generativelanguage.googleapis.com",
                    api_key="PRO_ACCOUNT_MANAGED",
                    provider="openai",
                )
                logger.info(
                    "[LLMClient] synced to global compute account: model=%r provider=%r",
                    current_model, current_provider,
                )
                return
        except Exception:
            pass

        pc = find_model(config, current_model, current_provider)
        if pc is None:
            return
        provider_key = pc.transport.replace("_chat", "").replace("_messages", "")
        client.set_model(
            current_model,
            base_url=pc.base_url,
            api_key=pc.api_key,
            provider=provider_key,
            default_headers=pc.extra_headers,
        )
        logger.info(
            "[LLMClient] synced to global default: model=%r provider=%r kind=%r",
            current_model, pc.id, provider_key,
        )
    except Exception as exc:
        # 不要阻断启动；fallback 到 __init__ default
        logger.warning("[LLMClient] _sync_llm_client_to_global_default failed (ignored): %s", exc)


def get_llm_client() -> LLMClient:
    """获取 LLM 客户端单例"""
    global _llm_client
    if _llm_client is None:
        _llm_client = LLMClient()
        _sync_llm_client_to_global_default(_llm_client)
    return _llm_client
