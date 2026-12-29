"""Native Codex App Server driver (`codex app-server --stdio`).

Directly speaks OpenAI Codex CLI's native line-delimited JSON-RPC 2.0 protocol
over stdio — bypassing the Node.js `@agentclientprotocol/codex-acp` adapter layer.

Design goals:
- Zero external adapter dependency: only requires `@openai/codex` (`codex` CLI),
  and directly resolves the bundled native Rust `codex(.exe)` binary when available
  to avoid extra `cmd.exe` / `node.exe` wrapper hops.
- Drop-in compatibility with `AcpHostPool`, `AcpRoleAgent`, `LiuruyanAcpHostClient`,
  `AcpTurnEventTranslator`, `ToolPermissionCard`, P1 collab CLI readonly whitelist,
  multi-account `CODEX_HOME` isolation, and Codex 5h/weekly quota polling.
- First-class native Codex primitives:
  - `initialize` + `initialized`
  - `model/list` (models + supported reasoning efforts)
  - `account/read` + `account/rateLimits/read`
  - `thread/start` / `thread/resume` / `thread/list` / `thread/fork`
  - `turn/start` / `turn/steer` / `turn/interrupt`
  - Server approval callbacks (`item/commandExecution/requestApproval`,
    `item/fileChange/requestApproval`, `item/permissions/requestApproval`)
"""

from __future__ import annotations

import asyncio
import contextlib
import datetime
import json
import logging
import os
import platform
import time
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Sequence, Tuple

logger = logging.getLogger(__name__)

# Mode IDs aligned 1:1 with `AcpEngineSpec(id="codex").mode_map`
_CODEX_MODE_SPECS: Tuple[Dict[str, Any], ...] = (
    {
        "id": "read-only",
        "name": "Read-only",
        "description": "只读沙箱，修改文件或访问外部命令需审批。",
        "approvalPolicy": "on-request",
        "sandbox": "read-only",
        "sandboxPolicy": {"type": "readOnly", "networkAccess": False},
    },
    {
        "id": "workspace-write",
        "name": "Workspace access (Confirm)",
        "description": "变更前确认：工作区文件修改与非只读命令均触发宿主弹窗审批。",
        "approvalPolicy": "untrusted",
        "sandbox": "workspace-write",
        "sandboxPolicy": {
            "type": "workspaceWrite",
            "writableRoots": [],
            "networkAccess": False,
            "excludeTmpdirEnvVar": False,
            "excludeSlashTmp": False,
        },
    },
    {
        "id": "agent",
        "name": "Agent (Auto)",
        "description": "工作区沙箱内自动执行，必要时经宿主权限层自动裁决。",
        "approvalPolicy": "on-request",
        "sandbox": "workspace-write",
        "sandboxPolicy": {
            "type": "workspaceWrite",
            "writableRoots": [],
            "networkAccess": False,
            "excludeTmpdirEnvVar": False,
            "excludeSlashTmp": False,
        },
    },
    {
        "id": "agent-full-access",
        "name": "Full access",
        "description": "无沙箱全权限模式（仅在显式需要时启用）。",
        "approvalPolicy": "never",
        "sandbox": "danger-full-access",
        "sandboxPolicy": {"type": "dangerFullAccess"},
    },
)

_MODE_BY_ID: Dict[str, Dict[str, Any]] = {m["id"]: m for m in _CODEX_MODE_SPECS}

_DEFAULT_EFFORTS: Tuple[Dict[str, str], ...] = (
    {"value": "low", "name": "Low", "description": "Fast responses with lighter reasoning"},
    {"value": "medium", "name": "Medium", "description": "Balances speed and reasoning depth"},
    {"value": "high", "name": "High", "description": "Greater reasoning depth"},
    {"value": "xhigh", "name": "Extra High", "description": "Maximum reasoning depth"},
)


class CodexAppServerRpcError(RuntimeError):
    """JSON-RPC error returned by `codex app-server`."""

    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.data = data


def _find_native_codex_binary(codex_shim_path: str) -> Optional[str]:
    """Locate the native Rust `codex(.exe)` binary bundled inside `@openai/codex` npm install.

    Eliminates intermediate `cmd.exe` + `node.exe` wrapper processes on Windows/macOS/Linux.
    """
    p = Path(codex_shim_path)
    # Direct non-wrapper executable (e.g. Homebrew / cargo / standalone binary)
    if p.is_file() and p.suffix.lower() not in (".cmd", ".bat", ".ps1", ".js", ".mjs", ".cjs"):
        # Verify it's not a tiny POSIX shell wrapper referencing node_modules
        try:
            if p.stat().st_size > 1_000_000:
                return str(p)
        except OSError:
            pass

    # Look inside sibling `node_modules/@openai/codex/node_modules/@openai/codex-*`
    npm_root = p.parent / "node_modules" / "@openai"
    if not npm_root.is_dir():
        # Maybe `codex_shim_path` is already inside `.../node_modules/@openai/codex/bin/codex.js`
        for parent in p.parents:
            if parent.name == "@openai":
                npm_root = parent
                break

    sys_name = platform.system().lower()
    machine = platform.machine().lower()
    if sys_name == "windows":
        pkg_names = ("codex-win32-arm64",) if "arm" in machine else ("codex-win32-x64",)
        bin_name = "codex.exe"
    elif sys_name == "darwin":
        pkg_names = ("codex-darwin-arm64",) if "arm" in machine else ("codex-darwin-x64",)
        bin_name = "codex"
    else:
        pkg_names = ("codex-linux-arm64",) if "arm" in machine else ("codex-linux-x64",)
        bin_name = "codex"

    search_roots = [
        npm_root / "codex" / "node_modules" / "@openai",
        npm_root,
    ]
    for root in search_roots:
        if not root.is_dir():
            continue
        for pkg in pkg_names:
            vendor_dir = root / pkg / "vendor"
            if not vendor_dir.is_dir():
                continue
            for hit in vendor_dir.rglob(bin_name):
                if hit.is_file():
                    return str(hit)
    return None


def resolve_codex_app_server_argv(
    resolve_cli_fn: Any,
    wrap_executable_fn: Any,
) -> Tuple[Optional[List[str]], Optional[str]]:
    """Resolve argv to launch `codex app-server --stdio`.

    Returns `(argv, resolved_path)` or `(None, None)` if unavailable or disabled
    via `LIURUYAN_CODEX_DRIVER=acp`.
    """
    driver_override = (os.environ.get("LIURUYAN_CODEX_DRIVER") or "").strip().lower()
    if driver_override == "acp":
        return None, None

    resolved_cli = resolve_cli_fn("codex")
    if not resolved_cli:
        return None, None

    native_bin = _find_native_codex_binary(resolved_cli)
    if native_bin:
        return [native_bin, "app-server", "--stdio"], native_bin

    argv = wrap_executable_fn(resolved_cli, ("app-server", "--stdio"))
    return argv, resolved_cli


def is_codex_app_server_argv(argv: Sequence[str]) -> bool:
    """Detect whether an engine launch argv targets `codex app-server`."""
    return "app-server" in argv and "--stdio" in argv


def _nonneg_int(val: Any) -> int:
    if isinstance(val, bool) or val is None:
        return 0
    try:
        n = int(val)
        return n if n > 0 else 0
    except (TypeError, ValueError):
        return 0


def _parse_token_bucket(raw: Any) -> Dict[str, int]:
    """Normalize Codex App Server token breakdown (matching codex-acp `toTokenCount`)."""
    if not isinstance(raw, dict):
        return {
            "total": 0,
            "uncached_input": 0,
            "cached_read": 0,
            "cached_write": 0,
            "output": 0,
            "reasoning": 0,
        }
    total = _nonneg_int(raw.get("totalTokens") if "totalTokens" in raw else raw.get("total_tokens"))
    raw_in = _nonneg_int(raw.get("inputTokens") if "inputTokens" in raw else raw.get("input_tokens"))
    cr = _nonneg_int(
        raw.get("cachedInputTokens")
        if "cachedInputTokens" in raw
        else raw.get("cached_input_tokens")
    )
    cw = _nonneg_int(
        raw.get("cacheWriteInputTokens")
        if "cacheWriteInputTokens" in raw
        else raw.get("cache_write_input_tokens")
    )
    out = _nonneg_int(raw.get("outputTokens") if "outputTokens" in raw else raw.get("output_tokens"))
    reasoning = _nonneg_int(
        raw.get("reasoningOutputTokens")
        if "reasoningOutputTokens" in raw
        else raw.get("reasoning_output_tokens")
    )
    uncached_in = max(0, raw_in - cr - cw)
    return {
        "total": total,
        "uncached_input": uncached_in,
        "cached_read": cr,
        "cached_write": cw,
        "output": out,
        "reasoning": reasoning,
    }


