// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Message as MessageType } from '../api/chat'
import ChatTimeline from './ChatTimeline'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn()
}

vi.mock('./ChatMessageItem', () => ({
  default: ({ message }: { message: MessageType }) => (
    <div data-testid="timeline-msg" data-id={message.id}>
      <span>{message.content}</span>
      <button type="button" className="mock-msg-btn">
        toggle
      </button>
    </div>
  ),
}))

vi.mock('./ChatWelcomePanel', () => ({
  default: () => <div data-testid="chat-welcome-panel">welcome-panel</div>,
}))

const dummyAgent: Agent = {
  id: 'agent-1',
  name: '韩清雪',
  avatar: '',
  description: '',
  is_default: true,
}

function makeMessages(count: number): MessageType[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    role: idx % 2 === 0 ? 'user' : 'assistant',
    content: `消息 ${idx + 1}`,
    timestamp: '2026-12-22T10:00:00Z',
  }))
}

let cleanupRoot: (() => void) | undefined
afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
  vi.clearAllMocks()
})

describe('ChatTimeline scroll-up lock vs layout clamp', () => {
  function mountTimeline(options?: {
    sessionId?: string
    hasRemoteMoreHistory?: boolean
    onLoadOlderHistory?: () => Promise<boolean>
  }) {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanupRoot = () => {
      act(() => root.unmount())
      host.remove()
    }

    const inputRef = createRef<HTMLTextAreaElement>()
    const messagesContainerRef = createRef<HTMLDivElement>()
    const messagesEndRef = createRef<HTMLDivElement>()
    const userScrolledUpRef = { current: false }
    const messages = makeMessages(8)

    const render = (sessionId = options?.sessionId ?? 'sess-1') => {
      act(() => {
        root.render(
          <ChatTimeline
            timelineItems={messages}
            currentAgent={dummyAgent}
            copiedId={null}
            expandedThinking={new Set()}
            expandedToolCalls={new Set()}
            inputRef={inputRef}
            messagesContainerRef={messagesContainerRef}
            messagesEndRef={messagesEndRef}
            userScrolledUpRef={userScrolledUpRef}
            setInput={vi.fn()}
            setExpandedThinking={vi.fn()}
            setExpandedToolCalls={vi.fn()}
            copyContent={vi.fn()}
            getMessageSourceAgent={() => dummyAgent}
            hasRemoteMoreHistory={options?.hasRemoteMoreHistory}
            remoteHiddenCount={options?.hasRemoteMoreHistory ? 20 : 0}
            onLoadOlderHistory={options?.onLoadOlderHistory}
            sessionId={sessionId}
          />,
        )
      })
    }

    render()
    const scrollEl = messagesContainerRef.current as HTMLDivElement
    expect(scrollEl).toBeTruthy()

    const metrics = {
      scrollHeight: 1800,
      clientHeight: 500,
      scrollTop: 1300,
    }
    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => metrics.scrollHeight,
    })
    Object.defineProperty(scrollEl, 'clientHeight', {
      configurable: true,
      get: () => metrics.clientHeight,
    })
    Object.defineProperty(scrollEl, 'scrollTop', {
      configurable: true,
      get: () => metrics.scrollTop,
      set: (val: number) => {
        metrics.scrollTop = Math.max(0, Math.min(val, Math.max(0, metrics.scrollHeight - metrics.clientHeight)))
      },
    })

    return { host, scrollEl, metrics, userScrolledUpRef, render }
  }

  it('ignores non-user scrollTop clamp when input collapses on send and new messages append', () => {
    const onLoadOlder = vi.fn(() => Promise.resolve(true))
    const { host, scrollEl, metrics, userScrolledUpRef } = mountTimeline({
      hasRemoteMoreHistory: true,
      onLoadOlderHistory: onLoadOlder,
    })

    // 1. 发送前贴底（scrollHeight=1800, clientHeight=500, scrollTop=1300）
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    expect(userScrolledUpRef.current).toBe(false)

    // 2. 模拟按下 Enter 发送 6 行长消息：
    //    输入区从 150px 缩回 46px（clientHeight 500→604），浏览器将 scrollTop 截断到 1196；
    //    同帧乐观插入 6 行用户消息 + 助手占位，scrollHeight 撑到 2060（distanceFromBottom=260 > 120）
    metrics.clientHeight = 604
    metrics.scrollHeight = 2060
    metrics.scrollTop = 1196

    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })

    // 非用户手势引发的 clamp 绝不能误锁自动贴底，也不能闪烁回底按钮或误触发加载历史
    expect(userScrolledUpRef.current).toBe(false)
    expect(host.querySelector('.chat-scroll-bottom-container')?.classList.contains('visible')).toBe(false)
    expect(onLoadOlder).not.toHaveBeenCalled()
  })

  it('locks auto-scroll when user genuinely scrolls up via wheel, pointer drag, or keyboard', () => {
    const { host, scrollEl, metrics, userScrolledUpRef } = mountTimeline()

    // 初始贴底建立 lastScrollTop=1300
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    expect(userScrolledUpRef.current).toBe(false)

    // 1. 鼠标滚轮向上
    act(() => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
    })
    expect(userScrolledUpRef.current).toBe(true)

    metrics.scrollTop = 1000
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    expect(host.querySelector('.chat-scroll-bottom-container')?.classList.contains('visible')).toBe(true)

    // 滚回底部解除锁定
    metrics.scrollTop = 1280
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    expect(userScrolledUpRef.current).toBe(false)
    expect(host.querySelector('.chat-scroll-bottom-container')?.classList.contains('visible')).toBe(false)

    // 2. 键盘 PageUp 上翻
    act(() => {
      scrollEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
    })
    metrics.scrollTop = 900
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    expect(userScrolledUpRef.current).toBe(true)
    expect(host.querySelector('.chat-scroll-bottom-container')?.classList.contains('visible')).toBe(true)
  })

  it('does not treat clicking a button inside a message as a scroll-up drag gesture', () => {
    const { scrollEl, metrics, userScrolledUpRef } = mountTimeline()

    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })

    const btn = scrollEl.querySelector('.mock-msg-btn') as HTMLButtonElement
    expect(btn).toBeTruthy()
    act(() => {
      btn.dispatchEvent(new Event('pointerdown', { bubbles: true }))
    })

    // 按钮触发块折叠导致 scrollTop clamp + 同期新内容撑高，绝不应误锁
    metrics.scrollHeight = 2050
    metrics.scrollTop = 1100
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })
    expect(userScrolledUpRef.current).toBe(false)
  })

  it('resets lastScrollTop when switching sessions so a shorter session never looks like upward scroll', () => {
    const { scrollEl, metrics, userScrolledUpRef, render } = mountTimeline({ sessionId: 'sess-long' })

    // 长会话停在底部高位 scrollTop=4000
    metrics.scrollHeight = 4500
    metrics.scrollTop = 4000
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'))
    })

    // 切到较短会话，并伴随一次用户交互后的初始定位 scrollTop=300
    render('sess-short')
    metrics.scrollHeight = 1000
    metrics.scrollTop = 300
    act(() => {
      scrollEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }))
      scrollEl.dispatchEvent(new Event('scroll'))
    })

    // 由于切会话已将 lastScrollTop 归零（300 不小于 0 - 2），不会把初始位置误判为上滑
    expect(userScrolledUpRef.current).toBe(false)
  })
})
