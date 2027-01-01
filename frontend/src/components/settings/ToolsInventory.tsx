import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  Loader2,
  Lock,
  Plus,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  Users,
  Wrench,
  X,
  Zap,
} from 'lucide-react'
import ToolInspectIcon from '../icons/ToolInspectIcon'
import {
  getToolsInventory,
  setAgentAllowedTools,
  setAgentDeferredTools,
  setAgentToolPreset,
  setToolDescription,
  toggleDevMode,
  type AgentInventoryItem,
  type DeferredToolsMode,
  type ToolInventoryItem,
  type ToolPreset,
  type ToolSource,
  type ToolsInventoryResponse,
} from '../../api/toolsInventory'
import { getAvatarSrc, getAvatarFallback } from '../avatarUtils'
import { useConfirmDialog } from '../ConfirmDialog'
import { useI18n, t as tGlobal } from '../../i18n'

/** 工具来源的中文显示名（分组标题 / 过滤 pill / 详情页共用） */
const SOURCE_LABEL: Record<ToolSource, string> = { get builtin() { return tGlobal('settingsCore.tools.sourceBuiltin') }, ide: 'IDE', mcp: 'MCP' }

/** 角色实际首轮发送的 token 估算（延迟加载生效时按首轮实际值计，避免把 200+ 已折叠 MCP 误报成超标） */
function getEffectiveTokens(a: AgentInventoryItem): number {
  if (a.deferred_active && typeof a.initial_approx_tokens === 'number') {
    return a.initial_approx_tokens
  }
  return a.approx_tokens
}

function getMcpServerName(tool: ToolInventoryItem): string {
  if (tool.mcp_server) return tool.mcp_server
  if (tool.name.startsWith('mcp__')) {
    const parts = tool.name.split('__')
    return parts[1] || 'unknown'
  }
  return 'unknown'
}

/** Token 预算警戒线（粗估）。超过 → hero 显示警告 */
const TOKEN_WARN = 8000
const TOKEN_DANGER = 12000
/** 进入开发者模式的隐藏手势：连续点击 「内置」 stat N 次 */
const DEV_GESTURE_CLICKS = 5
/** 两次点击间最大间隔（ms），超过则计数清零 */
const DEV_GESTURE_TIMEOUT_MS = 1500
/** 容器宽度阈值：小于此值时左右两栏改竖排堆叠 */
const NARROW_THRESHOLD_PX = 720

/**
 * 观察元素宽度是否窄于阈值（用于响应式左右两栏 <=> 上下堆叠切换）。
 *
 * 为什么不用 CSS media query：组件嵌在 settings-tab-content 里，
 * 父容器宽度跟 viewport 宽度不是线性关系（viewport 1200 但 tabs 栏占 220 → 容器 980）。
 * 用 ResizeObserver 观察容器本身宽度才精准。
 */
function useNarrow(
  ref: React.RefObject<HTMLElement | null>,
  threshold = NARROW_THRESHOLD_PX,
): boolean {
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0
      setNarrow(w < threshold)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [ref, threshold])
  return narrow
}

/**
 * 设置 → 工具。
 *
 * 视图：
 * - 按角色（默认）：左角色列表 / 右角色工具配置面板——档位预设（极简/全开）一键切换，
 *   或自定义白名单逐个勾选（一次性圈一批工具给该角色）
 * - 按工具：左工具列表（按名称/描述搜索） / 右工具详情（description、schema、哪些角色启用）
 *
 * 档位预设定义在后端 backend.tool_presets（单一事实源），前端只渲染不重复实现；
 * 自定义白名单才是逐工具勾选。两种配置都直接影响该角色 prompt 的 token 占用。
 *
 * Dev mode（env LIURUYAN_DEV_MODE=1 启用）：
 * - 工具详情面板出现「编辑 description」按钮
 * - 写入 data/tool_overrides.json，立即生效到后续 LLM 调用
 * - 普通模式下后端 PUT /tools/inventory/{name}/description 返 403
 */
