import { memo, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { ChevronUp } from 'lucide-react'
import type { Message as MessageType } from '../api/chat'
import { t as translate, useI18n, type Locale } from '../i18n'
import { isRitualMarker, type ChatTimelineItem } from './chatExternalHandle'
import { parseUserMessageAttachments } from './userAttachmentFooter'

export interface ChatTurnOutlineEntry {
  id: number
  timelineIndex: number
  label: string
}

interface ChatTurnOutlineProps {
  timelineItems: ChatTimelineItem[]
  /** 当前本地窗口渲染起始下标，用于切换展开窗口后刷新当前高亮轮次 */
  visibleStartIndex: number
  containerRef: MutableRefObject<HTMLDivElement | null>
  hasRemoteMoreHistory?: boolean
  remoteHiddenCount?: number
  isLoadingOlderHistory?: boolean
  onLoadOlderHistory?: () => Promise<boolean> | void
  onJumpToTurn: (messageId: number, timelineIndex: number) => void
}

const ASK_USER_ANSWER_PREFIX = '[用户对 ask_user_question 的回答]'
const MAX_RAIL_TICKS = 28
const CLOSE_GRACE_MS = 130

export function extractTurnOutlineLabel(message: MessageType, fallbackIndex: number, locale?: Locale): string {
  const rawParts: string[] = []
  if (message.segments && message.segments.length > 0) {
    for (const seg of message.segments) {
      if (seg.type === 'text' && seg.content) {
        rawParts.push(String(seg.content))
      }
    }
  }
  const rawText = (rawParts.length > 0 ? rawParts.join(' ') : String(message.content || '')).trim()

  if (rawText.startsWith(ASK_USER_ANSWER_PREFIX)) {
    const jsonPart = rawText.slice(ASK_USER_ANSWER_PREFIX.length).trim()
    try {
      const parsed = JSON.parse(jsonPart)
      if (Array.isArray(parsed?.answers) && parsed.answers.length > 0) {
        const summary = parsed.answers
          .map((item: { answer?: string }) => String(item?.answer || '').trim())
          .filter(Boolean)
          .join(' / ')
        if (summary) return translate('chatx.outline.answeredSummary', { summary }, locale)
      }
    } catch {
      // 解析失败时走简洁文案兜底
    }
    return translate('chatx.outline.submittedOptions', undefined, locale)
  }

  const parsed = parseUserMessageAttachments(rawText)
  const cleaned = parsed.cleanedText.replace(/\s+/g, ' ').trim()
  if (cleaned) return cleaned

  if (parsed.attachments.length > 0) {
    const first = parsed.attachments[0]
    const extra = parsed.attachments.length > 1
      ? translate('chatx.outline.extraCount', { count: parsed.attachments.length }, locale)
      : ''
    if (first.isImage) return translate('chatx.outline.imgTag', { name: first.name, extra }, locale)
    if (first.isVideo) return translate('chatx.outline.videoTag', { name: first.name, extra }, locale)
    if (first.isAudio) return translate('chatx.outline.audioTag', { name: first.name, extra }, locale)
    return translate('chatx.outline.fileTag', { name: first.name, extra }, locale)
  }

  return translate('chatx.outline.turnFallback', { index: fallbackIndex + 1 }, locale)
}

/**
 * Liuruyan 风格右侧自适应对话刻度轨 + 悬浮大纲卡：
 * - 窄屏（.chat-timeline-wrapper < 920px）由 CSS @container 彻底隐藏，不干扰右侧「我」头像
 * - 宽屏（>= 920px）且已加载用户轮次 >= 2 时显示细腻刻度轨，当前浏览轮次以品牌暖金高亮
 * - 鼠标悬停刻度轨时平滑向左展开悬浮大纲卡，支持右对齐预览、内部滚动与一键定位任意历史轮次
 */
function ChatTurnOutline({
  timelineItems,
  visibleStartIndex,
  containerRef,
  hasRemoteMoreHistory = false,
  remoteHiddenCount = 0,
  isLoadingOlderHistory = false,
  onLoadOlderHistory,
  onJumpToTurn,
}: ChatTurnOutlineProps) {
  const { t, locale } = useI18n()
  const turns = useMemo<ChatTurnOutlineEntry[]>(() => {
    const list: ChatTurnOutlineEntry[] = []
    for (let i = 0; i < timelineItems.length; i += 1) {
      const item = timelineItems[i]
      if (isRitualMarker(item)) continue
      if (item.role !== 'user' || item.ephemeral) continue
      list.push({
        id: item.id,
        timelineIndex: i,
        label: extractTurnOutlineLabel(item, list.length, locale),
      })
    }
    return list
  }, [timelineItems, locale])

  const [isOpen, setIsOpen] = useState(false)
  const [activeTurnId, setActiveTurnId] = useState<number | null>(() => (
    turns.length > 0 ? turns[turns.length - 1].id : null
  ))
  const closeTimerRef = useRef<number | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const openCard = useCallback(() => {
    clearCloseTimer()
    setIsOpen(true)
  }, [clearCloseTimer])

  const scheduleCloseCard = useCallback(() => {
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setIsOpen(false)
    }, CLOSE_GRACE_MS)
  }, [clearCloseTimer])

  const computeActiveTurnId = useCallback((): number | null => {
    if (turns.length === 0) return null
    const container = containerRef.current
    if (!container) return turns[turns.length - 1].id

    const distanceFromBottom = container.scrollHeight - container.clientHeight - container.scrollTop
    if (distanceFromBottom <= 48) {
      return turns[turns.length - 1].id
    }

    const turnNodes = container.querySelectorAll<HTMLElement>('[data-turn-msg-id]')
    if (turnNodes.length === 0) {
      return turns[turns.length - 1].id
    }

    const containerRect = container.getBoundingClientRect()
    const anchorY = containerRect.top + Math.min(180, Math.max(72, containerRect.height * 0.34))

    let matchedId: number | null = null
    for (let i = 0; i < turnNodes.length; i += 1) {
      const node = turnNodes[i]
      const rawId = node.getAttribute('data-turn-msg-id')
      if (!rawId) continue
      const parsedId = Number(rawId)
      if (!Number.isFinite(parsedId)) continue

      const rect = node.getBoundingClientRect()
      if (rect.top <= anchorY) {
        matchedId = parsedId
      } else {
        if (matchedId === null) {
          matchedId = parsedId
        }
        break
      }
    }

    return matchedId ?? turns[turns.length - 1].id
  }, [containerRef, turns])

  useEffect(() => {
    if (turns.length < 2) {
      setIsOpen(false)
      return
    }

    const syncActive = () => {
      const nextId = computeActiveTurnId()
      setActiveTurnId((prev) => (prev === nextId ? prev : nextId))
    }

    syncActive()

    const container = containerRef.current
    if (!container) return

    const handleScroll = () => {
      if (scrollRafRef.current !== null) return
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null
        syncActive()
      })
    }

    container.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      container.removeEventListener('scroll', handleScroll)
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [computeActiveTurnId, containerRef, turns.length, visibleStartIndex])

  useEffect(() => () => {
    clearCloseTimer()
  }, [clearCloseTimer])

  // 打开悬浮大纲卡时自动将当前激活条目滚入视野，长对话一眼定位所在位置
  useEffect(() => {
    if (!isOpen || activeTurnId === null) return
    const listEl = listRef.current
    if (!listEl) return
    const activeEl = listEl.querySelector<HTMLElement>(`[data-outline-turn-id="${activeTurnId}"]`)
    activeEl?.scrollIntoView?.({ block: 'nearest' })
  }, [isOpen, activeTurnId])

  if (turns.length < 2) {
    return null
  }

  const resolvedActiveId = activeTurnId !== null && turns.some((t) => t.id === activeTurnId)
    ? activeTurnId
    : turns[turns.length - 1].id
  const activeIdx = Math.max(0, turns.findIndex((t) => t.id === resolvedActiveId))

  const railTickCount = Math.min(turns.length, MAX_RAIL_TICKS)
  const activeRailIdx = turns.length <= MAX_RAIL_TICKS
    ? activeIdx
    : Math.round((activeIdx / Math.max(1, turns.length - 1)) * (railTickCount - 1))

  return (
    <nav
      className={`chat-turn-outline${isOpen ? ' is-open' : ''}`}
      aria-label={t('chatx.outline.navAria')}
      onMouseEnter={openCard}
      onMouseLeave={scheduleCloseCard}
      onFocus={openCard}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          scheduleCloseCard()
        }
      }}
    >
      <div
        className="chat-turn-outline-rail"
        role="presentation"
        aria-hidden="true"
      >
        {Array.from({ length: railTickCount }).map((_, idx) => (
          <span
            key={idx}
            className={`chat-turn-outline-rail-tick${idx === activeRailIdx ? ' is-active' : ''}`}
          />
        ))}
      </div>

      <div
        className="chat-turn-outline-card"
        role="region"
        aria-label={t('chatx.outline.listAria')}
      >
        {hasRemoteMoreHistory && onLoadOlderHistory && (
          <button
            type="button"
            className="chat-turn-outline-load-more"
            disabled={isLoadingOlderHistory}
            onClick={() => {
              void onLoadOlderHistory()
            }}
          >
            <ChevronUp size={12} />
            <span>
              {isLoadingOlderHistory
                ? t('chatx.outline.loadingOlder')
                : (remoteHiddenCount > 0
                    ? t('chatx.outline.loadOlderWithCount', { count: remoteHiddenCount })
                    : t('chatx.outline.loadOlder'))}
            </span>
          </button>
        )}

        <div ref={listRef} className="chat-turn-outline-list">
          {turns.map((turn) => {
            const isActive = turn.id === resolvedActiveId
            return (
              <button
                key={turn.id}
                type="button"
                data-outline-turn-id={turn.id}
                className={`chat-turn-outline-item${isActive ? ' is-active' : ''}`}
                title={turn.label}
                aria-current={isActive ? 'location' : undefined}
                onClick={() => {
                  setActiveTurnId(turn.id)
                  onJumpToTurn(turn.id, turn.timelineIndex)
                }}
              >
                <span className="chat-turn-outline-label">{turn.label}</span>
                <span className="chat-turn-outline-dash" aria-hidden="true" />
              </button>
            )
          })}
        </div>
      </div>
    </nav>
  )
}

export default memo(ChatTurnOutline)
