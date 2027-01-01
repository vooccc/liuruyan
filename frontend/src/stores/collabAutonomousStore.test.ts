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

  it('clears stale stalled_members on live recovery without per-token refreshes, rejects stale in-flight snapshots, and isolates across runs', async () => {
    const scopeKey = 'scene_stall_sync'
    const handlersByChannel = new Map<string, (ev: Record<string, unknown>) => void>()
    subscribeSpy.mockImplementation((...args: unknown[]) => {
      const channel = String(args[0] || '')
      const handler = args[1] as (ev: Record<string, unknown>) => void
      handlersByChannel.set(channel, handler)
      return () => {
        if (handlersByChannel.get(channel) === handler) {
          handlersByChannel.delete(channel)
        }
        unsubSpy()
      }
    })

    const stalledEntry = {
      agent_id: 'acp_codex',
      name: 'Codex',
      wake: 2,
      stall_generation: 0,
      idle_seconds: 125,
      pending_tools_count: 1,
      pending_tool_names: ['execute_command'],
      has_text_output: true,
      reason: '正文已输出，仍有 1 个外部工具未结束',
    }

    const baseRunningView = makeRunView({
      run_id: 'run_stall_1',
      phase: 'running',
      stalled_members: [],
    })
    const stalledView = makeRunView({
      run_id: 'run_stall_1',
      phase: 'running',
      stalled_members: [stalledEntry],
    })

    getCollabRunSpy.mockResolvedValueOnce(baseRunningView)
    await useCollabAutonomousStore.getState().selectRun(scopeKey, 'run_stall_1')
    const emitRun1 = handlersByChannel.get('collab:run_stall_1')
    expect(emitRun1).toBeTruthy()

    // 1) member.no_progress triggers debounced refresh and surfaces stall
    getCollabRunSpy.mockResolvedValueOnce(stalledView)
    emitRun1!({ type: 'member.no_progress', actor_id: 'acp_codex', seq: 21, data: { stall_generation: 0 }, ephemeral: true })
    await vi.advanceTimersByTimeAsync(150)
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.run?.stalled_members).toHaveLength(1)

    // 2) Non-progress stream (usage_tick / empty text) does NOT clear stall or refresh
    const loadsBeforeNonProgress = getCollabRunSpy.mock.calls.length
    emitRun1!({ type: 'member.streaming', actor_id: 'acp_codex', seq: 21, data: { kind: 'usage_tick' }, ephemeral: true })
    emitRun1!({ type: 'member.streaming', actor_id: 'acp_codex', seq: 21, data: { kind: 'text', text: '' }, ephemeral: true })
    await vi.advanceTimersByTimeAsync(500)
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.run?.stalled_members).toHaveLength(1)
    expect(getCollabRunSpy.mock.calls.length).toBe(loadsBeforeNonProgress)

    // 3) Live progress streaming clears stalled_members immediately, triggers at most 1 transition refresh,
    //    and subsequent streaming tokens trigger 0 additional refreshes.
    const loadsBeforeResume = getCollabRunSpy.mock.calls.length
    getCollabRunSpy.mockResolvedValueOnce(baseRunningView)
    emitRun1!({ type: 'member.streaming', actor_id: 'acp_codex', seq: 21, data: { kind: 'text', text: 'resumed ' }, ephemeral: true })
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.run?.stalled_members).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(getCollabRunSpy.mock.calls.length).toBe(loadsBeforeResume + 1)

    for (let i = 0; i < 20; i += 1) {
      emitRun1!({ type: 'member.streaming', actor_id: 'acp_codex', seq: 21, data: { kind: 'text', text: `tok${i} ` }, ephemeral: true })
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(getCollabRunSpy.mock.calls.length).toBe(loadsBeforeResume + 1)
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.memberLive.acp_codex?.text).toContain('tok19')

    // 4) Stale in-flight refresh started BEFORE live recovery cannot resurrect cleared stall
    let resolveStale!: (v: CollabRunView) => void
    getCollabRunSpy.mockImplementationOnce(
      () =>
        new Promise<CollabRunView>((resolve) => {
          resolveStale = resolve
        }),
    )
    emitRun1!({ type: 'member.no_progress', actor_id: 'acp_codex', seq: 21, data: { stall_generation: 1 }, ephemeral: true })
    await vi.advanceTimersByTimeAsync(110) // starts in-flight HTTP GET while still stalled
    // Member resumes BEFORE stale HTTP response resolves
    getCollabRunSpy.mockResolvedValueOnce(baseRunningView)
    emitRun1!({ type: 'member.streaming', actor_id: 'acp_codex', seq: 21, data: { kind: 'text', text: 'recovered' }, ephemeral: true })
    resolveStale(
      makeRunView({
        run_id: 'run_stall_1',
        phase: 'running',
        stalled_members: [{ ...stalledEntry, stall_generation: 1 }],
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.run?.stalled_members).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.run?.stalled_members).toEqual([])

    // 5) Cross-run isolation: switching to run_stall_2 detaches run_stall_1 and drops delayed run_stall_1 events
    const run2View = makeRunView({
      run_id: 'run_stall_2',
      phase: 'running',
      stalled_members: [stalledEntry],
    })
    getCollabRunSpy.mockResolvedValueOnce(run2View)
    await useCollabAutonomousStore.getState().selectRun(scopeKey, 'run_stall_2')
    expect(handlersByChannel.has('collab:run_stall_1')).toBe(false)
    // Even if a stray run_1 event callback fires directly, run_2's state must not be mutated
    emitRun1!({ type: 'member.streaming', actor_id: 'acp_codex', seq: 21, data: { kind: 'text', text: 'from-run-1' }, ephemeral: true })
    await vi.advanceTimersByTimeAsync(200)
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.activeRunId).toBe('run_stall_2')
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.run?.stalled_members).toHaveLength(1)
    expect(useCollabAutonomousStore.getState().scopes[scopeKey]?.memberLive.acp_codex).toBeUndefined()
  })
})
