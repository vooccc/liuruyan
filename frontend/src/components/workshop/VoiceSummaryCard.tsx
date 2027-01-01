/**
 * VoiceSummaryCard — 嵌入「档案」页签的专属声线摘要卡 + 极简紧凑抽屉。
 *
 * - 收起态：一行展示当前生效引擎与音色 + 一键试听/停止 + 配置音色
 * - 展开态：极简三段式（引擎切换 + 全局语音设置直达 / 当前引擎核心项 / 单行试听与恢复全局）
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Loader2, PlayCircle, Square, Volume2 } from 'lucide-react'

import {
  blobToAudioURL,
  getAgentTTSOverride,
  getTTSConfig,
  testTTS,
  TTSAgentOverride,
  TTSConfigResponse,
} from '../../api/tts'
import CharacterWorkshopVoiceTab from '../CharacterWorkshopVoiceTab'
import { useI18n, type TranslationKey, type TranslationParams } from '../../i18n'

interface VoiceSummaryCardProps {
  mode: 'create' | 'edit'
  agentId?: string
  agentName?: string
  onOpenGlobalSettings?: () => void
}

const PROVIDER_LABEL_KEYS: Record<string, TranslationKey> = {
  openai_compat: 'workshop.voice.provider.openai',
  gptsovits_compat: 'workshop.voice.provider.gptsovits',
  tencent_compat: 'workshop.voice.provider.tencent',
  baidu_compat: 'workshop.voice.provider.baidu',
  aliyun_compat: 'workshop.voice.provider.aliyun',
}

type TranslateFn = (key: TranslationKey, params?: TranslationParams) => string

function summarizeVoice(
  override: TTSAgentOverride | null,
  globalCfg: TTSConfigResponse | null,
  t: TranslateFn,
): string {
  const hasOverride = Boolean(
    override &&
    Object.values(override).some(v => v !== undefined && v !== null && String(v).trim() !== ''),
  )
  const effectiveProvider = override?.provider_type || globalCfg?.config.provider_type || ''
  const providerKey = PROVIDER_LABEL_KEYS[effectiveProvider]
  const providerLabel = providerKey
    ? t(providerKey)
    : (effectiveProvider || t('workshop.voice.noEngineConfigured'))

  const resolveBaiduLabel = (per?: number) => {
    if (per === undefined || per === null) return ''
    const hit = globalCfg?.baidu_voices?.find(v => v.per === per)
    return hit ? hit.name : t('workshop.voice.voiceIdLabel', { id: per })
  }

  const resolveAliyunLabel = (voice?: string) => {
    if (!voice) return ''
    const hit = globalCfg?.aliyun_voices?.find(v => v.voice === voice)
    return hit ? hit.name : voice
  }

  if (!hasOverride) {
    let globalVoice = ''
    if (effectiveProvider === 'baidu_compat') {
      globalVoice = resolveBaiduLabel(globalCfg?.config.baidu_voice)
    } else if (effectiveProvider === 'aliyun_compat') {
      globalVoice = resolveAliyunLabel(globalCfg?.config.aliyun_voice)
    } else if (effectiveProvider === 'tencent_compat' && globalCfg?.config.tencent_voice_type) {
      globalVoice = t('workshop.voice.voiceIdLabel', { id: globalCfg.config.tencent_voice_type })
    } else if (effectiveProvider === 'openai_compat') {
      globalVoice = globalCfg?.config.voice || ''
    }
    return globalVoice
      ? t('workshop.voice.summaryFollowGlobalDetail', { provider: providerLabel, detail: globalVoice })
      : t('workshop.voice.followGlobalWithVal', { value: providerLabel })
  }

  let detail = ''
  if (effectiveProvider === 'baidu_compat') {
    detail = resolveBaiduLabel(override?.baidu_voice ?? globalCfg?.config.baidu_voice)
  } else if (effectiveProvider === 'aliyun_compat') {
    detail = resolveAliyunLabel(override?.aliyun_voice || globalCfg?.config.aliyun_voice)
  } else if (effectiveProvider === 'tencent_compat') {
    const vt = override?.tencent_voice_type ?? globalCfg?.config.tencent_voice_type
    detail = vt ? t('workshop.voice.voiceIdLabel', { id: vt }) : ''
  } else if (effectiveProvider === 'gptsovits_compat') {
    const ref = override?.gptsovits_refer_wav_path || ''
    detail = ref ? ref.split(/[\\/]/).pop() || t('workshop.voice.customRefAudio') : ''
  } else {
    detail = override?.voice || globalCfg?.config.voice || ''
  }

  return detail
    ? t('workshop.voice.summaryOverrideDetail', { provider: providerLabel, detail })
    : t('workshop.voice.summaryOverride', { provider: providerLabel })
}

export default function VoiceSummaryCard({
  mode,
  agentId,
  agentName,
  onOpenGlobalSettings,
}: VoiceSummaryCardProps) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [override, setOverride] = useState<TTSAgentOverride | null>(null)
  const [globalCfg, setGlobalCfg] = useState<TTSConfigResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [testing, setTesting] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [testErr, setTestErr] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const lastUrlRef = useRef<string | null>(null)

  const refreshSummary = useCallback(async () => {
    if (mode !== 'edit' || !agentId) return
    setLoading(true)
    try {
      const [ovRes, cfgRes] = await Promise.all([
        getAgentTTSOverride(agentId).catch(() => ({ agent_id: agentId, override: null })),
        getTTSConfig().catch(() => null),
      ])
      setOverride(ovRes.override || null)
      setGlobalCfg(cfgRes)
    } finally {
      setLoading(false)
    }
  }, [mode, agentId])

  useEffect(() => {
    void refreshSummary()
  }, [refreshSummary])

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

  function stopPreview() {
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current.currentTime = 0
    }
    setPlaying(false)
  }

  function handleToggleExpand() {
    const next = !expanded
    setExpanded(next)
    if (!next) {
      void refreshSummary()
    }
  }

  async function handleQuickPreview() {
    if (!agentId || testing) return
    if (playing) {
      stopPreview()
      return
    }
    setTesting(true)
    setTestErr(null)
    try {
      const sample = agentName
        ? t('workshop.voice.defaultSampleWithName', { name: agentName })
        : t('workshop.voice.defaultSample')
      const blob = await testTTS(sample, { agentId })
      if (lastUrlRef.current) URL.revokeObjectURL(lastUrlRef.current)
      const url = blobToAudioURL(blob)
      lastUrlRef.current = url
      if (!audioRef.current) {
        audioRef.current = new Audio()
        audioRef.current.onended = () => setPlaying(false)
        audioRef.current.onerror = () => setPlaying(false)
      }
      audioRef.current.src = url
      setPlaying(true)
      await audioRef.current.play()
    } catch (e: any) {
      setPlaying(false)
      setTestErr(e?.detail || e?.message || t('workshop.voice.previewFailedHint'))
    } finally {
      setTesting(false)
    }
  }

  if (mode === 'create' || !agentId) {
    return (
      <div className="ws-voice-card ws-voice-card--disabled">
        <div className="ws-voice-card-row">
          <div className="ws-voice-card-info">
            <Volume2 size={14} className="ws-voice-card-icon" />
            <span className="ws-voice-card-title">{t('workshop.voice.cardTitle')}</span>
            <span className="ws-voice-card-summary">{t('workshop.voice.createDisabledHint')}</span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={`ws-voice-card ${expanded ? 'expanded' : ''}`}>
      <div className="ws-voice-card-row">
        <div className="ws-voice-card-info">
          <Volume2 size={14} className="ws-voice-card-icon" />
          <span className="ws-voice-card-title">{t('workshop.voice.cardTitle')}</span>
          <span className="ws-voice-card-summary">
            {loading ? t('workshop.voice.reading') : summarizeVoice(override, globalCfg, t)}
          </span>
        </div>
        <div className="ws-voice-card-actions">
          <button
            type="button"
            className={`ws-subtle-btn ${playing ? 'active' : ''}`}
            onClick={() => void handleQuickPreview()}
            disabled={testing}
            title={playing ? t('workshop.voice.stopPreviewTitle') : t('workshop.voice.quickPreviewTitle')}
          >
            {testing ? (
              <Loader2 size={13} className="spin" />
            ) : playing ? (
              <Square size={11} fill="currentColor" />
            ) : (
              <PlayCircle size={13} />
            )}
            <span>{playing ? t('workshop.voice.stop') : t('workshop.voice.previewBtn')}</span>
          </button>
          <button
            type="button"
            className={`ws-subtle-btn ${expanded ? 'active' : ''}`}
            onClick={handleToggleExpand}
          >
            <span>{expanded ? t('workshop.collapse') : t('workshop.voice.configureBtn')}</span>
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
        </div>
      </div>

      {testErr && (
        <div className="ws-voice-card-err" onClick={() => setTestErr(null)}>
          {testErr}
        </div>
      )}

      {expanded && (
        <div className="ws-voice-drawer">
          <CharacterWorkshopVoiceTab
            agentId={agentId}
            agentName={agentName}
            onOverrideChange={(next) => setOverride(Object.keys(next).length > 0 ? next : null)}
            onOpenGlobalSettings={onOpenGlobalSettings}
          />
        </div>
      )}
    </div>
  )
}
