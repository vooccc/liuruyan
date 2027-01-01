import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import Chat, { type ChatHandle, type PendingChatHandoff } from './components/Chat'
import { Suspense, lazy } from 'react'
import Sidebar from './components/Sidebar'
import PrimaryRail, { type PrimaryView } from './components/PrimaryRail'
import type { CouncilHandoffPayload } from './components/CouncilHandoffModal'
import { getConfig, Session, Agent, syncAgentsFromBackend, ensureDefaultAgent, listSessions, getSession, createSession, updateSessionWorkspace, INITIAL_SESSION_PAGE_SIZE, getActiveScenes, type SceneInfo } from './api/chat'
import { useAppStore } from './stores/useAppStore'
import { selectRunningSessionIdsKey } from './stores/selectors'
import { API_BASE, waitForBackend } from './api/base'
import { startPolling } from './lib/pollingLoop'
import { ToastProvider, useToast } from './components/ToastSystem'
import { useGlobalEventStream } from './components/useGlobalEventStream'
import { IdeStatusBar } from './components/IdeStatusBar'
import { DailyTokenBadge } from './components/DailyTokenBadge'
import {
  BookOpen, Clock, UsersRound,
  Minus, Square, Copy, X as CloseIcon, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen,
} from 'lucide-react'
import CoCreationCanvas from './components/canvas/CoCreationCanvas'
import { EMPTY_CANVAS_SCOPE, useCanvasStore } from './stores/canvasStore'
import { getRuntime, type Runtime } from './runtime'
import type { WorkshopMode } from './components/CharacterWorkshop'
import { applyTheme, getCurrentTheme, isThemeApplied, subscribeTheme, toggleTheme, type Theme } from './theme'
import { t as tGlobal, useI18n } from './i18n'
import { AppLoading } from './components/AppLoading'
import { UpdaterProvider, useUpdaterContext } from './context/UpdaterContext'
import { TopBarUpdateBadge } from './components/TopBarUpdateBadge'
import {
  useCollabStreamStore,
  abortStream,
  clearAllCollapseTimers,
} from './stores/collabStreamStore'

const MemoryPanel = lazy(() => import('./components/MemoryPanel'))
// 旧浮动 TasksPanel 已撤离顶栏，改由 Chat 内 InlineTasksPanel + Portal 双锚点呈现
// （plan goofy-cooking-breeze.md C5）。文件保留备查不 delete。
// 运行观测已迁入「设置 → 运行观测」（ObservabilitySettings）。
const CronJobsPanel = lazy(() => import('./components/CronJobsPanel'))
const CharacterWorkshop = lazy(() => import('./components/CharacterWorkshop'))
const AcpRoleEditorModal = lazy(() => import('./components/settings/AcpRoleEditorModal'))
import {
  getAcpOverview,
  type AcpEngineRow,
  type AcpInstructionPreset,
  type AcpRoleRecord,
} from './api/acp'
const ExportImportDialog = lazy(() => import('./components/ExportImportDialog'))
const CollabChat = lazy(() => import('./components/CollabChat').then((module) => ({ default: module.CollabChat })))
const RoundtableList = lazy(() => import('./components/RoundtableList'))
const CollabEmptyState = lazy(() => import('./components/CollabEmptyState'))
const ChatToCouncilModal = lazy(() => import('./components/ChatToCouncilModal'))
const UpdateModal = lazy(() => import('./components/UpdateModal'))
const CommandPalette = lazy(() => import('./components/CommandPalette'))
const SettingsView = lazy(() => import('./components/settings/SettingsView'))
import type { SettingsTab } from './components/settings/SettingsView'
import type { ObservabilitySubTab } from './components/settings/ObservabilitySettings'
import type { AuxSubTab } from './components/settings/VoiceSettings'

function LazyUpdateModalGate() {
  const { showModal } = useUpdaterContext()
  if (!showModal) return null
  return (
    <Suspense fallback={null}>
      <UpdateModal />
    </Suspense>
  )
}

interface Config {
  identity: { name: string; identity: string; style: string }
  user: { title: string; role: string }
}


// ====== 全局事件 SSE 订阅（跨 session toast）======
// 接 v2 EventBus + 后端 /events/global 端点。当前处理 cron_fired。
// 接 agents 让 toast 能展示『角色名+头像』而不是冷冰冰的 agent_id。
function GlobalEventStream({ agents }: { agents: Agent[] }) {
  useGlobalEventStream(agents)
  return null
}

function isManagedChildWindowLabel(label: string): boolean {
  return label === 'memory-browser' || label === 'character-workshop-create' || label.startsWith('character-workshop-')
}

// ====== 主 App ======
function LazyFeatureFallback({ label }: { label?: string }) {
  const { t } = useI18n()
  return <AppLoading title="" subtitle={label ?? t('shell.loadingUi')} showProgress={false} logoSize={54} />
}

const EMPTY_RUNNING_SESSION_IDS = new Set<string>()

