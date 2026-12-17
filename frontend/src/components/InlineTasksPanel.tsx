/**
 * InlineTasksPanel — 贴合输入框上沿的轻量可折叠任务进度托盘（方案 B 减重版）
 *
 * 设计语言：与新版 AskUserQuestionCard、底部 composer-shell 同源的极简细线托盘。
 *   - 严格保序：按 created_at 升序 + 数字 id 兜底稳定排序（同毫秒连续创建不乱序，
 *     任务开始执行后也不跳到顶部打乱 1→2→3 计划顺序）
 *   - 智能默认折叠：1–5 条默认展开，≥ 6 条自动折叠成 36px 单行活态条（避免吃掉视口），
 *     用户点击顶栏可随时切换并按 sid 记忆选择
 *   - 极致减重：零阴影细线白卡、无边框轻柔活跃底纹、轻圈勾标、无删除线、逐行精准连线
 *   - allDone 生命周期：0.5s fade-out → 1s 精简完成回执 → 消失并归档终态任务
 */

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronUp } from 'lucide-react'
import { API_BASE } from '../api/base'
import { useSessionTasks } from '../hooks/useSessionTasks'
import { useTasksStore, type Task, type TaskStatus } from '../stores/tasksStore'

interface InlineTasksPanelProps {
  sid: string
}

const FADE_OUT_MS = 500
const RECEIPT_HOLD_MS = 1000
/** 任务条数达到此阈值且用户未手动展开时，默认折成 36px 单行条避免侵占对话视口 */
export const AUTO_COLLAPSE_THRESHOLD = 6

type Phase = 'normal' | 'fading' | 'receipt' | 'gone'

/**
 * 稳定按计划顺序排序：
 *   1. 同会话多角色共存时，按各角色最早任务时间分组，避免不同角色的 position 交错；
 *   2. 组内优先按 `todo_write` 写入的 `position` 升序（支持插入/重排步骤）；
 *   3. 历史旧数据回退 `created_at` 升序 + 单调数字 `id` 兜底。
 */
export function sortTasksDeterministically(tasks: Task[]): Task[] {
  if (tasks.length <= 1) return [...tasks]

  const groupEarliest = new Map<string, number>()
  for (const t of tasks) {
    const g = t.agent_id ?? ''
    const ts = t.created_at ?? 0
    const prev = groupEarliest.get(g)
    if (prev === undefined || ts < prev) {
      groupEarliest.set(g, ts)
    }
  }
  const multiGroup = groupEarliest.size > 1

  return [...tasks].sort((a, b) => {
    if (multiGroup) {
      const ga = a.agent_id ?? ''
      const gb = b.agent_id ?? ''
      if (ga !== gb) {
        const ea = groupEarliest.get(ga) ?? 0
        const eb = groupEarliest.get(gb) ?? 0
        if (Math.abs(ea - eb) > 1e-6) return ea - eb
        return ga.localeCompare(gb)
      }
    }

    const aHasPos = typeof a.position === 'number' && Number.isFinite(a.position)
    const bHasPos = typeof b.position === 'number' && Number.isFinite(b.position)
    if (aHasPos && bHasPos && a.position !== b.position) {
      return (a.position as number) - (b.position as number)
    }

    const timeDiff = (a.created_at ?? 0) - (b.created_at ?? 0)
    if (Math.abs(timeDiff) > 1e-6) return timeDiff
    const aNum = Number(a.id)
    const bNum = Number(b.id)
    if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) {
      return aNum - bNum
    }
    return String(a.id).localeCompare(String(b.id))
  })
}

/** 兼容后端秒级（time.time()）与毫秒级时间戳，统一转毫秒 */
export function toEpochMs(ts?: number | null): number | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  return ts < 1e12 ? ts * 1000 : ts
}

/** 紧凑等宽耗时格式化（不足 1 秒返回空串，避免 0s 闪烁噪音） */
export function formatTaskElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return ''
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}s`
  const mins = Math.floor(sec / 60)
  const remSec = sec % 60
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`
}

/** 计算单条任务的耗时标签：进行中实时递增，终态按 started_at → updated_at 结算 */
export function getTaskElapsedLabel(task: Task, nowMs: number): string {
  if (task.status === 'in_progress') {
    const startMs = toEpochMs(task.started_at ?? task.updated_at)
    if (startMs === null) return ''
    return formatTaskElapsed(Math.max(0, nowMs - startMs))
  }
  if (task.status === 'completed' || task.status === 'failed') {
    const startMs = toEpochMs(task.started_at)
    const endMs = toEpochMs(task.updated_at)
    if (startMs === null || endMs === null || endMs <= startMs) return ''
    return formatTaskElapsed(endMs - startMs)
  }
  return ''
}

