export interface CollabSceneConfig {
  color: string
  emoji: string
  label: string
  arc: string
}

export interface CollabPhaseStep {
  key: string
  label: string
  icon: string
}

export const COLLAB_SCENE_CONFIGS: Record<string, CollabSceneConfig> = {
  free: { color: 'var(--scene-free)', emoji: '', label: '自由', arc: '无预设剧本，纯多人协作讨论' },
  encounter: { color: 'var(--scene-encounter)', emoji: '', label: '邂逅', arc: '偶然相遇 -> 关系微变 -> 各自离开' },
  conflict: { color: 'var(--scene-conflict)', emoji: '', label: '对峙', arc: '立场碰撞 -> 张力升高 -> 决裂或和解' },
  cooperation: { color: 'var(--scene-cooperation)', emoji: '', label: '协力', arc: '明确分工 -> 遇到障碍 -> 协作突破' },
  gathering: { color: 'var(--scene-gathering)', emoji: '', label: '群聚', arc: '众人齐聚 -> 化学反应 -> 意外收获' },
  crisis: { color: 'var(--scene-crisis)', emoji: '', label: '危机', arc: '危机降临 -> 考验关系 -> 转机或崩裂' },
}

export const COLLAB_PHASE_STEPS: CollabPhaseStep[] = [
  { key: 'opening', label: '开场', icon: '' },
  { key: 'rising', label: '升温', icon: '' },
  { key: 'climax', label: '高潮', icon: '' },
  { key: 'resolution', label: '收束', icon: '' },
]

export const COLLAB_UI_TEXT = {
  userName: '我',
  userAvatar: '我',
  agentName: '角色',
  agentAvatar: '✨',
  systemName: '系统',
  systemAvatar: 'ⓘ',
  loadingHistory: '正在加载协作历史...',
  emptySceneTitle: '场景协作已就绪',
  emptyTip: '在下方输入框发送消息开始协作',
  sendLabel: '发送',
  stopLabel: '停止',
  dismissTitle: '解散并删除当前协作会话',
  dismissLabel: '解散协作',
  closeTitle: '关闭',
  closeLabel: '关闭',
  noReplyMessage: '未收到角色回复，可能后端未启动或当前协作已经结束。',
  requestFailedPrefix: '请求失败：',
  unknownError: '未知错误',
  sceneModeHint: '场景阶段会影响角色回复节奏与协作氛围',
  /** scene_update（is_active=false）：时间线里的散会系统行 */
  sceneEndedMessage: '本场议事已散会',
  /** header 副标题的散会后缀 */
  sceneEndedLabel: '已散会',
  /** 散会后输入框 placeholder */
  sceneEndedPlaceholder: '本场已散会，无法继续发言',
  /** 自由模式 / 无叙事阶段时的输入框 placeholder */
  freeInputPlaceholder: '在议事厅说点什么...',
  /** 并行盲答模式输入框 placeholder */
  parallelInputPlaceholder: '并行盲答：输入议题，各位将同时独立作答，互不见彼此答案...',
  /** 并行盲答一键汇总提示词 */
  parallelSynthesisPrompt:
    '请综合上面各位刚才的独立盲答，提炼共同共识、核心分歧，并给出你的最终综合建议。',
  /** 并行盲答一键互相点评提示词 */
  parallelCritiquePrompt:
    '现在你们可以看到彼此刚才的独立回答了。请针对其他人的观点做补充、质疑或修正，重点指出最有价值的分歧点。',
  /** 并行盲答一键让未调工具的角色实地核查提示词（泳道内独立执行，不引用他人结论） */
  parallelToolVerifyPrompt:
    '你上一轮主要是从概念视角作答，还没有调用工具实地查证。请直接调用你可用的文件/代码/检索工具检查目标实际情况，再补充基于真实证据的独立判断与改进建议。',
  /** 泳道内调完工具但正文过短时一键续写完整结论提示词（无需重复调工具） */
  parallelContinueConclusionPrompt:
    '你刚才已经调用工具完成了部分现场排查，但还没有给出完整的最终结论。请直接基于你刚才已拿到的工具结果，输出完整、清晰、可落地的分析与建议（无需重复做已查过的读取）。',
  /** 仅发送附件且文字留空时的默认分析指令 */
  attachmentOnlyDefaultPrompt:
    '请查看上传的附件并结合内容给出你的分析。',
  /** 空回兜底内联提示文案 */
  emptyReplyFallbackHint:
    '本轮未输出正文（可能模型空返回或中途中断），可直接点击下方「重试本列」单独重跑。',
  /** 存在未合流泳道时，底部主输入框默认合流提示 */
  parallelMergePlaceholder:
    '在此输入将合流上方独立支线，各方互见彼此全部结论并进入公共讨论...',
  /** 存在未合流泳道且用户显式选择再次盲答时的底部主输入框提示 */
  parallelMergeForkPlaceholder:
    '在此输入将先合流上方支线，再围绕新议题立即开启下一波独立盲答...',
} as const

export function formatCollabLanePlaceholder(agentName: string) {
  return `向 ${agentName} 单独追问（仅 TA 可见）...`
}

export function formatCollabFollowUpPlaceholder(agentName: string) {
  return `向 ${agentName} 追问、要求补充或指定核查方向...`
}

export function formatCollabEmptyDescription(agentNames: string[]) {
  return `输入消息后，${agentNames.join('、')} 会依次回应。`
}

/** scene_update 阶段推进时的时间线系统行文案 */
export function formatCollabPhaseChangeNotice(phaseKey: string) {
  const step = COLLAB_PHASE_STEPS.find((item) => item.key === phaseKey)
  return step ? `阶段推进 · ${step.label}` : `阶段推进 · ${phaseKey}`
}

export function formatCollabInputPlaceholder(phaseLabel: string) {
  return `对 ${phaseLabel} 阶段说点什么...`
}

export function formatCollabRequestErrorMessage(error?: string) {
  return `${COLLAB_UI_TEXT.requestFailedPrefix}${error || COLLAB_UI_TEXT.unknownError}`
}
