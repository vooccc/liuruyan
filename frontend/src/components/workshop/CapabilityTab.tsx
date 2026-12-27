/**
 * CapabilityTab — 人设工坊「能力」页签（把“做事”从“做人”中彻底解耦）
 *
 * 包含三块：
 * 1. 工具能力档位（受控状态，随工坊顶部「保存」按钮统一事务）：
 *    - companion（纯陪伴，0 工具）
 *    - minimal（极简开发，6 核心工具）
 *    - full（完整工作台 / 全量工具）
 * 2. 工作纪律（Phase 2 分层）：
 *    - 通用底座（base）：常驻工作模式底线
 *    - 默认任务档位（stance，单选互斥）：常规根因修复 / 外科止血 / 安全重构（防规则冲突）
 *    - 领域自动规则（domain）：按上下文关键词/文件类型自动按需路由挂载
 * 3. 已装备专长技能（仅非 discipline 技能，保留真实 Lv / XP 徽章 + 快捷跳技能库）
 */
import { useCallback, useEffect, useState } from 'react'
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  Pin,
  Plus,
  Shield,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-react'

import { API_BASE } from '../../api/base'
import {
  AgentSkillInfo,
  createReflectionLesson,
  equipSkill,
  getAgentSkills,
  getReflectionLessons,
  unequipSkill,
  type ReflectionLessonCategory,
  type ReflectionLesson,
} from '../../api/chat'

export type WorkshopToolPresetChoice = 'companion' | 'minimal' | 'full' | 'custom'

export interface InitialLessonDraft {
  category: ReflectionLessonCategory
  trigger: string
  rule: string
}

const MAX_INITIAL_LESSONS = 3

const LESSON_CATEGORY_OPTIONS: Array<{ value: ReflectionLessonCategory; label: string }> = [
  { value: 'pitfall', label: '避坑' },
  { value: 'collab', label: '协作' },
  { value: 'style', label: '表达' },
]

interface CapabilityTabProps {
  mode: 'create' | 'edit'
  agentId?: string
  toolPresetChoice: WorkshopToolPresetChoice
  customToolCount?: number
  disciplineStance?: string | null
  initialLessons?: InitialLessonDraft[]
  onInitialLessonsChange?: (next: InitialLessonDraft[]) => void
  onToolPresetChange: (choice: 'companion' | 'minimal' | 'full') => void
  onDisciplineStanceChange?: (stance: string | null) => void
  onOpenSkillPanel?: () => void
  onOpenToolsInventory?: () => void
  onOpenReflectionsBrowser?: () => void
}

const TOOL_PRESET_OPTIONS: Array<{
  id: 'companion' | 'minimal' | 'full'
  title: string
  badge: string
  desc: string
}> = [
  {
    id: 'companion',
    title: '纯陪伴',
    badge: '0 工具',
    desc: '不挂载代码与命令行工具，零额外 Token 负担，专注聊天与情感陪伴。',
  },
  {
    id: 'minimal',
    title: '极简开发',
    badge: '7 核心工具',
    desc: '文件读写、精准搜索、命令执行与记忆门面（含自驱行为准则沉淀），兼顾干活与轻量上下文。',
  },
  {
    id: 'full',
    title: '完整工作台',
    badge: '全量可用',
    desc: '开放全部内置工具与已接入的 MCP/IDE 能力，适合主力开发角色。',
  },
]

const STANCE_SHORT_LABELS: Record<string, { title: string; subtitle: string }> = {
  'surgical-fix': {
    title: '外科紧急止血',
    subtitle: '线上 hotfix 优先：能改 1 行不改 2 行，先止血可回滚',
  },
  'refactor-safe': {
    title: '安全重构护栏',
    subtitle: '大改造小步前进：测试先行、外部行为不变、分阶段提交',
  },
}

const DOMAIN_TRIGGER_HINTS: Record<string, string> = {
  'frontend-craft': '涉及 .tsx/.css/UI/动效/布局时自动挂载',
}

