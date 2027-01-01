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
  ArrowDown,
  ArrowRight,
  AtSign,
  BookmarkPlus,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  FileText,
  GitBranch,
  HelpCircle,
  Infinity as InfinityIcon,
  Layers,
  Maximize2,
  MessageCircle,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  Send,
  Sparkles,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import type { Agent } from '../api/chat'
import {
  getCollabRunArtifactText,
  type CollabExchangeItem,
  type CollabExhaustedLimit,
  type CollabMemberTraceResponse,
  type CollabRoundDelivery,
  type CollabRoundView,
  type CollabRunIncompleteTask,
  type CollabRunMember,
  type CollabRunTask,
  type CollabRunTimelineEvent,
  type CollabRunView,
  type ResumeCollabRunOptions,
} from '../api/collabRuns'
import type { MemberLiveState } from '../stores/collabAutonomousStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import { renderChatMarkdown } from './chatMarkdown'
import CollabMemberInspector, { type CanvasMode } from './CollabMemberInspector'
import { useConfirmDialog } from './ConfirmDialog'
import { useI18n, type TranslationKey } from '../i18n'
import '../styles/collabAutonomous.css'

const SPLIT_STORAGE_KEY = 'lry_collab_mc_drawer_pct'
const DEFAULT_DRAWER_PCT = 44
const MIN_DRAWER_PCT = 30
const MAX_DRAWER_PCT = 64

type DrawerMode = CanvasMode | 'delegation' | 'collab' | 'stream' | null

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
  onToggleMemberPause: (
    agentId: string,
    currentlyPaused: boolean,
    options?: { saveDraft?: boolean },
  ) => Promise<void>
  onSendInterjection: (
    content: string,
    targetId?: string | null,
  ) => Promise<{ queuedWhilePaused?: boolean } | void>
  onSubmitDecision: (answer: string, decisionId?: string) => Promise<void>
  onMarkSeen: () => Promise<void>
  onArchiveDelivery?: (payload: {
    summary: string
    title?: string | null
    deliverableArtifacts: string[]
    roundIndex?: number
  }) => void
  onDispatchDelivery?: (payload: {
    summary: string
    title?: string | null
    deliverableArtifacts: string[]
    roundIndex?: number
  }) => void
}

type FlowVisualState =
  | 'done'
  | 'running'
  | 'pending_review'
  | 'waiting_user'
  | 'waiting_peer'
  | 'failed'
  | 'paused'
  | 'later'

interface FlowCommGroup {
  key: string
  peerLabel: string
  isGroup: boolean
  exchanges: CollabExchangeItem[]
}

interface FlowDownstreamInfo {
  id: string
  title: string
  ownerName: string
  status: 'open' | 'in_progress' | 'completed' | 'blocked'
  waitingOn: string[]
}

interface FlowRowItem {
  key: string
  task: CollabRunTask | null
  member: CollabRunMember | null
  agentId: string | null
  ownerName: string
  visualState: FlowVisualState
  headlineText: string
  summaryText: string
  asideText: string
  updatedAt: number
  createdByName: string
  downstreamNames: string[]
  downstreamTasks: FlowDownstreamInfo[]
  revisionRound: number
  isAcceptedByLead: boolean
  acceptedByName: string | null
  isProxyDone: boolean
  proxyByName: string | null
  artifactRefs: string[]
  artifactVersions?: Record<string, number>
  staleArtifacts: Array<{ name: string; recorded_version: number; latest_version: number }>
  commGroups: FlowCommGroup[]
  isSeatAnchor: boolean
  isChangedSinceSeen: boolean
  isLeadWrapUp?: boolean
  parallelPos?: 'start' | 'mid' | 'end'
}

type RoundEntry =
  | { kind: 'row'; item: FlowRowItem; sortTs: number; sortRank: number; seq: number }
  | { kind: 'boss'; ev: CollabRunTimelineEvent; sortTs: number; sortRank: number; seq: number }

interface RoundArtifactChip {
  name: string
  recordedVersion: number
  latestVersion: number
  isSuperseded: boolean
}

interface RoundDeliveryModel {
  summary: string
  summaryHtml: string
  ts: number
  completionKind: 'full' | 'partial'
  incompleteRequiredTasks: CollabRunIncompleteTask[]
  formalDeliverables: RoundArtifactChip[]
  otherArtifacts: RoundArtifactChip[]
  hasExplicitDeliverables: boolean
}

interface FlowRound {
  index: number
  triggerEvent: CollabRunTimelineEvent | null
  completedEvent: CollabRunTimelineEvent | null
  delivery: RoundDeliveryModel | null
  entries: RoundEntry[]
  participantCount: number
  taskCount: number
  startTs: number
  endTs: number
}

function loadSavedDrawerPct(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed) && parsed >= MIN_DRAWER_PCT && parsed <= MAX_DRAWER_PCT) {
      return parsed
    }
  } catch {
    /* ignore storage errors */
  }
  return DEFAULT_DRAWER_PCT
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

