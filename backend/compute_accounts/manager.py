"""算力账号管理器：负责账号持久化、凭证自动续期、多账号池轮询与状态汇报。
"""
import asyncio
import inspect
import json
import logging
import os
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from .services.base import BaseAccountAdapter
from .services.google_antigravity import (
    ANTIGRAVITY_43_MODELS,
    GoogleAntigravityAdapter,
    valid_cloudcode_project_id,
)

logger = logging.getLogger(__name__)

_QUOTA_DISK_TTL_SECONDS = 300.0
_QUOTA_BACKOFF_BASE_SECONDS = 30.0
_QUOTA_BACKOFF_MAX_SECONDS = 300.0


def _sanitize_quota_snapshot(quota: Any) -> Optional[Dict[str, Any]]:
    """剥离原始庞大响应，仅保留前端展示所需的配额快照字段。"""
    if not isinstance(quota, dict) or not quota.get("ok"):
        return None
    return {
        "ok": True,
        "cached": bool(quota.get("cached", False)),
        "fetched_at": quota.get("fetched_at"),
        "gemini": quota.get("gemini") if isinstance(quota.get("gemini"), dict) else {},
        "claude": quota.get("claude") if isinstance(quota.get("claude"), dict) else {},
        "groups": quota.get("groups") if isinstance(quota.get("groups"), list) else [],
    }


def _clear_account_error_state(acc: Dict[str, Any]) -> None:
    acc.pop("auth_error", None)
    acc.pop("auth_error_code", None)
    acc.pop("auth_validation_url", None)
    acc["quota_consecutive_errors"] = 0
    acc["quota_backoff_until"] = 0


def _is_invalid_grant_error(err: Exception) -> bool:
    msg = str(err).lower()
    return any(
        marker in msg
        for marker in (
            "invalid_grant",
            "refresh_token_reused",
            "refresh_token_invalidated",
            "refresh_token_expired",
            "token_revoked",
            "token has been expired or revoked",
            "revoked",
        )
    )


async def _call_fetch_quota(
    adapter: Any,
    *,
    access_token: str,
    project_id: Optional[str],
    force_refresh: bool,
    account_id: Optional[str],
) -> Dict[str, Any]:
    """兼容仅接受 3 参数的旧测试桩与支持 account_id 的新适配器。"""
    fn = adapter.fetch_user_quota_summary
    try:
        params = inspect.signature(fn).parameters
        accepts_acct = "account_id" in params or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
    except (ValueError, TypeError):
        accepts_acct = False

    if accepts_acct:
        return await fn(
            access_token=access_token,
            project_id=project_id,
            force_refresh=force_refresh,
            account_id=account_id,
        )
    return await fn(
        access_token=access_token,
        project_id=project_id,
        force_refresh=force_refresh,
    )

def _get_store_file() -> Path:
    try:
        from backend.paths import data_dir
        return data_dir() / "compute_accounts.json"
    except Exception:
        pass
    base = os.getenv("LIURUYAN_DATA_DIR")
    if base:
        return Path(base.strip()) / "compute_accounts.json"
    return Path("memory") / "compute_accounts.json"


ACCOUNTS_STORE_FILE = _get_store_file()


