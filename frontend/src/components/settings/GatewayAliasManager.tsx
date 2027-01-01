/**
 * Gateway 别名映射 + Fallback 故障切换链管理。
 *
 * 外部客户端的 model 字段填逻辑别名（如 claude-opus），
 * 网关按候选优先级依次尝试；遇 401/429/5xx/超时/网络错静默切换下一候选。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { useConfirmDialog } from '../ConfirmDialog'
import {
  type GatewayAliasMap,
  type GatewayHealthState,
  type GatewayModelInfo,
  clearGatewayHealthBlacklist,
  createGatewayAlias,
  deleteGatewayAlias,
  getGatewayUnhealthyProviders,
  listGatewayAliases,
  updateGatewayAlias,
} from '../../api/gateway'
import { useI18n } from '../../i18n'

export interface GatewayAliasManagerProps {
  enabled: boolean
  models: GatewayModelInfo[]
  onAliasesChange?: () => Promise<void> | void
}

export default function GatewayAliasManager({
  enabled,
  models,
  onAliasesChange,
}: GatewayAliasManagerProps) {
  const { t } = useI18n()
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()
  const [aliases, setAliases] = useState<GatewayAliasMap>({})
  const [unhealthy, setUnhealthy] = useState<Record<string, GatewayHealthState>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null) // alias name | '__new__' | null
  const [editName, setEditName] = useState('')
  const [editCandidates, setEditCandidates] = useState<string[]>([])
  const [editDesc, setEditDesc] = useState('')

  const candidatePool = useMemo(
    () => models.filter((m) => m.owned_by !== 'alias' && m.transport !== 'alias'),
    [models],
  )

  const idToFriendly = useMemo(() => {
    const m = new Map<string, { provider_name: string; model_name: string }>()
    for (const e of candidatePool) {
      m.set(e.id, {
        provider_name: e.provider_name || e.provider || '',
        model_name: stripProvider(e.id),
      })
    }
    return m
  }, [candidatePool])

  const refresh = useCallback(async () => {
    if (!enabled) return
    setLoading(true)
    setError(null)
    try {
      const [list, snap] = await Promise.all([
        listGatewayAliases(),
        getGatewayUnhealthyProviders(),
      ])
      setAliases(list)
      setUnhealthy(snap)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [enabled])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const startCreate = () => {
    setEditing('__new__')
    setEditName('')
    setEditCandidates([])
    setEditDesc('')
  }

  const startEdit = (name: string) => {
    const a = aliases[name]
    if (!a) return
    setEditing(name)
    setEditName(name)
    setEditCandidates([...a.candidates])
    setEditDesc(a.description || '')
  }

  const cancelEdit = () => {
    setEditing(null)
    setEditName('')
    setEditCandidates([])
    setEditDesc('')
  }

  const saveEdit = async () => {
    setError(null)
    try {
      if (editing === '__new__') {
        await createGatewayAlias(editName, editCandidates, editDesc)
      } else if (editing) {
        await updateGatewayAlias(editing, editCandidates, editDesc)
      }
      cancelEdit()
      await refresh()
      await onAliasesChange?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const onDelete = async (name: string) => {
    const ok = await askConfirm(
      t('settingsConnect.gwAliases.confirmDeleteTitle'),
      t('settingsConnect.gwAliases.confirmDeleteBody', { name: name }),
      'danger',
      t('settingsConnect.gwAliases.confirmDeleteBtn'),
    )
    if (!ok) return
    setError(null)
    try {
      await deleteGatewayAlias(name)
      await refresh()
      await onAliasesChange?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const onClearHealth = async () => {
    setError(null)
    try {
      await clearGatewayHealthBlacklist()
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const addCandidate = (id: string) => {
    if (!id || editCandidates.includes(id)) return
    setEditCandidates((cs) => [...cs, id])
  }

  const removeCandidate = (idx: number) => {
    setEditCandidates((cs) => cs.filter((_, i) => i !== idx))
  }

  const moveCandidate = (idx: number, delta: -1 | 1) => {
    setEditCandidates((cs) => {
      const ni = idx + delta
      if (ni < 0 || ni >= cs.length) return cs
      const out = [...cs]
      ;[out[idx], out[ni]] = [out[ni], out[idx]]
      return out
    })
  }

  if (!enabled) return null

  const aliasNames = Object.keys(aliases).sort()
  const unhealthyEntries = Object.entries(unhealthy)

  return (
    <>
      <section className="gw-section">
        <div className="gw-section-head">
          <div className="gw-section-title-group">
            <span className="gw-section-title">{t('settingsConnect.gwAliases.sectionTitle')}</span>
            <span className="gw-count-pill">{aliasNames.length}</span>
            {unhealthyEntries.length > 0 && (
              <span className="gw-pill-danger">{t('settingsConnect.gwAliases.coolingCount', { count: unhealthyEntries.length })}</span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className="gw-btn-icon is-bordered"
              onClick={() => void refresh()}
              disabled={loading}
              title={t('settingsConnect.gwAliases.refreshAria')}
              aria-label={t('settingsConnect.gwAliases.refreshAria')}
            >
              <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            </button>
            <button
              type="button"
              className="gw-btn-primary"
              onClick={startCreate}
              disabled={editing === '__new__'}
            >
              <Plus size={13} />
              <span>{t('settingsConnect.gwAliases.newAlias')}</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="gw-alert is-error">
            <AlertCircle size={14} />
            <span className="gw-alert-text">{error}</span>
            <button type="button" className="gw-btn-icon is-sm" onClick={() => setError(null)} aria-label={t('settingsConnect.gateway.closeErrorAria')}>
              ×
            </button>
          </div>
        )}

        {editing === '__new__' && (
          <AliasEditor
            isNew
            name={editName}
            setName={setEditName}
            candidates={editCandidates}
            description={editDesc}
            setDescription={setEditDesc}
            candidatePool={candidatePool}
            idToFriendly={idToFriendly}
            unhealthy={unhealthy}
            onAddCandidate={addCandidate}
            onRemoveCandidate={removeCandidate}
            onMoveCandidate={moveCandidate}
            onCancel={cancelEdit}
            onSave={() => void saveEdit()}
          />
        )}

        {loading && aliasNames.length === 0 ? (
          <div className="gw-card gw-loading">
            <Loader2 size={14} className="spin" />
            <span>{t('settingsConnect.gwAliases.loading')}</span>
          </div>
        ) : aliasNames.length === 0 && editing !== '__new__' ? (
          <div className="gw-card gw-empty-card">
            <div className="gw-empty-icon">
              <Layers size={18} />
            </div>
            <div className="gw-empty-title">{t('settingsConnect.gwAliases.emptyTitle')}</div>
            <p className="gw-empty-desc">
              {t('settingsConnect.gwAliases.emptyDescPre')} <code className="gw-inline-code">claude-opus</code>{t('settingsConnect.gwAliases.emptyDescPost')}
            </p>
            <button type="button" className="gw-btn-primary" onClick={startCreate}>
              <Plus size={13} />
              <span>{t('settingsConnect.gwAliases.newAlias')}</span>
            </button>
          </div>
        ) : aliasNames.length > 0 ? (
          <div className="gw-card is-clipped gw-divider-y">
            {aliasNames.map((name) => {
              if (editing === name) {
                return (
                  <div key={name} style={{ padding: 12 }}>
                    <AliasEditor
                      isNew={false}
                      name={editName}
                      setName={setEditName}
                      candidates={editCandidates}
                      description={editDesc}
                      setDescription={setEditDesc}
                      candidatePool={candidatePool}
                      idToFriendly={idToFriendly}
                      unhealthy={unhealthy}
                      onAddCandidate={addCandidate}
                      onRemoveCandidate={removeCandidate}
                      onMoveCandidate={moveCandidate}
                      onCancel={cancelEdit}
                      onSave={() => void saveEdit()}
                    />
                  </div>
                )
              }

              const entry = aliases[name]
              return (
                <div key={name} className="gw-alias-row">
                  <div className="gw-alias-head">
                    <div className="gw-section-title-group">
                      <code className="gw-alias-badge">{name}</code>
                      <span className="gw-meta-chip">
                        {entry.candidates.length === 1
                          ? t('settingsConnect.gwAliases.fixedRoute')
                          : t('settingsConnect.gwAliases.failoverTiers', { count: entry.candidates.length })}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <button type="button" className="gw-btn-ghost" onClick={() => startEdit(name)}>
                        {t('settingsConnect.gwAliases.edit')}
                      </button>
                      <button
                        type="button"
                        className="gw-btn-icon is-danger"
                        onClick={() => void onDelete(name)}
                        title={t('settingsConnect.gwAliases.deleteTitle')}
                        aria-label={t('settingsConnect.gwAliases.deleteAria', { name: name })}
                      >
                        <Trash2 size={13.5} />
                      </button>
                    </div>
                  </div>

                  {entry.description && <div className="gw-alias-desc">{entry.description}</div>}

                  {/* 可视化故障切换链路 */}
                  <div className="gw-chain-flow">
                    {entry.candidates.map((c, idx) => {
                      const pid = c.split(':')[0]
                      const bad = unhealthy[pid]
                      const friendly = idToFriendly.get(c)
                      return (
                        <div
                          key={c}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%' }}
                        >
                          {idx > 0 && <ArrowRight size={12} className="gw-chain-arrow" />}
                          <span
                            className={`gw-chain-node ${bad ? 'is-unhealthy' : ''}`}
                            title={
                              bad
                                ? t('settingsConnect.gwAliases.nodeCoolingTitle', { id: c, kind: bad.failure_kind, secs: bad.remaining_secs })
                                : c
                            }
                          >
                            <span className="gw-chain-idx">{idx + 1}</span>
                            <span className="gw-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {friendly
                                ? `${friendly.provider_name ? `${friendly.provider_name} · ` : ''}${friendly.model_name}`
                                : c}
                            </span>
                            {bad && (
                              <span style={{ fontSize: 11, whiteSpace: 'nowrap' }}>
                                {t('settingsConnect.gwAliases.nodeCoolingBadge', { secs: bad.remaining_secs })}
                              </span>
                            )}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}
          </div>
        ) : null}

        <p className="gw-foot-note">
          {t('settingsConnect.gwAliases.footPre')} <code className="gw-inline-code">model</code> {t('settingsConnect.gwAliases.footPost')}
        </p>
      </section>

      {/* 异常冷却中的服务商 */}
      {unhealthyEntries.length > 0 && (
        <section className="gw-section">
          <div className="gw-section-head">
            <div className="gw-section-title-group">
              <AlertCircle size={13.5} style={{ color: 'var(--gw-danger)' }} />
              <span className="gw-section-title" style={{ color: 'var(--gw-danger)' }}>
                {t('settingsConnect.gwAliases.unhealthyTitle')}
              </span>
            </div>
            <button type="button" className="gw-btn-ghost" onClick={() => void onClearHealth()}>
              <RotateCcw size={12} />
              <span>{t('settingsConnect.gwAliases.resetAll')}</span>
            </button>
          </div>
          <div className="gw-card is-clipped gw-divider-y">
            {unhealthyEntries.map(([pid, st]) => (
              <div key={pid} className="gw-jump-row">
                <code className="gw-inline-code">{pid}</code>
                <span className="gw-pill-danger">{st.failure_kind}</span>
                <span className="gw-tabular" style={{ color: 'var(--gw-text-2)' }}>
                  {t('settingsConnect.gwAliases.remainingSecs', { secs: st.remaining_secs })}
                </span>
                {st.error_message && (
                  <span style={{ color: 'var(--gw-text-3)', marginLeft: 'auto', overflowWrap: 'anywhere' }}>
                    {st.error_message}
                  </span>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {confirmDialog}
    </>
  )
}

/* ─────────── 内联编辑器 ─────────── */

interface EditorProps {
  isNew: boolean
  name: string
  setName: (v: string) => void
  candidates: string[]
  description: string
  setDescription: (v: string) => void
  candidatePool: GatewayModelInfo[]
  idToFriendly: Map<string, { provider_name: string; model_name: string }>
  unhealthy: Record<string, GatewayHealthState>
  onAddCandidate: (id: string) => void
  onRemoveCandidate: (idx: number) => void
  onMoveCandidate: (idx: number, delta: -1 | 1) => void
  onCancel: () => void
  onSave: () => void
}

function stripProvider(id: string): string {
  const idx = id.indexOf(':')
  return idx > 0 ? id.slice(idx + 1) : id
}

function AliasEditor(props: EditorProps) {
  const { t } = useI18n()
  const {
    isNew,
    name,
    setName,
    candidates,
    description,
    setDescription,
    candidatePool,
    idToFriendly,
    unhealthy,
    onAddCandidate,
    onRemoveCandidate,
    onMoveCandidate,
    onCancel,
    onSave,
  } = props

  const [pickValue, setPickValue] = useState('')
  const canSave = name.trim().length > 0 && candidates.length > 0
  const available = candidatePool.filter((m) => !candidates.includes(m.id))

  return (
    <div className="gw-form-drawer">
      <div className="gw-section-head" style={{ padding: 0 }}>
        <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--gw-text)' }}>
          {isNew ? t('settingsConnect.gwAliases.editorNewTitle') : t('settingsConnect.gwAliases.editorEditTitle', { name: name })}
        </span>
        <div className="gw-form-actions">
          <button type="button" className="gw-btn-ghost" onClick={onCancel}>
            {t('settingsConnect.gwAliases.cancel')}
          </button>
          <button type="button" className="gw-btn-primary" onClick={onSave} disabled={!canSave}>
            <CheckCircle2 size={13} />
            <span>{t('settingsConnect.gwAliases.save')}</span>
          </button>
        </div>
      </div>

      <div className="gw-field-group">
        <label className="gw-field-label">{t('settingsConnect.gwAliases.nameLabel')}</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          disabled={!isNew}
          placeholder={t('settingsConnect.gwAliases.namePlaceholder')}
          className="gw-input gw-mono"
        />
        <span className="gw-field-hint">
          {t('settingsConnect.gwAliases.nameHintPre')}<code className="gw-inline-code">.</code>{' '}
          <code className="gw-inline-code">_</code> <code className="gw-inline-code">-</code>{t('settingsConnect.gwAliases.nameHintMid')}{' '}
          <code className="gw-inline-code">:</code> {t('settingsConnect.gwAliases.nameHintOr')} <code className="gw-inline-code">/</code>
        </span>
      </div>

      <div className="gw-field-group">
        <label className="gw-field-label">{t('settingsConnect.gwAliases.candidatesLabel')}</label>
        {candidates.length === 0 && (
          <span className="gw-field-hint">{t('settingsConnect.gwAliases.candidatesEmpty')}</span>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {candidates.map((c, idx) => {
            const pid = c.split(':')[0]
            const bad = unhealthy[pid]
            const friendly = idToFriendly.get(c)
            return (
              <div key={c} className="gw-cand-edit-row">
                <span className="gw-chain-idx" style={{ width: 18 }}>
                  {idx + 1}.
                </span>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                  {friendly ? (
                    <span style={{ fontSize: 12.5, color: 'var(--gw-text)' }}>
                      <span style={{ color: 'var(--gw-text-3)' }}>{friendly.provider_name}</span>
                      {friendly.provider_name && (
                        <span style={{ margin: '0 4px', color: 'var(--gw-text-3)' }}>·</span>
                      )}
                      <span className="gw-mono">{friendly.model_name}</span>
                    </span>
                  ) : (
                    <code className="gw-mono" style={{ fontSize: 12 }}>
                      {c}
                    </code>
                  )}
                  <code className="gw-mono" style={{ fontSize: 11, color: 'var(--gw-text-3)' }} title={c}>
                    {c}
                  </code>
                </div>
                {bad && <span className="gw-pill-danger">{t('settingsConnect.gwAliases.coolingKind', { kind: bad.failure_kind })}</span>}
                <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <button
                    type="button"
                    className="gw-btn-icon is-sm"
                    onClick={() => onMoveCandidate(idx, -1)}
                    disabled={idx === 0}
                    title={t('settingsConnect.gwAliases.moveUpTitle')}
                  >
                    <ArrowUp size={12.5} />
                  </button>
                  <button
                    type="button"
                    className="gw-btn-icon is-sm"
                    onClick={() => onMoveCandidate(idx, 1)}
                    disabled={idx === candidates.length - 1}
                    title={t('settingsConnect.gwAliases.moveDownTitle')}
                  >
                    <ArrowDown size={12.5} />
                  </button>
                  <button
                    type="button"
                    className="gw-btn-icon is-sm is-danger"
                    onClick={() => onRemoveCandidate(idx)}
                    title={t('settingsConnect.gwAliases.removeCandidateTitle')}
                  >
                    <X size={12.5} />
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        <div className="gw-cand-add-row">
          <select
            value={pickValue}
            onChange={(e) => setPickValue(e.target.value)}
            className="gw-select"
            style={{ flex: 1 }}
          >
            <option value="">{t('settingsConnect.gwAliases.pickPlaceholder')}</option>
            {available.map((m) => {
              const provider = m.provider_name || m.provider || ''
              const model = stripProvider(m.id)
              return (
                <option key={m.id} value={m.id} title={m.id}>
                  {provider ? `${provider} · ${model}` : model}
                </option>
              )
            })}
          </select>
          <button
            type="button"
            className="gw-btn-ghost"
            style={{ height: 30 }}
            onClick={() => {
              if (pickValue) {
                onAddCandidate(pickValue)
                setPickValue('')
              }
            }}
            disabled={!pickValue}
          >
            <Plus size={13} />
            <span>{t('settingsConnect.gwAliases.addCandidate')}</span>
          </button>
        </div>
      </div>

      <div className="gw-field-group">
        <label className="gw-field-label">{t('settingsConnect.gwAliases.descLabel')}</label>
        <input
          type="text"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder={t('settingsConnect.gwAliases.descPlaceholder')}
          className="gw-input"
        />
      </div>
    </div>
  )
}
