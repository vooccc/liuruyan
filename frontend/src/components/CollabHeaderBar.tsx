import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { BookmarkPlus, Columns, PanelLeftClose, PanelLeftOpen, SlidersHorizontal, Trash2, UserPlus, X } from 'lucide-react'
import type { Agent } from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { COLLAB_PHASE_STEPS } from './collabUiText'

interface CollabHeaderBarProps {
  embedded: boolean
  themeStyle: CSSProperties
  /** 场景类型短标签（如 自由 / 协力 / 邂逅），以克制矿物色印章呈现，取代卡通 Emoji */
  sceneLabel: string
  currentPhaseLabel: string
  /** 当前阶段在 COLLAB_PHASE_STEPS 里的 index；-1 或 undefined 表示非场景模式，不显示阶段轨 */
  phaseIndex?: number
  /** quick 模式下传 undefined。非 undefined 时启用阶段轨 UI */
  title: string
  subtitle: string
  activeParticipants: string[]
  agents: Agent[]
  /** 会中随时拉人进场：可召唤角色列表与回调 */
  canSummonParticipant?: boolean
  summoningAgentId?: string | null
  hasActiveParallelWave?: boolean
  onSummonParticipant?: (agentId: string, backfillWave: boolean) => void
  /** 一键沉淀当前议事厅决议到 .lry/ */
  canArchiveDecision?: boolean
  onOpenArchive?: () => void
  /** 会中查看/调整各角色差异化分工视角 */
  canEditRoles?: boolean
  hasRoleAssignments?: boolean
  onOpenRoles?: () => void
  canDismissSession: boolean
  dismissTitle: string
  closeTitle: string
  onDismiss: () => void
  onClose: () => void
  /**
   * Sidebar 切换控件（仅 embedded 模式渲染 hamburger）。
   *
   * 议事厅模式下 App.tsx 的 .main-header 整个不渲染（CollabHeaderBar 自带头），
   * 单聊那个 .sidebar-toggle-btn 也跟着没了。这里补上同款按钮，让议事厅
   * 收 sidebar 后能从 header 重新展开，跟单聊体验对齐。
   */
  sidebarOpen?: boolean
  onToggleSidebar?: () => void
}

