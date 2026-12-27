"""Deterministic Judge Engine for Undercover (谁是卧底).

Design invariants:
- 100% deterministic Python judge controls dealing, speaking order, forbidden-word
  checking, voting tally, PK tie-breakers, eliminations, and win conditions.
- Zero LLM-as-judge: AI players only produce in-character descriptions and votes.
- Strict information isolation: AI players receive ONLY their own secret word and
  public speeches/votes; in human-player mode, AI secrets & thoughts stay hidden
  until game finish unless the user explicitly enables God Mode.
- Memory hygiene: `defer_refine=True`, `use_tools=False`, `_skip_memory_context_var=True`
  so playful game banter never pollutes long-term `MEMORY.md` or burns tool tokens.
"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import re
import time
import uuid
from collections import Counter, deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import (
    Any,
    AsyncIterator,
    Awaitable,
    Callable,
    Deque,
    Dict,
    List,
    Literal,
    Optional,
    Protocol,
    Sequence,
    Tuple,
)

from .wordbank import pick_word_pair

logger = logging.getLogger(__name__)

HUMAN_PLAYER_ID = "__user__"
GameRole = Literal["civilian", "undercover", "blank"]
HumanMode = Literal["spectator", "player"]
GamePhase = Literal[
    "speaking",
    "voting",
    "pk_speaking",
    "pk_voting",
    "waiting_human_speech",
    "waiting_human_vote",
    "paused",
    "finished",
    "cancelled",
]
WinnerSide = Literal["civilians", "undercover"]

MAX_ROUNDS = 8
_RING_BUFFER_SIZE = 400
_SUBSCRIBER_QUEUE_SIZE = 512

ROLE_LABELS: Dict[str, str] = {
    "civilian": "平民",
    "undercover": "卧底",
    "blank": "白板",
}

PHASE_LABELS: Dict[str, str] = {
    "speaking": "轮流描述中",
    "voting": "投票指认中",
    "pk_speaking": "平票 PK 发言",
    "pk_voting": "平票 PK 投票",
    "waiting_human_speech": "轮到你发言",
    "waiting_human_vote": "轮到你投票",
    "paused": "已暂停",
    "finished": "本局已结束",
    "cancelled": "已终止",
}


def new_game_id(prefix: str = "ugame") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


@dataclass
class GamePlayer:
    id: str
    name: str
    is_human: bool = False
    role: GameRole = "civilian"
    word: str = ""
    alive: bool = True
    eliminated_round: Optional[int] = None
    seat_index: int = 0
    model: Optional[str] = None

    def to_dict(self, *, include_secret: bool = False) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "is_human": self.is_human,
            "alive": self.alive,
            "eliminated_round": self.eliminated_round,
            "seat_index": self.seat_index,
            "model": self.model,
        }
        if include_secret:
            out["role"] = self.role
            out["role_label"] = ROLE_LABELS.get(self.role, self.role)
            out["word"] = self.word
        elif not self.alive:
            # Eliminated players reveal camp identity (standard party-game tension) without leaking the word
            out["role"] = self.role
            out["role_label"] = ROLE_LABELS.get(self.role, self.role)
            out["word"] = None
        else:
            out["role"] = None
            out["role_label"] = None
            out["word"] = None
        return out

    def to_persist_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "is_human": self.is_human,
            "role": self.role,
            "word": self.word,
            "alive": self.alive,
            "eliminated_round": self.eliminated_round,
            "seat_index": self.seat_index,
            "model": self.model,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "GamePlayer":
        role = d.get("role", "civilian")
        if role not in ("civilian", "undercover", "blank"):
            role = "civilian"
        return cls(
            id=str(d["id"]),
            name=str(d.get("name") or d["id"]),
            is_human=bool(d.get("is_human", False)),
            role=role,  # type: ignore[arg-type]
            word=str(d.get("word") or ""),
            alive=bool(d.get("alive", True)),
            eliminated_round=d.get("eliminated_round"),
            seat_index=int(d.get("seat_index", 0)),
            model=d.get("model"),
        )


@dataclass
class SpeechEntry:
    id: str
    round_no: int
    player_id: str
    player_name: str
    content: str
    thinking: str = ""
    is_pk: bool = False
    leaked_word: bool = False
    duration_ms: int = 0
    model: Optional[str] = None
    ts: float = field(default_factory=time.time)

    def to_dict(self, *, include_thinking: bool = False) -> Dict[str, Any]:
        return {
            "id": self.id,
            "round_no": self.round_no,
            "player_id": self.player_id,
            "player_name": self.player_name,
            "content": self.content,
            "thinking": self.thinking if include_thinking else "",
            "is_pk": self.is_pk,
            "leaked_word": self.leaked_word,
            "duration_ms": self.duration_ms,
            "model": self.model,
            "ts": self.ts,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "SpeechEntry":
        return cls(
            id=str(d.get("id") or new_game_id("sp")),
            round_no=int(d.get("round_no", 1)),
            player_id=str(d["player_id"]),
            player_name=str(d.get("player_name") or d["player_id"]),
            content=str(d.get("content") or ""),
            thinking=str(d.get("thinking") or ""),
            is_pk=bool(d.get("is_pk", False)),
            leaked_word=bool(d.get("leaked_word", False)),
            duration_ms=int(d.get("duration_ms") or 0),
            model=d.get("model"),
            ts=float(d.get("ts", time.time())),
        )


@dataclass
class VoteEntry:
    round_no: int
    voter_id: str
    voter_name: str
    target_id: str
    target_name: str
    reason: str = ""
    thinking: str = ""
    is_pk: bool = False
    duration_ms: int = 0
    model: Optional[str] = None
    ts: float = field(default_factory=time.time)

    def to_dict(self, *, include_thinking: bool = False) -> Dict[str, Any]:
        return {
            "round_no": self.round_no,
            "voter_id": self.voter_id,
            "voter_name": self.voter_name,
            "target_id": self.target_id,
            "target_name": self.target_name,
            "reason": self.reason,
            "thinking": self.thinking if include_thinking else "",
            "is_pk": self.is_pk,
            "duration_ms": self.duration_ms,
            "model": self.model,
            "ts": self.ts,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "VoteEntry":
        return cls(
            round_no=int(d.get("round_no", 1)),
            voter_id=str(d["voter_id"]),
            voter_name=str(d.get("voter_name") or d["voter_id"]),
            target_id=str(d["target_id"]),
            target_name=str(d.get("target_name") or d["target_id"]),
            reason=str(d.get("reason") or ""),
            thinking=str(d.get("thinking") or ""),
            is_pk=bool(d.get("is_pk", False)),
            duration_ms=int(d.get("duration_ms") or 0),
            model=d.get("model"),
            ts=float(d.get("ts", time.time())),
        )


@dataclass
class RoundRecord:
    round_no: int
    speeches: List[SpeechEntry] = field(default_factory=list)
    votes: List[VoteEntry] = field(default_factory=list)
    vote_started_at: Optional[float] = None
    vote_voters: List[str] = field(default_factory=list)
    pk_candidates: List[str] = field(default_factory=list)
    pk_speeches: List[SpeechEntry] = field(default_factory=list)
    pk_votes: List[VoteEntry] = field(default_factory=list)
    pk_vote_started_at: Optional[float] = None
    pk_vote_voters: List[str] = field(default_factory=list)
    eliminated_id: Optional[str] = None
    eliminated_name: Optional[str] = None
    eliminated_role: Optional[str] = None
    outcome_note: str = ""

    def to_dict(self, *, include_thinking: bool = False) -> Dict[str, Any]:
        return {
            "round_no": self.round_no,
            "speeches": [s.to_dict(include_thinking=include_thinking) for s in self.speeches],
            "votes": [v.to_dict(include_thinking=include_thinking) for v in self.votes],
            "vote_started_at": self.vote_started_at,
            "vote_voters": list(self.vote_voters),
            "pk_candidates": list(self.pk_candidates),
            "pk_speeches": [s.to_dict(include_thinking=include_thinking) for s in self.pk_speeches],
            "pk_votes": [v.to_dict(include_thinking=include_thinking) for v in self.pk_votes],
            "pk_vote_started_at": self.pk_vote_started_at,
            "pk_vote_voters": list(self.pk_vote_voters),
            "eliminated_id": self.eliminated_id,
            "eliminated_name": self.eliminated_name,
            "eliminated_role": self.eliminated_role,
            "eliminated_role_label": ROLE_LABELS.get(self.eliminated_role, "") if self.eliminated_role else None,
            "outcome_note": self.outcome_note,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "RoundRecord":
        return cls(
            round_no=int(d.get("round_no", 1)),
            speeches=[SpeechEntry.from_dict(x) for x in (d.get("speeches") or [])],
            votes=[VoteEntry.from_dict(x) for x in (d.get("votes") or [])],
            vote_started_at=d.get("vote_started_at"),
            vote_voters=[str(x) for x in (d.get("vote_voters") or [])],
            pk_candidates=[str(x) for x in (d.get("pk_candidates") or [])],
            pk_speeches=[SpeechEntry.from_dict(x) for x in (d.get("pk_speeches") or [])],
            pk_votes=[VoteEntry.from_dict(x) for x in (d.get("pk_votes") or [])],
            pk_vote_started_at=d.get("pk_vote_started_at"),
            pk_vote_voters=[str(x) for x in (d.get("pk_vote_voters") or [])],
            eliminated_id=d.get("eliminated_id"),
            eliminated_name=d.get("eliminated_name"),
            eliminated_role=d.get("eliminated_role"),
            outcome_note=str(d.get("outcome_note") or ""),
        )


@dataclass
class GameTurnContext:
    game_id: str
    player: GamePlayer
    phase: Literal["speech", "pk_speech", "vote", "pk_vote"]
    round_no: int
    system_prompt: str
    user_prompt: str
    candidates: List[GamePlayer]
    cancel_event: asyncio.Event
    emit_stream: Callable[[Dict[str, Any]], Awaitable[None]]
    session_id: Optional[str] = None


@dataclass
class GameTurnOutput:
    text: str
    thinking: str = ""
    model: Optional[str] = None
    target_id: Optional[str] = None
    reason: Optional[str] = None


class GameTurnRunner(Protocol):
    async def run_turn(self, ctx: GameTurnContext) -> GameTurnOutput:
        ...


class LiuruyanGameRunner:
    """Zero-tool, memory-isolated streaming runner bridging Undercover to native 柳如烟 Agent."""

    async def run_turn(self, ctx: GameTurnContext) -> GameTurnOutput:
        from backend.agent import _skip_memory_context_var, get_agent
        from backend.llm_call_config import resolve_call_model_config
        from backend.llm_client import use_accounting_session, use_call_config

        agent_id = ctx.player.id
        agent = get_agent(agent_id)
        if agent is None:
            raise RuntimeError(f"角色 {agent_id} 不存在或不可用")

        call_config = None
        try:
            call_config = resolve_call_model_config(
                agent_id=agent_id,
                override=ctx.player.model or None,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[undercover_runner] model resolve fallback agent=%s: %s", agent_id, exc)

        virtual_sid = f"game_{ctx.game_id}_{agent_id}"
        accounting_sid = (ctx.session_id or "").strip() or f"game_{ctx.game_id}"
        skip_token = _skip_memory_context_var.set(True)
        text_chunks: List[str] = []
        think_chunks: List[str] = []

        try:
            with use_call_config(call_config), use_accounting_session(accounting_sid):
                async for ev in agent.chat(
                    user_message=ctx.user_prompt,
                    stream=True,
                    session_id=virtual_sid,
                    conversation_history=[],
                    system_extra=ctx.system_prompt,
                    defer_refine=True,
                    use_tools=False,
                ):
                    if ctx.cancel_event.is_set():
                        raise asyncio.CancelledError("undercover turn cancelled")
                    if not isinstance(ev, dict):
                        continue
                    etype = ev.get("type")
                    if etype == "content":
                        delta = str(ev.get("text") or "")
                        if delta:
                            text_chunks.append(delta)
                            await ctx.emit_stream(
                                {
                                    "kind": "text",
                                    "player_id": agent_id,
                                    "player_name": ctx.player.name,
                                    "phase": ctx.phase,
                                    "text": delta,
                                }
                            )
                    elif etype == "thinking":
                        tdelta = str(ev.get("text") or "")
                        if tdelta:
                            think_chunks.append(tdelta)
                            await ctx.emit_stream(
                                {
                                    "kind": "thinking",
                                    "player_id": agent_id,
                                    "player_name": ctx.player.name,
                                    "phase": ctx.phase,
                                    "text": tdelta,
                                }
                            )
        finally:
            _skip_memory_context_var.reset(skip_token)

        return GameTurnOutput(
            text="".join(text_chunks).strip(),
            thinking="".join(think_chunks).strip(),
            model=getattr(call_config, "model", None) or ctx.player.model,
        )


def _strip_stage_directions(text: str) -> str:
    """Remove roleplay stage directions like `（先迈步上前，声音清冷）` while keeping normal speech."""
    lines: List[str] = []
    for ln in str(text or "").splitlines():
        s = ln.strip()
        if not s:
            continue
        # Drop lines that are purely parenthetical stage directions
        if re.fullmatch(r"[（(][^）)]{2,80}[）)]", s):
            continue
        # Strip leading parenthetical stage directions before actual speech
        s = re.sub(r"^(?:[（(][^）)]{2,50}[）)]\s*)+", "", s).strip()
        if s:
            lines.append(s)
    return "\n".join(lines).strip()


def parse_vote_choice(
    raw_text: str,
    candidates: Sequence[GamePlayer],
    *,
    rng: Optional[random.Random] = None,
) -> Tuple[GamePlayer, str]:
    """Deterministically extract `(target_player, reason)` from model output; never returns self."""
    if not candidates:
        raise ValueError("No valid vote candidates")
    text = _strip_stage_directions(str(raw_text or "").strip()) or str(raw_text or "").strip()

    # Try JSON first if the model responded with JSON
    if text.startswith("{") and text.endswith("}"):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                cand_ref = str(parsed.get("target") or parsed.get("vote") or parsed.get("player") or "").strip()
                reason_j = _strip_stage_directions(str(parsed.get("reason") or "").strip())
                matched = _match_candidate(cand_ref, candidates)
                if matched is not None:
                    return matched, (reason_j[:140] or "综合本轮发言判断。")
        except json.JSONDecodeError:
            pass

    vote_line = ""
    reason_line = ""
    for line in text.splitlines():
        clean = line.strip().lstrip("-*• ").strip()
        if not clean:
            continue
        m_vote = re.match(r"^(?:投票|指认|投给|目标|选择|vote)\s*[:：]\s*(.+)$", clean, re.IGNORECASE)
        if m_vote and not vote_line:
            vote_line = m_vote.group(1).strip()
            continue
        m_reason = re.match(r"^(?:理由|原因|分析|说明|reason)\s*[:：]\s*(.+)$", clean, re.IGNORECASE)
        if m_reason and not reason_line:
            reason_line = _strip_stage_directions(m_reason.group(1).strip())
            continue

    chosen: Optional[GamePlayer] = None
    if vote_line:
        chosen = _match_candidate(vote_line, candidates)
    if chosen is None:
        # Fallback: scan full text for the earliest / longest matching candidate name
        chosen = _match_candidate(text, candidates)
    if chosen is None:
        r = rng or random
        chosen = r.choice(list(candidates))

    if not reason_line:
        # Take concise non-header text as reason
        cleaned_lines = [
            _strip_stage_directions(ln.strip())
            for ln in text.splitlines()
            if ln.strip() and not re.match(r"^(?:投票|指认|投给|目标|选择|vote)\s*[:：]", ln.strip(), re.IGNORECASE)
        ]
        cleaned_lines = [ln for ln in cleaned_lines if ln]
        reason_line = " ".join(cleaned_lines)[:140] if cleaned_lines else "直觉判断其描述与其他人有偏差。"
    return chosen, reason_line[:140]


def _match_candidate(snippet: str, candidates: Sequence[GamePlayer]) -> Optional[GamePlayer]:
    s = str(snippet or "").strip()
    if not s:
        return None
    low = s.lower()
    # Exact match by id or name first
    for c in candidates:
        if low == c.id.lower() or low == c.name.strip().lower():
            return c
    # Substring match preferring longest name (avoids partial prefix collision)
    ordered = sorted(candidates, key=lambda c: len(c.name), reverse=True)
    for c in ordered:
        if c.name and c.name.lower() in low:
            return c
        if c.id.lower() in low:
            return c
    return None


def contains_forbidden_word(speech: str, secret_word: str) -> bool:
    """Return True if the speech leaks the secret word verbatim (case-insensitive)."""
    w = str(secret_word or "").strip()
    if not w:
        return False
    return w.lower() in str(speech or "").lower()


def sanitize_leaked_word(speech: str, secret_word: str) -> str:
    w = str(secret_word or "").strip()
    if not w:
        return speech
    return re.sub(re.escape(w), "「某物」", speech, flags=re.IGNORECASE)


class UndercoverGameRuntime:
    """Event-driven deterministic state machine for a single Undercover match."""

    def __init__(
        self,
        *,
        game_id: str,
        players: List[GamePlayer],
        civilian_word: str,
        undercover_word: str,
        category: str = "random",
        human_mode: HumanMode = "spectator",
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        runner: Optional[GameTurnRunner] = None,
        state_path: Optional[Path] = None,
        rng_seed: Optional[int] = None,
    ) -> None:
        self.game_id = game_id
        self.game_type = "undercover"
        self.scene_id = scene_id
        self.session_id = session_id
        self.players: List[GamePlayer] = players
        self.civilian_word = civilian_word
        self.undercover_word = undercover_word
        self.category = category
        self.human_mode: HumanMode = human_mode
        self.runner: GameTurnRunner = runner or LiuruyanGameRunner()
        self.state_path = state_path
        self._rng = random.Random(rng_seed) if rng_seed is not None else random.Random()

        self.phase: GamePhase = "speaking"
        self.round_no: int = 1
        self.rounds: List[RoundRecord] = [RoundRecord(round_no=1)]
        self.current_speaker_id: Optional[str] = None
        self.winner: Optional[WinnerSide] = None
        self.win_reason: str = ""
        self.created_at: float = time.time()
        self.updated_at: float = self.created_at

        # Pending human action synchronization
        self._human_speech_future: Optional[asyncio.Future[str]] = None
        self._human_vote_future: Optional[asyncio.Future[Tuple[str, str]]] = None
        self._pending_vote_candidates: List[str] = []

        # Pause / resume / cancel controls
        self._pause_event = asyncio.Event()
        self._pause_event.set()  # set == running, clear == paused
        self._phase_before_pause: Optional[GamePhase] = None
        self._cancel_event = asyncio.Event()
        self._driver_task: Optional[asyncio.Task] = None
        self._finished_event = asyncio.Event()

        # Event pub/sub for /ws/events (`game:<game_id>`)
        self._seq: int = 0
        self._event_ring: Deque[Dict[str, Any]] = deque(maxlen=_RING_BUFFER_SIZE)
        self._subscribers: List[asyncio.Queue[Optional[Dict[str, Any]]]] = []
        self._terminal_closed: bool = False

    # ─── Factory helper ───

    @classmethod
    def create_new(
        cls,
        *,
        ai_participants: Sequence[Tuple[str, str, Optional[str]]],
        human_mode: HumanMode = "spectator",
        human_name: str = "我",
        undercover_count: int = 1,
        include_blank: bool = False,
        category: Optional[str] = None,
        custom_civilian_word: Optional[str] = None,
        custom_undercover_word: Optional[str] = None,
        used_pairs: Optional[Sequence[Sequence[str]]] = None,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        runner: Optional[GameTurnRunner] = None,
        state_path: Optional[Path] = None,
        rng_seed: Optional[int] = None,
    ) -> "UndercoverGameRuntime":
        rng = random.Random(rng_seed) if rng_seed is not None else random.Random()
        roster: List[GamePlayer] = []
        seen_ids: set[str] = set()
        for aid, aname, amodel in ai_participants:
            cid = str(aid).strip()
            if not cid or cid in seen_ids:
                continue
            seen_ids.add(cid)
            roster.append(GamePlayer(id=cid, name=str(aname or cid).strip(), is_human=False, model=amodel))

        if human_mode == "player":
            roster.append(
                GamePlayer(
                    id=HUMAN_PLAYER_ID,
                    name=str(human_name or "我").strip() or "我",
                    is_human=True,
                )
            )

        if len(roster) < 3:
            raise ValueError("「谁是卧底」至少需要 3 位玩家（含亲自下场时的你自己）")
        if len(roster) > 8:
            raise ValueError("「谁是卧底」最多支持 8 位玩家")

        # Validate undercover & blank counts deterministically
        uc_count = max(1, int(undercover_count))
        blank_count = 1 if (include_blank and len(roster) >= 4) else 0
        if uc_count + blank_count >= len(roster) - 1:
            uc_count = 1
            blank_count = 0

        # Select words
        c_word = str(custom_civilian_word or "").strip()
        u_word = str(custom_undercover_word or "").strip()
        if c_word and u_word:
            if c_word == u_word:
                raise ValueError("平民词与卧底词不能相同")
            civ_word, uc_word, resolved_cat = c_word, u_word, "自定义词库"
        else:
            civ_word, uc_word, resolved_cat = pick_word_pair(
                category=category,
                used_pairs=used_pairs,
                rng=rng,
            )

        # Shuffle seating and assign secret roles
        rng.shuffle(roster)
        roles: List[GameRole] = (
            ["undercover"] * uc_count
            + ["blank"] * blank_count
            + ["civilian"] * (len(roster) - uc_count - blank_count)
        )
        rng.shuffle(roles)
        for idx, (player, role) in enumerate(zip(roster, roles)):
            player.seat_index = idx
            player.role = role
            if role == "civilian":
                player.word = civ_word
            elif role == "undercover":
                player.word = uc_word
            else:
                player.word = ""

        rt = cls(
            game_id=new_game_id("ugame"),
            players=roster,
            civilian_word=civ_word,
            undercover_word=uc_word,
            category=resolved_cat,
            human_mode=human_mode,
            scene_id=scene_id,
            session_id=session_id,
            runner=runner,
            state_path=state_path,
            rng_seed=rng_seed,
        )
        rt._emit(
            "game.started",
            {
                "game_id": rt.game_id,
                "category": resolved_cat,
                "player_count": len(roster),
                "human_mode": human_mode,
            },
        )
        rt._persist()
        return rt

    # ─── Event streaming & persistence ───

    def _emit(self, event_type: str, data: Dict[str, Any]) -> Dict[str, Any]:
        self._seq += 1
        now = time.time()
        self.updated_at = now
        ev = {
            "event_id": self._seq,
            "seq": self._seq,
            "type": event_type,
            "ts": now,
            "data": dict(data),
        }
        self._event_ring.append(ev)
        self._fanout(ev)
        return ev

    async def _emit_ephemeral(self, data: Dict[str, Any]) -> None:
        # Strict anti-cheat & stream hygiene:
        # - Never stream AI internal thinking over WS in player mode before finish.
        # - Voting runs concurrently across AIs and emits canonical `game.vote` events,
        #   so suppress noisy raw vote token deltas.
        phase = data.get("phase")
        if phase in ("vote", "pk_vote"):
            return
        if (
            data.get("kind") == "thinking"
            and self.human_mode == "player"
            and self.phase != "finished"
        ):
            return
        self._fanout(
            {
                "event_id": None,
                "seq": self._seq,
                "type": "game.streaming",
                "ts": time.time(),
                "data": dict(data),
                "ephemeral": True,
            }
        )

    def _fanout(self, payload: Dict[str, Any]) -> None:
        dead: List[asyncio.Queue] = []
        for q in list(self._subscribers):
            try:
                q.put_nowait(payload)
            except asyncio.QueueFull:
                dead.append(q)
        for q in dead:
            if q in self._subscribers:
                self._subscribers.remove(q)
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass

    def _mark_stream_terminal(self) -> None:
        if self._terminal_closed:
            return
        self._terminal_closed = True
        for q in list(self._subscribers):
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass

    async def subscribe_events(self, last_event_id: Optional[int] = None) -> AsyncIterator[Dict[str, Any]]:
        q: asyncio.Queue[Optional[Dict[str, Any]]] = asyncio.Queue(maxsize=_SUBSCRIBER_QUEUE_SIZE)
        self._subscribers.append(q)
        try:
            cursor = last_event_id if last_event_id is not None else 0
            yield {
                "type": "replay_control",
                "resume_mode": "tail" if last_event_id is not None else "live",
                "cursor": last_event_id,
                "latest_event_id": self._seq,
                "phase": self.phase,
            }
            seen = cursor
            for ev in list(self._event_ring):
                if ev["seq"] > seen:
                    seen = ev["seq"]
                    yield ev
            if self._terminal_closed:
                return
            while True:
                item = await q.get()
                if item is None:
                    return
                ev_seq = item.get("event_id")
                if isinstance(ev_seq, int) and ev_seq <= seen:
                    continue
                if isinstance(ev_seq, int):
                    seen = ev_seq
                yield item
        finally:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def snapshot_state(self) -> Dict[str, Any]:
        return {
            "version": 1,
            "game_id": self.game_id,
            "game_type": self.game_type,
            "scene_id": self.scene_id,
            "session_id": self.session_id,
            "civilian_word": self.civilian_word,
            "undercover_word": self.undercover_word,
            "category": self.category,
            "human_mode": self.human_mode,
            "phase": self.phase,
            "round_no": self.round_no,
            "current_speaker_id": self.current_speaker_id,
            "winner": self.winner,
            "win_reason": self.win_reason,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "seq": self._seq,
            "players": [p.to_persist_dict() for p in self.players],
            "rounds": [r.to_dict(include_thinking=True) for r in self.rounds],
        }

    def _persist(self) -> None:
        if self.state_path is None:
            return
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.state_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.snapshot_state(), ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(self.state_path)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[undercover] persist failed game=%s: %s", self.game_id, exc)

    @classmethod
    def hydrate(
        cls,
        data: Dict[str, Any],
        *,
        runner: Optional[GameTurnRunner] = None,
        state_path: Optional[Path] = None,
    ) -> "UndercoverGameRuntime":
        players = [GamePlayer.from_dict(p) for p in (data.get("players") or [])]
        rt = cls(
            game_id=str(data["game_id"]),
            players=players,
            civilian_word=str(data.get("civilian_word") or ""),
            undercover_word=str(data.get("undercover_word") or ""),
            category=str(data.get("category") or "random"),
            human_mode="player" if data.get("human_mode") == "player" else "spectator",
            scene_id=data.get("scene_id"),
            session_id=data.get("session_id"),
            runner=runner,
            state_path=state_path,
        )
        raw_phase = str(data.get("phase") or "finished")
        rt.phase = raw_phase if raw_phase in PHASE_LABELS else "finished"  # type: ignore[assignment]
        rt.round_no = int(data.get("round_no", 1))
        rt.rounds = [RoundRecord.from_dict(r) for r in (data.get("rounds") or [])] or [RoundRecord(round_no=1)]
        rt.current_speaker_id = data.get("current_speaker_id")
        rt.winner = data.get("winner")
        rt.win_reason = str(data.get("win_reason") or "")
        rt.created_at = float(data.get("created_at", time.time()))
        rt.updated_at = float(data.get("updated_at", rt.created_at))
        rt._seq = int(data.get("seq", 0))
        if rt.phase in ("finished", "cancelled"):
            rt._terminal_closed = True
            rt._finished_event.set()
        elif rt.phase == "paused":
            rt._pause_event.clear()
        else:
            # Active games restored after server restart come back paused cleanly
            rt.phase = "paused"
            rt._pause_event.clear()
        return rt

    # ─── Helpers & Prompts ───

    def _alive_players(self) -> List[GamePlayer]:
        return [p for p in self.players if p.alive]

    def _player_by_id(self, pid: str) -> Optional[GamePlayer]:
        for p in self.players:
            if p.id == pid:
                return p
        return None

    def _current_round(self) -> RoundRecord:
        if not self.rounds or self.rounds[-1].round_no != self.round_no:
            self.rounds.append(RoundRecord(round_no=self.round_no))
        return self.rounds[-1]

    def _build_public_transcript(self) -> str:
        lines: List[str] = []
        for rec in self.rounds:
            lines.append(f"【第 {rec.round_no} 轮】")
            for sp in rec.speeches:
                lines.append(f"- {sp.player_name} 发言：{sp.content}")
            if rec.votes:
                vote_bits = [f"{v.voter_name}→{v.target_name}（{v.reason}）" for v in rec.votes]
                lines.append("  本轮投票：" + "；".join(vote_bits))
            if rec.pk_candidates:
                pk_names = "、".join(
                    self._player_by_id(pid).name if self._player_by_id(pid) else pid
                    for pid in rec.pk_candidates
                )
                lines.append(f"  [平票 PK 候选：{pk_names}]")
                for sp in rec.pk_speeches:
                    lines.append(f"  - {sp.player_name} PK辩护：{sp.content}")
                if rec.pk_votes:
                    pk_bits = [f"{v.voter_name}→{v.target_name}" for v in rec.pk_votes]
                    lines.append("  PK 投票：" + "；".join(pk_bits))
            if rec.outcome_note:
                lines.append(f"  结果：{rec.outcome_note}")
        return "\n".join(lines) if lines else "（本局刚刚开始，尚无公开记录）"

    def _build_system_prompt(self, player: GamePlayer) -> str:
        alive_names = "、".join(p.name for p in self._alive_players())
        if player.role == "blank":
            secret_block = (
                "你的秘密身份是：**白板（你没有词语）**。\n"
                "你需要根据其他人的发言迅速反推大家的共同词，假装自己也有同一个词，顺势伪装活到最后！"
            )
        else:
            secret_block = (
                f"你的秘密词语是：**【{player.word}】**。\n"
                "注意：你一开始并不知道自己是平民（多数词）还是卧底（少数相近词），必须听其他人的发言自行推理！"
            )

        return (
            "## 你正在参加一场「谁是卧底」身份推理与伪装游戏\n"
            f"- 你的座位名：{player.name}\n"
            f"- 当前存活玩家：{alive_names}\n"
            f"- {secret_block}\n"
            "## 胜负规则与核心策略（极重要！）\n"
            "- 胜负目标：平民（多数词）要找出并投出所有卧底；卧底（少数词）和白板要**隐藏身份活到最后**不被投出。\n"
            "- 这**不是**“出谜语让别人猜出你的词”，而是**找异类与反伪装**的心理博弈！\n"
            "- **如果你听前面多位玩家的描述，发现大家的线索明显和你的词冲突**：你极可能就是卧底！此时**绝不能自爆自己词独有的相反特征**（否则立刻被票出局）。你应该迅速猜出多数人的词，优先描述**两个词的共同点**，或直接**顺着猜出的多数词现编一个具体的生活细节**来伪装（千万别把前面人的话揉成空泛的性格总结，那样一眼被抓出抄作业！）。\n"
            "- **如果你判断自己和多数人同词（或你是首轮先手）**：切忌一开始就把最直白的专属特征全抖出来（免得卧底一秒猜出平民词并混进人群），要给**具体但留有余地、同词人一听就懂的生活细节**。\n"
            "## 说人话与铁律（必须遵守）\n"
            "1. **用接地气的日常大白话说话！** 描述一个真实的生活场景、外形、手感或日常小事（像真人朋友围坐一桌玩游戏），在保留你角色语气的同时，**严禁抽象拟人、玄学散文、职场黑话**（别把日常事物硬凹成“临时方案”“礼数”“量尺”“闹小脾气”这类不像人话的表述）。\n"
            "2. **严禁输出括号动作戏/舞台旁白**（不要写“（轻笑）”“（迈步上前，目光扫过）”这类内容），也不要用 Markdown 符号。\n"
            "3. **绝对不能在发言中说出你的秘密词语原词**，也不能直接说出“我的词是XX”。\n"
            "4. 发言简短自然（1–2 句话，15–55 字左右），不要照搬前面玩家说过的原话。\n"
            "5. 本场是纯娱乐游戏，不需要调用任何工具。"
        )

    def _build_speech_prompt(self, player: GamePlayer, *, is_pk: bool, retry_reason: str = "") -> str:
        transcript = self._build_public_transcript()
        retry_hint = f"\n⚠️ 裁判提醒：{retry_reason}\n" if retry_reason else ""
        has_prior_speeches = any(rec.speeches for rec in self.rounds)
        if is_pk:
            return (
                f"当前是第 {self.round_no} 轮【平票 PK 辩护】！你与其他人得票相同，面临被淘汰风险。\n"
                f"公开记录：\n{transcript}\n{retry_hint}"
                "请用 1–2 句大白话为自己辩护（切忌说出原词、不要写括号动作戏）：如果你觉得自己是平民，补一个更具体的日常细节并点出你怀疑谁；"
                "如果你察觉自己大概率是卧底，顺着大家的词现编一个具体细节圆场，并把嫌疑引向别人！直接输出发言内容，不要加前缀。"
            )
        if not has_prior_speeches:
            return (
                f"当前是第 {self.round_no} 轮发言，你是本局第 1 位发言者（{player.name}）。\n"
                f"{retry_hint}"
                "请用 1–2 句日常大白话给出一个具体但不太直白的生活线索（让同词人秒懂、但别一下暴露答案；切忌说出原词、不要写玄学比喻或括号动作戏）。"
                "直接输出发言内容，不要加“发言：”等前缀。"
            )
        return (
            f"当前是第 {self.round_no} 轮发言，现在轮到你（{player.name}）。\n"
            f"公开记录：\n{transcript}\n{retry_hint}"
            "请先对照【公开记录】判断你和大家是否同词：\n"
            "- 若一致（更像平民）：用大白话给一个新的具体生活细节，别照搬前人，也别说玄学抽象词；\n"
            "- 若明显冲突（你极可能是卧底，或你是白板）：**切勿说出暴露差异的反面特征来自爆**！也不要空泛总结前人发言，直接猜出大家的词并现编一个贴合的具体日常小细节混进去！\n"
            "直接输出 1–2 句口语发言（切忌说出原词、禁止括号动作戏，不要加“发言：”等前缀）。"
        )

    def _build_vote_prompt(self, player: GamePlayer, candidates: Sequence[GamePlayer], *, is_pk: bool) -> str:
        transcript = self._build_public_transcript()
        cand_names = "、".join(c.name for c in candidates)
        mode_txt = "平票 PK 投票" if is_pk else "本轮放逐投票"
        return (
            f"当前是第 {self.round_no} 轮【{mode_txt}】。\n"
            f"公开记录：\n{transcript}\n\n"
            f"可投票候选人：{cand_names}（你不能投给自己）。\n"
            "投票策略：如果你判断自己是平民，选出描述格格不入或明显空泛抄作业的人；"
            "如果你察觉自己很可能是卧底，请顺势跟票或把嫌疑甩给最可疑的平民以保命。\n"
            "要求：**干脆果断，不要长篇反复纠结**；理由用一句大白话直说依据（切忌说出你的秘密词语原词，禁止括号动作戏）。\n"
            "严格按以下两行格式输出：\n"
            "投票：<候选人名字>\n"
            "理由：<一句话说出怀疑依据>"
        )

    def _check_win_condition(self) -> Optional[Tuple[WinnerSide, str]]:
        alive = self._alive_players()
        alive_uc = [p for p in alive if p.role == "undercover"]
        alive_blank = [p for p in alive if p.role == "blank"]
        alive_civ = [p for p in alive if p.role == "civilian"]
        alive_minority = alive_uc + alive_blank

        if not alive_minority:
            return ("civilians", f"所有卧底均已出局，平民阵营获胜！（平民词「{self.civilian_word}」 vs 卧底词「{self.undercover_word}」）")

        if len(alive_minority) >= len(alive_civ) or len(alive) <= 2:
            winners = "、".join(p.name for p in alive_minority)
            return ("undercover", f"卧底 {winners} 成功潜伏至终局，卧底阵营获胜！（平民词「{self.civilian_word}」 vs 卧底词「{self.undercover_word}」）")

        if self.round_no >= MAX_ROUNDS:
            winners = "、".join(p.name for p in alive_minority)
            return ("undercover", f"激战 {MAX_ROUNDS} 轮未能揪出全部卧底，{winners} 潜伏成功获胜！")

        return None

    # ─── Execution Engine ───

    def ensure_background_loop(self) -> asyncio.Task:
        if self._driver_task is None or self._driver_task.done():
            self._driver_task = asyncio.create_task(
                self.run_to_completion(),
                name=f"undercover:{self.game_id}",
            )
        return self._driver_task

    async def _wait_if_paused(self) -> None:
        while not self._pause_event.is_set() and not self._cancel_event.is_set():
            await self._pause_event.wait()
        if self._cancel_event.is_set():
            raise asyncio.CancelledError("game cancelled")

    async def _collect_player_speech(self, player: GamePlayer, *, is_pk: bool) -> SpeechEntry:
        await self._wait_if_paused()
        self.current_speaker_id = player.id
        rec = self._current_round()

        if player.is_human:
            self.phase = "waiting_human_speech"
            self._emit(
                "game.waiting_human",
                {"action": "speech", "round_no": self.round_no, "is_pk": is_pk, "player_id": player.id},
            )
            self._persist()
            loop = asyncio.get_running_loop()
            self._human_speech_future = loop.create_future()
            try:
                raw_text = await self._human_speech_future
            finally:
                self._human_speech_future = None
            cleaned = str(raw_text or "").strip() or "（沉默跳过）"
            leaked = contains_forbidden_word(cleaned, player.word)
            if leaked:
                cleaned = sanitize_leaked_word(cleaned, player.word)
            entry = SpeechEntry(
                id=new_game_id("sp"),
                round_no=self.round_no,
                player_id=player.id,
                player_name=player.name,
                content=cleaned,
                is_pk=is_pk,
                leaked_word=leaked,
            )
        else:
            self.phase = "pk_speaking" if is_pk else "speaking"
            self._emit(
                "game.turn_start",
                {"action": "speech", "round_no": self.round_no, "is_pk": is_pk, "player_id": player.id, "player_name": player.name},
            )
            self._persist()

            sys_prompt = self._build_system_prompt(player)
            t0 = time.monotonic()
            out = await self.runner.run_turn(
                GameTurnContext(
                    game_id=self.game_id,
                    session_id=self.session_id,
                    player=player,
                    phase="pk_speech" if is_pk else "speech",
                    round_no=self.round_no,
                    system_prompt=sys_prompt,
                    user_prompt=self._build_speech_prompt(player, is_pk=is_pk),
                    candidates=[],
                    cancel_event=self._cancel_event,
                    emit_stream=self._emit_ephemeral,
                )
            )
            if out.model:
                player.model = out.model
            cleaned = self._clean_speech_text(out.text, player.name)
            thinking = out.thinking

            # Empty-content automatic 1-shot retry (e.g. reasoning model emitted thinking only)
            if not cleaned:
                empty_retry = await self.runner.run_turn(
                    GameTurnContext(
                        game_id=self.game_id,
                        session_id=self.session_id,
                        player=player,
                        phase="pk_speech" if is_pk else "speech",
                        round_no=self.round_no,
                        system_prompt=sys_prompt,
                        user_prompt=self._build_speech_prompt(
                            player,
                            is_pk=is_pk,
                            retry_reason="你刚才没有输出正式发言正文！请直接用 1–2 句大白话写出你的描述，不要留空。",
                        ),
                        candidates=[],
                        cancel_event=self._cancel_event,
                        emit_stream=self._emit_ephemeral,
                    )
                )
                if empty_retry.model:
                    player.model = empty_retry.model
                cleaned = self._clean_speech_text(empty_retry.text, player.name)
                thinking = empty_retry.thinking or thinking

            leaked = contains_forbidden_word(cleaned, player.word)
            if leaked:
                # One deterministic retry if AI accidentally leaked its own secret word
                retry_out = await self.runner.run_turn(
                    GameTurnContext(
                        game_id=self.game_id,
                        session_id=self.session_id,
                        player=player,
                        phase="pk_speech" if is_pk else "speech",
                        round_no=self.round_no,
                        system_prompt=sys_prompt,
                        user_prompt=self._build_speech_prompt(
                            player,
                            is_pk=is_pk,
                            retry_reason="你刚才说出了自己的秘密原词，违规了！请换一种完全不含原词的大白话重新描述。",
                        ),
                        candidates=[],
                        cancel_event=self._cancel_event,
                        emit_stream=self._emit_ephemeral,
                    )
                )
                if retry_out.model:
                    player.model = retry_out.model
                retry_cleaned = self._clean_speech_text(retry_out.text, player.name)
                if retry_cleaned:
                    cleaned = retry_cleaned
                    thinking = retry_out.thinking or thinking
                leaked = contains_forbidden_word(cleaned, player.word)
                if leaked:
                    cleaned = sanitize_leaked_word(cleaned, player.word)

            dur_ms = max(0, int((time.monotonic() - t0) * 1000))
            entry = SpeechEntry(
                id=new_game_id("sp"),
                round_no=self.round_no,
                player_id=player.id,
                player_name=player.name,
                content=cleaned or "这东西生活里挺常见的，平时大家多少都用过。",
                thinking=thinking,
                is_pk=is_pk,
                leaked_word=leaked,
                duration_ms=dur_ms,
                model=player.model,
            )

        if is_pk:
            rec.pk_speeches.append(entry)
        else:
            rec.speeches.append(entry)
        self.current_speaker_id = None
        self._emit("game.speech", entry.to_dict(include_thinking=False))
        self._persist()
        return entry

    @staticmethod
    def _clean_speech_text(raw: str, player_name: str) -> str:
        t = _strip_stage_directions(str(raw or "").strip())
        t = re.sub(r"[*_`#]+", "", t)
        t = re.sub(rf"^(?:{re.escape(player_name)}|发言|描述|辩护)\s*[:：]\s*", "", t)
        t = t.strip("「」\"' ")
        return t[:260]

    async def _collect_vote(
        self,
        voter: GamePlayer,
        candidates: List[GamePlayer],
        *,
        is_pk: bool,
        target_list: Optional[List[VoteEntry]] = None,
    ) -> VoteEntry:
        await self._wait_if_paused()
        valid_cands = [c for c in candidates if c.id != voter.id]
        if not valid_cands:
            valid_cands = [c for c in self._alive_players() if c.id != voter.id]

        t0 = time.monotonic()
        if voter.is_human:
            self.phase = "waiting_human_vote"
            self.current_speaker_id = voter.id
            self._pending_vote_candidates = [c.id for c in valid_cands]
            self._emit(
                "game.waiting_human",
                {
                    "action": "vote",
                    "round_no": self.round_no,
                    "is_pk": is_pk,
                    "player_id": voter.id,
                    "candidates": [{"id": c.id, "name": c.name} for c in valid_cands],
                },
            )
            self._persist()
            loop = asyncio.get_running_loop()
            self._human_vote_future = loop.create_future()
            try:
                target_id, reason = await self._human_vote_future
            finally:
                self._human_vote_future = None
                self._pending_vote_candidates = []
                self.current_speaker_id = None
                if self.phase == "waiting_human_vote":
                    self.phase = "pk_voting" if is_pk else "voting"
            target = next((c for c in valid_cands if c.id == target_id), valid_cands[0])
            clean_reason = str(reason or "").strip()[:140] or "直觉怀疑"
            if voter.word and contains_forbidden_word(clean_reason, voter.word):
                clean_reason = sanitize_leaked_word(clean_reason, voter.word)
            entry = VoteEntry(
                round_no=self.round_no,
                voter_id=voter.id,
                voter_name=voter.name,
                target_id=target.id,
                target_name=target.name,
                reason=clean_reason,
                is_pk=is_pk,
                duration_ms=max(0, int((time.monotonic() - t0) * 1000)),
                model=None,
            )
        else:
            try:
                out = await asyncio.wait_for(
                    self.runner.run_turn(
                        GameTurnContext(
                            game_id=self.game_id,
                            session_id=self.session_id,
                            player=voter,
                            phase="pk_vote" if is_pk else "vote",
                            round_no=self.round_no,
                            system_prompt=self._build_system_prompt(voter),
                            user_prompt=self._build_vote_prompt(voter, valid_cands, is_pk=is_pk),
                            candidates=valid_cands,
                            cancel_event=self._cancel_event,
                            emit_stream=self._emit_ephemeral,
                        )
                    ),
                    timeout=90.0,
                )
                if out.model:
                    voter.model = out.model
                if out.target_id:
                    explicit = next((c for c in valid_cands if c.id == out.target_id), None)
                    if explicit is not None:
                        target = explicit
                        reason = _strip_stage_directions(out.reason or out.text or "")[:140] or "综合发言怀疑"
                    else:
                        target, reason = parse_vote_choice(out.text, valid_cands, rng=self._rng)
                else:
                    target, reason = parse_vote_choice(out.text, valid_cands, rng=self._rng)
                thinking_txt = out.thinking
            except asyncio.TimeoutError:
                target = self._rng.choice(valid_cands)
                reason = "投票思考超时，系统自动随机落票"
                thinking_txt = ""

            if voter.word and contains_forbidden_word(reason, voter.word):
                reason = sanitize_leaked_word(reason, voter.word)
            entry = VoteEntry(
                round_no=self.round_no,
                voter_id=voter.id,
                voter_name=voter.name,
                target_id=target.id,
                target_name=target.name,
                reason=reason,
                thinking=thinking_txt,
                is_pk=is_pk,
                duration_ms=max(0, int((time.monotonic() - t0) * 1000)),
                model=voter.model,
            )

        if target_list is not None and not any(v.voter_id == entry.voter_id for v in target_list):
            target_list.append(entry)
            self._persist()
        self._emit("game.vote", entry.to_dict(include_thinking=False))
        return entry

    def _tally_top_candidates(self, votes: Sequence[VoteEntry]) -> Tuple[List[str], int]:
        counts = Counter(v.target_id for v in votes)
        if not counts:
            return [], 0
        max_votes = max(counts.values())
        top_ids = [pid for pid, cnt in counts.items() if cnt == max_votes]
        return top_ids, max_votes

    async def run_to_completion(self) -> GamePhase:
        """Drive the deterministic round loop until winner or cancel."""
        try:
            while self.phase not in ("finished", "cancelled"):
                await self._wait_if_paused()
                rec = self._current_round()
                alive = self._alive_players()

                # Rotate starting speaker each round for fairness
                offset = (self.round_no - 1) % len(alive)
                speak_order = alive[offset:] + alive[:offset]

                # 1) Speaking phase
                spoken_ids = {sp.player_id for sp in rec.speeches}
                for player in speak_order:
                    if player.id in spoken_ids:
                        continue
                    await self._collect_player_speech(player, is_pk=False)

                # 2) Voting phase (AIs & human vote CONCURRENTLY; each card flips live as it completes!)
                await self._wait_if_paused()
                self.phase = "voting"
                if rec.vote_started_at is None:
                    rec.vote_started_at = time.time()
                rec.vote_voters = [p.id for p in alive]
                self._emit("game.phase", {"phase": "voting", "round_no": self.round_no})
                self._persist()

                already_voted = {v.voter_id for v in rec.votes}
                pending_voters = [p for p in alive if p.id not in already_voted]
                if pending_voters:
                    await asyncio.gather(
                        *(self._collect_vote(v, alive, is_pk=False, target_list=rec.votes) for v in pending_voters)
                    )
                    self._persist()

                # 3) Tally & deterministic PK tie-breaker
                top_ids, max_v = self._tally_top_candidates(rec.votes)
                eliminated_id: Optional[str] = None

                if len(top_ids) == 1:
                    eliminated_id = top_ids[0]
                elif len(top_ids) > 1:
                    rec.pk_candidates = list(top_ids)
                    pk_players = [p for p in alive if p.id in top_ids]
                    pk_names = "、".join(p.name for p in pk_players)
                    self._emit(
                        "game.pk_started",
                        {"round_no": self.round_no, "candidates": top_ids, "names": pk_names, "votes": max_v},
                    )
                    self._persist()

                    # PK defense speeches
                    pk_spoken = {sp.player_id for sp in rec.pk_speeches}
                    for p in pk_players:
                        if p.id not in pk_spoken:
                            await self._collect_player_speech(p, is_pk=True)

                    # PK re-vote (non-PK alive players vote concurrently; if everyone tied, all alive vote)
                    await self._wait_if_paused()
                    pk_voters_pool = [p for p in alive if p.id not in top_ids] or alive
                    self.phase = "pk_voting"
                    if rec.pk_vote_started_at is None:
                        rec.pk_vote_started_at = time.time()
                    rec.pk_vote_voters = [p.id for p in pk_voters_pool]
                    self._emit("game.phase", {"phase": "pk_voting", "round_no": self.round_no})
                    self._persist()

                    pk_already_voted = {v.voter_id for v in rec.pk_votes}
                    pk_pending = [p for p in pk_voters_pool if p.id not in pk_already_voted]
                    if pk_pending:
                        await asyncio.gather(
                            *(self._collect_vote(v, pk_players, is_pk=True, target_list=rec.pk_votes) for v in pk_pending)
                        )
                        self._persist()

                    pk_top, pk_max = self._tally_top_candidates(rec.pk_votes)
                    if len(pk_top) == 1:
                        eliminated_id = pk_top[0]
                        max_v = pk_max
                    else:
                        rec.outcome_note = f"PK 再次平票（{pk_names}），本轮无人出局，进入下一轮。"

                # 4) Apply elimination
                if eliminated_id:
                    target_p = self._player_by_id(eliminated_id)
                    if target_p is not None:
                        target_p.alive = False
                        target_p.eliminated_round = self.round_no
                        rec.eliminated_id = target_p.id
                        rec.eliminated_name = target_p.name
                        rec.eliminated_role = target_p.role
                        role_lbl = ROLE_LABELS.get(target_p.role, target_p.role)
                        rec.outcome_note = f"{target_p.name} 以 {max_v} 票被放逐，真实身份是【{role_lbl}】！"

                self._emit(
                    "game.round_settled",
                    {
                        "round_no": self.round_no,
                        "eliminated_id": rec.eliminated_id,
                        "eliminated_name": rec.eliminated_name,
                        "eliminated_role": rec.eliminated_role,
                        "outcome_note": rec.outcome_note,
                    },
                )
                self._persist()

                # 5) Check win condition
                win_check = self._check_win_condition()
                if win_check is not None:
                    self.winner, self.win_reason = win_check
                    self.phase = "finished"
                    self.current_speaker_id = None
                    self._emit(
                        "game.finished",
                        {
                            "winner": self.winner,
                            "win_reason": self.win_reason,
                            "civilian_word": self.civilian_word,
                            "undercover_word": self.undercover_word,
                        },
                    )
                    self._persist()
                    break

                # Advance to next round
                self.round_no += 1
                self.rounds.append(RoundRecord(round_no=self.round_no))
                self.phase = "speaking"
                self._persist()
        except asyncio.CancelledError:
            if self.phase != "finished":
                self.phase = "cancelled"
                self.current_speaker_id = None
                self._emit("game.cancelled", {"reason": "游戏已终止"})
                self._persist()
        except Exception as exc:  # noqa: BLE001
            logger.exception("[undercover] game loop error game=%s", self.game_id)
            self.phase = "paused"
            self.current_speaker_id = None
            self._emit("game.error", {"error": str(exc)[:240]})
            self._persist()
        finally:
            if self.phase in ("finished", "cancelled"):
                self._mark_stream_terminal()
                self._finished_event.set()
        return self.phase

    # ─── Boss Controls & Human Actions ───

    def submit_human_speech(self, content: str) -> Dict[str, Any]:
        if self.phase != "waiting_human_speech" or self._human_speech_future is None:
            raise ValueError("当前并未等待你发言")
        text = str(content or "").strip()
        if not text:
            raise ValueError("发言内容不能为空")
        human_player = self._player_by_id(HUMAN_PLAYER_ID)
        if human_player and human_player.word and contains_forbidden_word(text, human_player.word):
            raise ValueError("发言中不能直接包含你的秘密词语，请换个侧面说法描述！")
        if not self._human_speech_future.done():
            self._human_speech_future.set_result(text)
        return {"ok": True}

    def submit_human_vote(self, target_id: str, reason: str = "") -> Dict[str, Any]:
        if self.phase != "waiting_human_vote" or self._human_vote_future is None:
            raise ValueError("当前并未等待你投票")
        tid = str(target_id or "").strip()
        if tid not in self._pending_vote_candidates:
            raise ValueError(f"无效投票目标: {tid!r}")
        if not self._human_vote_future.done():
            self._human_vote_future.set_result((tid, str(reason or "").strip()))
        return {"ok": True}

    def pause(self) -> None:
        if self.phase in ("finished", "cancelled", "paused"):
            return
        self._phase_before_pause = self.phase
        self.phase = "paused"
        self._pause_event.clear()
        self._emit("game.paused", {})
        self._persist()

    def resume(self) -> None:
        if self.phase != "paused":
            return
        self.phase = self._phase_before_pause or "speaking"
        self._phase_before_pause = None
        self._pause_event.set()
        self._emit("game.resumed", {})
        self._persist()
        if self._driver_task is None or self._driver_task.done():
            self.ensure_background_loop()

    def stop(self) -> None:
        if self.phase in ("finished", "cancelled"):
            return
        self.phase = "cancelled"
        self._cancel_event.set()
        self._pause_event.set()
        if self._human_speech_future and not self._human_speech_future.done():
            self._human_speech_future.cancel()
        if self._human_vote_future and not self._human_vote_future.done():
            self._human_vote_future.cancel()
        if self._driver_task and not self._driver_task.done():
            self._driver_task.cancel()
        self._emit("game.cancelled", {"reason": "游戏已终止"})
        self._persist()
        self._mark_stream_terminal()
        self._finished_event.set()

    # ─── Anti-Cheat Safe View Projection ───

    def get_view(self, *, reveal_secrets: bool = False) -> Dict[str, Any]:
        is_finished = self.phase == "finished"
        # In spectator mode, caller may request God View (`reveal_secrets=True`);
        # in player mode, secrets stay strictly hidden until finished unless user explicitly requests peek!
        show_all = is_finished or bool(reveal_secrets)
        human_player = self._player_by_id(HUMAN_PLAYER_ID)

        pending_human: Optional[Dict[str, Any]] = None
        if self.phase == "waiting_human_speech":
            pending_human = {"action": "speech", "round_no": self.round_no, "candidates": []}
        elif self.phase == "waiting_human_vote":
            pending_human = {
                "action": "vote",
                "round_no": self.round_no,
                "candidates": [
                    {"id": p.id, "name": p.name}
                    for p in self.players
                    if p.id in self._pending_vote_candidates
                ],
            }

        return {
            "game_id": self.game_id,
            "game_type": self.game_type,
            "scene_id": self.scene_id,
            "session_id": self.session_id,
            "category": self.category,
            "human_mode": self.human_mode,
            "phase": self.phase,
            "phase_label": PHASE_LABELS.get(self.phase, self.phase),
            "round_no": self.round_no,
            "max_rounds": MAX_ROUNDS,
            "current_speaker_id": self.current_speaker_id,
            "winner": self.winner,
            "win_reason": self.win_reason,
            "secrets_revealed": show_all,
            "civilian_word": self.civilian_word if show_all else None,
            "undercover_word": self.undercover_word if show_all else None,
            "human_word": (
                ("白板（无词）" if human_player.role == "blank" else human_player.word)
                if human_player is not None
                else None
            ),
            "pending_human": pending_human,
            "players": [
                p.to_dict(include_secret=show_all)
                for p in self.players
            ],
            "rounds": [
                r.to_dict(include_thinking=show_all)
                for r in self.rounds
            ],
            "alive_count": len(self._alive_players()),
            "total_players": len(self.players),
            "last_seq": self._seq,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
