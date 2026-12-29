// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContentSegment } from '../api/chat'
import { useTasksStore } from '../stores/tasksStore'
import ArchivedTasksBadge, {
  deriveArchivedTaskBatches,
  isSameArchivedTaskBatch,
  isSameArchivedTaskBatches,
} from './ArchivedTasksBadge'
import { RuntimeChainSegments } from './runtimeBlocks'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
let root: Root | null = null

beforeEach(() => {
  useTasksStore.setState({
    tasksBySession: {},
    lastFetchAt: {},
    allDoneAt: {},
    collapsedBySession: {},
    dockHandoff: {},
    accessOrder: [],
  })
})

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
  }
  host?.remove()
  host = null
  root = null
  document.querySelectorAll('.archived-tasks-flight-ghost').forEach((n) => n.remove())
  vi.useRealTimers()
  vi.restoreAllMocks()
})

let segSeq = 1

function taskCreateSegments(
  callId: string,
  task: { id: string; title: string; created_at: number; status?: string },
): ContentSegment[] {
  return [
    {
      id: segSeq++,
      type: 'tool_call',
      tool_use_id: callId,
      tool_name: 'task_create',
      arguments: { title: task.title },
    },
    {
      id: segSeq++,
      type: 'tool_result',
      tool_use_id: callId,
      result: JSON.stringify({
        success: true,
        task_id: task.id,
        task: {
          id: task.id,
          title: task.title,
          description: '',
          status: task.status ?? 'pending',
          created_at: task.created_at,
          started_at: null,
          updated_at: task.created_at,
        },
      }),
    },
  ]
}

function taskUpdateSegments(
  callId: string,
  task: {
    id: string
    title: string
    status: string
    created_at: number
    started_at?: number | null
    updated_at: number
  },
): ContentSegment[] {
  return [
    {
      id: segSeq++,
      type: 'tool_call',
      tool_use_id: callId,
      tool_name: 'task_update',
      arguments: { task_id: task.id, status: task.status },
    },
    {
      id: segSeq++,
      type: 'tool_result',
      tool_use_id: callId,
      result: JSON.stringify({
        success: true,
        task: {
          id: task.id,
          title: task.title,
          description: '',
          status: task.status,
          created_at: task.created_at,
          started_at: task.started_at ?? null,
          updated_at: task.updated_at,
        },
      }),
    },
  ]
}

