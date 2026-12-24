// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WorkspaceBar from './WorkspaceBar'

vi.mock('../api/lry', () => ({
  getLryStatus: vi.fn().mockResolvedValue({ workspace_root: '.' }),
}))

vi.mock('../api/chat', () => ({
  getSessionWorkspace: vi.fn().mockResolvedValue({ workspace_path: null }),
  updateSessionWorkspace: vi.fn().mockResolvedValue({ workspace_path: null }),
}))

vi.mock('../api/git', () => ({
  getGitStatus: vi.fn().mockResolvedValue({
    is_git_repo: true,
    current_branch: 'main',
    dirty_count: 0,
    is_worktree: false,
    branches: [],
    worktrees: [],
  }),
  checkoutGitBranch: vi.fn(),
  createGitBranch: vi.fn(),
  createGitWorktree: vi.fn(),
  removeGitWorktree: vi.fn(),
}))

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

describe('WorkspaceBar & GitBranchSwitcher restrained busy state', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it('keeps leading icons steady, swaps trailing chevrons to neutral lock, sets aria-disabled, and still shows toast on click', async () => {
    await act(async () => {
      root.render(<WorkspaceBar sessionId="s1" isBusy />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const pills = Array.from(container.querySelectorAll<HTMLButtonElement>('.ws-trigger-pill'))
    expect(pills.length).toBe(2)

    for (const pill of pills) {
      expect(pill.classList.contains('is-busy')).toBe(true)
      expect(pill.getAttribute('aria-disabled')).toBe('true')
      // Trailing chevron replaced by subtle neutral lock icon
      expect(pill.querySelector('.ws-arrow')).toBeNull()
      expect(pill.querySelector('.ws-lock-icon')).not.toBeNull()
      // Leading icon stays present (Folder / GitBranch)
      expect(pill.querySelector('.ws-icon')).not.toBeNull()
      // Not natively disabled so click can still explain lock state
      expect(pill.disabled).toBe(false)
    }

    // Clicking either locked pill displays the neutral toast
    await act(async () => {
      pills[1].click()
    })
    const toast = container.querySelector('.ws-busy-toast')
    expect(toast).not.toBeNull()
    expect(toast?.querySelector('.ws-busy-toast-icon')).not.toBeNull()
  })

  it('renders trailing chevrons without lock icons when idle', async () => {
    await act(async () => {
      root.render(<WorkspaceBar sessionId="s1" isBusy={false} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    const pills = Array.from(container.querySelectorAll<HTMLButtonElement>('.ws-trigger-pill'))
    expect(pills.length).toBe(2)

    for (const pill of pills) {
      expect(pill.classList.contains('is-busy')).toBe(false)
      expect(pill.getAttribute('aria-disabled')).toBeNull()
      expect(pill.querySelector('.ws-arrow')).not.toBeNull()
      expect(pill.querySelector('.ws-lock-icon')).toBeNull()
    }
  })
})
