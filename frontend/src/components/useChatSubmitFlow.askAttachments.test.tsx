// @vitest-environment jsdom
import { act, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message as MessageType, Session, StreamEvent } from '../api/chat'
import { useAppStore } from '../stores/useAppStore'
import { _resetStreamRegistryForTest } from '../lib/streamRegistry'
import { applyStreamEventToMessage } from './chatStreamMessage'
import { useChatSubmitFlow } from './useChatSubmitFlow'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const sendMessageMock = vi.fn()
const submitAskAnswerMock = vi.fn()
const getSessionMock = vi.fn()
const createSessionMock = vi.fn()

vi.mock('../api/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/chat')>()
  return {
    ...actual,
    sendMessage: (...args: unknown[]) => sendMessageMock(...args),
    submitAskAnswer: (...args: unknown[]) => submitAskAnswerMock(...args),
    getSession: (...args: unknown[]) => getSessionMock(...args),
    createSession: (...args: unknown[]) => createSessionMock(...args),
  }
})

vi.mock('../runtime', () => ({
  getRuntime: vi.fn(async () => ({ kind: 'web' })),
}))

vi.mock('../utils/ideContext', () => ({
  buildIdeContextBlock: vi.fn(async () => ''),
}))

vi.mock('../utils/lryWorkflowContext', () => ({
  tryInjectLryWorkflow: vi.fn(async () => null),
}))

vi.mock('../services/sessionSnapshotCache', () => ({
  writeSessionSnapshot: vi.fn(async () => undefined),
}))

vi.mock('./ttsStreamingSpeaker', () => ({
  ensureTtsStreamingConfig: vi.fn(async () => undefined),
  feedTtsStreaming: vi.fn(),
  flushTtsStreaming: vi.fn(),
  isTtsStreamingActive: vi.fn(() => false),
  resetTtsStreaming: vi.fn(),
}))

interface HarnessHandle {
  setInputText: (text: string) => void
  getInputText: () => string
  getIsLoading: () => boolean
  getAskStates: () => ReturnType<typeof useChatSubmitFlow>['askStatesByAskId']
  submit: (messageOverride?: string, options?: { fromComposer?: boolean }) => Promise<void>
  stop: () => void
}

let host: HTMLDivElement | null = null
let root: Root | null = null

function mountHarness(opts: {
  sessionId?: string
  attachmentsRef: { current: string[] }
  onClearAttachments: () => void
  onNotice: (title: string, desc?: string) => void
  onBeforeSend?: () => Promise<void>
}): { getHandle: () => HarnessHandle } {
  const sid = opts.sessionId ?? 'sess-ask-1'
  const session: Session = {
    id: sid,
    title: '测试会话',
    agent_id: 'default',
    messages: [],
    createdAt: '2026-12-28T10:00:00Z',
    updatedAt: '2026-12-28T10:00:00Z',
  }

  let latestHandle: HarnessHandle | null = null

  function Harness() {
    const [input, setInput] = useState('')
    const [isLoading, setIsLoading] = useState(false)
    const inputRef = useRef<HTMLTextAreaElement | null>(null)
    const userScrolledUpRef = useRef(false)
    const sessionIdRef = useRef(sid)
    const isSendingRef = useRef<Record<string, boolean>>({})

    const flow = useChatSubmitFlow({
      input,
      isLoading,
      permissionMode: 'auto',
      currentSession: session,
      currentAgentId: 'default',
      inputRef,
      userScrolledUpRef,
      sessionIdRef,
      isSendingRef,
      setInput,
      setShowCommands: vi.fn(),
      setIsLoading,
      setExpandedThinking: vi.fn(),
      setSessionLoading: vi.fn(),
      syncTimelineItems: vi.fn(),
      applyStreamEventToMessage,
      attachmentsRef: opts.attachmentsRef,
      onClearAttachments: opts.onClearAttachments,
      onNotice: opts.onNotice,
      onBeforeSend: opts.onBeforeSend,
    })

    latestHandle = {
      setInputText: (text: string) => setInput(text),
      getInputText: () => input,
      getIsLoading: () => isLoading,
      getAskStates: () => flow.askStatesByAskId,
      submit: (messageOverride?: string, options?: { fromComposer?: boolean }) =>
        flow.handleSubmit(undefined, messageOverride, options),
      stop: () => flow.handleStop(),
    }

    return null
  }

  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => {
    root!.render(<Harness />)
  })

  return {
    getHandle: () => {
      if (!latestHandle) throw new Error('Harness not mounted')
      return latestHandle
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  _resetStreamRegistryForTest()
  useAppStore.setState({ sessions: {} })
  getSessionMock.mockImplementation(async (sid: string) => ({
    id: sid,
    title: '测试会话',
    agent_id: 'default',
    messages: [],
    createdAt: '2026-12-28T10:00:00Z',
    updatedAt: '2026-12-28T10:00:00Z',
  }))
})

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
  }
  host?.remove()
  host = null
  root = null
  _resetStreamRegistryForTest()
  vi.useRealTimers()
})

