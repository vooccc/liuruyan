import { useCallback, useEffect, useState } from 'react'
import { AlertCircle, CheckCircle2, Eye, EyeOff, Loader2, Plus, Trash2, X } from 'lucide-react'
import { API_BASE } from '../../api/base'
import { DingTalkIcon, FeishuIcon, MatrixIcon, TelegramIcon, QQIcon, WeChatIcon } from './channelIcons'
import { useConfirmDialog } from '../ConfirmDialog'
import { useI18n, t as tGlobal } from '../../i18n'

// 跟后端 _v2_channels_routes.MASK_VALUE 一致；漏一边即泄密 / 凭据丢失
const MASK_VALUE = '••••••••'

interface ChannelDef {
  id: string
  name: string
  logo: React.ReactNode
  accent: string
  description: string
  /** 后端实现状态：ready=已就绪可启用，planned=规划中 */
  status: 'ready' | 'planned'
}

const CHANNELS: ChannelDef[] = [
  {
    id: 'feishu',
    get name() { return tGlobal('settingsConnect.channels.feishu.name') },
    logo: <FeishuIcon />,
    accent: '#3370ff',
    get description() { return tGlobal('settingsConnect.channels.feishu.desc') },
    status: 'ready',
  },
  {
    id: 'dingtalk',
    get name() { return tGlobal('settingsConnect.channels.dingtalk.name') },
    logo: <DingTalkIcon />,
    accent: '#007fff',
    get description() { return tGlobal('settingsConnect.channels.dingtalk.desc') },
    status: 'ready',
  },
  {
    id: 'matrix',
    name: 'Matrix',
    logo: <MatrixIcon />,
    accent: '#0DBD8B',
    get description() { return tGlobal('settingsConnect.channels.matrix.desc') },
    status: 'ready',
  },
  {
    id: 'telegram',
    name: 'Telegram',
    logo: <TelegramIcon />,
    accent: '#229ed9',
    get description() { return tGlobal('settingsConnect.channels.telegram.desc') },
    status: 'planned',
  },
  {
    id: 'qq',
    name: 'QQ',
    logo: <QQIcon />,
    accent: '#12b7f5',
    get description() { return tGlobal('settingsConnect.channels.qq.desc') },
    status: 'planned',
  },
  {
    id: 'wechat',
    get name() { return tGlobal('settingsConnect.channels.wechat.name') },
    logo: <WeChatIcon />,
    accent: '#07c160',
    get description() { return tGlobal('settingsConnect.channels.wechat.desc') },
    status: 'ready',
  },
]

interface HealthzResponse {
  v2_channels?: string
  v2_channels_web?: boolean
  v2_channels_count?: number
}

// 后端 ChannelConfigResponse pydantic schema 镜像
interface ChannelConfigDTO {
  id: string
  channel: string
  config: Record<string, any>
  enabled: boolean
  created_at: number
  status: string
  last_error: string
}

interface AgentItem {
  id: string
  name: string
}

export default function ChannelsSettings() {
  const { t } = useI18n()
  const [health, setHealth] = useState<HealthzResponse | null>(null)
  const [healthErr, setHealthErr] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string>('dingtalk')

  useEffect(() => {
    fetch(`${API_BASE}/healthz`)
      .then((res) => res.ok ? res.json() : Promise.reject(`${res.status}`))
      .then((data) => setHealth(data))
      .catch((e) => setHealthErr(String(e)))
  }, [])

  const selected = CHANNELS.find((c) => c.id === selectedId) || CHANNELS[0]

  return (
    <div className="settings-models">
      <aside className="settings-models-providers" aria-label={t('settingsConnect.channels.listAria')}>
        <div className="settings-providers-header">
          <span className="settings-channels-header-title">{t('settingsConnect.channels.headerTitle')}</span>
        </div>
        <div className="settings-providers-list settings-channels-cards">
          {CHANNELS.map((ch) => (
            <button
              key={ch.id}
              type="button"
              className={`settings-channel-card ${selectedId === ch.id ? 'active' : ''}`}
              onClick={() => setSelectedId(ch.id)}
              style={{ ['--provider-accent' as any]: ch.accent }}
            >
              <span className="settings-channel-logo">{ch.logo}</span>
              <span className="settings-channel-info">
                <span className="settings-channel-name">{ch.name}</span>
                <span className="settings-channel-desc">{ch.description}</span>
              </span>
              <span className={`settings-channel-status ${ch.status}`}>
                {ch.status === 'ready' ? t('settingsConnect.channels.statusReady') : t('settingsConnect.channels.statusPlanned')}
              </span>
            </button>
          ))}
        </div>
      </aside>

      <main className="settings-models-detail">
        <header className="settings-detail-header">
          <div className="settings-detail-title">
            <span className="settings-detail-logo">{selected.logo}</span>
            <h2>{selected.name}</h2>
            <span className={`settings-channel-status ${selected.status}`}>
              {selected.status === 'ready' ? t('settingsConnect.channels.statusReady') : t('settingsConnect.channels.statusPlanned')}
            </span>
          </div>
          <p className="settings-detail-sub">{selected.description}</p>
        </header>

        <div className="settings-detail-body">
          {selected.id === 'dingtalk' ? (
            <DingTalkConfigPanel health={health} healthErr={healthErr} />
          ) : selected.id === 'matrix' ? (
            <MatrixConfigPanel health={health} healthErr={healthErr} />
          ) : selected.id === 'feishu' ? (
            <FeishuConfigPanel health={health} healthErr={healthErr} />
          ) : selected.id === 'wechat' ? (
            <WeChatConfigPanel health={health} healthErr={healthErr} />
          ) : (
            <PlannedChannelDetail channel={selected} />
          )}
        </div>
      </main>
    </div>
  )
}

/* ========================================================================
   钉钉配置面板（GET/POST/PUT/DELETE /v2/channels/configs）
   ======================================================================== */

