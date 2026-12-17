/**
 * VoiceSummaryCard — 嵌入「档案」页签的专属声线摘要卡 + 原地展开抽屉（Decision 1A）。
 *
 * - 收起态：一行展示当前音色（继承全局 / 自定义音色）+ 一键试听 + 展开详细配置
 * - 展开态：内嵌完整 CharacterWorkshopVoiceTab，并明示“音色修改实时生效”
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Loader2, PlayCircle, Volume2 } from 'lucide-react'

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
  const providerLabel = PROVIDER_LABELS[effectiveProvider] || effectiveProvider || '默认引擎'

  if (!hasOverride) {
    const globalVoice = globalCfg?.config.voice
    if (globalVoice) {
      return `继承全局默认（${providerLabel} · ${globalVoice}）`
    }
    return `继承全局默认（${providerLabel}）`
  }

  const detail = override?.voice || (override?.gptsovits_refer_wav_path ? '自定义参考音频' : '')
  return detail ? `专属覆盖（${providerLabel} · ${detail}）` : `专属覆盖（${providerLabel}）`
}

export default function VoiceSummaryCard({ mode, agentId, agentName }: VoiceSummaryCardProps) {
  const [expanded, setExpanded] = useState(false)
  const [override, setOverride] = useState<TTSAgentOverride | null>(null)
  const [globalCfg, setGlobalCfg] = useState<TTSConfigResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [testing, setTesting] = useState(false)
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
      if (lastUrlRef.current) {
        URL.revokeObjectURL(lastUrlRef.current)
        lastUrlRef.current = null
      }
    }
  }, [])

  function handleToggleExpand() {
    const next = !expanded
    setExpanded(next)
    if (!next) {
      // 收起时刷新摘要，反映刚才在 VoiceTab 里的即时修改
      void refreshSummary()
    }
  }

  async function handleQuickPreview() {
    if (!agentId || testing) return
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
      }
      audioRef.current.src = url
      await audioRef.current.play()
    } catch (e: any) {
      setTestErr(e?.detail || e?.message || '试听失败，请先确认全局或角色 TTS 已配置')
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
            className="ws-subtle-btn"
            onClick={() => void handleQuickPreview()}
            disabled={testing}
            title="使用当前角色生效音色试听一句"
          >
            {testing ? <Loader2 size={13} className="spin" /> : <PlayCircle size={13} />}
            <span>试听</span>
          </button>
          <button
            type="button"
            className={`ws-subtle-btn ${expanded ? 'active' : ''}`}
            onClick={handleToggleExpand}
          >
            <span>{expanded ? '收起配置' : '配置音色'}</span>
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
          <div className="ws-voice-drawer-note">
            <span>音色配置实时生效，无需点击右上角「保存」</span>
          </div>
          <CharacterWorkshopVoiceTab agentId={agentId} agentName={agentName} />
        </div>
      )}
    </div>
  )
}
