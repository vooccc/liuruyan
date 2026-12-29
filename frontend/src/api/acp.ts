/**
 * ACP 原生智能体与工作角色 API。
 *
 * 与「模型服务」和「算力账号」完全隔离：
 * 只管理本机官方 ACP CLI（Antigravity / Claude Code / Codex / Gemini CLI / 自定义）
 * 及基于它们创建的原生工作角色。
 */
import { API_BASE } from './base'

export const ACP_ROLES_CHANGED_EVENT = 'liuruyan:acp-roles-changed'

export function notifyAcpRolesChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ACP_ROLES_CHANGED_EVENT))
  }
}

export interface AcpConfigOptionItem {
  value: string
  name: string
  description: string
}

export interface AcpConfigCatalog {
  model_config_id: string | null
  current_model: string | null
  models: AcpConfigOptionItem[]
  thought_config_id: string | null
  current_thought_level: string | null
  thought_levels: AcpConfigOptionItem[]
  mode_config_id: string | null
  current_mode: string | null
  modes: AcpConfigOptionItem[]
}

export interface AcpEngineStatus {
  engine_id: string
  account_id?: string
  installed: boolean
  using_fallback_npx: boolean
  resolved_command: string | null
  cli_version: string | null
  probed: boolean
  probed_at: number
  connected: boolean
  auth_required: boolean
  auth_message: string | null
  auth_methods: Array<{ id: string; name: string; description: string }>
  agent_name: string | null
  agent_version: string | null
  account_label?: string | null
  account_tier?: string | null
  quota_buckets?: Array<{
    id: string
    group?: string
    window: string
    label: string
    remaining_percent: number
    reset_time?: string
  }>
  quota_updated_at?: number
  quota_refreshing?: boolean
  verification_required?: boolean
  verification_message?: string | null
  verification_url?: string | null
  capabilities: {
    load_session?: boolean
    resume_session?: boolean
    fork_session?: boolean
    close_session?: boolean
    image?: boolean
    audio?: boolean
    embedded_context?: boolean
    steering?: boolean
  }
  catalog: AcpConfigCatalog
  error: string | null
}

export interface AcpAccountRow {
  id: string
  engine_id: string
  label: string
  is_default: boolean
  created_at: string
  profile_dir: string | null
  role_count: number
  status: AcpEngineStatus
}

export interface AcpEngineRow {
  id: string
  name: string
  vendor: string
  tagline: string
  description: string
  default_avatar: string
  accent_color: string
  primary_command: string
  login_command_display: string
  login_hint: string
  install_hint: string
  docs_url: string
  resume_strategy: string
  supports_include_customizations_flag: boolean
  supports_sandbox_flag: boolean
  supports_multi_account?: boolean
  builtin: boolean
  role_count: number
  status: AcpEngineStatus
  accounts?: AcpAccountRow[]
}

export type AcpPermissionMode = 'readonly' | 'confirm' | 'auto'

export interface AcpRuntimeConfig {
  type: 'acp'
  engine: string
  account_id?: string | null
  model?: string | null
  thought_level?: string | null
  permission_mode?: AcpPermissionMode | null
  instructions?: string
  include_default_customizations?: boolean
}

export interface AcpRoleRecord {
  id: string
  name: string
  description: string
  avatar: string
  avatar_url?: string
  order?: number
  created_at?: string
  runtime: AcpRuntimeConfig
}

export interface AcpInstructionPreset {
  id: string
  label: string
  instructions: string
}

export interface AcpOverviewResponse {
  engines: AcpEngineRow[]
  roles: AcpRoleRecord[]
  instruction_presets: AcpInstructionPreset[]
}

export interface AcpRoleOptionsResponse {
  agent_id: string
  engine: Omit<AcpEngineRow, 'status' | 'role_count' | 'accounts'>
  account?: Omit<AcpAccountRow, 'status' | 'role_count'> | null
  accounts?: AcpAccountRow[]
  runtime: AcpRuntimeConfig
  status: AcpEngineStatus
}

export interface AcpRolePayload {
  engine: string
  name?: string
  description?: string
  avatar?: string
  account_id?: string | null
  model?: string | null
  thought_level?: string | null
  permission_mode?: AcpPermissionMode | null
  instructions?: string
  include_default_customizations?: boolean
}

