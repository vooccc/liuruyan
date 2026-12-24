/**
 * 输入框底栏 per-session 上下文圆环与 token 消耗明细。
 *
 * - 平时紧贴模型选择器右侧，仅显示一枚极轻的 16px 进度圆环（零文字噪音）
 * - 接近窗口上限（≥70% / ≥85%）时转暖琥珀/红并轻露百分比提醒
 * - 悬停或点击向上展开完整明细浮层（支持移入鼠标与点击「设置→工具」跳转）：
 *   · 上半"本次会话累计"= 真实计费账单（API usage 累加）
 *   · 下半"上下文构成"= 后端 build_messages 的分段估算（消息/工具/系统/动态注入）
 *     + 窗口占用进度条（含压缩触发线标记）+ 超标提示
 * - 空状态（calls=0 或未连接）不渲染占位符，保持底栏干净
 *
 * selector 只订阅 sessions[sid].tokenUsage，sid/usage 变更才重渲。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useAppStore, type ContextBreakdown, type TokenUsageState } from '../stores/useAppStore'

interface Props {
  sessionId: string | null | undefined
}

const RING_RADIUS = 7
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function fmtNum(n: number): string {
  if (!n || n < 0) return '0'
  if (n < 1000) return String(n)
  if (n < 1_000_000) return (n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, '') + 'k'
  return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M'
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

function cacheHitRate(usage: TokenUsageState): number {
  // cache_read 占总入参比例：cache_read / (input + cache_read + cache_create)
  const denom = usage.input + usage.cacheRead + usage.cacheCreate
  if (denom <= 0) return 0
  return Math.round((usage.cacheRead / denom) * 100)
}

/** 分段渲染顺序与颜色（和进度条堆叠顺序一致） */
const BREAKDOWN_SEGMENTS: Array<{ key: keyof ContextBreakdown; label: string; color: string }> = [
  { key: 'messages', label: '消息历史', color: '#4a9eff' },
  { key: 'tools', label: '工具定义', color: '#a371f7' },
  { key: 'system', label: '系统提示词', color: '#2e9e5f' },
  { key: 'extra', label: '动态注入', color: '#8a8a8a' },
]

/** 跳设置→工具 tab（App.tsx 全局监听 lry:open-settings） */
function openSettingsTab(tab: string, agentId?: string | null): void {
  try {
    window.dispatchEvent(new CustomEvent('lry:open-settings', { detail: { tab, agentId } }))
  } catch { /* ignore */ }
}

