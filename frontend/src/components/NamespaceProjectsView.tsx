import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  FolderKanban, RefreshCw, Save, Plus, Trash2, Globe,
  RotateCcw, Sparkles, Archive, ChevronDown, ChevronRight,
} from 'lucide-react'
import {
  listNamespaces, getNamespace, updateNamespaceCard,
  createNamespace, deleteNamespace, rebuildNamespaceCard,
  listArchivedNamespaces, restoreArchivedNamespace,
  getGlobalMemory, updateGlobalMemory,
  listSessionsByAgent, setSessionProject,
  type ProjectNamespace, type Session, type TimelineEntry, type ArchivedNamespaceBackup,
  type NamespaceTopic, type AnchorDriftReport, type TopicLinkGraph,
} from '../api/chat'
import { useAlertDialog, useConfirmDialog } from './ConfirmDialog'
import { useI18n } from '../i18n'
import NamespaceMetaBar from './projects/NamespaceMetaBar'
import NamespaceSessionLinker from './projects/NamespaceSessionLinker'
import NamespaceTopicsPanel from './projects/NamespaceTopicsPanel'
import NamespaceTimelineView from './projects/NamespaceTimelineView'
import AnchorDriftBadge from './projects/AnchorDriftBadge'

interface NamespaceProjectsViewProps {
  agentId: string
  currentSessionId?: string
  onSessionsChanged?: () => Promise<void> | void
}

type Selection = { kind: 'global' } | { kind: 'project'; nsId: string } | null
type StatusFilter = 'active' | 'archived'

const TIMELINE_PAGE_SIZE = 30

/**
 * 项目档案主视图（v5.1 模块化）：
 * - 对话输入框保持完全无感，此面板承担项目感知、纠偏与管理闭环；
 * - 左列：全局层 + 活跃/归档项目列表 + 误删备份恢复；
 * - 右列：当前会话状态条 + 元信息编辑 + 双向会话关联 + 状态卡编辑/重算 + 时间线分页检索。
 */
