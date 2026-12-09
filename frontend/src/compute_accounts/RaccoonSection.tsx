import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  CalendarCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Trash2,
  UserRound,
  Zap,
} from 'lucide-react'
import { API_BASE } from '../api/base'
import { MODELS_CATALOG_CHANGED_EVENT } from '../api/chat'
import { getRuntime } from '../runtime'
import {
  deleteAccount,
  getAccountQuota,
  getEnabledModels,
  listAccounts,
  listChannelModels,
  setEnabledModels,
  setPrimaryAccount,
  syncChannelModels,
  testConnection,
  toggleAccount,
} from './api'
import type {
  AccountQuotaResult,
  ComputeAccountItem,
  ConnectionTestResult,
  ModelCatalogItem,
} from './types'

const PREFIX = `${API_BASE}/api/compute-accounts/raccoon`
const RACCOON_PORTAL_URL = 'https://xiaohuanxiong.com'

export function RaccoonLogoIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="48 16 204 168" aria-hidden="true">
      <path
        fill="#ffffff"
        d="M244.52,103.68l-22-22A5.42,5.42,0,0,1,221,77.13l3.92-28.95a8.31,8.31,0,0,0-8.23-9.42H195.4a12.37,12.37,0,0,0-12.14,9.58,3.92,3.92,0,0,1-3.79,3H120.53a3.92,3.92,0,0,1-3.79-3,12.37,12.37,0,0,0-12.14-9.58H83.33a8.31,8.31,0,0,0-8.23,9.42L79,77.13a5.42,5.42,0,0,1-1.53,4.54l-22,22a15.09,15.09,0,0,0,0,21.31l33.18,33.19A10.43,10.43,0,0,0,96,161.24H204a10.43,10.43,0,0,0,7.38-3.06L244.52,125A15.09,15.09,0,0,0,244.52,103.68Z"
      />
      <path
        fill="#192842"
        d="M161.65,110.58a4.23,4.23,0,0,0-2.79-7.41H141.14a4.23,4.23,0,0,0-2.79,7.41l6.12,5.36a8.38,8.38,0,0,0,11.06,0Z"
      />
      <path
        fill="#192842"
        d="M211.33,70.49l2.52-18.59a3.49,3.49,0,0,0-3.46-4H197.21a3.49,3.49,0,0,0-2.47,6Z"
      />
      <path
        fill="#192842"
        d="M88.61,70.49,105.2,53.9a3.49,3.49,0,0,0-2.47-6H89.55a3.5,3.5,0,0,0-3.46,4Z"
      />
      <path
        fill="#192842"
        d="M234.77,108.45,192.36,66.12a14.93,14.93,0,0,0-10.56-4.37H164.55a13.25,13.25,0,0,0-8.13,2.79l-4.19,3.26a3.63,3.63,0,0,1-4.46,0l-4.19-3.26a13.25,13.25,0,0,0-8.13-2.79H118.2a14.93,14.93,0,0,0-10.56,4.37L65.23,108.45a8.32,8.32,0,0,0,0,11.75L94,148.94a6.61,6.61,0,0,0,4.68,1.94H121.8l-16.64-16.64a6.73,6.73,0,0,1,0-9.52l39.45-39.43a7.63,7.63,0,0,1,10.78,0l31.48,31.47-34.13,34.12h14.65l26.8-26.8.65.64a6.73,6.73,0,0,1,0,9.52L178.2,150.88h23.14a6.61,6.61,0,0,0,4.68-1.94l28.75-28.74A8.32,8.32,0,0,0,234.77,108.45ZM118.36,93.26a5.48,5.48,0,1,1,5.48-5.48A5.49,5.49,0,0,1,118.36,93.26Zm63.28,0a5.48,5.48,0,1,1,5.48-5.48A5.48,5.48,0,0,1,181.64,93.26Z"
      />
    </svg>
  )
}

interface Props {
  onAccountsChanged: () => void
}

function getQuotaLevel(pct: number | null | undefined): 'ok' | 'warn' | 'danger' | 'idle' {
  if (pct === null || pct === undefined) return 'idle'
  if (pct <= 15) return 'danger'
  if (pct <= 40) return 'warn'
  return 'ok'
}

function formatRateNum(rate: number): string {
  return Number.isInteger(rate) ? String(rate) : String(Number(rate.toFixed(2)))
}

