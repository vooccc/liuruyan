"""AutoDream — 离线/空闲期睡眠记忆整合与自愈引擎（Phase 1）。

设计理念（融合 Claude Code `autoDream` + Anthropic 2026-11《The Components of Agent Memory》）：
1. **双速架构**：
   - 在线快路径：`MemoryRefinerV2` + `MemoryRefineQueue` 负责逐轮及时沉淀；
   - 离线慢路径（本模块）：在空闲期或用户手动触发时，周期性做跨会话审视、去重合并、
     断链修复、臃肿精炼与 KV 温度衰减——让记忆越用越清澈，而非越堆越脏。
2. **零外部依赖的原子快照与一键回滚**：
   - 每次写入前自动将受控 Markdown/JSON 资产快照至 `<memory_dir>/.dream_snapshots/<dream_id>/`
     （不依赖用户机器安装 git.exe，PyInstaller 打包即用，保留最近 10 份）；
   - `rollback(dream_id)` 原子还原变更前字节状态，零风险。
3. **四阶段管线（支持纯确定性无 LLM 降级 + `dry_run` 预检）**：
   - Stage 1 Orient & Audit：盘点臃肿文件、重叠/超限专题、Wiki `[[断链]]`、待衰减 KV 与未覆盖会话；
   - Stage 2 Cross-Session Harvest（可选 LLM）：抽读距上次做梦后新增的会话摘要，补漏跨会话关键决策与偏好；
   - Stage 3 Consolidate & Heal：修复 `[[断链]]`、合并重叠/超限专题树叉、蒸馏 `REFLECTIONS.md` /
     `GLOBAL.md` / 超长 `FACTS.md`（均带 Secret Guard 与防误删缩水护栏）、衰减冷 KV；
   - Stage 4 Watermark & Report：落盘水位 `.dream_state.json` + 人类可读梦境简报 `dream_history.jsonl` +
     失效对应 agent 的会话前缀快照。
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import shutil
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .memory_secret_guard import redact_dict, scrub_text

logger = logging.getLogger(__name__)

# 默认触发门控与容量阈值
DEFAULT_MIN_INTERVAL_HOURS = 24.0
DEFAULT_MIN_NEW_SESSIONS = 3
MAX_DREAM_SNAPSHOTS = 10
MAX_DREAM_HISTORY = 50
MAX_HARVEST_SESSIONS = 5
MAX_HARVEST_DIGEST_CHARS = 6000

REFLECTIONS_DISTILL_MIN_LINES = 35
REFLECTIONS_DISTILL_MIN_CHARS = 3500
GLOBAL_COMPACT_MIN_CHARS = 3500
CARD_COMPACT_MIN_CHARS = 5000
TOPIC_OVERLAP_JACCARD_THRESHOLD = 0.55

_STATE_FILENAME = ".dream_state.json"
_HISTORY_FILENAME = "dream_history.jsonl"
_SNAPSHOTS_DIRNAME = ".dream_snapshots"
_CONFIG_FILENAME = "dream_config.json"

_DREAM_LOCKS: Dict[str, threading.Lock] = {}
_DREAM_LOCKS_GUARD = threading.Lock()
_DREAM_CONFIG_LOCK = threading.Lock()


def _dream_config_path() -> Path:
    from . import paths

    return paths.data_dir() / _CONFIG_FILENAME


def load_dream_config() -> Dict[str, Any]:
    """读取全局 AutoDream 配置（持久化于 data/dream_config.json）。

    默认 `auto_enabled=False`：软件开着绝不会未经允许在后台静默消耗付费 Token；
    用户可在记忆浏览器中随时开启自动做梦，或指定专用便宜/快模型。
    若显式设置了环境变量 `LIURUYAN_AUTODREAM_ENABLED=1/0`，则以环境变量为覆盖。
    """
    defaults: Dict[str, Any] = {
        "auto_enabled": False,
        "online_refine_enabled": True,
        "provider_id": "",
        "model": "",
        "min_interval_hours": DEFAULT_MIN_INTERVAL_HOURS,
        "min_new_sessions": DEFAULT_MIN_NEW_SESSIONS,
    }
    p = _dream_config_path()
    with _DREAM_CONFIG_LOCK:
        if p.exists():
            try:
                raw = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    if isinstance(raw.get("auto_enabled"), bool):
                        defaults["auto_enabled"] = raw["auto_enabled"]
                    if isinstance(raw.get("online_refine_enabled"), bool):
                        defaults["online_refine_enabled"] = raw["online_refine_enabled"]
                    if isinstance(raw.get("provider_id"), str):
                        defaults["provider_id"] = raw["provider_id"].strip()
                    if isinstance(raw.get("model"), str):
                        defaults["model"] = raw["model"].strip()
                    if isinstance(raw.get("min_interval_hours"), (int, float)) and raw["min_interval_hours"] >= 1:
                        defaults["min_interval_hours"] = float(raw["min_interval_hours"])
                    if isinstance(raw.get("min_new_sessions"), int) and raw["min_new_sessions"] >= 1:
                        defaults["min_new_sessions"] = int(raw["min_new_sessions"])
            except (OSError, json.JSONDecodeError):
                pass
    env_flag = os.getenv("LIURUYAN_AUTODREAM_ENABLED")
    if env_flag is not None and env_flag.strip() != "":
        defaults["auto_enabled"] = env_flag.strip().lower() in ("1", "true", "yes", "on")
    refine_env = os.getenv("LIURUYAN_ONLINE_REFINE_ENABLED")
    if refine_env is not None and refine_env.strip() != "":
        defaults["online_refine_enabled"] = refine_env.strip().lower() in ("1", "true", "yes", "on")
    return defaults


def save_dream_config(patch: Dict[str, Any]) -> Dict[str, Any]:
    """局部更新并原子落盘 AutoDream 与后台提炼配置。"""
    current = load_dream_config()
    if "auto_enabled" in patch and patch["auto_enabled"] is not None:
        current["auto_enabled"] = bool(patch["auto_enabled"])
    if "online_refine_enabled" in patch and patch["online_refine_enabled"] is not None:
        current["online_refine_enabled"] = bool(patch["online_refine_enabled"])
    if "provider_id" in patch and patch["provider_id"] is not None:
        current["provider_id"] = str(patch["provider_id"]).strip()
    if "model" in patch and patch["model"] is not None:
        current["model"] = str(patch["model"]).strip()
    if "min_interval_hours" in patch and patch["min_interval_hours"] is not None:
        current["min_interval_hours"] = max(1.0, min(720.0, float(patch["min_interval_hours"])))
    if "min_new_sessions" in patch and patch["min_new_sessions"] is not None:
        current["min_new_sessions"] = max(1, min(100, int(patch["min_new_sessions"])))

    p = _dream_config_path()
    with _DREAM_CONFIG_LOCK:
        _atomic_write_text(p, json.dumps(current, ensure_ascii=False, indent=2) + "\n")
    return current


class _BoundDreamLLMClient:
    """将 LLMClient 与指定的 CallModelConfig 绑定，确保后台做梦精准路由到用户选定模型或角色模型。"""

    def __init__(self, inner: Any, call_config: Any, agent_id: Optional[str] = None) -> None:
        self._inner = inner
        self._call_config = call_config
        self._agent_id = (agent_id or "").strip() or None
        self.model = getattr(call_config, "model", None) or getattr(inner, "model", None)

    def chat_completion(self, messages: List[Dict[str, str]], **kwargs) -> Dict[str, Any]:
        if self._call_config is not None and "call_config" not in kwargs:
            kwargs["call_config"] = self._call_config
        from .llm_client import use_usage_context
        with use_usage_context(agent_id=self._agent_id):
            return self._inner.chat_completion(messages, **kwargs)


def resolve_dream_llm_client(agent_id: str, config: Optional[Dict[str, Any]] = None) -> Tuple[Any, Optional[str]]:
    """解析 AutoDream 使用的 LLM 客户端与实际模型名。

    优先级：
    1. dream_config 中显式指定的 (model, provider_id)（用户可专门选便宜快模型如 Flash/DeepSeek/Haiku）；
    2. 当前角色 `agent_id` 的活跃默认模型（resolve_call_model_config(agent_id=agent_id)）；
    3. 全局默认模型。
    """
    cfg = config if config is not None else load_dream_config()
    try:
        from .agent import get_agent

        raw_client = get_agent(agent_id).llm_client
    except Exception:
        return None, None

    override_model = (cfg.get("model") or "").strip() or None
    override_provider = (cfg.get("provider_id") or "").strip() or None
    call_cfg = None
    try:
        from .llm_call_config import resolve_call_model_config

        if override_model:
            call_cfg = resolve_call_model_config(
                agent_id=agent_id,
                override=override_model,
                override_provider=override_provider,
            )
        else:
            call_cfg = resolve_call_model_config(agent_id=agent_id)
    except Exception as exc:
        logger.debug("[AutoDream] resolve_call_model_config fallback for %s: %s", agent_id, exc)
        call_cfg = None

    bound = _BoundDreamLLMClient(raw_client, call_cfg, agent_id=agent_id)
    return bound, bound.model


def _get_dream_lock(key: str) -> threading.Lock:
    with _DREAM_LOCKS_GUARD:
        lk = _DREAM_LOCKS.get(key)
        if lk is None:
            lk = threading.Lock()
            _DREAM_LOCKS[key] = lk
        return lk


def _atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def _extract_tokens_for_overlap(text: str) -> Set[str]:
    """提取用于判断两个专题树叉是否高度重叠的词/2-gram 集合。"""
    clean = re.sub(r"[#*_`>\-\[\]()]", " ", (text or "").lower())
    tokens: Set[str] = set()
    for w in re.findall(r"[a-z0-9_]{3,}", clean):
        tokens.add(w)
    for seg in re.findall(r"[\u4e00-\u9fff]{2,}", clean):
        if len(seg) == 2:
            tokens.add(seg)
        else:
            for i in range(len(seg) - 1):
                tokens.add(seg[i : i + 2])
    return tokens


def _topic_jaccard(text_a: str, text_b: str) -> float:
    sa = _extract_tokens_for_overlap(text_a)
    sb = _extract_tokens_for_overlap(text_b)
    if not sa or not sb:
        return 0.0
    inter = len(sa & sb)
    union = len(sa | sb)
    return inter / union if union else 0.0


def _strip_code_fence(text: str) -> str:
    s = (text or "").strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z]*\n|\n```$", "", s).strip()
    return s


def _dedupe_markdown_sections_deterministic(content: str) -> Tuple[str, int]:
    """无 LLM 时的确定性去重：按 `## ` 或 `### ` 段落去重（保留首次/最新不重复段落）。"""
    if not content.strip():
        return content, 0
    lines = content.splitlines()
    header: List[str] = []
    sections: List[List[str]] = []
    cur: List[str] = []
    in_sections = False
    for ln in lines:
        if ln.startswith("## ") or ln.startswith("### "):
            in_sections = True
            if cur:
                sections.append(cur)
            cur = [ln]
        elif in_sections:
            cur.append(ln)
        else:
            header.append(ln)
    if cur:
        sections.append(cur)

    if len(sections) <= 1:
        return content, 0

    seen_norm: Set[str] = set()
    kept: List[List[str]] = []
    removed = 0
    for sec in sections:
        # 归一化正文（忽略日期前缀）判定重复
        body = "\n".join(sec)
        norm = re.sub(r"\[\d{4}-\d{2}-\d{2}\]", "", body)
        norm = re.sub(r"\s+", " ", norm).strip().lower()
        if norm and norm in seen_norm:
            removed += 1
            continue
        if norm:
            seen_norm.add(norm)
        kept.append(sec)

    if removed == 0:
        return content, 0
    rebuilt = "\n".join(header).rstrip()
    sec_text = "\n\n".join("\n".join(s).strip() for s in kept)
    out = f"{rebuilt}\n\n{sec_text}\n" if rebuilt else f"{sec_text}\n"
    return out, removed


class MemoryDreamEngine:
    """单个 Agent 的离线/空闲记忆睡眠整合引擎。"""

    def __init__(
        self,
        memory_manager: Any,
        *,
        llm_client: Any = None,
        sessions_dir: Optional[Path] = None,
        agent_id: Optional[str] = None,
    ) -> None:
        self.memory_manager = memory_manager
        self.llm_client = llm_client
        self.agent_id = agent_id or getattr(memory_manager, "agent_id", None) or "default"
        self.base_dir = Path(memory_manager.base_dir)
        self.memory_dir = Path(memory_manager.memory_dir)
        self.sessions_dir = sessions_dir if sessions_dir is not None else self._default_sessions_dir()
        self._lock_key = str(self.memory_dir.resolve())

    def _default_sessions_dir(self) -> Optional[Path]:
        try:
            from . import paths

            sdir = paths.agents_dir() / self.agent_id / "sessions"
            return sdir if sdir.exists() else None
        except Exception:
            return None

    @property
    def _state_path(self) -> Path:
        return self.memory_dir / _STATE_FILENAME

    @property
    def _history_path(self) -> Path:
        return self.memory_dir / _HISTORY_FILENAME

    @property
    def _snapshots_root(self) -> Path:
        return self.memory_dir / _SNAPSHOTS_DIRNAME

    # ── 水位与门控 ────────────────────────────────────────────────────

    def _read_state(self) -> Dict[str, Any]:
        if not self._state_path.exists():
            return {"last_dream_at": 0.0, "last_dream_id": None, "last_status": "never", "runs_count": 0}
        try:
            data = json.loads(self._state_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except (OSError, json.JSONDecodeError):
            pass
        return {"last_dream_at": 0.0, "last_dream_id": None, "last_status": "never", "runs_count": 0}

    def _write_state(self, state: Dict[str, Any]) -> None:
        _atomic_write_text(self._state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")

    def _scan_uncovered_sessions(self, since_ts: float) -> List[Tuple[Path, Dict[str, Any], float]]:
        """查找自 `since_ts` 之后更新的非 worker 会话，按最新修改倒序返回。"""
        if self.sessions_dir is None or not self.sessions_dir.exists():
            return []
        found: List[Tuple[Path, Dict[str, Any], float]] = []
        try:
            with os.scandir(self.sessions_dir) as it:
                for entry in it:
                    if not entry.is_dir():
                        continue
                    sdir = Path(entry.path)
                    meta_p = sdir / "session.json"
                    trans_p = sdir / "transcript.jsonl"
                    if not meta_p.exists() or not trans_p.exists():
                        continue
                    try:
                        st = trans_p.stat()
                    except OSError:
                        continue
                    if st.st_size == 0 or st.st_mtime <= since_ts:
                        continue
                    try:
                        meta = json.loads(meta_p.read_text(encoding="utf-8-sig"))
                    except (OSError, json.JSONDecodeError):
                        continue
                    if not isinstance(meta, dict) or meta.get("session_type") == "worker":
                        continue
                    found.append((sdir, meta, st.st_mtime))
        except OSError:
            return []
        found.sort(key=lambda x: x[2], reverse=True)
        return found

    def _governance_policy(self):
        from .memory_governance import get_governance_policy

        model_id = getattr(self.llm_client, "model", None) if self.llm_client is not None else None
        return get_governance_policy(model_id)

    def get_status(
        self,
        *,
        min_interval_hours: Optional[float] = None,
        min_new_sessions: Optional[int] = None,
    ) -> Dict[str, Any]:
        """返回 AutoDream 水位、新增会话数与是否达到自动运行门控（按模型治理档位与用户配置生效）。"""
        policy = self._governance_policy()
        cfg = load_dream_config()
        env_interval = os.getenv("LIURUYAN_DREAM_MIN_INTERVAL_HOURS")
        env_sessions = os.getenv("LIURUYAN_DREAM_MIN_SESSIONS")
        interval_h = (
            float(min_interval_hours)
            if min_interval_hours is not None
            else (
                float(env_interval)
                if env_interval
                else (
                    float(cfg["min_interval_hours"])
                    if cfg.get("min_interval_hours") != DEFAULT_MIN_INTERVAL_HOURS
                    else policy.dream_min_interval_hours
                )
            )
        )
        min_sess = (
            int(min_new_sessions)
            if min_new_sessions is not None
            else (
                int(env_sessions)
                if env_sessions
                else (
                    int(cfg["min_new_sessions"])
                    if cfg.get("min_new_sessions") != DEFAULT_MIN_NEW_SESSIONS
                    else policy.dream_min_sessions
                )
            )
        )
        state = self._read_state()
        last_ts = float(state.get("last_dream_at") or 0.0)
        elapsed_h = (time.time() - last_ts) / 3600.0 if last_ts > 0 else float("inf")
        uncovered = self._scan_uncovered_sessions(last_ts)
        interval_ok = elapsed_h >= interval_h
        sessions_ok = len(uncovered) >= min_sess
        return {
            "agent_id": self.agent_id,
            "governance_tier": policy.tier,
            "auto_enabled": bool(cfg.get("auto_enabled", False)),
            "dream_model": cfg.get("model") or None,
            "dream_provider": cfg.get("provider_id") or None,
            "last_dream_at": last_ts or None,
            "last_dream_id": state.get("last_dream_id"),
            "last_status": state.get("last_status", "never"),
            "runs_count": int(state.get("runs_count") or 0),
            "hours_since_last": round(elapsed_h, 2) if last_ts > 0 else None,
            "uncovered_sessions": len(uncovered),
            "gate": {
                "min_interval_hours": interval_h,
                "min_new_sessions": min_sess,
                "ready": bool(interval_ok and sessions_ok),
            },
        }

    def should_run(
        self,
        *,
        min_interval_hours: Optional[float] = None,
        min_new_sessions: Optional[int] = None,
    ) -> bool:
        return bool(
            self.get_status(
                min_interval_hours=min_interval_hours,
                min_new_sessions=min_new_sessions,
            )["gate"]["ready"]
        )

    # ── 快照与一键回滚 ────────────────────────────────────────────────

    def _collect_managed_files(self) -> List[Path]:
        """枚举本角色所有受 Dream 管理的轻量化文本/JSON 资产（排除大体积二进制/向量）。"""
        files: List[Path] = []
        seen: Set[Path] = set()

        def _add_if_file(p: Path) -> None:
            if not p.is_file():
                return
            resolved = p.resolve()
            if resolved not in seen:
                seen.add(resolved)
                files.append(p)

        for top_name in ("USER.md", "REFLECTIONS.md", "MEMORY.md"):
            _add_if_file(self.base_dir / top_name)
            _add_if_file(self.memory_dir / top_name)

        # v2 结构化行为准则与第一人称伙伴印象（纳入快照支持一键回滚）
        for json_name in ("reflections.json", "peers.json"):
            _add_if_file(self.memory_dir / json_name)
            _add_if_file(self.base_dir / json_name)

        ns = getattr(self.memory_manager, "namespace_manager", None)
        ns_dir = getattr(ns, "dir", None) or getattr(ns, "base_dir", None) if ns is not None else None
        if isinstance(ns_dir, Path) and ns_dir.exists():
            for fixed in ("REGISTRY.json", "GLOBAL.md"):
                _add_if_file(ns_dir / fixed)
            try:
                for sub in sorted(ns_dir.iterdir(), key=lambda x: x.name):
                    if not sub.is_dir() or sub.name.startswith("_"):
                        continue
                    _add_if_file(sub / "FACTS.md")
                    tdir = sub / "topics"
                    if tdir.is_dir():
                        for tp in sorted(tdir.glob("*.md"), key=lambda x: x.name):
                            _add_if_file(tp)
            except OSError:
                pass
        return files

    def _create_snapshot(self, dream_id: str) -> Dict[str, Any]:
        snap_dir = self._snapshots_root / dream_id
        snap_dir.mkdir(parents=True, exist_ok=True)
        root_anchor = self.base_dir.resolve()
        manifest_files: List[Dict[str, str]] = []

        for src in self._collect_managed_files():
            resolved = src.resolve()
            try:
                rel = resolved.relative_to(root_anchor).as_posix()
            except ValueError:
                rel = f"_ext/{src.name}"
            dst = snap_dir / "files" / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(resolved, dst)
            manifest_files.append({"rel": rel, "abs": str(resolved)})

        manifest = {
            "dream_id": dream_id,
            "agent_id": self.agent_id,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "files": manifest_files,
            "created_files": [],
        }
        _atomic_write_text(snap_dir / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
        self._prune_old_snapshots()
        return manifest

    def _finalize_snapshot_created_files(self, dream_id: str, pre_paths: Set[str]) -> None:
        snap_dir = self._snapshots_root / dream_id
        manifest_p = snap_dir / "manifest.json"
        if not manifest_p.exists():
            return
        try:
            manifest = json.loads(manifest_p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return
        post_paths = {str(p.resolve()) for p in self._collect_managed_files()}
        created = sorted(post_paths - pre_paths)
        manifest["created_files"] = created
        _atomic_write_text(manifest_p, json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")

    def _prune_old_snapshots(self) -> None:
        if not self._snapshots_root.exists():
            return
        dirs = [d for d in self._snapshots_root.iterdir() if d.is_dir()]
        if len(dirs) <= MAX_DREAM_SNAPSHOTS:
            return
        dirs.sort(key=lambda d: d.stat().st_mtime, reverse=True)
        for stale in dirs[MAX_DREAM_SNAPSHOTS:]:
            shutil.rmtree(stale, ignore_errors=True)

    def _append_history(self, record: Dict[str, Any]) -> None:
        lines: List[str] = []
        if self._history_path.exists():
            try:
                lines = [ln for ln in self._history_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
            except OSError:
                lines = []
        lines.append(json.dumps(record, ensure_ascii=False))
        if len(lines) > MAX_DREAM_HISTORY:
            lines = lines[-MAX_DREAM_HISTORY:]
        _atomic_write_text(self._history_path, "\n".join(lines) + "\n")

    def list_history(self, limit: int = 20) -> List[Dict[str, Any]]:
        """返回最近 N 条梦境整理简报（最新在前），标注是否仍有一键回滚快照。"""
        if not self._history_path.exists():
            return []
        items: List[Dict[str, Any]] = []
        try:
            for line in self._history_path.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if isinstance(rec, dict):
                    did = rec.get("dream_id")
                    rec["can_rollback"] = bool(
                        did and (self._snapshots_root / str(did) / "manifest.json").exists()
                    )
                    items.append(rec)
        except OSError:
            return []
        items.reverse()
        return items[: max(1, int(limit))]

    def rollback(self, dream_id: str) -> Dict[str, Any]:
        """将记忆文件一键原子回滚至指定 dream_id 执行前的快照状态。"""
        safe_id = re.sub(r"[^A-Za-z0-9_\-]", "", str(dream_id or ""))
        if not safe_id:
            return {"ok": False, "error": "invalid dream_id"}

        snap_dir = self._snapshots_root / safe_id
        manifest_p = snap_dir / "manifest.json"
        if not manifest_p.exists():
            return {"ok": False, "error": f"dream snapshot not found: {safe_id}"}

        with _get_dream_lock(self._lock_key):
            try:
                manifest = json.loads(manifest_p.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                return {"ok": False, "error": f"corrupted snapshot manifest: {exc}"}

            restored = 0
            for item in manifest.get("files") or []:
                rel = item.get("rel")
                abs_target = item.get("abs")
                if not rel or not abs_target:
                    continue
                backup_p = snap_dir / "files" / rel
                if not backup_p.exists():
                    continue
                target_p = Path(abs_target)
                _atomic_write_text(target_p, backup_p.read_text(encoding="utf-8"))
                restored += 1

            removed_created = 0
            for created_abs in manifest.get("created_files") or []:
                cp = Path(created_abs)
                if cp.is_file():
                    try:
                        cp.unlink()
                        removed_created += 1
                    except OSError:
                        pass

            self._invalidate_agent_cache()
            self._append_history({
                "dream_id": f"rollback_{uuid.uuid4().hex[:8]}",
                "kind": "rollback",
                "target_dream_id": safe_id,
                "ts": datetime.now().isoformat(timespec="seconds"),
                "restored_files": restored,
                "removed_files": removed_created,
                "summary": f"已回滚至 {safe_id} 整理前快照（恢复 {restored} 个文件，清理 {removed_created} 个新增文件）。",
            })
            return {
                "ok": True,
                "dream_id": safe_id,
                "restored_files": restored,
                "removed_files": removed_created,
            }

    def _invalidate_agent_cache(self) -> None:
        try:
            from .agent import invalidate_session_context_snapshot

            invalidate_session_context_snapshot(agent_id=self.agent_id)
        except Exception:
            pass

    # ── Stage 1: 盘点与健康体检 ───────────────────────────────────────

    def _audit(self, uncovered_sessions: List[Tuple[Path, Dict[str, Any], float]]) -> Dict[str, Any]:
        from .namespace_topics import build_topic_link_graph
        from .reflection_lessons import audit_lessons_at_path

        policy = self._governance_policy()
        topics_limit = policy.topics_soft_limit

        reflections = self.memory_manager.read_reflections() or ""
        ref_lines = reflections.splitlines()
        v2_ref_audit = audit_lessons_at_path(self.memory_dir / "reflections.json", reflections)
        if v2_ref_audit["managed_v2"]:
            # v2 结构化行为准则由 reflections.json 限量托管，严禁用旧版文本阈值误判臃肿
            bloated_reflections = False
        else:
            bloated_reflections = (
                len(ref_lines) > REFLECTIONS_DISTILL_MIN_LINES
                or len(reflections) > REFLECTIONS_DISTILL_MIN_CHARS
            )

        ns = getattr(self.memory_manager, "namespace_manager", None)
        ns_active = bool(ns is not None and ns.is_active())
        bloated_global = False
        projects_audit: List[Dict[str, Any]] = []

        if ns_active:
            global_text = ns.read_global() or ""
            bloated_global = len(global_text) > GLOBAL_COMPACT_MIN_CHARS

            for entry in ns.list_namespaces(include_archived=False):
                ns_id = entry["id"]
                ns_dir = ns._ns_dir(ns_id)
                card = ns.read_card(ns_id) or ""
                topics = ns.list_topics(ns_id)
                graph = build_topic_link_graph(ns_dir)

                # 检测重叠专题对（按 Jaccard 相似度）
                topic_texts = {t["name"]: ns.read_topic(ns_id, t["name"]) for t in topics}
                overlap_pairs: List[Dict[str, Any]] = []
                names = sorted(topic_texts.keys())
                for i in range(len(names)):
                    for j in range(i + 1, len(names)):
                        sim = _topic_jaccard(topic_texts[names[i]], topic_texts[names[j]])
                        if sim >= TOPIC_OVERLAP_JACCARD_THRESHOLD:
                            overlap_pairs.append({
                                "a": names[i],
                                "b": names[j],
                                "similarity": round(sim, 3),
                            })
                overlap_pairs.sort(key=lambda x: x["similarity"], reverse=True)

                # Phase 2 Active Drift Guard：若项目绑定了工作区，自动验真卡片与专题里的文件引用
                ws_path = entry.get("workspace_path")
                drifted_anchors: List[Dict[str, Any]] = []
                missing_anchors: List[Dict[str, Any]] = []
                if ws_path:
                    try:
                        from .memory_anchor_guard import verify_anchors

                        card_p = ns_dir / "FACTS.md"
                        c_mtime = card_p.stat().st_mtime if card_p.exists() else None
                        c_rep = verify_anchors(card, ws_path, doc_mtime=c_mtime)
                        drifted_anchors.extend({**x, "source": "FACTS"} for x in c_rep["drifted"])
                        missing_anchors.extend({**x, "source": "FACTS"} for x in c_rep["missing"])
                        for tname, ttext in topic_texts.items():
                            tp = ns_dir / "topics" / f"{tname}.md"
                            t_mtime = tp.stat().st_mtime if tp.exists() else None
                            t_rep = verify_anchors(ttext, ws_path, doc_mtime=t_mtime)
                            drifted_anchors.extend({**x, "source": tname} for x in t_rep["drifted"])
                            missing_anchors.extend({**x, "source": tname} for x in t_rep["missing"])
                    except Exception:
                        pass

                projects_audit.append({
                    "ns_id": ns_id,
                    "name": entry.get("name", ns_id),
                    "card_chars": len(card),
                    "bloated_card": len(card) > CARD_COMPACT_MIN_CHARS,
                    "topic_count": len(topics),
                    "excess_topics": len(topics) > topics_limit,
                    "overlap_pairs": overlap_pairs[:3],
                    "broken_links": graph.get("broken") or [],
                    "drifted_anchors": drifted_anchors[:10],
                    "missing_anchors": missing_anchors[:10],
                })

        return {
            "ns_active": ns_active,
            "uncovered_session_count": len(uncovered_sessions),
            "reflections_lines": len(ref_lines),
            "reflections_chars": len(reflections),
            "bloated_reflections": bloated_reflections,
            "reflections_v2_managed": v2_ref_audit["managed_v2"],
            "reflections_v2_count": v2_ref_audit["lesson_count"],
            "reflections_v2_needs_consolidate": v2_ref_audit["needs_consolidate"],
            "bloated_global": bloated_global,
            "projects": projects_audit,
        }

    # ── Stage 2: 跨会话遗漏洞察补采 ───────────────────────────────────

    def _build_sessions_digest(
        self, uncovered: List[Tuple[Path, Dict[str, Any], float]]
    ) -> str:
        from .transcript_embedding import build_indexable_messages

        selected = uncovered[:MAX_HARVEST_SESSIONS]
        if not selected:
            return ""
        per_sess_cap = max(600, MAX_HARVEST_DIGEST_CHARS // len(selected))
        blocks: List[str] = []
        total = 0

        for sdir, meta, _ in selected:
            msgs = build_indexable_messages(sdir / "transcript.jsonl")
            if not msgs:
                continue
            title = str(meta.get("title") or sdir.name)
            # 重点采样末尾 8 条人话消息（结论/定稿通常集中在会话尾段）
            tail = msgs[-8:]
            lines = [f"### 会话：{title} ({meta.get('id') or sdir.name})"]
            used = len(lines[0])
            for m in tail:
                role = "用户" if m["role"] == "user" else "助手"
                txt = scrub_text(re.sub(r"\s+", " ", m["text"]).strip())
                if len(txt) > 220:
                    txt = txt[:219] + "…"
                ln = f"- {role}：{txt}"
                if used + len(ln) > per_sess_cap:
                    break
                lines.append(ln)
                used += len(ln)
            blk = "\n".join(lines)
            if total + len(blk) > MAX_HARVEST_DIGEST_CHARS and blocks:
                break
            blocks.append(blk)
            total += len(blk)
        return "\n\n".join(blocks)

    def _harvest_missed_insights(
        self,
        uncovered: List[Tuple[Path, Dict[str, Any], float]],
    ) -> List[str]:
        """用单次紧凑 LLM 调用从近期未覆盖会话中补漏遗漏的跨会话决定/偏好。"""
        if self.llm_client is None or not uncovered:
            return []
        digest = self._build_sessions_digest(uncovered)
        if not digest.strip():
            return []

        ns = getattr(self.memory_manager, "namespace_manager", None)
        ns_active = bool(ns is not None and ns.is_active())
        existing_overview = ""
        if ns_active:
            proj_lines = [
                f"- {e['name']}：{e.get('summary') or '（无摘要）'}"
                for e in ns.list_namespaces(include_archived=False)
            ]
            existing_overview = (
                "【现有项目总览】\n"
                + ("\n".join(proj_lines) if proj_lines else "（暂无项目）")
                + "\n\n【现有全局记忆尾部】\n"
                + (ns.read_global() or "")[-800:]
            )

        prompt = f"""你是离线记忆整合器（AutoDream）。请审阅最近对话摘要，只挑出**确实被遗漏且跨会话长期成立**的重大决策、事实变更或用户偏好（最多 3 条）；若现有记忆已覆盖或全是琐碎闲聊，返回空列表。

