import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Code2,
  Cpu,
  Eye,
  EyeOff,
  Layers,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sliders,
} from 'lucide-react'
import { DevinLogoIcon } from '../../compute_accounts/DevinSection'
import TransportDropdown, { type TransportOption } from './TransportDropdown'
import {
  getFastContextSettings,
  updateFastContextSettings,
  fetchLocalDevinTokenForFastContext,
  type DevinAuthSource,
  type FastContextSettingsResponse,
} from '../../api/fast_context'
import { listProviders, type ProviderView } from '../../api/providers'
import { MODELS_CATALOG_CHANGED_EVENT } from '../../api/chat'
import { useI18n } from '../../i18n'

export default function FastContextPane() {
  const { t } = useI18n()
  const [data, setData] = useState<FastContextSettingsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [saveSuccess, setSaveSuccess] = useState(false)

  // 模型服务商列表
  const [providers, setProviders] = useState<ProviderView[]>([])

  // 表单状态：'session' | 'custom' | 'devin'（默认跟随当前会话模型）
  const [mode, setMode] = useState<'session' | 'custom' | 'devin'>('session')
  const [customProvider, setCustomProvider] = useState<string>('')
  const [customModel, setCustomModel] = useState<string>('')
  const [customModelManual, setCustomModelManual] = useState<boolean>(false)
  const [devinAuthSource, setDevinAuthSource] = useState<DevinAuthSource>('compute_pool')
  const [devinAccountId, setDevinAccountId] = useState<string>('')
  const [devinToken, setDevinToken] = useState<string>('')
  const [devinLocalAccount, setDevinLocalAccount] = useState<string>('')
  const [showToken, setShowToken] = useState<boolean>(false)
  const [maxTurns, setMaxTurns] = useState<number>(3)

  // 手动获取本地 Devin 凭据状态
  const [syncingToken, setSyncingToken] = useState(false)
  const [syncMsg, setSyncMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  // 刷新 Providers
  const refreshProviders = useCallback(async () => {
    try {
      const resp = await listProviders()
      setProviders(resp.providers ?? [])
    } catch {
      /* 静默处理 */
    }
  }, [])

  // 刷新当前配置
  const refreshConfig = useCallback(async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const res = await getFastContextSettings()
      setData(res)
      setMode(res.mode || 'session')
      setCustomProvider(res.custom_provider || '')
      setCustomModel(res.custom_model || '')
      setDevinAuthSource(
        res.devin_auth_source ||
          (res.devin_token ? 'manual' : res.compute_pool_devin?.available ? 'compute_pool' : 'manual'),
      )
      setDevinAccountId(res.devin_account_id || '')
      setDevinToken(res.devin_token || '')
      setDevinLocalAccount(res.devin_local_account || '')
      setMaxTurns(res.max_turns || 3)
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshConfig()
    void refreshProviders()

    const onChanged = () => {
      void refreshProviders()
      void refreshConfig()
    }
    window.addEventListener(MODELS_CATALOG_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(MODELS_CATALOG_CHANGED_EVENT, onChanged)
  }, [refreshConfig, refreshProviders])

  // 可用的有效 Provider（已启用）
  const enabledProviders = useMemo(
    () => providers.filter((p) => p.enabled !== false),
    [providers],
  )

  // 当前选中 Provider 下的模型列表
  const currentProviderModels = useMemo(() => {
    if (!customProvider) return []
    const target = providers.find((p) => p.id === customProvider)
    return target?.models || []
  }, [providers, customProvider])

  // 自动修正初始选中 provider 与 model
  useEffect(() => {
    if (mode === 'custom') {
      if (!customProvider && enabledProviders.length > 0) {
        const first = enabledProviders[0]
        setCustomProvider(first.id)
        if (first.models.length > 0 && !customModel) {
          setCustomModel(first.models[0].id)
        }
      }
    }
  }, [mode, enabledProviders, customProvider, customModel])

  // 手动按需提取本地 Devin Token
  const handleFetchDevinToken = async () => {
    setSyncingToken(true)
    setSyncMsg(null)
    try {
      const res = await fetchLocalDevinTokenForFastContext()
      if (res.success && res.token) {
        setDevinToken(res.token)
        const acc = (res.account_label || '').trim()
        setDevinLocalAccount(acc)
        setSyncMsg({
          type: 'ok',
          text: acc ? t('settingsOps.fc.syncOkAccount', { acc: acc }) : t('settingsOps.fc.syncOkMasked', { masked: res.masked }),
        })
      } else {
        setSyncMsg({
          type: 'err',
          text: res.error || t('settingsOps.fc.syncNoToken'),
        })
      }
    } catch (e) {
      setSyncMsg({
        type: 'err',
        text: e instanceof Error ? e.message : String(e),
      })
    } finally {
      setSyncingToken(false)
      setTimeout(() => setSyncMsg(null), 5000)
    }
  }

  // 检查脏数据
  const isDirty = useMemo(() => {
    if (!data) return false
    const savedSource: DevinAuthSource =
      data.devin_auth_source ||
      (data.devin_token ? 'manual' : data.compute_pool_devin?.available ? 'compute_pool' : 'manual')
    return (
      mode !== data.mode ||
      customProvider !== (data.custom_provider || '') ||
      customModel !== (data.custom_model || '') ||
      devinAuthSource !== savedSource ||
      devinAccountId !== (data.devin_account_id || '') ||
      devinToken.trim() !== (data.devin_token || '') ||
      devinLocalAccount.trim() !== (data.devin_local_account || '') ||
      maxTurns !== (data.max_turns || 3)
    )
  }, [data, mode, customProvider, customModel, devinAuthSource, devinAccountId, devinToken, devinLocalAccount, maxTurns])

  const poolAccounts = useMemo(
    () => data?.compute_pool_devin?.accounts || [],
    [data?.compute_pool_devin?.accounts],
  )

  const poolAccountOptions = useMemo<TransportOption<string>[]>(() => {
    const primaryName =
      data?.compute_pool_devin?.primary_label || data?.compute_pool_devin?.primary_email || t('settingsOps.fc.primaryFallback')
    const opts: TransportOption<string>[] = [
      {
        value: '',
        label: t('settingsOps.fc.poolAutoLabel', { name: primaryName }),
        hint: poolAccounts.length > 1 ? t('settingsOps.fc.poolAutoHintMulti', { count: poolAccounts.length }) : t('settingsOps.fc.poolAutoHintSingle'),
      },
    ]
    for (const acc of poolAccounts) {
      const roleTag = acc.is_primary ? t('settingsOps.fc.rolePrimary') : t('settingsOps.fc.roleBackup')
      opts.push({
        value: acc.id,
        label: `${acc.name} · ${roleTag}`,
        hint: acc.email && acc.email !== acc.name ? acc.email : undefined,
      })
    }
    return opts
  }, [data?.compute_pool_devin, poolAccounts])

  const localDevinVersion =
    data?.detected_devin?.extensionVersion || data?.detected_devin?.ideVersion || ''

  // 保存配置
  const handleSave = async () => {
    setSaving(true)
    setSaveErr(null)
    setSaveSuccess(false)
    try {
      const res = await updateFastContextSettings({
        mode,
        custom_provider: customProvider.trim(),
        custom_model: customModel.trim(),
        devin_auth_source: devinAuthSource,
        devin_account_id: devinAccountId,
        devin_token: devinToken.trim(),
        devin_local_account: devinToken.trim() ? devinLocalAccount.trim() : '',
        max_turns: maxTurns,
      })
      setData(res)
      setMode(res.mode || 'session')
      setCustomProvider(res.custom_provider || '')
      setCustomModel(res.custom_model || '')
      setDevinAuthSource(
        res.devin_auth_source ||
          (res.devin_token ? 'manual' : res.compute_pool_devin?.available ? 'compute_pool' : 'manual'),
      )
      setDevinAccountId(res.devin_account_id || '')
      setDevinToken(res.devin_token || '')
      setDevinLocalAccount(res.devin_local_account || '')
      setMaxTurns(res.max_turns || 3)
      setSaveSuccess(true)
      setTimeout(() => setSaveSuccess(false), 3500)
    } catch (e) {
      setSaveErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <div className="voice-settings-loading">
        <Loader2 className="spinning" size={24} />
        <span>{t('settingsOps.fc.loading')}</span>
      </div>
    )
  }

  if (loadErr) {
    return (
      <div className="voice-settings-error">
        <AlertCircle size={20} />
        <div className="voice-settings-error-text">
          <strong>{t('settingsOps.fc.loadFailed')}</strong>
          <p>{loadErr}</p>
        </div>
        <button type="button" className="btn-secondary btn-sm" onClick={refreshConfig}>
          {t('settingsOps.common.retry')}
        </button>
      </div>
    )
  }

  return (
    <div className="voice-settings">
      {/* 极简 Hero 横幅 */}
      <header className="voice-settings-hero" style={{ padding: '16px 20px', marginBottom: 20 }}>
        <div
          className="voice-settings-hero-icon"
          style={{
            background: 'linear-gradient(135deg, rgba(59,130,246,0.15), rgba(99,102,241,0.18))',
            width: 42,
            height: 42,
            borderRadius: 10,
          }}
        >
          <Code2 size={20} color="#3b82f6" />
        </div>
        <div className="voice-settings-hero-text">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h2 style={{ fontSize: 17, fontWeight: 600 }}>{t('settingsOps.fc.title')}</h2>
            <span className="fc-badge-recommended" style={{ fontSize: 11 }}>
              {t('settingsOps.fc.subagentBadge')}
            </span>
          </div>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--text-secondary)' }}>
            {t('settingsOps.fc.desc')}
          </p>
        </div>
      </header>

      {/* ── 模块 1：检索推演引擎选择（垂直卡片组，视觉更工整） ── */}
      <section className="voice-settings-section">
        <div className="voice-settings-section-title">
          <Layers size={16} />
          <h3>{t('settingsOps.fc.engineSection')}</h3>
        </div>

        <div className="fc-modes-stack">
          {/* 选项 1：跟随当前会话模型（首位 · 默认） */}
          <div
            className={`fc-mode-item ${mode === 'session' ? 'active' : ''}`}
            onClick={() => setMode('session')}
          >
            <div className="fc-mode-header">
              <span className={`fc-custom-radio ${mode === 'session' ? 'checked' : ''}`}>
                <span className="fc-custom-radio-dot" />
              </span>
              <div className="fc-mode-info">
                <div className="fc-mode-title-row">
                  <span className="fc-mode-title">{t('settingsOps.fc.modeSessionTitle')}</span>
                  <span className="fc-badge-recommended">{t('settingsOps.fc.modeSessionBadge')}</span>
                </div>
                <p className="fc-mode-desc">
                  {t('settingsOps.fc.modeSessionDesc')}
                </p>
              </div>
            </div>
          </div>

          {/* 选项 2：指定独立模型服务商（次位 · 进阶自选） */}
          <div
            className={`fc-mode-item ${mode === 'custom' ? 'active' : ''}`}
            onClick={() => setMode('custom')}
          >
            <div className="fc-mode-header">
              <span className={`fc-custom-radio ${mode === 'custom' ? 'checked' : ''}`}>
                <span className="fc-custom-radio-dot" />
              </span>
              <div className="fc-mode-info">
                <div className="fc-mode-title-row">
                  <span className="fc-mode-title">{t('settingsOps.fc.modeCustomTitle')}</span>
                  <span className="fc-badge-custom">{t('settingsOps.fc.modeCustomBadge')}</span>
                </div>
                <p className="fc-mode-desc">
                  {t('settingsOps.fc.modeCustomDesc')}
                </p>
              </div>
            </div>

            {/* 自选模型展开配置 */}
            {mode === 'custom' && (
              <div className="fc-mode-subpanel" onClick={(e) => e.stopPropagation()}>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                    gap: 14,
                  }}
                >
                  {/* 服务商选择 */}
                  <div>
                    <label
                      style={{
                        display: 'block',
                        fontSize: 12.5,
                        fontWeight: 500,
                        marginBottom: 6,
                        color: 'var(--text-color)',
                      }}
                    >
                      {t('settingsOps.fc.providerLabel')}
                    </label>
                    <select
                      value={customProvider}
                      onChange={(e) => {
                        const nextP = e.target.value
                        setCustomProvider(nextP)
                        const pObj = providers.find((p) => p.id === nextP)
                        if (pObj && pObj.models.length > 0) {
                          setCustomModel(pObj.models[0].id)
                          setCustomModelManual(false)
                        }
                      }}
                      className="voice-input"
                      style={{ width: '100%', height: 36 }}
                    >
                      <option value="">{t('settingsOps.fc.selectProvider')}</option>
                      {enabledProviders.map((p) => (
                        <option key={p.id} value={p.id}>
                          {t('settingsOps.fc.providerModelCount', { name: p.name || p.id, count: p.models.length })}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* 模型选择 */}
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        marginBottom: 6,
                      }}
                    >
                      <label style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--text-color)' }}>
                        {t('settingsOps.fc.modelLabel')}
                      </label>
                      <button
                        type="button"
                        onClick={() => setCustomModelManual((prev) => !prev)}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: 'var(--accent-color, #3b82f6)',
                          fontSize: 11.5,
                          cursor: 'pointer',
                          padding: 0,
                        }}
                      >
                        {customModelManual ? t('settingsOps.fc.pickFromList') : t('settingsOps.fc.manualModelInput')}
                      </button>
                    </div>

                    {customModelManual || currentProviderModels.length === 0 ? (
                      <input
                        type="text"
                        value={customModel}
                        onChange={(e) => setCustomModel(e.target.value)}
                        placeholder={t('settingsOps.fc.modelPlaceholder')}
                        className="voice-input"
                        style={{ width: '100%', height: 36 }}
                      />
                    ) : (
                      <select
                        value={customModel}
                        onChange={(e) => setCustomModel(e.target.value)}
                        className="voice-input"
                        style={{ width: '100%', height: 36 }}
                      >
                        <option value="">{t('settingsOps.fc.selectModel')}</option>
                        {currentProviderModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name || m.id}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>

                {/* 选定状态指示 */}
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 12,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Cpu size={13} color="#818cf8" />
                  <span>{t('settingsOps.fc.activeLabel')}</span>
                  <code
                    style={{
                      background: 'var(--bg-card, rgba(255,255,255,0.06))',
                      padding: '2px 8px',
                      borderRadius: 4,
                      border: '1px solid var(--border-color)',
                      fontSize: 11.5,
                    }}
                  >
                    {customProvider ? `[${customProvider}] ` : ''}
                    {customModel || t('settingsOps.fc.noModelSelected')}
                  </code>
                </div>
              </div>
            )}
          </div>

          {/* 选项 3：Devin 官方子代理（末位 · 外部备选） */}
          <div
            className={`fc-mode-item ${mode === 'devin' ? 'active' : ''}`}
            onClick={() => setMode('devin')}
          >
            <div className="fc-mode-header">
              <span className={`fc-custom-radio ${mode === 'devin' ? 'checked' : ''}`}>
                <span className="fc-custom-radio-dot" />
              </span>
              <div className="fc-mode-info">
                <div className="fc-mode-title-row">
                  <span className="fc-mode-title">
                    <DevinLogoIcon size={16} />
                    <span>{t('settingsOps.fc.modeDevinTitle')}</span>
                  </span>
                  {data?.compute_pool_devin?.available ? (
                    <span className="fc-badge-recommended">{t('settingsOps.fc.modeDevinPoolBadge')}</span>
                  ) : (
                    <span className="fc-badge-backup">{t('settingsOps.fc.modeDevinExpBadge')}</span>
                  )}
                </div>
                <p className="fc-mode-desc">
                  {t('settingsOps.fc.modeDevinDesc')}
                </p>
              </div>
            </div>

            {/* Devin 凭据展开配置 */}
            {mode === 'devin' && (
              <div className="fc-mode-subpanel" onClick={(e) => e.stopPropagation()}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--text-color)' }}>
                    {t('settingsOps.fc.authSourceLabel')}
                  </span>
                  <div className="fc-segmented-control">
                    <button
                      type="button"
                      className={`fc-segment-item ${devinAuthSource === 'compute_pool' ? 'active' : ''}`}
                      onClick={() => setDevinAuthSource('compute_pool')}
                    >
                      <span>{t('settingsOps.fc.authPool')}</span>
                      {data?.compute_pool_devin?.available && (
                        <span className="fc-segment-badge">
                          {data.compute_pool_devin.account_count}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className={`fc-segment-item ${devinAuthSource === 'manual' ? 'active' : ''}`}
                      onClick={() => setDevinAuthSource('manual')}
                    >
                      <span>{t('settingsOps.fc.authManual')}</span>
                    </button>
                  </div>
                </div>

                {devinAuthSource === 'compute_pool' ? (
                  data?.compute_pool_devin?.available ? (
                    <div>
                      <label
                        style={{
                          display: 'block',
                          fontSize: 12.5,
                          fontWeight: 500,
                          marginBottom: 6,
                          color: 'var(--text-color)',
                        }}
                      >
                        {t('settingsOps.fc.poolAccountLabel')}
                      </label>
                      <TransportDropdown
                        value={devinAccountId}
                        options={poolAccountOptions}
                        onChange={setDevinAccountId}
                        ariaLabel={t('settingsOps.fc.poolAccountAria')}
                        fullWidth
                      />
                    </div>
                  ) : (
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                      {t('settingsOps.fc.poolEmptyHint')}
                    </span>
                  )
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 10,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {data?.detected_devin?.installed ? (
                          <span className="search-card-detected-pill" title={data.detected_devin.path}>
                            <ShieldCheck size={13} />
                            {t('settingsOps.fc.localDevinLabel')}{localDevinVersion ? ` v${localDevinVersion}` : ''}
                            {devinLocalAccount ? ` · ${devinLocalAccount}` : ''}
                          </span>
                        ) : devinLocalAccount ? (
                          <span className="search-card-detected-pill">
                            <ShieldCheck size={13} />
                            {devinLocalAccount}
                          </span>
                        ) : (
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {t('settingsOps.fc.localDevinMissing')}
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        className="search-sync-token-btn"
                        onClick={handleFetchDevinToken}
                        disabled={syncingToken}
                      >
                        <RefreshCw size={12} className={syncingToken ? 'spin' : ''} />
                        <span>{syncingToken ? t('settingsOps.search.syncing') : t('settingsOps.search.syncBtn')}</span>
                      </button>
                    </div>

                    {syncMsg && (
                      <div className={`search-sync-msg ${syncMsg.type}`}>
                        {syncMsg.type === 'ok' ? <CheckCircle2 size={13} /> : <AlertCircle size={13} />}
                        <span>{syncMsg.text}</span>
                      </div>
                    )}

                    <div className="fc-token-input-row">
                      <input
                        type={showToken ? 'text' : 'password'}
                        className="voice-input search-key-input"
                        value={devinToken}
                        onChange={(e) => {
                          setDevinToken(e.target.value)
                          setDevinLocalAccount('')
                        }}
                        placeholder="devin-session-token$xxxxxxxxxxxxxxxxxxxx"
                        autoComplete="off"
                        spellCheck={false}
                        style={{ flex: 1, height: 36 }}
                      />
                      <button
                        type="button"
                        className="toolbar-action-btn"
                        onClick={() => setShowToken((prev) => !prev)}
                        title={showToken ? t('settingsOps.common.hide') : t('settingsOps.common.show')}
                        style={{ flexShrink: 0, height: 36, width: 36 }}
                      >
                        {showToken ? <Eye size={14} /> : <EyeOff size={14} />}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ── 模块 2：多轮推演上限偏好 ── */}
      <section className="voice-settings-section" style={{ marginTop: 22 }}>
        <div className="voice-settings-section-title">
          <Sliders size={16} />
          <h3>{t('settingsOps.fc.turnsSection')}</h3>
        </div>

        <div className="fc-card" style={{ padding: '14px 18px' }}>
          <div className="fc-turns-row">
            <span className="fc-turns-label">{t('settingsOps.fc.turnsLabel')}</span>
            <div className="fc-segmented-control">
              {[1, 2, 3, 4, 5].map((turns) => (
                <button
                  key={turns}
                  type="button"
                  className={`fc-segment-item ${maxTurns === turns ? 'active' : ''}`}
                  onClick={() => setMaxTurns(turns)}
                >
                  <span>{t('settingsOps.fc.turnSingle', { turns: turns })}</span>
                  {turns === 3 && <span className="fc-segment-badge">{t('settingsOps.fc.recBadge')}</span>}
                </button>
              ))}
            </div>
          </div>
          <p className="fc-turns-hint" style={{ marginTop: 2 }}>
            {t('settingsOps.fc.turnsHint')}
          </p>
        </div>
      </section>

      {/* ── 底部保存栏（稳重内联布局：保存后按钮直接置灰不可点，右侧常显说明） ── */}
      <div className="fc-save-bar">
        <button
          type="button"
          className="fc-save-btn"
          onClick={handleSave}
          disabled={saving || !isDirty}
        >
          {saving ? (
            <>
              <Loader2 size={14} className="spinning" />
              <span>{t('settingsOps.common.savingEllipsis')}</span>
            </>
          ) : (
            <span>{t('settingsOps.common.saveConfig')}</span>
          )}
        </button>

        {/* 状态与提示（水平居右并列，文字稳重提示） */}
        <div className="fc-save-hint-wrap">
          {isDirty && !saving && !saveSuccess && (
            <span className="fc-save-dirty-hint">
              <span className="fc-dirty-dot" />
              <span>{t('settingsOps.fc.dirtyHint')}</span>
            </span>
          )}
          {saveSuccess && (
            <span className="fc-save-success-hint">
              <CheckCircle2 size={14} />
              <span>{t('settingsOps.fc.saveSuccess')}</span>
            </span>
          )}
          {saveErr && (
            <span className="fc-save-error-hint">
              <AlertCircle size={14} />
              <span>{t('settingsOps.common.saveFailedDetail', { err: saveErr })}</span>
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
