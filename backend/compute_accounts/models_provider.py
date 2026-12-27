"""虚拟 Provider 注册器：在不篡改 models.json 的前提下，
将已配置的算力账号模型动态注入至柳如烟模型选择器与调度链路。
"""
import asyncio
import logging
from typing import Any, AsyncGenerator, Dict, List, Optional, Set

from .manager import ComputeAccountsManager
from .services.base import build_transport_error_chunk, format_transport_error, is_transient_transport_error
from .services.google_antigravity import ANTIGRAVITY_43_MODELS

logger = logging.getLogger(__name__)

_SCHEMA_REFRESH_ATTEMPTED: Set[str] = set()


def _is_catalog_schema_stale(provider_id: str, synced: Optional[List[Dict[str, Any]]]) -> bool:
    """判断本地已同步目录是否缺失新版元数据字段（context_windows / default_reasoning_effort）。"""
    if not synced:
        return False
    if provider_id in ("workbuddy", "workbuddy-ai"):
        has_windows = any(isinstance(m.get("context_windows"), list) and len(m["context_windows"]) >= 2 for m in synced)
        has_def_eff = any(bool(m.get("default_reasoning_effort")) for m in synced)
        return not (has_windows or has_def_eff)
    if provider_id == "codex":
        has_windows = any(isinstance(m.get("context_windows"), list) and len(m["context_windows"]) >= 2 for m in synced)
        has_def_eff = any(bool(m.get("default_reasoning_effort")) for m in synced)
        return not (has_windows and has_def_eff)
    return False


async def refresh_stale_pro_catalogs_once(timeout_s: float = 4.0) -> List[str]:
    """进程内最多自动静默升级一次旧版算力模型目录缓存，免去用户手动重新同步。"""
    mgr = ComputeAccountsManager.get_instance()
    candidates: List[str] = []
    for pid in ("workbuddy", "workbuddy-ai", "codex"):
        if pid in _SCHEMA_REFRESH_ATTEMPTED:
            continue
        if not mgr.list_accounts(pid):
            continue
        if _is_catalog_schema_stale(pid, mgr.get_synced_models(pid)):
            _SCHEMA_REFRESH_ATTEMPTED.add(pid)
            candidates.append(pid)

    if not candidates:
        return []

    async def _refresh_one(pid: str) -> Optional[str]:
        try:
            adapter = mgr.get_adapter(pid)
            if not adapter:
                return None
            token = await mgr.get_valid_access_token(pid)
            if not token:
                return None
            if hasattr(adapter, "fetch_recommended_models"):
                models = await adapter.fetch_recommended_models(token)
            elif hasattr(adapter, "list_models"):
                models = await adapter.list_models(token)
            else:
                return None
            if models:
                mgr.set_synced_models(pid, models)
                logger.info("[ComputeAccounts] 自动升级 %s 模型目录元数据 (%d 款)", pid, len(models))
                return pid
        except Exception as exc:
            logger.debug("[ComputeAccounts] 自动升级 %s 目录跳过: %s", pid, exc)
        return None

    try:
        results = await asyncio.wait_for(
            asyncio.gather(*(_refresh_one(pid) for pid in candidates)),
            timeout=timeout_s,
        )
        return [pid for pid in results if pid]
    except Exception:
        return []


