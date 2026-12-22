// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../api/chat'
import type { WerewolfGameView } from '../api/collabGames'
import WerewolfGamePanel from './WerewolfGamePanel'

const mockListWerewolfGames = vi.fn()
const mockGetWerewolfGame = vi.fn()
const mockSubmitAction = vi.fn()
const mockRematch = vi.fn()
let capturedWsHandler: ((ev: Record<string, unknown>) => void) | null = null

vi.mock('../api/collabGames', () => ({
  listWerewolfGames: (...args: unknown[]) => mockListWerewolfGames(...args),
  getWerewolfGame: (...args: unknown[]) => mockGetWerewolfGame(...args),
  createWerewolfGame: vi.fn(),
  submitWerewolfAction: (...args: unknown[]) => mockSubmitAction(...args),
  pauseWerewolfGame: vi.fn(),
  resumeWerewolfGame: vi.fn(),
  stopWerewolfGame: vi.fn(),
  rematchWerewolfGame: (...args: unknown[]) => mockRematch(...args),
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
  { id: 'a3', name: '韩清雪', avatar: '' },
  { id: 'a4', name: '沈微澜', avatar: '' },
  { id: 'a5', name: '克劳德', avatar: '' },
  { id: 'a6', name: '陆乘风', avatar: '' },
]

function makeWerewolfGame(overrides?: Partial<WerewolfGameView>): WerewolfGameView {
  return {
    game_id: 'wgame_1',
    game_type: 'werewolf',
    board_title: '6人经典预女',
    board_summary: { player_count: 6, title: '6人经典预女', wolves: 2, villagers: 2, gods: ['预言家', '女巫'] },
    scene_id: 'scene_ww',
    session_id: 'sess_ww',
    human_mode: 'spectator',
    phase: 'day_speaking',
    phase_label: '白天 · 轮流发言',
    day_no: 1,
    max_days: 10,
    current_actor_id: 'a2',
    winner: null,
    win_reason: '',
    secrets_revealed: true,
    human_private: null,
    pending_human: null,
    players: [
      { id: 'a1', name: '如烟大帝', is_human: false, alive: true, death_day: null, seat_index: 0, model: null, role: 'seer', role_label: '预言家', camp: 'good', death_cause: null, death_cause_label: null },
      { id: 'a2', name: '风浪', is_human: false, alive: true, death_day: null, seat_index: 1, model: null, role: 'wolf', role_label: '狼人', camp: 'wolves', death_cause: null, death_cause_label: null },
      { id: 'a3', name: '韩清雪', is_human: false, alive: false, death_day: 1, seat_index: 2, model: null, role: 'villager', role_label: '平民', camp: 'good', death_cause: 'knife', death_cause_label: '被狼刀' },
      { id: 'a4', name: '沈微澜', is_human: false, alive: true, death_day: null, seat_index: 3, model: null, role: 'witch', role_label: '女巫', camp: 'good', death_cause: null, death_cause_label: null },
      { id: 'a5', name: '克劳德', is_human: false, alive: true, death_day: null, seat_index: 4, model: null, role: 'wolf', role_label: '狼人', camp: 'wolves', death_cause: null, death_cause_label: null },
      { id: 'a6', name: '陆乘风', is_human: false, alive: true, death_day: null, seat_index: 5, model: null, role: 'villager', role_label: '平民', camp: 'good', death_cause: null, death_cause_label: null },
    ],
    days: [
      {
        day_no: 1,
        night_resolved: true,
        night_info: {
          wolf_chats: [
            { id: 'wc_1', day_no: 1, player_id: 'a2', player_name: '风浪', seat_index: 1, content: '今晚刀3号吧。', kind: 'wolf_chat', ts: 1 },
          ],
          wolf_kill_id: 'a3',
          wolf_kill_name: '3号 韩清雪',
          witch_mode: 'pass',
          witch_note: '今晚保留药水',
          seer_target_id: 'a2',
          seer_target_name: '2号 风浪',
          seer_result: 'wolf',
          milk_pierced: false,
        },
        night_deaths: [{ player_id: 'a3', player_name: '韩清雪', seat_index: 2, cause: 'knife', cause_label: '被狼刀' }],
        dawn_announcement: '天亮了！昨夜倒牌的玩家是：3号 韩清雪。',
        last_words: [],
        hunter_shots: [],
        speeches: [
          { id: 'sp_1', day_no: 1, player_id: 'a1', player_name: '如烟大帝', seat_index: 0, content: '我跳预言家，昨晚验了2号风浪是查杀！', kind: 'day', thinking: '2号是铁狼，今天直接推他', ts: 2 },
        ],
        votes: [],
        pk_candidates: [],
        pk_speeches: [],
        pk_votes: [],
        exiled_id: null,
        exiled_name: null,
        outcome_note: '',
      },
    ],
    alive_count: 5,
    total_players: 6,
    last_seq: 6,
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
      <WerewolfGamePanel
        sceneId="scene_ww"
        sessionId="sess_ww"
        participants={['a1', 'a2', 'a3', 'a4', 'a5', 'a6']}
        agents={AGENTS}
      />,
    )
    await Promise.resolve()
    await Promise.resolve()
  })
  return container
}