describe('deriveArchivedTaskBatches', () => {
  it('captures a single-turn completed batch in deterministic creation + numeric id order', () => {
    const items = [
      { role: 'user', id: 1, segments: [{ id: segSeq++, type: 'text' as const, content: '帮我改造' }] },
      {
        role: 'assistant',
        id: 2,
        segments: [
          ...taskCreateSegments('c1', { id: '101', title: '步骤一', created_at: 1000 }),
          ...taskCreateSegments('c2', { id: '102', title: '步骤二', created_at: 1000 }),
          ...taskUpdateSegments('u2', {
            id: '102',
            title: '步骤二',
            status: 'completed',
            created_at: 1000,
            started_at: 1001,
            updated_at: 1009,
          }),
          ...taskUpdateSegments('u1', {
            id: '101',
            title: '步骤一',
            status: 'completed',
            created_at: 1000,
            started_at: 1002,
            updated_at: 1016,
          }),
        ],
      },
    ]

    const map = deriveArchivedTaskBatches(items)
    expect(map.size).toBe(1)
    const batches = map.get('2')!
    expect(batches).toHaveLength(1)
    const batch = batches[0]
    expect(batch.completedCount).toBe(2)
    expect(batch.totalCount).toBe(2)
    expect(batch.tasks.map((t) => t.title)).toEqual(['步骤一', '步骤二'])
    expect(isSameArchivedTaskBatch(batch, deriveArchivedTaskBatches(items).get('2')?.[0])).toBe(true)
    expect(isSameArchivedTaskBatches(batches, deriveArchivedTaskBatches(items).get('2'))).toBe(true)
  })

  it('attaches multi-turn task batches ONLY to the closing assistant message', () => {
    const items = [
      {
        role: 'assistant',
        id: 10,
        segments: [
          ...taskCreateSegments('c1', { id: '201', title: '先建模块', created_at: 1000 }),
          ...taskCreateSegments('c2', { id: '202', title: '再跑单测', created_at: 1001 }),
          ...taskUpdateSegments('u1', {
            id: '201',
            title: '先建模块',
            status: 'completed',
            created_at: 1000,
            started_at: 1002,
            updated_at: 1010,
          }),
        ],
      },
      { role: 'user', id: 11, segments: [{ id: segSeq++, type: 'text' as const, content: '继续' }] },
      {
        role: 'assistant',
        id: 12,
        segments: [
          ...taskUpdateSegments('u2', {
            id: '202',
            title: '再跑单测',
            status: 'completed',
            created_at: 1001,
            started_at: 1020,
            updated_at: 1032,
          }),
        ],
      },
    ]

    const map = deriveArchivedTaskBatches(items)
    expect(map.has('10')).toBe(false)
    const batch = map.get('12')![0]
    expect(batch.completedCount).toBe(2)
    expect(batch.totalCount).toBe(2)
    expect(batch.tasks.map((t) => t.title)).toEqual(['先建模块', '再跑单测'])
  })

  it('does not archive an incomplete batch and isolates later self-contained batches after abandoned tasks', () => {
    const items = [
      {
        role: 'assistant',
        id: 20,
        segments: [
          ...taskCreateSegments('c1', { id: '301', title: '遗留未完任务', created_at: 1000 }),
        ],
      },
      {
        role: 'assistant',
        id: 21,
        segments: [
          ...taskCreateSegments('c2', { id: '302', title: '新任务 A', created_at: 4000 }),
          ...taskCreateSegments('c3', { id: '303', title: '新任务 B', created_at: 4001 }),
          ...taskUpdateSegments('u2', {
            id: '302',
            title: '新任务 A',
            status: 'completed',
            created_at: 4000,
            started_at: 4002,
            updated_at: 4010,
          }),
          ...taskUpdateSegments('u3', {
            id: '303',
            title: '新任务 B',
            status: 'failed',
            created_at: 4001,
            started_at: 4011,
            updated_at: 4018,
          }),
        ],
      },
    ]

    const map = deriveArchivedTaskBatches(items)
    expect(map.has('20')).toBe(false)
    const batch = map.get('21')![0]
    expect(batch.completedCount).toBe(1)
    expect(batch.totalCount).toBe(2)
    expect(batch.hasFailed).toBe(true)
    expect(batch.tasks.map((t) => t.title)).toEqual(['新任务 A', '新任务 B'])
  })

  it('locks each completed todo_write batch immediately at its closing segment even while streaming and supports multiple batches in one turn', () => {
    const batch1Calling: ContentSegment[] = [
      { id: segSeq++, type: 'text', content: '第一批开始：' },
      {
        id: segSeq++,
        type: 'tool_call',
        tool_use_id: 'tw-a1',
        tool_name: 'todo_write',
        arguments: {
          todos: [
            { title: '步骤 A1', status: 'completed' },
            { title: '步骤 A2', status: 'completed' },
          ],
        },
        toolCall: { name: 'todo_write', input: {}, status: 'calling' },
      },
    ]

    // 流式中工具尚未返回 tool_result 时，不提前锁死
    expect(
      deriveArchivedTaskBatches([
        { role: 'assistant', id: 30, isStreaming: true, segments: batch1Calling },
      ]).has('30'),
    ).toBe(false)

    // tool_result 到达瞬间（整条消息仍在 streaming！）立刻锁死第一批在 segIdx = 1
    const batch1Done: ContentSegment[] = [
      { ...batch1Calling[0] },
      { ...batch1Calling[1], toolCall: { name: 'todo_write', input: {}, status: 'done' } },
      {
        id: segSeq++,
        type: 'tool_result',
        tool_use_id: 'tw-a1',
        result: JSON.stringify({
          success: true,
          todos: [
            { id: '901', title: '步骤 A1', status: 'completed', position: 0, created_at: 1000, started_at: 1000, updated_at: 1004 },
            { id: '902', title: '步骤 A2', status: 'completed', position: 1, created_at: 1000, started_at: 1004, updated_at: 1009 },
          ],
        }),
      },
    ]
    const afterFirst = deriveArchivedTaskBatches([
      { role: 'assistant', id: 30, isStreaming: true, segments: batch1Done },
    ]).get('30')!
    expect(afterFirst).toHaveLength(1)
    expect(afterFirst[0].closingSegmentIndex).toBe(1)
    expect(afterFirst[0].tasks.map((t) => t.title)).toEqual(['步骤 A1', '步骤 A2'])

    // 同轮随后新起第二批（未完成）时，第一批稳如泰山不会消失或跳动
    const batch2Started: ContentSegment[] = [
      ...batch1Done,
      { id: segSeq++, type: 'text', content: '接下来做第二批复核：' },
      {
        id: segSeq++,
        type: 'tool_call',
        tool_use_id: 'tw-b1',
        tool_name: 'todo_write',
        arguments: {
          todos: [{ title: '复核 B1', status: 'in_progress' }],
        },
        toolCall: { name: 'todo_write', input: {}, status: 'done' },
      },
      {
        id: segSeq++,
        type: 'tool_result',
        tool_use_id: 'tw-b1',
        result: JSON.stringify({
          success: true,
          todos: [
            { id: '903', title: '复核 B1', status: 'in_progress', position: 0, created_at: 1020, started_at: 1020, updated_at: 1020 },
          ],
        }),
      },
    ]
    const whileSecondRuns = deriveArchivedTaskBatches([
      { role: 'assistant', id: 30, isStreaming: true, segments: batch2Started },
    ]).get('30')!
    expect(whileSecondRuns).toHaveLength(1)
    expect(whileSecondRuns[0].closingSegmentIndex).toBe(1)

    // 第二批收尾后，两个批次分别锚定在 segIdx = 1 与 segIdx = 6
    const batch2Done: ContentSegment[] = [
      ...batch2Started,
      {
        id: segSeq++,
        type: 'tool_call',
        tool_use_id: 'tw-b2',
        tool_name: 'todo_write',
        arguments: {
          todos: [{ title: '复核 B1', status: 'completed' }],
        },
        toolCall: { name: 'todo_write', input: {}, status: 'done' },
      },
      {
        id: segSeq++,
        type: 'tool_result',
        tool_use_id: 'tw-b2',
        result: JSON.stringify({
          success: true,
          todos: [
            { id: '903', title: '复核 B1', status: 'completed', position: 0, created_at: 1020, started_at: 1020, updated_at: 1028 },
          ],
        }),
      },
      { id: segSeq++, type: 'text', content: '全部完成。' },
    ]
    const afterBoth = deriveArchivedTaskBatches([
      { role: 'assistant', id: 30, isStreaming: true, segments: batch2Done },
    ]).get('30')!
    expect(afterBoth).toHaveLength(2)
    expect(afterBoth[0].closingSegmentIndex).toBe(1)
    expect(afterBoth[1].closingSegmentIndex).toBe(6)
    expect(afterBoth[1].tasks.map((t) => t.title)).toEqual(['复核 B1'])
  })
})

