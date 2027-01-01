import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { patchViteClientForSleepSafeHmr } from '../../scripts/sleepSafeHmr'

const invokeMock = vi.fn()

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

describe('initApiAuth IPC timeout protection', () => {
  const originalTauriInternals = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__

  beforeEach(() => {
    invokeMock.mockReset()
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    if (originalTauriInternals === undefined) {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    } else {
      ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = originalTauriInternals
    }
    const mod = await import('./base')
    mod._resetApiAuthForTest()
  })

  it('Tauri IPC 挂起永不返回时应在超时后安全放行，不永久卡死启动幕', async () => {
    vi.useFakeTimers()
    vi.stubEnv('DEV', false)
    vi.stubEnv('VITE_API_TOKEN', '')
    vi.stubEnv('VITE_API_BASE', '')
    invokeMock.mockImplementation(() => new Promise(() => {}))

    vi.resetModules()
    const { initApiAuth, _resetApiAuthForTest } = await import('./base')
    _resetApiAuthForTest()

    const pending = initApiAuth({ ipcTimeoutMs: 120 })
    // 最多 2 次尝试 × 120ms，推进 300ms 必然 resolve
    await vi.advanceTimersByTimeAsync(300)
    await expect(pending).resolves.toBeNull()
    expect(invokeMock).toHaveBeenCalled()
  })

  it('Tauri IPC 正常返回时可同步拿到会话令牌与动态端口', async () => {
    vi.stubEnv('DEV', false)
    vi.stubEnv('VITE_API_TOKEN', '')
    vi.stubEnv('VITE_API_BASE', '')
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_api_token') return 'prod-secret-token'
      if (cmd === 'get_api_base') return 'http://127.0.0.1:8123/'
      return null
    })

    vi.resetModules()
    const { initApiAuth, getEffectiveApiBase, _resetApiAuthForTest } = await import('./base')
    _resetApiAuthForTest()

    const token = await initApiAuth({ ipcTimeoutMs: 200 })
    expect(token).toBe('prod-secret-token')
    expect(getEffectiveApiBase()).toBe('http://127.0.0.1:8123')
  })

  it('DEV 模式已通过环境变量注入令牌与端口时直接放行，不阻塞等待 Tauri IPC', async () => {
    vi.stubEnv('DEV', true)
    vi.stubEnv('VITE_API_TOKEN', 'dev-env-token-abc')
    vi.stubEnv('VITE_API_BASE', 'http://127.0.0.1:8002')
    invokeMock.mockImplementation(() => new Promise(() => {}))

    vi.resetModules()
    const { initApiAuth, _resetApiAuthForTest } = await import('./base')
    _resetApiAuthForTest()

    const token = await initApiAuth({ ipcTimeoutMs: 5000 })
    expect(token).toBe('dev-env-token-abc')
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('patchViteClientForSleepSafeHmr', () => {
  it('将断线无脑 location.reload() 替换为 bootId 核对后的同进程静默重连', () => {
    const sampleClient = `
    if (hasDocument) {
      console.log(\`[vite] server connection lost. Polling for restart...\`);
      await waitForSuccessfulPing(protocol, hostAndPath);
      location.reload();
    }
    case "connected":
      setInterval(() => {
        if (socket.readyState === socket.OPEN) {
          socket.send('{"type":"ping"}');
        }
      }, __HMR_TIMEOUT__);
    `
    const patched = patchViteClientForSleepSafeHmr(sampleClient, 'boot-uuid-123')
    expect(patched).toContain('/__lry_vite_boot_id')
    expect(patched).toContain('"boot-uuid-123"')
    expect(patched).toContain('socket = setupWebSocket(protocol, hostAndPath);')
    expect(patched).toContain('location.reload();')
    expect(patched).toContain('__lryVitePingTimer')
  })
})

describe('installApiFetchInterceptor Accept-Language propagation', () => {
  const originalFetch = window.fetch

  afterEach(async () => {
    window.fetch = originalFetch
    const i18n = await import('../i18n')
    i18n._resetI18nForTest('zh-CN')
  })

  it('injects active locale into Accept-Language for API_BASE requests without overriding explicit headers', async () => {
    vi.resetModules()
    const capturedHeaders: Headers[] = []
    window.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders.push(new Headers(init?.headers))
      return new Response('{}', { status: 200 })
    }) as typeof window.fetch

    const { API_BASE, installApiFetchInterceptor } = await import('./base')
    const { setLocalePreference } = await import('../i18n')

    installApiFetchInterceptor()
    setLocalePreference('en-US')

    await window.fetch(`${API_BASE}/health`)
    await window.fetch(`${API_BASE}/health`, { headers: { 'Accept-Language': 'fr-FR' } })

    expect(capturedHeaders[0].get('Accept-Language')).toBe('en-US')
    expect(capturedHeaders[1].get('Accept-Language')).toBe('fr-FR')
  })
})
