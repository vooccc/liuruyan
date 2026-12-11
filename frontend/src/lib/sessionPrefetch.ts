/**
 * 会话切换加速服务：Hover 意图预取 + 顶部常用会话空闲预热 + 尾部页水合工具。
 *
 * 所有定时器与在途状态均托管在模块级 Map（严格遵循 .lry/rules/09-frontend-per-sid-state-discipline.md，
 * 绝不挂在组件 useRef 上）。
 */

import { getSession, INITIAL_SESSION_PAGE_SIZE, type Session } from '../api/chat'
import { buildSessionMessages } from '../components/chatSessionMessages'
import { useAppStore, type ChatSessionMessageMeta } from '../stores/useAppStore'
import { writeSessionSnapshot } from '../services/sessionSnapshotCache'

const HOVER_PREFETCH_DELAY_MS = 90
const PREWARM_TOP_COUNT = 3
const PREWARM_INITIAL_DELAY_MS = 900
const PREWARM_STAGGER_MS = 260

const hoverTimers = new Map<string, ReturnType<typeof setTimeout>>()
const inFlightPrefetches = new Set<string>()
let prewarmScheduled = false

/** 将服务端返回的 session（全量或尾部页）转为 store meta，补齐分页边界字段。 */
export function extractSessionMeta(session: Session): ChatSessionMessageMeta {
  const loadedCount = Array.isArray(session.messages) ? session.messages.length : 0
  const loadedStartIndex = typeof session.loadedStartIndex === 'number' ? session.loadedStartIndex : 0
  const totalMessages = typeof session.totalMessages === 'number'
    ? session.totalMessages
    : loadedStartIndex + loadedCount
  const hasMoreHistory = typeof session.hasMoreHistory === 'boolean'
    ? session.hasMoreHistory
    : loadedStartIndex > 0

  return {
    updatedAt: session.updatedAt,
    messageCount: session.messageCount,
    historyRevision: session.historyRevision,
    nextMessageSeq: session.nextMessageSeq,
    hasMoreHistory,
    loadedStartIndex,
    totalMessages,
  }
}

/**
 * 将服务端返回的尾部页（session）与 store 现有前缀无缝合入。
 *
 * 场景：用户此前已向上翻页加载了 loadedStartIndex=0..90 的历史，之后后台对账拿到
 * 尾部页 loadedStartIndex=65..95 —— 只要 historyRevision 未倒退且本地有更早的已加载前缀，
 * 保留本地早于新尾部页首条 seq 的前缀，避免把用户已经翻出来的历史裁丢。
 */
export function mergeSessionPageWithExisting(
  session: Session,
  previousMessages: ReturnType<typeof buildSessionMessages>,
  previousMeta?: ChatSessionMessageMeta,
): { messages: ReturnType<typeof buildSessionMessages>; meta: ChatSessionMessageMeta } {
  const nextMeta = extractSessionMeta(session)
  const serverStart = nextMeta.loadedStartIndex ?? 0
  const prevStart = previousMeta?.loadedStartIndex ?? 0
  const sameRevision = (
    previousMeta?.historyRevision === undefined
    || nextMeta.historyRevision === undefined
    || previousMeta.historyRevision === nextMeta.historyRevision
  )

  // 若服务端只返回尾部页，且本地已加载了更早的前缀（prevStart < serverStart），拆分前缀后合并尾部
  if (serverStart > 0 && sameRevision && previousMessages.length > 0 && prevStart < serverStart) {
    const firstServerSeq = (session.messages || []).find(
      (m) => typeof m.message_seq === 'number' && m.message_seq > 0,
    )?.message_seq
    if (typeof firstServerSeq === 'number') {
      const olderPrefix = previousMessages.filter(
        (m) => typeof m.message_seq === 'number' && m.message_seq > 0 && m.message_seq < firstServerSeq,
      )
      if (olderPrefix.length > 0) {
        const tailPrev = previousMessages.filter(
          (m) => !(typeof m.message_seq === 'number' && m.message_seq > 0 && m.message_seq < firstServerSeq),
        )
        const mergedTail = buildSessionMessages(session, tailPrev)
        // 为避免合并后局部 id 与 olderPrefix 冲突，偏移 mergedTail 的临时数值 id
        const maxOlderId = olderPrefix.reduce((acc, m) => Math.max(acc, m.id || 0), 0)
        const reindexedTail = mergedTail.map((m, idx) => ({
          ...m,
          id: m.id <= maxOlderId ? maxOlderId + idx + 1 : m.id,
        }))
        return {
          messages: [...olderPrefix, ...reindexedTail],
          meta: {
            ...nextMeta,
            loadedStartIndex: prevStart,
            hasMoreHistory: prevStart > 0,
          },
        }
      }
    }
  }

  return {
    messages: buildSessionMessages(session, previousMessages),
    meta: nextMeta,
  }
}

