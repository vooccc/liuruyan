/**
 * [Optional Plugin: WorkBuddy]
 * 独立自包含的 WorkBuddy（国服 workbuddy.cn + 国际版 workbuddy.ai）算力账号面板组件。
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
  FolderDown,
  Globe,
  Info,
  KeyRound,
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
import workbuddyIconUrl from './icons/workbuddy.png'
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

type WorkBuddySiteId = 'workbuddy' | 'workbuddy-ai'

export function WorkBuddyLogoIcon({ size = 24 }: { size?: number }) {
  return (
    <img
      src={workbuddyIconUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="ca-native-icon-img"
    />
  )
}

interface WorkBuddyAccountItem extends ComputeAccountItem {
  auth_type?: string
  domain?: string
}

interface WorkBuddySiteMeta {
  id: WorkBuddySiteId
  label: string
  domain: string
  keysUrl: string
  subtitle: string
}

const SITES: Record<WorkBuddySiteId, WorkBuddySiteMeta> = {
  workbuddy: {
    id: 'workbuddy',
    get label() { return tGlobal('compute.workbuddy.siteCn') },
    domain: 'workbuddy.cn',
    keysUrl: 'https://www.workbuddy.cn/profile/keys',
    get subtitle() { return tGlobal('compute.workbuddy.siteCnSub') },
  },
  'workbuddy-ai': {
    id: 'workbuddy-ai',
    get label() { return tGlobal('compute.site.global') },
    domain: 'workbuddy.ai',
    keysUrl: 'https://www.workbuddy.ai/profile/keys',
    get subtitle() { return tGlobal('compute.workbuddy.siteGlobalSub') },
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

async function startWorkBuddyLogin(providerId: WorkBuddySiteId): Promise<{
  ok: boolean
  login_id: string
  auth_url: string
  expires_in: number
}> {
  const res = await fetch(`${PREFIX}/workbuddy-plugin/${providerId}/login/start`, {
    method: 'POST',
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, tGlobal('compute.workbuddy.errStartLogin')))
  }
  return res.json()
}

async function pollWorkBuddyLogin(loginId: string): Promise<{
  status: 'pending' | 'ready' | 'success' | 'error'
  provider_id?: string
  account?: WorkBuddyAccountItem
  error?: string
  message?: string
}> {
  const res = await fetch(`${PREFIX}/workbuddy-plugin/login/poll/${encodeURIComponent(loginId)}`)
  if (!res.ok) {
    throw new Error(await parseApiError(res, tGlobal('compute.common.errPollAuth')))
  }
  return res.json()
}

async function importWorkBuddyApiKey(
  providerId: WorkBuddySiteId,
  apiKey: string,
  label: string
): Promise<{ ok: boolean; account: WorkBuddyAccountItem }> {
  const res = await fetch(`${PREFIX}/workbuddy-plugin/${providerId}/import-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: apiKey, label }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, tGlobal('compute.workbuddy.errImportKey')))
  }
  return res.json()
}

async function importLocalDesktopInfo(providerId: WorkBuddySiteId): Promise<{
  ok: boolean
  account?: WorkBuddyAccountItem
  detail?: string
}> {
  const res = await fetch(`${PREFIX}/workbuddy-plugin/${providerId}/import-desktop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, tGlobal('compute.workbuddy.errImportLocal')))
  }
  return res.json()
}

async function fetchWorkBuddyQuota(
  providerId: WorkBuddySiteId,
  accountId: string,
  forceRefresh: boolean
): Promise<AccountQuotaResult> {
  const params = new URLSearchParams()
  params.set('account_id', accountId)
  if (forceRefresh) params.set('force_refresh', 'true')
  const res = await fetch(`${PREFIX}/${providerId}/quota?${params.toString()}`)
  if (!res.ok) {
    throw new Error(tGlobal('compute.common.errQuotaStatus', { status: res.status }))
  }
  return res.json()
}

async function fetchWorkBuddySettings(): Promise<{ telemetry_enabled: boolean }> {
  const res = await fetch(`${PREFIX}/workbuddy-plugin/settings`)
  if (!res.ok) throw new Error(tGlobal('compute.common.errLoadSettings', { status: res.status }))
  return res.json()
}

async function updateWorkBuddySettings(telemetry_enabled: boolean): Promise<{ telemetry_enabled: boolean }> {
  const res = await fetch(`${PREFIX}/workbuddy-plugin/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ telemetry_enabled }),
  })
  if (!res.ok) throw new Error(tGlobal('compute.common.errSaveSettingsStatus', { status: res.status }))
  return res.json()
}

interface WorkBuddyCheckinResult {
  ok: boolean
  already_checked_in?: boolean
  status?: string
  credit?: number | null
  streak_days?: number | null
  message: string
  quota?: AccountQuotaResult | null
}

async function checkinWorkBuddyAccount(
  providerId: WorkBuddySiteId,
  accountId: string
): Promise<WorkBuddyCheckinResult> {
  const params = new URLSearchParams()
  params.set('account_id', accountId)
  const res = await fetch(`${PREFIX}/workbuddy-plugin/${providerId}/checkin?${params.toString()}`, {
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

export interface WorkBuddySectionProps {
  onAccountsChanged?: () => void
}

export function WorkBuddySection({ onAccountsChanged }: WorkBuddySectionProps) {
  const { t } = useI18n()
  const [site, setSite] = useState<WorkBuddySiteId>('workbuddy')
  const siteMeta = SITES[site]

  const [accounts, setAccounts] = useState<WorkBuddyAccountItem[]>([])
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

  // OAuth 轮询登录状态
  const [startingLogin, setStartingLogin] = useState(false)
  const [loginSession, setLoginSession] = useState<{
    loginId: string
    authUrl: string
    providerId: WorkBuddySiteId
    error?: string
  } | null>(null)
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false)

  // API Key 与本地导入面板
  const [showKeyForm, setShowKeyForm] = useState(false)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [apiKeyLabel, setApiKeyLabel] = useState('')
  const [importingKey, setImportingKey] = useState(false)
  const [importError, setImportError] = useState<string | null>(null)
  const [importingLocal, setImportingLocal] = useState(false)

  // 每账号动作状态 & 积分快照
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [quotaMap, setQuotaMap] = useState<Record<string, AccountQuotaResult>>({})
  const [quotaLoadingId, setQuotaLoadingId] = useState<string | null>(null)
  const [checkingInId, setCheckingInId] = useState<string | null>(null)
  const [checkinBanner, setCheckinBanner] = useState<{ ok: boolean; message: string } | null>(null)
  const [telemetryEnabled, setTelemetryEnabled] = useState(true)
  const [savingTelemetry, setSavingTelemetry] = useState(false)
  const autoSyncedSitesRef = useRef<Set<WorkBuddySiteId>>(new Set())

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

  const loadSiteData = useCallback(async (targetSite: WorkBuddySiteId) => {
    setAccountsLoading(true)
    setModelsLoading(true)
    setTestResult(null)
    setImportError(null)
    try {
      const [accs, mdlList, enabledList] = await Promise.all([
        listAccounts(targetSite),
        listChannelModels(targetSite),
        getEnabledModels(targetSite),
      ])
      setAccounts(accs as WorkBuddyAccountItem[])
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

      // 兼容旧版缓存目录：若已有账号且目录缺失消耗倍率或新版上下文窗口/默认强度字段，后台静默同步一次 /v3/config（不覆盖用户已勾选的模型）
      const hasAnyMultiplier = mdlList.some((m) => typeof m.multiplier === 'number')
      const hasWindowOrDefaultMeta = mdlList.some((m: any) => (
        (Array.isArray(m?.context_windows) && m.context_windows.length >= 2) ||
        Boolean(m?.default_reasoning_effort)
      ))
      if (accs.length > 0 && (!hasAnyMultiplier || !hasWindowOrDefaultMeta) && !autoSyncedSitesRef.current.has(targetSite)) {
        autoSyncedSitesRef.current.add(targetSite)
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
      console.error('[WorkBuddy] 加载站点数据失败', e)
    } finally {
      setAccountsLoading(false)
      setModelsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSiteData(site)
  }, [site, loadSiteData])

  useEffect(() => {
    let cancelled = false
    void fetchWorkBuddySettings()
      .then((res) => {
        if (!cancelled && typeof res.telemetry_enabled === 'boolean') {
          setTelemetryEnabled(res.telemetry_enabled)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  const handleToggleTelemetry = async (checked: boolean) => {
    const prev = telemetryEnabled
    setTelemetryEnabled(checked)
    setSavingTelemetry(true)
    try {
      const res = await updateWorkBuddySettings(checked)
      setTelemetryEnabled(Boolean(res.telemetry_enabled))
      flashNotice(res.telemetry_enabled ? t('compute.workbuddy.telemetryEnabled') : t('compute.workbuddy.telemetryDisabled'))
    } catch (e: any) {
      setTelemetryEnabled(prev)
      setImportError(e?.message || t('compute.workbuddy.errSaveTelemetry'))
    } finally {
      setSavingTelemetry(false)
    }
  }

  // OAuth 轮询定时器
  useEffect(() => {
    if (!loginSession) return
    let cancelled = false
    const timer = setInterval(async () => {
      if (cancelled) return
      try {
        const res = await pollWorkBuddyLogin(loginSession.loginId)
        if (cancelled) return
        if (res.status === 'ready' || res.status === 'success') {
          setLoginSession(null)
          flashNotice(t('compute.workbuddy.authSuccess'))
          window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
          onAccountsChanged?.()
          await loadSiteData(loginSession.providerId)
        } else if (res.status === 'error') {
          setLoginSession((prev) =>
            prev ? { ...prev, error: res.error || res.message || t('compute.common.errAuthFailed') } : null
          )
        }
      } catch (err: any) {
        if (!cancelled) {
          setLoginSession((prev) =>
            prev ? { ...prev, error: err?.message || t('compute.common.errPollFailed') } : null
          )
        }
      }
    }, 1600)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [loginSession, flashNotice, loadSiteData, onAccountsChanged])

  const handleStartOAuth = async () => {
    setStartingLogin(true)
    setImportError(null)
    try {
      const data = await startWorkBuddyLogin(site)
      if (data.auth_url) {
        await openExternal(data.auth_url)
        setLoginSession({
          loginId: data.login_id,
          authUrl: data.auth_url,
          providerId: site,
        })
        setCopiedAuthUrl(false)
      }
    } catch (e: any) {
      setImportError(e?.message || t('compute.workbuddy.errStartBrowserAuth'))
    } finally {
      setStartingLogin(false)
    }
  }

  const handleImportApiKey = async () => {
    const key = apiKeyInput.trim()
    if (!key) return
    setImportingKey(true)
    setImportError(null)
    try {
      await importWorkBuddyApiKey(site, key, apiKeyLabel.trim())
      setApiKeyInput('')
      setApiKeyLabel('')
      setShowKeyForm(false)
      flashNotice(t('compute.workbuddy.keyImported'))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setImportError(e?.message || t('compute.workbuddy.errImportKey'))
    } finally {
      setImportingKey(false)
    }
  }

  const handleImportLocal = async () => {
    setImportingLocal(true)
    setImportError(null)
    try {
      await importLocalDesktopInfo(site)
      flashNotice(t('compute.workbuddy.localImported'))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setImportError(e?.message || t('compute.workbuddy.errImportLocal'))
    } finally {
      setImportingLocal(false)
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
      setImportError(e?.message || t('compute.common.errToggleStatus'))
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
      setImportError(e?.message || t('compute.common.errSetPrimaryNode'))
    } finally {
      setSettingPrimaryId(null)
    }
  }

  const handleDelete = async (acc: WorkBuddyAccountItem) => {
    if (!window.confirm(t('compute.workbuddy.confirmDelete', { target: acc.email || acc.id }))) return
    setDeletingId(acc.id)
    try {
      await deleteAccount(site, acc.id)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setImportError(e?.message || t('compute.common.errRemoveAccount'))
    } finally {
      setDeletingId(null)
    }
  }

  const handleLoadQuota = async (accId: string, force: boolean) => {
    setQuotaLoadingId(accId)
    try {
      const snap = await fetchWorkBuddyQuota(site, accId, force)
      setQuotaMap((prev) => ({ ...prev, [accId]: snap }))
    } catch (e: any) {
      setQuotaMap((prev) => ({
        ...prev,
        [accId]: { ok: false, error: e?.message || t('compute.common.errQuota') },
      }))
    } finally {
      setQuotaLoadingId(null)
    }
  }

  const handleCheckin = async (accId: string) => {
    setCheckingInId(accId)
    setCheckinBanner(null)
    try {
      const res = await checkinWorkBuddyAccount(site, accId)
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
      setImportError(e?.message || t('compute.common.errSaveModels'))
    }
  }

  const handleSyncModels = async () => {
    setSyncingModels(true)
    try {
      const res = await syncChannelModels(site)
      if (res.ok && Array.isArray(res.models)) {
        setModels(res.models)
        setEnabledKeys(new Set(res.models.map((m) => m.id)))
        window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
        flashNotice(t('compute.workbuddy.syncedModels', { count: res.count }))
      }
    } catch (e: any) {
      setImportError(e?.message || t('compute.common.errSyncModels'))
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
          <div className="ca-header-icon-badge ca-logo-workbuddy">
            <WorkBuddyLogoIcon size={40} />
          </div>
          <div className="ca-compact-header-info">
            <div className="ca-compact-title-row">
              <h1 className="ca-compact-title">WorkBuddy ({siteMeta.label})</h1>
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

          <button
            type="button"
            onClick={() => {
              setShowKeyForm((v) => !v)
              setImportError(null)
            }}
            className="ca-btn ca-btn-secondary ca-btn-sm"
            title={t('compute.workbuddy.apiKeyBtnTip')}
          >
            <KeyRound size={13} />
            API Key
          </button>

          <button
            type="button"
            onClick={handleImportLocal}
            disabled={importingLocal}
            className="ca-btn ca-btn-secondary ca-btn-sm"
            title={t('compute.workbuddy.importLocalTip')}
          >
            {importingLocal ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <FolderDown size={13} />
            )}
            {t('compute.workbuddy.importLocalBtn')}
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

      {/* 站点切换栏：国服 vs 国际版 */}
      <div className="ca-wb-site-switcher">
        <div className="ca-wb-site-tabs" role="tablist" aria-label={t('compute.workbuddy.siteTabsAria')}>
          {(['workbuddy', 'workbuddy-ai'] as WorkBuddySiteId[]).map((sid) => {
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
                  setShowKeyForm(false)
                  setLoginSession(null)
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
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <label
            className="ca-pool-switch-wrap"
            title={t('compute.workbuddy.telemetryTip')}
          >
            <input
              type="checkbox"
              checked={telemetryEnabled}
              onChange={(e) => void handleToggleTelemetry(e.target.checked)}
              disabled={savingTelemetry}
              className="ca-pool-switch-input"
            />
            <span className="ca-pool-switch-slider">
              <span className="ca-pool-switch-knob" />
            </span>
            <span className={`ca-pool-switch-label ${telemetryEnabled ? 'on' : 'off'}`}>
              {t('compute.workbuddy.telemetryLabel', { state: telemetryEnabled ? t('compute.common.onShort') : t('compute.common.offShort') })}
            </span>
          </label>
          <span className="ca-wb-site-hint">
            {t('compute.workbuddy.disableEnvHint')}
          </span>
        </div>
      </div>

      {/* 浏览器 OAuth 轮询状态卡 */}
      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>{t('compute.workbuddy.waitingAuthTitle', { label: SITES[loginSession.providerId].label })}</span>
            </div>
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-xs"
              onClick={() => setLoginSession(null)}
            >
              {t('compute.common.cancel')}
            </button>
          </div>
          <p className="ca-wb-inline-sub">
            {t('compute.workbuddy.waitingAuthDesc')}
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
          </div>
          {loginSession.error && <div className="ca-wb-inline-error">{loginSession.error}</div>}
        </div>
      )}

      {/* 行内 API Key 导入面板 */}
      {showKeyForm && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <KeyRound size={14} />
              <span>{t('compute.workbuddy.keyFormTitle', { label: siteMeta.label })}</span>
            </div>
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-xs"
              onClick={() => void openExternal(siteMeta.keysUrl)}
            >
              <ExternalLink size={11} />
              {t('compute.workbuddy.getKeyLink')}
            </button>
          </div>
          <div className="ca-wb-inline-row">
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder={t('compute.workbuddy.keyPlaceholder', { domain: siteMeta.domain })}
              className="ca-wb-text-input"
            />
            <input
              type="text"
              value={apiKeyLabel}
              onChange={(e) => setApiKeyLabel(e.target.value)}
              placeholder={t('compute.common.remarkOptional')}
              className="ca-wb-text-input"
              style={{ maxWidth: '160px' }}
            />
            <button
              type="button"
              onClick={handleImportApiKey}
              disabled={importingKey || !apiKeyInput.trim()}
              className="ca-btn ca-btn-primary ca-btn-sm"
            >
              {importingKey ? t('compute.workbuddy.verifyingDots') : t('compute.common.confirmAdd')}
            </button>
          </div>
        </div>
      )}

      {importError && (
        <div className="ca-test-alert err">
          <AlertCircle size={15} />
          <span className="ca-test-alert-text">{importError}</span>
        </div>
      )}

      {testResult && (
        <div className={`ca-test-alert ${testResult.ok ? 'ok' : 'err'}`}>
          {testResult.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span className="ca-test-alert-text">
            {testResult.ok ? (
              <>
                <strong>{t('compute.common.testPassedPrefix')}</strong>{t('compute.common.testLatencyPrefix')}{' '}
                <strong>{testResult.latency_ms}ms</strong>{t('compute.common.testModelsActiveMid')}{' '}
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
        <div
          className={`ca-test-alert ${checkinBanner.ok ? 'ok' : 'err'}`}
        >
          {checkinBanner.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span className="ca-test-alert-text">{checkinBanner.message}</span>
        </div>
      )}

      {/* 账号节点列表 */}
      {!accountsLoading && accounts.length > 0 && (
        <div className="ca-section-head">
          <span className="ca-section-head-title">
            {siteMeta.label} {t('compute.panel.accountNodes')}
            <span className="ca-section-head-count">{accounts.length}</span>
          </span>
        </div>
      )}

      <div className="ca-account-cards-stack">
        {accountsLoading ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>{t('compute.workbuddy.loadingPool', { label: siteMeta.label })}</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-workbuddy">
                <WorkBuddyLogoIcon size={44} />
              </div>
              <div className="ca-empty-card-text">
                <h3>{t('compute.workbuddy.emptyTitle', { label: siteMeta.label })}</h3>
                <p>
                  {t('compute.workbuddy.emptyDesc')}
                </p>
              </div>
              <button
                type="button"
                onClick={handleStartOAuth}
                disabled={startingLogin}
                className="ca-btn ca-btn-primary ca-btn-md"
              >
                <UserPlus size={14} />
                {t('compute.workbuddy.emptyAction', { label: siteMeta.label })}
              </button>
            </div>
          </div>
        ) : (
          accounts.map((acc, idx) => {
            const isPrimary = idx === 0
            const isInPool = acc.enabled !== false
            const isCooling = acc.status === 'cooling'
            const isApiKey = acc.auth_type === 'api_key'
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
                      {(acc.name || acc.email || 'W').charAt(0).toUpperCase()}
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
                        {isApiKey ? ' · API Key' : acc.domain ? ` · ${acc.domain}` : ''}
                      </span>
                    </div>
                  </div>

                  <div className="ca-account-card-right">
                    {!isApiKey && site === 'workbuddy' && (
                      <button
                        type="button"
                        onClick={() => void handleCheckin(acc.id)}
                        disabled={checkingInId === acc.id}
                        className="ca-btn ca-btn-secondary ca-btn-xs"
                        title={t('compute.workbuddy.checkinTip')}
                      >
                        {checkingInId === acc.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <CalendarCheck size={11} />
                        )}
                        {checkingInId === acc.id ? t('compute.common.checkingIn') : t('compute.common.dailyCheckin')}
                      </button>
                    )}

                    {!isApiKey && (
                      <button
                        type="button"
                        onClick={() => void handleLoadQuota(acc.id, Boolean(q))}
                        disabled={!isInPool || quotaLoadingId === acc.id}
                        className="ca-btn ca-btn-secondary ca-btn-xs"
                        title={t('compute.workbuddy.quotaBtnTip')}
                      >
                        {quotaLoadingId === acc.id ? (
                          <Loader2 size={11} className="animate-spin" />
                        ) : (
                          <RefreshCw size={11} />
                        )}
                        {q ? t('compute.common.refreshCredits') : t('compute.common.checkCredits')}
                      </button>
                    )}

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

                {/* 积分包余额条 */}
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
            <span>{t('compute.workbuddy.modelsTitle', { label: siteMeta.label })}</span>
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
                  placeholder={t('compute.workbuddy.searchModelsPlaceholder')}
                  className="ca-model-search-field"
                />
              </div>
              <div className="ca-quick-filter-group">
                <button
                  type="button"
                  onClick={() => void handleSyncModels()}
                  disabled={syncingModels}
                  className="ca-btn ca-btn-primary ca-btn-xs"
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
