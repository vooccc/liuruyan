import {
  Eye,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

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

export const EXECUTION_PERMISSION_OPTIONS: ExecutionPermissionOption[] = [
  {
    key: 'readonly',
    label: '只读分析',
    description: '仅读取文件与分析回答，拦截写文件与终端命令',
    accent: 'readonly',
    icon: Eye,
  },
  {
    key: 'confirm',
    label: '变更前确认',
    description: '修改文件或执行命令前先弹窗征询你的批准',
    accent: 'confirm',
    icon: ShieldCheck,
  },
  {
    key: 'auto',
    label: '自动执行',
    description: '工作区内直接执行与验证，仍受 Guardian 红区保护',
    accent: 'auto',
    icon: ShieldAlert,
  },
]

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
  return (
    EXECUTION_PERMISSION_OPTIONS.find((option) => option.key === mode)
    || EXECUTION_PERMISSION_OPTIONS[2]
  )
}

export const getChatInputModeOption = getExecutionPermissionOption

export interface ChatInputPlaceholderOptions {
  isEmpty?: boolean
  agentName?: string | null
}

export function getChatInputPlaceholder(
  mode: ExecutionPermissionMode,
  options?: ChatInputPlaceholderOptions,
) {
  if (options?.isEmpty) {
    const target = options.agentName?.trim()
    switch (mode) {
      case 'readonly':
        return target
          ? `当前为只读分析，向${target}提问或梳理代码，@ 引用文件或召唤伙伴...`
          : '当前为只读分析，提问或梳理代码，@ 引用文件或召唤伙伴...'
      case 'confirm':
        return target
          ? `变更前将征询你的确认，向${target}下达任务，@ 引用文件或召唤伙伴，/ 调用指令...`
          : '变更前将征询你的确认，输入任务或问题，@ 引用文件或召唤伙伴，/ 调用指令...'
      case 'auto':
      default:
        return target
          ? `向${target}下达任务，输入 @ 引用文件或召唤伙伴，/ 调用指令或工作流...`
          : '输入任务或问题，@ 引用文件或召唤伙伴，/ 调用指令或工作流...'
    }
  }

  switch (mode) {
    case 'readonly':
      return '继续提问或分析（当前为只读模式，不修改文件）...'
    case 'confirm':
      return '继续对话（修改文件或执行命令前会先确认）...'
    case 'auto':
    default:
      return '继续在主聊天工作台输入消息...'
  }
}
