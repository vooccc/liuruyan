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
  COLLAB_PLAYBOOKS,
  deleteCollabSquadPreset,
  getCollabPlaybook,
  loadCollabSquadPresets,
  saveCollabSquadPreset,
  type CollabPlaybookId,
  type CollabSquadPreset,
} from './collabPlaybooks'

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

const WORDBANK_CATEGORIES = [
  { id: 'random', label: '全题库随机（70 组）' },
  { id: '美食饮品', label: '美食饮品' },
  { id: '生活日常', label: '生活日常' },
  { id: '职场科技', label: '职场科技' },
  { id: '文娱角色', label: '文娱角色' },
  { id: '自然动物', label: '自然动物' },
  { id: 'custom', label: '自定义出题...' },
] as const

const WEREWOLF_BOARD_PREVIEW: Record<number, string> = {
  6: '6人经典预女：2 狼 · 2 民 · 预言家 · 女巫（屠边）',
  7: '7人预女猎：2 狼 · 2 民 · 预言家 · 女巫 · 猎人（屠边）',
  8: '8人预女猎：3 狼 · 2 民 · 预言家 · 女巫 · 猎人（屠边）',
  9: '9人标准预女猎：3 狼 · 3 民 · 预言家 · 女巫 · 猎人（屠边）',
  10: '10人预女猎守：3 狼 · 3 民 · 预言家 · 女巫 · 猎人 · 守卫（屠边）',
  11: '11人预女猎守：3 狼 · 4 民 · 预言家 · 女巫 · 猎人 · 守卫（屠边）',
  12: '12人标准预女猎守：4 狼 · 4 民 · 预言家 · 女巫 · 猎人 · 守卫（屠边）',
}

