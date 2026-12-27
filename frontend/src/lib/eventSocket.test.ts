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
  closed = false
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

  close() {
    this.closed = true
    this.readyState = MockWebSocket.CLOSED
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

  it('全部频道退订后主动关闭空闲 WS；握手失败降级 SSE 后在冷却期满可自动恢复 WS', () => {
    vi.useFakeTimers()
    const socket = new MultiplexEventSocket()
    const listener = vi.fn()

    const unsub = socket.subscribe('global', listener)
    expect(MockWebSocket.instances).toHaveLength(1)
    const ws1 = MockWebSocket.instances[0]
    ws1.triggerOpen()
    unsub()
    expect(ws1.closed).toBe(true)

    // 模拟冷启阶段前 2 次 WS 握手失败 → 降级后 30s 冷却自动尝试恢复 WS
    const socket2 = new MultiplexEventSocket()
    const unsub2 = socket2.subscribe('global', listener, {
      sseFallbackUrl: () => 'http://127.0.0.1:8001/events',
    })
    const fail1 = MockWebSocket.instances[1]
    fail1.triggerClose()
    vi.advanceTimersByTime(600)
    const fail2 = MockWebSocket.instances[2]
    fail2.triggerClose()
    // 冷却 30 秒后应再次发起 WS 建连而非永久锁死在 SSE
    vi.advanceTimersByTime(30_500)
    expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(4)
    unsub2()
  })

  it('唤醒探活：收到 pong 保持原连接不断开；半开僵尸连接 2.5s 无 pong 立即重连并续传游标', () => {
    vi.useFakeTimers()
    const socket = new MultiplexEventSocket()
    let cursor = 12
    const unsub = socket.subscribe('session:wake', vi.fn(), { getLastEventId: () => cursor })
    const ws1 = MockWebSocket.instances[0]
    ws1.triggerOpen()

    // 1) 健康连接：探活发 ping，收到 pong 后不断开
    vi.advanceTimersByTime(2000)
    socket.probeConnection()
    expect(ws1.sent.at(-1)?.action).toBe('ping')
    ws1.triggerMessage({ action: 'pong', ts: Date.now() })
    vi.advanceTimersByTime(3000)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(ws1.closed).toBe(false)

    // 2) 半开僵尸连接（模拟电脑休眠唤醒后 socket 仍显示 OPEN 但收不到响应）
    cursor = 42
    vi.advanceTimersByTime(2000)
    socket.probeConnection({ force: true })
    expect(ws1.sent.at(-1)?.action).toBe('ping')
    vi.advanceTimersByTime(2600)

    expect(ws1.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)
    const ws2 = MockWebSocket.instances[1]
    ws2.triggerOpen()
    expect(ws2.sent[0]).toEqual({ action: 'subscribe', channel: 'session:wake', last_event_id: 42 })

    unsub()
  })

  it('时钟跳变（系统休眠）与 online 事件可自动触发探活并秒级自愈', () => {
    vi.useFakeTimers()
    const baseTime = new Date('2026-12-26T02:55:00Z').getTime()
    vi.setSystemTime(baseTime)

    const socket = new MultiplexEventSocket()
    const unsub = socket.subscribe('global', vi.fn())
    const ws1 = MockWebSocket.instances[0]
    ws1.triggerOpen()

    // 模拟电脑休眠 1 小时：推进系统时间，再触发一次 5s 检测 tick
    vi.setSystemTime(baseTime + 3600_000)
    vi.advanceTimersByTime(5_000)
    expect(ws1.sent.at(-1)?.action).toBe('ping')

    // 2.5s 无 pong → 自动重连
    vi.advanceTimersByTime(2_600)
    expect(ws1.closed).toBe(true)
    expect(MockWebSocket.instances).toHaveLength(2)

    // 模拟重连期间断线等待退避，online 事件应跳过退避立即重连
    const ws2 = MockWebSocket.instances[1]
    ws2.triggerOpen()
    ws2.triggerClose()
    window.dispatchEvent(new Event('online'))
    expect(MockWebSocket.instances).toHaveLength(3)

    unsub()
  })
})
