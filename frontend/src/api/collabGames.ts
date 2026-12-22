/**
 * 趣味游戏局 REST API 客户端（`/social/games/*`）
 *
 * 实时流式发言与裁判状态变更通过 `/ws/events` 的 `game:<game_id>` 通道推送。
 */

import { API_BASE } from './base'

export type UndercoverHumanMode = 'spectator' | 'player'
export type UndercoverRole = 'civilian' | 'undercover' | 'blank'
export type UndercoverPhase =
  | 'speaking'
  | 'voting'
  | 'pk_speaking'
  | 'pk_voting'
  | 'waiting_human_speech'
  | 'waiting_human_vote'
  | 'paused'
  | 'finished'
  | 'cancelled'

export interface GameCatalogItem {
  id: string
  name: string
  subtitle: string
  description: string
  min_players: number
  max_players: number
  status: 'ready' | 'coming_soon'
}

export interface WordbankCategoryInfo {
  id: string
  label: string
  count: number
}

export interface GameCatalogResponse {
  status: string
  games: GameCatalogItem[]
  categories: WordbankCategoryInfo[]
}

export interface UndercoverPlayer {
  id: string
  name: string
  is_human: boolean
  alive: boolean
  eliminated_round: number | null
  seat_index: number
  model: string | null
  role: UndercoverRole | null
  role_label: string | null
  word: string | null
}

export interface UndercoverSpeech {
  id: string
  round_no: number
  player_id: string
  player_name: string
  content: string
  thinking?: string
  is_pk: boolean
  leaked_word: boolean
  duration_ms?: number
  model?: string | null
  ts: number
}

export interface UndercoverVote {
  round_no: number
  voter_id: string
  voter_name: string
  target_id: string
  target_name: string
  reason: string
  thinking?: string
  is_pk: boolean
  duration_ms?: number
  model?: string | null
  ts: number
}

export interface UndercoverRound {
  round_no: number
  speeches: UndercoverSpeech[]
  votes: UndercoverVote[]
  vote_started_at?: number | null
  vote_voters?: string[]
  pk_candidates: string[]
  pk_speeches: UndercoverSpeech[]
  pk_votes: UndercoverVote[]
  pk_vote_started_at?: number | null
  pk_vote_voters?: string[]
  eliminated_id: string | null
  eliminated_name: string | null
  eliminated_role: UndercoverRole | null
  eliminated_role_label: string | null
  outcome_note: string
}

export interface UndercoverPendingHuman {
  action: 'speech' | 'vote'
  round_no: number
  candidates: Array<{ id: string; name: string }>
}

export interface UndercoverGameView {
  game_id: string
  game_type: string
  scene_id: string | null
  session_id: string | null
  category: string
  human_mode: UndercoverHumanMode
  phase: UndercoverPhase
  phase_label: string
  round_no: number
  max_rounds: number
  current_speaker_id: string | null
  winner: 'civilians' | 'undercover' | null
  win_reason: string
  secrets_revealed: boolean
  civilian_word: string | null
  undercover_word: string | null
  human_word: string | null
  pending_human: UndercoverPendingHuman | null
  players: UndercoverPlayer[]
  rounds: UndercoverRound[]
  alive_count: number
  total_players: number
  last_seq: number
  created_at: number
  updated_at: number
}

export interface CreateUndercoverGameParams {
  scene_id?: string | null
  session_id?: string | null
  participants?: string[]
  human_mode?: UndercoverHumanMode
  human_name?: string
  undercover_count?: number
  include_blank?: boolean
  category?: string | null
  custom_civilian_word?: string | null
  custom_undercover_word?: string | null
}

export interface RematchUndercoverParams {
  human_mode?: UndercoverHumanMode
  undercover_count?: number
  include_blank?: boolean
  category?: string | null
  custom_civilian_word?: string | null
  custom_undercover_word?: string | null
}

