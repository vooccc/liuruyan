import { useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, ShieldAlert, ShieldCheck } from 'lucide-react'
import type { AnchorDriftReport } from '../../api/chat'
import { useI18n } from '../../i18n'

interface AnchorDriftBadgeProps {
  drift?: AnchorDriftReport | null
  compact?: boolean
}

/**
 * Active Drift Guard 实时锚点验真徽章：
 * - clean：展示静默绿标（代码锚点一致）；
 * - drifted / missing：展示琥珀/玫瑰告警标，点击展开具体漂移文件清单。
 */
export default function AnchorDriftBadge({ drift, compact = false }: AnchorDriftBadgeProps) {
  const [expanded, setExpanded] = useState(false)
  const { t } = useI18n()

  if (!drift || drift.status === 'none' || drift.total === 0) return null

  const getReasonLabel = (reason?: string) => {
    if (reason === 'file_missing') return t('memory.drift.reason.fileMissing')
    if (reason === 'symbol_missing') return t('memory.drift.reason.symbolMissing')
    if (reason === 'modified_after_memory') return t('memory.drift.reason.modifiedAfterMemory')
    return t('memory.drift.reason.default')
  }

  if (drift.status === 'clean') {
    return (
      <span
        className={`drift-guard-pill is-clean ${compact ? 'is-compact' : ''}`}
        title={t('memory.drift.cleanTitle')}
      >
        <ShieldCheck size={12} />
        <span>{t('memory.drift.cleanLabel', { count: drift.total })}</span>
      </span>
    )
  }

  const isMissing = drift.status === 'missing'
  const issues = [
    ...drift.missing.map(item => ({ ...item, severity: 'missing' as const })),
    ...drift.drifted.map(item => ({ ...item, severity: 'drifted' as const })),
  ]

  const parts: string[] = []
  if (drift.missing.length > 0) parts.push(t('memory.drift.missingPart', { count: drift.missing.length }))
  if (drift.drifted.length > 0) parts.push(t('memory.drift.driftedPart', { count: drift.drifted.length }))

  return (
    <div className={`drift-guard-wrap ${compact ? 'is-compact' : ''}`}>
      <button
        type="button"
        className={`drift-guard-pill ${isMissing ? 'is-missing' : 'is-drifted'} is-clickable ${compact ? 'is-compact' : ''}`}
        onClick={() => setExpanded(v => !v)}
        title={t('memory.drift.driftTitle')}
      >
        {isMissing ? <ShieldAlert size={12} /> : <AlertTriangle size={12} />}
        <span>{t('memory.drift.driftLabel', { parts: parts.join(' · ') })}</span>
        {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
      </button>

      {expanded && issues.length > 0 && (
        <div className="drift-guard-drawer">
          {issues.map((item, idx) => (
            <div key={`${item.path}-${item.symbol || ''}-${idx}`} className={`drift-guard-row is-${item.severity}`}>
              <code className="drift-guard-path">
                {item.path}
                {item.symbol ? `::${item.symbol}` : ''}
              </code>
              <span className="drift-guard-reason">
                {getReasonLabel(item.reason)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
