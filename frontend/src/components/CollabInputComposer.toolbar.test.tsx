// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../api/chat'
import CollabInputComposer from './CollabInputComposer'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const AGENTS: Agent[] = [
  { id: 'liuruyan', name: '如烟大帝', role: '主理人', avatar: '' } as Agent,
  { id: 'fenglang', name: '风浪', role: '架构师', avatar: '' } as Agent,
]

let dispose: (() => void) | undefined
let originalResizeObserver: typeof ResizeObserver | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  if (originalResizeObserver !== undefined) {
    vi.stubGlobal('ResizeObserver', originalResizeObserver)
    originalResizeObserver = undefined
  }
  vi.restoreAllMocks()
})

function makeRect(left: number, width: number, height = 28): DOMRect {
  return {
    x: left,
    y: 0,
    left,
    top: 0,
    width,
    height,
    right: left + width,
    bottom: height,
    toJSON: () => ({}),
  } as DOMRect
}

/**
 * 模拟真实浏览器里各 data-compact 阶梯下底栏及每个左侧流内按钮的几何宽度：
 * - level 0: 宽松间距，左侧总宽 514px，右侧 138px（变更前确认 150px），chrome 30px
 * - level 1: 紧凑间距，左侧总宽 488px，右侧 136px（变更前确认 148px），chrome 24px
 * - level 2: 「只读护栏」缩为图标（-60px），左侧总宽 428px
 * - level 3: 「纯净盲审」缩为图标（-54px），左侧总宽 374px
 * - level 4: 「指定发言」缩为图标（-57px），左侧总宽 317px
 * - level 5: 右侧执行权限缩为图标（右侧降至 78px）
 * - level 6: 模式切换缩为图标（-96px），左侧总宽 221px
 */
function installToolbarGeometryMock(
  shellEl: HTMLDivElement,
  toolbarEl: HTMLDivElement,
  leftEl: HTMLDivElement,
  rightEl: HTMLDivElement,
  getWidth: () => number,
) {
  const computeLevel = () => Number(toolbarEl.dataset.compact || '0')

  const getMetrics = () => {
    const level = computeLevel()
    const totalWidth = getWidth()
    const padLeft = level >= 1 ? 10 : 12
    const padRight = level >= 1 ? 8 : 10
    const toolbarGap = level >= 1 ? 6 : 8
    const leftGap = level >= 1 ? 5 : 6

    const permLabel = rightEl.querySelector('.perm-selector-label')?.textContent || ''
    const isLongPerm = permLabel.length >= 5
    const rightWidth = level >= 5
      ? 78
      : (level >= 1 ? 136 : 138) + (isLongPerm ? 12 : 0)

    const leftWidth = Math.max(0, totalWidth - padLeft - padRight - toolbarGap - rightWidth)
    return { level, totalWidth, padLeft, toolbarGap, leftGap, rightWidth, leftWidth }
  }

  vi.spyOn(shellEl, 'getBoundingClientRect').mockImplementation(() => makeRect(0, getWidth(), 100))
  vi.spyOn(toolbarEl, 'getBoundingClientRect').mockImplementation(() => makeRect(0, getWidth(), 42))
  vi.spyOn(leftEl, 'getBoundingClientRect').mockImplementation(() => {
    const m = getMetrics()
    return makeRect(m.padLeft, m.leftWidth, 32)
  })
  vi.spyOn(rightEl, 'getBoundingClientRect').mockImplementation(() => {
    const m = getMetrics()
    return makeRect(m.padLeft + m.leftWidth + m.toolbarGap, m.rightWidth, 32)
  })

  const measureItemWidth = (el: HTMLElement, level: number): number => {
    if (el.classList.contains('collab-attach-btn')) return 28
    if (el.classList.contains('collab-mode-switch')) {
      if (level >= 6) return 73
      return level >= 1 ? 169 : 178
    }
    if (el.classList.contains('collab-speaker-trigger')) {
      if (el.classList.contains('has-selection')) return level >= 4 ? 156 : 184
      if (level >= 4) return 28
      return level >= 1 ? 86 : 94
    }
    if (el.classList.contains('collab-clean-blind-btn')) {
      if (level >= 3) return 28
      return level >= 1 ? 83 : 89
    }
    if (el.classList.contains('collab-parallel-policy-anchor')) {
      if (level >= 2) return 38
      return level >= 1 ? 98 : 101
    }
    return 0
  }

  const bindChildren = () => {
    Array.from(leftEl.children).forEach((node) => {
      const el = node as HTMLElement
      if (!el.hasAttribute('data-toolbar-item')) return
      vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
        const m = getMetrics()
        let cursor = m.padLeft
        const items = Array.from(leftEl.children).filter((c) => c.hasAttribute('data-toolbar-item')) as HTMLElement[]
        for (const item of items) {
          const w = measureItemWidth(item, m.level)
          if (item === el) return makeRect(cursor, w, 28)
          cursor += w + m.leftGap
        }
        return makeRect(cursor, 0, 28)
      })
    })
  }

  bindChildren()
  return { bindChildren }
}

