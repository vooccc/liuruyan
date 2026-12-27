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

const MODEL_OPTIONS: Array<{ value: string; label: string; note: string }> = [
  {
    value: 'paraformer-realtime-v2',
    label: 'Paraformer v2 · 推荐',
    note: '阿里云百炼实时识别，中文准、延迟低、成熟稳定',
  },
  {
    value: 'fun-asr-realtime',
    label: 'Fun-ASR',
    note: '支持上下文热词增强，适合含专有名词的口述',
  },
  {
    value: 'qwen-audio-3.1-asr-flash-streaming',
    label: 'Qwen-Audio Flash',
    note: '千问流式语音识别，多语种自动检测',
  },
]

const ENGINE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'local', label: '本地 SenseVoice · 免 Key' },
  { value: 'dashscope', label: '云端 DashScope' },
]

const LANGUAGE_OPTIONS: Array<{ label: string; hints: string[]; desc: string }> = [
  { label: '自动检测', hints: [], desc: '中英混说或多语种场景推荐' },
  { label: '中文优先', hints: ['zh'], desc: '固定提示 zh，纯中文识别更稳定' },
  { label: '英文优先', hints: ['en'], desc: '固定提示 en，纯英文识别更稳定' },
]

export default function VoiceStreamSettingsPane() {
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
      setLoadErr('后端未响应（功能未挂载或服务未启动）')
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
        <Loader2 size={16} className="spin" /> 加载流式语音配置…
      </div>
    )
  }

  if (loadErr || !status) {
    return (
      <div className="tts-v2-state is-err">
        <AlertCircle size={16} /> {loadErr ?? '未知错误'}
        <button type="button" className="tts-v2-btn" onClick={refresh}>
          重试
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
            <h2>流式语音输入</h2>
            <p>麦克风边说边上屏；支持本地 SenseVoice 免 Key 离线或阿里云 DashScope 实时识别。</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          {saving ? (
            <span className="tts-v2-sync-pill">
              <Loader2 size={12} className="spin" /> 保存中
            </span>
          ) : saveErr ? (
            <span className="tts-v2-sync-pill is-err" title={saveErr}>
              <AlertCircle size={12} /> 保存失败
            </span>
          ) : enabled && status.available ? (
            <span className="tts-v2-sync-pill">
              <CheckCircle2 size={12} /> 已就绪
            </span>
          ) : (
            <span className="tts-v2-sync-pill">
              <CheckCircle2 size={12} /> 已同步
            </span>
          )}
          <label className="tts-v2-switch" title={enabled ? '点击关闭流式语音输入' : '点击开启流式语音输入'}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => void apply({ enabled: e.target.checked })}
            />
            <span className="tts-v2-switch-track" />
            <span className="tts-v2-switch-text">{enabled ? '已启用' : '已停用'}</span>
          </label>
        </div>
      </header>

      {!enabled ? (
        <div className="tts-v2-muted-note">
          流式语音输入当前已停用；开启后输入框麦克风将自动切为边说边出字模式，不可用时安全回退。
        </div>
      ) : (
        <>
          {/* ── 卡片 1：识别引擎与语种 ── */}
          <section className="tts-v2-card">
            <div className="tts-v2-engine-bar">
              <span className="tts-v2-card-title">识别引擎</span>
              <div className="tts-v2-provider-tabs" role="tablist" aria-label="流式识别引擎">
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
                    <CheckCircle2 size={14} /> 本地模型已就绪：{status.local.model}（全离线运行 · 隐私不出本机）
                  </span>
                ) : (
                  <>
                    <div className="tts-v2-status-line">
                      <span className="tts-v2-status-warn">
                        <AlertCircle size={14} />
                        本地模型未下载（约 230MB，下载一次永久离线，与语音转写共享）
                      </span>
                      {status.local.download?.phase !== 'downloading' && (
                        <button
                          type="button"
                          className="tts-v2-btn tts-v2-try-btn is-primary"
                          onClick={() => void handleDownloadModel()}
                        >
                          <Download size={13} />
                          {status.local.download?.phase === 'error' ? '重试下载' : '下载模型'}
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
                        <AlertCircle size={13} /> 下载失败：{status.local.download.error}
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
                  <span className="tts-v2-sub-title">实时识别模型</span>
                  <div className="tts-v2-seg" role="radiogroup" aria-label="DashScope 实时识别模型">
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
                  {currentDashModel.note} · 自动复用「模型服务」里的 DashScope API Key。
                </p>
              </div>
            )}

            <div className="tts-v2-card-divider" />

            <div className="tts-v2-row-between">
              <div>
                <div className="tts-v2-sub-title">默认语种</div>
                <div className="tts-v2-sub-desc">{currentLang.desc}</div>
              </div>
              <div className="tts-v2-seg" role="radiogroup" aria-label="识别语种偏好">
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
                  {status.reason} — 云端模式请在「模型服务」为 DashScope 配置 Key；本地模式请先完成模型下载。
                </span>
              </div>
            )}
          </section>

          {/* ── 卡片 2：LLM 纠错润色 ── */}
          <section className="tts-v2-card">
            <div className="tts-v2-row-between">
              <div>
                <div className="tts-v2-card-title">LLM 纠错润色</div>
                <div className="tts-v2-sub-desc">
                  原稿先上屏不等待，后台静默清理语气词、错别字与标点；失败自动保留原稿。
                </div>
              </div>
              <label className="tts-v2-switch">
                <input
                  type="checkbox"
                  checked={status.polish.enabled}
                  onChange={(e) => void apply({ polish_enabled: e.target.checked })}
                />
                <span className="tts-v2-switch-track" />
                <span className="tts-v2-switch-text">{status.polish.enabled ? '已开启' : '关闭'}</span>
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
                  <span>成稿替换规则（正则 / 专有名词纠错 · 进阶）</span>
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
      placeholder="纠错模型名"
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
            <span className="tts-v2-field-label">纠错服务商</span>
            <select
              className="tts-v2-select"
              value={status.polish.provider_id}
              onChange={(e) => void apply({ polish_provider_id: e.target.value })}
            >
              {providers.some((p) => p.id === status.polish.provider_id) ? null : (
                <option value={status.polish.provider_id}>{status.polish.provider_id}（当前）</option>
              )}
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.has_api_key ? '' : ' · 未配 Key'}
                </option>
              ))}
            </select>
          </div>
          <div className="tts-v2-field">
            <span className="tts-v2-field-label">纠错模型</span>
            {manualInput}
          </div>
        </div>
      ) : (
        <div className={curProvider && !curHasModels ? 'tts-v2-grid-2' : ''}>
          <div className="tts-v2-field">
            <span className="tts-v2-field-label">纠错模型</span>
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
                  {status.polish.provider_id} · {status.polish.model}（当前）
                </option>
              )}
              {providers.map((p) =>
                (p.models?.length ?? 0) > 0 ? (
                  <optgroup key={p.id} label={`${p.name}${p.has_api_key ? '' : ' · 未配 Key'}`}>
                    {p.models!.map((m) => (
                      <option key={`${p.id}::${m.id}`} value={`${p.id}::${m.id}`}>
                        {m.name || m.id}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  <option key={p.id} value={`${p.id}::`}>
                    {p.name}（无模型列表 · 手动输入）
                  </option>
                ),
              )}
            </select>
          </div>
          {curProvider && !curHasModels && (
            <div className="tts-v2-field">
              <span className="tts-v2-field-label">手动填写模型名</span>
              {manualInput}
            </div>
          )}
        </div>
      )}

      {curProvider && !curProvider.has_api_key && (
        <div className="tts-v2-warn-pill">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>Provider「{curProvider.name}」尚未配置 API Key，请前往「模型服务」填写，否则仅执行本地保守清理。</span>
        </div>
      )}
      {providers.length > 0 && !curProvider && (
        <div className="tts-v2-warn-pill">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>当前纠错 provider「{status.polish.provider_id}」未启用或已删除，请在上方重新选择。</span>
        </div>
      )}
      {!status.polish.has_api_key && !providers.length && (
        <div className="tts-v2-warn-pill">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>纠错 provider「{status.polish.provider_id}」未配 Key，当前仅运行本地保守清理。</span>
        </div>
      )}
    </>
  )
}

/**
 * RulesEditor：成稿替换规则编辑器（每行一条「模式 = 替换文本」，支持正则与 $1 捕获组）。
 */
function RulesEditor() {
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
        .catch(() => setContent('# 加载失败：后端未就绪，稍后重试'))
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
      setSavedMsg(`已保存（生效 ${n} 条）`)
      setDirty(false)
      setTimeout(() => setSavedMsg(''), 3000)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  if (content === null) {
    return <span className="tts-v2-field-hint">加载替换规则中…</span>
  }

  return (
    <div className="tts-v2-form">
      <span className="tts-v2-field-hint">
        每行一条「模式 = 替换文本」，支持正则与 <code>$1</code> 引用。识别结果先过规则再走 LLM，适合人名、单位符号等固定纠错（如 <code>毫安时 = mAh</code>）。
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
            {saving ? '保存中…' : '保存规则'}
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