function cleanPlainPreview(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const STREAM_FILTER_LABEL_KEYS: Record<
  'all' | 'message' | 'task' | 'artifact' | 'system',
  TranslationKey
> = {
  all: 'collab.auto.filter.all',
  message: 'collab.auto.filter.message',
  task: 'collab.auto.filter.task',
  artifact: 'collab.auto.filter.artifact',
  system: 'collab.auto.filter.system',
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
  onArchiveDelivery,
  onDispatchDelivery,
}: CollabAutonomousPanelProps) {
  const { t } = useI18n()
  const listSep = t('collab.ui.listSep')
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog()

  const [drawerMode, setDrawerMode] = useState<DrawerMode>(null)
  const [drawerPct, setDrawerPct] = useState<number>(loadSavedDrawerPct)
  const [isDraggingSplit, setIsDraggingSplit] = useState(false)
  const [rightMaximized, setRightMaximized] = useState(false)
  const [shellWidth, setShellWidth] = useState<number>(1200)

  const [digestOpen, setDigestOpen] = useState(false)
  const [highlightChanged, setHighlightChanged] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [roundProcessOpenOverrides, setRoundProcessOpenOverrides] = useState<
    Record<number, boolean>
  >({})
  const [focusedDeliveryRound, setFocusedDeliveryRound] = useState<number | null>(null)
  const [expandedInline, setExpandedInline] = useState<{
    rowKey: string
    kind: 'work' | 'comm'
    commKey?: string
  } | null>(null)

  const [timelineFilter, setTimelineFilter] = useState<
    'all' | 'message' | 'task' | 'artifact' | 'system'
  >('all')
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(
    () =>
      run.members.find((m) => m.status === 'running')?.agent_id ||
      run.lead_id ||
      run.members[0]?.agent_id ||
      null,
  )
  const [activeArtifact, setActiveArtifact] = useState<{
    name: string
    content: string
    loading?: boolean
    recordedVersion?: number | null
  } | null>(null)
  const [loadingTraceFor, setLoadingTraceFor] = useState<string | null>(null)
  const [decisionInput, setDecisionInput] = useState('')
  const [interjectTarget, setInterjectTarget] = useState<string>('')
  const [interjectText, setInterjectText] = useState('')
  const [mentionOpen, setMentionOpen] = useState(false)
  const [copiedDeliveryRound, setCopiedDeliveryRound] = useState<number | null>(null)
  const [busyAction, setBusyAction] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [queuedPausedNotice, setQueuedPausedNotice] = useState(false)
  const [snoozedStallKeys, setSnoozedStallKeys] = useState<string[]>([])
  const [focusCommandTick, setFocusCommandTick] = useState(0)
  const [scrollFlowTarget, setScrollFlowTarget] = useState<{ key: string; tick: number } | null>(null)

  const shellRef = useRef<HTMLDivElement | null>(null)
  const stageScrollRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef<boolean>(true)
  const prevRoundCountRef = useRef<number>(0)
  const prevRunIdRef = useRef<string>(run.run_id)
  const artifactReqIdRef = useRef<number>(0)
  const commandInputRef = useRef<HTMLInputElement | null>(null)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLDivElement | null>(null)
  const deliveryRef = useRef<HTMLDivElement | null>(null)

  // Close popovers on outside click / Escape
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (moreOpen && moreRef.current && target && !moreRef.current.contains(target)) {
        setMoreOpen(false)
      }
      if (mentionOpen && composerRef.current && target && !composerRef.current.contains(target)) {
        setMentionOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (moreOpen) {
        setMoreOpen(false)
      } else if (mentionOpen) {
        setMentionOpen(false)
      } else if (drawerMode) {
        setDrawerMode(null)
        setRightMaximized(false)
      } else if (expandedInline) {
        setExpandedInline(null)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [moreOpen, mentionOpen, drawerMode, expandedInline])

  // Reset per-run fold overrides, stale artifact requests, error banner, and focused delivery round when switching runs
  useEffect(() => {
    artifactReqIdRef.current += 1
    setActiveArtifact(null)
    setActionError(null)
    setQueuedPausedNotice(false)
    setRoundProcessOpenOverrides({})
    setFocusedDeliveryRound(null)
    setCopiedDeliveryRound(null)
  }, [run.run_id])

  // Clear paused-queue notice once run resumes actively running
  useEffect(() => {
    if (run.phase === 'running') {
      setQueuedPausedNotice(false)
    }
  }, [run.phase])

  // Track actual container width via ResizeObserver so split/overlay/compact adapts inside desktop sidebars & narrow panes
  useEffect(() => {
    const el = shellRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const sync = () => {
      const w = el.getBoundingClientRect().width
      if (w > 0) setShellWidth(w)
    }
    sync()
    const obs = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          setShellWidth(entry.contentRect.width)
        }
      }
    })
    obs.observe(el)
    return () => obs.disconnect()
  }, [expanded])

  // Close unread digest when unread clears or run changes
  useEffect(() => {
    if (run.unread_milestones <= 0) {
      setDigestOpen(false)
      setHighlightChanged(false)
    }
  }, [run.run_id, run.unread_milestones])

  const cachePct = Math.round((run.usage.total.cache_hit_rate || 0) * 100)
  const isPartialDelivery =
    run.phase === 'completed' && run.completion_kind === 'partial'
  const collaborations = run.collaborations
  // P2: Unified true cumulative peer-collaboration count (active_waits stay independent, never mixed into count!)
  const collabBadgeCount = collaborations?.peer_count || 0
  const visiblePeerCount =
    typeof collaborations?.visible_peer_count === 'number'
      ? collaborations.visible_peer_count
      : (collaborations?.exchanges || []).filter((e) => e.kind === 'peer').length
  const staleReferences = run.stale_references || []
  const isTerminal =
    run.phase === 'completed' || run.phase === 'cancelled' || run.phase === 'failed'
  const budgetMax = run.usage.limits.max_budget_tokens
  const budgetUsed = run.usage.total.budget_tokens
  const budgetPct =
    budgetMax > 0 ? Math.min(100, Math.round((budgetUsed / budgetMax) * 100)) : 0
  const exhaustedLimits = useMemo<CollabExhaustedLimit[]>(() => {
    if (run.phase !== 'paused') return []
    if (Array.isArray(run.usage.exhausted_limits)) {
      return run.usage.exhausted_limits
    }
    // Backward-compatible fallback for older snapshots/fixtures lacking `exhausted_limits`
    const dims: CollabExhaustedLimit[] = []
    if (budgetMax > 0 && budgetUsed >= budgetMax) dims.push('budget_tokens')
    if (run.usage.limits.max_wakes > 0 && run.usage.total.wakes >= run.usage.limits.max_wakes) {
      dims.push('wakes')
    }
    if (
      run.usage.limits.max_wall_seconds > 0 &&
      run.usage.elapsed_seconds >= run.usage.limits.max_wall_seconds
    ) {
      dims.push('wall_seconds')
    }
    if (dims.length > 0) return dims
    const pauseText = run.usage.exhausted_reason || run.pause_reason || ''
    if (pauseText.includes('预算') || pauseText.includes('tokens')) dims.push('budget_tokens')
    if (pauseText.includes('唤醒次数') || pauseText.includes('wakes')) dims.push('wakes')
    if (pauseText.includes('运行时间') || pauseText.includes('时间已达')) dims.push('wall_seconds')
    return dims
  }, [
    run.phase,
    run.pause_reason,
    run.usage.exhausted_limits,
    run.usage.exhausted_reason,
    run.usage.limits.max_wakes,
    run.usage.limits.max_wall_seconds,
    run.usage.total.wakes,
    run.usage.elapsed_seconds,
    budgetMax,
    budgetUsed,
  ])

  const isLimitPaused =
    run.phase === 'paused' &&
    (exhaustedLimits.length > 0 || Boolean(run.usage.exhausted_reason))
  const isTokenOnlyLimitPaused =
    isLimitPaused &&
    exhaustedLimits.length === 1 &&
    exhaustedLimits[0] === 'budget_tokens'
  const isWakesOnlyLimitPaused =
    isLimitPaused &&
    exhaustedLimits.length === 1 &&
    exhaustedLimits[0] === 'wakes'
  const canOfferUnlimitedResume = isLimitPaused && !isWakesOnlyLimitPaused

  // Single authoritative resume action spec shared by BOTH top `···` menu and bottom recovery bar.
  // Supports both single-limit and multi-limit simultaneous exhaustion without forcing "Unlimited".
  const primaryResumeAction = useMemo<{ label: string; options?: ResumeCollabRunOptions }>(() => {
    if (exhaustedLimits.length === 0) {
      return { label: t('collab.auto.resume'), options: undefined }
    }
    if (exhaustedLimits.length === 1) {
      const only = exhaustedLimits[0]
      if (only === 'budget_tokens') {
        return { label: t('collab.auto.resumeAdd500k'), options: { add_budget_tokens: 500_000 } }
      }
      if (only === 'wall_seconds') {
        return { label: t('collab.auto.resumeAdd30m'), options: { add_wall_seconds: 1800 } }
      }
      return { label: t('collab.auto.resumeAdd30Wakes'), options: { add_wakes: 30 } }
    }
    const options: ResumeCollabRunOptions = {}
    const parts: string[] = []
    if (exhaustedLimits.includes('budget_tokens')) {
      options.add_budget_tokens = 500_000
      parts.push(t('collab.auto.topupPart500k'))
    }
    if (exhaustedLimits.includes('wakes')) {
      options.add_wakes = 30
      parts.push(t('collab.auto.topupPart30Wakes'))
    }
    if (exhaustedLimits.includes('wall_seconds')) {
      options.add_wall_seconds = 1800
      parts.push(t('collab.auto.topupPart30m'))
    }
    return {
      label: t('collab.auto.resumeAddCombo', { parts: parts.join(' + ') }),
      options,
    }
  }, [exhaustedLimits, t])

  const memberById = useMemo(
    () => new Map(run.members.map((m) => [m.agent_id, m])),
    [run.members],
  )
  const pausedByUserMembers = useMemo(
    () => run.members.filter((m) => Boolean(m.paused_by_user)),
    [run.members],
  )
  const authoritativePausedBlocking = useMemo(() => {
    if (Array.isArray(run.paused_blocking_members)) {
      return run.paused_blocking_members
    }
    if (
      run.phase === 'running' &&
      pausedByUserMembers.length > 0 &&
      !run.members.some((m) => m.status === 'running' || m.status === 'queued')
    ) {
      return pausedByUserMembers.map((m) => ({ agent_id: m.agent_id, name: m.name }))
    }
    return []
  }, [run.phase, run.members, run.paused_blocking_members, pausedByUserMembers])
  const isBlockedOnPausedMembers = useMemo(
    () =>
      run.phase === 'running' &&
      authoritativePausedBlocking.length > 0 &&
      !run.members.some((m) => m.status === 'running' || m.status === 'queued'),
    [run.phase, run.members, authoritativePausedBlocking],
  )
  const visibleStalledMembers = useMemo(() => {
    if (run.phase !== 'running' || !Array.isArray(run.stalled_members)) return []
    return run.stalled_members.filter(
      (sm) =>
        !snoozedStallKeys.includes(
          `${run.run_id}:${sm.agent_id}:${sm.wake}:${sm.stall_generation ?? 0}`,
        ),
    )
  }, [run.phase, run.run_id, run.stalled_members, snoozedStallKeys])
  const taskById = useMemo(() => {
    const map = new Map<string, CollabRunTask>()
    for (const tk of run.tasks) map.set(tk.id, tk)
    for (const wg of run.work_groups) map.set(wg.id, wg)
    return map
  }, [run.tasks, run.work_groups])
  const agentById = useMemo(
    () => new Map(agents.map((a) => [a.id, a])),
    [agents],
  )

  const resolvedMemberId = useMemo(() => {
    if (selectedMemberId && memberById.has(selectedMemberId)) {
      return selectedMemberId
    }
    return (
      run.members.find((m) => m.status === 'running')?.agent_id ||
      run.lead_id ||
      run.members[0]?.agent_id ||
      null
    )
  }, [selectedMemberId, memberById, run.members, run.lead_id])

  const selectedMember = resolvedMemberId ? memberById.get(resolvedMemberId) || null : null
  const selectedAgent = resolvedMemberId ? agentById.get(resolvedMemberId) : undefined

  // Load trace lazily whenever drawer opens on a member (or when expanded for selected member)
  useEffect(() => {
    if (!expanded || drawerMode !== 'member' || !resolvedMemberId || !onLoadMemberTrace) return
    let cancelled = false
    setLoadingTraceFor(resolvedMemberId)
    void onLoadMemberTrace(resolvedMemberId).finally(() => {
      if (!cancelled) setLoadingTraceFor((cur) => (cur === resolvedMemberId ? null : cur))
    })
    return () => {
      cancelled = true
    }
  }, [expanded, drawerMode, run.run_id, resolvedMemberId, onLoadMemberTrace])

  // Track which actors/tasks changed since last_seen_seq for "标出变动"
  const changedActors = useMemo(() => {
    const s = new Set<string>()
    for (const ev of run.since_last_seen) {
      if (ev.actor_id) s.add(ev.actor_id)
    }
    return s
  }, [run.since_last_seen])

  // Build deterministic, chronologically-ordered multi-round flow (zero missing participants,
  // boss interjections anchored at their exact timestamp / round boundary, lead wrap-up at round end)
  const rounds = useMemo<FlowRound[]>(() => {
    const exchanges = collaborations?.exchanges || []
    const artifactsByName = new Map(run.artifacts.map((a) => [a.name, a]))
    const leadName = memberById.get(run.lead_id)?.name || run.lead_id

    // Resolve raw task IDs ('T05', 'task:T05') or member IDs into human-friendly participant/task names
    const resolveWaitLabels = (rawIds: string[]): string[] => {
      const out: string[] = []
      const seen = new Set<string>()
      for (const raw of rawIds) {
        const clean = String(raw || '').trim()
        if (!clean) continue
        const tid = clean.startsWith('task:') ? clean.slice(5) : clean
        const depTask = taskById.get(tid)
        let label = ''
        if (depTask) {
          const ownerNm =
            (depTask.owner_id ? memberById.get(depTask.owner_id)?.name : '') ||
            (depTask.owner_name && depTask.owner_name !== t('collab.inspector.unclaimed')
              ? depTask.owner_name
              : '')
          label = ownerNm || depTask.title || tid
        } else {
          label = memberById.get(clean)?.name || clean
        }
        if (label && !seen.has(label)) {
          seen.add(label)
          out.push(label)
        }
      }
      return out
    }

    const buildCommGroupsFromExchanges = (
      agentId: string,
      matched: CollabExchangeItem[],
    ): FlowCommGroup[] => {
      if (matched.length === 0) return []
      const grouped = new Map<string, FlowCommGroup>()
      for (const ex of matched) {
        const peerNames = new Set<string>()
        if (ex.from_id !== agentId) peerNames.add(ex.from_name)
        const targets = ex.to_names && ex.to_names.length > 0 ? ex.to_names : [ex.to_name]
        const targetIds = ex.to_ids && ex.to_ids.length > 0 ? ex.to_ids : [ex.to_id]
        targets.forEach((nm, idx) => {
          if (targetIds[idx] !== agentId) peerNames.add(nm)
        })
        if (ex.participant_names && ex.participant_ids) {
          ex.participant_names.forEach((nm, idx) => {
            if (ex.participant_ids![idx] !== agentId) peerNames.add(nm)
          })
        }
        const peerLabel = Array.from(peerNames).join(listSep)
        if (!peerLabel) continue
        const key = `${ex.is_group ? 'grp:' : 'p:'}${peerLabel}`
        const cur = grouped.get(key)
        if (cur) {
          cur.exchanges.push(ex)
        } else {
          grouped.set(key, {
            key,
            peerLabel,
            isGroup: Boolean(ex.is_group),
            exchanges: [ex],
          })
        }
      }
      return Array.from(grouped.values()).slice(0, 2)
    }

    const groupExchangesFor = (
      agentId: string | null,
      taskArts: string[],
      roundIndex: number,
      minTs: number,
      maxTs: number,
      claimedIds?: Set<string>,
      includeGeneralPeer = true,
    ): FlowCommGroup[] => {
      if (!agentId) return []
      const artSet = new Set(taskArts)
      const matched = exchanges.filter((ex) => {
        if (claimedIds?.has(ex.id)) return false
        if (typeof ex.round_index === 'number') {
          if (ex.round_index !== roundIndex) return false
        } else if (ex.ts && (ex.ts < minTs || ex.ts >= maxTs)) {
          return false
        }
        if (
          artSet.size > 0 &&
          ((ex.from_id === agentId && ex.artifact_refs.some((a) => artSet.has(a))) ||
            (ex.to_id === agentId &&
              ex.triggered_artifact &&
              artSet.has(ex.triggered_artifact.name)))
        ) {
          return true
        }
        if (includeGeneralPeer && ex.from_id === agentId) {
          return ex.kind === 'peer' || Boolean(ex.is_group)
        }
        return false
      })
      if (claimedIds) {
        for (const ex of matched) claimedIds.add(ex.id)
      }
      return buildCommGroupsFromExchanges(agentId, matched)
    }

    const resolveMemberLiveText = (m: CollabRunMember): string => {
      const live = memberLive[m.agent_id]
      const runningTool = live?.tools?.find((x) => x.status === 'running')
      if (runningTool) {
        return t('collab.seat.callingTool', { name: runningTool.name })
      }
      if (m.active_tool?.name) {
        return t('collab.seat.callingTool', { name: m.active_tool.name })
      }
      if (m.status === 'failed' && m.last_error) {
        return m.last_error
      }
      if (m.status === 'waiting_peer' && m.wait?.reason) {
        return m.wait.reason
      }
      if (m.latest_action) return m.latest_action
      if (m.note) return m.note
      return m.role || m.status_label
    }

    const firstLine = (raw: string): string => {
      const cleaned = cleanPlainPreview(raw)
      const line = cleaned.split('\n').find((s) => s.trim().length > 0) || cleaned
      return line.length > 110 ? `${line.slice(0, 108)}…` : line
    }

    // 1. Build rounds from first-class persisted `run.rounds` when available (immune to 150-event timeline truncation!),
    //    falling back to timeline segmentation only for legacy/synthetic fixtures without `run.rounds`.
    interface RawRound {
      index: number
      triggerEvent: CollabRunTimelineEvent | null
      completedEvent: CollabRunTimelineEvent | null
      backendDelivery: CollabRoundDelivery | null
      persistedRound: CollabRoundView | null
      events: CollabRunTimelineEvent[]
      startTs: number
    }

    const synthesizeTriggerEvent = (
      trig: NonNullable<CollabRoundDelivery['trigger']>,
    ): CollabRunTimelineEvent => ({
      seq: trig.seq,
      type: 'user.interjected',
      category: 'message',
      ts: trig.ts,
      actor_id: 'user',
      actor_name: t('collab.auto.bossLabel'),
      title: `老板插话 → ${trig.target_name || t('collab.auto.targetChipAll')}`,
      detail: trig.content,
      data: {
        target_id: trig.target_id ?? null,
        target_name: trig.target_name ?? null,
        content: trig.content,
      },
    })

    const rawRounds: RawRound[] = []
    const persistedRounds = run.rounds && run.rounds.length > 0 ? run.rounds : null

    if (persistedRounds) {
      for (let i = 0; i < persistedRounds.length; i += 1) {
        const pr = persistedRounds[i]
        const nextPr = i + 1 < persistedRounds.length ? persistedRounds[i + 1] : null
        const minSeq = i === 0 ? 0 : pr.start_seq
        const maxSeq = nextPr ? nextPr.start_seq : Number.MAX_SAFE_INTEGER
        const scopedEvents = run.timeline.filter((ev) => ev.seq >= minSeq && ev.seq < maxSeq)
        const triggerFromTimeline = pr.trigger
          ? scopedEvents.find((ev) => ev.seq === pr.trigger!.seq) || null
          : null
        const triggerEvent =
          triggerFromTimeline || (pr.trigger ? synthesizeTriggerEvent(pr.trigger) : null)
        const completedEvent =
          scopedEvents.find((ev) => ev.type === 'run.completed') || null
        rawRounds.push({
          index: pr.round_index,
          triggerEvent,
          completedEvent,
          backendDelivery: pr.delivery || null,
          persistedRound: pr,
          events: scopedEvents,
          startTs: pr.start_ts || triggerEvent?.ts || run.created_at || 0,
        })
      }
    } else {
      const backendDeliveries = run.round_deliveries || []
      const backendBySeq = new Map<number, CollabRoundDelivery>(
        backendDeliveries.map((d) => [d.seq, d]),
      )
      const firstTimelineSeq =
        run.timeline.length > 0 ? run.timeline[0].seq : Number.MAX_SAFE_INTEGER

      const timelineRounds: RawRound[] = []
      let curRound: RawRound = {
        index: 1,
        triggerEvent: null,
        completedEvent: null,
        backendDelivery: null,
        persistedRound: null,
        events: [],
        startTs: run.created_at || 0,
      }
      for (const ev of run.timeline) {
        if (ev.type === 'user.interjected' && curRound.completedEvent !== null) {
          timelineRounds.push(curRound)
          curRound = {
            index: timelineRounds.length + 1,
            triggerEvent: ev,
            completedEvent: null,
            backendDelivery: null,
            persistedRound: null,
            events: [ev],
            startTs: ev.ts,
          }
          continue
        }
        curRound.events.push(ev)
        if (ev.type === 'run.completed') {
          curRound.completedEvent = ev
          curRound.backendDelivery = backendBySeq.get(ev.seq) || null
        }
      }
      timelineRounds.push(curRound)

      const truncatedRounds: RawRound[] = []
      for (const bd of backendDeliveries) {
        if (bd.seq < firstTimelineSeq) {
          truncatedRounds.push({
            index: bd.round_index,
            triggerEvent: bd.trigger ? synthesizeTriggerEvent(bd.trigger) : null,
            completedEvent: null,
            backendDelivery: bd,
            persistedRound: null,
            events: [],
            startTs: bd.trigger?.ts || run.created_at || 0,
          })
        }
      }

      rawRounds.push(...truncatedRounds, ...timelineRounds)
      rawRounds.forEach((rr, idx) => {
        if (!rr.backendDelivery) {
          const matched = backendDeliveries.find((d) => d.round_index === idx + 1)
          if (matched && rr.completedEvent && matched.seq === rr.completedEvent.seq) {
            rr.backendDelivery = matched
          } else if (matched && !rr.completedEvent && idx < truncatedRounds.length) {
            rr.backendDelivery = matched
          }
        }
        rr.index = rr.backendDelivery?.round_index || idx + 1
      })
    }

    // Map each task to its round index (persisted round.task_ids & wg.round_index first, then timeline/timestamp fallback)
    const taskRoundMap = new Map<string, number>()
    for (const r of rawRounds) {
      if (r.persistedRound) {
        for (const tid of r.persistedRound.task_ids) {
          taskRoundMap.set(tid, r.index)
        }
      }
    }
    for (const wg of run.work_groups) {
      if (!taskRoundMap.has(wg.id) && typeof wg.round_index === 'number' && wg.round_index >= 1) {
        taskRoundMap.set(wg.id, wg.round_index)
      }
    }
    if (rawRounds.length === 1) {
      for (const wg of run.work_groups) {
        if (!taskRoundMap.has(wg.id)) taskRoundMap.set(wg.id, 1)
      }
    } else {
      for (const r of rawRounds) {
        for (const ev of r.events) {
          if (ev.type === 'task.created' && typeof ev.data?.task_id === 'string') {
            if (!taskRoundMap.has(ev.data.task_id)) {
              taskRoundMap.set(ev.data.task_id, r.index)
            }
          }
        }
      }
      for (const wg of run.work_groups) {
        if (taskRoundMap.has(wg.id)) continue
        let assigned = rawRounds.length
        for (let i = 0; i < rawRounds.length; i += 1) {
          const minT = rawRounds[i].triggerEvent ? rawRounds[i].triggerEvent!.ts : 0
          const maxT =
            i + 1 < rawRounds.length && rawRounds[i + 1].triggerEvent
              ? rawRounds[i + 1].triggerEvent!.ts
              : Infinity
          if (wg.updated_at >= minT && wg.updated_at < maxT) {
            assigned = rawRounds[i].index
            break
          }
        }
        taskRoundMap.set(wg.id, assigned)
      }
    }

    // Build chronological entries for each round
    const builtRounds: FlowRound[] = rawRounds.map((r, rIdx) => {
      const isLatestRound = rIdx === rawRounds.length - 1
      const minTs = r.triggerEvent ? r.triggerEvent.ts : 0
      const maxTs =
        rIdx + 1 < rawRounds.length && rawRounds[rIdx + 1].triggerEvent
          ? rawRounds[rIdx + 1].triggerEvent!.ts
          : Infinity

      const roundTasks = run.work_groups.filter(
        (wg) => (taskRoundMap.get(wg.id) ?? rawRounds.length) === r.index,
      )
      const roundTaskOwners = new Set(
        roundTasks.map((t) => t.owner_id).filter((id): id is string => Boolean(id)),
      )
      const seatAssignedInRound = new Set<string>()
      const entries: RoundEntry[] = []

      // Index per-member events inside this round (latest message, artifact, completion, wait settlement)
      const memberMsgInRound = new Map<string, CollabRunTimelineEvent>()
      const memberArtInRound = new Map<string, CollabRunTimelineEvent[]>()
      const memberAnyEventInRound = new Map<string, CollabRunTimelineEvent>()
      const memberSettledTsInRound = new Map<string, number>()
      for (const ev of r.events) {
        if (ev.type === 'member.wait_settled' && Array.isArray(ev.data?.settled_by)) {
          for (const rawId of ev.data.settled_by as unknown[]) {
            const sid = String(rawId || '')
            if (sid && memberById.has(sid)) {
              memberSettledTsInRound.set(sid, ev.ts)
            }
          }
        }
        if (!ev.actor_id || !memberById.has(ev.actor_id)) continue
        memberAnyEventInRound.set(ev.actor_id, ev)
        if (ev.type === 'message.sent') {
          // Prefer non-broadcast messages for lead; always record latest peer message
          const toRaw = ev.data?.to
          const toCount = Array.isArray(toRaw) ? toRaw.length : toRaw ? 1 : 0
          const isLeadBroadcast = ev.actor_id === run.lead_id && toCount > 1
          if (!isLeadBroadcast || !memberMsgInRound.has(ev.actor_id)) {
            memberMsgInRound.set(ev.actor_id, ev)
          }
        } else if (ev.type === 'artifact.written') {
          const list = memberArtInRound.get(ev.actor_id) || []
          list.push(ev)
          memberArtInRound.set(ev.actor_id, list)
        }
      }

      // Pre-compute per-owner task counts & primary comm host task in this round (P1-1 decoupling)
      const ownerHasInProgress = new Set<string>()
      const ownerUnblockedOpenCount = new Map<string, number>()
      const ownerActiveTaskIds = new Map<string, string[]>()
      const ownerPrimaryCommTaskId = new Map<string, string>()

      for (const wg of roundTasks) {
        if (!wg.owner_id) continue
        if (wg.status === 'in_progress') {
          ownerHasInProgress.add(wg.owner_id)
          const arr = ownerActiveTaskIds.get(wg.owner_id) || []
          arr.push(wg.id)
          ownerActiveTaskIds.set(wg.owner_id, arr)
        } else if (wg.status === 'blocked') {
          const arr = ownerActiveTaskIds.get(wg.owner_id) || []
          arr.push(wg.id)
          ownerActiveTaskIds.set(wg.owner_id, arr)
        } else if (wg.status === 'open' && (!wg.waiting_on || wg.waiting_on.length === 0)) {
          ownerUnblockedOpenCount.set(
            wg.owner_id,
            (ownerUnblockedOpenCount.get(wg.owner_id) || 0) + 1,
          )
        }
      }

      // Choose a single primary task per multi-task owner to host general (non-artifact) peer comms
      for (const ownerId of roundTaskOwners) {
        const owned = roundTasks.filter((wg) => wg.owner_id === ownerId)
        const primary =
          owned.find((wg) => wg.status === 'in_progress') ||
          owned.find((wg) => wg.status === 'blocked') ||
          owned.find((wg) => wg.status === 'completed') ||
          owned[0]
        if (primary) ownerPrimaryCommTaskId.set(ownerId, primary.id)
      }

      const claimedExchangeIds = new Set<string>()

      // Pre-claim artifact-linked exchanges onto their exact owning tasks first
      const taskArtifactCommMap = new Map<string, FlowCommGroup[]>()
      for (const wg of roundTasks) {
        if (wg.owner_id && wg.artifact_refs.length > 0) {
          const groups = groupExchangesFor(
            wg.owner_id,
            wg.artifact_refs,
            r.index,
            minTs,
            maxTs,
            claimedExchangeIds,
            false,
          )
          if (groups.length > 0) taskArtifactCommMap.set(wg.id, groups)
        }
      }

      // A. Build rows for every task in this round (strictly decoupled from member-wide status!)
      for (let tIdx = 0; tIdx < roundTasks.length; tIdx += 1) {
        const task = roundTasks[tIdx]
        const m = task.owner_id ? memberById.get(task.owner_id) || null : null
        const isSeat = Boolean(isLatestRound && m && !seatAssignedInRound.has(m.agent_id))
        if (isSeat && m) seatAssignedInRound.add(m.agent_id)

        // Decision attribution: explicit task_id first, else ONLY if this is asker's single unambiguous active task
        let taskAskingDecision = false
        if (isLatestRound && run.pending_decision) {
          if (run.pending_decision.task_id) {
            taskAskingDecision = run.pending_decision.task_id === task.id
          } else if (m && run.pending_decision.asked_by === m.agent_id && task.status !== 'completed') {
            const activeIds = ownerActiveTaskIds.get(m.agent_id) || []
            const unblockedOpen = ownerUnblockedOpenCount.get(m.agent_id) || 0
            if (activeIds.length === 1 && activeIds[0] === task.id) {
              taskAskingDecision = true
            } else if (
              activeIds.length === 0 &&
              unblockedOpen === 1 &&
              task.status === 'open' &&
              (!task.waiting_on || task.waiting_on.length === 0)
            ) {
              taskAskingDecision = true
            }
          }
        }

        const isSoleUnblockedOpen = Boolean(
          m &&
            task.status === 'open' &&
            (!task.waiting_on || task.waiting_on.length === 0) &&
            !ownerHasInProgress.has(m.agent_id) &&
            (ownerUnblockedOpenCount.get(m.agent_id) || 0) === 1,
        )

        let visualState: FlowVisualState = 'later'
        let asideText = t('collab.auto.taskStatus.open')
        let sortRank = 5

        if (task.status === 'completed') {
          visualState = 'done'
          asideText = formatClock(task.updated_at)
          sortRank = 1
        } else if (taskAskingDecision) {
          visualState = 'waiting_user'
          asideText = t('collab.inspector.decisionTitle')
          sortRank = 2
        } else if (
          task.status === 'blocked' ||
          (isLatestRound && m?.status === 'failed' && (task.status === 'in_progress' || isSoleUnblockedOpen))
        ) {
          visualState = 'failed'
          asideText = t('collab.auto.taskStatus.blocked')
          sortRank = 2
        } else if (
          isLatestRound &&
          task.status === 'in_progress' &&
          (run.phase === 'paused' || m?.status === 'paused' || m?.paused_by_user)
        ) {
          visualState = 'paused'
          asideText = t('collab.seat.paused')
          sortRank = 2
        } else if (
          task.status === 'in_progress' &&
          task.review_state === 'pending_review'
        ) {
          if (isLatestRound && m?.status === 'running') {
            visualState = 'running'
            asideText = t('collab.auto.taskStatus.reviewing')
            sortRank = 2
          } else {
            visualState = 'pending_review'
            asideText = t('collab.auto.taskStatus.pending_review')
            sortRank = 3
          }
        } else if (
          task.status === 'in_progress' ||
          (isLatestRound && m?.status === 'running' && isSoleUnblockedOpen)
        ) {
          visualState = 'running'
          asideText = t('collab.auto.taskStatus.in_progress')
          sortRank = 2
        } else if (task.waiting_on && task.waiting_on.length > 0) {
          visualState = 'waiting_peer'
          const waitNames = resolveWaitLabels(task.waiting_on)
          asideText =
            waitNames.length > 0
              ? t('collab.auto.waitingPeerShort', { names: waitNames.join(listSep) })
              : t('collab.auto.taskStatus.open')
          sortRank = 4
        } else if (isLatestRound && m?.status === 'waiting_peer' && isSoleUnblockedOpen) {
          visualState = 'waiting_peer'
          const waitNames = m.wait?.pending?.length
            ? resolveWaitLabels(m.wait.pending)
            : m.wait?.pending_labels || []
          asideText =
            waitNames.length > 0
              ? t('collab.auto.waitingPeerShort', { names: waitNames.join(listSep) })
              : t('collab.auto.taskStatus.open')
          sortRank = 4
        } else if (
          isLatestRound &&
          (m?.paused_by_user || m?.status === 'paused') &&
          !ownerHasInProgress.has(m.agent_id)
        ) {
          visualState = 'paused'
          asideText = t('collab.seat.paused')
          sortRank = 4
        }

        const maxArtVer = task.artifact_refs.reduce((max, ref) => {
          const ver = task.artifact_versions?.[ref] ?? artifactsByName.get(ref)?.version ?? 1
          return Math.max(max, ver)
        }, 1)
        const revisionRound = Math.max(1 + (task.reopened_count || 0), maxArtVer)
        const isLeadCompletedOther = Boolean(
          task.status === 'completed' &&
            task.completed_by &&
            task.owner_id &&
            task.completed_by !== task.owner_id,
        )
        const ownerAuthoredTaskArtifact = Boolean(
          task.owner_id &&
            (task.artifact_refs || []).some(
              (ref) => artifactsByName.get(ref)?.owner_id === task.owner_id,
            ),
        )
        const isAcceptedByLead = Boolean(
          isLeadCompletedOther &&
            (task.review_state === 'accepted' ||
              (task.review_state == null && ownerAuthoredTaskArtifact)),
        )
        const isProxyDone = Boolean(isLeadCompletedOther && !isAcceptedByLead)
        const creatorFallback =
          task.created_by === 'user'
            ? t('collab.auto.initiatorSelf')
            : memberById.get(task.created_by)?.name || task.created_by || leadName

        const headlineText =
          task.status === 'completed' && task.note
            ? `${task.title} · ${cleanPlainPreview(task.note)}`
            : task.status === 'in_progress' && m && m.active_tool?.name
              ? `${task.title}（${t('collab.seat.callingTool', { name: m.active_tool.name })}）`
              : task.title

        // Attach artifact-scoped comms + (ONLY on owner's primary task) remaining unclaimed peer/group comms
        const artComms = taskArtifactCommMap.get(task.id) || []
        const isPrimaryCommHost = Boolean(
          m && ownerPrimaryCommTaskId.get(m.agent_id) === task.id,
        )
        const generalComms =
          m && isPrimaryCommHost
            ? groupExchangesFor(m.agent_id, [], r.index, minTs, maxTs, claimedExchangeIds, true)
            : []
        const mergedCommMap = new Map<string, FlowCommGroup>()
        for (const cg of [...artComms, ...generalComms]) {
          const existing = mergedCommMap.get(cg.key)
          if (existing) {
            for (const ex of cg.exchanges) {
              if (!existing.exchanges.some((x) => x.id === ex.id)) existing.exchanges.push(ex)
            }
          } else {
            mergedCommMap.set(cg.key, { ...cg, exchanges: [...cg.exchanges] })
          }
        }
        const taskCommGroups = Array.from(mergedCommMap.values()).slice(0, 2)

        const downstreamTasks: FlowDownstreamInfo[] = (task.downstream_tasks || []).map((dt) => ({
          id: dt.id,
          title: dt.title,
          ownerName:
            (dt.owner_id ? memberById.get(dt.owner_id)?.name : '') ||
            dt.owner_name ||
            dt.title,
          status: dt.status,
          waitingOn: dt.waiting_on || [],
        }))

        const item: FlowRowItem = {
          key: `r${r.index}:task:${task.id}`,
          task,
          member: m,
          agentId: task.owner_id,
          ownerName: task.owner_name || m?.name || t('collab.inspector.unclaimed'),
          visualState,
          headlineText,
          summaryText:
            cleanPlainPreview(
              task.note ||
                task.description ||
                (visualState === 'running' ? m?.latest_action || m?.note || '' : ''),
            ) || task.title,
          asideText,
          updatedAt: task.updated_at,
          createdByName: task.created_by_name || creatorFallback,
          downstreamNames: task.downstream_names || [],
          downstreamTasks,
          revisionRound,
          isAcceptedByLead,
          acceptedByName: isAcceptedByLead
            ? task.completed_by_name || task.completed_by || null
            : null,
          isProxyDone,
          proxyByName: isProxyDone ? task.completed_by_name || task.completed_by || null : null,
          artifactRefs: task.artifact_refs || [],
          artifactVersions: task.artifact_versions,
          staleArtifacts: task.stale_artifacts || [],
          commGroups: taskCommGroups,
          isSeatAnchor: isSeat,
          isChangedSinceSeen: Boolean(m && changedActors.has(m.agent_id)),
        }

        entries.push({
          kind: 'row',
          item,
          sortTs: task.updated_at || (r.startTs + tIdx * 0.01),
          sortRank,
          seq: tIdx,
        })
      }

      // B. Build rows for members who participated in this round WITHOUT a task in this round
      //    (Strict round scoping + backed by persistent `r.persistedRound` so 150-event truncation NEVER loses participants!)
      const persistedParticipantSet = new Set(r.persistedRound?.participant_ids || [])
      const persistedSummaries = r.persistedRound?.member_summaries || {}
      const isRoundDoneByState = Boolean(
        r.completedEvent !== null ||
          r.persistedRound?.status === 'completed' ||
          r.backendDelivery !== null,
      )

      for (let mIdx = 0; mIdx < run.members.length; mIdx += 1) {
        const m = run.members[mIdx]
        if (roundTaskOwners.has(m.agent_id)) continue

        const msgEv = memberMsgInRound.get(m.agent_id)
        const artEvs = memberArtInRound.get(m.agent_id) || []
        const anyEv = memberAnyEventInRound.get(m.agent_id)
        const settledTs = memberSettledTsInRound.get(m.agent_id)
        const persistedSummary = persistedSummaries[m.agent_id]
        const persistedParticipant = persistedParticipantSet.has(m.agent_id)
        const isLeadInDoneRound = m.is_lead && isRoundDoneByState
        const isLiveActiveNow = Boolean(
          isLatestRound &&
            (m.status === 'running' ||
              m.status === 'queued' ||
              m.status === 'waiting_peer' ||
              m.status === 'waiting_user' ||
              m.status === 'failed' ||
              m.status === 'paused' ||
              m.paused_by_user ||
              run.pending_decision?.asked_by === m.agent_id),
        )
        // Strictly verify last_active_at >= minTs so a member who replied in plain text (without collab_send)
        // in THIS round IS recognized, while untouched prior-round members (last_active_at < minTs) NEVER bleed in!
        const activeInLatestRoundByTs = Boolean(
          isLatestRound &&
            m.usage.wakes > 0 &&
            (m.last_active_at || 0) >= minTs &&
            (minTs > 0 || rawRounds.length === 1),
        )
        const participatedInThisRound = Boolean(
          msgEv ||
            artEvs.length > 0 ||
            anyEv ||
            settledTs ||
            persistedParticipant ||
            persistedSummary ||
            isLeadInDoneRound ||
            isLiveActiveNow ||
            activeInLatestRoundByTs,
        )

        // Prior historical rounds only list members who actually acted in that round;
        // latest round shows all members (with unwoken members cleanly dimmed as standby, NEVER stale prior-round done!).
        if (!isLatestRound && !participatedInThisRound) continue

        const isSeat = Boolean(isLatestRound && !seatAssignedInRound.has(m.agent_id))
        if (isSeat) seatAssignedInRound.add(m.agent_id)

        const askingDecision = Boolean(
          isLatestRound &&
            (m.status === 'waiting_user' ||
              (run.pending_decision?.asked_by === m.agent_id && !run.pending_decision.task_id)),
        )

        let visualState: FlowVisualState = 'later'
        let asideText = t('collab.auto.idleStandby')
        let sortRank = 5
        let isLeadWrapUp = false

        if (askingDecision) {
          visualState = 'waiting_user'
          asideText = t('collab.inspector.decisionTitle')
          sortRank = 2
        } else if (isLatestRound && m.status === 'failed') {
          visualState = 'failed'
          asideText = m.status_label
          sortRank = 2
        } else if (isLatestRound && (m.status === 'running' || m.status === 'queued')) {
          visualState = 'running'
          asideText = t('collab.auto.taskStatus.in_progress')
          sortRank = 2
        } else if (isLatestRound && m.status === 'waiting_peer') {
          visualState = 'waiting_peer'
          const waitNames = m.wait?.pending?.length
            ? resolveWaitLabels(m.wait.pending)
            : m.wait?.pending_labels || []
          asideText =
            waitNames.length > 0
              ? t('collab.auto.waitingPeerShort', {
                  names: waitNames.join(listSep),
                })
              : m.status_label
          sortRank = 4
        } else if (isLatestRound && (m.status === 'paused' || m.paused_by_user)) {
          visualState = 'paused'
          asideText = t('collab.seat.paused')
          sortRank = 4
        } else if (isLeadInDoneRound) {
          visualState = 'done'
          const doneTs =
            r.completedEvent?.ts ||
            r.backendDelivery?.ts ||
            r.persistedRound?.end_ts ||
            m.last_active_at
          asideText = formatClock(doneTs)
          sortRank = 3
          isLeadWrapUp = true
        } else if (participatedInThisRound) {
          visualState = 'done'
          const ts =
            msgEv?.ts ||
            persistedSummary?.ts ||
            anyEv?.ts ||
            (activeInLatestRoundByTs ? m.last_active_at : 0) ||
            settledTs ||
            0
          asideText = ts ? formatClock(ts) : t('collab.auto.taskStatus.completed')
          sortRank = 1
        }

        // Compose crisp, authentic headline text scoped strictly to THIS round (never leaking prior-round PONG/completion notes)
        let headlineText = m.role || t('collab.seat.standby')
        if (isLeadInDoneRound) {
          headlineText = t('collab.auto.completedDeliveryStep')
        } else if (visualState === 'running') {
          const live = memberLive[m.agent_id]
          const runningTool = live?.tools?.find((x) => x.status === 'running')
          if (runningTool) {
            headlineText = t('collab.seat.callingTool', { name: runningTool.name })
          } else if (m.active_tool?.name) {
            headlineText = t('collab.seat.callingTool', { name: m.active_tool.name })
          } else if (anyEv && anyEv.title) {
            headlineText = anyEv.title
          } else {
            const candidate = m.latest_action || m.note || ''
            const isStalePriorNote =
              rawRounds.length > 1 &&
              !anyEv &&
              (candidate.includes('已完成最终交付') ||
                candidate.includes('已完成部分交付') ||
                (m.last_active_at > 0 && m.last_active_at < minTs))
            headlineText =
              candidate && !isStalePriorNote ? candidate : t('collab.seat.analyzing')
          }
        } else if (visualState === 'done') {
          const msgPreview =
            typeof msgEv?.data?.preview === 'string' && msgEv.data.preview.trim()
              ? firstLine(msgEv.data.preview)
              : ''
          const persistedPreview =
            persistedSummary?.preview && persistedSummary.preview.trim()
              ? firstLine(persistedSummary.preview)
              : ''
          const replyPreview =
            activeInLatestRoundByTs && m.last_reply ? firstLine(m.last_reply) : ''
          if (msgPreview) {
            headlineText = msgPreview
          } else if (persistedPreview) {
            headlineText = persistedPreview
          } else if (replyPreview) {
            headlineText = replyPreview
          } else if (anyEv?.title) {
            headlineText = anyEv.title
          } else if (activeInLatestRoundByTs && (m.latest_action || m.note)) {
            headlineText = m.latest_action || m.note
          } else if (settledTs || persistedParticipant) {
            headlineText = t('collab.auto.repliedTo', { target: leadName })
          }
        } else if (visualState !== 'later') {
          headlineText = resolveMemberLiveText(m)
        }

        const ownedArts = Array.from(
          new Set([
            ...artEvs
              .map((ev) => (typeof ev.data?.name === 'string' ? ev.data.name : ''))
              .filter(Boolean),
            ...(persistedSummary?.artifact_refs || []),
            ...(isLatestRound && rawRounds.length === 1
              ? run.artifacts.filter((a) => a.owner_id === m.agent_id).map((a) => a.name)
              : []),
          ]),
        )

        const rowTs = isLeadInDoneRound
          ? r.completedEvent?.ts ||
            r.backendDelivery?.ts ||
            r.persistedRound?.end_ts ||
            m.last_active_at
          : visualState === 'later'
            ? 0
            : msgEv?.ts ||
              persistedSummary?.ts ||
              anyEv?.ts ||
              (activeInLatestRoundByTs ? m.last_active_at : 0) ||
              settledTs ||
              0

        const summaryText =
          visualState === 'later'
            ? m.role || t('collab.seat.standby')
            : (typeof msgEv?.data?.preview === 'string' && msgEv.data.preview.trim()
                ? cleanPlainPreview(msgEv.data.preview)
                : '') ||
              (persistedSummary?.preview && persistedSummary.preview.trim()
                ? cleanPlainPreview(persistedSummary.preview)
                : '') ||
              (activeInLatestRoundByTs && m.last_reply ? cleanPlainPreview(m.last_reply) : '') ||
              headlineText ||
              m.role ||
              t('collab.seat.standby')

        const item: FlowRowItem = {
          key: `r${r.index}:member:${m.agent_id}`,
          task: null,
          member: m,
          agentId: m.agent_id,
          ownerName: m.name,
          visualState,
          headlineText,
          summaryText,
          asideText,
          updatedAt: rowTs,
          createdByName: m.is_lead ? t('collab.auto.initiatorSelf') : leadName,
          downstreamNames: [],
          downstreamTasks: [],
          revisionRound: 1,
          isAcceptedByLead: false,
          acceptedByName: null,
          isProxyDone: false,
          proxyByName: null,
          artifactRefs: ownedArts,
          staleArtifacts: [],
          commGroups:
            visualState === 'later'
              ? []
              : groupExchangesFor(
                  m.agent_id,
                  ownedArts,
                  r.index,
                  minTs,
                  maxTs,
                  claimedExchangeIds,
                  true,
                ),
          isSeatAnchor: isSeat,
          isChangedSinceSeen: changedActors.has(m.agent_id),
          isLeadWrapUp,
        }

        entries.push({
          kind: 'row',
          item,
          sortTs: rowTs || Number.MAX_SAFE_INTEGER,
          sortRank,
          seq: anyEv?.seq ?? persistedSummary?.seq ?? 10000 + mIdx,
        })
      }

      // C. Include any mid-round Boss interjections (merge timeline + persisted mid_interjections so truncation never drops them)
      const seenMidBossSeqs = new Set<number>()
      for (const ev of r.events) {
        if (ev.type === 'user.interjected' && ev !== r.triggerEvent && ev.seq !== r.triggerEvent?.seq) {
          seenMidBossSeqs.add(ev.seq)
          entries.push({
            kind: 'boss',
            ev,
            sortTs: ev.ts,
            sortRank: 1,
            seq: ev.seq,
          })
        }
      }
      for (const mi of r.persistedRound?.mid_interjections || []) {
        if (seenMidBossSeqs.has(mi.seq) || mi.seq === r.triggerEvent?.seq) continue
        seenMidBossSeqs.add(mi.seq)
        entries.push({
          kind: 'boss',
          ev: {
            seq: mi.seq,
            type: 'user.interjected',
            category: 'message',
            ts: mi.ts,
            actor_id: 'user',
            actor_name: t('collab.auto.bossLabel'),
            title: mi.title || `老板插话 → ${mi.target_name || t('collab.auto.targetChipAll')}`,
            detail: mi.content,
            data: {
              target_id: mi.target_id ?? null,
              target_name: mi.target_name ?? null,
              content: mi.content,
            },
          },
          sortTs: mi.ts,
          sortRank: 1,
          seq: mi.seq,
        })
      }

      // D. Sort entries cleanly along Past → Live Present → Wrap-up → Upcoming:
      //    - Tier 0: completed rows & mid-round boss interjections (sortRank === 1), ascending chronologically
      //    - Tier 1: live active rows (running / waiting_user / failed / paused, sortRank === 2), grouped so parallel rails stay unbroken
      //    - Tier 2: Lead round-completion wrap-up (sortRank === 3)
      //    - Tier 3: Waiting-peer & standby entries (sortRank >= 4)
      entries.sort((a, b) => {
        const toTier = (rank: number) => (rank <= 1 ? 0 : rank === 2 ? 1 : rank === 3 ? 2 : 3)
        const aTier = toTier(a.sortRank)
        const bTier = toTier(b.sortRank)
        if (aTier !== bTier) return aTier - bTier
        if (a.sortTs !== b.sortTs) return a.sortTs - b.sortTs
        if (a.sortRank !== b.sortRank) return a.sortRank - b.sortRank
        return a.seq - b.seq
      })

      // E. Mark adjacent running rows with subtle parallel rail indicators
      let runStart = -1
      const markRunSpan = (start: number, end: number) => {
        if (end - start < 1) return
        for (let i = start; i <= end; i += 1) {
          const entry = entries[i]
          if (entry.kind === 'row') {
            entry.item.parallelPos = i === start ? 'start' : i === end ? 'end' : 'mid'
          }
        }
      }
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]
        if (entry.kind === 'row' && entry.item.visualState === 'running') {
          if (runStart === -1) runStart = i
        } else {
          if (runStart !== -1) {
            markRunSpan(runStart, i - 1)
            runStart = -1
          }
        }
      }
      if (runStart !== -1) markRunSpan(runStart, entries.length - 1)

      const participantIds = new Set<string>()
      for (const e of entries) {
        if (e.kind === 'row' && e.item.agentId && e.item.visualState !== 'later') {
          participantIds.add(e.item.agentId)
        }
      }

      const endTs =
        r.backendDelivery?.ts ||
        r.completedEvent?.ts ||
        entries.reduce(
          (mx, e) => (e.sortTs < Number.MAX_SAFE_INTEGER ? Math.max(mx, e.sortTs) : mx),
          r.startTs,
        )

      // F. Build self-contained per-round Delivery Model (zero cross-round mixing)
      const isSingleRound = rawRounds.length === 1
      let delivery: RoundDeliveryModel | null = null
      const bd = r.backendDelivery
      const compData = r.completedEvent?.data || {}

      const fallbackLatestSummary =
        isLatestRound && run.phase === 'completed' && run.final_summary
          ? run.final_summary
          : ''
      const summaryText =
        (bd?.summary ??
          (typeof compData.summary === 'string' && compData.summary.trim()
            ? compData.summary
            : '') ??
          '') ||
        fallbackLatestSummary

      if (summaryText) {
        const compKindRaw =
          bd?.completion_kind ??
          (compData.completion_kind === 'partial' || compData.completion_kind === 'full'
            ? (compData.completion_kind as 'full' | 'partial')
            : isLatestRound && run.completion_kind
              ? run.completion_kind
              : 'full')
        const compKind: 'full' | 'partial' = compKindRaw === 'partial' ? 'partial' : 'full'

        const rawIncomplete =
          bd?.incomplete_required_tasks ??
          (Array.isArray(compData.incomplete_required_tasks)
            ? (compData.incomplete_required_tasks as CollabRunIncompleteTask[])
            : isLatestRound && run.incomplete_required_tasks
              ? run.incomplete_required_tasks
              : [])

        // Artifacts written or updated in THIS round specifically
        const roundWrittenMap = new Map<string, number>()
        if (r.persistedRound?.written_artifacts) {
          for (const wa of r.persistedRound.written_artifacts) {
            if (wa.name) roundWrittenMap.set(wa.name, wa.version || 1)
          }
        }
        if (bd?.written_artifacts) {
          for (const wa of bd.written_artifacts) {
            if (wa.name) roundWrittenMap.set(wa.name, wa.version || 1)
          }
        }
        for (const ev of r.events) {
          if (ev.type === 'artifact.written' && typeof ev.data?.name === 'string' && ev.data.name) {
            roundWrittenMap.set(ev.data.name, Number(ev.data.version || 1))
          }
        }
        for (const wg of roundTasks) {
          for (const ref of wg.artifact_refs || []) {
            if (!roundWrittenMap.has(ref)) {
              roundWrittenMap.set(
                ref,
                wg.artifact_versions?.[ref] ?? artifactsByName.get(ref)?.version ?? 1,
              )
            }
          }
        }

        const rawDelivNames: string[] =
          bd && Array.isArray(bd.deliverable_artifacts)
            ? bd.deliverable_artifacts
            : Array.isArray(compData.deliverable_artifacts)
              ? (compData.deliverable_artifacts as unknown[])
                  .map((x) => String(x || '').trim())
                  .filter(Boolean)
              : isLatestRound
                ? run.deliverable_artifacts
                : []

        const delivVersions: Record<string, number> =
          bd?.deliverable_versions ||
          (compData.deliverable_versions &&
          typeof compData.deliverable_versions === 'object' &&
          !Array.isArray(compData.deliverable_versions)
            ? (compData.deliverable_versions as Record<string, number>)
            : {})

        const toChip = (name: string, fallbackVer?: number): RoundArtifactChip => {
          const latest = artifactsByName.get(name)?.version
          const recorded =
            delivVersions[name] ?? fallbackVer ?? roundWrittenMap.get(name) ?? latest ?? 1
          const latestVer = latest ?? recorded
          return {
            name,
            recordedVersion: recorded,
            latestVersion: latestVer,
            isSuperseded: latestVer > recorded,
          }
        }

        const isSupplementalReplyName = (name: string) =>
          /_reply_w\d+(?:_\d+)?\.md$/i.test(name.trim())

        const formalDeliverables: RoundArtifactChip[] = []
        const otherArtifacts: RoundArtifactChip[] = []
        const hasExplicitDeliverables = rawDelivNames.length > 0

        if (hasExplicitDeliverables) {
          const seenAll = new Set<string>()
          for (const name of rawDelivNames) {
            if (!name || seenAll.has(name)) continue
            seenAll.add(name)
            if (isSupplementalReplyName(name)) {
              otherArtifacts.push(toChip(name))
            } else {
              formalDeliverables.push(toChip(name))
            }
          }
          if (isSingleRound) {
            for (const art of run.artifacts) {
              if (!seenAll.has(art.name)) {
                seenAll.add(art.name)
                otherArtifacts.push(toChip(art.name, art.version))
              }
            }
          } else {
            for (const [name, ver] of roundWrittenMap.entries()) {
              if (!seenAll.has(name)) {
                seenAll.add(name)
                otherArtifacts.push(toChip(name, ver))
              }
            }
          }
        } else if (isSingleRound) {
          for (const art of run.artifacts) {
            if (isSupplementalReplyName(art.name)) {
              otherArtifacts.push(toChip(art.name, art.version))
            } else {
              formalDeliverables.push(toChip(art.name, art.version))
            }
          }
        } else {
          for (const [name, ver] of roundWrittenMap.entries()) {
            if (isSupplementalReplyName(name)) {
              otherArtifacts.push(toChip(name, ver))
            } else {
              formalDeliverables.push(toChip(name, ver))
            }
          }
        }

        delivery = {
          summary: summaryText,
          summaryHtml: renderChatMarkdown(summaryText),
          ts: bd?.ts || r.completedEvent?.ts || run.updated_at || endTs,
          completionKind: compKind,
          incompleteRequiredTasks: rawIncomplete,
          formalDeliverables,
          otherArtifacts,
          hasExplicitDeliverables,
        }
      }

      return {
        index: r.index,
        triggerEvent: r.triggerEvent,
        completedEvent: r.completedEvent,
        delivery,
        entries,
        participantCount: participantIds.size,
        taskCount: roundTasks.length,
        startTs: r.startTs,
        endTs,
      }
    })

    return builtRounds
  }, [
    run.timeline,
    run.rounds,
    run.round_deliveries,
    run.created_at,
    run.updated_at,
    run.work_groups,
    run.members,
    run.artifacts,
    run.lead_id,
    run.phase,
    run.final_summary,
    run.deliverable_artifacts,
    run.completion_kind,
    run.incomplete_required_tasks,
    run.pending_decision,
    collaborations?.exchanges,
    memberById,
    taskById,
    memberLive,
    changedActors,
    listSep,
    t,
  ])

  const allFlowRows = useMemo<FlowRowItem[]>(
    () =>
      rounds.flatMap((r) =>
        r.entries
          .filter((e): e is Extract<RoundEntry, { kind: 'row' }> => e.kind === 'row')
          .map((e) => e.item),
      ),
    [rounds],
  )

  const latestRoundRows = useMemo<FlowRowItem[]>(() => {
    const last = rounds[rounds.length - 1]
    if (!last) return []
    return last.entries
      .filter((e): e is Extract<RoundEntry, { kind: 'row' }> => e.kind === 'row')
      .map((e) => e.item)
  }, [rounds])

  // Determine which row anchors the inline Pending Decision Card (P1-2: NEVER mis-anchor to a completed task!)
  const decisionAnchorKey = useMemo(() => {
    const dec = run.pending_decision
    if (!dec) return null
    if (dec.task_id) {
      const exact =
        latestRoundRows.find((it) => it.task?.id === dec.task_id) ||
        allFlowRows.find((it) => it.task?.id === dec.task_id)
      return exact ? exact.key : '__top__'
    }
    const asker = dec.asked_by
    const waitingUserRows = latestRoundRows.filter(
      (it) => it.agentId === asker && it.visualState === 'waiting_user',
    )
    if (waitingUserRows.length === 1) return waitingUserRows[0].key
    const activeRows = latestRoundRows.filter(
      (it) =>
        it.agentId === asker &&
        it.visualState !== 'done' &&
        it.visualState !== 'later',
    )
    if (activeRows.length === 1) return activeRows[0].key
    const memberOnlyRows = latestRoundRows.filter((it) => it.agentId === asker && !it.task)
    if (activeRows.length === 0 && memberOnlyRows.length === 1) {
      const hasCompletedTask = latestRoundRows.some(
        (it) => it.agentId === asker && it.task && it.visualState === 'done',
      )
      if (!hasCompletedTask) return memberOnlyRows[0].key
    }
    return '__top__'
  }, [run.pending_decision, latestRoundRows, allFlowRows])

  // Delegation groups for the right drawer (all tasks + active members)
  const delegationGroups = useMemo(() => {
    const groups = new Map<string, FlowRowItem[]>()
    const source = latestRoundRows.length > 0 ? latestRoundRows : allFlowRows
    for (const item of source) {
      const from = item.createdByName || t('collab.auto.initiatorSelf')
      const arr = groups.get(from) || []
      arr.push(item)
      groups.set(from, arr)
    }
    return Array.from(groups.entries())
  }, [latestRoundRows, allFlowRows, t])

  const latestCompletedRoundIndex = useMemo(() => {
    for (let i = rounds.length - 1; i >= 0; i -= 1) {
      if (rounds[i].delivery) return rounds[i].index
    }
    return null
  }, [rounds])

  const inspectorDeliveryPayload = useMemo(() => {
    const targetRound =
      (focusedDeliveryRound !== null
        ? rounds.find((r) => r.index === focusedDeliveryRound && r.delivery)
        : null) ||
      (latestCompletedRoundIndex !== null
        ? rounds.find((r) => r.index === latestCompletedRoundIndex && r.delivery)
        : null)
    if (!targetRound || !targetRound.delivery) {
      return {
        roundIndex: undefined as number | undefined,
        title: null as string | null,
        summary: run.final_summary,
        deliverableArtifacts: run.deliverable_artifacts,
        completionKind: run.completion_kind,
        incompleteRequiredTasks: run.incomplete_required_tasks,
        artifacts: run.artifacts,
      }
    }
    const del = targetRound.delivery
    const isMulti = rounds.length > 1
    const title = isMulti
      ? del.completionKind === 'partial'
        ? t('collab.auto.roundPartialDeliveryTitle', { round: targetRound.index })
        : t('collab.auto.roundDeliveryTitle', { round: targetRound.index })
      : null
    const formalNames = del.formalDeliverables.map((c) => c.name)
    const allowedNames = new Set([
      ...formalNames,
      ...del.otherArtifacts.map((c) => c.name),
    ])
    const scopedArtifacts =
      isMulti && allowedNames.size > 0
        ? run.artifacts.filter((a) => allowedNames.has(a.name))
        : run.artifacts
    return {
      roundIndex: targetRound.index,
      title,
      summary: del.summary,
      deliverableArtifacts: del.hasExplicitDeliverables ? formalNames : [],
      completionKind: del.completionKind,
      incompleteRequiredTasks: del.incompleteRequiredTasks,
      artifacts: scopedArtifacts,
    }
  }, [
    focusedDeliveryRound,
    latestCompletedRoundIndex,
    rounds,
    run.final_summary,
    run.deliverable_artifacts,
    run.completion_kind,
    run.incomplete_required_tasks,
    run.artifacts,
    t,
  ])

  // Pointer drag resize for right slide-over drawer
  const handleResizerPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      e.preventDefault()
      const shellEl = shellRef.current
      if (!shellEl) return
      setIsDraggingSplit(true)

      let latestPct = drawerPct
      const handleMove = (ev: PointerEvent) => {
        const rect = shellEl.getBoundingClientRect()
        if (rect.width <= 0) return
        const raw = ((rect.right - ev.clientX) / rect.width) * 100
        latestPct =
          Math.round(Math.min(MAX_DRAWER_PCT, Math.max(MIN_DRAWER_PCT, raw)) * 10) / 10
        setDrawerPct(latestPct)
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
    },
    [drawerPct],
  )

  const handleResizerDoubleClick = useCallback(() => {
    setDrawerPct(DEFAULT_DRAWER_PCT)
    try {
      window.localStorage.setItem(SPLIT_STORAGE_KEY, String(DEFAULT_DRAWER_PCT))
    } catch {
      /* ignore */
    }
  }, [])

  const handleSelectMemberDrawer = (agentId: string) => {
    setSelectedMemberId(agentId)
    setDrawerMode('member')
    setRightMaximized(false)
  }

  const handleOpenArtifact = async (
    name: string,
    opts?: { recordedVersion?: number | null },
  ) => {
    const reqId = ++artifactReqIdRef.current
    const recordedVersion = opts?.recordedVersion ?? null
    setDrawerMode('artifact')
    setRightMaximized(false)
    setActiveArtifact({ name, content: '', loading: true, recordedVersion })
    try {
      const content = await getCollabRunArtifactText(run.run_id, name)
      if (reqId !== artifactReqIdRef.current) return
      setActiveArtifact({ name, content, loading: false, recordedVersion })
    } catch (err) {
      if (reqId !== artifactReqIdRef.current) return
      setActiveArtifact({
        name,
        content: err instanceof Error ? err.message : t('collab.auto.readArtifactFailed'),
        loading: false,
        recordedVersion,
      })
    }
  }

  const handleToggleDrawerNav = (target: 'delegation' | 'collab' | 'artifacts' | 'stream') => {
    if (target === 'artifacts') {
      if (drawerMode === 'artifact') {
        setDrawerMode(null)
        setRightMaximized(false)
        return
      }
      if (activeArtifact?.name) {
        setDrawerMode('artifact')
        return
      }
      if (run.artifacts.length > 0) {
        const formalCandidates =
          inspectorDeliveryPayload.deliverableArtifacts.length > 0
            ? inspectorDeliveryPayload.deliverableArtifacts
            : run.deliverable_artifacts
        const preferred =
          formalCandidates.find((name) => run.artifacts.some((a) => a.name === name)) ||
          run.artifacts[0].name
        void handleOpenArtifact(preferred)
        return
      }
      setDrawerMode('artifact')
      return
    }
    if (drawerMode === target) {
      setDrawerMode(null)
      setRightMaximized(false)
    } else {
      setDrawerMode(target)
      setRightMaximized(false)
    }
  }

  const handleFocusDirectMessage = (agentId: string) => {
    setInterjectTarget(agentId)
    setMentionOpen(false)
    if (rightMaximized) {
      setRightMaximized(false)
    }
    if (shellWidth < 980) {
      setDrawerMode(null)
    }
    setFocusCommandTick((n) => n + 1)
  }

  const handleFocusDelegationRow = (rowKey: string) => {
    setExpandedInline({ rowKey, kind: 'work' })
    const match = /^r(\d+):/.exec(rowKey)
    if (match) {
      const roundIdx = Number(match[1])
      setRoundProcessOpenOverrides((prev) => ({ ...prev, [roundIdx]: true }))
    }
    if (rightMaximized) {
      setRightMaximized(false)
    }
    if (shellWidth < 980) {
      setDrawerMode(null)
    }
    setScrollFlowTarget((prev) => ({ key: rowKey, tick: (prev?.tick || 0) + 1 }))
  }

  // Deterministic post-commit focus after exiting full-width / compact drawer for DM
  useEffect(() => {
    if (focusCommandTick === 0) return
    if (drawerMode !== null && (rightMaximized || shellWidth < 720)) return
    commandInputRef.current?.focus()
  }, [focusCommandTick, drawerMode, rightMaximized, shellWidth])

  // Deterministic post-commit scroll to targeted delegation row once stage & round are mounted
  useEffect(() => {
    if (!scrollFlowTarget) return
    if (drawerMode !== null && (rightMaximized || shellWidth < 720)) return
    const rootEl = stageScrollRef.current || shellRef.current
    const target = rootEl?.querySelector(
      `[data-flow-key="${scrollFlowTarget.key}"]`,
    ) as HTMLElement | null
    target?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
  }, [scrollFlowTarget, drawerMode, rightMaximized, shellWidth])

  const scrollStageToBottom = useCallback((smooth = false) => {
    const el = stageScrollRef.current
    if (!el) return
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
    }
  }, [])

  const handleStageScroll = useCallback(() => {
    const el = stageScrollRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distFromBottom <= 100
  }, [])

  // Sticky-bottom auto-follow: jump to bottom when a new round starts / multi-round opens,
  // and keep following live updates while user stays near bottom (yields immediately when user scrolls up)
  useEffect(() => {
    if (!expanded) return
    const runChanged = prevRunIdRef.current !== run.run_id
    const roundIncreased =
      !runChanged && prevRoundCountRef.current > 0 && rounds.length > prevRoundCountRef.current

    if (runChanged) {
      prevRunIdRef.current = run.run_id
      prevRoundCountRef.current = rounds.length
      stickToBottomRef.current = true
      if (rounds.length > 1 || run.phase === 'running' || run.phase === 'paused') {
        requestAnimationFrame(() => scrollStageToBottom(false))
      }
      return
    }

    if (roundIncreased) {
      prevRoundCountRef.current = rounds.length
      stickToBottomRef.current = true
      requestAnimationFrame(() => scrollStageToBottom(true))
      return
    }

    prevRoundCountRef.current = rounds.length
    if (stickToBottomRef.current && (run.phase === 'running' || run.phase === 'waiting_user' || run.phase === 'paused' || rounds.length > 1)) {
      requestAnimationFrame(() => scrollStageToBottom(false))
    }
  }, [expanded, run.run_id, run.last_seq, run.phase, rounds.length, scrollStageToBottom])

  const runGuardedAction = useCallback(
    async (fn: () => Promise<void>): Promise<boolean> => {
      if (busyAction) return false
      setBusyAction(true)
      setActionError(null)
      try {
        await fn()
        return true
      } catch (err) {
        const msg =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : typeof err === 'string' && err.trim()
              ? err.trim()
              : t('collab.ui.unknownError')
        setActionError(msg)
        return false
      } finally {
        setBusyAction(false)
      }
    },
    [busyAction, t],
  )

  const handleSendInterjection = async () => {
    const trimmed = interjectText.trim()
    if (!trimmed || busyAction) return
    const wasPausedOrFailed = run.phase === 'paused' || run.phase === 'failed'
    let serverQueued: boolean | undefined
    stickToBottomRef.current = true
    const ok = await runGuardedAction(async () => {
      const receipt = await onSendInterjection(trimmed, interjectTarget || null)
      if (receipt && typeof receipt === 'object' && typeof receipt.queuedWhilePaused === 'boolean') {
        serverQueued = receipt.queuedWhilePaused
      }
    })
    if (ok) {
      setInterjectText('')
      const shouldNotifyQueued =
        typeof serverQueued === 'boolean' ? serverQueued : wasPausedOrFailed
      setQueuedPausedNotice(shouldNotifyQueued)
      requestAnimationFrame(() => scrollStageToBottom(true))
    }
  }

  const handleDecisionSubmit = async (answer: string, decisionId?: string): Promise<boolean> => {
    const trimmed = answer.trim()
    if (!trimmed || busyAction) return false
    const ok = await runGuardedAction(async () => {
      await onSubmitDecision(trimmed, decisionId)
    })
    if (ok) {
      setDecisionInput('')
    }
    return ok
  }

  const handlePauseRun = async () => {
    await runGuardedAction(onPauseRun)
  }

  const handleResumeRun = async (options?: ResumeCollabRunOptions) => {
    await runGuardedAction(() => onResumeRun(options))
  }

  const handleRequestUnlimitedResume = async () => {
    if (busyAction || !canOfferUnlimitedResume) return
    const ok = await confirmAction(
      t(isTokenOnlyLimitPaused ? 'collab.auto.unlimitedTokensConfirmTitle' : 'collab.auto.unlimitedConfirmTitle'),
      t(isTokenOnlyLimitPaused ? 'collab.auto.unlimitedTokensConfirmBody' : 'collab.auto.unlimitedConfirmBody'),
      'warning',
      t(isTokenOnlyLimitPaused ? 'collab.auto.unlimitedTokensConfirmBtn' : 'collab.auto.unlimitedConfirmBtn'),
    )
    if (!ok) return
    await handleResumeRun(
      isTokenOnlyLimitPaused ? { unlimited_tokens: true } : { unlimited_budget: true },
    )
  }

  const handleRequestStopRun = async () => {
    if (busyAction) return
    const ok = await confirmAction(
      t('collab.auto.stopConfirmTitle'),
      t('collab.auto.stopConfirmBody'),
      'danger',
      t('collab.auto.stopConfirmBtn'),
    )
    if (!ok) return
    await runGuardedAction(onStopRun)
  }

  const handleToggleMemberPause = async (
    agentId: string,
    currentlyPaused: boolean,
    options?: { saveDraft?: boolean },
  ) => {
    await runGuardedAction(() =>
      options
        ? onToggleMemberPause(agentId, currentlyPaused, options)
        : onToggleMemberPause(agentId, currentlyPaused),
    )
  }

  const handleMarkSeen = async () => {
    const ok = await runGuardedAction(onMarkSeen)
    if (ok) {
      setDigestOpen(false)
      setHighlightChanged(false)
    }
  }

  const handleCopyRoundDelivery = (roundIndex: number, text: string) => {
    if (!text) return
    void navigator.clipboard?.writeText(text)
    setCopiedDeliveryRound(roundIndex)
    setTimeout(() => {
      setCopiedDeliveryRound((cur) => (cur === roundIndex ? null : cur))
    }, 1500)
  }

  // Collapsed lightweight top status bar
  if (!expanded) {
    return (
      <div
        className={`collab-auto-banner${run.needs_user_attention ? ' is-attention' : ''}`}
        data-testid="collab-auto-banner"
      >
        <div className="collab-auto-banner-left">
          <span
            className={`collab-auto-dot is-${run.phase}${isPartialDelivery ? ' is-partial' : ''}`}
            aria-hidden="true"
          />
          <span className="collab-auto-phase-tag">{run.phase_label}</span>
          <span className="collab-auto-headline" title={run.headline}>
            {run.headline}
          </span>
        </div>
        <div className="collab-auto-banner-right">
          {run.unread_milestones > 0 && (
            <span className="collab-auto-pill is-unread">
              {t('collab.auto.sinceYouLeftPill', { count: run.unread_milestones })}
            </span>
          )}
          {run.usage.total.input_tokens > 0 && (
            <span className="collab-auto-pill" title={t('collab.auto.kvCacheTitle')}>
              KV {cachePct}%
            </span>
          )}
          <button
            type="button"
            className={`mc-btn${run.needs_user_attention ? ' is-primary' : ''}`}
            onClick={() => onToggleExpanded(true)}
          >
            <span>
              {run.needs_user_attention
                ? t('collab.auto.inspectAndHandle')
                : t('collab.auto.expandCockpit')}
            </span>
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

  const totalTasksDisplay = Math.max(run.counts.tasks_total, run.work_groups.length)
  const drawerIsOpen = drawerMode !== null
  const layoutMode: 'split' | 'overlay' | 'compact' =
    shellWidth >= 980 ? 'split' : shellWidth >= 720 ? 'overlay' : 'compact'
  const drawerFillsStage = drawerIsOpen && (rightMaximized || layoutMode === 'compact')
  const showSplitResizer = drawerIsOpen && !rightMaximized && layoutMode === 'split'
  const isOverlayDrawer = drawerIsOpen && !rightMaximized && layoutMode === 'overlay'
  const effectiveStageWidth = showSplitResizer
    ? shellWidth * (1 - drawerPct / 100)
    : shellWidth
  const isCompactHeader = effectiveStageWidth < 700
  const hasAnyDelivery = latestCompletedRoundIndex !== null
  const headerHeadlineText =
    rounds.length > 1 && run.phase === 'completed' && !isPartialDelivery
      ? t('collab.auto.multiRoundCompletedHeadline', { count: rounds.length })
      : run.headline
  const targetMemberName = interjectTarget ? memberById.get(interjectTarget)?.name : null

  const renderInlineDecisionCard = () => {
    if (!run.pending_decision) return null
    const askerName =
      memberById.get(run.pending_decision.asked_by)?.name || run.pending_decision.asked_by
    return (
      <div className="mc-inline-decision" data-testid="collab-auto-decision-card">
        <div className="mc-inline-decision-head">
          <span className="mc-inline-decision-title">
            <HelpCircle size={14} />
            {t('collab.inspector.decisionTitle')}
          </span>
          <span className="mc-inline-decision-asker">
            {t('collab.auto.decisionAskedBy', { name: askerName })}
          </span>
        </div>
        <div className="mc-inline-decision-question">{run.pending_decision.question}</div>
        {run.pending_decision.options.length > 0 && (
          <div className="mc-decision-options">
            {run.pending_decision.options.map((opt) => (
              <button
                key={opt}
                type="button"
                className="mc-btn is-primary"
                disabled={busyAction}
                onClick={() => {
                  void handleDecisionSubmit(opt, run.pending_decision?.id)
                }}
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
                void handleDecisionSubmit(decisionInput, run.pending_decision?.id)
              }
            }}
          />
          <button
            type="button"
            className="mc-btn is-primary"
            disabled={!decisionInput.trim() || busyAction}
            onClick={() => {
              void handleDecisionSubmit(decisionInput, run.pending_decision?.id)
            }}
          >
            {t('collab.inspector.confirm')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <section
      className={`mc-workbench${isDraggingSplit ? ' is-resizing' : ''}`}
      data-testid="collab-auto-workbench"
    >
      <div
        ref={shellRef}
        className={`mc-shell is-layout-${layoutMode}${isCompactHeader ? ' is-compact-header' : ''}${drawerIsOpen ? ' is-drawer-open' : ''}${rightMaximized ? ' is-right-maximized' : ''}`}
      >
        {/* ─── Primary Quiet Single-Column Stage ─── */}
        {!drawerFillsStage && (
          <div className="mc-stage-wrap">
            <div
              className="mc-stage-scroll"
              ref={stageScrollRef}
              onScroll={handleStageScroll}
            >
              <div
                className={`mc-canvas${run.phase === 'paused' || run.phase === 'failed' || isBlockedOnPausedMembers || visibleStalledMembers.length > 0 ? ' has-bottom-recovery' : ''}`}
              >
                {/* 1. Calm Minimal Header */}
                <header className="mc-run-header">
                  <div className="mc-eyebrow">
                    <div className="mc-eyebrow-left">
                      <span
                        className={`collab-auto-dot is-${run.phase}${isPartialDelivery ? ' is-partial' : ''}`}
                      />
                      <span
                        className={`mc-phase-label is-${run.phase}${isPartialDelivery ? ' is-partial' : ''}`}
                      >
                        {run.phase_label}
                      </span>
                      <span className="mc-dot-sep" aria-hidden="true" />
                      <span className="mc-eyebrow-meta">
                        {t('collab.auto.councilMembers', { count: run.members.length })}
                      </span>
                    </div>

                    <nav className="mc-eyebrow-nav" role="tablist">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={drawerMode === 'delegation'}
                        className={`mc-nav-btn${drawerMode === 'delegation' ? ' is-active' : ''}`}
                        onClick={() => handleToggleDrawerNav('delegation')}
                      >
                        <Layers size={13} />
                        <span>{t('collab.auto.navDelegation')}</span>
                      </button>

                      <button
                        type="button"
                        role="tab"
                        aria-selected={drawerMode === 'collab'}
                        className={`mc-nav-btn${drawerMode === 'collab' ? ' is-active' : ''}`}
                        onClick={() => handleToggleDrawerNav('collab')}
                      >
                        <GitBranch size={13} />
                        <span>{t('collab.auto.navCollab')}</span>
                        {collabBadgeCount > 0 && (
                          <span className="mc-nav-num">{collabBadgeCount}</span>
                        )}
                      </button>

                      <button
                        type="button"
                        role="tab"
                        aria-selected={drawerMode === 'artifact'}
                        className={`mc-nav-btn${drawerMode === 'artifact' ? ' is-active' : ''}`}
                        onClick={() => handleToggleDrawerNav('artifacts')}
                      >
                        <FileText size={13} />
                        <span>{t('collab.auto.navArtifacts')}</span>
                        {run.artifacts.length > 0 && (
                          <span className="mc-nav-num">{run.artifacts.length}</span>
                        )}
                      </button>

                      <button
                        type="button"
                        role="tab"
                        aria-selected={drawerMode === 'stream'}
                        className={`mc-nav-btn${drawerMode === 'stream' ? ' is-active' : ''}`}
                        onClick={() => handleToggleDrawerNav('stream')}
                      >
                        <Activity size={13} />
                        <span>{t('collab.auto.navStream')}</span>
                      </button>

                      {run.unread_milestones > 0 && (
                        <button
                          type="button"
                          className={`mc-unread-btn${digestOpen ? ' is-open' : ''}`}
                          data-testid="mc-unread-toggle"
                          aria-expanded={digestOpen}
                          onClick={() => setDigestOpen((v) => !v)}
                          title={t('collab.auto.unreadBtnTitle')}
                        >
                          {t('collab.auto.unreadBtn', { count: run.unread_milestones })}
                        </button>
                      )}

                      {run.phase === 'running' && (
                        <button
                          type="button"
                          className="mc-nav-btn is-pause-live"
                          data-testid="mc-header-pause-btn"
                          disabled={busyAction}
                          title={t('collab.auto.pauseTitle')}
                          aria-label={t('collab.auto.pause')}
                          onClick={() => {
                            void handlePauseRun()
                          }}
                        >
                          <Pause size={13} />
                          <span>{t('collab.auto.pause')}</span>
                        </button>
                      )}

                      <div className="mc-more-wrap" ref={moreRef}>
                        <button
                          type="button"
                          className={`mc-nav-btn is-icon-only${moreOpen ? ' is-active' : ''}`}
                          aria-expanded={moreOpen}
                          aria-label={t('collab.auto.moreAria')}
                          title={t('collab.auto.moreAria')}
                          onClick={() => setMoreOpen((v) => !v)}
                        >
                          <MoreHorizontal size={15} />
                        </button>

                        {moreOpen && (
                          <div className="mc-more-popover">
                            <div className="mc-pop-meta">
                              <div className="mc-pop-meta-row">
                                <span>{t('collab.auto.budgetLabel')}</span>
                                <b>
                                  {formatTokens(budgetUsed)}
                                  {budgetMax > 0 ? ` / ${formatTokens(budgetMax)}` : ''}
                                </b>
                              </div>
                              <div className="mc-pop-meta-row">
                                <span>{t('collab.auto.kvHitLabel')}</span>
                                <b>{cachePct}%</b>
                              </div>
                              {budgetMax > 0 && (
                                <div
                                  className={`mc-budget-bar${budgetPct >= 95 ? ' is-danger' : budgetPct >= 80 ? ' is-warn' : ''}`}
                                >
                                  <i style={{ width: `${budgetPct}%` }} />
                                </div>
                              )}
                            </div>

                            {run.phase === 'running' && (
                              <button
                                type="button"
                                className="mc-pop-action"
                                disabled={busyAction}
                                onClick={() => {
                                  setMoreOpen(false)
                                  void handlePauseRun()
                                }}
                              >
                                <Pause size={13} />
                                <span>{t('collab.auto.pause')}</span>
                              </button>
                            )}
                            {(run.phase === 'paused' || run.phase === 'failed') && (
                              <button
                                type="button"
                                className="mc-pop-action"
                                disabled={busyAction}
                                onClick={() => {
                                  setMoreOpen(false)
                                  void handleResumeRun(primaryResumeAction.options)
                                }}
                              >
                                <Play size={13} />
                                <span>{primaryResumeAction.label}</span>
                              </button>
                            )}
                            {isTerminal && onStartNewRun && (
                              <button
                                type="button"
                                className="mc-pop-action"
                                onClick={() => {
                                  setMoreOpen(false)
                                  onStartNewRun()
                                }}
                              >
                                <Plus size={13} />
                                <span>{t('collab.auto.newRun')}</span>
                              </button>
                            )}
                            {!isTerminal && (
                              <button
                                type="button"
                                className="mc-pop-action is-danger"
                                disabled={busyAction}
                                onClick={() => {
                                  setMoreOpen(false)
                                  void handleRequestStopRun()
                                }}
                              >
                                <Square size={12} />
                                <span>{t('collab.auto.stop')}</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        className="mc-nav-btn is-collapse"
                        onClick={() => onToggleExpanded(false)}
                        title={t('collab.auto.collapse')}
                      >
                        <ChevronUp size={14} />
                      </button>
                    </nav>
                  </div>

                  <div className="mc-title-row">
                    <h2 className="mc-goal-title" title={run.goal}>
                      {run.goal}
                    </h2>
                    <div className="mc-title-meta-right">
                      {totalTasksDisplay > 0 && (
                        <div
                          className="mc-progress-meta"
                          title={t('collab.auto.completedCount', {
                            done: run.counts.tasks_completed,
                            total: totalTasksDisplay,
                          })}
                        >
                          {run.counts.tasks_completed} / {totalTasksDisplay}
                        </div>
                      )}
                      {hasAnyDelivery && (
                        <button
                          type="button"
                          className="mc-jump-delivery-btn"
                          onClick={() => {
                            deliveryRef.current?.scrollIntoView({
                              behavior: 'smooth',
                              block: 'end',
                            })
                          }}
                        >
                          <span>
                            {rounds.length > 1
                              ? t('collab.auto.jumpToLatestDelivery')
                              : t('collab.auto.jumpToDelivery')}
                          </span>
                          <ArrowDown size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  <div
                    className={`mc-headline-row is-${run.phase}${isPartialDelivery ? ' is-partial' : ''}`}
                  >
                    {run.phase === 'waiting_user' ? (
                      <HelpCircle size={14} />
                    ) : run.phase === 'failed' || isPartialDelivery ? (
                      <AlertTriangle size={14} />
                    ) : run.phase === 'completed' ? (
                      <CheckCircle2 size={14} />
                    ) : run.phase === 'paused' ? (
                      <Pause size={14} />
                    ) : (
                      <Activity size={14} />
                    )}
                    <span>{headerHeadlineText}</span>
                  </div>

                  {/* Collapsible "Since You Left" Digest Card */}
                  {digestOpen && run.unread_milestones > 0 && (
                    <div className="mc-unread-digest" data-testid="mc-unread-digest">
                      <div className="mc-unread-digest-head">
                        <div className="mc-unread-digest-title">
                          <Sparkles size={13} />
                          <span>
                            {t('collab.auto.digestTitle', { count: run.unread_milestones })}
                          </span>
                          <span
                            className={`mc-digest-status${run.needs_user_attention ? ' is-warn' : ''}`}
                          >
                            {run.phase_label} ·{' '}
                            {run.needs_user_attention
                              ? t('collab.auto.needsAttention')
                              : t('collab.auto.noActionNeeded')}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="mc-icon-btn"
                          aria-label={t('collab.auto.closeDigestAria')}
                          onClick={() => setDigestOpen(false)}
                        >
                          <X size={13} />
                        </button>
                      </div>

                      <div className="mc-unread-digest-list">
                        {run.since_last_seen.length === 0 ? (
                          <div className="mc-empty-hint">{t('collab.auto.digestEmpty')}</div>
                        ) : (
                          run.since_last_seen.map((ev) => {
                            const artRefs = Array.isArray(ev.data?.artifact_refs)
                              ? (ev.data.artifact_refs as string[])
                              : typeof ev.data?.name === 'string' &&
                                  ev.type === 'artifact.written'
                                ? [ev.data.name as string]
                                : []
                            return (
                              <div key={ev.seq} className="mc-digest-row">
                                <span className="mc-digest-time">{formatClock(ev.ts)}</span>
                                <div className="mc-digest-body">
                                  <div className="mc-digest-row-title">{ev.title}</div>
                                  {ev.detail && (
                                    <div className="mc-digest-row-detail">
                                      {cleanPlainPreview(ev.detail)}
                                    </div>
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
                            ? t('collab.auto.digestShowingSubset', {
                                shown: run.since_last_seen.length,
                                total: run.unread_milestones,
                              })
                            : t('collab.auto.digestShowingAll', {
                                total: run.unread_milestones,
                              })}
                        </span>
                        <div className="mc-digest-foot-actions">
                          <button
                            type="button"
                            className="mc-btn is-ghost"
                            onClick={() => setHighlightChanged((v) => !v)}
                          >
                            {highlightChanged
                              ? t('collab.auto.unhighlightChanges')
                              : t('collab.auto.highlightChanges')}
                          </button>
                          <button
                            type="button"
                            className="mc-btn is-ghost"
                            onClick={() => {
                              setDrawerMode('stream')
                              setRightMaximized(false)
                              setDigestOpen(false)
                            }}
                          >
                            {t('collab.auto.viewAllStream')}
                          </button>
                          <button
                            type="button"
                            className="mc-btn is-primary"
                            data-testid="mc-mark-seen-btn"
                            disabled={busyAction}
                            onClick={() => {
                              void handleMarkSeen()
                            }}
                          >
                            <Check size={12} /> {t('collab.auto.markSeen')}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </header>

                {/* Fallback top decision card if flow is empty */}
                {decisionAnchorKey === '__top__' && renderInlineDecisionCard()}

                {/* 2. Symmetrical Multi-Round Collaboration Flow (Request → Collapsible Process → Delivery) */}
                <section className="mc-rounds-stack" aria-label={t('collab.seat.listAria')}>
                  {rounds.map((round, rIdx) => {
                    const isMultiRound = rounds.length > 1
                    const isPriorRound = isMultiRound && rIdx < rounds.length - 1
                    const isLatestDelivery =
                      round.delivery !== null && round.index === latestCompletedRoundIndex
                    const isRoundCompleted = Boolean(round.delivery)
                    const defaultProcessOpen = !isRoundCompleted
                    const isProcessOpen = isRoundCompleted
                      ? (roundProcessOpenOverrides[round.index] ?? defaultProcessOpen)
                      : true
                    const hasProcessRows = round.entries.length > 0

                    const renderBossNode = (
                      ev: CollabRunTimelineEvent,
                      isRoundTrigger: boolean,
                    ) => {
                      const rawTargetId =
                        typeof ev.data?.target_id === 'string' &&
                        ev.data.target_id.trim() &&
                        !['all', 'everyone'].includes(ev.data.target_id.trim().toLowerCase())
                          ? ev.data.target_id.trim()
                          : null
                      let targetLabel: string | null = null
                      if (rawTargetId) {
                        const directName =
                          memberById.get(rawTargetId)?.name ||
                          (typeof ev.data?.target_name === 'string'
                            ? ev.data.target_name.trim()
                            : '')
                        if (directName) {
                          targetLabel = directName
                        } else {
                          const arrowIdx = ev.title.lastIndexOf('→')
                          const parsed = arrowIdx >= 0 ? ev.title.slice(arrowIdx + 1).trim() : ''
                          targetLabel =
                            parsed && parsed !== '全厅' && parsed !== '@全厅'
                              ? parsed
                              : rawTargetId
                        }
                      }
                      const messageText = cleanPlainPreview(
                        ev.detail ||
                          (typeof ev.data?.content === 'string' ? ev.data.content : ''),
                      )
                      return (
                        <div
                          key={`boss-${ev.seq}`}
                          data-testid={
                            isRoundTrigger ? `mc-round-trigger-${round.index}` : undefined
                          }
                          className={`mc-boss-row${isRoundTrigger ? ' is-round-trigger' : ''}`}
                        >
                          <span className="mc-boss-time">{formatClock(ev.ts)}</span>
                          <div className="mc-boss-body">
                            {targetLabel && (
                              <span className="mc-boss-tag">@{targetLabel}</span>
                            )}
                            {messageText && (
                              <span className="mc-boss-text">{messageText}</span>
                            )}
                          </div>
                          <span className="mc-boss-dot">{t('collab.auto.bossLabel')}</span>
                        </div>
                      )
                    }

                    const renderFlowRow = (item: FlowRowItem) => {
                      const agent = item.agentId ? agentById.get(item.agentId) : undefined
                      const isLeadActor = Boolean(item.member?.is_lead)
                      const isWorkExpanded =
                        expandedInline?.rowKey === item.key &&
                        expandedInline.kind === 'work'
                      const isDrawerFocused =
                        drawerMode === 'member' &&
                        Boolean(item.agentId && resolvedMemberId === item.agentId)
                      const hasDecisionHere = decisionAnchorKey === item.key
                      const hasMemberError = Boolean(
                        !isPriorRound &&
                          item.member?.status === 'failed' &&
                          item.member.last_error,
                      )

                      return (
                        <article
                          key={item.key}
                          data-flow-key={item.key}
                          className={`mc-flow-row is-${item.visualState}${item.parallelPos ? ` is-parallel-${item.parallelPos}` : ''}${isWorkExpanded ? ' is-expanded' : ''}${isDrawerFocused ? ' is-drawer-focused' : ''}${highlightChanged && item.isChangedSinceSeen ? ' is-changed' : ''}`}
                        >
                          {item.parallelPos && (
                            <>
                              <span className="mc-parallel-rail" aria-hidden="true" />
                              {item.parallelPos === 'start' && (
                                <span className="mc-parallel-badge">
                                  {t('collab.auto.parallelBadge')}
                                </span>
                              )}
                            </>
                          )}

                          <div className="mc-flow-line">
                            {/* Avatar + Name button → directly inspects member trace in right drawer */}
                            <button
                              type="button"
                              className="mc-flow-actor"
                              data-testid={
                                item.isSeatAnchor && item.agentId
                                  ? `mc-seat-${item.agentId}`
                                  : undefined
                              }
                              disabled={!item.agentId}
                              onClick={() => {
                                if (item.agentId) handleSelectMemberDrawer(item.agentId)
                              }}
                              title={
                                item.agentId
                                  ? `${item.ownerName} · ${t('collab.auto.openTraceBtn')}`
                                  : item.ownerName
                              }
                            >
                              <span className="mc-flow-avatar-slot">
                                <AgentAvatar
                                  name={item.ownerName}
                                  src={getAvatarSrc(agent)}
                                  wrapperClassName="mc-avatar-wrap"
                                  imageClassName="mc-avatar-img"
                                  plainClassName="mc-avatar-plain"
                                />
                                {(item.visualState === 'running' ||
                                  item.visualState === 'waiting_user' ||
                                  item.visualState === 'failed') && (
                                  <span
                                    className={`mc-avatar-dot is-${item.visualState}${!isPriorRound && item.visualState === 'running' ? ' is-live' : ''}`}
                                    aria-hidden="true"
                                  />
                                )}
                              </span>
                              <span className="mc-flow-actor-meta">
                                <span className="mc-flow-owner">{item.ownerName}</span>
                                {isLeadActor && (
                                  <span
                                    className="mc-flow-lead-tag"
                                    data-testid="mc-flow-lead-tag"
                                  >
                                    {t('collab.seat.leadBadge')}
                                  </span>
                                )}
                              </span>
                            </button>

                            {/* Work + Status area → click toggles Layer 2 card; drag selects text cleanly */}
                            <div
                              role="button"
                              tabIndex={0}
                              className="mc-flow-main"
                              aria-expanded={isWorkExpanded}
                              onClick={() => {
                                if (window.getSelection()?.toString().trim()) return
                                setExpandedInline((cur) =>
                                  cur?.rowKey === item.key && cur.kind === 'work'
                                    ? null
                                    : { rowKey: item.key, kind: 'work' },
                                )
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  setExpandedInline((cur) =>
                                    cur?.rowKey === item.key && cur.kind === 'work'
                                      ? null
                                      : { rowKey: item.key, kind: 'work' },
                                  )
                                }
                              }}
                            >
                              <span className="mc-flow-work-col">
                                <span className="mc-flow-work">{item.headlineText}</span>
                                {item.revisionRound >= 2 && (
                                  <span className="mc-rev-pill">
                                    {t('collab.auto.revisionPill', {
                                      round: item.revisionRound,
                                    })}
                                  </span>
                                )}
                                {item.isAcceptedByLead && (
                                  <span
                                    className="mc-rev-pill is-accepted"
                                    data-testid="mc-task-accepted-pill"
                                    title={t('collab.auto.acceptedByLeadTitle', {
                                      name: item.acceptedByName || '',
                                    })}
                                  >
                                    {t('collab.auto.acceptedByLead')}
                                  </span>
                                )}
                                {item.isProxyDone && (
                                  <span
                                    className="mc-rev-pill is-warn"
                                    data-testid="mc-task-proxy-pill"
                                    title={t('collab.auto.proxyCompletedTitle', {
                                      name: item.proxyByName || '',
                                    })}
                                  >
                                    {t('collab.auto.proxyCompleted')}
                                  </span>
                                )}
                              </span>
                              <span className={`mc-flow-aside is-${item.visualState}`}>
                                {item.visualState === 'done' && <Check size={13} />}
                                <span>{item.asideText}</span>
                              </span>
                            </div>
                          </div>

                          {/* Branch Communication Sub-Lines (支线挂沟通) */}
                          {item.commGroups.length > 0 && !hasDecisionHere && (
                            <div className="mc-comm-links">
                              {item.commGroups.map((cg) => {
                                const isCommOpen =
                                  expandedInline?.rowKey === item.key &&
                                  expandedInline.kind === 'comm' &&
                                  expandedInline.commKey === cg.key
                                return (
                                  <button
                                    key={cg.key}
                                    type="button"
                                    className={`mc-comm-link${isCommOpen ? ' is-expanded' : ''}`}
                                    onClick={() =>
                                      setExpandedInline((cur) =>
                                        cur?.rowKey === item.key &&
                                        cur.kind === 'comm' &&
                                        cur.commKey === cg.key
                                          ? null
                                          : {
                                              rowKey: item.key,
                                              kind: 'comm',
                                              commKey: cg.key,
                                            },
                                      )
                                    }
                                  >
                                    <MessageCircle size={12} />
                                    <span>
                                      {t('collab.auto.commSubSummary', {
                                        peers: cg.peerLabel,
                                      })}
                                    </span>
                                    <span className="mc-comm-count">
                                      {cg.isGroup
                                        ? (() => {
                                            const totalMsgs = cg.exchanges.reduce(
                                              (acc, ex) => acc + Math.max(1, ex.message_count || 1),
                                              0,
                                            )
                                            return totalMsgs > 1
                                              ? t('collab.auto.groupDiscussionCount', {
                                                  count: totalMsgs,
                                                })
                                              : t('collab.auto.groupDiscussBadge')
                                          })()
                                        : t('collab.auto.commRoundCount', {
                                            count: cg.exchanges.length,
                                          })}
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                          )}

                          {/* Inline Decision Card */}
                          {hasDecisionHere && renderInlineDecisionCard()}

                          {/* Inline Member Error Strip */}
                          {hasMemberError && item.member && (
                            <div className="mc-inline-error">
                              <div className="mc-inline-error-head">
                                <AlertTriangle size={13} />
                                <span>
                                  {t('collab.auto.memberErrorTitle', {
                                    name: item.member.name,
                                  })}
                                </span>
                              </div>
                              <div className="mc-inline-error-msg">
                                {item.member.last_error}
                              </div>
                              <div className="mc-inline-error-actions">
                                <button
                                  type="button"
                                  className="mc-btn"
                                  onClick={() => handleSelectMemberDrawer(item.member!.agent_id)}
                                >
                                  <Terminal size={12} /> {t('collab.auto.viewErrorLog')}
                                </button>
                                <button
                                  type="button"
                                  className="mc-btn is-ghost"
                                  onClick={() =>
                                    handleFocusDirectMessage(item.member!.agent_id)
                                  }
                                >
                                  <AtSign size={12} />{' '}
                                  {t('collab.auto.directInstruct', {
                                    name: item.member.name,
                                  })}
                                </button>
                              </div>
                            </div>
                          )}

                          {/* Layer 2: Compact Inline Expansion (Work) */}
                          {isWorkExpanded && (
                            <div className="mc-inline-panel">
                              <div className="mc-causal-ribbon">
                                <span>
                                  <b>{item.createdByName}</b>{' '}
                                  {t('collab.auto.causalInitiated')}
                                </span>
                                <ArrowRight size={12} />
                                <span>
                                  <b>{item.ownerName}</b>{' '}
                                  {item.visualState === 'done'
                                    ? t('collab.auto.causalDone')
                                    : item.visualState === 'running'
                                      ? t('collab.auto.causalWorking')
                                      : t('collab.auto.causalPending')}
                                </span>
                                {item.downstreamTasks.length > 0 ? (
                                  <>
                                    <ArrowRight size={12} />
                                    <span className="mc-causal-downstream">
                                      {item.downstreamTasks.map((dt, idx) => {
                                        const otherBlockers = dt.waitingOn.filter(
                                          (bid) => bid !== item.task?.id,
                                        )
                                        const blockerNames = otherBlockers
                                          .map((bid) => {
                                            const bt = taskById.get(bid)
                                            return (
                                              (bt?.owner_id
                                                ? memberById.get(bt.owner_id)?.name
                                                : '') ||
                                              bt?.owner_name ||
                                              bt?.title ||
                                              bid
                                            )
                                          })
                                          .filter((v, i, a) => Boolean(v) && a.indexOf(v) === i)
                                        const statePhrase =
                                          dt.status === 'completed'
                                            ? t('collab.auto.causalNextCompleted')
                                            : dt.status === 'in_progress'
                                              ? t('collab.auto.causalNextDone')
                                              : dt.waitingOn.length === 0
                                                ? t('collab.auto.causalNextReady')
                                                : blockerNames.length > 0
                                                  ? t('collab.auto.causalNextBlockedBy', {
                                                      names: blockerNames.join(listSep),
                                                    })
                                                  : t('collab.auto.causalNextPending')
                                        return (
                                          <span key={dt.id}>
                                            {idx > 0 ? listSep : ''}
                                            <b>{dt.ownerName}</b> {statePhrase}
                                          </span>
                                        )
                                      })}
                                    </span>
                                  </>
                                ) : (
                                  item.downstreamNames.length > 0 && (
                                    <>
                                      <ArrowRight size={12} />
                                      <span>
                                        <b>{item.downstreamNames.join(listSep)}</b>{' '}
                                        {t('collab.auto.causalNextPending')}
                                      </span>
                                    </>
                                  )
                                )}
                              </div>

                              {item.summaryText && (
                                <p className="mc-inline-summary">{item.summaryText}</p>
                              )}

                              {item.staleArtifacts.length > 0 && (
                                <div className="mc-stale-hint">
                                  <AlertTriangle size={12} />
                                  <span>
                                    {item.staleArtifacts
                                      .map((s) =>
                                        t('collab.auto.staleArtifactItem', {
                                          name: s.name,
                                          recorded: s.recorded_version,
                                          latest: s.latest_version,
                                        }),
                                      )
                                      .join(t('collab.auto.staleArtifactSep'))}
                                  </span>
                                </div>
                              )}

                              {item.artifactRefs.length > 0 && (
                                <div className="mc-art-chip-row">
                                  {item.artifactRefs.map((ref) => {
                                    const ver = item.artifactVersions?.[ref]
                                    return (
                                      <button
                                        key={ref}
                                        type="button"
                                        className={`mc-art-chip${drawerMode === 'artifact' && activeArtifact?.name === ref ? ' is-active' : ''}`}
                                        onClick={() => {
                                          void handleOpenArtifact(ref)
                                        }}
                                      >
                                        <FileText size={11} /> {ref}
                                        {ver ? ` v${ver}` : ''}
                                      </button>
                                    )
                                  })}
                                </div>
                              )}

                              <div className="mc-inline-foot">
                                <div className="mc-inline-foot-left">
                                  {item.agentId && (
                                    <button
                                      type="button"
                                      className="mc-btn"
                                      onClick={() => handleSelectMemberDrawer(item.agentId!)}
                                    >
                                      <Terminal size={12} /> {t('collab.auto.openTraceBtn')}
                                    </button>
                                  )}
                                  {item.agentId && (
                                    <button
                                      type="button"
                                      className="mc-btn is-ghost"
                                      onClick={() => handleFocusDirectMessage(item.agentId!)}
                                    >
                                      <AtSign size={12} />{' '}
                                      {t('collab.auto.directInstruct', {
                                        name: item.ownerName,
                                      })}
                                    </button>
                                  )}
                                  {item.member && !isTerminal && (
                                    <button
                                      type="button"
                                      className="mc-btn is-ghost"
                                      disabled={
                                        busyAction ||
                                        (run.phase === 'paused' && !item.member.paused_by_user)
                                      }
                                      title={
                                        run.phase === 'paused' && !item.member.paused_by_user
                                          ? t('collab.auto.memberPauseDisabledWhileRunPaused')
                                          : undefined
                                      }
                                      onClick={() => {
                                        void handleToggleMemberPause(
                                          item.member!.agent_id,
                                          item.member!.paused_by_user,
                                        )
                                      }}
                                    >
                                      {item.member.paused_by_user ? (
                                        <Play size={11} />
                                      ) : (
                                        <Pause size={11} />
                                      )}
                                      {item.member.paused_by_user
                                        ? t('collab.inspector.resume')
                                        : t('collab.inspector.pause')}
                                    </button>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  className="mc-btn is-ghost"
                                  onClick={() => setExpandedInline(null)}
                                >
                                  {t('collab.auto.foldInline')}
                                </button>
                              </div>
                            </div>
                          )}

                          {/* Layer 2: Compact Inline Expansion (Scoped Comm) */}
                          {expandedInline?.rowKey === item.key &&
                            expandedInline.kind === 'comm' && (
                              <div className="mc-inline-panel">
                                {(() => {
                                  const cg = item.commGroups.find(
                                    (x) => x.key === expandedInline.commKey,
                                  )
                                  if (!cg) return null
                                  return (
                                    <>
                                      <div className="mc-causal-ribbon">
                                        <span>
                                          {t('collab.auto.commScopedHead', {
                                            title: item.task?.title || item.ownerName,
                                            count: cg.exchanges.length,
                                          })}
                                        </span>
                                      </div>
                                      <div className="mc-inline-comm-list">
                                        {cg.exchanges.map((ex) => (
                                          <div key={ex.id} className="mc-inline-comm-item">
                                            <div className="mc-inline-comm-head">
                                              <span className="mc-inline-comm-dir">
                                                {ex.from_name} <ArrowRight size={11} />{' '}
                                                {ex.to_names && ex.to_names.length > 0
                                                  ? ex.to_names.join(listSep)
                                                  : ex.to_name}
                                              </span>
                                              <span className="mc-inline-comm-time">
                                                {formatClock(ex.ts)}
                                              </span>
                                            </div>
                                            {ex.is_group && ex.messages && ex.messages.length > 1 ? (
                                              <div className="mc-inline-group-thread">
                                                {ex.messages.map((gm) => (
                                                  <div key={gm.seq} className="mc-inline-comm-reply">
                                                    <b>{gm.from_name}：</b>
                                                    {cleanPlainPreview(gm.preview)}
                                                  </div>
                                                ))}
                                              </div>
                                            ) : (
                                              <>
                                                {ex.preview && (
                                                  <div className="mc-inline-comm-body">
                                                    {cleanPlainPreview(ex.preview)}
                                                  </div>
                                                )}
                                                {ex.response_preview && (
                                                  <div className="mc-inline-comm-reply">
                                                    <b>{ex.to_name}：</b>
                                                    {cleanPlainPreview(ex.response_preview)}
                                                  </div>
                                                )}
                                              </>
                                            )}
                                          </div>
                                        ))}
                                      </div>
                                      <div className="mc-inline-foot">
                                        <button
                                          type="button"
                                          className="mc-btn"
                                          onClick={() => {
                                            setDrawerMode('collab')
                                            setRightMaximized(false)
                                          }}
                                        >
                                          <GitBranch size={12} />{' '}
                                          {t('collab.auto.openFullCollab')}
                                        </button>
                                        <button
                                          type="button"
                                          className="mc-btn is-ghost"
                                          onClick={() => setExpandedInline(null)}
                                        >
                                          {t('collab.auto.foldInline')}
                                        </button>
                                      </div>
                                    </>
                                  )
                                })()}
                              </div>
                            )}
                        </article>
                      )
                    }

                    const renderRoundDeliveryCard = () => {
                      if (!round.delivery) return null
                      const del = round.delivery
                      const isPartial = del.completionKind === 'partial'
                      const isCopied = copiedDeliveryRound === round.index
                      const deliveryTitle = isMultiRound
                        ? isPartial
                          ? t('collab.auto.roundPartialDeliveryTitle', { round: round.index })
                          : t('collab.auto.roundDeliveryTitle', { round: round.index })
                        : isPartial
                          ? t('collab.inspector.partialDeliveryTitle')
                          : t('collab.inspector.finalDeliveryTitle')

                      return (
                        <div
                          className={`mc-delivery-hero-wrap${isPriorRound ? ' is-prior-delivery' : ' is-latest-delivery'}`}
                          ref={isLatestDelivery ? deliveryRef : undefined}
                        >
                          <div
                            className={`mc-delivery-hero${isPriorRound ? ' is-prior-delivery' : ''}`}
                            data-testid={
                              isLatestDelivery
                                ? 'collab-auto-delivery-card'
                                : `collab-auto-delivery-card-${round.index}`
                            }
                            data-round-delivery={round.index}
                          >
                            <div className="mc-delivery-hero-head">
                              <span className="mc-delivery-hero-kicker">
                                {isPartial ? (
                                  <AlertTriangle size={14} className="is-warn" />
                                ) : (
                                  <Sparkles size={14} />
                                )}
                                <span className="mc-delivery-title-text">{deliveryTitle}</span>
                                {isMultiRound && isLatestDelivery && (
                                  <span className="mc-delivery-latest-pill">
                                    {t('collab.auto.latestDeliveryBadge')}
                                  </span>
                                )}
                                {del.ts > 0 && (
                                  <span className="mc-delivery-time">{formatClock(del.ts)}</span>
                                )}
                              </span>
                              <div className="mc-delivery-hero-actions">
                                {onArchiveDelivery && (
                                  <button
                                    type="button"
                                    className="mc-btn is-ghost"
                                    onClick={() =>
                                      onArchiveDelivery({
                                        summary: del.summary,
                                        title: deliveryTitle,
                                        deliverableArtifacts: del.formalDeliverables.map((a) => a.name),
                                        roundIndex: round.index,
                                      })
                                    }
                                    title={t('collab.auto.archiveDecisionTitle')}
                                    aria-label={t('collab.auto.archiveDecisionBtn')}
                                  >
                                    <BookmarkPlus size={12} />
                                    <span className="mc-delivery-action-label">
                                      {t('collab.auto.archiveDecisionBtn')}
                                    </span>
                                  </button>
                                )}
                                {onDispatchDelivery && (
                                  <button
                                    type="button"
                                    className="mc-btn is-ghost"
                                    onClick={() =>
                                      onDispatchDelivery({
                                        summary: del.summary,
                                        title: deliveryTitle,
                                        deliverableArtifacts: del.formalDeliverables.map((a) => a.name),
                                        roundIndex: round.index,
                                      })
                                    }
                                    title={t('collab.auto.dispatchToChatTitle')}
                                    aria-label={t('collab.auto.dispatchToChatBtn')}
                                  >
                                    <Send size={12} />
                                    <span className="mc-delivery-action-label">
                                      {t('collab.auto.dispatchToChatBtn')}
                                    </span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="mc-btn is-ghost"
                                  onClick={() => handleCopyRoundDelivery(round.index, del.summary)}
                                  title={
                                    isCopied
                                      ? t('collab.inspector.copied')
                                      : t('collab.inspector.copy')
                                  }
                                  aria-label={
                                    isCopied
                                      ? t('collab.inspector.copied')
                                      : t('collab.inspector.copy')
                                  }
                                >
                                  {isCopied ? <Check size={12} /> : <Copy size={12} />}
                                  <span className="mc-delivery-action-label">
                                    {isCopied
                                      ? t('collab.inspector.copied')
                                      : t('collab.inspector.copy')}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="mc-btn is-ghost"
                                  onClick={() => {
                                    setFocusedDeliveryRound(round.index)
                                    setDrawerMode('delivery')
                                    setRightMaximized(true)
                                  }}
                                  title={t('collab.inspector.maximizeReadTitle')}
                                  aria-label={t('collab.inspector.fullWidthRead')}
                                >
                                  <Maximize2 size={12} />
                                  <span className="mc-delivery-action-label">
                                    {t('collab.inspector.fullWidthRead')}
                                  </span>
                                </button>
                              </div>
                            </div>

                            {isPartial && del.incompleteRequiredTasks.length > 0 && (
                              <div
                                className="mc-partial-banner"
                                data-testid="mc-partial-delivery-banner"
                              >
                                <div className="mc-partial-banner-head">
                                  <AlertTriangle size={14} />
                                  <span>
                                    {t('collab.inspector.partialBannerHead', {
                                      count: del.incompleteRequiredTasks.length,
                                    })}
                                  </span>
                                </div>
                                <ul className="mc-partial-banner-list">
                                  {del.incompleteRequiredTasks.map((task) => (
                                    <li key={task.id}>
                                      <code>{task.id}</code> {task.title}（
                                      {task.owner_name || t('collab.inspector.unclaimed')} ·{' '}
                                      {task.status}）
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            <div
                              className="mc-markdown-body mc-delivery-prose"
                              dangerouslySetInnerHTML={{ __html: del.summaryHtml }}
                            />

                            {del.formalDeliverables.length > 0 && (
                              <div
                                className="mc-delivery-group"
                                data-testid={
                                  isLatestDelivery
                                    ? 'mc-formal-deliverables'
                                    : `mc-formal-deliverables-${round.index}`
                                }
                              >
                                <div className="mc-delivery-group-label">
                                  {del.hasExplicitDeliverables
                                    ? t('collab.inspector.formalDeliverablesTitle', {
                                        count: del.formalDeliverables.length,
                                      })
                                    : t('collab.inspector.linkedArtifactsTitle')}
                                </div>
                                <div className="mc-art-chip-row">
                                  {del.formalDeliverables.map((art) => (
                                    <button
                                      key={art.name}
                                      type="button"
                                      className={`mc-art-chip is-hero${drawerMode === 'artifact' && activeArtifact?.name === art.name ? ' is-active' : ''}`}
                                      title={
                                        art.isSuperseded
                                          ? t('collab.auto.artifactSupersededTitle', {
                                              recorded: art.recordedVersion,
                                              latest: art.latestVersion,
                                            })
                                          : art.name
                                      }
                                      onClick={() => {
                                        void handleOpenArtifact(art.name, {
                                          recordedVersion: art.isSuperseded ? art.recordedVersion : null,
                                        })
                                      }}
                                    >
                                      <FileText size={12} />
                                      <span>{art.name}</span>
                                      <span className="mc-art-chip-ver">
                                        v{art.recordedVersion}
                                      </span>
                                      {art.isSuperseded && (
                                        <span className="mc-art-chip-superseded">
                                          {t('collab.auto.artifactSuperseded', {
                                            latest: art.latestVersion,
                                          })}
                                        </span>
                                      )}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}

                            {del.otherArtifacts.length > 0 && (
                              <div
                                className="mc-delivery-group is-drafts"
                                data-testid={
                                  isLatestDelivery
                                    ? 'mc-draft-artifacts'
                                    : `mc-draft-artifacts-${round.index}`
                                }
                              >
                                <div className="mc-delivery-group-label">
                                  {t('collab.inspector.draftArtifactsTitle', {
                                    count: del.otherArtifacts.length,
                                  })}
                                </div>
                                <div className="mc-art-chip-row">
                                  {del.otherArtifacts.map((art) => (
                                    <button
                                      key={art.name}
                                      type="button"
                                      className={`mc-art-chip is-draft${drawerMode === 'artifact' && activeArtifact?.name === art.name ? ' is-active' : ''}`}
                                      title={
                                        art.isSuperseded
                                          ? t('collab.auto.artifactSupersededTitle', {
                                              recorded: art.recordedVersion,
                                              latest: art.latestVersion,
                                            })
                                          : art.name
                                      }
                                      onClick={() => {
                                        void handleOpenArtifact(art.name, {
                                          recordedVersion: art.isSuperseded ? art.recordedVersion : null,
                                        })
                                      }}
                                    >
                                      <FileText size={11} />
                                      <span>{art.name}</span>
                                      <span className="mc-art-chip-ver">
                                        v{art.recordedVersion}
                                      </span>
                                    </button>
                                  ))}
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    }

                    const processTitle = t('collab.auto.singleProcessTitle')

                    return (
                      <div
                        key={`round-${round.index}`}
                        className={`mc-round-block${isPriorRound ? ' is-prior' : ' is-latest'}${isRoundCompleted ? ' is-completed' : ''}`}
                        data-testid={`mc-round-${round.index}`}
                      >
                        {/* Clear inter-round visual divider */}
                        {rIdx > 0 && (
                          <div
                            className="mc-round-divider"
                            data-testid={`mc-round-divider-${round.index}`}
                            role="separator"
                            aria-label={t('collab.auto.priorRoundLabel', { round: round.index })}
                          >
                            <span className="mc-round-divider-label">
                              {t('collab.auto.priorRoundLabel', { round: round.index })}
                            </span>
                          </div>
                        )}

                        {/* 1) Round Request: Boss Trigger sits cleanly ABOVE the round it started */}
                        {round.triggerEvent && renderBossNode(round.triggerEvent, true)}

                        {/* 2) Round Collaboration Process: Collapsible once completed (latest defaults open; prior defaults collapsed) */}
                        {hasProcessRows && (
                          <div className="mc-round-process">
                            {isRoundCompleted ? (
                              <button
                                type="button"
                                className={`mc-round-process-toggle${isProcessOpen ? ' is-open' : ''}${isPriorRound ? ' is-prior' : ''}`}
                                data-testid={`mc-round-process-toggle-${round.index}`}
                                aria-expanded={isProcessOpen}
                                onClick={() =>
                                  setRoundProcessOpenOverrides((prev) => ({
                                    ...prev,
                                    [round.index]: !isProcessOpen,
                                  }))
                                }
                              >
                                <span className="mc-round-process-left">
                                  <CheckCircle2 size={13} />
                                  <b>{processTitle}</b>
                                  <span className="mc-round-process-meta">
                                    {t('collab.auto.roundParticipants', {
                                      count: round.participantCount,
                                    })}
                                    {round.taskCount > 0 &&
                                      ` · ${t('collab.auto.roundTaskCount', { count: round.taskCount })}`}
                                    {round.endTs > 0 && ` · ${formatClock(round.endTs)}`}
                                  </span>
                                </span>
                                <span className="mc-round-process-right">
                                  <span>
                                    {isProcessOpen
                                      ? t('collab.auto.collapseProcess')
                                      : t('collab.auto.expandProcess')}
                                  </span>
                                  <ChevronDown size={13} className="mc-fold-chev" />
                                </span>
                              </button>
                            ) : (
                              isMultiRound && (
                                <div className="mc-round-caption">
                                  <span>
                                    {rIdx === 0
                                      ? `${t('collab.auto.priorRoundLabel', { round: round.index })} · ${t('collab.auto.roundParticipants', { count: round.participantCount })}`
                                      : t('collab.auto.roundParticipants', {
                                          count: round.participantCount,
                                        })}
                                  </span>
                                </div>
                              )
                            )}

                            {isProcessOpen && (
                              <div
                                className={`mc-round-process-body${isPriorRound ? ' is-prior' : ''}`}
                                data-testid={`mc-round-process-body-${round.index}`}
                              >
                                <div className="mc-flow">
                                  {round.entries.map((entry) =>
                                    entry.kind === 'boss'
                                      ? renderBossNode(entry.ev, false)
                                      : renderFlowRow(entry.item),
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                        )}

                        {/* 3) Round Delivery Card: Self-contained right below THIS round's process */}
                        {renderRoundDeliveryCard()}
                      </div>
                    )
                  })}
                </section>
              </div>
            </div>

            {/* 4. Floating Command Pill & Docked Recovery Bar (Always Visible at Bottom!) */}
            <footer className="mc-command-bar" ref={composerRef}>
              {permissionDialog && <div className="mc-permission-slot">{permissionDialog}</div>}
              {actionError && (
                <div
                  className="mc-action-error-bar"
                  role="alert"
                  data-testid="mc-action-error-bar"
                >
                  <AlertTriangle size={13} />
                  <span>{t('collab.auto.actionFailed', { error: actionError })}</span>
                  <button
                    type="button"
                    className="mc-icon-btn"
                    aria-label={t('collab.auto.dismissErrorAria')}
                    onClick={() => setActionError(null)}
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
              {queuedPausedNotice && (
                <div
                  className="mc-action-info-bar"
                  role="status"
                  data-testid="mc-interject-queued-notice"
                >
                  <Clock size={13} />
                  <span>{t('collab.auto.interjectQueuedWhilePaused')}</span>
                  <button
                    type="button"
                    className="mc-icon-btn"
                    aria-label={t('collab.auto.dismissErrorAria')}
                    onClick={() => setQueuedPausedNotice(false)}
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
              {(run.phase === 'paused' || run.phase === 'failed') && (
                <div
                  className={`mc-bottom-recovery${run.phase === 'failed' ? ' is-danger' : ''}`}
                  data-testid="mc-bottom-recovery-bar"
                >
                  <div className="mc-bottom-recovery-msg">
                    {run.phase === 'failed' ? <AlertTriangle size={14} /> : <Pause size={14} />}
                    <span>
                      {run.headline}
                      {run.phase === 'paused' && pausedByUserMembers.length > 0
                        ? ` · ${t('collab.auto.alsoIndividuallyPaused', {
                            names: pausedByUserMembers.map((m) => m.name).join(listSep),
                          })}`
                        : ''}
                    </span>
                  </div>
                  <div className="mc-recovery-actions">
                    <button
                      type="button"
                      className="mc-btn is-primary"
                      disabled={busyAction}
                      onClick={() => {
                        void handleResumeRun(primaryResumeAction.options)
                      }}
                    >
                      <Play size={12} /> {primaryResumeAction.label}
                    </button>
                    {canOfferUnlimitedResume && (
                      <button
                        type="button"
                        className="mc-btn"
                        disabled={busyAction}
                        onClick={() => {
                          void handleRequestUnlimitedResume()
                        }}
                        title={t(
                          isTokenOnlyLimitPaused
                            ? 'collab.auto.unlimitedTokensTitle'
                            : 'collab.auto.unlimitedTitle',
                        )}
                      >
                        <InfinityIcon size={12} />{' '}
                        {t(
                          isTokenOnlyLimitPaused
                            ? 'collab.auto.unlimitedTokens'
                            : 'collab.auto.unlimited',
                        )}
                      </button>
                    )}
                    {!isTerminal && (
                      <button
                        type="button"
                        className="mc-btn is-danger"
                        disabled={busyAction}
                        onClick={() => {
                          void handleRequestStopRun()
                        }}
                      >
                        <Square size={11} /> {t('collab.auto.stop')}
                      </button>
                    )}
                  </div>
                </div>
              )}
              {isBlockedOnPausedMembers && (
                <div
                  className="mc-bottom-recovery"
                  data-testid="mc-member-paused-recovery-bar"
                >
                  <div className="mc-bottom-recovery-msg">
                    <Pause size={14} />
                    <span>{run.headline}</span>
                  </div>
                  <div className="mc-recovery-actions">
                    {authoritativePausedBlocking.map((pm) => (
                      <button
                        key={pm.agent_id}
                        type="button"
                        className="mc-btn is-primary"
                        disabled={busyAction}
                        onClick={() => {
                          void handleToggleMemberPause(pm.agent_id, true)
                        }}
                      >
                        <Play size={12} />{' '}
                        {t('collab.auto.resumePausedMember', { name: pm.name })}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {!isBlockedOnPausedMembers && visibleStalledMembers.length > 0 && (
                <div
                  className="mc-bottom-recovery"
                  data-testid="mc-stalled-member-bar"
                >
                  <div className="mc-bottom-recovery-msg">
                    <Clock size={14} />
                    <span>
                      {visibleStalledMembers[0].name} · {visibleStalledMembers[0].reason}
                    </span>
                  </div>
                  <div className="mc-recovery-actions">
                    <button
                      type="button"
                      className="mc-btn"
                      disabled={busyAction}
                      onClick={() => {
                        const target = visibleStalledMembers[0]
                        const key = `${run.run_id}:${target.agent_id}:${target.wake}:${target.stall_generation ?? 0}`
                        setSnoozedStallKeys((prev) => (prev.includes(key) ? prev : [...prev, key]))
                      }}
                    >
                      {t('collab.auto.keepWaiting')}
                    </button>
                    <button
                      type="button"
                      className="mc-btn is-primary"
                      disabled={busyAction}
                      onClick={() => {
                        const target = visibleStalledMembers[0]
                        void handleToggleMemberPause(target.agent_id, false, { saveDraft: true })
                      }}
                    >
                      <Pause size={12} /> {t('collab.auto.interruptKeepDraft')}
                    </button>
                  </div>
                </div>
              )}
              <div className="mc-command-shell">
                {mentionOpen && (
                  <div className="mc-mention-pop" role="listbox">
                    <button
                      type="button"
                      className={`mc-mention-item${interjectTarget === '' ? ' is-active' : ''}`}
                      onClick={() => {
                        setInterjectTarget('')
                        setMentionOpen(false)
                        if (interjectText.endsWith('@')) {
                          setInterjectText((s) => s.slice(0, -1))
                        }
                        commandInputRef.current?.focus()
                      }}
                    >
                      <span>{t('collab.auto.targetChipAll')}</span>
                      <small>{t('collab.auto.targetAllDesc')}</small>
                    </button>
                    {run.members.map((m) => (
                      <button
                        key={m.agent_id}
                        type="button"
                        className={`mc-mention-item${interjectTarget === m.agent_id ? ' is-active' : ''}`}
                        onClick={() => {
                          setInterjectTarget(m.agent_id)
                          setMentionOpen(false)
                          if (interjectText.endsWith('@')) {
                            setInterjectText((s) => s.slice(0, -1))
                          }
                          commandInputRef.current?.focus()
                        }}
                      >
                        <span>@{m.name}</span>
                        <small>{m.role || m.status_label}</small>
                      </button>
                    ))}
                  </div>
                )}

                <div className="mc-command-pill">
                  <button
                    type="button"
                    className="mc-target-chip"
                    aria-label={t('collab.auto.targetSelectAria')}
                    onClick={() => setMentionOpen((v) => !v)}
                  >
                    <span>
                      {targetMemberName ? `@${targetMemberName}` : t('collab.auto.targetChipAll')}
                    </span>
                    <ChevronDown size={12} />
                  </button>

                  <input
                    ref={commandInputRef}
                    className="mc-command-input"
                    value={interjectText}
                    onChange={(e) => {
                      const val = e.target.value
                      setInterjectText(val)
                      if (val.endsWith('@')) setMentionOpen(true)
                    }}
                    placeholder={
                      run.pending_decision
                        ? t('collab.auto.decisionHintWhenActive')
                        : run.phase === 'paused' || run.phase === 'failed'
                          ? t('collab.auto.cmdPlaceholderPaused')
                          : targetMemberName
                            ? run.phase === 'completed'
                              ? t('collab.auto.cmdPlaceholderTargetDone', {
                                  name: targetMemberName,
                                })
                              : t('collab.auto.cmdPlaceholderTargetLive', {
                                  name: targetMemberName,
                                })
                            : run.phase === 'completed'
                              ? t('collab.auto.cmdPlaceholderAllDone', {
                                  count: run.artifacts.length,
                                })
                              : t('collab.auto.cmdPlaceholderAllLive')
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
                    className="mc-send-btn"
                    disabled={!interjectText.trim() || busyAction}
                    aria-label={t('collab.ui.sendLabel')}
                    onClick={() => {
                      void handleSendInterjection()
                    }}
                  >
                    <Send size={13} />
                  </button>
                </div>
              </div>
            </footer>
          </div>
        )}

        {/* ─── Draggable Split Divider (only in wide split layout when not maximized) ─── */}
        {showSplitResizer && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t('collab.auto.resizerAria')}
            data-testid="mc-split-resizer"
            className="mc-resizer"
            onPointerDown={handleResizerPointerDown}
            onDoubleClick={handleResizerDoubleClick}
            title={t('collab.auto.resizerTitle')}
          />
        )}

        {/* Subtle scrim when overlay drawer floats over medium-width stage */}
        {isOverlayDrawer && (
          <div
            className="mc-drawer-scrim"
            aria-hidden="true"
            onClick={() => {
              setDrawerMode(null)
              setRightMaximized(false)
            }}
          />
        )}

        {/* ─── Layer 3: Adaptive Right Drawer (Split / Overlay / Full-Width Sheet) ─── */}
        {drawerIsOpen && (
          <div
            className={`mc-drawer-pane${isOverlayDrawer ? ' is-overlay' : ''}${drawerFillsStage ? ' is-full' : ''}`}
            data-layout-mode={layoutMode}
            style={
              drawerFillsStage
                ? { flex: '1 1 100%' }
                : isOverlayDrawer
                  ? undefined
                  : { flex: `0 0 ${drawerPct}%` }
            }
          >
            {(drawerMode === 'member' ||
              drawerMode === 'artifact' ||
              drawerMode === 'delivery') && (
              <CollabMemberInspector
                mode={drawerMode}
                maximized={rightMaximized}
                hidePinnedDecision={true}
                member={selectedMember}
                members={run.members}
                agent={selectedAgent}
                runPhase={run.phase}
                isTerminal={isTerminal}
                live={resolvedMemberId ? memberLive[resolvedMemberId] : undefined}
                trace={resolvedMemberId ? memberTraces[resolvedMemberId] : undefined}
                loadingTrace={loadingTraceFor === resolvedMemberId}
                artifacts={
                  drawerMode === 'delivery' ? inspectorDeliveryPayload.artifacts : run.artifacts
                }
                activeArtifact={activeArtifact}
                pendingDecision={run.pending_decision}
                finalSummary={inspectorDeliveryPayload.summary}
                deliverableArtifacts={
                  drawerMode === 'delivery'
                    ? inspectorDeliveryPayload.deliverableArtifacts
                    : inspectorDeliveryPayload.deliverableArtifacts.length > 0
                      ? inspectorDeliveryPayload.deliverableArtifacts
                      : run.deliverable_artifacts
                }
                deliveryTitle={inspectorDeliveryPayload.title}
                completionKind={inspectorDeliveryPayload.completionKind}
                incompleteRequiredTasks={inspectorDeliveryPayload.incompleteRequiredTasks}
                busyAction={busyAction}
                onClose={() => {
                  setDrawerMode(null)
                  setRightMaximized(false)
                }}
                onToggleMaximized={() => setRightMaximized((v) => !v)}
                onOpenArtifact={(name) => {
                  void handleOpenArtifact(name)
                }}
                onToggleMemberPause={handleToggleMemberPause}
                onFocusDirectMessage={handleFocusDirectMessage}
                onSubmitDecision={handleDecisionSubmit}
                onArchiveDelivery={
                  onArchiveDelivery && inspectorDeliveryPayload.summary
                    ? () =>
                        onArchiveDelivery({
                          summary: inspectorDeliveryPayload.summary || '',
                          title: inspectorDeliveryPayload.title,
                          deliverableArtifacts: inspectorDeliveryPayload.deliverableArtifacts,
                          roundIndex: inspectorDeliveryPayload.roundIndex,
                        })
                    : undefined
                }
                onDispatchDelivery={
                  onDispatchDelivery && inspectorDeliveryPayload.summary
                    ? () =>
                        onDispatchDelivery({
                          summary: inspectorDeliveryPayload.summary || '',
                          title: inspectorDeliveryPayload.title,
                          deliverableArtifacts: inspectorDeliveryPayload.deliverableArtifacts,
                          roundIndex: inspectorDeliveryPayload.roundIndex,
                        })
                    : undefined
                }
              />
            )}

            {(drawerMode === 'delegation' ||
              drawerMode === 'collab' ||
              drawerMode === 'stream') && (
              <aside className="mc-inspector mc-drawer-aux">
                {/* Single streamlined tab header (P2-⑤: zero duplicate title or subtitle noise) */}
                <header className="mc-canvas-header mc-drawer-tab-header">
                  <div className="mc-drawer-tab-strip" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={drawerMode === 'delegation'}
                      className={`mc-drawer-tab${drawerMode === 'delegation' ? ' is-active' : ''}`}
                      onClick={() => setDrawerMode('delegation')}
                    >
                      {t('collab.auto.navDelegation')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={drawerMode === 'collab'}
                      className={`mc-drawer-tab${drawerMode === 'collab' ? ' is-active' : ''}`}
                      onClick={() => setDrawerMode('collab')}
                    >
                      {t('collab.auto.navCollab')}
                      {collabBadgeCount > 0 && (
                        <span className="mc-drawer-tab-num">{collabBadgeCount}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={drawerMode === 'stream'}
                      className={`mc-drawer-tab${drawerMode === 'stream' ? ' is-active' : ''}`}
                      onClick={() => setDrawerMode('stream')}
                    >
                      {t('collab.auto.navStream')}
                      <span className="mc-drawer-tab-num">{run.timeline.length}</span>
                    </button>
                  </div>
                  <div className="mc-canvas-actions">
                    {layoutMode !== 'compact' && (
                      <button
                        type="button"
                        className="mc-btn is-ghost"
                        data-testid="mc-toggle-maximize"
                        onClick={() => setRightMaximized((v) => !v)}
                        title={
                          rightMaximized
                            ? t('collab.inspector.restoreSplitTitle')
                            : t('collab.inspector.maximizeReadTitle')
                        }
                      >
                        <Maximize2 size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="mc-icon-btn"
                      aria-label={t('collab.auto.drawerCloseAria')}
                      onClick={() => {
                        setDrawerMode(null)
                        setRightMaximized(false)
                      }}
                    >
                      <X size={14} />
                    </button>
                  </div>
                </header>

                <div className="mc-inspector-scroll">
                  {/* Drawer Mode: Delegation Tree */}
                  {drawerMode === 'delegation' && (
                    <div className="mc-drawer-content">
                      {delegationGroups.length === 0 ? (
                        <div className="mc-empty-hint">{t('collab.auto.delegationEmpty')}</div>
                      ) : (
                        delegationGroups.map(([initiator, list]) => (
                          <div key={initiator} className="mc-del-group">
                            <div className="mc-del-from">
                              <span>{initiator}</span>
                              <ArrowRight size={12} />
                            </div>
                            {list.map((it) => (
                              <button
                                key={it.key}
                                type="button"
                                className="mc-del-row"
                                onClick={() => {
                                  handleFocusDelegationRow(it.key)
                                }}
                              >
                                <strong>{it.ownerName}</strong>
                                <span className="mc-del-work">
                                  {it.task?.title || it.headlineText}
                                </span>
                                <span className={`mc-del-state is-${it.visualState}`}>
                                  {it.asideText}
                                </span>
                              </button>
                            ))}
                          </div>
                        ))
                      )}
                    </div>
                  )}

                  {/* Drawer Mode: Peer Collaboration & Revisions */}
                  {drawerMode === 'collab' && (
                    <div
                      className="mc-drawer-content mc-collab-stack"
                      data-testid="mc-collab-view"
                    >
                      {collaborations && collaborations.active_waits.length > 0 && (
                        <div className="mc-collab-section">
                          <div className="mc-collab-section-title">
                            {t('collab.auto.activeWaitsTitle')}
                          </div>
                          {collaborations.active_waits.map((w) => (
                            <div
                              key={`${w.from_id}-${w.pending.join(',')}`}
                              className="mc-collab-wait-row"
                            >
                              <Clock size={12} className="mc-collab-wait-icon" />
                              <div className="mc-collab-wait-body">
                                <span className="mc-collab-route">
                                  <strong>{w.from_name}</strong>
                                  <ArrowRight size={11} />
                                  <strong>{w.pending_labels.join(listSep)}</strong>
                                </span>
                                {w.reason && <div className="mc-collab-sub">{w.reason}</div>}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}

                      <div className="mc-collab-section">
                        <div className="mc-collab-section-head">
                          <div className="mc-collab-section-title">
                            {t('collab.auto.exchangesTitle')}
                          </div>
                          {collabBadgeCount > visiblePeerCount && (
                            <span
                              className="mc-collab-cumulative-hint"
                              data-testid="mc-collab-cumulative-hint"
                            >
                              {visiblePeerCount === 0 && (collaborations?.exchanges.length ?? 0) > 0
                                ? t('collab.auto.collabCumulativeReportsOnly', {
                                    total: collabBadgeCount,
                                  })
                                : t('collab.auto.collabCumulativeHint', {
                                    total: collabBadgeCount,
                                    shown: visiblePeerCount,
                                  })}
                            </span>
                          )}
                        </div>
                        {!collaborations || collaborations.exchanges.length === 0 ? (
                          <div className="mc-empty-hint">
                            {collabBadgeCount > 0
                              ? t('collab.auto.exchangesAgedOut', { count: collabBadgeCount })
                              : t('collab.auto.emptyExchanges')}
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
                                      onClick={() => handleSelectMemberDrawer(ex.from_id)}
                                    >
                                      {ex.from_name}
                                    </button>
                                    <ArrowRight size={11} className="mc-collab-arrow" />
                                    <button
                                      type="button"
                                      className="mc-owner-chip"
                                      onClick={() => handleSelectMemberDrawer(ex.to_id)}
                                    >
                                      {ex.to_names && ex.to_names.length > 0
                                        ? ex.to_names.join(listSep)
                                        : ex.to_name}
                                    </button>
                                    {ex.is_group && (
                                      <span className="mc-badge is-group">
                                        {t('collab.auto.groupDiscussBadge')}
                                      </span>
                                    )}
                                    {ex.kind === 'peer' && !ex.is_group && (
                                      <span className="mc-badge is-lead">
                                        {t('collab.auto.peerHelpBadge')}
                                      </span>
                                    )}
                                    {ex.message_count > 1 && (
                                      <span className="mc-badge">
                                        {t('collab.auto.msgCount', {
                                          count: ex.message_count,
                                        })}
                                      </span>
                                    )}
                                  </div>
                                  <span
                                    className={`mc-collab-status${ex.status === 'with_artifact' || ex.status === 'responded' ? ' is-responded' : ''}`}
                                  >
                                    {ex.status === 'with_artifact'
                                      ? t('collab.auto.exchangeWithArtifact')
                                      : ex.status === 'exchanged' || ex.status === 'responded'
                                        ? t('collab.auto.exchangeResponded')
                                        : t('collab.auto.exchangeSent')}
                                  </span>
                                </div>

                                {ex.is_group && ex.messages && ex.messages.length > 1 ? (
                                  <div className="mc-inline-group-thread">
                                    {ex.messages.map((gm) => (
                                      <div key={gm.seq} className="mc-collab-reply">
                                        <span className="mc-collab-reply-who">{gm.from_name}：</span>
                                        <span>{cleanPlainPreview(gm.preview)}</span>
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <>
                                    {ex.preview && (
                                      <div className="mc-collab-preview">
                                        {cleanPlainPreview(ex.preview)}
                                      </div>
                                    )}

                                    {ex.status !== 'sent' && (
                                      <div className="mc-collab-reply">
                                        <span className="mc-collab-reply-who">
                                          {ex.status === 'with_artifact'
                                            ? t('collab.auto.replyWithArtifact', {
                                                name: ex.to_name,
                                              })
                                            : t('collab.auto.replyFollowUp', {
                                                name: ex.to_name,
                                              })}
                                        </span>
                                        <span>
                                          {cleanPlainPreview(
                                            ex.response_preview ||
                                              t('collab.auto.replyFollowUpFallback'),
                                          )}
                                        </span>
                                      </div>
                                    )}
                                  </>
                                )}

                                {ex.triggered_artifact && (
                                  <div className="mc-collab-triggered">
                                    <Sparkles size={11} />
                                    <span>
                                      {ex.triggered_artifact.version >= 2
                                        ? t('collab.auto.triggeredNewVer')
                                        : t('collab.auto.triggeredArt')}
                                      {ex.triggered_artifact.name} v
                                      {ex.triggered_artifact.version}
                                    </span>
                                  </div>
                                )}

                                {allArts.length > 0 && (
                                  <div className="mc-art-chip-row">
                                    {allArts.map((ref) => (
                                      <button
                                        key={ref}
                                        type="button"
                                        className="mc-art-chip"
                                        onClick={() => {
                                          void handleOpenArtifact(ref)
                                        }}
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
                          <div className="mc-collab-section-title">
                            {t('collab.auto.revisionsTitle')}
                          </div>
                          {collaborations.revisions.map((rev) => (
                            <button
                              key={`${rev.name}-v${rev.version}-${rev.seq}`}
                              type="button"
                              className="mc-dir-item"
                              onClick={() => {
                                void handleOpenArtifact(rev.name)
                              }}
                            >
                              <div className="mc-dir-item-head">
                                <FileText size={12} className="mc-dir-icon" />
                                <span className="mc-dir-item-title">{rev.name}</span>
                                <span className="mc-badge is-lead">
                                  v{rev.prev_version} → v{rev.version}
                                </span>
                                <span className="mc-dir-meta">{rev.author_name}</span>
                              </div>
                              {rev.summary && (
                                <div className="mc-dir-item-sub">{rev.summary}</div>
                              )}
                            </button>
                          ))}
                        </div>
                      )}

                      {staleReferences.length > 0 && (
                        <div className="mc-collab-section">
                          <div className="mc-collab-section-title">
                            {t('collab.auto.staleRefsTitle')}
                          </div>
                          {staleReferences.map((sr) => (
                            <div
                              key={`${sr.agent_id}-${sr.artifact_name}`}
                              className="mc-stale-hint is-card"
                            >
                              <AlertTriangle size={12} />
                              <span>
                                {t('collab.auto.staleRefLine', {
                                  member: sr.member_name,
                                  artifact: sr.artifact_name,
                                  readVer: sr.read_version,
                                  latestVer: sr.latest_version,
                                })}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Drawer Mode: Filterable Activity Stream */}
                  {drawerMode === 'stream' && (
                    <div className="mc-drawer-content mc-stream-wrap">
                      <div className="mc-filter-bar">
                        {(['all', 'message', 'task', 'artifact', 'system'] as const).map(
                          (cat) => (
                            <button
                              key={cat}
                              type="button"
                              className={`mc-filter-pill${timelineFilter === cat ? ' is-active' : ''}`}
                              onClick={() => setTimelineFilter(cat)}
                            >
                              {t(STREAM_FILTER_LABEL_KEYS[cat])}
                            </button>
                          ),
                        )}
                      </div>

                      <div className="mc-timeline-list">
                        {filteredTimeline.length === 0 ? (
                          <div className="mc-empty-hint">{t('collab.auto.emptyStream')}</div>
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
              </aside>
            )}
          </div>
        )}
      </div>
      {confirmDialog}
    </section>
  )
}
