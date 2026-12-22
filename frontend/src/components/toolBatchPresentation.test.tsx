// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContentSegment, Message } from '../api/chat'
import { deriveArchivedTaskBatches } from './ArchivedTasksBadge'
import { applyStreamEventToMessage } from './chatStreamMessage'
import {
  RuntimeChainSegments,
  isToolCallBlockingAutoCollapse,
} from './runtimeBlocks'
import {
  buildExecutionStagesFromMetadata,
  computeGroupWallDurationMs,
  formatToolDuration,
  getStageCaption,
  summarizeToolGroupAction,
} from './toolBatchPresentation'
import { getToolDisplaySummary } from './toolDisplayLabel'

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

describe('toolBatchPresentation (authoritative backend metadata)', () => {
  it('never guesses stages when backend metadata is absent', () => {
    const segs: ContentSegment[] = [
      { id: 0, type: 'tool_call', tool_name: 'todo_write' },
      { id: 1, type: 'tool_call', tool_name: 'grep' },
      { id: 2, type: 'tool_call', tool_name: 'recall_memory' },
    ]
    expect(buildExecutionStagesFromMetadata(segs)).toEqual([])
  })

  it('builds stages strictly from backend stage_index/stage_mode/concurrency_class and softens todo_write', () => {
    const segs: ContentSegment[] = [
      { id: 0, type: 'tool_call', tool_name: 'todo_write', concurrency_class: 'write', stage_index: 0, stage_mode: 'sequential', stage_size: 1 },
      { id: 1, type: 'tool_call', tool_name: 'tool_search', concurrency_class: 'read', stage_index: 1, stage_mode: 'parallel', stage_size: 3 },
      { id: 2, type: 'tool_call', tool_name: 'grep', concurrency_class: 'read', stage_index: 1, stage_mode: 'parallel', stage_size: 3 },
      { id: 3, type: 'tool_call', tool_name: 'recall_memory', concurrency_class: 'read', stage_index: 1, stage_mode: 'parallel', stage_size: 3 },
    ]
    const stages = buildExecutionStagesFromMetadata(segs)
    expect(stages).toHaveLength(2)
    expect(stages[0]).toMatchObject({ mode: 'sequential', concurrencyClass: 'write', indices: [0], isHousekeepingOnly: true })
    expect(stages[1]).toMatchObject({ mode: 'parallel', concurrencyClass: 'read', indices: [1, 2, 3], isHousekeepingOnly: false })

    expect(getStageCaption(stages[0], 0)).toEqual({ label: '前置步骤', countText: null, tone: 'neutral' })
    expect(getStageCaption(stages[1], 1)).toEqual({ label: '并行执行', countText: '3 项', tone: 'parallel' })
    expect(summarizeToolGroupAction(['todo_write', 'tool_search', 'grep', 'recall_memory'])).toBe('更新计划 · 检索代码 · 查阅记忆')
  })

  it('computes wall duration using max within parallel stage and sum across stages', () => {
    const segs: ContentSegment[] = [
      { id: 0, type: 'tool_call', tool_use_id: 't0', tool_name: 'todo_write', concurrency_class: 'write', stage_index: 0, stage_mode: 'sequential', duration_ms: 2 },
      { id: 1, type: 'tool_call', tool_use_id: 't1', tool_name: 'tool_search', concurrency_class: 'read', stage_index: 1, stage_mode: 'parallel', duration_ms: 4 },
      { id: 2, type: 'tool_call', tool_use_id: 't2', tool_name: 'grep', concurrency_class: 'read', stage_index: 1, stage_mode: 'parallel', duration_ms: 48 },
      { id: 3, type: 'tool_call', tool_use_id: 't3', tool_name: 'recall_memory', concurrency_class: 'read', stage_index: 1, stage_mode: 'parallel', duration_ms: 620 },
    ]
    const stages = buildExecutionStagesFromMetadata(segs)
    const wall = computeGroupWallDurationMs(stages, [0, 1, 2, 3], segs, new Map())
    expect(wall).toBe(622)
    expect(formatToolDuration(wall)).toBe('622ms')
    expect(formatToolDuration(1450)).toBe('1.5s')
  })

  it('formats tool_search select queries and shortens Windows absolute grep paths cleanly', () => {
    expect(
      getToolDisplaySummary('tool_search', {
        query: 'select:fast_context_search,mcp__codegraph__codegraph_search',
      }),
    ).toBe('加载 fast_context_search, codegraph/codegraph_search')

    expect(
      getToolDisplaySummary('grep', {
        pattern: '狼人杀|werewolf',
        path: './_docs\\Collab',
      }),
    ).toBe('"狼人杀|werewolf" · docs/Collab')
  })
})

