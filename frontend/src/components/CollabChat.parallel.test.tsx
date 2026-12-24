// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, CollabChatEvent, CollabMode, SceneInfo } from '../api/chat'
import { CollabChat } from './CollabChat'
import { COLLAB_UI_TEXT } from './collabUiText'
import {
  extractCollabMentions,
  findActiveCollabMention,
  formatCollabToolLabel,
} from './collabRuntime'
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
  attachments?: string[]
  retryLane?: boolean
}> = []

let nextEvents: CollabChatEvent[] = []
let nextError: Error | null = null
const mockUploadChatFile = vi.fn(async (file: File) => ({
  path: `D:/uploads/${file.name}`,
  filename: file.name,
  size: file.size,
  mime: file.type || 'image/png',
}))

const mockListModels = vi.fn(async () => ({
  custom_models_display: [
    { id: 'anthropic/claude-sonnet-4-6', name: 'Claude Sonnet 4.6', provider: 'anthropic', provider_name: 'Anthropic' },
    { id: 'anthropic/claude-opus-4-6', name: 'Claude Opus 4.6', provider: 'anthropic', provider_name: 'Anthropic' },
    { id: 'openai/gpt-5.4', name: 'GPT-5.4', provider: 'openai', provider_name: 'OpenAI' },
  ],
  current_model: 'anthropic/claude-sonnet-4-6',
}))
const mockGetActiveModel = vi.fn(async (_scope: string, agentId?: string) => ({
  provider_id: agentId === 'fenglang' ? 'openai' : 'anthropic',
  model: agentId === 'fenglang' ? 'openai/gpt-5.4' : 'anthropic/claude-sonnet-4-6',
}))
const mockSetActiveModel = vi.fn(async (body: { agent_id?: string; provider_id?: string; model: string }) => ({
  provider_id: body.provider_id || 'anthropic',
  model: body.model,
}))

vi.mock('../api/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/providers')>()
  return {
    ...actual,
    getActiveModel: (scope: string, agentId?: string) => mockGetActiveModel(scope, agentId),
    setActiveModel: (body: any) => mockSetActiveModel(body),
  }
})

