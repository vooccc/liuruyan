// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CollabHandoffBundle } from '../api/collabRuns'
import {
  buildAutonomousDeliveryContent,
  buildCouncilDecisionNoteDraft,
  buildCouncilToChatTaskBrief,
} from './collabHandoff'
import CouncilArchiveModal from './CouncilArchiveModal'
import CouncilHandoffModal from './CouncilHandoffModal'

function makeBundle(overrides: Partial<CollabHandoffBundle> = {}): CollabHandoffBundle {
  const longBody = `# 议事厅自主协作改版意见\n\n${'完整主报告裁决细则与源码依据。\n'.repeat(260)}`
  return {
    run_id: 'run_de5cb11782',
    round_index: 1,
    goal: '评估议事厅自主协作界面改版方案',
    lead_id: 'lead_1',
    lead_name: '如烟大帝',
    summary: '建议保留单栏，优先解决浅色对比度与交付卡分栏收缩。',
    completion_kind: 'full',
    incomplete_required_tasks: [],
    primary_artifact: {
      name: 'collab_design_review.md',
      version: 1,
      latest_version: 1,
      owner_id: 'lead_1',
      owner_name: '如烟大帝',
      summary: '自主协作界面改版意见',
      size_bytes: longBody.length,
      path: '~\\.liuruyan-dev\\collab_runs\\run_de5cb11782\\artifacts\\collab_design_review.md',
      tier: 'primary',
      content: longBody,
      truncated: false,
    },
    supporting_artifacts: [
      {
        name: 'enzjjq_report.md',
        version: 1,
        latest_version: 1,
        owner_id: 'acp_1',
        owner_name: 'enzjjq',
        summary: '独立视觉与交互评审报告',
        size_bytes: 13095,
        path: '~\\.liuruyan-dev\\collab_runs\\run_de5cb11782\\artifacts\\enzjjq_report.md',
        tier: 'formal_supporting',
      },
      {
        name: 'enzjjq_report_reply_w2.md',
        version: 1,
        latest_version: 1,
        owner_id: 'acp_1',
        owner_name: 'enzjjq',
        summary: '定向复核补充',
        size_bytes: 2206,
        path: '~\\.liuruyan-dev\\collab_runs\\run_de5cb11782\\artifacts\\enzjjq_report_reply_w2.md',
        tier: 'process_reference',
      },
    ],
    deliverable_artifacts: ['collab_design_review.md', 'enzjjq_report.md'],
    ...overrides,
  }
}

