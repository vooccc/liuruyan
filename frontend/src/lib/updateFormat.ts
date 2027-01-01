import type { DownloadRoute } from '../hooks/useAutoUpdater'
import { t, type Locale } from '../i18n'

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return idx === 0 ? `${Math.round(val)} ${units[idx]}` : `${val.toFixed(idx >= 2 ? 1 : 0)} ${units[idx]}`
}

export function formatSpeed(bps: number | null | undefined): string {
  if (!bps || bps <= 0) return ''
  return `${formatBytes(bps)}/s`
}

export function formatEta(seconds: number | null | undefined, locale?: Locale): string {
  if (seconds === null || seconds === undefined || seconds < 0) return ''
  if (seconds < 1) return t('update.format.etaSoon', undefined, locale)
  if (seconds < 60) return t('update.format.etaSeconds', { seconds: Math.ceil(seconds) }, locale)
  const mins = Math.floor(seconds / 60)
  const secs = Math.ceil(seconds % 60)
  return secs > 0
    ? t('update.format.etaMinSec', { mins, secs }, locale)
    : t('update.format.etaMins', { mins }, locale)
}

export function formatReleaseDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function formatRelativeCheckedAt(ts: number | null, locale?: Locale): string {
  if (!ts) return t('update.format.neverChecked', undefined, locale)
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 15) return t('common.time.justNow', undefined, locale)
  if (diffSec < 60) return t('update.format.secondsAgo', { seconds: diffSec }, locale)
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t('update.format.minutesAgo', { minutes: diffMin }, locale)
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return t('update.format.hoursAgo', { hours: diffHour }, locale)
  return t('update.format.daysAgo', { days: Math.floor(diffHour / 24) }, locale)
}

export function formatRouteLabel(route: DownloadRoute, locale?: Locale): string {
  switch (route) {
    case 'proxy':
      return t('update.format.routeProxy', undefined, locale)
    case 'direct':
      return t('update.format.routeDirect', undefined, locale)
    case 'mirror':
      return t('update.format.routeMirror', undefined, locale)
    case 'cache':
      return t('update.format.routeCache', undefined, locale)
    default:
      return ''
  }
}

export function formatPlatformLabel(platform: string, locale?: Locale): string {
  switch (platform) {
    case 'windows':
      return 'Windows x64'
    case 'macos':
      return 'macOS'
    case 'linux':
      return 'Linux'
    default:
      return t('update.format.webPreview', undefined, locale)
  }
}
