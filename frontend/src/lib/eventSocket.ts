/**
 * 多路复用事件 WebSocket 客户端（`/ws/events`）
 *
 * 将原本分散的全局 EventSource（useGlobalEventStream / CronJobsPanel）
 * 与每会话 EventSource（useDispatchEventConsumer）合并到同一条 WebSocket 上，
 * 避免浏览器 HTTP/1.1 同源 6 连接上限被长连接占满导致切会话 / 并发请求排队。
 *
 * 若当前运行环境不支持 WebSocket 或握手连续失败（如不支持 WS 的老代理），
 * 自动降级回各通道自带的 EventSource fallback。
 */

import { API_BASE, appendAuthToken } from '../api/base'

export type EventPayload = Record<string, unknown>
export type ChannelEventListener = (event: EventPayload) => void

export interface SubscribeChannelOptions {
  /** 首次订阅与每次重连时动态读取最新续传游标 */
  getLastEventId?: () => number | undefined
  /** WS 不可用时的 EventSource 降级 URL 生成器 */
  sseFallbackUrl?: () => string
  /** SSE 降级时需要 addEventListener 的命名事件列表 */
  sseEventTypes?: string[]
}

interface ChannelEntry {
  listeners: Set<ChannelEventListener>
  getLastEventId?: () => number | undefined
  sseFallbackUrl?: () => string
  sseEventTypes?: string[]
  fallbackEs?: EventSource | null
}

export function buildWsEventsUrl(apiBase: string = API_BASE): string {
  const base = apiBase.replace(/\/+$/, '')
  let wsUrl: string
  if (base.startsWith('https://')) {
    wsUrl = `wss://${base.slice('https://'.length)}/ws/events`
  } else if (base.startsWith('http://')) {
    wsUrl = `ws://${base.slice('http://'.length)}/ws/events`
  } else if (typeof window !== 'undefined') {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    wsUrl = `${proto}//${window.location.host}/ws/events`
  } else {
    wsUrl = 'ws://127.0.0.1:8001/ws/events'
  }
  return appendAuthToken(wsUrl)
}

const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000]
const MAX_HANDSHAKE_FAILS_BEFORE_SSE_FALLBACK = 2
const WS_FALLBACK_RECOVERY_MS = 30_000
const PROBE_TIMEOUT_MS = 2_500
const SLEEP_CHECK_INTERVAL_MS = 5_000
const SLEEP_JUMP_THRESHOLD_MS = 15_000
const MIN_PROBE_COOLDOWN_MS = 1_500

export class MultiplexEventSocket {
  private ws: WebSocket | null = null
  private channels = new Map<string, ChannelEntry>()
  private reconnectTimer: number | null = null
  private wsRecoveryTimer: number | null = null
  private probeTimer: number | null = null
  private sleepWatchTimer: number | null = null
  private reconnectAttempt = 0
  private handshakeFailStreak = 0
  private hasEverOpened = false
  private forceSseFallback = false
  private lastSleepTickAt = 0
  private lastActivityAt = 0
  private lastProbeAt = 0
  private lifecycleListenersBound = false

