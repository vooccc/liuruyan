import { getCurrentLocale, t, type Locale } from '../i18n'

/**
 * 侧边栏会话相对时间格式化（如：刚刚 / 9分钟 / 2小时 / 3天 / 2个月 / 1年；英文：Just now / 9m / 2h / 3d / 2mo / 1y）
 */
export function formatSessionRelativeTime(
  iso?: string | null,
  nowMs: number = Date.now(),
  locale?: Locale,
): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''

  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) return t('common.time.justNow', undefined, locale)

  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t('common.time.minutes', { count: diffMin }, locale)

  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return t('common.time.hours', { count: diffHour }, locale)

  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return t('common.time.days', { count: diffDay }, locale)

  const diffMonth = Math.floor(diffDay / 30)
  if (diffMonth < 12) return t('common.time.months', { count: diffMonth }, locale)

  const diffYear = Math.floor(diffDay / 365)
  return t('common.time.years', { count: Math.max(1, diffYear) }, locale)
}

/** 供 tooltip 展示的完整本地时间 */
export function formatSessionFullTime(iso?: string | null, locale?: Locale): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const activeLocale = locale ?? getCurrentLocale()
  try {
    return new Date(ts).toLocaleString(activeLocale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}
