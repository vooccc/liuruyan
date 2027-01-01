import { useEffect, useState } from 'react'
import {
  ArrowRight,
  Edit3,
  Eye,
  Pin,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
} from 'lucide-react'
import {
  clearLegacyReflections,
  createReflectionLesson,
  deleteReflectionLesson,
  getReflectionLessons,
  updateReflectionLesson,
  type ReflectionLesson,
  type ReflectionLessonCategory,
} from '../api/chat'
import { useAlertDialog, useConfirmDialog } from './ConfirmDialog'
import { useI18n } from '../i18n'

interface ReflectionLessonsViewProps {
  agentId: string
  agentName: string
  onCountChange?: (count: number) => void
}

export default function ReflectionLessonsView({
  agentId,
  agentName,
  onCountChange,
}: ReflectionLessonsViewProps) {
  const [lessons, setLessons] = useState<ReflectionLesson[]>([])
  const [maxLessons, setMaxLessons] = useState(15)
  const [legacyMarkdown, setLegacyMarkdown] = useState('')
  const [showLegacyRaw, setShowLegacyRaw] = useState(false)
  const [filterCat, setFilterCat] = useState<'all' | ReflectionLessonCategory>('all')
  const [loading, setLoading] = useState(true)

  // 新增 / 编辑表单状态
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftCategory, setDraftCategory] = useState<ReflectionLessonCategory>('pitfall')
  const [draftTrigger, setDraftTrigger] = useState('')
  const [draftRule, setDraftRule] = useState('')
  const [draftEvidence, setDraftEvidence] = useState('')
  const [draftPinned, setDraftPinned] = useState(false)
  const [saving, setSaving] = useState(false)

  const { alert: alertAction, dialog: alertDialog } = useAlertDialog()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { t } = useI18n()

  const categoryOptions: Array<{ key: ReflectionLessonCategory; label: string; hint: string }> = [
    { key: 'pitfall', label: t('memory.lessons.cat.pitfall.label'), hint: t('memory.lessons.cat.pitfall.hint') },
    { key: 'collab', label: t('memory.lessons.cat.collab.label'), hint: t('memory.lessons.cat.collab.hint') },
    { key: 'style', label: t('memory.lessons.cat.style.label'), hint: t('memory.lessons.cat.style.hint') },
  ]

  async function loadLessons() {
    setLoading(true)
    try {
      const resp = await getReflectionLessons(agentId)
      setLessons(resp.lessons || [])
      setMaxLessons(resp.max_lessons || 15)
      setLegacyMarkdown(resp.legacy_markdown || '')
      onCountChange?.(resp.total || 0)
    } catch {
      setLessons([])
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setCreating(false)
    setEditingId(null)
    setShowLegacyRaw(false)
    void loadLessons()
  }, [agentId])

  function openCreate() {
    setEditingId(null)
    setDraftCategory(filterCat === 'all' ? 'pitfall' : filterCat)
    setDraftTrigger('')
    setDraftRule('')
    setDraftEvidence('')
    setDraftPinned(false)
    setCreating(true)
  }

  function openEdit(item: ReflectionLesson) {
    setCreating(false)
    setEditingId(item.id)
    setDraftCategory(item.category)
    setDraftTrigger(item.trigger)
    setDraftRule(item.rule)
    setDraftEvidence(item.evidence || '')
    setDraftPinned(item.pinned)
  }

  function closeForm() {
    setCreating(false)
    setEditingId(null)
  }

  async function handleSaveForm() {
    if (!draftTrigger.trim() || !draftRule.trim()) {
      await alertAction(t('memory.lessons.error.required'))
      return
    }
    setSaving(true)
    try {
      if (editingId) {
        await updateReflectionLesson(
          editingId,
          {
            category: draftCategory,
            trigger: draftTrigger.trim(),
            rule: draftRule.trim(),
            evidence: draftEvidence.trim(),
            pinned: draftPinned,
          },
          agentId,
        )
      } else {
        await createReflectionLesson(
          {
            category: draftCategory,
            trigger: draftTrigger.trim(),
            rule: draftRule.trim(),
            evidence: draftEvidence.trim() || undefined,
            pinned: draftPinned,
          },
          agentId,
        )
      }
      closeForm()
      await loadLessons()
    } catch (e) {
      await alertAction(t('memory.lessons.error.save', { error: (e as Error)?.message || String(e || '') }))
    } finally {
      setSaving(false)
    }
  }

  async function handleTogglePin(item: ReflectionLesson) {
    try {
      await updateReflectionLesson(item.id, { pinned: !item.pinned }, agentId)
      await loadLessons()
    } catch (e) {
      await alertAction(t('memory.lessons.error.action', { error: (e as Error)?.message || String(e || '') }))
    }
  }

  async function handleDelete(item: ReflectionLesson) {
    const ok = await confirm(
      t('memory.lessons.confirm.deleteTitle'),
      t('memory.lessons.confirm.deleteMessage', {
        trigger: item.trigger || '',
        rule: item.rule || '',
        agentName: agentName || '',
      }),
      'danger',
      t('memory.lessons.confirm.deleteBtn'),
    )
    if (!ok) return
    try {
      await deleteReflectionLesson(item.id, agentId)
      if (editingId === item.id) setEditingId(null)
      await loadLessons()
    } catch (e) {
      await alertAction(t('memory.lessons.error.delete', { error: (e as Error)?.message || String(e || '') }))
    }
  }

  async function handleClearLegacy() {
    const ok = await confirm(
      t('memory.lessons.confirm.clearLegacyTitle'),
      t('memory.lessons.confirm.clearLegacyMessage', { agentName: agentName || '' }),
      'danger',
      t('memory.lessons.confirm.clearLegacyBtn'),
    )
    if (!ok) return
    try {
      await clearLegacyReflections(agentId)
      setLegacyMarkdown('')
      setShowLegacyRaw(false)
    } catch (e) {
      await alertAction(t('memory.lessons.error.clearLegacy', { error: (e as Error)?.message || String(e || '') }))
    }
  }

  const filtered = filterCat === 'all'
    ? lessons
    : lessons.filter((item) => item.category === filterCat)

  const renderForm = (isEdit: boolean) => (
    <div className="lesson-editor-card">
      <div className="lesson-editor-cats">
        {categoryOptions.map((opt) => (
          <button
            key={opt.key}
            type="button"
            className={`lesson-cat-chip is-${opt.key} ${draftCategory === opt.key ? 'active' : ''}`}
            onClick={() => setDraftCategory(opt.key)}
            title={opt.hint}
          >
            {opt.label}
          </button>
        ))}
        <label className="lesson-pin-check">
          <input
            type="checkbox"
            checked={draftPinned}
            onChange={(e) => setDraftPinned(e.target.checked)}
          />
          <span>{t('memory.lessons.form.pinLabel')}</span>
        </label>
      </div>

      <label className="peer-imp-field">
        <span>{t('memory.lessons.form.triggerLabel')}</span>
        <input
          type="text"
          maxLength={48}
          value={draftTrigger}
          onChange={(e) => setDraftTrigger(e.target.value)}
          placeholder={t('memory.lessons.form.triggerPlaceholder')}
          autoFocus
        />
      </label>

      <label className="peer-imp-field">
        <span>{t('memory.lessons.form.ruleLabel')}</span>
        <textarea
          rows={2}
          maxLength={120}
          value={draftRule}
          onChange={(e) => setDraftRule(e.target.value)}
          placeholder={t('memory.lessons.form.rulePlaceholder')}
        />
      </label>

      <label className="peer-imp-field">
        <span>{t('memory.lessons.form.evidenceLabel')}</span>
        <input
          type="text"
          maxLength={70}
          value={draftEvidence}
          onChange={(e) => setDraftEvidence(e.target.value)}
          placeholder={t('memory.lessons.form.evidencePlaceholder')}
        />
      </label>

      <div className="peer-imp-editor-actions">
        <button type="button" className="btn-secondary-sm" onClick={closeForm} disabled={saving}>
          <X size={13} /> {t('memory.lessons.form.cancel')}
        </button>
        <button type="button" className="btn-primary-sm" onClick={() => { void handleSaveForm() }} disabled={saving}>
          <Save size={13} /> {saving ? t('memory.lessons.form.saving') : isEdit ? t('memory.lessons.form.saveEdit') : t('memory.lessons.form.saveCreate')}
        </button>
      </div>
    </div>
  )

  return (
    <div className="lesson-view">
      <div className="peer-imp-toolbar">
        <div className="peer-imp-intro">
          <div className="peer-imp-intro-title">
            {t('memory.lessons.title', { agentName: agentName || '' })}
            <span className="lesson-cap-badge">{lessons.length} / {maxLessons}</span>
          </div>
          <div className="peer-imp-intro-desc">
            {t('memory.lessons.desc')}
          </div>
        </div>
        <div className="lesson-toolbar-actions">
          <button type="button" className="btn-primary-sm" onClick={openCreate}>
            <Plus size={13} /> {t('memory.lessons.addBtn')}
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title={t('memory.lessons.refreshTitle')}
            onClick={() => { void loadLessons() }}
            disabled={loading}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      <div className="lesson-filter-bar">
        <button
          type="button"
          className={`lesson-filter-pill ${filterCat === 'all' ? 'active' : ''}`}
          onClick={() => setFilterCat('all')}
        >
          {t('memory.lessons.filterAll', { count: lessons.length })}
        </button>
        {categoryOptions.map((opt) => {
          const cnt = lessons.filter((l) => l.category === opt.key).length
          return (
            <button
              key={opt.key}
              type="button"
              className={`lesson-filter-pill ${filterCat === opt.key ? 'active' : ''}`}
              onClick={() => setFilterCat(opt.key)}
            >
              {opt.label} ({cnt})
            </button>
          )
        })}
      </div>

      {creating && renderForm(false)}

      {legacyMarkdown && (
        <div className="lesson-legacy-banner">
          <div className="lesson-legacy-head">
            <div>
              <strong>{t('memory.lessons.legacy.title')}</strong>
              <p>{t('memory.lessons.legacy.desc')}</p>
            </div>
            <div className="lesson-legacy-actions">
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => setShowLegacyRaw((v) => !v)}
              >
                {showLegacyRaw ? t('memory.lessons.legacy.hideRaw') : t('memory.lessons.legacy.showRaw')}
              </button>
              <button
                type="button"
                className="btn-danger-sm"
                onClick={() => { void handleClearLegacy() }}
              >
                <Trash2 size={12} /> {t('memory.lessons.legacy.clearBtn')}
              </button>
            </div>
          </div>
          {showLegacyRaw && (
            <pre className="lesson-legacy-pre">{legacyMarkdown}</pre>
          )}
        </div>
      )}

      {loading ? (
        <div className="empty-state">
          <p className="hint">{t('memory.lessons.loading')}</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <Eye size={28} style={{ opacity: 0.35, marginBottom: 8 }} />
          <p>{lessons.length === 0 ? t('memory.lessons.emptyAll') : t('memory.lessons.emptyCat')}</p>
          <p className="hint">
            {t('memory.lessons.emptyHint', { agentName: agentName || '' })}
          </p>
        </div>
      ) : (
        <div className="lesson-list">
          {filtered.map((item) => (
            <div key={item.id} className={`lesson-card ${item.pinned ? 'is-pinned' : ''}`}>
              {editingId === item.id ? (
                renderForm(true)
              ) : (
                <>
                  <div className="lesson-card-head">
                    <div className="lesson-card-badges">
                      <span className={`lesson-cat-badge is-${item.category}`}>
                        {categoryOptions.find((c) => c.key === item.category)?.label || item.category_label}
                      </span>
                      {item.pinned && <span className="lesson-pin-badge">{t('memory.lessons.pinnedBadge')}</span>}
                      {item.hits >= 2 && (
                        <span className="lesson-hits-badge" title={t('memory.lessons.hitsTitle')}>
                          {t('memory.lessons.hitsBadge', { count: item.hits ?? 0 })}
                        </span>
                      )}
                    </div>
                    <div className="peer-imp-actions">
                      <button
                        type="button"
                        className={`icon-btn-sm ${item.pinned ? 'is-pinned-btn' : ''}`}
                        title={item.pinned ? t('memory.lessons.unpinTitle') : t('memory.lessons.pinTitle')}
                        onClick={() => { void handleTogglePin(item) }}
                      >
                        <Pin size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title={t('memory.lessons.editTitle')}
                        onClick={() => openEdit(item)}
                      >
                        <Edit3 size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm danger"
                        title={t('memory.lessons.deleteTitle')}
                        onClick={() => { void handleDelete(item) }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  <div className="lesson-card-body">
                    <div className="lesson-trigger">
                      <span className="lesson-kicker">{t('memory.lessons.kickerWhen')}</span>
                      <span>{item.trigger}</span>
                    </div>
                    <div className="lesson-rule">
                      <ArrowRight size={13} className="lesson-arrow" />
                      <span>{item.rule}</span>
                    </div>
                    {item.evidence && (
                      <div className="lesson-evidence">{t('memory.lessons.evidencePrefix', { evidence: item.evidence })}</div>
                    )}
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {confirmDialog}
      {alertDialog}
    </div>
  )
}
