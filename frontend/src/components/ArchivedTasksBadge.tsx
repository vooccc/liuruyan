import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ContentSegment } from '../api/chat'
import { useI18n } from '../i18n'
import { useTasksStore, type Task, type TaskDockHandoff, type TaskStatus } from '../stores/tasksStore'
import {
  buildTaskBatchDockKey,
  getTaskElapsedLabel,
  sortTasksDeterministically,
  toEpochMs,
} from './InlineTasksPanel'

export interface ArchivedTaskBatch {
  /** 稳定签名，供 ChatMessageItem.memo 快速跳过历史消息重渲染 */
  signature: string
  /** 与 InlineTasksPanel 共享的批次内容指纹（completed/total + 排序标题） */
  dockKey: string
  /** 本批次在本条 assistant 消息内达成终态的 tool_call segment 下标 */
  closingSegmentIndex: number
  tasks: Task[]
  completedCount: number
  totalCount: number
  hasFailed: boolean
}

const STATUS_ALIASES: Record<string, TaskStatus> = {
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

const ENDED_STATUSES = new Set<TaskStatus>(['completed', 'failed', 'stale'])

/** 超过 30 分钟未更新的旧未完成任务，在新批次创建时视作已遗弃，避免卡死新批次归档 */
const ABANDONED_GAP_MS = 30 * 60 * 1000
/** 超过此时间仍未消费的交接态视为陈旧，历史重挂不复播飞行 */
const HANDOFF_STALE_MS = 3500
/** 等待底部托盘交棒的兜底超时（防止 /tasks 网络异常时胶囊永久隐身） */
const DOCK_WAIT_TIMEOUT_MS = 1400
/** FLIP 胶囊从输入框上方飞入正文锚点的时长 */
const FLIGHT_DURATION_MS = 360
/** 落地瞬间绿环轻脉冲的持续时长 */
const SETTLE_GLOW_MS = 460

function normalizeStatus(raw: unknown): TaskStatus | null {
  if (typeof raw !== 'string') return null
  return STATUS_ALIASES[raw.trim().toLowerCase()] ?? null
}

function parseJsonRecord(raw: unknown): Record<string, any> | null {
  if (!raw) return null
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function normalizeTaskFromResult(
  rawTask: Record<string, any>,
  fallbackTsSec: number,
  fallbackId?: string,
  fallbackPos?: number,
): Task | null {
  const id = rawTask.id != null ? String(rawTask.id).trim() : (fallbackId ?? '')
  const rawTitle =
    rawTask.title ?? rawTask.content ?? rawTask.step ?? rawTask.subject ?? rawTask.name
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
  const status = normalizeStatus(rawTask.status) ?? 'pending'
  if (!id || !title) return null
  return {
    id,
    step_key: typeof rawTask.step_key === 'string' ? rawTask.step_key : undefined,
    title,
    description: typeof rawTask.description === 'string' ? rawTask.description : '',
    status,
    priority:
      rawTask.priority === 'high' || rawTask.priority === 'medium' || rawTask.priority === 'low'
        ? rawTask.priority
        : undefined,
    owner: typeof rawTask.owner === 'string' ? rawTask.owner : null,
    position:
      typeof rawTask.position === 'number' && Number.isFinite(rawTask.position)
        ? rawTask.position
        : fallbackPos,
    created_at:
      typeof rawTask.created_at === 'number' && Number.isFinite(rawTask.created_at)
        ? rawTask.created_at
        : fallbackTsSec,
    started_at:
      typeof rawTask.started_at === 'number' && Number.isFinite(rawTask.started_at)
        ? rawTask.started_at
        : null,
    updated_at:
      typeof rawTask.updated_at === 'number' && Number.isFinite(rawTask.updated_at)
        ? rawTask.updated_at
        : fallbackTsSec,
    metadata:
      rawTask.metadata && typeof rawTask.metadata === 'object' ? rawTask.metadata : undefined,
  }
}

/** O(N) 匹配一条消息内的 tool_call → tool_result（与 runtimeBlocks.tsx 同口径） */
function buildMatchedResults(segments: ContentSegment[]): Map<number, ContentSegment> {
  const map = new Map<number, ContentSegment>()
  const firstById = new Map<string, number>()
  let firstUntagged: number | null = null
  let firstAny: number | null = null

  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]
    if (!seg) continue
    if (seg.type === 'tool_result') {
      firstAny = i
      if (!seg.tool_use_id) firstUntagged = i
      else firstById.set(seg.tool_use_id, i)
    } else if (seg.type === 'tool_call') {
      let matchIdx: number | null = null
      if (!seg.tool_use_id) {
        matchIdx = firstAny
      } else {
        const byIdIdx = firstById.get(seg.tool_use_id)
        if (byIdIdx !== undefined && firstUntagged !== null) {
          matchIdx = Math.min(byIdIdx, firstUntagged)
        } else if (byIdIdx !== undefined) {
          matchIdx = byIdIdx
        } else if (firstUntagged !== null) {
          matchIdx = firstUntagged
        }
      }
      if (matchIdx !== null && segments[matchIdx]) {
        map.set(i, segments[matchIdx])
      }
    }
  }
  return map
}