export default function ToolsInventory() {
  const { t: tr } = useI18n()
  const [data, setData] = useState<ToolsInventoryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  // Tauri webview 不支持 window.confirm，统一走自定义对话框
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()
  // 视图模式持久化：切到别的设置 tab 再回来不重置
  const [viewMode, setViewMode] = useState<'tools' | 'agents'>(() => {
    try {
      return localStorage.getItem('toolsInventory.viewMode') === 'tools' ? 'tools' : 'agents'
    } catch {
      return 'agents'
    }
  })
  useEffect(() => {
    try { localStorage.setItem('toolsInventory.viewMode', viewMode) } catch { /* ignore */ }
  }, [viewMode])
  // 按角色列表的预算筛选：全部 / 超标 / 偏高（hero 的紧凑提示一键切入）
  const [agentFilter, setAgentFilter] = useState<'all' | 'danger' | 'warn'>('all')
  // 点击 5 次进 dev 手势状态
  const [clickCount, setClickCount] = useState(0)
  const [devToggleErr, setDevToggleErr] = useState<string | null>(null)
  const [devFlash, setDevFlash] = useState<string | null>(null)
  // 用 ref 持久化 timer id，避免 re-render 把 let 变量重置丢失旧 timer 引用
  const gestureTimerRef = useRef<number | null>(null)
  useEffect(() => {
    return () => {
      if (gestureTimerRef.current !== null) window.clearTimeout(gestureTimerRef.current)
    }
  }, [])

  const refresh = async () => {
    setLoading(true)
    setErr(null)
    try {
      const payload = await getToolsInventory()
      setData(payload)
    } catch (exc) {
      setErr(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (loading && !data) {
    return (
      <div className="settings-permissions">
        <div className="settings-permissions-loading">
          <Loader2 size={14} className="spin" /> {tr('settingsCore.tools.loading')}
        </div>
      </div>
    )
  }

  if (err && !data) {
    return (
      <div className="settings-permissions">
        <div className="settings-permissions-load-err">
          <AlertCircle size={14} /> {err}
          <button type="button" className="guardian-bar-btn" onClick={refresh}>{tr('settingsCore.common.retry')}</button>
        </div>
      </div>
    )
  }

  if (!data) return null

  // 全局预算警告：按实际首轮发送估算判定（已开启延迟加载的角色不再误报 10万+ 红警）
  const overBudgetAgents = data.agents.filter((a) => getEffectiveTokens(a) > TOKEN_WARN)
  const dangerAgents = data.agents.filter((a) => getEffectiveTokens(a) > TOKEN_DANGER)

  const devState = data.dev_mode_state

  // 点击“内置” stat 进 dev。env 已开 不需手势。
  const handleSecretClick = async () => {
    if (devState.via_env) return // env 开后手势无义
    if (devState.enabled) return // 已开不重复触发
    setDevToggleErr(null)
    if (gestureTimerRef.current !== null) {
      window.clearTimeout(gestureTimerRef.current)
      gestureTimerRef.current = null
    }
    const next = clickCount + 1
    setClickCount(next)
    if (next >= DEV_GESTURE_CLICKS) {
      setClickCount(0)
      try {
        await toggleDevMode(true)
        await refresh()
        // 不弹任何成功提示——dev banner 自然出现就是确认
      } catch (exc) {
        setDevToggleErr(exc instanceof Error ? exc.message : String(exc))
      }
      return
    }
    gestureTimerRef.current = window.setTimeout(() => {
      setClickCount(0)
      gestureTimerRef.current = null
    }, DEV_GESTURE_TIMEOUT_MS)
  }

  const handleExitDev = async () => {
    if (!devState.can_toggle_off) return
    const ok = await askConfirm(
      tr('settingsCore.tools.exitDevBtn'),
      tr('settingsCore.tools.exitDevMessage'),
      'warning',
      tr('settingsCore.tools.exitDevConfirm'),
    )
    if (!ok) return
    setDevToggleErr(null)
    try {
      await toggleDevMode(false)
      await refresh()
      setDevFlash(tr('settingsCore.tools.exitedDevFlash'))
      window.setTimeout(() => setDevFlash(null), 2500)
    } catch (exc) {
      setDevToggleErr(exc instanceof Error ? exc.message : String(exc))
    }
  }

  return (
    <div className="settings-permissions" style={{ display: 'flex', flexDirection: 'column' }}>
      {/* ======= Hero ======= */}
      <header
        className="settings-permissions-hero"
        style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}
      >
        <div className="settings-permissions-hero-icon">
          <ToolInspectIcon size={20} />
        </div>
        {/* flex-basis 360 让窗口较窄时 stats wrap 到下一行（默认 min-width:0 会让 text 一直挤压 stats） */}
        <div className="settings-permissions-hero-text" style={{ flex: '1 1 360px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 4 }}>
            <h2 style={{ margin: 0 }}>{tr('settingsCore.tools.title')}</h2>
            {(overBudgetAgents.length > 0 || dangerAgents.length > 0) && (
              <BudgetNotice
                dangerCount={dangerAgents.length}
                warnCount={overBudgetAgents.length - dangerAgents.length}
                onFocusDanger={() => {
                  setViewMode('agents')
                  setAgentFilter('danger')
                }}
              />
            )}
          </div>
          <p>
            {tr('settingsCore.tools.subtitle')}
          </p>
          {devToggleErr && (
            <div style={{ ...errorBannerStyle, marginTop: 8, marginBottom: 0 }}>
              <AlertCircle size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
              {devToggleErr}
            </div>
          )}
          {devFlash && (
            <div
              style={{
                marginTop: 8,
                padding: '6px 10px',
                fontSize: 12.5,
                border: '1px solid #2e9e5f',
                borderRadius: 6,
                background: 'rgba(46,158,95,0.10)',
                color: '#2e9e5f',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Check size={13} /> {devFlash}
            </div>
          )}
          {devState.enabled && (
            <div
              style={{
                marginTop: 8,
                padding: '6px 10px',
                fontSize: 12.5,
                border: '1px solid #b58900',
                borderRadius: 6,
                background: 'rgba(181,137,0,0.10)',
                color: '#b58900',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <ShieldAlert size={13} />
              <span>
                <strong>{tr('settingsCore.tools.devModeActive')}</strong>
                {devState.via_env ? '（env LIURUYAN_DEV_MODE）' : tr('settingsCore.tools.devModeViaGesture')}
                {tr('settingsCore.tools.devModeToolsHint')}
              </span>
              {devState.can_toggle_off && (
                <button
                  type="button"
                  onClick={handleExitDev}
                  style={{
                    padding: '2px 8px',
                    fontSize: 11.5,
                    border: '1px solid #b58900',
                    borderRadius: 6,
                    background: 'transparent',
                    color: '#b58900',
                    cursor: 'pointer',
                  }}
                >
                  {tr('settingsCore.tools.exitDevBtn')}
                </button>
              )}
            </div>
          )}
        </div>
        <div
          className="settings-permissions-hero-stats"
          style={{
            // flex: '0 0 auto' = 不 shrink，保持自然宽度；
            // 宽度不够时与 text 同在一行 → wrap 到下一行。
            // 不要用 '0 1 auto'，那会只挤压不换行。
            flex: '0 0 auto',
            flexWrap: 'wrap',
            justifyContent: 'flex-end',
          }}
        >
          <Stat label={tr('settingsCore.tools.statTotal')} value={data.totals.total} />
          <Stat
            label={tr('settingsCore.tools.sourceBuiltin')}
            value={data.totals.builtin}
            onClick={devState.enabled || devState.via_env ? undefined : handleSecretClick}
          />
          <Stat label="IDE" value={data.totals.ide} />
          <Stat label="MCP" value={data.totals.mcp} />
        </div>
      </header>

      {/* ======= 视图切换 ======= */}
      <div
        style={{
          display: 'flex',
          gap: 4,
          padding: '8px 16px 0',
          borderBottom: '1px solid var(--border-color)',
        }}
      >
        <ViewModeTab
          active={viewMode === 'agents'}
          onClick={() => setViewMode('agents')}
          icon={<Users size={13} />}
          label={tr('settingsCore.tools.viewByAgent')}
        />
        <ViewModeTab
          active={viewMode === 'tools'}
          onClick={() => setViewMode('tools')}
          icon={<Wrench size={13} />}
          label={tr('settingsCore.tools.viewByTool')}
        />
      </div>

      {/* ======= 主体 ======= */}
      {viewMode === 'tools' ? (
        <ToolsView data={data} onMutated={refresh} />
      ) : (
        <AgentsView
          data={data}
          onMutated={refresh}
          filter={agentFilter}
          onFilterChange={setAgentFilter}
        />
      )}
      {confirmDialog}
    </div>
  )
}

// ============================================================
// Hero 组件
// ============================================================

function Stat({
  label,
  value,
  onClick,
}: {
  label: string
  value: number | string
  onClick?: () => void
}) {
  // 即使有 onClick 也不给 cursor:pointer / hover / outline〔进入 dev 手势需要隐蔽，
  // 与普通 stat 视觉上不可区别〕
  return (
    <div
      className="settings-permissions-stat"
      onClick={onClick}
      style={onClick ? { userSelect: 'none' } : undefined}
    >
      <span className="settings-permissions-stat-value">{value}</span>
      <span className="settings-permissions-stat-label">{label}</span>
    </div>
  )
}

/** 标题行右侧的紧凑预算提示：只报数量，不占版面；点「只看超标」去按角色列表筛 */
function BudgetNotice({
  dangerCount,
  warnCount,
  onFocusDanger,
}: {
  dangerCount: number
  warnCount: number
  onFocusDanger: () => void
}) {
  const { t: tr } = useI18n()
  const danger = dangerCount > 0
  return (
    <div
      style={{
        padding: '2px 10px',
        fontSize: 11.5,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
        border: `1px solid ${danger ? '#e5484d' : '#d99e2b'}`,
        borderRadius: 6,
        background: danger ? 'rgba(229,72,77,0.10)' : 'rgba(217,158,43,0.10)',
        color: danger ? '#e5484d' : '#9c6b00',
      }}
    >
      <AlertTriangle size={12} style={{ flexShrink: 0 }} />
      <span>
        {tr('settingsCore.tools.budgetPrefix')}{danger && <strong>{tr('settingsCore.tools.budgetDanger', { count: dangerCount })}</strong>}
        {danger && warnCount > 0 && '、'}
        {warnCount > 0 && <span>{tr('settingsCore.tools.budgetWarn', { count: warnCount })}</span>}
      </span>
      <button
        type="button"
        onClick={onFocusDanger}
        style={{
          padding: '1px 8px',
          fontSize: 11,
          border: '1px solid currentColor',
          borderRadius: 10,
          background: 'transparent',
          color: 'inherit',
          cursor: 'pointer',
        }}
      >
        {tr('settingsCore.tools.budgetFocusDanger')}
      </button>
    </div>
  )
}

function ViewModeTab({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean
  onClick: () => void
  icon: React.ReactNode
  label: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '8px 14px',
        fontSize: 13.5,
        border: 'none',
        borderBottom: active ? '2px solid var(--primary-color)' : '2px solid transparent',
        background: 'transparent',
        color: active ? 'var(--primary-color)' : 'var(--text-secondary)',
        cursor: 'pointer',
        fontWeight: active ? 600 : 400,
      }}
    >
      {icon}
      {label}
    </button>
  )
}

// ============================================================
// 按工具看视图
// ============================================================

function ToolsView({
  data,
  onMutated,
}: {
  data: ToolsInventoryResponse
  onMutated: () => Promise<void> | void
}) {
  const { t: tr } = useI18n()
  const sectionRef = useRef<HTMLElement>(null)
  const narrow = useNarrow(sectionRef)
  const [query, setQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState<'all' | ToolSource>('all')
  const [selectedName, setSelectedName] = useState<string | null>(
    data.tools.length > 0 ? data.tools[0].name : null,
  )

  // 当前选中工具消失（被 MCP 注销等）→ 重新选第一个
  useEffect(() => {
    if (selectedName && !data.tools.some((t) => t.name === selectedName)) {
      setSelectedName(data.tools[0]?.name ?? null)
    }
  }, [data.tools, selectedName])

  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase()
    return data.tools.filter((t) => {
      if (sourceFilter !== 'all' && t.source !== sourceFilter) return false
      if (!q) return true
      return t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)
    })
  }, [data.tools, query, sourceFilter])

  const grouped = useMemo(() => {
    const g: Record<ToolSource, ToolInventoryItem[]> = { builtin: [], ide: [], mcp: [] }
    for (const t of filteredTools) g[t.source].push(t)
    return g
  }, [filteredTools])

  const selectedTool = useMemo(
    () => data.tools.find((t) => t.name === selectedName) ?? null,
    [data.tools, selectedName],
  )

  return (
    <section
      ref={sectionRef}
      style={{
        display: 'flex',
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        gap: 12,
        padding: '12px 16px',
        // narrow: 竖排堆叠 + 整体滚动；wide: 横排 + 两栏各自内滚
        flexDirection: narrow ? 'column' : 'row',
        overflow: narrow ? 'auto' : 'hidden',
      }}
    >
      <aside
        style={{
          // 宽屏：左侧固定 320 可压到 200；窄屏：100% 宽 + 高度上限
          flex: narrow ? '0 0 auto' : '0 1 320px',
          width: narrow ? '100%' : undefined,
          minWidth: narrow ? 0 : 200,
          maxHeight: narrow ? '42vh' : undefined,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--border-color)',
          borderRadius: 8,
          background: 'var(--bg-secondary, #fafafa)',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '10px 10px 6px', borderBottom: '1px solid var(--border-color)' }}>
          <div style={{ position: 'relative' }}>
            <Search
              size={13}
              style={{
                position: 'absolute',
                left: 8,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-secondary)',
              }}
            />
            <input
              type="text"
              placeholder={tr('settingsCore.tools.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={searchInputStyle}
            />
          </div>
          <div style={{ display: 'flex', gap: 4, marginTop: 6 }}>
            {(['all', 'builtin', 'ide', 'mcp'] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setSourceFilter(s)}
                style={pillStyle(sourceFilter === s)}
              >
                {s === 'all' ? tr('settingsCore.common.all') : SOURCE_LABEL[s]}
              </button>
            ))}
          </div>
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
          {(['builtin', 'ide', 'mcp'] as ToolSource[]).map((src) => {
            const items = grouped[src]
            if (items.length === 0) return null
            return (
              <div key={src}>
                <div style={listGroupHeaderStyle}>{SOURCE_LABEL[src]} · {items.length}</div>
                {items.map((t) => (
                  <button
                    key={t.name}
                    type="button"
                    onClick={() => setSelectedName(t.name)}
                    style={listItemStyle(selectedName === t.name)}
                  >
                    <span style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0, wordBreak: 'break-all' }}>
                      {t.is_overridden && (
                        <Edit3 size={11} style={{ color: '#b58900', flexShrink: 0 }} aria-label={tr('settingsCore.tools.overriddenAria')} />
                      )}
                      {t.name}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--text-tertiary, #888)', flexShrink: 0, marginLeft: 4 }}>~{t.approx_tokens}t</span>
                  </button>
                ))}
              </div>
            )
          })}
          {filteredTools.length === 0 && (
            <div style={{ padding: 12, fontSize: 12, color: 'var(--text-secondary)' }}>{tr('settingsCore.tools.noMatchingTools')}</div>
          )}
        </div>
      </aside>

      <div
        style={{
          ...detailPanelStyle,
          // 窄屏时 detail 占满宽度 + 保证最小高度能看到内容
          width: narrow ? '100%' : undefined,
          minHeight: narrow ? '60vh' : undefined,
        }}
      >
        {selectedTool ? (
          <ToolDetail
            tool={selectedTool}
            agents={data.agents}
            devMode={data.dev_mode}
            onMutated={onMutated}
          />
        ) : (
          <div style={{ padding: 24, fontSize: 13, color: 'var(--text-secondary)' }}>
            {tr('settingsCore.tools.selectToolHint')}
          </div>
        )}
      </div>
    </section>
  )
}

