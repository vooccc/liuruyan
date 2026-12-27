export type Theme = 'dark' | 'light'

export const THEME_STORAGE_KEY = 'theme'
export const THEME_CHANGED_EVENT = 'lry:theme-changed'
export const TAURI_THEME_CHANGED_EVENT = 'liuruyan://theme-changed'

/**
 * 标记整套主题 CSS 变量已由 applyTheme() 写入。
 * index.html 首屏防闪烁脚本只会预置 data-theme 与 --bg-color，绝不写此标记，
 * 因此不会再把“半套首屏底色”误判为“主题已完整应用”。
 */
const THEME_APPLIED_MARKER_VAR = '--theme-applied'

export const THEMES: Record<Theme, Record<string, string>> = {
  dark: {
    '--primary-color': '#c4a77d',
    '--primary-hover': '#b89a6e',
    '--bg-color': '#0d1117',
    '--bg-secondary': '#161b22',
    '--bg-tertiary': '#21262d',
    '--bg-card': '#1c2128',
    '--text-color': '#e6edf3',
    '--text-secondary': '#8b949e',
    '--text-muted': '#6e7681',
    '--border-color': '#30363d',
    '--border-light': '#21262d',
    '--user-bubble': '#3a342b',
    '--user-bubble-text': '#e8dcc6',
    '--assistant-bubble': '#1a1d22',
    '--assistant-bubble-text': '#e6edf3',
    '--assistant-border': 'transparent',
    '--assistant-border-color': '#1a1d22',
    '--code-bg': '#161b22',
    '--code-border': 'rgba(255,255,255,0.06)',
    '--code-scrollbar': 'rgba(255,255,255,0.12)',
    '--accent-green': '#3fb950',
    '--accent-red': '#f85149',
    '--accent-blue': '#58a6ff',
    '--accent-purple': '#bc8cff',
    '--shadow-sm': 'rgba(0,0,0,0.3)',
    '--shadow-md': 'rgba(0,0,0,0.5)',
    '--sidebar-bg': '#13181f',
    '--input-bg': '#13181f',
    '--scrollbar-track': '#161b22',
    '--scrollbar-thumb': 'rgba(255, 255, 255, 0.28)',
    '--scrollbar-thumb-fade-1': 'rgba(255, 255, 255, 0.20)',
    '--scrollbar-thumb-fade-2': 'rgba(255, 255, 255, 0.12)',
    '--scrollbar-thumb-fade-3': 'rgba(255, 255, 255, 0.05)',
    '--scrollbar-thumb-hover': 'rgba(208, 184, 148, 0.64)',
    '--scrollbar-thumb-active': 'rgba(202, 175, 134, 0.86)',
  },
  light: {
    '--primary-color': '#8f7040',
    '--primary-hover': '#7d6036',
    '--bg-color': '#fbfbfb',
    '--bg-secondary': '#f5f5f5',
    '--bg-tertiary': '#ebebeb',
    '--bg-card': '#ffffff',
    '--text-color': '#1f1f1f',
    '--text-secondary': '#595959',
    '--text-muted': '#858585',
    '--border-color': '#dcdcdc',
    '--border-light': '#e8e8e8',
    '--user-bubble': '#efefef',
    '--user-bubble-text': '#1f1f1f',
    '--assistant-bubble': '#ffffff',
    '--assistant-bubble-text': '#1f1f1f',
    '--assistant-border': 'transparent',
    '--assistant-border-color': 'transparent',
    '--code-bg': '#f6f6f6',
    '--code-border': '#e8e8e8',
    '--code-scrollbar': 'rgba(0,0,0,0.20)',
    '--accent-green': '#1f7a35',
    '--accent-red': '#b8342b',
    '--accent-blue': '#2b5fa8',
    '--accent-purple': '#7a4fb0',
    '--shadow-sm': 'rgba(0,0,0,0.06)',
    '--shadow-md': 'rgba(0,0,0,0.10)',
    '--sidebar-bg': '#f5f5f5',
    '--input-bg': '#ffffff',
    '--scrollbar-track': '#f2f2f2',
    '--scrollbar-thumb': 'rgba(31, 31, 31, 0.28)',
    '--scrollbar-thumb-fade-1': 'rgba(31, 31, 31, 0.20)',
    '--scrollbar-thumb-fade-2': 'rgba(31, 31, 31, 0.12)',
    '--scrollbar-thumb-fade-3': 'rgba(31, 31, 31, 0.05)',
    '--scrollbar-thumb-hover': 'rgba(116, 92, 54, 0.62)',
    '--scrollbar-thumb-active': 'rgba(116, 90, 52, 0.85)',
  },
}

export function normalizeTheme(raw: unknown): Theme {
  return raw === 'dark' ? 'dark' : 'light'
}

export function getStoredTheme(): Theme {
  try {
    return normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return 'light'
  }
}

