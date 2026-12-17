import { useState, useEffect, useRef } from 'react'
import {
  BookOpen, RefreshCw,
  Save, X, ChevronRight, Eye, Sparkles,
  ChevronDown, Plus, Trash2, MessageSquare, User, FolderKanban
} from 'lucide-react'
import {
  getReflections,
  saveReflections, deleteReflectionItem,
  listSessionsByAgent, getSession,
  listNamespaces, setSessionProject,
  Session, Message, ProjectNamespace,
} from '../api/chat'
import { Agent } from '../api/chat'
import { useAlertDialog, useConfirmDialog } from './ConfirmDialog'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import UserProfileView from './UserProfileView'
import NamespaceProjectsView from './NamespaceProjectsView'
import MemoryDreamHubView from './MemoryDreamHubView'

// v6: 移除已废弃的 'longterm' (MEMORY.md 归档) tab，
// 并将旧 'stats' 升级为 'hub'（记忆中枢：观测遥测 + AutoDream 睡眠整理 + 一键回滚 + 存储容量）。
type Tab = 'user' | 'sessions' | 'projects' | 'reflections' | 'hub'

interface MemoryPanelProps {
  onClose: () => void
  agentId?: string
  agents?: Agent[]
  standalone?: boolean
  currentSessionId?: string
}