def _diff_token_buckets(latest: Dict[str, int], baseline: Dict[str, int]) -> Dict[str, int]:
    return {
        k: max(0, int(latest.get(k, 0)) - int(baseline.get(k, 0)))
        for k in ("total", "uncached_input", "cached_read", "cached_write", "output", "reasoning")
    }


def _bucket_to_prompt_usage(bucket: Dict[str, int]) -> Optional[Dict[str, int]]:
    if not any(
        bucket.get(k, 0) > 0
        for k in ("total", "uncached_input", "cached_read", "cached_write", "output", "reasoning")
    ):
        return None
    total = bucket["total"] or (
        bucket["uncached_input"] + bucket["cached_read"] + bucket["cached_write"] + bucket["output"]
    )
    return {
        "totalTokens": total,
        "inputTokens": bucket["uncached_input"],
        "cachedReadTokens": bucket["cached_read"],
        "cachedWriteTokens": bucket["cached_write"],
        "outputTokens": bucket["output"],
        "thoughtTokens": bucket["reasoning"],
    }


def _build_turn_input_items(prompt_blocks: Sequence[Any]) -> List[Dict[str, Any]]:
    """Convert ACP ContentBlock objects/dicts into Codex App Server `turn/start` input items."""
    items: List[Dict[str, Any]] = []
    for blk in prompt_blocks:
        if isinstance(blk, dict):
            btype = blk.get("type")
            text = blk.get("text")
            uri = blk.get("uri")
            data = blk.get("data")
            mime = blk.get("mime_type") or blk.get("mimeType") or "image/png"
        else:
            btype = getattr(blk, "type", None)
            text = getattr(blk, "text", None)
            uri = getattr(blk, "uri", None)
            data = getattr(blk, "data", None)
            mime = getattr(blk, "mime_type", None) or getattr(blk, "mimeType", None) or "image/png"

        if btype == "text" and text is not None:
            items.append({"type": "text", "text": str(text), "text_elements": []})
        elif btype == "image":
            if isinstance(uri, str) and uri.startswith(("http://", "https://", "data:")):
                items.append({"type": "image", "url": uri})
            elif isinstance(data, str) and data:
                items.append({"type": "image", "url": f"data:{mime};base64,{data}"})
    if not items:
        items.append({"type": "text", "text": "", "text_elements": []})
    return items


