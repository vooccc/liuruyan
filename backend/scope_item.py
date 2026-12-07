"""ScopeItem 数据模型（@ 上下文检索候选项结构）。

用于 `backend/context_scope.py` 与 `/context/scope/match` 前后端通信。
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


# ====== 常量 ======

SCOPE_ITEM_TYPES: Tuple[str, ...] = (
    "file",
    "directory",
    "code_context",
    "rule",
    "code_map",
)


# ====== 数据模型 ======

@dataclass
class ScopeItem:
    """单条 @ 上下文候选项。

    Fields:
        type: 见 `SCOPE_ITEM_TYPES`。
        path: 主标识。file/directory/rule/code_map 是相对/绝对路径；code_context 是 symbol 名。
        label: 前端显示用的短名；缺省取 path 的 basename。
        line_range: file 类型可选，1-indexed inclusive (start, end)。
        entries_count: directory 类型可选，一级子项数（不递归）。
    """

    type: str
    path: str
    label: Optional[str] = None
    line_range: Optional[Tuple[int, int]] = None
    entries_count: Optional[int] = None

    def __post_init__(self) -> None:
        if self.type not in SCOPE_ITEM_TYPES:
            raise ValueError(f"unknown scope item type: {self.type!r}")
        if not isinstance(self.path, str):
            raise ValueError("scope item path must be string")
        if self.type != "code_map" and not self.path.strip():
            raise ValueError("scope item path must be non-empty string")

    def display_label(self) -> str:
        if self.label:
            return self.label
        if self.type == "code_context":
            return self.path
        try:
            return Path(self.path).name or self.path
        except Exception:
            return self.path

    def to_dict(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {"type": self.type, "path": self.path}
        if self.label:
            out["label"] = self.label
        if self.line_range:
            out["line_range"] = [int(self.line_range[0]), int(self.line_range[1])]
        if self.entries_count is not None:
            out["entries_count"] = int(self.entries_count)
        return out

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "ScopeItem":
        if not isinstance(data, dict):
            raise TypeError("scope item dict expected")
        line_range_raw = data.get("line_range")
        line_range: Optional[Tuple[int, int]] = None
        if isinstance(line_range_raw, (list, tuple)) and len(line_range_raw) == 2:
            try:
                start = int(line_range_raw[0])
                end = int(line_range_raw[1])
                if start > 0 and end >= start:
                    line_range = (start, end)
            except (TypeError, ValueError):
                line_range = None
        entries_count_raw = data.get("entries_count")
        entries_count: Optional[int] = None
        if entries_count_raw is not None:
            try:
                ec = int(entries_count_raw)
                if ec >= 0:
                    entries_count = ec
            except (TypeError, ValueError):
                entries_count = None
        return cls(
            type=str(data.get("type", "")),
            path=str(data.get("path", "")),
            label=(str(data["label"]) if data.get("label") else None),
            line_range=line_range,
            entries_count=entries_count,
        )


def dump_scope_items(items: List[ScopeItem]) -> List[Dict[str, Any]]:
    return [item.to_dict() for item in items]
