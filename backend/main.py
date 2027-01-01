"""
柳如烟智能体 - FastAPI 后端入口（多智能体版）
"""
from fastapi import FastAPI, HTTPException, Body, Request, UploadFile, File, Depends, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, JSONResponse, Response
from pydantic import BaseModel, Field
from typing import Any, Optional, List, Dict
from contextlib import asynccontextmanager
import asyncio
import json
import logging
import os
import time
import uuid
import sys
from pathlib import Path
from datetime import datetime
import re

# 应用入口统一日志配置：root=INFO（uvicorn 默认不给 root 配 handler，否则
# 启动期 info 横幅会被 lastResort 只输出 WARNING+ 吞掉）。basicConfig 幂等，
# 重复 import / 多次调用是 no-op。三方 client 压到 WARNING 避免噪音。
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
for _noisy_logger in ("httpx", "httpcore", "openai", "anthropic"):
    logging.getLogger(_noisy_logger).setLevel(logging.WARNING)

logger = logging.getLogger(__name__)

# 添加项目根到路径，支持 `python backend/main.py` 直接运行
sys.path.insert(0, str(Path(__file__).parent.parent))

# ★ 关键：把 backend/ 本身从 sys.path 里剔除（必须在所有 import 之前！）。
# Python 启动脚本时会把脚本所在目录（backend/）自动放进 sys.path[0]，导致
# 任何 `from mcp import X` 命中我们的 `backend/mcp/` 子包而非第三方 mcp SDK。
# 见：notion server 启动时 `StdioServerParameters` ImportError。
_backend_dir = Path(__file__).parent.resolve().as_posix()
sys.path[:] = [p for p in sys.path if Path(p).resolve().as_posix() != _backend_dir]

# 防御：如果有更早的 import 已经把我们的 backend/mcp/ 错误地缓存为 'mcp'，清掉。
# 触发条件：某个 .pth 文件或 site-packages 钩子在 main.py 之前 import 过 mcp。
_stale_mcp = sys.modules.get("mcp")
if _stale_mcp is not None:
    _mcp_file = getattr(_stale_mcp, "__file__", "") or ""
    if _backend_dir in Path(_mcp_file).resolve().as_posix() if _mcp_file else False:
        # 移除 mcp 及其所有子模块缓存，强制重新 import
        for _k in [k for k in sys.modules if k == "mcp" or k.startswith("mcp.")]:
            sys.modules.pop(_k, None)

# 2026-09-30：Windows 防黑窗。打包版后端是 Tauri sidecar（无控制台），MCP/ACP/
# computer_use 等不带 creationflags 的子进程拉起会各自弹一个黑控制台。必须在
# 任何可能拉子进程的模块 import 之前生效（详见 backend/win_quiet_subprocess.py）。
from backend.win_quiet_subprocess import apply as _apply_win_quiet_subprocess

_apply_win_quiet_subprocess()

# 2027-01-01：Windows ProactorEventLoop accept 容错护栏（CPython gh-93821 兼容补丁）。
# 防止 Python 3.11/3.12 在客户端提前断开触发 WinError 64/10054 时误关监听端口。
from backend.win_proactor_guard import apply as _apply_win_proactor_guard

_apply_win_proactor_guard()

from backend.agent import get_agent, clear_agent_cache
from backend.config import get_config_loader
from backend.memory_manager import get_memory_manager
from backend.agent_config import get_agent_manager
from backend.session import get_session_manager, DEFAULT_EMOTION, DEFAULT_SESSION_BASE_DIR
from backend.orchestrator import (
    get_orchestrator, VALID_SCENE_TYPES, SCENE_TYPE_LABELS,
    BOND_MILESTONES,
    END_RESOLVED, END_CANCELLED, END_TTL_EXPIRED, END_USER_INTERRUPT,
)
from backend.runtime_protocol import (
    build_runtime_transport_event as _build_runtime_transport_event,
    iter_runtime_transport_events_from_payload as _iter_runtime_transport_events_from_payload,
)
from backend.runtime_model_config import (
    _configure_runtime_model,
    _get_current_model,
    _resolve_runtime_model_id,
)
from backend.llm_call_config import (
    resolve_call_model_config,
    ModelResolutionError,
)
from backend.llm_client import use_call_config
from backend.runtime_segments import (
    append_stream_event_segment as _append_stream_event_segment,
    build_session_payload_from_segments as _build_session_payload_from_segments,
    collect_runtime_event as _collect_runtime_event,
    extract_assistant_text as _extract_assistant_text,
    encode_sse as _encode_sse,
    needs_empty_assistant_fallback as _needs_empty_assistant_fallback,
    normalize_session_segments as _normalize_session_segments,
)
from backend.transcript import TranscriptReader
from backend.provider_utils import validate_provider, get_provider_info, get_provider_display_name
from backend.sse_manager import get_sse_manager, encode_sse_event, parse_last_event_id
from backend import paths
# hello from 柳如烟



# 全局 SSE 管理器
sse_manager = get_sse_manager()

# 会话级 /chat 轮次串行锁（防止同一 session_id 并发 POST /chat 交错写坏 transcript 与对话历史）
_CHAT_TURN_LOCKS: Dict[str, asyncio.Lock] = {}
_CHAT_TURN_LOCKS_MAX = 256


def _get_chat_turn_lock(session_id: str) -> asyncio.Lock:
    lk = _CHAT_TURN_LOCKS.get(session_id)
    if lk is None:
        if len(_CHAT_TURN_LOCKS) >= _CHAT_TURN_LOCKS_MAX:
            for sid, existing in list(_CHAT_TURN_LOCKS.items()):
                if not existing.locked():
                    _CHAT_TURN_LOCKS.pop(sid, None)
                    if len(_CHAT_TURN_LOCKS) < _CHAT_TURN_LOCKS_MAX:
                        break
        lk = asyncio.Lock()
        _CHAT_TURN_LOCKS[session_id] = lk
    return lk


@asynccontextmanager
async def lifespan(app: FastAPI):
    """FastAPI lifespan：启动时恢复所有会话"""
    session_mgr = get_session_manager()
    await session_mgr.recover_all_sessions()

    # 初始化 Guardian 权限守卫
    from .guardian import get_guardian
    project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    guardian = get_guardian()
    guardian.set_project_root(project_root)
    logger.info("[GUARDIAN] initialized with project_root=%s", project_root)

    # 搜索引擎配置：把 UI 配的 Tavily key 灌进 os.environ（柳如烟全局搜索 + 内容模块共用）
    # 仅 UI 配了 key 时覆盖；为空则保留 .env / 外部 export 的值
    try:
        from backend.search_config import apply_search_config_to_env
        apply_search_config_to_env()
    except Exception as e:  # noqa: BLE001
        logger.warning("[SEARCH] apply search config failed (non-fatal): %s", e)

    # Fast Context (代码探索) 配置：把 UI 配的环境变量灌进 os.environ
    try:
        from backend.fast_context_config import apply_fast_context_config_to_env
        apply_fast_context_config_to_env()
    except Exception as e:  # noqa: BLE001
        logger.warning("[FAST_CONTEXT] apply fast context config failed (non-fatal): %s", e)

    # 清理 7 天前备份 + 记忆温度衰减：全是磁盘遍历，改在后台线程异步跑，不阻塞 uvicorn bind 端口
    def _run_startup_maintenance() -> None:
        try:
            from backend.tools.defense.backup import cleanup_old_backups, rotate_audit_log_if_needed
            removed = cleanup_old_backups(retention_days=7)
            if removed:
                logger.info("[BACKUP] cleaned %s stale backup snapshot(s)", removed)
            archived = rotate_audit_log_if_needed(max_bytes=10 * 1024 * 1024)
            if archived:
                logger.info("[BACKUP] rotated audit log to %s", archived.name)
        except Exception as e:
            logger.warning("[BACKUP] cleanup failed (non-fatal): %s", e)

        try:
            from backend.agent_config import get_agent_manager
            from backend.memory_manager import MemoryManager
            agent_mgr = get_agent_manager()
            total_changed = 0
            for agent_info in agent_mgr.list_agents():
                agent_id = agent_info.get("id") if isinstance(agent_info, dict) else None
                if not agent_id:
                    continue
                try:
                    mm = MemoryManager(agent_id=agent_id)
                    changed = mm.apply_temp_decay(force=True)
                    if changed:
                        total_changed += changed
                        logger.info("[TEMP_DECAY] %s: %s line(s) warm→cold", agent_id, changed)
                except Exception as e:  # noqa: BLE001
                    logger.warning("[TEMP_DECAY] %s failed (non-fatal): %s", agent_id, e)
            if total_changed:
                logger.info("[TEMP_DECAY] startup total: %s line(s) decayed", total_changed)
        except Exception as e:  # noqa: BLE001
            logger.warning("[TEMP_DECAY] startup pass failed (non-fatal): %s", e)

    _maintenance_task = asyncio.create_task(asyncio.to_thread(_run_startup_maintenance))

    # Phase 1: AutoDream 空闲期睡眠记忆整合巡检（默认 ON，带 15min 静默启动延迟 + 24h/3会话双门控）
    try:
        from backend.memory_dream import start_autodream_loop
        start_autodream_loop()
    except Exception as e:  # noqa: BLE001
        logger.warning("[AutoDream] startup loop skipped (non-fatal): %s", e)

    # Cron scheduler（默认 OFF；FEATURE_CRON_TOOL=1 启用）
    # 工具不注册时 scheduler 也不起，已存在的 cron_jobs.json 保留不删
    _cron_env_raw = os.getenv("FEATURE_CRON_TOOL", "")
    cron_enabled = (_cron_env_raw or "").strip().lower() in ("1", "true", "yes", "on")
    logger.info("[CRON] FEATURE_CRON_TOOL=%r enabled=%s", _cron_env_raw, cron_enabled)
    if cron_enabled:
        from backend.cron_scheduler import get_cron_scheduler
        sched = get_cron_scheduler()
        await sched.start()
        logger.info("[CRON] scheduler started, %s jobs in memory", len(sched._jobs))

    # v2 C-3: 装配 EventBus + MessageBus + TraceJournal（process-wide singleton）
    # EventBus 给 SSE / IM / TraceJournal / Metrics 等订阅；MessageBus 当前
    # 无消费者（等 Phase E IM 接入）。失败 non-fatal（v2 还没强依赖）。
    _event_bus = None
    _message_bus = None
    _trace_journal = None
    try:
        from liuruyan.buses import EventBus, MessageBus, set_event_bus, set_message_bus
        from liuruyan.tracing import TraceJournal
        from backend.paths import data_dir as _data_dir

        _event_bus = EventBus()
        _message_bus = MessageBus()
        set_event_bus(_event_bus)
        set_message_bus(_message_bus)

        _trace_journal = TraceJournal(base_dir=_data_dir())
        _trace_journal.attach_to(_event_bus)

        # mw 14 TitleGen 订阅者：title_gen_requested → LLM → session.title → SSE
        from backend.title_gen_subscriber import get_title_gen_subscriber
        _title_gen_sub = get_title_gen_subscriber()
        _title_gen_sub.attach_to(_event_bus)

        logger.info(
            "[v2:buses] EventBus + MessageBus + TraceJournal + TitleGenSubscriber "
            "initialized (data_dir=%s)",
            _data_dir(),
        )
    except Exception as e:
        logger.warning("[v2:buses] init failed (non-fatal): %s", e)
        _title_gen_sub = None

    # v2 E-3.5: Phase E channels 系统装配（默认 OFF；LIURUYAN_V2_CHANNELS=1 启用）
    # 外部渠道建连（钉钉/飞书/企微/Matrix）走后台任务异步完成，不阻塞 uvicorn 绑定端口。
    _v2_channels = None
    _v2_channels_task: Optional[asyncio.Task] = None
    _v2_flag_raw = os.getenv("LIURUYAN_V2_CHANNELS", "")
    logger.info("[v2:channels] LIURUYAN_V2_CHANNELS env = %r", _v2_flag_raw)
    try:
        from backend.v2_bootstrap import setup_v2_channels, is_enabled as _v2_enabled
        if not _v2_enabled():
            logger.info("[v2:channels] flag OFF, skipping setup")
        elif _message_bus is None:
            logger.warning("[v2:channels] _message_bus is None, skipping setup")
        else:
            logger.info("[v2:channels] flag ON, scheduling setup_v2_channels in background...")

            async def _setup_v2_channels_async():
                nonlocal _v2_channels
                try:
                    handle = await setup_v2_channels(_message_bus)
                    _v2_channels = handle
                    if handle is None:
                        logger.warning("[v2:channels] setup returned None (see logger errors)")
                    else:
                        _statuses = handle.manager.list_status()
                        _kinds = handle.manager.registered_channels()
                        logger.info(
                            "[v2:channels] setup complete: kinds=%s channels=%s web=%s",
                            _kinds, len(_statuses), handle.web_channel is not None,
                        )
                        for _info in _statuses:
                            logger.info(
                                "[v2:channels]   - %s channel=%s status=%s err=%s",
                                _info.config_key, _info.channel, _info.status.value,
                                _info.last_error[:120] if _info.last_error else '',
                            )
                except asyncio.CancelledError:
                    raise
                except Exception as e:
                    logger.error("[v2:channels] background bootstrap failed (non-fatal): %s", e, exc_info=True)

            _v2_channels_task = asyncio.create_task(_setup_v2_channels_async())
    except Exception as e:
        logger.error("[v2:channels] bootstrap failed (non-fatal): %s", e, exc_info=True)

    logger.info("[v2:subagent] legacy scheduler bootstrap skipped")

    # MCP 子系统装配：先挂 SSE（轻量无 tool_registry 依赖），把 tool_bridge 挂载与
    # MCP server 握手下沉到后台任务，避免冷启时阻塞 uvicorn 端口绑定。
    _mcp_flag = (os.getenv("LIURUYAN_MCP", "1") or "1").strip().lower()
    _mcp_enabled = _mcp_flag not in ("0", "false", "no", "off")
    _mcp_boot_task: Optional[asyncio.Task] = None
    logger.info("[MCP] LIURUYAN_MCP=%s", _mcp_enabled)
    if _mcp_enabled:
        try:
            from backend.mcp.controller import get_controller as _get_mcp_controller
            from backend.mcp.sse_bridge import attach_to_controller as _attach_mcp_sse
            from backend.mcp.watcher import get_watcher as _get_mcp_watcher
            # 先同步挂 SSE，保证前端连上就能接收实时状态变化
            _attach_mcp_sse()

            async def _bootstrap_mcp_async() -> None:
                try:
                    # 礼让首屏 /health + /config + /sessions 请求通过后再启动重型 tool_bridge 与 MCP 握手
                    await asyncio.sleep(0.15)
                    from backend.mcp.tool_bridge import attach_to_controller as _attach_mcp_bridge
                    await asyncio.to_thread(_attach_mcp_bridge)
                    await _get_mcp_controller().bootstrap()
                    await _get_mcp_watcher().start()
                    logger.info("[MCP] bootstrap done (+ sse bridge + config watcher)")
                except asyncio.CancelledError:
                    raise
                except Exception as e:  # noqa: BLE001
                    logger.warning("[MCP] bootstrap failed (non-fatal): %s", e, exc_info=True)

            _mcp_boot_task = asyncio.create_task(_bootstrap_mcp_async())
        except Exception as e:  # noqa: BLE001
            logger.warning("[MCP] setup failed (non-fatal): %s", e, exc_info=True)

    # 重型子系统后台预热：65 个内置工具注册（含 ACP delegate 与 tool_overrides）以及
    # anthropic SDK（~900ms）不再阻塞 uvicorn 绑定端口；首屏 API 响应后在后台线程静默热身，
    # 若用户极快发出第一条消息也会经 get_tool_registry() / _resolve_async_anthropic() 同步完成。
    async def _warmup_heavy_subsystems() -> None:
        try:
            await asyncio.sleep(0.25)

            def _do_warmup() -> None:
                from backend.tools import get_tool_registry
                get_tool_registry()
                from backend.anthropic_client import _resolve_async_anthropic
                _resolve_async_anthropic()

            await asyncio.to_thread(_do_warmup)
            logger.info("[WARMUP] tool registry + anthropic SDK warmed in background")
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            logger.warning("[WARMUP] background warmup failed (non-fatal): %s", e)

    _warmup_task = asyncio.create_task(_warmup_heavy_subsystems())

    # Computer Use 策略持久化恢复（M4b）：从 ~/.liuruyan/computer_use_policy.json 加载
    # 用户上次设的开关 + 限流。文件不存在时保持默认（enabled=False，必须显式开）。
    try:
        from backend.computer_use import safety as _cu_safety
        if _cu_safety.load_from_disk():
            logger.info("[computer_use] policy restored from disk")
    except Exception as e:  # noqa: BLE001 — 加载失败不影响主路径
        logger.warning("[computer_use] policy load skipped: %s", e)

    # 不再在 lifespan 里打 ready 信号：lifespan startup 在 uvicorn bind 之前执行,
    # bind 失败时这条 print 会误报 ready。Tauri main.rs 改为监听 uvicorn 自己的
    # "Uvicorn running on" 日志作为真信号（bind 成功后才打）。

    try:
        yield
    finally:
        if not _maintenance_task.done():
            _maintenance_task.cancel()
            await asyncio.gather(_maintenance_task, return_exceptions=True)
        if not _warmup_task.done():
            _warmup_task.cancel()
            await asyncio.gather(_warmup_task, return_exceptions=True)
        # MCP 关停：先停未完成的后台 bootstrap，再安全停 watcher / controller
        if _mcp_enabled:
            if _mcp_boot_task is not None and not _mcp_boot_task.done():
                _mcp_boot_task.cancel()
                await asyncio.gather(_mcp_boot_task, return_exceptions=True)
            try:
                from backend.mcp.controller import get_controller as _get_mcp_controller_sd
                from backend.mcp.watcher import get_watcher as _get_mcp_watcher_sd
                await _get_mcp_watcher_sd().stop()
                await _get_mcp_controller_sd().shutdown()
                logger.info("[MCP] shutdown done")
            except Exception as e:  # noqa: BLE001
                logger.warning("[MCP] shutdown failed (non-fatal): %s", e)
        if cron_enabled:
            from backend.cron_scheduler import get_cron_scheduler
            await get_cron_scheduler().stop()
        try:
            from backend.memory_dream import stop_autodream_loop
            await stop_autodream_loop()
        except Exception as e:  # noqa: BLE001
            logger.warning("[AutoDream] shutdown failed (non-fatal): %s", e)
        try:
            from backend.acp.runtime import get_acp_host_pool as _get_acp_pool_sd
            await _get_acp_pool_sd().close_all()
            logger.info("[ACP] host pool shutdown done")
        except Exception as e:  # noqa: BLE001
            logger.warning("[ACP] host pool shutdown failed (non-fatal): %s", e)
        try:
            from backend.collab_runtime.manager import get_collab_run_manager as _get_collab_mgr_sd
            await _get_collab_mgr_sd().shutdown_all()
        except Exception as e:  # noqa: BLE001
            logger.warning("[CollabRuntime] shutdown failed (non-fatal): %s", e)
        try:
            from backend.game_runtime.manager import get_game_run_manager as _get_game_mgr_sd
            await _get_game_mgr_sd().shutdown_all()
        except Exception as e:  # noqa: BLE001
            logger.warning("[GameRuntime] shutdown failed (non-fatal): %s", e)

        # v2 E-3.5: 拆 channels 系统（先停未完成的后台建连 task，再停已建好的 channels）
        try:
            if _v2_channels_task is not None and not _v2_channels_task.done():
                _v2_channels_task.cancel()
                await asyncio.gather(_v2_channels_task, return_exceptions=True)
            from backend.v2_bootstrap import get_v2_channels_handle, teardown_v2_channels
            _active_channels = _v2_channels or get_v2_channels_handle()
            if _active_channels is not None:
                await teardown_v2_channels(_active_channels)
        except Exception as e:
            logger.warning("[v2:channels] teardown failed (non-fatal): %s", e)

        # v2 C-3: 拆 buses（在 pools 之前，因 TraceJournal 落盘走 io_pool）
        try:
            if _trace_journal is not None:
                _trace_journal.detach()
            try:
                from backend.title_gen_subscriber import get_title_gen_subscriber
                get_title_gen_subscriber().detach()
            except Exception:
                pass
            if _event_bus is not None:
                await _event_bus.flush(timeout=5.0)
                _event_bus.close()
            if _message_bus is not None:
                _message_bus.close()
            from liuruyan.buses import set_event_bus, set_message_bus
            set_event_bus(None)
            set_message_bus(None)
        except Exception as e:
            logger.warning("[v2:buses] shutdown failed (non-fatal): %s", e)

        # 清理 OAuth 8085 回调监听（防止进程退出残留端口句柄）
        try:
            from backend.compute_accounts.router import _GLOBAL_OAUTH_SERVER
            if _GLOBAL_OAUTH_SERVER is not None:
                await _GLOBAL_OAUTH_SERVER.stop()
        except Exception as e:
            logger.warning("[ComputeAccounts] oauth loopback shutdown failed (non-fatal): %s", e)

        # v2 A8: 关 harness 池（必须在 buses 之后）
        # 顺序：业务层 (cron/agent_actor) → buses → harness pools
        try:
            from liuruyan.runtime import pools as _liuruyan_pools
            _liuruyan_pools.shutdown_pools(timeout=10.0)
        except Exception as e:
            logger.warning("[v2:pools] shutdown failed (non-fatal): %s", e)


