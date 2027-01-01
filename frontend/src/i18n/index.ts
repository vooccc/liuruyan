/**
 * 轻量多语言（i18n）引擎：
 * - 零外部重型依赖，支持 TypeScript 键名严格检查与 {param} 插值
 * - 渐进迁移安全兜底：目标语言缺失或为空词条自动回退到 zh-CN，绝不裸露 key
 * - 复用 theme.ts / displayPrefs.ts 同一套跨窗口同步机制（localStorage + CustomEvent + Tauri Event）
 */
import { useSyncExternalStore } from 'react'
import {
  DEFAULT_LOCALE_PREFERENCE,
  LOCALE_CHANGED_EVENT,
  LOCALE_STORAGE_KEY,
  TAURI_LOCALE_CHANGED_EVENT,
  type Locale,
  type LocalePreference,
  type TranslationParams,
} from './types'
import { enUS } from './locales/en-US'
import { zhCN, type TranslationDict, type TranslationKey } from './locales/zh-CN'

export * from './types'
export type { TranslationDict, TranslationKey } from './locales/zh-CN'

export const MESSAGES: Record<Locale, TranslationDict> = {
  'zh-CN': zhCN,
  'en-US': enUS,
}

export interface I18nSnapshot {
  preference: LocalePreference
  locale: Locale
}

const APP_DEFAULT_TITLES = new Set<string>([zhCN['app.name'], enUS['app.name']])

export function normalizeLocalePreference(raw: unknown): LocalePreference {
  if (raw === 'system' || raw === 'zh-CN' || raw === 'en-US') return raw
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase()
    if (lower === 'auto' || lower === 'system') return 'system'
    if (lower === 'zh' || lower.startsWith('zh-')) return 'zh-CN'
    if (lower === 'en' || lower.startsWith('en-')) return 'en-US'
  }
  return DEFAULT_LOCALE_PREFERENCE
}

/**
 * 解析操作系统 / 浏览器语言：
 * - 任何中文区域（zh / zh-CN / zh-TW / zh-HK）解析为 zh-CN
 * - 其他已知非中文区域解析为 en-US
 * - 无法读取 navigator 语言时回退为 zh-CN
 */
export function detectSystemLocale(navigatorLang?: string): Locale {
  const raw =
    navigatorLang ??
    (typeof navigator !== 'undefined'
      ? navigator.language || (Array.isArray(navigator.languages) ? navigator.languages[0] : '')
      : '')
  const trimmed = (raw || '').trim().toLowerCase()
  if (!trimmed) return 'zh-CN'
  if (trimmed.startsWith('zh')) return 'zh-CN'
  return 'en-US'
}

export function resolveLocale(preference: LocalePreference, navigatorLang?: string): Locale {
  if (preference === 'system') return detectSystemLocale(navigatorLang)
  return preference
}

export function getStoredLocalePreference(): LocalePreference {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_LOCALE_PREFERENCE
    const raw = localStorage.getItem(LOCALE_STORAGE_KEY)
    if (!raw) return DEFAULT_LOCALE_PREFERENCE
    return normalizeLocalePreference(raw)
  } catch {
    return DEFAULT_LOCALE_PREFERENCE
  }
}

let currentSnapshot: I18nSnapshot = (() => {
  const preference = getStoredLocalePreference()
  return { preference, locale: resolveLocale(preference) }
})()

const listeners = new Set<() => void>()

function emitListeners(): void {
  listeners.forEach((fn) => {
    try {
      fn()
    } catch {
      /* ignore subscriber errors */
    }
  })
}

function applyLocaleToDocument(locale: Locale): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.lang = locale === 'en-US' ? 'en' : 'zh-CN'
  root.setAttribute('data-locale', locale)
  // 仅当标题仍是默认应用名时同步替换，避免覆盖独立窗口（如记忆浏览器、角色工坊）的自定义标题
  if (APP_DEFAULT_TITLES.has(document.title.trim())) {
    document.title = MESSAGES[locale]['app.name']
  }
}