// 安全行内代码/路径轻量高亮（纯 React 节点，无 dangerouslySetInnerHTML）
const DESC_CODE_TOKEN_RE =
  /(`[^`\n]+`|(?:[\w./-]+\/)?[\w.-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|css|scss|json|md|rs|toml|yaml|yml|sql|sh|ps1|html)|(?<![A-Za-z0-9_/-])(?:pytest|vitest|tsc|eslint|mypy|ruff|vite|npm|pnpm|cargo|uvicorn|playwright)(?![A-Za-z0-9_/-]))/g

export function renderTaskDescription(text: string): ReactNode[] {
  const parts: ReactNode[] = []
  let lastIndex = 0
  let keyIdx = 0

  for (const match of text.matchAll(DESC_CODE_TOKEN_RE)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) {
      parts.push(<Fragment key={`t-${keyIdx++}`}>{text.slice(lastIndex, idx)}</Fragment>)
    }
    const raw = match[0]
    const clean = raw.startsWith('`') && raw.endsWith('`') ? raw.slice(1, -1) : raw
    parts.push(
      <code key={`c-${keyIdx++}`} className="inline-tasks-code">
        {clean}
      </code>,
    )
    lastIndex = idx + raw.length
  }

  if (lastIndex < text.length) {
    parts.push(<Fragment key={`t-${keyIdx++}`}>{text.slice(lastIndex)}</Fragment>)
  }

  return parts.length > 0 ? parts : [text]
}

export default function InlineTasksPanel({ sid }: InlineTasksPanelProps) {
  const { tasks } = useSessionTasks(sid)

  const sortedTasks = useMemo(() => sortTasksDeterministically(tasks), [tasks])

  const allDone = useMemo(
    () =>
      sortedTasks.length > 0 &&
      sortedTasks.every(
        (t) => t.status === 'completed' || t.status === 'failed' || t.status === 'stale',
      ),
    [sortedTasks],
  )

  const allDoneAt = useTasksStore((s) => s.allDoneAt[sid])
  const markAllDone = useTasksStore((s) => s.markAllDone)
  const clearAllDone = useTasksStore((s) => s.clearAllDone)
  const collapsedOverride = useTasksStore((s) => s.collapsedBySession[sid])
  const setCollapsed = useTasksStore((s) => s.setCollapsed)
  const clearCollapsed = useTasksStore((s) => s.clearCollapsed)

  // 未手动干预时：≥6 条自动折成单行活态条，1–5 条默认展开
  const collapsed = collapsedOverride ?? (sortedTasks.length >= AUTO_COLLAPSE_THRESHOLD)

  useEffect(() => {
    if (allDone) markAllDone(sid)
    else clearAllDone(sid)
  }, [allDone, sid, markAllDone, clearAllDone])

  // 相位推进重渲染触发器
  const [phaseTick, setPhaseTick] = useState(0)

  const phase: Phase = useMemo(() => {
    if (!allDone || !allDoneAt) return 'normal'
    const elapsed = Date.now() - allDoneAt
    if (elapsed < FADE_OUT_MS) return 'fading'
    if (elapsed < FADE_OUT_MS + RECEIPT_HOLD_MS) return 'receipt'
    return 'gone'
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDone, allDoneAt, phaseTick])

  useEffect(() => {
    if (!allDoneAt || phase === 'gone') return
    const elapsed = Date.now() - allDoneAt
    const nextDelay =
      phase === 'fading'
        ? FADE_OUT_MS - elapsed + 20
        : FADE_OUT_MS + RECEIPT_HOLD_MS - elapsed + 20
    if (nextDelay <= 0) {
      const raf = window.requestAnimationFrame(() => setPhaseTick((n) => n + 1))
      return () => window.cancelAnimationFrame(raf)
    }
    const timer = window.setTimeout(() => setPhaseTick((n) => n + 1), nextDelay)
    return () => window.clearTimeout(timer)
  }, [allDoneAt, phase])

  const activeTasks = useMemo(
    () => sortedTasks.filter((t) => t.status === 'in_progress'),
    [sortedTasks],
  )
  const distinctOwners = useMemo(() => {
    const set = new Set<string>()
    for (const t of sortedTasks) {
      if (t.owner && t.owner.trim()) set.add(t.owner.trim())
    }
    return set
  }, [sortedTasks])
  const showOwnerBadge = distinctOwners.size > 1
  const activeTask = activeTasks[0] ?? null
  const extraActiveCount = Math.max(0, activeTasks.length - 1)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!activeTask || phase !== 'normal') return
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [activeTask, phase])

  // phase=gone 时归档后端终态任务并重置本会话折叠覆盖
  const archivedAtRef = useRef<number | null>(null)
  useEffect(() => {
    if (phase !== 'gone' || !allDoneAt || !sid) return
    if (archivedAtRef.current === allDoneAt) return
    archivedAtRef.current = allDoneAt
    clearCollapsed(sid)
    fetch(`${API_BASE}/tasks/ended?session_id=${encodeURIComponent(sid)}`, {
      method: 'DELETE',
    }).catch((e) => console.debug('[InlineTasksPanel] archive failed:', e))
  }, [phase, allDoneAt, sid, clearCollapsed])

  if (sortedTasks.length === 0 || phase === 'gone') return null

  const completedCount = sortedTasks.filter((t) => t.status === 'completed').length
  const total = sortedTasks.length
  const hasFailed = sortedTasks.some((t) => t.status === 'failed')

  // ── 完成回执态：轻薄单行托盘收束 ──
  if (phase === 'receipt') {
    const allSucceeded = completedCount === total
    return (
      <div className="inline-tasks-panel inline-tasks-panel--receipt" role="status">
        <div className="inline-tasks-receipt-left">
          <span className="inline-tasks-receipt-badge">
            <TaskStatusIcon status={allSucceeded ? 'completed' : 'failed'} />
          </span>
          <span className="inline-tasks-receipt-text">
            {allSucceeded ? `全部 ${total} 项任务已完成` : '任务执行已结束'}
          </span>
        </div>
        <span className="inline-tasks-counter">
          {completedCount} / {total}
        </span>
      </div>
    )
  }

  const firstPendingTask = sortedTasks.find((t) => t.status === 'pending') ?? null
  const firstFailedTask = sortedTasks.find((t) => t.status === 'failed') ?? null
  const activeElapsed = activeTask ? getTaskElapsedLabel(activeTask, nowMs) : ''

  return (
    <div
      className={[
        'inline-tasks-panel',
        collapsed ? 'is-collapsed' : '',
        phase === 'fading' ? 'inline-tasks-panel--fading' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <button
        type="button"
        className="inline-tasks-header"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(sid, !collapsed)}
      >
        <div className="inline-tasks-header-left">
          {collapsed ? (
            activeTask ? (
              <>
                <TaskStatusIcon status="in_progress" />
                <span className="inline-tasks-header-active">{activeTask.title}</span>
                {extraActiveCount > 0 && (
                  <span className="inline-tasks-header-more">+{extraActiveCount}</span>
                )}
              </>
            ) : firstPendingTask ? (
              <>
                <ProgressRing done={completedCount} total={total} hasFailed={false} />
                <span className="inline-tasks-header-active">{firstPendingTask.title}</span>
              </>
            ) : firstFailedTask ? (
              <>
                <TaskStatusIcon status="failed" />
                <span className="inline-tasks-header-active is-failed">
                  {firstFailedTask.title}
                </span>
              </>
            ) : (
              <>
                <ProgressRing done={completedCount} total={total} hasFailed={hasFailed} />
                <span className="inline-tasks-header-title">执行计划</span>
              </>
            )
          ) : (
            <>
              <ProgressRing
                done={completedCount}
                total={total}
                hasFailed={hasFailed && !activeTask}
              />
              <span className="inline-tasks-header-title">
                {allDone
                  ? completedCount === total
                    ? '全部任务已完成'
                    : '任务已结束'
                  : '执行计划'}
              </span>
            </>
          )}
        </div>

        <div className="inline-tasks-header-right">
          {collapsed && activeElapsed && (
            <span className="inline-tasks-header-elapsed">{activeElapsed}</span>
          )}
          <span className="inline-tasks-counter">
            {completedCount} / {total}
          </span>
          <ChevronUp
            size={14}
            strokeWidth={2}
            className={`inline-tasks-chevron${collapsed ? ' is-collapsed' : ''}`}
            aria-hidden="true"
          />
        </div>
      </button>

      <div className={`inline-tasks-body-wrap${collapsed ? ' is-collapsed' : ''}`}>
        <div className="inline-tasks-body-inner">
          <div className="inline-tasks-list" role="list" aria-label="任务执行计划">
            {sortedTasks.map((task, idx) => {
              const isLast = idx === sortedTasks.length - 1
              return (
                <TaskRow
                  key={task.id}
                  task={task}
                  index={idx}
                  isLast={isLast}
                  elapsedLabel={getTaskElapsedLabel(task, nowMs)}
                  showOwner={showOwnerBadge}
                />
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

// ─────── 单行任务 ─────────

function TaskRow({
  task,
  index,
  isLast,
  elapsedLabel,
  showOwner = false,
}: {
  task: Task
  index: number
  isLast: boolean
  elapsedLabel: string
  showOwner?: boolean
}) {
  const isRun = task.status === 'in_progress'
  const showDesc = isRun && Boolean(task.description)

  return (
    <div
      role="listitem"
      className={[
        'inline-tasks-row',
        `inline-tasks-row--${task.status}`,
        isLast ? 'is-last' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{ ['--i' as string]: index }}
    >
      <div className="inline-tasks-icon-slot" aria-hidden="true">
        <TaskStatusIcon status={task.status} />
      </div>

      <div className="inline-tasks-main">
        <div className="inline-tasks-row-head">
          <div className="inline-tasks-title">
            {task.title}
            {showOwner && task.owner && (
              <span className="inline-tasks-elapsed" style={{ marginLeft: 6 }}>
                @{task.owner}
              </span>
            )}
          </div>
          {elapsedLabel && <span className="inline-tasks-elapsed">{elapsedLabel}</span>}
        </div>
        <div className={`inline-tasks-desc-wrap${showDesc ? ' is-open' : ''}`}>
          <div className="inline-tasks-desc-inner">
            {task.description && (
              <div className="inline-tasks-desc">
                {renderTaskDescription(task.description)}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// ─────── 顶部微型进度环（15px）─────────

function ProgressRing({
  done,
  total,
  hasFailed,
}: {
  done: number
  total: number
  hasFailed: boolean
}) {
  if (total > 0 && done >= total) {
    return <TaskStatusIcon status="completed" />
  }
  if (hasFailed && done < total) {
    return <TaskStatusIcon status="failed" />
  }
  const r = 6.5
  const circumference = 2 * Math.PI * r
  const ratio = total > 0 ? Math.min(1, Math.max(0, done / total)) : 0
  const offset = circumference * (1 - ratio)

  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 18 18"
      fill="none"
      className="inline-tasks-progress-ring"
      aria-hidden="true"
    >
      <circle cx="9" cy="9" r={r} className="inline-tasks-ring-track" strokeWidth="1.8" />
      <circle
        cx="9"
        cy="9"
        r={r}
        className="inline-tasks-ring-fill"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeDasharray={circumference.toFixed(2)}
        strokeDashoffset={offset.toFixed(2)}
      />
    </svg>
  )
}

// ─────── 状态图标（15px 轻量清透矢量，对齐图三呼吸感）─────────

function TaskStatusIcon({ status }: { status: TaskStatus }) {
  switch (status) {
    case 'pending':
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          className="inline-tasks-icon inline-tasks-icon--pending"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      )
    case 'in_progress':
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          className="inline-tasks-icon inline-tasks-icon--in_progress"
          aria-hidden="true"
        >
          <circle
            cx="12"
            cy="12"
            r="8.5"
            className="inline-tasks-spinner-track"
            strokeWidth="1.9"
          />
          <circle
            cx="12"
            cy="12"
            r="8.5"
            className="inline-tasks-spinner-arc"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeDasharray="18 40"
          />
        </svg>
      )
    case 'completed':
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          className="inline-tasks-icon inline-tasks-icon--completed"
          aria-hidden="true"
        >
          <circle
            cx="12"
            cy="12"
            r="8.5"
            className="inline-tasks-done-ring"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path
            d="M8.4 12.3l2.4 2.4 5-5.2"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="inline-tasks-check-draw"
            pathLength={20}
          />
        </svg>
      )
    case 'failed':
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          className="inline-tasks-icon inline-tasks-icon--failed"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.6" />
          <path
            d="M9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'stale':
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          className="inline-tasks-icon inline-tasks-icon--stale"
          aria-hidden="true"
        >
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
    default:
      return null
  }
}
