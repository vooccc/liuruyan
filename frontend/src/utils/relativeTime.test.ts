import { describe, expect, it } from 'vitest'
import { formatSessionRelativeTime } from './relativeTime'

describe('formatSessionRelativeTime', () => {
  const now = Date.parse('2026-12-07T20:30:00+08:00')

  it('formats seconds, minutes, hours, days, months, and years concisely', () => {
    expect(formatSessionRelativeTime('2026-12-07T20:29:45+08:00', now)).toBe('刚刚')
    expect(formatSessionRelativeTime('2026-12-07T20:30:10+08:00', now)).toBe('刚刚')
    expect(formatSessionRelativeTime('2026-12-07T20:21:00+08:00', now)).toBe('9分钟')
    expect(formatSessionRelativeTime('2026-12-07T18:10:00+08:00', now)).toBe('2小时')
    expect(formatSessionRelativeTime('2026-12-04T20:30:00+08:00', now)).toBe('3天')
    expect(formatSessionRelativeTime('2026-09-07T20:30:00+08:00', now)).toBe('3个月')
    expect(formatSessionRelativeTime('2025-10-01T00:00:00+08:00', now)).toBe('1年')
  })

  it('returns empty string for invalid or missing timestamps', () => {
    expect(formatSessionRelativeTime('', now)).toBe('')
    expect(formatSessionRelativeTime(undefined, now)).toBe('')
    expect(formatSessionRelativeTime('not-a-date', now)).toBe('')
  })
})
