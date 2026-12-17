"""Fast Context 代码探索设置路由（设置 → 辅助功能 → 代码探索）。

- GET  /settings/fast-context  获取当前 Fast Context 配置（模型模式、自定义模型、Devin凭据与状态）
- PUT  /settings/fast-context  保存配置并即时生效到运行期与环境变量
- POST /settings/fast-context/fetch-devin-token  用户手动点击获取本机 Devin 登录态
"""
from __future__ import annotations

import os
from typing import Any, Dict, Optional

from fastapi import APIRouter
from pydantic import BaseModel, Field

from backend.fast_context_config import (
    FastContextConfig,
    apply_fast_context_config_to_env,
    get_fallback_devin_token,
    load_fast_context_config,
    resolve_effective_devin_auth_source,
    save_fast_context_config,
)
from backend.search_config import (
    detect_local_devin,
    extract_local_devin_session,
    extract_local_devin_token,
)

router = APIRouter(prefix="/settings/fast-context", tags=["settings"])


def _masked(key: str) -> str:
    """脱敏展示 Token"""
    key = (key or "").strip()
    if not key:
        return ""
    if key.startswith("devin-session-token$"):
        suffix = key[-4:] if len(key) >= 28 else ""
        return f"devin-session••••••{suffix}"
    if len(key) <= 10:
        return "•" * len(key)
    return f"{key[:6]}{'•' * 6}{key[-4:]}"


def _devin_pool_info() -> Dict[str, Any]:
    try:
        from backend.compute_accounts.services.devin_plugin import get_devin_pool_summary

        return get_devin_pool_summary()
    except Exception:
        return {
            "available": False,
            "account_count": 0,
            "primary_id": "",
            "primary_label": "",
            "primary_email": "",
            "primary_auth_type": "",
            "accounts": [],
        }


def _snapshot() -> Dict[str, Any]:
    cfg = load_fast_context_config()
    raw_token = (cfg.devin_token or "").strip()
    detected = detect_local_devin()
    pool_info = _devin_pool_info()
    pool_available = bool(pool_info.get("available"))
    pool_accounts = pool_info.get("accounts") or []

    effective_auth_source = resolve_effective_devin_auth_source(cfg, pool_available=pool_available)
    selected_account_id = (cfg.devin_account_id or "").strip()
    fallback_token = get_fallback_devin_token()

    effective_ready = False
    effective_summary = "未配置可用 Devin 凭据"
    if effective_auth_source == "compute_pool":
        if selected_account_id:
            matched = next((a for a in pool_accounts if a.get("id") == selected_account_id), None)
            if matched:
                effective_ready = True
                display = matched.get("name") or matched.get("email") or selected_account_id
                effective_summary = f"算力账号池 · 指定账号：{display}"
            else:
                effective_summary = "算力账号池 · 原指定账号已移除，请重新选择"
        elif pool_available:
            effective_ready = True
            primary_name = pool_info.get("primary_label") or pool_info.get("primary_email") or "主力账号"
            cnt = int(pool_info.get("account_count") or 0)
            if cnt > 1:
                effective_summary = f"算力账号池 · 自动跟随主力（当前：{primary_name}，共 {cnt} 个号故障轮换）"
            else:
                effective_summary = f"算力账号池 · 自动跟随主力（当前：{primary_name}）"
        else:
            effective_summary = "算力账号池中暂无可用 Devin 账号"
    else:
        if raw_token:
            effective_ready = True
            effective_summary = f"本机 / 手动 Token（{_masked(raw_token)}）"
        elif fallback_token:
            effective_ready = True
            effective_summary = f"环境变量 / 搜索引擎兜底 Token（{_masked(fallback_token)}）"
        else:
            effective_summary = "未填入本机或手动 Token"

    return {
        "mode": cfg.mode,
        "custom_provider": cfg.custom_provider,
        "custom_model": cfg.custom_model,
        "devin_auth_source": effective_auth_source,
        "devin_account_id": selected_account_id,
        "devin_token": raw_token,
        "devin_local_account": (cfg.devin_local_account or "").strip() if raw_token else "",
        "masked_token": _masked(raw_token),
        "configured_token": bool(raw_token),
        "has_fallback_token": bool(fallback_token),
        "fallback_masked_token": _masked(fallback_token),
        "effective_ready": effective_ready,
        "effective_summary": effective_summary,
        "compute_pool_devin": pool_info,
        "max_turns": cfg.max_turns,
        "detected_devin": detected,
    }


