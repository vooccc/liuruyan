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
_TAIL_TAGS = ("<runtime-context>", "<turn-memory>")


def _is_tail_context_block(blk: Any) -> bool:
    if not isinstance(blk, dict) or blk.get("type") != "text":
        return False
    txt = str(blk.get("text") or "").lstrip()
    return any(txt.startswith(tag) for tag in _TAIL_TAGS)


def _split_tail_from_str(content: str) -> tuple[str, str]:
    """若字符串末尾附带 <runtime-context> / <turn-memory>，拆分为 (clean_prefix, tail_suffix)。"""
    earliest = -1
    for tag in _TAIL_TAGS:
        pos = content.find(tag)
        if pos >= 0 and (earliest < 0 or pos < earliest):
            earliest = pos
    if earliest < 0:
        return content, ""
    return content[:earliest].rstrip(), content[earliest:]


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


def _mark_message_with_cache(
    msg: Dict[str, Any],
    *,
    prefer_before_tail: bool = False,
) -> tuple[Dict[str, Any] | None, bool]:
    """给单条消息打 cache_control（浅拷贝，不改原对象）。

    Returns:
        (marked_msg_or_None, had_tail_context_block)
        当 prefer_before_tail=True 且消息包含尾部易变块（<runtime-context>/<turn-memory>）时，
        把断点优先打在最后一个干净内容块上，确保下一轮历史前缀与本轮缓存字节 100% 匹配。
    """
    role = msg.get("role")
    if role == "tool":
        if "cache_control" in msg:
            return None, False
        return {**msg, "cache_control": dict(_CACHE_CONTROL_EPHEMERAL)}, False

    if role != "user":
        return None, False

    content = msg.get("content")
    if isinstance(content, str):
        if not content.strip():
            return None, False
        if prefer_before_tail:
            clean_part, tail_part = _split_tail_from_str(content)
            if tail_part and clean_part:
                return (
                    {
                        **msg,
                        "content": [
                            {
                                "type": "text",
                                "text": clean_part,
                                "cache_control": dict(_CACHE_CONTROL_EPHEMERAL),
                            },
                            {"type": "text", "text": tail_part},
                        ],
                    },
                    True,
                )
            if tail_part and not clean_part:
                return None, True
        return (
            {
                **msg,
                "content": [
                    {
                        "type": "text",
                        "text": content,
                        "cache_control": dict(_CACHE_CONTROL_EPHEMERAL),
                    }
                ],
            },
            False,
        )

    if isinstance(content, list) and content:
        has_tail = any(_is_tail_context_block(blk) for blk in content)
        # 若有尾部易变块且 prefer_before_tail=True，只在前置干净块中找最后一个可打标块
        if prefer_before_tail and has_tail:
            for idx in range(len(content) - 1, -1, -1):
                blk = content[idx]
                if not isinstance(blk, dict) or _is_tail_context_block(blk):
                    continue
                ptype = blk.get("type")
                if ptype == "text" and not (blk.get("text") or "").strip():
                    continue
                if ptype in ("text", "tool_result", "image"):
                    if "cache_control" in blk:
                        return None, True
                    new_content: List[Any] = list(content)
                    new_content[idx] = {**blk, "cache_control": dict(_CACHE_CONTROL_EPHEMERAL)}
                    return {**msg, "content": new_content}, True
            return None, True

        # 普通路径：从后往前找最后一个可挂 cache_control 的内容块（text / tool_result / image）
        for idx in range(len(content) - 1, -1, -1):
            blk = content[idx]
            if not isinstance(blk, dict):
                continue
            ptype = blk.get("type")
            if ptype == "text" and not (blk.get("text") or "").strip():
                continue
            if ptype in ("text", "tool_result", "image"):
                if "cache_control" in blk:
                    return None, has_tail
                new_content = list(content)
                new_content[idx] = {**blk, "cache_control": dict(_CACHE_CONTROL_EPHEMERAL)}
                return {**msg, "content": new_content}, has_tail
    return None, False


class AnthropicMessagesCachePlugin:
    """给 req.messages 末尾的 user/tool 消息挂上 Anthropic prompt cache 断点。

    Phase 0 尾部挂载增强：
    - 当最后一条 user 消息附带 <runtime-context> / <turn-memory> 易变尾部块时，
      把断点精准打在它之前的最后一个干净内容块上（不缓存易变块），确保下轮对话
      字节级命中缓存；
    - 若剩余断点预算 >= 2（总断点严格 <= 4），同时给前一条历史 user/tool 消息补一个
      锚点，保证当轮直接命中上轮缓存前缀（即使经过不带自动 lookback 的反代）。
    """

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

        used = _count_existing_breakpoints(req)
        remaining = _MAX_ANTHROPIC_CACHE_BREAKPOINTS - used
        if remaining <= 0:
            return req

        # 收集所有 user / tool 消息索引
        candidate_indices = [
            idx
            for idx, m in enumerate(req.messages)
            if isinstance(m, dict) and m.get("role") in ("user", "tool")
        ]
        if not candidate_indices:
            return req

        target_idx = candidate_indices[-1]
        marked_target, had_tail = _mark_message_with_cache(
            req.messages[target_idx],
            prefer_before_tail=True,
        )

        new_messages = list(req.messages)
        changed = False

        if marked_target is not None:
            new_messages[target_idx] = marked_target
            remaining -= 1
            changed = True

        # 当最后一条 user 携带易变尾部块时：
        # 1) 若前面还有历史 user/tool 且剩余预算 >= 1，给倒数第二条干净消息补锚点，
        #    保障跨轮直接命中；
        # 2) 若最后一条 user 里全都是尾部块（marked_target is None），则退而把断点打在
        #    倒数第二条历史消息上（仍无历史则兜底打在最后一条消息末尾）。
        if had_tail and remaining > 0 and len(candidate_indices) >= 2:
            prev_idx = candidate_indices[-2]
            marked_prev, _ = _mark_message_with_cache(
                new_messages[prev_idx],
                prefer_before_tail=False,
            )
            if marked_prev is not None:
                new_messages[prev_idx] = marked_prev
                remaining -= 1
                changed = True
        elif had_tail and not changed and remaining > 0:
            fallback_marked, _ = _mark_message_with_cache(
                new_messages[target_idx],
                prefer_before_tail=False,
            )
            if fallback_marked is not None:
                new_messages[target_idx] = fallback_marked
                changed = True

        if not changed:
            return req
        return dataclasses.replace(req, messages=new_messages)


__all__ = ["AnthropicMessagesCachePlugin"]