# 创建 FastAPI 应用
app = FastAPI(
    title="柳如烟智能体",
    description="多智能体独立成长架构，每个智能体拥有独立的记忆、情感和人格",
    version="3.3.0",
    lifespan=lifespan
)

# 配置安全中间件与严格 CORS（禁止通配 allow_origins=["*"] + allow_credentials=True）
# Starlette 中间件后加先执行：先 add SecurityAuthMiddleware，再 add CORSMiddleware，
# 确保外层 CORS 正确返回预检响应头，内层 SecurityAuthMiddleware 拦截所有非受信任跨站与未授权请求。
from backend.security_auth import SecurityAuthMiddleware as _SecurityAuthMiddleware, auth_router as _auth_router

app.add_middleware(_SecurityAuthMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "tauri://localhost",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "http://localhost:1420",
        "http://127.0.0.1:1420",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:8001",
        "http://127.0.0.1:8001",
        "http://localhost:8002",
        "http://127.0.0.1:8002",
    ],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["Content-Length", "Content-Type"],
)
app.include_router(_auth_router)


# ====== 请求模型 ======
class ChatRequest(BaseModel):
    message: str
    stream: bool = True
    session_id: Optional[str] = None
    model: Optional[str] = None
    # provider id（前端 picker 切的 provider，与 model 配对的强 hint）。
    # 同一个 model id 可能存在于多个 provider 下（典型：多家 Anthropic 反代都有
    # claude-opus-4-7），仅靠 model id 反查会永远命中第一家。这里把 provider 也
    # 透传给 resolve_call_model_config 走严格匹配路径，避免静默走错家。
    provider: Optional[str] = None
    agent_id: Optional[str] = None  # 新增：智能体 ID
    # 前端为本轮 user / assistant 各生成的 UUID，端到端追踪用于 dedup（治根 segments 漂移问题）
    client_id: Optional[str] = None        # 本轮 assistant message 的 client_id
    user_client_id: Optional[str] = None   # 本轮 user message 的 client_id
    # 用户从输入框 📎 按钮上传的文件绝对路径数组（后端 POST /chat/upload 返回的 path）。
    # chat() 顶部会拼一个 "[附件]" footer 到 message 末尾，LLM 看到后自动调
    # read_file 读取（已支持 PDF / Office / .ipynb / image）。
    attachments: Optional[List[str]] = None
    # 会话级执行权限档位：readonly（只读分析）| confirm（变更前确认）| auto（自动执行，默认）
    permission_mode: Optional[str] = None
    # 可选思考/推理强度：low | medium | high | xhigh | max（未传或 default 时遵循模型默认）
    reasoning_effort: Optional[str] = None
    # 可选上下文窗口档位（tokens；仅支持多档窗口的模型如 Qoder 会传，未传时走模型默认）
    context_window: Optional[int] = None


# SessionCreate 已随 /sessions 路由迁至 backend/routes/sessions_routes.py


# MemoryRequest / MemoryUpdateRequest 已随 /memory 路由迁至 routes/memory_routes.py


# SkillToggle/SkillContentUpdate/EquipSkill/SetSkills/SkillPromotionReview 请求模型
# 已随 skills 路由迁至 routes/skills_routes.py


class ConfigResponse(BaseModel):
    identity: Dict[str, str]
    user: Dict[str, str]


# Agent CRUD 请求模型
# AgentCreateRequest / AgentUpdateRequest / SaveAsTemplateRequest
# 已随 /agents 核心路由迁至 routes/agents_routes.py


# ====== 会话管理（委托给 SessionManager）======
# 仅保留旧格式读取能力，用于历史会话迁移
_sessions_dir = DEFAULT_SESSION_BASE_DIR


# 旧格式兼容函数（仅用于迁移历史会话）
def _load_session(session_id: str) -> Optional[Dict]:
    """加载会话（旧格式兼容）"""
    path = _sessions_dir / f"{session_id}.json"
    if path.exists():
        try:
            return json.loads(path.read_text(encoding='utf-8-sig'))
        except (json.JSONDecodeError, OSError, UnicodeDecodeError):
            return None
    return None


def _is_recall_request(message: str) -> bool:
    """是否为显式回忆请求。"""
    text = (message or "").strip()
    if not text:
        return False
    patterns = [
        r"想起",
        r"回忆",
        r"还记得",
        r"记不记得",
        r"记得.*吗",
        r"上次",
        r"之前",
        r"当时",
        r"那次",
        r"我们.*聊过",
        r"你.*忘了",
    ]
    return any(re.search(pattern, text) for pattern in patterns)


def _extract_recall_keywords(message: str) -> List[str]:
    """从回忆请求里提取关键词。"""
    text = (message or "").strip()
    if not text:
        return []

    keywords: List[str] = []
    quoted = re.findall(r'["“](.+?)["”]', text)
    for item in quoted:
        item = item.strip()
        if len(item) >= 2 and item not in keywords:
            keywords.append(item)

    cleaned = re.sub(r"[，。！？、,.!?：:；;（）()\[\]{}<>《》'\"“”]", " ", text)
    stop_words = {
        "我们", "你们", "你", "我", "当时", "之前", "上次", "那次", "这个", "那个",
        "什么", "怎么", "是不是", "已经", "还有", "就是", "一下", "然后", "因为",
        "所以", "如果", "可以", "不会", "不是", "没有", "一下子", "一下儿", "记得",
        "回忆", "想起", "聊过", "说过", "提过", "忘了", "记不记得", "还记得",
    }
    for token in cleaned.split():
        token = token.strip()
        if len(token) < 2 or token in stop_words:
            continue
        if token not in keywords:
            keywords.append(token)

    return keywords[:8]


_RECALL_CONFIG = {
    "top_k": 3,
    "batch_sizes": (3, 5),
    "strong_score": 6,
    "support_score": 4,
    "support_strong_score": 7,
    "direct_hits_single": 1,
    "direct_hits_multi": 2,
    "min_support_snippets": 2,
    "snippet_fact_chars": 40,
    "summary_min_candidates": 2,
    "summary_min_total_chars": 280,
    "summary_source_limit": 4,
    "summary_char_budget": 1800,
    "summary_raw_top_k": 2,
}

