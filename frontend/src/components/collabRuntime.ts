import type {
  Agent,
  CollabChatEvent,
  ContentSegment,
  Message as MessageType,
} from '../api/chat'
import { isCollabRuntimeEventType } from '../api/chat'
import { t, type Locale, type TranslationKey } from '../i18n'
import type { ChatStreamLikeEvent } from './chatExternalHandle'
import { applyStreamEventToMessage } from './chatStreamMessage'
import type { CollabBubble } from './CollabMessageItem'
import { hasDetailedRuntimeChain } from './runtimeDisplay'

export function buildCollabTextSegment(content: string, agentId?: string): ContentSegment {
  return { id: 0, type: 'text', content, agent_id: agentId }
}

/**
 * 拼接议事厅角色的正文文本段：
 * 当两段非空正文之间穿插了工具调用或思考（如「我先读文件。」→ tool_call →「查完了……」），
 * 自动在衔接处补一段空行，避免两段跨阶段台词黏成同一句。
 */
export function extractCollabTextFromSegments(segments?: ContentSegment[]): string {
  if (!segments || segments.length === 0) return ''
  let out = ''
  let sawInterveningChain = false

  for (const seg of segments) {
    if (seg.type === 'text') {
      const piece = seg.content || ''
      if (!piece) continue
      if (out.trim() && piece.trim() && sawInterveningChain) {
        if (!/\n\s*$/.test(out) && !/^\s*\n/.test(piece)) {
          out += '\n\n'
        } else if (!/\n\s*\n\s*$/.test(out) && !/^\s*\n\s*\n/.test(piece)) {
          out += '\n'
        }
      }
      out += piece
      if (piece.trim()) sawInterveningChain = false
    } else if (seg.type === 'tool_call' || seg.type === 'tool_result' || seg.type === 'thinking') {
      if (out.trim()) sawInterveningChain = true
    }
  }

  return out
}

export function normalizeCollabSegments(
  segments: ContentSegment[] | undefined,
  fallbackText: string,
  agentId?: string,
): ContentSegment[] {
  const normalized = (segments && segments.length > 0 ? segments : [buildCollabTextSegment(fallbackText, agentId)])
    .filter((segment): segment is ContentSegment => Boolean(segment && typeof segment === 'object'))
    .map((segment, index) => ({
      ...segment,
      id: index,
      agent_id: segment.agent_id || agentId,
    }))

  return normalized.length > 0 ? normalized : [buildCollabTextSegment(fallbackText, agentId)]
}

export function hasCollabDetailedChain(segments: ContentSegment[]) {
  return hasDetailedRuntimeChain(segments)
}

export type CollabTimelineItem =
  | { kind: 'thinking'; id: string; startIndex: number; segment: ContentSegment }
  | { kind: 'tools'; id: string; startIndex: number; segments: ContentSegment[]; toolCount: number }
  | { kind: 'notice'; id: string; startIndex: number; segment: ContentSegment }
  | { kind: 'text'; id: string; startIndex: number; content: string }

function isToolAssociatedChunk(seg: ContentSegment): boolean {
  return (
    seg.type === 'system_notice'
    && (seg.kind === 'command_chunk'
      || seg.kind === 'fast_context_chunk')
  )
}

function isAskUserResultSegment(seg?: ContentSegment): boolean {
  if (!seg || seg.type !== 'tool_result') return false
  const raw = seg.result ?? seg.content
  const str = typeof raw === 'string' ? raw : raw != null ? (() => { try { return JSON.stringify(raw) } catch { return '' } })() : ''
  return Boolean(
    str
    && (
      str.includes('awaiting_user_choice')
      || str.includes('answered_user_choice')
      || str.includes('ask_user_cancelled')
      || str.includes('ask_user_timeout')
    ),
  )
}

/**
 * 将角色单轮的 segments 拆解为与单聊一致的扁平时间线项：
 * - 思考过程（thinking）独立成项，彻底与工具调用分离，一键直展不套娃；
 * - 连续工具调用（tool_call + 对应 tool_result / live chunks）聚成 tools 项：
 *   单工具直接渲染工具卡本身（无外层「调用过程」套娃），≥2 个连续工具收成清爽一行工具组；
 * - 正文（text）按真实时间顺序穿插在各自原位，流式新思考/新工具永远落在最底部。
 */
