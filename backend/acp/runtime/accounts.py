"""ACP 多账号目录隔离管理（低耦合独立模块）。

设计原则与合规边界：
1. 绝不读取、解析、复制或持久化任何 OAuth Token / Cookie / 凭据文件。
2. 默认账号（`account_id="default"`）完全复用本机官方 CLI 原生登录态，零改动。
3. 附加账号仅在 `~/.liuruyan(-dev)/acp_profiles/<engine_id>/<account_id>/.gemini` 下提供
   独立 `--gemini-dir` 目录；认证全程交由官方 `agy acp --login --gemini-dir <dir>` 终端完成。
4. Antigravity 1.5.x 在 Windows/macOS 上默认共享系统钥匙串，因此仅对**非默认附加账号**
   注入 `SSH_CONNECTION` + `AGY_ACP_FORCE_FILE_STORAGE=1` + `GEMINI_HOME`，触发官方 CLI
   在各自目录内独立保存登录态（本机实测 1.5.27 与默认账号完全隔离）。
5. 所有 Antigravity 子进程统一注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，避免后台静默自更新
   覆盖运行中的 CLI 二进制导致会话断连。
6. 严禁自动轮询/自动切号刷额度；多账号仅支持用户手动为不同工作角色绑定指定账号。
"""

from __future__ import annotations

import json
import logging
import os
import re
import shutil
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

DEFAULT_ACCOUNT_ID = "default"
DEFAULT_ACCOUNT_LABEL = "本机默认账号"

# 当前官方 CLI 支持目录隔离多账号的引擎集合
# - antigravity: `--gemini-dir <profile>/.gemini` + `GEMINI_HOME` 文件存储隔离
# - codex: 官方原生 `CODEX_HOME=<profile>/.codex` 目录隔离（完全不碰本机 ~/.codex）
MULTI_ACCOUNT_ENGINES = frozenset({"antigravity", "codex"})


@dataclass(frozen=True)
class AcpAccountProfile:
    """单个 ACP 账号档案元数据（不含任何敏感凭据）。"""

    id: str
    engine_id: str
    label: str
    is_default: bool = False
    created_at: str = ""
    profile_root: Optional[Path] = None

    @property
    def gemini_dir(self) -> Optional[Path]:
        if self.is_default or self.profile_root is None or self.engine_id != "antigravity":
            return None
        return self.profile_root / ".gemini"

    @property
    def codex_home(self) -> Optional[Path]:
        if self.is_default or self.profile_root is None or self.engine_id != "codex":
            return None
        return self.profile_root / ".codex"

    @property
    def profile_dir(self) -> Optional[Path]:
        if self.engine_id == "antigravity":
            return self.gemini_dir
        if self.engine_id == "codex":
            return self.codex_home
        return None if self.is_default else self.profile_root

    def to_public_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "engine_id": self.engine_id,
            "label": self.label,
            "is_default": self.is_default,
            "created_at": self.created_at,
            "profile_dir": str(self.profile_dir) if self.profile_dir else None,
        }


def normalize_account_id(account_id: Optional[str]) -> str:
    val = str(account_id or "").strip()
    if not val or val == DEFAULT_ACCOUNT_ID:
        return DEFAULT_ACCOUNT_ID
    return val


def engine_supports_multi_account(engine_id: str) -> bool:
    return engine_id in MULTI_ACCOUNT_ENGINES


def _read_accounts_store() -> List[Dict[str, Any]]:
    try:
        from backend.paths import acp_accounts_config_path

        path = acp_accounts_config_path()
        if not path.exists():
            return []
        raw = json.loads(path.read_text(encoding="utf-8"))
        rows = raw.get("accounts") if isinstance(raw, dict) else []
        return [r for r in (rows or []) if isinstance(r, dict)]
    except Exception as exc:  # noqa: BLE001
        logger.warning("[ACP-ACCOUNTS] read store failed: %s", exc)
        return []


def _write_accounts_store(rows: List[Dict[str, Any]]) -> None:
    from backend.paths import acp_accounts_config_path

    path = acp_accounts_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"accounts": rows}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def _safe_profile_root(engine_id: str, account_id: str) -> Path:
    from backend.paths import acp_profiles_dir

    safe_engine = re.sub(r"[^a-zA-Z0-9_-]+", "_", engine_id).strip("_") or "engine"
    safe_acc = re.sub(r"[^a-zA-Z0-9_-]+", "_", account_id).strip("_") or "account"
    return acp_profiles_dir() / safe_engine / safe_acc