  private readonly handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      this.probeConnection()
    }
  }

  private readonly handleOnline = () => {
    this.probeConnection({ force: true })
  }

  subscribe(
    channel: string,
    listener: ChannelEventListener,
    options: SubscribeChannelOptions = {},
  ): () => void {
    let entry = this.channels.get(channel)
    const isNewChannel = !entry
    if (!entry) {
      entry = {
        listeners: new Set(),
        getLastEventId: options.getLastEventId,
        sseFallbackUrl: options.sseFallbackUrl,
        sseEventTypes: options.sseEventTypes,
      }
      this.channels.set(channel, entry)
    } else {
      if (options.getLastEventId) entry.getLastEventId = options.getLastEventId
      if (options.sseFallbackUrl) entry.sseFallbackUrl = options.sseFallbackUrl
      if (options.sseEventTypes) entry.sseEventTypes = options.sseEventTypes
    }
    entry.listeners.add(listener)
    this.bindLifecycleListeners()

    if (this.shouldUseSseFallback()) {
      this.ensureSseFallbackForChannel(channel, entry)
    } else {
      this.ensureConnected()
      if (isNewChannel && this.ws?.readyState === WebSocket.OPEN) {
        this.sendSubscribe(channel, entry)
      }
    }

    return () => {
      const current = this.channels.get(channel)
      if (!current) return
      current.listeners.delete(listener)
      if (current.listeners.size === 0) {
        this.channels.delete(channel)
        this.closeSseFallback(current)
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.sendJson({ action: 'unsubscribe', channel })
        }
        if (this.channels.size === 0) {
          this.unbindLifecycleListeners()
          this.clearProbeTimer()
          this.clearReconnectTimer()
          this.clearWsRecoveryTimer()
          if (this.ws) {
            const oldWs = this.ws
            this.ws = null
            try {
              if (typeof oldWs.close === 'function') oldWs.close()
            } catch { /* ignore */ }
          }
        }
      }
    }
  }

  private shouldUseSseFallback(): boolean {
    return this.forceSseFallback || typeof WebSocket === 'undefined'
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private clearWsRecoveryTimer(): void {
    if (this.wsRecoveryTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.wsRecoveryTimer)
      this.wsRecoveryTimer = null
    }
  }

  private clearProbeTimer(): void {
    if (this.probeTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.probeTimer)
      this.probeTimer = null
    }
  }

  private bindLifecycleListeners(): void {
    if (this.lifecycleListenersBound || typeof window === 'undefined') return
    this.lifecycleListenersBound = true
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
    window.addEventListener('online', this.handleOnline)
    this.lastSleepTickAt = Date.now()
    this.sleepWatchTimer = window.setInterval(() => {
      const now = Date.now()
      const elapsed = now - this.lastSleepTickAt
      this.lastSleepTickAt = now
      if (elapsed > SLEEP_JUMP_THRESHOLD_MS) {
        this.probeConnection({ force: true })
      }
    }, SLEEP_CHECK_INTERVAL_MS)
  }

  private unbindLifecycleListeners(): void {
    if (!this.lifecycleListenersBound || typeof window === 'undefined') return
    this.lifecycleListenersBound = false
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange)
    }
    window.removeEventListener('online', this.handleOnline)
    if (this.sleepWatchTimer !== null) {
      window.clearInterval(this.sleepWatchTimer)
      this.sleepWatchTimer = null
    }
  }

  /**
   * 休眠唤醒 / 切回前台 / 网络恢复时主动探活：
   * - 连接已断开或正在退避等待 → 立即重连（带最新 last_event_id 续传）
   * - 连接仍显示 OPEN → 发一次 ping，2.5s 内无 pong 则视为半开僵尸连接并立即重连
   */
  probeConnection(options: { force?: boolean } = {}): void {
    if (this.channels.size === 0) return
    const force = Boolean(options.force)

    if (this.shouldUseSseFallback()) {
      if (force && typeof WebSocket !== 'undefined') {
        this.forceSseFallback = false
        this.handshakeFailStreak = 0
        this.clearWsRecoveryTimer()
        this.ensureConnected()
      }
      return
    }

    const socket = this.ws
    if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
      this.clearProbeTimer()
      this.clearReconnectTimer()
      this.reconnectAttempt = 0
      this.ensureConnected()
      return
    }

    if (socket.readyState === WebSocket.CONNECTING) {
      if (force) {
        this.forceReconnectSocket(socket)
      }
      return
    }

    const now = Date.now()
    if (this.probeTimer !== null) return
    if (
      !force &&
      (now - this.lastActivityAt < MIN_PROBE_COOLDOWN_MS || now - this.lastProbeAt < MIN_PROBE_COOLDOWN_MS)
    ) {
      return
    }

    this.lastProbeAt = now
    const sent = this.sendJson({ action: 'ping', ts: now })
    if (!sent) {
      this.forceReconnectSocket(socket)
      return
    }

    if (typeof window !== 'undefined') {
      this.probeTimer = window.setTimeout(() => {
        this.probeTimer = null
        if (this.ws !== socket) return
        this.forceReconnectSocket(socket)
      }, PROBE_TIMEOUT_MS)
    }
  }

  private forceReconnectSocket(stale: WebSocket): void {
    this.clearProbeTimer()
    this.clearReconnectTimer()
    if (this.ws === stale) {
      this.ws = null
    }
    try {
      if (typeof stale.close === 'function') stale.close()
    } catch { /* ignore */ }
    this.reconnectAttempt = 0
    if (this.channels.size > 0) {
      this.ensureConnected()
    }
  }

  private ensureConnected(): void {
    if (this.shouldUseSseFallback() || this.channels.size === 0) return
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return
    }
    this.clearReconnectTimer()

    let socket: WebSocket
    try {
      socket = new WebSocket(buildWsEventsUrl())
    } catch {
      this.activateSseFallbackForAll()
      return
    }
    this.ws = socket
    let openedThisAttempt = false

    socket.onopen = () => {
      if (this.ws !== socket) return
      openedThisAttempt = true
      this.hasEverOpened = true
      this.reconnectAttempt = 0
      this.handshakeFailStreak = 0
      this.lastActivityAt = Date.now()
      this.clearProbeTimer()
      for (const [channel, entry] of this.channels.entries()) {
        this.closeSseFallback(entry)
        this.sendSubscribe(channel, entry)
      }
    }

    socket.onmessage = (msgEvent) => {
      if (this.ws !== socket) return
      this.lastActivityAt = Date.now()
      this.clearProbeTimer()
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(String(msgEvent.data))
      } catch {
        return
      }
      const action = frame.action
      if (action === 'ping') {
        this.sendJson({ action: 'pong', ts: frame.ts })
        return
      }
      if (action === 'pong') {
        return
      }
      if (action === 'event' && typeof frame.channel === 'string' && frame.event && typeof frame.event === 'object') {
        const entry = this.channels.get(frame.channel)
        if (!entry) return
        const payload = frame.event as EventPayload
        for (const cb of Array.from(entry.listeners)) {
          try {
            cb(payload)
          } catch (err) {
            console.warn('[EventSocket] listener error:', err)
          }
        }
      }
    }

    socket.onerror = () => {
      // onclose handles retry / fallback cleanly
    }

    socket.onclose = () => {
      if (this.ws !== socket) return
      this.clearProbeTimer()
      this.ws = null
      if (!openedThisAttempt && !this.hasEverOpened) {
        this.handshakeFailStreak += 1
        if (this.handshakeFailStreak >= MAX_HANDSHAKE_FAILS_BEFORE_SSE_FALLBACK) {
          this.activateSseFallbackForAll()
          return
        }
      }
      if (this.channels.size > 0) {
        this.scheduleReconnect()
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || typeof window === 'undefined') return
    const delay = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]
    this.reconnectAttempt += 1
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      this.ensureConnected()
    }, delay)
  }

  private sendSubscribe(channel: string, entry: ChannelEntry): void {
    const msg: Record<string, unknown> = { action: 'subscribe', channel }
    const lastEventId = entry.getLastEventId?.()
    if (typeof lastEventId === 'number' && Number.isFinite(lastEventId)) {
      msg.last_event_id = lastEventId
    }
    this.sendJson(msg)
  }

  private sendJson(payload: Record<string, unknown>): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    try {
      this.ws.send(JSON.stringify(payload))
      return true
    } catch {
      /* socket closing */
      return false
    }
  }

  private activateSseFallbackForAll(): void {
    this.forceSseFallback = true
    this.clearReconnectTimer()
    for (const [channel, entry] of this.channels.entries()) {
      this.ensureSseFallbackForChannel(channel, entry)
    }
    // 不永久锁死在多条 EventSource：后端冷启/重启恢复后定时尝试升回单条多路复用 WS
    if (this.wsRecoveryTimer === null && typeof window !== 'undefined' && typeof WebSocket !== 'undefined' && this.channels.size > 0) {
      this.wsRecoveryTimer = window.setTimeout(() => {
        this.wsRecoveryTimer = null
        if (this.channels.size === 0) return
        this.forceSseFallback = false
        this.handshakeFailStreak = 0
        this.ensureConnected()
      }, WS_FALLBACK_RECOVERY_MS)
    }
  }

  private ensureSseFallbackForChannel(_channel: string, entry: ChannelEntry): void {
    if (entry.fallbackEs || !entry.sseFallbackUrl || typeof EventSource === 'undefined') return
    const es = new EventSource(appendAuthToken(entry.sseFallbackUrl()))
    entry.fallbackEs = es
    const forward = (e: MessageEvent) => {
      let parsed: EventPayload
      try {
        parsed = JSON.parse(e.data)
      } catch {
        return
      }
      if (!parsed || typeof parsed !== 'object') return
      for (const cb of Array.from(entry.listeners)) {
        try {
          cb(parsed)
        } catch (err) {
          console.warn('[EventSocket] SSE fallback listener error:', err)
        }
      }
    }
    for (const t of entry.sseEventTypes || []) {
      es.addEventListener(t, forward)
    }
    es.onmessage = forward
  }

  private closeSseFallback(entry: ChannelEntry): void {
    if (entry.fallbackEs) {
      entry.fallbackEs.close()
      entry.fallbackEs = null
    }
  }
}

export const sharedEventSocket = new MultiplexEventSocket()

export function subscribeEventChannel(
  channel: string,
  listener: ChannelEventListener,
  options?: SubscribeChannelOptions,
): () => void {
  return sharedEventSocket.subscribe(channel, listener, options)
}