export function partitionCollabTimelineItems(segments: ContentSegment[]): CollabTimelineItem[] {
  // 识别已经由独立 AskUserQuestionCard 呈现的 ask_user tool_use_id，避免在工具组里重复占行
  const askToolUseIds = new Set<string>()
  for (const seg of segments) {
    if (isAskUserResultSegment(seg) && seg.tool_use_id) {
      askToolUseIds.add(seg.tool_use_id)
    }
  }

  const items: CollabTimelineItem[] = []
  const toolItemByCallId = new Map<string, Extract<CollabTimelineItem, { kind: 'tools' }>>()
  let latestToolItem: Extract<CollabTimelineItem, { kind: 'tools' }> | null = null

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (!seg) continue

    if (seg.type === 'text') {
      const piece = seg.content || ''
      if (!piece) continue
      const last = items[items.length - 1]
      if (last && last.kind === 'text') {
        last.content += piece
      } else if (piece.trim()) {
        items.push({ kind: 'text', id: `text-${i}`, startIndex: i, content: piece })
      }
      continue
    }

    if (seg.type === 'thinking') {
      if (!seg.content?.trim()) continue
      items.push({ kind: 'thinking', id: `think-${i}`, startIndex: i, segment: seg })
      continue
    }

    if (seg.type === 'tool_call') {
      if (seg.tool_use_id && askToolUseIds.has(seg.tool_use_id)) continue
      const last = items[items.length - 1]
      let target: Extract<CollabTimelineItem, { kind: 'tools' }>
      if (last && last.kind === 'tools') {
        target = last
        target.segments.push(seg)
        target.toolCount += 1
      } else {
        target = { kind: 'tools', id: `tools-${i}`, startIndex: i, segments: [seg], toolCount: 1 }
        items.push(target)
      }
      if (seg.tool_use_id) {
        toolItemByCallId.set(seg.tool_use_id, target)
      }
      latestToolItem = target
      continue
    }

    if (seg.type === 'tool_result') {
      if (seg.tool_use_id && askToolUseIds.has(seg.tool_use_id)) continue
      const owner = (seg.tool_use_id && toolItemByCallId.get(seg.tool_use_id)) || latestToolItem
      if (owner) {
        owner.segments.push(seg)
      }
      continue
    }

    if (isToolAssociatedChunk(seg)) {
      const payload = seg.payload as { tool_use_id?: string } | undefined
      const owner = (payload?.tool_use_id && toolItemByCallId.get(payload.tool_use_id)) || latestToolItem
      if (owner) {
        owner.segments.push(seg)
      }
      continue
    }

    if (seg.type === 'system_notice' && seg.content?.trim()) {
      items.push({ kind: 'notice', id: `notice-${i}`, startIndex: i, segment: seg })
    }
  }

  return items.filter((item) => {
    if (item.kind === 'text') return Boolean(item.content.trim())
    if (item.kind === 'tools') return item.toolCount > 0
    return true
  })
}

export type CollabTimelineRun =
  | { kind: 'chain'; id: string; startIndex: number; segments: ContentSegment[] }
  | { kind: 'text'; id: string; startIndex: number; content: string }

/**
 * 将角色单轮的 segments 按真实时间顺序切分为交替的「过程段（思考/工具/系统提示）」与「正文段」。
 *
 * - 若所有思考/工具都在正文之前（普通问答/先查后答），仅产出 `[chain, text]`，保持简洁单轨；
 * - 若角色在多轮工具调用之间穿插阶段性播报（如「先探代码」→ 工具×4 →「主链路找到了」→ 工具×3 →「结论」），
 *   按时间顺序原位交错呈现，流式新思考/新工具永远顺着落在最底部，绝不跳回顶部导致不贴底或看不全。
 */
