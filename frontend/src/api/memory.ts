import { API_BASE } from './base'
import { noStoreFetch } from './http'
import type { DiaryEntry } from './chatTypes'

// ====== 记忆系统 ======
export interface MemoryRequest {
  content: string
  memory_type?: string
}

export async function addMemory(req: MemoryRequest, agentId?: string): Promise<void> {
  const res = await fetch(`${API_BASE}/memory`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: req.content, memory_type: req.memory_type || 'diary', agent_id: agentId }),
  })
  if (!res.ok) throw new Error('Failed to add memory')
}

export async function getTodayMemory(agentId?: string): Promise<{ date: string; content: string }> {
  const url = agentId ? `${API_BASE}/memory/today?agent_id=${agentId}` : `${API_BASE}/memory/today`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Failed')
  return res.json()
}

export async function getLongTermMemory(agentId?: string): Promise<{ content: string }> {
  const url = agentId ? `${API_BASE}/memory/long-term?agent_id=${agentId}` : `${API_BASE}/memory/long-term`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Failed')
  return res.json()
}

export async function listDiaries(agentId?: string): Promise<{ diaries: DiaryEntry[] }> {
  const url = agentId ? `${API_BASE}/memory/diaries?agent_id=${agentId}` : `${API_BASE}/memory/diaries`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Failed')
  return res.json()
}

export async function getDiary(date: string, agentId?: string): Promise<{ date: string; content: string }> {
  const url = agentId ? `${API_BASE}/memory/diary/${date}?agent_id=${agentId}` : `${API_BASE}/memory/diary/${date}`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Diary not found')
  return res.json()
}

export async function updateDiary(date: string, content: string, agentId?: string): Promise<void> {
  const url = agentId ? `${API_BASE}/memory/diary/${date}?agent_id=${agentId}` : `${API_BASE}/memory/diary/${date}`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!res.ok) throw new Error('Failed to update diary')
}

export async function updateLongTermMemory(content: string, agentId?: string): Promise<void> {
  const url = agentId ? `${API_BASE}/memory/long-term?agent_id=${agentId}` : `${API_BASE}/memory/long-term`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!res.ok) throw new Error('Failed to update long-term memory')
}

export async function getReflections(agentId?: string): Promise<{ content: string }> {
  const url = agentId ? `${API_BASE}/memory/reflections?agent_id=${agentId}` : `${API_BASE}/memory/reflections`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Failed to get reflections')
  return res.json()
}

export async function getTempStats(agentId?: string): Promise<{ total: number; burning: number; warm: number; cold: number; unlabeled: number }> {
  const url = agentId ? `${API_BASE}/memory/temp-stats?agent_id=${agentId}` : `${API_BASE}/memory/temp-stats`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Failed to get temp stats')
  return res.json()
}

export async function getMemoryReport(agentId?: string): Promise<any> {
  const url = agentId ? `${API_BASE}/memory/report?agent_id=${agentId}` : `${API_BASE}/memory/report`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Failed to get memory report')
  return res.json()
}

/** 保存 REFLECTIONS.md 内容 */
export async function saveReflections(content: string, agentId?: string): Promise<{ ok: boolean; message: string }> {
  const res = await fetch(`${API_BASE}/memory/reflections`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, agent_id: agentId || 'default' }),
  })
  if (!res.ok) throw new Error('Failed to save reflections')
  return res.json()
}

