import { getCurrentLocale } from '../i18n'

/**
 * 后端 API base URL 单点入口。
 *
 * 三种部署形态各有不同的"前端 origin ↔ 后端位置"关系：
 *
 *   ┌───────────────────┬──────────────────┬─────────────────┬──────────┐
 *   │ 场景              │ 前端从哪加载     │ 后端 API 在哪   │ 是否同源 │
 *   ├───────────────────┼──────────────────┼─────────────────┼──────────┤
 *   │ vite dev          │ localhost:1420   │ 127.0.0.1:8002  │ 跨 origin│
 *   │ Tauri 桌面 app    │ tauri.localhost  │ 127.0.0.1:8001  │ 跨 origin│
 *   │ M8a 远程访问      │ <host>:8001      │ 同进程同端口    │ 同 origin│
 *   │ 未来反向代理      │ app.example.com  │ 反代后面同进程  │ 同 origin│
 *   └───────────────────┴──────────────────┴─────────────────┴──────────┘
 *
 * 判定：当前页面是否就是后端 serve 出来的（同 origin）？
 *   是 → 用 window.location.origin（M8a / 反代场景全覆盖）
 *   否 → VITE_API_BASE 优先；未设置时 fallback 到 127.0.0.1:8001（Tauri sidecar）
 *
 * 信号选择：用 hostname 黑名单（localhost / 127.0.0.1 / 0.0.0.0 / tauri.localhost）反向
 * 推断"是否跨 origin 场景"。比依赖 runtime kind 探测（async）更省事——base.ts 必须同步求值
 * （所有 api/* 模块在 import 时直接读 API_BASE）。
 *
 * 可被 VITE_API_BASE 环境变量强制覆盖（CI / 特殊部署用）。
 *
 * 以后想改成动态端口：
 *   1. Rust sidecar 用 port=0 + parse stdout 拿真实端口、暴露 get_api_base command
 *   2. 这里导出 async getApiBase()；所有调用方 await 它
 * 现阶段单机单实例 + 远程同源场景，固定端口已经够用。
 */

function computeApiBase(): string {
  // 1) 显式环境变量最高优先（CI / 用户自定义部署）
  const envBase = import.meta.env.VITE_API_BASE as string | undefined
  if (envBase) return envBase

  // 2) 同源后端判定
  //    需要 window 存在（SSR 安全）+ protocol 是 http(s)（排除 tauri: / vscode-webview: / file:）
  if (
    typeof window !== 'undefined' &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:')
  ) {
    const host = window.location.hostname.toLowerCase()
    // hostname 是本地名 → 跨 origin（vite dev / Tauri webview），走 fallback
    // hostname 不是本地名 → 同 origin（M8a 远程 / 反代），用 location.origin
    const isLocalHostname =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === 'tauri.localhost'
    if (!isLocalHostname) {
      return window.location.origin
    }
  }

  // 3) 默认：Tauri sidecar / VSCode webview 打 127.0.0.1:8001。
  //    vite dev 由启动.bat 显式注入 VITE_API_BASE=http://127.0.0.1:8002。
  return 'http://127.0.0.1:8001'
}

export const API_BASE: string = computeApiBase()

