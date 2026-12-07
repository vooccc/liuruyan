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
  main_repo_root: string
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
): Promise<RemoveWorktreeResponse> {
  const res = await fetch(`${API_BASE}/api/git/worktree/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: workspacePath, worktree_path: worktreePath, force }),
  })
  return parseJsonOrThrow<RemoveWorktreeResponse>(res, '移除 Worktree 失败')
}
