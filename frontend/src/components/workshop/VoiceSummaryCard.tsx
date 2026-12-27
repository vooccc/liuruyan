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

interface VoiceSummaryCardProps {
  mode: 'create' | 'edit'
  agentId?: string
  agentName?: string
  onOpenGlobalSettings?: () => void
}

const PROVIDER_LABELS: Record<string, string> = {
  openai_compat: 'OpenAI 兼容',
  gptsovits_compat: 'GPT-SoVITS',
  tencent_compat: '腾讯云',
  baidu_compat: '百度云',
  aliyun_compat: '阿里云',
}

function summarizeVoice(override: TTSAgentOverride | null, globalCfg: TTSConfigResponse | null): string {
  const hasOverride = Boolean(
    override &&
    Object.values(override).some(v => v !== undefined && v !== null && String(v).trim() !== ''),
  )
  const effectiveProvider = override?.provider_type || globalCfg?.config.provider_type || ''
  const providerLabel = PROVIDER_LABELS[effectiveProvider] || effectiveProvider || '未配置引擎'

  const resolveBaiduLabel = (per?: number) => {
    if (per === undefined || per === null) return ''
    const hit = globalCfg?.baidu_voices?.find(v => v.per === per)
    return hit ? hit.name : `音色 ${per}`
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
      globalVoice = `音色 ${globalCfg.config.tencent_voice_type}`
    } else if (effectiveProvider === 'openai_compat') {
      globalVoice = globalCfg?.config.voice || ''
    }
    return globalVoice ? `跟随全局（${providerLabel} · ${globalVoice}）` : `跟随全局（${providerLabel}）`
  }

  let detail = ''
  if (effectiveProvider === 'baidu_compat') {
    detail = resolveBaiduLabel(override?.baidu_voice ?? globalCfg?.config.baidu_voice)
  } else if (effectiveProvider === 'aliyun_compat') {
    detail = resolveAliyunLabel(override?.aliyun_voice || globalCfg?.config.aliyun_voice)
  } else if (effectiveProvider === 'tencent_compat') {
    const vt = override?.tencent_voice_type ?? globalCfg?.config.tencent_voice_type
    detail = vt ? `音色 ${vt}` : ''
  } else if (effectiveProvider === 'gptsovits_compat') {
    const ref = override?.gptsovits_refer_wav_path || ''
    detail = ref ? ref.split(/[\\/]/).pop() || '自定义参考音频' : ''
  } else {
    detail = override?.voice || globalCfg?.config.voice || ''
  }

  return detail ? `专属覆盖（${providerLabel} · ${detail}）` : `专属覆盖（${providerLabel}）`
}

export default function VoiceSummaryCard({
  mode,
  agentId,
  agentName,
  onOpenGlobalSettings,
}: VoiceSummaryCardProps) {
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
      const sample = agentName ? `你好，我是${agentName}。` : '你好，这是我的声音。'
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
      setTestErr(e?.detail || e?.message || '试听失败，请先在「设置 → 辅助功能 → 语音输出」确认引擎已配置')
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
            <span className="ws-voice-card-title">专属声线</span>
            <span className="ws-voice-card-summary">创建角色后即可配置专属音色与参考音频</span>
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
          <span className="ws-voice-card-title">专属声线</span>
          <span className="ws-voice-card-summary">
            {loading ? '读取中…' : summarizeVoice(override, globalCfg)}
          </span>
        </div>
        <div className="ws-voice-card-actions">
          <button
            type="button"
            className={`ws-subtle-btn ${playing ? 'active' : ''}`}
            onClick={() => void handleQuickPreview()}
            disabled={testing}
            title={playing ? '停止试听' : '使用当前角色生效音色试听一句'}
          >
            {testing ? (
              <Loader2 size={13} className="spin" />
            ) : playing ? (
              <Square size={11} fill="currentColor" />
            ) : (
              <PlayCircle size={13} />
            )}
            <span>{playing ? '停止' : '试听'}</span>
          </button>
          <button
            type="button"
            className={`ws-subtle-btn ${expanded ? 'active' : ''}`}
            onClick={handleToggleExpand}
          >
            <span>{expanded ? '收起' : '配置音色'}</span>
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