describe('ArchivedTasksBadge UI', () => {
  it('renders collapsed pill by default and unfolds clean checklist card on click', () => {
    const batch = deriveArchivedTaskBatches([
      {
        role: 'assistant',
        id: 50,
        segments: [
          ...taskCreateSegments('c1', { id: '501', title: 'Add per-session collapse state', created_at: 1000 }),
          ...taskCreateSegments('c2', { id: '502', title: 'Implement Option B tray', created_at: 1001 }),
          ...taskUpdateSegments('u1', {
            id: '501',
            title: 'Add per-session collapse state',
            status: 'completed',
            created_at: 1000,
            started_at: 1000,
            updated_at: 1008,
          }),
          ...taskUpdateSegments('u2', {
            id: '502',
            title: 'Implement Option B tray',
            status: 'completed',
            created_at: 1001,
            started_at: 1009,
            updated_at: 1021,
          }),
        ],
      },
    ]).get('50')![0]

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root!.render(<ArchivedTasksBadge batch={batch} />)
    })

    const pill = host.querySelector('.archived-tasks-pill') as HTMLButtonElement
    expect(pill.getAttribute('aria-expanded')).toBe('false')
    expect(pill.textContent?.trim()).toBe('2/2 步骤')
    expect(host.querySelector('.archived-tasks-collapse.is-open')).toBeNull()

    act(() => {
      pill.click()
    })
    expect(pill.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.archived-tasks-collapse.is-open')).not.toBeNull()

    const rows = host.querySelectorAll('.archived-tasks-row')
    expect(rows.length).toBe(2)
    expect(rows[0].querySelector('.archived-tasks-row-title')?.textContent).toBe(
      'Add per-session collapse state',
    )
    expect(rows[0].querySelector('.archived-tasks-row-elapsed')?.textContent).toBe('8s')
    expect(rows[1].querySelector('.archived-tasks-row-elapsed')?.textContent).toBe('12s')
  })

  it('mounts right after the closing task tool call and before the closing summary prose', () => {
    const segments: ContentSegment[] = [
      { id: segSeq++, type: 'text', content: '先建 2 个步骤：' },
      ...taskCreateSegments('c1', { id: '601', title: '步骤 1', created_at: 1000 }),
      ...taskCreateSegments('c2', { id: '602', title: '步骤 2', created_at: 1001 }),
      { id: segSeq++, type: 'text', content: '开始推进并完成：' },
      ...taskUpdateSegments('u1', {
        id: '601',
        title: '步骤 1',
        status: 'completed',
        created_at: 1000,
        started_at: 1002,
        updated_at: 1006,
      }),
      ...taskUpdateSegments('u2', {
        id: '602',
        title: '步骤 2',
        status: 'completed',
        created_at: 1001,
        started_at: 1007,
        updated_at: 1012,
      }),
      { id: segSeq++, type: 'text', content: '全部步骤已收尾完毕。' },
    ]
    const batches = deriveArchivedTaskBatches([{ role: 'assistant', id: 60, segments }]).get('60')!

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root!.render(
        <RuntimeChainSegments
          segments={segments}
          variant="chat"
          messageId={60}
          streaming={false}
          renderMarkdown={(t) => `<p>${t}</p>`}
          archivedTaskBatches={batches}
        />,
      )
    })

    const children = Array.from(host.children)
    const archiveIdx = children.findIndex((el) => el.classList.contains('archived-tasks-wrap'))
    const introIdx = children.findIndex((el) => el.textContent?.includes('先建 2 个步骤'))
    const summaryIdx = children.findIndex((el) => el.textContent?.includes('全部步骤已收尾完毕'))

    expect(archiveIdx).toBeGreaterThan(introIdx)
    expect(archiveIdx).toBeLessThan(summaryIdx)
    // 紧邻收尾总结之前
    expect(summaryIdx).toBe(archiveIdx + 1)
  })

  it('replays todo_write single-call plans and anchors badge after the closing todo_write call', () => {
    const segments: ContentSegment[] = [
      { id: segSeq++, type: 'text', content: '开始执行计划：' },
      {
        id: segSeq++,
        type: 'tool_call',
        tool_use_id: 'tw1',
        tool_name: 'todo_write',
        arguments: {
          todos: [
            { title: '安装 pnpm', status: 'in_progress' },
            { title: '安装依赖', status: 'pending' },
          ],
        },
      },
      {
        id: segSeq++,
        type: 'tool_result',
        tool_use_id: 'tw1',
        result: JSON.stringify({
          success: true,
          summary: { total: 2, pending: 1, in_progress: 1, completed: 0, failed: 0 },
          todos: [
            { id: '701', title: '安装 pnpm', status: 'in_progress', position: 0, created_at: 2000, started_at: 2000, updated_at: 2000 },
            { id: '702', title: '安装依赖', status: 'pending', position: 1, created_at: 2000, started_at: null, updated_at: 2000 },
          ],
        }),
      },
      {
        id: segSeq++,
        type: 'tool_call',
        tool_use_id: 'tw2',
        tool_name: 'todo_write',
        arguments: {
          todos: [
            { title: '安装 pnpm', status: 'completed' },
            { title: '安装依赖', status: 'completed' },
          ],
        },
      },
      {
        id: segSeq++,
        type: 'tool_result',
        tool_use_id: 'tw2',
        result: JSON.stringify({
          success: true,
          summary: { total: 2, pending: 0, in_progress: 0, completed: 2, failed: 0 },
          todos: [
            { id: '701', title: '安装 pnpm', status: 'completed', position: 0, created_at: 2000, started_at: 2000, updated_at: 2008 },
            { id: '702', title: '安装依赖', status: 'completed', position: 1, created_at: 2000, started_at: 2008, updated_at: 2020 },
          ],
        }),
      },
      { id: segSeq++, type: 'text', content: '全部安装完成。' },
    ]

    const batches = deriveArchivedTaskBatches([{ role: 'assistant', id: 70, segments }]).get('70')!
    expect(batches).toHaveLength(1)
    const batch = batches[0]
    expect(batch).toBeDefined()
    expect(batch.completedCount).toBe(2)
    expect(batch.totalCount).toBe(2)
    expect(batch.tasks.map((t) => t.title)).toEqual(['安装 pnpm', '安装依赖'])

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root!.render(
        <RuntimeChainSegments
          segments={segments}
          variant="chat"
          messageId={70}
          streaming={true}
          renderMarkdown={(t) => `<p>${t}</p>`}
          archivedTaskBatches={batches}
        />,
      )
    })

    const children = Array.from(host.children)
    const archiveIdx = children.findIndex((el) => el.classList.contains('archived-tasks-wrap'))
    const summaryIdx = children.findIndex((el) => el.textContent?.includes('全部安装完成'))
    expect(archiveIdx).toBeGreaterThan(-1)
    expect(summaryIdx).toBe(archiveIdx + 1)
  })

  it('conceals live badge during tray morphing and flies a fixed FLIP ghost into the anchor when launchDockFlight fires', () => {
    const segments: ContentSegment[] = [
      {
        id: segSeq++,
        type: 'tool_call',
        tool_use_id: 'tw-fly',
        tool_name: 'todo_write',
        arguments: {
          todos: [
            { title: '分析代码', status: 'completed' },
            { title: '实现动画', status: 'completed' },
          ],
        },
      },
      {
        id: segSeq++,
        type: 'tool_result',
        tool_use_id: 'tw-fly',
        result: JSON.stringify({
          success: true,
          todos: [
            { id: '801', title: '分析代码', status: 'completed', position: 0, created_at: 3000, started_at: 3000, updated_at: 3005 },
            { id: '802', title: '实现动画', status: 'completed', position: 1, created_at: 3000, started_at: 3005, updated_at: 3011 },
          ],
        }),
      },
    ]
    const batch = deriveArchivedTaskBatches([{ role: 'assistant', id: 80, isStreaming: true, segments }]).get('80')![0]

    // 底部托盘正在确认/收缩成胶囊
    useTasksStore.getState().startDockHandoff('sid-fly', {
      id: 12345,
      batchKey: batch.dockKey,
      completedCount: 2,
      totalCount: 2,
      hasFailed: false,
    })

    // 模拟真实浏览器视口与 WAAPI
    let finishCallback: (() => void) | null = null
    const animateSpy = vi.fn(() => {
      const anim: Partial<Animation> = {
        cancel: vi.fn(),
        set onfinish(cb: ((this: Animation, ev: AnimationPlaybackEvent) => any) | null) {
          finishCallback = cb ? () => cb.call(anim as Animation, {} as AnimationPlaybackEvent) : null
        },
        set oncancel(_cb: ((this: Animation, ev: AnimationPlaybackEvent) => any) | null) {},
      }
      return anim as Animation
    })
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: animateSpy,
    })

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root!.render(
        <ArchivedTasksBadge batch={batch} sessionId="sid-fly" liveArrival={true} />,
      )
    })

    // 底部托盘 morphing 期间，正文胶囊先占坑隐身避免上下双显
    const wrap = host.querySelector('.archived-tasks-wrap') as HTMLElement
    const pill = host.querySelector('.archived-tasks-pill') as HTMLButtonElement
    expect(wrap.classList.contains('is-dock-pending')).toBe(true)

    vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue({
      left: 160,
      top: 420,
      right: 248,
      bottom: 446,
      width: 88,
      height: 26,
      x: 160,
      y: 420,
      toJSON: () => ({}),
    } as DOMRect)

    // 底部托盘收缩完毕起飞，交棒 sourceRect
    act(() => {
      useTasksStore.getState().launchDockFlight('sid-fly', {
        id: 12345,
        batchKey: batch.dockKey,
        sourceRect: { left: 160, top: 680, width: 88, height: 26 },
        completedCount: 2,
        totalCount: 2,
        hasFailed: false,
      })
    })

    const ghost = document.body.querySelector('.archived-tasks-flight-ghost')
    expect(ghost).not.toBeNull()
    expect(animateSpy).toHaveBeenCalledTimes(1)
    expect(wrap.classList.contains('is-dock-pending')).toBe(true)

    // 飞行动画落地：卸载飞行层、显形真实胶囊并点亮落锁脉冲
    act(() => {
      finishCallback?.()
    })
    expect(document.body.querySelector('.archived-tasks-flight-ghost')).toBeNull()
    expect(wrap.classList.contains('is-dock-pending')).toBe(false)
    expect(wrap.classList.contains('is-just-docked')).toBe(true)
    expect(useTasksStore.getState().dockHandoff['sid-fly']?.stage).toBe('landed')
  })

  it('skips FLIP flight and settles quietly when the target badge is scrolled outside the messages container viewport', () => {
    const segments: ContentSegment[] = [
      {
        id: segSeq++,
        type: 'tool_call',
        tool_use_id: 'tw-off',
        tool_name: 'todo_write',
        arguments: { todos: [{ title: '滚出视口测试', status: 'completed' }] },
      },
      {
        id: segSeq++,
        type: 'tool_result',
        tool_use_id: 'tw-off',
        result: JSON.stringify({
          success: true,
          todos: [
            { id: '809', title: '滚出视口测试', status: 'completed', position: 0, created_at: 3100, started_at: 3100, updated_at: 3105 },
          ],
        }),
      },
    ]
    const batch = deriveArchivedTaskBatches([{ role: 'assistant', id: 81, isStreaming: true, segments }]).get('81')![0]

    useTasksStore.getState().startDockHandoff('sid-off', {
      id: 23456,
      batchKey: batch.dockKey,
      completedCount: 1,
      totalCount: 1,
      hasFailed: false,
    })

    const animateSpy = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', {
      configurable: true,
      writable: true,
      value: animateSpy,
    })

    host = document.createElement('div')
    host.className = 'messages-container'
    document.body.appendChild(host)
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 60,
      right: 900,
      bottom: 640,
      width: 900,
      height: 580,
      x: 0,
      y: 60,
      toJSON: () => ({}),
    } as DOMRect)

    root = createRoot(host)
    act(() => {
      root!.render(
        <ArchivedTasksBadge batch={batch} sessionId="sid-off" liveArrival={true} />,
      )
    })

    const wrap = host.querySelector('.archived-tasks-wrap') as HTMLElement
    const pill = host.querySelector('.archived-tasks-pill') as HTMLButtonElement
    // 模拟用户向上翻看历史，目标胶囊在滚出底栏之外
    vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue({
      left: 160,
      top: 760,
      right: 248,
      bottom: 786,
      width: 88,
      height: 26,
      x: 160,
      y: 760,
      toJSON: () => ({}),
    } as DOMRect)

    act(() => {
      useTasksStore.getState().launchDockFlight('sid-off', {
        id: 23456,
        batchKey: batch.dockKey,
        sourceRect: { left: 160, top: 680, width: 88, height: 26 },
        completedCount: 1,
        totalCount: 1,
        hasFailed: false,
      })
    })

    expect(animateSpy).not.toHaveBeenCalled()
    expect(document.body.querySelector('.archived-tasks-flight-ghost')).toBeNull()
    expect(wrap.classList.contains('is-dock-pending')).toBe(false)
    expect(useTasksStore.getState().dockHandoff['sid-off']?.stage).toBe('landed')
  })

  it('normalizes external ACP status aliases (done / skipped) from todo_write fallback args', () => {
    const segments: ContentSegment[] = [
      {
        id: 0,
        type: 'tool_call',
        tool_use_id: 'agy-1',
        tool_name: 'todo_write',
        input: {
          steps: [
            { title: 'Extract CSS files', status: 'done' },
            { title: 'Optional lint check', status: 'skipped' },
          ],
        },
        toolCall: { name: 'todo_write', input: {}, status: 'done' },
      },
      {
        id: 1,
        type: 'tool_result',
        tool_use_id: 'agy-1',
        result: '已完成',
      },
    ]

    const map = deriveArchivedTaskBatches([{ role: 'assistant', id: 92, segments }])
    const batches = map.get('92')
    expect(batches).toHaveLength(1)
    expect(batches![0].completedCount).toBe(1)
    expect(batches![0].totalCount).toBe(2)
    expect(batches![0].tasks.map((t) => [t.title, t.status])).toEqual([
      ['Extract CSS files', 'completed'],
      ['Optional lint check', 'stale'],
    ])
  })
})
