/**
 * Gateway 用量统计面板。
 *
 * 展示时间范围与多维度聚合 KPI、分布柱状图、延迟/流式详情表以及近期 Fallback 切换记录。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertCircle, ArrowRight, BarChart3, Loader2, RefreshCw } from 'lucide-react'
import {
  type GatewayFallbackJumpEvent,
  type GatewayUsage,
  type GatewayUsageGroupBy,
  getGatewayRecentFallbackJumps,
  getGatewayUsage,
} from '../../api/gateway'
import { useI18n, t as tGlobal } from '../../i18n'

interface Props {
  enabled: boolean
}

type RangeKey = 'today' | '7d' | '30d' | 'all'

export default function GatewayUsagePanel({ enabled }: Props) {
  const { t } = useI18n()
  const [usage, setUsage] = useState<GatewayUsage | null>(null)
  const [jumps, setJumps] = useState<GatewayFallbackJumpEvent[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [groupBy, setGroupBy] = useState<GatewayUsageGroupBy>('provider')
  const [rangeKey, setRangeKey] = useState<RangeKey>('7d')

  const dateRange = useMemo(() => computeRange(rangeKey), [rangeKey])

  const refresh = useCallback(async () => {
    if (!enabled) return
    setLoading(true)
    setError(null)
    try {
      const [u, j] = await Promise.all([
        getGatewayUsage({ groupBy, start: dateRange.start, end: dateRange.end, topN: 50 }),
        getGatewayRecentFallbackJumps(15),
      ])
      setUsage(u)
      setJumps(j)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [enabled, groupBy, dateRange.start, dateRange.end])

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!enabled) return null

  const totalCalls = usage?.total_calls ?? 0
  const totalErrors = usage?.total_errors ?? 0
  const errorRate = usage?.error_rate ?? 0
  const totalPrompt = usage?.total_prompt_tokens ?? 0
  const totalCompletion = usage?.total_completion_tokens ?? 0
  const totalTokens = usage?.total_tokens ?? 0
  const buckets = usage?.buckets ?? []
  const maxCalls = buckets.length ? Math.max(...buckets.map((b) => b.calls)) : 1
  const streamCalls = buckets.reduce((acc, b) => acc + b.stream_calls, 0)
  const streamPct = totalCalls > 0 ? Math.round((streamCalls / totalCalls) * 100) : 0
  const successRate = totalCalls > 0 ? ((1 - errorRate) * 100).toFixed(1) : null

  return (
    <>
      {/* 控制栏：时间范围分段切换 + 分组维度 + 刷新 */}
      <div className="gw-section-head">
        <div className="gw-seg-track is-sm" role="group" aria-label={t('settingsConnect.gwUsage.rangeAria')}>
          {(['today', '7d', '30d', 'all'] as RangeKey[]).map((k) => (
            <button
              key={k}
              type="button"
              className={`gw-seg-btn ${rangeKey === k ? 'is-active' : ''}`}
              onClick={() => setRangeKey(k)}
            >
              {labelOfRange(k)}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <select
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as GatewayUsageGroupBy)}
            className="gw-select"
            style={{ width: 'auto', minWidth: 126 }}
            aria-label={t('settingsConnect.gwUsage.groupByAria')}
          >
            <option value="provider">{t('settingsConnect.gwUsage.by.provider')}</option>
            <option value="model">{t('settingsConnect.gwUsage.by.model')}</option>
            <option value="token">{t('settingsConnect.gwUsage.by.token')}</option>
            <option value="day">{t('settingsConnect.gwUsage.by.day')}</option>
            <option value="endpoint">{t('settingsConnect.gwUsage.by.endpoint')}</option>
            <option value="client_ip">{t('settingsConnect.gwUsage.by.client_ip')}</option>
          </select>
          <button
            type="button"
            className="gw-btn-icon is-bordered"
            onClick={() => void refresh()}
            disabled={loading}
            title={t('settingsConnect.gwUsage.refreshAria')}
            aria-label={t('settingsConnect.gwUsage.refreshAria')}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          </button>
        </div>
      </div>

      {error && (
        <div className="gw-alert is-error">
          <AlertCircle size={14} />
          <span className="gw-alert-text">{error}</span>
          <button type="button" className="gw-btn-icon is-sm" onClick={() => setError(null)} aria-label={t('settingsConnect.gateway.closeErrorAria')}>
            ×
          </button>
        </div>
      )}

      {/* KPI 四联概览卡 */}
      {usage && (
        <div className="gw-kpi-grid">
          <div className="gw-card gw-kpi-card">
            <span className="gw-kpi-label">{t('settingsConnect.gwUsage.kpiTotalCalls')}</span>
            <span className="gw-kpi-value">{totalCalls.toLocaleString()}</span>
            <span className="gw-kpi-sub">
              {totalCalls > 0 ? t('settingsConnect.gwUsage.kpiStreamPct', { pct: streamPct }) : t('settingsConnect.gwUsage.kpiNoRequests', { range: labelOfRange(rangeKey) })}
            </span>
          </div>

          <div className="gw-card gw-kpi-card">
            <span className="gw-kpi-label">{t('settingsConnect.gwUsage.kpiSuccessRate')}</span>
            <span
              className={`gw-kpi-value ${
                successRate == null ? '' : errorRate > 0.05 ? 'is-warn' : 'is-ok'
              }`}
            >
              {successRate != null ? `${successRate}%` : '—'}
            </span>
            <span className="gw-kpi-sub">{t('settingsConnect.gwUsage.kpiErrorCalls', { count: totalErrors.toLocaleString() })}</span>
          </div>

          <div className="gw-card gw-kpi-card" title={t('settingsConnect.gwUsage.kpiInputTitle', { exact: totalPrompt.toLocaleString() })}>
            <span className="gw-kpi-label">{t('settingsConnect.gwUsage.kpiInputLabel')}</span>
            <span className="gw-kpi-value">{formatCompact(totalPrompt)}</span>
            <span className="gw-kpi-sub">{t('settingsConnect.gwUsage.kpiInputSub')}</span>
          </div>

          <div className="gw-card gw-kpi-card" title={t('settingsConnect.gwUsage.kpiOutputTitle', { total: totalTokens.toLocaleString(), completion: totalCompletion.toLocaleString() })}>
            <span className="gw-kpi-label">{t('settingsConnect.gwUsage.kpiOutputLabel')}</span>
            <span className="gw-kpi-value">{formatCompact(totalCompletion)}</span>
            <span className="gw-kpi-sub">{t('settingsConnect.gwUsage.kpiOutputSub', { total: formatCompact(totalTokens) })}</span>
          </div>
        </div>
      )}

      {/* 分布柱状图 + 可展开详细表 */}
      <section className="gw-section">
        <div className="gw-section-head">
          <span className="gw-section-title">{t('settingsConnect.gwUsage.distTitle')}</span>
          <span className="gw-section-hint">
            {labelOfRange(rangeKey)} · {labelOfDim(groupBy)}
          </span>
        </div>

        {loading && !usage ? (
          <div className="gw-card gw-loading">
            <Loader2 size={14} className="spin" />
            <span>{t('settingsConnect.gwUsage.loading')}</span>
          </div>
        ) : buckets.length === 0 ? (
          <div className="gw-card gw-empty-card">
            <div className="gw-empty-icon">
              <BarChart3 size={18} />
            </div>
            <div className="gw-empty-title">{t('settingsConnect.gwUsage.emptyTitle')}</div>
            <p className="gw-empty-desc">{t('settingsConnect.gwUsage.emptyDesc')}</p>
          </div>
        ) : (
          <div className="gw-card gw-chart-card">
            <div className="gw-chart-list">
              {buckets.map((b) => {
                const pct = (b.calls / maxCalls) * 100
                const errWidth = b.errors > 0 ? (b.errors / maxCalls) * 100 : 0
                return (
                  <div key={b.key} className="gw-bar-item">
                    <div className="gw-bar-item-head">
                      <span className="gw-bar-key" title={b.key}>
                        {b.key}
                      </span>
                      <span className="gw-bar-stat">
                        {t('settingsConnect.gwUsage.barCalls', { calls: b.calls.toLocaleString() })}
                        {b.total_tokens > 0 && (
                          <span style={{ color: 'var(--gw-text-3)' }}>
                            {' '}· {formatCompact(b.total_tokens)} tok
                          </span>
                        )}
                        {b.errors > 0 && (
                          <span style={{ color: 'var(--gw-danger)', marginLeft: 6 }}>
                            {t('settingsConnect.gwUsage.barErrors', { errors: b.errors })}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="gw-bar-track-lg">
                      <div className="gw-bar-fill-main" style={{ width: `${pct}%` }} />
                      {errWidth > 0 && (
                        <div
                          className="gw-bar-fill-err"
                          style={{ width: `${errWidth}%` }}
                          title={t('settingsConnect.gwUsage.barErrorsTitle', { errors: b.errors })}
                        />
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            <details className="gw-details">
              <summary>{t('settingsConnect.gwUsage.detailsSummary')}</summary>
              <div className="gw-table-wrap">
                <table className="gw-table">
                  <thead>
                    <tr>
                      <th>{labelOfDim(groupBy)}</th>
                      <th>{t('settingsConnect.gwUsage.colCalls')}</th>
                      <th>{t('settingsConnect.gwUsage.colErrors')}</th>
                      <th>P50 ms</th>
                      <th>P95 ms</th>
                      <th>{t('settingsConnect.gwUsage.colStream')}</th>
                      <th>Tokens</th>
                      {groupBy === 'provider' && <th>Fallback ↗ ↘</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {buckets.map((b) => (
                      <tr key={b.key}>
                        <td className="gw-mono">{b.key}</td>
                        <td>{b.calls.toLocaleString()}</td>
                        <td style={{ color: b.errors ? 'var(--gw-danger)' : undefined }}>
                          {b.errors}
                        </td>
                        <td>{b.p50_latency_ms ?? '—'}</td>
                        <td>{b.p95_latency_ms ?? '—'}</td>
                        <td>
                          {b.stream_calls}/{b.calls}
                        </td>
                        <td>{b.total_tokens.toLocaleString()}</td>
                        {groupBy === 'provider' && (
                          <td>
                            <span style={{ color: 'var(--gw-blue)' }}>↗{b.fallback_jumps_in}</span>{' '}
                            <span style={{ color: 'var(--gw-danger)' }}>↘{b.fallback_jumps_out}</span>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </div>
        )}
      </section>

      {/* 最近故障切换记录 */}
      <section className="gw-section">
        <div className="gw-section-head">
          <div className="gw-section-title-group">
            <span className="gw-section-title">{t('settingsConnect.gwUsage.jumpsTitle')}</span>
            {jumps.length > 0 && <span className="gw-count-pill">{jumps.length}</span>}
          </div>
        </div>

        <div className="gw-card is-clipped gw-divider-y">
          {jumps.length === 0 ? (
            <div style={{ padding: '14px 16px', fontSize: 12.5, color: 'var(--gw-text-3)' }}>
              {t('settingsConnect.gwUsage.jumpsEmpty')}
            </div>
          ) : (
            jumps.map((j, i) => (
              <div key={`${j.ts}-${i}`} className="gw-jump-row">
                <code className="gw-inline-code" style={{ color: 'var(--gw-text-3)' }}>
                  {formatTs(j.ts)}
                </code>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <code className="gw-inline-code">{j.from_provider}</code>
                  <ArrowRight size={12} style={{ color: 'var(--gw-text-3)' }} />
                  <code className="gw-meta-chip is-mono is-ip">{j.to_provider}</code>
                </span>
                {(j.from_status || j.from_result) && (
                  <span className="gw-pill-danger">
                    {j.from_status ? `${j.from_status}` : ''}
                    {j.from_status && j.from_result ? ' · ' : ''}
                    {j.from_result || ''}
                  </span>
                )}
                <span className="gw-mono" style={{ marginLeft: 'auto', fontSize: 11.5, color: 'var(--gw-text-3)' }}>
                  {j.model_requested}
                </span>
              </div>
            ))
          )}
        </div>
      </section>
    </>
  )
}

/* ─────────── helpers ─────────── */

function computeRange(key: RangeKey): { start?: string; end?: string } {
  if (key === 'all') return {}
  const now = new Date()
  const end = formatYmd(now)
  let start: string
  if (key === 'today') {
    start = end
  } else if (key === '7d') {
    start = formatYmd(new Date(now.getTime() - 6 * 24 * 3600 * 1000))
  } else {
    start = formatYmd(new Date(now.getTime() - 29 * 24 * 3600 * 1000))
  }
  return { start, end: `${end}T23:59:59` }
}

function formatYmd(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function formatTs(ts: string): string {
  if (!ts || ts.length < 16) return ts
  return ts.slice(0, 16).replace('T', ' ')
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toLocaleString()
}

function labelOfRange(k: RangeKey): string {
  return { today: tGlobal('settingsConnect.gwUsage.range.today'), '7d': tGlobal('settingsConnect.gwUsage.range.7d'), '30d': tGlobal('settingsConnect.gwUsage.range.30d'), all: tGlobal('settingsConnect.gwUsage.range.all') }[k]
}

function labelOfDim(d: GatewayUsageGroupBy): string {
  return {
    provider: tGlobal('settingsConnect.gwUsage.dim.provider'),
    model: tGlobal('settingsConnect.gwUsage.dim.model'),
    token: tGlobal('settingsConnect.gwUsage.dim.token'),
    day: tGlobal('settingsConnect.gwUsage.dim.day'),
    endpoint: tGlobal('settingsConnect.gwUsage.dim.endpoint'),
    client_ip: tGlobal('settingsConnect.gwUsage.dim.client_ip'),
  }[d]
}
