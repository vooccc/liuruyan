import '../styles/collabViews.css'
import {
  Suspense,
  lazy,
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
  type CollabRoleAssignment,
  type SceneInfo,
  type EditMessagePayload,
  type Model,
  type ToolPermissionDecision,
  type ToolPermissionRequestEvent,
  type WaveWorktreesManifest,
  MODELS_CATALOG_CHANGED_EVENT,
  dismissCollabScene,
  deleteSession,
  isCollabRuntimeEventType,
  listModels,
  submitAskAnswer,
  respondToolPermission,
  summonToScene,
  updateSceneRoles,
  getSessionWorkspace,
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
import CouncilArchiveModal from './CouncilArchiveModal'
import CouncilHandoffModal, { type CouncilHandoffPayload } from './CouncilHandoffModal'
import CouncilRolesModal from './CouncilRolesModal'
import CouncilWorktreeModal from './CouncilWorktreeModal'
import ToolPermissionCard from './ToolPermissionCard'

const CollabAutonomousPanel = lazy(() => import('./CollabAutonomousPanel'))
const UndercoverGamePanel = lazy(() => import('./UndercoverGamePanel'))
const WerewolfGamePanel = lazy(() => import('./WerewolfGamePanel'))
import {
  DEFAULT_MATRIX_CONVERGENCE_PROMPT,
  extractScenePlaybook,
  extractSceneRoleAssignments,
} from './collabPlaybooks'
import { getStoredPermissionMode, saveStoredPermissionMode, type ExecutionPermissionMode } from './chatInputModes'
import { parseUserMessageAttachments } from './userAttachmentFooter'
import {
  applyEventToCollabBubble,
  buildCollabTextSegment,
  extractCollabMentions,
  formatCollabModelShortName,
  hasCollabDetailedChain,
  isParticipantListTitle,
  normalizeCollabSegments,
} from './collabRuntime'
import {
  COLLAB_SCENE_CONFIGS,
  COLLAB_UI_TEXT,
  formatCollabEmptyDescription,
  formatCollabFollowUpPlaceholder,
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
import { useCollabAutonomousStore } from '../stores/collabAutonomousStore'

interface CollabChatProps {
  scene?: SceneInfo
  agents: Agent[]
  onClose?: () => void
  /** 解散并删除当前协作会话后的回调（供外层同步清理列表与活跃态） */
  onDismissed?: (sessionId?: string, sceneId?: string) => void
  /** 会中拉人进场导致 scene 参与者变更时回调外层同步 activeScene 与侧栏 */
  onSceneUpdated?: (scene: SceneInfo) => void
  /** 采纳议事厅方案后一键派去单聊执行 */
  onHandoffToChat?: (payload: CouncilHandoffPayload) => Promise<void> | void
  existingSessionId?: string
  /** 当前协作会话的自定义标题（若用户重命名过，顶栏优先展示此议题名） */
  sessionTitle?: string
  /** 后端在线状态（从断线/重启恢复时自动重拉模型目录，防止目录永远停在空态） */
  backendOnline?: boolean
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
  onSceneUpdated,
  onHandoffToChat,
  existingSessionId,
  sessionTitle,
  backendOnline = true,
  embedded = false,
  sidebarOpen,
  onToggleSidebar,
}: CollabChatProps) {
  // ── per-session bucket key（流首 session_info 到来后同步切到真实 session_id）──
  const sceneIdRef = useRef<string | undefined>(scene?.id)
  sceneIdRef.current = scene?.id

  const [resolvedSessionState, setResolvedSessionState] = useState<{
    sceneId?: string
    sessionId?: string
  }>({ sceneId: scene?.id, sessionId: existingSessionId })
  const realSessionIdRef = useRef<string | undefined>(existingSessionId)
  // 同步追踪当前 scene.id 在流内 session_info 解析出的真实 session_id：
  // 避免 rekeyBucket 触发同步重渲染时（setResolvedSessionState 尚未 commit）把
  // sessionKey / activeSessionKeyRef 覆盖回临时 'scene::xxx' 桶，导致首轮回复丢失。
  const resolvedForSceneRef = useRef<{ sceneId?: string; sessionId?: string }>({
    sceneId: scene?.id,
    sessionId: existingSessionId,
  })
  if (existingSessionId) {
    resolvedForSceneRef.current = { sceneId: scene?.id, sessionId: existingSessionId }
    realSessionIdRef.current = existingSessionId
  } else if (resolvedForSceneRef.current.sceneId !== scene?.id) {
    resolvedForSceneRef.current = { sceneId: scene?.id, sessionId: undefined }
    realSessionIdRef.current = undefined
  }
  useEffect(() => {
    setResolvedSessionState({ sceneId: scene?.id, sessionId: existingSessionId })
    realSessionIdRef.current = existingSessionId
    resolvedForSceneRef.current = { sceneId: scene?.id, sessionId: existingSessionId }
  }, [existingSessionId, scene?.id])

  const stateResolvedSessionId =
    resolvedSessionState.sceneId === scene?.id ? resolvedSessionState.sessionId : undefined
  const refResolvedSessionId =
    resolvedForSceneRef.current.sceneId === scene?.id ? resolvedForSceneRef.current.sessionId : undefined
  const effectiveSessionId = existingSessionId || stateResolvedSessionId || refResolvedSessionId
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
  const permissionMode = useCollabStreamStore((s) => s.buckets[sessionKey]?.permissionMode ?? getStoredPermissionMode())
  const blindReadOnlyGuard = useCollabStreamStore((s) => s.buckets[sessionKey]?.blindReadOnlyGuard ?? true)
  const worktreeSandbox = useCollabStreamStore((s) => s.buckets[sessionKey]?.worktreeSandbox ?? false)
  const pendingAutoLaunch = useCollabStreamStore((s) => s.buckets[sessionKey]?.pendingAutoLaunch ?? null)
  const storedSourceHandoff = useCollabStreamStore((s) => s.buckets[sessionKey]?.sourceHandoff ?? null)

  // ── store actions（稳定引用，不需 useMemo）──
  const setBubbles = useCollabStreamStore.getState().setBubbles
  const updateBubbles = useCollabStreamStore.getState().updateBubbles
  const appendBubble = useCollabStreamStore.getState().appendBubble
  const setIsChatting = useCollabStreamStore.getState().setIsChatting
  const setHasSession = useCollabStreamStore.getState().setHasSession
  const setLoadingHistory = useCollabStreamStore.getState().setLoadingHistory
  const setCollabMode = useCollabStreamStore.getState().setCollabMode
  const setCleanBlind = useCollabStreamStore.getState().setCleanBlind
  const setPermissionMode = useCollabStreamStore.getState().setPermissionMode
  const setBlindReadOnlyGuard = useCollabStreamStore.getState().setBlindReadOnlyGuard
  const setWorktreeSandbox = useCollabStreamStore.getState().setWorktreeSandbox
  const setPendingAutoLaunch = useCollabStreamStore.getState().setPendingAutoLaunch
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
  const [autonomousMode, setAutonomousMode] = useState(false)
  const autoScopeKey = scene?.id || effectiveSessionId || ''
  const autoBucket = useCollabAutonomousStore((state) => (autoScopeKey ? state.scopes[autoScopeKey] : undefined))
  const syncAutonomousRuns = useCollabAutonomousStore((state) => state.syncScopeRuns)
  const startAutonomousRun = useCollabAutonomousStore((state) => state.startRun)
  const setAutonomousExpanded = useCollabAutonomousStore((state) => state.setExpanded)
  const pauseAutonomousRun = useCollabAutonomousStore((state) => state.pauseRun)
  const resumeAutonomousRun = useCollabAutonomousStore((state) => state.resumeRun)
  const stopAutonomousRun = useCollabAutonomousStore((state) => state.stopRun)
  const toggleAutonomousMemberPause = useCollabAutonomousStore((state) => state.toggleMemberPause)
  const sendAutonomousInterjection = useCollabAutonomousStore((state) => state.sendInterjection)
  const submitAutonomousDecision = useCollabAutonomousStore((state) => state.submitDecision)
  const markAutonomousSeen = useCollabAutonomousStore((state) => state.markSeen)
  const loadAutonomousMemberTrace = useCollabAutonomousStore((state) => state.loadMemberTrace)

  useEffect(() => {
    if (!autoScopeKey) return
    void syncAutonomousRuns(autoScopeKey, {
      scene_id: scene?.id,
      session_id: effectiveSessionId,
    })
  }, [autoScopeKey, effectiveSessionId, scene?.id, syncAutonomousRuns])

  const activeAutoRun = autoBucket?.run || null
  const showAutoWorkbench = Boolean(activeAutoRun && autoBucket?.expanded)
  const handleLoadAutonomousMemberTrace = useCallback(
    async (agentId: string) => {
      if (!autoScopeKey || !activeAutoRun?.run_id) return
      await loadAutonomousMemberTrace(autoScopeKey, activeAutoRun.run_id, agentId)
    },
    [autoScopeKey, activeAutoRun?.run_id, loadAutonomousMemberTrace],
  )
  const [focusSignal, setFocusSignal] = useState(0)
  // 议事厅内角色大模型列表与实时生效模型（支持顶栏托盘一键调配 & 泳道输入栏原地即换）
  const [availableModels, setAvailableModels] = useState<Model[]>([])
  const [loadingModels, setLoadingModels] = useState(false)
  const [modelCatalogError, setModelCatalogError] = useState<string | null>(null)
  const [agentModels, setAgentModels] = useState<Record<string, ActiveModelView>>({})
  const [savingModelAgentId, setSavingModelAgentId] = useState<string | null>(null)
  const loadingModelsRef = useRef(false)
  // 场景实时状态：scene_update 事件回写（ref 供 handler 同步读 prev，state 驱动渲染）
  const [liveScene, setLiveScene] = useState<LiveSceneState | undefined>(undefined)
  const liveSceneRef = useRef<LiveSceneState | undefined>(undefined)
  // 会中拉人进场后的实时参与者覆盖（切场景时重置）
  const [liveParticipants, setLiveParticipants] = useState<string[] | null>(null)
  const [summoningAgentId, setSummoningAgentId] = useState<string | null>(null)
  // 变更前确认（confirm）模式的工具权限审批队列
  const [pendingPermissions, setPendingPermissions] = useState<ToolPermissionRequestEvent[]>([])
  const [permissionSubmitting, setPermissionSubmitting] = useState(false)
  // 采纳派单 & 沉淀 .lry/ 决议纪要 & 角色视角分工弹窗态
  const [handoffBubble, setHandoffBubble] = useState<CollabBubble | null>(null)
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [archiveFocusedBubble, setArchiveFocusedBubble] = useState<CollabBubble | null>(null)
  const [modalWorkspacePath, setModalWorkspacePath] = useState<string | null>(null)
  const [rolesModalOpen, setRolesModalOpen] = useState(false)
  const [liveRoleAssignments, setLiveRoleAssignments] = useState<Record<string, CollabRoleAssignment> | null>(null)
  // 每波次泳道独立 Git Worktree 沙箱实时表（合并 scene.shared_context.lane_worktrees 与 SSE worktree_ready）
  const [liveWaveWorktrees, setLiveWaveWorktrees] = useState<Record<string, WaveWorktreesManifest>>({})
  const [worktreeModalState, setWorktreeModalState] = useState<{ groupId: string; agentId?: string } | null>(null)

  const sceneWaveWorktrees = useMemo<Record<string, WaveWorktreesManifest>>(() => {
    const base: Record<string, WaveWorktreesManifest> = {}
    const raw = (scene?.shared_context as Record<string, unknown> | undefined)?.lane_worktrees
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [gid, wave] of Object.entries(raw as Record<string, any>)) {
        if (!wave || typeof wave !== 'object' || !wave.lanes || typeof wave.lanes !== 'object') continue
        base[gid] = {
          repo_root: String(wave.repo_root || ''),
          base_branch: typeof wave.base_branch === 'string' ? wave.base_branch : undefined,
          base_commit: typeof wave.base_commit === 'string' ? wave.base_commit : undefined,
          lanes: { ...wave.lanes },
        }
      }
    }
    for (const [gid, liveWave] of Object.entries(liveWaveWorktrees)) {
      const prev = base[gid]
      base[gid] = {
        repo_root: liveWave.repo_root || prev?.repo_root || '',
        base_branch: liveWave.base_branch || prev?.base_branch,
        base_commit: liveWave.base_commit || prev?.base_commit,
        lanes: {
          ...(prev?.lanes || {}),
          ...(liveWave.lanes || {}),
        },
      }
    }
    return base
  }, [liveWaveWorktrees, scene?.shared_context])

  const handleWorktreeStatusChanged = useCallback((
    groupId: string,
    agentId: string,
    status: 'active' | 'merged' | 'removed',
  ) => {
    setLiveWaveWorktrees((prev) => {
      const existing = prev[groupId] || sceneWaveWorktrees[groupId]
      if (!existing || !existing.lanes?.[agentId]) return prev
      return {
        ...prev,
        [groupId]: {
          ...existing,
          lanes: {
            ...existing.lanes,
            [agentId]: {
              ...existing.lanes[agentId],
              status,
            },
          },
        },
      }
    })
  }, [sceneWaveWorktrees])

  // 切到别的场景时丢弃上一场的流内状态，回落到新 scene 快照。
  // 挂 scene?.id 而非 sessionKey：流中 rekey（scene::xxx → 真实 session_id）
  // 并不换场景，不能把 live 状态洗掉。
  useEffect(() => {
    liveSceneRef.current = undefined
    setLiveScene(undefined)
    setLiveParticipants(null)
    setLiveRoleAssignments(null)
    setLiveWaveWorktrees({})
    setWorktreeModalState(null)
    setPendingPermissions([])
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
  const messageListRef = useRef<HTMLDivElement>(null)
  // 滚动锁定是 view-local 状态：用户切群时能在新群独立判断"是否被人为往上翻"，
  // 没必要持久化到 store。lastScrollTopRef 记录上一次 scrollTop，用滚动方向单调性
  // 区分"用户真往上翻"与"流式思考增高导致的 distanceFromBottom 瞬间变大"。
  const userScrolledUpRef = useRef(false)
  const lastScrollTopRef = useRef(0)
  const lastPinAtRef = useRef(0)
  const pointerActiveRef = useRef(false)
  const userScrollInputAtRef = useRef(0)

  const cfg = COLLAB_SCENE_CONFIGS[scene?.scene_type || 'free'] || COLLAB_SCENE_CONFIGS.free
  const scenePlaybook = useMemo(() => extractScenePlaybook(scene), [scene])
  const sceneRoleAssignments = useMemo(
    () => liveRoleAssignments ?? extractSceneRoleAssignments(scene),
    [liveRoleAssignments, scene],
  )
  const hasRoleAssignments = Object.keys(sceneRoleAssignments).length > 0
  const isGameScene = scene?.scene_type === 'game'
  const gameType = typeof scene?.shared_context?.game_type === 'string'
    ? scene.shared_context.game_type
    : 'undercover'
  const gameConfig = (
    scene?.shared_context?.game_config && typeof scene.shared_context.game_config === 'object'
      ? (scene.shared_context.game_config as Record<string, unknown>)
      : undefined
  )
  const canDismissSession = hasSession && Boolean(scene)
  const activeParticipants = liveParticipants ?? (scene?.participants || [])
  const participantsKey = activeParticipants.join(',')

  const effectiveSourceHandoff = useMemo(() => {
    if (storedSourceHandoff?.sessionId) return storedSourceHandoff
    const sc = scene?.shared_context
    if (sc && typeof sc === 'object' && typeof sc.source_session_id === 'string' && sc.source_session_id) {
      return {
        sessionId: sc.source_session_id,
        agentId: typeof sc.source_agent_id === 'string' ? sc.source_agent_id : undefined,
        sessionTitle: typeof sc.source_session_title === 'string' ? sc.source_session_title : undefined,
      }
    }
    return null
  }, [scene?.shared_context, storedSourceHandoff])

  // 加载全量可用模型目录：
  // 1) 优先读 custom_models_display，缺失时回落 custom_models；
  // 2) 后端冷启动/重载瞬断时自动短延迟重试一次，且在 backendOnline 恢复或点开选择器时按需重拉，
  //    避免 mount 那一次失败后永久卡在「暂无可用模型」。
  const refreshModelCatalog = useCallback(async () => {
    if (loadingModelsRef.current) return
    loadingModelsRef.current = true
    setLoadingModels(true)
    try {
      const data = await listModels()
      const list = Array.isArray(data?.custom_models_display) && data.custom_models_display.length > 0
        ? data.custom_models_display
        : Array.isArray(data?.custom_models)
          ? data.custom_models.map((item) => ({
              id: item.id,
              name: item.name || item.id,
              provider: item.provider,
              is_custom: true,
            }))
          : []
      setAvailableModels(list)
      setModelCatalogError(null)
    } catch (err: any) {
      setModelCatalogError(String(err?.message || '拉取模型列表失败'))
    } finally {
      loadingModelsRef.current = false
      setLoadingModels(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    const bootLoad = async () => {
      try {
        loadingModelsRef.current = true
        setLoadingModels(true)
        const data = await listModels()
        if (cancelled) return
        const list = Array.isArray(data?.custom_models_display) && data.custom_models_display.length > 0
          ? data.custom_models_display
          : Array.isArray(data?.custom_models)
            ? data.custom_models.map((item) => ({
                id: item.id,
                name: item.name || item.id,
                provider: item.provider,
                is_custom: true,
              }))
            : []
        setAvailableModels(list)
        setModelCatalogError(null)
      } catch (err: any) {
        if (cancelled) return
        setModelCatalogError(String(err?.message || '拉取模型列表失败'))
        // 后端启动/热重载竞态：1.5s 后自动静默补拉一次
        retryTimer = setTimeout(() => {
          if (!cancelled) void refreshModelCatalog()
        }, 1500)
      } finally {
        loadingModelsRef.current = false
        if (!cancelled) setLoadingModels(false)
      }
    }
    void bootLoad()
    const onCatalogChanged = () => {
      void refreshModelCatalog()
    }
    window.addEventListener(MODELS_CATALOG_CHANGED_EVENT, onCatalogChanged)
    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
      window.removeEventListener(MODELS_CATALOG_CHANGED_EVENT, onCatalogChanged)
    }
  }, [refreshModelCatalog])

  // 后端从离线恢复在线且目录仍为空时，自动重拉模型目录（仅在离线→在线切换时触发，不重复打 mount 请求）
  const prevBackendOnlineRef = useRef(backendOnline)
  useEffect(() => {
    const wasOffline = !prevBackendOnlineRef.current
    prevBackendOnlineRef.current = backendOnline
    if (wasOffline && backendOnline && availableModels.length === 0) {
      void refreshModelCatalog()
    }
  }, [backendOnline, availableModels.length, refreshModelCatalog])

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
  const activeTurn = liveScene?.currentTurn ?? scene?.current_turn ?? 0
  const sceneEnded = liveScene !== undefined && !liveScene.isActive
  const participantNames = activeParticipants.map((agentId) => (
    agents.find((agent) => agent.id === agentId)?.name || agentId
  ))
  const joinedNames = participantNames.join('、')
  const normalizedCustomTitle = (sessionTitle || '')
    .replace(/^场景：[^（]+（(.+)）$/, '$1')
    .trim()
  const hasDistinctCustomTitle = Boolean(
    normalizedCustomTitle
    && normalizedCustomTitle !== '新对话'
    && normalizedCustomTitle !== '新会话'
    && !isParticipantListTitle(normalizedCustomTitle, participantNames, activeParticipants),
  )
  const title = hasDistinctCustomTitle
    ? normalizedCustomTitle
    : (joinedNames || scene?.title || cfg.label)
  const turnText = sceneEnded
    ? COLLAB_UI_TEXT.sceneEndedLabel
    : `第 ${activeTurn + 1} 轮`
  // 顶栏右侧已有参与者头像墙（hover 可见人名），场景印章后统一只显示轮次，避免冗余
  const subtitle = turnText
  const followUpAgent = useMemo(
    () => (followUpAgentId ? agents.find((agent) => agent.id === followUpAgentId) ?? null : null),
    [agents, followUpAgentId],
  )
  const prevParallelGroupsRef = useRef<Map<string, { bubbles: CollabBubble[]; wavePrompt?: string }>>(new Map())

  // 把同 parallelGroupId 的所有气泡（含首轮并行角色气泡 + 后续列内用户追问与角色回复）
  // 聚合成同一个多泳道对比组：即便中途插入了 __system__ 报错/阶段通知气泡，
  // 也不会把同一个 parallelGroupId 撕裂成两个卡片组。
  // 最后一个非系统项若为并行组，标记为活跃未合流波次（可继续列内追问）。
  // 性能关键：对历史未变化的并行组复用上一帧的 bubbles 数组引用，避免 memo(CollabParallelDeck) 失效。
  const { renderItems, hasActiveParallelWave, activeParallelWave } = useMemo(() => {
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

    const prevGroups = prevParallelGroupsRef.current
    const nextGroups = new Map<string, { bubbles: CollabBubble[]; wavePrompt?: string }>()
    const out: RenderItem[] = []
    for (const item of rawOut) {
      if (item.kind === 'parallel') {
        const laneOwners = new Set(
          item.bubbles
            .map((entry) => (entry.agentId === '__user__' ? entry.laneAgentId : (entry.laneAgentId || entry.agentId)))
            .filter((id): id is string => Boolean(id)),
        )
        if (laneOwners.size >= 2 || item.bubbles.some((entry) => Boolean(entry.laneAgentId))) {
          const prev = prevGroups.get(item.groupId)
          const sameBubbles =
            prev !== undefined
            && prev.bubbles.length === item.bubbles.length
            && prev.bubbles.every((pb, idx) => pb === item.bubbles[idx])
          if (sameBubbles) {
            item.bubbles = prev.bubbles
          }
          nextGroups.set(item.groupId, { bubbles: item.bubbles, wavePrompt: item.wavePrompt })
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
    prevParallelGroupsRef.current = nextGroups

    let lastNonSystemIdx = -1
    for (let idx = out.length - 1; idx >= 0; idx -= 1) {
      const entry = out[idx]
      if (entry.kind === 'single' && entry.bubble.agentId === '__system__') continue
      lastNonSystemIdx = idx
      break
    }

    let activeWave = false
    let activeWaveInfo: { groupId: string; wavePrompt?: string } | null = null
    if (lastNonSystemIdx >= 0) {
      const lastItem = out[lastNonSystemIdx]
      if (lastItem.kind === 'parallel') {
        lastItem.isActiveWave = true
        activeWave = !sceneEnded
        if (activeWave) {
          activeWaveInfo = { groupId: lastItem.groupId, wavePrompt: lastItem.wavePrompt }
        }
      }
    }

    return { renderItems: out, hasActiveParallelWave: activeWave, activeParallelWave: activeWaveInfo }
  }, [bubbles, sceneEnded])

  const handleOpenWorktreeCompare = useCallback((gid: string, focusAid?: string) => {
    setWorktreeModalState({ groupId: gid, agentId: focusAid })
  }, [])

  // 议事厅尾窗渲染：长会话只挂载最近 30 项，支持按需展开更早记录，避免 200+ 气泡一次性撑爆 DOM
  const COLLAB_INITIAL_VISIBLE = 30
  const COLLAB_LOAD_STEP = 30
  const [collabVisibleCount, setCollabVisibleCount] = useState(COLLAB_INITIAL_VISIBLE)
  useEffect(() => {
    setCollabVisibleCount(COLLAB_INITIAL_VISIBLE)
  }, [sessionKey])
  const hiddenCollabItemCount = Math.max(0, renderItems.length - collabVisibleCount)
  const visibleRenderItems = useMemo(
    () => (hiddenCollabItemCount > 0 ? renderItems.slice(hiddenCollabItemCount) : renderItems),
    [renderItems, hiddenCollabItemCount],
  )

  // 为当前会话每位角色稳定分配一枚沉稳矿物色（优先按参与者顺序，确保与并行泳道同色连贯；
  // 历史会话若 scene 已散会无 participants，则按发言先后去重分配，保证相邻角色必不同色）
  const roleAccentMap = useMemo(() => {
    const map = new Map<string, string>()
    let idx = 0
    const assign = (aid?: string) => {
      if (!aid || aid === '__user__' || aid === '__system__' || map.has(aid)) return
      map.set(aid, `var(--collab-lane-${idx % 10})`)
      idx += 1
    }
    activeParticipants.forEach(assign)
    bubbles.forEach((b) => assign(b.agentId))
    return map
  }, [activeParticipants, bubbles])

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
    : COLLAB_UI_TEXT.freeInputPlaceholder
  const collabThemeStyle = useMemo<CSSProperties>(() => ({
    ['--collab-accent' as string]: cfg.color,
    ['--collab-accent-soft' as string]: `color-mix(in srgb, ${cfg.color} 9%, transparent)`,
    ['--collab-accent-soft-strong' as string]: `color-mix(in srgb, ${cfg.color} 6%, transparent)`,
    ['--collab-accent-border' as string]: `color-mix(in srgb, ${cfg.color} 26%, transparent)`,
    ['--collab-accent-border-soft' as string]: `color-mix(in srgb, ${cfg.color} 18%, transparent)`,
    ['--collab-accent-avatar-border' as string]: `color-mix(in srgb, ${cfg.color} 20%, transparent)`,
    ['--collab-stream-caret' as string]: 'var(--primary-color)',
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

  const handleTimelineWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    // 对齐单聊 ChatTimeline：用户滚轮向上即标记主动上滑，流式增高本身绝不误锁自动贴底
    if (event.deltaY < -5) {
      userScrolledUpRef.current = true
    }
  }, [])

  const handleTimelinePointerDown = useCallback(() => {
    pointerActiveRef.current = true
    userScrollInputAtRef.current = Date.now()
    if (typeof window !== 'undefined') {
      const release = () => {
        pointerActiveRef.current = false
        userScrollInputAtRef.current = Date.now()
      }
      window.addEventListener('pointerup', release, { once: true })
      window.addEventListener('pointercancel', release, { once: true })
      window.addEventListener('mouseup', release, { once: true })
    }
  }, [])

  const handleTimelineTouchStart = useCallback(() => {
    userScrollInputAtRef.current = Date.now()
  }, [])

  const handleTimelineKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
      userScrollInputAtRef.current = Date.now()
    }
  }, [])

  const syncScrollLock = useCallback(() => {
    const element = scrollRef.current
    if (!element) return
    const { scrollTop, scrollHeight, clientHeight } = element
    const now = Date.now()
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight
    const lastTop = lastScrollTopRef.current
    lastScrollTopRef.current = scrollTop

    if (distanceFromBottom <= 80) {
      userScrolledUpRef.current = false
      setShowScrollBottom(false)
      return
    }

    setShowScrollBottom(distanceFromBottom > 120)
    const userInitiatedScroll = pointerActiveRef.current || (now - userScrollInputAtRef.current < 400)
    if (!pointerActiveRef.current && now - lastPinAtRef.current < 80) {
      return
    }
    if (!userInitiatedScroll) {
      return
    }
    // 只有真实用户向上拖拽/键控滚动且离底较远时才锁定，杜绝工具折叠收缩导致的假上滑误锁
    if (scrollTop < lastTop - 2 && distanceFromBottom > 120) {
      userScrolledUpRef.current = true
    }
  }, [])

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const element = scrollRef.current
    if (!element) return
    lastPinAtRef.current = Date.now()
    if (behavior === 'auto') {
      element.scrollTop = element.scrollHeight
    } else {
      element.scrollTo({ top: element.scrollHeight, behavior })
    }
    lastScrollTopRef.current = element.scrollTop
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
        // 先同步写入 ref 与权威 key，再迁移 bucket 与资源，最后推进 React state，
        // 防止 rekeyBucket 引起的中间态重渲染把 activeSessionKeyRef 回写回 'scene::xxx'。
        const activeSceneId = sceneIdRef.current
        realSessionIdRef.current = event.session_id
        resolvedForSceneRef.current = { sceneId: activeSceneId, sessionId: event.session_id }
        if (currentKey !== event.session_id) {
          activeSessionKeyRef.current = event.session_id
          rekeyBucket(currentKey, event.session_id)
          rekeyResources(currentKey, event.session_id)
        }
        setHasSession(event.session_id, true)
        setResolvedSessionState({ sceneId: activeSceneId, sessionId: event.session_id })
      }
      return
    }

    if (event.type === 'parallel_start' || event.type === 'parallel_end') {
      return
    }

    if (event.type === 'worktree_ready') {
      if (event.parallel_group_id && event.lanes && typeof event.lanes === 'object') {
        const pgId = event.parallel_group_id
        setLiveWaveWorktrees((prev) => {
          const existing = prev[pgId]
          return {
            ...prev,
            [pgId]: {
              repo_root: event.repo_root || existing?.repo_root || '',
              base_branch: event.base_branch || existing?.base_branch,
              base_commit: event.base_commit || existing?.base_commit,
              lanes: {
                ...(existing?.lanes || {}),
                ...event.lanes,
              },
            },
          }
        })
      }
      return
    }

    if (event.type === 'worktree_error') {
      if (event.error) {
        appendSystemNoticeBubble(`⚠️ ${event.error}`)
      }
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
        chainUserToggled: false,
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

      // 散会：时间线插一条系统行
      if (!nextIsActive) {
        appendSystemNoticeBubble(COLLAB_UI_TEXT.sceneEndedMessage)
      }
      return
    }

    if (event.type === 'tool_permission_request' && event.approval_id) {
      const req: ToolPermissionRequestEvent = {
        type: 'tool_permission_request',
        approval_id: event.approval_id,
        session_id: event.session_id || realSessionIdRef.current || effectiveSessionId || '',
        agent_id: event.agent_id || '',
        tool_name: event.tool_name || event.name || '',
        trace_id: event.trace_id,
        title: event.title || '请求执行变更操作',
        detail: event.detail || '',
        kind: (event.kind as ToolPermissionRequestEvent['kind']) || 'other',
      }
      setPendingPermissions((prev) => (
        prev.some((item) => item.approval_id === req.approval_id) ? prev : [...prev, req]
      ))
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
    effectiveSessionId,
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
    permissionMode,
    blindReadOnlyGuard,
    worktreeSandbox,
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

  // 流结束时清理残余权限审批卡
  useEffect(() => {
    if (!isChatting && pendingPermissions.length > 0) {
      setPendingPermissions([])
    }
  }, [isChatting, pendingPermissions.length])

  const handlePermissionModeChange = useCallback((nextMode: ExecutionPermissionMode) => {
    setPermissionMode(activeSessionKeyRef.current, nextMode)
    saveStoredPermissionMode(nextMode)
  }, [setPermissionMode])

  const activePermissionRequest = useMemo(() => {
    if (pendingPermissions.length === 0) return null
    const sid = effectiveSessionId || realSessionIdRef.current
    if (!sid) return pendingPermissions[0]
    return pendingPermissions.find((item) => !item.session_id || item.session_id === sid) || pendingPermissions[0]
  }, [effectiveSessionId, pendingPermissions])

  const handlePermissionDecision = useCallback(async (decision: ToolPermissionDecision) => {
    const target = activePermissionRequest
    if (!target || permissionSubmitting) return
    const sid = target.session_id || realSessionIdRef.current || effectiveSessionId || ''
    if (!sid) return
    setPermissionSubmitting(true)
    try {
      await respondToolPermission({
        session_id: sid,
        approval_id: target.approval_id,
        decision,
      })
      setPendingPermissions((prev) => prev.filter((item) => item.approval_id !== target.approval_id))
      if (decision === 'allow_session') {
        handlePermissionModeChange('auto')
        setPendingPermissions((prev) => prev.filter((item) => item.session_id !== sid))
      }
    } catch (err: any) {
      addToast({
        type: 'info',
        title: '权限审批提交失败',
        desc: String(err?.message || err || '请重试或停止当前回合'),
        icon: '⚠️',
        urgency: 'medium',
        color: '#ef4444',
      })
    } finally {
      setPermissionSubmitting(false)
    }
  }, [activePermissionRequest, addToast, effectiveSessionId, handlePermissionModeChange, permissionSubmitting])

  // 消费「单聊一键拉上会评审」携带的待启动任务（自动填入草稿或立即开启首波评审）
  useEffect(() => {
    if (!pendingAutoLaunch || isChatting || loadingHistory || !scene?.id) return
    const task = pendingAutoLaunch
    setPendingAutoLaunch(sessionKey, null)
    if (task.autoSend) {
      // 发起并行盲答后把底部主框回落为依次轮答（合流态），与手动发盲答语义一致
      if (task.mode === 'parallel') {
        setCollabMode(sessionKey, 'sequential')
      }
      void sendWithText(task.prompt, { mode: task.mode })
    } else {
      setInput(task.prompt)
      setFocusSignal((prev) => prev + 1)
    }
  }, [isChatting, loadingHistory, pendingAutoLaunch, scene?.id, sendWithText, sessionKey, setCollabMode, setPendingAutoLaunch])

  // 打开派单或归档弹窗前拉取当前协作会话绑定的工作区路径
  const loadCurrentWorkspaceForModal = useCallback(async () => {
    const sid = realSessionIdRef.current || effectiveSessionId
    if (!sid) {
      setModalWorkspacePath(null)
      return
    }
    try {
      const res = await getSessionWorkspace(sid)
      setModalWorkspacePath(res.workspace_path || null)
    } catch {
      setModalWorkspacePath(null)
    }
  }, [effectiveSessionId])

  const handleOpenHandoffModal = useCallback((bubble: CollabBubble) => {
    setHandoffBubble(bubble)
    void loadCurrentWorkspaceForModal()
  }, [loadCurrentWorkspaceForModal])

  const handleOpenArchiveModal = useCallback((focused?: CollabBubble | null) => {
    setArchiveFocusedBubble(focused ?? null)
    setArchiveOpen(true)
    void loadCurrentWorkspaceForModal()
  }, [loadCurrentWorkspaceForModal])

  // 会中拉专家进场（支持为新入席角色直接补跑当前并行盲答泳道）
  const handleSummonParticipant = useCallback(async (agentId: string, backfillWave: boolean) => {
    if (!scene?.id || !agentId || isChatting || sceneEnded) return
    setSummoningAgentId(agentId)
    const agentName = agents.find((a) => a.id === agentId)?.name || agentId
    try {
      const res = await summonToScene(scene.id, agentId)
      const updatedScene = res.scene
      const nextParticipants = updatedScene?.participants || [...activeParticipants, agentId]
      setLiveParticipants(nextParticipants)
      if (updatedScene) {
        onSceneUpdated?.(updatedScene)
      }
      appendSystemNoticeBubble(`已邀请 ${agentName} 入席参与讨论`)

      if (backfillWave && activeParallelWave?.groupId && activeParallelWave.wavePrompt) {
        const parsed = parseUserMessageAttachments(activeParallelWave.wavePrompt)
        const attPaths = parsed.attachments.map((att) => att.path)
        void sendWithText(parsed.cleanedText, {
          mode: 'lane',
          speakers: [agentId],
          parallelGroupId: activeParallelWave.groupId,
          laneAgentId: agentId,
          attachments: attPaths.length > 0 ? attPaths : undefined,
          retryLane: true,
        })
      }
    } catch (err: any) {
      addToast({
        type: 'info',
        title: `邀请 ${agentName} 失败`,
        desc: String(err?.message || err || '未知错误'),
        icon: '⚠️',
        urgency: 'medium',
        color: '#ef4444',
      })
    } finally {
      setSummoningAgentId(null)
    }
  }, [
    activeParallelWave,
    activeParticipants,
    addToast,
    agents,
    appendSystemNoticeBubble,
    isChatting,
    onSceneUpdated,
    scene?.id,
    sceneEnded,
    sendWithText,
  ])

  // 会中更新各角色差异化分工视角
  const handleSaveRoleAssignments = useCallback(async (nextRoles: Record<string, CollabRoleAssignment>) => {
    if (!scene?.id) return
    const res = await updateSceneRoles(scene.id, nextRoles)
    setLiveRoleAssignments(nextRoles)
    if (res.scene) {
      onSceneUpdated?.(res.scene)
    }
    const assignedCount = Object.keys(nextRoles).length
    addToast({
      type: 'info',
      title: assignedCount > 0 ? '角色视角分工已更新' : '已清空本场角色分工',
      desc: assignedCount > 0 ? `已为 ${assignedCount} 位成员配置专属视角，下一轮发言即刻生效` : '各角色将恢复自由视角讨论',
      icon: '✓',
      urgency: 'low',
      color: '#2e6b53',
    })
  }, [addToast, onSceneUpdated, scene?.id])

  // 并行盲答一键收敛动作：单次以串行模式点名汇总 / 全员互评 / 结构化共识分歧矩阵，封口上方独立泳道
  const handleParallelSynthesize = useCallback((agentId: string) => {
    if (!agentId || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    setCollabMode(activeSessionKeyRef.current, 'sequential')
    const promptText = scenePlaybook.def?.synthesisPrompt || COLLAB_UI_TEXT.parallelSynthesisPrompt
    void sendWithText(promptText, {
      mode: 'sequential',
      speakers: [agentId],
    })
  }, [isChatting, sceneEnded, scenePlaybook.def?.synthesisPrompt, sendWithText, setCollabMode])

  const handleParallelCritique = useCallback((agentIds: string[]) => {
    if (agentIds.length === 0 || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    setCollabMode(activeSessionKeyRef.current, 'sequential')
    const promptText = scenePlaybook.def?.critiquePrompt || COLLAB_UI_TEXT.parallelCritiquePrompt
    void sendWithText(promptText, {
      mode: 'sequential',
      speakers: agentIds,
    })
  }, [isChatting, sceneEnded, scenePlaybook.def?.critiquePrompt, sendWithText, setCollabMode])

  const handleParallelMatrixConverge = useCallback((agentId: string) => {
    if (!agentId || isChatting || sceneEnded) return
    setFollowUpAgentId(null)
    setCollabMode(activeSessionKeyRef.current, 'sequential')
    const promptText = scenePlaybook.def?.matrixPrompt || DEFAULT_MATRIX_CONVERGENCE_PROMPT
    void sendWithText(promptText, {
      mode: 'sequential',
      speakers: [agentId],
    })
  }, [isChatting, sceneEnded, scenePlaybook.def?.matrixPrompt, sendWithText, setCollabMode])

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

    if (autonomousMode && !followUpAgentId) {
      if (!message) return
      const runParticipants = speakers.length > 0 ? speakers : activeParticipants
      if (runParticipants.length < 2) {
        addToast({
          type: 'info',
          title: '至少需要 2 位成员',
          desc: '请先拉入至少 2 位参与者再开启自主协作',
          icon: 'ⓘ',
          urgency: 'low',
          color: '#6b7280',
        })
        return
      }
      // 优先选择第一位柳如烟自有伙伴担任主理人（拥有原生派工、休眠等待与交付工具），外部智能体专注执行
      const preferredLeadId = runParticipants.find(
        (id) => agents.find((a) => a.id === id)?.runtime?.type !== 'acp',
      )
      if (!preferredLeadId) {
        addToast({
          type: 'info',
          title: '需要 1 位自有伙伴担任主理人',
          desc: '自主协作需至少 1 位柳如烟自有伙伴（如：如烟）负责统筹派工与验收交付，外部智能体负责专注执行',
          icon: 'ⓘ',
          urgency: 'medium',
          color: '#d97706',
        })
        return
      }
      const targetScope = autoScopeKey || activeSessionKeyRef.current
      setInput('')
      if (readyAttachments.length > 0) clearAttachments()
      setAutonomousMode(false)
      void startAutonomousRun(targetScope, {
        goal: message,
        scene_id: scene?.id || null,
        session_id: effectiveSessionId || null,
        participants: runParticipants,
        lead_id: preferredLeadId,
        clean_blind: cleanBlind,
        permission_mode: permissionMode,
      }).catch((err: unknown) => {
        addToast({
          type: 'info',
          title: '启动自主协作失败',
          desc: err instanceof Error ? err.message : String(err || '未知错误'),
          icon: '⚠️',
          urgency: 'medium',
          color: '#ef4444',
        })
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
    addToast,
    agents,
    attachmentsRef,
    autoScopeKey,
    autonomousMode,
    cleanBlind,
    clearAttachments,
    collabMode,
    effectiveSessionId,
    followUpAgentId,
    handleSend,
    hasUploadingRef,
    input,
    isChatting,
    permissionMode,
    scene?.id,
    sendWithText,
    setCollabMode,
    speakers,
    startAutonomousRun,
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

  // 同步当前消息视口精确高度给并行泳道定高舞台（--collab-viewport-h），
  // 写 CSS 变量而非 React state，窗口拖拽/底部托盘高度变化时零重渲染、零抖动。
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    const syncViewportHeight = () => {
      const h = Math.round(container.clientHeight)
      if (h > 0) {
        container.style.setProperty('--collab-viewport-h', `${h}px`)
      }
    }
    syncViewportHeight()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncViewportHeight)
    ro.observe(container)
    return () => ro.disconnect()
  }, [])

  // DOM reflow + ResizeObserver 贴底安全网（对齐单聊 Chat.tsx）：流式思考展开、
  // FastContextCard/工具卡动画撑开、markdown 表格异步排版导致高度增长时，只要用户未上滑即跟底。
  useEffect(() => {
    const container = scrollRef.current
    if (!container) return
    let rafId = 0

    const reflowPin = () => {
      rafId = 0
      if (userScrolledUpRef.current) return
      const distance = container.scrollHeight - container.clientHeight - container.scrollTop
      if (distance < 2) {
        lastScrollTopRef.current = container.scrollTop
        return
      }
      lastPinAtRef.current = Date.now()
      container.scrollTop = container.scrollHeight
      lastScrollTopRef.current = container.scrollTop
    }

    const schedulePin = () => {
      if (rafId) return
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(reflowPin)
      } else {
        reflowPin()
      }
    }

    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(schedulePin) : null
    observer?.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
    })
    const listEl = messageListRef.current
    const ro = typeof ResizeObserver !== 'undefined' && listEl ? new ResizeObserver(schedulePin) : null
    if (ro && listEl) ro.observe(listEl)
    return () => {
      observer?.disconnect()
      ro?.disconnect()
      if (rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
    }
  }, [sessionKey, bubbles.length > 0])

  // 切群时滚动锁重置（视图态 only，bucket 状态自己持久）
  useEffect(() => {
    userScrolledUpRef.current = false
    lastScrollTopRef.current = 0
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
    resolvedForSceneRef.current = { sceneId: scene?.id, sessionId: undefined }
    setResolvedSessionState({ sceneId: scene?.id, sessionId: undefined })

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
        ? { ...bubble, chainExpanded: !bubble.chainExpanded, chainUserToggled: true }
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
        sceneLabel={isGameScene ? (gameType === 'werewolf' ? '狼人杀' : gameType === 'undercover' ? '谁是卧底' : cfg.label) : (scenePlaybook.label || cfg.label)}
        title={title}
        subtitle={isGameScene ? '趣味游戏局' : subtitle}
        activeParticipants={activeParticipants}
        agents={agents}
        canSummonParticipant={!isGameScene && Boolean(scene?.id) && !sceneEnded && !isChatting}
        summoningAgentId={summoningAgentId}
        hasActiveParallelWave={hasActiveParallelWave}
        onSummonParticipant={(aid, backfill) => { void handleSummonParticipant(aid, backfill) }}
        canEditRoles={!isGameScene && Boolean(scene?.id) && !sceneEnded && !isChatting && activeParticipants.length > 0}
        hasRoleAssignments={hasRoleAssignments}
        onOpenRoles={!isGameScene ? () => setRolesModalOpen(true) : undefined}
        canArchiveDecision={!isGameScene && bubbles.some((b) => b.agentId !== '__system__' && !b.isStreaming && Boolean((b.content || '').trim()))}
        onOpenArchive={!isGameScene ? () => handleOpenArchiveModal(null) : undefined}
        canDismissSession={canDismissSession}
        dismissTitle={COLLAB_UI_TEXT.dismissTitle}
        closeTitle={COLLAB_UI_TEXT.closeTitle}
        onDismiss={handleDismiss}
        onClose={handleClose}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={onToggleSidebar}
      />

      {isGameScene ? (
        <Suspense fallback={null}>
          {gameType === 'werewolf' ? (
            <WerewolfGamePanel
              sceneId={scene?.id}
              sessionId={effectiveSessionId}
              participants={activeParticipants}
              agents={agents}
              initialConfig={gameConfig}
            />
          ) : (
            <UndercoverGamePanel
              sceneId={scene?.id}
              sessionId={effectiveSessionId}
              participants={activeParticipants}
              agents={agents}
              initialConfig={gameConfig}
            />
          )}
        </Suspense>
      ) : (
        <>
      {activeAutoRun && autoScopeKey && (
        <Suspense fallback={null}>
          <CollabAutonomousPanel
            run={activeAutoRun}
            expanded={showAutoWorkbench}
            agents={agents}
            memberLive={autoBucket?.memberLive || {}}
            memberTraces={autoBucket?.memberTraces || {}}
            permissionDialog={showAutoWorkbench && activePermissionRequest ? (
              <ToolPermissionCard
                request={activePermissionRequest}
                agentName={
                  activePermissionRequest.agent_id
                    ? (agents.find((a) => a.id === activePermissionRequest.agent_id)?.name || activePermissionRequest.agent_id)
                    : undefined
                }
                pendingCount={pendingPermissions.length}
                submitting={permissionSubmitting}
                onDecision={(decision) => { void handlePermissionDecision(decision) }}
              />
            ) : null}
            onToggleExpanded={(next) => setAutonomousExpanded(autoScopeKey, next)}
            onStartNewRun={() => {
              setAutonomousExpanded(autoScopeKey, false)
              setAutonomousMode(true)
              setFocusSignal((n) => n + 1)
            }}
            onLoadMemberTrace={handleLoadAutonomousMemberTrace}
            onPauseRun={() => pauseAutonomousRun(autoScopeKey)}
            onResumeRun={(opts) => resumeAutonomousRun(autoScopeKey, opts)}
            onStopRun={() => stopAutonomousRun(autoScopeKey)}
            onToggleMemberPause={(aid, paused) => toggleAutonomousMemberPause(autoScopeKey, aid, paused)}
            onSendInterjection={(text, targetId) => sendAutonomousInterjection(autoScopeKey, text, targetId)}
            onSubmitDecision={(ans, decId) => submitAutonomousDecision(autoScopeKey, ans, decId)}
            onMarkSeen={() => markAutonomousSeen(autoScopeKey)}
          />
        </Suspense>
      )}

      <div className="collab-timeline-wrapper" style={showAutoWorkbench ? { display: 'none' } : undefined}>
        <div
          ref={scrollRef}
          className="collab-messages-container"
          onWheel={handleTimelineWheel}
          onMouseDown={handleTimelinePointerDown}
          onPointerDown={handleTimelinePointerDown}
          onTouchStart={handleTimelineTouchStart}
          onKeyDown={handleTimelineKeyDown}
          onScroll={syncScrollLock}
        >
          {loadingHistory ? (
            <CollabEmptyState loading title={COLLAB_UI_TEXT.loadingHistory} />
          ) : bubbles.length === 0 ? (
            <CollabEmptyState
              title={COLLAB_UI_TEXT.emptySceneTitle}
              description={formatCollabEmptyDescription(participantNames)}
              tip={COLLAB_UI_TEXT.emptyTip}
            />
          ) : (
            <div ref={messageListRef} className="collab-message-list">
              {hiddenCollabItemCount > 0 && (
                <div className="chat-history-load-more-row">
                  <button
                    type="button"
                    className="chat-history-load-more-btn"
                    onClick={() => setCollabVisibleCount((c) => c + COLLAB_LOAD_STEP)}
                  >
                    <span>查看更早的议事记录 · 剩余 {hiddenCollabItemCount} 组</span>
                  </button>
                </div>
              )}
              {visibleRenderItems.map((item) => {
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
                      onLaneDispatchToChat={onHandoffToChat ? handleOpenHandoffModal : undefined}
                      availableModels={availableModels}
                      loadingModels={loadingModels}
                      modelCatalogError={modelCatalogError}
                      onRefreshModels={refreshModelCatalog}
                      agentModels={agentModels}
                      savingModelAgentId={savingModelAgentId}
                      onChangeAgentModel={handleChangeAgentModel}
                      askStatesByAskId={askStates}
                      onSubmitAskAnswer={handleSubmitAskAnswer}
                      onEditSave={handleEditSave}
                      onDelete={handleDeleteCollabMessage}
                      roleAssignments={sceneRoleAssignments}
                      waveWorktrees={sceneWaveWorktrees[item.groupId] || null}
                      onOpenWorktreeCompare={handleOpenWorktreeCompare}
                      onSynthesize={handleParallelSynthesize}
                      onCritique={handleParallelCritique}
                      onMatrixConverge={handleParallelMatrixConverge}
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
                    roleAccent={!isMe && !isSystem ? roleAccentMap.get(bubble.agentId) : undefined}
                    roleLabel={!isMe && !isSystem ? sceneRoleAssignments[bubble.agentId]?.role : undefined}
                    roleInstruction={!isMe && !isSystem ? sceneRoleAssignments[bubble.agentId]?.instruction : undefined}
                    copied={copiedBubbleId === bubble.id}
                    onCopy={handleCopyBubble}
                    onToggleChain={toggleBubbleChain}
                    onFollowUp={!isMe && !isSystem && !sceneEnded ? handleStartFollowUp : undefined}
                    onDispatchToChat={!isMe && !isSystem && onHandoffToChat ? handleOpenHandoffModal : undefined}
                    onArchiveDecision={!isMe && !isSystem ? handleOpenArchiveModal : undefined}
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

      {!showAutoWorkbench && (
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
          loadingModels={loadingModels}
          modelCatalogError={modelCatalogError}
          onRefreshModels={refreshModelCatalog}
          agentModels={agentModels}
          savingModelAgentId={savingModelAgentId}
          onChangeAgentModel={handleChangeAgentModel}
          speakers={speakers}
          collabMode={collabMode}
          autonomousMode={autonomousMode}
          onAutonomousModeChange={setAutonomousMode}
          cleanBlind={cleanBlind}
          onCleanBlindChange={(next) => setCleanBlind(activeSessionKeyRef.current, next)}
          permissionMode={permissionMode}
          onPermissionModeChange={handlePermissionModeChange}
          blindReadOnlyGuard={blindReadOnlyGuard}
          onBlindReadOnlyGuardChange={(next) => setBlindReadOnlyGuard(activeSessionKeyRef.current, next)}
          worktreeSandbox={worktreeSandbox}
          onWorktreeSandboxChange={(next) => setWorktreeSandbox(activeSessionKeyRef.current, next)}
          permissionDialog={activePermissionRequest ? (
            <ToolPermissionCard
              request={activePermissionRequest}
              agentName={
                activePermissionRequest.agent_id
                  ? (agents.find((a) => a.id === activePermissionRequest.agent_id)?.name || activePermissionRequest.agent_id)
                  : undefined
              }
              pendingCount={pendingPermissions.length}
              submitting={permissionSubmitting}
              onDecision={(decision) => { void handlePermissionDecision(decision) }}
            />
          ) : null}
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
      )}
        </>
      )}

      {/* 删除确认弹窗（useConfirmDialog 的节点必须渲染） */}
      {confirmDialog}

      {/* 采纳方案 → 一键派去单聊执行弹窗 */}
      {onHandoffToChat && Boolean(handoffBubble) && (
        <CouncilHandoffModal
          open={Boolean(handoffBubble)}
          onClose={() => setHandoffBubble(null)}
          agents={agents}
          councilTitle={title}
          adoptedAgentId={handoffBubble?.agentId || ''}
          adoptedAgentName={handoffBubble?.agentName || ''}
          adoptedContent={handoffBubble?.content || ''}
          workspacePath={modalWorkspacePath}
          sourceHandoff={effectiveSourceHandoff}
          onConfirm={onHandoffToChat}
        />
      )}

      {/* 会中查看/调整角色视角分工弹窗 */}
      {rolesModalOpen && (
        <CouncilRolesModal
          open={rolesModalOpen}
          onClose={() => setRolesModalOpen(false)}
          participants={activeParticipants}
          agents={agents}
          initialRoles={sceneRoleAssignments}
          onSave={handleSaveRoleAssignments}
        />
      )}

      {/* 每泳道独立 Git Worktree 沙箱 Diff / 单测横评 / 一键合并抽屉 */}
      {Boolean(worktreeModalState) && (
        <CouncilWorktreeModal
          open={Boolean(worktreeModalState)}
          onClose={() => setWorktreeModalState(null)}
          groupId={worktreeModalState?.groupId || ''}
          wave={worktreeModalState ? (sceneWaveWorktrees[worktreeModalState.groupId] || null) : null}
          initialAgentId={worktreeModalState?.agentId || null}
          agents={agents}
          sceneId={scene?.id}
          onWorktreeStatusChanged={handleWorktreeStatusChanged}
          onMergedSuccess={(summary) => {
            addToast({
              type: 'info',
              title: '沙箱分支已合并入主仓',
              desc: summary,
              icon: '✓',
              urgency: 'low',
              color: '#2e6b53',
            })
          }}
        />
      )}

      {/* 一键沉淀决议纪要到 .lry/ 弹窗 */}
      {archiveOpen && (
        <CouncilArchiveModal
          open={archiveOpen}
          onClose={() => {
            setArchiveOpen(false)
            setArchiveFocusedBubble(null)
          }}
          councilTitle={title}
          participantNames={participantNames}
          sessionId={effectiveSessionId}
          workspacePath={modalWorkspacePath}
          bubbles={bubbles}
          focusedBubble={archiveFocusedBubble}
          onSaved={(res) => {
            addToast({
              type: 'info',
              title: '决议纪要已沉淀到 .lry/',
              desc: res.relative_path || res.path,
              icon: '✓',
              urgency: 'low',
              color: '#2e6b53',
            })
          }}
        />
      )}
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

