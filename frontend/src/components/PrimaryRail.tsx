import { memo, useEffect, useRef, useState } from 'react'
import { Moon, Settings, Sun } from 'lucide-react'
import type { Theme } from '../theme'
import { useI18n } from '../i18n'
import FeedbackModal from './FeedbackModal'

/**
 * 主视图类型
 * - companions: 伙伴（单聊）—— 日常陪伴、一对一对话
 * - roundtable: 议事厅（协作）—— 多角色协作、场景化
 */
export type PrimaryView = 'companions' | 'roundtable' | 'settings'

interface PrimaryRailProps {
  view: PrimaryView
  onChange: (next: PrimaryView) => void
  /** 进行中的协作数量（小徽标） */
  roundtableRunningCount?: number
  /** 当前主题与全局亮暗切换回调（显示在底部偏好区） */
  theme?: Theme
  onToggleTheme?: () => void
  onTopMouseDown?: (e: React.MouseEvent) => void
}

/**
 * 左侧极简 Rail。
 *
 * 视觉语言：
 *   · 顶部 Logo（线稿 Vesica Piscis + 交集斜线）= 呼应 App Icon，但克制线性
 *   · 伙伴图标 = 圆环 + 内部柔波（独处呼吸、思绪流动）
 *   · 议事厅图标 = 双圆相交轮廓（协作、多方）
 *   · 激活态 = 3px 左强调条 + 金色微光 + 图标全彩
 *   · 非激活 = 中性灰，hover 暖金柔光
 *   · 顶部 Logo 槽高度对齐全局顶栏（38px），可拖拽窗口
 */
function PrimaryRail({
  view,
  onChange,
  roundtableRunningCount = 0,
  theme = 'dark',
  onToggleTheme,
  onTopMouseDown,
}: PrimaryRailProps) {
  const { t } = useI18n()
  // 悬浮提示气泡（自实现、轻盈，不依赖 title 默认延迟）
  const [hovered, setHovered] = useState<PrimaryView | 'theme' | 'feedback' | null>(null)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  // 记住进入设置前的视图，再次点击底部设置图标或按 Ctrl+, 可平滑退回
  const lastNonSettingsViewRef = useRef<PrimaryView>('companions')

  useEffect(() => {
    if (view !== 'settings') {
      lastNonSettingsViewRef.current = view
    }
  }, [view])

  const handleToggleSettings = () => {
    onChange(view === 'settings' ? lastNonSettingsViewRef.current : 'settings')
  }

  // 键盘快捷键：Cmd/Ctrl + 1 / 2 / ,
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      if (e.key === '1') {
        e.preventDefault()
        onChange('companions')
      } else if (e.key === '2') {
        e.preventDefault()
        onChange('roundtable')
      } else if (e.key === ',') {
        e.preventDefault()
        onChange(view === 'settings' ? lastNonSettingsViewRef.current : 'settings')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onChange, view])

  return (
    <aside className="primary-rail" aria-label={t('rail.ariaLabel')}>
      {/* ===== 顶部 Logo 槽（高度对齐全局顶栏，整块可拖拽窗口） ===== */}
      <div
        className="rail-top"
        onMouseDown={onTopMouseDown}
      >
        <div className="rail-logo" aria-hidden="true">
          <RailLogoMark />
        </div>
      </div>

      {/* ===== 视图按钮区 ===== */}
      <nav className="rail-nav" aria-label={t('rail.navAriaLabel')}>
        <RailButton
          active={view === 'companions'}
          onClick={() => onChange('companions')}
          onHover={(h) => setHovered(h ? 'companions' : null)}
          showTip={hovered === 'companions'}
          label={t('rail.companions')}
          shortcut="Ctrl+1"
          icon={<CompanionsIcon active={view === 'companions'} />}
        />
        <RailButton
          active={view === 'roundtable'}
          onClick={() => onChange('roundtable')}
          onHover={(h) => setHovered(h ? 'roundtable' : null)}
          showTip={hovered === 'roundtable'}
          label={t('rail.roundtable')}
          shortcut="Ctrl+2"
          badge={roundtableRunningCount > 0 ? roundtableRunningCount : undefined}
          badgeAriaLabel={
            roundtableRunningCount > 0
              ? t('rail.runningBadge', { count: roundtableRunningCount })
              : undefined
          }
          icon={<RoundtableIcon active={view === 'roundtable'} />}
        />
      </nav>

      <div className="rail-footer">
        {onToggleTheme && (
          <RailButton
            active={false}
            onClick={onToggleTheme}
            onHover={(h) => setHovered(h ? 'theme' : null)}
            showTip={hovered === 'theme'}
            label={theme === 'dark' ? t('rail.switchToLight') : t('rail.switchToDark')}
            icon={<ThemeIcon theme={theme} />}
          />
        )}
        <RailButton
          active={feedbackOpen}
          onClick={() => setFeedbackOpen(true)}
          onHover={(h) => setHovered(h ? 'feedback' : null)}
          showTip={hovered === 'feedback' && !feedbackOpen}
          label={t('rail.feedback')}
          icon={<FeedbackIcon active={feedbackOpen} />}
        />
        <RailButton
          active={view === 'settings'}
          onClick={handleToggleSettings}
          onHover={(h) => setHovered(h ? 'settings' : null)}
          showTip={hovered === 'settings'}
          label={view === 'settings' ? t('rail.closeSettings') : t('rail.settings')}
          shortcut="Ctrl+,"
          icon={<SettingsIcon active={view === 'settings'} />}
        />
      </div>
      {feedbackOpen && <FeedbackModal onClose={() => setFeedbackOpen(false)} />}
    </aside>
  )
}

