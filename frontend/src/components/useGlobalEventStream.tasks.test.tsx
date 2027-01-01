// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { subscribeTasksChanged, useTasksStore } from '../stores/tasksStore'

let capturedHandler: ((ev: Record<string, unknown>) => void) | null = null

vi.mock('../lib/eventSocket', () => ({
  subscribeEventChannel: vi.fn((_channel: string, handler: (ev: Record<string, unknown>) => void) => {
    capturedHandler = handler
    return () => {
      capturedHandler = null
    }
  }),
}))

vi.mock('./ToastSystem', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}))

import { useGlobalEventStream } from './useGlobalEventStream'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
let root: Root | null = null

function Harness() {
  useGlobalEventStream([])
  return null
}

beforeEach(() => {
  capturedHandler = null
  useTasksStore.setState({
    tasksBySession: {},
    lastFetchAt: {},
    allDoneAt: {},
    collapsedBySession: {},
    dockHandoff: {},
    accessOrder: [],
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => {
    root!.render(<Harness />)
  })
})

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
  }
  host?.remove()
  host = null
  root = null
})

describe('useGlobalEventStream tasks_changed snapshot handling', () => {
  it('writes inline tasks snapshot directly to tasksStore without triggering HTTP refetch', () => {
    const refetchSpy = vi.fn()
    const dispose = subscribeTasksChanged('sid-ws', refetchSpy)
    try {
      expect(capturedHandler).toBeTypeOf('function')
      act(() => {
        capturedHandler!({
          event_id: 'ev-snap-1',
          type: 'tasks_changed',
          session_id: 'sid-ws',
          payload: {
            action: 'sync',
            tasks: [
              { id: '1', title: '步骤 1', status: 'completed', position: 0, created_at: 10, updated_at: 20 },
              { id: '2', title: '步骤 2', status: 'completed', position: 1, created_at: 10, updated_at: 30 },
            ],
          },
        })
      })

      expect(refetchSpy).not.toHaveBeenCalled()
      const tasks = useTasksStore.getState().getTasks('sid-ws')
      expect(tasks.map((t) => [t.title, t.status])).toEqual([
        ['步骤 1', 'completed'],
        ['步骤 2', 'completed'],
      ])
    } finally {
      dispose()
    }
  })

  it('falls back to notifyTasksChanged when tasks snapshot is omitted (legacy or broadcast clear)', () => {
    const refetchSpy = vi.fn()
    const dispose = subscribeTasksChanged('sid-legacy', refetchSpy)
    try {
      act(() => {
        capturedHandler!({
          event_id: 'ev-legacy-1',
          type: 'tasks_changed',
          session_id: 'sid-legacy',
          payload: { action: 'sync' },
        })
      })
      expect(refetchSpy).toHaveBeenCalledTimes(1)

      act(() => {
        capturedHandler!({
          event_id: 'ev-broadcast-1',
          type: 'tasks_changed',
          session_id: '',
          payload: { action: 'clear' },
        })
      })
      expect(refetchSpy).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
    }
  })
})
