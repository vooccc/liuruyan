import type { Agent } from '../api/chat'
import { t as tGlobal, useI18n, type Locale } from '../i18n'
import AgentAvatar from './AgentAvatar'

interface ChatWelcomePanelProps {
  currentAgent: Agent | null
  avatarSrc: string | null
  userTitle?: string | null
  /** 兼容保留（空态快捷词已升级并迁移至底部输入框上方） */
  quickCommands?: Array<{ command: string; description: string }>
  onQuickCommand?: (command: string) => void
}

export function getWelcomeTimeGreeting(
  userTitle?: string | null,
  date: Date = new Date(),
  locale?: Locale,
): string {
  const title = userTitle?.trim() || tGlobal('chat.welcome.defaultUserTitle', undefined, locale)
  const hour = date.getHours()
  if (hour >= 5 && hour < 9) return tGlobal('chat.welcome.earlyMorning', { title }, locale)
  if (hour >= 9 && hour < 12) return tGlobal('chat.welcome.morning', { title }, locale)
  if (hour >= 12 && hour < 14) return tGlobal('chat.welcome.noon', { title }, locale)
  if (hour >= 14 && hour < 18) return tGlobal('chat.welcome.afternoon', { title }, locale)
  if (hour >= 18 && hour < 23) return tGlobal('chat.welcome.evening', { title }, locale)
  return tGlobal('chat.welcome.lateNight', { title }, locale)
}

export default function ChatWelcomePanel({
  currentAgent,
  avatarSrc,
  userTitle,
}: ChatWelcomePanelProps) {
  const { locale, t } = useI18n()
  const greeting = getWelcomeTimeGreeting(userTitle, undefined, locale)

  return (
    <div className="welcome-message">
      <div className="welcome-stage-body">
        <div className="welcome-avatar-stage">
          <div className="welcome-watermark" aria-hidden="true">
            <svg viewBox="0 0 260 170" fill="none" xmlns="http://www.w3.org/2000/svg">
              {/* 与预览版一致的几何比例：r=64, cx=104/156，内侧杏仁半宽 38px 恰好相切环抱 78px 头像环 */}
              <circle cx="104" cy="85" r="64" stroke="currentColor" strokeWidth="1.5" />
              <circle cx="156" cy="85" r="64" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </div>

          <div className="welcome-avatar-ring">
            <div className="welcome-avatar">
              <AgentAvatar
                name={currentAgent?.name}
                src={avatarSrc}
                imageClassName="welcome-avatar-img"
                plainClassName="welcome-avatar-fallback"
              />
            </div>
          </div>
        </div>
        <h2>{greeting}</h2>
        <p className="welcome-subtitle">{currentAgent?.description || t('chat.welcome.defaultSubtitle')}</p>
      </div>
    </div>
  )
}
