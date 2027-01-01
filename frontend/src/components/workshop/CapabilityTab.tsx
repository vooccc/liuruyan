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
import { useI18n, type TranslationKey } from '../../i18n'

export type WorkshopToolPresetChoice = 'companion' | 'minimal' | 'full' | 'custom'

export interface InitialLessonDraft {
  category: ReflectionLessonCategory
  trigger: string
  rule: string
}

const MAX_INITIAL_LESSONS = 3

const LESSON_CATEGORY_OPTIONS: Array<{ value: ReflectionLessonCategory; labelKey: TranslationKey }> = [
  { value: 'pitfall', labelKey: 'workshop.cap.lessonCat.pitfall' },
  { value: 'collab', labelKey: 'workshop.cap.lessonCat.collab' },
  { value: 'style', labelKey: 'workshop.cap.lessonCat.style' },
]

const LESSON_CATEGORY_LABEL_KEYS: Record<ReflectionLessonCategory, TranslationKey> = {
  pitfall: 'workshop.cap.lessonCat.pitfall',
  collab: 'workshop.cap.lessonCat.collab',
  style: 'workshop.cap.lessonCat.style',
}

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
  titleKey: TranslationKey
  badgeKey: TranslationKey
  descKey: TranslationKey
}> = [
  {
    id: 'companion',
    titleKey: 'workshop.cap.preset.companion.title',
    badgeKey: 'workshop.cap.preset.companion.badge',
    descKey: 'workshop.cap.preset.companion.desc',
  },
  {
    id: 'minimal',
    titleKey: 'workshop.cap.preset.minimal.title',
    badgeKey: 'workshop.cap.preset.minimal.badge',
    descKey: 'workshop.cap.preset.minimal.desc',
  },
  {
    id: 'full',
    titleKey: 'workshop.cap.preset.full.title',
    badgeKey: 'workshop.cap.preset.full.badge',
    descKey: 'workshop.cap.preset.full.desc',
  },
]

const STANCE_SHORT_LABEL_KEYS: Record<string, { titleKey: TranslationKey; subtitleKey: TranslationKey }> = {
  'surgical-fix': {
    titleKey: 'workshop.cap.stance.surgicalFix.title',
    subtitleKey: 'workshop.cap.stance.surgicalFix.subtitle',
  },
  'refactor-safe': {
    titleKey: 'workshop.cap.stance.refactorSafe.title',
    subtitleKey: 'workshop.cap.stance.refactorSafe.subtitle',
  },
}

