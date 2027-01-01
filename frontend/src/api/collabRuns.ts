import { API_BASE } from './base'

export type CollabRunPhase =
  | 'running'
  | 'paused'
  | 'waiting_user'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type CollabMemberStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'waiting_peer'
  | 'waiting_user'
  | 'paused'
  | 'failed'

export interface CollabRunUsageCounters {
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  total_tokens: number
  budget_tokens: number
  cache_hit_rate: number
  wakes: number
}

export type CollabExhaustedLimit = 'budget_tokens' | 'wakes' | 'wall_seconds'

export interface CollabRunUsage {
  limits: {
    max_budget_tokens: number
    warn_ratio: number
    max_wakes: number
    max_concurrent: number
    max_wall_seconds: number
  }
  total: CollabRunUsageCounters
  started_at: number
  warn_emitted: boolean
  exhausted_reason: string | null
  exhausted_limits?: CollabExhaustedLimit[]
  elapsed_seconds: number
}

export interface CollabMemberActiveTool {
  name: string
  args_preview: string
  tool_use_id?: string
  started_at?: number
}

export type CollabTaskReviewState = 'pending_review' | 'accepted' | 'takeover'

export interface CollabRunMember {
  agent_id: string
  name: string
  role: string
  model?: string | null
  is_lead: boolean
  status: CollabMemberStatus
  status_label: string
  note: string
  latest_action?: string
  tool_calls_count?: number
  active_tool?: CollabMemberActiveTool | null
  last_reply: string
  last_error?: string | null
  paused_by_user: boolean
  wait: {
    pending: string[]
    pending_labels: string[]
    mode: 'all' | 'any'
    reason: string
  } | null
  tasks: Array<{
    id: string
    title: string
    status: string
    review_state?: CollabTaskReviewState | null
  }>
  usage: CollabRunUsageCounters
  last_active_at: number
}

export interface CollabRunLink {
  from_id: string
  from_name: string
  to_id: string
  to_name: string
  kind: 'waiting' | 'artifact' | 'message'
  label: string
  ts: number
  active: boolean
}

export interface CollabRunIncompleteTask {
  id: string
  title: string
  status: string
  owner_id?: string | null
  owner_name?: string
}

export interface CollabStaleReference {
  agent_id: string
  member_name: string
  artifact_name: string
  read_version: number
  latest_version: number
}

export interface CollabActiveWait {
  from_id: string
  from_name: string
  pending: string[]
  pending_labels: string[]
  mode: 'all' | 'any'
  reason: string
}

export interface CollabExchangeItem {
  id: string
  round_index?: number
  kind: 'peer' | 'report' | 'lead_sync'
  is_group?: boolean
  from_id: string
  from_name: string
  to_id: string
  to_name: string
  to_ids?: string[]
  to_names?: string[]
  participant_ids?: string[]
  participant_names?: string[]
  messages?: Array<{
    seq: number
    ts: number
    from_id: string
    from_name: string
    preview: string
    artifact_refs: string[]
  }>
  seq: number
  latest_seq: number
  ts: number
  latest_ts: number
  preview: string
  artifact_refs: string[]
  message_count: number
  status: 'with_artifact' | 'exchanged' | 'sent' | 'responded'
  response_seq: number | null
  response_ts: number | null
  response_preview: string | null
  response_artifacts: string[]
  triggered_artifact: {
    name: string
    version: number
    summary: string
  } | null
}

export interface CollabArtifactRevision {
  seq: number
  ts: number
  name: string
  version: number
  prev_version: number
  author_id: string
  author_name: string
  summary: string
}

export interface CollabRunCollaborations {
  active_waits: CollabActiveWait[]
  exchanges: CollabExchangeItem[]
  peer_count: number
  visible_peer_count?: number
  revisions: CollabArtifactRevision[]
  total_exchanges: number
  visible_exchanges?: number
}

export interface CollabMemberTraceEntry {
  kind: 'wake_start' | 'tool_call' | 'tool_result' | 'wake_end' | string
  wake?: number
  ts: number
  trigger?: string
  messages?: number
  tool_use_id?: string
  name?: string
  args_preview?: string
  args?: Record<string, unknown>
  result_preview?: string
  is_error?: boolean
  duration_ms?: number | null
  status?: string
  interrupted?: boolean
  text?: string
  thinking?: string
  error?: string
  usage?: {
    input_tokens?: number
    cached_input_tokens?: number
    output_tokens?: number
  }
}

