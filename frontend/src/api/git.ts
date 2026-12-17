/**
 * 本地工作区 Git 分支与 Worktree 管理 API 客户端（对应 backend/routes/git_routes.py）。
 */
import { API_BASE } from './base'

export interface GitBranchItem {
  name: string
  is_current: boolean
  /** 若该分支已被其它 Worktree 检出，此处为该 Worktree 绝对路径 */
  worktree_path: string | null
}

export interface GitWorktreeItem {
  path: string
  branch: string | null
  head: string
  detached: boolean
  bare?: boolean
  is_main: boolean
  is_current: boolean
}

export interface GitRepoStatus {
  is_git_repo: boolean
  repo_root?: string
  main_repo_root?: string
  is_worktree?: boolean
  current_branch?: string
  head_commit?: string
  detached?: boolean
  dirty_count?: number
  branches?: GitBranchItem[]
  worktrees?: GitWorktreeItem[]
}

export interface CreateWorktreeResponse {
  worktree_path: string
  branch: string
  status: GitRepoStatus
}

export interface RemoveWorktreeResponse {
  removed_path: string
  removed_branch?: string | null
  deleted_branch?: string | null
  main_repo_root: string
  status: GitRepoStatus
}

export interface WorktreeChangedFile {
  path: string
  status: string
  additions: number
  deletions: number
}

export interface WorktreeDiffResult {
  exists: boolean
  worktree_path: string
  main_repo_root?: string
  branch?: string
  base_ref?: string
  commit_count: number
  commits: string[]
  dirty_count: number
  changed_files: WorktreeChangedFile[]
  files_changed: number
  insertions: number
  deletions: number
  diff_text: string
  diff_truncated: boolean
  has_changes: boolean
  error?: string
}

export interface WorktreeVerifyResult {
  ok: boolean
  returncode: number
  timed_out: boolean
  duration_ms: number
  command: string
  worktree_path: string
  branch?: string | null
  stdout: string
  stderr: string
}

export interface WorktreeMergeResult {
  merged: boolean
  no_changes?: boolean
  strategy: 'squash' | 'merge'
  branch: string
  main_repo_root: string
  auto_committed_lane?: boolean
  staged_files?: string[]
  commit_hash?: string | null
  cleaned_up: boolean
  message?: string
  status: GitRepoStatus
}

async function parseJsonOrThrow<T>(res: Response, fallbackMsg: string): Promise<T> {
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const detail = data && typeof data.detail === 'string' ? data.detail : fallbackMsg
    throw new Error(detail)
  }
  return data as T
}

export async function getGitStatus(workspacePath?: string | null): Promise<GitRepoStatus> {
  const query = workspacePath ? `?path=${encodeURIComponent(workspacePath)}` : ''
  const res = await fetch(`${API_BASE}/api/git/status${query}`, { cache: 'no-store' })
  return parseJsonOrThrow<GitRepoStatus>(res, '读取 Git 状态失败')
}

export async function checkoutGitBranch(
  workspacePath: string,
  branch: string,
): Promise<GitRepoStatus> {
  const res = await fetch(`${API_BASE}/api/git/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: workspacePath, branch }),
  })
  return parseJsonOrThrow<GitRepoStatus>(res, '切换分支失败')
}

export async function createGitBranch(
  workspacePath: string,
  branch: string,
  startPoint?: string,
): Promise<GitRepoStatus> {
  const res = await fetch(`${API_BASE}/api/git/branch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: workspacePath, branch, start_point: startPoint }),
  })
  return parseJsonOrThrow<GitRepoStatus>(res, '创建分支失败')
}

export async function createGitWorktree(
  workspacePath: string,
  branch?: string,
  baseRef?: string,
): Promise<CreateWorktreeResponse> {
  const res = await fetch(`${API_BASE}/api/git/worktree`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: workspacePath, branch: branch || undefined, base_ref: baseRef }),
  })
  return parseJsonOrThrow<CreateWorktreeResponse>(res, '创建 Worktree 失败')
}

export async function removeGitWorktree(
  workspacePath: string,
  worktreePath: string,
  force = false,
  deleteBranch = false,
): Promise<RemoveWorktreeResponse> {
  const res = await fetch(`${API_BASE}/api/git/worktree/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: workspacePath,
      worktree_path: worktreePath,
      force,
      delete_branch: deleteBranch,
    }),
  })
  return parseJsonOrThrow<RemoveWorktreeResponse>(res, '移除 Worktree 失败')
}

export async function inspectWorktreeDiff(
  workspacePath: string,
  worktreePath: string,
  baseRef?: string,
): Promise<WorktreeDiffResult> {
  const res = await fetch(`${API_BASE}/api/git/worktree/diff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: workspacePath,
      worktree_path: worktreePath,
      base_ref: baseRef || undefined,
    }),
  })
  return parseJsonOrThrow<WorktreeDiffResult>(res, '读取沙箱 Diff 失败')
}

export async function runWorktreeVerification(
  workspacePath: string,
  worktreePath: string,
  command: string,
  timeoutSec = 90,
): Promise<WorktreeVerifyResult> {
  const res = await fetch(`${API_BASE}/api/git/worktree/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: workspacePath,
      worktree_path: worktreePath,
      command,
      timeout_sec: timeoutSec,
    }),
  })
  return parseJsonOrThrow<WorktreeVerifyResult>(res, '执行沙箱验证命令失败')
}

export async function mergeWorktreeToMain(
  workspacePath: string,
  worktreePath: string,
  options?: {
    strategy?: 'squash' | 'merge'
    commitMessage?: string
    cleanup?: boolean
  },
): Promise<WorktreeMergeResult> {
  const res = await fetch(`${API_BASE}/api/git/worktree/merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      path: workspacePath,
      worktree_path: worktreePath,
      strategy: options?.strategy || 'squash',
      commit_message: options?.commitMessage || undefined,
      cleanup: Boolean(options?.cleanup),
    }),
  })
  return parseJsonOrThrow<WorktreeMergeResult>(res, '合并沙箱分支失败')
}
