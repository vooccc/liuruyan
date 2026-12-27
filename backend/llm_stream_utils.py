"""
LLM 上游流 chunk-level idle timeout helper（对齐成熟客户端做法）。

## 为什么有这个文件

原四处 `_chat_stream` / `_chat_one_round`（anthropic_client + llm_client）的
idle timeout 写法是：

    last_heartbeat = time.time()
    async for ev in api_client.send_stream(...):
        if time.time() - last_heartbeat > timeout:
            raise LLMError(...)
        last_heartbeat = time.time()
        ...

这是个 P0 隐疾：判断在 `async for` **循环体内**，只有"下一个 ev 到达后"才能跑到
检查。如果上游 provider 静默挂死（TCP 没断、不发任何 chunk 也不发 EOF），
`async for` 永远 await 在 `__anext__()`，循环体永远进不去，timeout 等于摆设。

### 线上事故 2026-05-13

某 OpenAI 兼容反代（`custom-eeoxlk3ftc` / gpt-5.5）在 tool_result 喂回去后
返回 `pre_consume_token_quota_failed` 业务错误，但**不 close stream**：
1. `LLMClient._chat_one_round` 的 `async for ev` 永远 await
2. → `pump_agent` 永不 put `AGENT_SENTINEL` 到 merged_queue
3. → `backend/main.py::chat()` generator 的 `merged_queue.get()` 永远 hang
4. → SSE 永远不 yield `[DONE]`
5. → 前端 `chat.ts::sendMessage` 的 `reader.read()` 永远 done=false
6. → assistant message `isStreaming: true` 永不翻 false
7. → **聊天框光标一直闪，但其实会话已经断了**

## 正确写法（对齐标准流式客户端与 OpenAI SDK 抽象层）

把每次 `__anext__` 用 `asyncio.wait_for` 包起来，timeout 真正落在等待 chunk 的
那个 await 上：

    async for chunk in iter_stream_with_idle_timeout(source, idle_timeout):
        ...

参考实现：`backend/subagent/engine.py::_iter_chunks_with_idle`（subagent 路径
更复杂，要区分首包/工具间/常规三种 idle policy；本 helper 是 chat 主路径的
简化版——所有 chunk 一视同仁套 idle timeout）。
"""
from __future__ import annotations

import asyncio
import logging
import os
from typing import Any, AsyncIterator, Awaitable, Callable, Optional, TypeVar

from .anthropic_client import LLMError, LLMErrorCode

logger = logging.getLogger(__name__)

T = TypeVar("T")

DEFAULT_MAX_OUTPUT_TOKENS = 32768
DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS = 600.0

# 持有在途结算 Task 的强引用，防止超时回退后被 GC 回收导致半途终止；完成后自动移除。
_PENDING_SETTLEMENT_TASKS: set[asyncio.Task[Any]] = set()


def _finalize_settlement_task(task: asyncio.Task[Any]) -> None:
    _PENDING_SETTLEMENT_TASKS.discard(task)
    if not task.cancelled():
        exc = task.exception()
        if exc is not None:
            logger.debug("[llm_stream_utils] usage settlement task failed: %s", exc)


class UsageSettler:
    """单次 LLM 请求/轮次的幂等防取消记账结算器。

    - 每次请求最多创建一个结算 Task，保证同一次结算只执行一次（绝不因取消重跑导致会话重复累计）。
    - 通过 `asyncio.shield` 保护已启动的结算任务：即使外层请求在等待会话锁或 IO 线程返回时被
      `task.cancel()`，已开始的结算仍能完整跑完会话与全局账本落盘。
    - 收到 `CancelledError` 时有界等待同一个结算 Task 完成，随后原样重新抛出 `CancelledError`。
    """

    def __init__(self, *, cancel_wait_timeout: float = 2.0) -> None:
        self._task: Optional[asyncio.Task[Any]] = None
        self._cancel_wait_timeout = cancel_wait_timeout

    @property
    def started(self) -> bool:
        return self._task is not None

    def _ensure_task(self, coro_factory: Callable[[], Awaitable[Any]]) -> asyncio.Task[Any]:
        if self._task is None:
            task = asyncio.create_task(coro_factory())
            _PENDING_SETTLEMENT_TASKS.add(task)
            task.add_done_callback(_finalize_settlement_task)
            self._task = task
        return self._task

    async def settle(self, coro_factory: Callable[[], Awaitable[Any]]) -> None:
        """正常路径结算：启动受 shield 保护的单次结算任务；取消时有界等待同一任务完成再重抛。"""
        task = self._ensure_task(coro_factory)
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            await self._await_existing_bounded(task)
            raise

    async def settle_on_abort(
        self,
        coro_factory: Optional[Callable[[], Awaitable[Any]]] = None,
    ) -> None:
        """异常/取消补偿入口：已启动结算则只等同一任务不重跑；未启动且有有效用量则启动唯一一次补偿。"""
        task = self._task
        if task is None:
            if coro_factory is None:
                return
            task = self._ensure_task(coro_factory)
        await self._await_existing_bounded(task)

    async def _await_existing_bounded(self, task: asyncio.Task[Any]) -> None:
        if task.done():
            return
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=self._cancel_wait_timeout)
        except BaseException as exc:
            logger.debug("[llm_stream_utils] bounded wait for usage settlement ended early: %s", exc)


