// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { ContentSegment } from '../api/chat'
import ArchivedTasksBadge, {
  deriveArchivedTaskBatches,
  isSameArchivedTaskBatch,
} from './ArchivedTasksBadge'
import { RuntimeChainSegments } from './runtimeBlocks'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
let root: Root | null = null

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
  }
  host?.remove()
  host = null
  root = null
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
    const batch = map.get('2')!
    expect(batch.completedCount).toBe(2)
    expect(batch.totalCount).toBe(2)
    expect(batch.tasks.map((t) => t.title)).toEqual(['步骤一', '步骤二'])
    expect(isSameArchivedTaskBatch(batch, deriveArchivedTaskBatches(items).get('2'))).toBe(true)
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
    const batch = map.get('12')!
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
    const batch = map.get('21')!
    expect(batch.completedCount).toBe(1)
    expect(batch.totalCount).toBe(2)
    expect(batch.hasFailed).toBe(true)
    expect(batch.tasks.map((t) => t.title)).toEqual(['新任务 A', '新任务 B'])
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
    ]).get('50')!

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
    const batch = deriveArchivedTaskBatches([{ role: 'assistant', id: 60, segments }]).get('60')!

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
          archivedTaskBatch={batch}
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

    const batch = deriveArchivedTaskBatches([{ role: 'assistant', id: 70, segments }]).get('70')!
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
          streaming={false}
          renderMarkdown={(t) => `<p>${t}</p>`}
          archivedTaskBatch={batch}
        />,
      )
    })

    const children = Array.from(host.children)
    const archiveIdx = children.findIndex((el) => el.classList.contains('archived-tasks-wrap'))
    const summaryIdx = children.findIndex((el) => el.textContent?.includes('全部安装完成'))
    expect(archiveIdx).toBeGreaterThan(-1)
    expect(summaryIdx).toBe(archiveIdx + 1)
  })
})
