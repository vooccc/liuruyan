import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  BookmarkPlus,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  FileEdit,
  FileText,
  Globe,
  ListChecks,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pause,
  Play,
  Search,
  Send,
  Sparkles,
  Terminal,
  Wrench,
  X,
} from 'lucide-react'
import type { Agent } from '../api/chat'
import type {
  CollabMemberTraceEntry,
  CollabMemberTraceResponse,
  CollabRunArtifact,
  CollabRunDecision,
  CollabRunIncompleteTask,
  CollabRunMember,
} from '../api/collabRuns'
import type { LiveToolStep, MemberLiveState } from '../stores/collabAutonomousStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import { renderChatMarkdown } from './chatMarkdown'
import {
  formatMeaningfulDuration,
  formatStructuredArgs,
  presentToolSteps,
  summarizeWakeProcess,
  type PresentedToolStep,
  type RawPairedTool,
  type ToolSemanticCategory,
} from './collabToolPresenter'
import { useI18n } from '../i18n'

export type CanvasMode = 'member' | 'artifact' | 'delivery'

interface CollabMemberInspectorProps {
  mode: CanvasMode
  maximized: boolean
  member: CollabRunMember | null
  members?: CollabRunMember[]
  agent?: Agent
  runPhase: string
  isTerminal: boolean
  live?: MemberLiveState
  trace?: CollabMemberTraceResponse
  loadingTrace?: boolean
  artifacts: CollabRunArtifact[]
  activeArtifact: {
    name: string
    content: string
    loading?: boolean
    recordedVersion?: number | null
  } | null
  pendingDecision: CollabRunDecision | null
  finalSummary: string | null
  deliverableArtifacts: string[]
  deliveryTitle?: string | null
  completionKind?: 'full' | 'partial' | null
  incompleteRequiredTasks?: CollabRunIncompleteTask[]
  busyAction: boolean
  hidePinnedDecision?: boolean
  onClose?: () => void
  onToggleMaximized: () => void
  onOpenArtifact: (name: string) => void
  onToggleMemberPause: (agentId: string, currentlyPaused: boolean) => Promise<void>
  onFocusDirectMessage: (agentId: string) => void
  onSubmitDecision: (answer: string, decisionId?: string) => Promise<boolean | void>
  onArchiveDelivery?: () => void
  onDispatchDelivery?: () => void
}

interface WakeGroup {
  wake: number
  startedAt: number
  trigger: string
  durationMs?: number | null
  status?: string
  interrupted?: boolean
  error?: string
  thinking: string
  text: string
  tools: RawPairedTool[]
  isLive?: boolean
}

function formatDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${ms}ms`
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}m${s}s`
}

function formatTokensShort(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`
  return String(n)
}

function formatBytes(n: number): string {
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${n} B`
}

