// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  highlightCodeLines,
  inferCodeLangFromPath,
  splitHighlightedHtmlLines,
} from './chatMarkdown'
import { FileDiffCard, type FileDiffPayload } from './FileDiffCard'
import { FastContextCard } from './FastContextCard'
import { ReadFileCard, type ReadFileCardPayload } from './ReadFileCard'
import { RuntimeToolBlock } from './runtimeBlocks'
import { getToolDisplaySummary } from './toolDisplayLabel'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let cleanupRoot: (() => void) | undefined

afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
  vi.useRealTimers()
  vi.clearAllMocks()
})

function renderNode(node: React.ReactElement) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  cleanupRoot = () => {
    act(() => root.unmount())
    host.remove()
  }
  act(() => {
    root.render(node)
  })
  return host
}

describe('shared syntax highlighting helpers', () => {
  it('balances spanning hljs tags cleanly across multiple lines', () => {
    const balanced = splitHighlightedHtmlLines('<span class="hljs-comment">/* line 1\nline 2 */</span>\nconst x = 1')
    expect(balanced).toEqual([
      '<span class="hljs-comment">/* line 1</span>',
      '<span class="hljs-comment">line 2 */</span>',
      'const x = 1',
    ])
  })

  it('highlights known languages and safely escapes unknown languages', () => {
    expect(inferCodeLangFromPath('D:\\proj\\src\\panel.js')).toBe('javascript')
    expect(inferCodeLangFromPath('frontend/src/index.css')).toBe('css')

    const jsLines = highlightCodeLines(['function demo() {', '  return 42', '}'], 'javascript')
    expect(jsLines).toHaveLength(3)
    expect(jsLines[0]).toContain('hljs-keyword')

    const plainLines = highlightCodeLines(['<script>alert(1)</script>'], 'unknown_ext')
    expect(plainLines).toEqual(['&lt;script&gt;alert(1)&lt;/script&gt;'])
  })
})

describe('getToolDisplaySummary refinements', () => {
  it('formats task_update with id and status, and check_typescript with project path', () => {
    expect(getToolDisplaySummary('task_update', { task_id: '324', status: 'in_progress' })).toBe('#324 · in_progress')
    expect(
      getToolDisplaySummary('check_typescript', {
        project: './frontend\\tsconfig.json',
      }),
    ).toBe('tsconfig.json')
  })

  it('formats todo_write summaries for active, parallel, completed, and empty plans', () => {
    expect(
      getToolDisplaySummary('todo_write', {
        todos: [
          { title: '安装 pnpm@12.5.1', status: 'in_progress' },
          { title: '安装依赖', status: 'pending' },
          { title: '启动服务', status: 'pending' },
        ],
      }),
    ).toBe('安装 pnpm@12.5.1 (0/3)')

    expect(
      getToolDisplaySummary('todo_write', {
        todos: [
          { title: '前端改动', status: 'in_progress' },
          { title: '后端改动', status: 'in_progress' },
          { title: '已完成项', status: 'completed' },
        ],
      }),
    ).toBe('前端改动 等 2 项进行中 (1/3)')

    expect(
      getToolDisplaySummary('todo_write', {
        todos: [
          { title: '步骤 1', status: 'completed' },
          { title: '步骤 2', status: 'completed' },
        ],
      }),
    ).toBe('全部完成 (2/2)')

    expect(getToolDisplaySummary('todo_write', { todos: [] })).toBe('清空计划')
  })
})

describe('ReadFileCard', () => {
  it('renders separated metadata, syntax-highlighted code, and on-demand args drawer', () => {
    const payload: ReadFileCardPayload = {
      path: './vscode-extension\\wf-bridge\\src\\panel.js',
      lang: 'javascript',
      showingLines: '1-260',
      totalLines: 934,
      truncated: true,
      lines: [
        { lineno: 12, text: 'function ensureProtocol(raw) {' },
        { lineno: 13, text: "  return String(raw || '').trim();" },
      ],
    }

    const host = renderNode(
      <ReadFileCard
        payload={payload}
        toolArgs={{ path: payload.path, offset: 1, limit: 260 }}
      />,
    )

    expect(host.querySelector('.read-file-lang-badge')?.textContent).toBe('JavaScript')
    expect(host.querySelector('.read-file-range')?.textContent).toBe('L1–260')
    expect(host.querySelector('.read-file-total')?.textContent).toBe('共 934 行')
    expect(host.querySelector('.read-file-info-bar')?.textContent).not.toContain('L1-260934')
    expect(host.querySelector('.read-file-code .hljs-keyword')).not.toBeNull()

    // 入参抽屉默认收起，点击「入参」微按钮按需展开
    expect(host.querySelector('.read-file-args-drawer')).toBeNull()
    const argsBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.read-file-micro-btn'))
      .find((b) => b.textContent?.includes('入参'))
    expect(argsBtn).toBeDefined()
    act(() => {
      argsBtn?.click()
    })
    expect(host.querySelector('.read-file-args-drawer')?.textContent).toContain('260')
  })
})

