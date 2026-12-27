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

interface Props {
  enabled: boolean
}

type RangeKey = 'today' | '7d' | '30d' | 'all'

export default function GatewayUsagePanel({ enabled }: Props) {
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
        <div className="gw-seg-track is-sm" role="group" aria-label="统计时间范围">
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
            aria-label="统计分组维度"
          >
            <option value="provider">按服务商</option>
            <option value="model">按模型</option>
            <option value="token">按令牌</option>
            <option value="day">按日期</option>
            <option value="endpoint">按端点</option>
            <option value="client_ip">按客户端 IP</option>
          </select>
          <button
            type="button"
            className="gw-btn-icon is-bordered"
            onClick={() => void refresh()}
            disabled={loading}
            title="刷新用量统计"
            aria-label="刷新用量统计"
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          </button>
        </div>
      </div>

      {error && (
        <div className="gw-alert is-error">
          <AlertCircle size={14} />
          <span className="gw-alert-text">{error}</span>
          <button type="button" className="gw-btn-icon is-sm" onClick={() => setError(null)} aria-label="关闭错误">
            ×
          </button>
        </div>
      )}

      {/* KPI 四联概览卡 */}
      {usage && (
        <div className="gw-kpi-grid">
          <div className="gw-card gw-kpi-card">
            <span className="gw-kpi-label">总调用</span>
            <span className="gw-kpi-value">{totalCalls.toLocaleString()}</span>
            <span className="gw-kpi-sub">
              {totalCalls > 0 ? `流式请求占比 ${streamPct}%` : `${labelOfRange(rangeKey)}暂无请求`}
            </span>
          </div>

          <div className="gw-card gw-kpi-card">
            <span className="gw-kpi-label">成功率</span>
            <span
              className={`gw-kpi-value ${
                successRate == null ? '' : errorRate > 0.05 ? 'is-warn' : 'is-ok'
              }`}
            >
              {successRate != null ? `${successRate}%` : '—'}
            </span>
            <span className="gw-kpi-sub">{totalErrors.toLocaleString()} 次异常请求</span>
          </div>

          <div className="gw-card gw-kpi-card" title={`精确值：${totalPrompt.toLocaleString()}`}>
            <span className="gw-kpi-label">输入 Tokens</span>
            <span className="gw-kpi-value">{formatCompact(totalPrompt)}</span>
            <span className="gw-kpi-sub">Prompt 消耗</span>
          </div>

          <div className="gw-card gw-kpi-card" title={`总计：${totalTokens.toLocaleString()} · 输出：${totalCompletion.toLocaleString()}`}>
            <span className="gw-kpi-label">输出 Tokens</span>
            <span className="gw-kpi-value">{formatCompact(totalCompletion)}</span>
            <span className="gw-kpi-sub">总计 {formatCompact(totalTokens)}</span>
          </div>
        </div>
      )}

      {/* 分布柱状图 + 可展开详细表 */}
      <section className="gw-section">
        <div className="gw-section-head">
          <span className="gw-section-title">调用分布</span>
          <span className="gw-section-hint">
            {labelOfRange(rangeKey)} · {labelOfDim(groupBy)}
          </span>
        </div>

        {loading && !usage ? (
          <div className="gw-card gw-loading">
            <Loader2 size={14} className="spin" />
            <span>正在聚合用量数据…</span>
          </div>
        ) : buckets.length === 0 ? (
          <div className="gw-card gw-empty-card">
            <div className="gw-empty-icon">
              <BarChart3 size={18} />
            </div>
            <div className="gw-empty-title">该时间范围内暂无调用记录</div>
            <p className="gw-empty-desc">外部客户端通过网关发起请求后，调用量与 Token 统计将在此实时聚合展示。</p>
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
                        {b.calls.toLocaleString()} 次
                        {b.total_tokens > 0 && (
                          <span style={{ color: 'var(--gw-text-3)' }}>
                            {' '}· {formatCompact(b.total_tokens)} tok
                          </span>
                        )}
                        {b.errors > 0 && (
                          <span style={{ color: 'var(--gw-danger)', marginLeft: 6 }}>
                            ({b.errors} 异常)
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
                          title={`${b.errors} 次异常`}
                        />
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            <details className="gw-details">
              <summary>展开详细指标（P50 / P95 延迟、流式比例与故障切换）</summary>
              <div className="gw-table-wrap">
                <table className="gw-table">
                  <thead>
                    <tr>
                      <th>{labelOfDim(groupBy)}</th>
                      <th>调用</th>
                      <th>异常</th>
                      <th>P50 ms</th>
                      <th>P95 ms</th>
                      <th>流式</th>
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
            <span className="gw-section-title">最近故障切换记录</span>
            {jumps.length > 0 && <span className="gw-count-pill">{jumps.length}</span>}
          </div>
        </div>

        <div className="gw-card is-clipped gw-divider-y">
          {jumps.length === 0 ? (
            <div style={{ padding: '14px 16px', fontSize: 12.5, color: 'var(--gw-text-3)' }}>
              暂无切换记录，所有请求均稳定命中首选服务商。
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
  return { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部' }[k]
}

function labelOfDim(d: GatewayUsageGroupBy): string {
  return {
    provider: '服务商',
    model: '模型',
    token: '令牌',
    day: '日期',
    endpoint: '端点',
    client_ip: '客户端 IP',
  }[d]
}