/** 删除 REFLECTIONS 中的某条洞察（按索引） */
export async function deleteReflectionItem(index: number, agentId?: string): Promise<{ ok: boolean; message: string }> {
  const res = await fetch(`${API_BASE}/memory/reflections/${agentId || 'default'}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ index }),
  })
  if (!res.ok) throw new Error('Failed to delete reflection item')
  return res.json()
}

/** 获取用户画像 USER.md */
export async function getUserProfile(agentId?: string): Promise<{ content: string }> {
  const url = agentId ? `${API_BASE}/memory/user?agent_id=${agentId}` : `${API_BASE}/memory/user`
  const res = await fetch(url)
  if (!res.ok) throw new Error('Failed to get user profile')
  return res.json()
}

/** 更新用户画像 USER.md */
export async function updateUserProfile(content: string, agentId?: string): Promise<{ ok: boolean }> {
  const url = agentId ? `${API_BASE}/memory/user?agent_id=${agentId}` : `${API_BASE}/memory/user`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!res.ok) throw new Error('Failed to update user profile')
  return res.json()
}

/** 重置用户画像为默认模板 */
export async function resetUserProfile(agentId?: string): Promise<{ ok: boolean; content: string }> {
  const url = agentId ? `${API_BASE}/memory/user/reset?agent_id=${agentId}` : `${API_BASE}/memory/user/reset`
  const res = await fetch(url, { method: 'POST' })
  if (!res.ok) throw new Error('Failed to reset user profile')
  return res.json()
}

export interface UserProfileHistoryItem {
  id: string
  ts: string
  insight: string
  reason?: string
  session_id?: string
  kind?: string
  prev_chars?: number
  new_chars?: number
}

/** 获取用户画像演进历史 */
export async function getUserProfileHistory(
  agentId?: string,
  limit = 20,
): Promise<{ history: UserProfileHistoryItem[] }> {
  const qs = new URLSearchParams({ limit: String(limit) })
  if (agentId) qs.set('agent_id', agentId)
  const res = await fetch(`${API_BASE}/memory/user/history?${qs.toString()}`)
  if (!res.ok) throw new Error('Failed to get user profile history')
  return res.json()
}

/** 回滚用户画像到指定历史条目修改前 */
export async function rollbackUserProfile(
  entryId: string,
  agentId?: string,
): Promise<{ ok: boolean; content: string }> {
  const url = agentId
    ? `${API_BASE}/memory/user/rollback/${encodeURIComponent(entryId)}?agent_id=${agentId}`
    : `${API_BASE}/memory/user/rollback/${encodeURIComponent(entryId)}`
  const res = await fetch(url, { method: 'POST' })
  if (!res.ok) throw new Error('Failed to rollback user profile')
  return res.json()
}

/** 手动补充一条偏好/习惯认知并智能融合进 USER.md */
export async function evolveUserProfile(
  insight: string,
  agentId?: string,
  reason?: string,
): Promise<{ ok: boolean; updated: boolean; skipped_reason?: string; content: string }> {
  const url = agentId ? `${API_BASE}/memory/user/evolve?agent_id=${agentId}` : `${API_BASE}/memory/user/evolve`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ insight, reason: reason || '', agent_id: agentId }),
  })
  if (!res.ok) throw new Error('Failed to evolve user profile')
  return res.json()
}


// ====== v5 项目命名空间（2026-10-24，跨项目记忆隔离）======

export interface ProjectNamespace {
  id: string
  name: string
  aliases: string[]
  workspace_path: string | null
  summary: string
  status: 'active' | 'archived'
  created_at: string
  updated_at: string
}

export interface TimelineEntry {
  ts?: string
  event?: string
  decision?: string
  cognition?: string
  detail?: string
  topic?: string
  tags?: string[]
  temperature?: 'burning' | 'warm' | 'cold' | string
  session_id?: string
  [key: string]: unknown
}

export interface NamespaceTopic {
  name: string
  filename: string
  summary: string
  chars: number
  updated_at: string
  links?: string[]
}

export interface AnchorDriftItem {
  path: string
  symbol?: string
  raw?: string
  reason?: string
  file_mtime?: number
  source?: string
}

export interface AnchorDriftReport {
  total: number
  fresh: AnchorDriftItem[]
  drifted: AnchorDriftItem[]
  missing: AnchorDriftItem[]
  status: 'none' | 'clean' | 'drifted' | 'missing'
}

export interface TopicLinkGraph {
  outgoing: Record<string, string[]>
  incoming: Record<string, string[]>
  cross_project: Array<{ source: string; ns: string; topic: string }>
  broken: Array<{ source: string; target: string }>
}

export interface ArchivedNamespaceBackup {
  folder_name: string
  base_id: string
  name: string
  summary: string
  timeline_count: number
  archived_at: string
}

export interface NamespaceListResult {
  active: boolean
  namespaces: ProjectNamespace[]
  stats?: {
    active: boolean
    count: number
    active_count?: number
    archived_count?: number
    global_chars: number
    total_card_chars?: number
    total_timeline_count?: number
    total_topic_count?: number
    cards: Record<string, { chars: number; timeline_count?: number; topic_count?: number; name: string; status?: string }>
  }
}

export interface NamespaceDetail {
  namespace: ProjectNamespace
  card: string
  card_drift?: AnchorDriftReport | null
  topics?: NamespaceTopic[]
  topic_links?: TopicLinkGraph
  timeline: TimelineEntry[]
  timeline_total?: number
}

/** 项目注册表。active=false 表示未启用命名空间（无 REGISTRY.json）。 */
export async function listNamespaces(agentId?: string): Promise<NamespaceListResult> {
  const url = agentId ? `${API_BASE}/memory/namespaces?agent_id=${agentId}` : `${API_BASE}/memory/namespaces`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('Failed to list namespaces')
  return res.json()
}

/** 注册新项目（首个项目创建时自动启用命名空间模式）。 */
export async function createNamespace(
  name: string,
  options?: { aliases?: string[]; workspacePath?: string | null; agentId?: string },
): Promise<{ namespace: ProjectNamespace; active: boolean }> {
  const res = await fetch(`${API_BASE}/memory/namespaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      aliases: options?.aliases ?? [],
      workspace_path: options?.workspacePath ?? null,
      agent_id: options?.agentId ?? null,
    }),
  })
  if (!res.ok) throw new Error('Failed to create namespace')
  return res.json()
}