async function parseJsonOrThrow<T>(res: Response, fallbackMsg: string): Promise<T> {
  if (!res.ok) {
    let detail = fallbackMsg
    try {
      const data = await res.json()
      if (data && typeof data.detail === 'string' && data.detail.trim()) {
        detail = data.detail
      }
    } catch {
      /* keep fallback */
    }
    throw new Error(detail)
  }
  return res.json() as Promise<T>
}

export async function getGameCatalog(): Promise<GameCatalogResponse> {
  const res = await fetch(`${API_BASE}/social/games/catalog`)
  return parseJsonOrThrow<GameCatalogResponse>(res, '加载游戏目录失败')
}

export async function createUndercoverGame(
  params: CreateUndercoverGameParams,
): Promise<UndercoverGameView> {
  const res = await fetch(`${API_BASE}/social/games/undercover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '创建「谁是卧底」失败')
  return data.game
}

export async function listCollabGames(params?: {
  scene_id?: string
  session_id?: string
  limit?: number
  reveal?: boolean
}): Promise<UndercoverGameView[]> {
  const qs = new URLSearchParams()
  if (params?.scene_id) qs.set('scene_id', params.scene_id)
  if (params?.session_id) qs.set('session_id', params.session_id)
  if (params?.limit) qs.set('limit', String(params.limit))
  if (typeof params?.reveal === 'boolean') qs.set('reveal', String(params.reveal))
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await fetch(`${API_BASE}/social/games${suffix}`)
  const data = await parseJsonOrThrow<{ status: string; games: UndercoverGameView[] }>(res, '加载游戏记录失败')
  return data.games || []
}

export async function getCollabGame(
  gameId: string,
  reveal?: boolean,
): Promise<UndercoverGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}${suffix}`)
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '读取游戏状态失败')
  return data.game
}

export async function submitUndercoverSpeech(
  gameId: string,
  content: string,
  reveal?: boolean,
): Promise<UndercoverGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/speech${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content }),
  })
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '提交发言失败')
  return data.game
}

export async function submitUndercoverVote(
  gameId: string,
  targetId: string,
  reason = '',
  reveal?: boolean,
): Promise<UndercoverGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/vote${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target_id: targetId, reason }),
  })
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '提交投票失败')
  return data.game
}

export async function pauseUndercoverGame(
  gameId: string,
  reveal?: boolean,
): Promise<UndercoverGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/pause${suffix}`, {
    method: 'POST',
  })
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '暂停游戏失败')
  return data.game
}

export async function resumeUndercoverGame(
  gameId: string,
  reveal?: boolean,
): Promise<UndercoverGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/resume${suffix}`, {
    method: 'POST',
  })
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '恢复游戏失败')
  return data.game
}

