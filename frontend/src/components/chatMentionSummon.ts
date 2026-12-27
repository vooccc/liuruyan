import type { Agent } from '../api/chat'

export interface ParsedAgentMention {
  targetAgent: Agent
  /** 去掉开头的 `@伙伴名` 后剩余的问题文本（允许为空，表示请对方基于当前对话给建议） */
  question: string
  /** 命中的原始 token（不含 `@`） */
  matchedToken: string
}

const MENTION_BOUNDARY_RE = /^[\s，,。：:?!？！、]/

/** 返回除当前主聊角色以外可召唤的伙伴列表。 */
export function getOtherMentionableAgents(
  agents: Agent[] | undefined | null,
  currentAgentId?: string | null,
): Agent[] {
  if (!agents || agents.length === 0) return []
  const current = (currentAgentId || '').trim()
  return agents.filter((a) => a && a.id && a.id !== current)
}

/** 按 `@` 后输入的 query 过滤可召唤伙伴（同时匹配显示名与 ID）。 */
export function matchMentionAgents(
  query: string,
  agents: Agent[] | undefined | null,
  currentAgentId?: string | null,
): Agent[] {
  const others = getOtherMentionableAgents(agents, currentAgentId)
  const q = query.trim().toLowerCase()
  if (!q) return others
  return others.filter((agent) => {
    const name = (agent.name || '').toLowerCase()
    const id = (agent.id || '').toLowerCase()
    return name.includes(q) || id.includes(q)
  })
}

/**
 * 解析单聊消息开头的 `@伙伴名` 召唤语法。
 *
 * 规则：
 * - 必须以 `@` 开头，且命中除当前主聊角色外的某位伙伴（优先最长名字/ID 匹配，避免前缀冲突）；
 * - `@伙伴名` 后必须紧跟字符串结尾或空白/常见中文标点，防止把邮箱或路径误判为召唤；
 * - `@当前角色` 视为普通发送给当前角色，返回 null。
 */
export function parseLeadingAgentMention(
  rawText: string,
  agents: Agent[] | undefined | null,
  currentAgentId?: string | null,
): ParsedAgentMention | null {
  const trimmed = (rawText || '').trim()
  if (!trimmed.startsWith('@')) return null

  const others = getOtherMentionableAgents(agents, currentAgentId)
  if (others.length === 0) return null

  const body = trimmed.slice(1)
  if (!body) return null

  // 按候选用词长度降序排列，避免短名字误截断长名字
  const candidates: Array<{ agent: Agent; token: string; caseInsensitive: boolean }> = []
  for (const agent of others) {
    const name = (agent.name || '').trim()
    const id = (agent.id || '').trim()
    if (name) candidates.push({ agent, token: name, caseInsensitive: true })
    if (id && id.toLowerCase() !== name.toLowerCase()) {
      candidates.push({ agent, token: id, caseInsensitive: true })
    }
  }
  candidates.sort((a, b) => b.token.length - a.token.length)

  const bodyLower = body.toLowerCase()
  for (const cand of candidates) {
    const tokenLen = cand.token.length
    if (body.length < tokenLen) continue
    const matched = cand.caseInsensitive
      ? bodyLower.slice(0, tokenLen) === cand.token.toLowerCase()
      : body.slice(0, tokenLen) === cand.token
    if (!matched) continue

    const rest = body.slice(tokenLen)
    if (rest.length > 0 && !MENTION_BOUNDARY_RE.test(rest)) {
      continue
    }

    // 去掉紧跟在 `@伙伴名` 后的分隔空白或中文冒号/逗号
    const question = rest.replace(/^[\s：:，,、]+/, '').trim()
    return {
      targetAgent: cand.agent,
      question,
      matchedToken: body.slice(0, tokenLen),
    }
  }

  return null
}
