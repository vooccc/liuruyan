/**
 * Pro版「算力账号 / 插件配置」双列导航工作区面板。
 *
 * 采用高密度成熟桌面端设计范式（紧凑标题栏、独立滚动区、直观账号池、按需配额监控与模型网格）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Cpu,
  ExternalLink,
  Flame,
  Globe,
  Info,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  UserPlus,
  Zap,
} from 'lucide-react'
import { getRuntime } from '../runtime'
import {
  deleteAccount,
  getAuthUrl,
  getComputeOverview,
  getEnabledModels,
  listAccounts,
  listChannelModels,
  manualExchangeToken,
  setEnabledModels,
  setPrimaryAccount,
  syncChannelModels,
  testConnection,
  toggleAccount,
} from './api'
import type {
  ComputeAccountItem,
  ComputeProviderOverview,
  ConnectionTestResult,
  ModelCatalogItem,
} from './types'
import { useAccountQuota, AccountQuotaBars } from './AccountQuotaCard'
import { CodexSection, CodexLogoIcon } from './CodexSection'
import { WorkBuddySection, WorkBuddyLogoIcon } from './WorkBuddySection'
import { RaccoonSection, RaccoonLogoIcon } from './RaccoonSection'
import { DevinSection, DevinLogoIcon } from './DevinSection'
import { TraeSection, TraeLogoIcon } from './TraeSection'
import { QoderSection, QoderLogoIcon } from './QoderSection'
import { MODELS_CATALOG_CHANGED_EVENT } from '../api/chat'
import './compute-accounts.css'
import { useI18n, t as tGlobal } from '../i18n'

type ComputeSubTab = 'google' | 'grok' | 'codex' | 'workbuddy' | 'raccoon' | 'devin' | 'trae' | 'qoder'
const COMPUTE_SUBTAB_KEY = 'lr:settings-compute-subtab'

const RECOMMENDED_PRO_MODELS = [
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-sonar',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-high',
  'gemini-3.1-pro-low',
  'claude-sonnet-4-6',
  'claude-opus-4-6-thinking',
  'gpt-oss-120b-medium',
]

interface ChannelMeta {
  id: ComputeSubTab
  name: string
  fullName: string
  subtitle: string
  tag: string
}

const CHANNELS_META: Record<ComputeSubTab, ChannelMeta> = {
  google: {
    id: 'google',
    name: 'Google',
    fullName: 'Google Antigravity',
    get subtitle() { return tGlobal('compute.panel.chGoogleSub') },
    get tag() { return tGlobal('compute.panel.chGoogleTag') },
  },
  grok: {
    id: 'grok',
    name: 'Grok',
    fullName: 'xAI Grok',
    get subtitle() { return tGlobal('compute.panel.chGrokSub') },
    get tag() { return tGlobal('compute.panel.chExperimentalTag') },
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    fullName: 'OpenAI Codex',
    get subtitle() { return tGlobal('compute.panel.chCodexSub') },
    get tag() { return tGlobal('compute.panel.chCodexTag') },
  },
  // [Optional Plugin: WorkBuddy]
  workbuddy: {
    id: 'workbuddy',
    name: 'WorkBuddy',
    get fullName() { return tGlobal('compute.panel.chWorkbuddyFull') },
    get subtitle() { return tGlobal('compute.panel.chWorkbuddySub') },
    get tag() { return tGlobal('compute.panel.chPluginTag') },
  },
  raccoon: {
    id: 'raccoon',
    get name() { return tGlobal('compute.panel.chRaccoonName') },
    fullName: 'SenseNova Raccoon',
    get subtitle() { return tGlobal('compute.panel.chRaccoonSub') },
    get tag() { return tGlobal('compute.panel.chPluginTag') },
  },
  // [Optional Plugin: Devin]
  devin: {
    id: 'devin',
    name: 'Devin',
    fullName: 'Cognition Devin',
    get subtitle() { return tGlobal('compute.panel.chDevinSub') },
    get tag() { return tGlobal('compute.panel.chPluginTag') },
  },
  // [Optional Plugin: Trae]
  trae: {
    id: 'trae',
    name: 'Trae',
    fullName: 'ByteDance Trae',
    get subtitle() { return tGlobal('compute.panel.chTraeSub') },
    get tag() { return tGlobal('compute.panel.chPluginTag') },
  },
  // [Optional Plugin: Qoder]
  qoder: {
    id: 'qoder',
    name: 'Qoder',
    fullName: 'Alibaba Qoder',
    get subtitle() { return tGlobal('compute.panel.chQoderSub') },
    get tag() { return tGlobal('compute.panel.chPluginTag') },
  },
}

interface AccountMasterCardItemProps {
  acc: ComputeAccountItem
  accIdx: number
  subTab: ComputeSubTab
  activeMeta: ChannelMeta
  avatarError?: boolean
  onAvatarError: () => void
  settingPrimaryId: string | null
  deletingAccountId: string | null
  togglingPoolId: string | null
  handleTogglePool: (accountId: string, enabled: boolean) => Promise<void>
  handleSetPrimary: (channelId: string, accountId: string) => Promise<void>
  handleDeleteAccount: (channelId: string, accountId: string, email?: string) => Promise<void>
  expandedCardModels: Record<string, boolean>
  toggleCardModelsExpanded: (accountId: string) => void
  onAccountsMutated: () => void
  enabledModelKeys: Set<string>
  googleModels: ModelCatalogItem[]
  modelsLoading: boolean
  saveStatus: string | null
  modelSearch: string
  setModelSearch: (v: string) => void
  handleSelectRecommendedOnly: () => void
  handleSelectAll: () => void
  handleSelectNone: () => void
  filteredGoogleModels: ModelCatalogItem[]
  toggleModel: (modelId: string) => void
  syncingModels: boolean
  handleSyncRecommendedModels: () => Promise<void>
  syncToast: string | null
}

function AccountMasterCardItem({
  acc,
  accIdx,
  subTab,
  activeMeta,
  avatarError,
  onAvatarError,
  settingPrimaryId,
  deletingAccountId,
  togglingPoolId,
  handleTogglePool,
  handleSetPrimary,
  handleDeleteAccount,
  expandedCardModels,
  toggleCardModelsExpanded,
  onAccountsMutated,
  enabledModelKeys,
  googleModels,
  modelsLoading,
  saveStatus,
  modelSearch,
  setModelSearch,
  handleSelectRecommendedOnly,
  handleSelectAll,
  handleSelectNone,
  filteredGoogleModels,
  toggleModel,
  syncingModels,
  handleSyncRecommendedModels,
  syncToast,
}: AccountMasterCardItemProps) {
  const { t } = useI18n()
  const isPrimary = accIdx === 0
  const isCooling = acc.status === 'cooling'
  const isInPool = acc.enabled !== false

  const {
    quota,
    loading: quotaLoading,
    refreshing: quotaRefreshing,
    error: quotaError,
    validationUrl: quotaValidationUrl,
    cooldownSec,
    lastUpdatedText,
    loadQuota,
  } = useAccountQuota(subTab === 'google' ? 'google' : subTab, acc.id, {
    initialQuota: acc.quota,
    disabled: !isInPool,
    onAccountMutated: onAccountsMutated,
  })
  const effectiveQuotaError = quotaError || acc.auth_error || null
  const effectiveValidationUrl = quotaValidationUrl || acc.auth_validation_url || null
  const quotaDisabledTip =
    acc.disabled_reason === 'TOS_VIOLATION'
      ? t('compute.panel.quotaDisabledTosTip')
      : t('compute.quota.disabledPausedTip')

  return (
    <article
      key={acc.id}
      className={`ca-account-master-card ${!isInPool ? 'is-disabled' : ''} ${isPrimary && isInPool ? 'is-primary' : ''}`}
    >
      {/* 1. 唯一合并顶栏：左侧身份与防风控徽标 + 右侧全部操作按钮流 */}
      <div className="ca-account-card-header">
        <div className="ca-account-card-left">
          {acc.picture && !avatarError ? (
            <img
              src={acc.picture}
              alt=""
              className="ca-account-avatar-img"
              onError={onAvatarError}
            />
          ) : (
            <div className="ca-account-avatar-char">
              {(acc.name || acc.email || 'A').charAt(0).toUpperCase()}
            </div>
          )}
          <div className="ca-account-identity-info">
            <div className="ca-account-title-row">
              <span className="ca-account-display-name">
                {acc.name || t('compute.panel.accountFallback', { name: activeMeta.name })}
              </span>
              {isInPool ? (
                isPrimary ? (
                  <span className="ca-role-badge primary" title={t('compute.panel.primaryNodeTip')}>
                    <Star size={10} fill="currentColor" />
                    {t('compute.common.primaryNode')}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="ca-role-badge standby is-clickable"
                    title={t('compute.panel.standbyNodeTip')}
                    onClick={() => handleSetPrimary(subTab, acc.id)}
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
                <span className="ca-role-badge paused" title={t('compute.panel.pausedTip')}>
                  {t('compute.common.paused')}
                </span>
              )}
              {isCooling && (
                <span className="ca-role-badge cooling" title={t('compute.panel.coolingTip')}>
                  {t('compute.common.coolingWithIcon')}
                </span>
              )}
            </div>
            <span className="ca-account-email-sub">{acc.email}</span>
          </div>
        </div>

        {/* 顶部右侧整合动作按钮区（从内层卡片剥离提升至顶栏，同一水平线对齐） */}
        <div className="ca-account-card-right">
          {/* 配额更新时间 */}
          {lastUpdatedText && (
            <span className="ca-quota-time-tag" title={t('compute.panel.quotaSnapshotTip', { time: lastUpdatedText })}>
              {lastUpdatedText}
            </span>
          )}

          {/* 配额查询/刷新按钮（仅点击单个健康账号时才发起请求，绝不自动并发探测） */}
          {subTab === 'google' && (
            <button
              type="button"
              onClick={() => loadQuota(Boolean(quota))}
              disabled={!isInPool || quotaRefreshing || quotaLoading || cooldownSec > 0}
              className="ca-btn ca-btn-secondary ca-btn-xs"
              title={
                !isInPool
                  ? quotaDisabledTip
                  : cooldownSec > 0
                    ? t('compute.panel.quotaCooldownTip', { sec: cooldownSec })
                    : quota
                      ? t('compute.quota.manualRefreshTip')
                      : t('compute.panel.quotaFetchTip')
              }
            >
              {quotaRefreshing || quotaLoading ? (
                <Loader2 size={11} className="animate-spin" />
              ) : quota ? (
                <RefreshCw size={11} />
              ) : (
                <Zap size={11} style={{ color: 'var(--primary-color)' }} />
              )}
              {!isInPool
                ? t('compute.common.skipped')
                : cooldownSec > 0
                  ? `${cooldownSec}s`
                  : quota
                    ? t('compute.common.refresh')
                    : t('compute.common.queryQuota')}
            </button>
          )}

          {/* 启用状态切换开关 */}
          <label
            className="ca-pool-switch-wrap"
            title={isInPool ? t('compute.panel.poolSwitchOnTip') : t('compute.panel.poolSwitchOffTip')}
          >
            <input
              type="checkbox"
              checked={isInPool}
              onChange={(e) => handleTogglePool(acc.id, e.target.checked)}
              disabled={togglingPoolId === acc.id}
              className="ca-pool-switch-input"
            />
            <span className="ca-pool-switch-slider">
              <span className="ca-pool-switch-knob" />
            </span>
            <span className={`ca-pool-switch-label ${isInPool ? 'on' : 'off'}`}>
              {isInPool ? t('compute.common.enabled') : t('compute.common.disabled')}
            </span>
          </label>

          {/* 移除按钮（纯图标） */}
          <button
            type="button"
            onClick={() => handleDeleteAccount(subTab, acc.id, acc.email)}
            disabled={deletingAccountId === acc.id}
            className="ca-icon-btn-danger"
            title={t('compute.panel.unbindAccountTip')}
          >
            {deletingAccountId === acc.id ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Trash2 size={13} />
            )}
          </button>
        </div>
      </div>

      {/* 2. 卡片中间：直接内嵌展示配额进度条（剥离内层卡片套嵌，零多余外边框与重复邮箱） */}
      {subTab === 'google' && (
        <div className="ca-account-card-quota-wrapper">
          {effectiveQuotaError && (
            <div className="ca-quota-inline-error">
              <Info size={12} />
              <span>{effectiveQuotaError}</span>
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

          <AccountQuotaBars quota={quota} loading={quotaLoading} />
        </div>
      )}

      {/* 3. 卡片底部：思考分级模型配置抽屉（收起时为精简标签，展开后为完整勾选） */}
      {subTab === 'google' && (
        <div className="ca-account-card-models-drawer">
          <div
            className="ca-card-models-header"
            onClick={() => toggleCardModelsExpanded(acc.id)}
          >
            <div className="ca-card-models-title">
              <Sparkles size={13} style={{ color: 'var(--primary-color)' }} />
              <span>{t('compute.panel.thinkingModelsTitle')}</span>
              <span className="ca-card-models-count-tag">
                {t('compute.common.enabledModelsCount', { enabled: enabledModelKeys.size, total: googleModels.length || 14 })}
              </span>
              {modelsLoading && (
                <Loader2 size={11} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
              )}
              {(syncToast || saveStatus) && (
                <span className="ca-save-pill"><Check size={11} /> {syncToast || saveStatus}</span>
              )}
            </div>

            <div className="ca-card-models-toggle-btn">
              <span>{expandedCardModels[acc.id] ? t('compute.panel.collapseConfig') : t('compute.panel.expandModels', { count: googleModels.length || 14 })}</span>
              <ChevronDown
                size={14}
                className={`ca-chevron-icon ${expandedCardModels[acc.id] ? 'expanded' : ''}`}
              />
            </div>
          </div>

          {/* 折叠态：精美单行预览标签 */}
          {!expandedCardModels[acc.id] && (
            <div
              className="ca-models-chip-preview"
              onClick={() => toggleCardModelsExpanded(acc.id)}
              title={t('compute.panel.expandModelsTip')}
            >
              <span className="ca-model-chip">Gemini 3.8 Flash High</span>
              <span className="ca-model-chip">3.8 Flash Med</span>
              <span className="ca-model-chip tag-pro-chip">3.1 Pro High/Low</span>
              <span className="ca-model-chip tag-claude-chip">Claude 4.6 Thinking</span>
              <span className="ca-model-chip">GPT-OSS 120B</span>
              <span className="ca-model-chip-hint">{t('compute.panel.clickToExpand')}</span>
            </div>
          )}

          {/* 展开态：完整官方核心思考分级模型目录与控制 */}
          {expandedCardModels[acc.id] && (
            <div className="ca-models-expanded-content">
              <div className="ca-model-controls-bar">
                <div className="ca-search-input-box">
                  <Search size={13} className="ca-search-icon" />
                  <input
                    type="text"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder={t('compute.panel.modelSearchPlaceholder')}
                    className="ca-model-search-field"
                  />
                  {modelSearch && (
                    <button
                      type="button"
                      onClick={() => setModelSearch('')}
                      className="ca-clear-search-btn"
                    >
                      ×
                    </button>
                  )}
                </div>
                <div className="ca-quick-filter-group">
                  <button
                    type="button"
                    onClick={handleSyncRecommendedModels}
                    disabled={syncingModels}
                    className="ca-btn ca-btn-primary ca-btn-xs"
                    title={t('compute.panel.syncRecTip')}
                  >
                    <RefreshCw size={11} className={syncingModels ? 'animate-spin' : ''} />
                    {syncingModels ? t('compute.panel.syncingCloud') : t('compute.panel.syncLatestModels')}
                  </button>
                  <button
                    type="button"
                    onClick={handleSelectRecommendedOnly}
                    className="ca-btn ca-btn-ghost ca-btn-xs"
                  >
                    {t('compute.panel.recommended9')}
                  </button>
                  <button
                    type="button"
                    onClick={handleSelectAll}
                    className="ca-btn ca-btn-ghost ca-btn-xs"
                  >
                    {t('compute.common.selectAll')}
                  </button>
                  <button
                    type="button"
                    onClick={handleSelectNone}
                    className="ca-btn ca-btn-ghost ca-btn-xs"
                  >
                    {t('compute.common.selectNone')}
                  </button>
                </div>
              </div>

              <div className="ca-models-grid-compact">
                {filteredGoogleModels.map((m) => {
                  const isChecked = enabledModelKeys.has(m.id)
                  const isRecommended = RECOMMENDED_PRO_MODELS.includes(m.id)
                  const isHigh = m.id.includes('high')
                  const isMed = m.id.includes('medium')
                  const isLow = m.id.includes('low')
                  const isClaudeThinking = m.id.includes('thinking')

                  return (
                    <div
                      key={m.id}
                      className={`ca-model-row-card ${isChecked ? 'selected' : ''}`}
                      onClick={() => toggleModel(m.id)}
                    >
                      <div className="ca-model-row-left">
                        <label
                          className="ca-custom-checkbox"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleModel(m.id)}
                          />
                          <span className="ca-checkmark-box" />
                        </label>
                        <div className="ca-model-text-wrap">
                          <div className="ca-model-name-line">
                            <span className="ca-model-main-name">{m.name}</span>
                            {isRecommended && (
                              <span className="ca-tier-tag tag-pro">
                                <Sparkles size={9} /> {t('compute.panel.tierRec')}
                              </span>
                            )}
                            {isHigh && (
                              <span className="ca-tier-tag tag-high">
                                <Flame size={9} /> {t('compute.panel.tierHigh')}
                              </span>
                            )}
                            {isMed && (
                              <span className="ca-tier-tag tag-med">
                                <Cpu size={9} /> {t('compute.panel.tierMed')}
                              </span>
                            )}
                            {isLow && (
                              <span className="ca-tier-tag tag-low">
                                <Zap size={9} /> {t('compute.panel.tierLow')}
                              </span>
                            )}
                            {isClaudeThinking && (
                              <span className="ca-tier-tag tag-claude">
                                <Sparkles size={9} /> {t('compute.panel.tierThinking')}
                              </span>
                            )}
                          </div>
                          <span className="ca-model-id-code">{m.id}</span>
                        </div>
                      </div>
                      <div className="ca-model-row-right">
                        <span className="ca-spec-pill">
                          {m.context_window ? `${Math.round(m.context_window / 1024)}k` : t('compute.common.default')}
                        </span>
                        {m.vision && <span className="ca-spec-pill">{t('compute.common.multimodal')}</span>}
                        {m.tools && <span className="ca-spec-pill">{t('compute.common.tools')}</span>}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </article>
  )
}

export function ComputeAccountsPanel() {
  const { t } = useI18n()
  const [subTab, setSubTab] = useState<ComputeSubTab>(() => {
    try {
      const saved = localStorage.getItem(COMPUTE_SUBTAB_KEY)
      if (
        saved === 'google' ||
        saved === 'grok' ||
        saved === 'codex' ||
        saved === 'workbuddy' ||
        saved === 'raccoon' ||
        saved === 'devin' ||
        saved === 'trae' ||
        saved === 'qoder'
      ) {
        return saved
      }
    } catch {
      /* ignore */
    }
    return 'google'
  })

  // 渠道总体概览（用于左栏状态指示）
  const [overviewChannels, setOverviewChannels] = useState<ComputeProviderOverview[]>([])
  const [overviewLoading, setOverviewLoading] = useState(false)

  // 当前激活渠道的具体账号
  const [currentAccounts, setCurrentAccounts] = useState<ComputeAccountItem[]>([])
  const [accountsLoading, setAccountsLoading] = useState(false)
  const [deletingAccountId, setDeletingAccountId] = useState<string | null>(null)
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null)

  // Google 专属模型目录与勾选状态
  const [googleModels, setGoogleModels] = useState<ModelCatalogItem[]>([])
  const [enabledModelKeys, setEnabledModelKeys] = useState<Set<string>>(new Set())
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelSearch, setModelSearch] = useState('')
  const [saveStatus, setSaveStatus] = useState<string | null>(null)

  // 连通性测速结果缓存：channelId -> testResult
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestResult>>({})
  const [testingChannel, setTestingChannel] = useState<string | null>(null)

  // 头像加载错误记录
  const [avatarErrors, setAvatarErrors] = useState<Record<string, boolean>>({})

  // 授权辅助引导弹窗状态
  const [openingAuthId, setOpeningAuthId] = useState<string | null>(null)
  const [authGuidance, setAuthGuidance] = useState<{
    open: boolean
    providerId: string
    providerName: string
    authUrl: string
  } | null>(null)
  const [copied, setCopied] = useState(false)
  const [manualInput, setManualInput] = useState('')
  const [manualSubmitting, setManualSubmitting] = useState(false)
  const [manualError, setManualError] = useState<string | null>(null)
  const [manualSuccess, setManualSuccess] = useState(false)

  // 持久化当前子 tab
  useEffect(() => {
    try {
      localStorage.setItem(COMPUTE_SUBTAB_KEY, subTab)
    } catch {
      /* ignore */
    }
  }, [subTab])

  // 获取概览数据
  const fetchOverview = useCallback(async (quiet = false) => {
    if (!quiet) setOverviewLoading(true)
    try {
      const data = await getComputeOverview()
      setOverviewChannels(data)
      return data
    } catch (e) {
      console.error('[ComputeAccounts] 获取概览失败', e)
      return []
    } finally {
      if (!quiet) setOverviewLoading(false)
    }
  }, [])

  // 获取当前子 tab 的详细账号
  const fetchCurrentTabAccounts = useCallback(async (channelId: string) => {
    setAccountsLoading(true)
    try {
      const accs = await listAccounts(channelId)
      setCurrentAccounts(accs)
    } catch (e) {
      console.error(`[ComputeAccounts] 获取 ${channelId} 账号失败`, e)
      setCurrentAccounts([])
    } finally {
      setAccountsLoading(false)
    }
  }, [])

  // 获取 Google 专属模型目录
  const fetchGoogleModels = useCallback(async () => {
    setModelsLoading(true)
    try {
      const [mdlList, enabledList] = await Promise.all([
        listChannelModels('google'),
        getEnabledModels('google'),
      ])
      setGoogleModels(mdlList)
      if (enabledList && Array.isArray(enabledList)) {
        setEnabledModelKeys(new Set(enabledList))
      } else {
        setEnabledModelKeys(new Set(mdlList.map((m) => m.id)))
      }
    } catch (e) {
      console.error('[ComputeAccounts] 获取 Google 模型目录失败', e)
    } finally {
      setModelsLoading(false)
    }
  }, [])

  // 初始化与 Tab 切换数据联动
  const refreshComputeOverview = useCallback(() => {
    void fetchOverview(true)
  }, [fetchOverview])

  useEffect(() => {
    void fetchOverview()
  }, [fetchOverview])

  useEffect(() => {
    if (subTab === 'codex' || subTab === 'workbuddy' || subTab === 'raccoon' || subTab === 'devin' || subTab === 'trae' || subTab === 'qoder') return
    void fetchCurrentTabAccounts(subTab)
    if (subTab === 'google') {
      void fetchGoogleModels()
    }
  }, [subTab, fetchCurrentTabAccounts, fetchGoogleModels])

  // [Optional Plugin: Codex] 若后端关闭了插件而本地残留 codex tab，自动回退到 google
  const hasCodexPlugin = useMemo(
    () => overviewChannels.some((c) => c.id === 'codex'),
    [overviewChannels]
  )
  useEffect(() => {
    if (!overviewLoading && overviewChannels.length > 0 && subTab === 'codex' && !hasCodexPlugin) {
      setSubTab('google')
    }
  }, [overviewLoading, overviewChannels.length, subTab, hasCodexPlugin])

  // [Optional Plugin: Raccoon] 若后端关闭了插件而本地残留 raccoon tab，自动回退到 google
  const hasRaccoonPlugin = useMemo(
    () => overviewChannels.some((c) => c.id === 'raccoon'),
    [overviewChannels]
  )
  useEffect(() => {
    if (!overviewLoading && overviewChannels.length > 0 && subTab === 'raccoon' && !hasRaccoonPlugin) {
      setSubTab('google')
    }
  }, [overviewLoading, overviewChannels.length, subTab, hasRaccoonPlugin])

  const hasWorkBuddyPlugin = useMemo(
    () => overviewChannels.some((c) => c.id === 'workbuddy' || c.id === 'workbuddy-ai'),
    [overviewChannels]
  )
  useEffect(() => {
    if (!overviewLoading && overviewChannels.length > 0 && subTab === 'workbuddy' && !hasWorkBuddyPlugin) {
      setSubTab('google')
    }
  }, [overviewLoading, overviewChannels.length, subTab, hasWorkBuddyPlugin])

  // [Optional Plugin: Devin]
  const hasDevinPlugin = useMemo(
    () => overviewChannels.some((c) => c.id === 'devin'),
    [overviewChannels]
  )
  useEffect(() => {
    if (!overviewLoading && overviewChannels.length > 0 && subTab === 'devin' && !hasDevinPlugin) {
      setSubTab('google')
    }
  }, [overviewLoading, overviewChannels.length, subTab, hasDevinPlugin])

  // [Optional Plugin: Trae]
  const hasTraePlugin = useMemo(
    () => overviewChannels.some((c) => c.id === 'trae-cn' || c.id === 'trae-global'),
    [overviewChannels]
  )
  useEffect(() => {
    if (!overviewLoading && overviewChannels.length > 0 && subTab === 'trae' && !hasTraePlugin) {
      setSubTab('google')
    }
  }, [overviewLoading, overviewChannels.length, subTab, hasTraePlugin])

  // [Optional Plugin: Qoder]
  const hasQoderPlugin = useMemo(
    () => overviewChannels.some((c) => c.id === 'qoder-cn' || c.id === 'qoder' || c.id === 'qoder-team'),
    [overviewChannels]
  )
  useEffect(() => {
    if (!overviewLoading && overviewChannels.length > 0 && subTab === 'qoder' && !hasQoderPlugin) {
      setSubTab('google')
    }
  }, [overviewLoading, overviewChannels.length, subTab, hasQoderPlugin])

  // 授权状态轮询（仅在打开授权引导等待浏览器 OAuth 回调时启用，避免常态后台轮询）
  useEffect(() => {
    if (!authGuidance?.open) return
    const timer = setInterval(async () => {
      const latest = await fetchOverview(true)
      const currentChannel = latest.find((c: any) => c.id === authGuidance.providerId)
      if (currentChannel && currentChannel.status === 'configured') {
        setManualSuccess(true)
        window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
        await fetchCurrentTabAccounts(authGuidance.providerId)
        setTimeout(() => {
          setAuthGuidance(null)
          setManualSuccess(false)
          setManualInput('')
        }, 1200)
      }
    }, 3000)

    return () => clearInterval(timer)
  }, [authGuidance, fetchOverview, fetchCurrentTabAccounts])

  const openUrlInExternalBrowser = async (url: string) => {
    try {
      const runtime = await getRuntime()
      await runtime.shell.openExternal(url)
    } catch (err) {
      console.warn('[ComputeAccounts] openExternal 失败，降级为 window.open', err)
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  // 发起 OAuth 授权
  const handleAddAccount = async (providerId: string, providerName: string) => {
    setOpeningAuthId(providerId)
    try {
      const authData = await getAuthUrl(providerId)
      if (authData.auth_url) {
        await openUrlInExternalBrowser(authData.auth_url)
        setAuthGuidance({
          open: true,
          providerId,
          providerName,
          authUrl: authData.auth_url,
        })
        setCopied(false)
        setManualError(null)
      }
    } catch (e: any) {
      console.error('[ComputeAccounts] 获取授权地址失败', e)
      alert(t('compute.panel.errAuthUrl', { msg: e.message }))
    } finally {
      setOpeningAuthId(null)
    }
  }

  // 复制授权链接
  const handleCopyLink = async () => {
    if (!authGuidance?.authUrl) return
    try {
      await navigator.clipboard.writeText(authGuidance.authUrl)
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
    } catch {
      const el = document.createElement('textarea')
      el.value = authGuidance.authUrl
      document.body.appendChild(el)
      el.select()
      document.execCommand('copy')
      document.body.removeChild(el)
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
    }
  }

  // 手动输入回调 code 兑换
  const handleManualSubmit = async () => {
    if (!manualInput.trim() || !authGuidance) return
    setManualSubmitting(true)
    setManualError(null)
    try {
      await manualExchangeToken(authGuidance.providerId, {
        redirect_url: manualInput.trim(),
        code: manualInput.trim(),
      })
      setManualSuccess(true)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      await fetchOverview(true)
      await fetchCurrentTabAccounts(authGuidance.providerId)
      setTimeout(() => {
        setAuthGuidance(null)
        setManualSuccess(false)
        setManualInput('')
      }, 1000)
    } catch (e: any) {
      setManualError(e.message || t('compute.panel.errExchangeToken'))
    } finally {
      setManualSubmitting(false)
    }
  }

  // 记录每个账号卡片内模型微调抽屉的展开状态
  const [expandedCardModels, setExpandedCardModels] = useState<Record<string, boolean>>({})
  const [togglingPoolId, setTogglingPoolId] = useState<string | null>(null)

  const toggleCardModelsExpanded = (accId: string) => {
    setExpandedCardModels((prev) => ({
      ...prev,
      [accId]: !prev[accId],
    }))
  }

  // 切换账号入池调度开关
  const handleTogglePool = async (accountId: string, nextEnabled: boolean) => {
    setTogglingPoolId(accountId)
    // 乐观立即刷新 UI
    setCurrentAccounts((prev) =>
      prev.map((a) => (a.id === accountId ? { ...a, enabled: nextEnabled } : a))
    )
    try {
      const res = await toggleAccount(subTab, accountId, nextEnabled)
      setCurrentAccounts((prev) =>
        prev.map((a) => (a.id === accountId ? { ...a, enabled: res.enabled } : a))
      )
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      await fetchOverview(true)
    } catch (err: any) {
      alert(err?.message || t('compute.panel.errTogglePool'))
      await fetchCurrentTabAccounts(subTab)
    } finally {
      setTogglingPoolId(null)
    }
  }

  // 设为主力调度账号
  const handleSetPrimary = async (channelId: string, accountId: string) => {
    setSettingPrimaryId(accountId)
    try {
      const ok = await setPrimaryAccount(channelId, accountId)
      if (ok) {
        await fetchCurrentTabAccounts(channelId)
        await fetchOverview(true)
        window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      }
    } catch (e: any) {
      alert(t('compute.panel.errSetPrimary', { msg: e.message }))
    } finally {
      setSettingPrimaryId(null)
    }
  }

  // 移除指定账号
  const handleDeleteAccount = async (channelId: string, accountId: string, email?: string) => {
    if (!window.confirm(t('compute.panel.confirmDelete', { target: email || accountId }))) return
    setDeletingAccountId(accountId)
    try {
      await deleteAccount(channelId, accountId)
      await fetchCurrentTabAccounts(channelId)
      await fetchOverview(true)
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
    } catch (e: any) {
      alert(t('compute.panel.errDeleteAccount', { msg: e.message }))
    } finally {
      setDeletingAccountId(null)
    }
  }

  // 测试网关连通性
  const handleTestConnection = async (channelId: string) => {
    setTestingChannel(channelId)
    try {
      const res = await testConnection(channelId)
      setTestResults((prev) => ({ ...prev, [channelId]: res }))
    } catch (e: any) {
      setTestResults((prev) => ({
        ...prev,
        [channelId]: { ok: false, error: e.message || t('compute.modal.errTestException') },
      }))
    } finally {
      setTestingChannel(null)
    }
  }

  // 保存模型勾选配置
  const saveEnabledModels = async (nextSet: Set<string>) => {
    setEnabledModelKeys(nextSet)
    try {
      await setEnabledModels('google', Array.from(nextSet))
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      setSaveStatus(t('compute.common.autoSaved'))
      setTimeout(() => setSaveStatus(null), 2500)
    } catch (err: any) {
      console.error('保存模型配置失败', err)
      setSaveStatus(t('compute.common.saveFailed'))
    }
  }

  const [syncingModels, setSyncingModels] = useState(false)
  const [syncToast, setSyncToast] = useState<string | null>(null)

  const handleSyncRecommendedModels = async () => {
    setSyncingModels(true)
    setSyncToast(null)
    try {
      const res = await syncChannelModels('google')
      if (res.ok && Array.isArray(res.models)) {
        setGoogleModels(res.models)
        setEnabledModelKeys(new Set(res.models.map((m) => m.id)))
        setSyncToast(t('compute.panel.syncRecSuccess', { count: res.count }))
        window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
        setTimeout(() => setSyncToast(null), 3500)
      }
    } catch (e: any) {
      console.error('[ComputeAccounts] 同步可用模型失败', e)
      alert(t('compute.panel.errSyncModels', { msg: e.message }))
    } finally {
      setSyncingModels(false)
    }
  }

  const toggleModel = (modelId: string) => {
    const next = new Set(enabledModelKeys)
    if (next.has(modelId)) {
      next.delete(modelId)
    } else {
      next.add(modelId)
    }
    saveEnabledModels(next)
  }

  const handleSelectRecommendedOnly = () => {
    const next = new Set(RECOMMENDED_PRO_MODELS)
    saveEnabledModels(next)
  }

  const handleSelectAll = () => {
    const next = new Set(googleModels.map((m) => m.id))
    saveEnabledModels(next)
  }

  const handleSelectNone = () => {
    saveEnabledModels(new Set())
  }

  // 搜索过滤模型
  const filteredGoogleModels = useMemo(() => {
    if (!modelSearch.trim()) return googleModels
    const q = modelSearch.toLowerCase().trim()
    return googleModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)
    )
  }, [googleModels, modelSearch])

  const currentOverview = overviewChannels.find((c) => c.id === subTab)
  const isConfigured = currentOverview?.status === 'configured' || currentAccounts.length > 0
  const activeMeta = CHANNELS_META[subTab]
  const currentTestResult = testResults[subTab]

  return (
    <div className="ca-split-layout">
      {/* ── 左侧：二级侧栏导航列表 ─────────────────────────────────── */}
      <aside className="ca-subnav-sidebar" aria-label={t('compute.panel.sidebarAria')}>
        <div className="ca-subnav-top">
          <div className="ca-subnav-header">
            <div className="ca-subnav-title-group">
              <span className="ca-subnav-title">{t('compute.panel.title')}</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                {overviewLoading && (
                  <Loader2 size={11} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
                )}
                <span className="ca-pro-tag">
                  <Sparkles size={9} />
                  {t('compute.panel.experimentalBadge')}
                </span>
              </div>
            </div>
            <p className="ca-subnav-desc">{t('compute.panel.sidebarDesc')}</p>
          </div>

          <nav className="ca-subnav-nav">
            {(['google', 'grok', 'codex'] as ComputeSubTab[]).map((tabKey) => {
              if (tabKey === 'codex' && overviewChannels.length > 0 && !hasCodexPlugin) return null
              const meta = CHANNELS_META[tabKey]
              const ov = overviewChannels.find((c) => c.id === tabKey)
              const hasAccounts = (ov?.account_count ?? 0) > 0 || (subTab === tabKey && currentAccounts.length > 0)
              const active = subTab === tabKey

              return (
                <button
                  key={tabKey}
                  type="button"
                  className={`ca-subnav-item ${active ? 'active' : ''}`}
                  onClick={() => setSubTab(tabKey)}
                >
                  <div className={`ca-subnav-item-icon ca-logo-${tabKey}`}>
                    {tabKey === 'google' ? (
                      <svg width="17" height="17" viewBox="0 0 24 24">
                        <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.8-2.4 3.66v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.15z" />
                        <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.27v3.15C3.25 21.31 7.33 24 12 24z" />
                        <path fill="#FBBC05" d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.27C.46 8.2 0 10.04 0 12s.46 3.8 1.27 5.42l4.01-3.15z" />
                        <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.33 0 3.25 2.69 1.27 6.58l4.01 3.15c.95-2.83 3.6-4.98 6.72-4.98z" />
                      </svg>
                    ) : tabKey === 'grok' ? (
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                      </svg>
                    ) : (
                      <CodexLogoIcon size={18} />
                    )}
                  </div>

                  <div className="ca-subnav-item-content">
                    <div className="ca-subnav-item-row">
                      <span className="ca-subnav-item-name">{meta.name}</span>
                      <span
                        className={`ca-subnav-status-dot ${hasAccounts ? 'configured' : ''}`}
                        title={hasAccounts ? t('compute.panel.statusActiveTip') : t('compute.common.unconfigured')}
                      />
                    </div>
                    <span className="ca-subnav-item-sub">
                      {hasAccounts
                        ? t('compute.panel.accountCount', { count: ov?.account_count || 1 })
                        : t('compute.common.unconfigured')}
                    </span>
                  </div>
                </button>
              )
            })}
            {hasRaccoonPlugin && (() => {
              const rc = overviewChannels.find((c) => c.id === 'raccoon')
              const rcCount = rc?.account_count ?? 0
              const rcConfigured = rcCount > 0
              return (
                <button
                  type="button"
                  className={`ca-subnav-item ${subTab === 'raccoon' ? 'active' : ''}`}
                  onClick={() => setSubTab('raccoon')}
                >
                  <div className="ca-subnav-item-icon ca-logo-raccoon">
                    <RaccoonLogoIcon size={20} />
                  </div>
                  <div className="ca-subnav-item-content">
                    <div className="ca-subnav-item-row">
                      <span className="ca-subnav-item-name">{t('compute.panel.chRaccoonName')}</span>
                      <span
                        className={`ca-subnav-status-dot ${rcConfigured ? 'configured' : ''}`}
                        title={rcConfigured ? t('compute.panel.statusActiveTip') : t('compute.common.unconfigured')}
                      />
                    </div>
                    <span className="ca-subnav-item-sub">
                      {rcConfigured ? t('compute.panel.accountCount', { count: rcCount }) : t('compute.panel.chExperimentalTag')}
                    </span>
                  </div>
                </button>
              )
            })()}
            {/* [Optional Plugin: WorkBuddy] 仅在后端返回 workbuddy 渠道时展示入口 */}
            {hasWorkBuddyPlugin && (() => {
              const wbCn = overviewChannels.find((c) => c.id === 'workbuddy')
              const wbAi = overviewChannels.find((c) => c.id === 'workbuddy-ai')
              const totalCount = (wbCn?.account_count ?? 0) + (wbAi?.account_count ?? 0)
              const hasAccounts = totalCount > 0
              const active = subTab === 'workbuddy'
              return (
                <button
                  key="workbuddy"
                  type="button"
                  className={`ca-subnav-item ${active ? 'active' : ''}`}
                  onClick={() => setSubTab('workbuddy')}
                >
                  <div className="ca-subnav-item-icon ca-logo-workbuddy">
                    <WorkBuddyLogoIcon size={30} />
                  </div>
                  <div className="ca-subnav-item-content">
                    <div className="ca-subnav-item-row">
                      <span className="ca-subnav-item-name">WorkBuddy</span>
                      <span
                        className={`ca-subnav-status-dot ${hasAccounts ? 'configured' : ''}`}
                        title={hasAccounts ? t('compute.panel.statusActiveTip') : t('compute.common.unconfigured')}
                      />
                    </div>
                    <span className="ca-subnav-item-sub">
                      {hasAccounts ? t('compute.panel.accountCount', { count: totalCount }) : t('compute.panel.chExperimentalTag')}
                    </span>
                  </div>
                </button>
              )
            })()}
            {/* [Optional Plugin: Devin] 仅在后端返回 devin 渠道时展示入口 */}
            {hasDevinPlugin && (() => {
              const dv = overviewChannels.find((c) => c.id === 'devin')
              const dvCount = dv?.account_count ?? 0
              const dvConfigured = dvCount > 0
              return (
                <button
                  key="devin"
                  type="button"
                  className={`ca-subnav-item ${subTab === 'devin' ? 'active' : ''}`}
                  onClick={() => setSubTab('devin')}
                >
                  <div className="ca-subnav-item-icon ca-logo-devin">
                    <DevinLogoIcon size={30} />
                  </div>
                  <div className="ca-subnav-item-content">
                    <div className="ca-subnav-item-row">
                      <span className="ca-subnav-item-name">Devin</span>
                      <span
                        className={`ca-subnav-status-dot ${dvConfigured ? 'configured' : ''}`}
                        title={dvConfigured ? t('compute.panel.statusActiveTip') : t('compute.common.unconfigured')}
                      />
                    </div>
                    <span className="ca-subnav-item-sub">
                      {dvConfigured ? t('compute.panel.accountCount', { count: dvCount }) : t('compute.panel.chExperimentalTag')}
                    </span>
                  </div>
                </button>
              )
            })()}
            {/* [Optional Plugin: Trae] 仅在后端返回 trae 渠道时展示入口 */}
            {hasTraePlugin && (() => {
              const trCn = overviewChannels.find((c) => c.id === 'trae-cn')
              const trGl = overviewChannels.find((c) => c.id === 'trae-global')
              const totalCount = (trCn?.account_count ?? 0) + (trGl?.account_count ?? 0)
              const hasAccounts = totalCount > 0
              return (
                <button
                  key="trae"
                  type="button"
                  className={`ca-subnav-item ${subTab === 'trae' ? 'active' : ''}`}
                  onClick={() => setSubTab('trae')}
                >
                  <div className="ca-subnav-item-icon ca-logo-trae">
                    <TraeLogoIcon size={17} />
                  </div>
                  <div className="ca-subnav-item-content">
                    <div className="ca-subnav-item-row">
                      <span className="ca-subnav-item-name">Trae</span>
                      <span
                        className={`ca-subnav-status-dot ${hasAccounts ? 'configured' : ''}`}
                        title={hasAccounts ? t('compute.panel.statusActiveTip') : t('compute.common.unconfigured')}
                      />
                    </div>
                    <span className="ca-subnav-item-sub">
                      {hasAccounts ? t('compute.panel.accountCount', { count: totalCount }) : t('compute.panel.chExperimentalTag')}
                    </span>
                  </div>
                </button>
              )
            })()}
            {/* [Optional Plugin: Qoder] 仅在后端返回 qoder 渠道时展示入口 */}
            {hasQoderPlugin && (() => {
              const qCn = overviewChannels.find((c) => c.id === 'qoder-cn')
              const qGl = overviewChannels.find((c) => c.id === 'qoder')
              const qTm = overviewChannels.find((c) => c.id === 'qoder-team')
              const totalCount =
                (qCn?.account_count ?? 0) + (qGl?.account_count ?? 0) + (qTm?.account_count ?? 0)
              const hasAccounts = totalCount > 0
              return (
                <button
                  key="qoder"
                  type="button"
                  className={`ca-subnav-item ${subTab === 'qoder' ? 'active' : ''}`}
                  onClick={() => setSubTab('qoder')}
                >
                  <div className="ca-subnav-item-icon ca-logo-qoder">
                    <QoderLogoIcon size={17} />
                  </div>
                  <div className="ca-subnav-item-content">
                    <div className="ca-subnav-item-row">
                      <span className="ca-subnav-item-name">Qoder</span>
                      <span
                        className={`ca-subnav-status-dot ${hasAccounts ? 'configured' : ''}`}
                        title={hasAccounts ? t('compute.panel.statusActiveTip') : t('compute.common.unconfigured')}
                      />
                    </div>
                    <span className="ca-subnav-item-sub">
                      {hasAccounts ? t('compute.panel.accountCount', { count: totalCount }) : t('compute.panel.chExperimentalTag')}
                    </span>
                  </div>
                </button>
              )
            })()}
          </nav>
        </div>
      </aside>

      {/* ── 右侧：平台子页面（高度紧凑、独立流畅滚动区） ───────────── */}
      <main className="ca-subnav-pane" aria-label={t('compute.panel.paneAria')}>
        {subTab === 'codex' ? (
          <CodexSection onAccountsChanged={refreshComputeOverview} />
        ) : subTab === 'raccoon' ? (
          <RaccoonSection onAccountsChanged={refreshComputeOverview} />
        ) : subTab === 'devin' ? (
          <DevinSection onAccountsChanged={refreshComputeOverview} />
        ) : subTab === 'trae' ? (
          <TraeSection onAccountsChanged={refreshComputeOverview} />
        ) : subTab === 'qoder' ? (
          <QoderSection onAccountsChanged={refreshComputeOverview} />
        ) : subTab === 'workbuddy' ? (
          <WorkBuddySection
            onAccountsChanged={() => {
              void fetchOverview(true)
            }}
          />
        ) : (
          <>
            {/* 1. 紧凑型顶部操作栏（替代过去巨大的 Hero 卡片，节省超 250px 纵向高度） */}
            <header className="ca-compact-header">
              <div className="ca-compact-header-left">
                <div className={`ca-header-icon-badge ca-logo-${subTab}`}>
                  {subTab === 'google' ? (
                    <svg width="22" height="22" viewBox="0 0 24 24">
                      <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.8-2.4 3.66v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.15z" />
                      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.27v3.15C3.25 21.31 7.33 24 12 24z" />
                      <path fill="#FBBC05" d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.27C.46 8.2 0 10.04 0 12s.46 3.8 1.27 5.42l4.01-3.15z" />
                      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.33 0 3.25 2.69 1.27 6.58l4.01 3.15c.95-2.83 3.6-4.98 6.72-4.98z" />
                    </svg>
                  ) : subTab === 'grok' ? (
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
                      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                    </svg>
                  ) : (
                    <CodexLogoIcon size={23} />
                  )}
                </div>

                <div className="ca-compact-header-info">
                  <div className="ca-compact-title-row">
                    <h1 className="ca-compact-title">{activeMeta.fullName}</h1>
                    <span className={`ca-status-pill ${isConfigured ? 'active' : 'unconfigured'}`}>
                      <span className="ca-pulse-dot" />
                      {isConfigured ? t('compute.panel.statusReadyRunning') : t('compute.common.unconfigured')}
                    </span>
                    {currentTestResult?.ok && (
                      <span className="ca-latency-pill">
                        <Zap size={11} /> {t('compute.panel.latencyFast', { ms: currentTestResult.latency_ms })}
                      </span>
                    )}
                  </div>
                  <span className="ca-compact-subtitle">{activeMeta.subtitle}</span>
                </div>
              </div>

              <div className="ca-compact-header-actions">
                <button
                  type="button"
                  onClick={() => handleAddAccount(subTab, activeMeta.name)}
                  disabled={openingAuthId === subTab}
                  className="ca-btn ca-btn-primary ca-btn-sm"
                >
                  {openingAuthId === subTab ? (
                    <>
                      <Loader2 size={13} className="animate-spin" />
                      {t('compute.panel.openingAuth')}
                    </>
                  ) : (
                    <>
                      <UserPlus size={13} />
                      {t('compute.panel.linkAccount', { name: activeMeta.name })}
                    </>
                  )}
                </button>

                {isConfigured && (
                  <button
                    type="button"
                    onClick={() => handleTestConnection(subTab)}
                    disabled={testingChannel === subTab}
                    className="ca-btn ca-btn-secondary ca-btn-sm"
                    title={t('compute.panel.gatewaySpeedTestTip')}
                  >
                    <Zap size={13} style={{ color: 'var(--primary-color)' }} />
                    {testingChannel === subTab ? t('compute.common.testingDots') : t('compute.panel.gatewaySpeedTest')}
                  </button>
                )}

                <button
                  type="button"
                  onClick={async () => {
                    await fetchOverview(false)
                    await fetchCurrentTabAccounts(subTab)
                    if (subTab === 'google') await fetchGoogleModels()
                  }}
                  disabled={accountsLoading}
                  className="ca-btn ca-btn-secondary ca-btn-sm ca-icon-only-btn"
                  title={t('compute.panel.refreshPlatformTip')}
                >
                  <RefreshCw size={13} className={accountsLoading ? 'animate-spin' : ''} />
                </button>
              </div>
            </header>

            {/* 测速结果提示 */}
            {currentTestResult && (
              <div className={`ca-test-alert ${currentTestResult.ok ? 'ok' : 'err'}`}>
                {currentTestResult.ok ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
                <span className="ca-test-alert-text">
                  {currentTestResult.ok ? (
                    <>
                      <strong>{t('compute.panel.testPassedTitle')}</strong>{t('compute.panel.testPassedLatency')}{' '}
                      <strong>{currentTestResult.latency_ms}ms</strong>{t('compute.panel.testPassedModels')}{' '}
                      <strong>{currentTestResult.model_count || 14}</strong> {t('compute.panel.testPassedUnit')}
                    </>
                  ) : (
                    <>
                      <strong>{t('compute.panel.testErrTitle')}</strong>
                      {currentTestResult.error}{t('compute.panel.testErrProxyHintPrefix')}{' '}
                      <code>*.googleapis.com</code>。
                    </>
                  )}
                </span>
              </div>
            )}

            {/* ── 2. 账号卡片流 (每账号独立卡片：配额直接内嵌 + 模型微调抽屉 + 顶部全操作合并) ── */}
            {!accountsLoading && currentAccounts.length > 0 && (
              <div className="ca-section-head">
                <span className="ca-section-head-title">
                  {t('compute.panel.accountNodes')}
                  <span className="ca-section-head-count">{currentAccounts.length}</span>
                </span>
              </div>
            )}
            <div className="ca-account-cards-stack">
              {accountsLoading ? (
                <div className="ca-state-loading ca-card-section" style={{ padding: '28px' }}>
                  <Loader2 size={20} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
                  <span>{t('compute.panel.loadingPool', { name: activeMeta.name })}</span>
                </div>
              ) : currentAccounts.length === 0 ? (
                <div className="ca-card-section ca-empty-account-card">
                  <div className="ca-empty-card-inner">
                    <div className="ca-empty-avatar-icon">
                      <UserPlus size={24} />
                    </div>
                    <div className="ca-empty-card-text">
                      <h3>{t('compute.panel.emptyTitle', { name: activeMeta.name })}</h3>
                      <p>{t('compute.panel.emptyDesc')}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleAddAccount(subTab, activeMeta.name)}
                      disabled={openingAuthId === subTab}
                      className="ca-btn ca-btn-primary ca-btn-md"
                    >
                      <UserPlus size={14} />
                      {t('compute.panel.emptyAction')}
                    </button>
                  </div>
                </div>
              ) : (
                currentAccounts.map((acc, accIdx) => (
                  <AccountMasterCardItem
                    key={acc.id}
                    acc={acc}
                    accIdx={accIdx}
                    subTab={subTab}
                    activeMeta={activeMeta}
                    avatarError={avatarErrors[acc.id]}
                    onAvatarError={() => setAvatarErrors((p) => ({ ...p, [acc.id]: true }))}
                    settingPrimaryId={settingPrimaryId}
                    deletingAccountId={deletingAccountId}
                    togglingPoolId={togglingPoolId}
                    handleTogglePool={handleTogglePool}
                    handleSetPrimary={handleSetPrimary}
                    handleDeleteAccount={handleDeleteAccount}
                    expandedCardModels={expandedCardModels}
                    toggleCardModelsExpanded={toggleCardModelsExpanded}
                    onAccountsMutated={() => void fetchCurrentTabAccounts(subTab)}
                    enabledModelKeys={enabledModelKeys}
                    googleModels={googleModels}
                    modelsLoading={modelsLoading}
                    saveStatus={saveStatus}
                    modelSearch={modelSearch}
                    setModelSearch={setModelSearch}
                    handleSelectRecommendedOnly={handleSelectRecommendedOnly}
                    handleSelectAll={handleSelectAll}
                    handleSelectNone={handleSelectNone}
                    filteredGoogleModels={filteredGoogleModels}
                    toggleModel={toggleModel}
                    syncingModels={syncingModels}
                    handleSyncRecommendedModels={handleSyncRecommendedModels}
                    syncToast={syncToast}
                  />
                ))
              )}

              {/* 底部：添加更多账号入口与调度机制说明 */}
              {currentAccounts.length > 0 && (
                <div className="ca-cards-stack-footer">
                  <span className="ca-stack-footer-hint">
                    {t('compute.panel.poolFooterHint')}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleAddAccount(subTab, activeMeta.name)}
                    disabled={openingAuthId === subTab}
                    className="ca-btn ca-btn-secondary ca-btn-sm"
                  >
                    <UserPlus size={13} />
                    <span>{t('compute.panel.linkMoreAccounts', { name: activeMeta.name })}</span>
                  </button>
                </div>
              )}
            </div>

            {/* 5. Grok 专属：平台能力特性矩阵卡片 */}
            {subTab === 'grok' && (
              <section className="ca-card-section">
                <div className="ca-card-section-header">
                  <div className="ca-card-title-group">
                    <span className="ca-card-section-title">{t('compute.panel.grokCapTitle', { name: activeMeta.name })}</span>
                  </div>
                  <span className="ca-card-section-hint">{t('compute.panel.grokCapHint')}</span>
                </div>

                <div className="ca-card-section-content">
                  <div className="ca-feature-triad-grid">
                    <div className="ca-feature-mini-card">
                      <div className="ca-feature-icon-badge" style={{ color: '#e0c59e' }}>
                        <Flame size={18} />
                      </div>
                      <div className="ca-feature-meta">
                        <span className="ca-feature-item-title">{t('compute.panel.grokFeat1Title')}</span>
                        <p className="ca-feature-item-desc">
                          {t('compute.panel.grokFeat1Desc')}
                        </p>
                      </div>
                    </div>

                    <div className="ca-feature-mini-card">
                      <div className="ca-feature-icon-badge" style={{ color: '#58a6ff' }}>
                        <Globe size={18} />
                      </div>
                      <div className="ca-feature-meta">
                        <span className="ca-feature-item-title">{t('compute.panel.grokFeat2Title')}</span>
                        <p className="ca-feature-item-desc">
                          {t('compute.panel.grokFeat2Desc')}
                        </p>
                      </div>
                    </div>

                    <div className="ca-feature-mini-card">
                      <div className="ca-feature-icon-badge" style={{ color: '#3fb950' }}>
                        <ShieldCheck size={18} />
                      </div>
                      <div className="ca-feature-meta">
                        <span className="ca-feature-item-title">{t('compute.panel.grokFeat3Title')}</span>
                        <p className="ca-feature-item-desc">
                          {t('compute.panel.grokFeat3Desc')}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </section>
            )}
          </>
        )}
      </main>

      {/* ── 授权辅助引导弹窗 ────────────────────────────────────────── */}
      {authGuidance?.open && (
        <div className="ca-modal-overlay">
          <div className="ca-modal-container" style={{ maxWidth: '500px' }}>
            <div className="ca-modal-header">
              <div className="ca-modal-title-group">
                <div
                  className="ca-status-dot"
                  style={{ background: '#3fb950', width: '8px', height: '8px' }}
                />
                <h3 className="ca-modal-title">
                  {t('compute.panel.authModalTitle', { providerName: authGuidance.providerName })}
                </h3>
              </div>
              <button
                type="button"
                className="ca-modal-close-btn"
                onClick={() => setAuthGuidance(null)}
              >
                ×
              </button>
            </div>

            <div className="ca-modal-body">
              <div className="ca-auth-step-box">
                <div className="ca-auth-step-title">
                  <Loader2 size={15} className="animate-spin" style={{ color: 'var(--primary-color)' }} />
                  {t('compute.panel.authModalOpened')}
                </div>
                <p className="ca-auth-step-desc">
                  {t('compute.panel.authModalDesc')}
                </p>
                <div className="ca-auth-step-actions">
                  <button
                    type="button"
                    onClick={() => openUrlInExternalBrowser(authGuidance.authUrl)}
                    className="ca-btn ca-btn-secondary ca-btn-sm"
                  >
                    <ExternalLink size={12} />
                    {t('compute.panel.reopenInBrowser')}
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyLink}
                    className="ca-btn ca-btn-secondary ca-btn-sm"
                  >
                    {copied ? (
                      <Check size={12} style={{ color: '#4cd964' }} />
                    ) : (
                      <Copy size={12} />
                    )}
                    {copied ? t('compute.panel.linkCopied') : t('compute.common.copyAuthLink')}
                  </button>
                </div>
              </div>

              {manualSuccess ? (
                <div className="ca-auth-success-alert">
                  <CheckCircle2 size={16} />
                  {t('compute.panel.authSuccess')}
                </div>
              ) : (
                <div className="ca-manual-paste-box">
                  <div className="ca-manual-paste-label">
                    <KeyRound size={12} />
                    <span>{t('compute.panel.manualPasteLabel')}</span>
                  </div>
                  <textarea
                    rows={2}
                    value={manualInput}
                    onChange={(e) => setManualInput(e.target.value)}
                    placeholder={t('compute.panel.manualPastePlaceholder')}
                    className="ca-manual-textarea"
                  />

                  {manualError && (
                    <div className="ca-manual-error">
                      <AlertCircle size={13} /> {manualError}
                    </div>
                  )}

                  <div className="ca-manual-submit-row">
                    <button
                      type="button"
                      onClick={handleManualSubmit}
                      disabled={manualSubmitting || !manualInput.trim()}
                      className="ca-btn ca-btn-primary ca-btn-sm"
                    >
                      {manualSubmitting ? t('compute.panel.exchanging') : t('compute.panel.manualBind')}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="ca-modal-footer">
              <button
                type="button"
                onClick={() => setAuthGuidance(null)}
                className="ca-btn ca-btn-ghost ca-btn-sm"
              >
                {t('compute.common.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default ComputeAccountsPanel
