// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContentSegment } from '../api/chat'
import ChatMessageItem from './ChatMessageItem'
import {
  StreamStatusIndicator,
  deriveStreamWaitingStatus,
  findActivePendingAsk,
  formatStreamWaitingElapsed,
} from './StreamStatusIndicator'
import { resolveAskCardDisplayState, tryParseAskPayload } from './runtimeBlocks'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let dispose: (() => void) | null = null

afterEach(() => {
  dispose?.()
  dispose = null
  vi.useRealTimers()
})

describe('deriveStreamWaitingStatus', () => {
  it('returns waiting_first before any segment or text arrives', () => {
    const status = deriveStreamWaitingStatus({
      isStreaming: true,
      segments: [],
      content: '',
    })
    expect(status).toMatchObject({
      phase: 'waiting_first',
      label: '思考中…',
      showElapsed: true,
    })
  })

  it('returns null while any parallel tool call is still pending (even if an earlier tool already returned)', () => {
    const segments: ContentSegment[] = [
      { type: 'tool_call', tool_use_id: 'tc-1', tool_name: 'read_file' },
      { type: 'tool_call', tool_use_id: 'tc-2', tool_name: 'fast_context_search' },
      { type: 'tool_result', tool_use_id: 'tc-1', result: 'ok' },
    ]
    expect(deriveStreamWaitingStatus({ isStreaming: true, segments })).toBeNull()
  })

  it('returns synthesizing_tools once all tools in the batch have completed', () => {
    const segments: ContentSegment[] = [
      { type: 'tool_call', tool_use_id: 'tc-1', tool_name: 'read_file' },
      { type: 'tool_call', tool_use_id: 'tc-2', tool_name: 'grep' },
      { type: 'tool_result', tool_use_id: 'tc-1', result: 'ok' },
      { type: 'tool_result', tool_use_id: 'tc-2', result: 'hits' },
      { type: 'system_notice', kind: 'fast_context_chunk', content: '' },
    ]
    expect(deriveStreamWaitingStatus({ isStreaming: true, segments })).toMatchObject({
      phase: 'synthesizing_tools',
      label: '整理结果中…',
      showElapsed: true,
    })
  })

  it('distinguishes awaiting ask_user choice vs submitted ask_user continuing', () => {
    const askResult = JSON.stringify({
      status: 'awaiting_user_choice',
      ask_id: 'ask-99',
      questions: [{ id: 'q1', header: '方向', question: '选哪个？', options: [{ label: 'A' }] }],
    })
    const segments: ContentSegment[] = [
      { type: 'tool_call', tool_use_id: 'tc-ask', tool_name: 'ask_user_question' },
      { type: 'tool_result', tool_use_id: 'tc-ask', result: askResult },
    ]

    expect(deriveStreamWaitingStatus({ isStreaming: true, segments })).toMatchObject({
      phase: 'waiting_choice',
      label: '等待你的选择…',
      showElapsed: false,
    })

    expect(
      deriveStreamWaitingStatus({
        isStreaming: true,
        segments,
        askStatesByAskId: { 'ask-99': { state: 'submitted' } },
      }),
    ).toMatchObject({
      phase: 'continuing_stream',
      label: '继续处理中…',
      showElapsed: true,
    })

    // cancelled / timeout 后不再误报等待选择或继续处理中
    expect(
      deriveStreamWaitingStatus({
        isStreaming: true,
        segments,
        askStatesByAskId: { 'ask-99': { state: 'cancelled', reason: 'superseded' } },
      }),
    ).toBeNull()

    const cancelledSegments: ContentSegment[] = [
      { type: 'tool_call', tool_use_id: 'tc-ask', tool_name: 'ask_user_question' },
      {
        type: 'tool_result',
        tool_use_id: 'tc-ask',
        result: JSON.stringify({
          status: 'ask_user_cancelled',
          ask_id: 'ask-99',
          reason: 'superseded',
          questions: [{ header: '方向', question: '选哪个？', options: [{ label: 'A', description: 'a' }], multiSelect: false }],
        }),
      },
    ]
    expect(tryParseAskPayload(cancelledSegments[1])?.status).toBe('ask_user_cancelled')
    expect(deriveStreamWaitingStatus({ isStreaming: true, segments: cancelledSegments })).toBeNull()
    expect(
      findActivePendingAsk([{ id: 1, role: 'assistant', content: '', isStreaming: true, segments }]),
    ).toMatchObject({ askId: 'ask-99', toolUseId: 'tc-ask' })
    expect(
      findActivePendingAsk([{ id: 1, role: 'assistant', content: '', isStreaming: true, segments: cancelledSegments }]),
    ).toBeNull()

    // 历史已落盘的中断消息（awaiting_user_choice 后紧跟「本轮被中断」）自动收口为已中断
    const legacyInterruptedSegments: ContentSegment[] = [
      ...segments,
      { type: 'text', content: '\n\n⚠️ 本轮被中断（用户停止 / 连接断开）' },
    ]
    const parsedLegacy = tryParseAskPayload(legacyInterruptedSegments[1])!
    expect(
      resolveAskCardDisplayState(parsedLegacy, undefined, {
        streaming: false,
        segments: legacyInterruptedSegments,
        afterIndex: 1,
      }),
    ).toEqual({ executionState: 'cancelled', cancelReason: 'interrupted' })
  })

  it('returns continuing_stream after context compaction completes, and null during live prose or after stream ends', () => {
    expect(
      deriveStreamWaitingStatus({
        isStreaming: true,
        segments: [{ type: 'system_notice', kind: 'context_compaction_completed', content: '已压缩' }],
      }),
    ).toMatchObject({
      phase: 'continuing_stream',
      label: '继续处理中…',
    })

    expect(
      deriveStreamWaitingStatus({
        isStreaming: true,
        segments: [{ type: 'text', content: '正在正常输出正文' }],
        content: '正在正常输出正文',
      }),
    ).toBeNull()

    expect(
      deriveStreamWaitingStatus({
        isStreaming: false,
        segments: [
          { type: 'tool_call', tool_use_id: 'tc-1', tool_name: 'read_file' },
          { type: 'tool_result', tool_use_id: 'tc-1', result: 'ok' },
        ],
      }),
    ).toBeNull()
  })
})

