"""柳如烟 ACP (Agent Client Protocol) 原生角色集成模块。

子模块：
- `runtime/`  将官方外部 ACP CLI（Antigravity / Claude Code / Codex / Gemini CLI / 自定义）
              原生接入为柳如烟的一等工作角色，支持单聊与议事厅并行/依次协作。
- `routes.py` ACP 引擎探测、官方登录与角色管理 REST 接口。

核心红线：
1. 100% 原生合规：只启动官方未修改 CLI，不禁用内置工具、不篡改官方系统提示词、不触碰 OAuth 凭据。
2. 单例无 per-call 状态：所有活跃会话按 `acp_session_id` / `(lry_session_id, agent_id)` 隔离。
3. 进程树干净回收：应用退出通过 `get_acp_host_pool().close_all()` 彻底终止所有子进程。
"""

__all__ = []
