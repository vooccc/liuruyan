/**
 * [Optional Plugin: Qoder]
 * 独立自包含的 Qoder（国内版 qoder.cn + 国际版 qoder.com + 团队版 qoder.com.cn）算力账号面板组件。
 *
 * 拆除方式：删除本文件并移除 ComputeAccountsPanel.tsx 中的条件挂载即可。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Building2,
  CalendarCheck,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  ExternalLink,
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

type QoderSiteId = 'qoder-cn' | 'qoder' | 'qoder-team'
type EnterpriseMode = 'vpc' | 'dedicated'

export function QoderLogoIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
    >
      <path
        d="M23.376 14.458v-4.056c0-2.304-1.003-4.154-2.748-5.075L11.612.574l-.046.086-.045.086c1.68.886 2.644 2.673 2.644 4.902v4.056a7.928 7.928 0 01-.014.454l-.005.061c-.005.081-.01.164-.018.245a4.897 4.897 0 01-.011.1l-.01.076c-.008.068-.015.135-.025.203l-.018.113-.01.058a9.99 9.99 0 01-.098.513l-.007.03a7.209 7.209 0 01-.074.294l-.024.086c-.027.099-.056.197-.087.296l-.027.085a9.592 9.592 0 01-.111.323l-.033.085-.018.046c-.032.082-.064.166-.098.248-.019.048-.04.096-.061.145l-.007.017a6 6 0 01-.084.187c-.024.056-.05.11-.077.165-.03.061-.058.122-.089.182a9.423 9.423 0 01-.176.332c-.03.056-.062.111-.094.167-.031.053-.062.108-.095.16-.033.055-.066.11-.101.164-.033.053-.065.104-.1.155-.034.055-.07.107-.111.169l-.099.144a15.193 15.193 0 01-.34.457c-.04.05-.08.102-.121.151l-.107.128-.007.008a6.987 6.987 0 01-.262.298l-.149.16-.116.12a9.562 9.562 0 01-.204.198l-.03.03-.072.069a9.05 9.05 0 01-.263.235l-.025.022-.029.026-.042.035a11.7 11.7 0 01-.22.18l-.07.055-.018.013a8.904 8.904 0 01-.194.146c-.029.02-.057.042-.086.063a7.7 7.7 0 01-.22.152l-.057.04a8.865 8.865 0 01-.293.185l-.062.037a10.424 10.424 0 01-.307.173l-.037.02-.196.103-.108.052-.012.006a6.196 6.196 0 01-.315.143c-.065.028-.13.054-.196.08l-.035.014-.086.034c-.07.026-.143.05-.215.075l-.039.014-.064.023a8.056 8.056 0 01-.323.097l-.63.173a7.285 7.285 0 01-.33.08l-.07.015c-.053.012-.104.023-.157.032l-.065.011-.085.015a2.332 2.332 0 01-.194.027l-.085.01a4.715 4.715 0 01-.16.018l-.034.003a4.861 4.861 0 01-.246.016h-.033a2.714 2.714 0 01-.155.005h-.106a3.384 3.384 0 01-.225-.007H4.86l-.15-.012-.066-.006a5.586 5.586 0 01-.187-.02l-.04-.005a5.14 5.14 0 01-.219-.035l-.054-.01a6.943 6.943 0 01-.347-.082l-.03-.008-.038-.01a5.034 5.034 0 01-.269-.086l-.063-.023a4.216 4.216 0 01-.188-.073l-.071-.031-.016-.007a4.959 4.959 0 01-.16-.074l-.026-.013a.164.164 0 00-.014-.007l-.671-.351.486.486h.016l8.995 4.742.093.048.03.014.02.01c.056.026.111.052.169.076l.016.008.073.032.195.076.022.008a.718.718 0 01.03.012l.014.004a4.693 4.693 0 00.323.1l.027.007c.073.02.147.038.22.055l.018.004.027.006.066.013.088.016c.075.014.15.026.226.038l.042.004c.064.009.128.016.193.022l.126.012.06.003.05.002.098.005c.046.002.094.002.14.003h.12c.05 0 .1-.002.161-.005h.033l.07-.004a6.17 6.17 0 00.184-.014l.033-.003a.753.753 0 00.058-.005l.108-.012.081-.01.08-.01.129-.021.082-.014.071-.012c.054-.01.107-.021.16-.033l.066-.013.059-.013c.096-.022.192-.046.287-.073l.63-.172a7.354 7.354 0 00.397-.122l.04-.015c.075-.025.149-.051.222-.078.032-.011.062-.024.093-.037l.03-.012c.067-.027.135-.054.2-.082l.128-.056.195-.09.021-.01.102-.05c.068-.034.135-.069.202-.105l.037-.02.073-.038c.08-.044.16-.092.24-.139l.026-.015a8.086 8.086 0 00.322-.2l.065-.045 1.98.902a1.748 1.748 0 002.472-1.59v-7.33l.004.004z"
        opacity=".5"
      />
      <path d="M11.617.576a3.904 3.904 0 00-.093-.047c-.016-.009-.033-.016-.05-.024a5.854 5.854 0 00-.166-.077l-.09-.04a4.094 4.094 0 00-.194-.074c-.017-.006-.035-.015-.053-.02l-.013-.005a5.18 5.18 0 00-.277-.088l-.07-.019a4.034 4.034 0 00-.219-.053c-.015-.003-.03-.008-.044-.012L10.253.1l-.057-.011a5.177 5.177 0 00-.225-.036L9.928.047a5.972 5.972 0 00-.191-.022L9.669.02a1.33 1.33 0 00-.058-.005L9.515.009a4.058 4.058 0 00-.111-.005C9.354 0 9.304 0 9.254 0h-.109c-.052 0-.106.004-.16.004L8.884.01A5.32 5.32 0 008.7.022l-.083.006h-.008c-.05.005-.1.013-.15.019l-.12.014c-.056.008-.112.018-.169.028-.037.006-.074.011-.11.018a7.054 7.054 0 00-.572.133l-.63.172c-.111.031-.22.064-.33.1-.037.011-.072.025-.108.037a12.91 12.91 0 00-.345.126c-.067.027-.133.054-.2.083l-.128.055a11.916 11.916 0 00-.318.15 7.376 7.376 0 00-.311.163c-.082.045-.16.092-.24.14a9.424 9.424 0 00-.35.218l-.016.01-.06.04a9.242 9.242 0 00-.51.37 12.54 12.54 0 00-.315.254l-.043.034-.01.007-.045.041c-.09.078-.18.158-.268.24l-.106.101c-.07.067-.139.135-.207.204l-.056.054-.063.067-.153.164-.12.133-.148.17c-.024.03-.049.057-.073.086l-.043.053a5.96 5.96 0 00-.123.155l-.118.151c-.04.053-.08.106-.118.16l-.075.101-.038.056-.107.155-.11.164a9.91 9.91 0 00-.168.265c-.012.02-.023.043-.037.063a12.43 12.43 0 00-.192.335l-.09.168c-.019.034-.04.07-.057.105-.011.022-.02.043-.032.065l-.092.188-.08.167a19.15 19.15 0 00-.083.192c-.017.038-.035.076-.05.115-.008.016-.014.034-.021.051-.035.083-.067.167-.1.253l-.051.134c-.04.11-.077.22-.113.33l-.02.057c0 .002 0 .005-.002.007l-.008.026c-.032.1-.06.2-.09.301l-.023.089c-.027.1-.052.2-.075.301l-.007.03a7.63 7.63 0 00-.057.267l-.008.048c-.015.074-.026.148-.038.223L.082 8.4c-.011.078-.02.156-.029.234-.006.051-.013.103-.017.154a6.57 6.57 0 00-.02.26c-.003.044-.007.086-.009.13-.004.128-.007.257-.007.386v4.056c0 1.478.42 2.741 1.138 3.692A4.75 4.75 0 002.73 18.67l9.015 4.753c-1.656-.874-2.728-2.685-2.73-5.051v-4.056c0-.13.004-.26.01-.39.002-.043.006-.085.01-.128.005-.088.01-.174.019-.261l.017-.155c.01-.077.018-.155.029-.234l.026-.164c.013-.074.025-.15.039-.223.02-.105.04-.21.064-.313l.008-.031c.023-.1.048-.201.075-.301l.023-.088c.028-.1.058-.202.09-.302l.008-.025.021-.063c.036-.11.073-.22.113-.33l.052-.134c.031-.085.065-.169.1-.253.022-.056.047-.111.07-.166a13.856 13.856 0 01.164-.358c.03-.063.06-.126.092-.188l.088-.172a9.22 9.22 0 01.187-.338l.096-.164c.034-.057.069-.112.104-.168l.1-.159a10.49 10.49 0 01.567-.786l.123-.155.116-.139c.05-.057.098-.115.148-.171a14.092 14.092 0 01.272-.297 9.706 9.706 0 01.432-.425c.088-.083.177-.163.268-.241l.054-.048a10.08 10.08 0 01.553-.435l.092-.068c.075-.053.15-.105.226-.156.019-.013.038-.028.06-.04a9.18 9.18 0 01.362-.227c.08-.047.16-.094.241-.139l.11-.058a7.643 7.643 0 01.521-.256l.126-.056a7.509 7.509 0 01.546-.208l.107-.037c.11-.036.22-.069.33-.1l.63-.172c.095-.026.191-.05.287-.072l.097-.02c.062-.014.125-.029.187-.04l.114-.018c.055-.01.11-.02.166-.028.04-.006.08-.01.12-.014.053-.007.105-.014.157-.019l.083-.006c.061-.005.123-.01.184-.013.034-.003.067-.003.101-.004l.16-.006h.11a3.187 3.187 0 01.261.008l.153.01.067.007c.064.006.128.013.192.022l.043.005a5.232 5.232 0 01.281.047l.141.03c.073.016.146.035.218.053l.07.019c.094.026.187.055.278.087l.067.025a4.326 4.326 0 01.449.19l.143.072L11.617.576z" />
    </svg>
  )
}

interface QoderSiteMeta {
  id: QoderSiteId
  label: string
  domain: string
  patUrl: string
  subtitle: string
  supportsEnterprise: boolean
  supportsPaidContinue: boolean
}

const SITES: Record<QoderSiteId, QoderSiteMeta> = {
  'qoder-cn': {
    id: 'qoder-cn',
    label: '国内版',
    domain: 'qoder.cn',
    patUrl: 'https://qoder.cn/account/integrations',
    subtitle: 'Qoder CN · 阿里云/手机号/PAT/企业 VPC & 专属域 · 积分配额与每日签到',
    supportsEnterprise: true,
    supportsPaidContinue: true,
  },
  qoder: {
    id: 'qoder',
    label: '国际版',
    domain: 'qoder.com',
    patUrl: 'https://qoder.com/account/integrations',
    subtitle: 'Qoder Global · 个人版 & 企业版（Google / GitHub / 邮箱 / PAT）',
    supportsEnterprise: false,
    supportsPaidContinue: true,
  },
  'qoder-team': {
    id: 'qoder-team',
    label: '团队版',
    domain: 'qoder.com.cn',
    patUrl: 'https://qoder.com.cn/account/integrations',
    subtitle: 'Qoder Teams · 企业团队席位（手机号 / 邮箱 / 组织 SSO / PAT / VPC）',
    supportsEnterprise: true,
    supportsPaidContinue: false,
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

async function startQoderLogin(
  providerId: QoderSiteId,
  payload?: { mode?: 'standard' | EnterpriseMode; vpc_instance?: string; dedicated_domain?: string }
): Promise<{
  ok: boolean
  completed?: boolean
  mode?: string
  message?: string
  login_id?: string
  auth_url?: string
  expires_in?: number
}> {
  const res = await fetch(`${PREFIX}/qoder-plugin/${providerId}/login/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || { mode: 'standard' }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '发起 Qoder 登录失败'))
  }
  return res.json()
}

async function pollQoderLogin(loginId: string): Promise<{
  ok: boolean
  status: 'pending' | 'exchanging' | 'success' | 'error' | 'timeout' | 'cancelled'
  error?: string
}> {
  const res = await fetch(`${PREFIX}/qoder-plugin/login/poll/${encodeURIComponent(loginId)}`)
  if (!res.ok) {
    throw new Error(await parseApiError(res, '查询授权状态失败'))
  }
  return res.json()
}

async function cancelQoderLogin(loginId: string): Promise<void> {
  await fetch(`${PREFIX}/qoder-plugin/login/cancel/${encodeURIComponent(loginId)}`, {
    method: 'POST',
  }).catch(() => {})
}

async function importQoderPat(
  providerId: QoderSiteId,
  pat: string,
  label: string
): Promise<{ ok: boolean; account?: ComputeAccountItem }> {
  const res = await fetch(`${PREFIX}/qoder-plugin/${providerId}/import-pat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pat, label }),
  })
  if (!res.ok) {
    throw new Error(await parseApiError(res, '导入 PAT 失败'))
  }
  return res.json()
}

async function fetchQoderQuota(
  providerId: QoderSiteId,
  accountId: string,
  forceRefresh: boolean
): Promise<AccountQuotaResult> {
  const params = new URLSearchParams()
  params.set('account_id', accountId)
  if (forceRefresh) params.set('force_refresh', 'true')
  const res = await fetch(`${PREFIX}/${providerId}/quota?${params.toString()}`)
  if (!res.ok) {
    throw new Error(`查询积分失败 (${res.status})`)
  }
  return res.json()
}

async function fetchQoderSettings(): Promise<{ continue_with_credits: boolean }> {
  const res = await fetch(`${PREFIX}/qoder-plugin/settings`)
  if (!res.ok) throw new Error(`读取设置失败 (${res.status})`)
  return res.json()
}

async function updateQoderSettings(continue_with_credits: boolean): Promise<{ continue_with_credits: boolean }> {
  const res = await fetch(`${PREFIX}/qoder-plugin/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ continue_with_credits }),
  })
  if (!res.ok) throw new Error(`保存设置失败 (${res.status})`)
  return res.json()
}

interface QoderCheckinResult {
  ok: boolean
  already_checked_in?: boolean
  status?: string
  credit?: number | null
  message: string
  quota?: AccountQuotaResult | null
}

async function checkinQoderAccount(
  providerId: QoderSiteId,
  accountId: string
): Promise<QoderCheckinResult> {
  const params = new URLSearchParams()
  params.set('account_id', accountId)
  const res = await fetch(`${PREFIX}/qoder-plugin/${providerId}/checkin?${params.toString()}`, {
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

export interface QoderSectionProps {
  onAccountsChanged?: () => void
}

export function QoderSection({ onAccountsChanged }: QoderSectionProps) {
  const [site, setSite] = useState<QoderSiteId>('qoder-cn')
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

  // PKCE 设备码浏览器授权
  const [startingLogin, setStartingLogin] = useState(false)
  const [loginSession, setLoginSession] = useState<{
    loginId: string
    authUrl: string
    providerId: QoderSiteId
    error?: string
  } | null>(null)
  const [copiedAuthUrl, setCopiedAuthUrl] = useState(false)

  // PAT 直连导入
  const [showPatForm, setShowPatForm] = useState(false)
  const [patInput, setPatInput] = useState('')
  const [patLabel, setPatLabel] = useState('')
  const [importingPat, setImportingPat] = useState(false)

  // 企业 VPC / 专属域登录
  const [showEntForm, setShowEntForm] = useState(false)
  const [entMode, setEntMode] = useState<EnterpriseMode>('vpc')
  const [entHostInput, setEntHostInput] = useState('')
  const [startingEnt, setStartingEnt] = useState(false)

  const [actionError, setActionError] = useState<string | null>(null)

  // 插件设置（额度用完后自动使用 Credits 继续）
  const [continueWithCredits, setContinueWithCredits] = useState(false)
  const [savingSettings, setSavingSettings] = useState(false)

  // 单账号状态与配额
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [quotaMap, setQuotaMap] = useState<Record<string, AccountQuotaResult>>({})
  const [quotaLoadingId, setQuotaLoadingId] = useState<string | null>(null)
  const [checkingInId, setCheckingInId] = useState<string | null>(null)
  const [checkinBanner, setCheckinBanner] = useState<{ ok: boolean; message: string } | null>(null)
  const autoSyncedRef = useRef<Set<QoderSiteId>>(new Set())

  const flashNotice = useCallback((msg: string) => {
    setStatusNotice(msg)
    setTimeout(() => setStatusNotice(null), 3200)
  }, [])

  const openExternal = useCallback(async (url: string) => {
    try {
      const rt = await getRuntime()
      await rt.shell.openExternal(url)
    } catch {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }, [])

  useEffect(() => {
    void fetchQoderSettings()
      .then((res) => setContinueWithCredits(Boolean(res.continue_with_credits)))
      .catch(() => {})
  }, [])

  const loadSiteData = useCallback(async (targetSite: QoderSiteId) => {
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

      const looksFallback = mdlList.length <= 4 || !mdlList.some((m) => typeof m.multiplier === 'number')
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
      console.error('[Qoder] 加载站点数据失败', e)
    } finally {
      setAccountsLoading(false)
      setModelsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSiteData(site)
  }, [site, loadSiteData])

  // 设备授权轮询
  useEffect(() => {
    if (!loginSession) return
    let cancelled = false
    const timer = setInterval(async () => {
      if (cancelled) return
      try {
        const res = await pollQoderLogin(loginSession.loginId)
        if (cancelled) return
        if (res.status === 'success') {
          setLoginSession(null)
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
      const data = await startQoderLogin(site, { mode: 'standard' })
      if (data.auth_url && data.login_id) {
        await openExternal(data.auth_url)
        setLoginSession({
          loginId: data.login_id,
          authUrl: data.auth_url,
          providerId: site,
        })
        setCopiedAuthUrl(false)
      }
    } catch (e: any) {
      setActionError(e?.message || '发起 Qoder 浏览器授权失败')
    } finally {
      setStartingLogin(false)
    }
  }

  const handleStartEnterpriseLogin = async () => {
    const raw = entHostInput.trim()
    if (!raw) return
    setStartingEnt(true)
    setActionError(null)
    try {
      const payload =
        entMode === 'vpc'
          ? { mode: 'vpc' as const, vpc_instance: raw }
          : { mode: 'dedicated' as const, dedicated_domain: raw }
      const data = await startQoderLogin(site, payload)
      if (data.completed) {
        setShowEntForm(false)
        setEntHostInput('')
        flashNotice(data.message || '企业专属域账号已导入')
        window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
        onAccountsChanged?.()
        await loadSiteData(site)
      } else if (data.auth_url && data.login_id) {
        setShowEntForm(false)
        setEntHostInput('')
        await openExternal(data.auth_url)
        setLoginSession({
          loginId: data.login_id,
          authUrl: data.auth_url,
          providerId: site,
        })
        setCopiedAuthUrl(false)
      }
    } catch (e: any) {
      setActionError(e?.message || '发起企业登录失败')
    } finally {
      setStartingEnt(false)
    }
  }

  const handleCancelLogin = async () => {
    if (loginSession) {
      await cancelQoderLogin(loginSession.loginId)
    }
    setLoginSession(null)
  }

  const handleImportPat = async () => {
    const raw = patInput.trim()
    if (!raw) return
    setImportingPat(true)
    setActionError(null)
    try {
      await importQoderPat(site, raw, patLabel.trim())
      setShowPatForm(false)
      setPatInput('')
      setPatLabel('')
      flashNotice(`${siteMeta.label} PAT 导入成功，账号已入池`)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      onAccountsChanged?.()
      await loadSiteData(site)
    } catch (e: any) {
      setActionError(e?.message || '导入 PAT 失败')
    } finally {
      setImportingPat(false)
    }
  }

  const handleTogglePaidContinue = async (nextVal: boolean) => {
    if (
      nextVal &&
      !window.confirm(
        '开启后，当模型当日免费次数用完（Qoder 145/146）时，系统将自动附带 Cosy-Paid-Confirmed 确认头并按官方倍率扣减账号 Credits，不再逐次询问。确定开启吗？'
      )
    ) {
      return
    }
    setSavingSettings(true)
    setContinueWithCredits(nextVal)
    try {
      const saved = await updateQoderSettings(nextVal)
      setContinueWithCredits(Boolean(saved.continue_with_credits))
      flashNotice(nextVal ? '已开启：免费次数用尽后自动使用 Credits 继续' : '已关闭 Credits 自动续用')
    } catch (e: any) {
      setContinueWithCredits(!nextVal)
      setActionError(e?.message || '保存设置失败')
    } finally {
      setSavingSettings(false)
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
    if (!window.confirm(`确定解除 Qoder 账号【${acc.name || acc.email || acc.id}】的关联吗？`)) return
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
      const snap = await fetchQoderQuota(site, accId, force)
      setQuotaMap((prev) => ({ ...prev, [accId]: snap }))
    } catch (e: any) {
      setQuotaMap((prev) => ({
        ...prev,
        [accId]: { ok: false, error: e?.message || '查询积分失败' },
      }))
    } finally {
      setQuotaLoadingId(null)
    }
  }

  const handleCheckin = async (accId: string) => {
    setCheckingInId(accId)
    setCheckinBanner(null)
    try {
      const res = await checkinQoderAccount(site, accId)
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
          <div className="ca-header-icon-badge ca-logo-qoder">
            <QoderLogoIcon size={22} />
          </div>
          <div className="ca-compact-header-info">
            <div className="ca-compact-title-row">
              <h1 className="ca-compact-title">Qoder ({siteMeta.label})</h1>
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

          <button
            type="button"
            onClick={() => {
              setShowPatForm((v) => !v)
              setShowEntForm(false)
              setActionError(null)
            }}
            className="ca-btn ca-btn-secondary ca-btn-sm"
            title="使用 Personal Access Token (pt-...) 免浏览器登录"
          >
            <KeyRound size={13} />
            PAT
          </button>

          {siteMeta.supportsEnterprise && (
            <button
              type="button"
              onClick={() => {
                setShowEntForm((v) => !v)
                setShowPatForm(false)
                setActionError(null)
              }}
              className="ca-btn ca-btn-secondary ca-btn-sm"
              title="连接企业 VPC 实例或企业版专属域（支持自动识别 Lingma 1.0）"
            >
              <Building2 size={13} />
              企业域
            </button>
          )}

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

      {/* 站点切换栏：国内版 vs 国际版 vs 团队版 */}
      <div className="ca-wb-site-switcher">
        <div className="ca-wb-site-tabs" role="tablist" aria-label="Qoder 站点选择">
          {(['qoder-cn', 'qoder', 'qoder-team'] as QoderSiteId[]).map((sid) => {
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
                  setShowPatForm(false)
                  setShowEntForm(false)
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
          {siteMeta.supportsPaidContinue && (
            <label
              className="ca-pool-switch-wrap"
              title="模型当日免费次数用尽且 Qoder 返回 145/146 询问是否消耗 Credits 继续时，自动附带 Cosy-Paid-Confirmed 确认并重发。"
            >
              <input
                type="checkbox"
                checked={continueWithCredits}
                onChange={(e) => void handleTogglePaidContinue(e.target.checked)}
                disabled={savingSettings}
                className="ca-pool-switch-input"
              />
              <span className="ca-pool-switch-slider">
                <span className="ca-pool-switch-knob" />
              </span>
              <span className={`ca-pool-switch-label ${continueWithCredits ? 'on' : 'off'}`}>
                用尽免费后扣 Credits（{continueWithCredits ? '开' : '关'}）
              </span>
            </label>
          )}
          <span className="ca-wb-site-hint">设 LIURUYAN_DISABLE_QODER=1 可停用</span>
        </div>
      </div>

      {/* 浏览器 PKCE 设备码授权等待卡 */}
      {loginSession && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Loader2 size={14} className="animate-spin" style={{ color: 'var(--ca-accent)' }} />
              <span>等待浏览器完成 Qoder {SITES[loginSession.providerId].label} 授权...</span>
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
            已在默认浏览器打开 {SITES[loginSession.providerId].domain} 设备授权页，登录后点击确认授权，系统会自动轮询完成入池并同步模型目录。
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
          </div>
          {loginSession.error && <div className="ca-wb-inline-error">{loginSession.error}</div>}
        </div>
      )}

      {/* PAT 直连导入面板 */}
      {showPatForm && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <KeyRound size={14} />
              <span>导入 Qoder {siteMeta.label} Personal Access Token（PAT）</span>
            </div>
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-xs"
              onClick={() => void openExternal(siteMeta.patUrl)}
            >
              <ExternalLink size={11} />
              前往生成 PAT
            </button>
          </div>
          <p className="ca-wb-inline-sub">
            PAT 有效期最长 1 年；Job Token 过期时将自动使用 PAT 重新兑换，同样支持配额查询与每日签到。
          </p>
          <div className="ca-wb-inline-row">
            <input
              type="password"
              value={patInput}
              onChange={(e) => setPatInput(e.target.value)}
              placeholder="粘贴 pt-... 开头的 Personal Access Token"
              className="ca-wb-text-input"
            />
            <input
              type="text"
              value={patLabel}
              onChange={(e) => setPatLabel(e.target.value)}
              placeholder="备注名称（可选）"
              className="ca-wb-text-input"
              style={{ maxWidth: '160px' }}
            />
            <button
              type="button"
              onClick={() => void handleImportPat()}
              disabled={importingPat || !patInput.trim()}
              className="ca-btn ca-btn-primary ca-btn-sm"
            >
              {importingPat ? '兑换验证中...' : '确认添加'}
            </button>
          </div>
        </div>
      )}

      {/* 企业 VPC / 企业版专属域面板 */}
      {showEntForm && siteMeta.supportsEnterprise && (
        <div className="ca-wb-inline-box">
          <div className="ca-wb-inline-header">
            <div className="ca-wb-inline-title">
              <Building2 size={14} />
              <span>连接 {siteMeta.label} 企业 VPC / 企业版专属域</span>
            </div>
            <button
              type="button"
              className="ca-btn ca-btn-ghost ca-btn-xs"
              onClick={() => setShowEntForm(false)}
            >
              收起
            </button>
          </div>
          <div className="ca-auth-step-actions" style={{ marginBottom: '8px' }}>
            <button
              type="button"
              className={`ca-btn ca-btn-xs ${entMode === 'vpc' ? 'ca-btn-primary' : 'ca-btn-secondary'}`}
              onClick={() => setEntMode('vpc')}
            >
              企业 VPC 实例
            </button>
            <button
              type="button"
              className={`ca-btn ca-btn-xs ${entMode === 'dedicated' ? 'ca-btn-primary' : 'ca-btn-secondary'}`}
              onClick={() => setEntMode('dedicated')}
            >
              企业版专属域（含 Lingma 1.0）
            </button>
          </div>
          <p className="ca-wb-inline-sub">
            {entMode === 'vpc'
              ? '输入企业 VPC 实例名（如 acme）或完整地址（acme.vpc.qoder.com.cn），授权后所有调用与配额将路由至企业 VPC 网关。'
              : '输入 Qoder IDE 设置中的企业版专属域（如 your-corp.rdc.aliyuncs.com）；若探测为通义灵码 Lingma 1.0 将自动读取本机 Qoder CN IDE 登录缓存。'}
          </p>
          <div className="ca-wb-inline-row">
            <input
              type="text"
              value={entHostInput}
              onChange={(e) => setEntHostInput(e.target.value)}
              placeholder={
                entMode === 'vpc'
                  ? 'acme 或 https://acme.vpc.qoder.com.cn'
                  : 'your-corp.rdc.aliyuncs.com'
              }
              className="ca-wb-text-input"
            />
            <button
              type="button"
              onClick={() => void handleStartEnterpriseLogin()}
              disabled={startingEnt || !entHostInput.trim()}
              className="ca-btn ca-btn-primary ca-btn-sm"
            >
              {startingEnt ? '探测连接中...' : '开始连接'}
            </button>
          </div>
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
            Qoder {siteMeta.label} 账号节点
            <span className="ca-section-head-count">{accounts.length}</span>
          </span>
        </div>
      )}

      <div className="ca-account-cards-stack">
        {accountsLoading ? (
          <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
            <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
            <span>正在加载 Qoder {siteMeta.label} 算力池…</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="ca-card-section ca-empty-account-card">
            <div className="ca-empty-card-inner">
              <div className="ca-empty-avatar-icon ca-logo-qoder">
                <QoderLogoIcon size={28} />
              </div>
              <div className="ca-empty-card-text">
                <h3>尚未关联 Qoder {siteMeta.label} 账号</h3>
                <p>
                  点击「浏览器授权」完成 {siteMeta.domain} 设备授权，或粘贴 <code>pt-</code> 开头的 PAT 即可免 API Key 调用 Qoder 套餐及 0x 免费基础模型（如 Qwen3.8、DeepSeek、Kimi、GLM、Ultimate 等）。
                </p>
              </div>
              <button
                type="button"
                onClick={handleStartOAuth}
                disabled={startingLogin}
                className="ca-btn ca-btn-primary ca-btn-md"
              >
                <UserPlus size={14} />
                立即关联 Qoder {siteMeta.label}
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
                      {(acc.name || acc.email || 'Q').charAt(0).toUpperCase()}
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
                    <button
                      type="button"
                      onClick={() => void handleCheckin(acc.id)}
                      disabled={checkingInId === acc.id}
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      title="领取 Qoder 每日签到积分（每日北京时间 10:00 刷新，国际版需本机已装 Qoder 桌面端或 CLI）"
                    >
                      {checkingInId === acc.id ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <CalendarCheck size={11} />
                      )}
                      {checkingInId === acc.id ? '签到中…' : '每日签到'}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleLoadQuota(acc.id, Boolean(q))}
                      disabled={!isInPool || quotaLoadingId === acc.id}
                      className="ca-btn ca-btn-secondary ca-btn-xs"
                      title="从官网计费接口查询当前积分余量"
                    >
                      {quotaLoadingId === acc.id ? (
                        <Loader2 size={11} className="animate-spin" />
                      ) : (
                        <RefreshCw size={11} />
                      )}
                      {q ? '刷新积分' : '查积分'}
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

                {acc.auth_error && (
                  <div className="ca-account-card-quota-wrapper">
                    <div className="ca-quota-inline-error">
                      <Info size={12} />
                      <span>{acc.auth_error}</span>
                    </div>
                  </div>
                )}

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
            <span>Qoder {siteMeta.label} 模型目录配置</span>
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
                  placeholder="搜索模型（ultimate, qwen, deepseek, kimi, glm, minimax, fast...）"
                  className="ca-model-search-field"
                />
              </div>
              <div className="ca-quick-filter-group">
                <button
                  type="button"
                  onClick={() => void handleSyncModels()}
                  disabled={syncingModels || !isConfigured}
                  className="ca-btn ca-btn-primary ca-btn-xs"
                  title={!isConfigured ? '请先关联账号后再同步官方目录' : '从 Qoder 官方接口实时同步当前账号可用模型与倍率'}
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