// ============================================================
// 工具详情面板（含 dev edit）
// ============================================================

interface ToolDetailProps {
  tool: ToolInventoryItem
  agents: AgentInventoryItem[]
  devMode: boolean
  onMutated: () => Promise<void> | void
}

function ToolDetail({ tool, agents, devMode, onMutated }: ToolDetailProps) {
  const { t: tr } = useI18n()
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null)
  const [opErr, setOpErr] = useState<string | null>(null)
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  // dev edit 状态
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [savingDesc, setSavingDesc] = useState(false)

  const canEdit = devMode && tool.can_edit_description

  // 切换工具时重置编辑态
  useEffect(() => {
    setEditing(false)
    setDraft('')
    setOpErr(null)
  }, [tool.name])

  const buckets = useMemo(() => {
    const allowedExplicit: AgentInventoryItem[] = []
    const allOpen: AgentInventoryItem[] = []
    const presetIncluded: AgentInventoryItem[] = []
    const presetExcluded: AgentInventoryItem[] = []
    const notAllowed: AgentInventoryItem[] = []
    for (const a of agents) {
      if (a.scope === 'preset') {
        // 档位角色：allowed_tools 是后端展开的档位列表，是否含此工具由档位定义决定，
        // 不能在此单独增删——去「按角色」调档位
        ;(a.allowed_tools?.includes(tool.name) ? presetIncluded : presetExcluded).push(a)
      } else if (a.allowed_tools === null) allOpen.push(a)
      else if (a.allowed_tools.includes(tool.name)) allowedExplicit.push(a)
      else notAllowed.push(a)
    }
    return { allowedExplicit, allOpen, presetIncluded, presetExcluded, notAllowed }
  }, [agents, tool.name])

  const handleAddAgent = async (agent: AgentInventoryItem) => {
    if (agent.allowed_tools === null) return
    setBusyAgentId(agent.id)
    setOpErr(null)
    try {
      await setAgentAllowedTools(agent.id, [...agent.allowed_tools, tool.name])
      await onMutated()
    } catch (exc) {
      setOpErr(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setBusyAgentId(null)
    }
  }

  const handleRemoveAgent = async (agent: AgentInventoryItem) => {
    if (agent.allowed_tools === null) return
    setBusyAgentId(agent.id)
    setOpErr(null)
    try {
      await setAgentAllowedTools(
        agent.id,
        agent.allowed_tools.filter((n) => n !== tool.name),
      )
      await onMutated()
    } catch (exc) {
      setOpErr(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setBusyAgentId(null)
    }
  }

  const startEditing = () => {
    setDraft(tool.description)
    setEditing(true)
    setOpErr(null)
  }

  const saveEdit = async () => {
    setSavingDesc(true)
    setOpErr(null)
    try {
      await setToolDescription(tool.name, draft)
      await onMutated()
      setEditing(false)
    } catch (exc) {
      setOpErr(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSavingDesc(false)
    }
  }

  const resetToBaseline = async () => {
    const ok = await askConfirm(
      tr('settingsCore.tools.resetDescTitle'),
      tr('settingsCore.tools.resetDescMessage', { name: tool.name }),
      'warning',
      tr('settingsCore.tools.resetDescConfirm'),
    )
    if (!ok) return
    setSavingDesc(true)
    setOpErr(null)
    try {
      await setToolDescription(tool.name, null)
      await onMutated()
      setEditing(false)
    } catch (exc) {
      setOpErr(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSavingDesc(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div style={detailHeaderStyle}>
        <Wrench size={18} style={{ color: 'var(--primary-color)' }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 14, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', wordBreak: 'break-all' }}>
            <span style={{ wordBreak: 'break-all' }}>{tool.name}</span>
            {tool.is_overridden && (
              <span
                title={tr('settingsCore.tools.overriddenTitle')}
                style={{ fontSize: 10, padding: '1px 6px', borderRadius: 8, background: 'rgba(181,137,0,0.18)', color: '#b58900' }}
              >
                overridden
              </span>
            )}
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
            {tr('settingsCore.tools.toolMeta', { source: SOURCE_LABEL[tool.source], concurrency: tool.concurrency_class, chars: tool.description_chars, tokens: tool.approx_tokens })}
          </div>
        </div>
        {!canEdit && (
          <>
            <Lock size={12} style={{ color: 'var(--text-tertiary, #888)' }} />
            <span style={{ fontSize: 10.5, color: 'var(--text-tertiary, #888)' }}>{tr('settingsCore.tools.readOnly')}</span>
          </>
        )}
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '12px 16px' }}>
        {/* Description（编辑/只读） */}
        <Section
          title={tr('settingsCore.tools.descSectionTitle')}
          right={
            canEdit && !editing ? (
              <div style={{ display: 'inline-flex', gap: 6 }}>
                <button type="button" style={chipBtnStyle()} onClick={startEditing}>
                  <Edit3 size={11} /> {tr('settingsCore.tools.editBtn')}
                </button>
                {tool.is_overridden && (
                  <button type="button" style={chipBtnStyle()} onClick={resetToBaseline} disabled={savingDesc}>
                    <RotateCcw size={11} /> {tr('settingsCore.tools.resetToSourceBtn')}
                  </button>
                )}
              </div>
            ) : null
          }
        >
          {devMode && !tool.can_edit_description && (
            <div
              style={{
                padding: '6px 10px',
                marginBottom: 8,
                fontSize: 12,
                color: 'var(--text-tertiary, #888)',
                border: '1px dashed var(--border-color)',
                borderRadius: 6,
              }}
            >
              <Lock size={11} style={{ verticalAlign: '-2px', marginRight: 4 }} />
              {tr('settingsCore.tools.externalDescNotice', { source: SOURCE_LABEL[tool.source] })}
            </div>
          )}
          {opErr && editing && (
            <div style={errorBannerStyle}>
              <AlertCircle size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
              {opErr}
            </div>
          )}
          {editing ? (
            <>
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={savingDesc}
                style={{
                  width: '100%',
                  minHeight: 280,
                  padding: 10,
                  fontSize: 12,
                  lineHeight: 1.55,
                  fontFamily: 'var(--font-mono, monospace)',
                  border: '1px solid var(--primary-color)',
                  borderRadius: 6,
                  background: 'var(--bg-color)',
                  color: 'var(--text-color)',
                  boxSizing: 'border-box',
                  resize: 'vertical',
                }}
              />
              <div style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center' }}>
                <button
                  type="button"
                  style={{ ...chipBtnStyle(), background: 'var(--primary-color)', color: '#fff', borderColor: 'var(--primary-color)' }}
                  onClick={saveEdit}
                  disabled={savingDesc}
                >
                  {savingDesc ? <Loader2 size={11} className="spin" /> : <Save size={11} />} {tr('settingsCore.tools.saveOverrideBtn')}
                </button>
                <button
                  type="button"
                  style={chipBtnStyle()}
                  onClick={() => {
                    setEditing(false)
                    setDraft('')
                    setOpErr(null)
                  }}
                  disabled={savingDesc}
                >
                  {tr('settingsCore.common.cancel')}
                </button>
                <span style={{ fontSize: 10.5, color: 'var(--text-tertiary, #888)' }}>
                  {tr('settingsCore.tools.saveOverrideHint')}
                </span>
              </div>
            </>
          ) : (
            <pre style={preBlockStyle(360)}>{tool.description}</pre>
          )}
          {tool.is_overridden && tool.baseline_description && !editing && (
            <details style={{ marginTop: 6 }}>
              <summary style={{ fontSize: 11, color: 'var(--text-tertiary, #888)', cursor: 'pointer' }}>
                {tr('settingsCore.tools.viewBaselineDesc')}
              </summary>
              <pre style={{ ...preBlockStyle(220), marginTop: 4, opacity: 0.75 }}>{tool.baseline_description}</pre>
            </details>
          )}
        </Section>

        {/* Schema 永远只读 */}
        <Section title="Input Schema (JSON Schema)">
          <pre style={preBlockStyle(320, 'pre-wrap')}>{JSON.stringify(tool.input_schema, null, 2)}</pre>
        </Section>

        {/* 白名单 */}
        <Section title={tr('settingsCore.tools.agentsSectionTitle')}>
          {opErr && !editing && (
            <div style={errorBannerStyle}>
              <AlertCircle size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
              {opErr}
            </div>
          )}

          <SubGroup
            title={tr('settingsCore.tools.explicitlyEnabled')}
            empty={tr('settingsCore.tools.explicitlyEnabledEmpty')}
            items={buckets.allowedExplicit.map((a) => (
              <AgentChip
                key={a.id}
                agent={a}
                busy={busyAgentId === a.id}
                action="remove"
                onClick={() => handleRemoveAgent(a)}
              />
            ))}
          />
          <SubGroup
            title={tr('settingsCore.tools.notEnabledTitle')}
            empty={tr('settingsCore.tools.notEnabledEmpty')}
            items={buckets.notAllowed.map((a) => (
              <AgentChip
                key={a.id}
                agent={a}
                busy={busyAgentId === a.id}
                action="add"
                onClick={() => handleAddAgent(a)}
              />
            ))}
          />
          {buckets.presetIncluded.length > 0 && (
            <SubGroup
              title={tr('settingsCore.tools.presetIncludedTitle')}
              empty=""
              items={buckets.presetIncluded.map((a) => (
                <AgentChip
                  key={a.id}
                  agent={a}
                  busy={false}
                  action="locked"
                  titleOverride={tr('settingsCore.tools.presetIncludedTooltip', { name: a.name })}
                  onClick={() => {}}
                />
              ))}
            />
          )}
          {buckets.presetExcluded.length > 0 && (
            <SubGroup
              title={tr('settingsCore.tools.presetExcludedTitle')}
              empty=""
              items={buckets.presetExcluded.map((a) => (
                <AgentChip
                  key={a.id}
                  agent={a}
                  busy={false}
                  action="locked"
                  titleOverride={tr('settingsCore.tools.presetExcludedTooltip', { name: a.name })}
                  onClick={() => {}}
                />
              ))}
            />
          )}
          {buckets.allOpen.length > 0 && (
            <SubGroup
              title={tr('settingsCore.tools.allOpenTitle')}
              empty=""
              items={buckets.allOpen.map((a) => (
                <AgentChip key={a.id} agent={a} busy={false} action="locked" onClick={() => {}} />
              ))}
            />
          )}
        </Section>
      </div>
      {confirmDialog}
    </div>
  )
}

// ============================================================
// 按角色视图
// ============================================================

function AgentsView({
  data,
  onMutated,
  filter,
  onFilterChange,
}: {
  data: ToolsInventoryResponse
  onMutated: () => Promise<void> | void
  /** 预算筛选：全部 / 超标 / 偏高（状态在父组件，hero 提示可一键切入） */
  filter: 'all' | 'danger' | 'warn'
  onFilterChange: (f: 'all' | 'danger' | 'warn') => void
}) {
  const { t: tr } = useI18n()
  const sectionRef = useRef<HTMLElement>(null)
  const narrow = useNarrow(sectionRef)
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(() => {
    try {
      const saved = localStorage.getItem('toolsInventory.selectedAgentId')
      if (saved && data.agents.some((a) => a.id === saved)) return saved
    } catch { /* ignore */ }
    return data.agents[0]?.id ?? null
  })

  const dangerCount = data.agents.filter((a) => getEffectiveTokens(a) > TOKEN_DANGER).length
  const warnCount = data.agents.filter(
    (a) => getEffectiveTokens(a) > TOKEN_WARN && getEffectiveTokens(a) <= TOKEN_DANGER,
  ).length
  const visibleAgents = data.agents.filter(
    (a) =>
      filter === 'all' ||
      (filter === 'danger' && getEffectiveTokens(a) > TOKEN_DANGER) ||
      (filter === 'warn' && getEffectiveTokens(a) > TOKEN_WARN && getEffectiveTokens(a) <= TOKEN_DANGER),
  )

  // 选中项持久化；选中角色消失（被删除）→ 回退第一个
  useEffect(() => {
    try { localStorage.setItem('toolsInventory.selectedAgentId', selectedAgentId ?? '') } catch { /* ignore */ }
    if (selectedAgentId && !data.agents.some((a) => a.id === selectedAgentId)) {
      setSelectedAgentId(data.agents[0]?.id ?? null)
    }
  }, [selectedAgentId, data.agents])

  const selectedAgent = useMemo(
    () => data.agents.find((a) => a.id === selectedAgentId) ?? null,
    [data.agents, selectedAgentId],
  )

  return (
    <section
      ref={sectionRef}
      style={{
        display: 'flex',
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        gap: 12,
        padding: '12px 16px',
        flexDirection: narrow ? 'column' : 'row',
        overflow: narrow ? 'auto' : 'hidden',
      }}
    >
      <aside
        style={{
          flex: narrow ? '0 0 auto' : '0 1 280px',
          width: narrow ? '100%' : undefined,
          minWidth: narrow ? 0 : 200,
          maxHeight: narrow ? '35vh' : undefined,
          display: 'flex',
          flexDirection: 'column',
          border: '1px solid var(--border-color)',
          borderRadius: 8,
          background: 'var(--bg-secondary, #fafafa)',
          overflow: 'hidden',
        }}
      >
        <div style={{ padding: '8px 10px 8px', borderBottom: '1px solid var(--border-color)' }}>
          <div style={{ fontSize: 11, color: 'var(--text-tertiary, #888)', textTransform: 'uppercase', letterSpacing: 0.4 }}>
            {tr('settingsCore.tools.agentsHeader', { count: data.agents.length })}
          </div>
          <div style={{ display: 'flex', gap: 4, marginTop: 6 }}>
            {([
              ['all', tr('settingsCore.tools.filterAll', { count: data.agents.length })],
              ['danger', tr('settingsCore.tools.filterDanger', { count: dangerCount })],
              ['warn', tr('settingsCore.tools.filterWarn', { count: warnCount })],
            ] as const).map(([f, label]) => (
              <button key={f} type="button" onClick={() => onFilterChange(f)} style={pillStyle(filter === f)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {visibleAgents.map((a) => {
            const effTokens = getEffectiveTokens(a)
            const danger = effTokens > TOKEN_DANGER
            const warn = !danger && effTokens > TOKEN_WARN
            const presetName = a.tool_preset
              ? data.presets.find((p) => p.id === a.tool_preset)?.name ?? a.tool_preset
              : null
            const modeLabel = a.scope === 'all'
              ? tr('settingsCore.tools.modeAllShort')
              : presetName
                ? `${presetName} · ${a.tool_count}`
                : tr('settingsCore.tools.modeAllowlistShort', { count: a.tool_count })
            const savedPct = a.deferred_active && a.approx_tokens > 0
              ? Math.max(0, Math.round((1 - effTokens / a.approx_tokens) * 100))
              : 0
            return (
              <button
                key={a.id}
                type="button"
                onClick={() => setSelectedAgentId(a.id)}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                  width: '100%',
                  padding: '8px 12px',
                  border: 'none',
                  background: selectedAgentId === a.id ? 'var(--primary-color-soft, rgba(0,120,212,0.12))' : 'transparent',
                  color: 'var(--text-color)',
                  cursor: 'pointer',
                  textAlign: 'left',
                  borderLeft: selectedAgentId === a.id ? '2px solid var(--primary-color)' : '2px solid transparent',
                }}
              >
                <span style={{ fontSize: 13.5, fontWeight: 500, display: 'flex', alignItems: 'center', gap: 5 }}>
                  {(() => {
                    const src = getAvatarSrc(a)
                    if (src) return <img src={src} alt="" style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
                    const fb = getAvatarFallback(a, '')
                    return fb ? <span style={{ flexShrink: 0, lineHeight: 1 }}>{fb}</span> : null
                  })()}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.name}</span>
                </span>
                <span style={{ fontSize: 11.5, color: 'var(--text-tertiary, #888)' }}>
                  {modeLabel} ·{' '}
                  <span style={{ color: danger ? '#e5484d' : warn ? '#d99e2b' : 'inherit' }}>
                    ~{effTokens}t
                  </span>
                  {a.deferred_active && (
                    <span
                      title={tr('settingsCore.tools.deferredTooltip', { initial: a.initial_tool_count ?? 0, effTokens: effTokens, deferred: a.deferred_count ?? 0, fullTokens: a.approx_tokens })}
                      style={{ marginLeft: 5, color: '#2e9e5f', fontSize: 10.5 }}
                    >
                      {tr('settingsCore.tools.deferredBadge')}{savedPct > 0 ? ` -${savedPct}%` : ''}
                    </span>
                  )}
                </span>
              </button>
            )
          })}
          {visibleAgents.length === 0 && (
            <div style={{ padding: 12, fontSize: 12, color: 'var(--text-secondary)' }}>
              {tr('settingsCore.tools.noMatchingAgents')}
            </div>
          )}
        </div>
      </aside>

      <div
        style={{
          ...detailPanelStyle,
          width: narrow ? '100%' : undefined,
          minHeight: narrow ? '60vh' : undefined,
        }}
      >
        {selectedAgent ? (
          <AgentToolsPanel
            agent={selectedAgent}
            tools={data.tools}
            presets={data.presets}
            deferredGlobalEnabled={data.deferred_tools_enabled ?? true}
            deferredThreshold={data.deferred_tools_threshold ?? 32}
            onMutated={onMutated}
          />
        ) : (
          <div style={{ padding: 24, fontSize: 13, color: 'var(--text-secondary)' }}>
            {tr('settingsCore.tools.selectAgentHint')}
          </div>
        )}
      </div>
    </section>
  )
}

/** 面板草稿三态：全开 / 档位预设 / 自定义白名单（与后端 meta.json 配置一一对应） */
type ToolDraft =
  | { mode: 'all' }
  | { mode: 'preset'; id: string }
  | { mode: 'custom'; tools: string[] }

function AgentToolsPanel({
  agent,
  tools,
  presets,
  deferredGlobalEnabled,
  deferredThreshold,
  onMutated,
}: {
  agent: AgentInventoryItem
  tools: ToolInventoryItem[]
  presets: ToolPreset[]
  deferredGlobalEnabled: boolean
  deferredThreshold: number
  onMutated: () => Promise<void> | void
}) {
  const { t: tr } = useI18n()
  const [saving, setSaving] = useState(false)
  const [savingDeferred, setSavingDeferred] = useState(false)
  const [opErr, setOpErr] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [sourceTab, setSourceTab] = useState<'builtin' | 'ide' | 'mcp' | 'all'>('builtin')
  const [expandedServers, setExpandedServers] = useState<Record<string, boolean>>({})
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  const deferredMode: DeferredToolsMode = agent.deferred_tools_mode ?? 'auto'

  // 展示级档位映射：显式 tool_preset 优先；旧数据（无 preset 字段）白名单
  // 恰好等于某预设展开时也按该预设展示，保存时自然迁移成 preset 字段
  const effectivePresetId = useMemo(() => {
    if (agent.tool_preset) return agent.tool_preset
    if (agent.allowed_tools) {
      const key = (l: string[]) => [...l].sort().join(',')
      const agentKey = key(agent.allowed_tools)
      return presets.find((p) => key(p.tools) === agentKey)?.id ?? null
    }
    return null
  }, [agent.tool_preset, agent.allowed_tools, presets])

  const initialDraft = useMemo((): ToolDraft => {
    if (effectivePresetId) return { mode: 'preset', id: effectivePresetId }
    if (agent.allowed_tools === null) return { mode: 'all' }
    return { mode: 'custom', tools: [...agent.allowed_tools] }
  }, [effectivePresetId, agent.allowed_tools])

  const [draft, setDraft] = useState<ToolDraft>(initialDraft)

  // 服务端配置真实变化（保存成功 / 别处改动）或切换 agent 时重置 draft。
  // 用序列化 key 比较而不是引用相等：refresh 每次产出新数组，
  // 按 [agent.id, agent.allowed_tools] 判断会把未保存的编辑静默冲掉。
  const serverKey = JSON.stringify([agent.id, agent.tool_preset, agent.allowed_tools])
  const lastServerKeyRef = useRef<string | null>(null)
  const lastAgentIdRef = useRef<string | null>(null)
  useEffect(() => {
    if (lastServerKeyRef.current === serverKey) return
    const agentChanged = lastAgentIdRef.current !== agent.id
    lastServerKeyRef.current = serverKey
    lastAgentIdRef.current = agent.id
    setDraft(initialDraft)
    setOpErr(null)
    if (agentChanged) setQuery('')
  }, [serverKey, initialDraft])

  const isWhitelistMode = draft.mode !== 'all'
  const draftSet = useMemo(() => {
    if (draft.mode === 'all') return null
    if (draft.mode === 'preset') {
      return new Set(presets.find((p) => p.id === draft.id)?.tools ?? [])
    }
    return new Set(draft.tools)
  }, [draft, presets])

  // 各来源分类总数与当前已选数（用于分类 Tab 徽标）
  const sourceCounts = useMemo(() => {
    const counts: Record<ToolSource, { total: number; selected: number }> = {
      builtin: { total: 0, selected: 0 },
      ide: { total: 0, selected: 0 },
      mcp: { total: 0, selected: 0 },
    }
    for (const t of tools) {
      counts[t.source].total += 1
      if (!isWhitelistMode || draftSet?.has(t.name)) {
        counts[t.source].selected += 1
      }
    }
    return counts
  }, [tools, isWhitelistMode, draftSet])

  const filteredTools = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return tools
    return tools.filter(
      (t) =>
        t.name.toLowerCase().includes(q)
        || t.description.toLowerCase().includes(q)
        || (t.mcp_server && t.mcp_server.toLowerCase().includes(q)),
    )
  }, [tools, query])

  const grouped = useMemo(() => {
    const g: Record<ToolSource, ToolInventoryItem[]> = { builtin: [], ide: [], mcp: [] }
    for (const t of filteredTools) g[t.source].push(t)
    return g
  }, [filteredTools])

  const mcpByServer = useMemo(() => {
    const map = new Map<string, ToolInventoryItem[]>()
    for (const t of grouped.mcp) {
      const srv = getMcpServerName(t)
      const list = map.get(srv)
      if (list) list.push(t)
      else map.set(srv, [t])
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]))
  }, [grouped.mcp])

  // 静态全量 token 估算（未扣延迟加载）
  const draftFullTokenEstimate = useMemo(() => {
    if (draft.mode === 'all') return tools.reduce((s, t) => s + t.approx_tokens, 0)
    const names = draftSet ?? new Set<string>()
    return tools.reduce((s, t) => s + (names.has(t.name) ? t.approx_tokens : 0), 0)
  }, [draft, draftSet, tools])

  // 首轮实际下发估算（与后端 registry_core.describe_session_tool_budget 同口径）
  const draftBudget = useMemo(() => {
    const candidates = draft.mode === 'all'
      ? tools
      : tools.filter((t) => draftSet?.has(t.name))
    const useDeferred = deferredMode === 'off'
      ? false
      : deferredMode === 'on'
        ? true
        : deferredGlobalEnabled
    const forceDeferred = deferredMode === 'on'
    const deferredActive = useDeferred && (forceDeferred || candidates.length > deferredThreshold)
    if (!deferredActive) {
      const direct = candidates.filter((t) => t.name !== 'tool_search' || !useDeferred)
      return {
        deferredActive: false,
        initialCount: direct.length,
        deferredCount: 0,
        initialTokens: direct.reduce((s, t) => s + t.approx_tokens, 0),
      }
    }
    const coreTools = candidates.filter((t) => t.is_core && t.name !== 'tool_search')
    const deferredTools = candidates.filter((t) => !t.is_core && t.name !== 'tool_search')
    if (deferredTools.length === 0) {
      return {
        deferredActive: false,
        initialCount: coreTools.length,
        deferredCount: 0,
        initialTokens: coreTools.reduce((s, t) => s + t.approx_tokens, 0),
      }
    }
    const searchTool = tools.find((t) => t.name === 'tool_search')
    const catalogExtraTokens = Math.min(450, Math.round(deferredTools.length * 4 + 60))
    const initialTokens =
      coreTools.reduce((s, t) => s + t.approx_tokens, 0)
      + (searchTool ? searchTool.approx_tokens + catalogExtraTokens : 0)
    return {
      deferredActive: true,
      initialCount: coreTools.length + (searchTool ? 1 : 0),
      deferredCount: deferredTools.length,
      initialTokens,
    }
  }, [draft, draftSet, tools, deferredMode, deferredGlobalEnabled, deferredThreshold])

  const dirty = useMemo(() => {
    if (draft.mode === 'all') return agent.allowed_tools !== null || agent.tool_preset !== null
    if (draft.mode === 'preset') return draft.id !== effectivePresetId
    if (agent.allowed_tools === null) return true
    if (agent.allowed_tools.length !== draft.tools.length) return true
    const sa = new Set(agent.allowed_tools)
    return draft.tools.some((n) => !sa.has(n))
  }, [draft, agent.allowed_tools, agent.tool_preset, effectivePresetId])

  // 未修改草稿时直接采用后端精确值（含真实目录 token），编辑草稿时显示实时估算
  const effectiveInitialTokens = !dirty && typeof agent.initial_approx_tokens === 'number'
    ? agent.initial_approx_tokens
    : draftBudget.initialTokens
  const effectiveDeferredActive = !dirty && typeof agent.deferred_active === 'boolean'
    ? agent.deferred_active
    : draftBudget.deferredActive
  const effectiveInitialCount = !dirty && typeof agent.initial_tool_count === 'number'
    ? agent.initial_tool_count
    : draftBudget.initialCount
  const effectiveDeferredCount = !dirty && typeof agent.deferred_count === 'number'
    ? agent.deferred_count
    : draftBudget.deferredCount

  const applyPreset = (id: string) => setDraft({ mode: 'preset', id })

  const switchToAll = async () => {
    if (draft.mode === 'all') return
    const ok = await askConfirm(
      tr('settingsCore.tools.switchAllTitle'),
      tr('settingsCore.tools.switchAllMessage'),
      'warning',
      tr('settingsCore.tools.switchAllConfirm'),
    )
    if (!ok) return
    setDraft({ mode: 'all' })
  }

  const switchToCustom = () => {
    // 等价切换：从当前生效集合起步（档位 → 展开列表；全开 → 全部工具），
    // 用户只做减法/微调，不会因为切个模式就静默丢工具
    if (draft.mode === 'custom') return
    if (draft.mode === 'preset') {
      const base = presets.find((p) => p.id === draft.id)?.tools ?? []
      setDraft({ mode: 'custom', tools: [...base] })
      return
    }
    setDraft({ mode: 'custom', tools: tools.map((t) => t.name) })
  }

  const handleDeferredModeChange = async (mode: DeferredToolsMode) => {
    if (mode === deferredMode || savingDeferred) return
    setSavingDeferred(true)
    setOpErr(null)
    try {
      await setAgentDeferredTools(agent.id, mode)
      await onMutated()
    } catch (exc) {
      setOpErr(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSavingDeferred(false)
    }
  }

  // 一批工具并入/移出 draft；档位 draft 先降级成自定义再改（改了就不再是纯档位）
  const mutateTools = (names: string[], add: boolean) => {
    setDraft((d) => {
      if (d.mode === 'all') return d
      const base = d.mode === 'preset'
        ? [...(presets.find((p) => p.id === d.id)?.tools ?? [])]
        : [...d.tools]
      const next = add
        ? Array.from(new Set([...base, ...names]))
        : base.filter((n) => !names.includes(n))
      return { mode: 'custom', tools: next }
    })
  }

  const toggleTool = (name: string) => {
    if (!isWhitelistMode) return
    mutateTools([name], !(draftSet?.has(name) ?? false))
  }

  const handleSave = async () => {
    // 空白名单 = 角色零工具，容易误触且破坏性大，保存前确认一次
    if (draft.mode === 'custom' && draft.tools.length === 0) {
      const ok = await askConfirm(
        tr('settingsCore.tools.emptyAllowlistTitle'),
        tr('settingsCore.tools.emptyAllowlistMessage'),
        'warning',
        tr('settingsCore.tools.emptyAllowlistConfirm'),
      )
      if (!ok) return
    }
    setSaving(true)
    setOpErr(null)
    try {
      if (draft.mode === 'preset') {
        await setAgentToolPreset(agent.id, draft.id)
      } else {
        await setAgentAllowedTools(agent.id, draft.mode === 'all' ? null : draft.tools)
      }
      await onMutated()
    } catch (exc) {
      setOpErr(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSaving(false)
    }
  }

  const handleReset = () => {
    setDraft(initialDraft)
    setOpErr(null)
  }

  const displayTokens = effectiveDeferredActive ? effectiveInitialTokens : draftFullTokenEstimate
  const danger = displayTokens > TOKEN_DANGER
  const warn = !danger && displayTokens > TOKEN_WARN
  const savedPct = effectiveDeferredActive && draftFullTokenEstimate > 0
    ? Math.max(0, Math.round((1 - effectiveInitialTokens / draftFullTokenEstimate) * 100))
    : 0

  const activePreset = draft.mode === 'preset' ? presets.find((p) => p.id === draft.id) : null
  const modeLabel = draft.mode === 'all'
    ? tr('settingsCore.tools.modeAllFull')
    : draft.mode === 'preset'
      ? tr('settingsCore.tools.modePresetFull', { name: activePreset?.name ?? draft.id, count: activePreset?.tool_count ?? draftSet?.size ?? 0 })
      : tr('settingsCore.tools.modeCustomFull', { count: draft.tools.length })

  const visibleSources: ToolSource[] = query.trim()
    ? (['builtin', 'ide', 'mcp'] as ToolSource[])
    : sourceTab === 'all'
      ? (['builtin', 'ide', 'mcp'] as ToolSource[])
      : [sourceTab]

  const renderToolCard = (t: ToolInventoryItem) => {
    const checked = !isWhitelistMode || draftSet?.has(t.name) === true
    const displayName = t.source === 'mcp' && t.name.startsWith('mcp__')
      ? t.name.split('__').slice(2).join('__') || t.name
      : t.name
    return (
      <label
        key={t.name}
        title={`${t.name}\n${t.description.slice(0, 220)}`}
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          gap: 6,
          padding: '6px 8px',
          fontSize: 12,
          border: '1px solid var(--border-color)',
          borderRadius: 6,
          background: checked ? 'var(--primary-color-soft, rgba(0,120,212,0.10))' : 'transparent',
          cursor: isWhitelistMode ? 'pointer' : 'not-allowed',
          opacity: isWhitelistMode ? 1 : 0.6,
        }}
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={!isWhitelistMode}
          onChange={() => toggleTool(t.name)}
          style={{ marginTop: 2 }}
        />
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 11.5, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', wordBreak: 'break-all' }}>
            <span>{displayName}</span>
            {t.is_core && t.name !== 'tool_search' && (
              <span style={{ fontSize: 9.5, padding: '0 4px', borderRadius: 4, background: 'rgba(46,158,95,0.14)', color: '#2e9e5f', fontFamily: 'inherit' }}>
                {tr('settingsCore.tools.coreBadge')}
              </span>
            )}
          </span>
          <span style={{ fontSize: 10, color: 'var(--text-tertiary, #888)' }}>
            ~{t.approx_tokens}t · {t.concurrency_class}
          </span>
        </span>
      </label>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div style={{ ...detailHeaderStyle, flexWrap: 'wrap', gap: 10 }}>
        <Users size={18} style={{ color: 'var(--primary-color)' }} />
        <div style={{ flex: 1, minWidth: 220 }}>
          <div style={{ fontSize: 14, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
            {(() => {
              const src = getAvatarSrc(agent)
              if (src) return <img src={src} alt="" style={{ width: 22, height: 22, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} />
              const fb = getAvatarFallback(agent, '')
              return fb ? <span style={{ flexShrink: 0, lineHeight: 1 }}>{fb}</span> : null
            })()}
            <span>{agent.name}</span>
          </div>
          <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.5 }}>
            {tr('settingsCore.tools.modePrefix', { mode: modeLabel })}
            {effectiveDeferredActive ? (
              <>
                {tr('settingsCore.tools.firstTurnPrefix')}
                <span style={{ color: danger ? '#e5484d' : warn ? '#d99e2b' : '#2e9e5f', fontWeight: 600 }}>
                  ~{effectiveInitialTokens} token
                </span>
                <span style={{ color: 'var(--text-tertiary, #888)', marginLeft: 4 }}>
                  {tr('settingsCore.tools.deferredSummary', { initial: effectiveInitialCount, deferred: effectiveDeferredCount, full: draftFullTokenEstimate, pct: savedPct })}
                </span>
              </>
            ) : (
              <>
                {tr('settingsCore.tools.firstTurnPrefix')}
                <span style={{ color: danger ? '#e5484d' : warn ? '#d99e2b' : 'inherit', fontWeight: 600 }}>
                  ~{draftFullTokenEstimate} token
                </span>
                <span style={{ color: 'var(--text-tertiary, #888)', marginLeft: 4 }}>{tr('settingsCore.tools.directSummary')}</span>
              </>
            )}
          </div>
        </div>
        <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              title={p.description}
              onClick={() => applyPreset(p.id)}
              style={modeChipStyle(draft.mode === 'preset' && draft.id === p.id)}
            >
              {p.name} · ~{p.approx_tokens}t
            </button>
          ))}
          <button type="button" onClick={switchToCustom} style={modeChipStyle(draft.mode === 'custom')}>
            {tr('settingsCore.tools.customBtn')}
          </button>
          <button type="button" onClick={switchToAll} style={modeChipStyle(draft.mode === 'all')}>
            {tr('settingsCore.tools.modeAllShort')}
          </button>
        </div>
      </div>

      {/* 角色级延迟加载策略栏 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
          padding: '7px 16px',
          borderBottom: '1px solid var(--border-color)',
          background: 'var(--bg-secondary, rgba(0,0,0,0.015))',
          fontSize: 11.5,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--text-secondary)' }}>
          <Zap size={12} style={{ color: effectiveDeferredActive ? '#2e9e5f' : 'var(--text-tertiary, #888)' }} />
          <span>{tr('settingsCore.tools.deferredLabel')}</span>
          <span style={{ color: 'var(--text-tertiary, #888)' }}>
            {deferredMode === 'auto'
              ? tr('settingsCore.tools.deferredDescAuto', { threshold: deferredThreshold })
              : deferredMode === 'on'
                ? tr('settingsCore.tools.deferredDescOn')
                : tr('settingsCore.tools.deferredDescOff')}
          </span>
        </span>
        <div style={{ display: 'inline-flex', gap: 4 }}>
          {([
            ['auto', tr('settingsCore.tools.deferredAuto')],
            ['on', tr('settingsCore.tools.deferredOn')],
            ['off', tr('settingsCore.tools.deferredOff')],
          ] as const).map(([m, label]) => (
            <button
              key={m}
              type="button"
              disabled={savingDeferred}
              onClick={() => handleDeferredModeChange(m)}
              style={pillStyle(deferredMode === m)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '12px 16px' }}>
        {opErr && (
          <div style={errorBannerStyle}>
            <AlertCircle size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
            {opErr}
          </div>
        )}

        {draft.mode === 'all' && (
          <div style={hintBoxStyle}>
            <Lock size={12} style={{ verticalAlign: '-2px', marginRight: 6 }} />
            {tr('settingsCore.tools.allModeHintPrefix')}<strong>{tr('settingsCore.tools.allModeHintStrong')}</strong>{tr('settingsCore.tools.allModeHintSuffix')}
            {effectiveDeferredActive
              ? <>{tr('settingsCore.tools.allModeDeferredOn1')}<strong>{tr('settingsCore.tools.allModeDeferredOnStrong')}</strong>{tr('settingsCore.tools.allModeDeferredOn2', { initial: effectiveInitialCount, tokens: effectiveInitialTokens, deferred: effectiveDeferredCount })} <code style={{ fontFamily: 'var(--font-mono, monospace)' }}>tool_search</code> {tr('settingsCore.tools.allModeDeferredOn3')}</>
              : <>{tr('settingsCore.tools.allModeDeferredOff')}</>}
          </div>
        )}
        {draft.mode === 'preset' && activePreset && (
          <div style={hintBoxStyle}>
            <Check size={12} style={{ verticalAlign: '-2px', marginRight: 6 }} />
            <strong>{tr('settingsCore.tools.presetHintName', { name: activePreset.name })}</strong>：{activePreset.description}
            {tr('settingsCore.tools.presetHintTail')}
          </div>
        )}

        {/* 分类切换 + 搜索 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <div style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
            {([
              ['builtin', `内置 ${sourceCounts.builtin.selected}/${sourceCounts.builtin.total}`],
              ['ide', `IDE ${sourceCounts.ide.selected}/${sourceCounts.ide.total}`],
              ['mcp', `MCP ${sourceCounts.mcp.selected}/${sourceCounts.mcp.total}`],
              ['all', tr('settingsCore.tools.filterAll', { count: tools.length })],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSourceTab(key)}
                style={pillStyle(!query.trim() && sourceTab === key)}
              >
                {label}
              </button>
            ))}
          </div>
          <div style={{ position: 'relative', flex: '1 1 200px' }}>
            <Search
              size={13}
              style={{
                position: 'absolute',
                left: 8,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-secondary)',
              }}
            />
            <input
              type="text"
              placeholder={tr('settingsCore.tools.agentSearchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={searchInputStyle}
            />
          </div>
        </div>

        {visibleSources.map((src) => {
          const items = grouped[src]
          if (items.length === 0) return null
          const itemNames = items.map((t) => t.name)

          if (src === 'mcp') {
            return (
              <Section
                key="mcp"
                title={tr('settingsCore.tools.mcpSectionTitle', { count: items.length, servers: mcpByServer.length })}
                right={
                  isWhitelistMode ? (
                    <span style={{ display: 'inline-flex', gap: 4 }}>
                      <button type="button" style={chipBtnStyle()} onClick={() => mutateTools(itemNames, true)}>
                        {tr('settingsCore.tools.mcpSelectAll')}
                      </button>
                      <button type="button" style={chipBtnStyle()} onClick={() => mutateTools(itemNames, false)}>
                        {tr('settingsCore.tools.mcpClearAll')}
                      </button>
                    </span>
                  ) : null
                }
              >
                <div style={{ ...hintBoxStyle, marginBottom: 10 }}>
                  {tr('settingsCore.tools.mcpHintPart1', { threshold: deferredThreshold })} <code style={{ fontFamily: 'var(--font-mono, monospace)' }}>tool_search</code> {tr('settingsCore.tools.mcpHintPart2')}<strong>{tr('settingsCore.tools.mcpHintStrong')}</strong>{tr('settingsCore.tools.mcpHintPart3')}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {mcpByServer.map(([srv, srvTools]) => {
                    const srvNames = srvTools.map((t) => t.name)
                    const selectedInSrv = isWhitelistMode
                      ? srvTools.filter((t) => draftSet?.has(t.name)).length
                      : srvTools.length
                    const srvTokens = srvTools.reduce((s, t) => s + t.approx_tokens, 0)
                    const isExpanded = Boolean(query.trim()) || expandedServers[srv] === true
                    return (
                      <div
                        key={srv}
                        style={{
                          border: '1px solid var(--border-color)',
                          borderRadius: 8,
                          overflow: 'hidden',
                          background: 'var(--bg-color)',
                        }}
                      >
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '7px 10px',
                            background: 'var(--bg-secondary, rgba(0,0,0,0.02))',
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => setExpandedServers((prev) => ({ ...prev, [srv]: !isExpanded }))}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 6,
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--text-color)',
                              cursor: 'pointer',
                              padding: 0,
                              fontSize: 12.5,
                              fontWeight: 600,
                              textAlign: 'left',
                            }}
                          >
                            {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                            <span style={{ fontFamily: 'var(--font-mono, monospace)' }}>{srv}</span>
                            <span style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-tertiary, #888)' }}>
                              {tr('settingsCore.tools.mcpServerCount', { selected: selectedInSrv, total: srvTools.length, tokens: srvTokens })}
                            </span>
                          </button>
                          {isWhitelistMode && (
                            <span style={{ display: 'inline-flex', gap: 4 }}>
                              <button type="button" style={chipBtnStyle()} onClick={() => mutateTools(srvNames, true)}>
                                {tr('settingsCore.tools.selectAll')}
                              </button>
                              <button type="button" style={chipBtnStyle()} onClick={() => mutateTools(srvNames, false)}>
                                {tr('settingsCore.tools.clearAll')}
                              </button>
                            </span>
                          )}
                        </div>
                        {isExpanded && (
                          <div style={{ padding: 8, display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 }}>
                            {srvTools.map(renderToolCard)}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </Section>
            )
          }

          return (
            <Section
              key={src}
              title={`${SOURCE_LABEL[src]} · ${items.length}`}
              right={
                isWhitelistMode ? (
                  <span style={{ display: 'inline-flex', gap: 4 }}>
                    <button type="button" style={chipBtnStyle()} onClick={() => mutateTools(itemNames, true)}>
                      {tr('settingsCore.tools.selectAll')}
                    </button>
                    <button type="button" style={chipBtnStyle()} onClick={() => mutateTools(itemNames, false)}>
                      {tr('settingsCore.tools.clearAll')}
                    </button>
                  </span>
                ) : null
              }
            >
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 6 }}>
                {items.map(renderToolCard)}
              </div>
            </Section>
          )
        })}
      </div>

      {/* 底部 sticky action bar */}
      <footer
        style={{
          padding: '10px 16px',
          borderTop: '1px solid var(--border-color)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          background: 'var(--bg-color)',
        }}
      >
        <span style={{ fontSize: 11.5, color: dirty ? '#d99e2b' : 'var(--text-tertiary, #888)' }}>
          {dirty ? tr('settingsCore.tools.unsavedChanges') : tr('settingsCore.tools.synced')}
        </span>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" style={chipBtnStyle()} onClick={handleReset} disabled={!dirty || saving}>
            <RotateCcw size={11} /> {tr('settingsCore.tools.revert')}
          </button>
          <button
            type="button"
            style={{ ...chipBtnStyle(), background: 'var(--primary-color)', color: '#fff', borderColor: 'var(--primary-color)' }}
            onClick={handleSave}
            disabled={!dirty || saving}
          >
            {saving ? <Loader2 size={11} className="spin" /> : <Save size={11} />} {tr('settingsCore.common.save')}
          </button>
        </div>
      </footer>
      {confirmDialog}
    </div>
  )
}

