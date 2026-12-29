/**
 * 设置 → ACP 原生智能体工作区（双 Tab + 左右分栏工作台）。
 *
 * 定位（与「算力账号」彻底隔离）：
 * - 直接以官方 Agent Client Protocol (ACP) 驱动本机官方 CLI：
 *   Antigravity (`agy acp`) / Claude Code / Codex / Gemini CLI / 自定义 CLI。
 * - 复用官方登录态与自带工具链，不抽取 OAuth 凭据、不篡改官方系统提示词、零风控。
 * - Tab 1「工作角色」：极简两行顶栏（Tab + 筛选合并健康点）+ 无冗余双列/三列自适应角色卡，
 *   按角色实际使用模型精准归属对应额度池，点击绑定账号直达并高亮定位。
 * - Tab 2「引擎与账号」：容器自适应左右分栏（窄屏自动切为顶部横滑引擎条），消除留白黑洞与套娃嵌套。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Info,
  Loader2,
  LogIn,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react'
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color'
import GeminiColor from '@lobehub/icons/es/Gemini/components/Color'
import {
  createAcpAccount,
  deleteAcpAccount,
  deleteAcpRole,
  deleteCustomAcpEngine,
  getAcpEngineBadgeMeta,
  getAcpOverview,
  launchAcpAccountLogin,
  launchAcpEngineLogin,
  probeAcpAccount,
  probeAcpEngine,
  probeAllAcpEngines,
  type AcpAccountRow,
  type AcpEngineRow,
  type AcpEngineStatus,
  type AcpInstructionPreset,
  type AcpRoleRecord,
} from '../../api/acp'
import AcpEngineIcon, { LEGACY_ACP_EMOJI_AVATARS, parseAcpAvatarEngine } from '../AcpEngineIcon'
import { invalidateAcpOptionsCache } from '../AcpRoleModelPicker'
import { openExternal } from '../../lib/externalLinks'
import AcpRoleEditorModal from './AcpRoleEditorModal'
import AcpCustomEngineModal from './AcpCustomEngineModal'
import './AcpSettings.css'

const PERM_BADGE_LABELS: Record<string, string> = {
  readonly: '仅只读',
  confirm: '变更前确认',
  auto: '自动执行',
}

type QuotaBucket = NonNullable<AcpEngineStatus['quota_buckets']>[number]
type AcpTab = 'roles' | 'engines'

interface RoleQuotaDisplay {
  bucket: QuotaBucket
  poolTitle: string | null
  poolBuckets: QuotaBucket[]
}

function formatResetCountdown(resetTime?: string, percent?: number): string {
  if (!resetTime) {
    return percent !== undefined && percent >= 100 ? '满额可用' : ''
  }
  const ts = Date.parse(resetTime)
  if (!Number.isFinite(ts)) return ''
  const diffMs = ts - Date.now()
  if (diffMs <= 0) return '即将重置'
  const totalMins = Math.floor(diffMs / 60000)
  const days = Math.floor(totalMins / (60 * 24))
  const hours = Math.floor((totalMins % (60 * 24)) / 60)
  const mins = totalMins % 60
  if (days >= 1) {
    return hours > 0 ? `${days}天 ${hours}h 后重置` : `${days}天 后重置`
  }
  if (hours >= 1) {
    return mins > 0 ? `${hours}h ${mins}m 后重置` : `${hours}h 后重置`
  }
  return `${Math.max(1, mins)}m 后重置`
}

function inferQuotaGroupKey(b: QuotaBucket): string {
  if (b.group) return b.group
  const blob = `${b.id} ${b.label}`.toLowerCase()
  if (blob.includes('gemini')) return 'Gemini'
  if (blob.includes('3p') || blob.includes('claude') || blob.includes('gpt')) return 'Claude/GPT'
  return '额度'
}

function formatQuotaGroupTitle(groupKey: string): string {
  if (groupKey === 'Claude/GPT') return 'Claude & GPT'
  return groupKey
}

function formatQuotaWindowName(b: QuotaBucket): string {
  const win = (b.window || b.id || '').toLowerCase()
  if (win.includes('5h') || win === 'pt5h') return '5h 限额'
  if (win.includes('week') || win === 'p7d') return '周限额'
  return b.label
}

function formatThoughtLabel(level?: string | null): string {
  if (!level) return ''
  const low = level.trim().toLowerCase()
  const known: Record<string, string> = {
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    off: 'Off',
  }
  return known[low] || level
}

/**
 * 严格按模型 ID 归属到对应配额池；无法明确判断时返回 null（绝不猜测）。
 */
export function inferModelQuotaPool(modelId?: string | null): 'Gemini' | 'Claude/GPT' | null {
  const m = (modelId || '').trim().toLowerCase()
  if (!m) return null
  if (m.includes('gemini')) return 'Gemini'
  if (
    m.includes('claude')
    || m.includes('gpt')
    || m.includes('openai')
    || m.includes('sonnet')
    || m.includes('opus')
    || m.includes('haiku')
    || /\bo[134](?:[-_]|$)/.test(m)
  ) {
    return 'Claude/GPT'
  }
  return null
}

function pickConstrainingBucket(poolBuckets: QuotaBucket[]): QuotaBucket {
  let best = poolBuckets[0]
  for (const b of poolBuckets) {
    if (b.remaining_percent < best.remaining_percent) {
      best = b
    } else if (
      b.remaining_percent === best.remaining_percent
      && formatQuotaWindowName(b).includes('5h')
      && !formatQuotaWindowName(best).includes('5h')
    ) {
      best = b
    }
  }
  return best
}

/**
 * 为角色卡片精准匹配当前模型所消耗的额度池：
 * - 单池账号（如 Codex / 单池试用号）：直接取该池的约束窗口；
 * - 多池账号（如 Antigravity 的 Gemini + Claude & GPT）：只取匹配当前模型的池，无法判断时返回 null。
 */
export function resolveRoleQuota(
  buckets: QuotaBucket[] | undefined,
  activeModelId?: string | null,
): RoleQuotaDisplay | null {
  if (!buckets || buckets.length === 0) return null
  const groupMap = new Map<string, QuotaBucket[]>()
  for (const b of buckets) {
    const key = inferQuotaGroupKey(b)
    if (!groupMap.has(key)) groupMap.set(key, [])
    groupMap.get(key)!.push(b)
  }

  if (groupMap.size === 1) {
    const [onlyKey, items] = Array.from(groupMap.entries())[0]
    return {
      bucket: pickConstrainingBucket(items),
      poolTitle: onlyKey === '额度' ? null : formatQuotaGroupTitle(onlyKey),
      poolBuckets: items,
    }
  }

  const targetPool = inferModelQuotaPool(activeModelId)
  if (!targetPool) return null

  let matchedKey: string | null = null
  for (const key of groupMap.keys()) {
    const kl = key.toLowerCase()
    if (targetPool === 'Gemini' && kl.includes('gemini')) {
      matchedKey = key
      break
    }
    if (targetPool === 'Claude/GPT' && (kl.includes('claude') || kl.includes('gpt') || kl.includes('3p'))) {
      matchedKey = key
      break
    }
  }
  if (!matchedKey) return null

  const items = groupMap.get(matchedKey) || []
  if (items.length === 0) return null
  return {
    bucket: pickConstrainingBucket(items),
    poolTitle: formatQuotaGroupTitle(matchedKey),
    poolBuckets: items,
  }
}

function formatRoleQuotaTooltip(accountLabel: string, info: RoleQuotaDisplay): string {
  const details = info.poolBuckets
    .map((b) => {
      const sub = formatResetCountdown(b.reset_time, b.remaining_percent)
      return `${formatQuotaWindowName(b)} ${b.remaining_percent}%${sub ? `（${sub}）` : ''}`
    })
    .join(' · ')
  const prefix = info.poolTitle ? `${accountLabel} · ${info.poolTitle}` : accountLabel
  return `${prefix}：${details}（点击定位该账号）`
}

