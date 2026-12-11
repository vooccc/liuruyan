import type { ModelCatalogItem } from './types'

export function formatBillingRate(rate: number): string {
  return Number.isInteger(rate) ? String(rate) : String(Number(rate.toFixed(2)))
}

export function renderBillingBadge(m: ModelCatalogItem) {
  const rate = typeof m.multiplier === 'number' && Number.isFinite(m.multiplier) ? m.multiplier : null
  const orig =
    typeof m.original_multiplier === 'number' && Number.isFinite(m.original_multiplier)
      ? m.original_multiplier
      : null
  const status = m.billing_status
  if (status === 'limited_free' || rate === 0) {
    const tip = orig && orig > 0 ? `限时免费（原价 ${formatBillingRate(orig)} 倍）` : '限时免费（0 倍消耗）'
    return (
      <span className="ca-tier-tag tag-pro" title={tip}>
        限免中
      </span>
    )
  }
  if (rate === null) return null
  const rateText = `${formatBillingRate(rate)} 倍`
  const cls = rate <= 0.3 ? 'tag-med' : rate >= 1 ? 'tag-claude' : 'tag-high'
  const tip =
    orig && orig !== rate
      ? `原价 ${formatBillingRate(orig)} 倍${m.billing_status_note ? ` · ${m.billing_status_note}` : ''}`
      : `积分消耗倍率 ${rateText}${m.billing_status_note ? ` · ${m.billing_status_note}` : ''}`
  return (
    <>
      {status === 'discount' && (
        <span className="ca-tier-tag tag-pro" title={tip}>
          限时折扣
        </span>
      )}
      <span className={`ca-tier-tag ${cls}`} title={tip}>
        {rateText}
      </span>
    </>
  )
}
