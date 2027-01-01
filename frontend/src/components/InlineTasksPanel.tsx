/**
 * InlineTasksPanel — 贴合输入框上沿的轻量可折叠任务进度托盘（方案 B 减重版）
 *
 * 设计语言：与新版 AskUserQuestionCard、底部 composer-shell 同源的极简细线托盘。
 *   - 严格保序：按 created_at 升序 + 数字 id 兜底稳定排序（同毫秒连续创建不乱序，
 *     任务开始执行后也不跳到顶部打乱 1→2→3 计划顺序）
 *   - 智能默认折叠：1–5 条默认展开，≥ 6 条自动折叠成 36px 单行活态条（避免吃掉视口），
 *     用户点击顶栏可随时切换并按 sid 记忆选择
 *   - 极致减重：零阴影细线白卡、无边框轻柔活跃底纹、轻圈勾标、无删除线、逐行精准连线
 *   - allDone 生命周期：0.26s 完结确认 → 0.26s 就地收缩成「N/M 步骤」胶囊 →
 *     发布起点坐标交棒给正文 ArchivedTasksBadge 执行 FLIP 飞入归位并清理终态任务
 */

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronUp } from 'lucide-react'
import { API_BASE } from '../api/base'
import { useI18n } from '../i18n'
import { useSessionTasks } from '../hooks/useSessionTasks'
import {
  useTasksStore,
  type Task,
  type TaskDockRect,
  type TaskStatus,
} from '../stores/tasksStore'

interface InlineTasksPanelProps {
  sid: string
}

export const CONFIRM_HOLD_MS = 260
export const MORPH_TO_PILL_MS = 260
/** 任务条数达到此阈值且用户未手动展开时，默认折成 36px 单行条避免侵占对话视口 */
export const AUTO_COLLAPSE_THRESHOLD = 6

