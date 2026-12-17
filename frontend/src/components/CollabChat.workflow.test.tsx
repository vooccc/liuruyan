// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, CollabChatEvent, CollabMode, SceneInfo } from '../api/chat'
import { CollabChat } from './CollabChat'
import {
  buildChatToCouncilBrief,
  buildCouncilDecisionNoteDraft,
  buildCouncilToChatTaskBrief,
} from './collabHandoff'
import {
  buildDefaultRoleAssignments,
  deleteCollabSquadPreset,
  loadCollabSquadPresets,
  saveCollabSquadPreset,
} from './collabPlaybooks'
import { useCollabStreamStore } from '../stores/collabStreamStore'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (!HTMLElement.prototype.scrollTo) {
  HTMLElement.prototype.scrollTo = vi.fn()
}

const memoryStorage = new Map<string, string>()
const fakeLocalStorage = {
  getItem: (key: string) => (memoryStorage.has(key) ? memoryStorage.get(key)! : null),
  setItem: (key: string, value: string) => {
    memoryStorage.set(key, String(value))
  },
  removeItem: (key: string) => {
    memoryStorage.delete(key)
  },
  clear: () => {
    memoryStorage.clear()
  },
}
Object.defineProperty(window, 'localStorage', {
  value: fakeLocalStorage,
  configurable: true,
})

const collabChatCalls: Array<{
  sceneId: string
  message: string
  sessionId?: string
  speakers?: string[]
  mode?: CollabMode
  parallelGroupId?: string
  cleanBlind?: boolean
  attachments?: string[]
  retryLane?: boolean
  permissionMode?: 'readonly' | 'confirm' | 'auto'
  readOnlyBlind?: boolean
  worktreeSandbox?: boolean
}> = []

let nextEvents: CollabChatEvent[] = []
let yieldMicrotaskBetweenEvents = false
const mockRespondToolPermission = vi.fn(async () => ({ status: 'ok' }))
const mockSummonToScene = vi.fn(async (sceneId: string, agentId: string) => ({
  status: 'joined',
  already_in: false,
  scene: {
    id: sceneId,
    scene_type: 'free',
    participants: ['ruyan', 'fenglang', agentId],
    phase: 'opening',
    current_turn: 1,
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
  } as SceneInfo,
}))
const mockSaveCouncilNote = vi.fn(async () => ({
  success: true,
  target: 'memory' as const,
  action: 'created',
  path: 'D:/repo/.lry/memory/adr_council-1234_2026-12-14.md',
  relative_path: '.lry/memory/adr_council-1234_2026-12-14.md',
  workspace_root: 'D:/repo',
}))
const mockUpdateSceneRoles = vi.fn(async (sceneId: string, roleAssignments: Record<string, any>) => ({
  status: 'updated',
  scene: {
    id: sceneId,
    scene_type: 'free',
    participants: ['ruyan', 'fenglang', 'hanqingxue'],
    phase: 'opening',
    current_turn: 1,
    shared_context: {
      playbook_id: 'red_blue',
      playbook_label: '红蓝对抗',
      role_assignments: roleAssignments,
    },
    created_at: '2026-12-14T00:00:00Z',
    updated_at: '2026-12-14T00:00:00Z',
  } as SceneInfo,
}))
const mockUpdateSceneWorktreeStatus = vi.fn(async () => ({ status: 'updated', scene: BASE_SCENE }))
const mockInspectWorktreeDiff = vi.fn(async (_repo: string, wtPath: string) => ({
  exists: true,
  worktree_path: wtPath,
  main_repo_root: 'D:/repo',
  branch: wtPath.includes('ruyan') ? 'council/wt1/ruyan' : 'council/wt1/fenglang',
  base_ref: 'abc1234',
  commit_count: 1,
  commits: ['1111111 lane change'],
  dirty_count: 1,
  changed_files: [
    { path: wtPath.includes('ruyan') ? 'src/cache.ts' : 'src/alt.ts', status: 'M', additions: 18, deletions: 3 },
  ],
  files_changed: 1,
  insertions: 18,
  deletions: 3,
  diff_text: wtPath.includes('ruyan')
    ? 'diff --git a/src/cache.ts b/src/cache.ts\n@@ -1,2 +1,3 @@\n+export const fastCache = true'
    : 'diff --git a/src/alt.ts b/src/alt.ts\n@@ -1,2 +1,3 @@\n+export const altCache = true',
  diff_truncated: false,
  has_changes: true,
}))
const mockRunWorktreeVerification = vi.fn(async (_repo: string, wtPath: string, cmd: string) => ({
  ok: wtPath.includes('ruyan'),
  returncode: wtPath.includes('ruyan') ? 0 : 1,
  timed_out: false,
  duration_ms: 420,
  command: cmd,
  worktree_path: wtPath,
  branch: wtPath.includes('ruyan') ? 'council/wt1/ruyan' : 'council/wt1/fenglang',
  stdout: wtPath.includes('ruyan') ? '12 passed in 0.42s' : '',
  stderr: wtPath.includes('ruyan') ? '' : 'AssertionError: altCache mismatch',
}))
const mockMergeWorktreeToMain = vi.fn(async (_repo: string, wtPath: string, opts?: any) => ({
  merged: true,
  no_changes: false,
  strategy: (opts?.strategy || 'squash') as 'squash' | 'merge',
  branch: 'council/wt1/ruyan',
  main_repo_root: 'D:/repo',
  staged_files: ['src/cache.ts'],
  cleaned_up: Boolean(opts?.cleanup),
  status: { is_git_repo: true },
}))
const mockRemoveGitWorktree = vi.fn(async () => ({
  removed_path: 'D:/repo/.lry/worktrees/council-wt1-fenglang',
  main_repo_root: 'D:/repo',
  status: { is_git_repo: true },
}))

