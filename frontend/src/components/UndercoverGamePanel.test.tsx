// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../api/chat'
import type { UndercoverGameView } from '../api/collabGames'
import UndercoverGamePanel from './UndercoverGamePanel'

const mockListCollabGames = vi.fn()
const mockGetCollabGame = vi.fn()
const mockSubmitSpeech = vi.fn()
const mockSubmitVote = vi.fn()
const mockRematch = vi.fn()
let capturedWsHandler: ((ev: Record<string, unknown>) => void) | null = null

vi.mock('../api/collabGames', () => ({
  listCollabGames: (...args: unknown[]) => mockListCollabGames(...args),
  getCollabGame: (...args: unknown[]) => mockGetCollabGame(...args),
  createUndercoverGame: vi.fn(),
  submitUndercoverSpeech: (...args: unknown[]) => mockSubmitSpeech(...args),
  submitUndercoverVote: (...args: unknown[]) => mockSubmitVote(...args),
  pauseUndercoverGame: vi.fn(),
  resumeUndercoverGame: vi.fn(),
  stopUndercoverGame: vi.fn(),
  rematchUndercoverGame: (...args: unknown[]) => mockRematch(...args),
}))

vi.mock('../lib/eventSocket', () => ({
  subscribeEventChannel: vi.fn((_channel: string, handler: (ev: Record<string, unknown>) => void) => {
    capturedWsHandler = handler
    return () => {
      if (capturedWsHandler === handler) capturedWsHandler = null
    }
  }),
}))

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const AGENTS: Agent[] = [
  { id: 'a1', name: '如烟大帝', avatar: '' },
  { id: 'a2', name: '风浪', avatar: '' },
  { id: 'a3', name: '沈微澜', avatar: '' },
]

function makeGame(overrides?: Partial<UndercoverGameView>): UndercoverGameView {
  return {
    game_id: 'ugame_test1',
    game_type: 'undercover',
    scene_id: 'scene_1',
    session_id: 'sess_1',
    category: '美食饮品',
    human_mode: 'spectator',
    phase: 'speaking',
    phase_label: '轮流描述中',
    round_no: 1,
    max_rounds: 8,
    current_speaker_id: 'a2',
    winner: null,
    win_reason: '',
    secrets_revealed: true,
    civilian_word: '奶茶',
    undercover_word: '咖啡',
    human_word: null,
    pending_human: null,
    players: [
      { id: 'a1', name: '如烟大帝', is_human: false, alive: true, eliminated_round: null, seat_index: 0, model: null, role: 'civilian', role_label: '平民', word: '奶茶' },
      { id: 'a2', name: '风浪', is_human: false, alive: true, eliminated_round: null, seat_index: 1, model: null, role: 'undercover', role_label: '卧底', word: '咖啡' },
      { id: 'a3', name: '沈微澜', is_human: false, alive: true, eliminated_round: null, seat_index: 2, model: null, role: 'civilian', role_label: '平民', word: '奶茶' },
    ],
    rounds: [
      {
        round_no: 1,
        speeches: [
          {
            id: 'sp_1',
            round_no: 1,
            player_id: 'a1',
            player_name: '如烟大帝',
            content: '甜滋滋的，下午茶常点。',
            thinking: '我手里是奶茶，先给个温和线索。',
            is_pk: false,
            leaked_word: false,
            ts: 1,
          },
        ],
        votes: [],
        pk_candidates: [],
        pk_speeches: [],
        pk_votes: [],
        eliminated_id: null,
        eliminated_name: null,
        eliminated_role: null,
        eliminated_role_label: null,
        outcome_note: '',
      },
    ],
    alive_count: 3,
    total_players: 3,
    last_seq: 3,
    created_at: 1,
    updated_at: 2,
    ...overrides,
  }
}

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.clearAllMocks()
})

