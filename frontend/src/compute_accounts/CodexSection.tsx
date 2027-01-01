/**
 * [Optional Plugin: Codex]
 * 独立自包含的 OpenAI Codex (ChatGPT 订阅直连) 算力账号面板组件。
 *
 * 拆除方式：删除本文件并移除 ComputeAccountsPanel.tsx 中的条件挂载即可。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
  FolderDown,
  Globe,
  KeyRound,
  Loader2,
  MonitorSmartphone,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Trash2,
  Zap,
} from 'lucide-react'
import { API_BASE } from '../api/base'
import { MODELS_CATALOG_CHANGED_EVENT } from '../api/chat'
import { formatContextWindowShort } from '../components/reasoningEffort'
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
import { useI18n, t as tGlobal } from '../i18n'

const PREFIX = `${API_BASE}/api/compute-accounts`

type CodexAddTab = 'device' | 'token'

interface CodexLoginSession {
  kind: 'browser' | 'device'
  loginId: string
  authUrl: string
  userCode?: string
  callbackPortBusy?: boolean
  error?: string
}

interface CodexLocalStatus {
  ok: boolean
  enabled: boolean
  callback_port: number
  local_auth_exists: boolean
  local_auth_path?: string | null
}

export function CodexLogoIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M13.795 23.856q-1.188 0-2.256-.448a6.1 6.1 0 0 1-1.9-1.247 5.8 5.8 0 0 1-1.875.306 5.8 5.8 0 0 1-2.944-.777 6.1 6.1 0 0 1-2.184-2.12q-.807-1.34-.808-2.99 0-.682.19-1.482a6.3 6.3 0 0 1-1.472-2.002 5.76 5.76 0 0 1 .024-4.85q.546-1.177 1.52-2.024a5.5 5.5 0 0 1 2.303-1.2A5.55 5.55 0 0 1 5.485 2.62 6.06 6.06 0 0 1 7.575.925 5.85 5.85 0 0 1 10.21.313q1.187 0 2.255.447a6.1 6.1 0 0 1 1.9 1.248 5.8 5.8 0 0 1 1.875-.306q1.59 0 2.944.776a5.9 5.9 0 0 1 2.16 2.12q.832 1.34.832 2.99 0 .682-.19 1.483a6.2 6.2 0 0 1 1.472 2.024q.522 1.13.522 2.378 0 1.272-.546 2.449a6.1 6.1 0 0 1-1.543 2.048 5.45 5.45 0 0 1-2.28 1.177 5.4 5.4 0 0 1-1.115 2.402 5.8 5.8 0 0 1-2.066 1.695 5.85 5.85 0 0 1-2.635.612M7.93 20.913q1.188 0 2.066-.495l4.463-2.542a.52.52 0 0 0 .238-.448v-2.024L8.95 18.676a.97.97 0 0 1-1.044 0L3.419 16.11a.7.7 0 0 1-.024.165v.282q0 1.201.57 2.213.594.99 1.639 1.554 1.044.59 2.326.589m.238-3.838q.143.07.26.07a.46.46 0 0 0 .238-.07l1.781-1.012-5.722-3.296q-.522-.306-.522-.918v-5.11a4.27 4.27 0 0 0-1.9 1.602 4.13 4.13 0 0 0-.712 2.354q0 1.155.594 2.213.593 1.06 1.543 1.601zm5.627 5.227q1.258 0 2.279-.565a4.25 4.25 0 0 0 1.614-1.554q.594-.99.594-2.213v-5.085q0-.283-.237-.424l-1.805-1.036v6.568q0 .613-.522.919l-4.487 2.566q1.163.825 2.564.824m.902-8.617v-3.202l-2.683-1.507-2.707 1.507v3.202l2.707 1.507zm-6.933-7.51q0-.612.522-.918l4.488-2.567a4.34 4.34 0 0 0-2.564-.824q-1.26 0-2.28.565a4.25 4.25 0 0 0-1.614 1.554q-.57.99-.57 2.213v5.062q0 .283.237.447l1.781 1.036zm12.061 11.253a4.13 4.13 0 0 0 1.876-1.6 4.2 4.2 0 0 0 .712-2.355q0-1.154-.593-2.213-.594-1.06-1.544-1.6l-4.44-2.543q-.142-.095-.26-.071a.46.46 0 0 0-.238.07l-1.78.99 5.745 3.319q.26.141.38.377a.9.9 0 0 1 .142.518zm-4.772-11.96q.522-.33 1.045 0l4.51 2.614v-.424q0-1.13-.57-2.142a4.1 4.1 0 0 0-1.59-1.648q-1.02-.613-2.374-.613-1.187 0-2.066.495L9.545 6.292a.52.52 0 0 0-.238.448v2.025z"
        fill="currentColor"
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

function authTypeBadgeText(authType?: string): string {
  switch (authType) {
    case 'browser_oauth':
      return tGlobal('compute.common.browserAuth')
    case 'device_code':
      return tGlobal('compute.codex.authDeviceCode')
    case 'local_cli':
      return tGlobal('compute.codex.authLocalCli')
    case 'manual_token':
      return tGlobal('compute.codex.authManualToken')
    default:
      return 'ChatGPT OAuth'
  }
}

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

export function CodexSection({ onAccountsChanged }: Props) {
  const { t } = useI18n()
  const [accounts, setAccounts] = useState<ComputeAccountItem[]>([])
  const [models, setModels] = useState<ModelCatalogItem[]>([])
  const [enabledKeys, setEnabledKeys] = useState<Set<string>>(new Set())
  const [localStatus, setLocalStatus] = useState<CodexLocalStatus | null>(null)

  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null)
  const [modelsExpanded, setModelsExpanded] = useState(true)
  const [modelSearch, setModelSearch] = useState('')

  const [startingLogin, setStartingLogin] = useState(false)
  const [startingDevice, setStartingDevice] = useState(false)
  const [loginSession, setLoginSession] = useState<CodexLoginSession | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [showManualCallback, setShowManualCallback] = useState(false)
  const [callbackInput, setCallbackInput] = useState('')
  const [submittingCallback, setSubmittingCallback] = useState(false)

  const [showAddBox, setShowAddBox] = useState(false)
  const [addTab, setAddTab] = useState<CodexAddTab>('device')
  const [credentialInput, setCredentialInput] = useState('')
  const [emailInput, setEmailInput] = useState('')
  const [importingToken, setImportingToken] = useState(false)
  const [importingLocal, setImportingLocal] = useState(false)

  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [quotaMap, setQuotaMap] = useState<Record<string, AccountQuotaResult>>({})
  const [quotaLoadingId, setQuotaLoadingId] = useState<string | null>(null)
  const autoSyncedRef = useRef(false)

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg)
    window.setTimeout(() => setNotice(null), 3800)
  }, [])

  const openExternal = useCallback(async (url: string) => {
    try {
      const rt = await getRuntime()
      await rt.shell.openExternal(url)
    } catch {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }, [])

  const copyText = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800)
    } catch {
      setError(t('compute.codex.errCopy'))
    }
  }, [])

  const refresh = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true)
    try {
      const [nextAccounts, nextModels, enabledList, status] = await Promise.all([
        listAccounts('codex'),
        listChannelModels('codex'),
        getEnabledModels('codex'),
        fetch(`${PREFIX}/codex-plugin/status`)
          .then((r) => (r.ok ? (r.json() as Promise<CodexLocalStatus>) : null))
          .catch(() => null),
      ])
      setAccounts(nextAccounts)
      setModels(nextModels)
      setEnabledKeys(new Set(enabledList ?? nextModels.map((m) => m.id)))
      if (status) setLocalStatus(status)
      const nextQuota: Record<string, AccountQuotaResult> = {}
      for (const a of nextAccounts) {
        if (a.quota) nextQuota[a.id] = a.quota
      }
      setQuotaMap((prev) => ({ ...prev, ...nextQuota }))

      // 兼容旧版缓存目录：若已有账号且目录缺失多档上下文窗口或默认思考强度字段，后台静默同步一次（不覆盖用户已勾选的模型）
      const hasWindowMeta = nextModels.some(
        (m) => Array.isArray(m.context_windows) && m.context_windows.length >= 2
      )
      const hasDefaultEffort = nextModels.some((m) => Boolean(m.default_reasoning_effort))
      if (nextAccounts.length > 0 && (!hasWindowMeta || !hasDefaultEffort) && !autoSyncedRef.current) {
        autoSyncedRef.current = true
        void syncChannelModels('codex')
          .then((synced) => {
            if (synced.ok && Array.isArray(synced.models) && synced.models.length > 0) {
              setModels(synced.models)
              window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
            }
          })
          .catch(() => {})
      }
    } finally {
      if (!quiet) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh().catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [refresh])

  const afterAccountBound = useCallback(
    async (baseMessage: string, syncedModels?: number) => {
      const suffix = syncedModels ? t('compute.codex.syncedSuffix', { count: syncedModels }) : t('compute.codex.readySuffix')
      flashNotice(`${baseMessage}，${suffix}`)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      await refresh(true)
      onAccountsChanged()
    },
    [flashNotice, refresh, onAccountsChanged]
  )

  useEffect(() => {
    if (!loginSession) return
    let cancelled = false
    const timer = window.setInterval(async () => {
      if (cancelled) return
      try {
        const response = await fetch(
          `${PREFIX}/codex-plugin/login/poll/${encodeURIComponent(loginSession.loginId)}`
        )
        const result = await response.json()
        if (cancelled) return
        if (result.status === 'success') {
          const isDevice = loginSession.kind === 'device'
          setLoginSession(null)
          setShowManualCallback(false)
          setCallbackInput('')
          await afterAccountBound(
            isDevice ? t('compute.codex.deviceSuccess') : t('compute.codex.accountBound'),
            result.synced_models
          )
        } else if (
          result.status === 'error' ||
          result.status === 'timeout' ||
          result.status === 'cancelled'
        ) {
          setError(result.error || t('compute.codex.errAuthTimeout'))
          setLoginSession(null)
        }
      } catch (err) {
        if (!cancelled) {
          setLoginSession((prev) =>
            prev ? { ...prev, error: err instanceof Error ? err.message : String(err) } : null
          )
        }
      }
    }, 1500)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [loginSession, afterAccountBound])

  const startLogin = async () => {
    setStartingLogin(true)
    setError(null)
    setShowAddBox(false)
    setShowManualCallback(false)
    setCallbackInput('')
    try {
      const response = await fetch(`${PREFIX}/codex-plugin/login/start`, { method: 'POST' })
      if (!response.ok) throw new Error(await parseApiError(response, t('compute.codex.errStartBrowser')))
      const result = await response.json()
      setLoginSession({
        kind: 'browser',
        loginId: result.login_id,
        authUrl: result.auth_url,
        callbackPortBusy: Boolean(result.callback_port_busy),
      })
      if (result.callback_port_busy) {
        setShowManualCallback(true)
      }
      await openExternal(result.auth_url)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStartingLogin(false)
    }
  }

  const startDeviceLogin = async () => {
    setStartingDevice(true)
    setError(null)
    setShowAddBox(false)
    setShowManualCallback(false)
    try {
      const response = await fetch(`${PREFIX}/codex-plugin/device/start`, { method: 'POST' })
      if (!response.ok) throw new Error(await parseApiError(response, t('compute.codex.errStartDevice')))
      const result = await response.json()
      setLoginSession({
        kind: 'device',
        loginId: result.login_id,
        authUrl: result.verification_url,
        userCode: result.user_code,
      })
      await openExternal(result.verification_url)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStartingDevice(false)
    }
  }

  const cancelLogin = async () => {
    const active = loginSession
    setLoginSession(null)
    setShowManualCallback(false)
    setCallbackInput('')
    if (active) {
      void fetch(`${PREFIX}/codex-plugin/login/cancel/${encodeURIComponent(active.loginId)}`, {
        method: 'POST',
      }).catch(() => undefined)
    }
  }

  const submitManualCallback = async () => {
    if (!loginSession) return
    const trimmed = callbackInput.trim()
    if (!trimmed) {
      setError(t('compute.codex.errEmptyCallback'))
      return
    }
    setSubmittingCallback(true)
    setError(null)
    try {
      const res = await fetch(`${PREFIX}/codex-plugin/login/manual`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login_id: loginSession.loginId, callback_url: trimmed }),
      })
      if (!res.ok) throw new Error(await parseApiError(res, t('compute.codex.errSubmitCallback')))
      const data = await res.json()
      setLoginSession(null)
      setShowManualCallback(false)
      setCallbackInput('')
      await afterAccountBound(t('compute.codex.accountBound'), data.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmittingCallback(false)
    }
  }

  const handleImportLocal = async () => {
    setImportingLocal(true)
    setError(null)
    try {
      const res = await fetch(`${PREFIX}/codex-plugin/import-local`, { method: 'POST' })
      if (!res.ok) throw new Error(await parseApiError(res, t('compute.codex.errImportLocal')))
      const data = await res.json()
      await afterAccountBound(t('compute.codex.localImported'), data.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingLocal(false)
    }
  }

  const handleImportToken = async () => {
    const trimmed = credentialInput.trim()
    if (!trimmed) {
      setError(t('compute.codex.errEmptyToken'))
      return
    }
    setImportingToken(true)
    setError(null)
    try {
      const res = await fetch(`${PREFIX}/codex-plugin/import-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: trimmed, email: emailInput.trim() || undefined }),
      })
      if (!res.ok) throw new Error(await parseApiError(res, t('compute.codex.errImportToken')))
      const data = await res.json()
      setCredentialInput('')
      setEmailInput('')
      setShowAddBox(false)
      await afterAccountBound(t('compute.codex.tokenImported'), data.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingToken(false)
    }
  }

  const syncModels = async () => {
    setSyncing(true)
    setError(null)
    try {
      const result = await syncChannelModels('codex')
      setModels(result.models)
      const enabledList = await getEnabledModels('codex')
      setEnabledKeys(new Set(enabledList ?? result.models.map((m) => m.id)))
      flashNotice(result.message || t('compute.codex.syncedModels', { count: result.count }))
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
      const res = await testConnection('codex')
      setTestResult(res)
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const handleDelete = async (accountId: string) => {
    setDeletingId(accountId)
    setError(null)
    try {
      await deleteAccount('codex', accountId)
      await refresh(true)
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
      await toggleAccount('codex', accountId, enabled)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      await refresh(true)
    } finally {
      setTogglingId(null)
    }
  }

  const handleSetPrimary = async (accountId: string) => {
    setSettingPrimaryId(accountId)
    try {
      await setPrimaryAccount('codex', accountId)
      await refresh(true)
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
      const snap = await getAccountQuota('codex', accountId, force)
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
      await setEnabledModels('codex', Array.from(next))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      flashNotice(t('compute.common.modelsSaved'))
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
          <div className="ca-header-icon-badge ca-logo-codex">
            <CodexLogoIcon size={23} />
          </div>
          <div className="ca-compact-header-info">
            <div className="ca-compact-title-row">
              <h1 className="ca-compact-title">OpenAI Codex</h1>
              <span className={`ca-status-pill ${isConfigured ? 'active' : 'unconfigured'}`}>
                <span className="ca-pulse-dot" />
                {isConfigured ? t('compute.common.readyExperimental') : t('compute.common.unconfigured')}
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
              {t('compute.codex.subtitle')}
            </span>
          </div>
        </div>

        <div className="ca-compact-header-actions">
          <button
            type="button"
            className="ca-btn ca-btn-primary ca-btn-sm"
            onClick={() => void startLogin()}
            disabled={startingLogin || startingDevice || !!loginSession}
          >
            {startingLogin ? <Loader2 size={13} className="animate-spin" /> : <Globe size={13} />}
            {loginSession ? t('compute.common.waitingAuth') : t('compute.common.browserLogin')}
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            onClick={() => setShowAddBox((v) => !v)}
            disabled={!!loginSession}
          >
            <KeyRound size={13} />
            {t('compute.codex.deviceOrTokenBtn')}
          </button>
          {localStatus?.local_auth_exists && (
            <button
              type="button"
              className="ca-btn ca-btn-secondary ca-btn-sm"
              title={t('compute.codex.importLocalTip', { path: localStatus.local_auth_path || '~/.codex/auth.json' })}
              onClick={() => void handleImportLocal()}
              disabled={importingLocal}
            >
              {importingLocal ? <Loader2 size={13} className="animate-spin" /> : <FolderDown size={13} />}
              {importingLocal ? t('compute.common.importingEllipsis') : t('compute.common.importLocal')}
            </button>
          )}
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            onClick={() => void syncModels()}
            disabled={syncing || !isConfigured}
          >
            <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} />
            {syncing ? t('compute.common.syncingEllipsis') : t('compute.common.syncModels')}
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            onClick={() => void runTest()}
            disabled={testing || !isConfigured}
          >
            <Zap size={13} />
            {testing ? t('compute.common.testingEllipsis') : t('compute.common.speedTest')}
          </button>
        </div>
      </header>

      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>
                {loginSession.kind === 'device'
                  ? t('compute.codex.waitingDeviceTitle')
                  : t('compute.codex.waitingBrowserTitle')}
              </span>
            </div>
            <button type="button" className="ca-btn ca-btn-ghost ca-btn-xs" onClick={() => void cancelLogin()}>
              {t('compute.common.cancel')}
            </button>
          </div>

          {loginSession.kind === 'device' ? (
            <>
              <p className="ca-wb-inline-sub">
                {t('compute.codex.waitingDeviceDesc1')} <code>auth.openai.com/codex/device</code>{t('compute.codex.waitingDeviceDesc2')}
              </p>
              <div className="ca-wb-inline-row" style={{ flexWrap: 'wrap' }}>
                <code
                  style={{
                    fontSize: '18px',
                    fontWeight: 800,
                    letterSpacing: '0.12em',
                    padding: '6px 14px',
                    borderRadius: '8px',
                    background: 'var(--bg-secondary)',
                    border: '1px solid var(--border-color)',
                  }}
                >
                  {loginSession.userCode}
                </code>
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void copyText('device-code', loginSession.userCode || '')}
                >
                  {copiedKey === 'device-code' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'device-code' ? t('compute.codex.copiedDeviceCode') : t('compute.codex.copyDeviceCode')}
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void openExternal(loginSession.authUrl)}
                >
                  <ExternalLink size={12} />
                  {t('compute.codex.openVerifyPage')}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="ca-wb-inline-sub">
                {loginSession.callbackPortBusy
                  ? t('compute.codex.portBusyDesc')
                  : t('compute.codex.waitingBrowserDesc')}
              </p>
              <div className="ca-auth-step-actions" style={{ flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void openExternal(loginSession.authUrl)}
                >
                  <ExternalLink size={12} />
                  {t('compute.common.reopenAuthPage')}
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void copyText('oauth-url', loginSession.authUrl)}
                >
                  {copiedKey === 'oauth-url' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'oauth-url' ? t('compute.common.copied') : t('compute.common.copyAuthLink')}
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                  onClick={() => setShowManualCallback((v) => !v)}
                >
                  {showManualCallback ? t('compute.common.collapseManualCallback') : t('compute.common.expandManualCallback')}
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                  onClick={() => {
                    void cancelLogin().then(() => void startDeviceLogin())
                  }}
                >
                  <MonitorSmartphone size={12} />
                  {t('compute.codex.switchToDevice')}
                </button>
              </div>

              {showManualCallback && (
                <div className="ca-wb-inline-row" style={{ marginTop: '6px' }}>
                  <input
                    type="text"
                    className="ca-wb-text-input"
                    value={callbackInput}
                    onChange={(e) => setCallbackInput(e.target.value)}
                    placeholder={t('compute.codex.callbackPlaceholder')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void submitManualCallback()
                    }}
                  />
                  <button
                    type="button"
                    className="ca-btn ca-btn-primary ca-btn-sm"
                    onClick={() => void submitManualCallback()}
                    disabled={submittingCallback || !callbackInput.trim()}
                  >
                    {submittingCallback ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                    {submittingCallback ? t('compute.common.exchangingCallback') : t('compute.common.submitCallback')}
                  </button>
                </div>
              )}
            </>
          )}

          {loginSession.error && <div className="ca-wb-inline-error">{loginSession.error}</div>}
        </div>
      )}

      {showAddBox && !loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`ca-btn ${addTab === 'device' ? 'ca-btn-primary' : 'ca-btn-ghost'} ca-btn-xs`}
                onClick={() => setAddTab('device')}
              >
                <MonitorSmartphone size={12} />
                {t('compute.codex.tabDevice')}
              </button>
              <button
                type="button"
                className={`ca-btn ${addTab === 'token' ? 'ca-btn-primary' : 'ca-btn-ghost'} ca-btn-xs`}
                onClick={() => setAddTab('token')}
              >
                <KeyRound size={12} />
                {t('compute.codex.tabToken')}
              </button>
            </div>
            <button type="button" className="ca-btn ca-btn-ghost ca-btn-xs" onClick={() => setShowAddBox(false)}>
              {t('compute.common.collapse')}
            </button>
          </div>

          {addTab === 'device' ? (
            <>
              <p className="ca-wb-inline-sub">
                {t('compute.codex.deviceTabDesc1')} <code>auth.openai.com/codex/device</code> {t('compute.codex.deviceTabDesc2')}
              </p>
              <div className="ca-auth-step-actions">
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={() => void startDeviceLogin()}
                  disabled={startingDevice}
                >
                  {startingDevice ? <Loader2 size={13} className="animate-spin" /> : <MonitorSmartphone size={13} />}
                  {startingDevice ? t('compute.codex.requestingDevice') : t('compute.codex.getDeviceCode')}
                </button>
                {!localStatus?.local_auth_exists && (
                  <button
                    type="button"
                    className="ca-btn ca-btn-secondary ca-btn-sm"
                    onClick={() => void handleImportLocal()}
                    disabled={importingLocal}
                  >
                    <FolderDown size={13} />
                    {t('compute.codex.tryReadLocal')}
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <p className="ca-wb-inline-sub">
                {t('compute.codex.tokenTabDesc1')} <code>auth.json</code> {t('compute.codex.tokenTabDesc2')} <code>refresh_token</code>{t('compute.codex.tokenTabDesc3')}
              </p>
              <div className="ca-wb-inline-row" style={{ flexWrap: 'wrap' }}>
                <input
                  type="password"
                  className="ca-wb-text-input"
                  value={credentialInput}
                  onChange={(e) => setCredentialInput(e.target.value)}
                  placeholder={t('compute.codex.tokenPlaceholder')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleImportToken()
                  }}
                />
                <input
                  type="text"
                  className="ca-wb-text-input"
                  style={{ maxWidth: '170px', fontFamily: 'inherit' }}
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder={t('compute.codex.emailPlaceholder')}
                />
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={() => void handleImportToken()}
                  disabled={importingToken || !credentialInput.trim()}
                >
                  {importingToken ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {importingToken ? t('compute.common.importingEllipsis') : t('compute.codex.importAndSync')}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {error && (
        <div className="ca-test-alert err">
          <AlertCircle size={15} />
          <span className="ca-test-alert-text">{error}</span>
        </div>
      )}

      {testResult && (
        <div className={`ca-test-alert ${testResult.ok ? 'ok' : 'err'}`}>
          {testResult.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
          <span className="ca-test-alert-text">
            {testResult.ok ? (
              <>
                <strong>{t('compute.common.testPassedPrefix')}</strong>{t('compute.common.testLatencyPrefix')} <strong>{testResult.latency_ms}ms</strong>{t('compute.common.testModelsUpstreamMid')}{' '}
                <strong>{testResult.model_count ?? models.length}</strong> {t('compute.common.testModelsSuffix')}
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

      {!loading && accounts.length > 0 && (
        <div className="ca-section-head">
          <span className="ca-section-head-title">
            {t('compute.codex.nodesTitle')}
            <span className="ca-section-head-count">{accounts.length}</span>
          </span>
        </div>
      )}

      <div className="ca-account-cards-stack">
        {loading && accounts.length === 0 ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>{t('compute.codex.loadingPool')}</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-codex">
                <CodexLogoIcon size={28} />
              </div>
              <div className="ca-empty-card-text">
                <h3>{t('compute.codex.emptyTitle')}</h3>
                <p>
                  {t('compute.codex.emptyDesc')}
                </p>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-md"
                  onClick={() => void startLogin()}
                  disabled={startingLogin || startingDevice || !!loginSession}
                >
                  <Globe size={14} />
                  {t('compute.codex.emptyAction')}
                </button>
                {localStatus?.local_auth_exists && (
                  <button
                    type="button"
                    className="ca-btn ca-btn-secondary ca-btn-md"
                    onClick={() => void handleImportLocal()}
                    disabled={importingLocal}
                  >
                    <FolderDown size={14} />
                    {t('compute.codex.importLocalBtn')}
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          accounts.map((acc, idx) => {
            const isPrimary = idx === 0
            const isInPool = acc.enabled !== false
            const isCooling = acc.status === 'cooling'
            const isExpired = acc.status === 'expired'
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
                      {(acc.name || acc.email || 'C').charAt(0).toUpperCase()}
                    </div>
                    <div className="ca-account-identity-info">
                      <div className="ca-account-title-row">
                        <span className="ca-account-display-name">{acc.name || acc.email}</span>
                        {isInPool ? (
                          isPrimary ? (
                            <span className="ca-role-badge primary">
                              <Star size={10} fill="currentColor" /> {t('compute.common.primaryNode')}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="ca-role-badge standby is-clickable"
                              title={t('compute.common.clickToSetPrimary')}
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
                        {isExpired && <span className="ca-role-badge cooling">{t('compute.codex.reloginRequired')}</span>}
                        <span className="ca-account-email-pill">{authTypeBadgeText(acc.auth_type)}</span>
                      </div>
                      <span className="ca-account-email-sub">{acc.email}</span>
                    </div>
                  </div>

                  <div className="ca-account-card-right">
                    <button
                      type="button"
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      onClick={() => void handleLoadQuota(acc.id, true)}
                      disabled={quotaLoadingId === acc.id}
                    >
                      <RefreshCw size={11} className={quotaLoadingId === acc.id ? 'animate-spin' : ''} />
                      {t('compute.common.refreshQuota')}
                    </button>
                    <label
                      className="ca-pool-switch-wrap"
                      title={isInPool ? t('compute.common.poolSwitchOnTip') : t('compute.common.poolSwitchOffTip')}
                    >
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
                        {isInPool ? t('compute.common.enabled') : t('compute.common.stopped')}
                      </span>
                    </label>
                    <button
                      type="button"
                      className="ca-icon-btn-danger"
                      aria-label={t('compute.codex.deleteAria')}
                      title={t('compute.common.unlinkAccount')}
                      disabled={deletingId === acc.id}
                      onClick={() => void handleDelete(acc.id)}
                    >
                      {deletingId === acc.id ? (
                        <Loader2 size={13} className="animate-spin" />
                      ) : (
                        <Trash2 size={13} />
                      )}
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
                                    <span className={`ca-cp-bucket-pct ${lvl}`}>
                                      {pct !== null && (b.window === '5h' || b.window === 'weekly')
                                        ? `${pct}%`
                                        : b.reset_in || (pct !== null ? `${pct}%` : '—')}
                                    </span>
                                  </div>
                                  <div className="ca-cp-bar-track">
                                    <div
                                      className={`ca-cp-bar-fill ${lvl}`}
                                      style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }}
                                    />
                                  </div>
                                  {b.description && (
                                    <div className="ca-cp-bucket-sub">
                                      <span className="ca-cp-reset-text" title={b.description}>
                                        {b.description}
                                        {b.reset_in && (b.window === '5h' || b.window === 'weekly')
                                          ? t('compute.codex.quotaRemaining', { reset: b.reset_in })
                                          : ''}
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
            <span>{t('compute.codex.modelsTitle')}</span>
            <span className="ca-card-models-count-tag">
              {t('compute.common.enabledModelsCount', { enabled: enabledKeys.size, total: models.length })}
            </span>
          </div>
          <div className="ca-card-models-toggle-btn">
            <span>{modelsExpanded ? t('compute.common.collapse') : t('compute.common.expandSelectModels')}</span>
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
                  placeholder={t('compute.codex.searchModelsPlaceholder')}
                  className="ca-model-search-field"
                />
              </div>
              <div className="ca-quick-filter-group">
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set(models.map((m) => m.id)))}
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                >
                  {t('compute.common.selectAll')}
                </button>
                <button
                  type="button"
                  onClick={() => void saveModelSelection(new Set())}
                  className="ca-btn ca-btn-ghost ca-btn-xs"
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
                        </div>
                        <span className="ca-model-id-code">{m.id}</span>
                      </div>
                    </div>
                    <div className="ca-model-row-right">
                      <span className="ca-spec-pill">
                        {Array.isArray(m.context_windows) && m.context_windows.length >= 2
                          ? m.context_windows.map((w) => formatContextWindowShort(w)).join(' / ')
                          : m.context_window
                            ? formatContextWindowShort(m.context_window)
                            : t('compute.common.default')}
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
