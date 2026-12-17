/**
 * [Optional Plugin: Devin]
 * 独立自包含的 Devin (Cognition  / Cursor Connect-RPC) 算力账号面板组件。
 *
 * 拆除方式：删除本文件并移除 ComputeAccountsPanel.tsx 中的条件挂载即可。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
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
  Mail,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Ticket,
  Trash2,
  Zap,
} from 'lucide-react'
import { API_BASE } from '../api/base'
import { MODELS_CATALOG_CHANGED_EVENT } from '../api/chat'
import { getRuntime } from '../runtime'
import { renderBillingBadge } from './billingBadge'
import devinIconUrl from './icons/devin.png'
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
const DEVIN_KEYS_URL = 'https://app.devin.ai/settings/api-keys'
const DEVIN_SHOW_CODE_FALLBACK_URL =
  'https://app.devin.ai/auth/windsurf/show-auth-code?prompt=select_account&intent=windsurf&workflow=&from=redirect'

type DevinAddTab = 'code' | 'password' | 'key'

interface DevinLoginSession {
  loginId: string
  authUrl: string
  showCodeUrl: string
  error?: string
}

interface DevinLocalStatus {
  ok: boolean
  enabled: boolean
  keys_url: string
  homepage: string
  show_code_url?: string
  browser_login_supported?: boolean
  cli_credentials_exists: boolean
  cli_credentials_path?: string | null
  desktop_installed: boolean
  desktop_version?: string
  desktop_session_exists: boolean
  fast_context_token_exists: boolean
  any_local_available: boolean
}

export function DevinLogoIcon({ size = 24 }: { size?: number }) {
  return (
    <img
      src={devinIconUrl}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className="ca-native-icon-img"
    />
  )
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

async function fetchDevinPluginStatus(): Promise<DevinLocalStatus> {
  const res = await fetch(`${PREFIX}/devin-plugin/status`)
  if (!res.ok) {
    throw new Error(await parseApiError(res, '获取 Devin 插件状态失败'))
  }
  return res.json()
}

async function importDevinCredentialApi(
  credential: string,
  label: string
): Promise<{ ok: boolean; account: ComputeAccountItem; synced_models?: number }> {
  const res = await fetch(`${PREFIX}/devin-plugin/import-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential, label }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '导入 Devin 凭据失败'))
  }
  return res.json()
}

async function importLocalDevinApi(
  source: 'auto' | 'cli' | 'desktop' | 'fast_context' = 'auto',
  label = ''
): Promise<{ ok: boolean; account: ComputeAccountItem; synced_models?: number }> {
  const res = await fetch(`${PREFIX}/devin-plugin/import-local`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, label }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '导入本机 Devin 登录态失败'))
  }
  return res.json()
}

async function batchActionDevinApi(action: 'remove_invalid' | 'enable_all' | 'disable_all'): Promise<{
  ok: boolean
  affected: number
  total_accounts: number
}> {
  const res = await fetch(`${PREFIX}/devin-plugin/batch-action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '批量操作失败'))
  }
  return res.json()
}

async function startDevinBrowserLoginApi(): Promise<{
  ok: boolean
  login_id: string
  auth_url: string
  show_code_url: string
  redirect_uri: string
  expires_in: number
}> {
  const res = await fetch(`${PREFIX}/devin-plugin/login/start`, { method: 'POST' })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '无法启动 Devin 浏览器登录'))
  }
  return res.json()
}

async function completeDevinCallbackApi(
  loginId: string,
  callbackInput: string
): Promise<{ ok: boolean; account: ComputeAccountItem; synced_models?: number }> {
  const res = await fetch(`${PREFIX}/devin-plugin/login/complete-callback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login_id: loginId, callback_input: callbackInput }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '提交浏览器回调失败'))
  }
  return res.json()
}

async function exchangeDevinAuthCodeApi(
  code: string,
  label: string
): Promise<{ ok: boolean; account: ComputeAccountItem; synced_models?: number }> {
  const res = await fetch(`${PREFIX}/devin-plugin/exchange-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, label }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '兑换 Devin 授权码失败'))
  }
  return res.json()
}

async function loginDevinPasswordApi(
  email: string,
  password: string,
  label: string
): Promise<{ ok: boolean; account: ComputeAccountItem; synced_models?: number }> {
  const res = await fetch(`${PREFIX}/devin-plugin/login/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, label }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, 'Devin 邮箱密码登录失败'))
  }
  return res.json()
}

function getQuotaLevel(pct: number | null | undefined): 'ok' | 'warn' | 'danger' | 'idle' {
  if (pct === null || pct === undefined) return 'idle'
  if (pct <= 15) return 'danger'
  if (pct <= 40) return 'warn'
  return 'ok'
}

function authTypeBadgeText(authType?: string, hasRefresh?: boolean): string {
  switch (authType) {
    case 'browser_oauth':
      return '浏览器授权'
    case 'browser_code':
      return hasRefresh ? '授权码 · 自动续签' : '浏览器授权码'
    case 'auth1_login':
      return '邮密 · Auth1 续签'
    case 'auth1_token':
      return 'Auth1 自动续签'
    case 'api_key':
      return 'cog_ 自动续签'
    case 'local_cli':
      return 'CLI 自动跟随'
    case 'local_desktop':
      return '本机桌面端'
    case 'fast_context':
      return 'Fast Context 复用'
    case 'wf_bridge':
      return hasRefresh ? 'Auth1 自动续签' : 'Session Token'
    case 'session_token':
      return 'Session Token'
    default:
      return hasRefresh ? '自动续签' : 'Session Token'
  }
}

function renderDevinCostBadge(m: ModelCatalogItem) {
  const stdBadge = renderBillingBadge(m)
  if (stdBadge) return stdBadge
  const tier = m.cost_tier
  if (tier === 'low') {
    return (
      <span className="ca-tier-tag tag-med" title={m.billing_status_note || '低消耗档'}>
        低消耗
      </span>
    )
  }
  if (tier === 'medium') {
    return (
      <span className="ca-tier-tag tag-high" title={m.billing_status_note || '标准消耗档'}>
        标准档
      </span>
    )
  }
  if (tier === 'high') {
    return (
      <span className="ca-tier-tag tag-claude" title={m.billing_status_note || '高消耗档'}>
        高消耗
      </span>
    )
  }
  return null
}

interface Props {
  onAccountsChanged: () => void
}

export function DevinSection({ onAccountsChanged }: Props) {
  const [accounts, setAccounts] = useState<ComputeAccountItem[]>([])
  const [models, setModels] = useState<ModelCatalogItem[]>([])
  const [enabledKeys, setEnabledKeys] = useState<Set<string>>(new Set())
  const [localStatus, setLocalStatus] = useState<DevinLocalStatus | null>(null)

  const [loading, setLoading] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null)
  const [modelsExpanded, setModelsExpanded] = useState(true)
  const [modelSearch, setModelSearch] = useState('')

  const [startingLogin, setStartingLogin] = useState(false)
  const [loginSession, setLoginSession] = useState<DevinLoginSession | null>(null)
  const [copiedUrlKey, setCopiedUrlKey] = useState<string | null>(null)
  const [showManualCallback, setShowManualCallback] = useState(false)
  const [callbackInput, setCallbackInput] = useState('')
  const [submittingCallback, setSubmittingCallback] = useState(false)

  const [showAddBox, setShowAddBox] = useState(false)
  const [addTab, setAddTab] = useState<DevinAddTab>('code')
  const [authCodeInput, setAuthCodeInput] = useState('')
  const [submittingCode, setSubmittingCode] = useState(false)
  const [emailInput, setEmailInput] = useState('')
  const [passwordInput, setPasswordInput] = useState('')
  const [submittingPassword, setSubmittingPassword] = useState(false)
  const [credentialInput, setCredentialInput] = useState('')
  const [labelInput, setLabelInput] = useState('')
  const [importingKey, setImportingKey] = useState(false)
  const [importingLocal, setImportingLocal] = useState(false)
  const [batchActing, setBatchActing] = useState(false)
  const [accountSearch, setAccountSearch] = useState('')
  const [accountFilter, setAccountFilter] = useState<'all' | 'enabled' | 'disabled'>('all')

  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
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

  const loadAll = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true)
    try {
      const [accs, mdls, enabledList, status] = await Promise.all([
        listAccounts('devin'),
        listChannelModels('devin'),
        getEnabledModels('devin'),
        fetchDevinPluginStatus().catch(() => null),
      ])
      setAccounts(accs)
      setModels(mdls)
      setLocalStatus(status)
      if (enabledList && Array.isArray(enabledList)) {
        setEnabledKeys(new Set(enabledList))
      } else {
        setEnabledKeys(new Set(mdls.map((m) => m.id)))
      }
      const nextQuota: Record<string, AccountQuotaResult> = {}
      for (const a of accs) {
        if (a.quota) {
          nextQuota[a.id] = a.quota
        }
      }
      setQuotaMap(nextQuota)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (!quiet) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const afterAccountBound = useCallback(
    async (baseMessage: string, syncedModels?: number) => {
      const countTip = syncedModels ? `，已自动同步 ${syncedModels} 款可用模型` : ''
      flashNotice(`${baseMessage}${countTip}`)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
      await loadAll(true)
    },
    [flashNotice, onAccountsChanged, loadAll]
  )

  const copyToClipboard = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedUrlKey(key)
      window.setTimeout(() => setCopiedUrlKey((prev) => (prev === key ? null : prev)), 1800)
    } catch {
      setError('复制到剪贴板失败，请手动选中复制')
    }
  }, [])

  useEffect(() => {
    if (!loginSession) return
    let cancelled = false
    const timer = window.setInterval(async () => {
      if (cancelled) return
      try {
        const res = await fetch(`${PREFIX}/devin-plugin/login/poll/${encodeURIComponent(loginSession.loginId)}`)
        const result = await res.json()
        if (cancelled) return
        if (result.status === 'success') {
          setLoginSession(null)
          setShowManualCallback(false)
          setCallbackInput('')
          await afterAccountBound('Devin 浏览器授权成功', result.synced_models)
        } else if (result.status === 'error' || result.status === 'timeout' || result.status === 'cancelled') {
          setError(result.error || 'Devin 浏览器授权超时或已取消，请重新发起')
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

  const startBrowserLogin = async () => {
    setStartingLogin(true)
    setError(null)
    setShowAddBox(false)
    setShowManualCallback(false)
    setCallbackInput('')
    try {
      const result = await startDevinBrowserLoginApi()
      setLoginSession({
        loginId: result.login_id,
        authUrl: result.auth_url,
        showCodeUrl: result.show_code_url || localStatus?.show_code_url || DEVIN_SHOW_CODE_FALLBACK_URL,
      })
      await openExternal(result.auth_url)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setStartingLogin(false)
    }
  }

  const cancelBrowserLogin = async () => {
    const active = loginSession
    setLoginSession(null)
    setShowManualCallback(false)
    setCallbackInput('')
    if (active) {
      void fetch(`${PREFIX}/devin-plugin/login/cancel/${encodeURIComponent(active.loginId)}`, {
        method: 'POST',
      }).catch(() => undefined)
    }
  }

  const handleSubmitCallbackFallback = async () => {
    if (!loginSession) return
    const trimmed = callbackInput.trim()
    if (!trimmed) {
      setError('请粘贴浏览器回调链接（含 code=...）或授权码')
      return
    }
    setSubmittingCallback(true)
    setError(null)
    try {
      const res = await completeDevinCallbackApi(loginSession.loginId, trimmed)
      setLoginSession(null)
      setShowManualCallback(false)
      setCallbackInput('')
      await afterAccountBound('Devin 浏览器授权成功', res.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmittingCallback(false)
    }
  }

  const handleExchangeCode = async () => {
    const trimmed = authCodeInput.trim()
    if (!trimmed) {
      setError('请粘贴从 Devin 授权页面复制的授权码')
      return
    }
    setSubmittingCode(true)
    setError(null)
    try {
      const res = await exchangeDevinAuthCodeApi(trimmed, labelInput.trim())
      setAuthCodeInput('')
      setLabelInput('')
      setShowAddBox(false)
      await afterAccountBound('Devin 浏览器授权码绑定成功', res.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmittingCode(false)
    }
  }

  const handlePasswordLogin = async () => {
    const email = emailInput.trim()
    if (!email || !passwordInput) {
      setError('请输入 Devin  / Cursor 账号邮箱和密码')
      return
    }
    setSubmittingPassword(true)
    setError(null)
    try {
      const res = await loginDevinPasswordApi(email, passwordInput, labelInput.trim())
      setPasswordInput('')
      setLabelInput('')
      setShowAddBox(false)
      await afterAccountBound('Devin 邮箱密码登录成功', res.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmittingPassword(false)
    }
  }

  const handleImportKey = async () => {
    const trimmed = credentialInput.trim()
    if (!trimmed) {
      setError('请粘贴 cog_ API Key、auth1_ 长期令牌或 devin-session-token$ 令牌')
      return
    }
    setImportingKey(true)
    setError(null)
    try {
      const res = await importDevinCredentialApi(trimmed, labelInput.trim())
      setCredentialInput('')
      setLabelInput('')
      setShowAddBox(false)
      await afterAccountBound('Devin 账号已接入', res.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingKey(false)
    }
  }

  const handleImportLocal = async (source: 'auto' | 'cli' | 'desktop' | 'fast_context' = 'auto') => {
    setImportingLocal(true)
    setError(null)
    try {
      const res = await importLocalDevinApi(source)
      await afterAccountBound('已从本机导入 Devin 登录态', res.synced_models)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setImportingLocal(false)
    }
  }

  const handleBatchAction = async (action: 'remove_invalid' | 'enable_all' | 'disable_all') => {
    setBatchActing(true)
    setError(null)
    try {
      const res = await batchActionDevinApi(action)
      if (action === 'remove_invalid') {
        flashNotice(res.affected > 0 ? `已清理 ${res.affected} 个失效账号` : '当前无失效账号')
      } else if (action === 'enable_all') {
        flashNotice(`已启用 ${res.affected} 个账号`)
      } else {
        flashNotice(`已停用 ${res.affected} 个账号`)
      }
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
      await loadAll(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBatchActing(false)
    }
  }

  const syncModels = async () => {
    setSyncing(true)
    setError(null)
    try {
      const result = await syncChannelModels('devin')
      if (result.ok && Array.isArray(result.models)) {
        setModels(result.models)
        const enabledList = await getEnabledModels('devin')
        if (enabledList && Array.isArray(enabledList)) {
          setEnabledKeys(new Set(enabledList))
        } else {
          setEnabledKeys(new Set(result.models.map((m) => m.id)))
        }
        flashNotice(`已同步 ${result.count} 款 Devin 授权模型`)
        window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
        onAccountsChanged()
      }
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
      const res = await testConnection('devin')
      setTestResult(res)
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setTesting(false)
    }
  }

  const handleDelete = async (accountId: string, label?: string) => {
    if (!window.confirm(`确定要解除 Devin 账号【${label || accountId}】的关联吗？`)) return
    setDeletingId(accountId)
    setError(null)
    try {
      await deleteAccount('devin', accountId)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
      await loadAll(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeletingId(null)
    }
  }

  const handleTogglePool = async (accountId: string, enabled: boolean) => {
    setTogglingId(accountId)
    setError(null)
    try {
      await toggleAccount('devin', accountId, enabled)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
      await loadAll(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setTogglingId(null)
    }
  }

  const handleSetPrimary = async (accountId: string) => {
    setSettingPrimaryId(accountId)
    setError(null)
    try {
      await setPrimaryAccount('devin', accountId)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged()
      await loadAll(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSettingPrimaryId(null)
    }
  }

  const handleLoadQuota = async (accountId: string, force = false) => {
    setQuotaLoadingId(accountId)
    setError(null)
    try {
      const snap = await getAccountQuota('devin', accountId, force)
      setQuotaMap((prev) => ({ ...prev, [accountId]: snap }))
      if (snap.ok) {
        await loadAll(true)
      }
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
      await setEnabledModels('devin', Array.from(next))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      flashNotice('模型配置已生效')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const filteredAccounts = useMemo(() => {
    const q = accountSearch.trim().toLowerCase()
    return accounts.filter((a) => {
      if (accountFilter === 'enabled' && a.enabled === false) return false
      if (accountFilter === 'disabled' && a.enabled !== false) return false
      if (!q) return true
      return (
        (a.name || '').toLowerCase().includes(q) ||
        (a.email || '').toLowerCase().includes(q) ||
        (a.auth_type || '').toLowerCase().includes(q)
      )
    })
  }, [accounts, accountSearch, accountFilter])

  const enabledAccountsCount = useMemo(
    () => accounts.filter((a) => a.enabled !== false).length,
    [accounts]
  )
  const disabledAccountsCount = accounts.length - enabledAccountsCount

  const invalidAccountsCount = useMemo(
    () =>
      accounts.filter((a) => {
        const q = quotaMap[a.id] || a.quota
        return (
          a.status === 'expired' ||
          a.auth_error_code === 'AT_EXPIRED' ||
          (q && q.ok === false && q.error_code === 'AT_EXPIRED')
        )
      }).length,
    [accounts, quotaMap]
  )

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    if (!q) return models
    return models.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
  }, [models, modelSearch])

  const freeModelsCount = useMemo(
    () => models.filter((m) => m.cost_tier === 'free' || m.multiplier === 0).length,
    [models]
  )

  const showCodeUrl = loginSession?.showCodeUrl || localStatus?.show_code_url || DEVIN_SHOW_CODE_FALLBACK_URL

  const openAddTab = (tab: DevinAddTab) => {
    setAddTab(tab)
    setShowAddBox(true)
    setError(null)
  }

  const localHintText = useMemo(() => {
    if (!localStatus) return ''
    const found: string[] = []
    if (localStatus.cli_credentials_exists) found.push('CLI credentials.toml')
    if (localStatus.desktop_session_exists) found.push('Devin 桌面端')
    if (localStatus.fast_context_token_exists) found.push('Fast Context')
    return found.length > 0
      ? `已检测到本机：${found.join(' / ')}（未安装也可直接浏览器登录）`
      : '无需安装 Devin 客户端，支持浏览器一键登录、授权码、邮箱密码或 cog_ Key'
  }, [localStatus])

  const isConfigured = accounts.length > 0

  return (
    <>
      <header className="ca-compact-header">
        <div className="ca-compact-header-left">
          <div className="ca-header-icon-badge ca-logo-devin">
            <DevinLogoIcon size={40} />
          </div>
          <div className="ca-compact-header-info">
            <div className="ca-compact-title-row">
              <h1 className="ca-compact-title">Devin 算力账号</h1>
              <span className={`ca-status-pill ${isConfigured ? 'active' : 'unconfigured'}`}>
                <span className="ca-pulse-dot" />
                {isConfigured ? '已接入 · Connect-RPC' : '未配置'}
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
              Cognition Devin 直连池 · 支持浏览器登录、持久 Key 与多号故障转移
            </span>
          </div>
        </div>

        <div className="ca-compact-header-actions">
          <button
            type="button"
            className="ca-btn ca-btn-primary ca-btn-sm"
            onClick={() => void startBrowserLogin()}
            disabled={startingLogin || !!loginSession}
          >
            {startingLogin ? <Loader2 size={13} className="animate-spin" /> : <Globe size={13} />}
            {loginSession ? '等待授权…' : '浏览器登录'}
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            onClick={() => {
              if (showAddBox) {
                setShowAddBox(false)
              } else {
                openAddTab('key')
              }
            }}
          >
            <KeyRound size={13} />
            授权码 / Key
          </button>
          <button
            type="button"
            className="ca-btn ca-btn-secondary ca-btn-sm"
            title={localHintText || '自动读取本机 Devin CLI / 桌面端 / Fast Context 登录态'}
            onClick={() => void handleImportLocal('auto')}
            disabled={importingLocal}
          >
            {importingLocal ? <Loader2 size={13} className="animate-spin" /> : <FolderDown size={13} />}
            {importingLocal ? '导入中…' : '本机导入'}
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
        </div>
      </header>

      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>等待浏览器完成 Devin 官方授权（无需安装本机客户端）…</span>
            </div>
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-xs"
              onClick={() => void cancelBrowserLogin()}
            >
              取消
            </button>
          </div>
          <p className="ca-wb-inline-sub">
            已在系统浏览器打开 <code>app.devin.ai</code> 官方登录页（支持 Google / GitHub / 企业 SSO / 邮箱登录）。
            授权完成后会自动通过本机 <code>127.0.0.1</code> loopback 回调换取 Token 并同步可用模型。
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
              onClick={() => void copyToClipboard('pkce', loginSession.authUrl)}
            >
              {copiedUrlKey === 'pkce' ? <Check size={12} /> : <Copy size={12} />}
              {copiedUrlKey === 'pkce' ? '已复制' : '复制授权链接'}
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
                const targetUrl = loginSession.showCodeUrl || showCodeUrl
                void cancelBrowserLogin()
                openAddTab('code')
                void openExternal(targetUrl)
              }}
            >
              <Ticket size={12} />
              改用浏览器授权码模式
            </button>
          </div>

          {showManualCallback && (
            <div className="ca-wb-inline-row" style={{ marginTop: '8px' }}>
              <input
                type="text"
                className="ca-wb-text-input"
                value={callbackInput}
                onChange={(e) => setCallbackInput(e.target.value)}
                placeholder="粘贴浏览器地址栏的 http://127.0.0.1:.../callback?code=...&state=..."
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleSubmitCallbackFallback()
                }}
              />
              <button
                type="button"
                className="ca-btn ca-btn-primary ca-btn-sm"
                onClick={() => void handleSubmitCallbackFallback()}
                disabled={submittingCallback || !callbackInput.trim()}
              >
                {submittingCallback ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                {submittingCallback ? '交换中…' : '提交回调'}
              </button>
            </div>
          )}

          {loginSession.error && <div className="ca-wb-inline-error">{loginSession.error}</div>}
        </div>
      )}

      {showAddBox && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header" style={{ flexWrap: 'wrap', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className={`ca-btn ${addTab === 'code' ? 'ca-btn-primary' : 'ca-btn-ghost'} ca-btn-xs`}
                onClick={() => setAddTab('code')}
              >
                <Ticket size={12} />
                浏览器授权码
              </button>
              <button
                type="button"
                className={`ca-btn ${addTab === 'password' ? 'ca-btn-primary' : 'ca-btn-ghost'} ca-btn-xs`}
                onClick={() => setAddTab('password')}
              >
                <Mail size={12} />
                邮箱密码登录
              </button>
              <button
                type="button"
                className={`ca-btn ${addTab === 'key' ? 'ca-btn-primary' : 'ca-btn-ghost'} ca-btn-xs`}
                onClick={() => setAddTab('key')}
              >
                <KeyRound size={12} />
                Key / Token
              </button>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              {addTab === 'key' && (
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void openExternal(DEVIN_KEYS_URL)}
                >
                  <ExternalLink size={11} />
                  获取 cog_ Key
                </button>
              )}
              <button
                type="button"
                className="ca-btn ca-btn-ghost ca-btn-xs"
                onClick={() => setShowAddBox(false)}
              >
                收起
              </button>
            </div>
          </div>

          {addTab === 'code' && (
            <>
              <p className="ca-wb-inline-sub">
                适合远程浏览器或本机 loopback 受限场景：第 1 步在浏览器打开官方授权码页并登录复制授权码，第 2 步粘贴到下方完成兑换（若返回 <code>auth1_</code> 将自动启用长期续签）。
              </p>
              <div className="ca-auth-step-actions" style={{ marginBottom: '6px' }}>
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void openExternal(showCodeUrl)}
                >
                  <ExternalLink size={12} />
                  1. 打开 Devin 授权码页
                </button>
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-xs"
                  onClick={() => void copyToClipboard('show-code', showCodeUrl)}
                >
                  {copiedUrlKey === 'show-code' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedUrlKey === 'show-code' ? '已复制链接' : '复制授权码页链接'}
                </button>
              </div>
              <div className="ca-wb-inline-row">
                <input
                  type="password"
                  className="ca-wb-text-input"
                  value={authCodeInput}
                  onChange={(e) => setAuthCodeInput(e.target.value)}
                  placeholder="2. 粘贴浏览器页面显示的授权码"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleExchangeCode()
                  }}
                />
                <input
                  type="text"
                  className="ca-wb-text-input"
                  style={{ maxWidth: '150px', fontFamily: 'inherit' }}
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  placeholder="备注名（可选）"
                />
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={() => void handleExchangeCode()}
                  disabled={submittingCode || !authCodeInput.trim()}
                >
                  {submittingCode ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {submittingCode ? '兑换中…' : '兑换并绑定'}
                </button>
              </div>
            </>
          )}

          {addTab === 'password' && (
            <>
              <p className="ca-wb-inline-sub">
                适用于使用邮箱和密码注册的 Devin  / Cursor 账号，登录后自动保留 <code>auth1_</code> 长期凭据以支持会话自动续签。若账号通过 Google / GitHub / 企业 SSO 注册，请点击上方「浏览器登录」。
              </p>
              <div className="ca-wb-inline-row" style={{ flexWrap: 'wrap' }}>
                <input
                  type="email"
                  className="ca-wb-text-input"
                  style={{ minWidth: '180px', fontFamily: 'inherit' }}
                  value={emailInput}
                  onChange={(e) => setEmailInput(e.target.value)}
                  placeholder="Devin  / Cursor 邮箱"
                />
                <input
                  type="password"
                  className="ca-wb-text-input"
                  style={{ minWidth: '160px' }}
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  placeholder="账号密码"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handlePasswordLogin()
                  }}
                />
                <input
                  type="text"
                  className="ca-wb-text-input"
                  style={{ maxWidth: '140px', fontFamily: 'inherit' }}
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  placeholder="备注名（可选）"
                />
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={() => void handlePasswordLogin()}
                  disabled={submittingPassword || !emailInput.trim() || !passwordInput}
                >
                  {submittingPassword ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {submittingPassword ? '登录中…' : '登录并绑定'}
                </button>
              </div>
            </>
          )}

          {addTab === 'key' && (
            <>
              <p className="ca-wb-inline-sub">
                支持粘贴 <code>cog_...</code> 持久 API Key（零过期自动铸币）、<code>auth1_...</code> 长期凭证（自动续签）
                或 <code>devin-session-token$...</code> 会话令牌；凭据仅保存在本地算力池配置中。
              </p>

              <div className="ca-wb-inline-row">
                <input
                  type="password"
                  className="ca-wb-text-input"
                  value={credentialInput}
                  onChange={(e) => setCredentialInput(e.target.value)}
                  placeholder="粘贴 cog_... / auth1_... / devin-session-token$..."
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleImportKey()
                  }}
                />
                <input
                  type="text"
                  className="ca-wb-text-input"
                  style={{ maxWidth: '150px', fontFamily: 'inherit' }}
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  placeholder="备注名（可选）"
                />
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-sm"
                  onClick={() => void handleImportKey()}
                  disabled={importingKey || !credentialInput.trim()}
                >
                  {importingKey ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {importingKey ? '验证中…' : '验证并加入'}
                </button>
              </div>

              {localStatus?.any_local_available && (
                <div className="ca-auth-step-actions">
                  {localStatus.cli_credentials_exists && (
                    <button
                      type="button"
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      onClick={() => void handleImportLocal('cli')}
                      disabled={importingLocal}
                    >
                      <FolderDown size={11} />
                      导入 CLI credentials.toml
                    </button>
                  )}
                  {localStatus.desktop_session_exists && (
                    <button
                      type="button"
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      onClick={() => void handleImportLocal('desktop')}
                      disabled={importingLocal}
                    >
                      <FolderDown size={11} />
                      导入本机 Devin 桌面端
                      {localStatus.desktop_version ? ` (${localStatus.desktop_version})` : ''}
                    </button>
                  )}
                  {localStatus.fast_context_token_exists && (
                    <button
                      type="button"
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      onClick={() => void handleImportLocal('fast_context')}
                      disabled={importingLocal}
                    >
                      <FolderDown size={11} />
                      复用 Fast Context 凭据
                    </button>
                  )}
                </div>
              )}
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
                <strong>连通性测试通过：</strong>延迟 <strong>{testResult.latency_ms}ms</strong>
                {testResult.email ? <>（{testResult.email}）</> : null}，当前目录{' '}
                <strong>{models.length}</strong> 款可用模型。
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
        <div className="ca-section-head ca-devin-pool-head">
          <span className="ca-section-head-title">
            Devin 账号节点
            <span className="ca-section-head-count">
              {filteredAccounts.length === accounts.length
                ? accounts.length
                : `${filteredAccounts.length} / ${accounts.length}`}
            </span>
          </span>
          {accounts.length >= 2 && (
            <div className="ca-devin-pool-tools">
              {accounts.length >= 6 && (
                <div className="ca-search-input-box ca-devin-pool-search">
                  <Search size={12} className="ca-search-icon" />
                  <input
                    type="text"
                    value={accountSearch}
                    onChange={(e) => setAccountSearch(e.target.value)}
                    placeholder="搜索账号…"
                    className="ca-model-search-field"
                  />
                </div>
              )}
              {accounts.length >= 4 && (
                <>
                  <button
                    type="button"
                    className={`ca-btn ${accountFilter === 'all' ? 'ca-btn-secondary' : 'ca-btn-ghost'} ca-btn-xs`}
                    onClick={() => setAccountFilter('all')}
                  >
                    全部
                  </button>
                  <button
                    type="button"
                    className={`ca-btn ${accountFilter === 'enabled' ? 'ca-btn-secondary' : 'ca-btn-ghost'} ca-btn-xs`}
                    onClick={() => setAccountFilter('enabled')}
                  >
                    已启用 ({enabledAccountsCount})
                  </button>
                  {disabledAccountsCount > 0 && (
                    <button
                      type="button"
                      className={`ca-btn ${accountFilter === 'disabled' ? 'ca-btn-secondary' : 'ca-btn-ghost'} ca-btn-xs`}
                      onClick={() => setAccountFilter('disabled')}
                    >
                      已停用 ({disabledAccountsCount})
                    </button>
                  )}
                </>
              )}
              {disabledAccountsCount > 0 && (
                <button
                  type="button"
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                  onClick={() => void handleBatchAction('enable_all')}
                  disabled={batchActing}
                >
                  全部启用
                </button>
              )}
              {enabledAccountsCount > 0 && (
                <button
                  type="button"
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                  onClick={() => void handleBatchAction('disable_all')}
                  disabled={batchActing}
                >
                  全部停用
                </button>
              )}
              {invalidAccountsCount > 0 && (
                <button
                  type="button"
                  className="ca-btn ca-btn-ghost ca-btn-xs"
                  style={{ color: 'var(--ca-danger)' }}
                  onClick={() => void handleBatchAction('remove_invalid')}
                  disabled={batchActing}
                >
                  <Trash2 size={11} />
                  清理失效 ({invalidAccountsCount})
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className={`ca-account-cards-stack ${accounts.length > 5 ? 'is-scrollable-pool' : ''}`}>
        {loading && accounts.length === 0 ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>正在加载 Devin 算力池…</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-devin">
                <DevinLogoIcon size={44} />
              </div>
              <div className="ca-empty-card-text">
                <h3>尚未绑定 Devin 账号</h3>
                <p>
                  点击「浏览器一键登录」即可直接调出系统浏览器完成官方授权并自动获取可用 Token，
                  <strong>无需在本机安装 Devin 客户端或 CLI</strong>；同时也支持浏览器授权码、邮箱密码、
                  <code>cog_</code> 持久 API Key 与本机登录态导入。
                </p>
                {localHintText && (
                  <p style={{ marginTop: '6px', fontSize: '11.5px', color: 'var(--ca-accent-deep)' }}>
                    {localHintText}
                  </p>
                )}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', justifyContent: 'center' }}>
                <button
                  type="button"
                  className="ca-btn ca-btn-primary ca-btn-md"
                  onClick={() => void startBrowserLogin()}
                  disabled={startingLogin || !!loginSession}
                >
                  {startingLogin ? <Loader2 size={14} className="animate-spin" /> : <Globe size={14} />}
                  {loginSession ? '等待浏览器授权…' : '浏览器一键登录'}
                </button>
                {localStatus?.any_local_available && (
                  <button
                    type="button"
                    className="ca-btn ca-btn-secondary ca-btn-md"
                    onClick={() => void handleImportLocal('auto')}
                    disabled={importingLocal}
                  >
                    {importingLocal ? <Loader2 size={14} className="animate-spin" /> : <FolderDown size={14} />}
                    一键导入本机 Devin
                  </button>
                )}
                <button
                  type="button"
                  className="ca-btn ca-btn-secondary ca-btn-md"
                  onClick={() => openAddTab('code')}
                >
                  <KeyRound size={14} />
                  授权码 / 密码 / Key
                </button>
              </div>
            </div>
          </div>
        ) : (
          filteredAccounts.map((acc) => {
            const isPrimary = accounts[0]?.id === acc.id
            const isInPool = acc.enabled !== false
            const isCooling = acc.status === 'cooling'
            const q = quotaMap[acc.id]
            const isExpired =
              acc.status === 'expired' ||
              acc.auth_error_code === 'AT_EXPIRED' ||
              (q && q.ok === false && q.error_code === 'AT_EXPIRED')
            const groups = q?.groups || []

            return (
              <article
                key={acc.id}
                className={`ca-account-master-card ${!isInPool ? 'is-disabled' : ''} ${isPrimary && isInPool ? 'is-primary' : ''}`}
              >
                <div className="ca-account-card-header">
                  <div className="ca-account-card-left">
                    <div className="ca-account-avatar-char">
                      {(acc.name || acc.email || 'D').charAt(0).toUpperCase()}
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
                        <span className="ca-spec-pill">
                          {authTypeBadgeText(acc.auth_type, acc.has_refresh_token)}
                        </span>
                        {isCooling && <span className="ca-role-badge cooling">冷却避让中</span>}
                        {isExpired && (
                          <span className="ca-role-badge cooling" style={{ color: 'var(--ca-danger)' }}>
                            已失效
                          </span>
                        )}
                      </div>
                      <span className="ca-account-email-sub">
                        {acc.email}
                        {acc.domain && acc.domain !== 'server.codeium.com' ? ` · ${acc.domain}` : ''}
                      </span>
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
                      aria-label="删除 Devin 账号"
                      title="解除账号关联"
                      disabled={deletingId === acc.id}
                      onClick={() => void handleDelete(acc.id, acc.email || acc.name)}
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
                                      {pct !== null ? `${pct}%` : '—'}
                                      {b.reset_in && b.reset_in !== `${pct}%` ? ` · ${b.reset_in}` : ''}
                                    </span>
                                  </div>
                                  <div className="ca-cp-bar-track">
                                    <div
                                      className={`ca-cp-bar-fill ${lvl}`}
                                      style={{ width: `${Math.max(0, Math.min(100, pct ?? 0))}%` }}
                                    />
                                  </div>
                                  {(b.reset_formatted || b.description) && (
                                    <div className="ca-cp-bucket-sub">
                                      <span className="ca-cp-reset-text" title={b.description || b.reset_formatted}>
                                        {b.reset_formatted || b.description}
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
            <span>Devin 模型目录</span>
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
                  placeholder="搜索 Devin 模型（如 swe, claude, gpt, gemini, glm...）"
                  className="ca-model-search-field"
                />
              </div>
              <div className="ca-quick-filter-group">
                {freeModelsCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      void saveModelSelection(
                        new Set(
                          models
                            .filter((m) => m.cost_tier === 'free' || m.multiplier === 0)
                            .map((m) => m.id)
                        )
                      )
                    }
                    className="ca-btn ca-btn-ghost ca-btn-xs"
                  >
                    仅免费档 ({freeModelsCount})
                  </button>
                )}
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
                          {renderDevinCostBadge(m)}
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