async def settle_interrupted_usage(coro: Awaitable[Any], *, timeout: float = 2.0) -> None:
    """在流中断/超时/取消时对已收到的真实用量执行受 shield 保护的有界等待落账，绝不掩盖原异常或取消信号。"""
    settler = UsageSettler(cancel_wait_timeout=timeout)
    await settler.settle_on_abort(lambda: coro)


def get_effective_stream_idle_timeout(provider: str = "openai") -> float:
    prefix = provider.upper()
    for env_name in (f"{prefix}_STREAM_IDLE_TIMEOUT_MS", "LLM_STREAM_IDLE_TIMEOUT_MS"):
        raw = os.getenv(env_name)
        if raw:
            try:
                return max(1000, int(raw)) / 1000.0
            except ValueError:
                continue
    return DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS


def get_effective_max_output_tokens(provider: str = "openai") -> int:
    prefix = provider.upper()
    for env_name in (f"{prefix}_MAX_OUTPUT_TOKENS", "LLM_MAX_OUTPUT_TOKENS"):
        raw = os.getenv(env_name)
        if raw:
            try:
                return max(1, int(raw))
            except ValueError:
                continue
    return DEFAULT_MAX_OUTPUT_TOKENS


async def iter_stream_with_idle_timeout(
    source: AsyncIterator[T],
    idle_timeout: float,
    *,
    label: str = "stream",
) -> AsyncIterator[T]:
    """
    把任意 async iterator 套 chunk-level idle timeout。

    每次取下一个 chunk 用 `asyncio.wait_for(idle_timeout)` 包住；超时则抛
    `LLMError(NETWORK_ERROR, retryable=True)`，跟原四处老写法对外契约对齐
    （`_is_retryable_llm_error` 会识别这种错误进行内层重试 / 外层 fallback）。

    Semantics：
    - `idle_timeout <= 0`：禁用 timeout，等价于直接 `async for`（debug /
      单元测试可用）
    - **首个 chunk 等待也走同样 timeout** —— 跟 subagent engine 不同：那边有
      总 timeout 单独管首包，本路径没有总 timeout 概念，把首包也纳入 idle
      = TTFB 上限，等同于"等了 idle_timeout 秒还没动静就放弃"。默认 180s
      （`OPENAI_STREAM_IDLE_TIMEOUT_MS` / `runtime_budget.json`）对所有正
      常模型 TTFB 都足够；超出说明 provider 有问题，该放弃就放弃。

    Args:
        source: 上游 async iterator（典型：`api_client.send_stream(...)`）
        idle_timeout: 秒，<=0 禁用
        label: 错误消息里带上的标识（"openai" / "anthropic" / "anthropic_tools"
            等），方便日志区分是哪条路径挂了

    Raises:
        LLMError(NETWORK_ERROR, retryable=True): chunk 间隔超 idle_timeout
        其他异常: 透传 source 抛的异常（不吞）
    """
    if idle_timeout <= 0:
        async for item in source:
            yield item
        return

    iterator = source.__aiter__()
    while True:
        try:
            chunk = await asyncio.wait_for(iterator.__anext__(), timeout=idle_timeout)
        except StopAsyncIteration:
            return
        except asyncio.TimeoutError as exc:
            raise LLMError(
                f"Stream idle timeout: no data for {int(idle_timeout)}s ({label})",
                LLMErrorCode.NETWORK_ERROR,
                retryable=True,
            ) from exc
        yield chunk
