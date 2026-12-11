import { AlertCircle, ChevronDown, CornerDownRight, Loader2, Wrench } from 'lucide-react'
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import type { Agent, ContentSegment, EditMessagePayload } from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { ConversationMessageMeta, CopyMessageButton, DeleteMessageButton, InplaceEditButton } from './conversationUi'
import AskUserQuestionCard, { type AskUserAnswer } from './AskUserQuestionCard'
import InplaceMessageEditor from './InplaceMessageEditor'
import UserMessageAttachments from './UserMessageAttachments'
import { parseUserMessageAttachments } from './userAttachmentFooter'
import { renderChatMarkdown, renderUserMessageHtml } from './chatMarkdown'
import {
  RuntimeChainSegments,
  tryParseAskPayload,
  type AskStatesByAskId,
} from './runtimeBlocks'
import { getRuntimeChainSummary, hasDetailedRuntimeChain } from './runtimeDisplay'
import {
  formatCollabDuration,
  formatCollabModelShortName,
  summarizeCollabToolsGrouped,
} from './collabRuntime'
import { COLLAB_UI_TEXT } from './collabUiText'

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
  /** 协作进行中禁用编辑/删除 */
  busy?: boolean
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
  onToolVerify,
  askStatesByAskId,
  onSubmitAskAnswer,
  onEditSave,
  onEditSend,
  onDelete,
  busy = false,
}: CollabMessageItemProps) {
  const detailedChain = useMemo(() => hasDetailedRuntimeChain(bubble.segments), [bubble.segments])
  const chainSummary = useMemo(() => getRuntimeChainSummary(bubble.segments), [bubble.segments])
  const groupedTools = useMemo(() => summarizeCollabToolsGrouped(bubble.segments), [bubble.segments])
  const thinkingCount = useMemo(
    () => bubble.segments.filter((segment) => segment.type === 'thinking').length,
    [bubble.segments],
  )
  const displayName = isMe ? '我' : bubble.agentName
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

  // P1 2026-09-29：正文从纯文本升级为 markdown（与单聊同一 renderChatMarkdown
  // 管线：GFM 表格、breaks、代码高亮、复制按钮）。useMemo 锁在 content 上：
  // 工具调用/状态更新流式到达时不重跑 markdown 编译，彻底消除并行流式卡顿。
  const bodyHtml = useMemo(() => {
    if (isMe) {
      const rawUserText = parsedUserMessage ? parsedUserMessage.cleanedText : (bubble.content || '')
      return rawUserText.trim() ? renderUserMessageHtml(rawUserText) : ''
    }
    const rawBody = normalizeMarkdownContent(bubble.content || '')
    return rawBody.trim() ? renderChatMarkdown(rawBody) : ''
  }, [bubble.content, isMe, parsedUserMessage])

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
      const executionState = payload.resolvedAnswers?.length
        ? ('submitted' as const)
        : askState?.state
      nodes.push(
        <AskUserQuestionCard
          key={`collab-ask-${bubble.id}-${index}`}
          payload={payload}
          toolUseId={segment.tool_use_id}
          executionState={executionState}
          executionError={askState?.error ?? null}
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
  const handleToggleChain = useCallback(() => {
    onToggleChain(bubble.id)
  }, [bubble.id, onToggleChain])
  const handleFollowUp = useCallback(() => {
    if (!onFollowUp || !bubble.agentId) return
    onFollowUp(bubble.agentId)
  }, [bubble.agentId, onFollowUp])
  const handleToolVerify = useCallback(() => {
    if (!onToolVerify || !bubble.agentId) return
    onToolVerify(bubble.agentId)
  }, [bubble.agentId, onToolVerify])

  const visibleToolGroups = groupedTools.groups.slice(0, 3)
  const overflowGroupCount = Math.max(0, groupedTools.groups.length - visibleToolGroups.length)
  const hasActiveTools = groupedTools.callingLabels.length > 0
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
              <span className="collab-lane-user-label">你追问</span>
              {!bubble.isStreaming && bubble.content && (
                <div className="collab-lane-turn-actions">
                  {canMutate && onEditSave && (
                    <InplaceEditButton
                      onInplaceEdit={() => setIsEditing(true)}
                      disabled={busy}
                      title="编辑这条追问"
                    />
                  )}
                  {canMutate && onDelete && (
                    <DeleteMessageButton
                      onDelete={handleDelete}
                      disabled={busy}
                      title="删除这条泳道追问及回复"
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
            {detailedChain && (
              <div className="collab-chain-shell">
                <button
                  type="button"
                  className={`collab-chain-toggle ${bubble.chainExpanded ? 'expanded' : ''}`}
                  onClick={handleToggleChain}
                >
                  <span className="collab-chain-toggle-main">
                    <span className="collab-chain-toggle-label">{bubble.chainExpanded ? '收起链路' : '展开链路'}</span>
                    {hasActiveTools ? (
                      <span className="collab-chain-live-state">
                        <span className="collab-live-dot" aria-hidden />
                        <span>正在执行 · {groupedTools.callingLabels.join('、')}</span>
                      </span>
                    ) : !bubble.chainExpanded && groupedTools.groups.length > 0 ? (
                      <span className="collab-chain-tool-summary">
                        {thinkingCount > 0 && (
                          <span className="collab-chain-toggle-summary">{thinkingCount} 段思考</span>
                        )}
                        {visibleToolGroups.map((group) => (
                          <span key={group.label} className="collab-chain-tool-tag">
                            {group.label} ×{group.count}
                          </span>
                        ))}
                        {overflowGroupCount > 0 && (
                          <span className="collab-chain-tool-tag is-more">+{overflowGroupCount}</span>
                        )}
                      </span>
                    ) : (
                      chainSummary && <span className="collab-chain-toggle-summary">{chainSummary}</span>
                    )}
                  </span>
                  <ChevronDown size={14} className="collab-chain-toggle-icon" />
                </button>

                {bubble.chainExpanded && (
                  <div className="collab-chain-panel">
                    <RuntimeChainSegments
                      segments={bubble.segments}
                      variant="collab"
                      messageId={bubble.id}
                      expandedThinking={expandedThinking}
                      onToggleThinking={toggleThinking}
                      expandedToolCalls={expandedToolCalls}
                      onToggleToolCall={toggleToolCall}
                    />
                  </div>
                )}
              </div>
            )}

            <div className={`collab-bubble-body${bubble.isStreaming && bodyHtml ? ' is-streaming' : ''}`}>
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
                <>
                  {normalizeBubbleContent(bubble.content || '')}
                  {bubble.isStreaming && (
                    <span className="collab-stream-caret is-agent">▍</span>
                  )}
                </>
              )}
            </div>

            {askCards}

            {!bubble.isStreaming && bubble.content && (
              <div className="collab-lane-agent-tools">
                <div className="collab-lane-turn-actions">
                  {canMutate && onEditSave && (
                    <InplaceEditButton
                      onInplaceEdit={() => setIsEditing(true)}
                      disabled={busy}
                      title="编辑这条发言（只改文字，不影响之后对话）"
                    />
                  )}
                  {canMutate && onDelete && (
                    <DeleteMessageButton
                      onDelete={handleDelete}
                      disabled={busy}
                      title="删除这条发言"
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

  return (
    <div className={`collab-message-row ${isMe ? 'is-user' : isSystem ? 'is-system' : 'is-agent'}${compact ? ' is-compact' : ''}`}>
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
              bubble.isStreaming ? (
                <span className="collab-meta-trailing">
                  {modelShortName && (
                    <span className="collab-model-chip" title={bubble.model}>
                      {modelShortName}
                    </span>
                  )}
                  <Loader2 size={10} className="animate-spin collab-stream-loader" />
                </span>
              ) : !isMe && (modelShortName || durationLabel) ? (
                <span className="collab-meta-trailing">
                  {modelShortName && (
                    <span
                      className="collab-model-chip"
                      title={
                        bubble.creditsUsed !== undefined
                          ? `${bubble.model} · 消耗 ${bubble.creditsUsed} 积分`
                          : bubble.model
                      }
                    >
                      {modelShortName}
                    </span>
                  )}
                  {durationLabel && <span className="collab-duration-chip">{durationLabel}</span>}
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
                      <span>{groupedTools.callingLabels[0]}中…</span>
                    </span>
                  ) : (
                    <Loader2 size={12} className="animate-spin collab-stream-loader" />
                  )
                ) : (
                  <>
                    {groupedTools.total > 0 && (
                      <span className="collab-compact-meta-badge">
                        已调 {groupedTools.total} 次工具
                      </span>
                    )}
                    {bubble.content && (
                      <div className="collab-compact-util-actions">
                        {canMutate && onEditSave && (
                          <InplaceEditButton
                            onInplaceEdit={() => setIsEditing(true)}
                            disabled={busy}
                            title="编辑这条发言（只改文字，不影响之后对话）"
                          />
                        )}
                        {canMutate && onDelete && (
                          <DeleteMessageButton
                            onDelete={handleDelete}
                            disabled={busy}
                            title="删除该角色在本轮的这条发言（其他角色保留）"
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
              {!isMe && !isSystem && detailedChain && (
                <div className="collab-chain-shell">
                  <button
                    type="button"
                    className={`collab-chain-toggle ${bubble.chainExpanded ? 'expanded' : ''}`}
                    onClick={handleToggleChain}
                  >
                    <span className="collab-chain-toggle-main">
                      <span className="collab-chain-toggle-label">{bubble.chainExpanded ? '收起链路' : '展开链路'}</span>
                      {hasActiveTools ? (
                        <span className="collab-chain-live-state">
                          <span className="collab-live-dot" aria-hidden />
                          <span>正在执行 · {groupedTools.callingLabels.join('、')}</span>
                        </span>
                      ) : !bubble.chainExpanded && groupedTools.groups.length > 0 ? (
                        <span className="collab-chain-tool-summary">
                          {thinkingCount > 0 && (
                            <span className="collab-chain-toggle-summary">{thinkingCount} 段思考</span>
                          )}
                          {visibleToolGroups.map((group) => (
                            <span key={group.label} className="collab-chain-tool-tag">
                              {group.label} ×{group.count}
                            </span>
                          ))}
                          {overflowGroupCount > 0 && (
                            <span className="collab-chain-tool-tag is-more">+{overflowGroupCount}</span>
                          )}
                        </span>
                      ) : (
                        chainSummary && <span className="collab-chain-toggle-summary">{chainSummary}</span>
                      )}
                    </span>
                    <ChevronDown size={14} className="collab-chain-toggle-icon" />
                  </button>

                  {bubble.chainExpanded && (
                    <div className="collab-chain-panel">
                      <RuntimeChainSegments
                        segments={bubble.segments}
                        variant="collab"
                        messageId={bubble.id}
                        expandedThinking={expandedThinking}
                        onToggleThinking={toggleThinking}
                        expandedToolCalls={expandedToolCalls}
                        onToggleToolCall={toggleToolCall}
                      />
                    </div>
                  )}
                </div>
              )}

              <div className={`collab-bubble-body${bubble.isStreaming && bodyHtml ? ' is-streaming' : ''}`}>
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
                  <>
                    {normalizeBubbleContent(bubble.content || '')}
                    {bubble.isStreaming && (
                      <span className={`collab-stream-caret ${isMe ? 'is-user' : 'is-agent'}`}>▍</span>
                    )}
                  </>
                )}
              </div>

              {askCards}

              {renderCardFooter && (
                <div className="collab-card-footer">
                  {onFollowUp && (
                    <button
                      type="button"
                      className="collab-card-action-btn"
                      onClick={handleFollowUp}
                      disabled={busy}
                      title={`只向 ${displayName} 定向追问、要求补充或深入讨论`}
                    >
                      <CornerDownRight size={12.5} />
                      <span>追问</span>
                    </button>
                  )}
                  {onToolVerify && groupedTools.total === 0 && (
                    <button
                      type="button"
                      className="collab-card-action-btn is-verify"
                      onClick={handleToolVerify}
                      disabled={busy}
                      title={`让 ${displayName} 调用工具实地核查目标后再补充基于证据的判断`}
                    >
                      <Wrench size={12} />
                      <span>动手查证</span>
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
                title={`只向 ${displayName} 定向追问`}
              >
                <CornerDownRight size={12} />
                <span>追问</span>
              </button>
            )}
            {canMutate && onEditSave && (
              <InplaceEditButton
                onInplaceEdit={() => setIsEditing(true)}
                disabled={busy}
                title={isMe
                  ? '编辑本条（保存=只改文字 / 发送=截断之后重跑一轮）'
                  : '编辑这条发言（只改文字，不影响之后对话）'}
              />
            )}
            {canMutate && onDelete && (
              <DeleteMessageButton
                onDelete={handleDelete}
                disabled={busy}
                title={isMe
                  ? '删除这一轮（你的消息 + 本轮全部角色回复），之后对话保留'
                  : '删除该角色在本轮的这条发言（其他角色保留）'}
              />
            )}
            <CopyMessageButton copied={copied} onCopy={handleCopy} />
          </div>
        )}
      </div>

      {isMe && <span className="collab-message-avatar is-user">我</span>}
    </div>
  )
}

export default memo(CollabMessageItem)
