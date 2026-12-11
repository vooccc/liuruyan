import type {
  Agent,
  CollabChatEvent,
  ContentSegment,
  Message as MessageType,
} from '../api/chat'
import { isCollabRuntimeEventType } from '../api/chat'
import type { ChatStreamLikeEvent } from './chatExternalHandle'
import { applyStreamEventToMessage } from './chatStreamMessage'
import type { CollabBubble } from './CollabMessageItem'
import { hasDetailedRuntimeChain } from './runtimeDisplay'

export function buildCollabTextSegment(content: string, agentId?: string): ContentSegment {
  return { id: 0, type: 'text', content, agent_id: agentId }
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

const COLLAB_TOOL_LABELS: Record<string, string> = {
  read_file: '读取文件',
  view_file: '读取文件',
  read_file_outline: '文件大纲',
  outline_file: '文件大纲',
  fast_context_search: '代码检索',
  grep: '搜索代码',
  grep_search: '搜索代码',
  glob_search: '查找文件',
  search_files: '查找文件',
  find_files: '查找文件',
  list_dir: '浏览目录',
  list_directory: '浏览目录',
  execute_command: '执行命令',
  run_command: '执行命令',
  command_status: '命令状态',
  write_file: '写入文件',
  edit: '编辑文件',
  edit_file: '编辑文件',
  multi_edit: '编辑文件',
  notebook_edit: '编辑文件',
  replace_file: '编辑文件',
  web_search: '联网检索',
  fetch_url: '抓取网页',
  web_extract: '抓取网页',
  browser_preview: '预览页面',
  code_intelligence: '符号分析',
  get_diagnostics: '代码诊断',
  check_typescript: '代码诊断',
  ide_get_diagnostics: '代码诊断',
  git_status: 'Git 检查',
  git_diff: 'Git 检查',
  git_log: 'Git 检查',
  git_blame: 'Git 检查',
  read_logs: '查看日志',
  read_frontend_events: '查看日志',
  task_create: '创建任务',
  task_update: '更新任务',
  task_list: '查看任务',
  task_get: '查看任务',
  todo_write: '更新清单',
  memory_search: '检索记忆',
  recall_memory: '检索记忆',
  recall_project_memory: '项目记忆',
  session_search: '检索会话',
  memory_save: '写入记忆',
  save_project_memory: '写入记忆',
  create_memory: '写入记忆',
  spawn_subagent: '子代理',
  delegate_acp_agent: '外部代理',
  ask_user_question: '向你确认',
}

/** 将原始内部工具名（含 mcp__server__tool）转为简洁人类可读标签 */
export function formatCollabToolLabel(rawName: string): string {
  const trimmed = (rawName || '').trim()
  if (!trimmed) return '工具调用'
  if (COLLAB_TOOL_LABELS[trimmed]) return COLLAB_TOOL_LABELS[trimmed]
  if (trimmed.startsWith('mcp__codegraph__')) return '代码图谱'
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
export function summarizeCollabTools(segments: ContentSegment[]): CollabToolChip[] {
  const chips: CollabToolChip[] = []
  for (const segment of segments) {
    if (segment.type !== 'tool_call') continue
    const id = segment.tool_use_id || ''
    const done = segments.some((candidate) => (
      candidate.type === 'tool_result' && (candidate.tool_use_id || '') === id
    ))
    chips.push({
      name: segment.tool_name || segment.toolCall?.name || segment.name || '工具',
      done,
    })
  }
  return chips
}

/**
 * 聚合同类工具调用并转中文标签，供链路顶条与并行卡片摘要使用，
 * 避免出现 "read_file 已完成 ×7" 铺满卡片底部的视觉噪音。
 */
export function summarizeCollabToolsGrouped(segments: ContentSegment[]): CollabGroupedToolSummary {
  const chips = summarizeCollabTools(segments)
  const order: string[] = []
  const byLabel = new Map<string, { count: number; calling: boolean }>()
  const callingLabels: string[] = []

  for (const chip of chips) {
    const label = formatCollabToolLabel(chip.name)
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

  return {
    ...bubble,
    content: updated.content,
    segments: nextSegments,
    chainExpanded: bubble.chainExpanded || normalizedEvent.type !== 'content',
  }
}
