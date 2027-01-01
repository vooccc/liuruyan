import { memo, useState, useEffect, useMemo, useRef } from 'react'
import {
  Plus, MessageSquare, Trash2, Edit3,
  Search, MoreHorizontal, X, Check, Copy,
  ChevronDown, ChevronRight, Smile, Upload, FolderOpen, Users, FileArchive, SlidersHorizontal,
} from 'lucide-react'
import { deleteAcpRole } from '../api/acp'
import { Session, listSessions, searchSessions, type SessionSearchHit, deleteSession, updateSessionTitle, Agent, Template, deleteAgent as apiDeleteAgent, updateAgent as apiUpdateAgent, updateAgentBackend, fetchTemplates, createSession, applyTemplateAvatarBackend, getSession, INITIAL_SESSION_PAGE_SIZE } from '../api/chat'
import { API_BASE, appendAuthToken, waitForBackend } from '../api/base'
import { useConfirmDialog, useAlertDialog } from './ConfirmDialog'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import { useResizableWidth, ResizeHandle } from './useResizableWidth'
import { useAppStore } from '../stores/useAppStore'
import { formatSessionFullTime, formatSessionRelativeTime } from '../utils/relativeTime'
import { scheduleSessionPrefetch, cancelSessionPrefetch, prewarmTopSessions } from '../lib/sessionPrefetch'
import { copySessionPath, openSessionPathInExplorer, type SessionPathCopyMode } from '../lib/sessionPathActions'
import { deleteSessionSnapshot } from '../services/sessionSnapshotCache'
import { useI18n } from '../i18n'
import ChatOverlayScrollbar from './ChatOverlayScrollbar'

interface SidebarProps {
  currentSession: Session | null
  currentAgentId: string | null
  activeCollabSessionId?: string
  /** 智能体列表（来自 App.tsx 单一来源，2026-05-24 状态提升）。
   *
   * 历史：Sidebar 曾自己 useState<Agent[]> + 10s 轮询 + 内部所有 setAgents 都只改自己；
   * App.tsx 又有一份独立 agents state 给 Chat/Welcome/RoundtableList 用。
   * 用户从 Sidebar 入口换头像 / 新建 / 删除时，App.tsx 那份永远拿不到，
   * 导致 Chat 漂浮头像 / 关系面板 / 议事厅卡片显示 stale mtime 与错位 agent。
   * 现在统一 source of truth 在 App.tsx，Sidebar 通过 onAgentsChange 把变更推上去。 */
  agents: Agent[]
  /** 启动期由 App.tsx 预拉的会话列表，避免 Sidebar 挂载首帧重复打一次 GET /sessions */
  initialSessions?: Session[]
  /** 同步 agents 变更给上层（接受新值或 prev=>next updater，签名与 React setState 一致）。 */
  onAgentsChange: React.Dispatch<React.SetStateAction<Agent[]>>
  onSelectSession: (session: Session | null) => void
  onSelectAgent: (agentId: string) => void
  runningSessionIds?: Set<string>
  /** 打开角色工坊 */
  onOpenWorkshop?: (mode: 'create' | 'edit', agentId?: string) => void
  /** 打开协作会话（CollabChat） */
  onOpenCollab?: (sessionId: string, metadata: Record<string, unknown>, title?: string) => void
  /** 打开数据导入导出弹窗 */
  onOpenExportImport?: () => void
}

/** 会话列表折叠阈值 */
const MAX_VISIBLE_SESSIONS = 5