function DingTalkConfigPanel({ health, healthErr }: {
  health: HealthzResponse | null
  healthErr: string | null
}) {
  const { t } = useI18n()
  const [configs, setConfigs] = useState<ChannelConfigDTO[]>([])
  const [agents, setAgents] = useState<AgentItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  // 'create' / config_id（编辑） / null（关闭）
  const [editing, setEditing] = useState<string | null>(null)

  const v2On = health?.v2_channels === 'running'

  const refresh = useCallback(async () => {
    if (!v2On) {
      setConfigs([])
      setLoading(false)
      return
    }
    try {
      const res = await fetch(`${API_BASE}/v2/channels/configs?channel=dingtalk`)
      if (!res.ok) throw new Error(`${res.status}`)
      setConfigs(await res.json())
      setLoadErr(null)
    } catch (e: any) {
      setLoadErr(e.message || t('settingsConnect.channels.common.readFailed'))
    } finally {
      setLoading(false)
    }
  }, [v2On])

  // 拉 agents 列表（默认角色 select 用）
  useEffect(() => {
    fetch(`${API_BASE}/agents`)
      .then((res) => res.ok ? res.json() : Promise.reject(`${res.status}`))
      .then((data) => {
        const list: AgentItem[] = (data.agents || []).map((a: any) => ({
          id: a.id,
          name: a.name || a.id,
        }))
        setAgents(list)
      })
      .catch(() => setAgents([]))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  if (!v2On) {
    return (
      <div className="settings-coming-soon">
        <AlertCircle size={20} style={{ flexShrink: 0 }} />
        <div className="settings-coming-soon-text">
          <strong>{t('settingsConnect.channels.v2DisabledTitle')}</strong>
          <p>
            {healthErr
              ? t('settingsConnect.channels.v2HealthError', { error: healthErr })
              : <>{t('settingsConnect.channels.v2DisabledPre')} <code>v2_channels = {health?.v2_channels || 'unknown'}</code>{t('settingsConnect.channels.v2DisabledMid')} <code>LIURUYAN_V2_CHANNELS=1</code> {t('settingsConnect.channels.v2DisabledPost')}</>
            }
          </p>
          <p className="settings-coming-soon-current">
            {t('settingsConnect.channels.dingtalk.v2Hint')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="settings-channels-status">
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2StatusLabel')}</span>
          <span className="settings-channels-status-value ok">running</span>
        </div>
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2CountLabel')}</span>
          <span className="settings-channels-status-value">{health?.v2_channels_count ?? 0}</span>
        </div>
      </div>

      <section className="settings-dingtalk-list">
        <div className="settings-table-header">
          <span className="settings-table-title">{t('settingsConnect.channels.dingtalk.listTitle', { count: configs.length })}</span>
          <div className="settings-table-actions">
            <button
              type="button"
              className="settings-table-action"
              onClick={() => setEditing('create')}
              disabled={editing === 'create'}
            >
              <Plus size={13} /> {t('settingsConnect.channels.common.addAccount')}
            </button>
          </div>
        </div>

        {loading && (
          <div className="settings-fetcher-loading">
            <Loader2 size={14} className="spin" /> {t('settingsConnect.channels.common.loading')}
          </div>
        )}
        {loadErr && (
          <div className="settings-fetcher-error">
            <AlertCircle size={13} /> {loadErr}
          </div>
        )}

        {!loading && configs.length === 0 && editing !== 'create' && (
          <div className="settings-coming-soon" style={{ marginTop: 8 }}>
            <AlertCircle size={18} style={{ flexShrink: 0 }} />
            <div className="settings-coming-soon-text">
              <strong>{t('settingsConnect.channels.dingtalk.emptyTitle')}</strong>
              <p>{t('settingsConnect.channels.dingtalk.emptyDesc')}</p>
            </div>
          </div>
        )}

        {editing === 'create' && (
          <DingTalkConfigForm
            mode="create"
            agents={agents}
            existingIds={new Set(configs.map((c) => c.id))}
            onCancel={() => setEditing(null)}
            onSaved={async () => {
              setEditing(null)
              await refresh()
            }}
          />
        )}

        {configs.map((cfg) => (
          editing === cfg.id ? (
            <DingTalkConfigForm
              key={cfg.id}
              mode="edit"
              initial={cfg}
              agents={agents}
              existingIds={new Set(configs.map((c) => c.id))}
              onCancel={() => setEditing(null)}
              onSaved={async () => {
                setEditing(null)
                await refresh()
              }}
            />
          ) : (
            <DingTalkConfigCard
              key={cfg.id}
              config={cfg}
              agents={agents}
              onEdit={() => setEditing(cfg.id)}
              onChanged={refresh}
            />
          )
        ))}
      </section>
    </>
  )
}

/* ========================================================================
   单条钉钉配置卡片：状态 / 切启停 / 编辑 / 删除
   ======================================================================== */

function DingTalkConfigCard({ config, agents, onEdit, onChanged }: {
  config: ChannelConfigDTO
  agents: AgentItem[]
  onEdit: () => void
  onChanged: () => Promise<void>
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Tauri webview 不支持 window.confirm
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  const agentName = agents.find((a) => a.id === config.config.default_agent)?.name
    || config.config.default_agent
    || t('settingsConnect.channels.common.notSet')
  const clientId = String(config.config.client_id || '')
  const maskedClientId = clientId.length > 6
    ? `${clientId.slice(0, 4)}***${clientId.slice(-4)}`
    : clientId

  const callAndRefresh = useCallback(async (path: string, method = 'POST') => {
    setBusy(true)
    setErr(null)
    try {
      const res = await fetch(`${API_BASE}${path}`, { method })
      if (!res.ok && res.status !== 204) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onChanged()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.actionFailed'))
    } finally {
      setBusy(false)
    }
  }, [onChanged])

  const toggleEnabled = async () => {
    if (busy) return
    if (config.enabled) {
      await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}/disable`)
    } else {
      await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}/enable`)
    }
  }

  const handleDelete = async () => {
    if (busy) return
    const ok = await askConfirm(t('settingsConnect.channels.dingtalk.deleteTitle'), t('settingsConnect.channels.dingtalk.deleteMsg', { id: config.id }), 'danger', t('settingsConnect.channels.common.delete'))
    if (!ok) return
    await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}`, 'DELETE')
  }

  const statusClass = config.status === 'running'
    ? 'ok'
    : config.status === 'error' ? 'fail' : 'idle'

  return (
    <div className="settings-dingtalk-card">
      <div className="settings-dingtalk-card-head">
        <span className={`settings-dingtalk-status-dot ${statusClass}`} />
        <span className="settings-dingtalk-card-id">{config.id}</span>
        <span className="settings-dingtalk-status-text">{config.status}</span>
        <div className="settings-dingtalk-card-actions">
          <label className="settings-dingtalk-toggle">
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={toggleEnabled}
              disabled={busy}
            />
            <span>{config.enabled ? t('settingsConnect.channels.common.enabled') : t('settingsConnect.channels.common.disabled')}</span>
          </label>
          <button
            type="button"
            className="settings-dingtalk-btn"
            onClick={onEdit}
            disabled={busy}
          >
            {t('settingsConnect.channels.common.edit')}
          </button>
          <button
            type="button"
            className="settings-dingtalk-btn settings-dingtalk-btn-danger"
            onClick={handleDelete}
            disabled={busy}
            title={t('settingsConnect.channels.common.delete')}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
      <div className="settings-dingtalk-card-body">
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">AppKey</span>
          <span className="settings-dingtalk-value"><code>{maskedClientId || '—'}</code></span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.common.defaultAgent')}</span>
          <span className="settings-dingtalk-value">{agentName}</span>
        </div>
        {config.config.robot_code && (
          <div className="settings-dingtalk-row">
            <span className="settings-dingtalk-label">RobotCode</span>
            <span className="settings-dingtalk-value"><code>{String(config.config.robot_code)}</code></span>
          </div>
        )}
        {config.last_error && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{config.last_error}</span>
          </div>
        )}
        {err && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{err}</span>
          </div>
        )}
      </div>
      {confirmDialog}
    </div>
  )
}

/* ========================================================================
   钉钉配置内联表单（创建 + 编辑共用）
   ======================================================================== */

interface DingTalkFormState {
  id: string
  client_id: string
  client_secret: string  // "" 表示"未改"（编辑模式）；提交时若为空 → 送 MASK_VALUE
  default_agent: string
  robot_code: string
  enabled: boolean
}

function DingTalkConfigForm({
  mode, initial, agents, existingIds, onCancel, onSaved,
}: {
  mode: 'create' | 'edit'
  initial?: ChannelConfigDTO
  agents: AgentItem[]
  existingIds: Set<string>
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const { t } = useI18n()
  const isCreate = mode === 'create'
  const hasExistingSecret = !isCreate && Boolean(initial?.config.client_secret)

  const [form, setForm] = useState<DingTalkFormState>(() => ({
    id: initial?.id || '',
    client_id: String(initial?.config.client_id || ''),
    client_secret: '',  // 编辑模式留空——后端会保留原值
    // default_agent 初始空字符串：agents 异步加载完才能拿到合法 id。下方 effect
    // 兜底——别在这里硬编码 "liuruyan"，那是 template_id 不是 agent.id（agents
    // 列表里没人匹配 → select 显示首项但 state 保留无效值 → onChange 不触发）。
    default_agent: String(initial?.config.default_agent || ''),
    robot_code: String(initial?.config.robot_code || ''),
    enabled: initial?.enabled ?? true,
  }))
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [showSecret, setShowSecret] = useState(false)

  const update = <K extends keyof DingTalkFormState>(key: K, v: DingTalkFormState[K]) => {
    setForm((s) => ({ ...s, [key]: v }))
  }

  // agents 异步加载完后：如 form.default_agent 是空（create 模式 + 还没加载完
  // 时设置的初始空串），自动选第一个 agent。不动"非空但不在列表"的值——那是
  // 历史配置存了已删除的 agent_id 场景，select 会把它显示成"(已删除？)"，submit
  // 守卫强制用户重选，避免静默改写旧数据。
  useEffect(() => {
    if (agents.length === 0) return
    if (!form.default_agent) {
      update('default_agent', agents[0].id)
    }
  }, [agents, form.default_agent])

  const handleSubmit = async () => {
    setErr(null)
    if (isCreate) {
      const id = form.id.trim()
      if (!id) return setErr(t('settingsConnect.channels.dingtalk.errIdEmpty'))
      if (existingIds.has(id)) return setErr(t('settingsConnect.channels.common.errIdExists', { id: id }))
    }
    if (!form.client_id.trim()) return setErr(t('settingsConnect.channels.dingtalk.errKeyEmpty'))
    if (isCreate && !form.client_secret.trim()) return setErr(t('settingsConnect.channels.dingtalk.errSecretEmpty'))
    if (!form.default_agent) return setErr(t('settingsConnect.channels.common.errNoDefaultAgent'))
    if (agents.length > 0 && !agents.some((a) => a.id === form.default_agent)) {
      return setErr(t('settingsConnect.channels.common.errAgentMissing', { id: form.default_agent }))
    }

    const configPayload: Record<string, any> = {
      client_id: form.client_id.trim(),
      // 编辑模式 secret 留空 → 送 MASK_VALUE 让后端保留；填了就送新值
      client_secret: form.client_secret || (hasExistingSecret ? MASK_VALUE : ''),
      default_agent: form.default_agent,
    }
    if (form.robot_code.trim()) {
      configPayload.robot_code = form.robot_code.trim()
    }

    setSaving(true)
    try {
      let res: Response
      if (isCreate) {
        res = await fetch(`${API_BASE}/v2/channels/configs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: form.id.trim(),
            channel: 'dingtalk',
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      } else {
        res = await fetch(`${API_BASE}/v2/channels/configs/${encodeURIComponent(initial!.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      }
      if (!res.ok) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onSaved()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-dingtalk-form">
      <div className="settings-dingtalk-form-head">
        <span>{isCreate ? t('settingsConnect.channels.dingtalk.addTitle') : t('settingsConnect.channels.common.editHeading', { id: initial?.id })}</span>
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          <X size={12} />
        </button>
      </div>

      <div className="settings-dingtalk-form-body">
        {isCreate && (
          <div className="settings-conn-row">
            <label className="settings-conn-label">{t('settingsConnect.channels.common.accountId')}</label>
            <div className="settings-conn-input">
              <input
                type="text"
                value={form.id}
                placeholder="dingtalk-corp-a"
                onChange={(e) => update('id', e.target.value)}
              />
            </div>
          </div>
        )}

        <div className="settings-conn-row">
          <label className="settings-conn-label">AppKey</label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.client_id}
              placeholder={t('settingsConnect.channels.dingtalk.keyPlaceholder')}
              onChange={(e) => update('client_id', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">AppSecret</label>
          <div className="settings-conn-input">
            <input
              type={showSecret ? 'text' : 'password'}
              value={form.client_secret}
              placeholder={hasExistingSecret ? t('settingsConnect.channels.common.secretKeepPlaceholder') : t('settingsConnect.channels.dingtalk.secretPlaceholder')}
              onChange={(e) => update('client_secret', e.target.value)}
              autoComplete="new-password"
            />
            <button
              type="button"
              className="settings-conn-eye"
              onClick={() => setShowSecret((v) => !v)}
              title={showSecret ? t('settingsConnect.channels.common.hide') : t('settingsConnect.channels.common.show')}
            >
              {showSecret ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.common.defaultAgent')}</label>
          <select
            className="settings-dingtalk-select"
            value={form.default_agent}
            onChange={(e) => update('default_agent', e.target.value)}
            disabled={agents.length === 0}
          >
            {agents.length === 0 && <option value="">{t('settingsConnect.channels.common.loadingAgents')}</option>}
            {/* 历史配置的 default_agent 已被删除时，仍把它当一个特殊选项展示，
                避免 select.value 与 option.value 脱节（不然浏览器会把 state
                和"视觉首项"错位） */}
            {form.default_agent && !agents.some((a) => a.id === form.default_agent) && (
              <option value={form.default_agent}>
                {t('settingsConnect.channels.common.deletedAgentOption', { id: form.default_agent })}
              </option>
            )}
            {agents.map((a) => (
              <option key={a.id} value={a.id}>{a.name}（{a.id}）</option>
            ))}
          </select>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">RobotCode <span className="settings-dingtalk-optional">{t('settingsConnect.channels.common.optionalParen')}</span></label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.robot_code}
              placeholder={t('settingsConnect.channels.dingtalk.robotCodePlaceholder')}
              onChange={(e) => update('robot_code', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.common.enableStatus')}</label>
          <div className="settings-conn-input">
            <label className="settings-dingtalk-toggle">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => update('enabled', e.target.checked)}
              />
              <span>{form.enabled ? t('settingsConnect.channels.common.startAfterSave') : t('settingsConnect.channels.common.stopAfterSave')}</span>
            </label>
          </div>
        </div>
      </div>

      {err && (
        <div className="settings-dingtalk-error" style={{ padding: '4px 12px 0' }}>
          <AlertCircle size={12} /> <span>{err}</span>
        </div>
      )}

      <div className="settings-dingtalk-form-foot">
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          {t('settingsConnect.channels.common.cancel')}
        </button>
        <button
          type="button"
          className="settings-dingtalk-btn settings-dingtalk-btn-primary"
          onClick={handleSubmit}
          disabled={saving}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
          {isCreate ? t('settingsConnect.channels.common.createAndStart') : t('settingsConnect.channels.common.saveChanges')}
        </button>
      </div>
    </div>
  )
}

/* ========================================================================
   Matrix 配置面板（GET/POST/PUT/DELETE /v2/channels/configs?channel=matrix）
   ======================================================================== */

function MatrixConfigPanel({ health, healthErr }: {
  health: HealthzResponse | null
  healthErr: string | null
}) {
  const { t } = useI18n()
  const [configs, setConfigs] = useState<ChannelConfigDTO[]>([])
  const [agents, setAgents] = useState<AgentItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)

  const v2On = health?.v2_channels === 'running'

  const refresh = useCallback(async () => {
    if (!v2On) {
      setConfigs([])
      setLoading(false)
      return
    }
    try {
      const res = await fetch(`${API_BASE}/v2/channels/configs?channel=matrix`)
      if (!res.ok) throw new Error(`${res.status}`)
      setConfigs(await res.json())
      setLoadErr(null)
    } catch (e: any) {
      setLoadErr(e.message || t('settingsConnect.channels.common.readFailed'))
    } finally {
      setLoading(false)
    }
  }, [v2On])

  useEffect(() => {
    fetch(`${API_BASE}/agents`)
      .then((res) => res.ok ? res.json() : Promise.reject(`${res.status}`))
      .then((data) => {
        const list: AgentItem[] = (data.agents || []).map((a: any) => ({
          id: a.id,
          name: a.name || a.id,
        }))
        setAgents(list)
      })
      .catch(() => setAgents([]))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  if (!v2On) {
    return (
      <div className="settings-coming-soon">
        <AlertCircle size={20} style={{ flexShrink: 0 }} />
        <div className="settings-coming-soon-text">
          <strong>{t('settingsConnect.channels.v2DisabledTitle')}</strong>
          <p>
            {healthErr
              ? t('settingsConnect.channels.v2HealthError', { error: healthErr })
              : <>{t('settingsConnect.channels.v2DisabledPre')} <code>v2_channels = {health?.v2_channels || 'unknown'}</code>{t('settingsConnect.channels.v2DisabledMid')} <code>LIURUYAN_V2_CHANNELS=1</code> {t('settingsConnect.channels.v2DisabledPost')}</>
            }
          </p>
          <p className="settings-coming-soon-current">
            {t('settingsConnect.channels.matrix.v2Hint')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="settings-channels-status">
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2StatusLabel')}</span>
          <span className="settings-channels-status-value ok">running</span>
        </div>
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2CountLabel')}</span>
          <span className="settings-channels-status-value">{health?.v2_channels_count ?? 0}</span>
        </div>
      </div>

      <section className="settings-dingtalk-list">
        <div className="settings-table-header">
          <span className="settings-table-title">{t('settingsConnect.channels.matrix.listTitle', { count: configs.length })}</span>
          <div className="settings-table-actions">
            <button
              type="button"
              className="settings-table-action"
              onClick={() => setEditing('create')}
              disabled={editing === 'create'}
            >
              <Plus size={13} /> {t('settingsConnect.channels.common.addAccount')}
            </button>
          </div>
        </div>

        {loading && (
          <div className="settings-fetcher-loading">
            <Loader2 size={14} className="spin" /> {t('settingsConnect.channels.common.loading')}
          </div>
        )}
        {loadErr && (
          <div className="settings-fetcher-error">
            <AlertCircle size={13} /> {loadErr}
          </div>
        )}

        {!loading && configs.length === 0 && editing !== 'create' && (
          <div className="settings-coming-soon" style={{ marginTop: 8 }}>
            <AlertCircle size={18} style={{ flexShrink: 0 }} />
            <div className="settings-coming-soon-text">
              <strong>{t('settingsConnect.channels.matrix.emptyTitle')}</strong>
              <p>{t('settingsConnect.channels.matrix.emptyDesc')}</p>
            </div>
          </div>
        )}

        {editing === 'create' && (
          <MatrixConfigForm
            mode="create"
            agents={agents}
            existingIds={new Set(configs.map((c) => c.id))}
            onCancel={() => setEditing(null)}
            onSaved={async () => {
              setEditing(null)
              await refresh()
            }}
          />
        )}

        {configs.map((cfg) => (
          editing === cfg.id ? (
            <MatrixConfigForm
              key={cfg.id}
              mode="edit"
              initial={cfg}
              agents={agents}
              existingIds={new Set(configs.map((c) => c.id))}
              onCancel={() => setEditing(null)}
              onSaved={async () => {
                setEditing(null)
                await refresh()
              }}
            />
          ) : (
            <MatrixConfigCard
              key={cfg.id}
              config={cfg}
              agents={agents}
              onEdit={() => setEditing(cfg.id)}
              onChanged={refresh}
            />
          )
        ))}
      </section>
    </>
  )
}

/* ========================================================================
   单条 Matrix 配置卡片
   ======================================================================== */

function MatrixConfigCard({ config, agents, onEdit, onChanged }: {
  config: ChannelConfigDTO
  agents: AgentItem[]
  onEdit: () => void
  onChanged: () => Promise<void>
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Tauri webview 不支持 window.confirm
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  const agentName = agents.find((a) => a.id === config.config.default_agent)?.name
    || config.config.default_agent
    || t('settingsConnect.channels.common.notSet')
  const homeserver = String(config.config.homeserver_url || '')
  const userId = String(config.config.user_id || '')

  const callAndRefresh = useCallback(async (path: string, method = 'POST') => {
    setBusy(true)
    setErr(null)
    try {
      const res = await fetch(`${API_BASE}${path}`, { method })
      if (!res.ok && res.status !== 204) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onChanged()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.actionFailed'))
    } finally {
      setBusy(false)
    }
  }, [onChanged])

  const toggleEnabled = async () => {
    if (busy) return
    if (config.enabled) {
      await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}/disable`)
    } else {
      await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}/enable`)
    }
  }

  const handleDelete = async () => {
    if (busy) return
    const ok = await askConfirm(t('settingsConnect.channels.matrix.deleteTitle'), t('settingsConnect.channels.matrix.deleteMsg', { id: config.id }), 'danger', t('settingsConnect.channels.common.delete'))
    if (!ok) return
    await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}`, 'DELETE')
  }

  const statusClass = config.status === 'running'
    ? 'ok'
    : config.status === 'error' ? 'fail' : 'idle'

  return (
    <div className="settings-dingtalk-card">
      <div className="settings-dingtalk-card-head">
        <span className={`settings-dingtalk-status-dot ${statusClass}`} />
        <span className="settings-dingtalk-card-id">{config.id}</span>
        <span className="settings-dingtalk-status-text">{config.status}</span>
        <div className="settings-dingtalk-card-actions">
          <label className="settings-dingtalk-toggle">
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={toggleEnabled}
              disabled={busy}
            />
            <span>{config.enabled ? t('settingsConnect.channels.common.enabled') : t('settingsConnect.channels.common.disabled')}</span>
          </label>
          <button
            type="button"
            className="settings-dingtalk-btn"
            onClick={onEdit}
            disabled={busy}
          >
            {t('settingsConnect.channels.common.edit')}
          </button>
          <button
            type="button"
            className="settings-dingtalk-btn settings-dingtalk-btn-danger"
            onClick={handleDelete}
            disabled={busy}
            title={t('settingsConnect.channels.common.delete')}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
      <div className="settings-dingtalk-card-body">
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">Homeserver</span>
          <span className="settings-dingtalk-value"><code>{homeserver || '—'}</code></span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">Bot User ID</span>
          <span className="settings-dingtalk-value"><code>{userId || '—'}</code></span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.common.defaultAgent')}</span>
          <span className="settings-dingtalk-value">{agentName}</span>
        </div>
        {config.last_error && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{config.last_error}</span>
          </div>
        )}
        {err && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{err}</span>
          </div>
        )}
      </div>
      {confirmDialog}
    </div>
  )
}

