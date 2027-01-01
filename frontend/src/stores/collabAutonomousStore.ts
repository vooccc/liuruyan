/**
 * collabAutonomousStore — Per-scene autonomous collaboration state & WS lifecycle.
 *
 * Strictly obeys `.lry/rules/09-frontend-per-sid-state-discipline.md`:
 * - Serializable UI state lives in Zustand keyed by `scopeKey` (`sceneId || sessionId`).
 * - Non-serializable WS unsubscribe handles, batch timers, and flush buffers live in module-level Maps.
 */

import { create } from 'zustand'
import { immer } from 'zustand/middleware/immer'
import {
  answerCollabDecision,
  createCollabRun,
  getCollabMemberTrace,
  getCollabRun,
  interjectCollabRun,
  listCollabRuns,
  markCollabRunSeen,
  pauseCollabMember,
  pauseCollabRun,
  resumeCollabMember,
  resumeCollabRun,
  stopCollabRun,
  type CollabMemberTraceResponse,
  type CollabRunSummary,
  type CollabRunUsageCounters,
  type CollabRunView,
  type CreateCollabRunParams,
  type ResumeCollabRunOptions,
} from '../api/collabRuns'
import { subscribeEventChannel, type EventPayload } from '../lib/eventSocket'

export interface LiveToolStep {
  toolUseId: string
  name: string
  argsPreview: string
  args?: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  resultPreview?: string
  startedAt: number
  durationMs?: number | null
}

export interface MemberLiveState {
  /** Full accumulated streaming text for current wake (never sliced destructively!) */
  text: string
  /** Accumulated thinking text for current wake */
  thinking: string
  /** Ordered live tool steps during the active wake */
  tools: LiveToolStep[]
  /** Currently executing tool, if any */
  activeTool: { name: string; argsPreview: string; toolUseId: string } | null
  /** Fixed single-line status summary for overview Seat Cards (0 layout shift) */
  statusLine: string
  updatedAt: number
}

/** Legacy alias kept for compatibility with external callers/tests. */
export interface MemberLiveSnippet {
  text: string
  tool?: string
  updatedAt: number
}

export interface AutonomousScopeBucket {
  activeRunId: string | null
  run: CollabRunView | null
  history: CollabRunSummary[]
  expanded: boolean
  loading: boolean
  error: string | null
  memberLive: Record<string, MemberLiveState>
  memberTraces: Record<string, CollabMemberTraceResponse>
}

const emptyScopeBucket = (): AutonomousScopeBucket => ({
  activeRunId: null,
  run: null,
  history: [],
  expanded: false,
  loading: false,
  error: null,
  memberLive: {},
  memberTraces: {},
})

const emptyLiveState = (): MemberLiveState => ({
  text: '',
  thinking: '',
  tools: [],
  activeTool: null,
  statusLine: '',
  updatedAt: Date.now(),
})

const MAX_LIVE_TEXT = 24000
const MAX_LIVE_THINKING = 12000
const MAX_AUTONOMOUS_SCOPES = 24
const MAX_RUN_LAST_SEQ = 128

// Module-level non-serializable resource registries (immune to React unmount/remount)
const socketUnsubs = new Map<string, () => void>()
const scopeSocketRunId = new Map<string, string>()
const scopeSelectSeq = new Map<string, number>()
const refreshTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; delayMs: number }>()
const runLastSeq = new Map<string, number>()
// Monotonic clock ordering WS stall/recovery events against in-flight HTTP run refreshes (per run)
let stallEventClock = 0
const pendingStallByRun = new Map<string, Map<string, number>>()
const recoveredOrderByRun = new Map<string, Map<string, number>>()
const wakeBoundaryClockByRun = new Map<string, Map<string, number>>()
const latestAppliedRefreshClock = new Map<string, number>()

function recordRunLastSeq(runId: string, seq: number): void {
  if (runLastSeq.has(runId)) runLastSeq.delete(runId)
  runLastSeq.set(runId, seq)
  while (runLastSeq.size > MAX_RUN_LAST_SEQ) {
    const oldest = runLastSeq.keys().next().value
    if (oldest === undefined) break
    runLastSeq.delete(oldest)
  }
}

function pruneIdleScopes(
  scopes: Record<string, AutonomousScopeBucket>,
  keepKey: string,
): void {
  const keys = Object.keys(scopes)
  if (keys.length <= MAX_AUTONOMOUS_SCOPES) return
  for (const key of keys) {
    if (Object.keys(scopes).length <= MAX_AUTONOMOUS_SCOPES) break
    if (key === keepKey) continue
    const bucket = scopes[key]
    if (!bucket) continue
    if (bucket.expanded || bucket.run?.phase === 'running' || bucket.loading) continue
    if (bucket.activeRunId && socketUnsubs.has(bucket.activeRunId)) continue
    delete scopes[key]
  }
}

