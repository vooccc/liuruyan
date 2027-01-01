import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { BookmarkPlus, Columns, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, SlidersHorizontal, Trash2, UserPlus, X } from 'lucide-react'
import type { Agent } from '../api/chat'
import { useI18n } from '../i18n'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'

interface CollabHeaderBarProps {
  embedded: boolean
  themeStyle: CSSProperties
  /** 场景类型短标签（如 自由 / 架构盲审 / 谁是卧底），以克制矿物色印章呈现 */
  sceneLabel: string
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
  /** 右侧共创画布开关状态与产出数量角标 */
  canvasOpen?: boolean
  canvasArtifactCount?: number
  onToggleCanvas?: () => void
}

export default function CollabHeaderBar({
  embedded,
  themeStyle,
  sceneLabel,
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
  canvasOpen = false,
  canvasArtifactCount = 0,
  onToggleCanvas,
}: CollabHeaderBarProps) {
  const { t } = useI18n()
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
            aria-label={sidebarOpen ? t('collab.header.collapseSidebar') : t('collab.header.expandSidebar')}
            title={sidebarOpen ? t('collab.header.collapseSidebar') : t('collab.header.expandSidebar')}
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
                title={t('collab.header.summonTitle')}
                aria-label={t('collab.header.summonAria')}
                aria-expanded={summonOpen}
              >
                <UserPlus size={12.5} strokeWidth={1.9} />
              </button>

              {summonOpen && (
                <div className="collab-header-summon-popover" role="menu" aria-label={t('collab.header.summonMenuAria')}>
                  <div className="collab-header-summon-head">
                    <span>{t('collab.header.summonHeading')}</span>
                    <span className="collab-header-summon-count">
                      {t('collab.header.summonAvailableCount', { count: summonCandidates.length })}
                    </span>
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
                          {hasActiveParallelWave && backfillWave
                            ? t('collab.header.summonJoinAndBackfill')
                            : t('collab.header.summonJoin')}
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
                      <span>{t('collab.header.summonBackfillCheck')}</span>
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
            title={hasRoleAssignments ? t('collab.header.rolesTitleActive') : t('collab.header.rolesTitleEmpty')}
            aria-label={t('collab.header.rolesAria')}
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
            title={canArchiveDecision ? t('collab.header.archiveTitleActive') : t('collab.header.archiveTitleEmpty')}
            aria-label={t('collab.header.archiveAria')}
          >
            <BookmarkPlus size={14} strokeWidth={1.85} />
          </button>
        )}

        {onToggleCanvas && (
          <>
            <span className="canvas-header-divider" aria-hidden="true" />
            <button
              type="button"
              className={`collab-header-tool-btn canvas-toggle-btn${canvasOpen ? ' is-active' : ''}`}
              onClick={onToggleCanvas}
              title={canvasOpen ? t('canvas.header.collapse') : t('canvas.header.expand')}
              aria-label={canvasOpen ? t('canvas.header.collapse') : t('canvas.header.expand')}
            >
              {canvasOpen ? (
                <PanelRightClose size={14.5} strokeWidth={1.85} />
              ) : (
                <PanelRightOpen size={14.5} strokeWidth={1.85} />
              )}
              {!canvasOpen && canvasArtifactCount > 0 && (
                <span className="canvas-toggle-badge">{canvasArtifactCount > 99 ? '99+' : canvasArtifactCount}</span>
              )}
            </button>
          </>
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
