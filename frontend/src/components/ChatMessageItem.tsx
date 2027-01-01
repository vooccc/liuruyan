import { memo, useMemo, useState } from 'react'
import { type Agent, type ContentSegment, type EditMessagePayload, type Message as MessageType } from '../api/chat'
import { ConversationMessageMeta, CopyMessageButton, DeleteMessageButton, InplaceEditButton, RollbackMessageButton } from './conversationUi'
import InplaceMessageEditor from './InplaceMessageEditor'
import { parseStoredRuntimeMessageContent } from './runtimeMessageContent'
import { RuntimeChainSegments } from './runtimeBlocks'
import { StreamStatusIndicator, deriveStreamWaitingStatus } from './StreamStatusIndicator'
import AgentAvatar from './AgentAvatar'
import { EnhancedTextBlock } from './EnhancedTextBlock'
import { renderUserMessageHtml } from './chatMarkdown'
import { CheckCircle2 } from 'lucide-react'
import UserMessageAttachments from './UserMessageAttachments'
import { parseUserMessageAttachments, type UserMessageAttachment } from './userAttachmentFooter'
import {
  isSameArchivedTaskBatch,
  isSameArchivedTaskBatches,
  type ArchivedTaskBatch,
} from './ArchivedTasksBadge'
import { useI18n } from '../i18n'

interface AskUserAnswerPayload {
  kind: 'ask_user_answer'
  answers: Array<{ question?: string; answer?: string }>
}

const ASK_USER_ANSWER_PREFIX = '[用户对 ask_user_question 的回答]'

function parseAskUserAnswerPayload(segments: ContentSegment[]): AskUserAnswerPayload | null {
  for (const segment of segments) {
    if (segment.type !== 'text') continue
    const content = String(segment.content || '').trim()
    if (!content.startsWith(ASK_USER_ANSWER_PREFIX)) continue
    const jsonText = content.slice(ASK_USER_ANSWER_PREFIX.length).trim()
    if (!jsonText) return null
    try {
      const parsed = JSON.parse(jsonText)
      if (
        parsed?.kind === 'ask_user_answer' &&
        Array.isArray(parsed.answers)
      ) {
        return parsed as AskUserAnswerPayload
      }
    } catch {
      return null
    }
  }
  return null
}

