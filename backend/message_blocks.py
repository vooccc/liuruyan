"""消息段落 / Anthropic Content Blocks 双向转换与会话分页组装（纯 CPU 逻辑）。

从 ``backend/main.py`` 拆出，供 ``/sessions/{id}`` 与 ``/chat`` 共用，零 FastAPI 依赖。
"""
from __future__ import annotations

import json
from typing import Any, Dict, List, Optional

from backend.runtime_segments import (
    normalize_session_segments as _normalize_session_segments,
)


def _extract_message_segments(role: str, content: str) -> List[Dict]:
    if role != "assistant":
        return _normalize_session_segments(None, content)

    if not content:
        return []

    try:
        parsed = json.loads(content)
        depth = 0
        while (
            depth < 3
            and isinstance(parsed, dict)
            and isinstance(parsed.get("content"), str)
            and parsed["content"].strip().startswith("{")
        ):
            try:
                inner = json.loads(parsed["content"])
            except Exception:
                break
            if isinstance(inner, dict):
                parsed = inner
                depth += 1
            else:
                break

        if isinstance(parsed, dict):
            agent_id = None
            raw_segments = parsed.get("segments")
            if isinstance(raw_segments, list):
                for segment in raw_segments:
                    if isinstance(segment, dict) and segment.get("agent_id"):
                        agent_id = segment.get("agent_id")
                        break
                return _normalize_session_segments(raw_segments, parsed.get("content", "") or "", agent_id)

            if isinstance(parsed.get("content"), str):
                return _normalize_session_segments(None, parsed["content"])
    except Exception:
        pass

    return _normalize_session_segments(None, content)


def _segments_to_anthropic_blocks(segments: List[Dict]) -> Dict[str, Any]:
    """从 segments 数组转成 Anthropic Messages API 格式的 content blocks（保留交错顺序）。"""
    assistant_blocks: List[Dict[str, Any]] = []
    tool_results: List[Dict[str, Any]] = []
    image_user_messages: List[Dict[str, Any]] = []
    tool_exec_meta: Dict[str, Dict[str, Any]] = {}

    for seg in segments or []:
        if not isinstance(seg, dict):
            continue
        stype = seg.get("type")
        if stype == "thinking":
            thinking_text = seg.get("content", "") or ""
            if thinking_text:
                assistant_blocks.append({
                    "type": "thinking",
                    "thinking": thinking_text,
                })
        elif stype == "text":
            text = seg.get("content", "") or ""
            if text:
                assistant_blocks.append({
                    "type": "text",
                    "text": text,
                })
        elif stype == "tool_call":
            args = seg.get("input")
            if args is None:
                args = seg.get("arguments")
            if isinstance(args, str):
                try:
                    args = json.loads(args) if args.strip() else {}
                except (json.JSONDecodeError, ValueError):
                    args = {}
            elif not isinstance(args, dict):
                args = {}
            tc_id = seg.get("tool_use_id") or seg.get("id") or ""
            tool_block: Dict[str, Any] = {
                "type": "tool_use",
                "id": tc_id,
                "name": seg.get("tool_name") or seg.get("name") or "",
                "input": args,
            }
            thought_sig = seg.get("thought_signature") or seg.get("thoughtSignature")
            if thought_sig:
                tool_block["thought_signature"] = thought_sig
            assistant_blocks.append(tool_block)
            if tc_id:
                meta_bucket = tool_exec_meta.setdefault(str(tc_id), {})
                for mk in ("concurrency_class", "stage_index", "stage_mode", "stage_size"):
                    mv = seg.get(mk)
                    if mv is not None:
                        meta_bucket[mk] = mv
        elif stype == "tool_result":
            tc_id = seg.get("tool_use_id") or ""
            cb = seg.get("content_blocks")
            if isinstance(cb, list) and cb:
                tool_results.append({
                    "type": "tool_result",
                    "tool_use_id": tc_id,
                    "content": cb,
                })
            else:
                result = seg.get("result")
                if result is None:
                    result = seg.get("content", "") or ""
                if not isinstance(result, str):
                    result = json.dumps(result, ensure_ascii=False)
                tool_results.append({
                    "type": "tool_result",
                    "tool_use_id": tc_id,
                    "content": result,
                })
            if tc_id:
                meta_bucket = tool_exec_meta.setdefault(str(tc_id), {})
                for mk in ("concurrency_class", "stage_index", "stage_mode", "stage_size", "duration_ms", "is_error"):
                    mv = seg.get(mk)
                    if mv is not None:
                        meta_bucket[mk] = mv
        elif stype == "tool_image_attachment":
            cb = seg.get("content_blocks")
            if isinstance(cb, list) and cb:
                image_user_messages.append({
                    "content_blocks": cb,
                    "tool_use_ids": list(seg.get("tool_use_ids") or []),
                    "tool_names": list(seg.get("tool_names") or []),
                })

    cleaned_meta = {tid: m for tid, m in tool_exec_meta.items() if m}
    return {
        "assistant_blocks": assistant_blocks,
        "tool_results": tool_results,
        "image_user_messages": image_user_messages,
        "tool_exec_meta": cleaned_meta,
    }


