"""多路复用事件 WebSocket 端点（替代多条长连接 EventSource 占用 HTTP/1.1 连接池）。

复用一条 WS 连接同时订阅：
- `global`：跨会话全局事件（cron_fired / cron_completed / cron_failed / cron_jobs_changed / tasks_changed）
- `session:<sid>`：单会话 sse_manager 增量事件流（含 last_event_id 断线续传与 replay_control）
- `collab:<run_id>`：自主协作运行事件流（含 last_event_id 内存/磁盘续传与实时流式增量）
- `game:<game_id>`：趣味游戏局实时事件流（含 last_event_id 续传与发言流式增量）

协议：
  C→S:
    {"action": "subscribe",   "channel": "global" | "session:<sid>" | "collab:<run_id>" | "game:<game_id>", "last_event_id": 12}
    {"action": "unsubscribe", "channel": "..."}
    {"action": "ping"} / {"action": "pong"}
  S→C:
    {"action": "subscribed",   "channel": "..."}
    {"action": "unsubscribed", "channel": "..."}
    {"action": "event",        "channel": "...", "event": {...}}
    {"action": "ping" | "pong", "ts": ...}
    {"action": "error",        "message": "..."}
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Callable, Dict, Iterable, Optional

logger = logging.getLogger(__name__)

CLIENT_HEARTBEAT_TIMEOUT_SEC = 90.0
SERVER_HEARTBEAT_INTERVAL_SEC = 30.0
SEND_QUEUE_MAXSIZE = 1024
DEFAULT_GLOBAL_ALLOWED_TYPES = (
    "cron_fired",
    "cron_completed",
    "cron_failed",
    "cron_jobs_changed",
    "tasks_changed",
    "daily_token_usage_updated",
)


class EventsWSConnection:
    """单条 `/ws/events` 连接的多路复用分发器。"""

    _next_client_id: int = 1

    def __init__(
        self,
        ws: Any,
        *,
        get_global_bus: Optional[Callable[[], Any]] = None,
        get_sse_manager: Optional[Callable[[], Any]] = None,
        get_collab_manager: Optional[Callable[[], Any]] = None,
        get_game_manager: Optional[Callable[[], Any]] = None,
        global_allowed_types: Iterable[str] = DEFAULT_GLOBAL_ALLOWED_TYPES,
    ) -> None:
        self.ws = ws
        self._get_global_bus = get_global_bus or _default_get_global_bus
        self._get_sse_manager = get_sse_manager or _default_get_sse_manager
        self._get_collab_manager = get_collab_manager or _default_get_collab_manager
        self._get_game_manager = get_game_manager or _default_get_game_manager
        self._global_allowed_types = tuple(global_allowed_types)

        EventsWSConnection._next_client_id += 1
        self.client_id = f"wsev-{EventsWSConnection._next_client_id}-{int(time.time() % 1e6)}"

        self._send_queue: asyncio.Queue[Optional[Dict[str, Any]]] = asyncio.Queue(
            maxsize=SEND_QUEUE_MAXSIZE
        )
        self._sub_tasks: Dict[str, asyncio.Task] = {}
        self._closed = False
        self._last_client_msg_at = time.time()

    async def run(self) -> None:
        reader = asyncio.create_task(self._reader_loop(), name=f"{self.client_id}:read")
        writer = asyncio.create_task(self._writer_loop(), name=f"{self.client_id}:write")
        heartbeat = asyncio.create_task(self._heartbeat_loop(), name=f"{self.client_id}:hb")
        tasks = [reader, writer, heartbeat]
        try:
            _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for t in pending:
                t.cancel()
            for t in pending:
                try:
                    await t
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass
        finally:
            await self._cleanup()

    async def _reader_loop(self) -> None:
        try:
            while not self._closed:
                raw = await self.ws.receive_text()
                self._last_client_msg_at = time.time()
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    await self._enqueue({"action": "error", "message": "invalid json"})
                    continue
                if not isinstance(msg, dict):
                    await self._enqueue({"action": "error", "message": "invalid message"})
                    continue
                await self._handle_client_message(msg)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            logger.debug("WS-events[%s]: reader exited", self.client_id, exc_info=True)

    async def _writer_loop(self) -> None:
        try:
            while not self._closed:
                payload = await self._send_queue.get()
                if payload is None:
                    return
                try:
                    await self.ws.send_json(payload)
                except Exception:  # noqa: BLE001
                    logger.debug("WS-events[%s]: send_json failed", self.client_id, exc_info=True)
                    return
        except asyncio.CancelledError:
            raise

    async def _heartbeat_loop(self) -> None:
        try:
            while not self._closed:
                await asyncio.sleep(SERVER_HEARTBEAT_INTERVAL_SEC)
                if (time.time() - self._last_client_msg_at) > CLIENT_HEARTBEAT_TIMEOUT_SEC:
                    logger.info("WS-events[%s]: client heartbeat timeout", self.client_id)
                    return
                await self._enqueue({"action": "ping", "ts": time.time()})
        except asyncio.CancelledError:
            raise

    async def _handle_client_message(self, msg: Dict[str, Any]) -> None:
        action = msg.get("action")
        if action == "subscribe":
            channel = msg.get("channel")
            if not isinstance(channel, str) or not channel:
                await self._enqueue({"action": "error", "message": "subscribe: channel required"})
                return
            await self._subscribe(channel, msg.get("last_event_id"))
        elif action == "unsubscribe":
            channel = msg.get("channel")
            if isinstance(channel, str) and channel:
                await self._unsubscribe(channel)
        elif action == "ping":
            await self._enqueue({"action": "pong", "ts": time.time()})
        elif action == "pong":
            pass
        else:
            await self._enqueue({"action": "error", "message": f"unknown action: {action!r}"})

    async def _subscribe(self, channel: str, last_event_id: Any = None) -> None:
        if channel in self._sub_tasks:
            await self._enqueue({"action": "subscribed", "channel": channel, "note": "already"})
            return

        if channel == "global":
            bus = self._get_global_bus()
            if bus is None:
                await self._enqueue({"action": "error", "message": "EventBus not initialized"})
                return

            queue: asyncio.Queue[Dict[str, Any]] = asyncio.Queue(maxsize=200)

            async def _on_event(event: Any) -> None:
                try:
                    queue.put_nowait({
                        "event_id": event.event_id,
                        "type": event.type,
                        "trace_id": getattr(event, "trace_id", None),
                        "session_id": getattr(event, "session_id", None),
                        "agent_id": getattr(event, "agent_id", None),
                        "payload": getattr(event, "payload", None),
                        "ts": getattr(event, "ts", None),
                    })
                except asyncio.QueueFull:
                    pass

            unsubs = [bus.subscribe(ev_type, _on_event) for ev_type in self._global_allowed_types]

            async def _pump_global() -> None:
                try:
                    await self._enqueue({
                        "action": "event",
                        "channel": "global",
                        "event": {"event_id": 0, "type": "hello", "ts": time.time()},
                    })
                    while True:
                        ev = await queue.get()
                        await self._enqueue({"action": "event", "channel": "global", "event": ev})
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001
                    logger.exception("WS-events[%s]: global pump crashed", self.client_id)
                finally:
                    for un in unsubs:
                        try:
                            un()
                        except Exception:
                            pass
                    if self._sub_tasks.get("global") is asyncio.current_task():
                        self._sub_tasks.pop("global", None)

            self._sub_tasks["global"] = asyncio.create_task(
                _pump_global(), name=f"{self.client_id}:sub:global"
            )
            await self._enqueue({"action": "subscribed", "channel": "global"})
            return

        if channel.startswith("session:"):
            sid = channel[len("session:"):].strip()
            if not sid:
                await self._enqueue({"action": "error", "message": "session channel requires session id"})
                return

            leid: Optional[int] = None
            if isinstance(last_event_id, (int, float)) and not isinstance(last_event_id, bool):
                leid = int(last_event_id)

            sse_mgr = self._get_sse_manager()

            async def _pump_session() -> None:
                try:
                    async for event in sse_mgr.subscribe(
                        sid,
                        last_event_id=leid,
                        include_replay_control=True,
                    ):
                        await self._enqueue({
                            "action": "event",
                            "channel": channel,
                            "event": event,
                        })
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001
                    logger.exception("WS-events[%s]: session pump crashed channel=%s", self.client_id, channel)
                finally:
                    if self._sub_tasks.get(channel) is asyncio.current_task():
                        self._sub_tasks.pop(channel, None)

            self._sub_tasks[channel] = asyncio.create_task(
                _pump_session(), name=f"{self.client_id}:sub:{channel}"
            )
            await self._enqueue({"action": "subscribed", "channel": channel})
            return

        if channel.startswith("collab:"):
            run_id = channel[len("collab:"):].strip()
            if not run_id:
                await self._enqueue({"action": "error", "message": "collab channel requires run id"})
                return

            leid_c: Optional[int] = None
            if isinstance(last_event_id, (int, float)) and not isinstance(last_event_id, bool):
                leid_c = int(last_event_id)

            collab_mgr = self._get_collab_manager()
            runtime = collab_mgr.get_run(run_id) if collab_mgr is not None else None
            if runtime is None:
                await self._enqueue({"action": "error", "message": f"collab run not found: {run_id}"})
                return

            async def _pump_collab() -> None:
                try:
                    async for event in runtime.subscribe_events(last_event_id=leid_c):
                        await self._enqueue({
                            "action": "event",
                            "channel": channel,
                            "event": event,
                        })
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001
                    logger.exception("WS-events[%s]: collab pump crashed channel=%s", self.client_id, channel)
                finally:
                    if self._sub_tasks.get(channel) is asyncio.current_task():
                        self._sub_tasks.pop(channel, None)

            self._sub_tasks[channel] = asyncio.create_task(
                _pump_collab(), name=f"{self.client_id}:sub:{channel}"
            )
            await self._enqueue({"action": "subscribed", "channel": channel})
            return

        if channel.startswith("game:"):
            game_id = channel[len("game:"):].strip()
            if not game_id:
                await self._enqueue({"action": "error", "message": "game channel requires game id"})
                return

            leid_g: Optional[int] = None
            if isinstance(last_event_id, (int, float)) and not isinstance(last_event_id, bool):
                leid_g = int(last_event_id)

            game_mgr = self._get_game_manager()
            game_rt = game_mgr.get_game(game_id) if game_mgr is not None else None
            if game_rt is None:
                await self._enqueue({"action": "error", "message": f"game not found: {game_id}"})
                return

            async def _pump_game() -> None:
                try:
                    async for event in game_rt.subscribe_events(last_event_id=leid_g):
                        await self._enqueue({
                            "action": "event",
                            "channel": channel,
                            "event": event,
                        })
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001
                    logger.exception("WS-events[%s]: game pump crashed channel=%s", self.client_id, channel)
                finally:
                    if self._sub_tasks.get(channel) is asyncio.current_task():
                        self._sub_tasks.pop(channel, None)

            self._sub_tasks[channel] = asyncio.create_task(
                _pump_game(), name=f"{self.client_id}:sub:{channel}"
            )
            await self._enqueue({"action": "subscribed", "channel": channel})
            return

        await self._enqueue({"action": "error", "message": f"unsupported channel: {channel}"})

    async def _unsubscribe(self, channel: str) -> None:
        task = self._sub_tasks.pop(channel, None)
        if task is not None:
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        await self._enqueue({"action": "unsubscribed", "channel": channel})

    async def _enqueue(self, payload: Dict[str, Any]) -> None:
        if self._closed:
            return
        try:
            self._send_queue.put_nowait(payload)
        except asyncio.QueueFull:
            logger.warning("WS-events[%s]: send queue full, drop action=%s", self.client_id, payload.get("action"))

    async def _cleanup(self) -> None:
        if self._closed:
            return
        self._closed = True
        for task in list(self._sub_tasks.values()):
            task.cancel()
        for task in list(self._sub_tasks.values()):
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self._sub_tasks.clear()
        try:
            self._send_queue.put_nowait(None)
        except asyncio.QueueFull:
            pass
        try:
            await self.ws.close()
        except Exception:  # noqa: BLE001
            pass


def _default_get_global_bus() -> Any:
    from liuruyan.buses import get_event_bus
    return get_event_bus()


def _default_get_sse_manager() -> Any:
    from backend.sse_manager import get_sse_manager
    return get_sse_manager()


def _default_get_collab_manager() -> Any:
    from backend.collab_runtime.manager import get_collab_run_manager
    return get_collab_run_manager()


def _default_get_game_manager() -> Any:
    from backend.game_runtime.manager import get_game_run_manager
    return get_game_run_manager()


async def serve_events_websocket(
    ws: Any,
    *,
    get_global_bus: Optional[Callable[[], Any]] = None,
    get_sse_manager: Optional[Callable[[], Any]] = None,
    get_collab_manager: Optional[Callable[[], Any]] = None,
    get_game_manager: Optional[Callable[[], Any]] = None,
    global_allowed_types: Iterable[str] = DEFAULT_GLOBAL_ALLOWED_TYPES,
) -> None:
    conn = EventsWSConnection(
        ws,
        get_global_bus=get_global_bus,
        get_sse_manager=get_sse_manager,
        get_collab_manager=get_collab_manager,
        get_game_manager=get_game_manager,
        global_allowed_types=global_allowed_types,
    )
    await conn.run()
