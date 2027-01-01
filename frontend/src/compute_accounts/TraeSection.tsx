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
import { useI18n, t as tGlobal } from '../i18n'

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
    get label() { return tGlobal('compute.site.cn') },
    domain: 'trae.cn',
    get subtitle() { return tGlobal('compute.trae.siteCnSub') },
    get quotaLabel() { return tGlobal('compute.trae.quotaCredits') },
  },
  'trae-global': {
    id: 'trae-global',
    get label() { return tGlobal('compute.site.global') },
    domain: 'trae.ai',
    get subtitle() { return tGlobal('compute.trae.siteGlobalSub') },
    get quotaLabel() { return tGlobal('compute.trae.quotaAllowance') },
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
    throw new Error(await parseApiError(res, tGlobal('compute.trae.errStartLogin')))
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
    throw new Error(await parseApiError(res, tGlobal('compute.common.errPollAuth')))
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
    throw new Error(await parseApiError(res, tGlobal('compute.trae.errParseCallback')))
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
    throw new Error(tGlobal('compute.trae.errQuotaStatus', { status: res.status }))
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
    throw new Error(await parseApiError(res, tGlobal('compute.common.errCheckin')))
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
  const { t } = useI18n()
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
          flashNotice(t('compute.common.siteAuthSuccess', { label: SITES[loginSession.providerId].label }))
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
                      ? t('compute.common.errAuthTimeoutBrowser')
                      : res.error || t('compute.common.errAuthFailed'),
                }
              : null
          )
        } else if (res.status === 'cancelled') {
          setLoginSession(null)
        }
      } catch (err: any) {
        if (!cancelled) {
          setLoginSession((prev) =>
            prev ? { ...prev, error: err?.message || t('compute.common.errPollFailed') } : null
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
      setActionError(e?.message || t('compute.trae.errStartBrowserAuth'))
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
      flashNotice(t('compute.trae.manualCallbackSuccess', { label: siteMeta.label }))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setActionError(e?.message || t('compute.trae.errParseCallback'))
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
      setActionError(e?.message || t('compute.common.errToggleStatus'))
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
      setActionError(e?.message || t('compute.common.errSetPrimaryNode'))
    } finally {
      setSettingPrimaryId(null)
    }
  }

  const handleDelete = async (acc: ComputeAccountItem) => {
    if (!window.confirm(t('compute.trae.confirmDelete', { target: acc.name || acc.email || acc.id }))) return
    setDeletingId(acc.id)
    try {
      await deleteAccount(site, acc.id)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setActionError(e?.message || t('compute.common.errRemoveAccount'))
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
        [accId]: { ok: false, error: e?.message || t('compute.trae.errLoadQuota', { quotaLabel: siteMeta.quotaLabel }) },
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
      setCheckinBanner({ ok: false, message: e?.message || t('compute.common.errCheckin') })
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
      setTestResult({ ok: false, error: e?.message || t('compute.common.errTest') })
    } finally {
      setTesting(false)
    }
  }

  const saveModelSelection = async (next: Set<string>) => {
    setEnabledKeys(next)
    try {
      await setEnabledModels(site, Array.from(next))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      flashNotice(t('compute.common.modelsApplied'))
    } catch (e: any) {
      setActionError(e?.message || t('compute.common.errSaveModels'))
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
        flashNotice(t('compute.common.syncedAvailableModels', { count: res.count }))
      }
    } catch (e: any) {
      setActionError(e?.message || t('compute.common.errSyncModels'))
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
                {isConfigured ? t('compute.common.readyExperimental') : t('compute.common.unconfigured')}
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
                {t('compute.common.launchingAuth')}
              </>
            ) : (
              <>
                <UserPlus size={13} />
                {t('compute.common.browserAuth')}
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
              {testing ? t('compute.common.testingDots') : t('compute.common.speedTest')}
            </button>
          )}

          <button
            type="button"
            onClick={() => void loadSiteData(site)}
            disabled={accountsLoading}
            className="ca-btn ca-btn-secondary ca-btn-sm ca-icon-only-btn"
            title={t('compute.common.refreshSiteTip')}
          >
            <RefreshCw size={13} className={accountsLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </header>

      {/* 站点切换栏：国内版 vs 国际版 */}
      <div className="ca-wb-site-switcher">
        <div className="ca-wb-site-tabs" role="tablist" aria-label={t('compute.trae.siteTabsAria')}>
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
        <span className="ca-wb-site-hint">{t('compute.trae.disableEnvHint')}</span>
      </div>

      {/* 浏览器 Loopback 授权等待卡 */}
      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>{t('compute.trae.waitingAuthTitle', { label: SITES[loginSession.providerId].label })}</span>
            </div>
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-xs"
              onClick={() => void handleCancelLogin()}
            >
              {t('compute.common.cancel')}
            </button>
          </div>
          <p className="ca-wb-inline-sub">
            {t('compute.trae.waitingAuthDesc', { domain: SITES[loginSession.providerId].domain })}
          </p>
          <div className="ca-auth-step-actions">
            <button
              type="button"
              onClick={() => void openExternal(loginSession.authUrl)}
              className="ca-btn ca-btn-secondary ca-btn-xs"
            >
              <ExternalLink size={12} />
              {t('compute.common.reopenAuthPage')}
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
              {copiedAuthUrl ? t('compute.common.copied') : t('compute.common.copyAuthLink')}
            </button>
            <button
              type="button"
              onClick={() => setShowManualInput((v) => !v)}
              className="ca-btn ca-btn-secondary ca-btn-xs"
            >
              <Link2 size={12} />
              {t('compute.trae.manualCallbackBtn')}
            </button>
          </div>

          {showManualInput && (
            <div className="ca-wb-inline-row" style={{ marginTop: '10px' }}>
              <input
                type="text"
                value={manualCallbackUrl}
                onChange={(e) => setManualCallbackUrl(e.target.value)}
                placeholder={t('compute.trae.manualCallbackPlaceholder')}
                className="ca-wb-text-input"
              />
              <button
                type="button"
                onClick={() => void handleManualCallbackSubmit()}
                disabled={submittingManual || !manualCallbackUrl.trim()}
                className="ca-btn ca-btn-primary ca-btn-sm"
              >
                {submittingManual ? t('compute.trae.parsing') : t('compute.trae.confirmAdd')}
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
                <strong>{t('compute.common.testPassedPrefix')}</strong>{t('compute.common.testLatencyPrefix')}{' '}
                <strong>{testResult.latency_ms}ms</strong>{t('compute.common.testModelsAvailableMid')}{' '}
                <strong>{testResult.model_count || models.length}</strong> {t('compute.common.testModelsShortSuffix')}
              </>
            ) : (
              <>
                <strong>{t('compute.common.testErrorPrefix')}</strong>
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
            Trae {siteMeta.label} {t('compute.panel.accountNodes')}
            <span className="ca-section-head-count">{accounts.length}</span>
          </span>
        </div>
      )}

      <div className="ca-account-cards-stack">
        {accountsLoading ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>{t('compute.trae.loadingPool', { label: siteMeta.label })}</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-trae">
                <TraeLogoIcon size={28} />
              </div>
              <div className="ca-empty-card-text">
                <h3>{t('compute.trae.emptyTitle', { label: siteMeta.label })}</h3>
                <p>
                  点击「浏览器授权」完成 {siteMeta.domain} 登录即可使用账号登录态调用套餐模型（含 Free 额度），无需安装 Trae 客户端。
                  {site === 'trae-cn'
                    ? t('compute.trae.emptyDescCnNote')
                    : t('compute.trae.emptyDescGlobalNote')}
                </p>
              </div>
              <button
                type="button"
                onClick={handleStartOAuth}
                disabled={startingLogin}
                className="ca-btn ca-btn-primary ca-btn-md"
              >
                <UserPlus size={14} />
                {t('compute.trae.emptyAction', { label: siteMeta.label })}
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
                              {t('compute.common.primaryNode')}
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
                              {settingPrimaryId === acc.id ? t('compute.common.setting') : t('compute.common.standbyNode')}
                            </button>
                          )
                        ) : (
                          <span className="ca-role-badge paused">{t('compute.common.paused')}</span>
                        )}
                        {isCooling && <span className="ca-role-badge cooling">{t('compute.common.cooling')}</span>}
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
                        title={t('compute.trae.checkinTip')}
                      >
                        {checkingInId === acc.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <CalendarCheck size={11} />
                        )}
                        {checkingInId === acc.id ? t('compute.common.checkingIn') : t('compute.common.dailyCheckin')}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleLoadQuota(acc.id, Boolean(q))}
                      disabled={!isInPool || quotaLoadingId === acc.id}
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      title={t('compute.trae.quotaBtnTip', { quotaLabel: siteMeta.quotaLabel })}
                    >
                      {quotaLoadingId === acc.id ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <RefreshCw size={11} />
                      )}
                      {q ? t('compute.trae.refreshQuotaLabel', { quotaLabel: siteMeta.quotaLabel }) : t('compute.trae.checkQuotaLabel', { quotaLabel: siteMeta.quotaLabel })}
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
                        {isInPool ? t('compute.common.enabled') : t('compute.common.disabled')}
                      </span>
                    </label>

                    <button
                      type="button"
                      onClick={() => void handleDelete(acc)}
                      disabled={deletingId === acc.id}
                      className="ca-icon-btn-danger"
                      title={t('compute.common.removeAccount')}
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
            <span>{t('compute.trae.modelsTitle', { label: siteMeta.label })}</span>
            <span className="ca-card-models-count-tag">
              {t('compute.common.enabledModelsCount', { enabled: enabledKeys.size, total: models.length })}
            </span>
            {modelsLoading && (
              <Loader2 size={11} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            )}
          </div>
          <div className="ca-card-models-toggle-btn">
            <span>{modelsExpanded ? t('compute.common.collapse') : t('compute.common.expandSelectModels')}</span>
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
                  placeholder={t('compute.trae.searchModelsPlaceholder')}
                  className="ca-model-search-field"
                />
              </div>
              <div className="ca-quick-filter-group">
                <button
                  type="button"
                  onClick={() => void handleSyncModels()}
                  disabled={syncingModels || !isConfigured}
                  className="ca-btn ca-btn-primary ca-btn-xs"
                  title={!isConfigured ? t('compute.common.syncModelsNeedAccountTip') : t('compute.trae.syncModelsTip')}
                >
                  <RefreshCw size={11} className={syncingModels ? 'animate-spin' : ''} />
                  {syncingModels ? t('compute.common.syncingDots') : t('compute.common.syncAvailableModels')}
                </button>
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set(models.map((m) => m.id)))}
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                >
                  {t('compute.common.selectAll')}
                </button>
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set())}
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                >
                  {t('compute.common.clearAll')}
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
                        {m.context_window ? `${Math.round(m.context_window / 1024)}k` : t('compute.common.default')}
                      </span>
                      {m.vision && <span className="ca-spec-pill">{t('compute.common.multimodal')}</span>}
                      {m.reasoning && <span className="ca-spec-pill">{t('compute.common.reasoning')}</span>}
                      {m.tools && <span className="ca-spec-pill">{t('compute.common.tools')}</span>}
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
