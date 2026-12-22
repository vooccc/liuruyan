import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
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

export type CanvasMode = 'member' | 'artifact' | 'delivery'

interface CollabMemberInspectorProps {
  mode: CanvasMode
  maximized: boolean
  member: CollabRunMember | null
  agent?: Agent
  runPhase: string
  isTerminal: boolean
  live?: MemberLiveState
  trace?: CollabMemberTraceResponse
  loadingTrace?: boolean
  artifacts: CollabRunArtifact[]
  activeArtifact: { name: string; content: string; loading?: boolean } | null
  pendingDecision: CollabRunDecision | null
  finalSummary: string | null
  deliverableArtifacts: string[]
  completionKind?: 'full' | 'partial' | null
  incompleteRequiredTasks?: CollabRunIncompleteTask[]
  busyAction: boolean
  onToggleMaximized: () => void
  onOpenArtifact: (name: string) => void
  onToggleMemberPause: (agentId: string, currentlyPaused: boolean) => Promise<void>
  onFocusDirectMessage: (agentId: string) => void
  onSubmitDecision: (answer: string, decisionId?: string) => Promise<void>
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
                  title={`打开阅读 ${artName}`}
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
                      <span className="mc-kv-result-label">输出</span>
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
  // Completed wakes default to collapsed process pill (prose front-and-center!); live wakes stay open
  const [stepsExpanded, setStepsExpanded] = useState(Boolean(wg.isLive))
  const [thinkOpen, setThinkOpen] = useState(false)

  useEffect(() => {
    if (wg.isLive) setStepsExpanded(true)
  }, [wg.isLive])

  const presentedSteps = useMemo(() => presentToolSteps(wg.tools), [wg.tools])
  const processSummary = useMemo(() => summarizeWakeProcess(wg.tools), [wg.tools])

