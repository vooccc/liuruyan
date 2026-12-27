/**
 * dailyTokenStore — 今日全局实时 Token 消耗状态
 *
 * 数据一致性协议（Snapshot Watermark + Monotonic Seq Delta Replay）：
 *   1. 后端每笔持久化到 prompt_cache_stats.jsonl 的记录都分配严格单调递增的 `seq`
 *      与唯一 `record_id`，`/stats/token_usage/today` 快照携带权威水位 `ledger_seq`。
 *   2. 收到实时增量 `daily_token_usage_updated` 时：
 *      - `seq <= snapshotSeq`：说明已包含在当前权威快照中，直接忽略（杜绝延迟推送重复叠加）。
 *      - `appliedSeqs.has(seq)` / `appliedRecordIds.has(record_id)`：重复投递去重。
 *      - `seq > snapshotSeq`：即时累加到内存视图，同时缓存在 `liveDeltasSinceSnapshot` 中。
 *   3. `refreshToday()` 返回快照时：
 *      - 旧水位快照（`incomingSeq < snapshotSeq`）绝不覆盖已提交的新水位。
 *      - 新水位快照采用为新基线后，自动重放 `liveDeltasSinceSnapshot` 中 `seq > incomingSeq`
 *        的增量并裁剪已纳入快照的旧增量（杜绝请求在途产生的实时事件被旧快照抹掉或双算）。
 *   4. 排行榜内部保留完整角色/模型累加数据，仅由 UI 展示层按需截取前 N 名，
 *      避免 6–12 人局中第 6 名以后角色被截断丢账。
 */

import { create } from 'zustand'
import {
  fetchTodayTokenUsage,
  type AgentTokenUsageItem,
  type DailyTokenDeltaEvent,
  type ModelTokenUsageItem,
  type TodayTokenUsageSummary,
} from '../api/tokenUsage'

const MAX_BUFFERED_DELTAS = 2000

function localTodayDate(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function calcHitRatio(cacheRead: number, cacheCreate: number, input: number): number {
  const denom = cacheRead + cacheCreate + input
  return denom > 0 ? cacheRead / denom : 0
}

function upsertModelList(
  list: ModelTokenUsageItem[],
  model: string,
  dIn: number,
  dOut: number,
  dCr: number,
  dCc: number,
): ModelTokenUsageItem[] {
  const key = model || '(未知模型)'
  const dTotal = dIn + dOut + dCr + dCc
  const idx = list.findIndex((item) => item.model === key)
  const next = list.map((item) => ({ ...item }))
  if (idx >= 0) {
    const cur = next[idx]
    cur.call_count += 1
    cur.input_tokens += dIn
    cur.output_tokens += dOut
    cur.cache_read += dCr
    cur.cache_create += dCc
    cur.total_tokens += dTotal
    cur.hit_ratio = calcHitRatio(cur.cache_read, cur.cache_create, cur.input_tokens)
    cur.estimated_savings_tokens = Math.floor(cur.cache_read * 0.9)
  } else {
    next.push({
      model: key,
      call_count: 1,
      input_tokens: dIn,
      output_tokens: dOut,
      cache_read: dCr,
      cache_create: dCc,
      total_tokens: dTotal,
      hit_ratio: calcHitRatio(dCr, dCc, dIn),
      estimated_savings_tokens: Math.floor(dCr * 0.9),
    })
  }
  next.sort((a, b) => b.total_tokens - a.total_tokens)
  return next
}

function upsertAgentList(
  list: AgentTokenUsageItem[],
  agentId: string,
  dIn: number,
  dOut: number,
  dCr: number,
  dCc: number,
): AgentTokenUsageItem[] {
  const key = agentId || '(未知角色)'
  const dTotal = dIn + dOut + dCr + dCc
  const idx = list.findIndex((item) => item.agent_id === key)
  const next = list.map((item) => ({ ...item }))
  if (idx >= 0) {
    const cur = next[idx]
    cur.call_count += 1
    cur.input_tokens += dIn
    cur.output_tokens += dOut
    cur.cache_read += dCr
    cur.cache_create += dCc
    cur.total_tokens += dTotal
    cur.hit_ratio = calcHitRatio(cur.cache_read, cur.cache_create, cur.input_tokens)
    cur.estimated_savings_tokens = Math.floor(cur.cache_read * 0.9)
  } else {
    next.push({
      agent_id: key,
      call_count: 1,
      input_tokens: dIn,
      output_tokens: dOut,
      cache_read: dCr,
      cache_create: dCc,
      total_tokens: dTotal,
      hit_ratio: calcHitRatio(dCr, dCc, dIn),
      estimated_savings_tokens: Math.floor(dCr * 0.9),
    })
  }
  next.sort((a, b) => b.total_tokens - a.total_tokens)
  return next
}

function normalizeSeq(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
    return Math.floor(val)
  }
  return null
}

