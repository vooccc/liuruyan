/**
 * 外观与显示偏好（前端本地持久化 + 跨窗口同步 + 快捷键缩放）。
 *
 * 覆盖 3 项高频显示调节：
 *   1. chatFontSize — 聊天正文字号（14 / 16 / 17 / 18px），代码块按比例联动
 *   2. bodyFont     — 正文字体风格（system 系统清晰 / noto 思源黑体 / serif 书卷衬线）
 *   3. uiZoom       — 界面整体缩放（0.9 / 0.95 / 1 / 1.05 / 1.1），支持 Ctrl+ / Ctrl- / Ctrl+0
 */

export type ChatFontSize = 14 | 16 | 17 | 18
export type BodyFontFamily = 'system' | 'noto' | 'serif'
export type UiZoom = 0.9 | 0.95 | 1 | 1.05 | 1.1

export interface DisplayPrefs {
  chatFontSize: ChatFontSize
  bodyFont: BodyFontFamily
  uiZoom: UiZoom
}

import { THEME_CHANGED_EVENT } from './theme'
export { THEME_CHANGED_EVENT }

export const DISPLAY_PREFS_STORAGE_KEY = 'lr:display-prefs'
export const DISPLAY_PREFS_CHANGED_EVENT = 'lry:display-prefs-changed'

export const CHAT_FONT_SIZE_OPTIONS: ReadonlyArray<{
  value: ChatFontSize
  label: string
  codeSize: number
}> = [
  { value: 14, label: '紧凑', codeSize: 12.5 },
  { value: 16, label: '标准', codeSize: 14 },
  { value: 17, label: '舒适', codeSize: 15 },
  { value: 18, label: '大字', codeSize: 15.5 },
]

export const BODY_FONT_OPTIONS: ReadonlyArray<{
  value: BodyFontFamily
  label: string
  desc: string
  stack: string
}> = [
  {
    value: 'system',
    label: '系统默认',
    desc: 'Segoe UI + 微软雅黑 / PingFang SC，Windows 与高分屏下字体边缘最锐利清晰',
    stack:
      "'Segoe UI', 'Inter Variable', 'Inter', 'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', 'HarmonyOS Sans SC', 'Noto Sans SC Variable', 'Noto Sans SC', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif",
  },
  {
    value: 'noto',
    label: '思源黑体',
    desc: 'Inter + Noto Sans SC 可变字重，字形舒展柔和、中英混排粗细更均衡',
    stack:
      "'Inter Variable', 'Inter', 'Noto Sans SC Variable', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei UI', sans-serif",
  },
  {
    value: 'serif',
    label: '书卷衬线',
    desc: '宋体 / 思源宋体书卷质感，适合长文阅读、写作润色与陪伴式对话',
    stack:
      "'Source Han Serif SC', 'Noto Serif SC', 'Songti SC', 'STSong', 'SimSun', Georgia, 'Times New Roman', serif",
  },
]

export const UI_ZOOM_OPTIONS: ReadonlyArray<{ value: UiZoom; label: string }> = [
  { value: 0.9, label: '90%' },
  { value: 0.95, label: '95%' },
  { value: 1, label: '100%' },
  { value: 1.05, label: '105%' },
  { value: 1.1, label: '110%' },
]

export const DEFAULT_DISPLAY_PREFS: DisplayPrefs = {
  chatFontSize: 16,
  bodyFont: 'system',
  uiZoom: 1,
}

const VALID_FONT_SIZES = new Set<number>(CHAT_FONT_SIZE_OPTIONS.map((o) => o.value))
const VALID_BODY_FONTS = new Set<string>(BODY_FONT_OPTIONS.map((o) => o.value))
const VALID_ZOOMS = new Set<number>(UI_ZOOM_OPTIONS.map((o) => o.value))

let notoLoaded = false

function ensureNotoWebfontsLoaded(): void {
  if (notoLoaded) return
  notoLoaded = true
  void import('@fontsource-variable/inter').catch(() => {})
  void import('@fontsource-variable/noto-sans-sc').catch(() => {})
}

export function normalizeDisplayPrefs(raw: unknown): DisplayPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_DISPLAY_PREFS }
  const obj = raw as Record<string, unknown>
  const sizeNum = Number(obj.chatFontSize)
  const chatFontSize: ChatFontSize = VALID_FONT_SIZES.has(sizeNum)
    ? (sizeNum as ChatFontSize)
    : DEFAULT_DISPLAY_PREFS.chatFontSize

  const fontRaw = typeof obj.bodyFont === 'string' ? obj.bodyFont : ''
  const bodyFont: BodyFontFamily = VALID_BODY_FONTS.has(fontRaw)
    ? (fontRaw as BodyFontFamily)
    : DEFAULT_DISPLAY_PREFS.bodyFont

  const zoomNum = Number(obj.uiZoom)
  const uiZoom: UiZoom = VALID_ZOOMS.has(zoomNum)
    ? (zoomNum as UiZoom)
    : DEFAULT_DISPLAY_PREFS.uiZoom

  return { chatFontSize, bodyFont, uiZoom }
}

export function getStoredDisplayPrefs(): DisplayPrefs {
  try {
    const raw = localStorage.getItem(DISPLAY_PREFS_STORAGE_KEY)
    if (!raw) return { ...DEFAULT_DISPLAY_PREFS }
    return normalizeDisplayPrefs(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_DISPLAY_PREFS }
  }
}

