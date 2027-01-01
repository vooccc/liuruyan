import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Clock,
  Crosshair,
  Crown,
  Eye,
  EyeOff,
  FlaskConical,
  Gavel,
  Loader2,
  MessageSquare,
  Moon,
  Pause,
  Play,
  RotateCcw,
  Send,
  Shield,
  Square,
  Sun,
  Swords,
  User,
  UserCheck,
  Vote,
} from 'lucide-react'
import type { Agent } from '../api/chat'
import {
  createWerewolfGame,
  getWerewolfGame,
  listWerewolfGames,
  pauseWerewolfGame,
  rematchWerewolfGame,
  resumeWerewolfGame,
  stopWerewolfGame,
  submitWerewolfAction,
  type UndercoverHumanMode,
  type WerewolfDayRecord,
  type WerewolfGameView,
  type WerewolfPlayer,
  type WerewolfSpeech,
  type WerewolfVote,
} from '../api/collabGames'
import { subscribeEventChannel, type EventPayload } from '../lib/eventSocket'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import GameThinkingBlock from './GameThinkingBlock'
import { createGameSmoothStream } from '../utils/gameSmoothStream'
import { useI18n, type TranslationKey, type TranslationParams } from '../i18n'
import '../styles/collabGame.css'

export interface WerewolfGamePanelProps {
  sceneId?: string
  sessionId?: string
  participants: string[]
  agents: Agent[]
  initialConfig?: Record<string, unknown>
}

type WerewolfStreamKind = 'day_speech' | 'pk_speech' | 'last_words' | 'wolf_chat'

function normalizeWerewolfActionKind(raw: unknown): WerewolfStreamKind {
  const val = String(raw || '').trim()
  if (val === 'pk' || val === 'pk_speech') return 'pk_speech'
  if (val === 'last_words') return 'last_words'
  if (val === 'wolf_chat') return 'wolf_chat'
  return 'day_speech'
}

interface StreamingTurnState {
  playerId: string
  playerName: string
  seatIndex: number
  actionKind: WerewolfStreamKind
  dayNo: number | null
  text: string
  thinking: string
  thinkingStartedAt: number | null
  thinkingDurationMs: number | null
}

function summarizeVoteCounts(
  votes: WerewolfVote[],
  abstainLabel: string,
): Array<{ key: string; label: string; count: number; isAbstain: boolean }> {
  const map = new Map<string, { key: string; label: string; count: number; isAbstain: boolean }>()
  for (const v of votes) {
    if (v.sealed) continue
    if (!v.target_id) {
      const prev = map.get('__abstain__')
      if (prev) prev.count += 1
      else map.set('__abstain__', { key: '__abstain__', label: abstainLabel, count: 1, isAbstain: true })
      continue
    }
    const label = `${String((v.target_seat ?? 0) + 1).padStart(2, '0')} ${v.target_name || ''}`.trim()
    const prev = map.get(v.target_id)
    if (prev) prev.count += 1
    else map.set(v.target_id, { key: v.target_id, label, count: 1, isAbstain: false })
  }
  return Array.from(map.values()).sort((a, b) => {
    if (a.isAbstain !== b.isAbstain) return a.isAbstain ? 1 : -1
    return b.count - a.count
  })
}

function formatDurationSec(ms: number): string {
  const sec = Math.max(0, ms) / 1000
  return `${sec.toFixed(1)}s`
}

function getLatencyTier(ms: number): 'is-fast' | 'is-warn' | 'is-slow' {
  if (ms >= 18000) return 'is-slow'
  if (ms >= 10000) return 'is-warn'
  return 'is-fast'
}

function getRoleTagClass(role: string | null): string {
  if (role === 'wolf') return 'is-undercover'
  if (role === 'seer' || role === 'witch' || role === 'hunter' || role === 'guard') return 'is-god'
  return 'is-civilian'
}

function activeBadgeText(
  phase: string,
  t: (key: TranslationKey, params?: TranslationParams) => string,
  pendingAction?: string,
): string {
  if (phase === 'waiting_human') {
    if (pendingAction === 'vote') return t('collab.game.votingBadge')
    if (pendingAction === 'speech') return t('collab.game.speakingBadge')
    if (pendingAction === 'last_words') return t('collab.werewolf.badgeLastWords')
    if (pendingAction === 'hunter_shoot') return t('collab.werewolf.badgeHunter')
    return t('collab.werewolf.badgeActing')
  }
  if (phase === 'day_speaking' || phase === 'pk_speaking') return t('collab.game.speakingBadge')
  if (phase === 'day_last_words') return t('collab.werewolf.badgeLastWords')
  if (phase === 'day_hunter') return t('collab.werewolf.badgeHunter')
  if (phase === 'day_voting' || phase === 'pk_voting') return t('collab.game.votingBadge')
  return t('collab.werewolf.badgeNight')
}