describe('streaming tool lifecycle and auto-collapse lock', () => {
  it('transitions stage 1 tools from queued -> calling -> done/error in real time', () => {
    let msg: Message = { id: 1, role: 'assistant', content: '', isStreaming: true, segments: [] }
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      name: 'todo_write',
      input: { todos: [{ title: 'step 1', status: 'in_progress' }] },
      tool_use_id: 'tc-0',
      concurrency_class: 'write',
      stage_index: 0,
      stage_mode: 'sequential',
      stage_size: 1,
    })
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      name: 'grep',
      input: { pattern: 'foo' },
      tool_use_id: 'tc-1',
      concurrency_class: 'read',
      stage_index: 1,
      stage_mode: 'parallel',
      stage_size: 2,
    })
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      name: 'recall_memory',
      input: { query: 'bar' },
      tool_use_id: 'tc-2',
      concurrency_class: 'read',
      stage_index: 1,
      stage_mode: 'parallel',
      stage_size: 2,
    })

    // Stage 0 starts immediately; Stage 1 tools wait in queued state
    expect(msg.segments?.[0].toolCall?.status).toBe('calling')
    expect(msg.segments?.[1].toolCall?.status).toBe('queued')
    expect(msg.segments?.[2].toolCall?.status).toBe('queued')

    // Stage 0 finishes -> Stage 1 starts
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_result',
      name: 'todo_write',
      tool_use_id: 'tc-0',
      result: '{"success":true}',
      duration_ms: 2,
      is_error: false,
    })
    expect(msg.segments?.[0].toolCall?.status).toBe('done')
    expect(typeof msg.segments?.[0].completedAt).toBe('number')
    expect(msg.segments?.[0].duration_ms).toBe(2)

    msg = applyStreamEventToMessage(msg, {
      type: 'tool_exec_started',
      name: 'grep',
      tool_use_id: 'tc-1',
      stage_index: 1,
      stage_mode: 'parallel',
    })
    expect(msg.segments?.[1].toolCall?.status).toBe('calling')
    expect(msg.segments?.[2].toolCall?.status).toBe('queued')

    // Error result marks error status instead of done
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_result',
      name: 'grep',
      tool_use_id: 'tc-1',
      result: 'Error: permission denied',
      duration_ms: 15,
      is_error: true,
    })
    expect(msg.segments?.[1].toolCall?.status).toBe('error')
    expect(msg.segments?.[1].is_error).toBe(true)
  })

  it('keeps tool_call_started monotonically queued until stage 0 or tool_exec_started fires', () => {
    let msg: Message = { id: 1, role: 'assistant', content: '', isStreaming: true, segments: [] }
    // LLM streaming args phase -> calm queued placeholder (never flips calling -> queued -> calling)
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call_started',
      name: 'grep',
      tool_use_id: 'tc-stream-1',
    })
    expect(msg.segments?.[0].toolCall?.status).toBe('queued')

    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      name: 'grep',
      input: { pattern: 'foo' },
      tool_use_id: 'tc-stream-1',
      concurrency_class: 'read',
      stage_index: 1,
      stage_mode: 'parallel',
      stage_size: 2,
    })
    expect(msg.segments?.[0].toolCall?.status).toBe('queued')

    msg = applyStreamEventToMessage(msg, {
      type: 'tool_exec_started',
      name: 'grep',
      tool_use_id: 'tc-stream-1',
      stage_index: 1,
      stage_mode: 'parallel',
    })
    expect(msg.segments?.[0].toolCall?.status).toBe('calling')
  })

  it('commits tool_call input, scheduling meta, and live archived todo_write batch after tool_call_started', () => {
    let msg: Message = { id: 42, role: 'assistant', content: '', isStreaming: true, segments: [] }
    // 1. LLM starts streaming tool_call_started (empty args placeholder)
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call_started',
      name: 'todo_write',
      tool_use_id: 'tw-1',
      concurrency_class: 'write',
    })
    expect(msg.segments?.[0].arguments).toEqual({})

    // 2. Full tool_call arrives with todos + scheduling metadata -> MUST commit onto updated.segments!
    const todosInput = {
      todos: [
        { id: '1', title: '核对日志', status: 'completed' },
        { id: '2', title: '排查超时', status: 'completed' },
        { id: '3', title: '整理结论', status: 'completed' },
      ],
    }
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_call',
      name: 'todo_write',
      input: todosInput,
      tool_use_id: 'tw-1',
      concurrency_class: 'write',
      stage_index: 1,
      stage_mode: 'sequential',
      stage_size: 1,
    })
    expect(msg.segments?.[0].arguments).toEqual(todosInput)
    expect(msg.segments?.[0].input).toEqual(todosInput)
    expect(msg.segments?.[0].stage_index).toBe(1)
    expect(msg.segments?.[0].stage_mode).toBe('sequential')

    // 3. tool_result arrives while message is STILL streaming -> archived badge MUST derive immediately!
    msg = applyStreamEventToMessage(msg, {
      type: 'tool_result',
      name: 'todo_write',
      tool_use_id: 'tw-1',
      result: JSON.stringify({ success: true, todos: todosInput.todos }),
      duration_ms: 6,
      is_error: false,
    })
    const batches = deriveArchivedTaskBatches([msg]).get('42')
    expect(batches).toHaveLength(1)
    expect(batches?.[0].completedCount).toBe(3)
    expect(batches?.[0].totalCount).toBe(3)
    expect(batches?.[0].closingSegmentIndex).toBe(0)
  })

  it('bases auto-collapse hold window (700ms) on completedAt rather than firstSeenAt', () => {
    const seg: ContentSegment = {
      id: 0,
      type: 'tool_call',
      tool_name: 'grep',
      firstSeenAt: 1000,
      completedAt: 4000, // tool ran for 3 seconds
    }
    // 600ms after completion -> MUST still hold open so checkmark afterimage is clearly visible
    expect(isToolCallBlockingAutoCollapse(seg, true, 4600)).toBe(true)
    // 750ms after completion -> window expired, ready for crisp unified collapse
    expect(isToolCallBlockingAutoCollapse(seg, true, 4750)).toBe(false)
    // Historical segment without live timestamps -> never blocks
    expect(isToolCallBlockingAutoCollapse({ id: 1, type: 'tool_call', tool_name: 'grep' }, true, 9999)).toBe(false)
  })
})

