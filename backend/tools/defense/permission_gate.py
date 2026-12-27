"""
会话级执行权限门（Execution Permission Gate）

对应前端输入框右下角的 3 档执行权限：
- readonly : 只读分析 —— 拦截写文件 / 删文件 / 改持久化状态 / 终端执行等有副作用工具
- confirm  : 变更前确认 —— 只读工具放行，写/执行工具经 SSE 推卡片挂起等待用户批准
- auto     : 自动执行 —— 工作区内直接放行（仍受 Guardian 红区硬保护与危险命令正则拦截）

线程/协程安全：
- 权限档位通过 ContextVar 沿 pump_agent → agent.chat → dispatch_batch → registry.execute 透传；
- confirm 等待槽基于 asyncio.Future + SSEManager 旁路通道（与 ide_tool_bridge 同源无死锁模式）；
- 本轮结束/取消/断连时由 finally 清理 pending 槽，防内存泄漏。
"""
import asyncio
import contextvars
import json
import logging
import time
import uuid
from typing import Any, Dict, Optional, Set, Tuple

logger = logging.getLogger(__name__)

VALID_PERMISSION_MODES = frozenset({"readonly", "confirm", "auto"})

EXECUTION_PERMISSION_MODE: contextvars.ContextVar[str] = contextvars.ContextVar(
    "execution_permission_mode", default="auto"
)

# 明确允许在 readonly / confirm 下免审批直接放行的安全只读/交互类工具
_ALWAYS_READ_SAFE_TOOLS = frozenset({
    "ask_user_question",
    "tool_search",
    "fast_context_search",
    "read_file",
    "grep",
    "glob_search",
    "outline_file",
    "git_status",
    "git_log",
    "git_diff",
    "git_blame",
    "get_diagnostics",
    "check_typescript",
    "code_intelligence",
    "web_search",
    "web_extract",
    "browser_preview",
    "read_logs",
    "read_frontend_events",
    "session_search",
    "recall_memory",
    "todo_write",
    "tool_self_reflect",
    "cron_list",
    "list_skill_packs",
    "skill_pack_status",
    "load_skill",
    "list_project_rules",
    "get_project_workflow",
    "recall_project_memory",
    "ide_get_diagnostics",
    # 自主协作室内部通信/任务板/等待/请示/收口工具：不碰宿主机文件系统，免弹窗审批
    "collab_send",
    "collab_board",
    "collab_wait",
    "collab_ask_user",
    "collab_finish",
    # 角色私有伙伴印象本：仅写当前角色自己的 peers.json，不碰宿主机工作区，免弹窗审批
    "note_peer_impression",
})

_DEFAULT_APPROVAL_TIMEOUT_SECONDS = 300.0


class _PendingApproval:
    __slots__ = ("future", "session_id", "approval_id", "tool_name", "created_at")

    def __init__(self, session_id: str, approval_id: str, tool_name: str):
        self.future: "asyncio.Future[str]" = asyncio.get_running_loop().create_future()
        self.session_id = session_id
        self.approval_id = approval_id
        self.tool_name = tool_name
        self.created_at = time.monotonic()


# key: (session_id, approval_id)
_PENDING_APPROVALS: Dict[Tuple[str, str], _PendingApproval] = {}

# 用户点击「本会话自动放行」后的会话级白名单（手动切回 confirm / readonly 时清除）
_SESSION_AUTO_APPROVED: Set[str] = set()


def normalize_permission_mode(mode: Optional[str]) -> str:
    """规范化前端传入的权限档位；非法/空值一律回退 auto（保持向下兼容）。"""
    if isinstance(mode, str):
        cleaned = mode.strip().lower()
        if cleaned in VALID_PERMISSION_MODES:
            return cleaned
    return "auto"


def get_execution_permission_mode() -> str:
    return normalize_permission_mode(EXECUTION_PERMISSION_MODE.get())


def set_session_auto_approved(session_id: Optional[str], approved: bool) -> None:
    if not session_id:
        return
    if approved:
        _SESSION_AUTO_APPROVED.add(session_id)
    else:
        _SESSION_AUTO_APPROVED.discard(session_id)


def is_session_auto_approved(session_id: Optional[str]) -> bool:
    return bool(session_id and session_id in _SESSION_AUTO_APPROVED)


def is_read_safe_tool(
    tool_name: str,
    arguments: Optional[Dict[str, Any]] = None,
    concurrency_class: Optional[str] = None,
) -> bool:
    """判断本次工具调用是否无副作用（只读/纯交互），无需在 readonly 拦或 confirm 审。"""
    if tool_name == "command_status":
        # command_status 带 kill=True 会终止后台进程，视为有副作用
        return not bool(isinstance(arguments, dict) and arguments.get("kill"))
    if tool_name == "memory_hub" and isinstance(arguments, dict):
        act = str(arguments.get("action") or "").strip().lower()
        tgt = str(arguments.get("target") or "").strip().lower()
        # search/read 纯只读；write target=reflection/user 仅更新角色自己的私有准则本与用户画像（带快照回滚），不碰宿主机工作区，免弹窗审批
        if act in ("search", "read") or (
            act == "write" and tgt in ("reflection", "reflections", "lesson", "user", "user_profile", "profile")
        ):
            return True
    if tool_name in _ALWAYS_READ_SAFE_TOOLS:
        return True
    if concurrency_class == "read":
        return True
    return False


