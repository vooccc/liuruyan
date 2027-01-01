import { memo, useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type PointerEvent as ReactPointerEvent, type SetStateAction } from 'react'
import { ChevronUp, ChevronDown } from 'lucide-react'
import type { Agent, EditMessagePayload, Message as MessageType } from '../api/chat'
import { useI18n, type Locale } from '../i18n'
import { deriveArchivedTaskBatches } from './ArchivedTasksBadge'
import ChatMessageItem from './ChatMessageItem'
import ChatOverlayScrollbar from './ChatOverlayScrollbar'
import ChatTurnOutline from './ChatTurnOutline'
import ChatWelcomePanel from './ChatWelcomePanel'
import { isRitualMarker, type ChatTimelineItem } from './chatExternalHandle'
import { renderChatMarkdown } from './chatMarkdown'
import { getAvatarSrc } from './avatarUtils'

interface ChatTimelineProps {
  timelineItems: ChatTimelineItem[]
  currentAgent: Agent | null
  copiedId: number | null
  expandedThinking: Set<string>
  expandedToolCalls: Set<string>
  inputRef: MutableRefObject<HTMLTextAreaElement | null>
  messagesContainerRef: MutableRefObject<HTMLDivElement | null>
  messagesEndRef: MutableRefObject<HTMLDivElement | null>
  userScrolledUpRef: MutableRefObject<boolean>
  setInput: Dispatch<SetStateAction<string>>
  setExpandedThinking: Dispatch<SetStateAction<Set<string>>>
  setExpandedToolCalls: Dispatch<SetStateAction<Set<string>>>
  copyContent: (id: number, content: string) => void
  getMessageSourceAgent: (message: MessageType) => Agent | null
  askStatesByAskId?: import('./runtimeBlocks').AskStatesByAskId
  onSubmitAskAnswer?: (askId: string, toolUseId: string | undefined, answers: import('./AskUserQuestionCard').AskUserAnswer[]) => void
  /** v4 L2 原地编辑：不截断、不重发，仅改本条磁盘文本（内联编辑器「保存」）。 */
  onInplaceEditMessage?: (message: MessageType, payload: EditMessagePayload) => Promise<void>
  /** v6.1 仅 user 消息：内联编辑器「发送」= 截断此条之后 + 以新文本重发
   *  （原「修改并重新提问」语义，合并进编辑器）。 */
  onSendEditMessage?: (message: MessageType, text: string) => Promise<void>
  /** v6 标记式修改：当前被标记待重发的 user 消息 id；null = 无标记。
   *  标记条目高亮，其后所有条目压暗（发送时将被替换）。仅发送在途的短暂窗口出现。 */
  editingMessageId?: number | null
  /** 回滚到该消息：截断到该消息之前（含确认弹窗） */
  onRollbackToMessage?: (message: MessageType) => void
  /** v5 (2026-05-26) 删除单条消息（user / assistant 都可，含确认弹窗） */
  onDeleteMessage?: (message: MessageType) => void
  /** 当前会话是否在 streaming / busy；为 true 时编辑/回滚按钮 disabled */
  isBusy?: boolean
  isSessionLoading?: boolean
  /** 140ms 防闪门控后的骨架屏显示标志；未传时默认跟随 isSessionLoading */
  showLoadingSkeleton?: boolean
  /** 后端尾部游标分页：是否还有更早未拉取的历史页 */
  hasRemoteMoreHistory?: boolean
  /** 后端尚未拉取的更早历史消息条数 */
  remoteHiddenCount?: number
  /** 是否正在向上翻页拉取更早历史 */
  isLoadingOlderHistory?: boolean
  /** 触发拉取更早一页历史消息 */
  onLoadOlderHistory?: () => Promise<boolean> | void
  sessionId?: string | null
  userTitle?: string | null
}