function AskUserAnswerSummary({ payload }: { payload: AskUserAnswerPayload }) {
  const { t } = useI18n()
  return (
    <div className="ask-answer-summary" aria-label={t('chat.msg.askSubmitted')}>
      <div className="ask-answer-summary-head">
        <CheckCircle2 size={14} />
        <span>{t('chat.msg.askSubmitted')}</span>
      </div>
      <div className="ask-answer-summary-list">
        {payload.answers.map((item, index) => (
          <div key={index} className="ask-answer-summary-item">
            {item.question && <div className="ask-answer-summary-question">{item.question}</div>}
            <div className="ask-answer-summary-answer">{item.answer || t('chat.msg.askEmpty')}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

interface ChatMessageItemProps {
  message: MessageType
  sourceAgent: Agent | null
  avatarSrc: string | null
  timeLabel: string
  copied: boolean
  onCopy: () => void
  expandedThinking: Set<string>
  onToggleThinking: (thinkingKey: string) => void
  expandedToolCalls: Set<string>
  onToggleToolCall: (toolKey: string) => void
  renderMarkdown: (text: string) => string
  askStatesByAskId?: import('./runtimeBlocks').AskStatesByAskId
  onSubmitAskAnswer?: (askId: string, toolUseId: string | undefined, answers: import('./AskUserQuestionCard').AskUserAnswer[]) => void
  /** 本条助手消息按收尾 segment 落锁的已完成任务批次列表（支持流式实时落地与单轮多批次） */
  archivedTaskBatches?: ArchivedTaskBatch[] | null
  /** 兼容旧单批次传参 */
  archivedTaskBatch?: ArchivedTaskBatch | null
  /** v6.1 编辑本条（user + assistant）：打开内联编辑器（取消/保存/发送）。
   *  user 消息的编辑器含「发送」= 保存并截断此条之后重发（原「修改并重新提问」
   *  语义）；assistant 只有取消/保存。 */
  onInplaceEdit?: (payload: EditMessagePayload) => Promise<void>
  /** v6.1 仅 user 消息传入：内联编辑器「发送」= 截断此条之后 + 以新文本重发。
   *  父组件（Chat）负责截断时机与发送流程；抛错时编辑器保持打开。 */
  onSendEdit?: (text: string) => Promise<void>
  /** v6 标记式修改：本条在「编辑重发」中的标记态——
   *  'target' = 本条是被标记待重发的消息（高亮，仅发送在途的短暂窗口）；
   *  'after'  = 本条在标记消息之后，发送时将被替换（视觉压暗提示）；
   *  null     = 无标记。 */
  editMark?: 'target' | 'after' | null
  /** 回滚到本条（user / assistant 都可）：截断到本条之前 + 确认弹窗 */
  onRollback?: () => void
  /** v5 (2026-05-26) 删除本条（user / assistant 都可）：仅删该条，
   *  assistant 会连带删紧随其后的 tool_result artifact；之后的对话原样保留。 */
  onDelete?: () => void
  /** 父组件正在 streaming / busy；为 true 时编辑/回滚按钮 disabled */
  isBusy?: boolean
  sessionId?: string | null
}

function ChatMessageItem({
  message,
  sourceAgent,
  avatarSrc,
  timeLabel,
  copied,
  onCopy,
  expandedThinking,
  onToggleThinking,
  expandedToolCalls,
  onToggleToolCall,
  renderMarkdown,
  askStatesByAskId,
  onSubmitAskAnswer,
  archivedTaskBatches,
  archivedTaskBatch,
  onInplaceEdit,
  onSendEdit,
  editMark,
  onRollback,
  onDelete,
  isBusy,
  sessionId,
}: ChatMessageItemProps) {
  const { locale, t } = useI18n()
  // v4 (2026-05-22) L2 原地编辑：本地展开/收起 state，不上提到父级
  // （编辑器是组件局部 UI 模态，没必要污染父级 store / re-render）
  const [isInplaceEditing, setIsInplaceEditing] = useState(false)
  const rawVisibleSegments = message.segments || []

  // 用户消息：把 backend 拼在 message 末尾的"[附件 ...]\n- /path"footer 抽出来，
  // text segment 展示用 cleanedText（不让用户气泡里出现一片裸路径），footer 里的图
  // 单独走 UserMessageAttachments 组件渲染缩略图卡。
  // - 仅 cleanedText 为空 + 至少有一张附件时丢掉空 text segment（防纯图消息出空气泡）
  // - 非 user 消息原样透传
  const userAttachments: UserMessageAttachment[] = []
  const visibleSegments = (() => {
    if (message.role !== 'user') return rawVisibleSegments
    const out: ContentSegment[] = []
    for (const seg of rawVisibleSegments) {
      if (seg.type !== 'text') {
        out.push(seg)
        continue
      }
      const parsed = parseUserMessageAttachments(String(seg.content || ''))
      if (parsed.attachments.length > 0) {
        userAttachments.push(...parsed.attachments)
      }
      const cleaned = parsed.cleanedText
      if (!cleaned && parsed.attachments.length > 0) {
        // 纯附件消息：丢掉这个 text segment
        continue
      }
      out.push({ ...seg, content: cleaned })
    }
    return out
  })()
  const askUserAnswerPayload = message.role === 'user'
    ? parseAskUserAnswerPayload(visibleSegments)
    : null
  const hasVisibleSegments = visibleSegments.length > 0 && !askUserAnswerPayload
  const hasUserAttachments = userAttachments.length > 0

  // 统一流式等待状态机（方案 B，与议事厅同源）：
  // - 首块到达前 → 思考中…
  // - 整批工具刚跑完、模型消化结果 → 整理结果中…（并修复并发工具仅完成部分时误报的边界）
  // - ask 提问卡待点选 → 等待你的选择…；刚提交答案 / 上下文压缩完成 → 继续处理中…
  const waitingStatus = useMemo(
    () => (message.role === 'assistant'
      ? deriveStreamWaitingStatus({
          isStreaming: Boolean(message.isStreaming),
          segments: message.segments,
          content: message.content,
          askStatesByAskId,
          locale,
        })
      : null),
    [askStatesByAskId, locale, message.content, message.isStreaming, message.role, message.segments],
  )
  const isWaitingFirstChunk = waitingStatus?.phase === 'waiting_first'
  return (
    <div
      data-turn-msg-id={message.role === 'user' ? message.id : undefined}
      className={`message-row ${message.role}${message.isStreaming ? ' is-streaming' : ''}${
        editMark === 'target' ? ' is-edit-target' : ''
      }${editMark === 'after' ? ' is-edit-dimmed' : ''}`}
    >
      <div className={`message-avatar ${message.role}`}>
        {message.role === 'assistant' ? (
          <AgentAvatar
            name={sourceAgent?.name}
            src={avatarSrc}
            imageClassName="message-avatar-img"
            plainClassName="message-avatar-fallback"
          />
        ) : t('chat.msg.me')}
      </div>

      <div className="message-body">
        <ConversationMessageMeta
          className="message-header"
          nameClassName="message-name"
          timeClassName="message-time"
          name={message.role === 'assistant' ? (sourceAgent?.name || t('chat.msg.assistantFallback')) : t('chat.msg.me')}
          time={timeLabel}
          order={message.role === 'assistant' ? 'name-first' : 'time-first'}
        />

        <div className="message-content-wrapper">
          {/* v4 (2026-05-22) L2 原地编辑：编辑模式下用 InplaceMessageEditor 占满
              content-wrapper，其它正文（思考/工具调用卡 / 占位）一律不渲染，
              避免运行态 UI 与编辑器视觉冲突。退出编辑后正常恢复。 */}
          {isInplaceEditing && onInplaceEdit ? (
            <InplaceMessageEditor
              message={message}
              onCancel={() => setIsInplaceEditing(false)}
              onSave={async (payload) => {
                await onInplaceEdit(payload)
                setIsInplaceEditing(false)
              }}
              onSend={message.role === 'user' && onSendEdit ? async (text) => {
                await onSendEdit(text)
                // 发送成功：此条消息将被截断替换，直接收起编辑器；
                // 失败时 onSendEdit 抛错，走编辑器内错误横幅并保持打开
                setIsInplaceEditing(false)
              } : undefined}
            />
          ) : (
          <>
          {isWaitingFirstChunk && waitingStatus && (
            // 占位复刻真实 RuntimeThinkingBlock 头部位置与高度，首个 thinking 到达时原地无缝接管
            <StreamStatusIndicator status={waitingStatus} variant="chat" />
          )}
          {hasUserAttachments && (
            // 用户消息上传的图片缩略图带（点击可看大图）。在文本之前渲染，
            // 跟微信/Cascade 习惯一致：图在上、文字在下。
            <UserMessageAttachments attachments={userAttachments} />
          )}
          {askUserAnswerPayload && <AskUserAnswerSummary payload={askUserAnswerPayload} />}
          {hasVisibleSegments && (
            <>
              <RuntimeChainSegments
                segments={visibleSegments}
                variant="chat"
                messageId={message.id}
                sessionId={sessionId}
                sourceAgent={sourceAgent}
                streaming={message.isStreaming}
                expandedThinking={expandedThinking}
                onToggleThinking={onToggleThinking}
                expandedToolCalls={expandedToolCalls}
                onToggleToolCall={onToggleToolCall}
                renderMarkdown={message.role === 'user' ? renderUserMessageHtml : renderMarkdown}
                askStatesByAskId={askStatesByAskId}
                onSubmitAskAnswer={onSubmitAskAnswer}
                archivedTaskBatches={
                  message.role === 'assistant'
                    ? archivedTaskBatches ?? (archivedTaskBatch ? [archivedTaskBatch] : null)
                    : null
                }
              />
            </>
          )}

          {(() => {
            if (message.role !== 'assistant') return null
            if ((message.segments?.length || 0) > 0) return null

            const displayText = parseStoredRuntimeMessageContent(message.content || '').text
            if (!displayText.trim()) return null

            // 使用增强文本块
            return (
              <EnhancedTextBlock
                content={displayText}
                renderMarkdown={renderMarkdown}
              />
            )
          })()}

          {waitingStatus && !isWaitingFirstChunk && (
            <StreamStatusIndicator status={waitingStatus} variant="chat" />
          )}

          </>
          )}
        </div>

        {!message.isStreaming && !isInplaceEditing && (message.content || (message.role === 'assistant' && typeof message.credits_used === 'number' && Number.isFinite(message.credits_used))) && (
          <div className="message-footer">
            {message.content && (
              <div className="message-actions">
                {/* v6.1 按钮合并：原「修改并重新提问」（RotateCcw，截断重发）并入
                    内联编辑器的「发送」按钮；PenLine 成为唯一编辑入口 ——
                    user 消息编辑器内可选「保存」（只改文字）或「发送」（截断重发）。
                    顺序：回滚（左）→ 编辑 → 删除 → 复制（右），破坏性从左到右递减。 */}
                {onRollback && (
                  <RollbackMessageButton onRollback={onRollback} disabled={isBusy} />
                )}
                {onInplaceEdit && (message.role === 'user' || message.role === 'assistant') && (
                  <InplaceEditButton
                    onInplaceEdit={() => setIsInplaceEditing(true)}
                    active={isInplaceEditing}
                    disabled={isBusy}
                    title={message.role === 'user'
                      ? t('chat.msg.editUserTitle')
                      : undefined}
                  />
                )}
                {onDelete && (
                  <DeleteMessageButton onDelete={onDelete} disabled={isBusy} />
                )}
                <CopyMessageButton copied={copied} onCopy={onCopy} />
              </div>
            )}
            {message.role === 'assistant' && typeof message.credits_used === 'number' && Number.isFinite(message.credits_used) && (
              <span
                className="message-credit-cost"
                title={t('chat.msg.creditsCostTitle', { credits: message.credits_used.toFixed(2) })}
              >
                <span>{t('chat.msg.creditsCostLabel')}</span>
                <svg className="message-credit-diamond" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M8 1.5L13.5 8L8 14.5L2.5 8L8 1.5Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                </svg>
                <span>{message.credits_used.toFixed(2)}</span>
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * memo 比较器：让长会话流式时只重渲染「正在流式的那条消息」，跳过所有历史消息。
 *
 * 关键设计——**忽略回调身份**（onCopy / onToggleThinking / onToggleToolCall /
 * onInplaceEdit / onSendEdit / onRollback / onDelete /
 * onSubmitAskAnswer）：ChatTimeline 在 map 里给每条消息每次 render 都新建这些内联
 * 回调，且必须通过 latestCallbacksRef 间接调用父级回调，确保历史消息被 memo 跳过时
 * 仍执行最新闭包（如切换模型后编辑并重发旧消息，使用新选中的模型而非旧闭包）。若按身份
 * 比较，memo 永远命中不了。改为只比较真正影响本条渲染的数据：
 * - message 引用（流式时只有当前条换新引用，历史条引用不变）
 * - 展示态标量 / 稳定引用（sourceAgent / avatarSrc / timeLabel / copied / 两个展开
 *   Set / renderMarkdown / askStatesByAskId / isBusy / sessionId）。流式期间用户不
 *   toggle，两个 Set 引用恒定 → 历史条被跳过；toggle（罕见）时 Set 换引用 → 整列表
 *   重渲染，可接受。
 * - 可选回调的**存在性**（!! 比较）：按钮按存在性渲染，存在性翻转必须重渲染。
 */
export function arePropsEqual(prev: ChatMessageItemProps, next: ChatMessageItemProps): boolean {
  return (
    prev.message === next.message &&
    prev.sourceAgent === next.sourceAgent &&
    prev.avatarSrc === next.avatarSrc &&
    prev.timeLabel === next.timeLabel &&
    prev.copied === next.copied &&
    prev.expandedThinking === next.expandedThinking &&
    prev.expandedToolCalls === next.expandedToolCalls &&
    prev.renderMarkdown === next.renderMarkdown &&
    prev.askStatesByAskId === next.askStatesByAskId &&
    isSameArchivedTaskBatch(prev.archivedTaskBatch, next.archivedTaskBatch) &&
    isSameArchivedTaskBatches(prev.archivedTaskBatches, next.archivedTaskBatches) &&
    prev.isBusy === next.isBusy &&
    prev.sessionId === next.sessionId &&
    prev.editMark === next.editMark &&
    !!prev.onInplaceEdit === !!next.onInplaceEdit &&
    !!prev.onSendEdit === !!next.onSendEdit &&
    !!prev.onRollback === !!next.onRollback &&
    !!prev.onDelete === !!next.onDelete &&
    !!prev.onSubmitAskAnswer === !!next.onSubmitAskAnswer
  )
}

export default memo(ChatMessageItem, arePropsEqual)
