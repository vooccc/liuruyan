import type { Message as ChatMessage } from '../api/chat'
import type { CollabBubble } from './CollabMessageItem'
import { parseUserMessageAttachments } from './userAttachmentFooter'

/** 剥离思考标签与多余空白，只留人类可读正文 */
function cleanPlainText(raw: string): string {
  return (raw || '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function truncateClip(text: string, maxChars: number): string {
  const cleaned = cleanPlainText(text)
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
}

export type CouncilBriefScope = 'recent3' | 'latest1' | 'ai_full'

/**
 * 从当前单聊消息提炼适合带入议事厅评审的精炼背景与问题草稿（零 Token）。
 * - scope='recent3'：最近 6 条有效消息（约最近 3 轮），用户 320 字 / 助手 480 字；
 * - scope='latest1'：最新一轮完整方案（最近一组 user + assistant），放宽至 用户 800 字 / 助手 2400 字，防止长方案被截腰。
 */
export function buildChatToCouncilBrief(options: {
  messages: ChatMessage[]
  sessionTitle?: string | null
  currentAgentName?: string | null
  maxTurns?: number
  scope?: 'recent3' | 'latest1'
}): string {
  const { messages, sessionTitle, currentAgentName, maxTurns = 6, scope = 'recent3' } = options
  const valid = (messages || []).filter((m) => {
    if (!m || m.ephemeral) return false
    if (m.role !== 'user' && m.role !== 'assistant') return false
    return Boolean(cleanPlainText(m.content || ''))
  })

  if (valid.length === 0) {
    return sessionTitle?.trim()
      ? `请围绕「${sessionTitle.trim()}」展开独立评审，给出你的关键判断、风险提示与可执行建议。`
      : '请围绕当前工作区与待决策问题展开独立评审，给出你的关键判断、风险提示与可执行建议。'
  }

  let picked: ChatMessage[]
  if (scope === 'latest1') {
    // 取最后一条 assistant 及其紧邻的前一条 user；若最后一条是 user 则取最后 2 条
    const lastIdx = valid.length - 1
    if (valid[lastIdx].role === 'assistant' && lastIdx > 0 && valid[lastIdx - 1].role === 'user') {
      picked = [valid[lastIdx - 1], valid[lastIdx]]
    } else {
      picked = valid.slice(-2)
    }
  } else {
    picked = valid.slice(-maxTurns)
  }

  const agentLabel = currentAgentName?.trim() || '当前伙伴'
  const userCap = scope === 'latest1' ? 800 : 320
  const asstCap = scope === 'latest1' ? 2400 : 480
  const lines = picked.map((m) => {
    const raw = m.role === 'user'
      ? parseUserMessageAttachments(m.content || '').cleanedText || m.content || ''
      : (m.content || '')
    const roleLabel = m.role === 'user' ? '我' : agentLabel
    const cap = m.role === 'user' ? userCap : asstCap
    return `- **${roleLabel}**：${truncateClip(raw, cap)}`
  })

  const header = sessionTitle?.trim()
    ? `我们正在单聊推进「${sessionTitle.trim()}」，现拉大家到议事厅做多视角独立评审。`
    : '我们正在单聊推进一项任务，现拉大家到议事厅做多视角独立评审。'

  const sectionTitle = scope === 'latest1' ? '### 最新一轮核心方案' : '### 当前背景摘要'

  return [
    header,
    '',
    sectionTitle,
    ...lines,
    '',
    '### 希望各位独立评估',
    '1. 当前方向/方案是否存在盲区、隐患或更优解？',
    '2. 给出你最推荐的下一步落地路径与优先级。',
  ].join('\n')
}

/**
 * 从议事厅拍板的某条角色回复（或合流结论）构造派发给单聊角色的结构化任务书。
 */
export function buildCouncilToChatTaskBrief(options: {
  councilTitle: string
  adoptedAgentName: string
  adoptedContent: string
  extraNote?: string
}): string {
  const title = options.councilTitle.trim() || '议事厅决议'
  const source = options.adoptedAgentName.trim() || '议事厅成员'
  const body = cleanPlainText(options.adoptedContent)
  const note = (options.extraNote || '').trim()

  const parts = [
    `请承接我们在议事厅「${title}」中拍板的方案并开始落地执行。`,
    '',
    `### 采纳方案（来自 ${source}）`,
    body,
  ]

  if (note) {
    parts.push('', '### 补充执行要求', note)
  } else {
    parts.push('', '### 执行要求', '请先确认当前工作区现状与涉及文件，按上述方案稳步实现并完成必要验证。')
  }

  return parts.join('\n')
}

/**
 * 从议事厅历史气泡自动整理一份结构化 Markdown 决议纪要草案（ADR / 项目笔记）。
 */
export function buildCouncilDecisionNoteDraft(options: {
  councilTitle: string
  participantNames: string[]
  bubbles: CollabBubble[]
  focusedBubble?: CollabBubble | null
}): string {
  const title = options.councilTitle.trim() || '议事厅决策纪要'
  const today = new Date().toISOString().slice(0, 10)
  const participantsText = options.participantNames.length > 0
    ? options.participantNames.join('、')
    : '议事厅成员'

  const meaningful = (options.bubbles || []).filter(
    (b) => b && b.agentId !== '__system__' && !b.isStreaming && Boolean(cleanPlainText(b.content || '')),
  )

  const firstUser = meaningful.find((b) => b.agentId === '__user__')
  const topicSummary = firstUser
    ? truncateClip(parseUserMessageAttachments(firstUser.content || '').cleanedText || firstUser.content || '', 360)
    : title

  const focused = options.focusedBubble && cleanPlainText(options.focusedBubble.content || '')
    ? options.focusedBubble
    : null

  // 收集各方最新一条代表性发言（用于“各方核心视角”节）
  const latestByAgent = new Map<string, CollabBubble>()
  for (const b of meaningful) {
    if (b.agentId === '__user__' || b.hasError || b.isEmptyReply) continue
    latestByAgent.set(b.agentId, b)
  }

  // 选定最终结论块：优先用户指定聚焦气泡，其次最后一条非并行合流回复，再次最后一条角色发言
  const nonParallelAgents = meaningful.filter(
    (b) => b.agentId !== '__user__' && !b.parallelGroupId && !b.hasError && !b.isEmptyReply,
  )
  const finalBubble = focused
    || nonParallelAgents[nonParallelAgents.length - 1]
    || meaningful.slice().reverse().find((b) => b.agentId !== '__user__' && !b.hasError && !b.isEmptyReply)
    || null

  const lines: string[] = [
    `# 议事厅决议：${title}`,
    '',
    `- **日期**：${today}`,
    `- **参与角色**：${participantsText}`,
    '',
    '## 议题背景',
    topicSummary,
    '',
  ]

  if (finalBubble) {
    lines.push(
      `## 采纳结论（${finalBubble.agentName}）`,
      truncateClip(finalBubble.content || '', 3600),
      '',
    )
  }

  const otherViews = Array.from(latestByAgent.values()).filter(
    (b) => !finalBubble || b.id !== finalBubble.id,
  )
  if (otherViews.length > 0) {
    lines.push('## 各方关键视角与分歧备忘')
    for (const view of otherViews) {
      lines.push(`- **${view.agentName}**：${truncateClip(view.content || '', 420)}`)
    }
    lines.push('')
  }

  lines.push(
    '## 后续待办',
    '- [ ] 按决议在对应工作区完成实现与验证',
  )

  return lines.join('\n')
}
