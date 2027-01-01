// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LOCALE_PREFERENCE,
  LOCALE_STORAGE_KEY,
  MESSAGES,
  TAURI_LOCALE_CHANGED_EVENT,
  _resetI18nForTest,
  detectSystemLocale,
  getCurrentLocale,
  getCurrentLocalePreference,
  initI18n,
  normalizeLocalePreference,
  setLocalePreference,
  t,
  useI18n,
  type LocalePreference,
  type TranslationKey,
} from './index'
import AppearanceSettings from '../components/settings/AppearanceSettings'
import { formatSessionRelativeTime } from '../utils/relativeTime'
import { getChatInputPlaceholder } from '../components/chatInputModes'
import { getWelcomeTimeGreeting } from '../components/ChatWelcomePanel'
import { deriveStreamWaitingStatus } from '../components/StreamStatusIndicator'
import { formatEta, formatRouteLabel } from '../lib/updateFormat'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const tauriEmitMock = vi.fn().mockResolvedValue(undefined)
const tauriUnlistenMock = vi.fn()
let tauriListenCallback: ((ev: { payload: LocalePreference }) => void) | null = null
const tauriListenMock = vi.fn(
  async (_event: string, cb: (ev: { payload: LocalePreference }) => void) => {
    tauriListenCallback = cb
    return tauriUnlistenMock
  },
)