{existing_overview}

【近期对话摘要】
{digest}

严格输出 JSON（不要解释）：
{{
  "items": [
    {{
      "scope": "project|relationship|user",
      "project_name": "scope=project 时填已有项目名，其余留空",
      "fact": "一句精炼、可验证的长期事实或决定"
    }}
  ]
}}"""

        try:
            resp = self.llm_client.chat_completion([{"role": "user", "content": prompt}])
            raw = _strip_code_fence(str(resp.get("content") or ""))
            m = re.search(r"\{[\s\S]*\}", raw)
            if not m:
                return []
            parsed = json.loads(m.group(0))
            parsed, _ = redact_dict(parsed)
        except Exception as exc:
            logger.warning("[AutoDream] harvest LLM failed (non-fatal): %s", exc)
            return []

        applied: List[str] = []
        items = parsed.get("items") if isinstance(parsed, dict) else None
        if not isinstance(items, list):
            return []

        for item in items[:3]:
            if not isinstance(item, dict):
                continue
            scope = str(item.get("scope") or "").strip().lower()
            fact = scrub_text(str(item.get("fact") or "").strip())
            if len(fact) < 6:
                continue

            if scope == "relationship" and ns_active:
                if fact[:20] not in (ns.read_global() or ""):
                    ns.append_global_entry(fact)
                    applied.append(f"global: {fact[:50]}")
            elif scope == "project" and ns_active:
                pname = str(item.get("project_name") or "").strip()
                matched = ns.resolve_id_or_alias(pname, include_archived=False) if pname else None
                if matched is not None:
                    nid = matched["id"]
                    ns.append_timeline(nid, {
                        "event": fact,
                        "decision": "AutoDream 跨会话补漏",
                        "cognition": "",
                        "tags": ["#dream"],
                        "temperature": "warm",
                    })
                    ns.append_card_line(nid, f"- [AutoDream补漏] {fact}")
                    applied.append(f"project({matched['name']}): {fact[:50]}")
            elif scope == "user":
                try:
                    from .user_profile_evolver import UserProfileEvolver

                    res = UserProfileEvolver(self.llm_client, self.memory_manager).evolve(
                        fact, reason="AutoDream 跨会话汇总", kind="dream"
                    )
                    if res.get("updated"):
                        applied.append(f"user: {fact[:50]}")
                except Exception as exc:
                    logger.debug("[AutoDream] user evolve skipped: %s", exc)
        return applied

    # ── Stage 3: 整合、去重、蒸馏与自愈 ───────────────────────────────

    def _distill_text_with_llm(self, title: str, current_text: str, max_target_chars: int, rules: str) -> Optional[str]:
        if self.llm_client is None:
            return None
        prompt = f"""你是离线记忆整理器（AutoDream）。请对以下【{title}】进行去重合并与提纯精炼，消除重复流水账与已被推翻的过时表述，输出整洁的新版本。

