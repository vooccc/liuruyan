import { useEffect, useId, useState } from 'react'
import { useI18n } from '../i18n'

/**
 * 官方品牌几何智核（Vesica Piscis · 精密光棱版）
 *
 * 与 public/favicon.svg 品牌规范严格一致：
 * - 标准双圆相交神圣几何（r=23, cx=38.5 / 61.5, 圆心距 D=R=23）
 * - clipPath 精确裁切杏仁形冰蓝折射透镜（AI Core）
 * - 金属暖金双环入场向心绘出，等待期沿完整闭合环滑行高光流光（周长 144.51 严格对齐，零断裂跳帧）
 * - 中心星核使用 transform-box: fill-box; transform-origin: center 精确居中呼吸
 */
export function VesicaLoadingLogo({ size = 88 }: { size?: number }) {
  const { t } = useI18n()
  const uid = useId().replace(/:/g, '')
  const goldId = `vesicaGold-${uid}`
  const specId = `vesicaSpec-${uid}`
  const lensId = `vesicaLens-${uid}`
  const clipId = `vesicaClip-${uid}`

  return (
    <div className="vesica-wrapper" style={{ width: size, height: size }}>
      <svg
        className="vesica-svg"
        viewBox="0 0 100 100"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-label={t('chatx.loading.logoAria')}
      >
        <defs>
          <linearGradient id={goldId} x1="12%" y1="4%" x2="88%" y2="96%">
            <stop offset="0%" className="vesica-gold-stop-a" />
            <stop offset="50%" className="vesica-gold-stop-b" />
            <stop offset="100%" className="vesica-gold-stop-c" />
          </linearGradient>

          <linearGradient id={specId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="100%" stopColor="#f7dfb3" stopOpacity="0.2" />
          </linearGradient>

          <radialGradient id={lensId} cx="50%" cy="44%" r="60%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.96" />
            <stop offset="40%" stopColor="#c6e4ff" className="vesica-lens-mid" />
            <stop offset="82%" stopColor="#5aa8e6" className="vesica-lens-edge" />
            <stop offset="100%" stopColor="#2a6ea8" stopOpacity="0.18" />
          </radialGradient>

          <clipPath id={clipId}>
            <circle cx="38.5" cy="50" r="23" />
          </clipPath>
        </defs>

        {/* 标准 Vesica Piscis 杏仁棱镜交集 */}
        <g className="vesica-lens" clipPath={`url(#${clipId})`}>
          <circle cx="61.5" cy="50" r="23" fill={`url(#${lensId})`} />
        </g>

        {/* 左环 + 表面高光流光 */}
        <g className="vesica-ring-group-left">
          <circle
            className="vesica-ring-draw"
            cx="38.5"
            cy="50"
            r="23"
            stroke={`url(#${goldId})`}
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          <circle
            className="vesica-spec-left"
            cx="38.5"
            cy="50"
            r="23"
            stroke={`url(#${specId})`}
            strokeWidth="2.6"
            strokeLinecap="round"
          />
        </g>

        {/* 右环 + 对称高光流光 */}
        <g className="vesica-ring-group-right">
          <circle
            className="vesica-ring-draw"
            cx="61.5"
            cy="50"
            r="23"
            stroke={`url(#${goldId})`}
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          <circle
            className="vesica-spec-right"
            cx="61.5"
            cy="50"
            r="23"
            stroke={`url(#${specId})`}
            strokeWidth="2.6"
            strokeLinecap="round"
          />
        </g>

        {/* 中心星核（精确居中无偏移） */}
        <g className="vesica-core-dot">
          <circle cx="50" cy="50" r="5" fill="#5aa8e6" opacity="0.28" />
          <circle cx="50" cy="50" r="2.4" fill="#ffffff" />
        </g>

        {/* 四向精密微锚点（呼应 favicon.svg） */}
        <g className="vesica-anchors" stroke={`url(#${goldId})`} strokeLinecap="round">
          <line x1="50" y1="15.5" x2="50" y2="20" strokeWidth="1.1" opacity="0.45" />
          <line x1="50" y1="80" x2="50" y2="84.5" strokeWidth="1.1" opacity="0.45" />
          <circle cx="50" cy="12" r="1.4" fill={`url(#${goldId})`} stroke="none" opacity="0.8" />
          <circle cx="50" cy="88" r="1.4" fill={`url(#${goldId})`} stroke="none" opacity="0.8" />
          <circle cx="9.5" cy="50" r="1.2" fill={`url(#${goldId})`} stroke="none" opacity="0.55" />
          <circle cx="90.5" cy="50" r="1.2" fill={`url(#${goldId})`} stroke="none" opacity="0.55" />
        </g>
      </svg>
    </div>
  )
}

export interface AppLoadingProps {
  /** 品牌标题，默认「柳 如 烟」；传空串则隐藏 */
  title?: string
  /** 状态副标题；若不传，则自动按启动阶段流转 */
  subtitle?: string
  /** 是否展示底部的 1.5px 精密进度轨 */
  showProgress?: boolean
  /** 可选真实进度百分比（0-100）；不传时使用克制的不确定流光 */
  progress?: number
  /** 图标尺寸，默认 88px */
  logoSize?: number
}

const DEFAULT_SUBTITLE_KEYS = [
  'chatx.loading.sub0',
  'chatx.loading.sub1',
  'chatx.loading.sub2',
  'chatx.loading.sub3',
] as const

export function AppLoading({
  title,
  subtitle,
  showProgress = true,
  progress,
  logoSize = 88,
}: AppLoadingProps) {
  const { t } = useI18n()
  const [phase, setPhase] = useState(0)

  useEffect(() => {
    if (subtitle) return

    const t1 = setTimeout(() => setPhase(1), 1400)
    const t2 = setTimeout(() => setPhase(2), 3400)
    const t3 = setTimeout(() => setPhase(3), 6500)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
      clearTimeout(t3)
    }
  }, [subtitle])

  const resolvedTitle = title === undefined ? t('chatx.loading.brandTitle') : title
  const currentSub = subtitle ?? t(DEFAULT_SUBTITLE_KEYS[phase])
  const hasDeterminateProgress = typeof progress === 'number'

  return (
    <div className="app-loading" role="status" aria-live="polite">
      <div className="app-loading-ambient" />
      <VesicaLoadingLogo size={logoSize} />

      {resolvedTitle ? <h2 className="loading-brand-title">{resolvedTitle}</h2> : null}

      <p className="loading-status-text">
        <span key={currentSub} className="loading-status-swap">{currentSub}</span>
      </p>

      {showProgress && (
        <div
          className={`loading-progress-bar ${hasDeterminateProgress ? 'is-determinate' : ''}`}
        >
          {hasDeterminateProgress ? (
            <div
              className="loading-progress-fill"
              style={{ width: `${Math.max(0, Math.min(100, progress))}%` }}
            />
          ) : null}
        </div>
      )}
    </div>
  )
}

export default AppLoading