export interface CustomAcpEnginePayload {
  id: string
  name: string
  command: string
  args?: string[]
  vendor?: string
  tagline?: string
  description?: string
  default_avatar?: string
  accent_color?: string
  login_command?: string
  login_args?: string[]
  docs_url?: string
}

async function parseJsonOrThrow<T>(res: Response, fallbackMsg: string): Promise<T> {
  if (!res.ok) {
    let detail = ''
    try {
      const err = await res.json()
      detail = err?.detail || err?.message || ''
    } catch {
      detail = await res.text().catch(() => '')
    }
    throw new Error(detail || `${fallbackMsg} (HTTP ${res.status})`)
  }
  return res.json() as Promise<T>
}

export async function getAcpOverview(): Promise<AcpOverviewResponse> {
  const res = await fetch(`${API_BASE}/acp/overview`)
  return parseJsonOrThrow(res, '获取 ACP 概览失败')
}

export async function probeAcpEngine(
  engineId: string,
  options?: { accountId?: string; forceQuota?: boolean; includeAccounts?: boolean },
): Promise<AcpEngineRow> {
  const params = new URLSearchParams()
  if (options?.accountId && options.accountId !== 'default') {
    params.set('account_id', options.accountId)
  }
  if (options?.forceQuota) {
    params.set('force_quota', 'true')
  }
  if (options?.includeAccounts) {
    params.set('include_accounts', 'true')
  }
  const qs = params.toString() ? `?${params.toString()}` : ''
  const res = await fetch(`${API_BASE}/acp/engines/${encodeURIComponent(engineId)}/probe${qs}`, {
    method: 'POST',
  })
  return parseJsonOrThrow(res, '探测 ACP 引擎失败')
}

export async function probeAllAcpEngines(forceQuota = false): Promise<{ engines: AcpEngineRow[] }> {
  const qs = forceQuota ? '?force_quota=true' : ''
  const res = await fetch(`${API_BASE}/acp/engines/probe-all${qs}`, {
    method: 'POST',
  })
  return parseJsonOrThrow(res, '批量探测 ACP 引擎失败')
}

export async function launchAcpEngineLogin(
  engineId: string,
  accountId?: string,
): Promise<{
  launched: boolean
  engine_id: string
  account_id?: string
  command: string
  hint: string
}> {
  const qs = accountId && accountId !== 'default'
    ? `?account_id=${encodeURIComponent(accountId)}`
    : ''
  const res = await fetch(`${API_BASE}/acp/engines/${encodeURIComponent(engineId)}/login${qs}`, {
    method: 'POST',
  })
  return parseJsonOrThrow(res, '拉起官方登录终端失败')
}

export async function createAcpAccount(
  engineId: string,
  label: string,
): Promise<{ account: Omit<AcpAccountRow, 'status' | 'role_count'>; engine: AcpEngineRow }> {
  const res = await fetch(`${API_BASE}/acp/engines/${encodeURIComponent(engineId)}/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label }),
  })
  return parseJsonOrThrow(res, '创建隔离账号失败')
}

export async function deleteAcpAccount(
  engineId: string,
  accountId: string,
): Promise<{ deleted: boolean; account_id: string; reset_roles: number; engine: AcpEngineRow }> {
  const res = await fetch(
    `${API_BASE}/acp/engines/${encodeURIComponent(engineId)}/accounts/${encodeURIComponent(accountId)}`,
    { method: 'DELETE' },
  )
  const data = await parseJsonOrThrow<{
    deleted: boolean
    account_id: string
    reset_roles: number
    engine: AcpEngineRow
  }>(res, '删除隔离账号失败')
  if (data.reset_roles > 0) {
    notifyAcpRolesChanged()
  }
  return data
}

export async function probeAcpAccount(
  engineId: string,
  accountId: string,
  forceQuota = false,
): Promise<{ account_id: string; status: AcpEngineStatus; engine: AcpEngineRow }> {
  const qs = forceQuota ? '?force_quota=true' : ''
  const res = await fetch(
    `${API_BASE}/acp/engines/${encodeURIComponent(engineId)}/accounts/${encodeURIComponent(accountId)}/probe${qs}`,
    { method: 'POST' },
  )
  return parseJsonOrThrow(res, '探测隔离账号失败')
}

export async function launchAcpAccountLogin(
  engineId: string,
  accountId: string,
): Promise<{
  launched: boolean
  engine_id: string
  account_id: string
  command: string
  hint: string
}> {
  const res = await fetch(
    `${API_BASE}/acp/engines/${encodeURIComponent(engineId)}/accounts/${encodeURIComponent(accountId)}/login`,
    { method: 'POST' },
  )
  return parseJsonOrThrow(res, '拉起隔离账号登录终端失败')
}

export async function steerAcpSession(
  sessionId: string,
  message: string,
  agentId?: string,
): Promise<{ steered: boolean; session_id: string; agent_id: string; engine_id: string }> {
  const res = await fetch(`${API_BASE}/acp/sessions/${encodeURIComponent(sessionId)}/steer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, agent_id: agentId || undefined }),
  })
  return parseJsonOrThrow(res, '实时插话失败')
}

