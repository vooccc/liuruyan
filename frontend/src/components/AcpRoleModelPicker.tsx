/**
 * ACP 原生角色模型与思考强度选择器（单聊 + 议事厅共用）。
 *
 * 交互与视觉规范：
 * - 与普通 ChatModelPicker 保持统一的「主列表 + 右侧级联二级浮窗（Flyout）」体验，
 *   共用 `.lr-model-panel` 与 `.lr-model-flyout` 桌面浮层体系（亮/暗双主题原生契合）。
 * - 针对 ACP 原生模型（通常 3~8 个）采用 Antigravity 风格的紧凑单行排版：
 *   左侧厂商真彩图标 + 模型名 + 轻量当前思考强度 + 右侧 `✓ / >` 原地切变槽位；
 *   悬停或点击 `>` 弹出右侧「思考强度」浮窗，一步完成「切模型 + 设思考强度」。
 * - 与「模型服务 / 算力账号」完全隔离，所有变更直接持久化到对应 ACP 角色配置。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, ExternalLink, Loader2, RefreshCw, Settings2 } from 'lucide-react'
import { openExternal } from '../lib/externalLinks'
import AntigravityColor from '@lobehub/icons/es/Antigravity/components/Color'
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color'
import DeepSeekColor from '@lobehub/icons/es/DeepSeek/components/Color'
import GeminiColor from '@lobehub/icons/es/Gemini/components/Color'
import KimiColor from '@lobehub/icons/es/Kimi/components/Color'
import OpenAIMono from '@lobehub/icons/es/OpenAI/components/Mono'
import QwenColor from '@lobehub/icons/es/Qwen/components/Color'
import type { Agent } from '../api/chat'
import {
  getAcpEngineBadgeMeta,
  getAcpRoleOptions,
  updateAcpRole,
  type AcpConfigOptionItem,
  type AcpRoleOptionsResponse,
} from '../api/acp'
import AcpEngineIcon from './AcpEngineIcon'
import './settings/AcpSettings.css'

/** 轻量内存缓存 + 并发去重：同会话内首屏静默预取、展开下拉 0ms 渲染，同时保留手动刷新与后台静默同步。 */
const OPTIONS_CACHE = new Map<string, AcpRoleOptionsResponse>()
const OPTIONS_CACHE_AT = new Map<string, number>()
const INFLIGHT_OPTIONS = new Map<string, Promise<AcpRoleOptionsResponse>>()
const OPTIONS_FRESH_WINDOW_MS = 5000

function fetchAcpRoleOptionsDedup(agentId: string, refresh = false): Promise<AcpRoleOptionsResponse> {
  if (!refresh) {
    const existing = INFLIGHT_OPTIONS.get(agentId)
    if (existing) return existing
  }
  const req = getAcpRoleOptions(agentId, refresh)
    .then((res) => {
      OPTIONS_CACHE.set(agentId, res)
      OPTIONS_CACHE_AT.set(agentId, Date.now())
      return res
    })
    .finally(() => {
      if (INFLIGHT_OPTIONS.get(agentId) === req) {
        INFLIGHT_OPTIONS.delete(agentId)
      }
    })
  if (!refresh) {
    INFLIGHT_OPTIONS.set(agentId, req)
  }
  return req
}

export function invalidateAcpOptionsCache(engineId?: string): void {
  if (!engineId) {
    OPTIONS_CACHE.clear()
    OPTIONS_CACHE_AT.clear()
    return
  }
  for (const [aid, entry] of Array.from(OPTIONS_CACHE.entries())) {
    if (entry.engine?.id === engineId || entry.runtime?.engine === engineId) {
      OPTIONS_CACHE.delete(aid)
      OPTIONS_CACHE_AT.delete(aid)
    }
  }
}

const THOUGHT_LABEL_MAP: Record<string, { label: string; shortLabel: string }> = {
  none: { label: '关闭', shortLabel: '关闭' },
  off: { label: '关闭', shortLabel: '关闭' },
  minimal: { label: '极轻', shortLabel: '极轻' },
  low: { label: '轻度', shortLabel: '轻度' },
  medium: { label: '中', shortLabel: '中' },
  high: { label: '高', shortLabel: '高' },
  xhigh: { label: '极高', shortLabel: '极高' },
  extra_high: { label: '极高', shortLabel: '极高' },
  'extra-high': { label: '极高', shortLabel: '极高' },
  max: { label: '极限', shortLabel: '极限' },
}

function normalizeThoughtKey(val?: string | null): string {
  return String(val || '').trim().toLowerCase().replace(/\s+/g, '_')
}

function formatThoughtLabel(val?: string | null, fallbackName?: string): string {
  const key = normalizeThoughtKey(val)
  if (!key || key === 'default' || key === 'auto') return '默认'
  const hit = THOUGHT_LABEL_MAP[key]
  if (hit) return hit.label
  const nameKey = normalizeThoughtKey(fallbackName)
  if (nameKey && THOUGHT_LABEL_MAP[nameKey]) return THOUGHT_LABEL_MAP[nameKey].label
  return fallbackName || String(val || '')
}

function formatThoughtShort(val?: string | null, fallbackName?: string): string {
  const key = normalizeThoughtKey(val)
  if (!key || key === 'default' || key === 'auto') return ''
  const hit = THOUGHT_LABEL_MAP[key]
  if (hit) return hit.shortLabel
  return fallbackName || String(val || '')
}

function formatCompactQuotaWindow(b: { id?: string; window?: string; label?: string }): string {
  const win = String(b.window || b.id || b.label || '').toLowerCase()
  if (win.includes('5h') || win === 'pt5h') return '5h'
  if (win.includes('week') || win === 'p7d' || win.includes('周')) return '周'
  return String(b.label || b.window || '额度').slice(0, 6)
}

