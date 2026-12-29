import { describe, expect, it } from 'vitest'
import { inferModelQuotaPool, resolveRoleQuota } from './AcpSettings'

const ASYMMETRIC_BUCKETS = [
  { id: 'gemini_5h', group: 'Gemini', window: '5h', label: '5h 限额', remaining_percent: 95 },
  { id: 'gemini_week', group: 'Gemini', window: 'week', label: '周限额', remaining_percent: 90 },
  { id: '3p_5h', group: 'Claude/GPT', window: '5h', label: '5h 限额', remaining_percent: 5 },
  { id: '3p_week', group: 'Claude/GPT', window: 'week', label: '周限额', remaining_percent: 70 },
]

describe('AcpSettings quota attribution', () => {
  it('maps Gemini and Claude/GPT models strictly without guessing', () => {
    expect(inferModelQuotaPool('gemini-pro-orchestrator-neon')).toBe('Gemini')
    expect(inferModelQuotaPool('gemini-4-neon')).toBe('Gemini')
    expect(inferModelQuotaPool('claude-sonnet-4-6')).toBe('Claude/GPT')
    expect(inferModelQuotaPool('gpt-6.3-astra')).toBe('Claude/GPT')
    expect(inferModelQuotaPool('o3-mini')).toBe('Claude/GPT')
    expect(inferModelQuotaPool('')).toBeNull()
    expect(inferModelQuotaPool(null)).toBeNull()
    expect(inferModelQuotaPool('custom-unknown-model')).toBeNull()
  })

  it('uses only Gemini pool for Gemini role even when Claude/GPT is nearly exhausted', () => {
    const res = resolveRoleQuota(ASYMMETRIC_BUCKETS, 'gemini-pro')
    expect(res).not.toBeNull()
    expect(res?.poolTitle).toBe('Gemini')
    expect(res?.bucket.remaining_percent).toBe(90)
    expect(res?.poolBuckets).toHaveLength(2)
  })

  it('uses only Claude/GPT pool for Claude or GPT role', () => {
    const res = resolveRoleQuota(ASYMMETRIC_BUCKETS, 'claude-opus-4-6')
    expect(res).not.toBeNull()
    expect(res?.poolTitle).toBe('Claude & GPT')
    expect(res?.bucket.remaining_percent).toBe(5)
  })

  it('returns null instead of guessing when multi-pool account has unknown/default model', () => {
    expect(resolveRoleQuota(ASYMMETRIC_BUCKETS, null)).toBeNull()
    expect(resolveRoleQuota(ASYMMETRIC_BUCKETS, 'custom-cli-model')).toBeNull()
  })

  it('resolves single-pool account directly regardless of model id', () => {
    const codexBuckets = [
      { id: '5h', window: '5h', label: '5h 限额', remaining_percent: 54 },
      { id: 'week', window: 'week', label: '周限额', remaining_percent: 83 },
    ]
    const res = resolveRoleQuota(codexBuckets, null)
    expect(res).not.toBeNull()
    expect(res?.bucket.remaining_percent).toBe(54)
    expect(res?.poolBuckets).toHaveLength(2)
  })
})