export function SessionTokenUsageBadge({ sessionId }: Props) {
  const usage = useAppStore((s) =>
    sessionId ? s.sessions[sessionId]?.tokenUsage ?? null : null,
  )
  const [hover, setHover] = useState(false)
  const [pinned, setPinned] = useState(false)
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
  }, [sessionId])

  const display = useMemo(() => {
    if (!usage || usage.calls === 0) return null
    const bd = usage.contextBreakdown
    const segs = bd
      ? BREAKDOWN_SEGMENTS.map((s) => ({
          ...s,
          value: Number(bd[s.key]) || 0,
          pct: bd.total > 0 ? Math.round(((Number(bd[s.key]) || 0) / bd.total) * 100) : 0,
        }))
      : null
    const bdPct = bd?.contextLength ? Math.round((bd.total / bd.contextLength) * 100) : null
    const ringPct = bdPct == null ? 0 : Math.min(Math.max(bdPct, bdPct > 0 ? 4 : 0), 100)
    const tone: 'normal' | 'warn' | 'bad' =
      bdPct == null ? 'normal' : bdPct >= 85 ? 'bad' : bdPct >= 70 ? 'warn' : 'normal'
    return {
      input: fmtNum(usage.input),
      output: fmtNum(usage.output),
      cacheRead: fmtNum(usage.cacheRead),
      cacheCreate: fmtNum(usage.cacheCreate),
      total: fmtNum(usage.total),
      calls: usage.calls,
      cacheRate: cacheHitRate(usage),
      lastCallAt: fmtTime(usage.lastCallAt),
      raw: usage,
      bd,
      segs,
      bdPct,
      ringPct,
      dashOffset: RING_CIRCUMFERENCE * (1 - ringPct / 100),
      tone,
      showPctText: bdPct != null && bdPct >= 70,
      compactPct: bd?.contextLength && bd.compactThreshold
        ? Math.round((bd.compactThreshold / bd.contextLength) * 100)
        : null,
    }
  }, [usage])

  if (!display) {
    return null
  }

  const ariaLabel =
    display.bdPct != null && display.bd?.contextLength
      ? `上下文占用 ${display.bdPct}%（${fmtNum(display.bd.total)} / ${fmtNum(display.bd.contextLength)}），入参 ${display.raw.input.toLocaleString()}，出参 ${display.raw.output.toLocaleString()}，调用 ${display.calls} 次`
      : `本次会话累计：入参 ${display.raw.input.toLocaleString()}，出参 ${display.raw.output.toLocaleString()}，调用 ${display.calls} 次`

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
        {display.showPctText && (
          <span className="token-usage-badge__pct">{display.bdPct}%</span>
        )}
      </button>

      {isOpen && (
        <div className="token-usage-badge__popover-wrap">
          <div className="token-usage-badge__tooltip" role="dialog" aria-label="上下文与 token 详情">
            <div className="token-usage-badge__tooltip-title">本次会话累计</div>
            <div className="token-usage-badge__row">
              <span>入参</span>
              <span className="token-usage-badge__row-num">{display.raw.input.toLocaleString()}</span>
            </div>
            <div className="token-usage-badge__row">
              <span>出参</span>
              <span className="token-usage-badge__row-num">{display.raw.output.toLocaleString()}</span>
            </div>
            <div className="token-usage-badge__row">
              <span>缓存命中</span>
              <span className="token-usage-badge__row-num">
                {display.raw.cacheRead.toLocaleString()} ({display.cacheRate}%)
              </span>
            </div>
            <div className="token-usage-badge__row">
              <span>缓存创建</span>
              <span className="token-usage-badge__row-num">{display.raw.cacheCreate.toLocaleString()}</span>
            </div>
            <div className="token-usage-badge__divider" />
            <div className="token-usage-badge__row">
              <span>总计</span>
              <span className="token-usage-badge__row-num">{display.raw.total.toLocaleString()}</span>
            </div>
            <div className="token-usage-badge__row">
              <span>调用次数</span>
              <span className="token-usage-badge__row-num">{display.calls}</span>
            </div>
            <div className="token-usage-badge__row token-usage-badge__row--muted">
              <span>最近</span>
              <span className="token-usage-badge__row-num">{display.lastCallAt}</span>
            </div>

            {display.bd && display.segs && (
              <>
                <div className="token-usage-badge__divider" />
                <div className="token-usage-badge__tooltip-title">
                  上下文构成（本轮请求 · 估算{display.bd.model ? ` · ${display.bd.model}` : ''}）
                </div>

                {display.bd.contextLength ? (
                  <>
                    <div className="token-usage-badge__row">
                      <span>窗口占用</span>
                      <span className="token-usage-badge__row-num">
                        {fmtNum(display.bd.total)} / {fmtNum(display.bd.contextLength)}
                        （{display.bdPct}%）
                      </span>
                    </div>
                    <div className="token-usage-badge__ctxbar">
                      <div
                        className="token-usage-badge__ctxbar-fill"
                        style={{ width: `${Math.min(display.bdPct ?? 0, 100)}%` }}
                      />
                      {display.compactPct != null && display.compactPct <= 100 && (
                        <div
                          className="token-usage-badge__ctxbar-marker"
                          style={{ left: `${display.compactPct}%` }}
                          title={`上下文压缩触发线（${fmtNum(display.bd.compactThreshold ?? 0)} token）`}
                        />
                      )}
                    </div>
                  </>
                ) : null}

                {display.segs.map((s) => (
                  <div className="token-usage-badge__row" key={s.key as string}>
                    <span>
                      <span
                        className="token-usage-badge__segdot"
                        style={{ background: s.color }}
                      />
                      {s.label}
                    </span>
                    <span className="token-usage-badge__row-num">
                      {fmtNum(s.value)}（{s.pct}%）
                    </span>
                  </div>
                ))}

                {(() => {
                  const hints: Array<{ text: string; tab?: string }> = []
                  const segs = display.segs ?? []
                  const toolsSeg = segs.find((s) => s.key === 'tools')
                  const msgsSeg = segs.find((s) => s.key === 'messages')
                  if (toolsSeg && toolsSeg.pct > 40 && display.bd!.total > 0) {
                    hints.push({ text: '工具定义偏高 → 设置→工具 调档位', tab: 'tools' })
                  }
                  if (msgsSeg && msgsSeg.pct > 70 && display.bd!.total > 0) {
                    hints.push({ text: '消息历史偏高 → 建议压缩上下文或开新会话' })
                  }
                  if (hints.length === 0) return null
                  return hints.map((h, i) => (
                    <div className="token-usage-badge__hint" key={i}>
                      💡{' '}
                      {h.tab ? (
                        <button
                          type="button"
                          className="token-usage-badge__hintbtn"
                          onClick={() => {
                            setPinned(false)
                            setHover(false)
                            openSettingsTab(h.tab!)
                          }}
                        >
                          {h.text}
                        </button>
                      ) : (
                        <span>{h.text}</span>
                      )}
                    </div>
                  ))
                })()}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