function applyOneDelta(
  base: TodayTokenUsageSummary,
  delta: DailyTokenDeltaEvent,
  sessionSet: Set<string>,
  canTrackSessions: boolean,
): TodayTokenUsageSummary {
  const dIn = Math.max(Number(delta.input_tokens) || 0, 0)
  const dOut = Math.max(Number(delta.output_tokens) || 0, 0)
  const dCr = Math.max(Number(delta.cache_read) || 0, 0)
  const dCc = Math.max(Number(delta.cache_create) || 0, 0)

  const input_tokens = base.input_tokens + dIn
  const output_tokens = base.output_tokens + dOut
  const cache_read = base.cache_read + dCr
  const cache_create = base.cache_create + dCc
  const total_tokens = input_tokens + output_tokens + cache_read + cache_create

  let active_sessions = base.active_sessions
  const cleanSid = typeof delta.session_id === 'string' ? delta.session_id.trim() : ''
  if (cleanSid && canTrackSessions && !sessionSet.has(cleanSid)) {
    sessionSet.add(cleanSid)
    active_sessions = Math.max(base.active_sessions + 1, sessionSet.size)
  }

  return {
    ...base,
    call_count: base.call_count + 1,
    input_tokens,
    output_tokens,
    cache_read,
    cache_create,
    total_tokens,
    active_sessions,
    active_session_ids: canTrackSessions ? Array.from(sessionSet).sort() : base.active_session_ids,
    hit_ratio: calcHitRatio(cache_read, cache_create, input_tokens),
    estimated_savings_tokens: Math.floor(cache_read * 0.9),
    top_models: upsertModelList(base.top_models || [], delta.model || '', dIn, dOut, dCr, dCc),
    top_agents: upsertAgentList(base.top_agents || [], delta.agent_id || '', dIn, dOut, dCr, dCc),
    updated_at: Date.now() / 1000,
  }
}

interface DailyTokenStoreState {
  today: TodayTokenUsageSummary | null
  loading: boolean
  hydrated: boolean
  lastTickAt: number
  lastDeltaTokens: number
  refreshToday: () => Promise<void>
  applyDelta: (delta: DailyTokenDeltaEvent) => void
  reset: () => void
}

let inflightRefresh: Promise<void> | null = null
let pendingFollowupRefresh = false
let storeGeneration = 0
let activeRefreshCount = 0
let snapshotDate = ''
let snapshotSeq: number | null = null
let latestKnownDate = ''
let seenSessionIds = new Set<string>()
let seenSessionDate = ''
let appliedSeqs = new Set<number>()
let appliedRecordIds = new Set<string>()
let liveDeltasSinceSnapshot: DailyTokenDeltaEvent[] = []
// 兼容无 ledger_seq 的旧快照/单测桩：记录刷新期间到达的无序号增量，防止旧快照覆盖
let inflightUnsequencedDeltas: DailyTokenDeltaEvent[] = []
let preRefreshSnapshot: TodayTokenUsageSummary | null = null

function seedSessionsFromSnapshot(data: TodayTokenUsageSummary): boolean {
  if (Array.isArray(data.active_session_ids)) {
    seenSessionIds = new Set(
      data.active_session_ids.map((s) => String(s || '').trim()).filter(Boolean),
    )
    seenSessionDate = data.date
    return true
  }
  seenSessionIds = new Set()
  seenSessionDate = ''
  return false
}

function rebuildAppliedSets(deltas: DailyTokenDeltaEvent[]): void {
  appliedSeqs = new Set<number>()
  appliedRecordIds = new Set<string>()
  for (const d of deltas) {
    const s = normalizeSeq(d.seq)
    if (s !== null && s > 0) appliedSeqs.add(s)
    const rid = typeof d.record_id === 'string' ? d.record_id.trim() : ''
    if (rid) appliedRecordIds.add(rid)
  }
}

