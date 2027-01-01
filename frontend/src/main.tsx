import React, { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import type { WorkshopMode } from './components/CharacterWorkshop'
import { API_BASE, initApiAuth, installApiFetchInterceptor, setApiToken } from './api/base'

// 必须在任何模块发出 fetch 之前安装统一鉴权注入器
installApiFetchInterceptor()

const CharacterWorkshop = lazy(() => import('./components/CharacterWorkshop'))
const MemoryPanel = lazy(() => import('./components/MemoryPanel'))
// 字体策略（2026-12 启动提速）：index.css 的 --font-sans / --font-mono 已优先命中
// Windows / macOS / iOS / Android 系统原生字体（Segoe UI + 微软雅黑 + Consolas / PingFang）。
// 此前顶层同步 import 三个 @fontsource-variable/* 会把 114 条、114.7KB 的 @font-face 塞进
// 首屏阻塞式 index.css。现改为仅在缺少系统 CJK 字体的非主流精简环境（如精简 Linux 容器）下，
// 于浏览器空闲期按需异步加载兜底字体，彻底移出首屏渲染关键路径。
function maybeLoadFallbackFonts() {
  if (typeof navigator === 'undefined') return
  const ua = navigator.userAgent || ''
  const hasNativeFonts = /Windows|Macintosh|Mac OS X|iPhone|iPad|Android/i.test(ua)
  if (hasNativeFonts) return
  const load = () => {
    void import('@fontsource-variable/inter')
    void import('@fontsource-variable/noto-sans-sc')
    void import('@fontsource-variable/jetbrains-mono')
  }
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    window.requestIdleCallback(load, { timeout: 2500 })
  } else {
    setTimeout(load, 800)
  }
}
maybeLoadFallbackFonts()
import './index.css'
import './styles/typewriter.css'
import { initDevTelemetry } from './lib/devTelemetry'
import { installExternalLinkInterceptor } from './lib/externalLinks'
import { installSmartScrollbar } from './lib/smartScrollbar'
import { registerPWA } from './remote/pwa'
import { initTheme } from './theme'
import { initDisplayPrefs } from './displayPrefs'
import { initI18n, t, useI18n } from './i18n'
import { Agent, ensureDefaultAgent } from './api/chat'

// 路径 A：仅在开发环境或显式开启时启用前端遥测，避免生产包捕获全部 200 OK 轮询造成 50MB+ 磁盘风暴。
// 手动开启（生产排查）：localStorage.setItem('LIURUYAN_ENABLE_TELEMETRY', '1') + 刷新。
// 手动关闭（开发环境）：localStorage.setItem('LIURUYAN_DISABLE_TELEMETRY', '1') + 刷新。
const _telemetryAllowed =
  import.meta.env.DEV ||
  (typeof localStorage !== 'undefined' && localStorage.getItem('LIURUYAN_ENABLE_TELEMETRY') === '1')
if (_telemetryAllowed) {
  initDevTelemetry()
}

// 2026-05-18：拦截所有外部链接 click，避免 Tauri/VSCode webview 单 frame 直接导航
// 把柳如烟整个界面替换掉。chatMarkdown 的 target=_blank 在某些 webview 里被吞 → 没反应，
// 这里统一改走 window.open / Tauri shell.open。
installExternalLinkInterceptor()

// 全局智能悬浮滚动条：所有可滚容器统一获得「滚动/靠近边缘即显、静置 950ms 平滑淡隐」体验
installSmartScrollbar()

// 主题、显示偏好与界面语言：在 React 首次挂载前一次性初始化，并注册快捷键与多窗口同步
initTheme()
initDisplayPrefs()
initI18n()

// M8a：PWA Service Worker 注册。
// 仅在普通浏览器（runtime.kind === 'web'）注册；Tauri 桌面壳 / VSCode webview 自动跳过。
// 让用户在手机 Safari/Chrome 把柳如烟"添加到主屏"后接近原生 app 体验。
// 设计文档：docs/REMOTE_SPEC.md ；隔离契约：远程安全隔离规范
void registerPWA()

