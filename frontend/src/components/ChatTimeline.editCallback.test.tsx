// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Message as MessageType } from '../api/chat'
import ChatTimeline from './ChatTimeline'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn()
}

const dummyAgent: Agent = {
  id: 'agent-1',
  name: '如烟大帝',
  avatar: '',
  description: '',
  is_default: true,
}

let cleanupRoot: (() => void) | undefined
afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
  vi.clearAllMocks()
})

describe('ChatTimeline memoized ChatMessageItem callback freshness', () => {
  it('uses the latest onSendEditMessage closure after model switch without remounting ChatMessageItem', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanupRoot = () => {
      act(() => root.unmount())
      container.remove()
    }

    const inputRef = createRef<HTMLTextAreaElement>()
    const messagesContainerRef = createRef<HTMLDivElement>()
    const messagesEndRef = createRef<HTMLDivElement>()
    const userScrolledUpRef = { current: false }
    const expandedThinking = new Set<string>()
    const expandedToolCalls = new Set<string>()
    const getMessageSourceAgent = () => dummyAgent

    // 同一个 message 对象引用贯穿两次渲染，确保命中 ChatMessageItem.arePropsEqual 的跳过分支
    const userMessage: MessageType = {
      id: 101,
      role: 'user',
      content: 't3 code怎么用啊',
      timestamp: '2026-12-16T08:20:00Z',
    }
    const timelineItems: MessageType[] = [userMessage]

    const calls: Array<{ model: string; text: string }> = []
    const sendWithModelA = vi.fn(async (_msg: MessageType, text: string) => {
      calls.push({ model: 'trae-cn/glm-5.3-flash-max', text })
    })
    const sendWithModelB = vi.fn(async (_msg: MessageType, text: string) => {
      calls.push({ model: 'devin/swe-2-flash-medium', text })
    })
    const inplaceSaveA = vi.fn(async () => {})
    const inplaceSaveB = vi.fn(async () => {})
    const rollbackA = vi.fn()
    const rollbackB = vi.fn()

    const renderWith = (
      onSendEditMessage: (msg: MessageType, text: string) => Promise<void>,
      onInplaceEditMessage: (msg: MessageType, payload: any) => Promise<void>,
      onRollbackToMessage: (msg: MessageType) => void,
    ) => {
      act(() => {
        root.render(
          <ChatTimeline
            timelineItems={timelineItems}
            currentAgent={dummyAgent}
            copiedId={null}
            expandedThinking={expandedThinking}
            expandedToolCalls={expandedToolCalls}
            inputRef={inputRef}
            messagesContainerRef={messagesContainerRef}
            messagesEndRef={messagesEndRef}
            userScrolledUpRef={userScrolledUpRef}
            setInput={vi.fn()}
            setExpandedThinking={vi.fn()}
            setExpandedToolCalls={vi.fn()}
            copyContent={vi.fn()}
            getMessageSourceAgent={getMessageSourceAgent}
            onInplaceEditMessage={onInplaceEditMessage}
            onSendEditMessage={onSendEditMessage}
            onRollbackToMessage={onRollbackToMessage}
            isBusy={false}
            sessionId="sess-1"
          />,
        )
      })
    }

    // 1. 首次渲染：当前选中模型为 Trae CN
    renderWith(sendWithModelA, inplaceSaveA, rollbackA)

    // 2. 模拟用户在底部切换模型为 Devin：仅回调闭包换新，message 引用不变
    renderWith(sendWithModelB, inplaceSaveB, rollbackB)

    // 3. 点击用户消息的编辑按钮，打开内联编辑器并点击「发送」
    const editBtn = container.querySelector<HTMLButtonElement>('button[title*="编辑消息"]')
    expect(editBtn).not.toBeNull()
    act(() => {
      editBtn!.click()
    })

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea.inplace-editor-textarea')
    expect(textarea).not.toBeNull()

    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')
    expect(sendBtn).not.toBeNull()

    await act(async () => {
      sendBtn!.click()
    })

    expect(sendWithModelA).not.toHaveBeenCalled()
    expect(sendWithModelB).toHaveBeenCalledTimes(1)
    expect(calls).toEqual([{ model: 'devin/swe-2-flash-medium', text: 't3 code怎么用啊' }])
  })

  it('uses the latest onRollbackToMessage and onDeleteMessage closures on memoized items', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanupRoot = () => {
      act(() => root.unmount())
      container.remove()
    }

    const inputRef = createRef<HTMLTextAreaElement>()
    const messagesContainerRef = createRef<HTMLDivElement>()
    const messagesEndRef = createRef<HTMLDivElement>()
    const userScrolledUpRef = { current: false }
    const expandedThinking = new Set<string>()
    const expandedToolCalls = new Set<string>()
    const getMessageSourceAgent = () => dummyAgent
    const userMessage: MessageType = {
      id: 202,
      role: 'user',
      content: '测试旧闭包',
      timestamp: '2026-12-16T08:25:00Z',
    }
    const timelineItems: MessageType[] = [userMessage]

    const rollbackOld = vi.fn()
    const rollbackNew = vi.fn()
    const deleteOld = vi.fn()
    const deleteNew = vi.fn()

    const renderWith = (
      onRollbackToMessage: (msg: MessageType) => void,
      onDeleteMessage: (msg: MessageType) => void,
    ) => {
      act(() => {
        root.render(
          <ChatTimeline
            timelineItems={timelineItems}
            currentAgent={dummyAgent}
            copiedId={null}
            expandedThinking={expandedThinking}
            expandedToolCalls={expandedToolCalls}
            inputRef={inputRef}
            messagesContainerRef={messagesContainerRef}
            messagesEndRef={messagesEndRef}
            userScrolledUpRef={userScrolledUpRef}
            setInput={vi.fn()}
            setExpandedThinking={vi.fn()}
            setExpandedToolCalls={vi.fn()}
            copyContent={vi.fn()}
            getMessageSourceAgent={getMessageSourceAgent}
            onRollbackToMessage={onRollbackToMessage}
            onDeleteMessage={onDeleteMessage}
            isBusy={false}
            sessionId="sess-2"
          />,
        )
      })
    }

    renderWith(rollbackOld, deleteOld)
    renderWith(rollbackNew, deleteNew)

    const rollbackBtn = container.querySelector<HTMLButtonElement>('button[title^="回滚到此处"]')
    const deleteBtn = container.querySelector<HTMLButtonElement>('button[title^="删除此条"]')
    expect(rollbackBtn).not.toBeNull()
    expect(deleteBtn).not.toBeNull()

    act(() => {
      rollbackBtn!.click()
      deleteBtn!.click()
    })

    expect(rollbackOld).not.toHaveBeenCalled()
    expect(rollbackNew).toHaveBeenCalledTimes(1)
    expect(deleteOld).not.toHaveBeenCalled()
    expect(deleteNew).toHaveBeenCalledTimes(1)
  })
})
