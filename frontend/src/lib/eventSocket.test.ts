import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildWsEventsUrl, MultiplexEventSocket } from './eventSocket'

class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static instances: MockWebSocket[] = []

  readyState = MockWebSocket.CONNECTING
  sent: Array<Record<string, unknown>> = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(public url: string) {
    MockWebSocket.instances.push(this)
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw))
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }

  triggerMessage(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  triggerClose() {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.()
  }
}

describe('MultiplexEventSocket', () => {
  const originalWebSocket = globalThis.WebSocket

  beforeEach(() => {
    MockWebSocket.instances = []
    ;(globalThis as any).WebSocket = MockWebSocket
  })

  afterEach(() => {
    ;(globalThis as any).WebSocket = originalWebSocket
    vi.useRealTimers()
  })

  it('buildWsEventsUrl 将 http/https 正确转为 ws/wss', () => {
    expect(buildWsEventsUrl('http://127.0.0.1:8001')).toBe('ws://127.0.0.1:8001/ws/events')
    expect(buildWsEventsUrl('https://demo.example.com/')).toBe('wss://demo.example.com/ws/events')
  })

  it('多个订阅者复用同一条 WebSocket 与 channel，退订最后一个才发 unsubscribe', () => {
    const socket = new MultiplexEventSocket()
    const g1 = vi.fn()
    const g2 = vi.fn()
    const s1 = vi.fn()

    const unsubG1 = socket.subscribe('global', g1)
    const unsubG2 = socket.subscribe('global', g2)
    const unsubS1 = socket.subscribe('session:abc', s1, { getLastEventId: () => 9 })

    expect(MockWebSocket.instances).toHaveLength(1)
    const ws = MockWebSocket.instances[0]
    ws.triggerOpen()

    expect(ws.sent).toEqual([
      { action: 'subscribe', channel: 'global' },
      { action: 'subscribe', channel: 'session:abc', last_event_id: 9 },
    ])

    ws.triggerMessage({ action: 'event', channel: 'global', event: { type: 'cron_fired', event_id: 1 } })
    expect(g1).toHaveBeenCalledTimes(1)
    expect(g2).toHaveBeenCalledTimes(1)
    expect(s1).not.toHaveBeenCalled()

    ws.triggerMessage({ action: 'ping', ts: 12345 })
    expect(ws.sent.at(-1)).toEqual({ action: 'pong', ts: 12345 })

    unsubG1()
    expect(ws.sent.some((m) => m.action === 'unsubscribe')).toBe(false)

    unsubG2()
    expect(ws.sent.at(-1)).toEqual({ action: 'unsubscribe', channel: 'global' })

    unsubS1()
    expect(ws.sent.at(-1)).toEqual({ action: 'unsubscribe', channel: 'session:abc' })
  })

  it('断线重连后使用最新游标重新订阅活跃频道', () => {
    vi.useFakeTimers()
    const socket = new MultiplexEventSocket()
    let cursor = 5
    const listener = vi.fn()

    socket.subscribe('session:s9', listener, { getLastEventId: () => cursor })
    expect(MockWebSocket.instances).toHaveLength(1)
    const ws1 = MockWebSocket.instances[0]
    ws1.triggerOpen()
    expect(ws1.sent[0]).toEqual({ action: 'subscribe', channel: 'session:s9', last_event_id: 5 })

    cursor = 18
    ws1.triggerClose()
    vi.advanceTimersByTime(600)

    expect(MockWebSocket.instances).toHaveLength(2)
    const ws2 = MockWebSocket.instances[1]
    ws2.triggerOpen()
    expect(ws2.sent[0]).toEqual({ action: 'subscribe', channel: 'session:s9', last_event_id: 18 })
  })
})
