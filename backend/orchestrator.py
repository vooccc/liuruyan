"""
议事厅场景编排层 — Scene + Orchestrator

职责：
- 场景生命周期管理：创建 / 推进 / 解决 / 取消 / 召唤参与者
- 场景类型：`free`（生产力剧本与自由协作）、`game`（趣味游戏局，如谁是卧底）
- 会中分工视角（role_assignments）与并行泳道 Git Worktree 元数据持久化
- 通用羁绊里程碑检测（不绑定任何硬编码默认角色 ID）
"""
from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from . import paths


# ====== 场景类型 ======
SCENE_FREE = "free"   # 自由 / 生产力剧本协作
SCENE_GAME = "game"   # 趣味游戏局（谁是卧底等）

VALID_SCENE_TYPES = {SCENE_FREE, SCENE_GAME}

SCENE_TYPE_LABELS = {
    SCENE_FREE: "自由",
    SCENE_GAME: "游戏局",
}

SCENE_TYPE_ICONS = {
    SCENE_FREE: "💬",
    SCENE_GAME: "🎭",
}

# 默认阶段标识（保持 Scene.phase 字段向后兼容）
PHASE_OPENING = "opening"

# 结束条件
END_RESOLVED = "resolved"
END_USER_INTERRUPT = "user_interrupt"
END_TTL_EXPIRED = "ttl_expired"
END_CANCELLED = "cancelled"

DEFAULT_SCENE_TTL = 12


# ====== 通用羁绊里程碑定义（适用于所有用户角色，不绑定默认角色 ID） ======
BOND_MILESTONES = [
    {"depth": 1, "title": "初次协作", "desc": "原来你不是我想的那样"},
    {"depth": 2, "title": "默契配合", "desc": "一个眼神就够了"},
    {"depth": 3, "title": "互相信任", "desc": "这次，我听你的"},
    {"depth": 4, "title": "危机共渡", "desc": "并肩作战的印记"},
    {"depth": 5, "title": "秘密共享", "desc": "这件事我只告诉你"},
    {"depth": 6, "title": "羁绊觉醒", "desc": "关系名发生改变"},
    {"depth": 7, "title": "不可替代", "desc": "没有你的战场我不打"},
    {"depth": 8, "title": "生死之交", "desc": "可以托付后背的人"},
    {"depth": 9, "title": "灵魂共振", "desc": "无需言语的默契"},
    {"depth": 10, "title": "传说", "desc": "这个关系本身就是一个故事"},
]


# ====== Scene 模型 ======
@dataclass
class Scene:
    """议事厅场景（多人协作 / 游戏局容器）"""

    id: str
    scene_type: str
    participants: List[str]
    trigger: str
    narrative_arc: str = ""

    phase: str = PHASE_OPENING
    turn_order: List[str] = field(default_factory=list)
    current_turn: int = 0
    current_speaker: Optional[str] = None

    shared_context: Dict = field(default_factory=dict)
    linked_task_id: Optional[str] = None

    end_condition: Optional[str] = None
    ttl: int = DEFAULT_SCENE_TTL

    created_at: str = ""
    updated_at: str = ""
    resolved_at: Optional[str] = None

    metadata: Dict = field(default_factory=dict)

    def __post_init__(self):
        if not self.created_at:
            self.created_at = datetime.now().isoformat()
        if not self.updated_at:
            self.updated_at = self.created_at
        if not self.turn_order and self.participants:
            self.turn_order = list(self.participants)
        if not self.current_speaker and self.turn_order:
            self.current_speaker = self.turn_order[0]

    @property
    def is_active(self) -> bool:
        return self.end_condition is None

    @property
    def label(self) -> str:
        return SCENE_TYPE_LABELS.get(self.scene_type, self.scene_type)

    @property
    def icon(self) -> str:
        return SCENE_TYPE_ICONS.get(self.scene_type, "📋")

    def to_dict(self) -> Dict:
        return {
            "id": self.id,
            "scene_type": self.scene_type,
            "scene_type_label": self.label,
            "icon": self.icon,
            "participants": self.participants,
            "trigger": self.trigger,
            "narrative_arc": self.narrative_arc,
            "phase": self.phase,
            "phase_label": "游戏局" if self.scene_type == SCENE_GAME else "自由",
            "turn_order": self.turn_order,
            "current_turn": self.current_turn,
            "current_speaker": self.current_speaker,
            "shared_context": self.shared_context,
            "linked_task_id": self.linked_task_id,
            "end_condition": self.end_condition,
            "end_condition_label": {
                END_RESOLVED: "已结束",
                END_USER_INTERRUPT: "用户打断",
                END_TTL_EXPIRED: "超时结束",
                END_CANCELLED: "已取消",
            }.get(self.end_condition or "", ""),
            "ttl": self.ttl,
            "is_active": self.is_active,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "resolved_at": self.resolved_at,
            "metadata": self.metadata,
        }


