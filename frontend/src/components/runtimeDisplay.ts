import type { ContentSegment } from '../api/chat'
import { t, type Locale } from '../i18n'

export function hasDetailedRuntimeChain(segments: ContentSegment[]) {
  return segments.some((segment) => segment.type !== 'text')
}

export function getRuntimeChainSummary(segments: ContentSegment[], locale?: Locale) {
  const thinkingCount = segments.filter((segment) => segment.type === 'thinking').length
  const toolCount = segments.filter((segment) => segment.type === 'tool_call').length
  const noticeCount = segments.filter((segment) => segment.type === 'system_notice').length
  const parts: string[] = []

  if (thinkingCount > 0) parts.push(t('chatx.runtime.summaryThinking', { count: thinkingCount }, locale))
  if (toolCount > 0) parts.push(t('chatx.runtime.summaryTools', { count: toolCount }, locale))
  if (noticeCount > 0) parts.push(t('chatx.runtime.summaryNotices', { count: noticeCount }, locale))

  return parts.join(' · ')
}