export function partitionCollabTimelineRuns(segments: ContentSegment[]): CollabTimelineRun[] {
  const runs: CollabTimelineRun[] = []
  const toolCallRunById = new Map<string, Extract<CollabTimelineRun, { kind: 'chain' }>>()

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (!seg) continue

    if (seg.type === 'text') {
      const piece = seg.content || ''
      if (!piece) continue
      const last = runs[runs.length - 1]
      if (last && last.kind === 'text') {
        last.content += piece
      } else if (piece.trim()) {
        runs.push({ kind: 'text', id: `text-${i}`, startIndex: i, content: piece })
      }
      continue
    }

    // 极罕见乱序到达的 tool_result 优先归回对应 tool_call 所在的过程段
    if (seg.type === 'tool_result' && seg.tool_use_id) {
      const ownerRun = toolCallRunById.get(seg.tool_use_id)
      if (ownerRun) {
        ownerRun.segments.push(seg)
        continue
      }
    }

    const last = runs[runs.length - 1]
    let targetChain: Extract<CollabTimelineRun, { kind: 'chain' }>
    if (last && last.kind === 'chain') {
      targetChain = last
      targetChain.segments.push(seg)
    } else {
      targetChain = { kind: 'chain', id: `chain-${i}`, startIndex: i, segments: [seg] }
      runs.push(targetChain)
    }

    if (seg.type === 'tool_call' && seg.tool_use_id) {
      toolCallRunById.set(seg.tool_use_id, targetChain)
    }
  }

  return runs.filter((run) => (
    run.kind === 'text'
      ? Boolean(run.content.trim())
      : hasDetailedRuntimeChain(run.segments)
  ))
}

export interface CollabToolChip {
  name: string
  done: boolean
}

export interface CollabGroupedToolSummary {
  total: number
  callingLabels: string[]
  groups: Array<{
    label: string
    count: number
    calling: boolean
  }>
}

const COLLAB_TOOL_LABEL_KEYS: Record<string, TranslationKey> = {
  read_file: 'collab.tool.readFile',
  view_file: 'collab.tool.readFile',
  read_file_outline: 'collab.tool.fileOutline',
  outline_file: 'collab.tool.fileOutline',
  fast_context_search: 'collab.tool.codeSearch',
  grep: 'collab.tool.grepCode',
  grep_search: 'collab.tool.grepCode',
  glob_search: 'collab.tool.findFiles',
  search_files: 'collab.tool.findFiles',
  find_files: 'collab.tool.findFiles',
  list_dir: 'collab.tool.listDir',
  list_directory: 'collab.tool.listDir',
  execute_command: 'collab.tool.runCommand',
  run_command: 'collab.tool.runCommand',
  command_status: 'collab.tool.commandStatus',
  write_file: 'collab.tool.writeFile',
  edit: 'collab.tool.editFile',
  edit_file: 'collab.tool.editFile',
  multi_edit: 'collab.tool.editFile',
  notebook_edit: 'collab.tool.editFile',
  replace_file: 'collab.tool.editFile',
  web_search: 'collab.tool.webSearch',
  fetch_url: 'collab.tool.fetchWeb',
  web_extract: 'collab.tool.fetchWeb',
  browser_preview: 'collab.tool.browserPreview',
  code_intelligence: 'collab.tool.codeIntel',
  get_diagnostics: 'collab.tool.diagnostics',
  check_typescript: 'collab.tool.diagnostics',
  ide_get_diagnostics: 'collab.tool.diagnostics',
  git_status: 'collab.tool.gitCheck',
  git_diff: 'collab.tool.gitCheck',
  git_log: 'collab.tool.gitCheck',
  git_blame: 'collab.tool.gitCheck',
  read_logs: 'collab.tool.readLogs',
  read_frontend_events: 'collab.tool.readLogs',
  task_create: 'collab.tool.createTask',
  task_update: 'collab.tool.updateTask',
  task_list: 'collab.tool.viewTask',
  task_get: 'collab.tool.viewTask',
  todo_write: 'collab.tool.updateTodo',
  memory_search: 'collab.tool.searchMemory',
  recall_memory: 'collab.tool.searchMemory',
  recall_project_memory: 'collab.tool.projectMemory',
  session_search: 'collab.tool.searchSession',
  memory_save: 'collab.tool.saveMemory',
  save_project_memory: 'collab.tool.saveMemory',
  create_memory: 'collab.tool.saveMemory',
  spawn_subagent: 'collab.tool.subagent',
  ask_user_question: 'collab.tool.askUser',
}