def list_engine_accounts(engine_id: str) -> List[AcpAccountProfile]:
    """列出指定引擎的所有账号（始终以「本机默认账号」置顶）。"""
    profiles: List[AcpAccountProfile] = [
        AcpAccountProfile(
            id=DEFAULT_ACCOUNT_ID,
            engine_id=engine_id,
            label=DEFAULT_ACCOUNT_LABEL,
            is_default=True,
        )
    ]
    if not engine_supports_multi_account(engine_id):
        return profiles

    for row in _read_accounts_store():
        if str(row.get("engine_id") or "") != engine_id:
            continue
        acc_id = str(row.get("id") or "").strip()
        if not acc_id or acc_id == DEFAULT_ACCOUNT_ID:
            continue
        label = str(row.get("label") or acc_id).strip()
        profiles.append(
            AcpAccountProfile(
                id=acc_id,
                engine_id=engine_id,
                label=label,
                is_default=False,
                created_at=str(row.get("created_at") or ""),
                profile_root=_safe_profile_root(engine_id, acc_id),
            )
        )
    return profiles


def get_account_profile(engine_id: str, account_id: Optional[str]) -> Optional[AcpAccountProfile]:
    norm = normalize_account_id(account_id)
    for prof in list_engine_accounts(engine_id):
        if prof.id == norm:
            return prof
    return None


def resolve_effective_account_profile(engine_id: str, account_id: Optional[str]) -> AcpAccountProfile:
    """解析有效账号档案；若目标账号已被删除或不支持多账号，自动安全回落至本机默认账号。"""
    prof = get_account_profile(engine_id, account_id)
    if prof is not None:
        return prof
    return AcpAccountProfile(
        id=DEFAULT_ACCOUNT_ID,
        engine_id=engine_id,
        label=DEFAULT_ACCOUNT_LABEL,
        is_default=True,
    )


