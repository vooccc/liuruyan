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

const TIER_META: Record<string, { label: string; badgeClass: string; desc: string }> = {
  frontier: {
    label: '前沿档 · Frontier',
    badgeClass: 'tier-frontier',
    desc: '高配推理模型：开启丰富专题树叉、完整 Wiki 互链与自然指令风格',
  },
  standard: {
    label: '标准档 · Standard',
    badgeClass: 'tier-standard',
    desc: '均衡主力模型：适中专题上限、开启 Wiki 互链与清晰结构约束',
  },
  light: {
    label: '轻量档 · Light',
    badgeClass: 'tier-light',
    desc: '轻量/本地模型：收敛专题数量、精简提示以防规则漂移',
  },
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatRelativeHours(hours: number | null | undefined): string {
  if (hours == null || !Number.isFinite(hours)) return '尚未执行'
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟前`
  if (hours < 24) return `${hours.toFixed(1)} 小时前`
  return `${(hours / 24).toFixed(1)} 天前`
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
      await alertAction(`加载记忆中枢失败: ${(e as Error).message || e}`)
    }
    setLoading(false)
  }, [agentId, alertAction])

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
      await alertAction(`保存配置失败: ${(e as Error).message || e}`)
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
      const targetModel = config.model || telemetry?.governance?.model || '当前角色激活模型'
      const ok = await confirm(
        '执行深度睡眠记忆整理？',
        `将调用「${targetModel}」抽读近期会话补漏、合并重叠专题、精炼臃肿文档与修复 Wiki 断链。执行前会自动创建本地安全快照，随时可一键回滚。`,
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
      await alertAction(`执行失败: ${(e as Error).message || e}`)
    }
    setRunningMode(null)
  }

  async function handleRollback(dreamId: string) {
    const ok = await confirm(
      '一键回滚至整理前快照？',
      `将把本次梦境（${dreamId}）改写的所有记忆文件原子恢复为整理前内容，并清理本次新增文件。`,
      'danger',
      '确认回滚',
    )
    if (!ok) return
    setRollingBackId(dreamId)
    try {
      const res = await rollbackMemoryDream(dreamId, agentId)
      await alertAction(
        `回滚成功：已恢复 ${res.restored_files} 个文件` +
          (res.removed_files > 0 ? `，清理 ${res.removed_files} 个新增文件` : '') +
          '。',
      )
      await loadAll()
      if (onMemoryMutated) await onMemoryMutated()
    } catch (e) {
      await alertAction(`回滚失败: ${(e as Error).message || e}`)
    }
    setRollingBackId(null)
  }

  const gov = telemetry?.governance
  const tierInfo = TIER_META[gov?.tier || 'standard'] || TIER_META.standard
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
            <h3>记忆中枢 · 观测与睡眠整理</h3>
            <p className="dream-hub-subtitle">
              实时洞察记忆治理档位、Wiki 健康度、漂移守卫与 AutoDream 离线整合引擎
            </p>
          </div>
        </div>
        <button className="text-btn" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw size={12} className={loading ? 'spin' : ''} style={{ display: 'inline', marginRight: 4 }} />
          {loading ? '刷新中...' : '刷新状态'}
        </button>
      </div>

      {/* 1. 顶部 4 枚核心 KPI 指标卡 */}
      <div className="dream-kpi-grid">
        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label"><Cpu size={13} /> 自适应治理档位</span>
            <span className={`dream-tier-pill ${tierInfo.badgeClass}`}>
              {tierInfo.label}
            </span>
          </div>
          <div className="dream-kpi-value-sm" title={gov?.model || '未解析到模型'}>
            {gov?.model || '默认模型'}
          </div>
          <div className="dream-kpi-foot">
            <span>专题软上限 ≤ {gov?.topics_soft_limit ?? 6}</span>
            <span>·</span>
            <span>Wiki 互链 {gov?.allow_wiki_linking === false ? '关闭' : '开启'}</span>
          </div>
        </div>

        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label"><Moon size={13} /> AutoDream 状态</span>
            <span className={`dream-status-dot ${config.auto_enabled ? 'is-on' : 'is-off'}`}>
              {config.auto_enabled ? '自动已开' : '仅手动'}
            </span>
          </div>
          <div className="dream-kpi-value">
            {dream?.uncovered_sessions ?? 0}
            <span className="dream-kpi-unit">/ {dream?.gate?.min_new_sessions ?? config.min_new_sessions} 新会话</span>
          </div>
          <div className="dream-kpi-foot">
            <span>上次：{formatRelativeHours(dream?.hours_since_last)}</span>
            <span>·</span>
            <span>累计 {dream?.runs_count ?? 0} 次</span>
          </div>
        </div>

        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label"><Activity size={13} /> 检索引用实效</span>
            {(tel?.unread_candidates?.length || 0) > 0 && (
              <span className="dream-warn-chip">
                {tel!.unread_candidates.length} 条零引用噪声
              </span>
            )}
          </div>
          <div className="dream-kpi-value">
            {tel && tel.total_returned > 0
              ? `${Math.round(tel.citation_rate * 100)}%`
              : '—'}
          </div>
          <div className="dream-kpi-foot">
            <span>{tel?.searches ?? 0} 次检索</span>
            <span>·</span>
            <span>{tel?.total_citations ?? 0} 次有效引用</span>
          </div>
        </div>

        <div className="dream-kpi-card">
          <div className="dream-kpi-head">
            <span className="dream-kpi-label">
              {(tel?.drift_alerts || 0) > 0 ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
              写入队列 & 漂移守卫
            </span>
            <span className={`dream-queue-pill ${activeQueueJobs > 0 ? 'is-busy' : 'is-idle'}`}>
              {activeQueueJobs > 0 ? `处理中 ${activeQueueJobs}` : '队列空闲'}
            </span>
          </div>
          <div className="dream-kpi-value">
            {tel?.drift_alerts ?? 0}
            <span className="dream-kpi-unit">次代码漂移告警</span>
          </div>
          <div className="dream-kpi-foot">
            <span>已完成提炼 {queue.done ?? 0}</span>
            {(queue.failed || 0) > 0 && (
              <>
                <span>·</span>
                <span className="dream-text-danger">失败 {queue.failed}</span>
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
                  <h4>后台逐轮提炼（项目卡 / 全局记忆）</h4>
                  <p className="dream-console-desc">
                    用户画像与行为准则已由主模型通过 <code>memory_hub</code> 自主维护；此开关仅控制对话结束后是否异步提炼项目记忆卡与 <code>GLOBAL.md</code>
                  </p>
                </div>
              </div>

              <label
                className="dream-switch-wrap"
                title="关闭后对话结束零后台模型调用，完全由主模型主动沉淀与睡眠整理兜底"
              >
                <span className="dream-switch-label">
                  后台逐轮提炼
                  <strong>{onlineRefineOn ? '已开启' : '已关闭'}</strong>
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
                    <strong>按会话冷却节流中：</strong>每 5 轮或检测到里程碑决策时才入队提炼一次；若本轮主模型已亲自归档项目，会自动跳过重复提炼。
                  </span>
                </>
              ) : (
                <>
                  <ShieldCheck size={14} />
                  <span>
                    <strong>零后台小模型调用：</strong>已停用每轮静默提炼；所有记忆沉淀完全交给主模型按需调用 <code>memory_hub</code>，配合下方手动或定时睡眠整理收口。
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
              <h4>AutoDream 睡眠记忆整合控制台</h4>
              <p className="dream-console-desc">
                定期审视跨会话遗漏、合并重叠专题、修复 <code>[[Wiki]]</code> 断链并蒸馏臃肿笔记；每次改写前自动生成原子快照
              </p>
            </div>
          </div>

          <label className="dream-switch-wrap" title="控制软件在后台空闲时是否自动触发做梦">
            <span className="dream-switch-label">
              后台自动做梦
              <strong>{config.auto_enabled ? '已开启' : '已关闭'}</strong>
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
                <strong>保守门控保护中：</strong>后台每小时仅做本地文件时间检查（0 Token），必须同时满足
                「距上次 ≥ {config.min_interval_hours} 小时」且「新增 ≥ {config.min_new_sessions} 个会话」才静默整理一次，绝不会循环刷 API。
              </span>
            </>
          ) : (
            <>
              <ShieldCheck size={14} />
              <span>
                <strong>零意外 Token 消耗：</strong>当前已关闭后台自动做梦，软件挂在后台绝不会偷偷调用大模型；你可随时按需点击下方按钮体检或手动整理。
              </span>
            </>
          )}
        </div>

        {/* 模型选择 + 触发门槛配置行 */}
        <div className="dream-config-grid">
          <div className="dream-field dream-field-model">
            <label htmlFor="dream-model-select">做梦专用模型（可选便宜/快模型）</label>
            <select
              id="dream-model-select"
              className="dream-select"
              value={selectedModelValue}
              disabled={savingConfig}
              onChange={e => void handleModelChange(e.target.value)}
            >
              <option value="">
                跟随当前角色激活模型{gov?.model ? `（当前：${gov.model}）` : ''}
              </option>
              {!selectedModelExistsInList && config.model && (
                <option value={selectedModelValue}>
                  当前指定：{config.model}{config.provider_id ? ` (${config.provider_id})` : ''}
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
            <label htmlFor="dream-interval-input">最短间隔（小时）</label>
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
            <label htmlFor="dream-sessions-input">新增会话门槛</label>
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
              {savedHint ? '已保存 ✓' : '保存门槛'}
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
            <span>{runningMode === 'dry' ? '体检中...' : '免费体检'}</span>
            <em className="dream-cost-tag is-free">0 Token</em>
          </button>

          <button
            type="button"
            className="dream-action-btn"
            disabled={runningMode !== null}
            onClick={() => void handleRunDream('local')}
            title="不调用大模型：本地修复 [[断链]]、合并重叠专题、去重反思与衰减冷 KV"
          >
            <Wrench size={14} />
            <span>{runningMode === 'local' ? '整理中...' : '本地零费用整理'}</span>
            <em className="dream-cost-tag is-free">0 Token</em>
          </button>

          <button
            type="button"
            className="dream-action-btn is-primary"
            disabled={runningMode !== null}
            onClick={() => void handleRunDream('llm')}
            title="调用选定模型执行全流程深度睡眠整理（含跨会话补漏与文档蒸馏）"
          >
            <Sparkles size={14} />
            <span>{runningMode === 'llm' ? '深度睡眠整理中...' : '深度睡眠整理'}</span>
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
                  <strong>{lastRunReport.summary || '睡眠整理已完成'}</strong>
                </div>
                <div className="dream-stat-chips">
                  <span>扫描会话 {lastRunReport.sessions_scanned ?? 0}</span>
                  {(lastRunReport.harvested || 0) > 0 && <span>跨会话补漏 +{lastRunReport.harvested}</span>}
                  {(lastRunReport.topics_merged || 0) > 0 && <span>合并专题 {lastRunReport.topics_merged}</span>}
                  {(lastRunReport.broken_links_fixed || 0) > 0 && <span>修复断链 {lastRunReport.broken_links_fixed}</span>}
                  {(lastRunReport.kv_decayed || 0) > 0 && <span>冷 KV 衰减 {lastRunReport.kv_decayed}</span>}
                  {lastRunReport.can_rollback && <span className="is-safe">已创建回滚快照</span>}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. 梦境简报与一键回滚时间线 */}
      <div className="dream-card">
        <div className="dream-card-header">
          <h4><History size={15} /> 梦境简报与快照回滚</h4>
          <span className="dream-card-meta">保留最近 10 份原子快照，零风险可逆</span>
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
                        {isRollback ? '快照回滚' : '睡眠整理'}
                      </span>
                      <span className="dream-history-time">{formatShortTs(item.ts)}</span>
                      <code className="dream-history-id">{item.dream_id}</code>
                    </div>
                    <p className="dream-history-summary">{item.summary || '完成巡检'}</p>
                    {!isRollback && (
                      <div className="dream-stat-chips is-compact">
                        <span>会话 {item.sessions_scanned ?? 0}</span>
                        {(item.harvested || 0) > 0 && <span>补漏 +{item.harvested}</span>}
                        {(item.topics_merged || 0) > 0 && <span>合并 {item.topics_merged}</span>}
                        {(item.broken_links_fixed || 0) > 0 && <span>修断链 {item.broken_links_fixed}</span>}
                        {(item.kv_decayed || 0) > 0 && <span>衰减 {item.kv_decayed}</span>}
                      </div>
                    )}
                  </div>
                  {item.can_rollback && !isRollback && (
                    <button
                      type="button"
                      className="dream-rollback-btn"
                      disabled={rollingBackId === item.dream_id}
                      onClick={() => void handleRollback(item.dream_id)}
                      title="原子还原至此轮梦境整理之前的状态"
                    >
                      <RotateCcw size={12} />
                      {rollingBackId === item.dream_id ? '回滚中...' : '一键回滚'}
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        ) : (
          <div className="dream-empty-inline">
            <Moon size={16} />
            <span>尚无睡眠整理记录。点击上方「免费体检」或「本地零费用整理」即可体验。</span>
          </div>
        )}
      </div>

      {/* 4. 底部双栏：引用洞察 & 存储容量 */}
      <div className="dream-bottom-grid">
        <div className="dream-card">
          <div className="dream-card-header">
            <h4><Link2 size={15} /> 引用溯源洞察</h4>
            <span className="dream-card-meta">追踪哪些记忆真正帮到回答</span>
          </div>

          {tel && (tel.top_cited.length > 0 || tel.unread_candidates.length > 0) ? (
            <div className="dream-cite-lists">
              {tel.top_cited.length > 0 && (
                <div className="dream-cite-group">
                  <span className="dream-cite-group-title">高价值引用 Top</span>
                  {tel.top_cited.slice(0, 5).map(item => (
                    <div key={item.id} className="dream-cite-row">
                      <code className="dream-cite-id">{item.id}</code>
                      <span className="dream-cite-stat">引用 {item.cited} / 召回 {item.returned}</span>
                    </div>
                  ))}
                </div>
              )}
              {tel.unread_candidates.length > 0 && (
                <div className="dream-cite-group">
                  <span className="dream-cite-group-title is-warn">高频召回但零引用（候选清理）</span>
                  {tel.unread_candidates.slice(0, 5).map(item => (
                    <div key={item.id} className="dream-cite-row">
                      <code className="dream-cite-id">{item.id}</code>
                      <span className="dream-cite-stat is-warn">召回 {item.returned} 次未用</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="dream-empty-inline">
              <Activity size={16} />
              <span>开始检索记忆并对话后，这里将展示高频有效引用与冗余噪声条目。</span>
            </div>
          )}
        </div>

        <div className="dream-card">
          <div className="dream-card-header">
            <h4><BarChart3 size={15} /> 存储容量概览</h4>
            {report && (
              <span className="dream-card-meta">
                总估算 <strong>{report.total_tokens_estimate || 0}</strong> tok
              </span>
            )}
          </div>

          {report ? (
            <div className="dream-capacity-list">
              {report.namespaces?.active && (
                <div className="dream-capacity-row is-highlight">
                  <span className="dream-capacity-name">项目档案（v5 分层）</span>
                  <span className="dream-capacity-meta">
                    {report.namespaces.active_projects || 0} 活跃 / {report.namespaces.archived_projects || 0} 归档 ·{' '}
                    {report.namespaces.total_timeline_entries || 0} 时间线
                  </span>
                </div>
              )}
              {reportFiles.map(([name, info]) => (
                <div key={name} className={`dream-capacity-row ${info.exceeds_limit ? 'is-over' : ''}`}>
                  <span className="dream-capacity-name">{name}</span>
                  <span className="dream-capacity-meta">
                    {formatBytes(info.bytes)} · {info.lines} 行 · {info.tokens} tok
                    {info.exceeds_limit && <em className="dream-over-tag">超限</em>}
                  </span>
                </div>
              ))}
              <div className="dream-capacity-row">
                <span className="dream-capacity-name">当前会话历史</span>
                <span className="dream-capacity-meta">
                  {report.conversation_history_messages || 0} 条 · {report.conversation_history_tokens || 0} tok
                </span>
              </div>
            </div>
          ) : (
            <div className="dream-empty-inline">
              <BarChart3 size={16} />
              <span>容量数据加载中...</span>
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
              体检发现可优化项（未改动任何文件 · 发现 {audit.uncovered_session_count} 个未整理新会话）
            </strong>
          </>
        ) : (
          <>
            <CheckCircle2 size={15} className="dream-ok-icon" />
            <strong>所有记忆文档、Wiki 互链与代码锚点均状态健康（未改动任何文件）</strong>
          </>
        )}
      </div>

      <div className="dream-audit-tags">
        {audit.bloated_reflections && (
          <span className="dream-audit-pill is-warn">
            REFLECTIONS.md 偏臃肿（{audit.reflections_lines} 行 / {audit.reflections_chars} 字）
          </span>
        )}
        {audit.reflections_v2_needs_consolidate && (
          <span className="dream-audit-pill is-warn">
            行为准则待去重或投影同步（{audit.reflections_v2_count ?? 0} 条）
          </span>
        )}
        {audit.bloated_global && (
          <span className="dream-audit-pill is-warn">GLOBAL.md 偏长，建议蒸馏</span>
        )}
      </div>

      {projectFindings.length > 0 && (
        <div className="dream-audit-projects">
          {projectFindings.map(p => (
            <div key={p.ns_id} className="dream-audit-proj-row">
              <span className="dream-audit-proj-name">{p.name}</span>
              <div className="dream-audit-proj-badges">
                {p.bloated_card && <span className="dream-audit-pill is-warn">状态卡偏长 ({p.card_chars}字)</span>}
                {p.excess_topics && <span className="dream-audit-pill is-warn">专题超限 ({p.topic_count}个)</span>}
                {p.overlap_pairs.length > 0 && (
                  <span className="dream-audit-pill is-warn">
                    重叠专题 {p.overlap_pairs.map(x => `${x.a}≈${x.b}`).join('、')}
                  </span>
                )}
                {p.broken_links.length > 0 && (
                  <span className="dream-audit-pill is-warn">
                    {p.broken_links.length} 处 Wiki 断链
                  </span>
                )}
                {p.drifted_anchors.length > 0 && (
                  <span className="dream-audit-pill is-drift">
                    {p.drifted_anchors.length} 处代码文件已修改
                  </span>
                )}
                {p.missing_anchors.length > 0 && (
                  <span className="dream-audit-pill is-danger">
                    {p.missing_anchors.length} 处文件/符号缺失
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