function buildWakeGroups(
  entries: CollabMemberTraceEntry[],
  live: MemberLiveState | undefined,
  isRunning: boolean,
  currentWakeCount: number,
): WakeGroup[] {
  const groups = new Map<number, WakeGroup>()
  const ensureGroup = (wakeNo: number, ts: number): WakeGroup => {
    let g = groups.get(wakeNo)
    if (!g) {
      g = {
        wake: wakeNo,
        startedAt: ts,
        trigger: '',
        thinking: '',
        text: '',
        tools: [],
      }
      groups.set(wakeNo, g)
    }
    return g
  }

  for (const e of entries) {
    const w = typeof e.wake === 'number' && e.wake > 0 ? e.wake : 1
    const g = ensureGroup(w, e.ts || 0)
    if (e.kind === 'wake_start') {
      g.startedAt = e.ts || g.startedAt
      if (e.trigger) g.trigger = e.trigger
    } else if (e.kind === 'tool_call') {
      const tid = e.tool_use_id || `tc_${g.tools.length}_${e.ts}`
      if (!g.tools.some((t) => t.id === tid)) {
        g.tools.push({
          id: tid,
          name: e.name || 'tool',
          argsPreview: e.args_preview || '',
          args: e.args,
          status: 'running',
          ts: e.ts || 0,
        })
      }
    } else if (e.kind === 'tool_result') {
      const tid = e.tool_use_id || ''
      let target = tid ? g.tools.find((t) => t.id === tid) : undefined
      if (!target) {
        for (let i = g.tools.length - 1; i >= 0; i -= 1) {
          if (g.tools[i].name === (e.name || '') && g.tools[i].status === 'running') {
            target = g.tools[i]
            break
          }
        }
      }
      if (target) {
        target.status = e.is_error ? 'error' : 'done'
        target.resultPreview = e.result_preview || ''
        if (typeof e.duration_ms === 'number') target.durationMs = e.duration_ms
      }
    } else if (e.kind === 'wake_end') {
      g.durationMs = e.duration_ms ?? g.durationMs
      g.status = e.status || g.status
      g.interrupted = Boolean(e.interrupted)
      if (e.error) g.error = e.error
      if (e.thinking) g.thinking = e.thinking
      if (e.text) g.text = e.text
      for (const t of g.tools) {
        if (t.status === 'running') t.status = e.interrupted ? 'error' : 'done'
      }
    }
  }

  if (isRunning && live) {
    const liveWakeNo = Math.max(currentWakeCount || 1, ...Array.from(groups.keys(), (k) => k), 1)
    const g = ensureGroup(liveWakeNo, live.updatedAt / 1000)
    g.isLive = true
    if (live.thinking) g.thinking = live.thinking
    if (live.text) g.text = live.text
    for (const lt of live.tools as LiveToolStep[]) {
      const existing = g.tools.find((t) => t.id === lt.toolUseId)
      if (existing) {
        existing.status = lt.status
        existing.argsPreview = lt.argsPreview || existing.argsPreview
        existing.args = lt.args || existing.args
        if (lt.resultPreview !== undefined) existing.resultPreview = lt.resultPreview
        if (typeof lt.durationMs === 'number') existing.durationMs = lt.durationMs
      } else {
        g.tools.push({
          id: lt.toolUseId,
          name: lt.name,
          argsPreview: lt.argsPreview,
          args: lt.args,
          status: lt.status,
          resultPreview: lt.resultPreview,
          durationMs: lt.durationMs,
          ts: lt.startedAt / 1000,
        })
      }
    }
  }

  return Array.from(groups.values()).sort((a, b) => a.wake - b.wake)
}

function StepCategoryIcon({
  category,
  status,
  toolName,
}: {
  category: ToolSemanticCategory
  status: 'running' | 'done' | 'error'
  toolName?: string
}) {
  if (status === 'running') return <Loader2 size={12} className="mc-spin" />
  if (status === 'error') return <AlertCircle size={12} />
  switch (category) {
    case 'artifact_read':
      return <FileText size={12} />
    case 'artifact_write':
      return <FileEdit size={12} />
    case 'task':
      return <ListChecks size={12} />
    case 'comms':
      return toolName === 'collab_wait' ? <Clock size={12} /> : <Send size={11} />
    case 'deliver':
      return <Sparkles size={12} />
    case 'search':
      return toolName === 'web_search' || toolName === 'web_fetch' ? (
        <Globe size={12} />
      ) : (
        <Search size={12} />
      )
    case 'code_read':
      return <FileCode2 size={12} />
    case 'code_edit':
      return <FileEdit size={12} />
    case 'command':
      return <Terminal size={12} />
    case 'plan':
      return <ListChecks size={11} />
    default:
      return <Wrench size={11} />
  }
}

