import './SkillPanel.css'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  Edit3,
  FileText,
  Info,
  Loader2,
  Minus,
  Package,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Sparkles,
  User,
  Wrench,
  X,
} from 'lucide-react'
import {
  AgentSkillInfo,
  AgentSkillsResponse,
  DevModeStatus,
  Skill,
  equipSkill,
  getAgentSkills,
  getDevStatus,
  getSkillContent,
  listSkills,
  reloadSkills,
  unequipSkill,
  updateSkillContent,
} from '../api/chat'
import { toggleDevMode } from '../api/toolsInventory'
import { getAvatarSrc } from './avatarUtils'
import { useConfirmDialog } from './ConfirmDialog'
import SkillPackPanel from './SkillPackPanel'
import { useI18n, t as tGlobal } from '../i18n'

// dev mode 手势与 ToolsInventory 保持一致：连点 5 下 / 1.5s 间隔重置
const DEV_GESTURE_CLICKS = 5
const DEV_GESTURE_TIMEOUT_MS = 1500
// SKILL.md body 上限（与后端 _SKILL_CONTENT_MAX_BYTES 对齐）
const SKILL_CONTENT_MAX_BYTES = 30_000

interface SkillPanelProps {
  onClose?: () => void
  currentAgentId?: string
}

interface AgentOption {
  id: string
  name: string
  avatar: string
  avatar_url?: string
}

type ViewMode = 'global' | 'agent' | 'marketplace'

interface SkillGroupDescriptor {
  key: string
  label: string
  isPack: boolean
  isDiscipline: boolean
}

function parsePackSkillName(name: string): { pack: string | null; shortName: string } {
  const idx = name.indexOf('__')
  if (idx > 0 && idx < name.length - 2) {
    return { pack: name.slice(0, idx), shortName: name.slice(idx + 2) }
  }
  return { pack: null, shortName: name }
}

function formatCategoryLabel(category: string | undefined): string {
  if (!category || category === '未分类') return tGlobal('settingsCore.skills.catGeneral')
  if (category === 'discipline') return tGlobal('settingsCore.skills.catDiscipline')
  return category
}

function getSkillGroup(skill: { name: string; category?: string }): SkillGroupDescriptor {
  if (skill.category === 'discipline') {
    return { key: 'cat:discipline', label: tGlobal('settingsCore.skills.catDiscipline'), isPack: false, isDiscipline: true }
  }
  const { pack } = parsePackSkillName(skill.name)
  if (pack) {
    return { key: `pack:${pack}`, label: pack, isPack: true, isDiscipline: false }
  }
  const label = formatCategoryLabel(skill.category)
  return { key: `cat:${label}`, label, isPack: false, isDiscipline: false }
}

function renderAgentAvatar(agent: AgentOption | undefined) {
  if (!agent) {
    return (
      <span className="sk-agent-avatar" aria-hidden="true">
        <User size={13} />
      </span>
    )
  }
  const src = getAvatarSrc(agent)
  if (src) {
    return <img className="sk-agent-avatar" src={src} alt="" />
  }
  return (
    <span className="sk-agent-avatar" aria-hidden="true">
      {agent.avatar || '🤖'}
    </span>
  )
}

/**
 * 工作模式专用徽章
 *
 * 显示在 category === 'discipline' 的 skill 卡片上。
 * 这类 skill 不通过 load_skill 工具按需加载——装备后会被 build_messages
 * 在工作模式触发时全文常驻 system prompt，作为做事时的行为约束。
 *
 * 未开 dev mode 时，点击 5 下手势进入开发者模式（调用方传 onClick）；
 * 已开 dev mode 时 badge 不再响应点击（用户走卡片上的编辑按钮）。
 */
function DisciplineBadge({
  category,
  onClick,
  isDev,
}: {
  category?: string
  onClick?: () => void
  isDev?: boolean
}) {
  const { t } = useI18n()
  if (category !== 'discipline') return null
  const clickable = !!onClick && !isDev
  return (
    <span
      className={`sk-discipline-badge${clickable ? ' is-clickable' : ''}`}
      onClick={
        clickable
          ? (e) => {
              e.stopPropagation()
              onClick?.()
            }
          : undefined
      }
      title={
        isDev
          ? t('settingsCore.skills.disciplineTipDev')
          : clickable
            ? t('settingsCore.skills.disciplineTipClick')
            : t('settingsCore.skills.disciplineTipDefault')
      }
    >
      <Shield size={10} />
      {isDev ? t('settingsCore.skills.disciplineEditable') : t('settingsCore.skills.disciplineWorkOnly')}
    </span>
  )
}

