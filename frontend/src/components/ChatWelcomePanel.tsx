import type { Agent } from '../api/chat'
import AgentAvatar from './AgentAvatar'

interface ChatWelcomePanelProps {
  currentAgent: Agent | null
  avatarSrc: string | null
  userTitle?: string | null
  /** 兼容保留（空态快捷词已升级并迁移至底部输入框上方） */
  quickCommands?: Array<{ command: string; description: string }>
  onQuickCommand?: (command: string) => void
}

export function getWelcomeTimeGreeting(userTitle?: string | null, date: Date = new Date()): string {
  const title = userTitle?.trim() || '老板'
  const hour = date.getHours()
  if (hour >= 5 && hour < 9) return `早上好，${title}`
  if (hour >= 9 && hour < 12) return `上午好，${title}`
  if (hour >= 12 && hour < 14) return `中午好，${title}`
  if (hour >= 14 && hour < 18) return `下午好，${title}`
  if (hour >= 18 && hour < 23) return `晚上好，${title}`
  return `夜深了，${title}`
}

export default function ChatWelcomePanel({
  currentAgent,
  avatarSrc,
  userTitle,
}: ChatWelcomePanelProps) {
  const greeting = getWelcomeTimeGreeting(userTitle)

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
        <p className="welcome-subtitle">{currentAgent?.description || '有什么可以帮您的？'}</p>
      </div>
    </div>
  )
}