export async function createAcpRole(payload: AcpRolePayload): Promise<{ role: AcpRoleRecord }> {
  const res = await fetch(`${API_BASE}/acp/roles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await parseJsonOrThrow<{ role: AcpRoleRecord }>(res, '创建 ACP 角色失败')
  notifyAcpRolesChanged()
  return data
}

export async function updateAcpRole(
  agentId: string,
  payload: Partial<AcpRolePayload>,
): Promise<{ role: AcpRoleRecord }> {
  const res = await fetch(`${API_BASE}/acp/roles/${encodeURIComponent(agentId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await parseJsonOrThrow<{ role: AcpRoleRecord }>(res, '更新 ACP 角色失败')
  notifyAcpRolesChanged()
  return data
}

export async function deleteAcpRole(agentId: string): Promise<{ deleted: boolean; agent_id: string }> {
  const res = await fetch(`${API_BASE}/acp/roles/${encodeURIComponent(agentId)}`, {
    method: 'DELETE',
  })
  const data = await parseJsonOrThrow<{ deleted: boolean; agent_id: string }>(res, '删除 ACP 角色失败')
  notifyAcpRolesChanged()
  return data
}

export async function getAcpRoleOptions(agentId: string, refresh = false): Promise<AcpRoleOptionsResponse> {
  const qs = refresh ? '?refresh=true' : ''
  const res = await fetch(`${API_BASE}/acp/roles/${encodeURIComponent(agentId)}/options${qs}`)
  return parseJsonOrThrow(res, '获取 ACP 角色模型选项失败')
}

export async function addCustomAcpEngine(payload: CustomAcpEnginePayload): Promise<AcpEngineRow> {
  const res = await fetch(`${API_BASE}/acp/custom-engines`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return parseJsonOrThrow(res, '添加自定义 ACP 引擎失败')
}

export async function deleteCustomAcpEngine(engineId: string): Promise<{ deleted: boolean; engine_id: string }> {
  const res = await fetch(`${API_BASE}/acp/custom-engines/${encodeURIComponent(engineId)}`, {
    method: 'DELETE',
  })
  return parseJsonOrThrow(res, '删除自定义 ACP 引擎失败')
}

export async function cancelAcpSession(sessionId: string, agentId?: string): Promise<void> {
  const qs = agentId ? `?agent_id=${encodeURIComponent(agentId)}` : ''
  await fetch(`${API_BASE}/acp/sessions/${encodeURIComponent(sessionId)}/cancel${qs}`, {
    method: 'POST',
  }).catch(() => {})
}

export const ACP_ENGINE_LABELS: Record<string, { name: string; short: string; color: string }> = {
  antigravity: { name: 'Antigravity', short: 'AGY', color: '#4285F4' },
  claude: { name: 'Claude Code', short: 'Claude', color: '#D97757' },
  codex: { name: 'Codex', short: 'Codex', color: '#10A37F' },
  gemini: { name: 'Gemini CLI', short: 'Gemini', color: '#7C3AED' },
}

export function getAcpEngineBadgeMeta(engineId?: string | null): { name: string; short: string; color: string } {
  const key = (engineId || '').trim().toLowerCase()
  return ACP_ENGINE_LABELS[key] || {
    name: engineId || 'ACP',
    short: (engineId || 'ACP').slice(0, 8),
    color: '#6366F1',
  }
}
