import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { File, Folder, ScrollText, Map as MapIcon, Code2, ChevronRight, ArrowLeft, Users } from 'lucide-react'
import './MentionDropdown.css'
import { matchScopeItems, type Agent, type ScopeItem, type ScopeItemType } from '../api/chat'
import { useI18n } from '../i18n'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import { getOtherMentionableAgents, matchMentionAgents } from './chatMentionSummon'

const TYPE_ICONS: Record<ScopeItemType, JSX.Element> = {
  file: <File size={14} />,
  directory: <Folder size={14} />,
  rule: <ScrollText size={14} />,
  code_map: <MapIcon size={14} />,
  code_context: <Code2 size={14} />,
}

const TYPE_LABEL_SHORT: Record<ScopeItemType, string> = {
  file: 'File',
  directory: 'Dir',
  rule: 'Rule',
  code_map: 'Map',
  code_context: 'Sym',
}

interface Category {
  type: ScopeItemType
  label: string
  hint: string
}

/** 分类抽屉入口（空 query 下显示）。 */
const CATEGORIES: Category[] = [
  { type: 'file', label: 'Files', hint: '项目文件' },
  { type: 'directory', label: 'Directories', hint: '目录' },
  { type: 'code_context', label: 'Code Context Items', hint: '符号（class / function）' },
  { type: 'rule', label: 'Rules', hint: '项目规范（rules/）' },
]

interface MentionAnchor {
  left: number
  top: number
}

interface MentionDropdownProps {
  query: string
  anchor: MentionAnchor | null
  onSelect: (item: ScopeItem) => void
  onClose: () => void
  /** 可选伙伴花名册：传入后 `@` 支持召唤另一位伙伴说一句 */
  agents?: Agent[]
  currentAgentId?: string | null
  onSelectAgent?: (agent: Agent) => void
}

type Page =
  | { kind: 'categories' }
  | { kind: 'agents'; label: string }
  | { kind: 'category'; type: ScopeItemType; label: string }

/** 统一的行类型：categories 页显示分类行，其它时候显示伙伴/上下文 item 行。 */
type Row =
  | { kind: 'agent_category' }
  | { kind: 'agent'; agent: Agent }
  | { kind: 'category'; category: Category }
  | { kind: 'item'; item: ScopeItem }

/**
 * @ mention 下拉。两层结构（统一分类菜单规范）：
 * - 空 query + categories 页：显示类型分类入口（→ 右箭头进入子类）
 * - 空 query + category 页：该类型下的空 query 推荐（如 top-level dirs / rules）
 * - 非空 query：受当前页类型约束的搜索结果（categories 页 = 全类型混合）
 *
 * 键盘：
 * - ArrowUp/Down 移动；Enter/Tab/ArrowRight 选中（category 行则进入子类）
 * - ArrowLeft / Backspace(空 query 时) 从子类退回 categories
 * - Esc 关闭
 */
