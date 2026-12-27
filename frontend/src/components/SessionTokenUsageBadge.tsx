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
  label: string
  color: string
  hint: string
}

/**
 * 固定顺序：稳定前缀 → 动态尾部（与进度条从左到右严格一一对应，不按大小动态重排）。
 * 采用低饱和石印/莫兰迪色板，与暖纸/深墨主题自然融合，避免高饱和彩虹色割裂感。
 */
const BREAKDOWN_SEGMENTS: SegmentSpec[] = [
  {
    key: 'tools',
    label: '工具定义',
    color: '#7c6fb0',
    hint: '当轮实际下发的内置工具、MCP 及已激活延迟工具 schema',
  },
  {
    key: 'system',
    label: '系统提示',
    color: '#4a8f73',
    hint: '核心人格、身份设定、反思与用户认知等系统指令',
  },
  {
    key: 'checkpoint',
    label: '压缩摘要',
    color: '#4d889c',
    hint: '已生效的历史上下文检查点摘要（紧贴静态前缀之后）',
  },
  {
    key: 'rulesSkills',
    label: '规则与技能',
    color: '#5c938c',
    hint: '项目规则、工作流索引、技能清单与项目笔记',
  },
  {
    key: 'memory',
    label: '记忆上下文',
    color: '#c2843a',
    hint: '会话冻结的长期/项目记忆及本轮动态补充记忆',
  },
  {
    key: 'messages',
    label: '对话消息',
    color: '#4f7bc2',
    hint: '历史与本轮用户消息、助手回复及思考/工具调用指令',
  },
  {
    key: 'toolResults',
    label: '工具结果',
    color: '#b8647b',
    hint: '历史与本轮工具返回及读图结果（穿插于对话流中）',
  },
  {
    key: 'dynamic',
    label: '动态注入',
    color: '#788292',
    hint: '挂载于本轮用户消息尾部的运行时上下文（工作模式、Todo、回忆等）',
  },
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
          const value = readSegmentValue(bd, spec.key)
          const sharePct = estimatedTotal > 0 ? (value / estimatedTotal) * 100 : 0
          const windowPct = ctxLen > 0 ? (value / ctxLen) * 100 : 0
          const rawItems = bd.details?.[spec.key]
          const details: BreakdownDetailItem[] = Array.isArray(rawItems)
            ? rawItems.filter((it) => it && it.tokens > 0)
            : []
          let detailHint = spec.hint
          if (spec.key === 'tools' && bd.toolsMeta && bd.toolsMeta.count > 0) {
            const parts = [`${bd.toolsMeta.count} 个工具`]
            if (bd.toolsMeta.mcpCount > 0) parts.push(`含 ${bd.toolsMeta.mcpCount} 个 MCP`)
            if (bd.toolsMeta.deferredActive) parts.push('延迟加载已开启')
            detailHint = `当轮实际下发 ${parts.join(' · ')}`
          }
          return {
            ...spec,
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
      triggerText = '压缩'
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
        hints.push({ text: '工具定义占比较高', actionLabel: '调整工具档位', tab: 'tools' })
      }
      const historyShare = (msgsSeg?.sharePct || 0) + (toolResSeg?.sharePct || 0)
      if (
        (compactionAlert === 'warn' || compactionAlert === 'bad') ||
        (historyShare > 75 && heroPctRounded != null && heroPctRounded >= 50)
      ) {
        hints.push({ text: '对话与工具历史偏高，接近自动整理压缩或可新开会话' })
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
  }, [usage])

  if (!display) {
    return null
  }

  const ariaLabel =
    display.heroPctRounded != null && display.ctxLen > 0
      ? `上下文占用 ${display.heroPctRounded}%（${fmtNum(display.heroUsed)} / ${fmtNum(display.ctxLen)}），累计 ${display.raw.total.toLocaleString()} Token，调用 ${display.calls} 次`
      : `本次会话累计 ${display.raw.total.toLocaleString()} Token，调用 ${display.calls} 次`

  const compactionStatusLabel =
    display.compactionAlert === 'bad'
      ? '将触发压缩'
      : display.compactionAlert === 'warn'
        ? '接近压缩'
        : display.compactionAlert === 'approaching'
          ? '偏高'
          : '正常'

  const compactionStatusTone =
    display.compactionAlert === 'bad'
      ? 'bad'
      : display.compactionAlert === 'warn' || display.compactionAlert === 'approaching'
        ? 'warn'
        : 'ok'

  const compactionDecisionLabel =
    display.compaction?.lastDecisionStatus === 'overflow'
      ? '超限'
      : display.compaction?.lastDecisionStatus === 'warning'
        ? '预警'
        : display.compaction?.lastDecisionStatus === 'ok'
          ? '正常'
          : null

  const compactionTooltip = display.compaction
    ? [
        `当前预计历史水位 ${fmtNum(display.compaction.historyTokens)}（不含系统提示、工具定义与尾部动态注入）`,
        display.compaction.lastDecisionTokens != null && compactionDecisionLabel
          ? `最近一次压缩检查：${compactionDecisionLabel}（${fmtNum(display.compaction.lastDecisionTokens)}）`
          : null,
        `超过 ${fmtNum(display.compaction.warningThreshold)} 进入预警，超过 ${fmtNum(display.compaction.overflowThreshold)} 触发自动整理（受冷却与保护规则约束）`,
      ]
        .filter(Boolean)
        .join('；')
    : ''

  const showBillingBody = !display.bd || billingExpanded
  const activeFocusKey = hoveredKey ?? expandedSegKey
  const hasCompactionRow = Boolean(display.bd && (display.compaction || display.bd.compactThreshold))

  const heroUsedTooltip = display.hasRealPrompt
    ? display.estimatedTotal > 0
      ? `上游实测输入 ${display.heroUsed.toLocaleString()} Token；下方各分项由本地分词估算（合计 ${display.estimatedTotal.toLocaleString()}，差额 ${fmtSignedNum(display.unattributedDelta)}）`
      : `上游实测输入 ${display.heroUsed.toLocaleString()} Token`
    : '本地分词估算占用（尚未收到上游实测单次用量）'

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
            aria-label="上下文与 token 详情"
          >
            {/* ── 1. 上下文窗口与构成（视觉唯一主角，点击支持下钻） ── */}
            {display.bd && display.visibleSegs && (
              <div className="token-usage-badge__section">
                <div className="token-usage-badge__head">
                  <span className="token-usage-badge__title">上下文窗口</span>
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
                                      ? `${seg.label}：${fmtNum(seg.value)}（本地估算占窗 ${fmtPct(seg.windowPct)}；彩条总宽已按实测总量等比缩放）`
                                      : `${seg.label}：${fmtNum(seg.value)}（占窗口 ${fmtPct(seg.windowPct)} · 占本轮估算 ${fmtPct(seg.sharePct)}）`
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
                                title={`估算差额：${fmtSignedNum(display.unattributedDelta)}（上游实测高于本地估算，含图片、分词器与协议封装）`}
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
                            title={`${seg.detailHint}（本地估算 · 占本轮 ${fmtPct(seg.sharePct)}，点击展开明细）`}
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
                            title={`${seg.detailHint}（本地估算 · 占本轮 ${fmtPct(seg.sharePct)}）`}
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
                                      ? `${item.label}：${item.tokens.toLocaleString()} Token（占「${seg.label}」${fmtPct(subShare)} · 占整窗 ${fmtPct(subWinPct)}）`
                                      : `${item.label}：${item.tokens.toLocaleString()} Token（占「${seg.label}」${fmtPct(subShare)}）`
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
                                title={`该分类总量（${parentTotal.toLocaleString()}）与已归类明细合计（${detailSum.toLocaleString()}）之间的未归类差额`}
                              >
                                <span className="token-usage-badge__drill-left">
                                  <span className="token-usage-badge__drill-name">未归类</span>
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
                                分段估算合计 {fmtNum(detailSum)}（较父项偏高 {fmtNum(overSumDelta)}）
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
                          ? `上游实测输入（${display.heroUsed.toLocaleString()}）高于本地分项估算（${display.estimatedTotal.toLocaleString()}），差额 ${fmtSignedNum(display.unattributedDelta)} 来自分词器差异、多模态图片或协议封装`
                          : `本地分项估算（${display.estimatedTotal.toLocaleString()}）高于上游实测输入（${display.heroUsed.toLocaleString()}），差额 ${fmtSignedNum(display.unattributedDelta)} 来自分词器估算偏高；顶部彩条总宽已按实测总量对齐`
                      }
                    >
                      <span className="token-usage-badge__seg-label">
                        <span className="token-usage-badge__segdot is-overhead" />
                        <span>估算差额</span>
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
                          <span>可用空间</span>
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
                        {h.actionLabel || '去设置'}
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
                            <span className="token-usage-badge__subtitle">历史压缩</span>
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
                                  title={`预警阈值 ${fmtNum(display.compaction.warningThreshold)}`}
                                />
                              )}
                          </div>
                        )}
                        {display.compaction.count > 0 && (
                          <div className="token-usage-badge__compact-history">
                            <span>已压缩 {display.compaction.count} 次</span>
                            {display.compaction.lastFreed != null &&
                              display.compaction.lastFreed > 0 && (
                                <span>最近释放 {fmtNum(display.compaction.lastFreed)}</span>
                              )}
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="token-usage-badge__compact-row">
                        <span className="token-usage-badge__subtitle">历史压缩阈值</span>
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
                  <span className="token-usage-badge__subtitle">缓存命中</span>
                </div>

                {display.lastCall && display.lastCallCacheRate != null ? (
                  <div className="token-usage-badge__cache-rows">
                    <div
                      className="token-usage-badge__cache-row"
                      title={`最近一次主对话：缓存命中 ${display.lastCall.cacheRead.toLocaleString()}，新增非缓存输入 ${display.lastCallUncached.toLocaleString()}`}
                    >
                      <span className="token-usage-badge__cache-label">本次请求</span>
                      <span className="token-usage-badge__cache-right">
                        <span className="token-usage-badge__cache-detail">
                          命中 {fmtNum(display.lastCall.cacheRead)} · 新增{' '}
                          {fmtNum(display.lastCallUncached)}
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
                      title={`本次会话累计缓存命中 ${display.raw.cacheRead.toLocaleString()} Token`}
                    >
                      <span className="token-usage-badge__cache-label">会话累计</span>
                      <span className="token-usage-badge__cache-right">
                        <span className="token-usage-badge__cache-detail">
                          命中 {fmtNum(display.raw.cacheRead)}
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
                      title={`本次会话累计缓存命中 ${display.raw.cacheRead.toLocaleString()} Token`}
                    >
                      <span className="token-usage-badge__cache-label">会话累计</span>
                      <span className="token-usage-badge__cache-right">
                        <span className="token-usage-badge__cache-detail">
                          命中 {fmtNum(display.raw.cacheRead)}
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
                    <span className="token-usage-badge__subtitle">本次会话累计</span>
                    <span className="token-usage-badge__billing-summary">
                      {display.calls} 次 · {fmtNum(display.raw.total)}
                    </span>
                  </span>
                  <span className="token-usage-badge__billing-toggle-right">
                    <span>{display.lastCallAt}</span>
                    <ChevronDown size={13} className="token-usage-badge__chevron" />
                  </span>
                </button>
              ) : (
                <div className="token-usage-badge__head">
                  <span className="token-usage-badge__title">本次会话累计</span>
                  <span className="token-usage-badge__billing-summary">
                    {display.calls} 次调用 · {display.lastCallAt}
                  </span>
                </div>
              )}

              {showBillingBody && (
                <>
                  <div className="token-usage-badge__billing-grid">
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">累计 Token</span>
                      <span className="token-usage-badge__metric-val is-strong">
                        {display.raw.total.toLocaleString()}
                      </span>
                    </div>
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">缓存读取</span>
                      <span className="token-usage-badge__metric-val">
                        {display.raw.cacheRead.toLocaleString()}
                      </span>
                    </div>
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">非缓存输入</span>
                      <span className="token-usage-badge__metric-val">
                        {display.raw.input.toLocaleString()}
                      </span>
                    </div>
                    <div className="token-usage-badge__metric">
                      <span className="token-usage-badge__metric-label">输出</span>
                      <span className="token-usage-badge__metric-val">
                        {display.raw.output.toLocaleString()}
                      </span>
                    </div>
                    {display.raw.cacheCreate > 0 && (
                      <div className="token-usage-badge__metric token-usage-badge__metric--wide">
                        <span className="token-usage-badge__metric-label">缓存创建</span>
                        <span className="token-usage-badge__metric-val">
                          {display.raw.cacheCreate.toLocaleString()}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="token-usage-badge__foot">
                    <span>
                      {display.calls} 次调用
                      {display.bd?.round != null && display.bd.round > 0
                        ? ` · 工具第 ${display.bd.round + 1} 轮`
                        : ''}
                    </span>
                    <span>最近 {display.lastCallAt}</span>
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
