import { API_BASE } from './base'
import type { ConsultStreamEvent, Message } from './chatTypes'

// ====== Phase 3: 跨角色协作 API ======

/** 征求意见返回 */
export interface ConsultResponse {
  status: string
  session_id: string
  question: string
  agent_id: string
  agent_name: string
  response: string
  message: Message
}

/** 征求另一角色的一次性意见，并回流主聊天 */
export async function consultAgent(fromAgentId: string, sessionId: string, toAgentId: string, question?: string): Promise<ConsultResponse> {
  const res = await fetch(`${API_BASE}/social/consult`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from_agent: fromAgentId,
      from_session: sessionId,
      to_agent: toAgentId,
      question: question || '',
      reason: question || '',
    }),
  })
  if (!res.ok) throw new Error('征求意见失败')
  return res.json()
}

export interface ConsultAgentStreamOptions {
  persistUserMessage?: boolean
  rawUserMessage?: string
  userClientId?: string
  assistantClientId?: string
  permissionMode?: 'readonly' | 'confirm' | 'auto'
  attachments?: string[]
  signal?: AbortSignal
}

export async function* consultAgentStream(
  fromAgentId: string,
  sessionId: string,
  toAgentId: string,
  question?: string,
  options?: ConsultAgentStreamOptions,
): AsyncGenerator<ConsultStreamEvent> {
  const payload: Record<string, unknown> = {
    from_agent: fromAgentId,
    from_session: sessionId,
    to_agent: toAgentId,
    question: question || '',
    reason: question || '',
    stream: true,
  }
  if (options?.persistUserMessage) payload.persist_user_message = true
  if (options?.rawUserMessage) payload.raw_user_message = options.rawUserMessage
  if (options?.userClientId) payload.user_client_id = options.userClientId
  if (options?.assistantClientId) payload.assistant_client_id = options.assistantClientId
  if (options?.permissionMode) payload.permission_mode = options.permissionMode
  if (options?.attachments && options.attachments.length > 0) payload.attachments = options.attachments

  const res = await fetch(`${API_BASE}/social/consult`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: options?.signal,
  })
  if (!res.ok) throw new Error(`征求意见失败 (${res.status})`)
  if (!res.body) return

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })

    const lines = buffer.split('\n\n')
    buffer = lines.pop() || ''

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue
      const data = line.slice(6).trim()
      if (data === '[DONE]') return
      try {
        yield JSON.parse(data) as ConsultStreamEvent
      } catch {
        // skip malformed event
      }
    }
  }
}

// ====== Phase 3: 场景 API ======

/** 场景信息 */
export interface SceneInfo {
  id: string
  scene_type: string
  scene_type_label?: string
  icon?: string
  title?: string
  participants: string[]
  initiator?: string
  trigger?: string
  narrative_arc?: string
  phase: string
  phase_label?: string
  current_turn: number
  current_speaker?: string | null
  status?: string
  is_active?: boolean
  ttl?: number
  context?: string
  shared_context?: Record<string, unknown>
  linked_task_id?: string | null
  created_at: string
  updated_at: string
  resolved_at?: string | null
  metadata?: Record<string, unknown>
}

/** 获取活跃场景 */
export async function getActiveScenes(agentId?: string): Promise<{ scenes: SceneInfo[] }> {
  const url = agentId
    ? `${API_BASE}/social/scenes/active?agent_id=${encodeURIComponent(agentId)}`
    : `${API_BASE}/social/scenes/active`
  const res = await fetch(url)
  if (!res.ok) throw new Error('获取场景失败')
  return res.json()
}

export interface CollabRoleAssignment {
  role: string
  instruction: string
}

