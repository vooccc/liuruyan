/**
 * CharacterWorkshopVoiceTab — 人设工坊内嵌的极简三段式角色专属声线面板。
 *
 * 对应「设置 → 辅助功能 → 语音输出（TTS）」的全局引擎；此处只维护单角色的局部覆盖（tts_override），
 * 留空即跟随全局，修改自动实时保存。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  Play,
  RotateCcw,
  Square,
  Trash2,
  Upload,
} from 'lucide-react'

import {
  blobToAudioURL,
  deleteAgentReference,
  deleteAgentTTSOverride,
  getAgentReferenceUrl,
  getAgentTTSOverride,
  getTTSConfig,
  listAgentReferences,
  testTTS,
  TTSAgentOverride,
  TTSAgentReference,
  TTSConfigResponse,
  TTSProviderType,
  updateAgentTTSOverride,
  uploadAgentReference,
} from '../api/tts'
import { useI18n, type TranslationKey } from '../i18n'

interface VoiceTabProps {
  agentId: string
  agentName?: string
  onOverrideChange?: (next: TTSAgentOverride) => void
  onOpenGlobalSettings?: () => void
}

const PROVIDER_OPTIONS: Array<{ value: TTSProviderType; labelKey: TranslationKey }> = [
  { value: 'openai_compat', labelKey: 'workshop.voice.provider.openai' },
  { value: 'gptsovits_compat', labelKey: 'workshop.voice.provider.gptsovitsFull' },
  { value: 'baidu_compat', labelKey: 'workshop.voice.provider.baidu' },
  { value: 'aliyun_compat', labelKey: 'workshop.voice.provider.aliyun' },
  { value: 'tencent_compat', labelKey: 'workshop.voice.provider.tencent' },
]

export default function CharacterWorkshopVoiceTab({
  agentId,
  agentName,
  onOverrideChange,
  onOpenGlobalSettings,
}: VoiceTabProps) {
  const { t } = useI18n()
  const labelOfProvider = (providerType?: string) => {
    const hit = PROVIDER_OPTIONS.find((o) => o.value === providerType)
    return hit ? t(hit.labelKey) : t('workshop.voice.notConfigured')
  }

  const [draft, setDraft] = useState<TTSAgentOverride>({})
  const [globalCfg, setGlobalCfg] = useState<TTSConfigResponse | null>(null)
  const [refFiles, setRefFiles] = useState<TTSAgentReference[]>([])
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)

  // 紧凑自定义试听 & 参考音频小播放
  const [tryText, setTryText] = useState(() =>
    agentName
      ? t('workshop.voice.defaultSampleWithName', { name: agentName })
      : t('workshop.voice.defaultSample'),
  )
  const [testing, setTesting] = useState(false)
  const [playingKey, setPlayingKey] = useState<string | null>(null)
  const [actionErr, setActionErr] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const lastBlobUrlRef = useRef<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const refreshRefFiles = useCallback(async () => {
    try {
      const res = await listAgentReferences(agentId)
      setRefFiles(res.files)
    } catch {
      /* ignore */
    }
  }, [agentId])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setLoadErr(null)
    Promise.all([
      getAgentTTSOverride(agentId),
      getTTSConfig(),
      listAgentReferences(agentId),
    ])
      .then(([overrideRes, cfgRes, refsRes]) => {
        if (!alive) return
        setDraft(overrideRes.override || {})
        setGlobalCfg(cfgRes)
        setRefFiles(refsRes.files)
      })
      .catch((e) => {
        if (!alive) return
        setLoadErr(String(e?.message || e))
      })
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [agentId])

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause()
        audioRef.current = null
      }
      if (lastBlobUrlRef.current) {
        URL.revokeObjectURL(lastBlobUrlRef.current)
        lastBlobUrlRef.current = null
      }
    }
  }, [])

  const stopAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current.currentTime = 0
    }
    setPlayingKey(null)
  }, [])

  const playUrl = useCallback((url: string, key: string, isBlob = false) => {
    if (playingKey === key) {
      stopAudio()
      return
    }
    if (audioRef.current) {
      audioRef.current.pause()
    }
    if (isBlob) {
      if (lastBlobUrlRef.current) URL.revokeObjectURL(lastBlobUrlRef.current)
      lastBlobUrlRef.current = url
    }
    const audio = audioRef.current || new Audio()
    audioRef.current = audio
    audio.onended = () => setPlayingKey(null)
    audio.onerror = () => setPlayingKey(null)
    audio.src = url
    setPlayingKey(key)
    audio.play().catch(() => setPlayingKey(null))
  }, [playingKey, stopAudio])

  const updateField = useCallback(
    async <K extends keyof TTSAgentOverride>(key: K, value: TTSAgentOverride[K] | '') => {
      const nextDraft: TTSAgentOverride = { ...draft }
      if (value === '' || value === undefined) {
        delete nextDraft[key]
      } else {
        ;(nextDraft as Record<string, unknown>)[key as string] = value
      }
      setDraft(nextDraft)
      onOverrideChange?.(nextDraft)
      setSaving(true)
      setActionErr(null)
      try {
        const res = await updateAgentTTSOverride(agentId, { [key]: value === '' ? '' : value })
        if (res.override) {
          setDraft(res.override)
          onOverrideChange?.(res.override)
        }
      } catch (e: any) {
        setActionErr(String(e?.detail || e?.message || t('workshop.voice.saveOverrideFailed')))
      } finally {
        setSaving(false)
      }
    },
    [agentId, draft, onOverrideChange, t],
  )

  const handleClearAll = useCallback(async () => {
    setSaving(true)
    setActionErr(null)
    try {
      await deleteAgentTTSOverride(agentId)
      setDraft({})
      onOverrideChange?.({})
    } catch (e: any) {
      setActionErr(String(e?.detail || e?.message || t('workshop.voice.clearFailed')))
    } finally {
      setSaving(false)
    }
  }, [agentId, onOverrideChange, t])

  const handleUploadFile = useCallback(
    async (file: File) => {
      setSaving(true)
      setActionErr(null)
      try {
        const res = await uploadAgentReference(agentId, file)
        await updateField('gptsovits_refer_wav_path', res.rel_path)
        await refreshRefFiles()
      } catch (e: any) {
        setActionErr(t('workshop.voice.uploadFailed', { error: String(e?.detail || e?.message || e || '') }))
      } finally {
        setSaving(false)
      }
    },
    [agentId, refreshRefFiles, updateField, t],
  )

  const handleDeleteReference = useCallback(
    async (filename: string) => {
      setSaving(true)
      setActionErr(null)
      try {
        await deleteAgentReference(agentId, filename)
        if (draft.gptsovits_refer_wav_path === `./tts/${filename}`) {
          await updateField('gptsovits_refer_wav_path', '')
        }
        await refreshRefFiles()
      } catch (e: any) {
        setActionErr(t('workshop.voice.deleteFailed', { error: String(e?.detail || e?.message || e || '') }))
      } finally {
        setSaving(false)
      }
    },
    [agentId, draft.gptsovits_refer_wav_path, refreshRefFiles, updateField, t],
  )

  const handleTest = useCallback(async () => {
    if (playingKey === '__preview__') {
      stopAudio()
      return
    }
    if (!tryText.trim()) return
    setTesting(true)
    setActionErr(null)
    try {
      const blob = await testTTS(tryText.trim(), { agentId })
      const url = blobToAudioURL(blob)
      playUrl(url, '__preview__', true)
    } catch (e: any) {
      setActionErr(String(e?.detail || e?.message || e))
    } finally {
      setTesting(false)
    }
  }, [agentId, playUrl, playingKey, stopAudio, tryText])

  if (loading) {
    return <div className="ws-voice-panel-loading">{t('workshop.voice.loading')}</div>
  }
  if (loadErr) {
    return (
      <div className="ws-voice-panel-err">
        <AlertCircle size={13} />
        <span>{t('workshop.voice.loadFailed', { error: loadErr || '' })}</span>
      </div>
    )
  }

  const effectiveProvider: TTSProviderType =
    draft.provider_type || globalCfg?.config.provider_type || 'openai_compat'
  const hasOverrideKeys = Object.keys(draft).length > 0

  // 百度音色辅助
  const baiduVoices = globalCfg?.baidu_voices || []
  const baiduPresetIds = new Set(baiduVoices.map((v) => v.per))
  const baiduIsCustom =
    draft.baidu_voice !== undefined && !baiduPresetIds.has(draft.baidu_voice)
  const baiduGlobalLabel = (() => {
    const gid = globalCfg?.config.baidu_voice
    const hit = baiduVoices.find((v) => v.per === gid)
    return hit ? hit.name : t('workshop.voice.voiceIdLabel', { id: gid ?? 0 })
  })()

  // 阿里云音色辅助
  const aliyunVoices = globalCfg?.aliyun_voices || []
  const aliyunEmotions = globalCfg?.aliyun_emotions || []
  const aliyunPresetIds = new Set(aliyunVoices.map((v) => v.voice))
  const aliyunIsCustom = Boolean(draft.aliyun_voice && !aliyunPresetIds.has(draft.aliyun_voice))
  const aliyunGlobalLabel = (() => {
    const gid = globalCfg?.config.aliyun_voice || 'xiaoyun'
    const hit = aliyunVoices.find((v) => v.voice === gid)
    return hit ? hit.name : gid
  })()

  // OpenAI 推荐候选
  const openaiVoices = Object.values(globalCfg?.recommended_voices || {}).flat()
  const uniqueOpenaiVoices = Array.from(new Set(openaiVoices))

  // GPT-SoVITS 路径辅助
  const selectedRel = draft.gptsovits_refer_wav_path || ''
  const usingExternal =
    selectedRel.length > 0 && !selectedRel.startsWith('./tts/') && !selectedRel.startsWith('.\\tts\\')

  return (
    <div className="ws-voice-panel">
      {/* ── Row 1：引擎选择 + 自动保存态 + 全局语音设置直达 ── */}
      <div className="ws-voice-panel-top">
        <div className="ws-voice-engine-wrap">
          <label className="ws-voice-inline-label" htmlFor={`ws-voice-engine-${agentId}`}>
            {t('workshop.voice.engineLabel')}
          </label>
          <select
            id={`ws-voice-engine-${agentId}`}
            className="form-input ws-voice-compact-select"
            value={draft.provider_type || ''}
            onChange={(e) => void updateField('provider_type', (e.target.value || '') as TTSProviderType | '')}
          >
            <option value="">{t('workshop.voice.followGlobalWithVal', { value: labelOfProvider(globalCfg?.config.provider_type) })}</option>
            {PROVIDER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{t(opt.labelKey)}</option>
            ))}
          </select>
          {saving && (
            <span className="ws-voice-save-state">
              <Loader2 size={11} className="spin" />
              <span>{t('workshop.voice.synced')}</span>
            </span>
          )}
        </div>
        {onOpenGlobalSettings && (
          <button
            type="button"
            className="ws-link-btn ws-voice-global-link"
            onClick={onOpenGlobalSettings}
            title={t('workshop.voice.openGlobalSettingsTitle')}
          >
            <span>{t('workshop.voice.globalSettingsLink')}</span>
            <ExternalLink size={11} />
          </button>
        )}
      </div>

      {/* ── Row 2：按当前生效引擎只露核心 1~2 项 ── */}
      <div className="ws-voice-panel-body">
        {effectiveProvider === 'baidu_compat' && (
          <div className="ws-voice-grid-2">
            <div className="ws-voice-field">
              <label className="ws-voice-field-label">{t('workshop.voice.baiduVoice')}</label>
              <select
                className="form-input ws-voice-compact-select"
                value={draft.baidu_voice === undefined ? '' : (baiduIsCustom ? '__custom__' : String(draft.baidu_voice))}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === '') void updateField('baidu_voice', '')
                  else if (v !== '__custom__') void updateField('baidu_voice', Number(v))
                }}
              >
                <option value="">{t('workshop.voice.followGlobalWithVal', { value: baiduGlobalLabel || '' })}</option>
                {baiduVoices.map((v) => (
                  <option key={v.per} value={String(v.per)}>
                    {v.name}{v.style ? ` · ${v.style}` : ''}
                  </option>
                ))}
                {baiduIsCustom && <option value="__custom__">{t('workshop.voice.customId', { id: draft.baidu_voice ?? '' })}</option>}
              </select>
            </div>
            <div className="ws-voice-field">
              <label className="ws-voice-field-label">
                {t('workshop.voice.baiduSpeed', { speed: draft.baidu_speed ?? globalCfg?.config.baidu_speed ?? 5 })}
              </label>
              <div className="ws-voice-slider-row">
                <input
                  type="range"
                  min={0}
                  max={15}
                  step={1}
                  value={draft.baidu_speed ?? globalCfg?.config.baidu_speed ?? 5}
                  onChange={(e) => void updateField('baidu_speed', Number(e.target.value))}
                />
              </div>
            </div>
          </div>
        )}

        {effectiveProvider === 'aliyun_compat' && (
          <div className="ws-voice-grid-2">
            <div className="ws-voice-field">
              <label className="ws-voice-field-label">{t('workshop.voice.aliyunVoice')}</label>
              <select
                className="form-input ws-voice-compact-select"
                value={draft.aliyun_voice === undefined ? '' : (aliyunIsCustom ? '__custom__' : draft.aliyun_voice)}
                onChange={(e) => {
                  const v = e.target.value
                  if (v === '') void updateField('aliyun_voice', '')
                  else if (v !== '__custom__') void updateField('aliyun_voice', v)
                }}
              >
                <option value="">{t('workshop.voice.followGlobalWithVal', { value: aliyunGlobalLabel || '' })}</option>
                {aliyunVoices.map((v) => (
                  <option key={v.voice} value={v.voice}>
                    {v.name}{v.style ? ` · ${v.style}` : ''}
                  </option>
                ))}
                {aliyunIsCustom && <option value="__custom__">{t('workshop.voice.customVal', { value: draft.aliyun_voice || '' })}</option>}
              </select>
            </div>
            <div className="ws-voice-field">
              <label className="ws-voice-field-label">{t('workshop.voice.aliyunEmotion')}</label>
              <select
                className="form-input ws-voice-compact-select"
                value={draft.aliyun_emotion || ''}
                onChange={(e) => void updateField('aliyun_emotion', e.target.value || '')}
              >
                <option value="">{t('workshop.voice.followGlobal')}</option>
                {aliyunEmotions
                  .filter((opt) => opt.value)
                  .map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
              </select>
            </div>
          </div>
        )}

        {effectiveProvider === 'tencent_compat' && (
          <div className="ws-voice-field">
            <label className="ws-voice-field-label">{t('workshop.voice.tencentVoiceType')}</label>
            <input
              className="form-input ws-voice-compact-input"
              type="number"
              value={draft.tencent_voice_type ?? ''}
              placeholder={t('workshop.voice.followGlobalWithVal', { value: globalCfg?.config.tencent_voice_type ?? 101001 })}
              onChange={(e) => {
                const raw = e.target.value.trim()
                void updateField('tencent_voice_type', raw ? Number(raw) : '')
              }}
            />
          </div>
        )}

        {effectiveProvider === 'openai_compat' && (
          <>
            <div className="ws-voice-grid-2">
              <div className="ws-voice-field">
                <label className="ws-voice-field-label">{t('workshop.voice.openaiVoice')}</label>
                <input
                  className="form-input ws-voice-compact-input"
                  type="text"
                  list={`ws-openai-voices-${agentId}`}
                  value={draft.voice || ''}
                  placeholder={t('workshop.voice.followGlobalWithVal', { value: globalCfg?.config.voice || 'alloy' })}
                  onChange={(e) => void updateField('voice', e.target.value || '')}
                />
                {uniqueOpenaiVoices.length > 0 && (
                  <datalist id={`ws-openai-voices-${agentId}`}>
                    {uniqueOpenaiVoices.map((v) => (
                      <option key={v} value={v} />
                    ))}
                  </datalist>
                )}
              </div>
              <div className="ws-voice-field">
                <label className="ws-voice-field-label">{t('workshop.voice.openaiModel')}</label>
                <input
                  className="form-input ws-voice-compact-input"
                  type="text"
                  value={draft.model || ''}
                  placeholder={t('workshop.voice.followGlobalWithVal', { value: globalCfg?.config.model || 'tts-1' })}
                  onChange={(e) => void updateField('model', e.target.value || '')}
                />
              </div>
            </div>
            <div className="ws-voice-field">
              <label className="ws-voice-field-label">
                {t('workshop.voice.openaiSpeed', { speed: (draft.speed ?? globalCfg?.config.speed ?? 1.0).toFixed(2) })}
              </label>
              <div className="ws-voice-slider-row">
                <input
                  type="range"
                  min={0.25}
                  max={4.0}
                  step={0.05}
                  value={draft.speed ?? globalCfg?.config.speed ?? 1.0}
                  onChange={(e) => void updateField('speed', Number(e.target.value))}
                />
              </div>
            </div>
          </>
        )}

        {effectiveProvider === 'gptsovits_compat' && (
          <div className="ws-voice-sovits-wrap">
            <div className="ws-voice-ref-head">
              <span className="ws-voice-field-label">{t('workshop.voice.sovitsRefLabel')}</span>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*,.wav,.mp3,.ogg,.flac,.m4a"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) {
                    void handleUploadFile(f)
                    e.target.value = ''
                  }
                }}
              />
              <button
                type="button"
                className="ws-link-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={11} />
                <span>{t('workshop.voice.uploadAudio')}</span>
              </button>
            </div>

            {refFiles.length === 0 ? (
              <div className="ws-voice-empty-ref">
                {t('workshop.voice.emptyRef')}
              </div>
            ) : (
              <div className="ws-voice-ref-list">
                {refFiles.map((f) => {
                  const checked = selectedRel === f.rel_path
                  const refKey = `ref:${f.filename}`
                  const isPlayingThis = playingKey === refKey
                  return (
                    <div key={f.filename} className={`ws-voice-ref-row ${checked ? 'is-active' : ''}`}>
                      <button
                        type="button"
                        className="ws-voice-ref-pick"
                        onClick={() => void updateField('gptsovits_refer_wav_path', `./tts/${f.filename}`)}
                      >
                        <span className={`ws-voice-radio-dot ${checked ? 'is-checked' : ''}`} />
                        <span className="ws-voice-ref-name">{f.filename}</span>
                        <span className="ws-voice-ref-size">{(f.size / 1024).toFixed(0)} KB</span>
                      </button>
                      <button
                        type="button"
                        className="ws-voice-icon-btn"
                        title={isPlayingThis ? t('workshop.voice.stopPlay') : t('workshop.voice.previewRef')}
                        onClick={() => playUrl(getAgentReferenceUrl(agentId, f.filename), refKey, false)}
                      >
                        {isPlayingThis ? <Square size={10} fill="currentColor" /> : <Play size={11} />}
                      </button>
                      <button
                        type="button"
                        className="ws-voice-icon-btn is-danger"
                        title={t('workshop.voice.deleteRefTitle')}
                        onClick={() => void handleDeleteReference(f.filename)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  )
                })}
              </div>
            )}

            <button
              type="button"
              className="ws-voice-adv-toggle"
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <span>{t('workshop.voice.advancedParams')}</span>
              {advancedOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>

            {advancedOpen && (
              <div className="ws-voice-adv-box">
                <div className="ws-voice-grid-2">
                  <div className="ws-voice-field">
                    <label className="ws-voice-field-label">{t('workshop.voice.baseUrl')}</label>
                    <input
                      className="form-input ws-voice-compact-input"
                      type="text"
                      value={draft.gptsovits_base_url || ''}
                      placeholder={t('workshop.voice.followGlobalWithVal', { value: globalCfg?.config.gptsovits_base_url || 'http://127.0.0.1:9880' })}
                      onChange={(e) => void updateField('gptsovits_base_url', e.target.value || '')}
                    />
                  </div>
                  <div className="ws-voice-field">
                    <label className="ws-voice-field-label">{t('workshop.voice.textLang')}</label>
                    <select
                      className="form-input ws-voice-compact-select"
                      value={draft.gptsovits_text_lang || ''}
                      onChange={(e) => void updateField('gptsovits_text_lang', e.target.value || '')}
                    >
                      <option value="">{t('workshop.voice.followGlobalWithVal', { value: globalCfg?.config.gptsovits_text_lang || 'zh' })}</option>
                      <option value="zh">{t('workshop.voice.langZh')}</option>
                      <option value="ja">{t('workshop.voice.langJa')}</option>
                      <option value="en">{t('workshop.voice.langEn')}</option>
                    </select>
                  </div>
                </div>
                <div className="ws-voice-field">
                  <label className="ws-voice-field-label">{t('workshop.voice.promptTextLabel')}</label>
                  <input
                    className="form-input ws-voice-compact-input"
                    type="text"
                    value={draft.gptsovits_prompt_text || ''}
                    placeholder={t('workshop.voice.followGlobalWithVal', { value: globalCfg?.config.gptsovits_prompt_text || t('workshop.voice.notFilled') })}
                    onChange={(e) => void updateField('gptsovits_prompt_text', e.target.value || '')}
                  />
                </div>
                <div className="ws-voice-field">
                  <label className="ws-voice-field-label">{t('workshop.voice.externalPathLabel')}</label>
                  <input
                    className="form-input ws-voice-compact-input"
                    type="text"
                    value={usingExternal ? selectedRel : ''}
                    placeholder={t('workshop.voice.externalPathPlaceholder')}
                    onChange={(e) => void updateField('gptsovits_refer_wav_path', e.target.value || '')}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {actionErr && (
        <div className="ws-voice-panel-err" onClick={() => setActionErr(null)}>
          <AlertCircle size={12} />
          <span>{actionErr}</span>
        </div>
      )}

      {/* ── Row 3：单行紧凑试听 + 一键恢复跟随全局 ── */}
      <div className="ws-voice-panel-footer">
        <div className="ws-voice-try-row">
          <input
            className="form-input ws-voice-try-input"
            type="text"
            maxLength={200}
            value={tryText}
            onChange={(e) => setTryText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleTest()
              }
            }}
            placeholder={t('workshop.voice.tryPlaceholder')}
          />
          <button
            type="button"
            className={`ws-subtle-btn ${playingKey === '__preview__' ? 'active' : ''}`}
            onClick={() => void handleTest()}
            disabled={testing || (!tryText.trim() && playingKey !== '__preview__')}
          >
            {testing ? (
              <Loader2 size={12} className="spin" />
            ) : playingKey === '__preview__' ? (
              <Square size={10} fill="currentColor" />
            ) : (
              <Play size={11} />
            )}
            <span>{testing ? t('workshop.voice.synthesizing') : playingKey === '__preview__' ? t('workshop.voice.stop') : t('workshop.voice.tryVoice')}</span>
          </button>
        </div>

        {hasOverrideKeys && (
          <button
            type="button"
            className="ws-voice-reset-link"
            onClick={() => void handleClearAll()}
            disabled={saving}
            title={t('workshop.voice.resetTitle')}
          >
            <RotateCcw size={11} />
            <span>{t('workshop.voice.resetToGlobal')}</span>
          </button>
        )}
      </div>
    </div>
  )
}