// Batched text/thinking delta queue to prevent 100Hz React state thrashing
interface PendingTextChunk {
  scopeKey: string
  runId: string
  actorId: string
  textDelta: string
  thinkingDelta: string
}
const pendingTextChunks = new Map<string, PendingTextChunk>()
let textFlushTimer: ReturnType<typeof setTimeout> | null = null

function extractSingleLinePreview(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim().replace(/^[#>*`\-•\s]+/, '').trim())
    .filter((l) => l.length > 0)
  if (lines.length === 0) return ''
  const last = lines[lines.length - 1]
  return last.length > 72 ? `${last.slice(0, 72)}…` : last
}

function flushPendingTextChunks(): void {
  textFlushTimer = null
  if (pendingTextChunks.size === 0) return
  const batch = Array.from(pendingTextChunks.values())
  pendingTextChunks.clear()
  useCollabAutonomousStore.getState()._applyTextBatch(batch)
}

function enqueueTextDelta(
  scopeKey: string,
  runId: string,
  actorId: string,
  kind: 'text' | 'thinking',
  delta: string,
): void {
  if (!delta) return
  const key = `${scopeKey}\u0000${runId}\u0000${actorId}`
  let entry = pendingTextChunks.get(key)
  if (!entry) {
    entry = { scopeKey, runId, actorId, textDelta: '', thinkingDelta: '' }
    pendingTextChunks.set(key, entry)
  }
  if (kind === 'text') entry.textDelta += delta
  else entry.thinkingDelta += delta

  if (!textFlushTimer) {
    textFlushTimer = setTimeout(flushPendingTextChunks, 60)
  }
}

function recordPendingStall(runId: string, actorId: string): void {
  const clock = ++stallEventClock
  let pend = pendingStallByRun.get(runId)
  if (!pend) {
    pend = new Map<string, number>()
    pendingStallByRun.set(runId, pend)
  }
  pend.set(actorId, clock)
  const rec = recoveredOrderByRun.get(runId)
  if (rec) {
    rec.delete(actorId)
    if (rec.size === 0) recoveredOrderByRun.delete(runId)
  }
}

function recordStallRecoveryClock(runId: string, actorId: string, isWakeBoundary = false): void {
  const clock = ++stallEventClock
  const pend = pendingStallByRun.get(runId)
  if (pend) {
    pend.delete(actorId)
    if (pend.size === 0) pendingStallByRun.delete(runId)
  }
  let rec = recoveredOrderByRun.get(runId)
  if (!rec) {
    rec = new Map<string, number>()
    recoveredOrderByRun.set(runId, rec)
  }
  rec.set(actorId, clock)
  if (isWakeBoundary) {
    let wb = wakeBoundaryClockByRun.get(runId)
    if (!wb) {
      wb = new Map<string, number>()
      wakeBoundaryClockByRun.set(runId, wb)
    }
    wb.set(actorId, clock)
  }
}

function handleLiveRecoveryIfStalled(scopeKey: string, runId: string, actorId: string): void {
  const store = useCollabAutonomousStore.getState()
  const bucket = store.scopes[scopeKey]
  if (bucket?.activeRunId && bucket.activeRunId !== runId) return
  if (bucket?.run && bucket.run.phase !== 'running') return
  const inViewStalled = Boolean(
    bucket &&
      bucket.activeRunId === runId &&
      bucket.run?.run_id === runId &&
      bucket.run.stalled_members?.some((sm) => sm.agent_id === actorId),
  )
  const inPendingStall = Boolean(pendingStallByRun.get(runId)?.has(actorId))
  if (!inViewStalled && !inPendingStall) return

  recordStallRecoveryClock(runId, actorId)
  if (inViewStalled) {
    store._clearMemberStall(scopeKey, runId, actorId)
  }
  // Sync server-authoritative headline / needs_user_attention ONCE on stalled -> active transition
  scheduleDebouncedRefresh(scopeKey, runId, 150)
}

interface CollabAutonomousState {
  scopes: Record<string, AutonomousScopeBucket>
}

interface CollabAutonomousActions {
  ensureScope: (scopeKey: string) => void
  setExpanded: (scopeKey: string, expanded: boolean) => void
  syncScopeRuns: (scopeKey: string, filters: { scene_id?: string; session_id?: string }) => Promise<void>
  startRun: (scopeKey: string, params: CreateCollabRunParams) => Promise<CollabRunView>
  selectRun: (scopeKey: string, runId: string) => Promise<void>
  refreshRun: (scopeKey: string, runId: string) => Promise<void>
  loadMemberTrace: (scopeKey: string, runId: string, agentId: string) => Promise<void>
  pauseRun: (scopeKey: string) => Promise<void>
  resumeRun: (scopeKey: string, options?: ResumeCollabRunOptions) => Promise<void>
  stopRun: (scopeKey: string) => Promise<void>
  toggleMemberPause: (
    scopeKey: string,
    agentId: string,
    currentlyPaused: boolean,
    options?: { saveDraft?: boolean },
  ) => Promise<void>
  sendInterjection: (
    scopeKey: string,
    content: string,
    targetId?: string | null,
  ) => Promise<{ queuedWhilePaused: boolean }>
  submitDecision: (scopeKey: string, answer: string, decisionId?: string) => Promise<void>
  markSeen: (scopeKey: string) => Promise<void>
  _applyRunView: (scopeKey: string, view: CollabRunView) => void
  _applyTextBatch: (batch: PendingTextChunk[]) => void
  _applyStructuredStream: (
    scopeKey: string,
    actorId: string,
    data: Record<string, unknown>,
    runId?: string,
  ) => void
  _resetMemberLive: (scopeKey: string, actorId: string, runId?: string) => void
  _clearMemberStall: (scopeKey: string, runId: string, actorId: string) => void
}

export const useCollabAutonomousStore = create<CollabAutonomousState & CollabAutonomousActions>()(
  immer((set, get) => ({
    scopes: {},

    ensureScope: (scopeKey) =>
      set((state) => {
        if (!state.scopes[scopeKey]) {
          state.scopes[scopeKey] = emptyScopeBucket()
          pruneIdleScopes(state.scopes, scopeKey)
        }
      }),

    setExpanded: (scopeKey, expanded) =>
      set((state) => {
        if (!state.scopes[scopeKey]) {
          state.scopes[scopeKey] = emptyScopeBucket()
          pruneIdleScopes(state.scopes, scopeKey)
        }
        state.scopes[scopeKey].expanded = expanded
      }),

    _applyRunView: (scopeKey, view) => {
      recordRunLastSeq(view.run_id, view.last_seq)
      set((state) => {
        if (!state.scopes[scopeKey]) {
          state.scopes[scopeKey] = emptyScopeBucket()
          pruneIdleScopes(state.scopes, scopeKey)
        }
        const bucket = state.scopes[scopeKey]
        const switchedRun = bucket.activeRunId && bucket.activeRunId !== view.run_id
        if (switchedRun) {
          bucket.memberLive = {}
          bucket.memberTraces = {}
        }
        bucket.activeRunId = view.run_id
        bucket.run = view
        bucket.error = null
        // Clear live buffer for any member no longer running or when whole run is paused/terminal
        const runNotActive = view.phase !== 'running'
        for (const member of view.members) {
          if ((runNotActive || member.status !== 'running') && bucket.memberLive[member.agent_id]) {
            delete bucket.memberLive[member.agent_id]
          }
        }
        // Keep history list fresh
        const existingIdx = bucket.history.findIndex((h) => h.run_id === view.run_id)
        const summary: CollabRunSummary = {
          run_id: view.run_id,
          scene_id: view.scene_id,
          session_id: view.session_id,
          goal: view.goal,
          lead_id: view.lead_id,
          phase: view.phase,
          phase_label: view.phase_label,
          headline: view.headline,
          needs_user_attention: view.needs_user_attention,
          unread_milestones: view.unread_milestones,
          counts: view.counts,
          usage: view.usage,
          created_at: view.created_at,
          updated_at: view.updated_at,
        }
        if (existingIdx >= 0) {
          bucket.history[existingIdx] = summary
        } else {
          bucket.history.unshift(summary)
        }
      })
    },

    _resetMemberLive: (scopeKey, actorId, runId) =>
      set((state) => {
        const bucket = state.scopes[scopeKey]
        if (!bucket) return
        if (runId && bucket.activeRunId && bucket.activeRunId !== runId) return
        if (runId && bucket.run && bucket.run.run_id !== runId) return
        delete bucket.memberLive[actorId]
        if (bucket.run && Array.isArray(bucket.run.stalled_members) && bucket.run.stalled_members.length > 0) {
          const next = bucket.run.stalled_members.filter((sm) => sm.agent_id !== actorId)
          if (next.length !== bucket.run.stalled_members.length) {
            bucket.run.stalled_members = next
          }
        }
      }),

    _clearMemberStall: (scopeKey, runId, actorId) =>
      set((state) => {
        const bucket = state.scopes[scopeKey]
        if (!bucket || bucket.activeRunId !== runId || !bucket.run || bucket.run.run_id !== runId) {
          return
        }
        const cur = bucket.run.stalled_members
        if (!Array.isArray(cur) || cur.length === 0) return
        const next = cur.filter((sm) => sm.agent_id !== actorId)
        if (next.length !== cur.length) {
          bucket.run.stalled_members = next
        }
      }),

    _applyTextBatch: (batch) =>
      set((state) => {
        const now = Date.now()
        for (const item of batch) {
          const bucket = state.scopes[item.scopeKey]
          if (!bucket) continue
          if (bucket.activeRunId && bucket.activeRunId !== item.runId) continue
          if (bucket.run && bucket.run.run_id !== item.runId) continue
          // Don't re-populate live buffer if whole run is paused/terminal
          if (bucket.run && bucket.run.phase !== 'running') continue
          const cur = bucket.memberLive[item.actorId] || emptyLiveState()
          if (item.textDelta) {
            const nextText = cur.text + item.textDelta
            cur.text = nextText.length > MAX_LIVE_TEXT ? nextText.slice(-MAX_LIVE_TEXT) : nextText
            if (!cur.activeTool) {
              const preview = extractSingleLinePreview(cur.text)
              if (preview) cur.statusLine = preview
            }
          }
          if (item.thinkingDelta) {
            const nextThink = cur.thinking + item.thinkingDelta
            cur.thinking =
              nextThink.length > MAX_LIVE_THINKING ? nextThink.slice(-MAX_LIVE_THINKING) : nextThink
            if (!cur.activeTool && !cur.statusLine) {
              cur.statusLine = '正在深度思考…'
            }
          }
          cur.updatedAt = now
          bucket.memberLive[item.actorId] = cur
        }
      }),

    _applyStructuredStream: (scopeKey, actorId, data, runId) =>
      set((state) => {
        const bucket = state.scopes[scopeKey]
        if (!bucket) return
        if (runId && bucket.activeRunId && bucket.activeRunId !== runId) return
        if (runId && bucket.run && bucket.run.run_id !== runId) return
        const kind = String(data.kind || '')
        const now = Date.now()

        if (kind === 'usage_tick') {
          if (bucket.run) {
            const totalUsage = data.total_usage as CollabRunUsageCounters | undefined
            const memberUsage = data.member_usage as CollabRunUsageCounters | undefined
            if (totalUsage) {
              bucket.run.usage.total = totalUsage
            }
            if (memberUsage) {
              const target = bucket.run.members.find((m) => m.agent_id === actorId)
              if (target) target.usage = memberUsage
            }
          }
          return
        }

        if (bucket.run && bucket.run.phase !== 'running') return
        const cur = bucket.memberLive[actorId] || emptyLiveState()

        if (kind === 'tool_start') {
          const name = String(data.name || '')
          const tid = String(data.tool_use_id || '')
          if (name) {
            cur.activeTool = { name, argsPreview: '', toolUseId: tid }
            cur.statusLine = `调用 ${name}…`
          }
        } else if (kind === 'tool_call') {
          const name = String(data.name || '')
          const tid = String(data.tool_use_id || `${name}_${now}`)
          const argsPreview = String(data.args_preview || '')
          const args = (data.args && typeof data.args === 'object' ? data.args : undefined) as
            | Record<string, unknown>
            | undefined
          if (name) {
            const existing = cur.tools.find((t) => t.toolUseId === tid)
            if (existing) {
              existing.argsPreview = argsPreview || existing.argsPreview
              existing.args = args || existing.args
              existing.status = 'running'
            } else {
              cur.tools.push({
                toolUseId: tid,
                name,
                argsPreview,
                args,
                status: 'running',
                startedAt: now,
              })
              if (cur.tools.length > 60) cur.tools.shift()
            }
            cur.activeTool = { name, argsPreview, toolUseId: tid }
            cur.statusLine = argsPreview ? `${name} · ${argsPreview}` : `调用 ${name}`
            if (bucket.run) {
              const m = bucket.run.members.find((x) => x.agent_id === actorId)
              if (m) m.tool_calls_count = (m.tool_calls_count || 0) + 1
            }
          }
        } else if (kind === 'tool_result') {
          const name = String(data.name || '')
          const tid = String(data.tool_use_id || '')
          const isError = Boolean(data.is_error)
          const resultPreview = String(data.result_preview || '')
          const durationMs = typeof data.duration_ms === 'number' ? data.duration_ms : null
          // Match by toolUseId first, else latest running tool of same name
          let matched = tid ? cur.tools.find((t) => t.toolUseId === tid) : undefined
          if (!matched) {
            for (let i = cur.tools.length - 1; i >= 0; i -= 1) {
              if (cur.tools[i].name === name && cur.tools[i].status === 'running') {
                matched = cur.tools[i]
                break
              }
            }
          }
          if (matched) {
            matched.status = isError ? 'error' : 'done'
            matched.resultPreview = resultPreview
            matched.durationMs = durationMs ?? Math.max(0, now - matched.startedAt)
          }
          if (
            cur.activeTool &&
            (!tid || cur.activeTool.toolUseId === tid || cur.activeTool.name === name)
          ) {
            cur.activeTool = null
          }
          const fallbackPreview = extractSingleLinePreview(cur.text)
          cur.statusLine = fallbackPreview || `完成 ${name || '工具调用'}`
        }

        cur.updatedAt = now
        bucket.memberLive[actorId] = cur
      }),

    syncScopeRuns: async (scopeKey, filters) => {
      if (!filters.scene_id && !filters.session_id) return
      get().ensureScope(scopeKey)
      try {
        const runs = await listCollabRuns({ ...filters, limit: 10 })
        set((state) => {
          if (!state.scopes[scopeKey]) state.scopes[scopeKey] = emptyScopeBucket()
          state.scopes[scopeKey].history = runs
        })
        const current = get().scopes[scopeKey]
        const targetRun = current?.activeRunId
          ? runs.find((r) => r.run_id === current.activeRunId) || runs[0]
          : runs[0]
        if (targetRun) {
          await get().selectRun(scopeKey, targetRun.run_id)
        }
      } catch (err) {
        console.warn('[collabAutonomousStore] syncScopeRuns failed:', err)
      }
    },

    startRun: async (scopeKey, params) => {
      get().ensureScope(scopeKey)
      scopeSelectSeq.set(scopeKey, (scopeSelectSeq.get(scopeKey) ?? 0) + 1)
      set((state) => {
        state.scopes[scopeKey].loading = true
        state.scopes[scopeKey].error = null
      })
      try {
        const view = await createCollabRun(params)
        get()._applyRunView(scopeKey, view)
        set((state) => {
          state.scopes[scopeKey].loading = false
          state.scopes[scopeKey].expanded = true
        })
        attachAutonomousRunSocket(scopeKey, view.run_id)
        return view
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        set((state) => {
          state.scopes[scopeKey].loading = false
          state.scopes[scopeKey].error = msg
        })
        throw err
      }
    },

    selectRun: async (scopeKey, runId) => {
      get().ensureScope(scopeKey)
      const mySelectSeq = (scopeSelectSeq.get(scopeKey) ?? 0) + 1
      scopeSelectSeq.set(scopeKey, mySelectSeq)
      const prevSocketRun = scopeSocketRunId.get(scopeKey)
      if (prevSocketRun && prevSocketRun !== runId) {
        detachAutonomousRunSocket(prevSocketRun)
      }
      try {
        const view = await getCollabRun(runId)
        if (scopeSelectSeq.get(scopeKey) !== mySelectSeq) return
        get()._applyRunView(scopeKey, view)
        const hasRunningMember = view.members.some((m) => m.status === 'running')
        const isTerminal =
          view.phase === 'completed' || view.phase === 'cancelled' || view.phase === 'failed'
        if (
          view.phase === 'running' ||
          view.phase === 'waiting_user' ||
          view.phase === 'paused' ||
          hasRunningMember
        ) {
          attachAutonomousRunSocket(scopeKey, view.run_id)
          if (isTerminal && hasRunningMember) {
            scheduleDebouncedRefresh(scopeKey, view.run_id, 1500)
          }
        } else {
          detachAutonomousRunSocket(view.run_id)
        }
      } catch (err) {
        if (scopeSelectSeq.get(scopeKey) !== mySelectSeq) return
        const msg = err instanceof Error ? err.message : String(err)
        set((state) => {
          state.scopes[scopeKey].error = msg
        })
      }
    },

    refreshRun: async (scopeKey, runId) => {
      const reqClock = ++stallEventClock
      try {
        const view = await getCollabRun(runId)
        const curActive = get().scopes[scopeKey]?.activeRunId
        if (curActive && curActive !== runId) return
        const lastApplied = latestAppliedRefreshClock.get(runId) ?? 0
        if (reqClock < lastApplied) return
        latestAppliedRefreshClock.set(runId, reqClock)

        // Guard against stale HTTP snapshot resurrecting a stall already cleared by newer WS recovery
        // or from an earlier wake/round of the same member.
        let appliedView = view
        const recMap = recoveredOrderByRun.get(runId)
        const wbMap = wakeBoundaryClockByRun.get(runId)
        if (
          Array.isArray(view.stalled_members) &&
          view.stalled_members.length > 0 &&
          ((recMap && recMap.size > 0) || (wbMap && wbMap.size > 0))
        ) {
          const filtered = view.stalled_members.filter(
            (sm) =>
              (recMap?.get(sm.agent_id) ?? 0) <= reqClock &&
              (wbMap?.get(sm.agent_id) ?? 0) <= reqClock,
          )
          if (filtered.length !== view.stalled_members.length) {
            appliedView = { ...view, stalled_members: filtered }
          }
        }
        if (recMap && recMap.size > 0) {
          for (const [aid, recClock] of Array.from(recMap.entries())) {
            if (recClock < reqClock) recMap.delete(aid)
          }
          if (recMap.size === 0) recoveredOrderByRun.delete(runId)
        }
        if (wbMap && wbMap.size > 0) {
          for (const [aid, wbClock] of Array.from(wbMap.entries())) {
            if (wbClock < reqClock) wbMap.delete(aid)
          }
          if (wbMap.size === 0) wakeBoundaryClockByRun.delete(runId)
        }
        const pendMap = pendingStallByRun.get(runId)
        if (pendMap && pendMap.size > 0) {
          for (const [aid, stallClock] of Array.from(pendMap.entries())) {
            if (stallClock < reqClock) pendMap.delete(aid)
          }
          if (pendMap.size === 0) pendingStallByRun.delete(runId)
        }

        get()._applyRunView(scopeKey, appliedView)
        const isTerminal =
          appliedView.phase === 'completed' ||
          appliedView.phase === 'cancelled' ||
          appliedView.phase === 'failed'
        if (isTerminal) {
          const hasRunningMember = appliedView.members.some((m) => m.status === 'running')
          if (hasRunningMember) {
            // 终态瞬间若有成员正在取消收尾并结算中断用量，保留订阅直到全部转为待命，同时挂兜底轮询防漏帧
            scheduleDebouncedRefresh(scopeKey, runId, 1500)
          } else {
            detachAutonomousRunSocket(runId)
          }
        }
      } catch {
        /* ignore transient poll error */
      }
    },

    loadMemberTrace: async (scopeKey, runId, agentId) => {
      if (!runId || !agentId) return
      try {
        const trace = await getCollabMemberTrace(runId, agentId)
        set((state) => {
          const bucket = state.scopes[scopeKey]
          if (!bucket || bucket.activeRunId !== runId) return
          bucket.memberTraces[agentId] = trace
          // Hydrate active wake live buffer if we just opened an in-flight member!
          if (trace.active_wake && !bucket.memberLive[agentId]) {
            bucket.memberLive[agentId] = {
              text: trace.active_wake.text || '',
              thinking: trace.active_wake.thinking || '',
              tools: [],
              activeTool: trace.active_wake.active_tool
                ? {
                    name: trace.active_wake.active_tool.name,
                    argsPreview: trace.active_wake.active_tool.args_preview || '',
                    toolUseId: trace.active_wake.active_tool.tool_use_id || '',
                  }
                : null,
              statusLine: trace.active_wake.active_tool
                ? `${trace.active_wake.active_tool.name}${trace.active_wake.active_tool.args_preview ? ` · ${trace.active_wake.active_tool.args_preview}` : ''}`
                : extractSingleLinePreview(trace.active_wake.text || '') || '执行中…',
              updatedAt: Date.now(),
            }
          }
        })
      } catch (err) {
        console.warn('[collabAutonomousStore] loadMemberTrace failed:', err)
      }
    },

    pauseRun: async (scopeKey) => {
      const rid = get().scopes[scopeKey]?.activeRunId
      if (!rid) return
      try {
        const view = await pauseCollabRun(rid)
        get()._applyRunView(scopeKey, view)
      } catch (err) {
        set((state) => {
          const cur = state.scopes[scopeKey]
          if (cur) cur.error = err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    },

    resumeRun: async (scopeKey, options) => {
      const rid = get().scopes[scopeKey]?.activeRunId
      if (!rid) return
      try {
        const view = await resumeCollabRun(rid, options)
        get()._applyRunView(scopeKey, view)
        attachAutonomousRunSocket(scopeKey, rid)
      } catch (err) {
        set((state) => {
          const cur = state.scopes[scopeKey]
          if (cur) cur.error = err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    },

    stopRun: async (scopeKey) => {
      const rid = get().scopes[scopeKey]?.activeRunId
      if (!rid) return
      try {
        const view = await stopCollabRun(rid)
        get()._applyRunView(scopeKey, view)
        if (view.members.some((m) => m.status === 'running')) {
          scheduleDebouncedRefresh(scopeKey, rid, 1500)
        } else {
          detachAutonomousRunSocket(rid)
        }
      } catch (err) {
        set((state) => {
          const cur = state.scopes[scopeKey]
          if (cur) cur.error = err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    },

    toggleMemberPause: async (scopeKey, agentId, currentlyPaused, options) => {
      const rid = get().scopes[scopeKey]?.activeRunId
      if (!rid) return
      try {
        const view = currentlyPaused
          ? await resumeCollabMember(rid, agentId)
          : await pauseCollabMember(
              rid,
              agentId,
              options?.saveDraft ? { save_draft: true } : undefined,
            )
        get()._applyRunView(scopeKey, view)
      } catch (err) {
        set((state) => {
          const cur = state.scopes[scopeKey]
          if (cur) cur.error = err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    },

    sendInterjection: async (scopeKey, content, targetId) => {
      const rid = get().scopes[scopeKey]?.activeRunId
      if (!rid) return { queuedWhilePaused: false }
      try {
        const res = await interjectCollabRun(rid, content, targetId)
        get()._applyRunView(scopeKey, res.run)
        if (!res.queued_while_paused) {
          attachAutonomousRunSocket(scopeKey, rid)
        }
        return { queuedWhilePaused: Boolean(res.queued_while_paused) }
      } catch (err) {
        set((state) => {
          const cur = state.scopes[scopeKey]
          if (cur) cur.error = err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    },

    submitDecision: async (scopeKey, answer, decisionId) => {
      const rid = get().scopes[scopeKey]?.activeRunId
      if (!rid) return
      try {
        const view = await answerCollabDecision(rid, answer, decisionId)
        get()._applyRunView(scopeKey, view)
        attachAutonomousRunSocket(scopeKey, rid)
      } catch (err) {
        set((state) => {
          const cur = state.scopes[scopeKey]
          if (cur) cur.error = err instanceof Error ? err.message : String(err)
        })
        throw err
      }
    },

    markSeen: async (scopeKey) => {
      const run = get().scopes[scopeKey]?.run
      if (!run) return
      const seenSeq = await markCollabRunSeen(run.run_id, run.last_seq)
      set((state) => {
        const cur = state.scopes[scopeKey]?.run
        if (cur && cur.run_id === run.run_id) {
          cur.last_seen_seq = seenSeq
          cur.since_last_seen = []
          cur.unread_milestones = 0
        }
      })
    },
  })),
)

export function attachAutonomousRunSocket(scopeKey: string, runId: string): void {
  if (!runId) return
  const prevRunForScope = scopeSocketRunId.get(scopeKey)
  if (prevRunForScope && prevRunForScope !== runId) {
    detachAutonomousRunSocket(prevRunForScope)
  }
  detachAutonomousRunSocket(runId)
  scopeSocketRunId.set(scopeKey, runId)
  const channel = `collab:${runId}`
  const unsub = subscribeEventChannel(
    channel,
    (ev: EventPayload) => {
      const evType = String(ev.type || '')
      if (evType === 'replay_control') return
      // Cross-run isolation: ignore stale events from a previously attached run in this scope
      const curActive = useCollabAutonomousStore.getState().scopes[scopeKey]?.activeRunId
      if (curActive && curActive !== runId) return
      if (evType === 'member.streaming' && typeof ev.actor_id === 'string') {
        const data = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, unknown>
        const kind = String(data.kind || '')
        let isProgressStream = false
        if (kind === 'text' && typeof data.text === 'string') {
          if (data.text.length > 0) {
            enqueueTextDelta(scopeKey, runId, ev.actor_id, 'text', data.text)
            isProgressStream = true
          }
        } else if (kind === 'thinking' && typeof data.text === 'string') {
          if (data.text.length > 0) {
            enqueueTextDelta(scopeKey, runId, ev.actor_id, 'thinking', data.text)
            isProgressStream = true
          }
        } else {
          useCollabAutonomousStore.getState()._applyStructuredStream(scopeKey, ev.actor_id, data, runId)
          isProgressStream = kind === 'tool_start' || kind === 'tool_call' || kind === 'tool_result'
        }
        if (isProgressStream) {
          handleLiveRecoveryIfStalled(scopeKey, runId, ev.actor_id)
        }
        return
      }
      if (evType === 'member.progress_resumed' && typeof ev.actor_id === 'string') {
        handleLiveRecoveryIfStalled(scopeKey, runId, ev.actor_id)
        return
      }
      if (evType === 'member.no_progress') {
        if (typeof ev.actor_id === 'string') {
          recordPendingStall(runId, ev.actor_id)
        }
        scheduleDebouncedRefresh(scopeKey, runId, 100)
        return
      }
      if (evType === 'member.woke' && typeof ev.actor_id === 'string') {
        recordStallRecoveryClock(runId, ev.actor_id, true)
        useCollabAutonomousStore.getState()._resetMemberLive(scopeKey, ev.actor_id, runId)
      }
      if (evType === 'member.slept' && typeof ev.actor_id === 'string') {
        recordStallRecoveryClock(runId, ev.actor_id, true)
        const store = useCollabAutonomousStore.getState()
        store._resetMemberLive(scopeKey, ev.actor_id, runId)
        // If user has already opened this member's trace, refresh it seamlessly
        if (store.scopes[scopeKey]?.memberTraces[ev.actor_id]) {
          void store.loadMemberTrace(scopeKey, runId, ev.actor_id)
        }
      }
      const seq =
        typeof ev.seq === 'number'
          ? ev.seq
          : typeof ev.event_id === 'number'
            ? ev.event_id
            : null
      if (seq !== null) {
        const prev = runLastSeq.get(runId) ?? 0
        if (seq > prev) recordRunLastSeq(runId, seq)
      }
      scheduleDebouncedRefresh(scopeKey, runId)
    },
    {
      getLastEventId: () => runLastSeq.get(runId) ?? 0,
    },
  )
  socketUnsubs.set(runId, unsub)
}

function scheduleDebouncedRefresh(scopeKey: string, runId: string, delayMs = 150): void {
  const existing = refreshTimers.get(runId)
  if (existing) {
    if (existing.delayMs <= delayMs) return
    clearTimeout(existing.timer)
    refreshTimers.delete(runId)
  }
  const timer = setTimeout(() => {
    refreshTimers.delete(runId)
    void useCollabAutonomousStore.getState().refreshRun(scopeKey, runId)
  }, delayMs)
  refreshTimers.set(runId, { timer, delayMs })
}

export function detachAutonomousRunSocket(runId: string): void {
  const unsub = socketUnsubs.get(runId)
  if (unsub) {
    unsub()
    socketUnsubs.delete(runId)
  }
  for (const [scopeKey, activeRid] of Array.from(scopeSocketRunId.entries())) {
    if (activeRid === runId) scopeSocketRunId.delete(scopeKey)
  }
  const entry = refreshTimers.get(runId)
  if (entry) {
    clearTimeout(entry.timer)
    refreshTimers.delete(runId)
  }
  pendingStallByRun.delete(runId)
  recoveredOrderByRun.delete(runId)
  wakeBoundaryClockByRun.delete(runId)
  latestAppliedRefreshClock.delete(runId)
  for (const [key, chunk] of Array.from(pendingTextChunks.entries())) {
    if (chunk.runId === runId) pendingTextChunks.delete(key)
  }
}

export function resetAutonomousSocketsForTesting(): void {
  for (const rid of Array.from(socketUnsubs.keys())) {
    detachAutonomousRunSocket(rid)
  }
  for (const entry of refreshTimers.values()) {
    clearTimeout(entry.timer)
  }
  refreshTimers.clear()
  runLastSeq.clear()
  pendingTextChunks.clear()
  scopeSocketRunId.clear()
  scopeSelectSeq.clear()
  pendingStallByRun.clear()
  recoveredOrderByRun.clear()
  wakeBoundaryClockByRun.clear()
  latestAppliedRefreshClock.clear()
  stallEventClock = 0
  if (textFlushTimer) {
    clearTimeout(textFlushTimer)
    textFlushTimer = null
  }
}