/** 更新项目元数据（名称/别名/工作区锚/一行摘要/归档状态）。 */
export async function updateNamespace(
  nsId: string,
  patch: {
    name?: string
    aliases?: string[]
    workspace_path?: string | null
    summary?: string
    status?: 'active' | 'archived'
    agentId?: string
  },
): Promise<{ namespace: ProjectNamespace }> {
  const { agentId, ...rest } = patch
  const res = await fetch(`${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...rest, agent_id: agentId ?? null }),
  })
  if (!res.ok) throw new Error('Failed to update namespace')
  return res.json()
}

/** 注销项目（数据归档到 _archived/，不物理删除）。 */
export async function deleteNamespace(nsId: string, agentId?: string): Promise<{ ok?: boolean; status?: string }> {
  const url = agentId
    ? `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}?agent_id=${agentId}`
    : `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}`
  const res = await fetch(url, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to delete namespace')
  return res.json()
}

/** 项目详情：注册表项 + 状态卡 + timeline（支持分页与搜索）。 */
export async function getNamespace(
  nsId: string,
  agentId?: string,
  options?: { timelineLimit?: number; timelineOffset?: number; q?: string; newestFirst?: boolean },
): Promise<NamespaceDetail> {
  const params = new URLSearchParams()
  if (agentId) params.set('agent_id', agentId)
  if (options?.timelineLimit !== undefined) params.set('timeline_limit', String(options.timelineLimit))
  if (options?.timelineOffset !== undefined) params.set('timeline_offset', String(options.timelineOffset))
  if (options?.q) params.set('q', options.q)
  if (options?.newestFirst !== undefined) params.set('newest_first', String(options.newestFirst))
  const qs = params.toString()
  const url = `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}${qs ? `?${qs}` : ''}`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('Failed to get namespace')
  return res.json()
}

/** 覆写项目状态卡（记忆面板手动编辑）。 */
export async function updateNamespaceCard(
  nsId: string,
  card: string,
  agentId?: string,
): Promise<{ ok: boolean; namespace?: ProjectNamespace }> {
  const url = agentId
    ? `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/card?agent_id=${agentId}`
    : `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/card`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: card }),
  })
  if (!res.ok) throw new Error('Failed to update namespace card')
  return res.json()
}

/** 从 timeline.jsonl 重算项目状态卡（物化视图重建）。 */
export async function rebuildNamespaceCard(
  nsId: string,
  options?: { agentId?: string; useLlm?: boolean },
): Promise<{ ok: boolean; card: string; namespace?: ProjectNamespace }> {
  const res = await fetch(`${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/rebuild-card`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agent_id: options?.agentId ?? null,
      use_llm: options?.useLlm ?? true,
    }),
  })
  if (!res.ok) throw new Error('Failed to rebuild namespace card')
  return res.json()
}

/** 列出 _archived/ 中被注销的项目备份。 */
export async function listArchivedNamespaces(
  agentId?: string,
): Promise<{ archived: ArchivedNamespaceBackup[] }> {
  const url = agentId
    ? `${API_BASE}/memory/namespaces-archived?agent_id=${agentId}`
    : `${API_BASE}/memory/namespaces-archived`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('Failed to list archived namespaces')
  return res.json()
}

/** 从 _archived/ 恢复被注销的项目。 */
export async function restoreArchivedNamespace(
  folderName: string,
  agentId?: string,
): Promise<{ ok: boolean; namespace: ProjectNamespace }> {
  const url = agentId
    ? `${API_BASE}/memory/namespaces-archived/${encodeURIComponent(folderName)}/restore?agent_id=${agentId}`
    : `${API_BASE}/memory/namespaces-archived/${encodeURIComponent(folderName)}/restore`
  const res = await fetch(url, { method: 'POST' })
  if (!res.ok) throw new Error('Failed to restore archived namespace')
  return res.json()
}

/** 读取项目下单个专题树叉正文。 */
export async function getNamespaceTopic(
  nsId: string,
  topicName: string,
  agentId?: string,
): Promise<{ topic: string; content: string; drift?: AnchorDriftReport | null }> {
  const url = agentId
    ? `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/topics/${encodeURIComponent(topicName)}?agent_id=${agentId}`
    : `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/topics/${encodeURIComponent(topicName)}`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('Failed to load topic')
  return res.json()
}

/** 创建或更新项目下单个专题树叉正文。 */
export async function updateNamespaceTopic(
  nsId: string,
  topicName: string,
  content: string,
  agentId?: string,
): Promise<{ ok: boolean; topic: string; topics: NamespaceTopic[] }> {
  const url = agentId
    ? `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/topics/${encodeURIComponent(topicName)}?agent_id=${agentId}`
    : `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/topics/${encodeURIComponent(topicName)}`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!res.ok) throw new Error('Failed to save topic')
  return res.json()
}

/** 删除项目下单个专题树叉。 */
export async function deleteNamespaceTopic(
  nsId: string,
  topicName: string,
  agentId?: string,
): Promise<{ ok: boolean; topics: NamespaceTopic[] }> {
  const url = agentId
    ? `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/topics/${encodeURIComponent(topicName)}?agent_id=${agentId}`
    : `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/topics/${encodeURIComponent(topicName)}`
  const res = await fetch(url, { method: 'DELETE' })
  if (!res.ok) throw new Error('Failed to delete topic')
  return res.json()
}

/** 合并或重命名专题树叉。 */
export async function mergeNamespaceTopics(
  nsId: string,
  sourceTopic: string,
  targetTopic: string,
  options?: { mergedContent?: string; agentId?: string },
): Promise<{ ok: boolean; target_topic: string; topics: NamespaceTopic[] }> {
  const res = await fetch(
    `${API_BASE}/memory/namespaces/${encodeURIComponent(nsId)}/topics/merge`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_topic: sourceTopic,
        target_topic: targetTopic,
        merged_content: options?.mergedContent,
        agent_id: options?.agentId ?? null,
      }),
    },
  )
  if (!res.ok) throw new Error('Failed to merge topics')
  return res.json()
}

/** 全局层（关系里程碑 + 跨项目认知）GLOBAL.md。 */
export async function getGlobalMemory(agentId?: string): Promise<{ content: string }> {
  const url = agentId ? `${API_BASE}/memory/global?agent_id=${agentId}` : `${API_BASE}/memory/global`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('Failed to get global memory')
  return res.json()
}

export async function updateGlobalMemory(content: string, agentId?: string): Promise<{ ok: boolean }> {
  const url = agentId ? `${API_BASE}/memory/global?agent_id=${agentId}` : `${API_BASE}/memory/global`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  if (!res.ok) throw new Error('Failed to update global memory')
  return res.json()
}

/** 绑定/解绑会话的项目命名空间。null = 解绑。 */
export async function setSessionProject(
  sessionId: string,
  namespace: string | null,
  agentId?: string,
): Promise<{ session_id: string; project_namespace: string | null }> {
  const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/project`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ namespace, agent_id: agentId ?? null }),
  })
  if (!res.ok) throw new Error('Failed to set session project')
  return res.json()
}