/** 将原始内部工具名（含 mcp__server__tool）转为简洁人类可读标签 */
export function formatCollabToolLabel(rawName: string, locale?: Locale): string {
  const trimmed = (rawName || '').trim()
  if (!trimmed) return t('collab.tool.fallbackCall', undefined, locale)
  const labelKey = COLLAB_TOOL_LABEL_KEYS[trimmed]
  if (labelKey) return t(labelKey, undefined, locale)
  if (trimmed.startsWith('mcp__codegraph__')) return t('collab.tool.codeGraph', undefined, locale)
  if (trimmed.startsWith('mcp__')) {
    const parts = trimmed.split('__').filter(Boolean)
    if (parts.length >= 3) {
      return `${parts[1]}·${parts.slice(2).join('_')}`
    }
    return parts[parts.length - 1] || trimmed
  }
  return trimmed
}

/**
 * 内联工具摘要（P1 2026-09-29）：气泡正文下方常驻的小 chips 数据源。
 * 让"角色刚才动了手"不展开链路也可见；status 按 tool_use_id 配对 tool_result。
 */
export function summarizeCollabTools(segments: ContentSegment[], locale?: Locale): CollabToolChip[] {
  const chips: CollabToolChip[] = []
  const fallbackToolName = t('collab.tool.fallbackName', undefined, locale)
  for (const segment of segments) {
    if (segment.type !== 'tool_call') continue
    const id = segment.tool_use_id || ''
    const done = segments.some((candidate) => (
      candidate.type === 'tool_result' && (candidate.tool_use_id || '') === id
    ))
    chips.push({
      name: segment.tool_name || segment.toolCall?.name || segment.name || fallbackToolName,
      done,
    })
  }
  return chips
}

/**
 * 聚合同类工具调用并转中文标签，供链路顶条与并行卡片摘要使用，
 * 避免出现 "read_file 已完成 ×7" 铺满卡片底部的视觉噪音。
 */
export function summarizeCollabToolsGrouped(
  segments: ContentSegment[],
  locale?: Locale,
): CollabGroupedToolSummary {
  const chips = summarizeCollabTools(segments, locale)
  const order: string[] = []
  const byLabel = new Map<string, { count: number; calling: boolean }>()
  const callingLabels: string[] = []

  for (const chip of chips) {
    const label = formatCollabToolLabel(chip.name, locale)
    const existing = byLabel.get(label)
    if (existing) {
      existing.count += 1
      if (!chip.done) existing.calling = true
    } else {
      order.push(label)
      byLabel.set(label, { count: 1, calling: !chip.done })
    }
    if (!chip.done && !callingLabels.includes(label)) {
      callingLabels.push(label)
    }
  }

  return {
    total: chips.length,
    callingLabels,
    groups: order.map((label) => {
      const entry = byLabel.get(label)!
      return { label, count: entry.count, calling: entry.calling }
    }),
  }
}

/** 将原始模型 ID（如 anthropic/claude-sonnet-4-6 或 deepseek-chat）整理成紧凑展示标签 */
export function formatCollabModelShortName(rawModel?: string): string {
  const trimmed = (rawModel || '').trim()
  if (!trimmed) return ''
  const slashIdx = trimmed.lastIndexOf('/')
  const base = slashIdx >= 0 && slashIdx < trimmed.length - 1
    ? trimmed.slice(slashIdx + 1)
    : trimmed
  return base.replace(/:free$/i, '')
}

/** 格式化单轮耗时（毫秒 → 简洁人类可读字符串） */
export function formatCollabDuration(durationMs?: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return ''
  if (durationMs < 1000) return `${Math.max(100, Math.round(durationMs / 100) * 100)}ms`
  const sec = durationMs / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const mins = Math.floor(sec / 60)
  const remSec = Math.round(sec % 60)
  return remSec > 0 ? `${mins}m${remSec}s` : `${mins}m`
}