function formatCompactQuotaTitle(
  b: { id?: string; window?: string; label?: string },
  groupTag?: string | null,
): string {
  const shortWin = formatCompactQuotaWindow(b)
  if (groupTag) {
    return `${groupTag} ${shortWin}`
  }
  if (shortWin === '5h') return '5h 限额'
  if (shortWin === '周') return '周限额'
  return String(b.label || shortWin)
}

function formatCompactResetShort(resetTime?: string, percent?: number): string {
  if (!resetTime) {
    return percent !== undefined && percent >= 100 ? '满额可用' : ''
  }
  const ts = Date.parse(resetTime)
  if (!Number.isFinite(ts)) return ''
  const diffMs = ts - Date.now()
  if (diffMs <= 0) return '即将重置'
  const totalMins = Math.floor(diffMs / 60000)
  const days = Math.floor(totalMins / (60 * 24))
  const hours = Math.floor((totalMins % (60 * 24)) / 60)
  const mins = totalMins % 60
  if (days >= 1) return hours > 0 ? `${days}天 ${hours}h 后重置` : `${days}天 后重置`
  if (hours >= 1) return mins > 0 ? `${hours}h ${mins}m 后重置` : `${hours}h 后重置`
  return `${Math.max(1, mins)}m 后重置`
}

type AcpQuotaBucketItem = NonNullable<AcpRoleOptionsResponse['status']['quota_buckets']>[number]

function pickCompactQuotaBuckets(
  buckets: AcpQuotaBucketItem[] | undefined,
  activeModelId?: string | null,
): { groupTag: string | null; items: AcpQuotaBucketItem[] } {
  if (!buckets || buckets.length === 0) return { groupTag: null, items: [] }
  const groups = new Map<string, AcpQuotaBucketItem[]>()
  for (const b of buckets) {
    const rawGroup = String(b.group || '').trim()
    const blob = `${b.id} ${b.label}`.toLowerCase()
    const key = rawGroup || (blob.includes('gemini') ? 'Gemini' : (blob.includes('claude') || blob.includes('gpt') || blob.includes('3p') ? 'Claude/GPT' : 'default'))
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(b)
  }
  if (groups.size <= 1) {
    return { groupTag: null, items: buckets.slice(0, 2) }
  }
  const mLow = String(activeModelId || '').toLowerCase()
  const prefer3p = mLow.includes('claude') || mLow.includes('gpt') || mLow.includes('openai')
  let chosenKey: string | null = null
  for (const k of groups.keys()) {
    const kl = k.toLowerCase()
    if (prefer3p && (kl.includes('claude') || kl.includes('gpt'))) {
      chosenKey = k
      break
    }
    if (!prefer3p && kl.includes('gemini')) {
      chosenKey = k
      break
    }
  }
  const firstKey = chosenKey || Array.from(groups.keys())[0]
  return {
    groupTag: firstKey === 'default' ? null : firstKey,
    items: (groups.get(firstKey) || []).slice(0, 2),
  }
}

function MiniQuotaRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent))
  const r = 5.4
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - clamped / 100)
  const tone = clamped >= 50 ? 'is-healthy' : clamped >= 20 ? 'is-warn' : 'is-low'
  return (
    <svg
      className={`acp-quota-ring acp-mp-quota-ring ${tone}`}
      width="13"
      height="13"
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <circle className="acp-quota-ring-track" cx="8" cy="8" r={r} fill="none" strokeWidth="2.1" />
      {clamped > 0 && (
        <circle
          className="acp-quota-ring-fill"
          cx="8"
          cy="8"
          r={r}
          fill="none"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 8 8)"
        />
      )}
    </svg>
  )
}

function resolveFriendlyModelName(
  modelValue: string | null | undefined,
  models: AcpConfigOptionItem[],
): string {
  const raw = String(modelValue || '').trim()
  if (!raw || raw === 'default') return '默认模型'
  const found = models.find((m) => m.value === raw)
  if (found?.name) return found.name
  return raw
}

/** 按模型 ID/名称渲染对应的原厂品牌图标（Gemini 彩星 / Claude 星芒 / OpenAI / Orchestrator 等）。 */
function AcpModelBrandIcon({
  modelId,
  modelName,
  engineId,
  size = 15,
}: {
  modelId?: string | null
  modelName?: string | null
  engineId?: string | null
  size?: number
}) {
  const blob = `${modelId || ''} ${modelName || ''}`.toLowerCase()
  const style = { flexShrink: 0, display: 'block' } as const

  if (blob.includes('orchestrator')) {
    return <AntigravityColor size={size} style={style} />
  }
  if (blob.includes('gemini')) {
    return <GeminiColor size={size} style={style} />
  }
  if (blob.includes('claude') || blob.includes('opus') || blob.includes('sonnet') || blob.includes('haiku')) {
    return <ClaudeColor size={size} style={style} />
  }
  if (blob.includes('gpt') || blob.includes('codex') || /\bo[134]\b/.test(blob)) {
    return <OpenAIMono size={size} style={{ ...style, color: 'var(--text-color)', opacity: 0.88 }} />
  }
  if (blob.includes('deepseek')) {
    return <DeepSeekColor size={size} style={style} />
  }
  if (blob.includes('kimi') || blob.includes('moonshot')) {
    return <KimiColor size={size} style={style} />
  }
  if (blob.includes('qwen')) {
    return <QwenColor size={size} style={style} />
  }
  return <AcpEngineIcon engineId={engineId} size={size} />
}

interface FlyoutTarget {
  /** null 代表「跟随 CLI 默认」 */
  modelValue: string | null
  modelName: string
  rowTop: number
}