/** 创建场景 */
export async function createScene(params: {
  scene_type: string
  participants: string[]
  context?: string
  trigger?: string
  force?: boolean
  ttl?: number
  title?: string
  workspace_path?: string | null
  shared_context?: Record<string, unknown>
  source_session_id?: string | null
  source_agent_id?: string | null
  source_session_title?: string | null
  playbook_id?: string | null
  playbook_label?: string | null
  playbook_instruction?: string | null
  role_assignments?: Record<string, CollabRoleAssignment> | null
  game_type?: string | null
  game_config?: Record<string, unknown> | null
}): Promise<{ scene: SceneInfo; session_id?: string }> {
  const res = await fetch(`${API_BASE}/social/scenes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  if (!res.ok) throw new Error('创建场景失败')
  return res.json()
}

/** 会中更新场景各角色的差异化视角分工 */
export interface LaneWorktreeInfo {
  worktree_path: string
  branch: string
  base_commit?: string
  base_branch?: string
  repo_root?: string
  status?: 'active' | 'merged' | 'removed' | string
  created_at?: string
  merged_at?: string
  removed_at?: string
}

export interface WaveWorktreesManifest {
  repo_root: string
  base_branch?: string
  base_commit?: string
  lanes: Record<string, LaneWorktreeInfo>
}

export async function updateSceneRoles(
  sceneId: string,
  roleAssignments: Record<string, CollabRoleAssignment>,
): Promise<{ status?: string; scene: SceneInfo }> {
  const res = await fetch(`${API_BASE}/social/scenes/${encodeURIComponent(sceneId)}/roles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role_assignments: roleAssignments }),
  })
  if (!res.ok) throw new Error('更新角色分工失败')
  return res.json()
}

export async function updateSceneWorktreeStatus(
  sceneId: string,
  parallelGroupId: string,
  agentId: string,
  status: 'active' | 'merged' | 'removed',
): Promise<{ status?: string; scene: SceneInfo }> {
  const res = await fetch(`${API_BASE}/social/scenes/${encodeURIComponent(sceneId)}/worktrees`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      parallel_group_id: parallelGroupId,
      agent_id: agentId,
      status,
    }),
  })
  if (!res.ok) throw new Error('同步沙箱状态失败')
  return res.json()
}

/** 解散场景 */
export async function resolveScene(sceneId: string, endCondition: string = 'resolved'): Promise<{ scene: SceneInfo }> {
  const res = await fetch(`${API_BASE}/social/scenes/${encodeURIComponent(sceneId)}/resolve`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ end_condition: endCondition }),
  })
  if (!res.ok) throw new Error('解散场景失败')
  return res.json()
}

/** 取消场景 */
export async function cancelScene(sceneId: string): Promise<{ scene: SceneInfo }> {
  const res = await fetch(`${API_BASE}/social/scenes/${encodeURIComponent(sceneId)}`, {
    method: 'DELETE',
  })
  if (!res.ok) throw new Error('取消场景失败')
  return res.json()
}

/** 召唤角色加入场景 */
export async function summonToScene(
  sceneId: string,
  agentId: string,
): Promise<{ status?: string; already_in?: boolean; scene: SceneInfo }> {
  const res = await fetch(`${API_BASE}/social/scenes/${encodeURIComponent(sceneId)}/summon`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agent_id: agentId }),
  })
  if (!res.ok) throw new Error('召唤角色失败')
  return res.json()
}

// ====== Phase 3: 协作对话 API ======

/** 底部输入框可选的协作模式 */
export type CollabComposerMode = 'sequential' | 'parallel'

/** 协作发言模式：sequential=依次轮答 | parallel=并行盲答多视角 | lane=独立泳道单角色追问 */
export type CollabMode = CollabComposerMode | 'lane'

