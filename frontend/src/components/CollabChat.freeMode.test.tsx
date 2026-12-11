// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, SceneInfo } from '../api/chat'
import { CollabChat } from './CollabChat'
import { COLLAB_UI_TEXT } from './collabUiText'
import { useCollabStreamStore } from '../stores/collabStreamStore'

const mockDismissCollabScene = vi.fn().mockResolvedValue(undefined)
const mockConfirm = vi.fn().mockResolvedValue(true)

vi.mock('../api/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/chat')>()
  return {
    ...actual,
    dismissCollabScene: (...args: Parameters<typeof actual.dismissCollabScene>) => mockDismissCollabScene(...args),
    getSession: vi.fn().mockResolvedValue({ messages: [] }),
    listModels: vi.fn().mockResolvedValue({ custom_models_display: [] }),
  }
})

vi.mock('../api/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/providers')>()
  return {
    ...actual,
    getActiveModel: vi.fn().mockResolvedValue({ provider_id: 'openai', model: 'gpt-4o' }),
  }
})

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (!HTMLElement.prototype.scrollTo) {
  HTMLElement.prototype.scrollTo = vi.fn()
}

vi.mock('./ToastSystem', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}))

vi.mock('./ConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => mockConfirm(...args), dialog: null }),
}))

const AGENTS: Agent[] = [
  { id: 'ruyan', name: '如烟大帝', avatar: '' },
  { id: 'fenglang', name: '风浪', avatar: '' },
]

function makeScene(sceneType: string): SceneInfo {
  return {
    id: `scene-${sceneType}`,
    scene_type: sceneType,
    participants: ['ruyan', 'fenglang'],
    phase: 'opening',
    current_turn: 1,
    created_at: '2026-12-08T10:00:00Z',
    updated_at: '2026-12-08T10:00:00Z',
  }
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  useCollabStreamStore.setState({ buckets: {} })
  mockDismissCollabScene.mockReset().mockResolvedValue(undefined)
  mockConfirm.mockReset().mockResolvedValue(true)
  vi.clearAllMocks()
})

function renderCollab(
  scene: SceneInfo,
  options?: { embedded?: boolean; existingSessionId?: string; onDismissed?: (sid?: string, scId?: string) => void },
) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  dispose = () => {
    act(() => root.unmount())
    container.remove()
  }
  act(() => {
    root.render(
      <CollabChat
        scene={scene}
        agents={AGENTS}
        embedded={options?.embedded ?? true}
        existingSessionId={options?.existingSessionId}
        onDismissed={options?.onDismissed}
      />,
    )
  })
  return container
}

describe('CollabChat free mode vs narrative scene UI', () => {
  it('hides the 4-stage phase progress track and uses free placeholder in free mode', () => {
    const container = renderCollab(makeScene('free'))

    expect(container.querySelector('.collab-phase-track')).toBeNull()
    const textarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement | null
    expect(textarea).not.toBeNull()
    expect(textarea?.placeholder).toBe(COLLAB_UI_TEXT.freeInputPlaceholder)
  })

  it('keeps the 4-stage phase progress track and phase placeholder in narrative scenes', () => {
    const container = renderCollab(makeScene('cooperation'))

    const track = container.querySelector('.collab-phase-track')
    expect(track).not.toBeNull()
    expect(track?.textContent).toContain('开场')
    const textarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement | null
    expect(textarea?.placeholder).toBe('对 开场 阶段说点什么...')
  })

  it('hides duplicate header dismiss trash button in embedded roundtable mode', () => {
    const container = renderCollab(makeScene('free'), {
      embedded: true,
      existingSessionId: 'collab-sess-embedded',
    })

    expect(container.querySelector('.collab-header-actions')).toBeNull()
    expect(container.querySelector('.collab-icon-btn.is-danger')).toBeNull()
  })

  it('requires confirmation and clears stream bucket when dismissing in modal mode', async () => {
    const onDismissed = vi.fn()
    const scene = makeScene('free')
    useCollabStreamStore.getState().setBubbles('collab-sess-modal', [
      {
        id: 'b-1',
        agentId: '__user__',
        agentName: '我',
        avatar: '我',
        content: '旧消息',
        isStreaming: false,
        segments: [],
        chainExpanded: false,
      },
    ])
    useCollabStreamStore.getState().setHasSession('collab-sess-modal', true)

    renderCollab(scene, {
      embedded: false,
      existingSessionId: 'collab-sess-modal',
      onDismissed,
    })

    const dismissBtn = document.body.querySelector('.collab-icon-btn.is-danger') as HTMLButtonElement | null
    expect(dismissBtn).not.toBeNull()

    // 取消确认：不删后端、不清理 bucket
    mockConfirm.mockResolvedValueOnce(false)
    await act(async () => {
      dismissBtn!.click()
      await Promise.resolve()
    })
    expect(mockDismissCollabScene).not.toHaveBeenCalled()
    expect(useCollabStreamStore.getState().buckets['collab-sess-modal']).toBeDefined()
    expect(onDismissed).not.toHaveBeenCalled()

    // 确认解散：清理 bucket、调用后端解散并回调 onDismissed
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => {
      dismissBtn!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mockDismissCollabScene).toHaveBeenCalledWith(scene.id)
    expect(useCollabStreamStore.getState().buckets['collab-sess-modal']).toBeUndefined()
    expect(onDismissed).toHaveBeenCalledWith('collab-sess-modal', scene.id)
  })
})