def get_pro_providers() -> List[Dict[str, Any]]:
    """获取所有已激活算力账号对应的虚拟 Provider 清单"""
    mgr = ComputeAccountsManager.get_instance()
    google_accounts = mgr.list_accounts("google")
    providers = []

    if google_accounts:
        enabled_models = mgr.get_enabled_models("google")
        active_models = mgr.get_active_models("google")
        model_entries = []
        for m in active_models:
            # 若用户在插件配置中自定义了展示模型，则严格只展示所选模型
            if enabled_models is not None and m["id"] not in enabled_models:
                continue
            tags: List[str] = []
            if m.get("vision", True):
                tags.append("vision")
            if m.get("tools", True):
                tags.append("function_calling")
            mid = m["id"].lower()
            mname = m.get("name", "").lower()
            if "thinking" in mid or "thinking" in mname or "reason" in mid or "high" in mid or "hydrogen" in mid:
                tags.append("reasoning")
            if not tags:
                tags.append("chat")
            model_entries.append({
                "id": m["id"],
                "name": m["name"],
                "tags": tags,
                "icon": "⚡",
                "added_by_user": False,
                "context_length": m.get("context_window", 1048576),
                "context_length_source": "configured",
                "context_window": m.get("context_window", 1048576),
                "vision": m.get("vision", True),
                "tools": m.get("tools", True),
                "provider": "google-antigravity",
                "pricing": None,
            })

        providers.append({
            "id": "google-antigravity",
            "name": "Google Antigravity",
            "display_name": "Google Antigravity (Pro 账号池)",
            "base_url": "https://generativelanguage.googleapis.com",
            "api_key": "PRO_ACCOUNT_MANAGED",
            "api_key_prefix": "",
            "transport": "google-antigravity",
            "require_api_key": False,
            "freeze_url": True,
            "enabled": True,
            "is_aggregator": False,
            "is_builtin": True,
            "is_virtual": True,
            "is_pro": True,
            "extra_headers": {},
            "description": "Google Antigravity 算力账号池（实验性 OAuth 自动刷新）",
            "icon": "⚡",
            "homepage": "https://cloud.google.com",
            "api_key_url": "",
            "has_api_key": True,
            "models": model_entries,
        })

    # [Optional Plugin: WorkBuddy]
    try:
        from .services.workbuddy_plugin import get_workbuddy_pro_providers
        providers.extend(get_workbuddy_pro_providers(mgr))
    except ImportError:
        pass

    # [Optional Plugin: Raccoon]
    try:
        from .services.raccoon_plugin import get_raccoon_pro_providers
        providers.extend(get_raccoon_pro_providers(mgr))
    except ImportError:
        pass

    # [Optional Plugin: Devin]
    try:
        from .services.devin_plugin import get_devin_pro_providers
        providers.extend(get_devin_pro_providers(mgr))
    except ImportError:
        pass

    # [Optional Plugin: Trae]
    try:
        from .services.trae_plugin import get_trae_pro_providers
        providers.extend(get_trae_pro_providers(mgr))
    except ImportError:
        pass

    # [Optional Plugin: Qoder]
    try:
        from .services.qoder_plugin import get_qoder_pro_providers
        providers.extend(get_qoder_pro_providers(mgr))
    except ImportError:
        pass

    # [Optional Plugin: Codex]
    try:
        from .services.codex_plugin import get_codex_pro_providers
        providers.extend(get_codex_pro_providers(mgr))
    except ImportError:
        pass

    return providers


def is_pro_provider(provider_id: Optional[str]) -> bool:
    """判断是否为 Pro 算力账号虚拟通道"""
    if not provider_id:
        return False
    pid_l = provider_id.lower()
    if pid_l in ("google", "google-antigravity", "grok"):
        return True
    # [Optional Plugin: Codex]
    try:
        from .services.codex_plugin import CODEX_PROVIDER_IDS, is_codex_enabled
        if is_codex_enabled() and pid_l in CODEX_PROVIDER_IDS:
            return True
    except ImportError:
        pass
    # [Optional Plugin: WorkBuddy]
    try:
        from .services.workbuddy_plugin import WORKBUDDY_PROVIDER_IDS, is_workbuddy_enabled
        if is_workbuddy_enabled() and pid_l in WORKBUDDY_PROVIDER_IDS:
            return True
    except ImportError:
        pass
    # [Optional Plugin: Raccoon]
    try:
        from .services.raccoon_plugin import RACCOON_PROVIDER_IDS, is_raccoon_enabled
        if is_raccoon_enabled() and pid_l in RACCOON_PROVIDER_IDS:
            return True
    except ImportError:
        pass
    # [Optional Plugin: Devin]
    try:
        from .services.devin_plugin import DEVIN_PROVIDER_IDS, is_devin_enabled
        if is_devin_enabled() and pid_l in DEVIN_PROVIDER_IDS:
            return True
    except ImportError:
        pass
    # [Optional Plugin: Trae]
    try:
        from .services.trae_plugin import TRAE_PROVIDER_IDS, is_trae_enabled
        if is_trae_enabled() and pid_l in TRAE_PROVIDER_IDS:
            return True
    except ImportError:
        pass
    # [Optional Plugin: Qoder]
    try:
        from .services.qoder_plugin import QODER_PROVIDER_IDS, is_qoder_enabled
        if is_qoder_enabled() and pid_l in QODER_PROVIDER_IDS:
            return True
    except ImportError:
        pass
    return False


