/**
 * 模型切换下拉选择器（主聊天页只读视图）。
 *
 * 行为：
 * - 列出 ProviderSettings 与已配置插件启用的所有模型，按 provider 分组
 * - 点行切换当前模型；点底部"管理模型"跳到设置页
 * - 具体开启/关闭哪些模型在"设置中心"与"算力账号插件配置"中自由勾选控制
 *
 * UI：Portal 渲染避免父级裁剪、毛玻璃面板、能力 chip、搜索 + 键盘导航。
 */
import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ChevronRight, LocateFixed, Search, Settings2, X } from 'lucide-react'
import type { Model } from '../api/chat'
import { t as translate, useI18n, type Locale } from '../i18n'
import { getBrandName } from './BrandIcon'
import { ProviderAvatar, type ProviderLike } from './ProviderAvatar'
import {
  resolveCapabilities, CAPABILITY_COLORS, CAPABILITY_LABELS, type Capability,
} from '../utils/inferModelCapabilities'
import {
  getDefaultReasoningEffort,
  getModelContextWindowOptions,
  getModelReasoningEffortOptions,
  getReasoningEffortOption,
  loadModelContextWindow,
  loadModelReasoningEffort,
  saveModelContextWindow,
  saveModelReasoningEffort,
  type ReasoningEffortSelection,
} from './reasoningEffort'

/** 从 Model 构造 ProviderAvatar 需的 ProviderLike，让头像决策链走同一套逻辑。
 *  Model 没 base_url，只是 provider id + provider_name + transport；足够走智能识别 + 生成头像。 */
function modelToProviderLike(m: Model | null | undefined): ProviderLike {
  return {
    id: m?.provider || '',
    name: m?.provider_name || '',
    transport: m?.transport || undefined,
  }
}

/* ----------------------------------------------------------------------------
 *  helpers
 * ------------------------------------------------------------------------- */

function isFreeModel(m: Model): boolean {
  const blob = `${m.id} ${m.name ?? ''}`.toLowerCase()
  return blob.includes(':free') || /\bfree\b/.test(blob)
}

