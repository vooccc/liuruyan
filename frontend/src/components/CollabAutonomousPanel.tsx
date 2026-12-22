import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Clock,
  FileText,
  GitBranch,
  Infinity as InfinityIcon,
  Layers,
  Pause,
  Play,
  Plus,
  Send,
  Sparkles,
  Square,
  X,
} from 'lucide-react'
import type { Agent } from '../api/chat'
import {
  getCollabRunArtifactText,
  type CollabMemberTraceResponse,
  type CollabRunView,
  type ResumeCollabRunOptions,
} from '../api/collabRuns'
import type { MemberLiveState } from '../stores/collabAutonomousStore'
import CollabMemberInspector, { type CanvasMode } from './CollabMemberInspector'
import CollabSeatStage from './CollabSeatStage'
import '../styles/collabAutonomous.css'

const SPLIT_STORAGE_KEY = 'lry_collab_mc_split_pct'
const DEFAULT_LEFT_PCT = 40
const MIN_LEFT_PCT = 25
const MAX_LEFT_PCT = 62

interface CollabAutonomousPanelProps {
  run: CollabRunView
  expanded: boolean
  agents?: Agent[]
  memberLive?: Record<string, MemberLiveState>
  memberTraces?: Record<string, CollabMemberTraceResponse>
  permissionDialog?: ReactNode
  onToggleExpanded: (next: boolean) => void
  onStartNewRun?: () => void
  onLoadMemberTrace?: (agentId: string) => Promise<void>
  onPauseRun: () => Promise<void>
  onResumeRun: (options?: ResumeCollabRunOptions) => Promise<void>
  onStopRun: () => Promise<void>
  onToggleMemberPause: (agentId: string, currentlyPaused: boolean) => Promise<void>
  onSendInterjection: (content: string, targetId?: string | null) => Promise<void>
  onSubmitDecision: (answer: string, decisionId?: string) => Promise<void>
  onMarkSeen: () => Promise<void>
}

function loadSavedSplitPct(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed) && parsed >= MIN_LEFT_PCT && parsed <= MAX_LEFT_PCT) {
      return parsed
    }
  } catch {
    /* ignore storage errors */
  }
  return DEFAULT_LEFT_PCT
}