// ============================================================
// 共享小组件 / 样式
// ============================================================

function Section({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section style={{ marginBottom: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <h3
          style={{
            margin: 0,
            fontSize: 11,
            fontWeight: 600,
            color: 'var(--text-tertiary, #888)',
            textTransform: 'uppercase',
            letterSpacing: 0.5,
          }}
        >
          {title}
        </h3>
        {right}
      </div>
      {children}
    </section>
  )
}

function SubGroup({ title, empty, items }: { title: string; empty: string; items: React.ReactNode[] }) {
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginBottom: 4 }}>{title}</div>
      {items.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{items}</div>
      ) : empty ? (
        <div style={{ fontSize: 11, color: 'var(--text-tertiary, #888)', fontStyle: 'italic' }}>{empty}</div>
      ) : null}
    </div>
  )
}

function AgentChip({
  agent,
  busy,
  action,
  titleOverride,
  onClick,
}: {
  agent: AgentInventoryItem
  busy: boolean
  action: 'add' | 'remove' | 'locked'
  /** 覆盖默认 hover 提示（档位角色等特殊态用） */
  titleOverride?: string
  onClick: () => void
}) {
  const { t: tr } = useI18n()
  const isLocked = action === 'locked'
  const isRemove = action === 'remove'
  const title = titleOverride
    ?? (isLocked
      ? tr('settingsCore.tools.chipLockedTitle')
      : isRemove
        ? tr('settingsCore.tools.chipRemoveTitle')
        : tr('settingsCore.tools.chipAddTitle'))
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={isLocked || busy}
      title={title}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '3px 8px',
        fontSize: 11.5,
        border: '1px solid var(--border-color)',
        borderRadius: 12,
        background: isRemove
          ? 'var(--primary-color-soft, rgba(0,120,212,0.12))'
          : isLocked
            ? 'transparent'
            : 'var(--bg-secondary, #fafafa)',
        color: isLocked ? 'var(--text-tertiary, #888)' : 'var(--text-color)',
        cursor: isLocked ? 'not-allowed' : busy ? 'wait' : 'pointer',
        opacity: isLocked ? 0.65 : 1,
      }}
    >
      <span>{agent.name}</span>
      {busy ? (
        <Loader2 size={10} className="spin" />
      ) : isRemove ? (
        <X size={10} />
      ) : isLocked ? (
        <Check size={10} />
      ) : (
        <Plus size={10} />
      )}
    </button>
  )
}

