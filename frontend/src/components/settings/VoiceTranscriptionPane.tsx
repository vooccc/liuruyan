/**
 * 设置 → 辅助功能 → 语音转写 子标签（v2 极简卡片布局，对齐 TTSPane / VoiceStreamSettingsPane）。
 *
 * 1 行顶栏（总开关 + 状态胶囊）+ 2 张主卡（转写引擎 & 内联测试 / 转写偏好），
 * 低频高级参数收入卡片内「更多参数 ▾」折叠区。
 */
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileAudio,
  Loader2,
  PlayCircle,
  Upload,
} from 'lucide-react'

import {
  getVoiceTranscriptionConfig,
  startTranscriptionModelDownload,
  transcribeAudioFile,
  updateVoiceTranscriptionConfig,
  type VoiceTranscriptionConfigResponse,
  type VoiceTranscriptionConfigUpdate,
  type VoiceTranscriptionResponseFormat,
  type VoiceTranscriptionResult,
} from '../../api/voiceTranscription'
import { useI18n, t as tGlobal } from '../../i18n'

const LANGUAGE_CHOICES = [
  { value: '', get label() { return tGlobal('settingsOps.stt.lang.auto') } },
  { value: 'zh', get label() { return tGlobal('settingsOps.stt.lang.zh') } },
  { value: 'en', get label() { return tGlobal('settingsOps.stt.lang.en') } },
  { value: 'ja', get label() { return tGlobal('settingsOps.stt.lang.ja') } },
  { value: 'yue', get label() { return tGlobal('settingsOps.stt.lang.yue') } },
  { value: 'ko', get label() { return tGlobal('settingsOps.stt.lang.ko') } },
]

function formatTime(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec)) return ''
  const m = Math.floor(sec / 60)
  const s = (sec % 60).toFixed(1).padStart(4, '0')
  return `${String(m).padStart(2, '0')}:${s}`
}