/** 提取 hostname:port 前缀（不含 http scheme），用于 UI 文案展示 */
export const API_HOST_PORT = API_BASE.replace(/^https?:\/\//, '')

// ── 本地 / 远程会话令牌管理、动态端口映射与统一 fetch 鉴权注入 ────────────
const API_TOKEN_STORAGE_KEY = 'lry_api_token_v1'
let _apiToken: string | null = null
let _runtimeApiBase: string | null = null
let _authInitPromise: Promise<string | null> | null = null
let _fetchInterceptorInstalled = false

export function getEffectiveApiBase(): string {
  return _runtimeApiBase || API_BASE
}

/** 将静态 API_BASE 前缀（含 http/ws 协议）无缝重写为运行时动态分配的后端地址。 */
export function resolveApiUrl(url: string): string {
  if (!url || !_runtimeApiBase || _runtimeApiBase === API_BASE) return url
  if (url.startsWith(API_BASE)) {
    const next = url.charAt(API_BASE.length)
    if (next === '' || next === '/' || next === '?' || next === '#') {
      return _runtimeApiBase + url.slice(API_BASE.length)
    }
  }
  const wsStatic = API_BASE.replace(/^http/, 'ws')
  const wsRuntime = _runtimeApiBase.replace(/^http/, 'ws')
  if (url.startsWith(wsStatic)) {
    const next = url.charAt(wsStatic.length)
    if (next === '' || next === '/' || next === '?' || next === '#') {
      return wsRuntime + url.slice(wsStatic.length)
    }
  }
  return url
}

function readStoredToken(): string | null {
  try {
    const raw =
      (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(API_TOKEN_STORAGE_KEY)) ||
      (typeof localStorage !== 'undefined' && localStorage.getItem(API_TOKEN_STORAGE_KEY)) ||
      ''
    const trimmed = raw.trim()
    return trimmed || null
  } catch {
    return null
  }
}

export function getApiToken(): string | null {
  if (_apiToken) return _apiToken
  const envToken = (import.meta.env.VITE_API_TOKEN as string | undefined)?.trim()
  if (envToken) {
    _apiToken = envToken
    return _apiToken
  }
  const stored = readStoredToken()
  if (stored) {
    _apiToken = stored
    return _apiToken
  }
  return null
}

export function setApiToken(token: string | null, persist = false): void {
  const cleaned = token?.trim() || null
  _apiToken = cleaned
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (cleaned) sessionStorage.setItem(API_TOKEN_STORAGE_KEY, cleaned)
      else sessionStorage.removeItem(API_TOKEN_STORAGE_KEY)
    }
    if (typeof localStorage !== 'undefined') {
      if (cleaned && persist) localStorage.setItem(API_TOKEN_STORAGE_KEY, cleaned)
      else localStorage.removeItem(API_TOKEN_STORAGE_KEY)
    }
  } catch {
    // ignore storage errors
  }
}

const TAURI_IPC_AUTH_TIMEOUT_MS = 3000

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs)
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

/**
 * 启动期一次性解析后端访问令牌：
 * 1) Tauri 桌面端：通过原生 IPC `get_api_token` 获取由 Rust 进程生成并注入后端的随机令牌
 *    （带超时与重试保护，避免休眠/重载瞬间 IPC 挂起导致启动幕永久停在 16%）
 * 2) 开发模式：启动脚本已同步注入 `VITE_API_TOKEN` 与 `VITE_API_BASE` 时直接放行，不阻塞首屏
 * 3) 远程浏览器模式：读取已保存的访问令牌（或走登录门禁验证后写入）
 */
export function initApiAuth(options?: { ipcTimeoutMs?: number }): Promise<string | null> {
  if (_authInitPromise) return _authInitPromise
  const timeoutMs = options?.ipcTimeoutMs ?? TAURI_IPC_AUTH_TIMEOUT_MS
  _authInitPromise = (async () => {
    const existing = getApiToken()
    const inTauri =
      typeof window !== 'undefined' &&
      ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
    const hasDevInjectedConfig =
      Boolean(import.meta.env.DEV) &&
      Boolean((import.meta.env.VITE_API_TOKEN as string | undefined)?.trim()) &&
      Boolean((import.meta.env.VITE_API_BASE as string | undefined)?.trim())
    if (inTauri && !hasDevInjectedConfig) {
      const fetchFromTauriIpc = async (): Promise<{ tok: string | null; dynBase: string | null }> => {
        try {
          const { invoke } = await import('@tauri-apps/api/core')
          const [tok, dynBase] = await Promise.all([
            invoke<string | null>('get_api_token').catch(() => null),
            invoke<string | null>('get_api_base').catch(() => null),
          ])
          return { tok, dynBase }
        } catch {
          return { tok: null, dynBase: null }
        }
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        const { tok, dynBase } = await withTimeout(
          fetchFromTauriIpc(),
          timeoutMs,
          { tok: null, dynBase: null },
        )
        if (dynBase && dynBase.trim()) {
          _runtimeApiBase = dynBase.trim().replace(/\/+$/, '')
        }
        if (tok && tok.trim()) {
          _apiToken = tok.trim()
          return _apiToken
        }
        if (existing) break
      }
    }
    return existing
  })()
  return _authInitPromise
}

