/**
 * tasksStore — InlineTasksPanel 的 per-session 任务清单缓存
 *
 * 设计：
 * - keyed by session_id；切换 session 时上一个保留在 store（LRU 5 个），
 *   切回来即时显示缓存、再 fresh fetch 校准。
 * - 不维护增量逻辑。后端 tasks_changed 事件只作为 trigger，hook 收到
 *   后调 fetch /tasks?session_id= 全量替换；store.setTasks 是唯一写入口。
 * - 跨组件订阅"某 sid 的 tasks 变了"靠 module-level dispatcher
 *   (subscribeTasksChanged / notifyTasksChanged)，而不是污染 store
 *   schema 加 signal counter。
 *
 * 范式参考：useAppStore.ts dispatch slice（per-session keyed by sid）
 */

import { create } from 'zustand'

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'stale'

export interface Task {
  id: string
  step_key?: string
  title: string
  description: string
  status: TaskStatus
  priority?: 'high' | 'medium' | 'low'
  owner?: string | null
  position?: number
  created_at: number
  started_at?: number | null
  updated_at: number
  metadata?: Record<string, any>
  session_id?: string | null
  agent_id?: string | null
}

export interface TaskDockRect {
  left: number
  top: number
  width: number
  height: number
}

export interface TaskDockHandoff {
  /** 与触发本次收束的 allDoneAt 绑定，用于区分同一会话内的不同批次 */
  id: number
  /** 任务批次内容指纹（completed/total + 排序标题），防止错配 */
  batchKey: string
  /**
   * 交接阶段：
   * - 'morphing': 底部面板正在确认打勾并收缩为胶囊（正文新胶囊暂占坑隐身避免双显）
   * - 'flying':   底部面板已量好胶囊起点并退场，正文新胶囊接棒执行 FLIP 飞入
   * - 'landed':   飞行落地或已降级直显，交接完成
   */
  stage: 'morphing' | 'flying' | 'landed'
  sourceRect: TaskDockRect | null
  completedCount: number
  totalCount: number
  hasFailed: boolean
  startedAt: number
  launchedAt?: number
}

const LRU_CAPACITY = 5

interface TasksStore {
  tasksBySession: Record<string, Task[]>
  lastFetchAt: Record<string, number>
  /**
   * 某 sid 进入"全部完成"那一刻的 wall-clock 时间戳。phase 由此值 + Date.now()
   * 计算（confirm→morphing→gone），从而 InlineTasksPanel 即使因 Portal target
   * 切换被 unmount/remount，重 mount 时仍能算出对应 phase 而非倒回 normal。
   */
  allDoneAt: Record<string, number>
  /** 每个会话的托盘折叠态（默认 false = 展开），遵循 per-sid 隔离与 LRU 清理 */
  collapsedBySession: Record<string, boolean>
  /** 底部任务托盘 → 正文归档胶囊的跨容器收缩/飞入交接态 */
  dockHandoff: Record<string, TaskDockHandoff>
  /** LRU 顺序：访问时移到末尾；写入超出容量时砍头。 */
  accessOrder: string[]
  setTasks: (sid: string, tasks: Task[]) => void
  getTasks: (sid: string) => Task[]
  clearSession: (sid: string) => void
  /** 标记 sid 进入 allDone（已存在则不覆盖时间戳，保持原相位推进） */
  markAllDone: (sid: string) => void
  /** 清掉 allDone 标记（任何任务回到非 completed 时调用） */
  clearAllDone: (sid: string) => void
  /** 切换某会话任务托盘折叠/展开态 */
  toggleCollapsed: (sid: string) => void
  setCollapsed: (sid: string, collapsed: boolean) => void
  /** 清除某会话的手动折叠覆盖（整批任务归档后恢复智能默认） */
  clearCollapsed: (sid: string) => void
  /** 启动底部托盘收束交接（同 id 幂等，不回退已进入 flying/landed 的阶段） */
  startDockHandoff: (
    sid: string,
    payload: Omit<TaskDockHandoff, 'stage' | 'sourceRect' | 'startedAt' | 'launchedAt'>,
  ) => void
  /** 底部托盘完成胶囊化、退场起飞：发布起点坐标给正文归档胶囊 */
  launchDockFlight: (
    sid: string,
    payload: {
      id: number
      batchKey: string
      sourceRect: TaskDockRect | null
      completedCount: number
      totalCount: number
      hasFailed: boolean
    },
  ) => void
  /** 标记本次交接已落地完成 */
  finishDockHandoff: (sid: string, id?: number) => void
  /** 清空本会话交接态（新批次开始时调用） */
  clearDockHandoff: (sid: string) => void
}

