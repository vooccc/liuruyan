import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  Folder,
  GitBranch,
  GitFork,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react'
import {
  checkoutGitBranch,
  createGitBranch,
  createGitWorktree,
  getGitStatus,
  removeGitWorktree,
  type GitBranchItem,
  type GitRepoStatus,
} from '../api/git'
import { useI18n } from '../i18n'

interface GitBranchSwitcherProps {
  workspacePath: string
  isRemote: boolean
  isBusy: boolean
  onBusyBlocked: () => void
  /** 切换到某个已检出 Worktree 或返回主仓库时，联动更新当前会话的工作区路径 */
  onSwitchWorkspace: (nextPath: string) => Promise<void>
}

type FooterMode = 'menu' | 'new-branch' | 'new-worktree'

function shortenPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return fullPath
  return `…/${parts.slice(-2).join('/')}`
}

function GitBranchSwitcher({
  workspacePath,
  isRemote,
  isBusy,
  onBusyBlocked,
  onSwitchWorkspace,
}: GitBranchSwitcherProps) {
  const { t } = useI18n()
  const [status, setStatus] = useState<GitRepoStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [footerMode, setFooterMode] = useState<FooterMode>('menu')
  const [draftName, setDraftName] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const anchorRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const draftInputRef = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async (targetPath: string) => {
    if (!targetPath || isRemote) {
      setStatus(null)
      return
    }
    try {
      const next = await getGitStatus(targetPath)
      setStatus(next.is_git_repo ? next : null)
    } catch {
      setStatus(null)
    }
  }, [isRemote])

  // 工作区路径变化时静默刷新
  useEffect(() => {
    if (!workspacePath || isRemote) {
      setStatus(null)
      setOpen(false)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const next = await getGitStatus(workspacePath)
        if (!cancelled) setStatus(next.is_git_repo ? next : null)
      } catch {
        if (!cancelled) setStatus(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [workspacePath, isRemote])

  // 每次打开浮层时重置搜索/表单并刷新最新分支状态
  useEffect(() => {
    if (!open) return undefined
    setError(null)
    setSearch('')
    setFooterMode('menu')
    setDraftName('')
    void refresh(workspacePath)
    const raf = requestAnimationFrame(() => searchInputRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [open, workspacePath, refresh])

  // 点击浮层外部或按 Esc 自动收起（若正处于内联新建表单，Esc 先退回菜单）
  useEffect(() => {
    if (!open) return undefined
    const handlePointerDown = (event: MouseEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (footerMode !== 'menu') {
          setFooterMode('menu')
          setDraftName('')
          setError(null)
        } else {
          setOpen(false)
        }
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, footerMode])

  useEffect(() => {
    if (footerMode !== 'menu') {
      requestAnimationFrame(() => draftInputRef.current?.focus())
    }
  }, [footerMode])

  const branches = status?.branches ?? []
  const worktrees = status?.worktrees ?? []
  const mainRepoRoot = status?.main_repo_root || status?.repo_root || workspacePath
  const repoDisplayName = useMemo(() => {
    const p = mainRepoRoot || workspacePath
    return p.split(/[\\/]/).filter(Boolean).pop() || p
  }, [mainRepoRoot, workspacePath])

  const filteredBranches = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return branches
    return branches.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        (b.worktree_path && b.worktree_path.toLowerCase().includes(q))
    )
  }, [branches, search])

  const detachedOtherWorktrees = useMemo(() => {
    const q = search.trim().toLowerCase()
    return worktrees.filter((wt) => {
      if (wt.is_current || wt.branch) return false
      if (!q) return true
      return wt.path.toLowerCase().includes(q) || wt.head.toLowerCase().includes(q)
    })
  }, [worktrees, search])

  const handleSelectBranch = async (branch: GitBranchItem) => {
    if (pending) return
    if (branch.is_current) {
      setOpen(false)
      return
    }
    setPending(true)
    setError(null)
    try {
      // 该分支已在另一个 Worktree 中检出 → 直接切换会话工作区过去，不报 git 冲突
      if (branch.worktree_path) {
        await onSwitchWorkspace(branch.worktree_path)
        setOpen(false)
        return
      }
      const next = await checkoutGitBranch(workspacePath, branch.name)
      setStatus(next)
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chatx.git.checkoutFailed'))
    } finally {
      setPending(false)
    }
  }

  const handleCreateBranch = async () => {
    const name = draftName.trim()
    if (!name || pending) return
    setPending(true)
    setError(null)
    try {
      const next = await createGitBranch(workspacePath, name)
      setStatus(next)
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chatx.git.createBranchFailed'))
    } finally {
      setPending(false)
    }
  }

  const handleCreateWorktree = async () => {
    if (pending) return
    setPending(true)
    setError(null)
    try {
      const res = await createGitWorktree(workspacePath, draftName.trim() || undefined)
      await onSwitchWorkspace(res.worktree_path)
      setStatus(res.status)
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chatx.git.createWorktreeFailed'))
    } finally {
      setPending(false)
    }
  }

  const handleRemoveWorktree = async (e: React.MouseEvent, wtPath: string) => {
    e.stopPropagation()
    if (pending) return
    setPending(true)
    setError(null)
    try {
      await removeGitWorktree(workspacePath, wtPath, false)
      await refresh(workspacePath)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chatx.git.removeWorktreeFailed'))
    } finally {
      setPending(false)
    }
  }

  const handleReturnMainRepo = async () => {
    if (pending || !status?.main_repo_root) return
    setPending(true)
    setError(null)
    try {
      await onSwitchWorkspace(status.main_repo_root)
      setOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('chatx.git.returnMainFailed'))
    } finally {
      setPending(false)
    }
  }

  if (!status?.is_git_repo) return null

  const currentBranchLabel = status.current_branch || status.head_commit || 'HEAD'
  const dirtyCount = status.dirty_count ?? 0
  const isWorktree = Boolean(status.is_worktree)

  return (
    <div className="ws-trigger-wrapper" ref={anchorRef}>
      <button
        type="button"
        className={`ws-trigger-pill ${isBusy ? 'is-busy' : ''} ${open ? 'is-open' : ''}`}
        aria-disabled={isBusy || undefined}
        onClick={() => {
          if (isBusy) {
            onBusyBlocked()
            return
          }
          setOpen((prev) => !prev)
        }}
        title={
          isBusy
            ? t('chatx.git.busyLockedTitle')
            : t('chatx.git.triggerTitle', {
                branch: currentBranchLabel,
                dirty: dirtyCount > 0 ? t('chatx.git.dirtySummary', { count: dirtyCount }) : '',
                wt: isWorktree ? t('chatx.git.inWorktreeLine') : '',
              })
        }
      >
        {isWorktree ? (
          <GitFork size={14} className="ws-icon is-local" />
        ) : (
          <GitBranch size={14} className="ws-icon is-local" />
        )}
        <span className="ws-label">{currentBranchLabel}</span>
        {isWorktree && <span className="ws-custom-badge">wt</span>}
        {isBusy ? (
          <Lock size={11} className="ws-lock-icon" aria-hidden="true" />
        ) : (
          <ChevronDown size={12} className={`ws-arrow ${open ? 'is-open' : ''}`} />
        )}
      </button>

      {open && (
        <div className="git-popover" role="menu">
          {/* 顶部搜索栏 */}
          <div className="git-popover-search">
            <Search size={14} className="git-popover-search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="git-popover-search-input"
              placeholder={t('chatx.git.searchPlaceholder')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <button
              type="button"
              className="ws-popover-tool-btn"
              onClick={() => void refresh(workspacePath)}
              disabled={pending}
              title={t('chatx.git.refreshTitle')}
            >
              <RefreshCw size={13} className={pending ? 'git-spin' : ''} />
            </button>
          </div>

          {/* 仓库标识与返回主工作区快捷入口 */}
          <div className="git-popover-repo-bar">
            <span className="git-popover-repo-name">
              <Folder size={13} />
              <span>{repoDisplayName}</span>
            </span>
            {isWorktree && (
              <button
                type="button"
                className="git-popover-return-btn"
                onClick={handleReturnMainRepo}
                disabled={pending}
              >
                {t('chatx.git.returnMainRepo')}
              </button>
            )}
          </div>

          {/* 分支 & Worktree 列表 */}
          <div className="git-popover-list">
            {filteredBranches.length === 0 && detachedOtherWorktrees.length === 0 ? (
              <div className="git-popover-empty">{t('chatx.git.noMatchingBranch')}</div>
            ) : (
              <>
                {filteredBranches.map((branch) => {
                  const isOtherWt = Boolean(branch.worktree_path)
                  const isMainWtBranch =
                    isOtherWt &&
                    Boolean(
                      worktrees.find(
                        (wt) => wt.is_main && wt.path === branch.worktree_path
                      )
                    )
                  const subtitle = branch.is_current
                    ? dirtyCount > 0
                      ? t('chatx.git.uncommittedFiles', { count: dirtyCount })
                      : isWorktree
                        ? t('chatx.git.inWorktreeSub')
                        : null
                    : isOtherWt
                      ? t('chatx.git.checkedOutAt', { path: shortenPath(branch.worktree_path!) })
                      : null

                  return (
                    <div
                      key={branch.name}
                      role="menuitem"
                      tabIndex={0}
                      className={`git-branch-item ${branch.is_current ? 'is-current' : ''} ${isOtherWt ? 'is-worktree-ref' : ''}`}
                      onClick={() => void handleSelectBranch(branch)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          void handleSelectBranch(branch)
                        }
                      }}
                    >
                      <span className="git-branch-item-icon">
                        {isOtherWt ? <GitFork size={14} /> : <GitBranch size={14} />}
                      </span>
                      <span className="git-branch-item-copy">
                        <span className="git-branch-item-name">{branch.name}</span>
                        {subtitle && <span className="git-branch-item-sub">{subtitle}</span>}
                      </span>
                      {branch.is_current ? (
                        <Check size={14} className="git-branch-item-check" />
                      ) : isOtherWt && !isMainWtBranch ? (
                        <button
                          type="button"
                          className="git-wt-remove-btn"
                          title={t('chatx.git.removeWorktreeTitle')}
                          onClick={(e) => void handleRemoveWorktree(e, branch.worktree_path!)}
                          disabled={pending}
                        >
                          <Trash2 size={12} />
                        </button>
                      ) : null}
                    </div>
                  )
                })}

                {detachedOtherWorktrees.map((wt) => (
                  <div
                    key={wt.path}
                    role="menuitem"
                    tabIndex={0}
                    className="git-branch-item is-worktree-ref"
                    onClick={() => {
                      if (!pending) {
                        void onSwitchWorkspace(wt.path).then(() => setOpen(false))
                      }
                    }}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && !pending) {
                        e.preventDefault()
                        void onSwitchWorkspace(wt.path).then(() => setOpen(false))
                      }
                    }}
                  >
                    <span className="git-branch-item-icon">
                      <GitFork size={14} />
                    </span>
                    <span className="git-branch-item-copy">
                      <span className="git-branch-item-name">{wt.head || 'HEAD'} (detached)</span>
                      <span className="git-branch-item-sub">{t('chatx.git.checkedOutAt', { path: shortenPath(wt.path) })}</span>
                    </span>
                    {!wt.is_main && (
                      <button
                        type="button"
                        className="git-wt-remove-btn"
                        title={t('chatx.git.removeWorktreeTitle')}
                        onClick={(e) => void handleRemoveWorktree(e, wt.path)}
                        disabled={pending}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>

          {error && <div className="git-popover-error">{error}</div>}

          {/* 底部动作区：新建分支 / 在新 Worktree 中工作 */}
          <div className="git-popover-footer">
            {footerMode === 'menu' ? (
              <>
                <button
                  type="button"
                  className="git-footer-action"
                  onClick={() => {
                    setFooterMode('new-branch')
                    setDraftName('')
                    setError(null)
                  }}
                  disabled={pending}
                >
                  <Plus size={14} className="git-footer-action-icon" />
                  <span className="git-footer-action-copy">
                    <span className="git-footer-action-label">{t('chatx.git.newBranchMenu')}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="git-footer-action"
                  onClick={() => {
                    setFooterMode('new-worktree')
                    setDraftName('')
                    setError(null)
                  }}
                  disabled={pending}
                >
                  <GitFork size={14} className="git-footer-action-icon" />
                  <span className="git-footer-action-copy">
                    <span className="git-footer-action-label">{t('chatx.git.newWorktreeMenu')}</span>
                    <span className="git-footer-action-sub">{t('chatx.git.newWorktreeSub')}</span>
                  </span>
                </button>
              </>
            ) : (
              <div className="git-inline-form">
                <div className="git-inline-form-label">
                  {footerMode === 'new-branch' ? t('chatx.git.newBranchTitle') : t('chatx.git.newWorktreeTitle')}
                </div>
                <div className="git-inline-form-row">
                  <input
                    ref={draftInputRef}
                    type="text"
                    className="ws-popover-manual-input"
                    placeholder={
                      footerMode === 'new-branch'
                        ? t('chatx.git.newBranchPlaceholder')
                        : t('chatx.git.newWorktreePlaceholder')
                    }
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        if (footerMode === 'new-branch') {
                          void handleCreateBranch()
                        } else {
                          void handleCreateWorktree()
                        }
                      }
                    }}
                    disabled={pending}
                  />
                  <button
                    type="button"
                    className="ws-popover-manual-btn"
                    onClick={() => {
                      if (footerMode === 'new-branch') {
                        void handleCreateBranch()
                      } else {
                        void handleCreateWorktree()
                      }
                    }}
                    disabled={pending || (footerMode === 'new-branch' && !draftName.trim())}
                  >
                    {pending ? t('chatx.git.processing') : t('chatx.git.create')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export default memo(GitBranchSwitcher)