describe('P0 Autonomous Handoff & Archive Closure', () => {
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(() => {
    container?.remove()
    container = null
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('builds structured handoff task brief with run_id, version, full primary report (>3600 chars), supporting tiers, and decision boundary', () => {
    const bundle = makeBundle()
    const brief = buildCouncilToChatTaskBrief({
      councilTitle: '自主协作界面评审',
      adoptedAgentName: '如烟大帝',
      adoptedContent: bundle.summary,
      autonomousBundle: bundle,
      locale: 'zh-CN',
    })

    expect(brief).toContain('run_de5cb11782')
    expect(brief).toContain('collab_design_review.md` @ v1')
    expect(brief).toContain('主报告正文（collab_design_review.md @ v1）')
    expect(brief).toContain('完整主报告裁决细则与源码依据。')
    // Must preserve full primary report (> 4000 chars, not truncated at legacy 3600 cap)
    expect(brief.length).toBeGreaterThan(4000)
    expect(brief).toContain('[正式依据] `enzjjq_report.md` @ v1')
    expect(brief).toContain('[过程记录] `enzjjq_report_reply_w2.md` @ v1')
    expect(brief).toContain('不得覆盖主报告已做出的取舍')
  })

  it('builds decision archive draft preserving full primary report and provenance', () => {
    const bundle = makeBundle()
    const draft = buildCouncilDecisionNoteDraft({
      councilTitle: '自主协作界面评审',
      participantNames: ['如烟大帝', 'enzjjq'],
      bubbles: [],
      autonomousBundle: bundle,
      locale: 'zh-CN',
    })

    expect(draft).toContain('run_de5cb11782')
    expect(draft).toContain('评估议事厅自主协作界面改版方案')
    expect(draft).toContain('主报告正文（collab_design_review.md @ v1）')
    expect(draft.length).toBeGreaterThan(4000)
    expect(buildAutonomousDeliveryContent(bundle, { locale: 'en-US' })).toContain('Primary Report')
  })

  it('hydrates CouncilHandoffModal and CouncilArchiveModal asynchronously without clobbering manual user edits', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const bundle = makeBundle()

    // 1) CouncilHandoffModal: opens while loading, then hydrates full bundle when untouched
    await act(async () => {
      root.render(
        <CouncilHandoffModal
          open={true}
          onClose={vi.fn()}
          agents={[{ id: 'lead_1', name: '如烟大帝' } as any]}
          councilTitle="界面评审"
          adoptedAgentId="lead_1"
          adoptedAgentName="如烟大帝"
          adoptedContent="初始摘要"
          workspacePath="."
          autonomousBundle={null}
          bundleLoading={true}
          bundleRunId="run_de5cb11782"
          onConfirm={vi.fn()}
        />,
      )
    })

    expect(document.querySelector('[data-testid="council-handoff-bundle-status"]')?.textContent).toContain(
      '正在载入主报告',
    )

    await act(async () => {
      root.render(
        <CouncilHandoffModal
          open={true}
          onClose={vi.fn()}
          agents={[{ id: 'lead_1', name: '如烟大帝' } as any]}
          councilTitle="界面评审"
          adoptedAgentId="lead_1"
          adoptedAgentName="如烟大帝"
          adoptedContent="初始摘要"
          workspacePath="."
          autonomousBundle={bundle}
          bundleLoading={false}
          bundleRunId="run_de5cb11782"
          onConfirm={vi.fn()}
        />,
      )
    })

    const textarea = document.querySelector('#council-handoff-brief') as HTMLTextAreaElement
    expect(textarea.value).toContain('run_de5cb11782')
    expect(textarea.value).toContain('主报告正文（collab_design_review.md @ v1）')
    expect(document.querySelector('[data-testid="council-handoff-bundle-status"]')?.textContent).toContain(
      '已写入主报告：collab_design_review.md @ v1',
    )

    // 2) CouncilArchiveModal: respects user edits if user typed before bundle arrives, blocks accidental save, and lets user insert report explicitly
    await act(async () => {
      root.render(
        <CouncilArchiveModal
          open={true}
          onClose={vi.fn()}
          councilTitle="界面评审"
          participantNames={['如烟大帝', 'enzjjq']}
          workspacePath="."
          bubbles={[]}
          autonomousBundle={null}
          bundleLoading={true}
          bundleRunId="run_de5cb11782"
        />,
      )
    })
    // While loading, primary save button MUST be disabled
    expect((document.querySelector('.council-modal-footer .is-primary') as HTMLButtonElement).disabled).toBe(true)

    const archiveArea = document.querySelector('#council-archive-content') as HTMLTextAreaElement
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )?.set
    await act(async () => {
      nativeSetter?.call(archiveArea, '用户手写自定义决议正文')
      archiveArea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(archiveArea.value).toBe('用户手写自定义决议正文')

    await act(async () => {
      root.render(
        <CouncilArchiveModal
          open={true}
          onClose={vi.fn()}
          councilTitle="界面评审"
          participantNames={['如烟大帝', 'enzjjq']}
          workspacePath="."
          bubbles={[]}
          autonomousBundle={bundle}
          bundleLoading={false}
          bundleRunId="run_de5cb11782"
        />,
      )
    })
    // Manual edit MUST NOT be overwritten, status must honestly warn report isn't inserted, and save stays blocked until resolved
    expect((document.querySelector('#council-archive-content') as HTMLTextAreaElement).value).toBe(
      '用户手写自定义决议正文',
    )
    expect(document.querySelector('[data-testid="council-archive-bundle-status"]')?.textContent).toContain(
      '尚未写入正文',
    )
    expect((document.querySelector('.council-modal-footer .is-primary') as HTMLButtonElement).disabled).toBe(true)

    // Clicking "插入主报告" merges BOTH user's manual edit AND the full primary report, then enables save
    const insertBtn = document.querySelector('[data-testid="council-archive-insert-report"]') as HTMLButtonElement
    expect(insertBtn).toBeTruthy()
    await act(async () => {
      insertBtn.click()
    })
    const mergedText = (document.querySelector('#council-archive-content') as HTMLTextAreaElement).value
    expect(mergedText).toContain('用户手写自定义决议正文')
    expect(mergedText).toContain('主报告正文（collab_design_review.md @ v1）')
    expect((document.querySelector('.council-modal-footer .is-primary') as HTMLButtonElement).disabled).toBe(false)

    await act(async () => {
      root.unmount()
    })
  })

  it('propagates partial delivery warnings & incomplete required tasks and guards failed/truncated bundles', async () => {
    const partialBundle = makeBundle({
      completion_kind: 'partial',
      incomplete_required_tasks: [
        { id: 'T02', title: '执行完整回归测试', owner_id: 'qa_1', owner_name: 'QA', status: 'open' },
      ],
    })
    const brief = buildCouncilToChatTaskBrief({
      councilTitle: '界面评审',
      adoptedAgentName: '如烟大帝',
      adoptedContent: partialBundle.summary,
      autonomousBundle: partialBundle,
      locale: 'zh-CN',
    })
    const draft = buildCouncilDecisionNoteDraft({
      councilTitle: '界面评审',
      participantNames: ['如烟大帝'],
      bubbles: [],
      autonomousBundle: partialBundle,
      locale: 'zh-CN',
    })
    expect(brief).toContain('部分交付警示')
    expect(brief).toContain('T02')
    expect(brief).toContain('执行完整回归测试')
    expect(brief).toContain('不得视为已验收')
    expect(draft).toContain('部分交付警示')
    expect(draft).toContain('补齐并验收未完成必选任务：`T02` 执行完整回归测试')

    // Failed bundle blocks dispatch until user explicitly confirms summary-only or retries
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onRetry = vi.fn()
    const onConfirm = vi.fn()

    await act(async () => {
      root.render(
        <CouncilHandoffModal
          open={true}
          onClose={vi.fn()}
          agents={[{ id: 'lead_1', name: '如烟大帝' } as any]}
          councilTitle="界面评审"
          adoptedAgentId="lead_1"
          adoptedAgentName="如烟大帝"
          adoptedContent="仅摘要内容"
          workspacePath={null}
          autonomousBundle={null}
          bundleLoading={false}
          bundleRunId="run_de5cb11782"
          bundleError="历史版本快照缺失"
          onRetryBundle={onRetry}
          onConfirm={onConfirm}
        />,
      )
    })
    const primaryBtn = document.querySelector('.council-modal-footer .is-primary') as HTMLButtonElement
    expect(primaryBtn.disabled).toBe(true)
    expect(document.querySelector('[data-testid="council-handoff-bundle-status"]')?.textContent).toContain(
      '历史版本快照缺失',
    )
    const retryBtn = document.querySelector('[data-testid="council-handoff-retry-bundle"]') as HTMLButtonElement
    await act(async () => {
      retryBtn.click()
    })
    expect(onRetry).toHaveBeenCalledTimes(1)

    // Explicit opt-in "仅使用摘要" unlocks dispatch
    const useSummaryBtn = document.querySelector('[data-testid="council-handoff-use-summary"]') as HTMLButtonElement
    await act(async () => {
      useSummaryBtn.click()
    })
    expect((document.querySelector('.council-modal-footer .is-primary') as HTMLButtonElement).disabled).toBe(false)

    await act(async () => {
      root.unmount()
    })
  })

  it('guards text-only partial delivery after manual edits and rebuilds full partial constraints on insert-report', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onConfirm = vi.fn()
    const partialTextOnly = makeBundle({
      completion_kind: 'partial',
      incomplete_required_tasks: [
        { id: 'T02', title: 'UNFINISHED_QA', owner_id: 'peer', status: 'open' },
      ],
      primary_artifact: null,
      deliverable_artifacts: [],
    })

    // 1) Text-only partial delivery with manual edit during load MUST block submit until user resolves
    await act(async () => {
      root.render(
        <CouncilHandoffModal
          open={true}
          onClose={vi.fn()}
          agents={[{ id: 'lead_1', name: '如烟大帝' } as any]}
          councilTitle="部分交付验证"
          adoptedAgentId="lead_1"
          adoptedAgentName="如烟大帝"
          adoptedContent="初始摘要"
          workspacePath={null}
          autonomousBundle={null}
          bundleLoading={true}
          bundleRunId="run_de5cb11782"
          onConfirm={onConfirm}
        />,
      )
    })
    const area = document.querySelector('#council-handoff-brief') as HTMLTextAreaElement
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      setter?.call(area, `${area.value}\nMANUAL_NOTE`)
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      root.render(
        <CouncilHandoffModal
          open={true}
          onClose={vi.fn()}
          agents={[{ id: 'lead_1', name: '如烟大帝' } as any]}
          councilTitle="部分交付验证"
          adoptedAgentId="lead_1"
          adoptedAgentName="如烟大帝"
          adoptedContent="初始摘要"
          workspacePath={null}
          autonomousBundle={partialTextOnly}
          bundleLoading={false}
          bundleRunId="run_de5cb11782"
          onConfirm={onConfirm}
        />,
      )
    })
    expect((document.querySelector('.council-modal-footer .is-primary') as HTMLButtonElement).disabled).toBe(true)
    expect(document.querySelector('[data-testid="council-handoff-bundle-status"]')?.textContent).toContain(
      '部分交付警示',
    )

    // Clicking insert preserves MANUAL_NOTE AND injects partial warning + boundary constraint
    const insertBtn = document.querySelector('[data-testid="council-handoff-insert-report"]') as HTMLButtonElement
    await act(async () => {
      insertBtn.click()
    })
    const rebuilt = (document.querySelector('#council-handoff-brief') as HTMLTextAreaElement).value
    expect(rebuilt).toContain('MANUAL_NOTE')
    expect(rebuilt).toContain('UNFINISHED_QA')
    expect(rebuilt).toContain('未经验证的内容')
    expect((document.querySelector('.council-modal-footer .is-primary') as HTMLButtonElement).disabled).toBe(false)

    await act(async () => {
      root.unmount()
    })
  })
})