function buildBatchSnapshot(tasks: Task[], closingSegmentIndex: number): ArchivedTaskBatch {
  const sorted = sortTasksDeterministically(tasks)
  const completedCount = sorted.filter((t) => t.status === 'completed').length
  const hasFailed = sorted.some((t) => t.status === 'failed')
  const signature = `${closingSegmentIndex}@${sorted
    .map((t) => `${t.id}:${t.status}:${t.title}:${t.updated_at}`)
    .join('|')}`
  const dockKey = buildTaskBatchDockKey(sorted)
  return {
    signature,
    dockKey,
    closingSegmentIndex,
    tasks: sorted,
    completedCount,
    totalCount: sorted.length,
    hasFailed,
  }
}

export function isSameArchivedTaskBatch(
  a?: ArchivedTaskBatch | null,
  b?: ArchivedTaskBatch | null,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.closingSegmentIndex === b.closingSegmentIndex && a.signature === b.signature
}

export function isSameArchivedTaskBatches(
  a?: ReadonlyArray<ArchivedTaskBatch> | null,
  b?: ReadonlyArray<ArchivedTaskBatch> | null,
): boolean {
  if (a === b) return true
  const lenA = a?.length ?? 0
  const lenB = b?.length ?? 0
  if (lenA === 0 && lenB === 0) return true
  if (!a || !b || lenA !== lenB) return false
  for (let i = 0; i < lenA; i += 1) {
    if (!isSameArchivedTaskBatch(a[i], b[i])) return false
  }
  return true
}

/**
 * 扫描会话消息流，回放 todo_write（以及历史 task_create / task_update）工具调用，
 * 按「收尾 segment」粒度即时落锁每个已全部收尾的任务批次快照。
 *
 * - 支持单轮内多个独立批次（第 1 批收尾即锁死在第 1 个结束段，后续再调 todo_write 开启新批次互不覆盖、不跳动）
 * - 支持流式实时落锁（仅等待对应 tool_result 到达，不再阻塞到整条消息流式结束）
 * - 支持跨多轮完成（第 1 轮创建、第 2 轮收尾 → 挂到第 2 轮收尾段）
 * - 纯前端从持久化 segments 派生，刷新页面后历史对话自动留痕
 * - 30 分钟以上未触碰的遗弃未完任务在新批次创建时自动清理，不卡死新批次
 */
