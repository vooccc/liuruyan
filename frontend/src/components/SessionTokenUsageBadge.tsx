/**
 * 输入框底栏 per-session 上下文圆环与透明观察面板（v5.2 定稿版）。
 *
 * - 平时紧贴模型选择器右侧，仅显示一枚极轻的 16px 进度圆环（零文字噪音）
 * - 变色预警同时对齐「模型窗口占比」与「后端真实历史压缩水位」
 * - 悬停或点击向上展开沉稳克制的单列卡片：
 *   1. 上下文窗口（视觉唯一主角）：上游实测总占用 + 精准等比例低饱和莫兰迪彩条 + 对齐构成表（悬停显箭头，点击原地手风琴下钻）
 *   2. 运行状态微卡：历史压缩水位（极细辅助水位线）+ 缓存命中（本次请求 vs 会话累计，去冗余绿条与重复徽章）
 *   3. 本次会话累计账单：默认折叠单行，点击展开完整明细
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, Sparkles } from 'lucide-react'
import { useI18n } from '../i18n'
import {
  useAppStore,
  type BreakdownDetailItem,
  type BreakdownDetailKey,
  type CompactionState,
  type ContextBreakdown,
} from '../stores/useAppStore'

interface Props {
  sessionId: string | null | undefined
}

const RING_RADIUS = 7
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

type SegmentKey = BreakdownDetailKey

interface SegmentSpec {
  key: SegmentKey
  color: string
}

/**
 * 固定顺序：稳定前缀 → 动态尾部（与进度条从左到右严格一一对应，不按大小动态重排）。
 * 采用低饱和石印/莫兰迪色板，与暖纸/深墨主题自然融合，避免高饱和彩虹色割裂感。
 */
const BREAKDOWN_SEGMENTS: SegmentSpec[] = [
  { key: 'tools', color: '#7c6fb0' },
  { key: 'system', color: '#4a8f73' },
  { key: 'checkpoint', color: '#4d889c' },
  { key: 'rulesSkills', color: '#5c938c' },
  { key: 'memory', color: '#c2843a' },
  { key: 'messages', color: '#4f7bc2' },
  { key: 'toolResults', color: '#b8647b' },
  { key: 'dynamic', color: '#788292' },
]

function fmtNum(n: number): string {
  if (!n || n < 0) return '0'
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return (n / 1000).toFixed(n < 100_000 ? 1 : 0).replace(/\.0$/, '') + 'K'
  return (n / 1_000_000).toFixed(2).replace(/\.?0+$/, '') + 'M'
}

/** 统一保留 1 位小数，保证右列百分比小数点垂直齐整。 */
function fmtPct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0%'
  if (pct >= 100) return '100%'
  if (pct < 0.1) return '<0.1%'
  return `${pct.toFixed(1)}%`
}

function fmtSignedNum(n: number): string {
  if (!n) return '0'
  return `${n > 0 ? '+' : '-'}${fmtNum(Math.abs(n))}`
}

function fmtSignedPct(pct: number): string {
  if (!Number.isFinite(pct) || pct === 0) return '0%'
  const sign = pct > 0 ? '+' : '-'
  const abs = Math.abs(pct)
  if (abs < 0.1) return `${sign}<0.1%`
  return `${sign}${abs.toFixed(1)}%`
}

function fmtTime(iso?: string): string {
  if (!iso) return '—'
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    const ss = String(d.getSeconds()).padStart(2, '0')
    return `${hh}:${mm}:${ss}`
  } catch {
    return '—'
  }
}

function calcCacheRate(input: number, cacheRead: number, cacheCreate: number): number {
  const denom = input + cacheRead + cacheCreate
  if (denom <= 0) return 0
  return (cacheRead / denom) * 100
}

function cacheTone(rate: number): 'high' | 'mid' | 'low' {
  if (rate >= 50) return 'high'
  if (rate >= 15) return 'mid'
  return 'low'
}

function readSegmentValue(bd: ContextBreakdown, key: SegmentKey): number {
  switch (key) {
    case 'tools':
      return Number(bd.tools) || 0
    case 'system':
      return Number(bd.system) || 0
    case 'checkpoint':
      return Number(bd.checkpoint) || 0
    case 'rulesSkills':
      return Number(bd.rulesSkills) || 0
    case 'memory':
      return Number(bd.memory) || 0
    case 'messages':
      return Number(bd.messages) || 0
    case 'toolResults':
      return Number(bd.toolResults) || 0
    case 'dynamic':
      return bd.dynamic != null ? Number(bd.dynamic) || 0 : Number(bd.extra) || 0
  }
}

function openSettingsTab(tab: string, agentId?: string | null): void {
  try {
    window.dispatchEvent(new CustomEvent('lry:open-settings', { detail: { tab, agentId } }))
  } catch {
    /* ignore */
  }
}

