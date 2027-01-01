import { useState, useEffect, useRef, lazy, Suspense } from 'react'
import { createPortal } from 'react-dom'
import './CollabLauncher.css'
import {
  Bookmark,
  BookmarkCheck,
  Cpu,
  Eye,
  Gamepad2,
  Lightbulb,
  Loader2,
  MessageCircle,
  Moon,
  Plus,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Swords,
  Terminal,
  Trash2,
  UserCheck,
  UsersRound,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  getAcpEngineBadgeMeta,
  getAcpOverview,
  type AcpEngineRow,
  type AcpInstructionPreset,
} from '../api/acp'

const AcpRoleEditorModal = lazy(() => import('./settings/AcpRoleEditorModal'))
import {
  Agent,
  createScene,
  getPeerImpressions,
  SceneInfo,
  type CollabRoleAssignment,
  type PeerImpressionItem,
} from '../api/chat'
import {
  createUndercoverGame,
  createWerewolfGame,
  type UndercoverHumanMode,
} from '../api/collabGames'
import { useCollabStreamStore } from '../stores/collabStreamStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import {
  buildDefaultRoleAssignments,
  deleteCollabSquadPreset,
  getCollabPlaybook,
  getCollabPlaybooks,
  loadCollabSquadPresets,
  saveCollabSquadPreset,
  type CollabPlaybookId,
  type CollabSquadPreset,
} from './collabPlaybooks'
import { useI18n, type TranslationKey } from '../i18n'

/**
 * CollabLauncher —— 协作与趣味游戏局发起器
 *
 * 双轨入口：
 * - 「生产力剧本」：架构盲审团 / 红蓝对抗 / 多模型擂台 / 方案脑暴 / 自由协作，
 *   支持常用班组预设与差异化视角分工；
 * - 「趣味游戏局」：由确定性裁判引擎驱动的多角色互动游戏（首发「谁是卧底」，
 *   支持上帝观战与亲自下场双模式、内置 5 大主题词库与自定义出题）。
 */

interface CollabLauncherProps {
  agents: Agent[]
  /** 触发按钮的视觉风格 */
  triggerVariant?: 'icon' | 'primary'
  /** primary 模式下的按钮文案 */
  triggerLabel?: string
  /** 创建成功后回调，父节点可据此跳转到新建会话 */
  onCreated?: (scene: SceneInfo, sessionId?: string, titleOverride?: string) => void
}

const PLAYBOOK_ICONS: Record<CollabPlaybookId, LucideIcon> = {
  arch_review: ShieldCheck,
  red_blue: Swords,
  model_arena: Cpu,
  brainstorm: Lightbulb,
  free: MessageCircle,
}

const WORDBANK_CATEGORIES: ReadonlyArray<{ id: string; labelKey: TranslationKey }> = [
  { id: 'random', labelKey: 'collab.launcher.wordbank.random' },
  { id: '美食饮品', labelKey: 'collab.launcher.wordbank.food' },
  { id: '生活日常', labelKey: 'collab.launcher.wordbank.daily' },
  { id: '职场科技', labelKey: 'collab.launcher.wordbank.tech' },
  { id: '文娱角色', labelKey: 'collab.launcher.wordbank.ent' },
  { id: '自然动物', labelKey: 'collab.launcher.wordbank.nature' },
  { id: 'custom', labelKey: 'collab.launcher.wordbank.custom' },
]

const WEREWOLF_BOARD_PREVIEW_KEYS: Record<number, TranslationKey> = {
  6: 'collab.launcher.wwBoard.6',
  7: 'collab.launcher.wwBoard.7',
  8: 'collab.launcher.wwBoard.8',
  9: 'collab.launcher.wwBoard.9',
  10: 'collab.launcher.wwBoard.10',
  11: 'collab.launcher.wwBoard.11',
  12: 'collab.launcher.wwBoard.12',
}

