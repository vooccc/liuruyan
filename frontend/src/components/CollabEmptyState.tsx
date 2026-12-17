import { ArrowRight, Loader2 } from 'lucide-react'

interface CollabEmptyStateProps {
  loading?: boolean
  title: string
  description?: string
  tip?: string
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
        <svg viewBox="0 0 48 48" width="38" height="38">
          <g fill="none" stroke="currentColor" strokeWidth="1.35">
            <circle cx="19.5" cy="24" r="10.5" opacity="0.72" />
            <circle cx="28.5" cy="24" r="10.5" opacity="0.46" />
          </g>
        </svg>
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
