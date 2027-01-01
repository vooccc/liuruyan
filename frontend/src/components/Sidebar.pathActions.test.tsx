// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Session } from '../api/chat'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const getSessionStoragePathMock = vi.fn()
const openSessionFolderMock = vi.fn()
const revealLocalFileMock = vi.fn()
const listSessionsMock = vi.fn()

vi.mock('../api/base', () => ({
  API_BASE: 'http://127.0.0.1:8002',
  appendAuthToken: (u: string) => u,
  waitForBackend: vi.fn(async () => true),
}))

vi.mock('../api/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/sessions')>()
  return {
    ...actual,
    listSessions: (...args: unknown[]) => listSessionsMock(...args),
    getSessionStoragePath: (...args: unknown[]) => getSessionStoragePathMock(...args),
    openSessionFolder: (...args: unknown[]) => openSessionFolderMock(...args),
  }
})

vi.mock('../lib/externalLinks', () => ({
  openExternal: vi.fn(async () => {}),
  openLocalFile: vi.fn(async () => true),
  revealLocalFile: (...args: unknown[]) => revealLocalFileMock(...args),
}))

vi.mock('../lib/sessionPrefetch', () => ({
  scheduleSessionPrefetch: vi.fn(),
  cancelSessionPrefetch: vi.fn(),
  prewarmTopSessions: vi.fn(),
}))

vi.mock('./CollabLauncher', () => ({
  CollabLauncher: () => null,
}))

import Sidebar from './Sidebar'
import RoundtableList from './RoundtableList'

const SAMPLE_AGENTS: Agent[] = [
  {
    id: 'default',
    name: '如烟大帝',
    description: '万界如烟',
    avatar: '烟',
    system_prompt: '',
    model: 'gpt',
    is_default: true,
    order: 0,
  },
]

const SAMPLE_SINGLE_SESSION: Session = {
  id: 'sess-paseo',
  title: '查找Paseo',
  agent_id: 'default',
  messageCount: 8,
  messages: [],
  createdAt: '2026-12-31T08:00:00Z',
  updatedAt: '2026-12-31T09:00:00Z',
}

const SAMPLE_COLLAB_SESSION: Session = {
  id: 'collab-room-1',
  title: '八人协作方案评审',
  agent_id: 'default',
  messageCount: 12,
  messages: [],
  createdAt: '2026-12-31T08:00:00Z',
  updatedAt: '2026-12-31T09:10:00Z',
  metadata: {
    collab_type: 'scene',
    scene_id: 'scene-1',
    scene_type: 'free',
    participants: ['default'],
  },
}

let dispose: (() => void) | undefined

