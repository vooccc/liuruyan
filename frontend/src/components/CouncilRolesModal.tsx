import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Eraser, SlidersHorizontal, X } from 'lucide-react'
import type { Agent, CollabRoleAssignment } from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { QUICK_ROLE_ANGLES } from './collabPlaybooks'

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
      setError(err?.message || '保存角色分工失败')
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div
      className="council-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="调整角色视角分工"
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
              <h3 className="council-modal-title">角色视角分工</h3>
              <p className="council-modal-subtitle">
                为不同角色指定差异化审查角度，下一轮盲答或轮答将立刻按新分工深入排查
              </p>
            </div>
          </div>
          <button
            type="button"
            className="council-modal-close"
            onClick={onClose}
            disabled={saving}
            aria-label="关闭"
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
                      placeholder="视角名（如：架构与演进 / 蓝方挑刺）"
                      aria-label={`${name} 的分工视角`}
                    />
                  </div>
                  <input
                    type="text"
                    className="council-modal-input council-role-editor-inst-input"
                    value={draft.instruction}
                    onChange={(e) => updateField(pid, 'instruction', e.target.value)}
                    placeholder="职责说明（可选，会注入该角色的系统提示词中）"
                    aria-label={`${name} 的职责说明`}
                  />
                  <div className="council-role-quick-row">
                    {QUICK_ROLE_ANGLES.map((angle) => (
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
            <span>清空分工</span>
          </button>
          <button
            type="button"
            className="council-modal-btn is-secondary"
            onClick={onClose}
            disabled={saving}
          >
            取消
          </button>
          <button
            type="button"
            className="council-modal-btn is-primary"
            onClick={() => { void handleSubmit() }}
            disabled={saving}
          >
            {saving ? '正在保存…' : '保存分工'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