const DOMAIN_TRIGGER_HINT_KEYS: Record<string, TranslationKey> = {
  'frontend-craft': 'workshop.cap.domain.frontendCraft',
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
  const { t, locale } = useI18n()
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
    const triggerText = quickTrigger.trim()
    const ruleText = quickRule.trim()
    if (triggerText.length < 2 || ruleText.length < 4) {
      setQuickError(t('workshop.cap.lessonValidationErr'))
      return
    }
    setQuickBusy(true)
    setQuickError(null)
    try {
      await createReflectionLesson({ category: quickCat, trigger: triggerText, rule: ruleText, pinned: true }, agentId)
      setQuickTrigger('')
      setQuickRule('')
      setQuickAddOpen(false)
      await loadExistingLessons()
    } catch (e: any) {
      setQuickError(e?.message || t('workshop.cap.addPinnedLessonFailed'))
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
      setSkillError(e?.message || t('workshop.cap.loadSkillsFailed'))
    } finally {
      setSkillsLoading(false)
    }
  }, [mode, agentId, t])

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
      setSkillError(e?.message || t('workshop.cap.toggleDisciplineFailed'))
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
      setSkillError(e?.message || t('workshop.cap.switchStanceFailed'))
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
            <h3>{t('workshop.cap.toolPresetTitle')}</h3>
          </div>
          {onOpenToolsInventory && mode === 'edit' && (
            <button type="button" className="ws-link-btn" onClick={onOpenToolsInventory}>
              <span>{t('workshop.cap.toolsInventoryLink')}</span>
              <ExternalLink size={11} />
            </button>
          )}
        </div>
        <p className="ws-cap-desc">{t('workshop.cap.toolPresetDesc')}</p>

        {toolPresetChoice === 'custom' && (
          <div className="ws-cap-custom-notice">
            <span>
              {typeof customToolCount === 'number'
                ? t('workshop.cap.customWhitelistWithCount', { count: customToolCount })
                : t('workshop.cap.customWhitelist')}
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
                  <span className="ws-preset-title">{t(opt.titleKey)}</span>
                  <span className="ws-preset-badge">{t(opt.badgeKey)}</span>
                </div>
                <p className="ws-preset-desc">{t(opt.descKey)}</p>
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
            <h3>{t('workshop.cap.disciplineTitle')}</h3>
            <span className="ws-cap-pill">{t('workshop.cap.disciplinePill')}</span>
          </div>
        </div>

        {mode === 'create' || !agentId ? (
          <div className="ws-cap-muted-box">
            {t('workshop.cap.disciplineCreateHint')}
          </div>
        ) : isCompanionMode && !showDisciplinesInCompanion ? (
          <div className="ws-cap-muted-box ws-cap-muted-row">
            <span>{t('workshop.cap.disciplineCompanionHint')}</span>
            <button
              type="button"
              className="ws-subtle-btn"
              onClick={() => setShowDisciplinesInCompanion(true)}
            >
              <span>{t('workshop.cap.expandView')}</span>
              <ChevronDown size={13} />
            </button>
          </div>
        ) : (
          <>
            {isCompanionMode && (
              <div className="ws-cap-companion-collapse">
                <span>{t('workshop.cap.currentlyCompanion')}</span>
                <button
                  type="button"
                  className="ws-link-btn"
                  onClick={() => setShowDisciplinesInCompanion(false)}
                >
                  <span>{t('workshop.collapse')}</span>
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
              <div className="ws-cap-muted-box">{t('workshop.cap.loadingDisciplines')}</div>
            ) : disciplines.length === 0 ? (
              <div className="ws-cap-muted-box">{t('workshop.cap.noDisciplines')}</div>
            ) : (
              <div className="ws-disc-groups">
                {/* 2.1 通用底座（base） */}
                {baseDisciplines.length > 0 && (
                  <div className="ws-disc-group">
                    <div className="ws-disc-group-label">{t('workshop.cap.baseDisciplinesLabel')}</div>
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
                                {d.equipped && <span className="ws-discipline-on">{t('workshop.enabled')}</span>}
                              </div>
                              <p className="ws-discipline-desc">{d.description || t('workshop.cap.noDesc')}</p>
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
                                  <span>{t('workshop.cap.equipped')}</span>
                                </>
                              ) : (
                                <span>{t('workshop.cap.equipAction')}</span>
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
                      <span className="ws-disc-group-label">{t('workshop.cap.stanceGroupLabel')}</span>
                      <span className="ws-disc-group-hint">{t('workshop.cap.stanceGroupHint')}</span>
                    </div>
                    <div className="ws-stance-grid">
                      <button
                        type="button"
                        className={`ws-stance-card ${effectiveStance === null ? 'active' : ''}`}
                        onClick={() => void handleSelectStance(null)}
                        disabled={busyKey !== null}
                      >
                        <div className="ws-stance-card-top">
                          <span className="ws-stance-title">{t('workshop.cap.stanceNormalTitle')}</span>
                          {busyKey === '__normal__' ? (
                            <Loader2 size={12} className="spin" />
                          ) : effectiveStance === null ? (
                            <Check size={13} className="ws-stance-check" />
                          ) : null}
                        </div>
                        <p className="ws-stance-desc">{t('workshop.cap.stanceNormalDesc')}</p>
                      </button>

                      {stanceDisciplines.map(s => {
                        const active = effectiveStance === s.name
                        const labelKeys = STANCE_SHORT_LABEL_KEYS[s.name]
                        return (
                          <button
                            key={s.name}
                            type="button"
                            className={`ws-stance-card ${active ? 'active' : ''}`}
                            onClick={() => void handleSelectStance(s.name)}
                            disabled={busyKey !== null}
                          >
                            <div className="ws-stance-card-top">
                              <span className="ws-stance-title">{labelKeys ? t(labelKeys.titleKey) : (s.display_name || s.name)}</span>
                              {busyKey === s.name ? (
                                <Loader2 size={12} className="spin" />
                              ) : active ? (
                                <Check size={13} className="ws-stance-check" />
                              ) : null}
                            </div>
                            <p className="ws-stance-desc">{labelKeys ? t(labelKeys.subtitleKey) : s.description}</p>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* 2.3 领域自动规则（domain，按语境路由） */}
                {domainDisciplines.length > 0 && (
                  <div className="ws-disc-group">
                    <div className="ws-disc-group-label">{t('workshop.cap.domainGroupLabel')}</div>
                    <div className="ws-discipline-list">
                      {domainDisciplines.map(d => {
                        const isBusy = busyKey === d.name
                        const triggerHintKey = DOMAIN_TRIGGER_HINT_KEYS[d.name]
                        const triggerHint = triggerHintKey
                          ? t(triggerHintKey)
                          : (d.trigger_patterns && d.trigger_patterns.length > 0
                            ? t('workshop.cap.domainTriggerPatterns', { count: d.trigger_patterns.length })
                            : t('workshop.cap.domainTriggerDefault'))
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
                              <p className="ws-discipline-desc">{d.description || t('workshop.cap.noDesc')}</p>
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
                                  <span>{t('workshop.enabled')}</span>
                                </>
                              ) : (
                                <span>{t('workshop.cap.enableAction')}</span>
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
              <h3>{t('workshop.cap.equippedSkillsTitle')}</h3>
            </div>
            {onOpenSkillPanel && (
              <button type="button" className="ws-link-btn" onClick={onOpenSkillPanel}>
                <span>{t('workshop.cap.manageSkillsLink')}</span>
                <ExternalLink size={11} />
              </button>
            )}
          </div>

          {skillsLoading ? (
            <div className="ws-cap-muted-box">{t('common.loading')}</div>
          ) : equippedNormalSkills.length === 0 ? (
            <div className="ws-cap-muted-box">
              {t('workshop.cap.noEquippedSkills')}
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
            <h3>{mode === 'create' ? t('workshop.cap.initialLessonsTitle') : t('workshop.cap.personalLessonsTitle')}</h3>
            {mode === 'edit' && !lessonsLoading && (
              <span className="ws-cap-pill">
                {t('workshop.cap.lessonsCountPill', {
                  total: existingLessons.length,
                  pinned: existingLessons.filter(l => l.pinned).length,
                })}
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
                <span>{quickAddOpen ? t('workshop.collapse') : t('workshop.cap.addPinnedBtn')}</span>
              </button>
              {onOpenReflectionsBrowser && (
                <button type="button" className="ws-link-btn" onClick={onOpenReflectionsBrowser}>
                  <span>{t('workshop.cap.manageAll')}</span>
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
              <span>
                {lessonsOpen
                  ? t('workshop.collapse')
                  : (initialLessons.length > 0
                    ? t('workshop.cap.filledCount', { count: initialLessons.length })
                    : t('workshop.cap.expandPreset'))}
              </span>
              {lessonsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          )}
        </div>

        {mode === 'create' ? (
          lessonsOpen ? (
            <div className="ws-seed-box">
              <p className="ws-cap-desc" style={{ margin: 0 }}>
                {t('workshop.cap.initialLessonsDesc')}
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
                        <option key={opt.value} value={opt.value}>{t(opt.labelKey)}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      className="ws-seed-input"
                      value={draft.trigger}
                      maxLength={48}
                      placeholder={t('workshop.cap.lessonTriggerPlaceholder')}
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
                      title={t('workshop.cap.removeItemTitle')}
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
                    placeholder={t('workshop.cap.lessonRulePlaceholder')}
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
                  <span>{t('workshop.cap.addInitialLessonBtn', { count: initialLessons.length, max: MAX_INITIAL_LESSONS })}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="ws-cap-muted-box">
              {t('workshop.cap.initialLessonsCollapsedHint')}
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
                      <option key={opt.value} value={opt.value}>{t(opt.labelKey)}</option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="ws-seed-input"
                    value={quickTrigger}
                    maxLength={48}
                    placeholder={t('workshop.cap.quickTriggerPlaceholder')}
                    onChange={e => setQuickTrigger(e.target.value)}
                  />
                </div>
                <input
                  type="text"
                  className="ws-seed-input"
                  value={quickRule}
                  maxLength={120}
                  placeholder={t('workshop.cap.quickRulePlaceholder')}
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
                    <span>{t('workshop.cap.saveAndPin')}</span>
                  </button>
                </div>
              </div>
            )}
            {lessonsLoading ? (
              <div className="ws-cap-muted-box">{t('workshop.cap.loadingLessons')}</div>
            ) : existingLessons.length === 0 ? (
              <div className="ws-cap-muted-box">
                {t('workshop.cap.emptyLessons')}
              </div>
            ) : (
              <div className="ws-lesson-preview-list">
                {existingLessons.slice(0, 3).map(item => {
                  const catKey = LESSON_CATEGORY_LABEL_KEYS[item.category]
                  const catLabel = locale === 'en-US' && catKey ? t(catKey) : item.category_label
                  return (
                    <div key={item.id} className="ws-lesson-preview-item">
                      <span className="ws-lesson-preview-cat">
                        {item.pinned && <Pin size={10} />}
                        {catLabel}
                      </span>
                      <span className="ws-lesson-preview-text">
                        <strong>{item.trigger}</strong> → {item.rule}
                      </span>
                    </div>
                  )
                })}
                {existingLessons.length > 3 && (
                  <div className="ws-lesson-preview-more">
                    {t('workshop.cap.moreLessonsHint', { count: existingLessons.length - 3 })}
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
