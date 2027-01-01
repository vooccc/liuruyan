import { useEffect, useState } from 'react'
import { Edit3, RefreshCw, RotateCcw, Save, Users, X } from 'lucide-react'
import {
  getPeerImpressions,
  resetPeerImpression,
  updatePeerImpression,
  type Agent,
  type PeerImpressionItem,
} from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import { useAlertDialog, useConfirmDialog } from './ConfirmDialog'
import { useI18n } from '../i18n'

interface PeerImpressionsViewProps {
  agentId: string
  agentName: string
  agents?: Agent[]
  onKnownCountChange?: (count: number) => void
}

const STAGE_CLASS: Record<string, string> = {
  stranger: 'is-stranger',
  acquaintance: 'is-acquaintance',
  familiar: 'is-familiar',
  close: 'is-close',
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export default function PeerImpressionsView({
  agentId,
  agentName,
  agents,
  onKnownCountChange,
}: PeerImpressionsViewProps) {
  const [peers, setPeers] = useState<PeerImpressionItem[]>([])
  const [loading, setLoading] = useState(true)
  const [editingPeerId, setEditingPeerId] = useState<string | null>(null)
  const [draftInitialNote, setDraftInitialNote] = useState('')
  const [draftImpression, setDraftImpression] = useState('')
  const [draftStrengths, setDraftStrengths] = useState('')
  const [saving, setSaving] = useState(false)
  const { alert: alertAction, dialog: alertDialog } = useAlertDialog()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { t } = useI18n()

  async function loadPeers() {
    setLoading(true)
    try {
      const resp = await getPeerImpressions(agentId, true)
      setPeers(resp.peers || [])
      onKnownCountChange?.(resp.known_count || 0)
    } catch {
      setPeers([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setEditingPeerId(null)
    void loadPeers()
  }, [agentId])

  function startEdit(item: PeerImpressionItem) {
    setEditingPeerId(item.peer_id)
    setDraftInitialNote(item.initial_note || '')
    setDraftImpression(item.impression || '')
    setDraftStrengths((item.strengths || []).join(t('memory.peers.strengthSep')))
  }

  function cancelEdit() {
    setEditingPeerId(null)
  }

  async function handleSave(item: PeerImpressionItem) {
    setSaving(true)
    try {
      const parsedStrengths = draftStrengths
        .split(/[,，、/\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 4)
      await updatePeerImpression(
        item.peer_id,
        {
          peer_name: item.peer_name,
          initial_note: draftInitialNote.trim(),
          impression: draftImpression.trim(),
          strengths: parsedStrengths,
        },
        agentId,
      )
      setEditingPeerId(null)
      await loadPeers()
    } catch (e) {
      await alertAction(t('memory.peers.error.save', { error: (e as Error)?.message || String(e || '') }))
    } finally {
      setSaving(false)
    }
  }

  async function handleReset(item: PeerImpressionItem) {
    const ok = await confirm(
      t('memory.peers.confirm.resetTitle', { peerName: item.peer_name || '' }),
      t('memory.peers.confirm.resetMessage', { agentName: agentName || '', peerName: item.peer_name || '' }),
      'danger',
      t('memory.peers.confirm.resetBtn'),
    )
    if (!ok) return
    try {
      await resetPeerImpression(item.peer_id, agentId)
      if (editingPeerId === item.peer_id) setEditingPeerId(null)
      await loadPeers()
    } catch (e) {
      await alertAction(t('memory.peers.error.reset', { error: (e as Error)?.message || String(e || '') }))
    }
  }

  const knownPeers = peers.filter((p) => p.stage !== 'stranger')
  const strangerPeers = peers.filter((p) => p.stage === 'stranger')

  const renderCard = (item: PeerImpressionItem) => {
    const targetAgent = agents?.find((a) => a.id === item.peer_id)
    const isEditing = editingPeerId === item.peer_id
    const isStranger = item.stage === 'stranger'
    const stageLabel =
      item.stage === 'stranger'
        ? t('memory.peers.stage.stranger')
        : item.stage === 'acquaintance'
          ? t('memory.peers.stage.acquaintance')
          : item.stage === 'familiar'
            ? t('memory.peers.stage.familiar')
            : item.stage === 'close'
              ? t('memory.peers.stage.close')
              : item.stage_label

    return (
      <div
        key={item.peer_id}
        className={`peer-imp-card ${isStranger ? 'is-stranger-card' : ''}`}
      >
        <div className="peer-imp-card-head">
          <div className="peer-imp-identity">
            <span className="peer-imp-avatar">
              <AgentAvatar
                name={item.peer_name}
                src={getAvatarSrc(targetAgent)}
                wrapperClassName="peer-imp-avatar-wrap"
                imageClassName="peer-imp-avatar-img"
                plainClassName="peer-imp-avatar-fallback"
              />
            </span>
            <div className="peer-imp-meta">
              <div className="peer-imp-name-row">
                <span className="peer-imp-name">{item.peer_name}</span>
                <span className={`peer-stage-pill ${STAGE_CLASS[item.stage] || 'is-stranger'}`}>
                  {stageLabel}
                </span>
                {item.co_sessions > 0 && (
                  <span className="peer-imp-count">{t('memory.peers.coSessions', { count: item.co_sessions })}</span>
                )}
              </div>
              <div className="peer-imp-sub">
                {item.last_collab_at
                  ? t('memory.peers.lastCollab', { date: formatShortDate(item.last_collab_at) })
                  : isStranger
                    ? t('memory.peers.neverCollab')
                    : item.updated_by === 'user'
                      ? t('memory.peers.userSetRelation')
                      : t('memory.peers.earlyContact')}
                {item.observed_roles.length > 0 && t('memory.peers.observedRoles', { roles: item.observed_roles.slice(-2).join(' / ') })}
              </div>
            </div>
          </div>

          {!isEditing && (
            <div className="peer-imp-actions">
              <button
                type="button"
                className="icon-btn-sm"
                title={isStranger ? t('memory.peers.editInitialTitle') : t('memory.peers.editTitle')}
                onClick={() => startEdit(item)}
              >
                <Edit3 size={13} />
              </button>
              {!isStranger && (
                <button
                  type="button"
                  className="icon-btn-sm"
                  title={t('memory.peers.resetTitle')}
                  onClick={() => { void handleReset(item) }}
                >
                  <RotateCcw size={13} />
                </button>
              )}
            </div>
          )}
        </div>

        {isEditing ? (
          <div className="peer-imp-editor">
            <label className="peer-imp-field">
              <span>{t('memory.peers.field.initialNote')}</span>
              <input
                type="text"
                maxLength={120}
                value={draftInitialNote}
                onChange={(e) => setDraftInitialNote(e.target.value)}
                placeholder={t('memory.peers.field.initialNotePlaceholder')}
              />
            </label>
            <label className="peer-imp-field">
              <span>{t('memory.peers.field.impression', { agentName: agentName || '' })}</span>
              <textarea
                rows={3}
                maxLength={160}
                value={draftImpression}
                onChange={(e) => setDraftImpression(e.target.value)}
                placeholder={t('memory.peers.field.impressionPlaceholder')}
              />
            </label>
            <label className="peer-imp-field">
              <span>{t('memory.peers.field.strengths')}</span>
              <input
                type="text"
                value={draftStrengths}
                onChange={(e) => setDraftStrengths(e.target.value)}
                placeholder={t('memory.peers.field.strengthsPlaceholder')}
              />
            </label>
            <div className="peer-imp-editor-actions">
              <button type="button" className="btn-secondary-sm" onClick={cancelEdit} disabled={saving}>
                <X size={13} /> {t('memory.peers.cancel')}
              </button>
              <button type="button" className="btn-primary-sm" onClick={() => { void handleSave(item) }} disabled={saving}>
                <Save size={13} /> {saving ? t('memory.peers.saving') : t('memory.peers.save')}
              </button>
            </div>
          </div>
        ) : (
          <>
            {item.initial_note && (
              <div className="peer-imp-initial">
                <span className="peer-imp-initial-label">{t('memory.peers.initialLabel')}</span>
                <span>{item.initial_note}</span>
              </div>
            )}

            {item.impression ? (
              <blockquote className="peer-imp-quote">
                {t('memory.peers.quote', { text: item.impression })}
              </blockquote>
            ) : !isStranger ? (
              <p className="peer-imp-empty-note">
                {t('memory.peers.emptyNote', { agentName: agentName || '' })}
              </p>
            ) : null}

            {item.strengths.length > 0 && (
              <div className="peer-imp-tags">
                {item.strengths.map((tag) => (
                  <span key={tag} className="peer-imp-tag">{tag}</span>
                ))}
              </div>
            )}

            {item.anchors.length > 0 && (
              <div className="peer-imp-anchors">
                {item.anchors.map((anc, idx) => (
                  <div key={`${anc.date}-${idx}`} className="peer-imp-anchor-row">
                    <span className="peer-imp-anchor-date">{anc.date}</span>
                    {anc.topic && <span className="peer-imp-anchor-topic">{anc.topic}</span>}
                    <span className="peer-imp-anchor-note">{anc.note}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    )
  }

  return (
    <div className="peer-imp-view">
      <div className="peer-imp-toolbar">
        <div className="peer-imp-intro">
          <div className="peer-imp-intro-title">
            {t('memory.peers.introTitle', { agentName: agentName || '' })}
          </div>
          <div className="peer-imp-intro-desc">
            {t('memory.peers.introDesc')}
          </div>
        </div>
        <button
          type="button"
          className="icon-btn-sm"
          title={t('memory.peers.refreshTitle')}
          onClick={() => { void loadPeers() }}
          disabled={loading}
        >
          <RefreshCw size={14} />
        </button>
      </div>

      {loading ? (
        <div className="empty-state">
          <p className="hint">{t('memory.peers.loading')}</p>
        </div>
      ) : peers.length === 0 ? (
        <div className="empty-state">
          <Users size={28} style={{ opacity: 0.35, marginBottom: 8 }} />
          <p>{t('memory.peers.emptyTitle')}</p>
          <p className="hint">{t('memory.peers.emptyHint')}</p>
        </div>
      ) : (
        <div className="peer-imp-sections">
          {knownPeers.length > 0 && (
            <section className="peer-imp-section">
              <div className="peer-imp-section-label">
                {t('memory.peers.knownSection', { count: knownPeers.length })}
              </div>
              <div className="peer-imp-grid">
                {knownPeers.map(renderCard)}
              </div>
            </section>
          )}

          {strangerPeers.length > 0 && (
            <section className="peer-imp-section">
              <div className="peer-imp-section-label">
                {t('memory.peers.strangerSection', { count: strangerPeers.length })}
              </div>
              <div className="peer-imp-grid">
                {strangerPeers.map(renderCard)}
              </div>
            </section>
          )}
        </div>
      )}

      {confirmDialog}
      {alertDialog}
    </div>
  )
}