export interface ActiveCollabMention {
  /** `@` 在原字符串中的下标 */
  atIndex: number
  /** 光标结束下标（用于替换 `[atIndex, cursor]`） */
  endIndex: number
  /** `@` 后面正在输入的过滤词 */
  query: string
}

const MENTION_PREFIX_BOUNDARY_RE = /[\s，。！？、,.;:([（【"'`]/
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9_-]/

/** 检测输入框当前光标处是否处于 `@角色` 自动补全态（避免把邮箱 foo@bar.com 误判为提及） */
export function findActiveCollabMention(text: string, cursorPos: number): ActiveCollabMention | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length))
  const before = text.slice(0, safeCursor)
  const atIndex = before.lastIndexOf('@')
  if (atIndex < 0) return null
  if (atIndex > 0 && !MENTION_PREFIX_BOUNDARY_RE.test(before[atIndex - 1])) {
    return null
  }
  const query = before.slice(atIndex + 1)
  if (/\s/.test(query) || query.includes('@')) return null
  return { atIndex, endIndex: safeCursor, query }
}

/**
 * 从群聊消息正文里按出现顺序解析 `@角色` 点名列表（仅匹配当前场景参与者）。
 *
 * - 支持 `@角色名` 与 `@agentId`（忽略大小写）；
 * - 名称按长度降序匹配，防止前缀短名截断长名（如「如烟」vs「如烟大帝」）；
 * - 忽略邮箱地址等前面紧贴字母/数字的 `@`；
 * - 保留多次点名顺序（如 `@风浪 ... @沈微澜 ... @风浪` → `['fenglang', 'shenweilan', 'fenglang']`）。
 */
export function extractCollabMentions(
  text: string,
  participants: string[],
  agents: Agent[],
): string[] {
  if (!text || participants.length === 0 || !text.includes('@')) return []

  const candidates: Array<{ token: string; tokenLower: string; agentId: string; isAsciiTail: boolean }> = []
  const seenToken = new Set<string>()
  for (const pid of participants) {
    const agent = agents.find((a) => a.id === pid)
    const rawTokens = [agent?.name?.trim(), pid.trim()].filter((v): v is string => Boolean(v))
    for (const token of rawTokens) {
      const lower = token.toLowerCase()
      if (seenToken.has(lower)) continue
      seenToken.add(lower)
      candidates.push({
        token,
        tokenLower: lower,
        agentId: pid,
        isAsciiTail: ASCII_WORD_CHAR_RE.test(token[token.length - 1] || ''),
      })
    }
  }
  candidates.sort((a, b) => b.token.length - a.token.length)
  if (candidates.length === 0) return []

  const lowerText = text.toLowerCase()
  const mentioned: string[] = []
  let idx = 0

  while (idx < text.length) {
    const atPos = text.indexOf('@', idx)
    if (atPos < 0) break
    if (atPos > 0 && !MENTION_PREFIX_BOUNDARY_RE.test(text[atPos - 1])) {
      idx = atPos + 1
      continue
    }
    const restLower = lowerText.slice(atPos + 1)
    let matched: (typeof candidates)[number] | null = null
    for (const cand of candidates) {
      if (!restLower.startsWith(cand.tokenLower)) continue
      const afterPos = atPos + 1 + cand.token.length
      if (cand.isAsciiTail && afterPos < text.length && ASCII_WORD_CHAR_RE.test(text[afterPos])) {
        continue
      }
      matched = cand
      break
    }
    if (matched) {
      mentioned.push(matched.agentId)
      idx = atPos + 1 + matched.token.length
    } else {
      idx = atPos + 1
    }
  }

  return mentioned
}

export function normalizeCollabStreamEvent(event: CollabChatEvent): ChatStreamLikeEvent | null {
  // 守卫与入口（CollabChat handleCollabEvent）共用同一张 COLLAB_RUNTIME_EVENT_TYPES
  // 注册表，两层天然一致，不会再出现"入口放行、这里不认识"的漂移。
  if (!isCollabRuntimeEventType(event.type)) return null

  if (event.type === 'agent_content') {
    return { ...event, type: 'content' }
  }

  return event as ChatStreamLikeEvent
}