function TimelineStepRow({
  step,
  onOpenArtifact,
}: {
  step: PresentedToolStep
  onOpenArtifact: (name: string) => void
}) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const durLabel = formatMeaningfulDuration(step.durationMs)
  const hasInspectable = step.items.some(
    (it) => (it.args && Object.keys(it.args).length > 0) || Boolean(it.resultPreview),
  )

  return (
    <div
      className={`mc-rail-step is-${step.status}${step.muted ? ' is-muted' : ''}${step.highlight ? ' is-highlight' : ''}`}
    >
      <div className="mc-rail-node" aria-hidden="true">
        <StepCategoryIcon
          category={step.category}
          status={step.status}
          toolName={step.items[0]?.name}
        />
      </div>

      <div className="mc-rail-content">
        <div
          className={`mc-rail-row${hasInspectable ? ' is-clickable' : ''}`}
          onClick={() => hasInspectable && setExpanded((v) => !v)}
          role={hasInspectable ? 'button' : undefined}
          tabIndex={hasInspectable ? 0 : undefined}
          onKeyDown={(e) => {
            if (hasInspectable && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault()
              setExpanded((v) => !v)
            }
          }}
        >
          <span className="mc-rail-verb">{step.verb}</span>
          {step.count > 1 && step.category !== 'artifact_read' && (
            <span className="mc-rail-count">×{step.count}</span>
          )}

          {step.artifactChips.length > 0 && (
            <span className="mc-rail-chips">
              {step.artifactChips.map((artName) => (
                <button
                  key={artName}
                  type="button"
                  className={`mc-inline-art-chip${step.category === 'artifact_write' ? ' is-output' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    onOpenArtifact(artName)
                  }}
                  title={t('collab.inspector.openArtifactTitle', { name: artName })}
                >
                  <FileText size={10} /> {artName}
                </button>
              ))}
            </span>
          )}

          {step.summary && <span className="mc-rail-summary">{step.summary}</span>}

          <span className="mc-rail-meta">
            {durLabel && <span className="mc-rail-dur">{durLabel}</span>}
            {hasInspectable && (
              <span className="mc-rail-chev">
                {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
            )}
          </span>
        </div>

        {expanded && hasInspectable && (
          <div className="mc-kv-sheet">
            {step.items.map((raw, idx) => {
              const kvRows = formatStructuredArgs(raw.args)
              return (
                <div key={raw.id || idx} className="mc-kv-item">
                  {step.items.length > 1 && (
                    <div className="mc-kv-subhead">
                      <code>{raw.name}</code>
                      {raw.argsPreview && <span>{raw.argsPreview}</span>}
                    </div>
                  )}
                  {kvRows.length > 0 && (
                    <dl className="mc-kv-grid">
                      {kvRows.map((row) => (
                        <div key={row.key} className="mc-kv-row">
                          <dt>{row.key}</dt>
                          <dd>{row.value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {raw.resultPreview && (
                    <div className="mc-kv-result">
                      <span className="mc-kv-result-label">{t('collab.inspector.outputLabel')}</span>
                      <pre className="mc-tool-pre">{raw.resultPreview}</pre>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

function WakeSection({
  wg,
  onOpenArtifact,
}: {
  wg: WakeGroup
  onOpenArtifact: (name: string) => void
}) {
  const { locale, t } = useI18n()
  // Completed wakes default to collapsed process pill (prose front-and-center!); live wakes stay open
  const [stepsExpanded, setStepsExpanded] = useState(Boolean(wg.isLive))
  const [thinkOpen, setThinkOpen] = useState(false)

  useEffect(() => {
    if (wg.isLive) setStepsExpanded(true)
  }, [wg.isLive])

  const presentedSteps = useMemo(() => presentToolSteps(wg.tools, locale), [locale, wg.tools])
  const processSummary = useMemo(() => summarizeWakeProcess(wg.tools, locale), [locale, wg.tools])

  return (
    <section className={`mc-wake-block${wg.isLive ? ' is-live' : ''}`}>
      <header className="mc-wake-head">
        <span className="mc-wake-badge">
          {wg.isLive && <span className="mc-pulse-dot" />}
          {t('collab.inspector.wakeBadge', { wake: wg.wake })}
        </span>
        {wg.trigger && (
          <span className="mc-wake-trigger" title={wg.trigger}>
            {wg.trigger}
          </span>
        )}
        <span className="mc-wake-dur">
          {wg.isLive
            ? t('collab.inspector.inProgress')
            : wg.interrupted
              ? t('collab.inspector.paused')
              : formatDuration(wg.durationMs)}
        </span>
      </header>

      {/* Calm Process Summary Capsule + Expandable Vertical Timeline Rail */}
      {(wg.tools.length > 0 || wg.thinking) && (
        <div className={`mc-process-panel${stepsExpanded ? ' is-open' : ''}`}>
          <div className="mc-process-bar">
            <button
              type="button"
              className="mc-process-toggle"
              data-testid={`mc-wake-steps-toggle-${wg.wake}`}
              onClick={() => setStepsExpanded((v) => !v)}
            >
              <span className={`mc-process-icon${processSummary.hasError ? ' is-err' : ''}`}>
                {wg.isLive ? (
                  <Loader2 size={12} className="mc-spin" />
                ) : processSummary.hasError ? (
                  <AlertCircle size={12} />
                ) : (
                  <CheckCircle2 size={12} />
                )}
              </span>
              <span className="mc-process-text">
                {wg.tools.length > 0 ? processSummary.summaryText : t('collab.inspector.deepThinking')}
              </span>
              <span className="mc-process-chev">
                {stepsExpanded ? t('collab.inspector.collapseSteps') : t('collab.inspector.expandSteps')}
                {stepsExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
            </button>

            {/* Quick-jump chips for artifacts produced during this wake (always 1 click away!) */}
            {!stepsExpanded && processSummary.writtenArtifacts.length > 0 && (
              <div className="mc-process-artifacts">
                {processSummary.writtenArtifacts.map((artName) => (
                  <button
                    key={artName}
                    type="button"
                    className="mc-inline-art-chip is-output"
                    onClick={() => onOpenArtifact(artName)}
                  >
                    <FileText size={10} /> {artName}
                  </button>
                ))}
              </div>
            )}
          </div>

          {stepsExpanded && (
            <div className="mc-process-body">
              {wg.thinking && (
                <div className="mc-think-box">
                  <button
                    type="button"
                    className="mc-think-toggle"
                    onClick={() => setThinkOpen((v) => !v)}
                  >
                    <Brain size={11} />
                    <span>{t('collab.inspector.thinkingChars', { count: wg.thinking.length })}</span>
                    {thinkOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  </button>
                  {thinkOpen && <div className="mc-think-body">{wg.thinking}</div>}
                </div>
              )}

              {presentedSteps.length > 0 && (
                <div className="mc-rail-list" data-testid={`mc-wake-rail-${wg.wake}`}>
                  {presentedSteps.map((step) => (
                    <TimelineStepRow
                      key={step.id}
                      step={step}
                      onOpenArtifact={onOpenArtifact}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {wg.error && (
        <div className="mc-wake-error">
          <AlertCircle size={12} /> {wg.error}
        </div>
      )}

      {wg.text && (
        <div className={`mc-wake-output${wg.isLive ? ' is-streaming' : ''}`}>
          {wg.isLive ? (
            <div className="mc-live-text-stream">{wg.text}</div>
          ) : (
            <div
              className="mc-markdown-body"
              dangerouslySetInnerHTML={{ __html: renderChatMarkdown(wg.text) }}
            />
          )}
        </div>
      )}
    </section>
  )
}

export default function CollabMemberInspector({
  mode,
  maximized,
  member,
  members = [],
  agent,
  runPhase,
  isTerminal,
  live,
  trace,
  loadingTrace,
  artifacts,
  activeArtifact,
  pendingDecision,
  finalSummary,
  deliverableArtifacts,
  deliveryTitle,
  completionKind,
  incompleteRequiredTasks = [],
  busyAction,
  hidePinnedDecision = false,
  onClose,
  onToggleMaximized,
  onOpenArtifact,
  onToggleMemberPause,
  onFocusDirectMessage,
  onSubmitDecision,
  onArchiveDelivery,
  onDispatchDelivery,
}: CollabMemberInspectorProps) {
  const { t } = useI18n()
  const [decisionInput, setDecisionInput] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [artifactPickerOpen, setArtifactPickerOpen] = useState(false)
  const artifactPickerRef = useRef<HTMLDivElement | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const stickyBottomRef = useRef(true)

  const memberNameById = useMemo(
    () => new Map(members.map((m) => [m.agent_id, m.name])),
    [members],
  )

  useEffect(() => {
    setArtifactPickerOpen(false)
  }, [mode, activeArtifact?.name])

  useEffect(() => {
    if (!artifactPickerOpen) return undefined
    const onPointerDown = (e: MouseEvent) => {
      if (artifactPickerRef.current && !artifactPickerRef.current.contains(e.target as Node)) {
        setArtifactPickerOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setArtifactPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [artifactPickerOpen])

  const isRunning = runPhase === 'running' && member?.status === 'running'
  const wakeGroups = useMemo(
    () =>
      buildWakeGroups(
        trace?.entries || [],
        live,
        Boolean(isRunning),
        member?.usage.wakes || 0,
      ),
    [trace?.entries, live, isRunning, member?.usage.wakes],
  )

  useEffect(() => {
    if (mode !== 'member') return
    const el = scrollContainerRef.current
    if (!el || !stickyBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [mode, live?.text, live?.tools.length, wakeGroups.length])

  useEffect(() => {
    stickyBottomRef.current = true
  }, [member?.agent_id, mode, activeArtifact?.name])

  const handleScroll = () => {
    const el = scrollContainerRef.current
    if (!el) return
    stickyBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
  }

  const handleDecisionSend = async (val: string) => {
    const trimmed = val.trim()
    if (!trimmed || !pendingDecision || busyAction) return
    const ok = await onSubmitDecision(trimmed, pendingDecision.id)
    if (ok !== false) {
      setDecisionInput('')
    }
  }

  const handleCopy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500)
  }

  const artifactHtml = useMemo(
    () => (activeArtifact?.content ? renderChatMarkdown(activeArtifact.content) : ''),
    [activeArtifact?.content],
  )

  const finalSummaryHtml = useMemo(
    () => (finalSummary ? renderChatMarkdown(finalSummary) : ''),
    [finalSummary],
  )

  const activeArtIdx = activeArtifact
    ? artifacts.findIndex((a) => a.name === activeArtifact.name)
    : -1
  const activeArtMeta = activeArtIdx >= 0 ? artifacts[activeArtIdx] : undefined

  const isPartialDelivery = completionKind === 'partial' && incompleteRequiredTasks.length > 0
  const { formalDeliverables, otherArtifacts } = useMemo(() => {
    if (deliverableArtifacts.length === 0) {
      return { formalDeliverables: artifacts, otherArtifacts: [] as CollabRunArtifact[] }
    }
    const byName = new Map(artifacts.map((a) => [a.name, a]))
    const formal: CollabRunArtifact[] = []
    const formalSet = new Set<string>()
    for (const name of deliverableArtifacts) {
      const found = byName.get(name)
      if (found && !formalSet.has(name)) {
        formal.push(found)
        formalSet.add(name)
      }
    }
    const others = artifacts.filter((a) => !formalSet.has(a.name))
    return { formalDeliverables: formal, otherArtifacts: others }
  }, [artifacts, deliverableArtifacts])

  return (
    <aside className="mc-inspector" data-testid="mc-inspector">
      {!hidePinnedDecision && pendingDecision && (
        <div className="mc-pinned-card is-decision" data-testid="collab-auto-decision-card">
          <div className="mc-pinned-head">{t('collab.inspector.decisionTitle')}</div>
          <div className="mc-pinned-question">{pendingDecision.question}</div>
          {pendingDecision.options.length > 0 && (
            <div className="mc-decision-options">
              {pendingDecision.options.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  className="mc-btn is-primary"
                  disabled={busyAction}
                  onClick={() => { void handleDecisionSend(opt) }}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
          <div className="mc-decision-input-row">
            <input
              className="mc-input"
              value={decisionInput}
              onChange={(e) => setDecisionInput(e.target.value)}
              placeholder={t('collab.inspector.decisionPlaceholder')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void handleDecisionSend(decisionInput)
                }
              }}
            />
            <button
              type="button"
              className="mc-btn is-primary"
              disabled={!decisionInput.trim() || busyAction}
              onClick={() => { void handleDecisionSend(decisionInput) }}
            >
              {t('collab.inspector.confirm')}
            </button>
          </div>
        </div>
      )}

      {/* Single Clean 44px Canvas Header */}
      <header className="mc-canvas-header">
        {mode === 'delivery' && (
          <>
            <div className="mc-canvas-title-group">
              {isPartialDelivery ? (
                <AlertTriangle size={14} className="mc-canvas-warn-icon" />
              ) : (
                <Sparkles size={14} className="mc-canvas-accent-icon" />
              )}
              <strong className="mc-canvas-title">
                {deliveryTitle ||
                  (isPartialDelivery
                    ? t('collab.inspector.partialDeliveryTitle')
                    : t('collab.inspector.finalDeliveryTitle'))}
              </strong>
              {isPartialDelivery && (
                <span className="mc-badge is-warn">
                  {t('collab.inspector.missingRequiredTasks', { count: incompleteRequiredTasks.length })}
                </span>
              )}
              {formalDeliverables.length > 0 && (
                <span className="mc-canvas-sub">
                  {deliverableArtifacts.length > 0
                    ? t('collab.inspector.formalArtifactsCount', { count: formalDeliverables.length })
                    : t('collab.inspector.sharedArtifactsCount', { count: formalDeliverables.length })}
                </span>
              )}
            </div>
            <div className="mc-canvas-actions">
              {finalSummary && onArchiveDelivery && (
                <button
                  type="button"
                  className="mc-btn is-ghost"
                  onClick={onArchiveDelivery}
                  title={t('collab.auto.archiveDecisionTitle')}
                >
                  <BookmarkPlus size={12} />
                  {t('collab.auto.archiveDecisionBtn')}
                </button>
              )}
              {finalSummary && onDispatchDelivery && (
                <button
                  type="button"
                  className="mc-btn is-ghost"
                  onClick={onDispatchDelivery}
                  title={t('collab.auto.dispatchToChatTitle')}
                >
                  <Send size={12} />
                  {t('collab.auto.dispatchToChatBtn')}
                </button>
              )}
              {finalSummary && (
                <button
                  type="button"
                  className="mc-btn is-ghost"
                  onClick={() => handleCopy('delivery', finalSummary)}
                >
                  {copiedKey === 'delivery' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'delivery' ? t('collab.inspector.copied') : t('collab.inspector.copy')}
                </button>
              )}
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={onToggleMaximized}
                title={maximized ? t('collab.inspector.restoreSplitTitle') : t('collab.inspector.maximizeReadTitle')}
                data-testid="mc-toggle-maximize"
              >
                {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                {maximized ? t('collab.inspector.restoreSplit') : t('collab.inspector.fullWidthRead')}
              </button>
              {onClose && (
                <button
                  type="button"
                  className="mc-icon-btn"
                  onClick={onClose}
                  aria-label={t('collab.auto.drawerCloseAria')}
                  title={t('collab.auto.drawerCloseAria')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </>
        )}

        {mode === 'artifact' && (
          <>
            <div className="mc-canvas-title-group">
              <FileText size={14} className="mc-canvas-accent-icon" />
              <strong className="mc-canvas-title" title={activeArtifact?.name || ''}>
                {activeArtifact?.name || t('collab.inspector.sharedArtifactFallback')}
              </strong>
              {activeArtMeta && (
                <span className="mc-canvas-sub">
                  v{activeArtMeta.version} · {formatBytes(activeArtMeta.size_bytes)}
                </span>
              )}
            </div>
            <div className="mc-canvas-actions">
              {artifacts.length > 0 && (
                <div className="mc-art-nav" ref={artifactPickerRef}>
                  {artifacts.length > 1 && activeArtIdx >= 0 && (
                    <button
                      type="button"
                      className="mc-icon-btn"
                      title={t('collab.inspector.prevArtifact')}
                      disabled={activeArtIdx <= 0}
                      onClick={() => onOpenArtifact(artifacts[activeArtIdx - 1].name)}
                    >
                      <ChevronLeft size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className={`mc-art-picker-btn${artifactPickerOpen ? ' is-open' : ''}`}
                    data-testid="mc-art-picker-trigger"
                    aria-expanded={artifactPickerOpen}
                    aria-haspopup="menu"
                    aria-label={t('collab.inspector.artifactPickerAria')}
                    title={t('collab.inspector.artifactPickerTitle')}
                    onClick={() => setArtifactPickerOpen((v) => !v)}
                  >
                    <span className="mc-art-nav-idx">
                      {activeArtIdx >= 0 ? activeArtIdx + 1 : 0}/{artifacts.length}
                    </span>
                    <ChevronDown size={11} />
                  </button>
                  {artifacts.length > 1 && activeArtIdx >= 0 && (
                    <button
                      type="button"
                      className="mc-icon-btn"
                      title={t('collab.inspector.nextArtifact')}
                      disabled={activeArtIdx >= artifacts.length - 1}
                      onClick={() => onOpenArtifact(artifacts[activeArtIdx + 1].name)}
                    >
                      <ChevronRight size={13} />
                    </button>
                  )}
                  {artifactPickerOpen && (
                    <div
                      className="mc-art-picker-menu"
                      role="menu"
                      data-testid="mc-art-picker-menu"
                      aria-label={t('collab.inspector.artifactPickerAria')}
                    >
                      {formalDeliverables.length > 0 && (
                        <div className="mc-art-picker-group">
                          {deliverableArtifacts.length > 0 && (
                            <div className="mc-art-picker-group-label">
                              {t('collab.inspector.artifactGroupFormal')}
                            </div>
                          )}
                          {formalDeliverables.map((art) => {
                            const authorName =
                              memberNameById.get(art.updated_by || art.owner_id) ||
                              art.updated_by ||
                              art.owner_id
                            const isCurrent = activeArtifact?.name === art.name
                            return (
                              <button
                                key={art.name}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isCurrent}
                                className={`mc-art-picker-item${isCurrent ? ' is-active' : ''}`}
                                onClick={() => {
                                  setArtifactPickerOpen(false)
                                  onOpenArtifact(art.name)
                                }}
                              >
                                <div className="mc-art-picker-item-head">
                                  <FileText size={12} className="mc-art-picker-icon" />
                                  <span className="mc-art-picker-name">{art.name}</span>
                                  <span className="mc-art-picker-meta">
                                    v{art.version}
                                    {authorName ? ` · ${authorName}` : ''}
                                  </span>
                                </div>
                                {art.summary && (
                                  <div className="mc-art-picker-sum">{art.summary}</div>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                      {otherArtifacts.length > 0 && (
                        <div className="mc-art-picker-group">
                          <div className="mc-art-picker-group-label">
                            {t('collab.inspector.artifactGroupDraft')}
                          </div>
                          {otherArtifacts.map((art) => {
                            const authorName =
                              memberNameById.get(art.updated_by || art.owner_id) ||
                              art.updated_by ||
                              art.owner_id
                            const isCurrent = activeArtifact?.name === art.name
                            return (
                              <button
                                key={art.name}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isCurrent}
                                className={`mc-art-picker-item is-draft${isCurrent ? ' is-active' : ''}`}
                                onClick={() => {
                                  setArtifactPickerOpen(false)
                                  onOpenArtifact(art.name)
                                }}
                              >
                                <div className="mc-art-picker-item-head">
                                  <FileText size={12} className="mc-art-picker-icon" />
                                  <span className="mc-art-picker-name">{art.name}</span>
                                  <span className="mc-art-picker-meta">
                                    v{art.version}
                                    {authorName ? ` · ${authorName}` : ''}
                                  </span>
                                </div>
                                {art.summary && (
                                  <div className="mc-art-picker-sum">{art.summary}</div>
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              {activeArtifact?.content && (
                <button
                  type="button"
                  className="mc-btn is-ghost"
                  onClick={() => handleCopy(activeArtifact.name, activeArtifact.content)}
                >
                  {copiedKey === activeArtifact.name ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === activeArtifact.name ? t('collab.inspector.copied') : t('collab.inspector.copy')}
                </button>
              )}
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={onToggleMaximized}
                title={maximized ? t('collab.inspector.restoreSplitTitle') : t('collab.inspector.maximizeReadTitle')}
                data-testid="mc-toggle-maximize"
              >
                {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                {maximized ? t('collab.inspector.restoreSplit') : t('collab.inspector.fullWidthRead')}
              </button>
              {onClose && (
                <button
                  type="button"
                  className="mc-icon-btn"
                  onClick={onClose}
                  aria-label={t('collab.auto.drawerCloseAria')}
                  title={t('collab.auto.drawerCloseAria')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </>
        )}

        {mode === 'member' && member && (
          <>
            <div className="mc-canvas-title-group">
              <AgentAvatar
                name={member.name}
                src={getAvatarSrc(agent)}
                wrapperClassName="mc-avatar-wrap is-xs"
                imageClassName="mc-avatar-img"
                plainClassName="mc-avatar-plain is-xs"
              />
              <strong className="mc-canvas-title">{member.name}</strong>
              {member.model && <span className="mc-model-tag">{member.model}</span>}
              <span className="mc-canvas-sub">
                {formatTokensShort(member.usage.budget_tokens)} · KV{' '}
                {Math.round((member.usage.cache_hit_rate || 0) * 100)}%
              </span>
            </div>
            <div className="mc-canvas-actions">
              {!isTerminal && (
                <button
                  type="button"
                  className="mc-btn is-ghost"
                  disabled={busyAction || (runPhase === 'paused' && !member.paused_by_user)}
                  title={
                    runPhase === 'paused' && !member.paused_by_user
                      ? t('collab.auto.memberPauseDisabledWhileRunPaused')
                      : undefined
                  }
                  onClick={() => { void onToggleMemberPause(member.agent_id, member.paused_by_user) }}
                >
                  {member.paused_by_user ? <Play size={11} /> : <Pause size={11} />}
                  {member.paused_by_user ? t('collab.inspector.resume') : t('collab.inspector.pause')}
                </button>
              )}
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={() => onFocusDirectMessage(member.agent_id)}
              >
                <MessageSquare size={11} /> {t('collab.inspector.directMsg')}
              </button>
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={onToggleMaximized}
                title={maximized ? t('collab.inspector.restoreSplitTitle') : t('collab.inspector.maximizeMemberTitle')}
                data-testid="mc-toggle-maximize"
              >
                {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
              {onClose && (
                <button
                  type="button"
                  className="mc-icon-btn"
                  onClick={onClose}
                  aria-label={t('collab.auto.drawerCloseAria')}
                  title={t('collab.auto.drawerCloseAria')}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </>
        )}
      </header>

      {/* Full-Height Isolated Scroll Canvas */}
      <div
        ref={scrollContainerRef}
        className="mc-inspector-scroll"
        onScroll={handleScroll}
      >
        {mode === 'delivery' && (
          <div className="mc-doc-reader" data-testid="collab-auto-delivery-card">
            {finalSummary ? (
              <>
                {isPartialDelivery && (
                  <div className="mc-partial-banner" data-testid="mc-partial-delivery-banner">
                    <div className="mc-partial-banner-head">
                      <AlertTriangle size={14} />
                      <span>
                        {t('collab.inspector.partialBannerHead', { count: incompleteRequiredTasks.length })}
                      </span>
                    </div>
                    <ul className="mc-partial-banner-list">
                      {incompleteRequiredTasks.map((task) => (
                        <li key={task.id}>
                          <code>{task.id}</code> {task.title}（{task.owner_name || t('collab.inspector.unclaimed')} · {task.status}）
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div
                  className="mc-markdown-body"
                  dangerouslySetInnerHTML={{ __html: finalSummaryHtml }}
                />
                {formalDeliverables.length > 0 && (
                  <div className="mc-delivery-files" data-testid="mc-formal-deliverables">
                    <div className="mc-delivery-files-title">
                      {deliverableArtifacts.length > 0
                        ? t('collab.inspector.formalDeliverablesTitle', { count: formalDeliverables.length })
                        : t('collab.inspector.linkedArtifactsTitle')}
                    </div>
                    <div className="mc-delivery-files-grid">
                      {formalDeliverables.map((art) => (
                        <button
                          key={art.name}
                          type="button"
                          className="mc-artifact-card"
                          onClick={() => onOpenArtifact(art.name)}
                        >
                          <div className="mc-artifact-card-head">
                            <FileText size={13} />
                            <span className="mc-artifact-card-name">{art.name}</span>
                            <span className="mc-art-ver">
                              v{art.version} · {formatBytes(art.size_bytes)}
                            </span>
                          </div>
                          {art.summary && (
                            <div className="mc-artifact-card-sum">{art.summary}</div>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {otherArtifacts.length > 0 && (
                  <div className="mc-delivery-files is-drafts" data-testid="mc-draft-artifacts">
                    <div className="mc-delivery-files-title">
                      {t('collab.inspector.draftArtifactsTitle', { count: otherArtifacts.length })}
                    </div>
                    <div className="mc-delivery-files-grid">
                      {otherArtifacts.map((art) => (
                        <button
                          key={art.name}
                          type="button"
                          className="mc-artifact-card is-draft"
                          onClick={() => onOpenArtifact(art.name)}
                        >
                          <div className="mc-artifact-card-head">
                            <FileText size={13} />
                            <span className="mc-artifact-card-name">{art.name}</span>
                            <span className="mc-art-ver">
                              v{art.version} · {formatBytes(art.size_bytes)}
                            </span>
                          </div>
                          {art.summary && (
                            <div className="mc-artifact-card-sum">{art.summary}</div>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="mc-empty-hint">{t('collab.inspector.noDeliveryYet')}</div>
            )}
          </div>
        )}

        {mode === 'artifact' && (
          <div className="mc-doc-reader">
            {activeArtifact ? (
              activeArtifact.loading ? (
                <div className="mc-empty-hint">
                  <Loader2 size={14} className="mc-spin" /> {t('collab.inspector.loadingArtifact', { name: activeArtifact.name })}
                </div>
              ) : (
                <>
                  {activeArtifact.recordedVersion != null &&
                    activeArtMeta &&
                    activeArtMeta.version > activeArtifact.recordedVersion && (
                      <div
                        className="mc-artifact-superseded-banner"
                        data-testid="mc-artifact-superseded-banner"
                      >
                        <AlertTriangle size={13} />
                        <span>
                          {t('collab.inspector.supersededBanner', {
                            latest: activeArtMeta.version,
                            recorded: activeArtifact.recordedVersion,
                          })}
                        </span>
                      </div>
                    )}
                  <div
                    className="mc-markdown-body"
                    dangerouslySetInnerHTML={{ __html: artifactHtml }}
                  />
                </>
              )
            ) : (
              <div className="mc-empty-hint">{t('collab.inspector.selectArtifactHint')}</div>
            )}
          </div>
        )}

        {mode === 'member' && member && (
          <div className="mc-doc-reader">
            {loadingTrace && wakeGroups.length === 0 ? (
              <div className="mc-empty-hint">
                <Loader2 size={14} className="mc-spin" /> {t('collab.inspector.loadingTrace')}
              </div>
            ) : wakeGroups.length === 0 ? (
              <div className="mc-empty-hint">
                {t('collab.inspector.noTraceYet', { name: member.name })}
              </div>
            ) : (
              <div className="mc-wake-list">
                {wakeGroups.map((wg) => (
                  <WakeSection
                    key={`${member.agent_id}-${wg.wake}`}
                    wg={wg}
                    onOpenArtifact={onOpenArtifact}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
