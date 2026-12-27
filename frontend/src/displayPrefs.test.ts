// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DISPLAY_PREFS,
  DISPLAY_PREFS_STORAGE_KEY,
  applyDisplayPrefs,
  getStoredDisplayPrefs,
  normalizeDisplayPrefs,
  resetDisplayPrefs,
  saveDisplayPrefs,
  stepUiZoom,
} from './displayPrefs'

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

describe('displayPrefs', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage())
    document.documentElement.removeAttribute('style')
    document.documentElement.removeAttribute('data-body-font')
    document.documentElement.removeAttribute('data-css-zoom')
  })

  it('returns defaults when storage is empty or corrupted', () => {
    expect(getStoredDisplayPrefs()).toEqual(DEFAULT_DISPLAY_PREFS)
    localStorage.setItem(DISPLAY_PREFS_STORAGE_KEY, '{bad json')
    expect(getStoredDisplayPrefs()).toEqual(DEFAULT_DISPLAY_PREFS)
    expect(normalizeDisplayPrefs({ chatFontSize: 99, bodyFont: 'comic', uiZoom: 5 })).toEqual(
      DEFAULT_DISPLAY_PREFS,
    )
  })

  it('persists and applies chat font size, body font, and CSS zoom fallback', () => {
    const saved = saveDisplayPrefs({ chatFontSize: 18, bodyFont: 'serif', uiZoom: 1.1 })
    expect(saved).toEqual({ chatFontSize: 18, bodyFont: 'serif', uiZoom: 1.1 })
    expect(getStoredDisplayPrefs()).toEqual(saved)

    const root = document.documentElement
    expect(root.style.getPropertyValue('--fs-lg')).toBe('18px')
    expect(root.style.getPropertyValue('--fs-code')).toBe('15.5px')
    expect(root.style.getPropertyValue('--font-body')).toContain('Serif')
    expect(root.getAttribute('data-body-font')).toBe('serif')
    expect(root.getAttribute('data-css-zoom')).toBe('1')
    expect(root.style.getPropertyValue('zoom')).toBe('1.1')

    resetDisplayPrefs()
    expect(root.style.getPropertyValue('--fs-lg')).toBe('16px')
    expect(root.getAttribute('data-css-zoom')).toBeNull()
  })

  it('steps zoom up and down within bounded presets', () => {
    applyDisplayPrefs(DEFAULT_DISPLAY_PREFS)
    expect(stepUiZoom(1).uiZoom).toBe(1.05)
    expect(stepUiZoom(1).uiZoom).toBe(1.1)
    expect(stepUiZoom(1).uiZoom).toBe(1.1)
    expect(stepUiZoom(-1).uiZoom).toBe(1.05)
    expect(stepUiZoom(-1).uiZoom).toBe(1)
    expect(stepUiZoom(-1).uiZoom).toBe(0.95)
    expect(stepUiZoom(-1).uiZoom).toBe(0.9)
    expect(stepUiZoom(-1).uiZoom).toBe(0.9)
  })
})
