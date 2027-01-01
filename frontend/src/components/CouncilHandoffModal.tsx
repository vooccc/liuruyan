import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ArrowUpRight, FileText, FolderGit2, MessageSquarePlus, RotateCcw, Send, X } from 'lucide-react'
import type { Agent } from '../api/chat'
import type { CollabHandoffBundle } from '../api/collabRuns'
import type { CollabSourceHandoff } from '../stores/collabStreamStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { buildCouncilToChatTaskBrief } from './collabHandoff'
import { useI18n } from '../i18n'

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
  autonomousBundle?: CollabHandoffBundle | null
  bundleLoading?: boolean
  bundleRunId?: string | null
  bundleError?: string | null
  onRetryBundle?: () => void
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
  autonomousBundle,
  bundleLoading = false,
  bundleRunId,
  bundleError,
  onRetryBundle,
  onConfirm,
}: CouncilHandoffModalProps) {
  const { locale, t } = useI18n()
  const [targetAgentId, setTargetAgentId] = useState('')
  const [targetMode, setTargetMode] = useState<'new_session' | 'source_session'>('new_session')
  const [taskBrief, setTaskBrief] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [bundleApplied, setBundleApplied] = useState(false)
  const [pendingBundleInsert, setPendingBundleInsert] = useState(false)
  const [confirmedWithoutReport, setConfirmedWithoutReport] = useState(false)
  const userEditedRef = useRef(false)
  const wasOpenRef = useRef(false)
  const sawLoadingRef = useRef(false)
  const initialDraftRef = useRef('')

  const canReturnSource = Boolean(sourceHandoff?.sessionId)

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false
      userEditedRef.current = false
      sawLoadingRef.current = false
      initialDraftRef.current = ''
      setBundleApplied(false)
      setPendingBundleInsert(false)
      setConfirmedWithoutReport(false)
      return
    }
    const isFreshOpen = !wasOpenRef.current
    wasOpenRef.current = true
    if (isFreshOpen) {
      userEditedRef.current = false
      sawLoadingRef.current = Boolean(bundleLoading)
      initialDraftRef.current = ''
      setBundleApplied(false)
      setPendingBundleInsert(false)
      setConfirmedWithoutReport(false)
      const defaultAid = agents.some((a) => a.id === adoptedAgentId)
        ? adoptedAgentId
        : (agents[0]?.id || adoptedAgentId)
      setTargetAgentId(defaultAid)
      setTargetMode('new_session')
      setError('')
    } else if (bundleLoading) {
      sawLoadingRef.current = true
      setConfirmedWithoutReport(false)
    }

    if (!userEditedRef.current) {
      const nextBrief = buildCouncilToChatTaskBrief({
        councilTitle,
        adoptedAgentName,
        adoptedContent,
        autonomousBundle,
        locale,
      })
      setTaskBrief(nextBrief)
      if (!autonomousBundle) {
        initialDraftRef.current = nextBrief
      } else {
        setBundleApplied(true)
        setPendingBundleInsert(false)
      }
    } else if (autonomousBundle && !bundleApplied) {
      const hasPrimary = Boolean(autonomousBundle.primary_artifact?.content?.trim())
      const isPartial = Boolean(
        autonomousBundle.completion_kind === 'partial' ||
          (autonomousBundle.incomplete_required_tasks?.length ?? 0) > 0,
      )
      if (hasPrimary || isPartial) {
        setPendingBundleInsert(true)
      } else {
        setBundleApplied(true)
        setPendingBundleInsert(false)
      }
    }
  }, [
    open,
    agents,
    adoptedAgentId,
    adoptedAgentName,
    adoptedContent,
    autonomousBundle,
    bundleLoading,
    bundleApplied,
    councilTitle,
    locale,
  ])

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

  const isAutonomousSession = Boolean(
    bundleLoading || autonomousBundle || bundleRunId || bundleError || sawLoadingRef.current,
  )
  const isBundleFailed = Boolean(
    !bundleLoading &&
      !autonomousBundle &&
      (bundleRunId || bundleError || sawLoadingRef.current),
  )
  const primaryArt = autonomousBundle?.primary_artifact ?? null
  const hasPrimaryBody = Boolean(primaryArt?.content?.trim())
  const submitBlockedByBundle = Boolean(
    bundleLoading ||
      (isBundleFailed && !confirmedWithoutReport) ||
      (pendingBundleInsert && !confirmedWithoutReport),
  )

  const handleInsertPrimaryReport = () => {
    if (!autonomousBundle) return
    setTaskBrief((prev) => {
      const initial = initialDraftRef.current
      const manualExtra =
        initial && prev.startsWith(initial)
          ? prev.slice(initial.length).trim()
          : prev.trim()
      return buildCouncilToChatTaskBrief({
        councilTitle,
        adoptedAgentName,
        adoptedContent,
        autonomousBundle,
        extraNote: manualExtra || undefined,
        locale,
      })
    })
    setPendingBundleInsert(false)
    setBundleApplied(true)
    setConfirmedWithoutReport(false)
  }

  const handleDispatch = async (autoSend: boolean) => {
    if (submitBlockedByBundle) return
    const cleanBrief = taskBrief.trim()
    if (!cleanBrief) {
      setError(t('collab.handoffModal.errEmptyBrief'))
      return
    }
    if (!effectiveAgentId) {
      setError(t('collab.handoffModal.errNoAgent'))
      return
    }
    setSubmitting(true)
    setError('')
    try {
      await onConfirm({
        targetAgentId: effectiveAgentId,
        targetMode,
        sourceSessionId: targetMode === 'source_session' ? sourceHandoff?.sessionId : undefined,
        taskTitle: t('collab.handoffModal.taskTitle', {
          title: councilTitle.trim() || t('collab.handoffModal.defaultPlanTitle'),
        }),
        taskBrief: cleanBrief,
        workspacePath,
        autoSend,
      })
      onClose()
    } catch (err: any) {
      setError(err?.message || t('collab.handoffModal.errDispatch'))
    } finally {
      setSubmitting(false)
    }
  }

  const resolvedRunId = autonomousBundle?.run_id || bundleRunId || ''
  const bundleStatusNeedsWarn = Boolean(
    isBundleFailed ||
      pendingBundleInsert ||
      (bundleApplied && primaryArt?.truncated),
  )
  let bundleStatusText = ''
  if (bundleLoading) {
    bundleStatusText = t('collab.handoffModal.loadingBundle')
  } else if (isBundleFailed) {
    bundleStatusText = confirmedWithoutReport
      ? t('collab.handoffModal.bundleFallbackConfirmed', { runId: resolvedRunId })
      : bundleError
        ? t('collab.handoffModal.bundleFailedWithDetail', {
            runId: resolvedRunId,
            detail: bundleError,
          })
        : t('collab.handoffModal.bundleFailed', { runId: resolvedRunId })
  } else if (pendingBundleInsert && primaryArt) {
    bundleStatusText = confirmedWithoutReport
      ? t('collab.handoffModal.bundleManualConfirmed', {
          name: primaryArt.name,
          version: primaryArt.version,
        })
      : t('collab.handoffModal.bundleManualPending', {
          name: primaryArt.name,
          version: primaryArt.version,
        })
  } else if (pendingBundleInsert) {
    bundleStatusText = confirmedWithoutReport
      ? t('collab.handoffModal.bundleManualPartialConfirmed')
      : t('collab.handoffModal.bundleManualPartialPending')
  } else if (autonomousBundle && primaryArt && hasPrimaryBody) {
    bundleStatusText = primaryArt.truncated
      ? t('collab.handoffModal.bundleTruncated', {
          name: primaryArt.name,
          version: primaryArt.version,
          runId: resolvedRunId,
        })
      : t('collab.handoffModal.bundleLoaded', {
          name: primaryArt.name,
          version: primaryArt.version,
          runId: resolvedRunId,
        })
  } else if (autonomousBundle) {
    bundleStatusText = t('collab.handoffModal.bundleSummaryOnly', { runId: resolvedRunId })
  }

  return createPortal(
    <div
      className="council-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t('collab.handoffModal.dialogAria')}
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
              <h3 className="council-modal-title">{t('collab.handoffModal.title')}</h3>
              <p className="council-modal-subtitle">
                {t('collab.handoffModal.subtitle', { name: adoptedAgentName })}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="council-modal-close"
            onClick={onClose}
            disabled={submitting}
            aria-label={t('collab.ui.closeLabel')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="council-modal-body">
          {workspacePath && (
            <div className="council-modal-workspace-pill" title={workspacePath}>
              <FolderGit2 size={13} />
              <span>{t('collab.handoffModal.workspaceLabel')}</span>
              <code>{workspacePath}</code>
            </div>
          )}

          {isAutonomousSession && bundleStatusText && (
            <div
              className={`council-modal-workspace-pill council-modal-bundle-pill${bundleStatusNeedsWarn ? ' is-warn' : ''}`}
              data-testid="council-handoff-bundle-status"
            >
              <span className="council-modal-bundle-text">
                {bundleStatusNeedsWarn ? <AlertTriangle size={13} /> : <FileText size={13} />}
                <span>{bundleStatusText}</span>
              </span>
              {pendingBundleInsert && !confirmedWithoutReport && (
                <span className="council-modal-bundle-actions">
                  <button
                    type="button"
                    className="council-modal-bundle-btn"
                    data-testid="council-handoff-insert-report"
                    onClick={handleInsertPrimaryReport}
                  >
                    {hasPrimaryBody
                      ? t('collab.handoffModal.insertReportBtn')
                      : t('collab.handoffModal.insertBundleDetailsBtn')}
                  </button>
                  <button
                    type="button"
                    className="council-modal-bundle-btn"
                    data-testid="council-handoff-keep-manual"
                    onClick={() => setConfirmedWithoutReport(true)}
                  >
                    {t('collab.handoffModal.keepManualBtn')}
                  </button>
                </span>
              )}
              {isBundleFailed && !confirmedWithoutReport && (
                <span className="council-modal-bundle-actions">
                  {onRetryBundle && (
                    <button
                      type="button"
                      className="council-modal-bundle-btn"
                      data-testid="council-handoff-retry-bundle"
                      onClick={onRetryBundle}
                    >
                      {t('collab.handoffModal.retryBundleBtn')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="council-modal-bundle-btn"
                    data-testid="council-handoff-use-summary"
                    onClick={() => setConfirmedWithoutReport(true)}
                  >
                    {t('collab.handoffModal.useSummaryOnlyBtn')}
                  </button>
                </span>
              )}
            </div>
          )}

          {canReturnSource && (
            <div className="council-modal-field">
              <span className="council-modal-label">{t('collab.handoffModal.targetModeLabel')}</span>
              <div className="council-radio-row">
                <button
                  type="button"
                  className={`council-radio-card${targetMode === 'new_session' ? ' is-active' : ''}`}
                  onClick={() => setTargetMode('new_session')}
                >
                  <MessageSquarePlus size={14} />
                  <div>
                    <div className="council-radio-title">{t('collab.handoffModal.newSessionTitle')}</div>
                    <div className="council-radio-desc">{t('collab.handoffModal.newSessionDesc')}</div>
                  </div>
                </button>
                <button
                  type="button"
                  className={`council-radio-card${targetMode === 'source_session' ? ' is-active' : ''}`}
                  onClick={() => setTargetMode('source_session')}
                >
                  <RotateCcw size={14} />
                  <div>
                    <div className="council-radio-title">{t('collab.handoffModal.sourceSessionTitle')}</div>
                    <div className="council-radio-desc">
                      {sourceHandoff?.sessionTitle || t('collab.handoffModal.sourceSessionFallback')}
                    </div>
                  </div>
                </button>
              </div>
            </div>
          )}

          {targetMode === 'new_session' && (
            <div className="council-modal-field">
              <span className="council-modal-label">{t('collab.handoffModal.selectAgentLabel')}</span>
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
                      {isAuthor && <span className="council-agent-chip-tag">{t('collab.handoffModal.proposerTag')}</span>}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="council-modal-field">
            <label className="council-modal-label" htmlFor="council-handoff-brief">
              {t('collab.handoffModal.briefLabel')}
            </label>
            <textarea
              id="council-handoff-brief"
              className="council-modal-textarea"
              rows={10}
              value={taskBrief}
              onChange={(e) => {
                userEditedRef.current = true
                setTaskBrief(e.target.value)
              }}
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
            {t('collab.launcher.cancel')}
          </button>
          <button
            type="button"
            className="council-modal-btn is-ghost"
            onClick={() => { void handleDispatch(false) }}
            disabled={submitting || submitBlockedByBundle}
          >
            {t('collab.handoffModal.fillDraftBtn')}
          </button>
          <button
            type="button"
            className="council-modal-btn is-primary"
            onClick={() => { void handleDispatch(true) }}
            disabled={submitting || submitBlockedByBundle}
          >
            <Send size={13} />
            <span>{submitting ? t('collab.handoffModal.dispatchingBtn') : t('collab.handoffModal.dispatchNowBtn')}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
