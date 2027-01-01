import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Clock,
  Crown,
  Eye,
  EyeOff,
  Gavel,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  RotateCcw,
  Send,
  Shield,
  Sparkles,
  Square,
  Swords,
  User,
  UserCheck,
  Vote,
} from 'lucide-react'
import type { Agent } from '../api/chat'
import {
  createUndercoverGame,
  getCollabGame,
  listCollabGames,
  pauseUndercoverGame,
  rematchUndercoverGame,
  resumeUndercoverGame,
  stopUndercoverGame,
  submitUndercoverSpeech,
  submitUndercoverVote,
  type UndercoverGameView,
  type UndercoverHumanMode,
  type UndercoverPlayer,
  type UndercoverRound,
  type UndercoverSpeech,
  type UndercoverVote,
} from '../api/collabGames'
import { subscribeEventChannel, type EventPayload } from '../lib/eventSocket'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import GameThinkingBlock from './GameThinkingBlock'
import { createGameSmoothStream } from '../utils/gameSmoothStream'
import { useI18n } from '../i18n'
import '../styles/collabGame.css'

export interface UndercoverGamePanelProps {
  sceneId?: string
  sessionId?: string
  participants: string[]
  agents: Agent[]
  initialConfig?: Record<string, unknown>
}

type UndercoverStreamPhase = 'speech' | 'pk_speech'

function normalizeUndercoverStreamPhase(raw: unknown, isPk?: unknown): UndercoverStreamPhase {
  if (Boolean(isPk) || raw === 'pk_speech' || raw === 'pk') return 'pk_speech'
  return 'speech'
}

interface StreamingTurnState {
  playerId: string
  playerName: string
  phase: UndercoverStreamPhase
  roundNo: number | null
  text: string
  thinking: string
  thinkingStartedAt: number | null
  thinkingDurationMs: number | null
}