type StandaloneMemoryTab = 'user' | 'sessions' | 'projects' | 'peers' | 'reflections' | 'hub'
const VALID_MEMORY_TABS = new Set<StandaloneMemoryTab>(['user', 'sessions', 'projects', 'peers', 'reflections', 'hub'])

function StandaloneMemoryBrowser({
  agentId,
  sessionId,
  initialTab,
  onClose,
}: {
  agentId?: string
  sessionId?: string
  initialTab?: StandaloneMemoryTab
  onClose: () => void
}) {
  const [agents, setAgents] = useState<Agent[]>([])
  const [activeAgentId, setActiveAgentId] = useState<string | undefined>(agentId)
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(sessionId)
  const [activeTab, setActiveTab] = useState<StandaloneMemoryTab | undefined>(initialTab)
  const [tabNonce, setTabNonce] = useState(0)

  useEffect(() => {
    let cancelled = false
    ensureDefaultAgent()
      .then((nextAgents) => {
        if (!cancelled) setAgents(nextAgents)
      })
      .catch(() => {
        if (!cancelled) setAgents([])
      })
    return () => { cancelled = true }
  }, [])

  // 当主窗口或工坊再次请求打开特定角色/页签时，复用已打开窗口实时切换
  useEffect(() => {
    const inTauri = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
    if (!inTauri) return
    let unlisten: (() => void) | undefined
    void import('@tauri-apps/api/event')
      .then(({ listen }) => listen<{
        agentId?: string
        sessionId?: string
        tab?: StandaloneMemoryTab
      }>('liuruyan://memory-navigate', (event) => {
        const p = event.payload || {}
        if (p.agentId) setActiveAgentId(p.agentId)
        if (p.sessionId !== undefined) setActiveSessionId(p.sessionId)
        if (p.tab && VALID_MEMORY_TABS.has(p.tab)) {
          setActiveTab(p.tab)
          setTabNonce((n) => n + 1)
        }
      }))
      .then((fn) => { unlisten = fn })
      .catch(() => {})
    return () => { unlisten?.() }
  }, [])

  return (
    <Suspense fallback={null}>
      <MemoryPanel
        onClose={onClose}
        agentId={activeAgentId}
        agents={agents}
        currentSessionId={activeSessionId}
        initialTab={activeTab}
        initialTabNonce={tabNonce}
        standalone
      />
    </Suspense>
  )
}

class AppErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // 若首屏渲染阶段崩溃，先撤掉 z-index:9999 的内联启动幕，避免遮挡错误恢复界面
    window.__LRY_SPLASH__?.dismiss()
    window.__LRY_BOOT_DONE__?.()
    console.error('[AppErrorBoundary] Runtime render error:', error, info)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: 'var(--bg-color, #0d1117)',
          color: 'var(--text-color, #e6edf3)',
          fontFamily: 'var(--font-sans, system-ui, sans-serif)',
        }}
      >
        <div
          style={{
            maxWidth: 520,
            width: '100%',
            padding: 24,
            borderRadius: 12,
            border: '1px solid var(--border-color, #30363d)',
            background: 'var(--bg-secondary, #161b22)',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>{t('workshop.errorBoundary.title')}</h2>
          <p style={{ margin: '0 0 12px', fontSize: 13, opacity: 0.8 }}>
            {t('workshop.errorBoundary.desc')}
          </p>
          <pre
            style={{
              margin: '0 0 16px',
              padding: 10,
              borderRadius: 8,
              background: 'rgba(0,0,0,0.2)',
              fontSize: 12,
              overflow: 'auto',
              maxHeight: 160,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {this.state.error.message || String(this.state.error)}
          </pre>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              style={{
                padding: '7px 14px',
                borderRadius: 8,
                border: '1px solid var(--border-color, #30363d)',
                background: 'transparent',
                color: 'inherit',
                cursor: 'pointer',
              }}
            >
              {t('workshop.errorBoundary.tryRecover')}
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '7px 14px',
                borderRadius: 8,
                border: 'none',
                background: 'var(--primary-color, #c4a77d)',
                color: '#111',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {t('workshop.errorBoundary.reload')}
            </button>
          </div>
        </div>
      </div>
    )
  }
}

function RemoteAuthGate({ onUnlocked }: { onUnlocked: () => void }) {
  const { t: tr } = useI18n()
  const [tokenInput, setTokenInput] = useState('')
  const [remember, setRemember] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [errMsg, setErrMsg] = useState('')

  useEffect(() => {
    window.__LRY_SPLASH__?.dismiss()
    window.__LRY_BOOT_DONE__?.()
  }, [])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = tokenInput.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setErrMsg('')
    try {
      const res = await fetch(`${API_BASE}/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: trimmed }),
        credentials: 'same-origin',
      })
      if (!res.ok) {
        setErrMsg(tr('workshop.authGate.invalidToken'))
        return
      }
      setApiToken(trimmed, remember)
      onUnlocked()
    } catch {
      setErrMsg(tr('workshop.authGate.connectFailed'))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: 'var(--bg-color, #0d1117)',
        color: 'var(--text-color, #e6edf3)',
        fontFamily: 'var(--font-sans, system-ui, sans-serif)',
      }}
    >
      <form
        onSubmit={handleSubmit}
        style={{
          maxWidth: 420,
          width: '100%',
          padding: 24,
          borderRadius: 14,
          border: '1px solid var(--border-color, #30363d)',
          background: 'var(--bg-secondary, #161b22)',
        }}
      >
        <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>{tr('workshop.authGate.title')}</h2>
        <p style={{ margin: '0 0 16px', fontSize: 13, color: 'var(--text-secondary, #8b949e)' }}>
          {tr('workshop.authGate.desc')}
        </p>
        <input
          type="password"
          value={tokenInput}
          onChange={(e) => setTokenInput(e.target.value)}
          placeholder={tr('workshop.authGate.placeholder')}
          autoComplete="current-password"
          style={{
            width: '100%',
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--border-color, #30363d)',
            background: 'var(--input-bg, #0d1117)',
            color: 'inherit',
            fontSize: 14,
            marginBottom: 12,
          }}
        />
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, marginBottom: 14 }}>
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          {tr('workshop.authGate.remember')}
        </label>
        {errMsg && (
          <div style={{ color: 'var(--accent-red, #f85149)', fontSize: 12.5, marginBottom: 12 }}>
            {errMsg}
          </div>
        )}
        <button
          type="submit"
          disabled={submitting || !tokenInput.trim()}
          style={{
            width: '100%',
            padding: '10px 14px',
            borderRadius: 8,
            border: 'none',
            background: 'var(--primary-color, #c4a77d)',
            color: '#111',
            fontWeight: 600,
            cursor: submitting ? 'wait' : 'pointer',
          }}
        >
          {submitting ? tr('workshop.authGate.verifying') : tr('workshop.authGate.submit')}
        </button>
      </form>
    </div>
  )
}

function Root() {
  const [authState, setAuthState] = useState<'loading' | 'ready' | 'locked'>('loading')

  useEffect(() => {
    // React 首屏挂载成功后立刻解除 index.html 的启动期毁屏错误拦截器
    window.__LRY_BOOT_DONE__?.()
  }, [])

  useEffect(() => {
    let active = true
    async function bootstrapAuth() {
      const tok = await initApiAuth()
      if (!active) return
      const inTauri =
        typeof window !== 'undefined' &&
        ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
      if (inTauri) {
        // 桌面端已通过 Rust IPC 同步拿到随进程生成的会话令牌，无需额外网络门禁探测
        setAuthState('ready')
        return
      }
      // 浏览器 / 远程访问场景：探测后端是否要求远程访问令牌
      try {
        const res = await fetch(`${API_BASE}/auth/status`, {
          credentials: 'same-origin',
          signal: AbortSignal.timeout(4000),
        })
        if (active && res.ok) {
          const data = (await res.json()) as { auth_required?: boolean; authenticated?: boolean }
          if (data.auth_required && !data.authenticated) {
            if (tok) setApiToken(null)
            setAuthState('locked')
            return
          }
        }
      } catch {
        // 后端启动中 / 未开启鉴权：交由 App 内部 waitForBackend 正常接管
      }
      if (active) setAuthState('ready')
    }
    void bootstrapAuth()
    return () => {
      active = false
    }
  }, [])

  if (authState === 'loading') {
    return null
  }
  if (authState === 'locked') {
    return <RemoteAuthGate onUnlocked={() => setAuthState('ready')} />
  }

  const hash = typeof window !== 'undefined' ? window.location.hash : ''
  const isWorkshopWindow = hash.startsWith('#character-workshop')
  const isMemoryWindow = hash.startsWith('#memory-browser')

  async function closeStandaloneWindow() {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      await getCurrentWindow().close()
    } catch {
      window.close()
    }
  }

  if (isWorkshopWindow) {
    const params = new URLSearchParams(hash.split('?')[1] || '')
    const mode = (params.get('mode') === 'create' ? 'create' : 'edit') as WorkshopMode
    const agentId = params.get('agentId') || undefined
    return (
      <Suspense fallback={null}>
        <CharacterWorkshop
          open
          standalone
          mode={mode}
          agentId={agentId}
          onClose={() => { void closeStandaloneWindow() }}
          onAgentCreated={async (newId) => {
            const { emitTo } = await import('@tauri-apps/api/event')
            await emitTo('main', 'liuruyan://agents-changed', { selectAgentId: newId })
          }}
          onAgentUpdated={async () => {
            const { emitTo } = await import('@tauri-apps/api/event')
            await emitTo('main', 'liuruyan://agents-changed')
          }}
          onOpenMemoryBrowser={(aid, tab) => {
            void (async () => {
              try {
                const { emitTo } = await import('@tauri-apps/api/event')
                await emitTo('main', 'liuruyan://open-memory-browser', { agentId: aid, tab })
              } catch (err) {
                console.warn('[WorkshopWindow] open-memory-browser failed:', err)
              }
            })()
          }}
          onOpenSettings={(tab, aid, auxSubTab) => {
            void (async () => {
              try {
                const { emitTo } = await import('@tauri-apps/api/event')
                await emitTo('main', 'liuruyan://open-settings', { tab, agentId: aid, auxSubTab })
                const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow')
                const mainWin = await WebviewWindow.getByLabel('main')
                if (mainWin) {
                  await mainWin.show().catch(() => {})
                  await mainWin.setFocus().catch(() => {})
                }
              } catch (err) {
                console.warn('[WorkshopWindow] open-settings failed:', err)
              }
            })()
          }}
        />
      </Suspense>
    )
  }

  if (isMemoryWindow) {
    const params = new URLSearchParams(hash.split('?')[1] || '')
    const agentId = params.get('agentId') || undefined
    const sessionId = params.get('sessionId') || undefined
    const rawTab = params.get('tab') as StandaloneMemoryTab | null
    const initialTab = rawTab && VALID_MEMORY_TABS.has(rawTab) ? rawTab : undefined
    return (
      <StandaloneMemoryBrowser
        agentId={agentId}
        sessionId={sessionId}
        initialTab={initialTab}
        onClose={() => { void closeStandaloneWindow() }}
      />
    )
  }

  return <App />
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <Root />
    </AppErrorBoundary>
  </React.StrictMode>,
)
