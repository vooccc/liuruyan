import { API_BASE } from './base'
import { noStoreFetch } from './http'
import { parseTokenUsagePayload, useAppStore } from '../stores/useAppStore'
import type { ListSessionsResponse, PeerAwareness, Session } from './chatTypes'

export async function clearHistory(sessionId?: string): Promise<void> {
  const params = new URLSearchParams()
  if (sessionId) params.set('session_id', sessionId)
  const qs = params.toString()
  const url = qs ? `${API_BASE}/history?${qs}` : `${API_BASE}/history`
  const res = await fetch(url, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to clear history')
}

// ====== 会话管理 ======
let inFlightListSessions: Promise<ListSessionsResponse> | null = null

export async function listSessions(): Promise<ListSessionsResponse> {
  if (inFlightListSessions) return inFlightListSessions
  const promise = (async (): Promise<ListSessionsResponse> => {
    const res = await noStoreFetch(`${API_BASE}/sessions`)
    if (!res.ok) throw new Error('Failed to list sessions')
    const data = await res.json()
    const sessions: Session[] = data.sessions || []

    // Hydrate per-session tokenUsage 进 store。
    // 后端 session.json 持久化 token_usage，重启后 _recover_session 能恢复进内存，
    // 但前端 store 只在收到 SSE `session_token_usage` 时才填。这里补上初始拉取
    // 路径，避免重启后用户还没发新消息时 SessionTokenUsageBadge 一直显示 "—"。
    // setSessionTokenUsage 在 session 不存在时会自动创建最小 SessionState，所以
    // 不需要先 ensureSession。
    try {
      const entries: Array<{ key: string; usage: import('../stores/useAppStore').TokenUsageState }> = []
      for (const s of sessions) {
        const tu = s.token_usage
        if (!tu || typeof tu !== 'object') continue
        entries.push({
          key: s.id,
          usage: parseTokenUsagePayload(tu as Record<string, unknown>),
        })
      }
      if (entries.length > 0) {
        useAppStore.getState().hydrateSessionsTokenUsage(entries)
      }
    } catch {
      // store hydrate 失败不影响列表返回
    }

    return {
      sessions,
      session_warnings: data.session_warnings,
    }
  })().finally(() => {
    if (inFlightListSessions === promise) {
      inFlightListSessions = null
    }
  })

  inFlightListSessions = promise
  return promise
}

export async function createSession(title?: string, agentId?: string): Promise<Session> {
  console.log(`[API] createSession: title="${title}", agentId="${agentId}"`)
  const res = await fetch(`${API_BASE}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, agent_id: agentId }),
  })
  if (!res.ok) throw new Error('Failed to create session')
  const data = await res.json()
  console.log(`[API] createSession response: agent_id="${data.session?.agent_id}"`)
  return data.session
}

// ====== AskUserQuestion 阻塞等待的答案回流 ======

export interface AskAnswerItem {
  question: string
  answer: string
}

/** ask_user_question 卡片提交：把答案投递回正在挂起等待的工具循环。
 *  答案作为该 tool_call 的 tool_result 同轮回流，模型立即继续执行。
 *  返 404 = 后端没有这个 pending ask（页面刷新 / 后端重启 / 已超时），
 *  调用方应降级走"答案作为普通消息回流"旧路径（err.status === 404）。
 */
export async function submitAskAnswer(payload: {
  session_id: string
  ask_id: string
  tool_use_id?: string | null
  answers: AskAnswerItem[]
  cancelled?: boolean
  cancel_reason?: string | null
}): Promise<void> {
  const res = await noStoreFetch(`${API_BASE}/chat/ask/answer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const err = new Error(
      res.status === 404
        ? '等待已失效（页面刷新或超时），请重发消息'
        : `提交失败（HTTP ${res.status}）`,
    ) as Error & { status?: number }
    err.status = res.status
    throw err
  }
}

export type ToolPermissionDecision = 'allow' | 'deny' | 'allow_session'

export interface ToolPermissionRequestEvent {
  type: 'tool_permission_request'
  approval_id: string
  session_id: string
  agent_id?: string
  tool_name: string
  trace_id?: string
  title: string
  detail: string
  kind?: 'write' | 'command' | 'delete' | 'other'
}

/** 变更前确认（confirm）模式审批回流端点 */
export async function respondToolPermission(payload: {
  session_id: string
  approval_id: string
  decision: ToolPermissionDecision
}): Promise<void> {
  const res = await noStoreFetch(`${API_BASE}/chat/permission/respond`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok && res.status !== 404) {
    throw new Error(`提交权限审批失败（HTTP ${res.status}）`)
  }
}

/** 首次切入 / 启动恢复拉取的尾部消息条数（配合 ChatTimeline 25 条首屏窗口 + 余量） */
export const INITIAL_SESSION_PAGE_SIZE = 30

export interface GetSessionOptions {
  /** 尾部游标分页：仅返回最近 limit 条组装后消息 */
  limit?: number
  /** 向上翻页：返回严格早于 beforeIndex 的最多 limit 条消息 */
  beforeIndex?: number
}

const inFlightGetSession = new Map<string, Promise<Session>>()

export async function getSession(sessionId: string, options?: GetSessionOptions): Promise<Session> {
  const limit = options?.limit
  const beforeIndex = options?.beforeIndex
  const cacheKey = `${sessionId}|${limit ?? 'full'}|${beforeIndex ?? 'tail'}`
  const existing = inFlightGetSession.get(cacheKey)
  if (existing) return existing

  const params = new URLSearchParams()
  if (typeof limit === 'number' && limit > 0) params.set('limit', String(Math.floor(limit)))
  if (typeof beforeIndex === 'number' && beforeIndex >= 0) params.set('before_index', String(Math.floor(beforeIndex)))
  const qs = params.toString()
  const url = qs ? `${API_BASE}/sessions/${sessionId}?${qs}` : `${API_BASE}/sessions/${sessionId}`

  const promise = (async () => {
    const res = await noStoreFetch(url)
    if (!res.ok) throw new Error('Session not found')
    const data = await res.json()
    return data.session
  })().finally(() => {
    if (inFlightGetSession.get(cacheKey) === promise) {
      inFlightGetSession.delete(cacheKey)
    }
  })

  inFlightGetSession.set(cacheKey, promise)
  return promise
}

/** 列出指定 agent 名下的所有会话（轻量版，不 hydrate token_usage 到 store）。
 *  v4 (2026-05-22) 新增：替代旧 listDiaries 入口，给 MemoryPanel "会话浏览器" tab 用。
 *  后端 GET /sessions?agent_id=X 早已支持过滤；此 helper 仅做透薄包装并按
 *  updatedAt 倒序排列（最近活跃的在前）。
 *
 *  与 listSessions() 的区别：
 *  - 不 hydrate token_usage 到 store（避免污染当前活跃会话的 badge）
 *  - 按 updatedAt 倒序，便于 UI 直接渲染
 *  - 不抛 session_warnings（浏览用途，不参与决策）
 */
export interface SessionSearchSnippet {
  role: 'user' | 'assistant' | string
  content: string
  timestamp?: string | null
}

export interface SessionSearchHit {
  session_id: string
  title: string
  agent_id: string
  updated_at: string
  collab_type?: string | null
  metadata?: Record<string, unknown>
  match_type: 'content' | 'title' | 'both'
  snippets: SessionSearchSnippet[]
}

export interface SessionSearchResponse {
  query: string
  total: number
  results: SessionSearchHit[]
}

/** 跨会话全文检索（SQLite FTS5 正文命中 + 标题匹配）。 */
export async function searchSessions(
  query: string,
  options?: { limit?: number; agentId?: string; signal?: AbortSignal },
): Promise<SessionSearchResponse> {
  const q = query.trim()
  if (!q) return { query: '', total: 0, results: [] }
  const params = new URLSearchParams({ q })
  if (typeof options?.limit === 'number' && options.limit > 0) {
    params.set('limit', String(Math.floor(options.limit)))
  }
  if (options?.agentId) {
    params.set('agent_id', options.agentId)
  }
  const res = await noStoreFetch(`${API_BASE}/sessions/search?${params.toString()}`, {
    signal: options?.signal,
  })
  if (!res.ok) throw new Error('跨会话搜索失败')
  return res.json()
}

export async function listSessionsByAgent(agentId: string): Promise<Session[]> {
  const res = await noStoreFetch(`${API_BASE}/sessions?agent_id=${encodeURIComponent(agentId)}`)
  if (!res.ok) throw new Error('Failed to list sessions for agent')
  const data = await res.json()
  const sessions: Session[] = Array.isArray(data.sessions) ? data.sessions : []
  // 按 updatedAt 倒序。空字符串/undefined 排到最后。
  return sessions.slice().sort((a, b) => {
    const ta = a.updatedAt || ''
    const tb = b.updatedAt || ''
    if (!ta && !tb) return 0
    if (!ta) return 1
    if (!tb) return -1
    return ta < tb ? 1 : ta > tb ? -1 : 0
  })
}

export async function deleteSession(sessionId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/sessions/${sessionId}`, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to delete session')
}

/** 清除该角色下所有 main 会话的 per-session model override（session.model = null）。
 *  不清消息/token_usage/metadata。worker 子会话不动。 */
export async function clearAgentSessionModelOverrides(agentId: string): Promise<{ cleared: number; agent_id: string }> {
  const res = await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}/sessions/clear-model-override`, {
    method: 'POST',
  })
  if (!res.ok) throw new Error(`Failed to clear session model overrides: ${res.status}`)
  return res.json()
}

