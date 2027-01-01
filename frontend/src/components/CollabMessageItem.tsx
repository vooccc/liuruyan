import { AlertCircle, ArrowUpRight, BookmarkPlus, ChevronRight, CornerDownRight, Info, Loader2, UserPlus, Wrench } from 'lucide-react'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { Agent, ContentSegment, EditMessagePayload } from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { ConversationMessageMeta, CopyMessageButton, DeleteMessageButton, InplaceEditButton } from './conversationUi'
import AskUserQuestionCard, { type AskUserAnswer } from './AskUserQuestionCard'
import InplaceMessageEditor from './InplaceMessageEditor'
import UserMessageAttachments from './UserMessageAttachments'
import { parseUserMessageAttachments } from './userAttachmentFooter'
import { renderChatMarkdown, renderUserMessageHtml } from './chatMarkdown'
import { formatThinkingPlainText } from './thinkingFormat'
import {
  RuntimeChainSegments,
  isToolCallBlockingAutoCollapse,
  resolveAskCardDisplayState,
  tryParseAskPayload,
  useToolCallDisplayLockTick,
  type AskStatesByAskId,
} from './runtimeBlocks'
import { StreamStatusIndicator, deriveStreamWaitingStatus } from './StreamStatusIndicator'
import {
  formatCollabDuration,
  formatCollabModelShortName,
  partitionCollabTimelineItems,
  summarizeCollabToolsGrouped,
  type CollabTimelineItem,
} from './collabRuntime'
import { COLLAB_UI_TEXT } from './collabUiText'
import { useI18n } from '../i18n'

export interface CollabBubble {
  id: string
  agentId: string
  agentName: string
  avatar: string
  /**
   * 角色头像图片路径快照（来自 agent.avatar_url），bubble 构建时固化。
   *
   * 为啥不靠渲染时的 `agents.find` 现查？
   * - history 加载完后用户可能改 agents（删/重命名/重建），此时 find 拿不到，
   *   src 退化成 null，AgentAvatar 走"首字兜底"——视觉上整片消息突然变成首字头像。
   * - 收到 streaming 事件那一刻 agents 还可能在 async 同步中。
   * 把 url 锁在 bubble 上，渲染就只读 bubble 一份事实。
   */
  avatarUrl?: string
  content: string
  isStreaming: boolean
  segments: ContentSegment[]
  chainExpanded: boolean
  /** 用户是否手动点按过过程轨开关（流式期间避免自动折叠覆盖用户显式操作） */
  chainUserToggled?: boolean
  /**
   * 会话内的可见行下标（2026-09-30）：历史加载时由 useCollabHistoryLoader 注入。
   * 编辑/删除按它定位后端消息；流式中的本地气泡没有此字段 → 不显示编辑/删除。
   * 注意同一轮所有角色气泡共享同一条助手消息的下标。
   */
  sessionMessageIndex?: number
  /** 并行盲答同轮分组 ID：相邻同 ID 气泡聚合成多列并列对比卡片 */
  parallelGroupId?: string
  /** 独立泳道归属角色 ID：标记该泳道追问（含用户追问和角色回复）归属于哪一列 */
  laneAgentId?: string
  /** 该条角色回复实际使用的底层模型 ID（流式与历史落盘一致） */
  model?: string
  /** 该条角色回复执行耗时（毫秒） */
  durationMs?: number
  /** 该条角色回复消耗的算力积分（若上游提供） */
  creditsUsed?: number
  /** 该条角色回复中途异常报错（未落盘，支持单列原地重试） */
  hasError?: boolean
  /** 该条角色回复未输出有效正文（空回兜底，未落盘，支持单列原地重试） */
  isEmptyReply?: boolean
}

interface CollabMessageItemProps {
  bubble: CollabBubble
  agents: Agent[]
  isMe: boolean
  isSystem: boolean
  copied: boolean
  onCopy: (bubble: CollabBubble) => void
  onToggleChain: (bubbleId: string) => void
  /** 并列对比卡片模式：头像收敛进卡片头部，去掉左右额外留白以最大化多列阅读宽度 */
  compact?: boolean
  /** 嵌在独立泳道卡片内部的一轮对话（复用外层泳道卡壳与头部，不再重复套边框/头像） */
  embeddedInLane?: boolean
  /** 是否在卡片底部展示「追问 / 动手查证」轻操作栏 */
  showCardFooter?: boolean
  /** 一键定向追问该角色（填入输入框上方定向横幅，单轮仅 TA 回应） */
  onFollowUp?: (agentId: string) => void
  /** 一键采纳该角色方案并派去单聊开工 */
  onDispatchToChat?: (bubble: CollabBubble) => void
  /** 一键基于该角色发言沉淀决议纪要到 .lry/ */
  onArchiveDecision?: (bubble: CollabBubble) => void
  /** 一键让上一轮未调工具的角色调用工具实地查证 */
  onToolVerify?: (agentId: string) => void
  /** ask_user 卡片状态（P1 议事厅闭环）：CollabChat 持有，跨 bubble 共享 */
  askStatesByAskId?: AskStatesByAskId
  /** ask_user 答案回流（POST /chat/ask/answer）。未接线时提问卡只展示不可交互 */
  onSubmitAskAnswer?: (askId: string, toolUseId: string | undefined, answers: AskUserAnswer[]) => Promise<void> | void
  /** 编辑保存（只改文字）。未传或气泡无 sessionMessageIndex 时不显示编辑按钮 */
  onEditSave?: (sessionMessageIndex: number, payload: EditMessagePayload) => Promise<void> | void
  /** 编辑发送（截断该条之后 + 用新文本重跑一轮） */
  onEditSend?: (sessionMessageIndex: number, text: string) => Promise<void> | void
  /** 删除：user 气泡 = 删整轮；角色气泡 = 删该轮所有角色发言（确认在 CollabChat 做） */
  onDelete?: (bubble: CollabBubble) => Promise<void> | void
  /** 角色专属低饱和矿物色变量（方案 A：联动头像光圈、纸笺 2px 左竖线与思绪竖轨） */
  roleAccent?: string
  /** 可选本场角色差异化分工视角标签（如 架构与演进 / 蓝方挑刺） */
  roleLabel?: string
  roleInstruction?: string
  /** 协作进行中禁用编辑/删除 */
  busy?: boolean
  /** 议事厅会话 ID：透传给 Markdown 图片解析与共创画布卡片 */
  sessionId?: string | null
}

