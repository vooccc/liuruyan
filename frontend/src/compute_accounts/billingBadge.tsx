import type { ModelCatalogItem } from './types'
import { t as tGlobal } from '../i18n'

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
    const tip = orig && orig > 0 ? tGlobal('compute.billing.limitedFreeWithOrig', { orig: formatBillingRate(orig) }) : tGlobal('compute.billing.limitedFreeZero')
    return (
      <span className="ca-tier-tag tag-pro" title={tip}>
        {tGlobal('compute.billing.limitedFreeBadge')}
      </span>
    )
  }
  if (rate === null) return null
  const rateText = tGlobal('compute.billing.rate', { rate: formatBillingRate(rate) })
  const cls = rate <= 0.3 ? 'tag-med' : rate >= 1 ? 'tag-claude' : 'tag-high'
  const noteSuffix = m.billing_status_note ? ` · ${m.billing_status_note}` : ''
  const tip =
    orig && orig !== rate
      ? `${tGlobal('compute.billing.origRateTip', { orig: formatBillingRate(orig) })}${noteSuffix}`
      : `${tGlobal('compute.billing.costRateTip', { rateText })}${noteSuffix}`
  return (
    <>
      {status === 'discount' && (
        <span className="ca-tier-tag tag-pro" title={tip}>
          {tGlobal('compute.billing.discountBadge')}
        </span>
      )}
      <span className={`ca-tier-tag ${cls}`} title={tip}>
        {rateText}
      </span>
    </>
  )
}