硬规则：
{rules}
- 严禁编造原文中不存在的新事实
- 目标长度控制在 {max_target_chars} 字符以内，但不得无故删除未过时的核心事实、红线或里程碑
- 只输出整理后的完整 Markdown 正文，不要解释

【当前原文】
{current_text}"""
        try:
            resp = self.llm_client.chat_completion([{"role": "user", "content": prompt}])
            out = scrub_text(_strip_code_fence(str(resp.get("content") or "")))
            # 防缩水护栏：LLM 不得把长文档异常截成空壳
            if len(out) < max(40, int(len(current_text) * 0.2)):
                logger.warning("[AutoDream] rejected suspicious shrink on %s (%d -> %d)", title, len(current_text), len(out))
                return None
            return out.rstrip() + "\n"
        except Exception as exc:
            logger.warning("[AutoDream] distill %s failed: %s", title, exc)
            return None

    def _merge_topic_pair_content(self, topic_a: str, text_a: str, topic_b: str, text_b: str) -> Optional[str]:
        if self.llm_client is None:
            return None
        prompt = f"""你是项目专题知识库整理器（AutoDream）。以下两个专题存在重叠，请将「{topic_a}」合并入「{topic_b}」，去重提纯并保留全部可验证细节、边界陷阱、路径指针与有效 `[[互链]]`。

