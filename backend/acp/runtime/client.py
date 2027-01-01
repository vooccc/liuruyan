"""ACP Host Client（多路会话路由 + 重放隔离 + 权限审批桥接）。

严格遵守柳如烟架构红线：
- 绝不在单例上存 per-call 实例变量；每个活跃轮次通过 `acp_session_id -> TurnChannel`
  显式注册与注销，并发多会话 / 议事厅并行泳道零串台。
- `session/load` 历史重放期间开启 `replaying_sessions` 闸门，防止旧消息污染新回合流。
- `confirm` 权限档位无缝复用柳如烟现有 `permission_gate.request_tool_approval`
  （前端直接弹出 `ToolPermissionCard`），且审批等待时长不计入流式空闲超时。
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Set

logger = logging.getLogger(__name__)

_READ_ONLY_KINDS = frozenset({"read", "search", "fetch", "think"})
_MUTATING_KINDS = frozenset({"edit", "delete", "move", "execute"})


@dataclass
class TurnChannel:
    """单次 `session/prompt` 轮次的隔离通道。"""

    acp_session_id: str
    lry_session_id: Optional[str]
    agent_id: str
    permission_mode: str = "auto"  # readonly | confirm | auto
    cwd: Optional[str] = None
    queue: "asyncio.Queue[Any]" = field(default_factory=asyncio.Queue)
    in_approval: bool = False
    approval_wait_seconds: float = 0.0
    on_config_options: Optional[Callable[[Any], None]] = None


def _pick_option_id(options: List[Any], *, allow: bool, prefer_always: bool = False) -> Optional[str]:
    """从 ACP PermissionOption 列表按语义选出最匹配的 optionId。"""
    if not options:
        return None

    def _kind_and_id(opt: Any) -> tuple[str, str]:
        if isinstance(opt, dict):
            return str(opt.get("kind") or "").lower(), str(opt.get("optionId") or opt.get("option_id") or "")
        return str(getattr(opt, "kind", "") or "").lower(), str(getattr(opt, "option_id", "") or "")

    if allow:
        desired_kinds = ("allow_always", "allow_once") if prefer_always else ("allow_once", "allow_always")
        for target in desired_kinds:
            for opt in options:
                k, oid = _kind_and_id(opt)
                if k == target or target in oid.lower():
                    return oid
        for opt in options:
            k, oid = _kind_and_id(opt)
            if "allow" in k or "allow" in oid.lower():
                return oid
        return _kind_and_id(options[0])[1] or None

    # 拒绝路径
    for target in ("reject_once", "reject_always"):
        for opt in options:
            k, oid = _kind_and_id(opt)
            if k == target or target in oid.lower():
                return oid
    for opt in options:
        k, oid = _kind_and_id(opt)
        if "reject" in k or "deny" in k or "reject" in oid.lower() or "deny" in oid.lower():
            return oid
    return None


def _extract_tool_call_summary(tool_call: Any) -> tuple[str, str, Dict[str, Any]]:
    """提取 permission request 中 toolCall 的 (tool_name, kind, args_dict)。"""
    if isinstance(tool_call, dict):
        kind = str(tool_call.get("kind") or "other").lower()
        title = str(tool_call.get("title") or tool_call.get("name") or tool_call.get("toolCallId") or "tool")
        raw_in = tool_call.get("rawInput") or tool_call.get("raw_input") or tool_call.get("args") or {}
    else:
        kind = str(getattr(tool_call, "kind", "") or "other").lower()
        title = str(
            getattr(tool_call, "title", "")
            or getattr(tool_call, "name", "")
            or getattr(tool_call, "tool_call_id", "")
            or "tool"
        )
        raw_in = getattr(tool_call, "raw_input", None) or getattr(tool_call, "args", None) or {}

    if hasattr(raw_in, "model_dump"):
        raw_in = raw_in.model_dump(exclude_none=True)
    args = raw_in if isinstance(raw_in, dict) else {"detail": str(raw_in)}
    if title and "title" not in args:
        args = {"title": title, **args}
    return title, kind, args


def _is_whitelisted_collab_cli_call(
    channel: Optional[TurnChannel],
    tool_kind: str,
    title: str,
    args: Dict[str, Any],
) -> bool:
    """精准识别并放行当前活跃自主协作轮次的 `backend.collab_runtime.cli` 单条安全命令。

    仅在命中本会话注册的当次 `--ctx <path>` 且不含任何 Shell 拼接/重定向元字符时放行，
    确保 `readonly` 模式下工作区代码依然绝对只读，同时外部智能体可无阻碍横向协作。
    """
    if channel is None or tool_kind not in ("execute", "other"):
        return False
    try:
        from backend.collab_runtime.bridge import (
            get_allowed_bridge_ctx_path,
            is_safe_collab_cli_command,
        )
    except Exception:
        return False

    allowed_ctx = get_allowed_bridge_ctx_path(channel.lry_session_id, channel.agent_id)
    if not allowed_ctx:
        return False

    raw_cmd: Any = None
    for key in ("command", "cmd", "CommandLine", "commandLine"):
        val = args.get(key)
        if val:
            raw_cmd = val
            break

    cmd_str = ""
    if isinstance(raw_cmd, list):
        if not all(isinstance(x, str) for x in raw_cmd):
            return False
        import subprocess
        cmd_str = subprocess.list2cmdline(raw_cmd)
    elif isinstance(raw_cmd, str):
        cmd_str = raw_cmd
    elif title and set(args.keys()) <= {"title"}:
        cmd_str = title

    if not cmd_str:
        return False
    return is_safe_collab_cli_command(cmd_str, allowed_ctx_path=allowed_ctx)


class LiuruyanAcpHostClient:
    """实现 `acp.Client` 协议，供常驻 `AcpHostPool` 进程复用。"""

    def __init__(self, engine_id: str, account_id: str = "default") -> None:
        self.engine_id = engine_id
        self.account_id = account_id
        self._turns: Dict[str, TurnChannel] = {}
        self._replaying: Set[str] = set()

    def _handle_auth_status_update(self, params: Any) -> None:
        try:
            from .engines import update_probe_status_from_push
            update_probe_status_from_push(
                self.engine_id,
                account_id=self.account_id,
                auth_payload=params,
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("[ACP-HOST] auth status push ignored engine=%s: %s", self.engine_id, exc)

    def _handle_quota_status_update(self, params: Any) -> None:
        try:
            from .engines import update_probe_status_from_push
            update_probe_status_from_push(
                self.engine_id,
                account_id=self.account_id,
                quota_payload=params,
            )
        except Exception as exc:  # noqa: BLE001
            logger.debug("[ACP-HOST] quota status push ignored engine=%s: %s", self.engine_id, exc)

    def on_connect(self, conn: Any) -> None:
        logger.info("[ACP-HOST] connected engine=%s account=%s", self.engine_id, self.account_id)
        from .engines import attach_acp_status_routes
        attach_acp_status_routes(
            conn,
            on_auth=self._handle_auth_status_update,
            on_quota=self._handle_quota_status_update,
        )

    def register_turn(self, channel: TurnChannel) -> None:
        self._turns[channel.acp_session_id] = channel

    def unregister_turn(self, channel: TurnChannel) -> None:
        cur = self._turns.get(channel.acp_session_id)
        if cur is channel:
            self._turns.pop(channel.acp_session_id, None)

    def begin_replay(self, acp_session_id: str) -> None:
        self._replaying.add(acp_session_id)

    def end_replay(self, acp_session_id: str) -> None:
        self._replaying.discard(acp_session_id)

    def fail_all_turns(self, exc: Exception) -> None:
        """子进程意外退出时，立即唤醒所有挂起轮次，避免调用方苦等超时。"""
        for channel in list(self._turns.values()):
            channel.queue.put_nowait(("error", exc))

    # ============================================================
    # session/update：按 session_id 路由到对应轮次队列
    # ============================================================

    async def session_update(self, session_id: str, update: Any, **_: Any) -> None:
        if session_id in self._replaying:
            return

        channel = self._turns.get(session_id)
        kind = str(getattr(update, "session_update", "") or "")
        if kind == "config_option_update" and channel and channel.on_config_options:
            try:
                channel.on_config_options(update)
            except Exception:
                pass
            return

        if channel is None:
            return
        await channel.queue.put(("update", update))

    # ============================================================
    # session/request_permission：对接柳如烟三档执行权限
    # ============================================================

    async def request_permission(
        self,
        options: List[Any],
        session_id: str,
        tool_call: Any,
        **_: Any,
    ) -> Any:
        from acp.schema import AllowedOutcome, DeniedOutcome, RequestPermissionResponse

        channel = self._turns.get(session_id)
        perm_mode = channel.permission_mode if channel else "readonly"
        title, tool_kind, args = _extract_tool_call_summary(tool_call)

        # 0. 自主协作专属极简 CLI 精准白名单（严格校验当次 run ctx_path 且零 Shell 拼接符）
        if _is_whitelisted_collab_cli_call(channel, tool_kind, title, args):
            oid = _pick_option_id(options, allow=True, prefer_always=False)
            if oid:
                logger.info(
                    "[ACP-PERM] collab-cli auto-allowed engine=%s sid=%s perm=%s",
                    self.engine_id,
                    channel.lry_session_id if channel else "",
                    perm_mode,
                )
                return RequestPermissionResponse(
                    outcome=AllowedOutcome(outcome="selected", option_id=oid)
                )

        # 1. 只读模式：只放行 read / search / fetch / think，其余变更与命令一律拒绝
        if perm_mode == "readonly":
            is_safe = tool_kind in _READ_ONLY_KINDS and tool_kind not in _MUTATING_KINDS
            if is_safe:
                oid = _pick_option_id(options, allow=True, prefer_always=False)
                if oid:
                    return RequestPermissionResponse(
                        outcome=AllowedOutcome(outcome="selected", option_id=oid)
                    )
            reject_oid = _pick_option_id(options, allow=False)
            logger.info("[ACP-PERM] readonly blocked engine=%s kind=%s title=%r", self.engine_id, tool_kind, title)
            if reject_oid:
                return RequestPermissionResponse(
                    outcome=AllowedOutcome(outcome="selected", option_id=reject_oid)
                )
            return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))

        # 2. 自动模式：放行（由外部 CLI 原生沙箱与自身规则兜底）
        if perm_mode == "auto":
            oid = _pick_option_id(options, allow=True, prefer_always=False)
            if oid:
                return RequestPermissionResponse(
                    outcome=AllowedOutcome(outcome="selected", option_id=oid)
                )
            return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))

        # 3. confirm（变更前确认）：安全只读操作直接放行；变更/执行操作挂起弹 ToolPermissionCard
        if tool_kind in _READ_ONLY_KINDS:
            oid = _pick_option_id(options, allow=True, prefer_always=False)
            if oid:
                return RequestPermissionResponse(
                    outcome=AllowedOutcome(outcome="selected", option_id=oid)
                )

        if channel is None or not channel.lry_session_id:
            reject_oid = _pick_option_id(options, allow=False)
            if reject_oid:
                return RequestPermissionResponse(
                    outcome=AllowedOutcome(outcome="selected", option_id=reject_oid)
                )
            return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))

        from backend.tools.defense.permission_gate import request_tool_approval

        wait_started = time.monotonic()
        channel.in_approval = True
        try:
            channel.queue.put_nowait(("approval_state", True))
        except Exception:
            pass
        try:
            decision, _reason = await request_tool_approval(
                session_id=channel.lry_session_id,
                agent_id=channel.agent_id,
                tool_name=f"{self.engine_id}:{title[:48]}",
                arguments=args,
            )
        finally:
            channel.in_approval = False
            channel.approval_wait_seconds += max(0.0, time.monotonic() - wait_started)
            try:
                channel.queue.put_nowait(("approval_state", False))
            except Exception:
                pass

        if decision in ("allow", "allow_session"):
            oid = _pick_option_id(options, allow=True, prefer_always=(decision == "allow_session"))
            if oid:
                return RequestPermissionResponse(
                    outcome=AllowedOutcome(outcome="selected", option_id=oid)
                )
        if decision == "cancelled":
            return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))

        reject_oid = _pick_option_id(options, allow=False)
        if reject_oid:
            return RequestPermissionResponse(
                outcome=AllowedOutcome(outcome="selected", option_id=reject_oid)
            )
        return RequestPermissionResponse(outcome=DeniedOutcome(outcome="cancelled"))

    # ============================================================
    # 反向能力：native 模式下由官方 CLI 自身工具执行，不暴露宿主 fs / terminal
    # ============================================================

    async def read_text_file(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Client fs capability disabled; use native agent tools")

    async def write_text_file(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Client fs capability disabled; use native agent tools")

    async def create_terminal(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Client terminal capability disabled; use native agent tools")

    async def terminal_output(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Client terminal capability disabled")

    async def release_terminal(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Client terminal capability disabled")

    async def wait_for_terminal_exit(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Client terminal capability disabled")

    async def kill_terminal(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Client terminal capability disabled")

    async def ext_method(self, method: str, params: Dict[str, Any]) -> Dict[str, Any]:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message=f"Unsupported extension method: {method}")

    async def ext_notification(self, method: str, params: Dict[str, Any]) -> None:
        if method in ("auth/status_update", "_auth/status_update"):
            self._handle_auth_status_update(params)
            return
        if method in ("quota/status_update", "_quota/status_update"):
            self._handle_quota_status_update(params)
            return
        logger.debug("[ACP-HOST] ignored ext notification engine=%s method=%s", self.engine_id, method)
