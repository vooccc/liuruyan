/**
 * [Optional Plugin: Trae]
 * 独立自包含的 Trae（国内版 trae.cn + 国际版 trae.ai）算力账号面板组件。
 *
 * 拆除方式：删除本文件并移除 ComputeAccountsPanel.tsx 中的条件挂载即可。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  CalendarCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  Globe,
  Info,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Trash2,
  UserPlus,
  Zap,
} from 'lucide-react'
import { API_BASE } from '../api/base'
import { MODELS_CATALOG_CHANGED_EVENT } from '../api/chat'
import { getRuntime } from '../runtime'
import { renderBillingBadge } from './billingBadge'
import {
  deleteAccount,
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

type TraeSiteId = 'trae-cn' | 'trae-global'

export function TraeLogoIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
    >
      <path d="M24 20.541H3.428v-3.426H0V3.4h24V20.54zM3.428 17.115h17.144V6.827H3.428v10.288zm8.573-5.196l-2.425 2.424-2.424-2.424 2.424-2.424 2.425 2.424zm6.857-.001l-2.424 2.423-2.425-2.423 2.425-2.425 2.424 2.425z" />
    </svg>
  )
}

interface TraeSiteMeta {
  id: TraeSiteId
  label: string
  domain: string
  subtitle: string
  quotaLabel: string
}

const SITES: Record<TraeSiteId, TraeSiteMeta> = {
  'trae-cn': {
    id: 'trae-cn',
    label: '国内版',
    domain: 'trae.cn',
    subtitle: 'Trae CN · DeepSeek / GLM / Kimi / Qwen / 豆包 · 积分配额与每日签到',
    quotaLabel: '积分',
  },
  'trae-global': {
    id: 'trae-global',
    label: '国际版',
    domain: 'trae.ai',
    subtitle: 'Trae Global · GPT / Gemini / Kimi / MiniMax / DeepSeek · SG / US 自动识别',
    quotaLabel: '额度',
  },
}

const PREFIX = `${API_BASE}/api/compute-accounts`

async function parseApiError(res: Response, fallback: string): Promise<string> {
  const errText = await res.text()
  if (!errText) return `${fallback} (${res.status})`
  try {
    const parsed = JSON.parse(errText)
    if (typeof parsed?.detail === 'string' && parsed.detail) return parsed.detail
    if (typeof parsed?.error === 'string' && parsed.error) return parsed.error
  } catch {
    // raw text
  }
  return errText
}

async function startTraeLogin(providerId: TraeSiteId): Promise<{
  ok: boolean
  login_id: string
  auth_url: string
  expires_in: number
}> {
  const res = await fetch(`${PREFIX}/trae-plugin/${providerId}/login/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '发起 Trae 登录失败'))
  }
  return res.json()
}

async function pollTraeLogin(loginId: string): Promise<{
  ok: boolean
  status: 'pending' | 'exchanging' | 'success' | 'error' | 'timeout' | 'cancelled'
  error?: string
}> {
  const res = await fetch(`${PREFIX}/trae-plugin/login/poll/${encodeURIComponent(loginId)}`)
  if (!res.ok) {
    throw new Error(await parseApiError(res, '查询授权状态失败'))
  }
  return res.json()
}

async function cancelTraeLogin(loginId: string): Promise<void> {
  await fetch(`${PREFIX}/trae-plugin/login/cancel/${encodeURIComponent(loginId)}`, {
    method: 'POST',
  }).catch(() => {})
}

async function submitManualCallback(
  providerId: TraeSiteId,
  callbackUrl: string,
  loginId?: string
): Promise<any> {
  const res = await fetch(`${PREFIX}/trae-plugin/${providerId}/login/manual`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_url: callbackUrl, login_id: loginId || null }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '解析回调链接失败'))
  }
  return res.json()
}

async function fetchTraeQuota(
  providerId: TraeSiteId,
  accountId: string,
  forceRefresh: boolean
): Promise<AccountQuotaResult> {
  const params = new URLSearchParams()
  params.set('account_id', accountId)
  if (forceRefresh) params.set('force_refresh', 'true')
  const res = await fetch(`${PREFIX}/${providerId}/quota?${params.toString()}`)
  if (!res.ok) {
    throw new Error(`查询配额失败 (${res.status})`)
  }
  return res.json()
}

interface TraeCheckinResult {
  ok: boolean
  already_checked_in?: boolean
  status?: string
  credit?: number | null
  message: string
  quota?: AccountQuotaResult | null
}

async function checkinTraeAccount(
  providerId: TraeSiteId,
  accountId: string
): Promise<TraeCheckinResult> {
  const params = new URLSearchParams()
  params.set('account_id', accountId)
  const res = await fetch(`${PREFIX}/trae-plugin/${providerId}/checkin?${params.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '每日签到失败'))
  }
  return res.json()
}

function getQuotaLevel(pct: number | null | undefined): 'ok' | 'warn' | 'danger' | 'idle' {
  if (pct === null || pct === undefined) return 'idle'
  if (pct <= 15) return 'danger'
  if (pct <= 40) return 'warn'
  return 'ok'
}

export interface TraeSectionProps {
  onAccountsChanged?: () => void
}

export function TraeSection({ onAccountsChanged }: TraeSectionProps) {
  const [site, setSite] = useState<TraeSiteId>('trae-cn')
  const siteMeta = SITES[site]

  const [accounts, setAccounts] = useState<ComputeAccountItem[]>([])
  const [accountsLoading, setAccountsLoading] = useState(false)
  const [models, setModels] = useState<ModelCatalogItem[]>([])
  const [enabledKeys, setEnabledKeys] = useState<Set<string>>(new Set())
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsExpanded, setModelsExpanded] = useState(true)
  const [modelSearch, setModelSearch] = useState('')
  const [syncingModels, setSyncingModels] = useState(false)
  const [statusNotice, setStatusNotice] = useState<string | null>(null)

  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null)
  const [testing, setTesting] = useState(false)

  // 浏览器 loopback 授权状态
  const [startingLogin, setStartingLogin] = useState(false)
  const [loginSession, setLoginSession] = useState<{
    loginId: string
    authUrl: string
    providerId: TraeSiteId
    error?: string
  } | null>(null)
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false)
  const [showManualInput, setShowManualInput] = useState(false)
  const [manualCallbackUrl, setManualCallbackUrl] = useState('')
  const [submittingManual, setSubmittingManual] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  // 单账号操作状态与配额快照
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [quotaMap, setQuotaMap] = useState<Record<string, AccountQuotaResult>>({})
  const [quotaLoadingId, setQuotaLoadingId] = useState<string | null>(null)
  const [checkingInId, setCheckingInId] = useState<string | null>(null)
  const [checkinBanner, setCheckinBanner] = useState<{ ok: boolean; message: string } | null>(null)
  const autoSyncedRef = useRef<Set<TraeSiteId>>(new Set())

  const flashNotice = useCallback((msg: string) => {
    setStatusNotice(msg)
    setTimeout(() => setStatusNotice(null), 3000)
  }, [])

  const openExternal = useCallback(async (url: string) => {
    try {
      const rt = await getRuntime()
      await rt.shell.openExternal(url)
    } catch {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }, [])

  const loadSiteData = useCallback(async (targetSite: TraeSiteId) => {
    setAccountsLoading(true)
    setModelsLoading(true)
    setTestResult(null)
    setActionError(null)
    try {
      const [accs, mdlList, enabledList] = await Promise.all([
        listAccounts(targetSite),
        listChannelModels(targetSite),
        getEnabledModels(targetSite),
      ])
      setAccounts(accs)
      setModels(mdlList)
      if (enabledList && Array.isArray(enabledList)) {
        setEnabledKeys(new Set(enabledList))
      } else {
        setEnabledKeys(new Set(mdlList.map((m) => m.id)))
      }
      const nextQuota: Record<string, AccountQuotaResult> = {}
      for (const a of accs) {
        if (a.quota) nextQuota[a.id] = a.quota
      }
      setQuotaMap((prev) => ({ ...prev, ...nextQuota }))

      // 已有账号且尚未同步过在线模型目录时，后台静默同步一次
      const looksFallback = mdlList.length <= 6
      if (accs.length > 0 && looksFallback && !autoSyncedRef.current.has(targetSite)) {
        autoSyncedRef.current.add(targetSite)
        void syncChannelModels(targetSite)
          .then((synced) => {
            if (synced.ok && Array.isArray(synced.models) && synced.models.length > 0) {
              setModels(synced.models)
              window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
            }
          })
          .catch(() => {})
      }
    } catch (e: any) {
      console.error('[Trae] 加载站点数据失败', e)
    } finally {
      setAccountsLoading(false)
      setModelsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSiteData(site)
  }, [site, loadSiteData])

  // Loopback 授权状态轮询
  useEffect(() => {
    if (!loginSession) return
    let cancelled = false
    const timer = setInterval(async () => {
      if (cancelled) return
      try {
        const res = await pollTraeLogin(loginSession.loginId)
        if (cancelled) return
        if (res.status === 'success') {
          setLoginSession(null)
          setShowManualInput(false)
          setManualCallbackUrl('')
          flashNotice(`${SITES[loginSession.providerId].label} 授权成功，账号已入池`)
          window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
          onAccountsChanged?.()
          await loadSiteData(loginSession.providerId)
        } else if (res.status === 'error' || res.status === 'timeout') {
          setLoginSession((prev) =>
            prev
              ? {
                  ...prev,
                  error:
                    res.status === 'timeout'
                      ? '授权超时，请重新点击「浏览器授权」'
                      : res.error || '授权失败',
                }
              : null
          )
        } else if (res.status === 'cancelled') {
          setLoginSession(null)
        }
      } catch (err: any) {
        if (!cancelled) {
          setLoginSession((prev) =>
            prev ? { ...prev, error: err?.message || '轮询状态失败' } : null
          )
        }
      }
    }, 1500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [loginSession, flashNotice, loadSiteData, onAccountsChanged])

  const handleStartOAuth = async () => {
    setStartingLogin(true)
    setActionError(null)
    try {
      const data = await startTraeLogin(site)
      if (data.auth_url) {
        await openExternal(data.auth_url)
        setLoginSession({
          loginId: data.login_id,
          authUrl: data.auth_url,
          providerId: site,
        })
        setCopiedAuthUrl(false)
        setShowManualInput(false)
      }
    } catch (e: any) {
      setActionError(e?.message || '发起 Trae 浏览器授权失败')
    } finally {
      setStartingLogin(false)
    }
  }

  const handleCancelLogin = async () => {
    if (loginSession) {
      await cancelTraeLogin(loginSession.loginId)
    }
    setLoginSession(null)
    setShowManualInput(false)
    setManualCallbackUrl('')
  }

  const handleManualCallbackSubmit = async () => {
    const raw = manualCallbackUrl.trim()
    if (!raw) return
    setSubmittingManual(true)
    setActionError(null)
    try {
      await submitManualCallback(site, raw, loginSession?.loginId)
      setLoginSession(null)
      setShowManualInput(false)
      setManualCallbackUrl('')
      flashNotice(`${siteMeta.label} 回调解析成功，账号已入池`)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setActionError(e?.message || '解析回调链接失败')
    } finally {
      setSubmittingManual(false)
    }
  }

  const handleTogglePool = async (accountId: string, enabled: boolean) => {
    setTogglingId(accountId)
    setAccounts((prev) => prev.map((a) => (a.id === accountId ? { ...a, enabled } : a)))
    try {
      await toggleAccount(site, accountId, enabled)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
    } catch (e: any) {
      setActionError(e?.message || '切换账号状态失败')
      await loadSiteData(site)
    } finally {
      setTogglingId(null)
    }
  }

  const handleSetPrimary = async (accountId: string) => {
    setSettingPrimaryId(accountId)
    try {
      await setPrimaryAccount(site, accountId)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setActionError(e?.message || '设置主力节点失败')
    } finally {
      setSettingPrimaryId(null)
    }
  }

  const handleDelete = async (acc: ComputeAccountItem) => {
    if (!window.confirm(`确定解除 Trae 账号【${acc.name || acc.email || acc.id}】的关联吗？`)) return
    setDeletingId(acc.id)
    try {
      await deleteAccount(site, acc.id)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setActionError(e?.message || '移除账号失败')
    } finally {
      setDeletingId(null)
    }
  }

  const handleLoadQuota = async (accId: string, force: boolean) => {
    setQuotaLoadingId(accId)
    try {
      const snap = await fetchTraeQuota(site, accId, force)
      setQuotaMap((prev) => ({ ...prev, [accId]: snap }))
    } catch (e: any) {
      setQuotaMap((prev) => ({
        ...prev,
        [accId]: { ok: false, error: e?.message || `查询${siteMeta.quotaLabel}失败` },
      }))
    } finally {
      setQuotaLoadingId(null)
    }
  }

  const handleCheckin = async (accId: string) => {
    setCheckingInId(accId)
    setCheckinBanner(null)
    try {
      const res = await checkinTraeAccount(site, accId)
      setCheckinBanner({ ok: Boolean(res.ok), message: res.message })
      if (res.quota) {
        setQuotaMap((prev) => ({ ...prev, [accId]: res.quota! }))
      }
    } catch (e: any) {
      setCheckinBanner({ ok: false, message: e?.message || '每日签到失败' })
    } finally {
      setCheckingInId(null)
    }
  }

  const handleTest = async () => {
    setTesting(true)
    try {
      const res = await testConnection(site)
      setTestResult(res)
    } catch (e: any) {
      setTestResult({ ok: false, error: e?.message || '测速异常' })
    } finally {
      setTesting(false)
    }
  }

  const saveModelSelection = async (next: Set<string>) => {
    setEnabledKeys(next)
    try {
      await setEnabledModels(site, Array.from(next))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      flashNotice('模型配置已生效')
    } catch (e: any) {
      setActionError(e?.message || '保存模型配置失败')
    }
  }

  const handleSyncModels = async () => {
    setSyncingModels(true)
    setActionError(null)
    try {
      const res = await syncChannelModels(site)
      if (res.ok && Array.isArray(res.models)) {
        setModels(res.models)
        setEnabledKeys(new Set(res.models.map((m) => m.id)))
        window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
        flashNotice(`已同步 ${res.count} 款官方模型`)
      }
    } catch (e: any) {
      setActionError(e?.message || '同步官方模型失败')
    } finally {
      setSyncingModels(false)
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
          <div className="ca-header-icon-badge ca-logo-trae">
            <TraeLogoIcon size={22} />
          </div>
          <div className="ca-compact-header-info">
            <div className="ca-compact-title-row">
              <h1 className="ca-compact-title">Trae ({siteMeta.label})</h1>
              <span className={`ca-status-pill ${isConfigured ? 'active' : 'unconfigured'}`}>
                <span className="ca-pulse-dot" />
                {isConfigured ? '已就绪 · 实验通道' : '未配置'}
              </span>
              {testResult?.ok && (
                <span className="ca-latency-pill">
                  <Zap size={11} /> {testResult.latency_ms}ms
                </span>
              )}
              {statusNotice && (
                <span className="ca-save-pill">
                  <Check size={11} /> {statusNotice}
                </span>
              )}
            </div>
            <span className="ca-compact-subtitle">{siteMeta.subtitle}</span>
          </div>
        </div>

        <div className="ca-compact-header-actions">
          <button
            type="button"
            onClick={handleStartOAuth}
            disabled={startingLogin}
            className="ca-btn ca-btn-primary ca-btn-sm"
          >
            {startingLogin ? (
              <>
                <Loader2 size={13} className="animate-spin" />
                拉起授权...
              </>
            ) : (
              <>
                <UserPlus size={13} />
                浏览器授权
              </>
            )}
          </button>

          {isConfigured && (
            <button
              type="button"
              onClick={handleTest}
              disabled={testing}
              className="ca-btn ca-btn-secondary ca-btn-sm"
            >
              <Zap size={13} style={{ color: 'var(--primary-color)' }} />
              {testing ? '测速中...' : '测速'}
            </button>
          )}

          <button
            type="button"
            onClick={() => void loadSiteData(site)}
            disabled={accountsLoading}
            className="ca-btn ca-btn-secondary ca-btn-sm ca-icon-only-btn"
            title="刷新当前站点状态"
          >
            <RefreshCw size={13} className={accountsLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </header>

      {/* 站点切换栏：国内版 vs 国际版 */}
      <div className="ca-wb-site-switcher">
        <div className="ca-wb-site-tabs" role="tablist" aria-label="Trae 站点选择">
          {(['trae-cn', 'trae-global'] as TraeSiteId[]).map((sid) => {
            const meta = SITES[sid]
            const active = site === sid
            return (
              <button
                key={sid}
                type="button"
                role="tab"
                aria-selected={active}
                className={`ca-wb-site-tab ${active ? 'active' : ''}`}
                onClick={() => {
                  setSite(sid)
                  setLoginSession(null)
                  setShowManualInput(false)
                  setCheckinBanner(null)
                }}
              >
                <Globe size={13} />
                <span>{meta.label}</span>
                <span className="ca-wb-site-domain">{meta.domain}</span>
              </button>
            )
          })}
        </div>
        <span className="ca-wb-site-hint">设 LIURUYAN_DISABLE_TRAE=1 可停用</span>
      </div>

      {/* 浏览器 Loopback 授权等待卡 */}
      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>等待浏览器完成 Trae {SITES[loginSession.providerId].label} 授权...</span>
            </div>
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-xs"
              onClick={() => void handleCancelLogin()}
            >
              取消
            </button>
          </div>
          <p className="ca-wb-inline-sub">
            已在默认浏览器打开 {SITES[loginSession.providerId].domain} 授权页，登录后点击确认授权，页面回调本机后将自动入池并同步模型目录。
          </p>
          <div className="ca-auth-step-actions">
            <button
              type="button"
              onClick={() => void openExternal(loginSession.authUrl)}
              className="ca-btn ca-btn-secondary ca-btn-xs"
            >
              <ExternalLink size={12} />
              重新打开授权页
            </button>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(loginSession.authUrl)
                setCopiedAuthUrl(true)
                setTimeout(() => setCopiedAuthUrl(false), 1800)
              }}
              className="ca-btn ca-btn-secondary ca-btn-xs"
            >
              {copiedAuthUrl ? <Check size={12} /> : <Copy size={12} />}
              {copiedAuthUrl ? '已复制' : '复制授权链接'}
            </button>
            <button
              type="button"
              onClick={() => setShowManualInput((v) => !v)}
              className="ca-btn ca-btn-secondary ca-btn-xs"
            >
              <Link2 size={12} />
              手动粘贴回调链接
            </button>
          </div>

          {showManualInput && (
            <div className="ca-wb-inline-row" style={{ marginTop: '10px' }}>
              <input
                type="text"
                value={manualCallbackUrl}
                onChange={(e) => setManualCallbackUrl(e.target.value)}
                placeholder="粘贴浏览器跳转后的 http://127.0.0.1:.../authorize?... 完整地址"
                className="ca-wb-text-input"
              />
              <button
                type="button"
                onClick={() => void handleManualCallbackSubmit()}
                disabled={submittingManual || !manualCallbackUrl.trim()}
                className="ca-btn ca-btn-primary ca-btn-sm"
              >
                {submittingManual ? '解析中...' : '确认入池'}
              </button>
            </div>
          )}

          {loginSession.error && <div className="ca-wb-inline-error">{loginSession.error}</div>}
        </div>
      )}

      {actionError && (
        <div className="ca-test-alert err">
          <AlertCircle size={15} />
          <span className="ca-test-alert-text">{actionError}</span>
        </div>
      )}

      {testResult && (
        <div className={`ca-test-alert ${testResult.ok ? 'ok' : 'err'}`}>
          {testResult.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span className="ca-test-alert-text">
            {testResult.ok ? (
              <>
                <strong>连通性测试通过：</strong>延迟{' '}
                <strong>{testResult.latency_ms}ms</strong>，当前可用模型{' '}
                <strong>{testResult.model_count || models.length}</strong> 款。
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

      {checkinBanner && (
        <div className={`ca-test-alert ${checkinBanner.ok ? 'ok' : 'err'}`}>
          {checkinBanner.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span className="ca-test-alert-text">{checkinBanner.message}</span>
        </div>
      )}

      {/* 账号节点列表 */}
      {!accountsLoading && accounts.length > 0 && (
        <div className="ca-section-head">
          <span className="ca-section-head-title">
            Trae {siteMeta.label} 账号节点
            <span className="ca-section-head-count">{accounts.length}</span>
          </span>
        </div>
      )}

      <div className="ca-account-cards-stack">
        {accountsLoading ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>正在加载 Trae {siteMeta.label} 算力池…</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-trae">
                <TraeLogoIcon size={28} />
              </div>
              <div className="ca-empty-card-text">
                <h3>尚未关联 Trae {siteMeta.label} 账号</h3>
                <p>
                  点击「浏览器授权」完成 {siteMeta.domain} 登录即可免 API Key 调用套餐模型（含 Free 额度），无需安装 Trae 客户端。
                  {site === 'trae-cn'
                    ? ' 注意：Token 续签可能令本机 Trae IDE 需重新登录；若个别账号遇 4011 风控拦截，系统将自动冷却提示。'
                    : ' 国际版将自动按账号区域路由至新加坡（SG）或美东（US）节点。'}
                </p>
              </div>
              <button
                type="button"
                onClick={handleStartOAuth}
                disabled={startingLogin}
                className="ca-btn ca-btn-primary ca-btn-md"
              >
                <UserPlus size={14} />
                立即关联 Trae {siteMeta.label}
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
                    <div className="ca-account-avatar-char">
                      {(acc.name || acc.email || 'T').charAt(0).toUpperCase()}
                    </div>
                    <div className="ca-account-identity-info">
                      <div className="ca-account-title-row">
                        <span className="ca-account-display-name">{acc.name || acc.email}</span>
                        {isInPool ? (
                          isPrimary ? (
                            <span className="ca-role-badge primary">
                              <Star size={10} fill="currentColor" />
                              主力节点
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="ca-role-badge standby is-clickable"
                              onClick={() => void handleSetPrimary(acc.id)}
                              disabled={settingPrimaryId === acc.id}
                            >
                              {settingPrimaryId === acc.id ? (
                                <Loader2 size={10} className="animate-spin" />
                              ) : (
                                <Star size={10} />
                              )}
                              {settingPrimaryId === acc.id ? '设置中' : '备用节点'}
                            </button>
                          )
                        ) : (
                          <span className="ca-role-badge paused">已暂停调度</span>
                        )}
                        {isCooling && <span className="ca-role-badge cooling">冷却避让中</span>}
                      </div>
                      <span className="ca-account-email-sub">
                        {acc.email}
                        {acc.domain ? ` · ${acc.domain}` : ''}
                      </span>
                    </div>
                  </div>

                  <div className="ca-account-card-right">
                    {site === 'trae-cn' && (
                      <button
                        type="button"
                        onClick={() => void handleCheckin(acc.id)}
                        disabled={checkingInId === acc.id}
                        className="ca-btn ca-btn-secondary ca-btn-xs"
                        title="执行 Trae CN 每日签到（每设备每日限签 1 次）"
                      >
                        {checkingInId === acc.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <CalendarCheck size={11} />
                        )}
                        {checkingInId === acc.id ? '签到中…' : '每日签到'}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleLoadQuota(acc.id, Boolean(q))}
                      disabled={!isInPool || quotaLoadingId === acc.id}
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      title={`从官网计费接口查询当前${siteMeta.quotaLabel}余量`}
                    >
                      {quotaLoadingId === acc.id ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <RefreshCw size={11} />
                      )}
                      {q ? `刷新${siteMeta.quotaLabel}` : `查${siteMeta.quotaLabel}`}
                    </button>

                    <label className="ca-pool-switch-wrap">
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
                        {isInPool ? '启用' : '未启用'}
                      </span>
                    </label>

                    <button
                      type="button"
                      onClick={() => void handleDelete(acc)}
                      disabled={deletingId === acc.id}
                      className="ca-icon-btn-danger"
                      title="移除账号"
                    >
                      {deletingId === acc.id ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <Trash2 size={13} />
                      )}
                    </button>
                  </div>
                </div>

                {/* 账号级鉴权/风控告警（如 4011 或 RT_EXPIRED） */}
                {acc.auth_error && (
                  <div className="ca-account-card-quota-wrapper">
                    <div className="ca-quota-inline-error">
                      <Info size={12} />
                      <span>{acc.auth_error}</span>
                    </div>
                  </div>
                )}

                {/* 积分 / 美元额度条 */}
                {q && (
                  <div className="ca-account-card-quota-wrapper">
                    {q.error ? (
                      <div className="ca-quota-inline-error">
                        <Info size={12} />
                        <span>{q.error}</span>
                      </div>
                    ) : (
                      <div className="ca-wb-quota-grid">
                        {groups.flatMap((g, gIdx) =>
                          g.buckets.map((b) => {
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
                                  <span className={`ca-cp-bucket-pct ${lvl}`}>
                                    {pct !== null ? `${pct}%` : '—'}
                                  </span>
                                </div>
                                <div className="ca-cp-bar-track">
                                  <div
                                    className={`ca-cp-bar-fill ${lvl}`}
                                    style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }}
                                  />
                                </div>
                                {(b.description || b.reset_formatted) && (
                                  <div className="ca-cp-bucket-sub">
                                    <span className="ca-cp-reset-text">
                                      {b.description || b.reset_formatted}
                                    </span>
                                  </div>
                                )}
                              </div>
                            )
                          })
                        )}
                      </div>
                    )}
                  </div>
                )}
              </article>
            )
          })
        )}
      </div>

      {/* 站点模型目录配置抽屉 */}
      <div className="ca-wb-models-drawer-static">
        <div
          className="ca-card-models-header"
          onClick={() => setModelsExpanded((v) => !v)}
        >
          <div className="ca-card-models-title">
            <Sparkles size={13} style={{ color: 'var(--ca-accent)' }} />
            <span>Trae {siteMeta.label} 模型目录配置</span>
            <span className="ca-card-models-count-tag">
              已启用 {enabledKeys.size} / {models.length} 款
            </span>
            {modelsLoading && (
              <Loader2 size={11} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            )}
          </div>
          <div className="ca-card-models-toggle-btn">
            <span>{modelsExpanded ? '收起' : '展开选择模型'}</span>
            <ChevronDown
              size={14}
              className={`ca-chevron-icon ${modelsExpanded ? 'expanded' : ''}`}
            />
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
                  placeholder="搜索模型（deepseek, glm, kimi, qwen, gpt, gemini, max...）"
                  className="ca-model-search-field"
                />
              </div>
              <div className="ca-quick-filter-group">
                <button
                  type="button"
                  onClick={() => void handleSyncModels()}
                  disabled={syncingModels || !isConfigured}
                  className="ca-btn ca-btn-primary ca-btn-xs"
                  title={!isConfigured ? '请先关联账号后再同步官方目录' : '按当前账号套餐实时同步官方可用模型'}
                >
                  <RefreshCw size={11} className={syncingModels ? 'animate-spin' : ''} />
                  {syncingModels ? '同步中...' : '同步官方目录'}
                </button>
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set(models.map((m) => m.id)))}
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set())}
                  className="ca-btn ca-btn-secondary ca-btn-xs"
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
                          {renderBillingBadge(m)}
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
