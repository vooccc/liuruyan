import {
  useState,
  useRef,
  useEffect,
  useCallback,
  useMemo,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown } from 'lucide-react'
import {
  type Agent,
  type CollabChatEvent,
  type SceneInfo,
  type EditMessagePayload,
  type Model,
  MODELS_CATALOG_CHANGED_EVENT,
  dismissCollabScene,
  deleteSession,
  isCollabRuntimeEventType,
  listModels,
  submitAskAnswer,
  deleteSessionMessage,
  editSessionMessage,
  truncateSession,
  getSession,
} from '../api/chat'
import {
  getActiveModel,
  setActiveModel,
  type ActiveModelView,
} from '../api/providers'
import { AGENT_ACTIVE_MODEL_CHANGED_EVENT } from './useChatModelManager'
import type { AskUserAnswer } from './AskUserQuestionCard'
import type { AskStateEntry, AskStatesByAskId } from './runtimeBlocks'
import { useConfirmDialog } from './ConfirmDialog'
import { useToast } from './ToastSystem'
import { useCopyFeedback } from './useCopyFeedback'
import CollabEmptyState from './CollabEmptyState'
import CollabHeaderBar from './CollabHeaderBar'
import CollabInputComposer from './CollabInputComposer'
import CollabMessageItem, { type CollabBubble } from './CollabMessageItem'
import CollabParallelDeck from './CollabParallelDeck'
import {
  applyEventToCollabBubble,
  buildCollabTextSegment,
  extractCollabMentions,
  formatCollabModelShortName,
  hasCollabDetailedChain,
  normalizeCollabSegments,
} from './collabRuntime'
import {
  COLLAB_PHASE_STEPS,
  COLLAB_SCENE_CONFIGS,
  COLLAB_UI_TEXT,
  formatCollabEmptyDescription,
  formatCollabFollowUpPlaceholder,
  formatCollabInputPlaceholder,
  formatCollabPhaseChangeNotice,
} from './collabUiText'
import { useCollabChainAutoCollapse } from './useCollabChainAutoCollapse'
import { useCollabHistoryLoader } from './useCollabHistoryLoader'
import { useCollabSubmitFlow } from './useCollabSubmitFlow'
import { useChatAttachments } from './useChatAttachments'
import {
  useCollabStreamStore,
  abortStream,
  getCollapseTimers,
  clearAllCollapseTimers,
  rekeyResources,
} from '../stores/collabStreamStore'

interface CollabChatProps {
  scene?: SceneInfo
  agents: Agent[]
  onClose?: () => void
  /** 解散并删除当前协作会话后的回调（供外层同步清理列表与活跃态） */
  onDismissed?: (sessionId?: string, sceneId?: string) => void
  existingSessionId?: string
  embedded?: boolean
  /** Sidebar 开关状态 + toggle 回调（embedded 模式下透传给 CollabHeaderBar 渲染 hamburger）。 */
  sidebarOpen?: boolean
  onToggleSidebar?: () => void
}

// 模块级稳定空数组：bubbles selector 在 bucket 缺失时 fallback。
// 同一引用避免 zustand 误判变更触发重渲染。
const EMPTY_BUBBLES: CollabBubble[] = []

/**
 * scene_update 流内回写的场景实时状态。
 *
 * App 传入的 scene prop 是打开会话时的一次性快照（getActiveScenes），每轮收尾时
 * 后端发的 scene_update 才是推进后的真相。header 的阶段/轮次以 liveScene 优先、
 * 快照兜底；切到别的场景（scene?.id 变化）即作废回落。
 */
interface LiveSceneState {
  phase?: string
  currentTurn: number
  isActive: boolean
}

/**
 * 计算 per-session bucket 的 key。
 *
 * 优先使用真实 session_id（已经持久化、跨重启稳定），
 * 退化场景：scene 已创建但还没拿到 session_id → 临时用 `scene::<sceneId>`，
 * 等 session_info 事件到达后由 handleCollabEvent 触发 rekey。
 *
 * 都没有 → '__pending__'：刚 mount 还没 scene 时的零值；不会跑流，安全。
 */
function deriveSessionKey(scene?: SceneInfo, existingSessionId?: string): string {
  if (existingSessionId) return existingSessionId
  if (scene?.id) return `scene::${scene.id}`
  return '__pending__'
}

