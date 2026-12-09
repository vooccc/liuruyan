// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, CollabChatEvent, CollabMode, SceneInfo } from '../api/chat'
import { CollabChat } from './CollabChat'
import { COLLAB_UI_TEXT } from './collabUiText'
import { useCollabStreamStore } from '../stores/collabStreamStore'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (!HTMLElement.prototype.scrollTo) {
  HTMLElement.prototype.scrollTo = vi.fn()
}

const collabChatCalls: Array<{
  sceneId: string
  message: string
  speakers?: string[]
  mode?: CollabMode
  parallelGroupId?: string
  cleanBlind?: boolean
}> = []

let nextEvents: CollabChatEvent[] = []
let nextError: Error | null = null

vi.mock('../api/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/chat')>()
  return {
    ...actual,
    collabChat: async function* (
      sceneId: string,
      message: string,
      _fromAgent?: string,
      _model?: string,
      _sessionId?: string,
      _signal?: AbortSignal,
      speakers?: string[],
      mode?: CollabMode,
      parallelGroupId?: string,
      cleanBlind?: boolean,
    ) {
      collabChatCalls.push({ sceneId, message, speakers, mode, parallelGroupId, cleanBlind })
      if (nextError) {
        const err = nextError
        nextError = null
        throw err
      }
      for (const ev of nextEvents) {
        yield ev
      }
    },
  }
})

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

function makeScene(id: string): SceneInfo {
  return {
    id,
    scene_type: 'free',
    participants: ['ruyan', 'fenglang'],
    phase: 'opening',
    current_turn: 0,
    created_at: '2026-12-08T10:00:00Z',
    updated_at: '2026-12-08T10:00:00Z',
  }
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
  setter?.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  collabChatCalls.length = 0
  nextEvents = []
  nextError = null
  useCollabStreamStore.setState({ buckets: {} })
  vi.clearAllMocks()
})

function renderCollab(scene: SceneInfo, customAgents: Agent[] = AGENTS) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  dispose = () => {
    act(() => root.unmount())
    container.remove()
  }
  act(() => {
    root.render(<CollabChat scene={scene} agents={customAgents} embedded />)
  })
  return container
}