export interface CollabMemberActiveWake {
  wake: number
  started_at: number
  trigger: string
  text: string
  thinking: string
  active_tool?: CollabMemberActiveTool | null
}

export interface CollabMemberTraceResponse {
  run_id: string
  agent_id: string
  name: string
  status: string
  tool_calls_count: number
  entries: CollabMemberTraceEntry[]
  active_wake: CollabMemberActiveWake | null
}

export interface CollabRunTask {
  id: string
  title: string
  description: string
  status: 'open' | 'in_progress' | 'completed' | 'blocked'
  owner_id: string | null
  owner_name?: string
  completed_by?: string | null
  completed_by_name?: string | null
  review_state?: CollabTaskReviewState | null
  submitted_at?: number | null
  created_by: string
  created_by_name?: string
  downstream_ids?: string[]
  downstream_names?: string[]
  downstream_tasks?: Array<{
    id: string
    title: string
    owner_id: string | null
    owner_name?: string
    status: 'open' | 'in_progress' | 'completed' | 'blocked'
    waiting_on: string[]
  }>
  reopened_count?: number
  depends_on: string[]
  waiting_on?: string[]
  artifact_refs: string[]
  artifact_versions?: Record<string, number>
  stale_artifacts?: Array<{
    name: string
    recorded_version: number
    latest_version: number
  }>
  required: boolean
  note: string
  round_index?: number
  updated_at: number
}

export interface CollabRunArtifact {
  name: string
  owner_id: string
  version: number
  summary: string
  size_bytes: number
  content_type: string
  updated_at: number
  updated_by: string
}

export interface CollabRunDecision {
  id: string
  asked_by: string
  question: string
  options: string[]
  task_id?: string | null
  created_at: number
  answered_at?: number | null
  answer?: string | null
}

export interface CollabRunTimelineEvent {
  seq: number
  type: string
  category: 'message' | 'task' | 'artifact' | 'system'
  ts: number
  actor_id: string | null
  actor_name: string
  title: string
  detail: string
  data: Record<string, unknown>
}

export interface CollabRunCounts {
  members_total: number
  tasks_total: number
  tasks_completed: number
  artifacts_total: number
  running: number
  waiting_peer: number
  waiting_user: number
  idle: number
  paused: number
  failed: number
}

export interface CollabRoundDelivery {
  round_index: number
  seq: number
  ts: number
  summary: string
  deliverable_artifacts: string[]
  deliverable_versions?: Record<string, number>
  written_artifacts?: Array<{ name: string; version: number }>
  completion_kind?: 'full' | 'partial' | null
  incomplete_required_tasks?: CollabRunIncompleteTask[]
  trigger?: {
    seq: number
    ts: number
    content: string
    target_id?: string | null
    target_name?: string
  } | null
}

export interface CollabRoundMemberSummary {
  seq: number
  ts: number
  preview: string
  artifact_refs: string[]
  source?: string
}

export interface CollabRoundMidInterjection {
  seq: number
  ts: number
  title: string
  content: string
  target_id?: string | null
  target_name?: string
}

export interface CollabRoundView {
  round_index: number
  start_seq: number
  end_seq?: number | null
  start_ts: number
  end_ts?: number | null
  status: 'running' | 'completed'
  trigger?: {
    seq: number
    ts: number
    content: string
    target_id?: string | null
    target_name?: string
  } | null
  participant_ids: string[]
  task_ids: string[]
  written_artifacts: Array<{ name: string; version: number }>
  member_summaries: Record<string, CollabRoundMemberSummary>
  mid_interjections: CollabRoundMidInterjection[]
  delivery?: CollabRoundDelivery | null
  peer_collab_count?: number
}

export interface CollabPausedBlockingMember {
  agent_id: string
  name: string
  reasons?: string[]
}

export interface CollabStalledMember {
  agent_id: string
  name: string
  wake: number
  stall_generation?: number
  idle_seconds: number
  pending_tools_count: number
  pending_tool_names?: string[]
  has_text_output: boolean
  reason: string
}

