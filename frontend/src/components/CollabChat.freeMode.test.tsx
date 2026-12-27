// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, SceneInfo } from '../api/chat'
import { CollabChat } from './CollabChat'
import {
  applyEventToCollabBubble,
  extractCollabTextFromSegments,
  isParticipantListTitle,
  partitionCollabTimelineItems,
} from './collabRuntime'
import { createCollabSmoothDispatcher } from './collabSmoothStream'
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

vi.mock('./UndercoverGamePanel', () => ({
  default: ({ sceneId }: { sceneId?: string }) => (
    <div data-testid="mock-undercover-panel">谁是卧底牌桌:{sceneId}</div>
  ),
}))

vi.mock('./WerewolfGamePanel', () => ({
  default: ({ sceneId }: { sceneId?: string }) => (
    <div data-testid="mock-werewolf-panel">狼人杀牌桌:{sceneId}</div>
  ),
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
  options?: {
    embedded?: boolean
    existingSessionId?: string
    sessionTitle?: string
    onDismissed?: (sid?: string, scId?: string) => void
  },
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
        sessionTitle={options?.sessionTitle}
        onDismissed={options?.onDismissed}
      />,
    )
  })
  return container
}

describe('CollabChat free mode vs game scene UI', () => {
  it('hides the obsolete 4-stage phase progress track and uses free placeholder in free mode', () => {
    const container = renderCollab(makeScene('free'))

    expect(container.querySelector('.collab-phase-track')).toBeNull()
    const textarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement | null
    expect(textarea).not.toBeNull()
    expect(textarea?.placeholder).toBe(COLLAB_UI_TEXT.freeInputPlaceholder)
  })

  it('mounts UndercoverGamePanel and hides chat composer in undercover game scenes', async () => {
    const gameScene: SceneInfo = {
      ...makeScene('game'),
      shared_context: { game_type: 'undercover' },
    }
    const container = renderCollab(gameScene, {
      sessionTitle: '周五卧底局',
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.querySelector('.collab-phase-track')).toBeNull()
    expect(container.querySelector('.collab-header-title')?.textContent).toBe('周五卧底局')
    expect(container.querySelector('.collab-header-scene-seal')?.textContent).toBe('谁是卧底')
    expect(container.querySelector('[data-testid="mock-undercover-panel"]')?.textContent).toContain('scene-game')
    expect(container.querySelector('.collab-input-textarea')).toBeNull()
  })

  it('mounts WerewolfGamePanel and displays 狼人杀 seal in werewolf game scenes', async () => {
    const wwScene: SceneInfo = {
      ...makeScene('game'),
      shared_context: { game_type: 'werewolf' },
    }
    const container = renderCollab(wwScene, {
      sessionTitle: '午夜狼人杀局',
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.querySelector('.collab-header-title')?.textContent).toBe('午夜狼人杀局')
    expect(container.querySelector('.collab-header-scene-seal')?.textContent).toBe('狼人杀')
    expect(container.querySelector('[data-testid="mock-werewolf-panel"]')?.textContent).toContain('scene-game')
    expect(container.querySelector('.collab-input-textarea')).toBeNull()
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

  it('reveals single thinking prose in one click on the thought-rail without nested double-click box', () => {
    const scene = makeScene('free')
    useCollabStreamStore.getState().setBubbles('collab-sess-thought', [
      {
        id: 'b-agent-1',
        agentId: 'ruyan',
        agentName: '如烟大帝',
        avatar: '',
        content: '是，老板。',
        isStreaming: false,
        segments: [
          { type: 'thinking', content: '先权衡语气，保持从容克制。' },
          { type: 'text', content: '是，老板。' },
        ],
        chainExpanded: false,
        model: 'hy4flash-free',
        durationMs: 17200,
      },
    ])

    const container = renderCollab(scene, {
      embedded: true,
      existingSessionId: 'collab-sess-thought',
    })

    const toggle = container.querySelector('.collab-chain-toggle') as HTMLButtonElement | null
    expect(toggle).not.toBeNull()
    expect(toggle?.textContent).toContain('思考过程')
    expect(container.querySelector('.collab-thought-prose')).toBeNull()

    // 一键展开：直接呈现思考正文，不再嵌套二级「思考 >」折叠框，且与后续思考/工具/正文统一收纳在纯白气泡内同轴排布
    act(() => {
      toggle!.click()
    })
    const shell = container.querySelector('.collab-chain-shell.is-thinking-item')
    const bubbleCard = container.querySelector('.collab-bubble-card.is-agent')
    expect(shell).not.toBeNull()
    expect(bubbleCard).not.toBeNull()
    expect(bubbleCard?.contains(shell)).toBe(true)
    const prose = container.querySelector('.collab-thought-prose')
    expect(prose).not.toBeNull()
    expect(prose?.textContent).toContain('先权衡语气，保持从容克制。')
    expect(container.querySelector('.collab-chain-segment.thinking')).toBeNull()
  })

  it('auto-collapses prior thinking when tools run, keeps unified timeline inside bubble without stray caret, and folds rail on first content chunk', () => {
    const scene = makeScene('free')
    // 1) 流式多步接力：第 1 段思考 → 工具已完成 → 第 2 段思考进行中（尚无正文）
    useCollabStreamStore.getState().setBubbles('collab-sess-relay', [
      {
        id: 'b-agent-relay',
        agentId: 'fenglang',
        agentName: '风浪',
        avatar: '',
        content: '',
        isStreaming: true,
        segments: [
          { type: 'thinking', content: '第一段思考：先检查目录结构。' },
          { type: 'tool_call', tool_use_id: 'tc-1', tool_name: 'list_dir', input: { path: '.' } },
          { type: 'tool_result', tool_use_id: 'tc-1', result: 'main.py' },
          { type: 'thinking', content: '第二段思考：目录清楚了，准备整理结论。' },
        ],
        chainExpanded: true,
        chainUserToggled: false,
      },
    ])

    const container = renderCollab(scene, {
      embedded: true,
      existingSessionId: 'collab-sess-relay',
    })

    // 统一收纳在纯白气泡内（与并行泳道一致），且不渲染多余的 ▍ 块状光标
    const relayCard = container.querySelector('.collab-bubble-card.is-agent')
    expect(relayCard).not.toBeNull()
    expect(container.querySelector('.collab-stream-caret')).toBeNull()
    // 思考过程与单条工具调用彻底分开扁平渲染：第 1 段思考已自动折叠，单工具直接渲染无外层套娃，第 2 段思考保持限高流式展开
    const thinkingShells = relayCard!.querySelectorAll('.collab-chain-shell.is-thinking-item')
    expect(thinkingShells.length).toBe(2)
    expect(thinkingShells[0].classList.contains('is-expanded')).toBe(false)
    expect(thinkingShells[1].classList.contains('is-expanded')).toBe(true)
    const liveProse = thinkingShells[1].querySelector('.collab-thought-prose.is-streaming')
    expect(liveProse).not.toBeNull()
    expect(liveProse?.textContent).toContain('第二段思考')
    expect(relayCard!.querySelector('.collab-single-tool-slot')).not.toBeNull()
    expect(relayCard!.querySelector('.collab-chain-shell.is-tool-group')).toBeNull()

    // 2) applyEventToCollabBubble：首段真实正文到来时自动收拢外层过程轨；用户手动展开后不被覆盖
    const currentBubble = useCollabStreamStore.getState().buckets['collab-sess-relay'].bubbles[0]
    const afterSpoken = applyEventToCollabBubble(currentBubble, {
      type: 'agent_content',
      agent_id: 'fenglang',
      content: '检查完毕，结论如下。',
    })
    expect(afterSpoken.chainExpanded).toBe(false)

    const userPinned = applyEventToCollabBubble(
      { ...currentBubble, chainExpanded: true, chainUserToggled: true },
      { type: 'agent_content', agent_id: 'fenglang', content: '检查完毕，结论如下。' },
    )
    expect(userPinned.chainExpanded).toBe(true)
  })

  it('shows only turn count after scene seal even when session has a custom topic title', () => {
    expect(
      isParticipantListTitle(
        '如烟大帝、如烟、韩清雪、风浪...',
        ['如烟大帝', '柳如烟', '韩清雪', '风浪'],
        ['ruyan', 'liuruyan', 'hanqingxue', 'fenglang'],
      ),
    ).toBe(true)
    expect(
      isParticipantListTitle('各人自查人设', ['如烟大帝', '风浪'], ['ruyan', 'fenglang']),
    ).toBe(false)

    const container = renderCollab(makeScene('free'), {
      embedded: true,
      sessionTitle: '各人自查人设',
    })
    expect(container.querySelector('.collab-header-title')?.textContent).toBe('各人自查人设')
    const meta = container.querySelector('.collab-header-meta')?.textContent || ''
    expect(meta).toBe('第 2 轮')
    expect(meta).not.toContain('如烟大帝')
  })

  it('renders separated thinking, flat single tools, and text strictly chronologically so live tools stay at the bottom', () => {
    const completedSegments = [
      { type: 'thinking' as const, content: '先读一遍设定文件。' },
      { type: 'text' as const, content: '我先把核心设定文件实际读一遍再汇报，不凭记忆。' },
      { type: 'tool_call' as const, tool_use_id: 'tc-read-1', tool_name: 'read_file', input: { path: 'persona.md' } },
      { type: 'tool_result' as const, tool_use_id: 'tc-read-1', result: 'ok' },
      { type: 'thinking' as const, content: '读完了，整理汇报。' },
      { type: 'text' as const, content: '查完了，我这份人设的根在这里。' },
    ]
    const items = partitionCollabTimelineItems(completedSegments)
    expect(items.map((it) => it.kind)).toEqual(['thinking', 'text', 'tools', 'thinking', 'text'])
    expect(extractCollabTextFromSegments(completedSegments)).toBe(
      '我先把核心设定文件实际读一遍再汇报，不凭记忆。\n\n查完了，我这份人设的根在这里。',
    )

    // 1) 流式进行中：正文1后触发单个工具调用 → 顶部思考1自动折起，单工具卡直接落在正文1正下方（不套外层「调用过程」壳）
    useCollabStreamStore.getState().setBubbles('collab-sess-interleaved', [
      {
        id: 'b-agent-interleaved',
        agentId: 'ruyan',
        agentName: '如烟大帝',
        avatar: '',
        content: '我先把核心设定文件实际读一遍再汇报，不凭记忆。',
        isStreaming: true,
        segments: completedSegments.slice(0, 3),
        chainExpanded: true,
      },
    ])

    const container = renderCollab(makeScene('free'), {
      embedded: true,
      existingSessionId: 'collab-sess-interleaved',
    })

    const streamChildren = Array.from(container.querySelector('.collab-flat-stream')!.children)
    expect(streamChildren).toHaveLength(3)
    // 顺序必须严格在同一气泡内按时间线同轴排布：思考1(已折叠) → 正文1 → 单工具卡（绝不把首次思考割裂在气泡外，也不套外层「调用过程」）
    expect(streamChildren[0].classList.contains('is-thinking-item')).toBe(true)
    expect(streamChildren[0].classList.contains('is-expanded')).toBe(false)
    expect(streamChildren[1].classList.contains('collab-flat-text')).toBe(true)
    expect(streamChildren[1].textContent).toContain('不凭记忆。')
    expect(streamChildren[2].classList.contains('collab-single-tool-slot')).toBe(true)
    expect(container.querySelector('.collab-chain-shell.is-tool-group')).toBeNull()
    expect(container.querySelector('.collab-external-stream')).toBeNull()

    // 2) 后续思考2与正文2到达并结束后：严格按 思考1(已折叠) → 正文1 → 单工具卡 → 思考2(已折叠) → 正文2 同轴扁平排布
    act(() => {
      useCollabStreamStore.getState().setBubbles('collab-sess-interleaved', [
        {
          id: 'b-agent-interleaved',
          agentId: 'ruyan',
          agentName: '如烟大帝',
          avatar: '',
          content: extractCollabTextFromSegments(completedSegments),
          isStreaming: false,
          segments: completedSegments,
          chainExpanded: false,
        },
      ])
    })

    const finalChildren = Array.from(container.querySelector('.collab-flat-stream')!.children)
    expect(finalChildren).toHaveLength(5)
    expect(finalChildren[0].classList.contains('is-thinking-item')).toBe(true)
    expect(finalChildren[0].classList.contains('is-expanded')).toBe(false)
    expect(finalChildren[1].textContent).toContain('不凭记忆。')
    expect(finalChildren[2].classList.contains('collab-single-tool-slot')).toBe(true)
    expect(finalChildren[3].classList.contains('is-thinking-item')).toBe(true)
    expect(finalChildren[3].classList.contains('is-expanded')).toBe(false)
    expect(finalChildren[4].textContent).toContain('查完了')
  })

  it('holds multi-tool batch expanded during 700ms display lock, then auto-collapses even while still streaming waiting for next turn', () => {
    vi.useFakeTimers()
    try {
      const now = Date.now()
      useCollabStreamStore.getState().setBubbles('collab-sess-tool-hold', [
        {
          id: 'b-agent-hold',
          agentId: 'ruyan',
          agentName: '如烟大帝',
          avatar: '',
          content: '先读两份源码。',
          isStreaming: true,
          segments: [
            { type: 'text', content: '先读两份源码。' },
            { type: 'tool_call', tool_use_id: 'tc-a', tool_name: 'read_file', input: { path: 'a.py' }, firstSeenAt: now },
            { type: 'tool_result', tool_use_id: 'tc-a', result: 'ok' },
            { type: 'tool_call', tool_use_id: 'tc-b', tool_name: 'grep', input: { pattern: 'collab' }, firstSeenAt: now },
            { type: 'tool_result', tool_use_id: 'tc-b', result: 'ok' },
          ],
          chainExpanded: false,
        },
      ])

      const container = renderCollab(makeScene('free'), {
        embedded: true,
        existingSessionId: 'collab-sess-tool-hold',
      })

      // 刚完成 0ms 与 600ms：仍处于 700ms 展示停留锁内，保持展开让用户看清文件列表与完成态
      const groupShell = container.querySelector('.collab-chain-shell.is-tool-group')
      expect(groupShell).not.toBeNull()
      expect(groupShell?.classList.contains('is-expanded')).toBe(true)

      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(container.querySelector('.collab-chain-shell.is-tool-group')?.classList.contains('is-expanded')).toBe(true)

      // 超过 700ms 锁后：即使 bubble 仍在流式等待模型下一轮思考，也立即自动合上成清爽单行（绝不卡在展开态），
      // 且底部同步亮起「整理结果中…」丝绒扫光等待态，避免空档期像卡死
      act(() => {
        vi.advanceTimersByTime(200)
      })
      const closedShell = container.querySelector('.collab-chain-shell.is-tool-group')
      expect(closedShell?.classList.contains('is-expanded')).toBe(false)
      expect(closedShell?.textContent).toContain('读取文件 ×1')
      expect(closedShell?.textContent).toContain('搜索代码 ×1')
      const waitingEl = container.querySelector('.agent-stream-status')
      expect(waitingEl?.getAttribute('data-stream-phase')).toBe('synthesizing_tools')
      expect(waitingEl?.textContent).toContain('整理结果中…')
    } finally {
      vi.useRealTimers()
    }
  })

  it('batches rapid per-agent tokens smoothly and force-flushes synchronously at tool/end boundaries with zero extra delay', () => {
    vi.useFakeTimers()
    try {
      const emitted: Array<{ type: string; agent_id?: string; content?: string }> = []
      const dispatcher = createCollabSmoothDispatcher((ev) => {
        emitted.push({ type: ev.type, agent_id: ev.agent_id, content: ev.content })
      })

      // 并行两角色逐字高速灌入碎片：无句号短碎片先缓存在各自独立缓冲区，不刷屏
      dispatcher.push({ type: 'agent_content', agent_id: 'ruyan', content: '我' })
      dispatcher.push({ type: 'agent_content', agent_id: 'ruyan', content: '先' })
      dispatcher.push({ type: 'agent_content', agent_id: 'fenglang', content: '好' })
      expect(emitted).toHaveLength(0)

      // 如烟大帝吐出句号边界 → 立即整句吐出；风浪互不干扰仍缓存在自己桶里
      dispatcher.push({ type: 'agent_content', agent_id: 'ruyan', content: '查代码。' })
      expect(emitted).toEqual([{ type: 'agent_content', agent_id: 'ruyan', content: '我先查代码。' }])

      // 遇到 tool_call / agent_end 时 0ms 同步强刷前置残余文本，严格保序且绝不拖慢收尾
      dispatcher.push({ type: 'agent_content', agent_id: 'ruyan', content: '马上读' })
      dispatcher.push({ type: 'tool_call', agent_id: 'ruyan', name: 'read_file', tool_use_id: 't1', input: {} })
      dispatcher.push({ type: 'agent_end', agent_id: 'fenglang' })

      expect(emitted).toEqual([
        { type: 'agent_content', agent_id: 'ruyan', content: '我先查代码。' },
        { type: 'agent_content', agent_id: 'ruyan', content: '马上读' },
        { type: 'tool_call', agent_id: 'ruyan', content: undefined },
        { type: 'agent_content', agent_id: 'fenglang', content: '好' },
        { type: 'agent_end', agent_id: 'fenglang', content: undefined },
      ])

      dispatcher.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