describe('useChatSubmitFlow ask_user_question & attachment preservation', () => {
  it('preserves attachments when a submit is blocked during normal streaming and sends them after stop', async () => {
    const attachmentsRef = { current: ['/uploads/first.png'] }
    const onClearAttachments = vi.fn(() => {
      attachmentsRef.current = []
    })
    const onNotice = vi.fn()

    let stream1Complete: (() => void) | null = null
    sendMessageMock
      .mockImplementationOnce(
        async (
          _msg: string,
          _onChunk: (ev: StreamEvent) => void,
          onComplete: () => void,
          _sid?: string,
          _model?: string,
          _provider?: string,
          _agent?: string,
          signal?: AbortSignal,
        ) => {
          stream1Complete = onComplete
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            })
          })
        },
      )
      .mockImplementationOnce(
        async (_msg: string, _onChunk: (ev: StreamEvent) => void, onComplete: () => void) => {
          onComplete()
        },
      )

    const { getHandle } = mountHarness({
      attachmentsRef,
      onClearAttachments,
      onNotice,
    })

    // 第一轮普通文本流开始（无附件）
    attachmentsRef.current = []
    act(() => {
      getHandle().setInputText('第一条消息')
    })
    let firstTurnPromise!: Promise<void>
    await act(async () => {
      firstTurnPromise = getHandle().submit()
      await Promise.resolve()
    })
    expect(sendMessageMock).toHaveBeenCalledTimes(1)
    expect(onClearAttachments).toHaveBeenCalledTimes(1)

    // 第一轮还在生成时，用户贴了一张图 + 文字并按回车 → 被发送锁拦截
    attachmentsRef.current = ['/uploads/client_tip.png']
    act(() => {
      getHandle().setInputText('回到客户端是这个提示')
    })
    await act(async () => {
      await getHandle().submit()
    })
    expect(onNotice).toHaveBeenCalledWith('上一条还在生成中', '想改内容请先点停止，再重新发送')
    // 关键回归断言：被拦下时绝不能清空附件，文字也不得丢失
    expect(onClearAttachments).toHaveBeenCalledTimes(1)
    expect(attachmentsRef.current).toEqual(['/uploads/client_tip.png'])
    expect(getHandle().getInputText()).toBe('回到客户端是这个提示')

    // 用户点停止，并立刻（< 800ms 内）再次发送 → 附件与文字必须完整带出
    await act(async () => {
      getHandle().stop()
      await firstTurnPromise
    })
    await act(async () => {
      await getHandle().submit()
    })
    expect(sendMessageMock).toHaveBeenCalledTimes(2)
    expect(sendMessageMock.mock.calls[1][0]).toBe('回到客户端是这个提示')
    expect(sendMessageMock.mock.calls[1][9]).toEqual(['/uploads/client_tip.png'])
    expect(onClearAttachments).toHaveBeenCalledTimes(2)
    expect(stream1Complete).not.toBeNull()
  })

  it('auto-cancels active ask_user_question and seamlessly sends bottom composer text + image', async () => {
    const attachmentsRef = { current: [] as string[] }
    const onClearAttachments = vi.fn(() => {
      attachmentsRef.current = []
    })
    const onNotice = vi.fn()

    let finishTurn1!: () => void
    let emitTurn1Chunk!: (ev: StreamEvent) => void

    const askPayloadJson = JSON.stringify({
      status: 'awaiting_user_choice',
      ask_id: 'ask-login-1',
      session_id: 'sess-ask-1',
      wait_for_answer: true,
      questions: [
        {
          header: '访客窗口',
          question: '新链接在 Chrome 访客窗口里走到了哪一步？',
          multiSelect: false,
          options: [
            { label: '已进入客户端', description: '授权成功' },
            { label: '选账号前就报 400', description: '还没输入账号' },
          ],
        },
      ],
    })

    sendMessageMock
      .mockImplementationOnce(
        async (_msg: string, onChunk: (ev: StreamEvent) => void, onComplete: () => void) => {
          emitTurn1Chunk = onChunk
          // 推送 ask_user_question 工具调用及挂起等待结果
          onChunk({
            type: 'tool_call',
            id: 'tc-ask-1',
            tool_use_id: 'tc-ask-1',
            name: 'ask_user_question',
            input: { questions: [] },
          } as StreamEvent)
          onChunk({
            type: 'tool_result',
            tool_use_id: 'tc-ask-1',
            name: 'ask_user_question',
            result: askPayloadJson,
          } as StreamEvent)
          await new Promise<void>((resolve) => {
            finishTurn1 = () => {
              onChunk({
                type: 'tool_result_update',
                tool_use_id: 'tc-ask-1',
                name: 'ask_user_question',
                result: JSON.stringify({
                  status: 'ask_user_cancelled',
                  ask_id: 'ask-login-1',
                  questions: [],
                  reason: 'superseded',
                }),
              } as StreamEvent)
              onComplete()
              resolve()
            }
          })
        },
      )
      .mockImplementationOnce(
        async (_msg: string, _onChunk: (ev: StreamEvent) => void, onComplete: () => void) => {
          onComplete()
        },
      )

    submitAskAnswerMock.mockImplementationOnce(async () => {
      // 模拟后端收到 cancelled=true 后立刻收口第一轮 SSE
      queueMicrotask(() => finishTurn1())
    })

    const { getHandle } = mountHarness({
      attachmentsRef,
      onClearAttachments,
      onNotice,
    })

    // 1. 启动第一轮，让 AI 吐出 ask_user_question 卡片并挂起
    act(() => {
      getHandle().setInputText('帮我排查登录')
    })
    let turn1Promise!: Promise<void>
    await act(async () => {
      turn1Promise = getHandle().submit()
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(sendMessageMock).toHaveBeenCalledTimes(1)
    expect(emitTurn1Chunk).toBeDefined()

    // 2. 用户没有合适选项，直接在底部放图 + 打字并发送（不先点停止）
    attachmentsRef.current = ['/uploads/select_plan.png']
    act(() => {
      getHandle().setInputText('按你这个操作登录提示成功了，回到客户端是这个提示')
    })
    await act(async () => {
      await getHandle().submit()
      await turn1Promise
    })

    // 验证：自动取消挂起的 ask，无任何报错 toast，第二轮带着图片与文字完整发出
    expect(onNotice).not.toHaveBeenCalled()
    expect(submitAskAnswerMock).toHaveBeenCalledWith({
      session_id: 'sess-ask-1',
      ask_id: 'ask-login-1',
      tool_use_id: 'tc-ask-1',
      answers: [],
      cancelled: true,
      cancel_reason: 'superseded',
    })
    expect(sendMessageMock).toHaveBeenCalledTimes(2)
    expect(sendMessageMock.mock.calls[1][0]).toBe('按你这个操作登录提示成功了，回到客户端是这个提示')
    expect(sendMessageMock.mock.calls[1][9]).toEqual(['/uploads/select_plan.png'])
    expect(getHandle().getAskStates()['ask-login-1']).toEqual({
      state: 'cancelled',
      error: null,
      reason: 'superseded',
    })
    expect(attachmentsRef.current).toEqual([])
  })

  it('keeps attachments intact when bail occurs or when external messageOverride is sent', async () => {
    const attachmentsRef = { current: ['/uploads/draft.png'] }
    const onClearAttachments = vi.fn(() => {
      attachmentsRef.current = []
    })
    const onNotice = vi.fn()
    let shouldFailBeforeSend = true

    sendMessageMock.mockImplementation(
      async (_msg: string, _onChunk: (ev: StreamEvent) => void, onComplete: () => void) => {
        onComplete()
      },
    )

    const { getHandle } = mountHarness({
      attachmentsRef,
      onClearAttachments,
      onNotice,
      onBeforeSend: async () => {
        if (shouldFailBeforeSend) throw new Error('截断失败')
      },
    })

    // 1. onBeforeSend 抛错触发 bail → 文字恢复且附件不丢
    act(() => {
      getHandle().setInputText('需要保留的图片问题')
    })
    await act(async () => {
      await getHandle().submit()
    })
    expect(onNotice).toHaveBeenCalledWith('修改失败', '截断失败')
    expect(getHandle().getInputText()).toBe('需要保留的图片问题')
    expect(attachmentsRef.current).toEqual(['/uploads/draft.png'])
    expect(onClearAttachments).not.toHaveBeenCalled()

    // 2. 外部 messageOverride（如 /goal resume）不得误吞或清空底部草稿附件
    shouldFailBeforeSend = false
    await act(async () => {
      await getHandle().submit('/goal resume', { fromComposer: false })
    })
    expect(sendMessageMock).toHaveBeenCalledTimes(1)
    expect(sendMessageMock.mock.calls[0][0]).toBe('/goal resume')
    expect(sendMessageMock.mock.calls[0][9]).toEqual([])
    expect(attachmentsRef.current).toEqual(['/uploads/draft.png'])
    expect(onClearAttachments).not.toHaveBeenCalled()
  })

  it('cancels pending ask on manual stop without touching composer attachments', async () => {
    const attachmentsRef = { current: ['/uploads/keep.png'] }
    const onClearAttachments = vi.fn(() => {
      attachmentsRef.current = []
    })
    const onNotice = vi.fn()
    submitAskAnswerMock.mockResolvedValue(undefined)

    const existingMessages: MessageType[] = [
      {
        id: 10,
        role: 'assistant',
        content: '',
        isStreaming: true,
        segments: [
          { id: 0, type: 'tool_call', tool_use_id: 'tc-stop-1', tool_name: 'ask_user_question' },
          {
            id: 1,
            type: 'tool_result',
            tool_use_id: 'tc-stop-1',
            name: 'ask_user_question',
            result: JSON.stringify({
              status: 'awaiting_user_choice',
              ask_id: 'ask-stop-1',
              questions: [
                {
                  header: '确认',
                  question: '继续吗？',
                  multiSelect: false,
                  options: [
                    { label: '是', description: '继续' },
                    { label: '否', description: '停止' },
                  ],
                },
              ],
            }),
          },
        ],
      },
    ]
    useAppStore.getState().setSessionChatMessages('sess-ask-1', existingMessages)

    const { getHandle } = mountHarness({
      attachmentsRef,
      onClearAttachments,
      onNotice,
    })

    act(() => {
      getHandle().stop()
    })

    expect(submitAskAnswerMock).toHaveBeenCalledWith({
      session_id: 'sess-ask-1',
      ask_id: 'ask-stop-1',
      tool_use_id: 'tc-stop-1',
      answers: [],
      cancelled: true,
      cancel_reason: 'interrupted',
    })
    expect(getHandle().getAskStates()['ask-stop-1']).toEqual({
      state: 'cancelled',
      error: null,
      reason: 'interrupted',
    })
    expect(attachmentsRef.current).toEqual(['/uploads/keep.png'])
    expect(onClearAttachments).not.toHaveBeenCalled()
  })
})
