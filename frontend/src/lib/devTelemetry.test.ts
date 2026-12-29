import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_BASE, installApiFetchInterceptor, setApiToken } from '../api/base'
import { _resetTelemetryForTest, initDevTelemetry } from './devTelemetry'

describe('devTelemetry + installApiFetchInterceptor ordering', () => {
  const originalFetch = window.fetch

  beforeEach(() => {
    _resetTelemetryForTest()
    setApiToken(null)
  })

  afterEach(() => {
    _resetTelemetryForTest()
    setApiToken(null)
    window.fetch = originalFetch
  })

  it('preserves X-Lry-Token injection when devTelemetry wraps window.fetch after auth interceptor', async () => {
    // 模拟真实 main.tsx 启动顺序：
    // 1) devTelemetry 模块已被 ESM import 提前加载（必须在 wrapFetch 时才延迟抓取 window.fetch）
    // 2) installApiFetchInterceptor() 包装原生 fetch
    // 3) initDevTelemetry() 再包装 window.fetch
    const capturedCalls: Array<{ url: string; headers: Headers }> = []
    const mockRawFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      capturedCalls.push({ url, headers })
      if (url.includes('/providers')) {
        return new Response(JSON.stringify({ providers: [] }), { status: 200 })
      }
      if (url.includes('/failing-endpoint')) {
        return new Response('err', { status: 500 })
      }
      return new Response('ok', { status: 200 })
    })

    window.fetch = mockRawFetch as typeof window.fetch
    setApiToken('dev-session-token-1234567890')

    // 注意：base.ts 模块级 _fetchInterceptorInstalled 可能是 true，用动态重导入拿到干净实例
    vi.resetModules()
    const freshBase = await import('../api/base')
    const freshTelemetry = await import('./devTelemetry')

    freshBase.setApiToken('dev-session-token-1234567890')
    freshBase.installApiFetchInterceptor()
    freshTelemetry.initDevTelemetry()

    const okRes = await window.fetch(`${freshBase.API_BASE}/providers`)
    expect(okRes.status).toBe(200)
    expect(capturedCalls[0]?.url).toBe(`${freshBase.API_BASE}/providers`)
    expect(capturedCalls[0]?.headers.get('X-Lry-Token')).toBe('dev-session-token-1234567890')

    // 触发一次 500 失败请求（含敏感 ?token= 查询参数），随后 flush 遥测
    const errRes = await window.fetch(`${freshBase.API_BASE}/failing-endpoint?token=secret_leak_test`)
    expect(errRes.status).toBe(500)

    const flushFn = (window as unknown as { __lryFlush?: () => Promise<void> }).__lryFlush
    expect(typeof flushFn).toBe('function')
    await flushFn!()

    // 验证遥测上报本身也携带 X-Lry-Token，且不会泄漏 URL 里的 token
    const telemetryCall = capturedCalls.find((c) => c.url.includes('/debug/frontend_events'))
    expect(telemetryCall).toBeDefined()
    expect(telemetryCall?.headers.get('X-Lry-Token')).toBe('dev-session-token-1234567890')

    const telemetryRawCall = mockRawFetch.mock.calls.find(([input]) =>
      String(input).includes('/debug/frontend_events'),
    )
    const bodyStr = String(telemetryRawCall?.[1]?.body ?? '')
    expect(bodyStr).not.toContain('secret_leak_test')
    expect(bodyStr).toContain('<REDACTED>')

    freshTelemetry._resetTelemetryForTest()
    freshBase.setApiToken(null)
  })

  it('installApiFetchInterceptor remains callable alongside exported API_BASE', () => {
    expect(API_BASE).toMatch(/^https?:\/\//)
    expect(typeof installApiFetchInterceptor).toBe('function')
  })

  it('records securitypolicyviolation events with token redaction and cleans up on reset', async () => {
    const postedBodies: string[] = []
    const mockRawFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      postedBodies.push(String(init?.body ?? ''))
      return new Response(JSON.stringify({ accepted: 1 }), { status: 200 })
    })
    window.fetch = mockRawFetch as typeof window.fetch

    initDevTelemetry()

    const cspEvent = new Event('securitypolicyviolation')
    Object.assign(cspEvent, {
      effectiveDirective: 'script-src-elem',
      violatedDirective: 'script-src',
      blockedURI: 'blob:http://tauri.localhost/abc?token=csp_secret_123',
      sourceFile: 'http://tauri.localhost/assets/index.js?token=src_secret_456',
      lineNumber: 42,
      columnNumber: 9,
      disposition: 'enforce',
      sample: 'eval()',
    })
    window.dispatchEvent(cspEvent)

    const flushFn = (window as unknown as { __lryFlush?: () => Promise<void> }).__lryFlush
    await flushFn!()

    expect(postedBodies).toHaveLength(1)
    const payload = JSON.parse(postedBodies[0]) as {
      events: Array<{
        type: string
        level: string
        name?: string
        msg?: string
        url?: string
        source?: string
        lineno?: number
        colno?: number
      }>
    }
    expect(payload.events).toHaveLength(1)
    const ev = payload.events[0]
    expect(ev.type).toBe('error')
    expect(ev.level).toBe('ERROR')
    expect(ev.name).toBe('SecurityPolicyViolation')
    expect(ev.msg).toContain('[CSP enforce] script-src-elem blocked')
    expect(ev.msg).toContain('<REDACTED>')
    expect(ev.msg).not.toContain('csp_secret_123')
    expect(ev.url).toContain('<REDACTED>')
    expect(ev.source).toContain('<REDACTED>')
    expect(ev.source).not.toContain('src_secret_456')
    expect(ev.lineno).toBe(42)
    expect(ev.colno).toBe(9)

    // 验证 reset 后注销监听，不再继续记录
    _resetTelemetryForTest()
    postedBodies.length = 0
    window.dispatchEvent(cspEvent)
    await flushFn!()
    expect(postedBodies).toHaveLength(0)
  })
})
