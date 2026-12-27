import { describe, expect, it } from 'vitest'
import type { Agent } from '../api/chat'
import {
  getOtherMentionableAgents,
  matchMentionAgents,
  parseLeadingAgentMention,
} from './chatMentionSummon'

const AGENTS: Agent[] = [
  { id: 'default', name: '如烟大帝', description: '主伙伴', createdAt: '', order: 0 },
  { id: 'hanqingxue', name: '韩清雪', description: '嘴硬心软的边界审校官', createdAt: '', order: 1 },
  { id: 'hanqingxue_pro', name: '韩清雪Pro', description: '高阶版', createdAt: '', order: 2 },
  { id: 'fenglang', name: '风浪', description: '架构师', createdAt: '', order: 3 },
]

describe('chatMentionSummon (@ 伙伴召唤解析与匹配)', () => {
  it('excludes current agent from mentionable list and filters by name or id', () => {
    const others = getOtherMentionableAgents(AGENTS, 'default')
    expect(others.map((a) => a.id)).toEqual(['hanqingxue', 'hanqingxue_pro', 'fenglang'])

    expect(matchMentionAgents('清雪', AGENTS, 'default').map((a) => a.id)).toEqual([
      'hanqingxue',
      'hanqingxue_pro',
    ])
    expect(matchMentionAgents('FENG', AGENTS, 'default').map((a) => a.id)).toEqual(['fenglang'])
    expect(matchMentionAgents('如烟', AGENTS, 'default')).toEqual([])
  })

  it('parses leading @name and @id mentions with longest-match priority', () => {
    const res1 = parseLeadingAgentMention('@韩清雪 你觉得这个并发锁有死锁风险吗？', AGENTS, 'default')
    expect(res1?.targetAgent.id).toBe('hanqingxue')
    expect(res1?.question).toBe('你觉得这个并发锁有死锁风险吗？')

    const res2 = parseLeadingAgentMention('@韩清雪Pro：直接给结论', AGENTS, 'default')
    expect(res2?.targetAgent.id).toBe('hanqingxue_pro')
    expect(res2?.question).toBe('直接给结论')

    const res3 = parseLeadingAgentMention('@fenglang 帮我审一下架构', AGENTS, 'default')
    expect(res3?.targetAgent.id).toBe('fenglang')
    expect(res3?.question).toBe('帮我审一下架构')

    const bare = parseLeadingAgentMention('@韩清雪', AGENTS, 'default')
    expect(bare?.targetAgent.id).toBe('hanqingxue')
    expect(bare?.question).toBe('')
  })

  it('ignores self-mentions, non-leading mentions, and non-boundary prefixes', () => {
    expect(parseLeadingAgentMention('@如烟大帝 帮我看下', AGENTS, 'default')).toBeNull()
    expect(parseLeadingAgentMention('你觉得 @韩清雪 说的对吗', AGENTS, 'default')).toBeNull()
    expect(parseLeadingAgentMention('@fenglang.ts 请读这个文件', AGENTS, 'default')).toBeNull()
    expect(parseLeadingAgentMention('普通问题', AGENTS, 'default')).toBeNull()
  })
})