function normalizeBubbleContent(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^(?:\s*\n)+/, '')
    .replace(/(?:\n\s*)+$/, '')
    .replace(/\n\s*\n+/g, '\n')
}

/**
 * markdown 正文预处理：比 normalizeBubbleContent 轻——不去掉段间空行
 *（空行是 markdown 的段落/列表边界），只修行尾空白 + 掐头去尾。
 */
function normalizeMarkdownContent(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/^(?:\s*\n)+/, '')
    .replace(/(?:\n\s*)+$/, '')
}

interface CollabThinkingItemBlockProps {
  content: string
  expanded: boolean
  isLive: boolean
  external?: boolean
  onToggle: () => void
}

function CollabThinkingItemBlock({
  content,
  expanded,
  isLive,
  external = false,
  onToggle,
}: CollabThinkingItemBlockProps) {
  const { t } = useI18n()
  const thoughtProseRef = useRef<HTMLDivElement | null>(null)
  const userScrolledUpInProseRef = useRef(false)

  useEffect(() => {
    if (!isLive || !expanded) {
      userScrolledUpInProseRef.current = false
      return
    }
    const el = thoughtProseRef.current
    if (!el || userScrolledUpInProseRef.current) return
    el.scrollTop = el.scrollHeight
  }, [isLive, expanded, content])

  const handleThoughtProseScroll = useCallback(() => {
    const el = thoughtProseRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.clientHeight - el.scrollTop
    userScrolledUpInProseRef.current = distanceFromBottom > 24
  }, [])

  return (
    <div
      className={`collab-chain-shell is-thinking-item${external ? ' is-external' : ''}${expanded ? ' is-expanded' : ''}`}
    >
      <button
        type="button"
        className={`collab-chain-toggle${expanded ? ' expanded' : ''}${isLive ? ' is-live-thinking' : ''}`}
        onClick={onToggle}
        aria-expanded={expanded}
      >
        <ChevronRight size={13} className="collab-chain-toggle-icon" aria-hidden="true" />
        <span className="collab-chain-toggle-main">
          <span className={`collab-chain-toggle-label${isLive ? ' agent-shimmer-text' : ''}`}>
            {isLive ? t('collab.message.thinkingLive') : t('collab.message.thinkingDone')}
          </span>
        </span>
      </button>

      {expanded && (
        <div className="collab-chain-panel">
          <div
            ref={thoughtProseRef}
            onScroll={isLive ? handleThoughtProseScroll : undefined}
            className={`collab-thought-prose${isLive ? ' is-streaming' : ''}`}
          >
            {formatThinkingPlainText(content, { streaming: isLive })}
          </div>
        </div>
      )}
    </div>
  )
}

interface CollabToolBatchBlockProps {
  segments: ContentSegment[]
  toolCount: number
  messageId: string
  expanded: boolean
  isStreaming: boolean
  external?: boolean
  onToggle: () => void
  expandedThinking: Set<string>
  onToggleThinking: (key: string) => void
  expandedToolCalls: Set<string>
  onToggleToolCall: (key: string) => void
  sessionId?: string | null
}