def describe_tool_action(tool_name: str, arguments: Optional[Dict[str, Any]]) -> Dict[str, str]:
    """生成面向人类审批卡片的简洁标题、动作类型与目标摘要。"""
    args = arguments if isinstance(arguments, dict) else {}
    path = str(args.get("path") or args.get("file_path") or args.get("target_path") or "").strip()
    command = str(args.get("command") or "").strip()

    if tool_name in ("execute_command", "execute_powershell"):
        detail = command[:220] + ("…" if len(command) > 220 else "")
        return {"title": "请求执行终端命令", "detail": detail or tool_name, "kind": "command"}
    if tool_name == "write_file":
        return {"title": "请求写入文件", "detail": path or "(未指定路径)", "kind": "write"}
    if tool_name in ("edit", "edit_file", "multi_edit", "notebook_edit"):
        return {"title": "请求修改文件", "detail": path or "(未指定路径)", "kind": "write"}
    if tool_name in ("delete", "cron_delete", "uninstall_skill_pack"):
        detail = path or str(args.get("job_id") or args.get("name") or "")
        return {"title": "请求执行删除操作", "detail": detail or tool_name, "kind": "delete"}
    if tool_name == "command_status" and args.get("kill"):
        return {
            "title": "请求终止后台命令",
            "detail": str(args.get("command_id") or args.get("id") or tool_name),
            "kind": "command",
        }

    # 兜底：紧凑单行参数预览
    try:
        preview = json.dumps(args, ensure_ascii=False)
    except Exception:
        preview = str(args)
    if len(preview) > 180:
        preview = preview[:180] + "…"
    return {"title": f"请求调用工具 {tool_name}", "detail": preview if preview != "{}" else tool_name, "kind": "other"}


def resolve_pending_approval(session_id: str, approval_id: str, decision: str) -> bool:
    """由 POST /chat/permission/respond 调用，唤醒正在等待用户审批的工具调用。"""
    normalized = (decision or "").strip().lower()
    if normalized not in ("allow", "deny", "allow_session"):
        return False

    entry = _PENDING_APPROVALS.pop((session_id, approval_id), None)
    if entry is None or entry.future.done():
        return False

    if normalized == "allow_session":
        _SESSION_AUTO_APPROVED.add(session_id)
    entry.future.set_result(normalized)
    return True


def cancel_pending_approvals_for_session(session_id: Optional[str]) -> int:
    """本轮结束/中止/断连时由 finally 清理遗留审批槽，防泄漏。"""
    if not session_id:
        return 0
    removed = 0
    for key in [k for k in list(_PENDING_APPROVALS.keys()) if k[0] == session_id]:
        entry = _PENDING_APPROVALS.pop(key, None)
        if entry is not None and not entry.future.done():
            entry.future.set_result("cancelled")
            removed += 1
    return removed


async def request_tool_approval(
    session_id: Optional[str],
    agent_id: Optional[str],
    tool_name: str,
    arguments: Optional[Dict[str, Any]],
    trace_id: Optional[str] = None,
    timeout_seconds: float = _DEFAULT_APPROVAL_TIMEOUT_SECONDS,
) -> Tuple[str, Optional[str]]:
    """confirm 模式下挂起当前工具调用并通过 SSE 请求前端用户确认。

    Returns:
        (decision, deny_reason)
        decision in {"allow", "allow_session", "deny", "timeout", "cancelled"}
    """
    if is_session_auto_approved(session_id):
        return "allow_session", None

    # 非交互会话（cron / 渠道号 / 子代理 / 无 session_id）绝不无限挂起
    is_interactive = False
    try:
        from backend.tools.builtin.ask_user_question_tool import _INTERACTIVE_TURN
        is_interactive = bool(_INTERACTIVE_TURN.get())
    except Exception:
        is_interactive = False

    if not session_id or not is_interactive:
        return "deny", f"当前处于「变更前确认」模式，非交互会话无法确认，已拦截工具 '{tool_name}'"

    approval_id = f"perm-{uuid.uuid4().hex[:12]}"
    entry = _PendingApproval(session_id=session_id, approval_id=approval_id, tool_name=tool_name)
    _PENDING_APPROVALS[(session_id, approval_id)] = entry

    info = describe_tool_action(tool_name, arguments)
    try:
        from backend.sse_manager import get_sse_manager
        await get_sse_manager().send_event(
            session_id,
            {
                "type": "tool_permission_request",
                "approval_id": approval_id,
                "session_id": session_id,
                "agent_id": agent_id or "",
                "tool_name": tool_name,
                "trace_id": trace_id or "",
                "title": info["title"],
                "detail": info["detail"],
                "kind": info["kind"],
            },
        )
    except Exception as exc:
        _PENDING_APPROVALS.pop((session_id, approval_id), None)
        logger.warning("[permission_gate] failed to publish SSE approval event: %s", exc)
        return "deny", f"无法向前端推送权限确认请求，已安全拦截工具 '{tool_name}'"

    try:
        decision = await asyncio.wait_for(asyncio.shield(entry.future), timeout=timeout_seconds)
    except asyncio.TimeoutError:
        _PENDING_APPROVALS.pop((session_id, approval_id), None)
        return "timeout", f"等待用户批准工具 '{tool_name}' 超时，已取消执行"
    except asyncio.CancelledError:
        _PENDING_APPROVALS.pop((session_id, approval_id), None)
        raise

    if decision == "allow_session":
        _SESSION_AUTO_APPROVED.add(session_id)
        return "allow_session", None
    if decision == "allow":
        return "allow", None
    if decision == "cancelled":
        return "cancelled", f"本轮已停止，工具 '{tool_name}' 取消执行"
    return "deny", f"用户拒绝了工具 '{tool_name}' 的执行"