// ----- 共享 inline style -----

const searchInputStyle: React.CSSProperties = {
  width: '100%',
  padding: '7px 8px 7px 28px',
  fontSize: 13,
  border: '1px solid var(--border-color)',
  borderRadius: 6,
  background: 'var(--bg-color)',
  color: 'var(--text-color)',
  boxSizing: 'border-box',
}

const detailPanelStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  border: '1px solid var(--border-color)',
  borderRadius: 8,
  background: 'var(--bg-color)',
  overflow: 'hidden',
  display: 'flex',
  flexDirection: 'column',
}

const detailHeaderStyle: React.CSSProperties = {
  padding: '12px 16px',
  borderBottom: '1px solid var(--border-color)',
  display: 'flex',
  alignItems: 'center',
  gap: 10,
  flexShrink: 0,
}

const errorBannerStyle: React.CSSProperties = {
  padding: '6px 10px',
  marginBottom: 8,
  fontSize: 12,
  color: 'var(--danger-color, #e5484d)',
  border: '1px solid var(--danger-color, #e5484d)',
  borderRadius: 6,
  background: 'rgba(229,72,77,0.08)',
}

const listGroupHeaderStyle: React.CSSProperties = {
  padding: '8px 12px 3px',
  fontSize: 11,
  fontWeight: 600,
  color: 'var(--text-tertiary, #888)',
  textTransform: 'uppercase',
  letterSpacing: 0.4,
}