vi.mock('../api/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/chat')>()
  return {
    ...actual,
    listModels: () => mockListModels(),
    getSession: vi.fn().mockResolvedValue({ messages: [] }),
    getSessionWorkspace: vi.fn().mockResolvedValue({ session_id: 'sess-wb-1', workspace_path: null }),
    updateSessionWorkspace: vi.fn().mockResolvedValue({ session_id: 'sess-wb-1', workspace_path: 'D:/repo' }),
    uploadChatFile: (file: File) => mockUploadChatFile(file),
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
      attachments?: string[],
      retryLane?: boolean,
    ) {
      collabChatCalls.push({
        sceneId,
        message,
        speakers,
        mode,
        parallelGroupId,
        cleanBlind,
        attachments,
        retryLane,
      })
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

vi.mock('../api/lry', () => ({
  getLryStatus: vi.fn().mockResolvedValue({ workspace_root: '.' }),
}))

vi.mock('./GitBranchSwitcher', () => ({
  default: () => null,
}))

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

function renderCollab(scene: SceneInfo, customAgents: Agent[] = AGENTS, existingSessionId?: string) {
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
        agents={customAgents}
        existingSessionId={existingSessionId}
        embedded
      />,
    )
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
    // 正式正文开始输出后过程轨已自动收拢，无需再等待 1.8s 或手动点击收起即可看到聚合工具标签
    expect(fenglangChainToggle.getAttribute('aria-expanded')).toBe('false')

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

  it('pans only the horizontal rail without vertical scrollIntoView on dock click, including when exiting pinned-compare mode', async () => {
    const manyAgents: Agent[] = [
      { id: 'a1', name: '甲一', avatar: '' },
      { id: 'a2', name: '乙二', avatar: '' },
      { id: 'a3', name: '丙三', avatar: '' },
      { id: 'a4', name: '丁四', avatar: '' },
      { id: 'a5', name: '戊五', avatar: '' },
    ]
    const manyScene: SceneInfo = {
      ...makeScene('scene-rail-jump'),
      participants: manyAgents.map((a) => a.id),
    }
    const container = renderCollab(manyScene, manyAgents)

    const parallelBtn = Array.from(container.querySelectorAll('.collab-mode-option'))
      .find((b) => b.textContent?.includes('并行盲答')) as HTMLButtonElement
    act(() => {
      parallelBtn.click()
    })

    nextEvents = [
      { type: 'session_info', session_id: 'sess-rail-jump' },
      { type: 'parallel_start', parallel_group_id: 'pg_jump', participants: manyAgents.map((a) => a.id), total_turns: 5 },
      ...manyAgents.map((a, idx) => ({
        type: 'agent_start',
        agent_id: a.id,
        agent_name: a.name,
        turn: idx + 1,
        total_turns: 5,
        mode: 'parallel' as const,
        parallel_group_id: 'pg_jump',
      })),
      ...manyAgents.map((a) => ({
        type: 'agent_content',
        agent_id: a.id,
        content: `${a.name}的结论`,
      })),
      ...manyAgents.map((a) => ({
        type: 'agent_end',
        agent_id: a.id,
        agent_name: a.name,
        parallel_group_id: 'pg_jump',
      })),
      { type: 'parallel_end', parallel_group_id: 'pg_jump', completed_agents: manyAgents.map((a) => a.id) },
      { type: 'scene_update', scene_id: 'scene-rail-jump', is_active: true, phase: 'opening', current_turn: 1 },
    ]

    const mainTextarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement
    act(() => {
      setTextareaValue(mainTextarea, '测试横向滑轨定位')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })

    const deck = container.querySelector('.collab-parallel-deck')!
    const rail = deck.querySelector('.collab-parallel-rail') as HTMLDivElement
    const a4Col = deck.querySelector('[data-lane-agent="a4"]') as HTMLDivElement

    const railScrollTo = vi.fn()
    const colScrollIntoView = vi.fn()
    rail.scrollTo = railScrollTo
    a4Col.scrollIntoView = colScrollIntoView
    Object.defineProperty(rail, 'clientWidth', { configurable: true, value: 900 })
    Object.defineProperty(rail, 'scrollWidth', { configurable: true, value: 1900 })
    Object.defineProperty(rail, 'scrollLeft', { configurable: true, writable: true, value: 0 })
    rail.getBoundingClientRect = () => ({ left: 100, right: 1000, top: 200, bottom: 700, width: 900, height: 500, x: 100, y: 200, toJSON: () => ({}) })
    a4Col.getBoundingClientRect = () => ({ left: 1180, right: 1540, top: 200, bottom: 700, width: 360, height: 500, x: 1180, y: 200, toJSON: () => ({}) })

    // 1. 直接点滑轨顶栏的「丁四」→ 仅调用 rail.scrollTo 横向居中，绝不调用 scrollIntoView 顶飞顶部滑轨
    const dockChips = Array.from(deck.querySelectorAll('.collab-dock-chip')) as HTMLButtonElement[]
    act(() => {
      dockChips[3].click()
    })
    expect(colScrollIntoView).not.toHaveBeenCalled()
    // deltaLeft = (1180 - 100) - (900 - 360) / 2 = 1080 - 270 = 810
    expect(railScrollTo).toHaveBeenCalledWith({ left: 810, behavior: 'smooth' })

    // 2. 钉选 a1、a2 并开启「仅对比已钉选 (2)」后，点未钉选的「丁四」→ 退出过滤并待滑轨重挂后横向定位过去
    const pinBtns = Array.from(deck.querySelectorAll('.collab-dock-pin-btn')) as HTMLButtonElement[]
    act(() => {
      pinBtns[0].click()
      pinBtns[1].click()
    })
    act(() => {
      ;(deck.querySelector('.collab-dock-filter-btn') as HTMLButtonElement).click()
    })
    expect(deck.getAttribute('data-layout-mode')).toBe('grid')

    railScrollTo.mockClear()
    const freshRail = deck.querySelector('.collab-parallel-grid') as HTMLDivElement
    expect(freshRail).not.toBeNull()
    // 点击未钉选的「丁四」：同一 DOM 容器从 grid 切回 rail，并在 effect 中完成横向定位
    freshRail.scrollTo = railScrollTo
    Object.defineProperty(freshRail, 'clientWidth', { configurable: true, value: 900 })
    Object.defineProperty(freshRail, 'scrollWidth', { configurable: true, value: 1900 })
    Object.defineProperty(freshRail, 'scrollLeft', { configurable: true, writable: true, value: 0 })
    freshRail.getBoundingClientRect = () => ({ left: 100, right: 1000, top: 200, bottom: 700, width: 900, height: 500, x: 100, y: 200, toJSON: () => ({}) })

    const dockChipsInCompare = Array.from(deck.querySelectorAll('.collab-dock-chip')) as HTMLButtonElement[]
    act(() => {
      dockChipsInCompare[3].click()
    })
    expect(deck.getAttribute('data-layout-mode')).toBe('rail')
    expect(deck.querySelectorAll('.collab-parallel-col')).toHaveLength(5)
    expect(railScrollTo).toHaveBeenCalledTimes(1)
    expect(railScrollTo.mock.calls[0][0]).toMatchObject({ behavior: 'smooth' })

    // 3. 验证新增常用内置工具的中文标签映射
    expect(formatCollabToolLabel('outline_file')).toBe('文件大纲')
    expect(formatCollabToolLabel('recall_memory')).toBe('检索记忆')
    expect(formatCollabToolLabel('recall_project_memory')).toBe('项目记忆')
    expect(formatCollabToolLabel('git_diff')).toBe('Git 检查')
  })

  it('supports workspace bar, image attachments, lane model/duration badges, in-place single-lane retry, and continue-conclusion', async () => {
    if (!URL.createObjectURL) {
      URL.createObjectURL = vi.fn(() => 'blob:mock-thumb')
    }
    if (!URL.revokeObjectURL) {
      URL.revokeObjectURL = vi.fn()
    }

    const container = renderCollab(makeScene('scene-wb-1'), AGENTS, 'sess-wb-1')
    await act(async () => {
      await Promise.resolve()
    })

    // 1. 顶部工作区栏已挂载到议事厅输入区
    expect(container.querySelector('.collab-input-tray .workspace-bar')).not.toBeNull()

    // 2. 通过 📎 上传一张截图，不填文字直接切「并行盲答」发送
    const parallelBtn = Array.from(container.querySelectorAll('.collab-mode-option'))
      .find((b) => b.textContent?.includes('并行盲答')) as HTMLButtonElement
    act(() => {
      parallelBtn.click()
    })

    const fileInput = container.querySelector('.collab-file-input-hidden') as HTMLInputElement
    expect(fileInput).not.toBeNull()
    const imgFile = new File(['png-bytes'], 'ui-bug.png', { type: 'image/png' })
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [imgFile] })
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    expect(mockUploadChatFile).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.chat-attachment-thumb')).not.toBeNull()

    // 波次 1：如烟大帝调 1 次工具但空回（empty_reply=true）；风浪调 1 次工具但只写了短开场白
    nextEvents = [
      { type: 'session_info', session_id: 'sess-wb-1' },
      { type: 'parallel_start', parallel_group_id: 'pg_wb', participants: ['ruyan', 'fenglang'], total_turns: 2 },
      {
        type: 'agent_start',
        agent_id: 'ruyan',
        agent_name: '如烟大帝',
        turn: 1,
        total_turns: 2,
        mode: 'parallel',
        parallel_group_id: 'pg_wb',
        model: 'anthropic/claude-sonnet-4-6',
      },
      {
        type: 'agent_start',
        agent_id: 'fenglang',
        agent_name: '风浪',
        turn: 2,
        total_turns: 2,
        mode: 'parallel',
        parallel_group_id: 'pg_wb',
        model: 'openai/gpt-5.4',
      },
      { type: 'tool_call', agent_id: 'ruyan', tool_use_id: 'rt1', name: 'recall_memory', input: { query: 'ui' } },
      { type: 'tool_result', agent_id: 'ruyan', tool_use_id: 'rt1', name: 'recall_memory', result: 'ok' },
      { type: 'tool_call', agent_id: 'fenglang', tool_use_id: 'ft1', name: 'read_file', input: { path: 'a.tsx' } },
      { type: 'tool_result', agent_id: 'fenglang', tool_use_id: 'ft1', name: 'read_file', result: 'ok' },
      { type: 'agent_content', agent_id: 'fenglang', content: '我先看看页面现状。' },
      {
        type: 'agent_end',
        agent_id: 'ruyan',
        agent_name: '如烟大帝',
        parallel_group_id: 'pg_wb',
        model: 'anthropic/claude-sonnet-4-6',
        duration_ms: 3200,
        empty_reply: true,
      },
      {
        type: 'agent_end',
        agent_id: 'fenglang',
        agent_name: '风浪',
        parallel_group_id: 'pg_wb',
        model: 'openai/gpt-5.4',
        duration_ms: 8400,
      },
      { type: 'parallel_end', parallel_group_id: 'pg_wb', completed_agents: ['fenglang'] },
      { type: 'scene_update', scene_id: 'scene-wb-1', is_active: true, phase: 'opening', current_turn: 1 },
    ]

    const sendBtn = container.querySelector('.send-button-modern') as HTMLButtonElement
    expect(sendBtn.disabled).toBe(false)
    await act(async () => {
      sendBtn.click()
      await Promise.resolve()
    })

    // 发送带附件，用户气泡渲染缩略图且隐藏原始附件 footer 文本
    expect(collabChatCalls[0]).toMatchObject({
      mode: 'parallel',
      attachments: ['D:/uploads/ui-bug.png'],
    })
    expect(container.querySelector('.user-msg-attachment-thumb')).not.toBeNull()
    expect(container.textContent).not.toContain('[附件 / 用户上传，请用 read_file 工具读取]')

    // 3. 验证两列模型标签与耗时，以及「重试本列」（左列空回）与「续写结论」（右列调完工具正文过短）
    const [ruyanCol, fenglangCol] = Array.from(container.querySelectorAll('.collab-parallel-col'))
    expect(ruyanCol.textContent).toContain('claude-sonnet-4-6')
    expect(ruyanCol.textContent).toContain('3.2s')
    expect(ruyanCol.querySelector('.collab-empty-reply-notice')).not.toBeNull()
    const retryBtn = ruyanCol.querySelector('.collab-card-action-btn.is-retry') as HTMLButtonElement
    expect(retryBtn).not.toBeNull()

    expect(fenglangCol.textContent).toContain('gpt-5.4')
    expect(fenglangCol.textContent).toContain('8.4s')
    const continueBtn = fenglangCol.querySelector('.collab-card-action-btn.is-continue') as HTMLButtonElement
    expect(continueBtn).not.toBeNull()

    // 4. 点击左列「重试本列」→ 携带原附件发 retryLane=true，原地替换左列空回气泡，不新增多余追问
    nextEvents = [
      {
        type: 'agent_start',
        agent_id: 'ruyan',
        agent_name: '如烟大帝',
        turn: 1,
        total_turns: 1,
        mode: 'lane',
        parallel_group_id: 'pg_wb',
        retry_lane: true,
        model: 'anthropic/claude-sonnet-4-6',
      },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟重试成功：截图中按钮间距偏窄，建议加宽到 12px。' },
      {
        type: 'agent_end',
        agent_id: 'ruyan',
        agent_name: '如烟大帝',
        parallel_group_id: 'pg_wb',
        retry_lane: true,
        model: 'anthropic/claude-sonnet-4-6',
        duration_ms: 4100,
      },
      { type: 'scene_update', scene_id: 'scene-wb-1', is_active: true, phase: 'opening', current_turn: 2 },
    ]
    await act(async () => {
      retryBtn.click()
      await Promise.resolve()
    })

    expect(collabChatCalls[1]).toMatchObject({
      mode: 'lane',
      speakers: ['ruyan'],
      parallelGroupId: 'pg_wb',
      retryLane: true,
      attachments: ['D:/uploads/ui-bug.png'],
    })
    const refreshedRuyanCol = container.querySelectorAll('.collab-parallel-col')[0]
    expect(refreshedRuyanCol.textContent).toContain('如烟重试成功')
    expect(refreshedRuyanCol.textContent).toContain('4.1s')
    expect(refreshedRuyanCol.textContent).not.toContain('你追问')
    expect(refreshedRuyanCol.querySelector('.collab-card-action-btn.is-retry')).toBeNull()
    expect(refreshedRuyanCol.querySelector('.collab-lane-turn-badge')).toBeNull()

    // 5. 点击右列「续写结论」→ 发 lane 续写指令
    nextEvents = [
      {
        type: 'agent_start',
        agent_id: 'fenglang',
        agent_name: '风浪',
        turn: 1,
        total_turns: 1,
        mode: 'lane',
        parallel_group_id: 'pg_wb',
        lane_agent_id: 'fenglang',
        model: 'openai/gpt-5.4',
      },
      { type: 'agent_content', agent_id: 'fenglang', content: '补充完整结论：1) 修复按钮布局；2) 增加键盘可达性测试与响应式断点校验。' },
      {
        type: 'agent_end',
        agent_id: 'fenglang',
        agent_name: '风浪',
        parallel_group_id: 'pg_wb',
        lane_agent_id: 'fenglang',
        model: 'openai/gpt-5.4',
        duration_ms: 5000,
      },
      { type: 'scene_update', scene_id: 'scene-wb-1', is_active: true, phase: 'opening', current_turn: 3 },
    ]
    const freshContinueBtn = container.querySelectorAll('.collab-parallel-col')[1]
      .querySelector('.collab-card-action-btn.is-continue') as HTMLButtonElement
    await act(async () => {
      freshContinueBtn.click()
      await Promise.resolve()
    })

    expect(collabChatCalls[2]).toMatchObject({
      mode: 'lane',
      speakers: ['fenglang'],
      parallelGroupId: 'pg_wb',
      message: COLLAB_UI_TEXT.parallelContinueConclusionPrompt,
    })
    expect(container.querySelectorAll('.collab-parallel-col')[1].textContent).toContain('补充完整结论')
  })

  it('supports per-lane image attachments, in-council model switching (tray & lane badge), and @mention autocomplete + routing', async () => {
    if (!URL.createObjectURL) {
      URL.createObjectURL = vi.fn(() => 'blob:mock-lane-thumb')
    }
    if (!URL.revokeObjectURL) {
      URL.revokeObjectURL = vi.fn()
    }

    const trioAgents: Agent[] = [
      { id: 'ruyan', name: '如烟大帝', avatar: '' },
      { id: 'ruyan_short', name: '如烟', avatar: '' },
      { id: 'fenglang', name: '风浪', avatar: '' },
    ]
    const trioScene: SceneInfo = {
      ...makeScene('scene-trio-1'),
      participants: trioAgents.map((a) => a.id),
    }

    // 1. 纯函数边界：邮箱不误判、长名优先匹配、保留重复点名顺序
    expect(findActiveCollabMention('email test@ruyan', 16)).toBeNull()
    expect(findActiveCollabMention('请 @风', 4)).toEqual({ atIndex: 2, endIndex: 4, query: '风' })
    expect(
      extractCollabMentions('@如烟大帝 和 @风浪 讨论完再请 @如烟大帝 收口，邮箱 a@风浪.com 忽略', trioScene.participants, trioAgents),
    ).toEqual(['ruyan', 'fenglang', 'ruyan'])

    const container = renderCollab(trioScene, trioAgents, 'sess-trio-1')
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // 2. 统一微凹托盘 + 托盘右上角「角色模型」一键给风浪切换模型
    expect(container.querySelector('.collab-composer-shell')).not.toBeNull()
    const teamModelsBtn = container.querySelector('.collab-tray-models-btn') as HTMLButtonElement
    expect(teamModelsBtn).not.toBeNull()
    act(() => {
      teamModelsBtn.click()
    })
    const teamRows = Array.from(document.body.querySelectorAll('.collab-team-model-row')) as HTMLButtonElement[]
    const fenglangRow = teamRows.find((row) => row.textContent?.includes('风浪'))!
    expect(fenglangRow).toBeDefined()
    act(() => {
      fenglangRow.click()
    })
    const opusOption = Array.from(document.body.querySelectorAll('.collab-model-option'))
      .find((opt) => opt.textContent?.includes('Claude Opus 4.6')) as HTMLButtonElement
    expect(opusOption).toBeDefined()
    await act(async () => {
      opusOption.click()
      await Promise.resolve()
    })
    expect(mockSetActiveModel).toHaveBeenCalledWith({
      scope: 'agent',
      agent_id: 'fenglang',
      provider_id: 'anthropic',
      model: 'anthropic/claude-opus-4-6',
    })

    // 3. 在主输入框输入 `@` 触发自动补全，选中「风浪」，发送后仅路由给风浪（不打扰其他两人）
    const mainTextarea = container.querySelector('.collab-input-textarea') as HTMLTextAreaElement
    act(() => {
      setTextareaValue(mainTextarea, '@')
      mainTextarea.selectionStart = 1
      mainTextarea.dispatchEvent(new Event('click', { bubbles: true }))
    })
    const mentionItems = Array.from(container.querySelectorAll('.collab-mention-item')) as HTMLButtonElement[]
    expect(mentionItems).toHaveLength(3)
    const fenglangMentionItem = mentionItems.find((item) => item.textContent?.includes('风浪'))!
    act(() => {
      fenglangMentionItem.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(mainTextarea.value).toBe('@风浪 ')
    expect(container.querySelector('.collab-mention-preview-bar')?.textContent).toContain('风浪')

    nextEvents = [
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 1, total_turns: 1, model: 'anthropic/claude-opus-4-6' },
      { type: 'agent_content', agent_id: 'fenglang', content: '风浪收到点名。' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', model: 'anthropic/claude-opus-4-6', duration_ms: 1500 },
      { type: 'scene_update', scene_id: 'scene-trio-1', is_active: true, phase: 'opening', current_turn: 1 },
    ]
    act(() => {
      setTextareaValue(mainTextarea, '@风浪 看下这个模块')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    expect(collabChatCalls[0]).toMatchObject({
      mode: 'sequential',
      speakers: ['fenglang'],
      message: '@风浪 看下这个模块',
    })

    // 4. 开启一波并行盲答后，测试「独立泳道传图」与「点击泳道顶栏模型标签原地切换模型」
    const parallelBtn = Array.from(container.querySelectorAll('.collab-mode-option'))
      .find((b) => b.textContent?.includes('并行盲答')) as HTMLButtonElement
    act(() => {
      parallelBtn.click()
    })
    nextEvents = [
      { type: 'parallel_start', parallel_group_id: 'pg_trio', participants: ['ruyan', 'fenglang'], total_turns: 2 },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_trio', model: 'anthropic/claude-sonnet-4-6' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', turn: 2, total_turns: 2, mode: 'parallel', parallel_group_id: 'pg_trio', model: 'anthropic/claude-opus-4-6' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟方案' },
      { type: 'agent_content', agent_id: 'fenglang', content: '风浪方案' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_trio', model: 'anthropic/claude-sonnet-4-6', duration_ms: 1100 },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_trio', model: 'anthropic/claude-opus-4-6', duration_ms: 1400 },
      { type: 'parallel_end', parallel_group_id: 'pg_trio', completed_agents: ['ruyan', 'fenglang'] },
      { type: 'scene_update', scene_id: 'scene-trio-1', is_active: true, phase: 'opening', current_turn: 2 },
    ]
    act(() => {
      setTextareaValue(mainTextarea, '@如烟大帝 @风浪 盲答一下')
    })
    await act(async () => {
      ;(container.querySelector('.send-button-modern') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    // 并行模式下 @提及 2 位不同角色 → 仅让这 2 位并行盲答
    expect(collabChatCalls[1]).toMatchObject({
      mode: 'parallel',
      speakers: ['ruyan', 'fenglang'],
    })

    // 4a. 点左列「如烟大帝」泳道输入栏底部工具条（附件按钮右侧）的模型选择器原地切到 GPT-5.4
    mockSetActiveModel.mockClear()
    const ruyanCol = container.querySelector('[data-lane-agent="ruyan"]')!
    const laneToolbar = ruyanCol.querySelector('.collab-lane-composer-toolbar')!
    expect(laneToolbar).not.toBeNull()
    const laneAttachBtn = laneToolbar.querySelector('.collab-lane-attach-btn')
    const laneModelBtn = laneToolbar.querySelector('.collab-lane-composer-model-btn.is-interactive') as HTMLButtonElement
    expect(laneAttachBtn).not.toBeNull()
    expect(laneModelBtn).not.toBeNull()
    // 泳道顶栏第二行仅展示只读元信息，不再重复挂交互下拉按钮
    expect(ruyanCol.querySelector('.collab-lane-header .collab-lane-model-chip.is-interactive')).toBeNull()
    act(() => {
      laneModelBtn.click()
    })
    const gptOption = Array.from(document.body.querySelectorAll('.collab-model-option'))
      .find((opt) => opt.textContent?.includes('GPT-5.4')) as HTMLButtonElement
    expect(gptOption).toBeDefined()
    await act(async () => {
      gptOption.click()
      await Promise.resolve()
    })
    expect(mockSetActiveModel).toHaveBeenCalledWith({
      scope: 'agent',
      agent_id: 'ruyan',
      provider_id: 'openai',
      model: 'openai/gpt-5.4',
    })

    // 4b. 在左列独立泳道里上传一张截图并追问 → 仅该列收到附件，且在列内渲染缩略图
    const laneFileInput = ruyanCol.querySelector('.collab-file-input-hidden') as HTMLInputElement
    const laneImg = new File(['lane-png'], 'lane-shot.png', { type: 'image/png' })
    Object.defineProperty(laneFileInput, 'files', { configurable: true, value: [laneImg] })
    await act(async () => {
      laneFileInput.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    expect(ruyanCol.querySelector('.collab-lane-attachment-strip .chat-attachment-thumb')).not.toBeNull()

    nextEvents = [
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '如烟大帝', turn: 1, total_turns: 1, mode: 'lane', parallel_group_id: 'pg_trio', lane_agent_id: 'ruyan', model: 'openai/gpt-5.4' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟看完泳道截图后的补充。' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '如烟大帝', parallel_group_id: 'pg_trio', lane_agent_id: 'ruyan', model: 'openai/gpt-5.4', duration_ms: 900 },
      { type: 'scene_update', scene_id: 'scene-trio-1', is_active: true, phase: 'opening', current_turn: 3 },
    ]
    const laneSendBtn = ruyanCol.querySelector('.collab-lane-send-btn') as HTMLButtonElement
    expect(laneSendBtn.disabled).toBe(false)
    await act(async () => {
      laneSendBtn.click()
      await Promise.resolve()
    })
    expect(collabChatCalls[2]).toMatchObject({
      mode: 'lane',
      speakers: ['ruyan'],
      parallelGroupId: 'pg_trio',
      attachments: ['D:/uploads/lane-shot.png'],
    })
    expect(container.querySelector('[data-lane-agent="ruyan"] .user-msg-attachment-thumb')).not.toBeNull()
  })

  it('automatically re-fetches model catalog on popover open when initial mount fetch failed', async () => {
    mockListModels.mockRejectedValueOnce(new Error('Backend booting'))

    const scene = makeScene('scene-retry-models')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(
        <CollabChat
          scene={scene}
          agents={AGENTS}
          embedded
          existingSessionId="sess-retry-models"
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    // 首次挂载拉取失败后，点开「角色模型」并选中角色时应自动重新拉取目录，不再卡死在空态
    const teamModelsBtn = container.querySelector('.collab-tray-models-btn') as HTMLButtonElement
    expect(teamModelsBtn).not.toBeNull()
    await act(async () => {
      teamModelsBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    const ruyanRow = Array.from(document.body.querySelectorAll('.collab-team-model-row'))
      .find((row) => row.textContent?.includes('如烟大帝')) as HTMLButtonElement
    expect(ruyanRow).toBeDefined()
    await act(async () => {
      ruyanRow.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockListModels.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(document.body.textContent).toContain('Claude Opus 4.6')
    expect(document.body.textContent).not.toContain('暂无可用模型')
  })

  it('locks active parallel deck into fixed split-pane stage, auto-scrolls each lane independently, and relaxes after merge', async () => {
    const scene = makeScene('scene-stage-lock')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    // 1. 活跃流式中的并行双列：进入定高分屏舞台，两列各自独立贴底
    useCollabStreamStore.getState().setBubbles('sess-stage-lock', [
      {
        id: 'b-user-stage',
        agentId: '__user__',
        agentName: '我',
        avatar: '我',
        content: '并行核查两处模块',
        isStreaming: false,
        segments: [{ type: 'text', content: '并行核查两处模块' }],
        chainExpanded: false,
      },
      {
        id: 'b-ruyan-stage',
        agentId: 'ruyan',
        agentName: '如烟大帝',
        avatar: '',
        content: '如烟第一批输出',
        isStreaming: true,
        segments: [{ type: 'text', content: '如烟第一批输出' }],
        chainExpanded: false,
        parallelGroupId: 'pg_stage',
      },
      {
        id: 'b-fenglang-stage',
        agentId: 'fenglang',
        agentName: '风浪',
        avatar: '',
        content: '风浪第一批输出',
        isStreaming: true,
        segments: [{ type: 'text', content: '风浪第一批输出' }],
        chainExpanded: false,
        parallelGroupId: 'pg_stage',
      },
    ])

    await act(async () => {
      root.render(
        <CollabChat
          scene={scene}
          agents={AGENTS}
          embedded
          existingSessionId="sess-stage-lock"
        />,
      )
      await Promise.resolve()
    })

    const deck = container.querySelector('.collab-parallel-deck') as HTMLElement
    expect(deck).not.toBeNull()
    expect(deck.getAttribute('data-stage-locked')).toBe('true')
    expect(deck.classList.contains('is-stage-locked')).toBe(true)

    const ruyanTurns = container.querySelector('[data-lane-agent="ruyan"] .collab-lane-turns') as HTMLDivElement
    const fenglangTurns = container.querySelector('[data-lane-agent="fenglang"] .collab-lane-turns') as HTMLDivElement
    expect(ruyanTurns.classList.contains('is-stage-scroll')).toBe(true)
    expect(fenglangTurns.classList.contains('is-stage-scroll')).toBe(true)

    // 模拟两列都有溢出高度，仅在左列（如烟大帝）滚轮上滑 → 左列暂停跟底，右列（风浪）继续独立自动滚底
    Object.defineProperty(ruyanTurns, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(ruyanTurns, 'scrollHeight', { configurable: true, value: 900 })
    ruyanTurns.scrollTop = 120
    Object.defineProperty(fenglangTurns, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(fenglangTurns, 'scrollHeight', { configurable: true, value: 900 })
    fenglangTurns.scrollTop = 100

    act(() => {
      ruyanTurns.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
    })

    // 触发两列同时收到新流式内容（rAF flush）
    const origRaf = window.requestAnimationFrame
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    }
    try {
      act(() => {
        useCollabStreamStore.getState().updateBubbles('sess-stage-lock', (prev) => prev.map((b) => (
          b.id === 'b-ruyan-stage'
            ? { ...b, content: `${b.content}\n新增一行` }
            : b.id === 'b-fenglang-stage'
              ? { ...b, content: `${b.content}\n新增一行` }
              : b
        )))
      })
    } finally {
      window.requestAnimationFrame = origRaf
    }

    expect(ruyanTurns.scrollTop).toBe(120) // 左列用户上滑阅读，稳稳停在原位
    expect(fenglangTurns.scrollTop).toBe(900) // 右列未上滑，继续独立跟底

    // 2. 合流新增公共发言后，原并行波次封口成为历史归档 → 自动释放定高锁为紧凑模式
    act(() => {
      useCollabStreamStore.getState().updateBubbles('sess-stage-lock', (prev) => [
        ...prev.map((b) => ({ ...b, isStreaming: false })),
        {
          id: 'b-merge-user',
          agentId: '__user__',
          agentName: '我',
          avatar: '我',
          content: '综合一下结论',
          isStreaming: false,
          segments: [{ type: 'text', content: '综合一下结论' }],
          chainExpanded: false,
        },
      ])
    })

    const sealedDeck = container.querySelector('.collab-parallel-deck') as HTMLElement
    expect(sealedDeck.getAttribute('data-stage-locked')).toBe('false')
    expect(sealedDeck.classList.contains('is-stage-locked')).toBe(false)
    const sealedTurns = container.querySelector('[data-lane-agent="ruyan"] .collab-lane-turns') as HTMLDivElement
    expect(sealedTurns.classList.contains('is-stage-scroll')).toBe(false)
    expect(sealedTurns.classList.contains('is-capped')).toBe(true)
  })

  it('keeps finishing lane pinned even when sibling streams next frame, and ignores collapse-shrink scrollTop clamp', async () => {
    const scene = makeScene('scene-scroll-guard')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    useCollabStreamStore.getState().setBubbles('sess-scroll-guard', [
      {
        id: 'b-u-guard',
        agentId: '__user__',
        agentName: '我',
        avatar: '我',
        content: '排查贴底边界',
        isStreaming: false,
        segments: [{ type: 'text', content: '排查贴底边界' }],
        chainExpanded: false,
      },
      {
        id: 'b-ruyan-guard',
        agentId: 'ruyan',
        agentName: '如烟大帝',
        avatar: '',
        content: '如烟持续流式中',
        isStreaming: true,
        segments: [{ type: 'text', content: '如烟持续流式中' }],
        chainExpanded: false,
        parallelGroupId: 'pg_guard',
      },
      {
        id: 'b-fenglang-guard',
        agentId: 'fenglang',
        agentName: '风浪',
        avatar: '',
        content: '风浪准备收尾',
        isStreaming: true,
        segments: [{ type: 'text', content: '风浪准备收尾' }],
        chainExpanded: false,
        parallelGroupId: 'pg_guard',
      },
    ])

    // 队列化 rAF 以便精确复现「风浪收尾帧还没来得及执行，隔壁如烟又来新 chunk」的竞态
    const rafQueue = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    }
    window.cancelAnimationFrame = (id: number) => {
      rafQueue.delete(id)
    }
    const flushAllRafs = () => {
      const entries = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of entries) cb(0)
    }

    try {
      await act(async () => {
        root.render(
          <CollabChat
            scene={scene}
            agents={AGENTS}
            embedded
            existingSessionId="sess-scroll-guard"
          />,
        )
        await Promise.resolve()
      })

      const fenglangTurns = container.querySelector('[data-lane-agent="fenglang"] .collab-lane-turns') as HTMLDivElement
      let flScrollHeight = 1200
      let flScrollTop = 900
      Object.defineProperty(fenglangTurns, 'clientHeight', { configurable: true, value: 300 })
      Object.defineProperty(fenglangTurns, 'scrollHeight', {
        configurable: true,
        get: () => flScrollHeight,
      })
      // 模拟真实 Chromium 行为：scrollTop 始终被限制在 [0, scrollHeight - clientHeight]
      Object.defineProperty(fenglangTurns, 'scrollTop', {
        configurable: true,
        get: () => flScrollTop,
        set: (v: number) => {
          flScrollTop = Math.max(0, Math.min(v, Math.max(0, flScrollHeight - 300)))
        },
      })
      flushAllRafs()

      // 场景 1：工具组折叠收缩（1200→940，scrollTop 被浏览器截断到 640）紧接着新内容撑到 1250，
      // 然后异步 scroll 才派发（此时 scrollTop=640 < lastTop=900 且 distance=310>80，无滚轮/无拖拽）→ 绝不误锁！
      flScrollHeight = 1250
      fenglangTurns.scrollTop = 640
      act(() => {
        fenglangTurns.dispatchEvent(new Event('scroll'))
      })
      act(() => {
        useCollabStreamStore.getState().updateBubbles('sess-scroll-guard', (prev) => prev.map((b) => (
          b.id === 'b-fenglang-guard' ? { ...b, content: `${b.content}\n工具折叠后继续输出` } : b
        )))
      })
      flushAllRafs()
      expect(fenglangTurns.scrollTop).toBe(950) // 1250 - 300 严丝合缝贴底

      // 场景 2：风浪先结束并增长终段内容到 1350；在 rAF 触发前，隔壁如烟立刻来新 chunk →
      // 旧实现共用一个 rAF 会把风浪的收尾帧 cancel 掉，修复后每列独立 rAF 必须完整贴底到 1050。
      flScrollHeight = 1350
      act(() => {
        useCollabStreamStore.getState().updateBubbles('sess-scroll-guard', (prev) => prev.map((b) => (
          b.id === 'b-fenglang-guard'
            ? { ...b, content: `${b.content}\n最终完整结论`, isStreaming: false }
            : b
        )))
      })
      // 还没 flush rAF，隔壁如烟紧跟着推了一条新 chunk
      act(() => {
        useCollabStreamStore.getState().updateBubbles('sess-scroll-guard', (prev) => prev.map((b) => (
          b.id === 'b-ruyan-guard'
            ? { ...b, content: `${b.content}\n如烟并发新一行` }
            : b
        )))
      })
      flushAllRafs()
      expect(fenglangTurns.scrollTop).toBe(1050) // 1350 - 300 终段完整贴底

      // 场景 3：用户真的按住滚动条向上拖（mousedown + scroll 向上）→ 必须正常锁定，不强制拉回
      act(() => {
        fenglangTurns.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      })
      fenglangTurns.scrollTop = 500
      act(() => {
        fenglangTurns.dispatchEvent(new Event('scroll'))
      })
      act(() => {
        window.dispatchEvent(new MouseEvent('mouseup'))
      })
      flScrollHeight = 1500
      act(() => {
        useCollabStreamStore.getState().updateBubbles('sess-scroll-guard', (prev) => prev.map((b) => (
          b.id === 'b-fenglang-guard'
            ? { ...b, content: `${b.content}\n后续补字` }
            : b
        )))
      })
      flushAllRafs()
      expect(fenglangTurns.scrollTop).toBe(500)
    } finally {
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
    }
  })
})