function resolveCompactionAlert(comp?: CompactionState | null): 'normal' | 'approaching' | 'warn' | 'bad' {
  if (!comp || comp.overflowThreshold <= 0) return 'normal'
  if (comp.status === 'overflow' || comp.historyTokens > comp.overflowThreshold) return 'bad'
  if (comp.status === 'warning' || (comp.warningThreshold > 0 && comp.historyTokens > comp.warningThreshold)) {
    return 'warn'
  }
  if (comp.warningThreshold > 0 && comp.historyTokens > comp.warningThreshold * 0.85) {
    return 'approaching'
  }
  return 'normal'
}

export function SessionTokenUsageBadge({ sessionId }: Props) {
  const { t } = useI18n()
  const usage = useAppStore((s) =>
    sessionId ? s.sessions[sessionId]?.tokenUsage ?? null : null,
  )
  const [hover, setHover] = useState(false)
  const [pinned, setPinned] = useState(false)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const [expandedSegKey, setExpandedSegKey] = useState<SegmentKey | null>(null)
  const [billingExpanded, setBillingExpanded] = useState(false)
  const anchorRef = useRef<HTMLDivElement>(null)
  const isOpen = hover || pinned

  useEffect(() => {
    if (!pinned) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) {
        setPinned(false)
        setHover(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinned(false)
        setHover(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [pinned])

  useEffect(() => {
    setPinned(false)
    setHover(false)
    setHoveredKey(null)
    setExpandedSegKey(null)
    setBillingExpanded(false)
  }, [sessionId])

  useEffect(() => {
    if (!isOpen) {
      setHoveredKey(null)
      setExpandedSegKey(null)
    }
  }, [isOpen])

  const display = useMemo(() => {
    if (!usage || usage.calls === 0) return null
    const bd = usage.contextBreakdown
    const ctxLen = bd?.contextLength || 0
    const lastCall = usage.lastCall && usage.lastCall.promptTokens > 0 ? usage.lastCall : null
    const hasRealPrompt = lastCall != null
    const estimatedTotal = bd?.total || 0
    const heroUsed = hasRealPrompt ? lastCall.promptTokens : estimatedTotal

    const allSegs = bd
      ? BREAKDOWN_SEGMENTS.map((spec) => {
          const label = t(`chatx.token.seg.${spec.key}.label`)
          const hint = t(`chatx.token.seg.${spec.key}.hint`)
          const value = readSegmentValue(bd, spec.key)
          const sharePct = estimatedTotal > 0 ? (value / estimatedTotal) * 100 : 0
          const windowPct = ctxLen > 0 ? (value / ctxLen) * 100 : 0
          const rawItems = bd.details?.[spec.key]
          const details: BreakdownDetailItem[] = Array.isArray(rawItems)
            ? rawItems.filter((it) => it && it.tokens > 0)
            : []
          let detailHint = hint
          if (spec.key === 'tools' && bd.toolsMeta && bd.toolsMeta.count > 0) {
            const parts = [t('chatx.token.toolsMetaCount', { count: bd.toolsMeta.count })]
            if (bd.toolsMeta.mcpCount > 0) parts.push(t('chatx.token.toolsMetaMcp', { count: bd.toolsMeta.mcpCount }))
            if (bd.toolsMeta.deferredActive) parts.push(t('chatx.token.toolsMetaDeferred'))
            detailHint = t('chatx.token.toolsMetaHint', { parts: parts.join(' · ') })
          }
          return {
            ...spec,
            label,
            hint,
            value,
            sharePct,
            windowPct,
            detailHint,
            details,
          }
        })
      : null

    const visibleSegs = allSegs ? allSegs.filter((s) => s.value > 0) : null

    const heroPctRaw = ctxLen > 0 && heroUsed > 0 ? (heroUsed / ctxLen) * 100 : ctxLen > 0 ? 0 : null
    const heroPctRounded = heroPctRaw == null ? null : Math.round(heroPctRaw)
    const ringPct =
      heroPctRaw == null ? 0 : Math.min(Math.max(heroPctRaw, heroPctRaw > 0 ? 4 : 0), 100)

    const remainingTokens = ctxLen > 0 ? Math.max(0, ctxLen - heroUsed) : null
    const remainingPct = ctxLen > 0 && remainingTokens != null ? (remainingTokens / ctxLen) * 100 : null

    // 统一正负估算差额口径：外层彩条严格等于真实已用占比，内部色段精确切分外层宽度
    const unattributedDelta =
      hasRealPrompt && estimatedTotal > 0 ? lastCall.promptTokens - estimatedTotal : 0
    const showDeltaRow =
      hasRealPrompt &&
      estimatedTotal > 0 &&
      (Math.abs(unattributedDelta) >= 100 ||
        (ctxLen > 0 && (Math.abs(unattributedDelta) / ctxLen) * 100 >= 0.05))
    const deltaWindowPct = ctxLen > 0 && showDeltaRow ? (unattributedDelta / ctxLen) * 100 : 0
    const showPositiveDeltaInBar = showDeltaRow && unattributedDelta > 0
    const isNegativeDelta = showDeltaRow && unattributedDelta < 0
    const innerBarDenom = showPositiveDeltaInBar
      ? estimatedTotal + unattributedDelta
      : estimatedTotal
    const usedBarWidthPct = heroPctRaw != null ? Math.min(100, Math.max(0, heroPctRaw)) : 0

    // 窗口阈值与后端历史压缩状态双轨联动预警
    const compaction = bd?.compaction ?? null
    const compactionAlert = resolveCompactionAlert(compaction)
    const windowTone: 'normal' | 'warn' | 'bad' =
      heroPctRounded == null
        ? 'normal'
        : heroPctRounded >= 85
          ? 'bad'
          : heroPctRounded >= 70
            ? 'warn'
            : 'normal'

    let tone: 'normal' | 'warn' | 'bad' = windowTone
    if (compactionAlert === 'bad') {
      tone = 'bad'
    } else if ((compactionAlert === 'warn' || compactionAlert === 'approaching') && tone === 'normal') {
      tone = 'warn'
    }

    // 底栏极简文字：窗口 ≥70% 露百分比；仅在历史真实进入 warning/overflow 时轻露「压缩」
    let triggerText: string | null = null
    if (heroPctRounded != null && heroPctRounded >= 70) {
      triggerText = `${heroPctRounded}%`
    } else if (compactionAlert === 'warn' || compactionAlert === 'bad') {
      triggerText = t('chatx.token.triggerCompact')
    }

    // 缓存命中率（本次真实 + 会话累计真实）
    const cumulativeCacheRate = calcCacheRate(usage.input, usage.cacheRead, usage.cacheCreate)
    const lastCallCacheRate = lastCall
      ? calcCacheRate(lastCall.input, lastCall.cacheRead, lastCall.cacheCreate)
      : null
    const lastCallUncached = lastCall ? lastCall.input + lastCall.cacheCreate : 0

    // 智能优化提示
    const hints: Array<{ text: string; actionLabel?: string; tab?: string }> = []
    if (bd && allSegs && estimatedTotal > 0) {
      const toolsSeg = allSegs.find((s) => s.key === 'tools')
      const msgsSeg = allSegs.find((s) => s.key === 'messages')
      const toolResSeg = allSegs.find((s) => s.key === 'toolResults')
      if (toolsSeg && toolsSeg.sharePct > 40) {
        hints.push({ text: t('chatx.token.hintToolsHigh'), actionLabel: t('chatx.token.hintToolsAction'), tab: 'tools' })
      }
      const historyShare = (msgsSeg?.sharePct || 0) + (toolResSeg?.sharePct || 0)
      if (
        (compactionAlert === 'warn' || compactionAlert === 'bad') ||
        (historyShare > 75 && heroPctRounded != null && heroPctRounded >= 50)
      ) {
        hints.push({ text: t('chatx.token.hintHistoryHigh') })
      }
    }

    return {
      calls: usage.calls,
      lastCallAt: fmtTime(usage.lastCallAt),
      raw: usage,
      lastCall,
      hasRealPrompt,
      bd,
      visibleSegs,
      estimatedTotal,
      heroUsed,
      ctxLen,
      heroPctRaw,
      heroPctRounded,
      remainingTokens,
      remainingPct,
      unattributedDelta,
      showDeltaRow,
      deltaWindowPct,
      showPositiveDeltaInBar,
      isNegativeDelta,
      innerBarDenom,
      usedBarWidthPct,
      ringPct,
      dashOffset: RING_CIRCUMFERENCE * (1 - ringPct / 100),
      tone,
      triggerText,
      compaction,
      compactionAlert,
      cumulativeCacheRate,
      lastCallCacheRate,
      lastCallUncached,
      hints,
    }
  }, [usage, t])

  if (!display) {
    return null
  }

  const ariaLabel =
    display.heroPctRounded != null && display.ctxLen > 0
      ? t('chatx.token.ariaWithWindow', {
          pct: display.heroPctRounded,
          used: fmtNum(display.heroUsed),
          ctxLen: fmtNum(display.ctxLen),
          total: display.raw.total.toLocaleString(),
          calls: display.calls,
        })
      : t('chatx.token.ariaNoWindow', {
          total: display.raw.total.toLocaleString(),
          calls: display.calls,
        })

  const compactionStatusLabel =
    display.compactionAlert === 'bad'
      ? t('chatx.token.compaction.bad')
      : display.compactionAlert === 'warn'
        ? t('chatx.token.compaction.warn')
        : display.compactionAlert === 'approaching'
          ? t('chatx.token.compaction.approaching')
          : t('chatx.token.compaction.normal')

  const compactionStatusTone =
    display.compactionAlert === 'bad'
      ? 'bad'
      : display.compactionAlert === 'warn' || display.compactionAlert === 'approaching'
        ? 'warn'
        : 'ok'

  const compactionDecisionLabel =
    display.compaction?.lastDecisionStatus === 'overflow'
      ? t('chatx.token.compactionDecision.overflow')
      : display.compaction?.lastDecisionStatus === 'warning'
        ? t('chatx.token.compactionDecision.warning')
        : display.compaction?.lastDecisionStatus === 'ok'
          ? t('chatx.token.compactionDecision.ok')
          : null

  const compactionTooltip = display.compaction
    ? [
        t('chatx.token.compactionTooltipHistory', { tokens: fmtNum(display.compaction.historyTokens) }),
        display.compaction.lastDecisionTokens != null && compactionDecisionLabel
          ? t('chatx.token.compactionTooltipLast', {
              status: compactionDecisionLabel,
              tokens: fmtNum(display.compaction.lastDecisionTokens),
            })
          : null,
        t('chatx.token.compactionTooltipThresholds', {
          warn: fmtNum(display.compaction.warningThreshold),
          overflow: fmtNum(display.compaction.overflowThreshold),
        }),
      ]
        .filter(Boolean)
        .join(t('chatx.token.compactionTooltipSep'))
    : ''

  const showBillingBody = !display.bd || billingExpanded
  const activeFocusKey = hoveredKey ?? expandedSegKey
  const hasCompactionRow = Boolean(display.bd && (display.compaction || display.bd.compactThreshold))

  const heroUsedTooltip = display.hasRealPrompt
    ? display.estimatedTotal > 0
      ? t('chatx.token.heroTooltipRealWithEst', {
          used: display.heroUsed.toLocaleString(),
          estimated: display.estimatedTotal.toLocaleString(),
          delta: fmtSignedNum(display.unattributedDelta),
        })
      : t('chatx.token.heroTooltipReal', { used: display.heroUsed.toLocaleString() })
    : t('chatx.token.heroTooltipEst')

  return (
    <div
      ref={anchorRef}
      className={`token-usage-badge tone-${display.tone}${isOpen ? ' is-open' : ''}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        type="button"
        className="token-usage-badge__trigger"
        onClick={() => setPinned((prev) => !prev)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && isOpen) {
            e.stopPropagation()
            setPinned(false)
            setHover(false)
          }
        }}
        aria-label={ariaLabel}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
      >
        <svg
          className="token-usage-badge__ring"
          width="16"
          height="16"
          viewBox="0 0 20 20"
          aria-hidden="true"
        >
          <circle
            className="token-usage-badge__ring-track"
            cx="10"
            cy="10"
            r={RING_RADIUS}
            fill="none"
            strokeWidth="2.2"
          />
          {display.ringPct > 0 && (
            <circle
              className="token-usage-badge__ring-progress"
              cx="10"
              cy="10"
              r={RING_RADIUS}
              fill="none"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={display.dashOffset}
              transform="rotate(-90 10 10)"
            />
          )}
        </svg>
        {display.triggerText && (
          <span className="token-usage-badge__pct">{display.triggerText}</span>
        )}
      </button>

      {isOpen && (
        <div className="token-usage-badge__popover-wrap">
          <div
            className="token-usage-badge__tooltip"
            role="dialog"
            aria-label={t('chatx.token.dialogAria')}
          >
            {/* ── 1. 上下文窗口与构成（视觉唯一主角，点击支持下钻） ── */}
            {display.bd && display.visibleSegs && (
              <div className="token-usage-badge__section">
                <div className="token-usage-badge__head">
                  <span className="token-usage-badge__title">{t('chatx.token.contextWindow')}</span>
                  {display.bd.model && (
                    <span className="token-usage-badge__model-name" title={display.bd.model}>
                      {display.bd.model}
                    </span>
                  )}
                </div>

                {display.ctxLen > 0 ? (
                  <>
                    <div className="token-usage-badge__hero-row">
                      <span className={`token-usage-badge__hero-pct tone-${display.tone}`}>
                        {display.heroPctRaw != null ? fmtPct(display.heroPctRaw) : '0%'}
                      </span>
                      <span
                        className="token-usage-badge__hero-used"
                        title={heroUsedTooltip}
                      >
                        <strong>{fmtNum(display.heroUsed)}</strong>
                        <span> / {fmtNum(display.ctxLen)}</span>
                      </span>
                    </div>

                    <div className="token-usage-badge__ctxbar">
                      <div className="token-usage-badge__ctxbar-track">
                        {display.usedBarWidthPct > 0 && display.innerBarDenom > 0 && (
                          <div
                            className="token-usage-badge__ctxbar-used"
                            style={{ width: `${display.usedBarWidthPct}%` }}
                          >
                            {display.visibleSegs.map((seg) => {
                              const widthPct = (seg.value / display.innerBarDenom) * 100
                              const isDimmed = activeFocusKey != null && activeFocusKey !== seg.key
                              const isActive = activeFocusKey === seg.key
                              return (
                                <div
                                  key={seg.key}
                                  className={`token-usage-badge__ctxbar-seg${isDimmed ? ' is-dimmed' : ''}${isActive ? ' is-active' : ''}`}
                                  style={{
                                    width: `${widthPct}%`,
                                    background: seg.color,
                                  }}
                                  onMouseEnter={() => setHoveredKey(seg.key)}
                                  onMouseLeave={() => setHoveredKey(null)}
                                  onClick={() => {
                                    if (seg.details.length > 0) {
                                      setPinned(true)
                                      setExpandedSegKey((prev) =>
                                        prev === seg.key ? null : seg.key,
                                      )
                                    }
                                  }}
                                  title={
                                    display.isNegativeDelta
                                      ? t('chatx.token.segBarTitleNeg', {
                                          label: seg.label,
                                          value: fmtNum(seg.value),
                                          windowPct: fmtPct(seg.windowPct),
                                        })
                                      : t('chatx.token.segBarTitlePos', {
                                          label: seg.label,
                                          value: fmtNum(seg.value),
                                          windowPct: fmtPct(seg.windowPct),
                                          sharePct: fmtPct(seg.sharePct),
                                        })
                                  }
                                />
                              )
                            })}
                            {display.showPositiveDeltaInBar && (
                              <div
                                className={`token-usage-badge__ctxbar-seg token-usage-badge__ctxbar-seg--delta${activeFocusKey != null && activeFocusKey !== '__delta__' ? ' is-dimmed' : ''}${activeFocusKey === '__delta__' ? ' is-active' : ''}`}
                                style={{
                                  width: `${(display.unattributedDelta / display.innerBarDenom) * 100}%`,
                                }}
                                onMouseEnter={() => setHoveredKey('__delta__')}
                                onMouseLeave={() => setHoveredKey(null)}
                                title={t('chatx.token.deltaBarTitle', {
                                  delta: fmtSignedNum(display.unattributedDelta),
                                })}
                              />
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </>
                ) : null}

                <div className="token-usage-badge__seg-list">
                  {display.visibleSegs.map((seg) => {
                    const canDrill = seg.details.length > 0
                    const isExpanded = expandedSegKey === seg.key
                    const isActive = activeFocusKey === seg.key
                    const isDimmed = activeFocusKey != null && activeFocusKey !== seg.key
                    const detailSum = seg.details.reduce((acc, it) => acc + it.tokens, 0)
                    const parentTotal = seg.value
                    const unexplained = parentTotal - detailSum
                    const showUnexplainedRow =
                      unexplained > 0 &&
                      (unexplained >= 200 || unexplained / Math.max(parentTotal, 1) >= 0.05)
                    const overSumDelta = detailSum - parentTotal
                    const showOverSumNote =
                      overSumDelta >= 200 && overSumDelta / Math.max(parentTotal, 1) >= 0.05

                    return (
                      <div key={seg.key} className="token-usage-badge__seg-item">
                        {canDrill ? (
                          <button
                            type="button"
                            className={`token-usage-badge__seg-row is-drillable${isExpanded ? ' is-expanded' : ''}${isActive ? ' is-active' : ''}${isDimmed ? ' is-dimmed' : ''}`}
                            onMouseEnter={() => setHoveredKey(seg.key)}
                            onMouseLeave={() => setHoveredKey(null)}
                            onClick={() => {
                              setPinned(true)
                              setExpandedSegKey((prev) => (prev === seg.key ? null : seg.key))
                            }}
                            aria-expanded={isExpanded}
                            title={t('chatx.token.segRowTitleDrill', {
                              hint: seg.detailHint,
                              sharePct: fmtPct(seg.sharePct),
                            })}
                          >
                            <span className="token-usage-badge__seg-label">
                              <span
                                className="token-usage-badge__segdot"
                                style={{ background: seg.color }}
                              />
                              <span>{seg.label}</span>
                              <ChevronRight size={11} className="token-usage-badge__seg-caret" />
                            </span>
                            <span className="token-usage-badge__seg-right">
                              <span className="token-usage-badge__seg-tok">{fmtNum(seg.value)}</span>
                              {display.ctxLen > 0 && (
                                <span className="token-usage-badge__seg-pct">
                                  {fmtPct(seg.windowPct)}
                                </span>
                              )}
                            </span>
                          </button>
                        ) : (
                          <div
                            className={`token-usage-badge__seg-row${isActive ? ' is-active' : ''}${isDimmed ? ' is-dimmed' : ''}`}
                            onMouseEnter={() => setHoveredKey(seg.key)}
                            onMouseLeave={() => setHoveredKey(null)}
                            title={t('chatx.token.segRowTitle', {
                              hint: seg.detailHint,
                              sharePct: fmtPct(seg.sharePct),
                            })}
                          >
                            <span className="token-usage-badge__seg-label">
                              <span
                                className="token-usage-badge__segdot"
                                style={{ background: seg.color }}
                              />
                              <span>{seg.label}</span>
                            </span>
                            <span className="token-usage-badge__seg-right">
                              <span className="token-usage-badge__seg-tok">{fmtNum(seg.value)}</span>
                              {display.ctxLen > 0 && (
                                <span className="token-usage-badge__seg-pct">
                                  {fmtPct(seg.windowPct)}
                                </span>
                              )}
                            </span>
                          </div>
                        )}

                        {canDrill && isExpanded && (
                          <div
                            className="token-usage-badge__drilldown"
                            style={{ borderLeftColor: seg.color }}
                          >
                            {seg.details.map((item, idx) => {
                              const subShare =
                                parentTotal > 0 ? (item.tokens / parentTotal) * 100 : 0
                              const subWinPct =
                                display.ctxLen > 0 ? (item.tokens / display.ctxLen) * 100 : 0
                              return (
                                <div
                                  key={`${item.label}-${idx}`}
                                  className="token-usage-badge__drill-row"
                                  title={
                                    display.ctxLen > 0
                                      ? t('chatx.token.drillRowTitleWin', {
                                          label: item.label,
                                          tokens: item.tokens.toLocaleString(),
                                          segLabel: seg.label,
                                          subShare: fmtPct(subShare),
                                          subWinPct: fmtPct(subWinPct),
                                        })
                                      : t('chatx.token.drillRowTitle', {
                                          label: item.label,
                                          tokens: item.tokens.toLocaleString(),
                                          segLabel: seg.label,
                                          subShare: fmtPct(subShare),
                                        })
                                  }
                                >
                                  <span className="token-usage-badge__drill-left">
                                    <span className="token-usage-badge__drill-name">
                                      {item.label}
                                    </span>
                                    {item.meta && (
                                      <span className="token-usage-badge__drill-meta">
                                        {item.meta}
                                      </span>
                                    )}
                                  </span>
                                  <span className="token-usage-badge__drill-right">
                                    <span className="token-usage-badge__drill-tok">
                                      {fmtNum(item.tokens)}
                                    </span>
                                    <span className="token-usage-badge__drill-pct">
                                      {fmtPct(subShare)}
                                    </span>
                                  </span>
                                </div>
                              )
                            })}
                            {showUnexplainedRow && (
                              <div
                                className="token-usage-badge__drill-row is-muted"
                                title={t('chatx.token.unexplainedTitle', {
                                  parentTotal: parentTotal.toLocaleString(),
                                  detailSum: detailSum.toLocaleString(),
                                })}
                              >
                                <span className="token-usage-badge__drill-left">
                                  <span className="token-usage-badge__drill-name">{t('chatx.token.unexplained')}</span>
                                </span>
                                <span className="token-usage-badge__drill-right">
                                  <span className="token-usage-badge__drill-tok">
                                    {fmtNum(unexplained)}
                                  </span>
                                  <span className="token-usage-badge__drill-pct">
                                    {fmtPct((unexplained / parentTotal) * 100)}
                                  </span>
                                </span>
                              </div>
                            )}
                            {showOverSumNote && (
                              <div className="token-usage-badge__drill-note">
                                {t('chatx.token.overSumNote', {
                                  detailSum: fmtNum(detailSum),
                                  overSumDelta: fmtNum(overSumDelta),
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}

                  {display.showDeltaRow && (
                    <div
                      className={`token-usage-badge__seg-row is-overhead${activeFocusKey === '__delta__' ? ' is-active' : ''}${activeFocusKey != null && activeFocusKey !== '__delta__' ? ' is-dimmed' : ''}`}
                      onMouseEnter={() => setHoveredKey('__delta__')}
                      onMouseLeave={() => setHoveredKey(null)}
                      title={
                        display.unattributedDelta > 0
                          ? t('chatx.token.deltaRowTitlePos', {
                              used: display.heroUsed.toLocaleString(),
                              estimated: display.estimatedTotal.toLocaleString(),
                              delta: fmtSignedNum(display.unattributedDelta),
                            })
                          : t('chatx.token.deltaRowTitleNeg', {
                              estimated: display.estimatedTotal.toLocaleString(),
                              used: display.heroUsed.toLocaleString(),
                              delta: fmtSignedNum(display.unattributedDelta),
                            })
                      }
                    >
                      <span className="token-usage-badge__seg-label">
                        <span className="token-usage-badge__segdot is-overhead" />
                        <span>{t('chatx.token.deltaLabel')}</span>
                      </span>
                      <span className="token-usage-badge__seg-right">
                        <span className="token-usage-badge__seg-tok">
                          {fmtSignedNum(display.unattributedDelta)}
                        </span>
                        {display.ctxLen > 0 && (
                          <span className="token-usage-badge__seg-pct">
                            {fmtSignedPct(display.deltaWindowPct)}
                          </span>
                        )}
                      </span>
                    </div>
                  )}

                  {display.ctxLen > 0 &&
                    display.remainingTokens != null &&
                    display.remainingPct != null && (
                      <div className="token-usage-badge__seg-row is-remaining">
                        <span className="token-usage-badge__seg-label">
                          <span className="token-usage-badge__segdot is-remaining" />
                          <span>{t('chatx.token.remaining')}</span>
                        </span>
                        <span className="token-usage-badge__seg-right">
                          <span className="token-usage-badge__seg-tok">
                            {fmtNum(display.remainingTokens)}
                          </span>
                          <span className="token-usage-badge__seg-pct">
                            {fmtPct(display.remainingPct)}
                          </span>
                        </span>
                      </div>
                    )}
                </div>

                {display.hints.map((h, i) => (
                  <div className="token-usage-badge__hint" key={i}>
                    <Sparkles size={11} className="token-usage-badge__hint-icon" />
                    <span className="token-usage-badge__hint-text">{h.text}</span>
                    {h.tab && (
                      <button
                        type="button"
                        className="token-usage-badge__hintbtn"
                        onClick={() => {
                          setPinned(false)
                          setHover(false)
                          openSettingsTab(h.tab!)
                        }}
                      >
                        {h.actionLabel || t('chatx.token.goSettings')}
                        <ArrowUpRight size={11} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* ── 2. 运行状态微卡（历史压缩 + 缓存命中，收敛低噪） ── */}
            <div className="token-usage-badge__subcard">
              {hasCompactionRow && display.bd && (
                <>
                  <div className="token-usage-badge__subcard-block">
                    {display.compaction ? (
                      <>
                        <div
                          className="token-usage-badge__compact-row"
                          title={compactionTooltip}
                        >
                          <span className="token-usage-badge__compact-left">
                            <span className="token-usage-badge__subtitle">{t('chatx.token.historyCompaction')}</span>
                            <span
                              className={`token-usage-badge__status-tag tone-${compactionStatusTone}`}
                            >
                              {compactionStatusLabel}
                            </span>
                          </span>
                          <span className="token-usage-badge__compact-val">
                            {fmtNum(display.compaction.historyTokens)}
                            <span> / {fmtNum(display.compaction.overflowThreshold)}</span>
                          </span>
                        </div>
                        {display.compaction.overflowThreshold > 0 && (
                          <div className="token-usage-badge__minibar">
                            <div
                              className={`token-usage-badge__minibar-fill tone-${compactionStatusTone}`}
                              style={{
                                width: `${Math.min(
                                  100,
                                  (display.compaction.historyTokens /
                                    display.compaction.overflowThreshold) *
                                    100,
                                )}%`,
                              }}
                            />
                            {display.compaction.warningThreshold > 0 &&
                              display.compaction.warningThreshold <
                                display.compaction.overflowThreshold && (
                                <div
                                  className="token-usage-badge__minibar-tick"
                                  style={{
                                    left: `${
                                      (display.compaction.warningThreshold /
                                        display.compaction.overflowThreshold) *
                                      100
                                    }%`,
                                  }}
                                  title={t('chatx.token.warningThresholdTitle', {
                                    threshold: fmtNum(display.compaction.warningThreshold),
                                  })}
                                />
                              )}
                          </div>
                        )}
                        {display.compaction.count > 0 && (
                          <div className="token-usage-badge__compact-history">
                            <span>{t('chatx.token.compactedCount', { count: display.compaction.count })}</span>
                            {display.compaction.lastFreed != null &&
                              display.compaction.lastFreed > 0 && (
                                <span>{t('chatx.token.lastFreed', { freed: fmtNum(display.compaction.lastFreed) })}</span>
                              )}
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="token-usage-badge__compact-row">
                        <span className="token-usage-badge__subtitle">{t('chatx.token.historyCompactionThreshold')}</span>
                        <span className="token-usage-badge__compact-val">
                          {fmtNum(display.bd.compactThreshold || 0)}
                        </span>
                      </div>
                    )}
                  </div>
                  <div className="token-usage-badge__subcard-sep" />
                </>
              )}

              {/* ── 缓存命中（本次请求 vs 会话累计，去重复绿条与徽章） ── */}
              <div className="token-usage-badge__subcard-block">
                <div className="token-usage-badge__head">
                  <span className="token-usage-badge__subtitle">{t('chatx.token.cacheHit')}</span>
                </div>

                {display.lastCall && display.lastCallCacheRate != null ? (
                  <div className="token-usage-badge__cache-rows">
                    <div
                      className="token-usage-badge__cache-row"
                      title={t('chatx.token.cacheLastCallTitle', {
                        cacheRead: display.lastCall.cacheRead.toLocaleString(),
                        uncached: display.lastCallUncached.toLocaleString(),
                      })}
                    >
                      <span className="token-usage-badge__cache-label">{t('chatx.token.thisRequest')}</span>
                      <span className="token-usage-badge__cache-right">
                        <span className="token-usage-badge__cache-detail">
                          {t('chatx.token.cacheDetailBoth', {
                            cacheRead: fmtNum(display.lastCall.cacheRead),
                            uncached: fmtNum(display.lastCallUncached),
                          })}
                        </span>
                        <span
                          className={`token-usage-badge__cache-rate tone-${cacheTone(display.lastCallCacheRate)}`}
                        >
                          {fmtPct(display.lastCallCacheRate)}
                        </span>
                      </span>
                    </div>
                    <div
                      className="token-usage-badge__cache-row"
                      title={t('chatx.token.cacheCumulativeTitle', {
                        cacheRead: display.raw.cacheRead.toLocaleString(),
                      })}
                    >
                      <span className="token-usage-badge__cache-label">{t('chatx.token.sessionCumulative')}</span>
                      <span className="token-usage-badge__cache-right">
                        <span className="token-usage-badge__cache-detail">
                          {t('chatx.token.cacheDetailHit', {
                            cacheRead: fmtNum(display.raw.cacheRead),
                          })}
                        </span>
                        <span className="token-usage-badge__cache-rate is-secondary">
                          {fmtPct(display.cumulativeCacheRate)}
                        </span>
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="token-usage-badge__cache-rows">
                    <div
                      className="token-usage-badge__cache-row"
                      title={t('chatx.token.cacheCumulativeTitle', {
                        cacheRead: display.raw.cacheRead.toLocaleString(),
                      })}
                    >
                      <span className="token-usage-badge__cache-label">{t('chatx.token.sessionCumulative')}</span>
                      <span className="token-usage-badge__cache-right">
                        <span className="token-usage-badge__cache-detail">
                          {t('chatx.token.cacheDetailHit', {
                            cacheRead: fmtNum(display.raw.cacheRead),
                          })}
                        </span>
                        <span
                          className={`token-usage-badge__cache-rate tone-${cacheTone(display.cumulativeCacheRate)}`}
                        >
                          {fmtPct(display.cumulativeCacheRate)}
                        </span>
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* ── 3. 本次会话累计账单（默认折叠，点击展开） ── */}
            <div className="token-usage-badge__section token-usage-badge__section--footer">
              {display.bd ? (
                <button
                  type="button"
                  className={`token-usage-badge__billing-toggle${billingExpanded ? ' is-expanded' : ''}`}
                  onClick={() => {
                    setPinned(true)
                    setBillingExpanded((prev) => !prev)
                  }}
                  aria-expanded={billingExpanded}
                >
                  <span className="token-usage-badge__billing-toggle-left">
                    <span className="token-usage-badge__subtitle">{t('chatx.token.sessionBilling')}</span>
                    <span className="token-usage-badge__billing-summary">
                      {t('chatx.token.callsSummary', {
                        calls: display.calls,
                        total: fmtNum(display.raw.total),
                      })}
                    </span>
                  </span>
                  <span className="token-usage-badge__billing-toggle-right">
                    <span>{display.lastCallAt}</span>
                    <ChevronDown size={13} className="token-usage-badge__chevron" />
                  </span>
                </button>
              ) : (
                <div className="token-usage-badge__head">
                  <span className="token-usage-badge__title">{t('chatx.token.sessionBilling')}</span>
                  <span className="token-usage-badge__billing-summary">
                    {t('chatx.token.callsCountWithTime', {
                      calls: display.calls,
                      time: display.lastCallAt,
                    })}
                  </span>
                </div>
              )}

              {showBillingBody && (
                <>
                  <div className="token-usage-badge__billing-grid">
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">{t('chatx.token.totalTokens')}</span>
                      <span className="token-usage-badge__metric-val is-strong">
                        {display.raw.total.toLocaleString()}
                      </span>
                    </div>
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">{t('chatx.token.cacheRead')}</span>
                      <span className="token-usage-badge__metric-val">
                        {display.raw.cacheRead.toLocaleString()}
                      </span>
                    </div>
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">{t('chatx.token.uncachedInput')}</span>
                      <span className="token-usage-badge__metric-val">
                        {display.raw.input.toLocaleString()}
                      </span>
                    </div>
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">{t('chatx.token.output')}</span>
                      <span className="token-usage-badge__metric-val">
                        {display.raw.output.toLocaleString()}
                      </span>
                    </div>
                    {display.raw.cacheCreate > 0 && (
                      <div className="token-usage-badge__metric token-usage-badge__metric--wide">
                        <span className="token-usage-badge__metric-label">{t('chatx.token.cacheCreate')}</span>
                        <span className="token-usage-badge__metric-val">
                          {display.raw.cacheCreate.toLocaleString()}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="token-usage-badge__foot">
                    <span>
                      {t('chatx.token.callsCount', { calls: display.calls })}
                      {display.bd?.round != null && display.bd.round > 0
                        ? t('chatx.token.toolRound', { round: display.bd.round + 1 })
                        : ''}
                    </span>
                    <span>{t('chatx.token.recentAt', { time: display.lastCallAt })}</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