export const useDailyTokenStore = create<DailyTokenStoreState>((set, get) => ({
  today: null,
  loading: false,
  hydrated: false,
  lastTickAt: 0,
  lastDeltaTokens: 0,

  refreshToday: async () => {
    if (inflightRefresh) {
      // 在途刷新期间再次收到重连/跨午夜/手动校准信号：不无限并发，合并排队一次权威校准
      pendingFollowupRefresh = true
      return inflightRefresh
    }
    set({ loading: true })
    const myGen = storeGeneration
    activeRefreshCount += 1
    preRefreshSnapshot = get().today
    inflightUnsequencedDeltas = []

    const task = fetchTodayTokenUsage()
      .then((data) => {
        if (myGen !== storeGeneration) return

        // 跨午夜保护：已观察到更新自然日的事件/快照时，绝不接受更早自然日的在途旧快照回退
        if (latestKnownDate && data.date && data.date < latestKnownDate) {
          set({ loading: false })
          return
        }
        if (data.date && (!latestKnownDate || data.date > latestKnownDate)) {
          latestKnownDate = data.date
        }

        const cur = get().today
        const incomingSeq = normalizeSeq(data.ledger_seq)
        const isSameDay = Boolean(cur && cur.date === data.date)

        // 同日瞬态空快照保护：追加式账本在同一自然日内不会把已确认用量归零
        // （真正跨日切换在 !isSameDay 分支处理，手动清空/重置走 reset()）
        if (
          isSameDay &&
          cur &&
          cur.total_tokens > 0 &&
          data.total_tokens === 0 &&
          data.call_count === 0
        ) {
          set({ hydrated: true, loading: false })
          return
        }

        // 场景 1：同日且具备权威记账水位 ledger_seq
        if (isSameDay && incomingSeq !== null) {
          // 旧水位快照绝不能回退已提交的更新水位
          if (snapshotSeq !== null && incomingSeq < snapshotSeq) {
            set({ hydrated: true, loading: false })
            return
          }

          snapshotDate = data.date
          snapshotSeq = incomingSeq
          const canTrackSessions = seedSessionsFromSnapshot(data)

          // 只重放严格晚于本快照水位的增量，已纳入快照的旧增量自然淘汰（不丢不重）
          const remaining = liveDeltasSinceSnapshot.filter((d) => {
            if ((d.date || data.date) !== data.date) return false
            const ds = normalizeSeq(d.seq)
            return ds !== null && ds > incomingSeq
          })
          liveDeltasSinceSnapshot = remaining
          rebuildAppliedSets(remaining)

          let merged: TodayTokenUsageSummary = {
            ...data,
            top_models: (data.top_models || []).map((m) => ({ ...m })),
            top_agents: (data.top_agents || []).map((a) => ({ ...a })),
          }
          for (const d of remaining) {
            merged = applyOneDelta(merged, d, seenSessionIds, canTrackSessions)
          }

          set({
            today: merged,
            hydrated: true,
            loading: false,
          })
          return
        }

        // 场景 2：首次水合或跨午夜（date 变更）
        if (!isSameDay) {
          snapshotDate = data.date
          snapshotSeq = incomingSeq
          const canTrackSessions = seedSessionsFromSnapshot(data)

          const remaining =
            incomingSeq !== null
              ? liveDeltasSinceSnapshot.filter((d) => {
                  if ((d.date || data.date) !== data.date) return false
                  const ds = normalizeSeq(d.seq)
                  return ds !== null && ds > incomingSeq
                })
              : []
          liveDeltasSinceSnapshot = remaining
          rebuildAppliedSets(remaining)

          let merged: TodayTokenUsageSummary = {
            ...data,
            top_models: (data.top_models || []).map((m) => ({ ...m })),
            top_agents: (data.top_agents || []).map((a) => ({ ...a })),
          }
          for (const d of remaining) {
            merged = applyOneDelta(merged, d, seenSessionIds, canTrackSessions)
          }

          set({
            today: merged,
            hydrated: true,
            loading: false,
          })
          return
        }

        // 场景 3：同日且上游/单测桩未携带 ledger_seq 的兼容路径
        const canTrackSessions = seedSessionsFromSnapshot(data)
        let merged: TodayTokenUsageSummary = {
          ...data,
          top_models: (data.top_models || []).map((m) => ({ ...m })),
          top_agents: (data.top_agents || []).map((a) => ({ ...a })),
        }
        // 若刷新期间收到了新的实时增量，且返回快照尚未前进到刷新前基线之后，重放这些在途增量避免被旧快照抹掉
        if (
          inflightUnsequencedDeltas.length > 0 &&
          preRefreshSnapshot &&
          preRefreshSnapshot.date === data.date &&
          data.call_count <= preRefreshSnapshot.call_count &&
          data.total_tokens <= preRefreshSnapshot.total_tokens
        ) {
          for (const d of inflightUnsequencedDeltas) {
            if ((d.date || data.date) !== data.date) continue
            merged = applyOneDelta(merged, d, seenSessionIds, canTrackSessions)
          }
        }
        set({
          today: merged,
          hydrated: true,
          loading: false,
        })
      })
      .catch(() => {
        if (myGen === storeGeneration) {
          set({ loading: false })
        }
      })
      .finally(() => {
        if (myGen !== storeGeneration) return
        activeRefreshCount = Math.max(0, activeRefreshCount - 1)
        inflightUnsequencedDeltas = []
        preRefreshSnapshot = null
        inflightRefresh = null
        if (pendingFollowupRefresh) {
          pendingFollowupRefresh = false
          void get().refreshToday()
        }
      })
    inflightRefresh = task
    return task
  },

  applyDelta: (delta) => {
    const dIn = Math.max(Number(delta.input_tokens) || 0, 0)
    const dOut = Math.max(Number(delta.output_tokens) || 0, 0)
    const dCr = Math.max(Number(delta.cache_read) || 0, 0)
    const dCc = Math.max(Number(delta.cache_create) || 0, 0)
    const dTotal = dIn + dOut + dCr + dCc
    if (dTotal <= 0) return

    const eventDate = delta.date || localTodayDate()
    // 迟到的旧自然日事件直接忽略，防止跨午夜后回退到昨日
    if (latestKnownDate && eventDate < latestKnownDate) {
      return
    }
    if (!latestKnownDate || eventDate > latestKnownDate) {
      latestKnownDate = eventDate
    }

    const seq = normalizeSeq(delta.seq)
    const hasPositiveSeq = seq !== null && seq > 0
    const recId = typeof delta.record_id === 'string' ? delta.record_id.trim() : ''
    const cur = get().today

    // 尚未水合或已跨午夜：若带 seq 则先暂存，避免拉取的权威快照早于该事件时丢账
    if (!cur || cur.date !== eventDate) {
      if (hasPositiveSeq) {
        if (!appliedSeqs.has(seq) && !(recId && appliedRecordIds.has(recId))) {
          appliedSeqs.add(seq)
          if (recId) appliedRecordIds.add(recId)
          liveDeltasSinceSnapshot.push({ ...delta, date: eventDate })
          if (liveDeltasSinceSnapshot.length > MAX_BUFFERED_DELTAS) {
            liveDeltasSinceSnapshot = liveDeltasSinceSnapshot.slice(-MAX_BUFFERED_DELTAS)
          }
        }
      }
      const nextTickAt = Math.max(Date.now(), get().lastTickAt + 1)
      set({ lastTickAt: nextTickAt, lastDeltaTokens: dTotal })
      void get().refreshToday()
      return
    }

    // 1. 按唯一 record_id 与权威快照水位 ledger_seq 严格去重
    if (recId && appliedRecordIds.has(recId)) {
      return
    }
    if (hasPositiveSeq) {
      if (snapshotDate === cur.date && snapshotSeq !== null && seq <= snapshotSeq) {
        // 已包含在最新权威快照中（延迟推送），绝不重复累加
        return
      }
      if (appliedSeqs.has(seq)) {
        return
      }
      appliedSeqs.add(seq)
      if (recId) appliedRecordIds.add(recId)
      liveDeltasSinceSnapshot.push({ ...delta, date: eventDate })
      if (liveDeltasSinceSnapshot.length > MAX_BUFFERED_DELTAS) {
        liveDeltasSinceSnapshot = liveDeltasSinceSnapshot.slice(-MAX_BUFFERED_DELTAS)
      }
    } else {
      if (recId) appliedRecordIds.add(recId)
      if (activeRefreshCount > 0) {
        inflightUnsequencedDeltas.push({ ...delta, date: eventDate })
      }
    }

    const updated = applyOneDelta(cur, delta, seenSessionIds, seenSessionDate === cur.date)
    const nextTickAt = Math.max(Date.now(), get().lastTickAt + 1)
    set({
      today: updated,
      lastTickAt: nextTickAt,
      lastDeltaTokens: dTotal,
    })
  },

  reset: () => {
    storeGeneration += 1
    inflightRefresh = null
    pendingFollowupRefresh = false
    activeRefreshCount = 0
    snapshotDate = ''
    snapshotSeq = null
    latestKnownDate = ''
    seenSessionIds = new Set()
    seenSessionDate = ''
    appliedSeqs = new Set()
    appliedRecordIds = new Set()
    liveDeltasSinceSnapshot = []
    inflightUnsequencedDeltas = []
    preRefreshSnapshot = null
    set({
      today: null,
      loading: false,
      hydrated: false,
      lastTickAt: 0,
      lastDeltaTokens: 0,
    })
  },
}))
