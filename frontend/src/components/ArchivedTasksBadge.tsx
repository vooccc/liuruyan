import { useState } from 'react'
import type { ContentSegment } from '../api/chat'
import type { Task, TaskStatus } from '../stores/tasksStore'
import {
  getTaskElapsedLabel,
  sortTasksDeterministically,
  toEpochMs,
} from './InlineTasksPanel'

export interface ArchivedTaskBatch {
  /** 稳定签名，供 ChatMessageItem.memo 快速跳过历史消息重渲染 */
  signature: string
  tasks: Task[]
  completedCount: number
  totalCount: number
  hasFailed: boolean
}

const VALID_STATUSES = new Set<TaskStatus>([
  'pending',
  'in_progress',
  'completed',
  'failed',
  'stale',
])

const ENDED_STATUSES = new Set<TaskStatus>(['completed', 'failed', 'stale'])

/** 超过 30 分钟未更新的旧未完成任务，在新批次创建时视作已遗弃，避免卡死新批次归档 */
const ABANDONED_GAP_MS = 30 * 60 * 1000

function normalizeStatus(raw: unknown): TaskStatus | null {
  return typeof raw === 'string' && VALID_STATUSES.has(raw as TaskStatus)
    ? (raw as TaskStatus)
    : null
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

function buildBatchSnapshot(tasks: Task[]): ArchivedTaskBatch {
  const sorted = sortTasksDeterministically(tasks)
  const completedCount = sorted.filter((t) => t.status === 'completed').length
  const hasFailed = sorted.some((t) => t.status === 'failed')
  const signature = sorted
    .map((t) => `${t.id}:${t.status}:${t.title}:${t.updated_at}`)
    .join('|')
  return {
    signature,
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
  return a.signature === b.signature
}

/**
 * 扫描会话消息流，回放 todo_write（以及历史 task_create / task_update）工具调用，
 * 将“已全部收尾”的任务批次快照挂到完成该批次的那条 assistant 消息上。
 *
 * - 支持单轮完成与跨多轮完成（第 1 轮创建、第 2 轮收尾 → 挂到第 2 轮消息）
 * - 纯前端从持久化 segments 派生，刷新页面后历史对话自动留痕
 * - 30 分钟以上未触碰的遗弃未完任务在新批次创建时自动清理，不卡死新批次
 */
export function deriveArchivedTaskBatches(
  items: ReadonlyArray<{
    role?: string
    id?: string | number
    segments?: ContentSegment[]
    timestamp?: string | number
  }>,
): Map<string, ArchivedTaskBatch> {
  const result = new Map<string, ArchivedTaskBatch>()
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

    let touchedInMsg = false
    const createdIdsInMsg = new Set<string>()
    const touchedIdsInMsg = new Set<string>()

    segments.forEach((seg, segIdx) => {
      if (seg.type !== 'tool_call') return
      const toolName = seg.tool_name || seg.name
      if (toolName !== 'todo_write' && toolName !== 'task_create' && toolName !== 'task_update') {
        return
      }

      const resSeg = matchedResults.get(segIdx)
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
        }
        for (const task of nextTasks) {
          activeBatch.set(task.id, task)
          createdIdsInMsg.add(task.id)
          touchedIdsInMsg.add(task.id)
        }
        touchedInMsg = true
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
        touchedInMsg = true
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
        touchedInMsg = true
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
      touchedInMsg = true
    })

    if (!touchedInMsg || activeBatch.size === 0) continue

    const allTasks = Array.from(activeBatch.values())
    const allEnded = allTasks.every((t) => ENDED_STATUSES.has(t.status))
    if (allEnded) {
      result.set(msgKey, buildBatchSnapshot(allTasks))
      activeBatch.clear()
      continue
    }

    // 兜底：若本条消息自成一整个批次（新建 ≥2 条且本轮全部收尾），但历史里遗留了未触碰的旧任务
    if (createdIdsInMsg.size >= 2) {
      const ownTasks = Array.from(createdIdsInMsg)
        .map((id) => activeBatch.get(id))
        .filter((t): t is Task => Boolean(t))
      const touchedOld = Array.from(touchedIdsInMsg).some((id) => !createdIdsInMsg.has(id))
      if (!touchedOld && ownTasks.every((t) => ENDED_STATUSES.has(t.status))) {
        result.set(msgKey, buildBatchSnapshot(ownTasks))
        createdIdsInMsg.forEach((id) => activeBatch.delete(id))
      }
    }
  }

  return result
}

// ─────── 正文内嵌只读归档胶囊 + 极简白卡（对齐图三 / 图四）─────────

interface ArchivedTasksBadgeProps {
  batch: ArchivedTaskBatch
}

export default function ArchivedTasksBadge({ batch }: ArchivedTasksBadgeProps) {
  const [expanded, setExpanded] = useState(false)
  const allSucceeded = batch.completedCount === batch.totalCount && !batch.hasFailed

  return (
    <div className={`archived-tasks-wrap${expanded ? ' is-expanded' : ''}`}>
      <button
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
          {batch.completedCount}/{batch.totalCount} 步骤
        </span>
      </button>

      <div className={`archived-tasks-collapse${expanded ? ' is-open' : ''}`}>
        <div className="archived-tasks-collapse-inner">
          <div className="archived-tasks-card" role="list" aria-label="已完成执行步骤">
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
