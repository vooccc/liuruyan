import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, BookmarkPlus, BookText, Check, Copy, FileText, FolderGit2, Lock, X } from 'lucide-react'
import type { CollabHandoffBundle } from '../api/collabRuns'
import { saveCouncilNote, type CouncilNoteSaveResponse } from '../api/lry'
import type { CollabBubble } from './CollabMessageItem'
import { buildCouncilDecisionNoteDraft } from './collabHandoff'
import { useI18n } from '../i18n'

interface CouncilArchiveModalProps {
  open: boolean
  onClose: () => void
  councilTitle: string
  participantNames: string[]
  sessionId?: string
  workspacePath: string | null
  bubbles: CollabBubble[]
  focusedBubble?: CollabBubble | null
  autonomousBundle?: CollabHandoffBundle | null
  bundleLoading?: boolean
  bundleRunId?: string | null
  bundleError?: string | null
  onRetryBundle?: () => void
  onSaved?: (res: CouncilNoteSaveResponse) => void
}

export default function CouncilArchiveModal({
  open,
  onClose,
  councilTitle,
  participantNames,
  sessionId,
  workspacePath,
  bubbles,
  focusedBubble,
  autonomousBundle,
  bundleLoading = false,
  bundleRunId,
  bundleError,
  onRetryBundle,
  onSaved,
}: CouncilArchiveModalProps) {
  const { locale, t } = useI18n()
  const [topic, setTopic] = useState('')
  const [target, setTarget] = useState<'memory' | 'notes'>('memory')
  const [isPrivate, setIsPrivate] = useState(false)
  const [content, setContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [bundleApplied, setBundleApplied] = useState(false)
  const [pendingBundleInsert, setPendingBundleInsert] = useState(false)
  const [confirmedWithoutReport, setConfirmedWithoutReport] = useState(false)
  const userEditedRef = useRef(false)
  const wasOpenRef = useRef(false)
  const sawLoadingRef = useRef(false)
  const initialDraftRef = useRef('')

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
      setTopic(councilTitle.trim() || t('collab.handoff.defaultCouncilTitle'))
      setTarget('memory')
      setIsPrivate(false)
      setCopied(false)
      setError('')
    } else if (bundleLoading) {
      sawLoadingRef.current = true
      setConfirmedWithoutReport(false)
    }

    if (!userEditedRef.current) {
      const nextDraft = buildCouncilDecisionNoteDraft({
        councilTitle,
        participantNames,
        bubbles,
        focusedBubble,
        autonomousBundle,
        locale,
      })
      setContent(nextDraft)
      if (!autonomousBundle) {
        initialDraftRef.current = nextDraft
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
    councilTitle,
    participantNames,
    bubbles,
    focusedBubble,
    autonomousBundle,
    bundleLoading,
    bundleApplied,
    locale,
    t,
  ])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !saving) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose, saving])

  if (!open) return null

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
  const saveBlockedByBundle = Boolean(
    bundleLoading ||
      (isBundleFailed && !confirmedWithoutReport) ||
      (pendingBundleInsert && !confirmedWithoutReport),
  )

  const handleInsertPrimaryReport = () => {
    if (!autonomousBundle) return
    setContent((prev) => {
      const initial = initialDraftRef.current
      const manualExtra =
        initial && prev.startsWith(initial)
          ? prev.slice(initial.length).trim()
          : prev.trim()
      return buildCouncilDecisionNoteDraft({
        councilTitle,
        participantNames,
        bubbles,
        focusedBubble,
        autonomousBundle,
        extraNote: manualExtra || undefined,
        locale,
      })
    })
    setPendingBundleInsert(false)
    setBundleApplied(true)
    setConfirmedWithoutReport(false)
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setError(t('collab.archive.errCopy'))
    }
  }

  const handleSave = async () => {
    if (saveBlockedByBundle) return
    const cleanContent = content.trim()
    if (!cleanContent) {
      setError(t('collab.archive.errEmpty'))
      return
    }
    setSaving(true)
    setError('')
    try {
      const res = await saveCouncilNote({
        topic: topic.trim() || councilTitle.trim() || 'council-decision',
        content: cleanContent,
        target,
        workspace_path: workspacePath,
        session_id: sessionId || null,
        participants: participantNames,
        private: target === 'memory' ? isPrivate : false,
      })
      onSaved?.(res)
      onClose()
    } catch (err: any) {
      setError(err?.message || t('collab.archive.errSave'))
    } finally {
      setSaving(false)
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
    bundleStatusText = t('collab.archive.loadingBundle')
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
      : t('collab.archive.bundleLoaded', {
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
      aria-label={t('collab.archive.dialogAria')}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose()
      }}
    >
      <div className="council-modal-card council-modal-card--wide">
        <div className="council-modal-header">
          <div className="council-modal-header-left">
            <span className="council-modal-badge-icon">
              <BookmarkPlus size={15} strokeWidth={1.7} />
            </span>
            <div>
              <h3 className="council-modal-title">{t('collab.archive.title')}</h3>
              <p className="council-modal-subtitle">
                {t('collab.archive.subtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            className="council-modal-close"
            onClick={onClose}
            disabled={saving}
            aria-label={t('collab.ui.closeLabel')}
          >
            <X size={15} />
          </button>
        </div>

        <div className="council-modal-body">
          {workspacePath && (
            <div className="council-modal-workspace-pill" title={workspacePath}>
              <FolderGit2 size={13} />
              <span>{t('collab.archive.workspaceLabel')}</span>
              <code>{workspacePath}</code>
            </div>
          )}

          {isAutonomousSession && bundleStatusText && (
            <div
              className={`council-modal-workspace-pill council-modal-bundle-pill${bundleStatusNeedsWarn ? ' is-warn' : ''}`}
              data-testid="council-archive-bundle-status"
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
                    data-testid="council-archive-insert-report"
                    onClick={handleInsertPrimaryReport}
                  >
                    {hasPrimaryBody
                      ? t('collab.handoffModal.insertReportBtn')
                      : t('collab.handoffModal.insertBundleDetailsBtn')}
                  </button>
                  <button
                    type="button"
                    className="council-modal-bundle-btn"
                    data-testid="council-archive-keep-manual"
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
                      data-testid="council-archive-retry-bundle"
                      onClick={onRetryBundle}
                    >
                      {t('collab.handoffModal.retryBundleBtn')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="council-modal-bundle-btn"
                    data-testid="council-archive-use-summary"
                    onClick={() => setConfirmedWithoutReport(true)}
                  >
                    {t('collab.handoffModal.useSummaryOnlyBtn')}
                  </button>
                </span>
              )}
            </div>
          )}

          <div className="council-modal-field">
            <label className="council-modal-label" htmlFor="council-archive-topic">
              {t('collab.archive.topicLabel')}
            </label>
            <input
              id="council-archive-topic"
              type="text"
              className="council-modal-input"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder={t('collab.archive.topicPlaceholder')}
            />
          </div>

          <div className="council-modal-field">
            <span className="council-modal-label">{t('collab.archive.targetLabel')}</span>
            <div className="council-radio-row">
              <button
                type="button"
                className={`council-radio-card${target === 'memory' ? ' is-active' : ''}`}
                onClick={() => setTarget('memory')}
              >
                <FileText size={14} />
                <div>
                  <div className="council-radio-title">{t('collab.archive.targetMemoryTitle')}</div>
                  <div className="council-radio-desc">{t('collab.archive.targetMemoryDesc')}</div>
                </div>
              </button>
              <button
                type="button"
                className={`council-radio-card${target === 'notes' ? ' is-active' : ''}`}
                onClick={() => setTarget('notes')}
              >
                <BookText size={14} />
                <div>
                  <div className="council-radio-title">{t('collab.archive.targetNotesTitle')}</div>
                  <div className="council-radio-desc">{t('collab.archive.targetNotesDesc')}</div>
                </div>
              </button>
            </div>
          </div>

          {target === 'memory' && (
            <div className="council-modal-toggles">
              <label className="council-toggle-pill">
                <input
                  type="checkbox"
                  checked={isPrivate}
                  onChange={(e) => setIsPrivate(e.target.checked)}
                />
                <Lock size={12} />
                <span>{t('collab.archive.privateToggle')}</span>
              </label>
            </div>
          )}

          <div className="council-modal-field">
            <label className="council-modal-label" htmlFor="council-archive-content">
              {t('collab.archive.contentLabel')}
            </label>
            <textarea
              id="council-archive-content"
              className="council-modal-textarea is-mono"
              rows={10}
              value={content}
              onChange={(e) => {
                userEditedRef.current = true
                setContent(e.target.value)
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
            disabled={saving}
          >
            {t('collab.launcher.cancel')}
          </button>
          <button
            type="button"
            className="council-modal-btn is-ghost"
            onClick={() => { void handleCopy() }}
            disabled={saving}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? t('collab.archive.copiedBtn') : t('collab.archive.copyBtn')}</span>
          </button>
          <button
            type="button"
            className="council-modal-btn is-primary"
            onClick={() => { void handleSave() }}
            disabled={saving || saveBlockedByBundle}
          >
            <BookmarkPlus size={13} />
            <span>{saving ? t('collab.archive.savingBtn') : t('collab.archive.saveBtn')}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
