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

interface ReflectionLessonsViewProps {
  agentId: string
  agentName: string
  onCountChange?: (count: number) => void
}

const CATEGORY_OPTIONS: Array<{ key: ReflectionLessonCategory; label: string; hint: string }> = [
  { key: 'pitfall', label: '避坑', hint: '命令 / 代码 / 工具踩坑教训' },
  { key: 'collab', label: '协作', hint: '干活流程与确认边界约定' },
  { key: 'style', label: '表达', hint: '沟通节奏与回复风格校准' },
]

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
      await alertAction('请同时填写「触发场景」和「下次怎么做」')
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
      await alertAction(`保存失败：${(e as Error).message || e}`)
    } finally {
      setSaving(false)
    }
  }

  async function handleTogglePin(item: ReflectionLesson) {
    try {
      await updateReflectionLesson(item.id, { pinned: !item.pinned }, agentId)
      await loadLessons()
    } catch (e) {
      await alertAction(`操作失败：${(e as Error).message || e}`)
    }
  }

  async function handleDelete(item: ReflectionLesson) {
    const ok = await confirm(
      '删除这条行为准则？',
      `「${item.trigger} → ${item.rule}」删除后将不再注入 ${agentName} 的提示词。`,
      'danger',
      '确认删除',
    )
    if (!ok) return
    try {
      await deleteReflectionLesson(item.id, agentId)
      if (editingId === item.id) setEditingId(null)
      await loadLessons()
    } catch (e) {
      await alertAction(`删除失败：${(e as Error).message || e}`)
    }
  }

  async function handleClearLegacy() {
    const ok = await confirm(
      '清空旧版流水账反思？',
      `将清空 ${agentName} 遗留的旧版 REFLECTIONS.md 文本，后续由结构化行为准则接管。`,
      'danger',
      '确认清空',
    )
    if (!ok) return
    try {
      await clearLegacyReflections(agentId)
      setLegacyMarkdown('')
      setShowLegacyRaw(false)
    } catch (e) {
      await alertAction(`清空失败：${(e as Error).message || e}`)
    }
  }

  const filtered = filterCat === 'all'
    ? lessons
    : lessons.filter((item) => item.category === filterCat)

  const renderForm = (isEdit: boolean) => (
    <div className="lesson-editor-card">
      <div className="lesson-editor-cats">
        {CATEGORY_OPTIONS.map((opt) => (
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
          <span>置顶（永不淘汰）</span>
        </label>
      </div>

      <label className="peer-imp-field">
        <span>触发场景（什么时候生效，≤48 字）</span>
        <input
          type="text"
          maxLength={48}
          value={draftTrigger}
          onChange={(e) => setDraftTrigger(e.target.value)}
          placeholder="例如：老板问「你觉得该不该精简」征求意见时"
          autoFocus
        />
      </label>

      <label className="peer-imp-field">
        <span>下次怎么做（具体可执行准则，≤120 字）</span>
        <textarea
          rows={2}
          maxLength={120}
          value={draftRule}
          onChange={(e) => setDraftRule(e.target.value)}
          placeholder="例如：先查现有代码给取舍建议并等拍板，未经确认不要直接动手改文件。"
        />
      </label>

      <label className="peer-imp-field">
        <span>来源事例（可选，≤70 字）</span>
        <input
          type="text"
          maxLength={70}
          value={draftEvidence}
          onChange={(e) => setDraftEvidence(e.target.value)}
          placeholder="例如：2026-12 清理旧功能前的协作约定"
        />
      </label>

      <div className="peer-imp-editor-actions">
        <button type="button" className="btn-secondary-sm" onClick={closeForm} disabled={saving}>
          <X size={13} /> 取消
        </button>
        <button type="button" className="btn-primary-sm" onClick={() => { void handleSaveForm() }} disabled={saving}>
          <Save size={13} /> {saving ? '保存中…' : isEdit ? '保存修改' : '添加准则'}
        </button>
      </div>
    </div>
  )

  return (
    <div className="lesson-view">
      <div className="peer-imp-toolbar">
        <div className="peer-imp-intro">
          <div className="peer-imp-intro-title">
            {agentName}的行为准则与错题本
            <span className="lesson-cap-badge">{lessons.length} / {maxLessons}</span>
          </div>
          <div className="peer-imp-intro-desc">
            已停用后台随机抽查；仅当被你明确纠偏或真踩出可复用大坑时，由角色本人通过记忆工具精修记下「场景 → 动作」铁律。
          </div>
        </div>
        <div className="lesson-toolbar-actions">
          <button type="button" className="btn-primary-sm" onClick={openCreate}>
            <Plus size={13} /> 新增准则
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="刷新准则"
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
          全部 ({lessons.length})
        </button>
        {CATEGORY_OPTIONS.map((opt) => {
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
              <strong>检测到旧版流水账反思（REFLECTIONS.md）</strong>
              <p>这是旧版后台抽查留下的自由文本；你可以直接一键清空，或先展开看一眼再删。</p>
            </div>
            <div className="lesson-legacy-actions">
              <button
                type="button"
                className="btn-secondary-sm"
                onClick={() => setShowLegacyRaw((v) => !v)}
              >
                {showLegacyRaw ? '收起原文' : '查看原文'}
              </button>
              <button
                type="button"
                className="btn-danger-sm"
                onClick={() => { void handleClearLegacy() }}
              >
                <Trash2 size={12} /> 一键清空旧反思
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
          <p className="hint">加载行为准则中…</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <Eye size={28} style={{ opacity: 0.35, marginBottom: 8 }} />
          <p>{lessons.length === 0 ? '暂无行为准则' : '当前分类下暂无准则'}</p>
          <p className="hint">
            宁缺毋滥：当 {agentName} 真正踩到可复用的坑，或你明确告诉她「以后记住…」时，她会自己把规则记到这里；你也可以点右上角手动定规矩。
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
                        {item.category_label}
                      </span>
                      {item.pinned && <span className="lesson-pin-badge">置顶</span>}
                      {item.hits >= 2 && (
                        <span className="lesson-hits-badge" title="同类教训被印证或强化的次数">
                          印证 ×{item.hits}
                        </span>
                      )}
                    </div>
                    <div className="peer-imp-actions">
                      <button
                        type="button"
                        className={`icon-btn-sm ${item.pinned ? 'is-pinned-btn' : ''}`}
                        title={item.pinned ? '取消置顶' : '置顶（永不淘汰）'}
                        onClick={() => { void handleTogglePin(item) }}
                      >
                        <Pin size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm"
                        title="编辑准则"
                        onClick={() => openEdit(item)}
                      >
                        <Edit3 size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn-sm danger"
                        title="删除准则"
                        onClick={() => { void handleDelete(item) }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  <div className="lesson-card-body">
                    <div className="lesson-trigger">
                      <span className="lesson-kicker">当</span>
                      <span>{item.trigger}</span>
                    </div>
                    <div className="lesson-rule">
                      <ArrowRight size={13} className="lesson-arrow" />
                      <span>{item.rule}</span>
                    </div>
                    {item.evidence && (
                      <div className="lesson-evidence">来源：{item.evidence}</div>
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
