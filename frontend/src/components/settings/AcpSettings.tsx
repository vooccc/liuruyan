/**
 * 设置 → ACP 原生智能体工作区。
 *
 * 定位（与「算力账号」彻底隔离）：
 * - 直接以官方 Agent Client Protocol (ACP) 驱动本机官方 CLI：
 *   Antigravity (`agy acp`) / Claude Code / Codex / Gemini CLI / 自定义 CLI。
 * - 复用官方登录态与自带工具链，不抽取 OAuth 凭据、不篡改官方系统提示词、零风控。
 * - 支持同一引擎创建多个不同职责的工作角色，直接参与单聊与议事厅。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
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
  Sparkles,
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

function QuotaRing({ percent }: { percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent))
  const r = 7.4
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - clamped / 100)
  const tone = clamped >= 50 ? 'is-healthy' : clamped >= 20 ? 'is-warn' : 'is-low'
  return (
    <svg
      className={`acp-quota-ring ${tone}`}
      width="18"
      height="18"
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

  // 单池单账号引擎（如 Codex 的 5h + 周限额）：横向双列小卡平铺，紧凑且与 Antigravity 圆环体系完全一致
  if (compactSingleGroup && groupOrder.length === 1) {
    const items = groupMap.get(groupOrder[0]) || []
    return (
      <div className={`acp-quota-flat-grid ${items.length === 1 ? 'is-one' : ''}`}>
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
    <div className={`acp-quota-grid ${groupOrder.length === 1 ? 'is-single' : ''}`}>
      {groupOrder.map((groupKey) => {
        const items = groupMap.get(groupKey) || []
        const isGemini = groupKey.toLowerCase().includes('gemini')
        const isClaude = groupKey.toLowerCase().includes('claude')
        return (
          <div key={groupKey} className="acp-quota-group">
            <div className="acp-quota-group-head">
              {isGemini && <GeminiColor size={12.5} style={{ flexShrink: 0, display: 'block' }} />}
              {isClaude && <ClaudeColor size={12.5} style={{ flexShrink: 0, display: 'block' }} />}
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
  const anyConnected = engine.status.connected || readyAccounts.length > 0
  const primaryStatus = engine.status.connected
    ? engine.status
    : (readyAccounts[0]?.status || engine.status)
  const effectiveAuthRequired = !anyConnected && (
    accounts.length > 0
      ? accounts.some((a) => a.status.auth_required)
      : engine.status.auth_required
  )
  return {
    anyConnected,
    primaryStatus,
    effectiveAuthRequired,
  }
}

// 进程内最近一次 ACP 概览快照：切换设置 Tab 再切回时零白屏秒开，后台静默刷新最新状态
let _cachedAcpOverview: {
  engines: AcpEngineRow[]
  roles: AcpRoleRecord[]
  presets: AcpInstructionPreset[]
} | null = null

export default function AcpSettings() {
  const [engines, setEngines] = useState<AcpEngineRow[]>(() => _cachedAcpOverview?.engines || [])
  const [roles, setRoles] = useState<AcpRoleRecord[]>(() => _cachedAcpOverview?.roles || [])
  const [presets, setPresets] = useState<AcpInstructionPreset[]>(() => _cachedAcpOverview?.presets || [])
  const [loading, setLoading] = useState(() => _cachedAcpOverview === null)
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
  const [editingRole, setEditingRole] = useState<AcpRoleRecord | null>(null)
  const [customModalOpen, setCustomModalOpen] = useState(false)

  const autoProbedRef = useRef(false)
  const toastTimerRef = useRef<number | null>(null)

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
  }, [])

  useEffect(() => {
    if (!loading && engines.length > 0) {
      _cachedAcpOverview = { engines, roles, presets }
    }
  }, [loading, engines, roles, presets])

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
      return nextEngines
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
      return []
    } finally {
      setLoading(false)
    }
  }, [])

  // 首屏立即渲染快检结果，随后后台无感探测所有已安装但尚未探测的引擎及多账号隔离档案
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

  // 当后端正在异步拉取 Antigravity 剩余额度（~10s）时，轻量静默轮询一次快照让圆环自动浮现，无需手动点刷新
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

  // 点击「官方登录 / 切换账号」后自动检测：
  // - 首次未登录：3s 轮询 + 窗口聚焦即检，登录成功自动转就绪；
  // - 切换 / 重登（原本已连接）：避免 3 秒后被旧登录态误判完成，改为等你完成授权切回窗口（或点「已完成，立即检测」）再刷新探测。
  useEffect(() => {
    if (!awaitingLoginTarget) return undefined
    let stopped = false
    let inFlight = false
    const deadline = Date.now() + 5 * 60 * 1000 // 最长自动等待 5 分钟
    const { engineId, accountId, label, wasConnected, startedAt } = awaitingLoginTarget

    const checkOnce = async (fromFocus: boolean) => {
      if (stopped || inFlight) return
      if (Date.now() > deadline) {
        setAwaitingLoginTarget(null)
        return
      }
      if (wasConnected) {
        // 切号场景只在切回窗口且已过 3 秒后触发，避免在浏览器刚打开时拿旧登录态提前结束等待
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

  // 点击「前往验证 / 复制链接」后，等用户在浏览器完成 Google 验证切回应用窗口时自动触发一次强制刷新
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
      showToast(`已创建隔离账号「${res.account.label}」，点右侧「登录」即可独立授权`, 'success')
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

  const handleOpenCreateRole = (engineId?: string) => {
    setEditingRole(null)
    setRoleModalEngineId(engineId)
    setRoleModalOpen(true)
  }

  const handleOpenEditRole = (role: AcpRoleRecord) => {
    setEditingRole(role)
    setRoleModalEngineId(role.runtime.engine)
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

  const connectedCount = engines.filter((e) => getEffectiveEngineState(e).anyConnected).length
  const installedCount = engines.filter((e) => e.status.installed).length

  if (loading) {
    return (
      <div className="acp-page">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 24, color: 'var(--text-secondary)', fontSize: 13 }}>
          <Loader2 size={15} className="spin" />
          <span>正在检测本机 ACP 官方引擎…</span>
        </div>
      </div>
    )
  }

  return (
    <div className="acp-page">
      {/* 顶部工作区头 */}
      <header className="acp-hero">
        <div className="acp-hero-left">
          <div className="acp-hero-title-row">
            <h2 className="acp-hero-title">ACP 原生智能体</h2>
            <span className="acp-hero-pill">
              {connectedCount} 已就绪 · {installedCount} / {engines.length} 已安装
            </span>
            {roles.length > 0 && (
              <span className="acp-hero-pill">
                {roles.length} 个工作角色
              </span>
            )}
          </div>
          <p className="acp-hero-sub">
            通过官方 Agent Client Protocol 将 Antigravity、Claude Code、Codex、Gemini CLI 接入为柳如烟的原生工作角色，
            直接参与单聊与议事厅并行协作。
          </p>
          <div className="acp-compliance-strip">
            <ShieldCheck size={13.5} />
            <span>原厂 CLI 直连 · 沿用本机官方登录与原生工具 · 不提取凭据、不替换官方系统提示词，与「算力账号」完全隔离</span>
          </div>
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
            <span>新建 ACP 角色</span>
          </button>
        </div>
      </header>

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

      {/* 区块一：官方 ACP 引擎矩阵 */}
      <section className="acp-section">
        <div className="acp-section-head">
          <div className="acp-section-title-group">
            <h3 className="acp-section-title">本机 ACP 引擎</h3>
            <span className="acp-section-hint">同一引擎可创建多个不同职责的工作角色</span>
          </div>
          <button
            type="button"
            className="acp-btn acp-btn-sm acp-btn-soft"
            onClick={() => setCustomModalOpen(true)}
          >
            <Plus size={13} />
            <span>自定义 CLI 引擎</span>
          </button>
        </div>

        <div className="acp-engine-grid">
          {engines.map((engine) => {
            const st = engine.status
            const { anyConnected, primaryStatus, effectiveAuthRequired } = getEffectiveEngineState(engine)
            const isAwaitingLogin = awaitingLoginTarget?.engineId === engine.id
            const isProbing = Boolean(probingIds[engine.id]) || probingAll
            const detailsOpen = Boolean(expandedDetails[engine.id])
            const modelCount = primaryStatus.catalog?.models?.length || 0
            const thoughtCount = primaryStatus.catalog?.thought_levels?.length || 0
            const accounts = engine.accounts || []
            const showMultiAccountPanel = Boolean(engine.supports_multi_account && st.installed)

            const pillClass = isAwaitingLogin
              ? 'is-installed'
              : anyConnected
                ? 'is-ready'
                : effectiveAuthRequired
                  ? 'is-auth'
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
                    : st.installed
                      ? '已安装'
                      : '未安装'

            return (
              <article
                key={engine.id}
                className={`acp-engine-card ${anyConnected ? 'is-connected' : ''}`}
              >
                <div className="acp-engine-top">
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
                      </div>
                      <p className="acp-engine-tagline">{engine.tagline}</p>
                    </div>
                  </div>

                  <span className={`acp-status-pill ${pillClass}`}>
                    {isProbing || isAwaitingLogin ? (
                      <Loader2 size={10} className="spin" />
                    ) : (
                      <span className="acp-status-dot" />
                    )}
                    <span>{pillLabel}</span>
                  </span>
                </div>

                {/* 已登录账号 / 套餐 / 额度摘要（单账号引擎展示简版 + 环形额度卡；多账号引擎由下方账号列表展示） */}
                {!showMultiAccountPanel && st.connected && (st.account_label || st.account_tier || (st.quota_buckets && st.quota_buckets.length > 0) || st.quota_refreshing) && (
                  <div className={`acp-account-strip ${(st.quota_buckets && st.quota_buckets.length > 0) || st.quota_refreshing ? 'has-quota' : ''}`}>
                    <div className="acp-account-main">
                      <Check size={12} className="acp-account-check" />
                      <span className="acp-account-label-text">{st.account_label || '已通过官方认证'}</span>
                      {st.account_tier && (
                        <span className="acp-tier-pill">{st.account_tier}</span>
                      )}
                      {st.quota_refreshing && st.quota_buckets && st.quota_buckets.length > 0 && (
                        <Loader2 size={10.5} className="spin acp-quota-group-spin" />
                      )}
                    </div>
                    {((st.quota_buckets && st.quota_buckets.length > 0) || st.quota_refreshing) && (
                      <AcpQuotaPanel
                        buckets={st.quota_buckets || []}
                        refreshing={Boolean(st.quota_refreshing)}
                        compactSingleGroup
                      />
                    )}
                  </div>
                )}

                {/* 多账号隔离面板（Antigravity 官方 --gemini-dir 目录隔离，零凭据提取） */}
                {showMultiAccountPanel && (
                  <div className="acp-accounts-box">
                    <div className="acp-accounts-head">
                      <span className="acp-accounts-title">
                        <Users size={12} />
                        <span>账号档案 ({accounts.length})</span>
                      </span>
                      {addingAccountEngineId === engine.id ? (
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm acp-btn-soft"
                          style={{ height: 22, padding: '0 8px', fontSize: 11 }}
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
                          className="acp-btn acp-btn-sm acp-btn-soft"
                          style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                          onClick={() => {
                            setAddingAccountEngineId(engine.id)
                            setNewAccountLabel('')
                          }}
                        >
                          <Plus size={11} />
                          <span>添加账号</span>
                        </button>
                      )}
                    </div>

                    {addingAccountEngineId === engine.id && (
                      <div className="acp-account-add-row">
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
                          placeholder="输入区分备注，如：工作号 / 备用号"
                          maxLength={40}
                          autoFocus
                        />
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm acp-btn-primary"
                          style={{ height: 28, padding: '0 10px' }}
                          disabled={!newAccountLabel.trim() || creatingAccount}
                          onClick={() => void handleCreateAccount(engine)}
                        >
                          {creatingAccount ? <Loader2 size={11} className="spin" /> : '创建'}
                        </button>
                      </div>
                    )}

                    <div className="acp-accounts-list">
                      {accounts.map((acc) => {
                        const accSt = acc.status
                        const accKey = `${engine.id}:${acc.id}`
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
                          <div key={acc.id} className={`acp-account-item ${accNeedsVerify ? 'is-verify-required' : ''}`}>
                            <div className="acp-account-item-head">
                              <div className="acp-account-item-top">
                                <span className={`acp-account-dot ${dotCls}`} />
                                <span className="acp-account-item-label">{acc.label}</span>
                                {accNeedsVerify && (
                                  <span className="acp-verify-pill">需验证账号</span>
                                )}
                                {accSt.account_tier && (
                                  <span className="acp-tier-pill">{accSt.account_tier}</span>
                                )}
                                {accountEmailHint && (
                                  <span
                                    className="acp-account-email"
                                    title={accountEmailHint}
                                  >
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

                              <div className="acp-account-item-actions">
                                <button
                                  type="button"
                                  className="acp-btn acp-btn-icon acp-btn-soft"
                                  style={{ width: 24, height: 24 }}
                                  disabled={accProbing}
                                  onClick={() => void handleProbeAccount(engine.id, acc)}
                                  title="刷新该账号登录态与额度"
                                >
                                  {accProbing ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
                                </button>
                                <button
                                  type="button"
                                  className={`acp-btn acp-btn-sm ${!accSt.connected ? 'acp-btn-primary' : 'acp-btn-soft'}`}
                                  style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                                  onClick={() => void handleLoginAccount(engine, acc)}
                                  title={accSt.connected ? '重新登录或切换该目录的官方账号' : '在终端中登录该账号'}
                                >
                                  <LogIn size={11} />
                                  <span>{accSt.connected ? '重登' : '登录'}</span>
                                </button>
                                {!acc.is_default && (
                                  <button
                                    type="button"
                                    className="acp-btn acp-btn-danger-ghost"
                                    style={{ width: 24, height: 24 }}
                                    onClick={() => void handleDeleteAccount(engine, acc)}
                                    title="删除该隔离账号档案"
                                  >
                                    <Trash2 size={11.5} />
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

                {isAwaitingLogin && (
                  <div className="acp-notice-inline" style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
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
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                      {awaitingLoginTarget?.wasConnected && (
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm acp-btn-primary"
                          style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                          onClick={() => void handleConfirmReloginCheck()}
                        >
                          已完成，立即检测
                        </button>
                      )}
                      <button
                        type="button"
                        className="acp-btn acp-btn-sm acp-btn-soft"
                        style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                        onClick={() => setAwaitingLoginTarget(null)}
                      >
                        停止等待
                      </button>
                    </div>
                  </div>
                )}

                {/* 能力摘要 chips */}
                <div className="acp-engine-meta">
                  {anyConnected && modelCount > 0 && (
                    <span className="acp-meta-chip">
                      <Sparkles size={11} />
                      <span>{modelCount} 个原生模型</span>
                    </span>
                  )}
                  {anyConnected && thoughtCount > 0 && (
                    <span className="acp-meta-chip">思考强度可调</span>
                  )}
                  {primaryStatus.capabilities?.resume_session && (
                    <span className="acp-meta-chip">断线续接</span>
                  )}
                  {primaryStatus.capabilities?.steering && (
                    <span className="acp-meta-chip">支持实时插话</span>
                  )}
                  {engine.role_count > 0 && (
                    <span className="acp-meta-chip">已建 {engine.role_count} 个角色</span>
                  )}
                </div>

                {/* 需登录或异常提示（克制简洁，不堆红框） */}
                {effectiveAuthRequired && (
                  <div className="acp-notice-inline is-amber">
                    {st.auth_message && st.auth_message.includes('migrate to the Antigravity')
                      ? 'Google 个人账号已统一迁移至 Antigravity，建议直接使用 Antigravity 卡片；企业 / GCP 账号可完成登录后使用。'
                      : `尚未登录官方账号。点击下方「官方登录」在终端完成授权，柳如烟不触碰任何凭据。`}
                  </div>
                )}

                {!st.installed && (
                  <div className="acp-install-cmd" title={engine.install_hint}>
                    <code>{engine.install_hint}</code>
                    <button
                      type="button"
                      className="acp-btn acp-btn-icon acp-btn-soft"
                      style={{ width: 24, height: 24 }}
                      onClick={() => handleCopyInstall(engine)}
                      title="复制安装命令"
                    >
                      {copiedCmdId === engine.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  </div>
                )}

                {st.installed && st.error && !effectiveAuthRequired && !anyConnected && (
                  <div className="acp-notice-inline">{st.error}</div>
                )}

                {/* 可折叠技术细节 */}
                {detailsOpen && (
                  <div className="acp-engine-details">
                    <div>启动命令：<code>{engine.primary_command}</code></div>
                    {st.resolved_command && (
                      <div>解析路径：<code>{st.resolved_command}</code></div>
                    )}
                    <div>登录命令：<code>{engine.login_command_display}</code></div>
                    {st.installed && st.connected && (
                      <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm"
                          style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                          onClick={() => void handleOfficialLogin(engine)}
                        >
                          <LogIn size={11} />
                          <span>切换 / 重新登录</span>
                        </button>
                      </div>
                    )}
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

                {/* 底部操作栏 */}
                <div className="acp-engine-foot">
                  <div className="acp-engine-foot-left">
                    {st.installed && (
                      <button
                        type="button"
                        className="acp-btn acp-btn-sm acp-btn-soft"
                        onClick={() => void handleProbeOne(engine.id)}
                        disabled={isProbing}
                        title="重新探测登录态与原生模型列表"
                      >
                        {isProbing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                        <span>刷新</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="acp-btn acp-btn-sm acp-btn-soft"
                      onClick={() =>
                        setExpandedDetails((prev) => ({ ...prev, [engine.id]: !prev[engine.id] }))
                      }
                    >
                      {detailsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      <span>详情</span>
                    </button>
                    {!engine.builtin && (
                      <button
                        type="button"
                        className="acp-btn acp-btn-danger-ghost"
                        onClick={() => void handleDeleteCustomEngine(engine)}
                        title="删除自定义引擎"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>

                  <div className="acp-engine-foot-right">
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
                    {st.installed && (
                      <button
                        type="button"
                        className={`acp-btn acp-btn-sm ${anyConnected ? 'acp-btn-primary' : ''}`}
                        onClick={() => handleOpenCreateRole(engine.id)}
                      >
                        <Plus size={12.5} />
                        <span>创建角色</span>
                      </button>
                    )}
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      </section>

      {/* 区块二：我的 ACP 工作角色 */}
      <section className="acp-section">
        <div className="acp-section-head">
          <div className="acp-section-title-group">
            <h3 className="acp-section-title">我的 ACP 工作角色</h3>
            <span className="acp-section-hint">创建后自动出现在单聊角色列表与议事厅选人面板</span>
          </div>
          {roles.length > 0 && (
            <button
              type="button"
              className="acp-btn acp-btn-sm"
              onClick={() => handleOpenCreateRole()}
            >
              <Plus size={12.5} />
              <span>新增角色</span>
            </button>
          )}
        </div>

        {roles.length === 0 ? (
          <div className="acp-roles-empty">
            <div className="acp-roles-empty-title">还没有创建 ACP 工作角色</div>
            <div className="acp-roles-empty-sub">
              点击上方任意引擎卡片的「创建角色」，即可把它接入为正式角色——可以给同一个引擎配置不同工作职责（例如「架构评审」「工程实现」「严格审校」），拉进议事厅并行盲答或在独立 Worktree 沙箱里写代码。
            </div>
            <button
              type="button"
              className="acp-btn acp-btn-primary"
              onClick={() => handleOpenCreateRole()}
            >
              <UserPlus size={13.5} />
              <span>立即创建第一个 ACP 角色</span>
            </button>
          </div>
        ) : (
          <div className="acp-role-list">
            {roles.map((role) => {
              const badge = getAcpEngineBadgeMeta(role.runtime.engine)
              const permLabel = role.runtime.permission_mode
                ? PERM_BADGE_LABELS[role.runtime.permission_mode]
                : '跟随会话权限'
              const roleEngine = engines.find((e) => e.id === role.runtime.engine)
              const boundAccount = role.runtime.account_id
                ? roleEngine?.accounts?.find((a) => a.id === role.runtime.account_id)
                : null

              const useBrandIcon =
                !role.avatar
                || Boolean(parseAcpAvatarEngine(role.avatar))
                || LEGACY_ACP_EMOJI_AVATARS.has(role.avatar.trim())

              return (
                <div key={role.id} className="acp-role-row">
                  <div className="acp-role-avatar">
                    {useBrandIcon ? (
                      <AcpEngineIcon engineId={parseAcpAvatarEngine(role.avatar) || role.runtime.engine} size={22} />
                    ) : (
                      <span>{role.avatar}</span>
                    )}
                  </div>
                  <div className="acp-role-body">
                    <div className="acp-role-title-line">
                      <span className="acp-role-name">{role.name}</span>
                      <span className="acp-engine-badge">
                        <AcpEngineIcon engineId={role.runtime.engine} size={12} />
                        <span>ACP · {badge.name}</span>
                      </span>
                    </div>
                    <div className="acp-role-brief">
                      {role.runtime.instructions
                        ? role.runtime.instructions
                        : role.description || '纯原生模式（零附加提示词）'}
                    </div>
                    <div className="acp-role-chips">
                      {boundAccount && !boundAccount.is_default && (
                        <span className="acp-meta-chip">
                          账号：{boundAccount.label}
                        </span>
                      )}
                      <span className="acp-meta-chip">
                        模型：{role.runtime.model || 'CLI 默认'}
                      </span>
                      {role.runtime.thought_level && (
                        <span className="acp-meta-chip">
                          思考：{role.runtime.thought_level}
                        </span>
                      )}
                      <span className="acp-meta-chip">{permLabel}</span>
                    </div>
                  </div>
                  <div className="acp-role-actions">
                    <button
                      type="button"
                      className="acp-btn acp-btn-icon acp-btn-soft"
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
              )
            })}
          </div>
        )}
      </section>

      <AcpRoleEditorModal
        open={roleModalOpen}
        engines={engines}
        presets={presets}
        initialEngineId={roleModalEngineId}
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
          showToast(`已添加自定义引擎「${added.name}」`)
        }}
      />
    </div>
  )
}
