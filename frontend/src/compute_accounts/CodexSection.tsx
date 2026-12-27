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
      return '浏览器授权'
    case 'device_code':
      return '设备码授权'
    case 'local_cli':
      return '本机 CLI 导入'
    case 'manual_token':
      return 'Token 导入'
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
      setError('复制到剪贴板失败，请手动复制')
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
      const suffix = syncedModels ? `并已自动同步 ${syncedModels} 款模型` : '并已就绪'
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
            isDevice ? 'Codex 设备码授权成功' : 'Codex 账号已绑定',
            result.synced_models
          )
        } else if (
          result.status === 'error' ||
          result.status === 'timeout' ||
          result.status === 'cancelled'
        ) {
          setError(result.error || 'Codex 授权超时或已取消，请重新发起')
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
      if (!response.ok) throw new Error(await parseApiError(response, '无法启动 Codex 浏览器授权'))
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
      if (!response.ok) throw new Error(await parseApiError(response, '无法获取 OpenAI 设备码'))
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
      setError('请粘贴浏览器最终跳转的地址（含 ?code=...）或授权码')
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
      if (!res.ok) throw new Error(await parseApiError(res, '提交回调链接失败'))
      const data = await res.json()
      setLoginSession(null)
      setShowManualCallback(false)
      setCallbackInput('')
      await afterAccountBound('Codex 账号已绑定', data.synced_models)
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
      if (!res.ok) throw new Error(await parseApiError(res, '导入本机 ~/.codex/auth.json 失败'))
      const data = await res.json()
      await afterAccountBound('已导入本机 Codex 登录态', data.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingLocal(false)
    }
  }

  const handleImportToken = async () => {
    const trimmed = credentialInput.trim()
    if (!trimmed) {
      setError('请粘贴 auth.json 内容或 Refresh Token')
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
      if (!res.ok) throw new Error(await parseApiError(res, '导入 Codex 凭据失败'))
      const data = await res.json()
      setCredentialInput('')
      setEmailInput('')
      setShowAddBox(false)
      await afterAccountBound('Codex 凭据导入成功', data.synced_models)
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
      flashNotice(result.message || `已同步 ${result.count} 款 Codex 模型`)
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
          <div className="ca-header-icon-badge ca-logo-codex">
            <CodexLogoIcon size={23} />
          </div>
          <div className="ca-compact-header-info">
            <div className="ca-compact-title-row">
              <h1 className="ca-compact-title">OpenAI Codex</h1>
              <span className={`ca-status-pill ${isConfigured ? 'active' : 'unconfigured'}`}>
                <span className="ca-pulse-dot" />
                {isConfigured ? '已就绪 · 实验通道' : '未配置'}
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
              ChatGPT 订阅 Responses 实验通道 · 无需本地 CLI · 支持多账号容灾、5h/周配额、图片与并发工具调用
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
            {loginSession ? '等待授权…' : '浏览器登录'}
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            onClick={() => setShowAddBox((v) => !v)}
            disabled={!!loginSession}
          >
            <KeyRound size={13} />
            设备码 / Token
          </button>
          {localStatus?.local_auth_exists && (
            <button
              type="button"
              className="ca-btn ca-btn-secondary ca-btn-sm"
              title={`导入本机 Codex 凭据（注意：建议优先用「浏览器登录」获取独立会话，避免与本机 Codex CLI 同时刷新 Refresh Token 互踢）：${localStatus.local_auth_path || '~/.codex/auth.json'}`}
              onClick={() => void handleImportLocal()}
              disabled={importingLocal}
            >
              {importingLocal ? <Loader2 size={13} className="animate-spin" /> : <FolderDown size={13} />}
              {importingLocal ? '导入中…' : '本机导入'}
            </button>
          )}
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
        </div>
      </header>

      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>
                {loginSession.kind === 'device'
                  ? '请在浏览器输入下方设备码完成 OpenAI 授权…'
                  : '等待浏览器完成 ChatGPT 授权…'}
              </span>
            </div>
            <button type="button" className="ca-btn ca-btn-ghost ca-btn-xs" onClick={() => void cancelLogin()}>
              取消
            </button>
          </div>

          {loginSession.kind === 'device' ? (
            <>
              <p className="ca-wb-inline-sub">
                已打开 <code>auth.openai.com/codex/device</code>，输入一次性授权码并确认后将自动绑定账号并同步模型。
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
                  {copiedKey === 'device-code' ? '已复制设备码' : '复制设备码'}
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void openExternal(loginSession.authUrl)}
                >
                  <ExternalLink size={12} />
                  打开验证页
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="ca-wb-inline-sub">
                {loginSession.callbackPortBusy
                  ? '检测到本机 1455 回调端口正被占用（可能已有 Codex CLI 或其他工具在运行）。请在浏览器登录完成后，复制最终地址栏链接粘贴到下方完成绑定，或改用设备码登录。'
                  : '已在系统默认浏览器打开 ChatGPT 授权页，授权完成后会自动回调换取 Token 并同步实时模型目录。'}
              </p>
              <div className="ca-auth-step-actions" style={{ flexWrap: 'wrap' }}>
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
                  onClick={() => void copyText('oauth-url', loginSession.authUrl)}
                >
                  {copiedKey === 'oauth-url' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'oauth-url' ? '已复制' : '复制授权链接'}
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                  onClick={() => setShowManualCallback((v) => !v)}
                >
                  {showManualCallback ? '收起手动回调' : '未自动跳转？手动粘贴回调'}
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                  onClick={() => {
                    void cancelLogin().then(() => void startDeviceLogin())
                  }}
                >
                  <MonitorSmartphone size={12} />
                  改用设备码登录
                </button>
              </div>

              {showManualCallback && (
                <div className="ca-wb-inline-row" style={{ marginTop: '6px' }}>
                  <input
                    type="text"
                    className="ca-wb-text-input"
                    value={callbackInput}
                    onChange={(e) => setCallbackInput(e.target.value)}
                    placeholder="粘贴浏览器地址栏的 http://localhost:1455/auth/callback?code=...&state=..."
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
                    {submittingCallback ? '交换中…' : '提交回调'}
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
                设备码授权（无回调端口）
              </button>
              <button
                type="button"
                className={`ca-btn ${addTab === 'token' ? 'ca-btn-primary' : 'ca-btn-ghost'} ca-btn-xs`}
                onClick={() => setAddTab('token')}
              >
                <KeyRound size={12} />
                导入 auth.json / Refresh Token
              </button>
            </div>
            <button type="button" className="ca-btn ca-btn-ghost ca-btn-xs" onClick={() => setShowAddBox(false)}>
              收起
            </button>
          </div>

          {addTab === 'device' ? (
            <>
              <p className="ca-wb-inline-sub">
                适合 1455 端口被占用、远程桌面或 WSL 环境：生成 8 位设备码并在 <code>auth.openai.com/codex/device</code> 确认即可自动绑定。
              </p>
              <div className="ca-auth-step-actions">
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={() => void startDeviceLogin()}
                  disabled={startingDevice}
                >
                  {startingDevice ? <Loader2 size={13} className="animate-spin" /> : <MonitorSmartphone size={13} />}
                  {startingDevice ? '请求设备码…' : '获取设备码并前往授权'}
                </button>
                {!localStatus?.local_auth_exists && (
                  <button
                    type="button"
                    className="ca-btn ca-btn-secondary ca-btn-sm"
                    onClick={() => void handleImportLocal()}
                    disabled={importingLocal}
                  >
                    <FolderDown size={13} />
                    尝试读取 ~/.codex/auth.json
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <p className="ca-wb-inline-sub">
                支持粘贴 <code>auth.json</code> 全文或 <code>refresh_token</code>，系统会自动换取可用 Token 并同步模型目录。提示：OpenAI Refresh Token 为一次性轮换，若从本机 CLI 导入，请避免两端同时在线刷新，建议优先用「浏览器登录」签发独立会话。
              </p>
              <div className="ca-wb-inline-row" style={{ flexWrap: 'wrap' }}>
                <input
                  type="password"
                  className="ca-wb-text-input"
                  value={credentialInput}
                  onChange={(e) => setCredentialInput(e.target.value)}
                  placeholder='粘贴 auth.json 内容或 rt_... Refresh Token'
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
                  placeholder="账号备注/邮箱（可选）"
                />
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={() => void handleImportToken()}
                  disabled={importingToken || !credentialInput.trim()}
                >
                  {importingToken ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {importingToken ? '导入中…' : '导入并同步'}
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
            ChatGPT 账号节点
            <span className="ca-section-head-count">{accounts.length}</span>
          </span>
        </div>
      )}

      <div className="ca-account-cards-stack">
        {loading && accounts.length === 0 ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>正在加载 Codex 算力池…</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-codex">
                <CodexLogoIcon size={28} />
              </div>
              <div className="ca-empty-card-text">
                <h3>尚未绑定 ChatGPT / Codex 账号</h3>
                <p>
                  点击「浏览器登录」完成 OpenAI 授权后，会自动绑定账号并同步实时可用模型、上下文窗口与 5h/周配额监控。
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
                  立即浏览器登录
                </button>
                {localStatus?.local_auth_exists && (
                  <button
                    type="button"
                    className="ca-btn ca-btn-secondary ca-btn-md"
                    onClick={() => void handleImportLocal()}
                    disabled={importingLocal}
                  >
                    <FolderDown size={14} />
                    导入本机 ~/.codex/auth.json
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
                        {isExpired && <span className="ca-role-badge cooling">需重新登录</span>}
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
                      刷新配额
                    </button>
                    <label
                      className="ca-pool-switch-wrap"
                      title={isInPool ? '已启用：参与模型调度' : '未启用：暂停调度'}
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
                        {isInPool ? '启用' : '停用'}
                      </span>
                    </label>
                    <button
                      type="button"
                      className="ca-icon-btn-danger"
                      aria-label="删除 Codex 账号"
                      title="解除账号关联"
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
                                          ? ` · 剩余 ${b.reset_in}`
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
            <span>Codex 模型目录</span>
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
                  placeholder="搜索 Codex 模型（如 gpt-6, astra, sol, luna...）"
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
                            : '默认'}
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