type Phase = 'normal' | 'confirm' | 'morphing' | 'gone'

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function readValidRect(el: HTMLElement | null): TaskDockRect | null {
  if (!el) return null
  const r = el.getBoundingClientRect()
  if (!Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
    return null
  }
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

/** 构造与 ArchivedTasksBadge 同口径的批次交接指纹（completed/total + 稳定排序标题） */
export function buildTaskBatchDockKey(tasks: Task[]): string {
  const sorted = sortTasksDeterministically(tasks)
  const completedCount = sorted.filter((t) => t.status === 'completed').length
  const titles = sorted.map((t) => t.title.trim().toLowerCase()).join('\u001f')
  return `${completedCount}/${sorted.length}:${titles}`
}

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
  const { t } = useI18n()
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
  const startDockHandoff = useTasksStore((s) => s.startDockHandoff)
  const launchDockFlight = useTasksStore((s) => s.launchDockFlight)
  const clearDockHandoff = useTasksStore((s) => s.clearDockHandoff)

  // 未手动干预时：≥6 条自动折成单行活态条，1–5 条默认展开
  const collapsed = collapsedOverride ?? (sortedTasks.length >= AUTO_COLLAPSE_THRESHOLD)

  const completedCount = useMemo(
    () => sortedTasks.filter((t) => t.status === 'completed').length,
    [sortedTasks],
  )
  const total = sortedTasks.length
  const hasFailed = useMemo(() => sortedTasks.some((t) => t.status === 'failed'), [sortedTasks])
  const batchKey = useMemo(() => buildTaskBatchDockKey(sortedTasks), [sortedTasks])

  useEffect(() => {
    if (allDone) {
      markAllDone(sid)
    } else {
      clearAllDone(sid)
      // 仅在新批次（非空未完成任务）开启时清空交接态；
      // 避免 DELETE /tasks/ended 把 tasks 清空成 [] 时误杀正在飞行的胶囊交接。
      if (sortedTasks.length > 0) {
        clearDockHandoff(sid)
      }
    }
  }, [allDone, sortedTasks.length, sid, markAllDone, clearAllDone, clearDockHandoff])

  // 相位推进重渲染触发器
  const [phaseTick, setPhaseTick] = useState(0)

  const phase: Phase = useMemo(() => {
    if (!allDone || !allDoneAt) return 'normal'
    const elapsed = Date.now() - allDoneAt
    if (elapsed < CONFIRM_HOLD_MS) return 'confirm'
    if (elapsed < CONFIRM_HOLD_MS + MORPH_TO_PILL_MS) return 'morphing'
    return 'gone'
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDone, allDoneAt, phaseTick])

  const panelRef = useRef<HTMLDivElement | null>(null)
  const morphPillRef = useRef<HTMLDivElement | null>(null)
  const preMorphRectRef = useRef<TaskDockRect | null>(null)
  const preMorphStyleRef = useRef<{ backgroundColor: string; borderColor: string } | null>(null)
  const lastMorphRectRef = useRef<TaskDockRect | null>(null)
  const launchedAtRef = useRef<number | null>(null)

  const fireLaunchIfNeeded = (sourceRect: TaskDockRect | null) => {
    if (!allDoneAt || !sid) return
    if (launchedAtRef.current === allDoneAt) return
    launchedAtRef.current = allDoneAt
    launchDockFlight(sid, {
      id: allDoneAt,
      batchKey,
      sourceRect,
      completedCount,
      totalCount: total,
      hasFailed,
    })
  }

  // 进入 confirm/morphing 阶段时通知 store 启动交接，让正文里刚落锁的胶囊先占坑隐身等待起飞
  useEffect(() => {
    if (!allDone || !allDoneAt || !sid || phase === 'gone') return
    startDockHandoff(sid, {
      id: allDoneAt,
      batchKey,
      completedCount,
      totalCount: total,
      hasFailed,
    })
  }, [allDone, allDoneAt, sid, phase, batchKey, completedCount, total, hasFailed, startDockHandoff])

  // 在 normal / confirm 阶段记录面板真实几何尺寸，供进入 morphing 时平滑收缩为胶囊
  useLayoutEffect(() => {
    if (phase !== 'normal' && phase !== 'confirm') return
    const el = panelRef.current
    const rect = readValidRect(el)
    if (rect && el) {
      preMorphRectRef.current = rect
      const cs = window.getComputedStyle(el)
      preMorphStyleRef.current = {
        backgroundColor: cs.backgroundColor,
        borderColor: cs.borderColor,
      }
    }
  }, [phase, sortedTasks.length, collapsed])

  // morphing 阶段：将面板外框像素级平滑收缩为紧凑「N/M 步骤」胶囊
  useLayoutEffect(() => {
    if (phase !== 'morphing') return
    const pillEl = morphPillRef.current
    if (!pillEl) return
    const toRect = readValidRect(pillEl)
    if (toRect) {
      lastMorphRectRef.current = toRect
    }
    const fromRect = preMorphRectRef.current
    if (
      !fromRect ||
      !toRect ||
      prefersReducedMotion() ||
      typeof pillEl.animate !== 'function'
    ) {
      return
    }

    const cs = window.getComputedStyle(pillEl)
    const fromBg = preMorphStyleRef.current?.backgroundColor || cs.backgroundColor
    const fromBorder = preMorphStyleRef.current?.borderColor || 'transparent'

    const anim = pillEl.animate(
      [
        {
          width: `${fromRect.width}px`,
          height: `${fromRect.height}px`,
          borderRadius: '14px',
          backgroundColor: fromBg,
          borderColor: fromBorder,
          paddingLeft: '13px',
          paddingRight: '13px',
          opacity: 0.96,
        },
        {
          width: `${toRect.width}px`,
          height: `${toRect.height}px`,
          borderRadius: cs.borderRadius || '8px',
          backgroundColor: cs.backgroundColor,
          borderColor: 'transparent',
          paddingLeft: cs.paddingLeft || '9px',
          paddingRight: cs.paddingRight || '9px',
          opacity: 1,
        },
      ],
      {
        duration: MORPH_TO_PILL_MS - 20,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'none',
      },
    )

    return () => {
      anim.cancel()
    }
  }, [phase, allDoneAt])

  useEffect(() => {
    if (!allDoneAt || phase === 'gone') return
    const elapsed = Date.now() - allDoneAt
    const nextDelay =
      phase === 'confirm'
        ? CONFIRM_HOLD_MS - elapsed + 16
        : CONFIRM_HOLD_MS + MORPH_TO_PILL_MS - elapsed + 16

    const advance = () => {
      if (phase === 'confirm') {
        const el = panelRef.current
        const rect = readValidRect(el)
        if (rect && el) {
          preMorphRectRef.current = rect
          const cs = window.getComputedStyle(el)
          preMorphStyleRef.current = {
            backgroundColor: cs.backgroundColor,
            borderColor: cs.borderColor,
          }
        }
      } else if (phase === 'morphing') {
        // 必须在卸载 morphPillRef 之前的同一拍读取最终胶囊坐标并交棒起飞
        const launchRect = readValidRect(morphPillRef.current) ?? lastMorphRectRef.current
        fireLaunchIfNeeded(launchRect)
      }
      setPhaseTick((n) => n + 1)
    }

    if (nextDelay <= 0) {
      const raf = window.requestAnimationFrame(advance)
      return () => window.cancelAnimationFrame(raf)
    }
    const timer = window.setTimeout(advance, nextDelay)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDoneAt, phase, sid, batchKey, completedCount, total, hasFailed])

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

  // phase=gone 时补发交接兜底（如跨页重挂已超 520ms）、归档后端终态任务并重置本会话折叠覆盖
  const archivedAtRef = useRef<number | null>(null)
  useEffect(() => {
    if (phase !== 'gone' || !allDoneAt || !sid) return
    fireLaunchIfNeeded(lastMorphRectRef.current)
    if (archivedAtRef.current === allDoneAt) return
    archivedAtRef.current = allDoneAt
    clearCollapsed(sid)
    fetch(`${API_BASE}/tasks/ended?session_id=${encodeURIComponent(sid)}`, {
      method: 'DELETE',
    }).catch((e) => console.debug('[InlineTasksPanel] archive failed:', e))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, allDoneAt, sid, clearCollapsed])

  if (sortedTasks.length === 0 || phase === 'gone') return null

  // ── 胶囊收缩态：原地折成与正文归档胶囊同源的「N/M 步骤」小胶囊，准备起飞归位 ──
  if (phase === 'morphing') {
    const allSucceeded = completedCount === total && !hasFailed
    return (
      <div className="inline-tasks-morph-wrap" role="status" aria-live="polite">
        <div
          ref={morphPillRef}
          className={`inline-tasks-morph-pill${hasFailed ? ' has-failed' : ''}`}
        >
          <span
            className={`inline-tasks-morph-pill-ring${
              allSucceeded ? ' is-done' : hasFailed ? ' is-failed' : ''
            }`}
            aria-hidden="true"
          >
            <svg width="13" height="13" viewBox="0 0 18 18" fill="none">
              <circle cx="9" cy="9" r="6.6" stroke="currentColor" strokeWidth="1.9" />
            </svg>
          </span>
          <span className="inline-tasks-morph-pill-label">
            {t('chatx.tasks.stepsPill', { completed: completedCount, total })}
          </span>
        </div>
      </div>
    )
  }

  const firstPendingTask = sortedTasks.find((t) => t.status === 'pending') ?? null
  const firstFailedTask = sortedTasks.find((t) => t.status === 'failed') ?? null
  const activeElapsed = activeTask ? getTaskElapsedLabel(activeTask, nowMs) : ''

  return (
    <div
      ref={panelRef}
      className={[
        'inline-tasks-panel',
        collapsed ? 'is-collapsed' : '',
        phase === 'confirm' ? 'inline-tasks-panel--confirm' : '',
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
                <span className="inline-tasks-header-title">{t('chatx.tasks.planTitle')}</span>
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
                    ? t('chatx.tasks.allDone')
                    : t('chatx.tasks.ended')
                  : t('chatx.tasks.planTitle')}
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
          <div className="inline-tasks-list" role="list" aria-label={t('chatx.tasks.planListAria')}>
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