export default function MemoryPanel({
  onClose,
  agentId: initialAgentId,
  agents,
  standalone = false,
  currentSessionId,
}: MemoryPanelProps) {
  const [activeTab, setActiveTab] = useState<Tab>('sessions')
  const [viewAgentId, setViewAgentId] = useState(initialAgentId || 'default')
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const [nsActive, setNsActive] = useState(false)
  const [namespaces, setNamespaces] = useState<ProjectNamespace[]>([])
  const [sessionProjectFilter, setSessionProjectFilter] = useState<string>('all')
  const [bindingSession, setBindingSession] = useState(false)
  // 会话浏览器
  const [sessionList, setSessionList] = useState<Session[]>([])
  const [sessionListLoading, setSessionListLoading] = useState(false)
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [selectedSessionMessages, setSelectedSessionMessages] = useState<Message[]>([])
  const [selectedSessionLoading, setSelectedSessionLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [reflections, setReflections] = useState('')
  const [editingR, setEditingR] = useState(false)
  const [editRContent, setEditRContent] = useState('')
  const [addingInsight, setAddingInsight] = useState(false)
  const { alert: alertAction, dialog: alertDialog } = useAlertDialog()
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  // 当 App 侧切换角色时同步
  useEffect(() => {
    if (initialAgentId) setViewAgentId(initialAgentId)
  }, [initialAgentId])

  // 点击外部关闭下拉
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  const currentAgent = agents?.find(a => a.id === viewAgentId)
  const currentAgentName = currentAgent?.name || viewAgentId

  useEffect(() => { loadAll() }, [viewAgentId])

  async function loadAll() {
    try {
      const [ref, sessions, nsList] = await Promise.all([
        getReflections(viewAgentId),
        listSessionsByAgent(viewAgentId),
        listNamespaces(viewAgentId).catch(() => null),
      ])
      setReflections(ref.content)
      setSessionList(sessions)
      setNsActive(Boolean(nsList?.active))
      setNamespaces(nsList?.namespaces || [])
      // 切换角色时重置选中 session
      setSelectedSessionId(currentSessionId && sessions.some(s => s.id === currentSessionId) ? currentSessionId : null)
      setSelectedSessionMessages([])
      setSessionProjectFilter('all')
    } catch {}
  }

  async function refreshSessions() {
    setSessionListLoading(true)
    try {
      const [sessions, nsList] = await Promise.all([
        listSessionsByAgent(viewAgentId),
        listNamespaces(viewAgentId).catch(() => null),
      ])
      setSessionList(sessions)
      if (nsList) {
        setNsActive(Boolean(nsList.active))
        setNamespaces(nsList.namespaces || [])
      }
    } catch {}
    setSessionListLoading(false)
  }

  async function handleChangeSessionProject(sessionId: string, projectNs: string | null) {
    setBindingSession(true)
    try {
      await setSessionProject(sessionId, projectNs, viewAgentId)
      await refreshSessions()
    } catch (e) {
      await alertAction(`切换项目绑定失败: ${(e as Error).message || e}`)
    }
    setBindingSession(false)
  }

  const namespaceNameMap = new Map(namespaces.map(ns => [ns.id, ns.name]))
  const activeNamespaces = namespaces.filter(ns => ns.status !== 'archived')
  const filteredSessions = sessionList
    .filter(s => {
      if (sessionProjectFilter === 'all') return true
      if (sessionProjectFilter === 'unbound') return !s.project_namespace
      return s.project_namespace === sessionProjectFilter
    })
    .slice()
    .sort((a, b) => {
      if (currentSessionId) {
        if (a.id === currentSessionId) return -1
        if (b.id === currentSessionId) return 1
      }
      return 0
    })
  const selectedSessionMeta = selectedSessionId ? sessionList.find(s => s.id === selectedSessionId) : undefined

  async function loadSession(sessionId: string) {
    setSelectedSessionId(sessionId)
    setSelectedSessionLoading(true)
    setSelectedSessionMessages([])
    try {
      const session = await getSession(sessionId)
      setSelectedSessionMessages(session.messages || [])
    } catch {
      // 不弹错误，UI 显示空态即可
    }
    setSelectedSessionLoading(false)
  }

  async function saveReflectionsFn() {
    setSaving(true)
    try {
      await saveReflections(editRContent, viewAgentId)
      setReflections(editRContent)
      setEditingR(false)
    } catch { await alertAction('保存失败') }
    setSaving(false)
  }

  async function deleteReflectionItemFn(index: number) {
    const confirmed = await confirm('确定要删除这条洞察吗？', '删除后不可恢复')
    if (!confirmed) return
    try {
      const result = await deleteReflectionItem(index, viewAgentId)
      // 刷新
      const r = await getReflections(viewAgentId)
      setReflections(r.content)
      setEditRContent(r.content)
      await alertAction(result.message)
    } catch (e: any) {
      await alertAction(`删除失败: ${e.message || e}`)
    }
  }

  function addNewInsight() {
    const now = new Date().toLocaleString('zh-CN')
    const template = `\n\n## [${now}] 新洞察\n\n**关于用户**：在此填写你的观察...\n`
    const newContent = editRContent + template
    setEditRContent(newContent)
    setAddingInsight(true)
    setEditingR(true)
  }

  function handleTabChange(tab: Tab) {
    setActiveTab(tab)
    if (tab === 'reflections') {
      getReflections(viewAgentId).then(r => setReflections(r.content)).catch(() => {})
    }
  }

  const tabs: { key: Tab; label: string; icon: typeof MessageSquare; badge?: number; accent?: boolean }[] = [
    { key: 'user', label: '用户画像', icon: User },
    { key: 'sessions', label: '会话', icon: MessageSquare, badge: sessionList.length > 0 ? sessionList.length : undefined },
    { key: 'projects', label: '项目档案', icon: FolderKanban, badge: activeNamespaces.length > 0 ? activeNamespaces.length : undefined },
    { key: 'reflections', label: '反思', icon: Eye },
    { key: 'hub', label: '记忆中枢', icon: Sparkles, accent: true },
  ]

  return (
    <div className={standalone ? 'memory-window-root' : 'panel-overlay'}>
      <div className={`panel memory-panel ${standalone ? 'standalone' : ''}`}>
        <div className="panel-header memory-panel-header" data-tauri-drag-region={standalone ? true : undefined}>
          <div className="memory-panel-brand">
            <span className="memory-panel-emblem">
              <BookOpen size={15} />
            </span>
            <h2>记忆浏览器</h2>
            <span className="memory-panel-edition">知识图谱 · 睡眠整理</span>
          </div>
          <div className="panel-header-actions" data-tauri-drag-region={false}>
            {/* 角色下拉选择器 */}
            {agents && agents.length > 0 && (
              <div className="memory-agent-selector" ref={dropdownRef}>
                <button
                  className="memory-agent-btn"
                  onClick={() => setDropdownOpen(!dropdownOpen)}
                >
                  <span className="agent-option-avatar memory-agent-current-avatar">
                    <AgentAvatar
                      name={currentAgent?.name}
                      src={getAvatarSrc(currentAgent)}
                      wrapperClassName="agent-option-avatar-wrap"
                      imageClassName="agent-option-avatar-img"
                      plainClassName="agent-option-avatar-fallback"
                    />
                  </span>
                  <span>{currentAgentName}</span>
                  <ChevronDown size={14} className={`chevron-icon ${dropdownOpen ? 'open' : ''}`} />
                </button>
                {dropdownOpen && (
                  <div className="memory-agent-dropdown">
                    {agents.map(agent => (
                      <button
                        key={agent.id}
                        className={`memory-agent-option ${agent.id === viewAgentId ? 'active' : ''}`}
                        onClick={() => {
                          setViewAgentId(agent.id)
                          setDropdownOpen(false)
                          setSelectedSessionId(null)
                          setSelectedSessionMessages([])
                        }}
                      >
                        <span className="agent-option-avatar">
                          <AgentAvatar
                            name={agent.name}
                            src={getAvatarSrc(agent)}
                            wrapperClassName="agent-option-avatar-wrap"
                            imageClassName="agent-option-avatar-img"
                            plainClassName="agent-option-avatar-fallback"
                          />
                        </span>
                        <span className="agent-option-name">{agent.name}</span>
                        {agent.id === viewAgentId && <span className="agent-option-check">✓</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <button className="icon-btn" onClick={onClose} title="关闭"><X size={18} /></button>
          </div>
        </div>

        {/* 精致分段 Tab 导航 */}
        <div className="panel-tabs memory-panel-tabs">
          <div className="memory-tabs-rail">
            {tabs.map(tab => (
              <button
                key={tab.key}
                className={`panel-tab memory-panel-tab ${activeTab === tab.key ? 'active' : ''} ${tab.accent ? 'is-hub' : ''}`}
                onClick={() => handleTabChange(tab.key)}
              >
                <tab.icon size={14} />
                <span>{tab.label}</span>
                {tab.badge !== undefined && (
                  <span className="memory-tab-badge">{tab.badge}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* 内容区 */}
        <div className="panel-content">
          {activeTab === 'user' && (
            <UserProfileView agentId={viewAgentId} />
          )}

          {activeTab === 'projects' && (
            <NamespaceProjectsView
              agentId={viewAgentId}
              currentSessionId={currentSessionId}
              onSessionsChanged={refreshSessions}
            />
          )}

          {activeTab === 'sessions' && (
            <div className="memory-section diaries-layout">
              {/* 会话列表 */}
              <div className="diary-list">
                <div className="section-toolbar" style={{ padding: 0, marginBottom: 6 }}>
                  <h4 style={{ margin: 0 }}>会话</h4>
                  <button className="text-btn" onClick={refreshSessions} title="刷新" disabled={sessionListLoading}>
                    <RefreshCw size={12} style={{ display: 'inline', marginRight: 3 }} />
                  </button>
                </div>
                {nsActive && (
                  <select
                    className="session-project-filter"
                    value={sessionProjectFilter}
                    onChange={e => setSessionProjectFilter(e.target.value)}
                    title="按项目归属筛选会话"
                  >
                    <option value="all">全部会话 ({sessionList.length})</option>
                    <option value="unbound">未绑定项目</option>
                    {namespaces.map(ns => (
                      <option key={ns.id} value={ns.id}>
                        {ns.name}{ns.status === 'archived' ? '（已归档）' : ''}
                      </option>
                    ))}
                  </select>
                )}
                {filteredSessions.map(s => {
                  const boundName = s.project_namespace
                    ? (namespaceNameMap.get(s.project_namespace) || s.project_namespace)
                    : null
                  const isCurrent = Boolean(currentSessionId && s.id === currentSessionId)
                  return (
                    <button
                      key={s.id}
                      className={`diary-item ${selectedSessionId === s.id ? 'active' : ''} ${isCurrent ? 'is-current' : ''}`}
                      onClick={() => loadSession(s.id)}
                      title={`${s.title} · ${s.messageCount} 条 · ${formatTimeStamp(s.updatedAt)}`}
                    >
                      <ChevronRight size={14} className="chevron" />
                      <div className="session-item-meta" style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2, overflow: 'hidden', width: '100%' }}>
                        <div className="session-item-title-row">
                          <span className="session-item-title">{s.title || '无标题'}</span>
                          {isCurrent && <span className="session-current-tag">当前</span>}
                        </div>
                        <div className="session-item-sub-row">
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {s.messageCount} 条 · {formatTimeStamp(s.updatedAt)}
                          </span>
                          {boundName && (
                            <span className="session-project-pill" title={`归属项目：${boundName}`}>
                              {boundName}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  )
                })}
                {filteredSessions.length === 0 && !sessionListLoading && <p className="empty-hint">暂无匹配会话</p>}
                {sessionListLoading && <p className="empty-hint">加载中…</p>}
              </div>

              {/* 会话内容 */}
              <div className="diary-detail">
                {selectedSessionId ? (
                  <>
                    {nsActive && selectedSessionMeta && (
                      <div className="session-detail-project-bar">
                        <span className="session-detail-title" title={selectedSessionMeta.title || selectedSessionMeta.id}>
                          {selectedSessionMeta.title || '无标题会话'}
                        </span>
                        <label className="session-detail-bind">
                          <span>归属项目：</span>
                          <select
                            value={selectedSessionMeta.project_namespace || ''}
                            disabled={bindingSession}
                            onChange={e => void handleChangeSessionProject(selectedSessionId, e.target.value || null)}
                          >
                            <option value="">未绑定（全局视角）</option>
                            {activeNamespaces.map(ns => (
                              <option key={ns.id} value={ns.id}>{ns.name}</option>
                            ))}
                            {selectedSessionMeta.project_namespace &&
                              !activeNamespaces.some(ns => ns.id === selectedSessionMeta.project_namespace) && (
                                <option value={selectedSessionMeta.project_namespace}>
                                  {namespaceNameMap.get(selectedSessionMeta.project_namespace) || selectedSessionMeta.project_namespace}（已归档）
                                </option>
                              )}
                          </select>
                        </label>
                      </div>
                    )}
                    {selectedSessionLoading ? (
                      <div className="empty-state"><MessageSquare size={32} /><p>加载中…</p></div>
                    ) : selectedSessionMessages.length === 0 ? (
                      <div className="empty-state"><MessageSquare size={32} /><p>该会话无消息</p></div>
                    ) : (
                      <div className="session-transcript">
                        {selectedSessionMessages.map((m, idx) => (
                          <SessionTranscriptRow key={idx} message={m} agents={agents} />
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="empty-state">
                    <MessageSquare size={32} />
                    <p>选择一个会话查看完整对话</p>
                    <p className="hint">点击左侧任意会话可回溯完整记录，并支持一键调整归属项目</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === 'reflections' && (
            <div className="memory-section">
              <div className="section-toolbar">
                <h3><Eye size={16} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 6 }} />行为洞察</h3>
                <div className="edit-actions" style={{ gap: '6px' }}>
                  {!editingR ? (
                    <>
                      <button className="text-btn" onClick={addNewInsight} title="新增洞察">
                        <Plus size={13} style={{ display: 'inline', marginRight: 3 }} />新增
                      </button>
                      <button className="text-btn" onClick={() => { setEditRContent(reflections); setEditingR(true) }} title="编辑全部">
                        编辑
                      </button>
                      <button className="text-btn" onClick={() => getReflections(viewAgentId).then(r => { setReflections(r.content); setEditRContent(r.content) }).catch(() => {})}>
                        <RefreshCw size={12} style={{ display: 'inline', marginRight: 3 }} />
                      </button>
                    </>
                  ) : (
                    <>
                      <button className="icon-btn-sm success" onClick={saveReflectionsFn} disabled={saving}>
                        <Save size={14} /> {saving ? '...' : '保存'}
                      </button>
                      <button className="icon-btn-sm" onClick={() => { setEditingR(false); setAddingInsight(false); setEditRContent(reflections) }}>
                        取消
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* 编辑模式：textarea */}
              {editingR ? (
                <textarea
                  className="memory-editor"
                  value={editRContent}
                  onChange={e => setEditRContent(e.target.value)}
                  rows={16}
                  autoFocus={addingInsight}
                />
              ) : reflections && reflections.trim() ? (
                /* 非编辑模式：分段显示，每条带删除按钮 */
                <div className="reflections-list">
                  {parseReflectionSections(reflections).map((sec, idx) => (
                    <div key={idx} className="reflection-item-card">
                      <div className="reflection-item-header">
                        <span className="reflection-item-title">{sec.header || `洞察 #${idx + 1}`}</span>
                        <button
                          className="icon-btn-sm danger"
                          onClick={() => deleteReflectionItemFn(idx)}
                          title="删除此洞察"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                      <pre className="reflection-item-body">{sec.body}</pre>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  <Eye size={32} />
                  <p>暂无行为洞察</p>
                  <p className="hint">角色在聊天中会自动积累对互动的反思</p>
                  <p className="hint">你也可以手动添加洞察</p>
                </div>
              )}
            </div>
          )}

          {activeTab === 'hub' && (
            <MemoryDreamHubView
              agentId={viewAgentId}
              onMemoryMutated={loadAll}
            />
          )}
        </div>
      </div>
      {confirmDialog}
      {alertDialog}
    </div>
  )
}

// ===== v4 (2026-05-22): Session 浏览器辅助 =====

/** 将 REFLECTIONS.md 按 `## ` 二级标题拆成独立洞察卡片（修复末条漏显）。 */
function parseReflectionSections(content: string): { header: string; body: string }[] {
  const sections: { header: string; body: string }[] = []
  let currentLines: string[] = []
  let currentHeader = ''
  for (const line of content.split('\n')) {
    if (line.startsWith('## ')) {
      if (currentLines.length > 0 && currentLines.join('\n').trim()) {
        sections.push({ header: currentHeader, body: currentLines.join('\n').trim() })
      }
      currentHeader = line.slice(3).trim()
      currentLines = [line]
    } else {
      currentLines.push(line)
    }
  }
  if (currentLines.length > 0 && currentLines.join('\n').trim()) {
    sections.push({ header: currentHeader, body: currentLines.join('\n').trim() })
  }
  return sections
}

/** 格式化 ISO 时间戳为短形式：今天 → HH:mm；本年 → MM-DD HH:mm；否则 → YYYY-MM-DD。 */
function formatTimeStamp(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const sameYear = d.getFullYear() === now.getFullYear()
  const pad = (n: number) => String(n).padStart(2, '0')
  if (sameDay) return `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (sameYear) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 从 Message 抽出可读文本：优先用 segments 里的 text/thinking 段拼接，
 *  没有 segments 时退回 content 字段（兼容老纯文本 user 消息）。
 *  跳过 tool_call / tool_result / system_notice（浏览器不展开工具调用细节）。 */
function extractReadableText(message: Message): string {
  const segs = message.segments
  if (Array.isArray(segs) && segs.length > 0) {
    const parts: string[] = []
    for (const seg of segs) {
      if (seg.type === 'text' && typeof seg.content === 'string' && seg.content.trim()) {
        parts.push(seg.content.trim())
      } else if (seg.type === 'thinking' && typeof seg.content === 'string' && seg.content.trim()) {
        parts.push(`💭 ${seg.content.trim()}`)
      } else if (seg.type === 'tool_call') {
        const name = seg.tool_name || seg.name || '?'
        parts.push(`🔧 调用 ${name}`)
      }
    }
    if (parts.length > 0) return parts.join('\n\n')
  }
  return typeof message.content === 'string' ? message.content : ''
}

function getMessageAgentId(message: Message): string | undefined {
  const segs = message.segments
  if (Array.isArray(segs)) {
    for (const seg of segs) {
      if (seg.agent_id) return seg.agent_id
    }
  }
  return undefined
}

interface SessionTranscriptRowProps {
  message: Message
  agents?: Agent[]
}

function SessionTranscriptRow({ message, agents }: SessionTranscriptRowProps) {
  const role = message.role
  const text = extractReadableText(message)
  const agentId = role === 'assistant' ? getMessageAgentId(message) : undefined
  const agentName = role === 'user'
    ? '我'
    : (agents?.find(a => a.id === agentId)?.name || '助手')
  const ts = formatTimeStamp(message.timestamp)
  const isUser = role === 'user'
  return (
    <div className={`session-transcript-row ${isUser ? 'is-user' : 'is-assistant'}`}>
      <div className="session-transcript-meta">
        <span className="session-transcript-author">{agentName}</span>
        {ts && <span className="session-transcript-time">{ts}</span>}
      </div>
      <pre className="session-transcript-text">{text || '（空消息）'}</pre>
    </div>
  )
}