export const useTasksStore = create<TasksStore>((set, get) => ({
  tasksBySession: {},
  lastFetchAt: {},
  allDoneAt: {},
  collapsedBySession: {},
  dockHandoff: {},
  accessOrder: [],

  setTasks: (sid, tasks) => set((state) => {
    const nextOrder = state.accessOrder.filter((s) => s !== sid)
    nextOrder.push(sid)

    let nextTasks = { ...state.tasksBySession, [sid]: tasks }
    let nextLastFetch = { ...state.lastFetchAt, [sid]: Date.now() }
    let nextAllDoneAt = { ...state.allDoneAt }
    let nextCollapsed = { ...state.collapsedBySession }
    let nextDockHandoff = { ...state.dockHandoff }
    let finalOrder = nextOrder

    // LRU evict：超出容量砍最旧的
    while (finalOrder.length > LRU_CAPACITY) {
      const evict = finalOrder.shift()!
      delete nextTasks[evict]
      delete nextLastFetch[evict]
      delete nextAllDoneAt[evict]
      delete nextCollapsed[evict]
      delete nextDockHandoff[evict]
    }

    return {
      tasksBySession: nextTasks,
      lastFetchAt: nextLastFetch,
      allDoneAt: nextAllDoneAt,
      collapsedBySession: nextCollapsed,
      dockHandoff: nextDockHandoff,
      accessOrder: finalOrder,
    }
  }),

  getTasks: (sid) => get().tasksBySession[sid] ?? [],

  clearSession: (sid) => set((state) => {
    const { [sid]: _, ...rest } = state.tasksBySession
    const { [sid]: __, ...restFetch } = state.lastFetchAt
    const { [sid]: ___, ...restAllDone } = state.allDoneAt
    const { [sid]: ____, ...restCollapsed } = state.collapsedBySession
    const { [sid]: _____, ...restDockHandoff } = state.dockHandoff
    return {
      tasksBySession: rest,
      lastFetchAt: restFetch,
      allDoneAt: restAllDone,
      collapsedBySession: restCollapsed,
      dockHandoff: restDockHandoff,
      accessOrder: state.accessOrder.filter((s) => s !== sid),
    }
  }),

  markAllDone: (sid) => set((state) => {
    if (state.allDoneAt[sid] !== undefined) return state  // 已经标记过，不重置 → 保持相位推进
    return { allDoneAt: { ...state.allDoneAt, [sid]: Date.now() } }
  }),

  clearAllDone: (sid) => set((state) => {
    if (state.allDoneAt[sid] === undefined) return state
    const { [sid]: _, ...rest } = state.allDoneAt
    return { allDoneAt: rest }
  }),

  toggleCollapsed: (sid) => set((state) => ({
    collapsedBySession: {
      ...state.collapsedBySession,
      [sid]: !state.collapsedBySession[sid],
    },
  })),

  setCollapsed: (sid, collapsed) => set((state) => ({
    collapsedBySession: {
      ...state.collapsedBySession,
      [sid]: collapsed,
    },
  })),

  clearCollapsed: (sid) => set((state) => {
    if (!(sid in state.collapsedBySession)) return state
    const { [sid]: _, ...rest } = state.collapsedBySession
    return { collapsedBySession: rest }
  }),

  startDockHandoff: (sid, payload) => set((state) => {
    const existing = state.dockHandoff[sid]
    if (existing && existing.id === payload.id) return state
    return {
      dockHandoff: {
        ...state.dockHandoff,
        [sid]: {
          ...payload,
          stage: 'morphing',
          sourceRect: null,
          startedAt: Date.now(),
        },
      },
    }
  }),

  launchDockFlight: (sid, payload) => set((state) => {
    const existing = state.dockHandoff[sid]
    if (existing && existing.id === payload.id && existing.stage === 'landed') {
      return state
    }
    const now = Date.now()
    return {
      dockHandoff: {
        ...state.dockHandoff,
        [sid]: {
          id: payload.id,
          batchKey: payload.batchKey,
          completedCount: payload.completedCount,
          totalCount: payload.totalCount,
          hasFailed: payload.hasFailed,
          stage: 'flying',
          sourceRect: payload.sourceRect,
          startedAt: existing?.id === payload.id ? existing.startedAt : now,
          launchedAt: now,
        },
      },
    }
  }),

  finishDockHandoff: (sid, id) => set((state) => {
    const existing = state.dockHandoff[sid]
    if (!existing) return state
    if (id !== undefined && existing.id !== id) return state
    if (existing.stage === 'landed') return state
    return {
      dockHandoff: {
        ...state.dockHandoff,
        [sid]: {
          ...existing,
          stage: 'landed',
          sourceRect: null,
        },
      },
    }
  }),

  clearDockHandoff: (sid) => set((state) => {
    if (!(sid in state.dockHandoff)) return state
    const { [sid]: _, ...rest } = state.dockHandoff
    return { dockHandoff: rest }
  }),
}))


// ─────── tasks_changed 跨组件分发（module singleton）─────────

type ChangeListener = () => void
const sessionListeners = new Map<string, Set<ChangeListener>>()

/** 监听某 sid 的 tasks_changed 事件；返回 dispose 函数。 */
export function subscribeTasksChanged(sid: string, listener: ChangeListener): () => void {
  if (!sessionListeners.has(sid)) sessionListeners.set(sid, new Set())
  sessionListeners.get(sid)!.add(listener)
  return () => {
    const set = sessionListeners.get(sid)
    if (!set) return
    set.delete(listener)
    if (set.size === 0) sessionListeners.delete(sid)
  }
}

/**
 * 触发某 sid 的所有 listener。
 *
 * 特殊语义：sid 为空字符串时（"clear all" 等不带 session 的事件）通知所有
 * 已订阅的 sid，避免遗漏 broadcast 场景。
 */
export function notifyTasksChanged(sid: string): void {
  if (!sid) {
    for (const set of sessionListeners.values()) {
      for (const l of set) {
        try { l() } catch (e) { console.warn('[tasksChanged listener]', e) }
      }
    }
    return
  }
  const set = sessionListeners.get(sid)
  if (!set) return
  for (const l of set) {
    try { l() } catch (e) { console.warn('[tasksChanged listener]', e) }
  }
}
