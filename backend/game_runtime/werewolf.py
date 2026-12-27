"""Deterministic Judge Engine for Werewolf (狼人杀 · 6–12 人自适应板子).

Design invariants (absorbing battle-tested rules from standard Werewolf):
- 100% deterministic Python judge controls role dealing, night sequence
  (Guard -> Wolves Night Chat & Kill -> Witch -> Seer), dawn settlement,
  milk-pierce (同守同救), poison overriding knife, poisoned-hunter no-shoot,
  simultaneous death batch & side-kill (屠边) win checking, last words,
  secret daytime ballots, PK tie-breakers, and human action futures.
- Strict information isolation:
  * Each AI only receives public history + its own role's private knowledge.
  * In player mode, `get_view(reveal_secrets=False)` hides all other roles,
    death causes, other roles' night actions, partial ballots before tally,
    and AI internal thinking; `/ws/events` suppresses AI thinking and private
    night streams in player mode.
- Memory & tool hygiene: `defer_refine=True`, `use_tools=False`,
  `_skip_memory_context_var=True` so game banter never pollutes `MEMORY.md`.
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

logger = logging.getLogger(__name__)

HUMAN_PLAYER_ID = "__user__"
WerewolfRole = Literal["wolf", "villager", "seer", "witch", "hunter", "guard"]
HumanMode = Literal["spectator", "player"]
WerewolfWinner = Literal["good", "wolves"]
DeathCause = Literal["knife", "poison", "exile", "shot"]
WerewolfPhase = Literal[
    "night_guard",
    "night_wolves",
    "night_witch",
    "night_seer",
    "day_last_words",
    "day_hunter",
    "day_speaking",
    "day_voting",
    "pk_speaking",
    "pk_voting",
    "waiting_human",
    "paused",
    "finished",
    "cancelled",
]

MAX_DAYS = 10
_RING_BUFFER_SIZE = 500
_SUBSCRIBER_QUEUE_SIZE = 512

GOD_ROLES = frozenset({"seer", "witch", "hunter", "guard"})

ROLE_LABELS: Dict[str, str] = {
    "wolf": "狼人",
    "villager": "平民",
    "seer": "预言家",
    "witch": "女巫",
    "hunter": "猎人",
    "guard": "守卫",
}

ROLE_TIPS: Dict[str, str] = {
    "wolf": "与狼队友密谋统一刀口，白天可悍跳、倒钩或冲锋；屠光全部平民或全部神职即胜。",
    "villager": "没有夜间技能，靠逻辑、站边与票型找出所有狼人。",
    "seer": "每晚查验一名存活玩家，得知其为「好人」或「狼人」。",
    "witch": "拥有解药与毒药各一瓶，每晚至多用一瓶；全程不可自救，解药用后不再得知刀口。",
    "hunter": "被狼刀或白天放逐时可开枪带走一人；被女巫毒死不能开枪。",
    "guard": "每晚可守护一人（可自守或空守），不能连续两晚守同一人；同守同救会触发奶穿。",
}

CAUSE_LABELS: Dict[str, str] = {
    "knife": "被狼刀",
    "poison": "被毒杀",
    "exile": "被放逐",
    "shot": "被猎人带走",
}

PHASE_LABELS: Dict[str, str] = {
    "night_guard": "夜晚 · 守卫行动",
    "night_wolves": "夜晚 · 狼人密谋",
    "night_witch": "夜晚 · 女巫行动",
    "night_seer": "夜晚 · 预言家查验",
    "day_last_words": "白天 · 发表遗言",
    "day_hunter": "白天 · 猎人开枪",
    "day_speaking": "白天 · 轮流发言",
    "day_voting": "白天 · 秘密放逐投票",
    "pk_speaking": "白天 · 平票 PK 辩护",
    "pk_voting": "白天 · 平票 PK 投票",
    "waiting_human": "轮到你行动",
    "paused": "已暂停",
    "finished": "本局已结束",
    "cancelled": "已终止",
}


def new_ww_id(prefix: str = "wgame") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:10]}"


def get_werewolf_board(player_count: int) -> Tuple[List[WerewolfRole], str]:
    """Return balanced role list & board title for 6–12 players."""
    boards: Dict[int, Tuple[List[WerewolfRole], str]] = {
        6: (["wolf", "wolf", "villager", "villager", "seer", "witch"], "6人经典预女"),
        7: (["wolf", "wolf", "villager", "villager", "seer", "witch", "hunter"], "7人预女猎"),
        8: (["wolf", "wolf", "wolf", "villager", "villager", "seer", "witch", "hunter"], "8人预女猎"),
        9: (["wolf", "wolf", "wolf", "villager", "villager", "villager", "seer", "witch", "hunter"], "9人标准预女猎"),
        10: (["wolf", "wolf", "wolf", "villager", "villager", "villager", "seer", "witch", "hunter", "guard"], "10人预女猎守"),
        11: (["wolf", "wolf", "wolf", "villager", "villager", "villager", "villager", "seer", "witch", "hunter", "guard"], "11人预女猎守"),
        12: (["wolf", "wolf", "wolf", "wolf", "villager", "villager", "villager", "villager", "seer", "witch", "hunter", "guard"], "12人标准预女猎守"),
    }
    if player_count not in boards:
        raise ValueError("「狼人杀」目前支持 6–12 位玩家（含亲自下场时的你自己）")
    roles, title = boards[player_count]
    return list(roles), title


def describe_board(player_count: int) -> Dict[str, Any]:
    roles, title = get_werewolf_board(player_count)
    counts = Counter(roles)
    return {
        "player_count": player_count,
        "title": title,
        "wolves": counts["wolf"],
        "villagers": counts["villager"],
        "gods": [ROLE_LABELS[r] for r in ("seer", "witch", "hunter", "guard") if counts[r] > 0],
    }


def seat_label(seat_index: int, name: str = "") -> str:
    num = f"{seat_index + 1}号"
    return f"{num} {name}".strip() if name else num


@dataclass
class WerewolfPlayer:
    id: str
    name: str
    is_human: bool = False
    role: WerewolfRole = "villager"
    alive: bool = True
    death_day: Optional[int] = None
    death_cause: Optional[DeathCause] = None
    seat_index: int = 0
    model: Optional[str] = None

    @property
    def camp(self) -> Literal["wolves", "good"]:
        return "wolves" if self.role == "wolf" else "good"

    def to_dict(self, *, include_secret: bool = False, viewer_is_wolf: bool = False) -> Dict[str, Any]:
        reveal_this_role = include_secret or (viewer_is_wolf and self.role == "wolf")
        out: Dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "is_human": self.is_human,
            "alive": self.alive,
            "death_day": self.death_day,
            "seat_index": self.seat_index,
            "model": self.model,
            "role": self.role if reveal_this_role else None,
            "role_label": ROLE_LABELS[self.role] if reveal_this_role else None,
            "camp": self.camp if reveal_this_role else None,
            "death_cause": self.death_cause if include_secret else None,
            "death_cause_label": CAUSE_LABELS.get(self.death_cause, "") if (include_secret and self.death_cause) else None,
        }
        return out

    def to_persist_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "is_human": self.is_human,
            "role": self.role,
            "alive": self.alive,
            "death_day": self.death_day,
            "death_cause": self.death_cause,
            "seat_index": self.seat_index,
            "model": self.model,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "WerewolfPlayer":
        role = d.get("role", "villager")
        if role not in ROLE_LABELS:
            role = "villager"
        cause = d.get("death_cause")
        if cause not in CAUSE_LABELS:
            cause = None
        return cls(
            id=str(d["id"]),
            name=str(d.get("name") or d["id"]),
            is_human=bool(d.get("is_human", False)),
            role=role,  # type: ignore[arg-type]
            alive=bool(d.get("alive", True)),
            death_day=d.get("death_day"),
            death_cause=cause,  # type: ignore[arg-type]
            seat_index=int(d.get("seat_index", 0)),
            model=d.get("model"),
        )


@dataclass
class WerewolfSpeech:
    id: str
    day_no: int
    player_id: str
    player_name: str
    seat_index: int
    content: str
    kind: Literal["day", "pk", "last_words", "wolf_chat"] = "day"
    thinking: str = ""
    duration_ms: int = 0
    model: Optional[str] = None
    ts: float = field(default_factory=time.time)

    def to_dict(self, *, include_thinking: bool = False) -> Dict[str, Any]:
        return {
            "id": self.id,
            "day_no": self.day_no,
            "player_id": self.player_id,
            "player_name": self.player_name,
            "seat_index": self.seat_index,
            "content": self.content,
            "kind": self.kind,
            "thinking": self.thinking if include_thinking else "",
            "duration_ms": self.duration_ms,
            "model": self.model,
            "ts": self.ts,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "WerewolfSpeech":
        kind = d.get("kind", "day")
        if kind not in ("day", "pk", "last_words", "wolf_chat"):
            kind = "day"
        return cls(
            id=str(d.get("id") or new_ww_id("wsp")),
            day_no=int(d.get("day_no", 1)),
            player_id=str(d["player_id"]),
            player_name=str(d.get("player_name") or d["player_id"]),
            seat_index=int(d.get("seat_index", 0)),
            content=str(d.get("content") or ""),
            kind=kind,  # type: ignore[arg-type]
            thinking=str(d.get("thinking") or ""),
            duration_ms=int(d.get("duration_ms") or 0),
            model=d.get("model"),
            ts=float(d.get("ts", time.time())),
        )


@dataclass
class WerewolfVote:
    day_no: int
    voter_id: str
    voter_name: str
    voter_seat: int
    target_id: Optional[str]
    target_name: Optional[str]
    target_seat: Optional[int]
    reason: str = ""
    thinking: str = ""
    is_pk: bool = False
    duration_ms: int = 0
    model: Optional[str] = None
    ts: float = field(default_factory=time.time)

    def to_dict(self, *, include_thinking: bool = False, sealed: bool = False) -> Dict[str, Any]:
        return {
            "day_no": self.day_no,
            "voter_id": self.voter_id,
            "voter_name": self.voter_name,
            "voter_seat": self.voter_seat,
            "target_id": None if sealed else self.target_id,
            "target_name": None if sealed else self.target_name,
            "target_seat": None if sealed else self.target_seat,
            "reason": "" if sealed else self.reason,
            "thinking": (self.thinking if (include_thinking and not sealed) else ""),
            "is_pk": self.is_pk,
            "sealed": sealed,
            "duration_ms": self.duration_ms,
            "model": self.model,
            "ts": self.ts,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "WerewolfVote":
        return cls(
            day_no=int(d.get("day_no", 1)),
            voter_id=str(d["voter_id"]),
            voter_name=str(d.get("voter_name") or d["voter_id"]),
            voter_seat=int(d.get("voter_seat", 0)),
            target_id=d.get("target_id"),
            target_name=d.get("target_name"),
            target_seat=d.get("target_seat"),
            reason=str(d.get("reason") or ""),
            thinking=str(d.get("thinking") or ""),
            is_pk=bool(d.get("is_pk", False)),
            duration_ms=int(d.get("duration_ms") or 0),
            model=d.get("model"),
            ts=float(d.get("ts", time.time())),
        )


@dataclass
class NightDeathRecord:
    player_id: str
    player_name: str
    seat_index: int
    cause: DeathCause

    def to_dict(self, *, include_cause: bool = False) -> Dict[str, Any]:
        return {
            "player_id": self.player_id,
            "player_name": self.player_name,
            "seat_index": self.seat_index,
            "cause": self.cause if include_cause else None,
            "cause_label": CAUSE_LABELS.get(self.cause, "") if include_cause else None,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "NightDeathRecord":
        cause = d.get("cause", "knife")
        if cause not in CAUSE_LABELS:
            cause = "knife"
        return cls(
            player_id=str(d["player_id"]),
            player_name=str(d.get("player_name") or d["player_id"]),
            seat_index=int(d.get("seat_index", 0)),
            cause=cause,  # type: ignore[arg-type]
        )


@dataclass
class HunterShotRecord:
    hunter_id: str
    hunter_name: str
    hunter_seat: int
    target_id: Optional[str]
    target_name: Optional[str]
    target_seat: Optional[int]
    note: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "hunter_id": self.hunter_id,
            "hunter_name": self.hunter_name,
            "hunter_seat": self.hunter_seat,
            "target_id": self.target_id,
            "target_name": self.target_name,
            "target_seat": self.target_seat,
            "note": self.note,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "HunterShotRecord":
        return cls(
            hunter_id=str(d["hunter_id"]),
            hunter_name=str(d.get("hunter_name") or d["hunter_id"]),
            hunter_seat=int(d.get("hunter_seat", 0)),
            target_id=d.get("target_id"),
            target_name=d.get("target_name"),
            target_seat=d.get("target_seat"),
            note=str(d.get("note") or ""),
        )


@dataclass
class DayRecord:
    day_no: int
    # Private night ledger (strictly filtered in `to_dict` unless God View / finished / matching role)
    guard_target_id: Optional[str] = None
    guard_target_name: Optional[str] = None
    guard_note: str = ""
    wolf_chats: List[WerewolfSpeech] = field(default_factory=list)
    wolf_kill_id: Optional[str] = None
    wolf_kill_name: Optional[str] = None
    witch_mode: Optional[Literal["save", "poison", "pass"]] = None
    witch_target_id: Optional[str] = None
    witch_target_name: Optional[str] = None
    witch_note: str = ""
    seer_target_id: Optional[str] = None
    seer_target_name: Optional[str] = None
    seer_result: Optional[Literal["good", "wolf"]] = None
    milk_pierced: bool = False
    night_resolved: bool = False
    # Public dawn & day records
    night_deaths: List[NightDeathRecord] = field(default_factory=list)
    dawn_announcement: str = ""
    last_words: List[WerewolfSpeech] = field(default_factory=list)
    hunter_shots: List[HunterShotRecord] = field(default_factory=list)
    speeches: List[WerewolfSpeech] = field(default_factory=list)
    votes: List[WerewolfVote] = field(default_factory=list)
    vote_started_at: Optional[float] = None
    vote_voters: List[str] = field(default_factory=list)
    pk_candidates: List[str] = field(default_factory=list)
    pk_speeches: List[WerewolfSpeech] = field(default_factory=list)
    pk_votes: List[WerewolfVote] = field(default_factory=list)
    pk_vote_started_at: Optional[float] = None
    pk_vote_voters: List[str] = field(default_factory=list)
    exiled_id: Optional[str] = None
    exiled_name: Optional[str] = None
    outcome_note: str = ""

    def to_dict(
        self,
        *,
        include_secrets: bool = False,
        viewer_role: Optional[WerewolfRole] = None,
    ) -> Dict[str, Any]:
        night_info: Optional[Dict[str, Any]] = None
        if include_secrets:
            night_info = {
                "guard_target_id": self.guard_target_id,
                "guard_target_name": self.guard_target_name,
                "guard_note": self.guard_note,
                "wolf_chats": [s.to_dict(include_thinking=True) for s in self.wolf_chats],
                "wolf_kill_id": self.wolf_kill_id,
                "wolf_kill_name": self.wolf_kill_name,
                "witch_mode": self.witch_mode,
                "witch_target_id": self.witch_target_id,
                "witch_target_name": self.witch_target_name,
                "witch_note": self.witch_note,
                "seer_target_id": self.seer_target_id,
                "seer_target_name": self.seer_target_name,
                "seer_result": self.seer_result,
                "milk_pierced": self.milk_pierced,
            }
        elif viewer_role == "wolf":
            night_info = {
                "wolf_chats": [s.to_dict(include_thinking=False) for s in self.wolf_chats],
                "wolf_kill_id": self.wolf_kill_id,
                "wolf_kill_name": self.wolf_kill_name,
            }
        elif viewer_role == "seer" and self.seer_target_id:
            night_info = {
                "seer_target_id": self.seer_target_id,
                "seer_target_name": self.seer_target_name,
                "seer_result": self.seer_result,
            }
        elif viewer_role == "witch" and self.witch_mode:
            night_info = {
                "witch_mode": self.witch_mode,
                "witch_target_id": self.witch_target_id,
                "witch_target_name": self.witch_target_name,
            }
        elif viewer_role == "guard" and self.night_resolved:
            night_info = {
                "guard_target_id": self.guard_target_id,
                "guard_target_name": self.guard_target_name,
            }

        votes_complete = (not self.vote_voters) or (len(self.votes) >= len(self.vote_voters))
        pk_votes_complete = (not self.pk_vote_voters) or (len(self.pk_votes) >= len(self.pk_vote_voters))

        return {
            "day_no": self.day_no,
            "night_resolved": self.night_resolved,
            "night_info": night_info,
            "night_deaths": [d.to_dict(include_cause=include_secrets) for d in self.night_deaths],
            "dawn_announcement": self.dawn_announcement,
            "last_words": [s.to_dict(include_thinking=include_secrets) for s in self.last_words],
            "hunter_shots": [h.to_dict() for h in self.hunter_shots],
            "speeches": [s.to_dict(include_thinking=include_secrets) for s in self.speeches],
            "votes": [
                v.to_dict(
                    include_thinking=include_secrets,
                    sealed=(not include_secrets and not votes_complete and v.voter_id != HUMAN_PLAYER_ID),
                )
                for v in self.votes
            ],
            "vote_started_at": self.vote_started_at,
            "vote_voters": list(self.vote_voters),
            "pk_candidates": list(self.pk_candidates),
            "pk_speeches": [s.to_dict(include_thinking=include_secrets) for s in self.pk_speeches],
            "pk_votes": [
                v.to_dict(
                    include_thinking=include_secrets,
                    sealed=(not include_secrets and not pk_votes_complete and v.voter_id != HUMAN_PLAYER_ID),
                )
                for v in self.pk_votes
            ],
            "pk_vote_started_at": self.pk_vote_started_at,
            "pk_vote_voters": list(self.pk_vote_voters),
            "exiled_id": self.exiled_id,
            "exiled_name": self.exiled_name,
            "outcome_note": self.outcome_note,
        }

    def to_persist_dict(self) -> Dict[str, Any]:
        return {
            "day_no": self.day_no,
            "guard_target_id": self.guard_target_id,
            "guard_target_name": self.guard_target_name,
            "guard_note": self.guard_note,
            "wolf_chats": [s.to_dict(include_thinking=True) for s in self.wolf_chats],
            "wolf_kill_id": self.wolf_kill_id,
            "wolf_kill_name": self.wolf_kill_name,
            "witch_mode": self.witch_mode,
            "witch_target_id": self.witch_target_id,
            "witch_target_name": self.witch_target_name,
            "witch_note": self.witch_note,
            "seer_target_id": self.seer_target_id,
            "seer_target_name": self.seer_target_name,
            "seer_result": self.seer_result,
            "milk_pierced": self.milk_pierced,
            "night_resolved": self.night_resolved,
            "night_deaths": [d.to_dict(include_cause=True) for d in self.night_deaths],
            "dawn_announcement": self.dawn_announcement,
            "last_words": [s.to_dict(include_thinking=True) for s in self.last_words],
            "hunter_shots": [h.to_dict() for h in self.hunter_shots],
            "speeches": [s.to_dict(include_thinking=True) for s in self.speeches],
            "votes": [v.to_dict(include_thinking=True) for v in self.votes],
            "vote_started_at": self.vote_started_at,
            "vote_voters": list(self.vote_voters),
            "pk_candidates": list(self.pk_candidates),
            "pk_speeches": [s.to_dict(include_thinking=True) for s in self.pk_speeches],
            "pk_votes": [v.to_dict(include_thinking=True) for v in self.pk_votes],
            "pk_vote_started_at": self.pk_vote_started_at,
            "pk_vote_voters": list(self.pk_vote_voters),
            "exiled_id": self.exiled_id,
            "exiled_name": self.exiled_name,
            "outcome_note": self.outcome_note,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any]) -> "DayRecord":
        wm = d.get("witch_mode")
        if wm not in ("save", "poison", "pass"):
            wm = None
        sr = d.get("seer_result")
        if sr not in ("good", "wolf"):
            sr = None
        return cls(
            day_no=int(d.get("day_no", 1)),
            guard_target_id=d.get("guard_target_id"),
            guard_target_name=d.get("guard_target_name"),
            guard_note=str(d.get("guard_note") or ""),
            wolf_chats=[WerewolfSpeech.from_dict(x) for x in (d.get("wolf_chats") or [])],
            wolf_kill_id=d.get("wolf_kill_id"),
            wolf_kill_name=d.get("wolf_kill_name"),
            witch_mode=wm,  # type: ignore[arg-type]
            witch_target_id=d.get("witch_target_id"),
            witch_target_name=d.get("witch_target_name"),
            witch_note=str(d.get("witch_note") or ""),
            seer_target_id=d.get("seer_target_id"),
            seer_target_name=d.get("seer_target_name"),
            seer_result=sr,  # type: ignore[arg-type]
            milk_pierced=bool(d.get("milk_pierced", False)),
            night_resolved=bool(d.get("night_resolved", False)),
            night_deaths=[NightDeathRecord.from_dict(x) for x in (d.get("night_deaths") or [])],
            dawn_announcement=str(d.get("dawn_announcement") or ""),
            last_words=[WerewolfSpeech.from_dict(x) for x in (d.get("last_words") or [])],
            hunter_shots=[HunterShotRecord.from_dict(x) for x in (d.get("hunter_shots") or [])],
            speeches=[WerewolfSpeech.from_dict(x) for x in (d.get("speeches") or [])],
            votes=[WerewolfVote.from_dict(x) for x in (d.get("votes") or [])],
            vote_started_at=d.get("vote_started_at"),
            vote_voters=[str(x) for x in (d.get("vote_voters") or [])],
            pk_candidates=[str(x) for x in (d.get("pk_candidates") or [])],
            pk_speeches=[WerewolfSpeech.from_dict(x) for x in (d.get("pk_speeches") or [])],
            pk_votes=[WerewolfVote.from_dict(x) for x in (d.get("pk_votes") or [])],
            pk_vote_started_at=d.get("pk_vote_started_at"),
            pk_vote_voters=[str(x) for x in (d.get("pk_vote_voters") or [])],
            exiled_id=d.get("exiled_id"),
            exiled_name=d.get("exiled_name"),
            outcome_note=str(d.get("outcome_note") or ""),
        )


@dataclass
class WerewolfTurnContext:
    game_id: str
    player: WerewolfPlayer
    action_kind: Literal[
        "guard",
        "wolf_chat",
        "wolf_kill",
        "witch",
        "seer",
        "day_speech",
        "pk_speech",
        "last_words",
        "vote",
        "pk_vote",
        "hunter_shoot",
    ]
    day_no: int
    system_prompt: str
    user_prompt: str
    candidates: List[WerewolfPlayer]
    cancel_event: asyncio.Event
    emit_stream: Callable[[Dict[str, Any]], Awaitable[None]]
    session_id: Optional[str] = None


@dataclass
class WerewolfTurnOutput:
    text: str
    thinking: str = ""
    model: Optional[str] = None
    # Optional structured overrides (used by deterministic scripted tests)
    target_id: Optional[str] = None
    mode: Optional[str] = None  # e.g. "save" | "poison" | "pass" | "abstain" | "skip"
    reason: Optional[str] = None


class WerewolfTurnRunner(Protocol):
    async def run_turn(self, ctx: WerewolfTurnContext) -> WerewolfTurnOutput:
        ...


class LiuruyanWerewolfRunner:
    """Zero-tool, memory-isolated streaming runner bridging Werewolf to native 柳如烟 Agent."""

    async def run_turn(self, ctx: WerewolfTurnContext) -> WerewolfTurnOutput:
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
            logger.warning("[werewolf_runner] model resolve fallback agent=%s: %s", agent_id, exc)

        virtual_sid = f"ww_{ctx.game_id}_{agent_id}"
        accounting_sid = (ctx.session_id or "").strip() or f"ww_{ctx.game_id}"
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
                        raise asyncio.CancelledError("werewolf turn cancelled")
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
                                    "seat_index": ctx.player.seat_index,
                                    "action_kind": ctx.action_kind,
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
                                    "seat_index": ctx.player.seat_index,
                                    "action_kind": ctx.action_kind,
                                    "text": tdelta,
                                }
                            )
        finally:
            _skip_memory_context_var.reset(skip_token)

        resolved_model = getattr(call_config, "model", None) if call_config else None
        return WerewolfTurnOutput(
            text="".join(text_chunks).strip(),
            thinking="".join(think_chunks).strip(),
            model=str(resolved_model) if resolved_model else ctx.player.model,
        )


# ─── Deterministic Parsers (Seat Number / Name / Skip / Witch Mode) ───

_SKIP_TOKENS = ("空守", "空刀", "弃票", "不开枪", "不用", "跳过", "放弃", "无", "不救", "不毒", "pass", "none", "skip")


def _extract_field_line(text: str, prefixes: Sequence[str]) -> Optional[str]:
    for line in str(text or "").splitlines():
        clean = line.strip()
        for pref in prefixes:
            m = re.match(rf"^(?:[*_`\-\s]*){re.escape(pref)}\s*[:：]\s*(.+)$", clean, flags=re.IGNORECASE)
            if m:
                return m.group(1).strip()
    return None


def match_player_from_text(
    text: str,
    candidates: Sequence[WerewolfPlayer],
) -> Optional[WerewolfPlayer]:
    """Resolve a candidate by seat number (`3号` / `03`) or player name/id."""
    raw = str(text or "").strip()
    if not raw or not candidates:
        return None
    low = raw.lower()

    # 1) Exact match on id or name
    for c in candidates:
        if low == c.id.lower() or low == c.name.strip().lower():
            return c

    # 2) Explicit seat number e.g. "3号" / "03号" / "第3位"
    for m in re.finditer(r"(?:第)?0?(\d{1,2})\s*(?:号位|号|位)", raw):
        seat_num = int(m.group(1))
        for c in candidates:
            if c.seat_index + 1 == seat_num:
                return c

    # 3) Substring match on longest name first
    for c in sorted(candidates, key=lambda x: len(x.name), reverse=True):
        if c.name and c.name.lower() in low:
            return c
        if c.id.lower() in low:
            return c

    # 4) Bare number fallback when the line itself is just a number like "3"
    m_bare = re.fullmatch(r"0?(\d{1,2})", raw)
    if m_bare:
        seat_num = int(m_bare.group(1))
        for c in candidates:
            if c.seat_index + 1 == seat_num:
                return c
    return None


def _is_skip_answer(text: str) -> bool:
    s = str(text or "").strip().lower()
    if not s:
        return True
    return any(tok in s for tok in _SKIP_TOKENS)


def parse_target_choice(
    raw_text: str,
    candidates: Sequence[WerewolfPlayer],
    *,
    allow_none: bool,
    field_prefixes: Sequence[str] = ("目标", "选择", "刀口", "守护", "查验", "开枪", "投票"),
    rng: Optional[random.Random] = None,
) -> Tuple[Optional[WerewolfPlayer], str]:
    """Parse structured target choice + optional reason from AI text."""
    target_line = _extract_field_line(raw_text, field_prefixes)
    reason_line = _extract_field_line(raw_text, ("理由", "原因", "说明")) or ""

    if target_line is not None:
        if allow_none and _is_skip_answer(target_line):
            return None, reason_line[:160]
        hit = match_player_from_text(target_line, candidates)
        if hit is not None:
            return hit, reason_line[:160]

    # Try full text matching
    if allow_none and _is_skip_answer(raw_text) and match_player_from_text(raw_text, candidates) is None:
        return None, reason_line[:160]
    hit_full = match_player_from_text(raw_text, candidates)
    if hit_full is not None:
        return hit_full, (reason_line or raw_text.strip().splitlines()[-1])[:160]

    if allow_none:
        return None, reason_line[:160]
    if not candidates:
        return None, reason_line[:160]
    picker = rng or random
    return picker.choice(list(candidates)), (reason_line or "直觉判断")[:160]


def parse_witch_choice(
    raw_text: str,
    *,
    can_save: bool,
    can_poison: bool,
    poison_candidates: Sequence[WerewolfPlayer],
) -> Tuple[Literal["save", "poison", "pass"], Optional[WerewolfPlayer], str]:
    action_line = _extract_field_line(raw_text, ("行动", "选择", "决定", "操作")) or raw_text
    target_line = _extract_field_line(raw_text, ("目标", "毒杀", "毒")) or raw_text
    reason = (_extract_field_line(raw_text, ("理由", "原因", "说明")) or "")[:140]
    low = action_line.lower()

    wants_save = any(k in low for k in ("解药", "救人", "救他", "救她", "开解药", "使用解药", "save")) and not any(
        k in low for k in ("不救", "不用解药", "留着解药")
    )
    wants_poison = any(k in low for k in ("毒药", "毒杀", "开毒", "使用毒药", "毒死", "poison")) and not any(
        k in low for k in ("不毒", "不用毒")
    )

    if can_save and wants_save:
        return "save", None, reason
    if can_poison and wants_poison:
        victim = match_player_from_text(target_line, poison_candidates)
        if victim is not None:
            return "poison", victim, reason
    return "pass", None, reason


def clean_speech_output(raw: str, player_name: str) -> str:
    t = str(raw or "").strip()
    # Strip markdown headings / bullet markers / code fences to keep speech natural
    t = re.sub(r"```[\s\S]*?```", "", t)
    t = re.sub(r"(?m)^\s*[-*•]\s+", "", t)
    t = re.sub(r"[*_`#]+", "", t)
    t = re.sub(rf"^(?:{re.escape(player_name)}|发言|遗言|辩护|密谋)\s*[:：]\s*", "", t)
    t = re.sub(r"\n{2,}", "\n", t).strip("「」\"' ")
    return t[:520]


class WerewolfGameRuntime:
    """Deterministic event-driven state machine for a Werewolf match."""

    def __init__(
        self,
        *,
        game_id: str,
        players: List[WerewolfPlayer],
        board_title: str,
        human_mode: HumanMode = "spectator",
        allow_witch_self_save: bool = False,
        wolf_discussion: bool = True,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        runner: Optional[WerewolfTurnRunner] = None,
        state_path: Optional[Path] = None,
        rng_seed: Optional[int] = None,
    ) -> None:
        self.game_id = game_id
        self.game_type = "werewolf"
        self.board_title = board_title
        self.scene_id = scene_id
        self.session_id = session_id
        self.players: List[WerewolfPlayer] = players
        self.human_mode: HumanMode = human_mode
        self.allow_witch_self_save = bool(allow_witch_self_save)
        self.wolf_discussion = bool(wolf_discussion)
        self.runner: WerewolfTurnRunner = runner or LiuruyanWerewolfRunner()
        self.state_path = state_path
        self._rng = random.Random(rng_seed) if rng_seed is not None else random.Random()

        self.phase: WerewolfPhase = "night_guard"
        self.day_no: int = 1
        self.days: List[DayRecord] = [DayRecord(day_no=1)]
        self.current_actor_id: Optional[str] = None
        self.winner: Optional[WerewolfWinner] = None
        self.win_reason: str = ""
        self.created_at: float = time.time()
        self.updated_at: float = self.created_at

        # Persistent role ability trackers
        self.witch_antidote: bool = True
        self.witch_poison: bool = True
        self.last_guard_target_id: Optional[str] = None
        self.seer_inspections: List[Dict[str, Any]] = []

        # Pending human action synchronization
        self._human_action_future: Optional[asyncio.Future[Dict[str, Any]]] = None
        self._pending_human: Optional[Dict[str, Any]] = None

        # Pause / resume / cancel
        self._pause_event = asyncio.Event()
        self._pause_event.set()
        self._phase_before_pause: Optional[WerewolfPhase] = None
        self._cancel_event = asyncio.Event()
        self._driver_task: Optional[asyncio.Task] = None
        self._finished_event = asyncio.Event()

        # Event pub/sub for /ws/events (`game:<game_id>`)
        self._seq: int = 0
        self._event_ring: Deque[Dict[str, Any]] = deque(maxlen=_RING_BUFFER_SIZE)
        self._subscribers: List[asyncio.Queue[Optional[Dict[str, Any]]]] = []
        self._terminal_closed: bool = False

    @classmethod
    def create_new(
        cls,
        *,
        ai_participants: Sequence[Tuple[str, str, Optional[str]]],
        human_mode: HumanMode = "spectator",
        human_name: str = "我",
        allow_witch_self_save: bool = False,
        wolf_discussion: bool = True,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        runner: Optional[WerewolfTurnRunner] = None,
        state_path: Optional[Path] = None,
        rng_seed: Optional[int] = None,
    ) -> "WerewolfGameRuntime":
        rng = random.Random(rng_seed) if rng_seed is not None else random.Random()
        roster: List[WerewolfPlayer] = []
        seen: set[str] = set()
        for aid, aname, amodel in ai_participants:
            cid = str(aid).strip()
            if not cid or cid in seen:
                continue
            seen.add(cid)
            roster.append(WerewolfPlayer(id=cid, name=str(aname or cid).strip(), is_human=False, model=amodel))

        if human_mode == "player":
            roster.append(
                WerewolfPlayer(
                    id=HUMAN_PLAYER_ID,
                    name=str(human_name or "我").strip() or "我",
                    is_human=True,
                )
            )

        roles, board_title = get_werewolf_board(len(roster))
        rng.shuffle(roster)
        rng.shuffle(roles)
        for idx, (player, role) in enumerate(zip(roster, roles)):
            player.seat_index = idx
            player.role = role

        rt = cls(
            game_id=new_ww_id("wgame"),
            players=roster,
            board_title=board_title,
            human_mode=human_mode,
            allow_witch_self_save=allow_witch_self_save,
            wolf_discussion=wolf_discussion,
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
                "game_type": "werewolf",
                "board_title": board_title,
                "player_count": len(roster),
                "human_mode": human_mode,
            },
        )
        rt._persist()
        return rt

    # ─── Pub/Sub & Persistence ───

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
        action_kind = str(data.get("action_kind") or "")
        # Only stream public daytime / PK / last-words speeches (and wolf_chat ONLY in spectator mode or when human is wolf!)
        if action_kind in ("guard", "wolf_kill", "witch", "seer", "vote", "pk_vote", "hunter_shoot"):
            return
        if data.get("kind") == "thinking" and self.human_mode == "player" and self.phase != "finished":
            return
        if action_kind == "wolf_chat" and self.human_mode == "player" and self.phase != "finished":
            hp = self._player_by_id(HUMAN_PLAYER_ID)
            if hp is None or hp.role != "wolf":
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
            "board_title": self.board_title,
            "scene_id": self.scene_id,
            "session_id": self.session_id,
            "human_mode": self.human_mode,
            "allow_witch_self_save": self.allow_witch_self_save,
            "wolf_discussion": self.wolf_discussion,
            "phase": self.phase,
            "day_no": self.day_no,
            "current_actor_id": self.current_actor_id,
            "winner": self.winner,
            "win_reason": self.win_reason,
            "witch_antidote": self.witch_antidote,
            "witch_poison": self.witch_poison,
            "last_guard_target_id": self.last_guard_target_id,
            "seer_inspections": list(self.seer_inspections),
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "seq": self._seq,
            "players": [p.to_persist_dict() for p in self.players],
            "days": [d.to_persist_dict() for d in self.days],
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
            logger.warning("[werewolf] persist failed game=%s: %s", self.game_id, exc)

    @classmethod
    def hydrate(
        cls,
        data: Dict[str, Any],
        *,
        runner: Optional[WerewolfTurnRunner] = None,
        state_path: Optional[Path] = None,
    ) -> "WerewolfGameRuntime":
        players = [WerewolfPlayer.from_dict(p) for p in (data.get("players") or [])]
        rt = cls(
            game_id=str(data["game_id"]),
            players=players,
            board_title=str(data.get("board_title") or f"{len(players)}人狼人杀"),
            human_mode="player" if data.get("human_mode") == "player" else "spectator",
            allow_witch_self_save=bool(data.get("allow_witch_self_save", False)),
            wolf_discussion=bool(data.get("wolf_discussion", True)),
            scene_id=data.get("scene_id"),
            session_id=data.get("session_id"),
            runner=runner,
            state_path=state_path,
        )
        raw_phase = str(data.get("phase") or "finished")
        rt.phase = raw_phase if raw_phase in PHASE_LABELS else "finished"  # type: ignore[assignment]
        rt.day_no = int(data.get("day_no", 1))
        rt.days = [DayRecord.from_dict(x) for x in (data.get("days") or [])] or [DayRecord(day_no=1)]
        rt.current_actor_id = data.get("current_actor_id")
        rt.winner = data.get("winner")
        rt.win_reason = str(data.get("win_reason") or "")
        rt.witch_antidote = bool(data.get("witch_antidote", True))
        rt.witch_poison = bool(data.get("witch_poison", True))
        rt.last_guard_target_id = data.get("last_guard_target_id")
        rt.seer_inspections = list(data.get("seer_inspections") or [])
        rt.created_at = float(data.get("created_at", time.time()))
        rt.updated_at = float(data.get("updated_at", rt.created_at))
        rt._seq = int(data.get("seq", 0))
        if rt.phase in ("finished", "cancelled"):
            rt._terminal_closed = True
            rt._finished_event.set()
        else:
            rt.phase = "paused"
            rt._pause_event.clear()
        return rt

    # ─── Helpers ───

    def _alive_players(self) -> List[WerewolfPlayer]:
        return [p for p in self.players if p.alive]

    def _alive_by_role(self, role: WerewolfRole) -> List[WerewolfPlayer]:
        return [p for p in self.players if p.alive and p.role == role]

    def _player_by_id(self, pid: Optional[str]) -> Optional[WerewolfPlayer]:
        if not pid:
            return None
        for p in self.players:
            if p.id == pid:
                return p
        return None

    def _current_day(self) -> DayRecord:
        if not self.days or self.days[-1].day_no != self.day_no:
            self.days.append(DayRecord(day_no=self.day_no))
        return self.days[-1]

    def _seat_roster_text(self) -> str:
        bits = []
        for p in self.players:
            st = "存活" if p.alive else f"已出局(第{p.death_day or '?'}天)"
            bits.append(f"{seat_label(p.seat_index, p.name)}[{st}]")
        return "、".join(bits)

    def _build_public_history_text(self) -> str:
        lines: List[str] = []
        for rec in self.days:
            if not rec.dawn_announcement and not rec.speeches and not rec.votes and not rec.outcome_note:
                continue
            lines.append(f"【第 {rec.day_no} 天】")
            if rec.dawn_announcement:
                lines.append(f"  天亮播报：{rec.dawn_announcement}")
            for h in rec.hunter_shots:
                lines.append(f"  猎人开枪：{h.note}")
            for lw in rec.last_words:
                lines.append(f"  {seat_label(lw.seat_index, lw.player_name)} 遗言：{lw.content}")
            for sp in rec.speeches:
                lines.append(f"  - {seat_label(sp.seat_index, sp.player_name)}：{sp.content}")
            if rec.votes:
                vbits = [
                    f"{v.voter_seat + 1}号→{(str(v.target_seat + 1) + '号') if v.target_seat is not None else '弃票'}"
                    for v in rec.votes
                ]
                lines.append("  放逐票型：" + "，".join(vbits))
            if rec.pk_candidates:
                pk_txt = "、".join(
                    seat_label(p.seat_index, p.name)
                    for pid in rec.pk_candidates
                    if (p := self._player_by_id(pid)) is not None
                )
                lines.append(f"  [平票 PK：{pk_txt}]")
                for sp in rec.pk_speeches:
                    lines.append(f"  - {seat_label(sp.seat_index, sp.player_name)} PK辩护：{sp.content}")
                if rec.pk_votes:
                    pkv = [
                        f"{v.voter_seat + 1}号→{(str(v.target_seat + 1) + '号') if v.target_seat is not None else '弃票'}"
                        for v in rec.pk_votes
                    ]
                    lines.append("  PK 票型：" + "，".join(pkv))
            if rec.outcome_note:
                lines.append(f"  结果：{rec.outcome_note}")
        return "\n".join(lines) if lines else "（第 1 夜刚刚开始，尚无公开历史）"

    def _build_private_knowledge(self, player: WerewolfPlayer) -> str:
        notes: List[str] = []
        if player.role == "wolf":
            mates = [seat_label(p.seat_index, p.name) + ("" if p.alive else "[已出局]") for p in self.players if p.role == "wolf" and p.id != player.id]
            notes.append(f"- 你的狼队友：{'、'.join(mates) if mates else '无（独狼）'}")
            for rec in self.days:
                if rec.wolf_chats:
                    chat_lines = [f"{s.seat_index + 1}号({s.player_name})：{s.content}" for s in rec.wolf_chats]
                    notes.append(f"- 第{rec.day_no}夜狼队密谋：" + " | ".join(chat_lines))
                if rec.wolf_kill_name:
                    notes.append(f"- 第{rec.day_no}夜狼队刀口：{rec.wolf_kill_name}")
        elif player.role == "seer":
            if self.seer_inspections:
                insp = [
                    f"第{x['day_no']}夜查验 {seat_label(x['seat_index'], x['target_name'])} -> {'【狼人】' if x['result'] == 'wolf' else '【好人】'}"
                    for x in self.seer_inspections
                ]
                notes.append("- 你的查验记录：" + "；".join(insp))
            else:
                notes.append("- 你尚未完成任何查验。")
        elif player.role == "witch":
            notes.append(f"- 当前药水状态：解药{'【可用】' if self.witch_antidote else '【已用】'}，毒药{'【可用】' if self.witch_poison else '【已用】'}。")
            for rec in self.days:
                if rec.witch_mode == "save" and rec.witch_target_name:
                    notes.append(f"- 第{rec.day_no}夜你用解药救了 {rec.witch_target_name}。")
                elif rec.witch_mode == "poison" and rec.witch_target_name:
                    notes.append(f"- 第{rec.day_no}夜你毒杀了 {rec.witch_target_name}。")
        elif player.role == "guard":
            if self.last_guard_target_id:
                lp = self._player_by_id(self.last_guard_target_id)
                if lp:
                    notes.append(f"- 你上一晚守护了 {seat_label(lp.seat_index, lp.name)}（今晚不能连守同一人）。")
            else:
                notes.append("- 上一晚你未守护特定目标（或这是第 1 夜）。")
        return "\n".join(notes)

    def _build_system_prompt(self, player: WerewolfPlayer) -> str:
        board_info = describe_board(len(self.players))
        gods_str = "、".join(board_info["gods"])
        private_block = self._build_private_knowledge(player)
        role_strategy = {
            "wolf": (
                "你是狼人阵营。夜间与队友商量刀口与白天分工（谁悍跳预言家、谁倒钩、谁冲锋、谁深水潜伏）。"
                "白天发言要像真好人一样盘逻辑找狼坑，绝不暴露队友，也别和队友机械抱团；"
                "屠光全部平民或全部神职即胜。"
            ),
            "seer": (
                "你是预言家。第 1 天通常果断跳预言家报查验结果（金水/查杀）并说明查验心路历程，"
                "带好人归票出狼；如果有人和你对跳，冷静对比视角与逻辑，死前把查验信息交代清楚。"
            ),
            "witch": (
                "你是女巫。首夜救人收益高但留意自刀与同守同救（奶穿）；毒药留给证据确凿的狼，千万别毒错神。"
                "前期通常隐藏身份，关键轮次可报银水带队。"
            ),
            "hunter": (
                "你是猎人。平时以逻辑防抗推，必要时可亮身份挡刀；若被狼刀或放逐，开枪带走你最确信的狼（被女巫毒死不能开枪）。"
            ),
            "guard": (
                "你是守卫。首夜可空守或自守（小心和女巫同救奶穿），后续优先守护暴露的关键神职，记住不能连守同一人。"
            ),
            "villager": (
                "你是平民。认真听发言盘狼坑、看票型抓站边矛盾，敢表态敢归票，不要划水说“我再听听”，也别乱跳神职搅乱信息。"
            ),
        }[player.role]

        return (
            f"## 你正在参加一场「{self.board_title}」狼人杀推理对局\n"
            f"- 场上配置：{board_info['wolves']} 狼 · {board_info['villagers']} 民 · 神职（{gods_str}）；屠边规则（杀光全民或全神狼人胜，全狼出局好人胜）。\n"
            f"- 你的座位：{seat_label(player.seat_index, player.name)}\n"
            f"- 你的秘密身份：**【{ROLE_LABELS[player.role]}】**\n"
            f"- 全部座位：{self._seat_roster_text()}\n"
            + (f"## 你的私密信息（切勿凭空编造未告知的规则结果）\n{private_block}\n" if private_block else "")
            + f"## 身份打法\n{role_strategy}\n"
            "## 现场口语规范（极重要！）\n"
            "1. 像真人朋友坐在一桌玩狼人杀一样说大白话，保持你自身的角色性格与态度，有立场、有推理、有交锋。\n"
            "2. **严禁**使用 Markdown、项目符号列表、加粗、表情符号，不要写散文诗，也不要提“系统/引擎/工具/规则文本”。\n"
            "3. 称呼他人用「几号」或「几号+名字」（如「3号」「2号风浪」）。\n"
            "4. 本场是纯娱乐桌游，不调用任何工具。"
        )

    def _check_win_condition(self) -> Optional[Tuple[WerewolfWinner, str]]:
        alive = self._alive_players()
        wolves = [p for p in alive if p.role == "wolf"]
        villagers = [p for p in alive if p.role == "villager"]
        gods = [p for p in alive if p.role in GOD_ROLES]

        if not wolves:
            return ("good", "所有狼人均已出局，好人阵营获胜！")
        if not villagers:
            return ("wolves", "所有平民均已出局（屠民达成），狼人阵营获胜！")
        if not gods:
            return ("wolves", "所有神职均已出局（屠神达成），狼人阵营获胜！")
        if self.day_no >= MAX_DAYS:
            return ("wolves", f"激战 {MAX_DAYS} 天未能揪出全部狼人，狼人阵营获胜！")
        return None

    # ─── Execution Engine ───

    def ensure_background_loop(self) -> asyncio.Task:
        if self._driver_task is None or self._driver_task.done():
            self._driver_task = asyncio.create_task(
                self.run_to_completion(),
                name=f"werewolf:{self.game_id}",
            )
        return self._driver_task

    async def _wait_if_paused(self) -> None:
        while not self._pause_event.is_set() and not self._cancel_event.is_set():
            await self._pause_event.wait()
        if self._cancel_event.is_set():
            raise asyncio.CancelledError("werewolf game cancelled")

    async def _await_human_action(
        self,
        *,
        action: str,
        prompt: str,
        candidates: Sequence[WerewolfPlayer] = (),
        allow_skip: bool = False,
        extra: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        await self._wait_if_paused()
        self.phase = "waiting_human"
        self.current_actor_id = HUMAN_PLAYER_ID
        payload: Dict[str, Any] = {
            "action": action,
            "day_no": self.day_no,
            "prompt": prompt,
            "allow_skip": allow_skip,
            "candidates": [
                {"id": c.id, "name": c.name, "seat_index": c.seat_index}
                for c in candidates
            ],
            **(extra or {}),
        }
        self._pending_human = payload
        self._emit("game.waiting_human", payload)
        self._persist()

        loop = asyncio.get_running_loop()
        self._human_action_future = loop.create_future()
        try:
            return await self._human_action_future
        finally:
            self._human_action_future = None
            self._pending_human = None
            self.current_actor_id = None

    async def _run_night(self, day: DayRecord) -> None:
        history = self._build_public_history_text()

        # 1) Guard
        guards = self._alive_by_role("guard")
        if guards and not day.guard_note:
            guard = guards[0]
            self.phase = "night_guard"
            self.current_actor_id = guard.id
            self._emit("game.phase", {"phase": "night_guard", "day_no": self.day_no})
            self._persist()
            valid_targets = [p for p in self._alive_players() if p.id != self.last_guard_target_id]

            if guard.is_human:
                res = await self._await_human_action(
                    action="guard",
                    prompt=f"第 {self.day_no} 夜，你是守卫：选择今晚守护的玩家（可自守或空守，不能连守上一晚目标）",
                    candidates=valid_targets,
                    allow_skip=True,
                )
                chosen = self._player_by_id(res.get("target_id"))
                if chosen and chosen.id not in {c.id for c in valid_targets}:
                    chosen = None
            else:
                cand_txt = "、".join(seat_label(c.seat_index, c.name) for c in valid_targets)
                out = await self.runner.run_turn(
                    WerewolfTurnContext(
                        game_id=self.game_id,
                        session_id=self.session_id,
                        player=guard,
                        action_kind="guard",
                        day_no=self.day_no,
                        system_prompt=self._build_system_prompt(guard),
                        user_prompt=(
                            f"第 {self.day_no} 夜，请守卫选择今晚守护的目标。\n公开局势：\n{history}\n\n"
                            f"可选守护对象：{cand_txt}（或写「空守」）。\n"
                            "严格按两行格式输出：\n目标：<几号 或 空守>\n理由：<一句话>"
                        ),
                        candidates=valid_targets,
                        cancel_event=self._cancel_event,
                        emit_stream=self._emit_ephemeral,
                    )
                )
                if out.model:
                    guard.model = out.model
                if out.mode == "skip":
                    chosen = None
                elif out.target_id:
                    chosen = next((c for c in valid_targets if c.id == out.target_id), None)
                else:
                    chosen, _ = parse_target_choice(out.text, valid_targets, allow_none=True, rng=self._rng)
            self.last_guard_target_id = chosen.id if chosen else None
            day.guard_target_id = chosen.id if chosen else None
            day.guard_target_name = seat_label(chosen.seat_index, chosen.name) if chosen else "空守"
            day.guard_note = f"守卫守护了 {day.guard_target_name}" if chosen else "守卫选择空守"
            self.current_actor_id = None
            self._persist()

        # 2) Wolves night chat + kill target
        wolves = self._alive_by_role("wolf")
        if wolves and day.wolf_kill_name is None:
            self.phase = "night_wolves"
            self._emit("game.phase", {"phase": "night_wolves", "day_no": self.day_no})
            self._persist()
            alive_all = self._alive_players()

            # Optional 1-round secret wolf chat when >= 2 wolves alive
            if self.wolf_discussion and len(wolves) >= 2:
                for w in wolves:
                    await self._wait_if_paused()
                    self.current_actor_id = w.id
                    if w.is_human:
                        res = await self._await_human_action(
                            action="wolf_chat",
                            prompt=f"第 {self.day_no} 夜【狼队密谋】：跟队友简短商量今晚刀谁或白天分工",
                            allow_skip=True,
                        )
                        txt = str(res.get("content") or "").strip() or "同意队友意见，直接定刀口。"
                        sp = WerewolfSpeech(
                            id=new_ww_id("wchat"),
                            day_no=self.day_no,
                            player_id=w.id,
                            player_name=w.name,
                            seat_index=w.seat_index,
                            content=txt[:220],
                            kind="wolf_chat",
                        )
                    else:
                        prior_chats = "\n".join(
                            f"- {seat_label(c.seat_index, c.player_name)}：{c.content}" for c in day.wolf_chats
                        ) or "（你是今晚第一个开口的狼人）"
                        out = await self.runner.run_turn(
                            WerewolfTurnContext(
                                game_id=self.game_id,
                                session_id=self.session_id,
                                player=w,
                                action_kind="wolf_chat",
                                day_no=self.day_no,
                                system_prompt=self._build_system_prompt(w),
                                user_prompt=(
                                    f"第 {self.day_no} 夜【狼队密谋频道】（仅狼队友可见）。\n公开局势：\n{history}\n\n"
                                    f"今晚队友已说：\n{prior_chats}\n\n"
                                    "请用 1–2 句口语商量今晚建议刀几号、明天谁悍跳或打倒钩（25–70字，直接说内容，不要加前缀）。"
                                ),
                                candidates=alive_all,
                                cancel_event=self._cancel_event,
                                emit_stream=self._emit_ephemeral,
                            )
                        )
                        if out.model:
                            w.model = out.model
                        sp = WerewolfSpeech(
                            id=new_ww_id("wchat"),
                            day_no=self.day_no,
                            player_id=w.id,
                            player_name=w.name,
                            seat_index=w.seat_index,
                            content=clean_speech_output(out.text, w.name) or "今晚刀个可能带神的位子吧。",
                            kind="wolf_chat",
                            thinking=out.thinking,
                        )
                    day.wolf_chats.append(sp)
                    self.current_actor_id = None
                    self._emit("game.wolf_chat", {"day_no": self.day_no})
                    self._persist()

            # Lock final knife target (human wolf decides if present, else last wolf confirms)
            human_wolf = next((w for w in wolves if w.is_human), None)
            if human_wolf is not None:
                res = await self._await_human_action(
                    action="wolf_kill",
                    prompt=f"第 {self.day_no} 夜，拍板狼队最终刀口（可空刀）",
                    candidates=alive_all,
                    allow_skip=True,
                )
                victim = self._player_by_id(res.get("target_id"))
            else:
                decider = wolves[-1]
                self.current_actor_id = decider.id
                chat_summary = "\n".join(
                    f"- {seat_label(c.seat_index, c.player_name)}：{c.content}" for c in day.wolf_chats
                ) or "（直接选定刀口）"
                cand_txt = "、".join(seat_label(c.seat_index, c.name) for c in alive_all)
                out = await self.runner.run_turn(
                    WerewolfTurnContext(
                        game_id=self.game_id,
                        session_id=self.session_id,
                        player=decider,
                        action_kind="wolf_kill",
                        day_no=self.day_no,
                        system_prompt=self._build_system_prompt(decider),
                        user_prompt=(
                            f"第 {self.day_no} 夜，请代表狼队最终拍板今晚刀谁。\n"
                            f"狼队刚商量内容：\n{chat_summary}\n"
                            f"存活玩家：{cand_txt}（或写「空刀」）。\n"
                            "严格按两行格式输出：\n刀口：<几号 或 空刀>\n理由：<一句话>"
                        ),
                        candidates=alive_all,
                        cancel_event=self._cancel_event,
                        emit_stream=self._emit_ephemeral,
                    )
                )
                if out.model:
                    decider.model = out.model
                if out.mode == "skip":
                    victim = None
                elif out.target_id:
                    victim = next((c for c in alive_all if c.id == out.target_id), None)
                else:
                    victim, _ = parse_target_choice(out.text, alive_all, allow_none=False, rng=self._rng)
                self.current_actor_id = None

            day.wolf_kill_id = victim.id if victim else None
            day.wolf_kill_name = seat_label(victim.seat_index, victim.name) if victim else "空刀"
            self._persist()

        # 3) Witch (only wakes if alive AND at least 1 potion left)
        witches = self._alive_by_role("witch")
        if witches and (self.witch_antidote or self.witch_poison) and day.witch_mode is None:
            witch = witches[0]
            self.phase = "night_witch"
            self.current_actor_id = witch.id
            self._emit("game.phase", {"phase": "night_witch", "day_no": self.day_no})
            self._persist()

            victim_obj = self._player_by_id(day.wolf_kill_id) if self.witch_antidote else None
            can_save = bool(
                self.witch_antidote
                and victim_obj is not None
                and (self.allow_witch_self_save or victim_obj.id != witch.id)
            )
            can_poison = bool(self.witch_poison)
            poison_cands = [p for p in self._alive_players() if p.id != witch.id]

            if witch.is_human:
                victim_hint = (
                    f"今晚倒牌的是 {seat_label(victim_obj.seat_index, victim_obj.name)}"
                    + ("（你不能自救）" if (victim_obj.id == witch.id and not self.allow_witch_self_save) else "")
                    if victim_obj is not None
                    else ("今晚是平安夜（无人被刀）" if self.witch_antidote else "解药已用完，无法得知刀口")
                )
                res = await self._await_human_action(
                    action="witch",
                    prompt=f"第 {self.day_no} 夜，你是女巫：{victim_hint}。请选择今晚用药：",
                    candidates=poison_cands if can_poison else [],
                    allow_skip=True,
                    extra={
                        "can_save": can_save,
                        "can_poison": can_poison,
                        "tonight_victim": (
                            {"id": victim_obj.id, "name": victim_obj.name, "seat_index": victim_obj.seat_index}
                            if victim_obj is not None
                            else None
                        ),
                    },
                )
                req_mode = str(res.get("mode") or "pass")
                if req_mode == "save" and can_save:
                    w_mode, p_target = "save", None
                elif req_mode == "poison" and can_poison:
                    p_target = self._player_by_id(res.get("target_id"))
                    w_mode = "poison" if p_target is not None else "pass"
                else:
                    w_mode, p_target = "pass", None
                w_note = ""
            else:
                victim_txt = (
                    f"今晚被狼刀的是 {seat_label(victim_obj.seat_index, victim_obj.name)}"
                    + ("（规则：女巫不能自救）" if (victim_obj.id == witch.id and not self.allow_witch_self_save) else "")
                    if victim_obj is not None
                    else ("今晚无人被狼刀" if self.witch_antidote else "解药已用，未知刀口")
                )
                cand_txt = "、".join(seat_label(c.seat_index, c.name) for c in poison_cands)
                out = await self.runner.run_turn(
                    WerewolfTurnContext(
                        game_id=self.game_id,
                        session_id=self.session_id,
                        player=witch,
                        action_kind="witch",
                        day_no=self.day_no,
                        system_prompt=self._build_system_prompt(witch),
                        user_prompt=(
                            f"第 {self.day_no} 夜，轮到女巫行动。\n公开局势：\n{history}\n\n"
                            f"【秘密夜情】{victim_txt}\n"
                            f"可用操作：{'「使用解药」/' if can_save else ''}{'「使用毒药」（可选目标：' + cand_txt + '）/' if can_poison else ''}「不用药」（每晚至多用一瓶）。\n"
                            "严格按三行格式输出：\n行动：<使用解药 或 使用毒药 或 不用药>\n目标：<若毒药则填几号，否则填无>\n理由：<一句话>"
                        ),
                        candidates=poison_cands,
                        cancel_event=self._cancel_event,
                        emit_stream=self._emit_ephemeral,
                    )
                )
                if out.model:
                    witch.model = out.model
                if out.mode in ("save", "poison", "pass"):
                    w_mode = out.mode  # type: ignore[assignment]
                    p_target = (
                        next((c for c in poison_cands if c.id == out.target_id), None)
                        if w_mode == "poison"
                        else None
                    )
                    if w_mode == "save" and not can_save:
                        w_mode = "pass"
                    if w_mode == "poison" and (not can_poison or p_target is None):
                        w_mode = "pass"
                    w_note = out.reason or ""
                else:
                    w_mode, p_target, w_note = parse_witch_choice(
                        out.text,
                        can_save=can_save,
                        can_poison=can_poison,
                        poison_candidates=poison_cands,
                    )

            day.witch_mode = w_mode
            if w_mode == "save" and victim_obj is not None:
                self.witch_antidote = False
                day.witch_target_id = victim_obj.id
                day.witch_target_name = seat_label(victim_obj.seat_index, victim_obj.name)
                day.witch_note = w_note or f"使用解药救了 {day.witch_target_name}"
            elif w_mode == "poison" and p_target is not None:
                self.witch_poison = False
                day.witch_target_id = p_target.id
                day.witch_target_name = seat_label(p_target.seat_index, p_target.name)
                day.witch_note = w_note or f"使用毒药毒杀了 {day.witch_target_name}"
            else:
                day.witch_mode = "pass"
                day.witch_note = w_note or "今晚保留药水，未行动"
            self.current_actor_id = None
            self._persist()

        # 4) Seer
        seers = self._alive_by_role("seer")
        if seers and day.seer_result is None:
            seer = seers[0]
            self.phase = "night_seer"
            self.current_actor_id = seer.id
            self._emit("game.phase", {"phase": "night_seer", "day_no": self.day_no})
            self._persist()
            checked_ids = {x["target_id"] for x in self.seer_inspections}
            seer_cands = [p for p in self._alive_players() if p.id != seer.id]
            preferred = [p for p in seer_cands if p.id not in checked_ids] or seer_cands

            if seer.is_human:
                res = await self._await_human_action(
                    action="seer",
                    prompt=f"第 {self.day_no} 夜，你是预言家：选择今晚要查验的一名存活玩家",
                    candidates=seer_cands,
                    allow_skip=False,
                )
                target = self._player_by_id(res.get("target_id")) or preferred[0]
            else:
                cand_txt = "、".join(seat_label(c.seat_index, c.name) for c in preferred)
                out = await self.runner.run_turn(
                    WerewolfTurnContext(
                        game_id=self.game_id,
                        session_id=self.session_id,
                        player=seer,
                        action_kind="seer",
                        day_no=self.day_no,
                        system_prompt=self._build_system_prompt(seer),
                        user_prompt=(
                            f"第 {self.day_no} 夜，请预言家选择今晚查验的目标。\n公开局势：\n{history}\n\n"
                            f"可选查验对象：{cand_txt}。\n"
                            "严格按两行格式输出：\n查验：<几号>\n理由：<一句话>"
                        ),
                        candidates=preferred,
                        cancel_event=self._cancel_event,
                        emit_stream=self._emit_ephemeral,
                    )
                )
                if out.model:
                    seer.model = out.model
                if out.target_id:
                    target = next((c for c in seer_cands if c.id == out.target_id), preferred[0])
                else:
                    target, _ = parse_target_choice(out.text, preferred, allow_none=False, rng=self._rng)
                    target = target or preferred[0]

            result: Literal["good", "wolf"] = "wolf" if target.role == "wolf" else "good"
            day.seer_target_id = target.id
            day.seer_target_name = seat_label(target.seat_index, target.name)
            day.seer_result = result
            self.seer_inspections.append({
                "day_no": self.day_no,
                "target_id": target.id,
                "target_name": target.name,
                "seat_index": target.seat_index,
                "result": result,
            })
            self.current_actor_id = None
            self._persist()

        # 5) Deterministic Dawn Resolution (including 同守同救奶穿 & Poison overrides Knife)
        kill_id = day.wolf_kill_id
        guarded = kill_id is not None and day.guard_target_id == kill_id
        saved = day.witch_mode == "save" and kill_id is not None
        deaths_map: Dict[str, DeathCause] = {}
        if kill_id is not None and (guarded == saved):
            deaths_map[kill_id] = "knife"
            if guarded and saved:
                day.milk_pierced = True
        if day.witch_mode == "poison" and day.witch_target_id:
            deaths_map[day.witch_target_id] = "poison"

        night_deaths: List[NightDeathRecord] = []
        for p in self.players:
            if p.id in deaths_map and p.alive:
                cause = deaths_map[p.id]
                p.alive = False
                p.death_day = self.day_no
                p.death_cause = cause
                night_deaths.append(
                    NightDeathRecord(
                        player_id=p.id,
                        player_name=p.name,
                        seat_index=p.seat_index,
                        cause=cause,
                    )
                )

        day.night_deaths = night_deaths
        day.night_resolved = True
        if not night_deaths:
            day.dawn_announcement = f"天亮了！第 {self.day_no} 夜是平安夜，无人倒牌。"
        else:
            dead_names = "、".join(seat_label(d.seat_index, d.player_name) for d in night_deaths)
            day.dawn_announcement = f"天亮了！昨夜倒牌的玩家是：{dead_names}。"

        self._emit(
            "game.dawn",
            {
                "day_no": self.day_no,
                "announcement": day.dawn_announcement,
                "deaths": [d.to_dict(include_cause=False) for d in night_deaths],
            },
        )
        self._persist()

    async def _maybe_hunter_shoot(self, dead_player: WerewolfPlayer, cause: DeathCause, day: DayRecord) -> bool:
        """If dead_player is Hunter and died by knife/exile (NOT poison), resolve shoot. Returns True if game ended."""
        if dead_player.role != "hunter" or cause not in ("knife", "exile"):
            return False
        alive_cands = self._alive_players()
        if not alive_cands:
            return False

        self.phase = "day_hunter"
        self.current_actor_id = dead_player.id
        self._emit("game.phase", {"phase": "day_hunter", "day_no": self.day_no, "hunter_id": dead_player.id})
        self._persist()

        if dead_player.is_human:
            res = await self._await_human_action(
                action="hunter_shoot",
                prompt="你是猎人，出局触发开枪技能！请选择要开枪带走的一名玩家（也可选择不开枪）",
                candidates=alive_cands,
                allow_skip=True,
            )
            shot_target = self._player_by_id(res.get("target_id"))
        else:
            history = self._build_public_history_text()
            cand_txt = "、".join(seat_label(c.seat_index, c.name) for c in alive_cands)
            out = await self.runner.run_turn(
                WerewolfTurnContext(
                    game_id=self.game_id,
                    session_id=self.session_id,
                    player=dead_player,
                    action_kind="hunter_shoot",
                    day_no=self.day_no,
                    system_prompt=self._build_system_prompt(dead_player),
                    user_prompt=(
                        f"你是猎人，刚刚出局并触发开枪技能！\n公开局势：\n{history}\n\n"
                        f"可开枪带走的存活玩家：{cand_txt}（也可写「不开枪」）。\n"
                        "严格按两行格式输出：\n开枪：<几号 或 不开枪>\n理由：<一句话>"
                    ),
                    candidates=alive_cands,
                    cancel_event=self._cancel_event,
                    emit_stream=self._emit_ephemeral,
                )
            )
            if out.model:
                dead_player.model = out.model
            if out.mode == "skip":
                shot_target = None
            elif out.target_id:
                shot_target = next((c for c in alive_cands if c.id == out.target_id), None)
            else:
                shot_target, _ = parse_target_choice(out.text, alive_cands, allow_none=True, rng=self._rng)

        self.current_actor_id = None
        if shot_target is not None and shot_target.alive:
            shot_target.alive = False
            shot_target.death_day = self.day_no
            shot_target.death_cause = "shot"
            note = f"{seat_label(dead_player.seat_index, dead_player.name)} 亮出猎人牌，开枪带走了 {seat_label(shot_target.seat_index, shot_target.name)}！"
            shot_rec = HunterShotRecord(
                hunter_id=dead_player.id,
                hunter_name=dead_player.name,
                hunter_seat=dead_player.seat_index,
                target_id=shot_target.id,
                target_name=shot_target.name,
                target_seat=shot_target.seat_index,
                note=note,
            )
        else:
            note = f"{seat_label(dead_player.seat_index, dead_player.name)} 亮出猎人牌，选择压枪不开枪。"
            shot_rec = HunterShotRecord(
                hunter_id=dead_player.id,
                hunter_name=dead_player.name,
                hunter_seat=dead_player.seat_index,
                target_id=None,
                target_name=None,
                target_seat=None,
                note=note,
            )

        day.hunter_shots.append(shot_rec)
        self._emit("game.hunter_shot", shot_rec.to_dict())
        self._persist()
        return self._finish_if_winner()

    async def _collect_speech(
        self,
        player: WerewolfPlayer,
        *,
        kind: Literal["day", "pk", "last_words"],
        day: DayRecord,
    ) -> WerewolfSpeech:
        await self._wait_if_paused()
        self.current_actor_id = player.id
        phase_map: Dict[str, WerewolfPhase] = {
            "day": "day_speaking",
            "pk": "pk_speaking",
            "last_words": "day_last_words",
        }
        self.phase = phase_map[kind]

        if player.is_human:
            prompt_map = {
                "day": f"第 {self.day_no} 天白天轮到你发言：亮明立场、指出怀疑对象或归票",
                "pk": f"第 {self.day_no} 天【平票 PK 辩护】轮到你发言：为自己辩护并指出真正的狼人",
                "last_words": "你已出局，请发表你的遗言（交代信息或留下推理线索）",
            }
            res = await self._await_human_action(
                action="last_words" if kind == "last_words" else "speech",
                prompt=prompt_map[kind],
                allow_skip=False,
            )
            txt = str(res.get("content") or "").strip() or "（过麦）"
            entry = WerewolfSpeech(
                id=new_ww_id("wsp"),
                day_no=self.day_no,
                player_id=player.id,
                player_name=player.name,
                seat_index=player.seat_index,
                content=txt[:500],
                kind=kind,
            )
        else:
            self._emit(
                "game.turn_start",
                {
                    "action": kind,
                    "day_no": self.day_no,
                    "player_id": player.id,
                    "player_name": player.name,
                    "seat_index": player.seat_index,
                },
            )
            self._persist()
            history = self._build_public_history_text()
            action_kind: Literal["day_speech", "pk_speech", "last_words"] = (
                "last_words" if kind == "last_words" else ("pk_speech" if kind == "pk" else "day_speech")
            )
            if kind == "last_words":
                u_prompt = (
                    f"第 {self.day_no} 天，你刚刚出局，现在发表遗言。\n公开记录：\n{history}\n\n"
                    "请用口语说出你的遗言（60–180字，神职可交代查验/用药/守护信息，狼人也可继续搅局；直接输出说话内容，不用 Markdown，不要加前缀）。"
                )
            elif kind == "pk":
                u_prompt = (
                    f"第 {self.day_no} 天【平票 PK 辩护】，你与其他人得票相同面临放逐。\n公开记录：\n{history}\n\n"
                    "请用口语为自己强力辩护并反打你最怀疑的狼人（60–160字；直接输出说话内容，不用 Markdown，不要加前缀）。"
                )
            else:
                u_prompt = (
                    f"第 {self.day_no} 天白天轮到你（{seat_label(player.seat_index, player.name)}）发言。\n公开记录：\n{history}\n\n"
                    "请像真人桌游玩家一样自然发言（80–200字）：明确你的立场或跳身份、点名分析关键座位的逻辑矛盾、给出你的狼坑和今天建议出几号。"
                    "禁止划水，不用 Markdown 或列表，直接输出发言内容。"
                )

            t0 = time.monotonic()
            sys_prompt = self._build_system_prompt(player)
            out = await self.runner.run_turn(
                WerewolfTurnContext(
                    game_id=self.game_id,
                    session_id=self.session_id,
                    player=player,
                    action_kind=action_kind,
                    day_no=self.day_no,
                    system_prompt=sys_prompt,
                    user_prompt=u_prompt,
                    candidates=[],
                    cancel_event=self._cancel_event,
                    emit_stream=self._emit_ephemeral,
                )
            )
            if out.model:
                player.model = out.model
            cleaned = clean_speech_output(out.text, player.name)
            thinking_txt = out.thinking
            if not cleaned:
                retry_out = await self.runner.run_turn(
                    WerewolfTurnContext(
                        game_id=self.game_id,
                        session_id=self.session_id,
                        player=player,
                        action_kind=action_kind,
                        day_no=self.day_no,
                        system_prompt=sys_prompt,
                        user_prompt=u_prompt + "\n⚠️ 你刚才没有输出正文，请直接用大白话输出你的发言内容，不要留空。",
                        candidates=[],
                        cancel_event=self._cancel_event,
                        emit_stream=self._emit_ephemeral,
                    )
                )
                if retry_out.model:
                    player.model = retry_out.model
                cleaned = clean_speech_output(retry_out.text, player.name)
                thinking_txt = retry_out.thinking or thinking_txt
            entry = WerewolfSpeech(
                id=new_ww_id("wsp"),
                day_no=self.day_no,
                player_id=player.id,
                player_name=player.name,
                seat_index=player.seat_index,
                content=cleaned or "我是一张好人牌，今天先跟着大家出最可疑的那个位子，过。",
                kind=kind,
                thinking=thinking_txt,
                duration_ms=max(0, int((time.monotonic() - t0) * 1000)),
                model=player.model,
            )

        if kind == "last_words":
            day.last_words.append(entry)
        elif kind == "pk":
            day.pk_speeches.append(entry)
        else:
            day.speeches.append(entry)

        self.current_actor_id = None
        self._emit("game.speech", entry.to_dict(include_thinking=False))
        self._persist()
        return entry

    async def _collect_vote(
        self,
        voter: WerewolfPlayer,
        candidates: List[WerewolfPlayer],
        *,
        is_pk: bool,
        target_list: Optional[List[WerewolfVote]] = None,
    ) -> WerewolfVote:
        await self._wait_if_paused()
        t0 = time.monotonic()
        if voter.is_human:
            res = await self._await_human_action(
                action="vote",
                prompt=(
                    f"第 {self.day_no} 天【平票 PK 投票】：选择要放逐的候选人（可弃票）"
                    if is_pk
                    else f"第 {self.day_no} 天【秘密放逐投票】：选择今天要放逐的玩家（可弃票，全员投完统一亮票）"
                ),
                candidates=candidates,
                allow_skip=True,
            )
            if self.phase == "waiting_human":
                self.phase = "pk_voting" if is_pk else "day_voting"
            chosen = self._player_by_id(res.get("target_id"))
            if chosen and chosen.id not in {c.id for c in candidates}:
                chosen = None
            reason = str(res.get("reason") or "").strip()[:140]
            entry = WerewolfVote(
                day_no=self.day_no,
                voter_id=voter.id,
                voter_name=voter.name,
                voter_seat=voter.seat_index,
                target_id=chosen.id if chosen else None,
                target_name=chosen.name if chosen else None,
                target_seat=chosen.seat_index if chosen else None,
                reason=reason or ("弃票观望" if chosen is None else "综合发言怀疑"),
                is_pk=is_pk,
                duration_ms=max(0, int((time.monotonic() - t0) * 1000)),
                model=None,
            )
        else:
            history = self._build_public_history_text()
            cand_txt = "、".join(seat_label(c.seat_index, c.name) for c in candidates)
            mode_txt = "平票 PK 投票" if is_pk else "秘密放逐投票"
            try:
                out = await asyncio.wait_for(
                    self.runner.run_turn(
                        WerewolfTurnContext(
                            game_id=self.game_id,
                            session_id=self.session_id,
                            player=voter,
                            action_kind="pk_vote" if is_pk else "vote",
                            day_no=self.day_no,
                            system_prompt=self._build_system_prompt(voter),
                            user_prompt=(
                                f"第 {self.day_no} 天【{mode_txt}】。\n公开记录：\n{history}\n\n"
                                f"可投票候选人：{cand_txt}（也可写「弃票」）。\n"
                                "要求：干脆果断，不要长篇反复纠结，理由用一句大白话直说（禁止括号动作戏）。\n"
                                "严格按两行格式输出：\n投票：<几号 或 弃票>\n理由：<一句话>"
                            ),
                            candidates=candidates,
                            cancel_event=self._cancel_event,
                            emit_stream=self._emit_ephemeral,
                        )
                    ),
                    timeout=90.0,
                )
                if out.model:
                    voter.model = out.model
                if out.mode == "abstain" or out.mode == "skip":
                    chosen, reason = None, (out.reason or "弃票观望")[:140]
                elif out.target_id:
                    chosen = next((c for c in candidates if c.id == out.target_id), None)
                    reason = (out.reason or out.text or "综合发言怀疑")[:140]
                else:
                    chosen, reason = parse_target_choice(out.text, candidates, allow_none=True, rng=self._rng)
                    reason = reason or ("弃票观望" if chosen is None else "综合发言怀疑")
                thinking_txt = out.thinking
            except asyncio.TimeoutError:
                chosen = None
                reason = "思考超时，自动弃票"
                thinking_txt = ""

            entry = WerewolfVote(
                day_no=self.day_no,
                voter_id=voter.id,
                voter_name=voter.name,
                voter_seat=voter.seat_index,
                target_id=chosen.id if chosen else None,
                target_name=chosen.name if chosen else None,
                target_seat=chosen.seat_index if chosen else None,
                reason=reason,
                thinking=thinking_txt,
                is_pk=is_pk,
                duration_ms=max(0, int((time.monotonic() - t0) * 1000)),
                model=voter.model,
            )

        if target_list is not None and not any(v.voter_id == entry.voter_id for v in target_list):
            target_list.append(entry)
            self._persist()
        self._emit("game.vote", {"day_no": self.day_no, "voter_id": entry.voter_id, "is_pk": is_pk})
        return entry

    def _tally_votes(self, votes: Sequence[WerewolfVote]) -> Tuple[List[str], int]:
        counts = Counter(v.target_id for v in votes if v.target_id)
        if not counts:
            return [], 0
        high = max(counts.values())
        return [pid for pid, cnt in counts.items() if cnt == high], high

    def _finish_if_winner(self) -> bool:
        win = self._check_win_condition()
        if win is None:
            return False
        self.winner, self.win_reason = win
        self.phase = "finished"
        self.current_actor_id = None
        self._emit(
            "game.finished",
            {
                "winner": self.winner,
                "win_reason": self.win_reason,
                "board_title": self.board_title,
            },
        )
        self._persist()
        return True

    async def run_to_completion(self) -> WerewolfPhase:
        try:
            while self.phase not in ("finished", "cancelled"):
                await self._wait_if_paused()
                day = self._current_day()

                # 1) Night
                if not day.night_resolved:
                    await self._run_night(day)
                    if self._finish_if_winner():
                        break

                    # Dawn post-death effects: Hunter shoot (if knife) -> Night 1 Last Words
                    for nd in list(day.night_deaths):
                        dead_p = self._player_by_id(nd.player_id)
                        if dead_p is None:
                            continue
                        if await self._maybe_hunter_shoot(dead_p, nd.cause, day):
                            break
                        if self.day_no == 1:
                            await self._collect_speech(dead_p, kind="last_words", day=day)
                    if self.phase == "finished":
                        break

                # 2) Daytime Speeches (order starts after lowest dead seat or rotates by day_no)
                alive = self._alive_players()
                if day.night_deaths:
                    first_dead_seat = min(d.seat_index for d in day.night_deaths)
                    ordered = sorted(alive, key=lambda p: (p.seat_index - first_dead_seat - 1) % len(self.players))
                else:
                    offset = (self.day_no - 1) % len(alive)
                    ordered = alive[offset:] + alive[:offset]

                spoken_ids = {s.player_id for s in day.speeches}
                for p in ordered:
                    if p.id not in spoken_ids:
                        await self._collect_speech(p, kind="day", day=day)

                # 3) Daytime Secret Ballot Voting (AIs & human vote CONCURRENTLY; cards flip/seal live!)
                await self._wait_if_paused()
                self.phase = "day_voting"
                if day.vote_started_at is None:
                    day.vote_started_at = time.time()
                day.vote_voters = [p.id for p in alive]
                self._emit("game.phase", {"phase": "day_voting", "day_no": self.day_no})
                self._persist()

                already_voted = {v.voter_id for v in day.votes}
                pending_voters = [p for p in alive if p.id not in already_voted]
                if pending_voters:
                    await asyncio.gather(
                        *(self._collect_vote(v, alive, is_pk=False, target_list=day.votes) for v in pending_voters)
                    )
                    day.votes.sort(key=lambda v: v.voter_seat)
                    self._emit("game.votes_revealed", {"day_no": self.day_no, "is_pk": False})
                    self._persist()

                # 4) Tally & PK tie-breaker
                top_ids, max_v = self._tally_votes(day.votes)
                exiled_id: Optional[str] = None
                if len(top_ids) == 1:
                    exiled_id = top_ids[0]
                elif len(top_ids) > 1:
                    day.pk_candidates = list(top_ids)
                    pk_players = [p for p in alive if p.id in top_ids]
                    pk_names = "、".join(seat_label(p.seat_index, p.name) for p in pk_players)
                    self._emit("game.pk_started", {"day_no": self.day_no, "candidates": top_ids, "names": pk_names})
                    self._persist()

                    pk_spoken = {s.player_id for s in day.pk_speeches}
                    for p in pk_players:
                        if p.id not in pk_spoken:
                            await self._collect_speech(p, kind="pk", day=day)

                    await self._wait_if_paused()
                    pk_voters = [p for p in alive if p.id not in top_ids] or alive
                    self.phase = "pk_voting"
                    if day.pk_vote_started_at is None:
                        day.pk_vote_started_at = time.time()
                    day.pk_vote_voters = [p.id for p in pk_voters]
                    self._emit("game.phase", {"phase": "pk_voting", "day_no": self.day_no})
                    self._persist()

                    pk_already_voted = {v.voter_id for v in day.pk_votes}
                    pk_pending = [p for p in pk_voters if p.id not in pk_already_voted]
                    if pk_pending:
                        await asyncio.gather(
                            *(self._collect_vote(v, pk_players, is_pk=True, target_list=day.pk_votes) for v in pk_pending)
                        )
                        day.pk_votes.sort(key=lambda v: v.voter_seat)
                        self._emit("game.votes_revealed", {"day_no": self.day_no, "is_pk": True})
                        self._persist()

                    pk_top, pk_max = self._tally_votes(day.pk_votes)
                    if len(pk_top) == 1:
                        exiled_id = pk_top[0]
                        max_v = pk_max
                    else:
                        day.outcome_note = f"PK 再次平票（{pk_names}），今天平安放逐，无人出局。"
                else:
                    day.outcome_note = "全员弃票，今天无人被放逐。"

                # 5) Apply Exile -> Win Check -> Hunter Shoot -> Last Words
                if exiled_id:
                    target_p = self._player_by_id(exiled_id)
                    if target_p is not None and target_p.alive:
                        target_p.alive = False
                        target_p.death_day = self.day_no
                        target_p.death_cause = "exile"
                        day.exiled_id = target_p.id
                        day.exiled_name = target_p.name
                        day.outcome_note = f"{seat_label(target_p.seat_index, target_p.name)} 以 {max_v} 票被放逐出局！"
                        self._emit("game.day_settled", {"day_no": self.day_no, "exiled_id": target_p.id, "outcome_note": day.outcome_note})
                        self._persist()

                        if self._finish_if_winner():
                            break
                        if await self._maybe_hunter_shoot(target_p, "exile", day):
                            break
                        await self._collect_speech(target_p, kind="last_words", day=day)
                else:
                    self._emit("game.day_settled", {"day_no": self.day_no, "exiled_id": None, "outcome_note": day.outcome_note})
                    self._persist()

                # Next Night
                self.day_no += 1
                self.days.append(DayRecord(day_no=self.day_no))
                self.phase = "night_guard"
                self._persist()

        except asyncio.CancelledError:
            if self.phase != "finished":
                self.phase = "cancelled"
                self.current_actor_id = None
                self._emit("game.cancelled", {"reason": "游戏已终止"})
                self._persist()
        except Exception as exc:  # noqa: BLE001
            logger.exception("[werewolf] game loop error game=%s", self.game_id)
            self.phase = "paused"
            self.current_actor_id = None
            self._pause_event.clear()
            self._emit("game.error", {"error": str(exc)[:240]})
            self._persist()
        finally:
            if self.phase in ("finished", "cancelled"):
                self._mark_stream_terminal()
                self._finished_event.set()
        return self.phase

    # ─── Boss Controls & Unified Human Action Submission ───

    def submit_human_action(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        if self.phase != "waiting_human" or self._human_action_future is None or self._pending_human is None:
            raise ValueError("当前并未等待你的行动")
        expected = self._pending_human["action"]
        req_action = str(payload.get("action") or expected)
        if req_action != expected:
            raise ValueError(f"当前等待操作为 {expected}，收到 {req_action}")

        if expected in ("speech", "last_words"):
            content = str(payload.get("content") or "").strip()
            if not content:
                raise ValueError("发言内容不能为空")
        elif expected == "seer":
            tid = str(payload.get("target_id") or "").strip()
            valid_ids = {c["id"] for c in self._pending_human.get("candidates", [])}
            if tid not in valid_ids:
                raise ValueError("请选择有效的查验目标")
        elif expected in ("guard", "wolf_kill", "vote", "hunter_shoot"):
            tid = payload.get("target_id")
            if tid is not None and str(tid).strip():
                valid_ids = {c["id"] for c in self._pending_human.get("candidates", [])}
                if str(tid).strip() not in valid_ids:
                    raise ValueError(f"无效目标：{tid!r}")
        elif expected == "witch":
            mode = str(payload.get("mode") or "pass")
            if mode not in ("save", "poison", "pass"):
                raise ValueError("女巫行动必须为 save / poison / pass")
            if mode == "save" and not self._pending_human.get("can_save"):
                raise ValueError("当前无法使用解药")
            if mode == "poison":
                if not self._pending_human.get("can_poison"):
                    raise ValueError("毒药已用完")
                tid = str(payload.get("target_id") or "").strip()
                valid_ids = {c["id"] for c in self._pending_human.get("candidates", [])}
                if tid not in valid_ids:
                    raise ValueError("请选择有效的毒杀目标")

        if not self._human_action_future.done():
            self._human_action_future.set_result(dict(payload))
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
        self.phase = self._phase_before_pause or "night_guard"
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
        if self._human_action_future and not self._human_action_future.done():
            self._human_action_future.cancel()
        if self._driver_task and not self._driver_task.done():
            self._driver_task.cancel()
        self._emit("game.cancelled", {"reason": "游戏已终止"})
        self._persist()
        self._mark_stream_terminal()
        self._finished_event.set()

    # ─── Anti-Cheat Safe View Projection ───

    def get_view(self, *, reveal_secrets: bool = False) -> Dict[str, Any]:
        is_finished = self.phase == "finished"
        show_all = is_finished or bool(reveal_secrets)
        hp = self._player_by_id(HUMAN_PLAYER_ID)
        viewer_role: Optional[WerewolfRole] = hp.role if (hp is not None and not show_all) else None
        viewer_is_wolf = viewer_role == "wolf"

        human_private: Optional[Dict[str, Any]] = None
        if hp is not None:
            human_private = {
                "role": hp.role,
                "role_label": ROLE_LABELS[hp.role],
                "camp": hp.camp,
                "role_tip": ROLE_TIPS[hp.role],
                "alive": hp.alive,
            }
            if hp.role == "wolf":
                human_private["teammates"] = [
                    {"id": p.id, "name": p.name, "seat_index": p.seat_index, "alive": p.alive}
                    for p in self.players
                    if p.role == "wolf" and p.id != hp.id
                ]
            elif hp.role == "seer":
                human_private["inspections"] = list(self.seer_inspections)
            elif hp.role == "witch":
                human_private["antidote_available"] = self.witch_antidote
                human_private["poison_available"] = self.witch_poison
            elif hp.role == "guard":
                lp = self._player_by_id(self.last_guard_target_id)
                human_private["last_guard_name"] = seat_label(lp.seat_index, lp.name) if lp else None

        board_summary = describe_board(len(self.players))

        return {
            "game_id": self.game_id,
            "game_type": self.game_type,
            "board_title": self.board_title,
            "board_summary": board_summary,
            "scene_id": self.scene_id,
            "session_id": self.session_id,
            "human_mode": self.human_mode,
            "phase": self.phase,
            "phase_label": PHASE_LABELS.get(self.phase, self.phase),
            "day_no": self.day_no,
            "max_days": MAX_DAYS,
            "current_actor_id": self.current_actor_id,
            "winner": self.winner,
            "win_reason": self.win_reason,
            "secrets_revealed": show_all,
            "human_private": human_private,
            "pending_human": dict(self._pending_human) if self._pending_human else None,
            "players": [
                p.to_dict(
                    include_secret=(show_all or p.id == HUMAN_PLAYER_ID),
                    viewer_is_wolf=viewer_is_wolf,
                )
                for p in self.players
            ],
            "days": [
                d.to_dict(include_secrets=show_all, viewer_role=viewer_role)
                for d in self.days
            ],
            "alive_count": len(self._alive_players()),
            "total_players": len(self.players),
            "last_seq": self._seq,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