export function deriveArchivedTaskBatches(
  items: ReadonlyArray<{
    role?: string
    id?: string | number
    segments?: ContentSegment[]
    timestamp?: string | number
    isStreaming?: boolean
  }>,
): Map<string, ArchivedTaskBatch[]> {
  const result = new Map<string, ArchivedTaskBatch[]>()
  const activeBatch = new Map<string, Task>()
  let syntheticSeq = 1

  for (const item of items) {
    if (item.role !== 'assistant' || item.id == null || !item.segments?.length) continue
    const msgKey = String(item.id)

    const segments = item.segments
    const hasTaskTool = segments.some((s) => {
      const tName = s.tool_name || s.name
      return (
        s.type === 'tool_call' &&
        (tName === 'todo_write' || tName === 'task_create' || tName === 'task_update')
      )
    })
    if (!hasTaskTool) continue

    const matchedResults = buildMatchedResults(segments)
    const parsedTimestampMs =
      typeof item.timestamp === 'number' && Number.isFinite(item.timestamp)
        ? item.timestamp > 1e12
          ? item.timestamp
          : item.timestamp * 1000
        : typeof item.timestamp === 'string' && item.timestamp
        ? Date.parse(item.timestamp)
        : NaN
    const msgTsSec = Number.isFinite(parsedTimestampMs)
      ? parsedTimestampMs / 1000
      : Date.now() / 1000

    const msgBatches: ArchivedTaskBatch[] = []
    const createdIdsInMsg = new Set<string>()
    const touchedIdsInMsg = new Set<string>()

    const tryFlushCompletedBatch = (closingSegIdx: number) => {
      if (activeBatch.size === 0) return

      const allTasks = Array.from(activeBatch.values())
      if (allTasks.every((t) => ENDED_STATUSES.has(t.status))) {
        msgBatches.push(buildBatchSnapshot(allTasks, closingSegIdx))
        activeBatch.clear()
        createdIdsInMsg.clear()
        touchedIdsInMsg.clear()
        return
      }

      // 兜底：若本条消息自成一整个批次（新建 ≥2 条且本轮全部收尾），但历史里遗留了未触碰的旧任务
      if (createdIdsInMsg.size >= 2) {
        const ownTasks = Array.from(createdIdsInMsg)
          .map((id) => activeBatch.get(id))
          .filter((t): t is Task => Boolean(t))
        const touchedOld = Array.from(touchedIdsInMsg).some(
          (id) => !createdIdsInMsg.has(id),
        )
        if (
          !touchedOld &&
          ownTasks.length > 0 &&
          ownTasks.every((t) => ENDED_STATUSES.has(t.status))
        ) {
          msgBatches.push(buildBatchSnapshot(ownTasks, closingSegIdx))
          createdIdsInMsg.forEach((id) => activeBatch.delete(id))
          createdIdsInMsg.clear()
          touchedIdsInMsg.clear()
        }
      }
    }

    segments.forEach((seg, segIdx) => {
      if (seg.type !== 'tool_call') return
      const toolName = seg.tool_name || seg.name
      if (toolName !== 'todo_write' && toolName !== 'task_create' && toolName !== 'task_update') {
        return
      }

      const resSeg = matchedResults.get(segIdx)
      // 流式执行中（或尚未拿到 tool_result 的调用中状态）先等待真实结果到达再结算，
      // 防止 tool_call 刚发出尚未执行成功时就提前归档。
      if (!resSeg && (item.isStreaming || seg.toolCall?.status === 'calling' || seg.toolCall?.status === 'queued')) {
        return
      }

      const resPayload = parseJsonRecord(resSeg?.result ?? resSeg?.content)
      if (resPayload && resPayload.success === false) return

      const args = parseJsonRecord(seg.arguments ?? seg.input)

      if (toolName === 'todo_write') {
        const rawList: unknown[] | null = Array.isArray(resPayload?.todos)
          ? resPayload.todos
          : Array.isArray(args?.todos)
          ? args.todos
          : Array.isArray(args?.tasks)
          ? args.tasks
          : Array.isArray(args?.steps)
          ? args.steps
          : Array.isArray(args?.plan)
          ? args.plan
          : null
        if (!rawList) return

        const isMerge = args?.merge === true
        const prevById = new Map(activeBatch)
        const prevByTitle = new Map<string, Task>()
        for (const prev of activeBatch.values()) {
          prevByTitle.set(prev.title.trim().toLowerCase(), prev)
        }

        const nextTasks: Task[] = []
        rawList.forEach((rawItem, idx) => {
          if (!rawItem || typeof rawItem !== 'object') return
          const rec = rawItem as Record<string, any>
          const rawTitle = rec.title ?? rec.content ?? rec.step ?? rec.subject ?? rec.name
          const titleKey = typeof rawTitle === 'string' ? rawTitle.trim().toLowerCase() : ''
          const prev =
            (rec.id != null ? prevById.get(String(rec.id).trim()) : undefined) ??
            (titleKey ? prevByTitle.get(titleKey) : undefined)
          const parsed = normalizeTaskFromResult(
            rec,
            msgTsSec,
            prev?.id ?? `synth-${syntheticSeq++}`,
            idx,
          )
          if (!parsed) return
          nextTasks.push(
            prev
              ? {
                  ...parsed,
                  created_at: parsed.created_at ?? prev.created_at,
                  started_at:
                    parsed.started_at ??
                    prev.started_at ??
                    (parsed.status === 'in_progress' ? msgTsSec : null),
                }
              : parsed,
          )
        })

        if (!isMerge) {
          activeBatch.clear()
          createdIdsInMsg.clear()
          touchedIdsInMsg.clear()
        }
        for (const task of nextTasks) {
          activeBatch.set(task.id, task)
          createdIdsInMsg.add(task.id)
          touchedIdsInMsg.add(task.id)
        }
        tryFlushCompletedBatch(segIdx)
        return
      }

      if (toolName === 'task_create') {
        const fromResult =
          resPayload?.task && typeof resPayload.task === 'object'
            ? normalizeTaskFromResult(resPayload.task, msgTsSec)
            : null
        const task: Task | null =
          fromResult ??
          (typeof args?.title === 'string' && args.title.trim()
            ? {
                id: resPayload?.task_id
                  ? String(resPayload.task_id)
                  : `synth-${syntheticSeq++}`,
                title: args.title.trim(),
                description: typeof args.description === 'string' ? args.description : '',
                status: 'pending',
                created_at: msgTsSec,
                started_at: null,
                updated_at: msgTsSec,
              }
            : null)

        if (!task) return

        // 若有远早于本批次（>30 分钟未更新）的遗弃未完任务，清理之以防阻塞新批次收敛
        const newMs = toEpochMs(task.created_at)
        if (newMs !== null) {
          for (const [oldId, oldTask] of Array.from(activeBatch.entries())) {
            if (createdIdsInMsg.has(oldId)) continue
            const oldMs = toEpochMs(oldTask.updated_at ?? oldTask.created_at)
            if (oldMs !== null && newMs - oldMs > ABANDONED_GAP_MS) {
              activeBatch.delete(oldId)
            }
          }
        }

        activeBatch.set(task.id, task)
        createdIdsInMsg.add(task.id)
        touchedIdsInMsg.add(task.id)
        tryFlushCompletedBatch(segIdx)
        return
      }

      // task_update
      const fromResult =
        resPayload?.task && typeof resPayload.task === 'object'
          ? normalizeTaskFromResult(resPayload.task, msgTsSec)
          : null

      if (fromResult) {
        const prev = activeBatch.get(fromResult.id)
        activeBatch.set(fromResult.id, prev ? { ...prev, ...fromResult } : fromResult)
        touchedIdsInMsg.add(fromResult.id)
        tryFlushCompletedBatch(segIdx)
        return
      }

      const rawId = args?.task_id != null ? String(args.task_id).replace(/^#/, '').trim() : ''
      if (!rawId) return
      const existing = activeBatch.get(rawId)
      if (!existing) return
      const nextStatus = normalizeStatus(args?.status) ?? existing.status
      activeBatch.set(rawId, {
        ...existing,
        status: nextStatus,
        title:
          typeof args?.title === 'string' && args.title.trim()
            ? args.title.trim()
            : existing.title,
        description:
          typeof args?.description === 'string' ? args.description : existing.description,
        started_at:
          existing.started_at ?? (nextStatus === 'in_progress' ? msgTsSec : null),
        updated_at: msgTsSec,
      })
      touchedIdsInMsg.add(rawId)
      tryFlushCompletedBatch(segIdx)
    })

    if (msgBatches.length > 0) {
      result.set(msgKey, msgBatches)
    }
  }

  return result
}

// ─────── FLIP 飞行归位辅助 ─────────

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val))
}