export function isDefaultDisplayPrefs(prefs: DisplayPrefs): boolean {
  return (
    prefs.chatFontSize === DEFAULT_DISPLAY_PREFS.chatFontSize &&
    prefs.bodyFont === DEFAULT_DISPLAY_PREFS.bodyFont &&
    prefs.uiZoom === DEFAULT_DISPLAY_PREFS.uiZoom
  )
}

function applyCssZoomFallback(root: HTMLElement, zoom: UiZoom): void {
  if (zoom === 1) {
    root.style.removeProperty('zoom')
    root.style.removeProperty('--ui-zoom')
    root.removeAttribute('data-css-zoom')
  } else {
    root.style.setProperty('zoom', String(zoom))
    root.style.setProperty('--ui-zoom', String(zoom))
    root.setAttribute('data-css-zoom', '1')
  }
}

function applyWindowZoom(root: HTMLElement, zoom: UiZoom): void {
  const inTauri =
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)

  if (!inTauri) {
    applyCssZoomFallback(root, zoom)
    return
  }

  // Tauri 桌面优先尝试原生 WebView2 缩放（无视 100vh/px 差异，文字最锐利）；
  // 若当前运行的是未包含 allow-set-webview-zoom 权限的旧桌面壳，则无缝回退到 CSS zoom。
  void import('@tauri-apps/api/webview')
    .then(({ getCurrentWebview }) => getCurrentWebview().setZoom(zoom))
    .then(() => {
      // 原生缩放生效时确保不叠加 CSS zoom
      applyCssZoomFallback(root, 1)
    })
    .catch(() => {
      applyCssZoomFallback(root, zoom)
    })
}

export function applyDisplayPrefs(prefs: DisplayPrefs): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const sizeMeta =
    CHAT_FONT_SIZE_OPTIONS.find((o) => o.value === prefs.chatFontSize) ||
    CHAT_FONT_SIZE_OPTIONS[1]
  const fontMeta =
    BODY_FONT_OPTIONS.find((o) => o.value === prefs.bodyFont) ||
    BODY_FONT_OPTIONS[0]

  root.style.setProperty('--fs-lg', `${sizeMeta.value}px`)
  root.style.setProperty('--fs-code', `${sizeMeta.codeSize}px`)
  root.style.setProperty('--font-body', fontMeta.stack)
  root.setAttribute('data-body-font', prefs.bodyFont)

  if (prefs.bodyFont === 'noto') {
    ensureNotoWebfontsLoaded()
  }

  applyWindowZoom(root, prefs.uiZoom)
}

export function saveDisplayPrefs(patch: Partial<DisplayPrefs>): DisplayPrefs {
  const next = normalizeDisplayPrefs({ ...getStoredDisplayPrefs(), ...patch })
  try {
    localStorage.setItem(DISPLAY_PREFS_STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* ignore storage disabled */
  }
  applyDisplayPrefs(next)

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(DISPLAY_PREFS_CHANGED_EVENT, { detail: next }))
    const inTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window
    if (inTauri) {
      void import('@tauri-apps/api/event')
        .then(({ emit }) => emit('liuruyan://display-prefs-changed', next))
        .catch(() => {})
    }
  }
  return next
}

export function resetDisplayPrefs(): DisplayPrefs {
  return saveDisplayPrefs({ ...DEFAULT_DISPLAY_PREFS })
}

export function stepUiZoom(delta: 1 | -1): DisplayPrefs {
  const cur = getStoredDisplayPrefs()
  const idx = UI_ZOOM_OPTIONS.findIndex((o) => o.value === cur.uiZoom)
  const baseIdx = idx >= 0 ? idx : 2
  const nextIdx = Math.max(0, Math.min(UI_ZOOM_OPTIONS.length - 1, baseIdx + delta))
  const nextZoom = UI_ZOOM_OPTIONS[nextIdx].value
  if (nextZoom === cur.uiZoom) return cur
  return saveDisplayPrefs({ uiZoom: nextZoom })
}

/**
 * 启动期初始化显示偏好：
 * - 立即应用本地存储的字号 / 字体 / 缩放
 * - 注册 Ctrl+= / Ctrl+- / Ctrl+0 快捷缩放
 * - 监听跨标签页 storage 事件与 Tauri 多窗口同步事件
 */
export function initDisplayPrefs(): () => void {
  applyDisplayPrefs(getStoredDisplayPrefs())

  if (typeof window === 'undefined') return () => {}

  const onStorage = (e: StorageEvent) => {
    if (e.key === DISPLAY_PREFS_STORAGE_KEY) {
      const next = getStoredDisplayPrefs()
      applyDisplayPrefs(next)
      window.dispatchEvent(new CustomEvent(DISPLAY_PREFS_CHANGED_EVENT, { detail: next }))
    }
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return
    if (e.key === '=' || e.key === '+') {
      e.preventDefault()
      stepUiZoom(1)
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault()
      stepUiZoom(-1)
    } else if (e.key === '0') {
      e.preventDefault()
      saveDisplayPrefs({ uiZoom: 1 })
    }
  }

  window.addEventListener('storage', onStorage)
  window.addEventListener('keydown', onKeyDown)

  let disposed = false
  let unlistenPrefs: (() => void) | undefined
  const inTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window
  if (inTauri) {
    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<DisplayPrefs>('liuruyan://display-prefs-changed', (ev) => {
          const next = normalizeDisplayPrefs(ev.payload)
          applyDisplayPrefs(next)
          window.dispatchEvent(new CustomEvent(DISPLAY_PREFS_CHANGED_EVENT, { detail: next }))
        }),
      )
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlistenPrefs = fn
        }
      })
      .catch(() => {})
  }

  return () => {
    disposed = true
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('keydown', onKeyDown)
    unlistenPrefs?.()
  }
}
