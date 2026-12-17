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
from typing import Any, AsyncIterator, Dict, List, Optional, Sequence, Tuple

from .accounts import (
    DEFAULT_ACCOUNT_ID,
    build_account_launch_overrides,
    build_account_usage_env,
    get_account_profile,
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
        tagline="OpenAI 官方编码智能体（ACP 适配器）",
        description="通过 @agentclientprotocol/codex-acp 原生运行，复用本机 Codex / ChatGPT 登录态，内置原生只读与工作区沙箱模式。",
        default_avatar="acp:codex",
        accent_color="#10A37F",
        launch_candidates=(
            ("codex-acp", ()),
            ("npx", ("-y", "@zed-industries/codex-acp")),
        ),
        version_command=("codex", ("--version",)),
        login_command=("codex", ("login",)),
        login_hint="在终端运行 `codex login` 完成 ChatGPT / OpenAI 登录",
        install_hint="npm i -g @openai/codex @agentclientprotocol/codex-acp",
        docs_url="https://agentclientprotocol.com/get-started/introduction",
        resume_strategy="resume_then_load",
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
    for idx, (cmd, base_args) in enumerate(spec.launch_candidates):
        resolved = shutil.which(cmd)
        if not resolved:
            continue
        argv = unwrap_windows_cmd_shim(resolved) + list(base_args) + list(extra_args)
        if spec.supports_include_customizations_flag and not include_default_customizations:
            argv.append("--include-default-customizations=false")
        if spec.supports_sandbox_flag and use_sandbox:
            argv.append("--sandbox")
        return argv, resolved, idx > 0
    return None, None, False


def build_clean_spawn_env(extra_env: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """构造干净的原生子进程环境变量。

    原则：
    - 继承系统环境（保留 Windows USERPROFILE / APPDATA / LOCALAPPDATA / SystemRoot / PATH）
    - 绝不擅自把柳如烟「模型服务」里的 API Key 塞进官方 CLI（保护 OAuth 订阅模式与合规边界）
    """
    env = os.environ.copy()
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
    from acp import ClientSideConnection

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
            "capabilities": self.capabilities,
            "catalog": self.catalog.to_dict(),
            "error": self.error,
        }


# 按 (engine_id, account_id) 缓存各引擎与隔离账号的探测结果
_PROBE_CACHE: Dict[Tuple[str, str], EngineProbeSnapshot] = {}
_QUOTA_BG_TASKS: Dict[Tuple[str, str], asyncio.Task] = {}
_QUOTA_LAST_FETCHED_AT: Dict[Tuple[str, str], float] = {}

# `agy usage --json` 每次执行会解包运行环境并耗时 ~10-15s，默认 5 分钟节流避免高频触发
QUOTA_REFRESH_THROTTLE_SEC = 300.0


def _probe_key(engine_id: str, account_id: Optional[str] = None) -> Tuple[str, str]:
    return (engine_id, normalize_account_id(account_id))


def _clear_engine_probe_caches(engine_id: str) -> None:
    for key in [k for k in _PROBE_CACHE if k[0] == engine_id]:
        _PROBE_CACHE.pop(key, None)
    for key in [k for k in _QUOTA_LAST_FETCHED_AT if k[0] == engine_id]:
        _QUOTA_LAST_FETCHED_AT.pop(key, None)


def clear_account_probe_cache(engine_id: str, account_id: Optional[str] = None) -> None:
    key = _probe_key(engine_id, account_id)
    _PROBE_CACHE.pop(key, None)
    _QUOTA_LAST_FETCHED_AT.pop(key, None)
    task = _QUOTA_BG_TASKS.pop(key, None)
    if task is not None and not task.done():
        task.cancel()


def get_cached_probe(
    engine_id: str,
    account_id: Optional[str] = None,
) -> Optional[EngineProbeSnapshot]:
    return _PROBE_CACHE.get(_probe_key(engine_id, account_id))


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
    key = _probe_key(engine_id, account_id)
    spec = get_engine_spec(engine_id)
    prev = _PROBE_CACHE.get(key)
    argv, resolved, fallback = (
        resolve_engine_argv(spec, account_id=key[1]) if spec else (None, None, False)
    )
    _PROBE_CACHE[key] = EngineProbeSnapshot(
        engine_id=engine_id,
        account_id=key[1],
        installed=bool(argv),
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
        capabilities=capabilities,
        catalog=catalog,
        error=None,
    )


async def _run_readonly_cli(
    cmd: str,
    args: Sequence[str],
    timeout_sec: float = 6.0,
    extra_env: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    """仅调用官方只读状态子命令（如 `agy usage --json` / `claude auth status` / `codex login status`）。
    绝不触碰任何 OAuth 凭据文件。
    """
    resolved = shutil.which(cmd)
    if not resolved:
        return None
    argv = unwrap_windows_cmd_shim(resolved) + list(args)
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


def _parse_agy_usage_buckets(raw_json: str) -> List[Dict[str, Any]]:
    """解析 `agy usage --json` 官方输出，提取 5 小时与每周剩余额度百分比。"""
    try:
        start = raw_json.find("{")
        if start < 0:
            return []
        data = json.loads(raw_json[start:])
        groups = ((data.get("command") or {}).get("data") or {}).get("groups") or []
        buckets_out: List[Dict[str, Any]] = []
        for grp in groups:
            for b in grp.get("buckets") or []:
                frac = b.get("remaining_fraction")
                if not isinstance(frac, (int, float)):
                    continue
                window = str(b.get("window") or "").lower()
                label = "5h 额度" if "5h" in window else ("周额度" if "week" in window else str(b.get("name") or window))
                buckets_out.append({
                    "id": str(b.get("id") or window),
                    "window": window,
                    "label": label,
                    "remaining_percent": max(0, min(100, round(float(frac) * 100))),
                    "reset_time": str(b.get("reset_time") or ""),
                })
        return buckets_out[:4]
    except Exception:
        return []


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
        snap = _PROBE_CACHE.get(key)
        if snap is not None and buckets:
            snap.quota_buckets = buckets
            snap.quota_updated_at = time.time()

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
        raw_status = await _run_readonly_cli("codex", ("login", "status"), timeout_sec=5.0)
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
    resolved = shutil.which(cmd)
    if not resolved:
        return None
    argv = unwrap_windows_cmd_shim(resolved) + list(args)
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
) -> EngineProbeSnapshot:
    """同步轻量检查：只查 PATH 安装状态 + 返回已缓存的探测结果，绝不起子进程。"""
    key = _probe_key(spec.id, account_id)
    cached = _PROBE_CACHE.get(key)
    argv, resolved, fallback = resolve_engine_argv(spec, account_id=key[1])
    installed = bool(argv)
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

    def on_connect(self, conn: Any) -> None:  # noqa: ARG002
        pass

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

    async def ext_notification(self, *args: Any, **kwargs: Any) -> None:  # noqa: ARG002
        pass


def _parse_semver_tuple(version: Optional[str]) -> Optional[Tuple[int, int, int]]:
    if not version:
        return None
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", str(version))
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def _detect_steering_capability(init_resp: Any, engine_id: Optional[str] = None) -> bool:
    """检测引擎是否支持执行中途实时插话引导（Live Steering）。"""
    caps = getattr(init_resp, "agent_capabilities", None)
    for holder in (init_resp, caps):
        meta = getattr(holder, "field_meta", None) or getattr(holder, "_meta", None)
        if isinstance(meta, dict):
            steering = meta.get("steering")
            if isinstance(steering, dict) and steering.get("supported") is True:
                return True
            if steering is True:
                return True

    # Antigravity `agy acp` >= 1.5.0 原生支持运行中再次发送 session/prompt 进行实时插话引导
    if engine_id == "antigravity":
        agent_info = getattr(init_resp, "agent_info", None)
        ver = _parse_semver_tuple(getattr(agent_info, "version", None))
        if ver is not None and ver >= (1, 5, 0):
            return True
    return False


def parse_capabilities_summary(init_resp: Any, *, engine_id: Optional[str] = None) -> Dict[str, Any]:
    caps = getattr(init_resp, "agent_capabilities", None)
    sess_caps = getattr(caps, "session_capabilities", None) if caps else None
    prompt_caps = getattr(caps, "prompt_capabilities", None) if caps else None
    return {
        "load_session": bool(getattr(caps, "load_session", False)) if caps else False,
        "resume_session": getattr(sess_caps, "resume", None) is not None if sess_caps else False,
        "fork_session": getattr(sess_caps, "fork", None) is not None if sess_caps else False,
        "close_session": getattr(sess_caps, "close", None) is not None if sess_caps else False,
        "image": bool(getattr(prompt_caps, "image", False)) if prompt_caps else False,
        "audio": bool(getattr(prompt_caps, "audio", False)) if prompt_caps else False,
        "embedded_context": bool(getattr(prompt_caps, "embedded_context", False)) if prompt_caps else False,
        "steering": _detect_steering_capability(init_resp, engine_id=engine_id),
    }


async def probe_engine(
    engine_id: str,
    *,
    account_id: Optional[str] = None,
    force_quota: bool = False,
) -> EngineProbeSnapshot:
    """对指定引擎（及指定隔离账号）做一次无提示词 ACP 握手探测，获取真实登录态与可用模型/思考选项。"""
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

    argv, resolved, using_fallback = resolve_engine_argv(
        spec,
        include_default_customizations=False,
        account_id=key[1],
    )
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
                acc_label, acc_tier, q_buckets, q_updated = await _detect_official_account_info(
                    spec,
                    sess_resp,
                    account_id=key[1],
                    force_quota=force_quota,
                )
                snap.account_label = acc_label
                snap.account_tier = acc_tier
                snap.quota_buckets = q_buckets
                snap.quota_updated_at = q_updated
            except RequestError as rerr:
                msg = str(rerr)
                if rerr.code == -32000 or "auth" in msg.lower() or "login" in msg.lower():
                    snap.auth_required = True
                    snap.auth_message = msg
                else:
                    snap.error = f"会话初始化失败 ({rerr.code}): {msg}"
    except asyncio.TimeoutError:
        snap.error = f"引擎握手超时（>{int(spec.probe_timeout_sec)}s），请确认本机终端可直接运行该 CLI。"
    except Exception as exc:  # noqa: BLE001
        logger.warning("[ACP-PROBE] engine=%s account=%s failed: %s", spec.id, key[1], exc)
        snap.error = f"{type(exc).__name__}: {exc}"

    _PROBE_CACHE[key] = snap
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
    resolved = shutil.which(cmd)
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
            "隔离账号终端会输出一条 Google 登录链接：建议在浏览器无痕窗口或对应 Chrome 配置文件中打开并授权，"
            "再将页面给出的授权码粘贴回终端按回车即可完成独立登录（不影响本机默认账号）。"
        )

    return {
        "launched": True,
        "engine_id": spec.id,
        "account_id": norm_acc,
        "command": full_display,
        "hint": hint,
    }
