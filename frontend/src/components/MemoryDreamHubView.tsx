import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Cpu,
  History,
  Link2,
  Moon,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Stethoscope,
  Wrench,
} from 'lucide-react'
import {
  getMemoryReport,
  getMemoryTelemetry,
  listDreamHistory,
  rollbackMemoryDream,
  runMemoryDream,
  updateDreamConfig,
  type DreamConfig,
  type DreamHistoryItem,
  type DreamRunReport,
  type MemoryTelemetryResponse,
} from '../api/chat'
import { listProviders, type ProviderView } from '../api/providers'
import { useAlertDialog, useConfirmDialog } from './ConfirmDialog'
import { useI18n, type TranslationKey, type TranslationParams } from '../i18n'

interface MemoryDreamHubViewProps {
  agentId: string
  onMemoryMutated?: () => Promise<void> | void
}

interface MemoryReport {
  agent_id: string
  files: Record<string, { bytes: number; lines: number; tokens: number; exceeds_limit?: boolean }>
  conversation_history_tokens: number
  conversation_history_messages: number
  total_tokens_estimate: number
  namespaces?: {
    active?: boolean
    total_projects?: number
    active_projects?: number
    archived_projects?: number
    global_chars?: number
    total_card_chars?: number
    total_timeline_entries?: number
  }
}

type Translator = (key: TranslationKey, params?: TranslationParams) => string