describe('RuntimeToolBlock & StructuredKV', () => {
  it('renders semantic icon chip, flat sections, status/boolean pills, and highlighted JSON', () => {
    const host = renderNode(
      <RuntimeToolBlock
        blockKey="tc-1"
        variant="chat"
        expanded
        onToggle={vi.fn()}
        segment={{
          id: 1,
          type: 'tool_call',
          tool_name: 'task_update',
          arguments: { task_id: '324', status: 'in_progress', note: '' },
        }}
        resultSegment={{
          id: 2,
          type: 'tool_result',
          result: JSON.stringify({
            success: true,
            task: { id: '324', path: 'vscode-extension/wf-bridge' },
          }),
        }}
      />,
    )

    expect(host.querySelector('.chain-tool-icon-chip.is-gold')).not.toBeNull()
    expect(host.querySelector('.chain-tool-summary')?.textContent).toBe('#324 · in_progress')
    expect(host.querySelector('.tool-kv-status.is-amber')?.textContent).toContain('in_progress')
    expect(host.querySelector('.tool-kv-pill.is-true')?.textContent).toBe('true')
    expect(host.querySelector('.tool-kv-json .hljs-attr')).not.toBeNull()

    const emptyBtn = host.querySelector<HTMLButtonElement>('.tool-kv-more')
    expect(emptyBtn?.textContent).toBe('+1 空字段')
    act(() => {
      emptyBtn?.click()
    })
    expect(host.querySelector('.tool-kv-row.is-empty')?.textContent).toContain('note')
  })
})

describe('FileDiffCard', () => {
  it('renders unified header, highlights diff lines, and toggles collapse via header button', () => {
    const payload: FileDiffPayload = {
      _runtime_block: 'file_diff',
      path: 'frontend/src/index.css',
      stats: { added: 1, removed: 1 },
      truncated: false,
      is_create: false,
      is_delete: false,
      hunks: [
        {
          old_start: 6627,
          old_count: 2,
          new_start: 6627,
          new_count: 2,
          lines: [
            { type: 'remove', old_no: 6630, new_no: null, content: '  padding: 10px 12px 6px;' },
            { type: 'add', old_no: null, new_no: 6630, content: '  padding: 10px 6px 6px 12px;' },
          ],
        },
      ],
    }

    const host = renderNode(<FileDiffCard payload={payload} />)
    expect(host.querySelector('.file-diff-op-edit')?.textContent).toBe('修改')
    expect(host.querySelector('.file-diff-stat-add')?.textContent).toBe('+1')
    expect(host.querySelector('.file-diff-stat-remove')?.textContent).toBe('-1')
    expect(host.querySelector('.file-diff-content .hljs-attribute')).not.toBeNull()
    expect(host.querySelector('.file-diff-hunks')).not.toBeNull()

    const mainToggle = host.querySelector<HTMLButtonElement>('.file-diff-toolbar-main')
    act(() => {
      mainToggle?.click()
    })
    expect(host.querySelector('.file-diff-hunks')).toBeNull()
  })
})

