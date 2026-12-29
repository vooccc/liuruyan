/**
 * 前端开发遥测（路径 A 落地）。
 *
 * 拦截 console.error/warn、fetch、XMLHttpRequest、window error、unhandledrejection，
 * 批量上报到 backend POST /debug/frontend_events，落 ~/.liuruyan/frontend_events.jsonl。
 *
 * AI 用配套工具 read_frontend_events 读，让"console 报啥 / 哪个 fetch 4xx / 组件崩了没"
 * 这些前端 bug 排查不再需要用户手动复制粘贴 DevTools 内容。
 *
 * 设计契约：
 * - console.log/info/debug 故意**不**拦截 —— 太吵，没价值
 * - 所有原生方法**透传**，不影响 DevTools 显示和业务行为
 * - 缓冲：env 上限 1000 条，每 2s 或满 50 条 flush 一次，beforeunload 用 sendBeacon
 * - 反馈环防护：上报自身请求绝不计入 network 事件
 * - opt-out：localStorage.LIURUYAN_DISABLE_TELEMETRY = '1' 即关
 *
 * 后端配套：./backend\routes\debug_routes.py
 * 工具配套：./backend\tools\builtin\frontend_events_tool.py
 *
 * 红线：
 * - 任何上报失败必须**静默吞掉**——遥测自身错决不能引发新错（无限递归就 GG）
 * - 不上报 token / cookie / authorization header（裸 URL 已经够诊断 4xx/5xx）
 * - 单个 msg/stack 在前端就截到合理长度，避免单条爆 100KB
 */

import { API_BASE, appendAuthToken, getApiToken, resolveApiUrl } from '../api/base'

// ─── 类型 ──────────────────────────────────────────────────────────────────

export interface TelemetryEvent {
  type: 'console' | 'network' | 'error' | 'unhandledrejection'
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'
  ts: number
  msg?: string
  stack?: string
  url?: string
  method?: string
  status?: number
  duration_ms?: number
  source?: string
  lineno?: number
  colno?: number
  name?: string
  page?: string
}

// ─── 常量 ──────────────────────────────────────────────────────────────────

const ENDPOINT = `${API_BASE}/debug/frontend_events`
const BUFFER_MAX = 1000
const BATCH_SIZE = 50
const FLUSH_INTERVAL_MS = 2000
const MAX_MSG_CHARS = 4000
const MAX_STACK_CHARS = 8000
const OPT_OUT_KEY = 'LIURUYAN_DISABLE_TELEMETRY'

// ─── 单例状态 ──────────────────────────────────────────────────────────────