/* ========================================================================
   Matrix 配置内联表单（创建 + 编辑共用）
   ======================================================================== */

interface MatrixFormState {
  id: string
  homeserver_url: string
  user_id: string
  access_token: string  // "" 表示"未改"（编辑模式）；提交时若为空 → 送 MASK_VALUE
  default_agent: string
  enabled: boolean
}

function MatrixConfigForm({
  mode, initial, agents, existingIds, onCancel, onSaved,
}: {
  mode: 'create' | 'edit'
  initial?: ChannelConfigDTO
  agents: AgentItem[]
  existingIds: Set<string>
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const { t } = useI18n()
  const isCreate = mode === 'create'
  const hasExistingToken = !isCreate && Boolean(initial?.config.access_token)

  const [form, setForm] = useState<MatrixFormState>(() => ({
    id: initial?.id || '',
    homeserver_url: String(initial?.config.homeserver_url || ''),
    user_id: String(initial?.config.user_id || ''),
    access_token: '',  // 编辑模式留空——后端会保留原值
    default_agent: String(initial?.config.default_agent || ''),
    enabled: initial?.enabled ?? true,
  }))
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [showToken, setShowToken] = useState(false)

  const update = <K extends keyof MatrixFormState>(key: K, v: MatrixFormState[K]) => {
    setForm((s) => ({ ...s, [key]: v }))
  }

  // agents 异步加载完后自动选第一个（参照 DingTalk 表单同款守卫）
  useEffect(() => {
    if (agents.length === 0) return
    if (!form.default_agent) {
      update('default_agent', agents[0].id)
    }
  }, [agents, form.default_agent])

  const handleSubmit = async () => {
    setErr(null)
    if (isCreate) {
      const id = form.id.trim()
      if (!id) return setErr(t('settingsConnect.channels.matrix.errIdEmpty'))
      if (existingIds.has(id)) return setErr(t('settingsConnect.channels.common.errIdExists', { id: id }))
    }
    if (!form.homeserver_url.trim()) return setErr(t('settingsConnect.channels.matrix.errHomeserverEmpty'))
    // 简单 URL 格式校验：必须 http:// 或 https://
    if (!/^https?:\/\//.test(form.homeserver_url.trim())) {
      return setErr(t('settingsConnect.channels.matrix.errHomeserverProto'))
    }
    if (!form.user_id.trim()) return setErr(t('settingsConnect.channels.matrix.errUserIdEmpty'))
    if (!form.user_id.startsWith('@') || !form.user_id.includes(':')) {
      return setErr(t('settingsConnect.channels.matrix.errUserIdFormat'))
    }
    if (isCreate && !form.access_token.trim()) return setErr(t('settingsConnect.channels.matrix.errTokenEmpty'))
    if (!form.default_agent) return setErr(t('settingsConnect.channels.common.errNoDefaultAgent'))
    if (agents.length > 0 && !agents.some((a) => a.id === form.default_agent)) {
      return setErr(t('settingsConnect.channels.common.errAgentMissing', { id: form.default_agent }))
    }

    const configPayload: Record<string, any> = {
      homeserver_url: form.homeserver_url.trim(),
      user_id: form.user_id.trim(),
      // 编辑模式 token 留空 → 送 MASK_VALUE 让后端保留；填了就送新值
      access_token: form.access_token || (hasExistingToken ? MASK_VALUE : ''),
      default_agent: form.default_agent,
    }

    setSaving(true)
    try {
      let res: Response
      if (isCreate) {
        res = await fetch(`${API_BASE}/v2/channels/configs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: form.id.trim(),
            channel: 'matrix',
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      } else {
        res = await fetch(`${API_BASE}/v2/channels/configs/${encodeURIComponent(initial!.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      }
      if (!res.ok) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onSaved()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-dingtalk-form">
      <div className="settings-dingtalk-form-head">
        <span>{isCreate ? t('settingsConnect.channels.matrix.addTitle') : t('settingsConnect.channels.common.editHeading', { id: initial?.id })}</span>
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          <X size={12} />
        </button>
      </div>

      <div className="settings-dingtalk-form-body">
        {isCreate && (
          <div className="settings-conn-row">
            <label className="settings-conn-label">{t('settingsConnect.channels.common.accountId')}</label>
            <div className="settings-conn-input">
              <input
                type="text"
                value={form.id}
                placeholder="matrix-personal"
                onChange={(e) => update('id', e.target.value)}
              />
            </div>
          </div>
        )}

        <div className="settings-conn-row">
          <label className="settings-conn-label">Homeserver URL</label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.homeserver_url}
              placeholder="https://matrix.yourdomain.cn"
              onChange={(e) => update('homeserver_url', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">Bot User ID</label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.user_id}
              placeholder="@liuruyan-bot:yourdomain.cn"
              onChange={(e) => update('user_id', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">Access Token</label>
          <div className="settings-conn-input">
            <input
              type={showToken ? 'text' : 'password'}
              value={form.access_token}
              placeholder={hasExistingToken ? t('settingsConnect.channels.common.secretKeepPlaceholder') : t('settingsConnect.channels.matrix.tokenPlaceholder')}
              onChange={(e) => update('access_token', e.target.value)}
              autoComplete="new-password"
            />
            <button
              type="button"
              className="settings-conn-eye"
              onClick={() => setShowToken((v) => !v)}
              title={showToken ? t('settingsConnect.channels.common.hide') : t('settingsConnect.channels.common.show')}
            >
              {showToken ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.common.defaultAgent')}</label>
          <select
            className="settings-dingtalk-select"
            value={form.default_agent}
            onChange={(e) => update('default_agent', e.target.value)}
            disabled={agents.length === 0}
          >
            {agents.length === 0 && <option value="">{t('settingsConnect.channels.common.loadingAgents')}</option>}
            {form.default_agent && !agents.some((a) => a.id === form.default_agent) && (
              <option value={form.default_agent}>
                {t('settingsConnect.channels.common.deletedAgentOption', { id: form.default_agent })}
              </option>
            )}
            {agents.map((a) => (
              <option key={a.id} value={a.id}>{a.name}（{a.id}）</option>
            ))}
          </select>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.common.enableStatus')}</label>
          <div className="settings-conn-input">
            <label className="settings-dingtalk-toggle">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => update('enabled', e.target.checked)}
              />
              <span>{form.enabled ? t('settingsConnect.channels.common.startAfterSave') : t('settingsConnect.channels.common.stopAfterSave')}</span>
            </label>
          </div>
        </div>
      </div>

      {err && (
        <div className="settings-dingtalk-error" style={{ padding: '4px 12px 0' }}>
          <AlertCircle size={12} /> <span>{err}</span>
        </div>
      )}

      <div className="settings-dingtalk-form-foot">
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          {t('settingsConnect.channels.common.cancel')}
        </button>
        <button
          type="button"
          className="settings-dingtalk-btn settings-dingtalk-btn-primary"
          onClick={handleSubmit}
          disabled={saving}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
          {isCreate ? t('settingsConnect.channels.common.createAndStart') : t('settingsConnect.channels.common.saveChanges')}
        </button>
      </div>
    </div>
  )
}

/* ========================================================================
   飞书配置面板（GET/POST/PUT/DELETE /v2/channels/configs?channel=feishu）
   ======================================================================== */

function FeishuConfigPanel({ health, healthErr }: {
  health: HealthzResponse | null
  healthErr: string | null
}) {
  const { t } = useI18n()
  const [configs, setConfigs] = useState<ChannelConfigDTO[]>([])
  const [agents, setAgents] = useState<AgentItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)

  const v2On = health?.v2_channels === 'running'

  const refresh = useCallback(async () => {
    if (!v2On) {
      setConfigs([])
      setLoading(false)
      return
    }
    try {
      const res = await fetch(`${API_BASE}/v2/channels/configs?channel=feishu`)
      if (!res.ok) throw new Error(`${res.status}`)
      setConfigs(await res.json())
      setLoadErr(null)
    } catch (e: any) {
      setLoadErr(e.message || t('settingsConnect.channels.common.readFailed'))
    } finally {
      setLoading(false)
    }
  }, [v2On])

  useEffect(() => {
    fetch(`${API_BASE}/agents`)
      .then((res) => res.ok ? res.json() : Promise.reject(`${res.status}`))
      .then((data) => {
        const list: AgentItem[] = (data.agents || []).map((a: any) => ({
          id: a.id,
          name: a.name || a.id,
        }))
        setAgents(list)
      })
      .catch(() => setAgents([]))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  if (!v2On) {
    return (
      <div className="settings-coming-soon">
        <AlertCircle size={20} style={{ flexShrink: 0 }} />
        <div className="settings-coming-soon-text">
          <strong>{t('settingsConnect.channels.v2DisabledTitle')}</strong>
          <p>
            {healthErr
              ? t('settingsConnect.channels.v2HealthError', { error: healthErr })
              : <>{t('settingsConnect.channels.v2DisabledPre')} <code>v2_channels = {health?.v2_channels || 'unknown'}</code>{t('settingsConnect.channels.v2DisabledMid')} <code>LIURUYAN_V2_CHANNELS=1</code> {t('settingsConnect.channels.v2DisabledPost')}</>
            }
          </p>
          <p className="settings-coming-soon-current">
            {t('settingsConnect.channels.feishu.v2Hint')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="settings-channels-status">
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2StatusLabel')}</span>
          <span className="settings-channels-status-value ok">running</span>
        </div>
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2CountLabel')}</span>
          <span className="settings-channels-status-value">{health?.v2_channels_count ?? 0}</span>
        </div>
      </div>

      <section className="settings-dingtalk-list">
        <div className="settings-table-header">
          <span className="settings-table-title">{t('settingsConnect.channels.feishu.listTitle', { count: configs.length })}</span>
          <div className="settings-table-actions">
            <button
              type="button"
              className="settings-table-action"
              onClick={() => setEditing('create')}
              disabled={editing === 'create'}
            >
              <Plus size={13} /> {t('settingsConnect.channels.common.addAccount')}
            </button>
          </div>
        </div>

        {loading && (
          <div className="settings-fetcher-loading">
            <Loader2 size={14} className="spin" /> {t('settingsConnect.channels.common.loading')}
          </div>
        )}
        {loadErr && (
          <div className="settings-fetcher-error">
            <AlertCircle size={13} /> {loadErr}
          </div>
        )}

        {!loading && configs.length === 0 && editing !== 'create' && (
          <div className="settings-coming-soon" style={{ marginTop: 8 }}>
            <AlertCircle size={18} style={{ flexShrink: 0 }} />
            <div className="settings-coming-soon-text">
              <strong>{t('settingsConnect.channels.feishu.emptyTitle')}</strong>
              <p>{t('settingsConnect.channels.feishu.emptyDesc')}</p>
            </div>
          </div>
        )}

        {editing === 'create' && (
          <FeishuConfigForm
            mode="create"
            agents={agents}
            existingIds={new Set(configs.map((c) => c.id))}
            onCancel={() => setEditing(null)}
            onSaved={async () => {
              setEditing(null)
              await refresh()
            }}
          />
        )}

        {configs.map((cfg) => (
          editing === cfg.id ? (
            <FeishuConfigForm
              key={cfg.id}
              mode="edit"
              initial={cfg}
              agents={agents}
              existingIds={new Set(configs.map((c) => c.id))}
              onCancel={() => setEditing(null)}
              onSaved={async () => {
                setEditing(null)
                await refresh()
              }}
            />
          ) : (
            <FeishuConfigCard
              key={cfg.id}
              config={cfg}
              agents={agents}
              onEdit={() => setEditing(cfg.id)}
              onChanged={refresh}
            />
          )
        ))}
      </section>
    </>
  )
}

/* ========================================================================
   单条飞书配置卡片
   ======================================================================== */

function FeishuConfigCard({ config, agents, onEdit, onChanged }: {
  config: ChannelConfigDTO
  agents: AgentItem[]
  onEdit: () => void
  onChanged: () => Promise<void>
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  // Tauri webview 不支持 window.confirm
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  const agentName = agents.find((a) => a.id === config.config.default_agent)?.name
    || config.config.default_agent
    || t('settingsConnect.channels.common.notSet')
  const appId = String(config.config.app_id || '')
  const maskedAppId = appId.length > 6
    ? `${appId.slice(0, 4)}***${appId.slice(-4)}`
    : appId
  const isIntl = String(config.config.domain || 'feishu') === 'lark'

  const callAndRefresh = useCallback(async (path: string, method = 'POST') => {
    setBusy(true)
    setErr(null)
    try {
      const res = await fetch(`${API_BASE}${path}`, { method })
      if (!res.ok && res.status !== 204) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onChanged()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.actionFailed'))
    } finally {
      setBusy(false)
    }
  }, [onChanged])

  const toggleEnabled = async () => {
    if (busy) return
    if (config.enabled) {
      await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}/disable`)
    } else {
      await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}/enable`)
    }
  }

  const handleDelete = async () => {
    if (busy) return
    const ok = await askConfirm(t('settingsConnect.channels.feishu.deleteTitle'), t('settingsConnect.channels.feishu.deleteMsg', { id: config.id }), 'danger', t('settingsConnect.channels.common.delete'))
    if (!ok) return
    await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}`, 'DELETE')
  }

  const statusClass = config.status === 'running'
    ? 'ok'
    : config.status === 'error' ? 'fail' : 'idle'

  return (
    <div className="settings-dingtalk-card">
      <div className="settings-dingtalk-card-head">
        <span className={`settings-dingtalk-status-dot ${statusClass}`} />
        <span className="settings-dingtalk-card-id">{config.id}</span>
        <span className="settings-dingtalk-status-text">{config.status}</span>
        <div className="settings-dingtalk-card-actions">
          <label className="settings-dingtalk-toggle">
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={toggleEnabled}
              disabled={busy}
            />
            <span>{config.enabled ? t('settingsConnect.channels.common.enabled') : t('settingsConnect.channels.common.disabled')}</span>
          </label>
          <button
            type="button"
            className="settings-dingtalk-btn"
            onClick={onEdit}
            disabled={busy}
          >
            {t('settingsConnect.channels.common.edit')}
          </button>
          <button
            type="button"
            className="settings-dingtalk-btn settings-dingtalk-btn-danger"
            onClick={handleDelete}
            disabled={busy}
            title={t('settingsConnect.channels.common.delete')}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>
      <div className="settings-dingtalk-card-body">
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">AppID</span>
          <span className="settings-dingtalk-value"><code>{maskedAppId || '—'}</code></span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.common.defaultAgent')}</span>
          <span className="settings-dingtalk-value">{agentName}</span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.feishu.editionLabel')}</span>
          <span className="settings-dingtalk-value">{isIntl ? t('settingsConnect.channels.feishu.editionLark') : t('settingsConnect.channels.feishu.editionFeishu')}</span>
        </div>
        {config.last_error && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{config.last_error}</span>
          </div>
        )}
        {err && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{err}</span>
          </div>
        )}
      </div>
      {confirmDialog}
    </div>
  )
}

/* ========================================================================
   飞书配置内联表单（创建 + 编辑共用）
   ======================================================================== */

interface FeishuFormState {
  id: string
  app_id: string
  app_secret: string  // "" 表示未改（编辑模式）；提交时若为空 → 送 MASK_VALUE
  default_agent: string
  domain: 'feishu' | 'lark'
  enabled: boolean
}

function FeishuConfigForm({
  mode, initial, agents, existingIds, onCancel, onSaved,
}: {
  mode: 'create' | 'edit'
  initial?: ChannelConfigDTO
  agents: AgentItem[]
  existingIds: Set<string>
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const { t } = useI18n()
  const isCreate = mode === 'create'
  const hasExistingSecret = !isCreate && Boolean(initial?.config.app_secret)

  const [form, setForm] = useState<FeishuFormState>(() => ({
    id: initial?.id || '',
    app_id: String(initial?.config.app_id || ''),
    app_secret: '',  // 编辑模式留空——后端会保留原值
    default_agent: String(initial?.config.default_agent || ''),
    domain: (String(initial?.config.domain || 'feishu') === 'lark' ? 'lark' : 'feishu') as 'feishu' | 'lark',
    enabled: initial?.enabled ?? true,
  }))
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [showSecret, setShowSecret] = useState(false)

  const update = <K extends keyof FeishuFormState>(key: K, v: FeishuFormState[K]) => {
    setForm((s) => ({ ...s, [key]: v }))
  }

  // agents 异步加载完后自动选第一个（钉钉/Matrix 同款守卫）
  useEffect(() => {
    if (agents.length === 0) return
    if (!form.default_agent) {
      update('default_agent', agents[0].id)
    }
  }, [agents, form.default_agent])

  const handleSubmit = async () => {
    setErr(null)
    if (isCreate) {
      const id = form.id.trim()
      if (!id) return setErr(t('settingsConnect.channels.feishu.errIdEmpty'))
      if (existingIds.has(id)) return setErr(t('settingsConnect.channels.common.errIdExists', { id: id }))
    }
    if (!form.app_id.trim()) return setErr(t('settingsConnect.channels.feishu.errAppIdEmpty'))
    if (isCreate && !form.app_secret.trim()) return setErr(t('settingsConnect.channels.dingtalk.errSecretEmpty'))
    if (!form.default_agent) return setErr(t('settingsConnect.channels.common.errNoDefaultAgent'))
    if (agents.length > 0 && !agents.some((a) => a.id === form.default_agent)) {
      return setErr(t('settingsConnect.channels.common.errAgentMissing', { id: form.default_agent }))
    }

    const configPayload: Record<string, any> = {
      app_id: form.app_id.trim(),
      app_secret: form.app_secret || (hasExistingSecret ? MASK_VALUE : ''),
      default_agent: form.default_agent,
      domain: form.domain,
    }

    setSaving(true)
    try {
      let res: Response
      if (isCreate) {
        res = await fetch(`${API_BASE}/v2/channels/configs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: form.id.trim(),
            channel: 'feishu',
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      } else {
        res = await fetch(`${API_BASE}/v2/channels/configs/${encodeURIComponent(initial!.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      }
      if (!res.ok) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onSaved()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-dingtalk-form">
      <div className="settings-dingtalk-form-head">
        <span>{isCreate ? t('settingsConnect.channels.feishu.addTitle') : t('settingsConnect.channels.common.editHeading', { id: initial?.id })}</span>
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          <X size={12} />
        </button>
      </div>

      <div className="settings-dingtalk-form-body">
        {isCreate && (
          <div className="settings-conn-row">
            <label className="settings-conn-label">{t('settingsConnect.channels.common.accountId')}</label>
            <div className="settings-conn-input">
              <input
                type="text"
                value={form.id}
                placeholder="feishu-corp-a"
                onChange={(e) => update('id', e.target.value)}
              />
            </div>
          </div>
        )}

        <div className="settings-conn-row">
          <label className="settings-conn-label">AppID</label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.app_id}
              placeholder={t('settingsConnect.channels.feishu.appIdPlaceholder')}
              onChange={(e) => update('app_id', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">AppSecret</label>
          <div className="settings-conn-input">
            <input
              type={showSecret ? 'text' : 'password'}
              value={form.app_secret}
              placeholder={hasExistingSecret ? t('settingsConnect.channels.common.secretKeepPlaceholder') : t('settingsConnect.channels.feishu.secretPlaceholder')}
              onChange={(e) => update('app_secret', e.target.value)}
              autoComplete="new-password"
            />
            <button
              type="button"
              className="settings-conn-eye"
              onClick={() => setShowSecret((v) => !v)}
              title={showSecret ? t('settingsConnect.channels.common.hide') : t('settingsConnect.channels.common.show')}
            >
              {showSecret ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.common.defaultAgent')}</label>
          <select
            className="settings-dingtalk-select"
            value={form.default_agent}
            onChange={(e) => update('default_agent', e.target.value)}
            disabled={agents.length === 0}
          >
            {agents.length === 0 && <option value="">{t('settingsConnect.channels.common.loadingAgents')}</option>}
            {form.default_agent && !agents.some((a) => a.id === form.default_agent) && (
              <option value={form.default_agent}>
                {t('settingsConnect.channels.common.deletedAgentOption', { id: form.default_agent })}
              </option>
            )}
            {agents.map((a) => (
              <option key={a.id} value={a.id}>{a.name}（{a.id}）</option>
            ))}
          </select>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.feishu.editionLabel')}</label>
          <div className="settings-conn-input">
            <label className="settings-dingtalk-toggle">
              <input
                type="checkbox"
                checked={form.domain === 'lark'}
                onChange={(e) => update('domain', e.target.checked ? 'lark' : 'feishu')}
              />
              <span>{form.domain === 'lark' ? t('settingsConnect.channels.feishu.editionLark') : t('settingsConnect.channels.feishu.editionFeishu')}</span>
            </label>
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.common.enableStatus')}</label>
          <div className="settings-conn-input">
            <label className="settings-dingtalk-toggle">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => update('enabled', e.target.checked)}
              />
              <span>{form.enabled ? t('settingsConnect.channels.common.startAfterSave') : t('settingsConnect.channels.common.stopAfterSave')}</span>
            </label>
          </div>
        </div>
      </div>

      {err && (
        <div className="settings-dingtalk-error" style={{ padding: '4px 12px 0' }}>
          <AlertCircle size={12} /> <span>{err}</span>
        </div>
      )}

      <div className="settings-dingtalk-form-foot">
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          {t('settingsConnect.channels.common.cancel')}
        </button>
        <button
          type="button"
          className="settings-dingtalk-btn settings-dingtalk-btn-primary"
          onClick={handleSubmit}
          disabled={saving}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
          {isCreate ? t('settingsConnect.channels.common.createAndStart') : t('settingsConnect.channels.common.saveChanges')}
        </button>
      </div>
    </div>
  )
}

/* ========================================================================
   微信 / 企业微信配置面板（GET/POST/PUT/DELETE /v2/channels/configs?channel=wechat）
   ======================================================================== */

function WeChatConfigPanel({ health, healthErr }: {
  health: HealthzResponse | null
  healthErr: string | null
}) {
  const { t } = useI18n()
  const [configs, setConfigs] = useState<ChannelConfigDTO[]>([])
  const [agents, setAgents] = useState<AgentItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [showGuide, setShowGuide] = useState(true)

  const v2On = health?.v2_channels === 'running'

  const refresh = useCallback(async () => {
    if (!v2On) {
      setConfigs([])
      setLoading(false)
      return
    }
    try {
      const res = await fetch(`${API_BASE}/v2/channels/configs?channel=wechat`)
      if (!res.ok) throw new Error(`${res.status}`)
      setConfigs(await res.json())
      setLoadErr(null)
    } catch (e: any) {
      setLoadErr(e.message || t('settingsConnect.channels.common.readFailed'))
    } finally {
      setLoading(false)
    }
  }, [v2On])

  useEffect(() => {
    fetch(`${API_BASE}/agents`)
      .then((res) => res.ok ? res.json() : Promise.reject(`${res.status}`))
      .then((data) => {
        const list: AgentItem[] = (data.agents || []).map((a: any) => ({
          id: a.id,
          name: a.name || a.id,
        }))
        setAgents(list)
      })
      .catch(() => setAgents([]))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  if (!v2On) {
    return (
      <div className="settings-coming-soon">
        <AlertCircle size={20} style={{ flexShrink: 0 }} />
        <div className="settings-coming-soon-text">
          <strong>{t('settingsConnect.channels.v2DisabledTitle')}</strong>
          <p>
            {healthErr
              ? t('settingsConnect.channels.v2HealthError', { error: healthErr })
              : <>{t('settingsConnect.channels.v2DisabledPre')} <code>v2_channels = {health?.v2_channels || 'unknown'}</code>{t('settingsConnect.channels.v2DisabledMid')} <code>LIURUYAN_V2_CHANNELS=1</code> {t('settingsConnect.channels.v2DisabledPost')}</>
            }
          </p>
          <p className="settings-coming-soon-current">
            {t('settingsConnect.channels.wechat.v2Hint')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="settings-channels-status">
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2StatusLabel')}</span>
          <span className="settings-channels-status-value ok">running</span>
        </div>
        <div className="settings-channels-status-row">
          <span className="settings-channels-status-label">{t('settingsConnect.channels.v2CountLabel')}</span>
          <span className="settings-channels-status-value">{health?.v2_channels_count ?? 0}</span>
        </div>
      </div>

      {/* 极速微信互通指引卡片 */}
      <div
        style={{
          background: 'rgba(7, 193, 96, 0.06)',
          border: '1px solid rgba(7, 193, 96, 0.25)',
          borderRadius: '10px',
          padding: '14px 16px',
          marginBottom: '20px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            cursor: 'pointer',
            userSelect: 'none',
          }}
          onClick={() => setShowGuide(!showGuide)}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ fontSize: '15px' }}>💡</span>
            <strong style={{ fontSize: '13px', color: '#07c160' }}>
              {t('settingsConnect.channels.wechat.guideTitle')}
            </strong>
          </div>
          <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            {showGuide ? t('settingsConnect.channels.wechat.guideCollapse') : t('settingsConnect.channels.wechat.guideExpand')}
          </span>
        </div>

        {showGuide && (
          <div style={{ marginTop: '10px', fontSize: '12px', lineHeight: '1.8', color: 'var(--text-secondary)' }}>
            <div>{t('settingsConnect.channels.wechat.guideStep1Pre')} <a href="https://work.weixin.qq.com" target="_blank" rel="noreferrer" style={{ color: '#07c160', fontWeight: 600 }}>work.weixin.qq.com</a> {t('settingsConnect.channels.wechat.guideStep1Post')}</div>
            <div>{t('settingsConnect.channels.wechat.guideStep2Pre')} <code>AgentId</code> {t('settingsConnect.channels.wechat.guideStep2Mid')} <code>Secret</code>。</div>
            <div>{t('settingsConnect.channels.wechat.guideStep3Pre')} <code>{t('settingsConnect.channels.wechat.guideStep3Code')}</code>。</div>
            <div>{t('settingsConnect.channels.wechat.guideStep4Pre')}<strong>{t('settingsConnect.channels.wechat.guideStep4Strong')}</strong>{t('settingsConnect.channels.wechat.guideStep4Post')}</div>
            <div style={{ color: 'var(--text-color)', marginTop: '4px', fontWeight: 600 }}>
              {t('settingsConnect.channels.wechat.guideTip')}
            </div>
          </div>
        )}
      </div>

      <section className="settings-dingtalk-list">
        <div className="settings-table-header">
          <span className="settings-table-title">{t('settingsConnect.channels.wechat.listTitle', { count: configs.length })}</span>
          <div className="settings-table-actions">
            <button
              type="button"
              className="settings-table-action"
              onClick={() => setEditing('create')}
              disabled={editing === 'create'}
            >
              <Plus size={13} /> {t('settingsConnect.channels.common.addAccount')}
            </button>
          </div>
        </div>

        {loading && (
          <div className="settings-fetcher-loading">
            <Loader2 size={14} className="spin" /> {t('settingsConnect.channels.common.loading')}
          </div>
        )}
        {loadErr && (
          <div className="settings-fetcher-error">
            <AlertCircle size={13} /> {loadErr}
          </div>
        )}

        {!loading && configs.length === 0 && editing !== 'create' && (
          <div className="settings-coming-soon" style={{ marginTop: 8 }}>
            <AlertCircle size={18} style={{ flexShrink: 0 }} />
            <div className="settings-coming-soon-text">
              <strong>{t('settingsConnect.channels.wechat.emptyTitle')}</strong>
              <p>{t('settingsConnect.channels.wechat.emptyDesc')}</p>
            </div>
          </div>
        )}

        {editing === 'create' && (
          <WeChatConfigForm
            mode="create"
            agents={agents}
            existingIds={new Set(configs.map((c) => c.id))}
            onCancel={() => setEditing(null)}
            onSaved={async () => {
              setEditing(null)
              await refresh()
            }}
          />
        )}

        {configs.map((cfg) => (
          editing === cfg.id ? (
            <WeChatConfigForm
              key={cfg.id}
              mode="edit"
              initial={cfg}
              agents={agents}
              existingIds={new Set(configs.map((c) => c.id))}
              onCancel={() => setEditing(null)}
              onSaved={async () => {
                setEditing(null)
                await refresh()
              }}
            />
          ) : (
            <WeChatConfigCard
              key={cfg.id}
              config={cfg}
              agents={agents}
              onEdit={() => setEditing(cfg.id)}
              onChanged={refresh}
            />
          )
        ))}
      </section>
    </>
  )
}

/* ========================================================================
   单条微信配置卡片
   ======================================================================== */

function WeChatConfigCard({ config, agents, onEdit, onChanged }: {
  config: ChannelConfigDTO
  agents: AgentItem[]
  onEdit: () => void
  onChanged: () => Promise<void>
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  const agentName = agents.find((a) => a.id === config.config.default_agent)?.name
    || config.config.default_agent
    || t('settingsConnect.channels.common.notSet')
  const corpId = String(config.config.corp_id || '')
  const maskedCorpId = corpId.length > 8
    ? `${corpId.slice(0, 4)}***${corpId.slice(-4)}`
    : corpId
  const agentId = String(config.config.agent_id || '')

  const callAndRefresh = useCallback(async (path: string, method = 'POST') => {
    setBusy(true)
    setErr(null)
    try {
      const res = await fetch(`${API_BASE}${path}`, { method })
      if (!res.ok) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onChanged()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.actionFailed'))
    } finally {
      setBusy(false)
    }
  }, [onChanged])

  const handleDelete = async () => {
    const ok = await askConfirm(t('settingsConnect.channels.wechat.deleteTitle'), t('settingsConnect.channels.wechat.deleteMsg', { id: config.id }), 'danger', t('settingsConnect.channels.common.delete'))
    if (!ok) return
    await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}`, 'DELETE')
  }

  const handleToggle = async () => {
    const action = config.enabled ? 'disable' : 'enable'
    await callAndRefresh(`/v2/channels/configs/${encodeURIComponent(config.id)}/${action}`)
  }

  const statusClass = config.status === 'running'
    ? 'ok'
    : config.status === 'error'
    ? 'error'
    : 'stopped'

  return (
    <div className={`settings-dingtalk-card ${config.enabled ? 'enabled' : 'disabled'}`}>
      <div className="settings-dingtalk-card-head">
        <div className="settings-dingtalk-card-title">
          <strong>{config.id}</strong>
          <span className={`settings-channel-status ${statusClass}`}>
            {config.status}
          </span>
        </div>
        <div className="settings-dingtalk-card-actions">
          <label className="settings-dingtalk-switch" title={config.enabled ? t('settingsConnect.channels.wechat.switchDisableTitle') : t('settingsConnect.channels.wechat.switchEnableTitle')}>
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={handleToggle}
              disabled={busy}
            />
            <span className="settings-dingtalk-slider" />
          </label>
          <button
            type="button"
            className="settings-dingtalk-btn"
            onClick={onEdit}
            disabled={busy}
            title={t('settingsConnect.channels.common.edit')}
          >
            {t('settingsConnect.channels.common.edit')}
          </button>
          <button
            type="button"
            className="settings-dingtalk-btn settings-dingtalk-btn-danger"
            onClick={handleDelete}
            disabled={busy}
            title={t('settingsConnect.channels.common.delete')}
          >
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      <div className="settings-dingtalk-card-body">
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.wechat.guideStep3Code')}</span>
          <span className="settings-dingtalk-value font-mono">{maskedCorpId}</span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.wechat.agentIdLabel')}</span>
          <span className="settings-dingtalk-value font-mono">{agentId || t('settingsConnect.channels.wechat.notConfigured')}</span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.wechat.defaultRouteLabel')}</span>
          <span className="settings-dingtalk-value">{agentName}</span>
        </div>
        <div className="settings-dingtalk-row">
          <span className="settings-dingtalk-label">{t('settingsConnect.channels.wechat.touserLabel')}</span>
          <span className="settings-dingtalk-value font-mono">{config.config.touser || '@all'}</span>
        </div>
        {config.last_error && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{config.last_error}</span>
          </div>
        )}
        {err && (
          <div className="settings-dingtalk-row settings-dingtalk-error">
            <AlertCircle size={12} />
            <span>{err}</span>
          </div>
        )}
      </div>
      {confirmDialog}
    </div>
  )
}

/* ========================================================================
   微信配置内联表单（创建 + 编辑共用）
   ======================================================================== */

interface WeChatFormState {
  id: string
  corp_id: string
  corp_secret: string
  agent_id: string
  default_agent: string
  touser: string
  enabled: boolean
}

function WeChatConfigForm({
  mode, initial, agents, existingIds, onCancel, onSaved,
}: {
  mode: 'create' | 'edit'
  initial?: ChannelConfigDTO
  agents: AgentItem[]
  existingIds: Set<string>
  onCancel: () => void
  onSaved: () => Promise<void>
}) {
  const { t } = useI18n()
  const isCreate = mode === 'create'
  const hasExistingSecret = !isCreate && Boolean(initial?.config.corp_secret)

  const [form, setForm] = useState<WeChatFormState>(() => ({
    id: initial?.id || '',
    corp_id: String(initial?.config.corp_id || ''),
    corp_secret: '',
    agent_id: String(initial?.config.agent_id || ''),
    default_agent: String(initial?.config.default_agent || ''),
    touser: String(initial?.config.touser || '@all'),
    enabled: initial?.enabled ?? true,
  }))
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [showSecret, setShowSecret] = useState(false)

  const update = <K extends keyof WeChatFormState>(key: K, v: WeChatFormState[K]) => {
    setForm((s) => ({ ...s, [key]: v }))
  }

  useEffect(() => {
    if (agents.length === 0) return
    if (!form.default_agent) {
      update('default_agent', agents[0].id)
    }
  }, [agents, form.default_agent])

  const handleTestConnection = async () => {
    setTestResult(null)
    const corpId = form.corp_id.trim()
    const corpSecret = form.corp_secret.trim()

    if (!corpId) {
      setTestResult({ ok: false, message: t('settingsConnect.channels.wechat.testErrCorpId') })
      return
    }
    if (!corpSecret && !hasExistingSecret) {
      setTestResult({ ok: false, message: t('settingsConnect.channels.wechat.testErrSecret') })
      return
    }

    setTesting(true)
    try {
      const res = await fetch(`${API_BASE}/v2/channels/wechat/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          corp_id: corpId,
          corp_secret: corpSecret || (hasExistingSecret ? MASK_VALUE : ''),
        }),
      })
      if (!res.ok) {
        throw new Error(t('settingsConnect.channels.wechat.testErrHttp', { status: res.status }))
      }
      const data = await res.json()
      setTestResult(data)
    } catch (e: any) {
      setTestResult({ ok: false, message: e.message || t('settingsConnect.channels.wechat.testErrNetwork') })
    } finally {
      setTesting(false)
    }
  }

  const handleSubmit = async () => {
    setErr(null)
    if (isCreate) {
      const id = form.id.trim()
      if (!id) return setErr(t('settingsConnect.channels.wechat.errIdEmpty'))
      if (existingIds.has(id)) return setErr(t('settingsConnect.channels.common.errIdExists', { id: id }))
    }
    if (!form.corp_id.trim()) return setErr(t('settingsConnect.channels.wechat.errCorpIdEmpty'))
    if (isCreate && !form.corp_secret.trim()) return setErr(t('settingsConnect.channels.wechat.errSecretEmpty'))
    if (!form.agent_id.trim()) return setErr(t('settingsConnect.channels.wechat.errAgentIdEmpty'))
    if (!form.default_agent) return setErr(t('settingsConnect.channels.common.errNoDefaultAgent'))
    if (agents.length > 0 && !agents.some((a) => a.id === form.default_agent)) {
      return setErr(t('settingsConnect.channels.common.errAgentMissingShort', { id: form.default_agent }))
    }

    const configPayload: Record<string, any> = {
      corp_id: form.corp_id.trim(),
      corp_secret: form.corp_secret || (hasExistingSecret ? MASK_VALUE : ''),
      agent_id: form.agent_id.trim(),
      default_agent: form.default_agent,
      touser: form.touser.trim() || '@all',
    }

    setSaving(true)
    try {
      let res: Response
      if (isCreate) {
        res = await fetch(`${API_BASE}/v2/channels/configs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: form.id.trim(),
            channel: 'wechat',
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      } else {
        res = await fetch(`${API_BASE}/v2/channels/configs/${encodeURIComponent(initial!.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            config: configPayload,
            enabled: form.enabled,
          }),
        })
      }
      if (!res.ok) {
        const body = await res.text()
        throw new Error(`${res.status}: ${body}`)
      }
      await onSaved()
    } catch (e: any) {
      setErr(e.message || t('settingsConnect.channels.common.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="settings-dingtalk-form">
      <div className="settings-dingtalk-form-head">
        <span>{isCreate ? t('settingsConnect.channels.wechat.addTitle') : t('settingsConnect.channels.common.editHeading', { id: initial?.id })}</span>
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          <X size={12} />
        </button>
      </div>

      <div className="settings-dingtalk-form-body">
        {isCreate && (
          <div className="settings-conn-row">
            <label className="settings-conn-label">{t('settingsConnect.channels.common.accountId')}</label>
            <div className="settings-conn-input">
              <input
                type="text"
                value={form.id}
                placeholder="wechat-work"
                onChange={(e) => update('id', e.target.value)}
              />
            </div>
          </div>
        )}

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.wechat.guideStep3Code')}</label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.corp_id}
              placeholder="ww1234567890abcdef"
              onChange={(e) => update('corp_id', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.wechat.secretLabel')}</label>
          <div className="settings-conn-input" style={{ position: 'relative' }}>
            <input
              type={showSecret ? 'text' : 'password'}
              value={form.corp_secret}
              placeholder={hasExistingSecret ? t('settingsConnect.channels.wechat.secretKeepPlaceholder') : t('settingsConnect.channels.wechat.secretPlaceholder')}
              onChange={(e) => update('corp_secret', e.target.value)}
            />
            <button
              type="button"
              className="settings-eye-btn"
              onClick={() => setShowSecret((v) => !v)}
              tabIndex={-1}
            >
              {showSecret ? <EyeOff size={13} /> : <Eye size={13} />}
            </button>
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.wechat.agentIdLabel')}</label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.agent_id}
              placeholder="1000002"
              onChange={(e) => update('agent_id', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.wechat.defaultRouteLabel')}</label>
          <div className="settings-conn-input">
            <select
              value={form.default_agent}
              onChange={(e) => update('default_agent', e.target.value)}
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.id})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.wechat.touserLabel')}</label>
          <div className="settings-conn-input">
            <input
              type="text"
              value={form.touser}
              placeholder={t('settingsConnect.channels.wechat.touserPlaceholder')}
              onChange={(e) => update('touser', e.target.value)}
            />
          </div>
        </div>

        <div className="settings-conn-row">
          <label className="settings-conn-label">{t('settingsConnect.channels.wechat.autoStartLabel')}</label>
          <div className="settings-conn-input" style={{ display: 'flex', alignItems: 'center', height: '32px' }}>
            <label className="settings-dingtalk-switch">
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => update('enabled', e.target.checked)}
              />
              <span className="settings-dingtalk-slider" />
            </label>
          </div>
        </div>

        {/* 测试连通性按钮与反馈 */}
        <div style={{ marginTop: '12px', paddingTop: '12px', borderTop: '1px solid var(--border-light)' }}>
          <button
            type="button"
            className="settings-dingtalk-btn"
            onClick={handleTestConnection}
            disabled={testing || saving}
            style={{ width: '100%', justifyContent: 'center', padding: '6px 12px' }}
          >
            {testing ? <Loader2 size={13} className="spin" /> : null}
            <span>{testing ? t('settingsConnect.channels.wechat.testingBtn') : t('settingsConnect.channels.wechat.testBtn')}</span>
          </button>

          {testResult && (
            <div
              style={{
                marginTop: '8px',
                padding: '8px 12px',
                borderRadius: '6px',
                fontSize: '12px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                background: testResult.ok ? 'rgba(7, 193, 96, 0.1)' : 'rgba(239, 68, 68, 0.1)',
                border: `1px solid ${testResult.ok ? 'rgba(7, 193, 96, 0.3)' : 'rgba(239, 68, 68, 0.3)'}`,
                color: testResult.ok ? '#07c160' : '#f87171',
              }}
            >
              {testResult.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
              <span>{testResult.message}</span>
            </div>
          )}
        </div>

        {err && <div className="settings-dingtalk-err">{err}</div>}
      </div>

      <div className="settings-dingtalk-form-foot">
        <button type="button" className="settings-dingtalk-btn" onClick={onCancel} disabled={saving}>
          {t('settingsConnect.channels.common.cancel')}
        </button>
        <button
          type="button"
          className="settings-dingtalk-btn settings-dingtalk-btn-primary"
          onClick={handleSubmit}
          disabled={saving}
          style={{ background: '#07c160', borderColor: '#07c160' }}
        >
          {saving ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
          {isCreate ? t('settingsConnect.channels.common.createAndStart') : t('settingsConnect.channels.common.saveChanges')}
        </button>
      </div>
    </div>
  )
}

/* ========================================================================
   规划中频道（qq / telegram）
   ======================================================================== */

function PlannedChannelDetail({ channel }: { channel: ChannelDef }) {
  const { t } = useI18n()
  return (
    <div className="settings-coming-soon">
      <AlertCircle size={20} style={{ flexShrink: 0 }} />
      <div className="settings-coming-soon-text">
        <strong>{t('settingsConnect.channels.planned.title', { name: channel.name })}</strong>
        <p>
          {t('settingsConnect.channels.planned.desc', { name: channel.name })}
        </p>
        <p className="settings-coming-soon-current">
          {t('settingsConnect.channels.planned.contribPre')} <code>backend/channels/</code> {t('settingsConnect.channels.planned.contribMid')}
          <code> dingtalk.py</code> / <code>web.py</code> {t('settingsConnect.channels.planned.contribPost')}
        </p>
      </div>
    </div>
  )
}