function AppInner() {
  const { t } = useI18n()
  const { addToast } = useToast()
  const [config, setConfig] = useState<Config | null>(null)
  const [loading, setLoading] = useState(true)
  const [theme, setTheme] = useState<Theme>(() => getCurrentTheme())
  const [currentSession, setCurrentSession] = useState<Session | null>(null)
  const [currentAgentId, setCurrentAgentId] = useState<string | null>('default')

  // 持久化当前会话 ID，刷新后自动恢复
  const LAST_SESSION_KEY = 'liuruyan_last_session_id'
  // 持久化"议事厅里打开的协作会话"（2026-09-29）：刷新/重启后恢复深度协作。
  // 之前只记页签（primaryView），协作会话本身是内存状态刷新即失——刷新后停在
  // "议事厅空态"，得重新点一次列表。退出协作 / 解散时清除。
  const LAST_COLLAB_KEY = 'liuruyan_last_collab_session_id'
  // 同步 currentAgentId 到 session 绑定角色：初始化恢复 / 新建 session 后，工具栏选中
  // 角色（currentAgent）才能跟实际会话角色一致，避免停在 'default'（如烟）错位。
  // 无条件同步——即便 agents 列表暂未含该角色，currentAgentId 也应反映真实 session 角色，
  // 而不是保留旧值（onSelectSession 的 agents.some 守卫曾因此漏同步）。
  const persistAndSetSession = useCallback((session: Session | null) => {
    if (session) {
      setCurrentSession(session)
      setCurrentAgentId(session.agent_id || 'default')
      localStorage.setItem(LAST_SESSION_KEY, session.id)
    } else {
      setCurrentSession(null)
      localStorage.removeItem(LAST_SESSION_KEY)
    }
  }, [])
  const [showMemory, setShowMemory] = useState(false)
  const [memoryInitialTab, setMemoryInitialTab] = useState<'user' | 'sessions' | 'projects' | 'peers' | 'reflections' | 'hub' | undefined>(undefined)
  const [memoryTabNonce, setMemoryTabNonce] = useState(0)
  const [showCron, setShowCron] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [backendCrashNotice, setBackendCrashNotice] = useState<string | null>(null)
  const [recheckingBackend, setRecheckingBackend] = useState(false)
  /**
   * Sidebar 开关（桌面 + mobile 统一 state）。
   *
   * 历史：之前桌面用 sidebarCollapsed 控制 280↔52px 头像栏切换，mobile 用 mobileSidebarOpen
   * 控制 drawer overlay；2026-05-19 用户决定 "桌面也要沉浸式"——折叠态头像栏没节省切角色
   * 步骤反而占空间，改为统一 "展开 ↔ 完全隐藏" 两态，桌面 mobile 共用一个 state。
   *
   * 行为：
   * - 桌面（>768px）：sidebar 占位 280px ↔ display:none 完全脱离 layout（main-area 占满）
   * - mobile（≤768px）：drawer overlay 滑入 ↔ 完全隐藏在屏幕外
   * - 切换入口：main-header 左上 hamburger（PanelLeftClose / PanelLeftOpen）
   * - 自动关闭：mobile 上选会话/选 agent 后 auto-close（drawer 惯例）；桌面保持展开
   * - 默认值：桌面 true（展开，保留旧 UX 习惯）/ mobile false（隐藏 = 沉浸式聊天）
   *
   * 跨产品惯例：ChatGPT / Claude / Cursor 桌面 mobile 都同一位置同一行为。
   */
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    if (typeof window === 'undefined') return true  // SSR fallback
    // localStorage 优先：用户上次手动关 / 开的状态会被记住，跨刷新 / 重启保持。
    // 隐私模式 / iOS Safari 14 等可能禁用 localStorage，try/catch 兜底走默认值。
    try {
      const saved = window.localStorage.getItem('sidebarOpen')
      if (saved === 'true') return true
      if (saved === 'false') return false
    } catch {
      /* localStorage 禁用 → fallthrough 走默认值 */
    }
    return window.innerWidth > 768  // 首次访问：桌面 true / mobile false（768px 跟 CSS @media 断点对齐）
  })
  // 持久化 sidebarOpen 到 localStorage（仿 primaryView 模式）。
  // setSidebarOpen 任意点（hamburger 点击 / mobile auto-close 选会话）都会触发，统一 sink。
  useEffect(() => {
    try {
      localStorage.setItem('sidebarOpen', String(sidebarOpen))
    } catch {
      /* localStorage 禁用时不持久化（state 仍正常工作只是不跨刷新保留） */
    }
  }, [sidebarOpen])
  const [isMaximized, setIsMaximized] = useState(false)
  const [runtime, setRuntime] = useState<Runtime | null>(null)
  const [agents, setAgents] = useState<Agent[]>([])
  const [initialSessions, setInitialSessions] = useState<Session[] | undefined>(undefined)
  const chatRef = useRef<ChatHandle | null>(null)
  const shownInvalidSessionWarningRef = useRef<string>('')
  const dragLastTimeRef = useRef(0)
  const dragLastPosRef = useRef({ x: 0, y: 0 })
  const closingMainWindowRef = useRef(false)

  // 角色工坊状态
  const [workshopOpen, setWorkshopOpen] = useState(false)
  const [workshopMode, setWorkshopMode] = useState<'create' | 'edit'>('edit')
  const [workshopAgentId, setWorkshopAgentId] = useState<string>()
  const [acpEditModal, setAcpEditModal] = useState<{
    engines: AcpEngineRow[]
    presets: AcpInstructionPreset[]
    editingRole: AcpRoleRecord
  } | null>(null)

  // 数据导入/导出弹窗
  const [exportImportOpen, setExportImportOpen] = useState(false)

  async function closeTauriChildWindows() {
    if (runtime?.kind !== 'tauri') return
    try {
      const { getAllWebviewWindows } = await import('@tauri-apps/api/webviewWindow')
      const windows = await getAllWebviewWindows()
      await Promise.all(
        windows
          .filter(win => isManagedChildWindowLabel(win.label))
          .map(win => win.close().catch(() => {}))
      )
    } catch (err) {
      console.warn('[App] close child windows failed:', err)
    }
  }

  async function closeMainWindowWithChildren() {
    if (!runtime || closingMainWindowRef.current) return
    closingMainWindowRef.current = true
    await closeTauriChildWindows()
    await runtime.window.close()
  }

  async function openMemoryBrowser(
    aid?: string,
    tab?: 'user' | 'sessions' | 'projects' | 'peers' | 'reflections' | 'hub',
  ) {
    if (runtime?.kind === 'tauri') {
      try {
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow')
        const label = 'memory-browser'
        const existing = await WebviewWindow.getByLabel(label)
        if (existing) {
          // 已打开独立记忆浏览器窗口时，同步通知切换目标角色与页签再置前
          try {
            const { emitTo } = await import('@tauri-apps/api/event')
            await emitTo(label, 'liuruyan://memory-navigate', {
              agentId: aid,
              sessionId: currentSession?.id,
              tab,
            })
          } catch { /* ignore */ }
          await existing.show().catch(() => {})
          await existing.setFocus()
          return
        }
        const params = new URLSearchParams()
        if (aid) params.set('agentId', aid)
        if (currentSession?.id) params.set('sessionId', currentSession.id)
        if (tab) params.set('tab', tab)
        new WebviewWindow(label, {
          url: `/#memory-browser${params.toString() ? `?${params.toString()}` : ''}`,
          title: tGlobal('shell.windowTitle.memory'),
          width: 900,
          height: 680,
          minWidth: 640,
          minHeight: 500,
          center: true,
          resizable: true,
          decorations: false,
        })
        return
      } catch (err) {
        console.warn('[App] open standalone memory browser failed, fallback to in-app panel', err)
      }
    }
    if (aid) setCurrentAgentId(aid)
    setMemoryInitialTab(tab || 'sessions')
    setMemoryTabNonce((n) => n + 1)
    setShowMemory(true)
  }

  const openMemoryBrowserRef = useRef(openMemoryBrowser)
  openMemoryBrowserRef.current = openMemoryBrowser

  async function openCharacterWorkshop(mode: WorkshopMode, aid?: string) {
    // 外部智能体（ACP 角色）直达专用配置弹窗，绝不误进人设工坊
    if (mode === 'edit' && aid) {
      const targetAgent = agentsLatestRef.current.find((a) => a.id === aid)
      if (targetAgent?.runtime?.type === 'acp') {
        try {
          const overview = await getAcpOverview()
          const matchedRole =
            overview.roles.find((r) => r.id === aid) ||
            ({
              id: targetAgent.id,
              name: targetAgent.name,
              description: targetAgent.description || '',
              avatar: targetAgent.avatar || `acp:${targetAgent.runtime.engine}`,
              runtime: targetAgent.runtime,
            } as AcpRoleRecord)
          setAcpEditModal({
            engines: overview.engines || [],
            presets: overview.instruction_presets || [],
            editingRole: matchedRole,
          })
        } catch (err) {
          console.warn('[App] open ACP role editor failed, fallback to ACP settings', err)
          window.dispatchEvent(new CustomEvent('liuruyan:open-acp-settings'))
        }
        return
      }
    }

    if (runtime?.kind === 'tauri') {
      try {
        const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow')
        const label = aid ? `character-workshop-${aid}` : 'character-workshop-create'
        const existing = await WebviewWindow.getByLabel(label)
        if (existing) {
          await existing.setFocus()
          return
        }
        const params = new URLSearchParams({ mode })
        if (aid) params.set('agentId', aid)
        new WebviewWindow(label, {
          url: `/#character-workshop?${params.toString()}`,
          title: mode === 'create'
            ? tGlobal('shell.windowTitle.createAgent')
            : tGlobal('shell.windowTitle.workshop'),
          width: 760,
          height: 720,
          minWidth: 560,
          minHeight: 520,
          center: true,
          resizable: true,
          decorations: false,
        })
        return
      } catch (err) {
        console.warn('[App] open standalone character workshop failed, fallback to in-app panel', err)
      }
    }

    setWorkshopMode(mode)
    setWorkshopAgentId(aid)
    setWorkshopOpen(true)
  }

  // 叙事场景状态（从 Chat 提升上来）
  const [activeScene, setActiveScene] = useState<SceneInfo | null>(null)
  const [showCollabChat, setShowCollabChat] = useState(false)
  const [existingCollabSessionId, setExistingCollabSessionId] = useState<string | undefined>(undefined)
  const [activeCollabTitle, setActiveCollabTitle] = useState<string | undefined>(undefined)
  const [roundtableRefreshTick, setRoundtableRefreshTick] = useState(0)
  // 单聊 ↔ 议事厅双向闭环弹窗与派单交接态
  const [chatToCouncilOpen, setChatToCouncilOpen] = useState(false)
  const [pendingChatHandoff, setPendingChatHandoff] = useState<PendingChatHandoff | null>(null)

  // 主视图：伙伴（单聊） | 议事厅（协作）
  const [primaryView, setPrimaryView] = useState<PrimaryView>(() => {
    const stored = localStorage.getItem('primaryView')
    // 刷新时如果停留在设置页，自动切回聊天视图（避免看不到消息）
    if (stored === 'settings') return 'companions'
    return stored === 'roundtable' ? 'roundtable' : 'companions'
  })
  useEffect(() => {
    localStorage.setItem('primaryView', primaryView)
  }, [primaryView])

  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab | undefined>(undefined)
  const [settingsTabNonce, setSettingsTabNonce] = useState(0)
  const [observabilitySubTab, setObservabilitySubTab] = useState<ObservabilitySubTab | undefined>(undefined)
  const [auxSubTab, setAuxSubTab] = useState<AuxSubTab | undefined>(undefined)
  const [settingsFocusAgentId, setSettingsFocusAgentId] = useState<string | null>(null)

  const openObservabilitySettings = useCallback((subTab: ObservabilitySubTab = 'tokens') => {
    setSettingsInitialTab('observability')
    setObservabilitySubTab(subTab)
    setSettingsTabNonce((n) => n + 1)
    setSettingsFocusAgentId(null)
    setShowMemory(false)
    setShowCron(false)
    setPrimaryView('settings')
  }, [])

  // 全局跳设置入口：任意组件 dispatch `lry:open-settings`（detail: {tab, subTab?, agentId?}）
  // 即可定位到设置页对应 tab。消费者：SessionTokenUsageBadge、DailyTokenBadge、ObservabilitySettings。
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{
        tab?: SettingsTab
        subTab?: ObservabilitySubTab
        auxSubTab?: AuxSubTab
        agentId?: string | null
      }>).detail
      if (!detail?.tab) return
      setSettingsInitialTab(detail.tab)
      setObservabilitySubTab(detail.subTab)
      setAuxSubTab(detail.auxSubTab)
      setSettingsTabNonce((n) => n + 1)
      setSettingsFocusAgentId(detail.agentId ?? null)
      setShowMemory(false)
      setShowCron(false)
      setPrimaryView('settings')
    }
    window.addEventListener('lry:open-settings', onOpen)
    return () => window.removeEventListener('lry:open-settings', onOpen)
  }, [])

  // 设置页"懒加载 + 不卸载"标志：第一次进入 settings 才 mount，之后切走只 display:none，
  // 保留 SettingsView 内部 tab/滚动/未保存草稿等本地状态。
  // 同理 Sidebar / main-area / Chat 也始终挂载，避免 SSE reader 被 GC、头像闪到 fallback、
  // sidebar useEffect 重新拉一遍 sessions/agents（用户反馈"切回来好像又重新加载了一遍"）。
  const [settingsEverMounted, setSettingsEverMounted] = useState(false)
  const [roundtableEverMounted, setRoundtableEverMounted] = useState(() => primaryView === 'roundtable')
  useEffect(() => {
    if (primaryView === 'settings') setSettingsEverMounted(true)
    if (primaryView === 'roundtable') setRoundtableEverMounted(true)
  }, [primaryView])

  // 监听来自独立 Tauri 窗口（如人设工坊）的跨窗口通知：角色变更 / 跳设置 / 开记忆浏览器
  useEffect(() => {
    const unlisteners: Array<() => void> = []
    if (runtime?.kind === 'tauri') {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          unlisteners.push(
            await listen<{ selectAgentId?: string }>('liuruyan://agents-changed', (event) => {
              syncAgentsFromBackend().then(setAgents).catch(() => {})
              const selectId = event.payload?.selectAgentId
              if (selectId) setCurrentAgentId(selectId)
            }),
          )
          unlisteners.push(
            await listen<{
              tab?: SettingsTab
              subTab?: ObservabilitySubTab
              auxSubTab?: AuxSubTab
              agentId?: string | null
            }>('liuruyan://open-settings', (event) => {
              const detail = event.payload
              if (!detail?.tab) return
              setSettingsInitialTab(detail.tab)
              setObservabilitySubTab(detail.subTab)
              setAuxSubTab(detail.auxSubTab)
              setSettingsTabNonce((n) => n + 1)
              setSettingsFocusAgentId(detail.agentId ?? null)
              setShowMemory(false)
              setShowCron(false)
              setPrimaryView('settings')
              void import('@tauri-apps/api/webviewWindow')
                .then(({ WebviewWindow }) => WebviewWindow.getByLabel('main'))
                .then((win) => win && win.show().catch(() => {}).then(() => win.setFocus().catch(() => {})))
                .catch(() => {})
            }),
          )
          unlisteners.push(
            await listen<{
              agentId?: string
              tab?: 'user' | 'sessions' | 'projects' | 'peers' | 'reflections' | 'hub'
            }>('liuruyan://open-memory-browser', (event) => {
              const detail = event.payload
              void openMemoryBrowserRef.current(detail?.agentId, detail?.tab)
            }),
          )
        })
        .catch(() => {})
    }
    return () => {
      for (const fn of unlisteners) fn()
    }
  }, [runtime?.kind])

  useEffect(() => {
    const onOpen = () => {
      setSettingsInitialTab('providers')
      setSettingsTabNonce((n) => n + 1)
      setSettingsFocusAgentId(null)
      setShowMemory(false)
      setShowCron(false)
      setPrimaryView('settings')
    }
    const onOpenAcp = () => {
      setSettingsInitialTab('acp')
      setSettingsTabNonce((n) => n + 1)
      setSettingsFocusAgentId(null)
      setShowMemory(false)
      setShowCron(false)
      setPrimaryView('settings')
    }
    const onAcpRolesChanged = () => {
      syncAgentsFromBackend().then(setAgents).catch(() => {})
    }
    window.addEventListener('liuruyan:open-model-settings', onOpen)
    window.addEventListener('liuruyan:open-acp-settings', onOpenAcp)
    window.addEventListener('liuruyan:acp-roles-changed', onAcpRolesChanged)
    return () => {
      window.removeEventListener('liuruyan:open-model-settings', onOpen)
      window.removeEventListener('liuruyan:open-acp-settings', onOpenAcp)
      window.removeEventListener('liuruyan:acp-roles-changed', onAcpRolesChanged)
    }
  }, [])

  // 追踪正在运行的会话 ID（用于侧边栏转圈指示 & 议事厅运行计数）：
  // 改为直接从全局 useAppStore 派生单一真源，避免 HMR / ToastProvider 重挂时
  // 本地 useState 被清空导致运行中会话转圈状态全部消失。
  const runningSessionIdsKey = useAppStore(selectRunningSessionIdsKey)
  const runningSessionIds = useMemo(
    () => (runningSessionIdsKey ? new Set(runningSessionIdsKey.split('\0')) : EMPTY_RUNNING_SESSION_IDS),
    [runningSessionIdsKey],
  )

  // 议事厅 badge 数据：所有 collab 会话 ID（启动完成后再开启 15s 轮询，首帧由 loadConfig 复用同一份 sessions 填充）
  const [collabSessionIds, setCollabSessionIds] = useState<Set<string>>(new Set())
  useEffect(() => {
    if (loading) return
    let cancelled = false
    async function refresh() {
      try {
        const resp = await listSessions()
        if (cancelled) return
        const ids = new Set<string>()
        for (const s of resp.sessions) {
          const ct = s.metadata?.collab_type
          if (ct === 'quick' || ct === 'scene') ids.add(s.id)
        }
        // 内容无变化时保持原 Set 引用，避免每 15s 触发整个 AppInner + Chat 级联重渲染
        setCollabSessionIds((prev) => {
          if (prev.size === ids.size) {
            let identical = true
            for (const id of ids) {
              if (!prev.has(id)) {
                identical = false
                break
              }
            }
            if (identical) return prev
          }
          return ids
        })
      } catch { /* silent */ }
    }
    const stop = startPolling(refresh, 15000, { immediate: false })
    return () => { cancelled = true; stop() }
  }, [loading])
  const roundtableRunningCount = useMemo(() => {
    let n = 0
    runningSessionIds.forEach(id => { if (collabSessionIds.has(id)) n++ })
    return n
  }, [runningSessionIds, collabSessionIds])
  const handleLoadingChange = useCallback((sessionId: string | null, isLoading: boolean) => {
    if (!sessionId) return
    useAppStore.getState().setSessionLoading(sessionId, isLoading)
  }, [])

  const notifyInvalidSessions = (count?: number) => {
    if (!count) return
    const warningKey = String(count)
    if (shownInvalidSessionWarningRef.current === warningKey) return
    shownInvalidSessionWarningRef.current = warningKey
    addToast({
      type: 'info',
      title: tGlobal('shell.orphanSessionsTitle'),
      desc: tGlobal('shell.orphanSessionsDesc', { count }),
      icon: '⚠️',
      urgency: 'medium',
      color: '#f59e0b',
    })
  }

  // 加载配置 + 检测后端连通性 + 自动加载会话
  const [backendOnline, setBackendOnline] = useState(true)

  useEffect(() => {
    async function loadConfig() {
      const splash = typeof window !== 'undefined' ? window.__LRY_SPLASH__ : undefined
      splash?.setStage(tGlobal('shell.splashConnect'), 32)
      // 等 sidecar 起来再发第一批请求，避免头像 <img> 打到空端口被 404 负缓存
      await waitForBackend()
      splash?.setStage(tGlobal('shell.splashLoad'), 68)
      try {
        // 四路并发拉取 config / agents / sessions / 上次会话详情（+ 协作场景），
        // 彻底消除原先 listSessions → getSession(savedId) 的串行瀑布。
        const savedId = localStorage.getItem(LAST_SESSION_KEY)
        const savedCollabId = localStorage.getItem(LAST_COLLAB_KEY)
        const configPromise = getConfig()
        const agentsPromise = ensureDefaultAgent().catch(() => null)
        const sessionsPromise = listSessions().catch(() => null)
        const prefetchedSessionPromise = savedId
          ? getSession(savedId, { limit: INITIAL_SESSION_PAGE_SIZE }).catch(() => null)
          : Promise.resolve(null)
        const activeScenesPromise = savedCollabId
          ? getActiveScenes().catch(() => null)
          : Promise.resolve(null)

        const data = await configPromise
        setConfig(data)
        setBackendOnline(true)

        const [agentList, response, prefetchedSession, activeScenesResp] = await Promise.all([
          agentsPromise,
          sessionsPromise,
          prefetchedSessionPromise,
          activeScenesPromise,
        ])
        if (agentList) {
          setAgents(agentList)
        }

        // 自动加载会话列表并选中默认会话
        if (response) {
          notifyInvalidSessions(response.session_warnings?.invalid_session_count)
          const sessions = response.sessions
          // 复用本次列表结果给 Sidebar 与 collabSessionIds，避免首屏重复请求 /sessions
          setInitialSessions(sessions)
          const initialCollabIds = new Set<string>()
          for (const s of sessions) {
            const ct = s.metadata?.collab_type
            if (ct === 'quick' || ct === 'scene') initialCollabIds.add(s.id)
          }
          setCollabSessionIds(initialCollabIds)

          // 2026-09-29：恢复目标跳过协作会话——协作会话只能从议事厅进（RoundtableList /
          // Sidebar 协作区 → handleOpenCollabSession）。主聊壳渲染协作数据会缺议事厅的
          // 编排 UI（阶段轨/指定发言/工具摘要），刷新后若最近会话恰好是协作，主聊会把
          // 它当普通单聊渲染成"半个议事厅"。
          const isCollabSession = (s?: Session) => s?.metadata?.collab_type === 'scene'
          // 优先恢复上次会话，回退到 default 或第一个非协作会话
          const savedSess = savedId ? sessions.find(s => s.id === savedId) : undefined
          const targetSess =
            (savedSess && !isCollabSession(savedSess) ? savedSess : undefined) ||
            sessions.find(s => s.id === 'default' && !isCollabSession(s)) ||
            sessions.find(s => !isCollabSession(s))
          if (targetSess) {
            if (prefetchedSession && prefetchedSession.id === targetSess.id) {
              persistAndSetSession(prefetchedSession)
            } else {
              // 仅在目标会话变更（如首次启动或上次会话已被删除）时再补拉完整对象
              try {
                const fullSession = await getSession(targetSess.id, { limit: INITIAL_SESSION_PAGE_SIZE })
                persistAndSetSession(fullSession)
              } catch {
                persistAndSetSession(targetSess)
              }
            }
          }

          // 2026-09-29：恢复议事厅深度协作。刷新/重启后若上次打开过协作会话（且该
          // session 仍存在），直接回到协作界面——场景/消息都已持久化，历史加载走
          // useCollabHistoryLoader，无需重跑流。场景已 resolve 时 matchedScene 为
          // null，协作界面照常打开（与从列表点开已结束会话的行为一致）。
          // 注意 primaryView 读的是 useState 初始化时的 localStorage 快照。
          try {
            if (savedCollabId) {
              const collabSess = sessions.find(s => s.id === savedCollabId)
              if (collabSess && collabSess.metadata?.collab_type === 'scene') {
                const meta = collabSess.metadata as Record<string, unknown>
                const sceneId = meta.scene_id as string | undefined
                let matchedScene: SceneInfo | null =
                  sceneId && activeScenesResp
                    ? (activeScenesResp.scenes.find(s => s.id === sceneId) || null)
                    : null
                if (!matchedScene && meta.scene_type === 'game') {
                  matchedScene = {
                    id: sceneId || savedCollabId,
                    scene_type: 'game',
                    title: collabSess.title,
                    participants: Array.isArray(meta.participants)
                      ? meta.participants.filter((p): p is string => typeof p === 'string')
                      : [],
                    phase: 'opening',
                    current_turn: 0,
                    created_at: collabSess.createdAt || '',
                    updated_at: collabSess.updatedAt || '',
                    shared_context: {
                      game_type: typeof meta.game_type === 'string' ? meta.game_type : 'undercover',
                      game_config: (meta.game_config && typeof meta.game_config === 'object') ? meta.game_config : undefined,
                    },
                  }
                }
                setExistingCollabSessionId(savedCollabId)
                setActiveCollabTitle(collabSess.title)
                setActiveScene(matchedScene)
                setShowCollabChat(true)
              } else {
                localStorage.removeItem(LAST_COLLAB_KEY)
              }
            }
          } catch { /* 协作恢复失败不影响主流程 */ }
        }
      } catch (err) {
        console.error('Failed to fetch config:', err)
        setBackendOnline(false)
      } finally {
        splash?.setStage(tGlobal('shell.splashReady'), 100)
        setLoading(false)
      }
    }
    loadConfig()

    // 定期检测后端是否在线（每10秒）。
    //
    // 不再轮询 agents 列表（2026-05-24 取消）：原本 Sidebar 内部 10s 轮询是为了刷新
    // emotion / emotion_intensity 字段（情感图标），但实际 UI 上情感图标早已不展示，
    // 轮询变成纯消耗。改为纯事件驱动：
    //   - 启动一次 ensureDefaultAgent（见上方）
    //   - Workshop onAgentCreated / onAgentUpdated 显式回调
    //   - Sidebar 内上传头像 / 删除 / 模板 / 改名等局部 setAgents 经 onAgentsChange 上推
    // 真要恢复情感图标实时性，未来走 SSE 推送（已有事件总线）而不是轮询。
    return startPolling(async () => {
      try {
        const res = await fetch(`${API_BASE}/health`)
        if (res.ok) {
          setBackendOnline(true)
          setBackendCrashNotice(null)
        }
      } catch {
        setBackendOnline(false)
      }
    }, 10000, { immediate: false })
  }, [])

  // 监听 Tauri 后端看门狗发出的 `backend-crashed` 事件，及时展示非侵入式恢复状态条
  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    let active = true
    let unlisten: (() => void) | null = null
    import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen<string>('backend-crashed', (event) => {
          if (!active) return
          setBackendOnline(false)
          const msg = typeof event.payload === 'string' && event.payload.trim()
            ? event.payload.trim()
            : tGlobal('shell.backendExited')
          setBackendCrashNotice(msg)
        }),
      )
      .then((fn) => {
        if (active) unlisten = fn
        else fn()
      })
      .catch(() => {})
    return () => {
      active = false
      unlisten?.()
    }
  }, [])

  // 全局快捷键：Ctrl/Cmd + K 呼出超级命令面板；Escape 优雅收起顶层抽屉面板
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCommandPaletteOpen((v) => !v)
        return
      }
      if (e.key === 'Escape' && !commandPaletteOpen) {
        if (showMemory || showCron) {
          e.preventDefault()
          setShowMemory(false)
          setShowCron(false)
        }
      }
    }
    window.addEventListener('keydown', onGlobalKeyDown)
    return () => window.removeEventListener('keydown', onGlobalKeyDown)
  }, [commandPaletteOpen, showCron, showMemory])

  const handleManualBackendRecheck = useCallback(async () => {
    setRecheckingBackend(true)
    try {
      const res = await fetch(`${API_BASE}/health`)
      if (res.ok) {
        setBackendOnline(true)
        setBackendCrashNotice(null)
      }
    } catch {
      setBackendOnline(false)
    } finally {
      setRecheckingBackend(false)
    }
  }, [])
  // 订阅主题变更（左下角切换 / 设置页 / 跨标签页 / Tauri 多窗口均由 theme.ts 统一驱动）；
  // 兜底保证即使 App 未经 main.tsx 的 initTheme() 独立挂载，也会补齐完整 CSS 变量。
  useEffect(() => {
    const initial = getCurrentTheme()
    if (!isThemeApplied(initial)) {
      applyTheme(initial, { broadcast: false, persist: false })
    }
    return subscribeTheme((next) => {
      setTheme((prev) => (prev === next ? prev : next))
    })
  }, [])

  // 窗口控制（走 runtime 抽象层，Tauri / VSCode webview / web 兜底；见 docs/vscode_extension_plan.md §6.2）
  const handleMinimize = () => { void runtime?.window.minimize() }
  const handleMaximize = async () => {
    if (!runtime) return
    await runtime.window.toggleMaximize()
    setIsMaximized(await runtime.window.isMaximized())
  }
  const handleClose = () => { void closeMainWindowWithChildren() }

  const runtimeLatestRef = useRef(runtime)
  runtimeLatestRef.current = runtime
  const handleMaximizeRef = useRef(handleMaximize)
  handleMaximizeRef.current = handleMaximize

  // 拖拽 + 双击最大化
  // 关键：mousedown 时不立刻 startDragging（否则 OS 进入模态拖拽循环会吞掉第二次 mousedown），
  // 而是等到鼠标真正移动 > 2px 才开始拖拽。纯双击（不移动）永不触发 startDragging，双击可正常识别。
  const handleDragAreaMouseDown = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return
    if ((e.target as HTMLElement).closest('button, [data-no-drag]')) return

    const now = Date.now()
    const dx0 = Math.abs(e.clientX - dragLastPosRef.current.x)
    const dy0 = Math.abs(e.clientY - dragLastPosRef.current.y)
    if (now - dragLastTimeRef.current < 350 && dx0 < 6 && dy0 < 6) {
      dragLastTimeRef.current = 0
      void handleMaximizeRef.current()
      return
    }
    dragLastTimeRef.current = now
    dragLastPosRef.current = { x: e.clientX, y: e.clientY }

    const startX = e.clientX
    const startY = e.clientY
    const onMove = (me: MouseEvent) => {
      if (Math.abs(me.clientX - startX) > 2 || Math.abs(me.clientY - startY) > 2) {
        cleanup()
        void runtimeLatestRef.current?.window.startDragging()
      }
    }
    const onUp = () => cleanup()
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  // 初始化 runtime（环境探测 + dynamic import 加载对应实现）+ 注册 resize 监听
  // 阶段 1 改造，见 docs/vscode_extension_plan.md §6.2
  useEffect(() => {
    let active = true
    let unlistenFn: (() => void) | null = null
    let closeUnlistenFn: (() => void) | null = null

    void getRuntime().then((r) => {
      if (!active) return
      setRuntime(r)
      // 立刻同步一次 maximized 状态（用户在 runtime 就绪前如果点过最大化按钮也能纠正回来）
      void r.window.isMaximized().then((v) => {
        if (active) setIsMaximized(v)
      })
      // 注册 resize 监听
      void r.window.onResized(() => {
        if (!active) return
        void r.window.isMaximized().then((v) => {
          if (active) setIsMaximized(v)
        })
      }).then((fn) => {
        if (!active) { fn(); return }
        unlistenFn = fn
      })
      if (r.kind === 'tauri') {
        void import('@tauri-apps/api/window')
          .then(({ getCurrentWindow }) => getCurrentWindow().onCloseRequested(async (event) => {
            if (closingMainWindowRef.current) return
            event.preventDefault()
            closingMainWindowRef.current = true
            try {
              const { getAllWebviewWindows } = await import('@tauri-apps/api/webviewWindow')
              const windows = await getAllWebviewWindows()
              await Promise.all(
                windows
                  .filter(win => isManagedChildWindowLabel(win.label))
                  .map(win => win.close().catch(() => {}))
              )
            } catch (err) {
              console.warn('[App] close child windows failed:', err)
            }
            await r.window.close()
          }))
          .then((fn) => {
            if (!active) { fn(); return }
            closeUnlistenFn = fn
          })
          .catch(() => {})
      }
    })

    return () => {
      active = false
      unlistenFn?.()
      closeUnlistenFn?.()
    }
  }, [])

  const currentAgent = agents.find((agent) => agent.id === currentAgentId) || null
  const hasCurrentSessionMessages = useAppStore((state) => (
    Boolean(currentSession?.id && (state.sessions[currentSession.id]?.chatMessages?.length ?? 0) > 0)
  ))
  const resolveAgentName = (agentId?: string) => {
    if (!agentId) return '对方'
    return agents.find((agent) => agent.id === agentId)?.name || agentId
  }
  const currentWorkspaceName = currentSession?.title || currentAgent?.name || t('header.defaultWorkspace')
  const isDeepCollabMode = showCollabChat && Boolean(activeScene || existingCollabSessionId)
  // 2026-09-29：主聊面板可见性。停在议事厅页签但没打开协作时，主区域显示议事厅
  // 空态，不再漏出主聊残留——之前是"左边议事厅列表、右边主聊消息"的错位画面。
  // Chat 始终挂载（always-mount 纪律不变），只是 display:none。
  const showChatPanel = primaryView === 'companions'

  // 共创画布 V1：单聊与议事厅统一按 activeCanvasScopeKey 绑定，窄屏打开画布时自动收起侧栏让位
  const activeCanvasScopeKey = useMemo(() => {
    if (primaryView === 'companions') {
      return currentSession?.id ?? null
    }
    if (primaryView === 'roundtable' && isDeepCollabMode) {
      if (existingCollabSessionId) return existingCollabSessionId
      if (activeScene?.id) return `scene::${activeScene.id}`
    }
    return null
  }, [activeScene?.id, currentSession?.id, existingCollabSessionId, isDeepCollabMode, primaryView])

  const activeCanvasSessionId = useMemo(() => {
    if (primaryView === 'companions') return currentSession?.id ?? null
    if (primaryView === 'roundtable' && isDeepCollabMode) return existingCollabSessionId ?? null
    return null
  }, [currentSession?.id, existingCollabSessionId, isDeepCollabMode, primaryView])

  const activeCanvasScope = useCanvasStore((s) =>
    activeCanvasScopeKey ? (s.scopes[activeCanvasScopeKey] ?? EMPTY_CANVAS_SCOPE) : EMPTY_CANVAS_SCOPE,
  )

  const handleToggleActiveCanvas = useCallback(() => {
    if (!activeCanvasScopeKey) return
    useCanvasStore.getState().toggleCanvas(activeCanvasScopeKey)
  }, [activeCanvasScopeKey])
    || (primaryView !== 'roundtable' && !isDeepCollabMode)

  const cleanupCollabBucketKeys = (sessionId?: string, sceneId?: string) => {
    const keys = new Set<string>()
    if (sessionId) keys.add(sessionId)
    if (sceneId) keys.add(`scene::${sceneId}`)
    for (const key of keys) {
      abortStream(key)
      clearAllCollapseTimers(key)
      useCollabStreamStore.getState().removeBucket(key)
    }
  }

  const handleExitDeepCollab = () => {
    cleanupCollabBucketKeys(existingCollabSessionId, activeScene?.id)
    setShowCollabChat(false)
    setExistingCollabSessionId(undefined)
    setActiveCollabTitle(undefined)
    setActiveScene(null)
    // 留在当前视图（议事厅下展示议事厅空态，不再强行跳回单聊）
    // 清掉持久化的协作会话，刷新后不再恢复已关闭/删除的协作
    localStorage.removeItem(LAST_COLLAB_KEY)
    setRoundtableRefreshTick((t) => t + 1)
  }

  const handleCollabDeleted = (deletedSessionId?: string, deletedSceneId?: string) => {
    cleanupCollabBucketKeys(deletedSessionId, deletedSceneId)
    if (deletedSessionId) {
      setCollabSessionIds((prev) => {
        if (!prev.has(deletedSessionId)) return prev
        const next = new Set(prev)
        next.delete(deletedSessionId)
        return next
      })
      useAppStore.getState().setSessionLoading(deletedSessionId, false)
      if (localStorage.getItem(LAST_COLLAB_KEY) === deletedSessionId) {
        localStorage.removeItem(LAST_COLLAB_KEY)
      }
    }

    const matchesCurrent = Boolean(
      (deletedSessionId && existingCollabSessionId === deletedSessionId)
      || (deletedSceneId && activeScene?.id === deletedSceneId)
      || (!deletedSessionId && !deletedSceneId),
    )
    if (matchesCurrent) {
      cleanupCollabBucketKeys(existingCollabSessionId, activeScene?.id)
      setShowCollabChat(false)
      setExistingCollabSessionId(undefined)
      setActiveCollabTitle(undefined)
      setActiveScene(null)
      localStorage.removeItem(LAST_COLLAB_KEY)
    }
    setRoundtableRefreshTick((t) => t + 1)
  }

  const handleCollabRenamed = (sessionId: string, nextTitle: string) => {
    if (sessionId === existingCollabSessionId) {
      setActiveCollabTitle(nextTitle)
    }
  }

  const handlePrimaryViewChange = useCallback((next: PrimaryView) => {
    if (next === 'companions') {
      // 切回伙伴：不退出协作，让 CollabChat 在后台保持挂载（SSE 流继续）
      // 显式退出协作走 handleExitDeepCollab（CollabHeaderBar 的关闭/解散按钮 / Sidebar 切会话）
      setPrimaryView('companions')
      // 离开 settings：清掉跳转上下文（下次手动开设置回到默认 tab）
      setSettingsInitialTab(undefined)
      setSettingsFocusAgentId(null)
      return
    }
    if (next === 'settings') {
      // 切设置页：不退出协作（切回时状态还在），并关闭任何底部面板
      setShowMemory(false)
      setShowCron(false)
      setPrimaryView('settings')
      return
    }
    // 切换到议事厅：仅切视图，不改变当前 collab 状态
    setPrimaryView('roundtable')
    setSettingsInitialTab(undefined)
    setSettingsFocusAgentId(null)
  }, [])

  /** 创建新协作后立即跳转进去（议事厅 CollabLauncher / 单聊拉上会评审 onLaunched）
   *  后端 POST /social/scenes 同时建 session 并返回 session_id，前端直接用，无需 listSessions 反查
   */
  const handleSceneCreated = (scene: SceneInfo, sessionId?: string, titleOverride?: string) => {
    setExistingCollabSessionId(sessionId)
    setActiveCollabTitle(titleOverride || scene.title)
    setActiveScene(scene)
    setShowCollabChat(true)
    setPrimaryView('roundtable')
    setRoundtableRefreshTick((t) => t + 1)
    if (sessionId) localStorage.setItem(LAST_COLLAB_KEY, sessionId)
  }

  /** 会中拉专家进场后同步更新 activeScene 与左侧议事厅列表 */
  const handleCollabSceneUpdated = (updatedScene: SceneInfo) => {
    setActiveScene(updatedScene)
    setRoundtableRefreshTick((t) => t + 1)
  }

  /** 议事厅采纳方案后一键派去单聊执行（新建执行单聊或回到来源单聊，自动继承工作区） */
  const handleCouncilHandoffToChat = async (payload: CouncilHandoffPayload) => {
    let targetSession: Session | null = null
    if (payload.targetMode === 'source_session' && payload.sourceSessionId) {
      try {
        targetSession = await getSession(payload.sourceSessionId)
      } catch {
        targetSession = null
      }
    }

    if (!targetSession) {
      targetSession = await createSession(payload.taskTitle, payload.targetAgentId)
      if (payload.workspacePath) {
        await updateSessionWorkspace(targetSession.id, payload.workspacePath).catch(() => {})
      }
    }

    const effectiveAgentId = targetSession.agent_id || payload.targetAgentId
    if (effectiveAgentId) {
      setCurrentAgentId(effectiveAgentId)
    }
    persistAndSetSession(targetSession)
    setPendingChatHandoff({
      id: `handoff-${Date.now()}`,
      sessionId: targetSession.id,
      text: payload.taskBrief,
      autoSend: payload.autoSend,
    })
    setPrimaryView('companions')
    addToast({
      type: 'info',
      title: payload.autoSend ? tGlobal('shell.handoffSentTitle') : tGlobal('shell.handoffDraftTitle'),
      desc: `${resolveAgentName(effectiveAgentId)} · ${targetSession.title}`,
      icon: '✓',
      urgency: 'low',
      color: '#2e6b53',
    })
  }

  /** 从侧栏/议事厅/主聊重新打开协作会话 */
  const handleOpenCollabSession = useCallback(async (sessionId: string, metadata: Record<string, unknown>, title?: string) => {
    const sceneId = metadata.scene_id as string | undefined
    let matchedScene: SceneInfo | null = null
    if (sceneId) {
      try {
        const { scenes } = await getActiveScenes()
        matchedScene = scenes.find((item) => item.id === sceneId) || null
      } catch {
        matchedScene = null
      }
    }
    if (!matchedScene && metadata.scene_type === 'game') {
      matchedScene = {
        id: sceneId || sessionId,
        scene_type: 'game',
        title,
        participants: Array.isArray(metadata.participants)
          ? metadata.participants.filter((p): p is string => typeof p === 'string')
          : [],
        phase: 'opening',
        current_turn: 0,
        created_at: '',
        updated_at: '',
        shared_context: {
          game_type: typeof metadata.game_type === 'string' ? metadata.game_type : 'undercover',
          game_config: (metadata.game_config && typeof metadata.game_config === 'object') ? metadata.game_config : undefined,
        },
      }
    }
    setActiveScene(matchedScene)
    setExistingCollabSessionId(sessionId)
    setActiveCollabTitle(title)
    setShowCollabChat(true)
    setPrimaryView('roundtable')
    // 记住打开的协作会话：刷新/重启后自动回到协作界面（2026-09-29）
    localStorage.setItem(LAST_COLLAB_KEY, sessionId)
  }, [])

  // 稳定传给 memo(Sidebar) / memo(Chat) 的回调引用，避免顶层弹窗或窗口态变化穿透重渲染整个聊天树
  const agentsLatestRef = useRef(agents)
  agentsLatestRef.current = agents
  const openWorkshopLatestRef = useRef(openCharacterWorkshop)
  openWorkshopLatestRef.current = openCharacterWorkshop

  const handleSidebarSelectSession = useCallback((s: Session | null) => {
    persistAndSetSession(s)
    if (typeof window !== 'undefined' && window.innerWidth <= 768) setSidebarOpen(false)
    if (!s) return
    if (s.agent_id === 'default') {
      setCurrentAgentId('default')
      return
    }
    if (s.agent_id && agentsLatestRef.current.some((agent) => agent.id === s.agent_id)) {
      setCurrentAgentId(s.agent_id)
    }
  }, [persistAndSetSession])

  const handleSidebarSelectAgent = useCallback((agentId: string) => {
    setCurrentAgentId(agentId)
    persistAndSetSession(null)
    if (typeof window !== 'undefined' && window.innerWidth <= 768) setSidebarOpen(false)
  }, [persistAndSetSession])

  const handleSidebarOpenWorkshop = useCallback((mode: WorkshopMode, aid?: string) => {
    void openWorkshopLatestRef.current(mode, aid)
  }, [])

  const handleSidebarOpenExportImport = useCallback(() => {
    setExportImportOpen(true)
  }, [])

  const handleConsumeHandoff = useCallback((id: string) => {
    setPendingChatHandoff((prev) => (prev?.id === id ? null : prev))
  }, [])

  // 主工作台完成首帧 commit 后再让 index.html 内联开场幕平滑溶散，确保下方零空帧
  useEffect(() => {
    if (loading) return
    const splash = typeof window !== 'undefined' ? window.__LRY_SPLASH__ : undefined
    if (!splash) return
    let cancelled = false
    const raf1 = requestAnimationFrame(() => {
      if (cancelled) return
      requestAnimationFrame(() => {
        if (!cancelled) splash.dismiss()
      })
    })
    const fallback = window.setTimeout(() => {
      if (!cancelled) splash.dismiss()
    }, 120)
    return () => {
      cancelled = true
      cancelAnimationFrame(raf1)
      window.clearTimeout(fallback)
    }
  }, [loading])

  if (loading) {
    // 若 index.html 内联开场幕仍在屏幕前景，不再重复渲染第二套全屏 Loading，避免双重挂载跳闪
    if (typeof window !== 'undefined' && window.__LRY_SPLASH__?.isActive()) {
      return null
    }
    return <AppLoading />
  }

  return (
    <div className="app-layout app-layout--entering">
      {/* 全局事件 SSE 订阅（cron_fired 等跨 session toast） */}
      <GlobalEventStream agents={agents} />

      {/* ===== Shell：Rail 贯通整高，右侧包 top-bar + app-body ===== */}
      <div className="app-shell">
        <PrimaryRail
          view={primaryView}
          onChange={handlePrimaryViewChange}
          roundtableRunningCount={roundtableRunningCount}
          theme={theme}
          onToggleTheme={toggleTheme}
          onTopMouseDown={handleDragAreaMouseDown}
        />
        <div className="app-right">

      {/* ===== 第一层：全局顶栏（可拖拽 + 窗口控制）===== */}
      <header className="top-bar" onMouseDown={handleDragAreaMouseDown}>
        <div className="top-bar-left">
          {/* 拖拽区域（之前的 mobile hamburger 按钮已挪到 main-header 左上，桌面 mobile 同位置） */}
          <TopBarUpdateBadge />
        </div>

        <div className="top-bar-right">
          <DailyTokenBadge
            agents={agents}
            backendOnline={backendOnline}
            onOpenObservability={() => openObservabilitySettings('tokens')}
          />
          <div className="window-controls" data-tauri-drag-region={false}>
            {/* VSCode runtime 下显示 IDE 桥接状态 chip（其他 runtime 自动隐身）。
                inline 渲染（不用 portal），自然继承 .window-controls 的 flex 排版。 */}
            <IdeStatusBar />
            <button className="window-ctrl-btn" onClick={handleMinimize} title={t('window.minimize')}>
              <Minus size={14} strokeWidth={2} />
            </button>
            <button className="window-ctrl-btn" onClick={handleMaximize} title={isMaximized ? t('window.restore') : t('window.maximize')}>
              {isMaximized ? (
                <Copy size={13} strokeWidth={1.8} style={{ transform: 'scaleX(-1)' }} />
              ) : <Square size={13} strokeWidth={1.8} />}
            </button>
            <button className="window-ctrl-btn window-close-btn" onClick={handleClose} title={t('window.close')}>
              <CloseIcon size={14} strokeWidth={2} />
            </button>
          </div>
        </div>
      </header>

      {/* 后端崩溃自愈或非主聊视图离线状态条：避免与 Chat 内自带离线横幅重复叠放 */}
      {(backendCrashNotice || (!backendOnline && !showChatPanel)) && (
        <div className="backend-recovery-banner" role="status" aria-live="polite">
          <span className="backend-recovery-dot" aria-hidden="true" />
          <span className="backend-recovery-text">
            {backendCrashNotice || t('shell.backendOffline')}
          </span>
          <button
            type="button"
            className="backend-recovery-btn"
            onClick={() => { void handleManualBackendRecheck() }}
            disabled={recheckingBackend}
          >
            {recheckingBackend ? t('shell.rechecking') : t('shell.retryNow')}
          </button>
        </div>
      )}

      {/* ===== 第二层：侧边栏 + 主内容区（并排）=====
       *  关键：三种视图（companions / roundtable / settings）都"始终挂载"，
       *  仅用 display:none 切换。原因（用户 2026-05-14 反馈）：
       *    - Chat unmount → useChatSessionRuntime / SSE reader 引用丢，但 useAppStore
       *      仍在跑（"消息还在走"但本地态错位）
       *    - Sidebar unmount/remount → useEffect 重新 listSessions/syncAgents
       *      （"侧边栏好像又重新加载了一遍"）
       *    - Chat 首帧 useMemo 找不到匹配 agent → fallback agents[0]
       *      （"头像变成别人的"）
       *  类比 isDeepCollabMode 下 CollabChat 的 display:none 处理（line 811 注释）。 */}
      <div className="app-body">
        {/* Drawer backdrop：仅 mobile + drawer open 时可见（CSS @media 控制）。
            桌面下 display: none（CSS），DOM 在但零渲染开销。点击关闭 drawer。
            命名跟 .sidebar-wrapper 配套，统一 sidebar-* 前缀。 */}
        <div
          className={`sidebar-drawer-backdrop ${sidebarOpen ? 'sidebar-open' : ''}`}
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />

        {/* companions 视图 sidebar：always mounted。
            wrapper 用 className 控制 mobile drawer 行为：
              - 桌面：display: contents（透明 wrapper，sidebar 直接作为 .app-body flex child）
              - mobile：display: block + position: fixed + transform，整个 wrapper 滑入滑出 */}
        <div
          className={`sidebar-wrapper ${sidebarOpen ? 'sidebar-open' : ''}`}
          data-view-active={primaryView === 'companions'}
          style={primaryView === 'companions' ? undefined : { display: 'none' }}
        >
          <Sidebar
            currentSession={currentSession}
            currentAgentId={currentAgentId}
            activeCollabSessionId={isDeepCollabMode ? existingCollabSessionId : undefined}
            agents={agents}
            initialSessions={initialSessions}
            onAgentsChange={setAgents}
            onSelectSession={handleSidebarSelectSession}
            onSelectAgent={handleSidebarSelectAgent}
            runningSessionIds={runningSessionIds}
            onOpenWorkshop={handleSidebarOpenWorkshop}
            onOpenCollab={handleOpenCollabSession}
            onOpenExportImport={handleSidebarOpenExportImport}
          />
        </div>

        {/* roundtable 视图：首次进入才 lazy mount，之后保持挂载用 display 切换。 */}
        {roundtableEverMounted && (
          <div
            className={`sidebar-wrapper ${sidebarOpen ? 'sidebar-open' : ''}`}
            data-view-active={primaryView === 'roundtable'}
            style={primaryView === 'roundtable' ? undefined : { display: 'none' }}
          >
            <Suspense fallback={primaryView === 'roundtable' ? <LazyFeatureFallback label={t('shell.loadingRoundtable')} /> : null}>
              <RoundtableList
                agents={agents}
                activeCollabSessionId={isDeepCollabMode ? existingCollabSessionId : undefined}
                isActive={primaryView === 'roundtable'}
                refreshSignal={roundtableRefreshTick}
                runningSessionIds={runningSessionIds}
                onOpenCollab={handleOpenCollabSession}
                onCollabCreated={handleSceneCreated}
                onCollabDeleted={handleCollabDeleted}
                onCollabRenamed={handleCollabRenamed}
              />
            </Suspense>
          </div>
        )}

        {/* settings 视图：首次进入才 lazy mount，之后保持挂载用 display 切换 */}
        {settingsEverMounted && (
          <Suspense fallback={primaryView === 'settings' ? <LazyFeatureFallback label={t('shell.loadingSettings')} /> : null}>
            <div
              style={{
                display: primaryView === 'settings' ? 'contents' : 'none',
              }}
            >
              <SettingsView
                initialTab={settingsInitialTab}
                initialTabNonce={settingsTabNonce}
                observabilitySubTab={observabilitySubTab}
                auxSubTab={auxSubTab}
                focusAgentId={settingsFocusAgentId}
                activeSessionId={currentSession?.id ?? null}
              />
            </div>
          </Suspense>
        )}

        {/* 主内容区（Chat / CollabChat）：always mounted；settings 模式 display:none */}
        <div
          className="main-area"
          style={primaryView === 'settings' ? { display: 'none' } : undefined}
        >
          {/* 第三层：主内容区头栏（功能按钮）—— 协作模式不渲染，CollabHeaderBar 自带完整头部
           *  切换伙伴视图时即使处于 deep collab 也显示单聊主头，因为此时主可见面板是 Chat
           *  2026-09-29：议事厅页签 + 无活跃协作时也不渲染（主区域显示议事厅空态） */}
          {showChatPanel && (
          <div className="main-header">
            <div className="main-header-status">
              {/* Sidebar 切换按钮 — 桌面 mobile 同位置同行为：
                  桌面：sidebar 280px ↔ display:none（main-area 占满），
                  mobile：drawer overlay 滑入 ↔ 完全隐藏。
                  跟 ChatGPT / Claude / Cursor 一致放在 main-header 左上。
                  图标按当前状态切：展开时 Close 图标提示"点我收起"，反之亦然。 */}
              <button
                type="button"
                className="sidebar-toggle-btn"
                onClick={() => setSidebarOpen((v) => !v)}
                aria-label={sidebarOpen ? t('header.collapseSidebar') : t('header.expandSidebar')}
                title={sidebarOpen ? t('header.collapseSidebar') : t('header.expandSidebar')}
              >
                {sidebarOpen ? <PanelLeftClose size={17} strokeWidth={1.8} /> : <PanelLeftOpen size={17} strokeWidth={1.8} />}
              </button>
              <div className="workspace-pill workspace-pill-main">
                <span>{currentWorkspaceName}</span>
              </div>
            </div>

            <div className="main-header-actions" data-tauri-drag-region={false}>
              {hasCurrentSessionMessages && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setChatToCouncilOpen(true)}
                  title={t('header.sendToCouncilTitle')}
                  aria-label={t('header.sendToCouncilAria')}
                >
                  <UsersRound size={16.5} strokeWidth={1.8} />
                </button>
              )}
              <button
                type="button"
                className={`icon-btn ${showMemory ? 'active' : ''}`}
                onClick={() => { void openMemoryBrowser(currentAgentId || undefined) }}
                title={t('header.memoryBrowser')}
                aria-label={t('header.memoryBrowser')}
              >
                <BookOpen size={17} />
              </button>
              <button
                type="button"
                className={`icon-btn ${showCron ? 'active' : ''}`}
                onClick={() => { setShowCron(!showCron); setShowMemory(false) }}
                title={t('header.cronJobs')}
                aria-label={t('header.cronJobs')}
              >
                <Clock size={17} />
              </button>
              {activeCanvasScopeKey && (
                <>
                  <span className="canvas-header-divider" aria-hidden="true" />
                  <button
                    type="button"
                    className={`icon-btn canvas-toggle-btn ${activeCanvasScope.open ? 'active' : ''}`}
                    onClick={handleToggleActiveCanvas}
                    title={activeCanvasScope.open ? t('canvas.header.collapse') : t('canvas.header.expand')}
                    aria-label={activeCanvasScope.open ? t('canvas.header.collapse') : t('canvas.header.expand')}
                  >
                    {activeCanvasScope.open ? (
                      <PanelRightClose size={17} strokeWidth={1.8} />
                    ) : (
                      <PanelRightOpen size={17} strokeWidth={1.8} />
                    )}
                    {!activeCanvasScope.open && activeCanvasScope.artifacts.length > 0 && (
                      <span className="canvas-toggle-badge">
                        {activeCanvasScope.artifacts.length > 99 ? '99+' : activeCanvasScope.artifacts.length}
                      </span>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>
          )}

          {/* 聊天主内容
           *  关键：CollabChat 在 isDeepCollabMode 时始终挂载，以保证切到伙伴视图后
           *  SSE 流、bubbles、思考链继续在后台运行；切回议事厅能看到实时进度。
           *  只用 CSS 隐藏（display:none），不 unmount；否则 fetch reader 会被 GC，流断。 */}
          {isDeepCollabMode && (
            <Suspense fallback={<LazyFeatureFallback label={t('shell.loadingCollab')} />}>
              <div
                className="collab-main-shell"
                style={primaryView === 'roundtable' ? undefined : { display: 'none' }}
              >
                <CollabChat
                  scene={activeScene || undefined}
                  agents={agents}
                  onClose={handleExitDeepCollab}
                  onDismissed={handleCollabDeleted}
                  onSceneUpdated={handleCollabSceneUpdated}
                  onHandoffToChat={handleCouncilHandoffToChat}
                  existingSessionId={existingCollabSessionId}
                  sessionTitle={activeCollabTitle}
                  backendOnline={backendOnline}
                  embedded
                  sidebarOpen={sidebarOpen}
                  onToggleSidebar={() => setSidebarOpen((v) => !v)}
                  onSessionResolved={(resolvedSid) => {
                    setExistingCollabSessionId(resolvedSid)
                    try {
                      localStorage.setItem(LAST_COLLAB_KEY, resolvedSid)
                    } catch { /* ignore */ }
                  }}
                />
              </div>
            </Suspense>
          )}
          {/* Chat 主聊天：always mounted；切到议事厅 + 深度协作模式时仅 display:none 隐藏。
           *  bug 修复（2026-05-23）：原写法用条件渲染（mount/unmount）切换 Chat，导致
           *  单聊正在跑时切去深度协作议事厅再切回，Chat 内部 isLoading / sessionAbortMapRef /
           *  sessionLoadingMapRef 全丢，停止按钮永久消失，无法终止当前任务。
           *  跟 CollabChat 在 isDeepCollabMode 模式下的 display:none 处理对称（line 923-940），
           *  并与 line 711-719 注释的"三种视图都始终挂载"纪律一致。
           *
           *  P1.6 决策（2026-05-23 架构重构后）：保留 always-mount。
           *  虽然 P1.1-1.4b 把 loading / messageMeta / streamRegistry / externalStreamMessageIds /
           *  timelineMarkers 全部迁到 useAppStore + module-level，理论上 Chat unmount/remount
           *  不再丢状态，可以恢复条件渲染。但仍保留 always-mount，原因：
           *    1) 切换更快（无 React reconciliation / re-mount 开销）
           *    2) 多个长任务并发时保持局部状态连续性
           *  架构决策文档：docs/architecture_spec.md */}
          <div
            className="chat-main-shell"
            style={showChatPanel
              ? { flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, overflow: 'hidden' }
              : { display: 'none' }}
          >
            <Chat
              ref={chatRef}
              currentSession={currentSession}
              currentAgentId={currentAgentId}
              backendOnline={backendOnline}
              agents={agents}
              userTitle={config?.user?.title}
              onSessionCreated={persistAndSetSession}
              onLoadingChange={handleLoadingChange}
              pendingHandoff={pendingChatHandoff}
              onConsumeHandoff={handleConsumeHandoff}
            />
          </div>

          {/* 议事厅空态：停在议事厅页签但没打开协作时占住主区域，避免"左议事厅列表 +
              右主聊残留消息"的错位画面（2026-09-29）。发起入口在左侧列表头部。 */}
          {primaryView === 'roundtable' && !isDeepCollabMode && (
            <div className="roundtable-empty-main">
              <Suspense fallback={null}>
                <CollabEmptyState
                  title={t('shell.roundtableEmptyTitle')}
                  description={t('shell.roundtableEmptyDesc')}
                  tip={t('shell.roundtableEmptyTip')}
                />
              </Suspense>
            </div>
          )}
        </div>

        {/* 右侧共创画布：单聊与议事厅共享容器，平时关闭 0 占位，打开时不强制收起左侧边栏 */}
        {primaryView !== 'settings' && activeCanvasScopeKey && (
          <CoCreationCanvas
            scopeKey={activeCanvasScopeKey}
            sessionId={activeCanvasSessionId}
            agents={agents}
            isCouncil={primaryView === 'roundtable'}
            sidebarOpen={sidebarOpen}
            hasExternalToggle
          />
        )}
      </div>
        </div>{/* /app-right */}
      </div>{/* /app-shell */}

      {/* 记忆面板 */}
      {showMemory && (
        <Suspense fallback={<LazyFeatureFallback label={t('shell.loadingMemory')} />}>
          <MemoryPanel
            onClose={() => setShowMemory(false)}
            agentId={currentAgentId || undefined}
            agents={agents}
            currentSessionId={currentSession?.id}
            initialTab={memoryInitialTab}
            initialTabNonce={memoryTabNonce}
          />
        </Suspense>
      )}

      {/* 定时任务面板（cron）— 优先用 session.agent_id（chat 主路径走的就是它），
          否则 fallback 到 currentAgentId state（用户主动选 agent 时同步）*/}
      {showCron && (
        <Suspense fallback={<LazyFeatureFallback label={t('shell.loadingCron')} />}>
          <CronJobsPanel
            agentId={currentSession?.agent_id || currentAgentId || 'default'}
            onClose={() => setShowCron(false)}
          />
        </Suspense>
      )}

      {/* 角色工坊：仅在打开时才按需加载挂载 */}
      {workshopOpen && (
        <Suspense fallback={null}>
          <CharacterWorkshop
            open={workshopOpen}
            onClose={() => setWorkshopOpen(false)}
            mode={workshopMode}
            agentId={workshopAgentId}
            onOpenMemoryBrowser={(aid, tab) => {
              void openMemoryBrowser(aid, tab)
            }}
            onAgentCreated={(newId) => {
              // 刷新 agents 列表
              syncAgentsFromBackend().then(setAgents).catch(() => {})
              setCurrentAgentId(newId)
            }}
            onAgentUpdated={() => {
              // 刷新 agents 列表
              syncAgentsFromBackend().then(setAgents).catch(() => {})
            }}
          />
        </Suspense>
      )}

      {/* 外部智能体角色编辑弹窗：从侧边栏直达，无需切去设置页 */}
      {acpEditModal && (
        <Suspense fallback={null}>
          <AcpRoleEditorModal
            open
            engines={acpEditModal.engines}
            presets={acpEditModal.presets}
            editingRole={acpEditModal.editingRole}
            onClose={() => setAcpEditModal(null)}
            onSaved={() => {
              syncAgentsFromBackend().then(setAgents).catch(() => {})
              setAcpEditModal(null)
            }}
            onEngineUpdated={(updated) => {
              setAcpEditModal((prev) =>
                prev
                  ? {
                      ...prev,
                      engines: prev.engines.map((e) => (e.id === updated.id ? updated : e)),
                    }
                  : null,
              )
            }}
          />
        </Suspense>
      )}

      {/* 数据导入/导出弹窗：仅在打开时才按需加载挂载 */}
      {exportImportOpen && (
        <Suspense fallback={null}>
          <ExportImportDialog
            open={exportImportOpen}
            onClose={() => {
              setExportImportOpen(false)
              // 导入可能改了角色列表，刷新一下
              syncAgentsFromBackend().then(setAgents).catch(() => {})
            }}
          />
        </Suspense>
      )}

      {/* 单聊 → 议事厅拉上会评审弹窗：仅打开时按需加载 */}
      {chatToCouncilOpen && (
        <Suspense fallback={null}>
          <ChatToCouncilModal
            open={chatToCouncilOpen}
            onClose={() => setChatToCouncilOpen(false)}
            agents={agents}
            currentAgentId={currentAgentId}
            currentSession={currentSession}
            messages={useAppStore.getState().sessions[currentSession?.id || '']?.chatMessages ?? []}
            onLaunched={handleSceneCreated}
          />
        </Suspense>
      )}

      {/* 全局版本升级提示弹窗：仅触发升级弹窗时按需加载 */}
      <LazyUpdateModalGate />

      {/* 全局 Ctrl+K 超级命令面板：仅呼出时按需加载，平时零像素占位 */}
      {commandPaletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={commandPaletteOpen}
            onClose={() => setCommandPaletteOpen(false)}
            agents={agents}
            currentAgentId={currentAgentId}
            theme={theme}
            sidebarOpen={sidebarOpen}
            onSelectSession={handleSidebarSelectSession}
            onOpenCollab={handleOpenCollabSession}
            onSelectAgent={handleSidebarSelectAgent}
            onNewChatForCurrentAgent={() => {
              setPrimaryView('companions')
              persistAndSetSession(null)
            }}
            onChangePrimaryView={handlePrimaryViewChange}
            onOpenSettingsTab={(tab) => {
              setSettingsInitialTab(tab)
              setSettingsTabNonce((n) => n + 1)
              setSettingsFocusAgentId(null)
              setShowMemory(false)
              setShowCron(false)
              setPrimaryView('settings')
            }}
            onToggleTheme={toggleTheme}
            onToggleSidebar={() => setSidebarOpen((v) => !v)}
            onOpenMemory={() => { void openMemoryBrowser(currentAgentId || undefined) }}
            onOpenToolStats={() => openObservabilitySettings('tokens')}
            onOpenCron={() => { setShowCron(true); setShowMemory(false) }}
            onOpenWorkshopCreate={() => { void openCharacterWorkshop('create') }}
            onOpenExportImport={() => setExportImportOpen(true)}
            onOpenChatToCouncil={() => setChatToCouncilOpen(true)}
          />
        </Suspense>
      )}
    </div>
  )
}

// 用 ToastProvider 与 UpdaterProvider 包裹
export default function App() {
  return (
    <ToastProvider>
      <UpdaterProvider>
        <AppInner />
      </UpdaterProvider>
    </ToastProvider>
  )
}
