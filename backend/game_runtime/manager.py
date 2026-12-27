"""Lifecycle manager & disk persistence for party games (`<data_dir>/collab_games`)."""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union

from .undercover import GameTurnRunner, HumanMode, LiuruyanGameRunner, UndercoverGameRuntime
from .werewolf import LiuruyanWerewolfRunner, WerewolfGameRuntime, WerewolfTurnRunner

logger = logging.getLogger(__name__)

GameRuntime = Union[UndercoverGameRuntime, WerewolfGameRuntime]


def _default_games_dir() -> Path:
    from backend.paths import data_dir
    return data_dir() / "collab_games"


class GameRunManager:
    """In-process registry + lazy hydration for active & historical games."""

    def __init__(
        self,
        *,
        root_dir: Optional[Path] = None,
        runner_factory: Optional[Callable[[], GameTurnRunner]] = None,
        werewolf_runner_factory: Optional[Callable[[], WerewolfTurnRunner]] = None,
    ) -> None:
        self._root_dir = Path(root_dir) if root_dir is not None else _default_games_dir()
        self._runner_factory = runner_factory or LiuruyanGameRunner
        self._werewolf_runner_factory = werewolf_runner_factory or LiuruyanWerewolfRunner
        self._games: Dict[str, GameRuntime] = {}

    def _state_path(self, game_id: str) -> Path:
        return self._root_dir / game_id / "state.json"

    def _used_pairs_for_scene(self, scene_id: Optional[str]) -> List[Tuple[str, str]]:
        if not scene_id:
            return []
        pairs: List[Tuple[str, str]] = []
        for g in self.list_game_runtimes(scene_id=scene_id, limit=30):
            if isinstance(g, UndercoverGameRuntime) and g.civilian_word and g.undercover_word:
                pairs.append((g.civilian_word, g.undercover_word))
        return pairs

    def create_and_start_undercover(
        self,
        *,
        ai_participants: Sequence[Tuple[str, str, Optional[str]]],
        human_mode: HumanMode = "spectator",
        human_name: str = "我",
        undercover_count: int = 1,
        include_blank: bool = False,
        category: Optional[str] = None,
        custom_civilian_word: Optional[str] = None,
        custom_undercover_word: Optional[str] = None,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        auto_start_loop: bool = True,
        rng_seed: Optional[int] = None,
    ) -> UndercoverGameRuntime:
        used = self._used_pairs_for_scene(scene_id)
        game = UndercoverGameRuntime.create_new(
            ai_participants=ai_participants,
            human_mode=human_mode,
            human_name=human_name,
            undercover_count=undercover_count,
            include_blank=include_blank,
            category=category,
            custom_civilian_word=custom_civilian_word,
            custom_undercover_word=custom_undercover_word,
            used_pairs=used,
            scene_id=scene_id,
            session_id=session_id,
            runner=self._runner_factory(),
            state_path=None,
            rng_seed=rng_seed,
        )
        game.state_path = self._state_path(game.game_id)
        game._persist()
        self._games[game.game_id] = game
        if auto_start_loop:
            game.ensure_background_loop()
        return game

    def create_and_start_werewolf(
        self,
        *,
        ai_participants: Sequence[Tuple[str, str, Optional[str]]],
        human_mode: HumanMode = "spectator",
        human_name: str = "我",
        allow_witch_self_save: bool = False,
        wolf_discussion: bool = True,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        auto_start_loop: bool = True,
        rng_seed: Optional[int] = None,
    ) -> WerewolfGameRuntime:
        game = WerewolfGameRuntime.create_new(
            ai_participants=ai_participants,
            human_mode=human_mode,
            human_name=human_name,
            allow_witch_self_save=allow_witch_self_save,
            wolf_discussion=wolf_discussion,
            scene_id=scene_id,
            session_id=session_id,
            runner=self._werewolf_runner_factory(),
            state_path=None,
            rng_seed=rng_seed,
        )
        game.state_path = self._state_path(game.game_id)
        game._persist()
        self._games[game.game_id] = game
        if auto_start_loop:
            game.ensure_background_loop()
        return game

    def get_game(self, game_id: str) -> Optional[GameRuntime]:
        clean = str(game_id or "").strip()
        if not clean or "/" in clean or "\\" in clean or ".." in clean:
            return None
        existing = self._games.get(clean)
        if existing is not None:
            return existing
        fp = self._state_path(clean)
        if not fp.is_file():
            return None
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            logger.warning("[game_manager] load failed game=%s: %s", clean, exc)
            return None
        gtype = str(data.get("game_type") or "undercover")
        game: GameRuntime
        if gtype == "werewolf":
            game = WerewolfGameRuntime.hydrate(
                data,
                runner=self._werewolf_runner_factory(),
                state_path=fp,
            )
        else:
            game = UndercoverGameRuntime.hydrate(
                data,
                runner=self._runner_factory(),
                state_path=fp,
            )
        self._games[clean] = game
        self._evict_idle_games()
        return game

    def _evict_idle_games(self, max_cached: int = 32) -> None:
        """驱逐已结束或无活跃循环的历史游戏运行实例，避免 list_game_runtimes 无限常驻内存。"""
        if len(self._games) <= max_cached:
            return
        candidates = []
        for gid, g in list(self._games.items()):
            loop_active = getattr(g, "_loop_task", None) is not None and not g._loop_task.done()
            if getattr(g, "status", "") == "running" or loop_active or getattr(g, "_subscribers", None):
                continue
            candidates.append((float(getattr(g, "updated_at", 0.0) or 0.0), gid))
        candidates.sort(key=lambda x: x[0])
        for _, gid in candidates:
            if len(self._games) <= max_cached:
                break
            self._games.pop(gid, None)

    def list_game_runtimes(
        self,
        *,
        scene_id: Optional[str] = None,
        session_id: Optional[str] = None,
        game_type: Optional[str] = None,
        limit: int = 20,
    ) -> List[GameRuntime]:
        ordered_ids = list(self._games.keys())
        seen = set(ordered_ids)
        if self._root_dir.is_dir():
            disk_entries: List[Tuple[float, str]] = []
            for child in self._root_dir.iterdir():
                if not child.is_dir() or child.name in seen:
                    continue
                sf = child / "state.json"
                if sf.is_file():
                    try:
                        disk_entries.append((sf.stat().st_mtime, child.name))
                    except OSError:
                        continue
            disk_entries.sort(key=lambda x: x[0], reverse=True)
            ordered_ids.extend(gid for _, gid in disk_entries)

        matched: List[GameRuntime] = []
        for gid in ordered_ids:
            g = self.get_game(gid)
            if g is None:
                continue
            if scene_id and g.scene_id != scene_id:
                continue
            if session_id and g.session_id != session_id:
                continue
            if game_type and g.game_type != game_type:
                continue
            matched.append(g)
            if len(matched) >= max(1, limit):
                break
        matched.sort(key=lambda x: x.updated_at, reverse=True)
        return matched

    async def shutdown_all(self) -> None:
        tasks = []
        for g in list(self._games.values()):
            if g.phase not in ("finished", "cancelled"):
                g.pause()
            if g._driver_task and not g._driver_task.done():
                g._driver_task.cancel()
                tasks.append(g._driver_task)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)


_game_manager: Optional[GameRunManager] = None


def get_game_run_manager() -> GameRunManager:
    global _game_manager
    if _game_manager is None:
        _game_manager = GameRunManager()
    return _game_manager


def set_game_run_manager_for_testing(manager: Optional[GameRunManager]) -> None:
    global _game_manager
    _game_manager = manager