function matchesBatchHandoff(
  handoff: TaskDockHandoff | undefined,
  batch: ArchivedTaskBatch,
  liveArrival: boolean,
): boolean {
  if (!handoff || handoff.stage === 'landed') return false
  if (Date.now() - handoff.startedAt >= HANDOFF_STALE_MS) return false
  if (handoff.batchKey === batch.dockKey) return true
  // 多角色或标题空白归一化差异时的兜底：仅在流式实时到达且数量一致时配对
  return (
    liveArrival &&
    handoff.completedCount === batch.completedCount &&
    handoff.totalCount === batch.totalCount
  )
}

function isRectInVisibleViewport(rect: DOMRect, el: HTMLElement): boolean {
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return false
  }
  const vw = window.innerWidth || document.documentElement.clientWidth
  const vh = window.innerHeight || document.documentElement.clientHeight
  if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) {
    return false
  }
  const scrollHost = el.closest('.messages-container') as HTMLElement | null
  if (scrollHost) {
    const hostRect = scrollHost.getBoundingClientRect()
    if (hostRect.height > 0) {
      if (rect.bottom <= hostRect.top + 8 || rect.top >= hostRect.bottom - 8) {
        return false
      }
    }
  }
  return true
}

function createFlightGhost(pillEl: HTMLElement, targetRect: DOMRect): HTMLElement {
  const ghost = pillEl.cloneNode(true) as HTMLElement
  ghost.removeAttribute('aria-expanded')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.classList.add('archived-tasks-flight-ghost')
  if (ghost instanceof HTMLButtonElement) {
    ghost.tabIndex = -1
    ghost.disabled = true
  }

  const cs = window.getComputedStyle(pillEl)
  ghost.style.position = 'fixed'
  ghost.style.left = `${targetRect.left}px`
  ghost.style.top = `${targetRect.top}px`
  ghost.style.width = `${targetRect.width}px`
  ghost.style.height = `${targetRect.height}px`
  ghost.style.margin = '0'
  ghost.style.boxSizing = 'border-box'
  ghost.style.pointerEvents = 'none'
  ghost.style.zIndex = '9999'
  ghost.style.transformOrigin = 'top left'
  ghost.style.display = 'inline-flex'
  ghost.style.alignItems = 'center'
  ghost.style.gap = cs.gap || '6px'
  ghost.style.padding = cs.padding || '0 9px'
  ghost.style.borderRadius = cs.borderRadius || '8px'
  ghost.style.border = cs.border || '1px solid transparent'
  ghost.style.backgroundColor = cs.backgroundColor
  ghost.style.color = cs.color
  ghost.style.fontFamily = cs.fontFamily
  ghost.style.fontSize = cs.fontSize
  ghost.style.fontWeight = cs.fontWeight
  ghost.style.lineHeight = cs.lineHeight
  ghost.style.letterSpacing = cs.letterSpacing
  ghost.style.opacity = '1'

  const origRing = pillEl.querySelector('.archived-tasks-pill-ring') as HTMLElement | null
  const ghostRing = ghost.querySelector('.archived-tasks-pill-ring') as HTMLElement | null
  if (origRing && ghostRing) {
    const ringCs = window.getComputedStyle(origRing)
    ghostRing.style.color = ringCs.color
    ghostRing.style.opacity = ringCs.opacity
  }

  return ghost
}

