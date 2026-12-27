/**
 * GatewayTokensPanel —— 令牌与端点管理。
 *
 * 信息架构（单层分组卡片 + 1px 发丝分割线）：
 *   1. 接口地址（OpenAI 兼容 / Anthropic 原生合并为双行分组卡片）
 *   2. 访问令牌（精修密钥胶囊 + 渐进披露策略 + ··· 更多菜单）
 *   3. 对外暴露的模型 ID（按需展开 + 本地搜索 + 一键复制）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react'
import { useConfirmDialog } from '../ConfirmDialog'
import {
  createGatewayToken,
  deleteGatewayTokenEntry,
  gatewayAnthropicBaseUrl,
  gatewayOpenAIBaseUrl,
  listAdminModels,
  listGatewayTokens,
  rotateGatewayTokenEntry,
  updateGatewayTokenEntry,
  type GatewayAliasMap,
  type GatewayModelInfo,
  type GatewayTokenEntry,
  type GatewayTokenQuota,
} from '../../api/gateway'

interface Props {
  enabled: boolean
  /** 父级（GatewaySettings）已拉取的别名表；模型速查抽屉会使用。 */
  aliases: GatewayAliasMap
}

type EditableQuota = {
  calls_per_minute: string
  calls_per_day: string
  total_tokens_per_day: string
}

const EMPTY_QUOTA: EditableQuota = {
  calls_per_minute: '',
  calls_per_day: '',
  total_tokens_per_day: '',
}

function quotaToInput(q: GatewayTokenQuota): EditableQuota {
  return {
    calls_per_minute: q.calls_per_minute == null ? '' : String(q.calls_per_minute),
    calls_per_day: q.calls_per_day == null ? '' : String(q.calls_per_day),
    total_tokens_per_day: q.total_tokens_per_day == null ? '' : String(q.total_tokens_per_day),
  }
}