function updateSnapshot(preference: LocalePreference, options?: { persist?: boolean; broadcast?: boolean }): Locale {
  const normalized = normalizeLocalePreference(preference)
  const locale = resolveLocale(normalized)

  if (options?.persist) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LOCALE_STORAGE_KEY, normalized)
      }
    } catch {
      /* ignore storage disabled */
    }
  }

  const changed =
    currentSnapshot.preference !== normalized || currentSnapshot.locale !== locale

  if (changed) {
    currentSnapshot = { preference: normalized, locale }
  }

  applyLocaleToDocument(locale)

  if (changed) {
    emitListeners()
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent<I18nSnapshot>(LOCALE_CHANGED_EVENT, { detail: currentSnapshot }),
      )
    }
  }

  if (options?.broadcast && typeof window !== 'undefined') {
    const inTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window
    if (inTauri) {
      void import('@tauri-apps/api/event')
        .then(({ emit }) => emit(TAURI_LOCALE_CHANGED_EVENT, normalized))
        .catch(() => {})
    }
  }

  return locale
}

export function getCurrentLocalePreference(): LocalePreference {
  return currentSnapshot.preference
}

export function getCurrentLocale(): Locale {
  return currentSnapshot.locale
}

export function getI18nSnapshot(): I18nSnapshot {
  return currentSnapshot
}

export function setLocalePreference(preference: LocalePreference): Locale {
  return updateSnapshot(preference, { persist: true, broadcast: true })
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 翻译函数（支持 React 组件外纯 TS 模块直接调用）。
 * 缺失或为空的目标语言词条自动回退到 zh-CN，支持 `{name}` 占位符插值。
 */
export function t(
  key: TranslationKey,
  params?: TranslationParams,
  localeOverride?: Locale,
): string {
  const locale = localeOverride ?? currentSnapshot.locale
  const dict = MESSAGES[locale] ?? zhCN
  const raw = dict[key] || zhCN[key] || key
  if (!params) return raw
  return raw.replace(/\{(\w+)\}/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      const value = params[name]
      return value == null ? '' : String(value)
    }
    return match
  })
}

const BOUND_TRANSLATORS: Record<
  Locale,
  (key: TranslationKey, params?: TranslationParams) => string
> = {
  'zh-CN': (key, params) => t(key, params, 'zh-CN'),
  'en-US': (key, params) => t(key, params, 'en-US'),
}

/**
 * React Hook：自动订阅语言切换，无需在顶层额外套 Context Provider，
 * 在主窗口、角色工坊、记忆浏览器独立窗口中均开箱即用。
 */
export function useI18n() {
  const snap = useSyncExternalStore(subscribeI18n, getI18nSnapshot, getI18nSnapshot)
  return {
    locale: snap.locale,
    preference: snap.preference,
    setLocale: setLocalePreference,
    t: BOUND_TRANSLATORS[snap.locale],
  }
}

/**
 * 启动期初始化语言系统：
 * - 从 localStorage 恢复语言偏好并同步 html[lang] / data-locale
 * - 监听跨标签页 storage 事件、系统 languagechange 事件与 Tauri 多窗口广播事件
 */
export function initI18n(): () => void {
  updateSnapshot(getStoredLocalePreference(), { persist: false, broadcast: false })

  if (typeof window === 'undefined') return () => {}

  const onStorage = (e: StorageEvent) => {
    if (e.key === LOCALE_STORAGE_KEY) {
      updateSnapshot(getStoredLocalePreference(), { persist: false, broadcast: false })
    }
  }

  const onLanguageChange = () => {
    if (currentSnapshot.preference === 'system') {
      updateSnapshot('system', { persist: false, broadcast: false })
    }
  }

  window.addEventListener('storage', onStorage)
  window.addEventListener('languagechange', onLanguageChange)

  let disposed = false
  let unlistenTauri: (() => void) | undefined
  const inTauri = '__TAURI_INTERNALS__' in window || '__TAURI__' in window
  if (inTauri) {
    void import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<LocalePreference>(TAURI_LOCALE_CHANGED_EVENT, (ev) => {
          updateSnapshot(normalizeLocalePreference(ev.payload), {
            persist: false,
            broadcast: false,
          })
        }),
      )
      .then((fn) => {
        if (disposed) {
          fn()
        } else {
          unlistenTauri = fn
        }
      })
      .catch(() => {})
  }

  return () => {
    disposed = true
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('languagechange', onLanguageChange)
    unlistenTauri?.()
  }
}

/** 测试辅助：根据当前 localStorage 重新初始化内存态。生产代码不要调用。 */
export function _resetI18nForTest(preference?: LocalePreference): void {
  const pref = preference ?? getStoredLocalePreference()
  currentSnapshot = { preference: pref, locale: resolveLocale(pref) }
  applyLocaleToDocument(currentSnapshot.locale)
  emitListeners()
}