// ====== AutoDream 睡眠记忆整合 & 记忆中枢健康遥测 ======

export interface DreamConfig {
  auto_enabled: boolean
  online_refine_enabled?: boolean
  provider_id: string
  model: string
  min_interval_hours: number
  min_new_sessions: number
}

export interface DreamStatus {
  agent_id: string
  governance_tier: 'frontier' | 'standard' | 'light' | string
  auto_enabled: boolean
  dream_model: string | null
  dream_provider: string | null
  last_dream_at: number | null
  last_dream_id: string | null
  last_status: string
  runs_count: number
  hours_since_last: number | null
  uncovered_sessions: number
  gate: {
    min_interval_hours: number
    min_new_sessions: number
    ready: boolean
  }
}

export interface DreamAuditProject {
  ns_id: string
  name: string
  card_chars: number
  bloated_card: boolean
  topic_count: number
  excess_topics: boolean
  overlap_pairs: Array<{ a: string; b: string; similarity: number }>
  broken_links: Array<{ source: string; target: string }>
  drifted_anchors: AnchorDriftItem[]
  missing_anchors: AnchorDriftItem[]
}

export interface DreamAudit {
  ns_active: boolean
  uncovered_session_count: number
  reflections_lines: number
  reflections_chars: number
  bloated_reflections: boolean
  reflections_v2_managed?: boolean
  reflections_v2_count?: number
  reflections_v2_needs_consolidate?: boolean
  bloated_global: boolean
  projects: DreamAuditProject[]
}