describe('CollabChat isolated multi-turn parallel lanes and merge workflow', () => {
  it('opens parallel lanes, supports inline single-lane follow-up inside the column, and seals the wave on synthesis/merge', async () => {
    const container = renderCollab(makeScene('scene-par-1'))

    // 1. 切换到「并行盲答」模式，placeholder 同步切换
    const modeButtons = Array.from(container.querySelectorAll('.collab-mode-option')) as HTMLButtonElement[]
    const parallelBtn = modeButtons.find((b) => b.textContent?.includes('并行盲答'))
    expect(parallelBtn).toBeDefined()

    act(() => {
      parallelBtn!.click()
    })

    const mainTextarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement
    expect(mainTextarea.placeholder).toBe(COLLAB_UI_TEXT.parallelInputPlaceholder)

    // 2. 发送议题，开启第 1 波并行独立泳道
    nextEvents = [
      { type: 'session_info', session_id: 'sess-par-1' },
      { type: 'parallel_start', parallel_group_id: 'pg_01', participants: ['ruyan', 'fenglang'], total_turns: 2 },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_01' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 2, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_01' },
      { type: 'agent_content', agent_id: 'fenglang', content: '风浪观点：选 B 更稳。' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟观点：选 A 更有锋芒。' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_01' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_01' },
      { type: 'parallel_end', parallel_group_id: 'pg_01', completed_agents: ['ruyan', 'fenglang'] },
      { type: 'scene_update', scene_id: 'scene-par-1', is_active: true, phase: 'opening', current_turn: 1 },
    ]

    act(() => {
      setTextareaValue(mainTextarea, '技术方案选 A 还是 B？')
    })

    const sendBtn = container.querySelector('.send-button-modern') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
      await Promise.resolve()
    })

    expect(collabChatCalls).toHaveLength(1)
    expect(collabChatCalls[0].mode).toBe('parallel')

    // 3. 验证 2 条活跃独立泳道渲染出来，且底部主输入框自动切回合流默认态
    const deck = container.querySelector('.collab-parallel-deck')!
    expect(deck.getAttribute('data-wave-state')).toBe('active')
    const cols = deck.querySelectorAll('.collab-parallel-col')
    expect(cols).toHaveLength(2)
    expect(cols[0].textContent).toContain('如烟大帝')
    expect(cols[0].textContent).toContain('选 A 更有锋芒')
    expect(cols[1].textContent).toContain('风浪')
    expect(cols[1].textContent).toContain('选 B 更稳')
    expect(container.querySelector('.collab-merge-bar')).not.toBeNull()
    expect(mainTextarea.placeholder).toBe(COLLAB_UI_TEXT.parallelMergePlaceholder)

    // 4. 在左列「如烟大帝」的轻量追问框直接追问 → 问答长在左列内部，发送 mode='lane'
    nextEvents = [
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 1, mode: 'lane', parallel_group_id: 'pg_01', lane_agent_id: 'ruyan' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟独立补充：A 的扩展性更好。' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_01', lane_agent_id: 'ruyan' },
      { type: 'scene_update', scene_id: 'scene-par-1', is_active: true, phase: 'opening', current_turn: 2 },
    ]

    const ruyanLaneInput = cols[0].querySelector('.collab-lane-input') as HTMLTextAreaElement
    const ruyanLaneSend = cols[0].querySelector('.collab-lane-send-btn') as HTMLButtonElement
    act(() => {
      setTextareaValue(ruyanLaneInput, '展开讲讲方案 A 的长期收益')
    })
    await act(async () => {
      ruyanLaneSend.click()
      await Promise.resolve()
    })

    expect(collabChatCalls).toHaveLength(2)
    expect(collabChatCalls[1]).toMatchObject({
      mode: 'lane',
      speakers: ['ruyan'],
      parallelGroupId: 'pg_01',
      message: '展开讲讲方案 A 的长期收益',
    })
    // 追问与补充都长在左列如烟大帝内部，右列风浪不受污染，且波次仍活跃
    const updatedCols = container.querySelectorAll('.collab-parallel-col')
    expect(updatedCols[0].textContent).toContain('展开讲讲方案 A 的长期收益')
    expect(updatedCols[0].textContent).toContain('A 的扩展性更好')
    expect(updatedCols[0].textContent).toContain('2 轮')
    expect(updatedCols[1].textContent).not.toContain('A 的扩展性更好')
    expect(container.querySelector('.collab-parallel-deck')!.getAttribute('data-wave-state')).toBe('active')

    // 5. 切换纵向展开 / 并列对比
    const grid = container.querySelector('.collab-parallel-grid')!
    const layoutBtn = container.querySelector('.collab-parallel-layout-btn') as HTMLButtonElement
    act(() => {
      layoutBtn.click()
    })
    expect(grid.classList.contains('is-stacked')).toBe(true)

    // 6. 点击「让 风浪 汇总」→ 封口上方泳道并进入主时间线汇总
    nextEvents = [
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 1, total_turns: 1 },
      { type: 'agent_content', agent_id: 'fenglang', content: '综合建议：结合双方调研先做 B 打底。' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪' },
      { type: 'scene_update', scene_id: 'scene-par-1', is_active: true, phase: 'opening', current_turn: 3 },
    ]
    const synthFenglang = Array.from(container.querySelectorAll('.collab-parallel-action-btn'))
      .find((b) => b.textContent?.includes('让 风浪 汇总')) as HTMLButtonElement
    expect(synthFenglang).toBeDefined()

    await act(async () => {
      synthFenglang.click()
      await Promise.resolve()
    })

    expect(collabChatCalls).toHaveLength(3)
    expect(collabChatCalls[2].mode).toBe('sequential')
    expect(collabChatCalls[2].speakers).toEqual(['fenglang'])
    expect(collabChatCalls[2].message).toBe(COLLAB_UI_TEXT.parallelSynthesisPrompt)

    // 合流后第 1 波泳道封口：显示「已合流」，列内小输入框与底部合流条自动收起
    const sealedDeck = container.querySelector('.collab-parallel-deck')!
    expect(sealedDeck.getAttribute('data-wave-state')).toBe('merged')
    expect(sealedDeck.textContent).toContain('已合流')
    expect(sealedDeck.querySelector('.collab-lane-input')).toBeNull()
    expect(container.querySelector('.collab-merge-bar')).toBeNull()
  })

  it('runs 0-tool verify inside that column lane, merges via main bottom composer, and supports forking a 2nd wave', async () => {
    const container = renderCollab(makeScene('scene-par-2'))

    const modeButtons = Array.from(container.querySelectorAll('.collab-mode-option')) as HTMLButtonElement[]
    const parallelBtn = modeButtons.find((b) => b.textContent?.includes('并行盲答'))!
    act(() => {
      parallelBtn.click()
    })

    // 第 1 波：如烟大帝 0 工具；风浪调用 5 次工具（含 task_create / codegraph / fast_context_search / read_file）
    nextEvents = [
      { type: 'session_info', session_id: 'sess-par-2' },
      { type: 'parallel_start', parallel_group_id: 'pg_tools', participants: ['ruyan', 'fenglang'], total_turns: 2 },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_tools' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 2, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_tools' },
      { type: 'agent_content', agent_id: 'ruyan', content: '我从产品视角看，重点先抓闭环。' },
      { type: 'tool_call', agent_id: 'fenglang', tool_use_id: 'tc1', name: 'fast_context_search', input: { query: 'api' } },
      { type: 'tool_result', agent_id: 'fenglang', tool_use_id: 'tc1', name: 'fast_context_search', result: 'ok' },
      { type: 'tool_call', agent_id: 'fenglang', tool_use_id: 'tc2', name: 'mcp__codegraph__codegraph_explore', input: { target: 'app' } },
      { type: 'tool_result', agent_id: 'fenglang', tool_use_id: 'tc2', name: 'mcp__codegraph__codegraph_explore', result: 'ok' },
      { type: 'tool_call', agent_id: 'fenglang', tool_use_id: 'tc3', name: 'task_create', input: { title: 'scan' } },
      { type: 'tool_result', agent_id: 'fenglang', tool_use_id: 'tc3', name: 'task_create', result: 'ok' },
      { type: 'tool_call', agent_id: 'fenglang', tool_use_id: 'tc4', name: 'read_file', input: { path: 'a.py' } },
      { type: 'tool_result', agent_id: 'fenglang', tool_use_id: 'tc4', name: 'read_file', result: 'ok' },
      { type: 'tool_call', agent_id: 'fenglang', tool_use_id: 'tc5', name: 'read_file', input: { path: 'b.py' } },
      { type: 'tool_result', agent_id: 'fenglang', tool_use_id: 'tc5', name: 'read_file', result: 'ok' },
      { type: 'agent_content', agent_id: 'fenglang', content: '基于真实代码检查，发现 2 处竞态问题。' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_tools' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_tools' },
      { type: 'parallel_end', parallel_group_id: 'pg_tools', completed_agents: ['ruyan', 'fenglang'] },
      { type: 'scene_update', scene_id: 'scene-par-2', is_active: true, phase: 'opening', current_turn: 1 },
    ]

    const mainTextarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement
    act(() => {
      setTextareaValue(mainTextarea, '帮我看看这个项目还有哪些改进空间')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })

    const [ruyanCol, fenglangCol] = Array.from(container.querySelectorAll('.collab-parallel-col'))
    const fenglangChainToggle = fenglangCol.querySelector('.collab-chain-toggle') as HTMLButtonElement
    act(() => {
      fenglangChainToggle.click()
    })

    expect(fenglangCol.textContent).toContain('已调 5 次工具')
    expect(fenglangCol.textContent).toContain('代码检索 ×1')
    expect(fenglangCol.textContent).toContain('代码图谱 ×1')
    expect(fenglangCol.textContent).toContain('创建任务 ×1')
    expect(fenglangCol.querySelector('.collab-bubble-toolchips')).toBeNull()
    expect(fenglangCol.textContent).not.toContain('mcp__codegraph__codegraph_explore')

    // 「动手查证」仅出现在 0 工具的如烟大帝列内
    const ruyanVerifyBtn = Array.from(ruyanCol.querySelectorAll('.collab-card-action-btn'))
      .find((b) => b.textContent?.includes('动手查证')) as HTMLButtonElement
    expect(ruyanVerifyBtn).toBeDefined()
    expect(fenglangCol.querySelector('.collab-card-action-btn.is-verify')).toBeNull()

    // 点击如烟大帝列的「动手查证」→ 在左列内部以 lane 模式隔离核查
    nextEvents = [
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 1, mode: 'lane', parallel_group_id: 'pg_tools', lane_agent_id: 'ruyan' },
      { type: 'tool_call', agent_id: 'ruyan', tool_use_id: 'rtc1', name: 'read_file', input: { path: 'app.py' } },
      { type: 'tool_result', agent_id: 'ruyan', tool_use_id: 'rtc1', name: 'read_file', result: 'ok' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟独立查完 app.py 后的补充判断。' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_tools', lane_agent_id: 'ruyan' },
      { type: 'scene_update', scene_id: 'scene-par-2', is_active: true, phase: 'opening', current_turn: 2 },
    ]
    await act(async () => {
      ruyanVerifyBtn.click()
      await Promise.resolve()
    })

    expect(collabChatCalls).toHaveLength(2)
    expect(collabChatCalls[1]).toMatchObject({
      mode: 'lane',
      speakers: ['ruyan'],
      parallelGroupId: 'pg_tools',
      message: COLLAB_UI_TEXT.parallelToolVerifyPrompt,
    })
    const refreshedRuyanCol = container.querySelectorAll('.collab-parallel-col')[0]
    expect(refreshedRuyanCol.textContent).toContain('如烟独立查完 app.py 后的补充判断')
    expect(refreshedRuyanCol.textContent).toContain('已调 1 次工具')
    // 动过手后「动手查证」按钮自动消失
    expect(refreshedRuyanCol.querySelector('.collab-card-action-btn.is-verify')).toBeNull()

    // 在最底部主输入框发消息 → 自动以 sequential 模式合流，封口第 1 波
    nextEvents = [
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 2 },
      { type: 'agent_content', agent_id: 'ruyan', content: '看到风浪的调研后，我补充一点...' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 2, total_turns: 2 },
      { type: 'agent_content', agent_id: 'fenglang', content: '合流结论：先修竞态再补闭环。' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪' },
      { type: 'scene_update', scene_id: 'scene-par-2', is_active: true, phase: 'opening', current_turn: 3 },
    ]
    act(() => {
      setTextareaValue(mainTextarea, '好了两边都查完了，合流定个优先级')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })

    expect(collabChatCalls).toHaveLength(3)
    expect(collabChatCalls[2].mode).toBe('sequential')
    expect(collabChatCalls[2].parallelGroupId).toBeUndefined()
    expect(container.querySelector('.collab-parallel-deck')!.getAttribute('data-wave-state')).toBe('merged')

    // 合流后随时可再切「并行盲答」开启第 2 波独立泳道
    const secondParallelBtn = Array.from(container.querySelectorAll('.collab-mode-option'))
      .find((b) => b.textContent?.includes('并行盲答')) as HTMLButtonElement
    act(() => {
      secondParallelBtn.click()
    })
    nextEvents = [
      { type: 'parallel_start', parallel_group_id: 'pg_wave2', participants: ['ruyan', 'fenglang'], total_turns: 2 },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_wave2' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 2, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_wave2' },
      { type: 'agent_content', agent_id: 'ruyan', content: '第二波如烟方案' },
      { type: 'agent_content', agent_id: 'fenglang', content: '第二波风浪方案' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_wave2' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_wave2' },
      { type: 'parallel_end', parallel_group_id: 'pg_wave2', completed_agents: ['ruyan', 'fenglang'] },
      { type: 'scene_update', scene_id: 'scene-par-2', is_active: true, phase: 'opening', current_turn: 4 },
    ]
    act(() => {
      setTextareaValue(mainTextarea, '下一阶段架构方案各自独立设计一下')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })

    const allDecks = container.querySelectorAll('.collab-parallel-deck')
    expect(allDecks).toHaveLength(2)
    expect(allDecks[0].getAttribute('data-wave-state')).toBe('merged')
    expect(allDecks[1].getAttribute('data-wave-state')).toBe('active')
  })

  it('rolls back failed optimistic lane follow-up and never splits a parallel deck across intervening system error notices', async () => {
    const container = renderCollab(makeScene('scene-par-err'))

    const parallelBtn = Array.from(container.querySelectorAll('.collab-mode-option'))
      .find((b) => b.textContent?.includes('并行盲答')) as HTMLButtonElement
    act(() => {
      parallelBtn.click()
    })

    nextEvents = [
      { type: 'session_info', session_id: 'sess-par-err' },
      { type: 'parallel_start', parallel_group_id: 'pg_err', participants: ['ruyan', 'fenglang'], total_turns: 2 },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_err' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 2, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_err' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟初版' },
      { type: 'agent_content', agent_id: 'fenglang', content: '风浪初版' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_err' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_err' },
      { type: 'parallel_end', parallel_group_id: 'pg_err', completed_agents: ['ruyan', 'fenglang'] },
      { type: 'scene_update', scene_id: 'scene-par-err', is_active: true, phase: 'opening', current_turn: 1 },
    ]

    const mainTextarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement
    act(() => {
      setTextareaValue(mainTextarea, '测试容错')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })

    // 1. 如烟大帝列点「动手查证」但后端抛出 422 → 撤回左列假追问，且波次保持单组活跃
    nextError = new Error('协作对话失败 (422)')
    const ruyanVerifyBtn = container.querySelectorAll('.collab-parallel-col')[0]
      .querySelector('.collab-card-action-btn.is-verify') as HTMLButtonElement
    await act(async () => {
      ruyanVerifyBtn.click()
      await Promise.resolve()
    })

    expect(container.querySelectorAll('.collab-parallel-deck')).toHaveLength(1)
    expect(container.querySelectorAll('.collab-parallel-col')[0].textContent).not.toContain('你追问')
    expect(container.textContent).toContain('协作对话失败 (422)')

    // 2. 随后风浪列成功追问 → 仍归属同一组 2 列卡片内的右列，绝不撕裂出 1 列孤立卡片
    nextEvents = [
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 1, total_turns: 1, mode: 'lane', parallel_group_id: 'pg_err', lane_agent_id: 'fenglang' },
      { type: 'agent_content', agent_id: 'fenglang', content: '风浪泳道成功回复' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_err', lane_agent_id: 'fenglang' },
      { type: 'scene_update', scene_id: 'scene-par-err', is_active: true, phase: 'opening', current_turn: 2 },
    ]
    const fenglangInput = container.querySelectorAll('.collab-parallel-col')[1]
      .querySelector('.collab-lane-input') as HTMLTextAreaElement
    const fenglangSend = container.querySelectorAll('.collab-parallel-col')[1]
      .querySelector('.collab-lane-send-btn') as HTMLButtonElement
    act(() => {
      setTextareaValue(fenglangInput, '风浪查一下代码')
    })
    await act(async () => {
      fenglangSend.click()
      await Promise.resolve()
    })

    expect(container.querySelectorAll('.collab-parallel-deck')).toHaveLength(1)
    const cols = container.querySelectorAll('.collab-parallel-col')
    expect(cols).toHaveLength(2)
    expect(cols[1].textContent).toContain('风浪查一下代码')
    expect(cols[1].textContent).toContain('风浪泳道成功回复')
  })

  it('supports clean-blind toggle, 4+ lane horizontal rail with pin-to-compare, and single-lane focus expand', async () => {
    const manyAgents: Agent[] = [
      { id: 'a1', name: '甲一', avatar: '' },
      { id: 'a2', name: '乙二', avatar: '' },
      { id: 'a3', name: '丙三', avatar: '' },
      { id: 'a4', name: '丁四', avatar: '' },
      { id: 'a5', name: '戊五', avatar: '' },
    ]
    const manyScene: SceneInfo = {
      ...makeScene('scene-many-5'),
      participants: manyAgents.map((a) => a.id),
    }
    const container = renderCollab(manyScene, manyAgents)

    // 1. 打开「纯净盲审」与「并行盲答」
    const cleanBlindBtn = container.querySelector('.collab-clean-blind-btn') as HTMLButtonElement
    expect(cleanBlindBtn).not.toBeNull()
    expect(cleanBlindBtn.getAttribute('aria-pressed')).toBe('false')
    act(() => {
      cleanBlindBtn.click()
    })
    expect(cleanBlindBtn.getAttribute('aria-pressed')).toBe('true')

    const parallelBtn = Array.from(container.querySelectorAll('.collab-mode-option'))
      .find((b) => b.textContent?.includes('并行盲答')) as HTMLButtonElement
    act(() => {
      parallelBtn.click()
    })

    // 2. 发起 5 人并行盲答
    nextEvents = [
      { type: 'session_info', session_id: 'sess-many-5' },
      { type: 'parallel_start', parallel_group_id: 'pg_many', participants: manyAgents.map((a) => a.id), total_turns: 5 },
      ...manyAgents.map((a, idx) => ({
        type: 'agent_start',
        agent_id: a.id,
        agent_name: a.name,
        turn: idx + 1,
        total_turns: 5,
        mode: 'parallel' as const,
        parallel_group_id: 'pg_many',
      })),
      ...manyAgents.map((a) => ({
        type: 'agent_content',
        agent_id: a.id,
        content: `${a.name}的独立结论`,
      })),
      ...manyAgents.map((a) => ({
        type: 'agent_end',
        agent_id: a.id,
        agent_name: a.name,
        parallel_group_id: 'pg_many',
      })),
      { type: 'parallel_end', parallel_group_id: 'pg_many', completed_agents: manyAgents.map((a) => a.id) },
      { type: 'scene_update', scene_id: 'scene-many-5', is_active: true, phase: 'opening', current_turn: 1 },
    ]

    const mainTextarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement
    act(() => {
      setTextareaValue(mainTextarea, '5人纯净盲审议题')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })

    expect(collabChatCalls[0].cleanBlind).toBe(true)
    expect(collabChatCalls[0].mode).toBe('parallel')

    // 3. 验证自动切到 4+ 人横向看板滑轨 + 顶部 5 人导航条 + 正文高度封顶
    const deck = container.querySelector('.collab-parallel-deck')!
    expect(deck.getAttribute('data-layout-mode')).toBe('rail')
    expect(deck.querySelector('.collab-parallel-rail')).not.toBeNull()
    expect(deck.querySelectorAll('.collab-dock-chip-wrap')).toHaveLength(5)
    expect(deck.querySelectorAll('.collab-lane-turns.is-capped')).toHaveLength(5)

    // 4. 钉选第 1 人（a1）和第 5 人（a5）→ 二者浮到滑轨最左相邻；再点「仅对比已钉选 (2)」进入 2 列精比
    const pinBtns = Array.from(deck.querySelectorAll('.collab-dock-pin-btn')) as HTMLButtonElement[]
    act(() => {
      pinBtns[0].click()
      pinBtns[4].click()
    })
    const reorderedCols = Array.from(deck.querySelectorAll('.collab-parallel-col'))
    expect(reorderedCols[0].getAttribute('data-lane-agent')).toBe('a1')
    expect(reorderedCols[1].getAttribute('data-lane-agent')).toBe('a5')

    const filterBtn = deck.querySelector('.collab-dock-filter-btn') as HTMLButtonElement
    expect(filterBtn.textContent).toContain('仅对比已钉选 (2)')
    act(() => {
      filterBtn.click()
    })
    expect(deck.getAttribute('data-layout-mode')).toBe('grid')
    expect(deck.querySelectorAll('.collab-parallel-col')).toHaveLength(2)

    // 恢复显示全部 5 人
    act(() => {
      ;(deck.querySelector('.collab-dock-filter-btn') as HTMLButtonElement).click()
    })
    expect(deck.getAttribute('data-layout-mode')).toBe('rail')
    expect(deck.querySelectorAll('.collab-parallel-col')).toHaveLength(5)

    // 5. 点击「丙三」卡片顶栏放大按钮 → 全宽聚焦、取消高度封顶，且列内追问继续透传 cleanBlind=true
    const a3Col = deck.querySelector('[data-lane-agent="a3"]')!
    const focusBtn = a3Col.querySelector('.collab-lane-focus-btn') as HTMLButtonElement
    act(() => {
      focusBtn.click()
    })
    expect(deck.getAttribute('data-layout-mode')).toBe('focused')
    expect(deck.querySelectorAll('.collab-parallel-col')).toHaveLength(1)
    expect(deck.querySelector('.collab-lane-turns.is-capped')).toBeNull()
    expect(deck.textContent).toContain('返回全部 5 条支线')

    nextEvents = [
      { type: 'agent_start', agent_id: 'a3', agent_name: '丙三', turn: 1, total_turns: 1, mode: 'lane', parallel_group_id: 'pg_many', lane_agent_id: 'a3' },
      { type: 'agent_content', agent_id: 'a3', content: '丙三聚焦补充' },
      { type: 'agent_end', agent_id: 'a3', agent_name: '丙三', parallel_group_id: 'pg_many', lane_agent_id: 'a3' },
      { type: 'scene_update', scene_id: 'scene-many-5', is_active: true, phase: 'opening', current_turn: 2 },
    ]
    const focusedInput = deck.querySelector('.collab-lane-input') as HTMLTextAreaElement
    const focusedSend = deck.querySelector('.collab-lane-send-btn') as HTMLButtonElement
    act(() => {
      setTextareaValue(focusedInput, '展开细节')
    })
    await act(async () => {
      focusedSend.click()
      await Promise.resolve()
    })
    expect(collabChatCalls[1]).toMatchObject({
      mode: 'lane',
      speakers: ['a3'],
      parallelGroupId: 'pg_many',
      cleanBlind: true,
    })
  })
})
