"""Disk persistence for autonomous collaboration runs.

Layout under `<root_dir>/<run_id>/`:
  - `events.jsonl`: append-only canonical event log (single source of truth)
  - `state.json`:   atomic checkpoint snapshot for instant hydration
  - `artifacts/`:   safe versioned shared artifacts (strictly jailed)
"""

from __future__ import annotations

import json
import mimetypes
import os
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from .models import ArtifactMeta, CollabEvent

# Allow alphanumeric, CJK, dot, dash, underscore; forbid path separators / hidden files.
_SAFE_ARTIFACT_NAME_RE = re.compile(r"^[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9._\-\u4e00-\u9fff]{0,79}$")
_SAFE_RUN_ID_RE = re.compile(r"^[A-Za-z0-9_\-]{3,64}$")
MAX_ARTIFACT_BYTES = 512 * 1024  # 512 KiB soft ceiling per shared text artifact


class ArtifactError(ValueError):
    """Raised on invalid artifact names, CAS version mismatch, or ownership errors."""


def validate_artifact_name(name: str) -> str:
    cleaned = str(name or "").strip()
    if (
        not cleaned
        or ".." in cleaned
        or "/" in cleaned
        or "\\" in cleaned
        or not _SAFE_ARTIFACT_NAME_RE.match(cleaned)
    ):
        raise ArtifactError(
            f"Invalid artifact name {name!r}. Use a simple filename like 'pricing.md' or '调研报告.md'."
        )
    return cleaned


def validate_run_id(run_id: str) -> str:
    cleaned = str(run_id or "").strip()
    if not cleaned or not _SAFE_RUN_ID_RE.match(cleaned):
        raise ValueError(f"Invalid run_id: {run_id!r}")
    return cleaned


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


