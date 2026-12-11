// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message as MessageType } from '../api/chat'
import ChatOverlayScrollbar from './ChatOverlayScrollbar'
import ChatTurnOutline, { extractTurnOutlineLabel } from './ChatTurnOutline'
import type { ChatTimelineItem } from './chatExternalHandle'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let cleanupRoot: (() => void) | undefined

afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
  vi.useRealTimers()
  vi.clearAllMocks()
})

function makeMessage(id: number, role: 'user' | 'assistant', content: string, extra?: Partial<MessageType>): MessageType {
  return {
    id,
    role,
    content,
    timestamp: '2026-12-11T10:00:00Z',
    ...extra,
  }
}

describe('extractTurnOutlineLabel', () => {
  it('strips uploaded attachment footers and preserves user prompt text', () => {
    const msg = makeMessage(
      1,
      'user',
      '帮我看下这张截图的排版\n\n[附件 / 用户上传，请用 read_file 工具读取]\n- D:/uploads/screen.png',
    )
    expect(extractTurnOutlineLabel(msg, 0)).toBe('帮我看下这张截图的排版')
  })

  it('formats image-only and ask_user_question answers cleanly', () => {
    const imgOnly = makeMessage(
      2,
      'user',
      '[附件 / 用户上传，请用 read_file 工具读取]\n- D:/uploads/demo_ui.png',
    )
    expect(extractTurnOutlineLabel(imgOnly, 1)).toBe('[图片] demo_ui.png')

    const askAns = makeMessage(
      3,
      'user',
      '[用户对 ask_user_question 的回答] {"kind":"ask_user_answer","answers":[{"question":"选哪个方案","answer":"方案二"}]}',
    )
    expect(extractTurnOutlineLabel(askAns, 2)).toBe('已回答：方案二')
  })
})