function summarizeVoteCounts(votes: UndercoverVote[]): Array<{ targetId: string; targetName: string; count: number }> {
  const map = new Map<string, { targetId: string; targetName: string; count: number }>()
  for (const v of votes) {
    const prev = map.get(v.target_id)
    if (prev) {
      prev.count += 1
    } else {
      map.set(v.target_id, { targetId: v.target_id, targetName: v.target_name, count: 1 })
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count)
}

function getRoleBadgeClass(role: string | null): string {
  if (role === 'undercover') return 'is-undercover'
  if (role === 'blank') return 'is-blank'
  return 'is-civilian'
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

export default function UndercoverGamePanel({
  sceneId,
  sessionId,
  participants,
  agents,
  initialConfig,
}: UndercoverGamePanelProps) {
  const { t } = useI18n()
  const [games, setGames] = useState<UndercoverGameView[]>([])
  const [activeGameId, setActiveGameId] = useState<string | null>(null)
  const [activeGame, setActiveGame] = useState<UndercoverGameView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [godView, setGodView] = useState<boolean>(true)
  const [streaming, setStreaming] = useState<StreamingTurnState | null>(null)

  // Human action state
  const [speechDraft, setSpeechDraft] = useState('')
  const [voteTargetId, setVoteTargetId] = useState<string>('')
  const [voteReason, setVoteReason] = useState('')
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
      const list = await listCollabGames({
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
      setError(e instanceof Error ? e.message : t('collab.undercover.errLoad'))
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
        const fresh = await getCollabGame(gid, revealFlag)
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
      const normalizedPhase = normalizeUndercoverStreamPhase(emitted.actionKind)
      setStreaming((prev) => {
        if (!prev || prev.playerId !== emitted.playerId) {
          return {
            playerId: emitted.playerId,
            playerName: emitted.playerName,
            phase: normalizedPhase,
            roundNo: null,
            text: emitted.kind === 'text' ? emitted.text : '',
            thinking: emitted.kind === 'thinking' ? emitted.text : '',
            thinkingStartedAt: emitted.kind === 'thinking' ? now : null,
            thinkingDurationMs: null,
          }
        }
        if (emitted.kind === 'thinking') {
          return {
            ...prev,
            phase: normalizedPhase,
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
          phase: normalizedPhase,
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
            phase: normalizeUndercoverStreamPhase(data.phase ?? data.action, data.is_pk),
            roundNo: typeof data.round_no === 'number' ? data.round_no : null,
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
          const phase = normalizeUndercoverStreamPhase(data.phase, data.is_pk)
          if (!chunk) return
          if (kind === 'thinking' && !godViewRef.current) return
          smoothStream.push({
            kind,
            playerId: pid,
            playerName: pname,
            seatIndex: 0,
            actionKind: phase,
            text: chunk,
          })
          return
        }

        if (
          evType === 'game.speech'
          || evType === 'game.vote'
          || evType === 'game.phase'
          || evType === 'game.pk_started'
          || evType === 'game.round_settled'
          || evType === 'game.waiting_human'
          || evType === 'game.paused'
          || evType === 'game.resumed'
          || evType === 'game.finished'
          || evType === 'game.cancelled'
          || evType === 'game.error'
        ) {
          if (
            evType === 'game.speech'
            || evType === 'game.phase'
            || evType === 'game.waiting_human'
            || evType === 'game.finished'
            || evType === 'game.cancelled'
          ) {
            smoothStream.reset()
            setStreaming(null)
          }
          if (evType === 'game.error' && typeof data.error === 'string') {
            setError(t('collab.undercover.errRound', { error: data.error }))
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

  // Check whether any voter cards are currently pending (used to drive live 100ms stopwatch & safety poll)
  const hasPendingVotes = useMemo(() => {
    if (!activeGame || ['finished', 'cancelled', 'paused'].includes(activeGame.phase)) return false
    const cur = activeGame.rounds.find((r) => r.round_no === activeGame.round_no)
    if (!cur) return false
    const normalPending = (cur.vote_voters?.length || 0) > cur.votes.length
    const pkPending = (cur.pk_vote_voters?.length || 0) > cur.pk_votes.length
    return normalPending || pkPending
  }, [activeGame])

  const hasPendingAiVotes = useMemo(() => {
    if (!activeGame || !hasPendingVotes) return false
    const cur = activeGame.rounds.find((r) => r.round_no === activeGame.round_no)
    if (!cur) return false
    const check = (voters?: string[], votes?: UndercoverVote[]) => {
      if (!voters || !voters.length) return false
      const done = new Set((votes || []).map((v) => v.voter_id))
      return voters.some((vid) => vid !== '__user__' && !done.has(vid))
    }
    return check(cur.vote_voters, cur.votes) || check(cur.pk_vote_voters, cur.pk_votes)
  }, [activeGame, hasPendingVotes])

  // Live 100ms stopwatch ONLY while voters are actively thinking
  useEffect(() => {
    if (!hasPendingVotes) return undefined
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 100)
    return () => window.clearInterval(id)
  }, [hasPendingVotes])

  // Safety fallback poll every 4s while AI is actively running (including concurrent AI voting!)
  useEffect(() => {
    if (!activeGameId || !activeGame) return undefined
    if (['finished', 'cancelled', 'paused', 'waiting_human_speech'].includes(activeGame.phase)) {
      return undefined
    }
    if (activeGame.phase === 'waiting_human_vote' && !hasPendingAiVotes) {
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

  // Auto-scroll timeline ONLY when genuinely new content arrives AND user has not scrolled up
  const scrollSignal = activeGame
    ? `${activeGame.game_id}:${activeGame.last_seq}:${streaming?.playerId || ''}:${streaming?.phase || ''}:${streaming?.thinking.length || 0}:${streaming?.text.length || 0}`
    : ''
  useEffect(() => {
    if (!scrollSignal || !stickToBottomRef.current) return
    const el = stageRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [scrollSignal])

  // Reset vote target selection whenever candidate list changes
  useEffect(() => {
    const cands = activeGame?.pending_human?.candidates || []
    if (activeGame?.pending_human?.action === 'vote') {
      if (!cands.some((c) => c.id === voteTargetId)) {
        setVoteTargetId('')
      }
    } else {
      setVoteTargetId('')
      setVoteReason('')
    }
  }, [activeGame?.pending_human?.action, activeGame?.pending_human?.round_no, activeGame?.game_id])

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
      const created = await createUndercoverGame({
        scene_id: sceneId,
        session_id: sessionId,
        participants,
        human_mode: cfgMode,
        undercover_count: typeof initialConfig?.undercover_count === 'number' ? initialConfig.undercover_count : 1,
        include_blank: Boolean(initialConfig?.include_blank),
        category: typeof initialConfig?.category === 'string' ? initialConfig.category : null,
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
      const nextGame = await rematchUndercoverGame(activeGame.game_id)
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
        ? await resumeUndercoverGame(activeGame.game_id, godView)
        : await pauseUndercoverGame(activeGame.game_id, godView)
      setActiveGame(updated)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.game.errAction'))
    }
  }

  const handleStop = async () => {
    if (!activeGame) return
    setError('')
    try {
      const updated = await stopUndercoverGame(activeGame.game_id, godView)
      setStreaming(null)
      setActiveGame(updated)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.game.errStop'))
    }
  }

  const handleSubmitSpeech = async () => {
    if (!activeGame || submitting) return
    const text = speechDraft.trim()
    if (!text) return
    setSubmitting(true)
    setError('')
    try {
      const updated = await submitUndercoverSpeech(activeGame.game_id, text, godView)
      setSpeechDraft('')
      setActiveGame(updated)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.undercover.errSubmitSpeech'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitVote = async () => {
    if (!activeGame || submitting || !voteTargetId) return
    setSubmitting(true)
    setError('')
    try {
      const updated = await submitUndercoverVote(activeGame.game_id, voteTargetId, voteReason.trim(), godView)
      setVoteTargetId('')
      setVoteReason('')
      setActiveGame(updated)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t('collab.undercover.errSubmitVote'))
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
        <span>{t('collab.undercover.loading')}</span>
      </div>
    )
  }

  if (!activeGame) {
    return (
      <div className="ug-shell ug-center-state">
        <Sparkles size={26} style={{ color: 'var(--scene-encounter)' }} />
        <h3>{t('collab.undercover.readyTitle')}</h3>
        <p>{t('collab.undercover.readyDesc')}</p>
        {error && <div className="ug-error-banner">{error}</div>}
        <button
          type="button"
          className="ug-primary-btn"
          disabled={rematching}
          onClick={() => { void handleStartFreshFromEmpty() }}
        >
          {rematching ? t('collab.undercover.dealing') : t('collab.undercover.dealNow')}
        </button>
      </div>
    )
  }

  const isTerminal = activeGame.phase === 'finished' || activeGame.phase === 'cancelled'
  const isWaitingHuman =
    activeGame.phase === 'waiting_human_speech' || activeGame.phase === 'waiting_human_vote'
  const isPaused = activeGame.phase === 'paused'
  const hasBlankPlayer = activeGame.players.some((p) => p.role === 'blank')
  const sortedPlayers = [...activeGame.players].sort((a, b) => a.seat_index - b.seat_index)

  return (
    <div className="ug-shell">
      {/* 顶部游戏状态与操控栏 */}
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
          <span className="ug-phase-badge">
            {t('collab.undercover.roundPhase', { round: activeGame.round_no, phase: activeGame.phase_label })}
          </span>
          <span className="ug-meta-chip">{activeGame.category}</span>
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
                  ? (g.winner === 'civilians' ? t('collab.undercover.civWinShort') : t('collab.undercover.ucWinShort'))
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
                  ? t('collab.undercover.godViewOnTitle')
                  : t('collab.undercover.godViewOffTitle')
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
            title={t('collab.undercover.rematchTitle')}
          >
            <RotateCcw size={13} />
            <span>{rematching ? t('collab.undercover.dealing') : t('collab.game.rematch')}</span>
          </button>
        </div>
      </div>

      {/* 底牌提示栏（严格遵守防作弊视图） */}
      <div className={`ug-word-banner${activeGame.secrets_revealed ? ' is-revealed' : ''}`}>
        {activeGame.secrets_revealed ? (
          <div className="ug-word-duel">
            <div className="ug-word-pill is-civilian">
              <span className="ug-word-label">{t('collab.undercover.civilianWord')}</span>
              <strong>{activeGame.civilian_word || '—'}</strong>
            </div>
            <span className="ug-word-vs">VS</span>
            <div className="ug-word-pill is-undercover">
              <span className="ug-word-label">{t('collab.undercover.undercoverWord')}</span>
              <strong>{activeGame.undercover_word || '—'}</strong>
            </div>
            {hasBlankPlayer && (
              <span className="ug-word-note">{t('collab.undercover.hasBlankNote')}</span>
            )}
          </div>
        ) : activeGame.human_mode === 'player' ? (
          <div className="ug-word-duel">
            <div className="ug-word-pill is-mine">
              <Shield size={13} />
              <span className="ug-word-label">{t('collab.undercover.yourSecretWord')}</span>
              <strong>{activeGame.human_word || t('collab.undercover.blankNoWord')}</strong>
            </div>
            <span className="ug-word-note">
              {t('collab.undercover.playerModeNote')}
            </span>
          </div>
        ) : (
          <div className="ug-word-duel">
            <span className="ug-word-note">
              {t('collab.undercover.blindModeNote')}
            </span>
          </div>
        )}
      </div>

      {/* 玩家席位条 */}
      <div className="ug-seats-strip" aria-label={t('collab.game.seatsAria')}>
        {sortedPlayers.map((p: UndercoverPlayer) => {
          const isSpeaking = activeGame.current_speaker_id === p.id && !isTerminal
          const seatCode = String(p.seat_index + 1).padStart(2, '0')
          const hasTags = Boolean(p.role_label || activeGame.secrets_revealed)
          return (
            <div
              key={p.id}
              className={`ug-seat-card${p.alive ? '' : ' is-out'}${isSpeaking ? ' is-speaking' : ''}${p.is_human ? ' is-human' : ''}`}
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
                  {isSpeaking && (
                    <span className="ug-speaking-badge">
                      <span className="ug-speaking-dot" aria-hidden="true" />
                      {activeGame.phase === 'waiting_human_vote'
                        ? t('collab.game.votingBadge')
                        : t('collab.game.speakingBadge')}
                    </span>
                  )}
                  {!p.alive && <span className="ug-out-badge">{t('collab.game.outBadge')}</span>}
                </div>
                {hasTags && (
                  <div className="ug-seat-tags">
                    {p.role_label && (
                      <span className={`ug-role-tag ${getRoleBadgeClass(p.role)}`}>
                        {p.role_label}
                      </span>
                    )}
                    {activeGame.secrets_revealed && (
                      <span className="ug-secret-chip">
                        {p.role === 'blank' ? t('collab.undercover.noWordChip') : (p.word || '—')}
                      </span>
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

      {/* 主舞台：按轮次展示发言、内心独白、投票、PK 与裁决 */}
      <div
        className="ug-stage"
        ref={stageRef}
        onScroll={handleStageScroll}
        onWheel={(e) => {
          if (e.deltaY < 0) stickToBottomRef.current = false
        }}
      >
        {activeGame.rounds.map((round: UndercoverRound) => {
          const isCurrentRound = round.round_no === activeGame.round_no
          const voteSummary = summarizeVoteCounts(round.votes)
          const pkVoteSummary = summarizeVoteCounts(round.pk_votes)
          const showLiveStream =
            isCurrentRound
            && !isTerminal
            && streaming !== null
            && (!streaming.roundNo || streaming.roundNo === round.round_no)
            && Boolean(streaming.text || streaming.thinking || streaming.playerName)
          const showLiveRegularSpeech = showLiveStream && streaming?.phase === 'speech'
          const showLivePkSpeech = showLiveStream && streaming?.phase === 'pk_speech'

          return (
            <section key={round.round_no} className="ug-round-section">
              <div className="ug-round-divider">
                <span>{t('collab.undercover.roundDivider', { round: round.round_no })}</span>
              </div>

              {/* 本轮常规发言 */}
              <div className="ug-speech-list">
                {round.speeches.map((sp: UndercoverSpeech) => {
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
                          {player && (
                            <span className="ug-speech-seat">
                              {String(player.seat_index + 1).padStart(2, '0')}
                            </span>
                          )}
                          <span className="ug-speech-name">{sp.player_name}</span>
                          {activeGame.secrets_revealed && player?.role_label && (
                            <span className={`ug-role-tag ${getRoleBadgeClass(player.role)}`}>
                              {player.role_label}
                            </span>
                          )}
                          {sp.leaked_word && (
                            <span className="ug-leak-tag" title={t('collab.undercover.leakTitle')}>
                              {t('collab.undercover.leakTag')}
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

                {/* 正在实时流式发言的 AI 气泡（仅常规发言；PK 辩护严格渲染在投票框下方） */}
                {showLiveRegularSpeech && streaming && (
                  <div className="ug-speech-card is-streaming">
                    <div className="ug-speech-avatar">
                      {renderPlayerAvatar(streaming.playerId, streaming.playerName, false)}
                    </div>
                    <div className="ug-speech-body">
                      <div className="ug-speech-head">
                        <span className="ug-speech-name">{streaming.playerName}</span>
                        <span className="ug-speaking-badge">{t('collab.undercover.liveSpeaking')}</span>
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
                          <span className="agent-shimmer-text">{t('collab.undercover.liveWaiting')}</span>
                        </div>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>

              {/* 本轮投票（进入投票即刻亮出所有卡片：先出先翻牌 + 慢的实时读秒 + 标注耗时与模型） */}
              {(round.votes.length > 0 || (round.vote_voters && round.vote_voters.length > 0)) && (() => {
                const voterIds = (round.vote_voters && round.vote_voters.length > 0)
                  ? round.vote_voters
                  : round.votes.map((v) => v.voter_id)
                const voteByVoter = new Map(round.votes.map((v) => [v.voter_id, v]))
                const completedCount = round.votes.length
                const totalVoters = voterIds.length
                const startedMs = round.vote_started_at ? round.vote_started_at * 1000 : nowMs
                const liveElapsedMs = Math.max(0, nowMs - startedMs)
                return (
                  <div className="ug-votes-box">
                    <div className="ug-votes-head">
                      <span className="ug-votes-title">
                        <Vote size={13} />
                        {t('collab.undercover.roundVotesTitle')}
                        {completedCount < totalVoters && (
                          <span className="ug-vote-progress-pill">
                            {t('collab.game.votesProgress', { done: completedCount, total: totalVoters })}
                          </span>
                        )}
                      </span>
                      <div className="ug-votes-tally">
                        {voteSummary.map((tally) => (
                          <span key={tally.targetId} className="ug-tally-chip">
                            {tally.targetName} <strong>{t('collab.game.voteCount', { count: tally.count })}</strong>
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="ug-votes-grid">
                      {voterIds.map((vid, idx) => {
                        const v = voteByVoter.get(vid)
                        const pl = activeGame.players.find((p) => p.id === vid)
                        const modelLabel = v?.model || pl?.model || (pl?.is_human ? t('collab.game.selfModel') : null)
                        if (v) {
                          const durMs = v.duration_ms || 0
                          return (
                            <div key={`${vid}-${idx}`} className="ug-vote-item">
                              <div className="ug-vote-line">
                                <span className="ug-vote-voter">{v.voter_name}</span>
                                <span className="ug-vote-arrow">→</span>
                                <span className="ug-vote-target">{v.target_name}</span>
                              </div>
                              {v.reason && <div className="ug-vote-reason">{v.reason}</div>}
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
                              {v.thinking && activeGame.secrets_revealed && (
                                <GameThinkingBlock
                                  content={v.thinking}
                                  label={t('collab.undercover.voteThinkingLabel')}
                                  subtitle=""
                                  compact
                                />
                              )}
                            </div>
                          )
                        }
                        return (
                          <div key={`pending-${vid}-${idx}`} className="ug-vote-item is-pending">
                            <div className="ug-vote-line">
                              <span className="ug-vote-voter">{pl?.name || vid}</span>
                              <span className="ug-vote-pending-state">
                                <span className="ug-speaking-dot" aria-hidden="true" />
                                {pl?.is_human ? t('collab.game.waitingYourVote') : t('collab.game.thinkingStatus')}
                              </span>
                            </div>
                            <div className="ug-vote-meta">
                              <span className={`ug-latency-chip is-live ${getLatencyTier(liveElapsedMs)}`}>
                                <Clock size={10} />
                                {formatDurationSec(liveElapsedMs)}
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

              {/* 平票 PK 环节 */}
              {(round.pk_candidates.length > 0 || showLivePkSpeech) && (
                <div className="ug-pk-box">
                  <div className="ug-pk-head">
                    <Swords size={13.5} />
                    <span>
                      {round.pk_candidates.length > 0
                        ? t('collab.game.pkHeadWithCandidates', {
                            candidates: round.pk_candidates
                              .map((pid) => activeGame.players.find((p) => p.id === pid)?.name || pid)
                              .join(' vs '),
                          })
                        : t('collab.game.pkHead')}
                    </span>
                  </div>

                  {(round.pk_speeches.length > 0 || showLivePkSpeech) && (
                    <div className="ug-speech-list is-pk">
                      {round.pk_speeches.map((sp) => {
                        const player = activeGame.players.find((p) => p.id === sp.player_id)
                        return (
                          <div key={sp.id} className="ug-speech-card is-pk">
                            <div className="ug-speech-avatar">
                              {renderPlayerAvatar(sp.player_id, sp.player_name, Boolean(player?.is_human))}
                            </div>
                            <div className="ug-speech-body">
                              <div className="ug-speech-head">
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

                      {showLivePkSpeech && streaming && (
                        <div className="ug-speech-card is-streaming is-pk">
                          <div className="ug-speech-avatar">
                            {renderPlayerAvatar(streaming.playerId, streaming.playerName, false)}
                          </div>
                          <div className="ug-speech-body">
                            <div className="ug-speech-head">
                              <span className="ug-speech-name">{streaming.playerName}</span>
                              <span className="ug-pk-tag">{t('collab.game.pkLiveBadge')}</span>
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
                                <span className="agent-shimmer-text">{t('collab.game.pkWaiting')}</span>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {(round.pk_votes.length > 0 || (round.pk_vote_voters && round.pk_vote_voters.length > 0)) && (() => {
                    const pkVoterIds = (round.pk_vote_voters && round.pk_vote_voters.length > 0)
                      ? round.pk_vote_voters
                      : round.pk_votes.map((v) => v.voter_id)
                    const pkVoteByVoter = new Map(round.pk_votes.map((v) => [v.voter_id, v]))
                    const pkStartedMs = round.pk_vote_started_at ? round.pk_vote_started_at * 1000 : nowMs
                    const pkElapsedMs = Math.max(0, nowMs - pkStartedMs)
                    return (
                      <div className="ug-votes-box is-pk">
                        <div className="ug-votes-head">
                          <span className="ug-votes-title">
                            {t('collab.game.pkSecondVote')}
                            {round.pk_votes.length < pkVoterIds.length && (
                              <span className="ug-vote-progress-pill">
                                {t('collab.game.votesProgress', { done: round.pk_votes.length, total: pkVoterIds.length })}
                              </span>
                            )}
                          </span>
                          <div className="ug-votes-tally">
                            {pkVoteSummary.map((tally) => (
                              <span key={tally.targetId} className="ug-tally-chip">
                                {tally.targetName} <strong>{t('collab.game.voteCount', { count: tally.count })}</strong>
                              </span>
                            ))}
                          </div>
                        </div>
                        <div className="ug-votes-grid">
                          {pkVoterIds.map((vid, idx) => {
                            const v = pkVoteByVoter.get(vid)
                            const pl = activeGame.players.find((p) => p.id === vid)
                            const modelLabel = v?.model || pl?.model || (pl?.is_human ? t('collab.game.selfModel') : null)
                            if (v) {
                              const durMs = v.duration_ms || 0
                              return (
                                <div key={`pk-${vid}-${idx}`} className="ug-vote-item">
                                  <div className="ug-vote-line">
                                    <span className="ug-vote-voter">{v.voter_name}</span>
                                    <span className="ug-vote-arrow">→</span>
                                    <span className="ug-vote-target">{v.target_name}</span>
                                  </div>
                                  {v.reason && <div className="ug-vote-reason">{v.reason}</div>}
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
                                  <span className="ug-vote-voter">{pl?.name || vid}</span>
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

              {/* 本轮裁决结果 */}
              {round.outcome_note && (
                <div className="ug-outcome-banner">
                  <Gavel size={14} />
                  <span>{round.outcome_note}</span>
                </div>
              )}
            </section>
          )
        })}

        {/* 终局结算卡片 */}
        {activeGame.phase === 'finished' && (
          <div className={`ug-victory-card ${activeGame.winner === 'undercover' ? 'is-undercover' : 'is-civilian'}`}>
            <div className="ug-victory-head">
              <Crown size={20} />
              <h4>
                {activeGame.winner === 'civilians'
                  ? t('collab.undercover.victoryCivilians')
                  : t('collab.undercover.victoryUndercover')}
              </h4>
            </div>
            <p className="ug-victory-reason">{activeGame.win_reason}</p>
            <div className="ug-victory-roster">
              {sortedPlayers.map((p) => (
                <span key={p.id} className={`ug-victory-chip ${getRoleBadgeClass(p.role)}`}>
                  <strong>{p.name}</strong>
                  <span>{p.role_label || t('collab.game.civilianFallback')}</span>
                  <span className="ug-victory-word">
                    「{p.role === 'blank' ? t('collab.undercover.blankWord') : p.word}」
                  </span>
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
                  {rematching ? t('collab.undercover.victoryRematching') : t('collab.undercover.victoryRematch')}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 底部人类互动操作台（亲自下场模式下，轮到你发言或投票时亮起） */}
      {activeGame.human_mode === 'player' && activeGame.pending_human && !isTerminal && (
        <div className="ug-human-dock">
          {activeGame.pending_human.action === 'speech' ? (
            <div className="ug-human-speech-form">
              <div className="ug-human-prompt">
                <MessageSquare size={14} />
                <span>
                  {t('collab.undercover.humanSpeechPromptPrefix')}
                  <strong>
                    {t('collab.undercover.humanSpeechWordBracket', {
                      word: activeGame.human_word || t('collab.undercover.blankWord'),
                    })}
                  </strong>
                  {t('collab.undercover.humanSpeechPromptSuffix')}
                </span>
              </div>
              <div className="ug-human-input-row">
                <input
                  type="text"
                  className="ug-human-input"
                  value={speechDraft}
                  disabled={submitting}
                  onChange={(e) => setSpeechDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void handleSubmitSpeech()
                    }
                  }}
                  placeholder={t('collab.undercover.humanSpeechPlaceholder')}
                  autoFocus
                />
                <button
                  type="button"
                  className="ug-primary-btn"
                  disabled={submitting || !speechDraft.trim()}
                  onClick={() => { void handleSubmitSpeech() }}
                >
                  <Send size={13.5} />
                  <span>{submitting ? t('collab.game.submitting') : t('collab.undercover.speakBtn')}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="ug-human-vote-form">
              <div className="ug-human-prompt">
                <Vote size={14} />
                <span>{t('collab.undercover.humanVotePrompt')}</span>
              </div>
              <div className="ug-vote-candidates">
                {activeGame.pending_human.candidates.map((cand) => {
                  const selected = voteTargetId === cand.id
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      className={`ug-cand-btn${selected ? ' is-selected' : ''}`}
                      onClick={() => setVoteTargetId(cand.id)}
                    >
                      <span className="ug-cand-avatar">
                        {renderPlayerAvatar(cand.id, cand.name, false)}
                      </span>
                      <span>{cand.name}</span>
                    </button>
                  )
                })}
              </div>
              <div className="ug-human-input-row">
                <input
                  type="text"
                  className="ug-human-input"
                  value={voteReason}
                  disabled={submitting}
                  onChange={(e) => setVoteReason(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && voteTargetId) {
                      e.preventDefault()
                      void handleSubmitVote()
                    }
                  }}
                  placeholder={t('collab.undercover.humanVoteReasonPlaceholder')}
                />
                <button
                  type="button"
                  className="ug-primary-btn"
                  disabled={submitting || !voteTargetId}
                  onClick={() => { void handleSubmitVote() }}
                >
                  <Gavel size={13.5} />
                  <span>{submitting ? t('collab.undercover.tallying') : t('collab.game.confirmVote')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
