// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Message as MessageType, Session } from '../api/chat'
import ChatTimeline from './ChatTimeline'
import { mergeSessionPageWithExisting } from '../lib/sessionPrefetch'
import { useAppStore, setPinnedChatSessionId } from '../stores/useAppStore'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

vi.mock('./ChatMessageItem', () => ({
  default: function MockChatMessageItem({ message }: { message: MessageType }) {
    return <div data-testid="timeline-msg">{message.content}</div>
  },
}))

vi.mock('./ChatWelcomePanel', () => ({
  default: function MockChatWelcomePanel() {
    return <div data-testid="chat-welcome-panel">welcome</div>
  },
}))

const dummyAgent: Agent = {
  id: 'default',
  name: '如烟',
  description: '',
  avatar: '🌸',
  createdAt: '2026-01-01T00:00:00Z',
  order: 0,
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.clearAllMocks()
})

describe('Session switching UX (anti-flash gate, bubble skeleton, remote pagination)', () => {
  it('retains softly dimmed previous session during 140ms anti-flash window, then renders bubble skeleton', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const baseProps = {
      currentAgent: dummyAgent,
      copiedId: null,
      expandedThinking: new Set<string>(),
      expandedToolCalls: new Set<string>(),
      inputRef: { current: null },
      messagesContainerRef: { current: null },
      messagesEndRef: { current: null },
      userScrolledUpRef: { current: false },
      setInput: vi.fn(),
      setExpandedThinking: vi.fn(),
      setExpandedToolCalls: vi.fn(),
      copyContent: vi.fn(),
      getMessageSourceAgent: () => dummyAgent,
    }

    const prevMsg: MessageType = {
      id: 1,
      role: 'user',
      content: '上一会话消息',
      timestamp: '2026-12-11T10:00:00Z',
    }

    // 1. 正在浏览会话 A
    act(() => {
      root.render(
        <ChatTimeline
          {...baseProps}
          sessionId="sess-a"
          timelineItems={[prevMsg]}
          isSessionLoading={false}
          showLoadingSkeleton={false}
        />,
      )
    })
    expect(container.textContent).toContain('上一会话消息')
    expect(container.querySelector('.messages-container--switching')).toBeNull()

    // 2. 切到冷会话 B 的前 180ms：保留上一屏压暗态，不白屏也不闪过渡态
    act(() => {
      root.render(
        <ChatTimeline
          {...baseProps}
          sessionId="sess-b"
          timelineItems={[]}
          isSessionLoading={true}
          showLoadingSkeleton={false}
        />,
      )
    })
    expect(container.querySelector('.messages-container--switching')).not.toBeNull()
    expect(container.textContent).toContain('上一会话消息')
    expect(container.querySelector('.chat-session-loading')).toBeNull()

    // 3. 超过 180ms 仍未回来：平滑切到极简品牌线稿过渡态
    act(() => {
      root.render(
        <ChatTimeline
          {...baseProps}
          sessionId="sess-b"
          timelineItems={[]}
          isSessionLoading={true}
          showLoadingSkeleton={true}
        />,
      )
    })
    expect(container.querySelector('.messages-container--switching')).toBeNull()
    expect(container.querySelector('.chat-session-loading')).not.toBeNull()
    expect(container.querySelector('.chat-session-loading-mark')).not.toBeNull()
  })

  it('triggers remote load-more when local hidden count is exhausted and remote pages remain', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const onLoadOlder = vi.fn(() => Promise.resolve(true))
    const msg: MessageType = {
      id: 1,
      role: 'user',
      content: '尾部最新消息',
      timestamp: '2026-12-11T10:00:00Z',
    }

    act(() => {
      root.render(
        <ChatTimeline
          sessionId="sess-paged"
          timelineItems={[msg]}
          currentAgent={dummyAgent}
          copiedId={null}
          expandedThinking={new Set()}
          expandedToolCalls={new Set()}
          inputRef={{ current: null }}
          messagesContainerRef={{ current: null }}
          messagesEndRef={{ current: null }}
          userScrolledUpRef={{ current: false }}
          setInput={vi.fn()}
          setExpandedThinking={vi.fn()}
          setExpandedToolCalls={vi.fn()}
          copyContent={vi.fn()}
          getMessageSourceAgent={() => dummyAgent}
          hasRemoteMoreHistory={true}
          remoteHiddenCount={40}
          onLoadOlderHistory={onLoadOlder}
        />,
      )
    })

    const btn = container.querySelector('.chat-history-load-more-btn') as HTMLButtonElement | null
    expect(btn).not.toBeNull()
    expect(btn?.textContent).toContain('剩余 40 条')

    act(() => {
      btn?.click()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
  })

  it('preserves already-loaded older prefix when tail refresh arrives and deduplicates prepended pages', () => {
    const sid = 'sess-merge-test'
    useAppStore.getState().clearSession(sid)

    const existing: MessageType[] = [
      { id: 1, role: 'user', content: 'old-1', message_seq: 1 },
      { id: 2, role: 'assistant', content: 'old-2', message_seq: 2 },
      { id: 3, role: 'user', content: 'tail-3', message_seq: 3 },
      { id: 4, role: 'assistant', content: 'tail-4', message_seq: 4 },
    ]
    const serverTail: Session = {
      id: sid,
      title: 'test',
      agent_id: 'default',
      status: 'active',
      messageCount: 5,
      historyRevision: 2,
      nextMessageSeq: 6,
      createdAt: '2026-12-11T00:00:00Z',
      updatedAt: '2026-12-11T00:05:00Z',
      loadedStartIndex: 2,
      hasMoreHistory: true,
      totalMessages: 5,
      messages: [
        { id: 1, role: 'user', content: 'tail-3', message_seq: 3 },
        { id: 2, role: 'assistant', content: 'tail-4', message_seq: 4 },
        { id: 3, role: 'user', content: 'tail-5', message_seq: 5 },
      ],
    }

    const merged = mergeSessionPageWithExisting(serverTail, existing, {
      historyRevision: 2,
      loadedStartIndex: 0,
      hasMoreHistory: false,
      totalMessages: 4,
    })
    expect(merged.messages.map((m) => m.message_seq)).toEqual([1, 2, 3, 4, 5])
    expect(merged.meta.loadedStartIndex).toBe(0)
    expect(merged.meta.hasMoreHistory).toBe(false)

    // Store prepend 去重校验
    useAppStore.getState().hydrateSessionChatMessages(sid, merged.messages.slice(2), {
      loadedStartIndex: 2,
      hasMoreHistory: true,
      totalMessages: 5,
    })
    useAppStore.getState().prependSessionChatMessages(
      sid,
      [
        { id: -2, role: 'user', content: 'old-1', message_seq: 1 },
        { id: -1, role: 'assistant', content: 'old-2', message_seq: 2 },
        { id: 0, role: 'user', content: 'dup-3', message_seq: 3 },
      ],
      { loadedStartIndex: 0, hasMoreHistory: false, totalMessages: 5 },
    )
    const finalSeqs = (useAppStore.getState().sessions[sid]?.chatMessages || []).map((m) => m.message_seq)
    expect(finalSeqs).toEqual([1, 2, 3, 4, 5])
    expect(useAppStore.getState().sessions[sid]?.messageMeta?.hasMoreHistory).toBe(false)
    useAppStore.getState().clearSession(sid)
  })

  it('never evicts the pinned active session even after prefetching 30 other sessions', () => {
    const pinnedId = 'sess-pinned-active'
    setPinnedChatSessionId(pinnedId)
    useAppStore.getState().hydrateSessionChatMessages(
      pinnedId,
      [{ id: 1, role: 'user', content: '当前会话消息', message_seq: 1 }],
      { messageCount: 1, historyRevision: 1, nextMessageSeq: 2 },
    )

    for (let i = 0; i < 30; i += 1) {
      useAppStore.getState().hydrateSessionChatMessages(
        `sess-hover-${i}`,
        [{ id: 1, role: 'user', content: `hover-${i}`, message_seq: 1 }],
        { messageCount: 1, historyRevision: 1, nextMessageSeq: 2 },
      )
    }

    const pinnedEntry = useAppStore.getState().sessions[pinnedId]
    expect(pinnedEntry?.chatMessages).toHaveLength(1)
    expect(pinnedEntry?.chatMessages?.[0]?.content).toBe('当前会话消息')

    setPinnedChatSessionId(null)
    useAppStore.getState().clearSession(pinnedId)
    for (let i = 0; i < 30; i += 1) {
      useAppStore.getState().clearSession(`sess-hover-${i}`)
    }
  })
})