/** UI 层信号：清后通知 useChatModelManager 把内存 perSessionOverride 也清掉。
 *  detail.agentId 仅作日志，hook 直接清整个 map（其它 agent 的 session 切回去会
 *  从 session.model 重新种子，不影响）。 */
export const CLEAR_SESSION_MODEL_OVERRIDES_EVENT = 'liuruyan:clear-session-model-overrides'

/** UI 层信号：providers / models 目录有改动（新增/编辑/导入/删除 provider 或 model）。
 *  ProviderSettings.refresh() 成功后 dispatch；useChatModelManager 监听后重拉
 *  listModels()，让聊天界面下拉列表立即包含新加的模型，无需重启应用。 */
export const MODELS_CATALOG_CHANGED_EVENT = 'liuruyan:models-catalog-changed'

/** 截断会话消息：保留前 keep 条用户视角 message。
 *
 * 用于"编辑 user 消息后重发"和"回滚到某条消息"两个场景共用。后端会自动连带
 * 保留某 assistant turn 后跟随的 tool_result / image attachment 行（避免下次
 * LLM 调用 tool_use 没有 tool_result 配对而 400）。
 *
 * @param sessionId 会话 id
 * @param keep 保留的用户视角消息条数。0 = 清空。等价于"前端 messages 数组里
 *             被点击消息的 index"——messages[0..keep) 留下，messages[keep..) 删。
 * @returns ``{removed_lines, kept_visible, message_count}``
 */
