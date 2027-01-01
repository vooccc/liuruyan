import {
  Eye,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { t, type Locale, type TranslationKey } from '../i18n'

/** 会话级执行权限档位（与后端 permission_gate.py 严格对齐） */
export type ExecutionPermissionMode = 'readonly' | 'confirm' | 'auto'

/** 兼容旧类型名引用 */
export type ChatInputMode = ExecutionPermissionMode

export interface ExecutionPermissionOption {
  key: ExecutionPermissionMode
  label: string
  description: string
  accent: 'readonly' | 'confirm' | 'auto'
  icon: LucideIcon
}

export const PERMISSION_MODE_STORAGE_KEY = 'lry_execution_permission_mode'

const PERMISSION_META: ReadonlyArray<{
  key: ExecutionPermissionMode
  labelKey: TranslationKey
  descKey: TranslationKey
  accent: 'readonly' | 'confirm' | 'auto'
  icon: LucideIcon
}> = [
  {
    key: 'readonly',
    labelKey: 'chat.mode.readonly.label',
    descKey: 'chat.mode.readonly.desc',
    accent: 'readonly',
    icon: Eye,
  },
  {
    key: 'confirm',
    labelKey: 'chat.mode.confirm.label',
    descKey: 'chat.mode.confirm.desc',
    accent: 'confirm',
    icon: ShieldCheck,
  },
  {
    key: 'auto',
    labelKey: 'chat.mode.auto.label',
    descKey: 'chat.mode.auto.desc',
    accent: 'auto',
    icon: ShieldAlert,
  },
]

export function getLocalizedExecutionPermissionOptions(
  locale?: Locale,
): ExecutionPermissionOption[] {
  return PERMISSION_META.map((item) => ({
    key: item.key,
    label: t(item.labelKey, undefined, locale),
    description: t(item.descKey, undefined, locale),
    accent: item.accent,
    icon: item.icon,
  }))
}

export function getLocalizedExecutionPermissionOption(
  mode: ExecutionPermissionMode,
  locale?: Locale,
): ExecutionPermissionOption {
  const options = getLocalizedExecutionPermissionOptions(locale)
  return options.find((option) => option.key === mode) || options[2]
}

export const EXECUTION_PERMISSION_OPTIONS: ExecutionPermissionOption[] =
  getLocalizedExecutionPermissionOptions('zh-CN')

export const CHAT_INPUT_MODE_OPTIONS = EXECUTION_PERMISSION_OPTIONS

export function normalizePermissionMode(value: unknown): ExecutionPermissionMode {
  if (value === 'readonly' || value === 'confirm' || value === 'auto') {
    return value
  }
  return 'auto'
}

export function getStoredPermissionMode(): ExecutionPermissionMode {
  try {
    return normalizePermissionMode(window.localStorage.getItem(PERMISSION_MODE_STORAGE_KEY))
  } catch {
    return 'auto'
  }
}

export function saveStoredPermissionMode(mode: ExecutionPermissionMode): void {
  try {
    window.localStorage.setItem(PERMISSION_MODE_STORAGE_KEY, mode)
  } catch {
    // ignore storage errors
  }
}

export function getExecutionPermissionOption(mode: ExecutionPermissionMode): ExecutionPermissionOption {
  return getLocalizedExecutionPermissionOption(mode)
}

export const getChatInputModeOption = getExecutionPermissionOption

export interface ChatInputPlaceholderOptions {
  isEmpty?: boolean
  agentName?: string | null
  locale?: Locale
}

export function getChatInputPlaceholder(
  mode: ExecutionPermissionMode,
  options?: ChatInputPlaceholderOptions,
) {
  const locale = options?.locale
  if (options?.isEmpty) {
    const target = options.agentName?.trim()
    switch (mode) {
      case 'readonly':
        return target
          ? t('chat.placeholder.emptyReadonlyTarget', { target }, locale)
          : t('chat.placeholder.emptyReadonly', undefined, locale)
      case 'confirm':
        return target
          ? t('chat.placeholder.emptyConfirmTarget', { target }, locale)
          : t('chat.placeholder.emptyConfirm', undefined, locale)
      case 'auto':
      default:
        return target
          ? t('chat.placeholder.emptyAutoTarget', { target }, locale)
          : t('chat.placeholder.emptyAuto', undefined, locale)
    }
  }

  switch (mode) {
    case 'readonly':
      return t('chat.placeholder.activeReadonly', undefined, locale)
    case 'confirm':
      return t('chat.placeholder.activeConfirm', undefined, locale)
    case 'auto':
    default:
      return t('chat.placeholder.activeAuto', undefined, locale)
  }
}