export interface CollabRunView {
  run_id: string
  scene_id: string | null
  session_id: string | null
  goal: string
  lead_id: string
  plugin_name: string
  phase: CollabRunPhase
  phase_label: string
  completion_kind?: 'full' | 'partial' | null
  incomplete_required_tasks?: CollabRunIncompleteTask[]
  headline: string
  needs_user_attention: boolean
  paused_blocking_members?: CollabPausedBlockingMember[]
  stalled_members?: CollabStalledMember[]
  pause_reason: string | null
  final_summary: string | null
  deliverable_artifacts: string[]
  rounds?: CollabRoundView[]
  round_deliveries?: CollabRoundDelivery[]
  last_seq: number
  last_seen_seq: number
  unread_milestones: number
  created_at: number
  updated_at: number
  counts: CollabRunCounts
  members: CollabRunMember[]
  tasks: CollabRunTask[]
  work_groups: CollabRunTask[]
  artifacts: CollabRunArtifact[]
  stale_references?: CollabStaleReference[]
  links?: CollabRunLink[]
  collaborations?: CollabRunCollaborations
  pending_decision: CollabRunDecision | null
  since_last_seen: CollabRunTimelineEvent[]
  timeline: CollabRunTimelineEvent[]
  usage: CollabRunUsage
}

export interface CollabRunSummary {
  run_id: string
  scene_id: string | null
  session_id: string | null
  goal: string
  lead_id: string
  phase: CollabRunPhase
  phase_label: string
  headline: string
  needs_user_attention: boolean
  unread_milestones: number
  counts: CollabRunCounts
  usage: CollabRunUsage
  created_at: number
  updated_at: number
}

export interface CreateCollabRunParams {
  goal: string
  scene_id?: string | null
  session_id?: string | null
  participants?: string[]
  lead_id?: string | null
  workspace_path?: string | null
  clean_blind?: boolean
  permission_mode?: string
  max_budget_tokens?: number
  max_wakes?: number
  max_concurrent?: number
}

async function parseJsonOrThrow<T>(res: Response, fallbackMsg: string): Promise<T> {
  if (!res.ok) {
    let detail = fallbackMsg
    try {
      const err = await res.json()
      if (err && typeof err.detail === 'string') detail = err.detail
    } catch {
      /* ignore */
    }
    throw new Error(detail)
  }
  return res.json() as Promise<T>
}

export async function createCollabRun(params: CreateCollabRunParams): Promise<CollabRunView> {
  const res = await fetch(`${API_BASE}/social/collab-runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '启动自主协作失败')
  return data.run
}

export async function listCollabRuns(filters?: {
  scene_id?: string
  session_id?: string
  limit?: number
}): Promise<CollabRunSummary[]> {
  const qs = new URLSearchParams()
  if (filters?.scene_id) qs.set('scene_id', filters.scene_id)
  if (filters?.session_id) qs.set('session_id', filters.session_id)
  if (filters?.limit) qs.set('limit', String(filters.limit))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await fetch(`${API_BASE}/social/collab-runs${suffix}`, { cache: 'no-store' })
  const data = await parseJsonOrThrow<{ runs: CollabRunSummary[] }>(res, '获取自主协作列表失败')
  return data.runs || []
}

export async function getCollabRun(
  runId: string,
  lastSeenSeq?: number,
): Promise<CollabRunView> {
  const qs = typeof lastSeenSeq === 'number' ? `?last_seen_seq=${lastSeenSeq}` : ''
  const res = await fetch(`${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}${qs}`, {
    cache: 'no-store',
  })
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '获取协作运行状态失败')
  return data.run
}

export function getCollabArtifactUrl(runId: string, artifactName: string): string {
  return `${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactName)}`
}

export interface CollabHandoffArtifact {
  name: string
  version: number
  latest_version: number
  owner_id: string
  owner_name: string
  summary: string
  size_bytes: number
  path: string | null
  tier?: 'primary' | 'formal_supporting' | 'process_reference'
  content?: string
  truncated?: boolean
}

export interface CollabHandoffBundle {
  run_id: string
  round_index: number
  goal: string
  lead_id: string
  lead_name: string
  summary: string
  completion_kind: 'full' | 'partial'
  incomplete_required_tasks: CollabRunIncompleteTask[]
  primary_artifact: CollabHandoffArtifact | null
  supporting_artifacts: CollabHandoffArtifact[]
  deliverable_artifacts: string[]
}

export async function getCollabRunArtifactText(runId: string, artifactName: string): Promise<string> {
  const res = await fetch(getCollabArtifactUrl(runId, artifactName), { cache: 'no-store' })
  if (!res.ok) throw new Error(`读取制品失败 (${res.status})`)
  return res.text()
}

export async function getCollabRunHandoffBundle(
  runId: string,
  options?: { roundIndex?: number | null; maxPrimaryChars?: number },
): Promise<CollabHandoffBundle> {
  const qs = new URLSearchParams()
  if (typeof options?.roundIndex === 'number' && options.roundIndex >= 1) {
    qs.set('round_index', String(options.roundIndex))
  }
  if (typeof options?.maxPrimaryChars === 'number' && options.maxPrimaryChars >= 1000) {
    qs.set('max_primary_chars', String(options.maxPrimaryChars))
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await fetch(
    `${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/handoff-bundle${suffix}`,
    { cache: 'no-store' },
  )
  const data = await parseJsonOrThrow<{ bundle: CollabHandoffBundle }>(
    res,
    '获取交付交接包失败',
  )
  return data.bundle
}

export async function pauseCollabRun(runId: string, reason?: string): Promise<CollabRunView> {
  const res = await fetch(`${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/pause`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reason ? { reason } : {}),
  })
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '暂停协作失败')
  return data.run
}

export interface ResumeCollabRunOptions {
  add_budget_tokens?: number
  add_wall_seconds?: number
  add_wakes?: number
  unlimited_budget?: boolean
  unlimited_tokens?: boolean
}

export async function resumeCollabRun(
  runId: string,
  options?: ResumeCollabRunOptions,
): Promise<CollabRunView> {
  const res = await fetch(`${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options || {}),
  })
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '恢复协作失败')
  return data.run
}