export async function truncateSession(
  sessionId: string,
  keep: number,
): Promise<{ removed_lines: number; kept_visible: number; message_count: number }> {
  const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/truncate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keep }),
  })
  if (!res.ok) {
    let detail = `Failed to truncate session (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch { /* swallow */ }
    throw new Error(detail)
  }
  return res.json()
}

/** Phase 3 (v4 2026-05-22) L2 聊天编辑：编辑 messages[visibleIndex] 的文本内容。
 *
 *  payload 两种合法形态（对齐后端 `PATCH /sessions/{sid}/messages/{idx}`）：
 *  - user 消息：`{ content: "新文本" }`
 *  - assistant 消息：`{ block_patches: [{ block_index, type: 'text'|'thinking', content }] }`
 *    block_index 是该 assistant 消息 content 块数组中的下标；只能改 text/thinking，
 *    tool_use 块禁改（patch 指向 tool_use 块或 type 不匹配后端会 400）。
 *
 *  返回值的 `edited` 字段：
 *  - `true`：磁盘已更新，前端应重拉该 session 或基于返回数据更新 store
 *  - `false`（status='noop'）：内容相同 / 越界等情况，不算错
 */
export type EditMessagePayload =
  | { content: string }
  | { block_patches: Array<{ block_index: number; type: 'text' | 'thinking'; content: string }> }

export type EditMessageResponse = {
  status: 'success' | 'noop'
  session_id: string
  visible_index: number
  edited?: boolean
  role?: string
  fields_changed?: number
  reason?: string
}

export async function editSessionMessage(
  sessionId: string,
  visibleIndex: number,
  payload: EditMessagePayload,
): Promise<EditMessageResponse> {
  const url = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/messages/${visibleIndex}`
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    let detail = `Failed to edit message (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch { /* swallow */ }
    throw new Error(detail)
  }
  return res.json()
}

/** v5 (2026-05-26) 删除单条消息：对齐 Cherry "选哪条删哪条"。
 *
 *  - 删 user 普通消息：仅删该行
 *  - 删 assistant turn：连带删紧随其后的 tool_result / image artifact 行
 *    （永远不留孤儿 tool_use/tool_result 配对，下次 LLM 调用零 400 风险）
 *  - emotion/mask/worker 等非 message 行保留
 *
 *  返回值的 `status`：
 *  - `'success'`：磁盘已更新，前端应重拉该 session
 *  - `'noop'`：visible_index 越界等情况，不算错
 */
export type DeleteMessageResponse = {
  status: 'success' | 'noop'
  session_id: string
  visible_index: number
  deleted?: boolean
  role?: string
  removed_lines?: number
  message_count?: number
  reason?: string
}

export async function deleteSessionMessage(
  sessionId: string,
  visibleIndex: number,
): Promise<DeleteMessageResponse> {
  const url = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/messages/${visibleIndex}`
  const res = await fetch(url, { method: 'DELETE' })
  if (!res.ok) {
    let detail = `Failed to delete message (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch { /* swallow */ }
    throw new Error(detail)
  }
  return res.json()
}

export async function updateSessionTitle(sessionId: string, title: string): Promise<Session> {
  const res = await fetch(`${API_BASE}/sessions/${sessionId}/title`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  if (!res.ok) throw new Error('Failed to update title')
  const data = await res.json()
  return data.session
}

/** 获取同角色其他会话的感知信息 */
export async function getSessionAwareness(sessionId: string): Promise<{ session_id: string; peers: PeerAwareness[] }> {
  const res = await fetch(`${API_BASE}/sessions/${sessionId}/awareness`)
  if (!res.ok) throw new Error('Failed to get awareness')
  return res.json()
}

/** 重新激活空闲会话 */
export async function reactivateSession(sessionId: string): Promise<Session> {
  const res = await fetch(`${API_BASE}/sessions/${sessionId}/reactivate`, { method: 'POST' })
  if (!res.ok) throw new Error('Failed to reactivate session')
  const data = await res.json()
  return data.session
}

// ====== 会话工作区绑定与 @ 上下文检索 ======

export interface SessionStoragePathInfo {
  session_id: string
  session_dir: string
  dir_exists: boolean
  transcript_path: string
  transcript_exists: boolean
  session_meta_path: string
  meta_exists: boolean
  /** 优先指向 transcript.jsonl（存在时），否则回落至 session_dir */
  primary_path: string
  workspace_path?: string | null
  outputs_dir?: string | null
  outputs_exists?: boolean
}

export async function getSessionStoragePath(sessionId: string): Promise<SessionStoragePathInfo> {
  const res = await noStoreFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/path`)
  if (!res.ok) {
    let detail = `获取会话路径失败 (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch { /* swallow */ }
    throw new Error(detail)
  }
  return res.json()
}

export async function openSessionFolder(
  sessionId: string,
): Promise<{ success: boolean; path?: string; error?: string }> {
  const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/open-folder`, {
    method: 'POST',
  })
  if (!res.ok) {
    let detail = `打开会话目录失败 (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch { /* swallow */ }
    throw new Error(detail)
  }
  return res.json()
}

export interface SessionWorkspaceState {
  session_id: string
  workspace_path: string | null
}

export async function getSessionWorkspace(sessionId: string): Promise<SessionWorkspaceState> {
  const res = await noStoreFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/workspace`)
  if (!res.ok) throw new Error('获取会话工作区失败')
  return res.json()
}

