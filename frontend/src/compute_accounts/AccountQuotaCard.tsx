import { useEffect, useState } from 'react'
import {
  Gauge,
  Info,
  RefreshCw,
  ShieldCheck,
  Zap,
} from 'lucide-react'
import { getAccountQuota } from './api'
import type { AccountQuotaResult, QuotaBucketInfo } from './types'
import { useI18n, t as tGlobal } from '../i18n'

interface Props {
  providerId: string
  accountId?: string
  accountEmail?: string
  compact?: boolean
  initialQuota?: AccountQuotaResult | null
  disabled?: boolean
  disabledReason?: string | null
  authError?: string | null
  authValidationUrl?: string | null
  onAccountMutated?: () => void
}

export interface UseAccountQuotaOptions {
  initialQuota?: AccountQuotaResult | null
  disabled?: boolean
  onAccountMutated?: () => void
}

function readLocalQuotaCache(storageKey: string): AccountQuotaResult | null {
  try {
    const saved = localStorage.getItem(storageKey)
    if (!saved) return null
    const parsed = JSON.parse(saved)
    return parsed && parsed.ok ? parsed : null
  } catch {
    return null
  }
}

function resolveInitialQuotaSnapshot(
  storageKey: string,
  initialQuota?: AccountQuotaResult | null,
): AccountQuotaResult | null {
  const localSnap = readLocalQuotaCache(storageKey)
  if (initialQuota && initialQuota.ok) {
    const initTs = Number(initialQuota.fetched_at || 0)
    const localTs = Number(localSnap?.fetched_at || 0)
    if (!localSnap || initTs >= localTs) {
      return initialQuota
    }
  }
  return localSnap
}

/**
 * 专属自定义 Hook：管理账号配额查询（纯按需点击触发，绝不自动并发探测）、持久化缓存与防频刷冷却
 */