export default function WerewolfGamePanel({
  sceneId,
  sessionId,
  participants,
  agents,
  initialConfig,
}: WerewolfGamePanelProps) {
  const { t } = useI18n()
  const [games, setGames] = useState<WerewolfGameView[]>([])
  const [activeGameId, setActiveGameId] = useState<string | null>(null)
  const [activeGame, setActiveGame] = useState<WerewolfGameView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [godView, setGodView] = useState<boolean>(true)
  const [streaming, setStreaming] = useState<StreamingTurnState | null>(null)

  // Human action drafts
  const [textDraft, setTextDraft] = useState('')
  const [selectedTargetId, setSelectedTargetId] = useState<string>('')
  const [voteReason, setVoteReason] = useState('')
  const [witchChoice, setWitchChoice] = useState<'save' | 'poison' | 'pass'>('pass')
  const [submitting, setSubmitting] = useState(false)
  const [rematching, setRematching] = useState(false)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const godViewRef = useRef(godView)
  godViewRef.current = godView
  const lastSeqRef = useRef<number>(0)
  const refreshTimerRef = useRef<number | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef<boolean>(true)

  const agentMap = useMemo(() => {
    const m = new Map<string, Agent>()
    for (const a of agents) m.set(a.id, a)
    return m
  }, [agents])

  const loadRoomGames = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const list = await listWerewolfGames({
        scene_id: sceneId,
        session_id: sessionId,
        limit: 20,
      })
      setGames(list)
      if (list.length > 0) {
        const latest = list[0]
        setActiveGameId(latest.game_id)
        setActiveGame(latest)
        lastSeqRef.current = latest.last_seq || 0
        setGodView(latest.human_mode === 'spectator' || latest.phase === 'finished')
      } else {
        setActiveGameId(null)
        setActiveGame(null)
        lastSeqRef.current = 0
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.werewolf.errLoad'))
    } finally {
      setLoading(false)
    }
  }, [sceneId, sessionId, t])

  useEffect(() => {
    void loadRoomGames()
  }, [loadRoomGames])

  const refreshActiveGame = useCallback(
    async (gid: string, revealOverride?: boolean) => {
      try {
        const revealFlag = revealOverride !== undefined ? revealOverride : godViewRef.current
        const fresh = await getWerewolfGame(gid, revealFlag)
        setActiveGame((prev) => {
          if (prev && prev.game_id !== gid) return prev
          if (
            prev
            && prev.game_id === fresh.game_id
            && prev.last_seq === fresh.last_seq
            && prev.phase === fresh.phase
            && prev.secrets_revealed === fresh.secrets_revealed
            && prev.updated_at === fresh.updated_at
          ) {
            return prev
          }
          return fresh
        })
        setGames((prev) => prev.map((g) => (g.game_id === fresh.game_id ? fresh : g)))
        lastSeqRef.current = Math.max(lastSeqRef.current, fresh.last_seq || 0)
      } catch {
        /* non-fatal transient refresh */
      }
    },
    [],
  )

  const scheduleRefresh = useCallback(
    (gid: string) => {
      if (refreshTimerRef.current !== null) return
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null
        void refreshActiveGame(gid)
      }, 90)
    },
    [refreshActiveGame],
  )

  // Subscribe to `/ws/events` channel `game:<game_id>`
  useEffect(() => {
    if (!activeGameId) return undefined
    setStreaming(null)
    const channel = `game:${activeGameId}`
    const smoothStream = createGameSmoothStream((emitted) => {
      const now = Date.now()
      const normalizedKind = normalizeWerewolfActionKind(emitted.actionKind)
      setStreaming((prev) => {
        if (!prev || prev.playerId !== emitted.playerId) {
          return {
            playerId: emitted.playerId,
            playerName: emitted.playerName,
            seatIndex: emitted.seatIndex,
            actionKind: normalizedKind,
            dayNo: null,
            text: emitted.kind === 'text' ? emitted.text : '',
            thinking: emitted.kind === 'thinking' ? emitted.text : '',
            thinkingStartedAt: emitted.kind === 'thinking' ? now : null,
            thinkingDurationMs: null,
          }
        }
        if (emitted.kind === 'thinking') {
          return {
            ...prev,
            actionKind: normalizedKind,
            thinking: prev.thinking + emitted.text,
            thinkingStartedAt: prev.thinkingStartedAt ?? now,
          }
        }
        const nextDurationMs =
          prev.thinkingDurationMs !== null
            ? prev.thinkingDurationMs
            : prev.thinkingStartedAt !== null
            ? Math.max(1, now - prev.thinkingStartedAt)
            : null
        return {
          ...prev,
          actionKind: normalizedKind,
          text: prev.text + emitted.text,
          thinkingDurationMs: nextDurationMs,
        }
      })
    })

    const unsub = subscribeEventChannel(
      channel,
      (ev: EventPayload) => {
        const evType = typeof ev.type === 'string' ? ev.type : ''
        const seq = typeof ev.seq === 'number' ? ev.seq : (typeof ev.event_id === 'number' ? ev.event_id : null)
        if (seq !== null && seq > lastSeqRef.current) {
          lastSeqRef.current = seq
        }
        const data = (ev.data && typeof ev.data === 'object' ? ev.data : {}) as Record<string, unknown>

        if (evType === 'game.turn_start') {
          smoothStream.reset()
          setStreaming({
            playerId: String(data.player_id || ''),
            playerName: String(data.player_name || ''),
            seatIndex: typeof data.seat_index === 'number' ? data.seat_index : 0,
            actionKind: normalizeWerewolfActionKind(data.action),
            dayNo: typeof data.day_no === 'number' ? data.day_no : null,
            text: '',
            thinking: '',
            thinkingStartedAt: null,
            thinkingDurationMs: null,
          })
          scheduleRefresh(activeGameId)
          return
        }

        if (evType === 'game.streaming') {
          const kind = data.kind === 'thinking' ? 'thinking' : 'text'
          const chunk = String(data.text || '')
          const pid = String(data.player_id || '')
          const pname = String(data.player_name || '')
          const seatIdx = typeof data.seat_index === 'number' ? data.seat_index : 0
          const actionKind = normalizeWerewolfActionKind(data.action_kind)
          if (!chunk) return
          if (kind === 'thinking' && !godViewRef.current) return
          smoothStream.push({
            kind,
            playerId: pid,
            playerName: pname,
            seatIndex: seatIdx,
            actionKind,
            text: chunk,
          })
          return
        }

        if (evType.startsWith('game.')) {
          if (
            evType === 'game.speech'
            || evType === 'game.phase'
            || evType === 'game.dawn'
            || evType === 'game.waiting_human'
            || evType === 'game.finished'
            || evType === 'game.cancelled'
          ) {
            smoothStream.reset()
            setStreaming(null)
          }
          if (evType === 'game.error' && typeof data.error === 'string') {
            setError(t('collab.werewolf.errPhase', { error: data.error }))
          }
          scheduleRefresh(activeGameId)
        }
      },
      {
        getLastEventId: () => lastSeqRef.current || undefined,
      },
    )

    return () => {
      smoothStream.dispose()
      unsub()
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [activeGameId, scheduleRefresh])

  const hasPendingVotes = useMemo(() => {
    if (!activeGame || ['finished', 'cancelled', 'paused'].includes(activeGame.phase)) return false
    const cur = activeGame.days.find((d) => d.day_no === activeGame.day_no)
    if (!cur) return false
    return (
      (cur.vote_voters?.length || 0) > cur.votes.length
      || (cur.pk_vote_voters?.length || 0) > cur.pk_votes.length
    )
  }, [activeGame])

  const hasPendingAiVotes = useMemo(() => {
    if (!activeGame || !hasPendingVotes) return false
    const cur = activeGame.days.find((d) => d.day_no === activeGame.day_no)
    if (!cur) return false
    const check = (voters?: string[], votes?: WerewolfVote[]) => {
      if (!voters || !voters.length) return false
      const done = new Set((votes || []).map((v) => v.voter_id))
      return voters.some((vid) => vid !== '__user__' && !done.has(vid))
    }
    return check(cur.vote_voters, cur.votes) || check(cur.pk_vote_voters, cur.pk_votes)
  }, [activeGame, hasPendingVotes])

  useEffect(() => {
    if (!hasPendingVotes) return undefined
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 100)
    return () => window.clearInterval(id)
  }, [hasPendingVotes])

  // Safety fallback poll every 4s ONLY while AI is actively running
  useEffect(() => {
    if (!activeGameId || !activeGame) return undefined
    if (['finished', 'cancelled', 'paused'].includes(activeGame.phase)) {
      return undefined
    }
    if (activeGame.phase === 'waiting_human' && !hasPendingAiVotes) {
      return undefined
    }
    const timer = window.setInterval(() => {
      void refreshActiveGame(activeGameId)
    }, 4000)
    return () => window.clearInterval(timer)
  }, [activeGameId, activeGame?.phase, hasPendingAiVotes, refreshActiveGame])

  const handleStageScroll = useCallback(() => {
    const el = stageRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    stickToBottomRef.current = distFromBottom <= 24
  }, [])

  const scrollSignal = activeGame
    ? `${activeGame.game_id}:${activeGame.last_seq}:${streaming?.playerId || ''}:${streaming?.actionKind || ''}:${streaming?.thinking.length || 0}:${streaming?.text.length || 0}`
    : ''
  useEffect(() => {
    if (!scrollSignal || !stickToBottomRef.current) return
    const el = stageRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [scrollSignal])

  // Reset human action draft when pending_human changes
  useEffect(() => {
    setSelectedTargetId('')
    setVoteReason('')
    setTextDraft('')
    setWitchChoice('pass')
  }, [activeGame?.pending_human?.action, activeGame?.pending_human?.day_no, activeGame?.game_id])

  const handleToggleGodView = async () => {
    if (!activeGame) return
    const next = !godView
    setGodView(next)
    godViewRef.current = next
    await refreshActiveGame(activeGame.game_id, next)
  }

  const handleSelectHistoryGame = async (gid: string) => {
    const found = games.find((g) => g.game_id === gid)
    setActiveGameId(gid)
    setStreaming(null)
    setError('')
    const nextReveal = found ? (found.human_mode === 'spectator' || found.phase === 'finished') : true
    setGodView(nextReveal)
    godViewRef.current = nextReveal
    await refreshActiveGame(gid, nextReveal)
  }

  const handleStartFreshFromEmpty = async () => {
    setRematching(true)
    setError('')
    try {
      const cfgMode: UndercoverHumanMode =
        initialConfig?.human_mode === 'player' ? 'player' : 'spectator'
      const created = await createWerewolfGame({
        scene_id: sceneId,
        session_id: sessionId,
        participants,
        human_mode: cfgMode,
        wolf_discussion: initialConfig?.wolf_discussion !== false,
        allow_witch_self_save: Boolean(initialConfig?.allow_witch_self_save),
      })
      setGames((prev) => [created, ...prev])
      stickToBottomRef.current = true
      setActiveGameId(created.game_id)
      setActiveGame(created)
      lastSeqRef.current = created.last_seq || 0
      const nextReveal = created.human_mode === 'spectator'
      setGodView(nextReveal)
      godViewRef.current = nextReveal
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.game.errStart'))
    } finally {
      setRematching(false)
    }
  }

  const handleRematch = async () => {
    if (!activeGame) return
    setRematching(true)
    setError('')
    try {
      const nextGame = await rematchWerewolfGame(activeGame.game_id)
      setStreaming(null)
      stickToBottomRef.current = true
      setGames((prev) => [nextGame, ...prev.filter((g) => g.game_id !== nextGame.game_id)])
      setActiveGameId(nextGame.game_id)
      setActiveGame(nextGame)
      lastSeqRef.current = nextGame.last_seq || 0
      const nextReveal = nextGame.human_mode === 'spectator'
      setGodView(nextReveal)
      godViewRef.current = nextReveal
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.game.errRematch'))
    } finally {
      setRematching(false)
    }
  }

  const handlePauseResume = async () => {
    if (!activeGame) return
    setError('')
    try {
      const updated = activeGame.phase === 'paused'
        ? await resumeWerewolfGame(activeGame.game_id, godView)
        : await pauseWerewolfGame(activeGame.game_id, godView)
      setActiveGame(updated)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.game.errAction'))
    }
  }

  const handleStop = async () => {
    if (!activeGame) return
    setError('')
    try {
      const updated = await stopWerewolfGame(activeGame.game_id, godView)
      setStreaming(null)
      setActiveGame(updated)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.game.errStop'))
    }
  }

  const runHumanAction = async (payload: {
    action: string
    content?: string
    target_id?: string | null
    mode?: string
    reason?: string
  }) => {
    if (!activeGame || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const updated = await submitWerewolfAction(activeGame.game_id, payload, godView)
      setActiveGame(updated)
      setTextDraft('')
      setSelectedTargetId('')
      setVoteReason('')
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.werewolf.errSubmit'))
    } finally {
      setSubmitting(false)
    }
  }

  const renderPlayerAvatar = (playerId: string, playerName: string, isHuman: boolean) => {
    if (isHuman) {
      return (
        <span className="ug-avatar-human" title={playerName || t('collab.ui.userName')}>
          <User size={14} strokeWidth={2.1} />
        </span>
      )
    }
    const agent = agentMap.get(playerId)
    return (
      <AgentAvatar
        name={agent?.name || playerName}
        src={getAvatarSrc(agent)}
        avatar={getAvatarFallback(agent, '')}
        fallbackAvatar={playerName.slice(0, 1) || 'A'}
        wrapperClassName="ug-avatar-frame"
        imageClassName="ug-avatar-img"
        plainClassName="ug-avatar-plain"
      />
    )
  }

  if (loading) {
    return (
      <div className="ug-shell ug-center-state">
        <Loader2 size={20} className="ug-spin" />
        <span>{t('collab.werewolf.loading')}</span>
      </div>
    )
  }

  if (!activeGame) {
    return (
      <div className="ug-shell ug-center-state">
        <Moon size={26} style={{ color: 'var(--scene-encounter)' }} />
        <h3>{t('collab.werewolf.readyTitle')}</h3>
        <p>{t('collab.werewolf.readyDesc')}</p>
        {error && <div className="ug-error-banner">{error}</div>}
        <button
          type="button"
          className="ug-primary-btn"
          disabled={rematching}
          onClick={() => { void handleStartFreshFromEmpty() }}
        >
          {rematching ? t('collab.werewolf.dealing') : t('collab.werewolf.dealNow')}
        </button>
      </div>
    )
  }

  const isTerminal = activeGame.phase === 'finished' || activeGame.phase === 'cancelled'
  const isWaitingHuman = activeGame.phase === 'waiting_human'
  const isPaused = activeGame.phase === 'paused'
  const isNightPhase = activeGame.phase.startsWith('night_')
  const sortedPlayers = [...activeGame.players].sort((a, b) => a.seat_index - b.seat_index)
  const hp = activeGame.human_private
  const pending = activeGame.pending_human

  return (
    <div className="ug-shell">
      {/* 顶部状态与操控栏 */}
      <div className="ug-topbar">
        <div className="ug-topbar-left">
          <span
            className={`ug-status-dot${
              isWaitingHuman
                ? ' is-attention'
                : isTerminal
                ? ' is-finished'
                : isPaused
                ? ' is-paused'
                : ' is-live'
            }`}
          />
          <span className="ug-phase-badge ww-phase-badge">
            {isNightPhase ? <Moon size={12.5} /> : <Sun size={12.5} />}
            {t('collab.werewolf.dayPhase', { day: activeGame.day_no, phase: activeGame.phase_label })}
          </span>
          <span className="ug-meta-chip">{activeGame.board_title}</span>
          <span className="ug-meta-chip">
            {activeGame.human_mode === 'player' ? (
              <>
                <UserCheck size={11.5} />
                {t('collab.game.playerMode')}
              </>
            ) : (
              <>
                <Eye size={11.5} />
                {t('collab.game.spectatorMode')}
              </>
            )}
          </span>
          <span className="ug-meta-chip">
            {t('collab.game.aliveCount', { alive: activeGame.alive_count, total: activeGame.total_players })}
          </span>

          {games.length > 1 && (
            <select
              className="ug-history-select"
              aria-label={t('collab.game.historyAria')}
              value={activeGame.game_id}
              onChange={(e) => { void handleSelectHistoryGame(e.target.value) }}
            >
              {games.map((g, idx) => {
                const matchNo = games.length - idx
                const suffix = g.phase === 'finished'
                  ? (g.winner === 'good' ? t('collab.werewolf.goodWinShort') : t('collab.werewolf.wolvesWinShort'))
                  : g.phase_label
                return (
                  <option key={g.game_id} value={g.game_id}>
                    {t('collab.game.historyMatch', { no: matchNo, status: suffix })}
                  </option>
                )
              })}
            </select>
          )}
        </div>

        <div className="ug-topbar-actions">
          {activeGame.phase !== 'finished' && (
            <button
              type="button"
              className={`ug-tool-btn${godView ? ' is-active' : ''}`}
              onClick={() => { void handleToggleGodView() }}
              title={
                godView
                  ? t('collab.werewolf.godViewOnTitle')
                  : t('collab.werewolf.godViewOffTitle')
              }
            >
              {godView ? <Eye size={13} /> : <EyeOff size={13} />}
              <span>{godView ? t('collab.game.godViewOn') : t('collab.game.godViewOff')}</span>
            </button>
          )}

          {!isTerminal && (
            <>
              <button
                type="button"
                className="ug-tool-btn"
                onClick={() => { void handlePauseResume() }}
              >
                {isPaused ? <Play size={13} /> : <Pause size={13} />}
                <span>{isPaused ? t('collab.game.resume') : t('collab.game.pause')}</span>
              </button>
              <button
                type="button"
                className="ug-tool-btn is-danger"
                onClick={() => { void handleStop() }}
                title={t('collab.game.stopTitle')}
              >
                <Square size={12} />
                <span>{t('collab.game.stop')}</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="ug-rematch-btn"
            disabled={rematching}
            onClick={() => { void handleRematch() }}
            title={t('collab.werewolf.rematchTitle')}
          >
            <RotateCcw size={13} />
            <span>{rematching ? t('collab.werewolf.shuffling') : t('collab.game.rematch')}</span>
          </button>
        </div>
      </div>

      {/* 身份与板子提示栏 */}
      <div className={`ug-word-banner${activeGame.secrets_revealed ? ' is-revealed' : ''}`}>
        {hp && !activeGame.secrets_revealed ? (
          <div className="ug-word-duel">
            <div className={`ug-word-pill ${hp.role === 'wolf' ? 'is-undercover' : 'is-mine'}`}>
              <Shield size={13} />
              <span className="ug-word-label">{t('collab.werewolf.yourRole')}</span>
              <strong>{hp.role_label}</strong>
            </div>
            {hp.role === 'wolf' && hp.teammates && hp.teammates.length > 0 && (
              <span className="ug-word-pill is-undercover">
                <span className="ug-word-label">{t('collab.werewolf.wolfTeammates')}</span>
                <strong>
                  {hp.teammates.map((tm) => `${String(tm.seat_index + 1).padStart(2, '0')} ${tm.name}`).join(' · ')}
                </strong>
              </span>
            )}
            {hp.role === 'witch' && (
              <span className="ug-word-note">
                {t('collab.werewolf.witchPotions', {
                  antidote: hp.antidote_available ? t('collab.werewolf.potionAvailable') : t('collab.werewolf.potionUsed'),
                  poison: hp.poison_available ? t('collab.werewolf.potionAvailable') : t('collab.werewolf.potionUsed'),
                })}
              </span>
            )}
            {hp.role === 'seer' && hp.inspections && hp.inspections.length > 0 && (
              <span className="ug-word-note">
                {t('collab.werewolf.seerInspections')}
                {hp.inspections
                  .map((i) => `${String(i.seat_index + 1).padStart(2, '0')}${i.target_name}(${i.result === 'wolf' ? t('collab.werewolf.wolfShort') : t('collab.werewolf.goodShort')})`)
                  .join(' · ')}
              </span>
            )}
            <span className="ug-word-note">{hp.role_tip}</span>
          </div>
        ) : activeGame.secrets_revealed ? (
          <div className="ug-word-duel">
            <span className="ug-word-pill is-undercover">
              <span className="ug-word-label">{t('collab.werewolf.campWolves')}</span>
              <strong>{t('collab.werewolf.wolvesCount', { count: activeGame.board_summary.wolves })}</strong>
            </span>
            <span className="ug-word-pill is-civilian">
              <span className="ug-word-label">{t('collab.werewolf.campGood')}</span>
              <strong>
                {t('collab.werewolf.goodComposition', {
                  villagers: activeGame.board_summary.villagers,
                  gods: activeGame.board_summary.gods.join(' / '),
                })}
              </strong>
            </span>
            <span className="ug-word-note">{t('collab.werewolf.godViewHint')}</span>
          </div>
        ) : (
          <div className="ug-word-duel">
            <span className="ug-word-note">
              {t('collab.werewolf.blindHint')}
            </span>
          </div>
        )}
      </div>

      {/* 玩家席位条（沿用高级等宽网格与左侧等宽编号） */}
      <div className="ug-seats-strip" aria-label={t('collab.game.seatsAria')}>
        {sortedPlayers.map((p: WerewolfPlayer) => {
          const isActing = activeGame.current_actor_id === p.id && !isTerminal
          const seatCode = String(p.seat_index + 1).padStart(2, '0')
          const hasTags = Boolean(p.role_label || p.death_cause_label)
          return (
            <div
              key={p.id}
              className={`ug-seat-card${p.alive ? '' : ' is-out'}${isActing ? ' is-speaking' : ''}${p.is_human ? ' is-human' : ''}`}
            >
              <span className="ug-seat-index" aria-label={t('collab.game.seatAria', { seat: p.seat_index + 1 })}>
                {seatCode}
              </span>
              <div className="ug-seat-avatar-wrap">
                {renderPlayerAvatar(p.id, p.name, p.is_human)}
              </div>
              <div className="ug-seat-info">
                <div className="ug-seat-name-row">
                  <span className="ug-seat-name" title={p.name}>{p.name}</span>
                  {isActing && (
                    <span className="ug-speaking-badge">
                      <span className="ug-speaking-dot" aria-hidden="true" />
                      {activeBadgeText(activeGame.phase, t, pending?.action)}
                    </span>
                  )}
                  {!p.alive && <span className="ug-out-badge">{t('collab.game.outBadge')}</span>}
                </div>
                {hasTags && (
                  <div className="ug-seat-tags">
                    {p.role_label && (
                      <span className={`ug-role-tag ${getRoleTagClass(p.role)}`}>
                        {p.role_label}
                      </span>
                    )}
                    {p.death_cause_label && (
                      <span className="ug-secret-chip">{p.death_cause_label}</span>
                    )}
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {error && (
        <div className="ug-error-banner" role="alert">
          <AlertTriangle size={14} />
          <span>{error}</span>
        </div>
      )}

      {/* 主舞台时间线 */}
      <div
        className="ug-stage"
        ref={stageRef}
        onScroll={handleStageScroll}
        onWheel={(e) => {
          if (e.deltaY < 0) stickToBottomRef.current = false
        }}
      >
        {activeGame.days.map((day: WerewolfDayRecord) => {
          const isCurrentDay = day.day_no === activeGame.day_no
          const abstainLabel = t('collab.werewolf.abstain')
          const voteSummary = summarizeVoteCounts(day.votes, abstainLabel)
          const pkVoteSummary = summarizeVoteCounts(day.pk_votes, abstainLabel)
          const showLiveStream =
            isCurrentDay
            && !isTerminal
            && streaming !== null
            && (!streaming.dayNo || streaming.dayNo === day.day_no)
            && Boolean(streaming.text || streaming.thinking || streaming.playerName)
          const nightInfo = day.night_info
          const hasNightRecords = Boolean(
            nightInfo && (
              nightInfo.guard_note
              || nightInfo.guard_target_name
              || (nightInfo.wolf_chats && nightInfo.wolf_chats.length > 0)
              || nightInfo.wolf_kill_name
              || nightInfo.witch_mode
              || nightInfo.seer_target_name
            ),
          )
          // 按真实时间线拆分「天亮倒牌（首夜死者）」与「白天放逐（投票后）」的猎人开枪 / 遗言，
          // 防止放逐遗言在投票框上方流式展开、落盘后又跳到当天发言最顶部。
          const nightDeathIds = new Set(day.night_deaths.map((d) => d.player_id))
          const isPostVoteEvent = (playerId: string) => {
            if (day.exiled_id && playerId === day.exiled_id) return true
            if (nightDeathIds.has(playerId)) return false
            return Boolean(day.outcome_note || day.votes.length > 0 || day.pk_votes.length > 0)
          }
          const dawnHunterShots = day.hunter_shots.filter((hs) => !isPostVoteEvent(hs.hunter_id))
          const exileHunterShots = day.hunter_shots.filter((hs) => isPostVoteEvent(hs.hunter_id))
          const dawnLastWords = day.last_words.filter((lw) => !isPostVoteEvent(lw.player_id))
          const exileLastWords = day.last_words.filter((lw) => isPostVoteEvent(lw.player_id))

          const showLiveWolfChat = showLiveStream && streaming?.actionKind === 'wolf_chat'
          const showLiveLastWords = showLiveStream && streaming?.actionKind === 'last_words'
          const isExileLastWordsStream = Boolean(
            showLiveLastWords
            && streaming
            && (
              isPostVoteEvent(streaming.playerId)
              || day.speeches.length > 0
            ),
          )
          const showLiveDawnLastWords = showLiveLastWords && !isExileLastWordsStream
          const showLiveExileLastWords = showLiveLastWords && isExileLastWordsStream
          const showLiveDaySpeech = showLiveStream && streaming?.actionKind === 'day_speech'
          const showLivePkSpeech = showLiveStream && streaming?.actionKind === 'pk_speech'

          const renderLastWordCard = (lw: WerewolfSpeech) => {
            const player = activeGame.players.find((p) => p.id === lw.player_id)
            return (
              <div key={lw.id} className="ug-speech-card ww-last-words">
                <div className="ug-speech-avatar">
                  {renderPlayerAvatar(lw.player_id, lw.player_name, Boolean(player?.is_human))}
                </div>
                <div className="ug-speech-body">
                  <div className="ug-speech-head">
                    <span className="ug-speech-seat">{String(lw.seat_index + 1).padStart(2, '0')}</span>
                    <span className="ug-speech-name">{lw.player_name}</span>
                    <span className="ww-lw-tag">{t('collab.werewolf.lastWordsTag')}</span>
                    {activeGame.secrets_revealed && player?.role_label && (
                      <span className={`ug-role-tag ${getRoleTagClass(player.role)}`}>
                        {player.role_label}
                      </span>
                    )}
                    {(Boolean(lw.duration_ms && lw.duration_ms > 0) || lw.model) && (
                      <span className="ug-speech-meta">
                        {lw.duration_ms && lw.duration_ms > 0 ? formatDurationSec(lw.duration_ms) : ''}
                        {lw.duration_ms && lw.duration_ms > 0 && lw.model ? ' · ' : ''}
                        {lw.model || ''}
                      </span>
                    )}
                  </div>
                  {lw.thinking && activeGame.secrets_revealed && (
                    <GameThinkingBlock content={lw.thinking} />
                  )}
                  <div className="ug-speech-text">{lw.content}</div>
                </div>
              </div>
            )
          }

          const renderLiveCard = (badgeLabel: string, extraClassName = '', waitingText = t('collab.werewolf.thinkingWaiting')) => {
            if (!streaming) return null
            const livePlayer = activeGame.players.find((p) => p.id === streaming.playerId)
            return (
              <div className={`ug-speech-card is-streaming${extraClassName ? ` ${extraClassName}` : ''}`}>
                <div className="ug-speech-avatar">
                  {renderPlayerAvatar(streaming.playerId, streaming.playerName, false)}
                </div>
                <div className="ug-speech-body">
                  <div className="ug-speech-head">
                    <span className="ug-speech-seat">{String(streaming.seatIndex + 1).padStart(2, '0')}</span>
                    <span className="ug-speech-name">{streaming.playerName}</span>
                    <span className={extraClassName.includes('is-pk') ? 'ug-pk-tag' : 'ug-speaking-badge'}>
                      {!extraClassName.includes('is-pk') && <span className="ug-speaking-dot" aria-hidden="true" />}
                      {badgeLabel}
                    </span>
                    {activeGame.secrets_revealed && livePlayer?.role_label && (
                      <span className={`ug-role-tag ${getRoleTagClass(livePlayer.role)}`}>
                        {livePlayer.role_label}
                      </span>
                    )}
                  </div>
                  {streaming.thinking && godView && (
                    <GameThinkingBlock
                      content={streaming.thinking}
                      streaming={!streaming.text}
                      durationMs={streaming.thinkingDurationMs}
                    />
                  )}
                  {streaming.text ? (
                    <div className="ug-speech-text">
                      {streaming.text}
                      <span className="ug-caret" />
                    </div>
                  ) : !(streaming.thinking && godView) ? (
                    <div className="ug-speech-waiting">
                      <span className="agent-shimmer-text">{waitingText}</span>
                    </div>
                  ) : null}
                </div>
              </div>
            )
          }

          return (
            <section key={day.day_no} className="ug-round-section">
              <div className="ug-round-divider">
                <span>{t('collab.werewolf.dayDivider', { day: day.day_no })}</span>
              </div>

              {/* 夜间暗箱记录（仅上帝视角 / 终局 / 对应角色私密信息可见） */}
              {hasNightRecords && nightInfo && (
                <div className="ww-night-box">
                  <div className="ww-night-head">
                    <Moon size={13} />
                    <span>{t('collab.werewolf.nightHead', { day: day.day_no })}</span>
                    {nightInfo.milk_pierced && (
                      <span className="ww-milk-badge">{t('collab.werewolf.milkPierced')}</span>
                    )}
                  </div>
                  <div className="ww-night-rows">
                    {(nightInfo.guard_note || nightInfo.guard_target_name) && (
                      <div className="ww-night-row">
                        <span className="ww-night-tag is-guard">{t('collab.werewolf.roleGuard')}</span>
                        <span>{nightInfo.guard_note || t('collab.werewolf.guardAction', { target: nightInfo.guard_target_name || '' })}</span>
                      </div>
                    )}
                    {nightInfo.wolf_chats && nightInfo.wolf_chats.length > 0 && (
                      <div className="ww-wolf-chat-block">
                        <div className="ww-night-row">
                          <span className="ww-night-tag is-wolf">{t('collab.werewolf.wolfChatTag')}</span>
                          <span className="ug-muted">{t('collab.werewolf.wolfChatChannel')}</span>
                        </div>
                        <div className="ww-wolf-chat-list">
                          {nightInfo.wolf_chats.map((wc: WerewolfSpeech) => (
                            <div key={wc.id} className="ww-wolf-chat-item">
                              <span className="ug-speech-seat">{String(wc.seat_index + 1).padStart(2, '0')}</span>
                              <strong>{wc.player_name}：</strong>
                              <span>{wc.content}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {nightInfo.wolf_kill_name && (
                      <div className="ww-night-row">
                        <span className="ww-night-tag is-wolf">{t('collab.werewolf.wolfKillTag')}</span>
                        <span>{t('collab.werewolf.wolfKillLocked')}<strong>{nightInfo.wolf_kill_name}</strong></span>
                      </div>
                    )}
                    {nightInfo.witch_mode && (
                      <div className="ww-night-row">
                        <span className="ww-night-tag is-witch">{t('collab.werewolf.roleWitch')}</span>
                        <span>
                          {nightInfo.witch_note
                            || (nightInfo.witch_mode === 'save'
                              ? t('collab.werewolf.witchSaved', { target: nightInfo.witch_target_name || '' })
                              : nightInfo.witch_mode === 'poison'
                              ? t('collab.werewolf.witchPoisoned', { target: nightInfo.witch_target_name || '' })
                              : t('collab.werewolf.witchPassed'))}
                        </span>
                      </div>
                    )}
                    {nightInfo.seer_target_name && (
                      <div className="ww-night-row">
                        <span className="ww-night-tag is-seer">{t('collab.werewolf.roleSeer')}</span>
                        <span>
                          {t('collab.werewolf.seerCheck')}<strong>{nightInfo.seer_target_name}</strong> →{' '}
                          <strong className={nightInfo.seer_result === 'wolf' ? 'ww-text-wolf' : 'ww-text-good'}>
                            {nightInfo.seer_result === 'wolf' ? t('collab.werewolf.seerWolf') : t('collab.werewolf.seerGood')}
                          </strong>
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 正在入夜推进提示（当夜尚未结束且无暗箱记录展示时） */}
              {!day.night_resolved && isCurrentDay && !isTerminal && !hasNightRecords && (
                <div className="ww-dawn-banner is-night">
                  <Moon size={14} />
                  <span>{t('collab.werewolf.nightBanner', { phase: activeGame.phase_label })}</span>
                </div>
              )}

              {/* 夜间狼队密谋实时流式 */}
              {showLiveWolfChat && (
                <div className="ug-speech-list">
                  {renderLiveCard(t('collab.werewolf.liveWolfChat'), '', t('collab.werewolf.liveWolfChatWaiting'))}
                </div>
              )}

              {/* 天亮播报 */}
              {day.dawn_announcement && (
                <div className="ww-dawn-banner">
                  <Sun size={14} />
                  <span>{day.dawn_announcement}</span>
                </div>
              )}

              {/* 首夜倒牌触发的猎人开枪宣告 */}
              {dawnHunterShots.map((hs, idx) => (
                <div key={`hs-dawn-${day.day_no}-${idx}`} className="ww-hunter-banner">
                  <Crosshair size={14} />
                  <span>{hs.note}</span>
                </div>
              ))}

              {/* 首夜死者遗言（天亮后、白天发言前） */}
              {(dawnLastWords.length > 0 || showLiveDawnLastWords) && (
                <div className="ug-speech-list">
                  {dawnLastWords.map(renderLastWordCard)}
                  {showLiveDawnLastWords && renderLiveCard(
                    t('collab.werewolf.liveLastWords'),
                    'ww-last-words',
                    t('collab.werewolf.liveLastWordsWaiting'),
                  )}
                </div>
              )}

              {/* 白天发言 */}
              {(day.speeches.length > 0 || showLiveDaySpeech) && (
                <div className="ug-speech-list">
                  {day.speeches.map((sp: WerewolfSpeech) => {
                    const player = activeGame.players.find((p) => p.id === sp.player_id)
                    return (
                      <div
                        key={sp.id}
                        className={`ug-speech-card${player?.is_human ? ' is-human' : ''}`}
                      >
                        <div className="ug-speech-avatar">
                          {renderPlayerAvatar(sp.player_id, sp.player_name, Boolean(player?.is_human))}
                        </div>
                        <div className="ug-speech-body">
                          <div className="ug-speech-head">
                            <span className="ug-speech-seat">{String(sp.seat_index + 1).padStart(2, '0')}</span>
                            <span className="ug-speech-name">{sp.player_name}</span>
                            {activeGame.secrets_revealed && player?.role_label && (
                              <span className={`ug-role-tag ${getRoleTagClass(player.role)}`}>
                                {player.role_label}
                              </span>
                            )}
                            {(Boolean(sp.duration_ms && sp.duration_ms > 0) || sp.model) && (
                              <span className="ug-speech-meta">
                                {sp.duration_ms && sp.duration_ms > 0 ? formatDurationSec(sp.duration_ms) : ''}
                                {sp.duration_ms && sp.duration_ms > 0 && sp.model ? ' · ' : ''}
                                {sp.model || ''}
                              </span>
                            )}
                          </div>
                          {sp.thinking && activeGame.secrets_revealed && (
                            <GameThinkingBlock content={sp.thinking} />
                          )}
                          <div className="ug-speech-text">{sp.content}</div>
                        </div>
                      </div>
                    )
                  })}

                  {/* 正在实时流式白天发言的 AI */}
                  {showLiveDaySpeech && renderLiveCard(t('collab.werewolf.liveDaySpeech'))}
                </div>
              )}

              {/* 白天放逐投票（即时亮牌 / 秘密封票 + 实时读秒与模型耗时） */}
              {(day.votes.length > 0 || (day.vote_voters && day.vote_voters.length > 0)) && (() => {
                const voterIds = (day.vote_voters && day.vote_voters.length > 0)
                  ? day.vote_voters
                  : day.votes.map((v) => v.voter_id)
                const voteByVoter = new Map(day.votes.map((v) => [v.voter_id, v]))
                const startedMs = day.vote_started_at ? day.vote_started_at * 1000 : nowMs
                const elapsedMs = Math.max(0, nowMs - startedMs)
                return (
                  <div className="ug-votes-box">
                    <div className="ug-votes-head">
                      <span className="ug-votes-title">
                        <Vote size={13} />
                        {day.votes.length < voterIds.length
                          ? t('collab.werewolf.votesTitlePending')
                          : t('collab.werewolf.votesTitleFinal')}
                        {day.votes.length < voterIds.length && (
                          <span className="ug-vote-progress-pill">
                            {t('collab.game.votesProgress', { done: day.votes.length, total: voterIds.length })}
                          </span>
                        )}
                      </span>
                      <div className="ug-votes-tally">
                        {voteSummary.map((tally) => (
                          <span key={tally.key} className="ug-tally-chip">
                            {tally.label} <strong>{t('collab.game.voteCount', { count: tally.count })}</strong>
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="ug-votes-grid">
                      {voterIds.map((vid, idx) => {
                        const v = voteByVoter.get(vid)
                        const pl = activeGame.players.find((p) => p.id === vid)
                        const seatPrefix = pl ? String(pl.seat_index + 1).padStart(2, '0') : ''
                        const modelLabel = v?.model || pl?.model || (pl?.is_human ? t('collab.game.selfModel') : null)
                        if (v) {
                          const durMs = v.duration_ms || 0
                          return (
                            <div key={`${vid}-${idx}`} className="ug-vote-item">
                              <div className="ug-vote-line">
                                <span className="ug-vote-voter">
                                  {String(v.voter_seat + 1).padStart(2, '0')} {v.voter_name}
                                </span>
                                {v.sealed ? (
                                  <span className="ug-vote-sealed-badge">{t('collab.werewolf.voteSealed')}</span>
                                ) : (
                                  <>
                                    <span className="ug-vote-arrow">→</span>
                                    <span className={v.target_id ? 'ug-vote-target' : 'ug-muted'}>
                                      {v.target_id
                                        ? `${String((v.target_seat ?? 0) + 1).padStart(2, '0')} ${v.target_name}`
                                        : abstainLabel}
                                    </span>
                                  </>
                                )}
                              </div>
                              {!v.sealed && v.reason && <div className="ug-vote-reason">{v.reason}</div>}
                              {(durMs > 0 || modelLabel) && (
                                <div className="ug-vote-meta">
                                  {durMs > 0 && (
                                    <span className={`ug-latency-chip ${getLatencyTier(durMs)}`}>
                                      <Clock size={10} />
                                      {formatDurationSec(durMs)}
                                    </span>
                                  )}
                                  {modelLabel && <span className="ug-model-chip">{modelLabel}</span>}
                                </div>
                              )}
                            </div>
                          )
                        }
                        return (
                          <div key={`pending-${vid}-${idx}`} className="ug-vote-item is-pending">
                            <div className="ug-vote-line">
                              <span className="ug-vote-voter">
                                {seatPrefix ? `${seatPrefix} ` : ''}{pl?.name || vid}
                              </span>
                              <span className="ug-vote-pending-state">
                                <span className="ug-speaking-dot" aria-hidden="true" />
                                {pl?.is_human ? t('collab.game.waitingYourVote') : t('collab.game.thinkingStatus')}
                              </span>
                            </div>
                            <div className="ug-vote-meta">
                              <span className={`ug-latency-chip is-live ${getLatencyTier(elapsedMs)}`}>
                                <Clock size={10} />
                                {formatDurationSec(elapsedMs)}
                              </span>
                              {modelLabel && <span className="ug-model-chip">{modelLabel}</span>}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })()}

              {/* 平票 PK */}
              {(day.pk_candidates.length > 0 || showLivePkSpeech) && (
                <div className="ug-pk-box">
                  <div className="ug-pk-head">
                    <Swords size={13.5} />
                    <span>
                      {day.pk_candidates.length > 0
                        ? t('collab.game.pkHeadWithCandidates', {
                            candidates: day.pk_candidates
                              .map((pid) => {
                                const pl = activeGame.players.find((p) => p.id === pid)
                                return pl ? `${String(pl.seat_index + 1).padStart(2, '0')} ${pl.name}` : pid
                              })
                              .join(' vs '),
                          })
                        : t('collab.game.pkHead')}
                    </span>
                  </div>
                  {(day.pk_speeches.length > 0 || showLivePkSpeech) && (
                    <div className="ug-speech-list is-pk">
                      {day.pk_speeches.map((sp) => {
                        const player = activeGame.players.find((p) => p.id === sp.player_id)
                        return (
                          <div key={sp.id} className="ug-speech-card is-pk">
                            <div className="ug-speech-avatar">
                              {renderPlayerAvatar(sp.player_id, sp.player_name, Boolean(player?.is_human))}
                            </div>
                            <div className="ug-speech-body">
                              <div className="ug-speech-head">
                                <span className="ug-speech-seat">{String(sp.seat_index + 1).padStart(2, '0')}</span>
                                <span className="ug-speech-name">{sp.player_name}</span>
                                <span className="ug-pk-tag">{t('collab.game.pkTag')}</span>
                              </div>
                              {sp.thinking && activeGame.secrets_revealed && (
                                <GameThinkingBlock content={sp.thinking} />
                              )}
                              <div className="ug-speech-text">{sp.content}</div>
                            </div>
                          </div>
                        )
                      })}
                      {showLivePkSpeech && renderLiveCard(t('collab.game.pkLiveBadge'), 'is-pk', t('collab.game.pkWaiting'))}
                    </div>
                  )}
                  {(day.pk_votes.length > 0 || (day.pk_vote_voters && day.pk_vote_voters.length > 0)) && (() => {
                    const pkVoterIds = (day.pk_vote_voters && day.pk_vote_voters.length > 0)
                      ? day.pk_vote_voters
                      : day.pk_votes.map((v) => v.voter_id)
                    const pkVoteByVoter = new Map(day.pk_votes.map((v) => [v.voter_id, v]))
                    const pkStartedMs = day.pk_vote_started_at ? day.pk_vote_started_at * 1000 : nowMs
                    const pkElapsedMs = Math.max(0, nowMs - pkStartedMs)
                    return (
                      <div className="ug-votes-box is-pk">
                        <div className="ug-votes-head">
                          <span className="ug-votes-title">
                            {t('collab.game.pkSecondVote')}
                            {day.pk_votes.length < pkVoterIds.length && (
                              <span className="ug-vote-progress-pill">
                                {t('collab.game.votesProgress', { done: day.pk_votes.length, total: pkVoterIds.length })}
                              </span>
                            )}
                          </span>
                          <div className="ug-votes-tally">
                            {pkVoteSummary.map((tally) => (
                              <span key={tally.key} className="ug-tally-chip">
                                {tally.label} <strong>{t('collab.game.voteCount', { count: tally.count })}</strong>
                              </span>
                            ))}
                          </div>
                        </div>
                        <div className="ug-votes-grid">
                          {pkVoterIds.map((vid, idx) => {
                            const v = pkVoteByVoter.get(vid)
                            const pl = activeGame.players.find((p) => p.id === vid)
                            const seatPrefix = pl ? String(pl.seat_index + 1).padStart(2, '0') : ''
                            const modelLabel = v?.model || pl?.model || (pl?.is_human ? t('collab.game.selfModel') : null)
                            if (v) {
                              const durMs = v.duration_ms || 0
                              return (
                                <div key={`pk-${vid}-${idx}`} className="ug-vote-item">
                                  <div className="ug-vote-line">
                                    <span className="ug-vote-voter">
                                      {String(v.voter_seat + 1).padStart(2, '0')} {v.voter_name}
                                    </span>
                                    {v.sealed ? (
                                      <span className="ug-vote-sealed-badge">{t('collab.werewolf.voteSealed')}</span>
                                    ) : (
                                      <>
                                        <span className="ug-vote-arrow">→</span>
                                        <span className={v.target_id ? 'ug-vote-target' : 'ug-muted'}>
                                          {v.target_id
                                            ? `${String((v.target_seat ?? 0) + 1).padStart(2, '0')} ${v.target_name}`
                                            : abstainLabel}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                  {!v.sealed && v.reason && <div className="ug-vote-reason">{v.reason}</div>}
                                  {(durMs > 0 || modelLabel) && (
                                    <div className="ug-vote-meta">
                                      {durMs > 0 && (
                                        <span className={`ug-latency-chip ${getLatencyTier(durMs)}`}>
                                          <Clock size={10} />
                                          {formatDurationSec(durMs)}
                                        </span>
                                      )}
                                      {modelLabel && <span className="ug-model-chip">{modelLabel}</span>}
                                    </div>
                                  )}
                                </div>
                              )
                            }
                            return (
                              <div key={`pk-pending-${vid}-${idx}`} className="ug-vote-item is-pending">
                                <div className="ug-vote-line">
                                  <span className="ug-vote-voter">
                                    {seatPrefix ? `${seatPrefix} ` : ''}{pl?.name || vid}
                                  </span>
                                  <span className="ug-vote-pending-state">
                                    <span className="ug-speaking-dot" aria-hidden="true" />
                                    {pl?.is_human ? t('collab.game.waitingYourVote') : t('collab.game.thinkingStatus')}
                                  </span>
                                </div>
                                <div className="ug-vote-meta">
                                  <span className={`ug-latency-chip is-live ${getLatencyTier(pkElapsedMs)}`}>
                                    <Clock size={10} />
                                    {formatDurationSec(pkElapsedMs)}
                                  </span>
                                  {modelLabel && <span className="ug-model-chip">{modelLabel}</span>}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })()}
                </div>
              )}

              {/* 白天放逐裁决 */}
              {day.outcome_note && (
                <div className="ug-outcome-banner">
                  <Gavel size={14} />
                  <span>{day.outcome_note}</span>
                </div>
              )}

              {/* 放逐出局触发的猎人开枪宣告 */}
              {exileHunterShots.map((hs, idx) => (
                <div key={`hs-exile-${day.day_no}-${idx}`} className="ww-hunter-banner">
                  <Crosshair size={14} />
                  <span>{hs.note}</span>
                </div>
              ))}

              {/* 放逐者遗言（严格位于投票公布与放逐裁决下方，流式与落盘原位衔接零跳动） */}
              {(exileLastWords.length > 0 || showLiveExileLastWords) && (
                <div className="ug-speech-list">
                  {exileLastWords.map(renderLastWordCard)}
                  {showLiveExileLastWords && renderLiveCard(
                    t('collab.werewolf.liveLastWords'),
                    'ww-last-words',
                    t('collab.werewolf.liveLastWordsWaiting'),
                  )}
                </div>
              )}
            </section>
          )
        })}

        {/* 终局结算卡 */}
        {activeGame.phase === 'finished' && (
          <div className={`ug-victory-card ${activeGame.winner === 'wolves' ? 'is-undercover' : 'is-civilian'}`}>
            <div className="ug-victory-head">
              <Crown size={20} />
              <h4>
                {activeGame.winner === 'good'
                  ? t('collab.werewolf.victoryGood')
                  : t('collab.werewolf.victoryWolves')}
              </h4>
            </div>
            <p className="ug-victory-reason">{activeGame.win_reason}</p>
            <div className="ug-victory-roster">
              {sortedPlayers.map((p) => (
                <span key={p.id} className={`ug-victory-chip ${getRoleTagClass(p.role)}`}>
                  <span className="ug-speech-seat">{String(p.seat_index + 1).padStart(2, '0')}</span>
                  <strong>{p.name}</strong>
                  <span>{p.role_label || t('collab.game.civilianFallback')}</span>
                </span>
              ))}
            </div>
            <div className="ug-victory-actions">
              <button
                type="button"
                className="ug-primary-btn"
                disabled={rematching}
                onClick={() => { void handleRematch() }}
              >
                <RotateCcw size={14} />
                <span>
                  {rematching ? t('collab.werewolf.victoryRematching') : t('collab.werewolf.victoryRematch')}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 底部人类互动操作台（覆盖夜间技能 + 白天发言 + 投票 + 遗言 + 猎人开枪） */}
      {activeGame.human_mode === 'player' && pending && !isTerminal && (
        <div className="ug-human-dock">
          {(pending.action === 'speech' || pending.action === 'last_words' || pending.action === 'wolf_chat') && (
            <div className="ug-human-speech-form">
              <div className="ug-human-prompt">
                <MessageSquare size={14} />
                <span>{pending.prompt}</span>
              </div>
              <div className="ug-human-input-row">
                <input
                  type="text"
                  className="ug-human-input"
                  value={textDraft}
                  disabled={submitting}
                  onChange={(e) => setTextDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && textDraft.trim()) {
                      e.preventDefault()
                      void runHumanAction({ action: pending.action, content: textDraft.trim() })
                    }
                  }}
                  placeholder={
                    pending.action === 'wolf_chat'
                      ? t('collab.werewolf.placeholderWolfChat')
                      : pending.action === 'last_words'
                      ? t('collab.werewolf.placeholderLastWords')
                      : t('collab.werewolf.placeholderDaySpeech')
                  }
                  autoFocus
                />
                {pending.allow_skip && (
                  <button
                    type="button"
                    className="ug-tool-btn"
                    disabled={submitting}
                    onClick={() => { void runHumanAction({ action: pending.action, content: '' }) }}
                  >
                    {t('collab.werewolf.skip')}
                  </button>
                )}
                <button
                  type="button"
                  className="ug-primary-btn"
                  disabled={submitting || !textDraft.trim()}
                  onClick={() => { void runHumanAction({ action: pending.action, content: textDraft.trim() }) }}
                >
                  <Send size={13.5} />
                  <span>{submitting ? t('collab.game.submitting') : t('collab.ui.sendLabel')}</span>
                </button>
              </div>
            </div>
          )}

          {pending.action === 'witch' && (
            <div className="ug-human-vote-form">
              <div className="ug-human-prompt">
                <FlaskConical size={14} />
                <span>{pending.prompt}</span>
              </div>
              <div className="ug-vote-candidates">
                {pending.can_save && (
                  <button
                    type="button"
                    className={`ug-cand-btn${witchChoice === 'save' ? ' is-selected' : ''}`}
                    onClick={() => { setWitchChoice('save'); setSelectedTargetId('') }}
                  >
                    {t('collab.werewolf.witchSaveBtn', {
                      target: pending.tonight_victim
                        ? t('collab.werewolf.seatPlayer', {
                            seat: pending.tonight_victim.seat_index + 1,
                            name: pending.tonight_victim.name,
                          })
                        : t('collab.werewolf.tonightVictimFallback'),
                    })}
                  </button>
                )}
                {pending.can_poison && (
                  <button
                    type="button"
                    className={`ug-cand-btn${witchChoice === 'poison' ? ' is-selected' : ''}`}
                    onClick={() => setWitchChoice('poison')}
                  >
                    {t('collab.werewolf.witchPoisonBtn')}
                  </button>
                )}
                <button
                  type="button"
                  className={`ug-cand-btn${witchChoice === 'pass' ? ' is-selected' : ''}`}
                  onClick={() => { setWitchChoice('pass'); setSelectedTargetId('') }}
                >
                  {t('collab.werewolf.witchPassBtn')}
                </button>
              </div>
              {witchChoice === 'poison' && pending.can_poison && (
                <div className="ug-vote-candidates">
                  {pending.candidates.map((cand) => (
                    <button
                      key={cand.id}
                      type="button"
                      className={`ug-cand-btn${selectedTargetId === cand.id ? ' is-selected' : ''}`}
                      onClick={() => setSelectedTargetId(cand.id)}
                    >
                      <span className="ug-speech-seat">{String(cand.seat_index + 1).padStart(2, '0')}</span>
                      <span>{cand.name}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="ug-human-input-row" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="ug-primary-btn"
                  disabled={submitting || (witchChoice === 'poison' && !selectedTargetId)}
                  onClick={() => {
                    void runHumanAction({
                      action: 'witch',
                      mode: witchChoice,
                      target_id: witchChoice === 'poison' ? selectedTargetId : null,
                    })
                  }}
                >
                  <span>{submitting ? t('collab.werewolf.settling') : t('collab.werewolf.confirmWitch')}</span>
                </button>
              </div>
            </div>
          )}

          {(pending.action === 'guard'
            || pending.action === 'wolf_kill'
            || pending.action === 'seer'
            || pending.action === 'hunter_shoot'
            || pending.action === 'vote') && (
            <div className="ug-human-vote-form">
              <div className="ug-human-prompt">
                {pending.action === 'vote' ? <Vote size={14} /> : <Crosshair size={14} />}
                <span>{pending.prompt}</span>
              </div>
              <div className="ug-vote-candidates">
                {pending.candidates.map((cand) => {
                  const selected = selectedTargetId === cand.id
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      className={`ug-cand-btn${selected ? ' is-selected' : ''}`}
                      onClick={() => setSelectedTargetId(cand.id)}
                    >
                      <span className="ug-speech-seat">{String(cand.seat_index + 1).padStart(2, '0')}</span>
                      <span className="ug-cand-avatar">
                        {renderPlayerAvatar(cand.id, cand.name, false)}
                      </span>
                      <span>{cand.name}</span>
                    </button>
                  )
                })}
                {pending.allow_skip && (
                  <button
                    type="button"
                    className={`ug-cand-btn${selectedTargetId === '__skip__' ? ' is-selected' : ''}`}
                    onClick={() => setSelectedTargetId('__skip__')}
                  >
                    {pending.action === 'vote'
                      ? t('collab.werewolf.abstain')
                      : pending.action === 'guard'
                      ? t('collab.werewolf.skipGuard')
                      : pending.action === 'wolf_kill'
                      ? t('collab.werewolf.skipWolfKill')
                      : t('collab.werewolf.skipHunter')}
                  </button>
                )}
              </div>
              <div className="ug-human-input-row">
                {pending.action === 'vote' && (
                  <input
                    type="text"
                    className="ug-human-input"
                    value={voteReason}
                    disabled={submitting}
                    onChange={(e) => setVoteReason(e.target.value)}
                    placeholder={t('collab.werewolf.voteReasonPlaceholder')}
                  />
                )}
                <button
                  type="button"
                  className="ug-primary-btn"
                  disabled={submitting || !selectedTargetId}
                  onClick={() => {
                    const tid = selectedTargetId === '__skip__' ? null : selectedTargetId
                    void runHumanAction({
                      action: pending.action,
                      target_id: tid,
                      reason: pending.action === 'vote' ? voteReason.trim() : undefined,
                    })
                  }}
                >
                  <Gavel size={13.5} />
                  <span>
                    {submitting
                      ? t('collab.game.submitting')
                      : pending.action === 'vote'
                      ? t('collab.game.confirmVote')
                      : pending.action === 'seer'
                      ? t('collab.werewolf.confirmSeer')
                      : pending.action === 'hunter_shoot'
                      ? t('collab.werewolf.confirmHunter')
                      : t('collab.werewolf.confirmTarget')}
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