def _hydrate_segments_tool_exec_meta(
    segments: List[Dict[str, Any]],
    tool_exec_meta: Any,
) -> None:
    """把持久化在消息外层的 tool_exec_meta 回填到 segments；旧历史无此字段时由后端注册表权威兜底。"""
    if not segments:
        return
    meta_map = tool_exec_meta if isinstance(tool_exec_meta, dict) else {}

    from backend.tools.builtin.clean_registry import (
        is_tool_result_error,
        plan_tool_stages,
        registry as _global_tool_registry,
    )

    for seg in segments:
        if not isinstance(seg, dict):
            continue
        stype = seg.get("type")
        tid = seg.get("tool_use_id")
        if stype == "tool_call" and tid:
            entry = meta_map.get(str(tid))
            if isinstance(entry, dict):
                for mk in ("concurrency_class", "stage_index", "stage_mode", "stage_size", "duration_ms", "is_error"):
                    if entry.get(mk) is not None:
                        seg[mk] = entry[mk]
        elif stype == "tool_result":
            entry = meta_map.get(str(tid)) if tid else None
            if isinstance(entry, dict):
                for mk in ("duration_ms", "is_error", "concurrency_class", "stage_index", "stage_mode", "stage_size"):
                    if entry.get(mk) is not None:
                        seg[mk] = entry[mk]
            if seg.get("is_error") is None and is_tool_result_error(seg.get("content")):
                seg["is_error"] = True

    idx = 0
    n = len(segments)
    while idx < n:
        if isinstance(segments[idx], dict) and segments[idx].get("type") == "tool_call":
            run_end = idx
            while run_end < n and isinstance(segments[run_end], dict) and segments[run_end].get("type") == "tool_call":
                run_end += 1
            run = segments[idx:run_end]
            needs_plan = any(
                seg.get("stage_mode") is None or seg.get("concurrency_class") is None
                for seg in run
            )
            if needs_plan:
                stages = plan_tool_stages(
                    [{"name": seg.get("tool_name") or seg.get("name") or ""} for seg in run],
                    _global_tool_registry.get_concurrency_class,
                )
                cursor = 0
                for stage in stages:
                    stage_size = len(stage["calls"])
                    for _ in stage["calls"]:
                        seg = run[cursor]
                        seg.setdefault("concurrency_class", stage["concurrency_class"])
                        seg.setdefault("stage_index", stage["stage_index"])
                        seg.setdefault("stage_mode", stage["stage_mode"])
                        seg.setdefault("stage_size", stage_size)
                        cursor += 1
            idx = run_end
        else:
            idx += 1


