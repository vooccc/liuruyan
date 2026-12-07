import { Bug, PenLine, Search, Target, type LucideIcon } from 'lucide-react'
import type { ChatInputMode } from './chatInputModes'

export interface ChatEmptyStarterItem {
  id: string
  label: string
  prompt: string
  mode: ChatInputMode
  icon: LucideIcon
}

export const CHAT_EMPTY_STARTERS: ChatEmptyStarterItem[] = [
  {
    id: 'explore-repo',
    label: '读懂当前仓库',
    prompt: '帮我快速梳理当前工作区的核心目录结构和主流程：',
    mode: 'ask',
    icon: Search,
  },
  {
    id: 'fix-error',
    label: '报错排查修复',
    prompt: '帮我排查并修复下面这个报错：',
    mode: 'code',
    icon: Bug,
  },
  {
    id: 'start-goal',
    label: '启动 Goal 自驱',
    prompt: '请帮我达成以下目标：',
    mode: 'goal',
    icon: Target,
  },
  {
    id: 'polish-doc',
    label: '文档润色总结',
    prompt: '请帮我润色并提炼以下内容的核心要点：',
    mode: 'ask',
    icon: PenLine,
  },
]

interface ChatEmptyStartersProps {
  onSelect: (item: ChatEmptyStarterItem) => void
}

export default function ChatEmptyStarters({ onSelect }: ChatEmptyStartersProps) {
  return (
    <div className="chat-empty-starters" role="group" aria-label="快捷任务入口">
      {CHAT_EMPTY_STARTERS.map((item) => {
        const Icon = item.icon
        return (
          <button
            key={item.id}
            type="button"
            className="chat-empty-starter-btn"
            onClick={() => onSelect(item)}
          >
            <Icon size={13} strokeWidth={1.9} className="chat-empty-starter-icon" />
            <span>{item.label}</span>
          </button>
        )
      })}
    </div>
  )
}
