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

const TASK_STATUS_ALIASES: Record<string, TaskStatus> = {
  pending: 'pending',
  todo: 'pending',
  queued: 'pending',
  not_started: 'pending',
  open: 'pending',
  in_progress: 'in_progress',
  'in-progress': 'in_progress',
  inprogress: 'in_progress',
  doing: 'in_progress',
  running: 'in_progress',
  working: 'in_progress',
  active: 'in_progress',
  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  finished: 'completed',
  success: 'completed',
  succeeded: 'completed',
  failed: 'failed',
  fail: 'failed',
  error: 'failed',
  blocked: 'failed',
  stale: 'stale',
  cancelled: 'stale',
  canceled: 'stale',
  skipped: 'stale',
}

/** 每次写入某个 sid 的单调序号（用于丢弃晚到的过期 GET /tasks 响应，防止覆盖更新鲜的流/WS 快照） */
const writeSeqBySession = new Map<string, number>()

function bumpTasksWriteSeq(sid: string): number {
  const next = (writeSeqBySession.get(sid) ?? 0) + 1
  writeSeqBySession.set(sid, next)
  return next
}

export function getTasksWriteSeq(sid: string): number {
  return writeSeqBySession.get(sid) ?? 0
}

function normalizeTaskStatus(raw: unknown): TaskStatus {
  if (typeof raw !== 'string') return 'pending'
  return TASK_STATUS_ALIASES[raw.trim().toLowerCase()] ?? 'pending'
}

/** 将后端 tasks_changed 快照或 todo_write 返回的 todos 数组归一为 Task[]。非数组返回 null。 */
export function normalizeTasksPayload(
  rawTasks: unknown,
  fallbackSid?: string | null,
  fallbackAgentId?: string | null,
): Task[] | null {
  if (!Array.isArray(rawTasks)) return null
  const nowSec = Date.now() / 1000
  const normalized: Task[] = []

  for (let idx = 0; idx < rawTasks.length; idx += 1) {
    const raw = rawTasks[idx]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rec = raw as Record<string, any>
    const id = rec.id != null ? String(rec.id).trim() : String(idx + 1)
    const rawTitle = rec.title ?? rec.content ?? rec.step ?? rec.subject ?? rec.name
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
    if (!id || !title) continue
    const owner =
      typeof rec.owner === 'string' && rec.owner.trim()
        ? rec.owner
        : (fallbackAgentId ?? null)
    const agentId =
      typeof rec.agent_id === 'string' && rec.agent_id.trim()
        ? rec.agent_id
        : (owner ?? fallbackAgentId ?? null)
    normalized.push({
      id,
      step_key: typeof rec.step_key === 'string' ? rec.step_key : undefined,
      title,
      description: typeof rec.description === 'string' ? rec.description : '',
      status: normalizeTaskStatus(rec.status),
      priority:
        rec.priority === 'high' || rec.priority === 'medium' || rec.priority === 'low'
          ? rec.priority
          : undefined,
      owner,
      position:
        typeof rec.position === 'number' && Number.isFinite(rec.position)
          ? rec.position
          : idx,
      created_at:
        typeof rec.created_at === 'number' && Number.isFinite(rec.created_at)
          ? rec.created_at
          : nowSec,
      started_at:
        typeof rec.started_at === 'number' && Number.isFinite(rec.started_at)
          ? rec.started_at
          : null,
      updated_at:
        typeof rec.updated_at === 'number' && Number.isFinite(rec.updated_at)
          ? rec.updated_at
          : nowSec,
      metadata: rec.metadata && typeof rec.metadata === 'object' ? rec.metadata : undefined,
      session_id: typeof rec.session_id === 'string' ? rec.session_id : (fallbackSid ?? null),
      agent_id: agentId,
    })
  }
  return normalized
}

/**
 * 直接把主聊 SSE 流里收到的 `todo_write` `tool_result` JSON 同步进 `tasksStore`。
 *
 * 解决“后端短连接/WS 抖动时，正文 `todo_write` 已 4/4 完成但底部 InlineTasksPanel 仍卡在旧步骤”
 * 的双源脱节问题。
 */
export function syncTodoWriteResultToTasksStore(
  sid: string,
  rawResult: unknown,
  options?: { agentId?: string | null; merge?: boolean },
): boolean {
  if (!sid || !rawResult) return false
  let parsed: Record<string, any> | null = null
  if (typeof rawResult === 'string') {
    const trimmed = rawResult.trim()
    if (!trimmed.startsWith('{')) return false
    try {
      const obj = JSON.parse(trimmed)
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsed = obj as Record<string, any>
      }
    } catch {
      return false
    }
  } else if (typeof rawResult === 'object' && !Array.isArray(rawResult)) {
    parsed = rawResult as Record<string, any>
  }

  if (!parsed || parsed.success !== true || !Array.isArray(parsed.todos)) {
    return false
  }

  const fallbackAgentId = options?.agentId ?? null
  const incoming = normalizeTasksPayload(parsed.todos, sid, fallbackAgentId)
  if (incoming === null) return false

  const store = useTasksStore.getState()
  if (options?.merge) {
    store.setTasks(sid, incoming)
    return true
  }

  const existing = store.tasksBySession[sid] ?? []
  const scopeAgentId =
    fallbackAgentId ||
    incoming.find((t) => t.agent_id)?.agent_id ||
    incoming.find((t) => t.owner)?.owner ||
    null

  if (scopeAgentId && existing.some((t) => t.agent_id && t.agent_id !== scopeAgentId)) {
    const preserved = existing.filter((t) => t.agent_id && t.agent_id !== scopeAgentId)
    store.setTasks(sid, [...preserved, ...incoming])
  } else {
    store.setTasks(sid, incoming)
  }
  return true
}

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
    bumpTasksWriteSeq(sid)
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
      writeSeqBySession.delete(evict)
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
    bumpTasksWriteSeq(sid)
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
