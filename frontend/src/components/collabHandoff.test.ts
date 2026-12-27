import { describe, expect, it } from 'vitest'
import type { Message } from '../api/chat'
import { buildChatToCouncilBrief } from './collabHandoff'

function mkMsg(role: 'user' | 'assistant', content: string, idx: number): Message {
  return {
    id: `m-${idx}`,
    role,
    content,
    timestamp: new Date(1700000000000 + idx * 1000).toISOString(),
  }
}

describe('buildChatToCouncilBrief scopes', () => {
  it('recent3 clips last 6 messages and caps long assistant replies at 480 chars', () => {
    const longPlan = '核心方案设计：' + '详细架构条款说明。'.repeat(120)
    const messages: Message[] = [
      mkMsg('user', '第一轮开场问题', 1),
      mkMsg('assistant', '第一轮回答', 2),
      mkMsg('user', '第二轮追问', 3),
      mkMsg('assistant', '第二轮回答', 4),
      mkMsg('user', '第三轮追问', 5),
      mkMsg('assistant', '第三轮回答', 6),
      mkMsg('user', '请输出完整改造方案', 7),
      mkMsg('assistant', longPlan, 8),
    ]

    const brief = buildChatToCouncilBrief({
      messages,
      sessionTitle: '架构升级',
      currentAgentName: '如烟大帝',
      scope: 'recent3',
    })

    expect(brief).toContain('### 当前背景摘要')
    expect(brief).not.toContain('第一轮开场问题')
    expect(brief).toContain('第二轮追问')
    expect(brief).toContain('核心方案设计：')
    // recent3 仍执行 480 字截断保护
    expect(brief).toContain('…')
  })

  it('latest1 preserves full long proposal up to 2400 chars without cutting off tail conclusions', () => {
    const tailConclusion = '最终关键结论：上线前必须跑通全量回归与前端构建。'
    const longPlan = '最新方案正文：' + '分步设计要点。'.repeat(160) + tailConclusion
    expect(longPlan.length).toBeGreaterThan(1000)
    expect(longPlan.length).toBeLessThan(2200)

    const messages: Message[] = [
      mkMsg('user', '早期闲聊问题', 1),
      mkMsg('assistant', '早期回复', 2),
      mkMsg('user', '请给出最终方案', 3),
      mkMsg('assistant', `<thinking>内部草稿</thinking>${longPlan}`, 4),
    ]

    const brief = buildChatToCouncilBrief({
      messages,
      sessionTitle: '架构升级',
      currentAgentName: '如烟大帝',
      scope: 'latest1',
    })

    expect(brief).toContain('### 最新一轮核心方案')
    expect(brief).not.toContain('早期闲聊问题')
    expect(brief).not.toContain('内部草稿')
    expect(brief).toContain('请给出最终方案')
    expect(brief).toContain(tailConclusion)
  })
})
