// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, ContentSegment, Message as MessageType } from '../api/chat'
import ChatTimeline from './ChatTimeline'
import { RuntimeChainSegments, RuntimeThinkingBlock, RuntimeToolBlock } from './runtimeBlocks'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn()
}

vi.mock('./ChatMessageItem', () => ({
  default: ({ message }: { message: MessageType }) => (
    <div data-testid="timeline-msg" data-id={message.id}>
      msg-{message.id}
    </div>
  ),
}))

vi.mock('./ChatWelcomePanel', () => ({
  default: () => <div data-testid="chat-welcome-panel">welcome-panel</div>,
}))

function makeMessages(count: number, startId = 1): MessageType[] {
  return Array.from({ length: count }, (_, idx) => {
    const id = startId + idx
    return {
      id,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `message ${id}`,
      timestamp: '2026-12-05T10:00:00Z',
    }
  })
}

const dummyAgent: Agent = {
  id: 'agent-1',
  name: '测试角色',
  avatar: '',
  description: '',
  is_default: true,
}

let cleanupRoot: (() => void) | undefined
afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
  vi.clearAllMocks()
})

describe('ChatTimeline session windowing & loading state', () => {
  function mountTimeline(initialProps: {
    sessionId: string | null
    timelineItems: MessageType[]
    isSessionLoading?: boolean
  }) {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanupRoot = () => {
      act(() => root.unmount())
      container.remove()
    }

    const inputRef = createRef<HTMLTextAreaElement>()
    const messagesContainerRef = createRef<HTMLDivElement>()
    const messagesEndRef = createRef<HTMLDivElement>()
    const userScrolledUpRef = { current: false }

    const renderWith = (props: typeof initialProps) => {
      act(() => {
        root.render(
          <ChatTimeline
            timelineItems={props.timelineItems}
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
            sessionId={props.sessionId}
            isSessionLoading={props.isSessionLoading}
          />,
        )
      })
    }

    renderWith(initialProps)
    return { container, renderWith }
  }

  it('shows loading hint instead of welcome panel while uncached non-empty session is loading', () => {
    const { container, renderWith } = mountTimeline({
      sessionId: 'sess-heavy',
      timelineItems: [],
      isSessionLoading: true,
    })

    expect(container.querySelector('[data-testid="chat-welcome-panel"]')).toBeNull()
    expect(container.textContent).toContain('正在加载会话记录')

    renderWith({
      sessionId: 'sess-heavy',
      timelineItems: [],
      isSessionLoading: false,
    })
    expect(container.querySelector('[data-testid="chat-welcome-panel"]')).not.toBeNull()
  })

  it('caps rendered messages at 25 across 0->120 hydration and session switching', () => {
    const sess120 = makeMessages(120, 1)
    const sess80 = makeMessages(80, 1001)

    const { container, renderWith } = mountTimeline({
      sessionId: 'sess-a',
      timelineItems: [],
      isSessionLoading: true,
    })

    // 1. 0 -> 120 后端水合到达：必须只挂载最新 25 条，绝不能把 120 条一次性挂载
    renderWith({
      sessionId: 'sess-a',
      timelineItems: sess120,
      isSessionLoading: false,
    })
    let mounted = Array.from(container.querySelectorAll('[data-testid="timeline-msg"]'))
    expect(mounted).toHaveLength(25)
    expect(mounted[0].getAttribute('data-id')).toBe('96')
    expect(mounted[24].getAttribute('data-id')).toBe('120')

    // 2. 点击加载更多展开到 50 条
    const loadMoreBtn = container.querySelector('.chat-history-load-more-btn') as HTMLButtonElement
    expect(loadMoreBtn).not.toBeNull()
    act(() => {
      loadMoreBtn.click()
    })
    mounted = Array.from(container.querySelectorAll('[data-testid="timeline-msg"]'))
    expect(mounted).toHaveLength(50)

    // 3. 切换到另一条长会话 sess-b：首帧必须落回 25 条，不能继承 50 或加上长度差
    renderWith({
      sessionId: 'sess-b',
      timelineItems: sess80,
      isSessionLoading: false,
    })
    mounted = Array.from(container.querySelectorAll('[data-testid="timeline-msg"]'))
    expect(mounted).toHaveLength(25)
    expect(mounted[0].getAttribute('data-id')).toBe('1056')
    expect(mounted[24].getAttribute('data-id')).toBe('1080')

    // 4. 同一会话尾部追加新消息：新消息立即可见且窗口平滑增长 1 条
    renderWith({
      sessionId: 'sess-b',
      timelineItems: [...sess80, ...makeMessages(1, 1081)],
      isSessionLoading: false,
    })
    mounted = Array.from(container.querySelectorAll('[data-testid="timeline-msg"]'))
    expect(mounted).toHaveLength(26)
    expect(mounted[25].getAttribute('data-id')).toBe('1081')
  })
})

