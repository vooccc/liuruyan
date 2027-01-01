import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react'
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
import { useI18n } from '../i18n'
import {
  getLocalizedExecutionPermissionOption,
  getLocalizedExecutionPermissionOptions,
  type ExecutionPermissionMode,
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

/**
 * 单聊输入框底栏自适应单行收拢阶梯（从宽松到紧凑，逐级隐藏次要标签，杜绝右侧权限/发送区掉到第二行）：
 *   0: 全展开默认态（+ / 完整模型名·思考深度·引擎/渠道 / 上下文环 / 权限文字 / 语音 / 发送）
 *   1: 隐藏模型胶囊次要引擎/渠道后缀与账号微标（· Antigravity / · OpenAI Codex），仍完整保留模型名、思考深度与权限文字
 *   2: 收拢右侧执行权限文字（「自动执行 / 变更前确认 / 只读分析」缩为语义盾牌图标 + ▾）并微收间距
 *   3: 隐藏模型胶囊内联思考深度与窗口尾标（· 极高 / 200K），插话按钮缩为图标
 *   4: 超窄屏兜底：最紧间距，模型名按剩余宽度优雅省略号截断，始终严守单行
 */
const CHAT_TOOLBAR_COMPACT_LEVELS = ['0', '1', '2', '3', '4'] as const
type ChatToolbarCompactLevel = (typeof CHAT_TOOLBAR_COMPACT_LEVELS)[number]

function measureBottomToolbarFits(
  toolbarEl: HTMLDivElement,
  leftEl: HTMLDivElement,
  rightEl: HTMLDivElement,
): boolean {
  const toolbarRect = toolbarEl.getBoundingClientRect()
  // JSDOM 或隐藏态（宽度为 0）：保持默认完整态，不做盲目折叠
  if (toolbarRect.width <= 0) return true

  const leftRect = leftEl.getBoundingClientRect()
  const rightRect = rightEl.getBoundingClientRect()

  if (rightRect.right > toolbarRect.right + 0.5) return false

  let contentRight = leftRect.left
  for (let i = 0; i < leftEl.children.length; i += 1) {
    const child = leftEl.children[i] as HTMLElement
    const rect = child.getBoundingClientRect()
    if (rect.width <= 0) continue
    if (rect.right > contentRight) {
      contentRight = rect.right
    }
  }
  const maxAllowedRight = Math.min(leftRect.right, rightRect.left)
  if (contentRight > maxAllowedRight + 0.5) return false

  const modelSelector = leftEl.querySelector('.model-selector') as HTMLElement | null
  if (modelSelector && modelSelector.clientWidth > 0 && modelSelector.scrollWidth > modelSelector.clientWidth + 1) {
    return false
  }
  const modelName = leftEl.querySelector('.model-current-name') as HTMLElement | null
  if (modelName && modelName.clientWidth > 0 && modelName.scrollWidth > modelName.clientWidth + 1) {
    return false
  }

  return true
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
  const { locale, t } = useI18n()
  const [showModePicker, setShowModePicker] = useState(false)
  const modePanelRef = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const toolbarLeftRef = useRef<HTMLDivElement>(null)
  const toolbarRightRef = useRef<HTMLDivElement>(null)
  const permissionOptions = getLocalizedExecutionPermissionOptions(locale)
  const selectedMode = getLocalizedExecutionPermissionOption(selectedInputMode, locale)
  const SelectedModeIcon = selectedMode.icon

  const syncToolbarCompactLevel = useCallback(() => {
    const toolbarEl = toolbarRef.current
    const leftEl = toolbarLeftRef.current
    const rightEl = toolbarRightRef.current
    if (!toolbarEl || !leftEl || !rightEl) return

    const width = toolbarEl.getBoundingClientRect().width
    if (width <= 0) {
      toolbarEl.dataset.compact = '0'
      return
    }

    let chosen: ChatToolbarCompactLevel = CHAT_TOOLBAR_COMPACT_LEVELS[CHAT_TOOLBAR_COMPACT_LEVELS.length - 1]
    for (const level of CHAT_TOOLBAR_COMPACT_LEVELS) {
      toolbarEl.dataset.compact = level
      if (measureBottomToolbarFits(toolbarEl, leftEl, rightEl)) {
        chosen = level
        break
      }
    }
    toolbarEl.dataset.compact = chosen
  }, [])

  useLayoutEffect(() => {
    syncToolbarCompactLevel()
  }, [
    syncToolbarCompactLevel,
    sessionId,
    selectedInputMode,
    selectedModel,
    selectedProvider,
    currentModelMeta?.name,
    reasoningEffort,
    contextWindow,
    currentAgent?.id,
    currentAgent?.runtime?.type,
    currentAgent?.runtime?.model,
    currentAgent?.runtime?.thought_level,
    isLoading,
    isWaitingAskChoice,
    canSubmit,
    canSteer,
    steering,
    locale,
    onVoiceTranscription,
  ])

  useEffect(() => {
    const toolbarEl = toolbarRef.current
    const leftEl = toolbarLeftRef.current
    const rightEl = toolbarRightRef.current
    if (!toolbarEl) return undefined

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        syncToolbarCompactLevel()
      })
      ro.observe(toolbarEl)
    }

    let mo: MutationObserver | null = null
    if (typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(() => {
        syncToolbarCompactLevel()
      })
      if (leftEl) mo.observe(leftEl, { childList: true, subtree: true, characterData: true })
      if (rightEl) mo.observe(rightEl, { childList: true, subtree: true, characterData: true })
    }

    return () => {
      ro?.disconnect()
      mo?.disconnect()
    }
  }, [syncToolbarCompactLevel])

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
    <div className="input-bottom-toolbar" ref={toolbarRef}>
      <div className="input-bottom-toolbar-left" ref={toolbarLeftRef}>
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
      </div>

      <div className="input-right-actions" ref={toolbarRightRef}>
        <div className="mode-selector-anchor" ref={modePanelRef}>
          <button
            type="button"
            className={`mode-selector perm-selector is-${selectedMode.accent} ${showModePicker ? 'open' : ''}`}
            onClick={() => setShowModePicker((previous) => !previous)}
            title={`${selectedMode.label} · ${t('chat.mode.switchTitle')}`}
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
                <span className="perm-picker-heading">{t('chat.mode.heading')}</span>
                {onOpenPermissionSettings && (
                  <button
                    type="button"
                    className="perm-picker-settings-link"
                    onClick={() => {
                      setShowModePicker(false)
                      onOpenPermissionSettings()
                    }}
                  >
                    <span>{t('chat.mode.guardianRules')}</span>
                    <ChevronRight size={11} />
                  </button>
                )}
              </div>

              <div className="perm-picker-list">
                {permissionOptions.map((option) => {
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
                title={t('chat.steer.title')}
              >
                {steering ? <Loader2 size={12} className="spin" /> : <CornerDownLeft size={12} />}
                <span>{t('chat.steer.label')}</span>
              </button>
            )}
            <button
              type="button"
              className="send-button-modern stop-button"
              onClick={onStop}
              title={t('chat.stopTitle')}
            >
              <Square size={14} fill="currentColor" />
            </button>
            {isWaitingAskChoice && canSubmit && (
              <button
                type="button"
                className="send-button-modern"
                onClick={onSubmit}
                title={t('chat.skipAskSendTitle')}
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
            title={t('chat.sendTitle')}
          >
            <SendGlyph />
          </button>
        )}
      </div>
    </div>
  )
}
