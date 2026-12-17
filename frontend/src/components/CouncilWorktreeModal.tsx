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

const VERIFY_PRESETS = [
  { label: 'pytest', cmd: 'pytest -q' },
  { label: 'npm test', cmd: 'npm test' },
  { label: 'tsc 校验', cmd: 'npx tsc --noEmit' },
  { label: 'git status', cmd: 'git status -s' },
]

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
                error: '该沙箱已清理',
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
                error: String(err?.message || err || '读取 Diff 失败'),
              } as WorktreeDiffResult,
            ] as const
          }
        }),
      )
      setDiffsByAgent(Object.fromEntries(results))
    } finally {
      setLoadingDiffs(false)
    }
  }, [laneEntries, wave])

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
      setFeedback({ kind: 'err', text: '没有可执行的活跃沙箱泳道' })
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
                stderr: String(err?.message || err || '执行失败'),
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
  }, [verifyCmd, wave])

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
        setFeedback({ kind: 'err', text: res.message || '该泳道相对主分支暂无新增改动' })
        return
      }
      const nextStatus: 'merged' | 'removed' = res.cleaned_up ? 'removed' : 'merged'
      if (sceneId) {
        await updateSceneWorktreeStatus(sceneId, groupId, selectedEntry.agentId, nextStatus).catch(() => {})
      }
      onWorktreeStatusChanged?.(groupId, selectedEntry.agentId, nextStatus)

      const summary = res.strategy === 'squash'
        ? `已将 ${selectedEntry.agentName} 的 ${(res.staged_files || []).length} 个改动文件暂存合并到主工作区${res.cleaned_up ? '，并自动清理沙箱' : ''}`
        : `已将 ${selectedEntry.agentName} 的沙箱分支合并提交至主分支（${res.commit_hash || 'HEAD'}）${res.cleaned_up ? '，并自动清理沙箱' : ''}`
      setFeedback({ kind: 'ok', text: summary })
      onMergedSuccess?.(summary)
      void loadAllDiffs()
    } catch (err: any) {
      setFeedback({ kind: 'err', text: String(err?.message || err || '合并沙箱失败') })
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
          errors.push(`${aid}: ${String(err?.message || err || '清理失败')}`)
        }
      }
      if (errors.length > 0) {
        setFeedback({ kind: 'err', text: `部分清理失败：${errors.join('；')}` })
      } else if (removedCount > 0) {
        setFeedback({ kind: 'ok', text: `已清理 ${removedCount} 个沙箱 Worktree 及临时分支` })
      }
      void loadAllDiffs()
    } finally {
      setCleaningKey(null)
    }
  }, [cleaningKey, groupId, loadAllDiffs, onWorktreeStatusChanged, sceneId, wave])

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
        aria-label="泳道 Worktree 沙箱 Diff 与单测横评"
      >
        <div className="council-modal-header">
          <div className="council-modal-title-group">
            <span className="council-modal-title-icon">
              <GitBranch size={15} />
            </span>
            <div>
              <h3 className="council-modal-title">泳道沙箱横评 · Diff / 单测 / 一键合并</h3>
              <p className="council-modal-subtitle">
                基线分支 <code>{wave.base_branch || 'HEAD'}</code>
                {wave.base_commit ? ` (${wave.base_commit.slice(0, 7)})` : ''}
                {' · '}
                {laneEntries.length} 个隔离沙箱
              </p>
            </div>
          </div>
          <div className="council-wt-header-actions">
            <button
              type="button"
              className="council-modal-btn is-ghost is-compact"
              onClick={() => void loadAllDiffs()}
              disabled={loadingDiffs}
              title="刷新各泳道最新 Diff"
            >
              <RefreshCw size={12.5} className={loadingDiffs ? 'animate-spin' : ''} />
              <span>刷新 Diff</span>
            </button>
            {activeLaneIds.length > 0 && (
              <button
                type="button"
                className="council-modal-btn is-ghost is-compact is-danger-text"
                onClick={() => void handleRemoveLanes(activeLaneIds)}
                disabled={Boolean(cleaningKey) || merging}
                title="删除本波次全部临时沙箱 Worktree 与分支"
              >
                <Trash2 size={12.5} />
                <span>{cleaningKey === '__all__' ? '清理中…' : '清理全部沙箱'}</span>
              </button>
            )}
            <button type="button" className="council-modal-close" onClick={onClose} aria-label="关闭">
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="council-modal-body council-wt-body">
          {/* 1. 各泳道横评概览卡片条 */}
          <div className="council-wt-lanes-strip" role="tablist" aria-label="选择对比泳道">
            {laneEntries.map(({ agentId, agentName, info }) => {
              const diff = diffsByAgent[agentId]
              const ver = verifyResults[agentId]
              const isVerifying = Boolean(verifyingAgents[agentId])
              const isSelected = selectedEntry?.agentId === agentId
              const statusLabel = info.status === 'merged'
                ? '已合并'
                : info.status === 'removed'
                  ? '已清理'
                  : '隔离中'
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
                          <span>{diff.files_changed} 文件</span>
                          <span className="is-add">+{diff.insertions}</span>
                          <span className="is-del">-{diff.deletions}</span>
                        </>
                      ) : (
                        <span className="is-muted">{diff.error || '不可用'}</span>
                      )
                    ) : (
                      <span className="is-muted">{loadingDiffs ? '扫描中…' : '—'}</span>
                    )}
                    {isVerifying ? (
                      <span className="council-wt-verify-badge is-running">
                        <Loader2 size={10} className="animate-spin" />
                        <span>验证中</span>
                      </span>
                    ) : ver ? (
                      <span className={`council-wt-verify-badge ${ver.ok ? 'is-pass' : 'is-fail'}`}>
                        {ver.ok ? <CheckCircle2 size={10.5} /> : <XCircle size={10.5} />}
                        <span>{ver.ok ? `通过 ${formatMs(ver.duration_ms)}` : `失败 (${ver.returncode})`}</span>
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
                placeholder="输入验证或单测命令（如 pytest -q、npm test）"
                aria-label="沙箱验证命令"
              />
              <button
                type="button"
                className="council-modal-btn is-ghost is-compact"
                disabled={!selectedEntry || selectedEntry.info.status === 'removed' || anyVerifying || !verifyCmd.trim()}
                onClick={() => selectedEntry && void handleRunVerify([selectedEntry.agentId])}
              >
                <Play size={12} />
                <span>验证当前泳道</span>
              </button>
              <button
                type="button"
                className="council-modal-btn is-primary is-compact"
                disabled={activeLaneIds.length === 0 || anyVerifying || !verifyCmd.trim()}
                onClick={() => void handleRunVerify(activeLaneIds)}
              >
                {anyVerifying ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
                <span>全泳道并行跑单测</span>
              </button>
            </div>
            <div className="council-wt-verify-presets">
              {VERIFY_PRESETS.map((preset) => (
                <button
                  key={preset.label}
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
                      ? '执行超时'
                      : selectedVerify.ok
                        ? `通过 (${formatMs(selectedVerify.duration_ms)})`
                        : `退出码 ${selectedVerify.returncode} (${formatMs(selectedVerify.duration_ms)})`}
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
                    <strong>{selectedEntry.agentName}</strong> 的改动详情
                    {selectedDiff?.exists ? (
                      <>
                        {' · '}
                        {selectedDiff.files_changed} 个文件（
                        <span className="is-add">+{selectedDiff.insertions}</span> /{' '}
                        <span className="is-del">-{selectedDiff.deletions}</span>）
                        {selectedDiff.commit_count > 0 ? ` · ${selectedDiff.commit_count} 次提交` : ''}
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
                    <span>{copiedDiff ? '已复制 Diff' : '复制 Diff'}</span>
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
                    <span>正在读取沙箱 Diff…</span>
                  </div>
                ) : !selectedDiff?.exists ? (
                  <div className="council-wt-diff-empty">
                    <span>{selectedDiff?.error || '该沙箱目录不存在或已被清理'}</span>
                  </div>
                ) : !selectedDiff.diff_text ? (
                  <div className="council-wt-diff-empty">
                    <span>该泳道尚未对代码文件产生修改（可直接在该列追问让其落码验证）。</span>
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
              <div className="council-wt-strategy-seg" role="radiogroup" aria-label="合并策略">
                <button
                  type="button"
                  role="radio"
                  aria-checked={mergeStrategy === 'squash'}
                  className={`council-wt-strategy-btn${mergeStrategy === 'squash' ? ' is-active' : ''}`}
                  onClick={() => setMergeStrategy('squash')}
                >
                  暂存合并 (Squash)
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mergeStrategy === 'merge'}
                  className={`council-wt-strategy-btn${mergeStrategy === 'merge' ? ' is-active' : ''}`}
                  onClick={() => setMergeStrategy('merge')}
                >
                  生成合并提交 (Merge)
                </button>
              </div>
              <label className="council-wt-cleanup-check">
                <input
                  type="checkbox"
                  checked={cleanupAfterMerge}
                  onChange={(e) => setCleanupAfterMerge(e.target.checked)}
                />
                <span>合并后清理该泳道沙箱</span>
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
                  <span>{cleaningKey === selectedEntry.agentId ? '清理中…' : '丢弃此沙箱'}</span>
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
                  {merging ? '合并中…' : `采纳 ${selectedEntry.agentName} 并合并入主仓`}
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