# 自动回忆的语义层（P4，与 session_search 共用 transcript 向量索引）。
# 仅在 embedding 就绪时叠加；未配置则自动回忆维持纯关键词，行为与以前一致。
# 余弦相似度下限：低于此不算"语义相关"，不进候选（防无关项污染回忆门控）。
_RECALL_SEMANTIC_MIN_SIM = 0.6
# 每个 session 向量检索取回多少条候选。
_RECALL_SEMANTIC_TOP_K = 5


def _parse_recall_time(raw: Optional[str]) -> float:
    """将 ISO 时间转成可排序时间戳；失败时返回 0。"""
    if not raw:
        return 0.0
    try:
        return datetime.fromisoformat(raw).timestamp()
    except ValueError:
        return 0.0


def _build_session_source_label(session_obj, *, is_current: bool = False) -> str:
    """构建回忆片段的来源标签。"""
    title = (getattr(session_obj, "title", None) or "未命名会话").strip()
    updated_at = getattr(session_obj, "updated_at", "") or ""
    date_text = ""
    if updated_at:
        try:
            date_text = datetime.fromisoformat(updated_at).strftime("%Y-%m-%d %H:%M")
        except ValueError:
            date_text = updated_at
    prefix = "当前会话" if is_current else f"其他会话「{title}」"
    if date_text:
        return f"{prefix} · {date_text}"
    return prefix


def _collect_recall_candidates(
    session_obj,
    *,
    keywords: List[str],
    preferred_span: Optional[List[int]] = None,
    is_current: bool = False,
) -> List[Dict]:
    """从单个 transcript 收集候选回忆片段。"""
    transcript_path = getattr(session_obj, "transcript_path", None)
    if not transcript_path or not transcript_path.exists():
        return []

    reader = TranscriptReader(transcript_path)
    snippets = reader.recall_snippets(
        keywords=keywords,
        preferred_span=preferred_span,
        max_snippets=_RECALL_CONFIG["top_k"],
        window=1,
    )
    if not snippets:
        return []

    source_label = _build_session_source_label(session_obj, is_current=is_current)
    recency = _parse_recall_time(getattr(session_obj, "updated_at", ""))
    candidates: List[Dict] = []
    lowered_keywords = [kw.lower() for kw in keywords if kw]

    for snippet in snippets:
        text = (snippet.get("text") or "").strip()
        if not text:
            continue
        lowered_text = text.lower()
        keyword_hits = sum(1 for kw in lowered_keywords if kw in lowered_text)
        span = snippet.get("span") if isinstance(snippet.get("span"), list) else None
        candidates.append({
            "session_id": getattr(session_obj, "id", ""),
            "source_label": source_label,
            "score": int(snippet.get("score", 0) or 0),
            "keyword_hits": keyword_hits,
            "span": span,
            "text": text,
            "recency": recency,
            "is_current": is_current,
            "has_facts": len(text) >= _RECALL_CONFIG["snippet_fact_chars"] or "\n" in text,
        })

    return candidates


async def _collect_recall_candidates_semantic(
    session_obj,
    *,
    query_message: str,
    is_current: bool,
    embed_budget: int,
) -> tuple[List[Dict], int]:
    """从单个 transcript 用向量语义检索收集候选回忆片段（P4）。

    与 ``_collect_recall_candidates``（关键词）互补：捕捉"换义/转述"——用户用词与
    当年原话不同也能想起来。与 session_search 共用同一 per-session 向量索引
    （``transcript_embedding.build_indexable_messages`` 保证序号口径一致）。

    懒索引：本 session 第一次被回忆时才 embed 入库（受 ``embed_budget`` 上限保护，
    一次回忆不会把所有会话 embed 爆掉）。embedding 未就绪 / query 无法 embed →
    返回空候选，调用方退回纯关键词回忆。

    Returns:
        (candidates, remaining_embed_budget)
    """
    try:
        from backend.transcript_embedding import (
            MAX_INDEX_MESSAGES_PER_SESSION,
            build_indexable_messages,
            embedding_ready,
            ensure_indexed,
            get_embedding_client,
            get_transcript_index,
            search_index,
        )
    except Exception:  # noqa: BLE001
        return [], embed_budget

    if not embedding_ready():
        return [], embed_budget

    transcript_path = getattr(session_obj, "transcript_path", None)
    if not transcript_path or not transcript_path.exists():
        return [], embed_budget

    client = await get_embedding_client()
    if client is None:
        return [], embed_budget
    try:
        query_vec = await client.embed(query_message)
    except Exception:  # noqa: BLE001
        return [], embed_budget
    if query_vec is None:
        return [], embed_budget

    indexable = build_indexable_messages(transcript_path)
    if not indexable:
        return [], embed_budget

    session_id = getattr(session_obj, "id", "")
    index = get_transcript_index(transcript_path.parent, session_id)
    if index is None:
        return [], embed_budget

    items = [(str(d["ordinal"]), d["text"]) for d in indexable[:MAX_INDEX_MESSAGES_PER_SESSION]]
    used = await ensure_indexed(index, items, client, max(embed_budget, 0))
    embed_budget -= used

    source_label = _build_session_source_label(session_obj, is_current=is_current)
    recency = _parse_recall_time(getattr(session_obj, "updated_at", ""))
    candidates: List[Dict] = []
    for ordinal, sim in search_index(index, query_vec, _RECALL_SEMANTIC_TOP_K):
        if sim < _RECALL_SEMANTIC_MIN_SIM:
            continue
        if ordinal < 0 or ordinal >= len(indexable):
            continue
        text = (indexable[ordinal]["text"] or "").strip()
        if not text:
            continue
        candidates.append({
            "session_id": session_id,
            "source_label": source_label,
            # 把相似度映射进与关键词分同尺度（strong_score=6 → sim≈0.6）：
            # 强语义匹配能像强关键词命中一样满足回忆充分性门控。
            "score": int(round(sim * 10)),
            "keyword_hits": 0,  # 语义召回不靠词法
            "span": None,
            "text": text,
            "recency": recency,
            "is_current": is_current,
            "has_facts": len(text) >= _RECALL_CONFIG["snippet_fact_chars"] or "\n" in text,
            "match_reason": "vector",
        })
    return candidates, embed_budget


def _sort_recall_candidates(candidates: List[Dict]) -> List[Dict]:
    """按相关性优先、时间次优先排序。"""
    return sorted(
        candidates,
        key=lambda item: (
            item.get("score", 0),
            item.get("keyword_hits", 0),
            item.get("recency", 0.0),
        ),
        reverse=True,
    )


def _is_recall_sufficient(candidates: List[Dict], keyword_count: int) -> bool:
    """判断当前候选是否足以回答回忆问题。"""
    ranked = _sort_recall_candidates(candidates)
    if not ranked:
        return False

    top = ranked[0]
    direct_threshold = (
        _RECALL_CONFIG["direct_hits_single"]
        if keyword_count <= 1
        else _RECALL_CONFIG["direct_hits_multi"]
    )
    direct_ok = (
        top.get("keyword_hits", 0) >= direct_threshold
        or top.get("score", 0) >= _RECALL_CONFIG["strong_score"]
    )
    factual_ok = bool(top.get("has_facts"))
    support_ok = (
        top.get("score", 0) >= _RECALL_CONFIG["support_strong_score"]
        or sum(
            1
            for item in ranked[:2]
            if item.get("score", 0) >= _RECALL_CONFIG["support_score"]
        ) >= _RECALL_CONFIG["min_support_snippets"]
    )
    return direct_ok and factual_ok and support_ok


def _select_top_recall_candidates(candidates: List[Dict], limit: Optional[int] = None) -> List[Dict]:
    """去重后选出最终注入本轮上下文的少量片段。"""
    max_items = limit or _RECALL_CONFIG["top_k"]
    selected: List[Dict] = []
    used = set()
    for candidate in _sort_recall_candidates(candidates):
        key = (candidate.get("session_id"), tuple(candidate.get("span") or []), candidate.get("text"))
        if key in used:
            continue
        used.add(key)
        selected.append(candidate)
        if len(selected) >= max_items:
            break
    return selected


def _select_recall_summary_candidates(candidates: List[Dict]) -> List[Dict]:
    """选出适合做回忆聚焦摘要的候选片段。"""
    selected: List[Dict] = []
    total_chars = 0
    used = set()

    for candidate in _sort_recall_candidates(candidates):
        text = (candidate.get("text") or "").strip()
        if not text:
            continue

        key = (candidate.get("session_id"), tuple(candidate.get("span") or []), text)
        if key in used:
            continue

        if selected and total_chars + len(text) > _RECALL_CONFIG["summary_char_budget"]:
            break

        used.add(key)
        selected.append(candidate)
        total_chars += len(text)

        if len(selected) >= _RECALL_CONFIG["summary_source_limit"]:
            break

    return selected


def _should_summarize_recall(candidates: List[Dict]) -> bool:
    """判断是否值得先做一层回忆摘要，再注入少量原片段。"""
    summary_candidates = _select_recall_summary_candidates(candidates)
    if len(summary_candidates) < _RECALL_CONFIG["summary_min_candidates"]:
        return False

    total_chars = sum(len(item.get("text") or "") for item in summary_candidates)
    session_count = len({
        item.get("session_id")
        for item in summary_candidates
        if item.get("session_id")
    })
    return (
        total_chars >= _RECALL_CONFIG["summary_min_total_chars"]
        or session_count > 1
    )


