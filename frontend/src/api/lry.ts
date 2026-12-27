/**
 * `.lry/` 项目认知工作区 API 客户端（对应 backend/routes/lry_routes.py）。
 *
 * 支持：
 * - 多工作区切换（所有端点支持可选 `workspace` 参数）
 * - 精准注入预算与健康诊断（status / compiled-prompt）
 * - 人机共编（PUT 规则 / 工作流 / 笔记 / 代码地图 / 记忆）
 * - 可逆归档回收站（archive / restore）与写入审计时间线（audit）
 */
import { API_BASE } from './base'

/* ============================================================================
   类型
   ============================================================================ */

export interface LryFileMeta {
  size: number
  mtime: number
  mtime_iso: string
}

export type LryInjectionStatus = 'injected' | 'truncated' | 'dropped' | 'empty'

export interface LryBudgetSummary {
  rules_chars: number
  rules_injected_chars: number
  rules_max_chars: number
  rules_truncated_count: number
  rules_dropped_count: number
  notes_chars: number
  notes_max_chars: number
  notes_truncated: boolean
  workflow_index_chars: number
  codemap_pointer_chars: number
  static_total_chars: number
  dynamic_total_chars: number
}

export interface LryHealthIssue {
  code: string
  level: 'error' | 'warning' | 'info'
  title: string
  detail: string
  fix_action?: 'sync_index' | 'import_codemap'
  fix_label?: string
}

export interface LryStatus {
  exists: boolean
  workspace_root: string | null
  default_workspace_root?: string | null
  lry_root?: string
  counts?: {
    rules: number
    workflows: number
    memory: number
    /** .lry/private/memory/ 下的记忆条数（Phase 7）。不存在时字段可能缺省。 */
    private_memory?: number
    /** .lry/archive/ 下的归档条数 */
    archived?: number
  }
  has_notes?: boolean
  has_codemap?: boolean
  has_readme?: boolean
  /** .lry/.gitignore 是否存在（Phase 7：首次写 private memory 时自动创建） */
  has_gitignore?: boolean
  codemap_import_source?: string | null
  budget?: LryBudgetSummary
  health?: LryHealthIssue[]
  message?: string
}

export interface LryRuleListItem extends LryFileMeta {
  slug: string
  severity: string
  topic: string
  title?: string
  added?: string
  by?: string
  has_frontmatter?: boolean
  chars?: number
  injected_chars?: number
  injection_status?: LryInjectionStatus
  preview?: string
}

export interface LryRuleDetail extends LryFileMeta {
  slug: string
  path: string
  content: string
  body?: string
  frontmatter?: Record<string, string>
  title?: string
  severity?: string
  has_frontmatter?: boolean
  chars?: number
  injected_chars?: number
  injection_status?: LryInjectionStatus
}

export interface LryWorkflowListItem extends LryFileMeta {
  name: string
  title?: string
  description?: string
  added?: string
  by?: string
  chars?: number
  preview?: string
}

export interface LryWorkflowDetail extends LryFileMeta {
  name: string
  path: string
  content: string
  body?: string
  frontmatter?: Record<string, string>
  title?: string
  chars?: number
}

export interface LryNotesResponse extends Partial<LryFileMeta> {
  exists: boolean
  path: string
  content: string
  body?: string
  frontmatter?: Record<string, string>
  title?: string
  chars?: number
  max_chars?: number
  truncated?: boolean
}

export interface LryCodemapResponse extends Partial<LryFileMeta> {
  exists: boolean
  path: string
  content: string
  body?: string
  frontmatter?: Record<string, string>
  title?: string
  chars?: number
  importable_source?: string | null
}

export interface LryMemoryListItem extends LryFileMeta {
  filename: string
  kind?: string
  topic?: string
  title?: string
  added?: string
  by?: string
  chars?: number
  preview?: string
  /** Phase 7：来自 .lry/private/memory/ 的条目必然带此 flag */
  private?: boolean
}

export interface LryMemoryDetail extends LryFileMeta {
  filename: string
  path: string
  content: string
  body?: string
  frontmatter: Record<string, string>
  title?: string
  chars?: number
  /** Phase 7：从 .lry/private/memory/ 读到时后端带此 flag */
  private?: boolean
}

export type LryArchiveKind = 'rule' | 'workflow' | 'memory'

export interface LryArchiveListItem extends LryFileMeta {
  kind: LryArchiveKind
  filename: string
  original_name: string
  title: string
  private: boolean
  severity?: string | null
  chars: number
  preview?: string
}

export interface LryArchiveDetail extends LryFileMeta {
  kind: LryArchiveKind
  filename: string
  original_name: string
  private: boolean
  path: string
  content: string
  body: string
  frontmatter: Record<string, string>
  title: string
  chars: number
}

