import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent as ReactUIEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns,
  Cpu,
  FastForward,
  GitBranch,
  GitMerge,
  Loader2,
  Maximize2,
  MessageSquareDiff,
  Minimize2,
  Paperclip,
  Pin,
  RotateCcw,
  Rows,
  Sparkles,
  Table2,
  Wrench,
} from 'lucide-react'
import { syncTextareaAutoHeight } from '../utils/textareaAutoResize'
import {
  uploadChatFile,
  type Agent,
  type CollabRoleAssignment,
  type EditMessagePayload,
  type Model,
  type WaveWorktreesManifest,
} from '../api/chat'
import type { ActiveModelView } from '../api/providers'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import type { AskUserAnswer } from './AskUserQuestionCard'
import ChatAttachmentChips from './ChatAttachmentChips'
import { extractDraggedFiles, hasDraggedFiles } from './ChatInputComposer'
import { CollabSingleAgentModelPopover } from './CollabAgentModelSwitcher'
import { ProviderAvatar, type ProviderLike } from './ProviderAvatar'
import type { AskStatesByAskId } from './runtimeBlocks'
import CollabMessageItem, { type CollabBubble } from './CollabMessageItem'
import {
  formatCollabDuration,
  formatCollabModelShortName,
  summarizeCollabToolsGrouped,
} from './collabRuntime'
import { formatCollabLanePlaceholder } from './collabUiText'
import { useI18n } from '../i18n'
import type { ChatAttachment } from './useChatAttachments'
import { parseUserMessageAttachments } from './userAttachmentFooter'

const LANE_IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|tiff?|heic|heif)$/i
const LANE_VIDEO_RE = /\.(mp4|mov|avi|mkv|wmv|flv|m4v|mpeg|mpg)$/i
const LANE_AUDIO_RE = /\.(mp3|wav|m4a|ogg|flac|aac|opus|wma|aiff|mpga|amr|webm)$/i

