"""实时事件推送路由（/events/global · /sessions/{sid}/events · /ws/events）。

从 ``backend/main.py`` 拆出（Stage 2 路由瘦身），路径与鉴权语义 100% 保持一致。
"""
from __future__ import annotations

import asyncio
import logging
import time

from fastapi import APIRouter, HTTPException, Request, WebSocket
from fastapi.responses import StreamingResponse

from backend.sse_manager import encode_sse_event, get_sse_manager, parse_last_event_id

logger = logging.getLogger(__name__)
router = APIRouter(tags=["events"])

_GLOBAL_SSE_ALLOWED_TYPES = (
    "cron_fired",
    "cron_completed",
    "cron_failed",
    "cron_jobs_changed",
    "tasks_changed",
    "daily_token_usage_updated",
)


@router.get("/events/global")
async def global_events_stream(request: Request):
    """跨 session 全局事件 SSE 长连接（订阅 v2 EventBus 白名单事件）。"""
    from liuruyan.buses import AgentEvent, get_event_bus

    bus = get_event_bus()
    if bus is None:
        raise HTTPException(status_code=503, detail="EventBus not initialized")

    queue: asyncio.Queue = asyncio.Queue(maxsize=200)

    async def _on_event(event: AgentEvent) -> None:
        try:
            queue.put_nowait({
                "event_id": event.event_id,
                "type": event.type,
                "trace_id": event.trace_id,
                "session_id": event.session_id,
                "agent_id": event.agent_id,
                "payload": event.payload,
                "ts": event.ts,
            })
        except asyncio.QueueFull:
            pass

    unsubs = [bus.subscribe(ev_type, _on_event) for ev_type in _GLOBAL_SSE_ALLOWED_TYPES]

    async def generate():
        yield encode_sse_event({"event_id": 0, "type": "hello", "ts": time.time()})
        try:
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=30.0)
                    yield encode_sse_event(event)
                except asyncio.TimeoutError:
                    yield ": heartbeat\n\n"
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.error("[SSE-global] error: %s", exc)
        finally:
            for un in unsubs:
                try:
                    un()
                except Exception:
                    pass

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/sessions/{session_id}/events")
async def session_events_stream(session_id: str, request: Request):
    """per-session SSE 长连接 endpoint（含 Last-Event-ID 断线续传与 replay_control）。"""
    last_event_id = parse_last_event_id(
        request.headers.get("last-event-id"),
        request.query_params.get("last_event_id"),
    )

    sse_manager_local = get_sse_manager()

    async def generate():
        try:
            async for event in sse_manager_local.subscribe(
                session_id,
                last_event_id=last_event_id,
                include_replay_control=True,
            ):
                yield encode_sse_event(event)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.error("[SSE-events] sid=%s error: %s", session_id, exc)

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.websocket("/ws/events")
async def ws_events_endpoint(ws: WebSocket):
    """前端统一多路复用 WebSocket 入口（global / session:<sid> / collab:<run_id>）。"""
    from backend.security_auth import verify_websocket_auth
    from backend.ws_events import serve_events_websocket

    ok, close_code, reason = verify_websocket_auth(ws)
    if not ok:
        await ws.close(code=close_code, reason=reason)
        return

    await ws.accept()
    await serve_events_websocket(ws, global_allowed_types=_GLOBAL_SSE_ALLOWED_TYPES)
