/**
 * 设置 → 辅助功能 → 语音输出（TTS）子标签。
 *
 * 极简三段式布局（告别长串单列表单）：
 *   1. 紧凑顶栏：标题 + 总开关 Toggle + 实时同步态
 *   2. 主卡 1（朗读策略）：3 格横向分段切换 + 动态单句说明 + 流式朗读开关
 *   3. 主卡 2（合成引擎与默认音色）：5 格胶囊 Tab + 双列/三列紧凑表单 + 内联单行试听条
 *   4. 折叠进阶区：流式切片细参 + <say> system prompt 片段（默认收起）
 */
import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Loader2,
  Play,
  SlidersHorizontal,
  Square,
  Volume2,
} from 'lucide-react'

import {
  blobToAudioURL,
  getTTSConfig,
  testTTS,
  TTSConfigResponse,
  TTSConfigUpdate,
  TTSConfigView,
  TTSEligibleProvider,
  TTSProviderType,
  updateTTSConfig,
} from '../../api/tts'
import {
  invalidateTtsStreamingConfig,
  resetTtsStreaming,
  subscribeSynthCount,
} from '../ttsStreamingSpeaker'
import { ttsAutoPlayer } from '../ttsAutoPlayer'
import { useI18n, t as tGlobal } from '../../i18n'

const DEFAULT_TRY_TEXT = '你好，老板。这里是语音输出测试，听到了吗？'

const MODE_META: Record<TTSConfigView['mode'], { label: string; desc: string }> = {
  off: {
    get label() { return tGlobal('settingsOps.tts.mode.offLabel') },
    get desc() { return tGlobal('settingsOps.tts.mode.offDesc') },
  },
  key: {
    get label() { return tGlobal('settingsOps.tts.mode.keyLabel') },
    get desc() { return tGlobal('settingsOps.tts.mode.keyDesc') },
  },
  all: {
    get label() { return tGlobal('settingsOps.tts.mode.allLabel') },
    get desc() { return tGlobal('settingsOps.tts.mode.allDesc') },
  },
}

const PROVIDER_TABS: Array<{ id: TTSProviderType; label: string }> = [
  { id: 'openai_compat', get label() { return tGlobal('settingsOps.tts.provider.openai') } },
  { id: 'gptsovits_compat', label: 'GPT-SoVITS' },
  { id: 'baidu_compat', get label() { return tGlobal('settingsOps.tts.provider.baidu') } },
  { id: 'aliyun_compat', get label() { return tGlobal('settingsOps.tts.provider.aliyun') } },
  { id: 'tencent_compat', get label() { return tGlobal('settingsOps.tts.provider.tencent') } },
]