export interface LryCompiledPromptResponse {
  workspace_root: string
  static_text: string
  dynamic_text: string
  static_chars: number
  dynamic_chars: number
  static_approx_tokens: number
  dynamic_approx_tokens: number
  rules_max_chars: number
  notes_max_chars: number
  has_truncation: boolean
}

export interface LryAuditRecord {
  ts: string | null
  agent_id: string
  session_id?: string | null
  tool_name: string
  action: string
  path: string
  relative_path: string
}

/* ============================================================================
   通用请求 helper
   ============================================================================ */

function withQuery(path: string, params: Record<string, string | boolean | number | null | undefined>): string {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue
    qs.set(k, String(v))
  }
  const s = qs.toString()
  return s ? `${path}?${s}` : path
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, init)
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const err = await res.json()
      if (typeof err.detail === 'string') detail = err.detail
    } catch {
      /* 非 JSON body，保留 HTTP 状态 */
    }
    throw new Error(detail)
  }
  return res.json() as Promise<T>
}

const getJson = <T>(path: string): Promise<T> => requestJson<T>(path)

const sendJson = <T>(path: string, method: 'POST' | 'PUT', body: unknown): Promise<T> =>
  requestJson<T>(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

/* ============================================================================
   只读 API（全量兼容既有签名 + 可选 workspace）
   ============================================================================ */

export const getLryStatus = (workspace?: string | null): Promise<LryStatus> =>
  getJson(withQuery('/api/lry/status', { workspace }))

export const listLryRules = (
  workspace?: string | null,
): Promise<{ items: LryRuleListItem[]; total: number }> =>
  getJson(withQuery('/api/lry/rules', { workspace }))

export const getLryRule = (
  slug: string,
  workspace?: string | null,
): Promise<LryRuleDetail> =>
  getJson(withQuery(`/api/lry/rules/${encodeURIComponent(slug)}`, { workspace }))

export const listLryWorkflows = (
  workspace?: string | null,
): Promise<{ items: LryWorkflowListItem[]; total: number }> =>
  getJson(withQuery('/api/lry/workflows', { workspace }))

export const getLryWorkflow = (
  name: string,
  workspace?: string | null,
): Promise<LryWorkflowDetail> =>
  getJson(withQuery(`/api/lry/workflows/${encodeURIComponent(name)}`, { workspace }))

export const getLryNotes = (workspace?: string | null): Promise<LryNotesResponse> =>
  getJson(withQuery('/api/lry/notes', { workspace }))

export const getLryCodemap = (workspace?: string | null): Promise<LryCodemapResponse> =>
  getJson(withQuery('/api/lry/codemap', { workspace }))

export const listLryMemory = (options?: {
  includePrivate?: boolean
  workspace?: string | null
}): Promise<{ items: LryMemoryListItem[]; total: number }> =>
  getJson(
    withQuery('/api/lry/memory', {
      include_private: options?.includePrivate ? true : undefined,
      workspace: options?.workspace,
    }),
  )

export const getLryMemoryFile = (
  filename: string,
  options?: { isPrivate?: boolean; workspace?: string | null },
): Promise<LryMemoryDetail> =>
  getJson(
    withQuery(`/api/lry/memory/${encodeURIComponent(filename)}`, {
      private: options?.isPrivate ? true : undefined,
      workspace: options?.workspace,
    }),
  )

/* ============================================================================
   共编 / 归档 / 透视 / 审计 / 健康修复 API
   ============================================================================ */

export const saveLryRule = (
  slug: string,
  content: string,
  workspace?: string | null,
): Promise<LryRuleDetail> =>
  sendJson(`/api/lry/rules/${encodeURIComponent(slug)}`, 'PUT', {
    content,
    workspace: workspace || undefined,
  })

export const saveLryWorkflow = (
  name: string,
  content: string,
  workspace?: string | null,
): Promise<LryWorkflowDetail> =>
  sendJson(`/api/lry/workflows/${encodeURIComponent(name)}`, 'PUT', {
    content,
    workspace: workspace || undefined,
  })

export const saveLryNotes = (
  content: string,
  workspace?: string | null,
): Promise<LryNotesResponse> =>
  sendJson('/api/lry/notes', 'PUT', {
    content,
    workspace: workspace || undefined,
  })

export const saveLryCodemap = (
  content: string,
  workspace?: string | null,
): Promise<LryCodemapResponse> =>
  sendJson('/api/lry/codemap', 'PUT', {
    content,
    workspace: workspace || undefined,
  })

export const saveLryMemoryFile = (
  filename: string,
  content: string,
  options?: { isPrivate?: boolean; workspace?: string | null },
): Promise<LryMemoryDetail> =>
  sendJson(`/api/lry/memory/${encodeURIComponent(filename)}`, 'PUT', {
    content,
    private: Boolean(options?.isPrivate),
    workspace: options?.workspace || undefined,
  })

export const listLryArchive = (
  workspace?: string | null,
): Promise<{ items: LryArchiveListItem[]; total: number }> =>
  getJson(withQuery('/api/lry/archive', { workspace }))

export const getLryArchivedFile = (
  kind: LryArchiveKind,
  filename: string,
  options?: { isPrivate?: boolean; workspace?: string | null },
): Promise<LryArchiveDetail> =>
  getJson(
    withQuery(`/api/lry/archive/${kind}/${encodeURIComponent(filename)}`, {
      private: options?.isPrivate ? true : undefined,
      workspace: options?.workspace,
    }),
  )

export const archiveLryItem = (
  kind: LryArchiveKind,
  name: string,
  workspace?: string | null,
): Promise<{ success: boolean; source: string; dest: string; private?: boolean; action: string }> =>
  sendJson('/api/lry/archive', 'POST', {
    kind,
    name,
    workspace: workspace || undefined,
  })

export const restoreLryItem = (
  kind: LryArchiveKind,
  name: string,
  workspace?: string | null,
): Promise<{ success: boolean; source?: string; dest?: string; action?: string }> =>
  sendJson('/api/lry/restore', 'POST', {
    kind,
    name,
    workspace: workspace || undefined,
  })

export const getLryCompiledPrompt = (
  workspace?: string | null,
): Promise<LryCompiledPromptResponse> =>
  getJson(withQuery('/api/lry/compiled-prompt', { workspace }))

export const getLryAudit = (options?: {
  limit?: number
  workspace?: string | null
}): Promise<{ items: LryAuditRecord[]; total: number }> =>
  getJson(
    withQuery('/api/lry/audit', {
      limit: options?.limit,
      workspace: options?.workspace,
    }),
  )

export const initLryWorkspace = (
  workspace?: string | null,
): Promise<{ success: boolean; workspace_root: string; lry_root: string }> =>
  sendJson('/api/lry/init', 'POST', { workspace: workspace || undefined })

export const fixLryHealth = (
  action: 'sync_index' | 'import_codemap',
  workspace?: string | null,
): Promise<{ success: boolean; action: string; path?: string; source?: string }> =>
  sendJson('/api/lry/health/fix', 'POST', {
    action,
    workspace: workspace || undefined,
  })

export const openWorkspaceFolder = (
  path: string,
): Promise<{ success: boolean; path?: string; error?: string }> =>
  sendJson('/workspace/open-folder', 'POST', { path })

/* ============================================================================
   议事厅一键沉淀（保持原契约）
   ============================================================================ */

export interface CouncilNoteSaveRequest {
  topic: string
  content: string
  target?: 'memory' | 'notes'
  workspace_path?: string | null
  session_id?: string | null
  participants?: string[]
  private?: boolean
}

export interface CouncilNoteSaveResponse {
  success: boolean
  target: 'memory' | 'notes'
  action: string
  path: string
  relative_path: string
  workspace_root: string | null
  archived_to?: string | null
}

/** 一键将议事厅决议纪要写入工作区 `.lry/memory/`（ADR）或追加至 `.lry/PROJECT_NOTES.md`。 */
export async function saveCouncilNote(
  payload: CouncilNoteSaveRequest,
): Promise<CouncilNoteSaveResponse> {
  return sendJson<CouncilNoteSaveResponse>('/api/lry/council-notes', 'POST', payload)
}

/* ============================================================================
   格式化工具
   ============================================================================ */

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  return `${(n / 1024 / 1024).toFixed(1)}MB`
}

export function formatChars(n: number): string {
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k 字`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k 字`
  return `${n} 字`
}

export function formatApproxTokens(chars: number): string {
  const tok = Math.round(chars * 0.5)
  if (tok >= 1000) return `≈ ${(tok / 1000).toFixed(1)}k tok`
  return `≈ ${tok} tok`
}

export function formatRelativeTime(epochSeconds: number): string {
  const now = Date.now() / 1000
  const delta = Math.max(0, now - epochSeconds)
  if (delta < 60) return '刚刚'
  if (delta < 3600) return `${Math.floor(delta / 60)} 分钟前`
  if (delta < 86400) return `${Math.floor(delta / 3600)} 小时前`
  if (delta < 86400 * 14) return `${Math.floor(delta / 86400)} 天前`
  const d = new Date(epochSeconds * 1000)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

export function formatIsoShort(iso?: string | null): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  return formatRelativeTime(ts / 1000)
}
