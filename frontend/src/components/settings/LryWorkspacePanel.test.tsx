// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import LryWorkspacePanel from './LryWorkspacePanel'

const mockFixHealth = vi.fn().mockResolvedValue({ success: true, action: 'sync_index' })
const mockGetCompiledPrompt = vi.fn().mockResolvedValue({
  workspace_root: 'D:\\workspace\\柳如烟',
  static_text: '## 本项目特有约束\n规则一正文',
  dynamic_text: '## 本项目当前进度\n当前进展',
  static_chars: 1800,
  dynamic_chars: 420,
  static_approx_tokens: 900,
  dynamic_approx_tokens: 210,
  rules_max_chars: 24000,
  notes_max_chars: 8000,
  has_truncation: false,
})

vi.mock('../../api/chat', () => ({
  getSessionWorkspace: vi.fn().mockResolvedValue({ session_id: 's1', workspace_path: null }),
}))

vi.mock('../../api/lry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/lry')>()
  return {
    ...actual,
    getLryStatus: vi.fn().mockResolvedValue({
      exists: true,
      workspace_root: 'D:\\workspace\\柳如烟',
      default_workspace_root: 'D:\\workspace\\柳如烟',
      counts: { rules: 2, workflows: 1, memory: 0, private_memory: 0, archived: 1 },
      has_notes: true,
      has_codemap: false,
      codemap_import_source: 'CODE_MAP.md',
      budget: {
        rules_chars: 18500,
        rules_injected_chars: 18500,
        rules_max_chars: 24000,
        rules_truncated_count: 0,
        rules_dropped_count: 0,
        notes_chars: 5200,
        notes_max_chars: 8000,
        notes_truncated: false,
        workflow_index_chars: 120,
        codemap_pointer_chars: 0,
        static_total_chars: 18620,
        dynamic_total_chars: 5200,
      },
      health: [
        {
          code: 'index_out_of_sync',
          level: 'warning',
          title: 'INDEX.md 索引已落后于磁盘文件',
          detail: 'INDEX.md 仅记录了 3 条规则，实际存在 10 条。',
          fix_action: 'sync_index',
          fix_label: '立即同步索引',
        },
      ],
    }),
    listLryRules: vi.fn().mockResolvedValue({
      total: 2,
      items: [
        {
          slug: '01-singleton-no-instance-state',
          severity: 'critical',
          topic: '全局单例 / 并发隔离',
          title: '全局单例 / 并发隔离',
          added: '2026-05-13',
          size: 769,
          mtime: 1780000000,
          mtime_iso: '2026-05-13T00:00:00Z',
          has_frontmatter: true,
          chars: 543,
          injected_chars: 543,
          injection_status: 'injected',
        },
        {
          slug: '09-frontend-per-sid-state-discipline',
          severity: 'critical',
          topic: '前端 per-sid 状态分层',
          title: '前端 per-sid 状态分层',
          added: '2026-05-23',
          size: 2992,
          mtime: 1780000100,
          mtime_iso: '2026-05-23T00:00:00Z',
          has_frontmatter: true,
          chars: 2284,
          injected_chars: 0,
          injection_status: 'dropped',
        },
      ],
    }),
    getLryRule: vi.fn().mockResolvedValue({
      slug: '01-singleton-no-instance-state',
      path: './.lry\\rules\\01-singleton-no-instance-state.md',
      content: '---\nseverity: critical\ntopic: 全局单例 / 并发隔离\n---\n\n# 禁止实例状态\n\n使用 ContextVar。',
      body: '# 禁止实例状态\n\n使用 ContextVar。',
      frontmatter: { severity: 'critical', topic: '全局单例 / 并发隔离', added: '2026-05-13' },
      title: '全局单例 / 并发隔离',
      severity: 'critical',
      has_frontmatter: true,
      chars: 543,
      injected_chars: 543,
      injection_status: 'injected',
      size: 769,
      mtime: 1780000000,
      mtime_iso: '2026-05-13T00:00:00Z',
    }),
    getLryCompiledPrompt: (...args: unknown[]) => mockGetCompiledPrompt(...args),
    fixLryHealth: (...args: unknown[]) => mockFixHealth(...args),
  }
})

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

describe('LryWorkspacePanel editorial master-detail cockpit', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot>

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    mockFixHealth.mockClear()
    mockGetCompiledPrompt.mockClear()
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

  it('renders master-detail rules with Chinese titles, injection badges, and markdown prose without raw frontmatter', async () => {
    await act(async () => {
      root.render(<LryWorkspacePanel activeSessionId="s1" />)
      await flush()
    })

    // 顶栏显示工作区名与静态预算胶囊
    expect(container.querySelector('.lry-ws-name')?.textContent).toBe('柳如烟')
    expect(container.querySelector('.lry-budget-pill')?.textContent).toContain('18.5k')
    expect(container.querySelector('.lry-budget-pill')?.textContent).toContain('24.0k')

    // 左栏显示中文 title 与未注入告警徽章
    const rows = Array.from(container.querySelectorAll('.lry-row'))
    expect(rows.length).toBe(2)
    expect(rows[0].textContent).toContain('全局单例 / 并发隔离')
    expect(rows[1].textContent).toContain('未注入')

    // 右栏自动选中首条：提升 H1 为唯一主标题，正文不再重复渲染大标题且不裸露 YAML ---
    expect(container.querySelector('.lry-doc-title')?.textContent).toBe('禁止实例状态')
    expect(container.querySelector('.lry-meta-strip')?.textContent).toContain('全局单例 / 并发隔离')
    const prose = container.querySelector('.lry-prose')
    expect(prose?.innerHTML).toContain('ContextVar')
    expect(prose?.querySelector('h1')).toBeNull()
    expect(prose?.textContent).not.toContain('severity: critical')
  })

  it('opens health popover and executes one-click sync_index fix', async () => {
    await act(async () => {
      root.render(<LryWorkspacePanel />)
      await flush()
    })

    const healthBtn = container.querySelector<HTMLButtonElement>('.lry-health-pill')
    expect(healthBtn?.textContent).toContain('1 项建议')

    await act(async () => {
      healthBtn?.click()
      await flush()
    })

    const fixBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.lry-popover button')).find(
      (b) => b.textContent?.includes('立即同步索引'),
    )
    expect(fixBtn).toBeDefined()

    await act(async () => {
      fixBtn?.click()
      await flush()
    })

    expect(mockFixHealth).toHaveBeenCalledWith('sync_index', null)
  })

  it('opens compiled prompt drawer when clicking the budget pill', async () => {
    await act(async () => {
      root.render(<LryWorkspacePanel />)
      await flush()
    })

    const budgetBtn = container.querySelector<HTMLButtonElement>('.lry-budget-pill')
    await act(async () => {
      budgetBtn?.click()
      await flush()
    })

    expect(mockGetCompiledPrompt).toHaveBeenCalled()
    expect(container.querySelector('.lry-drawer-title')?.textContent).toBe('注入上下文透视')
    expect(container.querySelector('.lry-prompt-pre')?.textContent).toContain('规则一正文')
  })
})
