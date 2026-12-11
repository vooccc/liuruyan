import { useCallback, useEffect, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { getSession, INITIAL_SESSION_PAGE_SIZE, type Session } from '../api/chat'
import { buildSessionMessages } from './chatSessionMessages'
import type { ChatTimelineItem } from './chatExternalHandle'
import { readSessionChatMessages, readSessionMessageMeta } from './useChatSessionRuntime'
import { useAppStore, setPinnedChatSessionId } from '../stores/useAppStore'
import { readSessionSnapshot, writeSessionSnapshot } from '../services/sessionSnapshotCache'
import { mergeSessionPageWithExisting } from '../lib/sessionPrefetch'

const ANTI_FLASH_SKELETON_DELAY_MS = 180
const OLDER_PAGE_SIZE = 30

interface UseChatSessionLoaderParams {
  currentSession?: Session | null
  sessionIdRef: MutableRefObject<string>
  setIsLoading: Dispatch<SetStateAction<boolean>>
  setTimelineItems?: Dispatch<SetStateAction<ChatTimelineItem[]>>
  syncTimelineItems: (sid: string) => void
  hasCachedMessages?: boolean
}

export function useChatSessionLoader({
  currentSession,
  sessionIdRef,
  setIsLoading,
  setTimelineItems,
  syncTimelineItems,
  hasCachedMessages = false,
}: UseChatSessionLoaderParams) {
  const [hydratingSessionId, setHydratingSessionId] = useState<string | null>(null)
  const [settledSessionId, setSettledSessionId] = useState<string | null>(null)
  const [skeletonSessionId, setSkeletonSessionId] = useState<string | null>(null)
  const [loadingOlderForId, setLoadingOlderForId] = useState<string | null>(null)

  const activeTargetId = currentSession?.id || ''
  const sessionMeta = useAppStore((state) => (
    activeTargetId ? state.sessions[activeTargetId]?.messageMeta : undefined
  ))

  const hasInlineMessages = Boolean(
    activeTargetId &&
    Array.isArray(currentSession?.messages) &&
    currentSession.messages.length > 0,
  )
  // 无论消息来自内联对象（待首帧水合进 store）还是远端拉取（messageCount > 0 或未知），
  // 在 store 尚未水合完成前都保持 isSessionLoading=true，彻底杜绝 1 帧闪出欢迎页/创建会话界面。
  const expectsInitialHydration = Boolean(
    activeTargetId &&
    !hasCachedMessages &&
    (hasInlineMessages || currentSession?.messageCount === undefined || currentSession.messageCount > 0),
  )
  const isSessionLoading = Boolean(
    activeTargetId &&
    !hasCachedMessages &&
    (hydratingSessionId === activeTargetId || (expectsInitialHydration && settledSessionId !== activeTargetId)),
  )

  // 140ms 防闪门控：前 140ms 内暂不露出骨架屏，让 ChatTimeline 保留轻柔压暗的上一屏画面；
  // 命中尾部游标分页 / Hover 预取 / IndexedDB 时通常 2–40ms 即达，用户全程无闪烁感。
  useEffect(() => {
    if (!isSessionLoading || !activeTargetId) {
      setSkeletonSessionId(null)
      return
    }
    const timer = window.setTimeout(() => {
      setSkeletonSessionId(activeTargetId)
    }, ANTI_FLASH_SKELETON_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [isSessionLoading, activeTargetId])

  const showLoadingSkeleton = Boolean(isSessionLoading && skeletonSessionId === activeTargetId)
  const loadedStartIndex = sessionMeta?.loadedStartIndex ?? 0
  const hasRemoteMoreHistory = Boolean(
    activeTargetId && (sessionMeta?.hasMoreHistory || loadedStartIndex > 0),
  )
  const remoteHiddenCount = hasRemoteMoreHistory ? Math.max(0, loadedStartIndex) : 0
  const isLoadingOlderHistory = Boolean(activeTargetId && loadingOlderForId === activeTargetId)

  const loadOlderHistory = useCallback(async (): Promise<boolean> => {
    const sid = sessionIdRef.current
    if (!sid || loadingOlderForId === sid) return false
    const meta = readSessionMessageMeta(sid)
    const startIdx = meta?.loadedStartIndex ?? 0
    if (startIdx <= 0) return false

    setLoadingOlderForId(sid)
    try {
      const olderPage = await getSession(sid, {
        limit: OLDER_PAGE_SIZE,
        beforeIndex: startIdx,
      })
      if (sessionIdRef.current !== sid) return false
      const existing = readSessionChatMessages(sid)
      const builtOlder = buildSessionMessages(olderPage, [])
      // 偏移旧页临时数值 id，避免与现有页内局部 id 冲突
      const minExistingId = existing.reduce((acc, m) => Math.min(acc, m.id || 0), Number.MAX_SAFE_INTEGER)
      const baseOffset = Number.isFinite(minExistingId) ? Math.min(0, minExistingId - builtOlder.length - 10) : 0
      const reindexedOlder = builtOlder.map((m, idx) => ({
        ...m,
        id: baseOffset - (builtOlder.length - idx),
      }))
      const nextStart = typeof olderPage.loadedStartIndex === 'number'
        ? olderPage.loadedStartIndex
        : Math.max(0, startIdx - builtOlder.length)
      const hasMore = typeof olderPage.hasMoreHistory === 'boolean'
        ? olderPage.hasMoreHistory
        : nextStart > 0

      useAppStore.getState().prependSessionChatMessages(sid, reindexedOlder, {
        loadedStartIndex: nextStart,
        hasMoreHistory: hasMore,
        totalMessages: olderPage.totalMessages ?? meta?.totalMessages,
      })
      syncTimelineItems(sid)
      return reindexedOlder.length > 0
    } catch (error) {
      console.debug('[useChatSessionLoader] loadOlderHistory failed:', error)
      return false
    } finally {
      setLoadingOlderForId((curr) => (curr === sid ? null : curr))
    }
  }, [loadingOlderForId, sessionIdRef, syncTimelineItems])

  useEffect(() => {
    const targetSessionId = currentSession?.id || ''
    sessionIdRef.current = targetSessionId
    setPinnedChatSessionId(targetSessionId || null)
    // P1.1（架构重构 2026-05-23）：loading 真值改读 store。
    setIsLoading(useAppStore.getState().sessions[targetSessionId]?.loading || false)

    if (!targetSessionId) {
      setHydratingSessionId(null)
      setSettledSessionId(null)
      setTimelineItems?.([])
      return
    }

    // 切入新会话时清掉旧的 settled 标记，防止快速连点 A→B→A（且 A 被驱逐）时误判已 settle
    setSettledSessionId((prev) => (prev === targetSessionId ? null : prev))

    const cachedMessages = readSessionChatMessages(targetSessionId)
    const cachedMeta = readSessionMessageMeta(targetSessionId)
    const hasInFlightStreaming = cachedMessages.some((message) => message.isStreaming === true)
    const cacheIsFresh = Boolean(
      !hasInFlightStreaming &&
      cachedMessages.length > 0 &&
      cachedMeta &&
      cachedMeta.updatedAt === currentSession?.updatedAt &&
      cachedMeta.messageCount === currentSession?.messageCount &&
      (currentSession?.historyRevision === undefined || cachedMeta.historyRevision === currentSession.historyRevision) &&
      (currentSession?.nextMessageSeq === undefined || cachedMeta.nextMessageSeq === currentSession.nextMessageSeq),
    )

    // 只要 RAM store 已有缓存（哪怕仍在 streaming 或服务端有更新），先 0ms 立即展示，再在后台静默对账。
    if (cachedMessages.length > 0) {
      syncTimelineItems(targetSessionId)
    } else if (!(currentSession?.id === targetSessionId && Array.isArray(currentSession.messages) && currentSession.messages.length > 0)) {
      setTimelineItems?.([])
    }

    let cancelled = false

    const applySessionSnapshot = (session: Session) => {
      if (cancelled || sessionIdRef.current !== targetSessionId) return

      const previousMessages = readSessionChatMessages(targetSessionId)
      const previousMeta = readSessionMessageMeta(targetSessionId)
      const { messages: nextMessages, meta: nextMeta } = mergeSessionPageWithExisting(
        session,
        previousMessages,
        previousMeta,
      )

      const previousTail = previousMessages[previousMessages.length - 1]
      const nextTail = nextMessages[nextMessages.length - 1]
      const hasMeaningfulChange = (
        previousMeta?.updatedAt !== nextMeta.updatedAt
        || previousMeta?.messageCount !== nextMeta.messageCount
        || previousMeta?.historyRevision !== nextMeta.historyRevision
        || previousMeta?.nextMessageSeq !== nextMeta.nextMessageSeq
        || previousMeta?.loadedStartIndex !== nextMeta.loadedStartIndex
        || previousMeta?.hasMoreHistory !== nextMeta.hasMoreHistory
        || previousMessages.length !== nextMessages.length
        || previousTail?.id !== nextTail?.id
        || previousTail?.message_seq !== nextTail?.message_seq
        || previousTail?.history_revision !== nextTail?.history_revision
        || previousTail?.timestamp !== nextTail?.timestamp
        || previousTail?.content !== nextTail?.content
      )

      if (!hasMeaningfulChange) return

      useAppStore.getState().hydrateSessionChatMessages(targetSessionId, nextMessages, nextMeta)
      void writeSessionSnapshot(targetSessionId, nextMessages, nextMeta)

      if (!cancelled && sessionIdRef.current === targetSessionId) {
        syncTimelineItems(targetSessionId)
      }
    }

    const syncSessionSnapshot = async () => {
      if (cancelled) return
      try {
        const session = await getSession(targetSessionId, { limit: INITIAL_SESSION_PAGE_SIZE })
        if (cancelled || sessionIdRef.current !== targetSessionId) return
        applySessionSnapshot(session)
      } catch (error) {
        console.debug('[useChatSessionLoader] Error in syncSessionSnapshot:', error)
        return
      }
    }

    async function loadMessages() {
      if (cacheIsFresh) {
        setHydratingSessionId(null)
        setSettledSessionId(targetSessionId)
        return
      }

      // 如果 currentSession 已经带有完整/尾部页 messages 数据（例如启动预拉取），直接就地水合 0ms 秒开！
      if (
        currentSession?.id === targetSessionId &&
        Array.isArray(currentSession.messages) &&
        currentSession.messages.length > 0
      ) {
        applySessionSnapshot(currentSession)
        setHydratingSessionId(null)
        setSettledSessionId(targetSessionId)
        return
      }

      const needsInitialVisibleFetch = cachedMessages.length === 0 && (currentSession?.messageCount ?? 0) > 0
      if (needsInitialVisibleFetch) {
        setHydratingSessionId(targetSessionId)
      } else {
        setHydratingSessionId(null)
      }

      // IndexedDB SWR 热快照：重启或 RAM 驱逐后 ~2–5ms 先把最近 30 条上屏，
      // 同时并行拉取后端尾部页静默对账（版本一致时零重绘）。
      const snapshotPromise = needsInitialVisibleFetch
        ? readSessionSnapshot(targetSessionId)
            .then((snapshot) => {
              if (cancelled || sessionIdRef.current !== targetSessionId || !snapshot) return
              if (readSessionChatMessages(targetSessionId).length > 0) return
              useAppStore.getState().hydrateSessionChatMessages(
                targetSessionId,
                snapshot.messages,
                snapshot.meta,
              )
              syncTimelineItems(targetSessionId)
            })
            .catch(() => {})
        : Promise.resolve()

      try {
        await Promise.all([snapshotPromise, syncSessionSnapshot()])
      } finally {
        if (!cancelled) {
          setHydratingSessionId((curr) => (curr === targetSessionId ? null : curr))
          setSettledSessionId(targetSessionId)
        }
      }
    }

    loadMessages()

    return () => {
      cancelled = true
    }
  }, [
    currentSession?.id,
    setIsLoading,
    setTimelineItems,
    syncTimelineItems,
  ])

  return {
    isSessionLoading,
    showLoadingSkeleton,
    hasRemoteMoreHistory,
    remoteHiddenCount,
    isLoadingOlderHistory,
    loadOlderHistory,
  }
}