let initialized = false
let buffer: TelemetryEvent[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let flushing = false
let consecutiveFailures = 0

function isOptOut(): boolean {
  try {
    return localStorage.getItem(OPT_OUT_KEY) === '1'
  } catch {
    return false
  }
}

function truncate(s: unknown, max: number): string | undefined {
  if (s === undefined || s === null) return undefined
  const str = typeof s === 'string' ? s : safeStringify(s)
  if (str.length <= max) return str
  return str.slice(0, max) + '…<TRUNC>'
}

function safeStringify(v: unknown): string {
  try {
    if (v instanceof Error) {
      return v.message + (v.stack ? '\n' + v.stack : '')
    }
    return JSON.stringify(v)
  } catch {
    try {
      return String(v)
    } catch {
      return '<unstringifiable>'
    }
  }
}

function redactUrlToken(rawUrl: string): string {
  return rawUrl.replace(/([?&]token=)[^&#]*/gi, '$1<REDACTED>')
}

function nowPage(): string | undefined {
  try {
    return location.pathname + (location.hash || '')
  } catch {
    return undefined
  }
}

// ─── 缓冲与 flush ──────────────────────────────────────────────────────────

function record(ev: TelemetryEvent): void {
  if (buffer.length >= BUFFER_MAX) {
    // 缓冲爆了：丢最旧的一半（不阻塞业务）
    buffer.splice(0, BUFFER_MAX / 2)
  }
  buffer.push(ev)
  if (buffer.length >= BATCH_SIZE) {
    void flushNow()
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null
      void flushNow()
    }, FLUSH_INTERVAL_MS)
  }
}

async function flushNow(): Promise<void> {
  if (flushing || buffer.length === 0) return
  flushing = true
  const batch = buffer.splice(0, BATCH_SIZE)
  try {
    const fetchFn = _origFetch ?? window.fetch.bind(window)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    const tok = getApiToken()
    if (tok) headers['X-Lry-Token'] = tok
    // 用 _origFetch 避免被自家 wrap 二次拦截；同时保留 auth 拦截器或显式 X-Lry-Token
    const res = await fetchFn(resolveApiUrl(ENDPOINT), {
      method: 'POST',
      headers,
      body: JSON.stringify({ events: batch }),
      // 重要：自家上报请求不能再计入 fetch 拦截器（marker 头）
      // 实际靠 wrap 内部的 url match 判定，header 只是冗余标识
    })
    if (!res.ok) {
      consecutiveFailures++
      // 429 / 5xx：丢弃这批避免无限堆积
      if (res.status === 429 && consecutiveFailures < 3) {
        // 把 batch 塞回缓冲头部，等下个周期
        buffer.unshift(...batch)
      }
    } else {
      consecutiveFailures = 0
    }
  } catch {
    consecutiveFailures++
    // 网络挂了、CORS 等：直接丢，遥测自身决不能阻塞
  } finally {
    flushing = false
  }
}

function flushOnUnload(): void {
  if (buffer.length === 0) return
  try {
    const blob = new Blob([JSON.stringify({ events: buffer.splice(0) })], {
      type: 'application/json',
    })
    navigator.sendBeacon(appendAuthToken(ENDPOINT), blob)
  } catch {
    /* ignore */
  }
}

// ─── 下层方法引用（必须在 wrap*() 执行时延迟抓取，严禁模块顶层抓 window.fetch） ──
// 原因：ESM import 会提升到 main.tsx 顶层语句之前执行；若在模块顶层抓 window.fetch，
// 会抢在 installApiFetchInterceptor() 之前拿到裸 fetch，导致 wrapFetch() 覆盖掉
// 统一鉴权拦截器，开发态所有 API 请求丢 X-Lry-Token 全线 401。

let _origFetch: typeof window.fetch | null = null
let _origConsoleError: typeof console.error | null = null
let _origConsoleWarn: typeof console.warn | null = null
let _origXhrOpen: typeof XMLHttpRequest.prototype.open | null = null
let _origXhrSend: typeof XMLHttpRequest.prototype.send | null = null
let _onGlobalError: ((ev: ErrorEvent) => void) | null = null
let _onGlobalRejection: ((ev: PromiseRejectionEvent) => void) | null = null
let _onSecurityPolicyViolation: ((ev: SecurityPolicyViolationEvent) => void) | null = null

// ─── console wrap ──────────────────────────────────────────────────────────

function wrapConsole(): void {
  const origError = console.error.bind(console)
  const origWarn = console.warn.bind(console)
  _origConsoleError = origError
  _origConsoleWarn = origWarn
  console.error = function (...args: unknown[]) {
    try {
      record({
        type: 'console',
        level: 'ERROR',
        ts: Date.now(),
        msg: truncate(args.map(safeStringify).join(' '), MAX_MSG_CHARS),
        page: nowPage(),
      })
    } catch {
      /* never throw from telemetry */
    }
    origError(...args)
  }
  console.warn = function (...args: unknown[]) {
    try {
      record({
        type: 'console',
        level: 'WARN',
        ts: Date.now(),
        msg: truncate(args.map(safeStringify).join(' '), MAX_MSG_CHARS),
        page: nowPage(),
      })
    } catch {
      /* never throw from telemetry */
    }
    origWarn(...args)
  }
}

// ─── fetch wrap ────────────────────────────────────────────────────────────

function wrapFetch(): void {
  if (typeof window.fetch !== 'function') return
  const currentFetch = window.fetch as typeof window.fetch & { __lryTelemetryWrapped?: boolean }
  if (currentFetch.__lryTelemetryWrapped) return
  const downstreamFetch = currentFetch.bind(window)
  _origFetch = downstreamFetch

  const wrappedFetch = async function (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    // 反馈环与噪音防护：跳过自身上报端点及 Tauri 内部 ipc.localhost 窗口调用
    if (
      url.includes('/debug/frontend_events') ||
      url.startsWith('http://ipc.localhost/') ||
      url.startsWith('ipc://')
    ) {
      return downstreamFetch(input, init)
    }
    const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')) || 'GET'
    const start = performance.now()
    try {
      const res = await downstreamFetch(input, init)
      const dur = Math.round(performance.now() - start)
      // 只记录异常（>=400）或慢请求（>=3000ms），彻底杜绝正常 200 OK 轮询灌爆 50MB 日志
      if (res.status >= 400 || dur >= 3000) {
        const lvl: TelemetryEvent['level'] = res.status >= 500 ? 'ERROR' : 'WARN'
        try {
          record({
            type: 'network',
            level: lvl,
            ts: Date.now(),
            method: method.toUpperCase(),
            url: truncate(redactUrlToken(url), 1500),
            status: res.status,
            duration_ms: dur,
            page: nowPage(),
          })
        } catch {
          /* ignore */
        }
      }
      return res
    } catch (err) {
      const dur = Math.round(performance.now() - start)
      try {
        record({
          type: 'network',
          level: 'ERROR',
          ts: Date.now(),
          method: method.toUpperCase(),
          url: truncate(redactUrlToken(url), 1500),
          status: 0,
          duration_ms: dur,
          msg: truncate(safeStringify(err), MAX_MSG_CHARS),
          page: nowPage(),
        })
      } catch {
        /* ignore */
      }
      throw err
    }
  } as typeof window.fetch & { __lryTelemetryWrapped?: boolean }
  wrappedFetch.__lryTelemetryWrapped = true
  window.fetch = wrappedFetch
}

// ─── XHR wrap ──────────────────────────────────────────────────────────────

interface _XhrMeta {
  method: string
  url: string
  start: number
}

function wrapXHR(): void {
  const origOpen = XMLHttpRequest.prototype.open
  const origSend = XMLHttpRequest.prototype.send
  _origXhrOpen = origOpen
  _origXhrSend = origSend
  // 把 method/url 缓在实例上
  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest & { __lryMeta?: _XhrMeta },
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ): void {
    try {
      this.__lryMeta = {
        method: (method || 'GET').toUpperCase(),
        url: typeof url === 'string' ? url : url.toString(),
        start: 0,
      }
    } catch {
      /* ignore */
    }
    // @ts-expect-error variadic forwarding
    return origOpen.call(this, method, url, ...rest)
  } as typeof XMLHttpRequest.prototype.open

  XMLHttpRequest.prototype.send = function (
    this: XMLHttpRequest & { __lryMeta?: _XhrMeta },
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const meta = this.__lryMeta
    if (meta) {
      meta.start = performance.now()
      // 反馈环：自家上报走 fetch 不走 XHR，但留个保险
      if (
        !meta.url.includes('/debug/frontend_events') &&
        !meta.url.startsWith('http://ipc.localhost/') &&
        !meta.url.startsWith('ipc://')
      ) {
        const onDone = () => {
          try {
            const dur = Math.round(performance.now() - meta.start)
            const status = this.status || 0
            if (status >= 400 || status === 0 || dur >= 3000) {
              const lvl: TelemetryEvent['level'] =
                status >= 500 || status === 0 ? 'ERROR' : 'WARN'
              record({
                type: 'network',
                level: lvl,
                ts: Date.now(),
                method: meta.method,
                url: truncate(redactUrlToken(meta.url), 1500),
                status,
                duration_ms: dur,
                source: 'xhr',
                page: nowPage(),
              })
            }
          } catch {
            /* ignore */
          }
        }
        this.addEventListener('loadend', onDone, { once: true })
      }
    }
    return origSend.call(this, body as XMLHttpRequestBodyInit | null)
  } as typeof XMLHttpRequest.prototype.send
}

