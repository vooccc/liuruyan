import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  AlertTriangle,
  AtSign,
  Check,
  ChevronDown,
  Columns,
  CornerDownRight,
  EyeOff,
  GitBranch,
  GitMerge,
  ListOrdered,
  Paperclip,
  Shield,
  ShieldOff,
  Sparkles,
  Square,
  X,
} from 'lucide-react'
import type { ReactNode } from 'react'
import type { Agent, CollabComposerMode, Model } from '../api/chat'
import type { ActiveModelView } from '../api/providers'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import ChatAttachmentChips from './ChatAttachmentChips'
import {
  getLocalizedExecutionPermissionOption,
  getLocalizedExecutionPermissionOptions,
  type ExecutionPermissionMode,
} from './chatInputModes'
import { useI18n } from '../i18n'
import { extractDraggedFiles, hasDraggedFiles } from './ChatInputComposer'
import { CollabTeamModelsButton } from './CollabAgentModelSwitcher'
import CollabSpeakerPicker, { CollabSpeakerTrigger } from './CollabSpeakerPicker'
import {
  extractCollabMentions,
  findActiveCollabMention,
  formatCollabModelShortName,
  type ActiveCollabMention,
} from './collabRuntime'
import { SendGlyph } from './conversationUi'
import type { ChatAttachment } from './useChatAttachments'
import WorkspaceBar from './WorkspaceBar'
import { syncTextareaAutoHeight } from '../utils/textareaAutoResize'

interface CollabInputComposerProps {
  input: string
  isChatting: boolean
  /** 场景已散会（scene_update is_active=false）：禁输入禁发送 */
  disabled?: boolean
  placeholder: string
  sendLabel: string
  stopLabel: string
  /** 当前协作会话的真实 sessionId（供顶部工作区与 Git 分支栏绑定） */
  sessionId?: string | null
  /** 当前场景的参与者 id（候选池） */
  participants: string[]
  /** 全角色目录（lookup name/avatar） */
  agents: Agent[]
  /** 议事厅内模型目录与各角色当前模型（用于托盘「角色模型」快捷切换与 @提及 预览） */
  availableModels?: Model[]
  loadingModels?: boolean
  modelCatalogError?: string | null
  onRefreshModels?: () => void
  agentModels?: Record<string, ActiveModelView>
  savingModelAgentId?: string | null
  onChangeAgentModel?: (agentId: string, model: string, providerId: string) => void
  /** 已指定的发言序列（粘性，由 CollabChat 持有） */
  speakers: string[]
  /** 当前底部主输入框发言模式：sequential=依次轮答 | parallel=并行盲答多视角 */
  collabMode: CollabComposerMode
  /** 可选自主协作模式（后台事件驱动自主分工、互助、等待与交付） */
  autonomousMode?: boolean
  onAutonomousModeChange?: (next: boolean) => void
  /** 自主协作预检态：即将统筹的主理人姓名、参与人数与阻塞原因 */
  autonomousLeadName?: string | null
  autonomousMemberCount?: number
  autonomousBlockReason?: 'min_members' | 'need_lead' | 'has_attachments' | null
  /** 纯净盲审开关：开启后屏蔽角色历史长期记忆（MEMORY.md）与跨会话感知 */
  cleanBlind?: boolean
  onCleanBlindChange?: (next: boolean) => void
  /** 执行权限档位（与单聊一致：readonly | confirm | auto） */
  permissionMode?: ExecutionPermissionMode
  onPermissionModeChange?: (next: ExecutionPermissionMode) => void
  /** 并行盲答/独立泳道默认只读调研护栏（防止多角色并发写坏同一工作区） */
  blindReadOnlyGuard?: boolean
  onBlindReadOnlyGuardChange?: (next: boolean) => void
  /** 每泳道独立 Git Worktree 沙箱并跑开关 */
  worktreeSandbox?: boolean
  onWorktreeSandboxChange?: (next: boolean) => void
  /** 变更前确认模式的内联工具审批卡片 */
  permissionDialog?: ReactNode
  /** 待发送附件列表（选文件 / 粘贴截图 / 拖拽文件统一进此状态） */
  attachments?: ChatAttachment[]
  hasUploadingAttachments?: boolean
  onChooseFiles?: (files: FileList | File[] | null) => void
  onRemoveAttachment?: (id: string) => void
  /** 上方是否存在尚未合流的独立并行泳道（底部主输入框发言将自动合流） */
  hasActiveParallelWave?: boolean
  /** 定向追问目标角色（一次性覆盖，发送后自动清空，不改粘性模式） */
  followUpAgent?: Agent | null
  onClearFollowUp?: () => void
  /** 挂在输入框上方的结构化画布引用胶囊插槽 */
  canvasQuotesSlot?: ReactNode
  /** 递增即主动聚焦输入框（如点击卡片「追问」后） */
  focusSignal?: number
  onCollabModeChange: (next: CollabComposerMode) => void
  onSpeakersChange: (next: string[]) => void
  onInputChange: (value: string) => void
  onSend: () => void
  onStop: () => void
}

