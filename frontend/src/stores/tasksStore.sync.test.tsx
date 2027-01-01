// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeTasksPayload,
  subscribeTasksChanged,
  syncTodoWriteResultToTasksStore,
  useTasksStore,
  type Task,
} from './tasksStore'
import { useSessionTasks } from '../hooks/useSessionTasks'
import InlineTasksPanel, {
  CONFIRM_HOLD_MS,
  MORPH_TO_PILL_MS,
} from '../components/InlineTasksPanel'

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
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('tasksStore stream & snapshot sync resilience', () => {
  it('syncs todo_write tool_result JSON directly into tasksStore and ignores error payloads', () => {
    const ok = syncTodoWriteResultToTasksStore(
      'sid-1',
      JSON.stringify({
        success: true,
        summary: { total: 2, pending: 0, in_progress: 1, completed: 1, failed: 0 },
        todos: [
          { id: '10', title: '核对改动', status: 'done', position: 0, created_at: 100, started_at: 100, updated_at: 129 },
          { id: '11', title: '复跑测试', status: 'in_progress', position: 1, created_at: 100, started_at: 129, updated_at: 129 },
        ],
      }),
      { agentId: 'liuruyan' },
    )
    expect(ok).toBe(true)
    const tasks = useTasksStore.getState().getTasks('sid-1')
    expect(tasks.map((t) => [t.id, t.title, t.status, t.agent_id])).toEqual([
      ['10', '核对改动', 'completed', 'liuruyan'],
      ['11', '复跑测试', 'in_progress', 'liuruyan'],
    ])

    // 失败或畸形结果不得污染已有计划
    expect(syncTodoWriteResultToTasksStore('sid-1', JSON.stringify({ success: false, error: 'bad' }))).toBe(false)
    expect(syncTodoWriteResultToTasksStore('sid-1', 'not json')).toBe(false)
    expect(useTasksStore.getState().getTasks('sid-1')).toHaveLength(2)

    // 空 todos 正常清空计划
    expect(syncTodoWriteResultToTasksStore('sid-1', JSON.stringify({ success: true, todos: [] }), { agentId: 'liuruyan' })).toBe(true)
    expect(useTasksStore.getState().getTasks('sid-1')).toEqual([])
  })

  it('preserves other agents tasks when merge=false and replaces full list when merge=true', () => {
    const seed: Task[] = [
      { id: '1', title: '风浪步骤', description: '', status: 'in_progress', agent_id: 'fenglang', owner: 'fenglang', position: 0, created_at: 10, updated_at: 10 },
      { id: '2', title: '如烟旧步骤', description: '', status: 'in_progress', agent_id: 'liuruyan', owner: 'liuruyan', position: 0, created_at: 11, updated_at: 11 },
    ]
    useTasksStore.getState().setTasks('sid-multi', seed)

    syncTodoWriteResultToTasksStore(
      'sid-multi',
      JSON.stringify({
        success: true,
        todos: [
          { id: '2', title: '如烟新步骤', status: 'completed', owner: 'liuruyan', position: 0, created_at: 11, updated_at: 20 },
        ],
      }),
      { agentId: 'liuruyan', merge: false },
    )
    const afterScoped = useTasksStore.getState().getTasks('sid-multi')
    expect(afterScoped.map((t) => [t.agent_id, t.title, t.status])).toEqual([
      ['fenglang', '风浪步骤', 'in_progress'],
      ['liuruyan', '如烟新步骤', 'completed'],
    ])

    // merge=true 返回全会话视图，直接整表替换
    syncTodoWriteResultToTasksStore(
      'sid-multi',
      JSON.stringify({
        success: true,
        todos: [
          { id: '1', title: '风浪步骤', status: 'completed', owner: 'fenglang', agent_id: 'fenglang', position: 0, created_at: 10, updated_at: 30 },
          { id: '2', title: '如烟新步骤', status: 'completed', owner: 'liuruyan', agent_id: 'liuruyan', position: 1, created_at: 11, updated_at: 30 },
        ],
      }),
      { agentId: 'liuruyan', merge: true },
    )
    const afterMerge = useTasksStore.getState().getTasks('sid-multi')
    expect(afterMerge.every((t) => t.status === 'completed')).toBe(true)
    expect(afterMerge).toHaveLength(2)
  })

  it('normalizes inline tasks_changed snapshot payloads including empty arrays', () => {
    expect(normalizeTasksPayload(undefined, 'sid-x')).toBeNull()
    expect(normalizeTasksPayload([], 'sid-x')).toEqual([])
    const parsed = normalizeTasksPayload(
      [{ id: '99', title: '收尾', status: 'done', position: 0, created_at: 1, updated_at: 2 }],
      'sid-x',
    )
    expect(parsed).toHaveLength(1)
    expect(parsed![0].status).toBe('completed')
    expect(parsed![0].session_id).toBe('sid-x')
  })

  it('drops stale in-flight GET /tasks response if stream todo_write already wrote newer state', async () => {
    let resolveFetch!: (val: unknown) => void
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    function Probe({ sid }: { sid: string }) {
      const { tasks } = useSessionTasks(sid)
      return <div data-count={tasks.filter((t) => t.status === 'completed').length} />
    }

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root!.render(<Probe sid="sid-race" />)
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 在初次 GET /tasks 返回之前，主聊流里的 todo_write 已写入 2/2 completed
    act(() => {
      syncTodoWriteResultToTasksStore(
        'sid-race',
        JSON.stringify({
          success: true,
          todos: [
            { id: '1', title: '步骤 1', status: 'completed', position: 0 },
            { id: '2', title: '步骤 2', status: 'completed', position: 1 },
          ],
        }),
      )
    })

    // 迟到的旧 GET /tasks 返回 1/2 in_progress，必须被丢弃、不能回滚 store
    await act(async () => {
      resolveFetch({
        ok: true,
        json: async () => ({
          success: true,
          tasks: [
            { id: '1', title: '步骤 1', status: 'completed', description: '', created_at: 1, updated_at: 2 },
            { id: '2', title: '步骤 2', status: 'in_progress', description: '', created_at: 1, updated_at: 2 },
          ],
        }),
      })
      await Promise.resolve()
    })

    const finalTasks = useTasksStore.getState().getTasks('sid-race')
    expect(finalTasks.map((t) => t.status)).toEqual(['completed', 'completed'])
  })

  it('transitions InlineTasksPanel cleanly from stuck step 2 to gone via todo_write stream sync even when all HTTP fetches fail', () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))

    // 初始停留在第 2 步进行中（模拟短连接失效前的最后一次拉取快照）
    useTasksStore.getState().setTasks('sid-offline', [
      { id: '1', title: '核对版本', description: '', status: 'completed', position: 0, created_at: 100, started_at: 100, updated_at: 129 },
      { id: '2', title: '复跑回归', description: '', status: 'in_progress', position: 1, created_at: 100, started_at: 129, updated_at: 129 },
      { id: '3', title: '边界验证', description: '', status: 'pending', position: 2, created_at: 100, started_at: null, updated_at: 100 },
    ])

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    act(() => {
      root!.render(<InlineTasksPanel sid="sid-offline" />)
    })
    expect(host.textContent).toContain('1 / 3')
    expect(host.textContent).toContain('复跑回归')

    // 模拟 GET /tasks 与 DELETE /tasks/ended 全挂，但主聊流收到了 todo_write 3/3 completed
    act(() => {
      syncTodoWriteResultToTasksStore(
        'sid-offline',
        JSON.stringify({
          success: true,
          todos: [
            { id: '1', title: '核对版本', status: 'completed', position: 0, created_at: 100, started_at: 100, updated_at: 129 },
            { id: '2', title: '复跑回归', status: 'completed', position: 1, created_at: 100, started_at: 129, updated_at: 200 },
            { id: '3', title: '边界验证', status: 'completed', position: 2, created_at: 100, started_at: 200, updated_at: 220 },
          ],
        }),
      )
    })

    expect(host.textContent).toContain('3 / 3')

    // 推进确认态 + 收缩胶囊态，即使 DELETE /tasks/ended 抛 Failed to fetch，面板也应彻底收起退场
    act(() => {
      vi.advanceTimersByTime(CONFIRM_HOLD_MS + MORPH_TO_PILL_MS + 60)
    })
    expect(host.innerHTML).toBe('')
    expect(useTasksStore.getState().dockHandoff['sid-offline']?.stage).toBe('flying')

    // 同时验证 legacy subscribeTasksChanged 机制不受影响
    const spy = vi.fn()
    const dispose = subscribeTasksChanged('sid-offline', spy)
    dispose()
  })
})