async def _run_runtime_prompt_text(
    agent,
    *,
    system_prompt: str,
    user_prompt: str,
) -> str:
    """Run a neutral system task through the shared runtime without injecting role prompt context."""
    result = await agent.run_messages_collected(
        [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        use_tools=False,
        collect_events=False,
    )
    return (result.get("text") or "").strip()


async def _build_recall_summary(message: str, candidates: List[Dict], agent) -> Optional[str]:
    """基于检索到的候选片段生成面向当前问题的短回忆摘要。"""
    if not agent or not _should_summarize_recall(candidates):
        return None

    summary_candidates = _select_recall_summary_candidates(candidates)
    if not summary_candidates:
        return None

    source_blocks = []
    for idx, candidate in enumerate(summary_candidates, 1):
        span = candidate.get("span") or []
        span_text = f"（消息 {span[0]}-{span[1]}）" if len(span) == 2 else ""
        source_blocks.append(
            f"片段{idx} · {candidate.get('source_label', '历史片段')}{span_text}\n{candidate.get('text', '')}"
        )

    summary = await _run_runtime_prompt_text(
        agent,
        system_prompt=(
            "你是回忆检索摘要器。你的任务不是直接回复用户，而是把检索到的历史片段压成一段短摘要，"
            "供另一个模型回答当前问题时参考。请只保留已经出现过的事实、约定、决定、关系状态和时间线，"
            "不要补充猜测，不要改写成聊天口吻，不要输出列表。"
        ),
        user_prompt=(
            f"当前用户问题：{message.strip()}\n\n"
            "请基于下面这些历史片段，生成 2-4 句中文短摘要。\n"
            "要求：\n"
            "1. 只总结与当前问题最相关的历史信息。\n"
            "2. 信息不足时明确说“现有回忆不足以确定”。\n"
            "3. 不要引用“片段1/片段2”这种编号，不要逐句复述原文。\n\n"
            f"历史片段：\n\n{chr(10).join([''] + source_blocks).strip()}"
        ),
    )
    if not summary:
        return None

    summary = re.sub(r"^\s*回忆摘要[:：]?\s*", "", summary)
    summary = re.sub(r"\n{3,}", "\n\n", summary).strip()
    return summary or None


def _format_recall_context(
    candidates: List[Dict],
    recall_summary: Optional[str] = None,
) -> tuple[Optional[str], Optional[List[int]]]:
    """把候选片段格式化为本轮临时回忆上下文。"""
    chosen_limit = (
        _RECALL_CONFIG["summary_raw_top_k"]
        if recall_summary
        else _RECALL_CONFIG["top_k"]
    )
    chosen = _select_top_recall_candidates(candidates, limit=chosen_limit)
    if not chosen:
        return None, None

    blocks = []
    current_spans = []
    for idx, candidate in enumerate(chosen, 1):
        span = candidate.get("span") or []
        span_text = f"（消息 {span[0]}-{span[1]}）" if len(span) == 2 else ""
        blocks.append(
            f"片段{idx} · {candidate.get('source_label', '历史片段')}{span_text}\n{candidate.get('text', '')}"
        )
        if candidate.get("is_current") and len(span) == 2:
            current_spans.append(span)

    message_span = None
    if current_spans:
        message_span = [
            min(span[0] for span in current_spans),
            max(span[1] for span in current_spans),
        ]

    if recall_summary:
        context = (
            f"## 回忆摘要\n{recall_summary.strip()}\n\n"
            f"## 关键原始片段\n\n{chr(10).join([''] + blocks).strip()}"
        ).strip()
        return context, message_span

    return "\n\n".join(blocks).strip(), message_span


async def _build_recall_context(session, message: str, agent) -> tuple[Optional[str], Optional[List[int]]]:
    """按需构建本轮临时回忆上下文。

    策略：
    1. 先检索当前会话
    2. 当前命中不足时，再按近到远渐进补查同角色其他会话
    3. 最终只注入少量相关片段，且仅对本轮生效
    """
    if not session or not _is_recall_request(message):
        return None, None

    keywords = _extract_recall_keywords(message)
    if not keywords:
        return None, None

    # 语义召回的 embed 预算（整次回忆共享，懒索引摊销，避免一次回忆把所有会话 embed 爆掉）。
    try:
        from backend.transcript_embedding import MAX_EMBED_PER_CALL as _embed_budget
    except Exception:  # noqa: BLE001
        _embed_budget = 0

    combined_candidates = await asyncio.to_thread(
        _collect_recall_candidates,
        session,
        keywords=keywords,
        is_current=True,
    )
    sem_candidates, _embed_budget = await _collect_recall_candidates_semantic(
        session,
        query_message=message,
        is_current=True,
        embed_budget=_embed_budget,
    )
    combined_candidates.extend(sem_candidates)
    if _is_recall_sufficient(combined_candidates, len(keywords)):
        recall_summary = await _build_recall_summary(message, combined_candidates, agent)
        return _format_recall_context(combined_candidates, recall_summary=recall_summary)

    session_mgr = get_session_manager()
    session_summaries = await session_mgr.list_sessions(agent_id=session.agent_id)
    other_ids = [
        item.get("id")
        for item in session_summaries
        if item.get("id") and item.get("id") != session.id
    ]

    checked = 0
    for batch_size in _RECALL_CONFIG["batch_sizes"]:
        batch_ids = other_ids[checked:checked + batch_size]
        if not batch_ids:
            break

        for other_id in batch_ids:
            other_session = await session_mgr.get_session(other_id)
            if not other_session:
                continue
            combined_candidates.extend(
                await asyncio.to_thread(
                    _collect_recall_candidates,
                    other_session,
                    keywords=keywords,
                    is_current=False,
                )
            )
            sem_other, _embed_budget = await _collect_recall_candidates_semantic(
                other_session,
                query_message=message,
                is_current=False,
                embed_budget=_embed_budget,
            )
            combined_candidates.extend(sem_other)

        checked += len(batch_ids)
        if _is_recall_sufficient(combined_candidates, len(keywords)):
            break

    recall_summary = await _build_recall_summary(message, combined_candidates, agent)
    return _format_recall_context(combined_candidates, recall_summary=recall_summary)


from backend.social_service import (
    notify_session_end_for_participants as _notify_session_end_for_participants,
)


async def root():
    """根路径"""
    return {
        "name": "柳如烟智能体",
        "status": "在线",
        "version": "3.0.0",
        "message": "多智能体独立成长架构",
        "agents_count": len(get_agent_manager().list_agents())
    }


@app.get("/config", response_model=ConfigResponse)
async def get_config(agent_id: Optional[str] = None):
    """获取配置信息"""
    config_loader = get_config_loader()
    return ConfigResponse(
        identity=config_loader.get_identity(agent_id),
        user=config_loader.get_user_info()
    )


# ====== 智能体核心 API：/agents/*（模板/头像/CRUD）→ 已拆分到 backend/routes/agents_routes.py ======
# （路径与行为不变；见上方 include_router(_agents_router)。情感/面具/文件/同步仍在下方）


# ====== 情感/面具/文件/模板同步 API → 已拆分到 backend/routes/agent_state_routes.py ======
# （路径与行为不变；见上方 include_router(_agent_state_router)）


# ----- 导入/导出 API：/export/* · /import/archive → 已拆分到 backend/routes/export_import_routes.py -----
# （路径与行为不变；见上方 include_router(_export_import_router)）


# ----- 聊天附件上传 / 审批回流 / IDE 桥接 / 目录打开 / 健康检查 → backend/routes/chat_io_routes.py -----
from backend.routes.chat_io_routes import (
    router as _chat_io_router,
    _UPLOAD_MAX_SIZE,
    _UPLOAD_VIDEO_MAX_SIZE,
    _is_audio_attachment_path,
    _is_video_attachment_path,
    _is_image_attachment_path,
    _build_chat_attachment_footer,
    _sanitize_upload_filename,
    chat_upload,
    chat_upload_get,
    chat_ask_answer,
    chat_permission_respond,
    session_output_image,
    ide_tool_result,
    open_agent_folder,
    open_workspace_folder,
    internal_graceful_shutdown,
    health_check,
    healthz,
    readyz,
)
app.include_router(_chat_io_router)


# ----- 聊天 -----
@app.post("/chat")
async def chat(request: ChatRequest, http_request: Request = None):
    """聊天接口（支持多智能体 + 多会话 + 动态模型）
    
    Phase 0 改造：使用 SessionManager 管理会话上下文
    - 会话恢复：优先从 SessionManager 获取，fallback 到旧格式
    - 情感/面具更新：写入 Session 级别
    """
    agent_id = request.agent_id or "default"
    session_id = request.session_id or "default"

    # 新一轮用户消息开始：清零 spawn_subagent 同轮调用计数
    try:
        from backend.subagent.engine import reset_spawn_attempts
        reset_spawn_attempts(session_id)
    except Exception:
        pass

    # 检查 agent_id 是否有效
    agent_manager = get_agent_manager()
    if agent_id != "default" and not (agent_manager.agents_dir / agent_id).exists():
        logger.error("[CHAT] Unknown agent_id=%s, directory not found.", agent_id)
        raise HTTPException(status_code=400, detail=f"智能体不存在: {agent_id}，请刷新页面重试")
    
    # 使用 SessionManager 获取/创建会话
    session_mgr = get_session_manager()

    # 尝试从 SessionManager 获取会话
    session = await session_mgr.get_session(session_id)

    if session:
        # SessionManager 有此会话时，以持久化 owner 为准，不再静默改绑
        if session.agent_id != agent_id:
            logger.warning("[CHAT] Session agent_id=%s != request agent_id=%s, keeping session owner", session.agent_id, agent_id)
            agent_id = session.agent_id or agent_id
    else:
        invalid_session = session_mgr.get_invalid_session(session_id)
        if invalid_session:
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "会话归属异常，已从正常列表隐藏，请删除或手动处理",
                    "session_id": session_id,
                    "reason": invalid_session.get("reason", "invalid session owner"),
                },
            )

        if session_id != "default":
            session = await session_mgr.create_session(
                agent_id=agent_id,
                title="新对话"
            )
            session_id = session.id
        else:
            session = await session_mgr.get_session("default")
            if not session:
                session = await session_mgr.create_session(
                    agent_id=agent_id,
                    title="默认对话",
                    session_id="default",
                )
            session_id = "default"

    if not session:
        raise HTTPException(status_code=409, detail="会话初始化失败，请删除该会话后重试")


    logger.debug("[CHAT] resolved agent_id=%s, session_id=%s, session_found=%s", agent_id, session_id, session is not None)
    _is_acp_role = False
    try:
        from backend.acp.runtime import is_acp_agent as _is_acp_agent
        _is_acp_role = _is_acp_agent(agent_id)
    except Exception:
        _is_acp_role = False

    # 传 agent_id 让 _resolve_runtime_model_id 走完整优先级链：
    # request.model > session.model > agent.active_model > global current_model
    effective_model = (
        (request.model or (getattr(session, "model", None) if session else None))
        if _is_acp_role
        else _resolve_runtime_model_id(request.model, session, agent_id=agent_id)
    )
    # ⏱️ session.model / session.provider 的语义是"用户在该会话主动切过 picker"
    # ——仅当 request.model 显式给了才应该锁进去。以前写的是 effective_model，
    # 会把 agent / global 兜底值也锁进 session → 后续改 agent.active_model
    # 不生效 / 第一次发消息就被当时 global 默认"焕"上会话。
    #
    # provider 必须跟 model 同时写：仅靠 model id 同名多 provider 时会锁不唯一
    # 的“走哪家”（事故 2026-05-12 雷洛 / getrouter / llmapi 都有 claude-opus-4-7）。
    # 详见 docs/architecture_spec.md
    if session and request.model and (
        session.model != request.model
        or session.provider != (request.provider or None)
    ):
        session.model = request.model
        session.provider = request.provider or None
        session.save_meta()

    # per-agent model routing 阶段 3 Commit 3.2：提前解析不可变模型配置（并发隔离），
    # 供下方附件 vision 判定与下游 use_call_config 共用同一份权威 tags，不再裸用正则复筛。
    # ACP 角色走官方 CLI 原生模型，不触发普通 LLM provider 解析（彻底与 API / 算力账号隔离）。
    call_config = None
    if not _is_acp_role:
        try:
            override_provider = request.provider if request.model else None
            call_config = resolve_call_model_config(
                agent_id=agent_id,
                override=request.model or None,
                session=session,
                override_provider=override_provider,
            )
        except ModelResolutionError as exc:
            logger.warning(
                "[CHAT-RESOLVE-FAIL] agent=%s req_model=%r req_provider=%r err=%s",
                agent_id, request.model, request.provider, exc,
            )

    # 附件：拼 footer 到 user message 末尾。根据模型 vision 能力决定提示内容。
    # mutate request.message 是有意为之：下游多处 request.message 使用点（route、
    # session.append、agent.chat、_finalize_chat_turn、recall）都需看到拼后
    # 版本 —— 不 mutate 就得在 8 处 each 里传 effective 变量，反而容易漏一处。
    _attachments = request.attachments or []
    if _attachments:
        # 优先消费 call_config 里已解析的权威 tags；解析失败时回落 resolve_model_capabilities
        if call_config is not None and getattr(call_config, "tags", None):
            model_caps = list(call_config.tags)
        else:
            from backend.providers.capabilities import resolve_model_capabilities
            fallback_provider = (
                (request.provider if request.model else None)
                or (getattr(session, "provider", None) if session else None)
            )
            model_caps = resolve_model_capabilities(
                effective_model or "",
                provider_id=fallback_provider,
            )
        has_vision = "vision" in model_caps
        _footer = _build_chat_attachment_footer(_attachments, has_vision=has_vision)

        request.message = request.message + _footer
        logger.debug("[CHAT-UPLOAD] attached %s file(s), has_vision=%s, model=%s", len(_attachments), has_vision, effective_model)

    # ── Goal 模式命令拦截与会话状态管理 ──
    from backend.goal_models import (
        GoalState,
        get_session_goal,
        set_session_goal,
        clear_session_goal,
        parse_goal_command
    )
    goal_cmd = parse_goal_command(request.message)
    if goal_cmd and session:
        if goal_cmd["action"] == "set":
            import uuid, time
            new_g = GoalState(
                goal_id=f"goal_{uuid.uuid4().hex[:8]}",
                session_id=session.id,
                objective=goal_cmd["objective"],
                status="active",
                max_turns=15,
                used_turns=0,
                created_at=time.time(),
                updated_at=time.time(),
            )
            set_session_goal(session, new_g)
        elif goal_cmd["action"] in ("pause", "clear", "status"):
            # 纯控制命令：直接返回，零 LLM Token 浪费
            curr_g = get_session_goal(session)
            if goal_cmd["action"] == "pause":
                if curr_g:
                    curr_g.status = "paused"
                    set_session_goal(session, curr_g)
                    reply_text = "⏸️ **目标已暂停**。当前进度已妥善保存，输入 `/goal resume` 随时可继续推进。"
                else:
                    reply_text = "当前没有正在运行的目标需要暂停。"
            elif goal_cmd["action"] == "clear":
                if curr_g:
                    clear_session_goal(session)
                    reply_text = "⏹️ **目标已清除**。当前会话已恢复普通对话模式。"
                else:
                    reply_text = "当前会话没有设定任何目标。"
            elif goal_cmd["action"] == "status":
                if curr_g:
                    st_map = {"active": "运行中 🚀", "paused": "已暂停 ⏸️", "completed": "已完成 🎯", "blocked": "受阻暂停 🛑"}
                    reply_text = (
                        f"### 🎯 当前目标状态\n\n"
                        f"- **目标**：{curr_g.objective}\n"
                        f"- **状态**：{st_map.get(curr_g.status, curr_g.status)}\n"
                        f"- **轮次**：{curr_g.used_turns} / {curr_g.max_turns} 轮\n"
                    )
                    if curr_g.blocked_reason:
                        reply_text += f"- **阻碍原因**：{curr_g.blocked_reason}\n"
                else:
                    reply_text = "当前会话没有设定目标。输入 `/goal <任务内容>` 即可开启自主目标模式。"

            await session_mgr.append_message(session.id, "user", request.message)
            await session_mgr.append_message(session.id, "assistant", reply_text)

            if not request.stream:
                return {"content": reply_text, "segments": [{"id": 0, "type": "text", "content": reply_text}]}

            async def quick_goal_sse():
                if goal_cmd["action"] == "clear":
                    yield _encode_sse({
                        "type": "goal_state_update",
                        "payload": {"status": "none"}
                    })
                elif curr_g:
                    yield _encode_sse({
                        "type": "goal_state_update",
                        "payload": curr_g.model_dump() if hasattr(curr_g, "model_dump") else curr_g.dict()
                    })
                yield _encode_sse({"type": "content", "text": reply_text})
                yield "data: [DONE]\n\n"

            return StreamingResponse(quick_goal_sse(), media_type="text/event-stream")
        elif goal_cmd["action"] == "resume":
            curr_g = get_session_goal(session)
            if curr_g and curr_g.status in ("paused", "blocked"):
                curr_g.status = "active"
                curr_g.blocked_reason = None
                set_session_goal(session, curr_g)
                last_act = curr_g.iterations[-1].next_action if curr_g.iterations else ""
                resume_prompt = (
                    f"【恢复目标自主推进 · 第 {curr_g.used_turns + 1}/{curr_g.max_turns} 轮】\n"
                    f"当前总目标：{curr_g.objective}\n"
                )
                if last_act:
                    resume_prompt += f"紧要动作：{last_act}\n"
                resume_prompt += "请立即针对上述目标与动作继续执行操作，无需闲聊客套。"
                request.message = resume_prompt

    route: Dict[str, Any] = {}

    prefilled_user_message = bool(route.get("prefilled_user_message"))
    prefilled_user_message_index = route.get("prefilled_user_message_index")

    # 方案 2：inline 路径在 LLM 调用前先将 user 持久化。
    # 以前是 LLM 流跑完之后才在 _finalize_chat_turn 里 append user，造成两个问题：
    # 1) 并发乱序：worker 回流 / cron / 走廊消息在本轮 LLM 还没跑完时写 history，
    #    本轮拿的 session_history 快照与最终落盘顺序不一致
    # 2) 失忆：同 session 后续请求取快照时看不到本轮未落盘的 user
    # 提前 append 后，prefilled_user_message=True 会让下游 _finalize_chat_turn 跳过
    # 重复 append，agent.chat 也传 user_message_already_in_history=True 让 build_messages 跳过
    # 末尾重复追加。
    if session and not prefilled_user_message:
        await session_mgr.append_message(
            session.id,
            "user",
            request.message,
            client_id=request.user_client_id,
        )
        prefilled_user_message = True
        prefilled_user_message_index = session.message_count

    if _is_acp_role:
        from backend.acp.runtime import get_chat_agent as _get_chat_agent
        agent = _get_chat_agent(agent_id)
    else:
        agent = get_agent(agent_id)
    # call_config 已在上方解析完毕（供附件 vision 判定与此处 use_call_config 共用）

    # 从 Session 恢复对话历史（不再覆盖 Agent 的 self.conversation_history）
    session_history = None
    if session:
        session_history = session.conversation_history.copy()

    # 传递 session_id 给 Agent（用于跨会话感知注入）
    effective_session_id = session.id if session else session_id
    if _is_acp_role:
        # ACP 原生角色不注入柳如烟记忆召回，保持纯净工作上下文
        recall_context, recall_message_span = None, None
    else:
        recall_context, recall_message_span = await _build_recall_context(
            session,
            request.message,
            agent,
        )

    if request.stream:
        turn_lock = _get_chat_turn_lock(effective_session_id)

        async def generate():
            nonlocal session_history
            current_user_message = request.message
            is_first_turn = True
            active_persistence_fn = None

            await turn_lock.acquire()
            try:
                if session:
                    session_history = session.conversation_history.copy()
                # ── 初始 Goal 状态实时下发 ──
                # 若当前会话存在目标（刚由 /goal 创建或处于 active 等状态），流式建立之初立即向前端推送 goal_state_update
                # 确保前端 GoalBar 在自主推演的第一时间挂载并显示进度动画，避免等到整轮推演完成/目标达成才突然弹出
                if session:
                    try:
                        from backend.goal_models import get_session_goal
                        init_g = get_session_goal(session)
                        if init_g and init_g.status != "none":
                            yield _encode_sse({
                                "type": "goal_state_update",
                                "payload": init_g.model_dump() if hasattr(init_g, "model_dump") else init_g.dict()
                            })
                    except Exception as _init_g_err:
                        logger.warning("[GOAL] 初始状态推送失败: %s", _init_g_err)

                while True:
                    full_response = ""
                    collected_segments: List[Dict[str, Any]] = []
                    collected_credits_used: Optional[float] = None
                    persistence_done = False

                    async def persist_if_needed(extra_note: Optional[str] = None) -> None:
                        """幂等持久化：正常完成 / 异常 / cancel 三条路径都调这里。

                        根因纪律（2026-05-16）：以前 _finalize_chat_turn 只在 [DONE] 出口和
                        AGENT_ERROR 分支调，CancelledError（用户点停止 / 浏览器关页）会让
                        generator 直接 unwind 到外层 except，整段 assistant 内容不写盘 →
                        重开会话只剩 user 一条消息。这个 helper 收口三条出口，
                        generator 任意路径退出前都至少写一次。
                        """
                        nonlocal persistence_done
                        if persistence_done:
                            return
                        persistence_done = True
                        try:
                            if extra_note:
                                try:
                                    from backend.tools.builtin.ask_user_question_tool import (
                                        mark_pending_ask_segments_cancelled,
                                    )
                                    mark_pending_ask_segments_cancelled(
                                        collected_segments,
                                        reason="interrupted",
                                    )
                                except Exception:
                                    pass
                            save_obj = _build_session_payload_from_segments(
                                collected_segments,
                                full_response,
                                agent_id=agent_id,
                            )
                            segments_list = list(save_obj.get("segments") or [])
                            save_text = full_response or ""
                            if extra_note:
                                segments_list.append({
                                    "id": len(segments_list),
                                    "type": "text",
                                    "content": f"\n\n⚠️ {extra_note}",
                                })
                                save_text = save_text + f"\n\n⚠️ {extra_note}"
                            # 空兜底：没有任何 segment 也没文本 → 写一条人话占位
                            if not segments_list and not save_text.strip():
                                fallback_text = "本轮回复中断了，可能是网络异常 / 模型空返回 / 工具被拦。请重试。"
                                segments_list = [{"id": 0, "type": "text", "content": fallback_text}]
                                save_text = fallback_text
                            save_obj["segments"] = segments_list
                            save_content = json.dumps(save_obj, ensure_ascii=False)
                            # 用 shield 防 finalize 过程中被二次 cancel 切断（shutil/await 写盘可被打断）
                            await asyncio.shield(_finalize_chat_turn(
                                session_mgr=session_mgr,
                                session=session,
                                agent=agent,
                                agent_id=agent_id,
                                user_message=current_user_message,
                                assistant_text=save_text,
                                assistant_payload_json=save_content,
                                assistant_segments=segments_list,
                                prefilled_user_message=True,
                                prefilled_user_message_index=prefilled_user_message_index if is_first_turn else (session.message_count if session else None),
                                recall_message_span=recall_message_span if is_first_turn else None,
                                user_client_id=request.user_client_id if is_first_turn else None,
                                assistant_client_id=request.client_id if is_first_turn else None,
                                credits_used=collected_credits_used,
                            ))
                        except Exception as save_exc:
                            logger.error("[CHAT-PERSIST] finalize failed: %s", save_exc)

                    active_persistence_fn = persist_if_needed

                    # ── 双生产者合流：agent 主事件流 + sse_manager 旁路事件（子代理） ──
                    merged_queue: asyncio.Queue = asyncio.Queue(maxsize=2000)
                    AGENT_SENTINEL = "agent_done"
                    AGENT_ERROR = "agent_error"

                    async def pump_agent():
                        """消费 agent.chat() 的事件流"""
                        _wd_token = None
                        _ask_interactive_token = None
                        _perm_token = None
                        try:
                            if session:
                                ws_dir = session.get_workspace_directory()
                                if ws_dir:
                                    from backend.tools.builtin.file_tools import _current_working_directory_var
                                    _wd_token = _current_working_directory_var.set(ws_dir)
                            # ask_user_question 阻塞等待只在网页端 SSE 会话生效：
                            # 标记"用户在场"，渠道号 / cron / 子代理不设此标记。
                            from backend.tools.builtin.ask_user_question_tool import _INTERACTIVE_TURN as _ASK_INTERACTIVE
                            _ask_interactive_token = _ASK_INTERACTIVE.set(True)
                            # 注入会话级执行权限档位（readonly / confirm / auto）
                            from backend.tools.defense.permission_gate import (
                                EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR,
                                normalize_permission_mode as _norm_perm,
                                set_session_auto_approved as _set_session_auto_approved,
                            )
                            _eff_perm = _norm_perm(request.permission_mode)
                            _perm_token = _PERM_MODE_VAR.set(_eff_perm)
                            if _eff_perm in ("readonly", "confirm") and effective_session_id:
                                _set_session_auto_approved(effective_session_id, False)
                            # use_call_config 注入 per-request cfg；call_config=None
                            # 时 no-op → LLMClient fallback 到 self 字段（老行为）。
                            cur_session_history = session.conversation_history.copy() if session else None
                            from backend.llm_client import use_context_window, use_reasoning_effort
                            _is_acp_turn = getattr(agent, "is_acp", False)
                            _eff_reasoning = None if _is_acp_turn else request.reasoning_effort
                            _eff_ctx_window = None if _is_acp_turn else request.context_window
                            with use_call_config(call_config), use_reasoning_effort(_eff_reasoning), use_context_window(_eff_ctx_window):
                                _extra_chat_kw = (
                                    {
                                        "requested_model": request.model or (getattr(session, "model", None) if session else None),
                                        "attachments": _attachments,
                                    }
                                    if getattr(agent, "is_acp", False)
                                    else {}
                                )
                                async for event in agent.chat(
                                    current_user_message,
                                    stream=True,
                                    session_id=effective_session_id,
                                    conversation_history=cur_session_history,
                                    recall_context=recall_context if is_first_turn else None,
                                    defer_refine=True,
                                    user_message_already_in_history=True,
                                    **_extra_chat_kw,
                                ):
                                    await merged_queue.put(("agent", event))
                        except Exception as e:
                            await merged_queue.put((AGENT_ERROR, e))
                        finally:
                            if _perm_token is not None:
                                try:
                                    from backend.tools.defense.permission_gate import (
                                        EXECUTION_PERMISSION_MODE as _PERM_MODE_VAR,
                                        cancel_pending_approvals_for_session as _cancel_perm,
                                    )
                                    _PERM_MODE_VAR.reset(_perm_token)
                                    _cancel_perm(effective_session_id)
                                except Exception:
                                    pass
                            if _ask_interactive_token is not None:
                                try:
                                    from backend.tools.builtin.ask_user_question_tool import (
                                        _INTERACTIVE_TURN as _ASK_INTERACTIVE,
                                        cancel_pending_asks_for_session as _cancel_asks,
                                    )
                                    _ASK_INTERACTIVE.reset(_ask_interactive_token)
                                    if effective_session_id:
                                        _cancel_asks(effective_session_id, reason="turn_ended")
                                except Exception:
                                    pass
                            if _wd_token is not None:
                                try:
                                    from backend.tools.builtin.file_tools import _current_working_directory_var
                                    _current_working_directory_var.reset(_wd_token)
                                except Exception:
                                    pass
                            await merged_queue.put((AGENT_SENTINEL, None))

                    async def pump_sidecar():
                        """消费 sse_manager 旁路事件（engine.spawn 在工具 await 内推送时，此协程不阻塞）。"""
                        try:
                            last_event_id = None
                            client_last_event_id = (
                                http_request.headers.get("last-event-id")
                                if http_request is not None else None
                            )
                            if client_last_event_id:
                                try:
                                    last_event_id = int(client_last_event_id)
                                except ValueError:
                                    pass
                            async for event in sse_manager.subscribe(effective_session_id, last_event_id=last_event_id):
                                await merged_queue.put(("sidecar", event))
                        except asyncio.CancelledError:
                            raise
                        except Exception as e:
                            logger.error("[SSE-SIDECAR] error: %s", e)

                    agent_task = asyncio.create_task(pump_agent())
                    sidecar_task = asyncio.create_task(pump_sidecar())

                    agent_error: Optional[Exception] = None
                    try:
                        agent_finished = False
                        # main agent 结束就退出循环立刻 finalize。
                        # 之前 `while ... or route_sidecars:` 会让 main 本轮 finalize 被旁路事件拖住，
                        # transcript 里子任务交付可能排在 main spawn 决策前面，历史看着像
                        # "AI 先长篇分析、再说要派子任务"，倒因为果。
                        while not agent_finished:
                            kind, item = await merged_queue.get()
                            if kind == AGENT_SENTINEL:
                                agent_finished = True
                                continue
                            if kind == AGENT_ERROR:
                                agent_error = item
                                agent_finished = True
                                try:
                                    from backend.llm_client import _classify_llm_exception
                                    _err_type = type(item).__name__
                                    _err_str = str(item) if item is not None else ""
                                    _kind, _friendly = _classify_llm_exception(_err_type, _err_str)
                                    yield _encode_sse({
                                        "type": "system_notice",
                                        "kind": _kind,
                                        "content": _friendly,
                                        "payload": {
                                            "error_type": _err_type,
                                            "error_message": _err_str,
                                        },
                                    })
                                    if _kind != "llm_provider_error":
                                        yield _encode_sse({
                                            "type": "content",
                                            "text": (
                                                f"\n\n⚠️ {_friendly}\n\n"
                                                f"**原始错误**：`{_err_type}`\n\n"
                                                f"```\n{_err_str}\n```"
                                            ),
                                        })
                                    else:
                                        yield _encode_sse({
                                            "type": "content",
                                            "text": f"\n\n⚠️ {_friendly}",
                                        })
                                except Exception as _emit_exc:
                                    logger.warning("[CHAT] AGENT_ERROR 路径 yield 用户可见事件失败（不致命）: %s", _emit_exc)
                                continue
                            if kind == "agent":
                                if isinstance(item, dict) and item.get("type") == "turn_usage" and item.get("credits_used") is not None:
                                    try:
                                        collected_credits_used = round(float(item["credits_used"]), 4)
                                    except (TypeError, ValueError):
                                        pass
                                payload = _build_runtime_transport_event(item, agent_id=agent_id)
                                if payload is None:
                                    continue
                                full_response += _collect_runtime_event(collected_segments, item, agent_id=agent_id)
                                yield _encode_sse(payload)
                            elif kind == "sidecar":
                                yield encode_sse_event(item)
                    finally:
                        sidecar_task.cancel()
                        try:
                            await sidecar_task
                        except (asyncio.CancelledError, Exception):
                            pass
                        if not agent_task.done():
                            if not agent_finished:
                                # SSE 断连 / 用户点停止：立即释放挂起中的 ask 并取消 agent_task，
                                # 不再空等 1s 超时拖住 turn_lock 造成下轮消息落盘竞态。
                                try:
                                    from backend.tools.builtin.ask_user_question_tool import (
                                        cancel_pending_asks_for_session as _cancel_asks,
                                    )
                                    if effective_session_id:
                                        _cancel_asks(effective_session_id, reason="stream_cancelled")
                                except Exception:
                                    pass
                                agent_task.cancel()
                                try:
                                    await asyncio.wait_for(agent_task, timeout=0.5)
                                except (asyncio.CancelledError, asyncio.TimeoutError, Exception):
                                    pass
                            else:
                                try:
                                    await asyncio.wait_for(agent_task, timeout=1.0)
                                except (asyncio.TimeoutError, Exception):
                                    agent_task.cancel()

                    if agent_error is not None:
                        await persist_if_needed(
                            extra_note=f"本轮中途异常：{type(agent_error).__name__}: {agent_error}"
                        )
                        raise agent_error

                    if _needs_empty_assistant_fallback(collected_segments, full_response):
                        fallback_text = (
                            "本轮回复中断了，可能是网络异常 / 模型空返回 / 工具被拦。请重试。"
                        )
                        notice_ev = {
                            "type": "system_notice",
                            "kind": "empty_assistant_fallback",
                            "content": fallback_text,
                        }
                        content_ev = {"type": "content", "text": fallback_text}
                        full_response += _collect_runtime_event(collected_segments, notice_ev, agent_id=agent_id)
                        full_response += _collect_runtime_event(collected_segments, content_ev, agent_id=agent_id)
                        yield _encode_sse(notice_ev)
                        yield _encode_sse(content_ev)

                    # ── Goal 模式单轮验收与状态驱动 ──
                    should_continue_goal = False
                    next_turn_prompt = ""
                    try:
                        from backend.goal_models import get_session_goal, set_session_goal, GoalIteration
                        from backend.goal_evaluator import evaluate_goal_turn
                        from backend.llm_client import get_llm_client
                        from backend.tools.builtin.ask_user_question_tool import has_unanswered_or_ended_ask
                        current_goal = get_session_goal(session) if session else None
                        if current_goal and current_goal.status == "active" and not has_unanswered_or_ended_ask(collected_segments):
                            current_goal.used_turns += 1

                            # 1. 轮次上限预算熔断（Budget Guard）
                            if current_goal.used_turns >= current_goal.max_turns:
                                current_goal.status = "blocked"
                                current_goal.blocked_reason = f"已达单次最大轮次上限（{current_goal.max_turns} 轮），自动熔断暂停"
                                set_session_goal(session, current_goal)
                                yield _encode_sse({
                                    "type": "goal_state_update",
                                    "payload": current_goal.model_dump() if hasattr(current_goal, "model_dump") else current_goal.dict()
                                })
                                halt_msg = f"\n\n⚠️ **目标已暂停**：已连续自主推进 {current_goal.max_turns} 轮。为保护您的额度，系统已自动暂停，随时可输入 `/goal resume` 继续。"
                                full_response += halt_msg
                                collected_segments.append({"id": len(collected_segments), "type": "text", "content": halt_msg})
                                yield _encode_sse({"type": "content", "text": halt_msg})
                            else:
                                # 2. 提取本轮工具执行证据
                                evidence_snippets = []
                                for seg in collected_segments:
                                    if seg.get("type") in ("tool_result", "tool_call_result"):
                                        c = str(seg.get("content") or "")
                                        if c:
                                            evidence_snippets.append(c[-500:])
                                tool_evidence = "\n---\n".join(evidence_snippets)

                                # 3. 运行独立验收评估器
                                eval_llm = None
                                try:
                                    eval_llm = get_llm_client()
                                except Exception:
                                    pass

                                eval_res = await evaluate_goal_turn(
                                    objective=current_goal.objective,
                                    tool_evidence=tool_evidence,
                                    assistant_reply=full_response,
                                    llm_client=eval_llm
                                )

                                iteration = GoalIteration(
                                    iteration_index=current_goal.used_turns,
                                    next_action=eval_res["next_action"],
                                    evidence=eval_res["evidence"],
                                    summary=eval_res["summary"],
                                    timestamp=time.time()
                                )
                                current_goal.iterations.append(iteration)

                                if eval_res["status"] == "completed":
                                    current_goal.status = "completed"
                                    current_goal.final_evidence = eval_res["evidence"]
                                    set_session_goal(session, current_goal)
                                    yield _encode_sse({
                                        "type": "goal_state_update",
                                        "payload": current_goal.model_dump() if hasattr(current_goal, "model_dump") else current_goal.dict()
                                    })
                                    finish_msg = "\n\n🎯 **目标已达成！** 所有客观条件均已核验通过。"
                                    full_response += finish_msg
                                    collected_segments.append({"id": len(collected_segments), "type": "text", "content": finish_msg})
                                    yield _encode_sse({"type": "content", "text": finish_msg})
                                elif eval_res["status"] == "blocked":
                                    current_goal.status = "blocked"
                                    current_goal.blocked_reason = eval_res["next_action"]
                                    set_session_goal(session, current_goal)
                                    yield _encode_sse({
                                        "type": "goal_state_update",
                                        "payload": current_goal.model_dump() if hasattr(current_goal, "model_dump") else current_goal.dict()
                                    })
                                    block_msg = f"\n\n🛑 **目标遇到阻碍暂停**：{eval_res['next_action']}"
                                    full_response += block_msg
                                    collected_segments.append({"id": len(collected_segments), "type": "text", "content": block_msg})
                                    yield _encode_sse({"type": "content", "text": block_msg})
                                else:
                                    # continue 状态：停滞检测
                                    if len(current_goal.iterations) >= 2 and current_goal.iterations[-1].summary == current_goal.iterations[-2].summary:
                                        current_goal.consecutive_stagnations += 1
                                        if current_goal.consecutive_stagnations >= 3:
                                            current_goal.status = "blocked"
                                            current_goal.blocked_reason = "连续 3 轮未检测到新的实质性进展，自动暂停防空转"
                                    else:
                                        current_goal.consecutive_stagnations = 0

                                    set_session_goal(session, current_goal)
                                    yield _encode_sse({
                                        "type": "goal_state_update",
                                        "payload": current_goal.model_dump() if hasattr(current_goal, "model_dump") else current_goal.dict()
                                    })
                                    if current_goal.status == "blocked":
                                        stagnate_msg = f"\n\n⚠️ **目标暂停**：{current_goal.blocked_reason}。您可以指导方向后输入 `/goal resume` 继续。"
                                        full_response += stagnate_msg
                                        collected_segments.append({"id": len(collected_segments), "type": "text", "content": stagnate_msg})
                                        yield _encode_sse({"type": "content", "text": stagnate_msg})
                                    else:
                                        step_msg = (
                                            f"\n\n> 🎯 **目标推进中**（第 {current_goal.used_turns}/{current_goal.max_turns} 轮）\n"
                                            f"> **上轮结论**：{eval_res['summary']}\n"
                                            f"> **下一步动作**：{eval_res['next_action']}\n"
                                        )
                                        full_response += step_msg
                                        collected_segments.append({"id": len(collected_segments), "type": "text", "content": step_msg})
                                        yield _encode_sse({"type": "content", "text": step_msg})

                                        should_continue_goal = True
                                        next_turn_prompt = (
                                            f"【目标持续自主推进 · 第 {current_goal.used_turns + 1}/{current_goal.max_turns} 轮】\n"
                                            f"当前总目标：{current_goal.objective}\n"
                                            f"上一轮客观结论：{eval_res['summary']}\n"
                                            f"本轮紧要动作：{eval_res['next_action']}\n"
                                            f"请立即针对上述动作继续执行操作，无需闲聊客套。"
                                        )
                    except Exception as _goal_loop_exc:
                        logger.warning("[GOAL-LOOP] 验收环处理异常（不中断主流程）: %s", _goal_loop_exc)

                    # 正常完成本轮持久化（幂等）
                    await persist_if_needed()

                    # 检查是否继续下一轮 Goal 推演
                    if not should_continue_goal:
                        break

                    # 准备进入下一轮
                    is_first_turn = False
                    current_user_message = next_turn_prompt
                    if session:
                        await session_mgr.append_message(session.id, "user", current_user_message)
                    yield _encode_sse({
                        "type": "content",
                        "text": f"\n\n---\n\n🔄 **启动第 {current_goal.used_turns + 1} 轮自主推演...**\n\n",
                    })

                yield "data: [DONE]\n\n"

            except asyncio.CancelledError:
                # 用户点停止 / 浏览器关页 / 网络断 → SSE generator 被 cancel
                try:
                    from backend.goal_models import get_session_goal, set_session_goal
                    if session:
                        curr_g = get_session_goal(session)
                        if curr_g and curr_g.status == "active":
                            curr_g.status = "paused"
                            set_session_goal(session, curr_g)
                            logger.info("[GOAL] 检测到用户中断，已将活跃目标自动置为 paused 并安全落盘")
                except Exception as _g_exc:
                    logger.warning("[GOAL] CancelledError 转 pause 失败: %s", _g_exc)

                # 持久化已收到的 segments，再让 cancel 正常 propagate（uvicorn 期望）
                try:
                    if active_persistence_fn:
                        await active_persistence_fn(extra_note="本轮被中断（用户停止 / 连接断开）")
                except Exception:
                    pass
                raise
            except Exception as e:
                import traceback
                tb = traceback.format_exc()
                logger.error("[ERROR] Chat exception: %s", tb)
                try:
                    from backend.goal_models import get_session_goal, set_session_goal
                    if session:
                        curr_g = get_session_goal(session)
                        if curr_g and curr_g.status == "active":
                            curr_g.status = "paused"
                            curr_g.blocked_reason = f"推演异常中断: {e}"
                            set_session_goal(session, curr_g)
                            logger.info("[GOAL] 检测到系统异常，已将活跃目标自动置为 paused 并安全落盘")
                except Exception as _g_exc:
                    logger.warning("[GOAL] Exception 转 pause 失败: %s", _g_exc)

                err_text = str(e) or ""
                is_benign_cleanup = (
                    isinstance(e, RuntimeError)
                    and "event loop is closed" in err_text.lower()
                )
                if is_benign_cleanup:
                    logger.warning("[ERROR] 识别为 cleanup 阶段延迟异常（数据已写盘），降级为 [DONE]")
                    yield "data: [DONE]\n\n"
                else:
                    try:
                        if active_persistence_fn:
                            await active_persistence_fn(
                                extra_note=f"本轮异常：{type(e).__name__}: {e}"
                            )
                    except Exception:
                        pass
                    err_payload: Dict[str, Any] = {"error": str(e)}
                    if os.environ.get("LIURUYAN_DEBUG_TRACEBACK") == "1":
                        err_payload["traceback"] = tb
                    yield f"data: {json.dumps(err_payload)}\n\n"
            finally:
                try:
                    if active_persistence_fn:
                        try:
                            await active_persistence_fn(extra_note="本轮异常退出（未知原因）")
                        except Exception:
                            pass
                finally:
                    turn_lock.release()

        return StreamingResponse(generate(), media_type="text/event-stream")
    else:
        response_text = ""
        collected_segments: List[Dict[str, Any]] = []
        _wd_token = None
        if session:
            ws_dir = session.get_workspace_directory()
            if ws_dir:
                from backend.tools.builtin.file_tools import _current_working_directory_var
                _wd_token = _current_working_directory_var.set(ws_dir)
        collected_credits_nonstream: Optional[float] = None
        try:
            # use_call_config 注入 per-request cfg；call_config=None 时 no-op。
            from backend.llm_client import use_context_window, use_reasoning_effort
            _is_acp_turn_ns = getattr(agent, "is_acp", False)
            _eff_reasoning_ns = None if _is_acp_turn_ns else request.reasoning_effort
            _eff_ctx_window_ns = None if _is_acp_turn_ns else request.context_window
            with use_call_config(call_config), use_reasoning_effort(_eff_reasoning_ns), use_context_window(_eff_ctx_window_ns):
                _extra_chat_kw_ns = (
                    {
                        "requested_model": request.model or (getattr(session, "model", None) if session else None),
                        "attachments": _attachments,
                    }
                    if getattr(agent, "is_acp", False)
                    else {}
                )
                async for event in agent.chat(
                    request.message,
                    stream=False,
                    session_id=effective_session_id,
                    conversation_history=session_history,
                    recall_context=recall_context,
                    defer_refine=True,
                    user_message_already_in_history=prefilled_user_message,
                    **_extra_chat_kw_ns,
                ):
                    if isinstance(event, dict) and event.get("type") == "turn_usage" and event.get("credits_used") is not None:
                        try:
                            collected_credits_nonstream = round(float(event["credits_used"]), 4)
                        except (TypeError, ValueError):
                            pass
                    response_text += _collect_runtime_event(collected_segments, event, agent_id=agent_id)
        finally:
            if _wd_token is not None:
                try:
                    from backend.tools.builtin.file_tools import _current_working_directory_var
                    _current_working_directory_var.reset(_wd_token)
                except Exception:
                    pass

        # ── Goal 模式单轮验收与状态保存（非流式） ──
        try:
            from backend.goal_models import get_session_goal, set_session_goal, GoalIteration
            from backend.goal_evaluator import evaluate_goal_turn
            from backend.llm_client import get_llm_client
            current_goal = get_session_goal(session) if session else None
            if current_goal and current_goal.status == "active":
                current_goal.used_turns += 1

                if current_goal.used_turns >= current_goal.max_turns:
                    current_goal.status = "blocked"
                    current_goal.blocked_reason = f"已达单次最大轮次上限（{current_goal.max_turns} 轮），自动熔断暂停"
                    set_session_goal(session, current_goal)
                    halt_msg = f"\n\n⚠️ **目标已暂停**：已连续自主推进 {current_goal.max_turns} 轮。为保护您的额度，系统已自动暂停，随时可输入 `/goal resume` 继续。"
                    response_text += halt_msg
                    collected_segments.append({"id": len(collected_segments), "type": "text", "content": halt_msg})
                else:
                    evidence_snippets = []
                    for seg in collected_segments:
                        if seg.get("type") in ("tool_result", "tool_call_result"):
                            c = str(seg.get("content") or "")
                            if c:
                                evidence_snippets.append(c[-500:])
                    tool_evidence = "\n---\n".join(evidence_snippets)

                    eval_llm = None
                    try:
                        eval_llm = get_llm_client()
                    except Exception:
                        pass

                    eval_res = await evaluate_goal_turn(
                        objective=current_goal.objective,
                        tool_evidence=tool_evidence,
                        assistant_reply=response_text,
                        llm_client=eval_llm
                    )

                    iteration = GoalIteration(
                        iteration_index=current_goal.used_turns,
                        next_action=eval_res["next_action"],
                        evidence=eval_res["evidence"],
                        summary=eval_res["summary"],
                        timestamp=time.time()
                    )
                    current_goal.iterations.append(iteration)

                    if eval_res["status"] == "completed":
                        current_goal.status = "completed"
                        current_goal.final_evidence = eval_res["evidence"]
                        set_session_goal(session, current_goal)
                        finish_msg = "\n\n🎯 **目标已达成！** 所有客观条件均已核验通过。"
                        response_text += finish_msg
                        collected_segments.append({"id": len(collected_segments), "type": "text", "content": finish_msg})
                    elif eval_res["status"] == "blocked":
                        current_goal.status = "blocked"
                        current_goal.blocked_reason = eval_res["next_action"]
                        set_session_goal(session, current_goal)
                        block_msg = f"\n\n🛑 **目标遇到阻碍暂停**：{eval_res['next_action']}"
                        response_text += block_msg
                        collected_segments.append({"id": len(collected_segments), "type": "text", "content": block_msg})
                    else:
                        if len(current_goal.iterations) >= 2 and current_goal.iterations[-1].summary == current_goal.iterations[-2].summary:
                            current_goal.consecutive_stagnations += 1
                            if current_goal.consecutive_stagnations >= 3:
                                current_goal.status = "blocked"
                                current_goal.blocked_reason = "连续 3 轮未检测到新的实质性进展，自动暂停防空转"
                        else:
                            current_goal.consecutive_stagnations = 0

                        set_session_goal(session, current_goal)
                        if current_goal.status == "blocked":
                            stagnate_msg = f"\n\n⚠️ **目标暂停**：{current_goal.blocked_reason}。您可以指导方向后输入 `/goal resume` 继续。"
                            response_text += stagnate_msg
                            collected_segments.append({"id": len(collected_segments), "type": "text", "content": stagnate_msg})
                        else:
                            step_msg = (
                                f"\n\n> 🎯 **目标推进中**（第 {current_goal.used_turns}/{current_goal.max_turns} 轮）\n"
                                f"> **上轮结论**：{eval_res['summary']}\n"
                                f"> **下一步动作**：{eval_res['next_action']}\n"
                            )
                            response_text += step_msg
                            collected_segments.append({"id": len(collected_segments), "type": "text", "content": step_msg})
        except Exception as _g_nonstream_exc:
            logger.warning("[GOAL-NONSTREAM] 验收处理异常: %s", _g_nonstream_exc)

        save_obj = _build_session_payload_from_segments(
            collected_segments,
            response_text,
            agent_id=agent_id,
        )
        # 同 stream 路径的防御：空 segment 时写 fallback，避免 transcript 鬼条目。
        if not save_obj.get("segments") and not (response_text or "").strip():
            fallback_text = (
                "本轮回复中断了，可能是网络异常 / 模型空返回 / 工具被拦。请重试。"
            )
            response_text = fallback_text
            save_obj = {
                "segments": [
                    {"id": 0, "type": "text", "content": fallback_text}
                ],
            }
        save_content = json.dumps(save_obj, ensure_ascii=False)

        await _finalize_chat_turn(
            session_mgr=session_mgr,
            session=session,
            agent=agent,
            agent_id=agent_id,
            user_message=request.message,
            assistant_text=response_text,
            assistant_payload_json=save_content,
            assistant_segments=save_obj.get("segments"),
            prefilled_user_message=prefilled_user_message,
            prefilled_user_message_index=prefilled_user_message_index,
            recall_message_span=recall_message_span,
            user_client_id=request.user_client_id,
            assistant_client_id=request.client_id,
            credits_used=collected_credits_nonstream,
        )

        nonstream_resp: Dict[str, Any] = {"content": response_text, "segments": save_obj["segments"]}
        if collected_credits_nonstream is not None:
            nonstream_resp["credits_used"] = collected_credits_nonstream
        return nonstream_resp



