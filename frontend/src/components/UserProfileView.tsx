import { useState, useEffect } from 'react'
import {
  User,
  Pencil,
  Save,
  RotateCcw,
  RefreshCw,
  Sparkles,
  Check,
  History,
  Plus,
  Undo2,
} from 'lucide-react'
import {
  getUserProfile,
  updateUserProfile,
  resetUserProfile,
  getUserProfileHistory,
  rollbackUserProfile,
  evolveUserProfile,
  type UserProfileHistoryItem,
} from '../api/chat'
import { renderChatMarkdown } from './chatMarkdown'
import { useAlertDialog, useConfirmDialog } from './ConfirmDialog'
import { useI18n } from '../i18n'

interface UserProfileViewProps {
  agentId?: string
}

export default function UserProfileView({ agentId }: UserProfileViewProps) {
  const [content, setContent] = useState('')
  const [editContent, setEditContent] = useState('')
  const [isEditing, setIsEditing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedSuccess, setSavedSuccess] = useState(false)

  // 演进历史 & 快速补充偏好
  const [history, setHistory] = useState<UserProfileHistoryItem[]>([])
  const [showHistory, setShowHistory] = useState(false)
  const [showAddHabit, setShowAddHabit] = useState(false)
  const [habitInput, setHabitInput] = useState('')
  const [evolving, setEvolving] = useState(false)

  const { alert: alertAction, dialog: alertDialog } = useAlertDialog()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { t } = useI18n()

  useEffect(() => {
    loadProfile()
  }, [agentId])

  async function loadProfile() {
    setLoading(true)
    try {
      const [res, histRes] = await Promise.all([
        getUserProfile(agentId),
        getUserProfileHistory(agentId).catch(() => ({ history: [] })),
      ])
      setContent(res.content || '')
      setEditContent(res.content || '')
      setHistory(histRes.history || [])
    } catch {
      setContent('')
      setEditContent('')
      setHistory([])
    } finally {
      setLoading(false)
    }
  }

  async function handleSave() {
    setSaving(true)
    try {
      await updateUserProfile(editContent, agentId)
      setContent(editContent)
      setIsEditing(false)
      setSavedSuccess(true)
      setTimeout(() => setSavedSuccess(false), 2000)
    } catch (err: any) {
      await alertAction(err?.message ? t('memory.user.error.saveDetail', { error: String(err.message) }) : t('memory.user.error.save'))
    } finally {
      setSaving(false)
    }
  }

  async function handleReset() {
    const ok = await confirm(
      t('memory.user.confirm.resetTitle'),
      t('memory.user.confirm.resetMessage'),
    )
    if (!ok) return

    setSaving(true)
    try {
      const res = await resetUserProfile(agentId)
      setContent(res.content)
      setEditContent(res.content)
      setIsEditing(false)
      const histRes = await getUserProfileHistory(agentId).catch(() => ({ history: [] }))
      setHistory(histRes.history || [])
    } catch (err: any) {
      await alertAction(err?.message ? t('memory.user.error.resetDetail', { error: String(err.message) }) : t('memory.user.error.reset'))
    } finally {
      setSaving(false)
    }
  }

  async function handleEvolveHabit() {
    const text = habitInput.trim()
    if (!text) return
    setEvolving(true)
    try {
      const res = await evolveUserProfile(text, agentId)
      setHabitInput('')
      setShowAddHabit(false)
      if (res.updated) {
        setContent(res.content)
        setEditContent(res.content)
        setSavedSuccess(true)
        setTimeout(() => setSavedSuccess(false), 2000)
        const histRes = await getUserProfileHistory(agentId).catch(() => ({ history: [] }))
        setHistory(histRes.history || [])
      } else {
        await alertAction(
          res.skipped_reason === 'no_change'
            ? t('memory.user.evolveNoChange')
            : t('memory.user.evolveSkipped', { reason: res.skipped_reason || t('memory.user.evolveNoEffectiveChange') }),
        )
      }
    } catch (err: any) {
      await alertAction(err?.message ? t('memory.user.error.evolveDetail', { error: String(err.message) }) : t('memory.user.error.evolve'))
    } finally {
      setEvolving(false)
    }
  }

  async function handleRollback(item: UserProfileHistoryItem) {
    const ok = await confirm(
      t('memory.user.confirm.rollbackTitle'),
      t('memory.user.confirm.rollbackMessage', { insight: item.insight || '' }),
      'warning',
      t('memory.user.undoBtn'),
    )
    if (!ok) return
    setSaving(true)
    try {
      const res = await rollbackUserProfile(item.id, agentId)
      setContent(res.content)
      setEditContent(res.content)
      setIsEditing(false)
      const histRes = await getUserProfileHistory(agentId).catch(() => ({ history: [] }))
      setHistory(histRes.history || [])
    } catch (err: any) {
      await alertAction(err?.message ? t('memory.user.error.rollbackDetail', { error: String(err.message) }) : t('memory.user.error.rollback'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="memory-section user-profile-section" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* 顶部工具栏 */}
      <div className="section-toolbar" style={{ alignItems: 'flex-start', paddingBottom: 12 }}>
        <div>
          <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <User size={18} style={{ color: 'var(--primary, #3b82f6)' }} />
            <span>{t('memory.user.title')}</span>
          </h3>
          <p style={{ margin: '4px 0 0 0', fontSize: 12, color: 'var(--text-muted)' }}>
            {t('memory.user.subtitle')}
          </p>
        </div>

        <div className="edit-actions" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {savedSuccess && (
            <span style={{ fontSize: 12, color: '#10b981', display: 'flex', alignItems: 'center', gap: 4 }}>
              <Check size={14} /> {t('memory.user.updated')}
            </span>
          )}

          {!isEditing ? (
            <>
              <button
                className="text-btn"
                onClick={() => {
                  setShowAddHabit(v => !v)
                  setShowHistory(false)
                }}
                title={t('memory.user.addHabitTitle')}
              >
                <Plus size={13} style={{ display: 'inline', marginRight: 3 }} />
                {t('memory.user.addHabitBtn')}
              </button>
              <button
                className="text-btn"
                onClick={() => {
                  setShowHistory(v => !v)
                  setShowAddHabit(false)
                }}
                title={t('memory.user.historyTitle')}
              >
                <History size={13} style={{ display: 'inline', marginRight: 3 }} />
                {t('memory.user.historyBtn')}{history.length > 0 ? ` (${history.length})` : ''}
              </button>
              <button
                className="text-btn"
                onClick={() => {
                  setEditContent(content)
                  setIsEditing(true)
                  setShowHistory(false)
                  setShowAddHabit(false)
                }}
                title={t('memory.user.editTitle')}
              >
                <Pencil size={13} style={{ display: 'inline', marginRight: 4 }} />
                {t('memory.user.editBtn')}
              </button>
              <button
                className="text-btn"
                onClick={handleReset}
                title={t('memory.user.resetTitle')}
                style={{ opacity: 0.8 }}
              >
                <RotateCcw size={13} style={{ display: 'inline', marginRight: 4 }} />
                {t('memory.user.resetBtn')}
              </button>
              <button
                className="text-btn"
                onClick={loadProfile}
                disabled={loading}
                title={t('memory.user.refreshTitle')}
              >
                <RefreshCw size={12} className={loading ? 'spin' : ''} />
              </button>
            </>
          ) : (
            <>
              <button
                className="icon-btn-sm success"
                onClick={handleSave}
                disabled={saving}
                style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px' }}
              >
                <Save size={14} /> {saving ? t('memory.user.saving') : t('memory.user.save')}
              </button>
              <button
                className="icon-btn-sm"
                onClick={() => {
                  setIsEditing(false)
                  setEditContent(content)
                }}
                disabled={saving}
                style={{ padding: '4px 10px' }}
              >
                {t('memory.user.cancel')}
              </button>
            </>
          )}
        </div>
      </div>

      {/* 快速补充偏好条 */}
      {showAddHabit && !isEditing && (
        <div className="user-profile-habit-bar">
          <input
            className="namespace-new-input"
            value={habitInput}
            onChange={e => setHabitInput(e.target.value)}
            placeholder={t('memory.user.habitPlaceholder')}
            onKeyDown={e => {
              if (e.key === 'Enter') void handleEvolveHabit()
              if (e.key === 'Escape') setShowAddHabit(false)
            }}
          />
          <button
            className="ns-btn-xs primary"
            onClick={() => void handleEvolveHabit()}
            disabled={evolving || !habitInput.trim()}
          >
            {evolving ? t('memory.user.evolving') : t('memory.user.mergeIntoProfile')}
          </button>
        </div>
      )}

      {/* 演进历史抽屉 */}
      {showHistory && !isEditing && (
        <div className="user-profile-history-panel">
          {history.length === 0 ? (
            <p className="empty-hint" style={{ margin: 0 }}>{t('memory.user.historyEmpty')}</p>
          ) : (
            <div className="user-profile-history-list">
              {history.map(item => (
                <div key={item.id} className="user-profile-history-item">
                  <div className="user-profile-history-main">
                    <div className="user-profile-history-top">
                      <span className={`user-profile-kind-pill is-${item.kind || 'auto'}`}>
                        {item.kind === 'manual'
                          ? t('memory.user.kind.manual')
                          : item.kind === 'rollback'
                            ? t('memory.user.kind.rollback')
                            : item.kind === 'reset'
                              ? t('memory.user.kind.reset')
                              : t('memory.user.kind.auto')}
                      </span>
                      <span className="user-profile-history-insight">{item.insight}</span>
                      <span className="user-profile-history-ts">{(item.ts || '').replace('T', ' ').slice(0, 16)}</span>
                    </div>
                    {(item.reason || item.session_id) && (
                      <div className="user-profile-history-sub">
                        {item.reason && <span>{item.reason}</span>}
                        {item.session_id && <span> · {t('memory.user.historySession', { id: item.session_id.slice(0, 8) })}</span>}
                      </div>
                    )}
                  </div>
                  {item.kind !== 'rollback' && (
                    <button
                      className="ns-btn-xs"
                      onClick={() => void handleRollback(item)}
                      disabled={saving}
                      title={t('memory.user.undoTitle')}
                    >
                      <Undo2 size={11} /> {t('memory.user.undoBtn')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 内容区域 */}
      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {loading && !content ? (
          <div className="empty-state">
            <RefreshCw size={28} className="spin" />
            <p>{t('memory.user.loading')}</p>
          </div>
        ) : isEditing ? (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 8 }}>
            <textarea
              className="memory-editor"
              value={editContent}
              onChange={e => setEditContent(e.target.value)}
              placeholder={t('memory.user.editorPlaceholder')}
              style={{
                flex: 1,
                minHeight: 380,
                fontFamily: 'monospace',
                fontSize: 13,
                lineHeight: 1.6,
                padding: '12px 14px',
                borderRadius: 8,
                border: '1px solid var(--border-color)',
                background: 'var(--bg-input, var(--bg-card))',
                color: 'var(--text-main)',
                resize: 'none',
              }}
              onKeyDown={e => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault()
                  handleSave()
                } else if (e.key === 'Escape') {
                  setIsEditing(false)
                  setEditContent(content)
                }
              }}
            />
            <div style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
              <span>{t('memory.user.editorHint')}</span>
              <span>{t('memory.user.charCount', { count: editContent.length })}</span>
            </div>
          </div>
        ) : content ? (
          <div
            className="user-profile-render markdown-body"
            style={{
              padding: '16px 20px',
              borderRadius: 8,
              background: 'var(--bg-card, rgba(255,255,255,0.03))',
              border: '1px solid var(--border-color)',
              lineHeight: 1.7,
              fontSize: 14,
            }}
            dangerouslySetInnerHTML={{ __html: renderChatMarkdown(content) }}
          />
        ) : (
          <div className="empty-state">
            <Sparkles size={32} style={{ color: 'var(--text-muted)' }} />
            <p>{t('memory.user.emptyTitle')}</p>
            <p className="hint">{t('memory.user.emptyHint')}</p>
          </div>
        )}
      </div>

      {alertDialog}
      {confirmDialog}
    </div>
  )
}
