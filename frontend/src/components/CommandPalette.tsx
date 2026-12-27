import './CommandPalette.css'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  BarChart3,
  BookOpen,
  Clock,
  FileArchive,
  MessageSquare,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Sparkles,
  Sun,
  User,
  UsersRound,
} from 'lucide-react'
import {
  listSessions,
  searchSessions,
  type Agent,
  type Session,
  type SessionSearchHit,
} from '../api/chat'
import type { PrimaryView } from './PrimaryRail'
import type { SettingsTab } from './settings/SettingsView'
import type { Theme } from '../theme'

interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  agents: Agent[]
  currentAgentId: string | null
  theme: Theme
  sidebarOpen: boolean
  onSelectSession: (session: Session) => void
  onOpenCollab: (sessionId: string, metadata: Record<string, unknown>, title?: string) => void
  onSelectAgent: (agentId: string) => void
  onNewChatForCurrentAgent: () => void
  onChangePrimaryView: (view: PrimaryView) => void
  onOpenSettingsTab: (tab: SettingsTab) => void
  onToggleTheme: () => void
  onToggleSidebar: () => void
  onOpenMemory: () => void
  onOpenToolStats: () => void
  onOpenCron: () => void
  onOpenWorkshopCreate: () => void
  onOpenExportImport: () => void
  onOpenChatToCouncil: () => void
}

interface PaletteEntry {
  id: string
  group: 'messages' | 'sessions' | 'actions' | 'agents' | 'settings'
  title: string
  subtitle?: string
  snippet?: string
  badge?: string
  isCollab?: boolean
  shortcut?: string
  keywords: string
  icon: ReactNode
  onExecute: () => void
}

const SETTINGS_ENTRIES: Array<{ id: SettingsTab; label: string; keywords: string }> = [
  { id: 'providers', label: '模型服务', keywords: 'providers model api key openai anthropic claude gemini deepseek 模型 服务商' },
  { id: 'compute_accounts', label: '算力账号', keywords: 'compute accounts antigravity codex grok qoder trae workbuddy devin 算力 账号' },
  { id: 'gateway', label: '模型共享', keywords: 'gateway proxy llm 网关 共享 cursor' },
  { id: 'permissions', label: '权限守卫', keywords: 'permissions guardian redzone security 权限 守卫 安全 红区' },
  { id: 'tools', label: '工具清单', keywords: 'tools inventory whitelist 工具 白名单' },
  { id: 'observability', label: '运行观测', keywords: 'observability token usage daily stats insights cache 运行 观测 用量 统计 缓存 洞察' },
  { id: 'skills', label: '技能管理', keywords: 'skills pack plugin 技能 插件' },
  { id: 'mcp', label: 'MCP 服务', keywords: 'mcp model context protocol 外部工具' },
  { id: 'acp', label: 'ACP 外部代理', keywords: 'acp claude code codex gemini cli opencode cursor 外部代理' },
  { id: 'channels', label: '外部频道', keywords: 'channels im dingtalk feishu telegram wechat 频道 消息' },
  { id: 'remote', label: '远程访问', keywords: 'remote tailscale pwa token 远程 访问 手机' },
  { id: 'computer_use', label: '电脑控制', keywords: 'computer use gui screenshot click 电脑 控制 截屏' },
  { id: 'aux', label: '辅助功能', keywords: 'aux translate voice tts stt search tavily 翻译 语音 搜索 辅助' },
  { id: 'embedding', label: '长期记忆向量', keywords: 'embedding vector memory rag 向量 长期记忆 嵌入' },
  { id: 'lry', label: '工作区配置', keywords: 'lry workspace rules workflows memory 工作区 规则' },
  { id: 'updates', label: '版本与更新', keywords: 'updates version release changelog 更新 版本' },
]

const GROUP_LABELS: Record<PaletteEntry['group'], string> = {
  messages: '历史对话正文命中',
  sessions: '近期会话与议事厅',
  actions: '快捷操作',
  agents: '角色伙伴',
  settings: '设置直达',
}