// ─── 全局 error / unhandledrejection / securitypolicyviolation ──────────────

function wrapGlobalErrors(): void {
  _onGlobalError = (ev: ErrorEvent) => {
    try {
      record({
        type: 'error',
        level: 'ERROR',
        ts: Date.now(),
        msg: truncate(ev.message || safeStringify(ev.error), MAX_MSG_CHARS),
        stack: truncate(ev.error?.stack, MAX_STACK_CHARS),
        source: ev.filename,
        lineno: ev.lineno,
        colno: ev.colno,
        name: ev.error?.name,
        page: nowPage(),
      })
    } catch {
      /* ignore */
    }
  }
  window.addEventListener('error', _onGlobalError)

  _onGlobalRejection = (ev: PromiseRejectionEvent) => {
    try {
      const reason = ev.reason
      record({
        type: 'unhandledrejection',
        level: 'ERROR',
        ts: Date.now(),
        msg: truncate(safeStringify(reason), MAX_MSG_CHARS),
        stack: truncate(reason instanceof Error ? reason.stack : undefined, MAX_STACK_CHARS),
        name: reason instanceof Error ? reason.name : undefined,
        page: nowPage(),
      })
    } catch {
      /* ignore */
    }
  }
  window.addEventListener('unhandledrejection', _onGlobalRejection)

  _onSecurityPolicyViolation = (ev: SecurityPolicyViolationEvent) => {
    try {
      const directive = ev.effectiveDirective || ev.violatedDirective || 'unknown'
      const blocked = redactUrlToken(ev.blockedURI || 'inline')
      const disposition = ev.disposition || 'enforce'
      const sample = ev.sample ? ` (${ev.sample})` : ''
      record({
        type: 'error',
        level: 'ERROR',
        ts: Date.now(),
        name: 'SecurityPolicyViolation',
        msg: truncate(`[CSP ${disposition}] ${directive} blocked ${blocked}${sample}`, MAX_MSG_CHARS),
        url: truncate(blocked, 1500),
        source: ev.sourceFile ? truncate(redactUrlToken(ev.sourceFile), 1000) : undefined,
        lineno: ev.lineNumber || undefined,
        colno: ev.columnNumber || undefined,
        page: nowPage(),
      })
    } catch {
      /* ignore */
    }
  }
  window.addEventListener('securitypolicyviolation', _onSecurityPolicyViolation)
}