vi.mock('../api/git', () => ({
  inspectWorktreeDiff: (...args: any[]) => mockInspectWorktreeDiff(...(args as [string, string])),
  runWorktreeVerification: (...args: any[]) => mockRunWorktreeVerification(...(args as [string, string, string])),
  mergeWorktreeToMain: (...args: any[]) => mockMergeWorktreeToMain(...(args as [string, string, any])),
  removeGitWorktree: (...args: any[]) => mockRemoveGitWorktree(...(args as [])),
}))

vi.mock('../api/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/providers')>()
  return {
    ...actual,
    getActiveModel: vi.fn(async () => ({ provider_id: 'anthropic', model: 'anthropic/claude-sonnet-4-6' })),
    setActiveModel: vi.fn(async (body: any) => body),
  }
})

vi.mock('../api/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/chat')>()
  return {
    ...actual,
    listModels: vi.fn(async () => ({ custom_models_display: [] })),
    getSession: vi.fn().mockResolvedValue({ messages: [] }),
    getSessionWorkspace: vi.fn().mockResolvedValue({ session_id: 'sess-wf-1', workspace_path: 'D:/repo' }),
    updateSessionWorkspace: vi.fn().mockResolvedValue({ session_id: 'sess-wf-1', workspace_path: 'D:/repo' }),
    respondToolPermission: (payload: any) => mockRespondToolPermission(payload),
    summonToScene: (sceneId: string, agentId: string) => mockSummonToScene(sceneId, agentId),
    updateSceneRoles: (sceneId: string, roles: any) => mockUpdateSceneRoles(sceneId, roles),
    updateSceneWorktreeStatus: (...args: any[]) => mockUpdateSceneWorktreeStatus(...(args as [])),
    collabChat: async function* (
      sceneId: string,
      message: string,
      _fromAgent?: string,
      _model?: string,
      sessionId?: string,
      _signal?: AbortSignal,
      speakers?: string[],
      mode?: CollabMode,
      parallelGroupId?: string,
      cleanBlind?: boolean,
      attachments?: string[],
      retryLane?: boolean,
      permissionMode?: 'readonly' | 'confirm' | 'auto',
      readOnlyBlind?: boolean,
      worktreeSandbox?: boolean,
    ) {
      collabChatCalls.push({
        sceneId,
        message,
        sessionId,
        speakers,
        mode,
        parallelGroupId,
        cleanBlind,
        attachments,
        retryLane,
        permissionMode,
        readOnlyBlind,
        worktreeSandbox,
      })
      for (const ev of nextEvents) {
        yield ev
        if (yieldMicrotaskBetweenEvents) {
          await new Promise((resolve) => setTimeout(resolve, 0))
        }
      }
    },
  }
})

vi.mock('../api/lry', () => ({
  getLryStatus: vi.fn().mockResolvedValue({ workspace_root: 'D:/repo' }),
  saveCouncilNote: (payload: any) => mockSaveCouncilNote(payload),
}))

vi.mock('./GitBranchSwitcher', () => ({
  default: () => null,
}))

vi.mock('./ToastSystem', () => ({
  useToast: () => ({ addToast: vi.fn() }),
}))

const AGENTS: Agent[] = [
  { id: 'ruyan', name: '柳如烟', avatar: '如' },
  { id: 'fenglang', name: '风浪', avatar: '风' },
  { id: 'hanqingxue', name: '韩清雪', avatar: '韩' },
]

const BASE_SCENE: SceneInfo = {
  id: 'sc-wf-1',
  scene_type: 'free',
  participants: ['ruyan', 'fenglang'],
  phase: 'opening',
  current_turn: 0,
  shared_context: {
    source_session_id: 'chat-origin-1',
    source_agent_id: 'ruyan',
    source_session_title: '单聊架构讨论',
  },
  created_at: '2026-12-14T00:00:00Z',
  updated_at: '2026-12-14T00:00:00Z',
}

afterEach(() => {
  collabChatCalls.length = 0
  nextEvents = []
  yieldMicrotaskBetweenEvents = false
  mockRespondToolPermission.mockClear()
  mockSummonToScene.mockClear()
  mockSaveCouncilNote.mockClear()
  mockUpdateSceneRoles.mockClear()
  mockUpdateSceneWorktreeStatus.mockClear()
  mockInspectWorktreeDiff.mockClear()
  mockRunWorktreeVerification.mockClear()
  mockMergeWorktreeToMain.mockClear()
  mockRemoveGitWorktree.mockClear()
  window.localStorage.clear()
  useCollabStreamStore.setState({ buckets: {} })
  document.body.innerHTML = ''
})

