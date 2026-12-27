import '../styles/collabViews.css'
import { useId } from 'react'
import { ArrowRight, Loader2 } from 'lucide-react'

interface CollabEmptyStateProps {
  loading?: boolean
  title: string
  description?: string
  tip?: string
}

/** 议事厅空态核心徽章：严格呼应左侧导航双环母题（Vesica Piscis），以暖金金属环、冰蓝交集核与精密仪轨提升质感。 */
function CouncilEmblem() {
  const uid = useId().replace(/:/g, '')
  const goldId = `council-gold-${uid}`
  const goldFillId = `council-fill-${uid}`
  const lensId = `council-lens-${uid}`
  const clipLeftId = `council-clip-left-${uid}`

  return (
    <svg
      className="collab-empty-emblem"
      viewBox="0 0 64 64"
      width="54"
      height="54"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id={goldId} x1="10" y1="10" x2="54" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#e5c898" />
          <stop offset="48%" stopColor="#b08a54" />
          <stop offset="100%" stopColor="#77572e" />
        </linearGradient>
        <radialGradient id={goldFillId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#c4a77d" stopOpacity="0.16" />
          <stop offset="100%" stopColor="#c4a77d" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={lensId} cx="50%" cy="44%" r="58%">
          <stop offset="0%" stopColor="#e0f2fe" stopOpacity="0.65" />
          <stop offset="52%" stopColor="#60a5fa" stopOpacity="0.3" />
          <stop offset="100%" stopColor="#2563eb" stopOpacity="0.12" />
        </radialGradient>
        <clipPath id={clipLeftId}>
          <circle cx="25.5" cy="32" r="13.2" />
        </clipPath>
      </defs>

      {/* 外环精密仪轨 */}
      <circle
        cx="32"
        cy="32"
        r="24"
        stroke={`url(#${goldId})`}
        strokeWidth="0.9"
        strokeOpacity="0.32"
      />

      {/* 双环交集冰蓝智核（Vesica Piscis 焦点带） */}
      <g clipPath={`url(#${clipLeftId})`}>
        <circle cx="38.5" cy="32" r="13.2" fill={`url(#${lensId})`} />
      </g>

      {/* 双环暖金主视觉（与最左侧导航栏议事厅图标同构） */}
      <circle
        cx="25.5"
        cy="32"
        r="13.2"
        fill={`url(#${goldFillId})`}
        stroke={`url(#${goldId})`}
        strokeWidth="1.65"
        strokeOpacity="0.96"
      />
      <circle
        cx="38.5"
        cy="32"
        r="13.2"
        fill={`url(#${goldFillId})`}
        stroke={`url(#${goldId})`}
        strokeWidth="1.65"
        strokeOpacity="0.82"
      />

      {/* 外轨四向对称锚点（左右双席 + 上下刻度） */}
      <g>
        <circle cx="8" cy="32" r="3.2" className="collab-emblem-seat-bg" stroke={`url(#${goldId})`} strokeWidth="1" strokeOpacity="0.72" />
        <circle cx="8" cy="32" r="1.45" fill={`url(#${goldId})`} />

        <circle cx="56" cy="32" r="3.2" className="collab-emblem-seat-bg" stroke={`url(#${goldId})`} strokeWidth="1" strokeOpacity="0.72" />
        <circle cx="56" cy="32" r="1.45" fill={`url(#${goldId})`} />

        <circle cx="32" cy="8" r="1.35" fill={`url(#${goldId})`} fillOpacity="0.58" />
        <circle cx="32" cy="56" r="1.35" fill={`url(#${goldId})`} fillOpacity="0.58" />
      </g>

      {/* 交汇中心四芒星核 */}
      <path
        d="M32 26.8L33.35 30.65L37.2 32L33.35 33.35L32 37.2L30.65 33.35L26.8 32L30.65 30.65L32 26.8Z"
        fill={`url(#${goldId})`}
      />
      <circle cx="32" cy="32" r="1.25" fill="#ffffff" fillOpacity="0.94" />
    </svg>
  )
}

export default function CollabEmptyState({
  loading = false,
  title,
  description,
  tip,
}: CollabEmptyStateProps) {
  if (loading) {
    return (
      <div className="collab-empty-state">
        <Loader2 size={20} className="animate-spin collab-accent-icon" />
        <p>{title}</p>
      </div>
    )
  }

  return (
    <div className="collab-empty-state">
      <div className="collab-empty-icon" aria-hidden="true">
        <CouncilEmblem />
      </div>
      <p className="collab-empty-title">{title}</p>
      {description && <p className="collab-empty-desc">{description}</p>}
      {tip && (
        <div className="collab-empty-tip">
          <ArrowRight size={12} className="collab-accent-icon" />
          <span>{tip}</span>
        </div>
      )}
    </div>
  )
}