export async function getCollabMemberTrace(
  runId: string,
  agentId: string,
  limit = 200,
): Promise<CollabMemberTraceResponse> {
  const res = await fetch(
    `${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/members/${encodeURIComponent(agentId)}/trace?limit=${limit}`,
    { cache: 'no-store' },
  )
  return parseJsonOrThrow<CollabMemberTraceResponse>(res, '获取成员执行轨迹失败')
}

export async function stopCollabRun(runId: string, reason?: string): Promise<CollabRunView> {
  const res = await fetch(`${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/stop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reason ? { reason } : {}),
  })
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '终止协作失败')
  return data.run
}

export async function pauseCollabMember(
  runId: string,
  agentId: string,
  options?: { save_draft?: boolean },
): Promise<CollabRunView> {
  const res = await fetch(
    `${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/members/${encodeURIComponent(agentId)}/pause`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options?.save_draft ? { save_draft: true } : {}),
    },
  )
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '暂停成员失败')
  return data.run
}

export async function resumeCollabMember(runId: string, agentId: string): Promise<CollabRunView> {
  const res = await fetch(
    `${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/members/${encodeURIComponent(agentId)}/resume`,
    { method: 'POST' },
  )
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '恢复成员失败')
  return data.run
}

export interface InterjectCollabRunResult {
  run: CollabRunView
  queued_while_paused: boolean
  pause_reason?: string | null
}

export async function interjectCollabRun(
  runId: string,
  content: string,
  targetId?: string | null,
): Promise<InterjectCollabRunResult> {
  const res = await fetch(`${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, target_id: targetId || null }),
  })
  const data = await parseJsonOrThrow<{
    run: CollabRunView
    queued_while_paused?: boolean
    pause_reason?: string | null
  }>(res, '发送插话失败')
  return {
    run: data.run,
    queued_while_paused: Boolean(data.queued_while_paused),
    pause_reason: data.pause_reason ?? null,
  }
}

export async function answerCollabDecision(
  runId: string,
  answer: string,
  decisionId?: string,
): Promise<CollabRunView> {
  const res = await fetch(`${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/decision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answer, decision_id: decisionId }),
  })
  const data = await parseJsonOrThrow<{ run: CollabRunView }>(res, '提交决策失败')
  return data.run
}

export async function markCollabRunSeen(runId: string, seq?: number): Promise<number> {
  const res = await fetch(`${API_BASE}/social/collab-runs/${encodeURIComponent(runId)}/seen`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(typeof seq === 'number' ? { seq } : {}),
  })
  const data = await parseJsonOrThrow<{ last_seen_seq: number }>(res, '标记已读失败')
  return data.last_seen_seq
}