describe('collabHandoff pure builders', () => {
  it('builds concise review brief, task handoff brief, and ADR decision note draft', () => {
    const reviewBrief = buildChatToCouncilBrief({
      sessionTitle: '重构缓存层',
      currentAgentName: '柳如烟',
      messages: [
        { id: 1, role: 'user', content: '我们要不要引入二级缓存？', timestamp: '2026-12-14T00:00:00Z' },
        { id: 2, role: 'assistant', content: '<thinking>内部思考</thinking>建议先看命中率再决定。', timestamp: '2026-12-14T00:00:01Z' },
      ],
    })
    expect(reviewBrief).toContain('重构缓存层')
    expect(reviewBrief).toContain('建议先看命中率再决定')
    expect(reviewBrief).not.toContain('内部思考')

    const taskBrief = buildCouncilToChatTaskBrief({
      councilTitle: '缓存架构评审',
      adoptedAgentName: '风浪',
      adoptedContent: '采用本地 LRU + 按键失效策略。',
    })
    expect(taskBrief).toContain('缓存架构评审')
    expect(taskBrief).toContain('来自 风浪')
    expect(taskBrief).toContain('采用本地 LRU + 按键失效策略。')

    const noteDraft = buildCouncilDecisionNoteDraft({
      councilTitle: '缓存架构评审',
      participantNames: ['柳如烟', '风浪'],
      bubbles: [
        {
          id: 'u1',
          agentId: '__user__',
          agentName: '我',
          avatar: '我',
          content: '评估二级缓存方案',
          isStreaming: false,
          segments: [],
          chainExpanded: false,
        },
        {
          id: 'a1',
          agentId: 'ruyan',
          agentName: '柳如烟',
          avatar: '如',
          content: '优先保守增量方案。',
          isStreaming: false,
          segments: [],
          chainExpanded: false,
          parallelGroupId: 'pg1',
        },
        {
          id: 'a2',
          agentId: 'fenglang',
          agentName: '风浪',
          avatar: '风',
          content: '综合后采纳 LRU + 明确失效边界。',
          isStreaming: false,
          segments: [],
          chainExpanded: false,
        },
      ],
    })
    expect(noteDraft).toContain('# 议事厅决议：缓存架构评审')
    expect(noteDraft).toContain('采纳结论（风浪）')
    expect(noteDraft).toContain('综合后采纳 LRU + 明确失效边界。')
    expect(noteDraft).toContain('柳如烟')
  })
})