const TEXTAREA_MAX_HEIGHT = 150

/**
 * 底栏自适应收拢阶梯（从宽松到紧凑，逐级将次要胶囊文字收拢为小图标，彻底杜绝孤立按钮掉至第二行）：
 *   0: 全展开默认间距
 *   1: 紧凑间距/字号（所有文字仍保留）
 *   2: 「只读护栏 / 沙箱并跑 / 直写主区」先缩为小图标胶囊 [盾牌 ▾]
 *   3: 「纯净盲审」缩为图标按钮
 *   4: 「指定发言」（未选时）缩为图标按钮（已选时隐藏「编辑」提示）
 *   5: 右侧执行权限（「自动执行 / 变更前确认 / 只读分析」）缩为小图标
 *   6: 超窄兜底：「依次轮答 | 并行盲答」缩为图标，已选发言人胶囊允许截断
 */
const TOOLBAR_COMPACT_LEVELS = ['0', '1', '2', '3', '4', '5', '6'] as const
type ToolbarCompactLevel = (typeof TOOLBAR_COMPACT_LEVELS)[number]

function measureToolbarFits(
  toolbarEl: HTMLDivElement,
  leftEl: HTMLDivElement,
  rightEl: HTMLDivElement,
): boolean {
  const toolbarRect = toolbarEl.getBoundingClientRect()
  // JSDOM 或隐藏态（宽度为 0）：保持默认完整态，不做盲目折叠
  if (toolbarRect.width <= 0) return true

  const leftRect = leftEl.getBoundingClientRect()
  const rightRect = rightEl.getBoundingClientRect()

  // 仅统计左侧真实流内按钮（跳过隐藏 file input 与 position:absolute 弹层），
  // 确保打开「指定发言」或「只读护栏」浮层时绝不误判溢出。
  let contentRight = leftRect.left
  for (let i = 0; i < leftEl.children.length; i += 1) {
    const child = leftEl.children[i] as HTMLElement
    if (!child.hasAttribute('data-toolbar-item')) continue
    const rect = child.getBoundingClientRect()
    if (rect.width <= 0) continue
    if (rect.right > contentRight) {
      contentRight = rect.right
    }
  }

  const maxAllowedRight = Math.min(leftRect.right, rightRect.left)
  return contentRight <= maxAllowedRight + 0.5 && rightRect.right <= toolbarRect.right + 0.5
}

type ParallelPolicyKey = 'readonly' | 'sandbox' | 'direct'

interface ParallelPolicyOption {
  key: ParallelPolicyKey
  label: string
  description: string
  accent: 'readonly' | 'confirm' | 'auto'
  icon: typeof Shield
}

/**
 * 协作模式输入框（多人聊天）。
 *
 * 布局：
 *   ┌─────────────────────────────────┐
 *   │ [↳ 定向追问 · 如烟大帝      ×] │  (可选：点击卡片「追问」时出现)
 *   │ <textarea, multi-line, autogrow> │
 *   ├─────────────────────────────────┤
 *   │ [轮答|盲答] [@指定发言]   [发送] │
 *   └─────────────────────────────────┘
 */