/* ========== 单个 Rail 按钮 ========== */

interface RailButtonProps {
  active: boolean
  onClick: () => void
  onHover: (hovered: boolean) => void
  showTip: boolean
  label: string
  shortcut?: string
  icon: React.ReactNode
  badge?: number
  badgeAriaLabel?: string
}

function RailButton({
  active,
  onClick,
  onHover,
  showTip,
  label,
  shortcut,
  icon,
  badge,
  badgeAriaLabel,
}: RailButtonProps) {
  return (
    <div className="rail-slot">
      <button
        type="button"
        className={`rail-btn ${active ? 'active' : ''}`}
        onClick={onClick}
        onMouseEnter={() => onHover(true)}
        onMouseLeave={() => onHover(false)}
        onFocus={() => onHover(true)}
        onBlur={() => onHover(false)}
        aria-label={label}
        aria-current={active ? 'page' : undefined}
      >
        <span className="rail-btn-accent" aria-hidden="true" />
        <span className="rail-btn-icon">{icon}</span>
        {typeof badge === 'number' && badge > 0 && (
          <span className="rail-btn-badge" aria-label={badgeAriaLabel}>
            {badge > 99 ? '99+' : badge}
          </span>
        )}
      </button>
      {showTip && (
        <span className="rail-tip" role="tooltip">
          {label}
          {shortcut && <span className="rail-tip-shortcut">{shortcut}</span>}
        </span>
      )}
    </div>
  )
}

/* ========== Logo 图标：双金环相交 + 冷色核（呼应 App Icon） ========== */
function RailLogoMark() {
  return (
    <svg viewBox="0 0 40 40" width="26" height="26" aria-hidden="true" className="rail-logo-svg">
      <defs>
        <linearGradient id="rail-logo-gold" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#f4dfb8" />
          <stop offset="50%" stopColor="#c4a77d" />
          <stop offset="100%" stopColor="#8a6c49" />
        </linearGradient>
        <radialGradient id="rail-logo-core" cx="0.5" cy="0.45" r="0.6">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="55%" stopColor="#bdddff" />
          <stop offset="100%" stopColor="#4d9fe6" />
        </radialGradient>
        <clipPath id="rail-logo-clip-left">
          <circle cx="16" cy="20" r="9" />
        </clipPath>
      </defs>
      {/* 冷色交集核 */}
      <g clipPath="url(#rail-logo-clip-left)">
        <circle cx="24" cy="20" r="9" fill="url(#rail-logo-core)" opacity="0.9" />
      </g>
      {/* 双金环 */}
      <g fill="none" stroke="url(#rail-logo-gold)" strokeWidth="2.2">
        <circle cx="16" cy="20" r="9" />
        <circle cx="24" cy="20" r="9" />
      </g>
      {/* 中心亮点 */}
      <circle cx="20" cy="20" r="1.8" fill="#ffffff" />
    </svg>
  )
}

/* ========== 图标：伙伴（圆 + 内嵌柔波） ========== */
function CompanionsIcon({ active }: { active: boolean }) {
  const stroke = active ? 2.1 : 1.9
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      {/* 圆环 */}
      <circle
        cx="12"
        cy="12"
        r="8.4"
        fill="none"
        stroke="currentColor"
        strokeWidth={active ? 1.9 : 1.6}
      />
      {/* 内部正弦波：独处时的呼吸 / 思绪流动。做得更显眼：振幅加大、线宽更粗 */}
      <path
        d="M 6 12 Q 8.5 7.8, 12 12 T 18 12"
        fill="none"
        stroke="currentColor"
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/* ========== 图标：议事厅（双圆相交·呼应 App Icon） ========== */
function RoundtableIcon({ active }: { active: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
      {active && (
        <>
          <defs>
            <clipPath id="roundtable-clip-left">
              <circle cx="9.5" cy="12" r="6.4" />
            </clipPath>
          </defs>
          <g clipPath="url(#roundtable-clip-left)">
            <circle cx="14.5" cy="12" r="6.4" fill="currentColor" opacity="0.22" />
          </g>
        </>
      )}
      <g fill="none" stroke="currentColor" strokeWidth={active ? 1.9 : 1.6}>
        <circle cx="9.5" cy="12" r="6.4" />
        <circle cx="14.5" cy="12" r="6.4" />
      </g>
    </svg>
  )
}

function FeedbackIcon({ active }: { active: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth={active ? 1.9 : 1.6}
      strokeLinecap="round" strokeLinejoin="round"
    >
      <path d="M21.5 11.5C21.5 16.25 17.25 20 12 20a10.5 10.5 0 0 1-4.1-.82L3.25 20.5l1.3-4.22A7.9 7.9 0 0 1 2.5 11.5C2.5 6.75 6.75 3 12 3s9.5 3.75 9.5 8.5Z" />
      <path d="M8 9.5h8M8 13.5h5" />
    </svg>
  )
}

/* ========== 图标：亮暗主题（线宽与底部偏好图标统一） ========== */
function ThemeIcon({ theme }: { theme: Theme }) {
  return theme === 'dark' ? (
    <Sun size={19} strokeWidth={1.65} aria-hidden="true" />
  ) : (
    <Moon size={18.5} strokeWidth={1.65} aria-hidden="true" />
  )
}

/* ========== 图标：设置（线宽与主导航图标统一） ========== */
function SettingsIcon({ active }: { active: boolean }) {
  return (
    <Settings
      size={19}
      strokeWidth={active ? 1.95 : 1.65}
      aria-hidden="true"
    />
  )
}

export default memo(PrimaryRail)
