"""v2 · H · ParseContext - 单次 stream 解析的上下文

参考: docs/architecture_v2/01_master_plan.md § D7

设计原则：
1. ParseContext 是 frozen dataclass — parser 不允许改 ctx，跟
   middlewares.RunContext 同模式。
2. 显式传参，**不**走 ContextVar — parser 是无副作用的纯协议适配层，
   ContextVar 体系归 backend 主循环管。
3. plugins 是字段而非全局注册表 — 同一进程内不同 session/agent 可以
   按需用不同的 plugin 链（registry.get_parser 内部按 provider/model/base_url
   选 plugin 集合后传入）。
"""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Iterator

if TYPE_CHECKING:
    from .protocols import StreamPlugin


# 单次流请求的 task-local 真实用量快照槽（每请求独立 dict，无全局单例污染）：
# parser 在收到原始 SDK usage 帧时立即更新快照，使上层客户端在断流/超时/取消时
# 也能按最新已收到真实用量做幂等结算，而不必吞掉原异常或改变正常流末 Usage 产出顺序。
_stream_usage_slot_var: ContextVar[dict[str, Any] | None] = ContextVar(
    "liuruyan_stream_usage_slot", default=None
)


@contextmanager
def use_stream_usage_slot() -> Iterator[dict[str, Any]]:
    """为单次流消费绑定独立的 task-local usage 快照槽，退出时自动复位。"""
    slot: dict[str, Any] = {"provider": None, "usage": None}
    token = _stream_usage_slot_var.set(slot)
    try:
        yield slot
    finally:
        _stream_usage_slot_var.reset(token)


def record_stream_usage_snapshot(provider: str, usage: Any) -> None:
    """在协议解析阶段把已收到的最新有效真实用量写入当前请求槽（无槽时 no-op）。"""
    if usage is None:
        return
    slot = _stream_usage_slot_var.get()
    if slot is not None:
        slot["provider"] = provider
        slot["usage"] = usage


@dataclass(frozen=True, slots=True)
class ParseContext:
    """parser 跨 chunk 共享的不可变上下文。

    parser 内部累积状态（content / reasoning / tool_calls）放在
    parse_stream 函数的局部变量里，**不**塞进 ctx。

    Fields:
        provider: "openai" | "anthropic" | "openai_compat"
        model: 模型 ID（如 "claude-opus-4-7" / "deepseek-chat" / "astron-code-latest"）
        base_url: vendor endpoint，用于按域名分发讯飞/OpenRouter 等
        plugins: 按声明顺序应用的 IR → IR 插件链；空 tuple 表示不叠加
        metadata: 调用方私有数据（trace_id 等），plugin 可读不可改
    """

    provider: str
    model: str
    base_url: str | None = None
    plugins: tuple["StreamPlugin", ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)


__all__ = [
    "ParseContext",
    "use_stream_usage_slot",
    "record_stream_usage_snapshot",
]
