"""KV-cache-weighted token budget, wake quota, and active wall-time tracker."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

from .models import BudgetLimits, UsageCounters


@dataclass
class BudgetTracker:
    """Tracks global usage and enforces soft warnings + hard stop limits.

    Wall-time tracks *active* runtime (excludes time spent paused or waiting
    for user decisions) so a user can pause for hours and resume cleanly.
    """

    limits: BudgetLimits = field(default_factory=BudgetLimits)
    total: UsageCounters = field(default_factory=UsageCounters)
    started_at: float = field(default_factory=time.time)
    active_seconds: float = 0.0
    active_since: Optional[float] = field(default_factory=time.time)
    warn_emitted: bool = False
    exhausted_reason: Optional[str] = None

    def elapsed_seconds(self, now: Optional[float] = None) -> float:
        ts = now if now is not None else time.time()
        running_delta = max(0.0, ts - self.active_since) if self.active_since is not None else 0.0
        return round(max(0.0, self.active_seconds + running_delta), 1)

    def pause_clock(self, now: Optional[float] = None) -> None:
        if self.active_since is not None:
            ts = now if now is not None else time.time()
            self.active_seconds = max(0.0, self.active_seconds + max(0.0, ts - self.active_since))
            self.active_since = None

    def resume_clock(self, now: Optional[float] = None) -> None:
        if self.active_since is None:
            self.active_since = now if now is not None else time.time()

    def record_wake_start(self) -> None:
        self.total.wakes += 1

    def record_usage(
        self,
        *,
        input_tokens: int = 0,
        cached_input_tokens: int = 0,
        output_tokens: int = 0,
    ) -> Optional[str]:
        """Add usage and return `'warn'` or `'exhausted'` on threshold crossing."""
        self.total.add(
            input_tokens=input_tokens,
            cached_input_tokens=cached_input_tokens,
            output_tokens=output_tokens,
        )
        return self.evaluate()

    def evaluate(self, now: Optional[float] = None) -> Optional[str]:
        """Evaluate budget health; returns newly crossed state if any."""
        elapsed = self.elapsed_seconds(now)

        if self.limits.max_budget_tokens > 0:
            if self.total.budget_tokens >= self.limits.max_budget_tokens:
                if not self.exhausted_reason:
                    self.exhausted_reason = (
                        f"KV加权预算已达上限 ({self.total.budget_tokens:,}/"
                        f"{self.limits.max_budget_tokens:,} tokens)"
                    )
                return "exhausted"

        if self.limits.max_wakes > 0 and self.total.wakes >= self.limits.max_wakes:
            if not self.exhausted_reason:
                self.exhausted_reason = (
                    f"总唤醒次数已达上限 ({self.total.wakes}/{self.limits.max_wakes})"
                )
            return "exhausted"

        if self.limits.max_wall_seconds > 0 and elapsed >= self.limits.max_wall_seconds:
            if not self.exhausted_reason:
                self.exhausted_reason = (
                    f"运行时间已达上限 ({int(elapsed)}s/"
                    f"{self.limits.max_wall_seconds}s)"
                )
            return "exhausted"

        # Soft warning check (emitted once)
        if not self.warn_emitted:
            token_warn = (
                self.limits.max_budget_tokens > 0
                and self.total.budget_tokens
                >= int(self.limits.max_budget_tokens * self.limits.warn_ratio)
            )
            wake_warn = (
                self.limits.max_wakes > 0
                and self.total.wakes
                >= int(self.limits.max_wakes * self.limits.warn_ratio)
            )
            if token_warn or wake_warn:
                self.warn_emitted = True
                return "warn"

        return None

    def exhausted_limits(self, now: Optional[float] = None) -> List[str]:
        """Return all currently exhausted limit dimensions in deterministic order."""
        dims: List[str] = []
        elapsed = self.elapsed_seconds(now)
        if (
            self.limits.max_budget_tokens > 0
            and self.total.budget_tokens >= self.limits.max_budget_tokens
        ):
            dims.append("budget_tokens")
        if self.limits.max_wakes > 0 and self.total.wakes >= self.limits.max_wakes:
            dims.append("wakes")
        if self.limits.max_wall_seconds > 0 and elapsed >= self.limits.max_wall_seconds:
            dims.append("wall_seconds")
        return dims

    @property
    def is_exhausted(self) -> bool:
        if self.exhausted_reason:
            return True
        return self.evaluate() == "exhausted"

    def user_warning_text(self) -> Optional[str]:
        """Boss-facing 80% budget warning copy (never exposes internal agent tool names)."""
        if not self.warn_emitted and not self.is_exhausted:
            return None
        parts = []
        if self.limits.max_budget_tokens > 0:
            pct = int(round(100 * self.total.budget_tokens / self.limits.max_budget_tokens))
            parts.append(
                f"{pct}% 预算（{self.total.budget_tokens:,}/{self.limits.max_budget_tokens:,} tokens）"
            )
        if self.limits.max_wakes > 0:
            wake_pct = int(round(100 * self.total.wakes / self.limits.max_wakes))
            if wake_pct >= int(round(self.limits.warn_ratio * 100)) or not parts:
                parts.append(f"唤醒次数 {self.total.wakes}/{self.limits.max_wakes}")
        summary = "，".join(parts) or "80% 预算"
        return f"本轮协作已使用 {summary}。达到上限后将暂停后续推进，已生成的制品与进度均会保留。"

    def tail_hint(self, is_lead: bool) -> Optional[str]:
        """Zero-token silence when healthy; concise 1-line tail hint past 80%."""
        if not self.warn_emitted and not self.is_exhausted:
            return None
        parts = []
        if self.limits.max_budget_tokens > 0:
            pct = int(round(100 * self.total.budget_tokens / self.limits.max_budget_tokens))
            parts.append(
                f"预算已用 {pct}% ({self.total.budget_tokens:,}/{self.limits.max_budget_tokens:,})"
            )
        if self.limits.max_wakes > 0:
            parts.append(f"唤醒 {self.total.wakes}/{self.limits.max_wakes}")
        summary = "，".join(parts)
        if is_lead:
            return f"[预算预警] {summary}。请尽快收敛成果并调用 collab_finish 交付。"
        return f"[预算预警] {summary}。请精简输出、尽快向主理人提交当前阶段结果。"

    def to_dict(self) -> Dict[str, Any]:
        now = time.time()
        return {
            "limits": self.limits.to_dict(),
            "total": self.total.to_dict(),
            "started_at": self.started_at,
            "active_seconds": round(self.active_seconds, 2),
            "active_since": self.active_since,
            "warn_emitted": self.warn_emitted,
            "exhausted_reason": self.exhausted_reason,
            "exhausted_limits": self.exhausted_limits(now),
            "elapsed_seconds": self.elapsed_seconds(now),
        }

    @classmethod
    def from_dict(
        cls,
        data: Optional[Dict[str, Any]],
        limits: BudgetLimits,
        *,
        is_running: bool = False,
    ) -> "BudgetTracker":
        if not isinstance(data, dict):
            return cls(limits=limits)
        now = time.time()
        started_at = float(data.get("started_at", now))
        if "active_seconds" in data:
            active_sec = float(data.get("active_seconds", 0.0) or 0.0)
            raw_since = data.get("active_since")
            if is_running:
                active_since: Optional[float] = float(raw_since) if raw_since is not None else now
            else:
                active_since = None
        else:
            # Legacy state.json migration: use recorded elapsed_seconds (not wall delta across pauses!)
            active_sec = float(data.get("elapsed_seconds", 0.0) or 0.0)
            active_since = now if is_running else None
        return cls(
            limits=BudgetLimits.from_dict(data.get("limits") or limits.to_dict()),
            total=UsageCounters.from_dict(data.get("total")),
            started_at=started_at,
            active_seconds=max(0.0, active_sec),
            active_since=active_since,
            warn_emitted=bool(data.get("warn_emitted", False)),
            exhausted_reason=data.get("exhausted_reason"),
        )
