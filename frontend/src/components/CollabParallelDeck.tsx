import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns,
  FastForward,
  Loader2,
  Maximize2,
  MessageSquareDiff,
  Minimize2,
  Paperclip,
  Pin,
  RotateCcw,
  Rows,
  Sparkles,
  Wrench,
} from 'lucide-react'
import {
  uploadChatFile,
  type Agent,
  type EditMessagePayload,
  type Model,
} from '../api/chat'
import type { ActiveModelView } from '../api/providers'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import type { AskUserAnswer } from './AskUserQuestionCard'
import ChatAttachmentChips from './ChatAttachmentChips'
import { extractDraggedFiles, hasDraggedFiles } from './ChatInputComposer'
import { CollabSingleAgentModelPopover } from './CollabAgentModelSwitcher'
import type { AskStatesByAskId } from './runtimeBlocks'
import CollabMessageItem, { type CollabBubble } from './CollabMessageItem'
import {
  formatCollabDuration,
  formatCollabModelShortName,
  summarizeCollabToolsGrouped,
} from './collabRuntime'
import { formatCollabLanePlaceholder } from './collabUiText'
import type { ChatAttachment } from './useChatAttachments'
import { parseUserMessageAttachments } from './userAttachmentFooter'

const LANE_IMG_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|tiff?|heic|heif)$/i
const LANE_AUDIO_RE = /\.(mp3|wav|m4a|ogg|flac|aac|opus|wma|aiff|mpga|amr|webm)$/i