/** 测试辅助：重置启动鉴权缓存。生产代码不要调用。 */
export function _resetApiAuthForTest(): void {
  _authInitPromise = null
  _runtimeApiBase = null
  _apiToken = null
}

/** 为 WebSocket / EventSource / <img>/<audio>/<video> 等无法自定义 Header 的直连 URL 映射动态端口并附加鉴权令牌。 */
export function appendAuthToken(url: string): string {
  const resolved = resolveApiUrl(url)
  const tok = getApiToken()
  if (!tok || !resolved) return resolved
  if (/(?:[?&])token=/.test(resolved)) return resolved
  const sep = resolved.includes('?') ? '&' : '?'
  return `${resolved}${sep}token=${encodeURIComponent(tok)}`
}

function isTargetApiUrl(rawUrl: string): boolean {
  if (!rawUrl) return false
  if (rawUrl.startsWith(API_BASE)) {
    const next = rawUrl.charAt(API_BASE.length)
    return next === '' || next === '/' || next === '?' || next === '#'
  }
  if (typeof window !== 'undefined' && API_BASE === window.location.origin) {
    return rawUrl.startsWith('/') && !rawUrl.startsWith('//')
  }
  return false
}

/**
 * 一次性包裹 window.fetch：仅当请求发往 API_BASE 时，
 * 自动注入 `X-Lry-Token`（持有会话令牌时）与 `Accept-Language` 请求头，零入侵覆盖全部 API 调用点。
 */
export function installApiFetchInterceptor(): void {
  if (_fetchInterceptorInstalled || typeof window === 'undefined' || typeof window.fetch !== 'function') {
    return
  }
  _fetchInterceptorInstalled = true
  const nativeFetch = window.fetch.bind(window)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const tok = getApiToken()
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    const target = isTargetApiUrl(rawUrl)
    if (!target) {
      return nativeFetch(input, init)
    }

    const rewrittenUrl = resolveApiUrl(rawUrl)
    const needsRewrite = rewrittenUrl !== rawUrl

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    )
    if (tok && !headers.has('X-Lry-Token') && !headers.has('Authorization')) {
      headers.set('X-Lry-Token', tok)
    }
    if (!headers.has('Accept-Language')) {
      headers.set('Accept-Language', getCurrentLocale())
    }
    if (input instanceof Request) {
      return nativeFetch(new Request(needsRewrite ? rewrittenUrl : input, { ...init, headers }))
    }
    return nativeFetch(needsRewrite ? rewrittenUrl : input, { ...init, headers })
  }
}

/**
 * 等后端 /health 就绪再返回。轮询 200ms 一次。
 *
 * 背景：Tauri 打包后 sidecar 要解压 + 启 uvicorn，大约 1~3s 才能接请求。
 * 前端 mount 瞬间直接 fetch 会 404/失败；更糟的是 <img> 的 404 会被浏览器负缓存，
 * 即使后端之后 ready 了也不会重试 → 头像留在 emoji，要 F5 才恢复。
 *
 * 结果 Promise 缓存，多处调用共享一次轮询。
 *
 * 注意：不要把这里改成"监听 Tauri backend-ready 事件 + poll race"——看起来能省 200ms
 * 的 poll 间隔，实际代价是 dev 下多一次 vite "new dependencies optimized, reloading"
 * 全栏重启（几秒），毫不划算。保持纯 poll，dev/prod 一套代码。
 */
let _backendReady: Promise<boolean> | null = null

export function waitForBackend(timeoutMs = 45000): Promise<boolean> {
  if (_backendReady) return _backendReady
  _backendReady = (async () => {
    const deadline = Date.now() + timeoutMs
    let attempt = 0
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${API_BASE}/health`)
        if (res.ok) return true
      } catch {
        /* 后端还没起，继续轮询 */
      }
      // 前 1 秒内 60ms 密探降低就绪尾延迟，随后平滑退避到 120ms / 200ms
      const delayMs = attempt < 15 ? 60 : attempt < 30 ? 120 : 200
      attempt += 1
      await new Promise((r) => setTimeout(r, delayMs))
    }
    _backendReady = null
    return false
  })()
  return _backendReady
}
