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
import { ReadFileCard, type ReadFileCardPayload } from './ReadFileCard'
import { RuntimeToolBlock } from './runtimeBlocks'
import { getToolDisplaySummary } from './toolDisplayLabel'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let cleanupRoot: (() => void) | undefined

afterEach(() => {
  cleanupRoot?.()
  cleanupRoot = undefined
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
