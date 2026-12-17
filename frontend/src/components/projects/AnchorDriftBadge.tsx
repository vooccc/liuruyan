import { useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, ShieldAlert, ShieldCheck } from 'lucide-react'
import type { AnchorDriftReport } from '../../api/chat'

interface AnchorDriftBadgeProps {
  drift?: AnchorDriftReport | null
  compact?: boolean
}

const REASON_LABELS: Record<string, string> = {
  file_missing: '文件已移动或删除',
  symbol_missing: '引用符号已改名或移除',
  modified_after_memory: '文件在记忆写入后有更新',
}

/**
 * Active Drift Guard 实时锚点验真徽章：
 * - clean：展示静默绿标（代码锚点一致）；
 * - drifted / missing：展示琥珀/玫瑰告警标，点击展开具体漂移文件清单。
 */
export default function AnchorDriftBadge({ drift, compact = false }: AnchorDriftBadgeProps) {
  const [expanded, setExpanded] = useState(false)

  if (!drift || drift.status === 'none' || drift.total === 0) return null

  if (drift.status === 'clean') {
    return (
      <span
        className={`drift-guard-pill is-clean ${compact ? 'is-compact' : ''}`}
        title="Active Drift Guard 已在 <2ms 内核验本文引用的代码路径与符号，均与本地工作区一致"
      >
        <ShieldCheck size={12} />
        <span>{drift.total} 处代码锚点一致</span>
      </span>
    )
  }

  const isMissing = drift.status === 'missing'
  const issues = [
    ...drift.missing.map(item => ({ ...item, severity: 'missing' as const })),
    ...drift.drifted.map(item => ({ ...item, severity: 'drifted' as const })),
  ]

  const parts: string[] = []
  if (drift.missing.length > 0) parts.push(`${drift.missing.length} 处缺失`)
  if (drift.drifted.length > 0) parts.push(`${drift.drifted.length} 处已改`)

  return (
    <div className={`drift-guard-wrap ${compact ? 'is-compact' : ''}`}>
      <button
        type="button"
        className={`drift-guard-pill ${isMissing ? 'is-missing' : 'is-drifted'} is-clickable ${compact ? 'is-compact' : ''}`}
        onClick={() => setExpanded(v => !v)}
        title="点击查看与本地工作区发生漂移的文件路径"
      >
        {isMissing ? <ShieldAlert size={12} /> : <AlertTriangle size={12} />}
        <span>锚点漂移：{parts.join(' · ')}</span>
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
                {REASON_LABELS[item.reason || ''] || '已漂移'}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