export function useAccountQuota(
  providerId: string,
  accountId?: string,
  options: UseAccountQuotaOptions = {},
) {
  const { t } = useI18n()
  const { initialQuota = null, disabled = false, onAccountMutated } = options
  const storageKey = `lry_quota_${providerId}_${accountId || 'default'}`

  // 初始化时仅读取后端或本地持久化快照，绝对不在挂载时主动发起网络请求
  const [quota, setQuota] = useState<AccountQuotaResult | null>(() =>
    resolveInitialQuotaSnapshot(storageKey, initialQuota),
  )

  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [validationUrl, setValidationUrl] = useState<string | null>(null)
  const [cooldownSec, setCooldownSec] = useState(0)
  const [lastUpdatedText, setLastUpdatedText] = useState<string>('')

  const updateTimeText = (timestamp?: number) => {
    if (!timestamp) return
    const d = new Date(timestamp * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    setLastUpdatedText(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`)
  }

  // 账号切换或服务端持久化快照更新时，仅同步本地展示状态，绝不发任何远程请求
  useEffect(() => {
    const resolved = resolveInitialQuotaSnapshot(storageKey, initialQuota)
    setQuota(resolved)
    if (resolved?.fetched_at) {
      updateTimeText(resolved.fetched_at)
    } else {
      setLastUpdatedText('')
    }
    if (initialQuota && initialQuota.ok) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(initialQuota))
      } catch {
        // ignore storage quota errors
      }
    }
    setError(null)
    setValidationUrl(null)
  }, [storageKey, initialQuota?.fetched_at, initialQuota?.ok])

  useEffect(() => {
    if (quota?.fetched_at) {
      updateTimeText(quota.fetched_at)
    }
  }, [quota])

  const loadQuota = async (force = false) => {
    if (disabled) {
      setError(t('compute.quota.errDisabledBlocked'))
      return
    }
    if (loading || refreshing || cooldownSec > 0) return
    if (force) {
      setRefreshing(true)
    } else {
      setLoading(true)
    }
    setError(null)
    setValidationUrl(null)

    try {
      const data = await getAccountQuota(providerId, accountId, force)
      if (data.ok) {
        setQuota(data)
        updateTimeText(data.fetched_at || Date.now() / 1000)
        try {
          localStorage.setItem(storageKey, JSON.stringify(data))
        } catch {
          // ignore storage quota errors
        }
        if (data.warning) {
          setError(data.warning)
        }
        if (data.backoff_seconds && data.backoff_seconds > 0) {
          setCooldownSec(Math.min(300, data.backoff_seconds))
        } else if (force || !data.cached) {
          // 手动拉取后启用 10 秒防抖倒计时，防止频繁向 Google 发送请求造成账号风控
          setCooldownSec(10)
        }
      } else {
        setError(data.error || t('compute.quota.errFetchFailed'))
        if (data.validation_url) {
          setValidationUrl(data.validation_url)
        }
        if (data.backoff_seconds && data.backoff_seconds > 0) {
          setCooldownSec(Math.min(300, data.backoff_seconds))
        }
        if (data.error_code === 'TOS_VIOLATION' || data.error_code === 'VALIDATION_REQUIRED' || data.skipped) {
          onAccountMutated?.()
        }
      }
    } catch (e: any) {
      setError(e.message || t('compute.quota.errTimeout'))
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }

  // 冷却倒计时逻辑
  useEffect(() => {
    if (cooldownSec <= 0) return
    const timer = setInterval(() => {
      setCooldownSec((prev) => (prev > 0 ? prev - 1 : 0))
    }, 1000)
    return () => clearInterval(timer)
  }, [cooldownSec])

  return {
    quota,
    loading,
    refreshing,
    error,
    validationUrl,
    cooldownSec,
    lastUpdatedText,
    loadQuota,
  }
}

const getQuotaLevel = (pct: number): 'ok' | 'warn' | 'danger' => {
  if (pct >= 50) return 'ok'
  if (pct >= 25) return 'warn'
  return 'danger'
}

function renderCockpitBucket(
  bucket?: QuotaBucketInfo,
  label: string = '5h',
  loading?: boolean,
) {
  const hasData = Boolean(bucket)
  const pct = bucket ? (bucket.percentage ?? 100) : 100
  const level = getQuotaLevel(pct)

  const resetText = bucket?.reset_in
    ? `${bucket.reset_in}${bucket.reset_formatted ? ` (${bucket.reset_formatted})` : ''}`
    : hasData
    ? tGlobal('compute.quota.ample')
    : loading
    ? tGlobal('compute.quota.loading')
    : '—'

  return (
    <div className="ca-cp-bucket">
      <div className="ca-cp-bucket-header">
        <span className="ca-cp-bucket-label">{label}</span>
        <span
          className={`ca-cp-bucket-pct ${hasData ? level : 'idle'}`}
        >
          {hasData ? `${pct}%` : '—'}
        </span>
      </div>

      <div className="ca-cp-bar-track">
        <div
          className={`ca-cp-bar-fill ${level}`}
          style={{
            width: hasData ? `${Math.min(100, Math.max(0, pct))}%` : '0%',
          }}
        />
      </div>

      <div className="ca-cp-bucket-sub">
        <span className="ca-cp-reset-text">{resetText}</span>
      </div>
    </div>
  )
}

/**
 * Cockpit 风格一体化紧凑配额卡片（Claude 与 Gemini 合并为单个卡片，严丝合缝并排对齐）
 */
export function AccountQuotaBars({
  quota,
  loading,
}: {
  quota: AccountQuotaResult | null
  loading?: boolean
}) {
  const { t } = useI18n()
  const claude5h = quota?.claude?.five_hour
  const claudeWeekly = quota?.claude?.weekly
  const gemini5h = quota?.gemini?.five_hour
  const geminiWeekly = quota?.gemini?.weekly

  return (
    <div className="ca-cockpit-quota-card">
      {/* 顶部标题栏：Claude 与 Gemini 两列 */}
      <div className="ca-cp-header-row">
        <div className="ca-cp-col-head">
          <span className="ca-cp-col-title">Claude</span>
          <span className="ca-cp-vendor-tag tag-claude">Anthropic</span>
        </div>
        <div className="ca-cp-col-head">
          <span className="ca-cp-col-title">Gemini</span>
          <span className="ca-cp-vendor-tag tag-google">Google</span>
        </div>
      </div>

      {/* 5h 配额行（并排严格水平对齐） */}
      <div className="ca-cp-data-row">
        <div className="ca-cp-cell">
          {renderCockpitBucket(claude5h, t('compute.quota.window5h'), loading)}
        </div>
        <div className="ca-cp-cell">
          {renderCockpitBucket(gemini5h, t('compute.quota.window5h'), loading)}
        </div>
      </div>

      {/* 周配额行（并排严格水平对齐） */}
      <div className="ca-cp-data-row">
        <div className="ca-cp-cell">
          {renderCockpitBucket(claudeWeekly, t('compute.quota.windowWeekly'), loading)}
        </div>
        <div className="ca-cp-cell">
          {renderCockpitBucket(geminiWeekly, t('compute.quota.windowWeekly'), loading)}
        </div>
      </div>
    </div>
  )
}

/**
 * 兼容独立展示的配额卡片组件（保留以向下兼容弹窗等独立场景）
 */
export default function AccountQuotaCard({
  providerId,
  accountId,
  accountEmail,
  compact = false,
  initialQuota = null,
  disabled = false,
  disabledReason = null,
  authError = null,
  authValidationUrl = null,
  onAccountMutated,
}: Props) {
  const { t } = useI18n()
  const {
    quota,
    loading,
    refreshing,
    error,
    validationUrl,
    cooldownSec,
    lastUpdatedText,
    loadQuota,
  } = useAccountQuota(providerId, accountId, {
    initialQuota,
    disabled,
    onAccountMutated,
  })

  const effectiveError = error || authError
  const effectiveValidationUrl = validationUrl || authValidationUrl
  const disabledTip =
    disabledReason === 'TOS_VIOLATION'
      ? t('compute.quota.disabledTosTip')
      : t('compute.quota.disabledPausedTip')

  // 若尚未手动查询过，渲染低侵入、100% 零网络请求的“按需查询”占位栏
  if (!quota && !loading) {
    return (
      <div className={`ca-quota-card-container ca-quota-idle-card ${compact ? 'is-compact' : ''}`}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <div className="ca-quota-icon-wrap" style={{ background: 'rgba(63, 185, 80, 0.1)', color: '#3fb950' }}>
              <ShieldCheck size={15} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-color)' }}>
                  {t('compute.quota.idleTitle')}
                </span>
                <span className="ca-quota-safe-badge">{t('compute.quota.zeroAutoProbe')}</span>
              </div>
              <div style={{ fontSize: '11px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                {disabled
                  ? disabledTip
                  : t('compute.quota.idleDesc')}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => loadQuota(false)}
            disabled={disabled || cooldownSec > 0}
            title={disabled ? disabledTip : cooldownSec > 0 ? t('compute.quota.cooldownTip', { sec: cooldownSec }) : t('compute.quota.manualQueryTip')}
            className="ca-btn ca-btn-primary ca-btn-sm"
            style={{ flexShrink: 0, fontSize: '11px', padding: '5px 12px', gap: '5px' }}
          >
            <Zap size={12} />
            {disabled ? t('compute.common.skipped') : cooldownSec > 0 ? `${cooldownSec}s` : t('compute.common.queryQuota')}
          </button>
        </div>

        {effectiveError && (
          <div className="ca-quota-error" style={{ marginTop: '8px' }}>
            <Info size={13} />
            <span>{effectiveError}</span>
            {effectiveValidationUrl && (
              <a
                href={effectiveValidationUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ marginLeft: 'auto', textDecoration: 'underline', flexShrink: 0 }}
              >
                {t('compute.common.goVerify')}
              </a>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className={`ca-quota-card-container ${compact ? 'is-compact' : ''}`}>
      {/* 头部状态与防风控提示 */}
      <div className="ca-quota-header">
        <div className="ca-quota-title-box">
          <div className="ca-quota-icon-wrap">
            <Gauge size={14} />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span className="ca-quota-title">{t('compute.quota.liveTitle')}</span>
              <span className="ca-quota-safe-badge" title={t('compute.quota.safeBadgeTip')}>
                <ShieldCheck size={11} />
                {t('compute.quota.safeBadge')}
              </span>
            </div>
            {accountEmail && (
              <span className="ca-quota-email-sub">{accountEmail}</span>
            )}
          </div>
        </div>

        <div className="ca-quota-actions">
          {lastUpdatedText && (
            <span className="ca-quota-cached-tag" title={t('compute.quota.lastSyncTip')}>
              {t('compute.quota.updatedAt', { time: lastUpdatedText })}
            </span>
          )}
          <button
            type="button"
            onClick={() => loadQuota(true)}
            disabled={disabled || refreshing || loading || cooldownSec > 0}
            className="ca-quota-refresh-btn"
            title={
              disabled
                ? disabledTip
                : cooldownSec > 0
                  ? t('compute.quota.refreshCooldownTip', { sec: cooldownSec })
                  : t('compute.quota.manualRefreshTip')
            }
          >
            <RefreshCw
              size={12}
              className={refreshing || loading ? 'animate-spin' : ''}
            />
            {disabled ? t('compute.common.skipped') : cooldownSec > 0 ? `${cooldownSec}s` : t('compute.common.refresh')}
          </button>
        </div>
      </div>

      {/* 错误提示 */}
      {effectiveError && (
        <div className="ca-quota-error">
          <Info size={13} />
          <span>{effectiveError}</span>
          {effectiveValidationUrl && (
            <a
              href={effectiveValidationUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ marginLeft: 'auto', textDecoration: 'underline', flexShrink: 0 }}
            >
              {t('compute.common.goVerify')}
            </a>
          )}
        </div>
      )}

      {/* 核心双列配额条 */}
      <AccountQuotaBars quota={quota} loading={loading} />
    </div>
  )
}