describe('StreamStatusIndicator & ChatMessageItem integration', () => {
  it('quietly reveals elapsed seconds only after 6s threshold, formats minutes, and resets on new round', () => {
    vi.useFakeTimers()
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const firstStatus = {
      phase: 'synthesizing_tools' as const,
      label: '整理结果中…',
      showElapsed: true,
      resetKey: 'synthesizing_tools:2',
    }
    act(() => {
      root.render(<StreamStatusIndicator status={firstStatus} variant="collab-inline" />)
    })

    expect(container.textContent).toContain('整理结果中…')
    expect(container.querySelector('.agent-stream-status-elapsed')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(container.querySelector('.agent-stream-status-elapsed')).toBeNull()

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(container.querySelector('.agent-stream-status-elapsed')?.textContent).toBe('6s')

    act(() => {
      vi.advanceTimersByTime(59_000)
    })
    expect(container.querySelector('.agent-stream-status-elapsed')?.textContent).toBe('1m05s')
    expect(formatStreamWaitingElapsed(60)).toBe('1m')

    // 进入新一轮等待空档（resetKey 变更）→ 计时器归零隐藏
    act(() => {
      root.render(
        <StreamStatusIndicator
          status={{ ...firstStatus, resetKey: 'synthesizing_tools:5' }}
          variant="collab-inline"
        />,
      )
    })
    expect(container.querySelector('.agent-stream-status-elapsed')).toBeNull()

    // waiting_choice 绝不显示催促读秒
    act(() => {
      root.render(
        <StreamStatusIndicator
          status={{ phase: 'waiting_choice', label: '等待你的选择…', showElapsed: false, resetKey: 'waiting_choice:a1' }}
          variant="chat"
        />,
      )
    })
    act(() => {
      vi.advanceTimersByTime(20_000)
    })
    expect(container.textContent).toContain('等待你的选择…')
    expect(container.querySelector('.agent-stream-status-elapsed')).toBeNull()
  })

  it('upgrades single-chat ChatMessageItem to show 整理结果中… after tools complete and hides it while a parallel tool still runs', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const baseProps = {
      sourceAgent: { id: 'ruyan', name: '如烟大帝', avatar: '' },
      avatarSrc: null,
      timeLabel: '22:30',
      copied: false,
      onCopy: vi.fn(),
      expandedThinking: new Set<string>(),
      onToggleThinking: vi.fn(),
      expandedToolCalls: new Set<string>(),
      onToggleToolCall: vi.fn(),
      renderMarkdown: (t: string) => `<p>${t}</p>`,
    }

    // 1) 并发工具仅完成 1/2：单聊绝不误显底部等待行
    act(() => {
      root.render(
        <ChatMessageItem
          {...baseProps}
          message={{
            id: 101,
            role: 'assistant',
            content: '',
            isStreaming: true,
            segments: [
              { type: 'tool_call', tool_use_id: 't1', tool_name: 'read_file' },
              { type: 'tool_call', tool_use_id: 't2', tool_name: 'grep' },
              { type: 'tool_result', tool_use_id: 't1', result: 'ok' },
            ],
          }}
        />,
      )
    })
    expect(container.querySelector('.agent-stream-status')).toBeNull()

    // 2) 全部工具完成后：显示「整理结果中…」丝绒扫光状态行
    act(() => {
      root.render(
        <ChatMessageItem
          {...baseProps}
          message={{
            id: 101,
            role: 'assistant',
            content: '',
            isStreaming: true,
            segments: [
              { type: 'tool_call', tool_use_id: 't1', tool_name: 'read_file' },
              { type: 'tool_call', tool_use_id: 't2', tool_name: 'grep' },
              { type: 'tool_result', tool_use_id: 't1', result: 'ok' },
              { type: 'tool_result', tool_use_id: 't2', result: 'ok' },
            ],
          }}
        />,
      )
    })
    const statusEl = container.querySelector('.agent-stream-status')
    expect(statusEl).not.toBeNull()
    expect(statusEl?.getAttribute('data-stream-phase')).toBe('synthesizing_tools')
    expect(statusEl?.textContent).toContain('整理结果中…')
  })
})
