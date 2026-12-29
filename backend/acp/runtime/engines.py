"""ACP 声明式引擎注册表（Antumi Dialect 范式）。

设计原则：
1. 纯数据驱动：新增/修改/删除一个 ACP 引擎，只需编辑这里的 `BUILTIN_ENGINES` 或
   `data/acp_custom_engines.json`，核心 pool / runner / routes 零特判分支。
2. 100% 合规边界：
   - 只启动官方未修改 CLI，绝不注入 `--agent` 关闭内置工具、绝不伪造 `clientInfo`、
     绝不抽取/缓存 OAuth 凭据。
   - 默认不自动覆盖 API Key 环境变量（以免把用户官方订阅号切换为 API 计费）。
3. Windows 友好：
   - 自动解包 npm `.cmd` 垫片为 `[node.exe, script.js]`，避免 `cmd.exe` 套壳与进程树孤儿。
   - 子进程统一使用无窗口标志（`CREATE_NO_WINDOW`），登录终端则显式弹出真实控制台窗口。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Dict, List, Optional, Sequence, Tuple
from urllib.parse import urlparse

from .accounts import (
    DEFAULT_ACCOUNT_ID,
    build_account_launch_overrides,
    build_account_usage_env,
    get_account_profile,
    get_antigravity_log_dir,
    normalize_account_id,
)
from .translator import AcpConfigCatalog, extract_config_catalog

logger = logging.getLogger(__name__)

_NPM_CMD_NODE_RE = re.compile(r'"%_prog%"\s+"%dp0%\\([^"]+)"')
_NPM_CMD_EXE_RE = re.compile(r'"%dp0%\\([^"]+\.exe)"', re.IGNORECASE)
_VERSION_RE = re.compile(r"\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b")


def _windows_creation_flags() -> int:
    if os.name == "nt":
        return getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return 0


def unwrap_windows_cmd_shim(cmd_path: str) -> List[str]:
    """Windows 下将 npm `.cmd` 垫片解包为 `[node.exe, script.js]` 或直接 `.exe`。

    好处：
    - 避免经由 `cmd.exe` 启动导致 `proc.terminate()` 杀不掉子进程 node.exe
    - 避免 stdio 管道残留句柄和启动额外开销
    """
    p = Path(cmd_path)
    if os.name != "nt" or p.suffix.lower() != ".cmd" or not p.exists():
        return [cmd_path]
    try:
        text = p.read_text(encoding="utf-8", errors="ignore")
    except Exception:
        return [cmd_path]

    m = _NPM_CMD_NODE_RE.search(text)
    if m:
        script = (p.parent / m.group(1)).resolve()
        node_exe = p.parent / "node.exe"
        if not node_exe.exists():
            which_node = shutil.which("node")
            if which_node:
                node_exe = Path(which_node)
        if script.exists() and node_exe.exists():
            return [str(node_exe), str(script)]

    m2 = _NPM_CMD_EXE_RE.search(text)
    if m2:
        exe = (p.parent / m2.group(1)).resolve()
        if exe.exists():
            return [str(exe)]

    return [cmd_path]


@dataclass(frozen=True)
class AcpEngineSpec:
    """单个 ACP 引擎的声明式规格。"""

    id: str
    name: str
    vendor: str
    tagline: str
    description: str
    default_avatar: str
    accent_color: str
    # 按优先级尝试的启动命令候选列表，每项为 (command, args)
    # 优先用全局已安装命令（快），缺失再回落 npx 等
    launch_candidates: Tuple[Tuple[str, Tuple[str, ...]], ...]
    # 检测版本的命令 (command, args)
    version_command: Tuple[str, Tuple[str, ...]]
    # 官方交互式登录命令（在新终端窗口里直接跑，柳如烟不碰任何凭据）
    login_command: Tuple[str, Tuple[str, ...]]
    login_hint: str
    install_hint: str
    docs_url: str
    # 恢复策略："resume_then_load"（agy/claude/codex）或 "fresh_handoff"（gemini，规避 #29707 重放缺陷）
    resume_strategy: str = "resume_then_load"
    # 是否支持 --include-default-customizations=false（agy 原生支持）
    supports_include_customizations_flag: bool = False
    # 是否支持 --sandbox（agy 原生支持）
    supports_sandbox_flag: bool = False
    # 是否支持官方目录隔离多账号（agy 原生支持 --gemini-dir）
    supports_multi_account: bool = False
    # 柳如烟权限档位（readonly / confirm / auto）→ 按优先级匹配的引擎原生 mode ID 列表
    mode_map: Dict[str, Tuple[str, ...]] = field(default_factory=dict)
    # 高级选项：可选 API Key 环境变量名（仅用户显式启用时参考，默认不注入）
    optional_api_key_env: Optional[str] = None
    # 是否内置
    builtin: bool = True
    # 探测握手超时（秒）
    probe_timeout_sec: float = 25.0

    def to_public_dict(self) -> Dict[str, Any]:
        primary_cmd, primary_args = self.launch_candidates[0]
        return {
            "id": self.id,
            "name": self.name,
            "vendor": self.vendor,
            "tagline": self.tagline,
            "description": self.description,
            "default_avatar": self.default_avatar,
            "accent_color": self.accent_color,
            "primary_command": " ".join([primary_cmd, *primary_args]).strip(),
            "login_command_display": " ".join([self.login_command[0], *self.login_command[1]]).strip(),
            "login_hint": self.login_hint,
            "install_hint": self.install_hint,
            "docs_url": self.docs_url,
            "resume_strategy": self.resume_strategy,
            "supports_include_customizations_flag": self.supports_include_customizations_flag,
            "supports_sandbox_flag": self.supports_sandbox_flag,
            "supports_multi_account": self.supports_multi_account,
            "builtin": self.builtin,
        }


BUILTIN_ENGINES: Tuple[AcpEngineSpec, ...] = (
    AcpEngineSpec(
        id="antigravity",
        name="Antigravity",
        vendor="Google",
        tagline="Google 官方编码智能体（Gemini / Claude）",
        description="通过官方 agy acp 协议原生运行，复用本机 Google 登录与完整工具链，支持会话无缝续接与思考强度调节。",
        default_avatar="acp:antigravity",
        accent_color="#4285F4",
        launch_candidates=(
            ("agy", ("acp", "--process-per-session")),
        ),
        version_command=("agy", ("--version",)),
        login_command=("agy", ("acp", "--login")),
        login_hint="在终端运行 `agy acp --login` 或交互式 `agy` 完成 Google 官方登录",
        install_hint="安装 Google Antigravity CLI 并确保 `agy` 在 PATH 中",
        docs_url="https://antigravity.google/docs/cli/acp/",
        resume_strategy="resume_then_load",
        supports_include_customizations_flag=True,
        supports_sandbox_flag=True,
        supports_multi_account=True,
        mode_map={
            "readonly": ("default", "plan"),
            "confirm": ("default",),
            "auto": ("auto", "accept-edits", "auto_edit"),
        },
        optional_api_key_env="GEMINI_API_KEY",
        probe_timeout_sec=20.0,
    ),
    AcpEngineSpec(
        id="claude",
        name="Claude Code",
        vendor="Anthropic",
        tagline="Anthropic 官方编码智能体（ACP 适配器）",
        description="通过 @agentclientprotocol/claude-agent-acp 原生运行，复用本机 Claude Code 登录态与工程工具链。",
        default_avatar="acp:claude",
        accent_color="#D97757",
        launch_candidates=(
            ("claude-agent-acp", ()),
            ("npx", ("-y", "@agentclientprotocol/claude-agent-acp")),
        ),
        version_command=("claude", ("--version",)),
        login_command=("claude", ()),
        login_hint="在终端运行 `claude` 完成官方账号登录",
        install_hint="npm i -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp",
        docs_url="https://agentclientprotocol.com/get-started/introduction",
        resume_strategy="resume_then_load",
        mode_map={
            "readonly": ("default", "plan"),
            "confirm": ("default",),
            "auto": ("auto", "acceptEdits"),
        },
        optional_api_key_env="ANTHROPIC_API_KEY",
        probe_timeout_sec=25.0,
    ),
    AcpEngineSpec(
        id="codex",
        name="Codex",
        vendor="OpenAI",
        tagline="OpenAI 官方编码智能体（原生 App Server 直连）",
        description="优先通过官方 `codex app-server` 原生 JSON-RPC 直连运行，脱离 ACP 中间适配层，复用本机 Codex / ChatGPT 登录态与原生只读/工作区沙箱（自动兼容 codex-acp 回退）。",
        default_avatar="acp:codex",
        accent_color="#10A37F",
        launch_candidates=(
            ("codex-acp", ()),
            ("npx", ("-y", "@zed-industries/codex-acp")),
        ),
        version_command=("codex", ("--version",)),
        login_command=("codex", ("login",)),
        login_hint="在终端运行 `codex login` 完成 ChatGPT / OpenAI 登录",
        install_hint="npm i -g @openai/codex",
        docs_url="https://developers.openai.com/codex/cli/",
        resume_strategy="resume_then_load",
        supports_multi_account=True,
        mode_map={
            "readonly": ("read-only",),
            "confirm": ("workspace-write", "read-only"),
            "auto": ("agent", "workspace-write"),
        },
        optional_api_key_env="OPENAI_API_KEY",
        probe_timeout_sec=25.0,
    ),
    AcpEngineSpec(
        id="gemini",
        name="Gemini CLI",
        vendor="Google",
        tagline="Google Gemini 开源终端智能体",
        description="通过官方 `gemini --acp` 原生运行。适合 Google Cloud / Enterprise 账号或 Gemini API Key（个人账号建议使用 Antigravity）。",
        default_avatar="acp:gemini",
        accent_color="#7C3AED",
        launch_candidates=(
            ("gemini", ("--acp", "--skip-trust")),
        ),
        version_command=("gemini", ("--version",)),
        login_command=("gemini", ()),
        login_hint="在终端运行 `gemini` 完成登录，或配置 Google Cloud 项目 / GEMINI_API_KEY",
        install_hint="npm i -g @google/gemini-cli",
        docs_url="https://geminicli.com/docs/ide-integration/",
        # 规避 gemini-cli#29707（session/load 在响应后继续重放历史）
        resume_strategy="fresh_handoff",
        mode_map={
            "readonly": ("default", "plan"),
            "confirm": ("default",),
            "auto": ("autoEdit", "auto_edit", "yolo"),
        },
        optional_api_key_env="GEMINI_API_KEY",
        probe_timeout_sec=35.0,
    ),
)

_BUILTIN_MAP: Dict[str, AcpEngineSpec] = {e.id: e for e in BUILTIN_ENGINES}


# ────────────────────────────────────────────────────────────────────
# 自定义引擎配置持久化（data/acp_custom_engines.json）
# ────────────────────────────────────────────────────────────────────

def _load_custom_engine_specs() -> List[AcpEngineSpec]:
    try:
        from backend.paths import acp_custom_engines_config_path
        path = acp_custom_engines_config_path()
        if not path.exists():
            return []
        raw = json.loads(path.read_text(encoding="utf-8"))
        rows = raw.get("engines") if isinstance(raw, dict) else []
        specs: List[AcpEngineSpec] = []
        for item in rows or []:
            if not isinstance(item, dict):
                continue
            eid = str(item.get("id") or "").strip()
            cmd = str(item.get("command") or "").strip()
            if not eid or not cmd or eid in _BUILTIN_MAP:
                continue
            args_raw = item.get("args") or []
            args = tuple(str(a) for a in args_raw if str(a).strip())
            login_cmd = str(item.get("login_command") or cmd).strip()
            login_args = tuple(str(a) for a in (item.get("login_args") or []) if str(a).strip())
            specs.append(
                AcpEngineSpec(
                    id=eid,
                    name=str(item.get("name") or eid),
                    vendor=str(item.get("vendor") or "Custom"),
                    tagline=str(item.get("tagline") or "自定义 ACP 引擎"),
                    description=str(item.get("description") or f"自定义本地 ACP 命令：{cmd}"),
                    default_avatar=str(item.get("default_avatar") or f"acp:{eid}"),
                    accent_color=str(item.get("accent_color") or "#6366F1"),
                    launch_candidates=((cmd, args),),
                    version_command=(cmd, ("--version",)),
                    login_command=(login_cmd, login_args),
                    login_hint=str(item.get("login_hint") or f"在终端中运行 `{login_cmd}` 完成登录"),
                    install_hint=str(item.get("install_hint") or f"请确保 `{cmd}` 已安装并在 PATH 中"),
                    docs_url=str(item.get("docs_url") or "https://agentclientprotocol.com/"),
                    resume_strategy=str(item.get("resume_strategy") or "resume_then_load"),
                    mode_map={
                        "readonly": ("read-only", "default", "plan"),
                        "confirm": ("default",),
                        "auto": ("auto", "acceptEdits", "accept-edits"),
                    },
                    builtin=False,
                )
            )
        return specs
    except Exception as exc:  # noqa: BLE001
        logger.warning("[ACP] load custom engines failed: %s", exc)
        return []


def save_custom_engine(engine_data: Dict[str, Any]) -> AcpEngineSpec:
    from backend.paths import acp_custom_engines_config_path

    raw_id = str(engine_data.get("id") or "").strip().lower()
    raw_id = re.sub(r"[^a-z0-9_-]+", "-", raw_id).strip("-")
    if not raw_id:
        raise ValueError("引擎 ID 不能为空（仅支持小写字母、数字、连字符和下划线）")
    if raw_id in _BUILTIN_MAP:
        raise ValueError(f"引擎 ID '{raw_id}' 与内置引擎冲突")
    command = str(engine_data.get("command") or "").strip()
    if not command:
        raise ValueError("启动命令不能为空")

    args_in = engine_data.get("args") or []
    if isinstance(args_in, str):
        args_list = [p for p in args_in.split() if p]
    else:
        args_list = [str(p).strip() for p in args_in if str(p).strip()]

    entry = {
        "id": raw_id,
        "name": str(engine_data.get("name") or raw_id).strip(),
        "vendor": str(engine_data.get("vendor") or "Custom").strip(),
        "tagline": str(engine_data.get("tagline") or "自定义 ACP 引擎").strip(),
        "description": str(engine_data.get("description") or "").strip(),
        "default_avatar": str(engine_data.get("default_avatar") or f"acp:{raw_id}").strip(),
        "accent_color": str(engine_data.get("accent_color") or "#6366F1").strip(),
        "command": command,
        "args": args_list,
        "login_command": str(engine_data.get("login_command") or command).strip(),
        "login_args": list(engine_data.get("login_args") or []),
        "docs_url": str(engine_data.get("docs_url") or "https://agentclientprotocol.com/").strip(),
    }

    path = acp_custom_engines_config_path()
    data: Dict[str, Any] = {"engines": []}
    if path.exists():
        try:
            loaded = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("engines"), list):
                data = loaded
        except Exception:
            pass

    engines_list = [e for e in data["engines"] if isinstance(e, dict) and e.get("id") != raw_id]
    engines_list.append(entry)
    data["engines"] = engines_list
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")

    _clear_engine_probe_caches(raw_id)
    spec = get_engine_spec(raw_id)
    assert spec is not None
    return spec


def delete_custom_engine(engine_id: str) -> bool:
    if engine_id in _BUILTIN_MAP:
        raise ValueError("内置引擎不可删除")
    from backend.paths import acp_custom_engines_config_path

    path = acp_custom_engines_config_path()
    if not path.exists():
        return False
    data = json.loads(path.read_text(encoding="utf-8"))
    before = data.get("engines") or []
    after = [e for e in before if isinstance(e, dict) and e.get("id") != engine_id]
    if len(after) == len(before):
        return False
    data["engines"] = after
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    _clear_engine_probe_caches(engine_id)
    return True


def list_engine_specs() -> List[AcpEngineSpec]:
    return [*BUILTIN_ENGINES, *_load_custom_engine_specs()]


def get_engine_spec(engine_id: str) -> Optional[AcpEngineSpec]:
    if engine_id in _BUILTIN_MAP:
        return _BUILTIN_MAP[engine_id]
    for spec in _load_custom_engine_specs():
        if spec.id == engine_id:
            return spec
    return None


# ────────────────────────────────────────────────────────────────────
# 命令解析、环境构造与进程树清理
# ────────────────────────────────────────────────────────────────────

def _managed_agy_binary_path() -> Optional[Path]:
    """返回 Antigravity 官方自更新/统一安装目录中的 CLI 路径（~/.gemini/bin/agy[.exe]）。"""
    name = "agy.exe" if os.name == "nt" else "agy"
    cand = Path.home() / ".gemini" / "bin" / name
    return cand if cand.is_file() else None


def _binary_freshness_score(bin_path: Path) -> float:
    """无子进程估算同一 CLI 多个副本的新旧时间（秒），供同步快检安全比较。"""
    best = 0.0
    try:
        best = max(best, bin_path.stat().st_mtime)
    except OSError:
        pass
    ver_meta = bin_path.parent / "agy.version.json"
    if ver_meta.is_file():
        try:
            data = json.loads(ver_meta.read_text(encoding="utf-8"))
            for key in ("installedAt", "mtimeMs"):
                val = data.get(key)
                if isinstance(val, (int, float)) and val > 0:
                    best = max(best, float(val) / 1000.0)
            best = max(best, ver_meta.stat().st_mtime)
        except Exception:
            pass
    return best


def resolve_cli_executable(cmd: str) -> Optional[str]:
    """解析 ACP CLI 可执行路径。

    对 `agy` 额外检查官方统一安装目录 `~/.gemini/bin/agy[.exe]`：
    - 若 `PATH` 缺失（或旧进程尚未继承最新 `PATH`），自动回落到 `~/.gemini/bin/agy[.exe]`；
    - 若本机同时存在旧版（如 `%LOCALAPPDATA%\\agy\\bin\\agy.exe`）与新版 `~/.gemini/bin/agy.exe`，
      优先选用更新的官方二进制，避免旧版读不到新版统一凭据导致反复要求重新登录。
    """
    path_resolved = shutil.which(cmd)
    if str(cmd or "").strip().lower() not in ("agy", "agy.exe"):
        return path_resolved

    managed = _managed_agy_binary_path()
    if managed is None:
        return path_resolved
    if not path_resolved:
        return str(managed)

    try:
        if os.path.normcase(os.path.realpath(path_resolved)) == os.path.normcase(os.path.realpath(managed)):
            return path_resolved
    except OSError:
        pass

    if _binary_freshness_score(managed) >= _binary_freshness_score(Path(path_resolved)):
        return str(managed)
    return path_resolved


def resolve_engine_argv(
    spec: AcpEngineSpec,
    *,
    include_default_customizations: bool = False,
    use_sandbox: bool = False,
    account_id: Optional[str] = None,
) -> Tuple[Optional[List[str]], Optional[str], bool]:
    """解析引擎可执行命令。

    Returns:
        (argv, resolved_command_display, using_fallback_npx)
    """
    extra_args, _ = build_account_launch_overrides(spec.id, account_id)

    # Codex 优先使用官方原生 `codex app-server --stdio`（脱离 Node.js codex-acp 适配层，零额外依赖）
    if spec.id == "codex":
        from .codex_app_server import resolve_codex_app_server_argv

        native_argv, native_resolved = resolve_codex_app_server_argv(
            resolve_cli_executable,
            lambda path, args: unwrap_windows_cmd_shim(path) + list(args),
        )
        if native_argv:
            return native_argv + list(extra_args), native_resolved, False

    for idx, (cmd, base_args) in enumerate(spec.launch_candidates):
        resolved = resolve_cli_executable(cmd)
        if not resolved:
            continue
        argv = unwrap_windows_cmd_shim(resolved) + list(base_args) + list(extra_args)
        if spec.supports_include_customizations_flag and not include_default_customizations:
            argv.append("--include-default-customizations=false")
        if spec.supports_sandbox_flag and use_sandbox:
            argv.append("--sandbox")
        return argv, resolved, idx > 0
    return None, None, False


_HOST_PRIVATE_ENV_EXACT = frozenset(
    {
        "LIURUYAN_API_TOKEN",
        "VITE_API_TOKEN",
        "LIURUYAN_REMOTE_AUTH_TOKEN",
        "LIURUYAN_GATEWAY_TOKEN",
        "GOOGLE_ANTIGRAVITY_CLIENT_SECRET",
        "GOOGLE_ANTIGRAVITY_CLIENT_ID",
    }
)
_HOST_PRIVATE_SECRET_MARKERS = ("TOKEN", "SECRET", "PASSWORD", "PASSWD", "PRIVATE_KEY", "COOKIE")


def _is_host_private_secret_env(key: str) -> bool:
    up = str(key or "").strip().upper()
    if not up:
        return False
    if up in _HOST_PRIVATE_ENV_EXACT:
        return True
    if up.startswith("LIURUYAN_") and any(marker in up for marker in _HOST_PRIVATE_SECRET_MARKERS):
        return True
    return False


def build_clean_spawn_env(extra_env: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """构造干净的原生子进程环境变量。

    原则：
    - 继承系统环境（保留 Windows USERPROFILE / APPDATA / LOCALAPPDATA / SystemRoot / PATH 及用户自有官方 CLI Key）
    - 强制剔除柳如烟宿主私有管理凭据（如 LIURUYAN_API_TOKEN / VITE_API_TOKEN 等），防止外部子进程继承后台管理权限
    - 绝不擅自把柳如烟「模型服务」里的 API Key 塞进官方 CLI（保护 OAuth 订阅模式与合规边界）
    """
    env = {
        k: v
        for k, v in os.environ.items()
        if not _is_host_private_secret_env(k)
    }
    if extra_env:
        for k, v in extra_env.items():
            if v is not None:
                env[str(k)] = str(v)
    return env


async def terminate_process_tree(proc: asyncio.subprocess.Process, grace_sec: float = 2.0) -> None:
    """优雅终止并回收子进程树，杜绝 Windows / POSIX 僵尸进程与未关闭 pipe 警告。"""
    if proc is None:
        return
    try:
        if proc.stdin is not None and not proc.stdin.is_closing():
            proc.stdin.close()
    except Exception:
        pass

    if proc.returncode is None:
        try:
            proc.terminate()
        except ProcessLookupError:
            pass
        except Exception:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=grace_sec)
        except asyncio.TimeoutError:
            if os.name == "nt" and proc.pid:
                try:
                    killer = await asyncio.create_subprocess_exec(
                        "taskkill",
                        "/F",
                        "/T",
                        "/PID",
                        str(proc.pid),
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                        creationflags=_windows_creation_flags(),
                    )
                    await asyncio.wait_for(killer.wait(), timeout=3.0)
                except Exception:
                    pass
            if proc.returncode is None:
                try:
                    proc.kill()
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except Exception:
                    pass

    # 显式关闭底层 asyncio subprocess / pipe transport，避免 Python 3.11 Windows ProactorEventLoop
    # 在垃圾回收时抛出 `ValueError: I/O operation on closed pipe`
    transport = getattr(proc, "_transport", None)
    if transport is not None:
        for pipe_idx in (0, 1, 2):
            with contextlib.suppress(Exception):
                pt = transport.get_pipe_transport(pipe_idx)
                if pt is not None:
                    pt.close()
        with contextlib.suppress(Exception):
            transport.close()
        with contextlib.suppress(Exception):
            await asyncio.sleep(0)


@contextlib.asynccontextmanager
async def spawn_quiet_acp_process(
    client: Any,
    argv: Sequence[str],
    *,
    env: Optional[Dict[str, str]] = None,
    cwd: Optional[str] = None,
    stream_limit: int = 16 * 1024 * 1024,
) -> AsyncIterator[Tuple[Any, asyncio.subprocess.Process]]:
    """启动无控制台黑窗的 ACP 子进程并建立 `acp.ClientSideConnection`。

    相比 SDK 自带 `spawn_agent_process` 的优势：
    - Windows 下注入 `CREATE_NO_WINDOW`，桌面端后台拉起 CLI 不闪黑框
    - 16 MiB StreamReader 缓冲，防止大文件/大 Diff 帧触发 LimitOverrunError
    - 退出时调用 `terminate_process_tree` 彻底回收进程树
    """
    if not argv:
        raise ValueError("Empty ACP argv")

    kwargs: Dict[str, Any] = {
        "stdin": asyncio.subprocess.PIPE,
        "stdout": asyncio.subprocess.PIPE,
        "stderr": asyncio.subprocess.PIPE,
        "env": env if env is not None else build_clean_spawn_env(),
        "cwd": str(cwd) if cwd else None,
        "limit": stream_limit,
    }
    if os.name == "nt":
        kwargs["creationflags"] = _windows_creation_flags()

    proc = await asyncio.create_subprocess_exec(*argv, **kwargs)
    if proc.stdout is None or proc.stdin is None:
        await terminate_process_tree(proc, grace_sec=0.5)
        raise RuntimeError("ACP subprocess failed to attach stdio pipes")

    from .codex_app_server import CodexAppServerConnection, is_codex_app_server_argv

    if is_codex_app_server_argv(argv):
        conn: Any = CodexAppServerConnection(client, proc.stdin, proc.stdout)
    else:
        from acp import ClientSideConnection

        conn = ClientSideConnection(client, proc.stdin, proc.stdout)
    try:
        yield conn, proc
    finally:
        with contextlib.suppress(Exception):
            await conn.close()
        await terminate_process_tree(proc, grace_sec=2.0)


def pick_engine_mode(
    spec: AcpEngineSpec,
    lry_permission_mode: str,
    available_mode_ids: Sequence[str],
) -> Optional[str]:
    """把柳如烟权限档位（readonly/confirm/auto）映射到引擎当前支持的原生 mode ID。"""
    avail_set = {m for m in available_mode_ids if m}
    if not avail_set:
        return None
    candidates = spec.mode_map.get(lry_permission_mode) or ()
    for cand in candidates:
        if cand in avail_set:
            return cand
    return None


# ────────────────────────────────────────────────────────────────────
# 快速检测与实时 ACP 握手探测（零 LLM 消耗）
# ────────────────────────────────────────────────────────────────────

@dataclass
class EngineProbeSnapshot:
    engine_id: str
    account_id: str = DEFAULT_ACCOUNT_ID
    installed: bool = False
    using_fallback_npx: bool = False
    resolved_command: Optional[str] = None
    cli_version: Optional[str] = None
    probed: bool = False
    probed_at: float = 0.0
    connected: bool = False
    auth_required: bool = False
    auth_message: Optional[str] = None
    auth_methods: List[Dict[str, str]] = field(default_factory=list)
    agent_name: Optional[str] = None
    agent_version: Optional[str] = None
    account_label: Optional[str] = None
    account_tier: Optional[str] = None
    quota_buckets: List[Dict[str, Any]] = field(default_factory=list)
    quota_updated_at: float = 0.0
    verification_required: bool = False
    verification_message: Optional[str] = None
    verification_url: Optional[str] = None
    capabilities: Dict[str, Any] = field(default_factory=dict)
    catalog: AcpConfigCatalog = field(default_factory=AcpConfigCatalog)
    error: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "engine_id": self.engine_id,
            "account_id": self.account_id,
            "installed": self.installed,
            "using_fallback_npx": self.using_fallback_npx,
            "resolved_command": self.resolved_command,
            "cli_version": self.cli_version,
            "probed": self.probed,
            "probed_at": self.probed_at,
            "connected": self.connected,
            "auth_required": self.auth_required,
            "auth_message": self.auth_message,
            "auth_methods": self.auth_methods,
            "agent_name": self.agent_name,
            "agent_version": self.agent_version,
            "account_label": self.account_label,
            "account_tier": self.account_tier,
            "quota_buckets": self.quota_buckets,
            "quota_updated_at": self.quota_updated_at,
            "quota_refreshing": is_quota_refreshing(self.engine_id, self.account_id),
            "verification_required": self.verification_required,
            "verification_message": self.verification_message,
            "verification_url": self.verification_url,
            "capabilities": self.capabilities,
            "catalog": self.catalog.to_dict(),
            "error": self.error,
        }

    @classmethod
    def from_dict(cls, raw: Any) -> Optional["EngineProbeSnapshot"]:
        if not isinstance(raw, dict):
            return None
        engine_id = str(raw.get("engine_id") or "").strip()
        if not engine_id:
            return None
        account_id = normalize_account_id(raw.get("account_id"))
        raw_auth = raw.get("auth_methods")
        auth_methods = [
            {
                "id": str(m.get("id") or ""),
                "name": str(m.get("name") or ""),
                "description": str(m.get("description") or ""),
            }
            for m in (raw_auth if isinstance(raw_auth, list) else [])
            if isinstance(m, dict)
        ]
        raw_buckets = raw.get("quota_buckets")
        quota_buckets = [b for b in (raw_buckets if isinstance(raw_buckets, list) else []) if isinstance(b, dict)]
        raw_caps = raw.get("capabilities")
        capabilities = dict(raw_caps) if isinstance(raw_caps, dict) else {}
        return cls(
            engine_id=engine_id,
            account_id=account_id,
            installed=bool(raw.get("installed", False)),
            using_fallback_npx=bool(raw.get("using_fallback_npx", False)),
            resolved_command=raw.get("resolved_command") or None,
            cli_version=raw.get("cli_version") or None,
            probed=bool(raw.get("probed", False)),
            probed_at=float(raw.get("probed_at") or 0.0),
            connected=bool(raw.get("connected", False)),
            auth_required=bool(raw.get("auth_required", False)),
            auth_message=raw.get("auth_message") or None,
            auth_methods=auth_methods,
            agent_name=raw.get("agent_name") or None,
            agent_version=raw.get("agent_version") or None,
            account_label=raw.get("account_label") or None,
            account_tier=raw.get("account_tier") or None,
            quota_buckets=quota_buckets,
            quota_updated_at=float(raw.get("quota_updated_at") or 0.0),
            verification_required=bool(raw.get("verification_required", False)),
            verification_message=raw.get("verification_message") or None,
            verification_url=_sanitize_google_verification_url(raw.get("verification_url")),
            capabilities=capabilities,
            catalog=AcpConfigCatalog.from_dict(raw.get("catalog")),
            error=raw.get("error") or None,
        )


# 按 (engine_id, account_id) 缓存各引擎与隔离账号的探测结果（内存 + 非敏感磁盘快照）
_PROBE_CACHE: Dict[Tuple[str, str], EngineProbeSnapshot] = {}
_PROBE_CACHE_LOADED_PATH: Optional[str] = None
_QUOTA_BG_TASKS: Dict[Tuple[str, str], asyncio.Task] = {}
_QUOTA_LAST_FETCHED_AT: Dict[Tuple[str, str], float] = {}

# 快速安装态内存缓存，避免 `/acp/overview` 与 2.5s 额度轮询反复全量扫描几十项 Windows PATH
# key: (engine_id, launch_candidates, PATH_env) -> (monotonic_ts, installed, resolved_command, using_fallback_npx)
_QUICK_INSTALL_CACHE: Dict[
    Tuple[str, Tuple[Tuple[str, Tuple[str, ...]], ...], str],
    Tuple[float, bool, Optional[str], bool],
] = {}
QUICK_INSTALL_CACHE_TTL_SEC = 60.0

# `agy usage --json` 每次执行会解包运行环境并耗时 ~10-15s，默认 5 分钟节流避免高频触发
QUOTA_REFRESH_THROTTLE_SEC = 300.0


def _probe_key(engine_id: str, account_id: Optional[str] = None) -> Tuple[str, str]:
    return (engine_id, normalize_account_id(account_id))


def is_quota_refreshing(engine_id: str, account_id: Optional[str] = None) -> bool:
    task = _QUOTA_BG_TASKS.get(_probe_key(engine_id, account_id))
    return task is not None and not task.done()


def _ensure_probe_cache_loaded() -> None:
    """从磁盘惰性加载上次探测的非敏感状态快照，避免重启应用后所有引擎重新冷探测抖动。"""
    global _PROBE_CACHE_LOADED_PATH
    try:
        from backend.paths import acp_probe_cache_path

        path = acp_probe_cache_path()
        path_key = str(path)
        if _PROBE_CACHE_LOADED_PATH == path_key:
            return
        _PROBE_CACHE_LOADED_PATH = path_key
        if not path.exists():
            return
        raw = json.loads(path.read_text(encoding="utf-8"))
        entries = raw.get("snapshots") if isinstance(raw, dict) else None
        if not isinstance(entries, list):
            return
        for row in entries:
            snap = EngineProbeSnapshot.from_dict(row)
            if snap is None or not snap.probed:
                continue
            key = (snap.engine_id, snap.account_id)
            if key not in _PROBE_CACHE:
                _PROBE_CACHE[key] = snap
    except Exception as exc:  # noqa: BLE001
        logger.debug("[ACP-PROBE] load disk cache skipped: %s", exc)


def _persist_probe_cache() -> None:
    """原子落盘非敏感探测快照（仅保存版本/模型列表/套餐/额度展示，绝不存凭据）。"""
    try:
        from backend.paths import acp_probe_cache_path

        path = acp_probe_cache_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        rows = []
        for snap in _PROBE_CACHE.values():
            if not snap.probed:
                continue
            d = snap.to_dict()
            d.pop("quota_refreshing", None)
            rows.append(d)
        payload = json.dumps({"version": 1, "snapshots": rows}, ensure_ascii=False, indent=2)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(payload, encoding="utf-8")
        os.replace(tmp, path)
    except Exception as exc:  # noqa: BLE001
        logger.debug("[ACP-PROBE] persist disk cache skipped: %s", exc)


def _invalidate_quick_install_cache(engine_id: Optional[str] = None) -> None:
    if engine_id is None:
        _QUICK_INSTALL_CACHE.clear()
        return
    for key in [k for k in _QUICK_INSTALL_CACHE if k[0] == engine_id]:
        _QUICK_INSTALL_CACHE.pop(key, None)


def _quick_install_cache_key(spec: AcpEngineSpec) -> Tuple[Any, ...]:
    codex_driver = (
        (os.environ.get("LIURUYAN_CODEX_DRIVER") or "").strip().lower()
        if spec.id == "codex"
        else ""
    )
    return (spec.id, spec.launch_candidates, os.environ.get("PATH", ""), codex_driver)


def _store_quick_install_cache(
    spec: AcpEngineSpec,
    installed: bool,
    resolved: Optional[str],
    using_fallback: bool,
) -> None:
    cache_key = _quick_install_cache_key(spec)
    _QUICK_INSTALL_CACHE[cache_key] = (time.monotonic(), installed, resolved, using_fallback)


def _resolve_engine_install_quick(
    spec: AcpEngineSpec,
    *,
    cached: Optional[EngineProbeSnapshot] = None,
) -> Tuple[bool, Optional[str], bool]:
    """快速判断引擎 CLI 安装状态，尽量避免扫描完整 PATH 与 `.cmd` 垫片解包。

    优先级：
    1. 已有磁盘/内存探测快照且记录了非 npx 的 `resolved_command`：仅做单次 `is_file()` 快验（<0.1ms），
       对 Antigravity 额外比较 `~/.gemini/bin/agy[.exe]` 新旧，对 Codex 校验驱动模式一致性。
    2. 命中进程内 60s TTL 缓存（按 `PATH` 与驱动签名隔离）且目标文件仍在：直接返回。
    3. 冷未命中时与 `resolve_engine_argv` 共用同一套优先级（Codex 优先原生 `codex`，否则回退 `launch_candidates`）。
    """
    codex_force_acp = (
        spec.id == "codex"
        and (os.environ.get("LIURUYAN_CODEX_DRIVER") or "").strip().lower() == "acp"
    )

    # 1. 快照快路径（重启后直接命中 acp_probe_cache.json，无需扫 PATH）
    if cached is not None and cached.installed and cached.resolved_command and not cached.using_fallback_npx:
        cached_path = Path(cached.resolved_command)
        cached_exists = cached_path.is_file()
        cached_name_low = cached_path.name.lower()
        codex_driver_mismatch = (
            spec.id == "codex"
            and codex_force_acp
            and "codex-acp" not in cached_name_low
        )
        if spec.id == "antigravity":
            managed = _managed_agy_binary_path()
            if managed is not None:
                if not cached_exists or _binary_freshness_score(managed) >= _binary_freshness_score(cached_path):
                    resolved_str = str(managed)
                    _store_quick_install_cache(spec, True, resolved_str, False)
                    return True, resolved_str, False
        if cached_exists and not codex_driver_mismatch:
            _store_quick_install_cache(spec, True, cached.resolved_command, False)
            return True, cached.resolved_command, False

    # 2. 进程内 TTL 缓存
    now_mono = time.monotonic()
    cache_key = _quick_install_cache_key(spec)
    entry = _QUICK_INSTALL_CACHE.get(cache_key)
    if entry is not None:
        ts, inst, res_cmd, fb = entry
        if (now_mono - ts) < QUICK_INSTALL_CACHE_TTL_SEC:
            if not inst or (res_cmd and Path(res_cmd).is_file()):
                return inst, res_cmd, fb
            _QUICK_INSTALL_CACHE.pop(cache_key, None)

    # 3. 冷未命中：与 resolve_engine_argv 保持严格一致的候选优先级
    if spec.id == "codex" and not codex_force_acp:
        from .codex_app_server import resolve_codex_app_server_argv

        native_argv, native_resolved = resolve_codex_app_server_argv(
            resolve_cli_executable,
            lambda path, args: [path, *args],
        )
        if native_argv and native_resolved:
            _store_quick_install_cache(spec, True, native_resolved, False)
            return True, native_resolved, False

    for idx, (cmd, _base_args) in enumerate(spec.launch_candidates):
        resolved = resolve_cli_executable(cmd)
        if resolved:
            _store_quick_install_cache(spec, True, resolved, idx > 0)
            return True, resolved, idx > 0

    _store_quick_install_cache(spec, False, None, False)
    return False, None, False


def _clear_engine_probe_caches(engine_id: str) -> None:
    _ensure_probe_cache_loaded()
    for key in [k for k in _PROBE_CACHE if k[0] == engine_id]:
        _PROBE_CACHE.pop(key, None)
    for key in [k for k in _QUOTA_LAST_FETCHED_AT if k[0] == engine_id]:
        _QUOTA_LAST_FETCHED_AT.pop(key, None)
    _invalidate_quick_install_cache(engine_id)
    _persist_probe_cache()


def clear_account_probe_cache(engine_id: str, account_id: Optional[str] = None) -> None:
    _ensure_probe_cache_loaded()
    key = _probe_key(engine_id, account_id)
    _PROBE_CACHE.pop(key, None)
    _QUOTA_LAST_FETCHED_AT.pop(key, None)
    task = _QUOTA_BG_TASKS.pop(key, None)
    if task is not None and not task.done():
        task.cancel()
    _persist_probe_cache()


def get_cached_probe(
    engine_id: str,
    account_id: Optional[str] = None,
) -> Optional[EngineProbeSnapshot]:
    _ensure_probe_cache_loaded()
    return _PROBE_CACHE.get(_probe_key(engine_id, account_id))


def ensure_agy_quota_fresh(engine_id: str, account_id: Optional[str] = None) -> bool:
    """若 Antigravity 已登录账号缺少额度或距上次刷新超过 5 分钟，后台静默补拉额度（不触发重探）。"""
    if engine_id != "antigravity":
        return False
    return ensure_engine_quota_fresh(engine_id, account_id)


def ensure_engine_quota_fresh(
    engine_id: str,
    account_id: Optional[str] = None,
    *,
    force: bool = False,
) -> bool:
    """若支持官方配额接口的已登录引擎（Antigravity / Codex）缺少额度或超过 5 分钟，后台静默刷新。"""
    if engine_id not in ("antigravity", "codex"):
        return False
    _ensure_probe_cache_loaded()
    key = _probe_key(engine_id, account_id)
    snap = _PROBE_CACHE.get(key)
    if snap is None or not snap.connected:
        return False
    stale = not snap.quota_buckets or (time.time() - snap.quota_updated_at) >= QUOTA_REFRESH_THROTTLE_SEC
    if not force and not stale:
        return False
    if engine_id == "antigravity":
        return _schedule_agy_quota_refresh(engine_id, key[1], force=force)
    return _schedule_codex_quota_refresh(engine_id, key[1], force=force)


def update_probe_status_from_push(
    engine_id: str,
    *,
    account_id: Optional[str] = None,
    auth_payload: Any = None,
    quota_payload: Any = None,
) -> bool:
    """接收常驻 ACP 进程实时推送的 `auth/status_update` / `quota/status_update`，同步到探测缓存并落盘。"""
    _ensure_probe_cache_loaded()
    key = _probe_key(engine_id, account_id)
    snap = _PROBE_CACHE.get(key)
    if snap is None:
        return False

    changed = False
    if auth_payload is not None:
        label, tier = parse_acp_auth_status(auth_payload)
        if label and label != snap.account_label:
            snap.account_label = label
            changed = True
        if tier and tier != snap.account_tier:
            snap.account_tier = tier
            changed = True

    if quota_payload is not None:
        buckets = parse_acp_quota_status(quota_payload)
        if buckets:
            snap.quota_buckets = buckets
            snap.quota_updated_at = time.time()
            _QUOTA_LAST_FETCHED_AT[key] = time.monotonic()
            changed = True

    if changed:
        _persist_probe_cache()
    return changed


def update_probe_catalog_from_live_session(
    engine_id: str,
    *,
    account_id: Optional[str] = None,
    agent_name: Optional[str],
    agent_version: Optional[str],
    capabilities: Dict[str, Any],
    catalog: AcpConfigCatalog,
) -> None:
    """真实会话成功建连后顺带刷新探测缓存，减少冗余探针开销。"""
    _ensure_probe_cache_loaded()
    key = _probe_key(engine_id, account_id)
    spec = get_engine_spec(engine_id)
    prev = _PROBE_CACHE.get(key)
    installed, resolved, fallback = (
        _resolve_engine_install_quick(spec, cached=prev) if spec else (False, None, False)
    )
    _PROBE_CACHE[key] = EngineProbeSnapshot(
        engine_id=engine_id,
        account_id=key[1],
        installed=installed,
        using_fallback_npx=fallback,
        resolved_command=resolved or (prev.resolved_command if prev else None),
        cli_version=(prev.cli_version if prev else None) or agent_version,
        probed=True,
        probed_at=time.time(),
        connected=True,
        auth_required=False,
        auth_message=None,
        auth_methods=prev.auth_methods if prev else [],
        agent_name=agent_name,
        agent_version=agent_version,
        account_label=prev.account_label if prev else None,
        account_tier=prev.account_tier if prev else None,
        quota_buckets=prev.quota_buckets if prev else [],
        quota_updated_at=prev.quota_updated_at if prev else 0.0,
        verification_required=prev.verification_required if prev else False,
        verification_message=prev.verification_message if prev else None,
        verification_url=prev.verification_url if prev else None,
        capabilities=capabilities,
        catalog=catalog,
        error=None,
    )
    _persist_probe_cache()


async def _run_readonly_cli(
    cmd: str,
    args: Sequence[str],
    timeout_sec: float = 6.0,
    extra_env: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    """仅调用官方只读状态子命令（如 `agy usage --json` / `claude auth status` / `codex login status`）。
    绝不触碰任何 OAuth 凭据文件。
    """
    def _resolve_argv() -> Optional[List[str]]:
        resolved = resolve_cli_executable(cmd)
        if not resolved:
            return None
        return unwrap_windows_cmd_shim(resolved) + list(args)

    argv = await asyncio.to_thread(_resolve_argv)
    if not argv:
        return None
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=build_clean_spawn_env(extra_env),
            creationflags=_windows_creation_flags(),
        )
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        stdout_text = (out or b"").decode("utf-8", errors="ignore").strip()
        stderr_text = (err or b"").decode("utf-8", errors="ignore").strip()
        return stdout_text or stderr_text or None
    except Exception:
        if proc is not None:
            await terminate_process_tree(proc, grace_sec=0.5)
        return None


def _short_agy_group_label(group_name: str) -> str:
    """将 `agy usage --json` 分组名精简为前端胶囊可读短标（如 Gemini / Claude/GPT）。"""
    raw = str(group_name or "").strip()
    low = raw.lower()
    if "gemini" in low:
        return "Gemini"
    if "claude" in low and "gpt" in low:
        return "Claude/GPT"
    if "claude" in low:
        return "Claude"
    if "gpt" in low or "openai" in low:
        return "GPT"
    return raw[:14]


def _parse_agy_usage_buckets(raw_json: str) -> List[Dict[str, Any]]:
    """解析 `agy usage --json` 官方输出，提取 5 小时与每周剩余额度百分比。"""
    try:
        start = raw_json.find("{")
        if start < 0:
            return []
        data = json.loads(raw_json[start:])
        groups = ((data.get("command") or {}).get("data") or {}).get("groups") or []
        valid_groups = [g for g in groups if isinstance(g, dict) and (g.get("buckets") or [])]
        multi_group = len(valid_groups) > 1
        buckets_out: List[Dict[str, Any]] = []
        for grp in valid_groups:
            group_short = _short_agy_group_label(str(grp.get("name") or ""))
            raw_buckets = [b for b in (grp.get("buckets") or []) if isinstance(b, dict)]
            # 同一分组内让 5h 排在周额度之前，阅读更直觉
            raw_buckets.sort(
                key=lambda b: 0 if "5h" in str(b.get("window") or "").lower() else 1
            )
            for b in raw_buckets:
                frac = b.get("remaining_fraction")
                if not isinstance(frac, (int, float)):
                    continue
                window = str(b.get("window") or "").lower()
                if multi_group and group_short:
                    win_short = "5h" if "5h" in window else ("周" if "week" in window else str(b.get("name") or window))
                    label = f"{group_short} {win_short}"
                else:
                    label = "5h 额度" if "5h" in window else ("周额度" if "week" in window else str(b.get("name") or window))
                buckets_out.append({
                    "id": str(b.get("id") or window),
                    "group": group_short,
                    "window": window,
                    "label": label,
                    "remaining_percent": max(0, min(100, round(float(frac) * 100))),
                    "reset_time": str(b.get("reset_time") or ""),
                })
        return buckets_out[:6]
    except Exception:
        return []


_ISO_HOURS_RE = re.compile(r"^PT(\d+)H$", re.IGNORECASE)
_ISO_DAYS_RE = re.compile(r"^P(\d+)D$", re.IGNORECASE)
_ISO_MINS_RE = re.compile(r"^PT(\d+)M$", re.IGNORECASE)


def parse_acp_quota_status(payload: Any) -> List[Dict[str, Any]]:
    """解析标准 ACP `quota/status` 响应或 `quota/status_update` 推送，统一转为前端环形进度条桶结构。

    典型结构（如 `@agentclientprotocol/codex-acp` >= 2.x）：
    `{"pools": [{"poolId": "codex", "meters": [{"meterId": "primary", "label": "5h limit", "usedPercent": 1, "window": "PT5H", "resetsAt": "..."}]}]}`
    """
    if not isinstance(payload, dict):
        return []

    raw_pools = payload.get("pools")
    if not isinstance(raw_pools, list):
        return []

    # 先筛出包含百分比限额（usedPercent）的有效池，跳过纯 credits=0 余额池以免干扰主圆环展示
    valid_pools: List[Tuple[str, str, List[Dict[str, Any]]]] = []
    for pool in raw_pools:
        if not isinstance(pool, dict):
            continue
        meters = [
            m for m in (pool.get("meters") or [])
            if isinstance(m, dict) and isinstance(m.get("usedPercent"), (int, float))
        ]
        if not meters:
            continue
        pool_id = str(pool.get("poolId") or pool.get("id") or "codex").strip()
        raw_pool_label = str(pool.get("label") or "").strip()
        if raw_pool_label:
            group_label = raw_pool_label
        elif pool_id.lower() == "codex":
            group_label = "Codex"
        else:
            group_label = pool_id[:16]
        valid_pools.append((pool_id, group_label, meters))

    multi_pool = len(valid_pools) > 1
    buckets_out: List[Dict[str, Any]] = []

    def _window_sort_key(meter: Dict[str, Any]) -> int:
        win = str(meter.get("window") or "").upper()
        lbl = str(meter.get("label") or "").lower()
        mid = str(meter.get("meterId") or "").lower()
        if win == "PT5H" or "5h" in lbl or mid == "primary":
            return 0
        if win == "P7D" or "week" in lbl or mid == "secondary":
            return 1
        return 2

    for pool_id, group_label, meters in valid_pools:
        meters.sort(key=_window_sort_key)
        for meter in meters:
            used_pct = float(meter["usedPercent"])
            remaining_pct = max(0, min(100, round(100.0 - used_pct)))
            raw_win = str(meter.get("window") or "").strip()
            raw_lbl = str(meter.get("label") or "").strip()
            meter_id = str(meter.get("meterId") or meter.get("id") or raw_win or "quota").strip()

            win_norm = raw_win.lower()
            if raw_win.upper() == "PT5H" or "5h" in raw_lbl.lower():
                win_norm = "5h"
                short_name = "5h 限额"
            elif raw_win.upper() == "P7D" or "week" in raw_lbl.lower():
                win_norm = "weekly"
                short_name = "周限额"
            else:
                mh = _ISO_HOURS_RE.match(raw_win)
                md = _ISO_DAYS_RE.match(raw_win)
                mm = _ISO_MINS_RE.match(raw_win)
                if mh:
                    win_norm = f"{mh.group(1)}h"
                    short_name = f"{mh.group(1)}h 限额"
                elif md:
                    win_norm = f"{md.group(1)}d"
                    short_name = f"{md.group(1)}天限额"
                elif mm:
                    win_norm = f"{mm.group(1)}m"
                    short_name = f"{mm.group(1)}m 限额"
                else:
                    short_name = raw_lbl or meter_id

            label = f"{group_label} {short_name}" if multi_pool else short_name
            buckets_out.append({
                "id": f"{pool_id}:{meter_id}",
                "group": group_label,
                "window": win_norm,
                "label": label,
                "remaining_percent": remaining_pct,
                "reset_time": str(meter.get("resetsAt") or meter.get("reset_time") or ""),
            })

    return buckets_out[:6]


def parse_acp_auth_status(payload: Any) -> Tuple[Optional[str], Optional[str]]:
    """解析标准 ACP `auth/status` 响应或 `auth/status_update` 推送，提取 `(account_label, account_tier)`。"""
    if not isinstance(payload, dict):
        return None, None

    state = str(payload.get("state") or "").lower()
    if state in ("unauthenticated", "none", "unknown") and not payload.get("accounts"):
        return None, None

    accounts = payload.get("accounts")
    chosen: Optional[Dict[str, Any]] = None
    if isinstance(accounts, list):
        for item in accounts:
            if isinstance(item, dict) and item.get("active"):
                chosen = item
                break
        if chosen is None:
            for item in accounts:
                if isinstance(item, dict):
                    chosen = item
                    break

    if chosen is not None:
        raw_label = str(chosen.get("label") or "").strip()
        email = str(chosen.get("email") or "").strip()
        if raw_label.lower().startswith("chatgpt "):
            return (email or "ChatGPT 官方账号"), raw_label[:40]
        if raw_label.lower() == "chatgpt":
            return (email or "ChatGPT 官方账号"), None
        if email:
            tier = raw_label[:40] if (raw_label and raw_label.lower() != email.lower()) else None
            return email[:64], tier
        if raw_label and raw_label.lower() not in ("not logged in", "unknown"):
            return raw_label[:48], None
        return None, None

    # 兼容 `_auth/status_update` 扩展形态 `{"kind": "account", "label": "ChatGPT Plus", "account": {"email": ...}}`
    raw_label = str(payload.get("label") or "").strip()
    acc_obj = payload.get("account") if isinstance(payload.get("account"), dict) else {}
    email = str(acc_obj.get("email") or "").strip()
    if raw_label.lower().startswith("chatgpt "):
        return (email or "ChatGPT 官方账号"), raw_label[:40]
    if email:
        return email[:64], (raw_label[:40] if raw_label else None)
    if raw_label and raw_label.lower() not in ("not logged in", "unknown"):
        return raw_label[:48], None
    return None, None


def attach_acp_status_routes(
    conn: Any,
    *,
    on_auth: Optional[Callable[[Any], Any]] = None,
    on_quota: Optional[Callable[[Any], Any]] = None,
) -> None:
    """在 ACP Python SDK 路由表挂载 `auth/status_update` / `quota/status_update` 通知处理，
    避免未注册方法日志报错并实时同步订阅等级与配额。
    """
    try:
        from acp.router import Route

        raw_conn = getattr(conn, "_conn", None)
        router = getattr(raw_conn, "_handler", None)
        if router is None or not hasattr(router, "add_route"):
            return

        async def _handle_auth(params: Any) -> None:
            if on_auth is None:
                return
            res = on_auth(params)
            if asyncio.iscoroutine(res):
                await res

        async def _handle_quota(params: Any) -> None:
            if on_quota is None:
                return
            res = on_quota(params)
            if asyncio.iscoroutine(res):
                await res

        router.add_route(Route(method="auth/status_update", func=_handle_auth, kind="notification"))
        router.add_route(Route(method="quota/status_update", func=_handle_quota, kind="notification"))
    except Exception as exc:  # noqa: BLE001
        logger.debug("[ACP] attach status routes skipped: %s", exc)


async def query_acp_codex_account_and_quota(
    conn: Any,
    *,
    timeout_sec: float = 8.0,
) -> Tuple[Optional[str], Optional[str], List[Dict[str, Any]]]:
    """向已建连的 Codex 原生 `app-server` 或 `codex-acp` 查询官方账号与 5h/周配额。"""
    if getattr(conn, "is_codex_app_server", False):
        async def _call(method: str) -> Any:
            try:
                return await asyncio.wait_for(conn.ext_method(method, {}), timeout=timeout_sec)
            except Exception:
                return None
    else:
        raw_conn = getattr(conn, "_conn", None)
        if raw_conn is None or not hasattr(raw_conn, "send_request"):
            return None, None, []

        async def _call(method: str) -> Any:
            try:
                return await asyncio.wait_for(raw_conn.send_request(method, {}), timeout=timeout_sec)
            except Exception:
                return None

    auth_res, quota_res = await asyncio.gather(_call("auth/status"), _call("quota/status"))
    acc_label, acc_tier = parse_acp_auth_status(auth_res)
    buckets = parse_acp_quota_status(quota_res)
    return acc_label, acc_tier, buckets


def _schedule_codex_quota_refresh(
    engine_id: str,
    account_id: Optional[str] = None,
    *,
    force: bool = False,
) -> bool:
    """后台静默刷新 Codex 官方 5h/周配额与订阅等级（优先复用常驻池进程，零重复探测，5 分钟节流）。"""
    key = _probe_key(engine_id, account_id)
    existing = _QUOTA_BG_TASKS.get(key)
    if existing is not None and not existing.done():
        return False

    now_mono = time.monotonic()
    last_at = _QUOTA_LAST_FETCHED_AT.get(key, 0.0)
    if not force and last_at > 0 and (now_mono - last_at) < QUOTA_REFRESH_THROTTLE_SEC:
        return False

    _QUOTA_LAST_FETCHED_AT[key] = now_mono

    async def _worker() -> None:
        acc_label: Optional[str] = None
        acc_tier: Optional[str] = None
        buckets: List[Dict[str, Any]] = []

        # 1. 优先复用常驻池里已经活着的 Codex ACP 进程（毫秒级，不启新进程）
        try:
            from .pool import get_acp_host_pool

            live_conn = get_acp_host_pool().get_live_host_conn(engine_id, account_id=key[1])
            if live_conn is not None:
                acc_label, acc_tier, buckets = await query_acp_codex_account_and_quota(
                    live_conn,
                    timeout_sec=10.0,
                )
        except Exception:
            pass

        # 2. 若池内暂无常驻进程，轻量起一次 codex-acp 只做 initialize + auth/status + quota/status（不建 session）
        if not buckets and not acc_tier:
            spec = get_engine_spec(engine_id)
            if spec is not None:
                argv, _resolved, _fallback = await asyncio.to_thread(
                    resolve_engine_argv,
                    spec,
                    account_id=key[1],
                )
                if argv:
                    probe_client = _ProbeOnlyClient()
                    _, extra_env = build_account_launch_overrides(spec.id, key[1])
                    env = build_clean_spawn_env(extra_env)
                    try:
                        async with spawn_quiet_acp_process(
                            probe_client,
                            argv,
                            env=env,
                            cwd=tempfile.gettempdir(),
                        ) as (conn, _proc):
                            await asyncio.wait_for(
                                conn.initialize(
                                    protocol_version=1,
                                    client_capabilities={
                                        "fs": {"read_text_file": False, "write_text_file": False},
                                        "terminal": False,
                                    },
                                    client_info={"name": "liuruyan", "title": "柳如烟", "version": "2.0.30"},
                                ),
                                timeout=min(15.0, spec.probe_timeout_sec),
                            )
                            acc_label, acc_tier, buckets = await query_acp_codex_account_and_quota(
                                conn,
                                timeout_sec=12.0,
                            )
                            if (not acc_tier or not acc_label) and probe_client.pushed_auth_payload is not None:
                                p_label, p_tier = parse_acp_auth_status(probe_client.pushed_auth_payload)
                                acc_label = acc_label or p_label
                                acc_tier = acc_tier or p_tier
                            if not buckets and probe_client.pushed_quota_payload is not None:
                                buckets = parse_acp_quota_status(probe_client.pushed_quota_payload)
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("[ACP-QUOTA] codex background refresh skipped: %s", exc)

        snap = _PROBE_CACHE.get(key)
        if snap is None:
            return
        changed = False
        if acc_label and acc_label != snap.account_label:
            snap.account_label = acc_label
            changed = True
        if acc_tier and acc_tier != snap.account_tier:
            snap.account_tier = acc_tier
            changed = True
        if buckets:
            snap.quota_buckets = buckets
            snap.quota_updated_at = time.time()
            changed = True
        if changed:
            _persist_probe_cache()

    try:
        _QUOTA_BG_TASKS[key] = asyncio.create_task(_worker())
        return True
    except RuntimeError:
        return False


_AGY_LOGIN_STATUS_RE = re.compile(r"Signed\s+in\s+as\s+([^\s()]+)", re.IGNORECASE)
_VALIDATION_URL_JSON_RE = re.compile(r'"(?:validation_url|verification_url)"\s*:\s*"([^"]+)"')
_AGY_TRUSTED_VERIFY_HOSTS = frozenset({
    "accounts.google.com",
    "myaccount.google.com",
})


def _sanitize_google_verification_url(raw_url: Any) -> Optional[str]:
    """仅接受官方 Google HTTPS 验证链接，拒绝任意非 https 或第三方域名。"""
    if not isinstance(raw_url, str):
        return None
    cleaned = raw_url.strip()
    if not cleaned:
        return None
    if "\\u" in cleaned or "\\/" in cleaned:
        try:
            cleaned = json.loads(f'"{cleaned}"')
        except Exception:
            cleaned = cleaned.replace("\\u0026", "&").replace("\\/", "/")
    try:
        parsed = urlparse(cleaned)
    except Exception:
        return None
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not host:
        return None
    if host not in _AGY_TRUSTED_VERIFY_HOSTS and not host.endswith(".google.com"):
        return None
    low = cleaned.lower()
    if "/docs/" in low or "request-license" in low or host == "support.google.com":
        return None
    return cleaned


def extract_validation_url_from_text(text: Any) -> Optional[str]:
    """从原始 JSON/日志片段中提取最近一条合法的 Google 账号验证链接。"""
    if not text:
        return None
    blob = str(text)
    matches = list(_VALIDATION_URL_JSON_RE.finditer(blob))
    for m in reversed(matches):
        url = _sanitize_google_verification_url(m.group(1))
        if url:
            return url
    return None


def extract_latest_agy_validation_url(
    account_id: Optional[str] = None,
    *,
    max_age_sec: float = 600.0,
    max_files: int = 4,
    tail_bytes: int = 65536,
) -> Optional[str]:
    """从指定 Antigravity 账号最近的官方 CLI 诊断日志（cli-*.log / acp-worker-*.log）中只读提取
    Google 返回的 `validation_url`。仅读取非敏感错误日志，绝不触碰任何凭据文件。
    """
    log_dir = get_antigravity_log_dir(account_id)
    if log_dir is None or not log_dir.is_dir():
        return None

    now = time.time()
    candidates: List[Tuple[float, Path]] = []
    try:
        for entry in log_dir.iterdir():
            if not entry.is_file() or entry.suffix.lower() != ".log":
                continue
            name_l = entry.name.lower()
            if not (name_l.startswith("cli-") or name_l.startswith("acp-worker-")):
                continue
            try:
                mtime = entry.stat().st_mtime
            except OSError:
                continue
            if max_age_sec > 0 and (now - mtime) > max_age_sec:
                continue
            candidates.append((mtime, entry))
    except OSError:
        return None

    candidates.sort(key=lambda pair: pair[0], reverse=True)
    for _mtime, path in candidates[:max_files]:
        try:
            size = path.stat().st_size
            with open(path, "rb") as fh:
                if size > tail_bytes:
                    fh.seek(size - tail_bytes)
                raw = fh.read().decode("utf-8", errors="ignore")
        except OSError:
            continue
        url = extract_validation_url_from_text(raw)
        if url:
            return url
    return None


def parse_agy_usage_error(raw_output: Optional[str]) -> Optional[Tuple[str, str]]:
    """识别 `agy usage --json` 失败时的官方错误类别（如 VALIDATION_REQUIRED / TOS_VIOLATION）。"""
    if not raw_output:
        return None
    text = str(raw_output).strip()
    if not text:
        return None
    low = text.lower()
    if any(
        marker in low
        for marker in (
            "validation_required",
            "verify your account",
            "verification required",
        )
    ):
        return (
            "VALIDATION_REQUIRED",
            "Google 要求验证该账号身份，完成验证后刷新即可恢复额度显示与对话",
        )
    if any(
        marker in low
        for marker in (
            "tos_violation",
            "violation of terms of service",
            "account has been disabled",
            "account has been suspended",
            "account has been banned",
        )
    ):
        return (
            "TOS_VIOLATION",
            "该账号已被 Google 停用 Antigravity 服务 (TOS_VIOLATION)",
        )
    return None


def _is_agy_usage_clean_success(raw_output: Optional[str]) -> bool:
    if not raw_output:
        return False
    text = str(raw_output)
    start = text.find("{")
    if start < 0:
        return False
    try:
        data = json.loads(text[start:])
        return isinstance(data, dict) and str(data.get("status") or "").upper() == "SUCCESS"
    except Exception:
        return False


def record_account_verification_required(
    engine_id: str,
    account_id: Optional[str] = None,
    *,
    message: Optional[str] = None,
    validation_url: Optional[str] = None,
) -> bool:
    """将检测到的 Google 账号验证拦截态与验证链接写入探测缓存并落盘，供前端直接展示一键验证入口。"""
    _ensure_probe_cache_loaded()
    key = _probe_key(engine_id, account_id)
    snap = _PROBE_CACHE.get(key)
    if snap is None:
        return False
    clean_url = _sanitize_google_verification_url(validation_url)
    msg = (message or "").strip() or "Google 要求验证该账号身份，完成验证后刷新即可恢复额度显示与对话"
    changed = (
        not snap.verification_required
        or snap.verification_message != msg
        or (clean_url is not None and snap.verification_url != clean_url)
    )
    snap.verification_required = True
    snap.verification_message = msg
    if clean_url:
        snap.verification_url = clean_url
    if snap.quota_buckets:
        snap.quota_buckets = []
        changed = True
    if changed:
        _persist_probe_cache()
    return changed


def clear_account_verification_required(
    engine_id: str,
    account_id: Optional[str] = None,
) -> bool:
    """账号验证通过并恢复正常后，清除探测缓存中的验证拦截标记。"""
    _ensure_probe_cache_loaded()
    key = _probe_key(engine_id, account_id)
    snap = _PROBE_CACHE.get(key)
    if snap is None or not (snap.verification_required or snap.verification_message or snap.verification_url):
        return False
    snap.verification_required = False
    snap.verification_message = None
    snap.verification_url = None
    _persist_probe_cache()
    return True


def parse_agy_login_status(raw_output: Optional[str]) -> Optional[str]:
    """解析官方只读命令 `agy login --status` 输出（如 `Signed in as user@gmail.com (Google OAuth).`）。"""
    if not raw_output:
        return None
    m = _AGY_LOGIN_STATUS_RE.search(str(raw_output))
    if not m:
        return None
    ident = m.group(1).strip().rstrip(".,;")
    return ident[:64] if ident else None


def _schedule_agy_quota_refresh(
    engine_id: str,
    account_id: Optional[str] = None,
    *,
    force: bool = False,
) -> bool:
    """后台异步刷新 `agy usage --json`（约 10-15s），带 5 分钟节流缓存，绝不拖慢 ACP 探测。

    Returns:
        True 表示本次实际触发了后台刷新；False 表示命中节流缓存或已有任务在跑。
    """
    key = _probe_key(engine_id, account_id)
    existing = _QUOTA_BG_TASKS.get(key)
    if existing is not None and not existing.done():
        return False

    now_mono = time.monotonic()
    last_at = _QUOTA_LAST_FETCHED_AT.get(key, 0.0)
    if not force and last_at > 0 and (now_mono - last_at) < QUOTA_REFRESH_THROTTLE_SEC:
        return False

    _QUOTA_LAST_FETCHED_AT[key] = now_mono
    usage_env = build_account_usage_env(engine_id, key[1])

    async def _worker() -> None:
        raw_usage = await _run_readonly_cli(
            "agy",
            ("usage", "--json"),
            timeout_sec=25.0,
            extra_env=usage_env,
        )
        if not raw_usage:
            return
        buckets = _parse_agy_usage_buckets(raw_usage)
        usage_err = None if buckets else parse_agy_usage_error(raw_usage)
        snap = _PROBE_CACHE.get(key)
        if snap is not None:
            changed = False
            if buckets:
                snap.quota_buckets = buckets
                snap.quota_updated_at = time.time()
                if snap.verification_required or snap.verification_message or snap.verification_url:
                    snap.verification_required = False
                    snap.verification_message = None
                    snap.verification_url = None
                if snap.error and "TOS_VIOLATION" in snap.error:
                    snap.error = None
                changed = True
            elif usage_err is not None:
                err_code, err_msg = usage_err
                if err_code == "VALIDATION_REQUIRED":
                    v_url = (
                        extract_validation_url_from_text(raw_usage)
                        or await asyncio.to_thread(extract_latest_agy_validation_url, key[1])
                    )
                    snap.verification_required = True
                    snap.verification_message = err_msg
                    if v_url:
                        snap.verification_url = v_url
                    if snap.quota_buckets:
                        snap.quota_buckets = []
                    changed = True
                elif err_code == "TOS_VIOLATION":
                    snap.verification_required = False
                    snap.verification_message = None
                    snap.verification_url = None
                    snap.error = err_msg
                    if snap.quota_buckets:
                        snap.quota_buckets = []
                    changed = True
            elif _is_agy_usage_clean_success(raw_usage):
                if snap.verification_required or snap.verification_message or snap.verification_url:
                    snap.verification_required = False
                    snap.verification_message = None
                    snap.verification_url = None
                    changed = True
            if not snap.account_label or "@" not in snap.account_label:
                raw_login = await _run_readonly_cli(
                    "agy",
                    ("login", "--status"),
                    timeout_sec=6.0,
                    extra_env=usage_env,
                )
                email = parse_agy_login_status(raw_login)
                if email and email != snap.account_label:
                    snap.account_label = email
                    changed = True
            if changed:
                _persist_probe_cache()

    try:
        _QUOTA_BG_TASKS[key] = asyncio.create_task(_worker())
        return True
    except RuntimeError:
        return False


async def _detect_official_account_info(
    spec: AcpEngineSpec,
    sess_resp: Any,
    *,
    account_id: Optional[str] = None,
    force_quota: bool = False,
) -> Tuple[Optional[str], Optional[str], List[Dict[str, Any]], float]:
    """仅通过 ACP 官方响应 `_meta` 和官方 CLI 只读状态命令获取账号/套餐/额度展示信息。

    Returns:
        (account_label, account_tier, quota_buckets, quota_updated_at)
    """
    key = _probe_key(spec.id, account_id)
    account_label: Optional[str] = None
    account_tier: Optional[str] = None
    prev = _PROBE_CACHE.get(key)
    quota_buckets: List[Dict[str, Any]] = list(prev.quota_buckets) if prev else []
    quota_updated_at: float = prev.quota_updated_at if prev else 0.0

    # 1. 从 ACP session/new 的 field_meta / _meta 读取官方下发的套餐等级（如 Antigravity tier）
    meta = getattr(sess_resp, "field_meta", None) or getattr(sess_resp, "_meta", None)
    if isinstance(meta, dict):
        agy_meta = meta.get("antigravity")
        if isinstance(agy_meta, dict):
            tier_obj = agy_meta.get("tier")
            if isinstance(tier_obj, dict) and tier_obj.get("name"):
                account_tier = str(tier_obj["name"])

    # 2. 按引擎调用官方只读状态命令（绝不读本机 token / 凭据文件）
    if spec.id == "antigravity":
        prof = get_account_profile(spec.id, key[1])
        usage_env = build_account_usage_env(spec.id, key[1])
        raw_login = await _run_readonly_cli(
            "agy",
            ("login", "--status"),
            timeout_sec=6.0,
            extra_env=usage_env,
        )
        agy_email = parse_agy_login_status(raw_login)
        if agy_email:
            account_label = agy_email
        else:
            account_label = prof.label if (prof and not prof.is_default) else "Google 官方账号"
        _schedule_agy_quota_refresh(spec.id, key[1], force=force_quota)
    elif spec.id == "claude":
        raw_auth = await _run_readonly_cli("claude", ("auth", "status"), timeout_sec=5.0)
        if raw_auth:
            try:
                start = raw_auth.find("{")
                if start >= 0:
                    info = json.loads(raw_auth[start:])
                    email = info.get("email") or info.get("accountEmail")
                    method = str(info.get("authMethod") or "")
                    provider = str(info.get("apiProvider") or "")
                    if email:
                        account_label = str(email)
                    elif "oauth" in method.lower():
                        account_label = "Anthropic 官方 OAuth"
                    elif method:
                        account_label = method
                    if provider and provider != "firstParty":
                        account_tier = provider
            except Exception:
                pass
    elif spec.id == "codex":
        _, codex_env = build_account_launch_overrides(spec.id, key[1])
        raw_status = await _run_readonly_cli(
            "codex",
            ("login", "status"),
            timeout_sec=5.0,
            extra_env=codex_env,
        )
        if raw_status:
            first_line = raw_status.splitlines()[0].strip()
            if "chatgpt" in first_line.lower():
                account_label = "ChatGPT 官方账号"
            elif "api key" in first_line.lower():
                # 保留脱敏后的 key 尾标，例如 "API key configured - sk-3pSc6***nAptt"
                cleaned = first_line.replace("API key configured - ", "API Key ").strip()
                account_label = cleaned[:48]
            elif first_line:
                account_label = first_line[:48]
    elif spec.id == "gemini":
        account_label = "Google Cloud / Gemini"

    return account_label, account_tier, quota_buckets, quota_updated_at


async def detect_cli_version(spec: AcpEngineSpec, timeout_sec: float = 4.0) -> Optional[str]:
    """轻量读取 CLI 版本号（不阻塞事件循环，超时即忽略）。"""
    cmd, args = spec.version_command

    def _resolve_argv() -> Optional[List[str]]:
        resolved = resolve_cli_executable(cmd)
        if not resolved:
            return None
        return unwrap_windows_cmd_shim(resolved) + list(args)

    argv = await asyncio.to_thread(_resolve_argv)
    if not argv:
        return None
    _, extra_env = build_account_launch_overrides(spec.id, DEFAULT_ACCOUNT_ID)
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=build_clean_spawn_env(extra_env),
            creationflags=_windows_creation_flags(),
        )
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout_sec)
        text = (out or b"").decode("utf-8", errors="ignore") + "\n" + (err or b"").decode("utf-8", errors="ignore")
        m = _VERSION_RE.search(text)
        return m.group(1) if m else (text.strip().splitlines()[0][:40] if text.strip() else None)
    except Exception:
        if proc is not None:
            await terminate_process_tree(proc, grace_sec=0.5)
        return None


def inspect_engine_quick(
    spec: AcpEngineSpec,
    *,
    account_id: Optional[str] = None,
    _install_state: Optional[Tuple[bool, Optional[str], bool]] = None,
) -> EngineProbeSnapshot:
    """同步轻量检查：优先用快照单文件校验 + TTL 缓存确认安装状态，返回已有探测缓存，绝不起子进程。"""
    _ensure_probe_cache_loaded()
    key = _probe_key(spec.id, account_id)
    cached = _PROBE_CACHE.get(key)
    if _install_state is not None:
        installed, resolved, fallback = _install_state
    else:
        # 优先拿当前账号快照；若是非默认隔离账号尚未探测，则复用同引擎默认快照里的已解析命令
        hint_snap = cached if (cached is not None and cached.resolved_command) else _PROBE_CACHE.get((spec.id, DEFAULT_ACCOUNT_ID))
        installed, resolved, fallback = _resolve_engine_install_quick(spec, cached=hint_snap)
    if cached is not None:
        cached.installed = installed
        cached.resolved_command = resolved
        cached.using_fallback_npx = fallback
        return cached
    return EngineProbeSnapshot(
        engine_id=spec.id,
        account_id=key[1],
        installed=installed,
        using_fallback_npx=fallback,
        resolved_command=resolved,
        probed=False,
    )


class _ProbeOnlyClient:
    """仅用于无副作用握手探测的极简 ACP Client。"""

    def __init__(self) -> None:
        self.pushed_auth_payload: Any = None
        self.pushed_quota_payload: Any = None

    def _on_auth_push(self, params: Any) -> None:
        if isinstance(params, dict):
            self.pushed_auth_payload = params

    def _on_quota_push(self, params: Any) -> None:
        if isinstance(params, dict):
            self.pushed_quota_payload = params

    def on_connect(self, conn: Any) -> None:
        attach_acp_status_routes(
            conn,
            on_auth=self._on_auth_push,
            on_quota=self._on_quota_push,
        )

    async def session_update(self, session_id: str, update: Any, **_: Any) -> None:  # noqa: ARG002
        pass

    async def request_permission(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not execute tools")

    async def read_text_file(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not expose fs")

    async def write_text_file(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not expose fs")

    async def create_terminal(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not expose terminal")

    async def terminal_output(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not expose terminal")

    async def release_terminal(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not expose terminal")

    async def wait_for_terminal_exit(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not expose terminal")

    async def kill_terminal(self, *args: Any, **kwargs: Any) -> Any:  # noqa: ARG002
        from acp.exceptions import RequestError
        raise RequestError(code=-32601, message="Probe client does not expose terminal")

    async def ext_method(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:  # noqa: ARG002
        return {}

    async def ext_notification(self, method: str = "", params: Any = None, *args: Any, **kwargs: Any) -> None:  # noqa: ARG002
        if method in ("auth/status_update", "_auth/status_update"):
            self._on_auth_push(params)
        elif method in ("quota/status_update", "_quota/status_update"):
            self._on_quota_push(params)


def _parse_semver_tuple(version: Optional[str]) -> Optional[Tuple[int, int, int]]:
    if not version:
        return None
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", str(version))
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _detect_steering_mode(init_resp: Any, engine_id: Optional[str] = None) -> Optional[str]:
    """检测引擎支持的运行中途实时插话协议：
    - `'ext_session_steering'`：支持专用 `_session/steering` 扩展（返回 `injected`/`promptRequired`/`failed` 精确回执，如 codex-acp / claude-agent-acp）。
    - `'prompt'`：支持运行中并发再次发送标准 `session/prompt`（如 Antigravity >= 1.5.0）。
    - `None`：不支持插话。
    """
    caps = getattr(init_resp, "agent_capabilities", None)
    for holder in (init_resp, caps):
        meta = getattr(holder, "field_meta", None) or getattr(holder, "_meta", None)
        if isinstance(meta, dict):
            steering = meta.get("steering")
            if (isinstance(steering, dict) and steering.get("supported") is True) or steering is True:
                return "ext_session_steering"

    # Antigravity `agy acp` >= 1.5.0 原生支持运行中再次发送 session/prompt 进行实时插话引导
    if engine_id == "antigravity":
        agent_info = getattr(init_resp, "agent_info", None)
        ver = _parse_semver_tuple(getattr(agent_info, "version", None))
        if ver is not None and ver >= (1, 5, 0):
            return "prompt"
    return None


def _detect_steering_capability(init_resp: Any, engine_id: Optional[str] = None) -> bool:
    """检测引擎是否支持执行中途实时插话引导（Live Steering）。"""
    return _detect_steering_mode(init_resp, engine_id=engine_id) is not None


def parse_capabilities_summary(init_resp: Any, *, engine_id: Optional[str] = None) -> Dict[str, Any]:
    caps = getattr(init_resp, "agent_capabilities", None)
    sess_caps = getattr(caps, "session_capabilities", None) if caps else None
    prompt_caps = getattr(caps, "prompt_capabilities", None) if caps else None
    steering_mode = _detect_steering_mode(init_resp, engine_id=engine_id)
    driver = "acp"
    for holder in (init_resp, caps):
        meta = getattr(holder, "field_meta", None) or getattr(holder, "_meta", None)
        if isinstance(meta, dict) and meta.get("driver"):
            driver = str(meta["driver"])
            break
    return {
        "driver": driver,
        "load_session": bool(getattr(caps, "load_session", False)) if caps else False,
        "resume_session": getattr(sess_caps, "resume", None) is not None if sess_caps else False,
        "fork_session": getattr(sess_caps, "fork", None) is not None if sess_caps else False,
        "close_session": getattr(sess_caps, "close", None) is not None if sess_caps else False,
        "list_sessions": getattr(sess_caps, "list", None) is not None if sess_caps else False,
        "image": bool(getattr(prompt_caps, "image", False)) if prompt_caps else False,
        "audio": bool(getattr(prompt_caps, "audio", False)) if prompt_caps else False,
        "embedded_context": bool(getattr(prompt_caps, "embedded_context", False)) if prompt_caps else False,
        "steering": steering_mode is not None,
        "steering_method": steering_mode,
    }


async def probe_engine(
    engine_id: str,
    *,
    account_id: Optional[str] = None,
    force_quota: bool = False,
) -> EngineProbeSnapshot:
    """对指定引擎（及指定隔离账号）做一次无提示词 ACP 握手探测，获取真实登录态与可用模型/思考选项。"""
    _ensure_probe_cache_loaded()
    key = _probe_key(engine_id, account_id)
    spec = get_engine_spec(engine_id)
    if spec is None:
        return EngineProbeSnapshot(
            engine_id=engine_id,
            account_id=key[1],
            probed=True,
            probed_at=time.time(),
            error=f"未知引擎: {engine_id}",
        )

    argv, resolved, using_fallback = await asyncio.to_thread(
        resolve_engine_argv,
        spec,
        include_default_customizations=False,
        account_id=key[1],
    )
    _store_quick_install_cache(spec, bool(argv), resolved, using_fallback)
    snap = EngineProbeSnapshot(
        engine_id=spec.id,
        account_id=key[1],
        installed=bool(argv),
        using_fallback_npx=using_fallback,
        resolved_command=resolved,
        probed=True,
        probed_at=time.time(),
    )

    if not argv:
        snap.error = f"未在 PATH 中找到命令，请先安装：{spec.install_hint}"
        _PROBE_CACHE[key] = snap
        return snap

    snap.cli_version = await detect_cli_version(spec)

    try:
        import acp  # noqa: F401
        from acp.exceptions import RequestError
    except ImportError:
        snap.error = "后端缺少 agent-client-protocol SDK，无法连接 ACP 引擎。"
        _PROBE_CACHE[key] = snap
        return snap

    workdir = tempfile.gettempdir()
    client = _ProbeOnlyClient()
    _, extra_env = build_account_launch_overrides(spec.id, key[1])
    env = build_clean_spawn_env(extra_env)

    try:
        async with spawn_quiet_acp_process(
            client,
            argv,
            env=env,
            cwd=workdir,
        ) as (conn, _proc):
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
            agent_info = getattr(init_resp, "agent_info", None)
            snap.agent_name = getattr(agent_info, "title", None) or getattr(agent_info, "name", None)
            snap.agent_version = getattr(agent_info, "version", None)
            if not snap.cli_version and snap.agent_version:
                snap.cli_version = snap.agent_version
            snap.capabilities = parse_capabilities_summary(init_resp, engine_id=spec.id)
            raw_auth = getattr(init_resp, "auth_methods", None) or []
            snap.auth_methods = [
                {
                    "id": str(getattr(m, "id", "")),
                    "name": str(getattr(m, "name", "")),
                    "description": str(getattr(m, "description", "") or ""),
                }
                for m in raw_auth
            ]

            try:
                if getattr(conn, "is_codex_app_server", False):
                    auth_check = await asyncio.wait_for(conn.ext_method("auth/status", {}), timeout=10.0)
                    if isinstance(auth_check, dict) and auth_check.get("state") == "unauthenticated":
                        snap.auth_required = True
                        snap.auth_message = "Codex 尚未完成官方登录，请先运行 `codex login`。"
                        _PROBE_CACHE[key] = snap
                        _persist_probe_cache()
                        return snap

                sess_resp = await asyncio.wait_for(
                    conn.new_session(cwd=workdir, mcp_servers=[]),
                    timeout=spec.probe_timeout_sec,
                )
                snap.connected = True
                snap.catalog = extract_config_catalog(sess_resp)
                sid = getattr(sess_resp, "session_id", None)
                if sid and snap.capabilities.get("close_session") and hasattr(conn, "close_session"):
                    try:
                        await asyncio.wait_for(conn.close_session(session_id=sid), timeout=3.0)
                    except Exception:
                        pass

                codex_rpc_label: Optional[str] = None
                codex_rpc_tier: Optional[str] = None
                codex_rpc_buckets: List[Dict[str, Any]] = []
                if spec.id == "codex":
                    codex_rpc_label, codex_rpc_tier, codex_rpc_buckets = (
                        await query_acp_codex_account_and_quota(conn, timeout_sec=10.0)
                    )
                    if (not codex_rpc_label or not codex_rpc_tier) and client.pushed_auth_payload is not None:
                        p_label, p_tier = parse_acp_auth_status(client.pushed_auth_payload)
                        codex_rpc_label = codex_rpc_label or p_label
                        codex_rpc_tier = codex_rpc_tier or p_tier
                    if not codex_rpc_buckets and client.pushed_quota_payload is not None:
                        codex_rpc_buckets = parse_acp_quota_status(client.pushed_quota_payload)

                prev_snap = _PROBE_CACHE.get(key)
                acc_label, acc_tier, q_buckets, q_updated = await _detect_official_account_info(
                    spec,
                    sess_resp,
                    account_id=key[1],
                    force_quota=force_quota,
                )
                if codex_rpc_label:
                    acc_label = codex_rpc_label
                if codex_rpc_tier:
                    acc_tier = codex_rpc_tier
                if codex_rpc_buckets:
                    q_buckets = codex_rpc_buckets
                    q_updated = time.time()
                    _QUOTA_LAST_FETCHED_AT[key] = time.monotonic()

                snap.account_label = acc_label
                snap.account_tier = acc_tier
                snap.quota_buckets = q_buckets
                snap.quota_updated_at = q_updated
                if prev_snap is not None and prev_snap.verification_required and not q_buckets:
                    snap.verification_required = True
                    snap.verification_message = prev_snap.verification_message
                    snap.verification_url = prev_snap.verification_url
            except RequestError as rerr:
                msg = str(rerr)
                if rerr.code == -32000 or "auth" in msg.lower() or "login" in msg.lower():
                    snap.auth_required = True
                    snap.auth_message = msg
                else:
                    snap.error = f"会话初始化失败 ({rerr.code}): {msg}"
            except Exception as sess_exc:
                from .codex_app_server import CodexAppServerRpcError

                if isinstance(sess_exc, CodexAppServerRpcError):
                    msg = str(sess_exc)
                    if sess_exc.code == -32000 or "auth" in msg.lower() or "login" in msg.lower():
                        snap.auth_required = True
                        snap.auth_message = msg
                    else:
                        snap.error = f"会话初始化失败 ({sess_exc.code}): {msg}"
                else:
                    raise
    except asyncio.TimeoutError:
        snap.error = f"引擎握手超时（>{int(spec.probe_timeout_sec)}s），请确认本机终端可直接运行该 CLI。"
    except Exception as exc:  # noqa: BLE001
        logger.warning("[ACP-PROBE] engine=%s account=%s failed: %s", spec.id, key[1], exc)
        snap.error = f"{type(exc).__name__}: {exc}"

    _PROBE_CACHE[key] = snap
    _persist_probe_cache()
    return snap


# ────────────────────────────────────────────────────────────────────
# 官方交互式终端登录启动器（零凭据截获）
# ────────────────────────────────────────────────────────────────────

def launch_engine_login(
    engine_id: str,
    *,
    account_id: Optional[str] = None,
) -> Dict[str, Any]:
    """在系统独立终端窗口拉起官方 CLI 登录命令。

    安全红线：绝不捕获、读取或中转 OAuth URL / Code / Token。
    """
    spec = get_engine_spec(engine_id)
    if spec is None:
        raise ValueError(f"未知引擎: {engine_id}")

    norm_acc = normalize_account_id(account_id)
    prof = get_account_profile(spec.id, norm_acc)
    if norm_acc != DEFAULT_ACCOUNT_ID and prof is None:
        raise ValueError(f"账号 `{norm_acc}` 不存在")

    cmd, base_args = spec.login_command
    resolved = resolve_cli_executable(cmd)
    if not resolved:
        raise FileNotFoundError(f"未在 PATH 中找到 `{cmd}`，请先安装：{spec.install_hint}")

    extra_args, extra_env = build_account_launch_overrides(spec.id, norm_acc)
    args = [*base_args, *extra_args]
    full_display = " ".join([cmd, *args]).strip()
    spawn_env = build_clean_spawn_env(extra_env)

    title_suffix = f" - {prof.label}" if (prof and not prof.is_default) else ""
    win_title = f"{spec.name} 官方登录{title_suffix}"

    if os.name == "nt":
        # 打开独立可见的 cmd 窗口，执行官方登录命令后停留供用户看清提示
        quoted = subprocess.list2cmdline([resolved, *args])
        subprocess.Popen(
            ["cmd.exe", "/c", "start", win_title, "cmd.exe", "/k", quoted],
            env=spawn_env,
        )
    elif sys.platform == "darwin":
        env_prefix = " ".join(
            f"{k}={subprocess.list2cmdline([v])}" for k, v in extra_env.items()
        )
        shell_cmd = subprocess.list2cmdline([resolved, *args])
        combined = f"{env_prefix} {shell_cmd}".strip() if env_prefix else shell_cmd
        escaped = combined.replace("\\", "\\\\").replace('"', '\\"')
        subprocess.Popen(
            ["osascript", "-e", f'tell application "Terminal" to do script "{escaped}"'],
            env=spawn_env,
        )
    else:
        for term in ("x-terminal-emulator", "gnome-terminal", "konsole", "xterm"):
            tpath = shutil.which(term)
            if tpath:
                subprocess.Popen([tpath, "-e", resolved, *args], env=spawn_env)
                break
        else:
            raise RuntimeError(f"未找到可用图形终端，请手动在终端执行：{full_display}")

    hint = spec.login_hint
    if spec.id == "antigravity" and norm_acc != DEFAULT_ACCOUNT_ID:
        hint = (
            "隔离账号为保护本机默认账号，不会自动拉起浏览器：请复制黑窗口中打印的 Google 登录链接，"
            "在浏览器无痕窗口或目标账号配置文件中打开并授权，再将授权码（或跳转后的完整 URL）粘贴回黑窗口按回车即可。"
        )
    elif spec.id == "codex" and norm_acc != DEFAULT_ACCOUNT_ID:
        hint = (
            "该隔离账号使用独立 CODEX_HOME 目录，不会覆盖本机默认账号；"
            "若浏览器已记住其他 ChatGPT 登录态，可在弹出页先退出或复制终端中的登录链接到无痕窗口完成授权。"
        )

    return {
        "launched": True,
        "engine_id": spec.id,
        "account_id": norm_acc,
        "command": full_display,
        "hint": hint,
    }
