"""
工具系统统一入口。注册表实现见 backend.tools.builtin.clean_registry。

采用惰性初始化，避免 `import backend.main` 冷启阶段被 65 个内置工具模块的导入与实例化
阻塞 uvicorn 端口绑定；首次调用 `get_tool_registry()` 或后台预热任务触发时一次性装载，
并幂等应用持久化工具描述覆盖与 ACP delegate 工具注册。

使用：
    from backend.tools import get_tool_registry

    registry = get_tool_registry()
    tools = registry.get_tools()
    result = await registry.execute_tool("web_search", {"query": "AI 投资新闻"})
"""

from __future__ import annotations

import logging
import os
import threading
from typing import Any

logger = logging.getLogger(__name__)

_bootstrap_lock = threading.Lock()
_bootstrapped = False


def _ensure_post_register_hooks() -> None:
    """首次加载 registry 后幂等应用工具描述覆盖与 ACP delegate 注册。"""
    global _bootstrapped
    if _bootstrapped:
        return
    with _bootstrap_lock:
        if _bootstrapped:
            return
        _bootstrapped = True

        try:
            from backend.tool_overrides import apply_overrides_to_registry
            applied = apply_overrides_to_registry()
            if applied:
                logger.info("[TOOL-OVERRIDES] applied %s description override(s)", applied)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[TOOL-OVERRIDES] failed to apply overrides: %s", exc)

        acp_flag = (os.getenv("LIURUYAN_ACP_DELEGATE", "1") or "1").strip().lower()
        if acp_flag not in ("0", "false", "no", "off"):
            try:
                from backend.acp.tools import register_delegate_acp_agent_tool
                register_delegate_acp_agent_tool()
                logger.info("[ACP] delegate_acp_agent tool registered")
            except Exception as exc:  # noqa: BLE001
                logger.warning("[ACP] delegate tool registration failed (non-fatal): %s", exc)


def get_tool_registry() -> Any:
    """获取工具注册表单例（惰性加载 clean_registry）。"""
    from .builtin.clean_registry import registry
    _ensure_post_register_hooks()
    return registry


def __getattr__(name: str) -> Any:
    if name == "registry":
        return get_tool_registry()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "get_tool_registry",
    "registry",
]