export default function CollabHeaderBar({
  embedded,
  themeStyle,
  sceneLabel,
  currentPhaseLabel,
  phaseIndex,
  title,
  subtitle,
  activeParticipants,
  agents,
  canSummonParticipant = false,
  summoningAgentId = null,
  hasActiveParallelWave = false,
  onSummonParticipant,
  canArchiveDecision = false,
  onOpenArchive,
  canEditRoles = false,
  hasRoleAssignments = false,
  onOpenRoles,
  canDismissSession,
  dismissTitle,
  closeTitle,
  onDismiss,
  onClose,
  sidebarOpen,
  onToggleSidebar,
}: CollabHeaderBarProps) {
  const showPhaseTrack = typeof phaseIndex === 'number' && phaseIndex >= 0
  const showSidebarToggle = embedded && typeof onToggleSidebar === 'function'
  // embedded 议事厅主视图里，左侧 RoundtableList 卡片已自带「重命名 + 删除（带二次确认）」，
  // 右上角头像旁不再重复放无遮挡的删除垃圾桶，避免冗余与误点；仅独立弹窗模式保留。
  const showDismissButton = canDismissSession && !embedded
  const showHeaderActions = showDismissButton || !embedded

  const [summonOpen, setSummonOpen] = useState(false)
  const [backfillWave, setBackfillWave] = useState(true)
  const summonWrapRef = useRef<HTMLDivElement>(null)

  const summonCandidates = agents.filter((a) => !activeParticipants.includes(a.id))
  const showSummonButton = Boolean(canSummonParticipant && onSummonParticipant && summonCandidates.length > 0)

  useEffect(() => {
    if (!summonOpen) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (!summonWrapRef.current?.contains(event.target as Node)) {
        setSummonOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSummonOpen(false)
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [summonOpen])

  return (
    <div className="collab-header-roof" style={themeStyle}>
      {/* 左：侧栏开关 + 单行轻薄标题组（与单聊 .main-header 同高同基准） */}
      <div className="collab-header-brand">
        {showSidebarToggle && (
          <button
            type="button"
            className="sidebar-toggle-btn collab-sidebar-toggle"
            onClick={onToggleSidebar}
            aria-label={sidebarOpen ? '收起侧边栏' : '展开侧边栏'}
            title={sidebarOpen ? '收起侧边栏' : '展开侧边栏'}
          >
            {sidebarOpen ? <PanelLeftClose size={17} strokeWidth={1.8} /> : <PanelLeftOpen size={17} strokeWidth={1.8} />}
          </button>
        )}
        <div className="collab-header-inline-meta">
          <div className="collab-header-title" title={title}>{title}</div>
          {sceneLabel && (
            <span className="collab-header-scene-seal">{sceneLabel}</span>
          )}
          {subtitle && (
            <span className="collab-header-meta" title={subtitle}>{subtitle}</span>
          )}
        </div>
      </div>

      {/* 中：沉静细线阶段刻度（仅叙事场景模式显示；去悬浮药丸与脉冲荧光） */}
      {showPhaseTrack && (
        <div
          className="collab-phase-track"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={COLLAB_PHASE_STEPS.length}
          aria-valuenow={(phaseIndex as number) + 1}
          aria-label={`当前阶段：${currentPhaseLabel}`}
        >
          {COLLAB_PHASE_STEPS.map((step, idx) => {
            const state = idx < (phaseIndex as number)
              ? 'past'
              : idx === phaseIndex
              ? 'current'
              : 'future'
            return (
              <span key={step.key} className={`collab-phase-step is-${state}`}>
                {idx > 0 && <span className={`collab-phase-line is-${state}`} aria-hidden="true" />}
                <span className={`collab-phase-dot is-${state}`} aria-hidden="true" />
                <span className="collab-phase-step-label">{step.label}</span>
              </span>
            )
          })}
        </div>
      )}

      {/* 右：参与者头像堆 + 会中加人 + 决议归档 + 操作按钮 */}
      <div className="collab-header-right">
        <div className="collab-inline-participants">
          {activeParticipants.map((agentId) => {
            const agent = agents.find((item) => item.id === agentId)
            return (
              <span key={agentId} className="collab-participant-chip" title={agent?.name || agentId}>
                <AgentAvatar
                  name={agent?.name}
                  src={getAvatarSrc(agent)}
                  avatar={getAvatarFallback(agent, '')}
                  fallbackAvatar="AI"
                  imageClassName="collab-participant-avatar-img"
                  plainClassName="collab-participant-avatar-fallback"
                />
              </span>
            )
          })}

          {showSummonButton && (
            <div className="collab-header-summon-wrap" ref={summonWrapRef}>
              <button
                type="button"
                className={`collab-participant-add-btn${summonOpen ? ' is-open' : ''}`}
                disabled={Boolean(summoningAgentId)}
                onClick={() => setSummonOpen((prev) => !prev)}
                title="会中拉专家进场（支持为新角色补跑当前并行盲答泳道）"
                aria-label="拉人进场"
                aria-expanded={summonOpen}
              >
                <UserPlus size={12.5} strokeWidth={1.9} />
              </button>

              {summonOpen && (
                <div className="collab-header-summon-popover" role="menu" aria-label="邀请角色加入当前议事厅">
                  <div className="collab-header-summon-head">
                    <span>邀请专家入席</span>
                    <span className="collab-header-summon-count">{summonCandidates.length} 位可选</span>
                  </div>
                  <div className="collab-header-summon-list">
                    {summonCandidates.map((cand) => (
                      <button
                        key={cand.id}
                        type="button"
                        role="menuitem"
                        className="collab-header-summon-item"
                        disabled={Boolean(summoningAgentId)}
                        onClick={() => {
                          setSummonOpen(false)
                          onSummonParticipant?.(cand.id, hasActiveParallelWave && backfillWave)
                        }}
                      >
                        <span className="collab-header-summon-avatar">
                          <AgentAvatar
                            name={cand.name}
                            src={getAvatarSrc(cand)}
                            avatar={getAvatarFallback(cand, '')}
                            fallbackAvatar={cand.name?.[0] || 'A'}
                            imageClassName="collab-avatar-img"
                            plainClassName="collab-avatar-fallback"
                          />
                        </span>
                        <span className="collab-header-summon-name">{cand.name}</span>
                        <span className="collab-header-summon-action">
                          {hasActiveParallelWave && backfillWave ? '入席并补泳道' : '邀请入席'}
                        </span>
                      </button>
                    ))}
                  </div>
                  {hasActiveParallelWave && (
                    <label className="collab-header-summon-backfill">
                      <input
                        type="checkbox"
                        checked={backfillWave}
                        onChange={(e) => setBackfillWave(e.target.checked)}
                      />
                      <Columns size={11.5} />
                      <span>入席后立即为 TA 补跑当前盲答泳道</span>
                    </label>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {onOpenRoles && (
          <button
            type="button"
            className={`collab-header-tool-btn${hasRoleAssignments ? ' is-active' : ''}`}
            disabled={!canEditRoles}
            onClick={onOpenRoles}
            title={hasRoleAssignments ? '已配置角色差异化视角分工（点击查看或调整）' : '为本场角色分配差异化审查视角'}
            aria-label="调整角色分工"
          >
            <SlidersHorizontal size={13.5} strokeWidth={1.85} />
          </button>
        )}

        {onOpenArchive && (
          <button
            type="button"
            className="collab-header-tool-btn"
            disabled={!canArchiveDecision}
            onClick={onOpenArchive}
            title={canArchiveDecision ? '沉淀决议纪要到项目 .lry/' : '开始讨论后可将决议沉淀到 .lry/'}
            aria-label="沉淀决议纪要"
          >
            <BookmarkPlus size={14} strokeWidth={1.85} />
          </button>
        )}

        {showHeaderActions && (
          <div className="collab-header-actions">
            {showDismissButton && (
              <button
                type="button"
                className="collab-icon-btn is-danger"
                onClick={onDismiss}
                title={dismissTitle}
                aria-label={dismissTitle}
              >
                <Trash2 size={15} />
              </button>
            )}
            {!embedded && (
              <button
                type="button"
                className="collab-icon-btn"
                onClick={onClose}
                title={closeTitle}
                aria-label={closeTitle}
              >
                <X size={16} />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
