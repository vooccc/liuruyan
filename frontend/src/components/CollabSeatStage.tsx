import { CheckCircle2, Clock, Loader2, PauseCircle, Sparkles, Wrench } from 'lucide-react'
import type { Agent } from '../api/chat'
import type { CollabRunMember } from '../api/collabRuns'
import type { MemberLiveState } from '../stores/collabAutonomousStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarSrc } from './avatarUtils'
import { useI18n } from '../i18n'

interface CollabSeatStageProps {
  members: CollabRunMember[]
  agents: Agent[]
  selectedMemberId: string | null
  inspectorShowingMember: boolean
  runPhase: string
  memberLive: Record<string, MemberLiveState>
  onSelectMember: (agentId: string) => void
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(0)}K`
  return String(n)
}

export default function CollabSeatStage({
  members,
  agents,
  selectedMemberId,
  inspectorShowingMember,
  runPhase,
  memberLive,
  onSelectMember,
}: CollabSeatStageProps) {
  const { t } = useI18n()
  const listSep = t('collab.ui.listSep')
  const agentById = new Map<string, Agent>()
  for (const a of agents) agentById.set(a.id, a)

  const runIsActive = runPhase === 'running'

  return (
    <div className="mc-seat-stage">
      <div className="mc-seat-grid" role="list" aria-label={t('collab.seat.listAria')}>
        {members.map((m) => {
          const agent = agentById.get(m.agent_id)
          const avatarSrc = getAvatarSrc(agent)
          const live = runIsActive && m.status === 'running' ? memberLive[m.agent_id] : undefined
          const activeTool =
            live?.activeTool || (runIsActive && m.status === 'running' ? m.active_tool : null)
          const isSelected = inspectorShowingMember && selectedMemberId === m.agent_id
          const isRunning = runIsActive && m.status === 'running'
          const cachePct = Math.round((m.usage.cache_hit_rate || 0) * 100)
          const toolCount = m.tool_calls_count || 0

          // Strictly fixed 1-line status slot (zero vertical layout shift)
          let slotKind: 'tool' | 'stream' | 'wait' | 'error' | 'idle' = 'idle'
          let slotText = m.latest_action || m.note || t('collab.seat.standby')
          if (m.last_error) {
            slotKind = 'error'
            slotText = t('collab.seat.errorPrefix', { error: m.last_error })
          } else if (isRunning && activeTool) {
            slotKind = 'tool'
            const argsTxt =
              'argsPreview' in activeTool ? activeTool.argsPreview : activeTool.args_preview
            slotText = argsTxt ? `${activeTool.name} · ${argsTxt}` : t('collab.seat.callingTool', { name: activeTool.name })
          } else if (isRunning && live?.statusLine) {
            slotKind = 'stream'
            slotText = live.statusLine
          } else if (isRunning) {
            slotKind = 'stream'
            slotText = t('collab.seat.analyzing')
          } else if (m.status === 'waiting_peer' && m.wait) {
            slotKind = 'wait'
            slotText = t('collab.seat.waitingPeer', { labels: m.wait.pending_labels.join(listSep) })
          } else if (m.status === 'waiting_user') {
            slotKind = 'wait'
            slotText = t('collab.seat.waitingUser')
          } else if (m.status === 'paused') {
            slotKind = 'idle'
            slotText = m.latest_action || t('collab.seat.paused')
          }

          const tooltip = [
            `${m.name}${m.is_lead ? t('collab.seat.leadParen') : ''}`,
            m.model ? t('collab.seat.tooltipModel', { model: m.model }) : '',
            t('collab.seat.tooltipStats', { wakes: m.usage.wakes, tools: toolCount }),
            m.usage.budget_tokens > 0
              ? t('collab.seat.tooltipBudget', { tokens: formatCompactTokens(m.usage.budget_tokens), pct: cachePct })
              : '',
          ]
            .filter(Boolean)
            .join('\n')

          return (
            <button
              key={m.agent_id}
              type="button"
              role="listitem"
              data-testid={`mc-seat-${m.agent_id}`}
              className={`mc-seat-card is-status-${m.status}${isSelected ? ' is-selected' : ''}`}
              onClick={() => onSelectMember(m.agent_id)}
              title={tooltip}
            >
              <div className="mc-seat-head">
                <div className={`mc-avatar-ring is-${isRunning ? 'running' : m.status}`}>
                  <AgentAvatar
                    name={m.name}
                    src={avatarSrc}
                    wrapperClassName="mc-avatar-wrap"
                    imageClassName="mc-avatar-img"
                    plainClassName="mc-avatar-plain"
                  />
                  <span className={`mc-avatar-dot is-${isRunning ? 'running' : m.status}`} />
                </div>

                <div className="mc-seat-identity">
                  <div className="mc-seat-name-row">
                    <span className="mc-seat-name">{m.name}</span>
                    {m.is_lead && <span className="mc-badge is-lead">{t('collab.seat.leadBadge')}</span>}
                    <span className={`mc-status-label is-${isRunning ? 'running' : m.status}`}>
                      {isRunning ? t('collab.seat.runningStatus') : m.status_label}
                    </span>
                  </div>
                </div>

                {toolCount > 0 && (
                  <span className="mc-tool-badge" title={t('collab.seat.toolCountTitle', { count: toolCount })}>
                    <Wrench size={10} /> {toolCount}
                  </span>
                )}
              </div>

              <div className={`mc-seat-slot is-${slotKind}`}>
                <span className="mc-seat-slot-icon" aria-hidden="true">
                  {slotKind === 'tool' && <Loader2 size={11} className="mc-spin" />}
                  {slotKind === 'stream' && <Sparkles size={11} />}
                  {slotKind === 'wait' && <Clock size={11} />}
                  {slotKind === 'idle' &&
                    (m.status === 'paused' ? (
                      <PauseCircle size={11} />
                    ) : (
                      <CheckCircle2 size={11} />
                    ))}
                </span>
                <span className="mc-seat-slot-text">{slotText}</span>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}
