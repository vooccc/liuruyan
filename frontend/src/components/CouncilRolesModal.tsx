import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Eraser, SlidersHorizontal, X } from 'lucide-react'
import type { Agent, CollabRoleAssignment } from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { getQuickRoleAngles } from './collabPlaybooks'
import { useI18n } from '../i18n'

interface CouncilRolesModalProps {
  open: boolean
  onClose: () => void
  participants: string[]
  agents: Agent[]
  initialRoles: Record<string, CollabRoleAssignment>
  onSave: (nextRoles: Record<string, CollabRoleAssignment>) => Promise<void> | void
}

export default function CouncilRolesModal({
  open,
  onClose,
  participants,
  agents,
  initialRoles,
  onSave,
}: CouncilRolesModalProps) {
  const { locale, t } = useI18n()
  const quickRoleAngles = getQuickRoleAngles(locale)
  const [drafts, setDrafts] = useState<Record<string, CollabRoleAssignment>>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    const seeded: Record<string, CollabRoleAssignment> = {}
    for (const pid of participants) {
      seeded[pid] = {
        role: initialRoles[pid]?.role || '',
        instruction: initialRoles[pid]?.instruction || '',
      }
    }
    setDrafts(seeded)
    setError('')
  }, [open, participants, initialRoles])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose, saving])

  if (!open) return null

  const updateField = (agentId: string, field: 'role' | 'instruction', value: string) => {
    setDrafts((prev) => ({
      ...prev,
      [agentId]: {
        role: field === 'role' ? value : (prev[agentId]?.role || ''),
        instruction: field === 'instruction' ? value : (prev[agentId]?.instruction || ''),
      },
    }))
  }

  const applyQuickAngle = (agentId: string, angle: CollabRoleAssignment) => {
    setDrafts((prev) => ({
      ...prev,
      [agentId]: { role: angle.role, instruction: angle.instruction },
    }))
  }

  const handleClearAll = () => {
    const empty: Record<string, CollabRoleAssignment> = {}
    for (const pid of participants) {
      empty[pid] = { role: '', instruction: '' }
    }
    setDrafts(empty)
  }

  const handleSubmit = async () => {
    setSaving(true)
    setError('')
    try {
      const cleaned: Record<string, CollabRoleAssignment> = {}
      for (const pid of participants) {
        const entry = drafts[pid]
        if (entry && (entry.role.trim() || entry.instruction.trim())) {
          cleaned[pid] = {
            role: entry.role.trim(),
            instruction: entry.instruction.trim(),
          }
        }
      }
      await onSave(cleaned)
      onClose()
    } catch (err: any) {
      setError(err?.message || t('collab.rolesModal.errSave'))
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div
      className="council-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('collab.rolesModal.dialogAria')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose()
      }}
    >
      <div className="council-modal-card council-modal-card--wide">
        <div className="council-modal-header">
          <div className="council-modal-header-left">
            <span className="council-modal-badge-icon">
              <SlidersHorizontal size={15} strokeWidth={1.75} />
            </span>
            <div>
              <h3 className="council-modal-title">{t('collab.rolesModal.title')}</h3>
              <p className="council-modal-subtitle">
                {t('collab.rolesModal.subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="council-modal-close"
            onClick={onClose}
            disabled={saving}
            aria-label={t('collab.ui.closeLabel')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="council-modal-body">
          <div className="council-role-editor-list">
            {participants.map((pid) => {
              const agent = agents.find((a) => a.id === pid)
              const name = agent?.name || pid
              const draft = drafts[pid] || { role: '', instruction: '' }
              return (
                <div key={pid} className="council-role-editor-item">
                  <div className="council-role-editor-head">
                    <span className="council-agent-chip-avatar">
                      <AgentAvatar
                        name={name}
                        src={getAvatarSrc(agent)}
                        avatar={getAvatarFallback(agent, '')}
                        fallbackAvatar={name[0] || 'A'}
                        imageClassName="collab-avatar-img"
                        plainClassName="collab-avatar-fallback"
                      />
                    </span>
                    <span className="council-role-editor-name">{name}</span>
                    <input
                      type="text"
                      className="council-modal-input council-role-editor-tag-input"
                      value={draft.role}
                      onChange={(e) => updateField(pid, 'role', e.target.value)}
                      placeholder={t('collab.rolesModal.rolePlaceholder')}
                      aria-label={t('collab.rolesModal.roleAria', { name })}
                    />
                  </div>
                  <input
                    type="text"
                    className="council-modal-input council-role-editor-inst-input"
                    value={draft.instruction}
                    onChange={(e) => updateField(pid, 'instruction', e.target.value)}
                    placeholder={t('collab.rolesModal.instPlaceholder')}
                    aria-label={t('collab.rolesModal.instAria', { name })}
                  />
                  <div className="council-role-quick-row">
                    {quickRoleAngles.map((angle) => (
                      <button
                        key={angle.role}
                        type="button"
                        className={`council-role-quick-chip${draft.role === angle.role ? ' is-active' : ''}`}
                        onClick={() => applyQuickAngle(pid, angle)}
                        title={angle.instruction}
                      >
                        {angle.role}
                      </button>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>

          {error && <div className="council-modal-error" role="alert">{error}</div>}
        </div>

        <div className="council-modal-footer">
          <button
            type="button"
            className="council-modal-btn is-secondary"
            style={{ marginRight: 'auto' }}
            onClick={handleClearAll}
            disabled={saving}
          >
            <Eraser size={12.5} />
            <span>{t('collab.rolesModal.clearAll')}</span>
          </button>
          <button
            type="button"
            className="council-modal-btn is-secondary"
            onClick={onClose}
            disabled={saving}
          >
            {t('collab.launcher.cancel')}
          </button>
          <button
            type="button"
            className="council-modal-btn is-primary"
            onClick={() => { void handleSubmit() }}
            disabled={saving}
          >
            {saving ? t('collab.rolesModal.savingBtn') : t('collab.rolesModal.saveBtn')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
