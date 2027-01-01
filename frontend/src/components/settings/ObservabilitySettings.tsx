/**
 * 设置 → 运行观测（ObservabilitySettings）
 *
 * 统一的系统级运行观测工作台，收纳四大模块：
 *   1. Token 用量：今日实时消耗、较昨日变化、每日/每小时堆叠趋势图、按模型/角色/日分布
 *   2. 工具调用：KPI 概览、样本窗口切换、搜索/异常筛选、全列方向排序、点击行展开错误与修复详情、未注册一键清理
 *   3. 运行洞察：健康分排行、按角色调用画像（per_agent=true）、分级问题与可执行建议
 *   4. 缓存命中：Prompt Cache 命中率、多样本窗口、估算节省、Agent × Model 切片
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Coins,
  Database,
  Flame,
  Gauge,
  Lightbulb,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  TrendingDown,
  TrendingUp,
  Users,
  Wrench,
  Zap,
} from 'lucide-react'
import { API_BASE } from '../../api/base'
import { getAgentsLocal } from '../../api/chat'
import {
  fetchPromptCacheStats,
  type PromptCacheSummary,
  type PromptCacheSummarySlot,
} from '../../api/cacheStats'
import {
  fetchTokenUsageStats,
  formatTokenCount,
  formatTokenExact,
  type DailyTokenUsagePoint,
  type HourlyTokenUsagePoint,
  type TokenUsageRange,
  type TokenUsageStatsResponse,
} from '../../api/tokenUsage'
import { useDailyTokenStore } from '../../stores/dailyTokenStore'
import { useAlertDialog, useConfirmDialog } from '../ConfirmDialog'
import './ObservabilitySettings.css'
import { useI18n, t as tGlobal } from '../../i18n'

/* ========================================================================
   Types
   ======================================================================== */

export type ObservabilitySubTab = 'tokens' | 'tools' | 'insights' | 'cache'

interface ObservabilitySettingsProps {
  initialSubTab?: ObservabilitySubTab
  /** 每次由外部显式导航触发时递增，确保从顶栏胶囊跳入时切到目标子页 */
  subTabNonce?: number
}

interface ToolStats {
  total_calls: number
  success_rate: string
  failure_rate: string
  json_repair_rate: string
  json_repair_layers: Record<number, number>
  retry_distribution: Record<string, string>
  error_types: Record<string, number>
  avg_execution_time_ms: number | null
}

type StatsData = Record<string, ToolStats>
type SortField = 'name' | 'calls' | 'success' | 'time' | 'repair' | 'errors'
type SortOrder = 'asc' | 'desc'
type ToolFilter = 'all' | 'errors' | 'repaired' | 'orphan'
type ToolWindow = '100' | '500' | 'all'

interface HealthRow {
  tool: string
  total_calls: number
  success_rate: number
  failure_count: number
  health_score: number
  avg_time_ms: number | null
  p95_time_ms: number | null
}

interface InsightIssue {
  severity: 'critical' | 'warning' | 'info'
  category: string
  tool: string
  title: string
  detail: string
  suggestion: string
  metric: Record<string, unknown>
}

interface PerAgentInsight {
  total_calls: number
  success_rate: number
  top_tools: Array<{ tool: string; count: number }>
  top_errors: Array<{ error_type: string; count: number }>
}

interface InsightsData {
  summary: {
    total_calls: number
    tools_observed: number
    overall_success_rate: number
    issues_count: number
    issues_by_severity: Record<string, number>
    issues_by_category: Record<string, number>
    message?: string
  }
  health: HealthRow[]
  issues: InsightIssue[]
  per_agent?: Record<string, PerAgentInsight>
}

const CATEGORY_LABELS: Record<string, string> = {
  get low_success() { return tGlobal('settingsOps.obs.category.low_success') },
  get json_repair() { return tGlobal('settingsOps.obs.category.json_repair') },
  get slow() { return tGlobal('settingsOps.obs.category.slow') },
  get streak_fail() { return tGlobal('settingsOps.obs.category.streak_fail') },
  get regression() { return tGlobal('settingsOps.obs.category.regression') },
  get cold() { return tGlobal('settingsOps.obs.category.cold') },
}

const RANGE_OPTIONS: Array<{ value: TokenUsageRange; label: string }> = [
  { value: 'today', get label() { return tGlobal('settingsOps.obs.range.today') } },
  { value: '7d', get label() { return tGlobal('settingsOps.obs.range.7d') } },
  { value: '14d', get label() { return tGlobal('settingsOps.obs.range.14d') } },
  { value: '30d', get label() { return tGlobal('settingsOps.obs.range.30d') } },
  { value: 'all', get label() { return tGlobal('settingsOps.obs.range.all') } },
]

function buildAgentNameMap(): Record<string, string> {
  const map: Record<string, string> = {}
  try {
    for (const a of getAgentsLocal()) {
      map[a.id] = a.name
    }
  } catch { /* localStorage 不可用时回退 id */ }
  return map
}

function jumpToSettingsTab(tab: string) {
  try {
    window.dispatchEvent(new CustomEvent('lry:open-settings', { detail: { tab } }))
  } catch { /* ignore */ }
}

/* ========================================================================
   Root Workbench Component
   ======================================================================== */