export interface DreamRunReport {
  ok: boolean
  dry_run?: boolean
  skipped?: boolean
  reason?: string
  would_change?: boolean
  audit?: DreamAudit
  dream_id?: string
  kind?: string
  agent_id?: string
  ts?: string
  sessions_scanned?: number
  harvested?: number
  topics_merged?: number
  broken_links_fixed?: number
  kv_decayed?: number
  actions?: string[]
  can_rollback?: boolean
  summary?: string
}

export interface DreamHistoryItem {
  dream_id: string
  kind?: 'dream' | 'rollback' | string
  target_dream_id?: string
  ts?: string
  sessions_scanned?: number
  harvested?: number
  topics_merged?: number
  broken_links_fixed?: number
  kv_decayed?: number
  actions?: string[]
  restored_files?: number
  removed_files?: number
  can_rollback?: boolean
  summary?: string
}

export interface MemoryTelemetryResponse {
  agent_id: string
  telemetry: {
    searches: number
    total_returned: number
    total_citations: number
    citation_rate: number
    drift_alerts: number
    tracked_items: number
    top_cited: Array<{ id: string; cited: number; returned: number }>
    unread_candidates: Array<{ id: string; returned: number }>
  }
  dream: DreamStatus
  dream_config: DreamConfig
  refine_queue: {
    pending?: number
    running?: number
    done?: number
    failed?: number
  }
  governance: {
    model: string | null
    tier: 'frontier' | 'standard' | 'light' | string
    topics_soft_limit: number
    allow_wiki_linking: boolean
    prompt_style: string
  }
}

