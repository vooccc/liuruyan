// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTasksStore, type Task } from '../stores/tasksStore'

vi.mock('../hooks/useSessionTasks', () => ({
  useSessionTasks: (sid: string) => {
    const tasks = useTasksStore((s) => s.tasksBySession[sid] ?? [])
    return { tasks, refresh: vi.fn() }
  },
}))

import InlineTasksPanel, {
  AUTO_COLLAPSE_THRESHOLD,
  formatTaskElapsed,
  getTaskElapsedLabel,
  sortTasksDeterministically,
} from './InlineTasksPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
let root: Root | null = null

function renderPanel(sid: string) {
  if (!host) {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  }
  act(() => {
    root!.render(<InlineTasksPanel sid={sid} />)
  })
  return host
}

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'title' | 'status'>): Task {
  return {
    description: '',
    created_at: 1_700_000_000,
    started_at: null,
    updated_at: 1_700_000_010,
    ...overrides,
  }
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, tasks: [] }),
    })),
  )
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
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('InlineTasksPanel helpers', () => {
  it('formats elapsed durations cleanly and hides sub-second noise', () => {
    expect(formatTaskElapsed(500)).toBe('')
    expect(formatTaskElapsed(12_400)).toBe('12s')
    expect(formatTaskElapsed(60_000)).toBe('1m')
    expect(formatTaskElapsed(74_000)).toBe('1m 14s')
    expect(formatTaskElapsed(3_660_000)).toBe('1h 1m')
  })

  it('normalizes Python time.time() unix seconds for completed & running tasks', () => {
    const completed = makeTask({
      id: '1',
      title: '完成接线',
      status: 'completed',
      started_at: 1_700_000_100,
      updated_at: 1_700_000_114,
    })
    expect(getTaskElapsedLabel(completed, 1_700_000_200_000)).toBe('14s')

    const running = makeTask({
      id: '2',
      title: '执行测试',
      status: 'in_progress',
      started_at: 1_700_000_100,
      updated_at: 1_700_000_100,
    })
    expect(getTaskElapsedLabel(running, 1_700_000_112_000)).toBe('12s')
  })

  it('preserves strict creation order with numeric id tie-breaker even when started out-of-order or created in same tick', () => {
    // 模拟后端 list_tasks 倒序返回 + Windows 同毫秒 created_at + 后创建项先开工
    const raw: Task[] = [
      makeTask({ id: '1017', title: '07', status: 'completed', created_at: 1000, started_at: 1005, updated_at: 1009 }),
      makeTask({ id: '1016', title: '06', status: 'completed', created_at: 1000, started_at: 1005, updated_at: 1009 }),
      makeTask({ id: '1015', title: '05', status: 'in_progress', created_at: 1000, started_at: 1001, updated_at: 1001 }),
      makeTask({ id: '1014', title: '04', status: 'in_progress', created_at: 1000, started_at: 1001, updated_at: 1001 }),
      makeTask({ id: '1013', title: '03', status: 'pending', created_at: 1000 }),
      makeTask({ id: '1012', title: '02', status: 'pending', created_at: 1000 }),
      makeTask({ id: '1011', title: '01', status: 'pending', created_at: 1000 }),
    ]

    const sorted = sortTasksDeterministically(raw)
    expect(sorted.map((t) => t.title)).toEqual(['01', '02', '03', '04', '05', '06', '07'])
  })

  it('respects explicit position ordering and groups multi-role tasks without interleaving', () => {
    const raw: Task[] = [
      makeTask({ id: '20', title: '风浪-2', status: 'pending', agent_id: 'fenglang', owner: 'fenglang', position: 1, created_at: 1000 }),
      makeTask({ id: '30', title: '克劳德-1', status: 'in_progress', agent_id: 'kelaode', owner: 'kelaode', position: 0, created_at: 1005 }),
      makeTask({ id: '21', title: '风浪-1（重排到前）', status: 'in_progress', agent_id: 'fenglang', owner: 'fenglang', position: 0, created_at: 1010 }),
      makeTask({ id: '31', title: '克劳德-2', status: 'pending', agent_id: 'kelaode', owner: 'kelaode', position: 1, created_at: 1006 }),
    ]

    const sorted = sortTasksDeterministically(raw)
    expect(sorted.map((t) => t.title)).toEqual([
      '风浪-1（重排到前）',
      '风浪-2',
      '克劳德-1',
      '克劳德-2',
    ])

    // 多角色场景在面板中展示 @owner 归属标
    useTasksStore.getState().setTasks('sid-multi', raw)
    const el = renderPanel('sid-multi')
    expect(el.textContent).toContain('@fenglang')
    expect(el.textContent).toContain('@kelaode')
  })
})

