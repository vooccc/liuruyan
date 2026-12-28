import { beforeEach, describe, expect, it } from 'vitest'
import type { Message } from '../api/chat'
import { useAppStore } from './useAppStore'
import { selectRunningSessionIdsKey } from './selectors'

const snapshot = (content: string, messageSeq: number, historyRevision: number): Message[] => [{
  id: messageSeq,
  role: 'assistant',
  content,
  message_seq: messageSeq,
  history_revision: historyRevision,
}]

describe('hydrateSessionChatMessages', () => {
  beforeEach(() => {
    useAppStore.getState().resetAll()
  })

  it('原子提交 messages 与 metadata', () => {
    useAppStore.getState().hydrateSessionChatMessages('sid', snapshot('new', 3, 2), {
      messageCount: 1,
      historyRevision: 2,
      nextMessageSeq: 4,
    })

    const state = useAppStore.getState().sessions.sid
    expect(state.chatMessages?.[0].content).toBe('new')
    expect(state.messageMeta).toMatchObject({ historyRevision: 2, nextMessageSeq: 4 })
  })

  it('拒绝较旧 revision 的延迟 snapshot', () => {
    useAppStore.getState().hydrateSessionChatMessages('sid', snapshot('new', 3, 3), {
      historyRevision: 3,
      nextMessageSeq: 4,
    })
    useAppStore.getState().hydrateSessionChatMessages('sid', snapshot('stale', 2, 2), {
      historyRevision: 2,
      nextMessageSeq: 3,
    })

    const state = useAppStore.getState().sessions.sid
    expect(state.chatMessages?.[0].content).toBe('new')
    expect(state.messageMeta).toMatchObject({ historyRevision: 3, nextMessageSeq: 4 })
  })

  it('同 revision 下拒绝较旧 nextMessageSeq 的 snapshot', () => {
    useAppStore.getState().hydrateSessionChatMessages('sid', snapshot('new', 4, 3), {
      historyRevision: 3,
      nextMessageSeq: 5,
    })
    useAppStore.getState().hydrateSessionChatMessages('sid', snapshot('stale', 3, 3), {
      historyRevision: 3,
      nextMessageSeq: 4,
    })

    expect(useAppStore.getState().sessions.sid.chatMessages?.[0].content).toBe('new')
  })

  it('普通 cursor 单调推进，full snapshot reset 可切换到更低 event domain', () => {
    useAppStore.getState().hydrateSessionChatMessages('sid', [], {})
    useAppStore.getState().setSessionLastEventId('sid', 900)
    useAppStore.getState().setSessionLastEventId('sid', 500)
    expect(useAppStore.getState().sessions.sid.lastEventId).toBe(900)

    useAppStore.getState().resetSessionLastEventId('sid', 256)
    expect(useAppStore.getState().sessions.sid.lastEventId).toBe(256)
  })
})

describe('selectRunningSessionIdsKey & setSessionLoading', () => {
  beforeEach(() => {
    useAppStore.getState().resetAll()
  })

  it('从全局 store 派生稳定运行集合 key，并在无关字段更新时保持不变', () => {
    expect(selectRunningSessionIdsKey(useAppStore.getState())).toBe('')

    // 对不存在的会话写 false 不应创建空骨架
    useAppStore.getState().setSessionLoading('ghost', false)
    expect(useAppStore.getState().sessions.ghost).toBeUndefined()

    useAppStore.getState().setSessionLoading('s_b', true)
    useAppStore.getState().setSessionLoading('s_a', true)
    const key1 = selectRunningSessionIdsKey(useAppStore.getState())
    expect(key1).toBe('s_a\0s_b')

    // 无关消息更新不应改变运行集合 key
    useAppStore.getState().hydrateSessionChatMessages('s_a', snapshot('streaming', 1, 1), {})
    expect(selectRunningSessionIdsKey(useAppStore.getState())).toBe(key1)

    useAppStore.getState().setSessionLoading('s_a', false)
    expect(selectRunningSessionIdsKey(useAppStore.getState())).toBe('s_b')

    useAppStore.getState().setSessionLoading('s_b', false)
    expect(selectRunningSessionIdsKey(useAppStore.getState())).toBe('')
  })
})