function CollabToolBatchBlock({
  segments,
  toolCount,
  messageId,
  expanded,
  isStreaming,
  external = false,
  onToggle,
  expandedThinking,
  onToggleThinking,
  expandedToolCalls,
  onToggleToolCall,
  sessionId,
}: CollabToolBatchBlockProps) {
  const { locale, t } = useI18n()
  const groupedTools = useMemo(() => summarizeCollabToolsGrouped(segments, locale), [locale, segments])
  const visibleToolGroups = groupedTools.groups.slice(0, 3)
  const overflowGroupCount = Math.max(0, groupedTools.groups.length - visibleToolGroups.length)
  const hasActiveTools = groupedTools.callingLabels.length > 0

  // 单个工具调用：与单聊一致，直接扁平呈现工具卡本身（FastContext / ReadFile / Command 等），
  // 不再多套一层「调用过程」外壳与竖轨，彻底消除套娃。
  if (toolCount <= 1) {
    return (
      <div className={`collab-single-tool-slot${external ? ' is-external' : ''}`}>
        <RuntimeChainSegments
          segments={segments}
          variant="collab"
          messageId={messageId}
          sessionId={sessionId}
          streaming={isStreaming}
          expandedThinking={expandedThinking}
          onToggleThinking={onToggleThinking}
          expandedToolCalls={expandedToolCalls}
          onToggleToolCall={onToggleToolCall}
        />
      </div>
    )
  }

  // ≥2 个连续工具调用：聚合为清爽一行工具组（跑中自动展开，跑完自动收拢为中文聚合标签）
  return (
    <div
      className={`collab-chain-shell is-tool-group${external ? ' is-external' : ''}${expanded ? ' is-expanded' : ''}`}
    >
      <button
        type="button"
        className={`collab-chain-toggle${expanded ? ' expanded' : ''}`}
        onClick={onToggle}
        aria-expanded={expanded}
      >
        <ChevronRight size={13} className="collab-chain-toggle-icon" aria-hidden="true" />
        <span className="collab-chain-toggle-main">
          {hasActiveTools ? (
            <span className="collab-chain-live-state">
              <span className="collab-live-dot" aria-hidden />
              <span>{t('collab.message.runningTools', { labels: groupedTools.callingLabels.join(t('collab.ui.listSep')) })}</span>
            </span>
          ) : (
            <>
              <span className="collab-chain-toggle-label">{t('collab.message.toolBatchLabel')}</span>
              {!expanded && groupedTools.groups.length > 0 && (
                <span className="collab-chain-tool-summary">
                  {visibleToolGroups.map((group) => (
                    <span key={group.label} className="collab-chain-tool-tag">
                      {group.label} ×{group.count}
                    </span>
                  ))}
                  {overflowGroupCount > 0 && (
                    <span className="collab-chain-tool-tag is-more">+{overflowGroupCount}</span>
                  )}
                </span>
              )}
            </>
          )}
        </span>
      </button>

      {expanded && (
        <div className="collab-chain-panel">
          <RuntimeChainSegments
            segments={segments}
            variant="collab"
            messageId={messageId}
            sessionId={sessionId}
            streaming={isStreaming}
            expandedThinking={expandedThinking}
            onToggleThinking={onToggleThinking}
            expandedToolCalls={expandedToolCalls}
            onToggleToolCall={onToggleToolCall}
          />
        </div>
      )}
    </div>
  )
}

