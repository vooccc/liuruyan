import type { DownloadRoute } from '../hooks/useAutoUpdater'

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

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || seconds < 0) return ''
  if (seconds < 1) return '即将完成'
  if (seconds < 60) return `约 ${Math.ceil(seconds)} 秒`
  const mins = Math.floor(seconds / 60)
  const secs = Math.ceil(seconds % 60)
  return secs > 0 ? `约 ${mins} 分 ${secs} 秒` : `约 ${mins} 分钟`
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

export function formatRelativeCheckedAt(ts: number | null): string {
  if (!ts) return '尚未检测'
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 15) return '刚刚'
  if (diffSec < 60) return `${diffSec} 秒前`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  return `${Math.floor(diffHour / 24)} 天前`
}

export function formatRouteLabel(route: DownloadRoute): string {
  switch (route) {
    case 'proxy':
      return '代理加速通道'
    case 'direct':
      return 'GitHub 官方直连'
    case 'mirror':
      return '校验镜像加速'
    case 'cache':
      return '本地已校验缓存'
    default:
      return ''
  }
}

export function formatPlatformLabel(platform: string): string {
  switch (platform) {
    case 'windows':
      return 'Windows x64'
    case 'macos':
      return 'macOS'
    case 'linux':
      return 'Linux'
    default:
      return 'Web 预览模式'
  }
}