export function CollabLauncher({
  agents,
  triggerVariant = 'icon',
  triggerLabel,
  onCreated,
}: CollabLauncherProps) {
  const { locale, t } = useI18n()
  const resolvedTriggerLabel = triggerLabel ?? t('collab.launcher.trigger')
  const playbooks = getCollabPlaybooks(locale)
  const listSep = t('collab.ui.listSep')
  const [showPanel, setShowPanel] = useState(false)
  const [launcherTab, setLauncherTab] = useState<'playbook' | 'game'>('playbook')
  const [selectedPlaybook, setSelectedPlaybook] = useState<CollabPlaybookId>('arch_review')
  const [customTitle, setCustomTitle] = useState('')
  const [selectedAgents, setSelectedAgents] = useState<string[]>([])
  const [roleAssignments, setRoleAssignments] = useState<Record<string, CollabRoleAssignment>>({})
  const [squadPresets, setSquadPresets] = useState<CollabSquadPreset[]>([])
  const [savingSquad, setSavingSquad] = useState(false)
  const [squadNameDraft, setSquadNameDraft] = useState('')

  // 游戏局配置状态（谁是卧底 / 狼人杀）
  const [selectedGame, setSelectedGame] = useState<'undercover' | 'werewolf'>('undercover')
  const [humanMode, setHumanMode] = useState<UndercoverHumanMode>('spectator')
  const [undercoverCount, setUndercoverCount] = useState<1 | 2>(1)
  const [includeBlank, setIncludeBlank] = useState(false)
  const [wordCategory, setWordCategory] = useState<string>('random')
  const [customCivWord, setCustomCivWord] = useState('')
  const [customUcWord, setCustomUcWord] = useState('')
  const [wolfDiscussion, setWolfDiscussion] = useState(true)
  const [allowWitchSelfSave, setAllowWitchSelfSave] = useState(false)

  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [anchorPeers, setAnchorPeers] = useState<Record<string, PeerImpressionItem>>({})
  const peerCacheRef = useRef<Record<string, Record<string, PeerImpressionItem>>>({})
  const btnRef = useRef<HTMLButtonElement>(null)
  const [acpAddLoading, setAcpAddLoading] = useState(false)
  const [acpAddModal, setAcpAddModal] = useState<{
    engines: AcpEngineRow[]
    presets: AcpInstructionPreset[]
  } | null>(null)

  const anchorAgentId = launcherTab !== 'game' && selectedAgents.length > 0 ? selectedAgents[0] : null
  const anchorAgentName = anchorAgentId
    ? (agents.find((a) => a.id === anchorAgentId)?.name || anchorAgentId)
    : ''

  // 选中第 1 位主讲角色后，按需加载其眼中的伙伴熟悉度与擅长标签，辅助搭档选人
  useEffect(() => {
    if (!showPanel || !anchorAgentId) {
      setAnchorPeers({})
      return
    }
    const cached = peerCacheRef.current[anchorAgentId]
    if (cached) {
      setAnchorPeers(cached)
      return
    }
    let cancelled = false
    getPeerImpressions(anchorAgentId, false)
      .then((res) => {
        if (cancelled) return
        const map: Record<string, PeerImpressionItem> = {}
        for (const item of res.peers || []) {
          if (item.peer_id && item.stage !== 'stranger') {
            map[item.peer_id] = item
          }
        }
        peerCacheRef.current[anchorAgentId] = map
        setAnchorPeers(map)
      })
      .catch(() => {
        if (!cancelled) setAnchorPeers({})
      })
    return () => {
      cancelled = true
    }
  }, [showPanel, anchorAgentId])

  // ESC 关闭；modal 打开时锁体滚动（子级外部智能体弹窗打开时优先交给子弹窗消费 ESC）
  useEffect(() => {
    if (!showPanel) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !creating && !acpAddModal) closeModal()
    }
    window.addEventListener('keydown', handler)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', handler)
      document.body.style.overflow = prevOverflow
    }
  }, [showPanel, creating, acpAddModal])

  const handleOpenQuickAddExternal = async () => {
    if (acpAddLoading) return
    setAcpAddLoading(true)
    setError('')
    try {
      const overview = await getAcpOverview()
      setAcpAddModal({
        engines: overview.engines || [],
        presets: overview.instruction_presets || [],
      })
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : t('collab.launcher.errLoadAcp'))
    } finally {
      setAcpAddLoading(false)
    }
  }

  const closeModal = () => {
    setShowPanel(false)
    setSavingSquad(false)
    setSquadNameDraft('')
    setError('')
  }

  const openModal = () => {
    setLauncherTab('playbook')
    setSelectedPlaybook('arch_review')
    setCustomTitle('')
    setSelectedAgents([])
    setRoleAssignments({})
    setSquadPresets(loadCollabSquadPresets())
    setSavingSquad(false)
    setSquadNameDraft('')
    setSelectedGame('undercover')
    setHumanMode('spectator')
    setUndercoverCount(1)
    setIncludeBlank(false)
    setWordCategory('random')
    setCustomCivWord('')
    setCustomUcWord('')
    setWolfDiscussion(true)
    setAllowWitchSelfSave(false)
    setError('')
    peerCacheRef.current = {}
    setAnchorPeers({})
    setShowPanel(true)
  }

  const activePlaybookDef = getCollabPlaybook(selectedPlaybook, locale)
  const isGameTab = launcherTab === 'game'
  const isWerewolf = isGameTab && selectedGame === 'werewolf'
  const totalGamePlayers = selectedAgents.length + (humanMode === 'player' ? 1 : 0)
  const minTotalForGame = isWerewolf ? 6 : 3
  const maxTotalForGame = isWerewolf ? 12 : 8
  const minAiForGame = humanMode === 'player' ? minTotalForGame - 1 : minTotalForGame
  const maxAiForGame = humanMode === 'player' ? maxTotalForGame - 1 : maxTotalForGame

  const syncDefaultRolesFor = (playbookId: CollabPlaybookId, nextAgentIds: string[]) => {
    const defaults = buildDefaultRoleAssignments(playbookId, nextAgentIds, locale)
    setRoleAssignments(defaults)
  }

  const handleSelectPlaybook = (nextId: CollabPlaybookId) => {
    setSelectedPlaybook(nextId)
    syncDefaultRolesFor(nextId, selectedAgents)
    setError('')
  }

  const handleToggleAgent = (agentId: string) => {
    setSelectedAgents((prev) => {
      const exists = prev.includes(agentId)
      const next = exists ? prev.filter((id) => id !== agentId) : [...prev, agentId]
      if (launcherTab === 'playbook') {
        setRoleAssignments((prevRoles) => {
          const updated: Record<string, CollabRoleAssignment> = {}
          const defaults = buildDefaultRoleAssignments(selectedPlaybook, next, locale)
          for (const aid of next) {
            if (prevRoles[aid]) updated[aid] = prevRoles[aid]
            else if (defaults[aid]) updated[aid] = defaults[aid]
          }
          return updated
        })
      }
      return next
    })
    setError('')
  }

  const handleRoleLabelChange = (agentId: string, nextRole: string) => {
    setRoleAssignments((prev) => ({
      ...prev,
      [agentId]: {
        role: nextRole,
        instruction: prev[agentId]?.instruction || '',
      },
    }))
  }

  const handleApplySquad = (preset: CollabSquadPreset) => {
    const validIds = preset.participants.filter((pid) => agents.some((a) => a.id === pid))
    if (validIds.length < 2) {
      setError(t('collab.launcher.errSquadInsufficient'))
      return
    }
    setLauncherTab('playbook')
    setSelectedPlaybook(preset.playbookId)
    setSelectedAgents(validIds)
    const nextRoles: Record<string, CollabRoleAssignment> = {}
    const fallbackDefaults = buildDefaultRoleAssignments(preset.playbookId, validIds, locale)
    for (const pid of validIds) {
      if (preset.roleAssignments?.[pid]) nextRoles[pid] = preset.roleAssignments[pid]
      else if (fallbackDefaults[pid]) nextRoles[pid] = fallbackDefaults[pid]
    }
    setRoleAssignments(nextRoles)
    setError('')
  }

  const handleSaveSquad = () => {
    if (selectedAgents.length < 2) {
      setError(t('collab.launcher.errSaveSquadMin'))
      return
    }
    const cleanName = squadNameDraft.trim()
      || t('collab.launcher.defaultSquadName', { playbook: activePlaybookDef.shortLabel })
    const nextList = saveCollabSquadPreset({
      name: cleanName,
      playbookId: selectedPlaybook,
      participants: selectedAgents,
      roleAssignments,
      defaultMode: activePlaybookDef.defaultMode,
      cleanBlind: activePlaybookDef.defaultCleanBlind,
    }, locale)
    setSquadPresets(nextList)
    setSavingSquad(false)
    setSquadNameDraft('')
  }

  const handleDeleteSquad = (presetId: string) => {
    setSquadPresets(deleteCollabSquadPreset(presetId))
  }

  const handleCreate = async () => {
    if (isGameTab) {
      if (selectedAgents.length < minAiForGame) {
        setError(
          isWerewolf
            ? (humanMode === 'player'
                ? t('collab.launcher.errWwMinPlayer')
                : t('collab.launcher.errWwMinSpectator'))
            : (humanMode === 'player'
                ? t('collab.launcher.errUcMinPlayer')
                : t('collab.launcher.errUcMinSpectator')),
        )
        return
      }
      if (totalGamePlayers > maxTotalForGame) {
        setError(
          isWerewolf
            ? t('collab.launcher.errWwMax')
            : t('collab.launcher.errUcMax'),
        )
        return
      }
      if (!isWerewolf && wordCategory === 'custom') {
        const c = customCivWord.trim()
        const u = customUcWord.trim()
        if (!c || !u) {
          setError(t('collab.launcher.errCustomWordsEmpty'))
          return
        }
        if (c === u) {
          setError(t('collab.launcher.errCustomWordsSame'))
          return
        }
      }
    } else if (selectedAgents.length < 2) {
      setError(t('collab.launcher.errMinParticipants'))
      return
    }

    setCreating(true)
    setError('')
    try {
      const cleanTitle = customTitle.trim() || undefined

      if (isGameTab) {
        if (isWerewolf) {
          const gameConfig = {
            human_mode: humanMode,
            wolf_discussion: wolfDiscussion,
            allow_witch_self_save: allowWitchSelfSave,
          }
          const roomTitle = cleanTitle
            || (humanMode === 'player' ? t('collab.launcher.wwRoomPlayer') : t('collab.launcher.wwRoomSpectator'))
          const result = await createScene({
            scene_type: 'game',
            participants: selectedAgents,
            title: roomTitle,
            trigger: '狼人杀趣味游戏局',
            game_type: 'werewolf',
            game_config: gameConfig,
            force: true,
          })
          await createWerewolfGame({
            scene_id: result.scene.id,
            session_id: result.session_id,
            participants: selectedAgents,
            human_mode: humanMode,
            wolf_discussion: wolfDiscussion,
            allow_witch_self_save: allowWitchSelfSave,
          })
          closeModal()
          onCreated?.(result.scene, result.session_id, roomTitle)
          return
        }

        const resolvedCat =
          wordCategory === 'random' || wordCategory === 'custom' ? null : wordCategory
        const effectiveUcCount = totalGamePlayers >= 5 ? undercoverCount : 1
        const effectiveBlank = totalGamePlayers >= 4 ? includeBlank : false
        const gameConfig = {
          human_mode: humanMode,
          undercover_count: effectiveUcCount,
          include_blank: effectiveBlank,
          category: resolvedCat,
        }
        const roomTitle = cleanTitle
          || (humanMode === 'player' ? t('collab.launcher.ucRoomPlayer') : t('collab.launcher.ucRoomSpectator'))

        const result = await createScene({
          scene_type: 'game',
          participants: selectedAgents,
          title: roomTitle,
          trigger: '谁是卧底趣味游戏局',
          game_type: 'undercover',
          game_config: gameConfig,
          force: true,
        })

        await createUndercoverGame({
          scene_id: result.scene.id,
          session_id: result.session_id,
          participants: selectedAgents,
          human_mode: humanMode,
          undercover_count: effectiveUcCount,
          include_blank: effectiveBlank,
          category: resolvedCat,
          custom_civilian_word: wordCategory === 'custom' ? customCivWord.trim() : null,
          custom_undercover_word: wordCategory === 'custom' ? customUcWord.trim() : null,
        })

        closeModal()
        onCreated?.(result.scene, result.session_id, roomTitle)
        return
      }

      const cleanedRoles: Record<string, CollabRoleAssignment> = {}
      for (const aid of selectedAgents) {
        const spec = roleAssignments[aid]
        if (spec && (spec.role.trim() || spec.instruction.trim())) {
          cleanedRoles[aid] = {
            role: spec.role.trim(),
            instruction: spec.instruction.trim(),
          }
        }
      }

      const result = await createScene({
        scene_type: 'free',
        participants: selectedAgents,
        title: cleanTitle,
        trigger: cleanTitle || (selectedPlaybook !== 'free' ? `${activePlaybookDef.label}专项讨论` : undefined),
        playbook_id: selectedPlaybook !== 'free' ? activePlaybookDef.id : null,
        playbook_label: selectedPlaybook !== 'free' ? activePlaybookDef.label : null,
        playbook_instruction: activePlaybookDef.instruction ? activePlaybookDef.instruction : null,
        role_assignments: Object.keys(cleanedRoles).length > 0 ? cleanedRoles : null,
        force: true,
      })

      const targetKey = result.session_id || `scene::${result.scene.id}`
      const store = useCollabStreamStore.getState()
      store.ensureBucket(targetKey)
      store.setCollabMode(targetKey, activePlaybookDef.defaultMode)
      store.setCleanBlind(targetKey, activePlaybookDef.defaultCleanBlind)
      store.setBlindReadOnlyGuard(targetKey, activePlaybookDef.defaultReadOnlyGuard)

      closeModal()
      onCreated?.(result.scene, result.session_id, cleanTitle || result.scene.title)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.launcher.errCreateFailed'))
    } finally {
      setCreating(false)
    }
  }

  /* 渲染 Modal 内容 */
  const renderPortalContent = () => (
    <div
      id="collab-launcher-portal"
      className="cl-overlay"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !creating) closeModal() }}
      role="dialog"
      aria-modal="true"
      aria-label={isGameTab ? t('collab.launcher.dialogAriaGame') : t('collab.launcher.dialogAriaCollab')}
    >
      <div className="cl-panel">
        {/* 头部 */}
        <div className="cl-header">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{
                width: 30, height: 30, borderRadius: 9,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: isGameTab
                  ? 'color-mix(in srgb, var(--scene-encounter) 14%, var(--bg-secondary))'
                  : 'color-mix(in srgb, var(--primary-color) 11%, var(--bg-secondary))',
                border: isGameTab
                  ? '1px solid color-mix(in srgb, var(--scene-encounter) 26%, transparent)'
                  : '1px solid color-mix(in srgb, var(--primary-color) 20%, transparent)',
              }}>
                {isGameTab ? (
                  <Gamepad2 size={15} strokeWidth={1.7} style={{ color: 'var(--scene-encounter)' }} />
                ) : (
                  <UsersRound size={15} strokeWidth={1.7} style={{ color: 'var(--primary-color)' }} />
                )}
              </div>
              <div>
                <h3 style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-color)', lineHeight: 1.2, margin: 0 }}>
                  {isGameTab ? t('collab.launcher.titleGame') : t('collab.launcher.titleCollab')}
                </h3>
                <p style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, marginBottom: 0 }}>
                  {isGameTab
                    ? t('collab.launcher.subtitleGame')
                    : t('collab.launcher.subtitleCollab')}
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div className="cl-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={launcherTab === 'playbook'}
                  className={`cl-tab${launcherTab === 'playbook' ? ' is-active' : ''}`}
                  onClick={() => { setLauncherTab('playbook'); setError('') }}
                >
                  {t('collab.launcher.tabPlaybook')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={launcherTab === 'game'}
                  className={`cl-tab${launcherTab === 'game' ? ' is-active' : ''}`}
                  onClick={() => { setLauncherTab('game'); setError('') }}
                >
                  {t('collab.launcher.tabGame')}
                </button>
              </div>
              <button onClick={closeModal} className="cl-close-btn" aria-label={t('collab.ui.closeLabel')}>
                <X size={15} />
              </button>
            </div>
          </div>
        </div>

        {/* 创建表单 */}
        <div style={{ padding: 16, overflowY: 'auto' }}>
          {!isGameTab && squadPresets.length > 0 && (
            <div className="cl-squads-bar" aria-label={t('collab.launcher.squadsAria')}>
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)', fontWeight: 600 }}>
                {t('collab.launcher.squadsLabel')}
              </span>
              {squadPresets.map((preset) => (
                <span key={preset.id} className="cl-squad-chip" onClick={() => handleApplySquad(preset)}>
                  <BookmarkCheck size={11.5} style={{ color: 'var(--primary-color)' }} />
                  <span>{preset.name}</span>
                  <span className="cl-squad-meta">
                    {t('collab.launcher.squadCount', { count: preset.participants.length })}
                  </span>
                  <button
                    type="button"
                    className="cl-squad-del"
                    aria-label={t('collab.launcher.deleteSquadAria', { name: preset.name })}
                    title={t('collab.launcher.deleteSquadTitle')}
                    onClick={(e) => {
                      e.stopPropagation()
                      handleDeleteSquad(preset.id)
                    }}
                  >
                    <Trash2 size={10.5} />
                  </button>
                </span>
              ))}
            </div>
          )}

          {!isGameTab ? (
            <>
              <div className="cl-type-grid">
                {playbooks.map((pb) => {
                  const active = selectedPlaybook === pb.id
                  const Icon = PLAYBOOK_ICONS[pb.id]
                  return (
                    <button
                      key={pb.id}
                      type="button"
                      className="cl-type-card"
                      onClick={() => handleSelectPlaybook(pb.id)}
                      style={active ? {
                        background: `color-mix(in srgb, ${pb.accent} 10%, transparent)`,
                        borderColor: `color-mix(in srgb, ${pb.accent} 38%, transparent)`,
                      } : {}}
                    >
                      <Icon size={15.5} strokeWidth={1.65}
                        style={{ color: active ? pb.accent : 'var(--text-muted)', transition: 'color 160ms ease' }} />
                      <span style={{
                        fontSize: 10.5,
                        fontWeight: active ? 600 : 500,
                        letterSpacing: '0.02em',
                        color: active ? pb.accent : 'var(--text-muted)',
                      }}>{pb.shortLabel}</span>
                    </button>
                  )
                })}
              </div>

              <div style={{
                marginBottom: 12, padding: '8px 11px', borderRadius: 8,
                background: `color-mix(in srgb, ${activePlaybookDef.accent} 6%, transparent)`,
                fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45,
              }}>
                <strong style={{ color: 'var(--text-color)', marginRight: 6 }}>{activePlaybookDef.label}</strong>
                {activePlaybookDef.desc}
              </div>
            </>
          ) : (
            <>
              <div className="cl-game-grid">
                <button
                  type="button"
                  className={`cl-game-card${selectedGame === 'undercover' ? ' is-active' : ''}`}
                  onClick={() => { setSelectedGame('undercover'); setError('') }}
                >
                  <div className="cl-game-card-head">
                    <span className="cl-game-card-title">
                      <Sparkles size={13.5} style={{ color: selectedGame === 'undercover' ? 'var(--scene-encounter)' : 'var(--text-muted)' }} />
                      {t('collab.list.gameUndercover')}
                    </span>
                    <span className="cl-game-badge">{t('collab.launcher.ucRange')}</span>
                  </div>
                  <span className="cl-game-card-desc">
                    {t('collab.launcher.ucDesc')}
                  </span>
                </button>
                <button
                  type="button"
                  className={`cl-game-card${selectedGame === 'werewolf' ? ' is-active' : ''}`}
                  onClick={() => { setSelectedGame('werewolf'); setError('') }}
                >
                  <div className="cl-game-card-head">
                    <span className="cl-game-card-title">
                      <Moon size={13.5} style={{ color: selectedGame === 'werewolf' ? 'var(--scene-encounter)' : 'var(--text-muted)' }} />
                      {t('collab.list.gameWerewolf')}
                    </span>
                    <span className="cl-game-badge">{t('collab.launcher.wwRange')}</span>
                  </div>
                  <span className="cl-game-card-desc">
                    {t('collab.launcher.wwDesc')}
                  </span>
                </button>
              </div>

              <div className="cl-game-cfg">
                <div className="cl-game-cfg-row">
                  <div className="cl-seg" role="group" aria-label={t('collab.launcher.modeGroupAria')}>
                    <button
                      type="button"
                      className={`cl-seg-btn${humanMode === 'spectator' ? ' is-active' : ''}`}
                      onClick={() => { setHumanMode('spectator'); setError('') }}
                    >
                      <Eye size={12} />
                      <span>{t('collab.launcher.spectator')}</span>
                    </button>
                    <button
                      type="button"
                      className={`cl-seg-btn${humanMode === 'player' ? ' is-active' : ''}`}
                      onClick={() => { setHumanMode('player'); setError('') }}
                    >
                      <UserCheck size={12} />
                      <span>{t('collab.launcher.player')}</span>
                    </button>
                  </div>

                  {!isWerewolf ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div className="cl-seg" role="group" aria-label={t('collab.launcher.ucCountAria')}>
                        <button
                          type="button"
                          className={`cl-seg-btn${undercoverCount === 1 ? ' is-active' : ''}`}
                          onClick={() => setUndercoverCount(1)}
                        >
                          {t('collab.launcher.ucCount1')}
                        </button>
                        <button
                          type="button"
                          className={`cl-seg-btn${undercoverCount === 2 ? ' is-active' : ''}`}
                          disabled={totalGamePlayers > 0 && totalGamePlayers < 5}
                          title={t('collab.launcher.ucCount2Title')}
                          onClick={() => setUndercoverCount(2)}
                        >
                          {t('collab.launcher.ucCount2')}
                        </button>
                      </div>
                      <label className="cl-game-check" title={t('collab.launcher.includeBlankTitle')}>
                        <input
                          type="checkbox"
                          checked={includeBlank}
                          disabled={totalGamePlayers > 0 && totalGamePlayers < 4}
                          onChange={(e) => setIncludeBlank(e.target.checked)}
                        />
                        <span>{t('collab.launcher.includeBlank')}</span>
                      </label>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <label className="cl-game-check" title={t('collab.launcher.wolfDiscussionTitle')}>
                        <input
                          type="checkbox"
                          checked={wolfDiscussion}
                          onChange={(e) => setWolfDiscussion(e.target.checked)}
                        />
                        <span>{t('collab.launcher.wolfDiscussion')}</span>
                      </label>
                      <label className="cl-game-check" title={t('collab.launcher.witchSelfSaveTitle')}>
                        <input
                          type="checkbox"
                          checked={allowWitchSelfSave}
                          onChange={(e) => setAllowWitchSelfSave(e.target.checked)}
                        />
                        <span>{t('collab.launcher.witchSelfSave')}</span>
                      </label>
                    </div>
                  )}
                </div>

                {!isWerewolf ? (
                  <>
                    <div className="cl-game-cfg-row">
                      <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{t('collab.launcher.wordCategory')}</span>
                      <select
                        className="cl-game-select"
                        value={wordCategory}
                        onChange={(e) => { setWordCategory(e.target.value); setError('') }}
                        aria-label={t('collab.launcher.wordCategory')}
                      >
                        {WORDBANK_CATEGORIES.map((c) => (
                          <option key={c.id} value={c.id}>{t(c.labelKey)}</option>
                        ))}
                      </select>
                    </div>

                    {wordCategory === 'custom' && (
                      <div className="cl-game-custom-words">
                        <input
                          type="text"
                          className="cl-title-input"
                          style={{ marginBottom: 0 }}
                          value={customCivWord}
                          onChange={(e) => setCustomCivWord(e.target.value)}
                          placeholder={t('collab.launcher.customCivPlaceholder')}
                        />
                        <input
                          type="text"
                          className="cl-title-input"
                          style={{ marginBottom: 0 }}
                          value={customUcWord}
                          onChange={(e) => setCustomUcWord(e.target.value)}
                          placeholder={t('collab.launcher.customUcPlaceholder')}
                        />
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                    {WEREWOLF_BOARD_PREVIEW_KEYS[totalGamePlayers]
                      ? <>{t('collab.launcher.wwCurrentBoard')}<strong style={{ color: 'var(--text-color)' }}>{t(WEREWOLF_BOARD_PREVIEW_KEYS[totalGamePlayers])}</strong></>
                      : <>{t('collab.launcher.wwNeedPlayersPrefix')}<strong style={{ color: 'var(--text-color)' }}>{t('collab.launcher.wwNeedPlayersCount')}</strong>{t('collab.launcher.wwNeedPlayersSuffix')}</>}
                  </div>
                )}
              </div>
            </>
          )}

          <input
            type="text"
            className="cl-title-input"
            value={customTitle}
            onChange={(e) => setCustomTitle(e.target.value)}
            placeholder={
              isGameTab
                ? (isWerewolf ? t('collab.launcher.titlePlaceholderWw') : t('collab.launcher.titlePlaceholderUc'))
                : t('collab.launcher.titlePlaceholderCollab')
            }
          />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <h4 style={{
              fontSize: 10.5, fontWeight: 600, color: 'var(--text-muted)',
              letterSpacing: '0.04em', margin: 0,
            }}>
              {isGameTab
                ? (humanMode === 'player'
                    ? t('collab.launcher.selectOpponents', {
                        selected: selectedAgents.length,
                        total: totalGamePlayers,
                        min: minTotalForGame,
                        max: maxTotalForGame,
                      })
                    : t('collab.launcher.selectAiPlayers', {
                        selected: selectedAgents.length,
                        min: minAiForGame,
                        max: maxAiForGame,
                      }))
                : t('collab.launcher.selectParticipants', { selected: selectedAgents.length })}
            </h4>
            {!isGameTab && selectedAgents.length >= 2 && (
              <div style={{ display: 'flex', gap: 5 }}>
                {activePlaybookDef.defaultAngles.length > 0 && (
                  <button
                    type="button"
                    className="cl-mini-btn"
                    onClick={() => syncDefaultRolesFor(selectedPlaybook, selectedAgents)}
                    title={t('collab.launcher.resetAnglesTitle')}
                  >
                    <RotateCcw size={10.5} />
                    <span>{t('collab.launcher.resetAngles')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="cl-mini-btn"
                  onClick={() => {
                    setSavingSquad((prev) => !prev)
                    setSquadNameDraft(t('collab.launcher.defaultSquadName', { playbook: activePlaybookDef.shortLabel }))
                  }}
                  title={t('collab.launcher.saveSquadTitle')}
                >
                  <Bookmark size={10.5} />
                  <span>{t('collab.launcher.saveSquad')}</span>
                </button>
              </div>
            )}
          </div>

          {!isGameTab && savingSquad && (
            <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
              <input
                type="text"
                className="cl-title-input"
                style={{ marginBottom: 0, flex: 1 }}
                value={squadNameDraft}
                onChange={(e) => setSquadNameDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleSaveSquad() }}
                placeholder={t('collab.launcher.squadNamePlaceholder')}
                autoFocus
              />
              <button type="button" className="cl-mini-btn" onClick={handleSaveSquad}
                style={{ padding: '0 10px', color: 'var(--primary-color)', fontWeight: 600 }}>
                {t('collab.launcher.save')}
              </button>
              <button type="button" className="cl-mini-btn" onClick={() => setSavingSquad(false)}>
                {t('collab.launcher.cancel')}
              </button>
            </div>
          )}

          <div style={{ maxHeight: 225, overflowY: 'auto', marginBottom: 12, scrollbarWidth: 'thin' }}>
            {!isGameTab && anchorAgentName && Object.keys(anchorPeers).length > 0 && (
              <div style={{
                fontSize: 10.5, color: 'var(--text-muted)', marginBottom: 6, paddingLeft: 2,
              }}>
                {t('collab.launcher.peerHintBanner', { name: anchorAgentName })}
              </div>
            )}
            {(() => {
              const renderAgentRow = (agent: Agent) => {
                const isSelected = selectedAgents.includes(agent.id)
                const assigned = roleAssignments[agent.id]
                const peerInfo = !isGameTab && agent.id !== anchorAgentId ? anchorPeers[agent.id] : undefined
                const peerLabel = peerInfo
                  ? (peerInfo.co_sessions > 0
                    ? t('collab.launcher.peerSessionsTag', { stage: peerInfo.stage_label, count: peerInfo.co_sessions })
                    : peerInfo.stage_label)
                  : ''
                const peerStrength = peerInfo?.strengths?.[0] || ''
                const peerTooltip = peerInfo
                  ? [
                      t('collab.launcher.peerTooltipHeader', {
                        anchor: anchorAgentName,
                        peer: agent.name,
                        stage: peerInfo.stage_label,
                        sessions: peerInfo.co_sessions > 0
                          ? t('collab.launcher.peerTooltipSessions', { count: peerInfo.co_sessions })
                          : '',
                      }),
                      peerInfo.strengths?.length
                        ? t('collab.launcher.peerTooltipStrengths', { strengths: peerInfo.strengths.join(listSep) })
                        : '',
                      peerInfo.impression || peerInfo.initial_note || '',
                    ].filter(Boolean).join('\n')
                  : undefined
                const acpBadge = agent.runtime?.type === 'acp'
                  ? getAcpEngineBadgeMeta(agent.runtime.engine)
                  : null
                return (
                  <div key={agent.id} className={`cl-agent-row${isSelected ? ' selected' : ''}`}>
                    <button
                      type="button"
                      className="cl-agent-toggle"
                      onClick={() => handleToggleAgent(agent.id)}
                      title={peerTooltip}
                    >
                      <span className="cl-agent-avatar">
                        <AgentAvatar
                          name={agent.name}
                          src={getAvatarSrc(agent)}
                          fallbackAvatar={agent.name?.[0] || 'A'}
                          wrapperClassName="cl-agent-avatar-img"
                          imageClassName="cl-agent-avatar-img-el"
                          plainClassName="cl-agent-avatar-text"
                        />
                      </span>
                      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{agent.name}</span>
                        {acpBadge && (
                          <span className="acp-inline-tag" title={t('collab.launcher.acpTagTitle', { name: acpBadge.name })}>
                            {acpBadge.short}
                          </span>
                        )}
                        {peerLabel && (
                          <span className="cl-peer-badge">{peerLabel}</span>
                        )}
                        {peerStrength && !isSelected && (
                          <span className="cl-peer-strength">{peerStrength}</span>
                        )}
                      </span>
                    </button>
                    {isSelected && !isGameTab && (
                      <input
                        type="text"
                        className="cl-role-input"
                        value={assigned?.role || ''}
                        onChange={(e) => handleRoleLabelChange(agent.id, e.target.value)}
                        placeholder={t('collab.launcher.rolePlaceholder')}
                        title={assigned?.instruction || t('collab.launcher.roleDefaultTitle')}
                      />
                    )}
                  </div>
                )
              }

              if (isGameTab) {
                return agents.map(renderAgentRow)
              }

              const personaAgents = agents.filter((a) => a.runtime?.type !== 'acp')
              const externalAgents = agents.filter((a) => a.runtime?.type === 'acp')

              return (
                <>
                  {personaAgents.length > 0 && (
                    <>
                      <div className="cl-agent-group-head">
                        <span className="cl-agent-group-head-left">
                          <Sparkles size={11} />
                          <span>{t('collab.launcher.groupOwnAgents', { count: personaAgents.length })}</span>
                        </span>
                      </div>
                      {personaAgents.map(renderAgentRow)}
                    </>
                  )}

                  <div className="cl-agent-group-head" style={{ marginTop: personaAgents.length > 0 ? 4 : 0 }}>
                    <span className="cl-agent-group-head-left">
                      <Terminal size={11} />
                      <span>{t('collab.launcher.groupExternalAgents', { count: externalAgents.length })}</span>
                    </span>
                    <button
                      type="button"
                      className="cl-agent-group-add-btn"
                      disabled={acpAddLoading}
                      onClick={() => { void handleOpenQuickAddExternal() }}
                      title={t('collab.launcher.addExternalTitle')}
                    >
                      {acpAddLoading ? <Loader2 size={10.5} className="spin" /> : <Plus size={10.5} />}
                      <span>{t('collab.launcher.addExternalBtn')}</span>
                    </button>
                  </div>

                  {externalAgents.length > 0 ? (
                    externalAgents.map(renderAgentRow)
                  ) : (
                    <button
                      type="button"
                      className="cl-agent-group-empty-btn"
                      disabled={acpAddLoading}
                      onClick={() => { void handleOpenQuickAddExternal() }}
                    >
                      {acpAddLoading ? <Loader2 size={12} className="spin" /> : <Plus size={12} />}
                      <span>{t('collab.launcher.addExternalEmpty')}</span>
                    </button>
                  )}
                </>
              )
            })()}
          </div>

          {error && (
            <div style={{
              marginBottom: 10, padding: '8px 12px', borderRadius: 8,
              background: 'color-mix(in srgb, var(--accent-red) 8%, transparent)',
              border: '1px solid color-mix(in srgb, var(--accent-red) 15%, transparent)',
            }}>
              <p style={{ fontSize: 11, color: 'var(--accent-red)', margin: 0 }}>{error}</p>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={closeModal} style={{
              flex: 1, padding: '9px 0', borderRadius: 10,
              fontSize: 12, fontWeight: 500, color: 'var(--text-secondary)',
              background: 'var(--bg-tertiary)', border: '1px solid var(--border-light)',
              cursor: 'pointer', fontFamily: 'inherit',
            }}>{t('collab.launcher.cancel')}</button>
            <button onClick={() => { void handleCreate() }} disabled={creating} className="cl-submit-btn">
              {creating
                ? (isGameTab ? t('collab.launcher.creatingGame') : t('collab.launcher.creatingCollab'))
                : (isGameTab
                    ? (isWerewolf ? t('collab.launcher.startWerewolf') : t('collab.launcher.startUndercover'))
                    : t('collab.launcher.startPlaybook', { playbook: activePlaybookDef.shortLabel }))}
            </button>
          </div>
        </div>
      </div>
    </div>
  )

  /* ===== 触发按钮 ===== */
  const renderTrigger = () => {
    if (triggerVariant === 'primary') {
      return (
        <button ref={btnRef} onClick={openModal}
          className="cl-trigger-primary" title={resolvedTriggerLabel}>
          <Plus size={14} strokeWidth={2} />
          <span>{resolvedTriggerLabel}</span>
        </button>
      )
    }
    return (
      <button ref={btnRef} onClick={openModal}
        className="icon-btn" title={resolvedTriggerLabel}>
        <Plus size={15} strokeWidth={1.9} />
      </button>
    )
  }

  return (
    <>
      {renderTrigger()}
      {showPanel && createPortal(renderPortalContent(), document.body)}
      {acpAddModal && (
        <Suspense fallback={null}>
          <AcpRoleEditorModal
            open
            engines={acpAddModal.engines}
            presets={acpAddModal.presets}
            onClose={() => setAcpAddModal(null)}
            onSaved={(createdRole) => {
              setAcpAddModal(null)
              setSelectedAgents((prev) => {
                if (prev.includes(createdRole.id)) return prev
                const next = [...prev, createdRole.id]
                const defaults = buildDefaultRoleAssignments(selectedPlaybook, next, locale)
                setRoleAssignments((prevRoles) => {
                  const updated = { ...prevRoles }
                  if (!updated[createdRole.id] && defaults[createdRole.id]) {
                    updated[createdRole.id] = defaults[createdRole.id]
                  }
                  return updated
                })
                return next
              })
            }}
            onEngineUpdated={(updated) => {
              setAcpAddModal((prev) =>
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
    </>
  )
}
