import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { Columns, CornerDownRight, EyeOff, GitMerge, ListOrdered, Square, X } from 'lucide-react'
import type { Agent, CollabComposerMode } from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import CollabSpeakerPicker, { CollabSpeakerTrigger } from './CollabSpeakerPicker'
import { SendGlyph } from './conversationUi'

interface CollabInputComposerProps {
  input: string
  isChatting: boolean
  /** 场景已散会（scene_update is_active=false）：禁输入禁发送 */
  disabled?: boolean
  placeholder: string
  sendLabel: string
  stopLabel: string
  /** 当前场景的参与者 id（候选池） */
  participants: string[]
  /** 全角色目录（lookup name/avatar） */
  agents: Agent[]
  /** 已指定的发言序列（粘性，由 CollabChat 持有） */
  speakers: string[]
  /** 当前底部主输入框发言模式：sequential=依次轮答 | parallel=并行盲答多视角 */
  collabMode: CollabComposerMode
  /** 纯净盲审开关：开启后屏蔽角色历史长期记忆（MEMORY.md）与跨会话感知 */
  cleanBlind?: boolean
  onCleanBlindChange?: (next: boolean) => void
  /** 上方是否存在尚未合流的独立并行泳道（底部主输入框发言将自动合流） */
  hasActiveParallelWave?: boolean
  /** 定向追问目标角色（一次性覆盖，发送后自动清空，不改粘性模式） */
  followUpAgent?: Agent | null
  onClearFollowUp?: () => void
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
  participants,
  agents,
  speakers,
  collabMode,
  cleanBlind = false,
  onCleanBlindChange,
  hasActiveParallelWave = false,
  followUpAgent = null,
  onClearFollowUp,
  focusSignal = 0,
  onCollabModeChange,
  onSpeakersChange,
  onInputChange,
  onSend,
  onStop,
}: CollabInputComposerProps) {
  const canParallel = participants.length >= 2
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  // ── textarea 自适应高度（最高 ~150px 后启用滚动） ──
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const next = Math.min(el.scrollHeight, TEXTAREA_MAX_HEIGHT)
    el.style.height = `${next}px`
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
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (!isChatting && !disabled && input.trim()) onSend()
      return
    }
    if (event.key === 'Escape' && followUpAgent && !input.trim()) {
      event.preventDefault()
      onClearFollowUp?.()
    }
  }

  const handleModeClick = (nextMode: CollabComposerMode) => {
    if (followUpAgent) onClearFollowUp?.()
    onCollabModeChange(nextMode)
  }

  return (
    <div className="collab-input-shell">
      <div className={`collab-input-card${followUpAgent ? ' is-followup' : hasActiveParallelWave ? ' is-merge-ready' : ''}`}>
        {followUpAgent ? (
          <div className="collab-followup-bar" role="status">
            <div className="collab-followup-bar-left">
              <CornerDownRight size={13} className="collab-followup-icon" />
              <span className="collab-followup-label">定向追问</span>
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
              <span className="collab-followup-hint">本轮仅 TA 独立回应</span>
            </div>
            <button
              type="button"
              className="collab-followup-close"
              onClick={onClearFollowUp}
              title="取消定向追问（Esc）"
              aria-label="取消定向追问"
            >
              <X size={13} />
            </button>
          </div>
        ) : hasActiveParallelWave ? (
          <div className="collab-merge-bar" role="status">
            <GitMerge size={12.5} className="collab-merge-icon" />
            <span className="collab-merge-label">
              {collabMode === 'parallel' ? '合流并开启新一波盲答' : '合流讨论'}
            </span>
            <span className="collab-merge-hint">
              {collabMode === 'parallel'
                ? '上方支线将先合流，再围绕新议题重新分叉'
                : '在此发送将封口上方独立支线，双方互见全部结论（单人追问请用各列小输入框）'}
            </span>
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          value={input}
          onChange={(event) => onInputChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          disabled={isChatting || disabled}
          autoFocus
          rows={1}
          className="collab-input-textarea"
        />
        <div className="collab-input-toolbar">
          <div className="collab-input-toolbar-left">
            <div
              className={`collab-mode-switch${collabMode === 'parallel' ? ' is-parallel' : ''}${followUpAgent ? ' is-muted' : ''}`}
              role="group"
              aria-label="发言协作模式"
            >
              <button
                type="button"
                className={`collab-mode-option${collabMode === 'sequential' ? ' is-active' : ''}`}
                disabled={isChatting || disabled}
                aria-pressed={collabMode === 'sequential'}
                onClick={() => handleModeClick('sequential')}
                title="依次轮答：角色按顺序发言，后发言者能看到前面角色的回复"
              >
                <ListOrdered size={12.5} />
                <span>依次轮答</span>
              </button>
              <button
                type="button"
                className={`collab-mode-option${collabMode === 'parallel' ? ' is-active' : ''}`}
                disabled={isChatting || disabled || !canParallel}
                aria-pressed={collabMode === 'parallel'}
                onClick={() => handleModeClick('parallel')}
                title={
                  canParallel
                    ? '并行盲答：多位角色同时独立思考与回复，互不见本轮他人答案，避免从众'
                    : '至少需要 2 位参与者才能开启并行盲答'
                }
              >
                <Columns size={12.5} />
                <span>并行盲答</span>
              </button>
            </div>
            <CollabSpeakerTrigger
              value={speakers}
              agents={agents}
              isOpen={pickerOpen}
              onToggle={() => setPickerOpen((prev) => !prev)}
              buttonRef={triggerRef}
            />
            {onCleanBlindChange && (
              <button
                type="button"
                className={`collab-clean-blind-btn${cleanBlind ? ' is-active' : ''}`}
                disabled={isChatting || disabled}
                aria-pressed={cleanBlind}
                onClick={() => onCleanBlindChange(!cleanBlind)}
                title={
                  cleanBlind
                    ? '纯净盲审已开启：不注入角色历史记忆（MEMORY.md）与跨会话感知，避免直接复述旧结论；再次点击恢复携带记忆'
                    : '纯净盲审：开启后本场对话跳过角色历史长期记忆，强制基于当前问题与现场工具重新判断'
                }
              >
                <EyeOff size={12.5} />
                <span>纯净盲审</span>
              </button>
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
          <div className="collab-input-toolbar-right">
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
                onClick={onSend}
                disabled={!input.trim() || disabled}
                title={sendLabel}
                aria-label={sendLabel}
              >
                <SendGlyph />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