export async function getDreamConfig(): Promise<DreamConfig> {
  const res = await noStoreFetch(`${API_BASE}/memory/dream/config`)
  if (!res.ok) throw new Error('Failed to load dream config')
  return res.json()
}

export async function updateDreamConfig(patch: Partial<DreamConfig>): Promise<DreamConfig> {
  const res = await fetch(`${API_BASE}/memory/dream/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  })
  if (!res.ok) throw new Error('Failed to update dream config')
  return res.json()
}

export async function getDreamStatus(agentId?: string): Promise<DreamStatus> {
  const url = agentId
    ? `${API_BASE}/memory/dream/status?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/dream/status`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('Failed to get dream status')
  return res.json()
}

export async function runMemoryDream(options?: {
  agentId?: string
  useLlm?: boolean
  dryRun?: boolean
  force?: boolean
}): Promise<DreamRunReport> {
  const res = await fetch(`${API_BASE}/memory/dream/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agent_id: options?.agentId ?? null,
      use_llm: options?.useLlm ?? true,
      dry_run: options?.dryRun ?? false,
      force: options?.force ?? true,
    }),
  })
  if (!res.ok) throw new Error('Failed to run AutoDream')
  return res.json()
}

export async function listDreamHistory(
  agentId?: string,
  limit = 20,
): Promise<{ history: DreamHistoryItem[] }> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (agentId) params.set('agent_id', agentId)
  const res = await noStoreFetch(`${API_BASE}/memory/dream/history?${params.toString()}`)
  if (!res.ok) throw new Error('Failed to list dream history')
  return res.json()
}

export async function rollbackMemoryDream(
  dreamId: string,
  agentId?: string,
): Promise<{ ok: boolean; dream_id: string; restored_files: number; removed_files: number }> {
  const url = agentId
    ? `${API_BASE}/memory/dream/rollback/${encodeURIComponent(dreamId)}?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/dream/rollback/${encodeURIComponent(dreamId)}`
  const res = await fetch(url, { method: 'POST' })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.detail || '回滚失败')
  }
  return res.json()
}

export async function getMemoryTelemetry(agentId?: string): Promise<MemoryTelemetryResponse> {
  const url = agentId
    ? `${API_BASE}/memory/telemetry?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/telemetry`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('Failed to get memory telemetry')
  return res.json()
}


// ====== 第一人称伙伴印象记忆（Peer Memory）======

export type PeerFamiliarityStage = 'stranger' | 'acquaintance' | 'familiar' | 'close'

export interface PeerImpressionAnchor {
  date: string
  topic: string
  note: string
}

export interface PeerImpressionItem {
  peer_id: string
  peer_name: string
  co_sessions: number
  stage: PeerFamiliarityStage
  stage_label: string
  stage_override?: PeerFamiliarityStage | null
  initial_note: string
  impression: string
  strengths: string[]
  anchors: PeerImpressionAnchor[]
  recent_topics: string[]
  observed_roles: string[]
  last_collab_at?: string | null
  updated_at?: string | null
  updated_by?: string | null
}

export interface PeerImpressionsResponse {
  agent_id: string
  known_count: number
  total_count: number
  peers: PeerImpressionItem[]
}

export async function getPeerImpressions(
  agentId?: string,
  includeStrangers = true,
): Promise<PeerImpressionsResponse> {
  const params = new URLSearchParams({ include_strangers: String(includeStrangers) })
  if (agentId) params.set('agent_id', agentId)
  const res = await noStoreFetch(`${API_BASE}/memory/peers?${params.toString()}`)
  if (!res.ok) throw new Error('Failed to get peer impressions')
  return res.json()
}

