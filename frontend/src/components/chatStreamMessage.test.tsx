// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CollabChatEvent, Message } from '../api/chat'
import { renderChatMarkdown } from './chatMarkdown'
import {
  applyStreamEventToMessage,
  finalizeLastThinkingSegment,
  isToolChunkNotice,
} from './chatStreamMessage'
import { findLiveChunksForToolCall } from './CommandStreamCard'
import { createCollabSmoothDispatcher } from './collabSmoothStream'
import { RuntimeChainSegments } from './runtimeBlocks'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let cleanupRoot: (() => void) | undefined

afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
  vi.useRealTimers()
  vi.clearAllMocks()
})

function renderNode(node: React.ReactElement) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  cleanupRoot = () => {
    act(() => root.unmount())
    host.remove()
  }
  act(() => {
    root.render(node)
  })
  return host
}

function makeCommandChunkEvent(command: string, text: string, seq: number) {
  return {
    type: 'system_notice' as const,
    kind: 'command_chunk',
    content: '',
    payload: {
      command_id: 'cmd-bg-1',
      command,
      command_key: command,
      shell: 'powershell',
      stream: 'stdout',
      text,
      seq,
    },
  }
}

describe('chatStreamMessage tool chunk interleaving', () => {
  it('后台 command_chunk / fast_context_chunk 穿插时不会把连续正文切碎成多个 text segment，且仍可被命令卡检索', () => {
    let msg: Message = {
      id: 1,
      role: 'assistant',
      content: '',
      isStreaming: true,
    }
    const bgCmd = 'vitest run --reporter=dot'

    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      id: 'tc-bg',
      tool_use_id: 'tc-bg',
      name: 'execute_command',
      input: { command: bgCmd, blocking: false },
    })
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_result',
      tool_use_id: 'tc-bg',
      name: 'execute_command',
      result: JSON.stringify({ success: true, command_id: 'cmd-bg-1', status: 'running' }),
    })

    msg = applyStreamEventToMessage(msg, { type: 'content', content: '本机默认账' })
    msg = applyStreamEventToMessage(msg, makeCommandChunkEvent(bgCmd, '.', 1))
    msg = applyStreamEventToMessage(msg, { type: 'content', content: '本是用户目录下的 22,082 行，和报告里的 ' })
    msg = applyStreamEventToMessage(msg, {
      type: 'system_notice',
      kind: 'fast_context_chunk',
      content: '',
      payload: { search_id: 'fc-1', query: 'ledger', round: 1 },
    })
    msg = applyStreamEventToMessage(msg, { type: 'content', content: '`data`' })
    msg = applyStreamEventToMessage(msg, makeCommandChunkEvent(bgCmd, '.', 2))
    msg = applyStreamEventToMessage(msg, { type: 'content', content: ' 账本不是同一路径。' })

    const nonEmptyTextSegments = (msg.segments || []).filter((s) => s.type === 'text' && Boolean(s.content))
    expect(nonEmptyTextSegments).toHaveLength(1)
    expect(nonEmptyTextSegments[0].content).toBe('本机默认账本是用户目录下的 22,082 行，和报告里的 `data` 账本不是同一路径。')
    expect(msg.content).toBe(nonEmptyTextSegments[0].content)

    const toolCallSeg = (msg.segments || []).find((s) => s.type === 'tool_call')!
    const liveChunks = findLiveChunksForToolCall(msg.segments || [], toolCallSeg)
    expect(liveChunks).toHaveLength(2)

    const host = renderNode(
      <RuntimeChainSegments
        segments={msg.segments || []}
        variant="chat"
        messageId={msg.id}
        streaming
        renderMarkdown={renderChatMarkdown}
      />,
    )
    const contentBlocks = host.querySelectorAll('.message-content')
    expect(contentBlocks).toHaveLength(1)
    expect(contentBlocks[0].querySelectorAll('p')).toHaveLength(1)
    expect(contentBlocks[0].querySelector('code')?.textContent).toBe('data')
  })

  it('可见 system_notice 仍正常分隔前后正文，不与 tool chunk 混淆', () => {
    let msg: Message = { id: 2, role: 'assistant', content: '', isStreaming: true }
    msg = applyStreamEventToMessage(msg, { type: 'content', content: '第一段' })
    msg = applyStreamEventToMessage(msg, {
      type: 'system_notice',
      kind: 'llm_upstream_retry',
      content: '上游繁忙，重试中',
    })
    msg = applyStreamEventToMessage(msg, { type: 'content', content: '第二段' })

    expect(isToolChunkNotice({ type: 'system_notice', kind: 'llm_upstream_retry' })).toBe(false)
    const textSegments = (msg.segments || []).filter((s) => s.type === 'text')
    expect(textSegments.map((s) => s.content)).toEqual(['第一段', '第二段'])
  })

  it('后台 command_chunk 穿插思考阶段时不拆分 thinking、不提前折叠且能正确闭合耗时', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-27T10:00:00.000Z'))

    let msg: Message = { id: 3, role: 'assistant', content: '', isStreaming: true }
    msg = applyStreamEventToMessage(msg, { type: 'thinking', content: '先核对' })
    msg = applyStreamEventToMessage(msg, makeCommandChunkEvent('pytest', '.', 1))
    msg = applyStreamEventToMessage(msg, { type: 'thinking', content: '账本路径' })
    msg = applyStreamEventToMessage(msg, makeCommandChunkEvent('pytest', '.', 2))

    const thinkingSegments = (msg.segments || []).filter((s) => s.type === 'thinking')
    expect(thinkingSegments).toHaveLength(1)
    expect(thinkingSegments[0].content).toBe('先核对账本路径')

    // 尾部只有不可见的 command_chunk 时，正在流式的思考块保持展开与流式态
    const host = renderNode(
      <RuntimeChainSegments
        segments={msg.segments || []}
        variant="chat"
        messageId={msg.id}
        streaming
        renderMarkdown={renderChatMarkdown}
      />,
    )
    expect(host.querySelectorAll('.chain-thinking')).toHaveLength(1)
    expect(host.querySelector('.chain-thinking')?.classList.contains('is-expanded')).toBe(true)
    expect(host.querySelector('.chain-label')?.textContent).toContain('思考中')

    // 进入正文或流结束时，即使末尾有 command_chunk 也能给 thinking 打上 completedAt
    vi.advanceTimersByTime(3000)
    const finalized = finalizeLastThinkingSegment(msg, Date.now())
    const finalizedThinking = (finalized.segments || []).find((s) => s.type === 'thinking')
    expect(finalizedThinking?.completedAt).toBe(Date.now())

    const afterContent = applyStreamEventToMessage(msg, { type: 'content', content: '开始汇报' })
    const closedThinking = (afterContent.segments || []).find((s) => s.type === 'thinking')
    expect(closedThinking?.completedAt).toBe(Date.now())
  })

  it('并发工具批之间穿插 command_chunk 时仍归为同一个本轮调用组', () => {
    let msg: Message = { id: 4, role: 'assistant', content: '', isStreaming: true }
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      id: 'tc-1',
      tool_use_id: 'tc-1',
      name: 'read_file',
      input: { path: 'a.ts' },
      concurrency_class: 'read',
      stage_index: 0,
      stage_mode: 'parallel',
      stage_size: 2,
    })
    msg = applyStreamEventToMessage(msg, makeCommandChunkEvent('pytest', '.', 1))
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      id: 'tc-2',
      tool_use_id: 'tc-2',
      name: 'read_file',
      input: { path: 'b.ts' },
      concurrency_class: 'read',
      stage_index: 0,
      stage_mode: 'parallel',
      stage_size: 2,
    })

    const host = renderNode(
      <RuntimeChainSegments
        segments={msg.segments || []}
        variant="chat"
        messageId={msg.id}
        streaming
      />,
    )
    expect(host.querySelectorAll('.chain-tool-group')).toHaveLength(1)
    expect(host.querySelector('.chain-tool-group-count')?.textContent).toContain('2 个工具')
  })

  it('议事厅平滑流遇到 command_chunk 不强行冲刷正文缓冲', () => {
    vi.useFakeTimers()
    const emitted: CollabChatEvent[] = []
    const dispatcher = createCollabSmoothDispatcher((ev) => emitted.push(ev))

    dispatcher.push({ type: 'agent_content', agent_id: 'a1', content: '本机默认账' })
    dispatcher.push({
      type: 'system_notice',
      kind: 'command_chunk',
      agent_id: 'a1',
      content: '',
      payload: { command_id: 'c1', text: '.', seq: 1 },
    } as CollabChatEvent)
    dispatcher.push({ type: 'agent_content', agent_id: 'a1', content: '本是同一路径。' })

    // command_chunk 直接透传，但正文在凑齐整句标点后才一次性整块吐出
    expect(emitted.map((e) => e.type)).toEqual(['system_notice', 'agent_content'])
    expect(emitted[1].content).toBe('本机默认账本是同一路径。')

    dispatcher.dispose()
  })
})
