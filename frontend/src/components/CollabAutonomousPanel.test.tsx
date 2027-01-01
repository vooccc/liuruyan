// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const getCollabRunArtifactTextMock = vi.fn<
  (runId: string, name: string) => Promise<string>
>(async (_runId, name) => `# Content of ${name}`)

vi.mock('../api/collabRuns', async () => {
  const actual = await vi.importActual<typeof import('../api/collabRuns')>('../api/collabRuns')
  return {
    ...actual,
    getCollabRunArtifactText: (runId: string, name: string) =>
      getCollabRunArtifactTextMock(runId, name),
  }
})

import CollabAutonomousPanel from './CollabAutonomousPanel'
import { formatMeaningfulDuration, presentToolSteps, summarizeWakeProcess } from './collabToolPresenter'
import type { CollabMemberTraceResponse, CollabRunView } from '../api/collabRuns'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

function makeRun(overrides?: Partial<CollabRunView>): CollabRunView {
  return {
    run_id: 'run_demo_1',
    scene_id: 'scene_1',
    session_id: 'sess_1',
    goal: '制定商业化定价方案',
    lead_id: 'liuruyan',
    plugin_name: 'work_collab',
    phase: 'waiting_user',
    phase_label: '等你拍板',
    headline: '柳如烟 等待你拍板：个人版是否允许 2 人协作？',
    needs_user_attention: true,
    pause_reason: null,
    final_summary: null,
    deliverable_artifacts: [],
    last_seq: 12,
    last_seen_seq: 8,
    unread_milestones: 2,
    created_at: 1700000000,
    updated_at: 1700000120,
    counts: {
      members_total: 2,
      tasks_total: 2,
      tasks_completed: 1,
      artifacts_total: 1,
      running: 0,
      waiting_peer: 1,
      waiting_user: 1,
      idle: 0,
      paused: 0,
      failed: 0,
    },
    members: [
      {
        agent_id: 'liuruyan',
        name: '柳如烟',
        role: '主理人',
        model: 'hy4flash-free',
        is_lead: true,
        status: 'waiting_user',
        status_label: '等你拍板',
        note: '等待确认个人版名额',
        latest_action: '等待确认个人版名额',
        tool_calls_count: 3,
        active_tool: null,
        last_reply: '',
        paused_by_user: false,
        wait: null,
        tasks: [],
        usage: {
          input_tokens: 10000,
          cached_input_tokens: 8500,
          output_tokens: 400,
          total_tokens: 10400,
          budget_tokens: 3600,
          cache_hit_rate: 0.85,
          wakes: 2,
        },
        last_active_at: 1700000120,
      },
      {
        agent_id: 'fenglang',
        name: '风浪',
        role: '商业分析',
        model: 'sn-sensenova-6-9-flash',
        is_lead: false,
        status: 'waiting_peer',
        status_label: '等待同伴',
        note: '等报价表',
        latest_action: '已完成 T01 · competitors.md',
        tool_calls_count: 8,
        active_tool: null,
        last_reply: '',
        paused_by_user: false,
        wait: {
          pending: ['liuruyan'],
          pending_labels: ['柳如烟'],
          mode: 'all',
          reason: '等待交叉验证',
        },
        tasks: [],
        usage: {
          input_tokens: 4000,
          cached_input_tokens: 3000,
          output_tokens: 200,
          total_tokens: 4200,
          budget_tokens: 1800,
          cache_hit_rate: 0.75,
          wakes: 1,
        },
        last_active_at: 1700000100,
      },
    ],
    tasks: [
      {
        id: 'T01',
        title: '竞品报价核对',
        description: '',
        status: 'completed',
        owner_id: 'fenglang',
        owner_name: '风浪',
        created_by: 'liuruyan',
        depends_on: [],
        waiting_on: [],
        artifact_refs: ['competitors.md'],
        required: true,
        note: '已完成 6 家报价整理',
        updated_at: 1700000110,
      },
    ],
    work_groups: [
      {
        id: 'T01',
        title: '竞品报价核对',
        description: '',
        status: 'completed',
        owner_id: 'fenglang',
        owner_name: '风浪',
        created_by: 'liuruyan',
        depends_on: [],
        waiting_on: [],
        artifact_refs: ['competitors.md'],
        required: true,
        note: '已完成 6 家报价整理',
        updated_at: 1700000110,
      },
    ],
    artifacts: [
      {
        name: 'competitors.md',
        owner_id: 'fenglang',
        version: 1,
        summary: '6家竞品报价',
        size_bytes: 256,
        content_type: 'text/markdown',
        updated_at: 1700000110,
        updated_by: 'fenglang',
      },
    ],
    links: [
      {
        from_id: 'fenglang',
        from_name: '风浪',
        to_id: 'liuruyan',
        to_name: '柳如烟',
        kind: 'artifact',
        label: '交付 competitors.md',
        ts: 1700000115,
        active: false,
      },
    ],
    pending_decision: {
      id: 'dec_1',
      asked_by: 'liuruyan',
      question: '个人版是否允许 2 人协作？',
      options: ['允许2人', '仅限单人'],
      created_at: 1700000120,
    },
    since_last_seen: [
      {
        seq: 11,
        type: 'artifact.written',
        category: 'artifact',
        ts: 1700000110,
        actor_id: 'fenglang',
        actor_name: '风浪',
        title: '风浪 共享制品「competitors.md」v1',
        detail: '6家竞品报价',
        data: {},
      },
    ],
    timeline: [
      {
        seq: 11,
        type: 'artifact.written',
        category: 'artifact',
        ts: 1700000110,
        actor_id: 'fenglang',
        actor_name: '风浪',
        title: '风浪 共享制品「competitors.md」v1',
        detail: '6家竞品报价',
        data: {},
      },
    ],
    usage: {
      limits: {
        max_budget_tokens: 1500000,
        warn_ratio: 0.8,
        max_wakes: 80,
        max_concurrent: 3,
        max_wall_seconds: 1800,
      },
      total: {
        input_tokens: 14000,
        cached_input_tokens: 11500,
        output_tokens: 600,
        total_tokens: 14600,
        budget_tokens: 5400,
        cache_hit_rate: 0.8214,
        wakes: 3,
      },
      started_at: 1700000000,
      warn_emitted: false,
      exhausted_reason: null,
      elapsed_seconds: 120,
    },
    ...overrides,
  }
}

