/**
 * 工具 API。
 *
 * 单一事实源是后端 backend.tools.builtin.clean_registry.registry。
 * 这里只是镜像视图 + 白名单浅编辑客户端，不缓存、不再加工。
 */
import { API_BASE } from './base'

export type ToolSource = 'builtin' | 'mcp' | 'ide'
export type DeferredToolsMode = 'auto' | 'on' | 'off'

export interface ToolInventoryItem {
  name: string
  description: string
  input_schema: Record<string, unknown>
  source: ToolSource
  /** MCP 工具归属的 server 名（mcp__<server>__<tool>）；非 MCP 工具为 null */
  mcp_server?: string | null
  /** 是否属于首轮核心工具（延迟加载开启时常驻） */
  is_core?: boolean
  concurrency_class: string
  description_chars: number
  approx_tokens: number
  /** 当前 description 是否被 dev override 覆盖（仅 builtin 有意义） */
  is_overridden: boolean
  /** 被覆盖前的源码原始 description；未覆盖过为 null */
  baseline_description: string | null
  /** 是否允许 UI 编辑 description（仅 builtin = true） */
  can_edit_description: boolean
}

/** 工具档位预设（定义在后端 backend.tool_presets，前端只渲染） */
export interface ToolPreset {
  id: string
  name: string
  description: string
  /** 展开后的工具名（已与当前 registry 求交） */
  tools: string[]
  tool_count: number
  approx_tokens: number
}

export interface AgentInventoryItem {
  id: string
  name: string
  avatar?: string | null
  avatar_url?: string | null
  /** null = 未配置白名单 = 全开 */
  allowed_tools: string[] | null
  /** 档位预设 id（如 "minimal"）；null = 未用档位 */
  tool_preset: string | null
  /** preset = 档位生效；all = 全开；whitelist = 自定义白名单 */
  scope: 'all' | 'whitelist' | 'preset'
  tool_count: number
  description_chars: number
  approx_tokens: number
  /** 角色级延迟加载策略：auto / on / off */
  deferred_tools_mode?: DeferredToolsMode
  /** 当前配置下运行时是否实际触发延迟加载 */
  deferred_active?: boolean
  /** 首轮实际下发工具数（含 tool_search） */
  initial_tool_count?: number
  /** 首轮被延迟折叠的工具数（按需通过 tool_search 加载） */
  deferred_count?: number
  /** 首轮实际发送的 prompt token 估算 */
  initial_approx_tokens?: number
}

export interface DevModeState {
  enabled: boolean
  via_env: boolean
  via_runtime_toggle: boolean
  can_toggle_off: boolean
}

export interface ToolsInventoryResponse {
  tools: ToolInventoryItem[]
  agents: AgentInventoryItem[]
  presets: ToolPreset[]
  totals: { builtin: number; ide: number; mcp: number; total: number }
  deferred_tools_enabled?: boolean
  deferred_tools_threshold?: number
  dev_mode: boolean
  dev_mode_state: DevModeState
}

export async function getToolsInventory(): Promise<ToolsInventoryResponse> {
  const res = await fetch(`${API_BASE}/tools/inventory`)
  if (!res.ok) {
    throw new Error(`GET /tools/inventory failed: ${res.status} ${res.statusText}`)
  }
  return (await res.json()) as ToolsInventoryResponse
}

/**
 * 更新 agent 自定义白名单（写 meta.json["tools"]，同时清除 tool_preset）。
 * `tools=null` → 清除白名单与档位，让 agent 全开。
 */
export async function setAgentAllowedTools(
  agentId: string,
  tools: string[] | null,
): Promise<{ status: string; agent_id: string; allowed_tools: string[] | null }> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/allowed_tools`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tools }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`PATCH allowed_tools failed: ${res.status} ${text}`)
  }
  return await res.json()
}

/**
 * 给 agent 套用档位预设（写 meta.json["tool_preset"]，清除自定义 tools）。
 * `preset=null` → 清除档位 = 全开。
 */
export async function setAgentToolPreset(
  agentId: string,
  preset: string | null,
): Promise<{ status: string; agent_id: string; tool_preset: string | null }> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/allowed_tools`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ preset }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`PATCH preset failed: ${res.status} ${text}`)
  }
  return await res.json()
}

/**
 * 更新 agent 的延迟工具加载策略（'auto' / 'on' / 'off'）。
 */
export async function setAgentDeferredTools(
  agentId: string,
  deferredTools: DeferredToolsMode,
): Promise<{ status: string; agent_id: string; deferred_tools: DeferredToolsMode }> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/allowed_tools`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deferred_tools: deferredTools }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`PATCH deferred_tools failed: ${res.status} ${text}`)
  }
  return await res.json()
}

/**
 * 切换运行时 dev mode（点击手势触发）。env 已开时 toggle off 无效。
 */
export async function toggleDevMode(enabled: boolean): Promise<DevModeState & { status: string }> {
  const res = await fetch(`${API_BASE}/dev/toggle`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`POST /dev/toggle failed: ${res.status} ${text}`)
  }
  return await res.json()
}

/**
 * 覆盖 / 重置内置工具的 description（仅 dev mode；普通模式后端返 403）。
 * `description=null` → 清除覆盖恢复源码原版。
 */
export async function setToolDescription(
  toolName: string,
  description: string | null,
): Promise<{
  status: string
  name: string
  description: string
  overridden: boolean
}> {
  const res = await fetch(
    `${API_BASE}/tools/inventory/${encodeURIComponent(toolName)}/description`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description }),
    },
  )
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`PUT description failed: ${res.status} ${text}`)
  }
  return await res.json()
}
