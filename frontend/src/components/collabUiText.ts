import { t, type Locale } from '../i18n'

export interface CollabSceneConfig {
  color: string
  emoji: string
  label: string
  arc: string
}

export function getCollabSceneConfig(sceneType?: string | null, locale?: Locale): CollabSceneConfig {
  if (sceneType === 'game') {
    return {
      color: 'var(--scene-encounter)',
      emoji: '',
      label: t('collab.scene.game.label', undefined, locale),
      arc: t('collab.scene.game.arc', undefined, locale),
    }
  }
  return {
    color: 'var(--scene-free)',
    emoji: '',
    label: t('collab.scene.free.label', undefined, locale),
    arc: t('collab.scene.free.arc', undefined, locale),
  }
}

export const COLLAB_SCENE_CONFIGS: Record<string, CollabSceneConfig> = {
  free: {
    color: 'var(--scene-free)',
    emoji: '',
    get label() { return t('collab.scene.free.label') },
    get arc() { return t('collab.scene.free.arc') },
  },
  game: {
    color: 'var(--scene-encounter)',
    emoji: '',
    get label() { return t('collab.scene.game.label') },
    get arc() { return t('collab.scene.game.arc') },
  },
}

export const COLLAB_UI_TEXT = {
  get userName() { return t('collab.ui.userName') },
  get userAvatar() { return t('collab.ui.userAvatar') },
  get agentName() { return t('collab.ui.agentName') },
  agentAvatar: '✨',
  get systemName() { return t('collab.ui.systemName') },
  systemAvatar: 'ⓘ',
  get loadingHistory() { return t('collab.ui.loadingHistory') },
  get emptySceneTitle() { return t('collab.ui.emptySceneTitle') },
  get emptyTip() { return t('collab.ui.emptyTip') },
  get sendLabel() { return t('collab.ui.sendLabel') },
  get stopLabel() { return t('collab.ui.stopLabel') },
  get dismissTitle() { return t('collab.ui.dismissTitle') },
  get dismissLabel() { return t('collab.ui.dismissLabel') },
  get closeTitle() { return t('collab.ui.closeTitle') },
  get closeLabel() { return t('collab.ui.closeLabel') },
  get noReplyMessage() { return t('collab.ui.noReplyMessage') },
  get requestFailedPrefix() { return t('collab.ui.requestFailedPrefix') },
  get unknownError() { return t('collab.ui.unknownError') },
  get sceneModeHint() { return t('collab.ui.sceneModeHint') },
  /** scene_update（is_active=false）：时间线里的散会系统行 */
  get sceneEndedMessage() { return t('collab.ui.sceneEndedMessage') },
  /** header 副标题的散会后缀 */
  get sceneEndedLabel() { return t('collab.ui.sceneEndedLabel') },
  /** 散会后输入框 placeholder */
  get sceneEndedPlaceholder() { return t('collab.ui.sceneEndedPlaceholder') },
  /** 自由模式 / 无叙事阶段时的输入框 placeholder */
  get freeInputPlaceholder() { return t('collab.ui.freeInputPlaceholder') },
  /** 并行盲答模式输入框 placeholder */
  get parallelInputPlaceholder() { return t('collab.ui.parallelInputPlaceholder') },
  /** 并行盲答一键汇总提示词 */
  get parallelSynthesisPrompt() { return t('collab.ui.parallelSynthesisPrompt') },
  /** 并行盲答一键互相点评提示词 */
  get parallelCritiquePrompt() { return t('collab.ui.parallelCritiquePrompt') },
  /** 并行盲答一键让未调工具的角色实地核查提示词（泳道内独立执行，不引用他人结论） */
  get parallelToolVerifyPrompt() { return t('collab.ui.parallelToolVerifyPrompt') },
  /** 泳道内调完工具但正文过短时一键续写完整结论提示词（无需重复调工具） */
  get parallelContinueConclusionPrompt() { return t('collab.ui.parallelContinueConclusionPrompt') },
  /** 仅发送附件且文字留空时的默认分析指令 */
  get attachmentOnlyDefaultPrompt() { return t('collab.ui.attachmentOnlyDefaultPrompt') },
  /** 空回兜底内联提示文案 */
  get emptyReplyFallbackHint() { return t('collab.ui.emptyReplyFallbackHint') },
  /** 存在未合流泳道时，底部主输入框默认合流提示 */
  get parallelMergePlaceholder() { return t('collab.ui.parallelMergePlaceholder') },
  /** 存在未合流泳道且用户显式选择再次盲答时的底部主输入框提示 */
  get parallelMergeForkPlaceholder() { return t('collab.ui.parallelMergeForkPlaceholder') },
}

export function formatCollabLanePlaceholder(agentName: string, locale?: Locale) {
  return t('collab.ui.lanePlaceholder', { agentName }, locale)
}

export function formatCollabFollowUpPlaceholder(agentName: string, locale?: Locale) {
  return t('collab.ui.followUpPlaceholder', { agentName }, locale)
}

export function formatCollabEmptyDescription(agentNames: string[], locale?: Locale) {
  const sep = t('collab.ui.listSep', undefined, locale)
  return t('collab.ui.emptyDescription', { names: agentNames.join(sep) }, locale)
}

export function formatCollabRequestErrorMessage(error?: string, locale?: Locale) {
  const prefix = t('collab.ui.requestFailedPrefix', undefined, locale)
  const fallback = t('collab.ui.unknownError', undefined, locale)
  return `${prefix}${error || fallback}`
}