// ─── 入口 ──────────────────────────────────────────────────────────────────

/**
 * 启动遥测。idempotent，重复调用安全。
 * 走 boot 加载（main.tsx 顶部），不需要等后端 ready。
 */
export function initDevTelemetry(): void {
  if (initialized) return
  if (typeof window === 'undefined') return
  if (isOptOut()) return
  initialized = true

  try {
    wrapConsole()
    wrapFetch()
    wrapXHR()
    wrapGlobalErrors()
    window.addEventListener('beforeunload', flushOnUnload)
    // 暴露一个手动 flush 给 console，方便排查
    ;(window as unknown as { __lryFlush?: () => Promise<void> }).__lryFlush = flushNow
  } catch {
    // boot 阶段错都吃，永远不要让 telemetry 阻塞 React mount
  }
}

/** 测试用：清空缓冲 + 还原包装引用 + 重置标记。生产代码不要调。 */
export function _resetTelemetryForTest(): void {
  buffer = []
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  flushing = false
  consecutiveFailures = 0
  initialized = false
  if (_origFetch) {
    window.fetch = _origFetch
    _origFetch = null
  }
  if (_origConsoleError) {
    console.error = _origConsoleError
    _origConsoleError = null
  }
  if (_origConsoleWarn) {
    console.warn = _origConsoleWarn
    _origConsoleWarn = null
  }
  if (_origXhrOpen) {
    XMLHttpRequest.prototype.open = _origXhrOpen
    _origXhrOpen = null
  }
  if (_origXhrSend) {
    XMLHttpRequest.prototype.send = _origXhrSend
    _origXhrSend = null
  }
  if (_onGlobalError) {
    window.removeEventListener('error', _onGlobalError)
    _onGlobalError = null
  }
  if (_onGlobalRejection) {
    window.removeEventListener('unhandledrejection', _onGlobalRejection)
    _onGlobalRejection = null
  }
  if (_onSecurityPolicyViolation) {
    window.removeEventListener('securitypolicyviolation', _onSecurityPolicyViolation)
    _onSecurityPolicyViolation = null
  }
  window.removeEventListener('beforeunload', flushOnUnload)
}