export default function TTSPane() {
  const { t } = useI18n()
  const [data, setData] = useState<TTSConfigResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)

  const [tryText, setTryText] = useState(DEFAULT_TRY_TEXT)
  const [testing, setTesting] = useState(false)
  const [localPlaying, setLocalPlaying] = useState(false)
  const [testErr, setTestErr] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const lastUrlRef = useRef<string | null>(null)

  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [copyOk, setCopyOk] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const result = await getTTSConfig()
      setData(result)
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const [playerState, setPlayerState] = useState<'idle' | 'loading' | 'playing'>('idle')
  const [activeSynth, setActiveSynth] = useState(0)

  useEffect(() => ttsAutoPlayer.subscribe(setPlayerState), [])
  useEffect(() => subscribeSynthCount(setActiveSynth), [])

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause()
        audioRef.current = null
      }
      if (lastUrlRef.current) {
        URL.revokeObjectURL(lastUrlRef.current)
        lastUrlRef.current = null
      }
    }
  }, [])

  const updateConfig = useCallback(
    async (patch: TTSConfigUpdate) => {
      if (!data) return
      setSaving(true)
      setSaveErr(null)
      try {
        const result = await updateTTSConfig(patch)
        setData((prev) => (prev ? { ...prev, config: result.config } : prev))
        invalidateTtsStreamingConfig()
      } catch (e) {
        setSaveErr(e instanceof Error ? e.message : String(e))
      } finally {
        setSaving(false)
      }
    },
    [data],
  )

  const stopPreview = useCallback(() => {
    resetTtsStreaming('audition')
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current.currentTime = 0
    }
    setLocalPlaying(false)
  }, [])

  const isBusyPlaying = localPlaying || playerState !== 'idle' || activeSynth > 0

  const handleTest = useCallback(async () => {
    if (!data) return
    if (isBusyPlaying) {
      stopPreview()
      return
    }
    if (!tryText.trim()) return

    setTesting(true)
    setTestErr(null)
    if (lastUrlRef.current) {
      URL.revokeObjectURL(lastUrlRef.current)
      lastUrlRef.current = null
    }
    try {
      const blob = await testTTS(tryText.trim())
      if (blob) {
        const url = blobToAudioURL(blob)
        lastUrlRef.current = url
        const audio = audioRef.current || new Audio()
        audioRef.current = audio
        audio.onended = () => setLocalPlaying(false)
        audio.onerror = () => setLocalPlaying(false)
        audio.src = url
        setLocalPlaying(true)
        await audio.play()
      }
    } catch (e: any) {
      setLocalPlaying(false)
      setTestErr(String(e?.detail || e?.message || e))
    } finally {
      setTesting(false)
    }
  }, [data, isBusyPlaying, stopPreview, tryText])

  const handleCopySnippet = useCallback(async () => {
    if (!data) return
    try {
      await navigator.clipboard.writeText(data.system_prompt_snippet)
      setCopyOk(true)
      setTimeout(() => setCopyOk(false), 1500)
    } catch {
      /* ignore */
    }
  }, [data])

  if (loading) {
    return (
      <div className="tts-v2-state">
        <Loader2 size={15} className="spin" />
        <span>{t('settingsOps.tts.loading')}</span>
      </div>
    )
  }

  if (loadErr || !data) {
    return (
      <div className="tts-v2-state is-err">
        <AlertCircle size={15} />
        <span>{t('settingsOps.common.loadFailedDetail', { err: loadErr ?? t('settingsOps.common.unknownError') })}</span>
        <button type="button" className="tts-v2-btn" onClick={refresh}>
          {t('settingsOps.common.retry')}
        </button>
      </div>
    )
  }

  const { config, system_prompt_snippet } = data

  return (
    <div className="tts-v2">
      {/* ── 1. 紧凑抬头 + 总开关 + 实时同步态 ── */}
      <header className="tts-v2-head">
        <div className="tts-v2-head-left">
          <span className="tts-v2-head-icon">
            <Volume2 size={17} />
          </span>
          <div>
            <h2>{t('settingsOps.tts.title')}</h2>
            <p>{t('settingsOps.tts.desc')}</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          <span className={`tts-v2-sync-pill${saveErr ? ' is-err' : ''}`} title={saveErr || t('settingsOps.tts.autoSaveTitle')}>
            {saving ? (
              <>
                <Loader2 size={11} className="spin" />
                <span>{t('settingsOps.common.saving')}</span>
              </>
            ) : saveErr ? (
              <>
                <AlertCircle size={11} />
                <span>{t('settingsOps.common.saveFailed')}</span>
              </>
            ) : (
              <>
                <CheckCircle2 size={11} />
                <span>{t('settingsOps.common.synced')}</span>
              </>
            )}
          </span>
          <label className="tts-v2-switch" title={config.enabled ? t('settingsOps.tts.switchOffTitle') : t('settingsOps.tts.switchOnTitle')}>
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={(e) => void updateConfig({ enabled: e.target.checked })}
            />
            <span className="tts-v2-switch-track" />
            <span className="tts-v2-switch-text">{config.enabled ? t('settingsOps.common.enabled') : t('settingsOps.common.disabled')}</span>
          </label>
        </div>
      </header>

      {/* ── 2. 主卡 1：朗读策略（分段切换 + 流式开关） ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <span className="tts-v2-card-title">{t('settingsOps.tts.strategyTitle')}</span>
          <div className="tts-v2-seg" role="radiogroup" aria-label={t('settingsOps.tts.strategyTitle')}>
            {(['off', 'key', 'all'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={config.mode === m}
                className={`tts-v2-seg-btn${config.mode === m ? ' is-active' : ''}`}
                onClick={() => void updateConfig({ mode: m })}
              >
                {MODE_META[m].label}
              </button>
            ))}
          </div>
        </div>
        <p className="tts-v2-mode-desc">{MODE_META[config.mode].desc}</p>

        <div className="tts-v2-card-divider" />

        <div className="tts-v2-row-between">
          <div>
            <div className="tts-v2-sub-title">{t('settingsOps.tts.streamingTitle')}</div>
            <div className="tts-v2-sub-desc">{t('settingsOps.tts.streamingDesc')}</div>
          </div>
          <label className="tts-v2-switch">
            <input
              type="checkbox"
              checked={config.streaming_enabled}
              onChange={(e) => void updateConfig({ streaming_enabled: e.target.checked })}
            />
            <span className="tts-v2-switch-track" />
          </label>
        </div>
      </section>

      {/* ── 3. 主卡 2：合成引擎 + 默认音色 + 内联试听 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-engine-bar">
          <span className="tts-v2-card-title">{t('settingsOps.tts.engineTitle')}</span>
          <div className="tts-v2-provider-tabs" role="tablist" aria-label={t('settingsOps.tts.engineAria')}>
            {PROVIDER_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={config.provider_type === tab.id}
                className={`tts-v2-provider-tab${config.provider_type === tab.id ? ' is-active' : ''}`}
                onClick={() => void updateConfig({ provider_type: tab.id })}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="tts-v2-provider-body">
          {config.provider_type === 'openai_compat' ? (
            <OpenAIPanel
              config={config}
              eligibleProviders={data.eligible_providers}
              recommendedModels={data.recommended_models}
              recommendedVoices={data.recommended_voices}
              onUpdate={updateConfig}
            />
          ) : config.provider_type === 'gptsovits_compat' ? (
            <GPTSoVITSPanel config={config} onUpdate={updateConfig} />
          ) : config.provider_type === 'baidu_compat' ? (
            <BaiduPanel config={config} voices={data.baidu_voices} onUpdate={updateConfig} />
          ) : config.provider_type === 'aliyun_compat' ? (
            <AliyunPanel
              config={config}
              voices={data.aliyun_voices}
              emotions={data.aliyun_emotions}
              onUpdate={updateConfig}
            />
          ) : (
            <TencentPanel config={config} onUpdate={updateConfig} />
          )}
        </div>

        {/* 内联单行试听栏（告别滚动找试听 & 原生黑音频条） */}
        <div className="tts-v2-try-bar">
          <input
            type="text"
            className="tts-v2-input tts-v2-try-input"
            value={tryText}
            maxLength={500}
            onChange={(e) => setTryText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleTest()
              }
            }}
            placeholder={t('settingsOps.tts.tryPlaceholder')}
          />
          <button
            type="button"
            className={`tts-v2-btn tts-v2-try-btn${isBusyPlaying ? ' is-stop' : ' is-primary'}`}
            onClick={() => void handleTest()}
            disabled={testing || (!tryText.trim() && !isBusyPlaying)}
          >
            {testing ? (
              <>
                <Loader2 size={13} className="spin" />
                <span>{t('settingsOps.tts.synthesizing')}</span>
              </>
            ) : isBusyPlaying ? (
              <>
                <Square size={11} fill="currentColor" />
                <span>{t('settingsOps.tts.stop')}</span>
              </>
            ) : (
              <>
                <Play size={12} />
                <span>{t('settingsOps.tts.preview')}</span>
              </>
            )}
          </button>
        </div>

        {testErr && (
          <div className="tts-v2-err-pill" onClick={() => setTestErr(null)}>
            <AlertCircle size={13} />
            <span>{testErr}</span>
          </div>
        )}
      </section>

      {/* ── 4. 折叠进阶区：流式切片细参 + <say> 提示词片段 ── */}
      <section className="tts-v2-card tts-v2-card--accordion">
        <button
          type="button"
          className="tts-v2-acc-head"
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span className="tts-v2-acc-title">
            <SlidersHorizontal size={13} />
            <span>{t('settingsOps.tts.advancedTitle')}</span>
          </span>
          {advancedOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>

        {advancedOpen && (
          <div className="tts-v2-acc-body">
            <div className="tts-v2-grid-2">
              <Field label={t('settingsOps.tts.minChunkLabel')}>
                <input
                  type="number"
                  className="tts-v2-input"
                  min={1}
                  max={500}
                  value={config.streaming_min_segment_chars}
                  onChange={(e) =>
                    void updateConfig({ streaming_min_segment_chars: parseInt(e.target.value, 10) || 1 })
                  }
                />
              </Field>
              <Field label={t('settingsOps.tts.endersLabel')}>
                <input
                  type="text"
                  className="tts-v2-input"
                  value={config.streaming_sentence_enders}
                  placeholder=".!?。！？\n"
                  onChange={(e) => void updateConfig({ streaming_sentence_enders: e.target.value })}
                />
              </Field>
            </div>

            <div className="tts-v2-check-row">
              <label className="tts-v2-check">
                <input
                  type="checkbox"
                  checked={config.streaming_protect_say_tags}
                  onChange={(e) => void updateConfig({ streaming_protect_say_tags: e.target.checked })}
                />
                <span>{t('settingsOps.tts.protectSayTags')}</span>
              </label>
              <label className="tts-v2-check">
                <input
                  type="checkbox"
                  checked={config.streaming_flush_tail_on_complete}
                  onChange={(e) => void updateConfig({ streaming_flush_tail_on_complete: e.target.checked })}
                />
                <span>{t('settingsOps.tts.flushTail')}</span>
              </label>
            </div>

            <div className="tts-v2-snippet-box">
              <div className="tts-v2-row-between">
                <span className="tts-v2-field-label">
                  {t('settingsOps.tts.snippetLabel')}
                </span>
                <button type="button" className="tts-v2-btn" onClick={() => void handleCopySnippet()}>
                  {copyOk ? <CheckCircle2 size={12} /> : <Copy size={12} />}
                  <span>{copyOk ? t('settingsOps.common.copied') : t('settingsOps.common.copy')}</span>
                </button>
              </div>
              <pre className="tts-v2-snippet-pre">{system_prompt_snippet}</pre>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}

/* ── 通用轻字段 / 折叠更多参数 ───────────────────────────────── */

function Field({
  label,
  hint,
  statusOk,
  statusWarn,
  children,
}: {
  label: string
  hint?: string
  statusOk?: string
  statusWarn?: string
  children: ReactNode
}) {
  return (
    <div className="tts-v2-field">
      <div className="tts-v2-field-head">
        <span className="tts-v2-field-label">{label}</span>
        {statusOk && <span className="tts-v2-badge-ok">{statusOk}</span>}
        {statusWarn && <span className="tts-v2-badge-warn">{statusWarn}</span>}
      </div>
      {children}
      {hint && <span className="tts-v2-field-hint">{hint}</span>}
    </div>
  )
}

function MoreParamsToggle({
  open,
  onToggle,
  label,
}: {
  open: boolean
  onToggle: () => void
  label?: string
}) {
  const { t } = useI18n()
  const resolvedLabel = label ?? t('settingsOps.tts.moreParams')
  return (
    <button type="button" className="tts-v2-more-toggle" onClick={onToggle}>
      <span>{resolvedLabel}</span>
      {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
    </button>
  )
}

/* ── 5 家合成引擎紧凑表单 ────────────────────────────────────── */

function OpenAIPanel({
  config,
  eligibleProviders,
  recommendedModels,
  recommendedVoices,
  onUpdate,
}: {
  config: TTSConfigView
  eligibleProviders: TTSEligibleProvider[]
  recommendedModels: Record<string, string>
  recommendedVoices: Record<string, string[]>
  onUpdate: (patch: TTSConfigUpdate) => void
}) {
  const { t } = useI18n()
  const [moreOpen, setMoreOpen] = useState(false)
  const selectedProvider = eligibleProviders.find((p) => p.id === config.provider_id)

  const modelOptions = useMemo(
    () =>
      (selectedProvider?.models ?? []).map((m) => ({
        value: m.id,
        label: m.name && m.name !== m.id ? `${m.name} · ${m.id}` : m.id,
      })),
    [selectedProvider],
  )

  const voiceSuggestions = config.provider_id ? recommendedVoices[config.provider_id] ?? [] : []

  const handleProviderChange = (pid: string) => {
    const patch: TTSConfigUpdate = { provider_id: pid }
    const recommended = recommendedModels[pid]
    if (!config.model && recommended) patch.model = recommended
    onUpdate(patch)
  }

  return (
    <div className="tts-v2-form">
      {eligibleProviders.length === 0 && (
        <div className="tts-v2-err-pill">
          <AlertCircle size={13} />
          <span>{t('settingsOps.tts.openai.noProvider')}</span>
        </div>
      )}

      <div className="tts-v2-grid-2">
        <Field
          label={t('settingsOps.tts.openai.providerLabel')}
          statusOk={selectedProvider?.has_api_key ? t('settingsOps.tts.openai.keyReady') : undefined}
          statusWarn={selectedProvider && !selectedProvider.has_api_key ? t('settingsOps.common.noKey') : undefined}
        >
          <select
            className="tts-v2-select"
            value={config.provider_id}
            onChange={(e) => handleProviderChange(e.target.value)}
          >
            <option value="">{t('settingsOps.tts.openai.selectProvider')}</option>
            {eligibleProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.is_aggregator ? t('settingsOps.tts.openai.aggregatorSuffix') : ''}
                {p.has_api_key ? '' : t('settingsOps.tts.openai.noKeySuffix')}
              </option>
            ))}
          </select>
        </Field>

        <Field label={t('settingsOps.tts.openai.modelLabel')}>
          <Combobox
            value={config.model}
            options={modelOptions}
            placeholder={
              selectedProvider
                ? t('settingsOps.tts.openai.recPlaceholder', { val: recommendedModels[selectedProvider.id] || 'tts-1' })
                : 'tts-1 / CosyVoice2'
            }
            onChange={(v) => onUpdate({ model: v })}
            ariaLabel={t('settingsOps.tts.openai.modelAria')}
          />
        </Field>
      </div>

      <div className="tts-v2-grid-2">
        <Field label={t('settingsOps.tts.openai.voiceLabel')}>
          <Combobox
            value={config.voice}
            options={voiceSuggestions.map((v) => ({ value: v, label: v }))}
            placeholder={voiceSuggestions[0] ? t('settingsOps.tts.openai.recPlaceholder', { val: voiceSuggestions[0] }) : 'alloy / nova'}
            onChange={(v) => onUpdate({ voice: v })}
            ariaLabel={t('settingsOps.tts.openai.voiceAria')}
          />
        </Field>

        <Field label={t('settingsOps.tts.openai.speedLabel', { speed: config.speed.toFixed(2) })}>
          <div className="tts-v2-slider-wrap">
            <input
              type="range"
              min={0.5}
              max={2}
              step={0.05}
              value={config.speed}
              onChange={(e) => onUpdate({ speed: Number(e.target.value) })}
            />
          </div>
        </Field>
      </div>

      <MoreParamsToggle open={moreOpen} onToggle={() => setMoreOpen((v) => !v)} label={t('settingsOps.tts.openai.moreToggle')} />

      {moreOpen && (
        <div className="tts-v2-more-box">
          <div className="tts-v2-grid-2">
            <Field label={t('settingsOps.tts.formatLabel')}>
              <select
                className="tts-v2-select"
                value={config.response_format}
                onChange={(e) =>
                  onUpdate({ response_format: e.target.value as TTSConfigView['response_format'] })
                }
              >
                <option value="mp3">{t('settingsOps.tts.formatMp3Best')}</option>
                <option value="wav">{t('settingsOps.tts.formatWavLossless')}</option>
                <option value="opus">{t('settingsOps.tts.formatOpusLite')}</option>
                <option value="pcm">{t('settingsOps.tts.formatPcmRaw')}</option>
              </select>
            </Field>
            {selectedProvider?.base_url && (
              <Field label={t('settingsOps.tts.openai.currentBaseUrl')}>
                <input
                  type="text"
                  className="tts-v2-input"
                  value={selectedProvider.base_url}
                  readOnly
                />
              </Field>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function GPTSoVITSPanel({
  config,
  onUpdate,
}: {
  config: TTSConfigView
  onUpdate: (patch: TTSConfigUpdate) => void
}) {
  const { t } = useI18n()
  const [moreOpen, setMoreOpen] = useState(false)

  return (
    <div className="tts-v2-form">
      <div className="tts-v2-grid-2">
        <Field label={t('settingsOps.tts.gptsovits.baseUrlLabel')}>
          <input
            className="tts-v2-input"
            type="text"
            value={config.gptsovits_base_url}
            placeholder="http://127.0.0.1:9880"
            onChange={(e) => onUpdate({ gptsovits_base_url: e.target.value })}
          />
        </Field>
        <Field label={t('settingsOps.tts.gptsovits.langLabel')}>
          <Combobox
            value={config.gptsovits_text_lang}
            options={[
              { value: 'zh', label: t('settingsOps.tts.gptsovits.langZh') },
              { value: 'ja', label: t('settingsOps.tts.gptsovits.langJa') },
              { value: 'en', label: t('settingsOps.tts.gptsovits.langEn') },
            ]}
            placeholder="zh / ja / en"
            onChange={(v) => onUpdate({ gptsovits_text_lang: v })}
            ariaLabel={t('settingsOps.tts.gptsovits.langLabel')}
          />
        </Field>
      </div>

      <Field
        label={t('settingsOps.tts.gptsovits.referLabel')}
        hint={t('settingsOps.tts.gptsovits.referHint')}
      >
        <input
          className="tts-v2-input"
          type="text"
          value={config.gptsovits_refer_wav_path}
          placeholder="D:\audio\reference.mp3"
          onChange={(e) => onUpdate({ gptsovits_refer_wav_path: e.target.value })}
        />
      </Field>

      <MoreParamsToggle open={moreOpen} onToggle={() => setMoreOpen((v) => !v)} label={t('settingsOps.tts.gptsovits.moreToggle')} />

      {moreOpen && (
        <div className="tts-v2-more-box">
          <Field
            label={t('settingsOps.tts.gptsovits.promptLabel')}
            hint={t('settingsOps.tts.gptsovits.promptHint')}
          >
            <input
              className="tts-v2-input"
              type="text"
              value={config.gptsovits_prompt_text}
              placeholder={t('settingsOps.tts.gptsovits.promptPlaceholder')}
              onChange={(e) => onUpdate({ gptsovits_prompt_text: e.target.value })}
            />
          </Field>
        </div>
      )}
    </div>
  )
}

function BaiduPanel({
  config,
  voices,
  onUpdate,
}: {
  config: TTSConfigView
  voices?: { per: number; name: string; style: string; tags: string[] }[]
  onUpdate: (patch: TTSConfigUpdate) => void
}) {
  const { t } = useI18n()
  const [skDirty, setSkDirty] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)

  return (
    <div className="tts-v2-form">
      <div className="tts-v2-grid-2">
        <Field label="API Key">
          <input
            className="tts-v2-input"
            type="text"
            value={config.baidu_api_key}
            placeholder={t('settingsOps.tts.baidu.apiKeyPlaceholder')}
            onChange={(e) => onUpdate({ baidu_api_key: e.target.value })}
          />
        </Field>
        <Field
          label="Secret Key"
          statusOk={config.has_baidu_secret_key ? t('settingsOps.common.configured') : undefined}
          statusWarn={!config.has_baidu_secret_key ? t('settingsOps.common.notConfigured') : undefined}
        >
          <input
            className="tts-v2-input"
            type="password"
            value={
              skDirty !== null
                ? skDirty
                : config.has_baidu_secret_key
                  ? t('settingsOps.common.maskedConfigured')
                  : ''
            }
            placeholder={t('settingsOps.tts.baidu.secretPlaceholder')}
            onFocus={() => {
              if (config.has_baidu_secret_key && skDirty === null) setSkDirty('')
            }}
            onChange={(e) => setSkDirty(e.target.value)}
            onBlur={() => {
              if (skDirty !== null) {
                onUpdate({ baidu_secret_key: skDirty })
                setSkDirty(null)
              }
            }}
          />
        </Field>
      </div>

      <Field label={t('settingsOps.tts.baidu.voiceLabel')}>
        <Combobox
          value={String(config.baidu_voice)}
          options={(voices || []).map((voice) => ({
            value: String(voice.per),
            label: `${voice.name} · ${voice.style} · per=${voice.per}`,
          }))}
          placeholder={t('settingsOps.tts.baidu.voicePlaceholder')}
          onChange={(v) => {
            const n = Number(v.trim())
            if (Number.isFinite(n)) onUpdate({ baidu_voice: n })
          }}
          ariaLabel={t('settingsOps.tts.baidu.voiceAria')}
        />
      </Field>

      <div className="tts-v2-grid-3">
        <Field label={t('settingsOps.tts.baidu.speedLabel', { val: config.baidu_speed })}>
          <div className="tts-v2-slider-wrap">
            <input
              type="range"
              min={0}
              max={15}
              step={1}
              value={config.baidu_speed}
              onChange={(e) => onUpdate({ baidu_speed: Number(e.target.value) })}
            />
          </div>
        </Field>
        <Field label={t('settingsOps.tts.baidu.pitchLabel', { val: config.baidu_pitch })}>
          <div className="tts-v2-slider-wrap">
            <input
              type="range"
              min={0}
              max={15}
              step={1}
              value={config.baidu_pitch}
              onChange={(e) => onUpdate({ baidu_pitch: Number(e.target.value) })}
            />
          </div>
        </Field>
        <Field label={t('settingsOps.tts.baidu.volumeLabel', { val: config.baidu_volume })}>
          <div className="tts-v2-slider-wrap">
            <input
              type="range"
              min={0}
              max={15}
              step={1}
              value={config.baidu_volume}
              onChange={(e) => onUpdate({ baidu_volume: Number(e.target.value) })}
            />
          </div>
        </Field>
      </div>

      <MoreParamsToggle open={moreOpen} onToggle={() => setMoreOpen((v) => !v)} label={t('settingsOps.tts.baidu.moreToggle')} />

      {moreOpen && (
        <div className="tts-v2-more-box">
          <div className="tts-v2-grid-2">
            <Field label={t('settingsOps.tts.formatLabel')}>
              <select
                className="tts-v2-select"
                value={config.response_format}
                onChange={(e) =>
                  onUpdate({ response_format: e.target.value as TTSConfigView['response_format'] })
                }
              >
                <option value="mp3">{t('settingsOps.tts.formatMp3Rec')}</option>
                <option value="wav">{t('settingsOps.tts.formatWavLossless')}</option>
                <option value="pcm">{t('settingsOps.tts.formatPcmRaw')}</option>
              </select>
            </Field>
            <Field label={t('settingsOps.tts.baidu.cuidLabel')}>
              <input
                className="tts-v2-input"
                type="text"
                value={config.baidu_cuid}
                placeholder="liuruyan"
                onChange={(e) => onUpdate({ baidu_cuid: e.target.value })}
              />
            </Field>
          </div>
        </div>
      )}
    </div>
  )
}

function AliyunPanel({
  config,
  voices,
  emotions,
  onUpdate,
}: {
  config: TTSConfigView
  voices?: { voice: string; name: string; style: string; tags: string[] }[]
  emotions?: { value: string; label: string }[]
  onUpdate: (patch: TTSConfigUpdate) => void
}) {
  const { t } = useI18n()
  const [secretDirty, setSecretDirty] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)

  return (
    <div className="tts-v2-form">
      <div className="tts-v2-grid-2">
        <Field label="AccessKey ID">
          <input
            className="tts-v2-input"
            type="text"
            value={config.aliyun_access_key_id}
            placeholder="LTAIxxxxxxxxxxxxxxxx"
            onChange={(e) => onUpdate({ aliyun_access_key_id: e.target.value })}
          />
        </Field>
        <Field
          label="AccessKey Secret"
          statusOk={config.has_aliyun_access_key_secret ? t('settingsOps.common.configured') : undefined}
          statusWarn={!config.has_aliyun_access_key_secret ? t('settingsOps.common.notConfigured') : undefined}
        >
          <input
            className="tts-v2-input"
            type="password"
            value={
              secretDirty !== null
                ? secretDirty
                : config.has_aliyun_access_key_secret
                  ? t('settingsOps.common.maskedConfigured')
                  : ''
            }
            placeholder={t('settingsOps.tts.aliyun.secretPlaceholder')}
            onFocus={() => {
              if (config.has_aliyun_access_key_secret && secretDirty === null) setSecretDirty('')
            }}
            onChange={(e) => setSecretDirty(e.target.value)}
            onBlur={() => {
              if (secretDirty !== null) {
                onUpdate({ aliyun_access_key_secret: secretDirty })
                setSecretDirty(null)
              }
            }}
          />
        </Field>
      </div>

      <div className="tts-v2-grid-2">
        <Field label={t('settingsOps.tts.aliyun.appKeyLabel')}>
          <input
            className="tts-v2-input"
            type="text"
            value={config.aliyun_appkey}
            placeholder={t('settingsOps.tts.aliyun.appKeyPlaceholder')}
            onChange={(e) => onUpdate({ aliyun_appkey: e.target.value })}
          />
        </Field>
        <Field label={t('settingsOps.tts.regionLabel')}>
          <select
            className="tts-v2-select"
            value={config.aliyun_region}
            onChange={(e) => onUpdate({ aliyun_region: e.target.value })}
          >
            <option value="cn-shanghai">{t('settingsOps.tts.aliyun.regionShanghai')}</option>
            <option value="cn-beijing">{t('settingsOps.tts.aliyun.regionBeijing')}</option>
          </select>
        </Field>
      </div>

      <div className="tts-v2-grid-2">
        <Field label={t('settingsOps.tts.aliyun.voiceLabel')}>
          <Combobox
            value={config.aliyun_voice}
            options={(voices || []).map((voice) => ({
              value: voice.voice,
              label: `${voice.name} · ${voice.style} · ${voice.voice}`,
            }))}
            placeholder={t('settingsOps.tts.aliyun.voicePlaceholder')}
            onChange={(v) => onUpdate({ aliyun_voice: v })}
            ariaLabel={t('settingsOps.tts.aliyun.voiceAria')}
          />
        </Field>
        <Field label={t('settingsOps.tts.aliyun.emotionLabel')}>
          <Combobox
            value={config.aliyun_emotion}
            options={emotions || []}
            placeholder={t('settingsOps.tts.aliyun.emotionPlaceholder')}
            onChange={(v) => onUpdate({ aliyun_emotion: v })}
            ariaLabel={t('settingsOps.tts.aliyun.emotionAria')}
          />
        </Field>
      </div>

      <div className="tts-v2-grid-3">
        <Field label={t('settingsOps.tts.baidu.volumeLabel', { val: config.aliyun_volume })}>
          <div className="tts-v2-slider-wrap">
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={config.aliyun_volume}
              onChange={(e) => onUpdate({ aliyun_volume: Number(e.target.value) })}
            />
          </div>
        </Field>
        <Field label={t('settingsOps.tts.baidu.speedLabel', { val: config.aliyun_speech_rate })}>
          <div className="tts-v2-slider-wrap">
            <input
              type="range"
              min={-500}
              max={500}
              step={10}
              value={config.aliyun_speech_rate}
              onChange={(e) => onUpdate({ aliyun_speech_rate: Number(e.target.value) })}
            />
          </div>
        </Field>
        <Field label={t('settingsOps.tts.aliyun.pitchLabel', { val: config.aliyun_pitch_rate })}>
          <div className="tts-v2-slider-wrap">
            <input
              type="range"
              min={-500}
              max={500}
              step={10}
              value={config.aliyun_pitch_rate}
              onChange={(e) => onUpdate({ aliyun_pitch_rate: Number(e.target.value) })}
            />
          </div>
        </Field>
      </div>

      <MoreParamsToggle open={moreOpen} onToggle={() => setMoreOpen((v) => !v)} label={t('settingsOps.tts.aliyun.moreToggle')} />

      {moreOpen && (
        <div className="tts-v2-more-box">
          <div className="tts-v2-grid-2">
            <Field label={t('settingsOps.tts.aliyun.sampleRateLabel')}>
              <select
                className="tts-v2-select"
                value={config.aliyun_sample_rate}
                onChange={(e) => onUpdate({ aliyun_sample_rate: Number(e.target.value) })}
              >
                <option value={16000}>{t('settingsOps.tts.aliyun.sr16k')}</option>
                <option value={24000}>{t('settingsOps.tts.aliyun.sr24k')}</option>
                <option value={8000}>{t('settingsOps.tts.aliyun.sr8k')}</option>
              </select>
            </Field>
            <Field label={t('settingsOps.tts.formatLabel')}>
              <select
                className="tts-v2-select"
                value={config.response_format}
                onChange={(e) =>
                  onUpdate({ response_format: e.target.value as TTSConfigView['response_format'] })
                }
              >
                <option value="mp3">{t('settingsOps.tts.formatMp3Rec')}</option>
                <option value="wav">wav</option>
                <option value="pcm">pcm</option>
                <option value="opus">opus</option>
              </select>
            </Field>
          </div>
        </div>
      )}
    </div>
  )
}

function TencentPanel({
  config,
  onUpdate,
}: {
  config: TTSConfigView
  onUpdate: (patch: TTSConfigUpdate) => void
}) {
  const { t } = useI18n()
  const [skDirty, setSkDirty] = useState<string | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)

  return (
    <div className="tts-v2-form">
      <div className="tts-v2-grid-2">
        <Field label="SecretId">
          <input
            className="tts-v2-input"
            type="text"
            value={config.tencent_secret_id}
            placeholder={t('settingsOps.tts.tencent.secretIdPlaceholder')}
            onChange={(e) => onUpdate({ tencent_secret_id: e.target.value })}
          />
        </Field>
        <Field
          label="SecretKey"
          statusOk={config.has_tencent_secret_key ? t('settingsOps.common.configured') : undefined}
          statusWarn={!config.has_tencent_secret_key ? t('settingsOps.common.notConfigured') : undefined}
        >
          <input
            className="tts-v2-input"
            type="password"
            value={
              skDirty !== null
                ? skDirty
                : config.has_tencent_secret_key
                  ? t('settingsOps.common.maskedConfigured')
                  : ''
            }
            placeholder={t('settingsOps.tts.tencent.secretKeyPlaceholder')}
            onFocus={() => {
              if (config.has_tencent_secret_key && skDirty === null) setSkDirty('')
            }}
            onChange={(e) => setSkDirty(e.target.value)}
            onBlur={() => {
              if (skDirty !== null) {
                onUpdate({ tencent_secret_key: skDirty })
                setSkDirty(null)
              }
            }}
          />
        </Field>
      </div>

      <div className="tts-v2-grid-2">
        <Field label={t('settingsOps.tts.tencent.voiceLabel')}>
          <select
            className="tts-v2-select"
            value={config.tencent_voice_type}
            onChange={(e) => onUpdate({ tencent_voice_type: Number(e.target.value) })}
          >
            <option value={101001}>{t('settingsOps.tts.tencent.v101001')}</option>
            <option value={101002}>{t('settingsOps.tts.tencent.v101002')}</option>
            <option value={101003}>{t('settingsOps.tts.tencent.v101003')}</option>
            <option value={101008}>{t('settingsOps.tts.tencent.v101008')}</option>
            <option value={101009}>{t('settingsOps.tts.tencent.v101009')}</option>
            <option value={101050}>{t('settingsOps.tts.tencent.v101050')}</option>
            <option value={101051}>{t('settingsOps.tts.tencent.v101051')}</option>
          </select>
        </Field>
        <Field label={t('settingsOps.tts.regionLabel')}>
          <select
            className="tts-v2-select"
            value={config.tencent_region}
            onChange={(e) => onUpdate({ tencent_region: e.target.value })}
          >
            <option value="ap-guangzhou">{t('settingsOps.tts.tencent.regionGz')}</option>
            <option value="ap-beijing">{t('settingsOps.tts.tencent.regionBj')}</option>
            <option value="ap-shanghai">{t('settingsOps.tts.tencent.regionSh')}</option>
            <option value="ap-singapore">{t('settingsOps.tts.tencent.regionSg')}</option>
          </select>
        </Field>
      </div>

      <MoreParamsToggle open={moreOpen} onToggle={() => setMoreOpen((v) => !v)} label={t('settingsOps.tts.formatLabel')} />

      {moreOpen && (
        <div className="tts-v2-more-box">
          <Field label={t('settingsOps.tts.formatLabel')} hint={t('settingsOps.tts.tencent.formatHint')}>
            <select
              className="tts-v2-select"
              value={config.response_format}
              onChange={(e) =>
                onUpdate({ response_format: e.target.value as TTSConfigView['response_format'] })
              }
            >
              <option value="mp3">{t('settingsOps.tts.formatMp3Rec')}</option>
              <option value="wav">{t('settingsOps.tts.formatWavLossless')}</option>
              <option value="pcm">{t('settingsOps.tts.formatPcmRaw')}</option>
            </select>
          </Field>
        </div>
      )}
    </div>
  )
}

/* ── 一体化 Combobox ─────────────────────────────────────────── */

interface ComboboxOption {
  value: string
  label: ReactNode
}

function Combobox({
  value,
  options,
  placeholder,
  onChange,
  ariaLabel,
}: {
  value: string
  options: ComboboxOption[]
  placeholder?: string
  onChange: (v: string) => void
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
    const isExactMatch = options.some((o) => o.value.toLowerCase() === q)
    if (isExactMatch) return options
    return options.filter(
      (o) =>
        o.value.toLowerCase().includes(q) ||
        (typeof o.label === 'string' && o.label.toLowerCase().includes(q)),
    )
  }, [value, options])

  return (
    <div className="tts-combobox" ref={wrapRef}>
      <input
        ref={inputRef}
        className="tts-combobox-input tts-v2-combobox-input"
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
        onKeyDown={(e) => {
          if (e.key === 'Escape') setOpen(false)
          else if (e.key === 'ArrowDown' && hasOptions && !open) setOpen(true)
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
          aria-label={t('settingsOps.tts.comboboxAria')}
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