function QuotaRing({ percent, size = 18 }: { percent: number; size?: number }) {
  const clamped = Math.max(0, Math.min(100, percent))
  const r = 7.4
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - clamped / 100)
  const tone = clamped >= 50 ? 'is-healthy' : clamped >= 20 ? 'is-warn' : 'is-low'
  return (
    <svg
      className={`acp-quota-ring ${tone}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden="true"
    >
      <circle className="acp-quota-ring-track" cx="10" cy="10" r={r} fill="none" strokeWidth="2.3" />
      {clamped > 0 && (
        <circle
          className="acp-quota-ring-fill"
          cx="10"
          cy="10"
          r={r}
          fill="none"
          strokeWidth="2.3"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 10 10)"
        />
      )}
    </svg>
  )
}

function AcpQuotaPanel({
  buckets,
  refreshing,
  compactSingleGroup = false,
}: {
  buckets: QuotaBucket[]
  refreshing?: boolean
  compactSingleGroup?: boolean
}) {
  if (buckets.length === 0) {
    if (!refreshing) return null
    return (
      <div className="acp-quota-syncing">
        <Loader2 size={11.5} className="spin" />
        <span>正在同步剩余额度…</span>
      </div>
    )
  }

  const groupOrder: string[] = []
  const groupMap = new Map<string, QuotaBucket[]>()
  for (const b of buckets) {
    const key = inferQuotaGroupKey(b)
    if (!groupMap.has(key)) {
      groupMap.set(key, [])
      groupOrder.push(key)
    }
    groupMap.get(key)!.push(b)
  }

  if (compactSingleGroup && groupOrder.length === 1) {
    const items = groupMap.get(groupOrder[0]) || []
    return (
      <div className={`acp-quota-flat-grid acp-quota-flat-surface ${items.length === 1 ? 'is-one' : ''}`}>
        {items.map((b) => {
          const sub = formatResetCountdown(b.reset_time, b.remaining_percent)
          return (
            <div
              key={b.id}
              className="acp-quota-flat-card"
              title={b.reset_time ? `重置时间：${new Date(b.reset_time).toLocaleString()}` : undefined}
            >
              <div className="acp-quota-metric-left">
                <span className="acp-quota-metric-name">{formatQuotaWindowName(b)}</span>
                {sub && <span className="acp-quota-metric-sub">{sub}</span>}
              </div>
              <div className="acp-quota-metric-right">
                <span className="acp-quota-metric-pct">{b.remaining_percent}%</span>
                <QuotaRing percent={b.remaining_percent} />
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div className={`acp-quota-grid acp-quota-grid-flat ${groupOrder.length === 1 ? 'is-single' : ''}`}>
      {groupOrder.map((groupKey) => {
        const items = groupMap.get(groupKey) || []
        const isGemini = groupKey.toLowerCase().includes('gemini')
        const isClaude = groupKey.toLowerCase().includes('claude')
        return (
          <div key={groupKey} className="acp-quota-group">
            <div className="acp-quota-group-head">
              {isGemini && <GeminiColor size={13} style={{ flexShrink: 0, display: 'block' }} />}
              {isClaude && <ClaudeColor size={13} style={{ flexShrink: 0, display: 'block' }} />}
              <span className="acp-quota-group-title">{formatQuotaGroupTitle(groupKey)}</span>
              {refreshing && <Loader2 size={10} className="spin acp-quota-group-spin" />}
            </div>
            <div className="acp-quota-metrics">
              {items.map((b) => {
                const sub = formatResetCountdown(b.reset_time, b.remaining_percent)
                return (
                  <div
                    key={b.id}
                    className="acp-quota-metric"
                    title={b.reset_time ? `重置时间：${new Date(b.reset_time).toLocaleString()}` : undefined}
                  >
                    <div className="acp-quota-metric-left">
                      <span className="acp-quota-metric-name">{formatQuotaWindowName(b)}</span>
                      {sub && <span className="acp-quota-metric-sub">{sub}</span>}
                    </div>
                    <div className="acp-quota-metric-right">
                      <span className="acp-quota-metric-pct">{b.remaining_percent}%</span>
                      <QuotaRing percent={b.remaining_percent} />
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

function getEffectiveEngineState(engine: AcpEngineRow) {
  const accounts = engine.supports_multi_account ? (engine.accounts || []) : []
  const readyAccounts = accounts.filter((a) => a.status.connected)
  const verifyCount = accounts.filter((a) => a.status.connected && a.status.verification_required).length
  const anyConnected = engine.status.connected || readyAccounts.length > 0
  const primaryStatus = engine.status.connected
    ? engine.status
    : (readyAccounts[0]?.status || engine.status)
  const effectiveAuthRequired = !anyConnected && (
    accounts.length > 0
      ? accounts.some((a) => a.status.auth_required)
      : engine.status.auth_required
  )
  const anyNeedsVerify = verifyCount > 0 || Boolean(engine.status.connected && engine.status.verification_required)
  const hasConnectionError = Boolean(
    engine.status.installed && !anyConnected && !effectiveAuthRequired && engine.status.error,
  )

  // 单账号单池引擎（如 Codex）的约束窗口；多账号/多池引擎绝不拼凑无意义的全局最低百分比
  let singlePoolBucket: QuotaBucket | null = null
  if (!engine.supports_multi_account && engine.status.connected && !engine.status.verification_required) {
    const singleBuckets = engine.status.quota_buckets || []
    const groups = new Set(singleBuckets.map((b) => inferQuotaGroupKey(b)))
    if (singleBuckets.length > 0 && groups.size === 1) {
      singlePoolBucket = pickConstrainingBucket(singleBuckets)
    }
  }

  return {
    accounts,
    readyAccounts,
    verifyCount,
    anyConnected,
    primaryStatus,
    effectiveAuthRequired,
    anyNeedsVerify,
    hasConnectionError,
    singlePoolBucket,
  }
}

// 进程内快照：切换设置 Tab 再切回时零白屏秒开，同时记住上次视图状态
let _cachedAcpOverview: {
  engines: AcpEngineRow[]
  roles: AcpRoleRecord[]
  presets: AcpInstructionPreset[]
} | null = null
let _cachedAcpTab: AcpTab | null = null
let _cachedSelectedEngineId: string | null = null

export default function AcpSettings() {
  const [engines, setEngines] = useState<AcpEngineRow[]>(() => _cachedAcpOverview?.engines || [])
  const [roles, setRoles] = useState<AcpRoleRecord[]>(() => _cachedAcpOverview?.roles || [])
  const [presets, setPresets] = useState<AcpInstructionPreset[]>(() => _cachedAcpOverview?.presets || [])
  const [loading, setLoading] = useState(() => _cachedAcpOverview === null)

  const [activeTab, setActiveTab] = useState<AcpTab>(() => {
    if (_cachedAcpTab) return _cachedAcpTab
    if (_cachedAcpOverview) {
      return _cachedAcpOverview.roles.length > 0 ? 'roles' : 'engines'
    }
    return 'roles'
  })
  const [selectedEngineId, setSelectedEngineId] = useState<string>(
    () => _cachedSelectedEngineId || _cachedAcpOverview?.engines[0]?.id || '',
  )
  const [roleFilterEngine, setRoleFilterEngine] = useState<string>('all')
  const [showComplianceNote, setShowComplianceNote] = useState(false)
  const [highlightedAccountKey, setHighlightedAccountKey] = useState<string | null>(null)

  const [probingAll, setProbingAll] = useState(false)
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({})
  const [probingAccounts, setProbingAccounts] = useState<Record<string, boolean>>({})
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({})
  const [awaitingLoginTarget, setAwaitingLoginTarget] = useState<{
    engineId: string
    accountId: string
    label: string
    hint?: string
    wasConnected?: boolean
    startedAt: number
  } | null>(null)
  const [awaitingVerifyTarget, setAwaitingVerifyTarget] = useState<{
    engineId: string
    accountId: string
    label: string
    startedAt: number
  } | null>(null)
  const [copiedVerifyKey, setCopiedVerifyKey] = useState<string | null>(null)
  const [addingAccountEngineId, setAddingAccountEngineId] = useState<string | null>(null)
  const [newAccountLabel, setNewAccountLabel] = useState('')
  const [creatingAccount, setCreatingAccount] = useState(false)
  const [copiedCmdId, setCopiedCmdId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<{ id: number; text: string; tone: 'success' | 'info' } | null>(null)

  const [roleModalOpen, setRoleModalOpen] = useState(false)
  const [roleModalEngineId, setRoleModalEngineId] = useState<string | undefined>(undefined)
  const [roleModalAccountId, setRoleModalAccountId] = useState<string | undefined>(undefined)
  const [editingRole, setEditingRole] = useState<AcpRoleRecord | null>(null)
  const [customModalOpen, setCustomModalOpen] = useState(false)

  const autoProbedRef = useRef(false)
  const userPickedTabRef = useRef(_cachedAcpTab !== null)
  const toastTimerRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<number | null>(null)
  const accountRowRefs = useRef<Record<string, HTMLDivElement | null>>({})

  const handleSelectTab = useCallback((next: AcpTab) => {
    userPickedTabRef.current = true
    _cachedAcpTab = next
    setActiveTab(next)
  }, [])

  const handleSelectEngine = useCallback((engineId: string) => {
    _cachedSelectedEngineId = engineId
    setSelectedEngineId(engineId)
    setAddingAccountEngineId(null)
    setNewAccountLabel('')
  }, [])

  // 点击角色绑定账号后：切到「引擎与账号」、选中对应引擎，并自动滚动定位 + 高亮具体账号
  const jumpToAccount = useCallback((engineId: string, accountId?: string | null) => {
    const key = `${engineId}:${accountId || 'default'}`
    handleSelectEngine(engineId)
    handleSelectTab('engines')
    setHighlightedAccountKey(key)
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
    }
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null
      setHighlightedAccountKey((cur) => (cur === key ? null : cur))
    }, 2200)
  }, [handleSelectEngine, handleSelectTab])

  useEffect(() => {
    if (activeTab !== 'engines' || !highlightedAccountKey) return undefined
    const raf = window.requestAnimationFrame(() => {
      const target = accountRowRefs.current[highlightedAccountKey]
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [activeTab, selectedEngineId, highlightedAccountKey])

  const showToast = useCallback((msg: string, tone?: 'success' | 'info') => {
    const resolvedTone = tone || (msg.includes('就绪') || msg.includes('成功') || msg.includes('已创建') || msg.includes('已更新') ? 'success' : 'info')
    const id = Date.now()
    setToast({ id, text: msg.replace(/^✓\s*/, ''), tone: resolvedTone })
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null
      setToast((cur) => (cur?.id === id ? null : cur))
    }, 3600)
  }, [])

  useEffect(() => () => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!loading && engines.length > 0) {
      _cachedAcpOverview = { engines, roles, presets }
    }
  }, [loading, engines, roles, presets])

  useEffect(() => {
    if (engines.length === 0) return
    if (!engines.some((e) => e.id === selectedEngineId)) {
      const firstId = engines[0].id
      setSelectedEngineId(firstId)
      _cachedSelectedEngineId = firstId
    }
  }, [engines, selectedEngineId])

  useEffect(() => {
    if (roleFilterEngine !== 'all' && !roles.some((r) => r.runtime.engine === roleFilterEngine)) {
      setRoleFilterEngine('all')
    }
  }, [roles, roleFilterEngine])

  const loadOverview = useCallback(async () => {
    setError(null)
    try {
      const data = await getAcpOverview()
      const nextEngines = data.engines || []
      const nextRoles = data.roles || []
      const nextPresets = data.instruction_presets || []
      _cachedAcpOverview = { engines: nextEngines, roles: nextRoles, presets: nextPresets }
      setEngines(nextEngines)
      setRoles(nextRoles)
      setPresets(nextPresets)
      if (!userPickedTabRef.current) {
        const autoTab: AcpTab = nextRoles.length > 0 ? 'roles' : 'engines'
        setActiveTab(autoTab)
        _cachedAcpTab = autoTab
      }
      return nextEngines
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
      return []
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadOverview().then((loaded) => {
      if (autoProbedRef.current) return
      const needProbe = loaded.filter((e) => e.status.installed && !e.status.probed)
      const unprobedExtraAccounts: Array<{ engineId: string; accountId: string }> = []
      for (const eng of loaded) {
        if (!eng.status.installed || !eng.status.probed || !eng.supports_multi_account) continue
        for (const acc of eng.accounts || []) {
          if (!acc.is_default && !acc.status.probed) {
            unprobedExtraAccounts.push({ engineId: eng.id, accountId: acc.id })
          }
        }
      }
      if (needProbe.length === 0 && unprobedExtraAccounts.length === 0) return
      autoProbedRef.current = true
      if (needProbe.length > 0) {
        setProbingIds(Object.fromEntries(needProbe.map((e) => [e.id, true])))
      }
      if (unprobedExtraAccounts.length > 0) {
        setProbingAccounts((prev) => ({
          ...prev,
          ...Object.fromEntries(unprobedExtraAccounts.map((x) => [`${x.engineId}:${x.accountId}`, true])),
        }))
      }
      void Promise.allSettled([
        ...needProbe.map(async (eng) => {
          try {
            const updated = await probeAcpEngine(eng.id, {
              includeAccounts: Boolean(eng.supports_multi_account),
            })
            setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
          } finally {
            setProbingIds((prev) => ({ ...prev, [eng.id]: false }))
          }
        }),
        ...unprobedExtraAccounts.map(async ({ engineId, accountId }) => {
          const key = `${engineId}:${accountId}`
          try {
            const res = await probeAcpAccount(engineId, accountId, false)
            setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
          } finally {
            setProbingAccounts((prev) => ({ ...prev, [key]: false }))
          }
        }),
      ])
    })
  }, [loadOverview])

  const hasQuotaRefreshing = engines.some(
    (e) => Boolean(e.status.quota_refreshing) || (e.accounts || []).some((a) => Boolean(a.status.quota_refreshing)),
  )
  useEffect(() => {
    if (!hasQuotaRefreshing) return undefined
    let stopped = false
    let ticks = 0
    const timer = window.setInterval(() => {
      if (stopped) return
      ticks += 1
      if (ticks > 16) {
        window.clearInterval(timer)
        return
      }
      void getAcpOverview()
        .then((data) => {
          if (!stopped && data.engines) {
            setEngines(data.engines)
          }
        })
        .catch(() => {})
    }, 2500)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [hasQuotaRefreshing])

  const handleProbeOne = async (engineId: string) => {
    const target = engines.find((e) => e.id === engineId)
    setProbingIds((prev) => ({ ...prev, [engineId]: true }))
    setError(null)
    try {
      const updated = await probeAcpEngine(engineId, {
        forceQuota: true,
        includeAccounts: Boolean(target?.supports_multi_account),
      })
      invalidateAcpOptionsCache(engineId)
      setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
      const eff = getEffectiveEngineState(updated)
      if (eff.anyConnected) {
        showToast(`${updated.name} 已就绪（发现 ${eff.primaryStatus.catalog.models.length} 个原生模型）`)
      } else if (eff.effectiveAuthRequired) {
        showToast(`${updated.name} 需要完成官方登录`)
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingIds((prev) => ({ ...prev, [engineId]: false }))
    }
  }

  const handleProbeAll = async () => {
    setProbingAll(true)
    setError(null)
    try {
      const res = await probeAllAcpEngines(true)
      invalidateAcpOptionsCache()
      setEngines(res.engines || [])
      const ready = (res.engines || []).filter((e) => getEffectiveEngineState(e).anyConnected).length
      showToast(`探测完成：${ready} 个引擎已就绪`)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingAll(false)
    }
  }

  useEffect(() => {
    if (!awaitingLoginTarget) return undefined
    let stopped = false
    let inFlight = false
    const deadline = Date.now() + 5 * 60 * 1000
    const { engineId, accountId, label, wasConnected, startedAt } = awaitingLoginTarget

    const checkOnce = async (fromFocus: boolean) => {
      if (stopped || inFlight) return
      if (Date.now() > deadline) {
        setAwaitingLoginTarget(null)
        return
      }
      if (wasConnected) {
        if (!fromFocus || Date.now() - startedAt < 3000) return
      }
      inFlight = true
      try {
        if (accountId && accountId !== 'default') {
          const res = await probeAcpAccount(engineId, accountId, true)
          if (stopped) return
          invalidateAcpOptionsCache(engineId)
          setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
          if (res.status.connected) {
            setAwaitingLoginTarget(null)
            const tierSuffix = res.status.account_tier ? `（${res.status.account_tier}）` : ''
            showToast(
              wasConnected
                ? `已刷新账号「${label}」最新登录态${tierSuffix}`
                : `账号「${label}」官方登录成功${tierSuffix}，已就绪`,
              'success',
            )
          }
        } else {
          const updated = await probeAcpEngine(engineId, { forceQuota: true })
          if (stopped) return
          invalidateAcpOptionsCache(engineId)
          setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
          if (updated.status.connected) {
            setAwaitingLoginTarget(null)
            const tierSuffix = updated.status.account_tier ? `（${updated.status.account_tier}）` : ''
            showToast(
              wasConnected
                ? `已刷新 ${updated.name} 最新登录态与模型列表${tierSuffix}`
                : `${updated.name} 官方登录成功${tierSuffix}，已就绪`,
              'success',
            )
          }
        }
      } catch {
        // 静默等待下一次检测
      } finally {
        inFlight = false
      }
    }

    const timer = wasConnected
      ? null
      : window.setInterval(() => {
          void checkOnce(false)
        }, 3000)
    const onFocus = () => {
      void checkOnce(true)
    }
    window.addEventListener('focus', onFocus)

    return () => {
      stopped = true
      if (timer !== null) window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [awaitingLoginTarget, showToast])

  const handleConfirmReloginCheck = async () => {
    if (!awaitingLoginTarget) return
    const { engineId, accountId, label } = awaitingLoginTarget
    setAwaitingLoginTarget(null)
    if (accountId && accountId !== 'default') {
      const eng = engines.find((e) => e.id === engineId)
      const acc = eng?.accounts?.find((a) => a.id === accountId)
      if (acc) {
        await handleProbeAccount(engineId, acc)
        return
      }
    }
    await handleProbeOne(engineId)
    void label
  }

  useEffect(() => {
    if (!awaitingVerifyTarget) return undefined
    let stopped = false
    const { engineId, accountId, label, startedAt } = awaitingVerifyTarget
    const onFocus = () => {
      if (stopped || Date.now() - startedAt < 2500) return
      stopped = true
      setAwaitingVerifyTarget(null)
      const key = `${engineId}:${accountId}`
      setProbingAccounts((prev) => ({ ...prev, [key]: true }))
      void probeAcpAccount(engineId, accountId, true)
        .then((res) => {
          invalidateAcpOptionsCache(engineId)
          setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
          showToast(`已触发「${label}」验证状态与额度刷新，请稍候…`, 'info')
        })
        .catch(() => {})
        .finally(() => {
          setProbingAccounts((prev) => ({ ...prev, [key]: false }))
        })
    }
    window.addEventListener('focus', onFocus)
    return () => {
      stopped = true
      window.removeEventListener('focus', onFocus)
    }
  }, [awaitingVerifyTarget, showToast])

  const handleOpenVerification = (engineId: string, account: AcpAccountRow, url: string) => {
    setAwaitingVerifyTarget({
      engineId,
      accountId: account.id,
      label: account.label,
      startedAt: Date.now(),
    })
    void openExternal(url)
    showToast(
      account.is_default
        ? '已打开 Google 账号验证页，完成后切回窗口会自动刷新额度'
        : `已打开验证页，请使用「${account.label}」完成验证；若浏览器已登录其他号可点右侧复制链接到无痕窗口打开`,
      'info',
    )
  }

  const handleCopyVerificationUrl = (engineId: string, account: AcpAccountRow, url: string) => {
    const key = `${engineId}:${account.id}`
    navigator.clipboard?.writeText(url).catch(() => {})
    setCopiedVerifyKey(key)
    setAwaitingVerifyTarget({
      engineId,
      accountId: account.id,
      label: account.label,
      startedAt: Date.now(),
    })
    showToast('已复制验证链接，可在无痕窗口或目标账号浏览器中粘贴完成验证', 'info')
    window.setTimeout(() => setCopiedVerifyKey((cur) => (cur === key ? null : cur)), 2000)
  }

  const handleOfficialLogin = async (engine: AcpEngineRow) => {
    setError(null)
    try {
      await launchAcpEngineLogin(engine.id)
      invalidateAcpOptionsCache(engine.id)
      setAwaitingLoginTarget({
        engineId: engine.id,
        accountId: 'default',
        label: engine.name,
        wasConnected: Boolean(engine.status.connected),
        startedAt: Date.now(),
      })
      showToast(
        engine.status.connected
          ? `已打开 ${engine.name} 切换登录终端，浏览器授权完成后切回本窗口自动刷新`
          : `已打开 ${engine.name} 官方登录终端，授权完成后自动生效`,
        'info',
      )
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleCreateAccount = async (engine: AcpEngineRow) => {
    const label = newAccountLabel.trim()
    if (!label || creatingAccount) return
    setCreatingAccount(true)
    setError(null)
    try {
      const res = await createAcpAccount(engine.id, label)
      setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
      setNewAccountLabel('')
      setAddingAccountEngineId(null)
      invalidateAcpOptionsCache(engine.id)
      try {
        const loginRes = await launchAcpAccountLogin(engine.id, res.account.id)
        setAwaitingLoginTarget({
          engineId: engine.id,
          accountId: res.account.id,
          label: res.account.label,
          hint: loginRes.hint,
          wasConnected: false,
          startedAt: Date.now(),
        })
        showToast(`已创建隔离账号「${res.account.label}」并打开官方登录终端，授权完成后自动生效`, 'info')
      } catch (loginExc) {
        const msg = loginExc instanceof Error ? loginExc.message : String(loginExc)
        showToast(`已创建隔离账号「${res.account.label}」，请点右侧「登录」完成授权（${msg}）`, 'info')
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setCreatingAccount(false)
    }
  }

  const handleProbeAccount = async (engineId: string, account: AcpAccountRow) => {
    const key = `${engineId}:${account.id}`
    setProbingAccounts((prev) => ({ ...prev, [key]: true }))
    setError(null)
    try {
      const res = await probeAcpAccount(engineId, account.id, true)
      invalidateAcpOptionsCache(engineId)
      setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
      if (res.status.connected) {
        showToast(`账号「${account.label}」已就绪`)
      } else if (res.status.auth_required) {
        showToast(`账号「${account.label}」尚未登录`)
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingAccounts((prev) => ({ ...prev, [key]: false }))
    }
  }

  const handleLoginAccount = async (engine: AcpEngineRow, account: AcpAccountRow) => {
    setError(null)
    try {
      const res = account.is_default
        ? await launchAcpEngineLogin(engine.id)
        : await launchAcpAccountLogin(engine.id, account.id)
      invalidateAcpOptionsCache(engine.id)
      setAwaitingLoginTarget({
        engineId: engine.id,
        accountId: account.id,
        label: account.label,
        hint: !account.is_default ? res.hint : undefined,
        wasConnected: Boolean(account.status.connected),
        startedAt: Date.now(),
      })
      showToast(
        account.is_default
          ? `已打开 ${engine.name} 官方登录终端，授权完成后自动生效`
          : `已打开「${account.label}」独立登录终端，请按卡片提示完成授权`,
        'info',
      )
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleDeleteAccount = async (engine: AcpEngineRow, account: AcpAccountRow) => {
    if (account.is_default) return
    setError(null)
    try {
      const res = await deleteAcpAccount(engine.id, account.id)
      setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
      if (res.reset_roles > 0) {
        await loadOverview()
        showToast(`已移除账号「${account.label}」，${res.reset_roles} 个关联角色已自动切回本机默认账号`)
      } else {
        showToast(`已移除隔离账号「${account.label}」`)
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleCopyInstall = (engine: AcpEngineRow) => {
    navigator.clipboard?.writeText(engine.install_hint).catch(() => {})
    setCopiedCmdId(engine.id)
    window.setTimeout(() => setCopiedCmdId((cur) => (cur === engine.id ? null : cur)), 1800)
  }

  const handleOpenCreateRole = (engineId?: string, accountId?: string) => {
    setEditingRole(null)
    setRoleModalEngineId(engineId)
    setRoleModalAccountId(accountId)
    setRoleModalOpen(true)
  }

  const handleOpenEditRole = (role: AcpRoleRecord) => {
    setEditingRole(role)
    setRoleModalEngineId(role.runtime.engine)
    setRoleModalAccountId(role.runtime.account_id || undefined)
    setRoleModalOpen(true)
  }

  const handleRoleSaved = async (saved: AcpRoleRecord) => {
    showToast(editingRole ? `已更新角色「${saved.name}」` : `已创建「${saved.name}」，现在可在单聊与议事厅直接选用`)
    await loadOverview()
  }

  const handleDeleteRole = async (role: AcpRoleRecord) => {
    try {
      await deleteAcpRole(role.id)
      showToast(`已移除 ACP 角色「${role.name}」`)
      await loadOverview()
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleDeleteCustomEngine = async (engine: AcpEngineRow) => {
    try {
      await deleteCustomAcpEngine(engine.id)
      showToast(`已移除自定义引擎「${engine.name}」`)
      await loadOverview()
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const engineMetrics = useMemo(() => {
    let connected = 0
    const attentionReasons: string[] = []
    let hasError = false
    let hasWarn = false
    for (const e of engines) {
      const eff = getEffectiveEngineState(e)
      if (eff.anyConnected) connected += 1
      if (eff.hasConnectionError) {
        hasError = true
        attentionReasons.push(`${e.name} 连接异常`)
      } else if (eff.anyNeedsVerify) {
        hasWarn = true
        attentionReasons.push(`${e.name} 有账号需验证`)
      } else if (eff.effectiveAuthRequired) {
        hasWarn = true
        attentionReasons.push(`${e.name} 需官方登录`)
      }
    }
    return {
      connectedCount: connected,
      hasError,
      hasWarn,
      attentionTooltip: attentionReasons.join('；'),
    }
  }, [engines])

  const engineRoleCounts = useMemo(() => {
    const map: Record<string, number> = {}
    for (const r of roles) {
      map[r.runtime.engine] = (map[r.runtime.engine] || 0) + 1
    }
    return map
  }, [roles])

  const filteredRoles = useMemo(
    () => (roleFilterEngine === 'all' ? roles : roles.filter((r) => r.runtime.engine === roleFilterEngine)),
    [roles, roleFilterEngine],
  )

  const selectedEngine = useMemo(
    () => engines.find((e) => e.id === selectedEngineId) || engines[0] || null,
    [engines, selectedEngineId],
  )

  if (loading) {
    return (
      <div className="acp-page">
        <div className="acp-page-inner">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 24, color: 'var(--text-secondary)', fontSize: 13 }}>
            <Loader2 size={15} className="spin" />
            <span>正在检测本机 ACP 官方引擎…</span>
          </div>
        </div>
      </div>
    )
  }

  const renderSelectedEngineDetail = (engine: AcpEngineRow) => {
    const st = engine.status
    const {
      accounts,
      anyConnected,
      primaryStatus,
      effectiveAuthRequired,
      hasConnectionError,
    } = getEffectiveEngineState(engine)
    const isAwaitingLogin = awaitingLoginTarget?.engineId === engine.id
    const isProbing = Boolean(probingIds[engine.id]) || probingAll
    const detailsOpen = Boolean(expandedDetails[engine.id]) || hasConnectionError
    const modelCount = primaryStatus.catalog?.models?.length || 0
    const thoughtCount = primaryStatus.catalog?.thought_levels?.length || 0
    const showMultiAccountPanel = Boolean(engine.supports_multi_account && st.installed)
    const engineRoles = roles.filter((r) => r.runtime.engine === engine.id)
    const singleHighlightKey = `${engine.id}:default`
    const isSingleHighlighted = highlightedAccountKey === singleHighlightKey

    const capabilitiesList: string[] = []
    if (anyConnected && thoughtCount > 0) capabilitiesList.push('思考强度可调')
    if (primaryStatus.capabilities?.resume_session) capabilitiesList.push('断线续接')
    if (primaryStatus.capabilities?.steering) capabilitiesList.push('实时插话')

    const pillClass = isAwaitingLogin
      ? 'is-installed'
      : anyConnected
        ? 'is-ready'
        : effectiveAuthRequired
          ? 'is-auth'
          : hasConnectionError
            ? 'is-error'
            : st.installed
              ? 'is-installed'
              : 'is-missing'
    const pillLabel = isAwaitingLogin
      ? '等待完成登录…'
      : isProbing && !anyConnected
        ? '探测中…'
        : anyConnected
          ? '已就绪'
          : effectiveAuthRequired
            ? '需官方登录'
            : hasConnectionError
              ? '连接异常'
              : st.installed
                ? '已安装'
                : '未安装'

    return (
      <section className="acp-md-detail">
        {/* 详情页头 */}
        <div className="acp-detail-head">
          <div className="acp-engine-identity">
            <div className="acp-engine-icon">
              <AcpEngineIcon engineId={engine.id} size={22} />
            </div>
            <div className="acp-engine-name-wrap">
              <div className="acp-engine-name-line">
                <span className="acp-engine-name">{engine.name}</span>
                <span className="acp-engine-vendor">{engine.vendor}</span>
                {st.cli_version && (
                  <span className="acp-version-tag">v{st.cli_version}</span>
                )}
                <span className={`acp-status-pill ${pillClass}`}>
                  {isProbing || isAwaitingLogin ? (
                    <Loader2 size={10} className="spin" />
                  ) : (
                    <span className="acp-status-dot" />
                  )}
                  <span>{pillLabel}</span>
                </span>
              </div>
              <p className="acp-engine-tagline">{engine.tagline}</p>
            </div>
          </div>

          <div className="acp-detail-actions">
            {!engine.builtin && (
              <button
                type="button"
                className="acp-btn acp-btn-danger-ghost"
                onClick={() => void handleDeleteCustomEngine(engine)}
                title="删除自定义引擎"
              >
                <Trash2 size={13.5} />
              </button>
            )}
            {st.installed && (
              <button
                type="button"
                className="acp-btn acp-btn-sm"
                onClick={() => void handleProbeOne(engine.id)}
                disabled={isProbing}
                title="重新探测登录态与原生模型列表"
              >
                {isProbing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                <span>刷新</span>
              </button>
            )}
            {st.installed && (effectiveAuthRequired || !anyConnected) && (
              <button
                type="button"
                className={`acp-btn acp-btn-sm ${effectiveAuthRequired ? 'acp-btn-primary' : ''}`}
                onClick={() => void handleOfficialLogin(engine)}
              >
                <LogIn size={12} />
                <span>官方登录</span>
              </button>
            )}
            {/* 多账号引擎由下方各账号行提供精准上下文「建角色」，此处仅单账号引擎展示 */}
            {st.installed && !showMultiAccountPanel && (
              <button
                type="button"
                className={`acp-btn acp-btn-sm ${anyConnected ? 'acp-btn-primary' : ''}`}
                onClick={() => handleOpenCreateRole(engine.id)}
              >
                <Plus size={12.5} />
                <span>建角色</span>
              </button>
            )}
          </div>
        </div>

        {/* 精简能力摘要 + 技术路径切换 */}
        <div className="acp-detail-subbar">
          <div className="acp-detail-subbar-stats">
            {anyConnected && modelCount > 0 && (
              <span><strong>{modelCount}</strong> 个原生模型</span>
            )}
            <span>已建 <strong>{engine.role_count}</strong> 个角色</span>
            {capabilitiesList.length > 0 && (
              <span className="acp-detail-caps-text">支持：{capabilitiesList.join(' · ')}</span>
            )}
          </div>
          <button
            type="button"
            className="acp-detail-tech-toggle"
            onClick={() =>
              setExpandedDetails((prev) => ({ ...prev, [engine.id]: !detailsOpen }))
            }
          >
            <span>技术路径与命令</span>
            {detailsOpen ? <ChevronUp size={12.5} /> : <ChevronDown size={12.5} />}
          </button>
        </div>

        {/* 等待浏览器授权提示条 */}
        {isAwaitingLogin && (
          <div className="acp-notice-inline acp-awaiting-notice">
            <div className="acp-awaiting-notice-body">
              <span style={{ fontWeight: 550 }}>
                {awaitingLoginTarget?.wasConnected
                  ? `已在终端拉起「${awaitingLoginTarget?.label}」切换登录，在浏览器授权完成后切回此窗口即可刷新最新账号…`
                  : `已在终端拉起「${awaitingLoginTarget?.label}」官方登录，完成授权后切回此窗口会自动更新状态…`}
              </span>
              {awaitingLoginTarget?.hint && (
                <span style={{ fontSize: 11.5, opacity: 0.88, lineHeight: 1.5 }}>
                  {awaitingLoginTarget.hint}
                </span>
              )}
            </div>
            <div className="acp-awaiting-notice-actions">
              {awaitingLoginTarget?.wasConnected && (
                <button
                  type="button"
                  className="acp-btn acp-btn-sm acp-btn-primary"
                  style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => void handleConfirmReloginCheck()}
                >
                  已完成，立即检测
                </button>
              )}
              <button
                type="button"
                className="acp-btn acp-btn-sm acp-btn-soft"
                style={{ height: 24, padding: '0 9px', fontSize: 11.5 }}
                onClick={() => setAwaitingLoginTarget(null)}
              >
                停止等待
              </button>
            </div>
          </div>
        )}

        {/* 未安装提示 */}
        {!st.installed && (
          <div className="acp-detail-block">
            <div className="acp-detail-block-title">安装官方 CLI</div>
            <div className="acp-install-cmd" title={engine.install_hint}>
              <code>{engine.install_hint}</code>
              <button
                type="button"
                className="acp-btn acp-btn-icon acp-btn-soft"
                style={{ width: 26, height: 26 }}
                onClick={() => handleCopyInstall(engine)}
                title="复制安装命令"
              >
                {copiedCmdId === engine.id ? <Check size={12.5} /> : <Copy size={12.5} />}
              </button>
            </div>
          </div>
        )}

        {/* 需登录提示（单账号引擎） */}
        {!showMultiAccountPanel && effectiveAuthRequired && (
          <div className="acp-notice-inline is-amber">
            {st.auth_message && st.auth_message.includes('migrate to the Antigravity')
              ? 'Google 个人账号已统一迁移至 Antigravity，建议直接使用 Antigravity；企业 / GCP 账号可点击上方「官方登录」完成授权后使用。'
              : '尚未登录官方账号。点击上方「官方登录」在终端完成授权，柳如烟不触碰任何凭据。'}
          </div>
        )}

        {/* 连接异常诊断框（单账号引擎） */}
        {!showMultiAccountPanel && hasConnectionError && (
          <div className="acp-detail-error-card">
            <div className="acp-detail-error-head">
              <AlertTriangle size={14} />
              <span>无法连接到本机 {engine.name} 进程</span>
            </div>
            <div className="acp-detail-error-msg">{st.error}</div>
            <div className="acp-detail-error-actions">
              <button
                type="button"
                className="acp-btn acp-btn-sm acp-btn-primary"
                onClick={() => void handleOfficialLogin(engine)}
              >
                <LogIn size={12} />
                <span>官方登录</span>
              </button>
              <button
                type="button"
                className="acp-btn acp-btn-sm"
                disabled={isProbing}
                onClick={() => void handleProbeOne(engine.id)}
              >
                {isProbing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                <span>重新探测</span>
              </button>
            </div>
          </div>
        )}

        {/* 单账号已就绪面板（Codex / Claude Code 等） */}
        {!showMultiAccountPanel && st.connected && (
          <div
            ref={(el) => { accountRowRefs.current[singleHighlightKey] = el }}
            className={`acp-single-account-panel ${isSingleHighlighted ? 'is-highlighted' : ''}`}
          >
            <div className="acp-single-account-head">
              <div className="acp-single-account-info">
                <span className="acp-account-dot is-ready" />
                <span className="acp-single-account-label">
                  {st.account_label || '本机官方登录态有效'}
                </span>
                {st.account_tier && (
                  <span className="acp-tier-pill">{st.account_tier}</span>
                )}
                {st.quota_refreshing && st.quota_buckets && st.quota_buckets.length > 0 && (
                  <Loader2 size={11} className="spin acp-quota-group-spin" />
                )}
              </div>
              <button
                type="button"
                className="acp-btn acp-btn-sm acp-btn-soft"
                onClick={() => void handleOfficialLogin(engine)}
              >
                <LogIn size={11.5} />
                <span>切换 / 重登</span>
              </button>
            </div>

            {((st.quota_buckets && st.quota_buckets.length > 0) || st.quota_refreshing) ? (
              <AcpQuotaPanel
                buckets={st.quota_buckets || []}
                refreshing={Boolean(st.quota_refreshing)}
                compactSingleGroup
              />
            ) : (
              <div className="acp-single-account-note">
                已通过本机官方 CLI 认证，可直接在单聊与议事厅调用
                {modelCount > 0 ? ` ${modelCount} 个原生模型` : '原生能力'}。
              </div>
            )}
          </div>
        )}

        {/* 多账号隔离面板（Antigravity — 扁平分割线列表，每行保留精准账号上下文） */}
        {showMultiAccountPanel && (
          <div className="acp-acct-section">
            <div className="acp-acct-section-head">
              <span className="acp-acct-section-title">
                <Users size={13} />
                <span>账号档案 ({accounts.length})</span>
              </span>
              {addingAccountEngineId === engine.id ? (
                <button
                  type="button"
                  className="acp-btn acp-btn-sm acp-btn-soft"
                  onClick={() => {
                    setAddingAccountEngineId(null)
                    setNewAccountLabel('')
                  }}
                >
                  取消
                </button>
              ) : (
                <button
                  type="button"
                  className="acp-btn acp-btn-sm"
                  onClick={() => {
                    setAddingAccountEngineId(engine.id)
                    setNewAccountLabel('')
                  }}
                >
                  <Plus size={12} />
                  <span>添加隔离账号</span>
                </button>
              )}
            </div>

            {addingAccountEngineId === engine.id && (
              <div className="acp-account-add-row acp-account-add-bar">
                <input
                  className="acp-input acp-account-add-input"
                  value={newAccountLabel}
                  onChange={(e) => setNewAccountLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void handleCreateAccount(engine)
                    }
                  }}
                  placeholder="输入区分备注（如：工作号 / 备用号），回车即拉起官方登录"
                  maxLength={40}
                  autoFocus
                />
                <button
                  type="button"
                  className="acp-btn acp-btn-sm acp-btn-primary"
                  disabled={!newAccountLabel.trim() || creatingAccount}
                  onClick={() => void handleCreateAccount(engine)}
                >
                  {creatingAccount ? <Loader2 size={11.5} className="spin" /> : '创建并登录'}
                </button>
              </div>
            )}

            <div className="acp-acct-list">
              {accounts.map((acc) => {
                const accSt = acc.status
                const accKey = `${engine.id}:${acc.id}`
                const defaultAliasKey = acc.is_default ? `${engine.id}:default` : null
                const isHighlighted = highlightedAccountKey === accKey
                  || (defaultAliasKey !== null && highlightedAccountKey === defaultAliasKey)
                const accProbing = Boolean(probingAccounts[accKey]) || isProbing || probingAll
                const accAwaiting =
                  awaitingLoginTarget?.engineId === engine.id &&
                  awaitingLoginTarget?.accountId === acc.id
                const accNeedsVerify = Boolean(accSt.connected && accSt.verification_required)
                const dotCls = accAwaiting
                  ? 'is-installed'
                  : accNeedsVerify
                    ? 'is-auth'
                    : accSt.connected
                      ? 'is-ready'
                      : accSt.auth_required
                        ? 'is-auth'
                        : 'is-installed'

                const accountEmailHint =
                  accSt.connected &&
                  accSt.account_label &&
                  accSt.account_label !== acc.label &&
                  !accSt.account_label.includes('官方账号')
                    ? accSt.account_label
                    : null

                return (
                  <div
                    key={acc.id}
                    ref={(el) => {
                      accountRowRefs.current[accKey] = el
                      if (defaultAliasKey) {
                        accountRowRefs.current[defaultAliasKey] = el
                      }
                    }}
                    className={`acp-acct-row ${accNeedsVerify ? 'is-verify-required' : ''} ${isHighlighted ? 'is-highlighted' : ''}`}
                  >
                    <div className="acp-acct-row-top">
                      <div className="acp-acct-row-identity">
                        <span className={`acp-account-dot ${dotCls}`} />
                        <span className="acp-acct-row-label">{acc.label}</span>
                        {accNeedsVerify && (
                          <span className="acp-verify-pill">需验证账号</span>
                        )}
                        {accSt.account_tier && (
                          <span className="acp-tier-pill">{accSt.account_tier}</span>
                        )}
                        {accountEmailHint && (
                          <span className="acp-acct-row-email" title={accountEmailHint}>
                            {accountEmailHint}
                          </span>
                        )}
                        {!accSt.connected && (
                          <span className="acp-account-state-text">
                            {accAwaiting
                              ? '等待登录…'
                              : accProbing
                                ? '检测中…'
                                : accSt.auth_required
                                  ? '未登录'
                                  : accSt.probed
                                    ? '检测异常'
                                    : '待检测'}
                          </span>
                        )}
                      </div>

                      <div className="acp-acct-row-actions">
                        <button
                          type="button"
                          className="acp-btn acp-btn-icon acp-btn-soft"
                          style={{ width: 26, height: 26 }}
                          disabled={accProbing}
                          onClick={() => void handleProbeAccount(engine.id, acc)}
                          title="刷新该账号登录态与额度"
                        >
                          {accProbing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                        </button>
                        <button
                          type="button"
                          className={`acp-btn acp-btn-sm ${!accSt.connected ? 'acp-btn-primary' : 'acp-btn-soft'}`}
                          style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                          onClick={() => void handleLoginAccount(engine, acc)}
                          title={accSt.connected ? '重新登录或切换该目录的官方账号' : '在终端中登录该账号'}
                        >
                          <LogIn size={11.5} />
                          <span>{accSt.connected ? '重登' : '登录'}</span>
                        </button>
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm"
                          style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                          onClick={() => handleOpenCreateRole(engine.id, acc.is_default ? undefined : acc.id)}
                          title={`以此账号（${acc.label}）快速新建专职角色`}
                        >
                          <UserPlus size={11.5} />
                          <span>建角色</span>
                        </button>
                        {!acc.is_default && (
                          <button
                            type="button"
                            className="acp-btn acp-btn-danger-ghost"
                            style={{ width: 26, height: 26 }}
                            onClick={() => void handleDeleteAccount(engine, acc)}
                            title="删除该隔离账号档案"
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </div>

                    {accNeedsVerify && (
                      <div className="acp-verify-banner" role="alert">
                        <div className="acp-verify-banner-main">
                          <AlertTriangle size={13} className="acp-verify-banner-icon" />
                          <span className="acp-verify-banner-text">
                            {accSt.verification_message || 'Google 要求验证该账号身份，完成验证后刷新即可恢复额度显示与对话'}
                          </span>
                        </div>
                        <div className="acp-verify-banner-actions">
                          {accSt.verification_url ? (
                            <>
                              <button
                                type="button"
                                className="acp-btn acp-btn-sm acp-btn-verify"
                                onClick={() => handleOpenVerification(engine.id, acc, accSt.verification_url!)}
                                title="在浏览器打开 Google 官方账号验证页面；若链接过期请点右侧刷新重新获取"
                              >
                                <ExternalLink size={11} />
                                <span>前往验证</span>
                              </button>
                              <button
                                type="button"
                                className="acp-btn acp-btn-sm acp-btn-soft"
                                style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                                onClick={() => handleCopyVerificationUrl(engine.id, acc, accSt.verification_url!)}
                                title="复制验证链接（推荐粘贴到无痕窗口或目标账号的浏览器配置中打开）"
                              >
                                {copiedVerifyKey === accKey ? <Check size={11} /> : <Copy size={11} />}
                                <span>{copiedVerifyKey === accKey ? '已复制' : '复制链接'}</span>
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="acp-btn acp-btn-sm acp-btn-verify"
                              disabled={accProbing || Boolean(accSt.quota_refreshing)}
                              onClick={() => void handleProbeAccount(engine.id, acc)}
                              title="重新探测并拉取最新的 Google 验证链接"
                            >
                              {accProbing || accSt.quota_refreshing
                                ? <Loader2 size={11} className="spin" />
                                : <RefreshCw size={11} />}
                              <span>获取验证链接</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="acp-btn acp-btn-sm acp-btn-soft"
                            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                            disabled={accProbing || Boolean(accSt.quota_refreshing)}
                            onClick={() => void handleProbeAccount(engine.id, acc)}
                            title="完成验证后点击立即刷新额度与状态"
                          >
                            {accProbing || accSt.quota_refreshing
                              ? <Loader2 size={11} className="spin" />
                              : <RefreshCw size={11} />}
                            <span>已验证，刷新</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {!accNeedsVerify && accSt.connected && accSt.error && (
                      <div className="acp-notice-inline is-amber">{accSt.error}</div>
                    )}

                    {accSt.connected && !accNeedsVerify && ((accSt.quota_buckets && accSt.quota_buckets.length > 0) || accSt.quota_refreshing) && (
                      <AcpQuotaPanel
                        buckets={accSt.quota_buckets || []}
                        refreshing={Boolean(accSt.quota_refreshing)}
                        compactSingleGroup
                      />
                    )}
                  </div>
                )
              })}
            </div>

            {accounts.length > 1 && (
              <div className="acp-accounts-footnote">
                各账号目录物理隔离，在角色编辑页按需手动绑定（不自动轮询切号）；试用或活动号请避免高并发同时刷额度。
              </div>
            )}
          </div>
        )}

        {/* 关联角色速览 */}
        {engineRoles.length > 0 && (
          <div className="acp-detail-roles-strip">
            <span className="acp-detail-roles-label">已关联角色</span>
            <div className="acp-detail-roles-chips">
              {engineRoles.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="acp-detail-role-pill"
                  onClick={() => handleOpenEditRole(r)}
                  title={`点击编辑角色「${r.name}」`}
                >
                  <span>{r.name}</span>
                  {r.runtime.model && (
                    <span className="acp-detail-role-model">{r.runtime.model}</span>
                  )}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 可折叠技术路径与命令 */}
        {detailsOpen && (
          <div className="acp-engine-details">
            <div>启动命令：<code>{engine.primary_command}</code></div>
            {st.resolved_command && (
              <div>解析路径：<code>{st.resolved_command}</code></div>
            )}
            <div>登录命令：<code>{engine.login_command_display}</code></div>
            {engine.docs_url && (
              <div>
                <a
                  href={engine.docs_url}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: 'var(--primary-color)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                >
                  <span>官方文档</span>
                  <ExternalLink size={11} />
                </a>
              </div>
            )}
          </div>
        )}
      </section>
    )
  }

  const engineTabCountClass = engineMetrics.hasError
    ? 'is-error'
    : engineMetrics.hasWarn
      ? 'is-warn'
      : engineMetrics.connectedCount > 0
        ? 'is-ready'
        : ''

  return (
    <div className="acp-page">
      <div className="acp-page-inner">
        {/* 顶栏：页面主标题 + 原厂直连说明 + 全局操作 */}
        <header className="acp-topbar">
          <div className="acp-topbar-left">
            <div className="acp-topbar-title-row">
              <h2 className="acp-hero-title">外部智能体</h2>
              <button
                type="button"
                className={`acp-compliance-toggle ${showComplianceNote ? 'is-open' : ''}`}
                onClick={() => setShowComplianceNote((v) => !v)}
                title="查看原厂直连与隔离说明"
              >
                <ShieldCheck size={13.5} />
                <span>原厂直连</span>
              </button>
            </div>

            {showComplianceNote && (
              <div className="acp-compliance-popover">
                通过官方 Agent Client Protocol 将 Antigravity、Claude Code、Codex、Gemini CLI 接入为柳如烟的原生工作角色，直接参与单聊与议事厅并行协作。沿用本机官方登录与原生工具，不提取凭据、不替换官方系统提示词，与「算力账号」完全隔离。
              </div>
            )}
          </div>

          <div className="acp-hero-actions">
            <button
              type="button"
              className="acp-btn"
              onClick={() => void handleProbeAll()}
              disabled={probingAll}
            >
              {probingAll ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
              <span>探测全部</span>
            </button>
            <button
              type="button"
              className="acp-btn acp-btn-primary"
              onClick={() => handleOpenCreateRole()}
            >
              <UserPlus size={13.5} />
              <span>新建角色</span>
            </button>
          </div>
        </header>

        {/* 双 Tab 导航条 */}
        <nav className="acp-tabs-bar" aria-label="ACP 工作区视图切换">
          <div className="acp-tabs-group">
            <button
              type="button"
              className={`acp-tab-btn ${activeTab === 'roles' ? 'is-active' : ''}`}
              onClick={() => handleSelectTab('roles')}
            >
              <span>工作角色</span>
              <span className="acp-tab-count">{roles.length}</span>
            </button>
            <button
              type="button"
              className={`acp-tab-btn ${activeTab === 'engines' ? 'is-active' : ''}`}
              onClick={() => handleSelectTab('engines')}
              title={engineMetrics.attentionTooltip || '管理本机 ACP CLI 引擎与隔离账号'}
            >
              <span>引擎与账号</span>
              <span className={`acp-tab-count ${engineTabCountClass}`}>
                {(engineMetrics.hasError || engineMetrics.hasWarn) && (
                  <span className={`acp-tab-alert-dot ${engineMetrics.hasError ? 'is-error' : 'is-warn'}`} />
                )}
                <span>{engineMetrics.connectedCount}/{engines.length}</span>
              </span>
            </button>
          </div>
        </nav>

        {error && <div className="acp-error-banner">{error}</div>}
        {toast && createPortal(
          <div className="acp-floating-toast-wrap" role="status" aria-live="polite">
            <div className={`acp-floating-toast is-${toast.tone}`}>
              {toast.tone === 'success' ? (
                <CheckCircle2 size={14.5} className="acp-floating-toast-icon is-success" />
              ) : (
                <Info size={14.5} className="acp-floating-toast-icon is-info" />
              )}
              <span className="acp-floating-toast-text">{toast.text}</span>
              <button
                type="button"
                className="acp-floating-toast-close"
                onClick={() => setToast(null)}
                aria-label="关闭提示"
              >
                <X size={13} />
              </button>
            </div>
          </div>,
          document.body,
        )}

        {/* Tab 1：工作角色 */}
        {activeTab === 'roles' && (
          <div className="acp-roles-workspace">
            {roles.length === 0 ? (
              <div className="acp-roles-empty">
                <div className="acp-roles-empty-title">还没有创建 ACP 工作角色</div>
                <div className="acp-roles-empty-sub">
                  点击右上角「新建角色」或切换到「引擎与账号」完成登录后创建——同一引擎可以配置不同职责（例如架构评审、工程实现、严格审校），直接拉进单聊与议事厅协作。
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
                  <button
                    type="button"
                    className="acp-btn acp-btn-primary"
                    onClick={() => handleOpenCreateRole()}
                  >
                    <UserPlus size={13.5} />
                    <span>立即创建第一个 ACP 角色</span>
                  </button>
                  <button
                    type="button"
                    className="acp-btn"
                    onClick={() => handleSelectTab('engines')}
                  >
                    <span>查看引擎与账号</span>
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* 第二行：筛选栏（合并引擎健康状态点，消除冗余的引擎速览条） */}
                <div className="acp-filter-bar">
                  <div className="acp-filter-chips">
                    <button
                      type="button"
                      className={`acp-filter-chip ${roleFilterEngine === 'all' ? 'is-active' : ''}`}
                      onClick={() => setRoleFilterEngine('all')}
                    >
                      <span>全部</span>
                      <span className="acp-filter-count">{roles.length}</span>
                    </button>
                    {engines
                      .filter((e) => (engineRoleCounts[e.id] || 0) > 0)
                      .map((e) => {
                        const eff = getEffectiveEngineState(e)
                        const dotCls = eff.anyNeedsVerify || eff.effectiveAuthRequired
                          ? 'is-auth'
                          : eff.anyConnected
                            ? 'is-ready'
                            : eff.hasConnectionError
                              ? 'is-error'
                              : e.status.installed
                                ? 'is-installed'
                                : 'is-missing'
                        const statusDesc = eff.anyNeedsVerify
                          ? `${e.name}（有账号需验证）`
                          : eff.anyConnected
                            ? e.supports_multi_account
                              ? `${e.name}（${eff.readyAccounts.length}/${eff.accounts.length} 账号可用）`
                              : `${e.name}（已就绪）`
                            : eff.effectiveAuthRequired
                              ? `${e.name}（需官方登录）`
                              : eff.hasConnectionError
                                ? `${e.name}（连接异常）`
                                : e.name
                        return (
                          <button
                            key={e.id}
                            type="button"
                            className={`acp-filter-chip ${roleFilterEngine === e.id ? 'is-active' : ''}`}
                            onClick={() => setRoleFilterEngine(e.id)}
                            title={statusDesc}
                          >
                            <span className={`acp-account-dot ${dotCls}`} />
                            <span>{e.name}</span>
                            <span className="acp-filter-count">{engineRoleCounts[e.id]}</span>
                          </button>
                        )
                      })}
                  </div>
                </div>

                {/* 自适应工作角色卡片网格（窄屏 1 列 / 常规 2 列 / 宽屏且 ≥3 角色自动 3 列） */}
                <div className={`acp-role-grid ${filteredRoles.length >= 3 ? 'is-many' : ''}`}>
                  {filteredRoles.map((role) => {
                    const badge = getAcpEngineBadgeMeta(role.runtime.engine)
                    const permLabel = role.runtime.permission_mode
                      ? PERM_BADGE_LABELS[role.runtime.permission_mode]
                      : '跟随会话权限'
                    const roleEngine = engines.find((e) => e.id === role.runtime.engine)
                    const boundAccount = role.runtime.account_id
                      ? roleEngine?.accounts?.find((a) => a.id === role.runtime.account_id)
                      : roleEngine?.accounts?.find((a) => a.is_default)

                    const effectiveAccStatus = boundAccount?.status || roleEngine?.status
                    const accNeedsVerify = Boolean(effectiveAccStatus?.connected && effectiveAccStatus?.verification_required)
                    const effectiveModel = role.runtime.model || effectiveAccStatus?.catalog?.current_model || null
                    const roleQuota = accNeedsVerify
                      ? null
                      : resolveRoleQuota(effectiveAccStatus?.quota_buckets, effectiveModel)

                    const accountDisplayLabel = boundAccount
                      ? (boundAccount.is_default ? '本机默认' : boundAccount.label)
                      : roleEngine?.supports_multi_account
                        ? '本机默认'
                        : roleEngine?.status.account_tier || (roleEngine?.status.connected ? '本机默认' : null)

                    const targetAccountId = role.runtime.account_id || boundAccount?.id || 'default'

                    // 角色名与引擎名一致时不重复显示引擎标签
                    const showEngineTag =
                      role.name.trim().toLowerCase() !== badge.name.trim().toLowerCase()

                    // 仅在有真实自定义职责时展示摘要，不再用「纯原生模式」填满空白
                    const customDuty = role.runtime.instructions?.trim()
                      || (role.description && role.description.trim() !== (roleEngine?.tagline || '').trim()
                        ? role.description.trim()
                        : '')

                    const modelDisplay = role.runtime.model || 'CLI 默认'
                    const thoughtDisplay = formatThoughtLabel(role.runtime.thought_level)

                    const useBrandIcon =
                      !role.avatar
                      || Boolean(parseAcpAvatarEngine(role.avatar))
                      || LEGACY_ACP_EMOJI_AVATARS.has(role.avatar.trim())

                    return (
                      <article key={role.id} className="acp-role-card">
                        <div className="acp-role-card-top">
                          <div className="acp-role-card-identity">
                            <div className="acp-role-avatar">
                              {useBrandIcon ? (
                                <AcpEngineIcon
                                  engineId={parseAcpAvatarEngine(role.avatar) || role.runtime.engine}
                                  size={20}
                                />
                              ) : (
                                <span>{role.avatar}</span>
                              )}
                            </div>
                            <div className="acp-role-card-text">
                              <div className="acp-role-title-line">
                                <span className="acp-role-name" title={role.name}>{role.name}</span>
                                {showEngineTag && (
                                  <span className="acp-engine-badge">{badge.name}</span>
                                )}
                              </div>
                              <div className="acp-role-model-line" title={`${modelDisplay}${thoughtDisplay ? ` · ${thoughtDisplay}` : ''}`}>
                                <span className="acp-role-model-name">{modelDisplay}</span>
                                {thoughtDisplay && (
                                  <>
                                    <span className="acp-role-model-sep">·</span>
                                    <span className="acp-role-thought">{thoughtDisplay}</span>
                                  </>
                                )}
                              </div>
                              {customDuty && (
                                <div className="acp-role-brief" title={customDuty}>
                                  {customDuty}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="acp-role-actions acp-role-card-actions">
                            <button
                              type="button"
                              className="acp-btn acp-btn-icon acp-btn-soft"
                              style={{ width: 28, height: 28 }}
                              onClick={() => handleOpenEditRole(role)}
                              title="编辑角色"
                            >
                              <Pencil size={13} />
                            </button>
                            <button
                              type="button"
                              className="acp-btn acp-btn-danger-ghost"
                              onClick={() => void handleDeleteRole(role)}
                              title="删除角色"
                            >
                              <Trash2 size={13.5} />
                            </button>
                          </div>
                        </div>

                        <div className="acp-role-card-foot">
                          {accountDisplayLabel ? (
                            <button
                              type="button"
                              className={`acp-role-account-link ${accNeedsVerify ? 'is-warn' : ''}`}
                              onClick={() => jumpToAccount(role.runtime.engine, targetAccountId)}
                              title={
                                accNeedsVerify
                                  ? '该绑定账号需要验证，点击前往定位处理'
                                  : roleQuota
                                    ? formatRoleQuotaTooltip(accountDisplayLabel, roleQuota)
                                    : `${accountDisplayLabel}（点击定位该账号并查看全部模型池额度）`
                              }
                            >
                              <span className="acp-role-account-name">{accountDisplayLabel}</span>
                              {accNeedsVerify ? (
                                <span className="acp-role-account-warn">需验证</span>
                              ) : roleQuota ? (
                                <span className="acp-role-account-quota">
                                  <QuotaRing percent={roleQuota.bucket.remaining_percent} size={14} />
                                  <span>{roleQuota.bucket.remaining_percent}%</span>
                                </span>
                              ) : null}
                            </button>
                          ) : (
                            <span />
                          )}

                          <span className="acp-role-perm-label">{permLabel}</span>
                        </div>
                      </article>
                    )
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {/* Tab 2：引擎与账号（容器查询自适应：宽/中屏左右分栏，窄屏自动切为顶部横滑引擎条 + 全宽详情） */}
        {activeTab === 'engines' && (
          <div className="acp-md-layout">
            <aside className="acp-md-rail" aria-label="本机 ACP 引擎列表">
              {engines.map((engine) => {
                const eff = getEffectiveEngineState(engine)
                const isSelected = selectedEngine?.id === engine.id
                const isProbing = Boolean(probingIds[engine.id]) || probingAll
                const isAwaiting = awaitingLoginTarget?.engineId === engine.id
                const modelCount = eff.primaryStatus.catalog?.models?.length || 0

                const dotCls = isAwaiting
                  ? 'is-installed'
                  : eff.anyNeedsVerify || eff.effectiveAuthRequired
                    ? 'is-auth'
                    : eff.anyConnected
                      ? 'is-ready'
                      : eff.hasConnectionError
                        ? 'is-error'
                        : engine.status.installed
                          ? 'is-installed'
                          : 'is-missing'

                // 多账号引擎只表达可用账号数量与告警，不拼凑跨池最低百分比
                const subLine = isAwaiting
                  ? '等待完成登录…'
                  : isProbing && !eff.anyConnected
                    ? '探测中…'
                    : engine.supports_multi_account && engine.status.installed
                      ? eff.verifyCount > 0
                        ? `${eff.readyAccounts.length}/${eff.accounts.length} 账号 · ${eff.verifyCount} 需验证`
                        : eff.readyAccounts.length === eff.accounts.length
                          ? `${eff.accounts.length} 账号可用`
                          : `${eff.readyAccounts.length}/${eff.accounts.length} 账号可用`
                      : eff.anyConnected
                        ? eff.singlePoolBucket
                          ? `${formatQuotaWindowName(eff.singlePoolBucket)} ${eff.singlePoolBucket.remaining_percent}%`
                          : `${modelCount} 模型 · ${engine.role_count} 角色`
                        : eff.effectiveAuthRequired
                          ? '需官方登录'
                          : eff.hasConnectionError
                            ? '连接异常'
                            : engine.status.installed
                              ? '已安装'
                              : '未安装'

                return (
                  <button
                    key={engine.id}
                    type="button"
                    className={`acp-md-rail-item ${isSelected ? 'is-active' : ''}`}
                    onClick={() => handleSelectEngine(engine.id)}
                  >
                    <div className="acp-md-rail-icon">
                      <AcpEngineIcon engineId={engine.id} size={18} />
                    </div>
                    <div className="acp-md-rail-body">
                      <div className="acp-md-rail-name-row">
                        <span className="acp-md-rail-name">{engine.name}</span>
                        {engine.status.cli_version && (
                          <span className="acp-md-rail-ver">v{engine.status.cli_version}</span>
                        )}
                      </div>
                      <div className="acp-md-rail-sub">{subLine}</div>
                    </div>
                    <div className="acp-md-rail-trail">
                      {isProbing ? (
                        <Loader2 size={11} className="spin" />
                      ) : (
                        <span className={`acp-account-dot ${dotCls}`} />
                      )}
                    </div>
                  </button>
                )
              })}

              <button
                type="button"
                className="acp-md-rail-add"
                onClick={() => setCustomModalOpen(true)}
              >
                <Plus size={13} />
                <span>自定义 CLI 引擎</span>
              </button>
            </aside>

            {selectedEngine && renderSelectedEngineDetail(selectedEngine)}
          </div>
        )}

        <AcpRoleEditorModal
          open={roleModalOpen}
          engines={engines}
          presets={presets}
          initialEngineId={roleModalEngineId}
          initialAccountId={roleModalAccountId}
          editingRole={editingRole}
          onClose={() => setRoleModalOpen(false)}
          onSaved={(role) => void handleRoleSaved(role)}
          onEngineUpdated={(updated) => {
            setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
          }}
        />

        <AcpCustomEngineModal
          open={customModalOpen}
          onClose={() => setCustomModalOpen(false)}
          onAdded={(added) => {
            setEngines((prev) => [...prev, added])
            handleSelectEngine(added.id)
            handleSelectTab('engines')
            showToast(`已添加自定义引擎「${added.name}」`)
          }}
        />
      </div>
    </div>
  )
}
