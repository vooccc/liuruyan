import {
  Code2,
  MessageSquareText,
  Target,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

export type ChatInputMode = 'code' | 'ask' | 'goal'

export interface ChatInputModeOption {
  key: ChatInputMode
  label: string
  description: string
  accent: string
  icon: LucideIcon
}

export const CHAT_INPUT_MODE_OPTIONS: ChatInputModeOption[] = [
  {
    key: 'ask',
    label: 'Ask',
    description: '只回答与分析，不主动进入后台执行',
    accent: 'ask',
    icon: MessageSquareText,
  },
  {
    key: 'code',
    label: 'Code',
    description: '默认编码模式，可直接执行与修改',
    accent: 'code',
    icon: Code2,
  },
  {
    key: 'goal',
    label: 'Goal',
    description: '目标自驱模式，自主推演、执行并自检直到完成',
    accent: 'goal',
    icon: Target,
  },
]

export function getChatInputModeOption(mode: ChatInputMode) {
  return CHAT_INPUT_MODE_OPTIONS.find((option) => option.key === mode) || CHAT_INPUT_MODE_OPTIONS[0]
}

export interface ChatInputPlaceholderOptions {
  isEmpty?: boolean
  agentName?: string | null
}

export function getChatInputPlaceholder(
  mode: ChatInputMode,
  options?: ChatInputPlaceholderOptions,
) {
  if (options?.isEmpty) {
    const target = options.agentName?.trim()
    switch (mode) {
      case 'ask':
        return target
          ? `向${target}提问、排查或梳理思路，支持 @ 引用项目上下文...`
          : '提问、排查或梳理思路，支持 @ 引用项目上下文...'
      case 'goal':
        return target
          ? `输入要达成的目标，${target}将自主推演、执行并自检直到完成...`
          : '输入要达成的目标，AI将自主推演、执行并自检直到完成...'
      case 'code':
      default:
        return target
          ? `向${target}下达任务，输入 @ 引用文件，/ 调用指令或工作流...`
          : '输入任务或问题，@ 引用文件，/ 调用指令或工作流...'
    }
  }

  switch (mode) {
    case 'ask':
      return '先提问、排查或澄清目标，这一模式会保持主对话直答...'
    case 'goal':
      return '🎯 输入要达成的目标，AI将自主推演、执行并自检直到完成...'
    case 'code':
    default:
      return '继续在主聊天工作台输入消息...'
  }
}