function laneLooksLikeImage(file: File): boolean {
  if (file.type && /^image\//i.test(file.type)) return true
  return LANE_IMG_RE.test(file.name)
}

function laneLooksLikeVideo(file: File): boolean {
  if (file.type) {
    if (/^video\//i.test(file.type)) return true
    if (/^audio\//i.test(file.type)) return false
  }
  return LANE_VIDEO_RE.test(file.name)
}

function laneLooksLikeAudio(file: File): boolean {
  if (file.type && /^audio\//i.test(file.type)) return true
  if (file.type && /^video\//i.test(file.type)) return false
  return LANE_AUDIO_RE.test(file.name)
}

const PARALLEL_COL_ACCENTS = [
  'var(--collab-lane-0)', // 古铜金
  'var(--collab-lane-1)', // 靛青
  'var(--collab-lane-2)', // 松黛
  'var(--collab-lane-3)', // 烟紫
  'var(--collab-lane-4)', // 赭石
  'var(--collab-lane-5)', // 绛红
  'var(--collab-lane-6)', // 湖黛
  'var(--collab-lane-7)', // 墨蓝
  'var(--collab-lane-8)', // 檀褐
  'var(--collab-lane-9)', // 苔绿
]

const PARALLEL_COL_STYLES: CSSProperties[] = PARALLEL_COL_ACCENTS.map((accent) => ({
  ['--collab-accent' as string]: accent,
  ['--collab-accent-soft' as string]: `color-mix(in srgb, ${accent} 7%, transparent)`,
  ['--collab-accent-soft-strong' as string]: `color-mix(in srgb, ${accent} 5%, transparent)`,
  ['--collab-accent-border' as string]: `color-mix(in srgb, ${accent} 24%, transparent)`,
  ['--collab-accent-border-soft' as string]: `color-mix(in srgb, ${accent} 18%, transparent)`,
  ['--collab-stream-caret' as string]: accent,
}))

/** 达到该泳道数即自动切换「顶部导航条 + 横向看板滑轨 + 钉选对比」视图 */
const MANY_LANES_THRESHOLD = 4

interface ParallelLane {
  agentId: string
  agentName: string
  avatar: string
  avatarUrl?: string
  turns: CollabBubble[]
  agentTurnCount: number
  totalTools: number
  activeCallingLabel: string | null
  isStreaming: boolean
  model?: string
  durationMs?: number
  creditsUsed?: number
  hasError: boolean
  isEmptyReply: boolean
  latestAgentTextLen: number
  lastLaneUserPrompt?: string
  originalIndex: number
}

interface CollabParallelDeckProps {
  groupId: string
  bubbles: CollabBubble[]
  agents: Agent[]
  /** 开启本波并行盲答的原始用户提问文本（含附件 footer），用于首轮单列原地重试 */
  wavePrompt?: string
  /** 是否为当前尚未合流的活跃波次：true 显示各列轻量追问框与底部收敛条；false 封口为已合流只读对照记录 */
  isActiveWave: boolean
  isChatting: boolean
  sceneEnded: boolean
  copiedBubbleId: string | null
  onCopy: (bubble: CollabBubble) => void
  onToggleChain: (bubbleId: string) => void
  /** 在某一列泳道内直接发送独立追问（仅该角色可见，不污染其他列；支持附带图片/文件附件） */
  onLaneSend: (groupId: string, agentId: string, message: string, attachments?: string[]) => void
  /** 一键让某列 0 工具角色在自己的独立泳道内动手查证 */
  onLaneToolVerify: (groupId: string, agentId: string) => void
  /** 单列出错或空回时一键原地重试（保持盲隔离，不重复落盘首轮 user 消息） */
  onLaneRetry?: (groupId: string, agentId: string, retryText: string, attachments?: string[]) => void
  /** 角色调完工具但正文极短时一键基于已有工具结果续写完整结论 */
  onLaneContinueConclusion?: (groupId: string, agentId: string) => void
  /** 一键采纳某条泳道的方案并派去单聊执行 */
  onLaneDispatchToChat?: (bubble: CollabBubble) => void
  /** 可选模型目录与各角色当前生效模型，支持在泳道输入栏直接切换该角色大模型 */
  availableModels?: Model[]
  loadingModels?: boolean
  modelCatalogError?: string | null
  onRefreshModels?: () => void
  agentModels?: Record<string, ActiveModelView>
  savingModelAgentId?: string | null
  onChangeAgentModel?: (agentId: string, model: string, providerId: string) => void
  askStatesByAskId?: AskStatesByAskId
  onSubmitAskAnswer?: (
    askId: string,
    toolUseId: string | undefined,
    answers: AskUserAnswer[],
  ) => Promise<void> | void
  onEditSave?: (sessionMessageIndex: number, payload: EditMessagePayload) => Promise<void> | void
  onDelete?: (bubble: CollabBubble) => Promise<void> | void
  /** 每角色差异化分工视角映射（展示于泳道头部角色名旁） */
  roleAssignments?: Record<string, CollabRoleAssignment>
  /** 本波次每泳道独立 Git Worktree 沙箱清单（Step 3 沙箱并跑） */
  waveWorktrees?: WaveWorktreesManifest | null
  /** 打开 Diff / 单测横评 / 一键合并沙箱抽屉 */
  onOpenWorktreeCompare?: (groupId: string, focusAgentId?: string) => void
  onSynthesize: (agentId: string) => void
  onCritique: (agentIds: string[]) => void
  /** 一键结构化合流：按共识/分歧对比矩阵 + P0/P1/P2 优先级输出裁决 */
  onMatrixConverge?: (agentId: string) => void
  /** 议事厅会话 ID（透传给泳道消息用于解析 outputs 图片与共创画布卡片） */
  sessionId?: string | null
}

/**
 * 并行盲答多泳道独立支线卡片组。
 *
 * - 2～3 人：并列网格 + 正文区 max-height 列内独立滚动（短回答紧凑无留白，长回答不顶飞底部合流栏）；
 * - 4～10+ 人：顶部全员状态导航条 + 横向看板滑轨（固定舒适列宽不挤压文字）+ 钉选任意 2～3 人并列精比；
 * - 任意单列顶栏支持一键「聚焦放大」全宽精读全文，且保持独立泳道追问可用。
 */
function CollabParallelDeck({
  groupId,
  bubbles,
  agents,
  wavePrompt,
  isActiveWave,
  isChatting,
  sceneEnded,
  copiedBubbleId,
  onCopy,
  onToggleChain,
  onLaneSend,
  onLaneToolVerify,
  onLaneRetry,
  onLaneContinueConclusion,
  onLaneDispatchToChat,
  availableModels = [],
  loadingModels = false,
  modelCatalogError = null,
  onRefreshModels,
  agentModels,
  savingModelAgentId = null,
  onChangeAgentModel,
  askStatesByAskId,
  onSubmitAskAnswer,
  onEditSave,
  onDelete,
  roleAssignments,
  waveWorktrees,
  onOpenWorktreeCompare,
  onSynthesize,
  onCritique,
  onMatrixConverge,
  sessionId,
}: CollabParallelDeckProps) {
  const { locale, t } = useI18n()
  const [stacked, setStacked] = useState(false)
  const [focusedAgentId, setFocusedAgentId] = useState<string | null>(null)
  const [pinnedAgentIds, setPinnedAgentIds] = useState<string[]>([])
  const [comparePinnedOnly, setComparePinnedOnly] = useState(false)
  const [highlightedAgentId, setHighlightedAgentId] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [laneAttachments, setLaneAttachments] = useState<Record<string, ChatAttachment[]>>({})
  const [dragOverAgentId, setDragOverAgentId] = useState<string | null>(null)
  const [modelPickerState, setModelPickerState] = useState<{
    agentId: string
    agentName: string
    anchorEl: HTMLElement
  } | null>(null)

  const railRef = useRef<HTMLDivElement>(null)
  const colRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const laneTurnsRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const laneTurnsInnerRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const laneScrolledUpRefs = useRef<Record<string, boolean>>({})
  const laneLastScrollTopRefs = useRef<Record<string, number>>({})
  const laneLastPinAtRefs = useRef<Record<string, number>>({})
  const lanePointerActiveRefs = useRef<Record<string, boolean>>({})
  const laneUserScrollInputAtRefs = useRef<Record<string, number>>({})
  const laneWasStreamingRefs = useRef<Record<string, boolean>>({})
  const laneIsStreamingMapRef = useRef<Record<string, boolean>>({})
  const laneFinishGraceUntilRefs = useRef<Record<string, number>>({})
  const lanePinRafIdsRefs = useRef<Record<string, number>>({})
  const laneSettleTimersRefs = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const laneFileInputsRef = useRef<Record<string, HTMLInputElement | null>>({})
  const laneTextareasRef = useRef<Record<string, HTMLTextAreaElement | null>>({})
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingJumpAgentIdRef = useRef<string | null>(null)

  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    Object.values(lanePinRafIdsRefs.current).forEach((rafId) => {
      if (rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId)
      }
    })
    lanePinRafIdsRefs.current = {}
    Object.values(laneSettleTimersRefs.current).forEach((timerId) => {
      clearTimeout(timerId)
    })
    laneSettleTimersRefs.current = {}
    setLaneAttachments((prev) => {
      Object.values(prev).forEach((list) => {
        list.forEach((att) => {
          if (att.thumbUrl) {
            try { URL.revokeObjectURL(att.thumbUrl) } catch { /* ignore */ }
          }
        })
      })
      return prev
    })
  }, [])

  const lanes = useMemo<ParallelLane[]>(() => {
    const order: string[] = []
    const byAgent = new Map<string, ParallelLane>()

    for (const bubble of bubbles) {
      const ownerId = bubble.agentId === '__user__'
        ? (bubble.laneAgentId || '')
        : (bubble.laneAgentId || bubble.agentId)
      if (!ownerId || ownerId === '__system__') continue

      let lane = byAgent.get(ownerId)
      if (!lane) {
        const agentMeta = agents.find((a) => a.id === ownerId)
        lane = {
          agentId: ownerId,
          agentName: agentMeta?.name || (bubble.agentId !== '__user__' ? bubble.agentName : ownerId),
          avatar: agentMeta?.avatar ?? (bubble.agentId !== '__user__' ? bubble.avatar : ''),
          avatarUrl: agentMeta?.avatar_url ?? (bubble.agentId !== '__user__' ? bubble.avatarUrl : undefined),
          turns: [],
          agentTurnCount: 0,
          totalTools: 0,
          activeCallingLabel: null,
          isStreaming: false,
          hasError: false,
          isEmptyReply: false,
          latestAgentTextLen: 0,
          originalIndex: order.length,
        }
        order.push(ownerId)
        byAgent.set(ownerId, lane)
      }

      lane.turns.push(bubble)
      if (bubble.agentId === '__user__') {
        if (bubble.content) lane.lastLaneUserPrompt = bubble.content
      } else {
        lane.agentTurnCount += 1
        if (bubble.isStreaming) lane.isStreaming = true
        if (bubble.model) lane.model = bubble.model
        if (typeof bubble.durationMs === 'number') lane.durationMs = bubble.durationMs
        if (typeof bubble.creditsUsed === 'number') {
          lane.creditsUsed = Number(((lane.creditsUsed || 0) + bubble.creditsUsed).toFixed(4))
        }
        lane.hasError = Boolean(bubble.hasError)
        lane.isEmptyReply = Boolean(bubble.isEmptyReply)
        lane.latestAgentTextLen = (bubble.content || '').trim().length
        const summary = summarizeCollabToolsGrouped(bubble.segments, locale)
        lane.totalTools += summary.total
        if (summary.callingLabels.length > 0) {
          lane.activeCallingLabel = summary.callingLabels[0]
        }
      }
    }

    return order.map((id) => byAgent.get(id)!)
  }, [agents, bubbles, locale])

  // 若聚焦或钉选的角色已不存在，自动清理防 stale
  const activeFocusedId = focusedAgentId && lanes.some((l) => l.agentId === focusedAgentId)
    ? focusedAgentId
    : null
  const validPinnedIds = useMemo(
    () => pinnedAgentIds.filter((id) => lanes.some((l) => l.agentId === id)),
    [lanes, pinnedAgentIds],
  )
  const effectiveComparePinnedOnly = comparePinnedOnly && validPinnedIds.length > 0

  const totalLanes = lanes.length
  const isManyLanes = totalLanes >= MANY_LANES_THRESHOLD
  const streamingLanes = lanes.filter((l) => l.isStreaming).length
  const doneLanes = totalLanes - streamingLanes
  const allFinished = totalLanes > 0 && streamingLanes === 0
  const laneAgentIds = lanes.map((l) => l.agentId)
  const canInteractLanes = isActiveWave && !sceneEnded
  const canConverge = isActiveWave && allFinished && !isChatting && !sceneEnded && laneAgentIds.length >= 2

  // 计算当前展示的泳道列表：
  // 1) 聚焦模式：仅展示聚焦的那 1 条泳道（全宽无高度封顶）；
  // 2) 4+ 人模式：钉选的泳道自动浮到最左侧方便相邻比对；开启「仅对比已钉选」时只展示已钉选列。
  const displayedLanes = useMemo(() => {
    if (activeFocusedId) {
      return lanes.filter((l) => l.agentId === activeFocusedId)
    }
    if (!isManyLanes) return lanes
    if (validPinnedIds.length === 0) return lanes

    const pinnedSet = new Set(validPinnedIds)
    const pinned = validPinnedIds
      .map((id) => lanes.find((l) => l.agentId === id))
      .filter((l): l is ParallelLane => Boolean(l))
    if (effectiveComparePinnedOnly) return pinned
    const rest = lanes.filter((l) => !pinnedSet.has(l.agentId))
    return [...pinned, ...rest]
  }, [activeFocusedId, effectiveComparePinnedOnly, isManyLanes, lanes, validPinnedIds])

  const useHorizontalRail = !activeFocusedId
    && !stacked
    && isManyLanes
    && (!effectiveComparePinnedOnly || displayedLanes.length >= MANY_LANES_THRESHOLD)
  const colCount = Math.min(Math.max(displayedLanes.length, 1), 3)
  // 活跃并行波次（非聚焦、非纵向堆叠）锁定一屏等高分屏舞台：
  // 左右列底边严丝合缝对齐、头像顶栏与双行输入框始终可见、多列并发跑工具时外层窗口零跳动；
  // 一旦合流封口成为历史记录，自动释放为紧凑自适应高度。
  const isStageLocked = isActiveWave && !sceneEnded && !activeFocusedId && !stacked
  const hasLaneDock = !activeFocusedId && !stacked && isManyLanes
  const observedLaneIdsKey = isActiveWave
    ? lanes.map((l) => l.agentId).join(',')
    : lanes
        .filter((l) => l.isStreaming)
        .map((l) => l.agentId)
        .join(',')

  const pinLaneToBottom = useCallback((agentId: string) => {
    const el = laneTurnsRefs.current[agentId]
    if (!el || laneScrolledUpRefs.current[agentId]) return
    const distance = el.scrollHeight - el.clientHeight - el.scrollTop
    if (distance < 2) {
      // 工具/思考折叠收缩后 distance=0 时仍同步 lastScrollTop，防止旧高位残留触发假上滑误锁
      laneLastScrollTopRefs.current[agentId] = el.scrollTop
      return
    }
    laneLastPinAtRefs.current[agentId] = Date.now()
    el.scrollTop = el.scrollHeight
    laneLastScrollTopRefs.current[agentId] = el.scrollTop
  }, [])

  const schedulePinLane = useCallback((agentId: string) => {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const prevId = lanePinRafIdsRefs.current[agentId]
      if (prevId) {
        window.cancelAnimationFrame(prevId)
        delete lanePinRafIdsRefs.current[agentId]
      }
      let finishedSync = false
      const nextId = window.requestAnimationFrame(() => {
        finishedSync = true
        delete lanePinRafIdsRefs.current[agentId]
        pinLaneToBottom(agentId)
      })
      if (!finishedSync) {
        lanePinRafIdsRefs.current[agentId] = nextId
      }
    } else {
      pinLaneToBottom(agentId)
    }
  }, [pinLaneToBottom])

  const handleLaneTurnsWheel = useCallback((agentId: string, event: ReactWheelEvent<HTMLDivElement>) => {
    // 滚轮向上即只暂停本列的自动贴底，完全不影响其他并行列继续实时跟底
    if (event.deltaY < -5) {
      laneScrolledUpRefs.current[agentId] = true
    }
  }, [])

  const handleLaneTurnsPointerDown = useCallback((agentId: string) => {
    lanePointerActiveRefs.current[agentId] = true
    laneUserScrollInputAtRefs.current[agentId] = Date.now()
    if (typeof window !== 'undefined') {
      const release = () => {
        lanePointerActiveRefs.current[agentId] = false
        laneUserScrollInputAtRefs.current[agentId] = Date.now()
      }
      window.addEventListener('pointerup', release, { once: true })
      window.addEventListener('pointercancel', release, { once: true })
      window.addEventListener('mouseup', release, { once: true })
    }
  }, [])

  const handleLaneTurnsTouchStart = useCallback((agentId: string) => {
    laneUserScrollInputAtRefs.current[agentId] = Date.now()
  }, [])

  const handleLaneTurnsKeyDown = useCallback((agentId: string, event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
      laneUserScrollInputAtRefs.current[agentId] = Date.now()
    }
  }, [])

  const handleLaneTurnsScroll = useCallback((agentId: string, event: ReactUIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    const { scrollTop, scrollHeight, clientHeight } = el
    const now = Date.now()
    const distanceFromBottom = scrollHeight - scrollTop - clientHeight
    const lastTop = laneLastScrollTopRefs.current[agentId] ?? 0
    laneLastScrollTopRefs.current[agentId] = scrollTop

    if (distanceFromBottom <= 48) {
      laneScrolledUpRefs.current[agentId] = false
      return
    }
    // 只有存在真实用户滚动手势（拖拽滚动条/触控/键盘；滚轮已在 onWheel 即时标记）时，
    // 才允许 scrollTop 减小触发上滑锁；彻底杜绝工具组/思考块自动折叠收缩→再撑高导致的假上滑误锁。
    const pointerActive = Boolean(lanePointerActiveRefs.current[agentId])
    const userInitiatedScroll = pointerActive
      || (now - (laneUserScrollInputAtRefs.current[agentId] || 0) < 400)
    // 刚由程序贴底触发的异步 scroll 事件（80ms 内）不误判；但用户正按住拖拽滚动条时立即可锁。
    if (!pointerActive && now - (laneLastPinAtRefs.current[agentId] || 0) < 80) {
      return
    }
    if (!userInitiatedScroll) {
      return
    }
    if (scrollTop < lastTop - 2 && distanceFromBottom > 80) {
      laneScrolledUpRefs.current[agentId] = true
    }
  }, [])

  // 每条泳道独立的流式贴底：
  // 1) 每列持有独立 rAF，绝不因隔壁列的新增 chunk 取消本列的收尾贴底帧；
  // 2) 收尾后保留 450ms 排版稳定窗口 + 180ms 补底，兜住终段 Markdown / 提问卡 / 折叠回流。
  useEffect(() => {
    const now = Date.now()
    const nextStreamingMap: Record<string, boolean> = {}
    for (const lane of lanes) {
      nextStreamingMap[lane.agentId] = lane.isStreaming
      const wasStreaming = Boolean(laneWasStreamingRefs.current[lane.agentId])
      laneWasStreamingRefs.current[lane.agentId] = lane.isStreaming
      if (lane.isStreaming) {
        if (!wasStreaming) {
          laneScrolledUpRefs.current[lane.agentId] = false
        }
        schedulePinLane(lane.agentId)
      } else if (wasStreaming) {
        laneFinishGraceUntilRefs.current[lane.agentId] = now + 450
        schedulePinLane(lane.agentId)
        if (laneSettleTimersRefs.current[lane.agentId]) {
          clearTimeout(laneSettleTimersRefs.current[lane.agentId])
        }
        laneSettleTimersRefs.current[lane.agentId] = setTimeout(() => {
          delete laneSettleTimersRefs.current[lane.agentId]
          pinLaneToBottom(lane.agentId)
        }, 180)
      } else if ((laneFinishGraceUntilRefs.current[lane.agentId] || 0) > now) {
        schedulePinLane(lane.agentId)
      }
    }
    laneIsStreamingMapRef.current = nextStreamingMap
  }, [bubbles, lanes, isStageLocked, schedulePinLane, pinLaneToBottom])

  // 为活跃波次泳道挂 MutationObserver + ResizeObserver 双保险：
  // 捕捉文本新增、FastContextCard 展开动画、工具折叠收缩与收尾后 450ms 内的异步排版回流。
  useEffect(() => {
    if (!observedLaneIdsKey) return undefined
    const activeIds = observedLaneIdsKey.split(',').filter(Boolean)
    const cleanups: Array<() => void> = []

    for (const aid of activeIds) {
      const el = laneTurnsRefs.current[aid]
      if (!el) continue
      const innerEl = laneTurnsInnerRefs.current[aid]
      const onLaneMutate = () => {
        if (!laneScrolledUpRefs.current[aid]) {
          laneLastScrollTopRefs.current[aid] = el.scrollTop
        }
        const isLiveOrGrace = Boolean(laneIsStreamingMapRef.current[aid])
          || (laneFinishGraceUntilRefs.current[aid] || 0) > Date.now()
        if (isLiveOrGrace) {
          schedulePinLane(aid)
        }
      }
      const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(onLaneMutate) : null
      mo?.observe(el, { childList: true, subtree: true, characterData: true })
      const ro = typeof ResizeObserver !== 'undefined' && innerEl ? new ResizeObserver(onLaneMutate) : null
      if (ro && innerEl) ro.observe(innerEl)
      cleanups.push(() => {
        mo?.disconnect()
        ro?.disconnect()
      })
    }

    return () => {
      cleanups.forEach((fn) => fn())
    }
  }, [observedLaneIdsKey, isStageLocked, schedulePinLane])

  const syncLaneTextareaHeight = (el: HTMLTextAreaElement | null) => {
    syncTextareaAutoHeight(el, { maxHeight: 96, minHeight: 24 })
  }

  const handleDraftChange = (agentId: string, value: string, el?: HTMLTextAreaElement | null) => {
    setDrafts((prev) => ({ ...prev, [agentId]: value }))
    syncLaneTextareaHeight(el ?? laneTextareasRef.current[agentId] ?? null)
  }

  const handleChooseLaneFiles = async (agentId: string, files: FileList | File[] | null) => {
    if (!files || files.length === 0 || !canInteractLanes || isChatting) return
    const fileArray = Array.from(files)
    const placeholders: ChatAttachment[] = fileArray.map((f) => {
      const isImg = laneLooksLikeImage(f)
      const isVid = !isImg && laneLooksLikeVideo(f)
      const isAud = !isImg && !isVid && laneLooksLikeAudio(f)
      return {
        id: `latt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        name: f.name,
        size: f.size,
        mime: f.type || undefined,
        status: 'uploading' as const,
        isImage: isImg,
        isVideo: isVid,
        isAudio: isAud,
        thumbUrl: (isImg || isVid) ? URL.createObjectURL(f) : undefined,
      }
    })
    setLaneAttachments((prev) => ({
      ...prev,
      [agentId]: [...(prev[agentId] || []), ...placeholders],
    }))

    await Promise.all(fileArray.map(async (file, idx) => {
      const attId = placeholders[idx].id
      try {
        const result = await uploadChatFile(file)
        setLaneAttachments((prev) => ({
          ...prev,
          [agentId]: (prev[agentId] || []).map((a) => (
            a.id === attId ? { ...a, status: 'ok' as const, path: result.path } : a
          )),
        }))
      } catch (err: any) {
        const errorMsg = err?.message || String(err)
        setLaneAttachments((prev) => ({
          ...prev,
          [agentId]: (prev[agentId] || []).map((a) => (
            a.id === attId ? { ...a, status: 'failed' as const, error: errorMsg } : a
          )),
        }))
      }
    }))
  }

  const handleRemoveLaneAttachment = (agentId: string, attId: string) => {
    setLaneAttachments((prev) => {
      const list = prev[agentId] || []
      const target = list.find((a) => a.id === attId)
      if (target?.thumbUrl) {
        try { URL.revokeObjectURL(target.thumbUrl) } catch { /* ignore */ }
      }
      return {
        ...prev,
        [agentId]: list.filter((a) => a.id !== attId),
      }
    })
  }

  const clearLaneAttachments = (agentId: string) => {
    setLaneAttachments((prev) => {
      const list = prev[agentId] || []
      list.forEach((a) => {
        if (a.thumbUrl) {
          try { URL.revokeObjectURL(a.thumbUrl) } catch { /* ignore */ }
        }
      })
      if (!prev[agentId]) return prev
      const next = { ...prev }
      delete next[agentId]
      return next
    })
  }

  const handleSubmitLane = (agentId: string) => {
    if (!canInteractLanes || isChatting) return
    const text = (drafts[agentId] || '').trim()
    const currentAtts = laneAttachments[agentId] || []
    if (currentAtts.some((a) => a.status === 'uploading')) return
    const readyPaths = currentAtts
      .filter((a) => a.status === 'ok' && Boolean(a.path))
      .map((a) => a.path as string)
    if (!text && readyPaths.length === 0) return
    setDrafts((prev) => ({ ...prev, [agentId]: '' }))
    const ta = laneTextareasRef.current[agentId]
    if (ta) {
      ta.style.height = ''
      ta.style.overflowY = 'hidden'
    }
    // 用户在列内发出新追问时，主动解除该列上滑锁以追踪最新回复
    laneScrolledUpRefs.current[agentId] = false
    if (currentAtts.length > 0) clearLaneAttachments(agentId)
    onLaneSend(groupId, agentId, text, readyPaths.length > 0 ? readyPaths : undefined)
  }

  const handleLaneKeyDown = (agentId: string, event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      handleSubmitLane(agentId)
    }
  }

  const handleLanePaste = (agentId: string, event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!canInteractLanes || isChatting) return
    const items = event.clipboardData?.items
    if (!items || items.length === 0) return
    const files: File[] = []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (item.kind === 'file') {
        const f = item.getAsFile()
        if (f) files.push(f)
      }
    }
    if (files.length === 0) return
    event.preventDefault()
    void handleChooseLaneFiles(agentId, files)
  }

  const handleLaneDragOver = (agentId: string, event: ReactDragEvent<HTMLDivElement>) => {
    if (!canInteractLanes || isChatting || !hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    if (dragOverAgentId !== agentId) setDragOverAgentId(agentId)
  }

  const handleLaneDragLeave = (agentId: string, event: ReactDragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null
    if (related && event.currentTarget.contains(related)) return
    if (dragOverAgentId === agentId) setDragOverAgentId(null)
  }

  const handleLaneDrop = (agentId: string, event: ReactDragEvent<HTMLDivElement>) => {
    setDragOverAgentId(null)
    if (!canInteractLanes || isChatting || !hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    const files = extractDraggedFiles(event.dataTransfer)
    if (files.length > 0) {
      void handleChooseLaneFiles(agentId, files)
    }
  }

  const handleTogglePin = (agentId: string) => {
    setPinnedAgentIds((prev) => {
      if (prev.includes(agentId)) {
        const next = prev.filter((id) => id !== agentId)
        if (next.length === 0) setComparePinnedOnly(false)
        return next
      }
      return [...prev, agentId]
    })
  }

  const scrollRailToAgent = (agentId: string): boolean => {
    const target = colRefs.current[agentId]
    const rail = railRef.current
    if (!target || !rail || !useHorizontalRail) return false
    // 仅横向平滑滑动轨道把目标列居中，不触发外层聊天容器纵向跳动，避免把顶部导航条顶出视野
    const railRect = rail.getBoundingClientRect()
    const targetRect = target.getBoundingClientRect()
    const deltaLeft = targetRect.left - railRect.left - (rail.clientWidth - targetRect.width) / 2
    const rawNextScrollLeft = Math.max(0, rail.scrollLeft + deltaLeft)
    const maxScrollLeft = rail.scrollWidth > rail.clientWidth
      ? rail.scrollWidth - rail.clientWidth
      : null
    const nextScrollLeft = maxScrollLeft !== null
      ? Math.min(maxScrollLeft, rawNextScrollLeft)
      : rawNextScrollLeft
    if (typeof rail.scrollTo === 'function') {
      rail.scrollTo({ left: nextScrollLeft, behavior: 'smooth' })
    } else {
      rail.scrollLeft = nextScrollLeft
    }
    return true
  }

  useEffect(() => {
    const pendingId = pendingJumpAgentIdRef.current
    if (!pendingId || !useHorizontalRail) return
    if (scrollRailToAgent(pendingId)) {
      pendingJumpAgentIdRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveComparePinnedOnly, useHorizontalRail, displayedLanes])

  const handleJumpToLane = (agentId: string) => {
    if (activeFocusedId) {
      setFocusedAgentId(agentId)
      return
    }
    const exitingPinnedCompare = effectiveComparePinnedOnly && !validPinnedIds.includes(agentId)
    if (exitingPinnedCompare) {
      setComparePinnedOnly(false)
    }
    setHighlightedAgentId(agentId)
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedAgentId(null)
    }, 1200)

    if (exitingPinnedCompare || !scrollRailToAgent(agentId)) {
      pendingJumpAgentIdRef.current = exitingPinnedCompare ? agentId : null
    } else {
      pendingJumpAgentIdRef.current = null
    }
  }

  const handlePanRail = (direction: -1 | 1) => {
    const el = railRef.current
    if (!el || typeof el.scrollBy !== 'function') return
    el.scrollBy({ left: direction * 380, behavior: 'smooth' })
  }

  const layoutModeAttr = activeFocusedId
    ? 'focused'
    : stacked
    ? 'stacked'
    : useHorizontalRail
    ? 'rail'
    : 'grid'

  return (
    <section
      className={`collab-parallel-deck${stacked ? ' is-stacked' : ''}${isActiveWave ? ' is-active-wave' : ' is-merged-wave'}${activeFocusedId ? ' is-focused-mode' : ''}${isStageLocked ? ' is-stage-locked' : ''}${hasLaneDock ? ' has-dock' : ''}`}
      data-parallel-group={groupId}
      data-wave-state={isActiveWave ? 'active' : 'merged'}
      data-stage-locked={isStageLocked ? 'true' : 'false'}
      data-layout-mode={layoutModeAttr}
      aria-label={t('collab.parallel.sectionAria', { count: totalLanes })}
    >
      <header className="collab-parallel-header">
        <div className="collab-parallel-header-left">
          <span className="collab-parallel-eyebrow">
            <span
              className={`collab-parallel-dot${!allFinished ? ' is-live' : !isActiveWave ? ' is-merged' : ''}`}
              aria-hidden
            />
            <span className="collab-parallel-eyebrow-title">{t('collab.parallel.eyebrow')}</span>
          </span>
          <span className="collab-parallel-sep" aria-hidden>·</span>
          <span className="collab-parallel-meta">
            {t('collab.parallel.lanesCount', { count: totalLanes })}
          </span>
          {!allFinished ? (
            <span className="collab-parallel-status is-live">
              {streamingLanes === 1 && lanes.some((l) => l.agentTurnCount > 1 && l.isStreaming)
                ? t('collab.parallel.laneFollowUpRunning')
                : t('collab.parallel.answeringProgress', { done: doneLanes, total: totalLanes })}
            </span>
          ) : !isActiveWave ? (
            <span className="collab-parallel-status is-merged">
              <CheckCircle2 size={11} />
              <span>{t('collab.parallel.merged')}</span>
            </span>
          ) : null}
        </div>

        <div className="collab-parallel-header-right">
          {activeFocusedId ? (
            <button
              type="button"
              className="collab-parallel-layout-btn is-back"
              onClick={() => setFocusedAgentId(null)}
              title={t('collab.parallel.backAllLanesTitle')}
            >
              <ArrowLeft size={12.5} />
              <span>{t('collab.parallel.backAllLanes', { count: totalLanes })}</span>
            </button>
          ) : (
            <button
              type="button"
              className="collab-parallel-layout-btn"
              onClick={() => setStacked((prev) => !prev)}
              title={stacked ? t('collab.parallel.switchToGrid') : t('collab.parallel.switchToStacked')}
              aria-label={stacked ? t('collab.parallel.switchToGrid') : t('collab.parallel.switchToStacked')}
            >
              {stacked ? <Columns size={12.5} /> : <Rows size={12.5} />}
              <span>{stacked ? t('collab.parallel.viewGrid') : t('collab.parallel.viewStacked')}</span>
            </button>
          )}
        </div>
      </header>

      {/* ── 聚焦模式顶部快捷切换条（全宽阅读时一键切到其他角色） ── */}
      {activeFocusedId && totalLanes >= 2 && (
        <div className="collab-lane-dock is-focus-bar" role="tablist" aria-label={t('collab.parallel.focusTabAria')}>
          <div className="collab-lane-dock-list">
            {lanes.map((lane) => {
              const isSelected = lane.agentId === activeFocusedId
              const avatarEntity = { avatar: lane.avatar, avatar_url: lane.avatarUrl }
              return (
                <button
                  key={lane.agentId}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`collab-dock-chip${isSelected ? ' is-selected' : ''}`}
                  onClick={() => setFocusedAgentId(lane.agentId)}
                >
                  <span className="collab-dock-avatar">
                    <AgentAvatar
                      name={lane.agentName}
                      src={getAvatarSrc(avatarEntity)}
                      avatar={getAvatarFallback(avatarEntity, lane.avatar || '')}
                      fallbackAvatar="AI"
                      imageClassName="collab-avatar-img"
                      plainClassName="collab-avatar-fallback"
                    />
                  </span>
                  <span className="collab-dock-name">{lane.agentName}</span>
                  {lane.isStreaming ? (
                    <span className="collab-dock-dot is-live" aria-hidden />
                  ) : lane.totalTools > 0 ? (
                    <span className="collab-dock-tools">{lane.totalTools}</span>
                  ) : null}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* ── 4+ 人泳道导航与钉选对比栏 ── */}
      {!activeFocusedId && !stacked && isManyLanes && (
        <div className="collab-lane-dock" role="navigation" aria-label={t('collab.parallel.dockNavAria')}>
          <div className="collab-lane-dock-list">
            {lanes.map((lane) => {
              const isPinned = validPinnedIds.includes(lane.agentId)
              const avatarEntity = { avatar: lane.avatar, avatar_url: lane.avatarUrl }
              const dockModelShort = formatCollabModelShortName(lane.model)
              const dockDuration = formatCollabDuration(lane.durationMs)
              const dockTitleParts = [t('collab.parallel.dockJumpTitle', { name: lane.agentName })]
              if (dockModelShort) dockTitleParts.push(dockModelShort)
              if (dockDuration) dockTitleParts.push(dockDuration)
              if (lane.hasError) dockTitleParts.push(t('collab.parallel.dockErrorHint'))
              else if (lane.isEmptyReply) dockTitleParts.push(t('collab.parallel.dockEmptyHint'))
              return (
                <div
                  key={lane.agentId}
                  className={`collab-dock-chip-wrap${isPinned ? ' is-pinned' : ''}${lane.hasError || lane.isEmptyReply ? ' is-issue' : ''}`}
                >
                  <button
                    type="button"
                    className="collab-dock-chip"
                    onClick={() => handleJumpToLane(lane.agentId)}
                    title={dockTitleParts.join(' · ')}
                  >
                    <span className="collab-dock-avatar">
                      <AgentAvatar
                        name={lane.agentName}
                        src={getAvatarSrc(avatarEntity)}
                        avatar={getAvatarFallback(avatarEntity, lane.avatar || '')}
                        fallbackAvatar="AI"
                        imageClassName="collab-avatar-img"
                        plainClassName="collab-avatar-fallback"
                      />
                    </span>
                    <span className="collab-dock-name">{lane.agentName}</span>
                    {lane.isStreaming ? (
                      <span className="collab-dock-dot is-live" aria-hidden />
                    ) : lane.hasError || lane.isEmptyReply ? (
                      <span className="collab-dock-dot is-error" aria-hidden />
                    ) : (
                      <span className="collab-dock-dot is-done" aria-hidden />
                    )}
                    {lane.totalTools > 0 && (
                      <span className="collab-dock-tools" title={t('collab.parallel.dockToolsTitle', { count: lane.totalTools })}>
                        {lane.totalTools}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`collab-dock-pin-btn${isPinned ? ' is-active' : ''}`}
                    onClick={() => handleTogglePin(lane.agentId)}
                    aria-pressed={isPinned}
                    title={isPinned
                      ? t('collab.parallel.unpinAgent', { name: lane.agentName })
                      : t('collab.parallel.pinAgentTitle', { name: lane.agentName })}
                    aria-label={isPinned
                      ? t('collab.parallel.unpinAgent', { name: lane.agentName })
                      : t('collab.parallel.pinAgentAria', { name: lane.agentName })}
                  >
                    <Pin size={10.5} />
                  </button>
                </div>
              )
            })}
          </div>

          <div className="collab-lane-dock-controls">
            {validPinnedIds.length > 0 && (
              <button
                type="button"
                className={`collab-dock-filter-btn${effectiveComparePinnedOnly ? ' is-active' : ''}`}
                onClick={() => setComparePinnedOnly((prev) => !prev)}
                title={effectiveComparePinnedOnly ? t('collab.parallel.showAllTitle') : t('collab.parallel.comparePinnedTitle')}
              >
                {effectiveComparePinnedOnly
                  ? t('collab.parallel.showAllLanes', { count: totalLanes })
                  : t('collab.parallel.comparePinnedOnly', { count: validPinnedIds.length })}
              </button>
            )}
            {useHorizontalRail && (
              <div className="collab-rail-pan-group">
                <button
                  type="button"
                  className="collab-rail-pan-btn"
                  onClick={() => handlePanRail(-1)}
                  title={t('collab.parallel.panLeft')}
                  aria-label={t('collab.parallel.panLeft')}
                >
                  <ChevronLeft size={13.5} />
                </button>
                <button
                  type="button"
                  className="collab-rail-pan-btn"
                  onClick={() => handlePanRail(1)}
                  title={t('collab.parallel.panRight')}
                  aria-label={t('collab.parallel.panRight')}
                >
                  <ChevronRight size={13.5} />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <div
        ref={railRef}
        className={
          useHorizontalRail
            ? 'collab-parallel-rail'
            : `collab-parallel-grid${stacked ? ' is-stacked' : ''}${activeFocusedId ? ' is-focused' : ''}`
        }
        data-cols={activeFocusedId ? 1 : colCount}
      >
        {displayedLanes.map((lane) => {
          const draft = drafts[lane.agentId] || ''
          const avatarEntity = { avatar: lane.avatar, avatar_url: lane.avatarUrl }
          const isFocused = activeFocusedId === lane.agentId
          const isPinned = validPinnedIds.includes(lane.agentId)
          const isHighlighted = highlightedAgentId === lane.agentId
          const hasLaneIssue = !lane.isStreaming && (lane.hasError || lane.isEmptyReply)
          const retrySourceText = lane.lastLaneUserPrompt || wavePrompt || ''
          const showRetryBar = canInteractLanes
            && hasLaneIssue
            && Boolean(onLaneRetry)
            && Boolean(retrySourceText.trim())
          const showVerifyChip = canInteractLanes
            && !hasLaneIssue
            && lane.totalTools === 0
            && !lane.isStreaming
            && !isChatting
          const showContinueChip = canInteractLanes
            && !hasLaneIssue
            && lane.totalTools > 0
            && lane.latestAgentTextLen > 0
            && lane.latestAgentTextLen < 100
            && !lane.isStreaming
            && !isChatting
            && Boolean(onLaneContinueConclusion)
          const configuredModel = agentModels?.[lane.agentId]?.model
          const configuredProvider = agentModels?.[lane.agentId]?.provider_id
          const displayModelFull = configuredModel || lane.model
          const modelShort = formatCollabModelShortName(displayModelFull)
          const matchedCatalogModel = displayModelFull
            ? availableModels.find((m) => (
                m.id === displayModelFull
                && (!configuredProvider || m.provider === configuredProvider)
              )) || availableModels.find((m) => m.id === displayModelFull)
            : undefined
          const laneProviderLike: ProviderLike | null = (matchedCatalogModel?.provider || configuredProvider)
            ? {
                id: matchedCatalogModel?.provider || configuredProvider || '',
                name: matchedCatalogModel?.provider_name || '',
                transport: matchedCatalogModel?.transport || undefined,
              }
            : null
          const durationLabel = formatCollabDuration(lane.durationMs)
          const canSwitchModel = Boolean(onChangeAgentModel) && !isChatting && !sceneEnded
          const currentLaneAtts = laneAttachments[lane.agentId] || []
          const laneHasUploading = currentLaneAtts.some((a) => a.status === 'uploading')
          const laneReadyAttCount = currentLaneAtts.filter((a) => a.status === 'ok' && Boolean(a.path)).length
          const canSendLane = !isChatting && !laneHasUploading && (Boolean(draft.trim()) || laneReadyAttCount > 0)
          const capHeight = !isFocused && !stacked

          const handleTriggerLaneRetry = () => {
            if (!onLaneRetry || isChatting || !retrySourceText.trim()) return
            const parsed = parseUserMessageAttachments(retrySourceText)
            const attPaths = parsed.attachments.map((att) => att.path)
            onLaneRetry(
              groupId,
              lane.agentId,
              parsed.cleanedText,
              attPaths.length > 0 ? attPaths : undefined,
            )
          }

          return (
            <div
              key={lane.agentId}
              ref={(node) => {
                colRefs.current[lane.agentId] = node
              }}
              className={`collab-parallel-col${useHorizontalRail ? ' is-rail-col' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
              data-lane-agent={lane.agentId}
              style={PARALLEL_COL_STYLES[lane.originalIndex % PARALLEL_COL_STYLES.length]}
            >
              <div className={`collab-lane-card${isFocused ? ' is-focused' : ''}${hasLaneIssue ? ' has-issue' : ''}`}>
                <div className="collab-lane-header">
                  {/* 第一行：头像 + 完整角色名（独占整行宽，不再被工具胶囊挤成单字） + 右侧轻量操作 */}
                  <div className="collab-lane-header-top">
                    <div className="collab-compact-identity">
                      <span className="collab-compact-avatar">
                        <AgentAvatar
                          name={lane.agentName}
                          src={getAvatarSrc(avatarEntity)}
                          avatar={getAvatarFallback(avatarEntity, lane.avatar || '')}
                          fallbackAvatar="AI"
                          imageClassName="collab-avatar-img"
                          plainClassName="collab-avatar-fallback"
                        />
                      </span>
                      <span className="collab-compact-name" title={lane.agentName}>
                        {lane.agentName}
                      </span>
                      {roleAssignments?.[lane.agentId]?.role && (
                        <span
                          className="collab-lane-role-seal"
                          title={roleAssignments[lane.agentId].instruction || roleAssignments[lane.agentId].role}
                        >
                          {roleAssignments[lane.agentId].role}
                        </span>
                      )}
                      {waveWorktrees?.lanes?.[lane.agentId] && (() => {
                        const wt = waveWorktrees.lanes[lane.agentId]
                        const st = wt.status || 'active'
                        const label = st === 'merged'
                          ? t('collab.parallel.wtMerged')
                          : st === 'removed'
                          ? t('collab.parallel.wtRemoved')
                          : t('collab.parallel.wtActive')
                        return (
                          <button
                            type="button"
                            className={`collab-lane-wt-chip is-${st}`}
                            onClick={() => onOpenWorktreeCompare?.(groupId, lane.agentId)}
                            title={t('collab.parallel.wtChipTitle', { branch: wt.branch, path: wt.worktree_path })}
                          >
                            <GitBranch size={10} />
                            <span>{label}</span>
                          </button>
                        )
                      })()}
                      {isManyLanes && isPinned && !isFocused && (
                        <span className="collab-lane-pin-tag" title={t('collab.parallel.pinnedTagTitle')}>
                          <Pin size={10} />
                        </span>
                      )}
                    </div>

                    <div className="collab-compact-header-right">
                      {lane.isStreaming && !lane.activeCallingLabel && (
                        <Loader2 size={12} className="animate-spin collab-stream-loader" />
                      )}
                      {!lane.isStreaming && !hasLaneIssue && onLaneDispatchToChat && (() => {
                        const latestAgentBubble = [...lane.turns].reverse().find(
                          (turn) => turn.agentId !== '__user__' && Boolean((turn.content || '').trim()),
                        )
                        if (!latestAgentBubble) return null
                        return (
                          <button
                            type="button"
                            className="collab-lane-focus-btn collab-lane-handoff-btn"
                            disabled={isChatting}
                            onClick={() => onLaneDispatchToChat(latestAgentBubble)}
                            title={t('collab.parallel.dispatchTitle', { name: lane.agentName })}
                            aria-label={t('collab.parallel.dispatchAria', { name: lane.agentName })}
                          >
                            <ArrowUpRight size={12.5} />
                          </button>
                        )
                      })()}
                      <button
                        type="button"
                        className={`collab-lane-focus-btn${isFocused ? ' is-active' : ''}`}
                        onClick={() => setFocusedAgentId(isFocused ? null : lane.agentId)}
                        title={isFocused
                          ? t('collab.parallel.exitFocusTitle')
                          : t('collab.parallel.focusTitle', { name: lane.agentName })}
                        aria-label={isFocused
                          ? t('collab.parallel.exitFocusAria')
                          : t('collab.parallel.focusAria', { name: lane.agentName })}
                      >
                        {isFocused ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
                      </button>
                    </div>
                  </div>

                  {/* 第二行：无框静谧元信息流（模型标识 · 轮次 · 工具次数 · 耗时）；交互式切模型已下沉至底部输入栏 */}
                  {(modelShort
                    || lane.agentTurnCount > 1
                    || (lane.isStreaming && Boolean(lane.activeCallingLabel))
                    || (!lane.isStreaming && lane.totalTools > 0)
                    || (!lane.isStreaming && Boolean(durationLabel))) && (
                    <div className="collab-lane-submeta">
                      {modelShort && (
                        <span
                          className="collab-lane-model-chip"
                          title={
                            lane.creditsUsed !== undefined
                              ? t('collab.message.modelCreditsTitle', { model: displayModelFull || '', credits: lane.creditsUsed })
                              : displayModelFull
                          }
                        >
                          {modelShort}
                        </span>
                      )}

                      {lane.agentTurnCount > 1 && (
                        <span className="collab-lane-turn-badge">
                          {t('collab.parallel.turnsBadge', { count: lane.agentTurnCount })}
                        </span>
                      )}

                      {lane.isStreaming && lane.activeCallingLabel ? (
                        <span className="collab-live-tool-pill">
                          <span className="collab-live-dot" aria-hidden />
                          <span>{t('collab.message.callingToolPill', { label: lane.activeCallingLabel })}</span>
                        </span>
                      ) : !lane.isStreaming && lane.totalTools > 0 ? (
                        <span className="collab-lane-meta-item">
                          {t('collab.message.calledToolsCount', { count: lane.totalTools })}
                        </span>
                      ) : null}

                      {!lane.isStreaming && durationLabel && (
                        <span className="collab-lane-duration" title={t('collab.parallel.durationTitle')}>
                          {durationLabel}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div
                  ref={(node) => {
                    laneTurnsRefs.current[lane.agentId] = node
                  }}
                  className={`collab-lane-turns${capHeight ? ' is-capped' : ''}${isStageLocked ? ' is-stage-scroll' : ''}`}
                  onWheel={(event) => handleLaneTurnsWheel(lane.agentId, event)}
                  onMouseDown={() => handleLaneTurnsPointerDown(lane.agentId)}
                  onPointerDown={() => handleLaneTurnsPointerDown(lane.agentId)}
                  onTouchStart={() => handleLaneTurnsTouchStart(lane.agentId)}
                  onKeyDown={(event) => handleLaneTurnsKeyDown(lane.agentId, event)}
                  onScroll={(event) => handleLaneTurnsScroll(lane.agentId, event)}
                >
                  <div
                    ref={(node) => {
                      laneTurnsInnerRefs.current[lane.agentId] = node
                    }}
                    className="collab-lane-turns-inner"
                  >
                    {lane.turns.map((bubble, turnIdx) => (
                      <CollabMessageItem
                        key={bubble.id || `${lane.agentId}-${turnIdx}`}
                        bubble={bubble}
                        agents={agents}
                        isMe={bubble.agentId === '__user__'}
                        isSystem={false}
                        embeddedInLane
                        copied={copiedBubbleId === bubble.id}
                        onCopy={onCopy}
                        onToggleChain={onToggleChain}
                        askStatesByAskId={askStatesByAskId}
                        onSubmitAskAnswer={onSubmitAskAnswer}
                        onEditSave={onEditSave}
                        onDelete={onDelete}
                        busy={isChatting}
                        sessionId={sessionId}
                      />
                    ))}
                  </div>
                </div>

                {canInteractLanes && (
                  <div className="collab-lane-footer">
                    {showRetryBar && (
                      <div className="collab-lane-recovery-bar" role="status">
                        <span className="collab-lane-recovery-text">
                          <AlertCircle size={12.5} />
                          <span>
                            {lane.hasError ? t('collab.parallel.recoveryError') : t('collab.parallel.recoveryEmpty')}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="collab-card-action-btn is-retry"
                          onClick={handleTriggerLaneRetry}
                          disabled={isChatting}
                          title={t('collab.parallel.retryLaneTitle', { name: lane.agentName })}
                        >
                          <RotateCcw size={12} />
                          <span>{t('collab.parallel.retryLane')}</span>
                        </button>
                      </div>
                    )}
                    {(showVerifyChip || showContinueChip) && (
                      <div className="collab-lane-quick-row">
                        {showVerifyChip && (
                          <button
                            type="button"
                            className="collab-card-action-btn is-verify"
                            onClick={() => onLaneToolVerify(groupId, lane.agentId)}
                            disabled={isChatting}
                            title={t('collab.parallel.laneVerifyTitle', { name: lane.agentName })}
                          >
                            <Wrench size={12} />
                            <span>{t('collab.message.toolVerify')}</span>
                          </button>
                        )}
                        {showContinueChip && onLaneContinueConclusion && (
                          <button
                            type="button"
                            className="collab-card-action-btn is-continue"
                            onClick={() => onLaneContinueConclusion(groupId, lane.agentId)}
                            disabled={isChatting}
                            title={t('collab.parallel.continueConclusionTitle', { name: lane.agentName })}
                          >
                            <FastForward size={12} />
                            <span>{t('collab.parallel.continueConclusion')}</span>
                          </button>
                        )}
                      </div>
                    )}
                    {currentLaneAtts.length > 0 && (
                      <div className="collab-lane-attachment-strip">
                        <ChatAttachmentChips
                          attachments={currentLaneAtts}
                          onRemove={(attId) => handleRemoveLaneAttachment(lane.agentId, attId)}
                        />
                      </div>
                    )}
                    <div
                      className={`collab-lane-composer${dragOverAgentId === lane.agentId ? ' is-drag-over' : ''}`}
                      onDragEnter={(event) => handleLaneDragOver(lane.agentId, event)}
                      onDragOver={(event) => handleLaneDragOver(lane.agentId, event)}
                      onDragLeave={(event) => handleLaneDragLeave(lane.agentId, event)}
                      onDrop={(event) => handleLaneDrop(lane.agentId, event)}
                    >
                      <input
                        ref={(node) => {
                          laneFileInputsRef.current[lane.agentId] = node
                        }}
                        type="file"
                        multiple
                        className="collab-file-input-hidden"
                        onChange={(event) => {
                          const files = event.target.files
                          if (files && files.length > 0) {
                            void handleChooseLaneFiles(lane.agentId, files)
                          }
                          event.target.value = ''
                        }}
                      />
                      <textarea
                        ref={(node) => {
                          laneTextareasRef.current[lane.agentId] = node
                        }}
                        rows={1}
                        value={draft}
                        onChange={(event) => handleDraftChange(lane.agentId, event.target.value, event.currentTarget)}
                        onKeyDown={(event) => handleLaneKeyDown(lane.agentId, event)}
                        onPaste={(event) => handleLanePaste(lane.agentId, event)}
                        placeholder={formatCollabLanePlaceholder(lane.agentName, locale)}
                        disabled={isChatting}
                        className="collab-lane-input"
                        aria-label={t('collab.parallel.laneInputAria', { name: lane.agentName })}
                      />
                      <div className="collab-lane-composer-toolbar">
                        <div className="collab-lane-composer-tools">
                          <button
                            type="button"
                            className="collab-lane-attach-btn"
                            disabled={isChatting}
                            onClick={() => laneFileInputsRef.current[lane.agentId]?.click()}
                            title={t('collab.parallel.laneAttachTitle', { name: lane.agentName })}
                            aria-label={t('collab.parallel.laneAttachAria', { name: lane.agentName })}
                          >
                            <Paperclip size={13.5} />
                          </button>
                          {canSwitchModel && (
                            <button
                              type="button"
                              className={`collab-lane-model-chip collab-lane-composer-model-btn is-interactive${modelPickerState?.agentId === lane.agentId ? ' is-open' : ''}`}
                              disabled={savingModelAgentId === lane.agentId}
                              onClick={(event) => {
                                const el = event.currentTarget
                                setModelPickerState((prev) => {
                                  if (prev?.agentId === lane.agentId) return null
                                  if (availableModels.length === 0 && !loadingModels) {
                                    onRefreshModels?.()
                                  }
                                  return { agentId: lane.agentId, agentName: lane.agentName, anchorEl: el }
                                })
                              }}
                              title={t('collab.parallel.laneModelBtnTitle', {
                                model: displayModelFull || t('collab.model.defaultModel'),
                                credits: lane.creditsUsed !== undefined
                                  ? t('collab.parallel.laneModelCreditsSuffix', { credits: lane.creditsUsed })
                                  : '',
                                name: lane.agentName,
                              })}
                            >
                              <span className="collab-lane-model-icon" aria-hidden="true">
                                {laneProviderLike ? (
                                  <ProviderAvatar provider={laneProviderLike} size={13.5} badge={false} />
                                ) : (
                                  <Cpu size={12.5} />
                                )}
                              </span>
                              <span className="collab-lane-model-label">
                                {savingModelAgentId === lane.agentId
                                  ? t('collab.parallel.switchingModel')
                                  : (modelShort || t('collab.model.defaultModel'))}
                              </span>
                              <ChevronDown size={11} className="collab-lane-model-chevron" />
                            </button>
                          )}
                        </div>
                        <button
                          type="button"
                          className="collab-lane-send-btn"
                          onClick={() => handleSubmitLane(lane.agentId)}
                          disabled={!canSendLane}
                          title={laneHasUploading
                            ? t('collab.composer.uploadingAttachments')
                            : t('collab.parallel.laneSendTitle', { name: lane.agentName })}
                          aria-label={t('collab.parallel.laneSendAria', { name: lane.agentName })}
                        >
                          <ArrowUp size={13.5} strokeWidth={2.4} />
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {canConverge && (
        <footer className="collab-parallel-footer">
          <div className="collab-parallel-footer-group">
            <span className="collab-parallel-footer-label">
              <Sparkles size={12} />
              <span>{t('collab.parallel.convergeLabel')}</span>
            </span>
            <div className="collab-parallel-synth-picks">
              {lanes.map((lane) => (
                <button
                  key={lane.agentId}
                  type="button"
                  className="collab-parallel-action-btn"
                  onClick={() => onSynthesize(lane.agentId)}
                  title={t('collab.parallel.synthesizeTitle', { name: lane.agentName })}
                >
                  {t('collab.parallel.synthesizeBtn', { name: lane.agentName })}
                </button>
              ))}
            </div>
          </div>

          <div className="collab-parallel-footer-actions">
            {waveWorktrees && Object.keys(waveWorktrees.lanes || {}).length > 0 && onOpenWorktreeCompare && (
              <button
                type="button"
                className="collab-parallel-action-btn is-worktree"
                onClick={() => onOpenWorktreeCompare(groupId)}
                title={t('collab.parallel.compareWorktreesTitle')}
              >
                <GitMerge size={12.5} />
                <span>{t('collab.parallel.compareWorktrees', { count: Object.keys(waveWorktrees.lanes).length })}</span>
              </button>
            )}
            {onMatrixConverge && lanes.length > 0 && (() => {
              // 优先选角色分工含「裁判」或 Judge 的席位主持矩阵裁决，否则默认第一位
              const judgeLane = lanes.find((l) => {
                const role = roleAssignments?.[l.agentId]?.role || ''
                return role.includes('裁判') || /judge/i.test(role)
              }) || lanes[0]
              return (
                <button
                  type="button"
                  className="collab-parallel-action-btn is-matrix"
                  onClick={() => onMatrixConverge(judgeLane.agentId)}
                  title={t('collab.parallel.matrixTitle', { name: judgeLane.agentName })}
                >
                  <Table2 size={12.5} />
                  <span>{t('collab.parallel.matrixBtn')}</span>
                </button>
              )
            })()}
            <button
              type="button"
              className="collab-parallel-action-btn is-critique"
              onClick={() => onCritique(laneAgentIds)}
              title={t('collab.parallel.critiqueTitle')}
            >
              <MessageSquareDiff size={12.5} />
              <span>{t('collab.parallel.critiqueBtn')}</span>
            </button>
          </div>
        </footer>
      )}
      {!canConverge && waveWorktrees && Object.keys(waveWorktrees.lanes || {}).length > 0 && onOpenWorktreeCompare && (
        <div className="collab-parallel-wt-bar">
          <span className="collab-parallel-wt-bar-info">
            <GitBranch size={12} />
            <span>{t('collab.parallel.wtBarInfo', { count: Object.keys(waveWorktrees.lanes).length })}</span>
          </span>
          <button
            type="button"
            className="collab-parallel-action-btn is-worktree"
            onClick={() => onOpenWorktreeCompare(groupId)}
          >
            <GitMerge size={12} />
            <span>{t('collab.parallel.wtBarBtn')}</span>
          </button>
        </div>
      )}
      {modelPickerState && onChangeAgentModel && (
        <CollabSingleAgentModelPopover
          agentId={modelPickerState.agentId}
          agentName={modelPickerState.agentName}
          anchorEl={modelPickerState.anchorEl}
          models={availableModels}
          loading={loadingModels}
          loadError={modelCatalogError}
          onRefresh={onRefreshModels}
          currentModel={
            agentModels?.[modelPickerState.agentId]?.model
            || lanes.find((l) => l.agentId === modelPickerState.agentId)?.model
          }
          currentProvider={agentModels?.[modelPickerState.agentId]?.provider_id}
          saving={savingModelAgentId === modelPickerState.agentId}
          onSelect={(aid, modelId, providerId) => {
            onChangeAgentModel(aid, modelId, providerId)
          }}
          onClose={() => setModelPickerState(null)}
        />
      )}
    </section>
  )
}

export default memo(CollabParallelDeck)
