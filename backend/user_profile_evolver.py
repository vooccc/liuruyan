"""用户画像增量提纯与演进引擎（USER.md）。

职责（低耦合纯模块）：
1. 将跨会话稳定成立的用户习惯、偏好、决策风格、审美或称呼认知，
   增量、去重、不毁格式地合并进 ``USER.md``。
2. 严守边界：过滤单项目具体事务细节与一次性琐事；保留已有结构与手写设定；
   遇到矛盾认知时推翻旧条目而非堆砌流水账；已有等价描述时返回 NO_CHANGE 跳过。
3. 变更留痕与安全护栏：防意外大幅缩水误删，每次自动修改前将上一版本快照
   记录到同目录 ``USER_HISTORY.jsonl``，支持随时查看与一键回滚。
"""
from __future__ import annotations

from datetime import datetime
import json
import logging
from pathlib import Path
import re
import threading
from typing import Any, Dict, List, Optional
import uuid

logger = logging.getLogger(__name__)

USER_PROFILE_MAX_CHARS = 5000
USER_HISTORY_MAX_ENTRIES = 30

_PROFILE_LOCKS: Dict[str, threading.RLock] = {}
_PROFILE_LOCKS_GUARD = threading.Lock()


def _get_lock(key: str) -> threading.RLock:
    with _PROFILE_LOCKS_GUARD:
        lock = _PROFILE_LOCKS.get(key)
        if lock is None:
            lock = threading.RLock()
            _PROFILE_LOCKS[key] = lock
        return lock


def _atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    tmp.write_text(content, encoding="utf-8")
    tmp.replace(path)


_PLACEHOLDER_LINE_RE = re.compile(r"^\s*\*?[（(]暂无[^）)]*[）)]\*?\s*$")


def _normalize_bullet_key(text: str) -> str:
    cleaned = re.sub(r"^\s*[-*•]\s*", "", text or "")
    cleaned = re.sub(r"[\s，,。\.：:；;、！？!\?「」『』（）()\[\]`'\"_-]+", "", cleaned).lower()
    return cleaned


def extract_profile_sections(doc: str) -> List[str]:
    """提取 USER.md 中的所有二级章节标题名（不含 `## ` 前缀）。"""
    sections: List[str] = []
    for ln in (doc or "").splitlines():
        if ln.startswith("## "):
            title = ln[3:].strip()
            if title:
                sections.append(title)
    return sections


def _append_bullet_to_section(doc: str, raw_entry: str, section: str = "") -> tuple[str, bool]:
    """零 LLM 确定性追加单条认知到指定或默认章节，自动去重并替换占位符。"""
    entry_lines = [ln.strip() for ln in (raw_entry or "").splitlines() if ln.strip()]
    if not entry_lines:
        return doc, False
    # 单行化追加条目，保持 USER.md 列表紧凑
    body = " ".join(re.sub(r"^\s*[-*•]\s*", "", ln) for ln in entry_lines).strip()
    bullet_key = _normalize_bullet_key(body)
    if not bullet_key:
        return doc, False

    # 去重：若已有等价条目则跳过
    for existing_ln in doc.splitlines():
        ex_key = _normalize_bullet_key(existing_ln)
        if ex_key and (ex_key == bullet_key or bullet_key in ex_key):
            return doc, False

    formatted_line = f"- {body}"
    lines = doc.splitlines()

    # 定位目标章节：优先精确/包含匹配 section，其次默认「我观察到的」
    desired = (section or "").strip().lower()
    heading_indices = [(idx, ln[3:].strip()) for idx, ln in enumerate(lines) if ln.startswith("## ")]

    target_heading_idx: Optional[int] = None
    if desired:
        for idx, title in heading_indices:
            if desired == title.lower() or desired in title.lower() or title.lower() in desired:
                target_heading_idx = idx
                break
    if target_heading_idx is None:
        for idx, title in heading_indices:
            if "我观察到的" in title or "观察" in title:
                target_heading_idx = idx
                break

    if target_heading_idx is None:
        # 文档里没有匹配章节 → 在文末分隔线（---）之前或末尾新建章节
        sec_title = (section or "").strip() or "我观察到的"
        footer_idx: Optional[int] = None
        for idx in range(len(lines) - 1, -1, -1):
            if lines[idx].strip() == "---" and idx > 4:
                footer_idx = idx
                break
        block = ["", f"## {sec_title}", "", formatted_line]
        if footer_idx is not None:
            lines = lines[:footer_idx] + block + [""] + lines[footer_idx:]
        else:
            lines = lines + block
        return "\n".join(lines).rstrip() + "\n", True

    # 找到该章节的结束边界（下一个 `## ` 或文末 `---`）
    sec_end = len(lines)
    for idx in range(target_heading_idx + 1, len(lines)):
        s = lines[idx].strip()
        if lines[idx].startswith("## ") or (s == "---" and idx > target_heading_idx + 1):
            sec_end = idx
            break

    # 若章节内有 `*（暂无观察）*` / `*（暂无）*` 占位符，直接原地替换
    for idx in range(target_heading_idx + 1, sec_end):
        if _PLACEHOLDER_LINE_RE.match(lines[idx]):
            lines[idx] = formatted_line
            return "\n".join(lines).rstrip() + "\n", True

    # 否则插在该章节最后一行非空内容之后
    insert_at = sec_end
    while insert_at > target_heading_idx + 1 and not lines[insert_at - 1].strip():
        insert_at -= 1
    lines.insert(insert_at, formatted_line)
    return "\n".join(lines).rstrip() + "\n", True


