import { API_BASE } from './base'
import type { Skill } from './chatTypes'

// ====== 技能管理 ======
export async function listSkills(): Promise<Skill[]> {
  const res = await fetch(`${API_BASE}/skills`)
  if (!res.ok) throw new Error('Failed')
  const data = await res.json()
  return data.skills || []
}

export async function toggleSkill(skillName: string, enabled: boolean): Promise<any> {
  const res = await fetch(`${API_BASE}/skills/${encodeURIComponent(skillName)}/toggle`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  if (!res.ok) throw new Error('Failed to toggle skill')
  return res.json()
}

export async function reloadSkills(): Promise<any> {
  const res = await fetch(`${API_BASE}/skills/reload`, { method: 'POST' })
  if (!res.ok) throw new Error('Failed')
  return res.json()
}


// ====== 开发者模式（与 ToolsInventory 共用同一个全局开关） ======
// toggleDevMode 在 ./toolsInventory.ts 已有，复用即可，不要重复定义。

export interface DevModeStatus {
  enabled: boolean
  via_env: boolean
  via_runtime_toggle: boolean
  can_toggle_off: boolean
}

export async function getDevStatus(): Promise<DevModeStatus> {
  const res = await fetch(`${API_BASE}/dev/status`)
  if (!res.ok) throw new Error(`GET /dev/status failed: ${res.status}`)
  return res.json()
}

/**
 * 拉取技能 SKILL.md body（用于 dev mode 编辑器初始化，不含 frontmatter）。
 */
export async function getSkillContent(skillName: string): Promise<{
  name: string
  content: string
  category: string
  path: string
}> {
  const res = await fetch(`${API_BASE}/skills/${encodeURIComponent(skillName)}/content`)
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`GET /skills/${skillName}/content failed: ${res.status} ${text}`)
  }
  return res.json()
}

/**
 * 编辑技能 SKILL.md body（仅 dev mode 开启时后端才放行）。
 * 后端会保留原 frontmatter，只覆盖 body 部分；写入后自动 reload skill loader。
 */
export async function updateSkillContent(skillName: string, content: string): Promise<any> {
  const res = await fetch(`${API_BASE}/skills/${encodeURIComponent(skillName)}/content`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`PUT /skills/${skillName}/content failed: ${res.status} ${text}`)
  }
  return res.json()
}


// ====== 角色技能装备 ======

export interface AgentSkillInfo {
  name: string
  display_name?: string
  description: string
  category: string
  tags: string[]
  discipline_role?: 'base' | 'stance' | 'domain' | ''
  trigger_patterns?: string[]
  equipped: boolean
}

export interface AgentSkillsResponse {
  agent_id: string
  equipped: string[]
  equipped_details: AgentSkillInfo[]
  recommended: AgentSkillInfo[]
  all_skills: AgentSkillInfo[]
  by_category: Record<string, AgentSkillInfo[]>
  total_available: number
  discipline_stance?: string | null
}

export async function getAgentSkills(agentId: string): Promise<AgentSkillsResponse> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/skills`)
  if (!res.ok) throw new Error('Failed to get agent skills')
  return res.json()
}

export async function equipSkill(agentId: string, skillName: string): Promise<any> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/skills/equip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skill_name: skillName }),
  })
  if (!res.ok) throw new Error('Failed to equip skill')
  return res.json()
}

export async function unequipSkill(agentId: string, skillName: string): Promise<any> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/skills/unequip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skill_name: skillName }),
  })
  if (!res.ok) throw new Error('Failed to unequip skill')
  return res.json()
}

export async function setAgentSkills(agentId: string, skillNames: string[]): Promise<any> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/skills`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ skill_names: skillNames }),
  })
  if (!res.ok) throw new Error('Failed to set agent skills')
  return res.json()
}