# ----- 消息块转换与会话分页组装 → backend/message_blocks.py（保留 main.py 兼容导出） -----
from backend.message_blocks import (
    _extract_message_segments,
    _segments_to_anthropic_blocks,
    _hydrate_segments_tool_exec_meta,
    _anthropic_blocks_to_segments,
    _build_session_response_messages,
    _is_v3_tool_result_user_entry,
    _index_session_message_spans,
    _build_session_response_payload,
)

# ----- 多会话管理 / Goal / Workspace / @ Scope / 清空历史 → backend/routes/sessions_routes.py -----
from backend.routes.sessions_routes import (
    router as _sessions_router,
    SessionCreate,
    list_sessions,
    create_session,
    search_sessions,
    get_session,
    delete_session,
    update_session_title,
    truncate_session,
    edit_session_message,
    delete_session_message,
    get_session_workspace,
    update_session_workspace,
    update_session_project,
    get_session_goal_api,
    update_session_goal_api,
    match_context_scope,
    get_session_awareness,
    reactivate_session,
    clear_history,
)
app.include_router(_sessions_router)


# ----- 记忆系统 API：/memory/* → 已拆分到 backend/routes/memory_routes.py -----
# （路径与行为不变；见上方 include_router(_memory_router)）


# ----- 模型管理 API：/models/* ----
# 从 main.py 拆出（路由瘦身），路径与行为不变。handler 均函数内惰性 import。
from backend.routes import models_router as _models_router
app.include_router(_models_router)


