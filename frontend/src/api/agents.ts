import { API_BASE } from './base'
import type { AcpRuntimeConfig, Agent, ConfigResponse, Template } from './chatTypes'

const AGENTS_STORAGE_KEY = 'liuryan_agents'

function parseBackendAgent(a: any): Agent {
  const rt = a?.runtime && typeof a.runtime === 'object' && a.runtime.type === 'acp'
    ? (a.runtime as AcpRuntimeConfig)
    : undefined
  return {
    id: a.id,
    name: a.name,
    description: a.description || '',
    avatar: a.avatar || '🤖',
    avatar_url: a.avatar_url || undefined,
    avatar_template: a.avatar_template || undefined,
    emotion: a.emotion || '平静',
    emotionIntensity: a.emotion_intensity || 0.5,
    template: a.template || 'default',
    runtime: rt,
    createdAt: a.created_at || new Date().toISOString(),
    order: a.order ?? 0,
  }
}

/** 获取所有智能体（先从后端同步，缓存到 localStorage） */
export async function syncAgentsFromBackend(): Promise<Agent[]> {
  try {
    const res = await fetch(`${API_BASE}/agents`)
    if (res.ok) {
      const data = await res.json()
      const backendAgents: Agent[] = (data.agents || []).map(parseBackendAgent)

      // 后端是 source of truth：直接以后端列表覆盖本地缓存。
      // 不再保留"后端没有的本地条目"——那是僵尸保留逻辑，会让磁盘上已删除的 agent
      // 永远赖在 sidebar 上（详见 docs/architecture_spec.md §2）。
      // 仅做同名 ID 迁移所需的旧条目读取。
      const localAgents = getAgentsLocal()
      const backendIds = new Set(backendAgents.map(a => a.id))
      const backendNames = new Set(backendAgents.map(a => a.name))

      // 同名但 ID 变更的迁移（重建场景：name 还在，id 已换）
      const idMapping: Record<string, string> = {}
      for (const local of localAgents) {
        if (!backendIds.has(local.id) && backendNames.has(local.name)) {
          const newAgent = backendAgents.find(b => b.name === local.name)
          if (newAgent) idMapping[local.id] = newAgent.id
        }
      }
      if (Object.keys(idMapping).length > 0) {
        migrateSessionAgentIds(idMapping)
      }

      localStorage.setItem(AGENTS_STORAGE_KEY, JSON.stringify(backendAgents))
      return backendAgents
    }
  } catch { /* 后端不可用，使用本地缓存 */ }
  return getAgentsLocal()
}

/** @deprecated 不再使用 localStorage session-agent 映射，迁移函数已废弃 */
function migrateSessionAgentIds(_idMapping: Record<string, string>) {
  // noop - session-agent 映射已统一用后端 session.agent_id
}

/** 从 localStorage 获取智能体列表（纯本地，不请求后端） */
export function getAgentsLocal(): Agent[] {
  try {
    const raw = localStorage.getItem(AGENTS_STORAGE_KEY)
    return raw ? JSON.parse(raw) : []
  } catch { return [] }
}

/** 获取所有智能体（兼容旧版，本地读取） */
export function getAgents(): Agent[] {
  return getAgentsLocal()
}

/** 保存所有智能体到本地 */
function saveAgents(agents: Agent[]): void {
  localStorage.setItem(AGENTS_STORAGE_KEY, JSON.stringify(agents))
}

// ====== Session ↔ Agent 映射 ======
// 已废弃：不再使用 localStorage 映射，统一用后端 session.agent_id
// 保留空函数以避免编译错误，后续可完全删除

/** @deprecated 不再使用，保留空实现 */
export function bindSessionToAgent(_sessionId: string, _agentId: string): void {}

/** @deprecated 不再使用，保留空实现 */
export function getSessionAgentId(_sessionId: string): string | null { return null }

/** @deprecated 不再使用，保留空实现 */
export function getAgentSessionIds(_agentId: string): Set<string> { return new Set() }

/** @deprecated 不再使用，保留空实现 */
export function getUnboundSessionIds(): Set<string> { return new Set() }

/** 确保默认智能体存在（每次都从后端同步以更新情感等动态字段） */
export async function ensureDefaultAgent(): Promise<Agent[]> {
  let agents = await syncAgentsFromBackend()
  if (agents.length === 0) {
    // 后端也没有，从模板创建柳如烟
    try {
      const templates = await fetchTemplates()
      const liuruyan = templates.find(t => t.template_id === 'liuruyan')
      if (liuruyan) {
        await createAgentBackend(liuruyan.name, liuruyan.description, liuruyan.avatar, 'liuruyan')
      } else {
        await createAgentBackend('柳如烟', '温柔灵性，愿为老板赴汤蹈火…', '🌸', 'default')
      }
      agents = await syncAgentsFromBackend()
    } catch {
      // 后端不可用，本地创建
      const defaultAgent: Agent = {
        id: 'default',
        name: '柳如烟',
        description: '温柔灵性，愿为老板赴汤蹈火…',
        avatar: '🌸',
        template: 'liuruyan',
        createdAt: new Date().toISOString(),
        order: 0,
      }
      saveAgents([defaultAgent])
      agents = [defaultAgent]
    }
  }
  return agents
}


// ====== 模板 API ======