describe('ChatTurnOutline', () => {
  function mountOutline(props: {
    timelineItems: ChatTimelineItem[]
    visibleStartIndex?: number
    hasRemoteMoreHistory?: boolean
    remoteHiddenCount?: number
    isLoadingOlderHistory?: boolean
    onLoadOlderHistory?: () => Promise<boolean> | void
    onJumpToTurn?: (messageId: number, timelineIndex: number) => void
  }) {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const containerRef = createRef<HTMLDivElement>()
    const onJumpToTurn = props.onJumpToTurn ?? vi.fn()

    cleanupRoot = () => {
      act(() => root.unmount())
      host.remove()
    }

    act(() => {
      root.render(
        <div>
          <div ref={containerRef} className="messages-container" />
          <ChatTurnOutline
            timelineItems={props.timelineItems}
            visibleStartIndex={props.visibleStartIndex ?? 0}
            containerRef={containerRef}
            hasRemoteMoreHistory={props.hasRemoteMoreHistory}
            remoteHiddenCount={props.remoteHiddenCount}
            isLoadingOlderHistory={props.isLoadingOlderHistory}
            onLoadOlderHistory={props.onLoadOlderHistory}
            onJumpToTurn={onJumpToTurn}
          />
        </div>,
      )
    })

    return { host, containerRef, onJumpToTurn }
  }

  it('returns null when fewer than 2 non-ephemeral user turns exist', () => {
    const { host } = mountOutline({
      timelineItems: [
        makeMessage(1, 'user', '你好'),
        makeMessage(2, 'assistant', '你好呀'),
        makeMessage(3, 'user', '临时消息', { ephemeral: true }),
      ],
    })

    expect(host.querySelector('.chat-turn-outline')).toBeNull()
  })

  it('renders ticks, expands on hover, and triggers jump with exact messageId & timelineIndex', () => {
    vi.useFakeTimers()
    const items: ChatTimelineItem[] = [
      makeMessage(10, 'user', '第一个问题'),
      makeMessage(11, 'assistant', '第一个回答'),
      makeMessage(12, 'user', '第二个问题\n\n[附件 / 用户上传，请用 read_file 工具读取]\n- /tmp/a.png'),
      makeMessage(13, 'assistant', '第二个回答'),
    ]

    const { host, onJumpToTurn } = mountOutline({ timelineItems: items })
    const nav = host.querySelector('.chat-turn-outline') as HTMLElement
    expect(nav).not.toBeNull()
    expect(host.querySelectorAll('.chat-turn-outline-rail-tick')).toHaveLength(2)

    const outlineItems = host.querySelectorAll<HTMLButtonElement>('.chat-turn-outline-item')
    expect(outlineItems).toHaveLength(2)
    expect(outlineItems[0].textContent).toBe('第一个问题')
    expect(outlineItems[1].textContent).toBe('第二个问题')

    // 悬停展开
    act(() => {
      nav.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    })
    expect(nav.classList.contains('is-open')).toBe(true)

    // 点击第 1 条用户消息（timelineIndex = 0）
    act(() => {
      outlineItems[0].click()
    })
    expect(onJumpToTurn).toHaveBeenCalledWith(10, 0)

    // 移出后超过宽限时间自动收起
    act(() => {
      nav.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
    })
    act(() => {
      vi.advanceTimersByTime(160)
    })
    expect(nav.classList.contains('is-open')).toBe(false)
  })

  it('caps collapsed rail ticks at 28 while listing all loaded turns in card and supporting remote load-more', () => {
    const items: ChatTimelineItem[] = []
    for (let i = 0; i < 40; i += 1) {
      items.push(makeMessage(i * 2 + 1, 'user', `问题 ${i + 1}`))
      items.push(makeMessage(i * 2 + 2, 'assistant', `回答 ${i + 1}`))
    }
    const onLoadOlderHistory = vi.fn()

    const { host } = mountOutline({
      timelineItems: items,
      hasRemoteMoreHistory: true,
      remoteHiddenCount: 18,
      onLoadOlderHistory,
    })

    expect(host.querySelectorAll('.chat-turn-outline-rail-tick')).toHaveLength(28)
    expect(host.querySelectorAll('.chat-turn-outline-item')).toHaveLength(40)

    const loadMoreBtn = host.querySelector<HTMLButtonElement>('.chat-turn-outline-load-more')
    expect(loadMoreBtn).not.toBeNull()
    expect(loadMoreBtn?.textContent).toContain('18')
    act(() => {
      loadMoreBtn?.click()
    })
    expect(onLoadOlderHistory).toHaveBeenCalledTimes(1)
  })
})

describe('ChatOverlayScrollbar', () => {
  it('mounts safely without ResizeObserver, detects overflow, and reveals on scroll', () => {
    vi.useFakeTimers()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const wrapperRef = createRef<HTMLDivElement>()
    const containerRef = createRef<HTMLDivElement>()

    cleanupRoot = () => {
      act(() => root.unmount())
      host.remove()
    }

    act(() => {
      root.render(
        <div ref={wrapperRef} className="chat-timeline-wrapper">
          <div ref={containerRef} className="messages-container" />
          <ChatOverlayScrollbar
            containerRef={containerRef}
            wrapperRef={wrapperRef}
            contentKey="s1:10"
          />
        </div>,
      )
    })

    const container = containerRef.current!
    const track = host.querySelector('.chat-overlay-scrollbar') as HTMLDivElement
    const thumb = host.querySelector('.chat-overlay-scrollbar-thumb') as HTMLDivElement
    expect(track).not.toBeNull()
    expect(thumb).not.toBeNull()

    // 模拟可滚动容器几何尺寸
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(container, 'scrollHeight', { configurable: true, value: 1600 })
    Object.defineProperty(track, 'clientHeight', { configurable: true, value: 384 })
    container.scrollTop = 200

    act(() => {
      container.dispatchEvent(new Event('scroll'))
    })

    expect(track.classList.contains('is-scrollable')).toBe(true)
    expect(track.classList.contains('is-visible')).toBe(true)
    expect(thumb.style.height).toBe('96px')

    // 静置 950ms 后自动淡隐
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(track.classList.contains('is-visible')).toBe(false)
  })
})
