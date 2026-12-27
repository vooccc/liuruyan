// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../api/chat'
import ChatEmptyStarters, { CHAT_EMPTY_STARTERS } from './ChatEmptyStarters'
import ChatWelcomePanel, { getWelcomeTimeGreeting } from './ChatWelcomePanel'
import { getChatInputPlaceholder } from './chatInputModes'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.clearAllMocks()
})

describe('Option C empty stage welcome panel, starters & placeholders', () => {
  it('computes time-aware greetings with userTitle and default fallback', () => {
    expect(getWelcomeTimeGreeting('老板', new Date(2026, 11, 7, 7, 30))).toBe('早上好，老板')
    expect(getWelcomeTimeGreeting('老板', new Date(2026, 11, 7, 10, 0))).toBe('上午好，老板')
    expect(getWelcomeTimeGreeting('掌门', new Date(2026, 11, 7, 12, 30))).toBe('中午好，掌门')
    expect(getWelcomeTimeGreeting('老板', new Date(2026, 11, 7, 15, 0))).toBe('下午好，老板')
    expect(getWelcomeTimeGreeting('老板', new Date(2026, 11, 7, 20, 0))).toBe('晚上好，老板')
    expect(getWelcomeTimeGreeting(undefined, new Date(2026, 11, 7, 1, 15))).toBe('夜深了，老板')
  })

  it('renders clean central character stage without legacy mid-screen quick-actions', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const agent: Agent = {
      id: 'ruyan',
      name: '如烟大帝',
      description: '万界如烟，千面归——5300个前世只为找到你',
      avatar: '',
    }

    act(() => {
      root.render(
        <ChatWelcomePanel
          currentAgent={agent}
          avatarSrc={null}
          userTitle="老板"
        />,
      )
    })

    expect(container.querySelector('.welcome-watermark')).not.toBeNull()
    expect(container.querySelector('.welcome-avatar-ring')).not.toBeNull()
    expect(container.querySelector('.quick-actions')).toBeNull()
    expect(container.querySelector('h2')?.textContent).toContain('老板')
    expect(container.querySelector('.welcome-subtitle')?.textContent).toBe(agent.description)
  })

  it('renders 4 bottom starter chips and triggers mode-aware selection', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const onSelect = vi.fn()
    act(() => {
      root.render(<ChatEmptyStarters onSelect={onSelect} />)
    })

    const buttons = Array.from(container.querySelectorAll('.chat-empty-starter-btn')) as HTMLButtonElement[]
    expect(buttons).toHaveLength(CHAT_EMPTY_STARTERS.length)
    expect(buttons.map((b) => b.textContent)).toEqual([
      '读懂当前仓库',
      '报错排查修复',
      '启动 Goal 自驱',
      '文档润色总结',
    ])

    act(() => {
      buttons[2].click()
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
      id: 'start-goal',
      prompt: '/goal ',
    }))
  })

  it('provides distinct empty-stage placeholders per permission mode and preserves active-chat placeholders', () => {
    expect(getChatInputPlaceholder('auto', { isEmpty: true, agentName: '如烟大帝' })).toBe(
      '向如烟大帝下达任务，输入 @ 引用文件或召唤伙伴，/ 调用指令或工作流...',
    )
    expect(getChatInputPlaceholder('readonly', { isEmpty: true, agentName: '韩清雪' })).toBe(
      '当前为只读分析，向韩清雪提问或梳理代码，@ 引用文件或召唤伙伴...',
    )
    expect(getChatInputPlaceholder('confirm', { isEmpty: true, agentName: '沈微澜' })).toBe(
      '变更前将征询你的确认，向沈微澜下达任务，@ 引用文件或召唤伙伴，/ 调用指令...',
    )
    expect(getChatInputPlaceholder('auto')).toBe('继续在主聊天工作台输入消息...')
  })
})