/** 获取所有角色模板 */
export async function fetchTemplates(): Promise<Template[]> {
  const res = await fetch(`${API_BASE}/agents/templates`)
  if (!res.ok) throw new Error('Failed to fetch templates')
  const data = await res.json()
  return data.templates || []
}


// ====== 后端 Agent CRUD API ======

/** 在后端创建智能体 */
export async function createAgentBackend(name: string, description: string = '', avatar: string = '🤖', template: string = 'default'): Promise<Agent> {
  const res = await fetch(`${API_BASE}/agents`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, description, avatar, template }),
  })
  if (!res.ok) throw new Error('Failed to create agent')
  const data = await res.json()
  const agent: Agent = parseBackendAgent(data.agent)
  // 同步到本地
  const agents = getAgents()
  agents.push(agent)
  saveAgents(agents)
  return agent
}

/** 在后端更新智能体 */
export async function updateAgentBackend(agentId: string, updates: Partial<{ name: string; description: string; avatar: string; order: number }>): Promise<Agent | null> {
  const res = await fetch(`${API_BASE}/agents/${agentId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updates),
  })
  if (!res.ok) throw new Error('Failed to update agent')
  const data = await res.json()
  const updated: Agent = parseBackendAgent(data.agent)
  // 同步到本地
  const agents = getAgents()
  const idx = agents.findIndex(a => a.id === agentId)
  if (idx >= 0) agents[idx] = updated
  saveAgents(agents)
  return updated
}

export async function applyTemplateAvatarBackend(agentId: string, templateId: string): Promise<Agent> {
  const res = await fetch(`${API_BASE}/agents/${agentId}/avatar/template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ template_id: templateId }),
  })
  if (!res.ok) throw new Error('Failed to apply template avatar')
  const data = await res.json()
  const updated = parseBackendAgent(data.agent)
  const agents = getAgents()
  const idx = agents.findIndex((agent) => agent.id === agentId)
  if (idx >= 0) agents[idx] = updated
  saveAgents(agents)
  return updated
}

/** 把当前角色实例保存为新模板（反向冻结）。
 *
 * 错误语义：
 * - 400 + detail.code === 'TEMPLATE_VALIDATION_FAILED'：必填字段缺失，detail.errors 是清单
 * - 409：模板 ID 已存在 / 撞内置模板
 */
export interface SaveAsTemplateOptions {
  template_id: string
  overwrite?: boolean
  include_memory?: boolean
  include_user?: boolean
}

export interface SaveAsTemplateError extends Error {
  status: number
  code?: string
  errors?: string[]
}

export async function saveAgentAsTemplate(
  agentId: string,
  options: SaveAsTemplateOptions,
): Promise<Template> {
  const res = await fetch(`${API_BASE}/agents/${agentId}/save-as-template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
  })
  if (!res.ok) {
    let detail: any = null
    try { detail = (await res.json())?.detail } catch {}
    const err: SaveAsTemplateError = Object.assign(
      new Error(typeof detail === 'string' ? detail : (detail?.message || `保存模板失败 (HTTP ${res.status})`)),
      {
        status: res.status,
        code: typeof detail === 'object' ? detail?.code : undefined,
        errors: typeof detail === 'object' && Array.isArray(detail?.errors) ? detail.errors : undefined,
      },
    )
    throw err
  }
  const data = await res.json()
  return data.template as Template
}

/** 在后端删除智能体 */
export async function deleteAgentBackend(agentId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/agents/${agentId}`, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to delete agent')
  // 同步到本地
  const agents = getAgents().filter(a => a.id !== agentId)
  saveAgents(agents)
}

// ====== 兼容旧版的本地 Agent 操作 ======

/** 创建新智能体（本地 + 后端） */
export async function createAgent(name: string, description: string = '', avatar: string = '🤖'): Promise<Agent> {
  try {
    // 优先创建后端版本，拿到真正的 agent ID
    const backendAgent = await createAgentBackend(name, description, avatar)
    // 保存到本地
    const agents = getAgents()
    agents.push(backendAgent)
    saveAgents(agents)
    return backendAgent
  } catch (err) {
    // 后端不可用，创建本地版本（使用临时 ID）
    console.warn('Backend agent creation failed, using local only:', err)
    const agents = getAgents()
    const newAgent: Agent = {
      id: 'agent_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
      name,
      description: description || `${name}的专属助手`,
      avatar,
      createdAt: new Date().toISOString(),
      order: agents.length,
    }
    agents.push(newAgent)
    saveAgents(agents)
    return newAgent
  }
}

/** 删除智能体（本地 + 后端） */
export function deleteAgent(agentId: string): void {
  const agents = getAgents().filter(a => a.id !== agentId)
  saveAgents(agents)
  deleteAgentBackend(agentId).catch(() => {})
}

/** 更新智能体信息（本地 + 后端） */
export function updateAgent(agentId: string, updates: Partial<Pick<Agent, 'name' | 'description' | 'avatar'>>): Agent | null {
  const agents = getAgents()
  const idx = agents.findIndex(a => a.id === agentId)
  if (idx < 0) return null
  agents[idx] = { ...agents[idx], ...updates }
  saveAgents(agents)
  updateAgentBackend(agentId, updates).catch(() => {})
  return agents[idx]
}


// ====== 配置 ======
export async function getConfig(): Promise<ConfigResponse> {
  const res = await fetch(`${API_BASE}/config`)
  if (!res.ok) throw new Error('Failed to fetch config')
  return res.json()
}