export function CollabChat({
  scene,
  agents,
  onClose,
  onDismissed,
  existingSessionId,
  embedded = false,
  sidebarOpen,
  onToggleSidebar,
}: CollabChatProps) {
  // ── per-session bucket key（流首 session_info 到来后同步切到真实 session_id）──
  const [resolvedSessionId, setResolvedSessionId] = useState<string | undefined>(existingSessionId)
  const realSessionIdRef = useRef<string | undefined>(existingSessionId)
  useEffect(() => {
    setResolvedSessionId(existingSessionId)
    realSessionIdRef.current = existingSessionId
  }, [existingSessionId, scene?.id])

  const effectiveSessionId = existingSessionId || resolvedSessionId
  const sessionKey = deriveSessionKey(scene, effectiveSessionId)
  // ref 同步追踪当前权威 key：同一条流里 session_info 触发 rekey 后，紧随其后的
  // agent_start / agent_content / finally(setIsChatting) 立即落到新 key，不写回旧临时桶。
  const activeSessionKeyRef = useRef<string>(sessionKey)
  activeSessionKeyRef.current = sessionKey
  const getActiveSessionKey = useCallback(() => activeSessionKeyRef.current, [])

  // ── store selectors（只读 bucket 的快照）──
  const bubbles = useCollabStreamStore((s) => s.buckets[sessionKey]?.bubbles ?? EMPTY_BUBBLES)
  const isChatting = useCollabStreamStore((s) => s.buckets[sessionKey]?.isChatting ?? false)
  const hasSession = useCollabStreamStore((s) => s.buckets[sessionKey]?.hasSession ?? false)
  const loadingHistory = useCollabStreamStore((s) => s.buckets[sessionKey]?.loadingHistory ?? false)
  const collabMode = useCollabStreamStore((s) => s.buckets[sessionKey]?.collabMode ?? 'sequential')
  const cleanBlind = useCollabStreamStore((s) => s.buckets[sessionKey]?.cleanBlind ?? false)

  // ── store actions（稳定引用，不需 useMemo）──
  const setBubbles = useCollabStreamStore.getState().setBubbles
  const updateBubbles = useCollabStreamStore.getState().updateBubbles
  const appendBubble = useCollabStreamStore.getState().appendBubble
  const setIsChatting = useCollabStreamStore.getState().setIsChatting
  const setHasSession = useCollabStreamStore.getState().setHasSession
  const setLoadingHistory = useCollabStreamStore.getState().setLoadingHistory
  const setCollabMode = useCollabStreamStore.getState().setCollabMode
  const setCleanBlind = useCollabStreamStore.getState().setCleanBlind
  const nextBubbleSeq = useCollabStreamStore.getState().nextBubbleSeq
  const ensureBucket = useCollabStreamStore.getState().ensureBucket
  const rekeyBucket = useCollabStreamStore.getState().rekeyBucket
  const removeBucket = useCollabStreamStore.getState().removeBucket

  const [input, setInput] = useState('')
  const {
    attachments,
    attachmentsRef,
    hasUploadingRef,
    handleChooseFiles,
    removeAttachment,
    clearAttachments,
  } = useChatAttachments()
  const hasUploadingAttachments = attachments.some((att) => att.status === 'uploading')
  // 发言序列（粘性）：用户在 SpeakerPicker 里指定的顺序。
  // 跨会话切换时需重置（不同场景参与者不同，老选择会 stale）——下面 useEffect 看 sceneKey 变化就清。
  const [speakers, setSpeakers] = useState<string[]>([])
  // 定向追问（一次性覆盖）：点击卡片「追问」后填入，下一条消息仅让该角色串行独立回应，发完自动清空。
  const [followUpAgentId, setFollowUpAgentId] = useState<string | null>(null)
  const [focusSignal, setFocusSignal] = useState(0)
  // 议事厅内角色大模型列表与实时生效模型（支持顶栏托盘一键调配 & 泳道模型标签点击即换）
  const [availableModels, setAvailableModels] = useState<Model[]>([])
  const [agentModels, setAgentModels] = useState<Record<string, ActiveModelView>>({})
  const [savingModelAgentId, setSavingModelAgentId] = useState<string | null>(null)
  // 场景实时状态：scene_update 事件回写（ref 供 handler 同步读 prev，state 驱动渲染）
  const [liveScene, setLiveScene] = useState<LiveSceneState | undefined>(undefined)
  const liveSceneRef = useRef<LiveSceneState | undefined>(undefined)

  // 切到别的场景时丢弃上一场的流内状态，回落到新 scene 快照。
  // 挂 scene?.id 而非 sessionKey：流中 rekey（scene::xxx → 真实 session_id）
  // 并不换场景，不能把 live 状态洗掉。
  useEffect(() => {
    liveSceneRef.current = undefined
    setLiveScene(undefined)
  }, [scene?.id])

  const [showScrollBottom, setShowScrollBottom] = useState(false)
  // 编辑/删除后强制重拉历史（配合 setBubbles([]) 绕过加载器的防 clobber 规则）
  const [historyTick, setHistoryTick] = useState(0)
  const { copiedId: copiedBubbleId, copyContent: copyBubbleContent } = useCopyFeedback<string>()
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog()
  const { addToast } = useToast()

  // ── ask_user 闭环状态（P1 2026-09-29）──
  // 卡片提交态按 ask_id 存（AskUserQuestionCard 等待/已答/失败）;真实 session_id
  // 从 session_info 事件捕获——sessionKey 在首轮流里还是 'scene::xxx' 临时值，
  // 后端 pending ask 注册表认的是 collab session 的真实 id。
  const [askStates, setAskStates] = useState<AskStatesByAskId>({})
  const setAskState = useCallback((askId: string, entry: AskStateEntry) => {
    setAskStates((prev) => ({ ...prev, [askId]: entry }))
  }, [])

  const handleSubmitAskAnswer = useCallback(async (
    askId: string,
    toolUseId: string | undefined,
    answers: AskUserAnswer[],
  ) => {
    const sid = realSessionIdRef.current
      || (sessionKey.startsWith('scene::') || sessionKey === '__pending__' ? undefined : sessionKey)
    if (!sid) {
      setAskState(askId, { state: 'failed', error: '会话未就绪，无法提交回答' })
      return
    }
    setAskState(askId, { state: 'submitting', error: null })
    try {
      await submitAskAnswer({
        session_id: sid,
        ask_id: askId,
        tool_use_id: toolUseId ?? null,
        answers,
      })
      setAskState(askId, { state: 'submitted', error: null })
    } catch (err: any) {
      // 404 = pending ask 已失效（页面刷新 / 后端重启 / 超时）。不做单聊那套
      // override 重发（那是 Chat 提交机器山的专属），这里直接报错提示重发即可。
      setAskState(askId, {
        state: 'failed',
        error: String(err?.message || err || '提交失败'),
      })
    }
  }, [sessionKey, setAskState])

  const scrollRef = useRef<HTMLDivElement>(null)
  // 滚动锁定是 view-local 状态：用户切群时能在新群独立判断"是否被人为往上翻"，
  // 没必要持久化到 store。
  const userScrolledUpRef = useRef(false)

  const cfg = COLLAB_SCENE_CONFIGS[scene?.scene_type || 'free'] || COLLAB_SCENE_CONFIGS.free
  const hasNarrativePhases = Boolean(scene && scene.scene_type !== 'free')
  const canDismissSession = hasSession && Boolean(scene)
  const activeParticipants = scene?.participants || []
  const participantsKey = activeParticipants.join(',')

  // 加载全量可用模型目录（订阅模型设置变更事件，实时同步）
  useEffect(() => {
    let cancelled = false
    const loadCatalog = async () => {
      try {
        const data = await listModels()
        if (!cancelled) {
          setAvailableModels(data?.custom_models_display || [])
        }
      } catch {
        // 离线或单测未配置模型时不阻塞主流程
      }
    }
    void loadCatalog()
    const onCatalogChanged = () => {
      void loadCatalog()
    }
    window.addEventListener(MODELS_CATALOG_CHANGED_EVENT, onCatalogChanged)
    return () => {
      cancelled = true
      window.removeEventListener(MODELS_CATALOG_CHANGED_EVENT, onCatalogChanged)
    }
  }, [])

  // 加载当前场景各参与角色的生效模型（订阅人设工坊 / 议事厅内模型变更事件）
  useEffect(() => {
    if (!participantsKey) {
      setAgentModels({})
      return
    }
    const ids = participantsKey.split(',').filter(Boolean)
    let cancelled = false
    const refreshAgentModels = async () => {
      const entries = await Promise.all(
        ids.map(async (aid) => {
          try {
            const view = await getActiveModel('effective', aid)
            return [aid, view] as const
          } catch {
            return null
          }
        }),
      )
      if (cancelled) return
      setAgentModels((prev) => {
        const next = { ...prev }
        for (const item of entries) {
          if (item && item[1]) next[item[0]] = item[1]
        }
        return next
      })
    }
    void refreshAgentModels()
    const onAgentModelChanged = () => {
      void refreshAgentModels()
    }
    window.addEventListener(AGENT_ACTIVE_MODEL_CHANGED_EVENT, onAgentModelChanged)
    return () => {
      cancelled = true
      window.removeEventListener(AGENT_ACTIVE_MODEL_CHANGED_EVENT, onAgentModelChanged)
    }
  }, [participantsKey])

  const handleChangeAgentModel = useCallback(async (agentId: string, model: string, providerId: string) => {
    if (!agentId) return
    setSavingModelAgentId(agentId)
    const agentName = agents.find((a) => a.id === agentId)?.name || agentId
    try {
      const saved = await setActiveModel({
        scope: 'agent',
        agent_id: agentId,
        provider_id: providerId || undefined,
        model,
      })
      const effectiveView = model
        ? { provider_id: saved?.provider_id || providerId, model: saved?.model || model }
        : await getActiveModel('effective', agentId).catch(() => saved)
      if (effectiveView) {
        setAgentModels((prev) => ({ ...prev, [agentId]: effectiveView }))
      }
      window.dispatchEvent(new CustomEvent(AGENT_ACTIVE_MODEL_CHANGED_EVENT, { detail: { agentId } }))
      const shortLabel = formatCollabModelShortName(effectiveView?.model || model) || '全局默认'
      addToast({
        type: 'info',
        title: model ? `已切换 ${agentName} 的模型` : `已恢复 ${agentName} 跟随全局默认`,
        desc: `下一轮回复 / 单列重试立即生效：${shortLabel}`,
        icon: '✓',
        urgency: 'low',
        color: '#2563eb',
      })
    } catch (err: any) {
      addToast({
        type: 'info',
        title: `切换 ${agentName} 模型失败`,
        desc: String(err?.message || err || '未知错误'),
        icon: '⚠️',
        urgency: 'medium',
        color: '#ef4444',
      })
    } finally {
      setSavingModelAgentId((prev) => (prev === agentId ? null : prev))
    }
  }, [addToast, agents])
  // 阶段/轮次以 scene_update 流内回写优先，App 快照兜底（快照只在打开会话时取一次）
  const activePhaseKey = liveScene?.phase ?? (scene?.phase || '')
  const activeTurn = liveScene?.currentTurn ?? scene?.current_turn ?? 0
  const sceneEnded = liveScene !== undefined && !liveScene.isActive
  const phaseIdx = hasNarrativePhases
    ? COLLAB_PHASE_STEPS.findIndex((step) => step.key === activePhaseKey)
    : -1
  const currentPhase = COLLAB_PHASE_STEPS[Math.max(0, phaseIdx)]
  const participantNames = activeParticipants.map((agentId) => (
    agents.find((agent) => agent.id === agentId)?.name || agentId
  ))
  const title = participantNames.join('、') || scene?.title || cfg.label
  const subtitle = sceneEnded
    ? `${cfg.label} · ${COLLAB_UI_TEXT.sceneEndedLabel}`
    : `${cfg.label} · 第 ${activeTurn + 1} 轮`
  const followUpAgent = useMemo(
    () => (followUpAgentId ? agents.find((agent) => agent.id === followUpAgentId) ?? null : null),
    [agents, followUpAgentId],
  )
  // 把同 parallelGroupId 的所有气泡（含首轮并行角色气泡 + 后续列内用户追问与角色回复）
  // 聚合成同一个多泳道对比组：即便中途插入了 __system__ 报错/阶段通知气泡，
  // 也不会把同一个 parallelGroupId 撕裂成两个卡片组。
  // 最后一个非系统项若为并行组，标记为活跃未合流波次（可继续列内追问）。
  const { renderItems, hasActiveParallelWave } = useMemo(() => {
    type ParallelRenderItem = {
      kind: 'parallel'
      groupId: string
      bubbles: CollabBubble[]
      startIndex: number
      isActiveWave: boolean
      wavePrompt?: string
    }
    type RenderItem =
      | { kind: 'single'; bubble: CollabBubble; index: number }
      | ParallelRenderItem

    const groupedById = new Map<string, ParallelRenderItem>()
    const rawOut: RenderItem[] = []
    let lastTimelineUserPrompt: string | undefined

    for (let i = 0; i < bubbles.length; i += 1) {
      const b = bubbles[i]
      const gid = b.parallelGroupId
      if (gid && b.agentId !== '__system__') {
        const existing = groupedById.get(gid)
        if (existing) {
          existing.bubbles.push(b)
        } else {
          const entry: ParallelRenderItem = {
            kind: 'parallel',
            groupId: gid,
            bubbles: [b],
            startIndex: i,
            isActiveWave: false,
            wavePrompt: lastTimelineUserPrompt,
          }
          groupedById.set(gid, entry)
          rawOut.push(entry)
        }
        continue
      }
      if (b.agentId === '__user__' && b.content) {
        lastTimelineUserPrompt = b.content
      }
      rawOut.push({ kind: 'single', bubble: b, index: i })
    }

    const out: RenderItem[] = []
    for (const item of rawOut) {
      if (item.kind === 'parallel') {
        const laneOwners = new Set(
          item.bubbles
            .map((entry) => (entry.agentId === '__user__' ? entry.laneAgentId : (entry.laneAgentId || entry.agentId)))
            .filter((id): id is string => Boolean(id)),
        )
        if (laneOwners.size >= 2 || item.bubbles.some((entry) => Boolean(entry.laneAgentId))) {
          out.push(item)
        } else {
          item.bubbles.forEach((entry, offset) => {
            out.push({ kind: 'single', bubble: entry, index: item.startIndex + offset })
          })
        }
      } else {
        out.push(item)
      }
    }

    let lastNonSystemIdx = -1
    for (let idx = out.length - 1; idx >= 0; idx -= 1) {
      const entry = out[idx]
      if (entry.kind === 'single' && entry.bubble.agentId === '__system__') continue
      lastNonSystemIdx = idx
      break
    }

    let activeWave = false
    if (lastNonSystemIdx >= 0) {
      const lastItem = out[lastNonSystemIdx]
      if (lastItem.kind === 'parallel') {
        lastItem.isActiveWave = true
        activeWave = !sceneEnded
      }
    }

    return { renderItems: out, hasActiveParallelWave: activeWave }
  }, [bubbles, sceneEnded])

  const inputPlaceholder = sceneEnded
    ? COLLAB_UI_TEXT.sceneEndedPlaceholder
    : followUpAgent
    ? formatCollabFollowUpPlaceholder(followUpAgent.name)
    : hasActiveParallelWave
    ? (collabMode === 'parallel'
        ? COLLAB_UI_TEXT.parallelMergeForkPlaceholder
        : COLLAB_UI_TEXT.parallelMergePlaceholder)
    : collabMode === 'parallel'
    ? COLLAB_UI_TEXT.parallelInputPlaceholder
    : hasNarrativePhases
    ? formatCollabInputPlaceholder(currentPhase.label)
    : COLLAB_UI_TEXT.freeInputPlaceholder
  const collabThemeStyle = useMemo<CSSProperties>(() => ({
    ['--collab-accent' as string]: cfg.color,
    ['--collab-accent-soft' as string]: `${cfg.color}14`,
    ['--collab-accent-soft-strong' as string]: `${cfg.color}10`,
    ['--collab-accent-border' as string]: `${cfg.color}35`,
    ['--collab-accent-border-soft' as string]: `${cfg.color}2a`,
    ['--collab-accent-avatar-border' as string]: `${cfg.color}20`,
    ['--collab-stream-caret' as string]: cfg.color,
  }), [cfg.color])

  // ── bucket 初始化 / sessionKey 同步 ──
  useEffect(() => {
    ensureBucket(sessionKey)
    if (existingSessionId) setHasSession(sessionKey, true)
  }, [sessionKey, existingSessionId, ensureBucket, setHasSession])

  const createBubbleId = useCallback((prefix: string) => {
    const seq = nextBubbleSeq(activeSessionKeyRef.current)
    return `${prefix}-${seq}`
  }, [nextBubbleSeq])

  // 系统行（阶段推进 / 散会提示）：走 __system__ 通道，仅本场内存态，不落盘。
  const appendSystemNoticeBubble = useCallback((text: string) => {
    appendBubble(activeSessionKeyRef.current, {
      id: createBubbleId('system-notice'),
      agentId: '__system__',
      agentName: COLLAB_UI_TEXT.systemName,
      avatar: COLLAB_UI_TEXT.systemAvatar,
      content: text,
      isStreaming: false,
      segments: [buildCollabTextSegment(text, '__system__')],
      chainExpanded: false,
    })
  }, [appendBubble, createBubbleId])

  useCollabHistoryLoader({
    existingSessionId,
    sessionKey,
    agents,
    createBubbleId,
    setBubbles,
    setLoadingHistory,
    buildTextSegment: buildCollabTextSegment,
    normalizeSegments: normalizeCollabSegments,
    reloadTick: historyTick,
  })

  const syncScrollLock = useCallback(() => {
    const element = scrollRef.current
    if (!element) return
    const distanceFromBottom = element.scrollHeight - element.scrollTop - element.clientHeight
    userScrolledUpRef.current = distanceFromBottom > 72
    setShowScrollBottom(distanceFromBottom > 120)
  }, [])

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const element = scrollRef.current
    if (!element) return
    element.scrollTo({ top: element.scrollHeight, behavior })
    userScrolledUpRef.current = false
    setShowScrollBottom(false)
  }, [])

  useEffect(() => {
    setShowScrollBottom(false)
  }, [sessionKey])

  const clearAutoCollapseTimer = useCallback((bubbleId: string) => {
    const timers = getCollapseTimers(sessionKey)
    const timer = timers.get(bubbleId)
    if (timer) {
      clearTimeout(timer)
      timers.delete(bubbleId)
    }
  }, [sessionKey])

  const scheduleAutoCollapse = useCallback((bubbleId: string, delay = 1800) => {
    clearAutoCollapseTimer(bubbleId)
    const timers = getCollapseTimers(sessionKey)
    timers.set(bubbleId, setTimeout(() => {
      updateBubbles(sessionKey, (prev) => prev.map((bubble) => (
        bubble.id === bubbleId && hasCollabDetailedChain(bubble.segments)
          ? { ...bubble, chainExpanded: false }
          : bubble
      )))
      timers.delete(bubbleId)
    }, delay))
  }, [clearAutoCollapseTimer, sessionKey, updateBubbles])

  useCollabChainAutoCollapse({
    sessionKey,
    bubbles,
    clearAutoCollapseTimer,
    scheduleAutoCollapse,
    hasDetailedChain: hasCollabDetailedChain,
  })

  const updateLatestStreamingBubble = useCallback((
    agentId: string | undefined,
    updater: (bubble: CollabBubble) => CollabBubble,
  ) => {
    if (!agentId) return
    updateBubbles(activeSessionKeyRef.current, (prev) => {
      const reverseIndex = [...prev].reverse().findIndex((bubble) => (
        bubble.agentId === agentId && bubble.isStreaming
      ))
      if (reverseIndex < 0) return prev
      const targetIndex = prev.length - 1 - reverseIndex
      return prev.map((bubble, index) => (index === targetIndex ? updater(bubble) : bubble))
    })
  }, [updateBubbles])

  const handleCollabEvent = useCallback((event: CollabChatEvent) => {
    const currentKey = activeSessionKeyRef.current

    if (event.type === 'session_info') {
      if (event.session_id) {
        // 后端首次创建 session 时回吐真实 session_id；
        // 把临时 key 'scene::xxx' 的 bucket 与资源迁到真实 session_id，
        // 并同步更新 ref 与 state，让同流后续事件与 React selector 都命中新桶。
        realSessionIdRef.current = event.session_id
        if (currentKey !== event.session_id) {
          rekeyBucket(currentKey, event.session_id)
          rekeyResources(currentKey, event.session_id)
          activeSessionKeyRef.current = event.session_id
        }
        setHasSession(event.session_id, true)
        setResolvedSessionId(event.session_id)
      }
      return
    }

    if (event.type === 'parallel_start' || event.type === 'parallel_end') {
      return
    }

    if (event.type === 'agent_start') {
      const agent = agents.find((item) => item.id === event.agent_id)
      const freshBubble: CollabBubble = {
        id: createBubbleId(event.agent_id || 'agent'),
        agentId: event.agent_id || '',
        agentName: event.agent_name || agent?.name || event.agent_id || COLLAB_UI_TEXT.agentName,
        avatar: agent?.avatar || COLLAB_UI_TEXT.agentAvatar,
        avatarUrl: agent?.avatar_url,
        content: '',
        isStreaming: true,
        segments: [buildCollabTextSegment('', event.agent_id)],
        chainExpanded: false,
        parallelGroupId: event.parallel_group_id || undefined,
        laneAgentId: event.lane_agent_id || undefined,
        model: event.model || undefined,
        hasError: false,
        isEmptyReply: false,
      }
      if (event.retry_lane && event.parallel_group_id && event.agent_id) {
        // 单列原地重试：替换该列最后一条失败/空回气泡，保持列位不变且不产生多余残片
        updateBubbles(currentKey, (prev) => {
          const reverseIdx = [...prev].reverse().findIndex((bubble) => (
            bubble.parallelGroupId === event.parallel_group_id
            && bubble.agentId === event.agent_id
          ))
          if (reverseIdx < 0) return [...prev, freshBubble]
          const targetIdx = prev.length - 1 - reverseIdx
          const existing = prev[targetIdx]
          return prev.map((bubble, index) => (
            index === targetIdx
              ? {
                  ...freshBubble,
                  id: existing.id,
                  model: freshBubble.model || existing.model,
                }
              : bubble
          ))
        })
        return
      }
      appendBubble(currentKey, freshBubble)
      return
    }

    if (event.type === 'turn_usage') {
      if (event.agent_id && typeof event.credits_used === 'number') {
        const credits = event.credits_used
        updateLatestStreamingBubble(event.agent_id, (bubble) => ({
          ...bubble,
          creditsUsed: credits,
        }))
      }
      return
    }

    if (event.type === 'agent_end') {
      updateLatestStreamingBubble(event.agent_id, (bubble) => ({
        ...bubble,
        isStreaming: false,
        model: event.model || bubble.model,
        durationMs: typeof event.duration_ms === 'number' ? event.duration_ms : bubble.durationMs,
        creditsUsed: typeof event.credits_used === 'number' ? event.credits_used : bubble.creditsUsed,
        isEmptyReply: Boolean(event.empty_reply),
      }))
      return
    }

    if (event.type === 'agent_error') {
      const errMsg = event.error || COLLAB_UI_TEXT.unknownError
      updateBubbles(currentKey, (prev) => {
        const reverseIndex = [...prev].reverse().findIndex((bubble) => (
          bubble.agentId === event.agent_id && bubble.isStreaming
        ))
        if (reverseIndex < 0) {
          const agent = agents.find((item) => item.id === event.agent_id)
          return [...prev, {
            id: createBubbleId(event.agent_id || 'error'),
            agentId: event.agent_id || '',
            agentName: agent?.name || event.agent_id || COLLAB_UI_TEXT.agentName,
            avatar: agent?.avatar || COLLAB_UI_TEXT.systemAvatar,
            avatarUrl: agent?.avatar_url,
            content: `${COLLAB_UI_TEXT.systemAvatar} ${errMsg}`,
            isStreaming: false,
            segments: [buildCollabTextSegment(`${COLLAB_UI_TEXT.systemAvatar} ${errMsg}`, event.agent_id)],
            chainExpanded: false,
            parallelGroupId: event.parallel_group_id || undefined,
            laneAgentId: event.lane_agent_id || undefined,
            model: event.model || undefined,
            durationMs: typeof event.duration_ms === 'number' ? event.duration_ms : undefined,
            hasError: true,
          }]
        }
        const targetIndex = prev.length - 1 - reverseIndex
        return prev.map((bubble, index) => {
          if (index !== targetIndex) return bubble
          const errorText = `${bubble.content ? `${bubble.content}\n\n` : ''}${COLLAB_UI_TEXT.systemAvatar} ${errMsg}`
          return {
            ...bubble,
            content: errorText,
            isStreaming: false,
            hasError: true,
            model: event.model || bubble.model,
            durationMs: typeof event.duration_ms === 'number' ? event.duration_ms : bubble.durationMs,
            segments: normalizeCollabSegments([
              ...bubble.segments,
              {
                id: bubble.segments.length,
                type: 'text',
                content: `\n\n${COLLAB_UI_TEXT.systemAvatar} ${errMsg}`,
                agent_id: bubble.agentId,
              },
            ], errorText, bubble.agentId),
          }
        })
      })
      return
    }

    if (event.type === 'scene_update') {
      const prev = liveSceneRef.current
      const nextIsActive = event.is_active !== false
      const next: LiveSceneState = {
        // 散会回包的 phase 是终态哨兵 'resolved'：不覆盖最后真实阶段，
        // 进度轨停格在散会前的位置。
        phase: nextIsActive
          ? (event.phase ?? prev?.phase)
          : (prev?.phase ?? scene?.phase),
        currentTurn: event.current_turn ?? prev?.currentTurn ?? scene?.current_turn ?? 0,
        isActive: nextIsActive,
      }
      liveSceneRef.current = next
      setLiveScene(next)

      // 阶段推进 / 散会：时间线插一条系统行，让"会开到哪了"在场内可见
      // 自由模式无叙事阶段，不插阶段推进系统行。
      const prevPhaseKey = prev?.phase ?? scene?.phase
      if (hasNarrativePhases && nextIsActive && next.phase && next.phase !== prevPhaseKey) {
        appendSystemNoticeBubble(formatCollabPhaseChangeNotice(next.phase))
      }
      if (!nextIsActive) {
        appendSystemNoticeBubble(COLLAB_UI_TEXT.sceneEndedMessage)
      }
      return
    }

    if (isCollabRuntimeEventType(event.type)) {
      updateLatestStreamingBubble(event.agent_id, (bubble) => applyEventToCollabBubble(bubble, event))
    }
  }, [
    agents,
    appendBubble,
    appendSystemNoticeBubble,
    createBubbleId,
    hasNarrativePhases,
    rekeyBucket,
    scene?.phase,
    sessionKey,
    setHasSession,
    updateBubbles,
    updateLatestStreamingBubble,
  ])

  const { handleSend, handleStop, sendWithText } = useCollabSubmitFlow({
    input,
    isChatting,
    scene,
    speakers,
    collabMode,
    cleanBlind,
    sessionKey,
    getActiveSessionKey,
    existingSessionId: effectiveSessionId,
    userScrolledUpRef,
    createBubbleId,
    setInput,
    setIsChatting,
    appendBubble,
    updateBubbles,
    buildTextSegment: buildCollabTextSegment,
    handleCollabEvent,
  })

  // 并行盲答一键收敛动作：单次以串行模式点名汇总 / 全员互评，封口上方独立泳道
  const handleParallelSynthesize = useCallback((agentId: string) => {
    if (!agentId || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    setCollabMode(activeSessionKeyRef.current, 'sequential')
    void sendWithText(COLLAB_UI_TEXT.parallelSynthesisPrompt, {
      mode: 'sequential',
      speakers: [agentId],
    })
  }, [isChatting, sceneEnded, sendWithText, setCollabMode])

  const handleParallelCritique = useCallback((agentIds: string[]) => {
    if (agentIds.length === 0 || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    setCollabMode(activeSessionKeyRef.current, 'sequential')
    void sendWithText(COLLAB_UI_TEXT.parallelCritiquePrompt, {
      mode: 'sequential',
      speakers: agentIds,
    })
  }, [isChatting, sceneEnded, sendWithText, setCollabMode])

  // 独立泳道内单角色追问（发进该角色专属列，上下文严格隔离，不触发合流；支持随列传附件）
  const handleLaneSend = useCallback((
    groupId: string,
    agentId: string,
    message: string,
    laneAttachments?: string[],
  ) => {
    const trimmed = message.trim()
    const readyAtts = (laneAttachments || []).filter(Boolean)
    if (!groupId || !agentId || (!trimmed && readyAtts.length === 0) || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    void sendWithText(trimmed, {
      mode: 'lane',
      speakers: [agentId],
      parallelGroupId: groupId,
      laneAgentId: agentId,
      attachments: readyAtts.length > 0 ? readyAtts : undefined,
    })
  }, [isChatting, sceneEnded, sendWithText])

  // 一键让某列 0 工具角色在自己的独立泳道内实地动手查证（互不见其他列）
  const handleLaneToolVerify = useCallback((groupId: string, agentId: string) => {
    if (!groupId || !agentId || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    void sendWithText(COLLAB_UI_TEXT.parallelToolVerifyPrompt, {
      mode: 'lane',
      speakers: [agentId],
      parallelGroupId: groupId,
      laneAgentId: agentId,
    })
  }, [isChatting, sceneEnded, sendWithText])

  // 单列出错或空回时一键原地重试（保持严格盲隔离，不污染其他已完成列）
  const handleLaneRetry = useCallback((
    groupId: string,
    agentId: string,
    retryText: string,
    retryAttachments?: string[],
  ) => {
    if (!groupId || !agentId || isChatting || sceneEnded) return
    if (!retryText.trim() && !(retryAttachments && retryAttachments.length > 0)) return
    setFollowUpAgentId(null)
    void sendWithText(retryText, {
      mode: 'lane',
      speakers: [agentId],
      parallelGroupId: groupId,
      laneAgentId: agentId,
      attachments: retryAttachments,
      retryLane: true,
    })
  }, [isChatting, sceneEnded, sendWithText])

  // 某列调完工具但正文过短时，基于已跑完的工具结果直接续写完整结论
  const handleLaneContinueConclusion = useCallback((groupId: string, agentId: string) => {
    if (!groupId || !agentId || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    void sendWithText(COLLAB_UI_TEXT.parallelContinueConclusionPrompt, {
      mode: 'lane',
      speakers: [agentId],
      parallelGroupId: groupId,
      laneAgentId: agentId,
    })
  }, [isChatting, sceneEnded, sendWithText])

  // 一键定向追问某位角色（主时间线普通气泡用：只影响下一条发送）
  const handleStartFollowUp = useCallback((agentId: string) => {
    if (!agentId || sceneEnded) return
    setFollowUpAgentId(agentId)
    setFocusSignal((prev) => prev + 1)
  }, [sceneEnded])

  const handleClearFollowUp = useCallback(() => {
    setFollowUpAgentId(null)
  }, [])

  const handleComposerSend = useCallback(() => {
    const message = input.trim()
    const readyAttachments = attachmentsRef.current.slice()
    if ((!message && readyAttachments.length === 0) || isChatting || hasUploadingRef.current) return

    const attachmentOverrides = readyAttachments.length > 0 ? { attachments: readyAttachments } : undefined
    const mentionedSpeakers = !followUpAgentId
      ? extractCollabMentions(message, activeParticipants, agents)
      : []

    if (followUpAgentId) {
      const targetId = followUpAgentId
      setInput('')
      if (readyAttachments.length > 0) clearAttachments()
      setFollowUpAgentId(null)
      void sendWithText(message, {
        mode: 'sequential',
        speakers: [targetId],
        ...attachmentOverrides,
      })
      return
    }

    if (collabMode === 'parallel') {
      // 开启新一波并行独立泳道后，底部主输入框自动切回「依次轮答（合流）」默认态，
      // 避免用户随后在底部大框输入总结指令时意外再分叉出第二波盲答。
      // 若消息里用 @点名 了特定角色：≥2 位不同角色则仅让这几位并行盲答；仅 1 位则直接由该角色单独回应。
      setInput('')
      if (readyAttachments.length > 0) clearAttachments()
      setCollabMode(activeSessionKeyRef.current, 'sequential')
      if (mentionedSpeakers.length > 0) {
        const uniqueMentioned = Array.from(new Set(mentionedSpeakers))
        void sendWithText(message, {
          mode: uniqueMentioned.length >= 2 ? 'parallel' : 'sequential',
          speakers: uniqueMentioned,
          ...attachmentOverrides,
        })
      } else {
        void sendWithText(message, { mode: 'parallel', ...attachmentOverrides })
      }
      return
    }

    if (mentionedSpeakers.length > 0) {
      // 群聊 @点名：本轮仅触发被 @ 的参与者按提及顺序回应，不改动粘性「指定发言」设置。
      setInput('')
      if (readyAttachments.length > 0) clearAttachments()
      void sendWithText(message, {
        mode: 'sequential',
        speakers: mentionedSpeakers,
        ...attachmentOverrides,
      })
      return
    }

    if (readyAttachments.length > 0) {
      setInput('')
      clearAttachments()
      void sendWithText(message, attachmentOverrides)
      return
    }

    void handleSend()
  }, [
    activeParticipants,
    agents,
    attachmentsRef,
    clearAttachments,
    collabMode,
    followUpAgentId,
    handleSend,
    hasUploadingRef,
    input,
    isChatting,
    sendWithText,
    setCollabMode,
  ])

  const handleCopyBubble = useCallback((bubble: CollabBubble) => {
    copyBubbleContent(bubble.id, bubble.content)
  }, [copyBubbleContent])

  // ── 消息编辑 / 删除（2026-09-30）──
  // 落盘模型（_persist_collab_messages）：一轮 = 一条 user 消息 + 每个角色各一条
  // 助手消息（segments[].agent_id 区分说话人）。因此：
  //   - user 气泡删除 = 删整轮（user + 其后连续的全部助手行，之后的对话保留）
  //   - 角色气泡删除 = 只删该角色自己的那条助手消息（其他角色的发言保留）
  //   - 编辑：user 走 { content }；角色走 { block_patches }（GET 注入的 block_index）
  // 注意：必须放在 useCollabSubmitFlow 之后——handleEditSend 依赖它返回的 sendWithText。
  const resolveSid = useCallback(() => {
    return realSessionIdRef.current
      || (sessionKey.startsWith('scene::') || sessionKey === '__pending__' ? undefined : sessionKey)
  }, [sessionKey])

  const reloadCollabHistory = useCallback(() => {
    setBubbles(sessionKey, [])
    setHistoryTick((t) => t + 1)
  }, [sessionKey, setBubbles])

  const guardBusy = useCallback(() => {
    if (!isChatting) return false
    addToast({ type: 'info', title: '协作进行中', desc: '等本轮发言结束后再操作', icon: 'ⓘ', urgency: 'low', color: '#6b7280' })
    return true
  }, [isChatting, addToast])

  const handleDeleteCollabMessage = useCallback(async (bubble: CollabBubble) => {
    const sid = resolveSid()
    const idx = bubble.sessionMessageIndex
    if (!sid || idx === undefined || guardBusy()) return
    const isUser = bubble.agentId === '__user__'
    const confirmed = await confirmAction(
      '删除发言',
      isUser
        ? '将删除这一轮：你的这条消息和本轮全部角色的回复，之后的对话保留。确定继续？'
        : '将删除该角色在本轮的这条发言，其他角色与之后的对话保留。确定继续？',
      'danger',
      '确定删除',
    )
    if (!confirmed) return
    try {
      // 删除前重读会话校验行 role，防索引漂移
      const fresh = await getSession(sid)
      const lines = (fresh?.messages || []) as Array<{ role: string }>
      const line = lines[idx]
      if (!line || (isUser ? line.role !== 'user' : line.role !== 'assistant')) {
        addToast({ type: 'info', title: '未能删除', desc: '消息位置已变化，请刷新后重试', icon: '⚠️', urgency: 'medium', color: '#ef4444' })
        return
      }
      if (isUser) {
        // 该轮每个角色各有一条助手行：从后往前删，避免索引位移
        let end = idx + 1
        while (end < lines.length && lines[end].role === 'assistant') end += 1
        for (let i = end - 1; i > idx; i -= 1) {
          await deleteSessionMessage(sid, i)
        }
      }
      await deleteSessionMessage(sid, idx)
      reloadCollabHistory()
    } catch (err: any) {
      addToast({ type: 'info', title: '删除失败', desc: String(err?.message || err || '未知错误'), icon: '⚠️', urgency: 'medium', color: '#ef4444' })
    }
  }, [confirmAction, guardBusy, reloadCollabHistory, resolveSid])

  const handleEditSave = useCallback(async (messageIndex: number, payload: EditMessagePayload) => {
    const sid = resolveSid()
    if (!sid) throw new Error('会话未就绪')
    if (guardBusy()) throw new Error('协作进行中，暂不能编辑')
    await editSessionMessage(sid, messageIndex, payload)
    reloadCollabHistory()
  }, [guardBusy, reloadCollabHistory, resolveSid])

  const handleEditSend = useCallback(async (messageIndex: number, text: string) => {
    const sid = resolveSid()
    if (!sid) throw new Error('会话未就绪')
    if (guardBusy()) throw new Error('协作进行中，暂不能重新发起')
    // 截断该 user 消息及其后所有行（keep = 之前的行数）
    await truncateSession(sid, messageIndex)
    setBubbles(sessionKey, [])
    // 重跑一轮：先清桶再流式灌入；结束后强制重拉一次持久化真相
    //（不能先 tick 重拉——历史 fetch 会和新回合的流式写入赛跑，把乐观气泡冲掉）
    await sendWithText(text)
    setBubbles(sessionKey, [])
    setHistoryTick((t) => t + 1)
  }, [guardBusy, resolveSid, sendWithText, sessionKey, setBubbles])

  // 滚动追随 bubbles 增长：rAF 合并同一帧内多次流式 chunk，避免高频同步触发布局回流
  const scrollRafRef = useRef<number | null>(null)
  useEffect(() => {
    if (userScrolledUpRef.current) return
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      if (scrollRafRef.current !== null) return
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null
        if (!userScrolledUpRef.current) {
          scrollToBottom('auto')
        }
      })
    } else {
      scrollToBottom('auto')
    }
  }, [bubbles, scrollToBottom])

  useEffect(() => () => {
    if (scrollRafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
  }, [])

  // 切群时滚动锁重置（视图态 only，bucket 状态自己持久）
  useEffect(() => {
    userScrolledUpRef.current = false
  }, [sessionKey])

  // 切群时清发言序列、定向追问与未发送附件草稿：换场景后防串场。
  useEffect(() => {
    setSpeakers([])
    setFollowUpAgentId(null)
    clearAttachments()
  }, [scene?.id, existingSessionId, clearAttachments])

  // 参与者变动（召唤加人 / 离开）时，从序列里出入 stale id，但保留顺序与重复。
  useEffect(() => {
    const set = new Set(activeParticipants)
    if (speakers.length > 0) {
      const filtered = speakers.filter((id) => set.has(id))
      if (filtered.length !== speakers.length) setSpeakers(filtered)
    }
    if (followUpAgentId && activeParticipants.length > 0 && !set.has(followUpAgentId)) {
      setFollowUpAgentId(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeParticipants.join(','), followUpAgentId])

  // 组件 unmount 时清掉所有桶的 timers（CollabChat 不会真 unmount，
  // 这里只是兜底以防 App 重建）
  useEffect(() => () => {
    // 不清 abort：流可能还要继续在后台跑直到事件流结束
    // 不清 bubbles：保留以便下次进入时可见历史
    void 0
  }, [])

  useEffect(() => {
    if (embedded) return

    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose?.()
    }

    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [embedded, onClose])

  const handleClose = useCallback(() => {
    abortStream(sessionKey)
    onClose?.()
  }, [onClose, sessionKey])

  const handleDismiss = useCallback(async () => {
    const ok = await confirmAction(
      '解散并删除协作',
      '确定解散当前协作并删除会话记录？此操作不可恢复。',
      'danger',
      '解散并删除',
    )
    if (!ok) return

    const sid = resolveSid() || effectiveSessionId
    const keysToClean = new Set<string>([sessionKey])
    if (sid) keysToClean.add(sid)
    if (scene?.id) keysToClean.add(`scene::${scene.id}`)
    for (const key of keysToClean) {
      abortStream(key)
      clearAllCollapseTimers(key)
      removeBucket(key)
    }
    realSessionIdRef.current = undefined
    setResolvedSessionId(undefined)

    if (scene) {
      await dismissCollabScene(scene.id)
    } else if (sid) {
      await deleteSession(sid).catch(() => {})
    }
    if (onDismissed) {
      onDismissed(sid, scene?.id)
    } else {
      onClose?.()
    }
  }, [confirmAction, effectiveSessionId, onClose, onDismissed, removeBucket, resolveSid, scene, sessionKey])


  const toggleBubbleChain = useCallback((bubbleId: string) => {
    const currentKey = activeSessionKeyRef.current
    clearAutoCollapseTimer(bubbleId)
    updateBubbles(currentKey, (prev) => prev.map((bubble) => (
      bubble.id === bubbleId
        ? { ...bubble, chainExpanded: !bubble.chainExpanded }
        : bubble
    )))
  }, [clearAutoCollapseTimer, updateBubbles])

  const content = (
    <div
      className={embedded ? 'collab-embedded-shell' : 'collab-modal-card'}
      style={collabThemeStyle}
    >
      <CollabHeaderBar
        embedded={embedded}
        themeStyle={collabThemeStyle}
        emoji={cfg.emoji}
        currentPhaseLabel={currentPhase.label}
        phaseIndex={phaseIdx}
        title={title}
        subtitle={subtitle}
        activeParticipants={activeParticipants}
        agents={agents}
        canDismissSession={canDismissSession}
        dismissTitle={COLLAB_UI_TEXT.dismissTitle}
        closeTitle={COLLAB_UI_TEXT.closeTitle}
        onDismiss={handleDismiss}
        onClose={handleClose}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={onToggleSidebar}
      />

      <div className="collab-timeline-wrapper">
        <div ref={scrollRef} className="collab-messages-container" onScroll={syncScrollLock}>
          {loadingHistory ? (
            <CollabEmptyState loading title={COLLAB_UI_TEXT.loadingHistory} />
          ) : bubbles.length === 0 ? (
            <CollabEmptyState
              emoji={cfg.emoji}
              title={COLLAB_UI_TEXT.emptySceneTitle}
              description={formatCollabEmptyDescription(participantNames)}
              tip={COLLAB_UI_TEXT.emptyTip}
            />
          ) : (
            <div className="collab-message-list">
              {renderItems.map((item) => {
                if (item.kind === 'parallel') {
                  return (
                    <CollabParallelDeck
                      key={`pg-${item.groupId}-${item.startIndex}`}
                      groupId={item.groupId}
                      bubbles={item.bubbles}
                      agents={agents}
                      wavePrompt={item.wavePrompt}
                      isActiveWave={item.isActiveWave}
                      isChatting={isChatting}
                      sceneEnded={sceneEnded}
                      copiedBubbleId={copiedBubbleId}
                      onCopy={handleCopyBubble}
                      onToggleChain={toggleBubbleChain}
                      onLaneSend={handleLaneSend}
                      onLaneToolVerify={handleLaneToolVerify}
                      onLaneRetry={handleLaneRetry}
                      onLaneContinueConclusion={handleLaneContinueConclusion}
                      availableModels={availableModels}
                      agentModels={agentModels}
                      savingModelAgentId={savingModelAgentId}
                      onChangeAgentModel={handleChangeAgentModel}
                      askStatesByAskId={askStates}
                      onSubmitAskAnswer={handleSubmitAskAnswer}
                      onEditSave={handleEditSave}
                      onDelete={handleDeleteCollabMessage}
                      onSynthesize={handleParallelSynthesize}
                      onCritique={handleParallelCritique}
                    />
                  )
                }

                const { bubble, index } = item
                const isMe = bubble.agentId === '__user__'
                const isSystem = bubble.agentId === '__system__'

                return (
                  <CollabMessageItem
                    key={bubble.id || `${bubble.agentId}-${index}`}
                    bubble={bubble}
                    agents={agents}
                    isMe={isMe}
                    isSystem={isSystem}
                    copied={copiedBubbleId === bubble.id}
                    onCopy={handleCopyBubble}
                    onToggleChain={toggleBubbleChain}
                    onFollowUp={!isMe && !isSystem && !sceneEnded ? handleStartFollowUp : undefined}
                    askStatesByAskId={askStates}
                    onSubmitAskAnswer={handleSubmitAskAnswer}
                    onEditSave={handleEditSave}
                    onEditSend={handleEditSend}
                    onDelete={handleDeleteCollabMessage}
                    busy={isChatting}
                  />
                )
              })}
            </div>
          )}
        </div>

        <div className={`chat-scroll-bottom-container ${showScrollBottom ? 'visible' : ''}`}>
          <div className="chat-scroll-bottom-inner">
            <button
              type="button"
              className="chat-scroll-bottom-btn"
              onClick={() => scrollToBottom('smooth')}
              title="回到底部"
              aria-label="回到底部"
            >
              <ChevronDown size={18} strokeWidth={2.2} />
            </button>
          </div>
        </div>
      </div>

      <CollabInputComposer
        input={input}
        isChatting={isChatting}
        disabled={sceneEnded}
        placeholder={inputPlaceholder}
        sendLabel={COLLAB_UI_TEXT.sendLabel}
        stopLabel={COLLAB_UI_TEXT.stopLabel}
        sessionId={effectiveSessionId || null}
        participants={activeParticipants}
        agents={agents}
        availableModels={availableModels}
        agentModels={agentModels}
        savingModelAgentId={savingModelAgentId}
        onChangeAgentModel={handleChangeAgentModel}
        speakers={speakers}
        collabMode={collabMode}
        cleanBlind={cleanBlind}
        onCleanBlindChange={(next) => setCleanBlind(activeSessionKeyRef.current, next)}
        attachments={attachments}
        hasUploadingAttachments={hasUploadingAttachments}
        onChooseFiles={handleChooseFiles}
        onRemoveAttachment={removeAttachment}
        hasActiveParallelWave={hasActiveParallelWave}
        followUpAgent={followUpAgent}
        onClearFollowUp={handleClearFollowUp}
        focusSignal={focusSignal}
        onCollabModeChange={(nextMode) => setCollabMode(activeSessionKeyRef.current, nextMode)}
        onSpeakersChange={setSpeakers}
        onInputChange={setInput}
        onSend={handleComposerSend}
        onStop={handleStop}
      />

      {/* 删除确认弹窗（useConfirmDialog 的节点必须渲染） */}
      {confirmDialog}
    </div>
  )

  if (embedded) return content

  return createPortal(
    <div
      className="collab-modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) handleClose()
      }}
    >
      {content}
    </div>,
    document.body,
  )
}