async function renderPanel() {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  dispose = () => {
    act(() => root.unmount())
    container.remove()
  }
  await act(async () => {
    root.render(
      <UndercoverGamePanel
        sceneId="scene_1"
        sessionId="sess_1"
        participants={['a1', 'a2', 'a3']}
        agents={AGENTS}
      />,
    )
    await Promise.resolve()
    await Promise.resolve()
  })
  return container
}

describe('UndercoverGamePanel', () => {
  it('renders spectator God View words, speeches, and thinking details, and toggles God View', async () => {
    const initial = makeGame()
    const hidden = makeGame({
      secrets_revealed: false,
      civilian_word: null,
      undercover_word: null,
      players: initial.players.map((p) => ({ ...p, role: null, role_label: null, word: null })),
      rounds: [
        {
          ...initial.rounds[0],
          speeches: [{ ...initial.rounds[0].speeches[0], thinking: undefined }],
        },
      ],
    })
    mockListCollabGames.mockResolvedValueOnce([initial])
    mockGetCollabGame.mockResolvedValueOnce(hidden)

    const container = await renderPanel()
    expect(container.textContent).toContain('奶茶')
    expect(container.textContent).toContain('咖啡')
    expect(container.textContent).toContain('甜滋滋的，下午茶常点。')
    expect(container.textContent).toContain('内心独白（上帝视角）')

    const toggleBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('上帝视角：开'),
    )
    expect(toggleBtn).toBeTruthy()
    await act(async () => {
      toggleBtn!.click()
      await Promise.resolve()
    })
    expect(mockGetCollabGame).toHaveBeenCalledWith('ugame_test1', false)
    expect(container.textContent).toContain('悬念盲猜模式')
    expect(container.textContent).not.toContain('内心独白（上帝视角）')
  })

  it('enforces anti-cheat hiding in player mode and submits human speech & vote', async () => {
    const waitingSpeech = makeGame({
      human_mode: 'player',
      phase: 'waiting_human_speech',
      phase_label: '轮到你发言',
      secrets_revealed: false,
      civilian_word: null,
      undercover_word: null,
      human_word: '火锅',
      pending_human: { action: 'speech', round_no: 1, candidates: [] },
      players: [
        { id: '__user__', name: '我', is_human: true, alive: true, eliminated_round: null, seat_index: 0, model: null, role: null, role_label: null, word: null },
        { id: 'a1', name: '如烟大帝', is_human: false, alive: true, eliminated_round: null, seat_index: 1, model: null, role: null, role_label: null, word: null },
        { id: 'a2', name: '风浪', is_human: false, alive: true, eliminated_round: null, seat_index: 2, model: null, role: null, role_label: null, word: null },
      ],
    })
    const waitingVote = makeGame({
      ...waitingSpeech,
      phase: 'waiting_human_vote',
      phase_label: '轮到你投票',
      pending_human: {
        action: 'vote',
        round_no: 1,
        candidates: [
          { id: 'a1', name: '如烟大帝' },
          { id: 'a2', name: '风浪' },
        ],
      },
    })
    mockListCollabGames.mockResolvedValueOnce([waitingSpeech])
    mockSubmitSpeech.mockResolvedValueOnce(waitingVote)
    mockSubmitVote.mockResolvedValueOnce({ ...waitingVote, phase: 'voting', pending_human: null })

    const container = await renderPanel()
    expect(container.textContent).toContain('你的秘密词')
    expect(container.textContent).toContain('火锅')
    expect(container.textContent).not.toContain('平民词')

    const input = container.querySelector('.ug-human-input') as HTMLInputElement | null
    expect(input).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, '冬天聚餐必吃的滚烫美食')
      input!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const speakBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === '发言',
    )
    await act(async () => {
      speakBtn!.click()
      await Promise.resolve()
    })
    expect(mockSubmitSpeech).toHaveBeenCalledWith('ugame_test1', '冬天聚餐必吃的滚烫美食', false)

    // Now in vote stage
    const candBtn = Array.from(container.querySelectorAll('.ug-cand-btn')).find((b) =>
      b.textContent?.includes('风浪'),
    ) as HTMLButtonElement | undefined
    expect(candBtn).toBeTruthy()
    await act(async () => {
      candBtn!.click()
    })
    const voteBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认投票'),
    )
    await act(async () => {
      voteBtn!.click()
      await Promise.resolve()
    })
    expect(mockSubmitVote).toHaveBeenCalledWith('ugame_test1', 'a2', '', false)
  })

  it('displays victory banner and triggers rematch on click', async () => {
    const finished = makeGame({
      phase: 'finished',
      phase_label: '本局已结束',
      winner: 'civilians',
      win_reason: '所有卧底均已出局，平民阵营获胜！',
    })
    const fresh = makeGame({
      game_id: 'ugame_test2',
      civilian_word: '可乐',
      undercover_word: '雪碧',
    })
    mockListCollabGames.mockResolvedValueOnce([finished])
    mockRematch.mockResolvedValueOnce(fresh)

    const container = await renderPanel()
    expect(container.textContent).toContain('平民阵营获胜！')
    const rematchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('再来一局（换新词）'),
    )
    expect(rematchBtn).toBeTruthy()
    await act(async () => {
      rematchBtn!.click()
      await Promise.resolve()
    })
    expect(mockRematch).toHaveBeenCalledWith('ugame_test1')
    expect(container.textContent).toContain('可乐')
  })

  it('respects user upward scroll and does not yank stage back to bottom during voting', async () => {
    const waitingVote = makeGame({
      human_mode: 'player',
      phase: 'waiting_human_vote',
      phase_label: '轮到你投票',
      current_speaker_id: '__user__',
      secrets_revealed: false,
      civilian_word: null,
      undercover_word: null,
      human_word: '朋友圈',
      pending_human: {
        action: 'vote',
        round_no: 1,
        candidates: [
          { id: 'a1', name: '如烟大帝' },
          { id: 'a2', name: '风浪' },
        ],
      },
      players: [
        { id: '__user__', name: '我', is_human: true, alive: true, eliminated_round: null, seat_index: 0, model: null, role: null, role_label: null, word: null },
        { id: 'a1', name: '如烟大帝', is_human: false, alive: true, eliminated_round: null, seat_index: 1, model: null, role: null, role_label: null, word: null },
        { id: 'a2', name: '风浪', is_human: false, alive: true, eliminated_round: null, seat_index: 2, model: null, role: null, role_label: null, word: null },
      ],
    })
    mockListCollabGames.mockResolvedValueOnce([waitingVote])

    const container = await renderPanel()
    // Seat badge should show 投票中 instead of 发言中 during waiting_human_vote
    expect(container.querySelector('.ug-speaking-badge')?.textContent).toBe('投票中')

    const stage = container.querySelector('.ug-stage') as HTMLDivElement
    Object.defineProperty(stage, 'scrollHeight', { value: 600, configurable: true })
    Object.defineProperty(stage, 'clientHeight', { value: 420, configurable: true })

    // User scrolls up to top (distFromBottom = 180, previously < 220 caused forced snap-back!)
    stage.scrollTop = 0
    await act(async () => {
      stage.dispatchEvent(new Event('scroll'))
    })

    // Clicking a vote candidate re-renders the component -> must NOT snap scrollTop back to 600
    const candBtn = container.querySelector('.ug-cand-btn') as HTMLButtonElement
    await act(async () => {
      candBtn.click()
    })
    expect(stage.scrollTop).toBe(0)
  })

  it('shows all voter cards immediately with live stopwatch for slow AIs and duration/model for completed votes', async () => {
    const partialVoting = makeGame({
      phase: 'voting',
      phase_label: '投票指认中',
      players: [
        { id: 'a1', name: '如烟大帝', is_human: false, alive: true, eliminated_round: null, seat_index: 0, model: 'gpt-6.3-astra', role: 'civilian', role_label: '平民', word: '奶茶' },
        { id: 'a2', name: '风浪', is_human: false, alive: true, eliminated_round: null, seat_index: 1, model: 'sn-sensenova', role: 'undercover', role_label: '卧底', word: '咖啡' },
        { id: 'a3', name: '克劳德', is_human: false, alive: true, eliminated_round: null, seat_index: 2, model: 'hy4flash-free', role: 'civilian', role_label: '平民', word: '奶茶' },
      ],
      rounds: [
        {
          ...makeGame().rounds[0],
          vote_started_at: Date.now() / 1000 - 12.5,
          vote_voters: ['a1', 'a2', 'a3'],
          votes: [
            {
              round_no: 1,
              voter_id: 'a1',
              voter_name: '如烟大帝',
              target_id: 'a2',
              target_name: '风浪',
              reason: '描述和大家对不上',
              is_pk: false,
              duration_ms: 4800,
              model: 'gpt-6.3-astra',
              ts: 10,
            },
          ],
        },
      ],
    })
    mockListCollabGames.mockResolvedValueOnce([partialVoting])

    const container = await renderPanel()
    expect(container.textContent).toContain('1/3 已落票')
    expect(container.textContent).toContain('4.8s')
    expect(container.textContent).toContain('gpt-6.3-astra')
    expect(container.textContent).toContain('hy4flash-free')
    const pendingCards = container.querySelectorAll('.ug-vote-item.is-pending')
    expect(pendingCards.length).toBe(2)
  })

  it('renders live PK speech below the vote box on turn_start(is_pk=true) and ignores next-round turn_start inside previous round', async () => {
    const tieVoteRound = makeGame({
      phase: 'pk_speaking',
      phase_label: '平票 PK 发言',
      round_no: 1,
      rounds: [
        {
          ...makeGame().rounds[0],
          votes: [
            {
              round_no: 1,
              voter_id: 'a1',
              voter_name: '如烟大帝',
              target_id: 'a2',
              target_name: '风浪',
              reason: '描述偏苦',
              is_pk: false,
              ts: 10,
            },
            {
              round_no: 1,
              voter_id: 'a2',
              voter_name: '风浪',
              target_id: 'a1',
              target_name: '如烟大帝',
              reason: '描述太泛',
              is_pk: false,
              ts: 11,
            },
          ],
          pk_candidates: ['a1', 'a2'],
        },
      ],
    })
    mockListCollabGames.mockResolvedValueOnce([tieVoteRound])

    const container = await renderPanel()
    const votesBox = container.querySelector('.ug-votes-box') as HTMLDivElement
    expect(votesBox).toBeTruthy()
    expect(capturedWsHandler).toBeTruthy()

    // 后端 PK 回合发出的 game.turn_start 带 action='speech' + is_pk=true：
    // 必须直接落在投票框下方的 PK 区，绝不能先插到投票框上方的常规发言列表
    act(() => {
      capturedWsHandler?.({
        type: 'game.turn_start',
        seq: 8,
        data: { action: 'speech', round_no: 1, is_pk: true, player_id: 'a2', player_name: '风浪' },
      })
    })

    const livePkCard = container.querySelector('.ug-pk-box .ug-speech-card.is-streaming.is-pk') as HTMLDivElement
    expect(livePkCard).toBeTruthy()
    expect(votesBox.compareDocumentPosition(livePkCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 常规发言区不应出现流式气泡
    expect(container.querySelectorAll('.ug-speech-card.is-streaming')).toHaveLength(1)

    // 下一轮（round_no=2）的 turn_start 在前端刷新拉到第 2 轮前先到达：
    // 绝不能错插到第 1 轮投票框上方
    act(() => {
      capturedWsHandler?.({
        type: 'game.turn_start',
        seq: 12,
        data: { action: 'speech', round_no: 2, is_pk: false, player_id: 'a1', player_name: '如烟大帝' },
      })
    })
    expect(container.querySelectorAll('.ug-speech-card.is-streaming')).toHaveLength(0)
  })
})
