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
    setDraftStrengths((item.strengths || []).join('、'))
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
      await alertAction(`保存失败：${(e as Error).message || e}`)
    } finally {
      setSaving(false)
    }
  }

  async function handleReset(item: PeerImpressionItem) {
    const ok = await confirm(
      `重置对「${item.peer_name}」的印象？`,
      `将清空 ${agentName} 对 ${item.peer_name} 的共事计数、第一人称印象与初始设定，恢复为「陌生」。`,
      'danger',
      '确认重置',
    )
    if (!ok) return
    try {
      await resetPeerImpression(item.peer_id, agentId)
      if (editingPeerId === item.peer_id) setEditingPeerId(null)
      await loadPeers()
    } catch (e) {
      await alertAction(`重置失败：${(e as Error).message || e}`)
    }
  }

  const knownPeers = peers.filter((p) => p.stage !== 'stranger')
  const strangerPeers = peers.filter((p) => p.stage === 'stranger')

  const renderCard = (item: PeerImpressionItem) => {
    const targetAgent = agents?.find((a) => a.id === item.peer_id)
    const isEditing = editingPeerId === item.peer_id
    const isStranger = item.stage === 'stranger'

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
                  {item.stage_label}
                </span>
                {item.co_sessions > 0 && (
                  <span className="peer-imp-count">共事 {item.co_sessions} 次</span>
                )}
              </div>
              <div className="peer-imp-sub">
                {item.last_collab_at
                  ? `最近共事 ${formatShortDate(item.last_collab_at)}`
                  : isStranger
                    ? '尚未一起合作过'
                    : item.updated_by === 'user'
                      ? '已设置初始关系'
                      : '已有初步交集'}
                {item.observed_roles.length > 0 && ` · 曾任：${item.observed_roles.slice(-2).join(' / ')}`}
              </div>
            </div>
          </div>

          {!isEditing && (
            <div className="peer-imp-actions">
              <button
                type="button"
                className="icon-btn-sm"
                title={isStranger ? '设置初始关系或印象' : '编辑印象'}
                onClick={() => startEdit(item)}
              >
                <Edit3 size={13} />
              </button>
              {!isStranger && (
                <button
                  type="button"
                  className="icon-btn-sm"
                  title="重置为陌生"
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
              <span>初始渊源（可选，最多 120 字）</span>
              <input
                type="text"
                maxLength={120}
                value={draftInitialNote}
                onChange={(e) => setDraftInitialNote(e.target.value)}
                placeholder="例如：师出同门的师姐妹 / 老搭档（留空则纯靠共事演化）"
              />
            </label>
            <label className="peer-imp-field">
              <span>{agentName}的第一人称印象（覆写卡片，最多 160 字）</span>
              <textarea
                rows={3}
                maxLength={160}
                value={draftImpression}
                onChange={(e) => setDraftImpression(e.target.value)}
                placeholder="例如：盯并发边界极毒，嘴上嫌我步子太大，但核心重构前拉她过一眼最稳。"
              />
            </label>
            <label className="peer-imp-field">
              <span>特点 / 擅长标签（顿号或逗号分隔，最多 4 个）</span>
              <input
                type="text"
                value={draftStrengths}
                onChange={(e) => setDraftStrengths(e.target.value)}
                placeholder="边界条件、并发竞态、挑刺兜底"
              />
            </label>
            <div className="peer-imp-editor-actions">
              <button type="button" className="btn-secondary-sm" onClick={cancelEdit} disabled={saving}>
                <X size={13} /> 取消
              </button>
              <button type="button" className="btn-primary-sm" onClick={() => { void handleSave(item) }} disabled={saving}>
                <Save size={13} /> {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        ) : (
          <>
            {item.initial_note && (
              <div className="peer-imp-initial">
                <span className="peer-imp-initial-label">初始渊源</span>
                <span>{item.initial_note}</span>
              </div>
            )}

            {item.impression ? (
              <blockquote className="peer-imp-quote">
                “{item.impression}”
              </blockquote>
            ) : !isStranger ? (
              <p className="peer-imp-empty-note">
                已一起共事，{agentName}暂未主动记下主观评价（当对方表现真正刷新认知时，她会在协作中自行记录）。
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
            {agentName}眼中的伙伴（第一人称印象本）
          </div>
          <div className="peer-imp-intro-desc">
            默认全员陌生；在非盲审的多角色协作中，共事次数自动沉淀，角色自己决定是否记下真实印象（纯净盲审不写入）。
          </div>
        </div>
        <button
          type="button"
          className="icon-btn-sm"
          title="刷新伙伴印象"
          onClick={() => { void loadPeers() }}
          disabled={loading}
        >
          <RefreshCw size={14} />
        </button>
      </div>

      {loading ? (
        <div className="empty-state">
          <p className="hint">加载伙伴印象中…</p>
        </div>
      ) : peers.length === 0 ? (
        <div className="empty-state">
          <Users size={28} style={{ opacity: 0.35, marginBottom: 8 }} />
          <p>暂无其他角色伙伴</p>
          <p className="hint">在侧边栏创建更多角色并一起进议事厅协作，她们会逐渐长出对彼此的真实印象</p>
        </div>
      ) : (
        <div className="peer-imp-sections">
          {knownPeers.length > 0 && (
            <section className="peer-imp-section">
              <div className="peer-imp-section-label">
                已结识伙伴 ({knownPeers.length})
              </div>
              <div className="peer-imp-grid">
                {knownPeers.map(renderCard)}
              </div>
            </section>
          )}

          {strangerPeers.length > 0 && (
            <section className="peer-imp-section">
              <div className="peer-imp-section-label">
                尚未共事 · 陌生 ({strangerPeers.length})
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
