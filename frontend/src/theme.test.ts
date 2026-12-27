// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TAURI_THEME_CHANGED_EVENT,
  THEMES,
  THEME_STORAGE_KEY,
  applyTheme,
  getStoredTheme,
  initTheme,
  isThemeApplied,
  subscribeTheme,
  toggleTheme,
  type Theme,
} from './theme'

const tauriEmitMock = vi.fn().mockResolvedValue(undefined)
const tauriUnlistenMock = vi.fn()
let tauriListenCallback: ((ev: { payload: Theme }) => void) | null = null
const tauriListenMock = vi.fn(
  async (_event: string, cb: (ev: { payload: Theme }) => void) => {
    tauriListenCallback = cb
    return tauriUnlistenMock
  },
)

vi.mock('@tauri-apps/api/event', () => ({
  emit: (...args: unknown[]) => tauriEmitMock(...args),
  listen: (event: string, cb: (ev: { payload: Theme }) => void) => tauriListenMock(event, cb),
}))

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear() {
      map.clear()
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null
    },
    removeItem(key: string) {
      map.delete(key)
    },
    setItem(key: string, value: string) {
      map.set(key, String(value))
    },
  }
}

async function waitForCondition(assertion: () => void) {
  await vi.waitFor(assertion, { timeout: 1000, interval: 5 })
}

describe('theme', () => {
  let cleanups: Array<() => void> = []

  beforeEach(() => {
    cleanups = []
    tauriEmitMock.mockClear()
    tauriListenMock.mockClear()
    tauriUnlistenMock.mockClear()
    tauriListenCallback = null
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    vi.stubGlobal('localStorage', createMemoryStorage())
    document.documentElement.removeAttribute('style')
    document.documentElement.removeAttribute('data-theme')
    document.head.innerHTML = '<meta name="theme-color" content="#fbfbfb" />'
  })

  afterEach(() => {
    cleanups.forEach((fn) => fn())
    cleanups = []
    vi.unstubAllGlobals()
  })

  it('hydrates full light CSS variables even when index.html pre-set data-theme="light"', () => {
    // 复现冷启动现场：index.html 首屏防闪烁脚本只预置了 data-theme 和 --bg-color
    localStorage.setItem(THEME_STORAGE_KEY, 'light')
    const root = document.documentElement
    root.setAttribute('data-theme', 'light')
    root.style.setProperty('--bg-color', '#fbfbfb')
    root.style.backgroundColor = '#fbfbfb'

    expect(isThemeApplied('light')).toBe(false)

    cleanups.push(initTheme())

    expect(isThemeApplied('light')).toBe(true)
    expect(root.getAttribute('data-theme')).toBe('light')
    for (const [key, value] of Object.entries(THEMES.light)) {
      expect(root.style.getPropertyValue(key).trim()).toBe(value)
    }
    expect(tauriEmitMock).not.toHaveBeenCalled()
  })

  it('hydrates full dark CSS variables even when index.html pre-set data-theme="dark"', () => {
    localStorage.setItem(THEME_STORAGE_KEY, 'dark')
    const root = document.documentElement
    root.setAttribute('data-theme', 'dark')
    root.style.setProperty('--bg-color', '#0d1117')

    expect(isThemeApplied('dark')).toBe(false)

    cleanups.push(initTheme())

    expect(isThemeApplied('dark')).toBe(true)
    expect(root.style.getPropertyValue('--sidebar-bg').trim()).toBe(THEMES.dark['--sidebar-bg'])
    expect(root.style.getPropertyValue('--user-bubble').trim()).toBe(THEMES.dark['--user-bubble'])
    expect(root.style.getPropertyValue('--text-color').trim()).toBe(THEMES.dark['--text-color'])
  })

  it('toggles theme, syncs meta theme-color & backgroundColor, and notifies subscribers', () => {
    cleanups.push(initTheme())
    const seen: Theme[] = []
    cleanups.push(subscribeTheme((t) => seen.push(t)))

    const meta = document.querySelector('meta[name="theme-color"]')!
    expect(getStoredTheme()).toBe('light')
    expect(meta.getAttribute('content')).toBe('#fbfbfb')

    expect(toggleTheme()).toBe('dark')
    expect(getStoredTheme()).toBe('dark')
    expect(isThemeApplied('dark')).toBe(true)
    expect(meta.getAttribute('content')).toBe('#0d1117')
    expect(document.documentElement.style.backgroundColor).toBe('rgb(13, 17, 23)')
    expect(seen).toEqual(['dark'])

    expect(toggleTheme()).toBe('light')
    expect(getStoredTheme()).toBe('light')
    expect(isThemeApplied('light')).toBe(true)
    expect(meta.getAttribute('content')).toBe('#fbfbfb')
    expect(seen).toEqual(['dark', 'light'])
  })

  it('still toggles cleanly when localStorage is unavailable', () => {
    const throwingStorage: Storage = {
      length: 0,
      clear() { throw new Error('blocked') },
      getItem() { throw new Error('blocked') },
      key() { return null },
      removeItem() { throw new Error('blocked') },
      setItem() { throw new Error('blocked') },
    }
    vi.stubGlobal('localStorage', throwingStorage)

    cleanups.push(initTheme())
    expect(isThemeApplied('light')).toBe(true)
    expect(toggleTheme()).toBe('dark')
    expect(isThemeApplied('dark')).toBe(true)
    expect(toggleTheme()).toBe('light')
    expect(isThemeApplied('light')).toBe(true)
  })

  it('syncs theme across browser tabs via storage event without re-broadcasting', () => {
    cleanups.push(initTheme())
    const seen: Theme[] = []
    cleanups.push(subscribeTheme((t) => seen.push(t)))

    localStorage.setItem(THEME_STORAGE_KEY, 'dark')
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'dark' }))

    expect(isThemeApplied('dark')).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--text-color').trim()).toBe(
      THEMES.dark['--text-color'],
    )
    expect(seen).toEqual(['dark'])
    expect(tauriEmitMock).not.toHaveBeenCalled()
  })

  it('syncs across Tauri windows and ignores self-echo broadcasts', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    cleanups.push(initTheme())

    await waitForCondition(() => {
      expect(tauriListenMock).toHaveBeenCalledWith(TAURI_THEME_CHANGED_EVENT, expect.any(Function))
      expect(tauriListenCallback).toBeTypeOf('function')
    })

    const seen: Theme[] = []
    cleanups.push(subscribeTheme((t) => seen.push(t)))

    // 本窗口主动切换 → 广播给 Tauri，且对回环事件去重
    applyTheme('dark')
    await waitForCondition(() => {
      expect(tauriEmitMock).toHaveBeenCalledTimes(1)
      expect(tauriEmitMock).toHaveBeenCalledWith(TAURI_THEME_CHANGED_EVENT, 'dark')
    })
    expect(seen).toEqual(['dark'])

    tauriListenCallback!({ payload: 'dark' })
    expect(seen).toEqual(['dark'])

    // 其他窗口发来切回亮色 → 完整应用变量 + 通知本地 React 订阅方，不再反向广播
    tauriEmitMock.mockClear()
    tauriListenCallback!({ payload: 'light' })
    expect(isThemeApplied('light')).toBe(true)
    expect(document.documentElement.style.getPropertyValue('--sidebar-bg').trim()).toBe(
      THEMES.light['--sidebar-bg'],
    )
    expect(seen).toEqual(['dark', 'light'])
    expect(tauriEmitMock).not.toHaveBeenCalled()
  })
})
