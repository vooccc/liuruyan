import { Suspense, lazy, useEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react'
import { Check, ChevronDown, ChevronRight, CornerDownLeft, Loader2, Square } from 'lucide-react'
import type { Agent, Model } from '../api/chat'
import ChatModelPicker, { type ModelTuningPatch } from './ChatModelPicker'
const AcpRoleModelPicker = lazy(() => import('./AcpRoleModelPicker'))
import { SessionTokenUsageBadge } from './SessionTokenUsageBadge'
import type { ReasoningEffortSelection } from './reasoningEffort'
// voice 孤岛模块：流式语音输入（项目里唯一的语音输入入口）。
// 撤除本功能：删掉本 import + 下方 <VoiceInputSlot> 渲染块，再删 frontend/src/voice/ 目录。
import { VoiceInputSlot, type VoiceStreamButtonRef } from '../voice'
import { SendGlyph } from './conversationUi'
import { CHAT_UI_TEXT } from './chatUiText'
import {
  EXECUTION_PERMISSION_OPTIONS,
  type ExecutionPermissionMode,
  getExecutionPermissionOption,
} from './chatInputModes'

interface ChatInputBottomToolbarProps {
  /** 当前会话 ID（用于在模型选择器右侧渲染上下文水位圆环） */
  sessionId?: string | null
  /** 左侧快捷动作组（+ / 附件 / 传音），收拢进底栏彻底消除第三层 */
  leftActions?: ReactNode
  /** 当前会话角色：若为 ACP 原生角色则展示专属 ACP 模型/思考深度选择器 */
  currentAgent?: Agent | null
  selectedInputMode: ExecutionPermissionMode
  currentModelMeta: Model | null
  customModels: Model[]
  loadingModels?: boolean
  selectedModel: string
  selectedProvider: string
  showModelPicker: boolean
  modelBtnRef: RefObject<HTMLDivElement>
  pickerPanelRef: RefObject<HTMLDivElement>
  getModelProvider: (model?: { provider?: string | null }) => string
  isLoading: boolean
  /** 当前流正挂起在 ask_user_question 等待选择：允许用户直接在底部发图/文字跳过卡片并发送 */
  isWaitingAskChoice?: boolean
  canSubmit: boolean
  onToggleModelPicker: () => void
  onSelectCustomModel: (model: Model) => void
  onOpenModelSettings: () => void
  reasoningEffort?: ReasoningEffortSelection
  contextWindow?: number | null
  onSelectModelTuning?: (model: Model, patch: ModelTuningPatch) => void
  onSelectInputMode: (mode: ExecutionPermissionMode) => void
  /** 打开设置页 Guardian 权限规则 */
  onOpenPermissionSettings?: () => void
  onStop: () => void
  onSubmit: () => void
  /** ACP 角色运行中且输入框有内容时，允许中途实时插话引导（Live Steering） */
  canSteer?: boolean
  steering?: boolean
  onSteer?: () => void
  /** 语音转写结果回调：调用方（Chat.tsx）拼接到 textarea。index = 会话内句子序号。 */
  onVoiceTranscription?: (text: string, index?: number) => void
  /** 错误回调：拒权限 / 转写失败等。建议接到 toast。 */
  onVoiceError?: (message: string) => void
  /** 流式语音草稿回调（partial 实时进 textarea，替换式）。仅流式档有，可缺省。 */
  onVoiceDraft?: (draft: string | null, preserve?: boolean) => void
  /** 成稿回调：第 index 句的加工结果（规则替换/LLM 润色），无感替换原稿。 */
  onVoicePolished?: (index: number, text: string) => void
  /** 暴露 ref 给外层用 Ctrl+Shift+M 全局快捷键调用 toggleRecording。
   *  类型用 Ref<T> 而非 RefObject<T>，兼容 React 18 下 useRef<T | null>(null) 创建的 ref。 */
  micButtonRef?: Ref<VoiceStreamButtonRef>
}

export default function ChatInputBottomToolbar({
  sessionId,
  leftActions,
  currentAgent,
  selectedInputMode,
  currentModelMeta,
  customModels,
  loadingModels,
  selectedModel,
  selectedProvider,
  showModelPicker,
  modelBtnRef,
  pickerPanelRef,
  getModelProvider,
  isLoading,
  isWaitingAskChoice = false,
  canSubmit,
  onToggleModelPicker,
  onSelectCustomModel,
  onOpenModelSettings,
  reasoningEffort,
  contextWindow,
  onSelectModelTuning,
  onSelectInputMode,
  onOpenPermissionSettings,
  onStop,
  onSubmit,
  canSteer = false,
  steering = false,
  onSteer,
  onVoiceTranscription,
  onVoiceError,
  onVoiceDraft,
  onVoicePolished,
  micButtonRef,
}: ChatInputBottomToolbarProps) {
  const [showModePicker, setShowModePicker] = useState(false)
  const modePanelRef = useRef<HTMLDivElement>(null)
  const selectedMode = getExecutionPermissionOption(selectedInputMode)
  const SelectedModeIcon = selectedMode.icon

  useEffect(() => {
    if (!showModePicker) return undefined

    const handlePointerDown = (event: MouseEvent) => {
      if (!modePanelRef.current?.contains(event.target as Node)) {
        setShowModePicker(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowModePicker(false)
      }
    }

    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [showModePicker])

  return (
    <div className="input-bottom-toolbar">
      {leftActions}

      {currentAgent?.runtime?.type === 'acp' ? (
        <Suspense fallback={null}>
          <AcpRoleModelPicker
            agent={currentAgent}
            onOpenAcpSettings={() => window.dispatchEvent(new CustomEvent('liuruyan:open-acp-settings'))}
          />
        </Suspense>
      ) : (
        <ChatModelPicker
          currentModelMeta={currentModelMeta}
          customModels={customModels}
          loadingModels={loadingModels}
          selectedModel={selectedModel}
          selectedProvider={selectedProvider}
          showModelPicker={showModelPicker}
          modelBtnRef={modelBtnRef}
          pickerPanelRef={pickerPanelRef}
          getModelProvider={getModelProvider}
          onTogglePicker={onToggleModelPicker}
          onSelectCustomModel={onSelectCustomModel}
          onOpenModelSettings={onOpenModelSettings}
          reasoningEffort={reasoningEffort}
          contextWindow={contextWindow}
          onSelectModelTuning={onSelectModelTuning}
        />
      )}

      <SessionTokenUsageBadge sessionId={sessionId} />

      <div className="input-right-actions">
        <div className="mode-selector-anchor" ref={modePanelRef}>
          <button
            type="button"
            className={`mode-selector perm-selector is-${selectedMode.accent} ${showModePicker ? 'open' : ''}`}
            onClick={() => setShowModePicker((previous) => !previous)}
            title={CHAT_UI_TEXT.modeSwitchTitle}
            aria-expanded={showModePicker}
            aria-haspopup="menu"
          >
            <SelectedModeIcon size={14} strokeWidth={1.9} className="perm-selector-icon" />
            <span className="perm-selector-label">{selectedMode.label}</span>
            <ChevronDown size={11.5} strokeWidth={2} className="perm-selector-chevron" />
          </button>

          {showModePicker && (
            <div className="mode-picker-panel perm-picker-panel" role="menu">
              <div className="perm-picker-header">
                <span className="perm-picker-heading">执行权限</span>
                {onOpenPermissionSettings && (
                  <button
                    type="button"
                    className="perm-picker-settings-link"
                    onClick={() => {
                      setShowModePicker(false)
                      onOpenPermissionSettings()
                    }}
                  >
                    <span>Guardian 规则</span>
                    <ChevronRight size={11} />
                  </button>
                )}
              </div>

              <div className="perm-picker-list">
                {EXECUTION_PERMISSION_OPTIONS.map((option) => {
                  const Icon = option.icon
                  const isActive = option.key === selectedInputMode
                  return (
                    <button
                      key={option.key}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isActive}
                      className={`mode-picker-item perm-picker-item is-${option.accent} ${isActive ? 'is-active' : ''}`}
                      onClick={() => {
                        onSelectInputMode(option.key)
                        setShowModePicker(false)
                      }}
                    >
                      <span className={`mode-picker-icon perm-picker-badge is-${option.accent}`}>
                        <Icon size={14} strokeWidth={2} />
                      </span>
                      <span className="mode-picker-copy">
                        <span className="mode-picker-label">{option.label}</span>
                        <span className="mode-picker-description">{option.description}</span>
                      </span>
                      {isActive && <Check size={14} strokeWidth={2.2} className={`mode-picker-check is-${option.accent}`} />}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {onVoiceTranscription ? (
          <VoiceInputSlot
            ref={micButtonRef}
            disabled={isLoading && !isWaitingAskChoice}
            onTranscription={onVoiceTranscription}
            onError={onVoiceError}
            onDraftChange={onVoiceDraft}
            onPolished={onVoicePolished}
          />
        ) : null}
        {isLoading ? (
          <>
            {canSteer && onSteer && (
              <button
                type="button"
                className="acp-steer-btn"
                onClick={onSteer}
                disabled={steering}
                title="不中断当前执行，立即向正在运行的 ACP 智能体追加引导（Enter）"
              >
                {steering ? <Loader2 size={12} className="spin" /> : <CornerDownLeft size={12} />}
                <span>插话</span>
              </button>
            )}
            <button
              type="button"
              className="send-button-modern stop-button"
              onClick={onStop}
              title={CHAT_UI_TEXT.stopTitle}
            >
              <Square size={14} fill="currentColor" />
            </button>
            {isWaitingAskChoice && canSubmit && (
              <button
                type="button"
                className="send-button-modern"
                onClick={onSubmit}
                title="跳过上方选择卡并发送此消息（含图片/文字）"
              >
                <SendGlyph />
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            disabled={!canSubmit}
            className="send-button-modern"
            onClick={onSubmit}
            title={CHAT_UI_TEXT.sendTitle}
          >
            <SendGlyph />
          </button>
        )}
      </div>
    </div>
  )
}