# ====== Orchestrator 引擎 ======
class Orchestrator:
    """议事厅场景编排引擎（无旧版叙事能量/冷却/硬编码角色成就包袱）"""

    def __init__(self, data_dir: Optional[str] = None):
        self.data_dir = Path(data_dir) if data_dir else paths.orchestrator_data_dir()
        self.data_dir.mkdir(parents=True, exist_ok=True)

        self._scenes: Dict[str, Scene] = {}
        self._history: List[Dict] = []

        self._load()

    # ====== 场景生命周期 ======

    def create_scene(
        self,
        scene_type: str,
        participants: List[str],
        trigger: str = "",
        shared_context: Optional[Dict] = None,
        linked_task_id: Optional[str] = None,
        ttl: int = DEFAULT_SCENE_TTL,
        force: bool = False,
    ) -> Tuple[Optional[Scene], str]:
        """创建协作或游戏场景；返回 (Scene, reason)。"""
        _ = force
        if scene_type not in VALID_SCENE_TYPES:
            return None, f"无效场景类型: {scene_type}"

        if len(participants) < 2:
            return None, "场景至少需要2个参与者"

        scene = Scene(
            id=str(uuid.uuid4())[:8],
            scene_type=scene_type,
            participants=list(participants),
            trigger=trigger or self._auto_trigger_desc(scene_type, participants),
            narrative_arc=(
                "趣味规则博弈局"
                if scene_type == SCENE_GAME
                else "无预设剧本，自由协作讨论"
            ),
            shared_context=dict(shared_context or {}),
            linked_task_id=linked_task_id,
            ttl=ttl,
        )

        self._scenes[scene.id] = scene
        self._save()
        return scene, ""

    def get_scene(self, scene_id: str) -> Optional[Scene]:
        return self._scenes.get(scene_id)

    def get_active_scenes(self) -> List[Scene]:
        return [s for s in self._scenes.values() if s.is_active]

    def advance_scene(self, scene_id: str, speaker_response: Optional[str] = None) -> Tuple[Optional[Scene], str]:
        """推进场景轮次并记录发言摘要（不再因旧叙事 TTL 强制散会）。"""
        scene = self._scenes.get(scene_id)
        if not scene:
            return None, "场景不存在"
        if not scene.is_active:
            return None, "场景已结束"

        scene.current_turn += 1
        scene.updated_at = datetime.now().isoformat()

        if scene.turn_order:
            idx = scene.current_turn % len(scene.turn_order)
            scene.current_speaker = scene.turn_order[idx]

        if speaker_response and scene.current_speaker:
            history = scene.shared_context.setdefault("dialogue_history", [])
            history.append({
                "speaker": scene.current_speaker,
                "content": speaker_response,
                "turn": scene.current_turn,
                "phase": scene.phase,
            })
            if len(history) > 50:
                scene.shared_context["dialogue_history"] = history[-50:]

        self._save()
        return scene, ""

    def resolve_scene(self, scene_id: str, end_condition: str = END_RESOLVED) -> Tuple[Optional[Scene], str]:
        """结束场景并归档至历史列表。"""
        scene = self._scenes.get(scene_id)
        if not scene:
            return None, "场景不存在"
        if not scene.is_active:
            return None, "场景已结束"

        scene.end_condition = end_condition
        scene.resolved_at = datetime.now().isoformat()
        scene.updated_at = scene.resolved_at

        self._history.append(scene.to_dict())
        if len(self._history) > 100:
            self._history = self._history[-100:]

        del self._scenes[scene_id]
        self._save()
        return scene, ""

    def cancel_scene(self, scene_id: str) -> Tuple[Optional[Scene], str]:
        """取消场景（用户主动）"""
        return self.resolve_scene(scene_id, END_CANCELLED)

    def add_participant(self, scene_id: str, agent_id: str) -> Tuple[Optional[Scene], str]:
        """向场景添加参与者（召唤）"""
        scene = self._scenes.get(scene_id)
        if not scene:
            return None, "场景不存在"
        if not scene.is_active:
            return None, "场景已结束"
        if agent_id in scene.participants:
            return scene, ""

        scene.participants.append(agent_id)
        scene.turn_order.append(agent_id)
        scene.updated_at = datetime.now().isoformat()

        self._save()
        return scene, ""

    def update_role_assignments(
        self,
        scene_id: str,
        role_assignments: Dict[str, Dict[str, str]],
    ) -> Tuple[Optional[Scene], str]:
        """更新场景内各角色的差异化分工视角（会中可随时调整）。"""
        scene = self._scenes.get(scene_id)
        if not scene:
            return None, "场景不存在"
        if not scene.is_active:
            return None, "场景已结束"

        cleaned: Dict[str, Dict[str, str]] = {}
        for aid, spec in (role_assignments or {}).items():
            if not isinstance(aid, str) or not aid.strip() or not isinstance(spec, dict):
                continue
            role = str(spec.get("role") or "").strip()
            instruction = str(spec.get("instruction") or "").strip()
            if role or instruction:
                cleaned[aid.strip()] = {
                    "role": role,
                    "instruction": instruction,
                }

        scene.shared_context["role_assignments"] = cleaned
        scene.updated_at = datetime.now().isoformat()
        self._save()
        return scene, ""

    def upsert_lane_worktrees(
        self,
        scene_id: str,
        parallel_group_id: str,
        *,
        repo_root: str,
        base_branch: str = "",
        base_commit: str = "",
        lanes: Optional[Dict[str, Dict[str, Any]]] = None,
    ) -> Tuple[Optional[Scene], str]:
        """写入或合并某并行波次的每泳道 Git Worktree 沙箱元数据并持久化。"""
        scene = self._scenes.get(scene_id)
        if not scene:
            return None, "场景不存在"
        if not parallel_group_id:
            return None, "缺少 parallel_group_id"

        all_waves = scene.shared_context.get("lane_worktrees")
        if not isinstance(all_waves, dict):
            all_waves = {}
        wave = all_waves.get(parallel_group_id)
        if not isinstance(wave, dict):
            wave = {
                "repo_root": repo_root,
                "base_branch": base_branch,
                "base_commit": base_commit,
                "lanes": {},
            }
        else:
            if repo_root:
                wave["repo_root"] = repo_root
            if base_branch:
                wave["base_branch"] = base_branch
            if base_commit:
                wave["base_commit"] = base_commit
            if not isinstance(wave.get("lanes"), dict):
                wave["lanes"] = {}

        for aid, info in (lanes or {}).items():
            if not isinstance(aid, str) or not aid.strip() or not isinstance(info, dict):
                continue
            wave["lanes"][aid.strip()] = dict(info)

        all_waves[parallel_group_id] = wave
        scene.shared_context["lane_worktrees"] = all_waves
        scene.updated_at = datetime.now().isoformat()
        self._save()
        return scene, ""

    def update_lane_worktree_status(
        self,
        scene_id: str,
        parallel_group_id: str,
        agent_id: str,
        status: str,
    ) -> Tuple[Optional[Scene], str]:
        """更新指定泳道 Worktree 的生命周期状态（active / merged / removed）。"""
        scene = self._scenes.get(scene_id)
        if not scene:
            return None, "场景不存在"
        clean_status = (status or "").strip().lower()
        if clean_status not in ("active", "merged", "removed"):
            return None, f"无效状态: {status}"

        all_waves = scene.shared_context.get("lane_worktrees")
        if not isinstance(all_waves, dict):
            return None, "该场景尚无沙箱 Worktree 记录"
        wave = all_waves.get(parallel_group_id)
        if not isinstance(wave, dict) or not isinstance(wave.get("lanes"), dict):
            return None, f"波次 {parallel_group_id} 无沙箱 Worktree 记录"
        lane_entry = wave["lanes"].get(agent_id)
        if not isinstance(lane_entry, dict):
            return None, f"角色 {agent_id} 无沙箱 Worktree 记录"

        now_iso = datetime.now().isoformat()
        lane_entry["status"] = clean_status
        lane_entry["updated_at"] = now_iso
        if clean_status == "merged":
            lane_entry["merged_at"] = now_iso
        elif clean_status == "removed":
            lane_entry["removed_at"] = now_iso

        scene.updated_at = now_iso
        self._save()
        return scene, ""

    # ====== 通用羁绊里程碑 ======

    def check_bond_milestone(self, agent_a: str, agent_b: str, bond_depth: int) -> Optional[Dict]:
        """检查羁绊是否达到新里程碑"""
        for m in BOND_MILESTONES:
            if bond_depth == m["depth"]:
                return {
                    "type": "bond_milestone",
                    "agents": [agent_a, agent_b],
                    "depth": m["depth"],
                    "title": m["title"],
                    "desc": m["desc"],
                }
        return None

    # ====== 场景系统提示词构建 ======

    def build_scene_system_prompt(
        self,
        scene: Scene,
        agent_id: str,
        agent_name: str,
        other_agents_info: Dict[str, Dict],
        user_relation_info: Optional[Dict] = None,
        blind_parallel: bool = False,
        clean_blind: bool = False,
        allow_peer_notes: bool = False,
    ) -> str:
        """为议事厅协作中的角色构建 system prompt 附加段。"""
        role_assignments = scene.shared_context.get("role_assignments")
        if not isinstance(role_assignments, dict):
            role_assignments = {}

        def _format_other(aid: str, info: Dict) -> str:
            name = info.get("name", aid)
            assigned = role_assignments.get(aid)
            role_label = str(assigned.get("role") or "").strip() if isinstance(assigned, dict) else ""
            if clean_blind or info.get("clean_blind"):
                return f"{name}（负责「{role_label}」）" if role_label else name
            stage_label = str(info.get("stage_label") or "").strip()
            if stage_label:
                co = int(info.get("co_sessions") or 0)
                parts = []
                if role_label:
                    parts.append(f"负责「{role_label}」")
                parts.append(stage_label if co <= 0 else f"{stage_label}·共事{co}次")
                return f"{name}（{'，'.join(parts)}）"
            # 兼容旧调用方（如历史测试仍传 bond_type / affinity）
            role_part = f"负责「{role_label}」、" if role_label else ""
            return f"{name}（{role_part}{info.get('bond_type', '初识')}）"

        others_str = "、".join(_format_other(aid, info) for aid, info in other_agents_info.items())

        peers_impression_section = ""
        if not clean_blind and other_agents_info:
            peer_lines: List[str] = []
            for aid, info in other_agents_info.items():
                if info.get("clean_blind") or "stage" not in info:
                    continue
                pname = info.get("name", aid)
                stage = info.get("stage", "stranger")
                stage_label = info.get("stage_label", "陌生")
                co = int(info.get("co_sessions") or 0)
                if stage == "stranger":
                    peer_lines.append(f"- **{pname}**（`{aid}` · 陌生）：你此前从未与 TA 共事过，还不了解对方风格。")
                    continue
                meta = f"`{aid}` · {stage_label}" + (f" · 共事{co}次" if co > 0 else "")
                parts: List[str] = []
                if info.get("initial_note"):
                    parts.append(f"渊源：{info['initial_note']}")
                if info.get("impression"):
                    parts.append(str(info["impression"]))
                elif info.get("recent_topics"):
                    parts.append(f"曾一起处理过：{'、'.join(info['recent_topics'][-2:])}")
                if info.get("strengths"):
                    parts.append(f"特点：{'、'.join(info['strengths'])}")
                summary = "；".join(parts) if parts else "有过初步交集，仍在了解中。"
                peer_lines.append(f"- **{pname}**（{meta}）：{summary}")
            if peer_lines:
                peers_impression_section = "\n## 你对本场同台伙伴的印象\n" + "\n".join(peer_lines) + "\n"

        playbook_label = str(scene.shared_context.get("playbook_label") or "").strip()
        playbook_instruction = str(scene.shared_context.get("playbook_instruction") or "").strip()
        playbook_section = ""
        if playbook_label or playbook_instruction:
            pb_lines = [f"## 议事剧本：{playbook_label or '专项协作'}"]
            if playbook_instruction:
                pb_lines.append(playbook_instruction)
            playbook_section = "\n" + "\n".join(pb_lines) + "\n"

        own_assignment = role_assignments.get(agent_id)
        role_section = ""
        if isinstance(own_assignment, dict):
            own_role = str(own_assignment.get("role") or "").strip()
            own_inst = str(own_assignment.get("instruction") or "").strip()
            if own_role or own_inst:
                r_lines = [f"## 你在本场议事中的专属分工视角：{own_role or '专项审查'}"]
                if own_inst:
                    r_lines.append(f"- 你的核心职责：{own_inst}")
                r_lines.append("- 请优先深挖你负责的视角并给出实证判断，避免泛泛重复其他角色负责的维度")
                role_section = "\n" + "\n".join(r_lines) + "\n"

        user_relation_str = ""
        if user_relation_info and not clean_blind:
            line = user_relation_info.get("current_line", "羁绊线")
            depth = user_relation_info.get("bond_depth", 0)
            user_relation_str = f"""
## 你与用户的关系
关系类型：{line}（恋人线/羁绊线/守护线）
关系深度：{depth}
"""

        dialogue_context = ""
        history = scene.shared_context.get("dialogue_history", [])
        if history:
            recent = history[-6:]
            lines = []
            for h in recent:
                speaker_name = h.get("speaker", "?")
                for aid, info in other_agents_info.items():
                    if aid == h.get("speaker"):
                        speaker_name = info.get("name", aid)
                        break
                lines.append(f"{speaker_name}: {h.get('content', '')[:100]}")
            dialogue_context = f"""
## 之前的对话
{chr(10).join(lines)}
"""

        stage_line = (
            f"当前模式：趣味游戏局（第{scene.current_turn + 1}轮）"
            if scene.scene_type == SCENE_GAME
            else f"当前模式：自由协作（第{scene.current_turn + 1}轮，无固定阶段与轮次限制）"
        )

        parallel_rules = (
            "\n- 【独立支线模式】当前处于并行盲答隔离阶段：你与其他角色各自走独立支线，在用户主动合流总结前，你看不到其他角色本阶段的回答与调研，他们也看不到你的\n"
            "- 请完全基于你自己的独立判断、工具实测与自身历史脉络回应用户，避免客套附和，不要臆测或假装知道其他角色本阶段说了什么"
            if blind_parallel
            else ""
        )

        peer_note_rule = (
            "\n- 【私人印象本（完全自愿）】若某位同台伙伴本轮的表现真正刷新了你对 TA 的认知"
            "（如突出的长板/盲区、尖锐交锋或关键兜底），可按自己意愿调用 `note_peer_impression` "
            "以第一人称精修你对 TA 的印象卡；平淡配合无需记录，禁止凑流水账或客套话"
            if (allow_peer_notes and not clean_blind and not blind_parallel)
            else ""
        )

        return f"""## 当前场景
你正处于「{scene.label}」场景中，与{others_str}共处。
场景描述：{scene.trigger}
{stage_line}{playbook_section}{role_section}{peers_impression_section}
{dialogue_context}
{user_relation_str}
## 场景规则
- 你可以感知其他角色的发言
- 你的回复会被其他角色看到
- 保持角色一致性，按你的性格和真实熟悉度做出反应
- 不要读心——你只知道对方说了什么，不知道对方在想什么{parallel_rules}{peer_note_rule}
- 当前轮到你发言，请以{agent_name}的身份回应"""

    def _auto_trigger_desc(self, scene_type: str, participants: List[str]) -> str:
        if scene_type == SCENE_GAME:
            return f"{'、'.join(participants)} 开启了一场趣味游戏局"
        return f"{'、'.join(participants)} 在议事厅自由协作讨论"

    # ====== 持久化 ======

    def _save(self):
        data = {
            "scenes": {sid: s.to_dict() for sid, s in self._scenes.items()},
            "history": self._history[-100:],
        }
        try:
            with open(self.data_dir / "orchestrator.json", "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except Exception:
            pass

    def _load(self):
        fp = self.data_dir / "orchestrator.json"
        if not fp.exists():
            return
        try:
            with open(fp, "r", encoding="utf-8-sig") as f:
                data = json.load(f)

            for sid, sd in data.get("scenes", {}).items():
                stype = sd.get("scene_type", SCENE_FREE)
                if stype not in VALID_SCENE_TYPES:
                    # 忽略已移除的旧叙事场景或回退为 free
                    stype = SCENE_FREE
                self._scenes[sid] = Scene(
                    id=sd["id"],
                    scene_type=stype,
                    participants=sd["participants"],
                    trigger=sd.get("trigger", ""),
                    narrative_arc=sd.get("narrative_arc", ""),
                    phase=sd.get("phase", PHASE_OPENING),
                    turn_order=sd.get("turn_order", []),
                    current_turn=sd.get("current_turn", 0),
                    current_speaker=sd.get("current_speaker"),
                    shared_context=sd.get("shared_context", {}),
                    linked_task_id=sd.get("linked_task_id"),
                    end_condition=sd.get("end_condition"),
                    ttl=sd.get("ttl", DEFAULT_SCENE_TTL),
                    created_at=sd.get("created_at", ""),
                    updated_at=sd.get("updated_at", ""),
                    resolved_at=sd.get("resolved_at"),
                    metadata=sd.get("metadata", {}),
                )

            self._history = data.get("history", [])
        except Exception:
            pass

    def get_stats(self) -> Dict:
        return {
            "active_scenes": len(self._scenes),
            "total_history": len(self._history),
        }


# ====== 全局单例 ======
_orchestrator: Optional[Orchestrator] = None


def get_orchestrator() -> Orchestrator:
    global _orchestrator
    if _orchestrator is None:
        _orchestrator = Orchestrator()
    return _orchestrator
