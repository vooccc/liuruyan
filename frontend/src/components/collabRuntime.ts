import type {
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
  write_file: '写入文件',
  edit_file: '编辑文件',
  replace_file: '编辑文件',
  web_search: '联网检索',
  fetch_url: '抓取网页',
  code_intelligence: '符号分析',
  get_diagnostics: '代码诊断',
  task_create: '创建任务',
  task_update: '更新任务',
  task_list: '查看任务',
  task_get: '查看任务',
  todo_write: '更新清单',
  memory_search: '检索记忆',
  recall_memory: '检索记忆',
  memory_save: '写入记忆',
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