const listItemStyle = (active: boolean): React.CSSProperties => ({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  width: '100%',
  padding: '7px 12px',
  fontSize: 13,
  border: 'none',
  background: active ? 'var(--primary-color-soft, rgba(0,120,212,0.12))' : 'transparent',
  color: 'var(--text-color)',
  cursor: 'pointer',
  textAlign: 'left',
  borderLeft: active ? '2px solid var(--primary-color)' : '2px solid transparent',
})

const pillStyle = (active: boolean): React.CSSProperties => ({
  padding: '4px 10px',
  fontSize: 12,
  border: '1px solid var(--border-color)',
  borderRadius: 12,
  background: active ? 'var(--primary-color)' : 'transparent',
  color: active ? '#fff' : 'var(--text-secondary)',
  cursor: 'pointer',
})

const chipBtnStyle = (): React.CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '5px 10px',
  fontSize: 12.5,
  border: '1px solid var(--border-color)',
  borderRadius: 6,
  background: 'var(--bg-secondary, #fafafa)',
  color: 'var(--text-color)',
  cursor: 'pointer',
})

/** 档位切换 chip（极简 / 自定义 / 全开） */
const modeChipStyle = (active: boolean): React.CSSProperties => ({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '4px 10px',
  fontSize: 12,
  border: `1px solid ${active ? 'var(--primary-color)' : 'var(--border-color)'}`,
  borderRadius: 12,
  background: active ? 'var(--primary-color-soft, rgba(0,120,212,0.12))' : 'transparent',
  color: active ? 'var(--primary-color)' : 'var(--text-secondary)',
  cursor: 'pointer',
  fontWeight: active ? 600 : 400,
  whiteSpace: 'nowrap',
})

const hintBoxStyle: React.CSSProperties = {
  padding: 10,
  fontSize: 11.5,
  lineHeight: 1.55,
  border: '1px dashed var(--border-color)',
  borderRadius: 6,
  color: 'var(--text-secondary)',
  marginBottom: 10,
}

const preBlockStyle = (maxHeight: number, whiteSpace: 'pre' | 'pre-wrap' = 'pre-wrap'): React.CSSProperties => ({
  whiteSpace,
  wordBreak: whiteSpace === 'pre-wrap' ? 'break-word' : 'normal',
  fontSize: 13.5,
  lineHeight: 1.6,
  padding: 12,
  background: 'var(--bg-secondary, #fafafa)',
  border: '1px solid var(--border-color)',
  borderRadius: 6,
  margin: 0,
  fontFamily: 'var(--font-mono, monospace)',
  maxHeight,
  overflow: 'auto',
})