describe('WerewolfGamePanel', () => {
  it('renders spectator God View night ledger, dawn announcement, speeches, and editorial seat numbers', async () => {
    mockListWerewolfGames.mockResolvedValueOnce([makeWerewolfGame()])
    const container = await renderPanel()

    expect(container.textContent).toContain('6人经典预女')
    expect(container.textContent).toContain('今晚刀3号吧。')
    expect(container.textContent).toContain('天亮了！昨夜倒牌的玩家是：3号 韩清雪。')
    expect(container.textContent).toContain('我跳预言家，昨晚验了2号风浪是查杀！')
    expect(container.textContent).toContain('内心独白（上帝视角）')
    const seatIndices = Array.from(container.querySelectorAll('.ug-seat-index')).map((el) => el.textContent)
    expect(seatIndices).toEqual(['01', '02', '03', '04', '05', '06'])
  })

  it('supports human Witch action dock in player mode with anti-cheat hiding', async () => {
    const witchTurn = makeWerewolfGame({
      human_mode: 'player',
      phase: 'waiting_human',
      phase_label: '轮到你行动',
      current_actor_id: '__user__',
      secrets_revealed: false,
      human_private: {
        role: 'witch',
        role_label: '女巫',
        camp: 'good',
        role_tip: '拥有解药与毒药各一瓶',
        alive: true,
        antidote_available: true,
        poison_available: true,
      },
      pending_human: {
        action: 'witch',
        day_no: 1,
        prompt: '第 1 夜，你是女巫：今晚倒牌的是 2号 风浪。请选择今晚用药：',
        allow_skip: true,
        can_save: true,
        can_poison: true,
        tonight_victim: { id: 'a2', name: '风浪', seat_index: 1 },
        candidates: [
          { id: 'a1', name: '如烟大帝', seat_index: 0 },
          { id: 'a2', name: '风浪', seat_index: 1 },
        ],
      },
      players: [
        { id: '__user__', name: '我', is_human: true, alive: true, death_day: null, seat_index: 0, model: null, role: 'witch', role_label: '女巫', camp: 'good', death_cause: null, death_cause_label: null },
        { id: 'a2', name: '风浪', is_human: false, alive: true, death_day: null, seat_index: 1, model: null, role: null, role_label: null, camp: null, death_cause: null, death_cause_label: null },
      ],
      days: [{ ...makeWerewolfGame().days[0], night_resolved: false, night_info: null, dawn_announcement: '', speeches: [] }],
    })
    mockListWerewolfGames.mockResolvedValueOnce([witchTurn])
    mockSubmitAction.mockResolvedValueOnce({ ...witchTurn, phase: 'night_seer', pending_human: null })

    const container = await renderPanel()
    expect(container.textContent).toContain('你的身份')
    expect(container.textContent).toContain('女巫')
    expect(container.textContent).not.toContain('狼队密谋')

    const saveBtn = Array.from(container.querySelectorAll('.ug-cand-btn')).find((b) =>
      b.textContent?.includes('使用解药救'),
    ) as HTMLButtonElement
    expect(saveBtn).toBeTruthy()
    await act(async () => {
      saveBtn.click()
    })
    const confirmBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认女巫行动'),
    ) as HTMLButtonElement
    await act(async () => {
      confirmBtn.click()
      await Promise.resolve()
    })
    expect(mockSubmitAction).toHaveBeenCalledWith(
      'wgame_1',
      { action: 'witch', mode: 'save', target_id: null },
      false,
    )
  })

  it('displays victory banner and triggers rematch', async () => {
    const done = makeWerewolfGame({
      phase: 'finished',
      phase_label: '本局已结束',
      winner: 'good',
      win_reason: '所有狼人均已出局，好人阵营获胜！',
    })
    mockListWerewolfGames.mockResolvedValueOnce([done])
    mockRematch.mockResolvedValueOnce(makeWerewolfGame({ game_id: 'wgame_2' }))

    const container = await renderPanel()
    expect(container.textContent).toContain('好人阵营获胜！')
    const rematchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('再来一局（重新发牌）'),
    ) as HTMLButtonElement
    await act(async () => {
      rematchBtn.click()
      await Promise.resolve()
    })
    expect(mockRematch).toHaveBeenCalledWith('wgame_1')
  })

  it('places thinking block above speech without brain icon and auto-collapses live thinking when speech starts', async () => {
    mockListWerewolfGames.mockResolvedValueOnce([makeWerewolfGame()])
    const container = await renderPanel()

    // 已落盘发言：思考块位于正文之上，默认折叠，且无脑子图标
    const speechCard = container.querySelector('.ug-speech-card') as HTMLDivElement
    const thoughtEl = speechCard.querySelector('.ug-thought') as HTMLDivElement
    const textEl = speechCard.querySelector('.ug-speech-text') as HTMLDivElement
    expect(thoughtEl).toBeTruthy()
    expect(textEl).toBeTruthy()
    expect(thoughtEl.compareDocumentPosition(textEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(thoughtEl.getAttribute('data-expanded')).toBe('false')
    expect(container.querySelector('.lucide-brain')).toBeNull()

    // 流式发言：先吐出思考（自动展开），正文到达后自动折叠思考并在下方输出正文
    expect(capturedWsHandler).toBeTruthy()
    act(() => {
      capturedWsHandler?.({
        type: 'game.turn_start',
        seq: 7,
        data: { action: 'day', player_id: 'a2', player_name: '风浪', seat_index: 1 },
      })
      capturedWsHandler?.({
        type: 'game.streaming',
        data: {
          kind: 'thinking',
          player_id: 'a2',
          player_name: '风浪',
          seat_index: 1,
          action_kind: 'day_speech',
          text: '**先看局势**：1号给我发查杀，我必须反打他。',
        },
      })
    })

    const liveCard = container.querySelector('.ug-speech-card.is-streaming') as HTMLDivElement
    expect(liveCard).toBeTruthy()
    const liveThought = liveCard.querySelector('.ug-thought') as HTMLDivElement
    expect(liveThought.getAttribute('data-expanded')).toBe('true')
    expect(liveThought.getAttribute('data-streaming')).toBe('true')
    expect(liveThought.querySelector('strong')?.textContent).toBe('先看局势')
    // 思考中不再在下方展示多余的「组织逻辑中...」占位
    expect(liveCard.querySelector('.ug-speech-text')).toBeNull()

    // 正文到来：思考立刻自动折叠，紧接着在下方输出正文
    act(() => {
      capturedWsHandler?.({
        type: 'game.streaming',
        data: {
          kind: 'text',
          player_id: 'a2',
          player_name: '风浪',
          seat_index: 1,
          action_kind: 'day_speech',
          text: '1号在胡说八道，我才是好人！',
        },
      })
    })

    const liveThoughtAfter = liveCard.querySelector('.ug-thought') as HTMLDivElement
    const liveSpeechText = liveCard.querySelector('.ug-speech-text') as HTMLDivElement
    expect(liveThoughtAfter.getAttribute('data-expanded')).toBe('false')
    expect(liveThoughtAfter.getAttribute('data-streaming')).toBe('false')
    expect(liveSpeechText.textContent).toContain('1号在胡说八道')
    expect(liveThoughtAfter.compareDocumentPosition(liveSpeechText) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders exiled player last words (live and persisted) below vote tally & outcome while keeping night-death last words at dawn', async () => {
    const dayWithExile = makeWerewolfGame({
      phase: 'day_last_words',
      phase_label: '白天 · 发表遗言',
      current_actor_id: 'a5',
      days: [
        {
          ...makeWerewolfGame().days[0],
          // 3号韩清雪为首夜被狼刀倒牌者，其遗言应在天亮后、白天发言前
          last_words: [
            {
              id: 'lw_dawn',
              day_no: 1,
              player_id: 'a3',
              player_name: '韩清雪',
              seat_index: 2,
              content: '我是平民首夜吃刀，大家多听预言家逻辑。',
              kind: 'last_words',
              ts: 1.5,
            },
          ],
          votes: [
            {
              day_no: 1,
              voter_id: 'a1',
              voter_name: '如烟大帝',
              voter_seat: 0,
              target_id: 'a5',
              target_name: '克劳德',
              target_seat: 4,
              reason: '发言划水像狼',
              is_pk: false,
              ts: 3,
            },
          ],
          exiled_id: 'a5',
          exiled_name: '克劳德',
          outcome_note: '5号 克劳德 以 1 票被放逐出局！',
        },
      ],
    })
    mockListWerewolfGames.mockResolvedValueOnce([dayWithExile])

    const container = await renderPanel()
    const votesBox = container.querySelector('.ug-votes-box') as HTMLDivElement
    const outcomeBanner = container.querySelector('.ug-outcome-banner') as HTMLDivElement
    const dawnLwCard = Array.from(container.querySelectorAll('.ww-last-words')).find((el) =>
      el.textContent?.includes('韩清雪'),
    ) as HTMLDivElement
    const daySpeechCard = Array.from(container.querySelectorAll('.ug-speech-card')).find((el) =>
      el.textContent?.includes('我跳预言家'),
    ) as HTMLDivElement

    // 首夜死者遗言位于白天发言与投票框之前
    expect(dawnLwCard).toBeTruthy()
    expect(dawnLwCard.compareDocumentPosition(daySpeechCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(daySpeechCard.compareDocumentPosition(votesBox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(votesBox.compareDocumentPosition(outcomeBanner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // 被放逐的 5 号克劳德开始流式留遗言：必须严格位于投票框与放逐裁决横幅下方
    vi.useFakeTimers()
    try {
      mockGetWerewolfGame.mockResolvedValueOnce(dayWithExile)
      await act(async () => {
        capturedWsHandler?.({
          type: 'game.turn_start',
          seq: 10,
          data: { action: 'last_words', day_no: 1, player_id: 'a5', player_name: '克劳德', seat_index: 4 },
        })
        capturedWsHandler?.({
          type: 'game.streaming',
          data: {
            kind: 'text',
            player_id: 'a5',
            player_name: '克劳德',
            seat_index: 4,
            action_kind: 'last_words',
            text: '我认这票，明天继续盯紧2号。',
          },
        })
        vi.advanceTimersByTime(120)
        await Promise.resolve()
        await Promise.resolve()
      })

      const liveExileLw = container.querySelector('.ug-speech-card.is-streaming.ww-last-words') as HTMLDivElement
      expect(liveExileLw).toBeTruthy()
      expect(outcomeBanner.compareDocumentPosition(liveExileLw) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

      // 遗言落盘刷新后：继续原位停留在放逐裁决横幅下方，绝不跳到当天最上方
      const afterLastWords = {
        ...dayWithExile,
        last_seq: 12,
        days: [
          {
            ...dayWithExile.days[0],
            last_words: [
              ...dayWithExile.days[0].last_words,
              {
                id: 'lw_exile',
                day_no: 1,
                player_id: 'a5',
                player_name: '克劳德',
                seat_index: 4,
                content: '我认这票，明天继续盯紧2号。',
                kind: 'last_words' as const,
                ts: 4,
              },
            ],
          },
        ],
      }
      mockGetWerewolfGame.mockResolvedValueOnce(afterLastWords)
      await act(async () => {
        capturedWsHandler?.({ type: 'game.speech', seq: 12, data: { id: 'lw_exile' } })
        vi.advanceTimersByTime(120)
        await Promise.resolve()
        await Promise.resolve()
      })
    } finally {
      vi.useRealTimers()
    }

    const persistedExileLw = Array.from(container.querySelectorAll('.ww-last-words')).find((el) =>
      el.textContent?.includes('克劳德'),
    ) as HTMLDivElement
    expect(persistedExileLw).toBeTruthy()
    expect(outcomeBanner.compareDocumentPosition(persistedExileLw) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