function renderHighlightedText(text: string, query: string): ReactNode {
  const q = query.trim()
  if (!q || !text) return text
  const tokens = Array.from(
    new Set(
      q
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  )
  if (tokens.length === 0) return text
  const escaped = tokens
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const re = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts = text.split(re)
  if (parts.length <= 1) return text
  return parts.map((part, idx) =>
    idx % 2 === 1 ? (
      <mark key={idx} className="cmdk-mark">
        {part}
      </mark>
    ) : (
      <span key={idx}>{part}</span>
    ),
  )
}

function matchesQuery(target: string, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const hay = target.toLowerCase()
  return q.split(/\s+/).every((tok) => hay.includes(tok))
}

export default function CommandPalette({
  open,
  onClose,
  agents,
  currentAgentId,
  theme,
  sidebarOpen,
  onSelectSession,
  onOpenCollab,
  onSelectAgent,
  onNewChatForCurrentAgent,
  onChangePrimaryView,
  onOpenSettingsTab,
  onToggleTheme,
  onToggleSidebar,
  onOpenMemory,
  onOpenToolStats,
  onOpenCron,
  onOpenWorkshopCreate,
  onOpenExportImport,
  onOpenChatToCouncil,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const [recentSessions, setRecentSessions] = useState<Session[]>([])
  const [searchHits, setSearchHits] = useState<SessionSearchHit[]>([])
  const [searching, setSearching] = useState(false)

  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const executedRef = useRef(false)

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const a of agents) map.set(a.id, a.name)
    return map
  }, [agents])

  const currentAgentName = (currentAgentId && agentNameById.get(currentAgentId)) || '当前角色'

  // 打开时记录原焦点、重置输入、拉取最新会话列表；关闭时若未导航则恢复原焦点
  useEffect(() => {
    if (!open) return
    executedRef.current = false
    prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuery('')
    setActiveIdx(0)
    setSearchHits([])
    setSearching(false)

    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus()
    })

    let cancelled = false
    listSessions()
      .then((res) => {
        if (!cancelled) setRecentSessions(res.sessions || [])
      })
      .catch(() => {})

    return () => {
      cancelAnimationFrame(raf)
      cancelled = true
      if (!executedRef.current && prevFocusRef.current?.isConnected) {
        prevFocusRef.current.focus()
      }
    }
  }, [open])

  // 跨会话 FTS5 全文搜索（180ms 防抖 + AbortController 防乱序）
  useEffect(() => {
    if (!open) return
    const q = query.trim()
    if (!q) {
      setSearchHits([])
      setSearching(false)
      return
    }

    const controller = new AbortController()
    setSearching(true)
    const timer = window.setTimeout(() => {
      searchSessions(q, { limit: 12, signal: controller.signal })
        .then((resp) => {
          if (!controller.signal.aborted) {
            setSearchHits(resp.results || [])
            setSearching(false)
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setSearching(false)
          }
        })
    }, 180)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, query])

  const runAndClose = (fn: () => void) => {
    executedRef.current = true
    onClose()
    fn()
  }

  const openSessionHit = (session: {
    id: string
    title: string
    agent_id?: string
    updatedAt?: string
    metadata?: Record<string, unknown>
  }) => {
    const meta = session.metadata || {}
    const collabType = meta.collab_type
    if (collabType === 'scene' || collabType === 'quick') {
      runAndClose(() => onOpenCollab(session.id, meta, session.title))
      return
    }
    const existing = recentSessions.find((s) => s.id === session.id)
    const target: Session = existing || {
      id: session.id,
      title: session.title,
      agent_id: session.agent_id || 'default',
      messageCount: 0,
      messages: [],
      createdAt: session.updatedAt || '',
      updatedAt: session.updatedAt || '',
      metadata: meta,
    }
    runAndClose(() => {
      onChangePrimaryView('companions')
      onSelectSession(target)
    })
  }

  const entries = useMemo<PaletteEntry[]>(() => {
    const q = query.trim()
    const list: PaletteEntry[] = []
    const seenSessionIds = new Set<string>()

    // 1. 后端 FTS5 全文检索结果（正文或标题命中）
    if (q) {
      for (const hit of searchHits) {
        seenSessionIds.add(hit.session_id)
        const isCollab = hit.collab_type === 'scene' || hit.collab_type === 'quick'
        const agentLabel = isCollab ? '议事厅' : (agentNameById.get(hit.agent_id) || hit.agent_id)
        const firstSnippet = hit.snippets[0]?.content
        list.push({
          id: `hit:${hit.session_id}`,
          group: firstSnippet ? 'messages' : 'sessions',
          title: hit.title || '未命名会话',
          snippet: firstSnippet,
          badge: agentLabel,
          isCollab,
          keywords: `${hit.title} ${agentLabel}`,
          icon: isCollab ? <UsersRound size={14} /> : <MessageSquare size={14} />,
          onExecute: () =>
            openSessionHit({
              id: hit.session_id,
              title: hit.title,
              agent_id: hit.agent_id,
              updatedAt: hit.updated_at,
              metadata: hit.metadata,
            }),
        })
      }
    }

    // 2. 本地近期会话（空查询展示最近 6 条；有查询时即时补标题命中，与 FTS5 去重）
    const localSessions = q
      ? recentSessions
          .filter((s) => !seenSessionIds.has(s.id))
          .filter((s) => matchesQuery(`${s.title} ${agentNameById.get(s.agent_id || '') || ''}`, q))
          .slice(0, 6)
      : recentSessions.slice(0, 6)

    for (const s of localSessions) {
      const meta = (s.metadata || {}) as Record<string, unknown>
      const isCollab = meta.collab_type === 'scene' || meta.collab_type === 'quick'
      const agentLabel = isCollab ? '议事厅' : (agentNameById.get(s.agent_id || '') || s.agent_id || '默认')
      list.push({
        id: `sess:${s.id}`,
        group: 'sessions',
        title: s.title || '未命名会话',
        badge: agentLabel,
        isCollab,
        keywords: `${s.title} ${agentLabel}`,
        icon: isCollab ? <UsersRound size={14} /> : <MessageSquare size={14} />,
        onExecute: () => openSessionHit(s),
      })
    }

    // 3. 快捷操作
    const actionItems: PaletteEntry[] = [
      {
        id: 'act:new-chat',
        group: 'actions',
        title: `新建对话（${currentAgentName}）`,
        subtitle: '在当前伙伴下开启空白对话',
        keywords: `new chat 新建 对话 会话 ${currentAgentName}`,
        icon: <Plus size={14} />,
        onExecute: () => runAndClose(onNewChatForCurrentAgent),
      },
      {
        id: 'act:council',
        group: 'actions',
        title: '带当前对话拉上会评审',
        subtitle: '将当前单聊上下文与工作区升格到议事厅',
        keywords: 'council roundtable escalate 议事厅 评审 协作 升格',
        icon: <UsersRound size={14} />,
        onExecute: () => runAndClose(onOpenChatToCouncil),
      },
      {
        id: 'act:view-companions',
        group: 'actions',
        title: '切换到伙伴单聊',
        shortcut: 'Ctrl+1',
        keywords: 'companions chat 伙伴 单聊 聊天',
        icon: <MessageSquare size={14} />,
        onExecute: () => runAndClose(() => onChangePrimaryView('companions')),
      },
      {
        id: 'act:view-roundtable',
        group: 'actions',
        title: '切换到议事厅',
        shortcut: 'Ctrl+2',
        keywords: 'roundtable collab 议事厅 协作 群聊',
        icon: <UsersRound size={14} />,
        onExecute: () => runAndClose(() => onChangePrimaryView('roundtable')),
      },
      {
        id: 'act:memory',
        group: 'actions',
        title: '打开记忆浏览器',
        keywords: 'memory diary dream 记忆 浏览器 日记 反思',
        icon: <BookOpen size={14} />,
        onExecute: () => runAndClose(onOpenMemory),
      },
      {
        id: 'act:theme',
        group: 'actions',
        title: theme === 'dark' ? '切换为亮色主题' : '切换为暗色主题',
        keywords: 'theme dark light mode 主题 亮色 暗色 夜间',
        icon: theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />,
        onExecute: () => runAndClose(onToggleTheme),
      },
      {
        id: 'act:sidebar',
        group: 'actions',
        title: sidebarOpen ? '收起左侧边栏' : '展开左侧边栏',
        keywords: 'sidebar toggle 侧边栏 收起 展开 沉浸',
        icon: <PanelLeft size={14} />,
        onExecute: () => runAndClose(onToggleSidebar),
      },
      {
        id: 'act:workshop-create',
        group: 'actions',
        title: '创建新角色（人设工坊）',
        keywords: 'create agent workshop 新建 角色 工坊',
        icon: <Sparkles size={14} />,
        onExecute: () => runAndClose(onOpenWorkshopCreate),
      },
      {
        id: 'act:tool-stats',
        group: 'actions',
        title: '打开运行观测（Token 用量 · 工具统计）',
        keywords: 'tool stats analytics observability token usage daily 运行 观测 工具 统计 用量 缓存 洞察',
        icon: <BarChart3 size={14} />,
        onExecute: () => runAndClose(onOpenToolStats),
      },
      {
        id: 'act:cron',
        group: 'actions',
        title: '打开定时任务',
        keywords: 'cron schedule 定时 任务',
        icon: <Clock size={14} />,
        onExecute: () => runAndClose(onOpenCron),
      },
      {
        id: 'act:export',
        group: 'actions',
        title: '数据导入 / 导出',
        keywords: 'export import backup zip 导出 导入 备份',
        icon: <FileArchive size={14} />,
        onExecute: () => runAndClose(onOpenExportImport),
      },
    ]

    for (const act of actionItems) {
      if (matchesQuery(`${act.title} ${act.subtitle || ''} ${act.keywords}`, q)) {
        list.push(act)
      }
    }

    // 4. 角色伙伴
    const matchedAgents = agents
      .filter((a) => matchesQuery(`${a.name} ${a.description || ''} ${a.id}`, q))
      .slice(0, q ? 8 : 4)
    for (const a of matchedAgents) {
      list.push({
        id: `agent:${a.id}`,
        group: 'agents',
        title: a.name,
        subtitle: a.description || undefined,
        badge: a.runtime?.type === 'acp' ? 'ACP' : undefined,
        keywords: `${a.name} ${a.description || ''}`,
        icon: <User size={14} />,
        onExecute: () =>
          runAndClose(() => {
            onChangePrimaryView('companions')
            onSelectAgent(a.id)
          }),
      })
    }

    // 5. 设置页直达
    const matchedSettings = SETTINGS_ENTRIES.filter((s) =>
      matchesQuery(`${s.label} ${s.keywords}`, q),
    ).slice(0, q ? 10 : 4)
    for (const s of matchedSettings) {
      list.push({
        id: `set:${s.id}`,
        group: 'settings',
        title: `设置 · ${s.label}`,
        shortcut: s.id === 'providers' ? 'Ctrl+,' : undefined,
        keywords: s.keywords,
        icon: <Settings size={14} />,
        onExecute: () => runAndClose(() => onOpenSettingsTab(s.id)),
      })
    }

    return list
  }, [
    agents,
    agentNameById,
    currentAgentName,
    query,
    recentSessions,
    searchHits,
    sidebarOpen,
    theme,
  ])

  useEffect(() => {
    setActiveIdx(0)
  }, [query, searchHits.length])

  useEffect(() => {
    if (!open) return
    const clamped = Math.min(activeIdx, Math.max(0, entries.length - 1))
    if (clamped !== activeIdx) setActiveIdx(clamped)
  }, [activeIdx, entries.length, open])

  useEffect(() => {
    if (!open) return
    const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-cmdk-idx="${activeIdx}"]`)
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [activeIdx, open])

  if (!open) return null

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (entries.length > 0) setActiveIdx((i) => (i + 1) % entries.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (entries.length > 0) setActiveIdx((i) => (i - 1 + entries.length) % entries.length)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const target = entries[activeIdx]
      if (target) target.onExecute()
    }
  }

  // 按首次出现的 group 顺序分段渲染，同时保留全局平坦索引以支持键盘上下导航
  const renderedGroups: Array<{ group: PaletteEntry['group']; items: Array<{ entry: PaletteEntry; flatIdx: number }> }> = []
  const groupBucketMap = new Map<PaletteEntry['group'], Array<{ entry: PaletteEntry; flatIdx: number }>>()
  entries.forEach((entry, flatIdx) => {
    let bucket = groupBucketMap.get(entry.group)
    if (!bucket) {
      bucket = []
      groupBucketMap.set(entry.group, bucket)
      renderedGroups.push({ group: entry.group, items: bucket })
    }
    bucket.push({ entry, flatIdx })
  })

  return (
    <div
      className="cmdk-overlay"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="cmdk-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="全局命令与跨会话搜索"
        onKeyDown={handleKeyDown}
      >
        <div className="cmdk-header">
          <Search size={17} className="cmdk-search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="cmdk-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索历史对话正文、会话、角色、设置或快捷操作…"
            aria-label="搜索命令与历史对话"
            autoComplete="off"
            spellCheck={false}
          />
          {searching && <span className="cmdk-searching-pill">检索中…</span>}
          <button
            type="button"
            className="cmdk-esc-chip"
            onClick={onClose}
            aria-label="关闭命令面板"
          >
            Esc
          </button>
        </div>

        <div className="cmdk-list" ref={listRef} role="listbox">
          {entries.length === 0 ? (
            <div className="cmdk-empty">
              {searching ? '正在跨会话检索历史消息…' : `未找到与「${query.trim()}」匹配的会话或命令`}
            </div>
          ) : (
            renderedGroups.map(({ group, items }) => (
              <div key={group} className="cmdk-group">
                <div className="cmdk-group-label">
                  <span>{GROUP_LABELS[group]}</span>
                </div>
                {items.map(({ entry, flatIdx }) => {
                  const isActive = flatIdx === activeIdx
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-cmdk-idx={flatIdx}
                      className={`cmdk-item${isActive ? ' is-active' : ''}`}
                      onMouseMove={() => {
                        if (activeIdx !== flatIdx) setActiveIdx(flatIdx)
                      }}
                      onClick={() => entry.onExecute()}
                    >
                      <span className="cmdk-item-icon" aria-hidden="true">
                        {entry.icon}
                      </span>
                      <span className="cmdk-item-main">
                        <span className="cmdk-item-title-row">
                          <span className="cmdk-item-title">
                            {renderHighlightedText(entry.title, query)}
                          </span>
                          {entry.badge && (
                            <span className={`cmdk-item-badge${entry.isCollab ? ' is-collab' : ''}`}>
                              {entry.badge}
                            </span>
                          )}
                        </span>
                        {entry.snippet ? (
                          <span className="cmdk-item-snippet">
                            {renderHighlightedText(entry.snippet, query)}
                          </span>
                        ) : entry.subtitle ? (
                          <span className="cmdk-item-sub">{entry.subtitle}</span>
                        ) : null}
                      </span>
                      {entry.shortcut && (
                        <span className="cmdk-item-right">
                          <span className="cmdk-shortcut">{entry.shortcut}</span>
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="cmdk-footer">
          <span className="cmdk-footer-hints">
            <span className="cmdk-footer-hint">
              <kbd>↑</kbd>
              <kbd>↓</kbd> 选择
            </span>
            <span className="cmdk-footer-hint">
              <kbd>↵</kbd> 打开
            </span>
            <span className="cmdk-footer-hint">
              <kbd>Esc</kbd> 关闭
            </span>
          </span>
          <span>Ctrl+K 全局呼出</span>
        </div>
      </div>
    </div>
  )
}
