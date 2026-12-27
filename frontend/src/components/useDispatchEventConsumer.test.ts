import { describe, expect, it } from 'vitest'
import {
  nextReplayCursor,
  parseSseFrame,
  reduceBackendModifiedEvent,
  reduceSessionTitleUpdatedEvent,
} from './useDispatchEventConsumer'
import { useAppStore } from '../stores/useAppStore'

describe('dispatch SSE reconnect cursor', () => {
  it('解析事件基础字段与 payload', () => {
    const parsed = parseSseFrame(JSON.stringify({
      type: 'session_token_usage',
      event_id: 9,
      event_seq: 9,
      payload: { total: 1200 },
      session_id: 'sid',
    }))

    expect(parsed).toMatchObject({
      type: 'session_token_usage',
      event_id: 9,
      payload: { total: 1200 },
    })
  })

  it('拒绝 replay/live overlap 中不大于 cursor 的重复事件', () => {
    const event = parseSseFrame(JSON.stringify({ type: 'message_added', event_id: 12 }))!

    expect(nextReplayCursor(12, event)).toEqual({
      accept: false,
      cursor: 12,
      fullSnapshot: false,
    })
    expect(nextReplayCursor(13, event).accept).toBe(false)
  })

  it('接受更大的 event ID 并单调推进 cursor', () => {
    const event = parseSseFrame(JSON.stringify({ type: 'message_added', event_id: 13 }))!

    expect(nextReplayCursor(12, event)).toEqual({
      accept: true,
      cursor: 13,
      fullSnapshot: false,
    })
  })

  it('full_snapshot 控制帧允许切换到服务端新 event domain', () => {
    const control = parseSseFrame(JSON.stringify({
      type: 'replay_control',
      resume_mode: 'full_snapshot',
      latest_event_id: 256,
    }))!

    expect(nextReplayCursor(900, control)).toEqual({
      accept: false,
      cursor: 256,
      fullSnapshot: true,
    })
  })

  it('tail 控制帧不改变 cursor 也不进入业务 reducer', () => {
    const control = parseSseFrame(JSON.stringify({
      type: 'replay_control',
      resume_mode: 'tail',
      latest_event_id: 15,
    }))!

    expect(nextReplayCursor(12, control)).toEqual({
      accept: false,
      cursor: 12,
      fullSnapshot: false,
    })
  })

  it('统一通过 payload 消费标准包裹帧，同时兼容旧平铺帧', () => {
    // 1) 标准 payload 包裹格式（后端 backend_modified / message_added / session_title_updated）
    const wrappedMod = parseSseFrame(JSON.stringify({
      type: 'backend_modified',
      event_id: 20,
      payload: {
        agent_id: 'a1',
        tool_name: 'edit_file',
        path: 'backend/main.py',
        filename: 'main.py',
        chars_before: 100,
        chars_after: 120,
        lines_before: 10,
        lines_after: 12,
        created: false,
      },
    }))!
    expect(wrappedMod.payload.path).toBe('backend/main.py')

    const beforeCount = useAppStore.getState().backendToasts.length
    reduceBackendModifiedEvent(wrappedMod)
    expect(useAppStore.getState().backendToasts.length).toBe(beforeCount + 1)
    expect(useAppStore.getState().backendToasts.at(-1)?.filename).toBe('main.py')

    // 2) 兼容平铺老帧：normalizeEventFrame 自动归一化进 payload
    const legacyFlatMsg = parseSseFrame(JSON.stringify({
      type: 'message_added',
      event_id: 21,
      source: 'cron_subagent',
      content: 'hi',
    }))!
    expect(legacyFlatMsg.payload.source).toBe('cron_subagent')
    expect(legacyFlatMsg.payload.type).toBeUndefined()

    // 3) session_title_updated 统一从 payload 读取并派发 window 事件
    const received: Array<{ session_id: string; title: string }> = []
    const listener = (e: Event) => {
      received.push((e as CustomEvent).detail)
    }
    window.addEventListener('session_title_updated', listener)
    try {
      const titleEv = parseSseFrame(JSON.stringify({
        type: 'session_title_updated',
        event_id: 22,
        payload: { session_id: 's-1', title: '新标题' },
      }))!
      reduceSessionTitleUpdatedEvent('fallback-sid', titleEv)
      expect(received).toEqual([{ session_id: 's-1', title: '新标题' }])
    } finally {
      window.removeEventListener('session_title_updated', listener)
    }
  })
})