// ─────── 正文内嵌只读归档胶囊 + 极简白卡（对齐图三 / 图四）─────────

interface ArchivedTasksBadgeProps {
  batch: ArchivedTaskBatch
  /** 所属会话 ID，用于对接底部 InlineTasksPanel 收缩成胶囊后的 FLIP 飞入交接 */
  sessionId?: string | null
  /** 是否处于实时流式到达的消息中（历史回放零延迟直显，不触发飞行） */
  liveArrival?: boolean
}

type DockState = 'waiting' | 'flying' | 'settled'

export default function ArchivedTasksBadge({
  batch,
  sessionId,
  liveArrival = false,
}: ArchivedTasksBadgeProps) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [justDocked, setJustDocked] = useState(false)
  const pillRef = useRef<HTMLButtonElement | null>(null)
  const liveArrivalRef = useRef(liveArrival)
  if (liveArrival) liveArrivalRef.current = true

  const [dockState, setDockState] = useState<DockState>(() => {
    if (!sessionId) return 'settled'
    const st = useTasksStore.getState()
    const h = st.dockHandoff[sessionId]
    if (matchesBatchHandoff(h, batch, liveArrival)) return 'waiting'
    // 实时流式下 todo_write 刚完结、且底部托盘仍在展示本会话任务时，先占坑隐身等待交棒
    if (liveArrival && (st.tasksBySession[sessionId]?.length ?? 0) > 0) {
      return 'waiting'
    }
    return 'settled'
  })

  // 仅在尚未落地时订阅 dockHandoff，历史已落地胶囊零重渲染
  const handoff = useTasksStore((s) =>
    dockState === 'settled' || !sessionId ? undefined : s.dockHandoff[sessionId],
  )

  const activeFlightRef = useRef<{ ghost: HTMLElement; anim: Animation } | null>(null)
  const launchedHandoffIdRef = useRef<number | null>(null)

  const cleanupActiveFlight = () => {
    const active = activeFlightRef.current
    if (!active) return
    activeFlightRef.current = null
    try {
      active.anim.cancel()
    } catch {
      // ignore
    }
    active.ghost.remove()
  }

  useEffect(() => () => cleanupActiveFlight(), [])

  // 落地微光短脉冲自动收起
  useEffect(() => {
    if (!justDocked) return
    const timer = window.setTimeout(() => setJustDocked(false), SETTLE_GLOW_MS)
    return () => window.clearTimeout(timer)
  }, [justDocked])

  // 等待交棒兜底：防止 /tasks 拉取失败或异常中断导致胶囊一直隐身
  useEffect(() => {
    if (dockState !== 'waiting') return
    const timer = window.setTimeout(() => {
      setDockState('settled')
      setJustDocked(true)
    }, DOCK_WAIT_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [dockState])

  // 接棒执行 FLIP 飞行归位
  useLayoutEffect(() => {
    if (dockState !== 'waiting' || !sessionId) return
    if (!handoff) return

    if (handoff.stage === 'landed') {
      setDockState('settled')
      return
    }
    if (handoff.stage !== 'flying') return
    if (!matchesBatchHandoff(handoff, batch, liveArrivalRef.current)) return
    if (launchedHandoffIdRef.current === handoff.id) return
    launchedHandoffIdRef.current = handoff.id

    const finishInstant = () => {
      useTasksStore.getState().finishDockHandoff(sessionId, handoff.id)
      setDockState('settled')
      setJustDocked(true)
    }

    const sourceRect = handoff.sourceRect
    const pillEl = pillRef.current
    if (
      !sourceRect ||
      !pillEl ||
      prefersReducedMotion() ||
      typeof document === 'undefined' ||
      typeof pillEl.animate !== 'function'
    ) {
      finishInstant()
      return
    }

    const targetRect = pillEl.getBoundingClientRect()
    if (!isRectInVisibleViewport(targetRect, pillEl)) {
      finishInstant()
      return
    }

    const dx = sourceRect.left - targetRect.left
    const dy = sourceRect.top - targetRect.top
    if (Math.hypot(dx, dy) < 6) {
      finishInstant()
      return
    }

    const sx = clamp(sourceRect.width / targetRect.width, 0.65, 2.2)
    const sy = clamp(sourceRect.height / targetRect.height, 0.65, 2.2)
    const midX = dx * 0.42
    const midY = dy * 0.42 - Math.min(12, Math.abs(dy) * 0.08)

    cleanupActiveFlight()
    const ghost = createFlightGhost(pillEl, targetRect)
    document.body.appendChild(ghost)

    const anim = ghost.animate(
      [
        {
          transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`,
          boxShadow: '0 4px 14px rgba(0, 0, 0, 0.10)',
          opacity: 1,
        },
        {
          transform: `translate3d(${midX}px, ${midY}px, 0) scale(1.04, 1.04)`,
          boxShadow: '0 8px 22px rgba(0, 0, 0, 0.13)',
          opacity: 1,
          offset: 0.45,
        },
        {
          transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
          boxShadow: '0 0 0 rgba(0, 0, 0, 0)',
          opacity: 1,
        },
      ],
      {
        duration: FLIGHT_DURATION_MS,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards',
      },
    )

    activeFlightRef.current = { ghost, anim }
    setDockState('flying')

    const onDone = () => {
      if (activeFlightRef.current?.anim === anim) {
        activeFlightRef.current = null
      }
      ghost.remove()
      useTasksStore.getState().finishDockHandoff(sessionId, handoff.id)
      setDockState('settled')
      setJustDocked(true)
    }
    anim.onfinish = onDone
    anim.oncancel = () => {
      ghost.remove()
    }
  }, [dockState, handoff, sessionId, batch])

  const allSucceeded = batch.completedCount === batch.totalCount && !batch.hasFailed
  const isConcealedForDock = dockState !== 'settled'

  return (
    <div
      className={[
        'archived-tasks-wrap',
        expanded ? 'is-expanded' : '',
        isConcealedForDock ? 'is-dock-pending' : '',
        justDocked ? 'is-just-docked' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <button
        ref={pillRef}
        type="button"
        className={`archived-tasks-pill${expanded ? ' is-expanded' : ''}${
          batch.hasFailed ? ' has-failed' : ''
        }`}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span
          className={`archived-tasks-pill-ring${
            allSucceeded ? ' is-done' : batch.hasFailed ? ' is-failed' : ''
          }`}
          aria-hidden="true"
        >
          <svg width="13" height="13" viewBox="0 0 18 18" fill="none">
            <circle cx="9" cy="9" r="6.6" stroke="currentColor" strokeWidth="1.9" />
          </svg>
        </span>
        <span className="archived-tasks-pill-label">
          {t('chatx.tasks.stepsPill', { completed: batch.completedCount, total: batch.totalCount })}
        </span>
      </button>

      <div className={`archived-tasks-collapse${expanded ? ' is-open' : ''}`}>
        <div className="archived-tasks-collapse-inner">
          <div className="archived-tasks-card" role="list" aria-label={t('chatx.tasks.archivedListAria')}>
            {batch.tasks.map((task) => {
              const elapsed = getTaskElapsedLabel(task, 0)
              return (
                <div
                  key={task.id}
                  role="listitem"
                  className={`archived-tasks-row is-${task.status}`}
                >
                  <span className="archived-tasks-row-icon" aria-hidden="true">
                    <ArchivedStatusIcon status={task.status} />
                  </span>
                  <span className="archived-tasks-row-title">{task.title}</span>
                  {elapsed && <span className="archived-tasks-row-elapsed">{elapsed}</span>}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

function ArchivedStatusIcon({ status }: { status: TaskStatus }) {
  if (status === 'failed') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.6" />
        <path
          d="M9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (status === 'stale') {
    return (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
        <circle
          cx="12"
          cy="12"
          r="8.5"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="2.5 2.5"
        />
      </svg>
    )
  }
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.55" />
      <path
        d="M8.4 12.3l2.4 2.4 5-5.2"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