export default function ObservabilitySettings({
  initialSubTab = 'tokens',
  subTabNonce,
}: ObservabilitySettingsProps) {
  const { t: tr } = useI18n()
  const [tab, setTab] = useState<ObservabilitySubTab>(initialSubTab)
  const [insightBadge, setInsightBadge] = useState<{ count: number; critical: number }>({
    count: 0,
    critical: 0,
  })
  const agentNameMap = useMemo(() => buildAgentNameMap(), [])
  const handleInsightsSummaryLoaded = useCallback((critical: number, warning: number) => {
    const count = critical + warning
    setInsightBadge((prev) =>
      prev.count === count && prev.critical === critical ? prev : { count, critical },
    )
  }, [])

  useEffect(() => {
    if (initialSubTab) {
      setTab(initialSubTab)
    }
  }, [initialSubTab, subTabNonce])

  // 轻拉一次洞察摘要，用于给「运行洞察」Tab 展示未处理的严重/警告问题角标
  useEffect(() => {
    let cancelled = false
    fetch(`${API_BASE}/tools/stats/insights`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: InsightsData | null) => {
        if (cancelled || !d?.summary) return
        const sev = d.summary.issues_by_severity || {}
        const critical = Number(sev.critical) || 0
        const warning = Number(sev.warning) || 0
        setInsightBadge({ count: critical + warning, critical })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  return (
    <div className="obs-wb">
      <div className="obs-wb-chrome">
        <header className="obs-wb-header">
          <div className="obs-wb-header-lead">
            <h1>{tr('settingsOps.obs.title')}</h1>
            <span className="obs-wb-live-status" title={tr('settingsOps.obs.liveTitle')}>
              <span className="obs-wb-live-dot" aria-hidden="true" />
              {tr('settingsOps.obs.liveStatus')}
            </span>
          </div>
        </header>

        <nav className="obs-wb-tabs" role="tablist" aria-label={tr('settingsOps.obs.tabsAria')}>
          <TabBtn
            label={tr('settingsOps.obs.tab.tokens')}
            icon={<Flame size={14} strokeWidth={1.85} />}
            active={tab === 'tokens'}
            onClick={() => setTab('tokens')}
          />
          <TabBtn
            label={tr('settingsOps.obs.tab.tools')}
            icon={<BarChart3 size={14} strokeWidth={1.85} />}
            active={tab === 'tools'}
            onClick={() => setTab('tools')}
          />
          <TabBtn
            label={tr('settingsOps.obs.tab.insights')}
            icon={<Lightbulb size={14} strokeWidth={1.85} />}
            active={tab === 'insights'}
            badge={insightBadge.count}
            badgeCritical={insightBadge.critical > 0}
            onClick={() => setTab('insights')}
          />
          <TabBtn
            label={tr('settingsOps.obs.tab.cache')}
            icon={<Gauge size={14} strokeWidth={1.85} />}
            active={tab === 'cache'}
            onClick={() => setTab('cache')}
          />
        </nav>
      </div>

      <div className="obs-wb-body">
        {tab === 'tokens' && <TokenUsageTab agentNameMap={agentNameMap} />}
        {tab === 'tools' && <ToolStatsTab />}
        {tab === 'insights' && (
          <InsightsTab
            agentNameMap={agentNameMap}
            onSummaryLoaded={handleInsightsSummaryLoaded}
          />
        )}
        {tab === 'cache' && <CacheTab agentNameMap={agentNameMap} />}
      </div>
    </div>
  )
}

function TabBtn({
  label,
  icon,
  active,
  onClick,
  badge,
  badgeCritical,
}: {
  label: string
  icon: React.ReactNode
  active: boolean
  onClick: () => void
  badge?: number
  badgeCritical?: boolean
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className={`obs-wb-tab ${active ? 'active' : ''}`}
      onClick={onClick}
    >
      <span className="obs-wb-tab-icon">{icon}</span>
      <span>{label}</span>
      {badge !== undefined && badge > 0 && (
        <span className={`obs-wb-tab-badge ${badgeCritical ? 'is-critical' : 'is-warn'}`}>
          {badge}
        </span>
      )}
    </button>
  )
}

/* ========================================================================
   Tab 1: Token 用量（每日趋势 + 今日实时 + 按模型/角色分布）
   ======================================================================== */

function TokenUsageTab({ agentNameMap }: { agentNameMap: Record<string, string> }) {
  const { t: tr } = useI18n()
  const [range, setRange] = useState<TokenUsageRange>('14d')
  const [data, setData] = useState<TokenUsageStatsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [breakdownTab, setBreakdownTab] = useState<'models' | 'agents' | 'daily'>('models')
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)

  const lastTickAt = useDailyTokenStore((s) => s.lastTickAt)
  const refreshTimerRef = useRef<number | null>(null)

  const load = useCallback(async (targetRange: TokenUsageRange) => {
    setLoading(true)
    setError(null)
    try {
      const resp = await fetchTokenUsageStats(targetRange)
      setData(resp)
      setSelectedIndex(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('settingsOps.obs.tokens.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(range)
  }, [load, range])

  // 当后台收到新的实时 token 增量事件时，轻防抖自动刷新当前趋势图，保证所见即最新
  useEffect(() => {
    if (!lastTickAt) return
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = window.setTimeout(() => {
      void load(range)
      refreshTimerRef.current = null
    }, 600)
    return () => {
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current)
    }
  }, [lastTickAt, load, range])

  const isTodayMode = range === 'today'
  const chartBars = useMemo(() => {
    if (!data) return []
    if (isTodayMode) {
      return data.hourly_today.map((h: HourlyTokenUsagePoint) => {
        const cacheDenom = h.cache_read + h.input_tokens + h.cache_create
        return {
          key: h.label,
          shortLabel: tr('settingsOps.obs.tokens.hourShort', { hour: String(h.hour).padStart(2, '0') }),
          showBaseTick: h.hour % 4 === 0 || h.hour === 23,
          isMinorTick: h.hour % 4 !== 0,
          fullLabel: tr('settingsOps.obs.tokens.hourRange', { start: h.label, hour: String(h.hour).padStart(2, '0') }),
          call_count: h.call_count,
          input_tokens: h.input_tokens,
          output_tokens: h.output_tokens,
          cache_read: h.cache_read,
          cache_create: h.cache_create,
          total_tokens: h.total_tokens,
          hit_ratio: cacheDenom > 0 ? h.cache_read / cacheDenom : null,
        }
      })
    }
    const len = data.daily.length
    const stride = len <= 15 ? 1 : len <= 31 ? 5 : Math.ceil(len / 7)
    return data.daily.map((d: DailyTokenUsagePoint, idx: number) => {
      const md = d.date.slice(5) // MM-DD
      const isLast = idx === len - 1
      const distFromEnd = len - 1 - idx
      const showBaseTick =
        stride === 1
          ? true
          : isLast || (idx % stride === 0 && distFromEnd >= Math.ceil(stride * 0.6))
      const cacheDenom = d.cache_read + d.input_tokens + d.cache_create
      return {
        key: d.date,
        shortLabel: md,
        showBaseTick,
        isMinorTick: stride === 1 ? idx % 2 === 1 && !isLast : !showBaseTick,
        fullLabel: d.date === data.today.date ? tr('settingsOps.obs.tokens.dateToday', { date: d.date }) : d.date,
        call_count: d.call_count,
        input_tokens: d.input_tokens,
        output_tokens: d.output_tokens,
        cache_read: d.cache_read,
        cache_create: d.cache_create,
        total_tokens: d.total_tokens,
        hit_ratio: cacheDenom > 0 ? d.hit_ratio : null,
      }
    })
  }, [data, isTodayMode])

  const peakInfo = useMemo(() => {
    let maxVal = 0
    let peakIdx = -1
    for (let i = 0; i < chartBars.length; i++) {
      if (chartBars[i].total_tokens > maxVal) {
        maxVal = chartBars[i].total_tokens
        peakIdx = i
      }
    }
    return { maxVal, peakIdx }
  }, [chartBars])

  const axisScale = useMemo(() => computeNiceAxisScale(peakInfo.maxVal), [peakInfo.maxVal])

  const activeIndex = useMemo(() => {
    if (chartBars.length === 0) return -1
    if (selectedIndex !== null && chartBars[selectedIndex]) return selectedIndex
    for (let i = chartBars.length - 1; i >= 0; i--) {
      if (chartBars[i].total_tokens > 0) return i
    }
    return chartBars.length - 1
  }, [chartBars, selectedIndex])

  const activeBar = activeIndex >= 0 ? chartBars[activeIndex] ?? null : null

  const avgLinePct = useMemo(() => {
    if (isTodayMode || !data || axisScale.ceiling <= 0) return null
    const avg = data.range_totals.avg_daily_tokens
    if (avg <= 0 || avg >= axisScale.ceiling * 0.96) return null
    const pct = (avg / axisScale.ceiling) * 100
    return pct >= 6 ? pct : null
  }, [isTodayMode, data, axisScale.ceiling])

  const todayVsYesterday = useMemo(() => {
    if (!data) return null
    const t = data.today.total_tokens
    const y = data.yesterday.total_tokens
    if (t === 0 && y > 0) {
      return { text: tr('settingsOps.obs.tokens.deltaNoneToday'), tone: 'neutral' as const }
    }
    if (y === 0) {
      return t > 0
        ? { text: tr('settingsOps.obs.tokens.deltaNoneYesterday'), tone: 'neutral' as const }
        : { text: tr('settingsOps.obs.tokens.deltaNoUsage'), tone: 'neutral' as const }
    }
    const diffPct = ((t - y) / y) * 100
    const rounded = Math.round(Math.abs(diffPct))
    if (rounded === 0) return { text: tr('settingsOps.obs.tokens.deltaFlat'), tone: 'neutral' as const }
    return diffPct > 0
      ? { text: tr('settingsOps.obs.tokens.deltaUp', { pct: rounded }), tone: 'up' as const }
      : { text: tr('settingsOps.obs.tokens.deltaDown', { pct: rounded }), tone: 'down' as const }
  }, [data])

  const hasAnyCacheCreate = useMemo(
    () =>
      Boolean(
        data &&
          (data.range_totals.cache_create > 0 || chartBars.some((b) => b.cache_create > 0)),
      ),
    [data, chartBars],
  )

  const rangeLabel = RANGE_OPTIONS.find((r) => r.value === range)?.label ?? range

  return (
    <div className="obs-wb-pane">
      {/* 顶部控制条 */}
      <div className="obs-wb-toolbar">
        <div className="obs-wb-seg" role="group" aria-label={tr('settingsOps.obs.tokens.rangeAria')}>
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`obs-wb-seg-btn ${range === opt.value ? 'active' : ''}`}
              onClick={() => setRange(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="obs-wb-toolbar-right">
          <button
            type="button"
            className="obs-wb-btn"
            onClick={() => {
              void load(range)
              void useDailyTokenStore.getState().refreshToday()
            }}
            disabled={loading}
          >
            <RefreshCw size={12.5} strokeWidth={1.9} className={loading ? 'obs-wb-spin' : undefined} />
            {tr('settingsOps.common.refresh')}
          </button>
        </div>
      </div>

      {error && <ErrorBanner text={error} />}

      {!data && !loading && !error && (
        <EmptyState
          icon={<Flame size={26} strokeWidth={1.6} />}
          text={tr('settingsOps.obs.tokens.emptyText')}
          hint={tr('settingsOps.obs.tokens.emptyHint')}
        />
      )}

      {data && (
        <>
          {/* 一体化细线 KPI 总览条（零碎框、基线严齐、主次分明） */}
          <section className="obs-kpi-strip" aria-label={tr('settingsOps.obs.tokens.kpiAria')}>
            <div className={`obs-kpi-cell ${data.today.total_tokens > 0 ? 'is-featured' : ''}`}>
              <div className="obs-kpi-head">
                <span className="obs-kpi-label">
                  <Flame size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tokens.kpiToday')}
                </span>
              </div>
              <div className="obs-kpi-figure-row">
                <span
                  className={`obs-kpi-val ${data.today.total_tokens === 0 ? 'is-muted' : ''}`}
                  title={`${formatTokenExact(data.today.total_tokens)} tokens`}
                >
                  <MetricNumber value={formatTokenCount(data.today.total_tokens)} />
                </span>
                {todayVsYesterday && (
                  <span className={`obs-wb-delta tone-${todayVsYesterday.tone}`}>
                    {todayVsYesterday.tone === 'up' && <TrendingUp size={10.5} />}
                    {todayVsYesterday.tone === 'down' && <TrendingDown size={10.5} />}
                    {todayVsYesterday.text}
                  </span>
                )}
              </div>
              <div className="obs-kpi-sub">
                {tr('settingsOps.obs.tokens.kpiTodaySub', { calls: data.today.call_count.toLocaleString(), sessions: data.today.active_sessions, yesterday: formatTokenCount(data.yesterday.total_tokens) })}
              </div>
            </div>

            <div className="obs-kpi-cell">
              <div className="obs-kpi-head">
                <span className="obs-kpi-label">
                  <Coins size={13} strokeWidth={1.85} /> {rangeLabel}{tr('settingsOps.obs.tokens.colTotal')}
                </span>
              </div>
              <div className="obs-kpi-figure-row">
                <span
                  className="obs-kpi-val"
                  title={tr('settingsOps.obs.tokens.kpiRangeTitle', { exact: formatTokenExact(data.range_totals.total_tokens), input: formatTokenCount(data.range_totals.input_tokens), cacheRead: formatTokenCount(data.range_totals.cache_read), output: formatTokenCount(data.range_totals.output_tokens) })}
                >
                  <MetricNumber value={formatTokenCount(data.range_totals.total_tokens)} />
                </span>
              </div>
              <CompositionBar
                input={data.range_totals.input_tokens}
                output={data.range_totals.output_tokens}
                cacheRead={data.range_totals.cache_read}
                cacheCreate={data.range_totals.cache_create}
              />
              <div className="obs-kpi-sub">
                {tr('settingsOps.obs.tokens.kpiRangeSub', { input: formatTokenCount(data.range_totals.input_tokens), output: formatTokenCount(data.range_totals.output_tokens) })}
              </div>
            </div>

            <div className="obs-kpi-cell">
              <div className="obs-kpi-head">
                <span className="obs-kpi-label">
                  <Activity size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tokens.kpiAvgDaily')}
                </span>
              </div>
              <div className="obs-kpi-figure-row">
                <span className="obs-kpi-val">
                  <MetricNumber value={formatTokenCount(data.range_totals.avg_daily_tokens)} />
                </span>
              </div>
              <div className="obs-kpi-sub">
                {tr('settingsOps.obs.tokens.kpiAvgDailySub', { days: data.range_totals.active_days, calls: data.range_totals.call_count.toLocaleString() })}
              </div>
            </div>

            <div className="obs-kpi-cell">
              <div className="obs-kpi-head">
                <span className="obs-kpi-label">
                  <Sparkles size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tokens.kpiCache')}
                </span>
              </div>
              <div className="obs-kpi-figure-row">
                <span
                  className={`obs-kpi-val ${
                    data.range_totals.hit_ratio >= 0.65
                      ? 'is-good'
                      : data.range_totals.hit_ratio >= 0.4
                        ? 'is-warn'
                        : ''
                  }`}
                >
                  <MetricNumber value={`${(data.range_totals.hit_ratio * 100).toFixed(1)}%`} />
                </span>
              </div>
              <div className="obs-kpi-sub">
                {tr('settingsOps.obs.tokens.kpiCacheSub', { cacheRead: formatTokenCount(data.range_totals.cache_read), savings: formatTokenCount(data.range_totals.estimated_savings_tokens) })}
              </div>
            </div>
          </section>

          {/* 精密趋势柱状图面板 */}
          <section className="obs-ins-panel obs-chart-panel">
            <div className="obs-chart-head">
              <div className="obs-chart-title-row">
                <div className="obs-chart-title-group">
                  <h2 className="obs-wb-card-title">
                    {isTodayMode ? tr('settingsOps.obs.tokens.chartTitleHourly') : tr('settingsOps.obs.tokens.chartTitleDaily')}
                  </h2>
                  <span className="obs-chart-range-tag">{isTodayMode ? tr('settingsOps.obs.tokens.chartTagHourly') : rangeLabel}</span>
                </div>

                <div className="obs-wb-legend" aria-label={tr('settingsOps.obs.tokens.legendAria')}>
                  <span><i className="leg-dot input" />{tr('settingsOps.obs.tokens.legInput')}</span>
                  <span><i className="leg-dot output" />{tr('settingsOps.obs.tokens.legOutput')}</span>
                  <span><i className="leg-dot cache-read" />{tr('settingsOps.obs.tab.cache')}</span>
                  {hasAnyCacheCreate && (
                    <span><i className="leg-dot cache-create" />{tr('settingsOps.obs.tokens.legCacheCreate')}</span>
                  )}
                </div>
              </div>

              {activeBar && (
                <div className="obs-chart-readout" aria-live="polite">
                  <span className="obs-readout-date">{activeBar.fullLabel}</span>
                  <span
                    className="obs-readout-total"
                    title={`${formatTokenExact(activeBar.total_tokens)} tokens`}
                  >
                    {formatTokenCount(activeBar.total_tokens)}
                  </span>
                  {activeBar.hit_ratio !== null && (
                    <span
                      className={`obs-readout-hit ${
                        activeBar.hit_ratio >= 0.65
                          ? 'is-good'
                          : activeBar.hit_ratio >= 0.4
                            ? 'is-warn'
                            : ''
                      }`}
                    >
                      {tr('settingsOps.obs.tokens.readoutHit', { pct: (activeBar.hit_ratio * 100).toFixed(1) })}
                    </span>
                  )}
                  <span className="obs-readout-sep" aria-hidden="true" />
                  <span className="obs-readout-item">
                    <i className="leg-dot input" />
                    {tr('settingsOps.obs.tokens.legInput')} <strong>{formatTokenCount(activeBar.input_tokens)}</strong>
                  </span>
                  <span className="obs-readout-item">
                    <i className="leg-dot output" />
                    {tr('settingsOps.obs.tokens.legOutput')} <strong>{formatTokenCount(activeBar.output_tokens)}</strong>
                  </span>
                  <span className="obs-readout-item">
                    <i className="leg-dot cache-read" />
                    {tr('settingsOps.obs.tab.cache')} <strong>{formatTokenCount(activeBar.cache_read)}</strong>
                  </span>
                  {activeBar.cache_create > 0 && (
                    <span className="obs-readout-item">
                      <i className="leg-dot cache-create" />
                      {tr('settingsOps.obs.tokens.legCacheCreate')} <strong>{formatTokenCount(activeBar.cache_create)}</strong>
                    </span>
                  )}
                  <span className="obs-readout-calls">{tr('settingsOps.obs.tokens.readoutCalls', { calls: activeBar.call_count.toLocaleString() })}</span>
                </div>
              )}
            </div>

            {chartBars.length === 0 || data.range_totals.total_tokens === 0 ? (
              <div className="obs-chart-empty">
                <div className="obs-wb-empty-inline">{tr('settingsOps.obs.tokens.chartEmpty')}</div>
              </div>
            ) : (
              <div className="obs-chart-body">
                <div className="obs-chart-stage">
                  {/* 左侧 Y 轴刻度 */}
                  <div className="obs-chart-yaxis" aria-hidden="true">
                    <span className="obs-chart-ytick" style={{ top: '0%' }}>
                      {formatAxisTick(axisScale.ceiling)}
                    </span>
                    <span className="obs-chart-ytick" style={{ top: '50%' }}>
                      {formatAxisTick(axisScale.mid)}
                    </span>
                    <span className="obs-chart-ytick" style={{ top: '100%' }}>
                      0
                    </span>
                  </div>

                  {/* 主绘图区：网格线 + 日均参考线 + 柱体 + X 轴 */}
                  <div className="obs-chart-plot">
                    <div className="obs-chart-grid-layer" aria-hidden="true">
                      <span className="obs-chart-gridline" style={{ top: '0%' }} />
                      <span className="obs-chart-gridline" style={{ top: '50%' }} />
                      <span className="obs-chart-gridline is-base" style={{ top: '100%' }} />
                      {avgLinePct !== null && (
                        <div className="obs-chart-avg-line" style={{ bottom: `${avgLinePct}%` }}>
                          <span className="obs-chart-avg-tag">
                            {tr('settingsOps.obs.tokens.chartAvgTag', { avg: formatTokenCount(data.range_totals.avg_daily_tokens) })}
                          </span>
                        </div>
                      )}
                    </div>

                    <div
                      className={`obs-chart-bars ${chartBars.length > 18 ? 'is-dense' : ''}`}
                      role="list"
                      aria-label={tr('settingsOps.obs.tokens.chartBarsAria')}
                    >
                      {chartBars.map((bar, idx) => {
                        const totalPct =
                          bar.total_tokens > 0
                            ? Math.min(100, Math.max((bar.total_tokens / axisScale.ceiling) * 100, 1.8))
                            : 0
                        const isActive = idx === activeIndex
                        const isPeak = idx === peakInfo.peakIdx && peakInfo.maxVal > 0
                        const showPerchedVal = bar.total_tokens > 0 && (isActive || isPeak)
                        const isDense = chartBars.length > 15
                        const hideNearActive =
                          isDense && !isActive && activeIndex >= 0 && Math.abs(idx - activeIndex) === 1
                        const showLabel = isActive || (bar.showBaseTick && !hideNearActive)

                        return (
                          <button
                            key={bar.key}
                            type="button"
                            className={`obs-chart-col ${isActive ? 'is-active' : ''} ${isPeak ? 'is-peak' : ''}`}
                            onMouseEnter={() => setSelectedIndex(idx)}
                            onFocus={() => setSelectedIndex(idx)}
                            onClick={() => setSelectedIndex(idx)}
                            aria-label={tr('settingsOps.obs.tokens.chartBarAria', { label: bar.fullLabel, total: formatTokenExact(bar.total_tokens) })}
                          >
                            <span className="obs-chart-col-plot">
                              {showPerchedVal && (
                                <span
                                  className={`obs-chart-bar-val ${isActive ? 'is-active' : ''}`}
                                  style={{ bottom: `calc(${totalPct}% + 5px)` }}
                                >
                                  {formatTokenCount(bar.total_tokens)}
                                </span>
                              )}

                              {totalPct > 0 ? (
                                <span
                                  className={`obs-chart-bar-stack ${totalPct < 5 ? 'is-tiny' : ''}`}
                                  style={{ height: `${totalPct}%` }}
                                >
                                  {bar.cache_create > 0 && (
                                    <span
                                      className="seg cache-create"
                                      style={{ flexGrow: bar.cache_create }}
                                    />
                                  )}
                                  {bar.cache_read > 0 && (
                                    <span
                                      className="seg cache-read"
                                      style={{ flexGrow: bar.cache_read }}
                                    />
                                  )}
                                  {bar.output_tokens > 0 && (
                                    <span
                                      className="seg output"
                                      style={{ flexGrow: bar.output_tokens }}
                                    />
                                  )}
                                  {bar.input_tokens > 0 && (
                                    <span
                                      className="seg input"
                                      style={{ flexGrow: bar.input_tokens }}
                                    />
                                  )}
                                </span>
                              ) : (
                                <span className="obs-chart-bar-zero" aria-hidden="true" />
                              )}
                            </span>

                            <span
                              className={`obs-chart-col-label ${bar.isMinorTick && !isActive ? 'is-minor' : ''} ${!showLabel ? 'is-hidden' : ''}`}
                            >
                              {showLabel ? bar.shortLabel : ''}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* 消耗分布明细：单一细线面板，表格齐边嵌入零套娃 */}
          <section className="obs-ins-panel">
            <div className="obs-ins-panel-head">
              <div className="obs-ins-panel-title-wrap">
                <h2 className="obs-wb-card-title">{tr('settingsOps.obs.tokens.breakdownTitle')}</h2>
                <span className="obs-ins-panel-meta">{rangeLabel}</span>
              </div>
              <div className="obs-wb-seg is-sm" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === 'models'}
                  className={`obs-wb-seg-btn ${breakdownTab === 'models' ? 'active' : ''}`}
                  onClick={() => setBreakdownTab('models')}
                >
                  {tr('settingsOps.obs.tokens.tabModels', { count: data.by_model.length })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === 'agents'}
                  className={`obs-wb-seg-btn ${breakdownTab === 'agents' ? 'active' : ''}`}
                  onClick={() => setBreakdownTab('agents')}
                >
                  {tr('settingsOps.obs.tokens.tabAgents', { count: data.by_agent.length })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={breakdownTab === 'daily'}
                  className={`obs-wb-seg-btn ${breakdownTab === 'daily' ? 'active' : ''}`}
                  onClick={() => setBreakdownTab('daily')}
                >
                  {tr('settingsOps.obs.tokens.tabDaily', { count: data.daily.filter((d) => d.call_count > 0).length })}
                </button>
              </div>
            </div>

            {breakdownTab === 'models' && (
              <BreakdownTable
                rows={data.by_model.map((m) => ({
                  key: m.model,
                  label: m.model,
                  mono: true,
                  calls: m.call_count,
                  input: m.input_tokens,
                  output: m.output_tokens,
                  cacheRead: m.cache_read,
                  hitRatio: m.hit_ratio,
                  total: m.total_tokens,
                }))}
                grandTotal={data.range_totals.total_tokens}
                firstColLabel={tr('settingsOps.obs.tokens.colModel')}
              />
            )}

            {breakdownTab === 'agents' && (
              <BreakdownTable
                rows={data.by_agent.map((a) => ({
                  key: a.agent_id,
                  label: agentNameMap[a.agent_id] || a.agent_id,
                  title: agentNameMap[a.agent_id] ? `agent_id: ${a.agent_id}` : undefined,
                  calls: a.call_count,
                  input: a.input_tokens,
                  output: a.output_tokens,
                  cacheRead: a.cache_read,
                  hitRatio: a.hit_ratio,
                  total: a.total_tokens,
                }))}
                grandTotal={data.range_totals.total_tokens}
                firstColLabel={tr('settingsOps.obs.tokens.colAgent')}
              />
            )}

            {breakdownTab === 'daily' && (
              <BreakdownTable
                rows={[...data.daily]
                  .filter((d) => d.call_count > 0)
                  .reverse()
                  .map((d) => ({
                    key: d.date,
                    label: d.date === data.today.date ? tr('settingsOps.obs.tokens.dateToday', { date: d.date }) : d.date,
                    mono: true,
                    calls: d.call_count,
                    input: d.input_tokens,
                    output: d.output_tokens,
                    cacheRead: d.cache_read,
                    hitRatio: d.hit_ratio,
                    total: d.total_tokens,
                  }))}
                grandTotal={data.range_totals.total_tokens}
                firstColLabel={tr('settingsOps.obs.tokens.colDate')}
              />
            )}
          </section>

          <div className="obs-wb-footnote">
            {tr('settingsOps.obs.tokens.footnoteLead')}<code>{tr('settingsOps.obs.tokens.footnoteFormula')}</code>{tr('settingsOps.obs.tokens.footnoteTail')}
          </div>
        </>
      )}
    </div>
  )
}

function BreakdownTable({
  rows,
  grandTotal,
  firstColLabel,
}: {
  rows: Array<{
    key: string
    label: string
    title?: string
    mono?: boolean
    calls: number
    input: number
    output: number
    cacheRead: number
    hitRatio: number
    total: number
  }>
  grandTotal: number
  firstColLabel: string
}) {
  const { t: tr } = useI18n()
  if (rows.length === 0) {
    return <div className="obs-wb-empty-inline">{tr('settingsOps.obs.tokens.tableEmpty')}</div>
  }
  return (
    <div className="obs-wb-table-wrap">
      <table className="obs-wb-table">
        <thead>
          <tr>
            <th className="obs-wb-th">{firstColLabel}</th>
            <th className="obs-wb-th right">{tr('settingsOps.obs.tokens.colShare')}</th>
            <th className="obs-wb-th right">{tr('settingsOps.obs.tokens.colCalls')}</th>
            <th className="obs-wb-th right">{tr('settingsOps.obs.tokens.legInput')}</th>
            <th className="obs-wb-th right">{tr('settingsOps.obs.tokens.legOutput')}</th>
            <th className="obs-wb-th right">{tr('settingsOps.obs.tab.cache')}</th>
            <th className="obs-wb-th right">{tr('settingsOps.obs.tokens.colHitRate')}</th>
            <th className="obs-wb-th right">{tr('settingsOps.obs.tokens.colTotal')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const pct = grandTotal > 0 ? (r.total / grandTotal) * 100 : 0
            const hitTone = r.hitRatio >= 0.7 ? 'good' : r.hitRatio >= 0.4 ? 'warn' : 'neutral'
            return (
              <tr key={r.key}>
                <td className={`obs-wb-td ${r.mono ? 'mono' : 'name'}`} title={r.title ?? r.label}>
                  {r.label}
                </td>
                <td className="obs-wb-td right">
                  <div className="obs-wb-share-cell">
                    <span className="obs-wb-share-track">
                      <span style={{ width: `${Math.max(pct, 2)}%` }} />
                    </span>
                    <span className="obs-wb-share-num">{pct.toFixed(1)}%</span>
                  </div>
                </td>
                <td className="obs-wb-td num">{r.calls.toLocaleString()}</td>
                <td className="obs-wb-td num">{formatTokenCount(r.input)}</td>
                <td className="obs-wb-td num">{formatTokenCount(r.output)}</td>
                <td className="obs-wb-td num">{formatTokenCount(r.cacheRead)}</td>
                <td className="obs-wb-td num">
                  <span className={`obs-wb-pill ${hitTone}`}>{(r.hitRatio * 100).toFixed(1)}%</span>
                </td>
                <td className="obs-wb-td num strong" title={`${formatTokenExact(r.total)} tokens`}>
                  {formatTokenCount(r.total)}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* ========================================================================
   Tab 2: 工具调用（样本窗口 + 搜索筛选 + 全列排序 + 行展开详情 + 清理幽灵）
   ======================================================================== */

function ToolStatsTab() {
  const { t: tr } = useI18n()
  const [stats, setStats] = useState<StatsData | null>(null)
  const [registeredNames, setRegisteredNames] = useState<Set<string> | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [windowMode, setWindowMode] = useState<ToolWindow>('all')
  const [query, setQuery] = useState('')
  const [filterMode, setFilterMode] = useState<ToolFilter>('all')
  const [sortField, setSortField] = useState<SortField>('calls')
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc')
  const [expandedTool, setExpandedTool] = useState<string | null>(null)
  const [deletingTool, setDeletingTool] = useState<string | null>(null)
  const [cleaningOrphans, setCleaningOrphans] = useState(false)
  const { confirm: showConfirm, dialog: confirmDialog } = useConfirmDialog()
  const { alert: showAlert, dialog: alertDialog } = useAlertDialog()

  const load = useCallback(async (win: ToolWindow) => {
    setLoading(true)
    setError(null)
    try {
      const statsUrl =
        win === 'all' ? `${API_BASE}/tools/stats` : `${API_BASE}/tools/stats?last_n=${win}`
      const [statsRes, namesRes] = await Promise.allSettled([
        fetch(statsUrl).then((r) => (r.ok ? r.json() : Promise.reject(new Error(tr('settingsOps.obs.tools.fetchStatsFailed'))))),
        fetch(`${API_BASE}/tools/registered_names`).then((r) =>
          r.ok ? r.json() : Promise.reject(new Error(tr('settingsOps.obs.tools.fetchNamesFailed'))),
        ),
      ])

      if (statsRes.status === 'fulfilled') {
        const data = statsRes.value
        if (data.message) {
          setStats(null)
        } else {
          setStats(data)
        }
      } else {
        throw statsRes.reason
      }

      if (namesRes.status === 'fulfilled' && Array.isArray(namesRes.value?.names)) {
        setRegisteredNames(new Set<string>(namesRes.value.names))
      } else {
        setRegisteredNames(null)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('settingsOps.common.unknownError'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(windowMode)
  }, [load, windowMode])

  const parseRate = (r: string) => parseFloat(r.replace('%', '')) || 0
  const countErrors = (s: ToolStats) =>
    Object.values(s.error_types || {}).reduce((acc, n) => acc + n, 0)

  const summary = useMemo(() => {
    if (!stats) {
      return { totalCalls: 0, totalErrors: 0, overallSuccess: 100, toolCount: 0, orphanNames: [] as string[] }
    }
    const entries = Object.entries(stats)
    let totalCalls = 0
    let weightedSucc = 0
    let totalErrors = 0
    const orphanNames: string[] = []
    for (const [name, s] of entries) {
      totalCalls += s.total_calls
      weightedSucc += s.total_calls * (parseRate(s.success_rate) / 100)
      totalErrors += countErrors(s)
      if (registeredNames !== null && !registeredNames.has(name)) {
        orphanNames.push(name)
      }
    }
    return {
      totalCalls,
      totalErrors,
      overallSuccess: totalCalls > 0 ? (weightedSucc / totalCalls) * 100 : 100,
      toolCount: entries.length,
      orphanNames,
    }
  }, [stats, registeredNames])

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortField(field)
      setSortOrder(field === 'name' ? 'asc' : 'desc')
    }
  }

  const visibleTools = useMemo(() => {
    if (!stats) return []
    const q = query.trim().toLowerCase()
    return Object.entries(stats)
      .filter(([name, s]) => {
        if (q && !name.toLowerCase().includes(q)) return false
        if (filterMode === 'errors' && countErrors(s) === 0) return false
        if (filterMode === 'repaired' && Object.keys(s.json_repair_layers || {}).length === 0) return false
        if (filterMode === 'orphan' && (registeredNames === null || registeredNames.has(name))) return false
        return true
      })
      .sort(([nA, a], [nB, b]) => {
        let cv = 0
        switch (sortField) {
          case 'name':
            cv = nA.localeCompare(nB)
            break
          case 'calls':
            cv = a.total_calls - b.total_calls
            break
          case 'success':
            cv = parseRate(a.success_rate) - parseRate(b.success_rate)
            break
          case 'time':
            cv = (a.avg_execution_time_ms ?? 0) - (b.avg_execution_time_ms ?? 0)
            break
          case 'repair':
            cv = parseRate(a.json_repair_rate) - parseRate(b.json_repair_rate)
            break
          case 'errors':
            cv = countErrors(a) - countErrors(b)
            break
        }
        return sortOrder === 'asc' ? cv : -cv
      })
  }, [stats, query, filterMode, registeredNames, sortField, sortOrder])

  const deleteOne = async (toolName: string, isOrphan: boolean) => {
    const calls = stats?.[toolName]?.total_calls ?? 0
    const title = isOrphan ? tr('settingsOps.obs.tools.deleteOrphanTitle', { name: toolName }) : tr('settingsOps.obs.tools.deleteNormalTitle', { name: toolName })
    const message = isOrphan
      ? tr('settingsOps.obs.tools.deleteOrphanMsg', { name: toolName, calls: calls })
      : tr('settingsOps.obs.tools.deleteNormalMsg', { name: toolName, calls: calls })
    const ok = await showConfirm(title, message, 'danger', tr('settingsOps.common.delete'))
    if (!ok) return
    setDeletingTool(toolName)
    try {
      const r = await fetch(`${API_BASE}/tools/stats/${encodeURIComponent(toolName)}`, {
        method: 'DELETE',
      })
      if (!r.ok) throw new Error(tr('settingsOps.obs.tools.deleteFailed'))
      setStats((prev) => {
        if (!prev) return prev
        const next = { ...prev }
        delete next[toolName]
        return next
      })
      if (expandedTool === toolName) setExpandedTool(null)
    } catch (e) {
      void showAlert(e instanceof Error ? e.message : tr('settingsOps.obs.tools.deleteFailed'))
    } finally {
      setDeletingTool(null)
    }
  }

  const cleanupOrphans = async () => {
    const targets = summary.orphanNames
    if (targets.length === 0) return
    const ok = await showConfirm(
      tr('settingsOps.obs.tools.cleanupOrphansTitle', { count: targets.length }),
      `将删除以下已不在当前注册列表中的工具统计记录：\n${targets.slice(0, 8).join('、')}${targets.length > 8 ? ` 等 ${targets.length} 项` : ''}\n\n此操作不可撤销。`,
      'danger',
      tr('settingsOps.obs.tools.cleanupOrphansConfirm'),
    )
    if (!ok) return
    setCleaningOrphans(true)
    try {
      await Promise.all(
        targets.map((name) =>
          fetch(`${API_BASE}/tools/stats/${encodeURIComponent(name)}`, { method: 'DELETE' }),
        ),
      )
      setStats((prev) => {
        if (!prev) return prev
        const next = { ...prev }
        for (const name of targets) delete next[name]
        return next
      })
    } catch (e) {
      void showAlert(e instanceof Error ? e.message : tr('settingsOps.obs.tools.cleanupFailed'))
    } finally {
      setCleaningOrphans(false)
    }
  }

  const clearStats = async () => {
    const ok = await showConfirm(
      tr('settingsOps.obs.tools.clearTitle'),
      tr('settingsOps.obs.tools.clearMsg'),
      'danger',
      tr('settingsOps.common.clear'),
    )
    if (!ok) return
    try {
      const r = await fetch(`${API_BASE}/tools/stats`, { method: 'DELETE' })
      if (!r.ok) throw new Error(tr('settingsOps.obs.tools.clearFailed'))
      setStats(null)
      setExpandedTool(null)
    } catch (e) {
      void showAlert(e instanceof Error ? e.message : tr('settingsOps.obs.tools.clearFailed'))
    }
  }

  return (
    <div className="obs-wb-pane">
      {confirmDialog}
      {alertDialog}

      {/* 首屏一体化 KPI 总览条 */}
      <section className="obs-kpi-strip" aria-label={tr('settingsOps.obs.tools.kpiAria')}>
        <div className="obs-kpi-cell">
          <div className="obs-kpi-head">
            <span className="obs-kpi-label"><Activity size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tools.kpiTotalCalls')}</span>
          </div>
          <div className="obs-kpi-figure-row">
            <span className="obs-kpi-val">{summary.totalCalls.toLocaleString()}</span>
          </div>
          <div className="obs-kpi-sub">
            {windowMode === 'all' ? tr('settingsOps.obs.tools.kpiWindowAll') : tr('settingsOps.obs.tools.kpiWindowLastN', { count: windowMode })}
          </div>
        </div>

        <div className="obs-kpi-cell">
          <div className="obs-kpi-head">
            <span className="obs-kpi-label"><TrendingUp size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tools.kpiSuccessRate')}</span>
          </div>
          <div className="obs-kpi-figure-row">
            <span
              className={`obs-kpi-val ${
                summary.overallSuccess >= 95 ? 'is-good' : summary.overallSuccess >= 85 ? 'is-warn' : 'is-bad'
              }`}
            >
              {summary.totalCalls > 0 ? (
                <MetricNumber value={`${summary.overallSuccess.toFixed(1)}%`} />
              ) : (
                '—'
              )}
            </span>
          </div>
          <div className="obs-kpi-sub">{tr('settingsOps.obs.tools.kpiSuccessSub')}</div>
        </div>

        <div className="obs-kpi-cell">
          <div className="obs-kpi-head">
            <span className="obs-kpi-label"><AlertCircle size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tools.kpiErrors')}</span>
          </div>
          <div className="obs-kpi-figure-row">
            <span className={`obs-kpi-val ${summary.totalErrors > 0 ? 'is-bad' : 'is-good'}`}>
              {summary.totalErrors.toLocaleString()}
            </span>
          </div>
          <div className="obs-kpi-sub">{tr('settingsOps.obs.tools.kpiErrorsSub')}</div>
        </div>

        <div className="obs-kpi-cell">
          <div className="obs-kpi-head">
            <span className="obs-kpi-label"><Wrench size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tools.kpiObserved')}</span>
          </div>
          <div className="obs-kpi-figure-row">
            <span className="obs-kpi-val">{summary.toolCount}</span>
          </div>
          <div className="obs-kpi-sub">
            {summary.orphanNames.length > 0
              ? tr('settingsOps.obs.tools.kpiObservedOrphans', { count: summary.orphanNames.length })
              : tr('settingsOps.obs.tools.kpiObservedAllReg')}
          </div>
        </div>
      </section>

      {/* 搜索 + 窗口 + 筛选 + 操作 */}
      <div className="obs-wb-toolbar is-wrap">
        <div className="obs-wb-toolbar-left">
          <label className="obs-wb-search">
            <Search size={13} />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr('settingsOps.obs.tools.searchPlaceholder')}
              aria-label={tr('settingsOps.obs.tools.searchAria')}
            />
          </label>

          <div className="obs-wb-seg is-sm" role="group" aria-label={tr('settingsOps.obs.tools.windowAria')}>
            {(
              [
                ['100', tr('settingsOps.obs.tools.window100')],
                ['500', tr('settingsOps.obs.tools.window500')],
                ['all', tr('settingsOps.obs.range.all')],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={`obs-wb-seg-btn ${windowMode === val ? 'active' : ''}`}
                onClick={() => setWindowMode(val)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="obs-wb-filter-chips" role="group" aria-label={tr('settingsOps.obs.tools.filterAria')}>
            {(
              [
                ['all', tr('settingsOps.obs.range.all')],
                ['errors', tr('settingsOps.obs.tools.filterErrors')],
                ['repaired', tr('settingsOps.obs.tools.filterRepaired')],
                ['orphan', `未注册${summary.orphanNames.length > 0 ? ` (${summary.orphanNames.length})` : ''}`],
              ] as Array<[ToolFilter, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={`obs-wb-chip ${filterMode === val ? 'active' : ''}`}
                onClick={() => setFilterMode(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="obs-wb-toolbar-right">
          {summary.orphanNames.length > 0 && (
            <button
              type="button"
              className="obs-wb-btn warn"
              disabled={cleaningOrphans}
              onClick={() => void cleanupOrphans()}
              title={tr('settingsOps.obs.tools.cleanupBtnTitle')}
            >
              <Trash2 size={13} />
              {tr('settingsOps.obs.tools.cleanupBtn', { count: summary.orphanNames.length })}
            </button>
          )}
          <button
            type="button"
            className="obs-wb-btn"
            onClick={() => void load(windowMode)}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? 'obs-wb-spin' : undefined} />
            {tr('settingsOps.common.refresh')}
          </button>
          <button type="button" className="obs-wb-btn danger" onClick={() => void clearStats()}>
            <Trash2 size={13} />
            {tr('settingsOps.common.clear')}
          </button>
        </div>
      </div>

      {error && <ErrorBanner text={error} />}

      {!error && (!stats || Object.keys(stats).length === 0) && !loading && (
        <EmptyState
          icon={<BarChart3 size={28} />}
          text={tr('settingsOps.obs.tools.emptyText')}
          hint={tr('settingsOps.obs.tools.emptyHint')}
        />
      )}

      {stats && Object.keys(stats).length > 0 && visibleTools.length === 0 && (
        <div className="obs-wb-empty-inline">{tr('settingsOps.obs.tools.noMatch')}</div>
      )}

      {stats && visibleTools.length > 0 && (
        <div className="obs-wb-table-wrap">
          <table className="obs-wb-table">
            <thead>
              <tr>
                <ThSort field="name" label={tr('settingsOps.obs.tools.colName')} current={sortField} order={sortOrder} onSort={handleSort} />
                <ThSort field="calls" label={tr('settingsOps.obs.tokens.colCalls')} current={sortField} order={sortOrder} onSort={handleSort} align="right" />
                <ThSort field="success" label={tr('settingsOps.obs.tools.colSuccess')} current={sortField} order={sortOrder} onSort={handleSort} align="right" />
                <ThSort field="time" label={tr('settingsOps.obs.tools.colTime')} current={sortField} order={sortOrder} onSort={handleSort} align="right" />
                <ThSort field="repair" label={tr('settingsOps.obs.tools.colRepair')} current={sortField} order={sortOrder} onSort={handleSort} align="right" />
                <ThSort field="errors" label={tr('settingsOps.obs.tools.colErrors')} current={sortField} order={sortOrder} onSort={handleSort} align="right" />
                <th className="obs-wb-th right" style={{ width: 46 }}>{tr('settingsOps.obs.tools.colAction')}</th>
              </tr>
            </thead>
            <tbody>
              {visibleTools.map(([name, s]) => {
                const sr = parseRate(s.success_rate)
                const errTotal = countErrors(s)
                const hasErr = errTotal > 0
                const hasRep = Object.keys(s.json_repair_layers || {}).length > 0
                const isOrphan = registeredNames !== null && !registeredNames.has(name)
                const isDeleting = deletingTool === name
                const isExpanded = expandedTool === name

                return (
                  <Fragment key={name}>
                    <tr
                      className={`obs-wb-tr-clickable ${isOrphan ? 'is-orphan' : ''} ${isExpanded ? 'is-expanded' : ''}`}
                      onClick={() => setExpandedTool(isExpanded ? null : name)}
                    >
                      <td className="obs-wb-td name">
                        <span className="obs-wb-row-chevron" aria-hidden="true">
                          {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </span>
                        <span>{name}</span>
                        {isOrphan && (
                          <span
                            className="obs-wb-orphan-badge"
                            title={tr('settingsOps.obs.tools.orphanTitle')}
                          >
                            {tr('settingsOps.obs.tools.filterOrphan')}
                          </span>
                        )}
                      </td>
                      <td className="obs-wb-td num">{s.total_calls.toLocaleString()}</td>
                      <td className="obs-wb-td num">
                        <RatePill rate={sr} text={s.success_rate} />
                      </td>
                      <td className="obs-wb-td num">
                        {s.avg_execution_time_ms !== null ? formatMs(s.avg_execution_time_ms) : '—'}
                      </td>
                      <td className="obs-wb-td num">
                        {hasRep ? (
                          <span className="obs-wb-pill warn">{s.json_repair_rate}</span>
                        ) : (
                          <span className="obs-wb-muted">—</span>
                        )}
                      </td>
                      <td className="obs-wb-td num">
                        {hasErr ? (
                          <span className="obs-wb-pill bad">{errTotal}</span>
                        ) : (
                          <span className="obs-wb-muted">—</span>
                        )}
                      </td>
                      <td className="obs-wb-td num" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`obs-wb-row-del ${isOrphan ? 'is-prominent' : ''}`}
                          title={isOrphan ? tr('settingsOps.obs.tools.delOrphanTitle') : tr('settingsOps.obs.tools.delNormalTitle')}
                          disabled={isDeleting}
                          onClick={() => void deleteOne(name, isOrphan)}
                        >
                          {isDeleting ? (
                            <RefreshCw size={13} className="obs-wb-spin" />
                          ) : (
                            <Trash2 size={13} />
                          )}
                        </button>
                      </td>
                    </tr>

                    {isExpanded && (
                      <tr className="obs-wb-detail-row">
                        <td colSpan={7}>
                          <div className="obs-wb-detail-box">
                            <div className="obs-wb-detail-col">
                              <div className="obs-wb-detail-title">{tr('settingsOps.obs.tools.detailErrors')}</div>
                              {hasErr ? (
                                <div className="obs-wb-tag-list">
                                  {Object.entries(s.error_types)
                                    .sort(([, a], [, b]) => b - a)
                                    .map(([etype, cnt]) => (
                                      <span key={etype} className="obs-wb-detail-tag bad">
                                        {etype} <strong>×{cnt}</strong>
                                      </span>
                                    ))}
                                </div>
                              ) : (
                                <span className="obs-wb-muted">{tr('settingsOps.obs.tools.detailNoErrors')}</span>
                              )}
                            </div>

                            <div className="obs-wb-detail-col">
                              <div className="obs-wb-detail-title">{tr('settingsOps.obs.tools.detailRepair')}</div>
                              {hasRep ? (
                                <div className="obs-wb-tag-list">
                                  {Object.entries(s.json_repair_layers).map(([layer, cnt]) => (
                                    <span key={layer} className="obs-wb-detail-tag warn">
                                      {tr('settingsOps.obs.tools.detailRepairLayer', { layer: layer })} <strong>×{cnt}</strong>
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="obs-wb-muted">{tr('settingsOps.obs.tools.detailNoRepair')}</span>
                              )}
                            </div>

                            <div className="obs-wb-detail-col">
                              <div className="obs-wb-detail-title">{tr('settingsOps.obs.tools.detailRetries')}</div>
                              {Object.keys(s.retry_distribution || {}).length > 0 ? (
                                <div className="obs-wb-tag-list">
                                  {Object.entries(s.retry_distribution).map(([retryKey, pct]) => (
                                    <span key={retryKey} className="obs-wb-detail-tag">
                                      {retryKey.replace('_retries', ' 次重试')} <strong>{pct}</strong>
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="obs-wb-muted">—</span>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/* ========================================================================
   Tab 3: 运行洞察（一体化健康总览 + 极简可展开诊断清单 + 角色画像 + 健康分排行）
   ======================================================================== */

type InsightScope = 'attention' | 'info'

function formatIssueMetric(issue: InsightIssue): string | null {
  const m = issue.metric || {}
  switch (issue.category) {
    case 'slow': {
      const p95 = typeof m.p95_ms === 'number' ? m.p95_ms : null
      if (p95 === null) return null
      return `P95 ${p95 >= 1000 ? `${(p95 / 1000).toFixed(1)}s` : `${Math.round(p95)}ms`}`
    }
    case 'streak_fail': {
      const streak = typeof m.max_consecutive_failures === 'number' ? m.max_consecutive_failures : null
      return streak !== null ? tGlobal('settingsOps.obs.insights.metricStreak', { count: streak }) : null
    }
    case 'low_success': {
      const sr = typeof m.success_rate === 'number' ? m.success_rate : null
      return sr !== null ? `${(sr * 100).toFixed(1)}%` : null
    }
    case 'json_repair': {
      const rr = typeof m.repair_rate === 'number' ? m.repair_rate : null
      return rr !== null ? tGlobal('settingsOps.obs.insights.metricRepair', { pct: (rr * 100).toFixed(1) }) : null
    }
    case 'regression': {
      const drop = typeof m.drop_pp === 'number' ? m.drop_pp : null
      return drop !== null ? `-${drop.toFixed(1)}pp` : null
    }
    case 'cold': {
      const cnt = typeof m.call_count === 'number' ? m.call_count : null
      return cnt !== null ? tGlobal('settingsOps.obs.insights.metricCalls', { count: cnt }) : null
    }
    default:
      return null
  }
}

function InsightsTab({
  agentNameMap,
  onSummaryLoaded,
}: {
  agentNameMap: Record<string, string>
  onSummaryLoaded: (critical: number, warning: number) => void
}) {
  const { t: tr } = useI18n()
  const [data, setData] = useState<InsightsData | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [issueScope, setIssueScope] = useState<InsightScope>('attention')
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({})
  const [coldQuery, setColdQuery] = useState('')
  const [showAllCold, setShowAllCold] = useState(false)
  const [showAllHealth, setShowAllHealth] = useState(false)

  const onSummaryLoadedRef = useRef(onSummaryLoaded)
  onSummaryLoadedRef.current = onSummaryLoaded

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await fetch(`${API_BASE}/tools/stats/insights?per_agent=true`)
      if (!r.ok) throw new Error(tr('settingsOps.obs.insights.fetchFailed'))
      const d: InsightsData = await r.json()
      setData(d)
      const sev = d.summary?.issues_by_severity || {}
      onSummaryLoadedRef.current(Number(sev.critical) || 0, Number(sev.warning) || 0)
      if (d.summary?.message && d.summary.total_calls > 0) {
        setError(d.summary.message)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('settingsOps.common.unknownError'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const { attentionIssues, infoNonColdIssues, coldIssues, criticalCount, warningCount } = useMemo(() => {
    const all = data?.issues ?? []
    const attention: InsightIssue[] = []
    const infoNonCold: InsightIssue[] = []
    const cold: InsightIssue[] = []
    let critical = 0
    let warning = 0
    for (const item of all) {
      if (item.severity === 'critical') {
        critical += 1
        attention.push(item)
      } else if (item.severity === 'warning') {
        warning += 1
        attention.push(item)
      } else if (item.category === 'cold') {
        cold.push(item)
      } else {
        infoNonCold.push(item)
      }
    }
    return {
      attentionIssues: attention,
      infoNonColdIssues: infoNonCold,
      coldIssues: cold,
      criticalCount: critical,
      warningCount: warning,
    }
  }, [data])

  const infoTotalCount = infoNonColdIssues.length + coldIssues.length

  const filteredColdIssues = useMemo(() => {
    const q = coldQuery.trim().toLowerCase()
    if (!q) return coldIssues
    return coldIssues.filter((i) => i.tool.toLowerCase().includes(q))
  }, [coldIssues, coldQuery])

  const visibleColdIssues = useMemo(() => {
    if (coldQuery.trim() || showAllCold) return filteredColdIssues
    return filteredColdIssues.slice(0, 36)
  }, [filteredColdIssues, coldQuery, showAllCold])

  const perAgentEntries = useMemo(() => {
    if (!data?.per_agent) return []
    return Object.entries(data.per_agent).sort(([, a], [, b]) => b.total_calls - a.total_calls)
  }, [data])

  const healthRows = showAllHealth ? data?.health ?? [] : (data?.health ?? []).slice(0, 12)

  const currentListIssues = issueScope === 'attention' ? attentionIssues : infoNonColdIssues
  const currentListKeys = useMemo(
    () => currentListIssues.map((item, idx) => `${issueScope}:${item.category}:${item.tool}:${idx}`),
    [currentListIssues, issueScope],
  )
  const allCurrentExpanded =
    currentListKeys.length > 0 && currentListKeys.every((k) => Boolean(expandedKeys[k]))

  const toggleIssueRow = (key: string) => {
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const toggleExpandAll = () => {
    const nextVal = !allCurrentExpanded
    setExpandedKeys((prev) => {
      const next = { ...prev }
      for (const k of currentListKeys) next[k] = nextVal
      return next
    })
  }

  const hasData = Boolean(data && data.summary.total_calls > 0)
  const successRate = data?.summary.overall_success_rate ?? 0
  const heroTone: 'good' | 'warn' | 'bad' =
    criticalCount > 0 || successRate < 0.85
      ? 'bad'
      : warningCount > 0 || successRate < 0.95
        ? 'warn'
        : 'good'

  const heroStatusLabel =
    heroTone === 'good' ? tr('settingsOps.obs.insights.statusGood') : heroTone === 'warn' ? tr('settingsOps.obs.insights.statusWarn') : tr('settingsOps.obs.insights.statusBad')

  const heroSummaryText = (() => {
    if (criticalCount > 0) {
      return `发现 ${criticalCount} 项严重异常${warningCount > 0 ? `与 ${warningCount} 项警告` : ''}，建议优先排查下方诊断清单。`
    }
    if (warningCount > 0) {
      return successRate >= 0.95
        ? tr('settingsOps.obs.insights.summaryWarnHigh', { warning: warningCount })
        : tr('settingsOps.obs.insights.summaryWarnLow', { warning: warningCount })
    }
    if (successRate < 0.95) {
      return tr('settingsOps.obs.insights.summaryLowRate')
    }
    return tr('settingsOps.obs.insights.summaryStable')
  })()

  return (
    <div className="obs-wb-pane">
      <div className="obs-wb-toolbar">
        <span className="obs-wb-toolbar-hint">
          {tr('settingsOps.obs.insights.toolbarHint')}
        </span>
        <div className="obs-wb-toolbar-right">
          <button type="button" className="obs-wb-btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'obs-wb-spin' : undefined} />
            {tr('settingsOps.common.refresh')}
          </button>
        </div>
      </div>

      {error && <ErrorBanner text={error} />}

      {!data && !loading && !error && (
        <EmptyState icon={<Lightbulb size={28} />} text={tr('settingsOps.obs.insights.loading')} hint="" />
      )}

      {data && !hasData && !loading && (
        <EmptyState
          icon={<Lightbulb size={28} />}
          text={tr('settingsOps.obs.insights.emptyText')}
          hint={tr('settingsOps.obs.insights.emptyHint')}
        />
      )}

      {data && hasData && (
        <>
          {/* 一体化健康总览条 */}
          <section className={`obs-ins-hero tone-${heroTone}`} aria-label={tr('settingsOps.obs.insights.heroAria')}>
            <div className="obs-ins-hero-main">
              <div className="obs-ins-hero-status">
                <span className={`obs-ins-dot ${heroTone}`} aria-hidden="true" />
                <span>{heroStatusLabel}</span>
              </div>
              <div className="obs-ins-hero-score">
                <span className="obs-ins-hero-num">
                  <MetricNumber value={`${(successRate * 100).toFixed(1)}%`} />
                </span>
                <span className="obs-ins-hero-caption">{tr('settingsOps.obs.tools.kpiSuccessRate')}</span>
              </div>
              <p className="obs-ins-hero-desc">{heroSummaryText}</p>
            </div>

            <div className="obs-ins-hero-metrics">
              <div className="obs-ins-metric">
                <span className="obs-ins-metric-label">{tr('settingsOps.obs.insights.samples')}</span>
                <strong className="obs-ins-metric-val">
                  {data.summary.total_calls.toLocaleString()}
                </strong>
                <span className="obs-ins-metric-sub">{tr('settingsOps.obs.insights.samplesSub', { count: data.summary.tools_observed })}</span>
              </div>

              <button
                type="button"
                className={`obs-ins-metric is-interactive ${issueScope === 'attention' ? 'is-selected' : ''}`}
                onClick={() => setIssueScope('attention')}
              >
                <span className="obs-ins-metric-label">{tr('settingsOps.obs.insights.attentionLabel')}</span>
                <strong
                  className={`obs-ins-metric-val ${
                    criticalCount > 0 ? 'is-bad' : warningCount > 0 ? 'is-warn' : 'is-good'
                  }`}
                >
                  {attentionIssues.length}
                </strong>
                <span className="obs-ins-metric-sub">
                  {attentionIssues.length === 0
                    ? tr('settingsOps.obs.insights.attentionClear')
                    : [
                        criticalCount > 0 ? tr('settingsOps.obs.insights.countCritical', { count: criticalCount }) : null,
                        warningCount > 0 ? tr('settingsOps.obs.insights.countWarning', { count: warningCount }) : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                </span>
              </button>

              <button
                type="button"
                className={`obs-ins-metric is-interactive ${issueScope === 'info' ? 'is-selected' : ''}`}
                onClick={() => setIssueScope('info')}
              >
                <span className="obs-ins-metric-label">{tr('settingsOps.obs.insights.infoLabel')}</span>
                <strong className="obs-ins-metric-val is-muted">{infoTotalCount}</strong>
                <span className="obs-ins-metric-sub">
                  {coldIssues.length > 0
                    ? tr('settingsOps.obs.insights.infoColdSub', { count: coldIssues.length })
                    : infoNonColdIssues.length > 0
                      ? tr('settingsOps.obs.insights.infoSlowSub')
                      : tr('settingsOps.obs.insights.infoEmptySub')}
                </span>
              </button>
            </div>
          </section>

          {/* 诊断清单：单一面板 + 细线分割 + 默认收起模板建议 */}
          <section className="obs-ins-panel">
            <div className="obs-ins-panel-head">
              <div className="obs-ins-panel-title-wrap">
                <h2 className="obs-wb-card-title">{tr('settingsOps.obs.insights.diagTitle')}</h2>
                {currentListKeys.length > 0 && (
                  <button
                    type="button"
                    className="obs-ins-ghost-btn"
                    onClick={toggleExpandAll}
                  >
                    {allCurrentExpanded ? tr('settingsOps.obs.insights.collapseTips') : tr('settingsOps.obs.insights.expandTips')}
                  </button>
                )}
              </div>

              <div className="obs-wb-seg is-sm" role="tablist" aria-label={tr('settingsOps.obs.insights.scopeAria')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={issueScope === 'attention'}
                  className={`obs-wb-seg-btn ${issueScope === 'attention' ? 'active' : ''}`}
                  onClick={() => setIssueScope('attention')}
                >
                  {tr('settingsOps.obs.insights.scopeAttention')}
                  <span
                    className={`obs-ins-seg-count ${
                      criticalCount > 0 ? 'is-bad' : warningCount > 0 ? 'is-warn' : ''
                    }`}
                  >
                    {attentionIssues.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={issueScope === 'info'}
                  className={`obs-wb-seg-btn ${issueScope === 'info' ? 'active' : ''}`}
                  onClick={() => setIssueScope('info')}
                >
                  {tr('settingsOps.obs.insights.scopeInfo')}
                  <span className="obs-ins-seg-count">{infoTotalCount}</span>
                </button>
              </div>
            </div>

            {issueScope === 'attention' ? (
              attentionIssues.length === 0 ? (
                <div className="obs-ins-all-clear">
                  <CheckCircle2 size={16} />
                  <span>{tr('settingsOps.obs.insights.allClear')}</span>
                  {infoTotalCount > 0 && (
                    <button
                      type="button"
                      className="obs-wb-link-btn"
                      onClick={() => setIssueScope('info')}
                    >
                      {tr('settingsOps.obs.insights.viewInfoTips', { count: infoTotalCount })}
                    </button>
                  )}
                </div>
              ) : (
                <div className="obs-ins-list" role="list">
                  {attentionIssues.map((issue, idx) => {
                    const rowKey = `attention:${issue.category}:${issue.tool}:${idx}`
                    return (
                      <InsightIssueRow
                        key={rowKey}
                        issue={issue}
                        expanded={Boolean(expandedKeys[rowKey])}
                        onToggle={() => toggleIssueRow(rowKey)}
                      />
                    )
                  })}
                </div>
              )
            ) : (
              <>
                {infoNonColdIssues.length > 0 && (
                  <div className="obs-ins-list" role="list">
                    {infoNonColdIssues.map((issue, idx) => {
                      const rowKey = `info:${issue.category}:${issue.tool}:${idx}`
                      return (
                        <InsightIssueRow
                          key={rowKey}
                          issue={issue}
                          expanded={Boolean(expandedKeys[rowKey])}
                          onToggle={() => toggleIssueRow(rowKey)}
                        />
                      )
                    })}
                  </div>
                )}

                {coldIssues.length > 0 && (
                  <div
                    className={`obs-ins-cold-section ${
                      infoNonColdIssues.length > 0 ? 'has-top-rule' : ''
                    }`}
                  >
                    <div className="obs-ins-cold-head">
                      <div className="obs-ins-cold-lead">
                        <span className="obs-ins-dot info" aria-hidden="true" />
                        <span className="obs-ins-cold-title">{tr('settingsOps.obs.insights.coldTitle')}</span>
                        <span className="obs-ins-cold-count">{coldIssues.length}</span>
                      </div>
                      <div className="obs-ins-cold-actions">
                        <label className="obs-wb-search obs-ins-cold-search">
                          <Search size={12} />
                          <input
                            type="text"
                            value={coldQuery}
                            onChange={(e) => setColdQuery(e.target.value)}
                            placeholder={tr('settingsOps.obs.insights.coldSearchPlaceholder')}
                            aria-label={tr('settingsOps.obs.insights.coldSearchAria')}
                          />
                        </label>
                        <button
                          type="button"
                          className="obs-wb-link-btn obs-ins-ext-link"
                          onClick={() => jumpToSettingsTab('tools')}
                        >
                          {tr('settingsOps.obs.insights.goManageTools')}
                          <ArrowUpRight size={12} />
                        </button>
                      </div>
                    </div>

                    <p className="obs-ins-cold-note">
                      <Lightbulb size={12} />
                      <span>{coldIssues[0].suggestion}</span>
                    </p>

                    {filteredColdIssues.length === 0 ? (
                      <div className="obs-ins-cold-empty">{tr('settingsOps.obs.insights.coldNoMatch', { query: coldQuery })}</div>
                    ) : (
                      <>
                        <div className="obs-ins-cold-grid">
                          {visibleColdIssues.map((issue, idx) => {
                            const cnt =
                              typeof issue.metric?.call_count === 'number'
                                ? issue.metric.call_count
                                : null
                            return (
                              <div
                                key={`${issue.tool}-${idx}`}
                                className="obs-ins-cold-chip"
                                title={`${issue.title} · ${issue.detail}`}
                              >
                                <span className="obs-ins-cold-name">{issue.tool}</span>
                                {cnt !== null && (
                                  <span className="obs-ins-cold-cnt">{tr('settingsOps.obs.insights.metricCalls', { count: cnt })}</span>
                                )}
                              </div>
                            )
                          })}
                        </div>

                        {!coldQuery.trim() && filteredColdIssues.length > 36 && (
                          <div className="obs-ins-cold-more">
                            <button
                              type="button"
                              className="obs-wb-link-btn"
                              onClick={() => setShowAllCold((v) => !v)}
                            >
                              {showAllCold
                                ? tr('settingsOps.obs.insights.coldCollapse')
                                : tr('settingsOps.obs.insights.coldExpandAll', { count: filteredColdIssues.length })}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}

                {infoTotalCount === 0 && (
                  <div className="obs-ins-all-clear">
                    <CheckCircle2 size={16} />
                    <span>{tr('settingsOps.obs.insights.noExtraTips')}</span>
                  </div>
                )}
              </>
            )}
          </section>

          {/* 按角色调用画像：单层细线宫格，无嵌套碎框 */}
          {perAgentEntries.length > 0 && (
            <section className="obs-ins-panel">
              <div className="obs-ins-panel-head">
                <h2 className="obs-wb-card-title">
                  <Users size={14} /> {tr('settingsOps.obs.insights.agentProfileTitle')}
                </h2>
                <span className="obs-ins-panel-meta">{tr('settingsOps.obs.insights.activeAgents', { count: perAgentEntries.length })}</span>
              </div>

              <div
                className={`obs-ins-agent-grid ${perAgentEntries.length === 1 ? 'is-single' : ''}`}
              >
                {perAgentEntries.map(([agentId, info], idx) => {
                  const displayName =
                    agentId === '_unknown'
                      ? tr('settingsOps.obs.insights.unknownAgent')
                      : agentNameMap[agentId] || agentId
                  const srPct = info.success_rate * 100
                  const rateTone = srPct >= 95 ? 'good' : srPct >= 80 ? 'warn' : 'bad'
                  const isLastOdd =
                    perAgentEntries.length > 1 &&
                    perAgentEntries.length % 2 === 1 &&
                    idx === perAgentEntries.length - 1
                  return (
                    <div
                      key={agentId}
                      className={`obs-ins-agent-cell ${isLastOdd ? 'is-span-full' : ''}`}
                    >
                      <div className="obs-ins-agent-top">
                        <div className="obs-ins-agent-id">
                          <span className="obs-ins-agent-name" title={agentId}>
                            {displayName}
                          </span>
                          <span className="obs-ins-agent-calls">
                            {tr('settingsOps.obs.tokens.readoutCalls', { calls: info.total_calls.toLocaleString() })}
                          </span>
                        </div>
                        <span className={`obs-ins-rate-num ${rateTone}`}>
                          {srPct.toFixed(1)}%
                        </span>
                      </div>

                      {info.top_tools.length > 0 && (
                        <div className="obs-ins-agent-row">
                          <span className="obs-ins-agent-row-label">{tr('settingsOps.obs.insights.agentTopTools')}</span>
                          <div className="obs-wb-tag-list">
                            {info.top_tools.map((t) => (
                              <span key={t.tool} className="obs-ins-mini-tag">
                                <code>{t.tool}</code>
                                <em>×{t.count}</em>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      {info.top_errors.length > 0 && (
                        <div className="obs-ins-agent-row">
                          <span className="obs-ins-agent-row-label">{tr('settingsOps.obs.insights.agentTopErrors')}</span>
                          <div className="obs-wb-tag-list">
                            {info.top_errors.map((e) => (
                              <span key={e.error_type} className="obs-ins-mini-tag is-bad">
                                <code>{e.error_type}</code>
                                <em>×{e.count}</em>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* 工具健康分排行：通栏细线列表 */}
          {data.health.length > 0 && (
            <section className="obs-ins-panel">
              <div className="obs-ins-panel-head">
                <div className="obs-ins-panel-title-wrap">
                  <h2 className="obs-wb-card-title">{tr('settingsOps.obs.insights.healthTitle')}</h2>
                  <span className="obs-ins-panel-meta">{tr('settingsOps.obs.insights.healthMeta')}</span>
                </div>
                {data.health.length > 12 && (
                  <button
                    type="button"
                    className="obs-wb-link-btn"
                    onClick={() => setShowAllHealth((v) => !v)}
                  >
                    {showAllHealth ? tr('settingsOps.obs.insights.healthCollapse') : tr('settingsOps.obs.insights.healthExpandAll', { count: data.health.length })}
                  </button>
                )}
              </div>

              <div className="obs-ins-health-table">
                <div className="obs-ins-health-head" aria-hidden="true">
                  <span>{tr('settingsOps.obs.insights.healthColTool')}</span>
                  <span>{tr('settingsOps.obs.insights.healthColIndex')}</span>
                  <span className="right">{tr('settingsOps.obs.insights.healthColScore')}</span>
                  <span className="right">{tr('settingsOps.obs.insights.healthColMeta')}</span>
                </div>
                {healthRows.map((h) => {
                  const cls = h.health_score < 50 ? 'bad' : h.health_score < 75 ? 'warn' : 'good'
                  return (
                    <div key={h.tool} className="obs-ins-health-row">
                      <span className="obs-ins-health-tool" title={h.tool}>
                        {h.tool}
                      </span>
                      <span className="obs-ins-health-bar-wrap">
                        <span
                          className={`obs-ins-health-bar ${cls}`}
                          style={{ width: `${Math.max(2, h.health_score)}%` }}
                        />
                      </span>
                      <span className={`obs-ins-health-score ${cls}`}>
                        {h.health_score.toFixed(1)}
                      </span>
                      <span className="obs-ins-health-meta">
                        {h.total_calls.toLocaleString()} 次 · {(h.success_rate * 100).toFixed(0)}%
                        {h.p95_time_ms !== null && ` · P95 ${formatMs(h.p95_time_ms)}`}
                      </span>
                    </div>
                  )
                })}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  )
}

function InsightIssueRow({
  issue,
  expanded,
  onToggle,
}: {
  issue: InsightIssue
  expanded: boolean
  onToggle: () => void
}) {
  const { t: tr } = useI18n()
  const metricText = formatIssueMetric(issue)
  const hasToolPrefix = Boolean(issue.tool && issue.title.startsWith(`${issue.tool} `))

  return (
    <div className={`obs-ins-row ${expanded ? 'is-expanded' : ''}`} role="listitem">
      <button
        type="button"
        className="obs-ins-row-trigger"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className={`obs-ins-dot ${issue.severity}`} aria-hidden="true" />

        <div className="obs-ins-row-main">
          <div className="obs-ins-row-title">
            {hasToolPrefix ? (
              <>
                <code className="obs-ins-tool-code">{issue.tool}</code>
                <span>{issue.title.slice(issue.tool.length)}</span>
              </>
            ) : (
              <span>{issue.title}</span>
            )}
          </div>
          <div className="obs-ins-row-detail">{issue.detail}</div>
        </div>

        <div className="obs-ins-row-right">
          {metricText && (
            <span className={`obs-ins-row-metric ${issue.severity}`}>{metricText}</span>
          )}
          <span className="obs-ins-row-cat">
            {CATEGORY_LABELS[issue.category] || issue.category}
          </span>
          <span className="obs-ins-row-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        </div>
      </button>

      {expanded && (
        <div className="obs-ins-row-drawer">
          <div className="obs-ins-suggestion-strip">
            <Lightbulb size={13} className="obs-ins-suggestion-icon" />
            <div className="obs-ins-suggestion-body">
              <span className="obs-ins-suggestion-text">{issue.suggestion}</span>
              {(issue.category === 'cold' || issue.category === 'json_repair') && (
                <button
                  type="button"
                  className="obs-wb-link-btn obs-ins-ext-link"
                  onClick={() => jumpToSettingsTab('tools')}
                >
                  {tr('settingsOps.obs.insights.goViewTools')}
                  <ArrowUpRight size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

/* ========================================================================
   Tab 4: Prompt Cache 命中率（多采样窗口 + 可读诊断文案 + 切片明细）
   ======================================================================== */

function CacheTab({ agentNameMap }: { agentNameMap: Record<string, string> }) {
  const { t: tr } = useI18n()
  const [sampleSize, setSampleSize] = useState<number>(1000)
  const [summary, setSummary] = useState<PromptCacheSummary | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (limit: number) => {
    setLoading(true)
    setError(null)
    try {
      const resp = await fetchPromptCacheStats(limit, false)
      setSummary(resp.summary)
    } catch (e) {
      setError(e instanceof Error ? e.message : tr('settingsOps.common.unknownError'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(sampleSize)
  }, [load, sampleSize])

  const hitRatioTone =
    summary && summary.hit_ratio >= 0.7
      ? 'good'
      : summary && summary.hit_ratio >= 0.45
        ? 'warn'
        : summary && summary.call_count > 0
          ? 'bad'
          : 'neutral'

  return (
    <div className="obs-wb-pane">
      <div className="obs-wb-toolbar">
        <div className="obs-wb-seg is-sm" role="group" aria-label={tr('settingsOps.obs.cache.windowAria')}>
          {[200, 1000, 5000].map((n) => (
            <button
              key={n}
              type="button"
              className={`obs-wb-seg-btn ${sampleSize === n ? 'active' : ''}`}
              onClick={() => setSampleSize(n)}
            >
              {tr('settingsOps.obs.cache.windowCalls', { count: n })}
            </button>
          ))}
        </div>
        <div className="obs-wb-toolbar-right">
          <button
            type="button"
            className="obs-wb-btn"
            onClick={() => void load(sampleSize)}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? 'obs-wb-spin' : undefined} />
            {tr('settingsOps.common.refresh')}
          </button>
        </div>
      </div>

      {error && <ErrorBanner text={error} />}

      {!summary && !loading && !error && (
        <EmptyState
          icon={<Gauge size={28} />}
          text={tr('settingsOps.obs.cache.emptyStats')}
          hint={tr('settingsOps.obs.cache.emptyStatsHint')}
        />
      )}

      {summary && summary.call_count === 0 && (
        <EmptyState
          icon={<Gauge size={28} />}
          text={tr('settingsOps.obs.cache.emptyCalls')}
          hint={tr('settingsOps.obs.cache.emptyCallsHint')}
        />
      )}

      {summary && summary.call_count > 0 && (
        <>
          <section className={`obs-ins-hero tone-${hitRatioTone}`} aria-label={tr('settingsOps.obs.cache.heroAria')}>
            <div className="obs-ins-hero-main">
              <div className="obs-ins-hero-status">
                <span className={`obs-ins-dot ${hitRatioTone === 'neutral' ? 'info' : hitRatioTone}`} aria-hidden="true" />
                <span>
                  {hitRatioTone === 'good'
                    ? tr('settingsOps.obs.cache.statusGood')
                    : hitRatioTone === 'warn'
                      ? tr('settingsOps.obs.cache.statusWarn')
                      : tr('settingsOps.obs.cache.statusBad')}
                </span>
              </div>
              <div className="obs-ins-hero-score">
                <span className="obs-ins-hero-num">
                  <MetricNumber value={`${(summary.hit_ratio * 100).toFixed(1)}%`} />
                </span>
                <span className="obs-ins-hero-caption">{tr('settingsOps.obs.cache.overallCaption')}</span>
              </div>
              <p className="obs-ins-hero-desc">
                {hitRatioTone === 'good' && tr('settingsOps.obs.cache.descGood')}
                {hitRatioTone === 'warn' && tr('settingsOps.obs.cache.descWarn')}
                {hitRatioTone === 'bad' && tr('settingsOps.obs.cache.descBad')}
              </p>
            </div>

            <div className="obs-ins-hero-metrics is-two">
              <div className="obs-ins-metric">
                <span className="obs-ins-metric-label">{tr('settingsOps.obs.cache.sampledCalls')}</span>
                <strong className="obs-ins-metric-val">
                  {summary.call_count.toLocaleString()}
                </strong>
                <span className="obs-ins-metric-sub">{tr('settingsOps.obs.cache.sampledWindow', { count: sampleSize })}</span>
              </div>

              <div className="obs-ins-metric">
                <span className="obs-ins-metric-label">{tr('settingsOps.obs.cache.estSavings')}</span>
                <strong className="obs-ins-metric-val is-good">
                  <MetricNumber value={`~${formatTokenCount(summary.estimated_savings_tokens)}`} />
                </strong>
                <span className="obs-ins-metric-sub">{tr('settingsOps.obs.cache.estSavingsSub')}</span>
              </div>
            </div>
          </section>

          <section className="obs-kpi-strip is-three" aria-label={tr('settingsOps.obs.cache.kpiAria')}>
            <div className="obs-kpi-cell">
              <div className="obs-kpi-head">
                <span className="obs-kpi-label"><Database size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tab.cache')}</span>
              </div>
              <div className="obs-kpi-figure-row">
                <span className="obs-kpi-val is-good">
                  <MetricNumber value={formatTokenCount(summary.total_cache_read)} />
                </span>
              </div>
              <div className="obs-kpi-sub">{formatTokenExact(summary.total_cache_read)} tokens</div>
            </div>

            <div className="obs-kpi-cell">
              <div className="obs-kpi-head">
                <span className="obs-kpi-label"><Zap size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tokens.legCacheCreate')}</span>
              </div>
              <div className="obs-kpi-figure-row">
                <span className="obs-kpi-val">
                  <MetricNumber value={formatTokenCount(summary.total_cache_create)} />
                </span>
              </div>
              <div className="obs-kpi-sub">{tr('settingsOps.obs.cache.kpiWriteSub')}</div>
            </div>

            <div className="obs-kpi-cell">
              <div className="obs-kpi-head">
                <span className="obs-kpi-label"><Coins size={13} strokeWidth={1.85} /> {tr('settingsOps.obs.tokens.legInput')}</span>
              </div>
              <div className="obs-kpi-figure-row">
                <span className="obs-kpi-val">
                  <MetricNumber value={formatTokenCount(summary.total_input)} />
                </span>
              </div>
              <div className="obs-kpi-sub">{tr('settingsOps.obs.cache.kpiInputSub')}</div>
            </div>
          </section>

          {Object.keys(summary.by_agent_model).length > 0 && (
            <section className="obs-ins-panel">
              <div className="obs-ins-panel-head">
                <div className="obs-ins-panel-title-wrap">
                  <h2 className="obs-wb-card-title">{tr('settingsOps.obs.cache.sliceTitle')}</h2>
                  <span className="obs-ins-panel-meta">{tr('settingsOps.obs.cache.sliceMeta')}</span>
                </div>
              </div>
              <div className="obs-wb-table-wrap">
                <table className="obs-wb-table">
                  <thead>
                    <tr>
                      <th className="obs-wb-th">{tr('settingsOps.obs.tokens.colAgent')}</th>
                      <th className="obs-wb-th">{tr('settingsOps.obs.tokens.colModel')}</th>
                      <th className="obs-wb-th right">{tr('settingsOps.obs.cache.colCalls')}</th>
                      <th className="obs-wb-th right">{tr('settingsOps.obs.tokens.colHitRate')}</th>
                      <th className="obs-wb-th right">{tr('settingsOps.obs.tab.cache')}</th>
                      <th className="obs-wb-th right">{tr('settingsOps.obs.cache.estSavings')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(summary.by_agent_model)
                      .sort(([, a], [, b]) => b.total_cache_read - a.total_cache_read)
                      .map(([key, slot]) => (
                        <SliceRow key={key} agentModel={key} slot={slot} agentNameMap={agentNameMap} />
                      ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <div className="obs-wb-footnote">
            {tr('settingsOps.obs.cache.footnoteLead', { count: sampleSize })}<code>cache_read × 0.9</code>{tr('settingsOps.obs.cache.footnoteTail')}
          </div>
        </>
      )}
    </div>
  )
}

function SliceRow({
  agentModel,
  slot,
  agentNameMap,
}: {
  agentModel: string
  slot: PromptCacheSummarySlot
  agentNameMap: Record<string, string>
}) {
  const { t: tr } = useI18n()
  const [agentId, model] = agentModel.split('|')
  const tone = slot.hit_ratio >= 0.7 ? 'good' : slot.hit_ratio >= 0.45 ? 'warn' : 'bad'
  const agentDisplay = agentNameMap[agentId] || agentId
  return (
    <tr>
      <td className="obs-wb-td name" title={agentId !== agentDisplay ? `agent_id: ${agentId}` : undefined}>
        {agentDisplay || <span className="obs-wb-muted">{tr('settingsOps.obs.cache.unknown')}</span>}
      </td>
      <td className="obs-wb-td mono">{model || <span className="obs-wb-muted">{tr('settingsOps.obs.cache.unknown')}</span>}</td>
      <td className="obs-wb-td num">{slot.call_count.toLocaleString()}</td>
      <td className="obs-wb-td num">
        <span className={`obs-wb-pill ${tone}`}>{(slot.hit_ratio * 100).toFixed(1)}%</span>
      </td>
      <td className="obs-wb-td num">{formatTokenCount(slot.total_cache_read)}</td>
      <td className="obs-wb-td num save">~{formatTokenCount(slot.estimated_savings_tokens)}</td>
    </tr>
  )
}

/* ========================================================================
   Shared Small Components & Formatters
   ======================================================================== */

function ThSort({
  field,
  label,
  current,
  order,
  onSort,
  align,
}: {
  field: SortField
  label: string
  current: SortField
  order: SortOrder
  onSort: (f: SortField) => void
  align?: 'right'
}) {
  const isActive = current === field
  return (
    <th
      className={`obs-wb-th sortable ${align === 'right' ? 'right' : ''} ${isActive ? 'is-sorted' : ''}`}
      onClick={() => onSort(field)}
    >
      <span className="obs-wb-th-content">
        {label}
        {isActive ? (
          order === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />
        ) : (
          <ArrowUpDown size={11} className="obs-wb-sort-idle" />
        )}
      </span>
    </th>
  )
}

function RatePill({ rate, text }: { rate: number; text: string }) {
  const tone = rate >= 95 ? 'good' : rate >= 80 ? 'warn' : 'bad'
  return <span className={`obs-wb-pill ${tone}`}>{text}</span>
}

function ErrorBanner({ text }: { text: string }) {
  return (
    <div className="obs-wb-error-banner">
      <AlertCircle size={15} /> {text}
    </div>
  )
}

function EmptyState({ icon, text, hint }: { icon: React.ReactNode; text: string; hint: string }) {
  return (
    <div className="obs-wb-empty">
      <div className="obs-wb-empty-icon">{icon}</div>
      <div className="obs-wb-empty-text">{text}</div>
      {hint && <div className="obs-wb-empty-hint">{hint}</div>}
    </div>
  )
}

function MetricNumber({ value }: { value: string }) {
  const match = value.match(/^([~+-]?)([0-9.,]+)(.*)$/)
  if (!match) return <>{value}</>
  const [, prefix, digits, unit] = match
  return (
    <>
      {prefix && <span className="obs-kpi-prefix">{prefix}</span>}
      <span>{digits}</span>
      {unit && <span className="obs-kpi-unit">{unit}</span>}
    </>
  )
}

function CompositionBar({
  input,
  output,
  cacheRead,
  cacheCreate,
}: {
  input: number
  output: number
  cacheRead: number
  cacheCreate: number
}) {
  const total = input + output + cacheRead + cacheCreate
  if (total <= 0) return null
  return (
    <div
      className="obs-comp-bar"
      aria-hidden="true"
      title={`未缓存输入 ${((input / total) * 100).toFixed(1)}% · 输出 ${((output / total) * 100).toFixed(1)}% · 缓存命中 ${((cacheRead / total) * 100).toFixed(1)}%${cacheCreate > 0 ? ` · 缓存写入 ${((cacheCreate / total) * 100).toFixed(1)}%` : ''}`}
    >
      {input > 0 && <span className="seg input" style={{ flexGrow: input }} />}
      {output > 0 && <span className="seg output" style={{ flexGrow: output }} />}
      {cacheRead > 0 && <span className="seg cache-read" style={{ flexGrow: cacheRead }} />}
      {cacheCreate > 0 && <span className="seg cache-create" style={{ flexGrow: cacheCreate }} />}
    </div>
  )
}

function computeNiceAxisScale(maxVal: number): { ceiling: number; mid: number } {
  if (!Number.isFinite(maxVal) || maxVal <= 0) {
    return { ceiling: 100, mid: 50 }
  }
  const target = maxVal * 1.06
  const magnitude = 10 ** Math.floor(Math.log10(target))
  const normalized = target / magnitude
  const niceSteps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
  const step = niceSteps.find((s) => s >= normalized) ?? 10
  const ceiling = step * magnitude
  return { ceiling, mid: ceiling / 2 }
}

function formatAxisTick(n: number): string {
  const raw = formatTokenCount(n)
  return raw.replace(/\.0+(?=[KMBT]?$)/, '')
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(1)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}
