"""REST API for Multi-Agent Party Games (`/social/games/*`).

Supports Undercover (谁是卧底) and Werewolf (狼人杀).
Real-time streaming & canonical game events flow over `/ws/events` via `game:<game_id>`.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Literal, Optional, Tuple

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from backend.game_runtime.manager import GameRuntime, get_game_run_manager
from backend.game_runtime.undercover import HUMAN_PLAYER_ID, UndercoverGameRuntime
from backend.game_runtime.werewolf import WerewolfGameRuntime, describe_board
from backend.game_runtime.wordbank import list_categories

logger = logging.getLogger(__name__)

router = APIRouter(tags=["social-games"])


class CreateUndercoverGameRequest(BaseModel):
    scene_id: Optional[str] = None
    session_id: Optional[str] = None
    participants: Optional[List[str]] = None
    human_mode: Literal["spectator", "player"] = "spectator"
    human_name: str = Field(default="我", max_length=24)
    undercover_count: int = Field(default=1, ge=1, le=2)
    include_blank: bool = False
    category: Optional[str] = None
    custom_civilian_word: Optional[str] = None
    custom_undercover_word: Optional[str] = None


class CreateWerewolfGameRequest(BaseModel):
    scene_id: Optional[str] = None
    session_id: Optional[str] = None
    participants: Optional[List[str]] = None
    human_mode: Literal["spectator", "player"] = "spectator"
    human_name: str = Field(default="我", max_length=24)
    allow_witch_self_save: bool = False
    wolf_discussion: bool = True


class SubmitSpeechRequest(BaseModel):
    content: str = Field(..., min_length=1, max_length=500)


class SubmitVoteRequest(BaseModel):
    target_id: str = Field(..., min_length=1)
    reason: str = Field(default="", max_length=160)


class SubmitWerewolfActionRequest(BaseModel):
    action: Optional[str] = None
    content: Optional[str] = Field(default=None, max_length=500)
    target_id: Optional[str] = None
    mode: Optional[str] = None
    reason: str = Field(default="", max_length=160)


class RematchGameRequest(BaseModel):
    human_mode: Optional[Literal["spectator", "player"]] = None
    # Undercover-only optional overrides
    undercover_count: Optional[int] = Field(default=None, ge=1, le=2)
    include_blank: Optional[bool] = None
    category: Optional[str] = None
    custom_civilian_word: Optional[str] = None
    custom_undercover_word: Optional[str] = None
    # Werewolf-only optional overrides
    allow_witch_self_save: Optional[bool] = None
    wolf_discussion: Optional[bool] = None


def _resolve_reveal(game: GameRuntime, reveal: Optional[bool]) -> bool:
    if reveal is not None:
        return bool(reveal)
    return game.human_mode == "spectator"


def _resolve_ai_participants(
    *,
    scene_id: Optional[str],
    participants: Optional[List[str]],
) -> List[Tuple[str, str, Optional[str]]]:
    from backend.agent_config import get_agent_manager
    from backend.orchestrator import get_orchestrator

    raw_ids = list(participants or [])
    if not raw_ids and scene_id:
        scene = get_orchestrator().get_scene(scene_id)
        if scene and scene.participants:
            raw_ids = list(scene.participants)

    member_ids = list(dict.fromkeys(str(aid).strip() for aid in raw_ids if str(aid).strip()))
    agent_mgr = get_agent_manager()
    resolved: List[Tuple[str, str, Optional[str]]] = []
    for aid in member_ids:
        info = agent_mgr.get_agent(aid) or {}
        name = str(info.get("name") or aid).strip() or aid
        resolved.append((aid, name, None))
    return resolved


@router.get("/social/games/catalog")
async def get_game_catalog():
    return {
        "status": "ok",
        "games": [
            {
                "id": "undercover",
                "name": "谁是卧底",
                "subtitle": "经典语言推理 · 藏词博弈",
                "description": "确定性裁判发词计票，AI 角色轮流描述、互相猜疑与平票 PK；支持上帝观战或亲自下场参战。",
                "min_players": 3,
                "max_players": 8,
                "status": "ready",
            },
            {
                "id": "werewolf",
                "name": "狼人杀",
                "subtitle": "阵营推理 · 6–12 人自适应板子",
                "description": "守卫 / 狼队密谋 / 女巫双药 / 预言家查验 / 猎人开枪，严格信息隔离与屠边裁决；支持上帝观战或亲自下场。",
                "min_players": 6,
                "max_players": 12,
                "status": "ready",
            },
        ],
        "categories": list_categories(),
        "werewolf_boards": [describe_board(n) for n in range(6, 13)],
    }


@router.post("/social/games/undercover")
async def create_undercover_game(body: CreateUndercoverGameRequest):
    ai_roster = _resolve_ai_participants(
        scene_id=body.scene_id,
        participants=body.participants,
    )
    mgr = get_game_run_manager()
    try:
        game = mgr.create_and_start_undercover(
            ai_participants=ai_roster,
            human_mode=body.human_mode,
            human_name=body.human_name,
            undercover_count=body.undercover_count,
            include_blank=body.include_blank,
            category=body.category,
            custom_civilian_word=body.custom_civilian_word,
            custom_undercover_word=body.custom_undercover_word,
            scene_id=body.scene_id,
            session_id=body.session_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, None)),
    }


@router.post("/social/games/werewolf")
async def create_werewolf_game(body: CreateWerewolfGameRequest):
    ai_roster = _resolve_ai_participants(
        scene_id=body.scene_id,
        participants=body.participants,
    )
    mgr = get_game_run_manager()
    try:
        game = mgr.create_and_start_werewolf(
            ai_participants=ai_roster,
            human_mode=body.human_mode,
            human_name=body.human_name,
            allow_witch_self_save=body.allow_witch_self_save,
            wolf_discussion=body.wolf_discussion,
            scene_id=body.scene_id,
            session_id=body.session_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, None)),
    }


@router.get("/social/games")
async def list_games(
    scene_id: Optional[str] = Query(default=None),
    session_id: Optional[str] = Query(default=None),
    game_type: Optional[str] = Query(default=None),
    limit: int = Query(default=20, ge=1, le=50),
    reveal: Optional[bool] = Query(default=None),
):
    runtimes = get_game_run_manager().list_game_runtimes(
        scene_id=scene_id,
        session_id=session_id,
        game_type=game_type,
        limit=limit,
    )
    return {
        "status": "ok",
        "games": [g.get_view(reveal_secrets=_resolve_reveal(g, reveal)) for g in runtimes],
    }


@router.get("/social/games/{game_id}")
async def get_game(
    game_id: str,
    reveal: Optional[bool] = Query(default=None),
):
    game = get_game_run_manager().get_game(game_id)
    if game is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")
    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, reveal)),
    }


@router.post("/social/games/{game_id}/speech")
async def submit_human_speech(
    game_id: str,
    body: SubmitSpeechRequest,
    reveal: Optional[bool] = Query(default=None),
):
    game = get_game_run_manager().get_game(game_id)
    if game is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")
    try:
        if isinstance(game, UndercoverGameRuntime):
            game.submit_human_speech(body.content)
        else:
            game.submit_human_action({"content": body.content})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, reveal)),
    }


@router.post("/social/games/{game_id}/vote")
async def submit_human_vote(
    game_id: str,
    body: SubmitVoteRequest,
    reveal: Optional[bool] = Query(default=None),
):
    game = get_game_run_manager().get_game(game_id)
    if game is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")
    try:
        if isinstance(game, UndercoverGameRuntime):
            game.submit_human_vote(body.target_id, body.reason)
        else:
            game.submit_human_action({"action": "vote", "target_id": body.target_id, "reason": body.reason})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, reveal)),
    }


@router.post("/social/games/{game_id}/action")
async def submit_werewolf_action(
    game_id: str,
    body: SubmitWerewolfActionRequest,
    reveal: Optional[bool] = Query(default=None),
):
    game = get_game_run_manager().get_game(game_id)
    if game is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")
    if not isinstance(game, WerewolfGameRuntime):
        raise HTTPException(status_code=400, detail="当前游戏局不支持该动作接口")
    try:
        game.submit_human_action(body.model_dump(exclude_none=False))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, reveal)),
    }


@router.post("/social/games/{game_id}/pause")
async def pause_game(game_id: str, reveal: Optional[bool] = Query(default=None)):
    game = get_game_run_manager().get_game(game_id)
    if game is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")
    game.pause()
    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, reveal)),
    }


@router.post("/social/games/{game_id}/resume")
async def resume_game(game_id: str, reveal: Optional[bool] = Query(default=None)):
    game = get_game_run_manager().get_game(game_id)
    if game is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")
    game.resume()
    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, reveal)),
    }


@router.post("/social/games/{game_id}/stop")
async def stop_game(game_id: str, reveal: Optional[bool] = Query(default=None)):
    game = get_game_run_manager().get_game(game_id)
    if game is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")
    game.stop()
    return {
        "status": "ok",
        "game": game.get_view(reveal_secrets=_resolve_reveal(game, reveal)),
    }


@router.post("/social/games/{game_id}/rematch")
async def rematch_game(
    game_id: str,
    body: Optional[RematchGameRequest] = None,
):
    mgr = get_game_run_manager()
    prev = mgr.get_game(game_id)
    if prev is None:
        raise HTTPException(status_code=404, detail=f"游戏局不存在: {game_id}")

    if prev.phase not in ("finished", "cancelled"):
        prev.stop()

    ai_roster = [
        (p.id, p.name, p.model)
        for p in prev.players
        if not p.is_human and p.id != HUMAN_PLAYER_ID
    ]
    human_player = next((p for p in prev.players if p.is_human), None)
    human_name = human_player.name if human_player else "我"
    next_mode = body.human_mode if (body and body.human_mode) else prev.human_mode

    try:
        if isinstance(prev, WerewolfGameRuntime):
            new_game: GameRuntime = mgr.create_and_start_werewolf(
                ai_participants=ai_roster,
                human_mode=next_mode,
                human_name=human_name,
                allow_witch_self_save=(
                    body.allow_witch_self_save
                    if (body and body.allow_witch_self_save is not None)
                    else prev.allow_witch_self_save
                ),
                wolf_discussion=(
                    body.wolf_discussion
                    if (body and body.wolf_discussion is not None)
                    else prev.wolf_discussion
                ),
                scene_id=prev.scene_id,
                session_id=prev.session_id,
            )
        else:
            prev_uc_count = max(1, sum(1 for p in prev.players if p.role == "undercover"))
            prev_blank = any(p.role == "blank" for p in prev.players)
            next_uc = body.undercover_count if (body and body.undercover_count is not None) else prev_uc_count
            next_blank = body.include_blank if (body and body.include_blank is not None) else prev_blank
            next_cat = (
                body.category
                if (body and body.category is not None)
                else (None if prev.category == "自定义词库" else prev.category)
            )
            new_game = mgr.create_and_start_undercover(
                ai_participants=ai_roster,
                human_mode=next_mode,
                human_name=human_name,
                undercover_count=next_uc,
                include_blank=next_blank,
                category=next_cat,
                custom_civilian_word=body.custom_civilian_word if body else None,
                custom_undercover_word=body.custom_undercover_word if body else None,
                scene_id=prev.scene_id,
                session_id=prev.session_id,
            )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return {
        "status": "ok",
        "game": new_game.get_view(reveal_secrets=_resolve_reveal(new_game, None)),
    }