export function CollabLauncher({
  agents,
  triggerVariant = 'icon',
  triggerLabel = '发起协作',
  onCreated,
}: CollabLauncherProps) {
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
      setError(exc instanceof Error ? exc.message : '加载外部智能体引擎失败')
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

  const activePlaybookDef = getCollabPlaybook(selectedPlaybook)
  const isGameTab = launcherTab === 'game'
  const isWerewolf = isGameTab && selectedGame === 'werewolf'
  const totalGamePlayers = selectedAgents.length + (humanMode === 'player' ? 1 : 0)
  const minTotalForGame = isWerewolf ? 6 : 3
  const maxTotalForGame = isWerewolf ? 12 : 8
  const minAiForGame = humanMode === 'player' ? minTotalForGame - 1 : minTotalForGame
  const maxAiForGame = humanMode === 'player' ? maxTotalForGame - 1 : maxTotalForGame

  const syncDefaultRolesFor = (playbookId: CollabPlaybookId, nextAgentIds: string[]) => {
    const defaults = buildDefaultRoleAssignments(playbookId, nextAgentIds)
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
          const defaults = buildDefaultRoleAssignments(selectedPlaybook, next)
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
      setError('该班组中有角色已被移除，可用成员不足 2 人')
      return
    }
    setLauncherTab('playbook')
    setSelectedPlaybook(preset.playbookId)
    setSelectedAgents(validIds)
    const nextRoles: Record<string, CollabRoleAssignment> = {}
    const fallbackDefaults = buildDefaultRoleAssignments(preset.playbookId, validIds)
    for (const pid of validIds) {
      if (preset.roleAssignments?.[pid]) nextRoles[pid] = preset.roleAssignments[pid]
      else if (fallbackDefaults[pid]) nextRoles[pid] = fallbackDefaults[pid]
    }
    setRoleAssignments(nextRoles)
    setError('')
  }

  const handleSaveSquad = () => {
    if (selectedAgents.length < 2) {
      setError('请先至少选 2 位参与者再保存为常用班组')
      return
    }
    const cleanName = squadNameDraft.trim() || `${activePlaybookDef.shortLabel}班组`
    const nextList = saveCollabSquadPreset({
      name: cleanName,
      playbookId: selectedPlaybook,
      participants: selectedAgents,
      roleAssignments,
      defaultMode: activePlaybookDef.defaultMode,
      cleanBlind: activePlaybookDef.defaultCleanBlind,
    })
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
                ? '「狼人杀」亲自下场模式至少需要再选 5 位 AI 玩家（共 6 人成局）'
                : '「狼人杀」上帝观战模式至少需要选 6 位 AI 玩家')
            : (humanMode === 'player'
                ? '亲自下场模式至少需要再选 2 位 AI 玩家（共 3 人成局）'
                : '上帝观战模式至少需要选 3 位 AI 玩家'),
        )
        return
      }
      if (totalGamePlayers > maxTotalForGame) {
        setError(
          isWerewolf
            ? '「狼人杀」最多支持 12 位玩家（含亲自下场时的你自己）'
            : '「谁是卧底」最多支持 8 位玩家（含亲自下场时的你自己）',
        )
        return
      }
      if (!isWerewolf && wordCategory === 'custom') {
        const c = customCivWord.trim()
        const u = customUcWord.trim()
        if (!c || !u) {
          setError('自定义出题请同时填写平民词和卧底词')
          return
        }
        if (c === u) {
          setError('平民词与卧底词不能相同')
          return
        }
      }
    } else if (selectedAgents.length < 2) {
      setError('至少选 2 个参与者')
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
          const roomTitle = cleanTitle || (humanMode === 'player' ? '狼人杀 · 亲自参战' : '狼人杀 · AI 观战局')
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
        const roomTitle = cleanTitle || (humanMode === 'player' ? '谁是卧底 · 亲自参战' : '谁是卧底 · AI 观战局')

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
      setError(e instanceof Error ? e.message : '创建失败')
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
      aria-label={isGameTab ? '发起游戏局' : '发起协作'}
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
                  {isGameTab ? '发起一场游戏局' : '发起一场议事'}
                </h3>
                <p style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, marginBottom: 0 }}>
                  {isGameTab
                    ? '裁判自动发词计票，AI 角色按性格同台飙戏'
                    : '选剧本与班底，角色自动按分工视角独立查证'}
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
                  生产力剧本
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={launcherTab === 'game'}
                  className={`cl-tab${launcherTab === 'game' ? ' is-active' : ''}`}
                  onClick={() => { setLauncherTab('game'); setError('') }}
                >
                  趣味游戏局
                </button>
              </div>
              <button onClick={closeModal} className="cl-close-btn" aria-label="关闭">
                <X size={15} />
              </button>
            </div>
          </div>
        </div>

        {/* 创建表单 */}
        <div style={{ padding: 16, overflowY: 'auto' }}>
          {!isGameTab && squadPresets.length > 0 && (
            <div className="cl-squads-bar" aria-label="常用班组预设">
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)', fontWeight: 600 }}>常用班组：</span>
              {squadPresets.map((preset) => (
                <span key={preset.id} className="cl-squad-chip" onClick={() => handleApplySquad(preset)}>
                  <BookmarkCheck size={11.5} style={{ color: 'var(--primary-color)' }} />
                  <span>{preset.name}</span>
                  <span className="cl-squad-meta">{preset.participants.length}人</span>
                  <button
                    type="button"
                    className="cl-squad-del"
                    aria-label={`删除班组 ${preset.name}`}
                    title="删除该班组预设"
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
                {COLLAB_PLAYBOOKS.map((pb) => {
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
                      谁是卧底
                    </span>
                    <span className="cl-game-badge">3–8 人</span>
                  </div>
                  <span className="cl-game-card-desc">
                    藏词描述 · 互相拆台 · 平票 PK · 轻快欢乐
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
                      狼人杀
                    </span>
                    <span className="cl-game-badge">6–12 人</span>
                  </div>
                  <span className="cl-game-card-desc">
                    预女猎守 · 狼队密谋 · 同守同救 · 深度推理
                  </span>
                </button>
              </div>

              <div className="cl-game-cfg">
                <div className="cl-game-cfg-row">
                  <div className="cl-seg" role="group" aria-label="参与方式">
                    <button
                      type="button"
                      className={`cl-seg-btn${humanMode === 'spectator' ? ' is-active' : ''}`}
                      onClick={() => { setHumanMode('spectator'); setError('') }}
                    >
                      <Eye size={12} />
                      <span>上帝观战</span>
                    </button>
                    <button
                      type="button"
                      className={`cl-seg-btn${humanMode === 'player' ? ' is-active' : ''}`}
                      onClick={() => { setHumanMode('player'); setError('') }}
                    >
                      <UserCheck size={12} />
                      <span>亲自下场</span>
                    </button>
                  </div>

                  {!isWerewolf ? (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div className="cl-seg" role="group" aria-label="卧底人数">
                        <button
                          type="button"
                          className={`cl-seg-btn${undercoverCount === 1 ? ' is-active' : ''}`}
                          onClick={() => setUndercoverCount(1)}
                        >
                          1 卧底
                        </button>
                        <button
                          type="button"
                          className={`cl-seg-btn${undercoverCount === 2 ? ' is-active' : ''}`}
                          disabled={totalGamePlayers > 0 && totalGamePlayers < 5}
                          title="至少 5 位玩家才可启用双卧底"
                          onClick={() => setUndercoverCount(2)}
                        >
                          2 卧底
                        </button>
                      </div>
                      <label className="cl-game-check" title="至少 4 位玩家时可加入 1 名无词白板">
                        <input
                          type="checkbox"
                          checked={includeBlank}
                          disabled={totalGamePlayers > 0 && totalGamePlayers < 4}
                          onChange={(e) => setIncludeBlank(e.target.checked)}
                        />
                        <span>含白板</span>
                      </label>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <label className="cl-game-check" title="夜间狼人先在私密频道简短商量刀口与分工">
                        <input
                          type="checkbox"
                          checked={wolfDiscussion}
                          onChange={(e) => setWolfDiscussion(e.target.checked)}
                        />
                        <span>狼队密谋</span>
                      </label>
                      <label className="cl-game-check" title="默认遵循标准规则女巫全程不可自救">
                        <input
                          type="checkbox"
                          checked={allowWitchSelfSave}
                          onChange={(e) => setAllowWitchSelfSave(e.target.checked)}
                        />
                        <span>女巫可自救</span>
                      </label>
                    </div>
                  )}
                </div>

                {!isWerewolf ? (
                  <>
                    <div className="cl-game-cfg-row">
                      <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>词库主题</span>
                      <select
                        className="cl-game-select"
                        value={wordCategory}
                        onChange={(e) => { setWordCategory(e.target.value); setError('') }}
                        aria-label="词库主题"
                      >
                        {WORDBANK_CATEGORIES.map((c) => (
                          <option key={c.id} value={c.id}>{c.label}</option>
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
                          placeholder="平民词（多数人，如：奶茶）"
                        />
                        <input
                          type="text"
                          className="cl-title-input"
                          style={{ marginBottom: 0 }}
                          value={customUcWord}
                          onChange={(e) => setCustomUcWord(e.target.value)}
                          placeholder="卧底词（少数人，如：咖啡）"
                        />
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                    {WEREWOLF_BOARD_PREVIEW[totalGamePlayers]
                      ? <>当前板子：<strong style={{ color: 'var(--text-color)' }}>{WEREWOLF_BOARD_PREVIEW[totalGamePlayers]}</strong></>
                      : <>请凑齐 <strong style={{ color: 'var(--text-color)' }}>6–12 位</strong>玩家，自动匹配经典预女 / 预女猎 / 预女猎守板子。</>}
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
                ? (isWerewolf ? '房间名称（可选，如：午夜狼人杀局）' : '房间名称（可选，如：周五卧底欢乐局）')
                : '议题标题（可选，如：缓存层重构盲审 / 新版本交互评审）'
            }
          />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <h4 style={{
              fontSize: 10.5, fontWeight: 600, color: 'var(--text-muted)',
              letterSpacing: '0.04em', margin: 0,
            }}>
              {isGameTab
                ? (humanMode === 'player'
                    ? `选择 AI 对手（已选 ${selectedAgents.length} 位 + 你 = ${totalGamePlayers} 人，需 ${minTotalForGame}–${maxTotalForGame} 人）`
                    : `选择参赛 AI 玩家（已选 ${selectedAgents.length} 位，需 ${minAiForGame}–${maxAiForGame} 位）`)
                : `参与者与视角分工（已选 ${selectedAgents.length} 位，至少 2 位）`}
            </h4>
            {!isGameTab && selectedAgents.length >= 2 && (
              <div style={{ display: 'flex', gap: 5 }}>
                {activePlaybookDef.defaultAngles.length > 0 && (
                  <button
                    type="button"
                    className="cl-mini-btn"
                    onClick={() => syncDefaultRolesFor(selectedPlaybook, selectedAgents)}
                    title="按当前剧本重新分配各席位视角"
                  >
                    <RotateCcw size={10.5} />
                    <span>重配视角</span>
                  </button>
                )}
                <button
                  type="button"
                  className="cl-mini-btn"
                  onClick={() => {
                    setSavingSquad((prev) => !prev)
                    setSquadNameDraft(`${activePlaybookDef.shortLabel}班组`)
                  }}
                  title="把当前班底与视角保存为常用班组，下次一键开局"
                >
                  <Bookmark size={10.5} />
                  <span>存为班组</span>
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
                placeholder="输入班组名称，如：核心架构三人组"
                autoFocus
              />
              <button type="button" className="cl-mini-btn" onClick={handleSaveSquad}
                style={{ padding: '0 10px', color: 'var(--primary-color)', fontWeight: 600 }}>
                保存
              </button>
              <button type="button" className="cl-mini-btn" onClick={() => setSavingSquad(false)}>
                取消
              </button>
            </div>
          )}

          <div style={{ maxHeight: 225, overflowY: 'auto', marginBottom: 12, scrollbarWidth: 'thin' }}>
            {!isGameTab && anchorAgentName && Object.keys(anchorPeers).length > 0 && (
              <div style={{
                fontSize: 10.5, color: 'var(--text-muted)', marginBottom: 6, paddingLeft: 2,
              }}>
                已按「{anchorAgentName}」的合作记忆标注伙伴熟悉度与擅长领域
              </div>
            )}
            {(() => {
              const renderAgentRow = (agent: Agent) => {
                const isSelected = selectedAgents.includes(agent.id)
                const assigned = roleAssignments[agent.id]
                const peerInfo = !isGameTab && agent.id !== anchorAgentId ? anchorPeers[agent.id] : undefined
                const peerLabel = peerInfo
                  ? (peerInfo.co_sessions > 0
                    ? `${peerInfo.stage_label}·${peerInfo.co_sessions}次`
                    : peerInfo.stage_label)
                  : ''
                const peerStrength = peerInfo?.strengths?.[0] || ''
                const peerTooltip = peerInfo
                  ? [
                      `${anchorAgentName}对${agent.name}的印象：${peerInfo.stage_label}${peerInfo.co_sessions > 0 ? `（共事 ${peerInfo.co_sessions} 次）` : ''}`,
                      peerInfo.strengths?.length ? `擅长：${peerInfo.strengths.join('、')}` : '',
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
                          <span className="acp-inline-tag" title={`外部智能体 · ${acpBadge.name}`}>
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
                        placeholder="视角分工（可选）"
                        title={assigned?.instruction || '可自定义该角色在本场议事中的审查视角'}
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
                          <span>自有伙伴 ({personaAgents.length})</span>
                        </span>
                      </div>
                      {personaAgents.map(renderAgentRow)}
                    </>
                  )}

                  <div className="cl-agent-group-head" style={{ marginTop: personaAgents.length > 0 ? 4 : 0 }}>
                    <span className="cl-agent-group-head-left">
                      <Terminal size={11} />
                      <span>外部智能体 ({externalAgents.length})</span>
                    </span>
                    <button
                      type="button"
                      className="cl-agent-group-add-btn"
                      disabled={acpAddLoading}
                      onClick={() => { void handleOpenQuickAddExternal() }}
                      title="原地接入 Antigravity / Codex / Claude Code 等外部智能体并自动勾选"
                    >
                      {acpAddLoading ? <Loader2 size={10.5} className="spin" /> : <Plus size={10.5} />}
                      <span>接入外部智能体</span>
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
                      <span>接入本机 Antigravity / Codex 等外部智能体参与议事</span>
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
            }}>取消</button>
            <button onClick={() => { void handleCreate() }} disabled={creating} className="cl-submit-btn">
              {creating
                ? (isGameTab ? '发牌开局中...' : '创建中...')
                : (isGameTab ? (isWerewolf ? '开始「狼人杀」' : '开始「谁是卧底」') : `以「${activePlaybookDef.shortLabel}」开厅`)}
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
          className="cl-trigger-primary" title={triggerLabel}>
          <Plus size={14} strokeWidth={2} />
          <span>{triggerLabel}</span>
        </button>
      )
    }
    return (
      <button ref={btnRef} onClick={openModal}
        className="icon-btn" title={triggerLabel}>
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
                const defaults = buildDefaultRoleAssignments(selectedPlaybook, next)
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
