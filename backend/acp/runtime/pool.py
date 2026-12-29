"""ACP 常驻进程池与会话生命周期管理（AcpHostPool）。

核心能力：
1. 进程复用：按 `(engine_id, include_customizations, use_sandbox)` 常驻官方 ACP 子进程，
   消除每轮冷启动延迟（agy 0.4s / codex 0.1s / claude 0.7s 首启后后续毫秒级响应）。
2. 会话绑定与冷恢复：
   - 内存热命中直接续用同一 `acp_session_id`
   - 进程重启 / 空闲回收后按持久化绑定走 `session/resume`（零重放）→ `session/load`（隔离重放）
   - 若上游不支持或找不到会话（或引擎声明 `fresh_handoff` 如 Gemini CLI），最多一次 `session/new`
     并标记 `needs_handoff=True` 由上层补发精简上下文移交。
3. 串行锁与并发限流：
   - 同一 `(lry_session_id, agent_id)` 严格串行投递 prompt（避免 agy ≥1.5 误触发插话或并发报错）
   - 同引擎全局并发信号量默认 3，避免议事厅并行瞬间打满官方订阅配额。
4. 健壮退出与崩溃自愈：
   - 后台 watcher 监控子进程退出，意外崩溃立刻唤醒所有挂起轮次并附 stderr 尾部日志，剔除死进程。
   - 空闲超时自动回收会话与空载进程；FastAPI shutdown 时调用 `close_all()` 干净回收进程树。
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from .accounts import DEFAULT_ACCOUNT_ID, build_account_launch_overrides, normalize_account_id
from .client import LiuruyanAcpHostClient, TurnChannel
from .engines import (
    AcpEngineSpec,
    build_clean_spawn_env,
    get_engine_spec,
    parse_capabilities_summary,
    pick_engine_mode,
    resolve_engine_argv,
    spawn_quiet_acp_process,
    update_probe_catalog_from_live_session,
)
from .translator import AcpConfigCatalog, extract_config_catalog

logger = logging.getLogger(__name__)

IDLE_SESSION_TTL_SEC = 20 * 60.0   # 单会话 20 分钟空闲回收
IDLE_HOST_TTL_SEC = 30 * 60.0      # 空载引擎进程 30 分钟空闲退出
REAPER_INTERVAL_SEC = 60.0
DEFAULT_MAX_CONCURRENT_PER_ENGINE = 3


class AcpAuthRequiredError(RuntimeError):
    """官方 CLI 尚未完成登录认证（ACP -32000）。"""

    def __init__(self, engine_id: str, message: str) -> None:
        super().__init__(message)
        self.engine_id = engine_id
        self.raw_message = message


class AcpEngineUnavailableError(RuntimeError):
    """引擎未安装或无法启动。"""


_SESSION_NOT_FOUND_PHRASES = (
    "session not found",
    "unknown session",
    "no such session",
    "session does not exist",
    "session expired",
    "session not loaded",
    "invalid session id",
    "session is closed",
    "session closed",
    "no rollout found",
    "thread not found",
    "unknown thread",
    "no such thread",
)


def is_session_not_found_error(
    exc: BaseException,
    acp_session_id: Optional[str] = None,
) -> bool:
    """判断异常是否表明上游 ACP 会话已失效/不存在（避免误判普通资源或工具报错）。"""
    from acp.exceptions import RequestError

    msg = str(exc or "").strip().lower()
    data = getattr(exc, "data", None)
    data_str = str(data or "").strip().lower() if data is not None else ""
    combined = f"{msg} {data_str}".strip()

    if any(phrase in combined for phrase in _SESSION_NOT_FOUND_PHRASES):
        return True

    sid_low = (acp_session_id or "").strip().lower()
    if sid_low and sid_low in combined and "not found" in combined:
        return True

    if isinstance(exc, RequestError) and exc.code == -32002:
        if "session" in combined or (sid_low and sid_low in combined):
            return True

    return False


@dataclass
class ManagedAcpSession:
    """绑定到一个 `(lry_session_id, agent_id)` 的原生 ACP 会话句柄。"""

    binding_key: Tuple[str, str]
    host: "AcpHostProcess"
    acp_session_id: str
    cwd: str
    catalog: AcpConfigCatalog
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    created_at: float = field(default_factory=time.monotonic)
    last_used_at: float = field(default_factory=time.monotonic)
    applied_model: Optional[str] = None
    applied_thought_level: Optional[str] = None
    applied_mode: Optional[str] = None
    is_fresh: bool = False
    needs_handoff: bool = False
    reused_from_cache: bool = False
    active_channel: Optional[TurnChannel] = None
    steer_tasks: List[asyncio.Task] = field(default_factory=list)


class AcpHostProcess:
    """单个常驻官方 ACP CLI 子进程及其连接。"""

    def __init__(
        self,
        *,
        host_key: Tuple[str, str, bool, bool],
        spec: AcpEngineSpec,
        exit_stack: contextlib.AsyncExitStack,
        conn: Any,
        proc: asyncio.subprocess.Process,
        client: LiuruyanAcpHostClient,
        capabilities: Dict[str, Any],
        agent_name: Optional[str],
        agent_version: Optional[str],
    ) -> None:
        self.host_key = host_key
        self.spec = spec
        self.exit_stack = exit_stack
        self.conn = conn
        self.proc = proc
        self.client = client
        self.capabilities = capabilities
        self.agent_name = agent_name
        self.agent_version = agent_version
        self.created_at = time.monotonic()
        self.last_used_at = time.monotonic()
        self.closed = False
        self._stderr_chunks: list[str] = []
        self._stderr_task: Optional[asyncio.Task] = None
        self._watch_task: Optional[asyncio.Task] = None

    @property
    def alive(self) -> bool:
        return not self.closed and self.proc.returncode is None

    def stderr_tail(self, max_chars: int = 400) -> str:
        joined = "".join(self._stderr_chunks).strip()
        return joined[-max_chars:] if joined else ""

    def start_monitors(self, on_dead: Any) -> None:
        self._stderr_task = asyncio.create_task(self._drain_stderr())
        self._watch_task = asyncio.create_task(self._watch_exit(on_dead))

    async def _drain_stderr(self) -> None:
        if self.proc.stderr is None:
            return
        try:
            while True:
                chunk = await self.proc.stderr.read(4096)
                if not chunk:
                    break
                text = chunk.decode("utf-8", errors="replace")
                self._stderr_chunks.append(text)
                if len(self._stderr_chunks) > 40:
                    self._stderr_chunks = self._stderr_chunks[-20:]
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def _watch_exit(self, on_dead: Any) -> None:
        try:
            rc = await self.proc.wait()
            if not self.closed:
                tail = self.stderr_tail(280)
                detail = f"：{tail}" if tail else ""
                err = RuntimeError(f"ACP 引擎 `{self.spec.name}` 进程意外退出 (code={rc}){detail}")
                logger.warning("[ACP-POOL] %s", err)
                self.client.fail_all_turns(err)
                on_dead(self)
        except asyncio.CancelledError:
            raise
        except Exception:
            pass

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        for t in (self._watch_task, self._stderr_task):
            if t and not t.done():
                t.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await t
        # 先尝试正常关闭 AsyncExitStack；若因跨 Task（如 _reaper_loop 或 shutdown）导致
        # anyio CancelScope 抛出 RuntimeError，必须兜底显式终止并收割 OS 子进程，杜绝孤儿泄漏。
        try:
            await self.exit_stack.aclose()
        except BaseException as exc:
            if isinstance(exc, asyncio.CancelledError):
                await self._force_terminate_proc()
                raise
            logger.debug("[ACP-POOL] exit_stack.aclose fallback to direct proc kill: %s", exc)
        if self.proc.returncode is None:
            await self._force_terminate_proc()

    async def _force_terminate_proc(self) -> None:
        if self.proc.returncode is not None:
            return
        try:
            if self.proc.stdin is not None:
                self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.terminate()
        except ProcessLookupError:
            return
        except Exception:
            pass
        try:
            await asyncio.wait_for(self.proc.wait(), timeout=2.0)
            return
        except Exception:
            pass
        # 优雅终止超时：按 PID 强制清理进程树（仅限该子进程 PID，绝不误杀其他进程）
        pid = getattr(self.proc, "pid", None)
        if os.name == "nt" and pid:
            try:
                import subprocess

                await asyncio.to_thread(
                    subprocess.run,
                    ["taskkill", "/F", "/T", "/PID", str(pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=0x08000000,
                    timeout=5,
                )
            except Exception:
                pass
        try:
            if self.proc.returncode is None:
                self.proc.kill()
                await asyncio.wait_for(self.proc.wait(), timeout=2.0)
        except Exception:
            pass


class AcpHostPool:
    """全局 ACP 进程池与会话管理器（通过 `get_acp_host_pool()` 获取单例）。"""

    def __init__(self, max_concurrent_per_engine: int = DEFAULT_MAX_CONCURRENT_PER_ENGINE) -> None:
        self._hosts: Dict[Tuple[str, str, bool, bool], AcpHostProcess] = {}
        self._host_locks: Dict[Tuple[str, str, bool, bool], asyncio.Lock] = {}
        self._sessions: Dict[Tuple[str, str], ManagedAcpSession] = {}
        self._engine_sems: Dict[str, asyncio.Semaphore] = {}
        self._max_concurrent_per_engine = max(1, int(max_concurrent_per_engine))
        self._reaper_task: Optional[asyncio.Task] = None

    def get_live_host_conn(
        self,
        engine_id: str,
        *,
        account_id: Optional[str] = None,
    ) -> Any:
        """若目标引擎（及账号）已有存活的常驻 ACP 连接，直接返回其 conn 供只读查询复用。"""
        norm_acc = normalize_account_id(account_id)
        for (eid, acc, _inc, _sb), host in list(self._hosts.items()):
            if eid == engine_id and acc == norm_acc and host.alive:
                return host.conn
        return None

    def get_engine_semaphore(self, engine_id: str) -> asyncio.Semaphore:
        sem = self._engine_sems.get(engine_id)
        if sem is None:
            sem = asyncio.Semaphore(self._max_concurrent_per_engine)
            self._engine_sems[engine_id] = sem
        return sem

    def _ensure_reaper(self) -> None:
        if self._reaper_task is None or self._reaper_task.done():
            self._reaper_task = asyncio.create_task(self._reaper_loop())

    async def _reaper_loop(self) -> None:
        try:
            while True:
                await asyncio.sleep(REAPER_INTERVAL_SEC)
                await self.reap_idle()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.debug("[ACP-POOL] reaper error: %s", exc)

    def _on_host_dead(self, dead_host: AcpHostProcess) -> None:
        cur = self._hosts.get(dead_host.host_key)
        if cur is dead_host:
            self._hosts.pop(dead_host.host_key, None)
        for key, sess in list(self._sessions.items()):
            if sess.host is dead_host:
                self._sessions.pop(key, None)

    async def _get_or_spawn_host(
        self,
        spec: AcpEngineSpec,
        *,
        account_id: Optional[str] = None,
        include_default_customizations: bool = False,
        use_sandbox: bool = False,
    ) -> AcpHostProcess:
        norm_acc = normalize_account_id(account_id)
        host_key = (spec.id, norm_acc, bool(include_default_customizations), bool(use_sandbox))
        existing = self._hosts.get(host_key)
        if existing and existing.alive:
            existing.last_used_at = time.monotonic()
            return existing

        lock = self._host_locks.setdefault(host_key, asyncio.Lock())
        async with lock:
            existing = self._hosts.get(host_key)
            if existing and existing.alive:
                existing.last_used_at = time.monotonic()
                return existing

            argv, _resolved, _fallback = await asyncio.to_thread(
                resolve_engine_argv,
                spec,
                include_default_customizations=include_default_customizations,
                use_sandbox=use_sandbox,
                account_id=norm_acc,
            )
            if not argv:
                raise AcpEngineUnavailableError(
                    f"未检测到 `{spec.name}` CLI，请先安装：{spec.install_hint}"
                )

            exit_stack = contextlib.AsyncExitStack()
            client = LiuruyanAcpHostClient(spec.id, account_id=norm_acc)
            _, extra_env = build_account_launch_overrides(spec.id, norm_acc)
            env = build_clean_spawn_env(extra_env)

            try:
                conn, proc = await exit_stack.enter_async_context(
                    spawn_quiet_acp_process(client, argv, env=env, cwd=os.getcwd())
                )
                init_resp = await asyncio.wait_for(
                    conn.initialize(
                        protocol_version=1,
                        client_capabilities={
                            "fs": {"read_text_file": False, "write_text_file": False},
                            "terminal": False,
                        },
                        client_info={"name": "liuruyan", "title": "柳如烟", "version": "2.0.30"},
                    ),
                    timeout=spec.probe_timeout_sec,
                )
            except Exception:
                with contextlib.suppress(Exception):
                    await exit_stack.aclose()
                raise

            agent_info = getattr(init_resp, "agent_info", None)
            agent_name = getattr(agent_info, "title", None) or getattr(agent_info, "name", None)
            agent_version = getattr(agent_info, "version", None)
            capabilities = parse_capabilities_summary(init_resp, engine_id=spec.id)

            host = AcpHostProcess(
                host_key=host_key,
                spec=spec,
                exit_stack=exit_stack,
                conn=conn,
                proc=proc,
                client=client,
                capabilities=capabilities,
                agent_name=agent_name,
                agent_version=agent_version,
            )
            host.start_monitors(self._on_host_dead)
            self._hosts[host_key] = host
            self._ensure_reaper()
            logger.info(
                "[ACP-POOL] spawned host engine=%s account=%s pid=%s agent=%s@%s steering=%s",
                spec.id, norm_acc, proc.pid, agent_name, agent_version, capabilities.get("steering"),
            )
            return host

    async def acquire_session(
        self,
        *,
        engine_id: str,
        lry_session_id: str,
        agent_id: str,
        cwd: str,
        account_id: Optional[str] = None,
        saved_acp_session_id: Optional[str] = None,
        include_default_customizations: bool = False,
        use_sandbox: bool = False,
        force_new: bool = False,
    ) -> ManagedAcpSession:
        """获取或恢复 `(lry_session_id, agent_id)` 对应的原生 ACP 会话。"""
        spec = get_engine_spec(engine_id)
        if spec is None:
            raise AcpEngineUnavailableError(f"未知的 ACP 引擎: {engine_id}")

        norm_acc = normalize_account_id(account_id)
        norm_cwd = os.path.abspath(cwd or os.getcwd())
        binding_key = (lry_session_id, agent_id)
        host_key = (spec.id, norm_acc, bool(include_default_customizations), bool(use_sandbox))

        # 1. 热命中：同 host（含同账号）、同 cwd 且进程健康（force_new 或存在未确认远端终止的取消轮次时跳过）
        existing = self._sessions.get(binding_key)
        existing_unconfirmed = bool(
            existing is not None
            and existing.host.alive
            and hasattr(existing.host.conn, "has_unconfirmed_cancel")
            and existing.host.conn.has_unconfirmed_cancel(existing.acp_session_id)
        )
        if (
            not force_new
            and not existing_unconfirmed
            and existing is not None
            and existing.host.alive
            and existing.host.host_key == host_key
            and os.path.abspath(existing.cwd) == norm_cwd
        ):
            existing.last_used_at = time.monotonic()
            existing.host.last_used_at = existing.last_used_at
            existing.is_fresh = False
            existing.needs_handoff = False
            existing.reused_from_cache = True
            return existing

        # 若 cwd / 账号 / 配置变了，或显式 force_new，或存在未确认取消轮次，先移出旧热会话
        # 注意：未确认取消时 notify_remote=False，保留底层状态以便迟到的 turn/start 仍可后台补发 turn/interrupt
        if existing is not None:
            await self.release_session(
                lry_session_id,
                agent_id,
                notify_remote=(not force_new and not existing_unconfirmed),
            )

        host = await self._get_or_spawn_host(
            spec,
            account_id=norm_acc,
            include_default_customizations=include_default_customizations,
            use_sandbox=use_sandbox,
        )

        from acp.exceptions import RequestError

        sess_resp = None
        acp_sid = ""
        is_fresh = False
        needs_handoff = False
        saved_unconfirmed = bool(
            saved_acp_session_id
            and hasattr(host.conn, "has_unconfirmed_cancel")
            and host.conn.has_unconfirmed_cancel(saved_acp_session_id)
        )
        skip_resume = bool(force_new or existing_unconfirmed or saved_unconfirmed)

        # 2. 冷恢复：严格按引擎策略决定是否 resume/load（force_new 或线程仍有未确认取消时跳过重建）
        if not skip_resume and saved_acp_session_id and spec.resume_strategy == "resume_then_load":
            if host.capabilities.get("resume_session") and hasattr(host.conn, "resume_session"):
                try:
                    sess_resp = await asyncio.wait_for(
                        host.conn.resume_session(
                            session_id=saved_acp_session_id,
                            cwd=norm_cwd,
                            mcp_servers=[],
                        ),
                        timeout=spec.probe_timeout_sec,
                    )
                    acp_sid = saved_acp_session_id
                    logger.info("[ACP-POOL] resumed session engine=%s sid=%s", spec.id, acp_sid)
                except RequestError as rerr:
                    if rerr.code == -32000:
                        raise AcpAuthRequiredError(spec.id, str(rerr)) from rerr
                    logger.info("[ACP-POOL] resume_session miss (%s), will fallback: %s", saved_acp_session_id, rerr)
                    sess_resp = None
                except Exception as exc:  # noqa: BLE001
                    logger.info("[ACP-POOL] resume_session failed (%s): %s", saved_acp_session_id, exc)
                    sess_resp = None

            if sess_resp is None and host.capabilities.get("load_session") and hasattr(host.conn, "load_session"):
                host.client.begin_replay(saved_acp_session_id)
                try:
                    sess_resp = await asyncio.wait_for(
                        host.conn.load_session(
                            session_id=saved_acp_session_id,
                            cwd=norm_cwd,
                            mcp_servers=[],
                        ),
                        timeout=spec.probe_timeout_sec,
                    )
                    acp_sid = saved_acp_session_id
                    logger.info("[ACP-POOL] loaded session (replay isolated) engine=%s sid=%s", spec.id, acp_sid)
                except RequestError as rerr:
                    if rerr.code == -32000:
                        raise AcpAuthRequiredError(spec.id, str(rerr)) from rerr
                    logger.info("[ACP-POOL] load_session miss (%s): %s", saved_acp_session_id, rerr)
                    sess_resp = None
                except Exception as exc:  # noqa: BLE001
                    logger.info("[ACP-POOL] load_session failed (%s): %s", saved_acp_session_id, exc)
                    sess_resp = None
                finally:
                    host.client.end_replay(saved_acp_session_id)

        # 3. 首次建会话或冷恢复未命中 → 至多一次 session/new
        if sess_resp is None:
            from .codex_app_server import CodexAppServerRpcError

            try:
                sess_resp = await asyncio.wait_for(
                    host.conn.new_session(cwd=norm_cwd, mcp_servers=[]),
                    timeout=spec.probe_timeout_sec,
                )
            except (RequestError, CodexAppServerRpcError) as rerr:
                msg = str(rerr)
                if rerr.code == -32000 or "auth" in msg.lower() or "login" in msg.lower():
                    raise AcpAuthRequiredError(spec.id, msg) from rerr
                raise
            acp_sid = str(getattr(sess_resp, "session_id", "") or "")
            is_fresh = True
            # 若原先已有保存会话但冷恢复失败（或因未确认取消而隔离重建），需要补发一次历史移交
            needs_handoff = bool(saved_acp_session_id or existing_unconfirmed)

        catalog = extract_config_catalog(sess_resp)
        update_probe_catalog_from_live_session(
            spec.id,
            account_id=norm_acc,
            agent_name=host.agent_name,
            agent_version=host.agent_version,
            capabilities=host.capabilities,
            catalog=catalog,
        )

        managed = ManagedAcpSession(
            binding_key=binding_key,
            host=host,
            acp_session_id=acp_sid,
            cwd=norm_cwd,
            catalog=catalog,
            applied_model=catalog.current_model,
            applied_thought_level=catalog.current_thought_level,
            applied_mode=catalog.current_mode,
            is_fresh=is_fresh,
            needs_handoff=needs_handoff,
            reused_from_cache=False,
        )
        self._sessions[binding_key] = managed
        return managed

    async def apply_session_preferences(
        self,
        managed: ManagedAcpSession,
        *,
        model: Optional[str] = None,
        thought_level: Optional[str] = None,
        lry_permission_mode: Optional[str] = None,
    ) -> None:
        """动态同步会话的模型、思考强度与权限模式（完全按 category 自动适配各引擎）。"""
        conn = managed.host.conn
        cat = managed.catalog

        # 1. 模型
        if model and model != "default" and model != managed.applied_model:
            valid_models = {m.value for m in cat.models}
            if not valid_models or model in valid_models:
                if cat.model_config_id and hasattr(conn, "set_config_option"):
                    try:
                        resp = await asyncio.wait_for(
                            conn.set_config_option(
                                session_id=managed.acp_session_id,
                                config_id=cat.model_config_id,
                                value=model,
                            ),
                            timeout=10.0,
                        )
                        managed.applied_model = model
                        if resp is not None:
                            updated = extract_config_catalog(resp)
                            if updated.models:
                                managed.catalog = updated
                                cat = updated
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("[ACP-POOL] set model=%s failed: %s", model, exc)

        # 2. 思考强度（自动映射 agy=thought_level / claude=effort / codex=reasoning_effort）
        if thought_level and thought_level != managed.applied_thought_level:
            if cat.thought_config_id and hasattr(conn, "set_config_option"):
                valid_levels = {t.value for t in cat.thought_levels}
                if not valid_levels or thought_level in valid_levels:
                    try:
                        await asyncio.wait_for(
                            conn.set_config_option(
                                session_id=managed.acp_session_id,
                                config_id=cat.thought_config_id,
                                value=thought_level,
                            ),
                            timeout=10.0,
                        )
                        managed.applied_thought_level = thought_level
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("[ACP-POOL] set thought_level=%s failed: %s", thought_level, exc)

        # 3. 权限模式
        if lry_permission_mode:
            target_mode = pick_engine_mode(
                managed.host.spec,
                lry_permission_mode,
                [m.value for m in cat.modes],
            )
            if target_mode and target_mode != managed.applied_mode:
                try:
                    if hasattr(conn, "set_session_mode"):
                        await asyncio.wait_for(
                            conn.set_session_mode(
                                session_id=managed.acp_session_id,
                                mode_id=target_mode,
                            ),
                            timeout=10.0,
                        )
                        managed.applied_mode = target_mode
                    elif cat.mode_config_id and hasattr(conn, "set_config_option"):
                        await asyncio.wait_for(
                            conn.set_config_option(
                                session_id=managed.acp_session_id,
                                config_id=cat.mode_config_id,
                                value=target_mode,
                            ),
                            timeout=10.0,
                        )
                        managed.applied_mode = target_mode
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[ACP-POOL] set mode=%s failed: %s", target_mode, exc)

    async def steer_turn(
        self,
        lry_session_id: str,
        message: str,
        *,
        agent_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """向正在执行中的 ACP 轮次发送中途实时插话引导（Live Steering）。

        Antigravity >= 1.5.0、Claude Code 与 Codex 的 ACP 服务端均支持在当前
        `session/prompt` 尚未结束时，向同一 `session_id` 发送新的 `session/prompt`
        来动态调整当前任务方向，无需中断已加载的上下文。
        """
        text = str(message or "").strip()
        if not text:
            raise ValueError("插话内容不能为空")

        target: Optional[ManagedAcpSession] = None
        for (sid, aid), managed in list(self._sessions.items()):
            if sid != lry_session_id:
                continue
            if agent_id and aid != agent_id:
                continue
            if managed.host.alive and managed.active_channel is not None:
                target = managed
                break

        if target is None or target.active_channel is None:
            raise RuntimeError("当前没有正在执行中的 ACP 轮次，可直接发送新消息")

        if not target.host.capabilities.get("steering"):
            raise RuntimeError(
                f"当前引擎 `{target.host.spec.name}` 暂不支持运行中途插话，可先停止后再发送"
            )

        from acp.exceptions import RequestError
        from acp.schema import TextContentBlock

        channel = target.active_channel
        acp_sid = target.acp_session_id
        conn = target.host.conn

        # 路径 A：优先走专用 `_session/steering` 扩展（Codex / Claude ACP 适配器）
        # 使用 `idleBehavior: "promptRequired"` 杜绝误开新轮，并等待真实回执（injected / promptRequired / failed）
        steering_method = target.host.capabilities.get("steering_method")
        if steering_method == "ext_session_steering" and hasattr(conn, "ext_method"):
            try:
                ext_resp = await asyncio.wait_for(
                    conn.ext_method(
                        "session/steering",
                        {
                            "sessionId": acp_sid,
                            "prompt": [{"type": "text", "text": text}],
                            "_meta": {"steering": {"idleBehavior": "promptRequired"}},
                        },
                    ),
                    timeout=10.0,
                )
                outcome = str(
                    (ext_resp.get("outcome") if isinstance(ext_resp, dict) else getattr(ext_resp, "outcome", "")) or ""
                ).strip()
                if outcome == "injected":
                    await channel.queue.put(("steer_notice", text))
                    logger.info(
                        "[ACP-POOL] steered via _session/steering engine=%s sid=%s agent=%s outcome=injected",
                        target.host.spec.id, lry_session_id, target.binding_key[1],
                    )
                    return {
                        "steered": True,
                        "outcome": "injected",
                        "confirmed": True,
                        "session_id": lry_session_id,
                        "agent_id": target.binding_key[1],
                        "engine_id": target.host.spec.id,
                    }
                if outcome == "promptRequired":
                    raise RuntimeError("当前轮次已结束，未注入插话，可直接发送新消息")
                if outcome == "failed":
                    raise RuntimeError("引擎未能将插话注入当前轮次，请重试或等待本轮结束")
                # 兜底兼容其他已接受回执（如 startedNewTurn）
                if outcome:
                    await channel.queue.put(("steer_notice", text))
                    return {
                        "steered": True,
                        "outcome": outcome,
                        "confirmed": True,
                        "session_id": lry_session_id,
                        "agent_id": target.binding_key[1],
                        "engine_id": target.host.spec.id,
                    }
            except RequestError as rerr:
                # 仅在旧版适配器未实现 `_session/steering`（-32601 Method not found）时回退标准 prompt
                if getattr(rerr, "code", None) != -32601:
                    raise RuntimeError(f"插话被引擎拒绝：{rerr}") from rerr
                logger.info(
                    "[ACP-POOL] _session/steering not implemented on engine=%s, falling back to session/prompt",
                    target.host.spec.id,
                )
            except TimeoutError as exc:
                raise RuntimeError("等待引擎确认插话超时，请稍后重试") from exc

        # 路径 B：Antigravity 原生并发 `session/prompt` 实时插话（及旧版适配器回退）
        blocks = [TextContentBlock(type="text", text=text)]
        immediate_error: List[str] = []

        async def _send_steer_rpc() -> None:
            try:
                await conn.prompt(prompt=blocks, session_id=acp_sid)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                err_msg = str(exc) or type(exc).__name__
                immediate_error.append(err_msg)
                logger.warning(
                    "[ACP-POOL] steer prompt failed sid=%s agent=%s: %s",
                    lry_session_id, target.binding_key[1], err_msg,
                )
                # 仅在异步阶段失败且轮次仍在进行时补发流内提示（80ms 内快速失败会直接作为 HTTP 错误返回）
                if immediate_error and len(immediate_error) > 1 and target.active_channel is channel:
                    with contextlib.suppress(Exception):
                        await channel.queue.put(("steer_error", err_msg))

        steer_task = asyncio.create_task(_send_steer_rpc())
        target.steer_tasks = [t for t in target.steer_tasks if not t.done()]
        target.steer_tasks.append(steer_task)

        # 短暂等待 80ms：若引擎立即拒绝该插话（如协议报错），直接报错让前端保留草稿；否则立即返回
        done, _ = await asyncio.wait({steer_task}, timeout=0.08)
        if steer_task in done and immediate_error:
            raise RuntimeError(f"插话被引擎拒绝：{immediate_error[0]}")
        # 标记已过即时检测期，后续若后台异步失败则写入流内通知
        immediate_error.append("__async_phase__")

        await channel.queue.put(("steer_notice", text))
        logger.info(
            "[ACP-POOL] steered live turn engine=%s sid=%s agent=%s len=%d",
            target.host.spec.id, lry_session_id, target.binding_key[1], len(text),
        )
        return {
            "steered": True,
            "outcome": "submitted",
            "confirmed": False,
            "session_id": lry_session_id,
            "agent_id": target.binding_key[1],
            "engine_id": target.host.spec.id,
        }

    async def release_account(self, engine_id: str, account_id: str) -> None:
        """删除或重置隔离账号时，释放其下全部活跃会话并关闭常驻子进程。"""
        norm_acc = normalize_account_id(account_id)
        for key, managed in list(self._sessions.items()):
            if managed.host.host_key[:2] == (engine_id, norm_acc):
                await self.release_session(key[0], key[1])
        for hkey in list(self._hosts.keys()):
            if hkey[:2] == (engine_id, norm_acc):
                host = self._hosts.pop(hkey, None)
                if host is not None:
                    await host.close()

    async def cancel_turn(self, lry_session_id: str, agent_id: Optional[str] = None) -> bool:
        """向正在运行的 ACP 会话发送标准 `session/cancel` 通知。"""
        cancelled = False
        for (sid, aid), managed in list(self._sessions.items()):
            if sid != lry_session_id:
                continue
            if agent_id and aid != agent_id:
                continue
            if not managed.host.alive:
                continue
            try:
                res = await asyncio.wait_for(
                    managed.host.conn.cancel(session_id=managed.acp_session_id),
                    timeout=3.0,
                )
                if res is not False:
                    cancelled = True
                    logger.info("[ACP-POOL] sent session/cancel sid=%s agent=%s", sid, aid)
            except Exception as exc:  # noqa: BLE001
                logger.debug("[ACP-POOL] cancel failed sid=%s agent=%s: %s", sid, aid, exc)
        return cancelled

    async def release_session(
        self,
        lry_session_id: str,
        agent_id: Optional[str] = None,
        *,
        expected_session: Optional[ManagedAcpSession] = None,
        notify_remote: bool = True,
    ) -> None:
        """关闭并移出指定柳如烟会话的 ACP 会话绑定。"""
        for key in list(self._sessions.keys()):
            sid, aid = key
            if sid != lry_session_id:
                continue
            if agent_id and aid != agent_id:
                continue
            cur = self._sessions.get(key)
            if expected_session is not None and cur is not expected_session:
                continue
            managed = self._sessions.pop(key, None)
            if (
                notify_remote
                and managed
                and managed.host.alive
                and managed.host.capabilities.get("close_session")
                and hasattr(managed.host.conn, "close_session")
            ):
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(
                        managed.host.conn.close_session(session_id=managed.acp_session_id),
                        timeout=3.0,
                    )

    async def release_agent(self, agent_id: str) -> None:
        """删除角色时清理其关联的所有活跃 ACP 会话。"""
        for key in list(self._sessions.keys()):
            if key[1] == agent_id:
                await self.release_session(key[0], key[1])

    async def reap_idle(self) -> None:
        """回收空闲超时的会话与空载常驻进程。"""
        now = time.monotonic()
        for key, managed in list(self._sessions.items()):
            if managed.lock.locked():
                continue
            if now - managed.last_used_at >= IDLE_SESSION_TTL_SEC:
                logger.info("[ACP-POOL] reaping idle session key=%s", key)
                await self.release_session(key[0], key[1])

        active_hosts = {s.host for s in self._sessions.values()}
        for hkey, host in list(self._hosts.items()):
            if host in active_hosts:
                continue
            if not host.alive or (now - host.last_used_at >= IDLE_HOST_TTL_SEC):
                logger.info("[ACP-POOL] closing idle host key=%s", hkey)
                self._hosts.pop(hkey, None)
                await host.close()

    async def close_all(self) -> None:
        """应用退出时优雅关闭所有 ACP 会话与常驻子进程。"""
        if self._reaper_task and not self._reaper_task.done():
            self._reaper_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._reaper_task
        self._reaper_task = None

        for key in list(self._sessions.keys()):
            await self.release_session(key[0], key[1])

        hosts = list(self._hosts.values())
        self._hosts.clear()
        for host in hosts:
            await host.close()


_POOL_SINGLETON: Optional[AcpHostPool] = None


def get_acp_host_pool() -> AcpHostPool:
    global _POOL_SINGLETON
    if _POOL_SINGLETON is None:
        _POOL_SINGLETON = AcpHostPool()
    return _POOL_SINGLETON