/** 协作对话 SSE 事件 */
export interface CollabChatEvent {
  type: string
  agent_id?: string
  content?: string
  emotion_tone?: string
  timestamp?: string
  session_id?: string
  /** scene_update 信封事件：所属场景 id */
  scene_id?: string
  agent_name?: string
  error?: string
  kind?: string
  name?: string
  input?: any
  result?: any
  id?: string
  tool_use_id?: string
  concurrency_class?: 'read' | 'write' | 'exclusive'
  stage_index?: number
  stage_mode?: 'parallel' | 'sequential'
  stage_size?: number
  is_error?: boolean
  /** agent_start：本回合内的第几个发言（1-based，非场景轮次） */
  turn?: number
  total_turns?: number
  /** 并行盲答模式标识与同轮并列分组 ID */
  mode?: CollabMode
  parallel_group_id?: string
  /** 独立泳道单角色追问归属角色 ID */
  lane_agent_id?: string
  /** 单列原地重试标识 */
  retry_lane?: boolean
  /** 本轮角色实际使用的模型标识、耗时（ms）与积分消耗 */
  model?: string
  duration_ms?: number
  credits_used?: number
  /** worktree_ready：本波次每泳道独立 Git Worktree 沙箱清单 */
  repo_root?: string
  base_branch?: string
  base_commit?: string
  lanes?: Record<string, LaneWorktreeInfo>
  /** 本轮未产出有效正文（空回兜底标识） */
  empty_reply?: boolean
  participants?: string[]
  completed_agents?: string[]
  /** scene_update：推进后的场景轮次（0-based，与 SceneInfo.current_turn 同义） */
  current_turn?: number
  phase?: string
  is_active?: boolean
  /** tool_permission_request（变更前确认模式下挂起审批） */
  approval_id?: string
  tool_name?: string
  trace_id?: string
  title?: string
  detail?: string
}

/**
 * 协作对话（SSE 流式）
 *
 * @param speakers 指定发言序列（多选+排序，允许重复）。
 *   - undefined / 空数组：按 scene.turn_order 依次发言（默认行为）
 *   - 非空数组：只让列表里的人按这个顺序发言（覆盖 turn_order）
 *   非参与者会被后端静默过滤；全被过滤光时回退默认顺序。
 *   与 fromAgent 互斥；同时传时 speakers 优先（后端逻辑）。
 */
export async function* collabChat(
  sceneId: string,
  message: string,
  fromAgent?: string,
  model?: string,
  sessionId?: string,
  signal?: AbortSignal,
  speakers?: string[],
  mode?: CollabMode,
  parallelGroupId?: string,
  cleanBlind?: boolean,
  attachments?: string[],
  retryLane?: boolean,
  permissionMode?: 'readonly' | 'confirm' | 'auto',
  readOnlyBlind?: boolean,
  worktreeSandbox?: boolean,
): AsyncGenerator<CollabChatEvent> {
  const body: Record<string, unknown> = { scene_id: sceneId, message, from_agent: fromAgent, model }
  if (sessionId) body.session_id = sessionId
  if (speakers && speakers.length > 0) body.speakers = speakers
  if (mode === 'parallel' || mode === 'lane') body.mode = mode
  if (parallelGroupId) body.parallel_group_id = parallelGroupId
  if (cleanBlind) body.clean_blind = true
  if (attachments && attachments.length > 0) body.attachments = attachments
  if (retryLane) body.retry_lane = true
  if (permissionMode) body.permission_mode = permissionMode
  if (readOnlyBlind) body.read_only_blind = true
  if (worktreeSandbox) body.worktree_sandbox = true
  const res = await fetch(`${API_BASE}/social/collab-chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    let detail = ''
    try {
      const raw = await res.text()
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          if (typeof parsed?.detail === 'string') {
            detail = parsed.detail
          } else if (Array.isArray(parsed?.detail) && parsed.detail.length > 0) {
            const first = parsed.detail[0]
            const loc = Array.isArray(first?.loc) ? first.loc.join('.') : ''
            const msg = typeof first?.msg === 'string' ? first.msg : ''
            detail = [loc, msg].filter(Boolean).join(': ')
          }
        } catch {
          detail = raw.slice(0, 160)
        }
      }
    } catch {
      // ignore body read error
    }
    throw new Error(detail ? `协作对话失败 (${res.status})：${detail}` : `协作对话失败 (${res.status})`)
  }
  if (!res.body) return

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6).trim()
          if (data === '[DONE]') return
          try {
            yield JSON.parse(data) as CollabChatEvent
          } catch { /* skip malformed */ }
        }
      }
    }
  } finally {
    try { await reader.cancel() } catch { /* ignore */ }
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

/** 解散叙事场景 */
export async function dismissCollabScene(sceneId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/social/collab-chat/${encodeURIComponent(sceneId)}`, { method: 'DELETE' })
  if (!res.ok) console.warn('[CollabChat] 解散场景失败:', res.status)
}