export async function stopUndercoverGame(
  gameId: string,
  reveal?: boolean,
): Promise<UndercoverGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/stop${suffix}`, {
    method: 'POST',
  })
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '终止游戏失败')
  return data.game
}

export async function rematchUndercoverGame(
  gameId: string,
  params?: RematchUndercoverParams,
): Promise<UndercoverGameView> {
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/rematch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params || {}),
  })
  const data = await parseJsonOrThrow<{ status: string; game: UndercoverGameView }>(res, '开启新局失败')
  return data.game
}

/* ─── 狼人杀（Werewolf）类型与 REST API ─── */

export type WerewolfRole = 'wolf' | 'villager' | 'seer' | 'witch' | 'hunter' | 'guard'
export type WerewolfPhase =
  | 'night_guard'
  | 'night_wolves'
  | 'night_witch'
  | 'night_seer'
  | 'day_last_words'
  | 'day_hunter'
  | 'day_speaking'
  | 'day_voting'
  | 'pk_speaking'
  | 'pk_voting'
  | 'waiting_human'
  | 'paused'
  | 'finished'
  | 'cancelled'

export interface WerewolfPlayer {
  id: string
  name: string
  is_human: boolean
  alive: boolean
  death_day: number | null
  seat_index: number
  model: string | null
  role: WerewolfRole | null
  role_label: string | null
  camp: 'wolves' | 'good' | null
  death_cause: string | null
  death_cause_label: string | null
}

export interface WerewolfSpeech {
  id: string
  day_no: number
  player_id: string
  player_name: string
  seat_index: number
  content: string
  kind: 'day' | 'pk' | 'last_words' | 'wolf_chat'
  thinking?: string
  duration_ms?: number
  model?: string | null
  ts: number
}

export interface WerewolfVote {
  day_no: number
  voter_id: string
  voter_name: string
  voter_seat: number
  target_id: string | null
  target_name: string | null
  target_seat: number | null
  reason: string
  thinking?: string
  is_pk: boolean
  sealed?: boolean
  duration_ms?: number
  model?: string | null
  ts: number
}

export interface WerewolfNightDeath {
  player_id: string
  player_name: string
  seat_index: number
  cause: string | null
  cause_label: string | null
}

export interface WerewolfHunterShot {
  hunter_id: string
  hunter_name: string
  hunter_seat: number
  target_id: string | null
  target_name: string | null
  target_seat: number | null
  note: string
}

export interface WerewolfNightInfo {
  guard_target_id?: string | null
  guard_target_name?: string | null
  guard_note?: string
  wolf_chats?: WerewolfSpeech[]
  wolf_kill_id?: string | null
  wolf_kill_name?: string | null
  witch_mode?: 'save' | 'poison' | 'pass' | null
  witch_target_id?: string | null
  witch_target_name?: string | null
  witch_note?: string
  seer_target_id?: string | null
  seer_target_name?: string | null
  seer_result?: 'good' | 'wolf' | null
  milk_pierced?: boolean
}

export interface WerewolfDayRecord {
  day_no: number
  night_resolved: boolean
  night_info: WerewolfNightInfo | null
  night_deaths: WerewolfNightDeath[]
  dawn_announcement: string
  last_words: WerewolfSpeech[]
  hunter_shots: WerewolfHunterShot[]
  speeches: WerewolfSpeech[]
  votes: WerewolfVote[]
  vote_started_at?: number | null
  vote_voters?: string[]
  pk_candidates: string[]
  pk_speeches: WerewolfSpeech[]
  pk_votes: WerewolfVote[]
  pk_vote_started_at?: number | null
  pk_vote_voters?: string[]
  exiled_id: string | null
  exiled_name: string | null
  outcome_note: string
}

export interface WerewolfHumanPrivate {
  role: WerewolfRole
  role_label: string
  camp: 'wolves' | 'good'
  role_tip: string
  alive: boolean
  teammates?: Array<{ id: string; name: string; seat_index: number; alive: boolean }>
  inspections?: Array<{
    day_no: number
    target_id: string
    target_name: string
    seat_index: number
    result: 'good' | 'wolf'
  }>
  antidote_available?: boolean
  poison_available?: boolean
  last_guard_name?: string | null
}

export interface WerewolfPendingHuman {
  action: 'guard' | 'wolf_chat' | 'wolf_kill' | 'witch' | 'seer' | 'speech' | 'last_words' | 'vote' | 'hunter_shoot'
  day_no: number
  prompt: string
  allow_skip: boolean
  candidates: Array<{ id: string; name: string; seat_index: number }>
  can_save?: boolean
  can_poison?: boolean
  tonight_victim?: { id: string; name: string; seat_index: number } | null
}

export interface WerewolfBoardSummary {
  player_count: number
  title: string
  wolves: number
  villagers: number
  gods: string[]
}

export interface WerewolfGameView {
  game_id: string
  game_type: 'werewolf'
  board_title: string
  board_summary: WerewolfBoardSummary
  scene_id: string | null
  session_id: string | null
  human_mode: UndercoverHumanMode
  phase: WerewolfPhase
  phase_label: string
  day_no: number
  max_days: number
  current_actor_id: string | null
  winner: 'good' | 'wolves' | null
  win_reason: string
  secrets_revealed: boolean
  human_private: WerewolfHumanPrivate | null
  pending_human: WerewolfPendingHuman | null
  players: WerewolfPlayer[]
  days: WerewolfDayRecord[]
  alive_count: number
  total_players: number
  last_seq: number
  created_at: number
  updated_at: number
}

export interface CreateWerewolfGameParams {
  scene_id?: string | null
  session_id?: string | null
  participants?: string[]
  human_mode?: UndercoverHumanMode
  human_name?: string
  allow_witch_self_save?: boolean
  wolf_discussion?: boolean
}

export interface SubmitWerewolfActionParams {
  action?: string
  content?: string
  target_id?: string | null
  mode?: string
  reason?: string
}

export async function createWerewolfGame(
  params: CreateWerewolfGameParams,
): Promise<WerewolfGameView> {
  const res = await fetch(`${API_BASE}/social/games/werewolf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const data = await parseJsonOrThrow<{ status: string; game: WerewolfGameView }>(res, '创建「狼人杀」失败')
  return data.game
}

