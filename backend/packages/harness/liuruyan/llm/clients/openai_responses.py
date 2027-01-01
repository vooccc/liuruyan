"""v2 · OpenAI Responses API 客户端（原生支持 ``video_read`` 与 ``input_audio``）。

面向官方 OpenAI ``/v1/responses`` 及兼容 Responses 协议的网关：
1. 满足 ``ApiClient`` Protocol（``send_stream`` / ``send_completion``），无状态、并发安全。
2. 原生实现 GPT-6.3 Astra ``video_read`` 客户端执行循环（``execution: "client"``）：
   - user 消息中的 ``video_ref`` → ``{"type": "input_video_reference", "execution": "client", "video_id": ...}``；
   - 自动在 ``tools`` 末尾声明 ``{"type": "video_read", "execution": "client"}``；
   - 流式接收 ``video_metadata_call`` / ``video_read_call`` 后，通过注入的 ``video_resolver``
     在工作线程中本地解码视频元数据 / 指定时间段帧与音轨，按无状态 HTTP 规范重放输出项并
     回填 ``video_metadata_call_output`` / ``video_read_call_output`` 继续推理。
3. 原生支持 ``input_audio``（``audio_url`` base64 data URL）、``input_image``、
   ``function_call``、``reasoning`` 思考摘要与 ``prompt_cache_key`` 前缀缓存亲和。

架构边界：
- harness 层严禁 ``import backend.*``；本地视频解码由上层通过 ``video_resolver`` 注入。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import secrets
import time
import uuid
from typing import Any, AsyncIterator, Dict, List, Optional, Protocol, Tuple
from urllib.parse import urlsplit

import httpx

from ..api_client import CoreRequest, RequestContext
from ..events import (
    ContentDelta,
    ParsedEvent,
    ReasoningDelta,
    RoundEnd,
    ToolCallComplete,
    ToolCallStarted,
    Usage,
)
from ..http_helpers.llm_headers import merge_default_llm_headers

logger = logging.getLogger(__name__)

_DEFAULT_OPENAI_BASE = "https://api.openai.com/v1"
_TOOL_NAME_OK_RE = re.compile(r"^[a-zA-Z0-9_.-]+$")
_GPT_VER_RE = re.compile(r"^gpt-(\d+)(?:\.(\d+))?(?:$|-)", re.I)
_VALID_REASONING_EFFORTS = frozenset({"none", "minimal", "low", "medium", "high", "xhigh", "max"})


class VideoResolver(Protocol):
    """由上层注入的本地视频解析器协议（隔离 harness 与 backend.media/attachments）。"""

    def resolve_video_path(self, ref: Dict[str, Any]) -> Optional[str]:
        ...

    def probe_metadata(self, path: str) -> Dict[str, Any]:
        ...

    def read_video_interval(
        self,
        path: str,
        *,
        start_seconds: float,
        end_seconds: float,
        modalities: List[str],
        frames_options: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        ...


def _model_slug(model: str) -> str:
    slug = str(model or "").strip()
    if "/" in slug:
        slug = slug.rsplit("/", 1)[-1].strip()
    return slug.lower()


def model_supports_responses_video_read(model: str) -> bool:
    """判断模型在官方 OpenAI Responses API 上是否支持原生 ``video_read``。"""
    slug = _model_slug(model)
    m = _GPT_VER_RE.match(slug)
    if not m:
        return False
    major = int(m.group(1))
    minor = int(m.group(2) or 0)
    return major > 6 or (major == 6 and minor >= 3)


def model_supports_responses_audio(model: str) -> bool:
    """判断模型在 OpenAI Responses API 上是否支持原生 ``input_audio``。"""
    slug = _model_slug(model)
    if model_supports_responses_video_read(slug):
        return True
    return "audio" in slug


def _native_web_search_enabled(extras: Optional[Dict[str, Any]] = None) -> bool:
    if isinstance(extras, dict) and "enable_native_web_search" in extras:
        return bool(extras["enable_native_web_search"])
    flag = (os.getenv("LIURUYAN_OPENAI_NATIVE_WEB_SEARCH", "1") or "1").strip().lower()
    return flag not in ("0", "false", "no", "off")


def _format_web_search_sources_line(action: Dict[str, Any]) -> str:
    """将 ``web_search_call.action.sources`` 规整为一行去重域名摘要。"""
    raw_sources = action.get("sources")
    if not isinstance(raw_sources, list) or not raw_sources:
        return ""
    seen_urls: set[str] = set()
    domains: List[str] = []
    seen_domains: set[str] = set()
    for src in raw_sources:
        url = str(src.get("url") if isinstance(src, dict) else src or "").strip()
        if not url or url in seen_urls:
            continue
        seen_urls.add(url)
        host = (urlsplit(url).hostname or "").lower()
        if host.startswith("www."):
            host = host[4:]
        if host and host not in seen_domains:
            seen_domains.add(host)
            domains.append(host)
    if not domains:
        return ""
    shown = " · ".join(domains[:5])
    total = len(seen_urls)
    if len(domains) > 5:
        return f"来源：{shown} 等 {total} 个网页\n"
    if total > len(domains):
        return f"来源：{shown}（{total} 个网页）\n"
    return f"来源：{shown}\n"


def _format_web_search_action_note(item: Dict[str, Any]) -> Optional[str]:
    """将 Responses API 原生 ``web_search_call`` 转为简洁可读的搜索进度提示。"""
    action = item.get("action")
    if not isinstance(action, dict):
        return None
    atype = str(action.get("type") or "").strip().lower()
    if atype == "search":
        queries = action.get("queries")
        if isinstance(queries, list):
            qs = [str(q).strip() for q in queries if str(q).strip()]
        else:
            qs = []
        if not qs and action.get("query"):
            qs = [str(action["query"]).strip()]
        sources_line = _format_web_search_sources_line(action)
        if qs:
            shown = " / ".join(qs)
            return f"\n🔍 [联网搜索] {shown}\n{sources_line}"
        return f"\n🔍 [联网搜索]\n{sources_line}"
    if atype == "open_page":
        url = str(action.get("url") or "").strip()
        if url:
            return f"\n🌐 [打开网页] {url}\n"
    if atype == "find_in_page":
        url = str(action.get("url") or "").strip()
        pat = str(action.get("pattern") or "").strip()
        if pat:
            return f"\n🔎 [页内查找] {pat}" + (f" ({url})" if url else "") + "\n"
    return None


def _responses_endpoint_url(base_url: Optional[str]) -> str:
    raw = (base_url or _DEFAULT_OPENAI_BASE).strip().rstrip("/")
    if not raw:
        raw = _DEFAULT_OPENAI_BASE
    if raw.endswith("/responses"):
        return raw
    if raw.endswith("/chat/completions"):
        return raw[: -len("/chat/completions")] + "/responses"
    if re.search(r"/v\d+(?:alpha|beta)?$", raw, re.I):
        return f"{raw}/responses"
    return f"{raw}/v1/responses"


def _bound_call_id(raw_id: Any) -> str:
    s = str(raw_id or "").strip()
    if not s:
        return f"call_{secrets.token_hex(8)}"
    if len(s) <= 64:
        return s
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def _safe_tool_name(name: str) -> str:
    if _TOOL_NAME_OK_RE.match(name):
        return name
    cleaned = "".join(ch if _TOOL_NAME_OK_RE.match(ch) else "_" for ch in name)[:55]
    suffix = hashlib.sha256(name.encode("utf-8")).hexdigest()[:8]
    return f"{cleaned}_{suffix}"


def _stringify_content(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for block in content:
            if isinstance(block, dict):
                btype = block.get("type")
                if btype in ("text", "input_text", "output_text") and block.get("text"):
                    parts.append(str(block["text"]))
                elif btype in ("image", "image_url", "input_image", "image_ref"):
                    parts.append("[图片附件]")
                elif btype in ("video", "video_ref", "input_video_reference"):
                    parts.append("[视频附件]")
                elif btype in ("audio", "audio_ref", "input_audio"):
                    parts.append("[音频附件]")
            elif isinstance(block, str):
                parts.append(block)
        return "\n".join(parts)
    if isinstance(content, dict):
        return json.dumps(content, ensure_ascii=False)
    return str(content)


def _video_placeholder(block: Dict[str, Any]) -> str:
    vid = str(block.get("video_id") or block.get("sha256") or "?")[:16]
    dur = block.get("duration_seconds")
    dur_s = f", {float(dur):.1f}s" if isinstance(dur, (int, float)) else ""
    return f"[video attachment unavailable for native video_read: id={vid}{dur_s}]"


def _convert_content_parts(
    raw_content: Any,
    *,
    text_type: str,
    allow_images: bool,
    allow_audio: bool,
    allow_video_read: bool,
    video_resolver: Optional[VideoResolver],
    video_registry: Dict[str, str],
) -> List[Dict[str, Any]]:
    if raw_content is None:
        return []
    if isinstance(raw_content, str):
        return [{"type": text_type, "text": raw_content}] if raw_content else []
    if not isinstance(raw_content, list):
        txt = _stringify_content(raw_content)
        return [{"type": text_type, "text": txt}] if txt else []

    parts: List[Dict[str, Any]] = []
    is_user = text_type == "input_text"
    for block in raw_content:
        if isinstance(block, str):
            if block:
                parts.append({"type": text_type, "text": block})
            continue
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype in ("text", "input_text", "output_text"):
            txt = str(block.get("text") or "")
            if txt:
                parts.append({"type": text_type, "text": txt})
        elif btype in ("image_url", "input_image") and is_user:
            img_obj = block.get("image_url")
            url_val = img_obj.get("url") if isinstance(img_obj, dict) else str(img_obj or "")
            if url_val and allow_images:
                parts.append({"type": "input_image", "image_url": url_val, "detail": "auto"})
            elif url_val:
                parts.append({"type": "input_text", "text": "[当前模型不支持图片输入，已省略图片]"})
        elif btype == "image" and is_user and isinstance(block.get("source"), dict):
            src = block["source"]
            if src.get("type") == "base64" and src.get("data"):
                if allow_images:
                    mt = src.get("media_type") or "image/png"
                    parts.append({
                        "type": "input_image",
                        "image_url": f"data:{mt};base64,{src['data']}",
                        "detail": "auto",
                    })
                else:
                    parts.append({"type": "input_text", "text": "[当前模型不支持图片输入，已省略图片]"})
        elif btype == "audio" and is_user and isinstance(block.get("source"), dict):
            src = block["source"]
            if src.get("type") == "base64" and src.get("data"):
                if allow_audio:
                    mt = src.get("media_type") or "audio/mp4"
                    parts.append({
                        "type": "input_audio",
                        "audio_url": f"data:{mt};base64,{src['data']}",
                    })
                else:
                    parts.append({"type": "input_text", "text": "[当前模型不支持原生音频输入，已省略音频]"})
        elif btype == "input_audio" and is_user:
            aurl = block.get("audio_url")
            if isinstance(aurl, str) and aurl:
                if allow_audio:
                    parts.append({"type": "input_audio", "audio_url": aurl})
                else:
                    parts.append({"type": "input_text", "text": "[当前模型不支持原生音频输入，已省略音频]"})
        elif btype == "video_ref" and is_user:
            resolved_path = video_resolver.resolve_video_path(block) if video_resolver is not None else None
            if allow_video_read and resolved_path:
                vid = str(block.get("video_id") or "")
                if not vid or len(vid.encode("utf-8")) > 64:
                    sha = str(block.get("sha256") or hashlib.sha256(resolved_path.encode("utf-8")).hexdigest())
                    vid = f"vid_{sha[:20]}"
                video_registry[vid] = resolved_path
                parts.append({
                    "type": "input_video_reference",
                    "execution": "client",
                    "video_id": vid,
                })
            else:
                parts.append({"type": "input_text", "text": _video_placeholder(block)})
        elif btype == "input_video_reference" and is_user:
            vid = str(block.get("video_id") or "")
            if allow_video_read and block.get("execution") == "client" and vid:
                parts.append({
                    "type": "input_video_reference",
                    "execution": "client",
                    "video_id": vid,
                })
            else:
                parts.append({"type": "input_text", "text": _video_placeholder(block)})
        elif btype == "document" and is_user:
            src = block.get("source") or {}
            mt = src.get("media_type") or "application/pdf"
            parts.append({"type": "input_text", "text": f"[document attachment: {mt}]"})
        elif btype in ("image_ref", "audio_ref") and is_user:
            sha = str(block.get("sha256") or "?")[:8]
            kind = "image" if btype == "image_ref" else "audio"
            parts.append({"type": "input_text", "text": f"[{kind} attachment: sha256={sha}...]"})
    return parts


def build_responses_payload(
    *,
    model: str,
    messages: List[Dict[str, Any]],
    system: Optional[str] = None,
    tools: Optional[List[Dict[str, Any]]] = None,
    max_tokens: Optional[int] = None,
    stream: bool = True,
    extras: Optional[Dict[str, Any]] = None,
    session_id: Optional[str] = None,
    video_resolver: Optional[VideoResolver] = None,
) -> Tuple[Dict[str, Any], Dict[str, str], Dict[str, str]]:
    """构造 OpenAI Responses API 请求体。

    Returns:
        ``(payload, tool_name_reverse, video_registry)``
        - ``tool_name_reverse``: ``safe_tool_name -> orig_tool_name``
        - ``video_registry``: ``video_id -> local_file_path``
    """
    extra_dict = extras if isinstance(extras, dict) else {}
    allow_images = True
    allow_audio = model_supports_responses_audio(model)
    allow_video_read = model_supports_responses_video_read(model) and (video_resolver is not None)

    system_parts: List[str] = []
    seen_system: set[str] = set()
    if isinstance(system, str) and system.strip():
        seen_system.add(system.strip())
        system_parts.append(system.strip())

    input_items: List[Dict[str, Any]] = []
    known_call_ids: set[str] = set()
    tool_name_reverse: Dict[str, str] = {}
    video_registry: Dict[str, str] = {}

    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").lower()
        raw_content = msg.get("content")

        if role == "system":
            sys_txt = _stringify_content(raw_content).strip()
            if sys_txt and sys_txt not in seen_system:
                seen_system.add(sys_txt)
                system_parts.append(sys_txt)
            continue

        if role == "developer":
            parts = _convert_content_parts(
                raw_content,
                text_type="input_text",
                allow_images=allow_images,
                allow_audio=allow_audio,
                allow_video_read=allow_video_read,
                video_resolver=video_resolver,
                video_registry=video_registry,
            )
            if parts:
                input_items.append({"type": "message", "role": "developer", "content": parts})
            continue

        if role == "assistant":
            parts = _convert_content_parts(
                raw_content,
                text_type="output_text",
                allow_images=False,
                allow_audio=False,
                allow_video_read=False,
                video_resolver=None,
                video_registry=video_registry,
            )
            if parts:
                input_items.append({"type": "message", "role": "assistant", "content": parts})

            if isinstance(raw_content, list):
                for idx, block in enumerate(raw_content):
                    if not isinstance(block, dict) or block.get("type") != "tool_use":
                        continue
                    orig_name = str(block.get("name") or "").strip()
                    if not orig_name:
                        continue
                    safe_name = _safe_tool_name(orig_name)
                    tool_name_reverse.setdefault(safe_name, orig_name)
                    call_id = _bound_call_id(block.get("id") or f"call_{idx}")
                    fn_args = block.get("input", {})
                    if not isinstance(fn_args, str):
                        fn_args = json.dumps(fn_args, ensure_ascii=False)
                    known_call_ids.add(call_id)
                    input_items.append({
                        "type": "function_call",
                        "call_id": call_id,
                        "name": safe_name,
                        "arguments": fn_args,
                    })

            raw_tcs = msg.get("tool_calls")
            if isinstance(raw_tcs, list):
                for idx, tc in enumerate(raw_tcs):
                    if not isinstance(tc, dict):
                        continue
                    fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    orig_name = str(fn.get("name") or tc.get("name") or "").strip()
                    if not orig_name:
                        continue
                    safe_name = _safe_tool_name(orig_name)
                    tool_name_reverse.setdefault(safe_name, orig_name)
                    call_id = _bound_call_id(tc.get("id") or f"call_{idx}")
                    fn_args = fn.get("arguments")
                    if fn_args is None:
                        fn_args = tc.get("arguments", "{}")
                    if not isinstance(fn_args, str):
                        fn_args = json.dumps(fn_args, ensure_ascii=False)
                    known_call_ids.add(call_id)
                    input_items.append({
                        "type": "function_call",
                        "call_id": call_id,
                        "name": safe_name,
                        "arguments": fn_args,
                    })
            continue

        if role == "tool":
            call_id = _bound_call_id(msg.get("tool_call_id"))
            out_txt = _stringify_content(raw_content)
            if call_id in known_call_ids:
                input_items.append({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": out_txt,
                })
            else:
                tname = str(msg.get("name") or "tool")
                snippet = out_txt[:16000] + ("\n...[truncated]" if len(out_txt) > 16000 else "")
                input_items.append({
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": f"[Previous {tname} result; call_id={call_id}]: {snippet}"}],
                })
            continue

        # user message (may contain Anthropic tool_result blocks + user content blocks)
        if isinstance(raw_content, list):
            pending_user_blocks: List[Any] = []
            for block in raw_content:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    if pending_user_blocks:
                        parts = _convert_content_parts(
                            pending_user_blocks,
                            text_type="input_text",
                            allow_images=allow_images,
                            allow_audio=allow_audio,
                            allow_video_read=allow_video_read,
                            video_resolver=video_resolver,
                            video_registry=video_registry,
                        )
                        if parts:
                            input_items.append({"type": "message", "role": "user", "content": parts})
                        pending_user_blocks = []
                    call_id = _bound_call_id(block.get("tool_use_id") or block.get("call_id"))
                    out_txt = _stringify_content(block.get("content"))
                    if call_id in known_call_ids:
                        input_items.append({
                            "type": "function_call_output",
                            "call_id": call_id,
                            "output": out_txt,
                        })
                    else:
                        snippet = out_txt[:16000] + ("\n...[truncated]" if len(out_txt) > 16000 else "")
                        input_items.append({
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": f"[Previous tool result; call_id={call_id}]: {snippet}"}],
                        })
                else:
                    pending_user_blocks.append(block)
            if pending_user_blocks:
                parts = _convert_content_parts(
                    pending_user_blocks,
                    text_type="input_text",
                    allow_images=allow_images,
                    allow_audio=allow_audio,
                    allow_video_read=allow_video_read,
                    video_resolver=video_resolver,
                    video_registry=video_registry,
                )
                if parts:
                    input_items.append({"type": "message", "role": "user", "content": parts})
        else:
            parts = _convert_content_parts(
                raw_content,
                text_type="input_text",
                allow_images=allow_images,
                allow_audio=allow_audio,
                allow_video_read=allow_video_read,
                video_resolver=video_resolver,
                video_registry=video_registry,
            )
            if parts:
                input_items.append({"type": "message", "role": "user", "content": parts})

    # 将 system 放入首条 developer 消息（GPT-6.2+ 前缀缓存最佳实践且兼容全部 Responses 模型）
    raw_sys = "\n\n".join(system_parts).strip()
    if raw_sys:
        input_items.insert(
            0,
            {
                "type": "message",
                "role": "developer",
                "content": [{"type": "input_text", "text": raw_sys}],
            },
        )

    if session_id and str(session_id).strip():
        seed = str(session_id).strip().encode("utf-8", "replace")
    else:
        first_user = next(
            (json.dumps(it, ensure_ascii=False, sort_keys=True) for it in input_items if it.get("role") == "user"),
            "",
        )
        seed = f"{raw_sys}\n{first_user}".encode("utf-8", "replace")
    cache_key = str(uuid.UUID(bytes=hashlib.sha256(seed).digest()[:16]))

    payload: Dict[str, Any] = {
        "model": model,
        "input": input_items,
        "stream": bool(stream),
        "store": False,
        "prompt_cache_key": cache_key,
        "include": ["reasoning.encrypted_content"],
    }
    if max_tokens is not None and int(max_tokens) > 0:
        payload["max_output_tokens"] = int(max_tokens)

    cleaned_tools: List[Dict[str, Any]] = []
    use_native_web_search = _native_web_search_enabled(extra_dict)
    native_web_search_added = False
    replaced_web_search_fn = False
    if isinstance(tools, list):
        for t in tools:
            if not isinstance(t, dict):
                continue
            ttype = str(t.get("type") or "").strip()
            if ttype in ("web_search", "web_search_2025_08_26"):
                if not native_web_search_added:
                    cleaned_tools.append(dict(t))
                    native_web_search_added = True
                continue
            fn = t.get("function") if ttype == "function" and isinstance(t.get("function"), dict) else t
            orig_name = str(fn.get("name") or "").strip()
            if not orig_name:
                continue
            if use_native_web_search and orig_name == "web_search":
                if not native_web_search_added:
                    cleaned_tools.append({
                        "type": "web_search",
                        "external_web_access": True,
                    })
                    native_web_search_added = True
                replaced_web_search_fn = True
                continue
            safe_name = _safe_tool_name(orig_name)
            tool_name_reverse.setdefault(safe_name, orig_name)
            params = fn.get("parameters") or fn.get("input_schema") or {"type": "object", "properties": {}}
            cleaned_tools.append({
                "type": "function",
                "name": safe_name,
                "description": str(fn.get("description") or ""),
                "parameters": params,
                "strict": False,
            })

    # 仅在消息中实际存在本地 video_ref 且模型支持 video_read 时挂载原生 video_read 工具
    if video_registry and allow_video_read:
        cleaned_tools.append({
            "type": "video_read",
            "execution": "client",
        })

    if cleaned_tools:
        payload["tools"] = cleaned_tools
        payload["parallel_tool_calls"] = True
        tc_opt = extra_dict.get("tool_choice")
        if isinstance(tc_opt, dict):
            fn_obj = tc_opt.get("function") if isinstance(tc_opt.get("function"), dict) else tc_opt
            tc_name = str(fn_obj.get("name") or "").strip()
            if replaced_web_search_fn and tc_name == "web_search":
                payload["tool_choice"] = {"type": "web_search"}
            else:
                payload["tool_choice"] = (
                    {"type": "function", "name": _safe_tool_name(tc_name)} if tc_name else "auto"
                )
        elif tc_opt in ("auto", "none", "required"):
            payload["tool_choice"] = tc_opt
        else:
            payload["tool_choice"] = "auto"

    effort = str(extra_dict.get("reasoning_effort") or "").strip().lower()
    if effort in _VALID_REASONING_EFFORTS:
        if effort == "none":
            payload["reasoning"] = {"effort": "none"}
        else:
            payload["reasoning"] = {"effort": effort, "summary": "auto"}

    for passthrough in ("temperature", "top_p"):
        val = extra_dict.get(passthrough)
        if val is not None:
            payload[passthrough] = val

    if native_web_search_added:
        inc = payload.setdefault("include", [])
        if "web_search_call.action.sources" not in inc:
            inc.append("web_search_call.action.sources")

    return payload, tool_name_reverse, video_registry


def _sanitize_replay_item(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """清洗从 ``response.output_item.done`` 收集到的输出项用于无状态续轮重放。"""
    itype = item.get("type")
    if itype == "video_metadata_call":
        out: Dict[str, Any] = {
            "type": "video_metadata_call",
            "id": str(item.get("id") or f"vmc_{secrets.token_hex(6)}"),
            "call_id": str(item.get("call_id") or ""),
            "execution": str(item.get("execution") or "client"),
        }
        if item.get("video_id") is not None:
            out["video_id"] = str(item["video_id"])
        if item.get("file_id") is not None:
            out["file_id"] = str(item["file_id"])
        return out

    if itype == "video_read_call":
        out = {
            "type": "video_read_call",
            "id": str(item.get("id") or f"vrc_{secrets.token_hex(6)}"),
            "call_id": str(item.get("call_id") or ""),
            "execution": str(item.get("execution") or "client"),
            "status": "completed",
            "start_seconds": float(item.get("start_seconds") or 0.0),
            "end_seconds": float(item.get("end_seconds") or 0.0),
            "modalities": list(item.get("modalities") or ["frames"]),
        }
        if item.get("video_id") is not None:
            out["video_id"] = str(item["video_id"])
        if item.get("file_id") is not None:
            out["file_id"] = str(item["file_id"])
        if item.get("frames") is not None:
            out["frames"] = item["frames"]
        if item.get("compression") is not None:
            out["compression"] = item["compression"]
        return out

    if itype == "web_search_call":
        return dict(item)

    if itype == "reasoning":
        return dict(item)

    if itype == "message":
        return dict(item)

    return None


def _reasoning_item_key(event: Dict[str, Any]) -> Any:
    if event.get("item_id"):
        return f"id:{event['item_id']}"
    if event.get("output_index") is not None:
        return f"idx:{event['output_index']}"
    return None


class ResponsesReasoningFormatter:
    """将 OpenAI Responses API 多段 reasoning summary / text 规整为清晰逐行/分段输出。

    Responses API 在一次推理中会连续推送多条 summary part（每条常为 ``**标题**`` 或
    ``**标题**\\n\\n正文``），且末尾通常不带换行。本状态机按单次请求/重试独立实例化，
    跟踪 summary_index / content_index / item_id / part 边界事件：
    - 连续单行粗体小标题（如 GPT-5.4 / GPT-6.3 的 ``**步骤一**``、``**步骤二**``）用单换行 ``\\n`` 逐行排布；
    - 含多行正文段落的详细思考摘要用双换行 ``\\n\\n`` 分段；
    - 延迟到下一条非空 delta 到达时才补足缺失换行，绝不产生首尾空行或重复换行。
    """

    def __init__(self) -> None:
        self._has_output: bool = False
        self._tail: str = ""
        self._active_key: Optional[Tuple[str, Any, Any]] = None
        self._current_part_text: str = ""
        self._completed_key: Optional[Tuple[str, Any, Any]] = None
        self._pending_break_newlines: int = 0

    @staticmethod
    def _part_key(kind: str, item_key: Any, part_index: Any) -> Optional[Tuple[str, Any, Any]]:
        if item_key is None and part_index is None:
            return None
        return (kind, item_key, part_index)

    @staticmethod
    def _is_single_line_bold_heading(text: str) -> bool:
        s = text.strip()
        return len(s) > 4 and s.startswith("**") and s.endswith("**") and "\n" not in s

    def _close_current_part_break(self) -> None:
        if not self._has_output:
            self._current_part_text = ""
            return
        if self._current_part_text:
            needed = 1 if self._is_single_line_bold_heading(self._current_part_text) else 2
            self._pending_break_newlines = max(self._pending_break_newlines, needed)
            self._current_part_text = ""
        elif self._pending_break_newlines == 0:
            self._pending_break_newlines = 2

    def _record_emitted(self, text: str) -> None:
        if not text:
            return
        self._has_output = True
        self._tail = (self._tail + text)[-2:]

    def mark_boundary(
        self,
        *,
        kind: Optional[str] = None,
        item_key: Any = None,
        part_index: Any = None,
    ) -> None:
        next_key = self._part_key(kind, item_key, part_index) if kind is not None else None
        if not self._has_output:
            if next_key is not None:
                self._active_key = next_key
            return
        self._close_current_part_break()
        self._active_key = next_key

    def note_external_thinking(self, text: str) -> None:
        """记录同段内插入的外部思考提示（如原生 web_search 进度条），与后续 reasoning 换行分隔。"""
        if not text:
            return
        self._record_emitted(text)
        self._current_part_text = ""
        self._active_key = None
        self._completed_key = None
        self._pending_break_newlines = max(self._pending_break_newlines, 1)

    def reset_segment(self) -> None:
        """正文或工具调用介入后重置状态，确保下一段新思考没有多余前置换行。"""
        self._has_output = False
        self._tail = ""
        self._active_key = None
        self._current_part_text = ""
        self._completed_key = None
        self._pending_break_newlines = 0

    def _build_prefix(self, incoming: str) -> str:
        needed = self._pending_break_newlines
        self._pending_break_newlines = 0
        if needed <= 0 or not self._has_output:
            return ""
        trailing_nl = 0
        for ch in reversed(self._tail):
            if ch == "\n":
                trailing_nl += 1
            else:
                break
        leading_nl = 0
        for ch in incoming:
            if ch == "\n":
                leading_nl += 1
            else:
                break
        missing = needed - (trailing_nl + leading_nl)
        return "\n" * missing if missing > 0 else ""

    def feed_delta(
        self,
        delta: Any,
        *,
        kind: str,
        item_key: Any = None,
        part_index: Any = None,
    ) -> str:
        if not isinstance(delta, str) or not delta:
            return ""
        key = self._part_key(kind, item_key, part_index)
        if key is not None and self._active_key is not None and key != self._active_key:
            self.mark_boundary(kind=kind, item_key=item_key, part_index=part_index)
        elif key is not None and self._active_key is None:
            self._active_key = key
        self._completed_key = None

        prefix = self._build_prefix(delta)
        self._current_part_text += delta
        out = prefix + delta
        self._record_emitted(out)
        return out

    def feed_done(
        self,
        final_text: Any,
        *,
        kind: str,
        item_key: Any = None,
        part_index: Any = None,
    ) -> str:
        key = self._part_key(kind, item_key, part_index)
        out = ""
        already_completed = key is not None and key == self._completed_key
        if not already_completed and isinstance(final_text, str) and final_text:
            same_part = key is None or self._active_key is None or key == self._active_key
            if same_part:
                if not self._current_part_text:
                    out = self.feed_delta(final_text, kind=kind, item_key=item_key, part_index=part_index)
                elif final_text.startswith(self._current_part_text):
                    tail = final_text[len(self._current_part_text):]
                    if tail:
                        out = self.feed_delta(tail, kind=kind, item_key=item_key, part_index=part_index)
        if key is not None:
            self._completed_key = key
        if self._has_output:
            self._close_current_part_break()
            self._active_key = None
        return out

    def handle_event(self, etype: str, event: Dict[str, Any]) -> str:
        """统一处理 Responses API reasoning 相关事件，返回本事件应产出的思考文本增量。"""
        if etype == "response.reasoning_summary_part.added":
            item_key = _reasoning_item_key(event)
            part_index = event.get("summary_index")
            self.mark_boundary(kind="summary", item_key=item_key, part_index=part_index)
            part = event.get("part")
            init_txt = part.get("text") if isinstance(part, dict) else None
            if isinstance(init_txt, str) and init_txt:
                return self.feed_delta(init_txt, kind="summary", item_key=item_key, part_index=part_index)
            return ""
        if etype == "response.reasoning_summary_text.delta":
            return self.feed_delta(
                event.get("delta"),
                kind="summary",
                item_key=_reasoning_item_key(event),
                part_index=event.get("summary_index"),
            )
        if etype == "response.reasoning_summary_text.done":
            return self.feed_done(
                event.get("text"),
                kind="summary",
                item_key=_reasoning_item_key(event),
                part_index=event.get("summary_index"),
            )
        if etype == "response.reasoning_summary_part.done":
            part = event.get("part")
            final_txt = part.get("text") if isinstance(part, dict) else None
            return self.feed_done(
                final_txt,
                kind="summary",
                item_key=_reasoning_item_key(event),
                part_index=event.get("summary_index"),
            )
        if etype == "response.reasoning_text.delta":
            return self.feed_delta(
                event.get("delta"),
                kind="text",
                item_key=_reasoning_item_key(event),
                part_index=event.get("content_index"),
            )
        if etype == "response.reasoning_text.done":
            return self.feed_done(
                event.get("text"),
                kind="text",
                item_key=_reasoning_item_key(event),
                part_index=event.get("content_index"),
            )
        return ""


def _accumulate_usage(acc: Dict[str, int], u: Dict[str, Any]) -> None:
    inp = int(u.get("input_tokens") or u.get("prompt_tokens") or 0)
    out = int(u.get("output_tokens") or u.get("completion_tokens") or 0)
    details = u.get("input_tokens_details") or u.get("prompt_tokens_details") or {}
    cached = int(details.get("cached_tokens") or 0) if isinstance(details, dict) else 0
    acc["prompt_tokens"] += inp
    acc["completion_tokens"] += out
    acc["cached_tokens"] += cached


class OpenAIResponsesApiClient:
    """OpenAI Responses API 客户端（原生支持 client-side ``video_read`` 与 ``input_audio``）。"""

    name = "openai_responses"

    def __init__(
        self,
        api_key: str,
        model: str,
        *,
        base_url: Optional[str] = None,
        timeout: Optional[float] = None,
        default_headers: Optional[Dict[str, str]] = None,
        video_resolver: Optional[VideoResolver] = None,
        max_video_read_hops: int = 12,
        **ignored_kwargs: Any,
    ):
        self.api_key = api_key or ""
        self.default_model = model
        self.base_url = base_url or _DEFAULT_OPENAI_BASE
        self.endpoint_url = _responses_endpoint_url(self.base_url)
        self.timeout = float(timeout) if timeout is not None else 180.0
        self.default_headers = merge_default_llm_headers(default_headers, transport="openai_responses")
        self._video_resolver = video_resolver
        self._max_video_read_hops = max(1, int(max_video_read_hops))
        # 吸收 OpenAI compat 透传的无用 kwarg（如 get_known_tool_names）
        _ = ignored_kwargs

    def _build_headers(self) -> Dict[str, str]:
        headers = dict(self.default_headers)
        headers["Content-Type"] = "application/json"
        headers["Accept"] = "text/event-stream"
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    async def _fulfill_video_call(
        self,
        call: Dict[str, Any],
        video_registry: Dict[str, str],
    ) -> Dict[str, Any]:
        """在工作线程中执行单个 ``video_metadata_call`` 或 ``video_read_call``。"""
        ctype = call.get("type")
        call_id = str(call.get("call_id") or "")
        vid = str(call.get("video_id") or "")
        path = video_registry.get(vid)

        if ctype == "video_metadata_call":
            if not path or self._video_resolver is None:
                return {
                    "type": "video_metadata_call_output",
                    "execution": "client",
                    "call_id": call_id,
                    "output": f"Video not found for video_id={vid!r}",
                }
            try:
                meta = await asyncio.to_thread(self._video_resolver.probe_metadata, path)
                return {
                    "type": "video_metadata_call_output",
                    "execution": "client",
                    "call_id": call_id,
                    "output": meta,
                }
            except Exception as exc:
                logger.warning("[OpenAIResponses] video_metadata_call failed vid=%s: %s", vid, exc)
                return {
                    "type": "video_metadata_call_output",
                    "execution": "client",
                    "call_id": call_id,
                    "output": f"Failed to probe video metadata: {exc}",
                }

        # video_read_call
        if not path or self._video_resolver is None:
            return {
                "type": "video_read_call_output",
                "execution": "client",
                "call_id": call_id,
                "status": "completed",
                "output": f"Video not found for video_id={vid!r}",
            }
        try:
            start_sec = float(call.get("start_seconds") or 0.0)
            end_sec = float(call.get("end_seconds") or (start_sec + 1.0))
            modalities = list(call.get("modalities") or ["frames"])
            frames_opts = call.get("frames") if isinstance(call.get("frames"), dict) else None
            media_out = await asyncio.to_thread(
                self._video_resolver.read_video_interval,
                path,
                start_seconds=start_sec,
                end_seconds=end_sec,
                modalities=modalities,
                frames_options=frames_opts,
            )
            return {
                "type": "video_read_call_output",
                "execution": "client",
                "call_id": call_id,
                "status": "completed",
                "output": media_out,
            }
        except Exception as exc:
            logger.warning("[OpenAIResponses] video_read_call failed vid=%s: %s", vid, exc)
            return {
                "type": "video_read_call_output",
                "execution": "client",
                "call_id": call_id,
                "status": "completed",
                "output": f"Failed to read video interval: {exc}",
            }

    async def send_stream(
        self,
        req: CoreRequest,
        ctx: RequestContext,
    ) -> AsyncIterator[ParsedEvent]:
        target_model = req.model or self.default_model
        payload, tool_name_reverse, video_registry = build_responses_payload(
            model=target_model,
            messages=req.messages,
            system=req.system,
            tools=req.tools,
            max_tokens=req.max_tokens,
            stream=True,
            extras=req.extras,
            session_id=ctx.session_id,
            video_resolver=self._video_resolver,
        )

        working_input: List[Dict[str, Any]] = list(payload["input"])
        usage_acc = {"prompt_tokens": 0, "completion_tokens": 0, "cached_tokens": 0}
        had_any_usage = False
        had_function_call = False
        last_finish_reason = "stop"

        timeout = httpx.Timeout(connect=20.0, read=self.timeout, write=60.0, pool=10.0)
        headers = self._build_headers()

        async with httpx.AsyncClient(timeout=timeout) as client:
            for hop in range(self._max_video_read_hops + 1):
                if ctx.cancel_event is not None and ctx.cancel_event.is_set():
                    break

                hop_payload = dict(payload, input=working_input)
                tool_slots: Dict[str, Dict[str, Any]] = {}
                tool_order: List[str] = []
                started_slots: set[str] = set()
                emitted_slots: set[str] = set()
                ws_started_at: Dict[str, float] = {}
                hop_output_items: List[Dict[str, Any]] = []
                pending_video_calls: List[Dict[str, Any]] = []
                streamed_text = ""
                hop_had_fn_call = False
                reasoning_fmt = ResponsesReasoningFormatter()

                def _get_slot(ev: Dict[str, Any], item: Optional[Dict[str, Any]] = None) -> Tuple[str, Dict[str, Any]]:
                    if ev.get("output_index") is not None:
                        key = f"idx:{ev['output_index']}"
                    elif ev.get("item_id"):
                        key = f"id:{ev['item_id']}"
                    elif isinstance(item, dict) and item.get("id"):
                        key = f"id:{item['id']}"
                    else:
                        key = f"seq:{len(tool_order)}"
                    if key not in tool_slots:
                        tool_slots[key] = {"call_id": "", "name": "", "arguments": ""}
                        tool_order.append(key)
                    return key, tool_slots[key]

                def _emit_complete(key: str) -> Optional[ToolCallComplete]:
                    if key in emitted_slots:
                        return None
                    slot = tool_slots.get(key)
                    if not slot or not slot.get("name"):
                        return None
                    emitted_slots.add(key)
                    safe_name = str(slot["name"])
                    orig_name = tool_name_reverse.get(safe_name, safe_name)
                    cid = str(slot.get("call_id") or f"call_{secrets.token_hex(6)}")
                    return ToolCallComplete(
                        id=cid,
                        name=orig_name,
                        arguments_raw=str(slot.get("arguments") or "{}"),
                    )

                async with client.stream(
                    "POST",
                    self.endpoint_url,
                    json=hop_payload,
                    headers=headers,
                ) as resp:
                    if resp.status_code >= 400:
                        err_body = (await resp.aread()).decode("utf-8", errors="replace")
                        raise RuntimeError(
                            f"OpenAI Responses API HTTP {resp.status_code}: {err_body[:600]}"
                        )

                    async for line in resp.aiter_lines():
                        if ctx.cancel_event is not None and ctx.cancel_event.is_set():
                            break
                        if not line or line.startswith(":") or not line.startswith("data:"):
                            continue
                        raw = line[5:].strip()
                        if not raw:
                            continue
                        if raw == "[DONE]":
                            break
                        try:
                            ev = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(ev, dict):
                            continue

                        etype = str(ev.get("type") or "")

                        if etype == "response.output_text.delta":
                            delta = ev.get("delta")
                            if isinstance(delta, str) and delta:
                                reasoning_fmt.reset_segment()
                                streamed_text += delta
                                yield ContentDelta(text=delta)

                        elif etype == "response.output_text.done":
                            final_txt = ev.get("text")
                            if isinstance(final_txt, str) and final_txt.startswith(streamed_text):
                                tail = final_txt[len(streamed_text):]
                                if tail:
                                    reasoning_fmt.reset_segment()
                                    streamed_text += tail
                                    yield ContentDelta(text=tail)

                        elif etype in (
                            "response.reasoning_summary_part.added",
                            "response.reasoning_summary_part.done",
                            "response.reasoning_summary_text.delta",
                            "response.reasoning_summary_text.done",
                            "response.reasoning_text.delta",
                            "response.reasoning_text.done",
                        ):
                            out_text = reasoning_fmt.handle_event(etype, ev)
                            if out_text:
                                yield ReasoningDelta(text=out_text)

                        elif etype == "response.output_item.added":
                            item = ev.get("item")
                            if isinstance(item, dict) and item.get("type") == "reasoning":
                                reasoning_fmt.mark_boundary()
                            elif isinstance(item, dict) and item.get("type") == "function_call":
                                key, slot = _get_slot(ev, item)
                                if item.get("call_id"):
                                    slot["call_id"] = str(item["call_id"])
                                if item.get("name"):
                                    slot["name"] = str(item["name"])
                                if isinstance(item.get("arguments"), str) and item["arguments"]:
                                    slot["arguments"] = item["arguments"]
                                if slot["name"] and key not in started_slots:
                                    started_slots.add(key)
                                    reasoning_fmt.reset_segment()
                                    orig = tool_name_reverse.get(slot["name"], slot["name"])
                                    yield ToolCallStarted(
                                        id=slot["call_id"] or key,
                                        name=orig,
                                    )
                            elif isinstance(item, dict) and item.get("type") == "web_search_call":
                                now_mono = time.monotonic()
                                if ev.get("output_index") is not None:
                                    ws_started_at[f"idx:{ev['output_index']}"] = now_mono
                                raw_id = str(item.get("id") or ev.get("item_id") or "").strip()
                                if raw_id:
                                    ws_started_at[f"id:{raw_id}"] = now_mono

                        elif etype == "response.function_call_arguments.delta":
                            delta = ev.get("delta")
                            if isinstance(delta, str) and delta:
                                _, slot = _get_slot(ev)
                                slot["arguments"] += delta

                        elif etype == "response.function_call_arguments.done":
                            snap = ev.get("arguments")
                            if isinstance(snap, str) and snap:
                                _, slot = _get_slot(ev)
                                slot["arguments"] = snap

                        elif etype == "response.output_item.done":
                            item = ev.get("item")
                            if not isinstance(item, dict):
                                continue
                            itype = item.get("type")
                            replayable = _sanitize_replay_item(item)
                            if replayable is not None:
                                hop_output_items.append(replayable)

                            if itype == "reasoning":
                                reasoning_fmt.mark_boundary()
                            elif itype == "function_call":
                                key, slot = _get_slot(ev, item)
                                if item.get("call_id"):
                                    slot["call_id"] = str(item["call_id"])
                                if item.get("name"):
                                    slot["name"] = str(item["name"])
                                if isinstance(item.get("arguments"), str) and item["arguments"]:
                                    slot["arguments"] = item["arguments"]
                                if slot["name"] and key not in started_slots:
                                    started_slots.add(key)
                                    reasoning_fmt.reset_segment()
                                    orig = tool_name_reverse.get(slot["name"], slot["name"])
                                    yield ToolCallStarted(id=slot["call_id"] or key, name=orig)
                                comp = _emit_complete(key)
                                if comp is not None:
                                    reasoning_fmt.reset_segment()
                                    hop_had_fn_call = True
                                    had_function_call = True
                                    yield comp
                            elif itype in ("video_metadata_call", "video_read_call"):
                                if str(item.get("execution") or "client") == "client":
                                    pending_video_calls.append(item)
                            elif itype == "web_search_call":
                                ws_note = _format_web_search_action_note(item)
                                started = (
                                    ws_started_at.pop(f"idx:{ev['output_index']}", None)
                                    if ev.get("output_index") is not None
                                    else None
                                )
                                raw_id = str(item.get("id") or ev.get("item_id") or "").strip()
                                if raw_id:
                                    started_by_id = ws_started_at.pop(f"id:{raw_id}", None)
                                    if started is None:
                                        started = started_by_id
                                if ws_note:
                                    reasoning_fmt.note_external_thinking(ws_note)
                                    dur_ms = (
                                        max(0, int(round((time.monotonic() - started) * 1000)))
                                        if isinstance(started, float)
                                        else None
                                    )
                                    yield ReasoningDelta(text=ws_note, duration_ms=dur_ms)
                            elif itype == "message":
                                content_arr = item.get("content")
                                if isinstance(content_arr, list):
                                    full_msg = "".join(
                                        str(p.get("text") or "")
                                        for p in content_arr
                                        if isinstance(p, dict) and p.get("type") in ("output_text", "text")
                                    )
                                    if full_msg and full_msg.startswith(streamed_text):
                                        tail = full_msg[len(streamed_text):]
                                        if tail:
                                            reasoning_fmt.reset_segment()
                                            streamed_text += tail
                                            yield ContentDelta(text=tail)

                        elif etype in ("response.completed", "response.incomplete"):
                            resp_obj = ev.get("response") if isinstance(ev.get("response"), dict) else {}
                            u = resp_obj.get("usage")
                            if isinstance(u, dict) and u:
                                _accumulate_usage(usage_acc, u)
                                had_any_usage = True
                                from ..context import record_stream_usage_snapshot
                                total_tok = usage_acc["prompt_tokens"] + usage_acc["completion_tokens"]
                                if total_tok > 0 or usage_acc["cached_tokens"] > 0:
                                    record_stream_usage_snapshot(
                                        "openai",
                                        {
                                            "prompt_tokens": usage_acc["prompt_tokens"],
                                            "completion_tokens": usage_acc["completion_tokens"],
                                            "total_tokens": total_tok,
                                            "prompt_tokens_details": {"cached_tokens": usage_acc["cached_tokens"]},
                                        },
                                    )
                            if etype == "response.incomplete":
                                last_finish_reason = "length"

                        elif etype in ("response.failed", "error"):
                            err_obj = ev.get("error") if isinstance(ev.get("error"), dict) else (
                                (ev.get("response") or {}).get("error")
                                if isinstance(ev.get("response"), dict)
                                else ev
                            )
                            raise RuntimeError(
                                f"OpenAI Responses API error: {json.dumps(err_obj, ensure_ascii=False)[:500]}"
                            )

                # Flush any remaining function calls not yet emitted
                for key in tool_order:
                    comp = _emit_complete(key)
                    if comp is not None:
                        hop_had_fn_call = True
                        had_function_call = True
                        yield comp

                # 若模型发出了 client-side video_metadata_call / video_read_call，本地解码回填并续轮
                if pending_video_calls and not hop_had_fn_call and hop < self._max_video_read_hops:
                    working_input.extend(hop_output_items)
                    outputs = await asyncio.gather(
                        *(self._fulfill_video_call(vc, video_registry) for vc in pending_video_calls)
                    )
                    working_input.extend(outputs)
                    continue

                break

        if had_any_usage:
            total_tok = usage_acc["prompt_tokens"] + usage_acc["completion_tokens"]
            yield Usage(
                provider="openai",
                payload={
                    "prompt_tokens": usage_acc["prompt_tokens"],
                    "completion_tokens": usage_acc["completion_tokens"],
                    "total_tokens": total_tok,
                    "prompt_tokens_details": {"cached_tokens": usage_acc["cached_tokens"]},
                },
            )

        yield RoundEnd(finish_reason="tool_calls" if had_function_call else last_finish_reason)

    async def send_completion(
        self,
        req: CoreRequest,
        ctx: RequestContext,
    ) -> Dict[str, Any]:
        """非流式调用（健康检查 / 摘要 / fallback 路径）。"""
        content_parts: List[str] = []
        tool_calls: List[Dict[str, Any]] = []
        finish_reason: Optional[str] = None
        usage: Any = None

        async for ev in self.send_stream(req, ctx):
            if ev.type == "content_delta":
                content_parts.append(ev.text)
            elif ev.type == "tool_call_complete":
                tool_calls.append({
                    "id": ev.id,
                    "type": "function",
                    "function": {
                        "name": ev.name,
                        "arguments": ev.arguments_raw,
                    },
                })
            elif ev.type == "round_end":
                finish_reason = ev.finish_reason
            elif ev.type == "usage":
                usage = ev.payload

        return {
            "content": "".join(content_parts) if content_parts else None,
            "tool_calls": tool_calls if tool_calls else None,
            "finish_reason": finish_reason,
            "usage": usage,
            "model": req.model or self.default_model,
        }


__all__ = [
    "OpenAIResponsesApiClient",
    "ResponsesReasoningFormatter",
    "VideoResolver",
    "build_responses_payload",
    "model_supports_responses_audio",
    "model_supports_responses_video_read",
]