export function isSessionCacheFresh(
  sessionId: string,
  hint?: Pick<Session, 'updatedAt' | 'messageCount' | 'historyRevision' | 'nextMessageSeq'>,
): boolean {
  const entry = useAppStore.getState().sessions[sessionId]
  const cached = entry?.chatMessages
  const meta = entry?.messageMeta
  if (!cached || cached.length === 0 || !meta) return false
  if (cached.some((m) => m.isStreaming === true)) return false
  if (!hint) return true
  if (hint.updatedAt && meta.updatedAt !== hint.updatedAt) return false
  if (typeof hint.messageCount === 'number' && meta.messageCount !== hint.messageCount) return false
  if (typeof hint.historyRevision === 'number' && meta.historyRevision !== hint.historyRevision) return false
  if (typeof hint.nextMessageSeq === 'number' && meta.nextMessageSeq !== hint.nextMessageSeq) return false
  return true
}

/** 立即预取单个会话的尾部页并水合进 RAM store + IndexedDB 热缓存（幂等去重）。 */
export async function prefetchSessionTail(
  sessionId: string,
  hint?: Pick<Session, 'updatedAt' | 'messageCount' | 'historyRevision' | 'nextMessageSeq'>,
): Promise<void> {
  if (!sessionId) return
  if (hint && (hint.messageCount ?? 0) <= 0) return
  if (isSessionCacheFresh(sessionId, hint)) return
  if (inFlightPrefetches.has(sessionId)) return

  inFlightPrefetches.add(sessionId)
  try {
    const live = await getSession(sessionId, { limit: INITIAL_SESSION_PAGE_SIZE })
    const storeState = useAppStore.getState()
    const prevEntry = storeState.sessions[sessionId]
    const prevMessages = prevEntry?.chatMessages || []
    const { messages, meta } = mergeSessionPageWithExisting(live, prevMessages, prevEntry?.messageMeta)
    storeState.hydrateSessionChatMessages(sessionId, messages, meta)
    void writeSessionSnapshot(sessionId, messages, meta)
  } catch {
    // 预取静默失败，绝不干扰主交互
  } finally {
    inFlightPrefetches.delete(sessionId)
  }
}

/** 侧栏悬停触发：停留 90ms 才发预取，快速扫过列表不会产生请求风暴。 */
export function scheduleSessionPrefetch(
  sessionId: string,
  hint?: Pick<Session, 'updatedAt' | 'messageCount' | 'historyRevision' | 'nextMessageSeq'>,
): void {
  if (!sessionId) return
  if (isSessionCacheFresh(sessionId, hint)) return
  cancelSessionPrefetch(sessionId)
  const timer = setTimeout(() => {
    hoverTimers.delete(sessionId)
    void prefetchSessionTail(sessionId, hint)
  }, HOVER_PREFETCH_DELAY_MS)
  hoverTimers.set(sessionId, timer)
}

export function cancelSessionPrefetch(sessionId: string): void {
  const timer = hoverTimers.get(sessionId)
  if (timer !== undefined) {
    clearTimeout(timer)
    hoverTimers.delete(sessionId)
  }
}

/** 启动进入工作台后空闲期静默预热最近 3 个常用非协作会话（单次生效，错峰执行）。 */
export function prewarmTopSessions(sessions: Session[], currentSessionId?: string | null): void {
  if (prewarmScheduled || !sessions.length) return
  const candidates = sessions
    .filter((s) => (
      s.id !== currentSessionId
      && s.metadata?.collab_type !== 'scene'
      && (s.messageCount ?? 0) > 0
    ))
    .slice()
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    .slice(0, PREWARM_TOP_COUNT)

  if (!candidates.length) return
  prewarmScheduled = true

  setTimeout(() => {
    candidates.forEach((sess, idx) => {
      setTimeout(() => {
        void prefetchSessionTail(sess.id, sess)
      }, idx * PREWARM_STAGGER_MS)
    })
  }, PREWARM_INITIAL_DELAY_MS)
}