export function getCurrentTheme(): Theme {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.getAttribute('data-theme')
    if (attr === 'dark' || attr === 'light') return attr
  }
  return getStoredTheme()
}

export function isThemeApplied(theme: Theme): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  return (
    root.getAttribute('data-theme') === theme &&
    root.style.getPropertyValue(THEME_APPLIED_MARKER_VAR).trim() === theme
  )
}

/**
 * 两个主题键的并集。
 *
 * applyTheme 写的是 documentElement 的 inline style，而 inline style 不会因为
 * 切主题自动失效 —— 只要某个变量"A 主题有、B 主题没有"，从 A 切到 B 时 A 的值
 * 就会原样残留，一直盖住 index.css 里 :root 的默认值，直到刷新页面。
 *
 * 2026-07-26 实际踩到的例子：--shadow-md 当时只在 light 里有。
 * 暗色启动 → :root 的 rgba(0,0,0,0.5)，正确；切到亮色 → 0.12，正确；
 * 再切回暗色 → dark 的表里没有这个键，0.12 留在原地，14 处阴影全部按亮色
 * 的浓度渲染。已经把 --shadow-md 补进 dark，但根子在下面这个清理逻辑缺失，
 * 所以一并补上，以后再出现单边键也不会重演。
 */
const ALL_THEME_VARS = Array.from(
  new Set(Object.values(THEMES).flatMap((vars) => Object.keys(vars)))
)

export function applyTheme(
  theme: Theme,
  options?: { broadcast?: boolean; persist?: boolean },
): Theme {
  if (typeof document !== 'undefined') {
    const vars = THEMES[theme]
    const root = document.documentElement

    // 先清掉"上一个主题设过、当前主题没有"的键，让它们退回 :root 的默认值
    ALL_THEME_VARS.forEach((key) => {
      if (!(key in vars)) root.style.removeProperty(key)
    })

    Object.entries(vars).forEach(([key, value]) => {
      root.style.setProperty(key, value)
    })
    root.setAttribute('data-theme', theme)
    root.style.setProperty(THEME_APPLIED_MARKER_VAR, theme)

    // 同步 index.html 首屏脚本写过的底色与 PWA theme-color，避免切主题后残留旧底色
    const bg = vars['--bg-color']
    if (bg) {
      root.style.backgroundColor = bg
      const meta = document.querySelector('meta[name="theme-color"]')
      if (meta) meta.setAttribute('content', bg)
    }
  }

  if (options?.persist !== false) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme)
    } catch {
      /* ignore */
    }
  }

  if (typeof window !== 'undefined') {
    // 始终通知当前窗口内的 React 订阅方（含来自其他标签页 / Tauri 窗口的同步）
    window.dispatchEvent(new CustomEvent<Theme>(THEME_CHANGED_EVENT, { detail: theme }))

    if (options?.broadcast !== false) {
      const inTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window
      if (inTauri) {
        void import('@tauri-apps/api/event')
          .then(({ emit }) => emit(TAURI_THEME_CHANGED_EVENT, theme))
          .catch(() => {})
      }
    }
  }

  return theme
}

export function toggleTheme(): Theme {
  return applyTheme(getCurrentTheme() === 'dark' ? 'light' : 'dark')
}

export function subscribeTheme(listener: (theme: Theme) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onThemeChanged = (ev: Event) => {
    const detail = (ev as CustomEvent<unknown>).detail
    if (detail === 'dark' || detail === 'light') {
      listener(detail)
    }
  }
  window.addEventListener(THEME_CHANGED_EVENT, onThemeChanged)
  return () => window.removeEventListener(THEME_CHANGED_EVENT, onThemeChanged)
}

/**
 * 启动期初始化主题：
 * - 无条件写入当前主题的完整 CSS 变量（即使 index.html 首屏脚本已预置 data-theme）
 * - 监听跨标签页 storage 事件与 Tauri 多窗口主题同步事件
 */
export function initTheme(): () => void {
  applyTheme(getStoredTheme(), { broadcast: false, persist: false })

  if (typeof window === 'undefined') return () => {}

  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === THEME_STORAGE_KEY) {
      const next = getStoredTheme()
      if (!isThemeApplied(next)) {
        applyTheme(next, { broadcast: false, persist: false })
      }
    }
  }

  window.addEventListener('storage', onStorage)

  let disposed = false
  let unlistenTheme: (() => void) | undefined
  const inTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window
  if (inTauri) {
    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<Theme>(TAURI_THEME_CHANGED_EVENT, (ev) => {
          const next = normalizeTheme(ev.payload)
          // 忽略本窗口发出的广播回环；其他窗口则写入完整变量并同步本地 React 状态
          if (!isThemeApplied(next)) {
            applyTheme(next, { broadcast: false, persist: false })
          }
        }),
      )
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlistenTheme = fn
        }
      })
      .catch(() => {})
  }

  return () => {
    disposed = true
    window.removeEventListener('storage', onStorage)
    unlistenTheme?.()
  }
}