def _format_reset_iso(raw_ts: Any) -> str:
    if isinstance(raw_ts, str):
        return raw_ts
    if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and raw_ts > 0:
        try:
            return datetime.datetime.fromtimestamp(float(raw_ts), tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except Exception:
            return str(raw_ts)
    return ""


def _normalize_rate_limits_to_quota_payload(raw_resp: Any) -> Dict[str, Any]:
    """Convert native `account/rateLimits/read` response into `parse_acp_quota_status` format."""
    if not isinstance(raw_resp, dict):
        return {"pools": []}

    by_id = raw_resp.get("rateLimitsByLimitId")
    snapshots: List[Tuple[str, Dict[str, Any]]] = []
    if isinstance(by_id, dict) and by_id:
        for lid, snap in by_id.items():
            if isinstance(snap, dict):
                snapshots.append((str(lid or snap.get("limitId") or "codex"), snap))
    elif isinstance(raw_resp.get("rateLimits"), dict):
        rl = raw_resp["rateLimits"]
        snapshots.append((str(rl.get("limitId") or "codex"), rl))

    pools: List[Dict[str, Any]] = []
    for pool_id, snap in snapshots:
        meters: List[Dict[str, Any]] = []
        for slot_key, default_label, default_win in (
            ("primary", "5h limit", "PT5H"),
            ("secondary", "Weekly limit", "P7D"),
        ):
            slot = snap.get(slot_key)
            if not isinstance(slot, dict):
                continue
            used_pct = slot.get("usedPercent")
            if used_pct is None:
                continue
            win_mins = slot.get("windowDurationMins")
            label = default_label
            iso_win = default_win
            if isinstance(win_mins, (int, float)) and win_mins > 0:
                if win_mins >= 1440 and win_mins % 1440 == 0:
                    days = int(win_mins // 1440)
                    iso_win = f"P{days}D"
                    label = "Weekly limit" if days == 7 else f"{days}d limit"
                elif win_mins >= 60 and win_mins % 60 == 0:
                    hours = int(win_mins // 60)
                    iso_win = f"PT{hours}H"
                    label = f"{hours}h limit"
                else:
                    iso_win = f"PT{int(win_mins)}M"
                    label = f"{int(win_mins)}m limit"
            meters.append(
                {
                    "meterId": slot_key,
                    "label": label,
                    "window": iso_win,
                    "usedPercent": float(used_pct),
                    "resetsAt": _format_reset_iso(slot.get("resetsAt")),
                }
            )
        if meters:
            pools.append(
                {
                    "poolId": pool_id,
                    "label": snap.get("limitName") or ("Codex" if pool_id.lower() == "codex" else pool_id),
                    "planType": snap.get("planType"),
                    "meters": meters,
                }
            )
    return {"pools": pools}


def _extract_item_command_str(item: Dict[str, Any]) -> str:
    cmd = item.get("command")
    if isinstance(cmd, list):
        return " ".join(str(x) for x in cmd)
    if isinstance(cmd, str):
        return cmd
    return str(item.get("title") or "")


def _build_command_approval_options(params: Dict[str, Any]) -> List[Tuple[Dict[str, str], Any]]:
    """Map Codex App Server `availableDecisions` to ACP permission options + raw decisions."""
    avail = params.get("availableDecisions")
    decisions: List[Any] = (
        list(avail)
        if isinstance(avail, list) and avail
        else ["accept", "acceptForSession", "decline", "cancel"]
    )
    out: List[Tuple[Dict[str, str], Any]] = []
    seen_ids: set[str] = set()
    for dec in decisions:
        if dec == "accept" and "allow_once" not in seen_ids:
            seen_ids.add("allow_once")
            out.append(({"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"}, "accept"))
        elif dec == "acceptForSession" and "allow_session" not in seen_ids:
            seen_ids.add("allow_session")
            out.append(({"optionId": "allow_session", "name": "Allow for session", "kind": "allow_always"}, "acceptForSession"))
        elif dec == "decline" and "reject_once" not in seen_ids:
            seen_ids.add("reject_once")
            out.append(({"optionId": "reject_once", "name": "Decline", "kind": "reject_once"}, "decline"))
        elif dec == "cancel" and "cancel" not in seen_ids:
            seen_ids.add("cancel")
            out.append(({"optionId": "cancel", "name": "Cancel", "kind": "reject_once"}, "cancel"))
    if not out:
        out = [
            ({"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"}, "accept"),
            ({"optionId": "reject_once", "name": "Decline", "kind": "reject_once"}, "decline"),
        ]
    return out


@dataclass
class _ThreadRuntimeState:
    thread_id: str
    cwd: str
    model: Optional[str] = None
    effort: Optional[str] = None
    mode_id: str = "agent"
    turn_phase: str = "idle"  # idle | starting | running | interrupting
    active_turn_id: Optional[str] = None
    cancel_requested: bool = False
    deferred_cancel_count: int = 0
    pending_interrupt_turn_ids: set[str] = field(default_factory=set)
    completed_turn_ids: set[str] = field(default_factory=set)
    stale_turn_ids: set[str] = field(default_factory=set)
    started_in_current_prompt: set[str] = field(default_factory=set)
    item_turn_ids: Dict[str, str] = field(default_factory=dict)
    total_tokens: Dict[str, int] = field(default_factory=lambda: _parse_token_bucket(None))
    last_tokens: Dict[str, int] = field(default_factory=lambda: _parse_token_bucket(None))
    needs_usage_baseline: bool = False
    active_turn_baseline: Optional[Dict[str, int]] = None
    context_window: int = 0
    streamed_message_ids: set[str] = field(default_factory=set)
    command_metadata: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    pending_turn_future: Optional[asyncio.Future[Dict[str, Any]]] = None
    pending_turn_target_id: Optional[str] = None
    early_completions: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    last_turn_error: Optional[str] = None

    def mark_turn_stale(self, turn_id: Optional[str]) -> None:
        if not turn_id:
            return
        if len(self.stale_turn_ids) >= 128:
            self.stale_turn_ids.clear()
        self.stale_turn_ids.add(turn_id)

    def mark_turn_completed(self, turn_id: Optional[str]) -> None:
        if not turn_id:
            return
        self.pending_interrupt_turn_ids.discard(turn_id)
        if len(self.completed_turn_ids) >= 128:
            self.completed_turn_ids.clear()
        self.completed_turn_ids.add(turn_id)


class CodexAppServerConnection:
    """Async JSON-RPC 2.0 client over stdio speaking native `codex app-server` protocol.

    Exposes the exact method surface consumed by `AcpHostPool`, `AcpRoleAgent`,
    and `engines.py` so Codex runs natively without `@agentclientprotocol/codex-acp`.
    """

    is_codex_app_server: bool = True

    def __init__(
        self,
        client: Any,
        stdin: asyncio.StreamWriter,
        stdout: asyncio.StreamReader,
    ) -> None:
        self._client = client
        self._stdin = stdin
        self._stdout = stdout
        self._write_lock = asyncio.Lock()
        self._next_id = 1
        self._pending: Dict[int, asyncio.Future[Any]] = {}
        self._threads: Dict[str, _ThreadRuntimeState] = {}
        self._models_cache: List[Dict[str, Any]] = []
        self._default_model: Optional[str] = None
        self._default_effort: Optional[str] = None
        self._codex_home: Optional[str] = None
        self._user_agent: Optional[str] = None
        self._latest_rate_limits: Optional[Dict[str, Any]] = None
        self._closed = False
        self._bg_tasks: set[asyncio.Task[Any]] = set()
        self._reader_task: asyncio.Task[None] = asyncio.create_task(
            self._read_loop(),
            name="codex-app-server-reader",
        )

    # ────────────────────────────────────────────────────────────────────
    # Low-level JSON-RPC 2.0 transport
    # ────────────────────────────────────────────────────────────────────

    async def _send_json(self, obj: Dict[str, Any]) -> None:
        if self._closed:
            raise RuntimeError("Codex App Server connection is closed")
        line = (json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
        async with self._write_lock:
            self._stdin.write(line)
            await self._stdin.drain()

    async def send_request(
        self,
        method: str,
        params: Optional[Dict[str, Any]] = None,
        *,
        timeout: Optional[float] = 30.0,
    ) -> Any:
        rid = self._next_id
        self._next_id += 1
        fut: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        payload: Dict[str, Any] = {"jsonrpc": "2.0", "id": rid, "method": method}
        if params is not None:
            payload["params"] = params
        try:
            await self._send_json(payload)
            if timeout is not None:
                return await asyncio.wait_for(fut, timeout=timeout)
            return await fut
        except Exception:
            self._pending.pop(rid, None)
            raise

    async def send_notification(
        self,
        method: str,
        params: Optional[Dict[str, Any]] = None,
    ) -> None:
        payload: Dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            payload["params"] = params
        await self._send_json(payload)

    async def _send_response(
        self,
        req_id: Any,
        *,
        result: Any = None,
        error: Optional[Dict[str, Any]] = None,
    ) -> None:
        payload: Dict[str, Any] = {"jsonrpc": "2.0", "id": req_id}
        if error is not None:
            payload["error"] = error
        else:
            payload["result"] = result
        with contextlib.suppress(Exception):
            await self._send_json(payload)

    def _spawn_bg(self, coro: Any) -> None:
        task = asyncio.create_task(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def _read_loop(self) -> None:
        try:
            while True:
                raw = await self._stdout.readline()
                if not raw:
                    break
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                if not isinstance(msg, dict):
                    continue

                has_id = "id" in msg and msg["id"] is not None
                has_method = isinstance(msg.get("method"), str)

                if has_id and not has_method:
                    # Response to our request
                    rid = msg["id"]
                    fut = self._pending.pop(rid, None)
                    if fut is not None and not fut.done():
                        if "error" in msg and msg["error"] is not None:
                            err = msg["error"]
                            code = int(err.get("code", -32000)) if isinstance(err, dict) else -32000
                            emsg = str(err.get("message") or err) if isinstance(err, dict) else str(err)
                            edata = err.get("data") if isinstance(err, dict) else None
                            fut.set_exception(CodexAppServerRpcError(code, emsg, edata))
                        else:
                            fut.set_result(msg.get("result"))
                elif has_id and has_method:
                    # Server-initiated request (approvals / user input) — run concurrently!
                    self._spawn_bg(self._handle_server_request(msg["id"], msg["method"], msg.get("params") or {}))
                elif has_method:
                    # Server notification
                    try:
                        await self._handle_notification(msg["method"], msg.get("params") or {})
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("[CODEX-APP-SERVER] notification error method=%s: %s", msg.get("method"), exc)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.debug("[CODEX-APP-SERVER] reader exited: %s", exc)
        finally:
            self._fail_all_pending(RuntimeError("Codex App Server stream closed"))

    def _fail_all_pending(self, exc: BaseException) -> None:
        for rid, fut in list(self._pending.items()):
            self._pending.pop(rid, None)
            if not fut.done():
                fut.set_exception(exc)
        for st in list(self._threads.values()):
            pf = st.pending_turn_future
            if pf is not None and not pf.done():
                pf.set_exception(exc)

    # ────────────────────────────────────────────────────────────────────
    # Server-initiated approval requests -> LiuruyanAcpHostClient
    # ────────────────────────────────────────────────────────────────────

    async def _handle_server_request(self, req_id: Any, method: str, params: Dict[str, Any]) -> None:
        thread_id = str(params.get("threadId") or "")
        item_id = str(params.get("itemId") or f"req_{req_id}")
        req_turn_id = str(params.get("turnId") or params.get("turn_id") or "")
        st = self._threads.get(thread_id)

        # 严格按 turnId 隔离服务端主动审批请求：已结束或非当前轮次的迟到审批一律直接拒绝，绝不进入权限处理器
        if st is not None and (
            (req_turn_id and self._is_stale_or_foreign_turn(st, req_turn_id))
            or (not req_turn_id and st.turn_phase == "idle" and not st.active_turn_id)
        ):
            if method == "item/permissions/requestApproval":
                await self._send_response(req_id, result={"permissions": {}, "scope": "turn"})
            elif method == "item/tool/requestUserInput":
                await self._send_response(req_id, result={"answers": {}})
            elif method == "mcpServer/elicitation/request":
                await self._send_response(req_id, result={"action": "cancel"})
            else:
                await self._send_response(req_id, result={"decision": "cancel"})
            return

        if method == "item/commandExecution/requestApproval":
            meta = st.command_metadata.get(item_id, {}) if st else {}
            command_str = _extract_item_command_str(params) or str(meta.get("command") or "")
            cwd_str = str(params.get("cwd") or meta.get("cwd") or (st.cwd if st else ""))
            decision_pairs = _build_command_approval_options(params)
            options = [opt for opt, _ in decision_pairs]
            tool_call = {
                "toolCallId": item_id,
                "kind": "execute",
                "title": command_str or "Run command",
                "rawInput": {
                    "command": command_str,
                    "cwd": cwd_str,
                    "reason": params.get("reason"),
                },
            }
            decision: Any = "decline"
            try:
                resp = await self._client.request_permission(
                    options=options,
                    session_id=thread_id,
                    tool_call=tool_call,
                )
                decision = self._map_permission_response_to_decision(resp, decision_pairs, default="decline")
            except Exception as exc:  # noqa: BLE001
                logger.warning("[CODEX-APP-SERVER] command approval error: %s", exc)
                decision = "cancel"
            await self._send_response(req_id, result={"decision": decision})
            return

        if method == "item/fileChange/requestApproval":
            decision_pairs = [
                ({"optionId": "allow_once", "name": "Yes, proceed", "kind": "allow_once"}, "accept"),
                ({"optionId": "allow_session", "name": "Allow for session", "kind": "allow_always"}, "acceptForSession"),
                ({"optionId": "reject_once", "name": "Decline", "kind": "reject_once"}, "decline"),
            ]
            options = [opt for opt, _ in decision_pairs]
            reason = str(params.get("reason") or "File modification")
            grant_root = params.get("grantRoot")
            locations = [{"path": str(grant_root)}] if grant_root else []
            tool_call = {
                "toolCallId": item_id,
                "kind": "edit",
                "title": reason,
                "locations": locations,
                "rawInput": {"reason": reason, "grantRoot": grant_root},
            }
            decision = "decline"
            try:
                resp = await self._client.request_permission(
                    options=options,
                    session_id=thread_id,
                    tool_call=tool_call,
                )
                decision = self._map_permission_response_to_decision(resp, decision_pairs, default="decline")
            except Exception as exc:  # noqa: BLE001
                logger.warning("[CODEX-APP-SERVER] fileChange approval error: %s", exc)
                decision = "cancel"
            await self._send_response(req_id, result={"decision": decision})
            return

        if method == "item/permissions/requestApproval":
            requested_perms = params.get("permissions") if isinstance(params.get("permissions"), dict) else {}
            options = [
                {"optionId": "allow_turn", "name": "Grant for this turn", "kind": "allow_once"},
                {"optionId": "allow_session", "name": "Grant for session", "kind": "allow_always"},
                {"optionId": "reject_once", "name": "Deny", "kind": "reject_once"},
            ]
            tool_call = {
                "toolCallId": item_id,
                "kind": "other",
                "title": str(params.get("reason") or "Additional sandbox permissions"),
                "rawInput": {"permissions": requested_perms, "cwd": params.get("cwd")},
            }
            granted: Dict[str, Any] = {}
            scope = "turn"
            try:
                resp = await self._client.request_permission(
                    options=options,
                    session_id=thread_id,
                    tool_call=tool_call,
                )
                oid = self._extract_selected_option_id(resp)
                if oid == "allow_turn":
                    granted = {k: v for k, v in requested_perms.items() if k in ("network", "fileSystem") and v}
                    scope = "turn"
                elif oid == "allow_session":
                    granted = {k: v for k, v in requested_perms.items() if k in ("network", "fileSystem") and v}
                    scope = "session"
            except Exception as exc:  # noqa: BLE001
                logger.warning("[CODEX-APP-SERVER] permissions approval error: %s", exc)
            await self._send_response(req_id, result={"permissions": granted, "scope": scope})
            return

        if method == "item/tool/requestUserInput":
            await self._send_response(req_id, result={"answers": {}})
            return

        if method == "mcpServer/elicitation/request":
            await self._send_response(req_id, result={"action": "cancel"})
            return

        await self._send_response(
            req_id,
            error={"code": -32601, "message": f"Unsupported server request: {method}"},
        )

    @staticmethod
    def _extract_selected_option_id(resp: Any) -> Optional[str]:
        outcome = getattr(resp, "outcome", None)
        if outcome is None and isinstance(resp, dict):
            outcome = resp.get("outcome")
        if outcome is None:
            return None
        oid = getattr(outcome, "option_id", None) or getattr(outcome, "optionId", None)
        if oid is None and isinstance(outcome, dict):
            oid = outcome.get("optionId") or outcome.get("option_id")
        return str(oid) if oid else None

    def _map_permission_response_to_decision(
        self,
        resp: Any,
        decision_pairs: Sequence[Tuple[Dict[str, str], Any]],
        *,
        default: str = "decline",
    ) -> Any:
        oid = self._extract_selected_option_id(resp)
        if not oid:
            return default
        for opt, dec in decision_pairs:
            if opt.get("optionId") == oid:
                return dec
        return default

    # ────────────────────────────────────────────────────────────────────
    # Server notifications -> LiuruyanAcpHostClient.session_update
    # ────────────────────────────────────────────────────────────────────

    async def _emit_update(self, thread_id: str, update: Dict[str, Any]) -> None:
        if not thread_id or not update:
            return
        await self._client.session_update(session_id=thread_id, update=update)

    @staticmethod
    def _extract_notification_turn_id(
        st: Optional[_ThreadRuntimeState],
        method: str,
        params: Dict[str, Any],
    ) -> str:
        raw_tid = params.get("turnId") or params.get("turn_id")
        if raw_tid:
            return str(raw_tid)
        turn_obj = params.get("turn")
        if isinstance(turn_obj, dict) and turn_obj.get("id"):
            return str(turn_obj["id"])
        item_id = str(
            params.get("itemId")
            or (params.get("item", {}).get("id") if isinstance(params.get("item"), dict) else "")
            or ""
        )
        if st is not None and item_id and item_id in st.item_turn_ids:
            return st.item_turn_ids[item_id]
        return ""

    @staticmethod
    def _is_stale_or_foreign_turn(
        st: Optional[_ThreadRuntimeState],
        notif_turn_id: str,
    ) -> bool:
        if st is None:
            return False
        if notif_turn_id and notif_turn_id in st.stale_turn_ids:
            return True
        if st.turn_phase == "idle":
            # 无活跃轮次时忽略迟到的正文/工具增量
            return True
        expected_tid = st.pending_turn_target_id or st.active_turn_id
        if expected_tid:
            if notif_turn_id and notif_turn_id != expected_tid:
                return True
            return False
        # turn_phase == "starting" 且尚未收到 turn/start 返回的新 turnId：
        # 仅放行本次启动窗口内通过 turn/started 宣告过的 turnId（拦截旧轮次迟到帧）
        if notif_turn_id and notif_turn_id not in st.started_in_current_prompt:
            return True
        if not notif_turn_id and not st.started_in_current_prompt:
            return True
        return False

    async def _handle_notification(self, method: str, params: Dict[str, Any]) -> None:
        if method == "account/rateLimits/updated":
            rl = params.get("rateLimits")
            if isinstance(rl, dict):
                self._latest_rate_limits = {"rateLimits": rl}
            return

        thread_id = str(params.get("threadId") or "")
        if not thread_id:
            return
        st = self._threads.get(thread_id)

        if method == "turn/started":
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            tid = str(turn.get("id") or "")
            if st is not None and tid:
                if tid in st.stale_turn_ids:
                    return
                if st.turn_phase == "idle":
                    # 慢启动取消窗口超时后迟到的 turn/started：绝不写回 active_turn_id，若有挂起取消意图则立即后台补发 turn/interrupt
                    st.mark_turn_stale(tid)
                    if st.deferred_cancel_count > 0:
                        st.deferred_cancel_count -= 1
                        if tid not in st.completed_turn_ids:
                            st.pending_interrupt_turn_ids.add(tid)
                            self._spawn_bg(self._send_deferred_interrupt(thread_id, tid))
                    return
                if st.turn_phase == "starting":
                    st.started_in_current_prompt.add(tid)
                st.active_turn_id = tid
                st.last_turn_error = None
            return

        if method == "turn/completed":
            turn = params.get("turn") if isinstance(params.get("turn"), dict) else {}
            tid = str(turn.get("id") or "")
            status = str(turn.get("status") or "")
            if status == "inProgress":
                return
            if st is not None:
                if tid:
                    st.mark_turn_completed(tid)
                if tid and tid in st.stale_turn_ids:
                    return
                if st.active_turn_id == tid:
                    st.active_turn_id = None
                pf = st.pending_turn_future
                # 严格按 turnId 匹配：若尚在 STARTING（pending_turn_target_id 为空），
                # 绝不直接 resolve 新轮次 future，先按 tid 暂存，待 turn/start 拿到真实 turnId 后精确匹配！
                if pf is not None and not pf.done() and st.pending_turn_target_id:
                    if not tid or st.pending_turn_target_id == tid:
                        st.mark_turn_stale(tid)
                        pf.set_result(turn)
                    else:
                        st.mark_turn_stale(tid)
                elif tid:
                    st.early_completions[tid] = turn
            return

        notif_turn_id = self._extract_notification_turn_id(st, method, params)

        if method == "error":
            if self._is_stale_or_foreign_turn(st, notif_turn_id):
                return
            will_retry = bool(params.get("willRetry", False))
            if not will_retry and st is not None:
                err_obj = params.get("error")
                if isinstance(err_obj, dict):
                    st.last_turn_error = str(err_obj.get("message") or err_obj)
                elif err_obj:
                    st.last_turn_error = str(err_obj)
            return

        if method == "thread/tokenUsage/updated":
            tu = params.get("tokenUsage") if isinstance(params.get("tokenUsage"), dict) else {}
            last_bucket = _parse_token_bucket(tu.get("last"))
            total_bucket = _parse_token_bucket(tu.get("total"))
            ctx_win = _nonneg_int(tu.get("modelContextWindow") or tu.get("model_context_window"))
            if st is not None:
                if notif_turn_id:
                    if st.turn_phase == "idle":
                        if notif_turn_id in st.stale_turn_ids:
                            return
                    elif self._is_stale_or_foreign_turn(st, notif_turn_id):
                        return
                # 冷恢复且未持久化历史累计基线时：首条 tokenUsage 到来用 (total - last) 精确反推恢复前历史基线
                if st.turn_phase in ("starting", "running", "interrupting") and st.active_turn_baseline is None:
                    st.active_turn_baseline = _diff_token_buckets(total_bucket, last_bucket)
                    st.needs_usage_baseline = False
                elif st.turn_phase == "idle":
                    # 轮次外（如 resume 回放）收到的历史累计用量直接作为后续基线
                    st.needs_usage_baseline = False
                st.last_tokens = last_bucket
                st.total_tokens = total_bucket
                if ctx_win > 0:
                    st.context_window = ctx_win
            if last_bucket["total"] > 0 and ctx_win > 0:
                await self._emit_update(
                    thread_id,
                    {
                        "sessionUpdate": "usage_update",
                        "used": last_bucket["total"],
                        "size": ctx_win,
                    },
                )
            return

        if self._is_stale_or_foreign_turn(st, notif_turn_id):
            return

        if method == "item/agentMessage/delta":
            delta = params.get("delta")
            item_id = str(params.get("itemId") or "")
            if st is not None and item_id:
                st.streamed_message_ids.add(item_id)
                if notif_turn_id:
                    st.item_turn_ids[item_id] = notif_turn_id
            if isinstance(delta, str) and delta:
                await self._emit_update(
                    thread_id,
                    {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": delta},
                    },
                )
            return

        if method in ("item/reasoning/summaryTextDelta", "item/reasoning/textDelta"):
            delta = params.get("delta")
            if isinstance(delta, str) and delta:
                await self._emit_update(
                    thread_id,
                    {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": {"type": "text", "text": delta},
                    },
                )
            return

        if method == "item/reasoning/summaryPartAdded":
            await self._emit_update(
                thread_id,
                {
                    "sessionUpdate": "agent_thought_chunk",
                    "content": {"type": "text", "text": "\n\n"},
                },
            )
            return

        if method == "item/commandExecution/outputDelta":
            item_id = str(params.get("itemId") or "")
            delta = params.get("delta")
            if item_id and isinstance(delta, str) and delta:
                await self._emit_update(
                    thread_id,
                    {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": item_id,
                        "status": "in_progress",
                        "_meta": {
                            "terminal_output_delta": {
                                "terminal_id": item_id,
                                "data": delta,
                            }
                        },
                    },
                )
            return

        if method == "item/started":
            item = params.get("item") if isinstance(params.get("item"), dict) else {}
            item_id = str(item.get("id") or "")
            if st is not None and item_id and notif_turn_id:
                st.item_turn_ids[item_id] = notif_turn_id
            upd = self._translate_item_started(st, item)
            if upd:
                await self._emit_update(thread_id, upd)
            return

        if method == "item/completed":
            item = params.get("item") if isinstance(params.get("item"), dict) else {}
            upd = self._translate_item_completed(st, item)
            if upd:
                await self._emit_update(thread_id, upd)
            return

        if method == "turn/plan/updated":
            plan = params.get("plan")
            if isinstance(plan, list) and plan:
                entries = []
                for step in plan:
                    if not isinstance(step, dict):
                        continue
                    content = str(step.get("step") or step.get("content") or "").strip()
                    status_raw = str(step.get("status") or "pending").lower()
                    status = (
                        "completed"
                        if status_raw == "completed"
                        else ("in_progress" if status_raw in ("inprogress", "in_progress") else "pending")
                    )
                    if content:
                        entries.append({"content": content, "status": status})
                if entries:
                    await self._emit_update(thread_id, {"sessionUpdate": "plan", "entries": entries})
            return

    def _translate_item_started(
        self,
        st: Optional[_ThreadRuntimeState],
        item: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        itype = str(item.get("type") or "")
        item_id = str(item.get("id") or "")
        if not item_id:
            return None

        if itype == "commandExecution":
            cmd_str = _extract_item_command_str(item)
            cwd_str = str(item.get("cwd") or (st.cwd if st else ""))
            if st is not None:
                st.command_metadata[item_id] = {"command": cmd_str, "cwd": cwd_str}
            return {
                "sessionUpdate": "tool_call",
                "toolCallId": item_id,
                "kind": "execute",
                "title": cmd_str or "Run command",
                "status": "in_progress",
                "rawInput": {"command": cmd_str, "cwd": cwd_str},
            }

        if itype == "fileChange":
            changes = item.get("changes") if isinstance(item.get("changes"), list) else []
            locations = [
                {"path": str(c.get("path"))}
                for c in changes
                if isinstance(c, dict) and c.get("path")
            ]
            return {
                "sessionUpdate": "tool_call",
                "toolCallId": item_id,
                "kind": "edit",
                "title": "Edit files",
                "status": "in_progress",
                "locations": locations,
                "rawInput": {"paths": [loc["path"] for loc in locations]},
            }

        if itype == "webSearch":
            query = str(item.get("query") or "")
            return {
                "sessionUpdate": "tool_call",
                "toolCallId": item_id,
                "kind": "search",
                "title": f"web_search: {query}" if query else "web_search",
                "status": "in_progress",
                "rawInput": {"query": query},
            }

        if itype == "mcpToolCall":
            server = str(item.get("server") or "mcp")
            tool = str(item.get("tool") or "tool")
            return {
                "sessionUpdate": "tool_call",
                "toolCallId": item_id,
                "kind": "other",
                "title": f"{server}/{tool}",
                "status": "in_progress",
                "rawInput": item.get("arguments") or {},
                "_meta": {"is_mcp_tool_call": True},
            }

        if itype == "collabAgentToolCall":
            tool_name = str(item.get("tool") or "spawnAgent")
            return {
                "sessionUpdate": "tool_call",
                "toolCallId": item_id,
                "kind": "other",
                "title": tool_name,
                "status": "in_progress",
                "rawInput": {"prompt": item.get("prompt") or "", "subagent_type": tool_name},
            }

        return None

    def _translate_item_completed(
        self,
        st: Optional[_ThreadRuntimeState],
        item: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        itype = str(item.get("type") or "")
        item_id = str(item.get("id") or "")
        if not item_id:
            return None

        raw_status = str(item.get("status") or "completed").lower()
        status = (
            "failed"
            if raw_status in ("failed", "declined", "error")
            else ("cancelled" if raw_status in ("interrupted", "cancelled") else "completed")
        )

        if itype == "agentMessage":
            if st is not None and item_id in st.streamed_message_ids:
                st.streamed_message_ids.discard(item_id)
                return None
            text = str(item.get("text") or "")
            if text:
                return {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": text},
                }
            return None

        if itype == "commandExecution":
            agg = item.get("aggregatedOutput")
            if agg is None:
                agg = item.get("aggregated_output")
            exit_code = item.get("exitCode")
            if exit_code is None:
                exit_code = item.get("exit_code")
            upd: Dict[str, Any] = {
                "sessionUpdate": "tool_call_update",
                "toolCallId": item_id,
                "kind": "execute",
                "status": status,
                "content": [],
            }
            if isinstance(agg, str) and agg:
                upd["rawOutput"] = {"output": agg}
            if isinstance(exit_code, int) and not isinstance(exit_code, bool):
                upd["_meta"] = {"terminal_exit": {"terminal_id": item_id, "exit_code": exit_code}}
            return upd

        if itype == "fileChange":
            changes = item.get("changes") if isinstance(item.get("changes"), list) else []
            summary_lines: List[str] = []
            content_blocks: List[Dict[str, Any]] = []
            for c in changes:
                if not isinstance(c, dict):
                    continue
                path = str(c.get("path") or "")
                diff_txt = str(c.get("diff") or "")
                kind_obj = c.get("kind")
                kind_str = (
                    str(kind_obj.get("type") or "update")
                    if isinstance(kind_obj, dict)
                    else str(kind_obj or "update")
                )
                if path:
                    summary_lines.append(f"{kind_str}: {path}")
                if diff_txt:
                    content_blocks.append({"type": "text", "text": diff_txt})
            return {
                "sessionUpdate": "tool_call_update",
                "toolCallId": item_id,
                "kind": "edit",
                "status": status,
                "content": content_blocks if content_blocks else (
                    [{"type": "text", "text": "\n".join(summary_lines)}] if summary_lines else []
                ),
            }

        if itype in ("webSearch", "mcpToolCall", "collabAgentToolCall"):
            raw_out = item.get("result") or item.get("error") or item.get("output") or item.get("action")
            return {
                "sessionUpdate": "tool_call_update",
                "toolCallId": item_id,
                "status": status,
                "rawOutput": raw_out,
            }

        return None

    # ────────────────────────────────────────────────────────────────────
    # ACP-compatible high-level methods called by pool.py / runner.py / engines.py
    # ────────────────────────────────────────────────────────────────────

    async def _refresh_models(self) -> None:
        models: List[Dict[str, Any]] = []
        cursor: Optional[str] = None
        for _ in range(5):
            params: Dict[str, Any] = {}
            if cursor:
                params["cursor"] = cursor
            resp = await self.send_request("model/list", params, timeout=20.0)
            if not isinstance(resp, dict):
                break
            data = resp.get("data")
            if isinstance(data, list):
                for entry in data:
                    if isinstance(entry, dict) and not entry.get("hidden"):
                        models.append(entry)
            cursor = resp.get("nextCursor") or resp.get("next_cursor")
            if not cursor:
                break
        if models:
            self._models_cache = models
            default_entry = next((m for m in models if m.get("isDefault")), models[0])
            self._default_model = str(default_entry.get("id") or default_entry.get("model") or "")
            self._default_effort = str(default_entry.get("defaultReasoningEffort") or "medium")

    def _build_config_options(
        self,
        *,
        current_model: Optional[str],
        current_effort: Optional[str],
        current_mode: str,
    ) -> List[Dict[str, Any]]:
        cur_m = current_model or self._default_model or ""
        model_opts = []
        selected_model_obj: Optional[Dict[str, Any]] = None
        for m in self._models_cache:
            mid = str(m.get("id") or m.get("model") or "").strip()
            if not mid:
                continue
            if mid == cur_m:
                selected_model_obj = m
            model_opts.append(
                {
                    "value": mid,
                    "name": str(m.get("displayName") or mid),
                    "description": str(m.get("description") or ""),
                }
            )
        if not model_opts and cur_m:
            model_opts.append({"value": cur_m, "name": cur_m, "description": ""})
        if selected_model_obj is None and self._models_cache:
            selected_model_obj = self._models_cache[0]

        effort_opts: List[Dict[str, str]] = []
        raw_efforts = (
            selected_model_obj.get("supportedReasoningEfforts")
            if isinstance(selected_model_obj, dict)
            else None
        )
        if isinstance(raw_efforts, list) and raw_efforts:
            for item in raw_efforts:
                if isinstance(item, dict):
                    val = str(item.get("reasoningEffort") or item.get("value") or "").strip()
                    if val:
                        effort_opts.append(
                            {
                                "value": val,
                                "name": val.capitalize(),
                                "description": str(item.get("description") or ""),
                            }
                        )
        if not effort_opts:
            effort_opts = [dict(x) for x in _DEFAULT_EFFORTS]

        cur_eff = current_effort or (
            str(selected_model_obj.get("defaultReasoningEffort") or "")
            if isinstance(selected_model_obj, dict)
            else ""
        ) or self._default_effort or effort_opts[0]["value"]

        mode_opts = [
            {"value": m["id"], "name": m["name"], "description": m["description"]}
            for m in _CODEX_MODE_SPECS
        ]

        return [
            {
                "id": "model",
                "category": "model",
                "currentValue": cur_m or (model_opts[0]["value"] if model_opts else ""),
                "options": model_opts,
            },
            {
                "id": "reasoning_effort",
                "category": "thought_level",
                "currentValue": cur_eff,
                "options": effort_opts,
            },
            {
                "id": "mode",
                "category": "mode",
                "currentValue": current_mode if current_mode in _MODE_BY_ID else "agent",
                "options": mode_opts,
            },
        ]

    async def initialize(
        self,
        *,
        protocol_version: int = 1,  # noqa: ARG002
        client_capabilities: Optional[Dict[str, Any]] = None,  # noqa: ARG002
        client_info: Optional[Dict[str, Any]] = None,
    ) -> Any:
        cinfo = client_info or {"name": "liuruyan", "title": "Liuruyan", "version": "2.0"}
        res = await self.send_request(
            "initialize",
            {
                "clientInfo": {
                    "name": str(cinfo.get("name") or "liuruyan"),
                    "title": str(cinfo.get("title") or "Liuruyan"),
                    "version": str(cinfo.get("version") or "2.0"),
                },
                "capabilities": {"experimentalApi": True},
            },
            timeout=20.0,
        )
        await self.send_notification("initialized", {})

        if isinstance(res, dict):
            self._codex_home = res.get("codexHome")
            self._user_agent = res.get("userAgent")

        # Pre-fetch model catalog best-effort (used by new_session / resume_session)
        try:
            await self._refresh_models()
        except Exception as exc:  # noqa: BLE001
            logger.debug("[CODEX-APP-SERVER] model/list skipped during init: %s", exc)

        # Extract CLI version from userAgent e.g. "liuruyan/0.177.4 (...)"
        cli_ver = None
        if isinstance(self._user_agent, str) and "/" in self._user_agent:
            cli_ver = self._user_agent.split("/", 1)[1].split(" ", 1)[0].strip() or None

        return SimpleNamespace(
            agent_info=SimpleNamespace(
                name="codex-app-server",
                title="Codex (Native App Server)",
                version=cli_ver,
            ),
            agent_capabilities=SimpleNamespace(
                load_session=True,
                session_capabilities=SimpleNamespace(
                    resume={},
                    fork={},
                    close={},
                    list={},
                ),
                prompt_capabilities=SimpleNamespace(
                    image=True,
                    audio=False,
                    embedded_context=True,
                ),
                field_meta={
                    "steering": {"supported": True, "transport": "codex_app_server"},
                    "driver": "app_server",
                },
            ),
            field_meta={
                "steering": {"supported": True, "transport": "codex_app_server"},
                "driver": "app_server",
            },
        )

    async def new_session(
        self,
        *,
        cwd: str,
        mcp_servers: Optional[List[Any]] = None,  # noqa: ARG002
    ) -> Any:
        if not self._models_cache:
            with contextlib.suppress(Exception):
                await self._refresh_models()
        mode_spec = _MODE_BY_ID["agent"]
        resp = await self.send_request(
            "thread/start",
            {
                "cwd": cwd,
                "approvalPolicy": mode_spec["approvalPolicy"],
                "sandbox": mode_spec["sandbox"],
            },
            timeout=25.0,
        )
        if not isinstance(resp, dict) or not isinstance(resp.get("thread"), dict):
            raise RuntimeError(f"Codex thread/start returned invalid response: {resp!r}")
        thread = resp["thread"]
        thread_id = str(thread.get("id") or "")
        if not thread_id:
            raise RuntimeError("Codex thread/start returned empty thread id")

        cur_model = str(resp.get("model") or thread.get("model") or self._default_model or "") or None
        cur_effort = str(resp.get("reasoningEffort") or thread.get("reasoningEffort") or self._default_effort or "") or None
        st = _ThreadRuntimeState(
            thread_id=thread_id,
            cwd=cwd,
            model=cur_model,
            effort=cur_effort,
            mode_id="agent",
        )
        self._threads[thread_id] = st
        return SimpleNamespace(
            session_id=thread_id,
            config_options=self._build_config_options(
                current_model=st.model,
                current_effort=st.effort,
                current_mode=st.mode_id,
            ),
        )

    async def resume_session(
        self,
        *,
        cwd: str,
        session_id: str,
        mcp_servers: Optional[List[Any]] = None,  # noqa: ARG002
    ) -> Any:
        if not self._models_cache:
            with contextlib.suppress(Exception):
                await self._refresh_models()
        resp = await self.send_request(
            "thread/resume",
            {
                "threadId": session_id,
                "cwd": cwd,
            },
            timeout=25.0,
        )
        if not isinstance(resp, dict):
            raise RuntimeError(f"Codex thread/resume returned invalid response: {resp!r}")
        thread = resp.get("thread") if isinstance(resp.get("thread"), dict) else {}
        thread_id = str(thread.get("id") or session_id)
        cur_model = str(resp.get("model") or thread.get("model") or self._default_model or "") or None
        cur_effort = str(resp.get("reasoningEffort") or thread.get("reasoningEffort") or self._default_effort or "") or None
        prev = self._threads.get(thread_id)
        if prev is not None:
            st = prev
        else:
            st = _ThreadRuntimeState(
                thread_id=thread_id,
                cwd=cwd,
                needs_usage_baseline=True,
            )
        st.cwd = cwd
        if cur_model:
            st.model = cur_model
        if cur_effort:
            st.effort = cur_effort
        self._threads[thread_id] = st
        return SimpleNamespace(
            session_id=thread_id,
            config_options=self._build_config_options(
                current_model=st.model,
                current_effort=st.effort,
                current_mode=st.mode_id,
            ),
        )

    def seed_thread_usage_baseline(
        self,
        session_id: str,
        total_tokens: Optional[Dict[str, Any]],
    ) -> None:
        """从持久化会话绑定中回填冷恢复前已知的线程累计 Token 基线，避免重启后重算历史用量。"""
        if not session_id or not isinstance(total_tokens, dict):
            return
        st = self._threads.get(session_id)
        if st is None or not st.needs_usage_baseline:
            return
        if all(
            k in total_tokens
            for k in ("total", "uncached_input", "cached_read", "cached_write", "output", "reasoning")
        ):
            st.total_tokens = {
                k: _nonneg_int(total_tokens.get(k))
                for k in ("total", "uncached_input", "cached_read", "cached_write", "output", "reasoning")
            }
            st.needs_usage_baseline = False

    def get_thread_usage_snapshot(self, session_id: str) -> Optional[Dict[str, int]]:
        st = self._threads.get(session_id)
        if st is None:
            return None
        if st.total_tokens.get("total", 0) <= 0 and st.total_tokens.get("output", 0) <= 0:
            return None
        return dict(st.total_tokens)

    async def load_session(
        self,
        *,
        cwd: str,
        session_id: str,
        mcp_servers: Optional[List[Any]] = None,
    ) -> Any:
        return await self.resume_session(cwd=cwd, session_id=session_id, mcp_servers=mcp_servers)

    async def close_session(self, *, session_id: str) -> None:
        self._threads.pop(session_id, None)
        if not self._closed and session_id:
            with contextlib.suppress(Exception):
                await self.send_request(
                    "thread/unsubscribe",
                    {"threadId": session_id},
                    timeout=3.0,
                )

    async def set_config_option(
        self,
        *,
        config_id: str,
        session_id: str,
        value: str,
    ) -> Any:
        st = self._threads.setdefault(session_id, _ThreadRuntimeState(thread_id=session_id, cwd=os.getcwd()))
        if config_id == "model":
            st.model = value
        elif config_id in ("reasoning_effort", "thought_level", "effort"):
            st.effort = value
        elif config_id == "mode" and value in _MODE_BY_ID:
            st.mode_id = value
        return SimpleNamespace(
            config_options=self._build_config_options(
                current_model=st.model,
                current_effort=st.effort,
                current_mode=st.mode_id,
            )
        )

    async def set_session_mode(self, *, mode_id: str, session_id: str) -> Any:
        st = self._threads.setdefault(session_id, _ThreadRuntimeState(thread_id=session_id, cwd=os.getcwd()))
        if mode_id in _MODE_BY_ID:
            st.mode_id = mode_id
        return SimpleNamespace(
            config_options=self._build_config_options(
                current_model=st.model,
                current_effort=st.effort,
                current_mode=st.mode_id,
            )
        )

    async def prompt(
        self,
        *,
        prompt: Sequence[Any],
        session_id: str,
    ) -> Any:
        st = self._threads.setdefault(session_id, _ThreadRuntimeState(thread_id=session_id, cwd=os.getcwd()))
        st.active_turn_baseline = None if st.needs_usage_baseline else dict(st.total_tokens)
        st.last_turn_error = None
        st.streamed_message_ids.clear()
        st.started_in_current_prompt.clear()
        st.item_turn_ids.clear()
        st.cancel_requested = False
        st.active_turn_id = None
        st.turn_phase = "starting"

        mode_spec = _MODE_BY_ID.get(st.mode_id) or _MODE_BY_ID["agent"]
        sandbox_policy = dict(mode_spec["sandboxPolicy"])
        if sandbox_policy.get("type") == "workspaceWrite" and st.cwd:
            sandbox_policy["writableRoots"] = [st.cwd]

        params: Dict[str, Any] = {
            "threadId": session_id,
            "input": _build_turn_input_items(prompt),
            "cwd": st.cwd,
            "approvalPolicy": mode_spec["approvalPolicy"],
            "sandboxPolicy": sandbox_policy,
        }
        if st.model:
            params["model"] = st.model
        if st.effort:
            params["effort"] = st.effort

        loop = asyncio.get_running_loop()
        turn_fut: asyncio.Future[Dict[str, Any]] = loop.create_future()
        st.pending_turn_future = turn_fut
        st.pending_turn_target_id = None
        turn_id = ""
        # 将 turn/start 放入独立子任务以便 shield：即使上层 1.5s 取消窗口提前取消 prompt()，
        # 仍可保活等待服务端迟到的 turnId 并在后台补发 turn/interrupt，避免远端轮次失控。
        start_rpc_task: asyncio.Task[Any] = asyncio.create_task(
            self.send_request("turn/start", params, timeout=30.0)
        )
        self._bg_tasks.add(start_rpc_task)
        start_rpc_task.add_done_callback(self._bg_tasks.discard)

        try:
            start_resp = await asyncio.shield(start_rpc_task)
            turn_obj = start_resp.get("turn") if isinstance(start_resp, dict) else None
            turn_id = str(turn_obj.get("id") or "") if isinstance(turn_obj, dict) else ""
            if turn_id:
                st.pending_turn_target_id = turn_id
                st.started_in_current_prompt.add(turn_id)
                early = st.early_completions.pop(turn_id, None)
                if early is not None:
                    st.mark_turn_stale(turn_id)
                    if not turn_fut.done():
                        turn_fut.set_result(early)
                elif not turn_fut.done():
                    st.active_turn_id = turn_id
                    if st.cancel_requested:
                        st.turn_phase = "interrupting"
                        with contextlib.suppress(Exception):
                            await self.send_request(
                                "turn/interrupt",
                                {"threadId": session_id, "turnId": turn_id},
                                timeout=5.0,
                            )
                    else:
                        st.turn_phase = "running"

            completed_turn = await turn_fut
        except asyncio.CancelledError:
            effective_tid = turn_id or st.active_turn_id or ""
            if not effective_tid and not start_rpc_task.done():
                # prompt() 在拿到 turnId 前即被取消：保留延迟取消意图，待迟到的 turn/start 响应或 turn/started 到达时立即补发 turn/interrupt
                st.deferred_cancel_count += 1
                start_rpc_task.add_done_callback(
                    lambda fut, _sid=session_id, _st=st: self._on_orphaned_turn_start(_sid, _st, fut)
                )
            elif effective_tid and st.turn_phase != "interrupting":
                st.mark_turn_stale(effective_tid)
                if effective_tid not in st.completed_turn_ids:
                    st.pending_interrupt_turn_ids.add(effective_tid)
                    self._spawn_bg(self._send_deferred_interrupt(session_id, effective_tid))
            raise
        finally:
            if turn_id:
                st.mark_turn_stale(turn_id)
            elif st.active_turn_id:
                st.mark_turn_stale(st.active_turn_id)
            st.active_turn_id = None
            st.turn_phase = "idle"
            st.cancel_requested = False
            st.started_in_current_prompt.clear()
            if st.pending_turn_future is turn_fut:
                st.pending_turn_future = None
                st.pending_turn_target_id = None

        baseline_for_diff = (
            st.active_turn_baseline
            if st.active_turn_baseline is not None
            else _parse_token_bucket(None)
        )
        delta_bucket = _diff_token_buckets(st.total_tokens, baseline_for_diff)
        usage_payload = _bucket_to_prompt_usage(delta_bucket)
        st.active_turn_baseline = None

        status = str(completed_turn.get("status") or "completed").lower()
        if status == "failed":
            err_obj = completed_turn.get("error")
            err_msg = (
                str(err_obj.get("message") or err_obj)
                if isinstance(err_obj, dict)
                else str(err_obj or st.last_turn_error or "Codex turn failed")
            )
            raise RuntimeError(err_msg)

        stop_reason = "cancelled" if status in ("interrupted", "cancelled") else "end_turn"
        return SimpleNamespace(
            stop_reason=stop_reason,
            usage=usage_payload,
        )

    def _on_orphaned_turn_start(
        self,
        session_id: str,
        st: _ThreadRuntimeState,
        fut: asyncio.Task[Any],
    ) -> None:
        if self._closed or fut.cancelled():
            return
        try:
            resp = fut.result()
        except Exception:
            if st.deferred_cancel_count > 0:
                st.deferred_cancel_count -= 1
            return
        turn_obj = resp.get("turn") if isinstance(resp, dict) else None
        tid = str(turn_obj.get("id") or "") if isinstance(turn_obj, dict) else ""
        if not tid:
            if st.deferred_cancel_count > 0:
                st.deferred_cancel_count -= 1
            return
        if tid in st.stale_turn_ids:
            # 已被迟到的 turn/started 拦截并补发过中断，不重复补发
            return
        st.mark_turn_stale(tid)
        if st.deferred_cancel_count > 0:
            st.deferred_cancel_count -= 1
        if tid not in st.completed_turn_ids:
            st.pending_interrupt_turn_ids.add(tid)
            self._spawn_bg(self._send_deferred_interrupt(session_id, tid))

    async def _send_deferred_interrupt(self, session_id: str, turn_id: str) -> None:
        if self._closed or not session_id or not turn_id:
            return
        try:
            await self.send_request(
                "turn/interrupt",
                {"threadId": session_id, "turnId": turn_id},
                timeout=5.0,
            )
        except Exception:
            st = self._threads.get(session_id)
            if st is not None:
                st.pending_interrupt_turn_ids.discard(turn_id)

    def has_unconfirmed_cancel(self, session_id: str) -> bool:
        """检查该原生线程是否仍有未确认远端终止的取消/进行中轮次，供连接池禁止提前复用。"""
        st = self._threads.get(session_id)
        if st is None:
            return False
        return st.deferred_cancel_count > 0 or bool(st.pending_interrupt_turn_ids) or st.turn_phase != "idle"

    async def cancel(self, *, session_id: str) -> bool:
        """取消当前活跃或正在启动中的轮次。仅当实际发出中断或登记启动期取消意图时返回 True。"""
        st = self._threads.get(session_id)
        if st is None or st.turn_phase == "idle":
            return False
        st.cancel_requested = True
        if st.turn_phase == "starting" and not st.active_turn_id:
            # 尚在等待 turn/start 返回 turnId：登记取消意图，拿到 turnId 后立即补发 turn/interrupt
            return True
        if not st.active_turn_id:
            return False
        st.turn_phase = "interrupting"
        try:
            await self.send_request(
                "turn/interrupt",
                {"threadId": session_id, "turnId": st.active_turn_id},
                timeout=5.0,
            )
            return True
        except Exception as exc:  # noqa: BLE001
            logger.debug("[CODEX-APP-SERVER] turn/interrupt failed thread=%s: %s", session_id, exc)
            return False

    async def ext_method(self, method: str, params: Dict[str, Any]) -> Any:
        """Bridge standard pool/engine extension queries straight onto native Codex RPCs."""
        if method == "session/steering":
            session_id = str(params.get("sessionId") or "")
            st = self._threads.get(session_id)
            if st is None or not st.active_turn_id:
                return {"outcome": "promptRequired"}
            raw_prompt = params.get("prompt") or []
            input_items = _build_turn_input_items(raw_prompt)
            try:
                res = await self.send_request(
                    "turn/steer",
                    {
                        "threadId": session_id,
                        "expectedTurnId": st.active_turn_id,
                        "input": input_items,
                    },
                    timeout=10.0,
                )
                return {"outcome": "injected", "result": res}
            except CodexAppServerRpcError as exc:
                low = exc.message.lower()
                if "turn" in low and ("not" in low or "idle" in low or "mismatch" in low or "active" in low):
                    return {"outcome": "promptRequired", "error": exc.message}
                return {"outcome": "failed", "error": exc.message}

        if method == "auth/status":
            resp = await self.send_request("account/read", {}, timeout=12.0)
            acc = resp.get("account") if isinstance(resp, dict) else None
            requires_auth = bool(resp.get("requiresOpenaiAuth", True)) if isinstance(resp, dict) else True
            if not isinstance(acc, dict):
                return {
                    "state": "unauthenticated" if requires_auth else "authenticated",
                    "accounts": [],
                    "requiresOpenaiAuth": requires_auth,
                }
            acc_type = str(acc.get("type") or "").strip().lower()
            plan = str(acc.get("planType") or "").strip()
            email = str(acc.get("email") or "").strip()
            if acc_type == "chatgpt":
                label = f"ChatGPT {plan.capitalize()}" if plan else "ChatGPT"
            elif acc_type == "apikey":
                label = "OpenAI API Key"
            else:
                label = plan.capitalize() if plan else (email or "Codex")
            return {
                "state": "authenticated",
                "accounts": [
                    {
                        "active": True,
                        "email": email or None,
                        "label": label,
                        "planType": plan or None,
                        "accountType": acc_type or None,
                        "workspaceName": acc.get("workspaceName"),
                    }
                ],
                "requiresOpenaiAuth": requires_auth,
            }

        if method == "quota/status":
            resp = await self.send_request("account/rateLimits/read", {}, timeout=12.0)
            if isinstance(resp, dict):
                self._latest_rate_limits = resp
                return _normalize_rate_limits_to_quota_payload(resp)
            if self._latest_rate_limits:
                return _normalize_rate_limits_to_quota_payload(self._latest_rate_limits)
            return {"pools": []}

        raise CodexAppServerRpcError(-32601, f"Unsupported Codex App Server ext method: {method}")

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for task in list(self._bg_tasks):
            if not task.done():
                task.cancel()
        if not self._reader_task.done():
            self._reader_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._reader_task
        self._fail_all_pending(RuntimeError("Codex App Server connection closed"))
        self._threads.clear()
        with contextlib.suppress(Exception):
            self._stdin.close()