function renderMultiplierBadge(m: ModelCatalogItem) {
  const rate = typeof m.multiplier === 'number' && Number.isFinite(m.multiplier) ? m.multiplier : null
  const orig = typeof m.original_multiplier === 'number' && Number.isFinite(m.original_multiplier) ? m.original_multiplier : null
  const status = m.billing_status
  if (status === 'limited_free' || rate === 0) {
    const tip = orig && orig > 0 ? `限时免费（原价 ${formatRateNum(orig)} 倍）` : '限时免费（0 倍消耗）'
    return (
      <span className="ca-tier-tag tag-pro" title={tip}>
        限免中
      </span>
    )
  }
  if (rate === null) return null
  const rateText = `${formatRateNum(rate)} 倍`
  const cls = rate <= 0.3 ? 'tag-med' : rate >= 1 ? 'tag-claude' : 'tag-high'
  const tip = orig && orig !== rate ? `原价 ${formatRateNum(orig)} 倍 · ${m.billing_status_note || ''}` : `积分消耗倍率 ${rateText}`
  return (
    <>
      {status === 'discount' && (
        <span className="ca-tier-tag tag-pro" title={tip}>
          限时折扣
        </span>
      )}
      <span className={`ca-tier-tag ${cls}`} title={tip}>
        {rateText}
      </span>
    </>
  )
}