describe('CollabChat Step 1 workflow integration', () => {
  it('consumes pendingAutoLaunch in parallel mode with readOnlyBlind=true by default', async () => {
    const store = useCollabStreamStore.getState()
    store.ensureBucket('sess-wf-1')
    store.setCollabMode('sess-wf-1', 'parallel')
    store.setCleanBlind('sess-wf-1', true)
    store.setBlindReadOnlyGuard('sess-wf-1', true)
    store.setPendingAutoLaunch('sess-wf-1', {
      prompt: '请盲审这段缓存设计',
      mode: 'parallel',
      cleanBlind: true,
      autoSend: true,
    })

    nextEvents = [
      { type: 'session_info', session_id: 'sess-wf-1' },
      { type: 'parallel_start', parallel_group_id: 'pg_auto', participants: ['ruyan', 'fenglang'] },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '柳如烟', mode: 'parallel', parallel_group_id: 'pg_auto' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟评审结论' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '柳如烟', parallel_group_id: 'pg_auto' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', mode: 'parallel', parallel_group_id: 'pg_auto' },
      { type: 'agent_content', agent_id: 'fenglang', content: '风浪评审结论' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_auto' },
      { type: 'parallel_end', parallel_group_id: 'pg_auto' },
      { type: 'scene_update', scene_id: 'sc-wf-1', is_active: true, current_turn: 1 },
    ]

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <CollabChat
          scene={BASE_SCENE}
          agents={AGENTS}
          existingSessionId="sess-wf-1"
          sessionTitle="缓存盲审"
          embedded
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(collabChatCalls).toHaveLength(1)
    expect(collabChatCalls[0].message).toBe('请盲审这段缓存设计')
    expect(collabChatCalls[0].mode).toBe('parallel')
    expect(collabChatCalls[0].cleanBlind).toBe(true)
    expect(collabChatCalls[0].readOnlyBlind).toBe(true)
    expect(useCollabStreamStore.getState().buckets['sess-wf-1']?.pendingAutoLaunch).toBeNull()

    await act(async () => {
      root.unmount()
    })
  })

  it('summons a new agent mid-wave, backfills its blind lane, archives to .lry, and dispatches handoff', async () => {
    const store = useCollabStreamStore.getState()
    store.setBubbles('sess-wf-1', [
      {
        id: 'u1',
        agentId: '__user__',
        agentName: '我',
        avatar: '我',
        content: '评估这套事件总线方案',
        isStreaming: false,
        segments: [{ id: 0, type: 'text', content: '评估这套事件总线方案', agent_id: '__user__' }],
        chainExpanded: false,
      },
      {
        id: 'b1',
        agentId: 'ruyan',
        agentName: '柳如烟',
        avatar: '如',
        content: '如烟建议拆分双通道。',
        isStreaming: false,
        segments: [{ id: 0, type: 'text', content: '如烟建议拆分双通道。', agent_id: 'ruyan' }],
        chainExpanded: false,
        parallelGroupId: 'pg_active',
      },
      {
        id: 'b2',
        agentId: 'fenglang',
        agentName: '风浪',
        avatar: '风',
        content: '风浪建议先做背压测试。',
        isStreaming: false,
        segments: [{ id: 0, type: 'text', content: '风浪建议先做背压测试。', agent_id: 'fenglang' }],
        chainExpanded: false,
        parallelGroupId: 'pg_active',
      },
    ])
    store.setHasSession('sess-wf-1', true)

    nextEvents = [
      { type: 'session_info', session_id: 'sess-wf-1' },
      { type: 'agent_start', agent_id: 'hanqingxue', agent_name: '韩清雪', mode: 'lane', parallel_group_id: 'pg_active', retry_lane: true },
      { type: 'agent_content', agent_id: 'hanqingxue', content: '韩清雪补充安全边界检查。' },
      { type: 'agent_end', agent_id: 'hanqingxue', agent_name: '韩清雪', parallel_group_id: 'pg_active', retry_lane: true },
      { type: 'scene_update', scene_id: 'sc-wf-1', is_active: true, current_turn: 2 },
    ]

    const onSceneUpdated = vi.fn()
    const onHandoffToChat = vi.fn()

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <CollabChat
          scene={BASE_SCENE}
          agents={AGENTS}
          existingSessionId="sess-wf-1"
          sessionTitle="事件总线评审"
          onSceneUpdated={onSceneUpdated}
          onHandoffToChat={onHandoffToChat}
          embedded
        />,
      )
      await Promise.resolve()
    })

    // 1. 点击顶栏「拉人进场」邀请韩清雪并自动补跑当前活跃盲答泳道
    const addBtn = container.querySelector('button[aria-label="拉人进场"]') as HTMLButtonElement
    expect(addBtn).toBeTruthy()
    await act(async () => {
      addBtn.click()
      await Promise.resolve()
    })
    const summonItem = Array.from(container.querySelectorAll('.collab-header-summon-item'))
      .find((el) => el.textContent?.includes('韩清雪')) as HTMLButtonElement
    expect(summonItem).toBeTruthy()

    await act(async () => {
      summonItem.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockSummonToScene).toHaveBeenCalledWith('sc-wf-1', 'hanqingxue')
    expect(onSceneUpdated).toHaveBeenCalledTimes(1)
    const systemRow = container.querySelector('.collab-message-row.is-system')
    expect(systemRow).toBeTruthy()
    expect(systemRow?.querySelector('.collab-system-pill')?.textContent).toBe('已邀请 韩清雪 入席参与讨论')
    expect(systemRow?.querySelector('.collab-message-avatar')).toBeNull()
    expect(systemRow?.querySelector('.collab-message-actions')).toBeNull()
    expect(collabChatCalls).toHaveLength(1)
    expect(collabChatCalls[0]).toMatchObject({
      sceneId: 'sc-wf-1',
      message: '评估这套事件总线方案',
      mode: 'lane',
      speakers: ['hanqingxue'],
      parallelGroupId: 'pg_active',
      retryLane: true,
      readOnlyBlind: true,
    })

    // 2. 点击顶栏「沉淀决议纪要」并确认写入 .lry/
    const archiveBtn = container.querySelector('button[aria-label="沉淀决议纪要"]') as HTMLButtonElement
    expect(archiveBtn).toBeTruthy()
    await act(async () => {
      archiveBtn.click()
      await Promise.resolve()
    })
    const saveLryBtn = Array.from(document.body.querySelectorAll('.council-modal-btn.is-primary'))
      .find((el) => el.textContent?.includes('写入 .lry/')) as HTMLButtonElement
    expect(saveLryBtn).toBeTruthy()
    await act(async () => {
      saveLryBtn.click()
      await Promise.resolve()
    })
    expect(mockSaveCouncilNote).toHaveBeenCalledWith(expect.objectContaining({
      topic: '事件总线评审',
      target: 'memory',
      workspace_path: 'D:/repo',
      session_id: 'sess-wf-1',
    }))

    // 3. 点击泳道「采纳派单」并确认派发到单聊（含回到来源单聊选项可见）
    const laneDispatchBtn = container.querySelector('button[aria-label="采纳 柳如烟 的方案派去执行"]') as HTMLButtonElement
    expect(laneDispatchBtn).toBeTruthy()
    await act(async () => {
      laneDispatchBtn.click()
      await Promise.resolve()
    })
    expect(document.body.textContent).toContain('回到来源单聊继续')
    const dispatchNowBtn = Array.from(document.body.querySelectorAll('.council-modal-btn.is-primary'))
      .find((el) => el.textContent?.includes('立即派单开工')) as HTMLButtonElement
    expect(dispatchNowBtn).toBeTruthy()
    await act(async () => {
      dispatchNowBtn.click()
      await Promise.resolve()
    })
    expect(onHandoffToChat).toHaveBeenCalledWith(expect.objectContaining({
      targetAgentId: 'ruyan',
      targetMode: 'new_session',
      workspacePath: 'D:/repo',
      autoSend: true,
    }))

    await act(async () => {
      root.unmount()
    })
  })

  it('renders inline ToolPermissionCard with agent name on tool_permission_request and submits decision', async () => {
    let resolveHold: (() => void) | null = null
    const holdPromise = new Promise<void>((resolve) => {
      resolveHold = resolve
    })

    // 自定义一个挂起流：先推送 tool_permission_request，等用户批准后再结束
    const chatApi = await import('../api/chat')
    const spy = vi.spyOn(chatApi, 'collabChat').mockImplementationOnce(async function* () {
      yield { type: 'session_info', session_id: 'sess-wf-1' }
      yield { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪' }
      yield {
        type: 'tool_permission_request',
        approval_id: 'perm-collab-1',
        session_id: 'sess-wf-1',
        agent_id: 'fenglang',
        tool_name: 'edit_file',
        title: '请求修改文件',
        detail: 'src/cache.py',
        kind: 'write',
      }
      await holdPromise
      yield { type: 'agent_content', agent_id: 'fenglang', content: '已完成修改。' }
      yield { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪' }
      yield { type: 'scene_update', scene_id: 'sc-wf-1', is_active: true, current_turn: 1 }
    })

    const store = useCollabStreamStore.getState()
    store.ensureBucket('sess-wf-1')
    store.setPermissionMode('sess-wf-1', 'confirm')
    store.setPendingAutoLaunch('sess-wf-1', {
      prompt: '请修改 cache.py',
      mode: 'sequential',
      autoSend: true,
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <CollabChat
          scene={BASE_SCENE}
          agents={AGENTS}
          existingSessionId="sess-wf-1"
          sessionTitle="权限审批验证"
          embedded
        />,
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    const permCard = container.querySelector('.tool-perm-card')
    expect(permCard).toBeTruthy()
    expect(permCard?.textContent).toContain('风浪')
    expect(permCard?.textContent).toContain('请求修改文件')
    expect(permCard?.textContent).toContain('src/cache.py')

    const allowBtn = container.querySelector('.tool-perm-btn-allow') as HTMLButtonElement
    expect(allowBtn).toBeTruthy()
    await act(async () => {
      allowBtn.click()
      await Promise.resolve()
    })
    expect(mockRespondToolPermission).toHaveBeenCalledWith({
      session_id: 'sess-wf-1',
      approval_id: 'perm-collab-1',
      decision: 'allow',
    })

    await act(async () => {
      resolveHold?.()
      await Promise.resolve()
      await Promise.resolve()
    })

    spy.mockRestore()
    await act(async () => {
      root.unmount()
    })
  })
})

describe('CollabChat Step 2 playbooks, squad presets, role angles, and matrix convergence', () => {
  it('assigns differentiated role angles per playbook and persists squad presets in localStorage', () => {
    const rbRoles = buildDefaultRoleAssignments('red_blue', ['ruyan', 'fenglang', 'hanqingxue'])
    expect(rbRoles.ruyan.role).toBe('红方 · 主推')
    expect(rbRoles.fenglang.role).toBe('蓝方 · 挑刺')
    expect(rbRoles.hanqingxue.role).toBe('裁判 · 裁决')

    const arenaRoles = buildDefaultRoleAssignments('model_arena', ['ruyan', 'fenglang'])
    expect(Object.keys(arenaRoles)).toHaveLength(0)

    const saved = saveCollabSquadPreset({
      name: '核心架构三人组',
      playbookId: 'arch_review',
      participants: ['ruyan', 'fenglang', 'hanqingxue'],
      roleAssignments: rbRoles,
      defaultMode: 'parallel',
      cleanBlind: true,
    })
    expect(saved).toHaveLength(1)
    expect(loadCollabSquadPresets()[0].name).toBe('核心架构三人组')

    const afterDelete = deleteCollabSquadPreset(saved[0].id)
    expect(afterDelete).toHaveLength(0)
    expect(loadCollabSquadPresets()).toHaveLength(0)
  })

  it('displays playbook seal, lane role badges, routes matrix convergence to judge role, and saves edited roles mid-session', async () => {
    const redBlueScene: SceneInfo = {
      id: 'sc-rb-1',
      scene_type: 'free',
      participants: ['ruyan', 'fenglang', 'hanqingxue'],
      phase: 'opening',
      current_turn: 1,
      shared_context: {
        playbook_id: 'red_blue',
        playbook_label: '红蓝对抗',
        role_assignments: {
          ruyan: { role: '红方 · 主推', instruction: '论证最优落地路径' },
          fenglang: { role: '蓝方 · 挑刺', instruction: '寻找边界缺陷与漏洞' },
          hanqingxue: { role: '裁判 · 裁决', instruction: '综合红蓝论据裁决' },
        },
      },
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    }

    const store = useCollabStreamStore.getState()
    store.setBubbles('sess-rb-1', [
      {
        id: 'u1',
        agentId: '__user__',
        agentName: '我',
        avatar: '我',
        content: '评估是否引入分布式锁',
        isStreaming: false,
        segments: [{ id: 0, type: 'text', content: '评估是否引入分布式锁', agent_id: '__user__' }],
        chainExpanded: false,
      },
      {
        id: 'l1',
        agentId: 'ruyan',
        agentName: '柳如烟',
        avatar: '如',
        content: '红方观点：能保证强一致。',
        isStreaming: false,
        segments: [{ id: 0, type: 'text', content: '红方观点：能保证强一致。', agent_id: 'ruyan' }],
        chainExpanded: false,
        parallelGroupId: 'pg_rb',
      },
      {
        id: 'l2',
        agentId: 'fenglang',
        agentName: '风浪',
        avatar: '风',
        content: '蓝方观点：单机本地应用完全过度设计。',
        isStreaming: false,
        segments: [{ id: 0, type: 'text', content: '蓝方观点：单机本地应用完全过度设计。', agent_id: 'fenglang' }],
        chainExpanded: false,
        parallelGroupId: 'pg_rb',
      },
      {
        id: 'l3',
        agentId: 'hanqingxue',
        agentName: '韩清雪',
        avatar: '韩',
        content: '裁判预判：重点看多进程写盘边界。',
        isStreaming: false,
        segments: [{ id: 0, type: 'text', content: '裁判预判：重点看多进程写盘边界。', agent_id: 'hanqingxue' }],
        chainExpanded: false,
        parallelGroupId: 'pg_rb',
      },
    ])
    store.setHasSession('sess-rb-1', true)

    nextEvents = [
      { type: 'session_info', session_id: 'sess-rb-1' },
      { type: 'agent_start', agent_id: 'hanqingxue', agent_name: '韩清雪' },
      { type: 'agent_content', agent_id: 'hanqingxue', content: '裁判矩阵裁决：采用进程内异步锁。' },
      { type: 'agent_end', agent_id: 'hanqingxue', agent_name: '韩清雪' },
      { type: 'scene_update', scene_id: 'sc-rb-1', is_active: true, current_turn: 2 },
    ]

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <CollabChat
          scene={redBlueScene}
          agents={AGENTS}
          existingSessionId="sess-rb-1"
          sessionTitle="锁机制对抗"
          embedded
        />,
      )
      await Promise.resolve()
    })

    // 1. 顶栏剧本印章与泳道视角微标正确呈现
    expect(container.querySelector('.collab-header-scene-seal')?.textContent).toBe('红蓝对抗')
    const laneSeals = Array.from(container.querySelectorAll('.collab-lane-role-seal')).map((el) => el.textContent)
    expect(laneSeals).toEqual(['红方 · 主推', '蓝方 · 挑刺', '裁判 · 裁决'])

    // 2. 点击「共识/分歧矩阵」自动由「裁判 · 裁决」席位（hanqingxue）主持，并带入红蓝对抗矩阵提示词
    const matrixBtn = container.querySelector('.collab-parallel-action-btn.is-matrix') as HTMLButtonElement
    expect(matrixBtn).toBeTruthy()
    await act(async () => {
      matrixBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(collabChatCalls).toHaveLength(1)
    expect(collabChatCalls[0].speakers).toEqual(['hanqingxue'])
    expect(collabChatCalls[0].mode).toBe('sequential')
    expect(collabChatCalls[0].message).toContain('红蓝对抗裁决矩阵')

    // 3. 点开顶栏「调整角色分工」弹窗并修改角色视角保存
    const editRolesBtn = container.querySelector('button[aria-label="调整角色分工"]') as HTMLButtonElement
    expect(editRolesBtn).toBeTruthy()
    await act(async () => {
      editRolesBtn.click()
      await Promise.resolve()
    })
    const ruyanRoleInput = document.body.querySelector('input[aria-label="柳如烟 的分工视角"]') as HTMLInputElement
    expect(ruyanRoleInput).toBeTruthy()
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      nativeSetter?.call(ruyanRoleInput, '安全与合规')
      ruyanRoleInput.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    const saveRolesBtn = Array.from(document.body.querySelectorAll('.council-modal-btn.is-primary'))
      .find((el) => el.textContent?.includes('保存分工')) as HTMLButtonElement
    expect(saveRolesBtn).toBeTruthy()
    await act(async () => {
      saveRolesBtn.click()
      await Promise.resolve()
    })
    expect(mockUpdateSceneRoles).toHaveBeenCalledWith(
      'sc-rb-1',
      expect.objectContaining({
        ruyan: expect.objectContaining({ role: '安全与合规' }),
      }),
    )

    await act(async () => {
      root.unmount()
    })
  })

  it('preserves first-turn parallel replies when session_info rekeys temporary scene:: bucket', async () => {
    const brainstormScene: SceneInfo = {
      id: 'sc-rekey-1',
      scene_type: 'free',
      participants: ['ruyan', 'fenglang'],
      phase: 'opening',
      current_turn: 0,
      shared_context: {
        playbook_id: 'brainstorm',
        playbook_label: '方案脑暴',
        role_assignments: {
          ruyan: { role: '体验与落地', instruction: '关注交付' },
          fenglang: { role: '破局创新', instruction: '提供新视角' },
        },
      },
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    }

    // 模拟未预建 session_id 时，CollabLauncher 先把并行模式写入 scene::sc-rekey-1
    const store = useCollabStreamStore.getState()
    store.ensureBucket('scene::sc-rekey-1')
    store.setCollabMode('scene::sc-rekey-1', 'parallel')

    yieldMicrotaskBetweenEvents = true
    nextEvents = [
      { type: 'session_info', session_id: 'sess-rekey-real' },
      { type: 'parallel_start', parallel_group_id: 'pg_turn1', participants: ['ruyan', 'fenglang'] },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '柳如烟', mode: 'parallel', parallel_group_id: 'pg_turn1' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', mode: 'parallel', parallel_group_id: 'pg_turn1' },
      { type: 'agent_content', agent_id: 'ruyan', content: '如烟首轮盲答内容' },
      { type: 'agent_content', agent_id: 'fenglang', content: '风浪首轮盲答内容' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '柳如烟', parallel_group_id: 'pg_turn1' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_turn1' },
      { type: 'parallel_end', parallel_group_id: 'pg_turn1' },
      { type: 'scene_update', scene_id: 'sc-rekey-1', is_active: true, current_turn: 1 },
    ]

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <CollabChat
          scene={brainstormScene}
          agents={AGENTS}
          existingSessionId={undefined}
          sessionTitle="柳如烟、风浪"
          embedded
        />,
      )
      await Promise.resolve()
    })

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    expect(textarea).toBeTruthy()
    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      nativeTextareaSetter?.call(textarea, '你们好')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })

    const sendBtn = container.querySelector('.send-button-modern') as HTMLButtonElement
    expect(sendBtn).toBeTruthy()
    await act(async () => {
      sendBtn.click()
      await new Promise((resolve) => setTimeout(resolve, 120))
    })

    // 1. 首轮两条并行回复必须立即完整呈现在页面上，且全部落在真实 session_id 桶
    expect(collabChatCalls).toHaveLength(1)
    expect(collabChatCalls[0].sessionId).toBeUndefined()
    expect(collabChatCalls[0].mode).toBe('parallel')
    expect(container.textContent).toContain('如烟首轮盲答内容')
    expect(container.textContent).toContain('风浪首轮盲答内容')

    const finalBuckets = useCollabStreamStore.getState().buckets
    expect(finalBuckets['scene::sc-rekey-1']).toBeUndefined()
    expect(finalBuckets['sess-rekey-real']?.bubbles.map((b) => b.agentId)).toEqual([
      '__user__',
      'ruyan',
      'fenglang',
    ])

    // 2. 第二轮发送自动复用刚解析出的真实 session_id
    nextEvents = [
      { type: 'session_info', session_id: 'sess-rekey-real' },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '柳如烟' },
      { type: 'agent_content', agent_id: 'ruyan', content: '第二轮合流回复' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '柳如烟' },
      { type: 'scene_update', scene_id: 'sc-rekey-1', is_active: true, current_turn: 2 },
    ]
    await act(async () => {
      nativeTextareaSetter?.call(textarea, '继续聊聊')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    await act(async () => {
      const nextSendBtn = container.querySelector('.send-button-modern') as HTMLButtonElement
      expect(nextSendBtn).toBeTruthy()
      nextSendBtn.click()
      await new Promise((resolve) => setTimeout(resolve, 120))
    })
    expect(collabChatCalls).toHaveLength(2)
    expect(collabChatCalls[1].sessionId).toBe('sess-rekey-real')
    expect(container.textContent).toContain('第二轮合流回复')

    await act(async () => {
      root.unmount()
    })
  })
})