export async function updateSessionWorkspace(
  sessionId: string,
  workspacePath: string | null,
): Promise<SessionWorkspaceState> {
  const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/workspace`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspace_path: workspacePath }),
  })
  if (!res.ok) throw new Error('保存会话工作区失败')
  return res.json()
}

/** 单条 @ 上下文检索候选项，types 见后端 backend/scope_item.py。 */
export type ScopeItemType = 'file' | 'directory' | 'code_context' | 'rule' | 'code_map'

export interface ScopeItem {
  type: ScopeItemType
  path: string
  label?: string
  line_range?: [number, number]
  /** directory 类型：一级 entries 数（不递归）。前端用于显示条目计数与大目录警告。只统计一级。 */
  entries_count?: number
}

/** @ mention 候选检索（上下文范围检索机制）。 */
export async function matchScopeItems(
  query: string,
  options: { types?: ScopeItemType[]; limit?: number; signal?: AbortSignal } = {},
): Promise<ScopeItem[]> {
  const body: Record<string, unknown> = { query }
  if (options.types) body.types = options.types
  if (typeof options.limit === 'number') body.limit = options.limit
  const res = await fetch(`${API_BASE}/context/scope/match`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: options.signal,
  })
  if (!res.ok) throw new Error('scope 检索失败')
  const data = (await res.json()) as { items: ScopeItem[] }
  return data.items || []
}

// ====== Goal 模式前端 API ======

export interface GoalIteration {
  iteration_index: number
  next_action: string
  evidence: string[]
  summary: string
  timestamp: number
}

export interface GoalState {
  goal_id: string
  session_id: string
  objective: string
  status: 'none' | 'active' | 'paused' | 'completed' | 'blocked'
  max_turns: number
  used_turns: number
  consecutive_stagnations: number
  created_at: number
  updated_at: number
  iterations: GoalIteration[]
  blocked_reason?: string | null
  final_evidence?: string[]
}

export async function getSessionGoal(sessionId: string): Promise<GoalState | null> {
  const res = await noStoreFetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/goal`)
  if (!res.ok) return null
  const data = await res.json()
  return data.goal || null
}

export async function updateSessionGoal(
  sessionId: string,
  payload: { action: 'set' | 'pause' | 'resume' | 'clear'; objective?: string; max_turns?: number }
): Promise<GoalState | null> {
  const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/goal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) throw new Error('操作目标失败')
  const data = await res.json()
  return data.goal || null
}

export interface CouncilBriefResponse {
  ok: boolean
  used_llm: boolean
  turns_covered: number
  brief: string
  fallback_reason?: string
}

/** 按需调用后端模型，将整场单聊提炼为结构化的议事厅评审背景与问题 */
export async function generateSessionCouncilBrief(
  sessionId: string,
  playbookLabel?: string | null,
): Promise<CouncilBriefResponse> {
  const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/council-brief`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ playbook_label: playbookLabel || null }),
  })
  if (!res.ok) {
    let detail = `提炼评审背景失败 (HTTP ${res.status})`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch { /* swallow */ }
    throw new Error(detail)
  }
  return res.json()
}