export interface AcpModelOptionPanelProps {
  agentId: string
  /** 可选已知引擎 ID：首次加载尚未返回时即可显示对应引擎图标与标题，避免闪现通用「ACP 原生模型」 */
  engineId?: string | null
  currentModel?: string | null
  currentThoughtLevel?: string | null
  /** 嵌入议事厅等父级弹窗时设为 true，适配容器高度且不重复绘制外框阴影 */
  embedded?: boolean
  onChanged?: (nextModel: string | null, nextThoughtLevel: string | null) => void
  onClose?: () => void
  onOpenAcpSettings?: () => void
  onDataLoaded?: (data: AcpRoleOptionsResponse) => void
}

/**
 * 纯面板视图：可嵌入单聊 Popover，也可直接嵌入议事厅 CollabAgentModelSwitcher。
 * 内置完整的右侧级联「思考强度」浮窗（Flyout），自动防遮挡、空间不足向左翻转。
 */
export function AcpModelOptionPanel({
  agentId,
  engineId: initialEngineId,
  currentModel,
  currentThoughtLevel,
  embedded = false,
  onChanged,
  onClose,
  onOpenAcpSettings,
  onDataLoaded,
}: AcpModelOptionPanelProps) {
  const cached = OPTIONS_CACHE.get(agentId) || null
  const [data, setData] = useState<AcpRoleOptionsResponse | null>(cached)
  const [loading, setLoading] = useState(!cached)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copiedVerify, setCopiedVerify] = useState(false)
  const [highlightIdx, setHighlightIdx] = useState(-1)
  const [flyoutTarget, setFlyoutTarget] = useState<FlyoutTarget | null>(null)

  const rootRef = useRef<HTMLDivElement>(null)
  const openFlyoutTimerRef = useRef<number | null>(null)
  const closeFlyoutTimerRef = useRef<number | null>(null)
  const onDataLoadedRef = useRef(onDataLoaded)
  onDataLoadedRef.current = onDataLoaded

  const clearFlyoutTimers = useCallback(() => {
    if (openFlyoutTimerRef.current !== null) {
      window.clearTimeout(openFlyoutTimerRef.current)
      openFlyoutTimerRef.current = null
    }
    if (closeFlyoutTimerRef.current !== null) {
      window.clearTimeout(closeFlyoutTimerRef.current)
      closeFlyoutTimerRef.current = null
    }
  }, [])

  const scheduleCloseFlyout = useCallback((delayMs = 150) => {
    if (openFlyoutTimerRef.current !== null) {
      window.clearTimeout(openFlyoutTimerRef.current)
      openFlyoutTimerRef.current = null
    }
    if (closeFlyoutTimerRef.current !== null) {
      window.clearTimeout(closeFlyoutTimerRef.current)
    }
    closeFlyoutTimerRef.current = window.setTimeout(() => {
      closeFlyoutTimerRef.current = null
      setFlyoutTarget(null)
    }, delayMs)
  }, [])

  useEffect(() => () => clearFlyoutTimers(), [clearFlyoutTimers])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      rootRef.current?.focus({ preventScroll: true })
    }, 10)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    if (!flyoutTarget) return undefined
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        clearFlyoutTimers()
        setFlyoutTarget(null)
      }
    }
    document.addEventListener('keydown', onEsc, true)
    return () => document.removeEventListener('keydown', onEsc, true)
  }, [clearFlyoutTimers, flyoutTarget])

  const fetchOptions = useCallback(async (refresh = false) => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetchAcpRoleOptionsDedup(agentId, refresh)
      setData(res)
      onDataLoadedRef.current?.(res)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setLoading(false)
    }
  }, [agentId])

  useEffect(() => {
    const cachedAt = OPTIONS_CACHE_AT.get(agentId) || 0
    if (OPTIONS_CACHE.has(agentId) && Date.now() - cachedAt < OPTIONS_FRESH_WINDOW_MS) {
      return
    }
    void fetchOptions(false)
  }, [agentId, fetchOptions])

  const activeModel = data?.runtime?.model ?? currentModel ?? ''
  const activeThought = data?.runtime?.thought_level ?? currentThoughtLevel ?? ''
  const catalog = data?.status?.catalog
  const models = catalog?.models ?? []
  const thoughtLevels = catalog?.thought_levels ?? []
  const cliDefaultModelId = catalog?.current_model ?? null
  const cliDefaultThought = catalog?.current_thought_level ?? null
  const hasThoughts = thoughtLevels.length > 0
  const engineId = data?.runtime?.engine || initialEngineId || undefined

  const compactQuota = useMemo(
    () => pickCompactQuotaBuckets(data?.status?.quota_buckets, activeModel || cliDefaultModelId),
    [activeModel, cliDefaultModelId, data?.status?.quota_buckets],
  )

  const footerAccountInfo = useMemo(() => {
    const tier = data?.status?.account_tier || null
    const rawLabel = (data?.status?.account_label || '').trim()
    const concreteIdentity =
      rawLabel && !rawLabel.includes('官方账号') && rawLabel !== 'Google Cloud / Gemini'
        ? rawLabel
        : null
    const profileLabel =
      data?.account && !data.account.is_default ? (data.account.label || '').trim() || null : null
    const secondary = concreteIdentity || profileLabel
    const tooltipParts = [tier, profileLabel, concreteIdentity].filter(
      (v, idx, arr): v is string => Boolean(v) && arr.indexOf(v) === idx,
    )
    return {
      tier,
      secondary,
      tooltip: tooltipParts.join(' · ') || undefined,
    }
  }, [data?.account, data?.status?.account_label, data?.status?.account_tier])

  const cliDefaultModelDisplay = useMemo(
    () => (cliDefaultModelId ? resolveFriendlyModelName(cliDefaultModelId, models) : null),
    [cliDefaultModelId, models],
  )

  const cliDefaultThoughtMatched = useMemo(() => {
    if (!cliDefaultThought) return null
    const norm = normalizeThoughtKey(cliDefaultThought)
    return thoughtLevels.find((t) => normalizeThoughtKey(t.value) === norm) || null
  }, [cliDefaultThought, thoughtLevels])

  const persistSelection = useCallback(async (
    nextModel: string | null,
    nextThought: string | null | undefined,
    closeAfter = true,
  ) => {
    setSaving(true)
    setError(null)
    try {
      const payload: { model?: string | null; thought_level?: string | null } = {
        model: nextModel,
      }
      const effectiveThought = nextThought === undefined ? (activeThought || null) : nextThought
      if (nextThought !== undefined) {
        payload.thought_level = nextThought
      }
      await updateAcpRole(agentId, payload)
      setData((prev) => {
        if (!prev) return prev
        const next: AcpRoleOptionsResponse = {
          ...prev,
          runtime: {
            ...prev.runtime,
            model: nextModel,
            ...(nextThought !== undefined ? { thought_level: nextThought } : {}),
          },
        }
        OPTIONS_CACHE.set(agentId, next)
        onDataLoadedRef.current?.(next)
        return next
      })
      onChanged?.(nextModel, effectiveThought)
      if (closeAfter) {
        clearFlyoutTimers()
        setFlyoutTarget(null)
        onClose?.()
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSaving(false)
    }
  }, [activeThought, agentId, clearFlyoutTimers, onChanged, onClose])

  const openFlyoutImmediate = useCallback((modelValue: string | null, modelName: string, rowTop: number) => {
    if (!hasThoughts) return
    clearFlyoutTimers()
    setFlyoutTarget({ modelValue, modelName, rowTop })
  }, [clearFlyoutTimers, hasThoughts])

  const handleHoverRow = useCallback((
    idx: number,
    modelValue: string | null,
    modelName: string,
    rowTop: number,
  ) => {
    setHighlightIdx(idx)
    if (!hasThoughts) {
      scheduleCloseFlyout(120)
      return
    }
    if (openFlyoutTimerRef.current !== null) {
      window.clearTimeout(openFlyoutTimerRef.current)
      openFlyoutTimerRef.current = null
    }
    const isSame = Boolean(flyoutTarget && flyoutTarget.modelValue === modelValue)
    if (isSame) {
      if (closeFlyoutTimerRef.current !== null) {
        window.clearTimeout(closeFlyoutTimerRef.current)
        closeFlyoutTimerRef.current = null
      }
      return
    }
    // 180ms 轻量悬停防抖，快速扫过模型行时不闪烁遮挡视线
    openFlyoutTimerRef.current = window.setTimeout(() => {
      openFlyoutTimerRef.current = null
      if (closeFlyoutTimerRef.current !== null) {
        window.clearTimeout(closeFlyoutTimerRef.current)
        closeFlyoutTimerRef.current = null
      }
      setFlyoutTarget({ modelValue, modelName, rowTop })
    }, 180)
  }, [flyoutTarget, hasThoughts, scheduleCloseFlyout])

  // 键盘导航：上下选行、右键展开二级浮窗、左键/Esc 先收起浮窗再关闭面板
  const selectableRows = useMemo(
    () => [
      { value: null as string | null, name: '跟随 CLI 默认' },
      ...models.map((m) => ({ value: m.value as string | null, name: m.name })),
    ],
    [models],
  )

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      if (flyoutTarget) {
        clearFlyoutTimers()
        setFlyoutTarget(null)
      } else {
        onClose?.()
      }
      return
    }
    if (selectableRows.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlightIdx((cur) => (cur + 1) % selectableRows.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlightIdx((cur) => (cur <= 0 ? selectableRows.length - 1 : cur - 1))
    } else if (e.key === 'ArrowRight' && hasThoughts && highlightIdx >= 0) {
      e.preventDefault()
      const row = selectableRows[highlightIdx]
      const rowEl = rootRef.current?.querySelector(`[data-acp-row-idx="${highlightIdx}"]`) as HTMLElement | null
      if (row) {
        openFlyoutImmediate(row.value, row.name, rowEl?.getBoundingClientRect().top ?? 0)
      }
    } else if (e.key === 'ArrowLeft' && flyoutTarget) {
      e.preventDefault()
      clearFlyoutTimers()
      setFlyoutTarget(null)
    } else if (e.key === 'Enter' && highlightIdx >= 0 && !saving) {
      e.preventDefault()
      const row = selectableRows[highlightIdx]
      if (row) void persistSelection(row.value, undefined, true)
    }
  }

  const badge = getAcpEngineBadgeMeta(engineId)
  const isDefaultModelActive = !activeModel || activeModel === 'default'

  const activeEffortDisplay = useMemo(() => {
    if (activeThought) {
      const matched = thoughtLevels.find((t) => t.value === activeThought)
      return { text: formatThoughtShort(activeThought, matched?.name), isCustom: true }
    }
    if (cliDefaultThought) {
      return {
        text: formatThoughtShort(cliDefaultThought, cliDefaultThoughtMatched?.name),
        isCustom: false,
      }
    }
    return null
  }, [activeThought, cliDefaultThought, cliDefaultThoughtMatched?.name, thoughtLevels])

  const renderFlyout = () => {
    if (!flyoutTarget || !hasThoughts || !rootRef.current) return null

    const panelRect = rootRef.current.getBoundingClientRect()
    const flyoutWidth = 216
    const canPlaceRight = window.innerWidth - panelRect.right - 12 >= flyoutWidth
    const flyoutLeft = canPlaceRight
      ? panelRect.right - 1
      : Math.max(12, panelRect.left - flyoutWidth + 1)

    const needsExplicitDefaultRow = !cliDefaultThoughtMatched
    const itemCount = thoughtLevels.length + (needsExplicitDefaultRow ? 1 : 0)
    const estimatedHeight = 46 + 26 + itemCount * 33 + 12
    const rawTop = flyoutTarget.rowTop > 0 ? flyoutTarget.rowTop - 8 : panelRect.top
    const flyoutTop = Math.max(12, Math.min(window.innerHeight - estimatedHeight - 12, rawTop))

    const isTargetActiveModel = flyoutTarget.modelValue === null
      ? isDefaultModelActive
      : activeModel === flyoutTarget.modelValue

    return createPortal(
      <div
        className="lr-model-flyout acp-mp-flyout"
        data-acp-model-flyout="true"
        style={{
          position: 'fixed',
          left: flyoutLeft,
          top: flyoutTop,
          width: flyoutWidth,
          zIndex: 10005,
        }}
        role="menu"
        aria-label={`${flyoutTarget.modelName} 思考强度`}
        onMouseEnter={clearFlyoutTimers}
        onMouseLeave={() => scheduleCloseFlyout(150)}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="lr-model-flyout__header acp-mp-flyout-head">
          <span className="acp-mp-flyout-icon">
            {flyoutTarget.modelValue ? (
              <AcpModelBrandIcon
                modelId={flyoutTarget.modelValue}
                modelName={flyoutTarget.modelName}
                engineId={engineId}
                size={14}
              />
            ) : (
              <AcpEngineIcon engineId={engineId} size={14} />
            )}
          </span>
          <span className="acp-mp-flyout-title">{flyoutTarget.modelName}</span>
        </div>

        <div className="lr-model-flyout__section">
          <div className="lr-model-flyout__section-label">思考强度</div>
          <div className="lr-model-flyout__list">
            {needsExplicitDefaultRow && (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={isTargetActiveModel && !activeThought}
                disabled={saving}
                className={`lr-model-flyout__item ${isTargetActiveModel && !activeThought ? 'is-active' : ''}`}
                onClick={() => void persistSelection(flyoutTarget.modelValue, null, true)}
              >
                <span className="lr-model-flyout__item-main">
                  <span className="lr-model-flyout__item-label">跟随默认</span>
                  <span className="lr-model-flyout__default-badge">默认</span>
                </span>
                {isTargetActiveModel && !activeThought && (
                  <Check size={13.5} className="lr-model-flyout__check" />
                )}
              </button>
            )}

            {thoughtLevels.map((t) => {
              const isDefaultOpt = Boolean(
                cliDefaultThoughtMatched && cliDefaultThoughtMatched.value === t.value,
              )
              const isChecked = isTargetActiveModel && (
                activeThought
                  ? activeThought === t.value
                  : isDefaultOpt
              )
              const label = formatThoughtLabel(t.value, t.name)
              const showCode = t.value.toLowerCase() !== label.toLowerCase()
              return (
                <button
                  key={t.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isChecked}
                  disabled={saving}
                  className={`lr-model-flyout__item ${isChecked ? 'is-active' : ''}`}
                  onClick={() =>
                    void persistSelection(
                      flyoutTarget.modelValue,
                      isDefaultOpt ? null : t.value,
                      true,
                    )
                  }
                >
                  <span className="lr-model-flyout__item-main">
                    <span className="lr-model-flyout__item-label">{label}</span>
                    {showCode && <span className="lr-model-flyout__item-code">{t.value}</span>}
                    {isDefaultOpt && (
                      <span className="lr-model-flyout__default-badge">默认</span>
                    )}
                  </span>
                  {isChecked && (
                    <Check size={13.5} className="lr-model-flyout__check" />
                  )}
                </button>
              )
            })}
          </div>
        </div>
      </div>,
      document.body,
    )
  }

  return (
    <div
      ref={rootRef}
      className={`acp-mp-root ${embedded ? 'is-embedded' : ''}`}
      onMouseLeave={() => scheduleCloseFlyout(150)}
      onMouseEnter={clearFlyoutTimers}
      onKeyDown={handleKeyDown}
      tabIndex={-1}
    >
      {/* 顶栏：仅放品牌名、可选隔离账号标记与刷新按钮，极致克制 */}
      <div className="acp-mp-head">
        <div className="acp-mp-head-left">
          <AcpEngineIcon engineId={engineId} size={15} />
          <span className="acp-mp-head-title">{data?.engine?.name || badge.name} 原生模型</span>
          {data?.account && !data.account.is_default && (
            <span className="acp-mp-account-badge" title={`隔离账号：${data.account.label}`}>
              {data.account.label}
            </span>
          )}
        </div>
        <button
          type="button"
          className="lr-model-panel__search-action"
          onClick={() => void fetchOptions(true)}
          disabled={loading || saving}
          title="重新向官方 CLI 探测模型列表"
          aria-label="刷新模型列表"
        >
          {loading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={12.5} />}
        </button>
      </div>

      {/* 模型列表主体：独立滚动，绝不裁切底部栏或二级浮窗 */}
      <div className="lr-model-panel__list acp-mp-list" role="listbox" aria-label="ACP 原生模型列表">
        {error && <div className="acp-error-banner" style={{ margin: '2px 4px 6px' }}>{error}</div>}

        {loading && !data ? (
          <div className="acp-mp-loading">
            <Loader2 size={13.5} className="spin" />
            <span>正在读取官方 CLI 模型目录…</span>
          </div>
        ) : data?.status?.auth_required ? (
          <div className="acp-notice-inline is-amber" style={{ margin: '4px 4px 6px' }}>
            {data.engine.name} 尚未完成官方登录，请前往「设置 → ACP」完成登录后刷新。
          </div>
        ) : (
          <>
            {/* 置顶项：跟随 CLI 默认 */}
            {(() => {
              const isSubmenuOpen = Boolean(flyoutTarget && flyoutTarget.modelValue === null)
              const isHighlighted = highlightIdx === 0
              return (
                <div
                  role="option"
                  tabIndex={-1}
                  data-acp-row-idx={0}
                  aria-selected={isDefaultModelActive}
                  className={
                    'lr-model-row acp-mp-row acp-mp-row--default' +
                    (isDefaultModelActive ? ' active' : '') +
                    (isHighlighted ? ' highlighted' : '') +
                    (isSubmenuOpen ? ' submenu-open' : '')
                  }
                  onMouseEnter={(e: ReactMouseEvent<HTMLDivElement>) =>
                    handleHoverRow(0, null, '跟随 CLI 默认', e.currentTarget.getBoundingClientRect().top)
                  }
                  onClick={() => {
                    if (!saving) void persistSelection(null, undefined, true)
                  }}
                >
                  <span className="acp-mp-row__icon">
                    <AcpEngineIcon engineId={engineId} size={15} />
                  </span>
                  <div className="acp-mp-row__content">
                    <div className="acp-mp-row__title-line">
                      <span className="lr-model-row__name">跟随 CLI 默认</span>
                      {isDefaultModelActive && activeEffortDisplay?.text && (
                        <span
                          className={
                            activeEffortDisplay.isCustom
                              ? 'lr-model-row__effort-tag'
                              : 'acp-mp-row__effort-muted'
                          }
                        >
                          {activeEffortDisplay.text}
                        </span>
                      )}
                    </div>
                    {cliDefaultModelDisplay && (
                      <span className="acp-mp-row__sub">{cliDefaultModelDisplay}</span>
                    )}
                  </div>
                  <span className="lr-model-row__trail-slot">
                    {hasThoughts ? (
                      <button
                        type="button"
                        className={`lr-model-row__tuning-btn ${isDefaultModelActive ? 'is-active-row' : ''}`}
                        aria-label="配置默认模型的思考强度"
                        aria-haspopup="menu"
                        aria-expanded={isSubmenuOpen}
                        onMouseEnter={(e) => {
                          e.stopPropagation()
                          const rowEl = e.currentTarget.closest('.lr-model-row') as HTMLElement | null
                          openFlyoutImmediate(null, '跟随 CLI 默认', rowEl?.getBoundingClientRect().top ?? 0)
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          const rowEl = e.currentTarget.closest('.lr-model-row') as HTMLElement | null
                          openFlyoutImmediate(null, '跟随 CLI 默认', rowEl?.getBoundingClientRect().top ?? 0)
                        }}
                      >
                        {isDefaultModelActive && (
                          <Check size={14} className="lr-model-row__check lr-model-row__trail-check" />
                        )}
                        <ChevronRight size={13.5} className="lr-model-row__tuning-arrow lr-model-row__trail-arrow" />
                      </button>
                    ) : isDefaultModelActive ? (
                      <Check size={14} className="lr-model-row__check" />
                    ) : null}
                  </span>
                </div>
              )
            })()}

            {models.length > 0 && <div className="acp-mp-sep" />}

            {/* 原生模型紧凑单行列表 */}
            {models.map((m, i) => {
              const rowIdx = i + 1
              const isActive = activeModel === m.value
              const isHighlighted = highlightIdx === rowIdx
              const isSubmenuOpen = Boolean(flyoutTarget && flyoutTarget.modelValue === m.value)
              return (
                <div
                  key={m.value}
                  role="option"
                  tabIndex={-1}
                  data-acp-row-idx={rowIdx}
                  aria-selected={isActive}
                  className={
                    'lr-model-row acp-mp-row' +
                    (isActive ? ' active' : '') +
                    (isHighlighted ? ' highlighted' : '') +
                    (isSubmenuOpen ? ' submenu-open' : '')
                  }
                  onMouseEnter={(e: ReactMouseEvent<HTMLDivElement>) =>
                    handleHoverRow(rowIdx, m.value, m.name, e.currentTarget.getBoundingClientRect().top)
                  }
                  onClick={() => {
                    if (!saving) void persistSelection(m.value, undefined, true)
                  }}
                >
                  <span className="acp-mp-row__icon">
                    <AcpModelBrandIcon
                      modelId={m.value}
                      modelName={m.name}
                      engineId={engineId}
                      size={15.5}
                    />
                  </span>
                  <div className="acp-mp-row__content">
                    <div className="acp-mp-row__title-line">
                      <span className="lr-model-row__name">{m.name}</span>
                      {isActive && activeEffortDisplay?.text && (
                        <span
                          className={
                            activeEffortDisplay.isCustom
                              ? 'lr-model-row__effort-tag'
                              : 'acp-mp-row__effort-muted'
                          }
                        >
                          {activeEffortDisplay.text}
                        </span>
                      )}
                    </div>
                  </div>
                  <span className="lr-model-row__trail-slot">
                    {hasThoughts ? (
                      <button
                        type="button"
                        className={`lr-model-row__tuning-btn ${isActive ? 'is-active-row' : ''}`}
                        aria-label={`配置 ${m.name} 思考强度`}
                        aria-haspopup="menu"
                        aria-expanded={isSubmenuOpen}
                        onMouseEnter={(e) => {
                          e.stopPropagation()
                          const rowEl = e.currentTarget.closest('.lr-model-row') as HTMLElement | null
                          openFlyoutImmediate(m.value, m.name, rowEl?.getBoundingClientRect().top ?? 0)
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          const rowEl = e.currentTarget.closest('.lr-model-row') as HTMLElement | null
                          openFlyoutImmediate(m.value, m.name, rowEl?.getBoundingClientRect().top ?? 0)
                        }}
                      >
                        {isActive && (
                          <Check size={14} className="lr-model-row__check lr-model-row__trail-check" />
                        )}
                        <ChevronRight size={13.5} className="lr-model-row__tuning-arrow lr-model-row__trail-arrow" />
                      </button>
                    ) : isActive ? (
                      <Check size={14} className="lr-model-row__check" />
                    ) : null}
                  </span>
                </div>
              )
            })}

            {models.length === 0 && !loading && (
              <div className="lr-model-panel__empty" style={{ padding: '14px 10px', fontSize: 12 }}>
                该 CLI 未返回可选模型列表，将直接使用官方默认模型。
              </div>
            )}
          </>
        )}
      </div>

      {/* Google 账号需身份验证时的快捷验证条 */}
      {data?.status?.verification_required && (
        <div className="acp-mp-verify-bar" data-testid="acp-mp-verify-bar" role="alert">
          <span className="acp-mp-verify-label" title={data.status.verification_message || '需验证账号'}>
            <AlertTriangle size={12} style={{ flexShrink: 0 }} />
            <span>需验证 Google 账号</span>
          </span>
          <div className="acp-mp-verify-actions">
            {data.status.verification_url ? (
              <>
                <button
                  type="button"
                  className="acp-mp-verify-btn"
                  onClick={() => void openExternal(data.status.verification_url!)}
                  title="打开 Google 账号验证页"
                >
                  <ExternalLink size={10.5} />
                  <span>前往验证</span>
                </button>
                <button
                  type="button"
                  className="acp-mp-verify-copy"
                  onClick={() => {
                    navigator.clipboard?.writeText(data.status.verification_url!).catch(() => {})
                    setCopiedVerify(true)
                    window.setTimeout(() => setCopiedVerify(false), 1800)
                  }}
                  title="复制验证链接（可粘贴到无痕窗口打开）"
                  aria-label="复制验证链接"
                >
                  {copiedVerify ? <Check size={10.5} /> : <Copy size={10.5} />}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="acp-mp-verify-btn"
                onClick={() => void fetchOptions(true)}
                title="重新拉取最新验证链接"
              >
                <RefreshCw size={10.5} />
                <span>获取链接</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* 双列对称配额速览条：同时展示 5h 与周限额及各自重置倒计时 */}
      {!data?.status?.verification_required && compactQuota.items.length > 0 && (
        <div
          className={`acp-mp-quota-grid ${compactQuota.items.length === 1 ? 'is-one' : ''}`}
          data-testid="acp-mp-quota-strip"
        >
          {compactQuota.items.map((b) => {
            const winTitle = formatCompactQuotaTitle(b, compactQuota.groupTag)
            const resetSub = formatCompactResetShort(b.reset_time, b.remaining_percent)
            const resetTitle = b.reset_time
              ? ` · 重置时间：${new Date(b.reset_time).toLocaleString()}`
              : ''
            return (
              <div
                key={b.id}
                className="acp-mp-quota-cell"
                title={`${winTitle}剩余 ${b.remaining_percent}%${resetTitle}`}
              >
                <div className="acp-mp-quota-cell-top">
                  <span className="acp-mp-quota-win">{winTitle}</span>
                  <span className="acp-mp-quota-val">
                    <span className="acp-mp-quota-pct">{b.remaining_percent}%</span>
                    <MiniQuotaRing percent={b.remaining_percent} />
                  </span>
                </div>
                {resetSub && (
                  <div className="acp-mp-quota-reset">{resetSub}</div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* 固定底栏：套餐 + 当前账号身份 + ACP 设置 */}
      <div className="lr-model-panel__footer acp-mp-footer">
        <div className="acp-mp-footer-meta" title={footerAccountInfo.tooltip}>
          {footerAccountInfo.tier || footerAccountInfo.secondary ? (
            <span className="acp-mp-tier-badge">
              <span className={`acp-mp-tier-dot ${data?.status?.verification_required ? 'is-warn' : ''}`} />
              {footerAccountInfo.tier && (
                <span className="acp-mp-tier-text">{footerAccountInfo.tier}</span>
              )}
              {footerAccountInfo.tier && footerAccountInfo.secondary && (
                <span className="acp-mp-tier-sep" aria-hidden="true">·</span>
              )}
              {footerAccountInfo.secondary && (
                <span className="acp-mp-account-ident">{footerAccountInfo.secondary}</span>
              )}
            </span>
          ) : (
            <span className="acp-mp-proto-hint">官方原生 ACP</span>
          )}
        </div>
        {onOpenAcpSettings && (
          <button
            type="button"
            className="acp-mp-settings-btn"
            onClick={() => {
              clearFlyoutTimers()
              setFlyoutTarget(null)
              onClose?.()
              onOpenAcpSettings()
            }}
          >
            <Settings2 size={12.5} />
            <span>ACP 设置</span>
          </button>
        )}
      </div>

      {renderFlyout()}
    </div>
  )
}

interface AcpRoleModelPickerProps {
  agent: Agent
  onOpenAcpSettings?: () => void
}

/**
 * 单聊输入底栏专用的 ACP 模型与思考强度选择器（与 ChatModelPicker 视觉体验统一）。
 */
export default function AcpRoleModelPicker({ agent, onOpenAcpSettings }: AcpRoleModelPickerProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ bottom?: number; top?: number; left: number; placeAbove: boolean }>({
    bottom: 60,
    left: 16,
    placeAbove: true,
  })

  const rt = agent.runtime
  const badge = getAcpEngineBadgeMeta(rt?.engine)
  const cachedOpts = OPTIONS_CACHE.get(agent.id) || null
  const [cachedModels, setCachedModels] = useState<AcpConfigOptionItem[]>(
    cachedOpts?.status?.catalog?.models ?? [],
  )
  const [cachedThoughts, setCachedThoughts] = useState<AcpConfigOptionItem[]>(
    cachedOpts?.status?.catalog?.thought_levels ?? [],
  )
  const [cachedQuotaBuckets, setCachedQuotaBuckets] = useState<AcpQuotaBucketItem[]>(
    cachedOpts?.status?.quota_buckets ?? [],
  )
  const [cachedVerificationRequired, setCachedVerificationRequired] = useState<boolean>(
    Boolean(cachedOpts?.status?.verification_required),
  )
  const [localModel, setLocalModel] = useState<string | null>(rt?.model ?? null)
  const [localThought, setLocalThought] = useState<string | null>(rt?.thought_level ?? null)

  useEffect(() => {
    setLocalModel(rt?.model ?? null)
    setLocalThought(rt?.thought_level ?? null)
    const hit = OPTIONS_CACHE.get(agent.id)
    setCachedModels(hit?.status?.catalog?.models ?? [])
    setCachedThoughts(hit?.status?.catalog?.thought_levels ?? [])
    setCachedQuotaBuckets(hit?.status?.quota_buckets ?? [])
    setCachedVerificationRequired(Boolean(hit?.status?.verification_required))
    if (!hit) {
      let cancelled = false
      void fetchAcpRoleOptionsDedup(agent.id, false)
        .then((res) => {
          if (cancelled) return
          setCachedModels(res.status?.catalog?.models ?? [])
          setCachedThoughts(res.status?.catalog?.thought_levels ?? [])
          setCachedQuotaBuckets(res.status?.quota_buckets ?? [])
          setCachedVerificationRequired(Boolean(res.status?.verification_required))
        })
        .catch(() => {})
      return () => {
        cancelled = true
      }
    }
    return undefined
  }, [agent.id, rt?.model, rt?.thought_level])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const rect = triggerRef.current.getBoundingClientRect()
    const panelWidth = 318
    const spaceAbove = rect.top
    const spaceBelow = window.innerHeight - rect.bottom
    const placeAbove = spaceAbove > 260 || spaceAbove > spaceBelow
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - panelWidth - 12))
    if (placeAbove) {
      setPos({
        bottom: Math.max(12, window.innerHeight - rect.top + 8),
        left,
        placeAbove: true,
      })
    } else {
      setPos({
        top: Math.min(window.innerHeight - 12, rect.bottom + 8),
        left,
        placeAbove: false,
      })
    }
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (t instanceof Element && t.closest('[data-acp-model-flyout="true"]')) {
        return
      }
      if (
        popoverRef.current && !popoverRef.current.contains(t)
        && triggerRef.current && !triggerRef.current.contains(t)
      ) {
        setOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const hasFlyout = Boolean(document.querySelector('[data-acp-model-flyout="true"]'))
        if (!hasFlyout) setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const displayModel = resolveFriendlyModelName(localModel, cachedModels)
  const displayThought = useMemo(() => {
    if (!localThought) return ''
    const matched = cachedThoughts.find((t) => t.value === localThought)
    return formatThoughtShort(localThought, matched?.name)
  }, [cachedThoughts, localThought])

  const lowQuotaWarning = useMemo(() => {
    const picked = pickCompactQuotaBuckets(cachedQuotaBuckets, localModel)
    const lowItems = picked.items.filter((b) => b.remaining_percent < 15)
    if (lowItems.length === 0) return null
    const minPct = Math.min(...lowItems.map((b) => b.remaining_percent))
    const summary = picked.items
      .map((b) => `${formatCompactQuotaWindow(b)} ${b.remaining_percent}%`)
      .join(' · ')
    return {
      isCritical: minPct <= 5,
      title: `剩余配额偏低（${summary}）`,
    }
  }, [cachedQuotaBuckets, localModel])

  return (
    <div className="model-selector-anchor">
      <div
        ref={triggerRef}
        className={`model-selector ${open ? 'open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setOpen((v) => !v)
          }
        }}
        role="button"
        tabIndex={0}
        title={`切换 ${agent.name} 的官方原生模型与思考强度`}
        aria-expanded={open}
        aria-haspopup="listbox"
      >
        {localModel && localModel !== 'default' ? (
          <AcpModelBrandIcon
            modelId={localModel}
            modelName={displayModel}
            engineId={rt?.engine}
            size={15}
          />
        ) : (
          <AcpEngineIcon engineId={rt?.engine} size={15} />
        )}
        <span className="model-current-name">{displayModel}</span>
        {displayThought && (
          <span
            className="model-current-effort"
            title={`当前思考强度：${displayThought}`}
          >
            · {displayThought}
          </span>
        )}
        <span className="model-current-provider">· {badge.name}</span>
        {cachedVerificationRequired ? (
          <span
            className="acp-mp-low-quota-dot"
            title="该账号需完成 Google 身份验证，点击展开前往验证"
            aria-label="需验证 Google 账号"
          />
        ) : lowQuotaWarning ? (
          <span
            className={`acp-mp-low-quota-dot ${lowQuotaWarning.isCritical ? 'is-critical' : ''}`}
            title={lowQuotaWarning.title}
            aria-label={lowQuotaWarning.title}
          />
        ) : null}
        <ChevronDown size={12} />
      </div>

      {open && createPortal(
        <div
          ref={popoverRef}
          className={`lr-model-panel acp-mp-panel ${pos.placeAbove ? 'place-above' : 'place-below'}`}
          style={{
            position: 'fixed',
            left: pos.left,
            width: 318,
            zIndex: 10000,
            ...(pos.placeAbove ? { bottom: pos.bottom } : { top: pos.top }),
          }}
          role="dialog"
          aria-label="选择 ACP 原生模型"
        >
          <AcpModelOptionPanel
            agentId={agent.id}
            engineId={rt?.engine}
            currentModel={localModel}
            currentThoughtLevel={localThought}
            onChanged={(nextM, nextT) => {
              setLocalModel(nextM)
              setLocalThought(nextT)
            }}
            onDataLoaded={(res) => {
              setCachedModels(res.status?.catalog?.models ?? [])
              setCachedThoughts(res.status?.catalog?.thought_levels ?? [])
              setCachedQuotaBuckets(res.status?.quota_buckets ?? [])
              setCachedVerificationRequired(Boolean(res.status?.verification_required))
            }}
            onClose={() => setOpen(false)}
            onOpenAcpSettings={onOpenAcpSettings}
          />
        </div>,
        document.body,
      )}
    </div>
  )
}
