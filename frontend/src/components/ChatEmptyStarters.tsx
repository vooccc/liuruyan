import { Bug, PenLine, Search, Target, type LucideIcon } from 'lucide-react'
import { t as tGlobal, useI18n, type Locale, type TranslationKey } from '../i18n'

export interface ChatEmptyStarterItem {
  id: string
  label: string
  prompt: string
  icon: LucideIcon
}

interface ChatEmptyStarterMeta {
  id: string
  labelKey: TranslationKey
  promptKey?: TranslationKey
  staticPrompt?: string
  icon: LucideIcon
}

const CHAT_EMPTY_STARTER_META: readonly ChatEmptyStarterMeta[] = [
  {
    id: 'explore-repo',
    labelKey: 'chat.starters.exploreRepo.label',
    promptKey: 'chat.starters.exploreRepo.prompt',
    icon: Search,
  },
  {
    id: 'fix-error',
    labelKey: 'chat.starters.fixError.label',
    promptKey: 'chat.starters.fixError.prompt',
    icon: Bug,
  },
  {
    id: 'start-goal',
    labelKey: 'chat.starters.startGoal.label',
    staticPrompt: '/goal ',
    icon: Target,
  },
  {
    id: 'polish-doc',
    labelKey: 'chat.starters.polishDoc.label',
    promptKey: 'chat.starters.polishDoc.prompt',
    icon: PenLine,
  },
]

export function getChatEmptyStarters(locale?: Locale): ChatEmptyStarterItem[] {
  return CHAT_EMPTY_STARTER_META.map((item) => ({
    id: item.id,
    label: tGlobal(item.labelKey, undefined, locale),
    prompt: item.promptKey ? tGlobal(item.promptKey, undefined, locale) : (item.staticPrompt ?? ''),
    icon: item.icon,
  }))
}

export const CHAT_EMPTY_STARTERS: ChatEmptyStarterItem[] = getChatEmptyStarters('zh-CN')

interface ChatEmptyStartersProps {
  onSelect: (item: ChatEmptyStarterItem) => void
}

export default function ChatEmptyStarters({ onSelect }: ChatEmptyStartersProps) {
  const { locale, t } = useI18n()
  const items = getChatEmptyStarters(locale)
  return (
    <div className="chat-empty-starters" role="group" aria-label={t('chat.starters.ariaLabel')}>
      {items.map((item) => {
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