export async function updatePeerImpression(
  peerId: string,
  payload: {
    peer_name?: string
    impression?: string
    initial_note?: string
    strengths?: string[]
    stage_override?: string | null
    clear_stage_override?: boolean
  },
  agentId?: string,
): Promise<{ ok: boolean; peer: PeerImpressionItem }> {
  const url = agentId
    ? `${API_BASE}/memory/peers/${encodeURIComponent(peerId)}?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/peers/${encodeURIComponent(peerId)}`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.detail || '更新伙伴印象失败')
  }
  return res.json()
}

export async function resetPeerImpression(
  peerId: string,
  agentId?: string,
): Promise<{ ok: boolean; removed: boolean; peer_id: string }> {
  const url = agentId
    ? `${API_BASE}/memory/peers/${encodeURIComponent(peerId)}?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/peers/${encodeURIComponent(peerId)}`
  const res = await fetch(url, { method: 'DELETE' })
  if (!res.ok) throw new Error('重置伙伴印象失败')
  return res.json()
}


// ====== 结构化行为准则与错题本（Reflection Lessons v2）======

export type ReflectionLessonCategory = 'pitfall' | 'collab' | 'style'

export interface ReflectionLesson {
  id: string
  category: ReflectionLessonCategory
  category_label: string
  trigger: string
  rule: string
  evidence: string
  pinned: boolean
  hits: number
  source: string
  created_at: string
  updated_at: string
}

export interface ReflectionLessonsResponse {
  agent_id: string
  total: number
  max_lessons: number
  lessons: ReflectionLesson[]
  legacy_markdown: string
}

export async function getReflectionLessons(agentId?: string): Promise<ReflectionLessonsResponse> {
  const url = agentId
    ? `${API_BASE}/memory/reflections/lessons?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/reflections/lessons`
  const res = await noStoreFetch(url)
  if (!res.ok) throw new Error('获取行为准则失败')
  return res.json()
}

export async function createReflectionLesson(
  payload: {
    category: ReflectionLessonCategory
    trigger: string
    rule: string
    evidence?: string
    pinned?: boolean
    lesson_id?: string
  },
  agentId?: string,
): Promise<{ ok: boolean; action: string; lesson: ReflectionLesson; total: number; max_lessons: number }> {
  const url = agentId
    ? `${API_BASE}/memory/reflections/lessons?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/reflections/lessons`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.detail || '保存行为准则失败')
  }
  return res.json()
}

export async function updateReflectionLesson(
  lessonId: string,
  payload: {
    category?: ReflectionLessonCategory
    trigger?: string
    rule?: string
    evidence?: string
    pinned?: boolean
  },
  agentId?: string,
): Promise<{ ok: boolean; lesson: ReflectionLesson }> {
  const url = agentId
    ? `${API_BASE}/memory/reflections/lessons/${encodeURIComponent(lessonId)}?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/reflections/lessons/${encodeURIComponent(lessonId)}`
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.detail || '更新行为准则失败')
  }
  return res.json()
}

export async function deleteReflectionLesson(
  lessonId: string,
  agentId?: string,
): Promise<{ ok: boolean; deleted_id: string }> {
  const url = agentId
    ? `${API_BASE}/memory/reflections/lessons/${encodeURIComponent(lessonId)}?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/reflections/lessons/${encodeURIComponent(lessonId)}`
  const res = await fetch(url, { method: 'DELETE' })
  if (!res.ok) throw new Error('删除行为准则失败')
  return res.json()
}

export async function clearLegacyReflections(agentId?: string): Promise<{ ok: boolean }> {
  const url = agentId
    ? `${API_BASE}/memory/reflections/clear-legacy?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/memory/reflections/clear-legacy`
  const res = await fetch(url, { method: 'POST' })
  if (!res.ok) throw new Error('清空旧版反思失败')
  return res.json()
}