@router.get("")
async def get_fast_context_settings() -> Dict[str, Any]:
    """返回当前 Fast Context 配置。"""
    return _snapshot()


class FastContextSettingsUpdate(BaseModel):
    """PUT 请求体。None 表示该字段不更新；空字符串表示清空。"""

    mode: Optional[str] = None
    custom_provider: Optional[str] = None
    custom_model: Optional[str] = None
    devin_auth_source: Optional[str] = None
    devin_account_id: Optional[str] = None
    devin_token: Optional[str] = None
    devin_local_account: Optional[str] = None
    max_turns: Optional[int] = Field(default=None, ge=1, le=5)


@router.put("")
async def update_fast_context_settings(body: FastContextSettingsUpdate) -> Dict[str, Any]:
    """保存 Fast Context 配置。"""
    cfg = load_fast_context_config()

    if body.mode is not None:
        if body.mode in ("devin", "custom", "session"):
            cfg.mode = body.mode
        else:
            cfg.mode = "session"
    if body.custom_provider is not None:
        cfg.custom_provider = body.custom_provider.strip()
    if body.custom_model is not None:
        cfg.custom_model = body.custom_model.strip()
    if body.devin_auth_source is not None:
        src = body.devin_auth_source.strip().lower()
        cfg.devin_auth_source = src if src in ("compute_pool", "manual") else "auto"
    if body.devin_account_id is not None:
        cfg.devin_account_id = body.devin_account_id.strip()
    if body.devin_token is not None:
        next_tok = body.devin_token.strip()
        if next_tok != cfg.devin_token and body.devin_local_account is None:
            cfg.devin_local_account = ""
        cfg.devin_token = next_tok
    if body.devin_local_account is not None:
        cfg.devin_local_account = body.devin_local_account.strip() if cfg.devin_token else ""
    if body.max_turns is not None:
        cfg.max_turns = max(1, min(5, int(body.max_turns)))

    save_fast_context_config(cfg)
    return _snapshot()


@router.post("/fetch-devin-token")
async def fetch_local_devin_token() -> Dict[str, Any]:
    """用户在 Fast Context 设置面板中主动点击「获取本机登录态」时调用。

    优先按需读取本机 Devin 登录态及对应账号名；若本机未安装或未登录，则自动从「算力账号 → Devin」池提取可用凭据。
    """
    token = extract_local_devin_token()
    if token:
        account_label = ""
        try:
            sess = extract_local_devin_session()
            if sess.get("token") == token:
                account_label = str(sess.get("account") or "").strip()
        except Exception:
            pass
        return {
            "success": True,
            "token": token,
            "masked": _masked(token),
            "account_label": account_label,
            "source": "local",
        }

    try:
        from backend.compute_accounts.services.devin_plugin import resolve_devin_pool_session_token

        pool_token, pool_label = await resolve_devin_pool_session_token()
        if pool_token:
            return {
                "success": True,
                "token": pool_token,
                "masked": _masked(pool_token),
                "source": "compute_pool",
                "account_label": pool_label,
            }
    except Exception:
        pass

    return {
        "success": False,
        "error": "未检测到本机 Devin 登录态，且算力账号池中暂无 Devin 账号；可在「设置 → 算力账号 → Devin」通过浏览器一键登录。",
    }