function CollabMessageItem({
  bubble,
  agents,
  isMe,
  isSystem,
  copied,
  onCopy,
  onToggleChain,
  compact = false,
  embeddedInLane = false,
  showCardFooter = false,
  onFollowUp,
  onDispatchToChat,
  onArchiveDecision,
  onToolVerify,
  askStatesByAskId,
  onSubmitAskAnswer,
  onEditSave,
  onEditSend,
  onDelete,
  roleAccent,
  roleLabel,
  roleInstruction,
  busy = false,
  sessionId,
}: CollabMessageItemProps) {
  const { locale, t } = useI18n()
  // 与单聊对齐的工具展示停留锁（500ms）：确保高速本地 read_file/grep 不会在 5ms 内瞬折，
  // 到点自动触发一次重渲染平滑收拢为单行。
  useToolCallDisplayLockTick(bubble.segments)

  const groupedTools = useMemo(() => summarizeCollabToolsGrouped(bubble.segments, locale), [bubble.segments, locale])
  // 与单聊对齐的扁平时间线项：思考独立、单工具直展不套娃、多工具聚合、正文顺流穿插
  const timelineItems = useMemo<CollabTimelineItem[]>(
    () => (!isMe && !isSystem ? partitionCollabTimelineItems(bubble.segments) : []),
    [bubble.segments, isMe, isSystem],
  )
  const displayName = isMe ? t('collab.ui.userName') : bubble.agentName
  const sourceAgent = useMemo(
    () => (!isMe && !isSystem ? agents.find((agent) => agent.id === bubble.agentId) || null : null),
    [agents, bubble.agentId, isMe, isSystem],
  )
  // bubble.avatarUrl 是构建时固化的图片路径快照；agents 列表事后变动时这条仍是真相源。
  const avatarEntity = !isMe && !isSystem
    ? {
        avatar: sourceAgent?.avatar ?? bubble.avatar,
        avatar_url: sourceAgent?.avatar_url ?? bubble.avatarUrl,
      }
    : null

  // 用户消息拆出附件 footer（与单聊一致：缩略图/文件芯片渲染在正文上方，隐藏原始路径文本）
  const parsedUserMessage = useMemo(() => {
    if (!isMe) return null
    return parseUserMessageAttachments(bubble.content)
  }, [bubble.content, isMe])

  // 用户/系统消息编译 html；角色消息按 timelineItems 各段独立编译 Markdown（工具段更新时不重编译无关文本段）
  const bodyHtml = useMemo(() => {
    if (isMe) {
      const rawUserText = parsedUserMessage ? parsedUserMessage.cleanedText : (bubble.content || '')
      return rawUserText.trim() ? renderUserMessageHtml(rawUserText) : ''
    }
    if (!isSystem && timelineItems.length > 0) return ''
    const rawBody = normalizeMarkdownContent(bubble.content || '')
    return rawBody.trim() ? renderChatMarkdown(rawBody, sessionId) : ''
  }, [bubble.content, isMe, isSystem, parsedUserMessage, sessionId, timelineItems.length])

  const timelineTextHtmlById = useMemo(() => {
    if (isMe || isSystem || timelineItems.length === 0) return null
    const map = new Map<string, string>()
    for (const item of timelineItems) {
      if (item.kind !== 'text') continue
      const raw = normalizeMarkdownContent(item.content)
      if (raw.trim()) map.set(item.id, renderChatMarkdown(raw, sessionId))
    }
    return map
  }, [isMe, isSystem, sessionId, timelineItems])

  const modelShortName = useMemo(() => formatCollabModelShortName(bubble.model), [bubble.model])
  const durationLabel = useMemo(() => formatCollabDuration(bubble.durationMs), [bubble.durationMs])

  // 内联 ask 卡（P1 议事厅闭环）：提问必须常驻可见——链路面板会被自动折叠，
  // 塞面板里会把问题藏起来。扫描 tool_call 段的 awaiting/answered 载荷逐条出卡；
  // 与通用工厂面板里的渲染互斥（collab 不给 RuntimeChainSegments 传 ask props）。
  const askCards = useMemo(() => {
    if (isMe || isSystem) return null
    const nodes: ReactNode[] = []
    bubble.segments.forEach((segment, index) => {
      if (segment.type !== 'tool_call') return
      const resultSegment = bubble.segments.find((candidate) => (
        candidate.type === 'tool_result'
          && (candidate.tool_use_id || '') === (segment.tool_use_id || '')
      ))
      const payload = tryParseAskPayload(resultSegment)
      if (!payload) return
      const askState = askStatesByAskId?.[payload.ask_id]
      const { executionState, cancelReason } = resolveAskCardDisplayState(
        payload,
        askState,
        { streaming: Boolean(bubble.isStreaming), segments: bubble.segments, afterIndex: index },
      )
      nodes.push(
        <AskUserQuestionCard
          key={`collab-ask-${bubble.id}-${index}`}
          payload={payload}
          toolUseId={segment.tool_use_id}
          executionState={executionState}
          executionError={askState?.error ?? null}
          cancelReason={cancelReason}
          onSubmit={onSubmitAskAnswer}
        />,
      )
    })
    return nodes.length > 0 ? nodes : null
  }, [askStatesByAskId, bubble.id, bubble.segments, isMe, isSystem, onSubmitAskAnswer])

  // 链路内部块的独立折叠状态（2026-09-30 P1 打磨）：key 由 RuntimeChainSegments
  // 按 `${messageId}-think-${i}` / `${messageId}-tc-${i}` 规则构造，这里只存集合。
  // 状态随 bubble 挂载存续；整条链路收起再展开时回到自然状态，符合直觉。
  const [expandedThinking, setExpandedThinking] = useState<Set<string>>(() => new Set())
  const [expandedToolCalls, setExpandedToolCalls] = useState<Set<string>>(() => new Set())
  const [toggledItemIds, setToggledItemIds] = useState<Set<string>>(() => new Set())
  const toggleItemExpanded = useCallback((itemId: string) => {
    setToggledItemIds((prev) => {
      const next = new Set(prev)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }, [])
  const toggleThinking = useCallback((key: string) => {
    setExpandedThinking((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const toggleToolCall = useCallback((key: string) => {
    setExpandedToolCalls((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  // 内联编辑（2026-09-30）：仅历史加载的用户气泡可编辑（有 sessionMessageIndex）。
  // 编辑器由 CollabMessageItem 本地挂载；保存/重发完成后父级重拉历史，本气泡
  // 重建、编辑态自然消失。出错时编辑器保持打开（InplaceMessageEditor 自带错误展示）。
  const [isEditing, setIsEditing] = useState(false)
  const canMutate = bubble.sessionMessageIndex !== undefined && !isSystem && !bubble.isStreaming
  const handleEditSave = useCallback(async (payload: EditMessagePayload) => {
    if (!onEditSave || bubble.sessionMessageIndex === undefined) return
    await onEditSave(bubble.sessionMessageIndex, payload)
    setIsEditing(false)
  }, [bubble.sessionMessageIndex, onEditSave])
  const handleEditSend = useCallback(async (text: string) => {
    if (!onEditSend || bubble.sessionMessageIndex === undefined) return
    await onEditSend(bubble.sessionMessageIndex, text)
    setIsEditing(false)
  }, [bubble.sessionMessageIndex, onEditSend])
  const handleDelete = useCallback(() => {
    if (!onDelete || !canMutate) return
    void onDelete(bubble)
  }, [bubble, canMutate, onDelete])
  const handleCopy = useCallback(() => {
    onCopy(bubble)
  }, [bubble, onCopy])
  const handleFollowUp = useCallback(() => {
    if (!onFollowUp || !bubble.agentId) return
    onFollowUp(bubble.agentId)
  }, [bubble.agentId, onFollowUp])
  const handleToolVerify = useCallback(() => {
    if (!onToolVerify || !bubble.agentId) return
    onToolVerify(bubble.agentId)
  }, [bubble.agentId, onToolVerify])

  const hasActiveTools = groupedTools.callingLabels.length > 0
  const waitingStatus = useMemo(
    () => (!isMe && !isSystem
      ? deriveStreamWaitingStatus({
          isStreaming: bubble.isStreaming,
          segments: bubble.segments,
          content: bubble.content,
          askStatesByAskId,
        })
      : null),
    [askStatesByAskId, bubble.content, bubble.isStreaming, bubble.segments, isMe, isSystem],
  )
  // 保持 onToggleChain prop 透传兼容（单段独立切换仍以本组件 toggledItemIds 驱动）
  void onToggleChain

  const renderFlatTimelineItem = (
    item: CollabTimelineItem,
    itemIdx: number,
    options?: { external?: boolean },
  ) => {
    const isLastItem = itemIdx === timelineItems.length - 1

    if (item.kind === 'thinking') {
      const isLive = bubble.isStreaming && isLastItem
      const naturalExpanded = isLive
      const userToggled = toggledItemIds.has(item.id)
      const expanded = userToggled ? !naturalExpanded : naturalExpanded
      return (
        <CollabThinkingItemBlock
          key={item.id}
          content={item.segment.content || ''}
          expanded={expanded}
          isLive={isLive}
          external={options?.external}
          onToggle={() => toggleItemExpanded(item.id)}
        />
      )
    }

    if (item.kind === 'tools') {
      const batchToolSummary = summarizeCollabToolsGrouped(item.segments, locale)
      const batchActive = batchToolSummary.callingLabels.length > 0
      const nowMs = Date.now()
      const batchBlocksCollapse = item.segments.some((seg) => {
        if (seg.type !== 'tool_call') return false
        const hasResult = Boolean(
          seg.tool_use_id
            ? item.segments.some((c) => c.type === 'tool_result' && c.tool_use_id === seg.tool_use_id)
            : item.segments.some((c) => c.type === 'tool_result'),
        )
        return isToolCallBlockingAutoCollapse(seg, hasResult, nowMs)
      })
      // 严格对齐单聊：流式期间仅在「工具仍在跑」或「500ms 展示停留锁未过期」时保持展开；
      // 锁一过期立刻平滑收拢成单行，绝不再因为等待大模型下一轮思考而长时间卡在展开态。
      const naturalExpanded = bubble.isStreaming && (batchActive || batchBlocksCollapse)
      const userToggled = toggledItemIds.has(item.id)
      const expanded = userToggled ? !naturalExpanded : naturalExpanded
      return (
        <CollabToolBatchBlock
          key={item.id}
          segments={item.segments}
          toolCount={item.toolCount}
          messageId={`${bubble.id}-${item.id}`}
          expanded={expanded}
          isStreaming={bubble.isStreaming && (batchActive || batchBlocksCollapse)}
          external={options?.external}
          onToggle={() => toggleItemExpanded(item.id)}
          expandedThinking={expandedThinking}
          onToggleThinking={toggleThinking}
          expandedToolCalls={expandedToolCalls}
          onToggleToolCall={toggleToolCall}
          sessionId={sessionId}
        />
      )
    }

    if (item.kind === 'notice') {
      return (
        <div key={item.id} className={`collab-single-tool-slot${options?.external ? ' is-external' : ''}`}>
          <RuntimeChainSegments
            segments={[item.segment]}
            variant="collab"
            messageId={`${bubble.id}-${item.id}`}
            sessionId={sessionId}
            streaming={bubble.isStreaming && isLastItem}
            expandedThinking={expandedThinking}
            onToggleThinking={toggleThinking}
            expandedToolCalls={expandedToolCalls}
            onToggleToolCall={toggleToolCall}
          />
        </div>
      )
    }

    const html = timelineTextHtmlById?.get(item.id) || ''
    return (
      <div
        key={item.id}
        className="collab-bubble-body collab-flat-text"
      >
        {html ? (
          <div
            className="message-content collab-md-content"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        ) : (
          normalizeBubbleContent(item.content)
        )}
      </div>
    )
  }

  const renderCardFooter = showCardFooter
    && !isMe
    && !isSystem
    && !bubble.isStreaming
    && !isEditing
    && Boolean(onFollowUp || (onToolVerify && groupedTools.total === 0))

  // ── 泳道内部嵌合态：直接作为列卡片中的一轮发言（用户追问或角色回复），无外层套娃边框 ──
  if (embeddedInLane) {
    return (
      <div className={`collab-lane-turn ${isMe ? 'is-user' : 'is-agent'}`}>
        {isEditing ? (
          <div className="collab-inplace-shell">
            <InplaceMessageEditor
              message={isMe
                ? { id: Date.now(), role: 'user', content: bubble.content, isStreaming: false, segments: [] }
                : { id: Date.now(), role: 'assistant', content: bubble.content, isStreaming: false, segments: bubble.segments }}
              onSave={handleEditSave}
              onSend={isMe && onEditSend ? handleEditSend : undefined}
              onCancel={() => setIsEditing(false)}
            />
          </div>
        ) : isMe ? (
          <div className="collab-lane-user-turn">
            <div className="collab-lane-user-head">
              <span className="collab-lane-user-label">{t('collab.message.laneUserLabel')}</span>
              {!bubble.isStreaming && bubble.content && (
                <div className="collab-lane-turn-actions">
                  {canMutate && onEditSave && (
                    <InplaceEditButton
                      onInplaceEdit={() => setIsEditing(true)}
                      disabled={busy}
                      title={t('collab.message.editFollowUpTitle')}
                    />
                  )}
                  {canMutate && onDelete && (
                    <DeleteMessageButton
                      onDelete={handleDelete}
                      disabled={busy}
                      title={t('collab.message.deleteLaneTurnTitle')}
                    />
                  )}
                  <CopyMessageButton copied={copied} onCopy={handleCopy} />
                </div>
              )}
            </div>
            <div className="collab-lane-user-body">
              {parsedUserMessage && parsedUserMessage.attachments.length > 0 && (
                <UserMessageAttachments attachments={parsedUserMessage.attachments} />
              )}
              {bodyHtml ? (
                <div
                  className="message-content collab-md-content"
                  dangerouslySetInnerHTML={{ __html: bodyHtml }}
                />
              ) : parsedUserMessage && parsedUserMessage.attachments.length > 0 ? null : (
                normalizeBubbleContent(bubble.content || '')
              )}
            </div>
          </div>
        ) : (
          <div className="collab-lane-agent-turn">
            {timelineItems.length > 0 ? (
              <>
                <div className="collab-flat-stream">
                  {timelineItems.map((item, idx) => renderFlatTimelineItem(item, idx, { external: false }))}
                  {waitingStatus && !askCards && (
                    <StreamStatusIndicator status={waitingStatus} variant="collab-inline" />
                  )}
                </div>
                {bubble.isEmptyReply && !bubble.isStreaming && !timelineItems.some((it) => it.kind === 'text') && (
                  <div className="collab-bubble-body">
                    <div className="collab-empty-reply-notice" role="status">
                      <AlertCircle size={13} />
                      <span>{COLLAB_UI_TEXT.emptyReplyFallbackHint}</span>
                    </div>
                  </div>
                )}
              </>
            ) : waitingStatus ? (
              <div className="collab-flat-stream">
                <StreamStatusIndicator status={waitingStatus} variant="collab-inline" />
              </div>
            ) : (
              <div className="collab-bubble-body">
                {bodyHtml ? (
                  <div
                    className="message-content collab-md-content"
                    dangerouslySetInnerHTML={{ __html: bodyHtml }}
                  />
                ) : bubble.isEmptyReply && !bubble.isStreaming ? (
                  <div className="collab-empty-reply-notice" role="status">
                    <AlertCircle size={13} />
                    <span>{COLLAB_UI_TEXT.emptyReplyFallbackHint}</span>
                  </div>
                ) : (
                  normalizeBubbleContent(bubble.content || '')
                )}
              </div>
            )}

            {askCards}
            {waitingStatus && askCards && (
              <StreamStatusIndicator status={waitingStatus} variant="collab-lane" />
            )}

            {!bubble.isStreaming && bubble.content && (
              <div className="collab-lane-agent-tools">
                <div className="collab-lane-turn-actions">
                  {canMutate && onEditSave && (
                    <InplaceEditButton
                      onInplaceEdit={() => setIsEditing(true)}
                      disabled={busy}
                      title={t('collab.message.editAgentTitle')}
                    />
                  )}
                  {canMutate && onDelete && (
                    <DeleteMessageButton
                      onDelete={handleDelete}
                      disabled={busy}
                      title={t('collab.message.deleteAgentSingleTitle')}
                    />
                  )}
                  <CopyMessageButton copied={copied} onCopy={handleCopy} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const rowRoleStyle = useMemo<CSSProperties | undefined>(
    () => (roleAccent ? ({ ['--collab-role-accent' as string]: roleAccent } as CSSProperties) : undefined),
    [roleAccent],
  )

  // 系统事件行（邀请入席 / 阶段推进 / 散会 / 异常提醒）：渲染为紧凑居中时间线轻胶囊，
  // 不套头像、不重复图标、不拉满大黄条、不附带无意义的复制按钮。
  if (isSystem) {
    const rawText = normalizeBubbleContent(bubble.content || '')
    const isWarn =
      bubble.id.startsWith('system-error') ||
      bubble.id.startsWith('system-empty') ||
      /^[⚠️⚠]/.test(rawText) ||
      rawText.includes('请求失败') ||
      rawText.includes(t('collab.ui.requestFailedPrefix')) ||
      rawText.includes('未收到角色回复') ||
      rawText.includes(t('collab.ui.noReplyMessage'))
    const cleanText = rawText.replace(/^(?:[ⓘ⚠️⚠]\s*)+/, '').trim()
    const isSummon = cleanText.startsWith('已邀请') || cleanText.startsWith('Invited ')
    const SystemIcon = isWarn ? AlertCircle : isSummon ? UserPlus : Info

    return (
      <div className="collab-message-row is-system" role="status">
        <div className={`collab-system-pill${isWarn ? ' is-warn' : ''}`}>
          <SystemIcon size={12.5} strokeWidth={1.9} className="collab-system-pill-icon" aria-hidden="true" />
          <span className="collab-system-pill-text">{cleanText || rawText}</span>
        </div>
      </div>
    )
  }

  const hasEmptyReplyNotice = !isMe && !isSystem && bubble.isEmptyReply && !bubble.isStreaming

  return (
    <div
      className={`collab-message-row ${isMe ? 'is-user' : isSystem ? 'is-system' : 'is-agent'}${compact ? ' is-compact' : ''}`}
      style={rowRoleStyle}
    >
      {!isMe && !compact && (
        <span className={`collab-message-avatar ${isSystem ? 'is-system' : 'is-agent'}`}>
          {isSystem ? (
            bubble.avatar
          ) : (
            <AgentAvatar
              name={sourceAgent?.name || bubble.agentName}
              src={getAvatarSrc(avatarEntity)}
              avatar={getAvatarFallback(avatarEntity, bubble.avatar || '')}
              fallbackAvatar="AI"
              imageClassName="collab-avatar-img"
              plainClassName="collab-avatar-fallback"
            />
          )}
        </span>
      )}

      <div className={`collab-message-main ${isMe ? 'is-user' : isSystem ? 'is-system' : 'is-agent'}${compact ? ' is-compact' : ''}`}>
        {!isSystem && (!compact || isMe) && (
          <ConversationMessageMeta
            className={`collab-message-header ${isMe ? 'is-user' : 'is-agent'}`}
            nameClassName="collab-message-name"
            name={displayName}
            trailing={
              !isMe && (roleLabel || bubble.isStreaming || modelShortName || durationLabel) ? (
                <span className="collab-meta-trailing">
                  {roleLabel && (
                    <span className="collab-msg-role-seal" title={roleInstruction || roleLabel}>
                      {roleLabel}
                    </span>
                  )}
                  {modelShortName && (
                    <span
                      className="collab-model-chip"
                      title={
                        !bubble.isStreaming && bubble.creditsUsed !== undefined
                          ? t('collab.message.modelCreditsTitle', { model: bubble.model || '', credits: bubble.creditsUsed })
                          : bubble.model
                      }
                    >
                      {modelShortName}
                    </span>
                  )}
                  {bubble.isStreaming ? (
                    <Loader2 size={10} className="animate-spin collab-stream-loader" />
                  ) : durationLabel ? (
                    <span className="collab-duration-chip">{durationLabel}</span>
                  ) : null}
                </span>
              ) : undefined
            }
          />
        )}

        <div className={`collab-bubble-card ${isMe ? 'is-user' : isSystem ? 'is-system' : 'is-agent'}${compact ? ' is-compact' : ''}`}>
          {!isSystem && !isMe && compact && (
            <div className="collab-compact-header">
              <div className="collab-compact-identity">
                <span className="collab-compact-avatar">
                  <AgentAvatar
                    name={sourceAgent?.name || bubble.agentName}
                    src={getAvatarSrc(avatarEntity)}
                    avatar={getAvatarFallback(avatarEntity, bubble.avatar || '')}
                    fallbackAvatar="AI"
                    imageClassName="collab-avatar-img"
                    plainClassName="collab-avatar-fallback"
                  />
                </span>
                <span className="collab-compact-name" title={displayName}>{displayName}</span>
              </div>
              <div className="collab-compact-header-right">
                {bubble.isStreaming ? (
                  hasActiveTools ? (
                    <span className="collab-live-tool-pill">
                      <span className="collab-live-dot" aria-hidden />
                      <span>{t('collab.message.callingToolPill', { label: groupedTools.callingLabels[0] })}</span>
                    </span>
                  ) : (
                    <Loader2 size={12} className="animate-spin collab-stream-loader" />
                  )
                ) : (
                  <>
                    {groupedTools.total > 0 && (
                      <span className="collab-compact-meta-badge">
                        {t('collab.message.calledToolsCount', { count: groupedTools.total })}
                      </span>
                    )}
                    {bubble.content && (
                      <div className="collab-compact-util-actions">
                        {canMutate && onEditSave && (
                          <InplaceEditButton
                            onInplaceEdit={() => setIsEditing(true)}
                            disabled={busy}
                            title={t('collab.message.editAgentTitle')}
                          />
                        )}
                        {canMutate && onDelete && (
                          <DeleteMessageButton
                            onDelete={handleDelete}
                            disabled={busy}
                            title={t('collab.message.deleteAgentRoundTitle')}
                          />
                        )}
                        <CopyMessageButton copied={copied} onCopy={handleCopy} />
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}

          {isEditing ? (
            <div className="collab-inplace-shell">
              <InplaceMessageEditor
                message={isMe
                  ? { id: Date.now(), role: 'user', content: bubble.content, isStreaming: false, segments: [] }
                  : // 角色气泡：assistant 模式——编辑器按 block_index 为该角色的
                    // text/thinking 段建槽位，保存走 block_patches（同单聊）
                    { id: Date.now(), role: 'assistant', content: bubble.content, isStreaming: false, segments: bubble.segments }}
                onSave={handleEditSave}
                onSend={isMe && onEditSend ? handleEditSend : undefined}
                onCancel={() => setIsEditing(false)}
              />
            </div>
          ) : (
            <>
              {!isMe && !isSystem && timelineItems.length > 0 ? (
                <>
                  <div className="collab-flat-stream">
                    {timelineItems.map((item, idx) => renderFlatTimelineItem(item, idx, { external: false }))}
                    {waitingStatus && !askCards && (
                      <StreamStatusIndicator status={waitingStatus} variant="collab-inline" />
                    )}
                  </div>
                  {bubble.isEmptyReply && !bubble.isStreaming && !timelineItems.some((it) => it.kind === 'text') && (
                    <div className="collab-empty-reply-notice" role="status">
                      <AlertCircle size={13} />
                      <span>{COLLAB_UI_TEXT.emptyReplyFallbackHint}</span>
                    </div>
                  )}
                </>
              ) : !isMe && !isSystem && waitingStatus && !askCards ? (
                <div className="collab-flat-stream">
                  <StreamStatusIndicator status={waitingStatus} variant="collab-inline" />
                </div>
              ) : !isMe && !isSystem && !bodyHtml && !normalizeBubbleContent(bubble.content || '') && !hasEmptyReplyNotice && Boolean(askCards || waitingStatus) ? null : (
                <div className="collab-bubble-body">
                  {isMe && parsedUserMessage && parsedUserMessage.attachments.length > 0 && (
                    <UserMessageAttachments attachments={parsedUserMessage.attachments} />
                  )}
                  {bodyHtml ? (
                    <div
                      className="message-content collab-md-content"
                      dangerouslySetInnerHTML={{ __html: bodyHtml }}
                    />
                  ) : isMe && parsedUserMessage && parsedUserMessage.attachments.length > 0 ? null : !isMe && !isSystem && bubble.isEmptyReply && !bubble.isStreaming ? (
                    <div className="collab-empty-reply-notice" role="status">
                      <AlertCircle size={13} />
                      <span>{COLLAB_UI_TEXT.emptyReplyFallbackHint}</span>
                    </div>
                  ) : (
                    normalizeBubbleContent(bubble.content || '')
                  )}
                </div>
              )}

              {askCards}
              {waitingStatus && askCards && (
                <StreamStatusIndicator status={waitingStatus} variant="collab-inline" />
              )}

              {renderCardFooter && (
                <div className="collab-card-footer">
                  {onFollowUp && (
                    <button
                      type="button"
                      className="collab-card-action-btn"
                      onClick={handleFollowUp}
                      disabled={busy}
                      title={t('collab.message.followUpCardTitle', { name: displayName })}
                    >
                      <CornerDownRight size={12.5} />
                      <span>{t('collab.message.followUp')}</span>
                    </button>
                  )}
                  {onToolVerify && groupedTools.total === 0 && (
                    <button
                      type="button"
                      className="collab-card-action-btn is-verify"
                      onClick={handleToolVerify}
                      disabled={busy}
                      title={t('collab.message.toolVerifyTitle', { name: displayName })}
                    >
                      <Wrench size={12} />
                      <span>{t('collab.message.toolVerify')}</span>
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {!compact && !bubble.isStreaming && bubble.content && (
          <div className={`collab-message-actions ${isMe ? 'is-user' : 'is-agent'}`}>
            {!isMe && !isSystem && !showCardFooter && onFollowUp && (
              <button
                type="button"
                className="collab-inline-followup-btn"
                onClick={handleFollowUp}
                disabled={busy}
                title={t('collab.message.followUpInlineTitle', { name: displayName })}
              >
                <CornerDownRight size={12} />
                <span>{t('collab.message.followUp')}</span>
              </button>
            )}
            {!isMe && !isSystem && !bubble.hasError && !bubble.isEmptyReply && onDispatchToChat && (
              <button
                type="button"
                className="collab-inline-followup-btn is-handoff"
                onClick={() => onDispatchToChat(bubble)}
                disabled={busy}
                title={t('collab.message.dispatchToChatTitle', { name: displayName })}
              >
                <ArrowUpRight size={12} />
                <span>{t('collab.message.dispatchToChat')}</span>
              </button>
            )}
            {!isMe && !isSystem && !bubble.hasError && !bubble.isEmptyReply && onArchiveDecision && (
              <button
                type="button"
                className="collab-inline-followup-btn"
                onClick={() => onArchiveDecision(bubble)}
                disabled={busy}
                title={t('collab.message.archiveDecisionTitle')}
              >
                <BookmarkPlus size={12} />
                <span>{t('collab.message.archiveDecision')}</span>
              </button>
            )}
            {canMutate && onEditSave && (
              <InplaceEditButton
                onInplaceEdit={() => setIsEditing(true)}
                disabled={busy}
                title={isMe
                  ? t('collab.message.editUserTitle')
                  : t('collab.message.editAgentTitle')}
              />
            )}
            {canMutate && onDelete && (
              <DeleteMessageButton
                onDelete={handleDelete}
                disabled={busy}
                title={isMe
                  ? t('collab.message.deleteUserRoundTitle')
                  : t('collab.message.deleteAgentRoundTitle')}
              />
            )}
            <CopyMessageButton copied={copied} onCopy={handleCopy} />
          </div>
        )}
      </div>

      {isMe && <span className="collab-message-avatar is-user">{t('collab.ui.userAvatar')}</span>}
    </div>
  )
}

export default memo(CollabMessageItem)
