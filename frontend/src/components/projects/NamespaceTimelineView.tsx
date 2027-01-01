import { useState } from 'react'
import { Search, ChevronDown, ChevronRight } from 'lucide-react'
import { TimelineEntry } from '../../api/chat'
import { useI18n } from '../../i18n'

interface NamespaceTimelineViewProps {
  entries: TimelineEntry[]
  total: number
  loading?: boolean
  searchQuery: string
  onSearchChange: (q: string) => void
  onLoadMore: () => void
}

function formatTimelineTime(ts?: string): string {
  if (!ts) return ''
  return ts.replace('T', ' ').slice(0, 16)
}

/**
 * 事件溯源视图：完整呈现 event / decision / cognition / detail / tags / temperature / session_id，
 * 支持关键词检索与分页加载更多。
 */
export default function NamespaceTimelineView({
  entries,
  total,
  loading = false,
  searchQuery,
  onSearchChange,
  onLoadMore,
}: NamespaceTimelineViewProps) {
  const [expandedDetails, setExpandedDetails] = useState<Record<number, boolean>>({})
  const { t } = useI18n()

  function getTempMeta(temp?: string): { text: string; cls: string } | undefined {
    if (temp === 'burning') return { text: t('memory.projects.timeline.temp.burning'), cls: 'is-burning' }
    if (temp === 'warm') return { text: t('memory.projects.timeline.temp.warm'), cls: 'is-warm' }
    if (temp === 'cold') return { text: t('memory.projects.timeline.temp.cold'), cls: 'is-cold' }
    return undefined
  }

  function toggleDetail(idx: number) {
    setExpandedDetails(prev => ({ ...prev, [idx]: !prev[idx] }))
  }

  return (
    <div className="ns-timeline-wrap">
      <div className="ns-timeline-toolbar">
        <div className="ns-search-box">
          <Search size={13} />
          <input
            className="namespace-new-input"
            value={searchQuery}
            onChange={e => onSearchChange(e.target.value)}
            placeholder={t('memory.projects.timeline.searchPlaceholder')}
          />
        </div>
        <span className="ns-timeline-count">
          {t('memory.projects.timeline.loadedCount', { loaded: entries.length, total })}
        </span>
      </div>

      {entries.length === 0 ? (
        <div className="empty-state" style={{ padding: '28px 16px' }}>
          <p>{loading ? t('memory.projects.timeline.loading') : searchQuery ? t('memory.projects.timeline.emptySearch') : t('memory.projects.timeline.empty')}</p>
        </div>
      ) : (
        <div className="reflections-list">
          {entries.map((entry, idx) => {
            const tempMeta = entry.temperature ? getTempMeta(String(entry.temperature)) : undefined
            const hasDecision = Boolean(entry.decision && String(entry.decision).trim() && entry.decision !== '无')
            const hasCognition = Boolean(entry.cognition && String(entry.cognition).trim())
            const hasDetail = Boolean(entry.detail && String(entry.detail).trim())
            const tags = Array.isArray(entry.tags) ? entry.tags : []
            const isExpanded = Boolean(expandedDetails[idx])

            return (
              <div key={`${entry.ts || ''}-${idx}`} className="reflection-item-card ns-tl-card">
                <div className="reflection-item-header">
                  <div className="ns-tl-title-row">
                    {tempMeta && (
                      <span className={`ns-temp-pill ${tempMeta.cls}`}>{tempMeta.text}</span>
                    )}
                    {entry.topic && (
                      <span className="ns-topic-badge" title={t('memory.projects.timeline.topicBadgeTitle', { topic: String(entry.topic) })}>
                        {String(entry.topic)}
                      </span>
                    )}
                    <span className="reflection-item-title">{String(entry.event ?? t('memory.projects.timeline.untitledEvent'))}</span>
                  </div>
                  <span className="ns-tl-ts">{formatTimelineTime(entry.ts)}</span>
                </div>

                {hasDecision && (
                  <div className="ns-tl-field">
                    <span className="ns-tl-label">{t('memory.projects.timeline.decisionLabel')}</span>
                    <span className="ns-tl-val">{String(entry.decision)}</span>
                  </div>
                )}

                {hasCognition && (
                  <div className="ns-tl-field">
                    <span className="ns-tl-label">{t('memory.projects.timeline.cognitionLabel')}</span>
                    <span className="ns-tl-val">{String(entry.cognition)}</span>
                  </div>
                )}

                {hasDetail && (
                  <div className="ns-tl-detail-block">
                    <button
                      type="button"
                      className="ns-tl-detail-toggle"
                      onClick={() => toggleDetail(idx)}
                    >
                      {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span>{isExpanded ? t('memory.projects.timeline.collapseDetail') : t('memory.projects.timeline.expandDetail')}</span>
                    </button>
                    {isExpanded && (
                      <pre className="reflection-item-body ns-tl-detail-body">{String(entry.detail)}</pre>
                    )}
                  </div>
                )}

                {(tags.length > 0 || entry.session_id) && (
                  <div className="ns-tl-footer">
                    <div className="ns-tl-tags">
                      {tags.map((tag, ti) => (
                        <span key={ti} className="ns-alias-chip">{String(tag)}</span>
                      ))}
                    </div>
                    {entry.session_id && (
                      <span className="ns-tl-session" title={t('memory.projects.timeline.sessionTitle', { id: String(entry.session_id) })}>
                        {t('memory.projects.timeline.sessionShort', { id: String(entry.session_id).slice(0, 8) })}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {entries.length < total && (
        <div className="ns-timeline-more">
          <button className="text-btn" onClick={onLoadMore} disabled={loading}>
            {loading ? t('memory.projects.timeline.loadingMore') : t('memory.projects.timeline.loadMore', { remaining: total - entries.length })}
          </button>
        </div>
      )}
    </div>
  )
}