export default function CapabilityTab({
  mode,
  agentId,
  toolPresetChoice,
  customToolCount,
  disciplineStance,
  initialLessons = [],
  onInitialLessonsChange,
  onToolPresetChange,
  onDisciplineStanceChange,
  onOpenSkillPanel,
  onOpenToolsInventory,
  onOpenReflectionsBrowser,
}: CapabilityTabProps) {
  const [skillsLoading, setSkillsLoading] = useState(false)
  const [disciplines, setDisciplines] = useState<AgentSkillInfo[]>([])
  const [equippedNormalSkills, setEquippedNormalSkills] = useState<AgentSkillInfo[]>([])
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [skillError, setSkillError] = useState<string | null>(null)
  const [showDisciplinesInCompanion, setShowDisciplinesInCompanion] = useState(false)
  // 行为准则（新建态折叠预置 / 编辑态展示置顶快览与快捷新增）
  const [lessonsOpen, setLessonsOpen] = useState(false)
  const [existingLessons, setExistingLessons] = useState<ReflectionLesson[]>([])
  const [lessonsLoading, setLessonsLoading] = useState(false)
  const [quickAddOpen, setQuickAddOpen] = useState(false)
  const [quickCat, setQuickCat] = useState<ReflectionLessonCategory>('pitfall')
  const [quickTrigger, setQuickTrigger] = useState('')
  const [quickRule, setQuickRule] = useState('')
  const [quickBusy, setQuickBusy] = useState(false)
  const [quickError, setQuickError] = useState<string | null>(null)

  const loadExistingLessons = useCallback(async () => {
    if (mode !== 'edit' || !agentId) return
    setLessonsLoading(true)
    try {
      const res = await getReflectionLessons(agentId)
      setExistingLessons(res.lessons || [])
    } catch {
      setExistingLessons([])
    } finally {
      setLessonsLoading(false)
    }
  }, [mode, agentId])

  useEffect(() => {
    void loadExistingLessons()
  }, [loadExistingLessons])

  async function handleQuickCreatePinnedLesson() {
    if (!agentId || quickBusy) return
    const t = quickTrigger.trim()
    const r = quickRule.trim()
    if (t.length < 2 || r.length < 4) {
      setQuickError('触发场景至少 2 字，下次怎么做至少 4 字')
      return
    }
    setQuickBusy(true)
    setQuickError(null)
    try {
      await createReflectionLesson({ category: quickCat, trigger: t, rule: r, pinned: true }, agentId)
      setQuickTrigger('')
      setQuickRule('')
      setQuickAddOpen(false)
      await loadExistingLessons()
    } catch (e: any) {
      setQuickError(e?.message || '添加置顶准则失败')
    } finally {
      setQuickBusy(false)
    }
  }

  const loadSkills = useCallback(async () => {
    if (mode !== 'edit' || !agentId) return
    setSkillsLoading(true)
    setSkillError(null)
    try {
      const res = await getAgentSkills(agentId)
      const allSkills: AgentSkillInfo[] = []
      const seen = new Set<string>()
      for (const group of Object.values(res.by_category || {})) {
        for (const s of group) {
          if (!seen.has(s.name)) {
            seen.add(s.name)
            allSkills.push(s)
          }
        }
      }
      setDisciplines(allSkills.filter(s => s.category === 'discipline'))
      setEquippedNormalSkills(allSkills.filter(s => s.category !== 'discipline' && s.equipped))
    } catch (e: any) {
      setSkillError(e?.message || '加载角色技能失败')
    } finally {
      setSkillsLoading(false)
    }
  }, [mode, agentId])

  useEffect(() => {
    void loadSkills()
  }, [loadSkills])

  async function handleToggleDiscipline(skill: AgentSkillInfo) {
    if (!agentId || busyKey) return
    setBusyKey(skill.name)
    setSkillError(null)
    try {
      if (skill.equipped) {
        await unequipSkill(agentId, skill.name)
      } else {
        await equipSkill(agentId, skill.name)
      }
      await loadSkills()
    } catch (e: any) {
      setSkillError(e?.message || '切换纪律装备失败')
    } finally {
      setBusyKey(null)
    }
  }

  /** 互斥选择任务默认档位：null = 常规根因修复（卸载所有 stance）；选某 stance = 仅装备该 stance */
  async function handleSelectStance(targetName: string | null) {
    if (!agentId || busyKey) return
    setBusyKey(targetName || '__normal__')
    setSkillError(null)
    try {
      const stanceSkills = disciplines.filter(d => d.discipline_role === 'stance')
      // 卸载非目标 stance，确保互斥零打架
      for (const s of stanceSkills) {
        if (s.equipped && s.name !== targetName) {
          await unequipSkill(agentId, s.name)
        }
      }
      // 装备目标 stance（如果尚未装备）
      if (targetName) {
        const target = stanceSkills.find(s => s.name === targetName)
        if (target && !target.equipped) {
          await equipSkill(agentId, targetName)
        }
      }
      // 同步写入 meta.json.discipline_stance，与即点即生效的纪律装备保持同一事务
      await fetch(`${API_BASE}/agents/${encodeURIComponent(agentId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ discipline_stance: targetName || '' }),
      })
      onDisciplineStanceChange?.(targetName)
      await loadSkills()
    } catch (e: any) {
      setSkillError(e?.message || '切换默认任务档位失败')
    } finally {
      setBusyKey(null)
    }
  }

  const isCompanionMode = toolPresetChoice === 'companion'
  const baseDisciplines = disciplines.filter(d => !d.discipline_role || d.discipline_role === 'base')
  const stanceDisciplines = disciplines.filter(d => d.discipline_role === 'stance')
  const domainDisciplines = disciplines.filter(d => d.discipline_role === 'domain')

  // 解析当前生效的互斥档位：优先 disciplineStance，其次若只装了某个 stance 则高亮之
  const equippedStanceNames = stanceDisciplines.filter(s => s.equipped).map(s => s.name)
  const effectiveStance: string | null =
    disciplineStance && equippedStanceNames.includes(disciplineStance)
      ? disciplineStance
      : (equippedStanceNames.length === 1 ? equippedStanceNames[0] : null)

  return (
    <div className="tab-capability">
      {/* === 1. 工具能力档位 === */}
      <section className="ws-cap-section">
        <div className="ws-cap-header">
          <div className="ws-cap-header-left">
            <Wrench size={14} className="tab-md-icon" />
            <h3>工具能力档位</h3>
          </div>
          {onOpenToolsInventory && mode === 'edit' && (
            <button type="button" className="ws-link-btn" onClick={onOpenToolsInventory}>
              <span>精细工具白名单</span>
              <ExternalLink size={11} />
            </button>
          )}
        </div>
        <p className="ws-cap-desc">决定该角色能调用哪些现实工具；切换后点击右上角「保存」统一生效。</p>

        {toolPresetChoice === 'custom' && (
          <div className="ws-cap-custom-notice">
            <span>
              当前使用自定义工具白名单{typeof customToolCount === 'number' ? `（${customToolCount} 个工具）` : ''}。
              选择下方任意预设可切换为标准档位。
            </span>
          </div>
        )}

        <div className="ws-preset-grid">
          {TOOL_PRESET_OPTIONS.map(opt => {
            const active = toolPresetChoice === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                className={`ws-preset-card ${active ? 'active' : ''}`}
                onClick={() => onToolPresetChange(opt.id)}
              >
                <div className="ws-preset-card-top">
                  <span className="ws-preset-title">{opt.title}</span>
                  <span className="ws-preset-badge">{opt.badge}</span>
                </div>
                <p className="ws-preset-desc">{opt.desc}</p>
              </button>
            )
          })}
        </div>
      </section>

      {/* === 2. 工作纪律（base 底座 + stance 互斥档位 + domain 领域自动路由）=== */}
      <section className="ws-cap-section">
        <div className="ws-cap-header">
          <div className="ws-cap-header-left">
            <Shield size={14} className="tab-md-icon" />
            <h3>工作纪律</h3>
            <span className="ws-cap-pill">仅工作模式挂载 · 冲突互斥 · 领域按需路由</span>
          </div>
        </div>

        {mode === 'create' || !agentId ? (
          <div className="ws-cap-muted-box">
            创建角色后即可在此为该角色配置编码底座、互斥任务档位与领域自动规则。
          </div>
        ) : isCompanionMode && !showDisciplinesInCompanion ? (
          <div className="ws-cap-muted-box ws-cap-muted-row">
            <span>纯陪伴档位下不加载工程工具，通常无需装备工作纪律。</span>
            <button
              type="button"
              className="ws-subtle-btn"
              onClick={() => setShowDisciplinesInCompanion(true)}
            >
              <span>展开查看</span>
              <ChevronDown size={13} />
            </button>
          </div>
        ) : (
          <>
            {isCompanionMode && (
              <div className="ws-cap-companion-collapse">
                <span>当前为纯陪伴档位</span>
                <button
                  type="button"
                  className="ws-link-btn"
                  onClick={() => setShowDisciplinesInCompanion(false)}
                >
                  <span>收起</span>
                  <ChevronUp size={12} />
                </button>
              </div>
            )}

            {skillError && (
              <div className="ws-voice-card-err" onClick={() => setSkillError(null)}>
                {skillError}
              </div>
            )}

            {skillsLoading ? (
              <div className="ws-cap-muted-box">加载纪律列表中…</div>
            ) : disciplines.length === 0 ? (
              <div className="ws-cap-muted-box">当前技能库中没有可用的工作纪律条文。</div>
            ) : (
              <div className="ws-disc-groups">
                {/* 2.1 通用底座（base） */}
                {baseDisciplines.length > 0 && (
                  <div className="ws-disc-group">
                    <div className="ws-disc-group-label">通用底座（工作态常驻）</div>
                    <div className="ws-discipline-list">
                      {baseDisciplines.map(d => {
                        const isBusy = busyKey === d.name
                        return (
                          <div
                            key={d.name}
                            className={`ws-discipline-row ${d.equipped ? 'equipped' : ''}`}
                          >
                            <div className="ws-discipline-info">
                              <div className="ws-discipline-name-row">
                                <span className="ws-discipline-name">{d.display_name || d.name}</span>
                                {d.equipped && <span className="ws-discipline-on">已启用</span>}
                              </div>
                              <p className="ws-discipline-desc">{d.description || '无描述'}</p>
                            </div>
                            <button
                              type="button"
                              className={`ws-discipline-toggle ${d.equipped ? 'equipped' : ''}`}
                              onClick={() => void handleToggleDiscipline(d)}
                              disabled={isBusy}
                            >
                              {isBusy ? (
                                <Loader2 size={13} className="spin" />
                              ) : d.equipped ? (
                                <>
                                  <Check size={13} />
                                  <span>已装备</span>
                                </>
                              ) : (
                                <span>+ 装备</span>
                              )}
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* 2.2 互斥任务档位（stance，单选） */}
                {stanceDisciplines.length > 0 && (
                  <div className="ws-disc-group">
                    <div className="ws-disc-group-head">
                      <span className="ws-disc-group-label">默认任务档位（单选互斥，防规则冲突）</span>
                      <span className="ws-disc-group-hint">对话中提到“线上止血 / 重构”也可自动单轮激活</span>
                    </div>
                    <div className="ws-stance-grid">
                      <button
                        type="button"
                        className={`ws-stance-card ${effectiveStance === null ? 'active' : ''}`}
                        onClick={() => void handleSelectStance(null)}
                        disabled={busyKey !== null}
                      >
                        <div className="ws-stance-card-top">
                          <span className="ws-stance-title">常规根因修复</span>
                          {busyKey === '__normal__' ? (
                            <Loader2 size={12} className="spin" />
                          ) : effectiveStance === null ? (
                            <Check size={13} className="ws-stance-check" />
                          ) : null}
                        </div>
                        <p className="ws-stance-desc">仅遵循通用底座，定位根因、最小修改并自检交付。</p>
                      </button>

                      {stanceDisciplines.map(s => {
                        const active = effectiveStance === s.name
                        const labels = STANCE_SHORT_LABELS[s.name]
                        return (
                          <button
                            key={s.name}
                            type="button"
                            className={`ws-stance-card ${active ? 'active' : ''}`}
                            onClick={() => void handleSelectStance(s.name)}
                            disabled={busyKey !== null}
                          >
                            <div className="ws-stance-card-top">
                              <span className="ws-stance-title">{labels?.title || s.display_name || s.name}</span>
                              {busyKey === s.name ? (
                                <Loader2 size={12} className="spin" />
                              ) : active ? (
                                <Check size={13} className="ws-stance-check" />
                              ) : null}
                            </div>
                            <p className="ws-stance-desc">{labels?.subtitle || s.description}</p>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* 2.3 领域自动规则（domain，按语境路由） */}
                {domainDisciplines.length > 0 && (
                  <div className="ws-disc-group">
                    <div className="ws-disc-group-label">领域自动规则（按上下文自动触发，不污染无关任务）</div>
                    <div className="ws-discipline-list">
                      {domainDisciplines.map(d => {
                        const isBusy = busyKey === d.name
                        const triggerHint = DOMAIN_TRIGGER_HINTS[d.name]
                          || (d.trigger_patterns && d.trigger_patterns.length > 0
                            ? `按 ${d.trigger_patterns.length} 组语境规则自动挂载`
                            : '按工作语境自动挂载')
                        return (
                          <div
                            key={d.name}
                            className={`ws-discipline-row ${d.equipped ? 'equipped' : ''}`}
                          >
                            <div className="ws-discipline-info">
                              <div className="ws-discipline-name-row">
                                <span className="ws-discipline-name">{d.display_name || d.name}</span>
                                <span className="ws-domain-trigger-badge">{triggerHint}</span>
                              </div>
                              <p className="ws-discipline-desc">{d.description || '无描述'}</p>
                            </div>
                            <button
                              type="button"
                              className={`ws-discipline-toggle ${d.equipped ? 'equipped' : ''}`}
                              onClick={() => void handleToggleDiscipline(d)}
                              disabled={isBusy}
                            >
                              {isBusy ? (
                                <Loader2 size={13} className="spin" />
                              ) : d.equipped ? (
                                <>
                                  <Check size={13} />
                                  <span>已启用</span>
                                </>
                              ) : (
                                <span>+ 启用</span>
                              )}
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {/* === 3. 专长技能快览（仅非 discipline 技能，保留真实 Lv/XP）=== */}
      {mode === 'edit' && agentId && (
        <section className="ws-cap-section">
          <div className="ws-cap-header">
            <div className="ws-cap-header-left">
              <Sparkles size={14} className="tab-md-icon" />
              <h3>已装备专长技能</h3>
            </div>
            {onOpenSkillPanel && (
              <button type="button" className="ws-link-btn" onClick={onOpenSkillPanel}>
                <span>去技能库管理</span>
                <ExternalLink size={11} />
              </button>
            )}
          </div>

          {skillsLoading ? (
            <div className="ws-cap-muted-box">加载中…</div>
          ) : equippedNormalSkills.length === 0 ? (
            <div className="ws-cap-muted-box">
              尚未装备专属技能（当前默认可按需使用全局技能池）。
            </div>
          ) : (
            <div className="ws-normal-skills-chips">
              {equippedNormalSkills.map(s => (
                <span key={s.name} className="ws-normal-skill-chip" title={s.description}>
                  <span>{s.display_name || s.name}</span>
                </span>
              ))}
            </div>
          )}
        </section>
      )}

      {/* === 4. 行为准则（新建态折叠预置置顶硬规矩；编辑态展示置顶快览 + 一键直达）=== */}
      <section className="ws-cap-section">
        <div className="ws-cap-header">
          <div className="ws-cap-header-left">
            <Bookmark size={14} className="tab-md-icon" />
            <h3>{mode === 'create' ? '初始置顶行为准则（可选）' : '个人行为准则'}</h3>
            {mode === 'edit' && !lessonsLoading && (
              <span className="ws-cap-pill">
                共 {existingLessons.length} 条 · 置顶 {existingLessons.filter(l => l.pinned).length} 条
              </span>
            )}
          </div>
          {mode === 'edit' ? (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="ws-link-btn"
                onClick={() => { setQuickAddOpen(v => !v); setQuickError(null) }}
              >
                <Plus size={11} />
                <span>{quickAddOpen ? '收起' : '新增置顶'}</span>
              </button>
              {onOpenReflectionsBrowser && (
                <button type="button" className="ws-link-btn" onClick={onOpenReflectionsBrowser}>
                  <span>管理全部</span>
                  <ExternalLink size={11} />
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              className="ws-link-btn"
              onClick={() => setLessonsOpen(v => !v)}
            >
              <span>{lessonsOpen ? '收起' : (initialLessons.length > 0 ? `已填 ${initialLessons.length} 条` : '展开预置')}</span>
              {lessonsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
        </div>

        {mode === 'create' ? (
          lessonsOpen ? (
            <div className="ws-seed-box">
              <p className="ws-cap-desc" style={{ margin: 0 }}>
                给新角色预先钉上 1~3 条硬规矩（创建时自动写入「行为准则」并置顶，避免从零踩坑）。
              </p>
              {initialLessons.map((draft, idx) => (
                <div key={idx} className="ws-seed-row">
                  <div className="ws-seed-row-top">
                    <select
                      className="ws-seed-select"
                      value={draft.category}
                      onChange={e => {
                        const next = initialLessons.map((item, i) =>
                          i === idx ? { ...item, category: e.target.value as ReflectionLessonCategory } : item,
                        )
                        onInitialLessonsChange?.(next)
                      }}
                    >
                      {LESSON_CATEGORY_OPTIONS.map(opt => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="ws-seed-input"
                      value={draft.trigger}
                      maxLength={48}
                      placeholder="触发场景（如：代码审查提出问题时）"
                      onChange={e => {
                        const next = initialLessons.map((item, i) =>
                          i === idx ? { ...item, trigger: e.target.value } : item,
                        )
                        onInitialLessonsChange?.(next)
                      }}
                    />
                    <button
                      type="button"
                      className="ws-seed-del"
                      title="移除此条"
                      onClick={() => {
                        onInitialLessonsChange?.(initialLessons.filter((_, i) => i !== idx))
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                  <input
                    type="text"
                    className="ws-seed-input"
                    value={draft.rule}
                    maxLength={120}
                    placeholder="下次具体怎么做（如：必须先 read_file 核实源码行号，严禁凭记忆猜路径）"
                    onChange={e => {
                      const next = initialLessons.map((item, i) =>
                        i === idx ? { ...item, rule: e.target.value } : item,
                      )
                      onInitialLessonsChange?.(next)
                    }}
                  />
                </div>
              ))}
              {initialLessons.length < MAX_INITIAL_LESSONS && (
                <button
                  type="button"
                  className="ws-seed-add-btn"
                  onClick={() => {
                    onInitialLessonsChange?.([
                      ...initialLessons,
                      { category: 'pitfall', trigger: '', rule: '' },
                    ])
                  }}
                >
                  <Plus size={12} />
                  <span>添加置顶行为准则（{initialLessons.length}/{MAX_INITIAL_LESSONS}）</span>
                </button>
              )}
            </div>
          ) : (
            <div className="ws-cap-muted-box">
              可按需展开预置最多 3 条置顶准则；日常相处中被你纠正后角色也会自行沉淀。
            </div>
          )
        ) : (
          <div className="ws-seed-box">
            {quickAddOpen && (
              <div className="ws-seed-row">
                <div className="ws-seed-row-top">
                  <select
                    className="ws-seed-select"
                    value={quickCat}
                    onChange={e => setQuickCat(e.target.value as ReflectionLessonCategory)}
                  >
                    {LESSON_CATEGORY_OPTIONS.map(opt => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="ws-seed-input"
                    value={quickTrigger}
                    maxLength={48}
                    placeholder="触发场景（如：汇报架构方案时）"
                    onChange={e => setQuickTrigger(e.target.value)}
                  />
                </div>
                <input
                  type="text"
                  className="ws-seed-input"
                  value={quickRule}
                  maxLength={120}
                  placeholder="具体准则（如：先给直接结论和利弊对比表，避免泛泛而谈）"
                  onChange={e => setQuickRule(e.target.value)}
                />
                {quickError && <div className="ws-seed-err">{quickError}</div>}
                <div className="ws-seed-actions">
                  <button
                    type="button"
                    className="ws-seed-submit"
                    disabled={quickBusy}
                    onClick={() => { void handleQuickCreatePinnedLesson() }}
                  >
                    {quickBusy ? <Loader2 size={12} className="spin" /> : <Pin size={11} />}
                    <span>保存并置顶</span>
                  </button>
                </div>
              </div>
            )}
            {lessonsLoading ? (
              <div className="ws-cap-muted-box">加载行为准则中…</div>
            ) : existingLessons.length === 0 ? (
              <div className="ws-cap-muted-box">
                暂无沉淀的行为准则；可点右上角「新增置顶」提前立规矩，或在对话中由角色自主积累。
              </div>
            ) : (
              <div className="ws-lesson-preview-list">
                {existingLessons.slice(0, 3).map(item => (
                  <div key={item.id} className="ws-lesson-preview-item">
                    <span className="ws-lesson-preview-cat">
                      {item.pinned && <Pin size={10} />}
                      {item.category_label}
                    </span>
                    <span className="ws-lesson-preview-text">
                      <strong>{item.trigger}</strong> → {item.rule}
                    </span>
                  </div>
                ))}
                {existingLessons.length > 3 && (
                  <div className="ws-lesson-preview-more">
                    还有 {existingLessons.length - 3} 条准则，可在记忆浏览器中查看与管理
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
