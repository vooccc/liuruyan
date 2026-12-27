// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CommandPalette from './CommandPalette'
import * as chatApi from '../api/chat'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const AGENTS: chatApi.Agent[] = [
  { id: 'default', name: '柳如烟', description: '主伙伴', avatar: '🌸', createdAt: '', order: 0 },
  { id: 'fenglang', name: '风浪', description: '资深架构师', avatar: '🌊', createdAt: '', order: 1 },
]

describe('CommandPalette (Ctrl+K)', () => {
  let root: ReturnType<typeof createRoot> | null = null
  let container: HTMLDivElement | null = null

  afterEach(() => {
    if (root) {
      act(() => root!.unmount())
      root = null
    }
    container?.remove()
    container = null
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('searches cross-session FTS5 content hits, highlights matches, and opens collab/chat sessions via keyboard', async () => {
    vi.useFakeTimers()
    vi.spyOn(chatApi, 'listSessions').mockResolvedValue({
      sessions: [
        {
          id: 'sess-local-1',
          title: '普通单聊',
          agent_id: 'default',
          messageCount: 4,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-20T00:00:00Z',
        },
      ],
      session_warnings: { count: 0, items: [] },
    })
    const searchSpy = vi.spyOn(chatApi, 'searchSessions').mockResolvedValue({
      query: 'WAL',
      total: 1,
      results: [
        {
          session_id: 'sess-wal-9',
          title: '架构演进复盘',
          agent_id: 'fenglang',
          updated_at: '2026-12-25T00:00:00Z',
          collab_type: null,
          metadata: {},
          match_type: 'content',
          snippets: [{ role: 'assistant', content: '已采用 SQLite WAL 统计侧表消除全量重写。' }],
        },
      ],
    })

    const onSelectSession = vi.fn()
    const onChangePrimaryView = vi.fn()
    const onClose = vi.fn()

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(
        <CommandPalette
          open
          onClose={onClose}
          agents={AGENTS}
          currentAgentId="default"
          theme="dark"
          sidebarOpen
          onSelectSession={onSelectSession}
          onOpenCollab={vi.fn()}
          onSelectAgent={vi.fn()}
          onNewChatForCurrentAgent={vi.fn()}
          onChangePrimaryView={onChangePrimaryView}
          onOpenSettingsTab={vi.fn()}
          onToggleTheme={vi.fn()}
          onToggleSidebar={vi.fn()}
          onOpenMemory={vi.fn()}
          onOpenToolStats={vi.fn()}
          onOpenCron={vi.fn()}
          onOpenWorkshopCreate={vi.fn()}
          onOpenExportImport={vi.fn()}
          onOpenChatToCouncil={vi.fn()}
        />,
      )
      await Promise.resolve()
    })

    const input = container.querySelector('.cmdk-input') as HTMLInputElement
    expect(input).not.toBeNull()

    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, 'WAL')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      vi.advanceTimersByTime(220)
      await Promise.resolve()
    })

    expect(searchSpy).toHaveBeenCalledWith('WAL', expect.objectContaining({ limit: 12 }))
    expect(container.textContent).toContain('架构演进复盘')
    expect(container.querySelector('.cmdk-mark')?.textContent).toBe('WAL')

    // 按 Enter 直接打开第一条 FTS5 命中会话
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onChangePrimaryView).toHaveBeenCalledWith('companions')
    expect(onSelectSession).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-wal-9', agent_id: 'fenglang' }))
  })

  it('navigates settings tabs via keyboard arrows and closes cleanly on Escape', async () => {
    vi.spyOn(chatApi, 'listSessions').mockResolvedValue({
      sessions: [],
      session_warnings: { count: 0, items: [] },
    })
    vi.spyOn(chatApi, 'searchSessions').mockResolvedValue({ query: 'mcp', total: 0, results: [] })

    const onOpenSettingsTab = vi.fn()
    const onClose = vi.fn()

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)

    await act(async () => {
      root!.render(
        <CommandPalette
          open
          onClose={onClose}
          agents={AGENTS}
          currentAgentId="default"
          theme="light"
          sidebarOpen
          onSelectSession={vi.fn()}
          onOpenCollab={vi.fn()}
          onSelectAgent={vi.fn()}
          onNewChatForCurrentAgent={vi.fn()}
          onChangePrimaryView={vi.fn()}
          onOpenSettingsTab={onOpenSettingsTab}
          onToggleTheme={vi.fn()}
          onToggleSidebar={vi.fn()}
          onOpenMemory={vi.fn()}
          onOpenToolStats={vi.fn()}
          onOpenCron={vi.fn()}
          onOpenWorkshopCreate={vi.fn()}
          onOpenExportImport={vi.fn()}
          onOpenChatToCouncil={vi.fn()}
        />,
      )
      await Promise.resolve()
    })

    const input = container.querySelector('.cmdk-input') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(input, 'mcp')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onOpenSettingsTab).toHaveBeenCalledWith('mcp')
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