describe('CollabInputComposer adaptive single-row toolbar collapse', () => {
  it('collapses 只读护栏 directly into icon pill at medium widths instead of wrapping, and recovers on widen', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    originalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)

    let currentWidth = 760
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    const renderComposer = (props?: Partial<Parameters<typeof CollabInputComposer>[0]>) => (
      <CollabInputComposer
        input=""
        isChatting={false}
        placeholder="输入议题..."
        sendLabel="发送"
        stopLabel="停止"
        participants={['liuruyan', 'fenglang']}
        agents={AGENTS}
        speakers={[]}
        collabMode="parallel"
        cleanBlind={false}
        onCleanBlindChange={vi.fn()}
        permissionMode="auto"
        onPermissionModeChange={vi.fn()}
        blindReadOnlyGuard
        onBlindReadOnlyGuardChange={vi.fn()}
        worktreeSandbox={false}
        onWorktreeSandboxChange={vi.fn()}
        onChooseFiles={vi.fn()}
        onCollabModeChange={vi.fn()}
        onSpeakersChange={vi.fn()}
        onInputChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        {...props}
      />
    )

    await act(async () => {
      root.render(renderComposer())
    })
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const shellEl = container.querySelector('.collab-composer-shell') as HTMLDivElement
    const toolbarEl = container.querySelector('.collab-input-toolbar') as HTMLDivElement
    const leftEl = container.querySelector('.collab-input-toolbar-left') as HTMLDivElement
    const rightEl = container.querySelector('.collab-input-toolbar-right') as HTMLDivElement

    const geom = installToolbarGeometryMock(shellEl, toolbarEl, leftEl, rightEl, () => currentWidth)
    const triggerResize = async (nextWidth: number) => {
      currentWidth = nextWidth
      await act(async () => {
        resizeCallback?.([] as unknown as ResizeObserverEntry[], {} as ResizeObserver)
      })
    }

    // 760px：全展开（tier 0）
    await triggerResize(760)
    expect(toolbarEl.dataset.compact).toBe('0')

    // 650px：默认间距（tier 0 需 ~684px）放不下，但收紧间距（tier 1 需 ~644px）刚好全文字单行放下
    await triggerResize(650)
    expect(toolbarEl.dataset.compact).toBe('1')

    // 640px（再窄 10px，tier 1 也溢出）：直接跃迁到 tier 2（只读护栏先变小图标，绝不先掉第二行）
    await triggerResize(640)
    expect(toolbarEl.dataset.compact).toBe('2')

    // 继续收窄：逐级收拢 纯净盲审(3) → 指定发言(4) → 执行权限(5) → 模式切换(6)
    await triggerResize(580)
    expect(toolbarEl.dataset.compact).toBe('3')

    await triggerResize(520)
    expect(toolbarEl.dataset.compact).toBe('4')

    await triggerResize(465)
    expect(toolbarEl.dataset.compact).toBe('5')

    await triggerResize(390)
    expect(toolbarEl.dataset.compact).toBe('6')

    // 重新拉宽窗口：平滑恢复回全展开（无滞留、无抖动）
    await triggerResize(760)
    expect(toolbarEl.dataset.compact).toBe('0')

    // 打开「只读护栏」浮层，不应把弹层宽度误算为底栏溢出
    const policyBtn = container.querySelector('.collab-parallel-policy-btn') as HTMLButtonElement
    await act(async () => {
      policyBtn.click()
    })
    const policyPanel = container.querySelector('.collab-parallel-policy-panel') as HTMLDivElement
    expect(policyPanel).toBeTruthy()
    vi.spyOn(policyPanel, 'getBoundingClientRect').mockReturnValue(makeRect(0, 900, 200))
    await triggerResize(755)
    expect(toolbarEl.dataset.compact).toBe('0')

    // 切换权限档位为更长的 5 字「变更前确认」，同一 650px 宽度下同步收拢「只读护栏」为图标
    currentWidth = 650
    await act(async () => {
      root.render(renderComposer({ permissionMode: 'confirm' }))
      geom.bindChildren()
    })
    expect(toolbarEl.dataset.compact).toBe('2')

    // 已选发言人（指定发言按钮变宽）即使在 720px 宽屏下也会主动把「只读护栏」收成图标保持单行
    currentWidth = 720
    await act(async () => {
      root.render(renderComposer({ speakers: ['liuruyan', 'fenglang'], permissionMode: 'auto' }))
      geom.bindChildren()
    })
    expect(toolbarEl.dataset.compact).toBe('2')

    // 切回「依次轮答」（无只读护栏胶囊），640px 下直接全展开
    currentWidth = 640
    await act(async () => {
      root.render(renderComposer({ collabMode: 'sequential', speakers: [], permissionMode: 'auto' }))
      geom.bindChildren()
    })
    expect(toolbarEl.dataset.compact).toBe('0')
  })

  it('hides parallel policy in autonomous mode, surfaces pre-check status, disables attachment entry, and blocks empty/attachment-only/blocked submits', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onSend = vi.fn()

    const renderAuto = (props?: Partial<Parameters<typeof CollabInputComposer>[0]>) => (
      <CollabInputComposer
        input=""
        isChatting={false}
        placeholder="自主协作：输入协作目标，交由 如烟大帝 统筹拆解并组织团队推进..."
        sendLabel="发送"
        stopLabel="停止"
        participants={['liuruyan', 'fenglang']}
        agents={AGENTS}
        speakers={[]}
        collabMode="parallel"
        autonomousMode={true}
        autonomousLeadName="如烟大帝"
        autonomousMemberCount={2}
        autonomousBlockReason={null}
        onAutonomousModeChange={vi.fn()}
        blindReadOnlyGuard
        onBlindReadOnlyGuardChange={vi.fn()}
        worktreeSandbox={false}
        onWorktreeSandboxChange={vi.fn()}
        onChooseFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onCollabModeChange={vi.fn()}
        onSpeakersChange={vi.fn()}
        onInputChange={vi.fn()}
        onSend={onSend}
        onStop={vi.fn()}
        {...props}
      />
    )

    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    // 1) Ready autonomous mode: parallel policy hidden, attach button disabled, pre-check shows lead, empty input cannot submit
    await act(async () => {
      root.render(renderAuto())
    })
    expect(container.querySelector('.collab-parallel-policy-btn')).toBeNull()
    const attachBtn = container.querySelector('.collab-attach-btn') as HTMLButtonElement | null
    expect(attachBtn?.disabled).toBe(true)
    const precheckBar = container.querySelector('[data-testid="collab-autonomous-precheck-bar"]')
    expect(precheckBar?.textContent).toContain('如烟大帝')
    expect((container.querySelector('.send-button-modern') as HTMLButtonElement).disabled).toBe(true)

    // 2) Draft attachments present: warning bar shown, cannot submit even with text, attachments kept intact
    await act(async () => {
      root.render(
        renderAuto({
          input: '带着附件启动',
          autonomousBlockReason: 'has_attachments',
          attachments: [
            {
              id: 'att-1',
              name: 'spec.png',
              path: '/tmp/spec.png',
              kind: 'image',
              size: 1024,
              status: 'ok',
            } as any,
          ],
        }),
      )
    })
    expect(
      container.querySelector('[data-testid="collab-autonomous-precheck-bar"]')?.className,
    ).toContain('is-warn')
    expect(
      container.querySelector('[data-testid="collab-autonomous-precheck-bar"]')?.textContent,
    ).toContain('不支持携带附件')
    expect((container.querySelector('.send-button-modern') as HTMLButtonElement).disabled).toBe(true)

    // 3) All-ACP team (need_lead): warning bar shown before send, submit disabled
    await act(async () => {
      root.render(
        renderAuto({
          input: '评估架构',
          autonomousLeadName: null,
          autonomousBlockReason: 'need_lead',
          attachments: [],
        }),
      )
    })
    expect(
      container.querySelector('[data-testid="collab-autonomous-precheck-bar"]')?.textContent,
    ).toContain('自有伙伴担任主理人')
    expect((container.querySelector('.send-button-modern') as HTMLButtonElement).disabled).toBe(true)

    // 4) Valid text + ready lead + zero attachments: submit enabled and fires onSend
    await act(async () => {
      root.render(renderAuto({ input: '评估自主协作界面', autonomousBlockReason: null, attachments: [] }))
    })
    const sendBtn = container.querySelector('.send-button-modern') as HTMLButtonElement
    expect(sendBtn.disabled).toBe(false)
    await act(async () => {
      sendBtn.click()
    })
    expect(onSend).toHaveBeenCalledTimes(1)
  })
})