class ComputeAccountsManager:
    """算力账号全局管理单例"""

    _instance: Optional["ComputeAccountsManager"] = None

    def __init__(self):
        self._adapters: Dict[str, BaseAccountAdapter] = {
            "google": GoogleAntigravityAdapter(),
        }
        self._accounts: Dict[str, List[Dict[str, Any]]] = {
            "google": [],
            "grok": [],
            "codex": [],
        }
        self._active_index: Dict[str, int] = {
            "google": 0,
            "grok": 0,
            "codex": 0,
        }
        # [Optional Plugin: WorkBuddy]
        try:
            from .services.workbuddy_plugin import register_workbuddy_adapters
            register_workbuddy_adapters(self)
        except ImportError:
            pass
        # [Optional Plugin: Raccoon]
        try:
            from .services.raccoon_plugin import register_raccoon_adapters
            register_raccoon_adapters(self)
        except ImportError:
            pass
        # [Optional Plugin: Devin]
        try:
            from .services.devin_plugin import register_devin_adapters
            register_devin_adapters(self)
        except ImportError:
            pass
        # [Optional Plugin: Trae]
        try:
            from .services.trae_plugin import register_trae_adapters
            register_trae_adapters(self)
        except ImportError:
            pass
        # [Optional Plugin: Qoder]
        try:
            from .services.qoder_plugin import register_qoder_adapters
            register_qoder_adapters(self)
        except ImportError:
            pass
        # [Optional Plugin: Codex]
        try:
            from .services.codex_plugin import register_codex_adapters
            register_codex_adapters(self)
        except ImportError:
            pass
        self._enabled_models: Dict[str, Optional[List[str]]] = {}
        self._synced_models: Dict[str, List[Dict[str, Any]]] = {}
        self._plugin_settings: Dict[str, Dict[str, Any]] = {}
        self._refresh_locks: Dict[str, asyncio.Lock] = {}
        self._store_mtime_ns: Optional[int] = None
        self._load(force=True)

    @classmethod
    def get_instance(cls) -> "ComputeAccountsManager":
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    def _load(self, *, force: bool = False) -> None:
        """从磁盘加载保存的账号（仅当文件被外部修改或强制加载时重读，避免并发 await 覆盖内存态）"""
        last_mtime = getattr(self, "_store_mtime_ns", None)
        if not force and last_mtime is not None:
            try:
                if ACCOUNTS_STORE_FILE.exists():
                    if ACCOUNTS_STORE_FILE.stat().st_mtime_ns == last_mtime:
                        return
            except Exception:
                pass

        candidate_paths = [
            ACCOUNTS_STORE_FILE,
            Path.home() / ".liuruyan-dev" / "compute_accounts.json",
            Path.home() / ".liuruyan" / "compute_accounts.json",
            Path("memory") / "compute_accounts.json",
        ]
        loaded = False
        loaded_path: Optional[Path] = None
        for p in candidate_paths:
            try:
                if p.exists() and p.is_file():
                    with open(p, "r", encoding="utf-8") as f:
                        data = json.load(f)
                    if isinstance(data, dict):
                        has_accs = any(len(data.get(k, [])) > 0 for k in self._accounts)
                        if has_accs or not loaded:
                            for k in self._accounts:
                                self._accounts[k] = data.get(k, [])
                            enabled_map = data.get("enabled_models")
                            if isinstance(enabled_map, dict):
                                self._enabled_models = {
                                    k: list(v) if isinstance(v, list) else None
                                    for k, v in enabled_map.items()
                                }
                            synced_map = data.get("synced_models")
                            if isinstance(synced_map, dict):
                                self._synced_models = {
                                    k: list(v) if isinstance(v, list) else []
                                    for k, v in synced_map.items()
                                }
                            plugin_map = data.get("plugin_settings")
                            if isinstance(plugin_map, dict):
                                self._plugin_settings = {
                                    k: dict(v) for k, v in plugin_map.items() if isinstance(v, dict)
                                }
                            loaded = True
                            loaded_path = p
                            if has_accs:
                                break
            except Exception as e:
                logger.debug("[ComputeAccounts] 尝试从 %s 加载失败: %s", p, e)

        if loaded_path is not None:
            try:
                self._store_mtime_ns = loaded_path.stat().st_mtime_ns
            except Exception:
                pass

        logger.info(
            "[ComputeAccounts] 已从磁盘加载账号: Google=%s, Grok=%s, Codex=%s, 配置模型=%s, 同步模型=%s",
            len(self._accounts.get("google", [])),
            len(self._accounts.get("grok", [])),
            len(self._accounts.get("codex", [])),
            list(self._enabled_models.keys()),
            {k: len(v) for k, v in self._synced_models.items()},
        )

    def _save(self) -> None:
        """原子持久化保存至受控用户数据目录（禁止写入工作区相对路径 memory/ 造成凭据泄漏）。"""
        payload = dict(self._accounts)
        payload["enabled_models"] = self._enabled_models
        payload["synced_models"] = self._synced_models
        if getattr(self, "_plugin_settings", None):
            payload["plugin_settings"] = self._plugin_settings
        target_path = ACCOUNTS_STORE_FILE
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(payload, f, ensure_ascii=False, indent=2)
            if os.name != "nt":
                try:
                    os.chmod(tmp_path, 0o600)
                except OSError:
                    pass
            tmp_path.replace(target_path)
            if os.name != "nt":
                try:
                    os.chmod(target_path, 0o600)
                except OSError:
                    pass
            self._store_mtime_ns = target_path.stat().st_mtime_ns
        except Exception as e:
            logger.error("[ComputeAccounts] 保存账号数据至 %s 异常: %s", target_path, e)

    def get_enabled_models(self, provider_id: str) -> Optional[List[str]]:
        """获取该提供商配置的显示模型列表（None 表示全部开启）"""
        return self._enabled_models.get(provider_id)

    def set_enabled_models(self, provider_id: str, models: Optional[List[str]]) -> None:
        """设置该提供商配置的显示模型列表并持久化"""
        if models is None:
            self._enabled_models.pop(provider_id, None)
        else:
            self._enabled_models[provider_id] = list(models)
        self._save()

    def get_plugin_settings(self, plugin_id: str) -> Dict[str, Any]:
        """获取指定插件的持久化配置字典（仅返回浅拷贝）。"""
        store = getattr(self, "_plugin_settings", None)
        if not isinstance(store, dict):
            return {}
        val = store.get(plugin_id)
        return dict(val) if isinstance(val, dict) else {}

    def update_plugin_settings(self, plugin_id: str, patch: Dict[str, Any]) -> Dict[str, Any]:
        """增量更新并持久化指定插件配置。"""
        if not isinstance(getattr(self, "_plugin_settings", None), dict):
            self._plugin_settings = {}
        current = dict(self._plugin_settings.get(plugin_id) or {})
        current.update(patch)
        self._plugin_settings[plugin_id] = current
        self._save()
        return dict(current)

    def get_synced_models(self, provider_id: str) -> Optional[List[Dict[str, Any]]]:
        """获取已从云端同步的模型列表"""
        return self._synced_models.get(provider_id)

    def set_synced_models(self, provider_id: str, models: List[Dict[str, Any]]) -> None:
        """保存已同步的云端模型列表并持久化"""
        self._synced_models[provider_id] = list(models)
        self._save()

    def get_active_models(self, provider_id: str) -> List[Dict[str, Any]]:
        """获取当前生效的模型清单（优先使用同步的云端 Recommended 列表，兜底用本地静态清单）"""
        synced = self._synced_models.get(provider_id)
        if synced and len(synced) > 0:
            if provider_id == "google":
                synced_ids = {m.get("id") for m in synced}
                missing = [m for m in ANTIGRAVITY_43_MODELS if m["id"] not in synced_ids]
                if missing:
                    return missing + synced
            return synced
        if provider_id == "google":
            return ANTIGRAVITY_43_MODELS
        # [Optional Plugin: WorkBuddy]
        try:
            from .services.workbuddy_plugin import get_workbuddy_default_models
            wb_models = get_workbuddy_default_models(provider_id)
            if wb_models:
                return wb_models
        except ImportError:
            pass
        # [Optional Plugin: Raccoon]
        try:
            from .services.raccoon_plugin import get_raccoon_default_models
            raccoon_models = get_raccoon_default_models(provider_id)
            if raccoon_models:
                return raccoon_models
        except ImportError:
            pass
        # [Optional Plugin: Devin]
        try:
            from .services.devin_plugin import get_devin_default_models
            devin_models = get_devin_default_models(provider_id)
            if devin_models:
                return devin_models
        except ImportError:
            pass
        # [Optional Plugin: Trae]
        try:
            from .services.trae_plugin import get_trae_default_models
            trae_models = get_trae_default_models(provider_id)
            if trae_models:
                return trae_models
        except ImportError:
            pass
        # [Optional Plugin: Qoder]
        try:
            from .services.qoder_plugin import get_qoder_default_models
            qoder_models = get_qoder_default_models(provider_id)
            if qoder_models:
                return qoder_models
        except ImportError:
            pass
        # [Optional Plugin: Codex]
        try:
            from .services.codex_plugin import get_codex_default_models
            codex_models = get_codex_default_models(provider_id)
            if codex_models:
                return codex_models
        except ImportError:
            pass
        return []

    def get_adapter(self, provider_id: str) -> Optional[BaseAccountAdapter]:
        return self._adapters.get(provider_id)

    def get_refresh_lock(self, provider_id: str, account_key: str) -> asyncio.Lock:
        """按账号维度提供异步刷新锁，避免并发请求重复消费单次 refresh_token。"""
        locks = getattr(self, "_refresh_locks", None)
        if locks is None:
            locks = {}
            self._refresh_locks = locks
        key = f"{provider_id}:{account_key}"
        lock = locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            locks[key] = lock
        return lock

    def get_overview(self) -> List[Dict[str, Any]]:
        """获取全平台卡片概览（匹配 Cursor 助手界面布局）"""
        self._load()
        google_adapter = self.get_adapter("google")
        google_accounts = self._accounts.get("google", [])
        active_google_models = self.get_active_models("google")
        google_model_count = len(active_google_models) if google_adapter else 0

        grok_accounts = self._accounts.get("grok", [])

        channels = [
            {
                "id": "grok",
                "display_name": "Grok",
                "sub_title": "xAI Grok",
                "author": "",
                "status": "configured" if grok_accounts else "unconfigured",
                "account_count": len(grok_accounts),
                "model_count": len(grok_accounts) * 4,
                "icon": "grok",
                "can_add": True,
            },
            {
                "id": "google",
                "display_name": "Google",
                "sub_title": "Google Antigravity",
                "author": "",
                "status": "configured" if google_accounts else "unconfigured",
                "account_count": len(google_accounts),
                "model_count": google_model_count if google_accounts else 0,
                "icon": "google",
                "can_add": True,
            },
        ]
        # [Optional Plugin: Codex]
        try:
            from .services.codex_plugin import get_codex_overview_entries
            channels.extend(get_codex_overview_entries(self))
        except ImportError:
            pass
        # [Optional Plugin: WorkBuddy]
        try:
            from .services.workbuddy_plugin import get_workbuddy_overview_entries
            channels.extend(get_workbuddy_overview_entries(self))
        except ImportError:
            pass
        # [Optional Plugin: Raccoon]
        try:
            from .services.raccoon_plugin import get_raccoon_overview_entries
            channels.extend(get_raccoon_overview_entries(self))
        except ImportError:
            pass
        # [Optional Plugin: Devin]
        try:
            from .services.devin_plugin import get_devin_overview_entries
            channels.extend(get_devin_overview_entries(self))
        except ImportError:
            pass
        # [Optional Plugin: Trae]
        try:
            from .services.trae_plugin import get_trae_overview_entries
            channels.extend(get_trae_overview_entries(self))
        except ImportError:
            pass
        # [Optional Plugin: Qoder]
        try:
            from .services.qoder_plugin import get_qoder_overview_entries
            channels.extend(get_qoder_overview_entries(self))
        except ImportError:
            pass
        return channels

    def list_accounts(self, provider_id: str) -> List[Dict[str, Any]]:
        """列出指定提供商的脱敏账号列表"""
        self._load()
        accs = self._accounts.get(provider_id, [])
        now = time.time()
        result = []
        for a in accs:
            expires_at = a.get("expires_at", 0)
            cooling_until = a.get("cooling_until", 0)
            status = "active"
            if cooling_until > now:
                status = "cooling"
            elif expires_at and expires_at < now and not a.get("refresh_token"):
                status = "expired"

            result.append({
                "id": a.get("id"),
                "email": a.get("email"),
                "name": a.get("name"),
                "picture": a.get("picture"),
                "status": status,
                "enabled": a.get("enabled", True),
                "disabled_reason": a.get("disabled_reason"),
                "auth_error": a.get("auth_error"),
                "auth_error_code": a.get("auth_error_code"),
                "auth_validation_url": a.get("auth_validation_url"),
                "created_at": a.get("created_at"),
                "has_refresh_token": bool(a.get("refresh_token")),
                "auth_type": a.get("auth_type"),
                "domain": a.get("domain"),
                "quota": _sanitize_quota_snapshot(a.get("quota")),
                "quota_fetched_at": a.get("quota_fetched_at"),
            })
        return result

    def add_or_update_account(self, provider_id: str, account_info: Dict[str, Any]) -> Dict[str, Any]:
        """添加或更新账号凭据"""
        if provider_id not in self._accounts:
            self._accounts[provider_id] = []

        acc_id = account_info.get("id") or str(int(time.time() * 1000))
        account_info["id"] = acc_id
        account_info["created_at"] = account_info.get("created_at") or int(time.time())
        if "project_id" in account_info:
            account_info["project_id"] = valid_cloudcode_project_id(account_info.get("project_id"))

        # 检查是否已存在（按 email 或 id 去重更新）
        email = account_info.get("email")
        existing_idx = -1
        for idx, item in enumerate(self._accounts[provider_id]):
            if (email and item.get("email") == email) or (item.get("id") == acc_id):
                existing_idx = idx
                break

        if existing_idx >= 0:
            existing = self._accounts[provider_id][existing_idx]
            prev_valid_pid = valid_cloudcode_project_id(existing.get("project_id"))
            existing.update(account_info)
            if not valid_cloudcode_project_id(existing.get("project_id")):
                existing["project_id"] = prev_valid_pid
            existing.setdefault("enabled", True)
            if account_info.get("access_token"):
                existing["enabled"] = True
                existing["cooling_until"] = 0
                existing.pop("disabled_reason", None)
                _clear_account_error_state(existing)
        else:
            account_info.setdefault("enabled", True)
            _clear_account_error_state(account_info)
            self._accounts[provider_id].append(account_info)

        self._save()
        logger.info("[ComputeAccounts] 成功保存 %s 账号: %s", provider_id, email or acc_id)
        return account_info

    def delete_account(self, provider_id: str, account_id: str) -> bool:
        """删除指定账号"""
        if provider_id not in self._accounts:
            return False
        before_len = len(self._accounts[provider_id])
        self._accounts[provider_id] = [
            a for a in self._accounts[provider_id] if a.get("id") != account_id and a.get("email") != account_id
        ]
        if len(self._accounts[provider_id]) < before_len:
            self._save()
            logger.info("[ComputeAccounts] 已删除 %s 账号: %s", provider_id, account_id)
            return True
        return False

    def set_primary_account(self, provider_id: str, account_id: str) -> bool:
        """将指定账号置为主力调度节点（移动到首位）"""
        if provider_id not in self._accounts:
            return False
        accs = self._accounts[provider_id]
        target_idx = -1
        for idx, a in enumerate(accs):
            if a.get("id") == account_id or a.get("email") == account_id:
                target_idx = idx
                break
        if target_idx > 0:
            target = accs.pop(target_idx)
            accs.insert(0, target)
            self._active_index[provider_id] = 0
            self._save()
            logger.info("[ComputeAccounts] 已将账号 %s 置为 %s 主力调度", account_id, provider_id)
            return True
        return target_idx == 0

    def toggle_account_enabled(self, provider_id: str, account_id: str, enabled: Optional[bool] = None) -> bool:
        """切换账号的入池状态（enabled）"""
        if provider_id not in self._accounts:
            return False
        for acc in self._accounts[provider_id]:
            if acc.get("id") == account_id or acc.get("email") == account_id:
                if enabled is None:
                    acc["enabled"] = not acc.get("enabled", True)
                else:
                    acc["enabled"] = bool(enabled)
                if acc["enabled"]:
                    acc["cooling_until"] = 0
                    acc.pop("disabled_reason", None)
                    _clear_account_error_state(acc)
                self._save()
                logger.info("[ComputeAccounts] 账号 %s 入池状态已更新为: %s", account_id, acc["enabled"])
                return acc["enabled"]
        return False

    async def get_valid_access_token(
        self,
        provider_id: str,
        *,
        exclude_tokens: Optional[Set[str]] = None,
    ) -> Optional[str]:
        """获取当前轮到并有效的 Access Token，必要时自动刷新"""
        accs = self._accounts.get(provider_id, [])
        if not accs:
            return None

        adapter = self.get_adapter(provider_id)
        if not adapter:
            return None

        now = time.time()
        start_idx = self._active_index.get(provider_id, 0)
        n = len(accs)
        excluded = exclude_tokens or set()
        # 可用（未禁用）账号数：冷却跳过逻辑必须以此为准，否则唯一可用账号
        # 被冷却锁住时会误判为"无可用账号"（bug: n 包含了禁用账号）
        enabled_count = sum(1 for a in accs if a.get("enabled", True))
        if enabled_count == 0:
            return None

        # 两轮扫描：第一轮避开冷却中的账号；若全部冷却，第二轮放宽限制兜底
        # （拿冷却中的账号试一次，总比直接报"无可用账号"强）
        for allow_cooling in (False, True):
            for i in range(n):
                curr_idx = (start_idx + i) % n
                acc = accs[curr_idx]
                # 避开未入池（禁用）的账号
                if acc.get("enabled", True) is False:
                    continue
                if acc.get("access_token") and acc.get("access_token") in excluded:
                    continue
                # 避开冷却中（如 429 熔断）的账号（仅当池内还有其他可用账号时才跳过）
                if not allow_cooling and enabled_count > 1 and acc.get("cooling_until", 0) > now:
                    continue

                access_token = acc.get("access_token")
                expires_at = acc.get("expires_at", 0)
                refresh_token = acc.get("refresh_token")

                # 提前 60 秒自动刷新；若 refresh_token 自身临近到期（如 Trae refresh_expires_at），也提前尝试续签
                refresh_exp = float(acc.get("refresh_expires_at") or 0)
                refresh_lead = float(acc.get("refresh_lead") or 86400)
                due_access = bool(expires_at and (expires_at - now < 60))
                due_refresh = bool(
                    refresh_exp
                    and not acc.get("refresh_end_settled")
                    and (refresh_exp - now < refresh_lead)
                )
                if (due_access or due_refresh) and refresh_token and acc.get("auth_error_code") != "RT_EXPIRED":
                    lock_key = str(acc.get("id") or acc.get("email") or curr_idx)
                    async with self.get_refresh_lock(provider_id, lock_key):
                        now_inner = time.time()
                        access_token = acc.get("access_token")
                        expires_at = acc.get("expires_at", 0)
                        refresh_token = acc.get("refresh_token")
                        refresh_exp = float(acc.get("refresh_expires_at") or 0)
                        refresh_lead = float(acc.get("refresh_lead") or 86400)
                        due_access_inner = bool(expires_at and (expires_at - now_inner < 60))
                        due_refresh_inner = bool(
                            refresh_exp
                            and not acc.get("refresh_end_settled")
                            and (refresh_exp - now_inner < refresh_lead)
                        )
                        if (due_access_inner or due_refresh_inner) and refresh_token and acc.get("auth_error_code") != "RT_EXPIRED":
                            try:
                                logger.info("[ComputeAccounts] Token 即将过期，自动调用 refresh_token: %s", acc.get("email"))
                                refreshed = await adapter.refresh_access_token(refresh_token)
                                acc["access_token"] = refreshed.get("access_token", access_token)
                                acc["expires_at"] = refreshed.get("expires_at", now_inner + 3600)
                                if refreshed.get("refresh_token"):
                                    acc["refresh_token"] = refreshed.get("refresh_token")
                                if refreshed.get("id_token"):
                                    acc["id_token"] = refreshed.get("id_token")
                                acc.pop("auth_error", None)
                                acc.pop("auth_error_code", None)
                                self._save()
                                access_token = acc["access_token"]
                            except Exception as e:
                                logger.warning("[ComputeAccounts] 自动刷新 Token 失败: %s", e)
                                if _is_invalid_grant_error(e):
                                    acc["auth_error_code"] = "RT_EXPIRED"
                                    acc["auth_error"] = "Refresh Token 已失效或被撤销，请重新授权"
                                    self._save()
                                    continue
                                if not due_access_inner and expires_at and expires_at > now_inner:
                                    # 仅因 refresh_expires_at 提前续签失败且现有 JWT 仍有效时，继续复用现有 JWT
                                    acc["refresh_end_settled"] = True
                                    self._save()
                                else:
                                    continue

                if access_token and access_token not in excluded:
                    self._active_index[provider_id] = curr_idx
                    return access_token

        return None

    def _find_target_account_idx(self, provider_id: str, failed_token: Optional[str] = None) -> int:
        accs = self._accounts.get(provider_id, [])
        if failed_token:
            for idx, a in enumerate(accs):
                if a.get("access_token") == failed_token:
                    return idx
        curr_idx = self._active_index.get(provider_id, 0)
        if 0 <= curr_idx < len(accs):
            return curr_idx
        return -1

    def mark_cooling(
        self,
        provider_id: str,
        cooldown_seconds: int = 300,
        *,
        failed_token: Optional[str] = None,
        force: bool = False,
    ) -> None:
        """遭遇 429/鉴权失败时，将指定（或当前）账号标记冷却，并顺延至下一账号"""
        accs = self._accounts.get(provider_id, [])
        # 以"可用（未禁用）账号数"为准：常规短暂 429 在单账号时不写入冷却锁定；
        # 但风控类长休眠（force=True，如小浣熊 200109）仍记录冷却供界面提示。
        if not force and sum(1 for a in accs if a.get("enabled", True)) <= 1:
            return
        target_idx = self._find_target_account_idx(provider_id, failed_token=failed_token)
        if 0 <= target_idx < len(accs):
            accs[target_idx]["cooling_until"] = time.time() + cooldown_seconds
            logger.warning(
                "[ComputeAccounts] 账号 %s 进入冷却 %s 秒，自动切至下一账号",
                accs[target_idx].get("email"),
                cooldown_seconds,
            )
            if self._active_index.get(provider_id, 0) == target_idx:
                self._active_index[provider_id] = (target_idx + 1) % len(accs)
            self._save()

    def disable_account_by_token(
        self,
        provider_id: str,
        failed_token: str,
        *,
        reason: str = "TOS_VIOLATION",
    ) -> bool:
        """账号遭平台永久停用（如 TOS_VIOLATION）时，持久化暂停调度该账号，避免后续反复撞风控"""
        accs = self._accounts.get(provider_id, [])
        target_idx = self._find_target_account_idx(provider_id, failed_token=failed_token)
        if 0 <= target_idx < len(accs):
            accs[target_idx]["enabled"] = False
            accs[target_idx]["disabled_reason"] = reason
            logger.warning(
                "[ComputeAccounts] 账号 %s 因 %s 已被自动暂停调度（不会再重复重试）",
                accs[target_idx].get("email"),
                reason,
            )
            if accs:
                self._active_index[provider_id] = (target_idx + 1) % len(accs)
            self._save()
            return True
        return False

    def record_auth_error_by_token(
        self,
        provider_id: str,
        failed_token: str,
        *,
        error_code: str,
        error_message: str,
        validation_url: str = "",
    ) -> bool:
        """在对话调用遭遇 VALIDATION_REQUIRED 等鉴权异常时，把错误与验证链接落盘到对应账号卡片。"""
        accs = self._accounts.get(provider_id, [])
        target_idx = self._find_target_account_idx(provider_id, failed_token=failed_token)
        if 0 <= target_idx < len(accs):
            acc = accs[target_idx]
            acc["auth_error_code"] = error_code
            acc["auth_error"] = error_message
            if validation_url:
                acc["auth_validation_url"] = validation_url
            self._save()
            return True
        return False

    def _resolve_live_account(
        self,
        provider_id: str,
        target_id: Optional[str],
        fallback_acc: Dict[str, Any],
    ) -> Dict[str, Any]:
        """在异步网络 I/O 返回后重新定位内存中的实时账号对象，防止并发 _load() 导致写入孤儿字典。"""
        accs = self._accounts.get(provider_id, [])
        if target_id:
            for a in accs:
                if a.get("id") == target_id:
                    return a
        return fallback_acc

    def _record_quota_error(
        self,
        target_acc: Dict[str, Any],
        err_res: Dict[str, Any],
        now: float,
    ) -> int:
        """按错误类型落盘状态（TOS_VIOLATION 永久禁用；限流/异常执行指数退避）。"""
        code = str(err_res.get("error_code") or "API_ERROR")
        target_acc["auth_error_code"] = code
        target_acc["auth_error"] = err_res.get("error") or "获取配额失败"
        if err_res.get("validation_url"):
            target_acc["auth_validation_url"] = err_res["validation_url"]

        if code == "TOS_VIOLATION":
            target_acc["enabled"] = False
            target_acc["disabled_reason"] = "TOS_VIOLATION"
            target_acc["quota_backoff_until"] = 0
            self._save()
            return 0

        if code == "VALIDATION_REQUIRED":
            backoff = 30
        elif code == "SUBSCRIPTION_REQUIRED":
            backoff = 300
        else:
            errs = int(target_acc.get("quota_consecutive_errors") or 0) + 1
            target_acc["quota_consecutive_errors"] = errs
            backoff = int(min(_QUOTA_BACKOFF_MAX_SECONDS, _QUOTA_BACKOFF_BASE_SECONDS * (2 ** min(errs - 1, 4))))

        target_acc["quota_backoff_until"] = now + backoff
        self._save()
        return backoff

    async def get_account_quota(
        self,
        provider_id: str,
        account_id: Optional[str] = None,
        force_refresh: bool = False,
    ) -> Dict[str, Any]:
        """获取指定账号（或当前首选账号）的实时配额（严禁探测禁用/风控号 + 持久化缓存 + 指数退避）"""
        self._load()
        adapter = self.get_adapter(provider_id)
        if not adapter or not hasattr(adapter, "fetch_user_quota_summary"):
            return {"ok": False, "error": "该提供商不支持配额统计"}

        accounts = self._accounts.get(provider_id, [])
        if not accounts:
            return {"ok": False, "error": "暂无已登录账号"}

        target_acc = None
        if account_id:
            for a in accounts:
                if a.get("id") == account_id:
                    target_acc = a
                    break
        if not target_acc:
            target_acc = accounts[0]

        now = time.time()
        persisted_quota = _sanitize_quota_snapshot(target_acc.get("quota"))

        # 1. 严禁探测已停用 / TOS_VIOLATION 封禁账号，防止无意义刷新 Token 触发连坐风控
        if target_acc.get("enabled", True) is False:
            reason = str(target_acc.get("disabled_reason") or "ACCOUNT_DISABLED")
            msg = (
                "该账号已因 TOS_VIOLATION 停用，已拦截配额查询以防风控"
                if reason == "TOS_VIOLATION"
                else "该账号已暂停调度，已跳过配额查询与 Token 刷新（重新启用后可查询）"
            )
            return {
                "ok": False,
                "skipped": True,
                "error_code": reason,
                "error": msg,
                **({"quota": persisted_quota} if persisted_quota else {}),
            }

        # 2. 若本地已有未超过 300s 的磁盘持久化快照且未强制刷新，直接返回（重启后端不穿透）
        if persisted_quota:
            fetched_at = float(persisted_quota.get("fetched_at") or target_acc.get("quota_fetched_at") or 0)
            if not force_refresh and fetched_at > 0 and 0 <= now - fetched_at < _QUOTA_DISK_TTL_SECONDS:
                return {**persisted_quota, "ok": True, "cached": True}
            # 强刷最小 5s 间隔防暴击（基于磁盘时间戳，重启后端后同样生效）
            if force_refresh and fetched_at > 0 and 0 <= now - fetched_at < 5.0:
                return {**persisted_quota, "ok": True, "cached": True, "rate_limited": True}

        # 3. 已知 Refresh Token 失效的账号不再反复轰炸 oauth2/token
        if target_acc.get("auth_error_code") == "RT_EXPIRED":
            return {
                "ok": False,
                "error_code": "RT_EXPIRED",
                "error": target_acc.get("auth_error") or "Refresh Token 已失效或被撤销，请重新授权",
                **({"quota": persisted_quota} if persisted_quota else {}),
            }

        # 4. 错误指数退避冷却保护
        backoff_until = float(target_acc.get("quota_backoff_until") or 0)
        if backoff_until > now:
            rem = max(1, int(backoff_until - now))
            if persisted_quota:
                return {
                    **persisted_quota,
                    "ok": True,
                    "cached": True,
                    "rate_limited": True,
                    "backoff_seconds": rem,
                    "warning": f"配额接口冷却避让中（剩余 {rem}s），已展示最近一次缓存配额",
                }
            return {
                "ok": False,
                "rate_limited": True,
                "backoff_seconds": rem,
                "error_code": target_acc.get("auth_error_code") or "RATE_LIMITED",
                "error": f"配额查询触发冷却避让，请 {rem} 秒后再试",
            }

        token = target_acc.get("access_token")
        exp = target_acc.get("expires_at", 0)
        refresh_token = target_acc.get("refresh_token")
        refreshed_this_call = False

        if not token or (exp and now >= exp - 60):
            if not refresh_token:
                target_acc["auth_error_code"] = "MISSING_REFRESH_TOKEN"
                target_acc["auth_error"] = "账号缺少 Refresh Token，无法自动续签，请重新授权"
                self._save()
                return {
                    "ok": False,
                    "error_code": "MISSING_REFRESH_TOKEN",
                    "error": target_acc["auth_error"],
                    **({"quota": persisted_quota} if persisted_quota else {}),
                }
            try:
                new_token_data = await adapter.refresh_access_token(refresh_token)
                token = new_token_data.get("access_token")
                if token:
                    target_acc["access_token"] = token
                target_acc["expires_at"] = new_token_data.get("expires_at") or (now + new_token_data.get("expires_in", 3599))
                if new_token_data.get("refresh_token"):
                    target_acc["refresh_token"] = new_token_data["refresh_token"]
                if new_token_data.get("id_token"):
                    target_acc["id_token"] = new_token_data["id_token"]
                self._save()
                refreshed_this_call = True
            except Exception as e:
                logger.error("[ComputeAccounts] 自动刷新 Token 失败: %s", e)
                if _is_invalid_grant_error(e):
                    target_acc["auth_error_code"] = "RT_EXPIRED"
                    target_acc["auth_error"] = "Refresh Token 已失效或被撤销，请重新授权"
                    target_acc["quota_backoff_until"] = now + _QUOTA_BACKOFF_MAX_SECONDS
                    self._save()
                    return {
                        "ok": False,
                        "error_code": "RT_EXPIRED",
                        "error": target_acc["auth_error"],
                        **({"quota": persisted_quota} if persisted_quota else {}),
                    }
                backoff = self._record_quota_error(
                    target_acc,
                    {"error_code": "AT_EXPIRED", "error": f"刷新访问令牌失败: {e}"},
                    now,
                )
                return {
                    "ok": False,
                    "error_code": "AT_EXPIRED",
                    "backoff_seconds": backoff,
                    "error": f"刷新访问令牌失败: {e}",
                    **({"quota": persisted_quota} if persisted_quota else {}),
                }

        if not token:
            return {"ok": False, "error_code": "AT_EXPIRED", "error": "账号令牌已失效，请重新授权"}

        target_id = target_acc.get("id")

        # 5. 配额查询绝不主动调用高敏感 loadCodeAssist(FULL_ELIGIBILITY_CHECK)，仅使用已缓存的真实 project_id（无则传 {}）
        project_id = valid_cloudcode_project_id(target_acc.get("project_id"))

        res = await _call_fetch_quota(
            adapter,
            access_token=token,
            project_id=project_id or None,
            force_refresh=force_refresh,
            account_id=target_id,
        )

        # 若上游报 401 且本轮尚未刷新过 AT，尝试续签 1 次并重试 1 次
        if not res.get("ok") and res.get("error_code") == "AT_EXPIRED" and not refreshed_this_call and refresh_token:
            try:
                new_token_data = await adapter.refresh_access_token(refresh_token)
                new_tok = new_token_data.get("access_token")
                if new_tok:
                    token = new_tok
                    live_acc = self._resolve_live_account(provider_id, target_id, target_acc)
                    live_acc["access_token"] = new_tok
                    live_acc["expires_at"] = new_token_data.get("expires_at") or (now + new_token_data.get("expires_in", 3599))
                    if new_token_data.get("refresh_token"):
                        live_acc["refresh_token"] = new_token_data["refresh_token"]
                    if new_token_data.get("id_token"):
                        live_acc["id_token"] = new_token_data["id_token"]
                    self._save()
                    res = await _call_fetch_quota(
                        adapter,
                        access_token=token,
                        project_id=project_id or None,
                        force_refresh=force_refresh,
                        account_id=target_id,
                    )
            except Exception as e:
                logger.warning("[ComputeAccounts] 401 后补刷新 Token 失败: %s", e)

        live_acc = self._resolve_live_account(provider_id, target_id, target_acc)
        if res.get("ok"):
            if res.get("rate_limited"):
                if res.get("status_code") == 429 or res.get("error_code") == "RATE_LIMITED":
                    errs = int(live_acc.get("quota_consecutive_errors") or 0) + 1
                    live_acc["quota_consecutive_errors"] = errs
                    backoff = int(min(_QUOTA_BACKOFF_MAX_SECONDS, _QUOTA_BACKOFF_BASE_SECONDS * (2 ** min(errs - 1, 4))))
                    live_acc["quota_backoff_until"] = now + backoff
                    self._save()
                    return {**res, "backoff_seconds": backoff}
                return res

            sanitized = _sanitize_quota_snapshot(res)
            if sanitized:
                live_acc["quota"] = sanitized
                live_acc["quota_fetched_at"] = sanitized.get("fetched_at") or now
                _clear_account_error_state(live_acc)
                self._save()
                return {**sanitized, "cached": bool(res.get("cached", False))}
            return res

        backoff = self._record_quota_error(live_acc, res, now)
        out = dict(res)
        if backoff:
            out["backoff_seconds"] = backoff
        if persisted_quota and "quota" not in out:
            out["quota"] = persisted_quota
        return out