class CollabRunStore:
    """File-backed store for one autonomous collaboration run."""

    def __init__(self, root_dir: Path, run_id: str) -> None:
        self.root_dir = Path(root_dir)
        self.run_id = validate_run_id(run_id)
        self.run_dir = self.root_dir / self.run_id
        self.events_path = self.run_dir / "events.jsonl"
        self.state_path = self.run_dir / "state.json"
        self.artifacts_dir = self.run_dir / "artifacts"
        self.artifacts_history_dir = self.artifacts_dir / ".history"
        self.traces_dir = self.run_dir / "traces"

    def ensure_dirs(self) -> None:
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self.artifacts_dir.mkdir(parents=True, exist_ok=True)
        self.traces_dir.mkdir(parents=True, exist_ok=True)

    def _ensure_history_dir(self) -> None:
        try:
            self.artifacts_dir.mkdir(parents=True, exist_ok=True)
            self.artifacts_history_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise ArtifactError(
                f"Artifact history directory is not writable: {exc}"
            ) from exc

    # ─── Events (append-only JSONL) ───

    def append_event(self, event: CollabEvent) -> None:
        self.ensure_dirs()
        line = json.dumps(event.to_dict(), ensure_ascii=False) + "\n"
        with open(self.events_path, "a", encoding="utf-8") as f:
            f.write(line)
            f.flush()

    def read_events(
        self,
        *,
        since_seq: int = 0,
        limit: Optional[int] = None,
    ) -> List[CollabEvent]:
        if not self.events_path.is_file():
            return []
        events: List[CollabEvent] = []
        with open(self.events_path, "r", encoding="utf-8", errors="replace") as f:
            for raw_line in f:
                raw_line = raw_line.strip()
                if not raw_line:
                    continue
                try:
                    parsed = json.loads(raw_line)
                except json.JSONDecodeError:
                    continue
                ev = CollabEvent.from_dict(parsed)
                if ev.seq > since_seq:
                    events.append(ev)
                    if limit is not None and len(events) >= limit:
                        break
        return events

    # ─── State snapshot (atomic JSON) ───

    def save_state(self, state: Dict[str, Any]) -> None:
        self.ensure_dirs()
        encoded = json.dumps(state, ensure_ascii=False, indent=2).encode("utf-8")
        _atomic_write_bytes(self.state_path, encoded)

    def load_state(self) -> Optional[Dict[str, Any]]:
        if not self.state_path.is_file():
            return None
        try:
            return json.loads(self.state_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None

    # ─── Artifacts (jailed, versioned) ───

    def resolve_artifact_path(self, name: str) -> Path:
        safe = validate_artifact_name(name)
        self.ensure_dirs()
        candidate = (self.artifacts_dir / safe).resolve()
        jail = self.artifacts_dir.resolve()
        if candidate.parent != jail:
            raise ArtifactError(f"Artifact path escapes sandbox: {name!r}")
        if candidate.is_symlink():
            raise ArtifactError(f"Symlink artifacts are forbidden: {name!r}")
        return candidate

    def write_artifact(
        self,
        name: str,
        content: str,
        *,
        author_id: str,
        summary: str = "",
        existing: Optional[ArtifactMeta] = None,
        expected_version: Optional[int] = None,
        allow_overwrite_by_non_owner: bool = False,
    ) -> ArtifactMeta:
        safe = validate_artifact_name(name)
        data = content.encode("utf-8")
        if len(data) > MAX_ARTIFACT_BYTES:
            raise ArtifactError(
                f"Artifact {safe!r} exceeds {MAX_ARTIFACT_BYTES // 1024} KiB limit."
            )

        if existing is not None:
            if (
                not allow_overwrite_by_non_owner
                and existing.owner_id
                and existing.owner_id != author_id
            ):
                raise ArtifactError(
                    f"Artifact {safe!r} is owned by {existing.owner_id!r}. "
                    "Write your own artifact or message the owner to update it."
                )
            if expected_version is not None and existing.version != expected_version:
                raise ArtifactError(
                    f"CAS version conflict on {safe!r}: expected v{expected_version}, "
                    f"current is v{existing.version}. Read latest before updating."
                )
            next_version = existing.version + 1
            owner_id = existing.owner_id or author_id
        else:
            if expected_version is not None and expected_version != 0:
                raise ArtifactError(
                    f"CAS version conflict on new artifact {safe!r}: expected v{expected_version}."
                )
            next_version = 1
            owner_id = author_id

        try:
            path = self.resolve_artifact_path(safe)
        except OSError as exc:
            raise ArtifactError(
                f"Failed to prepare artifact path for {safe!r}: {exc}"
            ) from exc
        try:
            # 1) Preserve previous live version before overwriting the sole live file
            if existing is not None and path.is_file():
                prev_snap = self._artifact_version_path(safe, existing.version)
                if not prev_snap.is_file():
                    _atomic_write_bytes(prev_snap, path.read_bytes())

            # 2) Write immutable snapshot for next_version BEFORE swapping live pointer
            next_snap = self._artifact_version_path(safe, next_version)
            if next_snap.is_file():
                if next_snap.read_bytes() != data:
                    raise ArtifactError(
                        f"Immutable history conflict on {safe!r} v{next_version}: "
                        "existing version snapshot has different content."
                    )
            else:
                _atomic_write_bytes(next_snap, data)
        except ArtifactError:
            raise
        except OSError as exc:
            raise ArtifactError(
                f"Failed to persist artifact history snapshot for {safe!r} v{next_version}: {exc}"
            ) from exc

        # 3) Only after history snapshots are safely committed, atomically update live file
        try:
            _atomic_write_bytes(path, data)
        except OSError as exc:
            raise ArtifactError(
                f"Failed to write artifact {safe!r} v{next_version}: {exc}"
            ) from exc

        guessed_type, _ = mimetypes.guess_type(safe)
        content_type = guessed_type or (
            "text/markdown" if safe.endswith(".md") else "text/plain"
        )
        clean_summary = (summary or "").strip()
        if not clean_summary:
            first_line = next(
                (ln.strip("# ").strip() for ln in content.splitlines() if ln.strip()),
                "",
            )
            clean_summary = first_line[:120]

        return ArtifactMeta(
            name=safe,
            owner_id=owner_id,
            version=next_version,
            summary=clean_summary,
            size_bytes=len(data),
            content_type=content_type,
            updated_at=time.time(),
            updated_by=author_id,
        )

    def _artifact_version_path(self, safe_name: str, version: int) -> Path:
        self._ensure_history_dir()
        ver = max(1, int(version))
        candidate = (self.artifacts_history_dir / f"{safe_name}.v{ver}").resolve()
        jail = self.artifacts_history_dir.resolve()
        if candidate.parent != jail:
            raise ArtifactError(f"Artifact version path escapes sandbox: {safe_name!r} v{ver}")
        return candidate

    def list_artifact_versions(self, name: str) -> List[int]:
        safe = validate_artifact_name(name)
        if not self.artifacts_history_dir.is_dir():
            return []
        prefix = f"{safe}.v"
        versions: List[int] = []
        for child in self.artifacts_history_dir.iterdir():
            if not child.is_file() or not child.name.startswith(prefix):
                continue
            raw_ver = child.name[len(prefix):]
            if raw_ver.isdigit():
                versions.append(int(raw_ver))
        versions.sort()
        return versions

    def read_artifact_version(self, name: str, version: int) -> Tuple[str, Path]:
        safe = validate_artifact_name(name)
        snap = self._artifact_version_path(safe, version)
        if not snap.is_file():
            raise ArtifactError(f"Artifact version not found: {name!r} v{version}")
        return snap.read_text(encoding="utf-8", errors="replace"), snap

    def read_artifact(self, name: str) -> Tuple[str, Path]:
        path = self.resolve_artifact_path(name)
        if not path.is_file():
            raise ArtifactError(f"Artifact not found: {name!r}")
        return path.read_text(encoding="utf-8", errors="replace"), path

    def read_artifact_bytes(self, name: str) -> Tuple[bytes, str]:
        path = self.resolve_artifact_path(name)
        if not path.is_file():
            raise ArtifactError(f"Artifact not found: {name!r}")
        guessed_type, _ = mimetypes.guess_type(path.name)
        ctype = guessed_type or (
            "text/markdown; charset=utf-8"
            if path.name.endswith(".md")
            else "text/plain; charset=utf-8"
        )
        return path.read_bytes(), ctype

    # ─── Member execution traces (lightweight append-only JSONL, isolated from LLM context) ───

    def _trace_path(self, agent_id: str) -> Path:
        safe = re.sub(r"[^A-Za-z0-9._\-]", "_", str(agent_id or "unknown").strip())[:80] or "unknown"
        return self.traces_dir / f"{safe}.jsonl"

    def append_trace(self, agent_id: str, entry: Dict[str, Any]) -> None:
        self.ensure_dirs()
        path = self._trace_path(agent_id)
        line = json.dumps(entry, ensure_ascii=False) + "\n"
        with open(path, "a", encoding="utf-8") as f:
            f.write(line)
            f.flush()

    def read_trace(self, agent_id: str, *, limit: int = 250) -> List[Dict[str, Any]]:
        path = self._trace_path(agent_id)
        if not path.is_file():
            return []
        entries: List[Dict[str, Any]] = []
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for raw_line in f:
                raw_line = raw_line.strip()
                if not raw_line:
                    continue
                try:
                    parsed = json.loads(raw_line)
                except json.JSONDecodeError:
                    continue
                if isinstance(parsed, dict):
                    entries.append(parsed)
        if limit > 0 and len(entries) > limit:
            return entries[-limit:]
        return entries


def list_persisted_run_ids(root_dir: Path) -> List[str]:
    """Return persisted run_ids sorted by state.json mtime descending."""
    root = Path(root_dir)
    if not root.is_dir():
        return []
    entries: List[Tuple[float, str]] = []
    for child in root.iterdir():
        if not child.is_dir():
            continue
        state_file = child / "state.json"
        if state_file.is_file():
            try:
                entries.append((state_file.stat().st_mtime, child.name))
            except OSError:
                continue
    entries.sort(key=lambda item: item[0], reverse=True)
    return [run_id for _, run_id in entries]