describe('RuntimeChainSegments upgraded group presentation', () => {
  it('renders mixed serial-housekeeping + parallel batch with rail, metrics, wall time, and error badge', () => {
    const segments: ContentSegment[] = [
      {
        id: 0,
        type: 'tool_call',
        tool_name: 'todo_write',
        tool_use_id: 't0',
        arguments: { todos: [{ title: '定位狼人杀存档', status: 'in_progress' }] },
        concurrency_class: 'write',
        stage_index: 0,
        stage_mode: 'sequential',
        stage_size: 1,
      },
      {
        id: 1,
        type: 'tool_call',
        tool_name: 'tool_search',
        tool_use_id: 't1',
        arguments: { query: 'select:fast_context_search,mcp__codegraph__codegraph_search' },
        concurrency_class: 'read',
        stage_index: 1,
        stage_mode: 'parallel',
        stage_size: 3,
      },
      {
        id: 2,
        type: 'tool_call',
        tool_name: 'grep',
        tool_use_id: 't2',
        arguments: { pattern: 'werewolf', path: './_docs\\Collab' },
        concurrency_class: 'read',
        stage_index: 1,
        stage_mode: 'parallel',
        stage_size: 3,
      },
      {
        id: 3,
        type: 'tool_call',
        tool_name: 'recall_memory',
        tool_use_id: 't3',
        arguments: { query: '狼人杀存档' },
        concurrency_class: 'read',
        stage_index: 1,
        stage_mode: 'parallel',
        stage_size: 3,
      },
      { id: 4, type: 'tool_result', tool_use_id: 't0', content: '{"success":true}', duration_ms: 2, is_error: false },
      { id: 5, type: 'tool_result', tool_use_id: 't1', content: '{"matched_count":2,"activated":["a","b"]}', duration_ms: 4, is_error: false },
      { id: 6, type: 'tool_result', tool_use_id: 't2', content: '[{"file":"a.md"},{"file":"b.md"}]', duration_ms: 45, is_error: false },
      { id: 7, type: 'tool_result', tool_use_id: 't3', content: 'Error: embedding offline', duration_ms: 600, is_error: true },
      { id: 8, type: 'text', content: '复盘完成' },
    ]

    const host = renderNode(
      <RuntimeChainSegments
        segments={segments}
        variant="chat"
        messageId={99}
        streaming={false}
        expandedToolCalls={new Set(['99-tg-0'])}
      />,
    )

    const text = host.textContent || ''
    // No scary "串行写入" for todo_write
    expect(text).not.toContain('串行写入')
    expect(text).toContain('前置步骤')
    expect(text).toContain('并行执行')
    expect(text).toContain('3 项')
    // Wall clock = 2 + max(4, 45, 600) = 602ms
    expect(text).toContain('4 个工具 · 602ms')
    // Error pill in header and error row styling
    expect(text).toContain('1 项失败')
    expect(host.querySelectorAll('.chain-tool.is-error')).toHaveLength(1)
    expect(host.querySelectorAll('.chain-tool-stage-block.is-parallel')).toHaveLength(1)
    // Metrics and cleaned summaries
    expect(text).toContain('已载入 2 个')
    expect(text).toContain('2 处 · 45ms')
    expect(text).toContain('加载 fast_context_search, codegraph/codegraph_search')
    expect(text).toContain('docs/Collab')
  })

  it('renders pure parallel batch with header badge and single parallel rail without extra stage eyebrow', () => {
    const segments: ContentSegment[] = [
      { id: 0, type: 'tool_call', tool_name: 'read_file', tool_use_id: 'r0', arguments: { path: 'a.ts' }, concurrency_class: 'read', stage_index: 0, stage_mode: 'parallel', stage_size: 2 },
      { id: 1, type: 'tool_call', tool_name: 'read_file', tool_use_id: 'r1', arguments: { path: 'b.ts' }, concurrency_class: 'read', stage_index: 0, stage_mode: 'parallel', stage_size: 2 },
      { id: 2, type: 'tool_result', tool_use_id: 'r0', content: '{"total_lines":120}', duration_ms: 12 },
      { id: 3, type: 'tool_result', tool_use_id: 'r1', content: '{"total_lines":80}', duration_ms: 25 },
      { id: 4, type: 'text', content: 'done' },
    ]

    const host = renderNode(
      <RuntimeChainSegments
        segments={segments}
        variant="chat"
        messageId={101}
        streaming={false}
        expandedToolCalls={new Set(['101-tg-0'])}
      />,
    )

    expect(host.querySelector('.chain-tool-group-mode.is-parallel')?.textContent).toBe('并行')
    expect(host.querySelectorAll('.chain-tool-stage-eyebrow')).toHaveLength(0)
    expect(host.querySelectorAll('.chain-tool-stage-block.is-parallel.is-single-stage')).toHaveLength(1)
    expect(host.textContent).toContain('2 个工具 · 25ms')
  })
})
