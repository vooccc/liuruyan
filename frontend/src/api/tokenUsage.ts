/**
 * 每日 Token 用量统计 API 封装。
 *
 * 对应后端：
 *   - GET /stats/token_usage?range=today|7d|14d|30d|all
 *   - GET /stats/token_usage/today
 */

import { API_BASE } from './base'

export type TokenUsageRange = 'today' | '7d' | '14d' | '30d' | 'all'

export interface TokenUsageBucket {
  call_count: number
  input_tokens: number
  output_tokens: number
  cache_read: number
  cache_create: number
  total_tokens: number
  hit_ratio: number
  estimated_savings_tokens: number
}

export interface DailyTokenUsagePoint extends TokenUsageBucket {
  date: string // YYYY-MM-DD (local timezone)
}

export interface HourlyTokenUsagePoint {
  hour: number // 0..23
  label: string // "00:00".."23:00"
  call_count: number
  input_tokens: number
  output_tokens: number
  cache_read: number
  cache_create: number
  total_tokens: number
}

export interface ModelTokenUsageItem extends TokenUsageBucket {
  model: string
}

export interface AgentTokenUsageItem extends TokenUsageBucket {
  agent_id: string
}

export interface TodayTokenUsageSummary extends TokenUsageBucket {
  date: string
  ledger_seq?: number
  active_sessions: number
  active_session_ids?: string[]
  top_models: ModelTokenUsageItem[]
  top_agents: AgentTokenUsageItem[]
  updated_at: number
}

export interface TokenUsageStatsResponse {
  range: TokenUsageRange
  generated_at: number
  today: TokenUsageBucket & {
    date: string
    ledger_seq?: number
    active_sessions: number
    active_session_ids?: string[]
    by_model: ModelTokenUsageItem[]
    by_agent: AgentTokenUsageItem[]
  }
  yesterday: TokenUsageBucket & {
    date: string
  }
  range_totals: TokenUsageBucket & {
    active_days: number
    active_sessions: number
    avg_daily_tokens: number
  }
  daily: DailyTokenUsagePoint[]
  hourly_today: HourlyTokenUsagePoint[]
  by_model: ModelTokenUsageItem[]
  by_agent: AgentTokenUsageItem[]
}

export interface DailyTokenDeltaEvent {
  date: string
  seq?: number
  record_id?: string
  input_tokens: number
  output_tokens: number
  cache_read: number
  cache_create: number
  total_tokens: number
  model?: string
  agent_id?: string
  session_id?: string
  interrupted?: boolean
}

export async function fetchTokenUsageStats(
  range: TokenUsageRange = '14d',
): Promise<TokenUsageStatsResponse> {
  const params = new URLSearchParams({ range })
  const resp = await fetch(`${API_BASE}/stats/token_usage?${params.toString()}`)
  if (!resp.ok) {
    throw new Error(`获取 Token 用量统计失败 (${resp.status})`)
  }
  return (await resp.json()) as TokenUsageStatsResponse
}

export async function fetchTodayTokenUsage(): Promise<TodayTokenUsageSummary> {
  const resp = await fetch(`${API_BASE}/stats/token_usage/today`)
  if (!resp.ok) {
    throw new Error(`获取今日 Token 用量失败 (${resp.status})`)
  }
  return (await resp.json()) as TodayTokenUsageSummary
}

const TOKEN_UNITS = ['', 'K', 'M', 'B', 'T'] as const

export function formatTokenCount(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '0'
  const rounded = Math.round(n)
  if (rounded < 1_000) return String(rounded)

  let unitIdx = 0
  let scaled = rounded
  while (scaled >= 1_000 && unitIdx < TOKEN_UNITS.length - 1) {
    scaled /= 1_000
    unitIdx += 1
  }

  // 统一三位有效数字：先四舍五入，若触发 9.995→10.0 / 99.95→100 / 999.5→1000 进位则重算精度或升档单位
  while (true) {
    const decimals = scaled < 10 ? 2 : scaled < 100 ? 1 : 0
    const factor = 10 ** decimals
    const fixedVal = Math.round(scaled * factor) / factor

    if (fixedVal >= 1_000 && unitIdx < TOKEN_UNITS.length - 1) {
      scaled = fixedVal / 1_000
      unitIdx += 1
      continue
    }
    if (decimals === 2 && fixedVal >= 10) {
      scaled = fixedVal
      continue
    }
    if (decimals === 1 && fixedVal >= 100) {
      scaled = fixedVal
      continue
    }
    return `${fixedVal.toFixed(decimals)}${TOKEN_UNITS[unitIdx]}`
  }
}

export function formatTokenExact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '0'
  return Math.round(n).toLocaleString()
}