describe('Runtime blocks lazy collapse rendering', () => {
  it('skips markdown parsing and DOM construction for collapsed thinking/tool blocks until expanded', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanupRoot = () => {
      act(() => root.unmount())
      container.remove()
    }

    const renderMarkdownSpy = vi.fn((text: string) => `<p>${text}</p>`)
    const segments: ContentSegment[] = [
      { id: 0, type: 'thinking', content: 'huge collapsed thinking trace' },
      {
        id: 1,
        type: 'tool_call',
        tool_name: 'read_file',
        tool_use_id: 'tu-1',
        input: { path: 'backend/main.py' },
      },
      {
        id: 2,
        type: 'tool_result',
        tool_use_id: 'tu-1',
        content: '{"very":"large_tool_payload"}',
      },
      { id: 3, type: 'text', content: 'final short answer' },
    ]

    const renderSegments = (expandedThinking: Set<string>, expandedToolCalls: Set<string>) => {
      act(() => {
        root.render(
          <RuntimeChainSegments
            segments={segments}
            variant="chat"
            messageId={42}
            streaming={false}
            expandedThinking={expandedThinking}
            expandedToolCalls={expandedToolCalls}
            renderMarkdown={renderMarkdownSpy}
          />,
        )
      })
    }

    // 初始历史回放：thinking 与 tool 均默认折叠
    renderSegments(new Set(), new Set())
    expect(renderMarkdownSpy).not.toHaveBeenCalledWith('huge collapsed thinking trace')
    expect(renderMarkdownSpy).toHaveBeenCalledWith('final short answer')

    const thinkingBody = container.querySelector('.chain-thinking .chain-segment-body')
    const toolBody = container.querySelector('.chain-tool .chain-tool-body')
    expect(thinkingBody?.textContent).toBe('')
    expect(toolBody?.textContent).toBe('')

    // 点击展开 thinking 与 tool 后，按需渲染对应正文与工具结果
    renderSegments(new Set(['42-think-0']), new Set(['42-tc-1']))
    expect(renderMarkdownSpy).toHaveBeenCalledWith('huge collapsed thinking trace')
    expect(container.querySelector('.chain-thinking .chain-segment-body')?.textContent).toContain(
      'huge collapsed thinking trace',
    )
    expect(container.querySelector('.chain-tool .chain-tool-body')?.textContent).toContain(
      'large_tool_payload',
    )
  })

  it('keeps expanded RuntimeThinkingBlock / RuntimeToolBlock immediate when expanded=true on mount', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanupRoot = () => {
      act(() => root.unmount())
      container.remove()
    }

    const renderMarkdownSpy = vi.fn((text: string) => `<p>${text}</p>`)
    act(() => {
      root.render(
        <div>
          <RuntimeThinkingBlock
            blockKey="t0"
            content="live thinking"
            variant="chat"
            expanded={true}
            streaming={false}
            renderMarkdown={renderMarkdownSpy}
          />
          <RuntimeToolBlock
            blockKey="tool0"
            segment={{ id: 0, type: 'tool_call', tool_name: 'grep_search', input: { query: 'abc' } }}
            resultSegment={{ id: 1, type: 'tool_result', content: 'matched line' }}
            variant="chat"
            expanded={true}
          />
        </div>,
      )
    })

    expect(renderMarkdownSpy).toHaveBeenCalledWith('live thinking')
    expect(container.querySelector('.chain-thinking .chain-segment-body')?.textContent).toContain('live thinking')
    expect(container.querySelector('.chain-tool .chain-tool-body')?.textContent).toContain('matched line')
  })

  it('skips mounting collapsed chain-tool-group members until group header is expanded', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanupRoot = () => {
      act(() => root.unmount())
      container.remove()
    }

    const groupSegments: ContentSegment[] = [
      { id: 0, type: 'tool_call', tool_name: 'read_file', tool_use_id: 'tu-a', arguments: { path: 'a.py' } },
      { id: 1, type: 'tool_call', tool_name: 'grep_search', tool_use_id: 'tu-b', arguments: { query: 'x' } },
      { id: 2, type: 'tool_result', tool_use_id: 'tu-a', content: 'alpha' },
      { id: 3, type: 'tool_result', tool_use_id: 'tu-b', content: 'beta' },
      { id: 4, type: 'text', content: 'done' },
    ]

    const renderGroup = (expandedTools: Set<string>) => {
      act(() => {
        root.render(
          <RuntimeChainSegments
            segments={groupSegments}
            variant="chat"
            messageId={77}
            streaming={false}
            expandedToolCalls={expandedTools}
          />,
        )
      })
    }

    renderGroup(new Set())
    expect(container.querySelector('.chain-tool-group-header')).not.toBeNull()
    expect(container.querySelectorAll('.chain-tool')).toHaveLength(0)

    renderGroup(new Set(['77-tg-0']))
    expect(container.querySelectorAll('.chain-tool')).toHaveLength(2)
  })
})