  return (
    <section className={`mc-wake-block${wg.isLive ? ' is-live' : ''}`}>
      <header className="mc-wake-head">
        <span className="mc-wake-badge">
          {wg.isLive && <span className="mc-pulse-dot" />}
          第 {wg.wake} 次唤醒
        </span>
        {wg.trigger && (
          <span className="mc-wake-trigger" title={wg.trigger}>
            {wg.trigger}
          </span>
        )}
        <span className="mc-wake-dur">
          {wg.isLive
            ? '进行中'
            : wg.interrupted
              ? '已暂停'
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
                {wg.tools.length > 0 ? processSummary.summaryText : '深度思考过程'}
              </span>
              <span className="mc-process-chev">
                {stepsExpanded ? '收起步骤' : '展开明细'}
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
                    <span>思考过程（{wg.thinking.length} 字）</span>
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
  completionKind,
  incompleteRequiredTasks = [],
  busyAction,
  onToggleMaximized,
  onOpenArtifact,
  onToggleMemberPause,
  onFocusDirectMessage,
  onSubmitDecision,
}: CollabMemberInspectorProps) {
  const [decisionInput, setDecisionInput] = useState('')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const stickyBottomRef = useRef(true)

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
    await onSubmitDecision(trimmed, pendingDecision.id)
    setDecisionInput('')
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
      {pendingDecision && (
        <div className="mc-pinned-card is-decision" data-testid="collab-auto-decision-card">
          <div className="mc-pinned-head">等你拍板</div>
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
              placeholder="输入你的决定并恢复推进..."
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
              确认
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
                {isPartialDelivery ? '部分交付总结' : '最终交付总结'}
              </strong>
              {isPartialDelivery && (
                <span className="mc-badge is-warn">
                  缺 {incompleteRequiredTasks.length} 项必选任务
                </span>
              )}
              {formalDeliverables.length > 0 && (
                <span className="mc-canvas-sub">
                  {formalDeliverables.length} 份{deliverableArtifacts.length > 0 ? '正式交付' : '共享'}制品
                </span>
              )}
            </div>
            <div className="mc-canvas-actions">
              {finalSummary && (
                <button
                  type="button"
                  className="mc-btn is-ghost"
                  onClick={() => handleCopy('delivery', finalSummary)}
                >
                  {copiedKey === 'delivery' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'delivery' ? '已复制' : '复制'}
                </button>
              )}
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={onToggleMaximized}
                title={maximized ? '还原双栏视图' : '全宽专注阅读'}
                data-testid="mc-toggle-maximize"
              >
                {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                {maximized ? '还原分栏' : '全宽阅读'}
              </button>
            </div>
          </>
        )}

        {mode === 'artifact' && (
          <>
            <div className="mc-canvas-title-group">
              <FileText size={14} className="mc-canvas-accent-icon" />
              <strong className="mc-canvas-title" title={activeArtifact?.name || ''}>
                {activeArtifact?.name || '共享制品'}
              </strong>
              {activeArtMeta && (
                <span className="mc-canvas-sub">
                  v{activeArtMeta.version} · {formatBytes(activeArtMeta.size_bytes)}
                </span>
              )}
            </div>
            <div className="mc-canvas-actions">
              {artifacts.length > 1 && activeArtIdx >= 0 && (
                <div className="mc-art-nav">
                  <button
                    type="button"
                    className="mc-icon-btn"
                    title="上一份制品"
                    disabled={activeArtIdx <= 0}
                    onClick={() => onOpenArtifact(artifacts[activeArtIdx - 1].name)}
                  >
                    <ChevronLeft size={13} />
                  </button>
                  <span className="mc-art-nav-idx">
                    {activeArtIdx + 1}/{artifacts.length}
                  </span>
                  <button
                    type="button"
                    className="mc-icon-btn"
                    title="下一份制品"
                    disabled={activeArtIdx >= artifacts.length - 1}
                    onClick={() => onOpenArtifact(artifacts[activeArtIdx + 1].name)}
                  >
                    <ChevronRight size={13} />
                  </button>
                </div>
              )}
              {activeArtifact?.content && (
                <button
                  type="button"
                  className="mc-btn is-ghost"
                  onClick={() => handleCopy(activeArtifact.name, activeArtifact.content)}
                >
                  {copiedKey === activeArtifact.name ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === activeArtifact.name ? '已复制' : '复制'}
                </button>
              )}
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={onToggleMaximized}
                title={maximized ? '还原双栏视图' : '全宽专注阅读'}
                data-testid="mc-toggle-maximize"
              >
                {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                {maximized ? '还原分栏' : '全宽阅读'}
              </button>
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
                  onClick={() => { void onToggleMemberPause(member.agent_id, member.paused_by_user) }}
                >
                  {member.paused_by_user ? <Play size={11} /> : <Pause size={11} />}
                  {member.paused_by_user ? '恢复' : '暂停'}
                </button>
              )}
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={() => onFocusDirectMessage(member.agent_id)}
              >
                <MessageSquare size={11} /> 私信
              </button>
              <button
                type="button"
                className="mc-btn is-ghost"
                onClick={onToggleMaximized}
                title={maximized ? '还原双栏视图' : '全宽查看工位'}
                data-testid="mc-toggle-maximize"
              >
                {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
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
                        本次为部分交付：尚有 {incompleteRequiredTasks.length} 项必选任务未完成
                      </span>
                    </div>
                    <ul className="mc-partial-banner-list">
                      {incompleteRequiredTasks.map((t) => (
                        <li key={t.id}>
                          <code>{t.id}</code> {t.title}（{t.owner_name || '未认领'} · {t.status}）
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
                        ? `正式交付制品（${formalDeliverables.length} 份，点击阅读全文）`
                        : '关联共享制品（点击阅读全文）'}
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
                      其他过程制品（{otherArtifacts.length} 份，未列入正式交付清单）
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
              <div className="mc-empty-hint">协作尚未交付总结，可先浏览左侧任务进展或点击成员席位查看实时工位。</div>
            )}
          </div>
        )}

        {mode === 'artifact' && (
          <div className="mc-doc-reader">
            {activeArtifact ? (
              activeArtifact.loading ? (
                <div className="mc-empty-hint">
                  <Loader2 size={14} className="mc-spin" /> 正在读取 {activeArtifact.name}…
                </div>
              ) : (
                <div
                  className="mc-markdown-body"
                  dangerouslySetInnerHTML={{ __html: artifactHtml }}
                />
              )
            ) : (
              <div className="mc-empty-hint">从左侧选择任意共享制品即可在这里全高阅读。</div>
            )}
          </div>
        )}

        {mode === 'member' && member && (
          <div className="mc-doc-reader">
            {loadingTrace && wakeGroups.length === 0 ? (
              <div className="mc-empty-hint">
                <Loader2 size={14} className="mc-spin" /> 正在加载执行轨迹…
              </div>
            ) : wakeGroups.length === 0 ? (
              <div className="mc-empty-hint">
                {member.name} 尚未执行任务，收到协作消息后将在这里实时展示工具调用与输出。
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