function inputToQuota(q: EditableQuota): Partial<GatewayTokenQuota> {
  const norm = (s: string): number | null => {
    const t = s.trim()
    if (!t) return null
    const n = parseInt(t, 10)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  return {
    calls_per_minute: norm(q.calls_per_minute),
    calls_per_day: norm(q.calls_per_day),
    total_tokens_per_day: norm(q.total_tokens_per_day),
  }
}

export default function GatewayTokensPanel({ enabled, aliases }: Props) {
  const [tokens, setTokens] = useState<GatewayTokenEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()
  const [busy, setBusy] = useState<string | null>(null)

  const [creating, setCreating] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [draftQuota, setDraftQuota] = useState<EditableQuota>(EMPTY_QUOTA)
  const [draftAllow, setDraftAllow] = useState('')
  const [draftDeny, setDraftDeny] = useState('')
  const [draftAllowIps, setDraftAllowIps] = useState('')

  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editQuota, setEditQuota] = useState<EditableQuota>(EMPTY_QUOTA)
  const [editAllow, setEditAllow] = useState('')
  const [editDeny, setEditDeny] = useState('')
  const [editAllowIps, setEditAllowIps] = useState('')

  const openaiBase = gatewayOpenAIBaseUrl()
  const anthropicBase = gatewayAnthropicBaseUrl()

  const refresh = useCallback(async () => {
    setError(null)
    try {
      setTokens(await listGatewayTokens())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      return
    }
    void refresh()
  }, [enabled, refresh])

  // 点击外部或按 Escape 关闭更多菜单
  useEffect(() => {
    if (!openMenuId) return
    const onDocClick = () => setOpenMenuId(null)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenuId(null)
    }
    document.addEventListener('click', onDocClick)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenuId])

  const copy = (key: string, txt: string) => {
    void navigator.clipboard.writeText(txt)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500)
  }

  const toggleReveal = (id: string) => {
    setRevealed((m) => ({ ...m, [id]: !m[id] }))
  }

  const resetCreateForm = () => {
    setCreating(false)
    setDraftName('')
    setDraftQuota(EMPTY_QUOTA)
    setDraftAllow('')
    setDraftDeny('')
    setDraftAllowIps('')
  }

  const handleCreate = async () => {
    const name = draftName.trim()
    if (!name) {
      setError('请填写令牌名字')
      return
    }
    setBusy('create')
    try {
      const created = await createGatewayToken({
        name,
        quota: inputToQuota(draftQuota),
        allow_models: parseList(draftAllow),
        deny_models: parseList(draftDeny),
        allow_ips: parseList(draftAllowIps),
      })
      setRevealed((m) => ({ ...m, [created.id]: true }))
      resetCreateForm()
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleToggleDisabled = async (t: GatewayTokenEntry) => {
    setOpenMenuId(null)
    setBusy(t.id)
    try {
      await updateGatewayTokenEntry(t.id, { disabled: !t.disabled })
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleResetKey = async (t: GatewayTokenEntry) => {
    setOpenMenuId(null)
    const ok = await askConfirm(
      '重置令牌密钥',
      `重置「${t.name}」的密钥？\n\n旧密钥立即失效，外部客户端需要换上新的。`,
      'warning',
      '重置',
    )
    if (!ok) return
    setBusy(t.id)
    try {
      await rotateGatewayTokenEntry(t.id)
      setRevealed((m) => ({ ...m, [t.id]: true }))
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const handleDelete = async (t: GatewayTokenEntry) => {
    setOpenMenuId(null)
    const ok = await askConfirm(
      '删除令牌',
      `删除「${t.name}」？\n\n不可撤销，该令牌立即失效。`,
      'danger',
      '删除',
    )
    if (!ok) return
    setBusy(t.id)
    try {
      await deleteGatewayTokenEntry(t.id)
      if (editingId === t.id) setEditingId(null)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  const beginEdit = (t: GatewayTokenEntry) => {
    setOpenMenuId(null)
    if (editingId === t.id) {
      setEditingId(null)
      return
    }
    setEditingId(t.id)
    setEditQuota(quotaToInput(t.quota))
    setEditAllow(t.allow_models.join('\n'))
    setEditDeny(t.deny_models.join('\n'))
    setEditAllowIps(t.allow_ips.join('\n'))
  }

  const handleSaveEdit = async (t: GatewayTokenEntry) => {
    setBusy(t.id)
    try {
      await updateGatewayTokenEntry(t.id, {
        quota: inputToQuota(editQuota),
        allow_models: parseList(editAllow),
        deny_models: parseList(editDeny),
        allow_ips: parseList(editAllowIps),
      })
      setEditingId(null)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(null)
    }
  }

  if (!enabled) return null

  return (
    <>
      {/* 1. 接口地址（双行单卡，去掉双层嵌套边框） */}
      <section className="gw-section">
        <div className="gw-section-head">
          <span className="gw-section-title">接口地址</span>
          <span className="gw-section-hint">客户端自动拼接路径后缀</span>
        </div>
        <div className="gw-card is-clipped gw-divider-y">
          <EndpointRow
            label="OpenAI 兼容"
            badge="POST /v1"
            url={openaiBase}
            copied={copiedKey === 'oa'}
            onCopy={() => copy('oa', openaiBase)}
          />
          <EndpointRow
            label="Anthropic 原生"
            badge="POST /messages"
            url={anthropicBase}
            copied={copiedKey === 'ap'}
            onCopy={() => copy('ap', anthropicBase)}
          />
        </div>
      </section>

      {error && (
        <div className="gw-alert is-error">
          <AlertCircle size={14} />
          <span className="gw-alert-text">{error}</span>
          <button type="button" className="gw-btn-icon is-sm" onClick={() => setError(null)} aria-label="关闭错误">
            ×
          </button>
        </div>
      )}

      {/* 2. 访问令牌（单容器发丝线分组） */}
      <section className="gw-section">
        <div className="gw-section-head">
          <div className="gw-section-title-group">
            <span className="gw-section-title">访问令牌</span>
            {!loading && <span className="gw-count-pill">{tokens.length}</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="gw-btn-icon is-bordered"
              onClick={() => void refresh()}
              disabled={loading}
              title="刷新令牌列表"
              aria-label="刷新令牌列表"
            >
              <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            </button>
            <button
              type="button"
              className="gw-btn-primary"
              onClick={() => setCreating(true)}
              disabled={creating}
            >
              <Plus size={13} />
              <span>新建令牌</span>
            </button>
          </div>
        </div>

        {creating && (
          <div className="gw-form-drawer">
            <div className="gw-field-group">
              <label className="gw-field-label">令牌名称</label>
              <input
                type="text"
                autoFocus
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                placeholder="例如：Cursor 插件、本地脚本、手机客户端"
                className="gw-input"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && draftName.trim()) void handleCreate()
                  if (e.key === 'Escape') resetCreateForm()
                }}
              />
            </div>

            <div className="gw-field-group">
              <span className="gw-field-label">
                配额限流 <span className="gw-field-hint">（留空表示不限制）</span>
              </span>
              <QuotaInputs value={draftQuota} onChange={setDraftQuota} />
            </div>

            <div className="gw-field-group">
              <span className="gw-field-label">
                限定模型 <span className="gw-field-hint">（可选 · 每行一条，写别名或 provider:model）</span>
              </span>
              <AllowDenyInputs
                allow={draftAllow}
                deny={draftDeny}
                onAllow={setDraftAllow}
                onDeny={setDraftDeny}
              />
            </div>

            <div className="gw-field-group">
              <span className="gw-field-label">
                IP 白名单 <span className="gw-field-hint">（可选 · 留空不限制）</span>
              </span>
              <AllowIpsInput value={draftAllowIps} onChange={setDraftAllowIps} />
            </div>

            <div className="gw-form-actions">
              <button
                type="button"
                className="gw-btn-ghost"
                onClick={resetCreateForm}
                disabled={busy === 'create'}
              >
                取消
              </button>
              <button
                type="button"
                className="gw-btn-primary"
                onClick={() => void handleCreate()}
                disabled={busy === 'create' || !draftName.trim()}
              >
                {busy === 'create' ? <Loader2 size={13} className="spin" /> : <CheckCircle2 size={13} />}
                <span>创建令牌</span>
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="gw-card gw-loading">
            <Loader2 size={14} className="spin" />
            <span>加载令牌中…</span>
          </div>
        ) : tokens.length === 0 && !creating ? (
          <div className="gw-card gw-empty-card">
            <div className="gw-empty-icon">
              <KeyRound size={18} />
            </div>
            <div className="gw-empty-title">还没有访问令牌</div>
            <p className="gw-empty-desc">创建一个令牌，填进外部客户端的 API Key 即可开始调用。</p>
            <button type="button" className="gw-btn-primary" onClick={() => setCreating(true)}>
              <Plus size={13} />
              <span>新建令牌</span>
            </button>
          </div>
        ) : (
          <div className="gw-card gw-divider-y">
            {tokens.map((t) => (
              <TokenRow
                key={t.id}
                entry={t}
                revealed={!!revealed[t.id]}
                onToggleReveal={() => toggleReveal(t.id)}
                busy={busy === t.id}
                editing={editingId === t.id}
                menuOpen={openMenuId === t.id}
                onToggleMenu={(e) => {
                  e.stopPropagation()
                  setOpenMenuId((cur) => (cur === t.id ? null : t.id))
                }}
                editQuota={editQuota}
                editAllow={editAllow}
                editDeny={editDeny}
                editAllowIps={editAllowIps}
                copiedKey={copiedKey}
                onCopy={copy}
                onToggleDisabled={() => void handleToggleDisabled(t)}
                onResetKey={() => void handleResetKey(t)}
                onDelete={() => void handleDelete(t)}
                onBeginEdit={() => beginEdit(t)}
                onCancelEdit={() => setEditingId(null)}
                onChangeQuota={setEditQuota}
                onChangeAllow={setEditAllow}
                onChangeDeny={setEditDeny}
                onChangeAllowIps={setEditAllowIps}
                onSaveEdit={() => void handleSaveEdit(t)}
              />
            ))}
          </div>
        )}
      </section>

      {/* 3. 对外暴露的模型 ID 抽屉 */}
      <ModelHelper aliases={aliases} />
      {confirmDialog}
    </>
  )
}

/* ─────────── 子组件 ─────────── */

function EndpointRow({
  label,
  badge,
  url,
  copied,
  onCopy,
}: {
  label: string
  badge: string
  url: string
  copied: boolean
  onCopy: () => void
}) {
  return (
    <div className="gw-endpoint-row gw-row-hover">
      <div className="gw-endpoint-meta">
        <span className="gw-endpoint-name">{label}</span>
        <span className="gw-proto-tag">{badge}</span>
      </div>
      <div className="gw-endpoint-right">
        <input
          type="text"
          readOnly
          value={url}
          title={url}
          className="gw-endpoint-input"
          onFocus={(e) => e.currentTarget.select()}
          spellCheck={false}
          aria-label={label}
        />
        <button
          type="button"
          className={`gw-btn-ghost is-sm ${copied ? 'is-copied' : ''}`}
          onClick={onCopy}
        >
          {copied ? <Check size={12} /> : <Copy size={11.5} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
    </div>
  )
}

interface RowProps {
  entry: GatewayTokenEntry
  revealed: boolean
  onToggleReveal: () => void
  busy: boolean
  editing: boolean
  menuOpen: boolean
  onToggleMenu: (e: React.MouseEvent) => void
  editQuota: EditableQuota
  editAllow: string
  editDeny: string
  editAllowIps: string
  copiedKey: string | null
  onCopy: (key: string, text: string) => void
  onToggleDisabled: () => void
  onResetKey: () => void
  onDelete: () => void
  onBeginEdit: () => void
  onCancelEdit: () => void
  onChangeQuota: (q: EditableQuota) => void
  onChangeAllow: (s: string) => void
  onChangeDeny: (s: string) => void
  onChangeAllowIps: (s: string) => void
  onSaveEdit: () => void
}

function TokenRow({
  entry: t,
  revealed,
  onToggleReveal,
  busy,
  editing,
  menuOpen,
  onToggleMenu,
  editQuota,
  editAllow,
  editDeny,
  editAllowIps,
  copiedKey,
  onCopy,
  onToggleDisabled,
  onResetKey,
  onDelete,
  onBeginEdit,
  onCancelEdit,
  onChangeQuota,
  onChangeAllow,
  onChangeDeny,
  onChangeAllowIps,
  onSaveEdit,
}: RowProps) {
  const disabled = t.disabled
  const copyKey = `t:${t.id}`
  const copied = copiedKey === copyKey
  const menuRef = useRef<HTMLDivElement>(null)

  const configuredQuotas = [
    { key: 'rpm', label: '次 / 分钟', cur: t.runtime.calls_last_minute, lim: t.quota.calls_per_minute },
    { key: 'rpd', label: '今日调用', cur: t.runtime.calls_last_day, lim: t.quota.calls_per_day },
    { key: 'tpd', label: '今日 Token', cur: t.runtime.tokens_last_day, lim: t.quota.total_tokens_per_day },
  ].filter((q): q is { key: string; label: string; cur: number; lim: number } => q.lim != null)

  const hasAnyQuota = configuredQuotas.length > 0
  const hasTodayRuntime = t.runtime.calls_last_day > 0 || t.runtime.tokens_last_day > 0

  return (
    <div className={`gw-token-row ${disabled ? 'is-disabled' : ''}`}>
      {/* 第 1 行：状态点 + 名字 + 密钥胶囊 + 活跃时间 + 右侧精简操作 */}
      <div className="gw-token-head">
        <div className="gw-token-main">
          <span
            className={`gw-token-dot ${disabled ? 'is-off' : 'is-ok'}`}
            title={disabled ? '已禁用' : '生效中'}
          />
          <span className="gw-token-name">{t.name}</span>
          {disabled && <span className="gw-pill-danger">已禁用</span>}

          {/* 实线精修密钥胶囊：readOnly input 原生可水平滚动 + 拖选完整明文 */}
          <div className="gw-key-pill">
            <input
              type="text"
              readOnly
              value={revealed ? t.token : t.preview}
              title={revealed ? t.token : t.preview}
              className="gw-key-input"
              onFocus={(e) => e.currentTarget.select()}
              spellCheck={false}
              aria-label={revealed ? '明文密钥' : '隐藏后的密钥'}
            />
            <button
              type="button"
              className="gw-btn-icon is-sm"
              onClick={onToggleReveal}
              disabled={busy}
              title={revealed ? '隐藏密钥' : '显示完整密钥'}
              aria-label={revealed ? '隐藏密钥' : '显示完整密钥'}
            >
              {revealed ? <Eye size={12.5} /> : <EyeOff size={12.5} />}
            </button>
            <button
              type="button"
              className="gw-btn-icon is-sm"
              onClick={() => onCopy(copyKey, t.token)}
              disabled={busy}
              title={copied ? '已复制' : '复制完整密钥'}
              aria-label={copied ? '已复制' : '复制完整密钥'}
              style={{ color: copied ? 'var(--gw-ok)' : undefined }}
            >
              {copied ? <Check size={12.5} /> : <Copy size={12} />}
            </button>
          </div>

          <span className="gw-token-time">
            {t.last_used_at ? `${formatTs(t.last_used_at)}活跃` : '尚未使用'}
          </span>
        </div>

        <div className="gw-token-actions" ref={menuRef}>
          <button
            type="button"
            className="gw-btn-ghost"
            onClick={onBeginEdit}
            disabled={busy}
          >
            {editing ? '收起' : '配置策略'}
          </button>
          <button
            type="button"
            className="gw-btn-icon"
            onClick={onToggleMenu}
            disabled={busy}
            title="更多操作"
            aria-label="更多操作"
            aria-expanded={menuOpen}
          >
            {busy ? <Loader2 size={14} className="spin" /> : <MoreHorizontal size={15} />}
          </button>

          {menuOpen && (
            <div className="gw-dropdown" role="menu" onClick={(e) => e.stopPropagation()}>
              <button type="button" role="menuitem" className="gw-dropdown-item" onClick={onToggleDisabled}>
                {disabled ? <Play size={13} /> : <Pause size={13} />}
                <span>{disabled ? '启用令牌' : '禁用令牌'}</span>
              </button>
              <button type="button" role="menuitem" className="gw-dropdown-item" onClick={onResetKey}>
                <RefreshCw size={13} />
                <span>重置密钥</span>
              </button>
              <div className="gw-dropdown-sep" />
              <button type="button" role="menuitem" className="gw-dropdown-item is-danger" onClick={onDelete}>
                <Trash2 size={13} />
                <span>删除令牌</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 第 2 行：编辑态抽屉 OR 渐进披露策略摘要 */}
      {editing ? (
        <div className="gw-inline-edit">
          <div className="gw-field-group">
            <span className="gw-field-label">
              配额限流 <span className="gw-field-hint">（留空表示不限制）</span>
            </span>
            <QuotaInputs value={editQuota} onChange={onChangeQuota} />
          </div>
          <div className="gw-field-group">
            <span className="gw-field-label">
              限定模型 <span className="gw-field-hint">（每行一条；写别名或 provider:model）</span>
            </span>
            <AllowDenyInputs
              allow={editAllow}
              deny={editDeny}
              onAllow={onChangeAllow}
              onDeny={onChangeDeny}
            />
          </div>
          <div className="gw-field-group">
            <span className="gw-field-label">
              IP 白名单 <span className="gw-field-hint">（留空表示不限制）</span>
            </span>
            <AllowIpsInput value={editAllowIps} onChange={onChangeAllowIps} />
          </div>
          <div className="gw-form-actions">
            <button type="button" className="gw-btn-ghost" onClick={onCancelEdit} disabled={busy}>
              取消
            </button>
            <button type="button" className="gw-btn-primary" onClick={onSaveEdit} disabled={busy}>
              {busy ? <Loader2 size={13} className="spin" /> : <CheckCircle2 size={13} />}
              <span>保存策略</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="gw-token-sub">
          {/* 仅在设置了限额上限时展示紧凑进度条，杜绝 3 个 0·无限 空白占位框 */}
          {hasAnyQuota && (
            <div className="gw-quota-grid">
              {configuredQuotas.map((q) => {
                const ratio = q.cur / Math.max(1, q.lim)
                const pct = Math.min(100, ratio * 100)
                const fillClass =
                  ratio >= 1 ? 'gw-bar-fill is-danger' : ratio >= 0.8 ? 'gw-bar-fill is-warn' : 'gw-bar-fill'
                return (
                  <div key={q.key} className="gw-quota-tile">
                    <div className="gw-quota-top">
                      <span className="gw-quota-label">{q.label}</span>
                      <span className="gw-quota-val">
                        {formatCompactNum(q.cur)}
                        <span className="gw-quota-lim"> / {formatCompactNum(q.lim)}</span>
                      </span>
                    </div>
                    <div className="gw-bar-track">
                      <div className={fillClass} style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* 一行克制胶囊：未限制项紧凑合并，限定模型与 IP 用语义标签直观高亮 */}
          <div className="gw-meta-strip">
            {!hasAnyQuota && <span className="gw-meta-chip">不限频次</span>}
            {!hasAnyQuota && hasTodayRuntime && (
              <span className="gw-meta-chip is-mono">
                今日 {t.runtime.calls_last_day.toLocaleString()} 次 · {formatCompactNum(t.runtime.tokens_last_day)} tok
              </span>
            )}
            {t.allow_models.length === 0 && t.deny_models.length === 0 ? (
              <span className="gw-meta-chip">全部模型</span>
            ) : (
              <>
                {t.allow_models.map((m) => (
                  <span key={`a:${m}`} className="gw-meta-chip is-mono is-allow">
                    ✓ {m}
                  </span>
                ))}
                {t.deny_models.map((m) => (
                  <span key={`d:${m}`} className="gw-meta-chip is-mono is-deny">
                    ✗ {m}
                  </span>
                ))}
              </>
            )}
            {t.allow_ips.length === 0 ? (
              <span className="gw-meta-chip">不限 IP</span>
            ) : (
              t.allow_ips.map((ip) => (
                <span key={`ip:${ip}`} className="gw-meta-chip is-mono is-ip">
                  IP · {ip}
                </span>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function QuotaInputs({
  value,
  onChange,
}: {
  value: EditableQuota
  onChange: (q: EditableQuota) => void
}) {
  const upd = (k: keyof EditableQuota) => (e: React.ChangeEvent<HTMLInputElement>) =>
    onChange({ ...value, [k]: e.target.value })
  return (
    <div className="gw-grid-3">
      <QuotaField label="次 / 分钟" value={value.calls_per_minute} onChange={upd('calls_per_minute')} />
      <QuotaField label="次 / 日" value={value.calls_per_day} onChange={upd('calls_per_day')} />
      <QuotaField label="Token / 日" value={value.total_tokens_per_day} onChange={upd('total_tokens_per_day')} />
    </div>
  )
}

function QuotaField({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void
}) {
  return (
    <label className="gw-field-group">
      <span className="gw-field-hint">{label}</span>
      <input
        type="text"
        inputMode="numeric"
        value={value}
        onChange={onChange}
        placeholder="不限"
        className="gw-input is-sm gw-mono"
      />
    </label>
  )
}

function AllowDenyInputs({
  allow,
  deny,
  onAllow,
  onDeny,
}: {
  allow: string
  deny: string
  onAllow: (s: string) => void
  onDeny: (s: string) => void
}) {
  return (
    <div className="gw-grid-2">
      <label className="gw-field-group">
        <span className="gw-field-hint">仅允许（留空 = 全部）</span>
        <textarea
          value={allow}
          onChange={(e) => onAllow(e.target.value)}
          placeholder={'chat\nsmart'}
          rows={3}
          className="gw-textarea"
        />
      </label>
      <label className="gw-field-group">
        <span className="gw-field-hint">禁止（优先级更高）</span>
        <textarea
          value={deny}
          onChange={(e) => onDeny(e.target.value)}
          placeholder="expensive"
          rows={3}
          className="gw-textarea"
        />
      </label>
    </div>
  )
}

function AllowIpsInput({ value, onChange }: { value: string; onChange: (s: string) => void }) {
  return (
    <label className="gw-field-group">
      <span className="gw-field-hint">
        每行一条，支持单 IP（<code className="gw-inline-code">10.0.0.5</code>）或 CIDR（
        <code className="gw-inline-code">192.168.1.0/24</code>）
      </span>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={'192.168.1.0/24\n10.0.0.5'}
        rows={2}
        className="gw-textarea"
      />
    </label>
  )
}

/* ─────────── 模型 ID 速查抽屉 ─────────── */

function ModelHelper({ aliases }: { aliases: GatewayAliasMap }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [models, setModels] = useState<GatewayModelInfo[]>([])
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  const fetchModels = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const r = await listAdminModels()
      setModels(r.data)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open && models.length === 0 && !loading) {
      void fetchModels()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const copy = (key: string, txt: string) => {
    void navigator.clipboard.writeText(txt)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500)
  }

  const realModels = useMemo(
    () => models.filter((m) => m.transport !== 'alias' && m.owned_by !== 'alias'),
    [models],
  )

  const q = query.trim().toLowerCase()

  const filteredAliases = useMemo(() => {
    const entries = Object.entries(aliases).sort((a, b) => a[0].localeCompare(b[0]))
    if (!q) return entries
    return entries.filter(
      ([name, info]) =>
        name.toLowerCase().includes(q) ||
        info.candidates.some((c) => c.toLowerCase().includes(q)),
    )
  }, [aliases, q])

  const groupedByProvider = useMemo(() => {
    const m = new Map<string, GatewayModelInfo[]>()
    for (const x of realModels) {
      const prov = x.provider_name || x.provider || 'unknown'
      if (q && !x.id.toLowerCase().includes(q) && !prov.toLowerCase().includes(q)) continue
      const arr = m.get(prov) || []
      arr.push(x)
      m.set(prov, arr)
    }
    return Array.from(m.entries())
  }, [realModels, q])

  const findProviderNameFor = useCallback(
    (modelId: string): string => {
      const hit = realModels.find((m) => m.id === modelId)
      return hit?.provider_name || hit?.provider || ''
    },
    [realModels],
  )

  const totalCount = Object.keys(aliases).length + realModels.length

  return (
    <section className="gw-card is-clipped">
      <button
        type="button"
        className="gw-drawer-head gw-row-hover"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <div className="gw-drawer-title-group">
          {open ? <ChevronDown size={14} style={{ color: 'var(--gw-text-3)' }} /> : <ChevronRight size={14} style={{ color: 'var(--gw-text-3)' }} />}
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>对外暴露的模型 ID</span>
          <span className="gw-section-hint">点击任意条目复制外部客户端 model 字段值</span>
        </div>
        {open && totalCount > 0 && (
          <span className="gw-mono" style={{ fontSize: 11.5, color: 'var(--gw-text-3)' }}>
            {totalCount} 个可用
          </span>
        )}
      </button>

      {open && (
        <div className="gw-drawer-body">
          <div className="gw-drawer-toolbar">
            <div className="gw-search-wrap">
              <Search size={13} className="gw-search-icon" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选别名、模型 ID 或服务商…"
                className="gw-input is-sm gw-search-input"
              />
            </div>
            <button
              type="button"
              className="gw-btn-icon is-bordered"
              onClick={() => void fetchModels()}
              disabled={loading}
              title="刷新模型清单"
              aria-label="刷新模型清单"
            >
              <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            </button>
          </div>

          {error && (
            <div className="gw-alert is-error">
              <AlertCircle size={13} />
              <span className="gw-alert-text">{error}</span>
            </div>
          )}

          {filteredAliases.length > 0 && (
            <div>
              <div className="gw-model-group-label">我的别名 · {filteredAliases.length}</div>
              <div className="gw-model-grid">
                {filteredAliases.map(([name, info]) => {
                  const first = info.candidates[0] || ''
                  const providerName = findProviderNameFor(first)
                  const ck = `alias:${name}`
                  const isCopied = copiedKey === ck
                  return (
                    <button
                      key={ck}
                      type="button"
                      className="gw-model-chip"
                      onClick={() => copy(ck, name)}
                      title={`复制别名 ${name}（指向 ${providerName ? `${providerName} · ` : ''}${first}）`}
                    >
                      <code className="gw-mono" style={{ color: 'var(--gw-accent)', fontWeight: 600 }}>
                        {name}
                      </code>
                      <span className="gw-model-chip-text" style={{ color: 'var(--gw-text-3)', fontSize: 11 }}>
                        → {extractModelName(first)}
                        {info.candidates.length > 1 ? ` +${info.candidates.length - 1}` : ''}
                      </span>
                      {isCopied ? (
                        <Check size={12} style={{ color: 'var(--gw-ok)', flexShrink: 0 }} />
                      ) : (
                        <Copy size={11.5} style={{ color: 'var(--gw-text-3)', flexShrink: 0 }} />
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {loading && models.length === 0 ? (
            <div className="gw-loading" style={{ padding: '16px 0' }}>
              <Loader2 size={13} className="spin" />
              <span>正在拉取模型列表…</span>
            </div>
          ) : groupedByProvider.length === 0 && !error ? (
            <div className="gw-foot-note">
              {q ? '没有匹配该关键字的模型。' : '暂无可用模型，请先在「模型服务」中配置服务商。'}
            </div>
          ) : (
            <div>
              <div className="gw-model-group-label">直接调用 · {realModels.length}</div>
              {groupedByProvider.map(([providerName, list]) => (
                <div key={providerName} style={{ marginBottom: 8 }}>
                  <div className="gw-provider-sublabel">{providerName}</div>
                  <div className="gw-model-grid">
                    {list.map((m) => {
                      const ck = `m:${m.id}`
                      const isCopied = copiedKey === ck
                      return (
                        <button
                          key={m.id}
                          type="button"
                          className="gw-model-chip"
                          onClick={() => copy(ck, m.id)}
                          title={`复制完整模型 ID：${m.id}`}
                        >
                          <code className="gw-mono gw-model-chip-text">{extractModelName(m.id)}</code>
                          {isCopied ? (
                            <Check size={12} style={{ color: 'var(--gw-ok)', flexShrink: 0 }} />
                          ) : (
                            <Copy size={11.5} style={{ color: 'var(--gw-text-3)', flexShrink: 0 }} />
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

/* ─────────── helpers ─────────── */

function parseList(raw: string): string[] {
  return raw
    .split(/[\n,]+/g)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function formatTs(iso: string): string {
  try {
    const d = new Date(iso)
    const diff = Date.now() - d.getTime()
    if (diff < 60_000) return '刚刚'
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`
    if (diff < 86_400_000) return `${Math.floor(diff / 3600_000)} 小时前`
    return d.toLocaleDateString()
  } catch {
    return iso
  }
}

function formatCompactNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toLocaleString()
}

function extractModelName(id: string): string {
  const idx = id.indexOf(':')
  return idx > 0 ? id.slice(idx + 1) : id
}