function formatClock(ts: number): string {
  if (!ts) return '--:--'
  const d = new Date(ts * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(0)}K`
  return String(n)
}

function formatBytes(n: number): string {
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function cleanPlainPreview(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const TASK_STATUS_LABELS: Record<string, string> = {
  open: '待认领',
  in_progress: '进行中',
  completed: '已完成',
  blocked: '阻塞',
}

export default function CollabAutonomousPanel({
  run,
  expanded,
  agents = [],
  memberLive = {},
  memberTraces = {},
  permissionDialog,
  onToggleExpanded,
  onStartNewRun,
  onLoadMemberTrace,
  onPauseRun,
  onResumeRun,
  onStopRun,
  onToggleMemberPause,
  onSendInterjection,
  onSubmitDecision,
  onMarkSeen,
}: CollabAutonomousPanelProps) {
  const [leftTab, setLeftTab] = useState<'artifacts' | 'tasks' | 'collab' | 'stream'>(() =>
    run.phase === 'completed' || run.artifacts.length > 0 ? 'artifacts' : 'tasks',
  )
  const [digestOpen, setDigestOpen] = useState(false)
  const [timelineFilter, setTimelineFilter] = useState<'all' | 'message' | 'task' | 'artifact' | 'system'>('all')
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(
    () =>
      run.members.find((m) => m.status === 'running')?.agent_id ||
      run.lead_id ||
      run.members[0]?.agent_id ||
      null,
  )
  const [canvasMode, setCanvasMode] = useState<CanvasMode>(() =>
    run.phase === 'completed' && run.final_summary ? 'delivery' : 'member',
  )
  const [activeArtifact, setActiveArtifact] = useState<{
    name: string
    content: string
    loading?: boolean
  } | null>(null)
  const [loadingTraceFor, setLoadingTraceFor] = useState<string | null>(null)
  const [interjectTarget, setInterjectTarget] = useState<string>('')
  const [interjectText, setInterjectText] = useState('')
  const [busyAction, setBusyAction] = useState(false)

  // Resizable split pane + maximize toggle
  const [leftPct, setLeftPct] = useState<number>(loadSavedSplitPct)
  const [isDraggingSplit, setIsDraggingSplit] = useState(false)
  const [rightMaximized, setRightMaximized] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const commandInputRef = useRef<HTMLInputElement | null>(null)
  const prevPhaseRef = useRef(run.phase)

  // When a live run transitions into completed, smoothly present Final Delivery in the right canvas
  useEffect(() => {
    if (prevPhaseRef.current !== 'completed' && run.phase === 'completed' && run.final_summary) {
      setCanvasMode('delivery')
      setLeftTab('artifacts')
    }
    prevPhaseRef.current = run.phase
  }, [run.phase, run.final_summary])

  // Close unread digest if run switches or unread count clears
  useEffect(() => {
    if (run.unread_milestones <= 0) {
      setDigestOpen(false)
    }
  }, [run.run_id, run.unread_milestones])

  const cachePct = Math.round((run.usage.total.cache_hit_rate || 0) * 100)
  const isPartialDelivery =
    run.phase === 'completed' && run.completion_kind === 'partial'
  const collaborations = run.collaborations
  const collabBadgeCount =
    (collaborations?.exchanges.length || 0) + (collaborations?.active_waits.length || 0)
  const staleReferences = run.stale_references || []
  const isTerminal =
    run.phase === 'completed' || run.phase === 'cancelled' || run.phase === 'failed'
  const budgetMax = run.usage.limits.max_budget_tokens
  const budgetUsed = run.usage.total.budget_tokens
  const budgetPct = budgetMax > 0 ? Math.min(100, Math.round((budgetUsed / budgetMax) * 100)) : 0
  const pauseText = run.usage.exhausted_reason || run.pause_reason || ''
  const isTokenBudgetPaused =
    run.phase === 'paused' && (pauseText.includes('预算') || pauseText.includes('tokens'))
  const isWallTimePaused =
    run.phase === 'paused' && (pauseText.includes('运行时间') || pauseText.includes('时间已达'))
  const isLimitPaused =
    isTokenBudgetPaused ||
    isWallTimePaused ||
    (run.phase === 'paused' && Boolean(run.usage.exhausted_reason))

  const resolvedMemberId = useMemo(() => {
    if (selectedMemberId && run.members.some((m) => m.agent_id === selectedMemberId)) {
      return selectedMemberId
    }
    return (
      run.members.find((m) => m.status === 'running')?.agent_id ||
      run.lead_id ||
      run.members[0]?.agent_id ||
      null
    )
  }, [selectedMemberId, run.members, run.lead_id])

  const selectedMember = useMemo(
    () => run.members.find((m) => m.agent_id === resolvedMemberId) || null,
    [run.members, resolvedMemberId],
  )

  const selectedAgent = useMemo(
    () => (resolvedMemberId ? agents.find((a) => a.id === resolvedMemberId) : undefined),
    [agents, resolvedMemberId],
  )

  useEffect(() => {
    if (!expanded || !resolvedMemberId || !onLoadMemberTrace) return
    let cancelled = false
    setLoadingTraceFor(resolvedMemberId)
    void onLoadMemberTrace(resolvedMemberId).finally(() => {
      if (!cancelled) setLoadingTraceFor((cur) => (cur === resolvedMemberId ? null : cur))
    })
    return () => {
      cancelled = true
    }
  }, [expanded, run.run_id, resolvedMemberId, onLoadMemberTrace])

  // Pointer drag resize for center split divider
  const handleResizerPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const bodyEl = bodyRef.current
    if (!bodyEl) return
    setIsDraggingSplit(true)

    let latestPct = leftPct
    const handleMove = (ev: PointerEvent) => {
      const rect = bodyEl.getBoundingClientRect()
      if (rect.width <= 0) return
      const raw = ((ev.clientX - rect.left) / rect.width) * 100
      latestPct = Math.round(Math.min(MAX_LEFT_PCT, Math.max(MIN_LEFT_PCT, raw)) * 10) / 10
      setLeftPct(latestPct)
    }
    const handleUp = () => {
      setIsDraggingSplit(false)
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleUp)
      try {
        window.localStorage.setItem(SPLIT_STORAGE_KEY, String(latestPct))
      } catch {
        /* ignore */
      }
    }
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleUp)
  }, [leftPct])

  const handleResizerDoubleClick = useCallback(() => {
    setLeftPct(DEFAULT_LEFT_PCT)
    try {
      window.localStorage.setItem(SPLIT_STORAGE_KEY, String(DEFAULT_LEFT_PCT))
    } catch {
      /* ignore */
    }
  }, [])

  const handleSelectMember = (agentId: string) => {
    setSelectedMemberId(agentId)
    setCanvasMode('member')
    setRightMaximized(false)
  }

  const handleOpenArtifact = async (name: string) => {
    setCanvasMode('artifact')
    setActiveArtifact({ name, content: '', loading: true })
    try {
      const content = await getCollabRunArtifactText(run.run_id, name)
      setActiveArtifact({ name, content, loading: false })
    } catch (err) {
      setActiveArtifact({
        name,
        content: err instanceof Error ? err.message : '读取制品失败',
        loading: false,
      })
    }
  }

  const handleFocusDirectMessage = (agentId: string) => {
    setInterjectTarget(agentId)
    commandInputRef.current?.focus()
  }

  const handleSendInterjection = async () => {
    const trimmed = interjectText.trim()
    if (!trimmed || busyAction) return
    setBusyAction(true)
    try {
      await onSendInterjection(trimmed, interjectTarget || null)
      setInterjectText('')
    } finally {
      setBusyAction(false)
    }
  }

  const handleDecisionSubmit = async (answer: string, decisionId?: string) => {
    setBusyAction(true)
    try {
      await onSubmitDecision(answer, decisionId)
    } finally {
      setBusyAction(false)
    }
  }

  // Collapsed lightweight top status bar
  if (!expanded) {
    return (
      <div
        className={`collab-auto-banner${run.needs_user_attention ? ' is-attention' : ''}`}
        data-testid="collab-auto-banner"
      >
        <div className="collab-auto-banner-left">
          <span className={`collab-auto-dot is-${run.phase}`} aria-hidden="true" />
          <span className="collab-auto-phase-tag">{run.phase_label}</span>
          <span className="collab-auto-headline" title={run.headline}>
            {run.headline}
          </span>
        </div>
        <div className="collab-auto-banner-right">
          {run.unread_milestones > 0 && (
            <span className="collab-auto-pill is-unread">
              你离开后 {run.unread_milestones}
            </span>
          )}
          {run.usage.total.input_tokens > 0 && (
            <span className="collab-auto-pill" title="Prompt Cache 命中率">
              KV {cachePct}%
            </span>
          )}
          <button
            type="button"
            className={`mc-btn${run.needs_user_attention ? ' is-primary' : ''}`}
            onClick={() => onToggleExpanded(true)}
          >
            <span>{run.needs_user_attention ? '查看并处理' : '展开指挥舱'}</span>
            <ChevronDown size={13} />
          </button>
        </div>
      </div>
    )
  }

  const filteredTimeline = run.timeline
    .filter((ev) => timelineFilter === 'all' || ev.category === timelineFilter)
    .slice(-50)
    .reverse()

  const telemetryTooltip = [
    `任务完成：${run.counts.tasks_completed}/${run.counts.tasks_total}`,
    `唤醒次数：${run.usage.total.wakes}`,
    `KV 加权预算：${budgetUsed.toLocaleString()} / ${budgetMax > 0 ? budgetMax.toLocaleString() : '不限'} tokens`,
    `原始输入：${run.usage.total.input_tokens.toLocaleString()}（缓存命中 ${cachePct}%）`,
  ].join('\n')

  return (
    <section
      className={`mc-workbench${isDraggingSplit ? ' is-resizing' : ''}`}
      data-testid="collab-auto-workbench"
    >
      {/* 1. Single-Row Minimal Command Strip */}
      <header className="mc-command-strip">
        <div className="mc-strip-left">
          <span className={`collab-auto-dot is-${run.phase}${isPartialDelivery ? ' is-partial' : ''}`} />
          <span className={`mc-phase-pill is-${run.phase}${isPartialDelivery ? ' is-partial' : ''}`}>
            {run.phase_label}
          </span>
          <h3 className="mc-strip-goal" title={run.headline}>
            {run.phase === 'paused' || run.phase === 'waiting_user' || isPartialDelivery
              ? run.headline
              : run.goal}
          </h3>
        </div>

        <div className="mc-strip-right">
          {run.unread_milestones > 0 && (
            <button
              type="button"
              className={`mc-unread-btn${digestOpen ? ' is-open' : ''}`}
              data-testid="mc-unread-toggle"
              aria-expanded={digestOpen}
              onClick={() => setDigestOpen((v) => !v)}
              title="查看你离开后的关键更新摘要"
            >
              新动态 {run.unread_milestones}
              {digestOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
          )}

          <div
            className={`mc-telemetry-pill${budgetMax > 0 && budgetPct >= 95 ? ' is-danger' : budgetMax > 0 && budgetPct >= 80 ? ' is-warn' : ''}`}
            title={telemetryTooltip}
          >
            <span>任务 {run.counts.tasks_completed}/{run.counts.tasks_total}</span>
            <span className="mc-sep">·</span>
            <span>
              {formatTokens(budgetUsed)}
              {budgetMax > 0 ? `/${formatTokens(budgetMax)}` : ''}
            </span>
            <span className="mc-sep">·</span>
            <span className="mc-budget-kv">KV {cachePct}%</span>
          </div>

          <div className="mc-strip-controls">
            {run.phase === 'running' && (
              <button type="button" className="mc-btn" onClick={() => { void onPauseRun() }}>
                <Pause size={12} /> 暂停
              </button>
            )}
            {(run.phase === 'paused' || run.phase === 'failed') && (
              <>
                <button
                  type="button"
                  className="mc-btn is-primary"
                  onClick={() => {
                    void onResumeRun(isTokenBudgetPaused ? { add_budget_tokens: 500_000 } : undefined)
                  }}
                >
                  <Play size={12} />{' '}
                  {isTokenBudgetPaused
                    ? '续 500K 继续'
                    : isWallTimePaused
                      ? '续 30 分钟继续'
                      : '继续'}
                </button>
                {isLimitPaused && (
                  <button
                    type="button"
                    className="mc-btn"
                    onClick={() => { void onResumeRun({ unlimited_budget: true }) }}
                    title="解除本轮预算与时长上限并立即继续执行"
                  >
                    <InfinityIcon size={12} /> 不限上限
                  </button>
                )}
              </>
            )}
            {!isTerminal && (
              <button type="button" className="mc-btn is-danger" onClick={() => { void onStopRun() }}>
                <Square size={11} /> 终止
              </button>
            )}
            {isTerminal && onStartNewRun && (
              <button
                type="button"
                className="mc-btn"
                onClick={onStartNewRun}
                title="收起本轮并切到新课题自主协作输入"
              >
                <Plus size={12} /> 新协作
              </button>
            )}
            <button type="button" className="mc-btn is-ghost" onClick={() => onToggleExpanded(false)}>
              收起 <ChevronUp size={13} />
            </button>
          </div>
        </div>
      </header>

      {/* Collapsible "Since You Left" Digest (inspect before marking read) */}
      {digestOpen && run.unread_milestones > 0 && (
        <div className="mc-unread-digest" data-testid="mc-unread-digest">
          <div className="mc-unread-digest-head">
            <div className="mc-unread-digest-title">
              <span>你离开后 · {run.unread_milestones} 项更新</span>
              <span className={`mc-digest-status${run.needs_user_attention ? ' is-warn' : ''}`}>
                {run.phase_label} · {run.needs_user_attention ? '需要你关注' : '无需操作'}
              </span>
            </div>
            <button
              type="button"
              className="mc-icon-btn"
              aria-label="收起未读摘要"
              onClick={() => setDigestOpen(false)}
            >
              <X size={13} />
            </button>
          </div>

          <div className="mc-unread-digest-list">
            {run.since_last_seen.length === 0 ? (
              <div className="mc-empty-hint">暂无里程碑摘要，可切到动态查看完整记录。</div>
            ) : (
              run.since_last_seen.map((ev) => {
                const artRefs = Array.isArray(ev.data?.artifact_refs)
                  ? (ev.data.artifact_refs as string[])
                  : typeof ev.data?.name === 'string' && ev.type === 'artifact.written'
                    ? [ev.data.name as string]
                    : []
                return (
                  <div key={ev.seq} className="mc-digest-row">
                    <span className="mc-digest-time">{formatClock(ev.ts)}</span>
                    <div className="mc-digest-body">
                      <div className="mc-digest-row-title">{ev.title}</div>
                      {ev.detail && (
                        <div className="mc-digest-row-detail">{cleanPlainPreview(ev.detail)}</div>
                      )}
                      {artRefs.length > 0 && (
                        <div className="mc-art-chip-row">
                          {artRefs.slice(0, 3).map((ref) => (
                            <button
                              key={ref}
                              type="button"
                              className="mc-art-chip"
                              onClick={() => {
                                void handleOpenArtifact(ref)
                                setDigestOpen(false)
                              }}
                            >
                              <FileText size={10} /> {ref}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>

          <div className="mc-unread-digest-foot">
            <span className="mc-digest-foot-note">
              {run.unread_milestones > run.since_last_seen.length
                ? `展示最新 ${run.since_last_seen.length} 条关键变化（共 ${run.unread_milestones} 项未读）`
                : `共 ${run.unread_milestones} 项未读里程碑`}
            </span>
            <div className="mc-digest-foot-actions">
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={() => {
                  setLeftTab('stream')
                  setRightMaximized(false)
                  setDigestOpen(false)
                }}
              >
                查看全部动态
              </button>
              <button
                type="button"
                className="mc-btn is-primary"
                data-testid="mc-mark-seen-btn"
                onClick={() => {
                  void onMarkSeen()
                  setDigestOpen(false)
                }}
              >
                <Check size={12} /> 标为已看
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2. Resizable Master-Detail Split Body */}
      <div
        ref={bodyRef}
        className={`mc-body${rightMaximized ? ' is-right-maximized' : ''}`}
      >
        {!rightMaximized && (
          <>
            <div
              className="mc-stage-col"
              style={{ flex: `0 0 ${leftPct}%` }}
            >
              <CollabSeatStage
                members={run.members}
                agents={agents}
                selectedMemberId={resolvedMemberId}
                inspectorShowingMember={canvasMode === 'member'}
                runPhase={run.phase}
                memberLive={memberLive}
                onSelectMember={handleSelectMember}
              />

              <div className="mc-stage-subbar">
                <div className="mc-subtabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={leftTab === 'artifacts'}
                    className={`mc-seg-btn${leftTab === 'artifacts' ? ' is-active' : ''}`}
                    onClick={() => setLeftTab('artifacts')}
                  >
                    <FileText size={12} /> 交付 ({run.artifacts.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={leftTab === 'tasks'}
                    className={`mc-seg-btn${leftTab === 'tasks' ? ' is-active' : ''}`}
                    onClick={() => setLeftTab('tasks')}
                  >
                    <Layers size={12} /> 任务 ({run.counts.tasks_completed}/{run.work_groups.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={leftTab === 'collab'}
                    className={`mc-seg-btn${leftTab === 'collab' ? ' is-active' : ''}`}
                    onClick={() => setLeftTab('collab')}
                  >
                    <GitBranch size={12} /> 协作{collabBadgeCount > 0 ? ` (${collabBadgeCount})` : ''}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={leftTab === 'stream'}
                    className={`mc-seg-btn${leftTab === 'stream' ? ' is-active' : ''}`}
                    onClick={() => setLeftTab('stream')}
                  >
                    <Activity size={12} /> 动态 ({run.timeline.length})
                  </button>
                </div>
              </div>

              <div className="mc-stage-scroll">
                {/* Directory Tab 1: Delivery Summary + All Artifacts */}
                {leftTab === 'artifacts' && (
                  <div className="mc-dir-list">
                    {run.final_summary && (
                      <button
                        type="button"
                        className={`mc-dir-item is-delivery${canvasMode === 'delivery' ? ' is-active' : ''}`}
                        onClick={() => setCanvasMode('delivery')}
                      >
                        <div className="mc-dir-item-head">
                          <Sparkles size={13} className="mc-dir-icon" />
                          <span className="mc-dir-item-title">最终交付总结</span>
                          <span className="mc-badge is-lead">总览</span>
                        </div>
                        <div className="mc-dir-item-sub">
                          {cleanPlainPreview(run.final_summary)}
                        </div>
                      </button>
                    )}

                    {run.artifacts.length === 0 && !run.final_summary ? (
                      <div className="mc-empty-hint">
                        尚无共享制品。成员产出研究报告、方案或路线图后会集中出现在这里。
                      </div>
                    ) : (
                      run.artifacts.map((art) => {
                        const isSelected =
                          canvasMode === 'artifact' && activeArtifact?.name === art.name
                        return (
                          <button
                            key={art.name}
                            type="button"
                            className={`mc-dir-item${isSelected ? ' is-active' : ''}`}
                            onClick={() => { void handleOpenArtifact(art.name) }}
                          >
                            <div className="mc-dir-item-head">
                              <FileText size={13} className="mc-dir-icon" />
                              <span className="mc-dir-item-title">{art.name}</span>
                              <span className="mc-dir-meta">
                                v{art.version} · {formatBytes(art.size_bytes)}
                              </span>
                            </div>
                            {art.summary && (
                              <div className="mc-dir-item-sub">{art.summary}</div>
                            )}
                          </button>
                        )
                      })
                    )}
                  </div>
                )}

                {/* Directory Tab 2: Task Board */}
                {leftTab === 'tasks' && (
                  <div className="mc-board-stack">
                    {run.work_groups.length === 0 ? (
                      <div className="mc-empty-hint">
                        主理人正在拆解协作目标，任务清单会实时出现在这里。
                      </div>
                    ) : (
                      run.work_groups.map((task) => {
                        const isDone = task.status === 'completed'
                        return (
                          <div key={task.id} className={`mc-task-card is-${task.status}`}>
                            <div className="mc-task-top">
                              <div className="mc-task-title-group">
                                <span className={`mc-task-icon is-${task.status}`}>
                                  {isDone ? <CheckCircle2 size={13} /> : <Circle size={12} />}
                                </span>
                                <span className="mc-task-id">{task.id}</span>
                                <span className="mc-task-title">{task.title}</span>
                              </div>
                              <div className="mc-task-tags">
                                {task.owner_id ? (
                                  <button
                                    type="button"
                                    className="mc-owner-chip"
                                    onClick={() => handleSelectMember(task.owner_id!)}
                                  >
                                    {task.owner_name || task.owner_id}
                                  </button>
                                ) : (
                                  <span className="mc-owner-chip is-muted">未认领</span>
                                )}
                                <span className={`mc-task-status is-${task.status}`}>
                                  {TASK_STATUS_LABELS[task.status] || task.status}
                                </span>
                                {task.completed_by &&
                                  task.owner_id &&
                                  task.completed_by !== task.owner_id && (
                                    <span
                                      className="mc-badge is-warn"
                                      title={`由 ${task.completed_by_name || task.completed_by} 代结单`}
                                    >
                                      代结单
                                    </span>
                                  )}
                              </div>
                            </div>

                            {(task.note || task.description) && (
                              <div className="mc-task-note">{task.note || task.description}</div>
                            )}

                            {task.waiting_on && task.waiting_on.length > 0 && (
                              <div className="mc-task-dep">
                                <Clock size={11} /> 等待上游：{task.waiting_on.join('、')}
                              </div>
                            )}

                            {task.stale_artifacts && task.stale_artifacts.length > 0 && (
                              <div className="mc-stale-hint">
                                <AlertTriangle size={11} />
                                {task.stale_artifacts
                                  .map((s) => `${s.name} 已由 v${s.recorded_version} 升至 v${s.latest_version}`)
                                  .join('；')}
                              </div>
                            )}

                            {task.artifact_refs.length > 0 && (
                              <div className="mc-art-chip-row">
                                {task.artifact_refs.map((ref) => {
                                  const ver = task.artifact_versions?.[ref]
                                  return (
                                    <button
                                      key={ref}
                                      type="button"
                                      className={`mc-art-chip${canvasMode === 'artifact' && activeArtifact?.name === ref ? ' is-active' : ''}`}
                                      onClick={() => { void handleOpenArtifact(ref) }}
                                    >
                                      <FileText size={11} /> {ref}
                                      {ver ? ` v${ver}` : ''}
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                          </div>
                        )
                      })
                    )}
                  </div>
                )}

                {/* Directory Tab 3: Peer Collaboration & Revisions (Deterministic, zero LLM) */}
                {leftTab === 'collab' && (
                  <div className="mc-collab-stack" data-testid="mc-collab-view">
                    {collaborations && collaborations.active_waits.length > 0 && (
                      <div className="mc-collab-section">
                        <div className="mc-collab-section-title">当前等待</div>
                        {collaborations.active_waits.map((w) => (
                          <div key={`${w.from_id}-${w.pending.join(',')}`} className="mc-collab-wait-row">
                            <Clock size={12} className="mc-collab-wait-icon" />
                            <div className="mc-collab-wait-body">
                              <span className="mc-collab-route">
                                <strong>{w.from_name}</strong>
                                <ArrowRight size={11} />
                                <strong>{w.pending_labels.join('、')}</strong>
                              </span>
                              {w.reason && <div className="mc-collab-sub">{w.reason}</div>}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="mc-collab-section">
                      <div className="mc-collab-section-title">
                        成员交接与横向协作
                        {collaborations && collaborations.peer_count > 0 && (
                          <span className="mc-badge is-lead">
                            横向互助 {collaborations.peer_count}
                          </span>
                        )}
                      </div>
                      {!collaborations || collaborations.exchanges.length === 0 ? (
                        <div className="mc-empty-hint">
                          暂无成员间定向求助或成果交接记录。成员横向沟通后会自动聚合在这里。
                        </div>
                      ) : (
                        collaborations.exchanges.map((ex) => {
                          const allArts = Array.from(
                            new Set([...ex.artifact_refs, ...ex.response_artifacts]),
                          )
                          return (
                            <div
                              key={ex.id}
                              className={`mc-collab-card${ex.kind === 'peer' ? ' is-peer' : ''}`}
                            >
                              <div className="mc-collab-card-head">
                                <div className="mc-collab-route">
                                  <button
                                    type="button"
                                    className="mc-owner-chip"
                                    onClick={() => handleSelectMember(ex.from_id)}
                                  >
                                    {ex.from_name}
                                  </button>
                                  <ArrowRight size={11} className="mc-collab-arrow" />
                                  <button
                                    type="button"
                                    className="mc-owner-chip"
                                    onClick={() => handleSelectMember(ex.to_id)}
                                  >
                                    {ex.to_name}
                                  </button>
                                  {ex.kind === 'peer' && (
                                    <span className="mc-badge is-lead">横向互助</span>
                                  )}
                                  {ex.message_count > 1 && (
                                    <span className="mc-badge">{ex.message_count} 条</span>
                                  )}
                                </div>
                                <span
                                  className={`mc-collab-status${ex.status === 'with_artifact' || ex.status === 'responded' ? ' is-responded' : ''}`}
                                >
                                  {ex.status === 'with_artifact'
                                    ? '回传制品'
                                    : ex.status === 'exchanged'
                                      ? '有往来'
                                      : ex.status === 'responded'
                                        ? '有往来'
                                        : '已发送'}
                                </span>
                              </div>

                              {ex.preview && (
                                <div className="mc-collab-preview">
                                  {cleanPlainPreview(ex.preview)}
                                </div>
                              )}

                              {ex.status !== 'sent' && (
                                <div className="mc-collab-reply">
                                  <span className="mc-collab-reply-who">
                                    {ex.to_name} {ex.status === 'with_artifact' ? '回传：' : '后续消息：'}
                                  </span>
                                  <span>
                                    {cleanPlainPreview(ex.response_preview || '已发送后续消息')}
                                  </span>
                                </div>
                              )}

                              {ex.triggered_artifact && (
                                <div className="mc-collab-triggered">
                                  <Sparkles size={11} />
                                  <span>
                                    {ex.triggered_artifact.version >= 2 ? '回复附带新版：' : '回复附带制品：'}
                                    {ex.triggered_artifact.name} v{ex.triggered_artifact.version}
                                  </span>
                                </div>
                              )}

                              {allArts.length > 0 && (
                                <div className="mc-art-chip-row">
                                  {allArts.map((ref) => (
                                    <button
                                      key={ref}
                                      type="button"
                                      className={`mc-art-chip${canvasMode === 'artifact' && activeArtifact?.name === ref ? ' is-active' : ''}`}
                                      onClick={() => { void handleOpenArtifact(ref) }}
                                    >
                                      <FileText size={11} /> {ref}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )
                        })
                      )}
                    </div>

                    {collaborations && collaborations.revisions.length > 0 && (
                      <div className="mc-collab-section">
                        <div className="mc-collab-section-title">制品修订记录</div>
                        {collaborations.revisions.map((rev) => (
                          <button
                            key={`${rev.name}-v${rev.version}-${rev.seq}`}
                            type="button"
                            className="mc-dir-item"
                            onClick={() => { void handleOpenArtifact(rev.name) }}
                          >
                            <div className="mc-dir-item-head">
                              <FileText size={12} className="mc-dir-icon" />
                              <span className="mc-dir-item-title">{rev.name}</span>
                              <span className="mc-badge is-lead">
                                v{rev.prev_version} → v{rev.version}
                              </span>
                              <span className="mc-dir-meta">{rev.author_name}</span>
                            </div>
                            {rev.summary && <div className="mc-dir-item-sub">{rev.summary}</div>}
                          </button>
                        ))}
                      </div>
                    )}

                    {staleReferences.length > 0 && (
                      <div className="mc-collab-section">
                        <div className="mc-collab-section-title">版本更新提醒</div>
                        {staleReferences.map((sr) => (
                          <div
                            key={`${sr.agent_id}-${sr.artifact_name}`}
                            className="mc-stale-hint is-card"
                          >
                            <AlertTriangle size={12} />
                            <span>
                              {sr.member_name} 上次阅读 {sr.artifact_name} v{sr.read_version}，当前已更新至 v
                              {sr.latest_version}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Directory Tab 4: Clean Handoff Timeline */}
                {leftTab === 'stream' && (
                  <div className="mc-stream-wrap">
                    <div className="mc-filter-bar">
                      {(['all', 'message', 'task', 'artifact', 'system'] as const).map((cat) => (
                        <button
                          key={cat}
                          type="button"
                          className={`mc-filter-pill${timelineFilter === cat ? ' is-active' : ''}`}
                          onClick={() => setTimelineFilter(cat)}
                        >
                          {{ all: '全部', message: '交流', task: '任务', artifact: '制品', system: '系统' }[cat]}
                        </button>
                      ))}
                    </div>

                    <div className="mc-timeline-list">
                      {filteredTimeline.length === 0 ? (
                        <div className="mc-empty-hint">暂无动态记录。</div>
                      ) : (
                        filteredTimeline.map((ev) => (
                          <div key={ev.seq} className={`mc-event-row is-cat-${ev.category}`}>
                            <span className="mc-event-time">{formatClock(ev.ts)}</span>
                            <div className="mc-event-body">
                              <div className="mc-event-title">{ev.title}</div>
                              {ev.detail && (
                                <div className="mc-event-detail">
                                  {cleanPlainPreview(ev.detail)}
                                </div>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Draggable Split Handle */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整左右栏宽度"
              data-testid="mc-split-resizer"
              className="mc-resizer"
              onPointerDown={handleResizerPointerDown}
              onDoubleClick={handleResizerDoubleClick}
              title="左右拖动调整宽度 · 双击还原默认比例"
            />
          </>
        )}

        {/* Right Focus Canvas (Full height, generous 60% default or 100% maximized) */}
        <CollabMemberInspector
          mode={canvasMode}
          maximized={rightMaximized}
          member={selectedMember}
          agent={selectedAgent}
          runPhase={run.phase}
          isTerminal={isTerminal}
          live={resolvedMemberId ? memberLive[resolvedMemberId] : undefined}
          trace={resolvedMemberId ? memberTraces[resolvedMemberId] : undefined}
          loadingTrace={loadingTraceFor === resolvedMemberId}
          artifacts={run.artifacts}
          activeArtifact={activeArtifact}
          pendingDecision={run.pending_decision}
          finalSummary={run.final_summary}
          deliverableArtifacts={run.deliverable_artifacts}
          completionKind={run.completion_kind}
          incompleteRequiredTasks={run.incomplete_required_tasks}
          busyAction={busyAction}
          onToggleMaximized={() => setRightMaximized((v) => !v)}
          onOpenArtifact={(name) => { void handleOpenArtifact(name) }}
          onToggleMemberPause={onToggleMemberPause}
          onFocusDirectMessage={handleFocusDirectMessage}
          onSubmitDecision={handleDecisionSubmit}
        />
      </div>

      {/* 3. Single Unified Bottom Command Bar */}
      <footer className="mc-command-bar">
        {permissionDialog && <div className="mc-permission-slot">{permissionDialog}</div>}
        <div className="mc-command-bar-inner">
          <select
            className="mc-target-select"
            value={interjectTarget}
            onChange={(e) => setInterjectTarget(e.target.value)}
            aria-label="指挥对象"
          >
            <option value="">发给全厅（主理人统筹）</option>
            {run.members.map((m) => (
              <option key={m.agent_id} value={m.agent_id}>
                仅对 @{m.name} 说
              </option>
            ))}
          </select>
          <input
            ref={commandInputRef}
            className="mc-command-input"
            value={interjectText}
            onChange={(e) => setInterjectText(e.target.value)}
            placeholder={
              interjectTarget
                ? run.phase === 'completed'
                  ? `追问 @${run.members.find((m) => m.agent_id === interjectTarget)?.name || '成员'} 或请 TA 修订当前制品…`
                  : `给 @${run.members.find((m) => m.agent_id === interjectTarget)?.name || '成员'} 补充指示或追问…`
                : run.phase === 'completed'
                  ? `继续追问或修订本轮成果（沿用当前 ${run.artifacts.length} 份制品与上下文）…`
                  : '随时插话、纠偏方向或给团队补充约束…'
            }
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void handleSendInterjection()
              }
            }}
          />
          <button
            type="button"
            className="mc-btn is-primary mc-send-btn"
            disabled={!interjectText.trim() || busyAction}
            onClick={() => { void handleSendInterjection() }}
          >
            <Send size={13} /> 发送
          </button>
        </div>
      </footer>
    </section>
  )
}
