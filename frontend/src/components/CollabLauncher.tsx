import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  Bookmark,
  BookmarkCheck,
  Compass,
  Cpu,
  Flame,
  HeartHandshake,
  Lightbulb,
  MessageCircle,
  Plus,
  RotateCcw,
  ShieldCheck,
  Swords,
  Trash2,
  Users,
  UsersRound,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  Agent,
  createScene,
  SceneInfo,
  type CollabRoleAssignment,
} from '../api/chat'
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
 * CollabLauncher —— 协作发起器
 *
 * 升级为「生产力剧本 + 常用班组预设 + 差异化视角分工」与「剧情场景」双轨入口：
 * - 默认打开生产力剧本（架构盲审团 / 红蓝对抗 / 多模型擂台 / 方案脑暴 / 自由协作），
 *   自动为选中角色分配差异化审查视角并允许就地微调或存为常用班组；
 * - 切至「剧情场景」可继续使用原有 5 种叙事弧线场景（邂逅/对峙/协力/群聚/危机）。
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

/** 叙事剧情场景配置（保留原有 5 种弧线场景，亮暗双主题沉稳矿物专色） */
const NARRATIVE_SCENE_CONFIG: Record<string, { color: string; Icon: LucideIcon; label: string; desc: string }> = {
  cooperation: { color: 'var(--scene-cooperation)', Icon: HeartHandshake, label: '协力', desc: '明确分工 → 遇到障碍 → 协作突破' },
  conflict:    { color: 'var(--scene-conflict)',    Icon: Swords,         label: '对峙', desc: '立场碰撞 → 张力升高 → 决裂或和解' },
  encounter:   { color: 'var(--scene-encounter)',   Icon: Compass,        label: '邂逅', desc: '偶然相遇 → 关系微变 → 各自离开' },
  gathering:   { color: 'var(--scene-gathering)',   Icon: Users,          label: '群聚', desc: '众人齐聚 → 化学反应 → 意外收获' },
  crisis:      { color: 'var(--scene-crisis)',      Icon: Flame,          label: '危机', desc: '危机降临 → 考验关系 → 转机或崩裂' },
}

