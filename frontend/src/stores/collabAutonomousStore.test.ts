import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CollabRunView } from '../api/collabRuns'

const unsubSpy = vi.fn()
const subscribeSpy = vi.fn(() => unsubSpy)
const getCollabRunSpy = vi.fn()

vi.mock('../lib/eventSocket', () => ({
  subscribeEventChannel: (...args: unknown[]) => subscribeSpy(...args),
}))

vi.mock('../api/collabRuns', async () => {
  const actual = await vi.importActual<typeof import('../api/collabRuns')>('../api/collabRuns')
  return {
    ...actual,
    getCollabRun: (...args: unknown[]) => getCollabRunSpy(...args),
  }
})

import {
  attachAutonomousRunSocket,
  resetAutonomousSocketsForTesting,
  useCollabAutonomousStore,
} from './collabAutonomousStore'

function makeRunView(overrides: Partial<CollabRunView> = {}): CollabRunView {
  return {
    run_id: 'run_finish_race',
    goal: 'test finish settle',
    lead_id: 'lead',
    phase: 'completed',
    plugin_name: 'work_collab',
    permission_mode: 'auto',
    final_summary: 'done',
    deliverable_artifacts: [],
    last_seq: 21,
    last_seen_seq: 0,
    unread_milestones: 0,
    since_last_seen: [],
    members: [
      {
        agent_id: 'lead',
        name: '如烟大帝',
        role: '',
        is_lead: true,
        can_ask_user: true,
        status: 'idle',
        paused_by_user: false,
        note: '已完成最终交付',
        last_reply: null,
        last_error: null,
        waiting_for: null,
        waiting_mode: null,
        waiting_reason: null,
        usage: {
          input_tokens: 1000,
          cached_input_tokens: 800,
          output_tokens: 200,
          total_tokens: 1200,
          budget_tokens: 400,
          cache_hit_rate: 0.8,
          wakes: 2,
        },
        model: 'gpt-6.3-astra',
        tool_calls_count: 5,
      },
      {
        agent_id: 'acp_codex',
        name: 'Codex',
        role: '',
        is_lead: false,
        can_ask_user: false,
        status: 'running',
        paused_by_user: false,
        note: '已完成 T01',
        last_reply: null,
        last_error: null,
        waiting_for: null,
        waiting_mode: null,
        waiting_reason: null,
        usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          budget_tokens: 0,
          cache_hit_rate: 0,
          wakes: 1,
        },
        model: null,
        tool_calls_count: 22,
      },
    ],
    tasks: [],
    artifacts: [],
    recent_events: [],
    usage: {
      total: {
        input_tokens: 1000,
        cached_input_tokens: 800,
        output_tokens: 200,
        total_tokens: 1200,
        budget_tokens: 400,
        cache_hit_rate: 0.8,
        wakes: 3,
      },
      limits: {
        max_budget_tokens: 1500000,
        warn_ratio: 0.8,
        max_wakes: 80,
        max_concurrent: 3,
        max_wall_seconds: 1800,
      },
      elapsed_seconds: 12,
      active_seconds: 12,
      warn_emitted: false,
      exhausted_reason: null,
    },
    pending_decision: null,
    ...overrides,
  } as CollabRunView
}

describe('collabAutonomousStore terminal settle behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    unsubSpy.mockClear()
    subscribeSpy.mockClear()
    getCollabRunSpy.mockReset()
    resetAutonomousSocketsForTesting()
  })

  afterEach(() => {
    resetAutonomousSocketsForTesting()
    vi.useRealTimers()
  })

  it('keeps socket subscribed after completed until running sibling members settle to idle with final usage', async () => {
    const scopeKey = 'scene_1'
    useCollabAutonomousStore.getState().ensureScope(scopeKey)
    attachAutonomousRunSocket(scopeKey, 'run_finish_race')

    const settlingView = makeRunView()
    const settledView = makeRunView({
      last_seq: 24,
      members: [
        settlingView.members[0],
        {
          ...settlingView.members[1],
          status: 'idle',
          model: 'gpt-6.3-astra',
          usage: {
            input_tokens: 50000,
            cached_input_tokens: 45000,
            output_tokens: 800,
            total_tokens: 50800,
            budget_tokens: 15000,
            cache_hit_rate: 0.9,
            wakes: 1,
          },
        },
      ],
    })

    // First refresh sees phase=completed while Codex is still winding down (status='running')
    getCollabRunSpy.mockResolvedValueOnce(settlingView)
    await useCollabAutonomousStore.getState().refreshRun(scopeKey, 'run_finish_race')
    expect(unsubSpy).not.toHaveBeenCalled()

    // Fallback refresh catches final idle status + settled usage, then detaches cleanly
    getCollabRunSpy.mockResolvedValueOnce(settledView)
    await vi.advanceTimersByTimeAsync(1600)

    const finalRun = useCollabAutonomousStore.getState().scopes[scopeKey]?.run
    const codex = finalRun?.members.find((m) => m.agent_id === 'acp_codex')
    expect(codex?.status).toBe('idle')
    expect(codex?.model).toBe('gpt-6.3-astra')
    expect(codex?.usage.input_tokens).toBe(50000)
    expect(unsubSpy).toHaveBeenCalledTimes(1)
  })
})
