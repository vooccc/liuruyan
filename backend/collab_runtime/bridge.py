"""Zero-trust ephemeral loopback bridge for external native agents in autonomous collab runs.

Security invariants:
1. Never exposes `LIURUYAN_API_TOKEN` or admin privileges to external agent subprocesses.
2. Issues a per-(run_id, actor_id) 256-bit random token kept strictly in memory, bound to
   a tiny jailed context JSON under `<run_dir>/bridge/<actor_id>.json`.
3. Immediately revokes tokens and deletes bridge files once the run completes, cancels, or stops.
4. Enforces strict single-command inspection (`is_safe_collab_cli_command`) so `readonly` /
   `confirm` permission whitelisting can NEVER be abused via shell chaining or injection.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import re
import secrets
import shlex
import shutil
import threading
from pathlib import Path
from typing import Dict, Optional, Set, Tuple

logger = logging.getLogger(__name__)

BRIDGE_TOKEN_HEADER = "X-Collab-Bridge-Token"
BRIDGE_ACTOR_HEADER = "X-Collab-Actor-Id"

COLLAB_CLI_SCRIPT_PATH = (Path(__file__).resolve().parent / "cli.py").resolve()

_ALLOWED_CLI_SUBCOMMANDS = frozenset({"status", "send", "board"})
# 严禁任何 Shell 拼接/重定向/命令替换元字符，确保白名单只能放行单条纯协作 CLI 命令
_SHELL_METACHAR_RE = re.compile(r"[;&|`$><\r\n]")
_ENV_VAR_EXPANSION_RE = re.compile(r"%[^%\s]+%")

_lock = threading.RLock()
# (run_id, actor_id) -> {"token": str, "ctx_path": str}
_active_grants: Dict[Tuple[str, str], Dict[str, str]] = {}
# (virtual_session_id, actor_id) -> normalized ctx_path
_session_ctx_paths: Dict[Tuple[str, str], str] = {}


def resolve_local_bridge_base_url() -> str:
    """Resolve current backend loopback HTTP base URL."""
    port_raw = (
        os.environ.get("LIURUYAN_ACTUAL_PORT")
        or os.environ.get("LIURUYAN_PORT")
        or "8001"
    ).strip()
    try:
        port = int(port_raw)
        if not (1 <= port <= 65535):
            port = 8001
    except ValueError:
        port = 8001
    return f"http://127.0.0.1:{port}"


def _safe_actor_filename(actor_id: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_\-]+", "_", str(actor_id or "").strip()).strip("_")
    return cleaned[:64] or "member"


def provision_member_bridge(
    *,
    run_id: str,
    actor_id: str,
    run_dir: Path,
    virtual_session_id: Optional[str] = None,
    base_url: Optional[str] = None,
) -> Path:
    """Create or reuse an ephemeral per-(run, member) bridge grant & jailed context JSON."""
    key = (run_id, actor_id)
    bridge_dir = Path(run_dir) / "bridge"
    bridge_dir.mkdir(parents=True, exist_ok=True)
    ctx_path = (bridge_dir / f"{_safe_actor_filename(actor_id)}.json").resolve()
    resolved_base = (base_url or resolve_local_bridge_base_url()).rstrip("/")

    with _lock:
        existing = _active_grants.get(key)
        if existing and Path(existing["ctx_path"]).is_file():
            token = existing["token"]
            ctx_path = Path(existing["ctx_path"]).resolve()
        else:
            token = secrets.token_hex(32)
            payload = {
                "base_url": resolved_base,
                "run_id": run_id,
                "actor_id": actor_id,
                "token": token,
            }
            tmp_path = ctx_path.with_suffix(".tmp")
            tmp_path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            if os.name != "nt":
                try:
                    os.chmod(tmp_path, 0o600)
                except OSError:
                    pass
            os.replace(tmp_path, ctx_path)
            if os.name != "nt":
                try:
                    os.chmod(ctx_path, 0o600)
                except OSError:
                    pass
            _active_grants[key] = {"token": token, "ctx_path": str(ctx_path)}

        if virtual_session_id:
            _session_ctx_paths[(virtual_session_id, actor_id)] = os.path.normcase(str(ctx_path))

    return ctx_path


def verify_bridge_token(run_id: str, actor_id: str, candidate_token: Optional[str]) -> bool:
    """Constant-time verification of an ephemeral per-(run, member) bridge token."""
    if not run_id or not actor_id or not candidate_token:
        return False
    with _lock:
        grant = _active_grants.get((run_id, actor_id))
        if not grant:
            return False
        expected = grant.get("token") or ""
    if not expected:
        return False
    return hmac.compare_digest(candidate_token.strip().encode("utf-8"), expected.encode("utf-8"))


def revoke_run_bridges(run_id: str, run_dir: Optional[Path] = None) -> None:
    """Revoke all ephemeral bridge tokens for `run_id` and delete jailed context files."""
    if not run_id:
        return
    removed_paths: Set[str] = set()
    with _lock:
        for key in [k for k in _active_grants if k[0] == run_id]:
            grant = _active_grants.pop(key, None)
            if grant and grant.get("ctx_path"):
                removed_paths.add(os.path.normcase(grant["ctx_path"]))
        for skey in [k for k, v in _session_ctx_paths.items() if v in removed_paths]:
            _session_ctx_paths.pop(skey, None)

    for raw_p in removed_paths:
        try:
            p = Path(raw_p)
            if p.is_file():
                p.unlink(missing_ok=True)
        except OSError:
            pass

    if run_dir is not None:
        bridge_dir = Path(run_dir) / "bridge"
        if bridge_dir.is_dir():
            shutil.rmtree(bridge_dir, ignore_errors=True)


def get_allowed_bridge_ctx_path(
    lry_session_id: Optional[str],
    agent_id: Optional[str],
) -> Optional[str]:
    """Return normalized authorized ctx_path for `(lry_session_id, agent_id)`, if any."""
    if not lry_session_id or not agent_id:
        return None
    with _lock:
        return _session_ctx_paths.get((lry_session_id, agent_id))


_POWERSHELL_EXES = frozenset({"powershell", "powershell.exe", "pwsh", "pwsh.exe"})
_POWERSHELL_SAFE_FLAGS = frozenset({"-noprofile", "-nop", "-noninteractive", "-noni"})
_LEADING_PS_CALL_RE = re.compile(r"^&\s+(?!&)")


def _strip_one_quote_pair(value: str) -> str:
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
        return value[1:-1]
    return value


def _unwrap_shell_wrapper(tokens: list[str]) -> Optional[list[str]]:
    """Unwrap harmless single-command shell launcher prefixes (powershell/cmd/bash).

    Returns:
    - `None` if a shell wrapper was detected but failed strict safety checks.
    - Unwrapped token list if a safe shell wrapper was unwrapped.
    - Original `tokens` if no shell wrapper prefix is present.
    """
    if len(tokens) < 3:
        return tokens
    exe = os.path.basename(_strip_one_quote_pair(tokens[0])).lower()
    if exe in ("cmd", "cmd.exe"):
        flag = tokens[1].lower()
        if flag not in ("/c", "/k"):
            return None
        inner = _strip_one_quote_pair(" ".join(tokens[2:]).strip())
        if not inner or _SHELL_METACHAR_RE.search(inner) or _ENV_VAR_EXPANSION_RE.search(inner):
            return None
        try:
            return shlex.split(inner, posix=(os.name != "nt"))
        except ValueError:
            return None
    if exe in _POWERSHELL_EXES:
        idx = 1
        while idx < len(tokens) and tokens[idx].lower() in _POWERSHELL_SAFE_FLAGS:
            idx += 1
        if idx + 1 >= len(tokens) or tokens[idx].lower() not in ("-c", "-command"):
            return None
        # Must have exactly ONE payload argument after -Command/-c (no trailing tokens)
        if idx + 2 != len(tokens):
            return None
        inner = _strip_one_quote_pair(tokens[idx + 1].strip()).strip()
        inner = _LEADING_PS_CALL_RE.sub("", inner, count=1).strip()
        if not inner or _SHELL_METACHAR_RE.search(inner) or _ENV_VAR_EXPANSION_RE.search(inner):
            return None
        try:
            return shlex.split(inner, posix=(os.name != "nt"))
        except ValueError:
            return None
    if exe in ("bash", "sh", "zsh"):
        if tokens[1].lower() != "-c" or len(tokens) != 3:
            return None
        inner = _strip_one_quote_pair(tokens[2].strip())
        if not inner or _SHELL_METACHAR_RE.search(inner) or _ENV_VAR_EXPANSION_RE.search(inner):
            return None
        try:
            return shlex.split(inner, posix=True)
        except ValueError:
            return None
    return tokens


def is_safe_collab_cli_command(
    command: str,
    *,
    allowed_ctx_path: Optional[str],
) -> bool:
    """Strictly verify whether `command` is a single safe invocation of `backend.collab_runtime.cli`.

    Defense-in-depth rules:
    - Rejects any shell chaining, pipes, redirections, subshells, newlines, or `%VAR%` expansion.
    - Allows a single harmless leading PowerShell call operator `& ` (never `&&` or inline `&`).
    - Must invoke Python with `-m backend.collab_runtime.cli`.
    - Must specify `--ctx <path>` once, resolving identically to `allowed_ctx_path`.
    - Positional subcommand must be one of `status` / `send` / `board`.
    """
    if not command or not allowed_ctx_path:
        return False
    raw = str(command).strip()
    if not raw or "\r" in raw or "\n" in raw or _ENV_VAR_EXPANSION_RE.search(raw):
        return False

    # Allow a single leading PowerShell call operator `& ` before checking metacharacters
    raw_no_leading_call = _LEADING_PS_CALL_RE.sub("", raw, count=1).strip()

    try:
        tokens = shlex.split(raw_no_leading_call, posix=(os.name != "nt"))
    except ValueError:
        return False
    if not tokens:
        return False

    exe0 = os.path.basename(_strip_one_quote_pair(tokens[0])).lower()
    is_wrapper = exe0 in _POWERSHELL_EXES or exe0 in ("cmd", "cmd.exe", "bash", "sh", "zsh")
    if is_wrapper:
        unwrapped = _unwrap_shell_wrapper(tokens)
        if not unwrapped:
            return False
        tokens = unwrapped
    else:
        if _SHELL_METACHAR_RE.search(raw_no_leading_call):
            return False

    if len(tokens) < 4:
        return False

    # Strip at most one matching outer quote pair left by Windows shlex(posix=False)
    cleaned = [_strip_one_quote_pair(t) for t in tokens]
    if len(cleaned) < 4:
        return False

    exe_name = os.path.basename(cleaned[0]).lower()
    if not (
        exe_name.startswith("python")
        or exe_name in ("py", "py.exe")
    ):
        return False

    # Accept EITHER:
    #   1) python -m backend.collab_runtime.cli --ctx <path> <subcmd> ...
    #   2) python <abs_path_to_backend/collab_runtime/cli.py> --ctx <path> <subcmd> ...
    if len(cleaned) >= 5 and cleaned[1] == "-m" and cleaned[2] == "backend.collab_runtime.cli":
        rest = cleaned[3:]
    else:
        try:
            script_given = os.path.normcase(str(Path(cleaned[1]).resolve()))
            script_expected = os.path.normcase(str(COLLAB_CLI_SCRIPT_PATH))
        except OSError:
            return False
        if script_given != script_expected:
            return False
        rest = cleaned[2:]

    # Locate --ctx <path> and subcommand among remaining args
    ctx_val: Optional[str] = None
    subcommand: Optional[str] = None
    idx = 0
    while idx < len(rest):
        tok = rest[idx]
        if tok == "--ctx":
            if ctx_val is not None or idx + 1 >= len(rest):
                return False
            ctx_val = rest[idx + 1]
            idx += 2
            continue
        if tok.startswith("--ctx="):
            if ctx_val is not None:
                return False
            ctx_val = _strip_one_quote_pair(tok.split("=", 1)[1])
            idx += 1
            continue
        if not tok.startswith("-") and subcommand is None:
            subcommand = tok
            break
        idx += 1

    if not ctx_val or subcommand not in _ALLOWED_CLI_SUBCOMMANDS:
        return False

    try:
        norm_given = os.path.normcase(str(Path(ctx_val).resolve()))
        norm_allowed = os.path.normcase(str(Path(allowed_ctx_path).resolve()))
    except OSError:
        return False
    return norm_given == norm_allowed
