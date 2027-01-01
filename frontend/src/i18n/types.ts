export type Locale = 'zh-CN' | 'en-US'

export type LocalePreference = 'system' | Locale

export const SUPPORTED_LOCALES: readonly Locale[] = ['zh-CN', 'en-US'] as const

export const LOCALE_STORAGE_KEY = 'lr:locale'
export const LOCALE_CHANGED_EVENT = 'lry:locale-changed'
export const TAURI_LOCALE_CHANGED_EVENT = 'liuruyan://locale-changed'

/**
 * 默认语言偏好：英文界面尚处于渐进打磨（Beta）阶段，
 * 暂默认使用完整覆盖的简体中文；用户可随时在「外观与显示」中切到 English (Beta) 或跟随系统。
 * 待英文主干覆盖齐全后，可将此处改为 'system' 自动适配系统语言。
 */
export const DEFAULT_LOCALE_PREFERENCE: LocalePreference = 'zh-CN'

export type TranslationParams = Record<string, string | number | null | undefined>