export function CollabLauncher({
  agents,
  triggerVariant = 'icon',
  triggerLabel = '发起协作',
  onCreated,
}: CollabLauncherProps) {
  const [showPanel, setShowPanel] = useState(false)
  const [launcherTab, setLauncherTab] = useState<'playbook' | 'narrative'>('playbook')
  const [selectedPlaybook, setSelectedPlaybook] = useState<CollabPlaybookId>('arch_review')
  const [selectedNarrativeType, setSelectedNarrativeType] = useState<string>('cooperation')
  const [customTitle, setCustomTitle] = useState('')
  const [selectedAgents, setSelectedAgents] = useState<string[]>([])
  const [roleAssignments, setRoleAssignments] = useState<Record<string, CollabRoleAssignment>>({})
  const [squadPresets, setSquadPresets] = useState<CollabSquadPreset[]>([])
  const [savingSquad, setSavingSquad] = useState(false)
  const [squadNameDraft, setSquadNameDraft] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const btnRef = useRef<HTMLButtonElement>(null)

  // ESC 关闭；modal 打开时锁体滚动
  useEffect(() => {
    if (!showPanel) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !creating) closeModal()
    }
    window.addEventListener('keydown', handler)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', handler)
      document.body.style.overflow = prevOverflow
    }
  }, [showPanel, creating])

  const closeModal = () => {
    setShowPanel(false)
    setSavingSquad(false)
    setSquadNameDraft('')
    setError('')
  }

  const openModal = () => {
    setLauncherTab('playbook')
    setSelectedPlaybook('arch_review')
    setSelectedNarrativeType('cooperation')
    setCustomTitle('')
    setSelectedAgents([])
    setRoleAssignments({})
    setSquadPresets(loadCollabSquadPresets())
    setSavingSquad(false)
    setSquadNameDraft('')
    setError('')
    setShowPanel(true)
  }

  const activePlaybookDef = getCollabPlaybook(selectedPlaybook)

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
    if (selectedAgents.length < 2) {
      setError('至少选 2 个参与者')
      return
    }
    setCreating(true)
    setError('')
    try {
      const cleanTitle = customTitle.trim() || undefined
      const isPlaybook = launcherTab === 'playbook'
      const sceneType = isPlaybook ? 'free' : selectedNarrativeType

      const cleanedRoles: Record<string, CollabRoleAssignment> = {}
      if (isPlaybook) {
        for (const aid of selectedAgents) {
          const spec = roleAssignments[aid]
          if (spec && (spec.role.trim() || spec.instruction.trim())) {
            cleanedRoles[aid] = {
              role: spec.role.trim(),
              instruction: spec.instruction.trim(),
            }
          }
        }
      }

      const result = await createScene({
        scene_type: sceneType,
        participants: selectedAgents,
        title: cleanTitle,
        trigger: cleanTitle || (isPlaybook && selectedPlaybook !== 'free' ? `${activePlaybookDef.label}专项讨论` : undefined),
        playbook_id: isPlaybook && selectedPlaybook !== 'free' ? activePlaybookDef.id : null,
        playbook_label: isPlaybook && selectedPlaybook !== 'free' ? activePlaybookDef.label : null,
        playbook_instruction: isPlaybook && activePlaybookDef.instruction ? activePlaybookDef.instruction : null,
        role_assignments: isPlaybook && Object.keys(cleanedRoles).length > 0 ? cleanedRoles : null,
        force: true,
      })

      if (isPlaybook) {
        const targetKey = result.session_id || `scene::${result.scene.id}`
        const store = useCollabStreamStore.getState()
        store.ensureBucket(targetKey)
        store.setCollabMode(targetKey, activePlaybookDef.defaultMode)
        store.setCleanBlind(targetKey, activePlaybookDef.defaultCleanBlind)
        store.setBlindReadOnlyGuard(targetKey, activePlaybookDef.defaultReadOnlyGuard)
      }

      closeModal()
      onCreated?.(result.scene, result.session_id, cleanTitle || result.scene.title)
    } catch (e: any) {
      setError(e.message || '创建失败')
    } finally {
      setCreating(false)
    }
  }

  /* ====== Modal CSS ====== */
  const portalCSS = `
@keyframes clOverlayIn {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes clModalIn {
  from { opacity: 0; transform: translateY(8px) scale(0.97); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
.cl-overlay {
  position: fixed; inset: 0; z-index: 9999;
  display: flex; align-items: center; justify-content: center;
  background: rgba(15, 23, 42, 0.34);
  backdrop-filter: blur(2px);
  animation: clOverlayIn 0.16s ease-out;
}
.cl-panel { width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 56px);
  border-radius:16px; overflow:hidden; display:flex; flex-direction:column;
  background:var(--bg-card); border:1px solid var(--border-color);
  box-shadow:0 24px 72px rgba(15,23,42,0.28);
  animation: clModalIn 0.18s ease-out;
}
.cl-header { padding:14px 18px;
  background:color-mix(in srgb, var(--primary-color) 4%, var(--bg-card));
  border-bottom:1px solid var(--border-light);
}
.cl-tabs { display:inline-flex; padding:2px; border-radius:8px; background:var(--bg-secondary); border:1px solid var(--border-light); gap:2px; }
.cl-tab { border:none; background:transparent; color:var(--text-muted); font-family:inherit; font-size:11.5px; font-weight:500;
  padding:4px 10px; border-radius:6px; cursor:pointer; transition:all 140ms ease; }
.cl-tab.is-active { background:var(--bg-card); color:var(--text-color); font-weight:600; box-shadow:0 1px 2px rgba(15,23,42,0.06); }
.cl-squads-bar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:12px; }
.cl-squad-chip { display:inline-flex; align-items:center; gap:5px; padding:4px 8px; border-radius:8px;
  border:1px solid color-mix(in srgb, var(--primary-color) 28%, var(--border-light));
  background:color-mix(in srgb, var(--primary-color) 6%, var(--bg-secondary));
  color:var(--text-color); font-size:11.5px; font-family:inherit; cursor:pointer; transition:background 140ms ease; }
.cl-squad-chip:hover { background:color-mix(in srgb, var(--primary-color) 12%, var(--bg-secondary)); }
.cl-squad-meta { font-size:10px; color:var(--text-muted); }
.cl-squad-del { display:inline-flex; align-items:center; justify-content:center; width:16px; height:16px; border:none; background:transparent;
  color:var(--text-muted); border-radius:4px; cursor:pointer; padding:0; }
.cl-squad-del:hover { color:var(--accent-red); background:color-mix(in srgb, var(--accent-red) 10%, transparent); }
.cl-type-grid{ display:grid; grid-template-columns:repeat(5,1fr); gap:6px; margin-bottom:10px; }
.cl-type-card{ display:flex; flex-direction:column; align-items:center; justify-content:center; gap:5px;
  padding:10px 4px; border-radius:10px; transition:background 160ms ease, border-color 160ms ease; cursor:pointer;
  border:1px solid transparent; background:var(--bg-secondary); font-family:inherit;
}
.cl-type-card:hover{ background:var(--bg-tertiary); }
.cl-title-input { width:100%; box-sizing:border-box; padding:7px 11px; border-radius:9px; border:1px solid var(--border-color);
  background:var(--input-bg, var(--bg-primary)); color:var(--text-color); font-family:inherit; font-size:12.5px; outline:none; margin-bottom:12px; }
.cl-title-input:focus { border-color:color-mix(in srgb, var(--primary-color) 60%, var(--border-color)); }
.cl-agent-row { display:flex; align-items:center; gap:8px; padding:6px 9px; border-radius:10px;
  border:1px solid transparent; transition:background 150ms ease, border-color 150ms ease; margin-bottom:3px; }
.cl-agent-row:hover { background:var(--bg-secondary); }
.cl-agent-row.selected { background:color-mix(in srgb,var(--primary-color) 8%,transparent);
  border-color:color-mix(in srgb,var(--primary-color) 28%,transparent); }
.cl-agent-toggle { display:flex; align-items:center; gap:8px; flex:1; min-width:0; border:none; background:transparent;
  color:var(--text-secondary); font-family:inherit; font-size:12.5px; text-align:left; cursor:pointer; padding:0; }
.cl-agent-row.selected .cl-agent-toggle { color:var(--text-color); font-weight:500; }
.cl-role-input { width:142px; flex-shrink:0; padding:4px 8px; border-radius:7px;
  border:1px solid color-mix(in srgb, var(--primary-color) 26%, var(--border-light));
  background:var(--bg-card); color:var(--text-color); font-family:inherit; font-size:11px; outline:none; }
.cl-role-input:focus { border-color:var(--primary-color); }
.cl-close-btn{
  display:inline-flex; align-items:center; justify-content:center;
  width:28px; height:28px; border-radius:8px; border:none;
  background:transparent; color:var(--text-muted); cursor:pointer;
  transition:background 140ms ease, color 140ms ease;
}
.cl-close-btn:hover{ background:var(--bg-tertiary); color:var(--text-color); }
.cl-submit-btn{
  flex:1; padding:9px 0; border-radius:10px;
  font-size:12.5px; font-weight:600; color:#fff; border:none;
  background:var(--primary-color); cursor:pointer; font-family:inherit;
  letter-spacing:0.03em; transition:background 150ms ease, opacity 150ms ease;
}
.cl-submit-btn:hover:not(:disabled){ background:var(--primary-hover); }
.cl-submit-btn:disabled{ background:var(--text-muted); opacity:0.5; cursor:not-allowed; }
.cl-agent-avatar{ flex:none; width:25px; height:25px; border-radius:6px; overflow:hidden;
  display:inline-flex; align-items:center; justify-content:center;
  background:var(--bg-tertiary); border:1px solid var(--border-light);
  font-size:11.5px; color:var(--text-secondary); font-weight:500;
}
.cl-agent-avatar-img{ display:inline-flex; width:100%; height:100%; }
.cl-agent-avatar-img-el{ width:100%; height:100%; object-fit:cover; display:block; }
.cl-agent-avatar-text{ font-size:11.5px; }
.cl-mini-btn { display:inline-flex; align-items:center; gap:4px; padding:3px 7px; border-radius:6px;
  border:1px solid var(--border-light); background:var(--bg-secondary); color:var(--text-secondary);
  font-size:11px; font-family:inherit; cursor:pointer; }
.cl-mini-btn:hover { color:var(--text-color); border-color:color-mix(in srgb, var(--primary-color) 35%, var(--border-light)); }
`

  /* ====== Trigger CSS（独立挂载，不依赖 modal 打开）====== */
  const triggerCSS = `
.cl-trigger-primary{
  box-sizing: border-box;
  display: inline-flex; align-items: center; justify-content: center; gap: 8px;
  height: 33px; padding: 0 12px;
  line-height: 1;
  font-family: inherit; font-size: 12.5px; font-weight: 500;
  letter-spacing: 0.06em;
  color: var(--text-color);
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 9px;
  cursor: pointer;
  transition: background 180ms ease, border-color 180ms ease, color 180ms ease;
}
.cl-trigger-primary svg{
  display: block;
  color: var(--primary-color);
  opacity: 0.82;
  transition: opacity 180ms ease;
}
.cl-trigger-primary:hover{
  background: color-mix(in srgb, var(--primary-color) 5%, var(--bg-card));
  border-color: color-mix(in srgb, var(--primary-color) 42%, var(--border-color));
}
.cl-trigger-primary:hover svg{ opacity: 1; }
.cl-trigger-primary:active{ background: var(--bg-tertiary); }
.cl-trigger-primary:focus-visible{
  outline: 1px solid color-mix(in srgb, var(--primary-color) 55%, transparent);
  outline-offset: 2px;
}
`

  /* 渲染 Modal 内容 */
  const renderPortalContent = () => (
    <div
      id="collab-launcher-portal"
      className="cl-overlay"
      onMouseDown={(e) => { if (e.target === e.currentTarget && !creating) closeModal() }}
      role="dialog"
      aria-modal="true"
      aria-label="发起协作"
    >
      <style>{portalCSS}</style>

      <div className="cl-panel">
        {/* 头部 */}
        <div className="cl-header">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{
                width: 30, height: 30, borderRadius: 9,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: 'color-mix(in srgb, var(--primary-color) 11%, var(--bg-secondary))',
                border: '1px solid color-mix(in srgb, var(--primary-color) 20%, transparent)',
              }}>
                <UsersRound size={15} strokeWidth={1.7} style={{ color: 'var(--primary-color)' }} />
              </div>
              <div>
                <h3 style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-color)', lineHeight: 1.2, margin: 0 }}>
                  发起一场议事
                </h3>
                <p style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2, marginBottom: 0 }}>
                  选剧本与班底，角色自动按分工视角独立查证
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
                  onClick={() => setLauncherTab('playbook')}
                >
                  生产力剧本
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={launcherTab === 'narrative'}
                  className={`cl-tab${launcherTab === 'narrative' ? ' is-active' : ''}`}
                  onClick={() => setLauncherTab('narrative')}
                >
                  剧情场景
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
          {launcherTab === 'playbook' && squadPresets.length > 0 && (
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

          {launcherTab === 'playbook' ? (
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
              <div className="cl-type-grid">
                {Object.entries(NARRATIVE_SCENE_CONFIG).map(([type, cfg]) => {
                  const active = selectedNarrativeType === type
                  const Icon = cfg.Icon
                  return (
                    <button
                      key={type}
                      type="button"
                      className="cl-type-card"
                      onClick={() => setSelectedNarrativeType(type)}
                      style={active ? {
                        background: `color-mix(in srgb, ${cfg.color} 10%, transparent)`,
                        borderColor: `color-mix(in srgb, ${cfg.color} 35%, transparent)`,
                      } : {}}
                    >
                      <Icon size={15.5} strokeWidth={1.65}
                        style={{ color: active ? cfg.color : 'var(--text-muted)', transition: 'color 160ms ease' }} />
                      <span style={{
                        fontSize: 10.5, fontWeight: active ? 600 : 500,
                        color: active ? cfg.color : 'var(--text-muted)',
                      }}>{cfg.label}</span>
                    </button>
                  )
                })}
              </div>

              <div style={{
                marginBottom: 12, padding: '8px 11px', borderRadius: 8, textAlign: 'center',
                background: `color-mix(in srgb, ${NARRATIVE_SCENE_CONFIG[selectedNarrativeType].color} 6%, transparent)`,
                fontSize: 11.5, color: 'var(--text-secondary)',
              }}>
                {NARRATIVE_SCENE_CONFIG[selectedNarrativeType].desc}
              </div>
            </>
          )}

          <input
            type="text"
            className="cl-title-input"
            value={customTitle}
            onChange={(e) => setCustomTitle(e.target.value)}
            placeholder="议题标题（可选，如：缓存层重构盲审 / 新版本交互评审）"
          />

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <h4 style={{
              fontSize: 10.5, fontWeight: 600, color: 'var(--text-muted)',
              letterSpacing: '0.04em', margin: 0,
            }}>
              参与者与视角分工（已选 {selectedAgents.length} 位，至少 2 位）
            </h4>
            {launcherTab === 'playbook' && selectedAgents.length >= 2 && (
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

          {savingSquad && (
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

          <div style={{ maxHeight: 215, overflowY: 'auto', marginBottom: 12, scrollbarWidth: 'thin' }}>
            {agents.map((agent) => {
              const isSelected = selectedAgents.includes(agent.id)
              const assigned = roleAssignments[agent.id]
              return (
                <div key={agent.id} className={`cl-agent-row${isSelected ? ' selected' : ''}`}>
                  <button
                    type="button"
                    className="cl-agent-toggle"
                    onClick={() => handleToggleAgent(agent.id)}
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
                      {agent.runtime?.type === 'acp' && (
                        <span className="acp-inline-tag" title={`ACP 原生引擎：${agent.runtime.engine}`}>ACP</span>
                      )}
                    </span>
                  </button>
                  {isSelected && launcherTab === 'playbook' && (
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
            })}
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
              {creating ? '创建中...' : (launcherTab === 'playbook' ? `以「${activePlaybookDef.shortLabel}」开厅` : '开始协作')}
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
      <style>{triggerCSS}</style>
      {renderTrigger()}
      {showPanel && createPortal(renderPortalContent(), document.body)}
    </>
  )
}
