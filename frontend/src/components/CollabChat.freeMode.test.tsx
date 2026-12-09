// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, SceneInfo } from '../api/chat'
import { CollabChat } from './CollabChat'
import { COLLAB_UI_TEXT } from './collabUiText'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (!HTMLElement.prototype.scrollTo) {
  HTMLElement.prototype.scrollTo = vi.fn()
}

vi.mock('./ToastSystem', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}))

vi.mock('./ConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(true), dialog: null }),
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
  vi.clearAllMocks()
})

function renderCollab(scene: SceneInfo) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  dispose = () => {
    act(() => root.unmount())
    container.remove()
  }
  act(() => {
    root.render(<CollabChat scene={scene} agents={AGENTS} embedded />)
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
})