export function RaccoonSection({ onAccountsChanged }: Props) {
  const [accounts, setAccounts] = useState<ComputeAccountItem[]>([])
  const [models, setModels] = useState<ModelCatalogItem[]>([])
  const [enabledKeys, setEnabledKeys] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null)
  const [modelsExpanded, setModelsExpanded] = useState(true)
  const [modelSearch, setModelSearch] = useState('')

  const [startingLogin, setStartingLogin] = useState(false)
  const [loginSession, setLoginSession] = useState<{ loginId: string; authUrl: string; error?: string } | null>(null)
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false)

  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [checkinBanner, setCheckinBanner] = useState<{ ok: boolean; message: string; showPortal?: boolean } | null>(null)
  const [checkingInId, setCheckingInId] = useState<string | null>(null)
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [quotaMap, setQuotaMap] = useState<Record<string, AccountQuotaResult>>({})
  const [quotaLoadingId, setQuotaLoadingId] = useState<string | null>(null)

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg)
    window.setTimeout(() => setNotice(null), 3500)
  }, [])

  const openExternal = useCallback(async (url: string) => {
    try {
      const rt = await getRuntime()
      await rt.shell.openExternal(url)
    } catch {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [nextAccounts, nextModels, enabledList] = await Promise.all([
        listAccounts('raccoon'),
        listChannelModels('raccoon'),
        getEnabledModels('raccoon'),
      ])
      setAccounts(nextAccounts)
      setModels(nextModels)
      setEnabledKeys(new Set(enabledList ?? nextModels.map((m) => m.id)))
      const nextQuota: Record<string, AccountQuotaResult> = {}
      for (const a of nextAccounts) {
        if (a.quota) nextQuota[a.id] = a.quota
      }
      setQuotaMap((prev) => ({ ...prev, ...nextQuota }))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh().catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [refresh])

  useEffect(() => {
    if (!loginSession) return
    let cancelled = false
    const timer = window.setInterval(async () => {
      if (cancelled) return
      try {
        const response = await fetch(`${PREFIX}/login/poll/${encodeURIComponent(loginSession.loginId)}`)
        const result = await response.json()
        if (cancelled) return
        if (result.status === 'success') {
          setLoginSession(null)
          flashNotice('小浣熊账号已绑定并同步模型')
          window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
          await refresh()
          onAccountsChanged()
        } else if (result.status === 'error' || result.status === 'timeout' || result.status === 'cancelled') {
          setError(result.error || '小浣熊授权超时或已取消，请重新发起')
          setLoginSession(null)
        }
      } catch (err) {
        if (!cancelled) {
          setLoginSession((prev) => (prev ? { ...prev, error: err instanceof Error ? err.message : String(err) } : null))
        }
      }
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [loginSession, flashNotice, refresh, onAccountsChanged])

  const startLogin = async () => {
    setStartingLogin(true)
    setError(null)
    try {
      const response = await fetch(`${PREFIX}/login/start`, { method: 'POST' })
      const result = await response.json()
      if (!response.ok) throw new Error(result.detail || '无法启动授权')
      setLoginSession({ loginId: result.login_id, authUrl: result.auth_url })
      setCopiedAuthUrl(false)
      await openExternal(result.auth_url)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStartingLogin(false)
    }
  }

  const syncModels = async () => {
    setSyncing(true)
    setError(null)
    try {
      const result = await syncChannelModels('raccoon')
      setModels(result.models)
      const enabledList = await getEnabledModels('raccoon')
      setEnabledKeys(new Set(enabledList ?? result.models.map((m) => m.id)))
      flashNotice(result.message || `已同步 ${result.count} 款小浣熊模型`)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSyncing(false)
    }
  }

  const runTest = async () => {
    setTesting(true)
    setError(null)
    try {
      const res = await testConnection('raccoon')
      setTestResult(res)
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const handleCheckin = async (accountId: string) => {
    setCheckingInId(accountId)
    setError(null)
    try {
      const res = await fetch(`${PREFIX}/points/checkin?account_id=${encodeURIComponent(accountId)}`, {
        method: 'POST',
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || `续期检查失败 (${res.status})`)
      if (data.quota) {
        setQuotaMap((prev) => ({ ...prev, [accountId]: data.quota }))
      }
      setCheckinBanner({
        ok: Boolean(data.seven_day_active || data.claim_status === 'claimed'),
        message: data.message || '已同步今日积分状态',
        showPortal: Boolean(data.claimable || !data.seven_day_active),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setCheckingInId(null)
    }
  }

  const handleDelete = async (accountId: string) => {
    setDeletingId(accountId)
    setError(null)
    try {
      await deleteAccount('raccoon', accountId)
      await refresh()
      onAccountsChanged()
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeletingId(null)
    }
  }

  const handleTogglePool = async (accountId: string, enabled: boolean) => {
    setTogglingId(accountId)
    setAccounts((prev) => prev.map((a) => (a.id === accountId ? { ...a, enabled } : a)))
    try {
      await toggleAccount('raccoon', accountId, enabled)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      await refresh()
    } finally {
      setTogglingId(null)
    }
  }

  const handleSetPrimary = async (accountId: string) => {
    setSettingPrimaryId(accountId)
    try {
      await setPrimaryAccount('raccoon', accountId)
      await refresh()
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSettingPrimaryId(null)
    }
  }

  const handleLoadQuota = async (accountId: string, force: boolean) => {
    setQuotaLoadingId(accountId)
    try {
      const snap = await getAccountQuota('raccoon', accountId, force)
      setQuotaMap((prev) => ({ ...prev, [accountId]: snap }))
    } catch (err) {
      setQuotaMap((prev) => ({
        ...prev,
        [accountId]: { ok: false, error: err instanceof Error ? err.message : String(err) },
      }))
    } finally {
      setQuotaLoadingId(null)
    }
  }

  const saveModelSelection = async (next: Set<string>) => {
    setEnabledKeys(next)
    try {
      await setEnabledModels('raccoon', Array.from(next))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      flashNotice('模型配置已保存')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    if (!q) return models
    return models.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
  }, [models, modelSearch])

  const isConfigured = accounts.length > 0

  return (
    <>
      <header className="ca-compact-header">
        <div className="ca-compact-header-left">
          <div className="ca-header-icon-badge ca-logo-raccoon">
            <RaccoonLogoIcon size={26} />
          </div>
          <div className="ca-compact-header-info">
            <div className="ca-compact-title-row">
              <h1 className="ca-compact-title">小浣熊算力账号</h1>
              <span className={`ca-status-pill ${isConfigured ? 'active' : 'unconfigured'}`}>
                <span className="ca-pulse-dot" />
                {isConfigured ? '已接入 · 官方网关' : '未配置'}
              </span>
              {testResult?.ok && (
                <span className="ca-latency-pill">
                  <Zap size={11} /> {testResult.latency_ms}ms
                </span>
              )}
              {notice && (
                <span className="ca-save-pill">
                  <Check size={11} /> {notice}
                </span>
              )}
            </div>
            <span className="ca-compact-subtitle">
              商汤小浣熊官方网关 · 独立积分池 · 12/9 起每日 24:00 前需在官网或客户端手动领取（领后 7 天有效）
            </span>
          </div>
        </div>

        <div className="ca-compact-header-actions">
          <button
            type="button"
            className="ca-btn ca-btn-primary ca-btn-sm"
            onClick={() => void startLogin()}
            disabled={startingLogin || !!loginSession}
          >
            {startingLogin ? <Loader2 size={13} className="animate-spin" /> : <UserRound size={13} />}
            {loginSession ? '等待授权…' : '浏览器登录'}
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            onClick={() => void syncModels()}
            disabled={syncing || !isConfigured}
          >
            <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} />
            {syncing ? '同步中…' : '同步模型'}
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            onClick={() => void runTest()}
            disabled={testing || !isConfigured}
          >
            <Zap size={13} />
            {testing ? '测速中…' : '测速'}
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            title="打开小浣熊网页端，在每日弹窗或「资源用量 → 积分明细」手动领取每日积分"
            onClick={() => void openExternal(RACCOON_PORTAL_URL)}
          >
            <ExternalLink size={13} />
            官网领积分
          </button>
        </div>
      </header>

      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>等待浏览器完成小浣熊官方授权…</span>
            </div>
            <button type="button" className="ca-btn ca-btn-ghost ca-btn-xs" onClick={() => setLoginSession(null)}>
              取消
            </button>
          </div>
          <p className="ca-wb-inline-sub">
            已在浏览器打开官方授权页，授权码仅通过本机 loopback 回调交换，不显示或写入日志。
          </p>
          <div className="ca-auth-step-actions">
            <button
              type="button"
              className="ca-btn ca-btn-secondary ca-btn-xs"
              onClick={() => void openExternal(loginSession.authUrl)}
            >
              <ExternalLink size={12} />
              重新打开授权页
            </button>
            <button
              type="button"
              className="ca-btn ca-btn-secondary ca-btn-xs"
              onClick={async () => {
                await navigator.clipboard.writeText(loginSession.authUrl)
                setCopiedAuthUrl(true)
                window.setTimeout(() => setCopiedAuthUrl(false), 1800)
              }}
            >
              {copiedAuthUrl ? <Check size={12} /> : <Copy size={12} />}
              {copiedAuthUrl ? '已复制' : '复制授权链接'}
            </button>
          </div>
          {loginSession.error && <div className="ca-wb-inline-error">{loginSession.error}</div>}
        </div>
      )}

      {error && (
        <div className="ca-test-alert err">
          <AlertCircle size={15} />
          <span className="ca-test-alert-text">{error}</span>
        </div>
      )}

      {checkinBanner && (
        <div className={`ca-test-alert ${checkinBanner.ok ? 'ok' : ''}`} style={!checkinBanner.ok ? { background: 'var(--bg-card)', border: '1px solid var(--border-color)', color: 'var(--text-color)' } : undefined}>
          {checkinBanner.ok ? <CheckCircle2 size={15} /> : <CalendarCheck size={15} style={{ color: 'var(--ca-accent-deep)' }} />}
          <span className="ca-test-alert-text">{checkinBanner.message}</span>
          {checkinBanner.showPortal && (
            <button
              type="button"
              className="ca-btn ca-btn-secondary ca-btn-xs"
              onClick={() => void openExternal(RACCOON_PORTAL_URL)}
            >
              <ExternalLink size={11} />
              前往官网领积分
            </button>
          )}
        </div>
      )}

      {testResult && (
        <div className={`ca-test-alert ${testResult.ok ? 'ok' : 'err'}`}>
          {testResult.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span className="ca-test-alert-text">
            {testResult.ok ? (
              <>
                <strong>连通性测试通过：</strong>延迟 <strong>{testResult.latency_ms}ms</strong>，上游目录{' '}
                <strong>{testResult.model_count ?? models.length}</strong> 款可用模型。
              </>
            ) : (
              <>
                <strong>测速异常：</strong>
                {testResult.error}
              </>
            )}
          </span>
        </div>
      )}

      {!loading && accounts.length > 0 && (
        <div className="ca-section-head">
          <span className="ca-section-head-title">
            小浣熊账号节点
            <span className="ca-section-head-count">{accounts.length}</span>
          </span>
        </div>
      )}

      <div className="ca-account-cards-stack">
        {loading && accounts.length === 0 ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>正在加载小浣熊算力池…</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-raccoon">
                <RaccoonLogoIcon size={28} />
              </div>
              <div className="ca-empty-card-text">
                <h3>尚未绑定小浣熊账号</h3>
                <p>点击「浏览器登录」完成小浣熊官网授权后，会自动拉取实时模型、消耗倍率与积分余额。</p>
              </div>
              <button
                type="button"
                className="ca-btn ca-btn-primary ca-btn-md"
                onClick={() => void startLogin()}
                disabled={startingLogin || !!loginSession}
              >
                <UserRound size={14} />
                立即关联小浣熊账号
              </button>
            </div>
          </div>
        ) : (
          accounts.map((acc, idx) => {
            const isPrimary = idx === 0
            const isInPool = acc.enabled !== false
            const isCooling = acc.status === 'cooling'
            const q = quotaMap[acc.id]
            const groups = q?.groups || []

            return (
              <article
                key={acc.id}
                className={`ca-account-master-card ${!isInPool ? 'is-disabled' : ''} ${isPrimary && isInPool ? 'is-primary' : ''}`}
              >
                <div className="ca-account-card-header">
                  <div className="ca-account-card-left">
                    <div className="ca-account-avatar-char">{(acc.name || acc.email || 'R').charAt(0).toUpperCase()}</div>
                    <div className="ca-account-identity-info">
                      <div className="ca-account-title-row">
                        <span className="ca-account-display-name">{acc.name || acc.email}</span>
                        {isInPool ? (
                          isPrimary ? (
                            <span className="ca-role-badge primary">
                              <Star size={10} fill="currentColor" /> 主力节点
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="ca-role-badge standby is-clickable"
                              title="点击设为主力节点"
                              onClick={() => void handleSetPrimary(acc.id)}
                              disabled={settingPrimaryId === acc.id}
                            >
                              {settingPrimaryId === acc.id ? <Loader2 size={10} className="animate-spin" /> : <Star size={10} />}
                              {settingPrimaryId === acc.id ? '设置中' : '备用节点'}
                            </button>
                          )
                        ) : (
                          <span className="ca-role-badge paused">已暂停调度</span>
                        )}
                        {isCooling && <span className="ca-role-badge cooling">冷却避让中</span>}
                      </div>
                      <span className="ca-account-email-sub">{acc.email}</span>
                    </div>
                  </div>

                  <div className="ca-account-card-right">
                    <button
                      type="button"
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      title="检查今日 300 积分待领取状态与 7 天有效期"
                      onClick={() => void handleCheckin(acc.id)}
                      disabled={checkingInId === acc.id}
                    >
                      {checkingInId === acc.id ? <Loader2 size={11} className="animate-spin" /> : <CalendarCheck size={11} />}
                      {checkingInId === acc.id ? '检查中…' : '今日积分状态'}
                    </button>
                    <button
                      type="button"
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      onClick={() => void handleLoadQuota(acc.id, true)}
                      disabled={quotaLoadingId === acc.id}
                    >
                      <RefreshCw size={11} className={quotaLoadingId === acc.id ? 'animate-spin' : ''} />
                      刷新积分
                    </button>
                    <label className="ca-pool-switch-wrap" title={isInPool ? '已启用：参与模型调度' : '未启用：暂停调度'}>
                      <input
                        type="checkbox"
                        checked={isInPool}
                        onChange={(e) => void handleTogglePool(acc.id, e.target.checked)}
                        disabled={togglingId === acc.id}
                        className="ca-pool-switch-input"
                      />
                      <span className="ca-pool-switch-slider">
                        <span className="ca-pool-switch-knob" />
                      </span>
                      <span className={`ca-pool-switch-label ${isInPool ? 'on' : 'off'}`}>
                        {isInPool ? '启用' : '停用'}
                      </span>
                    </label>
                    <button
                      type="button"
                      className="ca-icon-btn-danger"
                      aria-label="删除小浣熊账号"
                      title="解除账号关联"
                      disabled={deletingId === acc.id}
                      onClick={() => void handleDelete(acc.id)}
                    >
                      {deletingId === acc.id ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                    </button>
                  </div>
                </div>

                {q && (
                  <div className="ca-account-card-quota-wrapper">
                    <div className="ca-quota-card-container is-compact">
                      {q.error ? (
                        <div className="ca-quota-error">
                          <AlertCircle size={13} />
                          <span>{q.error}</span>
                        </div>
                      ) : (
                        <div className="ca-wb-quota-grid">
                          {groups.flatMap((g, gIdx) =>
                            (g.buckets || []).map((b) => {
                              const pct =
                                typeof b.percentage === 'number'
                                  ? b.percentage
                                  : typeof b.remaining_fraction === 'number'
                                    ? Math.round(b.remaining_fraction * 100)
                                    : null
                              const lvl = getQuotaLevel(pct)
                              return (
                                <div key={`${gIdx}-${b.bucket_id}`} className="ca-cp-bucket">
                                  <div className="ca-cp-bucket-header">
                                    <span className="ca-cp-bucket-label">{b.display_name}</span>
                                    <span className={`ca-cp-bucket-pct ${lvl}`}>{b.reset_in || (pct !== null ? `${pct}%` : '—')}</span>
                                  </div>
                                  <div className="ca-cp-bar-track">
                                    <div
                                      className={`ca-cp-bar-fill ${lvl}`}
                                      style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }}
                                    />
                                  </div>
                                  {b.description && (
                                    <div className="ca-cp-bucket-sub">
                                      <span className="ca-cp-reset-text" title={b.description}>{b.description}</span>
                                    </div>
                                  )}
                                </div>
                              )
                            })
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </article>
            )
          })
        )}
      </div>

      <div className="ca-wb-models-drawer-static">
        <div className="ca-card-models-header" onClick={() => setModelsExpanded((v) => !v)}>
          <div className="ca-card-models-title">
            <Sparkles size={13} style={{ color: 'var(--ca-accent)' }} />
            <span>小浣熊模型目录</span>
            <span className="ca-card-models-count-tag">
              已启用 {enabledKeys.size} / {models.length} 款
            </span>
          </div>
          <div className="ca-card-models-toggle-btn">
            <span>{modelsExpanded ? '收起' : '展开选择模型'}</span>
            <ChevronDown size={14} className={`ca-chevron-icon ${modelsExpanded ? 'expanded' : ''}`} />
          </div>
        </div>

        {modelsExpanded && (
          <div className="ca-models-expanded-content">
            <div className="ca-model-controls-bar">
              <div className="ca-search-input-box">
                <Search size={13} className="ca-search-icon" />
                <input
                  type="text"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                  placeholder="搜索小浣熊模型（如 flash, glm, qwen, kimi...）"
                  className="ca-model-search-field"
                />
              </div>
              <div className="ca-quick-filter-group">
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set(models.map((m) => m.id)))}
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set())}
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                >
                  清空
                </button>
              </div>
            </div>

            <div className="ca-models-grid-compact">
              {filteredModels.map((m) => {
                const checked = enabledKeys.has(m.id)
                return (
                  <div
                    key={m.id}
                    className={`ca-model-row-card ${checked ? 'selected' : ''}`}
                    onClick={() => {
                      const next = new Set(enabledKeys)
                      if (next.has(m.id)) next.delete(m.id)
                      else next.add(m.id)
                      void saveModelSelection(next)
                    }}
                  >
                    <div className="ca-model-row-left">
                      <label className="ca-custom-checkbox" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {
                            const next = new Set(enabledKeys)
                            if (next.has(m.id)) next.delete(m.id)
                            else next.add(m.id)
                            void saveModelSelection(next)
                          }}
                        />
                        <span className="ca-checkmark-box" />
                      </label>
                      <div className="ca-model-text-wrap">
                        <div className="ca-model-name-line">
                          <span className="ca-model-main-name">{m.name}</span>
                          {renderMultiplierBadge(m)}
                        </div>
                        <span className="ca-model-id-code">{m.id}</span>
                      </div>
                    </div>
                    <div className="ca-model-row-right">
                      <span className="ca-spec-pill">
                        {m.context_window ? `${Math.round(m.context_window / 1024)}k` : '默认'}
                      </span>
                      {m.vision && <span className="ca-spec-pill">多模态</span>}
                      {m.reasoning && <span className="ca-spec-pill">推理</span>}
                      {m.tools && <span className="ca-spec-pill">工具</span>}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </>
  )
}