export default function VoiceTranscriptionPane() {
  const { t } = useI18n()
  const [data, setData] = useState<VoiceTranscriptionConfigResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)

  const [baseUrlDraft, setBaseUrlDraft] = useState<string | null>(null)
  const [apiKeyDraft, setApiKeyDraft] = useState<string | null>(null)
  const [showApiKey, setShowApiKey] = useState(false)
  const [modelDraft, setModelDraft] = useState<string | null>(null)
  const [promptDraft, setPromptDraft] = useState<string | null>(null)
  const [localDirDraft, setLocalDirDraft] = useState<string | null>(null)
  const [dlReqErr, setDlReqErr] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)

  // 测试转写区状态
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [testFile, setTestFile] = useState<File | null>(null)
  const [testTimestamps, setTestTimestamps] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testErr, setTestErr] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<VoiceTranscriptionResult | null>(null)
  const [testElapsedMs, setTestElapsedMs] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const res = await getVoiceTranscriptionConfig()
      setData(res)
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const dlPhase = data?.local.download?.phase ?? 'idle'
  useEffect(() => {
    if (dlPhase !== 'downloading') return
    const timer = setInterval(async () => {
      try {
        const res = await getVoiceTranscriptionConfig()
        setData(res)
      } catch {
        /* ignore */
      }
    }, 1500)
    return () => clearInterval(timer)
  }, [dlPhase])

  const apply = useCallback(async (patch: VoiceTranscriptionConfigUpdate) => {
    setSaving(true)
    setSaveErr(null)
    try {
      const res = await updateVoiceTranscriptionConfig(patch)
      setData(res)
    } catch (e) {
      setSaveErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [])

  const handleDownloadModel = useCallback(async () => {
    setDlReqErr(null)
    try {
      const res = await startTranscriptionModelDownload()
      setData(res)
    } catch (e) {
      setDlReqErr(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const handleRunTest = useCallback(async () => {
    if (!testFile) return
    setTesting(true)
    setTestErr(null)
    setTestResult(null)
    setTestElapsedMs(null)
    const t0 = performance.now()
    try {
      const override: Partial<VoiceTranscriptionConfigUpdate> = {}
      if (baseUrlDraft !== null) override.base_url = baseUrlDraft.trim()
      if (apiKeyDraft !== null) override.api_key = apiKeyDraft.trim()
      if (modelDraft !== null) override.model = modelDraft.trim()
      if (promptDraft !== null) override.prompt = promptDraft.trim()
      if (localDirDraft !== null) override.local_model_dir = localDirDraft.trim()

      const res = await transcribeAudioFile(testFile, {
        includeTimestamps: testTimestamps,
        test: true,
        override: Object.keys(override).length > 0 ? override : undefined,
      })
      setTestResult(res)
      setTestElapsedMs(Math.round(performance.now() - t0))
    } catch (e) {
      setTestErr(e instanceof Error ? e.message : String(e))
    } finally {
      setTesting(false)
    }
  }, [testFile, testTimestamps, baseUrlDraft, apiKeyDraft, modelDraft, promptDraft, localDirDraft])

  const handleCopyResult = useCallback(async () => {
    if (!testResult?.text) return
    try {
      await navigator.clipboard.writeText(testResult.text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* ignore */
    }
  }, [testResult])

  const selectedProvider = useMemo(() => {
    if (!data) return undefined
    return data.eligible_providers.find((p) => p.id === data.config.provider_id)
  }, [data])

  const modelSuggestions = useMemo(() => {
    if (!data) return []
    const pid = data.config.provider_id
    const rec = (pid && data.recommended_models[pid]) || data.recommended_models._default || []
    const fromProvider = (selectedProvider?.models ?? []).map((m) => m.id)
    const merged = Array.from(new Set([...rec, ...fromProvider]))
    return merged.map((id) => ({ value: id, label: id }))
  }, [data, selectedProvider])

  if (loading) {
    return (
      <div className="tts-v2-state">
        <Loader2 size={16} className="spin" /> {t('settingsOps.stt.loading')}
      </div>
    )
  }

  if (loadErr || !data) {
    return (
      <div className="tts-v2-state is-err">
        <AlertCircle size={16} /> {t('settingsOps.common.loadFailedDetail', { err: loadErr ?? t('settingsOps.common.unknownError') })}
        <button type="button" className="tts-v2-btn" onClick={refresh}>
          {t('settingsOps.common.retry')}
        </button>
      </div>
    )
  }

  const { config, local, capabilities, env_fallback } = data

  return (
    <div className="tts-v2">
      {/* ── 紧凑顶栏：标题 + 状态胶囊 + 总开关 ── */}
      <header className="tts-v2-head">
        <div className="tts-v2-head-left">
          <span className="tts-v2-head-icon">
            <FileAudio size={17} />
          </span>
          <div>
            <h2>{t('settingsOps.stt.title')}</h2>
            <p>{t('settingsOps.stt.desc')}</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          {saving ? (
            <span className="tts-v2-sync-pill">
              <Loader2 size={12} className="spin" /> {t('settingsOps.common.saving')}
            </span>
          ) : saveErr ? (
            <span className="tts-v2-sync-pill is-err" title={saveErr}>
              <AlertCircle size={12} /> {t('settingsOps.common.saveFailed')}
            </span>
          ) : !data.available ? (
            <span className="tts-v2-sync-pill" style={{ color: '#d97706' }} title={data.reason}>
              <AlertCircle size={12} /> {t('settingsOps.stt.notReady')}
            </span>
          ) : (
            <span className="tts-v2-sync-pill">
              <CheckCircle2 size={12} /> {t('settingsOps.common.synced')}
            </span>
          )}
          <label className="tts-v2-switch" title={config.enabled ? t('settingsOps.stt.switchOffTitle') : t('settingsOps.stt.switchOnTitle')}>
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={(e) => void apply({ enabled: e.target.checked })}
            />
            <span className="tts-v2-switch-track" />
            <span className="tts-v2-switch-text">{config.enabled ? t('settingsOps.common.enabled') : t('settingsOps.common.disabled')}</span>
          </label>
        </div>
      </header>

      {/* ── 卡片 1：转写引擎 + 内联在线测试 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-engine-bar">
          <span className="tts-v2-card-title">{t('settingsOps.stt.engineTitle')}</span>
          <div className="tts-v2-provider-tabs" role="tablist" aria-label={t('settingsOps.stt.engineTitle')}>
            <button
              type="button"
              role="tab"
              aria-selected={config.provider_type === 'local_sensevoice'}
              className={`tts-v2-provider-tab ${config.provider_type === 'local_sensevoice' ? 'is-active' : ''}`}
              onClick={() => {
                setMoreOpen(false)
                void apply({ provider_type: 'local_sensevoice' })
              }}
            >
              {t('settingsOps.stt.tabLocal')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={config.provider_type === 'openai_compat'}
              className={`tts-v2-provider-tab ${config.provider_type === 'openai_compat' ? 'is-active' : ''}`}
              onClick={() => {
                setMoreOpen(false)
                void apply({ provider_type: 'openai_compat' })
              }}
            >
              {t('settingsOps.stt.tabOpenAI')}
            </button>
          </div>
        </div>

        <div className="tts-v2-provider-body">
          {config.provider_type === 'local_sensevoice' ? (
            <div className="tts-v2-form">
              <div className="tts-v2-status-bar">
                {local.ready ? (
                  <span className="tts-v2-status-ok">
                    <CheckCircle2 size={14} />
                    {t('settingsOps.stt.localReady', { dir: local.dir, vad: local.vad_ready ? t('settingsOps.stt.vadReady') : t('settingsOps.stt.vadFixed') })}
                  </span>
                ) : (
                  <>
                    <div className="tts-v2-status-line">
                      <span className="tts-v2-status-warn">
                        <AlertCircle size={14} /> {t('settingsOps.stt.localMissing')}
                      </span>
                      {local.download?.phase !== 'downloading' && (
                        <button
                          type="button"
                          className="tts-v2-btn tts-v2-try-btn is-primary"
                          onClick={() => void handleDownloadModel()}
                        >
                          <Download size={13} />
                          {local.download?.phase === 'error' ? t('settingsOps.stt.retryDownload') : t('settingsOps.stt.downloadModel')}
                        </button>
                      )}
                    </div>
                    {local.download?.phase === 'downloading' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                          <Loader2 size={13} className="spin" />
                          正在下载 {local.download.label}（{local.download.files_done}/{local.download.files_total}）
                          {local.download.percent >= 0 ? ` · ${local.download.percent}%` : ''}
                        </span>
                        {local.download.percent >= 0 && (
                          <div className="tts-v2-progress-track">
                            <div className="tts-v2-progress-fill" style={{ width: `${local.download.percent}%` }} />
                          </div>
                        )}
                      </div>
                    )}
                    {local.download?.phase === 'error' && (
                      <span className="tts-v2-err-pill" style={{ cursor: 'default' }}>
                        <AlertCircle size={13} /> {t('settingsOps.stt.downloadFailed', { err: local.download.error })}
                      </span>
                    )}
                    {dlReqErr && (
                      <span className="tts-v2-err-pill" style={{ cursor: 'default' }}>
                        <AlertCircle size={13} /> {dlReqErr}
                      </span>
                    )}
                  </>
                )}

                <span className="tts-v2-field-hint">
                  {capabilities.ffmpeg
                    ? t('settingsOps.stt.capFfmpeg')
                    : capabilities.local_winrt
                    ? t('settingsOps.stt.capWinrt')
                    : t('settingsOps.stt.capNone')}
                </span>
              </div>

              <div className="tts-v2-row-between">
                <div>
                  <div className="tts-v2-sub-title">{t('settingsOps.stt.vadTitle')}</div>
                  <div className="tts-v2-sub-desc">{t('settingsOps.stt.vadDesc')}</div>
                </div>
                <label className="tts-v2-switch">
                  <input
                    type="checkbox"
                    checked={config.local_use_vad}
                    onChange={(e) => void apply({ local_use_vad: e.target.checked })}
                  />
                  <span className="tts-v2-switch-track" />
                </label>
              </div>

              <button
                type="button"
                className="tts-v2-more-toggle"
                onClick={() => setMoreOpen((v) => !v)}
              >
                <span>{t('settingsOps.stt.localMoreToggle')}</span>
                {moreOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>

              {moreOpen && (
                <div className="tts-v2-form tts-v2-more-box">
                  <div className="tts-v2-grid-2">
                    <Field label={t('settingsOps.stt.maxSegSecLabel')}>
                      <input
                        className="tts-v2-input"
                        type="number"
                        min={5}
                        max={60}
                        value={config.local_max_segment_sec}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          if (Number.isFinite(v) && v >= 5 && v <= 60) {
                            void apply({ local_max_segment_sec: v })
                          }
                        }}
                      />
                    </Field>
                    <Field label={t('settingsOps.stt.threadsLabel')}>
                      <input
                        className="tts-v2-input"
                        type="number"
                        min={1}
                        max={16}
                        value={config.local_num_threads}
                        onChange={(e) => {
                          const v = parseInt(e.target.value, 10)
                          if (Number.isFinite(v) && v >= 1 && v <= 16) {
                            void apply({ local_num_threads: v })
                          }
                        }}
                      />
                    </Field>
                  </div>
                  <Field label={t('settingsOps.stt.localDirLabel')}>
                    <input
                      className="tts-v2-input"
                      type="text"
                      value={localDirDraft ?? config.local_model_dir}
                      placeholder={t('settingsOps.stt.localDirPlaceholder')}
                      onChange={(e) => setLocalDirDraft(e.target.value)}
                      onBlur={() => {
                        if (localDirDraft !== null) {
                          const v = localDirDraft.trim()
                          setLocalDirDraft(null)
                          if (v !== config.local_model_dir) void apply({ local_model_dir: v })
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                      }}
                    />
                  </Field>
                </div>
              )}
            </div>
          ) : (
            <div className="tts-v2-form">
              <div className="tts-v2-grid-2">
                <Field
                  label={t('settingsOps.stt.providerLabel')}
                  badge={
                    selectedProvider ? (
                      selectedProvider.has_api_key ? (
                        <span className="tts-v2-badge-ok">{t('settingsOps.stt.reuseKey')}</span>
                      ) : (
                        <span className="tts-v2-badge-warn">{t('settingsOps.common.noKey')}</span>
                      )
                    ) : undefined
                  }
                >
                  <select
                    className="tts-v2-select"
                    value={config.provider_id}
                    onChange={(e) => {
                      const pid = e.target.value
                      const rec = (pid && data.recommended_models[pid]?.[0]) || ''
                      const patch: VoiceTranscriptionConfigUpdate = { provider_id: pid }
                      if (
                        rec &&
                        (!config.model || config.model === 'whisper-1' || pid === 'groq' || pid === 'siliconflow')
                      ) {
                        patch.model = rec
                      }
                      void apply(patch)
                    }}
                  >
                    <option value="">{t('settingsOps.stt.customEndpoint')}</option>
                    {data.eligible_providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                        {p.is_aggregator ? t('settingsOps.tts.openai.aggregatorSuffix') : ''}
                        {p.has_api_key ? '' : t('settingsOps.tts.openai.noKeySuffix')}
                      </option>
                    ))}
                  </select>
                </Field>

                <Field label={t('settingsOps.stt.modelLabel')}>
                  <Combobox
                    value={modelDraft ?? config.model}
                    options={modelSuggestions}
                    placeholder="whisper-1 / whisper-large-v3-turbo"
                    onChange={(v) => setModelDraft(v)}
                    onCommit={(v) => {
                      const trimmed = v.trim()
                      setModelDraft(null)
                      if (trimmed && trimmed !== config.model) {
                        void apply({ model: trimmed })
                      }
                    }}
                    ariaLabel={t('settingsOps.stt.modelAria')}
                  />
                </Field>
              </div>

              {selectedProvider && !selectedProvider.has_api_key && (
                <div className="tts-v2-warn-pill">
                  <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{t('settingsOps.stt.providerNoKeyWarn', { name: selectedProvider.name })}</span>
                </div>
              )}

              {!config.provider_id && (
                <div className="tts-v2-grid-2">
                  <Field label="Base URL">
                    <input
                      className="tts-v2-input"
                      type="text"
                      value={baseUrlDraft ?? config.base_url}
                      placeholder={
                        env_fallback.has_openai_api_key
                          ? env_fallback.base_url
                          : 'https://api.openai.com/v1'
                      }
                      onChange={(e) => setBaseUrlDraft(e.target.value)}
                      onBlur={() => {
                        if (baseUrlDraft !== null) {
                          const v = baseUrlDraft.trim()
                          setBaseUrlDraft(null)
                          if (v !== config.base_url) void apply({ base_url: v })
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                      }}
                    />
                  </Field>

                  <Field
                    label="API Key"
                    badge={
                      config.has_api_key ? (
                        <span className="tts-v2-badge-ok">{t('settingsOps.common.configured')}</span>
                      ) : env_fallback.has_openai_api_key ? (
                        <span className="tts-v2-badge-ok">{t('settingsOps.stt.envVarBadge')}</span>
                      ) : undefined
                    }
                  >
                    <div className="tts-v2-input-group">
                      <input
                        className="tts-v2-input"
                        type={showApiKey ? 'text' : 'password'}
                        value={
                          apiKeyDraft !== null
                            ? apiKeyDraft
                            : config.has_api_key
                            ? t('settingsOps.common.maskedConfigured')
                            : ''
                        }
                        placeholder={
                          env_fallback.has_openai_api_key
                            ? t('settingsOps.stt.apiKeyEnvPlaceholder')
                            : t('settingsOps.stt.apiKeyLocalPlaceholder')
                        }
                        onFocus={() => {
                          if (config.has_api_key && apiKeyDraft === null) {
                            setApiKeyDraft('')
                          }
                        }}
                        onChange={(e) => setApiKeyDraft(e.target.value)}
                        onBlur={() => {
                          if (apiKeyDraft !== null) {
                            const v = apiKeyDraft.trim()
                            setApiKeyDraft(null)
                            void apply({ api_key: v })
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                        }}
                      />
                      <button
                        type="button"
                        className="tts-v2-icon-btn"
                        onClick={() => setShowApiKey((prev) => !prev)}
                        title={showApiKey ? t('settingsOps.common.hide') : t('settingsOps.common.show')}
                      >
                        {showApiKey ? <Eye size={14} /> : <EyeOff size={14} />}
                      </button>
                    </div>
                  </Field>
                </div>
              )}

              <button
                type="button"
                className="tts-v2-more-toggle"
                onClick={() => setMoreOpen((v) => !v)}
              >
                <span>{t('settingsOps.stt.openaiMoreToggle')}</span>
                {moreOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>

              {moreOpen && (
                <div className="tts-v2-grid-2 tts-v2-more-box">
                  <Field label={t('settingsOps.stt.respFormatLabel')}>
                    <select
                      className="tts-v2-select"
                      value={config.response_format}
                      onChange={(e) =>
                        void apply({ response_format: e.target.value as VoiceTranscriptionResponseFormat })
                      }
                    >
                      <option value="json">{t('settingsOps.stt.respJson')}</option>
                      <option value="verbose_json">{t('settingsOps.stt.respVerboseJson')}</option>
                      <option value="text">{t('settingsOps.stt.respText')}</option>
                      <option value="srt">{t('settingsOps.stt.respSrt')}</option>
                      <option value="vtt">{t('settingsOps.stt.respVtt')}</option>
                    </select>
                  </Field>

                  <Field label={t('settingsOps.stt.timeoutLabel')}>
                    <input
                      className="tts-v2-input"
                      type="number"
                      min={10}
                      max={600}
                      value={config.timeout_sec}
                      onChange={(e) => {
                        const v = parseInt(e.target.value, 10)
                        if (Number.isFinite(v) && v >= 10 && v <= 600) {
                          void apply({ timeout_sec: v })
                        }
                      }}
                    />
                  </Field>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ── 内联单行在线测试条 ── */}
        <div className="tts-v2-try-bar">
          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*,video/*,.wav,.mp3,.m4a,.ogg,.flac,.webm,.mp4"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0] ?? null
              setTestFile(f)
              setTestErr(null)
              setTestResult(null)
            }}
          />
          <button
            type="button"
            className="tts-v2-btn tts-v2-file-btn"
            onClick={() => fileInputRef.current?.click()}
            title={testFile ? testFile.name : t('settingsOps.stt.pickFileTitle')}
          >
            <Upload size={13} style={{ flexShrink: 0 }} />
            <span className="tts-v2-file-name">
              {testFile ? testFile.name : t('settingsOps.stt.pickFilePlaceholder')}
            </span>
          </button>

          <label className="tts-v2-check" style={{ flexShrink: 0 }}>
            <input
              type="checkbox"
              checked={testTimestamps}
              onChange={(e) => setTestTimestamps(e.target.checked)}
            />
            <span>{t('settingsOps.stt.timestampsLabel')}</span>
          </label>

          <button
            type="button"
            className="tts-v2-btn tts-v2-try-btn is-primary"
            disabled={!testFile || testing}
            onClick={() => void handleRunTest()}
          >
            {testing ? <Loader2 size={14} className="spin" /> : <PlayCircle size={14} />}
            <span>{testing ? t('settingsOps.stt.transcribing') : t('settingsOps.stt.testBtn')}</span>
          </button>
        </div>

        {testErr && (
          <div className="tts-v2-err-pill" onClick={() => setTestErr(null)} title={t('settingsOps.stt.dismissTitle')}>
            <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
            <span style={{ whiteSpace: 'pre-wrap' }}>{testErr}</span>
          </div>
        )}

        {testResult && (
          <div className="tts-v2-test-result">
            <div className="tts-v2-row-between">
              <span className="tts-v2-field-hint">
                {t('settingsOps.stt.resultEngine')} <code>{testResult.backend}</code> {t('settingsOps.stt.resultModel')} <code>{testResult.model}</code>
                {testResult.duration_sec !== undefined ? t('settingsOps.stt.resultDuration', { sec: testResult.duration_sec }) : ''}
                {testElapsedMs !== null ? t('settingsOps.stt.resultElapsed', { sec: (testElapsedMs / 1000).toFixed(2) }) : ''}
              </span>
              <button type="button" className="tts-v2-btn" onClick={() => void handleCopyResult()}>
                {copied ? <CheckCircle2 size={12} /> : <Copy size={12} />}
                <span>{copied ? t('settingsOps.common.copied') : t('settingsOps.stt.copyText')}</span>
              </button>
            </div>
            <div className="tts-v2-test-text">{testResult.text || t('settingsOps.stt.noSpeechDetected')}</div>
            {testResult.segments && testResult.segments.length > 0 && (
              <div className="tts-v2-test-segments">
                {testResult.segments.map((seg, idx) => (
                  <div key={idx}>
                    <code>
                      [{formatTime(seg.start)} - {formatTime(seg.end)}]
                    </code>{' '}
                    {seg.speaker ? <strong>{seg.speaker}: </strong> : null}
                    {seg.text}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* ── 卡片 2：转写偏好 ── */}
      <section className="tts-v2-card">
        <span className="tts-v2-card-title">{t('settingsOps.stt.prefsTitle')}</span>
        <div className="tts-v2-grid-2">
          <Field label={t('settingsOps.stt.defaultLangLabel')}>
            <select
              className="tts-v2-select"
              value={config.language}
              onChange={(e) => void apply({ language: e.target.value })}
            >
              {LANGUAGE_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </Field>

          <Field label={t('settingsOps.stt.promptLabel')}>
            <input
              className="tts-v2-input"
              type="text"
              value={promptDraft ?? config.prompt}
              placeholder={t('settingsOps.stt.promptPlaceholder')}
              onChange={(e) => setPromptDraft(e.target.value)}
              onBlur={() => {
                if (promptDraft !== null) {
                  const v = promptDraft.trim()
                  setPromptDraft(null)
                  if (v !== config.prompt) void apply({ prompt: v })
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
            />
          </Field>
        </div>

        <div className="tts-v2-card-divider" />

        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-sub-title">{t('settingsOps.stt.polishTitle')}</div>
            <div className="tts-v2-sub-desc">{t('settingsOps.stt.polishDesc')}</div>
          </div>
          <label className="tts-v2-switch">
            <input
              type="checkbox"
              checked={config.auto_polish}
              onChange={(e) => void apply({ auto_polish: e.target.checked })}
            />
            <span className="tts-v2-switch-track" />
          </label>
        </div>
      </section>
    </div>
  )
}

function Field({
  label,
  badge,
  children,
}: {
  label: string
  badge?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="tts-v2-field">
      <div className="tts-v2-field-head">
        <span className="tts-v2-field-label">{label}</span>
        {badge}
      </div>
      {children}
    </div>
  )
}

function Combobox({
  value,
  options,
  placeholder,
  onChange,
  onCommit,
  ariaLabel,
}: {
  value: string
  options: { value: string; label: string }[]
  placeholder?: string
  onChange: (v: string) => void
  onCommit: (v: string) => void
  ariaLabel?: string
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const hasOptions = options.length > 0

  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase()
    if (!q) return options
    if (options.some((o) => o.value.toLowerCase() === q)) return options
    return options.filter(
      (o) => o.value.toLowerCase().includes(q) || o.label.toLowerCase().includes(q),
    )
  }, [value, options])

  return (
    <div className="tts-combobox" ref={wrapRef}>
      <input
        ref={inputRef}
        className="tts-v2-combobox-input"
        type="text"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={open}
        onChange={(e) => {
          onChange(e.target.value)
          if (hasOptions) setOpen(true)
        }}
        onFocus={() => {
          if (hasOptions) setOpen(true)
        }}
        onBlur={() => {
          onCommit(value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false)
          } else if (e.key === 'Enter') {
            setOpen(false)
            ;(e.target as HTMLInputElement).blur()
          } else if (e.key === 'ArrowDown' && hasOptions && !open) {
            setOpen(true)
          }
        }}
      />
      {hasOptions && (
        <button
          type="button"
          className={`tts-combobox-chevron ${open ? 'open' : ''}`}
          onMouseDown={(e) => {
            e.preventDefault()
            setOpen((v) => !v)
            inputRef.current?.focus()
          }}
          tabIndex={-1}
          aria-label={t('settingsOps.stt.comboboxAria')}
        >
          <ChevronDown size={14} />
        </button>
      )}
      {open && filtered.length > 0 && (
        <div className="tts-combobox-menu" role="listbox">
          {filtered.map((o) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === value}
              className={`tts-combobox-option ${o.value === value ? 'selected' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onChange(o.value)
                onCommit(o.value)
                setOpen(false)
                inputRef.current?.focus()
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