export default function NamespaceProjectsView({
  agentId,
  currentSessionId,
  onSessionsChanged,
}: NamespaceProjectsViewProps) {
  const [namespaces, setNamespaces] = useState<ProjectNamespace[]>([])
  const [modeActive, setModeActive] = useState(false)
  const [loading, setLoading] = useState(false)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active')
  const [selection, setSelection] = useState<Selection>(null)

  // 右侧状态卡 / 全局层
  const [detailCard, setDetailCard] = useState('')
  const [editing, setEditing] = useState(false)
  const [editContent, setEditContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [rebuilding, setRebuilding] = useState(false)

  // 时间线分页与检索 & 树叉列表 & Wiki 互链 / 漂移守卫
  const [topics, setTopics] = useState<NamespaceTopic[]>([])
  const [topicLinks, setTopicLinks] = useState<TopicLinkGraph | undefined>(undefined)
  const [cardDrift, setCardDrift] = useState<AnchorDriftReport | null>(null)
  const [timeline, setTimeline] = useState<TimelineEntry[]>([])
  const [timelineTotal, setTimelineTotal] = useState(0)
  const [timelineLoading, setTimelineLoading] = useState(false)
  const [timelineQuery, setTimelineQuery] = useState('')

  // 新建项目表单
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newAliases, setNewAliases] = useState('')
  const [newWorkspace, setNewWorkspace] = useState('')

  // 全量会话（用于当前会话状态条 & 双向关联）
  const [sessions, setSessions] = useState<Session[]>([])
  const [bannerBusy, setBannerBusy] = useState(false)

  // _archived/ 备份恢复区
  const [archivedBackups, setArchivedBackups] = useState<ArchivedNamespaceBackup[]>([])
  const [showBackups, setShowBackups] = useState(false)
  const [restoringFolder, setRestoringFolder] = useState<string | null>(null)

  const { alert: alertAction, dialog: alertDialog } = useAlertDialog()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { t } = useI18n()

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [result, backups] = await Promise.all([
        listNamespaces(agentId),
        listArchivedNamespaces(agentId).catch(() => ({ archived: [] })),
      ])
      setNamespaces(result.namespaces)
      setModeActive(result.active)
      setArchivedBackups(backups.archived || [])
    } catch {
      setNamespaces([])
      setArchivedBackups([])
    }
    setLoading(false)
  }, [agentId])

  useEffect(() => { void refresh() }, [refresh])

  const refreshSessions = useCallback(async () => {
    try {
      const list = await listSessionsByAgent(agentId)
      setSessions(list)
    } catch {
      setSessions([])
    }
  }, [agentId])

  useEffect(() => {
    if (modeActive) void refreshSessions()
  }, [modeActive, refreshSessions])

  const notifySessionsChanged = useCallback(async () => {
    await refreshSessions()
    if (onSessionsChanged) await onSessionsChanged()
  }, [refreshSessions, onSessionsChanged])

  const loadProjectDetail = useCallback(
    async (nsId: string, q: string, offset = 0, append = false) => {
      setTimelineLoading(true)
      try {
        const res = await getNamespace(nsId, agentId, {
          timelineLimit: TIMELINE_PAGE_SIZE,
          timelineOffset: offset,
          q: q.trim() || undefined,
          newestFirst: true,
        })
        if (!append) {
          setDetailCard(res.card)
          setEditContent(res.card)
          setCardDrift(res.card_drift ?? null)
          setTopics(res.topics || [])
          setTopicLinks(res.topic_links)
          setTimeline(res.timeline || [])
        } else {
          setTimeline(prev => [...prev, ...(res.timeline || [])])
        }
        setTimelineTotal(res.timeline_total ?? (res.timeline || []).length)
      } catch {
        if (!append) {
          setDetailCard('')
          setCardDrift(null)
          setTopics([])
          setTopicLinks(undefined)
          setTimeline([])
          setTimelineTotal(0)
        }
      }
      setTimelineLoading(false)
    },
    [agentId],
  )

  // 选中项切换时加载详情
  useEffect(() => {
    setEditing(false)
    setTimelineQuery('')
    if (!selection) {
      setDetailCard('')
      setCardDrift(null)
      setTopics([])
      setTopicLinks(undefined)
      setTimeline([])
      setTimelineTotal(0)
      return
    }
    if (selection.kind === 'global') {
      setCardDrift(null)
      setTopics([])
      setTopicLinks(undefined)
      getGlobalMemory(agentId)
        .then(r => { setDetailCard(r.content); setEditContent(r.content) })
        .catch(() => setDetailCard(''))
      return
    }
    void loadProjectDetail(selection.nsId, '', 0, false)
  }, [selection, agentId, loadProjectDetail])

  // 时间线搜索变化时重新加载第一页
  const selectedProjectId = selection?.kind === 'project' ? selection.nsId : null
  useEffect(() => {
    if (!selectedProjectId) return
    const timer = setTimeout(() => {
      void loadProjectDetail(selectedProjectId, timelineQuery, 0, false)
    }, 200)
    return () => clearTimeout(timer)
  }, [selectedProjectId, timelineQuery, loadProjectDetail])

  const selectedProject = useMemo(
    () => (selectedProjectId ? namespaces.find(ns => ns.id === selectedProjectId) : undefined),
    [namespaces, selectedProjectId],
  )

  const activeProjects = useMemo(
    () => namespaces.filter(ns => ns.status !== 'archived'),
    [namespaces],
  )
  const archivedProjects = useMemo(
    () => namespaces.filter(ns => ns.status === 'archived'),
    [namespaces],
  )
  const visibleProjects = statusFilter === 'active' ? activeProjects : archivedProjects

  const currentSession = useMemo(
    () => (currentSessionId ? sessions.find(s => s.id === currentSessionId) : undefined),
    [sessions, currentSessionId],
  )

  async function saveCard() {
    if (!selection) return
    setSaving(true)
    try {
      if (selection.kind === 'global') {
        await updateGlobalMemory(editContent, agentId)
      } else {
        const res = await updateNamespaceCard(selection.nsId, editContent, agentId)
        if (res.namespace) {
          setNamespaces(prev => prev.map(n => (n.id === res.namespace!.id ? res.namespace! : n)))
        }
      }
      setDetailCard(editContent)
      setEditing(false)
    } catch {
      await alertAction(t('memory.projects.error.save'))
    }
    setSaving(false)
  }

  async function handleRebuildCard() {
    if (!selectedProject) return
    const ok = await confirm(
      t('memory.projects.confirm.rebuildTitle', { name: selectedProject.name || '' }),
      t('memory.projects.confirm.rebuildMessage'),
    )
    if (!ok) return
    setRebuilding(true)
    try {
      const res = await rebuildNamespaceCard(selectedProject.id, { agentId, useLlm: true })
      setDetailCard(res.card)
      setEditContent(res.card)
      setEditing(false)
      if (res.namespace) {
        setNamespaces(prev => prev.map(n => (n.id === res.namespace!.id ? res.namespace! : n)))
      }
    } catch (e) {
      await alertAction(t('memory.projects.error.rebuild', { error: (e as Error)?.message || String(e || '') }))
    }
    setRebuilding(false)
  }

  async function handleCreate() {
    const name = newName.trim()
    if (!name) return
    const aliases = newAliases
      .split(/[,，、\s]+/)
      .map(s => s.trim())
      .filter(Boolean)
    setSaving(true)
    try {
      const res = await createNamespace(name, {
        agentId,
        aliases,
        workspacePath: newWorkspace.trim() || undefined,
      })
      setNewName('')
      setNewAliases('')
      setNewWorkspace('')
      setCreating(false)
      setStatusFilter('active')
      await refresh()
      setModeActive(true)
      if (res.namespace?.id) {
        setSelection({ kind: 'project', nsId: res.namespace.id })
      }
    } catch (e) {
      await alertAction(t('memory.projects.error.create', { error: (e as Error)?.message || String(e || '') }))
    }
    setSaving(false)
  }

  async function handleDelete(ns: ProjectNamespace) {
    const confirmed = await confirm(
      t('memory.projects.confirm.deleteTitle', { name: ns.name || '' }),
      t('memory.projects.confirm.deleteMessage'),
    )
    if (!confirmed) return
    try {
      await deleteNamespace(ns.id, agentId)
      if (selection?.kind === 'project' && selection.nsId === ns.id) setSelection(null)
      await refresh()
    } catch (e) {
      await alertAction(t('memory.projects.error.delete', { error: (e as Error)?.message || String(e || '') }))
    }
  }

  async function handleRestoreBackup(folderName: string) {
    setRestoringFolder(folderName)
    try {
      const res = await restoreArchivedNamespace(folderName, agentId)
      await refresh()
      setStatusFilter('active')
      if (res.namespace?.id) {
        setSelection({ kind: 'project', nsId: res.namespace.id })
      }
    } catch (e) {
      await alertAction(t('memory.projects.error.restore', { error: (e as Error)?.message || String(e || '') }))
    }
    setRestoringFolder(null)
  }

  async function handleCurrentBannerBind(targetNs: string | null) {
    if (!currentSession) return
    setBannerBusy(true)
    try {
      await setSessionProject(currentSession.id, targetNs, agentId)
      await notifySessionsChanged()
    } catch (e) {
      await alertAction(t('memory.projects.error.bindCurrent', { error: (e as Error)?.message || String(e || '') }))
    }
    setBannerBusy(false)
  }

  function handleMetaUpdated(updated: ProjectNamespace) {
    setNamespaces(prev => prev.map(n => (n.id === updated.id ? updated : n)))
    if (updated.status === 'archived' && statusFilter === 'active') {
      setStatusFilter('archived')
    } else if (updated.status !== 'archived' && statusFilter === 'archived') {
      setStatusFilter('active')
    }
  }

  return (
    <div className="memory-section diaries-layout">
      {/* 左列：项目列表 */}
      <div className="diary-list">
        <div className="section-toolbar" style={{ padding: 0, marginBottom: 6 }}>
          <h4 style={{ margin: 0 }}>{t('memory.projects.listTitle')}</h4>
          <div style={{ display: 'flex', gap: 4 }}>
            <button className="text-btn" onClick={() => void refresh()} title={t('memory.projects.refreshTitle')} disabled={loading}>
              <RefreshCw size={12} style={{ display: 'inline', marginRight: 3 }} />
            </button>
            <button
              className="text-btn"
              onClick={() => { setCreating(v => !v); setNewName(''); setNewAliases(''); setNewWorkspace('') }}
              title={t('memory.projects.createTitle')}
            >
              <Plus size={12} style={{ display: 'inline', marginRight: 3 }} />
            </button>
          </div>
        </div>

        {/* 活跃 / 已归档过滤 */}
        {namespaces.length > 0 && (
          <div className="ns-filter-tabs">
            <button
              className={`ns-filter-tab ${statusFilter === 'active' ? 'active' : ''}`}
              onClick={() => setStatusFilter('active')}
            >
              {t('memory.projects.filterActive', { count: activeProjects.length })}
            </button>
            <button
              className={`ns-filter-tab ${statusFilter === 'archived' ? 'active' : ''}`}
              onClick={() => setStatusFilter('archived')}
            >
              {t('memory.projects.filterArchived', { count: archivedProjects.length })}
            </button>
          </div>
        )}

        {!modeActive && namespaces.length === 0 && (
          <p className="hint" style={{ padding: '0 6px' }}>
            {t('memory.projects.notEnabledPrefix')}
            <code> scripts/migrate_memory_namespaces.py </code>
            {t('memory.projects.notEnabledSuffix')}
          </p>
        )}

        {creating && (
          <div className="ns-create-form">
            <input
              className="namespace-new-input"
              value={newName}
              placeholder={t('memory.projects.create.namePlaceholder')}
              onChange={e => setNewName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') void handleCreate() }}
              autoFocus
            />
            <input
              className="namespace-new-input"
              value={newAliases}
              placeholder={t('memory.projects.create.aliasesPlaceholder')}
              onChange={e => setNewAliases(e.target.value)}
            />
            <input
              className="namespace-new-input"
              value={newWorkspace}
              placeholder={t('memory.projects.create.workspacePlaceholder')}
              onChange={e => setNewWorkspace(e.target.value)}
            />
            <div className="ns-create-actions">
              <button className="icon-btn-sm" onClick={() => setCreating(false)}>{t('memory.projects.create.cancel')}</button>
              <button
                className="icon-btn-sm success"
                onClick={() => void handleCreate()}
                disabled={saving || !newName.trim()}
              >
                {t('memory.projects.create.submit')}
              </button>
            </div>
          </div>
        )}

        {/* 全局层入口 */}
        <button
          className={`diary-item ${selection?.kind === 'global' ? 'active' : ''}`}
          onClick={() => setSelection({ kind: 'global' })}
          title={t('memory.projects.globalTitle')}
        >
          <Globe size={14} className="chevron" />
          <span>{t('memory.projects.globalLabel')}</span>
        </button>

        {/* 项目条目 */}
        {visibleProjects.map(ns => (
          <div key={ns.id} className="diary-item-wrapper">
            <button
              className={`diary-item ${selection?.kind === 'project' && selection.nsId === ns.id ? 'active' : ''}`}
              onClick={() => setSelection({ kind: 'project', nsId: ns.id })}
              title={ns.summary || ns.name}
            >
              <FolderKanban size={14} className="chevron" />
              <div className="ns-list-item-row">
                <span className="ns-list-item-name">{ns.name}</span>
                {ns.aliases?.length > 0 && (
                  <span className="ns-list-item-meta">{ns.aliases.slice(0, 2).join(' · ')}</span>
                )}
              </div>
            </button>
            <button
              className="diary-delete-btn"
              onClick={() => void handleDelete(ns)}
              title={t('memory.projects.deleteItemTitle', { name: ns.name || '' })}
            >
              <Trash2 size={12} />
            </button>
          </div>
        ))}

        {visibleProjects.length === 0 && modeActive && (
          <p className="empty-hint">
            {statusFilter === 'active' ? t('memory.projects.emptyActive') : t('memory.projects.emptyArchived')}
          </p>
        )}

        {/* _archived/ 误删备份恢复 */}
        {archivedBackups.length > 0 && (
          <div className="ns-archived-box">
            <button
              className="ns-archived-toggle"
              onClick={() => setShowBackups(v => !v)}
            >
              {showBackups ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <Archive size={12} />
              <span>{t('memory.projects.backupsToggle', { count: archivedBackups.length })}</span>
            </button>
            {showBackups && (
              <div className="ns-archived-list">
                {archivedBackups.map(b => (
                  <div key={b.folder_name} className="ns-archived-row">
                    <div className="ns-archived-info">
                      <span className="ns-archived-name" title={b.name}>{b.name}</span>
                      <span className="ns-archived-sub">
                        {t('memory.projects.backupTimelineCount', { count: b.timeline_count ?? 0 })}{b.archived_at ? ` · ${b.archived_at}` : ''}
                      </span>
                    </div>
                    <button
                      className="icon-btn-sm"
                      disabled={restoringFolder === b.folder_name}
                      onClick={() => void handleRestoreBackup(b.folder_name)}
                      title={t('memory.projects.restoreTitle')}
                    >
                      <RotateCcw size={11} /> {t('memory.projects.restoreBtn')}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 右列：当前会话感知条 + 详情 */}
      <div className="diary-detail">
        {modeActive && currentSession && (
          <div className="ns-current-banner">
            <div className="ns-current-banner-left">
              <Sparkles size={13} className="ns-current-icon" />
              <span className="ns-current-badge">{t('memory.projects.currentSessionBadge')}</span>
              <span className="ns-current-title" title={currentSession.title || currentSession.id}>
                {currentSession.title || t('memory.projects.untitledSession')}
              </span>
            </div>
            <select
              className="ns-current-banner-select"
              value={currentSession.project_namespace || ''}
              disabled={bannerBusy}
              onChange={e => void handleCurrentBannerBind(e.target.value || null)}
              title={t('memory.projects.currentSessionSelectTitle')}
            >
              <option value="">{t('memory.projects.unboundAutoDetect')}</option>
              {activeProjects.map(p => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>
        )}

        {selection ? (
          <>
            {/* 项目元信息编辑栏（仅项目态） */}
            {selectedProject && (
              <NamespaceMetaBar
                project={selectedProject}
                agentId={agentId}
                onUpdated={handleMetaUpdated}
                onError={msg => void alertAction(msg)}
              />
            )}

            {/* 双向会话关联区（仅项目态） */}
            {selectedProject && (
              <NamespaceSessionLinker
                project={selectedProject}
                allProjects={namespaces}
                sessions={sessions}
                agentId={agentId}
                currentSessionId={currentSessionId}
                onChanged={notifySessionsChanged}
                onError={msg => void alertAction(msg)}
              />
            )}

            {/* 状态卡 / 全局层工具栏 */}
            <div className="section-toolbar">
              <div className="ns-card-title-row">
                <h3>
                  {selection.kind === 'global'
                    ? t('memory.projects.globalCardHeading')
                    : t('memory.projects.projectCardHeading')}
                </h3>
                {selection.kind === 'project' && cardDrift && cardDrift.status === 'clean' && (
                  <AnchorDriftBadge drift={cardDrift} compact />
                )}
              </div>
              <div className="edit-actions" style={{ gap: 6 }}>
                {selection.kind === 'project' && !editing && (
                  <button
                    className="text-btn"
                    onClick={() => void handleRebuildCard()}
                    disabled={rebuilding}
                    title={t('memory.projects.rebuildTitle')}
                  >
                    <RotateCcw size={12} style={{ display: 'inline', marginRight: 3 }} />
                    {rebuilding ? t('memory.projects.rebuilding') : t('memory.projects.rebuildBtn')}
                  </button>
                )}
                {selection.kind === 'project' && cardDrift && cardDrift.status !== 'clean' && cardDrift.status !== 'none' && (
              <div className="ns-card-drift-bar">
                <AnchorDriftBadge drift={cardDrift} />
              </div>
            )}

            {!editing ? (
                  <button className="text-btn" onClick={() => setEditing(true)}>{t('memory.projects.editBtn')}</button>
                ) : (
                  <>
                    <button className="icon-btn-sm success" onClick={() => void saveCard()} disabled={saving}>
                      <Save size={14} /> {saving ? '...' : t('memory.projects.saveBtn')}
                    </button>
                    <button className="icon-btn-sm" onClick={() => { setEditing(false); setEditContent(detailCard) }}>
                      {t('memory.projects.cancelBtn')}
                    </button>
                  </>
                )}
              </div>
            </div>

            {selection.kind === 'project' && cardDrift && cardDrift.status !== 'clean' && cardDrift.status !== 'none' && (
              <div className="ns-card-drift-bar">
                <AnchorDriftBadge drift={cardDrift} />
              </div>
            )}

            {!editing ? (
              detailCard ? (
                <pre className="memory-text">{detailCard}</pre>
              ) : (
                <div className="empty-state">
                  <FolderKanban size={32} />
                  <p>{selection.kind === 'global' ? t('memory.projects.emptyGlobalCard') : t('memory.projects.emptyProjectCard')}</p>
                  <p className="hint">{t('memory.projects.emptyCardHint')}</p>
                </div>
              )
            ) : (
              <textarea
                className="memory-editor"
                value={editContent}
                onChange={e => setEditContent(e.target.value)}
                rows={14}
              />
            )}

            {/* 专题树叉（仅项目态） */}
            {selection.kind === 'project' && selectedProjectId && (
              <NamespaceTopicsPanel
                nsId={selectedProjectId}
                agentId={agentId}
                topics={topics}
                topicLinks={topicLinks}
                onTopicsChanged={setTopics}
                onGraphDirty={() => loadProjectDetail(selectedProjectId, timelineQuery, 0, false)}
                onError={msg => void alertAction(msg)}
              />
            )}

            {/* 时间线溯源（仅项目态） */}
            {selection.kind === 'project' && (
              <NamespaceTimelineView
                entries={timeline}
                total={timelineTotal}
                loading={timelineLoading}
                searchQuery={timelineQuery}
                onSearchChange={setTimelineQuery}
                onLoadMore={() => {
                  if (selectedProjectId) {
                    void loadProjectDetail(selectedProjectId, timelineQuery, timeline.length, true)
                  }
                }}
              />
            )}
          </>
        ) : (
          <div className="empty-state">
            <FolderKanban size={32} />
            <p>{t('memory.projects.selectPrompt')}</p>
            <p className="hint">{t('memory.projects.selectHint')}</p>
          </div>
        )}
      </div>
      {confirmDialog}
      {alertDialog}
    </div>
  )
}
