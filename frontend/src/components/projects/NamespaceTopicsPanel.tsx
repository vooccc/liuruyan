import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, ArrowLeft, ArrowRight, GitBranch, GitMerge, Link2, Plus, Save, Trash2, X } from 'lucide-react'
import {
  deleteNamespaceTopic,
  getNamespaceTopic,
  mergeNamespaceTopics,
  updateNamespaceTopic,
  type AnchorDriftReport,
  type NamespaceTopic,
  type TopicLinkGraph,
} from '../../api/chat'
import { useConfirmDialog } from '../ConfirmDialog'
import { useI18n } from '../../i18n'
import AnchorDriftBadge from './AnchorDriftBadge'

interface NamespaceTopicsPanelProps {
  nsId: string
  agentId: string
  topics: NamespaceTopic[]
  topicLinks?: TopicLinkGraph
  onTopicsChanged: (nextTopics: NamespaceTopic[]) => void
  onGraphDirty?: () => Promise<void> | void
  onError: (message: string) => void
}

/**
 * 项目专题树叉面板（极简按需展开）：
 * - 平时只占一行轻巧的树叉标签栏；
 * - 点击任意树叉展开正文，支持就地编辑、删除或合并/重命名到其他树叉。
 */
export default function NamespaceTopicsPanel({
  nsId,
  agentId,
  topics,
  topicLinks,
  onTopicsChanged,
  onGraphDirty,
  onError,
}: NamespaceTopicsPanelProps) {
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [topicDrift, setTopicDrift] = useState<AnchorDriftReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  // 新建树叉
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')

  // 合并 / 重命名树叉
  const [merging, setMerging] = useState(false)
  const [mergeTarget, setMergeTarget] = useState('')

  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { t } = useI18n()

  // 切换项目时重置展开状态
  useEffect(() => {
    setSelectedTopic(null)
    setContent('')
    setTopicDrift(null)
    setEditing(false)
    setCreating(false)
    setMerging(false)
  }, [nsId])

  useEffect(() => {
    if (!selectedTopic) return
    let cancelled = false
    setLoading(true)
    setEditing(false)
    setMerging(false)
    setTopicDrift(null)
    getNamespaceTopic(nsId, selectedTopic, agentId)
      .then(res => {
        if (!cancelled) {
          setContent(res.content || '')
          setDraft(res.content || '')
          setTopicDrift(res.drift ?? null)
        }
      })
      .catch(e => {
        if (!cancelled) onError(t('memory.projects.topics.errorLoad', { error: (e as Error)?.message || String(e || '') }))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [nsId, agentId, selectedTopic, onError, t])

  async function handleSaveTopic() {
    if (!selectedTopic) return
    setSaving(true)
    try {
      const res = await updateNamespaceTopic(nsId, selectedTopic, draft, agentId)
      setContent(draft)
      setEditing(false)
      onTopicsChanged(res.topics || [])
      if (onGraphDirty) void onGraphDirty()
    } catch (e) {
      onError(t('memory.projects.topics.errorSave', { error: (e as Error)?.message || String(e || '') }))
    }
    setSaving(false)
  }

  async function handleCreateTopic() {
    const name = newName.trim()
    if (!name) return
    setSaving(true)
    try {
      const initial = `# ${name}\n\n`
      const res = await updateNamespaceTopic(nsId, name, initial, agentId)
      onTopicsChanged(res.topics || [])
      setCreating(false)
      setNewName('')
      setSelectedTopic(res.topic)
      setContent(initial)
      setDraft(initial)
      setEditing(true)
    } catch (e) {
      onError(t('memory.projects.topics.errorCreate', { error: (e as Error)?.message || String(e || '') }))
    }
    setSaving(false)
  }

  async function handleDeleteTopic(topicName: string) {
    const ok = await confirm(
      t('memory.projects.topics.confirmDeleteTitle'),
      t('memory.projects.topics.confirmDeleteMessage', { name: topicName || '' }),
      'danger',
      t('memory.projects.topics.confirmDeleteBtn'),
    )
    if (!ok) return
    try {
      const res = await deleteNamespaceTopic(nsId, topicName, agentId)
      onTopicsChanged(res.topics || [])
      if (selectedTopic === topicName) {
        setSelectedTopic(null)
        setContent('')
        setTopicDrift(null)
      }
      if (onGraphDirty) void onGraphDirty()
    } catch (e) {
      onError(t('memory.projects.topics.errorDelete', { error: (e as Error)?.message || String(e || '') }))
    }
  }

  async function handleMergeTopic() {
    if (!selectedTopic) return
    const target = mergeTarget.trim()
    if (!target || target === selectedTopic) return
    setSaving(true)
    try {
      const res = await mergeNamespaceTopics(nsId, selectedTopic, target, { agentId })
      onTopicsChanged(res.topics || [])
      setMerging(false)
      setMergeTarget('')
      setSelectedTopic(res.target_topic)
      if (onGraphDirty) void onGraphDirty()
    } catch (e) {
      onError(t('memory.projects.topics.errorMerge', { error: (e as Error)?.message || String(e || '') }))
    }
    setSaving(false)
  }

  const activeMeta = selectedTopic ? topics.find(topic => topic.name === selectedTopic) : undefined

  const selectedOutgoing = useMemo(
    () => (selectedTopic ? topicLinks?.outgoing?.[selectedTopic] || activeMeta?.links || [] : []),
    [selectedTopic, topicLinks, activeMeta],
  )
  const selectedIncoming = useMemo(
    () => (selectedTopic ? topicLinks?.incoming?.[selectedTopic] || [] : []),
    [selectedTopic, topicLinks],
  )
  const selectedCross = useMemo(
    () => (selectedTopic ? (topicLinks?.cross_project || []).filter(c => c.source === selectedTopic) : []),
    [selectedTopic, topicLinks],
  )
  const brokenLinks = topicLinks?.broken || []

  return (
    <div className="ns-topics-section">
      <div className="ns-topics-header">
        <span className="ns-topics-title">
          <GitBranch size={13} />
          <span>{t('memory.projects.topics.header', { count: topics.length })}</span>
          {brokenLinks.length > 0 && (
            <span
              className="ns-broken-link-badge"
              title={brokenLinks.map(b => `${b.source} -> [[${b.target}]]`).join('\n')}
            >
              <AlertTriangle size={11} /> {t('memory.projects.topics.brokenLinksBadge', { count: brokenLinks.length })}
            </span>
          )}
        </span>
        <button
          type="button"
          className="ns-btn-xs"
          onClick={() => setCreating(v => !v)}
          title={t('memory.projects.topics.createTitle')}
        >
          <Plus size={11} /> {t('memory.projects.topics.createBtn')}
        </button>
      </div>

      {creating && (
        <div className="ns-topic-create-row">
          <input
            className="namespace-new-input"
            placeholder={t('memory.projects.topics.createPlaceholder')}
            value={newName}
            onChange={e => setNewName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') void handleCreateTopic()
              if (e.key === 'Escape') setCreating(false)
            }}
            autoFocus
          />
          <button
            type="button"
            className="icon-btn-sm success"
            disabled={saving || !newName.trim()}
            onClick={() => void handleCreateTopic()}
          >
            {t('memory.projects.topics.createSubmit')}
          </button>
          <button type="button" className="icon-btn-sm" onClick={() => setCreating(false)}>
            {t('memory.projects.topics.cancel')}
          </button>
        </div>
      )}

      {topics.length > 0 ? (
        <div className="ns-topic-pills">
          {topics.map(topic => {
            const isSelected = selectedTopic === topic.name
            const outCount = (topicLinks?.outgoing?.[topic.name] || topic.links || []).length
            const inCount = (topicLinks?.incoming?.[topic.name] || []).length
            const linkTotal = outCount + inCount
            return (
              <button
                key={topic.name}
                type="button"
                className={`ns-topic-pill ${isSelected ? 'active' : ''}`}
                onClick={() => setSelectedTopic(isSelected ? null : topic.name)}
                title={topic.summary || t('memory.projects.topics.pillTitle', { name: topic.name || '', chars: topic.chars ?? 0 })}
              >
                <span>{topic.name}</span>
                {linkTotal > 0 && (
                  <span className="ns-topic-pill-links" title={t('memory.projects.topics.pillLinksTitle', { out: outCount, in: inCount })}>
                    <Link2 size={10} /> {linkTotal}
                  </span>
                )}
                <span className="ns-topic-pill-chars">{t('memory.projects.topics.pillChars', { chars: topic.chars ?? 0 })}</span>
              </button>
            )
          })}
        </div>
      ) : (
        <div className="ns-meta-empty" style={{ marginTop: 4 }}>
          {t('memory.projects.topics.empty')}
        </div>
      )}

      {selectedTopic && (
        <div className="ns-topic-viewer">
          <div className="ns-topic-viewer-bar">
            <div className="ns-topic-viewer-title">
              <strong>{selectedTopic}</strong>
              {activeMeta?.updated_at && (
                <span className="ns-topic-updated">{t('memory.projects.topics.updatedAt', { time: activeMeta.updated_at.replace('T', ' ') })}</span>
              )}
            </div>
            <div className="ns-topic-viewer-actions">
              {!editing ? (
                <>
                  <button type="button" className="ns-btn-xs" onClick={() => setEditing(true)}>
                    {t('memory.projects.topics.editBtn')}
                  </button>
                  <button
                    type="button"
                    className="ns-btn-xs"
                    onClick={() => { setMerging(v => !v); setMergeTarget('') }}
                    title={t('memory.projects.topics.mergeTitle')}
                  >
                    <GitMerge size={11} /> {t('memory.projects.topics.mergeBtn')}
                  </button>
                  <button
                    type="button"
                    className="ns-btn-xs danger"
                    onClick={() => void handleDeleteTopic(selectedTopic)}
                    title={t('memory.projects.topics.deleteTitle')}
                  >
                    <Trash2 size={11} />
                  </button>
                  <button
                    type="button"
                    className="ns-btn-xs"
                    onClick={() => setSelectedTopic(null)}
                    title={t('memory.projects.topics.collapseTitle')}
                  >
                    <X size={11} />
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="icon-btn-sm success"
                    disabled={saving}
                    onClick={() => void handleSaveTopic()}
                  >
                    <Save size={12} /> {saving ? '...' : t('memory.projects.topics.saveBtn')}
                  </button>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    onClick={() => { setEditing(false); setDraft(content) }}
                  >
                    {t('memory.projects.topics.cancel')}
                  </button>
                </>
              )}
            </div>
          </div>

          {merging && (
            <div className="ns-topic-merge-row">
              <input
                className="namespace-new-input"
                list={`ns-merge-targets-${nsId}`}
                placeholder={t('memory.projects.topics.mergePlaceholder')}
                value={mergeTarget}
                onChange={e => setMergeTarget(e.target.value)}
              />
              <datalist id={`ns-merge-targets-${nsId}`}>
                {topics
                  .filter(topic => topic.name !== selectedTopic)
                  .map(topic => <option key={topic.name} value={topic.name} />)}
              </datalist>
              <button
                type="button"
                className="icon-btn-sm success"
                disabled={saving || !mergeTarget.trim() || mergeTarget.trim() === selectedTopic}
                onClick={() => void handleMergeTopic()}
              >
                {t('memory.projects.topics.confirmBtn')}
              </button>
              <button type="button" className="icon-btn-sm" onClick={() => setMerging(false)}>
                {t('memory.projects.topics.cancel')}
              </button>
            </div>
          )}

          {/* Active Drift Guard & Wiki [[互链]] 导航栏 */}
          {!loading && (
            (topicDrift && topicDrift.status !== 'none') ||
            selectedOutgoing.length > 0 ||
            selectedIncoming.length > 0 ||
            selectedCross.length > 0
          ) && (
            <div className="ns-topic-intel-strip">
              {topicDrift && topicDrift.status !== 'none' && (
                <AnchorDriftBadge drift={topicDrift} compact />
              )}
              {(selectedOutgoing.length > 0 || selectedIncoming.length > 0 || selectedCross.length > 0) && (
                <div className="wiki-links-bar">
                  {selectedOutgoing.map(tgt => (
                    <button
                      key={`out-${tgt}`}
                      type="button"
                      className="wiki-link-chip is-out"
                      onClick={() => setSelectedTopic(tgt)}
                      title={t('memory.projects.topics.outgoingTitle', { target: tgt })}
                    >
                      <ArrowRight size={10} /> [[{tgt}]]
                    </button>
                  ))}
                  {selectedIncoming.map(src =>
                    src === 'FACTS' ? (
                      <span
                        key="in-FACTS"
                        className="wiki-link-chip is-in is-static"
                        title={t('memory.projects.topics.incomingFactsTitle')}
                      >
                        <ArrowLeft size={10} /> {t('memory.projects.topics.incomingFactsLabel')}
                      </span>
                    ) : (
                      <button
                        key={`in-${src}`}
                        type="button"
                        className="wiki-link-chip is-in"
                        onClick={() => setSelectedTopic(src)}
                        title={t('memory.projects.topics.incomingTopicTitle', { source: src })}
                      >
                        <ArrowLeft size={10} /> {src}
                      </button>
                    ),
                  )}
                  {selectedCross.map((c, idx) => (
                    <span
                      key={`cross-${c.ns}-${c.topic}-${idx}`}
                      className="wiki-link-chip is-cross"
                      title={t('memory.projects.topics.crossProjectTitle', { ns: c.ns || '', topic: c.topic || '' })}
                    >
                      <Link2 size={10} /> {c.ns}:{c.topic}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {loading ? (
            <div className="ns-meta-empty">{t('memory.projects.topics.loading')}</div>
          ) : editing ? (
            <textarea
              className="memory-editor"
              value={draft}
              onChange={e => setDraft(e.target.value)}
              rows={9}
            />
          ) : (
            <pre className="memory-text ns-topic-pre">{content}</pre>
          )}
        </div>
      )}
      {confirmDialog}
    </div>
  )
}