def _anthropic_blocks_to_segments(
    content: Any,
    agent_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """从 Anthropic content blocks 数组反向重建 segments（前端展示用）。"""
    if isinstance(content, str):
        if not content:
            return []
        return [{"id": 0, "type": "text", "content": content, "agent_id": agent_id}]

    if not isinstance(content, list):
        return []

    out: List[Dict[str, Any]] = []
    for src_idx, block in enumerate(content):
        if not isinstance(block, dict):
            continue
        btype = block.get("type")
        if btype == "thinking":
            text = block.get("thinking", "") or ""
            if text:
                out.append({
                    "id": len(out),
                    "type": "thinking",
                    "content": text,
                    "agent_id": agent_id,
                    "block_index": src_idx,
                })
        elif btype == "text":
            text = block.get("text", "") or ""
            if text:
                out.append({
                    "id": len(out),
                    "type": "text",
                    "content": text,
                    "agent_id": agent_id,
                    "block_index": src_idx,
                })
        elif btype == "tool_use":
            tc_input = block.get("input", {}) or {}
            name = block.get("name", "") or ""
            tc_id = block.get("id", "") or ""
            out.append({
                "id": len(out),
                "type": "tool_call",
                "tool_name": name,
                "name": name,
                "tool_use_id": tc_id,
                "arguments": tc_input,
                "agent_id": agent_id,
                "block_index": src_idx,
            })
        elif btype == "tool_result":
            tcid = block.get("tool_use_id", "") or ""
            tr_content = block.get("content", "") or ""
            if isinstance(tr_content, list):
                tr_content = "\n".join(
                    b.get("text", "") for b in tr_content
                    if isinstance(b, dict) and b.get("type") == "text"
                )
            out.append({
                "id": len(out),
                "type": "tool_result",
                "tool_use_id": tcid,
                "content": tr_content,
                "agent_id": agent_id,
                "block_index": src_idx,
            })

    return out


def _is_v3_tool_result_user_entry(entry: Dict[str, Any]) -> bool:
    """判定是否为紧跟 assistant(tool_use) 的 v3 user(tool_result) 折叠行。"""
    return (
        entry.get("role") == "user"
        and isinstance(entry.get("content"), list)
        and any(
            isinstance(b, dict) and b.get("type") == "tool_result"
            for b in entry["content"]
        )
    )


def _build_session_response_messages(history: List[Dict], updated_at: str) -> List[Dict]:
    """将 Session.conversation_history 组装为前端 get_session 所需的 messages payload（纯 CPU 转换，适合在线程中执行）。"""
    messages: List[Dict] = []
    i = 0
    while i < len(history):
        msg = history[i]
        role = msg.get("role")
        content = msg.get("content", "")

        if role == "assistant" and isinstance(content, list):
            agent_id_for_msg = msg.get("agent_id")
            segments = _anthropic_blocks_to_segments(content, agent_id=agent_id_for_msg)
            if i + 1 < len(history):
                nxt = history[i + 1]
                if (
                    nxt.get("role") == "user"
                    and isinstance(nxt.get("content"), list)
                    and any(
                        isinstance(b, dict) and b.get("type") == "tool_result"
                        for b in nxt["content"]
                    )
                ):
                    tr_segments = _anthropic_blocks_to_segments(
                        nxt["content"], agent_id=agent_id_for_msg
                    )
                    for ts in tr_segments:
                        if ts.get("type") == "tool_result":
                            ts["id"] = len(segments)
                            segments.append(ts)
                    i += 1
            _hydrate_segments_tool_exec_meta(segments, msg.get("tool_exec_meta"))
            message_dict = {
                "role": "assistant",
                "content": "",
                "timestamp": msg.get("timestamp", updated_at),
                "segments": segments,
            }
            client_id = msg.get("client_id")
            if client_id:
                message_dict["client_id"] = client_id
            message_seq = msg.get("message_seq")
            if isinstance(message_seq, int) and message_seq > 0:
                message_dict["message_seq"] = message_seq
            history_revision = msg.get("history_revision")
            if isinstance(history_revision, int) and history_revision > 0:
                message_dict["history_revision"] = history_revision
            parallel_group_id = msg.get("parallel_group_id")
            if parallel_group_id:
                message_dict["parallel_group_id"] = parallel_group_id
            lane_agent_id = msg.get("lane_agent_id")
            if lane_agent_id:
                message_dict["lane_agent_id"] = lane_agent_id
            credits_used = msg.get("credits_used")
            if credits_used is not None:
                message_dict["credits_used"] = credits_used
            model = msg.get("model")
            if isinstance(model, str) and model.strip():
                message_dict["model"] = model.strip()
            duration_ms = msg.get("duration_ms")
            if isinstance(duration_ms, int) and not isinstance(duration_ms, bool) and duration_ms >= 0:
                message_dict["duration_ms"] = duration_ms
            messages.append(message_dict)
            i += 1
            continue

        if role == "user" and isinstance(content, list) and any(
            isinstance(b, dict) and b.get("type") == "tool_result" for b in content
        ):
            i += 1
            continue

        message_dict = {
            "role": role,
            "content": content if isinstance(content, str) else "",
            "timestamp": msg.get("timestamp", updated_at),
            "segments": _extract_message_segments(role, content if isinstance(content, str) else ""),
        }
        client_id = msg.get("client_id")
        if client_id:
            message_dict["client_id"] = client_id
        message_seq = msg.get("message_seq")
        if isinstance(message_seq, int) and message_seq > 0:
            message_dict["message_seq"] = message_seq
        history_revision = msg.get("history_revision")
        if isinstance(history_revision, int) and history_revision > 0:
            message_dict["history_revision"] = history_revision
        parallel_group_id = msg.get("parallel_group_id")
        if parallel_group_id:
            message_dict["parallel_group_id"] = parallel_group_id
        lane_agent_id = msg.get("lane_agent_id")
        if lane_agent_id:
            message_dict["lane_agent_id"] = lane_agent_id
        messages.append(message_dict)
        i += 1
    return messages


def _index_session_message_spans(history: List[Dict]) -> List[tuple[int, int]]:
    """O(N) 扫描每条组装后前端消息对应的 raw history [start, end) 区间。"""
    spans: List[tuple[int, int]] = []
    i = 0
    n = len(history)
    while i < n:
        msg = history[i]
        role = msg.get("role")
        content = msg.get("content", "")
        if role == "assistant" and isinstance(content, list):
            if i + 1 < n and _is_v3_tool_result_user_entry(history[i + 1]):
                spans.append((i, i + 2))
                i += 2
            else:
                spans.append((i, i + 1))
                i += 1
            continue
        if _is_v3_tool_result_user_entry(msg):
            i += 1
            continue
        spans.append((i, i + 1))
        i += 1
    return spans


def _build_session_response_payload(
    history: List[Dict],
    session_meta: Dict[str, Any],
    *,
    limit: Optional[int] = None,
    before_index: Optional[int] = None,
) -> bytes:
    """在工作线程组装并序列化 /sessions/{id} 响应，支持尾部游标分页（limit / before_index）。"""
    updated_at = session_meta.get("updatedAt", "")
    if limit is None and before_index is None:
        messages = _build_session_response_messages(history, updated_at)
        total_messages = len(messages)
        start_idx = 0
    else:
        spans = _index_session_message_spans(history)
        total_messages = len(spans)
        end_idx = (
            total_messages
            if before_index is None
            else max(0, min(before_index, total_messages))
        )
        effective_limit = max(1, min(limit or 30, 500))
        start_idx = max(0, end_idx - effective_limit)
        if start_idx < end_idx:
            raw_start = spans[start_idx][0]
            raw_end = spans[end_idx - 1][1]
            messages = _build_session_response_messages(history[raw_start:raw_end], updated_at)
        else:
            messages = []

    payload = {
        "session": {
            **session_meta,
            "messages": messages,
            "hasMoreHistory": start_idx > 0,
            "loadedStartIndex": start_idx,
            "totalMessages": total_messages,
        }
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