export async function listWerewolfGames(params?: {
  scene_id?: string
  session_id?: string
  limit?: number
  reveal?: boolean
}): Promise<WerewolfGameView[]> {
  const qs = new URLSearchParams()
  qs.set('game_type', 'werewolf')
  if (params?.scene_id) qs.set('scene_id', params.scene_id)
  if (params?.session_id) qs.set('session_id', params.session_id)
  if (params?.limit) qs.set('limit', String(params.limit))
  if (typeof params?.reveal === 'boolean') qs.set('reveal', String(params.reveal))
  const res = await fetch(`${API_BASE}/social/games?${qs.toString()}`)
  const data = await parseJsonOrThrow<{ status: string; games: WerewolfGameView[] }>(res, '加载狼人杀记录失败')
  return data.games || []
}

export async function getWerewolfGame(
  gameId: string,
  reveal?: boolean,
): Promise<WerewolfGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}${suffix}`)
  const data = await parseJsonOrThrow<{ status: string; game: WerewolfGameView }>(res, '读取狼人杀状态失败')
  return data.game
}

export async function submitWerewolfAction(
  gameId: string,
  payload: SubmitWerewolfActionParams,
  reveal?: boolean,
): Promise<WerewolfGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/action${suffix}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = await parseJsonOrThrow<{ status: string; game: WerewolfGameView }>(res, '提交行动失败')
  return data.game
}

export async function pauseWerewolfGame(gameId: string, reveal?: boolean): Promise<WerewolfGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/pause${suffix}`, {
    method: 'POST',
  })
  const data = await parseJsonOrThrow<{ status: string; game: WerewolfGameView }>(res, '暂停游戏失败')
  return data.game
}

export async function resumeWerewolfGame(gameId: string, reveal?: boolean): Promise<WerewolfGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/resume${suffix}`, {
    method: 'POST',
  })
  const data = await parseJsonOrThrow<{ status: string; game: WerewolfGameView }>(res, '恢复游戏失败')
  return data.game
}

export async function stopWerewolfGame(gameId: string, reveal?: boolean): Promise<WerewolfGameView> {
  const suffix = typeof reveal === 'boolean' ? `?reveal=${String(reveal)}` : ''
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/stop${suffix}`, {
    method: 'POST',
  })
  const data = await parseJsonOrThrow<{ status: string; game: WerewolfGameView }>(res, '终止游戏失败')
  return data.game
}

export async function rematchWerewolfGame(
  gameId: string,
  params?: { human_mode?: UndercoverHumanMode; allow_witch_self_save?: boolean; wolf_discussion?: boolean },
): Promise<WerewolfGameView> {
  const res = await fetch(`${API_BASE}/social/games/${encodeURIComponent(gameId)}/rematch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params || {}),
  })
  const data = await parseJsonOrThrow<{ status: string; game: WerewolfGameView }>(res, '开启新局失败')
  return data.game
}