describe('FastContextCard', () => {
  it('renders pure file results on completed replay with optional 30px R1/R2 trace drawer', () => {
    const host = renderNode(
      <FastContextCard
        chunks={[
          {
            id: 1,
            type: 'system_notice',
            kind: 'fast_context_chunk',
            payload: {
              query: '定位算力账号架构',
              done: true,
              total_duration: 7.03,
              rounds: [
                {
                  round: 1,
                  thought: 'First round exploration',
                  steps: [{ action: 'Grepping', command: 'compute_accounts', duration: 1.4, status: 'done' }],
                  isCompleted: true,
                },
                {
                  round: 2,
                  thought: 'Second round verification',
                  steps: [{ action: 'Reading', command: 'ComputeAccountsPanel.tsx', duration: 0.7, status: 'done' }],
                  isCompleted: true,
                },
              ],
              results: [
                {
                  path: 'backend/compute_accounts/services/base.py',
                  ranges: [[1, 60]],
                  hits: 7,
                },
                {
                  path: 'frontend/src/compute_accounts/ComputeAccountsPanel.tsx',
                  ranges: [[710, 780], [80, 110]],
                  hits: 13,
                },
              ],
            },
          },
        ]}
      />,
    )

    // 历史回放默认折叠，且展示新几何准星图标 + 紧凑摘要
    expect(host.querySelector('.fc-emblem-svg')).not.toBeNull()
    expect(host.querySelector('.fc-meta-text')?.textContent).toBe('2 个文件 · 7.03s')
    expect(host.querySelector('.fc-collapse-wrapper')?.classList.contains('is-expanded')).toBe(false)

    // 点击展开后顶部为纯净文件列表，底部为默认收起的 30px 轨迹脚标
    const headerBtn = host.querySelector<HTMLButtonElement>('.fc-header')
    act(() => {
      headerBtn?.click()
    })
    expect(host.querySelector('.fc-collapse-wrapper')?.classList.contains('is-expanded')).toBe(true)
    expect(host.querySelector('.fc-live-stage-wrapper')).toBeNull()
    expect(host.querySelector('.fc-trace-summary')?.textContent).toContain('2 轮 2 步')
    expect(host.querySelector('.fc-trace-drawer-wrap')?.classList.contains('is-open')).toBe(false)

    const dirs = Array.from(host.querySelectorAll('.fc-result-dir')).map((el) => el.textContent)
    const files = Array.from(host.querySelectorAll('.fc-result-file')).map((el) => el.textContent)
    expect(dirs).toEqual(['backend/compute_accounts/services/', 'frontend/src/compute_accounts/'])
    expect(files).toEqual(['base.py', 'ComputeAccountsPanel.tsx'])
    expect(host.querySelectorAll('.fc-range-pill')).toHaveLength(3)

    // 点击底部 R2 标签按需展开第 2 轮明细，再次点击收回
    const tabs = host.querySelectorAll<HTMLButtonElement>('.fc-round-tab')
    expect(tabs).toHaveLength(2)
    act(() => {
      tabs[1]?.click()
    })
    expect(host.querySelector('.fc-trace-drawer-wrap')?.classList.contains('is-open')).toBe(true)
    expect(host.querySelector('.fc-trace-drawer')?.textContent).toContain('Second round verification')
    expect(host.querySelector('.fc-trace-drawer')?.textContent).toContain('ComputeAccountsPanel.tsx')

    act(() => {
      tabs[1]?.click()
    })
    expect(host.querySelector('.fc-trace-drawer-wrap')?.classList.contains('is-open')).toBe(false)
  })

  it('plays single-stage roll-up choreography and collapses cleanly after final round without double-bounce', () => {
    vi.useFakeTimers()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanupRoot = () => {
      act(() => root.unmount())
      host.remove()
    }

    const round1Chunk = {
      id: 1,
      type: 'system_notice' as const,
      kind: 'fast_context_chunk',
      payload: {
        query: 'chat scheduling flow',
        round: 1,
        thought: 'Exploring round 1',
        action: 'Grepping',
        command: 'orchestration in backend/',
        status: 'done',
        duration: 1.2,
      },
    }

    act(() => {
      root.render(<FastContextCard chunks={[round1Chunk]} />)
    })

    // 实时执行态展开并展示第 1 轮舞台
    expect(host.querySelector('.fc-collapse-wrapper')?.classList.contains('is-expanded')).toBe(true)
    expect(host.querySelector('.fc-live-stage')?.textContent).toContain('Exploring round 1')
    expect(host.querySelector('.fc-results-section')).toBeNull()

    // 完成态到达：短暂停留 280ms 后直接整卡平滑收起，不再额外展开结果列表造成二次跳动
    const doneChunk = {
      id: 2,
      type: 'system_notice' as const,
      kind: 'fast_context_chunk',
      payload: {
        query: 'chat scheduling flow',
        round: 1,
        done: true,
        total_duration: 2.1,
        results: [{ path: 'backend/main.py', ranges: [[10, 40]], hits: 5 }],
      },
    }
    act(() => {
      root.render(<FastContextCard chunks={[round1Chunk, doneChunk]} />)
    })

    // 300ms：整卡直接收合，不产生二次撑开
    act(() => { vi.advanceTimersByTime(300) })
    expect(host.querySelector('.fc-collapse-wrapper')?.classList.contains('is-expanded')).toBe(false)

    // 620ms：在折叠态静默切换好终态结果 + 轨迹脚标，等待用户手动展开
    act(() => { vi.advanceTimersByTime(320) })
    expect(host.querySelector('.fc-collapse-wrapper')?.classList.contains('is-expanded')).toBe(false)
    expect(host.querySelector('.fc-live-stage-wrapper')).toBeNull()
    expect(host.querySelector('.fc-results-section')).not.toBeNull()
    expect(host.querySelector('.fc-trace-foot')).not.toBeNull()

    // 手动展开立即看到纯净文件列表 + 按需轨迹脚标
    const headerBtn = host.querySelector<HTMLButtonElement>('.fc-header')
    act(() => {
      headerBtn?.click()
    })
    expect(host.querySelector('.fc-collapse-wrapper')?.classList.contains('is-expanded')).toBe(true)
    expect(host.querySelector('.fc-result-file')?.textContent).toBe('main.py')
  })
})