describe('InlineTasksPanel lightweight docked tray', () => {
  it('auto-collapses when task count reaches threshold, displays concurrent +N badge, and allows explicit expand', () => {
    const tasks: Task[] = [
      makeTask({ id: '1011', title: '压力测试 01', status: 'pending', created_at: 1000 }),
      makeTask({ id: '1012', title: '压力测试 02', status: 'pending', created_at: 1000 }),
      makeTask({ id: '1013', title: '压力测试 03', status: 'pending', created_at: 1000 }),
      makeTask({
        id: '1014',
        title: '压力测试 04',
        description:
          '编写 backend/tests_core/test_voice_transcription.py 单测，运行 pytest、tsc 与 vitest',
        status: 'in_progress',
        created_at: 1000,
        started_at: 1010,
        updated_at: 1010,
      }),
      makeTask({
        id: '1015',
        title: '压力测试 05',
        status: 'in_progress',
        created_at: 1000,
        started_at: 1010,
        updated_at: 1010,
      }),
      makeTask({ id: '1016', title: '压力测试 06', status: 'completed', created_at: 1000, started_at: 1020, updated_at: 1024 }),
      makeTask({ id: '1017', title: '压力测试 07', status: 'completed', created_at: 1000, started_at: 1020, updated_at: 1024 }),
    ]
    expect(tasks.length).toBeGreaterThanOrEqual(AUTO_COLLAPSE_THRESHOLD)
    useTasksStore.getState().setTasks('sid-auto', tasks)

    const el = renderPanel('sid-auto')
    const headerBtn = el.querySelector('.inline-tasks-header') as HTMLButtonElement
    // ≥ 4 条默认折叠为单行活态条
    expect(headerBtn.getAttribute('aria-expanded')).toBe('false')
    expect(el.querySelector('.inline-tasks-header-active')?.textContent).toBe('压力测试 04')
    expect(el.querySelector('.inline-tasks-header-more')?.textContent).toBe('+1')
    expect(el.querySelector('.inline-tasks-counter')?.textContent?.trim()).toBe('2 / 7')

    // 点击一次即展开（不会因 undefined 取反卡在折叠态）
    act(() => {
      headerBtn.click()
    })
    expect(headerBtn.getAttribute('aria-expanded')).toBe('true')

    const titles = Array.from(el.querySelectorAll('.inline-tasks-title')).map((n) => n.textContent)
    expect(titles).toEqual([
      '压力测试 01',
      '压力测试 02',
      '压力测试 03',
      '压力测试 04',
      '压力测试 05',
      '压力测试 06',
      '压力测试 07',
    ])

    const codePills = Array.from(el.querySelectorAll('.inline-tasks-code')).map((n) => n.textContent)
    expect(codePills).toEqual([
      'backend/tests_core/test_voice_transcription.py',
      'pytest',
      'tsc',
      'vitest',
    ])
  })

  it('keeps 1-5 tasks (including a 4-step plan) expanded by default and isolates manual collapse per session', () => {
    const tasksA: Task[] = [
      makeTask({ id: '1', title: '步骤一', status: 'completed', created_at: 100, started_at: 100, updated_at: 110 }),
      makeTask({ id: '2', title: '步骤二', status: 'completed', created_at: 101, started_at: 110, updated_at: 115 }),
      makeTask({ id: '3', title: '步骤三', status: 'in_progress', created_at: 102, started_at: 116, updated_at: 116 }),
      makeTask({ id: '4', title: '步骤四', status: 'pending', created_at: 103 }),
    ]
    const tasksB: Task[] = [
      makeTask({ id: '5', title: '另一会话步骤', status: 'in_progress', created_at: 200, started_at: 200, updated_at: 200 }),
    ]
    useTasksStore.getState().setTasks('sid-1', tasksA)
    useTasksStore.getState().setTasks('sid-2', tasksB)

    const el = renderPanel('sid-1')
    const headerBtn = el.querySelector('.inline-tasks-header') as HTMLButtonElement
    // 4 个步骤默认展开
    expect(headerBtn.getAttribute('aria-expanded')).toBe('true')

    act(() => {
      headerBtn.click()
    })
    expect(headerBtn.getAttribute('aria-expanded')).toBe('false')
    expect(el.querySelector('.inline-tasks-header-active')?.textContent).toBe('步骤三')

    // 切到 sid-2 保持独立默认展开
    renderPanel('sid-2')
    expect(
      (el.querySelector('.inline-tasks-header') as HTMLButtonElement).getAttribute('aria-expanded'),
    ).toBe('true')

    // 切回 sid-1 依然保持手动折叠
    renderPanel('sid-1')
    expect(
      (el.querySelector('.inline-tasks-header') as HTMLButtonElement).getAttribute('aria-expanded'),
    ).toBe('false')
  })

  it('transitions cleanly through confirm -> morphing pill -> gone, publishes dock handoff, and preserves flying handoff on empty refetch', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-14T00:00:00Z'))

    useTasksStore.getState().setTasks('sid-life', [
      makeTask({ id: '1', title: 'A', status: 'pending', created_at: 10 }),
      makeTask({ id: '2', title: 'B', status: 'pending', created_at: 20 }),
    ])
    useTasksStore.getState().setCollapsed('sid-life', true)

    const el = renderPanel('sid-life')
    expect(el.querySelector('.inline-tasks-panel.is-collapsed')).not.toBeNull()

    act(() => {
      useTasksStore.getState().setTasks('sid-life', [
        makeTask({ id: '1', title: 'A', status: 'completed', created_at: 10, started_at: 10, updated_at: 15 }),
        makeTask({ id: '2', title: 'B', status: 'completed', created_at: 20, started_at: 15, updated_at: 22 }),
      ])
    })
    expect(el.querySelector('.inline-tasks-panel--confirm')).not.toBeNull()
    expect(useTasksStore.getState().dockHandoff['sid-life']?.stage).toBe('morphing')

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(el.querySelector('.inline-tasks-morph-pill')?.textContent?.trim()).toBe('2/2 步骤')
    expect(useTasksStore.getState().dockHandoff['sid-life']?.stage).toBe('morphing')

    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(el.querySelector('.inline-tasks-panel')).toBeNull()
    expect(el.querySelector('.inline-tasks-morph-pill')).toBeNull()
    expect(useTasksStore.getState().collapsedBySession['sid-life']).toBeUndefined()
    expect(useTasksStore.getState().dockHandoff['sid-life']?.stage).toBe('flying')

    // 模拟 DELETE /tasks/ended 后服务端推回空列表：不应误杀正在飞行的交接态
    act(() => {
      useTasksStore.getState().setTasks('sid-life', [])
    })
    expect(useTasksStore.getState().dockHandoff['sid-life']?.stage).toBe('flying')

    // 一旦开启全新未完成批次：清空旧交接态
    act(() => {
      useTasksStore.getState().setTasks('sid-life', [
        makeTask({ id: '3', title: 'C', status: 'in_progress', created_at: 30 }),
      ])
    })
    expect(useTasksStore.getState().dockHandoff['sid-life']).toBeUndefined()
  })
})