function getTierMeta(
  tier: string,
  t: Translator,
): { label: string; badgeClass: string; desc: string } {
  if (tier === 'frontier') {
    return {
      label: t('memory.dream.tier.frontier.label'),
      badgeClass: 'tier-frontier',
      desc: t('memory.dream.tier.frontier.desc'),
    }
  }
  if (tier === 'light') {
    return {
      label: t('memory.dream.tier.light.label'),
      badgeClass: 'tier-light',
      desc: t('memory.dream.tier.light.desc'),
    }
  }
  return {
    label: t('memory.dream.tier.standard.label'),
    badgeClass: 'tier-standard',
    desc: t('memory.dream.tier.standard.desc'),
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatRelativeHours(hours: number | null | undefined, t: Translator): string {
  if (hours == null || !Number.isFinite(hours)) return t('memory.dream.relTime.never')
  if (hours < 1) return t('memory.dream.relTime.minutesAgo', { count: Math.max(1, Math.round(hours * 60)) })
  if (hours < 24) return t('memory.dream.relTime.hoursAgo', { count: hours.toFixed(1) })
  return t('memory.dream.relTime.daysAgo', { count: (hours / 24).toFixed(1) })
}

function formatShortTs(iso?: string): string {
  if (!iso) return ''
  return iso.replace('T', ' ').slice(0, 16)
}

function encodeModelValue(providerId: string, model: string): string {
  if (!model) return ''
  return `${providerId}::${model}`
}

function decodeModelValue(val: string): { provider_id: string; model: string } {
  if (!val) return { provider_id: '', model: '' }
  const idx = val.indexOf('::')
  if (idx < 0) return { provider_id: '', model: val }
  return { provider_id: val.slice(0, idx), model: val.slice(idx + 2) }
}

export default function MemoryDreamHubView({
  agentId,
  onMemoryMutated,
}: MemoryDreamHubViewProps) {
  const [telemetry, setTelemetry] = useState<MemoryTelemetryResponse | null>(null)
  const [history, setHistory] = useState<DreamHistoryItem[]>([])
  const [report, setReport] = useState<MemoryReport | null>(null)
  const [providers, setProviders] = useState<ProviderView[]>([])
  const [loading, setLoading] = useState(false)

  // AutoDream 与后台提炼配置表单状态
  const [config, setConfig] = useState<DreamConfig>({
    auto_enabled: false,
    online_refine_enabled: true,
    provider_id: '',
    model: '',
    min_interval_hours: 24,
    min_new_sessions: 3,
  })
  const [intervalInput, setIntervalInput] = useState('24')
  const [sessionsInput, setSessionsInput] = useState('3')
  const [savingConfig, setSavingConfig] = useState(false)
  const [savedHint, setSavedHint] = useState(false)

  // 手动操作状态
  const [runningMode, setRunningMode] = useState<'dry' | 'local' | 'llm' | null>(null)
  const [lastRunReport, setLastRunReport] = useState<DreamRunReport | null>(null)
  const [rollingBackId, setRollingBackId] = useState<string | null>(null)

  const { alert: alertAction, dialog: alertDialog } = useAlertDialog()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { t } = useI18n()

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      const [tel, hist, rep, provRes] = await Promise.all([
        getMemoryTelemetry(agentId),
        listDreamHistory(agentId, 15).catch(() => ({ history: [] })),
        getMemoryReport(agentId).catch(() => null),
        listProviders().catch(() => null),
      ])
      setTelemetry(tel)
      if (tel.dream_config) {
        setConfig(tel.dream_config)
        setIntervalInput(String(tel.dream_config.min_interval_hours))
        setSessionsInput(String(tel.dream_config.min_new_sessions))
      }
      setHistory(hist.history || [])
      setReport(rep)
      if (provRes?.providers) {
        setProviders(provRes.providers)
      }
    } catch (e) {
      await alertAction(t('memory.dream.error.load', { error: (e as Error)?.message || String(e || '') }))
    }
    setLoading(false)
  }, [agentId, alertAction, t])

  useEffect(() => {
    setLastRunReport(null)
  }, [agentId])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  // 可选服务商（已启用且可用，并至少包含 1 个模型）
  const availableProviders = useMemo(
    () =>
      providers.filter(
        p => p.enabled && (p.has_api_key || !p.require_api_key) && p.models && p.models.length > 0,
      ),
    [providers],
  )

  const selectedModelValue = encodeModelValue(config.provider_id, config.model)
  const selectedModelExistsInList = useMemo(() => {
    if (!config.model) return true
    return availableProviders.some(
      p => (!config.provider_id || p.id === config.provider_id) && p.models.some(m => m.id === config.model),
    )
  }, [availableProviders, config.provider_id, config.model])

  const gateDirty =
    Number(intervalInput) !== config.min_interval_hours ||
    Number(sessionsInput) !== config.min_new_sessions

  async function applyConfigPatch(patch: Partial<DreamConfig>) {
    setSavingConfig(true)
    try {
      const next = await updateDreamConfig(patch)
      setConfig(next)
      setIntervalInput(String(next.min_interval_hours))
      setSessionsInput(String(next.min_new_sessions))
      setSavedHint(true)
      setTimeout(() => setSavedHint(false), 1800)
      // 同步刷新遥测里的门控状态
      const tel = await getMemoryTelemetry(agentId).catch(() => null)
      if (tel) setTelemetry(tel)
    } catch (e) {
      await alertAction(t('memory.dream.error.saveConfig', { error: (e as Error)?.message || String(e || '') }))
    }
    setSavingConfig(false)
  }

  async function handleToggleAuto() {
    await applyConfigPatch({ auto_enabled: !config.auto_enabled })
  }

  async function handleToggleOnlineRefine() {
    const current = config.online_refine_enabled !== false
    await applyConfigPatch({ online_refine_enabled: !current })
  }

  async function handleModelChange(encoded: string) {
    const { provider_id, model } = decodeModelValue(encoded)
    await applyConfigPatch({ provider_id, model })
  }

  async function handleSaveGate() {
    const h = Math.max(1, Math.min(720, Number(intervalInput) || 24))
    const s = Math.max(1, Math.min(100, Math.round(Number(sessionsInput) || 3)))
    await applyConfigPatch({ min_interval_hours: h, min_new_sessions: s })
  }

  async function handleRunDream(mode: 'dry' | 'local' | 'llm') {
    if (mode === 'llm') {
      const targetModel = config.model || telemetry?.governance?.model || t('memory.dream.defaultActiveModel')
      const ok = await confirm(
        t('memory.dream.confirm.deepTitle'),
        t('memory.dream.confirm.deepMessage', { model: targetModel }),
      )
      if (!ok) return
    }
    setRunningMode(mode)
    try {
      const res = await runMemoryDream({
        agentId,
        useLlm: mode === 'llm',
        dryRun: mode === 'dry',
        force: true,
      })
      setLastRunReport(res)
      if (mode !== 'dry') {
        await loadAll()
        if (onMemoryMutated) await onMemoryMutated()
      }
    } catch (e) {
      await alertAction(t('memory.dream.error.run', { error: (e as Error)?.message || String(e || '') }))
    }
    setRunningMode(null)
  }

  async function handleRollback(dreamId: string) {
    const ok = await confirm(
      t('memory.dream.confirm.rollbackTitle'),
      t('memory.dream.confirm.rollbackMessage', { dreamId: dreamId || '' }),
      'danger',
      t('memory.dream.confirm.rollbackBtn'),
    )
    if (!ok) return
    setRollingBackId(dreamId)
    try {
      const res = await rollbackMemoryDream(dreamId, agentId)
      await alertAction(
        res.removed_files > 0
          ? t('memory.dream.rollbackSuccessWithRemoved', { restored: res.restored_files ?? 0, removed: res.removed_files ?? 0 })
          : t('memory.dream.rollbackSuccess', { restored: res.restored_files ?? 0 }),
      )
      await loadAll()
      if (onMemoryMutated) await onMemoryMutated()
    } catch (e) {
      await alertAction(t('memory.dream.error.rollback', { error: (e as Error)?.message || String(e || '') }))
    }
    setRollingBackId(null)
  }

  const gov = telemetry?.governance
  const tierInfo = getTierMeta(gov?.tier || 'standard', t)
  const dream = telemetry?.dream
  const tel = telemetry?.telemetry
  const queue = telemetry?.refine_queue || {}
  const activeQueueJobs = (queue.pending || 0) + (queue.running || 0)

  // 过滤容量报告：若已启用命名空间分层，把已归档冻结的 MEMORY.md 弱化显示
  const reportFiles = useMemo(() => {
    if (!report?.files) return []
    const nsOn = Boolean(report.namespaces?.active)
    return Object.entries(report.files).filter(([name]) => !(nsOn && name === 'MEMORY.md'))
  }, [report])

  return (
    <div className="memory-section dream-hub">
      {/* 顶部栏 */}
      <div className="dream-hub-topbar">
        <div className="dream-hub-heading">
          <span className="dream-hub-heading-icon"><Sparkles size={15} /></span>
          <div>
            <h3>{t('memory.dream.title')}</h3>
            <p className="dream-hub-subtitle">
              {t('memory.dream.subtitle')}
            </p>
          </div>
        </div>
        <button className="text-btn" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'spin' : ''} style={{ display: 'inline', marginRight: 4 }} />
          {loading ? t('memory.dream.refreshing') : t('memory.dream.refresh')}
        </button>
      </div>

      {/* 1. 顶部 4 枚核心 KPI 指标卡 */}
      <div className="dream-kpi-grid">
        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label"><Cpu size={13} /> {t('memory.dream.kpi.tierLabel')}</span>
            <span className={`dream-tier-pill ${tierInfo.badgeClass}`} title={tierInfo.desc}>
              {tierInfo.label}
            </span>
          </div>
          <div className="dream-kpi-value-sm" title={gov?.model || t('memory.dream.kpi.unresolvedModel')}>
            {gov?.model || t('memory.dream.kpi.defaultModel')}
          </div>
          <div className="dream-kpi-foot">
            <span>{t('memory.dream.kpi.topicsSoftLimit', { limit: gov?.topics_soft_limit ?? 6 })}</span>
            <span>·</span>
            <span>{gov?.allow_wiki_linking === false ? t('memory.dream.kpi.wikiLinksOff') : t('memory.dream.kpi.wikiLinksOn')}</span>
          </div>
        </div>

        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label"><Moon size={13} /> {t('memory.dream.kpi.autoDreamLabel')}</span>
            <span className={`dream-status-dot ${config.auto_enabled ? 'is-on' : 'is-off'}`}>
              {config.auto_enabled ? t('memory.dream.kpi.autoOn') : t('memory.dream.kpi.manualOnly')}
            </span>
          </div>
          <div className="dream-kpi-value">
            {dream?.uncovered_sessions ?? 0}
            <span className="dream-kpi-unit">{t('memory.dream.kpi.newSessionsUnit', { min: dream?.gate?.min_new_sessions ?? config.min_new_sessions })}</span>
          </div>
          <div className="dream-kpi-foot">
            <span>{t('memory.dream.kpi.lastRun', { time: formatRelativeHours(dream?.hours_since_last, t) })}</span>
            <span>·</span>
            <span>{t('memory.dream.kpi.totalRuns', { count: dream?.runs_count ?? 0 })}</span>
          </div>
        </div>

        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label"><Activity size={13} /> {t('memory.dream.kpi.citationLabel')}</span>
            {(tel?.unread_candidates?.length || 0) > 0 && (
              <span className="dream-warn-chip">
                {t('memory.dream.kpi.zeroCitationNoise', { count: tel!.unread_candidates.length })}
              </span>
            )}
          </div>
          <div className="dream-kpi-value">
            {tel && tel.total_returned > 0
              ? `${Math.round(tel.citation_rate * 100)}%`
              : '—'}
          </div>
          <div className="dream-kpi-foot">
            <span>{t('memory.dream.kpi.searchesCount', { count: tel?.searches ?? 0 })}</span>
            <span>·</span>
            <span>{t('memory.dream.kpi.citationsCount', { count: tel?.total_citations ?? 0 })}</span>
          </div>
        </div>

        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label">
              {(tel?.drift_alerts || 0) > 0 ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
              {t('memory.dream.kpi.queueDriftLabel')}
            </span>
            <span className={`dream-queue-pill ${activeQueueJobs > 0 ? 'is-busy' : 'is-idle'}`}>
              {activeQueueJobs > 0 ? t('memory.dream.kpi.queueBusy', { count: activeQueueJobs }) : t('memory.dream.kpi.queueIdle')}
            </span>
          </div>
          <div className="dream-kpi-value">
            {tel?.drift_alerts ?? 0}
            <span className="dream-kpi-unit">{t('memory.dream.kpi.driftAlertsUnit')}</span>
          </div>
          <div className="dream-kpi-foot">
            <span>{t('memory.dream.kpi.refineDone', { count: queue.done ?? 0 })}</span>
            {(queue.failed || 0) > 0 && (
              <>
                <span>·</span>
                <span className="dream-text-danger">{t('memory.dream.kpi.refineFailed', { count: queue.failed ?? 0 })}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* 1.5 后台逐轮提炼（项目卡 / 全局记忆）开关 */}
      {(() => {
        const onlineRefineOn = config.online_refine_enabled !== false
        return (
          <div className="dream-card dream-console-card">
            <div className="dream-console-header">
              <div className="dream-console-title-wrap">
                <Activity size={16} className="dream-accent-icon" />
                <div>
                  <h4>{t('memory.dream.refine.title')}</h4>
                  <p className="dream-console-desc">
                    {t('memory.dream.refine.descPrefix')}<code>memory_hub</code>{t('memory.dream.refine.descMiddle')}<code>GLOBAL.md</code>
                  </p>
                </div>
              </div>

              <label
                className="dream-switch-wrap"
                title={t('memory.dream.refine.switchTitle')}
              >
                <span className="dream-switch-label">
                  {t('memory.dream.refine.switchLabel')}
                  <strong>{onlineRefineOn ? t('memory.dream.switch.on') : t('memory.dream.switch.off')}</strong>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={onlineRefineOn}
                  className={`dream-switch ${onlineRefineOn ? 'is-checked' : ''}`}
                  disabled={savingConfig}
                  onClick={() => void handleToggleOnlineRefine()}
                >
                  <span className="dream-switch-thumb" />
                </button>
              </label>
            </div>

            <div className={`dream-safety-note ${onlineRefineOn ? 'is-active' : ''}`}>
              {onlineRefineOn ? (
                <>
                  <CheckCircle2 size={14} />
                  <span>
                    <strong>{t('memory.dream.refine.noteOnBold')}</strong>{t('memory.dream.refine.noteOnBody')}
                  </span>
                </>
              ) : (
                <>
                  <ShieldCheck size={14} />
                  <span>
                    <strong>{t('memory.dream.refine.noteOffBold')}</strong>{t('memory.dream.refine.noteOffBodyPrefix')}<code>memory_hub</code>{t('memory.dream.refine.noteOffBodySuffix')}
                  </span>
                </>
              )}
            </div>
          </div>
        )
      })()}

      {/* 2. AutoDream 睡眠记忆整合控制台 */}
      <div className="dream-card dream-console-card">
        <div className="dream-console-header">
          <div className="dream-console-title-wrap">
            <Moon size={16} className="dream-accent-icon" />
            <div>
              <h4>{t('memory.dream.console.title')}</h4>
              <p className="dream-console-desc">
                {t('memory.dream.console.descPrefix')}<code>[[Wiki]]</code>{t('memory.dream.console.descSuffix')}
              </p>
            </div>
          </div>

          <label className="dream-switch-wrap" title={t('memory.dream.console.autoSwitchTitle')}>
            <span className="dream-switch-label">
              {t('memory.dream.console.autoSwitchLabel')}
              <strong>{config.auto_enabled ? t('memory.dream.switch.on') : t('memory.dream.switch.off')}</strong>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={config.auto_enabled}
              className={`dream-switch ${config.auto_enabled ? 'is-checked' : ''}`}
              disabled={savingConfig}
              onClick={() => void handleToggleAuto()}
            >
              <span className="dream-switch-thumb" />
            </button>
          </label>
        </div>

        {/* 费用与触发机制透明说明条 */}
        <div className={`dream-safety-note ${config.auto_enabled ? 'is-active' : ''}`}>
          {config.auto_enabled ? (
            <>
              <CheckCircle2 size={14} />
              <span>
                <strong>{t('memory.dream.console.noteOnBold')}</strong>
                {t('memory.dream.console.noteOnBody', { hours: config.min_interval_hours, sessions: config.min_new_sessions })}
              </span>
            </>
          ) : (
            <>
              <ShieldCheck size={14} />
              <span>
                <strong>{t('memory.dream.console.noteOffBold')}</strong>{t('memory.dream.console.noteOffBody')}
              </span>
            </>
          )}
        </div>

        {/* 模型选择 + 触发门槛配置行 */}
        <div className="dream-config-grid">
          <div className="dream-field dream-field-model">
            <label htmlFor="dream-model-select">{t('memory.dream.config.modelLabel')}</label>
            <select
              id="dream-model-select"
              className="dream-select"
              value={selectedModelValue}
              disabled={savingConfig}
              onChange={e => void handleModelChange(e.target.value)}
            >
              <option value="">
                {gov?.model
                  ? t('memory.dream.config.followAgentCurrent', { model: gov.model })
                  : t('memory.dream.config.followAgent')}
              </option>
              {!selectedModelExistsInList && config.model && (
                <option value={selectedModelValue}>
                  {t('memory.dream.config.customSpecified', { model: config.model })}{config.provider_id ? ` (${config.provider_id})` : ''}
                </option>
              )}
              {availableProviders.map(prov => (
                <optgroup key={prov.id} label={prov.name || prov.id}>
                  {prov.models.map(m => (
                    <option key={`${prov.id}::${m.id}`} value={encodeModelValue(prov.id, m.id)}>
                      {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="dream-field">
            <label htmlFor="dream-interval-input">{t('memory.dream.config.minIntervalLabel')}</label>
            <input
              id="dream-interval-input"
              type="number"
              min={1}
              max={720}
              className="dream-num-input"
              value={intervalInput}
              onChange={e => setIntervalInput(e.target.value)}
            />
          </div>

          <div className="dream-field">
            <label htmlFor="dream-sessions-input">{t('memory.dream.config.minSessionsLabel')}</label>
            <input
              id="dream-sessions-input"
              type="number"
              min={1}
              max={100}
              className="dream-num-input"
              value={sessionsInput}
              onChange={e => setSessionsInput(e.target.value)}
            />
          </div>

          <div className="dream-field dream-field-save">
            <label>&nbsp;</label>
            <button
              type="button"
              className={`dream-save-gate-btn ${gateDirty ? 'is-dirty' : ''}`}
              disabled={savingConfig || !gateDirty}
              onClick={() => void handleSaveGate()}
            >
              {savedHint ? t('memory.dream.config.savedHint') : t('memory.dream.config.saveGate')}
            </button>
          </div>
        </div>

        {/* 3 个清晰操作按钮 */}
        <div className="dream-actions-bar">
          <button
            type="button"
            className="dream-action-btn"
            disabled={runningMode !== null}
            onClick={() => void handleRunDream('dry')}
          >
            <Stethoscope size={14} />
            <span>{runningMode === 'dry' ? t('memory.dream.action.dryRunning') : t('memory.dream.action.dryRun')}</span>
            <em className="dream-cost-tag is-free">{t('memory.dream.cost.free')}</em>
          </button>

          <button
            type="button"
            className="dream-action-btn"
            disabled={runningMode !== null}
            onClick={() => void handleRunDream('local')}
            title={t('memory.dream.action.localTitle')}
          >
            <Wrench size={14} />
            <span>{runningMode === 'local' ? t('memory.dream.action.localRunning') : t('memory.dream.action.localRun')}</span>
            <em className="dream-cost-tag is-free">{t('memory.dream.cost.free')}</em>
          </button>

          <button
            type="button"
            className="dream-action-btn is-primary"
            disabled={runningMode !== null}
            onClick={() => void handleRunDream('llm')}
            title={t('memory.dream.action.llmTitle')}
          >
            <Sparkles size={14} />
            <span>{runningMode === 'llm' ? t('memory.dream.action.llmRunning') : t('memory.dream.action.llmRun')}</span>
            <em className="dream-cost-tag is-llm">LLM</em>
          </button>
        </div>

        {/* 体检或立即整理结果卡片 */}
        {lastRunReport && (
          <div className="dream-result-box">
            {lastRunReport.dry_run && lastRunReport.audit ? (
              <DreamDryRunResult audit={lastRunReport.audit} wouldChange={Boolean(lastRunReport.would_change)} />
            ) : (
              <div className="dream-run-summary">
                <div className="dream-run-summary-head">
                  <CheckCircle2 size={15} className="dream-ok-icon" />
                  <strong>{lastRunReport.summary || t('memory.dream.run.defaultSummary')}</strong>
                </div>
                <div className="dream-stat-chips">
                  <span>{t('memory.dream.run.sessionsScanned', { count: lastRunReport.sessions_scanned ?? 0 })}</span>
                  {(lastRunReport.harvested || 0) > 0 && <span>{t('memory.dream.run.harvested', { count: lastRunReport.harvested ?? 0 })}</span>}
                  {(lastRunReport.topics_merged || 0) > 0 && <span>{t('memory.dream.run.topicsMerged', { count: lastRunReport.topics_merged ?? 0 })}</span>}
                  {(lastRunReport.broken_links_fixed || 0) > 0 && <span>{t('memory.dream.run.brokenLinksFixed', { count: lastRunReport.broken_links_fixed ?? 0 })}</span>}
                  {(lastRunReport.kv_decayed || 0) > 0 && <span>{t('memory.dream.run.kvDecayed', { count: lastRunReport.kv_decayed ?? 0 })}</span>}
                  {lastRunReport.can_rollback && <span className="is-safe">{t('memory.dream.run.snapshotCreated')}</span>}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. 梦境简报与一键回滚时间线 */}
      <div className="dream-card">
        <div className="dream-card-header">
          <h4><History size={15} /> {t('memory.dream.history.title')}</h4>
          <span className="dream-card-meta">{t('memory.dream.history.meta')}</span>
        </div>

        {history.length > 0 ? (
          <div className="dream-history-list">
            {history.map(item => {
              const isRollback = item.kind === 'rollback'
              return (
                <div key={item.dream_id} className={`dream-history-row ${isRollback ? 'is-rollback' : ''}`}>
                  <div className="dream-history-main">
                    <div className="dream-history-meta">
                      <span className={`dream-kind-badge ${isRollback ? 'is-rollback' : 'is-dream'}`}>
                        {isRollback ? t('memory.dream.history.kindRollback') : t('memory.dream.history.kindDream')}
                      </span>
                      <span className="dream-history-time">{formatShortTs(item.ts)}</span>
                      <code className="dream-history-id">{item.dream_id}</code>
                    </div>
                    <p className="dream-history-summary">{item.summary || t('memory.dream.history.defaultSummary')}</p>
                    {!isRollback && (
                      <div className="dream-stat-chips is-compact">
                        <span>{t('memory.dream.history.sessions', { count: item.sessions_scanned ?? 0 })}</span>
                        {(item.harvested || 0) > 0 && <span>{t('memory.dream.history.harvested', { count: item.harvested ?? 0 })}</span>}
                        {(item.topics_merged || 0) > 0 && <span>{t('memory.dream.history.merged', { count: item.topics_merged ?? 0 })}</span>}
                        {(item.broken_links_fixed || 0) > 0 && <span>{t('memory.dream.history.linksFixed', { count: item.broken_links_fixed ?? 0 })}</span>}
                        {(item.kv_decayed || 0) > 0 && <span>{t('memory.dream.history.decayed', { count: item.kv_decayed ?? 0 })}</span>}
                      </div>
                    )}
                  </div>
                  {item.can_rollback && !isRollback && (
                    <button
                      type="button"
                      className="dream-rollback-btn"
                      disabled={rollingBackId === item.dream_id}
                      onClick={() => void handleRollback(item.dream_id)}
                      title={t('memory.dream.history.rollbackTitle')}
                    >
                      <RotateCcw size={12} />
                      {rollingBackId === item.dream_id ? t('memory.dream.history.rollingBack') : t('memory.dream.history.rollbackBtn')}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <div className="dream-empty-inline">
            <Moon size={16} />
            <span>{t('memory.dream.history.empty')}</span>
          </div>
        )}
      </div>

      {/* 4. 底部双栏：引用洞察 & 存储容量 */}
      <div className="dream-bottom-grid">
        <div className="dream-card">
          <div className="dream-card-header">
            <h4><Link2 size={15} /> {t('memory.dream.cite.title')}</h4>
            <span className="dream-card-meta">{t('memory.dream.cite.meta')}</span>
          </div>

          {tel && (tel.top_cited.length > 0 || tel.unread_candidates.length > 0) ? (
            <div className="dream-cite-lists">
              {tel.top_cited.length > 0 && (
                <div className="dream-cite-group">
                  <span className="dream-cite-group-title">{t('memory.dream.cite.topTitle')}</span>
                  {tel.top_cited.slice(0, 5).map(item => (
                    <div key={item.id} className="dream-cite-row">
                      <code className="dream-cite-id">{item.id}</code>
                      <span className="dream-cite-stat">{t('memory.dream.cite.topStat', { cited: item.cited ?? 0, returned: item.returned ?? 0 })}</span>
                    </div>
                  ))}
                </div>
              )}
              {tel.unread_candidates.length > 0 && (
                <div className="dream-cite-group">
                  <span className="dream-cite-group-title is-warn">{t('memory.dream.cite.unreadTitle')}</span>
                  {tel.unread_candidates.slice(0, 5).map(item => (
                    <div key={item.id} className="dream-cite-row">
                      <code className="dream-cite-id">{item.id}</code>
                      <span className="dream-cite-stat is-warn">{t('memory.dream.cite.unreadStat', { returned: item.returned ?? 0 })}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="dream-empty-inline">
              <Activity size={16} />
              <span>{t('memory.dream.cite.empty')}</span>
            </div>
          )}
        </div>

        <div className="dream-card">
          <div className="dream-card-header">
            <h4><BarChart3 size={15} /> {t('memory.dream.capacity.title')}</h4>
            {report && (
              <span className="dream-card-meta">
                {t('memory.dream.capacity.totalPrefix')}<strong>{report.total_tokens_estimate || 0}</strong> tok
              </span>
            )}
          </div>

          {report ? (
            <div className="dream-capacity-list">
              {report.namespaces?.active && (
                <div className="dream-capacity-row is-highlight">
                  <span className="dream-capacity-name">{t('memory.dream.capacity.projectsLabel')}</span>
                  <span className="dream-capacity-meta">
                    {t('memory.dream.capacity.projectsMeta', {
                      active: report.namespaces.active_projects || 0,
                      archived: report.namespaces.archived_projects || 0,
                      timeline: report.namespaces.total_timeline_entries || 0,
                    })}
                  </span>
                </div>
              )}
              {reportFiles.map(([name, info]) => (
                <div key={name} className={`dream-capacity-row ${info.exceeds_limit ? 'is-over' : ''}`}>
                  <span className="dream-capacity-name">{name}</span>
                  <span className="dream-capacity-meta">
                    {t('memory.dream.capacity.fileMeta', {
                      bytes: formatBytes(info.bytes),
                      lines: info.lines ?? 0,
                      tokens: info.tokens ?? 0,
                    })}
                    {info.exceeds_limit && <em className="dream-over-tag">{t('memory.dream.capacity.overLimit')}</em>}
                  </span>
                </div>
              ))}
              <div className="dream-capacity-row">
                <span className="dream-capacity-name">{t('memory.dream.capacity.historyLabel')}</span>
                <span className="dream-capacity-meta">
                  {t('memory.dream.capacity.historyMeta', {
                    messages: report.conversation_history_messages || 0,
                    tokens: report.conversation_history_tokens || 0,
                  })}
                </span>
              </div>
            </div>
          ) : (
            <div className="dream-empty-inline">
              <BarChart3 size={16} />
              <span>{t('memory.dream.capacity.loading')}</span>
            </div>
          )}
        </div>
      </div>

      {confirmDialog}
      {alertDialog}
    </div>
  )
}

function DreamDryRunResult({
  audit,
  wouldChange,
}: {
  audit: NonNullable<DreamRunReport['audit']>
  wouldChange: boolean
}) {
  const { t } = useI18n()
  const projectFindings = audit.projects.filter(
    p =>
      p.bloated_card ||
      p.excess_topics ||
      p.overlap_pairs.length > 0 ||
      p.broken_links.length > 0 ||
      p.drifted_anchors.length > 0 ||
      p.missing_anchors.length > 0,
  )

  const hasDriftOnly =
    !wouldChange &&
    projectFindings.some(p => p.drifted_anchors.length > 0 || p.missing_anchors.length > 0)

  return (
    <div className="dream-audit-report">
      <div className="dream-audit-head">
        {wouldChange || hasDriftOnly ? (
          <>
            <AlertTriangle size={15} className="dream-warn-icon" />
            <strong>
              {t('memory.dream.audit.findingsHead', { count: audit.uncovered_session_count ?? 0 })}
            </strong>
          </>
        ) : (
          <>
            <CheckCircle2 size={15} className="dream-ok-icon" />
            <strong>{t('memory.dream.audit.healthyHead')}</strong>
          </>
        )}
      </div>

      <div className="dream-audit-tags">
        {audit.bloated_reflections && (
          <span className="dream-audit-pill is-warn">
            {t('memory.dream.audit.bloatedReflections', {
              lines: audit.reflections_lines ?? 0,
              chars: audit.reflections_chars ?? 0,
            })}
          </span>
        )}
        {audit.reflections_v2_needs_consolidate && (
          <span className="dream-audit-pill is-warn">
            {t('memory.dream.audit.reflectionsV2Consolidate', { count: audit.reflections_v2_count ?? 0 })}
          </span>
        )}
        {audit.bloated_global && (
          <span className="dream-audit-pill is-warn">{t('memory.dream.audit.bloatedGlobal')}</span>
        )}
      </div>

      {projectFindings.length > 0 && (
        <div className="dream-audit-projects">
          {projectFindings.map(p => (
            <div key={p.ns_id} className="dream-audit-proj-row">
              <span className="dream-audit-proj-name">{p.name}</span>
              <div className="dream-audit-proj-badges">
                {p.bloated_card && <span className="dream-audit-pill is-warn">{t('memory.dream.audit.bloatedCard', { chars: p.card_chars ?? 0 })}</span>}
                {p.excess_topics && <span className="dream-audit-pill is-warn">{t('memory.dream.audit.excessTopics', { count: p.topic_count ?? 0 })}</span>}
                {p.overlap_pairs.length > 0 && (
                  <span className="dream-audit-pill is-warn">
                    {t('memory.dream.audit.overlapTopics', {
                      pairs: p.overlap_pairs.map(x => `${x.a}≈${x.b}`).join(t('memory.dream.audit.overlapSep')),
                    })}
                  </span>
                )}
                {p.broken_links.length > 0 && (
                  <span className="dream-audit-pill is-warn">
                    {t('memory.dream.audit.brokenLinks', { count: p.broken_links.length })}
                  </span>
                )}
                {p.drifted_anchors.length > 0 && (
                  <span className="dream-audit-pill is-drift">
                    {t('memory.dream.audit.driftedAnchors', { count: p.drifted_anchors.length })}
                  </span>
                )}
                {p.missing_anchors.length > 0 && (
                  <span className="dream-audit-pill is-danger">
                    {t('memory.dream.audit.missingAnchors', { count: p.missing_anchors.length })}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