class UserProfileEvolver:
    """USER.md 增量提纯、历史快照与回滚引擎。"""

    def __init__(self, llm_client: Any, memory_manager: Any):
        self.llm_client = llm_client
        self.memory_manager = memory_manager

    def _history_path(self) -> Optional[Path]:
        provider = getattr(self.memory_manager, "provider", None)
        user_file = getattr(provider, "user_file", None)
        if user_file is not None:
            return Path(user_file).parent / "USER_HISTORY.jsonl"
        return None

    def _lock_key(self) -> str:
        hp = self._history_path()
        if hp is not None:
            return str(hp.resolve())
        return f"mm:{id(self.memory_manager)}"

    def _read_profile(self) -> str:
        try:
            return self.memory_manager.read_user_profile() or ""
        except Exception:
            return ""

    def _write_profile(self, content: str) -> None:
        self.memory_manager.write_user_profile(content)

    def _default_template(self) -> str:
        try:
            from .agent_config import DEFAULT_USER_MD
            return DEFAULT_USER_MD
        except Exception:
            return (
                "# USER.md — 关于你的用户\n\n"
                "## 基本认知\n\n*（暂无）*\n\n"
                "## 我观察到的\n\n*（暂无观察）*\n"
            )

    def list_history(self, limit: int = 20) -> List[Dict[str, Any]]:
        """按时间倒序列出最近的 USER.md 演进记录（不含冗长 prev_content 原文，仅返回摘要元数据）。"""
        hp = self._history_path()
        if hp is None or not hp.exists():
            return []
        with _get_lock(self._lock_key()):
            records: List[Dict[str, Any]] = []
            try:
                for line in hp.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    records.append({
                        "id": rec.get("id", ""),
                        "ts": rec.get("ts", ""),
                        "insight": rec.get("insight", ""),
                        "reason": rec.get("reason", ""),
                        "session_id": rec.get("session_id", ""),
                        "kind": rec.get("kind", "auto"),
                        "prev_chars": len(rec.get("prev_content") or ""),
                        "new_chars": rec.get("new_chars", 0),
                    })
            except OSError:
                return []
            records.reverse()
            return records[:limit] if limit > 0 else records

    def _append_history(
        self,
        *,
        insight: str,
        reason: str,
        session_id: str,
        prev_content: str,
        new_chars: int,
        kind: str = "auto",
    ) -> Optional[str]:
        hp = self._history_path()
        if hp is None:
            return None
        entry_id = uuid.uuid4().hex[:10]
        record = {
            "id": entry_id,
            "ts": datetime.now().isoformat(timespec="seconds"),
            "insight": insight.strip(),
            "reason": reason.strip(),
            "session_id": session_id.strip(),
            "kind": kind,
            "prev_content": prev_content,
            "new_chars": new_chars,
        }
        lines: List[str] = []
        if hp.exists():
            try:
                lines = [ln for ln in hp.read_text(encoding="utf-8").splitlines() if ln.strip()]
            except OSError:
                lines = []
        lines.append(json.dumps(record, ensure_ascii=False))
        if len(lines) > USER_HISTORY_MAX_ENTRIES:
            lines = lines[-USER_HISTORY_MAX_ENTRIES:]
        _atomic_write_text(hp, "\n".join(lines) + "\n")
        return entry_id

    def rollback(self, entry_id: str) -> Optional[str]:
        """将 USER.md 回滚到指定历史条目修改前的版本，并留一条回滚记录。"""
        hp = self._history_path()
        if hp is None or not hp.exists():
            return None
        with _get_lock(self._lock_key()):
            target: Optional[Dict[str, Any]] = None
            try:
                for line in hp.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if rec.get("id") == entry_id:
                        target = rec
                        break
            except OSError:
                return None
            if target is None or "prev_content" not in target:
                return None

            current = self._read_profile()
            restored = str(target["prev_content"])
            self._append_history(
                insight=f"回滚至 {str(target.get('ts', ''))[:16]} 修改前版本",
                reason=f"撤销条目 {entry_id}",
                session_id="",
                prev_content=current,
                new_chars=len(restored),
                kind="rollback",
            )
            self._write_profile(restored)
            return restored

    def evolve(
        self,
        insight: str,
        *,
        session_id: str = "",
        reason: str = "",
        kind: str = "auto",
    ) -> Dict[str, Any]:
        """将一条跨会话用户认知/习惯增量合并进 USER.md。

        Returns:
            {"updated": bool, "history_id": str | None, "skipped_reason": str}
        """
        clean_insight = (insight or "").strip()
        if len(clean_insight) < 4:
            return {"updated": False, "history_id": None, "skipped_reason": "empty_insight"}
        if self.llm_client is None:
            return {"updated": False, "history_id": None, "skipped_reason": "no_llm_client"}

        from .memory_secret_guard import scrub_text

        clean_insight = scrub_text(clean_insight)
        reason = scrub_text(reason)

        with _get_lock(self._lock_key()):
            existing = self._read_profile()
            base_doc = existing if existing.strip() else self._default_template()

            prompt = f"""你是用户画像（USER.md）维护器。请判断【新观察】是否需要增量融入【现有 USER.md】，并在需要时输出更新后的完整 USER.md。

严格准入与合并规则：
1. **只沉淀跨会话长期成立的认知**：称呼、表达偏好、交互习惯、决策原则、审美本能、通用禁忌。
2. **禁止写入**：单个项目的具体业务细节/文件路径/金额/报错，一次性临时指令，或对用户的负面评判。若【新观察】不适合进用户画像，只输出 `NO_CHANGE`。
3. **去重与推翻重构**：
   - 若现有 USER.md 已经完整表达了相同意思，只输出 `NO_CHANGE`；
   - 若与现有某条认知冲突或更深入，**原地更新/提纯该条目**，不要堆砌重复流水账；
   - 优先融入现有对应章节（如 `## 交互与工作哲学`、`## 处事与决策格局`、`## 产品与审美本能`、`## 我观察到的`、`## 基本认知`），并替换 `*（暂无观察）*` 等占位符；
   - 保留原有的 frontmatter（如有 `---` 块）、标题结构、语气风格和末尾约定，绝不删改无关条目；
   - 总字数控制在 {USER_PROFILE_MAX_CHARS} 字符以内，措辞精炼准确。

【现有 USER.md】
{base_doc}

【新观察】
{clean_insight}
{f"（背景：{reason.strip()}）" if reason.strip() else ""}

若无需修改，只输出四个词：NO_CHANGE
否则只输出更新后的完整 USER.md Markdown 正文，不要解释。"""

            try:
                from .llm_client import use_usage_context
                _aid = getattr(self.memory_manager, "agent_id", None) if self.memory_manager is not None else None
                with use_usage_context(agent_id=_aid):
                    response = self.llm_client.chat_completion([
                        {"role": "user", "content": prompt}
                    ])
                merged = str(response.get("content", "") or "").strip()
            except Exception as e:
                logger.warning("[UserProfileEvolver] LLM merge failed: %s", e)
                return {"updated": False, "history_id": None, "skipped_reason": f"llm_error:{e}"}

            if merged.startswith("```"):
                merged = re.sub(r"^```[a-zA-Z]*\n|\n```$", "", merged).strip()

            if not merged or merged.upper() == "NO_CHANGE":
                return {"updated": False, "history_id": None, "skipped_reason": "no_change"}

            if merged.strip() == base_doc.strip():
                return {"updated": False, "history_id": None, "skipped_reason": "identical"}

            # 防护栏：禁止 LLM 意外截断或清空用户原有画像
            if len(base_doc.strip()) > 80 and len(merged) < len(base_doc.strip()) * 0.55:
                logger.warning(
                    "[UserProfileEvolver] rejected suspicious shrink (%d -> %d)",
                    len(base_doc),
                    len(merged),
                )
                return {"updated": False, "history_id": None, "skipped_reason": "sanity_guard_shrank"}

            if len(merged) > USER_PROFILE_MAX_CHARS:
                logger.warning(
                    "[UserProfileEvolver] rejected oversized profile (%d > %d)",
                    len(merged),
                    USER_PROFILE_MAX_CHARS,
                )
                return {"updated": False, "history_id": None, "skipped_reason": "exceeds_max_chars"}

            final_text = scrub_text(merged).rstrip() + "\n"
            history_id = self._append_history(
                insight=clean_insight,
                reason=reason,
                session_id=session_id,
                prev_content=existing,
                new_chars=len(final_text),
                kind=kind,
            )
            self._write_profile(final_text)
            logger.info("[UserProfileEvolver] updated USER.md (history=%s, chars=%d)", history_id, len(final_text))
            return {"updated": True, "history_id": history_id, "skipped_reason": ""}

    def apply_direct_update(
        self,
        content: str,
        *,
        mode: str = "append",
        section: str = "",
        reason: str = "",
        session_id: str = "",
        kind: str = "agent",
    ) -> Dict[str, Any]:
        """强模型自驱直写 USER.md（零额外 LLM 调用，保留全套防缩水/脱敏/历史回滚护栏）。

        - mode='append'：将精炼单条认知追加到对应章节（默认 `## 我观察到的`），自动去重并替换占位符；
        - mode='replace'：在先读 USER.md 的前提下，原地合并/更新并提交完整正文（带防缩水护栏）。
        """
        from .memory_secret_guard import scrub_text

        clean_content = scrub_text((content or "").strip())
        clean_reason = scrub_text((reason or "").strip())
        eff_mode = "replace" if (mode or "").strip().lower() == "replace" else "append"

        if len(clean_content) < 4:
            return {"updated": False, "history_id": None, "skipped_reason": "empty_content"}

        with _get_lock(self._lock_key()):
            existing = self._read_profile()
            base_doc = existing if existing.strip() else self._default_template()

            if eff_mode == "append":
                merged, changed = _append_bullet_to_section(base_doc, clean_content, section=section)
                if not changed:
                    return {"updated": False, "history_id": None, "skipped_reason": "duplicate"}
                insight_summary = clean_content[:140]
            else:
                merged = clean_content
                if merged.startswith("```"):
                    merged = re.sub(r"^```[a-zA-Z]*\n|\n```$", "", merged).strip()
                if merged.strip() == base_doc.strip():
                    return {"updated": False, "history_id": None, "skipped_reason": "identical"}
                # 防缩水护栏：禁止意外清空或腰斩现有用户画像
                if len(base_doc.strip()) > 80 and len(merged) < len(base_doc.strip()) * 0.55:
                    logger.warning(
                        "[UserProfileEvolver] direct replace rejected suspicious shrink (%d -> %d)",
                        len(base_doc),
                        len(merged),
                    )
                    return {"updated": False, "history_id": None, "skipped_reason": "sanity_guard_shrank"}
                insight_summary = clean_reason or "主模型合并更新用户画像"

            if len(merged) > USER_PROFILE_MAX_CHARS:
                logger.warning(
                    "[UserProfileEvolver] direct update rejected oversized profile (%d > %d)",
                    len(merged),
                    USER_PROFILE_MAX_CHARS,
                )
                return {"updated": False, "history_id": None, "skipped_reason": "exceeds_max_chars"}

            final_text = scrub_text(merged).rstrip() + "\n"
            history_id = self._append_history(
                insight=insight_summary,
                reason=clean_reason or f"memory_hub({eff_mode})",
                session_id=session_id,
                prev_content=existing,
                new_chars=len(final_text),
                kind=kind,
            )
            self._write_profile(final_text)
            logger.info(
                "[UserProfileEvolver] direct-updated USER.md (mode=%s, history=%s, chars=%d)",
                eff_mode,
                history_id,
                len(final_text),
            )
            return {
                "updated": True,
                "mode": eff_mode,
                "history_id": history_id,
                "chars": len(final_text),
                "skipped_reason": "",
            }
