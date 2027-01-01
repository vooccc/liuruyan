import './EmbeddingSettings.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Brain,
  CheckCircle2,
  ChevronDown,
  Database,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
  Zap,
} from 'lucide-react'
import {
  getEmbeddingConfig,
  getEmbeddingStats,
  reindexEmbeddingBucketStream,
  testEmbedding,
  updateEmbeddingConfig,
  type EmbeddingBucketStats,
  type EmbeddingConfig,
  type EmbeddingConfigResponse,
  type EmbeddingEligibleProvider,
  type EmbeddingStatsResponse,
  type EmbeddingTestResult,
} from '../../api/embedding'
import { useI18n } from '../../i18n'

/**
 * 设置 → 长期记忆（Embedding 向量语义检索，v2 极简卡片布局）。
 *
 * 1 行顶栏（向量数徽章 + 实时启用开关）+ 2 张主卡（向量服务配置 / 向量库总览），
 * 与辅助功能下的 TTSPane / 流式语音 / 语音转写保持一致的视觉密度与质感。
 */
export default function EmbeddingSettings() {
  const { t } = useI18n()
  const [data, setData] = useState<EmbeddingConfigResponse | null>(null)
  const [stats, setStats] = useState<EmbeddingStatsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)

  // 表单本地缓冲（dim / model / key 改动涉及向量空间，需显式保存；enabled 开关即时生效）
  const [draft, setDraft] = useState<Partial<EmbeddingConfig>>({})
  const [showApiKey, setShowApiKey] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<EmbeddingTestResult | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const [cfg, st] = await Promise.all([getEmbeddingConfig(), getEmbeddingStats()])
      setData(cfg)
      setStats(st)
      setDraft({
        enabled: cfg.config.enabled,
        provider: cfg.config.provider,
        model: cfg.config.model,
        base_url: cfg.config.base_url,
        api_key: cfg.config.api_key,
        dim: cfg.config.dim,
        timeout: cfg.config.timeout,
        cache_size: cfg.config.cache_size,
      })
    } catch (e) {
      setLoadErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const toggleEnabled = useCallback(
    async (next: boolean) => {
      if (!data) return
      setSaving(true)
      setSaveErr(null)
      try {
        const result = await updateEmbeddingConfig({ enabled: next })
        setData((prev) => (prev ? { ...prev, config: result.config } : prev))
        setDraft((prev) => ({ ...prev, enabled: next }))
      } catch (e) {
        setSaveErr(e instanceof Error ? e.message : String(e))
      } finally {
        setSaving(false)
      }
    },
    [data],
  )

  const saveDraft = useCallback(async () => {
    if (!data) return
    setSaving(true)
    setSaveErr(null)
    try {
      const result = await updateEmbeddingConfig(draft)
      setData((prev) => (prev ? { ...prev, config: result.config } : prev))
      const newStats = await getEmbeddingStats()
      setStats(newStats)
    } catch (e) {
      setSaveErr(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [data, draft])

  const runTest = useCallback(async () => {
    setTesting(true)
    setTestResult(null)
    try {
      const result = await testEmbedding({
        model: draft.model,
        base_url: draft.base_url,
        api_key: draft.api_key,
        dim: draft.dim,
        timeout: draft.timeout,
      })
      setTestResult(result)
    } catch (e) {
      setTestResult({
        ok: false,
        dim: 0,
        expected_dim: draft.dim ?? 0,
        elapsed_ms: 0,
        error: e instanceof Error ? e.message : String(e),
      })
    } finally {
      setTesting(false)
    }
  }, [draft])

  const applyProvider = useCallback((p: EmbeddingEligibleProvider) => {
    const next: Partial<EmbeddingConfig> = {
      provider: p.id,
      base_url: p.base_url,
    }
    if (p.recommended) {
      next.model = p.recommended.model
      next.dim = p.recommended.dim
    }
    setDraft((prev) => ({ ...prev, ...next }))
    setTestResult(null)
  }, [])

  const hasUnsaved = useMemo(() => {
    if (!data) return false
    const keys: Array<keyof EmbeddingConfig> = [
      'provider', 'model', 'base_url', 'api_key', 'dim', 'timeout', 'cache_size',
    ]
    return keys.some((k) => (draft[k] ?? '') !== ((data.config[k] as unknown as string | number) ?? ''))
  }, [draft, data])

  if (loading) {
    return (
      <div className="tts-v2-state">
        <Loader2 size={16} className="spin" />
        <span>{t('settingsOps.emb.loading')}</span>
      </div>
    )
  }

  if (loadErr || !data) {
    return (
      <div className="tts-v2-state is-err">
        <AlertCircle size={16} />
        <span>{t('settingsOps.common.loadFailedDetail', { err: loadErr ?? t('settingsOps.common.unknownError') })}</span>
        <button type="button" className="tts-v2-btn" onClick={refresh}>
          {t('settingsOps.common.retry')}
        </button>
      </div>
    )
  }

  const cfg = data.config
  const isReady = cfg.enabled && cfg.has_api_key && !!cfg.model && cfg.dim > 0
  const totalVectors = stats?.total_vectors ?? 0

  return (
    <div className="tts-v2 embedding-v2">
      {/* ── 紧凑顶栏：标题 + 状态徽章 + 实时总开关 ── */}
      <header className="tts-v2-head">
        <div className="tts-v2-head-left">
          <span className="tts-v2-head-icon">
            <Brain size={17} />
          </span>
          <div>
            <h2>{t('settingsOps.emb.title')}</h2>
            <p>{t('settingsOps.emb.desc')}</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          <span className="embedding-v2-stat-pill">
            <Database size={12} /> {t('settingsOps.emb.vectorCount', { count: totalVectors.toLocaleString() })}
          </span>
          {isReady && (
            <span className="embedding-v2-stat-pill ok">
              <Sparkles size={12} /> {shortModel(cfg.model)} · {cfg.dim}d
            </span>
          )}
          <label className="tts-v2-switch" title={cfg.enabled ? t('settingsOps.emb.switchOnTitle') : t('settingsOps.emb.switchOffTitle')}>
            <input
              type="checkbox"
              checked={cfg.enabled}
              disabled={saving}
              onChange={(e) => void toggleEnabled(e.target.checked)}
            />
            <span className="tts-v2-switch-track" />
            <span className="tts-v2-switch-text">{cfg.enabled ? t('settingsOps.common.enabled') : t('settingsOps.emb.notEnabled')}</span>
          </label>
        </div>
      </header>

      {/* ── 卡片 1：服务商与连接配置（融合快捷选择 + 2 列网格 + 单行测试/保存栏）── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <span className="tts-v2-card-title">{t('settingsOps.emb.cardConfigTitle')}</span>
          {data.eligible_providers.length === 0 ? (
            <span className="tts-v2-field-hint">
              {t('settingsOps.emb.noProviderLead')} <strong>{t('settingsOps.emb.noProviderStrong')}</strong> {t('settingsOps.emb.noProviderTail')}
            </span>
          ) : (
            <span className="tts-v2-field-hint">{t('settingsOps.emb.hasProviderHint')}</span>
          )}
        </div>

        {data.eligible_providers.length > 0 && (
          <ProviderSelect
            providers={data.eligible_providers}
            selectedId={draft.provider ?? null}
            onSelect={applyProvider}
          />
        )}

        <div className="tts-v2-form">
          <div className="tts-v2-grid-2">
            <div className="tts-v2-field">
              <span className="tts-v2-field-label">{t('settingsOps.emb.baseUrlLabel')}</span>
              <input
                className="tts-v2-input"
                type="text"
                placeholder="https://api.siliconflow.cn/v1"
                value={draft.base_url ?? ''}
                onChange={(e) => setDraft((p) => ({ ...p, base_url: e.target.value }))}
              />
            </div>

            <div className="tts-v2-field">
              <span className="tts-v2-field-label">API Key</span>
              <div className="tts-v2-input-group">
                <input
                  className="tts-v2-input"
                  type={showApiKey ? 'text' : 'password'}
                  placeholder="sk-..."
                  value={draft.api_key ?? ''}
                  onChange={(e) => setDraft((p) => ({ ...p, api_key: e.target.value }))}
                />
                <button
                  type="button"
                  className="tts-v2-icon-btn"
                  onClick={() => setShowApiKey((v) => !v)}
                  title={showApiKey ? t('settingsOps.common.hide') : t('settingsOps.common.show')}
                >
                  {showApiKey ? <Eye size={14} /> : <EyeOff size={14} />}
                </button>
              </div>
            </div>
          </div>

          <div className="embedding-v2-model-row">
            <div className="tts-v2-field">
              <span className="tts-v2-field-label">{t('settingsOps.emb.modelLabel')}</span>
              <input
                className="tts-v2-input"
                type="text"
                placeholder="BAAI/bge-m3 / text-embedding-3-small"
                value={draft.model ?? ''}
                onChange={(e) => setDraft((p) => ({ ...p, model: e.target.value }))}
              />
            </div>

            <div className="tts-v2-field">
              <span className="tts-v2-field-label">{t('settingsOps.emb.dimLabel')}</span>
              <input
                className="tts-v2-input embedding-v2-dim-input"
                type="number"
                min={1}
                placeholder="1024"
                value={draft.dim || ''}
                onChange={(e) =>
                  setDraft((p) => ({ ...p, dim: Number(e.target.value) || 0 }))
                }
              />
            </div>
          </div>
        </div>

        {/* ── 卡片底部单行动作栏：左测连通 + 右保存 ── */}
        <div className="embedding-v2-action-bar">
          <div className="embedding-v2-action-left">
            <button
              type="button"
              className="tts-v2-btn"
              onClick={runTest}
              disabled={testing || !draft.base_url || !draft.api_key || !draft.model || !draft.dim}
            >
              {testing ? <Loader2 size={13} className="spin" /> : <Zap size={13} />}
              {t('settingsOps.emb.testBtn')}
            </button>
            {testResult && (
              <TestResultPill
                result={testResult}
                onAutoFixDim={(d) => setDraft((p) => ({ ...p, dim: d }))}
              />
            )}
          </div>

          <div className="embedding-v2-action-right">
            {saveErr && (
              <span className="tts-v2-sync-pill is-err" title={saveErr}>
                <AlertCircle size={12} /> {saveErr}
              </span>
            )}
            <button
              type="button"
              className={`tts-v2-btn tts-v2-try-btn ${hasUnsaved ? 'is-primary' : ''}`}
              disabled={saving || !hasUnsaved}
              onClick={saveDraft}
            >
              {saving ? <Loader2 size={13} className="spin" /> : null}
              {hasUnsaved ? t('settingsOps.common.saveConfig') : t('settingsOps.common.synced')}
            </button>
          </div>
        </div>
      </section>

      {/* ── 卡片 2：向量库总览 ── */}
      {stats && stats.buckets.length > 0 ? (
        <section className="tts-v2-card">
          <div className="tts-v2-row-between">
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="tts-v2-card-title">{t('settingsOps.emb.cardBucketsTitle')}</span>
              <span className="tts-v2-field-hint">{t('settingsOps.emb.bucketsCount', { count: stats.buckets.length })}</span>
            </div>
            <button
              type="button"
              className="tts-v2-btn embedding-btn-mini"
              onClick={() => void refresh()}
              title={t('settingsOps.emb.refreshStatsTitle')}
            >
              <RefreshCw size={12} />
              {t('settingsOps.common.refresh')}
            </button>
          </div>
          <BucketDashboard
            buckets={stats.buckets}
            totalVectors={stats.total_vectors}
            isReady={isReady}
            onAfterReindex={refresh}
          />
        </section>
      ) : stats && cfg.enabled ? (
        <div className="tts-v2-muted-note">
          <Database size={13} style={{ verticalAlign: -2, marginRight: 6 }} />
          {t('settingsOps.emb.emptyVectorsNote')}
        </div>
      ) : null}
    </div>
  )
}

/* ========================================================================
   子组件
   ======================================================================== */

function ProviderSelect({
  providers,
  selectedId,
  onSelect,
}: {
  providers: EmbeddingEligibleProvider[]
  selectedId: string | null
  onSelect: (p: EmbeddingEligibleProvider) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const selected = providers.find((p) => p.id === selectedId) ?? null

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

  return (
    <div className="embedding-provider-select" ref={wrapRef}>
      <button
        type="button"
        className={`embedding-provider-trigger ${open ? 'open' : ''}`}
        onClick={() => setOpen((v) => !v)}
      >
        {selected ? (
          <ProviderRowInline provider={selected} />
        ) : (
          <span className="embedding-provider-placeholder">{t('settingsOps.emb.providerPlaceholder')}</span>
        )}
        <ChevronDown size={14} className="embedding-provider-chevron" />
      </button>
      {open && (
        <div className="embedding-provider-menu" role="listbox">
          {providers.map((p) => {
            const isSel = p.id === selectedId
            const disabled = !p.has_api_key
            return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={isSel}
                className={[
                  'embedding-provider-option',
                  isSel ? 'selected' : '',
                  disabled ? 'disabled' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                disabled={disabled}
                onClick={() => {
                  onSelect(p)
                  setOpen(false)
                }}
                title={disabled ? t('settingsOps.emb.providerNoKeyTitle') : undefined}
              >
                <ProviderRowInline provider={p} showStatus />
                {isSel && <CheckCircle2 size={14} className="embedding-provider-check" />}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function ProviderRowInline({
  provider,
  showStatus = false,
}: {
  provider: EmbeddingEligibleProvider
  showStatus?: boolean
}) {
  const { t } = useI18n()
  const isFree = provider.id === 'siliconflow'
  return (
    <div className="embedding-provider-inline">
      <span className="embedding-provider-inline-name">{provider.name}</span>
      {isFree && <span className="embedding-provider-free">{t('settingsOps.emb.freeTag')}</span>}
      {provider.recommended ? (
        <>
          <span className="embedding-provider-inline-sep">·</span>
          <code className="embedding-provider-inline-model">
            {shortModel(provider.recommended.model)}
          </code>
          <span className="embedding-provider-inline-dim">{t('settingsOps.emb.dimUnit', { dim: provider.recommended.dim })}</span>
        </>
      ) : (
        <>
          <span className="embedding-provider-inline-sep">·</span>
          <span className="embedding-provider-inline-no-rec">{t('settingsOps.emb.manualModel')}</span>
        </>
      )}
      {showStatus && !provider.has_api_key && (
        <span className="embedding-provider-inline-warn">{t('settingsOps.common.noKey')}</span>
      )}
    </div>
  )
}

function shortModel(name: string): string {
  const slash = name.lastIndexOf('/')
  return slash >= 0 ? name.slice(slash + 1) : name
}

function TestResultPill({
  result,
  onAutoFixDim,
}: {
  result: EmbeddingTestResult
  onAutoFixDim: (d: number) => void
}) {
  const { t } = useI18n()
  if (result.ok) {
    return (
      <span className="embedding-test-pill ok">
        <CheckCircle2 size={12} /> {t('settingsOps.emb.testOk', { dim: result.dim, ms: result.elapsed_ms })}
      </span>
    )
  }
  const dimMismatch =
    result.dim > 0 && result.expected_dim > 0 && result.dim !== result.expected_dim
  return (
    <span className="embedding-test-pill err">
      <AlertCircle size={12} />
      <span>{result.error || t('settingsOps.emb.testFailed')}</span>
      {dimMismatch && (
        <button
          type="button"
          className="embedding-test-fix"
          onClick={() => onAutoFixDim(result.dim)}
        >
          {t('settingsOps.emb.autoFixDim', { dim: result.dim })}
        </button>
      )}
    </span>
  )
}

interface BucketProgress {
  total: number
  processed: number
  succeeded: number
  failed: number
  currentTitle: string
  abort: AbortController
}

function BucketDashboard({
  buckets,
  totalVectors,
  isReady,
  onAfterReindex,
}: {
  buckets: EmbeddingBucketStats[]
  totalVectors: number
  isReady: boolean
  onAfterReindex?: () => void
}) {
  const { t } = useI18n()
  const sorted = [...buckets].sort((a, b) => b.count - a.count)
  const max = Math.max(1, ...sorted.map((b) => b.count))
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [progressMap, setProgressMap] = useState<Record<string, BucketProgress>>({})
  const [results, setResults] = useState<Record<string, { ok: boolean; text: string }>>({})

  const onCancel = useCallback((key: string) => {
    setProgressMap((prev) => {
      const cur = prev[key]
      if (cur) {
        try {
          cur.abort.abort()
        } catch {
          /* ignore */
        }
      }
      return prev
    })
  }, [])

  const onReindex = useCallback(
    async (bucket: EmbeddingBucketStats) => {
      const key = bucket.scope
      const scope: 'private' | 'shared' = bucket.scope === 'shared' ? 'shared' : 'private'
      const abort = new AbortController()

      setActiveKey(key)
      setProgressMap((p) => ({
        ...p,
        [key]: {
          total: bucket.count,
          processed: 0,
          succeeded: 0,
          failed: 0,
          currentTitle: '',
          abort,
        },
      }))
      setResults((p) => {
        const next = { ...p }
        delete next[key]
        return next
      })

      let aborted = false
      try {
        for await (const ev of reindexEmbeddingBucketStream(
          { scope, agent_id: bucket.agent_id },
          abort.signal,
        )) {
          if (ev.event === 'start') {
            setProgressMap((p) => ({
              ...p,
              [key]: { ...p[key], total: ev.total },
            }))
          } else if (ev.event === 'progress') {
            setProgressMap((p) => ({
              ...p,
              [key]: {
                ...p[key],
                processed: ev.processed,
                succeeded: ev.succeeded,
                failed: ev.failed,
                currentTitle: ev.current_title,
              },
            }))
          } else if (ev.event === 'done') {
            setResults((p) => ({
              ...p,
              [key]: {
                ok: true,
                text: `✓ ${ev.succeeded}/${ev.processed} 条 · ${formatElapsed(ev.elapsed_ms)}${ev.failed > 0 ? ` · ${ev.failed} 条失败` : ''}`,
              },
            }))
          } else if (ev.event === 'error') {
            setResults((p) => ({
              ...p,
              [key]: { ok: false, text: `✗ [${ev.stage}] ${ev.error}` },
            }))
          }
        }
      } catch (e) {
        if (abort.signal.aborted) {
          aborted = true
        } else {
          setResults((p) => ({
            ...p,
            [key]: { ok: false, text: `✗ ${e instanceof Error ? e.message : String(e)}` },
          }))
        }
      } finally {
        if (aborted) {
          setProgressMap((p) => {
            const cur = p[key]
            if (cur) {
              setResults((r) => ({
                ...r,
                [key]: {
                  ok: false,
                  text: t('settingsOps.emb.reindexCanceled', { processed: cur.processed, total: cur.total, succeeded: cur.succeeded, failed: cur.failed }),
                },
              }))
            }
            return p
          })
        }
        setProgressMap((p) => {
          const next = { ...p }
          delete next[key]
          return next
        })
        setActiveKey(null)
        onAfterReindex?.()
      }
    },
    [onAfterReindex],
  )

  return (
    <div className="embedding-buckets">
      {sorted.map((b) => {
        const pct = max > 0 ? Math.round((b.count / max) * 100) : 0
        const sharePct = totalVectors > 0 ? Math.round((b.count / totalVectors) * 100) : 0
        const key = b.scope
        const progress = progressMap[key]
        const isReindexingThis = !!progress
        const result = results[key]
        const reindexPct =
          progress && progress.total > 0
            ? Math.min(100, Math.round((progress.processed / progress.total) * 100))
            : 0

        return (
          <div
            key={key}
            className={`embedding-bucket-card ${isReindexingThis ? 'reindexing' : ''}`}
          >
            <div className="embedding-bucket-row">
              <div className="embedding-bucket-name">
                <span className={`embedding-bucket-tag ${b.scope === 'shared' ? 'shared' : 'private'}`}>
                  {b.scope === 'shared' ? t('settingsOps.emb.scopeShared') : t('settingsOps.emb.scopePrivate')}
                </span>
                <span className="embedding-bucket-id">
                  {b.scope === 'shared' ? t('settingsOps.emb.scopeSharedDesc') : b.agent_id}
                </span>
              </div>
              <div className="embedding-bucket-count">
                <strong>{b.count.toLocaleString()}</strong>
                <span>{t('settingsOps.emb.bucketCountShare', { pct: sharePct })}</span>
              </div>
            </div>

            {isReindexingThis ? (
              <div className="embedding-bucket-bar embedding-bucket-bar-running">
                <div
                  className="embedding-bucket-bar-fill embedding-bucket-bar-fill-running"
                  style={{ width: `${reindexPct}%` }}
                />
              </div>
            ) : (
              <div className="embedding-bucket-bar">
                <div className="embedding-bucket-bar-fill" style={{ width: `${pct}%` }} />
              </div>
            )}

            {progress && (
              <div className="embedding-bucket-progress">
                <div className="embedding-bucket-progress-stats">
                  <span className="embedding-bucket-progress-pct">{reindexPct}%</span>
                  <span className="embedding-bucket-progress-count">
                    {progress.processed}
                    <span className="embedding-bucket-progress-sep">/</span>
                    {progress.total}
                  </span>
                  <span className="embedding-bucket-progress-ok">✓ {progress.succeeded}</span>
                  {progress.failed > 0 && (
                    <span className="embedding-bucket-progress-err">✗ {progress.failed}</span>
                  )}
                </div>
                {progress.currentTitle && (
                  <div className="embedding-bucket-progress-current" title={progress.currentTitle}>
                    {progress.currentTitle}
                  </div>
                )}
              </div>
            )}

            <div className="embedding-bucket-meta">
              <span>
                <code>{shortModel(b.model)}</code> · {b.dim}维
              </span>
              {isReindexingThis ? (
                <button
                  type="button"
                  className="embedding-btn-ghost embedding-btn-mini embedding-btn-danger"
                  onClick={() => onCancel(key)}
                  title={t('settingsOps.emb.cancelReindexTitle')}
                >
                  <X size={11} />
                  {t('settingsOps.common.cancel')}
                </button>
              ) : (
                <button
                  type="button"
                  className="embedding-btn-ghost embedding-btn-mini"
                  disabled={!isReady || (!!activeKey && activeKey !== key)}
                  onClick={() => void onReindex(b)}
                  title={
                    isReady
                      ? activeKey
                        ? t('settingsOps.emb.reindexTitleBusy')
                        : t('settingsOps.emb.reindexTitleReady')
                      : t('settingsOps.emb.reindexTitleNotReady')
                  }
                >
                  <RefreshCw size={11} />
                  {t('settingsOps.emb.reindexBtn')}
                </button>
              )}
            </div>

            {result && (
              <div className={`embedding-bucket-result ${result.ok ? 'ok' : 'err'}`}>
                {result.text}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const mm = Math.floor(s / 60)
  const ss = Math.round(s % 60)
  return `${mm}m${ss}s`
}