describe('CollabAutonomousPanel (Mission Control)', () => {
  let container: HTMLDivElement | null = null

  afterEach(() => {
    container?.remove()
    container = null
    getCollabRunArtifactTextMock.mockReset()
    getCollabRunArtifactTextMock.mockImplementation(async (_runId, name) => `# Content of ${name}`)
  })

  it('renders collapsed live banner with unread milestones and expands on click', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onToggleExpanded = vi.fn()

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={makeRun()}
          expanded={false}
          onToggleExpanded={onToggleExpanded}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const banner = container.querySelector('[data-testid="collab-auto-banner"]')
    expect(banner).toBeTruthy()
    expect(banner?.textContent).toContain('等你拍板')
    expect(banner?.textContent).toContain('你离开后 2')
    expect(banner?.textContent).toContain('KV 82%')

    const expandBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看并处理'),
    )
    expect(expandBtn).toBeTruthy()
    await act(async () => {
      expandBtn?.click()
    })
    expect(onToggleExpanded).toHaveBeenCalledWith(true)
    await act(async () => {
      root.unmount()
    })
  })

  it('inspects per-member tool trace, submits decision, and sends unified command bar message', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onSubmitDecision = vi.fn(async () => {})
    const onSendInterjection = vi.fn(async () => {})
    const onMarkSeen = vi.fn(async () => {})
    const onLoadMemberTrace = vi.fn(async () => {})

    const fenglangTrace: CollabMemberTraceResponse = {
      run_id: 'run_demo_1',
      agent_id: 'fenglang',
      name: '风浪',
      status: 'waiting_peer',
      tool_calls_count: 1,
      active_wake: null,
      entries: [
        { kind: 'wake_start', wake: 1, ts: 1700000010, trigger: '柳如烟: 请做竞品报价调研' },
        {
          kind: 'tool_call',
          wake: 1,
          tool_use_id: 'tc_9',
          name: 'web_search',
          args_preview: '第三方客户端 pricing 2026',
          args: { query: '第三方客户端 pricing 2026' },
          ts: 1700000020,
        },
        {
          kind: 'tool_result',
          wake: 1,
          tool_use_id: 'tc_9',
          name: 'web_search',
          result_preview: '第三方客户端 Plus 19.9/mo',
          is_error: false,
          duration_ms: 1200,
          ts: 1700000021,
        },
        {
          kind: 'wake_end',
          wake: 1,
          ts: 1700000100,
          duration_ms: 90000,
          status: 'idle',
          text: '已完成 6 家竞品定价调研。',
        },
      ],
    }

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={makeRun()}
          expanded={true}
          memberTraces={{ fenglang: fenglangTrace }}
          onToggleExpanded={vi.fn()}
          onLoadMemberTrace={onLoadMemberTrace}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={onSendInterjection}
          onSubmitDecision={onSubmitDecision}
          onMarkSeen={onMarkSeen}
        />,
      )
    })

    // Click fenglang seat card to inspect their live workstation & grouped semantic tool timeline
    const fenglangSeat = container.querySelector('[data-testid="mc-seat-fenglang"]') as HTMLButtonElement | null
    expect(fenglangSeat).toBeTruthy()
    await act(async () => {
      fenglangSeat?.click()
    })

    const inspector = container.querySelector('[data-testid="mc-inspector"]')
    // Completed wake defaults to collapsed summary pill so prose appears immediately
    expect(inspector?.textContent).toContain('执行 1 步')
    expect(inspector?.textContent).toContain('已完成 6 家竞品定价调研')

    // Expanding process pill reveals semantic Chinese verb + native display summary + duration (>=300ms)
    const toggleBtn = container.querySelector('[data-testid="mc-wake-steps-toggle-1"]') as HTMLButtonElement | null
    expect(toggleBtn).toBeTruthy()
    await act(async () => {
      toggleBtn?.click()
    })
    expect(inspector?.textContent).toContain('联网检索')
    expect(inspector?.textContent).toContain('第三方客户端 pricing 2026')
    expect(inspector?.textContent).toContain('1.2s')

    // Click decision option button
    const optBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '允许2人',
    )
    expect(optBtn).toBeTruthy()
    await act(async () => {
      optBtn?.click()
    })
    expect(onSubmitDecision).toHaveBeenCalledWith('允许2人', 'dec_1')

    // Click unread button opens "Since you left" digest without auto-clearing unread!
    const unreadToggle = container.querySelector('[data-testid="mc-unread-toggle"]') as HTMLButtonElement | null
    expect(unreadToggle).toBeTruthy()
    await act(async () => {
      unreadToggle?.click()
    })
    expect(onMarkSeen).toHaveBeenCalledTimes(0)
    const digest = container.querySelector('[data-testid="mc-unread-digest"]')
    expect(digest).toBeTruthy()
    expect(digest?.textContent).toContain('你离开后 · 2 项更新')
    expect(digest?.textContent).toContain('风浪 共享制品「competitors.md」v1')

    // Click explicit mark seen button inside digest
    const seenBtn = container.querySelector('[data-testid="mc-mark-seen-btn"]') as HTMLButtonElement | null
    expect(seenBtn).toBeTruthy()
    await act(async () => {
      seenBtn?.click()
    })
    expect(onMarkSeen).toHaveBeenCalledTimes(1)

    // Send unified bottom command bar message
    const input = container.querySelector('.mc-command-input') as HTMLInputElement
    expect(input).toBeTruthy()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, '补充企业版合规清单')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendBtn = container.querySelector('.mc-send-btn') as HTMLButtonElement
    await act(async () => {
      sendBtn?.click()
    })
    expect(onSendInterjection).toHaveBeenCalledWith('补充企业版合规清单', null)

    await act(async () => {
      root.unmount()
    })
  })

  it('offers top-up and unlimited budget resume buttons when paused on budget limit', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onResumeRun = vi.fn(async () => {})

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={makeRun({
            phase: 'paused',
            phase_label: '已暂停',
            pause_reason: 'KV加权预算已达上限 (424,988/400,000 tokens)',
            headline: '已暂停：KV加权预算已达上限 (424,988/400,000 tokens)',
            pending_decision: null,
            usage: {
              limits: {
                max_budget_tokens: 400000,
                warn_ratio: 0.8,
                max_wakes: 80,
                max_concurrent: 3,
                max_wall_seconds: 1800,
              },
              total: {
                input_tokens: 927145,
                cached_input_tokens: 650240,
                output_tokens: 18035,
                total_tokens: 945180,
                budget_tokens: 424988,
                cache_hit_rate: 0.7013,
                wakes: 3,
              },
              started_at: 1700000000,
              warn_emitted: false,
              exhausted_reason: 'KV加权预算已达上限 (424,988/400,000 tokens)',
              elapsed_seconds: 181,
            },
          })}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={onResumeRun}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const topUpBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('续 500K 继续'),
    )
    const unlimitedBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('不限 Token'),
    )
    expect(container.querySelector('[data-testid="mc-bottom-recovery-bar"]')).toBeTruthy()
    expect(topUpBtn).toBeTruthy()
    expect(unlimitedBtn).toBeTruthy()

    // Top `···` menu MUST expose the exact same explicit "+500K" label & payload as the bottom recovery bar
    const moreBtn = container.querySelector('.mc-more-wrap > button') as HTMLButtonElement | null
    await act(async () => {
      moreBtn?.click()
    })
    const topMenuResumeBtn = Array.from(container.querySelectorAll('.mc-pop-action')).find((b) =>
      b.textContent?.includes('续 500K 继续'),
    ) as HTMLButtonElement | undefined
    expect(topMenuResumeBtn).toBeTruthy()
    await act(async () => {
      moreBtn?.click()
    })

    await act(async () => {
      topUpBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledWith({ add_budget_tokens: 500000 })

    // Unlimited budget requires an explicit confirmation step to prevent accidental cap removal
    await act(async () => {
      unlimitedBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledTimes(1)
    const cancelUnlimitedBtn = container.querySelector('.confirm-btn.cancel') as HTMLButtonElement | null
    expect(cancelUnlimitedBtn).toBeTruthy()
    await act(async () => {
      cancelUnlimitedBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledTimes(1)

    await act(async () => {
      unlimitedBtn?.click()
    })
    const confirmUnlimitedBtn = container.querySelector('.confirm-btn.warning') as HTMLButtonElement | null
    expect(confirmUnlimitedBtn).toBeTruthy()
    await act(async () => {
      confirmUnlimitedBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledWith({ unlimited_tokens: true })

    // Interjecting while paused shows a clear "queued while paused" notice instead of implying auto-resume
    const pausedInput = container.querySelector('.mc-command-input') as HTMLInputElement
    expect(pausedInput.placeholder).toContain('暂存补充指令')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(pausedInput, '怎么断了')
      pausedInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const pausedSendBtn = container.querySelector('.mc-send-btn') as HTMLButtonElement
    await act(async () => {
      pausedSendBtn.click()
    })
    const queuedNotice = container.querySelector('[data-testid="mc-interject-queued-notice"]')
    expect(queuedNotice).toBeTruthy()
    expect(queuedNotice?.textContent).toContain('指令已暂存')

    // Server-authoritative queued receipt: even when starting from `completed`, returning { queuedWhilePaused: true }
    // surfaces `mc-interject-queued-notice` accurately!
    const onSendCompletedQueued = vi.fn(async () => ({ queuedWhilePaused: true }))
    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={makeRun({
            phase: 'completed',
            phase_label: '已交付',
            pending_decision: null,
            final_summary: '第一轮交付完毕',
          })}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={onSendCompletedQueued}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })
    const completedInput = container.querySelector('.mc-command-input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(completedInput, '预算刚满时追问')
      completedInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      (container!.querySelector('.mc-send-btn') as HTMLButtonElement).click()
    })
    expect(container.querySelector('[data-testid="mc-interject-queued-notice"]')?.textContent).toContain('指令已暂存')

    await act(async () => {
      root.unmount()
    })
  })

  it('supports quiet completed delivery hero card, elastic right drawer resizer, and full-width maximize reading', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={makeRun({
            phase: 'completed',
            phase_label: '已交付',
            pending_decision: null,
            final_summary: '## 核心结论\n商业化路线已收敛完成。',
            deliverable_artifacts: ['competitors.md'],
          })}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // Default completed state keeps single-column Delivery Hero Card clean (drawer closed)
    expect(container.querySelector('[data-testid="collab-auto-delivery-card"]')?.textContent).toContain(
      '商业化路线已收敛完成',
    )
    expect(container.querySelector('[data-testid="mc-split-resizer"]')).toBeNull()

    // Opening Delegation drawer reveals split resizer & elastic right pane
    const delTab = Array.from(container.querySelectorAll('[role="tab"]')).find((b) =>
      b.textContent?.includes('分工'),
    ) as HTMLButtonElement | undefined
    expect(delTab).toBeTruthy()
    await act(async () => {
      delTab?.click()
    })
    expect(container.querySelector('[data-testid="mc-split-resizer"]')).toBeTruthy()

    // Toggle full-width maximize reading hides left flow & resizer
    const maxBtn = container.querySelector('[data-testid="mc-toggle-maximize"]') as HTMLButtonElement | null
    expect(maxBtn).toBeTruthy()
    await act(async () => {
      maxBtn?.click()
    })
    expect(container.querySelector('[data-testid="mc-split-resizer"]')).toBeNull()

    // Toggle back restores split flow & resizer
    const restoreBtn = container.querySelector('[data-testid="mc-toggle-maximize"]') as HTMLButtonElement | null
    await act(async () => {
      restoreBtn?.click()
    })
    expect(container.querySelector('[data-testid="mc-split-resizer"]')).toBeTruthy()

    await act(async () => {
      root.unmount()
    })
  })

  it('surfaces partial delivery gaps, separates formal vs draft deliverables, and renders collab tab', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    const partialRun = makeRun({
      phase: 'completed',
      phase_label: '部分交付',
      completion_kind: 'partial',
      incomplete_required_tasks: [
        { id: 'T02', title: '定价与交付成本反推', status: 'in_progress', owner_id: 'liuruyan', owner_name: '柳如烟' },
      ],
      needs_user_attention: true,
      pending_decision: null,
      final_summary: '先交付竞品分析底稿，定价待补。',
      deliverable_artifacts: ['competitors.md'],
      unread_milestones: 23,
      artifacts: [
        {
          name: 'competitors.md',
          owner_id: 'fenglang',
          version: 2,
          summary: '6家竞品报价 + 支付意愿矩阵',
          size_bytes: 512,
          content_type: 'text/markdown',
          updated_at: 1700000110,
          updated_by: 'fenglang',
        },
        {
          name: 'scratch_notes.md',
          owner_id: 'liuruyan',
          version: 1,
          summary: '过程草稿',
          size_bytes: 128,
          content_type: 'text/markdown',
          updated_at: 1700000112,
          updated_by: 'liuruyan',
        },
      ],
      stale_references: [
        {
          agent_id: 'liuruyan',
          member_name: '柳如烟',
          artifact_name: 'competitors.md',
          read_version: 1,
          latest_version: 2,
        },
      ],
      collaborations: {
        active_waits: [],
        peer_count: 1,
        total_exchanges: 1,
        exchanges: [
          {
            id: 'ex_15',
            kind: 'peer',
            from_id: 'fenglang',
            from_name: '风浪',
            to_id: 'liuruyan',
            to_name: '柳如烟',
            seq: 15,
            latest_seq: 15,
            ts: 1700000050,
            latest_ts: 1700000050,
            preview: '请核对客户支付意愿矩阵',
            artifact_refs: [],
            message_count: 1,
            status: 'with_artifact',
            response_seq: 24,
            response_ts: 1700000090,
            response_preview: '已补入 v2 第 5 节',
            response_artifacts: ['competitors.md'],
            triggered_artifact: {
              name: 'competitors.md',
              version: 2,
              summary: '补充支付意愿矩阵',
            },
          },
          {
            id: 'ex_30',
            kind: 'peer',
            from_id: 'fenglang',
            from_name: '风浪',
            to_id: 'liuruyan',
            to_name: '柳如烟',
            seq: 30,
            latest_seq: 30,
            ts: 1700000095,
            latest_ts: 1700000095,
            preview: '请核实税率',
            artifact_refs: [],
            message_count: 1,
            status: 'exchanged',
            response_seq: 32,
            response_ts: 1700000098,
            response_preview: '晚上几点聚餐？',
            response_artifacts: [],
            triggered_artifact: null,
          },
        ],
        revisions: [
          {
            seq: 23,
            ts: 1700000085,
            name: 'competitors.md',
            version: 2,
            prev_version: 1,
            author_id: 'fenglang',
            author_name: '风浪',
            summary: '补充支付意愿矩阵',
          },
        ],
      },
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={partialRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // 1) Partial delivery banner lists incomplete required task & formal vs draft artifacts separated
    const partialBanner = container.querySelector('[data-testid="mc-partial-delivery-banner"]')
    expect(partialBanner).toBeTruthy()
    expect(partialBanner?.textContent).toContain('T02')
    expect(partialBanner?.textContent).toContain('定价与交付成本反推')
    expect(container.querySelector('[data-testid="mc-formal-deliverables"]')?.textContent).toContain('competitors.md')
    expect(container.querySelector('[data-testid="mc-formal-deliverables"]')?.textContent).not.toContain('scratch_notes.md')
    expect(container.querySelector('[data-testid="mc-draft-artifacts"]')?.textContent).toContain('scratch_notes.md')

    // 2) Unread pill displays true total (23) even when preview digest has fewer items
    expect(container.querySelector('[data-testid="mc-unread-toggle"]')?.textContent).toContain('新动态 23')

    // 3) Collaboration tab displays peer exchange, triggered v2 update, revision, and stale hint
    const collabTab = Array.from(container.querySelectorAll('[role="tab"]')).find((b) =>
      b.textContent?.includes('协作'),
    ) as HTMLButtonElement | undefined
    expect(collabTab).toBeTruthy()
    await act(async () => {
      collabTab?.click()
    })
    const collabView = container.querySelector('[data-testid="mc-collab-view"]')
    expect(collabView).toBeTruthy()
    expect(collabView?.textContent).toContain('横向互助')
    expect(collabView?.textContent).toContain('回传制品')
    expect(collabView?.textContent).toContain('有往来')
    expect(collabView?.textContent).toContain('回复附带新版：competitors.md v2')
    expect(collabView?.textContent).not.toContain('促成更新')
    expect(collabView?.textContent).toContain('v1 → v2')
    expect(collabView?.textContent).toContain('上次阅读 competitors.md v1')

    await act(async () => {
      root.unmount()
    })
  })

  it('groups repetitive artifact reads and todo_write calls cleanly and suppresses sub-300ms noise', () => {
    const raw = [
      { id: '1', name: 'collab_board', argsPreview: 'read_artifact · a.md', args: { action: 'read_artifact', artifact_name: 'a.md' }, status: 'done' as const, durationMs: 42, ts: 1 },
      { id: '2', name: 'collab_board', argsPreview: 'read_artifact · b.md', args: { action: 'read_artifact', artifact_name: 'b.md' }, status: 'done' as const, durationMs: 38, ts: 2 },
      { id: '3', name: 'todo_write', argsPreview: 'todos=[{"id":"1","title":"核对价格","status":"in_progress"}]', args: { todos: [{ id: '1', title: '核对价格', status: 'in_progress' }] }, status: 'done' as const, durationMs: 16, ts: 3 },
      { id: '4', name: 'todo_write', argsPreview: 'todos=[{"id":"1","title":"核对价格","status":"completed"}]', args: { todos: [{ id: '1', title: '核对价格', status: 'completed' }] }, status: 'done' as const, durationMs: 12, ts: 4 },
      { id: '5', name: 'collab_board', argsPreview: 'write_artifact · final.md', args: { action: 'write_artifact', artifact_name: 'final.md' }, status: 'done' as const, durationMs: 47, ts: 5 },
    ]
    const steps = presentToolSteps(raw)
    expect(steps).toHaveLength(3)
    expect(steps[0].verb).toBe('读取 2 份制品')
    expect(steps[0].artifactChips).toEqual(['a.md', 'b.md'])
    expect(steps[1].verb).toBe('梳理执行计划')
    expect(steps[1].count).toBe(2)
    expect(steps[1].summary).not.toContain('[{')
    expect(steps[2].highlight).toBe(true)
    expect(steps[2].artifactChips).toEqual(['final.md'])

    const summary = summarizeWakeProcess(raw)
    expect(summary.writtenArtifacts).toEqual(['final.md'])
    expect(summary.summaryText).toContain('读取 2 份制品')
    expect(formatMeaningfulDuration(63)).toBe('')
    expect(formatMeaningfulDuration(1400)).toBe('1.4s')
  })

  it('shows all 8 participants across multi-round interjection, orders boss trigger above round 2, and places delivery below flow', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    const makeMember = (id: string, name: string, isLead: boolean, lastActive: number, wakes = 1) => ({
      agent_id: id,
      name,
      role: isLead ? '主理人' : '成员',
      model: 'demo',
      is_lead: isLead,
      status: 'idle' as const,
      status_label: '待命',
      note: isLead ? '已完成最终交付' : '已同步给 如烟大帝',
      latest_action: isLead ? '已完成最终交付' : '已同步给 如烟大帝',
      tool_calls_count: 1,
      active_tool: null,
      last_reply: `${name} PONG-8`,
      paused_by_user: false,
      wait: null,
      tasks: [],
      usage: {
        input_tokens: 1000,
        cached_input_tokens: 800,
        output_tokens: 50,
        total_tokens: 1050,
        budget_tokens: 400,
        cache_hit_rate: 0.8,
        wakes,
      },
      last_active_at: lastActive,
    })

    const multiRoundRun = makeRun({
      phase: 'completed',
      phase_label: '已交付',
      pending_decision: null,
      lead_id: 'lead',
      final_summary: '全员消息往返测试通过：8/8 参与，7/7 回执匹配。',
      deliverable_artifacts: ['Codex_report.md', 'enzjjq_report.md'],
      artifacts: [
        {
          name: 'pong.txt',
          owner_id: 'han',
          version: 1,
          summary: 'PONG-7',
          size_bytes: 6,
          content_type: 'text/plain',
          updated_at: 1700000095,
          updated_by: 'han',
        },
        {
          name: 'Codex_report.md',
          owner_id: 'codex',
          version: 2,
          summary: 'Codex PONG-8',
          size_bytes: 12,
          content_type: 'text/markdown',
          updated_at: 1700000210,
          updated_by: 'codex',
        },
        {
          name: 'enzjjq_report.md',
          owner_id: 'enz',
          version: 1,
          summary: 'enzjjq PONG-8',
          size_bytes: 13,
          content_type: 'text/markdown',
          updated_at: 1700000212,
          updated_by: 'enz',
        },
      ],
      round_deliveries: [
        {
          round_index: 1,
          seq: 14,
          ts: 1700000111,
          summary: '最小协作测试通过：韩清雪完成 T01',
          deliverable_artifacts: ['pong.txt'],
          deliverable_versions: { 'pong.txt': 1 },
          written_artifacts: [{ name: 'pong.txt', version: 1 }],
          completion_kind: 'full',
          incomplete_required_tasks: [],
          trigger: null,
        },
        {
          round_index: 2,
          seq: 52,
          ts: 1700000229,
          summary: '全员消息往返测试通过：8/8 参与，7/7 回执匹配。',
          deliverable_artifacts: ['Codex_report.md', 'enzjjq_report.md'],
          deliverable_versions: { 'Codex_report.md': 1, 'enzjjq_report.md': 1 },
          written_artifacts: [
            { name: 'Codex_report.md', version: 1 },
            { name: 'enzjjq_report.md', version: 1 },
          ],
          completion_kind: 'full',
          incomplete_required_tasks: [],
          trigger: {
            seq: 16,
            ts: 1700000150,
            content: '再来一次，要求每个人都参与上',
            target_id: null,
            target_name: '全厅',
          },
        },
      ],
      members: [
        makeMember('lead', '如烟大帝', true, 1700000240, 4),
        makeMember('han', '韩清雪', false, 1700000172, 2),
        makeMember('shen', '沈微澜', false, 1700000176, 1),
        makeMember('feng', '风浪', false, 1700000185, 1),
        makeMember('claude', '克劳德', false, 1700000186, 1),
        makeMember('gu', '顾温书', false, 1700000188, 1),
        makeMember('codex', 'Codex', false, 1700000200, 1),
        makeMember('enz', 'enzjjq', false, 1700000202, 1),
      ],
      work_groups: [
        {
          id: 'T01',
          title: '回传 PONG-7',
          description: '',
          status: 'completed',
          owner_id: 'han',
          owner_name: '韩清雪',
          created_by: 'lead',
          created_by_name: '如烟大帝',
          depends_on: [],
          waiting_on: [],
          artifact_refs: ['pong.txt'],
          required: true,
          note: '制品 pong.txt 已写入 PONG-7',
          updated_at: 1700000097,
        },
        {
          id: 'T02',
          title: 'Codex 回传 PONG-8',
          description: '',
          status: 'completed',
          owner_id: 'codex',
          owner_name: 'Codex',
          completed_by: 'lead',
          completed_by_name: '如烟大帝',
          created_by: 'lead',
          created_by_name: '如烟大帝',
          depends_on: [],
          waiting_on: [],
          artifact_refs: ['Codex_report.md'],
          required: true,
          note: 'PONG-8 匹配',
          updated_at: 1700000216,
        },
        {
          id: 'T03',
          title: 'enzjjq 回传 PONG-8',
          description: '',
          status: 'completed',
          owner_id: 'enz',
          owner_name: 'enzjjq',
          completed_by: 'lead',
          completed_by_name: '如烟大帝',
          created_by: 'lead',
          created_by_name: '如烟大帝',
          depends_on: [],
          waiting_on: [],
          artifact_refs: ['enzjjq_report.md'],
          required: true,
          note: 'PONG-8 匹配',
          updated_at: 1700000221,
        },
      ],
      timeline: [
        { seq: 3, type: 'task.created', category: 'task', ts: 1700000079, actor_id: 'lead', actor_name: '如烟大帝', title: '新建任务', detail: '', data: { task_id: 'T01' } },
        { seq: 14, type: 'run.completed', category: 'system', ts: 1700000111, actor_id: 'lead', actor_name: '如烟大帝', title: '协作已交付完成', detail: '最小协作测试通过', data: { summary: '最小协作测试通过：韩清雪完成 T01', deliverable_artifacts: ['pong.txt'], deliverable_versions: { 'pong.txt': 1 } } },
        { seq: 16, type: 'user.interjected', category: 'message', ts: 1700000150, actor_id: 'user', actor_name: '你', title: '老板插话 → 全厅', detail: '再来一次，要求每个人都参与上', data: { target_id: null, content: '再来一次，要求每个人都参与上' } },
        { seq: 18, type: 'task.created', category: 'task', ts: 1700000159, actor_id: 'lead', actor_name: '如烟大帝', title: '新建任务', detail: '', data: { task_id: 'T02' } },
        { seq: 19, type: 'task.created', category: 'task', ts: 1700000159, actor_id: 'lead', actor_name: '如烟大帝', title: '新建任务', detail: '', data: { task_id: 'T03' } },
        { seq: 23, type: 'message.sent', category: 'message', ts: 1700000172, actor_id: 'han', actor_name: '韩清雪', title: '韩清雪 → 如烟大帝', detail: '韩清雪 PONG-8', data: { to: ['lead'], preview: '韩清雪 PONG-8' } },
        { seq: 29, type: 'message.sent', category: 'message', ts: 1700000176, actor_id: 'shen', actor_name: '沈微澜', title: '沈微澜 → 如烟大帝', detail: '沈微澜 PONG-8', data: { to: ['lead'], preview: '沈微澜 PONG-8' } },
        { seq: 32, type: 'message.sent', category: 'message', ts: 1700000185, actor_id: 'feng', actor_name: '风浪', title: '风浪 → 如烟大帝', detail: '风浪 PONG-8', data: { to: ['lead'], preview: '风浪 PONG-8' } },
        { seq: 33, type: 'message.sent', category: 'message', ts: 1700000186, actor_id: 'claude', actor_name: '克劳德', title: '克劳德 → 如烟大帝', detail: '克劳德 PONG-8', data: { to: ['lead'], preview: '克劳德 PONG-8' } },
        { seq: 34, type: 'message.sent', category: 'message', ts: 1700000188, actor_id: 'gu', actor_name: '顾温书', title: '顾温书 → 如烟大帝', detail: '顾温书 PONG-8', data: { to: ['lead'], preview: '顾温书 PONG-8' } },
        { seq: 52, type: 'run.completed', category: 'system', ts: 1700000229, actor_id: 'lead', actor_name: '如烟大帝', title: '协作已交付完成', detail: '全员消息往返测试通过', data: { summary: '全员消息往返测试通过：8/8 参与，7/7 回执匹配。', deliverable_artifacts: ['Codex_report.md', 'enzjjq_report.md'], deliverable_versions: { 'Codex_report.md': 1, 'enzjjq_report.md': 1 } } },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={multiRoundRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // 1) Round 1 process defaults collapsed, while Round 1's own Delivery Card stays visible with pong.txt v1
    const r1Toggle = container.querySelector('[data-testid="mc-round-process-toggle-1"]') as HTMLButtonElement | null
    expect(r1Toggle).toBeTruthy()
    expect(container.querySelector('[data-testid="mc-round-process-body-1"]')).toBeNull()
    const r1Delivery = container.querySelector('[data-testid="collab-auto-delivery-card-1"]')!
    expect(r1Delivery).toBeTruthy()
    expect(r1Delivery.textContent).toContain('第 1 轮交付')
    expect(r1Delivery.textContent).toContain('最小协作测试通过：韩清雪完成 T01')
    expect(r1Delivery.textContent).toContain('pong.txt')

    // 2) Completed Round 2 defaults collapsed so the Delivery Card appears immediately, and expands in 1 click to show ALL 8 members
    const round2 = container.querySelector('[data-testid="mc-round-2"]')!
    expect(round2).toBeTruthy()
    expect(container.querySelector('[data-testid="mc-round-process-body-2"]')).toBeNull()
    const r2Toggle = container.querySelector('[data-testid="mc-round-process-toggle-2"]') as HTMLButtonElement | null
    expect(r2Toggle).toBeTruthy()
    await act(async () => {
      r2Toggle?.click()
    })
    expect(container.querySelector('[data-testid="mc-round-process-body-2"]')).toBeTruthy()
    for (const name of ['如烟大帝', '韩清雪', '沈微澜', '风浪', '克劳德', '顾温书', 'Codex', 'enzjjq']) {
      expect(round2.textContent).toContain(name)
    }

    // 3) Strict symmetrical order: R1 process toggle -> R1 delivery -> R2 Boss trigger -> R2 process -> R2 delivery
    const triggerEl = container.querySelector('[data-testid="mc-round-trigger-2"]')!
    // Broadcast user directive strips system prefix "老板插话 → 全厅" and shows clean user text + "我" avatar
    expect(triggerEl.textContent).toContain('再来一次，要求每个人都参与上')
    expect(triggerEl.textContent).not.toContain('老板插话')
    expect(triggerEl.textContent).not.toContain('全厅')
    expect(triggerEl.querySelector('.mc-boss-tag')).toBeNull()
    expect(triggerEl.querySelector('.mc-boss-dot')?.textContent).toBe('我')
    // Process toggle simplifies redundant "第 2 轮协作过程" to clean "协作过程" (divider already shows 第 2 轮)
    expect(container.querySelector('[data-testid="mc-round-divider-2"]')?.textContent).toContain('第 2 轮')
    expect(container.querySelector('[data-testid="mc-round-process-toggle-2"]')?.textContent).toContain('协作过程')
    expect(container.querySelector('[data-testid="mc-round-process-toggle-2"]')?.textContent).not.toContain('第 2 轮协作过程')

    const codexRow = container.querySelector('[data-flow-key="r2:task:T02"]')!
    const leadRow = container.querySelector('[data-flow-key="r2:member:lead"]')!
    const r2Delivery = container.querySelector('[data-testid="collab-auto-delivery-card"]')!
    expect(r1Toggle!.compareDocumentPosition(r1Delivery) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(r1Delivery.compareDocumentPosition(triggerEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(triggerEl.compareDocumentPosition(codexRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(codexRow.compareDocumentPosition(leadRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(leadRow.compareDocumentPosition(r2Delivery) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // 4) Round 2 delivery contains its own deliverables (+ superseded hint) and does NOT leak Round 1's pong.txt
    expect(r2Delivery.textContent).toContain('第 2 轮交付')
    expect(r2Delivery.textContent).toContain('Codex_report.md')
    expect(r2Delivery.textContent).toContain('已更新至 v2')
    expect(r2Delivery.textContent).not.toContain('pong.txt')

    // 5) Expanded completed round process can be collapsed back in 1 click while keeping its delivery card visible!
    await act(async () => {
      r2Toggle?.click()
    })
    expect(container.querySelector('[data-testid="mc-round-process-body-2"]')).toBeNull()
    expect(container.querySelector('[data-testid="collab-auto-delivery-card"]')).toBeTruthy()

    await act(async () => {
      root.unmount()
    })
  })

  it('decouples multi-task member state, avoids duplicate comms, anchors decisions accurately, resolves wait names, and isolates fresh rounds from prior-round ghosts', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    const p1Run = makeRun({
      phase: 'waiting_user',
      phase_label: '等你拍板',
      lead_id: 'lead',
      pending_decision: {
        id: 'dec_layout',
        asked_by: 'gu',
        question: '排版用单栏还是双栏？',
        options: ['单栏', '双栏'],
        created_at: 1700000300,
      },
      members: [
        {
          agent_id: 'lead',
          name: '柳如烟',
          role: '主理人',
          is_lead: true,
          status: 'idle',
          status_label: '待命',
          note: '',
          latest_action: '',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 1 },
          last_active_at: 1700000100,
        },
        {
          agent_id: 'han',
          name: '韩清雪',
          role: '校对',
          is_lead: false,
          status: 'running',
          status_label: '执行中',
          note: '核对引语',
          latest_action: '核对引语',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 1 },
          last_active_at: 1700000200,
        },
        {
          agent_id: 'gu',
          name: '顾温书',
          role: '撰稿',
          is_lead: false,
          status: 'waiting_user',
          status_label: '等你拍板',
          note: '排版请示',
          latest_action: '排版请示',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 1 },
          last_active_at: 1700000290,
        },
        {
          agent_id: 'lin',
          name: '林溪',
          role: '排版',
          is_lead: false,
          status: 'running',
          status_label: '执行中',
          note: '调整排版',
          latest_action: '调整排版',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 1 },
          last_active_at: 1700000250,
        },
        {
          agent_id: 'lu',
          name: '陆衡',
          role: '终审',
          is_lead: false,
          status: 'idle',
          status_label: '待命',
          note: '',
          latest_action: '',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0, budget_tokens: 0, cache_hit_rate: 0, wakes: 0 },
          last_active_at: 0,
        },
      ],
      work_groups: [
        // Gu task 1 (completed) + Gu task 2 (in_progress, needs decision!) -> decision MUST anchor to T02, NOT T01!
        {
          id: 'T01',
          title: '撰写初稿',
          description: '',
          status: 'completed',
          owner_id: 'gu',
          owner_name: '顾温书',
          created_by: 'lead',
          created_by_name: '柳如烟',
          downstream_ids: ['lu'],
          downstream_names: ['陆衡'],
          downstream_tasks: [
            { id: 'T07', title: '终审图文', owner_id: 'lu', owner_name: '陆衡', status: 'open', waiting_on: ['T06'] },
          ],
          depends_on: [],
          waiting_on: [],
          artifact_refs: ['draft.md'],
          required: true,
          note: '初稿完成',
          updated_at: 1700000180,
        },
        {
          id: 'T02',
          title: '排版定版',
          description: '',
          status: 'in_progress',
          owner_id: 'gu',
          owner_name: '顾温书',
          created_by: 'lead',
          created_by_name: '柳如烟',
          depends_on: [],
          waiting_on: [],
          artifact_refs: [],
          required: true,
          note: '',
          updated_at: 1700000290,
        },
        // Han has 2 tasks: T05 (in_progress) + T08 (open, waiting_on T06) -> T08 MUST NOT show 进行中, MUST show 等林溪!
        {
          id: 'T05',
          title: '核对引语',
          description: '',
          status: 'in_progress',
          owner_id: 'han',
          owner_name: '韩清雪',
          created_by: 'lead',
          created_by_name: '柳如烟',
          depends_on: [],
          waiting_on: [],
          artifact_refs: [],
          required: true,
          note: '',
          updated_at: 1700000210,
        },
        {
          id: 'T08',
          title: '排版后复核页码',
          description: '',
          status: 'open',
          owner_id: 'han',
          owner_name: '韩清雪',
          created_by: 'lead',
          created_by_name: '柳如烟',
          depends_on: ['T06'],
          waiting_on: ['T06'],
          artifact_refs: [],
          required: true,
          note: '',
          updated_at: 1700000190,
        },
        {
          id: 'T06',
          title: '调整排版',
          description: '',
          status: 'in_progress',
          owner_id: 'lin',
          owner_name: '林溪',
          created_by: 'lead',
          created_by_name: '柳如烟',
          depends_on: [],
          waiting_on: [],
          artifact_refs: [],
          required: true,
          note: '',
          updated_at: 1700000240,
        },
        {
          id: 'T07',
          title: '终审图文',
          description: '',
          status: 'open',
          owner_id: 'lu',
          owner_name: '陆衡',
          created_by: 'lead',
          created_by_name: '柳如烟',
          depends_on: ['T01', 'T06'],
          waiting_on: ['T06'],
          artifact_refs: [],
          required: true,
          note: '',
          updated_at: 1700000195,
        },
      ],
      tasks: [],
      collaborations: {
        active_waits: [],
        peer_count: 1,
        total_exchanges: 1,
        revisions: [],
        exchanges: [
          {
            id: 'ex_han_lin',
            kind: 'peer',
            from_id: 'han',
            from_name: '韩清雪',
            to_id: 'lin',
            to_name: '林溪',
            seq: 20,
            latest_seq: 20,
            ts: 1700000220,
            latest_ts: 1700000220,
            preview: '核对引语字号',
            artifact_refs: [],
            message_count: 1,
            status: 'exchanged',
            response_seq: 21,
            response_ts: 1700000225,
            response_preview: '已统一 14px',
            response_artifacts: [],
            triggered_artifact: null,
          },
        ],
      },
      timeline: [],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={p1Run}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // P1-1 + P2-2: T08 (Han's blocked second task) MUST show 等 林溪 (NOT 进行中, NOT 等 T06!)
    const t05Row = container.querySelector('[data-flow-key="r1:task:T05"]')!
    const t08Row = container.querySelector('[data-flow-key="r1:task:T08"]')!
    const t07Row = container.querySelector('[data-flow-key="r1:task:T07"]')!
    expect(t05Row.className).toContain('is-running')
    expect(t08Row.className).toContain('is-waiting_peer')
    expect(t08Row.textContent).toContain('等 林溪')
    expect(t08Row.textContent).not.toContain('进行中')
    expect(t08Row.textContent).not.toContain('T06')
    expect(t07Row.textContent).toContain('等 林溪')

    // P1-1 (comms dedup): Han's peer exchange appears ONLY on T05 (primary active task), NOT duplicated on T08!
    expect(t05Row.textContent).toContain('与 林溪 往来')
    expect(t08Row.textContent).not.toContain('与 林溪 往来')

    // P1-2: Decision card MUST sit inside Gu's active T02, NOT inside Gu's completed T01!
    const t01Row = container.querySelector('[data-flow-key="r1:task:T01"]')!
    const t02Row = container.querySelector('[data-flow-key="r1:task:T02"]')!
    expect(t01Row.querySelector('[data-testid="collab-auto-decision-card"]')).toBeNull()
    expect(t02Row.querySelector('[data-testid="collab-auto-decision-card"]')).toBeTruthy()

    // P1-4: Expanding T01 MUST show Lu Heng as 后续承接（尚待 林溪）, NOT falsely 已接手!
    const t01MainBtn = t01Row.querySelector('.mc-flow-main') as HTMLButtonElement
    await act(async () => {
      t01MainBtn.click()
    })
    expect(t01Row.textContent).toContain('陆衡')
    expect(t01Row.textContent).toContain('后续承接')
    expect(t01Row.textContent).toContain('林溪')
    expect(t01Row.textContent).not.toContain('陆衡 已接手')

    // Bug #6: Fresh Round 2 right after Boss interjects MUST NOT bleed Round 1 PONG-10 / stale Lead note into Round 2!
    const freshRound2Run = makeRun({
      phase: 'running',
      phase_label: '自主推进中',
      lead_id: 'lead',
      pending_decision: null,
      members: [
        {
          agent_id: 'lead',
          name: '如烟大帝',
          role: '主理人',
          is_lead: true,
          status: 'running',
          status_label: '执行中',
          note: '已完成最终交付', // Stale note from old backend before restart
          latest_action: '已完成最终交付',
          last_reply: '上轮交付',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 4 },
          last_active_at: 1700000110,
        },
        {
          agent_id: 'han',
          name: '韩清雪',
          role: '校对',
          is_lead: false,
          status: 'idle',
          status_label: '待命',
          note: '已同步给 如烟大帝',
          latest_action: '已同步给 如烟大帝',
          last_reply: '韩清雪 PONG-10',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 4 },
          last_active_at: 1700000105,
        },
      ],
      work_groups: [],
      tasks: [],
      timeline: [
        { seq: 10, type: 'message.sent', category: 'message', ts: 1700000105, actor_id: 'han', actor_name: '韩清雪', title: '韩清雪 → 如烟大帝', detail: '韩清雪 PONG-10', data: { to: ['lead'], preview: '韩清雪 PONG-10' } },
        { seq: 14, type: 'run.completed', category: 'system', ts: 1700000111, actor_id: 'lead', actor_name: '如烟大帝', title: '协作已交付完成', detail: '第1轮通过', data: { summary: '第1轮通过' } },
        { seq: 16, type: 'user.interjected', category: 'message', ts: 1700000300, actor_id: 'user', actor_name: '你', title: '老板插话 → 全厅', detail: '再来一次', data: { target_id: null, content: '再来一次' } },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={freshRound2Run}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const freshR2 = container.querySelector('[data-testid="mc-round-2"]')!
    expect(freshR2).toBeTruthy()
    // Round 2 MUST NOT show Round 1's PONG-10 or stale 已完成最终交付!
    expect(freshR2.textContent).not.toContain('PONG-10')
    expect(freshR2.textContent).not.toContain('已完成最终交付')
    expect(freshR2.textContent).toContain('1 人参与')
    const hanR2 = freshR2.querySelector('[data-flow-key="r2:member:han"]')!
    expect(hanR2.className).toContain('is-later')
    expect(hanR2.textContent).toContain('本轮待命')

    // P1-8: Even when `timeline` is truncated to latest 150 events (missing Round 1, Round 2 trigger, and lin's speech),
    // first-class `run.rounds` keeps Round 1 participant count, Round 2 trigger, and lin's Round 2 message intact!
    const truncatedLongRun = makeRun({
      phase: 'running',
      phase_label: '自主推进中',
      lead_id: 'lead',
      pending_decision: null,
      members: [
        {
          agent_id: 'lead',
          name: '柳如烟',
          role: '主理人',
          is_lead: true,
          status: 'idle',
          status_label: '待命',
          note: '',
          latest_action: '',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 3 },
          last_active_at: 1700000110,
        },
        {
          agent_id: 'lin',
          name: '林溪',
          role: '排版',
          is_lead: false,
          status: 'idle',
          status_label: '待命',
          note: '',
          latest_action: '',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 2 },
          last_active_at: 1700000160,
        },
        {
          agent_id: 'lu',
          name: '陆衡',
          role: '审核',
          is_lead: false,
          status: 'idle',
          status_label: '待命',
          note: '持续审核汇报 #169',
          latest_action: '持续审核汇报 #169',
          last_reply: '持续审核汇报 #169',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, total_tokens: 1050, budget_tokens: 400, cache_hit_rate: 0.8, wakes: 2 },
          last_active_at: 1700000900,
        },
      ],
      work_groups: [],
      tasks: [],
      rounds: [
        {
          round_index: 1,
          start_seq: 1,
          end_seq: 10,
          start_ts: 1700000000,
          end_ts: 1700000110,
          status: 'completed',
          trigger: null,
          participant_ids: ['lin', 'lead'],
          task_ids: [],
          written_artifacts: [],
          member_summaries: {
            lin: { seq: 5, ts: 1700000050, preview: '第一轮排版完成', artifact_refs: [] },
          },
          mid_interjections: [],
          delivery: {
            round_index: 1,
            seq: 10,
            ts: 1700000110,
            summary: '第一轮交付完成',
            deliverable_artifacts: [],
            deliverable_versions: {},
            written_artifacts: [],
            completion_kind: 'full',
            incomplete_required_tasks: [],
            trigger: null,
          },
        },
        {
          round_index: 2,
          start_seq: 12,
          end_seq: null,
          start_ts: 1700000150,
          end_ts: null,
          status: 'running',
          trigger: {
            seq: 12,
            ts: 1700000150,
            content: '第二轮改做海报',
            target_id: null,
            target_name: '全厅',
          },
          participant_ids: ['lin', 'lu'],
          task_ids: [],
          written_artifacts: [],
          member_summaries: {
            lin: { seq: 15, ts: 1700000160, preview: '已出竖版海报初稿', artifact_refs: [] },
            lu: { seq: 200, ts: 1700000900, preview: '持续审核汇报 #169', artifact_refs: [] },
          },
          mid_interjections: [],
          delivery: null,
        },
      ],
      // Timeline only has seq 51..200 (Round 1, Round 2 trigger seq 12, and lin's seq 15 were ALL truncated out!)
      timeline: [
        { seq: 200, type: 'message.sent', category: 'message', ts: 1700000900, actor_id: 'lu', actor_name: '陆衡', title: '陆衡 → 柳如烟', detail: '持续审核汇报 #169', data: { to: ['lead'], preview: '持续审核汇报 #169' } },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={truncatedLongRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // Round 1 still shows 2 人参与 + Round 1 delivery
    const trR1 = container.querySelector('[data-testid="mc-round-1"]')!
    expect(trR1.textContent).toContain('2 人参与')
    expect(trR1.textContent).toContain('第一轮交付完成')
    // Round 2 still shows Boss trigger, 2 人参与, AND lin's exact speech (NOT 本轮待命!)
    const trR2 = container.querySelector('[data-testid="mc-round-2"]')!
    expect(trR2.textContent).toContain('第二轮改做海报')
    expect(trR2.textContent).toContain('2 人参与')
    const linR2 = trR2.querySelector('[data-flow-key="r2:member:lin"]')!
    expect(linR2.className).toContain('is-done')
    expect(linR2.textContent).toContain('已出竖版海报初稿')
    expect(linR2.textContent).not.toContain('本轮待命')

    // P2: Top nav & drawer `协作 N` display true cumulative peer_count (NOT mixed with active_waits),
    // and drawer shows `累计 32 次 · 最近展示 1 次` when total exceeds visible peer details!
    const p2CollabRun = makeRun({
      phase: 'running',
      phase_label: '自主推进中',
      pending_decision: null,
      collaborations: {
        active_waits: [
          {
            from_id: 'fenglang',
            from_name: '风浪',
            pending: ['liuruyan'],
            pending_labels: ['柳如烟'],
            mode: 'all',
            reason: '等待确认',
          },
        ],
        peer_count: 32,
        visible_peer_count: 1,
        total_exchanges: 80,
        visible_exchanges: 1,
        revisions: [],
        exchanges: [
          {
            id: 'ex_recent_peer',
            round_index: 2,
            kind: 'peer',
            from_id: 'fenglang',
            from_name: '风浪',
            to_id: 'liuruyan',
            to_name: '柳如烟',
            seq: 900,
            latest_seq: 900,
            ts: 1700000900,
            latest_ts: 1700000900,
            preview: '最新一次横向核对',
            artifact_refs: [],
            message_count: 1,
            status: 'exchanged',
            response_seq: 901,
            response_ts: 1700000905,
            response_preview: '已核对无误',
            response_artifacts: [],
            triggered_artifact: null,
          },
        ],
      },
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={p2CollabRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const navCollabTab = Array.from(container.querySelectorAll('.mc-eyebrow-nav [role="tab"]')).find(
      (b) => b.textContent?.includes('协作'),
    ) as HTMLButtonElement | undefined
    expect(navCollabTab?.textContent).toContain('32')
    expect(navCollabTab?.textContent).not.toContain('33')
    await act(async () => {
      navCollabTab?.click()
    })
    const drawerCollabTab = Array.from(
      container.querySelectorAll('.mc-drawer-tab-strip [role="tab"]'),
    ).find((b) => b.textContent?.includes('协作'))
    expect(drawerCollabTab?.textContent).toContain('32')
    expect(container.querySelector('[data-testid="mc-collab-cumulative-hint"]')?.textContent).toContain(
      '累计 32 次 · 最近展示 1 次',
    )

    // P2 wording refinement: when cumulative peer_count > 0, visible_peer_count === 0,
    // and recent window contains ordinary status reports, show reports-only wording instead of `最近展示 0 次`!
    const p2ReportsOnlyRun = makeRun({
      phase: 'running',
      phase_label: '自主推进中',
      pending_decision: null,
      collaborations: {
        active_waits: [],
        peer_count: 2,
        visible_peer_count: 0,
        total_exchanges: 1003,
        visible_exchanges: 1,
        revisions: [],
        exchanges: [
          {
            id: 'ex_report_1001',
            round_index: 2,
            kind: 'report',
            from_id: 'fenglang',
            from_name: '风浪',
            to_id: 'liuruyan',
            to_name: '柳如烟',
            seq: 1010,
            latest_seq: 1010,
            ts: 1700001010,
            latest_ts: 1700001010,
            preview: '进度 1001',
            artifact_refs: [],
            message_count: 1,
            status: 'sent',
            response_seq: null,
            response_ts: null,
            response_preview: null,
            response_artifacts: [],
            triggered_artifact: null,
          },
        ],
      },
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={p2ReportsOnlyRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const reportsHint = container.querySelector('[data-testid="mc-collab-cumulative-hint"]')?.textContent || ''
    expect(reportsHint).toContain('横向协作累计 2 次 · 近期仅有工作汇报')
    expect(reportsHint).not.toContain('最近展示 0 次')

    // Lead identity label + enhanced avatar status dot (live breathing only on current-round running!)
    const leadAndDotRun = makeRun({
      phase: 'running',
      phase_label: '自主推进中',
      pending_decision: null,
      members: [
        {
          agent_id: 'liuruyan',
          name: '如烟大帝',
          role: '主理人',
          is_lead: true,
          can_ask_user: true,
          status: 'idle',
          paused_by_user: false,
          note: '等待成员汇报',
          latest_action: '等待成员汇报',
          last_reply: null,
          last_error: null,
          waiting_on: [],
          pending_messages: 0,
          tool_calls_count: 1,
          active_tool: null,
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, budget_tokens: 120, wakes: 1 },
          last_active_at: 1700000200,
        },
        {
          agent_id: 'fenglang',
          name: '风浪',
          role: '调研',
          is_lead: false,
          can_ask_user: false,
          status: 'running',
          paused_by_user: false,
          note: '正在核对数据',
          latest_action: '正在核对数据',
          last_reply: null,
          last_error: null,
          waiting_on: [],
          pending_messages: 0,
          tool_calls_count: 2,
          active_tool: null,
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, budget_tokens: 120, wakes: 1 },
          last_active_at: 1700000205,
        },
        {
          agent_id: 'han',
          name: '韩清雪',
          role: '校对',
          is_lead: false,
          can_ask_user: false,
          status: 'failed',
          paused_by_user: false,
          note: '接口超时',
          latest_action: '接口超时',
          last_reply: null,
          last_error: 'timeout',
          waiting_on: [],
          pending_messages: 0,
          tool_calls_count: 1,
          active_tool: null,
          usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 10, budget_tokens: 60, wakes: 1 },
          last_active_at: 1700000206,
        },
      ],
      work_groups: [
        {
          id: 'T01',
          title: '统筹全局进度',
          description: '',
          status: 'completed',
          required: true,
          owner_id: 'liuruyan',
          owner_name: '如烟大帝',
          created_by: 'liuruyan',
          created_by_name: '如烟大帝',
          downstream_ids: [],
          downstream_names: [],
          reopened_count: 0,
          completed_by: 'liuruyan',
          completed_by_name: '如烟大帝',
          member_ids: ['liuruyan'],
          depends_on: [],
          waiting_on: [],
          artifact_refs: [],
          artifact_versions: {},
          stale_artifacts: [],
          note: '已完成拆解',
          round_index: 1,
          updated_at: 1700000200,
        },
        {
          id: 'T02',
          title: '核对行业报价',
          description: '',
          status: 'in_progress',
          required: true,
          owner_id: 'fenglang',
          owner_name: '风浪',
          created_by: 'liuruyan',
          created_by_name: '如烟大帝',
          downstream_ids: [],
          downstream_names: [],
          reopened_count: 0,
          completed_by: null,
          completed_by_name: null,
          member_ids: ['fenglang'],
          depends_on: [],
          waiting_on: [],
          artifact_refs: [],
          artifact_versions: {},
          stale_artifacts: [],
          note: '',
          round_index: 1,
          updated_at: 1700000205,
        },
      ],
      timeline: [
        {
          seq: 1,
          type: 'task.completed',
          category: 'task',
          ts: 1700000200,
          actor_id: 'liuruyan',
          actor_name: '如烟大帝',
          title: '完成 T01',
          detail: '已完成拆解',
          data: { task_id: 'T01' },
        },
        {
          seq: 2,
          type: 'member.failed',
          category: 'system',
          ts: 1700000206,
          actor_id: 'han',
          actor_name: '韩清雪',
          title: '执行异常',
          detail: 'timeout',
          data: {},
        },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={leadAndDotRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const leadRow = container.querySelector('[data-flow-key="r1:task:T01"]')!
    expect(leadRow.querySelector('[data-testid="mc-flow-lead-tag"]')?.textContent).toBe('主理人')
    // Lead completed T01 -> identity stays visible, but NO running status dot!
    expect(leadRow.querySelector('.mc-avatar-dot')).toBeNull()

    const runningRow = container.querySelector('[data-flow-key="r1:task:T02"]')!
    expect(runningRow.querySelector('[data-testid="mc-flow-lead-tag"]')).toBeNull()
    const runningDot = runningRow.querySelector('.mc-avatar-dot')
    expect(runningDot?.className).toContain('is-running')
    expect(runningDot?.className).toContain('is-live')

    const failedRow = container.querySelector('[data-flow-key="r1:member:han"]')!
    const failedDot = failedRow.querySelector('.mc-avatar-dot')
    expect(failedDot?.className).toContain('is-failed')
    expect(failedDot?.className).not.toContain('is-live')

    // Targeted user directive keeps `@风浪`, while broadcast mid-round note shows plain text with zero "老板插话"
    const targetedBossRun = makeRun({
      ...leadAndDotRun,
      timeline: [
        ...leadAndDotRun.timeline,
        {
          seq: 3,
          type: 'user.interjected',
          category: 'message',
          ts: 1700000208,
          actor_id: 'user',
          actor_name: '我',
          title: '老板插话 → 风浪',
          detail: '再核实一下引用来源。',
          data: { target_id: 'fenglang', content: '再核实一下引用来源。' },
        },
        {
          seq: 4,
          type: 'user.interjected',
          category: 'message',
          ts: 1700000210,
          actor_id: 'user',
          actor_name: '我',
          title: '老板插话 → 全厅',
          detail: '照片不要裁掉店招。',
          data: { target_id: null, content: '照片不要裁掉店招。' },
        },
      ],
    })
    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={targetedBossRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const bossRows = Array.from(container.querySelectorAll('.mc-boss-row'))
    expect(bossRows.length).toBe(2)
    expect(bossRows[0].querySelector('.mc-boss-tag')?.textContent).toBe('@风浪')
    expect(bossRows[0].textContent).toContain('再核实一下引用来源。')
    expect(bossRows[0].textContent).not.toContain('老板插话')
    expect(bossRows[1].querySelector('.mc-boss-tag')).toBeNull()
    expect(bossRows[1].textContent).toContain('照片不要裁掉店招。')
    expect(bossRows[1].textContent).not.toContain('老板插话')
    expect(bossRows[1].textContent).not.toContain('全厅')

    // `.mc-flow-main` uses selectable div[role="button"] so users can drag-copy text freely
    const flowMain = container.querySelector('.mc-flow-main')
    expect(flowMain?.tagName).toBe('DIV')
    expect(flowMain?.getAttribute('role')).toBe('button')

    await act(async () => {
      root.unmount()
    })
  })

  it('exposes header pause in running phase, requires confirmation for stop, restores stage on maximized DM and delegation click, and surfaces action errors without losing draft text', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onPauseRun = vi.fn(async () => {})
    const onStopRun = vi.fn(async () => {})
    const onSendInterjection = vi.fn(async () => {
      throw new Error('网络超时，请重试')
    })

    const runningRun = makeRun({
      phase: 'running',
      phase_label: '自主推进中',
      pending_decision: null,
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={runningRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={onPauseRun}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={onStopRun}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={onSendInterjection}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // 1) Running phase exposes 1-click header Pause button directly (without opening `···`)
    const headerPauseBtn = container.querySelector('[data-testid="mc-header-pause-btn"]') as HTMLButtonElement | null
    expect(headerPauseBtn).toBeTruthy()
    await act(async () => {
      headerPauseBtn?.click()
    })
    expect(onPauseRun).toHaveBeenCalledTimes(1)

    // 2) Stop inside `···` requires two-step confirmation
    const moreBtn = container.querySelector('.mc-more-wrap > button') as HTMLButtonElement | null
    await act(async () => {
      moreBtn?.click()
    })
    const stopPopBtn = Array.from(container.querySelectorAll('.mc-pop-action')).find((b) =>
      b.textContent?.includes('终止'),
    ) as HTMLButtonElement | undefined
    expect(stopPopBtn).toBeTruthy()
    await act(async () => {
      stopPopBtn?.click()
    })
    expect(onStopRun).toHaveBeenCalledTimes(0)
    const cancelStopBtn = container.querySelector('.confirm-btn.cancel') as HTMLButtonElement | null
    await act(async () => {
      cancelStopBtn?.click()
    })
    expect(onStopRun).toHaveBeenCalledTimes(0)

    await act(async () => {
      moreBtn?.click()
    })
    const stopPopBtn2 = Array.from(container.querySelectorAll('.mc-pop-action')).find((b) =>
      b.textContent?.includes('终止'),
    ) as HTMLButtonElement | undefined
    await act(async () => {
      stopPopBtn2?.click()
    })
    const confirmStopBtn = container.querySelector('.confirm-btn.danger') as HTMLButtonElement | null
    await act(async () => {
      confirmStopBtn?.click()
    })
    expect(onStopRun).toHaveBeenCalledTimes(1)

    // 3) Maximized member inspector DM restores command bar, sets target to @风浪, and focuses input
    const fenglangSeat = container.querySelector('[data-testid="mc-seat-fenglang"]') as HTMLButtonElement | null
    await act(async () => {
      fenglangSeat?.click()
    })
    const maxBtn = container.querySelector('[data-testid="mc-toggle-maximize"]') as HTMLButtonElement | null
    await act(async () => {
      maxBtn?.click()
    })
    expect(container.querySelector('.mc-command-input')).toBeNull()

    const dmBtn = Array.from(container.querySelectorAll('.mc-canvas-actions button')).find((b) =>
      b.textContent?.includes('私信'),
    ) as HTMLButtonElement | undefined
    expect(dmBtn).toBeTruthy()
    await act(async () => {
      dmBtn?.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    const restoredInput = container.querySelector('.mc-command-input') as HTMLInputElement | null
    expect(restoredInput).toBeTruthy()
    expect(container.querySelector('.mc-target-chip')?.textContent).toContain('@风浪')
    expect(document.activeElement).toBe(restoredInput)

    // 4) Delegation drawer row click in maximized mode exits maximize, expands row, and scrolls into view
    const delTab = Array.from(container.querySelectorAll('.mc-eyebrow-nav [role="tab"]')).find((b) =>
      b.textContent?.includes('分工'),
    ) as HTMLButtonElement | undefined
    await act(async () => {
      delTab?.click()
    })
    const delMaxBtn = container.querySelector('[data-testid="mc-toggle-maximize"]') as HTMLButtonElement | null
    await act(async () => {
      delMaxBtn?.click()
    })
    expect(container.querySelector('[data-flow-key="r1:task:T01"]')).toBeNull()
    const delRow = container.querySelector('.mc-del-row') as HTMLButtonElement | null
    expect(delRow).toBeTruthy()
    await act(async () => {
      delRow?.click()
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(container.querySelector('[data-flow-key="r1:task:T01"]')).toBeTruthy()
    expect(container.querySelector('.mc-inline-panel')).toBeTruthy()

    // 5) Failed interjection surfaces inline error banner and preserves user draft text
    const input = container.querySelector('.mc-command-input') as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, '保留这段重要补充说明')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const sendBtn = container.querySelector('.mc-send-btn') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
    })
    const errorBar = container.querySelector('[data-testid="mc-action-error-bar"]')
    expect(errorBar).toBeTruthy()
    expect(errorBar?.textContent).toContain('网络超时，请重试')
    expect(input.value).toBe('保留这段重要补充说明')

    await act(async () => {
      root.unmount()
    })
  })

  it('guards artifact switching races, provides grouped artifact directory, displays superseded version banner, and wires archive/dispatch delivery actions', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onArchiveDelivery = vi.fn()
    const onDispatchDelivery = vi.fn()

    let resolveSlowA!: (val: string) => void
    let resolveFastB!: (val: string) => void
    getCollabRunArtifactTextMock.mockImplementation((_runId, name) => {
      if (name === 'draft_a.md') {
        return new Promise<string>((resolve) => {
          resolveSlowA = resolve
        })
      }
      if (name === 'final_plan.md') {
        return new Promise<string>((resolve) => {
          resolveFastB = resolve
        })
      }
      return Promise.resolve(`# ${name}`)
    })

    const completedRun = makeRun({
      phase: 'completed',
      phase_label: '已交付',
      pending_decision: null,
      final_summary: '商业化评估终稿已完成。',
      deliverable_artifacts: ['final_plan.md'],
      artifacts: [
        {
          name: 'draft_a.md',
          owner_id: 'fenglang',
          version: 1,
          summary: '早期草稿笔记',
          size_bytes: 120,
          content_type: 'text/markdown',
          updated_at: 1700000100,
          updated_by: 'fenglang',
        },
        {
          name: 'final_plan.md',
          owner_id: 'liuruyan',
          version: 3,
          summary: '正式评审终稿',
          size_bytes: 640,
          content_type: 'text/markdown',
          updated_at: 1700000200,
          updated_by: 'liuruyan',
        },
      ],
      round_deliveries: [
        {
          round_index: 1,
          seq: 20,
          ts: 1700000200,
          summary: '商业化评估终稿已完成。',
          deliverable_artifacts: ['final_plan.md'],
          deliverable_versions: { 'final_plan.md': 1 },
          written_artifacts: [
            { name: 'draft_a.md', version: 1 },
            { name: 'final_plan.md', version: 1 },
          ],
          completion_kind: 'full',
          incomplete_required_tasks: [],
          trigger: null,
        },
      ],
      timeline: [
        {
          seq: 20,
          type: 'run.completed',
          category: 'system',
          ts: 1700000200,
          actor_id: 'liuruyan',
          actor_name: '柳如烟',
          title: '协作已交付完成',
          detail: '商业化评估终稿已完成。',
          data: {
            summary: '商业化评估终稿已完成。',
            deliverable_artifacts: ['final_plan.md'],
            deliverable_versions: { 'final_plan.md': 1 },
          },
        },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={completedRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
          onArchiveDelivery={onArchiveDelivery}
          onDispatchDelivery={onDispatchDelivery}
        />,
      )
    })

    // 1) Archive & Dispatch buttons appear on the delivery card and fire callbacks
    const deliveryCard = container.querySelector('[data-testid="collab-auto-delivery-card"]')!
    const archiveBtn = Array.from(deliveryCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('沉淀决议'),
    ) as HTMLButtonElement | undefined
    const dispatchBtn = Array.from(deliveryCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('派去执行'),
    ) as HTMLButtonElement | undefined
    expect(archiveBtn).toBeTruthy()
    expect(dispatchBtn).toBeTruthy()
    await act(async () => {
      archiveBtn?.click()
      dispatchBtn?.click()
    })
    expect(onArchiveDelivery).toHaveBeenCalledTimes(1)
    expect(onDispatchDelivery).toHaveBeenCalledTimes(1)

    // 2) Clicking superseded artifact chip (delivered v1, latest v3) shows superseded banner in reader
    const supersededChip = Array.from(deliveryCard.querySelectorAll('.mc-art-chip')).find((b) =>
      b.textContent?.includes('final_plan.md'),
    ) as HTMLButtonElement | undefined
    expect(supersededChip).toBeTruthy()
    await act(async () => {
      supersededChip?.click()
    })
    await act(async () => {
      resolveFastB('最新版 v3 正文')
    })
    expect(container.querySelector('[data-testid="mc-artifact-superseded-banner"]')?.textContent).toContain(
      '当前展示最新 v3（该轮交付时为 v1）',
    )

    // 3) Grouped artifact directory picker separates 正式交付 vs 过程制品 and guards A->B loading race
    const pickerBtn = container.querySelector('[data-testid="mc-art-picker-trigger"]') as HTMLButtonElement | null
    expect(pickerBtn).toBeTruthy()
    await act(async () => {
      pickerBtn?.click()
    })
    const pickerMenu = container.querySelector('[data-testid="mc-art-picker-menu"]')!
    expect(pickerMenu).toBeTruthy()
    expect(pickerMenu.textContent).toContain('正式交付')
    expect(pickerMenu.textContent).toContain('过程制品')
    expect(pickerMenu.textContent).toContain('正式评审终稿')
    expect(pickerMenu.textContent).toContain('早期草稿笔记')

    // Click slow draft_a.md first, then quickly switch back to fast final_plan.md
    const draftItem = Array.from(pickerMenu.querySelectorAll('.mc-art-picker-item')).find((b) =>
      b.textContent?.includes('draft_a.md'),
    ) as HTMLButtonElement | undefined
    await act(async () => {
      draftItem?.click()
    })
    // Re-open picker and select final_plan.md before slow draft_a.md resolves
    await act(async () => {
      (container!.querySelector('[data-testid="mc-art-picker-trigger"]') as HTMLButtonElement).click()
    })
    const finalItem = Array.from(
      container.querySelectorAll('[data-testid="mc-art-picker-menu"] .mc-art-picker-item'),
    ).find((b) => b.textContent?.includes('final_plan.md')) as HTMLButtonElement | undefined
    await act(async () => {
      finalItem?.click()
    })
    await act(async () => {
      resolveFastB('稳定停留在最终版 B')
    })
    await act(async () => {
      resolveSlowA('迟到的旧草稿 A（必须被丢弃）')
    })

    const inspectorText = container.querySelector('[data-testid="mc-inspector"]')?.textContent || ''
    expect(inspectorText).toContain('final_plan.md')
    expect(inspectorText).toContain('稳定停留在最终版 B')
    expect(inspectorText).not.toContain('迟到的旧草稿 A')

    await act(async () => {
      root.unmount()
    })
  })

  it('renders a combined finite top-up button when multiple budget limits are exhausted simultaneously', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onResumeRun = vi.fn(async () => {})
    const multiLimitRun = makeRun({
      phase: 'paused',
      phase_label: '已暂停',
      pause_reason: 'KV加权预算已达上限 (1,000/1,000 tokens)',
      usage: {
        limits: {
          max_budget_tokens: 1000,
          warn_ratio: 0.8,
          max_wakes: 2,
          max_concurrent: 3,
          max_wall_seconds: 1800,
        },
        total: {
          input_tokens: 1000,
          cached_input_tokens: 0,
          output_tokens: 0,
          total_tokens: 1000,
          budget_tokens: 1000,
          cache_hit_rate: 0,
          wakes: 2,
        },
        started_at: 1700000000,
        warn_emitted: true,
        exhausted_reason: 'KV加权预算已达上限 (1,000/1,000 tokens)',
        exhausted_limits: ['budget_tokens', 'wakes'],
        elapsed_seconds: 120,
      },
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={multiLimitRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={onResumeRun}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => ({ queuedWhilePaused: true }))}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // 1) Bottom recovery bar exposes combined finite top-up instead of forcing Unlimited
    const recoveryBar = container!.querySelector('[data-testid="mc-bottom-recovery-bar"]')!
    expect(recoveryBar).toBeTruthy()
    const comboBtn = Array.from(recoveryBar.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('续 500K + 30 次唤醒 继续'),
    ) as HTMLButtonElement | undefined
    expect(comboBtn).toBeTruthy()
    await act(async () => {
      comboBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledWith({ add_budget_tokens: 500_000, add_wakes: 30 })

    // 2) Top `···` popover shares the exact same combined top-up label & payload
    onResumeRun.mockClear()
    const moreBtn = container!.querySelector('button[aria-label="更多操作与预算"]') as HTMLButtonElement | null
    expect(moreBtn).toBeTruthy()
    await act(async () => {
      moreBtn?.click()
    })
    const popComboBtn = Array.from(container!.querySelectorAll('.mc-pop-action')).find((b) =>
      b.textContent?.includes('续 500K + 30 次唤醒 继续'),
    ) as HTMLButtonElement | undefined
    expect(popComboBtn).toBeTruthy()
    await act(async () => {
      popComboBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledWith({ add_budget_tokens: 500_000, add_wakes: 30 })

    await act(async () => {
      root.unmount()
    })
  })

  it('distinguishes pending_review, reviewing, accepted (已验收) vs genuine takeover (代结单) and passes roundIndex on delivery callbacks', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onArchiveDelivery = vi.fn()
    const onDispatchDelivery = vi.fn()

    const reviewStateRun = makeRun({
      phase: 'running',
      phase_label: '自主推进中',
      pending_decision: null,
      members: [
        {
          agent_id: 'liuruyan',
          name: '如烟大帝',
          role: '主理人',
          is_lead: true,
          status: 'running',
          status_label: '执行中',
          note: '正在验收',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [],
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120, budget_tokens: 120, cache_hit_rate: 0, wakes: 1 },
          last_active_at: 1700000100,
        },
        {
          agent_id: 'acp_idle',
          name: 'enzjjq',
          role: '独立评审',
          is_lead: false,
          status: 'idle',
          status_label: '待命',
          note: '已提交报告',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [{ id: 'T01', title: '视觉评审', status: 'in_progress', review_state: 'pending_review' }],
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120, budget_tokens: 120, cache_hit_rate: 0, wakes: 1 },
          last_active_at: 1700000100,
        },
        {
          agent_id: 'acp_reviewing',
          name: 'Codex',
          role: '复核员',
          is_lead: false,
          status: 'running',
          status_label: '执行中',
          note: '正在复核',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [{ id: 'T02', title: '架构复核', status: 'in_progress', review_state: 'pending_review' }],
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120, budget_tokens: 120, cache_hit_rate: 0, wakes: 2 },
          last_active_at: 1700000110,
        },
        {
          agent_id: 'peer_done',
          name: '风浪',
          role: '研究员',
          is_lead: false,
          status: 'idle',
          status_label: '待命',
          note: '',
          last_reply: '',
          paused_by_user: false,
          wait: null,
          tasks: [
            { id: 'T03', title: '数据核查', status: 'completed', review_state: 'accepted' },
            { id: 'T04', title: '兜底补录', status: 'completed', review_state: 'takeover' },
          ],
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, total_tokens: 120, budget_tokens: 120, cache_hit_rate: 0, wakes: 1 },
          last_active_at: 1700000090,
        },
      ],
      work_groups: [
        {
          id: 'T01',
          title: '视觉评审',
          description: '',
          status: 'in_progress',
          review_state: 'pending_review',
          submitted_at: 1700000095,
          owner_id: 'acp_idle',
          owner_name: 'enzjjq',
          created_by: 'liuruyan',
          depends_on: [],
          artifact_refs: ['enzjjq_report.md'],
          required: true,
          note: '已提交待验收',
          round_index: 1,
          updated_at: 1700000095,
        },
        {
          id: 'T02',
          title: '架构复核',
          description: '',
          status: 'in_progress',
          review_state: 'pending_review',
          submitted_at: 1700000096,
          owner_id: 'acp_reviewing',
          owner_name: 'Codex',
          created_by: 'liuruyan',
          depends_on: [],
          artifact_refs: [],
          required: true,
          note: '二轮复核中',
          round_index: 1,
          updated_at: 1700000110,
        },
        {
          id: 'T03',
          title: '数据核查',
          description: '',
          status: 'completed',
          review_state: 'accepted',
          owner_id: 'peer_done',
          owner_name: '风浪',
          completed_by: 'liuruyan',
          completed_by_name: '如烟大帝',
          created_by: 'liuruyan',
          depends_on: [],
          artifact_refs: ['data.md'],
          required: true,
          note: '核验达标',
          round_index: 1,
          updated_at: 1700000090,
        },
        {
          id: 'T04',
          title: '兜底补录',
          description: '',
          status: 'completed',
          review_state: 'takeover',
          owner_id: 'peer_done',
          owner_name: '风浪',
          completed_by: 'liuruyan',
          completed_by_name: '如烟大帝',
          created_by: 'liuruyan',
          depends_on: [],
          artifact_refs: [],
          required: true,
          note: '成员未提交，主理人接管',
          round_index: 1,
          updated_at: 1700000092,
        },
      ],
      artifacts: [
        {
          name: 'enzjjq_report.md',
          owner_id: 'acp_idle',
          version: 1,
          summary: '独立评审',
          size_bytes: 500,
          content_type: 'text/markdown',
          updated_at: 1700000095,
          updated_by: 'acp_idle',
        },
        {
          name: 'data.md',
          owner_id: 'peer_done',
          version: 1,
          summary: '数据核查',
          size_bytes: 300,
          content_type: 'text/markdown',
          updated_at: 1700000088,
          updated_by: 'peer_done',
        },
      ],
      round_deliveries: [
        {
          round_index: 1,
          seq: 30,
          ts: 1700000200,
          summary: '最终裁决摘要',
          deliverable_artifacts: ['data.md'],
          deliverable_versions: { 'data.md': 1 },
          written_artifacts: [{ name: 'data.md', version: 1 }],
          completion_kind: 'full',
          incomplete_required_tasks: [],
          trigger: null,
        },
      ],
      final_summary: '最终裁决摘要',
      deliverable_artifacts: ['data.md'],
      timeline: [
        {
          seq: 30,
          type: 'run.completed',
          category: 'system',
          ts: 1700000200,
          actor_id: 'liuruyan',
          actor_name: '如烟大帝',
          title: '协作已交付完成',
          detail: '最终裁决摘要',
          data: { summary: '最终裁决摘要', deliverable_artifacts: ['data.md'] },
        },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={reviewStateRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={vi.fn(async () => {})}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
          onArchiveDelivery={onArchiveDelivery}
          onDispatchDelivery={onDispatchDelivery}
        />,
      )
    })

    // Expand collapsed process list (since completed delivery collapses process by default)
    const foldToggle = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开过程'),
    ) as HTMLButtonElement | undefined
    expect(foldToggle).toBeTruthy()
    await act(async () => {
      foldToggle?.click()
    })

    const fullText = container.textContent || ''
    expect(fullText).toContain('待验收')
    expect(fullText).toContain('复核中')

    const acceptedPills = container.querySelectorAll('[data-testid="mc-task-accepted-pill"]')
    const proxyPills = container.querySelectorAll('[data-testid="mc-task-proxy-pill"]')
    expect(acceptedPills.length).toBe(1)
    expect(acceptedPills[0].textContent).toBe('已验收')
    expect(proxyPills.length).toBe(1)
    expect(proxyPills[0].textContent).toBe('代结单')

    // Delivery buttons pass roundIndex=1
    const deliveryCard = container.querySelector('[data-testid="collab-auto-delivery-card"]')!
    const archiveBtn = Array.from(deliveryCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('沉淀决议'),
    ) as HTMLButtonElement | undefined
    const dispatchBtn = Array.from(deliveryCard.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('派去执行'),
    ) as HTMLButtonElement | undefined
    await act(async () => {
      archiveBtn?.click()
      dispatchBtn?.click()
    })
    expect(onArchiveDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ roundIndex: 1, deliverableArtifacts: ['data.md'] }),
    )
    expect(onDispatchDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ roundIndex: 1, deliverableArtifacts: ['data.md'] }),
    )

    await act(async () => {
      root.unmount()
    })
  })

  it('disables member pause while whole run is paused and exposes one-click member resume bar when blocked on user-paused member', async () => {
    const onToggleMemberPause = vi.fn(async () => {})
    const root = createRoot(container)

    // 1) Whole run paused, member not individually paused -> member pause button is disabled
    const globalPausedRun = makeRunView({
      phase: 'paused',
      phase_label: '已暂停',
      pause_reason: 'KV加权预算已达上限 (2,100,000/1,500,000 tokens)',
      headline: '已暂停：KV加权预算已达上限 (2,100,000/1,500,000 tokens)',
      members: [
        {
          ...makeRunView().members[0],
          status: 'waiting_peer',
          paused_by_user: false,
        },
        {
          ...makeRunView().members[1],
          agent_id: 'enzjjq',
          name: 'enzjjq',
          status: 'paused',
          paused_by_user: false,
        },
      ],
      work_groups: [
        {
          ...makeRunView().work_groups[0],
          id: 'T03',
          title: '外部成员与交付质量',
          owner_id: 'enzjjq',
          owner_name: 'enzjjq',
          status: 'in_progress',
        },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={globalPausedRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={onToggleMemberPause}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    // Expand enzjjq inline row and verify member pause button is disabled during global pause
    const rowMain = Array.from(container.querySelectorAll('.mc-flow-main')).find((el) =>
      el.textContent?.includes('外部成员与交付质量'),
    ) as HTMLButtonElement | undefined
    expect(rowMain).toBeTruthy()
    await act(async () => {
      rowMain?.click()
    })
    const inlinePauseBtn = Array.from(container.querySelectorAll('.mc-inline-foot button')).find(
      (b) => b.textContent?.trim() === '暂停',
    ) as HTMLButtonElement | undefined
    expect(inlinePauseBtn).toBeTruthy()
    expect(inlinePauseBtn?.disabled).toBe(true)

    // 2) Whole run running, 0 active members, enzjjq individually paused -> dedicated bottom recovery bar appears
    const blockedOnPausedMemberRun = makeRunView({
      phase: 'running',
      phase_label: '自主推进中',
      pause_reason: null,
      headline: '成员 enzjjq 已单独暂停，恢复后自动继续推进。',
      needs_user_attention: true,
      members: [
        {
          ...makeRunView().members[0],
          status: 'waiting_peer',
          paused_by_user: false,
        },
        {
          ...makeRunView().members[1],
          agent_id: 'enzjjq',
          name: 'enzjjq',
          status: 'paused',
          paused_by_user: true,
        },
      ],
    })

    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={blockedOnPausedMemberRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={onToggleMemberPause}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })

    const memberPausedBar = container.querySelector(
      '[data-testid="mc-member-paused-recovery-bar"]',
    ) as HTMLElement | null
    expect(memberPausedBar).toBeTruthy()
    expect(memberPausedBar?.textContent).toContain('成员 enzjjq 已单独暂停')
    const resumeMemberBtn = Array.from(memberPausedBar?.querySelectorAll('button') || []).find((b) =>
      b.textContent?.includes('恢复 enzjjq'),
    ) as HTMLButtonElement | undefined
    expect(resumeMemberBtn).toBeTruthy()
    await act(async () => {
      resumeMemberBtn?.click()
    })
    expect(onToggleMemberPause).toHaveBeenCalledWith('enzjjq', true)

    // 3) Authoritative stalled_members surfaces non-destructive [继续等待] + [中断并保留草稿] strip,
    // and [继续等待] only snoozes the current stall_generation (re-appears when member recovers & stalls again).
    onToggleMemberPause.mockClear()
    const makeStalledRun = (stallGeneration: number) =>
      makeRunView({
        phase: 'running',
        phase_label: '自主推进中',
        paused_blocking_members: [],
        stalled_members: [
          {
            agent_id: 'enzjjq',
            name: 'enzjjq',
            wake: 2,
            stall_generation: stallGeneration,
            idle_seconds: 125,
            pending_tools_count: 1,
            pending_tool_names: ['execute_command'],
            has_text_output: true,
            reason: '正文已输出，仍有 1 个外部工具未结束，已连续 2 分钟无新增进度',
          },
        ],
      })
    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={makeStalledRun(0)}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={onToggleMemberPause}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })
    let stallBar = container.querySelector('[data-testid="mc-stalled-member-bar"]') as HTMLElement | null
    expect(stallBar).toBeTruthy()
    expect(stallBar?.textContent).toContain('仍有 1 个外部工具未结束')
    const keepWaitingBtn = Array.from(stallBar?.querySelectorAll('button') || []).find((b) =>
      b.textContent?.includes('继续等待'),
    ) as HTMLButtonElement | undefined
    expect(keepWaitingBtn).toBeTruthy()
    await act(async () => {
      keepWaitingBtn?.click()
    })
    expect(container.querySelector('[data-testid="mc-stalled-member-bar"]')).toBeNull()

    // Re-stall after progress (stall_generation=1) surfaces banner again!
    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={makeStalledRun(1)}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={vi.fn(async () => {})}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={onToggleMemberPause}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })
    stallBar = container.querySelector('[data-testid="mc-stalled-member-bar"]') as HTMLElement | null
    expect(stallBar).toBeTruthy()
    const interruptDraftBtn = Array.from(stallBar?.querySelectorAll('button') || []).find((b) =>
      b.textContent?.includes('中断并保留草稿'),
    ) as HTMLButtonElement | undefined
    expect(interruptDraftBtn).toBeTruthy()
    await act(async () => {
      interruptDraftBtn?.click()
    })
    expect(onToggleMemberPause).toHaveBeenCalledWith('enzjjq', false, { saveDraft: true })

    // 4) When ONLY wakes is exhausted, bottom recovery bar keeps [+30 wakes] and hides any "不限" button
    const onResumeWakesOnly = vi.fn(async () => {})
    const wakesOnlyRun = makeRunView({
      phase: 'paused',
      phase_label: '已暂停',
      pause_reason: '总唤醒次数已达上限',
      pending_decision: null,
      usage: {
        ...makeRunView().usage,
        total: {
          ...makeRunView().usage.total,
          wakes: 80,
        },
        exhausted_limits: ['wakes'],
        exhausted_reason: '总唤醒次数已达上限（80 / 80）',
      },
    })
    await act(async () => {
      root.render(
        <CollabAutonomousPanel
          run={wakesOnlyRun}
          expanded={true}
          onToggleExpanded={vi.fn()}
          onPauseRun={vi.fn(async () => {})}
          onResumeRun={onResumeWakesOnly}
          onStopRun={vi.fn(async () => {})}
          onToggleMemberPause={onToggleMemberPause}
          onSendInterjection={vi.fn(async () => {})}
          onSubmitDecision={vi.fn(async () => {})}
          onMarkSeen={vi.fn(async () => {})}
        />,
      )
    })
    const wakesBar = container.querySelector('[data-testid="mc-bottom-recovery-bar"]') as HTMLElement | null
    expect(wakesBar).toBeTruthy()
    const wakesButtons = Array.from(wakesBar?.querySelectorAll('button') || [])
    expect(wakesButtons.some((b) => b.textContent?.includes('不限'))).toBe(false)
    const addWakesBtn = wakesButtons.find((b) => b.className.includes('is-primary')) as HTMLButtonElement | undefined
    expect(addWakesBtn).toBeTruthy()
    await act(async () => {
      addWakesBtn?.click()
    })
    expect(onResumeWakesOnly).toHaveBeenCalledWith({ add_wakes: 30 })

    await act(async () => {
      root.unmount()
    })
  })
})