function Sidebar({
  currentSession, currentAgentId, activeCollabSessionId,
  agents, initialSessions, onAgentsChange,
  onSelectSession, onSelectAgent,
  runningSessionIds, onOpenWorkshop, onOpenCollab,
  onOpenExportImport,
}: SidebarProps) {
  const { locale, t } = useI18n()
  // agents 走 props（state 提升到 App.tsx，见 SidebarProps 注释）
  const setAgents = onAgentsChange
  const [sessions, setSessions] = useState<Session[]>(() => initialSessions ?? [])
  const sessionsRef = useRef<Session[]>(sessions)
  sessionsRef.current = sessions
  const [searchQuery, setSearchQuery] = useState('')
  const [searchHits, setSearchHits] = useState<SessionSearchHit[]>([])
  const [searchingHits, setSearchingHits] = useState(false)
  const [expandedAgents, setExpandedAgents] = useState<Set<string>>(new Set())
  const [showAllSessions, setShowAllSessions] = useState<Set<string>>(new Set())
  const [templates, setTemplates] = useState<Template[]>([])
  const [templateLoading, setTemplateLoading] = useState(false)
  const [templateError, setTemplateError] = useState('')
  // 编辑 Agent 状态
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  const [editAgentName, setEditAgentName] = useState('')
  const [editAgentDesc, setEditAgentDesc] = useState('')
  // 会话编辑
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editSessionTitle, setEditSessionTitle] = useState('')
  // 下拉菜单状态
  const [openMenuAgentId, setOpenMenuAgentId] = useState<string | null>(null)
  const [menuBtnRect, setMenuBtnRect] = useState<DOMRect | null>(null) // 点击⋯时记录按钮位置
  // 会话右键菜单与路径复制反馈
  const [sessionContextMenu, setSessionContextMenu] = useState<{
    session: Session
    left: number
    top: number
  } | null>(null)
  const [sessionCopyToast, setSessionCopyToast] = useState<string | null>(null)
  // 头像选择器
  const [showAvatarPicker, setShowAvatarPicker] = useState<string | null>(null) // agentId
  const [pickerPos, setPickerPos] = useState<{ top: number; left: number; bottomUp?: boolean } | null>(null)
  // 每分钟轻触发一次相对时间刷新（刚刚 → 1分钟）
  const [nowTick, setNowTick] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const menuRef = useRef<HTMLDivElement>(null)
  const sessionMenuRef = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLDivElement>(null)
  const copyToastTimerRef = useRef<number | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const sidebarRef = useRef<HTMLDivElement>(null)
  const sessionListWrapperRef = useRef<HTMLDivElement | null>(null)
  const sessionListContainerRef = useRef<HTMLDivElement | null>(null)
  const activeSessionIdRef = useRef<string | null>(currentSession?.id ?? null)
  activeSessionIdRef.current = currentSession?.id ?? null
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog()
  const { alert: alertAction, dialog: alertDialog } = useAlertDialog()

  // 主聊天左侧栏宽度（展开态可拖拽调整，折叠态走 .sidebar-collapsed 定宽）
  const { width: chatSidebarWidth, handleProps: chatSidebarResizeProps } = useResizableWidth({
    storageKey: 'lr:chat-sidebar-width',
    defaultWidth: 280,
    min: 220,
    max: 480,
  })

  useEffect(() => {
    // 若 App.tsx 启动期已传入 initialSessions，首帧跳过重复 GET /sessions；
    // templates 仅在打开头像选择器时才需要，延迟到主线程空闲再拉取。
    let cancelled = false
    const hasPrefetchedSessions = initialSessions !== undefined
    let idleTimer: number | undefined
    ;(async () => {
      await waitForBackend()
      if (cancelled) return
      if (!hasPrefetchedSessions) {
        loadSessions()
      }
      idleTimer = window.setTimeout(() => {
        if (!cancelled) void loadTemplates()
      }, 600)
    })()
    return () => {
      cancelled = true
      if (idleTimer !== undefined) window.clearTimeout(idleTimer)
    }
  }, [])

  // 会话列表就绪后在空闲期静默预热最顶部的 3 个常用会话（与当前会话去重）
  useEffect(() => {
    if (sessions.length > 0) {
      prewarmTopSessions(sessions, currentSession?.id)
    }
  }, [sessions, currentSession?.id])

  // 监听后台标题自动生成 SSE 推送的 window 事件，实时刷新侧栏标题
  useEffect(() => {
    const handleTitleUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ session_id: string; title: string }>).detail
      if (!detail?.session_id || !detail?.title) return
      setSessions((prev) =>
        prev.map((s) => (s.id === detail.session_id ? { ...s, title: detail.title } : s)),
      )
    }
    window.addEventListener('session_title_updated', handleTitleUpdated)
    return () => window.removeEventListener('session_title_updated', handleTitleUpdated)
  }, [])

  // 只展开"新出现"的 agent（首次填充 / 新建角色），不覆盖用户已收起的旧 agent。
  //
  // 历史踩坑（2026-05-24）：上个版本写成无差别 add 全部 agent id，导致 props.agents 引用一变
  // （比如轮询 / Workshop 回调拉新 list）就把用户手动收起的会话列表又强制展开。
  // 修复方案：用 ref 记录见过的 id，每次 diff 出"新增"才 add，已存在的保留 prev。
  const seenAgentIdsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const newOnes = agents.filter(a => !seenAgentIdsRef.current.has(a.id))
    if (newOnes.length > 0) {
      setExpandedAgents(prev => {
        const next = new Set(prev)
        for (const a of newOnes) next.add(a.id)
        return next
      })
    }
    for (const a of agents) seenAgentIdsRef.current.add(a.id)
  }, [agents])

  // 当 currentSession 变化时：仅当该会话尚不在本地列表（新建会话）才刷新 /sessions，
  // 避免每次切已有会话都额外打一轮全量 list_sessions 请求。
  useEffect(() => {
    if (currentSession?.id && !sessionsRef.current.some((s) => s.id === currentSession.id)) {
      loadSessions()
    }
  }, [currentSession?.id])

  // 点击外部或按 Escape 关闭菜单/选择器
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpenMenuAgentId(null)
      }
      if (sessionMenuRef.current && !sessionMenuRef.current.contains(e.target as Node)) {
        setSessionContextMenu(null)
      }
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setShowAvatarPicker(null)
        setPickerPos(null)
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setOpenMenuAgentId(null)
        setSessionContextMenu(null)
        setShowAvatarPicker(null)
        setPickerPos(null)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (copyToastTimerRef.current !== null) window.clearTimeout(copyToastTimerRef.current)
    }
  }, [])

  async function loadSessions() {
    try {
      const response = await listSessions()
      setSessions(response.sessions)
    } catch {}
  }

  function handleSessionSelect(session: Session) {
    const collabType = session.metadata?.collab_type as string | undefined
    const isCollab = collabType === 'scene'

    if (isCollab && onOpenCollab) {
      onOpenCollab(session.id, session.metadata || {})
      return
    }

    // 0ms 乐观秒切：立刻把目标会话推给上层渲染，避免被 GET /sessions/{id} 阻塞切换动作。
    activeSessionIdRef.current = session.id
    onSelectSession(session)

    const cachedSession = useAppStore.getState().sessions[session.id]
    const hasFreshCache = Boolean(
      cachedSession?.chatMessages?.length
      && !cachedSession.chatMessages.some((m) => m.isStreaming)
      && cachedSession.messageMeta?.updatedAt === session.updatedAt
      && cachedSession.messageMeta?.messageCount === session.messageCount,
    )
    if (hasFreshCache) {
      return
    }

    // 后台静默拉取尾部页详情（与 useChatSessionLoader / hover 预取共享 inFlightGetSession 请求，不重复打后端）。
    void getSession(session.id, { limit: INITIAL_SESSION_PAGE_SIZE })
      .then((liveSession) => {
        setSessions((prev) => prev.map((item) => (
          item.id === session.id
            ? {
                ...item,
                updatedAt: liveSession.updatedAt,
                messageCount: liveSession.messageCount,
                historyRevision: liveSession.historyRevision,
                nextMessageSeq: liveSession.nextMessageSeq,
                title: liveSession.title,
                agent_id: liveSession.agent_id,
                metadata: liveSession.metadata,
              }
            : item
        )))
      })
      .catch(async (error) => {
        console.warn('[Sidebar] failed to open session:', session.id, error)
        setSessions((prev) => prev.filter((item) => item.id !== session.id))
        if (activeSessionIdRef.current === session.id) {
          onSelectSession(null)
        }
        await alertAction(t('sidebar.alert.sessionInvalid'))
        void loadSessions()
      })
  }

  async function loadTemplates() {
    setTemplateLoading(true)
    setTemplateError('')
    try {
      const data = await fetchTemplates()
      setTemplates(data)
    } catch {
      setTemplates([])
      setTemplateError(t('sidebar.avatar.loadFailed'))
    } finally {
      setTemplateLoading(false)
    }
  }

  const filteredAgents = useMemo(() => {
    // 先按 ID 去重（防止重复 key 警告）
    const uniqueMap = new Map<string, typeof agents[0]>()
    for (const a of agents) {
      if (!uniqueMap.has(a.id)) uniqueMap.set(a.id, a)
    }
    const uniqueAgents = Array.from(uniqueMap.values())

    if (!searchQuery.trim()) return uniqueAgents
    const q = searchQuery.toLowerCase()
    return uniqueAgents.filter(a =>
      a.name.toLowerCase().includes(q) ||
      a.description.toLowerCase().includes(q)
    )
  }, [agents, searchQuery])

  // 侧栏搜索联动跨会话 FTS5 全文检索（200ms 防抖 + AbortController，空串零开销）
  useEffect(() => {
    const q = searchQuery.trim()
    if (!q) {
      setSearchHits([])
      setSearchingHits(false)
      return
    }
    const controller = new AbortController()
    setSearchingHits(true)
    const timer = window.setTimeout(() => {
      searchSessions(q, { limit: 8, signal: controller.signal })
        .then((resp) => {
          if (!controller.signal.aborted) {
            setSearchHits(resp.results || [])
            setSearchingHits(false)
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setSearchingHits(false)
        })
    }, 200)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [searchQuery])

  const localTitleMatchSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return []
    const seen = new Set(searchHits.map((h) => h.session_id))
    return sessions
      .filter((s) => !seen.has(s.id) && (s.title || '').toLowerCase().includes(q))
      .slice(0, 6)
  }, [searchHits, searchQuery, sessions])

  const agentNameLookup = useMemo(() => {
    const m = new Map<string, string>()
    for (const a of agents) m.set(a.id, a.name)
    return m
  }, [agents])

  const handleOpenSearchHit = (hit: SessionSearchHit) => {
    setSearchQuery('')
    const meta = (hit.metadata || {}) as Record<string, unknown>
    if ((hit.collab_type === 'scene' || hit.collab_type === 'quick') && onOpenCollab) {
      onOpenCollab(hit.session_id, meta, hit.title)
      return
    }
    const existing = sessions.find((s) => s.id === hit.session_id)
    onSelectSession(existing || {
      id: hit.session_id,
      title: hit.title,
      agent_id: hit.agent_id || 'default',
      messageCount: 0,
      messages: [],
      createdAt: hit.updated_at || '',
      updatedAt: hit.updated_at || '',
      metadata: meta,
    })
  }

  function isAcpSession(s: Session): boolean {
    // 外部编辑器通过 ACP server 模式接入建立的会话——
    // 用 metadata.source === 'acp' 区分，由 backend/acp/server/agent.py:new_session 打标。
    return (s.metadata as Record<string, unknown> | undefined)?.['source'] === 'acp'
  }

  /** 是否为协作场景会话——session.metadata.collab_type === 'scene' */
  function isCollabSceneSession(s: Session): boolean {
    return (s.metadata as Record<string, unknown> | undefined)?.['collab_type'] === 'scene'
  }

  function getAgentSessions(agentId: string): Session[] {
    // 单聊视图只列 1:1 会话；过滤历史外部 ACP server 遗留会话与议事厅 scene 协作会话。
    let filtered: Session[]

    if (agentId === 'default') {
      filtered = sessions.filter(s => s.agent_id === 'default' && !isAcpSession(s) && !isCollabSceneSession(s))
    } else {
      filtered = sessions.filter(s => s.agent_id === agentId && !isAcpSession(s) && !isCollabSceneSession(s))
    }

    return filtered.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
  }

  /** 点击展开按钮 → 切换展开/收起 */
  function handleExpandClick(agentId: string, e: React.MouseEvent) {
    e.stopPropagation()
    toggleExpand(agentId)
  }

  function toggleExpand(agentId: string) {
    setExpandedAgents(prev => {
      const next = new Set(prev)
      if (next.has(agentId)) next.delete(agentId)
      else next.add(agentId)
      return next
    })
  }

  /** 点击智能体行 → 切换到该智能体主界面并自动展开会话列表 */
  function handleAgentSelect(agent: Agent) {
    setExpandedAgents(prev => {
      if (prev.has(agent.id)) return prev
      const next = new Set(prev)
      next.add(agent.id)
      return next
    })
    onSelectAgent(agent.id)
  }

  /* ====== Agent 拖拽排序 ======
   * HTML5 原生拖拽：整行可拖，从按钮/输入控件上按下的不算。
   * 悬停时按鼠标相对行中点的位置算 before/after 插入线，drop 后按全量列表
   * 重排并归一化 order = index，只对 order 真正变化的 agent 发 PUT 持久化
   * （后端 list_agents 已按 order 排序，App.tsx 的 agents 数组顺序即后端返回顺序）。 */
  const [dragAgentId, setDragAgentId] = useState<string | null>(null)
  const [dropHint, setDropHint] = useState<{ agentId: string; position: 'before' | 'after' } | null>(null)
  // ref 镜像：dragstart 的 setState 异步生效，dragover/drop 要同步读到当前拖的是谁
  const dragAgentIdRef = useRef<string | null>(null)

  function handleAgentDragStart(e: React.DragEvent, agentId: string) {
    if ((e.target as HTMLElement).closest('button, input')) {
      e.preventDefault()
      return
    }
    dragAgentIdRef.current = agentId
    setDragAgentId(agentId)
    e.dataTransfer.effectAllowed = 'move'
    // Firefox 需要 setData 才会真正启动拖拽
    try { e.dataTransfer.setData('text/plain', agentId) } catch { /* 忽略 */ }
  }

  function handleAgentDragOver(e: React.DragEvent, agentId: string) {
    const dragId = dragAgentIdRef.current
    if (!dragId || dragId === agentId) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const rect = e.currentTarget.getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    const position = after ? 'after' : 'before'
    setDropHint(prev => (prev?.agentId === agentId && prev.position === position ? prev : { agentId, position }))
  }

  function handleAgentDrop(e: React.DragEvent, targetAgentId: string) {
    e.preventDefault()
    const dragId = dragAgentIdRef.current
    const position = dropHint?.agentId === targetAgentId ? dropHint.position : 'before'
    dragAgentIdRef.current = null
    setDragAgentId(null)
    setDropHint(null)
    if (!dragId || dragId === targetAgentId) return

    // 与 filteredAgents 相同的去重口径，避免重复 id 干扰索引计算
    const unique = Array.from(new Map(agents.map(a => [a.id, a])).values())
    const from = unique.findIndex(a => a.id === dragId)
    if (from < 0 || !unique.some(a => a.id === targetAgentId)) return

    const next = [...unique]
    const [moved] = next.splice(from, 1)
    let insertAt = next.findIndex(a => a.id === targetAgentId)
    if (position === 'after') insertAt += 1
    next.splice(insertAt, 0, moved)

    // 先记旧 order 再归一化，持久化时才知道谁真的变了
    const prevOrders = new Map(unique.map(a => [a.id, a.order]))
    const renumbered = next.map((a, i) => ({ ...a, order: i }))
    setAgents(renumbered)
    void persistAgentOrder(renumbered, prevOrders)
  }

  function handleAgentDragEnd() {
    dragAgentIdRef.current = null
    setDragAgentId(null)
    setDropHint(null)
  }

  /** 把新顺序写回后端（PUT order）。只发有变化的，失败不回滚——下次同步会纠偏。 */
  async function persistAgentOrder(next: Agent[], prevOrders: Map<string, number>) {
    for (let i = 0; i < next.length; i++) {
      const a = next[i]
      if (prevOrders.get(a.id) === i) continue
      try {
        await updateAgentBackend(a.id, { order: i })
      } catch (err) {
        console.warn('[Sidebar] persist agent order failed:', a.id, err)
      }
    }
  }

  /** 压缩图片到指定大小以内（递减 quality） */
  function compressImage(file: File, maxSizeKB: number = 500): Promise<string> {
    return new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => {
        // 限制最大尺寸为 256px，减少体积
        const MAX_DIM = 256
        let w = img.width, h = img.height
        if (w > MAX_DIM || h > MAX_DIM) {
          const scale = MAX_DIM / Math.max(w, h)
          w = Math.round(w * scale)
          h = Math.round(h * scale)
        }
        const canvas = document.createElement('canvas')
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(img, 0, 0, w, h)

        // 逐步降 quality 直到满足大小
        const tryCompress = (quality: number): void => {
          const dataUrl = canvas.toDataURL('image/webp', quality)
          // 估算 base64 大小（去掉 data:image/... 前缀后的实际数据）
          const sizeKB = Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4 / 1024)
          if (sizeKB <= maxSizeKB || quality <= 0.1) {
            resolve(dataUrl)
          } else {
            tryCompress(Math.max(0.1, quality - 0.1))
          }
        }
        tryCompress(0.9)
      }
      img.onerror = () => reject(new Error(t('sidebar.avatar.imageLoadFailed')))
      img.src = URL.createObjectURL(file)
    })
  }

  /** 处理上传自定义头像 */
  async function handleUploadAvatar(agentId: string, e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    try {
      const dataUrl = await compressImage(file, 500)
      // 上传到后端保存为文件（不污染 avatar 字段）
      const resp = await fetch(`${API_BASE}/agents/${agentId}/avatar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image_data: dataUrl })
      })
      if (!resp.ok) throw new Error('Upload failed')
      // 只更新 avatar_url，保持 avatar 为 emoji 不变
      const data = await resp.json()
      if (data?.agent) {
        setAgents(prev => prev.map(a => a.id === agentId ? data.agent : a))
      }
      setShowAvatarPicker(null)
      setPickerPos(null)
      setOpenMenuAgentId(null)
    } catch (err) {
      console.error('Avatar upload failed:', err)
    }
    e.target.value = ''
  }

  /** 删除 Agent（本地 + 后端；ACP 角色走专用路由回收常驻会话） */
  async function handleDeleteAgent(agentId: string) {
    const target = agents.find(a => a.id === agentId)
    const isAcp = target?.runtime?.type === 'acp'
    const ok = await confirmAction(
      isAcp ? t('sidebar.confirm.removeAcpTitle') : t('sidebar.confirm.deleteAgentTitle'),
      isAcp ? t('sidebar.confirm.removeAcpMsg') : t('sidebar.confirm.deleteAgentMsg'),
      'danger',
      isAcp ? t('common.remove') : t('common.delete'),
    )
    if (!ok) return
    if (isAcp) {
      void deleteAcpRole(agentId).catch((e) => console.error('删除 ACP 角色失败:', e))
    } else {
      apiDeleteAgent(agentId)  // 本地删除 + 异步后端删除
    }
    setAgents(prev => prev.filter(a => a.id !== agentId))
    setExpandedAgents(prev => { const n = new Set(prev); n.delete(agentId); return n })
    setOpenMenuAgentId(null)
  }

  /** 更换头像（用角色模板图片） */
  async function handleChangeAvatar(agentId: string, template: Template) {
    try {
      const updated = await applyTemplateAvatarBackend(agentId, template.template_id)
      setAgents(prev => prev.map(a => a.id === agentId ? updated : a))
      setShowAvatarPicker(null)
      setPickerPos(null)
      setOpenMenuAgentId(null)
    } catch (err) {
      console.error('Template avatar apply failed:', err)
    }
  }

  function confirmEditAgent(agentId: string) {
    if (!editAgentName.trim()) return
    const updated = apiUpdateAgent(agentId, { name: editAgentName.trim(), description: editAgentDesc.trim() })
    if (updated) setAgents(prev => prev.map(a => a.id === agentId ? updated : a))
    setEditingAgentId(null)
  }

  /** 为指定角色新建会话 */
  async function handleNewSessionForAgent(agentId: string) {
    try {
      const agent = agents.find(a => a.id === agentId)
      const agentName = agent?.name || t('sidebar.defaultAssistant')
      const title = agentId === 'default'
        ? t('sidebar.newChatTitle')
        : t('sidebar.chatWithAgentTitle', { name: agentName })
      const session = await createSession(title, agentId)
      setSessions(prev => [...prev, session])
      onSelectSession(session)
    } catch (err) {
      console.error('Failed to create session:', err)
    }
  }

  async function handleDeleteSession(id: string, e: React.MouseEvent) {
    e.stopPropagation()
    const ok = await confirmAction(
      t('sidebar.confirm.deleteSessionTitle'),
      t('sidebar.confirm.deleteSessionMsg'),
      'danger',
      t('common.delete'),
    )
    if (!ok) return
    try {
      await deleteSession(id)
      useAppStore.getState().clearSession(id)
      void deleteSessionSnapshot(id)
      setSessions(prev => prev.filter(s => s.id !== id))
      if (currentSession?.id === id) onSelectSession(null)
    } catch (err: any) {
      await alertAction(
        t('sidebar.alert.deleteFailed', { error: err?.message || err || t('common.unknownError') }),
      )
      try {
        const response = await listSessions()
        setSessions(response.sessions)
      } catch {}
    }
  }

  async function handleCopySessionPath(
    sessionId: string,
    mode: SessionPathCopyMode = 'primary',
    e?: React.MouseEvent,
  ) {
    e?.stopPropagation()
    const res = await copySessionPath(sessionId, mode)
    if (!res.ok || !res.path) return
    setSessionCopyToast(t('sidebar.pathCopiedToast', { path: res.path }))
    if (copyToastTimerRef.current !== null) window.clearTimeout(copyToastTimerRef.current)
    copyToastTimerRef.current = window.setTimeout(() => {
      copyToastTimerRef.current = null
      setSessionCopyToast(null)
    }, 2200)
  }

  async function handleOpenSessionFolder(sessionId: string, e?: React.MouseEvent) {
    e?.stopPropagation()
    const res = await openSessionPathInExplorer(sessionId)
    if (!res.ok && res.error) {
      console.warn('[Sidebar] open session folder failed:', sessionId, res.error)
    }
  }

  function handleSessionContextMenu(session: Session, e: React.MouseEvent) {
    e.preventDefault()
    e.stopPropagation()
    const menuW = 196
    const menuH = 196
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800
    const left = Math.max(8, Math.min(e.clientX, vw - menuW - 8))
    const top = Math.max(8, Math.min(e.clientY, vh - menuH - 8))
    setOpenMenuAgentId(null)
    setMenuBtnRect(null)
    setShowAvatarPicker(null)
    setSessionContextMenu({ session, left, top })
  }

  function startEditSession(id: string, title: string, e?: React.MouseEvent) {
    e?.stopPropagation()
    setEditingSessionId(id)
    setEditSessionTitle(title)
  }

  async function confirmEditSession(id: string) {
    if (!editSessionTitle.trim()) return
    try {
      const updated = await updateSessionTitle(id, editSessionTitle.trim())
      setSessions(prev => prev.map(s => s.id === id ? updated : s))
      if (currentSession?.id === id) onSelectSession(updated)
    } catch {}
    setEditingSessionId(null)
  }

  /* ====== 展开模式（唯一模式）======
   *
   * 2026-05-19 删 sidebar-collapsed 头像栏中间态：用户反馈 "点头像不是直接切会话，
   * 是展开 + 继续选" — 实际没节省步骤反而占 52px 带。改为 Sidebar 只有“展开态”，
   * "隐藏态" 由 .sidebar-wrapper display:none 控制（App.tsx 中的 sidebarOpen state）。
   */
  // 主聊天左侧栏可拖拽调宽（仅展开态）
  return (
    <div
      className="sidebar"
      ref={sidebarRef}
      style={{ ['--sidebar-width' as string]: `${chatSidebarWidth}px` } as React.CSSProperties}
    >
      {/* 搜索栏 */}
      <div className="sidebar-search">
        <Search size={16} className="search-icon" />
        <input
          type="text"
          placeholder={t('sidebar.searchPlaceholder')}
          value={searchQuery}
          onChange={e => setSearchQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Escape' && searchQuery) {
              e.stopPropagation()
              setSearchQuery('')
            }
          }}
          className="search-input"
        />
        {searchQuery && (
          <button
            type="button"
            className="sidebar-search-clear"
            onClick={() => setSearchQuery('')}
            aria-label={t('sidebar.clearSearch')}
            title={t('sidebar.clearSearch')}
          >
            <X size={13} />
          </button>
        )}
      </div>

      {/* 新建 Agent 按钮 */}
      <button className="new-agent-btn" onClick={() => onOpenWorkshop?.('create')}>
        <Plus size={16} />
        <span>{t('sidebar.newAgent')}</span>
      </button>

      {/* 数据导入/导出 */}
      {onOpenExportImport && (
        <button
          className="new-agent-btn eid-trigger-btn"
          onClick={onOpenExportImport}
          title={t('sidebar.exportImportTitle')}
        >
          <FileArchive size={14} />
          <span>{t('sidebar.exportImport')}</span>
        </button>
      )}

      {/* Agent + 会话列表（与右侧聊天区共用 macOS 悬浮自动淡隐滚动条） */}
      <div className="agent-session-list-wrapper" ref={sessionListWrapperRef}>
      <div className="agent-session-list" ref={sessionListContainerRef}>
        {searchQuery.trim() && (searchHits.length > 0 || localTitleMatchSessions.length > 0 || searchingHits) && (
          <div className="sidebar-search-hits">
            <div className="sidebar-search-hits-header">
              <span>{t('sidebar.searchHitsHeader')}</span>
              {searchingHits && <span className="sidebar-search-hits-loading">{t('sidebar.searching')}</span>}
            </div>
            {searchHits.map((hit) => {
              const isCollab = hit.collab_type === 'scene' || hit.collab_type === 'quick'
              const who = isCollab ? t('sidebar.roundtable') : (agentNameLookup.get(hit.agent_id) || hit.agent_id)
              const snippet = hit.snippets[0]?.content
              return (
                <button
                  key={`sh-${hit.session_id}`}
                  type="button"
                  className="sidebar-search-hit-item"
                  onClick={() => handleOpenSearchHit(hit)}
                >
                  <span className="sidebar-search-hit-top">
                    <span className="sidebar-search-hit-title">{hit.title || t('sidebar.untitledSession')}</span>
                    <span className="sidebar-search-hit-who">{who}</span>
                  </span>
                  {snippet && <span className="sidebar-search-hit-snippet">{snippet}</span>}
                </button>
              )
            })}
            {localTitleMatchSessions.map((sess) => {
              const meta = (sess.metadata || {}) as Record<string, unknown>
              const isCollab = meta.collab_type === 'scene' || meta.collab_type === 'quick'
              const who = isCollab ? t('sidebar.roundtable') : (agentNameLookup.get(sess.agent_id || '') || sess.agent_id || '')
              return (
                <button
                  key={`sl-${sess.id}`}
                  type="button"
                  className="sidebar-search-hit-item"
                  onClick={() => {
                    setSearchQuery('')
                    if (isCollab && onOpenCollab) onOpenCollab(sess.id, meta, sess.title)
                    else onSelectSession(sess)
                  }}
                >
                  <span className="sidebar-search-hit-top">
                    <span className="sidebar-search-hit-title">{sess.title || t('sidebar.untitledSession')}</span>
                    {who && <span className="sidebar-search-hit-who">{who}</span>}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {filteredAgents.map(agent => {
          const agentSessions = getAgentSessions(agent.id)
          const isExpanded = expandedAgents.has(agent.id)
          const isShowAll = showAllSessions.has(agent.id)
          const displaySessions = isShowAll ? agentSessions : agentSessions.slice(0, MAX_VISIBLE_SESSIONS)
          const hasMore = agentSessions.length > MAX_VISIBLE_SESSIONS

          return (
            <div key={agent.id} className="agent-group">
              {/* Agent 行：点击整行 = 切换到该智能体；整行可拖拽排序（按钮上按下除外） */}
              <div
                className={`agent-header ${currentAgentId === agent.id ? 'active' : ''} ${openMenuAgentId === agent.id ? 'menu-open' : ''} ${dragAgentId === agent.id ? 'dragging' : ''} ${dropHint?.agentId === agent.id ? (dropHint.position === 'after' ? 'drop-after' : 'drop-before') : ''}`}
                onClick={() => handleAgentSelect(agent)}
                draggable
                onDragStart={(e) => handleAgentDragStart(e, agent.id)}
                onDragOver={(e) => handleAgentDragOver(e, agent.id)}
                onDrop={(e) => handleAgentDrop(e, agent.id)}
                onDragEnd={handleAgentDragEnd}
                title={t('sidebar.dragToReorder')}
              >
                {/* 头像：纯展示，无交互 */}
                <div className="agent-avatar-btn">
                  <AgentAvatar
                    name={agent.name}
                    src={getAvatarSrc(agent)}
                    imageClassName="agent-avatar-img"
                    plainClassName="agent-avatar"
                  />
                </div>

                {/* 名称 + 描述 */}
                <div className="agent-info">
                  <span className="agent-name">
                    <span className="agent-name-text">{agent.name}</span>
                    {agent.runtime?.type === 'acp' && (
                      <span
                        className="acp-inline-tag"
                        title={t('sidebar.acpEngineTitle', { engine: agent.runtime.engine })}
                      >
                        ACP
                      </span>
                    )}
                    {agentSessions.length > 1 && (
                      <span
                        className="peer-awareness-badge"
                        title={t('sidebar.sessionCountTitle', { count: agentSessions.length })}
                      >
                        {agentSessions.length}
                      </span>
                    )}
                  </span>
                  <span className="agent-desc">{agent.description}</span>
                </div>

                {/* hover 浮层操作组：平时不占用 .agent-info 宽度，防止名称与角标被裁剪 */}
                <div className="agent-header-actions">
                  {/* ⋯ 更多按钮（在展开按钮左边） */}
                  <button
                    className="agent-more-btn"
                    onClick={(e) => {
                      e.stopPropagation()
                      const rect = e.currentTarget.getBoundingClientRect()
                      if (openMenuAgentId === agent.id) {
                        setOpenMenuAgentId(null)
                        setMenuBtnRect(null)
                      } else {
                        setMenuBtnRect(rect)
                        setOpenMenuAgentId(agent.id)
                        setShowAvatarPicker(null)
                      }
                    }}
                    title={t('sidebar.moreActions')}
                  >
                    <MoreHorizontal size={16} />
                  </button>

                  {/* 展开/收起按钮（最右边） */}
                  <button
                    className="agent-expand-btn"
                    onClick={(e) => handleExpandClick(agent.id, e)}
                    title={isExpanded ? t('sidebar.collapseSessions') : t('sidebar.expandSessions')}
                  >
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                </div>


              </div>

              {/* 会话列表（展开时显示） */}
              {isExpanded && agentSessions.length > 0 && (
                <div className="agent-sessions">
                  {displaySessions.map(session => {
                    const collabType = session.metadata?.collab_type as string | undefined
                    const isCollab = collabType === 'scene'
                    const sessionTimestamp = session.updatedAt || session.createdAt
                    const relativeTime = formatSessionRelativeTime(sessionTimestamp, nowTick, locale)
                    const fullTime = formatSessionFullTime(sessionTimestamp, locale)
                    const handleClick = () => { void handleSessionSelect(session) }
                    return (
                    <div
                      key={session.id}
                      className={`session-item ${(currentSession?.id === session.id || activeCollabSessionId === session.id) ? 'active' : ''} ${isCollab ? `session-item-collab session-item-collab-scene` : ''}`}
                      onClick={handleClick}
                      onContextMenu={(e) => handleSessionContextMenu(session, e)}
                      onMouseEnter={!isCollab ? () => scheduleSessionPrefetch(session.id, session) : undefined}
                      onMouseLeave={!isCollab ? () => cancelSessionPrefetch(session.id) : undefined}
                      title={fullTime ? t('sidebar.updatedAt', { title: session.title, time: fullTime }) : session.title}
                    >
                      {isCollab ? (
                        <Users size={14} className={`session-icon session-icon-collab session-icon-collab-scene`} />
                      ) : (
                        <MessageSquare size={14} className="session-icon" />
                      )}
                      {runningSessionIds?.has(session.id) && <span className="session-running-indicator" />}
                      {editingSessionId === session.id ? (
                        <input
                          className="session-edit-input"
                          value={editSessionTitle}
                          onChange={e => setEditSessionTitle(e.target.value)}
                          onBlur={() => confirmEditSession(session.id)}
                          onKeyDown={e => { if (e.key === 'Enter') confirmEditSession(session.id); if (e.key === 'Escape') setEditingSessionId(null) }}
                          autoFocus
                        />
                      ) : (
                        <>
                          <div className="session-main">
                            {isCollab && (
                              <div className="session-collab-meta">
                                <span className="session-collab-tag scene">{t('sidebar.collabTag')}</span>
                                <span className="session-collab-open">{t('sidebar.collabWorkbench')}</span>
                              </div>
                            )}
                            <span className={`session-title ${isCollab ? `session-title-collab session-title-collab-scene` : ''}`}>
                              {session.title}
                            </span>
                          </div>
                          {relativeTime && (
                            <span className="session-relative-time" aria-hidden="true">
                              {relativeTime}
                            </span>
                          )}
                          <div className="session-actions" onClick={e => e.stopPropagation()}>
                            <button type="button" className="action-icon" onClick={(e) => startEditSession(session.id, session.title, e)} title={t('sidebar.rename')} aria-label={t('sidebar.rename')}>
                              <Edit3 size={12} />
                            </button>
                            <button type="button" className="action-icon danger" onClick={(e) => handleDeleteSession(session.id, e)} title={t('common.delete')} aria-label={t('common.delete')}>
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                    )
                  })}
                  {/* 超过5条 → 展开/收起更多 */}
                  {hasMore && (
                    <button
                      className="show-more-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        setShowAllSessions(prev => {
                          const next = new Set(prev)
                          if (next.has(agent.id)) next.delete(agent.id)
                          else next.add(agent.id)
                          return next
                        })
                      }}
                    >
                      {isShowAll ? (
                        <><ChevronRight size={14} /><span>{t('sidebar.collapseMore')}</span></>
                      ) : (
                        <><MoreHorizontal size={14} /><span>{t('sidebar.expandMore', { count: agentSessions.length - MAX_VISIBLE_SESSIONS })}</span></>
                      )}
                    </button>
                  )}
                </div>
              )}

              {/* 展开但无会话 */}
              {isExpanded && agentSessions.length === 0 && (
                <div className="agent-empty-hint">
                  <button className="new-session-inline-btn" onClick={(e) => { e.stopPropagation(); handleNewSessionForAgent(agent.id) }}>
                    <Plus size={14} /> {t('sidebar.newChat')}
                  </button>
                </div>
              )}

              {/* 展开时底部新建会话按钮 */}
              {isExpanded && agentSessions.length > 0 && (
                <button className="new-session-inline-btn" onClick={(e) => { e.stopPropagation(); handleNewSessionForAgent(agent.id) }}>
                  <Plus size={14} /> {t('sidebar.newChat')}
                </button>
              )}
            </div>
          )
        })}

        {filteredAgents.length === 0 && searchHits.length === 0 && localTitleMatchSessions.length === 0 && !searchingHits && searchQuery.trim() && (
          <div className="agents-empty">
            <p>{t('sidebar.noMatches')}</p>
          </div>
        )}
      </div>
      <ChatOverlayScrollbar
        containerRef={sessionListContainerRef}
        wrapperRef={sessionListWrapperRef}
        contentKey={`${agents.length}:${sessions.length}:${expandedAgents.size}:${showAllSessions.size}:${searchQuery}`}
      />
      </div>

      {/* 右边缘拖拽调宽手柄（双击重置）— sidebar 收起按钮已处理到 main-header 左上 hamburger，
          底部工具栏 .sidebar-footer 已删 */}
      <ResizeHandle {...chatSidebarResizeProps} />

      {/* ====== Agent 下拉菜单浮层（fixed 定位，脱离列表流） ====== */}
      {openMenuAgentId && menuBtnRect && (() => {
        const agent = agents.find(a => a.id === openMenuAgentId)
        if (!agent) return null
        return (
          <div className="agent-menu-overlay" onClick={() => { setOpenMenuAgentId(null); setMenuBtnRect(null) }}>
            <div
              className="agent-dropdown-fixed"
              ref={menuRef}
              style={{
                position: 'fixed',
                top: menuBtnRect.bottom + 4,
                left: Math.max(8, menuBtnRect.right - 150)  // 右对齐按钮，至少离左边 8px
              }}
              onClick={e => e.stopPropagation()}
            >
              {agent.runtime?.type !== 'acp' && (
                <button className="dropdown-item" onClick={() => {
                  // 用菜单按钮位置算头像选择器位置
                  const sidebarRect = sidebarRef.current?.getBoundingClientRect()
                  const left = sidebarRect?.left ?? menuBtnRect.left
                  const bottomUp = menuBtnRect.bottom > window.innerHeight - 260
                  const top = bottomUp ? menuBtnRect.top - 4 : menuBtnRect.bottom + 4
                  setPickerPos({ top, left, bottomUp })
                  setShowAvatarPicker(agent.id)
                  setOpenMenuAgentId(null)
                  setMenuBtnRect(null)
                }}>
                  <Smile size={14} />
                  <span>{t('sidebar.menu.changeAvatar')}</span>
                </button>
              )}
              <button className="dropdown-item" onClick={() => { onOpenWorkshop?.('edit', agent.id); setOpenMenuAgentId(null); setMenuBtnRect(null) }}>
                {agent.runtime?.type === 'acp' ? (
                  <>
                    <SlidersHorizontal size={14} />
                    <span>{t('sidebar.menu.configureAcp')}</span>
                  </>
                ) : (
                  <>
                    <Edit3 size={14} />
                    <span>{t('sidebar.menu.workshop')}</span>
                  </>
                )}
              </button>
              <button className="dropdown-item" onClick={async () => {
                try {
                  const res = await fetch(`${API_BASE}/agents/${agent.id}/open-folder`, { method: 'POST' })
                  const data = await res.json()
                  if (!data.success) console.error('打开文件夹失败:', data.error)
                } catch (e) { console.error('打开文件夹失败:', e) }
                setOpenMenuAgentId(null); setMenuBtnRect(null)
              }}>
                <FolderOpen size={14} />
                <span>{t('sidebar.menu.openFolder')}</span>
              </button>
              {agents.length > 1 && (
                <button className="dropdown-item danger" onClick={() => handleDeleteAgent(agent.id)}>
                  <Trash2 size={14} />
                  <span>{t('sidebar.menu.deleteAgent')}</span>
                </button>
              )}
            </div>
          </div>
        )
      })()}

      {/* ====== 头像选择器浮层（脱离列表流） ====== */}
      {showAvatarPicker && pickerPos && (() => {
        const agent = agents.find(a => a.id === showAvatarPicker)
        if (!agent) return null
        return (
          <div
            className="avatar-picker-overlay"
            onClick={() => { setShowAvatarPicker(null); setPickerPos(null) }}
          >
            <div
              className="avatar-picker"
              ref={pickerRef}
              style={{
                position: 'fixed',
                top: pickerPos.bottomUp ? 'auto' : pickerPos.top,
                bottom: pickerPos.bottomUp ? (window.innerHeight - pickerPos.top) : 'auto',
                left: pickerPos.left,
              }}
              onClick={e => e.stopPropagation()}
            >
              {getAvatarSrc(agent) && (
                <div className="avatar-current-preview">
                  <img src={getAvatarSrc(agent)!} alt="" className="avatar-preview-img" />
                  <span className="avatar-preview-label">{t('sidebar.avatar.current')}</span>
                </div>
              )}
              <div className="avatar-picker-grid">
                {templateLoading ? (
                  <div className="template-empty">{t('sidebar.avatar.loading')}</div>
                ) : templateError ? (
                  <button className="template-error" onClick={loadTemplates}>
                    {templateError}<br /><small>{t('sidebar.avatar.clickRetry')}</small>
                  </button>
                ) : templates.length === 0 ? (
                  <div className="template-empty">{t('sidebar.avatar.empty')}</div>
                ) : (
                  templates.map(tpl => (
                    <button
                      key={tpl.template_id}
                      className={`avatar-picker-item ${agent.avatar_template === tpl.template_id ? 'active' : ''}`}
                      onClick={() => handleChangeAvatar(agent.id, tpl)}
                      title={tpl.name}
                    >
                      <img
                        src={appendAuthToken(`${API_BASE}${tpl.avatar_url || `/agents/templates/${tpl.template_id}/avatar`}`)}
                        alt=""
                        style={{ width: 32, height: 32, borderRadius: 8, objectFit: 'cover' }}
                      />
                    </button>
                  ))
                )}
              </div>
              <div className="avatar-upload-section">
                <button
                  className="avatar-upload-btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload size={14} />
                  <span>{t('sidebar.avatar.uploadCustom')}</span>
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => handleUploadAvatar(agent.id, e)}
                />
              </div>
            </div>
          </div>
        )
      })()}

      {/* ====== 编辑 Agent 对话框 ====== */}
      {editingAgentId && (() => {
        const agent = agents.find(a => a.id === editingAgentId)
        if (!agent) return null
        return (
          <div className="new-agent-overlay" onClick={() => setEditingAgentId(null)}>
            <div className="new-agent-dialog" onClick={e => e.stopPropagation()}>
              <h3 className="dialog-title">{t('sidebar.editAgent.title')}</h3>
              <div className="dialog-form">
                <label className="form-label">{t('sidebar.editAgent.nameLabel')}</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder={t('sidebar.editAgent.namePlaceholder')}
                  value={editAgentName}
                  onChange={e => setEditAgentName(e.target.value)}
                  autoFocus
                />
                <label className="form-label">{t('sidebar.editAgent.descLabel')}</label>
                <input
                  type="text"
                  className="form-input"
                  placeholder={t('sidebar.editAgent.descPlaceholder')}
                  value={editAgentDesc}
                  onChange={e => setEditAgentDesc(e.target.value)}
                />
              </div>
              <div className="dialog-buttons">
                <button className="btn-cancel" onClick={() => setEditingAgentId(null)}>{t('common.cancel')}</button>
                <button className="btn-save" onClick={() => confirmEditAgent(agent.id)} disabled={!editAgentName.trim()}>{t('common.save')}</button>
              </div>
            </div>
          </div>
        )
      })()}
      {/* ====== 会话右键菜单浮层（fixed 定位，不受列表滚动裁剪） ====== */}
      {sessionContextMenu && (
        <div className="agent-menu-overlay" onClick={() => setSessionContextMenu(null)}>
          <div
            className="agent-dropdown-fixed session-context-menu"
            ref={sessionMenuRef}
            role="menu"
            style={{
              position: 'fixed',
              top: sessionContextMenu.top,
              left: sessionContextMenu.left,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              className="dropdown-item"
              onClick={() => {
                const sid = sessionContextMenu.session.id
                setSessionContextMenu(null)
                void handleCopySessionPath(sid, 'transcript')
              }}
            >
              <Copy size={13.5} />
              <span>{t('sidebar.copyTranscriptPath')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="dropdown-item"
              onClick={() => {
                const sid = sessionContextMenu.session.id
                setSessionContextMenu(null)
                void handleCopySessionPath(sid, 'dir')
              }}
            >
              <Copy size={13.5} />
              <span>{t('sidebar.copyFolderPath')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="dropdown-item"
              onClick={() => {
                const sid = sessionContextMenu.session.id
                setSessionContextMenu(null)
                void handleOpenSessionFolder(sid)
              }}
            >
              <FolderOpen size={13.5} />
              <span>{t('sidebar.openSessionFolder')}</span>
            </button>
            <div className="dropdown-divider" />
            <button
              type="button"
              role="menuitem"
              className="dropdown-item"
              onClick={() => {
                const target = sessionContextMenu.session
                setSessionContextMenu(null)
                startEditSession(target.id, target.title)
              }}
            >
              <Edit3 size={13.5} />
              <span>{t('sidebar.rename')}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="dropdown-item danger"
              onClick={(e) => {
                const sid = sessionContextMenu.session.id
                setSessionContextMenu(null)
                void handleDeleteSession(sid, e)
              }}
            >
              <Trash2 size={13.5} />
              <span>{t('common.delete')}</span>
            </button>
          </div>
        </div>
      )}

      {/* 左侧栏底部路径复制回显轻提示 */}
      {sessionCopyToast && (
        <div className="sidebar-copy-toast" role="status" aria-live="polite" title={sessionCopyToast}>
          <Check size={12.5} className="sidebar-copy-toast-ic" />
          <span className="sidebar-copy-toast-text">{sessionCopyToast}</span>
        </div>
      )}

      {confirmDialog}
      {alertDialog}
    </div>
  )
}

export default memo(Sidebar)
