/**
 * VoiceStreamSettingsPane：流式语音输入设置（设置 → 辅助功能 → 「流式语音」子标签）。
 *
 * 视觉结构统一对齐 TTSPane v2：1 行顶栏 + 2 张主卡 + 1 个折叠进阶抽屉。
 * 每次修改立即 PUT，保存后广播 'voice-config-updated' 让输入框麦克风即时生效。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  AudioWaveform,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Loader2,
  SlidersHorizontal,
} from 'lucide-react'

import { listProviders, type ProviderView } from '../api/providers'
import {
  fetchVoiceStreamConfig,
  fetchVoiceStreamRules,
  startLocalModelDownload,
  updateVoiceStreamConfig,
  updateVoiceStreamRules,
  type VoiceStreamConfigResponse,
} from './types'
import { useI18n, t as tGlobal } from '../i18n'

const MODEL_OPTIONS: Array<{ value: string; label: string; note: string }> = [
  {
    value: 'paraformer-realtime-v2',
    get label() { return tGlobal('settingsOps.vstream.model.paraformerLabel') },
    get note() { return tGlobal('settingsOps.vstream.model.paraformerNote') },
  },
  {
    value: 'fun-asr-realtime',
    label: 'Fun-ASR',
    get note() { return tGlobal('settingsOps.vstream.model.funAsrNote') },
  },
  {
    value: 'qwen-audio-3.1-asr-flash-streaming',
    label: 'Qwen-Audio Flash',
    get note() { return tGlobal('settingsOps.vstream.model.qwenNote') },
  },
]

const ENGINE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'local', get label() { return tGlobal('settingsOps.vstream.engine.local') } },
  { value: 'dashscope', get label() { return tGlobal('settingsOps.vstream.engine.dashscope') } },
]

const LANGUAGE_OPTIONS: Array<{ label: string; hints: string[]; desc: string }> = [
  { get label() { return tGlobal('settingsOps.vstream.lang.autoLabel') }, hints: [], get desc() { return tGlobal('settingsOps.vstream.lang.autoDesc') } },
  { get label() { return tGlobal('settingsOps.vstream.lang.zhLabel') }, hints: ['zh'], get desc() { return tGlobal('settingsOps.vstream.lang.zhDesc') } },
  { get label() { return tGlobal('settingsOps.vstream.lang.enLabel') }, hints: ['en'], get desc() { return tGlobal('settingsOps.vstream.lang.enDesc') } },
]

export default function VoiceStreamSettingsPane() {
  const { t: tr } = useI18n()
  const [status, setStatus] = useState<VoiceStreamConfigResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [providers, setProviders] = useState<ProviderView[]>([])
  const [modelDraft, setModelDraft] = useState<string | null>(null)
  const [dlReqErr, setDlReqErr] = useState<string | null>(null)
  const [rulesOpen, setRulesOpen] = useState(false)

  // 模型下载进度轮询：downloading 时每 1.5s 拉 config；done 瞬间广播事件
  const dlPhase = status?.local.download?.phase ?? 'idle'
  const dlPhaseRef = useRef(dlPhase)
  useEffect(() => {
    if (dlPhaseRef.current !== 'done' && dlPhase === 'done') {
      window.dispatchEvent(new CustomEvent('voice-config-updated'))
    }
    dlPhaseRef.current = dlPhase
    if (dlPhase !== 'downloading') return
    const t = setInterval(async () => {
      const data = await fetchVoiceStreamConfig()
      if (data) setStatus(data)
    }, 1500)
    return () => clearInterval(t)
  }, [dlPhase])

  const handleDownloadModel = useCallback(async () => {
    setDlReqErr(null)
    try {
      const r = await startLocalModelDownload()
      setStatus(r.stream_status)
    } catch (e) {
      setDlReqErr(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    listProviders()
      .then((res) => {
        if (!cancelled) setProviders(res.providers.filter((p) => p.enabled))
      })
      .catch(() => {
        /* 后端未起：纠错选择器退化为只有当前 provider 可见 */
      })
    return () => {
      cancelled = true
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    setLoadErr(null)
    const data = await fetchVoiceStreamConfig()
    if (data) {
      setStatus(data)
    } else {
      setLoadErr(tr('settingsOps.vstream.backendOffline'))
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const apply = useCallback(
    async (patch: Parameters<typeof updateVoiceStreamConfig>[0]) => {
      setSaving(true)
      setSaveErr(null)
      try {
        const result = await updateVoiceStreamConfig(patch)
        setStatus(result.stream_status)
        window.dispatchEvent(new CustomEvent('voice-config-updated'))
      } catch (e) {
        setSaveErr(e instanceof Error ? e.message : String(e))
      } finally {
        setSaving(false)
      }
    },
    [],
  )

  if (loading) {
    return (
      <div className="tts-v2-state">
        <Loader2 size={16} className="spin" /> {tr('settingsOps.vstream.loading')}
      </div>
    )
  }

  if (loadErr || !status) {
    return (
      <div className="tts-v2-state is-err">
        <AlertCircle size={16} /> {loadErr ?? tr('settingsOps.common.unknownError')}
        <button type="button" className="tts-v2-btn" onClick={refresh}>
          {tr('settingsOps.common.retry')}
        </button>
      </div>
    )
  }

  const enabled = status.enabled
  const currentLang =
    LANGUAGE_OPTIONS.find((o) => JSON.stringify(o.hints) === JSON.stringify(status.language_hints ?? [])) ||
    LANGUAGE_OPTIONS[0]
  const currentDashModel = MODEL_OPTIONS.find((m) => m.value === status.model) || MODEL_OPTIONS[0]

  return (
    <div className="tts-v2">
      {/* ── 紧凑顶栏：标题 + 状态胶囊 + 总开关 ── */}
      <header className="tts-v2-head">
        <div className="tts-v2-head-left">
          <span className="tts-v2-head-icon">
            <AudioWaveform size={17} />
          </span>
          <div>
            <h2>{tr('settingsOps.vstream.title')}</h2>
            <p>{tr('settingsOps.vstream.desc')}</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          {saving ? (
            <span className="tts-v2-sync-pill">
              <Loader2 size={12} className="spin" /> {tr('settingsOps.common.saving')}
            </span>
          ) : saveErr ? (
            <span className="tts-v2-sync-pill is-err" title={saveErr}>
              <AlertCircle size={12} /> {tr('settingsOps.common.saveFailed')}
            </span>
          ) : enabled && status.available ? (
            <span className="tts-v2-sync-pill">
              <CheckCircle2 size={12} /> {tr('settingsOps.vstream.ready')}
            </span>
          ) : (
            <span className="tts-v2-sync-pill">
              <CheckCircle2 size={12} /> {tr('settingsOps.common.synced')}
            </span>
          )}
          <label className="tts-v2-switch" title={enabled ? tr('settingsOps.vstream.switchOffTitle') : tr('settingsOps.vstream.switchOnTitle')}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => void apply({ enabled: e.target.checked })}
            />
            <span className="tts-v2-switch-track" />
            <span className="tts-v2-switch-text">{enabled ? tr('settingsOps.common.enabled') : tr('settingsOps.common.disabled')}</span>
          </label>
        </div>
      </header>

      {!enabled ? (
        <div className="tts-v2-muted-note">
          {tr('settingsOps.vstream.disabledNote')}
        </div>
      ) : (
        <>
          {/* ── 卡片 1：识别引擎与语种 ── */}
          <section className="tts-v2-card">
            <div className="tts-v2-engine-bar">
              <span className="tts-v2-card-title">{tr('settingsOps.vstream.engineTitle')}</span>
              <div className="tts-v2-provider-tabs" role="tablist" aria-label={tr('settingsOps.vstream.engineAria')}>
                {ENGINE_OPTIONS.map((e) => (
                  <button
                    key={e.value}
                    type="button"
                    role="tab"
                    aria-selected={status.provider === e.value}
                    className={`tts-v2-provider-tab ${status.provider === e.value ? 'is-active' : ''}`}
                    onClick={() => void apply({ provider_id: e.value })}
                  >
                    {e.label}
                  </button>
                ))}
              </div>
            </div>

            {status.provider === 'local' ? (
              <div className="tts-v2-status-bar">
                {status.local.ready ? (
                  <span className="tts-v2-status-ok">
                    <CheckCircle2 size={14} /> {tr('settingsOps.vstream.localReady', { model: status.local.model })}
                  </span>
                ) : (
                  <>
                    <div className="tts-v2-status-line">
                      <span className="tts-v2-status-warn">
                        <AlertCircle size={14} />
                        {tr('settingsOps.vstream.localMissing')}
                      </span>
                      {status.local.download?.phase !== 'downloading' && (
                        <button
                          type="button"
                          className="tts-v2-btn tts-v2-try-btn is-primary"
                          onClick={() => void handleDownloadModel()}
                        >
                          <Download size={13} />
                          {status.local.download?.phase === 'error' ? tr('settingsOps.stt.retryDownload') : tr('settingsOps.stt.downloadModel')}
                        </button>
                      )}
                    </div>

                    {status.local.download?.phase === 'downloading' && (() => {
                      const dl = status.local.download!
                      const mb = (n: number) => `${(n / 1048576).toFixed(1)}MB`
                      return (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                            <Loader2 size={13} className="spin" />
                            正在下载 {dl.label}（{dl.files_done}/{dl.files_total}）
                            {dl.percent >= 0 ? ` · ${dl.percent}%` : ''}
                            {dl.total > 0 ? ` · ${mb(dl.downloaded)}/${mb(dl.total)}` : ''}
                          </span>
                          {dl.percent >= 0 && (
                            <div className="tts-v2-progress-track">
                              <div className="tts-v2-progress-fill" style={{ width: `${dl.percent}%` }} />
                            </div>
                          )}
                        </div>
                      )
                    })()}

                    {status.local.download?.phase === 'error' && (
                      <span className="tts-v2-err-pill" style={{ cursor: 'default' }}>
                        <AlertCircle size={13} /> {tr('settingsOps.stt.downloadFailed', { err: status.local.download.error })}
                      </span>
                    )}

                    {dlReqErr && (
                      <span className="tts-v2-err-pill" style={{ cursor: 'default' }}>
                        <AlertCircle size={13} /> {dlReqErr}
                      </span>
                    )}
                  </>
                )}
              </div>
            ) : (
              <div className="tts-v2-form">
                <div className="tts-v2-row-between">
                  <span className="tts-v2-sub-title">{tr('settingsOps.vstream.dashModelTitle')}</span>
                  <div className="tts-v2-seg" role="radiogroup" aria-label={tr('settingsOps.vstream.dashModelAria')}>
                    {MODEL_OPTIONS.map((m) => (
                      <button
                        key={m.value}
                        type="button"
                        role="radio"
                        aria-checked={status.model === m.value}
                        className={`tts-v2-seg-btn ${status.model === m.value ? 'is-active' : ''}`}
                        onClick={() => void apply({ model: m.value })}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>
                <p className="tts-v2-mode-desc">
                  {tr('settingsOps.vstream.dashModelDesc', { note: currentDashModel.note })}
                </p>
              </div>
            )}

            <div className="tts-v2-card-divider" />

            <div className="tts-v2-row-between">
              <div>
                <div className="tts-v2-sub-title">{tr('settingsOps.vstream.defaultLangTitle')}</div>
                <div className="tts-v2-sub-desc">{currentLang.desc}</div>
              </div>
              <div className="tts-v2-seg" role="radiogroup" aria-label={tr('settingsOps.vstream.defaultLangAria')}>
                {LANGUAGE_OPTIONS.map((o) => {
                  const active = JSON.stringify(o.hints) === JSON.stringify(status.language_hints ?? [])
                  return (
                    <button
                      key={o.label}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`tts-v2-seg-btn ${active ? 'is-active' : ''}`}
                      onClick={() => void apply({ language_hints: o.hints })}
                    >
                      {o.label}
                    </button>
                  )
                })}
              </div>
            </div>

            {!status.available && (
              <div className="tts-v2-warn-pill">
                <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  {tr('settingsOps.vstream.unavailableWarn', { reason: status.reason })}
                </span>
              </div>
            )}
          </section>

          {/* ── 卡片 2：LLM 纠错润色 ── */}
          <section className="tts-v2-card">
            <div className="tts-v2-row-between">
              <div>
                <div className="tts-v2-card-title">{tr('settingsOps.vstream.polishTitle')}</div>
                <div className="tts-v2-sub-desc">
                  {tr('settingsOps.vstream.polishDesc')}
                </div>
              </div>
              <label className="tts-v2-switch">
                <input
                  type="checkbox"
                  checked={status.polish.enabled}
                  onChange={(e) => void apply({ polish_enabled: e.target.checked })}
                />
                <span className="tts-v2-switch-track" />
                <span className="tts-v2-switch-text">{status.polish.enabled ? tr('settingsOps.vstream.polishOn') : tr('settingsOps.vstream.polishOff')}</span>
              </label>
            </div>

            {status.polish.enabled && (
              <div className="tts-v2-form">
                <PolishModelRow
                  status={status}
                  providers={providers}
                  modelDraft={modelDraft}
                  setModelDraft={setModelDraft}
                  apply={apply}
                />
              </div>
            )}
          </section>

          {/* ── 折叠进阶抽屉：成稿替换规则 ── */}
          {status.polish.enabled && (
            <section className="tts-v2-card tts-v2-card--accordion">
              <button
                type="button"
                className="tts-v2-acc-head"
                onClick={() => setRulesOpen((v) => !v)}
                aria-expanded={rulesOpen}
              >
                <span className="tts-v2-acc-title">
                  <SlidersHorizontal size={14} />
                  <span>{tr('settingsOps.vstream.rulesAccTitle')}</span>
                </span>
                {rulesOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
              </button>

              {rulesOpen && (
                <div className="tts-v2-acc-body">
                  <RulesEditor />
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}

function PolishModelRow({
  status,
  providers,
  modelDraft,
  setModelDraft,
  apply,
}: {
  status: VoiceStreamConfigResponse
  providers: ProviderView[]
  modelDraft: string | null
  setModelDraft: (v: string | null) => void
  apply: (patch: Parameters<typeof updateVoiceStreamConfig>[0]) => Promise<void>
}) {
  const { t: tr } = useI18n()
  const curProvider = providers.find((p) => p.id === status.polish.provider_id)
  const curHasModels = (curProvider?.models?.length ?? 0) > 0
  const anyModels = providers.some((p) => (p.models?.length ?? 0) > 0)
  const value = `${status.polish.provider_id}::${status.polish.model}`

  const onPolishChange = (raw: string) => {
    const idx = raw.indexOf('::')
    if (idx < 0) return
    const pid = raw.slice(0, idx)
    const model = raw.slice(idx + 2)
    if (model) {
      void apply({ polish_provider_id: pid, polish_model: model })
    } else {
      void apply({ polish_provider_id: pid })
    }
  }

  const manualInput = (
    <input
      type="text"
      className="tts-v2-input"
      value={modelDraft ?? status.polish.model}
      placeholder={tr('settingsOps.vstream.polishModelPlaceholder')}
      onChange={(e) => setModelDraft(e.target.value)}
      onBlur={() => {
        const v = (modelDraft ?? '').trim()
        if (v && v !== status.polish.model) void apply({ polish_model: v })
        else setModelDraft(null)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
      }}
    />
  )

  return (
    <>
      {!anyModels && !curHasModels ? (
        <div className="tts-v2-grid-2">
          <div className="tts-v2-field">
            <span className="tts-v2-field-label">{tr('settingsOps.vstream.polishProviderLabel')}</span>
            <select
              className="tts-v2-select"
              value={status.polish.provider_id}
              onChange={(e) => void apply({ polish_provider_id: e.target.value })}
            >
              {providers.some((p) => p.id === status.polish.provider_id) ? null : (
                <option value={status.polish.provider_id}>{tr('settingsOps.vstream.polishCurrent', { id: status.polish.provider_id })}</option>
              )}
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.has_api_key ? '' : tr('settingsOps.tts.openai.noKeySuffix')}
                </option>
              ))}
            </select>
          </div>
          <div className="tts-v2-field">
            <span className="tts-v2-field-label">{tr('settingsOps.vstream.polishModelLabel')}</span>
            {manualInput}
          </div>
        </div>
      ) : (
        <div className={curProvider && !curHasModels ? 'tts-v2-grid-2' : ''}>
          <div className="tts-v2-field">
            <span className="tts-v2-field-label">{tr('settingsOps.vstream.polishModelLabel')}</span>
            <select
              className="tts-v2-select"
              value={value}
              onChange={(e) => onPolishChange(e.target.value)}
            >
              {providers.some(
                (p) =>
                  p.id === status.polish.provider_id &&
                  (p.models ?? []).some((m) => m.id === status.polish.model),
              ) ? null : (
                <option value={value}>
                  {tr('settingsOps.vstream.polishCurrentPair', { provider: status.polish.provider_id, model: status.polish.model })}
                </option>
              )}
              {providers.map((p) =>
                (p.models?.length ?? 0) > 0 ? (
                  <optgroup key={p.id} label={`${p.name}${p.has_api_key ? '' : tr('settingsOps.tts.openai.noKeySuffix')}`}>
                    {p.models!.map((m) => (
                      <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                        {m.name || m.id}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  <option key={p.id} value={`${p.id}::`}>
                    {tr('settingsOps.vstream.polishNoModelsManual', { name: p.name })}
                  </option>
                ),
              )}
            </select>
          </div>
          {curProvider && !curHasModels && (
            <div className="tts-v2-field">
              <span className="tts-v2-field-label">{tr('settingsOps.vstream.polishManualModelLabel')}</span>
              {manualInput}
            </div>
          )}
        </div>
      )}

      {curProvider && !curProvider.has_api_key && (
        <div className="tts-v2-warn-pill">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{tr('settingsOps.vstream.polishWarnNoKey', { name: curProvider.name })}</span>
        </div>
      )}
      {providers.length > 0 && !curProvider && (
        <div className="tts-v2-warn-pill">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{tr('settingsOps.vstream.polishWarnDisabled', { id: status.polish.provider_id })}</span>
        </div>
      )}
      {!status.polish.has_api_key && !providers.length && (
        <div className="tts-v2-warn-pill">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{tr('settingsOps.vstream.polishWarnLocalOnly', { id: status.polish.provider_id })}</span>
        </div>
      )}
    </>
  )
}

/**
 * RulesEditor：成稿替换规则编辑器（每行一条「模式 = 替换文本」，支持正则与 $1 捕获组）。
 */
function RulesEditor() {
  const { t: tr } = useI18n()
  const [content, setContent] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedMsg, setSavedMsg] = useState('')
  const [err, setErr] = useState('')
  const loadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    loadTimerRef.current = setTimeout(() => {
      fetchVoiceStreamRules()
        .then((c) => setContent(c))
        .catch(() => setContent(tr('settingsOps.vstream.rulesLoadFailed')))
    }, 120)
    return () => {
      if (loadTimerRef.current) clearTimeout(loadTimerRef.current)
    }
  }, [])

  const save = async () => {
    if (content === null) return
    setSaving(true)
    setErr('')
    try {
      const n = await updateVoiceStreamRules(content)
      setSavedMsg(tr('settingsOps.vstream.rulesSaved', { count: n }))
      setDirty(false)
      setTimeout(() => setSavedMsg(''), 3000)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  if (content === null) {
    return <span className="tts-v2-field-hint">{tr('settingsOps.vstream.rulesLoading')}</span>
  }

  return (
    <div className="tts-v2-form">
      <span className="tts-v2-field-hint">
        {tr('settingsOps.vstream.rulesHintLead')} <code>$1</code> {tr('settingsOps.vstream.rulesHintMid')} <code>{tr('settingsOps.vstream.rulesHintExample')}</code>）。
      </span>
      <textarea
        className="tts-v2-textarea"
        value={content}
        onChange={(e) => {
          setContent(e.target.value)
          setDirty(true)
        }}
        spellCheck={false}
        rows={6}
      />
      <div className="tts-v2-row-between">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <button
            type="button"
            className="tts-v2-btn tts-v2-try-btn is-primary"
            disabled={!dirty || saving}
            onClick={() => void save()}
          >
            {saving ? tr('settingsOps.common.savingEllipsis') : tr('settingsOps.vstream.saveRulesBtn')}
          </button>
          {savedMsg && (
            <span className="tts-v2-status-ok" style={{ fontSize: 12 }}>
              <CheckCircle2 size={13} /> {savedMsg}
            </span>
          )}
          {err && (
            <span className="tts-v2-sync-pill is-err">
              <AlertCircle size={13} /> {err}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}
