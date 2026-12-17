import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, FolderGit2, MessageSquarePlus, RotateCcw, Send, X } from 'lucide-react'
import type { Agent } from '../api/chat'
import type { CollabSourceHandoff } from '../stores/collabStreamStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { buildCouncilToChatTaskBrief } from './collabHandoff'

export interface CouncilHandoffPayload {
  targetAgentId: string
  targetMode: 'new_session' | 'source_session'
  sourceSessionId?: string
  taskTitle: string
  taskBrief: string
  workspacePath?: string | null
  autoSend: boolean
}

interface CouncilHandoffModalProps {
  open: boolean
  onClose: () => void
  agents: Agent[]
  councilTitle: string
  adoptedAgentId: string
  adoptedAgentName: string
  adoptedContent: string
  workspacePath: string | null
  sourceHandoff?: CollabSourceHandoff | null
  onConfirm: (payload: CouncilHandoffPayload) => Promise<void> | void
}

export default function CouncilHandoffModal({
  open,
  onClose,
  agents,
  councilTitle,
  adoptedAgentId,
  adoptedAgentName,
  adoptedContent,
  workspacePath,
  sourceHandoff,
  onConfirm,
}: CouncilHandoffModalProps) {
  const [targetAgentId, setTargetAgentId] = useState('')
  const [targetMode, setTargetMode] = useState<'new_session' | 'source_session'>('new_session')
  const [taskBrief, setTaskBrief] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const canReturnSource = Boolean(sourceHandoff?.sessionId)

  useEffect(() => {
    if (!open) return
    const defaultAid = agents.some((a) => a.id === adoptedAgentId)
      ? adoptedAgentId
      : (agents[0]?.id || adoptedAgentId)
    setTargetAgentId(defaultAid)
    setTargetMode('new_session')
    setTaskBrief(buildCouncilToChatTaskBrief({
      councilTitle,
      adoptedAgentName,
      adoptedContent,
    }))
    setError('')
  }, [open, agents, adoptedAgentId, adoptedAgentName, adoptedContent, councilTitle])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose, submitting])

  if (!open) return null

  const effectiveAgentId = targetMode === 'source_session' && sourceHandoff?.agentId
    ? sourceHandoff.agentId
    : targetAgentId

  const handleDispatch = async (autoSend: boolean) => {
    const cleanBrief = taskBrief.trim()
    if (!cleanBrief) {
      setError('执行任务书不能为空')
      return
    }
    if (!effectiveAgentId) {
      setError('请选择承接执行的角色')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onConfirm({
        targetAgentId: effectiveAgentId,
        targetMode,
        sourceSessionId: targetMode === 'source_session' ? sourceHandoff?.sessionId : undefined,
        taskTitle: `执行 · ${councilTitle.trim() || '议事厅方案'}`,
        taskBrief: cleanBrief,
        workspacePath,
        autoSend,
      })
      onClose()
    } catch (err: any) {
      setError(err?.message || '派发到单聊失败')
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className="council-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="采纳方案并派去单聊执行"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose()
      }}
    >
      <div className="council-modal-card council-modal-card--wide">
        <div className="council-modal-header">
          <div className="council-modal-header-left">
            <span className="council-modal-badge-icon">
              <ArrowUpRight size={15} strokeWidth={1.8} />
            </span>
            <div>
              <h3 className="council-modal-title">采纳方案并派去单聊执行</h3>
              <p className="council-modal-subtitle">
                将 {adoptedAgentName} 的方案打包为执行任务书，自动继承工作区并交给指定角色落地
              </p>
            </div>
          </div>
          <button
            type="button"
            className="council-modal-close"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="council-modal-body">
          {workspacePath && (
            <div className="council-modal-workspace-pill" title={workspacePath}>
              <FolderGit2 size={13} />
              <span>工作区将同步绑定：</span>
              <code>{workspacePath}</code>
            </div>
          )}

          {canReturnSource && (
            <div className="council-modal-field">
              <span className="council-modal-label">执行去向</span>
              <div className="council-radio-row">
                <button
                  type="button"
                  className={`council-radio-card${targetMode === 'new_session' ? ' is-active' : ''}`}
                  onClick={() => setTargetMode('new_session')}
                >
                  <MessageSquarePlus size={14} />
                  <div>
                    <div className="council-radio-title">新建独立单聊执行（推荐）</div>
                    <div className="council-radio-desc">干净上下文、自动继承工作区，专注落地本次决议</div>
                  </div>
                </button>
                <button
                  type="button"
                  className={`council-radio-card${targetMode === 'source_session' ? ' is-active' : ''}`}
                  onClick={() => setTargetMode('source_session')}
                >
                  <RotateCcw size={14} />
                  <div>
                    <div className="council-radio-title">回到来源单聊继续</div>
                    <div className="council-radio-desc">
                      {sourceHandoff?.sessionTitle || '原单聊会话'}
                    </div>
                  </div>
                </button>
              </div>
            </div>
          )}

          {targetMode === 'new_session' && (
            <div className="council-modal-field">
              <span className="council-modal-label">指定承接角色</span>
              <div className="council-agent-chip-grid">
                {agents.map((agent) => {
                  const active = targetAgentId === agent.id
                  const isAuthor = agent.id === adoptedAgentId
                  return (
                    <button
                      key={agent.id}
                      type="button"
                      className={`council-agent-chip${active ? ' is-selected' : ''}`}
                      onClick={() => setTargetAgentId(agent.id)}
                    >
                      <span className="council-agent-chip-avatar">
                        <AgentAvatar
                          name={agent.name}
                          src={getAvatarSrc(agent)}
                          avatar={getAvatarFallback(agent, '')}
                          fallbackAvatar={agent.name?.[0] || 'A'}
                          imageClassName="collab-avatar-img"
                          plainClassName="collab-avatar-fallback"
                        />
                      </span>
                      <span className="council-agent-chip-name">{agent.name}</span>
                      {isAuthor && <span className="council-agent-chip-tag">方案提出者</span>}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="council-modal-field">
            <label className="council-modal-label" htmlFor="council-handoff-brief">
              派单执行任务书（可微调）
            </label>
            <textarea
              id="council-handoff-brief"
              className="council-modal-textarea"
              rows={9}
              value={taskBrief}
              onChange={(e) => setTaskBrief(e.target.value)}
            />
          </div>

          {error && <div className="council-modal-error" role="alert">{error}</div>}
        </div>

        <div className="council-modal-footer">
          <button
            type="button"
            className="council-modal-btn is-secondary"
            onClick={onClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="button"
            className="council-modal-btn is-ghost"
            onClick={() => { void handleDispatch(false) }}
            disabled={submitting}
          >
            填入单聊草稿
          </button>
          <button
            type="button"
            className="council-modal-btn is-primary"
            onClick={() => { void handleDispatch(true) }}
            disabled={submitting}
          >
            <Send size={13} />
            <span>{submitting ? '正在派单…' : '立即派单开工'}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
