"""Anthropic messages 尾部 prompt cache 断点 plugin。

Why:
    Anthropic prompt cache 是显式断点制，前缀顺序为 `tools -> system -> messages`。
    此前只有 `AnthropicCachePlugin`（system）和 `AnthropicToolsCachePlugin`（tools[-1]），
    `messages[]` 没有任何 `cache_control` 断点——导致 10~30 轮工具循环里累积的数万至
    十余万历史对话与工具结果每轮都 100% 冷算重计费。

Design:
    - 仅在 `AnthropicCachePlugin` 已激活缓存（`extras["system"]` 为 `list[block]`）时生效。
    - 严守 Anthropic 最多 4 个 `cache_control` 断点硬限制：统计 `tools` + `system` 已用断点数，
      仅在 `used < 4` 时给最后一条非 system 消息的末尾内容块打 1 个 `ephemeral` 断点。
      典型配额：tools(1) + system_static(1) + optional_checkpoint(0~1) + last_message(1) <= 4。
    - O(1) 浅拷贝，不修改上游消息对象。
"""

from __future__ import annotations

import dataclasses
from typing import Any, Dict, List

from ..api_client import CoreRequest, RequestContext

_MAX_ANTHROPIC_CACHE_BREAKPOINTS = 4
_CACHE_CONTROL_EPHEMERAL = {"type": "ephemeral"}


def _count_existing_breakpoints(req: CoreRequest) -> int:
    count = 0
    if req.tools:
        for t in req.tools:
            if isinstance(t, dict) and "cache_control" in t:
                count += 1
    extras_system = req.extras.get("system") if req.extras else None
    if isinstance(extras_system, list):
        for blk in extras_system:
            if isinstance(blk, dict) and "cache_control" in blk:
                count += 1
    for m in req.messages or ():
        if not isinstance(m, dict):
            continue
        if "cache_control" in m:
            count += 1
        content = m.get("content")
        if isinstance(content, list):
            for blk in content:
                if isinstance(blk, dict) and "cache_control" in blk:
                    count += 1
    return count


def _mark_message_with_cache(msg: Dict[str, Any]) -> Dict[str, Any] | None:
    """给单条消息的末尾块打 cache_control（浅拷贝，不改原对象）。无法安全打标时返回 None。"""
    role = msg.get("role")
    if role == "tool":
        if "cache_control" in msg:
            return None
        return {**msg, "cache_control": dict(_CACHE_CONTROL_EPHEMERAL)}

    if role != "user":
        return None

    content = msg.get("content")
    if isinstance(content, str):
        if not content.strip():
            return None
        return {
            **msg,
            "content": [
                {
                    "type": "text",
                    "text": content,
                    "cache_control": dict(_CACHE_CONTROL_EPHEMERAL),
                }
            ],
        }

    if isinstance(content, list) and content:
        # 从后往前找最后一个可挂 cache_control 的内容块（text / tool_result / image）
        for idx in range(len(content) - 1, -1, -1):
            blk = content[idx]
            if not isinstance(blk, dict):
                continue
            ptype = blk.get("type")
            if ptype == "text" and not (blk.get("text") or "").strip():
                continue
            if ptype in ("text", "tool_result", "image"):
                if "cache_control" in blk:
                    return None
                new_content: List[Any] = list(content)
                new_content[idx] = {**blk, "cache_control": dict(_CACHE_CONTROL_EPHEMERAL)}
                return {**msg, "content": new_content}
    return None


class AnthropicMessagesCachePlugin:
    """给 req.messages 末尾的 user/tool 消息挂上 Anthropic prompt cache 断点。"""

    name = "anthropic_messages_cache"

    def transform_request(
        self,
        req: CoreRequest,
        ctx: RequestContext,
    ) -> CoreRequest:
        if not req.messages:
            return req

        extras_system = req.extras.get("system") if req.extras else None
        if not isinstance(extras_system, list) or not extras_system:
            return req

        if _count_existing_breakpoints(req) >= _MAX_ANTHROPIC_CACHE_BREAKPOINTS:
            return req

        # 找到最后一条 user / tool 消息挂上断点（覆盖全部前置对话历史与工具结果）
        target_idx = -1
        for idx in range(len(req.messages) - 1, -1, -1):
            m = req.messages[idx]
            if isinstance(m, dict) and m.get("role") in ("user", "tool"):
                target_idx = idx
                break
        if target_idx < 0:
            return req

        marked = _mark_message_with_cache(req.messages[target_idx])
        if marked is None:
            return req

        new_messages = list(req.messages)
        new_messages[target_idx] = marked
        return dataclasses.replace(req, messages=new_messages)


__all__ = ["AnthropicMessagesCachePlugin"]
