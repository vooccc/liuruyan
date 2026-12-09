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
import { Check, ChevronDown, LocateFixed, Search, Settings2, X } from 'lucide-react'
import type { Model } from '../api/chat'
import { CHAT_UI_TEXT } from './chatUiText'
import { getBrandName } from './BrandIcon'
import { ProviderAvatar, type ProviderLike } from './ProviderAvatar'
import {
  resolveCapabilities, CAPABILITY_COLORS, CAPABILITY_LABELS, type Capability,
} from '../utils/inferModelCapabilities'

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

function getBillingBadge(m: Model): { label: string; promoTag?: string; tone: 'free' | 'low' | 'mid' | 'high'; title: string } | null {
  const rate = typeof m.multiplier === 'number' && Number.isFinite(m.multiplier) ? m.multiplier : null
  const orig = typeof m.original_multiplier === 'number' && Number.isFinite(m.original_multiplier) ? m.original_multiplier : null
  const status = m.billing_status || null
  if (status === 'limited_free' || rate === 0) {
    const origPart = orig !== null && orig > 0 ? `（原价 ${formatRateNum(orig)} 倍）` : ''
    const notePart = m.billing_status_note ? ` · ${m.billing_status_note}` : ''
    return {
      label: '限免中',
      tone: 'free',
      title: `当前限时免费（0 倍消耗）${origPart}${notePart}`,
    }
  }
  if (rate === null) return null
  const rateText = `${formatRateNum(rate)} 倍`
  const promoTag = status === 'discount' ? '限时折扣' : undefined
  const tone: 'low' | 'mid' | 'high' = rate <= 0.3 ? 'low' : rate < 1 ? 'mid' : 'high'
  const origPart = orig !== null && orig !== rate ? `（原价 ${formatRateNum(orig)} 倍）` : ''
  const notePart = m.billing_status_note ? ` · ${m.billing_status_note}` : ''
  return {
    label: rateText,
    promoTag,
    tone,
    title: `积分消耗倍率：${rateText}${origPart}${notePart}`,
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

interface ChatModelPickerProps {
  currentModelMeta: Model | null
  customModels: Model[]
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
}

/* ----------------------------------------------------------------------------
 *  单行
 * ------------------------------------------------------------------------- */

interface ItemProps {
  model: Model
  idx: number
  isActive: boolean
  isHighlighted: boolean
  highlightQuery: string
  onSelect: (model: Model) => void
  onMouseEnter?: (idx: number) => void
}

const ModelRow = memo(function ModelRow({
  model, idx, isActive, isHighlighted, highlightQuery, onSelect, onMouseEnter,
}: ItemProps) {
  const providerId = model.provider || ''
  const providerLabel = model.provider_name || getBrandName(providerId)
  const caps = useMemo<Capability[]>(() => resolveCapabilities(model), [model.id, model.tags])
  const free = useMemo(() => isFreeModel(model), [model])
  const billing = useMemo(() => getBillingBadge(model), [model])
  const contextLabel = formatContextLength(model.context_length)
  const hasTagsRow = free || caps.length > 0

  const handleSelect = useCallback(() => {
    onSelect(model)
  }, [model, onSelect])

  const handleMouseEnter = useCallback(() => {
    onMouseEnter?.(idx)
  }, [idx, onMouseEnter])

  const rowTitle = [
    model.name && model.name !== model.id ? `${model.name} (${model.id})` : model.id,
    providerLabel,
    contextLabel ? `${model.context_length?.toLocaleString()} tokens` : null,
  ].filter(Boolean).join(' · ')

  return (
    <button
      type="button"
      role="option"
      aria-selected={isActive}
      className={
        'lr-model-row' +
        (isActive ? ' active' : '') +
        (isHighlighted ? ' highlighted' : '')
      }
      title={rowTitle}
      onMouseEnter={handleMouseEnter}
      onClick={handleSelect}
    >
      <div className="lr-model-row__main">
        <div className="lr-model-row__top">
          <HighlightedText
            text={model.name || model.id}
            query={highlightQuery}
            className="lr-model-row__name"
          />
          <span className="lr-model-row__meta">
            {billing?.promoTag && (
              <span className="lr-model-row__billing tone-discount" title={billing.title}>
                {billing.promoTag}
              </span>
            )}
            {billing && (
              <span className={`lr-model-row__billing tone-${billing.tone}`} title={billing.title}>
                {billing.label}
              </span>
            )}
            {contextLabel && (
              <span
                className="lr-model-row__ctx"
                title={`上下文窗口：${model.context_length?.toLocaleString()} tokens${model.context_length_source === 'inferred' ? '（自动识别）' : ''}`}
              >
                {contextLabel}
              </span>
            )}
            <span className="lr-model-row__check-slot">
              {isActive && <Check size={14} className="lr-model-row__check" />}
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
    </button>
  )
})

/* ----------------------------------------------------------------------------
 *  主组件
 * ------------------------------------------------------------------------- */

export default function ChatModelPicker(props: ChatModelPickerProps) {
  const {
    currentModelMeta, customModels, selectedModel, selectedProvider,
    showModelPicker, modelBtnRef, pickerPanelRef,
    getModelProvider, onTogglePicker, onSelectCustomModel, onOpenModelSettings,
  } = props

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
  const currentContextLabel = formatContextLength(currentModelMeta?.context_length)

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

  // 关闭时重置检索词与定位标记，保证下次打开首帧即为完整列表
  useEffect(() => {
    if (!showModelPicker) {
      setQuery('')
      hasAutoLocatedRef.current = false
      pendingLocateRef.current = false
    }
  }, [showModelPicker])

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
    } else if (e.key === 'Enter') {
      const m = orderedFiltered[highlight]
      if (m) { e.preventDefault(); onSelectCustomModel(m) }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onTogglePicker()
    }
  }

  const handleSelectModel = useCallback((m: Model) => {
    onSelectCustomModel(m)
  }, [onSelectCustomModel])

  const handleMouseEnterRow = useCallback((idx: number) => {
    setHighlight(idx)
  }, [])

  const trigger = (
    <div className="model-selector-anchor">
      <div
        ref={modelBtnRef}
        className={`model-selector ${showModelPicker ? 'open' : ''}`}
        onClick={onTogglePicker}
        role="button"
        aria-expanded={showModelPicker}
        aria-haspopup="listbox"
      >
        <ProviderAvatar provider={currentProviderLike} size={16} badge={false} className="model-current-brand" />
        <span className="model-current-name">
          {currentModelMeta?.name || selectedModel || CHAT_UI_TEXT.defaultModelName}
        </span>
        {currentContextLabel && (
          <span
            className="model-current-context"
            title={`上下文窗口：${currentModelMeta?.context_length?.toLocaleString()} tokens`}
          >
            {currentContextLabel}
          </span>
        )}
        {currentModelMeta && (
          <span className="model-current-provider" title={`Provider: ${currentBrandName}`}>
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

    return createPortal(
      <div
        ref={pickerPanelRef}
        className={`lr-model-panel ${placeAbove ? 'place-above' : 'place-below'}`}
        style={style}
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
            placeholder="搜索模型或服务商（空格分词）..."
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
              title="清空搜索"
              aria-label="清空搜索"
            >
              <X size={13} />
            </button>
          )}
          {hasActiveInCatalog && (
            <button
              type="button"
              className="lr-model-panel__search-action"
              onClick={handleLocateCurrent}
              title="定位到当前选中模型"
              aria-label="定位到当前选中模型"
            >
              <LocateFixed size={13} />
            </button>
          )}
        </div>

        <div className="lr-model-panel__list" ref={listRef}>
          {orderedFiltered.length === 0 && (
            <div className="lr-model-panel__empty">
              {customModels.length === 0
                ? '尚未配置任何模型，点下方进入模型设置开始添加'
                : '没有匹配的模型'}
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
                return (
                  <div key={`c-${m.id}-${getModelProvider(m)}`} data-row-idx={idx}>
                    <ModelRow
                      model={m}
                      idx={idx}
                      isActive={isActive}
                      isHighlighted={idx === highlight}
                      highlightQuery={query}
                      onSelect={handleSelectModel}
                      onMouseEnter={handleMouseEnterRow}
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
            title="去模型设置页添加 / 编辑 / 删除模型"
          >
            <Settings2 size={14} />
            <span>管理模型…</span>
          </button>
        </div>
      </div>,
      document.body,
    )
  })()

  return <>{trigger}{panel}</>
}