/** 切会话超 180ms 才露出的极简品牌线稿过渡态（与主界面 Rail/欢迎水印同源，避免通用灰块骨架的割裂感） */
function ChatSessionLoadingState() {
  const { t } = useI18n()
  return (
    <div className="chat-session-loading" role="status" aria-live="polite">
      <svg
        className="chat-session-loading-mark"
        viewBox="0 0 64 42"
        width="40"
        height="26"
        fill="none"
        aria-hidden="true"
      >
        <circle className="chat-session-loading-ring" cx="24" cy="21" r="14" />
        <circle className="chat-session-loading-ring" cx="40" cy="21" r="14" />
        <circle className="chat-session-loading-core" cx="32" cy="21" r="2.2" />
      </svg>
      <span className="chat-session-loading-hint">{t('chatx.timeline.loadingSession')}</span>
    </div>
  )
}

function formatTime(timestamp?: string, locale: Locale = 'zh-CN') {
  if (!timestamp) return ''
  try {
    return new Date(timestamp).toLocaleTimeString(locale === 'en-US' ? 'en-US' : 'zh-CN', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

const INITIAL_VISIBLE_COUNT = 25
const LOAD_MORE_STEP = 25

function ChatTimeline({
  timelineItems,
  currentAgent,
  copiedId,
  expandedThinking,
  expandedToolCalls,
  messagesContainerRef,
  messagesEndRef,
  userScrolledUpRef,
  setExpandedThinking,
  setExpandedToolCalls,
  copyContent,
  getMessageSourceAgent,
  askStatesByAskId,
  onSubmitAskAnswer,
  onInplaceEditMessage,
  onSendEditMessage,
  editingMessageId,
  onRollbackToMessage,
  onDeleteMessage,
  isBusy,
  isSessionLoading = false,
  showLoadingSkeleton,
  hasRemoteMoreHistory = false,
  remoteHiddenCount = 0,
  isLoadingOlderHistory = false,
  onLoadOlderHistory,
  sessionId,
  userTitle,
}: ChatTimelineProps) {
  const { t, locale } = useI18n()
  // 记上一次 onScroll 的 scrollTop，并配合真实用户手势时间戳判定主动上滑：
  // 输入区收缩（发送多行消息/删行）或思考块/工具卡折叠会导致浏览器自动向下 clamp scrollTop，
  // 仅当存在真实滚轮/悬浮滚动条/指针拖拽/触控/键盘手势时才锁定 userScrolledUpRef。
  const lastScrollTopRef = useRef(0)
  const pointerActiveRef = useRef(false)
  const touchActiveRef = useRef(false)
  const userScrollInputAtRef = useRef(0)
  const pointerReleaseCleanupRef = useRef<(() => void) | null>(null)
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const pendingJumpMsgIdRef = useRef<number | null>(null)
  const jumpFlashTimerRef = useRef<number | null>(null)
  const lastFlashedElRef = useRef<HTMLElement | null>(null)

  // ChatMessageItem.arePropsEqual 为保证长会话流式性能刻意忽略回调身份变化，
  // 仅按存在性（!!）比较回调；当用户切换底部模型、权限模式或历史消息偏移变化时，
  // 父级 Chat 会生成新的 onSendEditMessage / onInplaceEditMessage / onRollbackToMessage /
  // onDeleteMessage / onSubmitAskAnswer 闭包，但旧消息的 ChatMessageItem 不会重渲。
  // 通过 latestCallbacksRef 间接派发，既保留 memo 跳过收益，又确保任何交互始终执行最新闭包
  // （如切模型后编辑并重发上一条消息，立即使用新选中的模型而非旧闭包里的旧模型）。
  const latestCallbacksRef = useRef({
    copyContent,
    setExpandedThinking,
    setExpandedToolCalls,
    onSubmitAskAnswer,
    onInplaceEditMessage,
    onSendEditMessage,
    onRollbackToMessage,
    onDeleteMessage,
  })
  latestCallbacksRef.current = {
    copyContent,
    setExpandedThinking,
    setExpandedToolCalls,
    onSubmitAskAnswer,
    onInplaceEditMessage,
    onSendEditMessage,
    onRollbackToMessage,
    onDeleteMessage,
  }

  // 微信级首屏性能优化：长会话默认只挂载最新 25 条，上滑按需平滑展开。
  // 状态按 sessionId 绑定：切换会话时在渲染期同步落回 INITIAL_VISIBLE_COUNT，
  // 彻底杜绝旧会话的 visibleCount 或 0 -> N 水合差值把 100+ 历史消息一次性全挂载。
  const [windowState, setWindowState] = useState<{
    sessionId: string | null | undefined
    visibleCount: number
    showScrollBottom: boolean
  }>(() => ({
    sessionId,
    visibleCount: INITIAL_VISIBLE_COUNT,
    showScrollBottom: false,
  }))
  const isLoadingMoreRef = useRef(false)

  const isSameSessionWindow = windowState.sessionId === sessionId
  const visibleCount = isSameSessionWindow ? windowState.visibleCount : INITIAL_VISIBLE_COUNT
  const showScrollBottom = isSameSessionWindow ? windowState.showScrollBottom : false

  // 从整段会话消息流回放已收尾的任务批次，供对应 assistant 消息在完成后呈现只读归档胶囊
  const archivedTaskBatchesByMsgId = useMemo(
    () => deriveArchivedTaskBatches(timelineItems),
    [timelineItems],
  )

  const setShowScrollBottom = useCallback((show: boolean) => {
    setWindowState((curr) => {
      const baseCount = curr.sessionId === sessionId ? curr.visibleCount : INITIAL_VISIBLE_COUNT
      const currShow = curr.sessionId === sessionId ? curr.showScrollBottom : false
      if (curr.sessionId === sessionId && currShow === show) return curr
      return {
        sessionId,
        visibleCount: baseCount,
        showScrollBottom: show,
      }
    })
  }, [sessionId])

  // 当同一会话内新消息追加时（发送消息 / AI 流式响应），保持尾部增长自动可见；
  // 若是从空态/未水合态整段载入（prev.length === 0 或单次跳增 > 20），保持窗口上限不爆炸。
  const prevWindowMetaRef = useRef<{ sessionId: string | null | undefined; length: number }>({
    sessionId,
    length: timelineItems.length,
  })
  useEffect(() => {
    const prev = prevWindowMetaRef.current
    const isSameSession = prev.sessionId === sessionId
    const diff = timelineItems.length - prev.length
    const growBy = isSameSession && prev.length > 0 && diff > 0 && diff <= 20 ? diff : 0
    prevWindowMetaRef.current = { sessionId, length: timelineItems.length }

    if (!isSameSession || growBy > 0) {
      setWindowState((curr) => {
        const baseCount = curr.sessionId === sessionId ? curr.visibleCount : INITIAL_VISIBLE_COUNT
        return {
          sessionId,
          visibleCount: baseCount + growBy,
          showScrollBottom: curr.sessionId === sessionId ? curr.showScrollBottom : false,
        }
      })
    }
  }, [sessionId, timelineItems.length])

  const totalCount = timelineItems.length
  const hasLocalMoreHistory = totalCount > visibleCount
  const localHiddenCount = Math.max(0, totalCount - visibleCount)
  const hasMoreHistory = hasLocalMoreHistory || hasRemoteMoreHistory
  const hiddenCount = localHiddenCount + (hasRemoteMoreHistory ? remoteHiddenCount : 0)
  const visibleItems = hasLocalMoreHistory ? timelineItems.slice(-visibleCount) : timelineItems

  // 140ms 防闪门控：切到冷会话的前 140ms 暂留上一屏消息（轻柔压暗），
  // 避免 20–50ms 就能返回的会话瞬间闪成纯白再跳出内容。
  const lastNonEmptyVisibleRef = useRef<ChatTimelineItem[]>([])
  const lastVisibleSessionRef = useRef(sessionId)
  if (visibleItems.length > 0) {
    lastNonEmptyVisibleRef.current = visibleItems
    lastVisibleSessionRef.current = sessionId
  } else if (!isSessionLoading) {
    lastNonEmptyVisibleRef.current = []
  }

  const effectiveShowSkeleton = showLoadingSkeleton ?? isSessionLoading
  const isSoftSwitching = Boolean(
    timelineItems.length === 0
    && isSessionLoading
    && !effectiveShowSkeleton
    && lastNonEmptyVisibleRef.current.length > 0,
  )
  const renderItems = isSoftSwitching ? lastNonEmptyVisibleRef.current : visibleItems
  const visibleSessionId = isSoftSwitching ? lastVisibleSessionRef.current : sessionId
  const renderMarkdown = useCallback((text: string) => renderChatMarkdown(text, visibleSessionId), [visibleSessionId])

  // v6 标记式修改：被标记消息在完整 timeline 里的下标（含 ritual marker 一起数，
  // visibleItems 是它的后缀、相对顺序一致，直接比下标即可）。下标之后的条目压暗。
  const editingIndex = editingMessageId != null
    ? timelineItems.findIndex((item) => !isRitualMarker(item) && item.id === editingMessageId)
    : -1

  const handleLoadMoreHistory = useCallback(() => {
    if (isLoadingMoreRef.current || isLoadingOlderHistory) return
    isLoadingMoreRef.current = true

    const container = messagesContainerRef.current
    const prevScrollHeight = container?.scrollHeight || 0
    const prevScrollTop = container?.scrollTop || 0

    const restoreScrollAnchor = () => {
      requestAnimationFrame(() => {
        if (container) {
          const newScrollHeight = container.scrollHeight
          container.scrollTop = prevScrollTop + (newScrollHeight - prevScrollHeight)
        }
        setTimeout(() => {
          isLoadingMoreRef.current = false
        }, 100)
      })
    }

    if (hasLocalMoreHistory) {
      setWindowState((curr) => {
        const baseCount = curr.sessionId === sessionId ? curr.visibleCount : INITIAL_VISIBLE_COUNT
        return {
          sessionId,
          visibleCount: Math.min(timelineItems.length, baseCount + LOAD_MORE_STEP),
          showScrollBottom: curr.sessionId === sessionId ? curr.showScrollBottom : false,
        }
      })
      restoreScrollAnchor()
      return
    }

    if (hasRemoteMoreHistory && onLoadOlderHistory) {
      Promise.resolve(onLoadOlderHistory())
        .then(() => {
          setWindowState((curr) => {
            const baseCount = curr.sessionId === sessionId ? curr.visibleCount : INITIAL_VISIBLE_COUNT
            return {
              sessionId,
              visibleCount: baseCount + LOAD_MORE_STEP,
              showScrollBottom: curr.sessionId === sessionId ? curr.showScrollBottom : false,
            }
          })
          restoreScrollAnchor()
        })
        .catch(() => {
          isLoadingMoreRef.current = false
        })
      return
    }

    isLoadingMoreRef.current = false
  }, [
    hasLocalMoreHistory,
    hasRemoteMoreHistory,
    isLoadingOlderHistory,
    onLoadOlderHistory,
    timelineItems.length,
    messagesContainerRef,
    sessionId,
  ])

  const handleScrollToBottom = useCallback(() => {
    const container = messagesContainerRef.current
    if (container) {
      if (typeof container.scrollTo === 'function') {
        container.scrollTo({
          top: container.scrollHeight,
          behavior: 'smooth',
        })
      } else {
        container.scrollTop = container.scrollHeight
      }
    }
    userScrollInputAtRef.current = 0
    userScrolledUpRef.current = false
    setShowScrollBottom(false)
  }, [messagesContainerRef, userScrolledUpRef, setShowScrollBottom])

  const handleOverlayScrollUp = useCallback(() => {
    userScrollInputAtRef.current = Date.now()
    userScrolledUpRef.current = true
  }, [userScrolledUpRef])

  const handleContainerPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    // 点击消息内按钮/链接（例如折叠思考块、复制、编辑）不属于滚动拖拽手势
    if (
      event.target instanceof Element
      && event.target.closest('button, a, input, textarea, select, [role="button"]')
    ) {
      return
    }
    pointerActiveRef.current = true
    userScrollInputAtRef.current = Date.now()
    if (pointerReleaseCleanupRef.current) {
      pointerReleaseCleanupRef.current()
      pointerReleaseCleanupRef.current = null
    }
    if (typeof window !== 'undefined') {
      const release = () => {
        pointerActiveRef.current = false
        userScrollInputAtRef.current = Date.now()
        window.removeEventListener('pointerup', release)
        window.removeEventListener('pointercancel', release)
        window.removeEventListener('mouseup', release)
        if (pointerReleaseCleanupRef.current === cleanup) {
          pointerReleaseCleanupRef.current = null
        }
      }
      const cleanup = () => {
        pointerActiveRef.current = false
        window.removeEventListener('pointerup', release)
        window.removeEventListener('pointercancel', release)
        window.removeEventListener('mouseup', release)
      }
      pointerReleaseCleanupRef.current = cleanup
      window.addEventListener('pointerup', release, { once: true })
      window.addEventListener('pointercancel', release, { once: true })
      window.addEventListener('mouseup', release, { once: true })
    }
  }, [])

  const scrollToTurnElement = useCallback((messageId: number): boolean => {
    const container = messagesContainerRef.current
    if (!container) return false
    const targetEl = container.querySelector<HTMLElement>(`[data-turn-msg-id="${messageId}"]`)
    if (!targetEl) return false

    const containerRect = container.getBoundingClientRect()
    const targetRect = targetEl.getBoundingClientRect()
    const targetTop = Math.max(0, container.scrollTop + (targetRect.top - containerRect.top) - 16)

    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: targetTop, behavior: 'smooth' })
    } else {
      container.scrollTop = targetTop
    }

    if (lastFlashedElRef.current && lastFlashedElRef.current !== targetEl) {
      lastFlashedElRef.current.classList.remove('chat-turn-jump-flash')
    }
    targetEl.classList.remove('chat-turn-jump-flash')
    void targetEl.offsetWidth
    targetEl.classList.add('chat-turn-jump-flash')
    lastFlashedElRef.current = targetEl

    if (jumpFlashTimerRef.current !== null) {
      window.clearTimeout(jumpFlashTimerRef.current)
    }
    jumpFlashTimerRef.current = window.setTimeout(() => {
      jumpFlashTimerRef.current = null
      targetEl.classList.remove('chat-turn-jump-flash')
      if (lastFlashedElRef.current === targetEl) {
        lastFlashedElRef.current = null
      }
    }, 1100)

    return true
  }, [messagesContainerRef])

  // 切会话时清空未完成的跳转任务并重置上一次 scrollTop，组件卸载时清理定时器与监听
  useEffect(() => {
    pendingJumpMsgIdRef.current = null
    lastScrollTopRef.current = 0
    pointerActiveRef.current = false
    touchActiveRef.current = false
    userScrollInputAtRef.current = 0
  }, [sessionId])

  useEffect(() => () => {
    if (jumpFlashTimerRef.current !== null) {
      window.clearTimeout(jumpFlashTimerRef.current)
      jumpFlashTimerRef.current = null
    }
    if (pointerReleaseCleanupRef.current) {
      pointerReleaseCleanupRef.current()
      pointerReleaseCleanupRef.current = null
    }
  }, [])

  // 若点击的历史轮次原本在 25 条滑动窗口外，等窗口扩展并挂载后立即完成平滑定位
  useEffect(() => {
    const pendingId = pendingJumpMsgIdRef.current
    if (pendingId === null) return
    const rafId = window.requestAnimationFrame(() => {
      if (scrollToTurnElement(pendingId)) {
        pendingJumpMsgIdRef.current = null
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [visibleCount, timelineItems.length, scrollToTurnElement])

  const handleJumpToTurn = useCallback((messageId: number, timelineIndex: number) => {
    if (timelineIndex < totalCount - 2) {
      userScrolledUpRef.current = true
    }

    if (scrollToTurnElement(messageId)) {
      pendingJumpMsgIdRef.current = null
      return
    }

    pendingJumpMsgIdRef.current = messageId
    const neededVisibleCount = Math.min(totalCount, Math.max(INITIAL_VISIBLE_COUNT, totalCount - timelineIndex + 4))
    setWindowState((curr) => {
      const baseCount = curr.sessionId === sessionId ? curr.visibleCount : INITIAL_VISIBLE_COUNT
      return {
        sessionId,
        visibleCount: Math.max(baseCount, neededVisibleCount),
        showScrollBottom: curr.sessionId === sessionId ? curr.showScrollBottom : false,
      }
    })
  }, [scrollToTurnElement, sessionId, totalCount, userScrolledUpRef])

  const handleOutlineLoadOlderHistory = useCallback(() => {
    if (!hasRemoteMoreHistory || !onLoadOlderHistory || isLoadingOlderHistory) return
    const container = messagesContainerRef.current
    const prevScrollHeight = container?.scrollHeight || 0
    const prevScrollTop = container?.scrollTop || 0

    return Promise.resolve(onLoadOlderHistory()).then((loaded) => {
      requestAnimationFrame(() => {
        if (container) {
          const delta = container.scrollHeight - prevScrollHeight
          if (delta > 0) {
            container.scrollTop = prevScrollTop + delta
          }
        }
      })
      return Boolean(loaded)
    })
  }, [hasRemoteMoreHistory, isLoadingOlderHistory, messagesContainerRef, onLoadOlderHistory])

  return (
    <div ref={wrapperRef} className="chat-timeline-wrapper">
      <div
        className={`messages-container${isSoftSwitching ? ' messages-container--switching' : ''}`}
        ref={messagesContainerRef}
        onPointerDown={handleContainerPointerDown}
        onTouchStart={() => {
          touchActiveRef.current = true
          userScrollInputAtRef.current = Date.now()
        }}
        onTouchMove={() => {
          userScrollInputAtRef.current = Date.now()
        }}
        onTouchEnd={() => {
          touchActiveRef.current = false
          userScrollInputAtRef.current = Date.now()
        }}
        onTouchCancel={() => {
          touchActiveRef.current = false
          userScrollInputAtRef.current = Date.now()
        }}
        onKeyDown={(event) => {
          if (
            event.key === 'ArrowUp'
            || event.key === 'PageUp'
            || event.key === 'Home'
            || (event.key === ' ' && event.shiftKey)
          ) {
            userScrollInputAtRef.current = Date.now()
          }
        }}
        onWheel={(event) => {
          // 用户主动上滑 = 强意图信号。阈值放到 -5 容忍触控板细微；
          // **不查 distanceFromBottom**——onWheel 触发时浏览器还没更新 scrollTop
          // （默认滚动行为后置），scrollTop 是滚动前的值，distance 不可信。
          // 十几 px 后 onScroll 近底判定会自动 reset（用户手抖反悔不会被锁死）。
          if (event.deltaY < -5) {
            userScrollInputAtRef.current = Date.now()
            userScrolledUpRef.current = true
          }
        }}
        onScroll={(event) => {
          const element = event.currentTarget
          const { scrollTop, scrollHeight, clientHeight } = element
          const distanceFromBottom = scrollHeight - clientHeight - scrollTop
          const lastTop = lastScrollTopRef.current
          lastScrollTopRef.current = scrollTop

          // 1. 靠近底部 → reset（用户下滑回到底部，恢复跟随）
          // 阈值 80：比 set 阈值 120 留 40px 安全带，避免上滑经过中间区间时
          // "set→reset"震荡。用户感受：下滑回底部时不需要"严丝合缝"贴底才恢复。
          if (distanceFromBottom <= 80) {
            userScrolledUpRef.current = false
            setShowScrollBottom(false)
            // 用户滚回底部时回收此前翻看旧历史/大纲跳转撑开的超量离屏 DOM 窗口，保持长会话 DOM 轻盈
            if (pendingJumpMsgIdRef.current === null && visibleCount > INITIAL_VISIBLE_COUNT * 2) {
              setWindowState({
                sessionId,
                visibleCount: INITIAL_VISIBLE_COUNT,
                showScrollBottom: false,
              })
            }
            return
          }

          const now = Date.now()
          const userInitiatedScroll = (
            pointerActiveRef.current
            || touchActiveRef.current
            || (now - userScrollInputAtRef.current < 600)
          )

          // 2. 离底远 + scrollTop **减少** + 存在真实用户滚动手势 = 拖拽/触控/键控上滑。
          // 必须校验 userInitiatedScroll：输入框清空收缩或思考块/工具卡折叠会让浏览器
          // 自动向下 clamp scrollTop，若同帧又追加新消息导致 distanceFromBottom > 120，
          // 无手势保护会把非用户行为误判为“用户主动上滑”，直接锁死后续流式回复贴底。
          if (userInitiatedScroll && scrollTop < lastTop - 2 && distanceFromBottom > 120) {
            userScrolledUpRef.current = true
          }

          // 离底超过阈值且确为用户上滑状态时展示回到底部按钮
          if (distanceFromBottom > 120 && (userScrolledUpRef.current || userInitiatedScroll)) {
            setShowScrollBottom(true)
          }

          // 3. 用户上滑靠近顶部 (scrollTop < 120) 且还有更早历史时，自动静默加载更早一批
          if (
            hasMoreHistory
            && scrollTop < 120
            && scrollTop < lastTop
            && (userScrolledUpRef.current || userInitiatedScroll)
          ) {
            handleLoadMoreHistory()
          }
        }}
      >
        {timelineItems.length === 0 && isSessionLoading && !isSoftSwitching && effectiveShowSkeleton && (
          <ChatSessionLoadingState />
        )}

        {timelineItems.length === 0 && !isSessionLoading && (
          <ChatWelcomePanel
            currentAgent={currentAgent}
            avatarSrc={getAvatarSrc(currentAgent)}
            userTitle={userTitle}
          />
        )}

        {!isSoftSwitching && hasMoreHistory && (
          <div className="chat-history-load-more-row">
            <button
              type="button"
              className="chat-history-load-more-btn"
              onClick={handleLoadMoreHistory}
              disabled={isLoadingOlderHistory}
            >
              <ChevronUp size={13} />
              <span>
                {isLoadingOlderHistory
                  ? t('chatx.timeline.loadingOlder')
                  : (hiddenCount > 0
                      ? t('chatx.timeline.loadOlderRemaining', { count: hiddenCount })
                      : t('chatx.timeline.loadOlder'))}
              </span>
            </button>
          </div>
        )}

        {renderItems.map((item, visibleIdx) => {
          if (isRitualMarker(item)) {
            return (
              <div key={item.id} className={`chat-ritual-marker-row chat-ritual-marker-${item.phase.replace('consult_', '')}`}>
                <div className={`attr-divider chat-ritual-marker chat-ritual-marker-${item.phase.replace('consult_', '')}`}>
                  <span>{item.content}</span>
                </div>
              </div>
            )
          }

          const message = item
          const sourceAgent = message.role === 'assistant' ? getMessageSourceAgent(message) : null
          // v6 标记式修改：'target' = 被标记条目；'after' = 标记之后（发送时被替换）
          const absoluteIdx = hasLocalMoreHistory ? totalCount - visibleItems.length + visibleIdx : visibleIdx
          const editMark = (!isSoftSwitching && editingIndex >= 0)
            ? (absoluteIdx === editingIndex ? 'target' as const
              : absoluteIdx > editingIndex ? 'after' as const
              : null)
            : null

          return (
            <ChatMessageItem
              key={message.id}
              message={message}
              sourceAgent={sourceAgent}
              avatarSrc={getAvatarSrc(sourceAgent)}
              timeLabel={formatTime(message.timestamp, locale)}
              copied={copiedId === message.id}
              onCopy={() => latestCallbacksRef.current.copyContent(message.id, message.content || '')}
              expandedThinking={expandedThinking}
              onToggleThinking={(thinkingKey) => latestCallbacksRef.current.setExpandedThinking((prev) => {
                const next = new Set(prev)
                next.has(thinkingKey) ? next.delete(thinkingKey) : next.add(thinkingKey)
                return next
              })}
              expandedToolCalls={expandedToolCalls}
              onToggleToolCall={(toolKey) => latestCallbacksRef.current.setExpandedToolCalls((prev) => {
                const next = new Set(prev)
                next.has(toolKey) ? next.delete(toolKey) : next.add(toolKey)
                return next
              })}
              renderMarkdown={renderMarkdown}
              askStatesByAskId={askStatesByAskId}
              onSubmitAskAnswer={onSubmitAskAnswer
                ? (...args) => latestCallbacksRef.current.onSubmitAskAnswer?.(...args)
                : undefined}
              archivedTaskBatches={archivedTaskBatchesByMsgId.get(String(message.id)) ?? null}
              editMark={editMark}
              onInplaceEdit={onInplaceEditMessage
                ? (payload) => {
                    const fn = latestCallbacksRef.current.onInplaceEditMessage
                    return fn ? fn(message, payload) : Promise.resolve()
                  }
                : undefined}
              onSendEdit={onSendEditMessage
                ? (text) => {
                    const fn = latestCallbacksRef.current.onSendEditMessage
                    return fn ? fn(message, text) : Promise.resolve()
                  }
                : undefined}
              onRollback={onRollbackToMessage
                ? () => latestCallbacksRef.current.onRollbackToMessage?.(message)
                : undefined}
              onDelete={onDeleteMessage
                ? () => latestCallbacksRef.current.onDeleteMessage?.(message)
                : undefined}
              isBusy={!!isBusy}
              sessionId={sessionId}
            />
          )
        })}

        <div ref={messagesEndRef} />
      </div>

      <ChatOverlayScrollbar
        containerRef={messagesContainerRef}
        wrapperRef={wrapperRef}
        contentKey={`${sessionId ?? ''}:${renderItems.length}:${isSoftSwitching ? 1 : 0}`}
        onUserScrollUp={handleOverlayScrollUp}
      />

      {!isSoftSwitching && timelineItems.length > 0 && (
        <ChatTurnOutline
          timelineItems={timelineItems}
          visibleStartIndex={localHiddenCount}
          containerRef={messagesContainerRef}
          hasRemoteMoreHistory={hasRemoteMoreHistory}
          remoteHiddenCount={remoteHiddenCount}
          isLoadingOlderHistory={isLoadingOlderHistory}
          onLoadOlderHistory={onLoadOlderHistory ? handleOutlineLoadOlderHistory : undefined}
          onJumpToTurn={handleJumpToTurn}
        />
      )}

      <div className={`chat-scroll-bottom-container ${showScrollBottom ? 'visible' : ''}`}>
        <div className="chat-scroll-bottom-inner">
          <button
            type="button"
            className="chat-scroll-bottom-btn"
            onClick={handleScrollToBottom}
            title={t('chatx.timeline.scrollToBottom')}
            aria-label={t('chatx.timeline.scrollToBottom')}
          >
            <ChevronDown size={18} strokeWidth={2.2} />
          </button>
        </div>
      </div>
    </div>
  )
}

export default memo(ChatTimeline)
