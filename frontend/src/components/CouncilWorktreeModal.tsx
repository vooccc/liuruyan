import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  CheckCircle2,
  Copy,
  FileCode2,
  GitBranch,
  GitMerge,
  Loader2,
  Play,
  RefreshCw,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react'
import type { Agent, LaneWorktreeInfo, WaveWorktreesManifest } from '../api/chat'
import { updateSceneWorktreeStatus } from '../api/chat'
import {
  inspectWorktreeDiff,
  mergeWorktreeToMain,
  removeGitWorktree,
  runWorktreeVerification,
  type WorktreeDiffResult,
  type WorktreeVerifyResult,
} from '../api/git'
import { useI18n } from '../i18n'

export interface CouncilWorktreeModalProps {
  open: boolean
  onClose: () => void
  groupId: string
  wave: WaveWorktreesManifest | null
  initialAgentId?: string | null
  agents: Agent[]
  sceneId?: string
  onWorktreeStatusChanged?: (
    groupId: string,
    agentId: string,
    status: 'active' | 'merged' | 'removed',
  ) => void
  onMergedSuccess?: (summary: string) => void
}

function classifyDiffLine(line: string): string {
  if (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('new file ')) {
    return 'is-meta'
  }
  if (line.startsWith('@@')) return 'is-hunk'
  if (line.startsWith('+++') || line.startsWith('---')) return 'is-file'
  if (line.startsWith('+')) return 'is-add'
  if (line.startsWith('-')) return 'is-del'
  return ''
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

export default function CouncilWorktreeModal({
  open,
  onClose,
  groupId,
  wave,
  initialAgentId,
  agents,
  sceneId,
  onWorktreeStatusChanged,
  onMergedSuccess,
}: CouncilWorktreeModalProps) {
  const { t } = useI18n()
  const verifyPresets = useMemo(() => [
    { label: 'pytest', cmd: 'pytest -q' },
    { label: 'npm test', cmd: 'npm test' },
    { label: t('collab.worktree.presetTsc'), cmd: 'npx tsc --noEmit' },
    { label: 'git status', cmd: 'git status -s' },
  ], [t])
  const laneEntries = useMemo(() => {
    if (!wave?.lanes) return [] as Array<{ agentId: string; agentName: string; info: LaneWorktreeInfo }>
    return Object.entries(wave.lanes).map(([agentId, info]) => ({
      agentId,
      agentName: agents.find((a) => a.id === agentId)?.name || agentId,
      info,
    }))
  }, [agents, wave])

  const [selectedAgentId, setSelectedAgentId] = useState<string>('')
  const [diffsByAgent, setDiffsByAgent] = useState<Record<string, WorktreeDiffResult>>({})
  const [loadingDiffs, setLoadingDiffs] = useState(false)
  const [verifyCmd, setVerifyCmd] = useState('pytest -q')
  const [verifyingAgents, setVerifyingAgents] = useState<Record<string, boolean>>({})
  const [verifyResults, setVerifyResults] = useState<Record<string, WorktreeVerifyResult>>({})
  const [mergeStrategy, setMergeStrategy] = useState<'squash' | 'merge'>('squash')
  const [cleanupAfterMerge, setCleanupAfterMerge] = useState(true)
  const [merging, setMerging] = useState(false)
  const [cleaningKey, setCleaningKey] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [copiedDiff, setCopiedDiff] = useState(false)

  useEffect(() => {
    if (!open) return
    setFeedback(null)
  }, [groupId, open])

  useEffect(() => {
    if (!open) return
    if (initialAgentId && wave?.lanes?.[initialAgentId]) {
      setSelectedAgentId(initialAgentId)
    } else if (laneEntries.length > 0) {
      setSelectedAgentId((prev) => (prev && wave?.lanes?.[prev] ? prev : laneEntries[0].agentId))
    }
  }, [initialAgentId, laneEntries, open, wave])

  const loadAllDiffs = useCallback(async () => {
    if (!wave?.repo_root || laneEntries.length === 0) return
    setLoadingDiffs(true)
    try {
      const results = await Promise.all(
        laneEntries.map(async ({ agentId, info }) => {
          if (info.status === 'removed') {
            return [
              agentId,
              {
                exists: false,
                worktree_path: info.worktree_path,
                branch: info.branch,
                commit_count: 0,
                commits: [],
                dirty_count: 0,
                changed_files: [],
                files_changed: 0,
                insertions: 0,
                deletions: 0,
                diff_text: '',
                diff_truncated: false,
                has_changes: false,
                error: t('collab.worktree.errRemoved'),
              } as WorktreeDiffResult,
            ] as const
          }
          try {
            const diff = await inspectWorktreeDiff(
              info.repo_root || wave.repo_root,
              info.worktree_path,
              info.base_commit || wave.base_commit,
            )
            return [agentId, diff] as const
          } catch (err: any) {
            return [
              agentId,
              {
                exists: false,
                worktree_path: info.worktree_path,
                branch: info.branch,
                commit_count: 0,
                commits: [],
                dirty_count: 0,
                changed_files: [],
                files_changed: 0,
                insertions: 0,
                deletions: 0,
                diff_text: '',
                diff_truncated: false,
                has_changes: false,
                error: String(err?.message || err || t('collab.worktree.errReadDiff')),
              } as WorktreeDiffResult,
            ] as const
          }
        }),
      )
      setDiffsByAgent(Object.fromEntries(results))
    } finally {
      setLoadingDiffs(false)
    }
  }, [laneEntries, t, wave])

  useEffect(() => {
    if (!open) return
    void loadAllDiffs()
  }, [open, loadAllDiffs])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, open])

  const selectedEntry = laneEntries.find((item) => item.agentId === selectedAgentId) || laneEntries[0] || null
  const selectedDiff = selectedEntry ? diffsByAgent[selectedEntry.agentId] : undefined
  const selectedVerify = selectedEntry ? verifyResults[selectedEntry.agentId] : undefined
  const anyVerifying = Object.values(verifyingAgents).some(Boolean)

  const handleRunVerify = useCallback(async (targetAgentIds: string[]) => {
    const cleanCmd = verifyCmd.trim()
    if (!cleanCmd || !wave?.repo_root || targetAgentIds.length === 0) return
    setFeedback(null)
    const activeTargets = targetAgentIds.filter((aid) => {
      const info = wave.lanes?.[aid]
      return Boolean(info && info.status !== 'removed')
    })
    if (activeTargets.length === 0) {
      setFeedback({ kind: 'err', text: t('collab.worktree.errNoActiveLane') })
      return
    }
    setVerifyingAgents((prev) => {
      const next = { ...prev }
      for (const aid of activeTargets) next[aid] = true
      return next
    })
    try {
      await Promise.all(
        activeTargets.map(async (aid) => {
          const info = wave.lanes[aid]
          try {
            const res = await runWorktreeVerification(
              info.repo_root || wave.repo_root,
              info.worktree_path,
              cleanCmd,
            )
            setVerifyResults((prev) => ({ ...prev, [aid]: res }))
          } catch (err: any) {
            setVerifyResults((prev) => ({
              ...prev,
              [aid]: {
                ok: false,
                returncode: -1,
                timed_out: false,
                duration_ms: 0,
                command: cleanCmd,
                worktree_path: info.worktree_path,
                branch: info.branch,
                stdout: '',
                stderr: String(err?.message || err || t('collab.worktree.errExecFailed')),
              },
            }))
          } finally {
            setVerifyingAgents((prev) => ({ ...prev, [aid]: false }))
          }
        }),
      )
    } catch {
      // individual errors already stored per lane
    }
  }, [t, verifyCmd, wave])

  const handleMergeSelected = useCallback(async () => {
    if (!selectedEntry || !wave?.repo_root || merging) return
    setMerging(true)
    setFeedback(null)
    try {
      const res = await mergeWorktreeToMain(
        selectedEntry.info.repo_root || wave.repo_root,
        selectedEntry.info.worktree_path,
        {
          strategy: mergeStrategy,
          commitMessage: `council(${selectedEntry.agentName}): adopt sandbox ${selectedEntry.info.branch}`,
          cleanup: cleanupAfterMerge,
        },
      )
      if (res.no_changes) {
        setFeedback({ kind: 'err', text: res.message || t('collab.worktree.errNoChanges') })
        return
      }
      const nextStatus: 'merged' | 'removed' = res.cleaned_up ? 'removed' : 'merged'
      if (sceneId) {
        await updateSceneWorktreeStatus(sceneId, groupId, selectedEntry.agentId, nextStatus).catch(() => {})
      }
      onWorktreeStatusChanged?.(groupId, selectedEntry.agentId, nextStatus)

      const cleaned = res.cleaned_up ? t('collab.worktree.cleanedSuffix') : ''
      const summary = res.strategy === 'squash'
        ? t('collab.worktree.squashSummary', {
            name: selectedEntry.agentName,
            count: (res.staged_files || []).length,
            cleaned,
          })
        : t('collab.worktree.mergeSummary', {
            name: selectedEntry.agentName,
            commit: res.commit_hash || 'HEAD',
            cleaned,
          })
      setFeedback({ kind: 'ok', text: summary })
      onMergedSuccess?.(summary)
      void loadAllDiffs()
    } catch (err: any) {
      setFeedback({ kind: 'err', text: String(err?.message || err || t('collab.worktree.errMergeFailed')) })
    } finally {
      setMerging(false)
    }
  }, [
    cleanupAfterMerge,
    groupId,
    loadAllDiffs,
    mergeStrategy,
    merging,
    onMergedSuccess,
    onWorktreeStatusChanged,
    sceneId,
    selectedEntry,
    t,
    wave,
  ])

  const handleRemoveLanes = useCallback(async (targetIds: string[]) => {
    if (!wave?.repo_root || targetIds.length === 0 || cleaningKey) return
    const key = targetIds.length === 1 ? targetIds[0] : '__all__'
    setCleaningKey(key)
    setFeedback(null)
    const errors: string[] = []
    let removedCount = 0
    try {
      for (const aid of targetIds) {
        const info = wave.lanes?.[aid]
        if (!info || info.status === 'removed') continue
        try {
          await removeGitWorktree(info.repo_root || wave.repo_root, info.worktree_path, true, true)
          removedCount += 1
          if (sceneId) {
            await updateSceneWorktreeStatus(sceneId, groupId, aid, 'removed').catch(() => {})
          }
          onWorktreeStatusChanged?.(groupId, aid, 'removed')
        } catch (err: any) {
          errors.push(`${aid}: ${String(err?.message || err || t('collab.worktree.errCleanFailed'))}`)
        }
      }
      if (errors.length > 0) {
        setFeedback({ kind: 'err', text: t('collab.worktree.errCleanPartial', { errors: errors.join(t('collab.auto.staleArtifactSep')) }) })
      } else if (removedCount > 0) {
        setFeedback({ kind: 'ok', text: t('collab.worktree.cleanedCount', { count: removedCount }) })
      }
      void loadAllDiffs()
    } finally {
      setCleaningKey(null)
    }
  }, [cleaningKey, groupId, loadAllDiffs, onWorktreeStatusChanged, sceneId, t, wave])

  const handleCopyDiff = useCallback(() => {
    const text = selectedDiff?.diff_text || ''
    if (!text) return
    navigator.clipboard?.writeText(text).catch(() => {})
    setCopiedDiff(true)
    setTimeout(() => setCopiedDiff(false), 1600)
  }, [selectedDiff?.diff_text])

  if (!open || !wave) return null

  const activeLaneIds = laneEntries
    .filter((entry) => entry.info.status !== 'removed')
    .map((entry) => entry.agentId)

  const diffLines = (selectedDiff?.diff_text || '').split('\n')

  return createPortal(
    <div
      className="council-modal-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="council-modal-card council-worktree-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label={t('collab.worktree.dialogAria')}
      >
        <div className="council-modal-header">
          <div className="council-modal-title-group">
            <span className="council-modal-title-icon">
              <GitBranch size={15} />
            </span>
            <div>
              <h3 className="council-modal-title">{t('collab.worktree.title')}</h3>
              <p className="council-modal-subtitle">
                {t('collab.worktree.baseBranch')} <code>{wave.base_branch || 'HEAD'}</code>
                {wave.base_commit ? ` (${wave.base_commit.slice(0, 7)})` : ''}
                {' · '}
                {t('collab.worktree.isolatedCount', { count: laneEntries.length })}
              </p>
            </div>
          </div>
          <div className="council-wt-header-actions">
            <button
              type="button"
              className="council-modal-btn is-ghost is-compact"
              onClick={() => void loadAllDiffs()}
              disabled={loadingDiffs}
              title={t('collab.worktree.refreshDiffTitle')}
            >
              <RefreshCw size={12.5} className={loadingDiffs ? 'animate-spin' : ''} />
              <span>{t('collab.worktree.refreshDiff')}</span>
            </button>
            {activeLaneIds.length > 0 && (
              <button
                type="button"
                className="council-modal-btn is-ghost is-compact is-danger-text"
                onClick={() => void handleRemoveLanes(activeLaneIds)}
                disabled={Boolean(cleaningKey) || merging}
                title={t('collab.worktree.cleanAllTitle')}
              >
                <Trash2 size={12.5} />
                <span>{cleaningKey === '__all__' ? t('collab.worktree.cleaning') : t('collab.worktree.cleanAll')}</span>
              </button>
            )}
            <button type="button" className="council-modal-close" onClick={onClose} aria-label={t('collab.ui.closeLabel')}>
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="council-modal-body council-wt-body">
          {/* 1. 各泳道横评概览卡片条 */}
          <div className="council-wt-lanes-strip" role="tablist" aria-label={t('collab.worktree.tabsAria')}>
            {laneEntries.map(({ agentId, agentName, info }) => {
              const diff = diffsByAgent[agentId]
              const ver = verifyResults[agentId]
              const isVerifying = Boolean(verifyingAgents[agentId])
              const isSelected = selectedEntry?.agentId === agentId
              const statusLabel = info.status === 'merged'
                ? t('collab.worktree.statusMerged')
                : info.status === 'removed'
                  ? t('collab.worktree.statusRemoved')
                  : t('collab.worktree.statusActive')
              return (
                <button
                  key={agentId}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`council-wt-lane-tab${isSelected ? ' is-active' : ''}${info.status === 'removed' ? ' is-removed' : ''}`}
                  onClick={() => setSelectedAgentId(agentId)}
                >
                  <div className="council-wt-lane-tab-top">
                    <span className="council-wt-lane-name">{agentName}</span>
                    <span className={`council-wt-status-pill is-${info.status || 'active'}`}>
                      {statusLabel}
                    </span>
                  </div>
                  <div className="council-wt-lane-branch" title={info.branch}>
                    <GitBranch size={10.5} />
                    <span>{info.branch}</span>
                  </div>
                  <div className="council-wt-lane-metrics">
                    {diff ? (
                      diff.exists ? (
                        <>
                          <span>{t('collab.worktree.filesCount', { count: diff.files_changed })}</span>
                          <span className="is-add">+{diff.insertions}</span>
                          <span className="is-del">-{diff.deletions}</span>
                        </>
                      ) : (
                        <span className="is-muted">{diff.error || t('collab.worktree.unavailable')}</span>
                      )
                    ) : (
                      <span className="is-muted">{loadingDiffs ? t('collab.worktree.scanning') : '—'}</span>
                    )}
                    {isVerifying ? (
                      <span className="council-wt-verify-badge is-running">
                        <Loader2 size={10} className="animate-spin" />
                        <span>{t('collab.worktree.verifying')}</span>
                      </span>
                    ) : ver ? (
                      <span className={`council-wt-verify-badge ${ver.ok ? 'is-pass' : 'is-fail'}`}>
                        {ver.ok ? <CheckCircle2 size={10.5} /> : <XCircle size={10.5} />}
                        <span>
                          {ver.ok
                            ? t('collab.worktree.verifyPass', { duration: formatMs(ver.duration_ms) })
                            : t('collab.worktree.verifyFail', { code: ver.returncode })}
                        </span>
                      </span>
                    ) : null}
                  </div>
                </button>
              )
            })}
          </div>

          {/* 2. 单测 / 命令验证横评栏 */}
          <div className="council-wt-verify-bar">
            <div className="council-wt-verify-input-row">
              <Terminal size={13.5} className="council-wt-verify-icon" />
              <input
                type="text"
                className="council-wt-verify-input"
                value={verifyCmd}
                onChange={(e) => setVerifyCmd(e.target.value)}
                placeholder={t('collab.worktree.verifyInputPlaceholder')}
                aria-label={t('collab.worktree.verifyInputAria')}
              />
              <button
                type="button"
                className="council-modal-btn is-ghost is-compact"
                disabled={!selectedEntry || selectedEntry.info.status === 'removed' || anyVerifying || !verifyCmd.trim()}
                onClick={() => selectedEntry && void handleRunVerify([selectedEntry.agentId])}
              >
                <Play size={12} />
                <span>{t('collab.worktree.verifyCurrent')}</span>
              </button>
              <button
                type="button"
                className="council-modal-btn is-primary is-compact"
                disabled={activeLaneIds.length === 0 || anyVerifying || !verifyCmd.trim()}
                onClick={() => void handleRunVerify(activeLaneIds)}
              >
                {anyVerifying ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
                <span>{t('collab.worktree.verifyAll')}</span>
              </button>
            </div>
            <div className="council-wt-verify-presets">
              {verifyPresets.map((preset) => (
                <button
                  key={preset.cmd}
                  type="button"
                  className="council-wt-preset-chip"
                  onClick={() => setVerifyCmd(preset.cmd)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          {/* 当前泳道最近一次验证日志 */}
          {selectedVerify && (
            <div className={`council-wt-verify-output ${selectedVerify.ok ? 'is-pass' : 'is-fail'}`}>
              <div className="council-wt-verify-output-head">
                <span className="council-wt-verify-output-title">
                  {selectedVerify.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
                  <span>
                    {selectedEntry?.agentName} · <code>{selectedVerify.command}</code>
                    {' · '}
                    {selectedVerify.timed_out
                      ? t('collab.worktree.verifyTimedOut')
                      : selectedVerify.ok
                        ? t('collab.worktree.verifyOutputPass', { duration: formatMs(selectedVerify.duration_ms) })
                        : t('collab.worktree.verifyOutputFail', {
                            code: selectedVerify.returncode,
                            duration: formatMs(selectedVerify.duration_ms),
                          })}
                  </span>
                </span>
              </div>
              {(selectedVerify.stdout || selectedVerify.stderr) && (
                <pre className="council-wt-verify-pre">
                  {[selectedVerify.stdout, selectedVerify.stderr].filter(Boolean).join('\n')}
                </pre>
              )}
            </div>
          )}

          {/* 3. 当前泳道变更文件列表 + Unified Diff */}
          {selectedEntry && (
            <div className="council-wt-diff-section">
              <div className="council-wt-diff-header">
                <div className="council-wt-diff-meta">
                  <FileCode2 size={13.5} />
                  <span>
                    <strong>{selectedEntry.agentName}</strong>{t('collab.worktree.diffChangesOf')}
                    {selectedDiff?.exists ? (
                      <>
                        {' · '}
                        {t('collab.worktree.diffFilesCount', { count: selectedDiff.files_changed })}
                        <span className="is-add">+{selectedDiff.insertions}</span> /{' '}
                        <span className="is-del">-{selectedDiff.deletions}</span>{t('collab.worktree.diffFilesEnd')}
                        {selectedDiff.commit_count > 0
                          ? t('collab.worktree.diffCommits', { count: selectedDiff.commit_count })
                          : ''}
                      </>
                    ) : null}
                  </span>
                </div>
                {selectedDiff?.diff_text && (
                  <button
                    type="button"
                    className="council-modal-btn is-ghost is-compact"
                    onClick={handleCopyDiff}
                  >
                    {copiedDiff ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedDiff ? t('collab.worktree.copiedDiff') : t('collab.worktree.copyDiff')}</span>
                  </button>
                )}
              </div>

              {selectedDiff?.changed_files && selectedDiff.changed_files.length > 0 && (
                <div className="council-wt-file-chips">
                  {selectedDiff.changed_files.map((file) => (
                    <span key={file.path} className="council-wt-file-chip" title={file.path}>
                      <span className={`council-wt-file-badge is-${file.status === '?' ? 'new' : file.status.toLowerCase()}`}>
                        {file.status === '?' ? 'NEW' : file.status}
                      </span>
                      <span className="council-wt-file-path">{file.path}</span>
                      <span className="council-wt-file-stat">
                        <span className="is-add">+{file.additions}</span>
                        {file.deletions > 0 && <span className="is-del"> -{file.deletions}</span>}
                      </span>
                    </span>
                  ))}
                </div>
              )}

              <div className="council-wt-diff-viewer">
                {loadingDiffs && !selectedDiff ? (
                  <div className="council-wt-diff-empty">
                    <Loader2 size={15} className="animate-spin" />
                    <span>{t('collab.worktree.loadingDiff')}</span>
                  </div>
                ) : !selectedDiff?.exists ? (
                  <div className="council-wt-diff-empty">
                    <span>{selectedDiff?.error || t('collab.worktree.sandboxMissing')}</span>
                  </div>
                ) : !selectedDiff.diff_text ? (
                  <div className="council-wt-diff-empty">
                    <span>{t('collab.worktree.noFileChanges')}</span>
                  </div>
                ) : (
                  <pre className="council-wt-diff-pre">
                    {diffLines.map((line, idx) => (
                      <div key={idx} className={`council-wt-diff-line ${classifyDiffLine(line)}`}>
                        {line || ' '}
                      </div>
                    ))}
                  </pre>
                )}
              </div>
            </div>
          )}

          {feedback && (
            <div className={`council-wt-feedback is-${feedback.kind}`} role="status">
              {feedback.kind === 'ok' ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
              <span>{feedback.text}</span>
            </div>
          )}
        </div>

        {/* 4. 底部合并操作栏 */}
        {selectedEntry && (
          <div className="council-modal-footer council-wt-footer">
            <div className="council-wt-merge-options">
              <div className="council-wt-strategy-seg" role="radiogroup" aria-label={t('collab.worktree.mergeStrategyAria')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mergeStrategy === 'squash'}
                  className={`council-wt-strategy-btn${mergeStrategy === 'squash' ? ' is-active' : ''}`}
                  onClick={() => setMergeStrategy('squash')}
                >
                  {t('collab.worktree.strategySquash')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mergeStrategy === 'merge'}
                  className={`council-wt-strategy-btn${mergeStrategy === 'merge' ? ' is-active' : ''}`}
                  onClick={() => setMergeStrategy('merge')}
                >
                  {t('collab.worktree.strategyMerge')}
                </button>
              </div>
              <label className="council-wt-cleanup-check">
                <input
                  type="checkbox"
                  checked={cleanupAfterMerge}
                  onChange={(e) => setCleanupAfterMerge(e.target.checked)}
                />
                <span>{t('collab.worktree.cleanupAfterMerge')}</span>
              </label>
            </div>

            <div className="council-wt-footer-actions">
              {selectedEntry.info.status !== 'removed' && (
                <button
                  type="button"
                  className="council-modal-btn is-ghost"
                  disabled={Boolean(cleaningKey) || merging}
                  onClick={() => void handleRemoveLanes([selectedEntry.agentId])}
                >
                  <Trash2 size={13} />
                  <span>{cleaningKey === selectedEntry.agentId ? t('collab.worktree.cleaning') : t('collab.worktree.discardSandbox')}</span>
                </button>
              )}
              <button
                type="button"
                className="council-modal-btn is-primary"
                disabled={
                  merging
                  || Boolean(cleaningKey)
                  || selectedEntry.info.status === 'removed'
                  || !selectedDiff?.has_changes
                }
                onClick={() => void handleMergeSelected()}
              >
                {merging ? <Loader2 size={13} className="animate-spin" /> : <GitMerge size={13} />}
                <span>
                  {merging ? t('collab.worktree.merging') : t('collab.worktree.adoptAndMerge', { name: selectedEntry.agentName })}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}