【源专题：{topic_a}】
{text_a}

【目标专题：{topic_b}】
{text_b}

只输出合并后「{topic_b}」的完整 Markdown 正文，不要解释。"""
        try:
            resp = self.llm_client.chat_completion([{"role": "user", "content": prompt}])
            merged = scrub_text(_strip_code_fence(str(resp.get("content") or "")))
            if len(merged) < 20:
                return None
            return merged.rstrip() + "\n"
        except Exception as exc:
            logger.warning("[AutoDream] LLM merge topic pair failed, fallback deterministic: %s", exc)
            return None

    def _decay_private_kv(self) -> int:
        """安全衰减长时间未召回的私有 KV 记忆温度（不删条目，仅 warm/burning 降温）。"""
        try:
            from .tools.builtin.agent_memory_tool import (
                _decay_cold_records,
                _load_records,
                _resolve_kv_path,
                _save_records,
            )

            kv_path = _resolve_kv_path(self.agent_id, scope="private")
            if not kv_path.exists():
                return 0
            records = _load_records(kv_path)
            if not records:
                return 0
            changed = _decay_cold_records(records, decay_days=14)
            if changed > 0:
                _save_records(kv_path, records)
            return changed
        except Exception as exc:
            logger.debug("[AutoDream] kv decay skipped: %s", exc)
            return 0

    # ── 主入口 ────────────────────────────────────────────────────────

    def run(
        self,
        *,
        use_llm: bool = True,
        dry_run: bool = False,
        force: bool = False,
    ) -> Dict[str, Any]:
        """执行一轮 AutoDream 睡眠记忆整合。"""
        from .namespace_topics import repair_broken_wiki_links

        topics_limit = self._governance_policy().topics_soft_limit

        with _get_dream_lock(self._lock_key):
            state = self._read_state()
            last_ts = float(state.get("last_dream_at") or 0.0)
            uncovered = self._scan_uncovered_sessions(last_ts)

            if not force and not dry_run:
                status = self.get_status()
                if not status["gate"]["ready"]:
                    return {
                        "ok": True,
                        "skipped": True,
                        "reason": "gate_not_met",
                        "status": status,
                    }

            audit = self._audit(uncovered)
            has_hygiene_work = bool(
                audit["bloated_reflections"]
                or audit.get("reflections_v2_needs_consolidate")
                or audit["bloated_global"]
                or any(
                    p["bloated_card"] or p["excess_topics"] or p["overlap_pairs"] or p["broken_links"]
                    for p in audit["projects"]
                )
            )
            has_harvest_work = bool(use_llm and self.llm_client is not None and uncovered)

            if dry_run:
                return {
                    "ok": True,
                    "dry_run": True,
                    "agent_id": self.agent_id,
                    "would_change": has_hygiene_work or has_harvest_work,
                    "audit": audit,
                }

            dream_id = f"dream_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:6]}"
            snapshot_taken = False
            pre_paths: Set[str] = set()

            def _ensure_snapshot() -> None:
                nonlocal snapshot_taken, pre_paths
                if not snapshot_taken:
                    pre_paths = {str(p.resolve()) for p in self._collect_managed_files()}
                    self._create_snapshot(dream_id)
                    snapshot_taken = True

            actions_taken: List[str] = []
            broken_links_fixed = 0
            topics_merged = 0
            harvested: List[str] = []
            kv_decayed = 0

            # Stage 2: 跨会话遗漏洞察补采
            if has_harvest_work:
                _ensure_snapshot()
                harvested = self._harvest_missed_insights(uncovered)
                if harvested:
                    actions_taken.append(f"跨会话补漏 {len(harvested)} 条长期记忆")

            # Stage 3a: 项目命名空间断链修复 + 专题去重/超限归并 + 臃肿根卡精炼
            ns = getattr(self.memory_manager, "namespace_manager", None)
            if ns is not None and ns.is_active():
                for proj in audit["projects"]:
                    ns_id = proj["ns_id"]
                    ns_dir = ns._ns_dir(ns_id)

                    # 1) 合并高重叠专题（每个项目每轮最多合并 2 对，稳妥渐进）
                    merged_this_proj = 0
                    for pair in proj["overlap_pairs"]:
                        if merged_this_proj >= 2:
                            break
                        a, b = pair["a"], pair["b"]
                        ta = ns.read_topic(ns_id, a)
                        tb = ns.read_topic(ns_id, b)
                        if not ta or not tb:
                            continue
                        # 把较短的并入较长的
                        src, tgt = (a, b) if len(ta) <= len(tb) else (b, a)
                        src_txt, tgt_txt = (ta, tb) if src == a else (tb, ta)
                        _ensure_snapshot()
                        merged_body = (
                            self._merge_topic_pair_content(src, src_txt, tgt, tgt_txt)
                            if use_llm
                            else None
                        )
                        try:
                            ns.merge_topics(ns_id, src, tgt, merged_content=merged_body)
                            topics_merged += 1
                            merged_this_proj += 1
                            actions_taken.append(f"项目「{proj['name']}」合并重叠专题 {src} -> {tgt}")
                        except Exception as exc:
                            logger.warning("[AutoDream] merge_topics(%s->%s) failed: %s", src, tgt, exc)

                    # 2) 若专题数仍超出当前模型档位软上限，把最旧最小的两个专题归并
                    topics_now = ns.list_topics(ns_id)
                    if len(topics_now) > topics_limit and merged_this_proj < 2:
                        # list_topics 按 mtime 倒序，末尾是最久未更新
                        tail_two = topics_now[-2:]
                        src = tail_two[1]["name"]
                        tgt = tail_two[0]["name"]
                        _ensure_snapshot()
                        merged_body = (
                            self._merge_topic_pair_content(
                                src, ns.read_topic(ns_id, src), tgt, ns.read_topic(ns_id, tgt)
                            )
                            if use_llm
                            else None
                        )
                        try:
                            ns.merge_topics(ns_id, src, tgt, merged_content=merged_body)
                            topics_merged += 1
                            actions_taken.append(f"项目「{proj['name']}」收敛超限专题 {src} -> {tgt}")
                        except Exception as exc:
                            logger.warning("[AutoDream] excess topic merge failed: %s", exc)

                    # 3) 修复 FACTS.md 与 topics/*.md 中的失效 [[断链]]
                    valid_topics = {t["name"] for t in ns.list_topics(ns_id)}
                    card_raw = ns.read_card(ns_id)
                    fixed_card, n_card = repair_broken_wiki_links(card_raw, valid_topics)
                    if n_card > 0:
                        _ensure_snapshot()
                        ns.write_card(ns_id, fixed_card)
                        broken_links_fixed += n_card

                    for t in ns.list_topics(ns_id):
                        t_name = t["name"]
                        t_raw = ns.read_topic(ns_id, t_name)
                        fixed_t, n_t = repair_broken_wiki_links(t_raw, valid_topics)
                        if n_t > 0:
                            _ensure_snapshot()
                            ns.write_topic(ns_id, t_name, fixed_t)
                            broken_links_fixed += n_t

                    # 4) 臃肿项目根卡精炼
                    if proj["bloated_card"] and use_llm and self.llm_client is not None:
                        cur_card = ns.read_card(ns_id)
                        distilled_card = self._distill_text_with_llm(
                            f"项目「{proj['name']}」状态卡",
                            cur_card,
                            max_target_chars=3600,
                            rules="- 保留标题、`### 当前状态`、`### 关键事实`、`### 红线与禁忌`与有效 `[[专题名]]` 链接",
                        )
                        if distilled_card and distilled_card.strip() != cur_card.strip():
                            _ensure_snapshot()
                            ns.write_card(ns_id, distilled_card)
                            from .namespace_manager import extract_card_summary

                            ns.update_namespace(ns_id, summary=extract_card_summary(distilled_card, max_len=100))
                            actions_taken.append(f"精炼臃肿状态卡「{proj['name']}」({len(cur_card)}->{len(distilled_card)}字)")

                # Stage 3b: GLOBAL.md 精炼
                if audit["bloated_global"]:
                    cur_global = ns.read_global()
                    new_global = (
                        self._distill_text_with_llm(
                            "全局记忆 GLOBAL.md",
                            cur_global,
                            max_target_chars=2800,
                            rules="- 保留重要关系里程碑、日期标题与跨项目共识，合并重复条目",
                        )
                        if use_llm
                        else None
                    )
                    if new_global is None:
                        deduped, n_rem = _dedupe_markdown_sections_deterministic(cur_global)
                        if n_rem > 0:
                            new_global = deduped
                    if new_global and new_global.strip() != cur_global.strip():
                        _ensure_snapshot()
                        ns.write_global(new_global)
                        actions_taken.append(f"精炼 GLOBAL.md ({len(cur_global)}->{len(new_global)}字)")

            # Stage 3c: 行为准则整合
            # - v2 托管（reflections.json / <!-- reflection-lessons:v2 -->）：严禁跑旧版自由文本 LLM 蒸馏，
            #   仅按需对 reflections.json 做确定性清洗/去重/限容并重投影 REFLECTIONS.md；
            # - 旧版流水账 REFLECTIONS.md：保持原有 LLM / 确定性蒸馏路径向后兼容。
            if audit.get("reflections_v2_managed"):
                if audit.get("reflections_v2_needs_consolidate"):
                    lessons_path = self.memory_dir / "reflections.json"
                    if lessons_path.is_file():
                        from .reflection_lessons import consolidate_lessons_at_path

                        _ensure_snapshot()
                        res = consolidate_lessons_at_path(lessons_path, agent_id=self.agent_id)
                        cur_ref = self.memory_manager.read_reflections() or ""
                        new_md = res["markdown"]
                        md_changed = cur_ref.strip() != new_md.strip()
                        if md_changed:
                            self.memory_manager.write_reflections(new_md)
                        if res["changed_json"] or md_changed:
                            parts = []
                            if res["merged_count"] > 0:
                                parts.append(f"合并 {res['merged_count']} 条重复")
                            if res["evicted_count"] > 0:
                                parts.append(f"淘汰 {res['evicted_count']} 条超限")
                            if md_changed:
                                parts.append("同步 REFLECTIONS.md 投影")
                            detail = "、".join(parts) if parts else "清洗规范化"
                            actions_taken.append(f"结构化整理行为准则（{detail}）")
            elif audit["bloated_reflections"]:
                cur_ref = self.memory_manager.read_reflections()
                new_ref = (
                    self._distill_text_with_llm(
                        "行为洞察 REFLECTIONS.md",
                        cur_ref,
                        max_target_chars=3000,
                        rules="- 保留核心行为洞察原则，合并重复反思，输出不超过 30 行且保留 `## ` 标题结构",
                    )
                    if use_llm
                    else None
                )
                if new_ref is None:
                    deduped, n_rem = _dedupe_markdown_sections_deterministic(cur_ref)
                    if n_rem > 0:
                        new_ref = deduped
                if new_ref and new_ref.strip() != cur_ref.strip():
                    _ensure_snapshot()
                    self.memory_manager.write_reflections(new_ref)
                    actions_taken.append(f"蒸馏 REFLECTIONS.md ({len(cur_ref)}->{len(new_ref)}字)")

            # Stage 3d: 私有 KV 温度衰减
            kv_decayed = self._decay_private_kv()
            if kv_decayed > 0:
                actions_taken.append(f"衰减 {kv_decayed} 条冷 KV 记忆温度")

            if broken_links_fixed > 0:
                actions_taken.append(f"修复 {broken_links_fixed} 处失效 [[Wiki 断链]]")

            # Stage 4: 完善快照清单 + 失效前缀缓存 + 落盘水位与梦境简报
            if snapshot_taken:
                self._finalize_snapshot_created_files(dream_id, pre_paths)
                self._invalidate_agent_cache()

            now = time.time()
            new_state = {
                "last_dream_at": now,
                "last_dream_id": dream_id,
                "last_status": "changed" if actions_taken else "clean",
                "runs_count": int(state.get("runs_count") or 0) + 1,
            }
            self._write_state(new_state)

            summary_text = (
                "；".join(actions_taken)
                if actions_taken
                else f"巡检完成（扫描 {len(uncovered)} 个新会话），记忆结构健康无需改写。"
            )
            report = {
                "ok": True,
                "skipped": False,
                "dream_id": dream_id,
                "kind": "dream",
                "agent_id": self.agent_id,
                "ts": datetime.now().isoformat(timespec="seconds"),
                "sessions_scanned": len(uncovered),
                "harvested": harvested,
                "topics_merged": topics_merged,
                "broken_links_fixed": broken_links_fixed,
                "kv_decayed": kv_decayed,
                "actions": actions_taken,
                "can_rollback": snapshot_taken,
                "summary": summary_text,
            }
            self._append_history(report)
            logger.info("[AutoDream:%s] %s", self.agent_id, summary_text)
            return report


# ============================================================================
# 后台空闲巡检循环（挂载于 main.py lifespan，保守默认门控零打扰）
# ============================================================================

_AUTODREAM_TASK: Optional[asyncio.Task] = None


def _is_autodream_enabled() -> bool:
    return bool(load_dream_config().get("auto_enabled", False))


def _run_idle_dream_pass_sync() -> int:
    """扫描所有已注册角色，仅在用户开启自动做梦且满足双门控（间隔+新会话数）时执行静默整合。"""
    cfg = load_dream_config()
    if not cfg.get("auto_enabled", False):
        return 0

    from .agent_config import get_agent_manager
    from .memory_manager import get_memory_manager

    ran = 0
    for info in get_agent_manager().list_agents():
        aid = info.get("id") if isinstance(info, dict) else None
        if not aid:
            continue
        try:
            mm = get_memory_manager(agent_id=aid)
            probe = MemoryDreamEngine(mm, agent_id=aid)
            if not probe.should_run():
                continue
            llm_client, _ = resolve_dream_llm_client(aid, cfg)
            engine = MemoryDreamEngine(mm, llm_client=llm_client, agent_id=aid)
            res = engine.run(use_llm=llm_client is not None, dry_run=False, force=False)
            if not res.get("skipped"):
                ran += 1
        except Exception as exc:
            logger.warning("[AutoDream:%s] idle pass failed (non-fatal): %s", aid, exc)
    return ran


async def _autodream_background_loop(startup_delay: float, poll_interval: float) -> None:
    try:
        await asyncio.sleep(max(1.0, startup_delay))
        while True:
            try:
                if _is_autodream_enabled():
                    await asyncio.to_thread(_run_idle_dream_pass_sync)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("[AutoDream] background loop error: %s", exc)
            await asyncio.sleep(max(60.0, poll_interval))
    except asyncio.CancelledError:
        return


def start_autodream_loop() -> Optional[asyncio.Task]:
    """在 FastAPI lifespan 启动轻量 AutoDream 后台巡检任务（未开启时仅休眠零开销，随时热生效）。"""
    global _AUTODREAM_TASK
    if _AUTODREAM_TASK is not None and not _AUTODREAM_TASK.done():
        return _AUTODREAM_TASK
    startup_delay = float(os.getenv("LIURUYAN_AUTODREAM_STARTUP_DELAY_SEC", "900"))
    poll_interval = float(os.getenv("LIURUYAN_AUTODREAM_POLL_SEC", "3600"))
    _AUTODREAM_TASK = asyncio.create_task(
        _autodream_background_loop(startup_delay, poll_interval),
        name="liuruyan-autodream",
    )
    return _AUTODREAM_TASK


async def stop_autodream_loop() -> None:
    global _AUTODREAM_TASK
    if _AUTODREAM_TASK is not None:
        if not _AUTODREAM_TASK.done():
            _AUTODREAM_TASK.cancel()
            await asyncio.gather(_AUTODREAM_TASK, return_exceptions=True)
        _AUTODREAM_TASK = None