describe('Sidebar & RoundtableList session path copy and open actions', () => {
  const writeTextMock = vi.fn(async () => {})

  beforeEach(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    })
    getSessionStoragePathMock.mockReset()
    openSessionFolderMock.mockReset()
    revealLocalFileMock.mockReset()
    listSessionsMock.mockReset()
    writeTextMock.mockClear()

    listSessionsMock.mockResolvedValue({
      sessions: [SAMPLE_SINGLE_SESSION, SAMPLE_COLLAB_SESSION],
    })
  })

  afterEach(() => {
    dispose?.()
    dispose = undefined
    document.body.innerHTML = ''
    vi.clearAllMocks()
  })

  it('keeps only rename/delete hover icons and exposes transcript/folder copy & open via Sidebar right-click menu', async () => {
    getSessionStoragePathMock.mockResolvedValue({
      session_id: 'sess-paseo',
      session_dir: '~\\.liuruyan-dev\\agents\\default\\sessions\\sess-paseo',
      dir_exists: true,
      transcript_path: '~\\.liuruyan-dev\\agents\\default\\sessions\\sess-paseo\\transcript.jsonl',
      transcript_exists: true,
      session_meta_path: '~\\.liuruyan-dev\\agents\\default\\sessions\\sess-paseo\\session.json',
      meta_exists: true,
      primary_path: '~\\.liuruyan-dev\\agents\\default\\sessions\\sess-paseo\\transcript.jsonl',
    })
    revealLocalFileMock.mockResolvedValueOnce(true)

    const onSelectSession = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    dispose = () => {
      act(() => root.unmount())
      host.remove()
    }

    act(() => {
      root.render(
        <Sidebar
          currentSession={null}
          currentAgentId="default"
          agents={SAMPLE_AGENTS}
          initialSessions={[SAMPLE_SINGLE_SESSION]}
          onAgentsChange={() => {}}
          onSelectSession={onSelectSession}
          onSelectAgent={() => {}}
        />,
      )
    })

    // 悬停区仅保留原有的「重命名 + 删除」两个图标，不增加视觉冗余
    const hoverButtons = host.querySelectorAll<HTMLButtonElement>('.session-actions button')
    expect(hoverButtons.length).toBe(2)

    const row = host.querySelector<HTMLDivElement>('.session-item')!

    // 1) 右键会话行 → 复制对话记录路径（不触发切会话，且底部回显完整路径）
    act(() => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }))
    })
    const copyTranscriptBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.session-context-menu button'),
    ).find((b) => b.textContent?.includes('复制对话记录路径'))!
    expect(copyTranscriptBtn).toBeTruthy()
    await act(async () => {
      copyTranscriptBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenLastCalledWith(
      '~\\.liuruyan-dev\\agents\\default\\sessions\\sess-paseo\\transcript.jsonl',
    )
    expect(onSelectSession).not.toHaveBeenCalled()
    expect(host.querySelector('.sidebar-copy-toast')?.textContent).toContain('transcript.jsonl')

    // 2) 右键会话行 → 复制会话目录路径
    act(() => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }))
    })
    const copyDirBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.session-context-menu button'),
    ).find((b) => b.textContent?.includes('复制会话目录路径'))!
    await act(async () => {
      copyDirBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenLastCalledWith(
      '~\\.liuruyan-dev\\agents\\default\\sessions\\sess-paseo',
    )

    // 3) 右键会话行 → 打开会话目录（桌面端优先 revealLocalFile(transcript.jsonl)）
    act(() => {
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }))
    })
    const openBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.session-context-menu button'),
    ).find((b) => b.textContent?.includes('打开会话目录'))!
    await act(async () => {
      openBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(revealLocalFileMock).toHaveBeenCalledWith(
      '~\\.liuruyan-dev\\agents\\default\\sessions\\sess-paseo\\transcript.jsonl',
    )
  })

  it('keeps only rename/delete hover icons and exposes path copy & open via RoundtableList right-click menu', async () => {
    getSessionStoragePathMock.mockResolvedValue({
      session_id: 'collab-room-1',
      session_dir: '~\\.liuruyan-dev\\council\\rooms\\collab-room-1\\sessions\\collab-room-1',
      dir_exists: true,
      transcript_path: '~\\.liuruyan-dev\\council\\rooms\\collab-room-1\\sessions\\collab-room-1\\transcript.jsonl',
      transcript_exists: true,
      session_meta_path: '~\\.liuruyan-dev\\council\\rooms\\collab-room-1\\sessions\\collab-room-1\\session.json',
      meta_exists: true,
      primary_path: '~\\.liuruyan-dev\\council\\rooms\\collab-room-1\\sessions\\collab-room-1\\transcript.jsonl',
    })
    // 模拟 Web 端 revealLocalFile 返回 false，验证自动回落到后端 openSessionFolder
    revealLocalFileMock.mockResolvedValueOnce(false)
    openSessionFolderMock.mockResolvedValueOnce({
      success: true,
      path: '~\\.liuruyan-dev\\council\\rooms\\collab-room-1\\sessions\\collab-room-1',
    })

    const onOpenCollab = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const prevOffsetParentDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
      configurable: true,
      get() {
        return document.body
      },
    })
    const root = createRoot(host)
    dispose = () => {
      act(() => root.unmount())
      host.remove()
      if (prevOffsetParentDesc) {
        Object.defineProperty(HTMLElement.prototype, 'offsetParent', prevOffsetParentDesc)
      } else {
        delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetParent
      }
    }

    await act(async () => {
      root.render(
        <RoundtableList
          agents={SAMPLE_AGENTS}
          onOpenCollab={onOpenCollab}
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    const card = host.querySelector<HTMLDivElement>('.roundtable-card')!
    expect(card).toBeTruthy()
    expect(card.querySelectorAll('.roundtable-card-actions button').length).toBe(2)

    // 右键卡片 → 复制对话记录路径
    act(() => {
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 90 }))
    })
    const copyTranscriptItem = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.session-context-menu button'),
    ).find((b) => b.textContent?.includes('复制对话记录路径'))!
    await act(async () => {
      copyTranscriptItem.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenLastCalledWith(
      '~\\.liuruyan-dev\\council\\rooms\\collab-room-1\\sessions\\collab-room-1\\transcript.jsonl',
    )
    expect(onOpenCollab).not.toHaveBeenCalled()

    // 右键卡片 → 复制会话目录路径
    act(() => {
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 90 }))
    })
    const copyDirItem = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.session-context-menu button'),
    ).find((b) => b.textContent?.includes('复制会话目录路径'))!
    await act(async () => {
      copyDirItem.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenLastCalledWith(
      '~\\.liuruyan-dev\\council\\rooms\\collab-room-1\\sessions\\collab-room-1',
    )

    // 右键卡片 → 打开会话目录（Web 回落到 openSessionFolder）
    act(() => {
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 90 }))
    })
    const openItem = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.session-context-menu button'),
    ).find((b) => b.textContent?.includes('打开会话目录'))!
    await act(async () => {
      openItem.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(openSessionFolderMock).toHaveBeenCalledWith('collab-room-1')
  })
})