export default function SkillPanel({ onClose, currentAgentId }: SkillPanelProps) {
  const { t } = useI18n()
  const [viewMode, setViewMode] = useState<ViewMode>(currentAgentId ? 'agent' : 'global')
  const [selectedAgentId, setSelectedAgentId] = useState<string>(currentAgentId || '')
  const [agents, setAgents] = useState<AgentOption[]>([])
  // Tauri webview 不支持 window.confirm
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  const [globalSkills, setGlobalSkills] = useState<Skill[]>([])
  const [globalLoading, setGlobalLoading] = useState(false)
  const [globalGroupFilter, setGlobalGroupFilter] = useState<string>('all')
  const [selectedSkillDetail, setSelectedSkillDetail] = useState<Skill | AgentSkillInfo | null>(null)

  const [agentSkillData, setAgentSkillData] = useState<AgentSkillsResponse | null>(null)
  const [agentLoading, setAgentLoading] = useState(false)
  const [agentGroupFilter, setAgentGroupFilter] = useState<string>('all')
  const [equippingId, setEquippingId] = useState<string | null>(null)

  const [searchQuery, setSearchQuery] = useState('')
  const [packRefreshNonce, setPackRefreshNonce] = useState(0)
  const [packLoading, setPackLoading] = useState(false)
  const [agentDropdownOpen, setAgentDropdownOpen] = useState(false)
  const agentSelectorRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function handleMouseDown(e: MouseEvent) {
      if (
        agentDropdownOpen &&
        agentSelectorRef.current &&
        !agentSelectorRef.current.contains(e.target as Node)
      ) {
        setAgentDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', handleMouseDown)
    return () => document.removeEventListener('mousedown', handleMouseDown)
  }, [agentDropdownOpen])

  useEffect(() => {
    if (!selectedSkillDetail) return
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setSelectedSkillDetail(null)
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [selectedSkillDetail])

  // ====== 开发者模式 + 纪律编辑器（与 ToolsInventory 共用同一全局开关） ======
  const [devStatus, setDevStatus] = useState<DevModeStatus | null>(null)
  const [devClickCount, setDevClickCount] = useState(0)
  const [devToggleErr, setDevToggleErr] = useState<string | null>(null)
  const [devFlash, setDevFlash] = useState<string | null>(null)
  const gestureTimerRef = useRef<number | null>(null)

  const [editingSkill, setEditingSkill] = useState<string | null>(null)
  const [editContent, setEditContent] = useState('')
  const [editLoading, setEditLoading] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)

  const isDev = !!devStatus?.enabled
  const canToggleOff = !!devStatus?.can_toggle_off

  useEffect(() => {
    void refreshDevStatus()
    return () => {
      if (gestureTimerRef.current !== null) {
        window.clearTimeout(gestureTimerRef.current)
        gestureTimerRef.current = null
      }
    }
  }, [])

  async function refreshDevStatus() {
    try {
      setDevStatus(await getDevStatus())
    } catch (err) {
      console.warn('[SkillPanel] getDevStatus failed:', err)
      setDevStatus({
        enabled: false,
        via_env: false,
        via_runtime_toggle: false,
        can_toggle_off: true,
      })
    }
  }

  async function handleDisciplineClick(_skillName: string) {
    if (devStatus?.via_env) return
    if (devStatus?.enabled) return
    setDevToggleErr(null)
    if (gestureTimerRef.current !== null) {
      window.clearTimeout(gestureTimerRef.current)
      gestureTimerRef.current = null
    }
    const next = devClickCount + 1
    setDevClickCount(next)
    console.log(`[SkillPanel] discipline click ${next}/${DEV_GESTURE_CLICKS}`)
    if (next >= DEV_GESTURE_CLICKS) {
      setDevClickCount(0)
      try {
        await toggleDevMode(true)
        await refreshDevStatus()
        setDevFlash(t('settingsCore.skills.enteredDevFlash'))
        window.setTimeout(() => setDevFlash(null), 2500)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[SkillPanel] toggleDevMode(true) failed:', err)
        setDevToggleErr(msg)
      }
      return
    }
    gestureTimerRef.current = window.setTimeout(() => {
      setDevClickCount(0)
      gestureTimerRef.current = null
    }, DEV_GESTURE_TIMEOUT_MS)
  }

  async function handleExitDev() {
    if (!canToggleOff) return
    const ok = await askConfirm(
      t('settingsCore.skills.exitDevTitle'),
      t('settingsCore.skills.exitDevMessage'),
      'warning',
      t('settingsCore.skills.exitDevConfirm'),
    )
    if (!ok) return
    setDevToggleErr(null)
    setEditingSkill(null)
    setEditContent('')
    setEditError(null)
    try {
      await toggleDevMode(false)
      await refreshDevStatus()
      setDevFlash(t('settingsCore.skills.exitedDevFlash'))
      window.setTimeout(() => setDevFlash(null), 2500)
    } catch (err) {
      setDevToggleErr(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleStartEdit(skillName: string) {
    setEditError(null)
    setEditingSkill(skillName)
    setEditContent('')
    setEditLoading(true)
    try {
      const data = await getSkillContent(skillName)
      setEditContent(data.content || '')
    } catch (err) {
      setEditError(err instanceof Error ? err.message : String(err))
      setEditingSkill(null)
    } finally {
      setEditLoading(false)
    }
  }

  function handleCancelEdit() {
    if (editLoading) return
    setEditingSkill(null)
    setEditContent('')
    setEditError(null)
  }

  async function handleSaveEdit() {
    if (!editingSkill) return
    setEditLoading(true)
    setEditError(null)
    try {
      await updateSkillContent(editingSkill, editContent)
      await loadGlobalSkills()
      const savedName = editingSkill
      setEditingSkill(null)
      setEditContent('')
      setDevFlash(t('settingsCore.skills.savedSkillFlash', { name: savedName }))
      window.setTimeout(() => setDevFlash(null), 2500)
    } catch (err) {
      setEditError(err instanceof Error ? err.message : String(err))
    } finally {
      setEditLoading(false)
    }
  }

  useEffect(() => {
    try {
      const raw = localStorage.getItem('liuryan_agents') || '[]'
      const parsed = JSON.parse(raw)
      const list: AgentOption[] = parsed.map((agent: any) => ({
        id: agent.id,
        name: agent.name,
        avatar: agent.avatar || '🤖',
        avatar_url: agent.avatar_url || undefined,
      }))
      setAgents(list)
      if (!currentAgentId && list.length > 0) {
        setSelectedAgentId((prev) => prev || list[0].id)
      }
    } catch {
      setAgents([])
    }
  }, [currentAgentId])

  useEffect(() => {
    if (viewMode === 'global') {
      void loadGlobalSkills()
      return
    }
    if (viewMode === 'agent' && selectedAgentId) {
      void loadAgentSkills(selectedAgentId)
    }
  }, [viewMode, selectedAgentId])

  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId)

  async function loadGlobalSkills() {
    setGlobalLoading(true)
    try {
      setGlobalSkills(await listSkills())
    } finally {
      setGlobalLoading(false)
    }
  }

  async function loadAgentSkills(agentId: string) {
    setAgentLoading(true)
    try {
      setAgentSkillData(await getAgentSkills(agentId))
    } finally {
      setAgentLoading(false)
    }
  }

  async function handleReload() {
    if (viewMode === 'marketplace') {
      setPackRefreshNonce((n) => n + 1)
      void reloadSkills()
      return
    }
    await reloadSkills()
    if (viewMode === 'global') {
      await loadGlobalSkills()
      return
    }
    if (selectedAgentId) {
      await loadAgentSkills(selectedAgentId)
    }
  }

  async function handleEquip(skillName: string) {
    if (!selectedAgentId) return
    setEquippingId(skillName)
    try {
      await equipSkill(selectedAgentId, skillName)
      await loadAgentSkills(selectedAgentId)
    } finally {
      setEquippingId(null)
    }
  }

  async function handleUnequip(skillName: string) {
    if (!selectedAgentId) return
    setEquippingId(skillName)
    try {
      await unequipSkill(selectedAgentId, skillName)
      await loadAgentSkills(selectedAgentId)
    } finally {
      setEquippingId(null)
    }
  }

  const normalizedQuery = searchQuery.trim().toLowerCase()

  // 全局技能池分组统计（工作纪律 / 内置分类 / 插件包来源）
  const globalGroups = useMemo(() => {
    const map = new Map<string, { meta: SkillGroupDescriptor; count: number }>()
    for (const skill of globalSkills) {
      const meta = getSkillGroup(skill)
      const prev = map.get(meta.key)
      if (prev) {
        prev.count += 1
      } else {
        map.set(meta.key, { meta, count: 1 })
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.meta.isDiscipline !== b.meta.isDiscipline) return a.meta.isDiscipline ? -1 : 1
      if (a.meta.isPack !== b.meta.isPack) return a.meta.isPack ? 1 : -1
      return b.count - a.count
    })
  }, [globalSkills])

  useEffect(() => {
    if (globalGroupFilter !== 'all' && !globalGroups.some((g) => g.meta.key === globalGroupFilter)) {
      setGlobalGroupFilter('all')
    }
  }, [globalGroupFilter, globalGroups])

  // 角色技能仓库分组
  const agentRepoGroups = useMemo(() => {
    if (!agentSkillData) return []
    const all = agentSkillData.all_skills.length > 0
      ? agentSkillData.all_skills
      : Object.values(agentSkillData.by_category).flat()

    const map = new Map<string, { meta: SkillGroupDescriptor; skills: AgentSkillInfo[] }>()
    for (const skill of all) {
      const meta = getSkillGroup(skill)
      const prev = map.get(meta.key)
      if (prev) {
        prev.skills.push(skill)
      } else {
        map.set(meta.key, { meta, skills: [skill] })
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.meta.isDiscipline !== b.meta.isDiscipline) return a.meta.isDiscipline ? -1 : 1
      if (a.meta.isPack !== b.meta.isPack) return a.meta.isPack ? 1 : -1
      return b.skills.length - a.skills.length
    })
  }, [agentSkillData])

  useEffect(() => {
    if (agentGroupFilter !== 'all' && !agentRepoGroups.some((g) => g.meta.key === agentGroupFilter)) {
      setAgentGroupFilter('all')
    }
  }, [agentGroupFilter, agentRepoGroups])

  function matchesSkillQuery(skill: { name: string; display_name?: string; description: string; tags?: string[] }): boolean {
    if (!normalizedQuery) return true
    const haystack = [
      skill.name,
      skill.display_name ?? '',
      skill.description ?? '',
      ...(skill.tags ?? []),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(normalizedQuery)
  }

  function renderSkillDisciplineNote(skill: AgentSkillInfo) {
    if (skill.category !== 'discipline') return null
    return (
      <div className="sk-discipline-note">
        <Shield size={11} />
        <span>{t('settingsCore.skills.disciplineNote')}</span>
      </div>
    )
  }

  function renderGlobalView() {
    const filtered = globalSkills.filter((skill) => {
      if (!matchesSkillQuery(skill)) return false
      if (globalGroupFilter === 'all') return true
      return getSkillGroup(skill).key === globalGroupFilter
    })

    return (
      <div className="sk-view">
        <section className="sk-section" aria-label={t('settingsCore.skills.globalPool')}>
          <div className="sk-section-head">
            <div className="sk-section-title">
              <span>{t('settingsCore.skills.globalPool')}</span>
              <span className="sk-count-pill">{filtered.length}</span>
              {filtered.length !== globalSkills.length && (
                <span className="sk-section-note">{t('settingsCore.skills.ofTotal', { total: globalSkills.length })}</span>
              )}
            </div>
            <span className="sk-section-note">{t('settingsCore.skills.globalPoolNote')}</span>
          </div>

          {globalGroups.length > 1 && (
            <div className="sk-filter-row" role="tablist" aria-label={t('settingsCore.skills.filterByCategoryAria')}>
              <button
                type="button"
                className={`sk-chip${globalGroupFilter === 'all' ? ' is-active' : ''}`}
                onClick={() => setGlobalGroupFilter('all')}
              >
                <span>{t('settingsCore.common.all')}</span>
                <span className="sk-chip-count">{globalSkills.length}</span>
              </button>
              {globalGroups.map(({ meta, count }) => (
                <button
                  key={meta.key}
                  type="button"
                  className={`sk-chip${globalGroupFilter === meta.key ? ' is-active' : ''}`}
                  onClick={() => setGlobalGroupFilter(meta.key)}
                >
                  {meta.isPack && <Package size={11} />}
                  {meta.isDiscipline && <Shield size={11} />}
                  <span>{meta.label}</span>
                  <span className="sk-chip-count">{count}</span>
                </button>
              ))}
            </div>
          )}

          {globalLoading && globalSkills.length === 0 ? (
            <div className="sk-skeleton-grid" aria-busy="true">
              <div className="sk-skeleton-card" />
              <div className="sk-skeleton-card" />
              <div className="sk-skeleton-card" />
              <div className="sk-skeleton-card" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="sk-empty-card">
              <div className="sk-empty-emblem">
                <Search size={18} />
              </div>
              <p className="sk-empty-title">{t('settingsCore.skills.noMatchTitle')}</p>
              <p className="sk-empty-sub">
                {t('settingsCore.skills.noMatchGlobalSub')}
              </p>
            </div>
          ) : (
            <div className="sk-grid">
              {filtered.map((skill) => {
                const isDiscipline = skill.category === 'discipline'
                const isEditing = editingSkill === skill.name
                const showEditTrigger = isDev && isDiscipline && !isEditing
                const overBudget = editContent.length > SKILL_CONTENT_MAX_BYTES
                const { pack, shortName } = parsePackSkillName(skill.name)
                const titleText = skill.display_name || shortName
                const hasCustomCategory =
                  !!skill.category &&
                  skill.category !== '未分类' &&
                  skill.category !== 'discipline'
                const hasFoot = hasCustomCategory || (skill.tags && skill.tags.length > 0)

                return (
                  <div
                    key={skill.name}
                    className={`sk-card-wrap${isEditing ? ' is-editing' : ''}`}
                  >
                    <article
                      className={`sk-card${skill.disabled ? ' is-disabled' : ''}${isEditing ? ' is-editing' : ''}`}
                    >
                      <div className="sk-card-top">
                        <div
                          className={`sk-card-identity${!isEditing ? ' is-clickable' : ''}`}
                          onClick={() => {
                            if (!isEditing) setSelectedSkillDetail(skill)
                          }}
                        >
                          <div className="sk-card-title-row">
                            <h4 className="sk-card-name">{titleText}</h4>
                            {pack && <span className="sk-pill is-mono">{pack}</span>}
                            <DisciplineBadge
                              category={skill.category}
                              onClick={() => void handleDisciplineClick(skill.name)}
                              isDev={isDev}
                            />
                            {skill.disabled && <span className="sk-pill is-muted">{t('settingsCore.skills.statusDisabled')}</span>}
                          </div>
                          <p className="sk-card-desc">{skill.description || t('settingsCore.skills.noDescription')}</p>
                        </div>

                        <div className="sk-card-actions">
                          {isEditing ? (
                            <>
                              <button
                                type="button"
                                className="sk-icon-btn is-save"
                                onClick={() => void handleSaveEdit()}
                                disabled={editLoading || overBudget}
                                title={overBudget ? t('settingsCore.skills.overByteLimit') : t('settingsCore.common.save')}
                              >
                                {editLoading ? (
                                  <Loader2 size={14} className="spin" />
                                ) : (
                                  <Check size={14} />
                                )}
                              </button>
                              <button
                                type="button"
                                className="sk-icon-btn is-danger"
                                onClick={handleCancelEdit}
                                disabled={editLoading}
                                title={t('settingsCore.common.cancel')}
                              >
                                <X size={14} />
                              </button>
                            </>
                          ) : (
                            <>
                              {showEditTrigger && (
                                <button
                                  type="button"
                                  className="sk-icon-btn"
                                  onClick={() => void handleStartEdit(skill.name)}
                                  title={t('settingsCore.skills.editDisciplineTitle')}
                                >
                                  <Edit3 size={14} />
                                </button>
                              )}
                              <button
                                type="button"
                                className="sk-btn sk-btn-ghost"
                                onClick={() => setSelectedSkillDetail(skill)}
                                title={t('settingsCore.skills.viewDetailTitle')}
                              >
                                <Info size={13} />
                                <span>{t('settingsCore.skills.detailBtn')}</span>
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {hasFoot && (
                        <div className="sk-card-foot">
                          <div className="sk-card-tags">
                            {hasCustomCategory && !pack && (
                              <span className="sk-pill">{skill.category}</span>
                            )}
                            {skill.tags?.slice(0, 3).map((tag) => (
                              <span key={tag} className="sk-pill is-muted">
                                {tag}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}
                    </article>

                    {isEditing && (
                      <div className="sk-edit-zone">
                        {editError && (
                          <div className="sk-edit-error">
                            <X size={12} /> {editError}
                          </div>
                        )}
                        {editLoading && !editContent && (
                          <div className="sk-edit-loading">
                            <Loader2 size={13} className="spin" /> {t('settingsCore.skills.loadingContent')}
                          </div>
                        )}
                        <textarea
                          className="sk-edit-textarea"
                          value={editContent}
                          onChange={(e) => setEditContent(e.target.value)}
                          placeholder={t('settingsCore.skills.editPlaceholder')}
                          spellCheck={false}
                          disabled={editLoading && !editContent}
                          rows={16}
                        />
                        <div className="sk-edit-meta">
                          <span className={overBudget ? 'is-over' : undefined}>
                            {t('settingsCore.skills.editByteCount', { chars: editContent.length.toLocaleString(), max: SKILL_CONTENT_MAX_BYTES.toLocaleString() })}
                          </span>
                          <span className="sk-edit-warn">
                            {t('settingsCore.skills.editSyncWarn')}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    )
  }

  function renderAgentView() {
    const equippedCards =
      agentSkillData && agentSkillData.equipped_details.length > 0
        ? agentSkillData.equipped_details
        : agentSkillData?.all_skills.filter((skill) => skill.equipped) ?? []
    const equippedCount = equippedCards.length
    const recommended = agentSkillData?.recommended ?? []

    const visibleGroups = agentRepoGroups
      .filter((g) => agentGroupFilter === 'all' || g.meta.key === agentGroupFilter)
      .map((g) => ({
        ...g,
        skills: g.skills.filter((s) => matchesSkillQuery(s)),
      }))
      .filter((g) => g.skills.length > 0)

    const visibleRepoCount = visibleGroups.reduce((acc, g) => acc + g.skills.length, 0)

    return (
      <div className="sk-view">
        {/* ===== 角色选择与状态条 ===== */}
        <section className="sk-agent-bar" aria-label={t('settingsCore.skills.activeAgentAria')}>
          <div className="sk-agent-bar-left">
            <div className="sk-agent-picker" ref={agentSelectorRef}>
              <button
                type="button"
                className="sk-agent-trigger"
                onClick={() => setAgentDropdownOpen((open) => !open)}
                aria-expanded={agentDropdownOpen}
              >
                {renderAgentAvatar(selectedAgent)}
                <span>{selectedAgent ? selectedAgent.name : t('settingsCore.skills.selectAgent')}</span>
                <ChevronDown
                  size={14}
                  className={`sk-agent-chevron${agentDropdownOpen ? ' is-open' : ''}`}
                />
              </button>

              {agentDropdownOpen && (
                <div className="sk-agent-menu" role="listbox">
                  {agents.length === 0 ? (
                    <div className="sk-agent-option">{t('settingsCore.skills.noAgents')}</div>
                  ) : (
                    agents.map((agent) => (
                      <button
                        key={agent.id}
                        type="button"
                        className={`sk-agent-option${
                          agent.id === selectedAgentId ? ' is-selected' : ''
                        }`}
                        onClick={() => {
                          setSelectedAgentId(agent.id)
                          setAgentDropdownOpen(false)
                        }}
                      >
                        {renderAgentAvatar(agent)}
                        <span className="sk-agent-option-name">{agent.name}</span>
                        {agent.id === selectedAgentId && (
                          <Check size={14} className="sk-agent-option-check" />
                        )}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

            <span className="sk-agent-caption">
              {t('settingsCore.skills.agentCaption')}
            </span>
          </div>

          {agentSkillData && (
            <div className="sk-telemetry" aria-label={t('settingsCore.skills.equipStatsAria')}>
              <span className="sk-telemetry-item">
                <span className={`sk-dot ${equippedCount > 0 ? 'is-ok' : 'is-idle'}`} />
                {t('settingsCore.skills.statusEquipped')} <strong className="sk-telemetry-num">{equippedCount}</strong>
              </span>
              <span className="sk-telemetry-sep" aria-hidden="true" />
              <span className="sk-telemetry-item">
                {t('settingsCore.skills.availableLabel')} <strong className="sk-telemetry-num">{agentSkillData.total_available}</strong>
              </span>
            </div>
          )}
        </section>

        {!selectedAgentId ? (
          <div className="sk-empty-card">
            <div className="sk-empty-emblem">
              <User size={19} />
            </div>
            <p className="sk-empty-title">{t('settingsCore.skills.selectAgentPromptTitle')}</p>
            <p className="sk-empty-sub">{t('settingsCore.skills.selectAgentPromptSub')}</p>
          </div>
        ) : agentLoading && !agentSkillData ? (
          <div className="sk-skeleton-grid" aria-busy="true">
            <div className="sk-skeleton-card" />
            <div className="sk-skeleton-card" />
            <div className="sk-skeleton-card" />
            <div className="sk-skeleton-card" />
          </div>
        ) : !agentSkillData ? null : (
          <>
            {/* ===== 当前装备 ===== */}
            <section className="sk-section" aria-label={t('settingsCore.skills.currentlyEquipped')}>
              <div className="sk-section-head">
                <div className="sk-section-title">
                  <span>{t('settingsCore.skills.currentlyEquipped')}</span>
                  <span className="sk-count-pill">{equippedCount}</span>
                </div>
              </div>

              {equippedCount > 0 ? (
                <div className="sk-grid is-compact">
                  {equippedCards.map((skill) => {
                    const { pack, shortName } = parsePackSkillName(skill.name)
                    const titleText = skill.display_name || shortName
                    return (
                      <article key={skill.name} className="sk-card">
                        <div className="sk-card-top">
                          <div
                            className="sk-card-identity is-clickable"
                            onClick={() => setSelectedSkillDetail(skill)}
                          >
                            <div className="sk-card-title-row">
                              <span className="sk-dot is-ok" aria-hidden="true" />
                              <h4 className="sk-card-name">{titleText}</h4>
                              <DisciplineBadge category={skill.category} isDev={isDev} />
                            </div>
                            {skill.description && (
                              <p className="sk-card-desc">{skill.description}</p>
                            )}
                          </div>

                          <button
                            type="button"
                            className="sk-icon-btn is-danger"
                            onClick={() => void handleUnequip(skill.name)}
                            disabled={equippingId === skill.name}
                            title={t('settingsCore.skills.unequipTitle')}
                            aria-label={t('settingsCore.skills.unequipAria', { name: titleText })}
                          >
                            {equippingId === skill.name ? (
                              <Loader2 size={13} className="spin" />
                            ) : (
                              <X size={14} />
                            )}
                          </button>
                        </div>

                        {(pack || skill.category === 'discipline') && (
                          <div className="sk-card-foot">
                            <div className="sk-card-tags">
                              {pack && <span className="sk-pill is-mono">{pack}</span>}
                              {renderSkillDisciplineNote(skill)}
                            </div>
                          </div>
                        )}
                      </article>
                    )
                  })}
                </div>
              ) : (
                <div className="sk-empty-card is-compact">
                  <div className="sk-empty-emblem">
                    <Shield size={17} />
                  </div>
                  <div>
                    <p className="sk-empty-title">{t('settingsCore.skills.noEquippedTitle')}</p>
                    <p className="sk-empty-sub">
                      {t('settingsCore.skills.noEquippedSub')}
                    </p>
                  </div>
                </div>
              )}
            </section>

            {/* ===== 推荐装备 ===== */}
            {recommended.length > 0 && (
              <section className="sk-section" aria-label={t('settingsCore.skills.recommended')}>
                <div className="sk-section-head">
                  <div className="sk-section-title">
                    <Sparkles size={13} />
                    <span>{t('settingsCore.skills.recommended')}</span>
                    <span className="sk-count-pill">{recommended.length}</span>
                  </div>
                  <span className="sk-section-note">{t('settingsCore.skills.recommendedNote')}</span>
                </div>

                <div className="sk-grid is-compact">
                  {recommended.map((skill) => {
                    const { pack, shortName } = parsePackSkillName(skill.name)
                    const titleText = skill.display_name || shortName
                    return (
                      <article key={skill.name} className="sk-card">
                        <div className="sk-card-top">
                          <div
                            className="sk-card-identity is-clickable"
                            onClick={() => setSelectedSkillDetail(skill)}
                          >
                            <div className="sk-card-title-row">
                              <h4 className="sk-card-name">{titleText}</h4>
                              {pack && <span className="sk-pill is-mono">{pack}</span>}
                              <DisciplineBadge category={skill.category} isDev={isDev} />
                            </div>
                            <p className="sk-card-desc">{skill.description || t('settingsCore.skills.noDescription')}</p>
                          </div>

                          <button
                            type="button"
                            className="sk-btn sk-btn-primary"
                            onClick={() => void handleEquip(skill.name)}
                            disabled={equippingId === skill.name}
                          >
                            {equippingId === skill.name ? (
                              <Loader2 size={13} className="spin" />
                            ) : (
                              <>
                                <Plus size={13} />
                                <span>{t('settingsCore.skills.equipBtn')}</span>
                              </>
                            )}
                          </button>
                        </div>

                        {renderSkillDisciplineNote(skill)}
                      </article>
                    )
                  })}
                </div>
              </section>
            )}

            {/* ===== 技能仓库 ===== */}
            <section className="sk-section" aria-label={t('settingsCore.skills.skillRepo')}>
              <div className="sk-section-head">
                <div className="sk-section-title">
                  <span>{t('settingsCore.skills.skillRepo')}</span>
                  <span className="sk-count-pill">{visibleRepoCount}</span>
                  {visibleRepoCount !== agentSkillData.total_available && (
                    <span className="sk-section-note">
                      {t('settingsCore.skills.ofTotalAvailable', { total: agentSkillData.total_available })}
                    </span>
                  )}
                </div>
              </div>

              {agentRepoGroups.length > 1 && (
                <div className="sk-filter-row" role="tablist" aria-label={t('settingsCore.skills.filterRepoAria')}>
                  <button
                    type="button"
                    className={`sk-chip${agentGroupFilter === 'all' ? ' is-active' : ''}`}
                    onClick={() => setAgentGroupFilter('all')}
                  >
                    <span>{t('settingsCore.common.all')}</span>
                    <span className="sk-chip-count">{agentSkillData.total_available}</span>
                  </button>
                  {agentRepoGroups.map(({ meta, skills }) => (
                    <button
                      key={meta.key}
                      type="button"
                      className={`sk-chip${agentGroupFilter === meta.key ? ' is-active' : ''}`}
                      onClick={() => setAgentGroupFilter(meta.key)}
                    >
                      {meta.isPack && <Package size={11} />}
                      {meta.isDiscipline && <Shield size={11} />}
                      <span>{meta.label}</span>
                      <span className="sk-chip-count">{skills.length}</span>
                    </button>
                  ))}
                </div>
              )}

              {visibleGroups.length === 0 ? (
                <div className="sk-empty-card">
                  <div className="sk-empty-emblem">
                    <Search size={18} />
                  </div>
                  <p className="sk-empty-title">{t('settingsCore.skills.noMatchTitle')}</p>
                  <p className="sk-empty-sub">
                    {t('settingsCore.skills.noMatchAgentSub')}
                  </p>
                </div>
              ) : (
                visibleGroups.map(({ meta, skills }) => (
                  <div key={meta.key} className="sk-cat-group">
                    {agentGroupFilter === 'all' && (
                      <div className="sk-cat-label">
                        {meta.isPack && <Package size={12} />}
                        {meta.isDiscipline && <Shield size={12} />}
                        <span>{meta.label}</span>
                        <span>({skills.length})</span>
                      </div>
                    )}

                    <div className="sk-grid">
                      {skills.map((skill) => {
                        const { pack, shortName } = parsePackSkillName(skill.name)
                        const titleText = skill.display_name || shortName
                        return (
                          <article key={skill.name} className="sk-card">
                            <div className="sk-card-top">
                              <div
                                className="sk-card-identity is-clickable"
                                onClick={() => setSelectedSkillDetail(skill)}
                              >
                                <div className="sk-card-title-row">
                                  <h4 className="sk-card-name">{titleText}</h4>
                                  {skill.equipped && (
                                    <span className="sk-pill is-ok">
                                      <span className="sk-pill-dot" />
                                      {t('settingsCore.skills.statusEquipped')}
                                    </span>
                                  )}
                                  {pack && agentGroupFilter === 'all' && (
                                    <span className="sk-pill is-mono">{pack}</span>
                                  )}
                                  <DisciplineBadge category={skill.category} isDev={isDev} />
                                </div>
                                <p className="sk-card-desc">{skill.description || t('settingsCore.skills.noDescription')}</p>
                              </div>

                              <div className="sk-card-actions">
                                {skill.equipped ? (
                                  <button
                                    type="button"
                                    className="sk-btn sk-btn-danger-quiet"
                                    onClick={() => void handleUnequip(skill.name)}
                                    disabled={equippingId === skill.name}
                                    title={t('settingsCore.skills.unequipBtnTitle')}
                                  >
                                    {equippingId === skill.name ? (
                                      <Loader2 size={13} className="spin" />
                                    ) : (
                                      <>
                                        <Minus size={13} />
                                        <span>{t('settingsCore.skills.unequipBtn')}</span>
                                      </>
                                    )}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="sk-btn"
                                    onClick={() => void handleEquip(skill.name)}
                                    disabled={equippingId === skill.name}
                                  >
                                    {equippingId === skill.name ? (
                                      <Loader2 size={13} className="spin" />
                                    ) : (
                                      <>
                                        <Plus size={13} />
                                        <span>{t('settingsCore.skills.equipBtn')}</span>
                                      </>
                                    )}
                                  </button>
                                )}
                              </div>
                            </div>

                            {renderSkillDisciplineNote(skill)}
                          </article>
                        )
                      })}
                    </div>
                  </div>
                ))
              )}
            </section>
          </>
        )}
      </div>
    )
  }

  return (
    <div className="panel skill-panel skill-panel--embedded">
      <div className="panel-header">
        <h2>
          <Wrench size={17} className="sk-header-icon" />
          <span>{t('settingsCore.skills.title')}</span>
        </h2>
        <div className="panel-header-actions">
          <button
            type="button"
            className="sk-header-btn"
            onClick={() => void handleReload()}
            title={viewMode === 'marketplace' ? t('settingsCore.skills.reloadPacksTitle') : t('settingsCore.skills.reloadSkillsTitle')}
            disabled={globalLoading || agentLoading || packLoading}
          >
            <RefreshCw
              size={15}
              className={globalLoading || agentLoading || packLoading ? 'spin' : ''}
            />
          </button>
          {onClose && (
            <button
              type="button"
              className="sk-header-btn"
              onClick={onClose}
              title={t('settingsCore.common.close')}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>

      {/* Dev mode 状态条 */}
      {(isDev || devToggleErr || devFlash) && (
        <div className="sk-dev-bar">
          {devToggleErr && (
            <div className="sk-dev-notice is-err">
              <X size={13} />
              <span>{devToggleErr}</span>
            </div>
          )}
          {devFlash && (
            <div className="sk-dev-notice is-ok">
              <Check size={13} />
              <span>{devFlash}</span>
            </div>
          )}
          {isDev && (
            <div className="sk-dev-notice is-warn">
              <ShieldAlert size={13} />
              <span>
                <strong>{t('settingsCore.tools.devModeActive')}</strong>
                {devStatus?.via_env ? '（env LIURUYAN_DEV_MODE）' : t('settingsCore.tools.devModeViaGesture')}
                {t('settingsCore.skills.devModeHint')}
              </span>
              {canToggleOff && (
                <button
                  type="button"
                  className="sk-dev-exit-btn"
                  onClick={() => void handleExitDev()}
                >
                  {t('settingsCore.skills.exitDevTitle')}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      <div className="panel-toolbar">
        <div className="view-mode-switch" role="tablist" aria-label={t('settingsCore.skills.viewSwitchAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'global'}
            className={`mode-btn ${viewMode === 'global' ? 'active' : ''}`}
            onClick={() => setViewMode('global')}
          >
            <Shield size={14} />
            <span>{t('settingsCore.skills.globalPool')}</span>
            {globalSkills.length > 0 && (
              <span className="sk-seg-count">{globalSkills.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'agent'}
            className={`mode-btn ${viewMode === 'agent' ? 'active' : ''}`}
            onClick={() => setViewMode('agent')}
          >
            <User size={14} />
            <span>{t('settingsCore.skills.tabAgent')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'marketplace'}
            className={`mode-btn ${viewMode === 'marketplace' ? 'active' : ''}`}
            onClick={() => setViewMode('marketplace')}
          >
            <Package size={14} />
            <span>{t('settingsCore.skills.tabMarketplace')}</span>
          </button>
        </div>

        <div className="search-box">
          <Search size={14} />
          <input
            type="text"
            placeholder={viewMode === 'marketplace' ? t('settingsCore.skills.searchPacksPlaceholder') : t('settingsCore.skills.searchSkillsPlaceholder')}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="skill-search-clear"
              onClick={() => setSearchQuery('')}
              aria-label={t('settingsCore.common.clearSearch')}
              title={t('settingsCore.common.clearSearch')}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="panel-content skill-list">
        {viewMode === 'global' && renderGlobalView()}
        {viewMode === 'agent' && renderAgentView()}
        {viewMode === 'marketplace' && (
          <SkillPackPanel
            searchQuery={searchQuery}
            refreshNonce={packRefreshNonce}
            onLoadingChange={setPackLoading}
            onPacksMutated={() => {
              void reloadSkills().then(() => {
                void loadGlobalSkills()
              })
            }}
          />
        )}
      </div>

      {selectedSkillDetail && (
        <div
          className="sk-modal-backdrop"
          onClick={() => setSelectedSkillDetail(null)}
          role="dialog"
          aria-modal="true"
          aria-label={t('settingsCore.skills.detailModalAria')}
        >
          <div className="sk-modal" onClick={(event) => event.stopPropagation()}>
            <div className="sk-modal-head">
              <div className="sk-modal-emblem">
                <FileText size={18} />
              </div>
              <div className="sk-modal-heading">
                <h3 className="sk-modal-title">
                  {selectedSkillDetail.display_name ||
                    parsePackSkillName(selectedSkillDetail.name).shortName}
                </h3>
                <div className="sk-modal-slug">{selectedSkillDetail.name}</div>
              </div>
              <button
                type="button"
                className="sk-icon-btn"
                onClick={() => setSelectedSkillDetail(null)}
                title={t('settingsCore.common.close')}
                aria-label={t('settingsCore.skills.closeDetailAria')}
              >
                <X size={16} />
              </button>
            </div>

            <div className="sk-modal-body">
              <p className="sk-modal-desc">
                {selectedSkillDetail.description || t('settingsCore.skills.noDescription')}
              </p>

              <div className="sk-modal-meta-grid">
                <div className="sk-modal-meta-item">
                  <span>{t('settingsCore.skills.metaCategory')}</span>
                  <strong>{formatCategoryLabel(selectedSkillDetail.category)}</strong>
                </div>
                <div className="sk-modal-meta-item">
                  <span>{t('settingsCore.skills.metaStatus')}</span>
                  <strong>
                    {'equipped' in selectedSkillDetail
                      ? selectedSkillDetail.equipped
                        ? t('settingsCore.skills.statusEquipped')
                        : t('settingsCore.skills.statusUnequipped')
                      : selectedSkillDetail.disabled
                        ? t('settingsCore.skills.statusDisabled')
                        : t('settingsCore.skills.statusEquippable')}
                  </strong>
                </div>
                {parsePackSkillName(selectedSkillDetail.name).pack && (
                  <div className="sk-modal-meta-item is-wide is-mono">
                    <span>{t('settingsCore.skills.metaPack')}</span>
                    <strong>{parsePackSkillName(selectedSkillDetail.name).pack}</strong>
                  </div>
                )}
                {'path' in selectedSkillDetail && selectedSkillDetail.path && (
                  <div className="sk-modal-meta-item is-wide is-mono">
                    <span>{t('settingsCore.skills.metaPath')}</span>
                    <strong>{selectedSkillDetail.path}</strong>
                  </div>
                )}
              </div>

              {selectedSkillDetail.tags && selectedSkillDetail.tags.length > 0 && (
                <div className="sk-modal-tags">
                  {selectedSkillDetail.tags.map((tag) => (
                    <span key={tag} className="sk-pill">
                      {tag}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {confirmDialog}
    </div>
  )
}