export default function MentionDropdown({
  query,
  anchor,
  onSelect,
  onClose,
  agents,
  currentAgentId,
  onSelectAgent,
}: MentionDropdownProps) {
  const { t } = useI18n()
  const [items, setItems] = useState<ScopeItem[]>([])
  const [loading, setLoading] = useState(false)
  const [activeIdx, setActiveIdx] = useState(0)
  const [page, setPage] = useState<Page>({ kind: 'categories' })
  const debounceTimerRef = useRef<number | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const otherAgents = useMemo(
    () => (onSelectAgent ? getOtherMentionableAgents(agents, currentAgentId) : []),
    [agents, currentAgentId, onSelectAgent],
  )
  const matchedAgents = useMemo(
    () => (onSelectAgent ? matchMentionAgents(query, agents, currentAgentId) : []),
    [query, agents, currentAgentId, onSelectAgent],
  )

  // 是否要显示 categories（空 query + categories 页）或纯伙伴列表页——这时不需要后端文件检索
  const showCategories = page.kind === 'categories' && query.length === 0
  const isAgentsPage = page.kind === 'agents'

  // 后端检索：仅在需要文件/符号 items 时才拉
  useEffect(() => {
    if (showCategories || isAgentsPage) {
      setItems([])
      setLoading(false)
      return
    }
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current)
    }
    if (abortRef.current) {
      abortRef.current.abort()
      abortRef.current = null
    }
    setLoading(true)
    const types = page.kind === 'category' ? [page.type] : undefined
    debounceTimerRef.current = window.setTimeout(() => {
      const ctrl = new AbortController()
      abortRef.current = ctrl
      void (async () => {
        try {
          const result = await matchScopeItems(query, { limit: 20, types, signal: ctrl.signal })
          if (!ctrl.signal.aborted) {
            setItems(result)
            setActiveIdx(0)
          }
        } catch {
          if (!ctrl.signal.aborted) {
            setItems([])
            setActiveIdx(0)
          }
        } finally {
          if (!ctrl.signal.aborted) setLoading(false)
        }
      })()
    }, query.length === 0 ? 0 : 220)
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
    }
  }, [query, page, showCategories, isAgentsPage])

  // 页面切换时把高亮归零（useEffect 深 compare 比较复杂；直接 page 变就重置）
  useEffect(() => {
    setActiveIdx(0)
  }, [page])

  // 构造当前要显示的行（union 类型，键盘统一处理）
  const rows = useMemo<Row[]>(() => {
    if (isAgentsPage) {
      return matchedAgents.map((agent) => ({ kind: 'agent' as const, agent }))
    }
    if (showCategories) {
      const catRows: Row[] = CATEGORIES.map((c) => ({ kind: 'category' as const, category: c }))
      if (otherAgents.length > 0) {
        return [{ kind: 'agent_category' as const }, ...catRows]
      }
      return catRows
    }
    const itemRows: Row[] = items.map((it) => ({ kind: 'item' as const, item: it }))
    // 全类型搜索态（categories 页 + 有 query）：把命中的伙伴排在最前面，即打即现
    if (page.kind === 'categories' && matchedAgents.length > 0) {
      return [
        ...matchedAgents.map((agent) => ({ kind: 'agent' as const, agent })),
        ...itemRows,
      ]
    }
    return itemRows
  }, [isAgentsPage, showCategories, otherAgents.length, matchedAgents, items, page.kind])

  const selectRow = useCallback((row: Row) => {
    if (row.kind === 'agent_category') {
      setPage({ kind: 'agents', label: t('chatx.mention.summonAgent') })
    } else if (row.kind === 'agent') {
      onSelectAgent?.(row.agent)
    } else if (row.kind === 'category') {
      setPage({ kind: 'category', type: row.category.type, label: row.category.label })
    } else {
      onSelect(row.item)
    }
  }, [onSelect, onSelectAgent, t])

  const goBackToCategories = useCallback(() => {
    setPage({ kind: 'categories' })
  }, [])

  // 鼠标点击外面关闭。**必须用 click，不是 mousedown**——
  // CategoryRow 的 onMouseDown 触发 setPage 后 React 同步 commit 把整个 rows 重建，
  // 旧 row 节点 detach；如果用 mousedown 监听，document 这层后跑时 e.target 已不在 DOM 树里，
  // containerRef.current.contains(target) 返回 false，会误判"点在外面"导致 onClose unmount，
  // 子页 page 状态丢失，鼠标点完看着就像"没反应"。click 在 element detach 后压根不 fire，规避此坑。
  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (!containerRef.current) return
      if (!containerRef.current.contains(e.target as Node)) onClose()
    }
    document.addEventListener('click', onDocClick)
    return () => document.removeEventListener('click', onDocClick)
  }, [onClose])

  // host textarea 通过 window 事件转发键盘
  useEffect(() => {
    function onKey(e: Event) {
      const detail = (e as CustomEvent<{ key: string }>).detail
      if (!detail) return
      if (detail.key === 'ArrowDown') {
        setActiveIdx((idx) => (rows.length === 0 ? 0 : (idx + 1) % rows.length))
      } else if (detail.key === 'ArrowUp') {
        setActiveIdx((idx) => (rows.length === 0 ? 0 : (idx - 1 + rows.length) % rows.length))
      } else if (detail.key === 'Enter' || detail.key === 'Tab' || detail.key === 'ArrowRight') {
        const sel = rows[activeIdx]
        if (sel) selectRow(sel)
      } else if (detail.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('liuruyan:mention-key', onKey as EventListener)
    return () => window.removeEventListener('liuruyan:mention-key', onKey as EventListener)
  }, [rows, activeIdx, selectRow, onClose])

  const style = useMemo<React.CSSProperties | undefined>(() => {
    if (!anchor) return undefined
    return {
      position: 'fixed',
      left: anchor.left,
      bottom: window.innerHeight - anchor.top + 6,
      maxHeight: 400,
      width: 380,
      zIndex: 1100,
    }
  }, [anchor])

  if (!anchor || !style) return null

  const headerText = showCategories
    ? (otherAgents.length > 0 ? t('chatx.mention.headerContextOrAgent') : t('chatx.mention.headerPinContext'))
    : page.kind === 'agents'
      ? (query ? t('chatx.mention.headerSummonQuery', { query }) : t('chatx.mention.headerSummonHint'))
      : page.kind === 'category'
        ? (query ? `${page.label} · "${query}"` : page.label)
        : (query ? t('chatx.mention.headerMatch', { query }) : t('chatx.mention.headerRecommended'))

  return (
    <div ref={containerRef} className="mention-dropdown" style={style}>
      <div className="mention-dropdown-header">
        <div className="mention-dropdown-header-left">
          {page.kind !== 'categories' && (
            <button
              type="button"
              className="mention-back-btn"
              onMouseDown={(e) => { e.preventDefault(); goBackToCategories() }}
              aria-label={t('chatx.mention.backAria')}
            >
              <ArrowLeft size={12} />
            </button>
          )}
          <span>{headerText}</span>
        </div>
        {loading && <span className="mention-dropdown-loading">…</span>}
      </div>
      <div className="mention-dropdown-list">
        {loading && rows.length === 0 && (
          <div className="mention-dropdown-empty">{t('chatx.mention.loading')}</div>
        )}
        {!loading && rows.length === 0 && (
          <div className="mention-dropdown-empty">
            {query
              ? t('chatx.mention.emptyMatch')
              : page.kind === 'agents'
                ? t('chatx.mention.emptyAgents')
                : page.kind === 'category' && page.type === 'code_context'
                  ? t('chatx.mention.emptySymbol')
                  : t('chatx.mention.emptyStartTyping')}
          </div>
        )}
        {rows.map((row, idx) => {
          if (row.kind === 'agent_category') {
            return (
              <div
                key="cat:agents"
                className={`mention-row mention-row--category ${idx === activeIdx ? 'mention-row--active' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  selectRow(row)
                }}
              >
                <span className="mention-row-icon"><Users size={14} /></span>
                <span className="mention-category-label">
                  {t('chatx.mention.summonAgent')}
                  <span className="mention-category-hint">{t('chatx.mention.summonCountHint', { count: otherAgents.length })}</span>
                </span>
                <span className="mention-category-chevron" aria-hidden="true">
                  <ChevronRight size={14} />
                </span>
              </div>
            )
          }
          if (row.kind === 'agent') {
            return (
              <AgentMentionRow
                key={`agent:${row.agent.id}`}
                agent={row.agent}
                active={idx === activeIdx}
                onMouseEnter={() => setActiveIdx(idx)}
                onSelect={() => selectRow(row)}
              />
            )
          }
          if (row.kind === 'category') {
            return (
              <CategoryRow
                key={`cat:${row.category.type}`}
                category={row.category}
                active={idx === activeIdx}
                onMouseEnter={() => setActiveIdx(idx)}
                onSelect={() => selectRow(row)}
              />
            )
          }
          return (
            <MentionRow
              key={`item:${row.item.type}:${row.item.path}:${idx}`}
              item={row.item}
              active={idx === activeIdx}
              onMouseEnter={() => setActiveIdx(idx)}
              onSelect={() => selectRow(row)}
            />
          )
        })}
      </div>
    </div>
  )
}

function AgentMentionRow({
  agent,
  active,
  onMouseEnter,
  onSelect,
}: {
  agent: Agent
  active: boolean
  onMouseEnter: () => void
  onSelect: () => void
}) {
  const { t } = useI18n()
  return (
    <div
      className={`mention-row mention-row--agent ${active ? 'mention-row--active' : ''}`}
      onMouseEnter={onMouseEnter}
      onMouseDown={(e) => {
        e.preventDefault()
        onSelect()
      }}
    >
      <span className="mention-row-icon mention-agent-avatar">
        <AgentAvatar
          name={agent.name}
          src={getAvatarSrc(agent)}
          wrapperClassName="mention-agent-avatar-wrap"
          imageClassName="mention-agent-avatar-img"
          plainClassName="mention-agent-avatar-fallback"
        />
      </span>
      <span className="mention-row-name mention-agent-name">@{agent.name}</span>
      <span className="mention-row-type mention-agent-badge">{t('chatx.mention.summonBadge')}</span>
      {agent.description && (
        <span className="mention-row-subtitle">{agent.description}</span>
      )}
    </div>
  )
}

function CategoryRow({
  category,
  active,
  onMouseEnter,
  onSelect,
}: {
  category: Category
  active: boolean
  onMouseEnter: () => void
  onSelect: () => void
}) {
  return (
    <div
      className={`mention-row mention-row--category ${active ? 'mention-row--active' : ''}`}
      onMouseEnter={onMouseEnter}
      onMouseDown={(e) => {
        e.preventDefault()
        onSelect()
      }}
    >
      <span className="mention-row-icon">{TYPE_ICONS[category.type]}</span>
      <span className="mention-category-label">{category.label}</span>
      <span className="mention-category-chevron" aria-hidden="true">
        <ChevronRight size={14} />
      </span>
    </div>
  )
}

// 大目录阈值：跟后端 DIRECTORY_PREVIEW_MAX_ENTRIES 对齐——超过这个数 pin 后会被一级清单截断
const LARGE_DIR_THRESHOLD = 200
// 后端 _count_dir_entries 的上限（DIR_ENTRIES_COUNT_CAP）；命中即显示 "≥N"
const DIR_ENTRIES_COUNT_CAP = 2000

function MentionRow({
  item,
  active,
  onMouseEnter,
  onSelect,
}: {
  item: ScopeItem
  active: boolean
  onMouseEnter: () => void
  onSelect: () => void
}) {
  const { t } = useI18n()
  const label = item.label || (item.type === 'code_context' ? item.path : item.path.split(/[\\/]/).pop() || item.path)
  const baseSubtitle = item.type === 'code_context' ? item.label || '' : item.path
  const isDirWithCount = item.type === 'directory' && typeof item.entries_count === 'number'
  const isLargeDir = isDirWithCount && (item.entries_count as number) >= LARGE_DIR_THRESHOLD
  const dirHint = isDirWithCount
    ? ((item.entries_count as number) >= DIR_ENTRIES_COUNT_CAP
        ? t('chatx.mention.dirEntriesCap', { count: item.entries_count as number })
        : t('chatx.mention.dirEntries', { count: item.entries_count as number }))
    : null
  const subtitle = dirHint ? (baseSubtitle ? `${baseSubtitle} · ${dirHint}` : dirHint) : baseSubtitle
  const subtitleTitle = isLargeDir
    ? t('chatx.mention.largeDirTitle', { threshold: LARGE_DIR_THRESHOLD })
    : undefined
  return (
    <div
      className={`mention-row ${active ? 'mention-row--active' : ''}`}
      onMouseEnter={onMouseEnter}
      onMouseDown={(e) => {
        e.preventDefault()
        onSelect()
      }}
    >
      <span className="mention-row-icon">{TYPE_ICONS[item.type]}</span>
      <span className="mention-row-name">{label}</span>
      <span className="mention-row-type">{TYPE_LABEL_SHORT[item.type]}</span>
      {subtitle && (
        <span
          className={`mention-row-subtitle ${isLargeDir ? 'mention-row-subtitle--warning' : ''}`}
          title={subtitleTitle}
        >
          {subtitle}
        </span>
      )}
    </div>
  )
}

// ====== 钩子：在 textarea 上检测 @ token、转发键盘事件 ======

export interface UseMentionControllerOptions {
  textareaRef: React.RefObject<HTMLTextAreaElement>
  input: string
  onInputChange: (next: string) => void
}

export interface MentionState {
  open: boolean
  query: string
  anchor: MentionAnchor | null
  atIndex: number
}

const INITIAL_STATE: MentionState = { open: false, query: '', anchor: null, atIndex: -1 }

function detectMention(input: string, cursor: number): { atIndex: number; query: string } | null {
  if (cursor <= 0) return null
  let i = cursor - 1
  while (i >= 0) {
    const ch = input[i]
    if (ch === '@') break
    if (/\s/.test(ch)) return null
    i--
  }
  if (i < 0) return null
  if (i > 0 && !/\s/.test(input[i - 1])) return null
  return { atIndex: i, query: input.slice(i + 1, cursor) }
}

export function useMentionController({ textareaRef, input, onInputChange }: UseMentionControllerOptions) {
  const [state, setState] = useState<MentionState>(INITIAL_STATE)

  const updateFromTextarea = useCallback(() => {
    const ta = textareaRef.current
    if (!ta) {
      setState(INITIAL_STATE)
      return
    }
    const cursor = ta.selectionStart ?? input.length
    const detected = detectMention(input, cursor)
    if (!detected) {
      setState((prev) => (prev.open ? INITIAL_STATE : prev))
      return
    }
    const rect = ta.getBoundingClientRect()
    setState({
      open: true,
      query: detected.query,
      atIndex: detected.atIndex,
      anchor: { left: rect.left, top: rect.top },
    })
  }, [input, textareaRef])

  useEffect(() => {
    updateFromTextarea()
  }, [input, updateFromTextarea])

  const handleSelect = useCallback((item: ScopeItem) => {
    const ta = textareaRef.current
    if (!ta) {
      setState(INITIAL_STATE)
      return
    }
    if (state.atIndex < 0) {
      setState(INITIAL_STATE)
      return
    }
    const cursor = ta.selectionStart ?? input.length
    const before = input.slice(0, state.atIndex)
    const after = input.slice(cursor)
    // 插入路径文本，随本轮消息发送给 Agent 按需读取，不再永久钉死到会话上下文。
    const insertText = item.path
    const nextInput = `${before}${insertText}${after}`.replace(/\s+$/, '') + ' '
    onInputChange(nextInput)
    setState(INITIAL_STATE)
    requestAnimationFrame(() => {
      ta.focus()
      const pos = before.length + insertText.length + 1
      ta.setSelectionRange(pos, pos)
    })
  }, [input, onInputChange, state.atIndex, textareaRef])

  const handleSelectAgent = useCallback((agent: Agent) => {
    const ta = textareaRef.current
    if (!ta) {
      setState(INITIAL_STATE)
      return
    }
    if (state.atIndex < 0) {
      setState(INITIAL_STATE)
      return
    }
    const cursor = ta.selectionStart ?? input.length
    const before = input.slice(0, state.atIndex)
    const after = input.slice(cursor)
    const insertText = `@${agent.name}`
    const nextInput = `${before}${insertText} ${after.replace(/^\s+/, '')}`
    onInputChange(nextInput)
    setState(INITIAL_STATE)
    requestAnimationFrame(() => {
      ta.focus()
      const pos = before.length + insertText.length + 1
      ta.setSelectionRange(pos, pos)
    })
  }, [input, onInputChange, state.atIndex, textareaRef])

  const handleClose = useCallback(() => {
    setState(INITIAL_STATE)
  }, [])

  const handleKeyDownIntercept = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!state.open) return false
    // 拦截集合：上下导航 / 选中 / 关闭。ArrowLeft / Backspace 不拦截，由 textarea 自然处理
    // —— 光标移出 @ 范围后 detectMention 会自动关闭 dropdown，体验更直观。
    // ArrowRight 等同 Enter（进入子类或选中），是统一分类菜单规范的常用操作。
    if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape', 'ArrowRight'].includes(e.key)) {
      e.preventDefault()
      window.dispatchEvent(new CustomEvent('liuruyan:mention-key', {
        detail: { key: e.key },
      }))
      return true
    }
    return false
  }, [state.open])

  return {
    state,
    handleSelect,
    handleSelectAgent,
    handleClose,
    handleKeyDownIntercept,
  }
}
