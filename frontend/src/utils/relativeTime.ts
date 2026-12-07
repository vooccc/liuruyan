/**
 * 侧边栏会话相对时间格式化（如：刚刚 / 9分钟 / 2小时 / 3天 / 2个月 / 1年）
 */
export function formatSessionRelativeTime(iso?: string | null, nowMs: number = Date.now()): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''

  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) return '刚刚'

  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}分钟`

  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}小时`

  const diffDay = Math.floor(diffHour / 24)
  if (diffDay < 30) return `${diffDay}天`

  const diffMonth = Math.floor(diffDay / 30)
  if (diffMonth < 12) return `${diffMonth}个月`

  const diffYear = Math.floor(diffDay / 365)
  return `${Math.max(1, diffYear)}年`
}

/** 供 tooltip 展示的完整本地时间 */
export function formatSessionFullTime(iso?: string | null): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  try {
    return new Date(ts).toLocaleString('zh-CN', {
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
