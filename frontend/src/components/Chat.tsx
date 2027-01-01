import { memo, useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo, forwardRef, useImperativeHandle, type KeyboardEvent, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { Message as MessageType, Session, getAgents, respondToolPermission, type Agent, type ToolPermissionDecision, type ToolPermissionRequestEvent } from '../api/chat'
import { useAppStore } from '../stores/useAppStore'
import { useCanvasStore } from '../stores/canvasStore'
import { extractCanvasArtifactsFromChatMessages } from './canvas/canvasExtractor'
import { CanvasQuoteChips } from './canvas/CanvasQuoteChips'
import InlineTasksPanel from './InlineTasksPanel'
import { useConfirmDialog, useAlertDialog } from './ConfirmDialog'
import { useChatModelManager } from './useChatModelManager'
import { resetTtsStreaming } from './ttsStreamingSpeaker'
import { useCopyFeedback } from './useCopyFeedback'
import ChatCommandsPanel from './ChatCommandsPanel'
import ChatInputTopToolbar from './ChatInputTopToolbar'
import ChatInputBottomToolbar from './ChatInputBottomToolbar'
import type { ModelTuningPatch } from './ChatModelPicker'
import {
  getModelContextWindowOptions,
  getModelReasoningEffortOptions,
  loadModelContextWindow,
  loadModelReasoningEffort,
  saveModelContextWindow,
  saveModelReasoningEffort,
  type ReasoningEffortSelection,
} from './reasoningEffort'
import type { Model } from '../api/chat'
import ChatInputComposer, { hasDraggedFiles } from './ChatInputComposer'
import ChatEmptyStarters, { type ChatEmptyStarterItem } from './ChatEmptyStarters'
import ToolPermissionCard from './ToolPermissionCard'
import ChatAttachmentChips from './ChatAttachmentChips'
import type { VoiceStreamButtonRef } from '../voice'
import { useToast } from './ToastSystem'
import { useChatAttachments } from './useChatAttachments'
import ChatTimeline from './ChatTimeline'
import {
  getChatInputPlaceholder,
  getStoredPermissionMode,
  saveStoredPermissionMode,
  type ExecutionPermissionMode,
} from './chatInputModes'
import {
  createChatExternalHandle,
  mergeTimelineItems,
  type ChatHandle,
  type RitualMarker,
} from './chatExternalHandle'
import {
  formatChatSessionTitle,
  getChatSlashCommands,
} from './chatUiText'
import { API_HOST_PORT } from '../api/base'
import { useI18n } from '../i18n'
import { listLryWorkflows, type LryWorkflowListItem } from '../api/lry'
import { useChatSessionLoader } from './useChatSessionLoader'
import { useChatSubmitFlow } from './useChatSubmitFlow'
import { useDispatchEventConsumer } from './useDispatchEventConsumer'
import { useChatInteractions } from './useChatInteractions'
import { applyStreamEventToMessage, extractTextFromSegments } from './chatStreamMessage'
import { useChatSessionRuntime, writeSessionChatMessages } from './useChatSessionRuntime'
import { findActivePendingAsk } from './StreamStatusIndicator'
import WorkspaceBar from './WorkspaceBar'
import { GoalBar } from './GoalBar'
import MentionDropdown, { useMentionController } from './MentionDropdown'
import { createSession, deleteSessionMessage, editSessionMessage, truncateSession, getSessionGoal, type GoalState, type EditMessagePayload, type ScopeItem } from '../api/chat'
import { cancelAcpSession, steerAcpSession } from '../api/acp'
import { syncTextareaAutoHeight } from '../utils/textareaAutoResize'
export type {
  ChatHandle,
  ChatExternalMessageInput,
  ChatExternalStreamStartInput,
  ChatExternalStreamEventInput,
  ChatExternalStreamFinishInput,
  ChatExternalStreamFailInput,
  ChatRitualMarkerInput,
} from './chatExternalHandle'

// 模块级稳定空数组：store selector 在 sessions[sid].chatMessages 缺失时 fallback；
// 用同一引用避免每次渲染创建新空数组导致 zustand 误报变更。
const EMPTY_MESSAGES: MessageType[] = []
const EMPTY_MARKERS: RitualMarker[] = []

/** cache 条目是否已与后端 transcript 对账（buildSessionMessages 合并时回填的
 *  message_seq）。乐观插入 / 幽灵条目没有。 */
function hasReconciledMessageSeq(m: MessageType): boolean {
  return Number.isInteger(m.message_seq) && Number(m.message_seq) > 0
}

/** truncateSession keep 参数的正确口径：目标条目之前「已对账」的非 ephemeral
 *  条目数 = 该消息在服务端用户视角消息数组里的下标。cache 混有无 seq 的幽灵 /
 *  乐观条目时，直接拿 findIndex 原始下标当 keep 会把截断起点算大、漏删服务端
 *  行 → 重发后盘上真的出现两条一样的消息。 */
function countReconciledBefore(messages: MessageType[], rawIdx: number): number {
  let count = 0
  for (let i = 0; i < rawIdx; i += 1) {
    const m = messages[i]
    if (m && !m.ephemeral && hasReconciledMessageSeq(m)) count += 1
  }
  return count
}

export interface PendingChatHandoff {
  id: string
  sessionId: string
  text: string
  autoSend?: boolean
}

interface ChatProps {
  currentSession?: Session | null
  currentAgentId?: string | null
  backendOnline?: boolean
  agents?: Agent[]
  userTitle?: string | null
  onSessionCreated?: (session: Session) => void
  onLoadingChange?: (sessionId: string | null, loading: boolean) => void
  /** 来自议事厅的一键派单任务（切入目标单聊后自动填入草稿或立即发送） */
  pendingHandoff?: PendingChatHandoff | null
  onConsumeHandoff?: (id: string) => void
}

const Chat = forwardRef<ChatHandle, ChatProps>(function Chat(
  { currentSession, currentAgentId, backendOnline = true, agents: agentsProp, userTitle, onSessionCreated, onLoadingChange, pendingHandoff, onConsumeHandoff }: ChatProps,
  ref,
) {
  const { locale, t } = useI18n()
  // Stage B-1 / C-2 / D：messages & timelineMarkers 均直连 store，timelineItems 用 useMemo
  // 单次派生，避免写 store + setTimelineItems 造成流式每帧两次重渲染。
  const activeSessionId = currentSession?.id || ''
  const messages = useAppStore((state) => state.sessions[activeSessionId]?.chatMessages ?? EMPTY_MESSAGES)
  const timelineMarkers = useAppStore((state) => state.sessions[activeSessionId]?.timelineMarkers ?? EMPTY_MARKERS)
  const timelineItems = useMemo(
    () => mergeTimelineItems(messages, timelineMarkers),
    [messages, timelineMarkers],
  )
  const [input, setInputState] = useState('')
  const inputValueRef = useRef('')
  const setInput = useCallback((value: React.SetStateAction<string>) => {
    const next = typeof value === 'function' ? value(inputValueRef.current) : value
    inputValueRef.current = next
    setInputState(next)
  }, [])
  const [isLoading, setIsLoading] = useState(false)
  const [showCommands, setShowCommands] = useState(false)
  // `.lry/workflows/` 列表懒加载：首次打开指令面板时 fetch 一次，失败静默（面板只是不显示这组）。
  // 不做周期性轮询——workflow 改动频率低，用户重开会话即刷新。
  const [lryWorkflows, setLryWorkflows] = useState<LryWorkflowListItem[] | null>(null)
  const lryWorkflowsFetchedRef = useRef(false)
  const [permissionMode, setPermissionModeState] = useState<ExecutionPermissionMode>(() => getStoredPermissionMode())
  const setPermissionMode = useCallback((mode: ExecutionPermissionMode) => {
    setPermissionModeState(mode)
    saveStoredPermissionMode(mode)
  }, [])
  const [pendingPermissions, setPendingPermissions] = useState<ToolPermissionRequestEvent[]>([])
  const [permissionSubmitting, setPermissionSubmitting] = useState(false)
  const [acpSteering, setAcpSteering] = useState(false)
  const [expandedToolCalls, setExpandedToolCalls] = useState<Set<string>>(new Set())
  const [expandedThinking, setExpandedThinking] = useState<Set<string>>(new Set())
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const messagesContainerRef = useRef<HTMLDivElement>(null)
  // InlineTasksPanel 的 Portal 锚点（始终输入框上方）。callback ref 用 useState 持有，
  // 让 ref ready 时能触发 Portal 重渲。anchor div 常驻 DOM（条件渲染会让 Portal target
  // 不存在 → 异常）。
  // 历史：之前是双锚点（LLM 工作中 → timeline 末尾 / 闲 → 输入框上方），但 isLoading
  // 切换时 createPortal container 变化会让 child unmount/remount，DOM 几何位置瞬间跳变
  // = 用户感知的"飘动"。改单锚点后视觉永远稳定贴底，跟 主流编辑器 侧栏范式一致。
  const [tasksInputAnchor, setTasksInputAnchor] = useState<HTMLDivElement | null>(null)
  const userScrolledUpRef = useRef(false)
  // 语音输入：流式语音是唯一入口（旧批量转写已拆除）。按钮显隐由 voice 模块根据
  // /voice/stream/config 的 available 自行决定（开关关 / 本地模型缺失 → 不渲染）。
  const micButtonRef = useRef<VoiceStreamButtonRef | null>(null)
  const { addToast } = useToast()
  // per-session 索引：A session 在发送时不能锁住 B session 的输入。
  // key 用 sessionId；新建 session 前临时用空串作为占位 key（同一时刻只会有一条 pending）。
  const isSendingRef = useRef<Record<string, boolean>>({})
  const previousSessionIdRef = useRef<string | null>(null)
  const forceScrollToBottomRef = useRef(false)
  // 注：ChatTimeline 结合真实用户滚动手势（滚轮/悬浮滚动条/拖拽/触控/键盘）与 scrollTop 单调性
  // 判定用户上滑，防止输入区收缩或思考块折叠触发的浏览器 scrollTop clamp 误锁自动贴底。
  // 流式语音草稿：partial 实时写进输入框末尾（替换式渲染），final 落框前先撤掉。
  // voiceDraftRef 记录当前草稿文本；撤草稿用 endsWith 校验，用户手动改动过则不误删。
  const voiceDraftRef = useRef('')
  const voiceDraftBaseRef = useRef('')
  const voiceDraftEditedRef = useRef(false)
  // 撤草稿（final 落框 / 会话结束时调用）。ref 只在 updater 外读写，updater 内只读闭包 → 纯函数可重放。
  const stripVoiceDraft = useCallback(() => {
    const d = voiceDraftRef.current
    voiceDraftRef.current = ''
    if (d) {
      const expected = voiceDraftBaseRef.current + d
      voiceDraftEditedRef.current ||= inputValueRef.current !== expected
      if (!voiceDraftEditedRef.current) setInput(voiceDraftBaseRef.current)
    }
  }, [])
  // partial → 替换输入框末尾草稿
  const handleVoiceDraft = useCallback((partial: string | null, preserve = false) => {
    if (partial === null) {
      if (preserve) voiceDraftRef.current = ''
      else stripVoiceDraft()
      voiceDraftEditedRef.current = false
      voiceDraftBaseRef.current = ''
      voiceSentencesRef.current = []
      return
    }
    const prevDraft = voiceDraftRef.current
    if (!prevDraft) voiceDraftBaseRef.current = inputValueRef.current
    if (voiceDraftEditedRef.current || inputValueRef.current !== voiceDraftBaseRef.current + prevDraft) {
      voiceDraftEditedRef.current = true
      return
    }
    voiceDraftRef.current = partial
    setInput(voiceDraftBaseRef.current + partial)
  }, [stripVoiceDraft])

  // 语音转写结果（final 句）：撤掉草稿后拼到 input 末尾，需要时补空格。不自动发送，让用户确认。
  // voiceSentencesRef 按服务端 index 记录流式会话的每句原稿，供 polished 成稿无感替换；
  // index===0 = 新会话第一句 → 清掉上个会话的残留（服务端每会话序号从 0 递增）。
  const voiceSentencesRef = useRef<Array<{ prefix: string; text: string }>>([])
  const handleVoiceTranscription = useCallback(
    (text: string, index?: number) => {
      stripVoiceDraft()
      if (index === 0) voiceSentencesRef.current = []
      if (voiceDraftEditedRef.current) {
        voiceDraftEditedRef.current = false
        return
      }
      const prev = inputValueRef.current
      const prefix = prev && !prev.endsWith(' ') ? prev + ' ' : prev
      if (index !== undefined) voiceSentencesRef.current[index] = { prefix, text }
      setInput(prefix + text)
      requestAnimationFrame(() => inputRef.current?.focus())
    },
    [stripVoiceDraft],
  )

  // 成稿回调：第 index 句的加工结果（规则替换/LLM 润色）到达 → 无感替换原稿。
  // 替换策略：input 里找原稿第一次出现（中文场景同文多句概率极低）；用户已手动
  // 编辑掉原稿（找不到）就放弃替换——绝不覆盖用户的编辑。
  const handleVoicePolished = useCallback((index: number, text: string) => {
    const s = voiceSentencesRef.current[index]
    if (!s) return
    const before = s.prefix + s.text
    const current = inputValueRef.current
    if (!current.startsWith(before)) return
    const after = s.prefix + text
    for (const other of voiceSentencesRef.current) {
      if (other && other !== s && other.prefix.startsWith(before)) {
        other.prefix = after + other.prefix.slice(before.length)
      }
    }
    if (voiceDraftRef.current && voiceDraftBaseRef.current.startsWith(before)) {
      voiceDraftBaseRef.current = after + voiceDraftBaseRef.current.slice(before.length)
    }
    s.text = text
    setInput(after + current.slice(before.length))
  }, [])

  const handleVoiceError = useCallback(
    (message: string) => {
      addToast({
        type: 'info',
        title: t('chatx.chat.voiceInputTitle'),
        desc: message,
        icon: '🎙️',
        urgency: 'medium',
        color: '#f59e0b',
      })
    },
    [addToast, t],
  )

  // Ctrl+Shift+M 全局快捷键：与麦克风按钮 toggleRecording 等价。
  // disabled 状态下按钮不渲染，micButtonRef.current 为 null，自然 noop，不需额外判断。
  // 顶部 import 的 KeyboardEvent 是 react 类型，这里用 globalThis 的 DOM 版本避免冲突。
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && (e.key === 'M' || e.key === 'm')) {
        e.preventDefault()
        micButtonRef.current?.toggleRecording()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog()
  const { dialog: alertDialog } = useAlertDialog()
  const {
    sessionIdRef,
    setSessionLoading,
    updateSessionMessages,
    syncTimelineItems,
    updateSessionTimelineMarkers,
  } = useChatSessionRuntime({
    onLoadingChange,
  })

  // P1.1（架构重构 2026-05-23）：消息加载逻辑（含尾部游标分页 + IndexedDB SWR + 140ms 防闪门控）
  const {
    isSessionLoading,
    showLoadingSkeleton,
    hasRemoteMoreHistory,
    remoteHiddenCount,
    isLoadingOlderHistory,
    loadOlderHistory,
  } = useChatSessionLoader({
    currentSession,
    sessionIdRef,
    setIsLoading,
    syncTimelineItems,
    hasCachedMessages: messages.length > 0,
  })
  const loadedStartOffset = useAppStore((state) => (
    activeSessionId ? (state.sessions[activeSessionId]?.messageMeta?.loadedStartIndex ?? 0) : 0
  ))
  const isEmptyStage = timelineItems.length === 0 && !isSessionLoading

  const handleSelectEmptyStarter = useCallback((starter: ChatEmptyStarterItem) => {
    setShowCommands(false)
    setInput(starter.prompt)
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    })
  }, [setInput])

  const handlePermissionRequest = useCallback((req: ToolPermissionRequestEvent) => {
    setPendingPermissions((prev) => {
      if (prev.some((item) => item.approval_id === req.approval_id)) return prev
      return [...prev, req]
    })
  }, [])

  const handleClearPermissions = useCallback((sid: string) => {
    setPendingPermissions((prev) => prev.filter((item) => item.session_id !== sid))
  }, [])

  const activePermissionRequest = useMemo(() => {
    if (pendingPermissions.length === 0) return null
    const sid = currentSession?.id || sessionIdRef.current
    if (!sid) return pendingPermissions[0]
    return pendingPermissions.find((item) => item.session_id === sid) || null
  }, [pendingPermissions, currentSession?.id])

  const activeSessionPermissionCount = useMemo(() => {
    const sid = currentSession?.id || sessionIdRef.current
    if (!sid) return pendingPermissions.length
    return pendingPermissions.filter((item) => item.session_id === sid).length
  }, [pendingPermissions, currentSession?.id])

  const handlePermissionDecision = useCallback(async (decision: ToolPermissionDecision) => {
    const target = activePermissionRequest
    if (!target || permissionSubmitting) return
    setPermissionSubmitting(true)
    try {
      await respondToolPermission({
        session_id: target.session_id,
        approval_id: target.approval_id,
        decision,
      })
      setPendingPermissions((prev) => prev.filter((item) => item.approval_id !== target.approval_id))
      if (decision === 'allow_session') {
        setPermissionMode('auto')
        setPendingPermissions((prev) => prev.filter((item) => item.session_id !== target.session_id))
      }
    } catch (error: any) {
      addToast({
        type: 'info',
        title: t('chatx.chat.permSubmitFailedTitle'),
        desc: error?.message || t('chatx.chat.permSubmitFailedDesc'),
        icon: '⚠️',
        urgency: 'medium',
        color: '#ef4444',
      })
    } finally {
      setPermissionSubmitting(false)
    }
  }, [activePermissionRequest, permissionSubmitting, setPermissionMode, addToast, t])

  const handleOpenPermissionSettings = useCallback(() => {
    try {
      window.dispatchEvent(new CustomEvent('lry:open-settings', {
        detail: { tab: 'permissions', agentId: currentAgentId ?? null },
      }))
    } catch {
      // ignore
    }
  }, [currentAgentId])

  const localAgents = useMemo(() => getAgents(), [])
  const agents = agentsProp && agentsProp.length > 0 ? agentsProp : localAgents
  const { copiedId, copyContent } = useCopyFeedback<number>({ resetMs: 2000 })
  const currentAgent = useMemo(() => {
    return agents.find(a => a.id === (currentAgentId || 'default')) || agents[0] || null
  }, [currentAgentId, agents])
  const currentAgentName = useMemo(() => {
    return agentsProp?.find((agent) => agent.id === currentAgentId)?.name || currentAgent?.name || null
  }, [agentsProp, currentAgent, currentAgentId])
  const {
    customModels,
    loadingModels,
    selectedModel,
    selectedProvider,
    submitModel,
    submitProvider,
    currentModelMeta,
    getModelProvider,
    showModelPicker,
    setShowModelPicker,
    modelBtnRef,
    pickerPanelRef,
    switchCustomModel,
    openModelSettings,
  } = useChatModelManager({
    activeSessionId: currentSession?.id ?? null,
    activeAgentId: currentAgentId ?? null,
    activeSession: currentSession ?? null,
    backendOnline,
  })

  const reasoningOptions = useMemo(
    () => (
      currentAgent?.runtime?.type === 'acp'
        ? []
        : getModelReasoningEffortOptions(currentModelMeta, selectedModel, locale)
    ),
    [currentAgent?.runtime?.type, currentModelMeta, selectedModel, locale],
  )
  const contextWindowOptions = useMemo(
    () => (
      currentAgent?.runtime?.type === 'acp'
        ? []
        : getModelContextWindowOptions(currentModelMeta)
    ),
    [currentAgent?.runtime?.type, currentModelMeta],
  )
  const effectiveReasoningKeyModel = currentModelMeta?.id || selectedModel
  const effectiveReasoningKeyProvider = currentModelMeta?.provider ?? selectedProvider
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffortSelection>('default')
  const [contextWindow, setContextWindow] = useState<number | null>(null)

  useEffect(() => {
    setReasoningEffort(
      loadModelReasoningEffort(
        effectiveReasoningKeyProvider,
        effectiveReasoningKeyModel,
        reasoningOptions,
      ),
    )
    setContextWindow(
      loadModelContextWindow(
        effectiveReasoningKeyProvider,
        effectiveReasoningKeyModel,
        contextWindowOptions,
      ),
    )
  }, [effectiveReasoningKeyProvider, effectiveReasoningKeyModel, reasoningOptions, contextWindowOptions])

  const handleSelectModelTuning = useCallback((targetModel: Model, patch: ModelTuningPatch) => {
    const targetProvider = getModelProvider(targetModel)
    const isSameModel = (
      targetModel.id === effectiveReasoningKeyModel &&
      (!effectiveReasoningKeyProvider || targetProvider === effectiveReasoningKeyProvider)
    )
    const targetEffortOpts = getModelReasoningEffortOptions(targetModel)
    const targetContextOpts = getModelContextWindowOptions(targetModel)
    const keepOpen = targetEffortOpts.length >= 2 && targetContextOpts.length >= 2

    if (patch.reasoningEffort !== undefined) {
      saveModelReasoningEffort(targetProvider, targetModel.id, patch.reasoningEffort)
      setReasoningEffort(patch.reasoningEffort)
    } else if (!isSameModel) {
      setReasoningEffort(loadModelReasoningEffort(targetProvider, targetModel.id, targetEffortOpts))
    }

    if (patch.contextWindow !== undefined) {
      saveModelContextWindow(targetProvider, targetModel.id, patch.contextWindow)
      setContextWindow(patch.contextWindow)
    } else if (!isSameModel) {
      setContextWindow(loadModelContextWindow(targetProvider, targetModel.id, targetContextOpts))
    }

    if (!isSameModel) {
      switchCustomModel(targetModel, { keepOpen })
    } else if (!keepOpen) {
      setShowModelPicker(false)
    }
  }, [
    effectiveReasoningKeyModel,
    effectiveReasoningKeyProvider,
    getModelProvider,
    setShowModelPicker,
    switchCustomModel,
  ])

  const getMessageSourceAgent = useCallback((message: MessageType) => {
    if (message.role !== 'assistant') return null
    const sourceAgentId = message.segments?.find((segment) => segment.agent_id)?.agent_id
      || message.agent_id
    if (!sourceAgentId) return currentAgent
    return agents.find((agent) => agent.id === sourceAgentId) || currentAgent
  }, [agents, currentAgent])

  useImperativeHandle(ref, () => createChatExternalHandle({
    currentSessionId: currentSession?.id,
    sessionIdRef,
    updateSessionMessages,
    updateSessionTimelineMarkers,
    syncTimelineItems,
    applyStreamEventToMessage,
    extractTextFromSegments,
    setExpandedThinking,
  }), [
    currentSession?.id,
    syncTimelineItems,
    updateSessionMessages,
    updateSessionTimelineMarkers,
  ])

  // 记录上一次 timeline 的"签名"，用于判断是否 append
  const previousTimelineSignatureRef = useRef<{ count: number; tailId: string | number | null }>({
    count: 0,
    tailId: null,
  })

  useEffect(() => {
    const nextSessionId = currentSession?.id || null
    if (previousSessionIdRef.current !== nextSessionId) {
      // M2：切会话时清流式 speaker 状态 + 停所有朗读音频
      // 防止：(1) 上一条会话尾音溢到新会话；(2) 流式 speaker 残留 cursor 状态
      // 注意：必须用**旧** sessionId（previousSessionIdRef 还没被覆盖前），否则
      // 清的是新会话的状态，老会话的 cursor 还残留。
      micButtonRef.current?.cancelRecording?.()
      stripVoiceDraft()
      voiceSentencesRef.current = []
      voiceDraftEditedRef.current = false
      resetTtsStreaming(previousSessionIdRef.current || undefined)
      previousSessionIdRef.current = nextSessionId
      userScrolledUpRef.current = false
      forceScrollToBottomRef.current = true
      previousTimelineSignatureRef.current = { count: 0, tailId: null }
    }
  }, [currentSession?.id, stripVoiceDraft])

  useLayoutEffect(() => {
    const nextSessionId = currentSession?.id || null
    if (previousSessionIdRef.current !== nextSessionId) {
      userScrolledUpRef.current = false
      forceScrollToBottomRef.current = true
      previousTimelineSignatureRef.current = { count: 0, tailId: null }
    }
    if (!forceScrollToBottomRef.current) return
    if (timelineItems.length === 0) return
    const container = messagesContainerRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
  }, [currentSession?.id, timelineItems])

  useEffect(() => {
    if (timelineItems.length === 0) return

    const prevSignature = previousTimelineSignatureRef.current
    const tailItem = timelineItems[timelineItems.length - 1]
    const tailId = tailItem ? (tailItem as any).id ?? null : null
    const nextSignature = {
      count: timelineItems.length,
      tailId,
    }

    // 判断本次变更的"类型"
    const isCountGrew = nextSignature.count > prevSignature.count

    previousTimelineSignatureRef.current = nextSignature

    const rafId = requestAnimationFrame(() => {
      const container = messagesContainerRef.current
      if (!container) return

      const shouldForceScroll = forceScrollToBottomRef.current
      if (shouldForceScroll) {
        forceScrollToBottomRef.current = false
        userScrolledUpRef.current = false
      }

      const distanceFromBottom = container.scrollHeight - container.clientHeight - container.scrollTop

      if (!shouldForceScroll) {
        if (userScrolledUpRef.current && !isCountGrew) return
        if (userScrolledUpRef.current && distanceFromBottom > 200) return
        if (distanceFromBottom < 2) return
      }

      const hasStreaming = messages.some(m => m.isStreaming)
      if (shouldForceScroll || hasStreaming) {
        container.scrollTop = container.scrollHeight
      } else if (typeof container.scrollTo === 'function') {
        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' })
      } else {
        container.scrollTop = container.scrollHeight
      }
    })
    return () => cancelAnimationFrame(rafId)
  }, [timelineItems])

  // 工具卡 expand 入视野改由 RuntimeToolBlock 自己用 scrollIntoView({block:'nearest'})
  // 处理（runtimeBlocks.tsx），直接定位"刚展开的卡"DOM 比 messagesEndRef 稳。

  // ── 第 5 层：DOM reflow 贴底安全网（2026-05-16）─────────────────────
  // 现象：流式结束后，react-syntax-highlighter 异步注入 spans / 图片加载 /
  //   表格 reflow / KaTeX 排版 → DOM 高度继续增长，但 React 不会重渲染，
  //   主 effect (#3) 不会再触发贴底，用户看到"差几十像素没贴底"。
  // 方案：MutationObserver 监听容器子树 DOM 变化，rAF 合并风暴，距底 ≥ 2px
  //   就 instant 跟进。完全脱离 React 时机，只看 DOM 真实状态。
  // 安全：与主 effect 同时贴底也无冲突——两边都把 scrollTop 推到 scrollHeight，
  //   幂等；用户主动上滑 (userScrolledUpRef.current) 时本机制不打扰。
  useEffect(() => {
    const container = messagesContainerRef.current
    if (!container) return
    let rafId = 0

    const pinIfAtBottom = () => {
      // 用户主动上滑（onWheel/onScroll 已标记）→ 立即停手，不打扰阅读历史。
      // 这是唯一保护机制：不再叠加 distance 阈值——流式生成长 markdown 时
      // 单次 mutation 可能把距底从 0 撑到 300-500px，叠 200 阈值会直接锁死。
      // 没上滑就无脑跟到底，幂等贴底无副作用。
      if (userScrolledUpRef.current) return
      const distance = container.scrollHeight - container.clientHeight - container.scrollTop
      if (distance < 2) return
      container.scrollTop = container.scrollHeight
    }

    const reflowCheck = () => {
      rafId = 0
      pinIfAtBottom()
    }

    const schedule = () => {
      if (rafId) return
      rafId = requestAnimationFrame(reflowCheck)
    }

    const mo = new MutationObserver(schedule)
    mo.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
    })
    // 底部区域增高（如任务托盘弹出/展开、输入框换行增高、窗口缩放）会压矮
    // .messages-container 的 clientHeight；浏览器默认保持 scrollTop 不变，
    // 导致最底部的正文被遮挡。用 ResizeObserver 在渲染前同步推回底部（仅在用户
    // 未主动上滑时生效），彻底消除“任务刚建出来把正文盖住”的现象。
    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (!userScrolledUpRef.current) {
            pinIfAtBottom()
          }
        })
      : null
    ro?.observe(container)
    // 异步图片 load 完成后高度撑开但不会触发 MutationObserver，补 capture 监听
    container.addEventListener('load', schedule, true)

    return () => {
      mo.disconnect()
      ro?.disconnect()
      container.removeEventListener('load', schedule, true)
      if (rafId) cancelAnimationFrame(rafId)
    }
  }, [])

  // 在绘制前同步计算输入框高度，并在测量期间锁定父容器 minHeight，
  // 杜绝 textarea 瞬间塌回单行导致上方 .messages-container.scrollTop 被 clamp 跳动。
  useLayoutEffect(() => {
    syncTextareaAutoHeight(inputRef.current, { maxHeight: 150 })
  }, [input, isEmptyStage])

  // 输入框 📎 附件：用户选文件 → 前置 validate → 并发上传 → chip 状态机。
  // attachmentsRef 只含已上传成功的路径数组，传给 useChatSubmitFlow 在 sendMessage 时透传。
  //
  // validateAttachment：图片附件前置校验。
  //
  // 2026-06-02 放宽策略：允许无 vision 模型接收图片附件，理由：
  // 1. 后端 llm_client 层有兜底降级（非 vision 模型会把图片路径作为文本 footer 传给 LLM）
  // 2. image-gen skill 等工具可以让无 vision 模型通过路径转发实现图生图
  // 3. 前端硬拦截会误伤合法场景（用户装了 image-gen skill 但前端不知道）
  //
  // vision 判定优先用后端权威 `model.tags`（来自 /models endpoint，源头是
  // backend/providers/capabilities.py::infer_capabilities）。这样新模型加进 provider
  // 配置后只要后端正则识别就立即生效，前端零改动。拿不到 model 对象时退化到
  // 前端正则（边界场景）。
  const validateAttachment = useCallback((_file: File): string | null => {
    // 放宽：不再拦截图片上传，由后端和 LLM 决定如何处理
    return null
  }, [])
  const { attachments, attachmentsRef, hasUploadingRef, handleChooseFiles, removeAttachment, clearAttachments } = useChatAttachments({
    validateFile: validateAttachment,
  })

  // 发送被防重复 / 防抖 / 发送锁拦下时的用户可见提示。
  // 这些分支以前只 console.warn 就 return，用户看到的是「点了发送什么都没发生」。
  const handleSubmitNotice = useCallback((title: string, desc?: string) => {
    addToast({
      type: 'info',
      title,
      desc: desc ?? '',
      icon: '⚠️',
      urgency: 'medium',
      color: '#f59e0b',
    })
  }, [addToast])

  // 指令面板首次展开时才拉 .lry/workflows 列表。
  // 用 ref 做 once 标记避免 StrictMode / 频繁开关 panel 时重复请求。
  useEffect(() => {
    if (!showCommands || lryWorkflowsFetchedRef.current) return
    lryWorkflowsFetchedRef.current = true
    listLryWorkflows()
      .then((data) => setLryWorkflows(data.items))
      .catch(() => {
        // .lry/ 不存在 / 后端未跑 / 网络错 → 静默，面板不显示项目工作流分组
        setLryWorkflows([])
      })
  }, [showCommands])

  const [currentGoal, setCurrentGoal] = useState<GoalState | null>(null)

  const fetchSessionGoal = useCallback(async () => {
    if (!currentSession?.id) {
      setCurrentGoal(null)
      return
    }
    try {
      const g = await getSessionGoal(currentSession.id)
      setCurrentGoal(g)
    } catch {
      setCurrentGoal(null)
    }
  }, [currentSession?.id])

  // v6 标记式修改的发送前钩子：performMarkedTruncate（见下方定义）依赖
  // useChatSubmitFlow 返回的 refreshSessionState，而钩子又要传进该 hook ——
  // 循环。用 latest-ref 代理解开：hook 拿到稳定引用，真函数在其后每渲染回填。
  const onBeforeSendRef = useRef<(() => Promise<void>) | null>(null)
  const onBeforeSendProxy = useCallback(() => {
    const fn = onBeforeSendRef.current
    return fn ? fn() : Promise.resolve()
  }, [])

  const {
    handleStop,
    handleSubmit: handleSubmitBase,
    askStatesByAskId,
    handleSubmitAskAnswer,
    refreshSessionState,
  } = useChatSubmitFlow({
    input,
    isLoading,
    permissionMode,
    reasoningEffort: (
      currentAgent?.runtime?.type === 'acp' || reasoningOptions.length === 0 || reasoningEffort === 'default'
    )
      ? undefined
      : reasoningEffort,
    contextWindow: (
      currentAgent?.runtime?.type === 'acp' || contextWindowOptions.length < 2
    )
      ? undefined
      : contextWindow,
    currentSession,
    currentAgentId,
    currentAgent,
    agents,
    // submitModel：仅当用户在该会话主动 override 过才有值；为空时不传，
    // 让后端 resolve_call_model_config 走 agent.active_model / global fallback。
    // ACP 角色不混传普通 LLM 模型覆盖，走角色自身的官方原生模型配置。
    selectedModel: currentAgent?.runtime?.type === 'acp' ? '' : submitModel,
    // submitProvider：同 submitModel 语义，与其配对 → 后端按 (model, provider) 严格匹配。
    submitProvider: currentAgent?.runtime?.type === 'acp' ? '' : submitProvider,
    inputRef,
    userScrolledUpRef,
    forceScrollToBottomRef,
    sessionIdRef,
    isSendingRef,
    setInput,
    setShowCommands,
    setIsLoading,
    setExpandedThinking,
    setSessionLoading,
    syncTimelineItems,
    applyStreamEventToMessage,
    onSessionCreated,
    attachmentsRef,
    onClearAttachments: clearAttachments,
    onNotice: handleSubmitNotice,
    onGoalUpdate: setCurrentGoal,
    onRefreshGoal: fetchSessionGoal,
    onPermissionRequest: handlePermissionRequest,
    onClearPermissions: handleClearPermissions,
    onBeforeSend: onBeforeSendProxy,
  })

  // ==== 编辑并重发（v6.1 内联编辑器「发送」，合并原「修改并重新提问」按钮）====
  // 位置约束：必须在 useChatSubmitFlow 之后（performMarkedTruncate 依赖其返回的
  //   refreshSessionState）。
  // 交互：user 消息上的编辑按钮打开内联编辑器（取消/保存/发送）。「发送」=
  //   截断此条之后的所有对话 + 以编辑后的文本重发（原样发送 = 重新生成）。
  //   截断动作复用 onBeforeSend 钩子 —— 在发送流程所有防抖/锁/空文本等 bail
  //   分支通过后才执行，任何"没发出去"的情况都不会误删对话。
  // keep 参数 = messages 数组里被编辑消息的 index（messages[0..idx) 保留）
  // 后端会自动连带保留某 assistant 后的 tool_result/image artifact 行，避免下次
  // LLM 调用 tool_use 配对失败 400。详见 backend/transcript.py:truncate_after。
  const [editingMessage, setEditingMessage] = useState<MessageType | null>(null)
  const editingMessageRef = useRef<MessageType | null>(null)

  const clearEditMark = useCallback(() => {
    editingMessageRef.current = null
    setEditingMessage(null)
  }, [setEditingMessage])

  // 发送前钩子（useChatSubmitFlow 在所有 bail 分支通过后调用）：执行被标记
  // 消息的延迟截断。目标已不在 messages 里（被回滚 / 删除 / 清历史移除）→
  // 无需截断，直接放行发送。截断失败保留标记，由 handleInlineEditSend 统一
  // 识别失败并抛错给内联编辑器。
  const performMarkedTruncate = useCallback(async () => {
    const target = editingMessageRef.current
    if (!target) return
    const sid = currentSession?.id
    if (!sid) {
      clearEditMark()
      return
    }
    const idx = messages.findIndex((m) => m.id === target.id)
    if (idx < 0) {
      clearEditMark()
      return
    }
    await truncateSession(sid, loadedStartOffset + countReconciledBefore(messages, idx))
    // 截断已删掉服务端 [keep..) 的行。cache 里从被编辑条目起所有「从未对账
    // （无 message_seq）」的非 ephemeral 条目，对应的行要么刚被删、要么该轮
    // 停止/出错从未落盘，永远等不到配对——不立即清掉会被 buildSessionMessages
    // 当 in-flight/partial 原位保留成幽灵消息，重发后界面出现两条一样的消息。
    writeSessionChatMessages(sid, (prev) => prev.filter((m, i) => (
      m.ephemeral || i < idx || hasReconciledMessageSeq(m)
    )))
    syncTimelineItems(sid)
    await refreshSessionState(sid)
    clearEditMark()
  }, [currentSession?.id, messages, loadedStartOffset, clearEditMark, refreshSessionState, syncTimelineItems])

  // 内联编辑器「发送」：置标记 → 走正常发送流（override 文本，不碰输入框草稿）
  // → onBeforeSend 在 bail 分支全过后执行截断。await 返回后若标记还在，说明
  // 发送在 onBeforeSend 之前/之中被拦下（防抖/发送锁/命令模板/截断失败）——
  // 清标记并抛错，编辑器保持打开、错误上屏，用户可直接重试（截断没发生）。
  // 截断成功但后续发送失败的情况：标记已清，重试时 idx<0 自动跳过截断。
  const handleInlineEditSend = useCallback(async (message: MessageType, newText: string) => {
    if (!currentSession?.id || isLoading) throw new Error(t('chatx.chat.busyCannotSend'))
    editingMessageRef.current = message
    setEditingMessage(message)
    try {
      await handleSubmitBase(undefined, newText)
      if (editingMessageRef.current?.id === message.id) {
        clearEditMark()
        throw new Error(t('chatx.chat.sendBlockedRetry'))
      }
    } catch (e) {
      if (editingMessageRef.current?.id === message.id) clearEditMark()
      throw e
    }
  }, [currentSession?.id, isLoading, handleSubmitBase, clearEditMark, t])

  // 标记目标被回滚 / 删除 / 清历史等操作移走后，标记态残留会让高亮指向空——
  // 监听 messages 变化兜底清除（发送流程内的清除已在 performMarkedTruncate 做）。
  useEffect(() => {
    if (!editingMessage) return
    if (messages.length > 0 && !messages.some((m) => m.id === editingMessage.id)) {
      clearEditMark()
    }
  }, [editingMessage, messages, clearEditMark])

  // 切会话：标记不跨会话保留
  useEffect(() => {
    clearEditMark()
  }, [currentSession?.id, clearEditMark])

  // latest-ref 回填（见上方 onBeforeSendProxy 注释）
  onBeforeSendRef.current = performMarkedTruncate

  const handleSessionMessageAdded = useCallback((sid: string, event: { payload: Record<string, unknown> }) => {
    if (event.payload.source !== 'cron_subagent') return
    void refreshSessionState(sid).catch(() => null)
  }, [refreshSessionState])

  const handleSessionFullSnapshot = useCallback((sid: string) => (
    refreshSessionState(sid).then(() => undefined)
  ), [refreshSessionState])

  useDispatchEventConsumer(currentSession?.id, {
    onMessageAdded: handleSessionMessageAdded,
    onFullSnapshot: handleSessionFullSnapshot,
  })

  // wrap handleSubmit：仅做上传中拦截与语音收尾；附件清空交由 useChatSubmitFlow
  // 在通过所有发送锁/防抖/bail 校验、真正落入发送态时执行（避免被拦下时误删图片）。
  const handleSubmit = useCallback((event?: FormEvent, messageOverride?: string) => {
    const isComposerSubmit = messageOverride === undefined
    if (isComposerSubmit && hasUploadingRef.current) {
      handleSubmitNotice(t('chatx.chat.uploadingTitle'), t('chatx.chat.uploadingDesc'))
      return
    }
    // 底部输入框发送时，若有上方残留的原地编辑状态，自动收起退出
    if (editingMessageRef.current) {
      clearEditMark()
    }
    const wasRecording = isComposerSubmit && (
      micButtonRef.current?.isRecording() || micButtonRef.current?.isLoading()
    )
    const text = messageOverride ?? inputValueRef.current
    if (isComposerSubmit) {
      micButtonRef.current?.cancelRecording?.()
      voiceDraftRef.current = ''
      voiceDraftEditedRef.current = false
      voiceSentencesRef.current = []
    }
    return handleSubmitBase(
      event,
      wasRecording ? text : messageOverride,
      { fromComposer: isComposerSubmit },
    )
  }, [handleSubmitBase, clearEditMark, handleSubmitNotice, t])

  const activePendingAsk = useMemo(
    () => findActivePendingAsk(messages, askStatesByAskId),
    [messages, askStatesByAskId],
  )
  const isWaitingAskChoice = Boolean(activePendingAsk)

  // canSubmit 策略：
  // - 有文字 OR 有至少一个已上传成功的附件 → 允许发送
  // - 任一附件正在 uploading 时 → 禁用（防止用户在 attachmentsRef 还是空数组时裸发，
  //   导致首次附带图片消息失败，只有重发才成功的已知复现场景）
  const hasOkAttachment = attachments.some((a) => a.status === 'ok')
  const hasUploadingAttachment = attachments.some((a) => a.status === 'uploading')
  const canSubmit = Boolean(
    (input.trim() || hasOkAttachment) && !hasUploadingAttachment
  )

  useEffect(() => {
    void fetchSessionGoal()
  }, [fetchSessionGoal])

  // 消费来自议事厅的一键派单：等目标单聊会话激活且加载完毕后再填框或立即发送，杜绝切会话竞态
  const consumedHandoffIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (!pendingHandoff) return
    if (consumedHandoffIdRef.current === pendingHandoff.id) return
    if (currentSession?.id !== pendingHandoff.sessionId) return
    if (isSessionLoading || isLoading) return
    consumedHandoffIdRef.current = pendingHandoff.id
    onConsumeHandoff?.(pendingHandoff.id)
    if (pendingHandoff.autoSend) {
      void handleSubmit(undefined, pendingHandoff.text)
    } else {
      setInput(pendingHandoff.text)
      requestAnimationFrame(() => {
        const el = inputRef.current
        if (!el) return
        el.focus()
        const end = el.value.length
        el.setSelectionRange(end, end)
      })
    }
  }, [currentSession?.id, handleSubmit, isLoading, isSessionLoading, onConsumeHandoff, pendingHandoff, setInput])

  const mention = useMentionController({
    textareaRef: inputRef,
    input,
    onInputChange: setInput,
  })

  // 顶部工具栏 @ 按钮：在光标位置插 @ 触发 mention dropdown。
  // detectMention 要求 @ 前是空白或开头，所以前一字符非空白时自动补一个空格。
  const handleInsertMention = useCallback(() => {
    const ta = inputRef.current
    if (!ta) return
    const cursor = ta.selectionStart ?? input.length
    const before = input.slice(0, cursor)
    const after = input.slice(cursor)
    const needsSpace = before.length > 0 && !/\s$/.test(before)
    const inserted = needsSpace ? ' @' : '@'
    const next = `${before}${inserted}${after}`
    setInput(next)
    // 把光标放在 @ 之后；setInput 后下一帧 DOM 已更新
    requestAnimationFrame(() => {
      const node = inputRef.current
      if (!node) return
      node.focus()
      const pos = before.length + inserted.length
      node.setSelectionRange(pos, pos)
    })
  }, [input, inputRef])

  const handleEnsureSession = useCallback(async (): Promise<string> => {
    if (currentSession?.id) return currentSession.id
    const effectiveAid = currentSession?.agent_id || currentAgentId || 'default'
    const agentName = agents?.find((a) => a.id === effectiveAid)?.name || t('chat.msg.assistantFallback')
    const title = formatChatSessionTitle(effectiveAid, agentName, locale)
    const session = await createSession(title, effectiveAid)
    onSessionCreated?.(session)
    return session.id
  }, [currentSession?.id, currentSession?.agent_id, currentAgentId, agents, onSessionCreated, t, locale])

  const handleMentionSelect = useCallback((item: ScopeItem) => {
    mention.handleSelect(item)
  }, [mention])

  const handleMentionSelectAgent = useCallback((agent: Agent) => {
    mention.handleSelectAgent(agent)
  }, [mention])

  const {
    handleKeyDown: rawHandleKeyDown,
    selectCommand,
    handleInputChange,
    handleToggleModelPicker,
  } = useChatInteractions({
    input,
    inputRef,
    handleSubmit,
    setInput,
    setShowCommands,
    setShowModelPicker,
  })

  const canSteerAcp = Boolean(
    currentAgent?.runtime?.type === 'acp'
    && isLoading
    && currentSession?.id
    && input.trim().length > 0
  )

  const handleSteerAcp = useCallback(async () => {
    const sid = currentSession?.id
    const agentId = currentAgent?.id
    const text = input.trim()
    if (!sid || !agentId || !text || acpSteering || currentAgent?.runtime?.type !== 'acp') return
    setAcpSteering(true)
    try {
      await steerAcpSession(sid, text, agentId)
      setInput('')
    } catch (err) {
      addToast({
        type: 'info',
        title: t('chatx.chat.steerNotDelivered'),
        desc: err instanceof Error ? err.message : String(err),
        icon: '⚠️',
        urgency: 'medium',
        color: '#d97706',
      })
    } finally {
      setAcpSteering(false)
    }
  }, [currentSession?.id, currentAgent?.id, currentAgent?.runtime?.type, input, acpSteering, setInput, addToast, t])

  // 包一层：mention dropdown 打开时拦截方向键/回车交给它；ACP 运行中按回车直接实时插话引导。
  const handleKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention.handleKeyDownIntercept(e)) return
    if (
      e.key === 'Enter'
      && !e.shiftKey
      && !e.nativeEvent.isComposing
      && canSteerAcp
    ) {
      e.preventDefault()
      void handleSteerAcp()
      return
    }
    rawHandleKeyDown(e)
  }, [mention, rawHandleKeyDown, canSteerAcp, handleSteerAcp])

  // v4 (2026-05-22) L2 原地编辑：调 editSessionMessage 修改磁盘 + 重拉 session 刷新前端。
  // 与 handleInlineEditSend（截断+重发）严格区分：本方法不动后续对话。
  // 入参 message 用来定位 visible_index（messages 数组里的 index）；payload 已由
  // InplaceMessageEditor 组装好（user → {content}；assistant → {block_patches}）。
  const handleInplaceEditMessage = useCallback(async (message: MessageType, payload: EditMessagePayload) => {
    const sid = currentSession?.id
    if (!sid || isLoading) {
      throw new Error(t('chatx.chat.busyCannotEdit'))
    }
    const idx = messages.findIndex((m) => m.id === message.id)
    if (idx < 0) {
      throw new Error(t('chatx.chat.messageNotFound'))
    }
    const result = await editSessionMessage(sid, loadedStartOffset + idx, payload)
    // refreshSessionState 会重拉 messages 并刷新 store，保证编辑后立即可见
    await refreshSessionState(sid)
    if (result.status === 'noop') {
      // 后端认为没改（内容相同 / 越界等）—— 不当错，但给用户一个轻提示
      addToast({
        type: 'info',
        title: t('chatx.chat.notModifiedTitle'),
        desc: result.reason || t('chatx.chat.noContentChange'),
        icon: '✏️',
        urgency: 'low',
        color: '#6b7280',
      })
    }
  }, [currentSession?.id, isLoading, messages, loadedStartOffset, refreshSessionState, addToast, t])

  const handleRollbackToMessage = useCallback(async (message: MessageType) => {
    const sid = currentSession?.id
    if (!sid || isLoading) return
    const idx = messages.findIndex((m) => m.id === message.id)
    if (idx < 0) return
    const confirmed = await confirmAction(
      t('chatx.chat.rollbackConfirmTitle'),
      t('chatx.chat.rollbackConfirmBody'),
      'danger',
      t('chatx.chat.rollbackConfirmAction'),
    )
    if (!confirmed) return
    try {
      await truncateSession(sid, loadedStartOffset + countReconciledBefore(messages, idx))
      // 与 handleInlineEditSend 同款孤儿清理：截断后 [idx..) 的无 seq 条目
      // 对应的行已被删，不清会残留成幽灵消息。
      writeSessionChatMessages(sid, (prev) => prev.filter((m, i) => (
        m.ephemeral || i < idx || hasReconciledMessageSeq(m)
      )))
      syncTimelineItems(sid)
      await refreshSessionState(sid)
      // 被回滚的区间可能覆盖修改标记的目标条目 —— 直接清标记防高亮悬空
      if (editingMessageRef.current && editingMessageRef.current.id === message.id) {
        clearEditMark()
      }
    } catch (error: any) {
      addToast({
        type: 'info',
        title: t('chatx.chat.rollbackFailedTitle'),
        desc: error?.message || t('chatx.chat.rollbackFailedDesc'),
        icon: '⚠️',
        urgency: 'medium',
        color: '#ef4444',
      })
    }
  }, [currentSession?.id, isLoading, messages, loadedStartOffset, confirmAction, refreshSessionState, addToast, syncTimelineItems, clearEditMark, t])

  // v5 (2026-05-26) 单条删除：对齐 Cherry "选哪条删哪条"。
  // - user 普通消息：仅删该行
  // - assistant turn：连带删紧随其后的 tool_result/image artifact 行（避免孤儿 tool_use）
  // - 之后的对话原样保留，破坏性介于"原地编辑"（0）和"回滚"（删此条及之后所有）之间
  const handleDeleteMessage = useCallback(async (message: MessageType) => {
    const sid = currentSession?.id
    if (!sid || isLoading) return
    const idx = messages.findIndex((m) => m.id === message.id)
    if (idx < 0) return
    const isAssistant = message.role === 'assistant'
    const desc = isAssistant
      ? t('chatx.chat.deleteAssistantBody')
      : t('chatx.chat.deleteUserBody')
    const confirmed = await confirmAction(
      t('chatx.chat.deleteConfirmTitle'),
      desc,
      'danger',
      t('chatx.chat.deleteConfirmAction'),
    )
    if (!confirmed) return
    try {
      const result = await deleteSessionMessage(sid, loadedStartOffset + idx)
      await refreshSessionState(sid)
      if (result.status === 'noop') {
        addToast({
          type: 'info',
          title: t('chatx.chat.notDeletedTitle'),
          desc: result.reason || t('chatx.chat.notDeletedDesc'),
          icon: '⚠️',
          urgency: 'medium',
          color: '#ef4444',
        })
      } else if (editingMessageRef.current?.id === message.id) {
        // 删掉的正是编辑重发标记的目标 → 清标记防高亮悬空
        clearEditMark()
      }
    } catch (error: any) {
      addToast({
        type: 'info',
        title: t('chatx.chat.deleteFailedTitle'),
        desc: error?.message || t('chatx.chat.deleteFailedDesc'),
        icon: '⚠️',
        urgency: 'medium',
        color: '#ef4444',
      })
    }
  }, [currentSession?.id, isLoading, messages, loadedStartOffset, confirmAction, refreshSessionState, addToast, clearEditMark, t])

  const slashCommands = useMemo(() => getChatSlashCommands(locale), [locale])

  // 共创画布 V1：把当前单聊会话的工具产出/多图/HTML 代码块同步至右侧画布仓库
  // 历史加载阶段静默水合（autoOpenNewLive=false），流式新产出时自动滑出画布。
  useEffect(() => {
    if (!activeSessionId || isSessionLoading) return
    const { items, signature } = extractCanvasArtifactsFromChatMessages(messages, {
      sessionId: activeSessionId,
      agents,
      defaultAgent: currentAgent,
    })
    useCanvasStore.getState().syncExtractedArtifacts(activeSessionId, items, {
      autoOpenNewLive: isLoading && !isLoadingOlderHistory,
      signature,
    })
  }, [activeSessionId, agents, currentAgent, isLoading, isLoadingOlderHistory, isSessionLoading, messages])

  // 共创画布反向引用：结构化引用已作为简洁胶囊挂在输入框上方，这里仅聚焦输入框；纯文本兜底才写回正文
  const pendingCanvasQuote = useCanvasStore((s) => s.pendingQuote)
  useEffect(() => {
    if (!pendingCanvasQuote || !activeSessionId || pendingCanvasQuote.scopeKey !== activeSessionId) {
      return
    }
    const { nonce, text, ref } = pendingCanvasQuote
    useCanvasStore.getState().consumeComposerQuote(activeSessionId, nonce)
    if (!ref) {
      setInput((prev) => {
        const trimmed = prev.trim()
        if (!trimmed) return text
        if (prev.includes(text.trim())) return prev
        return `${text}\n${prev}`
      })
    }
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
    })
  }, [activeSessionId, pendingCanvasQuote, setInput])

  return (
    <div
      className={`chat-container${isEmptyStage ? ' chat-container--empty' : ''}`}
      data-canvas-scope={activeSessionId || ''}
      data-canvas-session={activeSessionId || ''}
      onDragOver={(e) => {
        if (hasDraggedFiles(e.dataTransfer)) {
          e.preventDefault()
        }
      }}
      onDrop={(e) => {
        if (hasDraggedFiles(e.dataTransfer)) {
          e.preventDefault()
        }
      }}
    >
      {!backendOnline && (
        <div className="offline-banner">
          <span className="offline-dot"></span>
          {t('chat.offlineBanner', { hostPort: API_HOST_PORT })}
        </div>
      )}

      <GoalBar
        sessionId={currentSession?.id || null}
        goalState={currentGoal}
        onRefreshGoal={fetchSessionGoal}
        onResumeGoal={() => {
          void handleSubmit(undefined, '/goal resume')
        }}
      />

      <ChatTimeline
        timelineItems={timelineItems}
        currentAgent={currentAgent}
        copiedId={copiedId}
        expandedThinking={expandedThinking}
        expandedToolCalls={expandedToolCalls}
        inputRef={inputRef}
        messagesContainerRef={messagesContainerRef}
        messagesEndRef={messagesEndRef}
        userScrolledUpRef={userScrolledUpRef}
        setInput={setInput}
        setExpandedThinking={setExpandedThinking}
        setExpandedToolCalls={setExpandedToolCalls}
        copyContent={copyContent}
        getMessageSourceAgent={getMessageSourceAgent}
        askStatesByAskId={askStatesByAskId}
        onSubmitAskAnswer={handleSubmitAskAnswer}
        onInplaceEditMessage={handleInplaceEditMessage}
        onSendEditMessage={handleInlineEditSend}
        editingMessageId={editingMessage?.id ?? null}
        onRollbackToMessage={handleRollbackToMessage}
        onDeleteMessage={handleDeleteMessage}
        isBusy={isLoading}
        isSessionLoading={isSessionLoading}
        showLoadingSkeleton={showLoadingSkeleton}
        hasRemoteMoreHistory={hasRemoteMoreHistory}
        remoteHiddenCount={remoteHiddenCount}
        isLoadingOlderHistory={isLoadingOlderHistory}
        onLoadOlderHistory={loadOlderHistory}
        sessionId={currentSession?.id || null}
        userTitle={userTitle}
      />

      {mention.state.open && (
        <MentionDropdown
          query={mention.state.query}
          anchor={mention.state.anchor}
          onSelect={handleMentionSelect}
          onClose={mention.handleClose}
          agents={agents}
          currentAgentId={currentAgentId}
          onSelectAgent={handleMentionSelectAgent}
        />
      )}

      <ChatInputComposer
        isEmptyStage={isEmptyStage}
        emptyStartersSlot={isEmptyStage && !showCommands ? (
          <ChatEmptyStarters onSelect={handleSelectEmptyStarter} />
        ) : null}
        trayLeftSlot={(
          <WorkspaceBar
            sessionId={currentSession?.id || null}
            isBusy={isLoading}
            onEnsureSession={handleEnsureSession}
          />
        )}
        commandsPanel={showCommands ? (
            <ChatCommandsPanel
              commands={slashCommands}
              filter={input}
              onClose={() => setShowCommands(false)}
              onSelect={selectCommand}
              lryWorkflows={(lryWorkflows ?? []).map((w) => ({
                name: w.name,
                description: w.description,
              }))}
              onSelectLryWorkflow={(name) => {
                // 跟内置 slash 选中逻辑一致：把 `/name ` 塞回输入框，用户续写任务。
                // 实际工作流加载在 handleSubmit 的 tryInjectLryWorkflow 里做，这里只改 UI。
                setInput(`/${name} `)
                setShowCommands(false)
                inputRef.current?.focus()
              }}
            />
          ) : null}
        attachmentsSlot={(
          <>
            <CanvasQuoteChips scopeKey={activeSessionId} />
            <ChatAttachmentChips attachments={attachments} onRemove={removeAttachment} />
          </>
        )}
        onPasteFiles={handleChooseFiles}
        onDropFiles={handleChooseFiles}
        inputRef={inputRef}
        input={input}
        onInputChange={handleInputChange}
        onKeyDown={handleKeyDown}
        placeholder={
          isWaitingAskChoice
            ? t('chat.placeholder.askChoice')
            : currentAgent?.runtime?.type === 'acp' && isLoading
            ? t('chat.placeholder.acpSteer', { name: currentAgentName || '' })
            : getChatInputPlaceholder(permissionMode, {
              isEmpty: isEmptyStage,
              agentName: currentAgentName,
              locale,
            })
        }
        bottomToolbar={(
          <ChatInputBottomToolbar
            sessionId={currentSession?.id || null}
            currentAgent={currentAgent}
            leftActions={(
              <ChatInputTopToolbar
                onInsertMention={handleInsertMention}
                mentionActive={mention.state.open}
                onChooseFiles={handleChooseFiles}
              />
            )}
            selectedInputMode={permissionMode}
            currentModelMeta={currentModelMeta}
            customModels={customModels}
            loadingModels={loadingModels}
            selectedModel={selectedModel}
            selectedProvider={selectedProvider}
            showModelPicker={showModelPicker}
            modelBtnRef={modelBtnRef}
            pickerPanelRef={pickerPanelRef}
            getModelProvider={getModelProvider}
            isLoading={isLoading}
            isWaitingAskChoice={isWaitingAskChoice}
            canSubmit={canSubmit}
            onToggleModelPicker={handleToggleModelPicker}
            onSelectCustomModel={switchCustomModel}
            onOpenModelSettings={openModelSettings}
            reasoningEffort={reasoningEffort}
            contextWindow={contextWindow}
            onSelectModelTuning={handleSelectModelTuning}
            onSelectInputMode={setPermissionMode}
            onOpenPermissionSettings={handleOpenPermissionSettings}
            onStop={() => {
              if (currentAgent?.runtime?.type === 'acp' && currentSession?.id) {
                void cancelAcpSession(currentSession.id, currentAgent.id).catch(() => {})
              }
              handleStop()
            }}
            onSubmit={handleSubmit}
            canSteer={canSteerAcp}
            steering={acpSteering}
            onSteer={() => { void handleSteerAcp() }}
            onVoiceTranscription={handleVoiceTranscription}
            onVoiceError={handleVoiceError}
            onVoiceDraft={handleVoiceDraft}
            onVoicePolished={handleVoicePolished}
            micButtonRef={micButtonRef}
          />
        )}
        guardianDialog={activePermissionRequest ? (
          <ToolPermissionCard
            request={activePermissionRequest}
            pendingCount={activeSessionPermissionCount}
            submitting={permissionSubmitting}
            onDecision={(decision) => { void handlePermissionDecision(decision) }}
          />
        ) : null}
        tasksAnchorSlot={<div ref={setTasksInputAnchor} className="inline-tasks-anchor" />}
      />

      {confirmDialog}
      {alertDialog}

      {/* InlineTasksPanel 单实例 + Portal 单锚点（输入框上方）。
          见上方 tasksInputAnchor 注释里的"双锚点改单锚点"原因——杜绝 Portal container
          切换导致的 unmount/remount，列表始终贴输入框稳定渲染。 */}
      {currentSession?.id && tasksInputAnchor && createPortal(
        <InlineTasksPanel sid={currentSession.id} />,
        tasksInputAnchor,
      )}
    </div>
  )
})

export default memo(Chat)