describe('CollabChat Step 3 per-lane Git Worktree sandbox, Diff/test compare, and merge', () => {
  it('enables worktree sandbox toggle, renders lane branch chips, runs parallel verification, and merges winning lane', async () => {
    const wtScene: SceneInfo = {
      id: 'sc-wt-ui',
      scene_type: 'free',
      participants: ['ruyan', 'fenglang'],
      phase: 'opening',
      current_turn: 0,
      shared_context: {
        playbook_id: 'arch_review',
        playbook_label: '架构盲审团',
      },
      created_at: '2026-12-14T00:00:00Z',
      updated_at: '2026-12-14T00:00:00Z',
    }

    const store = useCollabStreamStore.getState()
    store.ensureBucket('sess-wt-ui')
    store.setCollabMode('sess-wt-ui', 'parallel')
    store.setBlindReadOnlyGuard('sess-wt-ui', true)

    nextEvents = [
      { type: 'session_info', session_id: 'sess-wt-ui' },
      { type: 'parallel_start', parallel_group_id: 'pg_wt1', participants: ['ruyan', 'fenglang'] },
      {
        type: 'worktree_ready',
        parallel_group_id: 'pg_wt1',
        repo_root: 'D:/repo',
        base_branch: 'main',
        base_commit: 'abc1234',
        lanes: {
          ruyan: {
            worktree_path: 'D:/repo/.lry/worktrees/council-wt1-ruyan',
            branch: 'council/wt1/ruyan',
            base_commit: 'abc1234',
            base_branch: 'main',
            repo_root: 'D:/repo',
            status: 'active',
          },
          fenglang: {
            worktree_path: 'D:/repo/.lry/worktrees/council-wt1-fenglang',
            branch: 'council/wt1/fenglang',
            base_commit: 'abc1234',
            base_branch: 'main',
            repo_root: 'D:/repo',
            status: 'active',
          },
        },
      },
      { type: 'agent_start', agent_id: 'ruyan', agent_name: '柳如烟', mode: 'parallel', parallel_group_id: 'pg_wt1' },
      { type: 'agent_start', agent_id: 'fenglang', agent_name: '风浪', mode: 'parallel', parallel_group_id: 'pg_wt1' },
      { type: 'agent_content', agent_id: 'ruyan', content: '已在沙箱实现 fastCache 并通过测试' },
      { type: 'agent_content', agent_id: 'fenglang', content: '已在沙箱实现 altCache' },
      { type: 'agent_end', agent_id: 'ruyan', agent_name: '柳如烟', parallel_group_id: 'pg_wt1' },
      { type: 'agent_end', agent_id: 'fenglang', agent_name: '风浪', parallel_group_id: 'pg_wt1' },
      { type: 'parallel_end', parallel_group_id: 'pg_wt1' },
      { type: 'scene_update', scene_id: 'sc-wt-ui', is_active: true, current_turn: 1 },
    ]

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(
        <CollabChat
          scene={wtScene}
          agents={AGENTS}
          existingSessionId="sess-wt-ui"
          sessionTitle="沙箱并跑测试"
          embedded
        />,
      )
      await Promise.resolve()
    })

    // 1. 通过合并后的「并行隔离策略」下拉胶囊切换至「沙箱并跑」
    const policyBtn = container.querySelector('.collab-parallel-policy-btn') as HTMLButtonElement
    expect(policyBtn).toBeTruthy()
    expect(policyBtn.dataset.policy).toBe('readonly')
    expect(policyBtn.textContent).toContain('只读护栏')

    await act(async () => {
      policyBtn.click()
      await Promise.resolve()
    })
    const directOpt = container.querySelector('[data-policy-option="direct"]') as HTMLButtonElement
    expect(directOpt).toBeTruthy()
    await act(async () => {
      directOpt.click()
      await Promise.resolve()
    })
    expect(policyBtn.dataset.policy).toBe('direct')
    expect(policyBtn.textContent).toContain('直写主区')

    await act(async () => {
      policyBtn.click()
      await Promise.resolve()
    })
    const sandboxOpt = container.querySelector('[data-policy-option="sandbox"]') as HTMLButtonElement
    expect(sandboxOpt).toBeTruthy()
    await act(async () => {
      sandboxOpt.click()
      await Promise.resolve()
    })
    expect(policyBtn.dataset.policy).toBe('sandbox')
    expect(policyBtn.classList.contains('is-sandbox')).toBe(true)
    expect(policyBtn.textContent).toContain('沙箱并跑')

    // 2. 发送并行请求，验证 worktreeSandbox=true 透传，且泳道沙箱标签与底部横评入口出现
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      nativeSetter?.call(textarea, '各自改码并验证缓存方案')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    const sendBtn = container.querySelector('.send-button-modern') as HTMLButtonElement
    await act(async () => {
      sendBtn.click()
      await new Promise((resolve) => setTimeout(resolve, 60))
    })

    expect(collabChatCalls).toHaveLength(1)
    expect(collabChatCalls[0].worktreeSandbox).toBe(true)
    expect(container.querySelectorAll('.collab-lane-wt-chip')).toHaveLength(2)

    const compareBtn = container.querySelector('.collab-parallel-action-btn.is-worktree') as HTMLButtonElement
    expect(compareBtn).toBeTruthy()
    expect(compareBtn.textContent).toContain('对比 Diff / 合并沙箱 (2)')

    // 3. 打开 Diff & 单测横评弹窗，验证 Diff 加载
    await act(async () => {
      compareBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mockInspectWorktreeDiff).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('export const fastCache = true')

    // 4. 点击「全泳道并行跑单测」，验证两侧均执行并呈现通过/失败对比
    const runAllBtn = Array.from(document.body.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('全泳道并行跑单测')) as HTMLButtonElement
    expect(runAllBtn).toBeTruthy()
    await act(async () => {
      runAllBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mockRunWorktreeVerification).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('通过')
    expect(document.body.textContent).toContain('失败 (1)')

    // 5. 一键采纳 柳如烟 并合并入主仓（默认 squash + 合并后清理）
    const mergeBtn = Array.from(document.body.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('采纳 柳如烟 并合并入主仓')) as HTMLButtonElement
    expect(mergeBtn).toBeTruthy()
    await act(async () => {
      mergeBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mockMergeWorktreeToMain).toHaveBeenCalledWith(
      'D:/repo',
      'D:/repo/.lry/worktrees/council-wt1-ruyan',
      expect.objectContaining({ strategy: 'squash', cleanup: true }),
    )
    expect(mockUpdateSceneWorktreeStatus).toHaveBeenCalledWith('sc-wt-ui', 'pg_wt1', 'ruyan', 'removed')
    expect(document.body.textContent).toContain('已将 柳如烟 的 1 个改动文件暂存合并到主工作区')

    await act(async () => {
      root.unmount()
    })
  })
})