vi.mock('@tauri-apps/api/event', () => ({
  emit: (...args: unknown[]) => tauriEmitMock(...args),
  listen: (event: string, cb: (ev: { payload: LocalePreference }) => void) =>
    tauriListenMock(event, cb),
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

function extractPlaceholders(template: string): string[] {
  const found = new Set<string>()
  const re = /\{(\w+)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(template)) !== null) {
    found.add(m[1])
  }
  return Array.from(found).sort()
}

describe('i18n dictionary parity guards', () => {
  it('keeps zh-CN and en-US key sets 100% aligned with non-empty values', () => {
    const zhKeys = Object.keys(MESSAGES['zh-CN']).sort()
    const enKeys = Object.keys(MESSAGES['en-US']).sort()
    expect(enKeys).toEqual(zhKeys)

    for (const key of zhKeys as TranslationKey[]) {
      expect(MESSAGES['zh-CN'][key].trim().length, `zh-CN empty: ${key}`).toBeGreaterThan(0)
      expect(MESSAGES['en-US'][key].trim().length, `en-US empty: ${key}`).toBeGreaterThan(0)
    }
  })

  it('keeps {placeholder} variables identical across zh-CN and en-US', () => {
    const keys = Object.keys(MESSAGES['zh-CN']) as TranslationKey[]
    for (const key of keys) {
      const zhVars = extractPlaceholders(MESSAGES['zh-CN'][key])
      const enVars = extractPlaceholders(MESSAGES['en-US'][key])
      expect(enVars, `placeholder mismatch on key "${key}"`).toEqual(zhVars)
    }
  })
})

describe('i18n runtime, sync, and fallback', () => {
  let cleanups: Array<() => void> = []

  beforeEach(() => {
    cleanups = []
    tauriEmitMock.mockClear()
    tauriListenMock.mockClear()
    tauriUnlistenMock.mockClear()
    tauriListenCallback = null
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('localStorage', createMemoryStorage())
    document.title = '柳如烟'
    document.documentElement.lang = 'zh-CN'
    document.documentElement.removeAttribute('data-locale')
    _resetI18nForTest(DEFAULT_LOCALE_PREFERENCE)
  })

  afterEach(() => {
    cleanups.forEach((fn) => fn())
    cleanups = []
    _resetI18nForTest(DEFAULT_LOCALE_PREFERENCE)
    vi.unstubAllGlobals()
  })

  it('detects system locale and normalizes stored preferences safely', () => {
    expect(detectSystemLocale('zh-CN')).toBe('zh-CN')
    expect(detectSystemLocale('zh-TW')).toBe('zh-CN')
    expect(detectSystemLocale('zh')).toBe('zh-CN')
    expect(detectSystemLocale('en-US')).toBe('en-US')
    expect(detectSystemLocale('en-GB')).toBe('en-US')
    expect(detectSystemLocale('ja-JP')).toBe('en-US')
    expect(detectSystemLocale('')).toBe('zh-CN')

    expect(normalizeLocalePreference('system')).toBe('system')
    expect(normalizeLocalePreference('auto')).toBe('system')
    expect(normalizeLocalePreference('en')).toBe('en-US')
    expect(normalizeLocalePreference('zh-Hans')).toBe('zh-CN')
    expect(normalizeLocalePreference('invalid-value')).toBe(DEFAULT_LOCALE_PREFERENCE)
  })

  it('switches locale, updates html[lang] & default title, preserves custom window titles, and supports interpolation', () => {
    cleanups.push(initI18n())
    expect(getCurrentLocalePreference()).toBe('zh-CN')
    expect(getCurrentLocale()).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')

    setLocalePreference('en-US')
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en-US')
    expect(getCurrentLocale()).toBe('en-US')
    expect(document.documentElement.lang).toBe('en')
    expect(document.documentElement.getAttribute('data-locale')).toBe('en-US')
    expect(document.title).toBe('Ruyan AI')
    expect(t('sidebar.expandMore', { count: 4 })).toBe('Show more (4)')

    // 独立窗口自定义标题不应被语言切换覆盖
    document.title = 'Memory Browser'
    setLocalePreference('zh-CN')
    expect(document.title).toBe('Memory Browser')
  })

  it('falls back to zh-CN when a target locale entry is temporarily empty', () => {
    const enDict = MESSAGES['en-US'] as Record<string, string>
    const original = enDict['sidebar.newChat']
    enDict['sidebar.newChat'] = ''
    try {
      expect(t('sidebar.newChat', undefined, 'en-US')).toBe('新建对话')
    } finally {
      enDict['sidebar.newChat'] = original
    }
  })

  it('broadcasts and receives Tauri multi-window locale events', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    cleanups.push(initI18n())

    await vi.waitFor(() => {
      expect(tauriListenMock).toHaveBeenCalledWith(TAURI_LOCALE_CHANGED_EVENT, expect.any(Function))
    })

    setLocalePreference('en-US')
    await vi.waitFor(() => {
      expect(tauriEmitMock).toHaveBeenCalledWith(TAURI_LOCALE_CHANGED_EVENT, 'en-US')
    })

    tauriListenCallback?.({ payload: 'zh-CN' })
    expect(getCurrentLocale()).toBe('zh-CN')
    expect(document.documentElement.lang).toBe('zh-CN')
  })

  it('re-renders React components via useI18n and updates AppearanceSettings with Beta badge', async () => {
    function Probe() {
      const { locale, t: tr } = useI18n()
      return <span data-testid="probe">{`${locale}:${tr('rail.companions')}`}</span>
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
    })

    await act(async () => {
      root.render(
        <>
          <Probe />
          <AppearanceSettings />
        </>,
      )
    })

    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('zh-CN:伙伴')
    expect(container.querySelector('.appearance-v2-beta-tag')?.textContent).toBe('Beta')

    const enRadio = Array.from(container.querySelectorAll('button[role="radio"]')).find((btn) =>
      btn.textContent?.includes('English'),
    ) as HTMLButtonElement | undefined
    expect(enRadio).toBeTruthy()

    await act(async () => {
      enRadio!.click()
    })

    expect(container.querySelector('[data-testid="probe"]')?.textContent).toBe('en-US:Companions')
    expect(container.querySelector('h2')?.textContent).toBe('Appearance & Display')
  })

  it('localizes relative time, welcome greeting, and chat placeholders in English mode', () => {
    const now = Date.parse('2026-12-07T20:30:00+08:00')
    expect(formatSessionRelativeTime('2026-12-07T20:29:45+08:00', now, 'en-US')).toBe('Just now')
    expect(formatSessionRelativeTime('2026-12-07T20:21:00+08:00', now, 'en-US')).toBe('9m')
    expect(formatSessionRelativeTime('2026-12-07T18:10:00+08:00', now, 'en-US')).toBe('2h')

    expect(getWelcomeTimeGreeting('Alex', new Date(2026, 11, 7, 10, 0), 'en-US')).toBe(
      'Good morning, Alex',
    )
    expect(
      getChatInputPlaceholder('readonly', { isEmpty: true, agentName: 'Ruyan', locale: 'en-US' }),
    ).toContain('Read-only mode')

    expect(
      deriveStreamWaitingStatus({ isStreaming: true, segments: [], content: '', locale: 'en-US' })?.label,
    ).toBe('Thinking…')
    expect(formatEta(12, 'en-US')).toBe('~12s left')
    expect(formatRouteLabel('direct', 'en-US')).toBe('GitHub Direct')
  })
})
