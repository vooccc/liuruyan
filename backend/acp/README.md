# backend/acp/

柳如烟 ACP（Agent Client Protocol）原生工作角色集成模块。

## 模块划分

| 子模块 | 职责 |
|---|---|
| `runtime/engines.py` | 声明式引擎注册表（Antigravity / Claude Code / Codex / Gemini CLI + 自定义）、Windows `.cmd` 垫片解包、握手探测、官方终端登录 |
| `runtime/translator.py` | 纯函数 ACP `session/update` → 柳如烟运行时事件翻译（含原生 `FileDiffCard` 转换）与 `configOptions` 归一 |
| `runtime/client.py` | 多路会话路由、`session/load` 重放隔离、对接柳如烟三档执行权限与 `ToolPermissionCard` |
| `runtime/pool.py` | 常驻进程池、会话持久化恢复（`resume → load → new`）、串行锁、空闲 TTL 回收、崩溃唤醒 |
| `runtime/roles.py` | ACP 工作角色 CRUD（支持同引擎多角色）与统一分流入口 `get_chat_agent()` |
| `runtime/runner.py` | `AcpRoleAgent`：兼容 `Agent.chat()` 契约，透明接入单聊与议事厅（含 Worktree 沙箱与盲答/增量） |
| `routes.py` | `/acp/overview`、`/acp/engines/*`、`/acp/roles/*`、`/acp/custom-engines` |

## 合规红线

- 绝不注入 `--agent` 禁用内置工具、绝不替换或混淆官方系统提示词。
- 绝不截获/保存 OAuth 凭据，官方登录统一在用户可见终端完成。
- 绝不自动从「模型服务」或「算力账号」注入 API Key 覆盖官方 CLI 登录态。