def create_account_profile(engine_id: str, label: str) -> AcpAccountProfile:
    """为支持多账号的引擎新建一个独立隔离档案目录。"""
    if not engine_supports_multi_account(engine_id):
        raise ValueError(f"引擎 `{engine_id}` 当前不支持多账号隔离")
    clean_label = str(label or "").strip()
    if not clean_label:
        raise ValueError("账号备注名称不能为空")
    if len(clean_label) > 40:
        clean_label = clean_label[:40]

    rows = _read_accounts_store()
    same_engine_labels = {
        str(r.get("label") or "").strip()
        for r in rows
        if str(r.get("engine_id") or "") == engine_id
    }
    if clean_label in same_engine_labels or clean_label == DEFAULT_ACCOUNT_LABEL:
        raise ValueError(f"已存在同名账号「{clean_label}」，请换一个区分名称")

    acc_id = f"acc_{uuid.uuid4().hex[:8]}"
    root = _safe_profile_root(engine_id, acc_id)
    if engine_id == "codex":
        (root / ".codex").mkdir(parents=True, exist_ok=True)
    else:
        (root / ".gemini").mkdir(parents=True, exist_ok=True)

    entry = {
        "id": acc_id,
        "engine_id": engine_id,
        "label": clean_label,
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    rows.append(entry)
    _write_accounts_store(rows)
    logger.info("[ACP-ACCOUNTS] created engine=%s account=%s label=%s", engine_id, acc_id, clean_label)
    return AcpAccountProfile(
        id=acc_id,
        engine_id=engine_id,
        label=clean_label,
        is_default=False,
        created_at=entry["created_at"],
        profile_root=root,
    )


def delete_account_profile(engine_id: str, account_id: str) -> bool:
    """删除指定的非默认隔离账号及其独立档案目录。"""
    norm = normalize_account_id(account_id)
    if norm == DEFAULT_ACCOUNT_ID:
        raise ValueError("本机默认账号不可删除")

    rows = _read_accounts_store()
    remaining = [
        r
        for r in rows
        if not (str(r.get("engine_id") or "") == engine_id and str(r.get("id") or "") == norm)
    ]
    if len(remaining) == len(rows):
        return False

    _write_accounts_store(remaining)
    root = _safe_profile_root(engine_id, norm)
    if root.exists():
        shutil.rmtree(root, ignore_errors=True)
    logger.info("[ACP-ACCOUNTS] deleted engine=%s account=%s", engine_id, norm)
    return True


def build_account_launch_overrides(
    engine_id: str,
    account_id: Optional[str] = None,
) -> Tuple[List[str], Dict[str, str]]:
    """返回指定引擎+账号启动 `acp` / `--login` 时应附加的 `(extra_args, extra_env)`。

    - Antigravity 默认账号：仅注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，完全沿用本机官方登录态。
    - Antigravity 隔离账号：额外传递 `--gemini-dir <root>/.gemini` 与文件存储隔离环境变量。
    - Codex 默认账号：零覆盖，完全沿用本机 `~/.codex`。
    - Codex 隔离账号：注入官方 `CODEX_HOME=<root>/.codex`，登录态与配置物理隔离，互不干扰。
    """
    if engine_id == "codex":
        prof = resolve_effective_account_profile(engine_id, account_id)
        if prof.is_default or prof.codex_home is None:
            return [], {}
        prof.codex_home.mkdir(parents=True, exist_ok=True)
        return [], {"CODEX_HOME": str(prof.codex_home)}

    if engine_id != "antigravity":
        return [], {}

    extra_env: Dict[str, str] = {
        "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
    }
    prof = resolve_effective_account_profile(engine_id, account_id)
    if prof.is_default or prof.gemini_dir is None:
        return [], extra_env

    prof.gemini_dir.mkdir(parents=True, exist_ok=True)
    gdir = str(prof.gemini_dir)
    extra_args = ["--gemini-dir", gdir]
    extra_env.update(
        {
            "GEMINI_HOME": gdir,
            "AGY_ACP_FORCE_FILE_STORAGE": "1",
            # Antigravity 1.5.x 仅在检测到 SSH 会话时将 OAuth 登录态隔离写入 GEMINI_HOME，
            # 否则会覆盖共享的 OS 钥匙串条目（Windows Credential Manager / macOS Keychain）。
            "SSH_CONNECTION": os.environ.get("SSH_CONNECTION") or "127.0.0.1 0 127.0.0.1 0",
        }
    )
    return extra_args, extra_env


def build_account_usage_env(
    engine_id: str,
    account_id: Optional[str] = None,
) -> Dict[str, str]:
    """构造 `agy usage --json` 只读配额查询的环境变量（无需读取任何凭据文件）。

    因为非默认账号把 `--gemini-dir` 设在 `<profile_root>/.gemini` 且沿用默认
    `--app-data-dir antigravity-cli`，把 `HOME` 与 `USERPROFILE` 指向 `<profile_root>`
    即可让 `agy usage --json` 原生读取对应隔离账号的额度。
    """
    if engine_id != "antigravity":
        return {}

    extra_env: Dict[str, str] = {
        "AGY_CLI_DISABLE_AUTO_UPDATE": "true",
    }
    prof = resolve_effective_account_profile(engine_id, account_id)
    if prof.is_default or prof.profile_root is None or prof.gemini_dir is None:
        return extra_env

    prof.gemini_dir.mkdir(parents=True, exist_ok=True)
    root_str = str(prof.profile_root)
    extra_env.update(
        {
            "HOME": root_str,
            "USERPROFILE": root_str,
            "GEMINI_HOME": str(prof.gemini_dir),
            "AGY_ACP_FORCE_FILE_STORAGE": "1",
            "SSH_CONNECTION": os.environ.get("SSH_CONNECTION") or "127.0.0.1 0 127.0.0.1 0",
        }
    )
    return extra_env


def get_antigravity_log_dir(account_id: Optional[str] = None) -> Optional[Path]:
    """返回指定 Antigravity 账号的官方 CLI 诊断日志目录（只读日志，不涉及任何凭据文件）。"""
    prof = resolve_effective_account_profile("antigravity", account_id)
    if prof.is_default or prof.gemini_dir is None:
        return Path.home() / ".gemini" / "antigravity-cli" / "log"
    return prof.gemini_dir / "antigravity-cli" / "log"