function hasPendingCollabToolCall(segments: ContentSegment[]): boolean {
  const resolvedIds = new Set<string>()
  for (const seg of segments) {
    if (seg.type === 'tool_result' && seg.tool_use_id) {
      resolvedIds.add(seg.tool_use_id)
    }
  }
  return segments.some((seg) => (
    seg.type === 'tool_call'
      && (!seg.tool_use_id || !resolvedIds.has(seg.tool_use_id))
  ))
}

/**
 * 判断会话标题是否属于"参与者人名列表"默认标题（含老会话改名/截断省略号情况），
 * 避免顶栏左侧标题和右侧副标题重复展示同一批角色名。
 */
export function isParticipantListTitle(
  rawTitle: string,
  participantNames: string[],
  participantIds: string[] = [],
): boolean {
  const cleaned = rawTitle.trim()
  if (!cleaned) return true

  const joined = participantNames.join('、')
  if (joined && cleaned === joined) return true

  const withoutTail = cleaned
    .replace(/\s*等\s*\d+\s*人$/, '')
    .replace(/(?:\.\.\.|…)+$/, '')
    .trim()
  if (!withoutTail) return true

  const tokens = withoutTail
    .split(/[、,，]/)
    .map((token) => token.trim())
    .filter(Boolean)
  if (tokens.length === 0) return true

  const lowerNames = participantNames.map((n) => n.trim().toLowerCase()).filter(Boolean)
  const lowerIds = participantIds.map((id) => id.trim().toLowerCase()).filter(Boolean)
  const isTruncated = /(?:\.\.\.|…|等\s*\d+\s*人)$/.test(cleaned)

  let matchedCount = 0
  tokens.forEach((token, idx) => {
    const t = token.toLowerCase()
    const isLastTruncatedToken = isTruncated && idx === tokens.length - 1
    const matched = lowerNames.some((name) => (
      name === t
      || (t.length >= 2 && name.includes(t))
      || (isLastTruncatedToken && t.length >= 1 && name.startsWith(t))
    )) || lowerIds.some((id) => id === t)
    if (matched) matchedCount += 1
  })

  if (tokens.length === 1) {
    return matchedCount === 1 && (participantNames.length <= 1 || isTruncated)
  }
  return matchedCount >= 2 && matchedCount / tokens.length >= 0.6
}

export function applyEventToCollabBubble(bubble: CollabBubble, event: CollabChatEvent): CollabBubble {
  const normalizedEvent = normalizeCollabStreamEvent(event)
  if (!normalizedEvent) return bubble

  const message: MessageType = {
    id: Date.now(),
    role: 'assistant',
    content: bubble.content,
    isStreaming: bubble.isStreaming,
    segments: normalizeCollabSegments(bubble.segments, bubble.content, bubble.agentId),
  }
  const updated = applyStreamEventToMessage(message, normalizedEvent)
  const nextSegments = normalizeCollabSegments(updated.segments, updated.content, bubble.agentId)

  // 流式接力折叠：
  // 1) 思考/工具事件到来时自动展开过程轨（除非用户在流式期间主动点按干预）；
  // 2) 一旦开始吐出真实可见正文且当前没有未完成工具调用，过程轨立刻平滑收拢为单行，
  //    避免"全篇输出完 1.8s 后再突然整块折叠"的违和跳变。
  let nextChainExpanded = bubble.chainExpanded
  if (!bubble.chainUserToggled) {
    if (normalizedEvent.type !== 'content') {
      nextChainExpanded = true
    } else if ((normalizedEvent.content || '').trim().length > 0 && !hasPendingCollabToolCall(nextSegments)) {
      nextChainExpanded = false
    }
  }

  const nextContent = extractCollabTextFromSegments(nextSegments) || updated.content

  return {
    ...bubble,
    content: nextContent,
    segments: nextSegments,
    chainExpanded: nextChainExpanded,
  }
}