# ----- 智能体核心 API：/agents/*（模板 / 头像 / CRUD）----
# 从 main.py 拆出（路由瘦身），路径与行为不变。
from backend.routes import agents_router as _agents_router
app.include_router(_agents_router)


# ----- 智能体状态 API：/agents/{id}/（情感 / 面具 / 文件 / 模板同步）----
# 从 main.py 拆出（路由瘦身），路径与行为不变。
from backend.routes import agent_state_router as _agent_state_router
app.include_router(_agent_state_router)


# ----- 技能管理 API：/skills/* · /skill-packs/* · /agents/{id}/skills* ----
# 从 main.py 拆出（路由瘦身），路径与行为不变。
from backend.routes import skills_router as _skills_router
app.include_router(_skills_router)


# ----- 导入/导出 API：/export/* · /import/archive ----
# 从 main.py 拆出（路由瘦身），路径与行为不变。
from backend.routes import export_import_router as _export_import_router
app.include_router(_export_import_router)


# ----- Cron jobs API：/cron/jobs* ----
from backend.routes import cron_router as _cron_router
app.include_router(_cron_router)


# ----- 用户档案 API：/user/profile ----
from backend.routes import user_profile_router as _user_profile_router
app.include_router(_user_profile_router)


# ----- 场景编排 API：/social/scenes* ----
from backend.routes import social_scenes_router as _social_scenes_router
app.include_router(_social_scenes_router)