export default function CollabInputComposer({
  input,
  isChatting,
  disabled = false,
  placeholder,
  sendLabel,
  stopLabel,
  sessionId = null,
  participants,
  agents,
  availableModels = [],
  loadingModels = false,
  modelCatalogError = null,
  onRefreshModels,
  agentModels,
  savingModelAgentId = null,
  onChangeAgentModel,
  speakers,
  collabMode,
  autonomousMode = false,
  onAutonomousModeChange,
  autonomousLeadName = null,
  autonomousMemberCount = 0,
  autonomousBlockReason = null,
  cleanBlind = false,
  onCleanBlindChange,
  permissionMode = 'auto',
  onPermissionModeChange,
  blindReadOnlyGuard = true,
  onBlindReadOnlyGuardChange,
  worktreeSandbox = false,
  onWorktreeSandboxChange,
  permissionDialog,
  attachments = [],
  hasUploadingAttachments = false,
  onChooseFiles,
  onRemoveAttachment,
  hasActiveParallelWave = false,
  followUpAgent = null,
  onClearFollowUp,
  canvasQuotesSlot,
  focusSignal = 0,
  onCollabModeChange,
  onSpeakersChange,
  onInputChange,
  onSend,
  onStop,
}: CollabInputComposerProps) {
  const { locale, t } = useI18n()
  const canParallel = participants.length >= 2
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const composerShellRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const toolbarLeftRef = useRef<HTMLDivElement>(null)
  const toolbarRightRef = useRef<HTMLDivElement>(null)
  const lastShellWidthRef = useRef<number>(-1)
  const dragDepthRef = useRef(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [policyPickerOpen, setPolicyPickerOpen] = useState(false)
  const policyPickerRef = useRef<HTMLDivElement>(null)
  const [permPickerOpen, setPermPickerOpen] = useState(false)
  const permPickerRef = useRef<HTMLDivElement>(null)
  const [isDragOver, setIsDragOver] = useState(false)
  const [activeMention, setActiveMention] = useState<ActiveCollabMention | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)

  const executionPermissionOptions = useMemo(
    () => getLocalizedExecutionPermissionOptions(locale),
    [locale],
  )
  const selectedPermOption = useMemo(
    () => getLocalizedExecutionPermissionOption(permissionMode, locale),
    [locale, permissionMode],
  )
  const SelectedPermIcon = selectedPermOption.icon

  const allParallelPolicyOptions = useMemo<ParallelPolicyOption[]>(
    () => [
      {
        key: 'readonly',
        label: t('collab.composer.policy.readonly.label'),
        description: t('collab.composer.policy.readonly.desc'),
        accent: 'readonly',
        icon: Shield,
      },
      {
        key: 'sandbox',
        label: t('collab.composer.policy.sandbox.label'),
        description: t('collab.composer.policy.sandbox.desc'),
        accent: 'confirm',
        icon: GitBranch,
      },
      {
        key: 'direct',
        label: t('collab.composer.policy.direct.label'),
        description: t('collab.composer.policy.direct.desc'),
        accent: 'auto',
        icon: ShieldOff,
      },
    ],
    [t],
  )

  const parallelPolicyOptions = useMemo(
    () =>
      allParallelPolicyOptions.filter((opt) =>
        opt.key === 'sandbox' ? Boolean(onWorktreeSandboxChange) : Boolean(onBlindReadOnlyGuardChange),
      ),
    [allParallelPolicyOptions, onBlindReadOnlyGuardChange, onWorktreeSandboxChange],
  )
  const parallelPolicyKey: ParallelPolicyKey = worktreeSandbox
    ? 'sandbox'
    : blindReadOnlyGuard
      ? 'readonly'
      : 'direct'
  const selectedParallelPolicy =
    parallelPolicyOptions.find((opt) => opt.key === parallelPolicyKey)
    || allParallelPolicyOptions.find((opt) => opt.key === parallelPolicyKey)
    || allParallelPolicyOptions[0]
  const SelectedPolicyIcon = selectedParallelPolicy.icon
  const showParallelPolicy =
    !autonomousMode && parallelPolicyOptions.length > 0 && (collabMode === 'parallel' || hasActiveParallelWave)
  const speakersKey = speakers.join(',')

  const syncToolbarCompactLevel = useCallback(() => {
    const toolbarEl = toolbarRef.current
    const leftEl = toolbarLeftRef.current
    const rightEl = toolbarRightRef.current
    if (!toolbarEl || !leftEl || !rightEl) return

    const shellWidth = composerShellRef.current?.getBoundingClientRect().width
      ?? toolbarEl.getBoundingClientRect().width
    lastShellWidthRef.current = Math.round(shellWidth * 2) / 2

    const width = toolbarEl.getBoundingClientRect().width
    if (width <= 0) {
      toolbarEl.dataset.compact = '0'
      return
    }

    let chosen: ToolbarCompactLevel = TOOLBAR_COMPACT_LEVELS[TOOLBAR_COMPACT_LEVELS.length - 1]
    for (const level of TOOLBAR_COMPACT_LEVELS) {
      toolbarEl.dataset.compact = level
      if (measureToolbarFits(toolbarEl, leftEl, rightEl)) {
        chosen = level
        break
      }
    }
    toolbarEl.dataset.compact = chosen
  }, [])

  // 根据底栏真实可用宽度在绘制前同步选定最小收拢阶梯，避免「只读护栏」先掉行再缩成小图标
  useLayoutEffect(() => {
    syncToolbarCompactLevel()
  }, [
    syncToolbarCompactLevel,
    autonomousMode,
    showParallelPolicy,
    selectedParallelPolicy.key,
    permissionMode,
    speakersKey,
    agents,
    isChatting,
    onChooseFiles,
    onCleanBlindChange,
    onPermissionModeChange,
  ])

  useEffect(() => {
    const observeTarget = composerShellRef.current ?? toolbarRef.current
    if (!observeTarget) return undefined

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        const currentWidth = observeTarget.getBoundingClientRect().width
        const rounded = Math.round(currentWidth * 2) / 2
        if (rounded === lastShellWidthRef.current) return
        syncToolbarCompactLevel()
      })
      ro.observe(observeTarget)
    }

    let cancelled = false
    const fontSet = typeof document !== 'undefined' ? document.fonts : undefined
    fontSet?.ready.then(() => {
      if (!cancelled) syncToolbarCompactLevel()
    }).catch(() => { /* ignore */ })

    return () => {
      cancelled = true
      ro?.disconnect()
    }
  }, [syncToolbarCompactLevel])

  const handleSelectParallelPolicy = (next: ParallelPolicyKey) => {
    if (next === 'sandbox') {
      onWorktreeSandboxChange?.(true)
      // 保留只读护栏作为非 Git 仓库或沙箱降级时的安全兜底
      if (!blindReadOnlyGuard) onBlindReadOnlyGuardChange?.(true)
    } else if (next === 'readonly') {
      onWorktreeSandboxChange?.(false)
      onBlindReadOnlyGuardChange?.(true)
    } else {
      onWorktreeSandboxChange?.(false)
      onBlindReadOnlyGuardChange?.(false)
    }
    setPolicyPickerOpen(false)
  }

  useEffect(() => {
    if (!showParallelPolicy || isChatting || disabled) {
      setPolicyPickerOpen(false)
    }
  }, [disabled, isChatting, showParallelPolicy])

  useEffect(() => {
    if (!policyPickerOpen) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (!policyPickerRef.current?.contains(event.target as Node)) {
        setPolicyPickerOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPolicyPickerOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [policyPickerOpen])

  useEffect(() => {
    if (!permPickerOpen) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (!permPickerRef.current?.contains(event.target as Node)) {
        setPermPickerOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPermPickerOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [permPickerOpen])

  const readyAttachmentCount = attachments.filter((att) => att.status === 'ok' && Boolean(att.path)).length
  const effectiveAutonomousBlockReason: 'min_members' | 'need_lead' | 'has_attachments' | null =
    autonomousMode && !followUpAgent
      ? (autonomousBlockReason ?? (attachments.length > 0 ? 'has_attachments' : null))
      : null
  const canSubmit = !isChatting
    && !disabled
    && !hasUploadingAttachments
    && (autonomousMode && !followUpAgent
      ? Boolean(input.trim()) && !effectiveAutonomousBlockReason && attachments.length === 0
      : (Boolean(input.trim()) || readyAttachmentCount > 0))

  // @提及候选池：仅限当前场景参与者，支持按角色名或 ID 实时过滤
  const mentionCandidates = useMemo(() => {
    if (!activeMention) return []
    const q = activeMention.query.trim().toLowerCase()
    return participants
      .map((pid) => {
        const agent = agents.find((a) => a.id === pid)
        return {
          id: pid,
          name: agent?.name || pid,
          agent,
          modelShort: formatCollabModelShortName(agentModels?.[pid]?.model),
        }
      })
      .filter((item) => {
        if (!q) return true
        return item.name.toLowerCase().includes(q) || item.id.toLowerCase().includes(q)
      })
  }, [activeMention, agentModels, agents, participants])

  // 解析当前文本里已命中的 @点名 角色序列（实时向用户反馈按回车将路由给谁）
  const mentionedIds = useMemo(
    () => (followUpAgent ? [] : extractCollabMentions(input, participants, agents)),
    [agents, followUpAgent, input, participants],
  )
  const mentionedNames = useMemo(
    () => mentionedIds.map((pid) => agents.find((a) => a.id === pid)?.name || pid),
    [agents, mentionedIds],
  )

  useEffect(() => {
    setMentionIdx(0)
  }, [activeMention?.query, mentionCandidates.length])

  useEffect(() => {
    if (!input.includes('@')) {
      setActiveMention(null)
    }
  }, [input])

  const syncMentionAtCursor = (nextText: string, cursor: number | null) => {
    if (disabled || isChatting || participants.length === 0) {
      setActiveMention(null)
      return
    }
    const pos = typeof cursor === 'number' ? cursor : nextText.length
    setActiveMention(findActiveCollabMention(nextText, pos))
  }

  const handleSelectMention = (candidate: { id: string; name: string }) => {
    if (!activeMention) return
    const before = input.slice(0, activeMention.atIndex)
    const after = input.slice(activeMention.endIndex)
    const inserted = `@${candidate.name} `
    const nextValue = `${before}${inserted}${after}`
    const nextCursor = before.length + inserted.length
    onInputChange(nextValue)
    setActiveMention(null)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) {
        el.focus()
        try {
          el.setSelectionRange(nextCursor, nextCursor)
        } catch { /* ignore */ }
      }
    })
  }

  // 拖拽收尾兜底：防拖出窗口后遮罩残留
  useEffect(() => {
    if (!isDragOver) return undefined
    const resetDragState = () => {
      dragDepthRef.current = 0
      setIsDragOver(false)
    }
    window.addEventListener('dragend', resetDragState)
    window.addEventListener('drop', resetDragState)
    return () => {
      window.removeEventListener('dragend', resetDragState)
      window.removeEventListener('drop', resetDragState)
    }
  }, [isDragOver])

  // ── textarea 自适应高度（最高 ~150px 后启用滚动） ──
  useLayoutEffect(() => {
    syncTextareaAutoHeight(textareaRef.current, { maxHeight: TEXTAREA_MAX_HEIGHT })
  }, [input])

  // 流式回复结束后回弹焦点到输入框（不打扰用户主动 blur 的场景：仅 isChatting 由 true → false 时触发）
  const wasChattingRef = useRef(isChatting)
  useEffect(() => {
    if (wasChattingRef.current && !isChatting) {
      textareaRef.current?.focus()
    }
    wasChattingRef.current = isChatting
  }, [isChatting])

  // 外部主动聚焦信号（如点击某角色卡片的「追问」）
  useEffect(() => {
    if (focusSignal > 0) {
      textareaRef.current?.focus()
    }
  }, [focusSignal])

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (activeMention && mentionCandidates.length > 0 && !event.nativeEvent.isComposing) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setMentionIdx((idx) => (idx + 1) % mentionCandidates.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setMentionIdx((idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const picked = mentionCandidates[mentionIdx] || mentionCandidates[0]
        if (picked) handleSelectMention(picked)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setActiveMention(null)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (canSubmit) {
        setActiveMention(null)
        onSend()
      }
      return
    }
    if (event.key === 'Escape' && followUpAgent && !input.trim()) {
      event.preventDefault()
      onClearFollowUp?.()
    }
  }

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!onChooseFiles || isChatting || disabled || (autonomousMode && !followUpAgent)) return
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
    onChooseFiles(files)
  }

  const handleDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!onChooseFiles || isChatting || disabled || (autonomousMode && !followUpAgent) || !hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    dragDepthRef.current += 1
    setIsDragOver(true)
  }

  const handleDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!onChooseFiles || isChatting || disabled || (autonomousMode && !followUpAgent) || !hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy'
    }
    if (!isDragOver) setIsDragOver(true)
  }

  const handleDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!onChooseFiles) return
    if (dragDepthRef.current > 0) dragDepthRef.current -= 1
    const related = event.relatedTarget as Node | null
    if (dragDepthRef.current <= 0 || (related && !event.currentTarget.contains(related))) {
      dragDepthRef.current = 0
      setIsDragOver(false)
    }
  }

  const handleDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0
    setIsDragOver(false)
    if (!onChooseFiles || isChatting || disabled || (autonomousMode && !followUpAgent) || !hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    const files = extractDraggedFiles(event.dataTransfer)
    if (files.length > 0) {
      onChooseFiles(files)
    }
  }

  const handleModeClick = (nextMode: CollabComposerMode) => {
    if (followUpAgent) onClearFollowUp?.()
    onAutonomousModeChange?.(false)
    onCollabModeChange(nextMode)
  }

  const handleAutonomousClick = () => {
    if (followUpAgent) onClearFollowUp?.()
    onAutonomousModeChange?.(true)
  }

  const showTray = Boolean(sessionId || (onChangeAgentModel && participants.length > 0))

  return (
    <div className="collab-input-shell">
      <div ref={composerShellRef} className={`collab-composer-shell${showTray ? '' : ' is-bare'}`}>
        {permissionDialog && (
          <div className="collab-permission-dialog-slot">{permissionDialog}</div>
        )}
        {showTray && (
          <div className="collab-input-tray">
            <div className="collab-input-tray-left">
              {sessionId && <WorkspaceBar sessionId={sessionId} isBusy={isChatting} />}
            </div>
            <div className="collab-input-tray-right">
              {onChangeAgentModel && participants.length > 0 && (
                <CollabTeamModelsButton
                  participants={participants}
                  agents={agents}
                  models={availableModels}
                  loading={loadingModels}
                  loadError={modelCatalogError}
                  onRefresh={onRefreshModels}
                  agentModels={agentModels || {}}
                  savingAgentId={savingModelAgentId}
                  disabled={isChatting || disabled}
                  onSelectAgentModel={onChangeAgentModel}
                />
              )}
            </div>
          </div>
        )}

        <div
          className={`collab-input-card${followUpAgent ? ' is-followup' : hasActiveParallelWave ? ' is-merge-ready' : ''}${isDragOver ? ' is-drag-over' : ''}`}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {activeMention && mentionCandidates.length > 0 && (
            <div className="collab-mention-menu" role="listbox" aria-label={t('collab.composer.mentionMenuAria')}>
              <div className="collab-mention-menu-head">
                <AtSign size={11.5} />
                <span>{t('collab.composer.mentionMenuHead')}</span>
              </div>
              <div className="collab-mention-menu-list">
                {mentionCandidates.map((cand, idx) => (
                  <button
                    key={cand.id}
                    type="button"
                    role="option"
                    aria-selected={idx === mentionIdx}
                    className={`collab-mention-item${idx === mentionIdx ? ' is-active' : ''}`}
                    onMouseDown={(event) => {
                      event.preventDefault()
                      handleSelectMention(cand)
                    }}
                    onMouseEnter={() => setMentionIdx(idx)}
                  >
                    <span className="collab-mention-avatar">
                      <AgentAvatar
                        name={cand.name}
                        src={getAvatarSrc(cand.agent)}
                        avatar={getAvatarFallback(cand.agent, '')}
                        fallbackAvatar="AI"
                        imageClassName="collab-avatar-img"
                        plainClassName="collab-avatar-fallback"
                      />
                    </span>
                    <span className="collab-mention-name">{cand.name}</span>
                    {cand.modelShort && (
                      <span className="collab-mention-model">{cand.modelShort}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        {followUpAgent ? (
          <div className="collab-followup-bar" role="status">
            <div className="collab-followup-bar-left">
              <CornerDownRight size={13} className="collab-followup-icon" />
              <span className="collab-followup-label">{t('collab.composer.followUpLabel')}</span>
              <span className="collab-followup-agent-chip">
                <span className="collab-followup-avatar">
                  <AgentAvatar
                    name={followUpAgent.name}
                    src={getAvatarSrc(followUpAgent)}
                    avatar={getAvatarFallback(followUpAgent, '')}
                    fallbackAvatar="AI"
                    imageClassName="collab-avatar-img"
                    plainClassName="collab-avatar-fallback"
                  />
                </span>
                <span className="collab-followup-agent-name">{followUpAgent.name}</span>
              </span>
              <span className="collab-followup-hint">{t('collab.composer.followUpHint')}</span>
            </div>
            <button
              type="button"
              className="collab-followup-close"
              onClick={onClearFollowUp}
              title={t('collab.composer.followUpCancelTitle')}
              aria-label={t('collab.composer.followUpCancelAria')}
            >
              <X size={13} />
            </button>
          </div>
        ) : autonomousMode ? (
          <div
            className={`collab-autonomous-bar${effectiveAutonomousBlockReason ? ' is-warn' : ''}`}
            role="status"
            data-testid="collab-autonomous-precheck-bar"
          >
            {effectiveAutonomousBlockReason ? (
              <AlertTriangle size={12.5} className="collab-autonomous-bar-icon is-warn" />
            ) : (
              <Sparkles size={12.5} className="collab-autonomous-bar-icon" />
            )}
            <span className="collab-autonomous-bar-label">
              {t('collab.composer.autonomousReadyLabel')}
            </span>
            <span className="collab-autonomous-bar-hint">
              {effectiveAutonomousBlockReason === 'has_attachments'
                ? t('collab.composer.autonomousAttachUnsupportedHint')
                : effectiveAutonomousBlockReason === 'min_members'
                  ? t('collab.composer.autonomousNeedMembersHint')
                  : effectiveAutonomousBlockReason === 'need_lead'
                    ? t('collab.composer.autonomousNeedLeadHint')
                    : autonomousLeadName
                      ? t('collab.composer.autonomousReadyHint', {
                          leadName: autonomousLeadName,
                          count: autonomousMemberCount || participants.length,
                        })
                      : t('collab.composer.modeAutonomousTitle')}
            </span>
          </div>
        ) : hasActiveParallelWave ? (
          <div className="collab-merge-bar" role="status">
            <GitMerge size={12.5} className="collab-merge-icon" />
            <span className="collab-merge-label">
              {collabMode === 'parallel' ? t('collab.composer.mergeForkLabel') : t('collab.composer.mergeLabel')}
            </span>
            <span className="collab-merge-hint">
              {collabMode === 'parallel'
                ? t('collab.composer.mergeForkHint')
                : t('collab.composer.mergeHint')}
            </span>
          </div>
        ) : null}

        {!followUpAgent && mentionedNames.length > 0 && (
          <div className="collab-mention-preview-bar" role="status">
            <AtSign size={12} />
            <span>
              {t('collab.composer.mentionPreviewPrefix')}<strong>{mentionedNames.join(' → ')}</strong>
              {collabMode === 'parallel' && new Set(mentionedIds).size >= 2
                ? t('collab.composer.mentionPreviewParallel')
                : t('collab.composer.mentionPreviewOnly')}
            </span>
          </div>
        )}

        {canvasQuotesSlot}

        {attachments.length > 0 && onRemoveAttachment && (
          <div className="collab-attachment-strip">
            <ChatAttachmentChips attachments={attachments} onRemove={onRemoveAttachment} />
          </div>
        )}

        <textarea
          ref={textareaRef}
          value={input}
          onChange={(event) => {
            const val = event.target.value
            onInputChange(val)
            syncMentionAtCursor(val, event.target.selectionStart)
          }}
          onClick={(event) => {
            syncMentionAtCursor(event.currentTarget.value, event.currentTarget.selectionStart)
          }}
          onKeyUp={(event) => {
            if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
              syncMentionAtCursor(event.currentTarget.value, event.currentTarget.selectionStart)
            }
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={placeholder}
          disabled={isChatting || disabled}
          autoFocus
          rows={1}
          className="collab-input-textarea"
        />
        <div className="collab-input-toolbar" ref={toolbarRef}>
          <div className="collab-input-toolbar-left" ref={toolbarLeftRef}>
            {onChooseFiles && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="collab-file-input-hidden"
                  onChange={(event) => {
                    const files = event.target.files
                    if (files && files.length > 0) {
                      onChooseFiles(files)
                    }
                    event.target.value = ''
                  }}
                />
                <button
                  type="button"
                  className="collab-attach-btn"
                  data-toolbar-item="true"
                  disabled={isChatting || disabled || (autonomousMode && !followUpAgent)}
                  onClick={() => fileInputRef.current?.click()}
                  title={
                    autonomousMode && !followUpAgent
                      ? t('collab.composer.attachDisabledAutonomousTitle')
                      : t('collab.composer.attachTitle')
                  }
                  aria-label={t('collab.composer.attachAria')}
                >
                  <Paperclip size={13.5} />
                </button>
              </>
            )}
            <div
              className={`collab-mode-switch${!autonomousMode && collabMode === 'parallel' ? ' is-parallel' : ''}${followUpAgent ? ' is-muted' : ''}`}
              data-toolbar-item="true"
              role="group"
              aria-label={t('collab.composer.modeGroupAria')}
            >
              <button
                type="button"
                className={`collab-mode-option${!autonomousMode && collabMode === 'sequential' ? ' is-active' : ''}`}
                disabled={isChatting || disabled}
                aria-pressed={!autonomousMode && collabMode === 'sequential'}
                onClick={() => handleModeClick('sequential')}
                title={t('collab.composer.modeSequentialTitle')}
              >
                <ListOrdered size={12.5} />
                <span>{t('collab.composer.modeSequential')}</span>
              </button>
              <button
                type="button"
                className={`collab-mode-option${!autonomousMode && collabMode === 'parallel' ? ' is-active' : ''}`}
                disabled={isChatting || disabled || !canParallel}
                aria-pressed={!autonomousMode && collabMode === 'parallel'}
                onClick={() => handleModeClick('parallel')}
                title={
                  canParallel
                    ? t('collab.composer.modeParallelTitle')
                    : t('collab.composer.modeParallelDisabledTitle')
                }
              >
                <Columns size={12.5} />
                <span>{t('collab.composer.modeParallel')}</span>
              </button>
              {onAutonomousModeChange && (
                <button
                  type="button"
                  className={`collab-mode-option${autonomousMode ? ' is-active' : ''}`}
                  disabled={isChatting || disabled || !canParallel}
                  aria-pressed={autonomousMode}
                  onClick={handleAutonomousClick}
                  title={
                    canParallel
                      ? t('collab.composer.modeAutonomousTitle')
                      : t('collab.composer.modeAutonomousDisabledTitle')
                  }
                >
                  <Sparkles size={12.5} />
                  <span>{t('collab.composer.modeAutonomous')}</span>
                </button>
              )}
            </div>
            <CollabSpeakerTrigger
              value={speakers}
              agents={agents}
              isOpen={pickerOpen}
              onToggle={() => {
                setPolicyPickerOpen(false)
                setPermPickerOpen(false)
                setPickerOpen((prev) => !prev)
              }}
              buttonRef={triggerRef}
            />
            {onCleanBlindChange && (
              <button
                type="button"
                className={`collab-clean-blind-btn${cleanBlind ? ' is-active' : ''}`}
                data-toolbar-item="true"
                disabled={isChatting || disabled}
                aria-pressed={cleanBlind}
                onClick={() => onCleanBlindChange(!cleanBlind)}
                title={
                  cleanBlind
                    ? t('collab.composer.cleanBlindOnTitle')
                    : t('collab.composer.cleanBlindOffTitle')
                }
              >
                <EyeOff size={12.5} />
                <span>{t('collab.composer.cleanBlind')}</span>
              </button>
            )}
            {showParallelPolicy && (
              <div className="collab-parallel-policy-anchor" data-toolbar-item="true" ref={policyPickerRef}>
                <button
                  type="button"
                  className={`collab-parallel-policy-btn is-${selectedParallelPolicy.key}${policyPickerOpen ? ' open' : ''}`}
                  data-policy={selectedParallelPolicy.key}
                  disabled={isChatting || disabled}
                  aria-expanded={policyPickerOpen}
                  aria-haspopup="menu"
                  aria-label={t('collab.composer.policyAria', { label: selectedParallelPolicy.label })}
                  onClick={() => {
                    setPickerOpen(false)
                    setPermPickerOpen(false)
                    setPolicyPickerOpen((prev) => !prev)
                  }}
                  title={t('collab.composer.policyTitle', {
                    label: selectedParallelPolicy.label,
                    desc: selectedParallelPolicy.description,
                  })}
                >
                  <SelectedPolicyIcon size={12.5} strokeWidth={1.9} className="collab-parallel-policy-icon" />
                  <span className="collab-parallel-policy-label">{selectedParallelPolicy.label}</span>
                  <ChevronDown size={11} strokeWidth={2} className="collab-parallel-policy-chevron" />
                </button>
                {policyPickerOpen && (
                  <div
                    className="mode-picker-panel perm-picker-panel collab-parallel-policy-panel"
                    role="menu"
                    aria-label={t('collab.composer.policyHeading')}
                  >
                    <div className="perm-picker-header">
                      <span className="perm-picker-heading">{t('collab.composer.policyHeading')}</span>
                    </div>
                    <div className="perm-picker-list">
                      {parallelPolicyOptions.map((option) => {
                        const Icon = option.icon
                        const isActive = option.key === selectedParallelPolicy.key
                        return (
                          <button
                            key={option.key}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isActive}
                            data-policy-option={option.key}
                            className={`mode-picker-item perm-picker-item is-${option.accent} ${isActive ? 'is-active' : ''}`}
                            onClick={() => handleSelectParallelPolicy(option.key)}
                          >
                            <span className={`mode-picker-icon perm-picker-badge is-${option.accent}`}>
                              <Icon size={13.5} strokeWidth={2} />
                            </span>
                            <span className="mode-picker-copy">
                              <span className="mode-picker-label">{option.label}</span>
                              <span className="mode-picker-description">{option.description}</span>
                            </span>
                            {isActive && (
                              <Check size={13.5} strokeWidth={2.2} className={`mode-picker-check is-${option.accent}`} />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
            {pickerOpen && (
              <CollabSpeakerPicker
                participants={participants}
                agents={agents}
                value={speakers}
                onChange={onSpeakersChange}
                onClose={() => setPickerOpen(false)}
                anchorEl={triggerRef.current}
              />
            )}
          </div>
          <div className="collab-input-toolbar-right" ref={toolbarRightRef}>
            {onPermissionModeChange && (
              <div className="mode-selector-anchor collab-perm-anchor" ref={permPickerRef}>
                <button
                  type="button"
                  className={`mode-selector perm-selector collab-perm-selector is-${selectedPermOption.accent} ${permPickerOpen ? 'open' : ''}`}
                  disabled={disabled}
                  onClick={() => {
                    setPickerOpen(false)
                    setPolicyPickerOpen(false)
                    setPermPickerOpen((prev) => !prev)
                  }}
                  title={t('collab.composer.permTitle', {
                    label: selectedPermOption.label,
                    desc: selectedPermOption.description,
                  })}
                  aria-expanded={permPickerOpen}
                  aria-haspopup="menu"
                >
                  <SelectedPermIcon size={13} strokeWidth={1.9} className="perm-selector-icon" />
                  <span className="perm-selector-label">{selectedPermOption.label}</span>
                  <ChevronDown size={11} strokeWidth={2} className="perm-selector-chevron" />
                </button>
                {permPickerOpen && (
                  <div className="mode-picker-panel perm-picker-panel collab-perm-picker-panel" role="menu">
                    <div className="perm-picker-header">
                      <span className="perm-picker-heading">{t('collab.composer.permHeading')}</span>
                    </div>
                    <div className="perm-picker-list">
                      {executionPermissionOptions.map((option) => {
                        const Icon = option.icon
                        const isActive = option.key === permissionMode
                        return (
                          <button
                            key={option.key}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isActive}
                            className={`mode-picker-item perm-picker-item is-${option.accent} ${isActive ? 'is-active' : ''}`}
                            onClick={() => {
                              onPermissionModeChange(option.key)
                              setPermPickerOpen(false)
                            }}
                          >
                            <span className={`mode-picker-icon perm-picker-badge is-${option.accent}`}>
                              <Icon size={13.5} strokeWidth={2} />
                            </span>
                            <span className="mode-picker-copy">
                              <span className="mode-picker-label">{option.label}</span>
                              <span className="mode-picker-description">{option.description}</span>
                            </span>
                            {isActive && <Check size={13.5} strokeWidth={2.2} className={`mode-picker-check is-${option.accent}`} />}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
            {isChatting ? (
              <button
                type="button"
                className="send-button-modern stop-button"
                onClick={onStop}
                title={stopLabel}
                aria-label={stopLabel}
              >
                <Square size={14} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="send-button-modern"
                onClick={() => {
                  setActiveMention(null)
                  onSend()
                }}
                disabled={!canSubmit}
                title={hasUploadingAttachments ? t('collab.composer.uploadingAttachments') : sendLabel}
                aria-label={sendLabel}
              >
                <SendGlyph />
              </button>
            )}
          </div>
        </div>
        </div>
      </div>
    </div>
  )
}
