// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
      b.textContent?.includes('不限上限'),
    )
    expect(topUpBtn).toBeTruthy()
    expect(unlimitedBtn).toBeTruthy()

    await act(async () => {
      topUpBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledWith({ add_budget_tokens: 500000 })

    await act(async () => {
      unlimitedBtn?.click()
    })
    expect(onResumeRun).toHaveBeenCalledWith({ unlimited_budget: true })

    await act(async () => {
      root.unmount()
    })
  })

  it('supports draggable split divider and full-width maximize reading for completed delivery', async () => {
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

    // Split resizer is present and right canvas opens on Delivery summary automatically
    expect(container.querySelector('[data-testid="mc-split-resizer"]')).toBeTruthy()
    expect(container.querySelector('[data-testid="collab-auto-delivery-card"]')?.textContent).toContain(
      '商业化路线已收敛完成',
    )

    // Toggle full-width maximize reading hides left rail & resizer
    const maxBtn = container.querySelector('[data-testid="mc-toggle-maximize"]') as HTMLButtonElement | null
    expect(maxBtn).toBeTruthy()
    await act(async () => {
      maxBtn?.click()
    })
    expect(container.querySelector('[data-testid="mc-split-resizer"]')).toBeNull()

    // Toggle back restores split rail & resizer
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
})