async def stream_pro_chat(
    provider_id: str,
    model_id: str,
    messages: List[Dict[str, Any]],
    **kwargs: Any,
) -> AsyncGenerator[Dict[str, Any], None]:
    """向 Pro 账号池发起流式调用，自动处理 Token 与 429 / 401 / 403 有限故障转移"""
    import asyncio

    mgr = ComputeAccountsManager.get_instance()
    target_provider = "google" if "google" in provider_id.lower() else provider_id

    adapter = mgr.get_adapter(target_provider)
    if not adapter:
        yield {"type": "error", "error": f"未找到提供商适配器: {provider_id}"}
        return

    tried_tokens: set[str] = set()
    total_accounts = len(mgr._accounts.get(target_provider, []))
    max_account_hops = max(1, total_accounts)
    last_error_chunk: Optional[Dict[str, Any]] = None

    for _hop in range(max_account_hops):
        access_token = await mgr.get_valid_access_token(target_provider, exclude_tokens=tried_tokens)
        if not access_token:
            break
        tried_tokens.add(access_token)

        emitted_output = False
        failover_triggered = False
        try:
            async for chunk in adapter.stream_chat(model_id, messages, access_token=access_token, **kwargs):
                if chunk.get("type") == "error":
                    err_txt = str(chunk.get("error") or "")
                    status_code = chunk.get("status_code")
                    err_code = str(chunk.get("error_code") or "")
                    is_tos = (
                        err_code == "TOS_VIOLATION"
                        or "TOS_VIOLATION" in err_txt
                        or "terms of service" in err_txt.lower()
                    )
                    is_auth = (
                        status_code in (401, 403)
                        or "HTTP 401" in err_txt
                        or "HTTP 403" in err_txt
                        or "认证失效" in err_txt
                        or "权限不足" in err_txt
                    )
                    is_429 = status_code == 429 or "429" in err_txt

                    if not emitted_output:
                        if is_tos:
                            # 平台已停用该账号：立刻写盘禁用，后续绝不再拿此号撞风控，仅切未试过的健康账号
                            mgr.disable_account_by_token(target_provider, access_token, reason="TOS_VIOLATION")
                            last_error_chunk = chunk
                            failover_triggered = True
                            break
                        if err_code in ("TRAE_PLAN_RESTRICTED", "TRAE_QUEUE_TIMEOUT", "QODER_MODEL_DISABLED", "QODER_QUEUED", "CODEX_PLAN_RESTRICTED"):
                            # 仅该模型不在此账号套餐内或该通道排队拥堵，不冷却整号；若池内有其它账号则尝试切号，否则直接透出清晰提示
                            next_token = await mgr.get_valid_access_token(target_provider, exclude_tokens=tried_tokens)
                            if not next_token:
                                yield chunk
                                return
                            last_error_chunk = chunk
                            failover_triggered = True
                            break
                        if is_auth:
                            if err_code == "VALIDATION_REQUIRED" and hasattr(mgr, "record_auth_error_by_token"):
                                mgr.record_auth_error_by_token(
                                    target_provider,
                                    access_token,
                                    error_code="VALIDATION_REQUIRED",
                                    error_message="Google 要求验证该账号身份，请完成账号验证后再重试",
                                    validation_url=str(chunk.get("validation_url") or ""),
                                )
                            elif err_code == "WBRestricted":
                                if hasattr(mgr, "record_auth_error_by_token"):
                                    mgr.record_auth_error_by_token(
                                        target_provider,
                                        access_token,
                                        error_code="WBRestricted",
                                        error_message=err_txt,
                                    )
                                wb_cooldown = int(chunk.get("cooldown_seconds") or 43200)
                                mgr.mark_cooling(
                                    target_provider,
                                    cooldown_seconds=wb_cooldown,
                                    failed_token=access_token,
                                    force=True,
                                )
                                next_token = await mgr.get_valid_access_token(target_provider, exclude_tokens=tried_tokens)
                                if not next_token:
                                    yield chunk
                                    return
                                last_error_chunk = chunk
                                failover_triggered = True
                                break
                            # 单账号鉴权失败：冷却并切到下一个未试过的健康账号（不在同号重试）
                            mgr.mark_cooling(target_provider, cooldown_seconds=1800, failed_token=access_token)
                            last_error_chunk = chunk
                            failover_triggered = True
                            break
                        if chunk.get("no_retry") and not is_429 and not is_auth and not is_tos:
                            yield chunk
                            return
                        if is_429:
                            cooldown = int(chunk.get("cooldown_seconds") or 300)
                            if err_code == "TRAE_REFUSED_4011" and hasattr(mgr, "record_auth_error_by_token"):
                                mgr.record_auth_error_by_token(
                                    target_provider,
                                    access_token,
                                    error_code="TRAE_REFUSED_4011",
                                    error_message=err_txt,
                                )
                            mgr.mark_cooling(
                                target_provider,
                                cooldown_seconds=cooldown,
                                failed_token=access_token,
                                force=bool(chunk.get("no_retry")),
                            )
                            next_token = await mgr.get_valid_access_token(target_provider, exclude_tokens=tried_tokens)
                            if next_token:
                                logger.info("[ComputeAccounts] 429 触发自动故障转移，切换下一账号...")
                                last_error_chunk = chunk
                                failover_triggered = True
                                break
                            if chunk.get("no_retry"):
                                yield chunk
                                return
                            # 唯一可用账号遇到 429：等 2.5s 原地退避试 1 次（仅此 1 次，绝不循环）
                            logger.info("[ComputeAccounts] 单账号遭遇 429，等待 2.5s 原地退避重试一次...")
                            await asyncio.sleep(2.5)
                            success = False
                            async for retry_chunk in adapter.stream_chat(model_id, messages, access_token=access_token, **kwargs):
                                if retry_chunk.get("type") != "error":
                                    success = True
                                    emitted_output = True
                                    yield retry_chunk
                                else:
                                    last_error_chunk = retry_chunk
                            if success:
                                return
                            yield last_error_chunk or chunk
                            return

                if chunk.get("type") in ("delta", "content", "thinking", "tool_call", "tool_calls"):
                    emitted_output = True
                yield chunk
                if chunk.get("type") == "error":
                    return
            if not failover_triggered:
                return
        except Exception as e:
            err_desc = format_transport_error(e)
            logger.error("[ComputeAccounts] 流式调用异常: %s", err_desc, exc_info=True)
            if is_transient_transport_error(e):
                yield build_transport_error_chunk("Pro 算力网络传输异常", e)
            else:
                yield {"type": "error", "error": f"Pro 算力调用异常: {err_desc}"}
            return

    if last_error_chunk is not None:
        yield last_error_chunk
    else:
        yield {"type": "error", "error": f"【Pro 算力账号】{adapter.display_name} 无可用已启用账号，请前往 [设置 → 算力账号] 添加或启用账号。"}