# ----- 协作社交 API：/social/consult + /social/collab-chat ----
from backend.routes import social_collab_router as _social_collab_router
app.include_router(_social_collab_router)

# ----- 自主协作运行时 API：/social/collab-runs/* ----
from backend.routes.collab_autonomous_routes import router as _collab_autonomous_router
app.include_router(_collab_autonomous_router)

# ----- 趣味游戏局运行时 API：/social/games/* ----
from backend.routes.collab_game_routes import router as _collab_game_router
app.include_router(_collab_game_router)


# ----- 技能管理 API：/skills/* · /skill-packs/* · /agents/{id}/skills* → 已拆分到 backend/routes/skills_routes.py -----
# （路径与行为不变；见上方 include_router(_skills_router)）


# ====== 模型管理 API：/models/* → 已拆分到 backend/routes/models_routes.py ======
# （路径与行为不变；见上方 include_router(_models_router)）


# ----- Guardian 权限配置（路由抖到 backend/guardian_routes.py 进 Guardian 红区，避免角色自进化改 main.py 偷换权限）-----
from backend.guardian_routes import router as _guardian_router
app.include_router(_guardian_router)


# ----- v2 channels web routes（E-4'b：POST inbound + GET outbound SSE）-----
# 默认 OFF；LIURUYAN_V2_CHANNELS=1 + LIURUYAN_V2_CHANNELS_WEB=1 时端点才有
# 真行为，否则返 503（见 routes/channels_web.py）。即使 flag OFF 也安装路由
# 让 endpoint 存在 + 返 503——这跟 lifespan 装配解耦，flag 切换不需要重启。
from backend.routes import channels_web_router as _channels_web_router
app.include_router(_channels_web_router)


# ----- v2 模型配置 P1：providers CRUD（GET/POST/PUT/DELETE /providers）-----
from backend.routes import providers_router as _providers_router
app.include_router(_providers_router)


# ----- 语音流式输入（voice_stream 孤立包）：WS /voice/stream/ws + GET /voice/stream/config
# 零污染装配：删除本功能时还原此处 2 行 + 删 backend/voice_stream/ 目录 +
# 前端 frontend/src/voice/ 目录 + 还原 ChatInputBottomToolbar.tsx 3 行接线即可。
# 协议：DashScope realtime ASR（run-task → task-started → 二进制音频 → result-generated
# → finish-task → task-finished），设计见 docs/architecture_spec.md
from backend.voice_stream.routes import router as _voice_stream_router
app.include_router(_voice_stream_router)


# ----- 语音转写（voice_transcription 孤立包）：GET/PUT /voice/transcription/config + POST /transcribe
# 零污染装配：删除 backend/voice_transcription/ 目录时自动静默跳过（或直接还原此处几行）。
try:
    from backend.voice_transcription.routes import router as _voice_transcription_router
    app.include_router(_voice_transcription_router)
except ImportError:
    pass


# ----- 搜索引擎设置：GET/PUT /settings/search（Tavily key，柳如烟+内容模块共用）----
from backend.routes import search_router as _search_router
app.include_router(_search_router)


# ----- Fast Context 设置：GET/PUT /settings/fast-context（模型模式、自定义模型、Devin凭据）----
from backend.routes import fast_context_router as _fast_context_router
app.include_router(_fast_context_router)


# ----- TTS 语音输出：POST /tts/synthesize + GET/PUT /tts/config + POST /tts/test ----
# 零污染装配：删除 TTS 时此处 2 行 + backend/tts/ + backend/routes/tts_routes.py +
# backend/utils/should_speak.py + 前端 TTSPane.tsx + VoiceSettings.tsx 子标签即可
# 完全撤除。设计文档：docs/architecture_spec.md
from backend.routes import tts_router as _tts_router
app.include_router(_tts_router)


# ----- 通用 LLM 工具：POST /utility/translate（思考块翻译按钮等）----------
# 不走 chat 会话流，独立 oneshot LLM 调用。沿用当前 session/agent 的 model
# 配置，不引第二个 model 选择器。设计文档：backend/routes/utility_routes.py
from backend.routes import utility_router as _utility_router
app.include_router(_utility_router)


# ----- 共创画布安全预览与会话资源端点（/canvas/ephemeral, /canvas/files, /sessions/{id}/canvas-*）----
from backend.routes import canvas_router as _canvas_router
app.include_router(_canvas_router)


# ----- Embedding 长期记忆配置：GET/PUT /embedding/config + /test + /stats + /reindex ----
# 默认禁用（./backend\embedding_config.py），用户在
# 设置面板配 provider/model 后启用，recall_memory 自动从 BM25 升级到向量混合检索。
from backend.routes import embedding_router as _embedding_router
app.include_router(_embedding_router)


# ----- 前端遥测收集：POST /debug/frontend_events （路径 A）---------------------
# 前端 main.tsx boot 启用 devTelemetry 后，console.error/warn + fetch/XHR + 全局错误
# 都批量上报到这里 → ~/.liuruyan/frontend_events.jsonl。AI 用 read_frontend_events
# 工具读取，让前端 bug 排查不再需要用户手动复制粘贴。设计文档：debug_routes.py 模块 docstring。
from backend.routes import debug_router as _debug_router
app.include_router(_debug_router)


# ----- .lry/ 工作区只读 API：GET /api/lry/* 给前端面板用 ----------
from backend.routes import lry_router as _lry_router
app.include_router(_lry_router)

# ----- 本地工作区 Git 分支 / Worktree 管理 API：/api/git/* ----------
from backend.routes import git_router as _git_router
app.include_router(_git_router)


# ----- 监控/诊断 API：/tools/stats* · /stats/prompt_cache · /debug/flags · /system/health ----
# 从 main.py 拆出（路由瘦身），路径与行为不变。handler 均函数内惰性 import，零模块级依赖。
from backend.routes import monitoring_router as _monitoring_router
app.include_router(_monitoring_router)


# ----- 任务管理 API：/tasks/* ----
# 从 main.py 拆出（路由瘦身），路径与行为不变。handler 惰性 import task_tools。
from backend.routes import task_router as _task_router
app.include_router(_task_router)


# ----- 记忆系统 API：/memory/* ----
# 从 main.py 拆出（路由瘦身），路径与行为不变。依赖 get_memory_manager / get_agent。
from backend.routes import memory_router as _memory_router
app.include_router(_memory_router)


# ----- v2 channels admin routes（E-5：CRUD + 启停，配 SettingsView/ChannelsSettings）-----
# 同 web routes 装配模式：LIURUYAN_V2_CHANNELS=0 时端点存在但返 503。
from backend.v2_channels_routes import router as _v2_channels_admin_router
app.include_router(_v2_channels_admin_router)


# ----- MCP 子系统 REST API（默认装配；运行行为由 LIURUYAN_MCP flag + bootstrap 决定）-----
# 即使 flag OFF 也安装路由——同 v2 channels 风格：端点存在不会 404，
# controller 没 bootstrap 时 list_servers 返空、add 操作仍持久化配置。
# 设计文档：docs/MCP_DESIGN.md
from backend.mcp_routes import router as _mcp_router
app.include_router(_mcp_router)