function laneLooksLikeImage(file: File): boolean {
  if (file.type && /^image\//i.test(file.type)) return true
  return LANE_IMG_RE.test(file.name)
}

function laneLooksLikeAudio(file: File): boolean {
  if (file.type && /^audio\//i.test(file.type)) return true
  return LANE_AUDIO_RE.test(file.name)
}

const PARALLEL_COL_ACCENTS = [
  '#b8956a', // 暖金
  '#4f8ff0', // 冰蓝
  '#8b74e8', // 柔紫
  '#2bb685', // 翡翠
  '#e68646', // 暖橘
  '#ec4899', // 玫红
  '#14b8a6', // 青碧
  '#6366f1', // 靛蓝
  '#eab308', // 琥珀
  '#ef4444', // 绯红
]

const PARALLEL_COL_STYLES: CSSProperties[] = PARALLEL_COL_ACCENTS.map((accent) => ({
  ['--collab-accent' as string]: accent,
  ['--collab-accent-soft' as string]: `${accent}12`,
  ['--collab-accent-soft-strong' as string]: `${accent}0d`,
  ['--collab-accent-border' as string]: `${accent}30`,
  ['--collab-accent-border-soft' as string]: `${accent}24`,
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
  /** 可选模型目录与各角色当前生效模型，支持在泳道顶栏点击模型标签原地切换该角色大模型 */
  availableModels?: Model[]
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
  onSynthesize: (agentId: string) => void
  onCritique: (agentIds: string[]) => void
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
  availableModels = [],
  agentModels,
  savingModelAgentId = null,
  onChangeAgentModel,
  askStatesByAskId,
  onSubmitAskAnswer,
  onEditSave,
  onDelete,
  onSynthesize,
  onCritique,
}: CollabParallelDeckProps) {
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
  const laneFileInputsRef = useRef<Record<string, HTMLInputElement | null>>({})
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingJumpAgentIdRef = useRef<string | null>(null)

  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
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
        const summary = summarizeCollabToolsGrouped(bubble.segments)
        lane.totalTools += summary.total
        if (summary.callingLabels.length > 0) {
          lane.activeCallingLabel = summary.callingLabels[0]
        }
      }
    }

    return order.map((id) => byAgent.get(id)!)
  }, [agents, bubbles])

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

  const handleDraftChange = (agentId: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [agentId]: value }))
  }

  const handleChooseLaneFiles = async (agentId: string, files: FileList | File[] | null) => {
    if (!files || files.length === 0 || !canInteractLanes || isChatting) return
    const fileArray = Array.from(files)
    const placeholders: ChatAttachment[] = fileArray.map((f) => {
      const isImg = laneLooksLikeImage(f)
      const isAud = !isImg && laneLooksLikeAudio(f)
      return {
        id: `latt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        name: f.name,
        size: f.size,
        mime: f.type || undefined,
        status: 'uploading' as const,
        isImage: isImg,
        isAudio: isAud,
        thumbUrl: isImg ? URL.createObjectURL(f) : undefined,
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
      className={`collab-parallel-deck${stacked ? ' is-stacked' : ''}${isActiveWave ? ' is-active-wave' : ' is-merged-wave'}${activeFocusedId ? ' is-focused-mode' : ''}`}
      data-parallel-group={groupId}
      data-wave-state={isActiveWave ? 'active' : 'merged'}
      data-layout-mode={layoutModeAttr}
      aria-label={`并行盲答，共 ${totalLanes} 条独立支线`}
    >
      <header className="collab-parallel-header">
        <div className="collab-parallel-header-left">
          <span className="collab-parallel-eyebrow">
            <span
              className={`collab-parallel-dot${!allFinished ? ' is-live' : !isActiveWave ? ' is-merged' : ''}`}
              aria-hidden
            />
            <span className="collab-parallel-eyebrow-title">并行盲答</span>
          </span>
          <span className="collab-parallel-sep" aria-hidden>·</span>
          <span className="collab-parallel-meta">
            {totalLanes} 条独立支线
          </span>
          {!allFinished ? (
            <span className="collab-parallel-status is-live">
              {streamingLanes === 1 && lanes.some((l) => l.agentTurnCount > 1 && l.isStreaming)
                ? '支线追问中'
                : `同步作答中 ${doneLanes}/${totalLanes}`}
            </span>
          ) : !isActiveWave ? (
            <span className="collab-parallel-status is-merged">
              <CheckCircle2 size={11} />
              <span>已合流</span>
            </span>
          ) : null}
        </div>

        <div className="collab-parallel-header-right">
          {activeFocusedId ? (
            <button
              type="button"
              className="collab-parallel-layout-btn is-back"
              onClick={() => setFocusedAgentId(null)}
              title="退出单列聚焦，返回多列对比"
            >
              <ArrowLeft size={12.5} />
              <span>返回全部 {totalLanes} 条支线</span>
            </button>
          ) : (
            <button
              type="button"
              className="collab-parallel-layout-btn"
              onClick={() => setStacked((prev) => !prev)}
              title={stacked ? '切换为并列对比视图' : '切换为纵向展开视图'}
              aria-label={stacked ? '切换为并列对比视图' : '切换为纵向展开视图'}
            >
              {stacked ? <Columns size={12.5} /> : <Rows size={12.5} />}
              <span>{stacked ? '并列对比' : '纵向展开'}</span>
            </button>
          )}
        </div>
      </header>

      {/* ── 聚焦模式顶部快捷切换条（全宽阅读时一键切到其他角色） ── */}
      {activeFocusedId && totalLanes >= 2 && (
        <div className="collab-lane-dock is-focus-bar" role="tablist" aria-label="切换聚焦角色">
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
        <div className="collab-lane-dock" role="navigation" aria-label="多角色泳道导航">
          <div className="collab-lane-dock-list">
            {lanes.map((lane) => {
              const isPinned = validPinnedIds.includes(lane.agentId)
              const avatarEntity = { avatar: lane.avatar, avatar_url: lane.avatarUrl }
              const dockModelShort = formatCollabModelShortName(lane.model)
              const dockDuration = formatCollabDuration(lane.durationMs)
              const dockTitleParts = [`定位到 ${lane.agentName} 的独立支线`]
              if (dockModelShort) dockTitleParts.push(dockModelShort)
              if (dockDuration) dockTitleParts.push(dockDuration)
              if (lane.hasError) dockTitleParts.push('本轮出错，可单列重试')
              else if (lane.isEmptyReply) dockTitleParts.push('本轮未输出正文，可单列重试')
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
                      <span className="collab-dock-tools" title={`已调用 ${lane.totalTools} 次工具`}>
                        {lane.totalTools}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`collab-dock-pin-btn${isPinned ? ' is-active' : ''}`}
                    onClick={() => handleTogglePin(lane.agentId)}
                    aria-pressed={isPinned}
                    title={isPinned ? `取消钉选 ${lane.agentName}` : `钉选 ${lane.agentName} 到最左方便并列对比`}
                    aria-label={isPinned ? `取消钉选 ${lane.agentName}` : `钉选 ${lane.agentName}`}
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
                title={effectiveComparePinnedOnly ? '恢复显示全部泳道' : '隐藏未钉选列，专注对比已钉选角色'}
              >
                {effectiveComparePinnedOnly
                  ? `显示全部 (${totalLanes})`
                  : `仅对比已钉选 (${validPinnedIds.length})`}
              </button>
            )}
            {useHorizontalRail && (
              <div className="collab-rail-pan-group">
                <button
                  type="button"
                  className="collab-rail-pan-btn"
                  onClick={() => handlePanRail(-1)}
                  title="向左滚动泳道"
                  aria-label="向左滚动泳道"
                >
                  <ChevronLeft size={13.5} />
                </button>
                <button
                  type="button"
                  className="collab-rail-pan-btn"
                  onClick={() => handlePanRail(1)}
                  title="向右滚动泳道"
                  aria-label="向右滚动泳道"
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
          const displayModelFull = configuredModel || lane.model
          const modelShort = formatCollabModelShortName(displayModelFull)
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
                    <div className="collab-lane-identity-text">
                      <div className="collab-lane-identity-row">
                        <span className="collab-compact-name" title={lane.agentName}>
                          {lane.agentName}
                        </span>
                        {lane.agentTurnCount > 1 && (
                          <span className="collab-lane-turn-badge">{lane.agentTurnCount} 轮</span>
                        )}
                        {isManyLanes && isPinned && !isFocused && (
                          <span className="collab-lane-pin-tag" title="已钉选">
                            <Pin size={10} />
                          </span>
                        )}
                      </div>
                      {(modelShort || canSwitchModel || (!lane.isStreaming && durationLabel)) && (
                        <div className="collab-lane-submeta">
                          {canSwitchModel ? (
                            <button
                              type="button"
                              className={`collab-lane-model-chip is-interactive${modelPickerState?.agentId === lane.agentId ? ' is-open' : ''}`}
                              disabled={savingModelAgentId === lane.agentId}
                              onClick={(event) => {
                                const el = event.currentTarget
                                setModelPickerState((prev) => (
                                  prev?.agentId === lane.agentId
                                    ? null
                                    : { agentId: lane.agentId, agentName: lane.agentName, anchorEl: el }
                                ))
                              }}
                              title={
                                `${displayModelFull || '默认模型'}${lane.creditsUsed !== undefined ? ` · 消耗 ${lane.creditsUsed} 积分` : ''}\n点击原地切换 ${lane.agentName} 的大模型`
                              }
                            >
                              <span>
                                {savingModelAgentId === lane.agentId
                                  ? '切换中…'
                                  : (modelShort || '切换模型')}
                              </span>
                              <ChevronDown size={10} />
                            </button>
                          ) : modelShort ? (
                            <span
                              className="collab-lane-model-chip"
                              title={
                                lane.creditsUsed !== undefined
                                  ? `${displayModelFull} · 消耗 ${lane.creditsUsed} 积分`
                                  : displayModelFull
                              }
                            >
                              {modelShort}
                            </span>
                          ) : null}
                          {!lane.isStreaming && durationLabel && (
                            <span className="collab-lane-duration" title="本轮响应耗时">
                              {durationLabel}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="collab-compact-header-right">
                    {lane.isStreaming ? (
                      lane.activeCallingLabel ? (
                        <span className="collab-live-tool-pill">
                          <span className="collab-live-dot" aria-hidden />
                          <span>{lane.activeCallingLabel}中…</span>
                        </span>
                      ) : (
                        <Loader2 size={12} className="animate-spin collab-stream-loader" />
                      )
                    ) : (
                      lane.totalTools > 0 && (
                        <span className="collab-compact-meta-badge">
                          已调 {lane.totalTools} 次工具
                        </span>
                      )
                    )}
                    <button
                      type="button"
                      className={`collab-lane-focus-btn${isFocused ? ' is-active' : ''}`}
                      onClick={() => setFocusedAgentId(isFocused ? null : lane.agentId)}
                      title={isFocused ? '退出放大，恢复多列对比' : `全宽展开精读 ${lane.agentName} 的回复`}
                      aria-label={isFocused ? '退出放大' : `放大查看 ${lane.agentName}`}
                    >
                      {isFocused ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
                    </button>
                  </div>
                </div>

                <div className={`collab-lane-turns${capHeight ? ' is-capped' : ''}`}>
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
                    />
                  ))}
                </div>

                {canInteractLanes && (
                  <div className="collab-lane-footer">
                    {showRetryBar && (
                      <div className="collab-lane-recovery-bar" role="status">
                        <span className="collab-lane-recovery-text">
                          <AlertCircle size={12.5} />
                          <span>{lane.hasError ? '本轮出错（未写入历史）' : '本轮未输出正文（未写入历史）'}</span>
                        </span>
                        <button
                          type="button"
                          className="collab-card-action-btn is-retry"
                          onClick={handleTriggerLaneRetry}
                          disabled={isChatting}
                          title={`单独重跑 ${lane.agentName} 的这一列（仍保持盲隔离，不影响其他已完成列）`}
                        >
                          <RotateCcw size={12} />
                          <span>重试本列</span>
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
                            title={`让 ${lane.agentName} 在本条独立支线内直接调用工具实地查证（互不见其他列）`}
                          >
                            <Wrench size={12} />
                            <span>动手查证</span>
                          </button>
                        )}
                        {showContinueChip && onLaneContinueConclusion && (
                          <button
                            type="button"
                            className="collab-card-action-btn is-continue"
                            onClick={() => onLaneContinueConclusion(groupId, lane.agentId)}
                            disabled={isChatting}
                            title={`基于 ${lane.agentName} 刚才已执行的工具结果直接续写完整结论（无需重复调工具）`}
                          >
                            <FastForward size={12} />
                            <span>续写结论</span>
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
                      <button
                        type="button"
                        className="collab-lane-attach-btn"
                        disabled={isChatting}
                        onClick={() => laneFileInputsRef.current[lane.agentId]?.click()}
                        title={`给 ${lane.agentName} 上传图片或文件附件（也支持直接粘贴截图 / 拖拽到此列）`}
                        aria-label={`给 ${lane.agentName} 上传附件`}
                      >
                        <Paperclip size={13} />
                      </button>
                      <textarea
                        rows={1}
                        value={draft}
                        onChange={(event) => handleDraftChange(lane.agentId, event.target.value)}
                        onKeyDown={(event) => handleLaneKeyDown(lane.agentId, event)}
                        onPaste={(event) => handleLanePaste(lane.agentId, event)}
                        placeholder={formatCollabLanePlaceholder(lane.agentName)}
                        disabled={isChatting}
                        className="collab-lane-input"
                        aria-label={`向 ${lane.agentName} 单独追问`}
                      />
                      <button
                        type="button"
                        className="collab-lane-send-btn"
                        onClick={() => handleSubmitLane(lane.agentId)}
                        disabled={!canSendLane}
                        title={laneHasUploading ? '附件上传中…' : `发送给 ${lane.agentName}（独立支线）`}
                        aria-label={`发送给 ${lane.agentName}`}
                      >
                        <ArrowUp size={13.5} strokeWidth={2.4} />
                      </button>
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
              <span>合流收尾</span>
            </span>
            <div className="collab-parallel-synth-picks">
              {lanes.map((lane) => (
                <button
                  key={lane.agentId}
                  type="button"
                  className="collab-parallel-action-btn"
                  onClick={() => onSynthesize(lane.agentId)}
                  title={`合流上方独立支线，让 ${lane.agentName} 综合各方全部调研并给出最终建议`}
                >
                  让 {lane.agentName} 汇总
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            className="collab-parallel-action-btn is-critique"
            onClick={() => onCritique(laneAgentIds)}
            title="合流上方独立支线，让各方互见彼此全部调研后互相点评与挑刺"
          >
            <MessageSquareDiff size={12.5} />
            <span>互相点评</span>
          </button>
        </footer>
      )}
      {modelPickerState && onChangeAgentModel && (
        <CollabSingleAgentModelPopover
          agentId={modelPickerState.agentId}
          agentName={modelPickerState.agentName}
          anchorEl={modelPickerState.anchorEl}
          models={availableModels}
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