function formatContextLength(tokens?: number | null): string | null {
  if (!tokens || tokens <= 0) return null
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}M`
  }
  return `${Math.round(tokens / 1_000)}K`
}

function tokenizeQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function formatRateNum(rate: number): string {
  return Number.isInteger(rate) ? String(rate) : String(Number(rate.toFixed(2)))
}

function getBillingBadge(
  m: Model,
  locale?: Locale,
): { label: string; promoTag?: string; tone: 'free' | 'low' | 'mid' | 'high'; title: string } | null {
  const rate = typeof m.multiplier === 'number' && Number.isFinite(m.multiplier) ? m.multiplier : null
  const orig = typeof m.original_multiplier === 'number' && Number.isFinite(m.original_multiplier) ? m.original_multiplier : null
  const status = m.billing_status || null
  if (status === 'limited_free' || rate === 0) {
    const origPart = orig !== null && orig > 0
      ? translate('chatx.modelPicker.billingOrig', { orig: formatRateNum(orig) }, locale)
      : ''
    const notePart = m.billing_status_note ? ` · ${m.billing_status_note}` : ''
    return {
      label: translate('chatx.modelPicker.billingLimitedFree', undefined, locale),
      tone: 'free',
      title: translate('chatx.modelPicker.billingLimitedFreeTitle', { origPart, notePart }, locale),
    }
  }
  if (rate === null) return null
  const rateText = translate('chatx.modelPicker.billingRate', { rate: formatRateNum(rate) }, locale)
  const promoTag = status === 'discount'
    ? translate('chatx.modelPicker.billingDiscount', undefined, locale)
    : undefined
  const tone: 'low' | 'mid' | 'high' = rate <= 0.3 ? 'low' : rate < 1 ? 'mid' : 'high'
  const origPart = orig !== null && orig !== rate
    ? translate('chatx.modelPicker.billingOrig', { orig: formatRateNum(orig) }, locale)
    : ''
  const notePart = m.billing_status_note ? ` · ${m.billing_status_note}` : ''
  return {
    label: rateText,
    promoTag,
    tone,
    title: translate('chatx.modelPicker.billingRateTitle', { rateText, origPart, notePart }, locale),
  }
}

function buildModelSearchText(m: Model): string {
  const caps = resolveCapabilities(m).map((c) => CAPABILITY_LABELS[c])
  const ctx = formatContextLength(m.context_length)
  const billing = getBillingBadge(m)
  return [
    m.id,
    m.name,
    m.provider,
    m.provider_name,
    getBrandName(m.provider),
    isFreeModel(m) ? 'free 免费' : '',
    billing ? `${billing.promoTag || ''} ${billing.label}` : '',
    ...caps,
    ctx || '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function splitByMatch(text: string, query: string): Array<{ s: string; hit: boolean }> {
  const terms = tokenizeQuery(query)
  if (terms.length === 0) return [{ s: text, hit: false }]
  const lc = text.toLowerCase()
  const ranges: Array<[number, number]> = []
  for (const term of terms) {
    let from = 0
    while (from < lc.length) {
      const idx = lc.indexOf(term, from)
      if (idx === -1) break
      ranges.push([idx, idx + term.length])
      from = idx + term.length
    }
  }
  if (ranges.length === 0) return [{ s: text, hit: false }]
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: Array<[number, number]> = []
  for (const [start, end] of ranges) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end)
    } else {
      merged.push([start, end])
    }
  }
  const out: Array<{ s: string; hit: boolean }> = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) out.push({ s: text.slice(cursor, start), hit: false })
    out.push({ s: text.slice(start, end), hit: true })
    cursor = end
  }
  if (cursor < text.length) out.push({ s: text.slice(cursor), hit: false })
  return out
}

const HighlightedText = memo(function HighlightedText({
  text, query, className, title,
}: { text: string; query: string; className?: string; title?: string }) {
  const parts = useMemo(() => splitByMatch(text, query), [text, query])
  return (
    <span className={className} title={title}>
      {parts.map((p, i) =>
        p.hit ? <mark key={i} className="lr-model-row__hl">{p.s}</mark> : <span key={i}>{p.s}</span>
      )}
    </span>
  )
})

/** 按 provider 分组（保持源顺序）。group 顺带记录一条 providerName，
 *  用于分组 header；优先取组内首个 Model.provider_name（用户填的服务商名），
 *  取不到则由调用方 fallback 到 getBrandName(provider_id)。 */
function groupByProvider(
  models: Model[],
): Array<{ provider: string; providerName: string; items: Model[] }> {
  const buckets = new Map<string, Model[]>()
  const names = new Map<string, string>()
  const order: string[] = []
  for (const m of models) {
    const key = m.provider || ''
    if (!buckets.has(key)) {
      buckets.set(key, [])
      order.push(key)
    }
    buckets.get(key)!.push(m)
    if (!names.has(key) && m.provider_name) names.set(key, m.provider_name)
  }
  return order.map((p) => ({
    provider: p,
    providerName: names.get(p) || '',
    items: buckets.get(p)!,
  }))
}

/* ----------------------------------------------------------------------------
 *  Props
 * ------------------------------------------------------------------------- */

export interface ModelTuningPatch {
  reasoningEffort?: ReasoningEffortSelection
  contextWindow?: number | null
}

interface ChatModelPickerProps {
  currentModelMeta: Model | null
  customModels: Model[]
  loadingModels?: boolean
  selectedModel: string
  selectedProvider: string
  showModelPicker: boolean
  modelBtnRef: RefObject<HTMLDivElement>
  pickerPanelRef: RefObject<HTMLDivElement>
  getModelProvider: (model?: { provider?: string | null }) => string
  onTogglePicker: () => void
  onSelectCustomModel: (model: Model) => void
  /** 跳转到 ProviderSettings 进行添加/编辑 */
  onOpenModelSettings: () => void
  /** 当前激活模型的思考强度（未传入时自动读取本地模型级记忆） */
  reasoningEffort?: ReasoningEffortSelection
  /** 当前激活模型手选的上下文窗口（tokens；null 表示随模型默认） */
  contextWindow?: number | null
  /** 在级联浮窗内调整思考强度或上下文窗口 */
  onSelectModelTuning?: (model: Model, patch: ModelTuningPatch) => void
}

/* ----------------------------------------------------------------------------
 *  单行
 * ------------------------------------------------------------------------- */

interface ItemProps {
  model: Model
  idx: number
  isActive: boolean
  isHighlighted: boolean
  isSubmenuOpen: boolean
  highlightQuery: string
  savedEffort: ReasoningEffortSelection
  savedWindow: number | null
  onSelect: (model: Model) => void
  onHoverRow?: (idx: number, model: Model, rowTop: number) => void
  onOpenSubmenu?: (model: Model, rowTop: number) => void
}

const ModelRow = memo(function ModelRow({
  model,
  idx,
  isActive,
  isHighlighted,
  isSubmenuOpen,
  highlightQuery,
  savedEffort,
  savedWindow,
  onSelect,
  onHoverRow,
  onOpenSubmenu,
}: ItemProps) {
  const { t, locale } = useI18n()
  const caps = useMemo<Capability[]>(() => resolveCapabilities(model), [model.id, model.tags])
  const free = useMemo(() => isFreeModel(model), [model])
  const billing = useMemo(() => getBillingBadge(model, locale), [model, locale])
  const reasoningOpts = useMemo(() => getModelReasoningEffortOptions(model, undefined, locale), [model, locale])
  const contextOpts = useMemo(() => getModelContextWindowOptions(model), [model])
  const hasConfigurable = reasoningOpts.length >= 2 || contextOpts.length >= 2

  const customEffortLabel = useMemo(() => {
    if (savedEffort === 'default') return ''
    const opt = getReasoningEffortOption(savedEffort, reasoningOpts, locale)
    return opt.value !== 'default' ? opt.shortLabel : ''
  }, [savedEffort, reasoningOpts, locale])

  const effectiveCtxTokens = savedWindow ?? model.default_context_window ?? model.context_length
  const contextLabel = formatContextLength(effectiveCtxTokens)
  const hasTagsRow = free || caps.length > 0

  const handleSelect = useCallback(() => {
    onSelect(model)
  }, [model, onSelect])

  const handleMouseEnter = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const top = e.currentTarget.getBoundingClientRect().top
    onHoverRow?.(idx, model, top)
  }, [idx, model, onHoverRow])

  return (
    <div
      role="option"
      tabIndex={-1}
      aria-selected={isActive}
      className={
        'lr-model-row' +
        (isActive ? ' active' : '') +
        (isHighlighted ? ' highlighted' : '') +
        (isSubmenuOpen ? ' submenu-open' : '')
      }
      onMouseEnter={handleMouseEnter}
      onClick={handleSelect}
    >
      <div className="lr-model-row__main">
        <div className="lr-model-row__top">
          <div className="lr-model-row__title-group">
            <HighlightedText
              text={model.name || model.id}
              query={highlightQuery}
              className="lr-model-row__name"
            />
            {customEffortLabel && (
              <span className="lr-model-row__effort-tag">{customEffortLabel}</span>
            )}
          </div>
          <span className="lr-model-row__meta">
            {billing?.promoTag && (
              <span className="lr-model-row__billing tone-discount">
                {billing.promoTag}
              </span>
            )}
            {billing && (
              <span className={`lr-model-row__billing tone-${billing.tone}`}>
                {billing.label}
              </span>
            )}
            {contextLabel && (
              <span className={`lr-model-row__ctx ${savedWindow ? 'is-custom' : ''}`}>
                {contextLabel}
              </span>
            )}
            <span className="lr-model-row__trail-slot">
              {hasConfigurable ? (
                <button
                  type="button"
                  className={`lr-model-row__tuning-btn ${isActive ? 'is-active-row' : ''}`}
                  aria-label={t('chatx.modelPicker.configureTuningAria', { name: model.name || model.id })}
                  aria-haspopup="menu"
                  aria-expanded={isSubmenuOpen}
                  onMouseEnter={(e) => {
                    e.stopPropagation()
                    const rowEl = e.currentTarget.closest('.lr-model-row') as HTMLElement | null
                    onOpenSubmenu?.(model, rowEl?.getBoundingClientRect().top ?? 0)
                  }}
                  onClick={(e) => {
                    e.stopPropagation()
                    const rowEl = e.currentTarget.closest('.lr-model-row') as HTMLElement | null
                    onOpenSubmenu?.(model, rowEl?.getBoundingClientRect().top ?? 0)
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
          </span>
        </div>

        {hasTagsRow && (
          <div className="lr-model-row__tags">
            {free && <span className="lr-model-row__tag lr-model-row__tag--free">free</span>}
            {caps.map((c) => (
              <span key={c} className={`lr-model-row__tag ${CAPABILITY_COLORS[c]}`}>
                {CAPABILITY_LABELS[c]}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
})

/* ----------------------------------------------------------------------------
 *  主组件
 * ------------------------------------------------------------------------- */

export default function ChatModelPicker(props: ChatModelPickerProps) {
  const { t, locale } = useI18n()
  const {
    currentModelMeta, customModels, loadingModels = false, selectedModel, selectedProvider,
    showModelPicker, modelBtnRef, pickerPanelRef,
    getModelProvider, onTogglePicker, onSelectCustomModel, onOpenModelSettings,
    reasoningEffort, contextWindow, onSelectModelTuning,
  } = props

  const [tuningRevision, setTuningRevision] = useState(0)
  const panelBoxRef = useRef<HTMLDivElement>(null)
  const openFlyoutTimerRef = useRef<number | null>(null)
  const closeFlyoutTimerRef = useRef<number | null>(null)
  const [submenuTarget, setSubmenuTarget] = useState<{ model: Model; rowTop: number } | null>(null)

  const clearFlyoutTimer = useCallback(() => {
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
      setSubmenuTarget(null)
    }, delayMs)
  }, [])

  const currentProviderLike = useMemo(
    () => currentModelMeta
      ? modelToProviderLike(currentModelMeta)
      : {
          id: selectedProvider || '',
          name: selectedProvider ? getBrandName(selectedProvider) : '',
        },
    [currentModelMeta, selectedProvider],
  )
  const currentBrandName =
    currentModelMeta?.provider_name || getBrandName(currentModelMeta?.provider)

  const currentReasoningOpts = useMemo(
    () => getModelReasoningEffortOptions(currentModelMeta, selectedModel, locale),
    [currentModelMeta, selectedModel, locale],
  )
  const currentContextOpts = useMemo(
    () => getModelContextWindowOptions(currentModelMeta),
    [currentModelMeta],
  )
  const activeKeyModel = currentModelMeta?.id || selectedModel
  const activeKeyProvider = currentModelMeta?.provider ?? selectedProvider
  const resolvedTriggerEffort = useMemo(() => {
    if (reasoningEffort !== undefined) return reasoningEffort
    return loadModelReasoningEffort(activeKeyProvider, activeKeyModel, currentReasoningOpts)
  }, [reasoningEffort, activeKeyProvider, activeKeyModel, currentReasoningOpts, tuningRevision])
  const resolvedTriggerWindow = useMemo(() => {
    if (contextWindow !== undefined) return contextWindow
    return loadModelContextWindow(activeKeyProvider, activeKeyModel, currentContextOpts)
  }, [contextWindow, activeKeyProvider, activeKeyModel, currentContextOpts, tuningRevision])

  const triggerEffortLabel = useMemo(() => {
    if (resolvedTriggerEffort === 'default' || currentReasoningOpts.length === 0) return ''
    const opt = getReasoningEffortOption(resolvedTriggerEffort, currentReasoningOpts, locale)
    return opt.value !== 'default' ? opt.shortLabel : ''
  }, [resolvedTriggerEffort, currentReasoningOpts, locale])

  const effectiveTriggerContextTokens =
    resolvedTriggerWindow ?? currentModelMeta?.default_context_window ?? currentModelMeta?.context_length
  const currentContextLabel = formatContextLength(effectiveTriggerContextTokens)

  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null)

  useLayoutEffect(() => {
    if (!showModelPicker) {
      setAnchorRect(null)
      return
    }
    const update = (e?: Event) => {
      if (e?.target && pickerPanelRef.current?.contains(e.target as Node)) {
        return
      }
      const el = modelBtnRef.current
      if (el) {
        const nextRect = el.getBoundingClientRect()
        setAnchorRect((prev) => {
          if (
            prev &&
            prev.top === nextRect.top &&
            prev.left === nextRect.left &&
            prev.width === nextRect.width &&
            prev.height === nextRect.height
          ) {
            return prev
          }
          return nextRect
        })
      }
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [showModelPicker, modelBtnRef, pickerPanelRef])

  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const hasAutoLocatedRef = useRef(false)
  const pendingLocateRef = useRef(false)

  const searchTerms = useMemo(() => tokenizeQuery(query), [query])

  const filteredCustom = useMemo(() => {
    if (searchTerms.length === 0) return customModels
    return customModels.filter((m) => {
      const haystack = buildModelSearchText(m)
      return searchTerms.every((term) => haystack.includes(term))
    })
  }, [customModels, searchTerms])

  const customGrouped = useMemo(() => groupByProvider(filteredCustom), [filteredCustom])
  // 与 DOM 渲染顺序严格一致的扁平序列，确保键盘上下导航与自动定位索引一一对应
  const orderedFiltered = useMemo(
    () => customGrouped.flatMap((g) => g.items),
    [customGrouped],
  )
  const rowIndexByModel = useMemo(() => {
    const map = new Map<Model, number>()
    orderedFiltered.forEach((m, idx) => map.set(m, idx))
    return map
  }, [orderedFiltered])

  const isActiveModel = useCallback(
    (m: Model) =>
      selectedModel === m.id &&
      (selectedProvider === getModelProvider(m) || !selectedProvider),
    [selectedModel, selectedProvider, getModelProvider],
  )

  const activeIdx = useMemo(
    () => orderedFiltered.findIndex(isActiveModel),
    [orderedFiltered, isActiveModel],
  )

  const hasActiveInCatalog = useMemo(
    () => customModels.some(isActiveModel),
    [customModels, isActiveModel],
  )

  const scrollRowIntoView = useCallback((idx: number, align: 'center' | 'nearest') => {
    const list = listRef.current
    if (!list) return
    const row = list.querySelector<HTMLElement>(`[data-row-idx="${idx}"]`)
    if (!row) return
    if (list.clientHeight > 0 && row.offsetHeight > 0) {
      const listRect = list.getBoundingClientRect()
      const rowRect = row.getBoundingClientRect()
      const rowTopInList = rowRect.top - listRect.top + list.scrollTop
      if (align === 'center') {
        const target = rowTopInList - (list.clientHeight - rowRect.height) / 2
        list.scrollTop = Math.max(0, Math.min(list.scrollHeight - list.clientHeight, target))
        return
      }
      if (rowRect.top < listRect.top) {
        list.scrollTop = Math.max(0, rowTopInList - 6)
      } else if (rowRect.bottom > listRect.bottom) {
        list.scrollTop = Math.min(
          list.scrollHeight - list.clientHeight,
          rowTopInList + rowRect.height - list.clientHeight + 6,
        )
      }
      return
    }
    row.scrollIntoView?.({ block: align })
  }, [])

  // 关闭时重置检索词、级联浮窗与定位标记，保证下次打开首帧即为完整列表
  useEffect(() => {
    if (!showModelPicker) {
      clearFlyoutTimer()
      setSubmenuTarget(null)
      setQuery('')
      hasAutoLocatedRef.current = false
      pendingLocateRef.current = false
    }
    return () => clearFlyoutTimer()
  }, [showModelPicker, clearFlyoutTimer])

  // Portal 挂载后立即定位到当前选中模型并居中滚入视口（无跳动闪烁）
  useLayoutEffect(() => {
    if (!showModelPicker || !anchorRect) return
    if (!hasAutoLocatedRef.current) {
      hasAutoLocatedRef.current = true
      if (activeIdx >= 0) {
        setHighlight(activeIdx)
        scrollRowIntoView(activeIdx, 'center')
      } else {
        setHighlight(0)
        if (listRef.current) listRef.current.scrollTop = 0
      }
      searchRef.current?.focus({ preventScroll: true })
      return
    }
    if (pendingLocateRef.current && !query.trim()) {
      pendingLocateRef.current = false
      if (activeIdx >= 0) {
        setHighlight(activeIdx)
        scrollRowIntoView(activeIdx, 'center')
      }
    }
  }, [showModelPicker, anchorRect, activeIdx, query, scrollRowIntoView])

  useEffect(() => {
    if (highlight >= orderedFiltered.length) {
      setHighlight(Math.max(0, orderedFiltered.length - 1))
    }
  }, [orderedFiltered.length, highlight])

  const handleLocateCurrent = useCallback(() => {
    if (query.trim()) {
      pendingLocateRef.current = true
      setQuery('')
    } else if (activeIdx >= 0) {
      setHighlight(activeIdx)
      scrollRowIntoView(activeIdx, 'center')
    }
    searchRef.current?.focus({ preventScroll: true })
  }, [query, activeIdx, scrollRowIntoView])

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlight((h) => {
        const next = Math.min(orderedFiltered.length - 1, h + 1)
        scrollRowIntoView(next, 'nearest')
        return next
      })
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight((h) => {
        const next = Math.max(0, h - 1)
        scrollRowIntoView(next, 'nearest')
        return next
      })
    } else if (e.key === 'ArrowRight') {
      const m = orderedFiltered[highlight]
      if (m) {
        const hasTuning =
          getModelReasoningEffortOptions(m).length >= 2 ||
          getModelContextWindowOptions(m).length >= 2
        if (hasTuning) {
          e.preventDefault()
          clearFlyoutTimer()
          const rowEl = listRef.current?.querySelector<HTMLElement>(`[data-row-idx="${highlight}"]`)
          setSubmenuTarget({ model: m, rowTop: rowEl?.getBoundingClientRect().top ?? 0 })
        }
      }
    } else if (e.key === 'ArrowLeft') {
      if (submenuTarget) {
        e.preventDefault()
        clearFlyoutTimer()
        setSubmenuTarget(null)
      }
    } else if (e.key === 'Enter') {
      const m = orderedFiltered[highlight]
      if (m) { e.preventDefault(); onSelectCustomModel(m) }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      if (submenuTarget) {
        clearFlyoutTimer()
        setSubmenuTarget(null)
      } else {
        onTogglePicker()
      }
    }
  }

  const handleSelectModel = useCallback((m: Model) => {
    onSelectCustomModel(m)
  }, [onSelectCustomModel])

  const handleHoverRow = useCallback((idx: number, m: Model, rowTop: number) => {
    setHighlight(idx)
    if (openFlyoutTimerRef.current !== null) {
      window.clearTimeout(openFlyoutTimerRef.current)
      openFlyoutTimerRef.current = null
    }
    const hasTuning =
      getModelReasoningEffortOptions(m).length >= 2 ||
      getModelContextWindowOptions(m).length >= 2
    if (!hasTuning) {
      scheduleCloseFlyout(120)
      return
    }
    const mProvider = getModelProvider(m)
    const isSameSubmenu = Boolean(
      submenuTarget &&
      submenuTarget.model.id === m.id &&
      getModelProvider(submenuTarget.model) === mProvider,
    )
    if (isSameSubmenu) {
      if (closeFlyoutTimerRef.current !== null) {
        window.clearTimeout(closeFlyoutTimerRef.current)
        closeFlyoutTimerRef.current = null
      }
      return
    }
    // 做法 B：在行主体上停留 ~250ms 再弹出二级浮窗，避免快速上下扫过列表时不断闪现遮挡视线
    openFlyoutTimerRef.current = window.setTimeout(() => {
      openFlyoutTimerRef.current = null
      if (closeFlyoutTimerRef.current !== null) {
        window.clearTimeout(closeFlyoutTimerRef.current)
        closeFlyoutTimerRef.current = null
      }
      setSubmenuTarget({ model: m, rowTop })
    }, 250)
  }, [getModelProvider, scheduleCloseFlyout, submenuTarget])

  const handleOpenSubmenu = useCallback((m: Model, rowTop: number) => {
    clearFlyoutTimer()
    setSubmenuTarget({ model: m, rowTop })
  }, [clearFlyoutTimer])

  const applyTuning = useCallback((targetModel: Model, patch: ModelTuningPatch) => {
    const provider = getModelProvider(targetModel)
    if (patch.reasoningEffort !== undefined) {
      saveModelReasoningEffort(provider, targetModel.id, patch.reasoningEffort)
    }
    if (patch.contextWindow !== undefined) {
      saveModelContextWindow(provider, targetModel.id, patch.contextWindow)
    }
    setTuningRevision((r) => r + 1)
    if (onSelectModelTuning) {
      onSelectModelTuning(targetModel, patch)
      return
    }
    const keepOpen =
      getModelReasoningEffortOptions(targetModel).length >= 2 &&
      getModelContextWindowOptions(targetModel).length >= 2
    if (!isActiveModel(targetModel)) {
      onSelectCustomModel(targetModel)
    } else if (!keepOpen) {
      onTogglePicker()
    }
  }, [getModelProvider, onSelectModelTuning, isActiveModel, onSelectCustomModel, onTogglePicker])

  const trigger = (
    <div className="model-selector-anchor">
      <div
        ref={modelBtnRef}
        className={`model-selector ${showModelPicker ? 'open' : ''}`}
        onClick={onTogglePicker}
        role="button"
        title={[
          currentModelMeta?.name || selectedModel || t('chat.modelPicker.unselected'),
          triggerEffortLabel,
          currentContextLabel,
          currentModelMeta ? currentBrandName : '',
        ].filter(Boolean).join(' · ')}
        aria-expanded={showModelPicker}
        aria-haspopup="listbox"
      >
        <ProviderAvatar provider={currentProviderLike} size={16} badge={false} className="model-current-brand" />
        <span className="model-current-name">
          {currentModelMeta?.name || selectedModel || t('chat.modelPicker.unselected')}
        </span>
        {triggerEffortLabel && (
          <span
            className="model-current-effort"
            title={t('chatx.modelPicker.currentEffortTitle', { effort: triggerEffortLabel })}
          >
            · {triggerEffortLabel}
          </span>
        )}
        {currentContextLabel && (
          <span
            className="model-current-context"
            title={t('chatx.modelPicker.contextWindowTitle', {
              tokens: effectiveTriggerContextTokens?.toLocaleString() || '',
            })}
          >
            {currentContextLabel}
          </span>
        )}
        {currentModelMeta && (
          <span className="model-current-provider" title={t('chatx.modelPicker.providerTitle', { name: currentBrandName })}>
            · {currentBrandName}
          </span>
        )}
        <ChevronDown size={12} />
      </div>
    </div>
  )

  const panel = showModelPicker && anchorRect && (() => {
    const panelWidth = Math.max(336, Math.min(376, anchorRect.width * 1.45))
    const spaceAbove = anchorRect.top
    const spaceBelow = window.innerHeight - anchorRect.bottom
    const placeAbove = spaceAbove > 280 || spaceAbove > spaceBelow
    const left = Math.max(12, Math.min(window.innerWidth - panelWidth - 12, anchorRect.left))
    const style: React.CSSProperties = {
      position: 'fixed',
      left,
      width: panelWidth,
      zIndex: 10000,
      ...(placeAbove
        ? { bottom: window.innerHeight - anchorRect.top + 8 }
        : { top: anchorRect.bottom + 8 }),
    }

    const flyout = submenuTarget ? (() => {
      const flyoutModel = submenuTarget.model
      const fReasoningOpts = getModelReasoningEffortOptions(flyoutModel, undefined, locale)
      const fContextOpts = getModelContextWindowOptions(flyoutModel)
      const showEffortSection = fReasoningOpts.length >= 2
      const showWindowSection = fContextOpts.length >= 2
      if (!showEffortSection && !showWindowSection) return null

      const fProvider = getModelProvider(flyoutModel)
      const fDefaultEffort = getDefaultReasoningEffort(flyoutModel, fReasoningOpts)
      const fActiveModelMatch = isActiveModel(flyoutModel)
      const fSavedEffort =
        fActiveModelMatch && reasoningEffort !== undefined
          ? reasoningEffort
          : loadModelReasoningEffort(fProvider, flyoutModel.id, fReasoningOpts)
      const fSavedWindow =
        fActiveModelMatch && contextWindow !== undefined
          ? contextWindow
          : loadModelContextWindow(fProvider, flyoutModel.id, fContextOpts)

      const flyoutWidth = 224
      const panelLeft = left
      const panelRight = left + panelWidth
      const canPlaceRight = window.innerWidth - panelRight - 12 >= flyoutWidth
      const flyoutLeft = canPlaceRight
        ? panelRight - 1
        : Math.max(12, panelLeft - flyoutWidth + 1)

      const effortRowCount = showEffortSection ? fReasoningOpts.length : 0
      const estimatedHeight =
        44 +
        (effortRowCount > 0 ? 28 + effortRowCount * 32 : 0) +
        (showWindowSection ? 36 + fContextOpts.length * 32 : 0)

      const fallbackTop = placeAbove
        ? Math.max(12, anchorRect.top - estimatedHeight - 8)
        : anchorRect.bottom + 8
      const rawTop = submenuTarget.rowTop > 0 ? submenuTarget.rowTop - 8 : fallbackTop
      const flyoutTop = Math.max(12, Math.min(window.innerHeight - estimatedHeight - 12, rawTop))

      const showDualSections = showEffortSection && showWindowSection

      return (
        <div
          className="lr-model-flyout"
          style={{
            position: 'fixed',
            left: flyoutLeft,
            top: flyoutTop,
            width: flyoutWidth,
            zIndex: 10001,
          }}
          role="menu"
          aria-label={t('chatx.modelPicker.flyoutAria', { name: flyoutModel.name || flyoutModel.id })}
          data-testid="model-tuning-flyout"
          onMouseEnter={clearFlyoutTimer}
          onMouseLeave={() => scheduleCloseFlyout(150)}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              onTogglePicker()
            }
          }}
        >
          <div className={`lr-model-flyout__header ${showDualSections ? 'has-done' : ''}`}>
            <span className="lr-model-flyout__title">
              {flyoutModel.name || flyoutModel.id}
            </span>
            {showDualSections && (
              <button
                type="button"
                className="lr-model-flyout__done-btn"
                onClick={() => onTogglePicker()}
              >
                {t('chatx.modelPicker.done')}
              </button>
            )}
          </div>

          {showEffortSection && (
            <div className="lr-model-flyout__section">
              <div className="lr-model-flyout__section-label">{t('chatx.modelPicker.thoughtStrength')}</div>
              <div className="lr-model-flyout__list">
                {fReasoningOpts.map((opt) => {
                  const isDefaultLevel = fDefaultEffort === opt.value
                  const isChecked = fSavedEffort === 'default'
                    ? isDefaultLevel
                    : fSavedEffort === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isChecked}
                      className={`lr-model-flyout__item ${isChecked ? 'is-active' : ''}`}
                      onClick={() => applyTuning(flyoutModel, {
                        reasoningEffort: isDefaultLevel ? 'default' : opt.value,
                      })}
                    >
                      <span className="lr-model-flyout__item-main">
                        <span className="lr-model-flyout__item-label">{opt.label}</span>
                        <span className="lr-model-flyout__item-code">{opt.value}</span>
                        {isDefaultLevel && (
                          <span className="lr-model-flyout__default-badge">{t('chatx.modelPicker.defaultBadge')}</span>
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
          )}

          {showEffortSection && showWindowSection && (
            <div className="lr-model-flyout__divider" />
          )}

          {showWindowSection && (
            <div className="lr-model-flyout__section">
              <div className="lr-model-flyout__section-label">{t('chatx.modelPicker.contextWindow')}</div>
              <div className="lr-model-flyout__list">
                {fContextOpts.map((wopt) => {
                  const isChecked = fSavedWindow === null
                    ? wopt.isDefault
                    : fSavedWindow === wopt.value
                  return (
                    <button
                      key={wopt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isChecked}
                      className={`lr-model-flyout__item ${isChecked ? 'is-active' : ''}`}
                      onClick={() => applyTuning(flyoutModel, {
                        contextWindow: wopt.isDefault ? null : wopt.value,
                      })}
                    >
                      <span className="lr-model-flyout__item-main">
                        <span className="lr-model-flyout__item-label">{wopt.label}</span>
                        {wopt.isDefault && (
                          <span className="lr-model-flyout__default-badge">{t('chatx.modelPicker.defaultBadge')}</span>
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
          )}
        </div>
      )
    })() : null

    return createPortal(
      <div
        ref={pickerPanelRef}
        className="lr-model-picker-portal"
        onMouseLeave={() => scheduleCloseFlyout(150)}
      >
        <div
          ref={panelBoxRef}
          className={`lr-model-panel ${placeAbove ? 'place-above' : 'place-below'}`}
          style={style}
          onMouseEnter={clearFlyoutTimer}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={onKeyDown}
          role="listbox"
          tabIndex={-1}
        >
        <div className="lr-model-panel__search">
          <Search size={14} />
          <input
            ref={searchRef}
            type="text"
            placeholder={t('chat.modelPicker.searchPlaceholder')}
            value={query}
            onChange={(e) => {
              const next = e.target.value
              setQuery(next)
              if (next.trim()) {
                setHighlight(0)
                if (listRef.current) listRef.current.scrollTop = 0
              } else {
                pendingLocateRef.current = true
              }
            }}
            onKeyDown={onKeyDown}
          />
          {query && (
            <button
              type="button"
              className="lr-model-panel__search-action"
              onClick={() => {
                pendingLocateRef.current = true
                setQuery('')
                searchRef.current?.focus({ preventScroll: true })
              }}
              title={t('chatx.modelPicker.clearSearch')}
              aria-label={t('chatx.modelPicker.clearSearch')}
            >
              <X size={13} />
            </button>
          )}
          {hasActiveInCatalog && (
            <button
              type="button"
              className="lr-model-panel__search-action"
              onClick={handleLocateCurrent}
              title={t('chatx.modelPicker.locateCurrent')}
              aria-label={t('chatx.modelPicker.locateCurrent')}
            >
              <LocateFixed size={13} />
            </button>
          )}
        </div>

        <div
          className="lr-model-panel__list"
          ref={listRef}
          onMouseLeave={() => {
            if (openFlyoutTimerRef.current !== null) {
              window.clearTimeout(openFlyoutTimerRef.current)
              openFlyoutTimerRef.current = null
            }
          }}
        >
          {orderedFiltered.length === 0 && (
            <div className="lr-model-panel__empty">
              {customModels.length === 0
                ? (loadingModels
                  ? t('chatx.modelPicker.loadingModels')
                  : t('chatx.modelPicker.noConfiguredModels'))
                : t('chatx.modelPicker.noMatchingModels')}
            </div>
          )}

          {customGrouped.map((group) => (
            <div key={`g-${group.provider}`} className="lr-model-panel__group-wrap">
              <div className="lr-model-panel__group">
                <ProviderAvatar provider={modelToProviderLike(group.items[0])} size={16} badge={false} />
                <HighlightedText
                  text={group.providerName || getBrandName(group.provider)}
                  query={query}
                />
                <span className="lr-model-panel__group-count">{group.items.length}</span>
              </div>
              {group.items.map((m) => {
                const idx = rowIndexByModel.get(m) ?? 0
                const isActive = isActiveModel(m)
                const mProvider = getModelProvider(m)
                const mReasoningOpts = getModelReasoningEffortOptions(m)
                const mContextOpts = getModelContextWindowOptions(m)
                const rowEffort =
                  isActive && reasoningEffort !== undefined
                    ? reasoningEffort
                    : loadModelReasoningEffort(mProvider, m.id, mReasoningOpts)
                const rowWindow =
                  isActive && contextWindow !== undefined
                    ? contextWindow
                    : loadModelContextWindow(mProvider, m.id, mContextOpts)
                const isSubmenuOpen = Boolean(
                  submenuTarget &&
                  submenuTarget.model.id === m.id &&
                  getModelProvider(submenuTarget.model) === mProvider,
                )
                return (
                  <div key={`c-${m.id}-${mProvider}`} data-row-idx={idx}>
                    <ModelRow
                      model={m}
                      idx={idx}
                      isActive={isActive}
                      isHighlighted={idx === highlight}
                      isSubmenuOpen={isSubmenuOpen}
                      highlightQuery={query}
                      savedEffort={rowEffort}
                      savedWindow={rowWindow}
                      onSelect={handleSelectModel}
                      onHoverRow={handleHoverRow}
                      onOpenSubmenu={handleOpenSubmenu}
                    />
                  </div>
                )
              })}
            </div>
          ))}
        </div>

        <div className="lr-model-panel__footer">
          <button
            type="button"
            className="lr-model-panel__add"
            onClick={onOpenModelSettings}
            title={t('chat.modelPicker.manageModels')}
          >
            <Settings2 size={14} />
            <span>{t('chat.modelPicker.manageModels')}</span>
          </button>
        </div>
        </div>
        {flyout}
      </div>,
      document.body,
    )
  })()

  return <>{trigger}{panel}</>
}