# ----- 工具检视台 + 白名单浅编辑（Tier 1 + Tier 2）-----
# 单一事实源是 backend.tools.builtin.clean_registry.registry。
# UI 只读 description / schema；只允许改 agent meta.json["tools"] 白名单。
# 设计契约见 backend/tools_inventory_routes.py 模块 docstring。
from backend.tools_inventory_routes import router as _tools_inventory_router
app.include_router(_tools_inventory_router)


# ----- Computer Use 控制面（M4b）-----
# 总开关 / 黑白名单 / 限流 / 立即停止 / 审计读取。
# 默认 policy.enabled=False；用户必须在 Settings → Computer Use 里显式开。
from backend.computer_use.routes import router as _computer_use_router
app.include_router(_computer_use_router)


# ----- ACP 外部 agent 状态（设置 → ACP 面板）-----
# GET /acp/external_agents 返回每个 ACP agent 当前是否可用 + 从哪借的 key + 缺什么。
# 设计文档：docs/acp_integration_design.md 修订 7（Phase 5.5c provider 借 key）
try:
    from backend.acp.routes import router as _acp_router
    app.include_router(_acp_router)
except Exception as _acp_router_exc:  # noqa: BLE001
    logger.warning("[ACP] routes registration failed (non-fatal): %s", _acp_router_exc)


# ----- LLM Gateway（对外网关；外部客户端通过本地 endpoint + token 用柳如烟 provider 池）-----
# 默认 enabled=false（~/.liuruyan/gateway_config.json）；用户在 UI 显式打开后才真生效。
# 完整设计：docs/GATEWAY.md ；隔离红线：网关端口隔离与安全沙箱规范
# 砍除流程：见隔离契约第三节"砍除清单"，5 步走人。
try:
    from backend.gateway import router as _gateway_router
    app.include_router(_gateway_router)
except Exception as _gateway_router_exc:  # noqa: BLE001
    logger.warning("[Gateway] routes registration failed (non-fatal): %s", _gateway_router_exc)


# ----- Remote Access 注册位置说明 -----
# M8a 的注册块（include_router + maybe_mount_frontend）已挪到 main.py 末尾、
# `if __name__ == "__main__":` 之前——StaticFiles 挂在 / 会拦截所有未注册路径，
# 必须晚于本文件中所有 `@app.get/post/...` 装饰器，否则 /health 等 API 会被 StaticFiles
# 抢先匹配返回 404（实际遇到过：line 3871 时期，line 3872+ 的 3000 多个 `@app.xxx`
# 路由全被静态资源 mount 抢走 → 手机访问黑屏 + 后端日志疯刷 GET /health 404）。
# 详见文件末尾 "Remote Access M8a 注册块" 段。


# ----- 实时事件 SSE & 统一多路复用 WebSocket（/events/global · /sessions/{sid}/events · /ws/events）→ backend/routes/events_routes.py -----
from backend.routes.events_routes import (
    router as _events_router,
    _GLOBAL_SSE_ALLOWED_TYPES,
    global_events_stream,
    session_events_stream,
    ws_events_endpoint,
)
app.include_router(_events_router)


async def _finalize_chat_turn(
    *,
    session_mgr,
    session,
    agent,
    agent_id: str,
    user_message: str,
    assistant_text: str,
    assistant_payload_json: str,
    assistant_segments: Optional[List[Dict]] = None,
    prefilled_user_message: bool,
    prefilled_user_message_index: Optional[int],
    recall_message_span: Optional[List[int]],
    user_client_id: Optional[str] = None,
    assistant_client_id: Optional[str] = None,
    credits_used: Optional[float] = None,
) -> None:
    """Persist one completed chat turn and run all session-level post-processing.

    Phase B/C/D 后续：写盘格式从自创 segments JSON string 切到 OpenAI ChatCompletion
    标准——assistant content 是纯文本，tool_calls 顶层数组，tool_result 单独成行。

    Args:
        assistant_payload_json: 旧格式 json.dumps({content, segments})，仍保留
            因为 trigger_refine_for_turn 等下游消费它（segments 解析后供记忆提炼）
        assistant_segments: 结构化 segments 列表（runtime_segments 输出）。
            提供时走新写盘路径（OpenAI std），不提供时降级写旧字符串格式。
            两种格式 rebuild_conversation_history 都能解。

    user_client_id / assistant_client_id 来自前端 ChatRequest，端到端追踪 dedup 用。
    """
    if not session:
        return

    before_count = session.message_count
    if not prefilled_user_message:
        await session_mgr.append_message(session.id, "user", user_message, client_id=user_client_id)

    if assistant_segments is not None:
        # 新格式写盘：OpenAI ChatCompletion 标准
        await session_mgr.append_assistant_structured(
            session.id,
            segments=assistant_segments,
            text=assistant_text,
            client_id=assistant_client_id,
            agent_id=agent_id,
            credits_used=credits_used,
        )
    else:
        # 兼容降级：调用方没传 segments → 走旧字符串路径
        await session_mgr.append_message(
            session.id, "assistant", assistant_payload_json, client_id=assistant_client_id
        )

    if prefilled_user_message and prefilled_user_message_index:
        current_span = [int(prefilled_user_message_index), session.message_count]
    else:
        current_span = [before_count + 1, before_count + 2]
    if recall_message_span:
        current_span = [min(recall_message_span[0], current_span[0]), current_span[1]]

    if getattr(agent, "is_acp", False):
        # ACP 工作角色不跑柳如烟记忆提炼、情感更新与面具系统
        return

    agent.trigger_refine_for_turn(
        user_message,
        assistant_text or assistant_payload_json,
        session_id=session.id,
        message_span=current_span,
        turn_events=assistant_segments,
    )


# 协作流式引擎 _stream_collab_agent_turn + consult/collab 持久化 helper
# → 已拆分到 backend/routes/social_collab_routes.py
# /social/consult → 已拆分到 backend/routes/social_collab_routes.py（见 include_router）
# /user/profile → 已拆分到 backend/routes/user_profile_routes.py
# （路径与行为不变；见上方 include_router）


# ====== 场景编排 API (Phase 3.3) ======

# SceneCreateRequest / SceneAdvanceRequest 已随 scenes 路由迁至 routes/social_scenes_routes.py


# CollabChatRequest 模型 → 已拆分到 backend/routes/social_collab_routes.py
# ----- 场景编排 API：/social/scenes* → 已拆分到 backend/routes/social_scenes_routes.py -----
# （路径与行为不变；见上方 include_router(_social_scenes_router)。collab-chat 仍在 main.py）


# /social/collab-chat → 已拆分到 backend/routes/social_collab_routes.py
# /social/collab-chat/{scene_id} (DELETE) → 已拆分到 backend/routes/social_collab_routes.py


# ----- open-folder / internal/shutdown / health / healthz / readyz → 已并入 backend/routes/chat_io_routes.py -----
# ----- /ws/events → 已并入 backend/routes/events_routes.py -----


# 启动入口
def _resolve_port(requested: int) -> int:
    """port=0 时向 OS 预借一个可用端口，随后立刻释放并交给 uvicorn 绑定。
    Windows 本地回环下竞态窗口极小，够用。"""
    if requested > 0:
        return requested
    import socket
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def run_server() -> None:
    """启动 uvicorn。被 `python backend/main.py` 和打包后的 _entry.py 两处调用。"""
    import argparse
    import uvicorn

    parser = argparse.ArgumentParser(description="柳如烟后端")
    # M8a：--host 默认值从 ~/.liuruyan/remote.json 读取（启用远程访问 → 0.0.0.0；否则 127.0.0.1）。
    # LIURUYAN_HOST 环境变量 > remote.json，让 ops/CI 显式覆盖始终生效。
    from backend.remote import _remote_host_default
    parser.add_argument("--host", default=os.environ.get("LIURUYAN_HOST") or _remote_host_default())
    parser.add_argument("--port", type=int, default=int(os.environ.get("LIURUYAN_PORT", "8001")))
    args = parser.parse_args()

    actual_port = _resolve_port(args.port)

    is_frozen = getattr(sys, "frozen", False) or "onefile_" in os.path.abspath(__file__).lower()
    prod_mode = is_frozen or os.environ.get("LIURUYAN_PROD") == "1"

    paths.seed_models_json_if_missing()
    paths.seed_templates_if_missing()
    paths.seed_skills_if_missing()
    os.environ["LIURUYAN_ACTUAL_PORT"] = str(actual_port)

    # Prod（PyInstaller 打包）传 app 对象；dev 永远走字符串形式让 uvicorn
    # 把它作为 backend.main package 导入，相对 import (`from .guardian import …`)
    # 才能正确 resolve。dev reload 默认 OFF。
    #
    # 历史教训：dev 默认开 uvicorn reload 时 watchdog 会监听 backend/ 下所有 .py。
    # 微澜（AI 角色）的工作内容就是改 backend/* 代码，每次她改完文件 watchdog 立刻
    # 重启进程 → 当前 streaming response 被截断 → 这一轮 assistant 落盘"半成品" →
    # 下一轮她读历史看不到自己干过什么，看起来像"失忆"。日志特征：
    #   "[Agent:xxx] 记忆提炼器已初始化" 反复出现（每次进程重启 lazy init 一次）
    # 设计稿 docs/architecture_spec.md §7.2
    # 把这条标了"已知不在范围"，但用户体感最大痛点。
    #
    # 改完代码要生效：Ctrl+C 杀掉这个 backend 窗口，重新 `python main.py`
    # 调试 hot reload 临时开：set LIURUYAN_DEV_RELOAD=1 && python main.py
    dev_reload = os.environ.get("LIURUYAN_DEV_RELOAD") == "1" and not prod_mode
    if prod_mode:
        # PyInstaller bundled：app 对象已经在当前进程构造好，直接传
        uvicorn.run(app, host=args.host, port=actual_port, reload=False)
    elif dev_reload:
        logger.info("[uvicorn] dev reload ENABLED (LIURUYAN_DEV_RELOAD=1)；改 backend/*.py 会触发进程重启，可能打断 streaming")
        uvicorn.run(
            "backend.main:app",
            host=args.host,
            port=actual_port,
            reload=True,
        )
    else:
        logger.info("[uvicorn] dev reload DISABLED；改 backend/*.py 后请 Ctrl+C 重启此窗口（LIURUYAN_DEV_RELOAD=1 可临时启用）")
        if __package__ == "backend":
            # 以 `python -m backend.main` 启动时已是 package 模式，直接传 app 对象，
            # 避免 uvicorn 二次 import backend.main 造成 3s+ 双重冷启动开销。
            uvicorn.run(app, host=args.host, port=actual_port, reload=False)
        else:
            # 兼容直接 `python main.py` 运行（__package__ 为空，需字符串导入让相对 import 生效）
            uvicorn.run(
                "backend.main:app",
                host=args.host,
                port=actual_port,
                reload=False,
            )


# ============================================================================
# Remote Access M8a 注册块（必须放在文件末尾——所有 @app.get/post/... 装饰器之后）
# ============================================================================
#
# 为什么放这里而不是 line 3863 那种"include_router 旁边"的位置：
#
# StaticFiles 用 `app.mount("/", ..., html=True)` 挂在根路径下，意思是"任何未匹配
# 到的 / 开头请求都 fallback 到前端 dist（再找不到就返 index.html）"。FastAPI/Starlette
# 路由匹配机制是"按 app.routes 列表顺序，first match wins"——所以 mount 必须晚于本文件
# 里所有 `@app.get(...)` / `@app.post(...)` 等装饰器，否则 mount 会被插在前面，把所有
# 后续注册的具体 API 路由全部抢先匹配掉。
#
# 历史教训：M8a 落地时这段代码原本写在 line 3863 附近，但 main.py 在它之后还有 3000+
# 行的 @app.xxx 装饰器，结果所有这些路由（含 /health /sessions /providers 等核心 API）
# 在请求时全部走 StaticFiles → 磁盘上没对应文件 → 全部 404。表现：
#   - 手机从 Tailscale 访问 → 黑窗体（前端 boot 调 /providers /sessions 全 404 卡死）
#   - 后端日志疯刷 `GET /health 404 Not Found`（前端 waitForBackend 在轮询）
#
# include_router(_remote_router) 单独挪过来也合理——保持"M8a 一切代码集中在一处"
# 的可读性。完整设计 docs/REMOTE_SPEC.md §5.4；隔离契约 远程安全隔离规范
# ============================================================================
# 算力账号模块动态装配（整目录删除时自动跳过，绝不阻断主干）
# 必须位于 maybe_mount_frontend(app) 之前挂载，避免被 StaticFiles 通配拦截
# ============================================================================
try:
    from backend.compute_accounts.router import router as _compute_accounts_router
    app.include_router(_compute_accounts_router, prefix="/api/compute-accounts", tags=["ComputeAccounts"])
    app.include_router(_compute_accounts_router, prefix="/api/pro/compute-accounts", tags=["ComputeAccounts-Legacy"])
    logger.info("[ComputeAccounts] 算力账号模块装配成功 (Google Antigravity Ready)")
except ImportError:
    logger.info("[ComputeAccounts] 未装载算力账号模块（当前为纯自定义模式）")
except Exception as _ca_exc:  # noqa: BLE001
    logger.warning("[ComputeAccounts] 算力账号模块装配异常 (non-fatal): %s", _ca_exc)

try:
    from backend.remote import router as _remote_router, maybe_mount_frontend
    app.include_router(_remote_router)
    maybe_mount_frontend(app)  # 条件挂载——找不到 dist 自动 skip（dev 模式正常路径）
except Exception as _remote_router_exc:  # noqa: BLE001
    logger.warning("[Remote] routes registration failed (non-fatal): %s", _remote_router_exc)



if __name__ == "__main__":
    run_server()
