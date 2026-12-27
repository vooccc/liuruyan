"""SensitiveContentProvider — 敏感目录前缀与凭证文件硬保护。

- 写操作进入 ~/.ssh / ~/.aws / /etc/sudoers.d / agents/templates 等敏感前缀即 DENY。
- 读操作命中凭证目录（~/.ssh / ~/.aws / ~/.gnupg 等）或凭证文件（.env / models.secrets.json /
  gateway_tokens.json / compute_accounts.json / remote_auth_token / SSH 私钥等）即 DENY。

~ 展开在构造时一次完成（os.path.expanduser）；展开前后两种形态都加进
集合，覆盖 normalized path 已展开和未展开两种来源。

跟 v1 `Guardian` 行为严格一致。
"""

from __future__ import annotations

import os
from typing import Iterable

from .._internal.path_utils import (
    normalize_path,
    segment_contains,
    segment_endswith,
    to_unix,
)
from .._internal.redzone_data import (
    SENSITIVE_PREFIXES_STATIC,
    SENSITIVE_READ_FILES_STATIC,
    SENSITIVE_READ_PREFIXES_STATIC,
)
from ..protocol import GuardrailRequest, GuardrailVerdict


def _expand_prefixes(raw_prefixes: Iterable[str]) -> tuple[str, ...]:
    """展开敏感目录前缀（保持确定顺序，并把 ~/.foo/ 额外映射为相对段 .foo/ 覆盖跨用户/WSL 路径）。"""
    out: list[str] = []
    seen: set[str] = set()

    def _add(val: str) -> None:
        if val and val not in seen:
            seen.add(val)
            out.append(val)

    for raw in raw_prefixes:
        if not raw:
            continue
        try:
            expanded = os.path.expanduser(raw)
        except Exception:
            expanded = raw
        _add(expanded)
        if expanded != raw:
            _add(raw)
        if raw.startswith("~/"):
            _add(raw[2:])
    return tuple(out)


class SensitiveContentProvider:
    """敏感目录前缀与凭证文件硬保护（覆盖 write 与凭证 read）。"""

    name: str = "sensitive_content"

    def __init__(
        self,
        *,
        extra_prefixes: Iterable[str] = (),
        extra_read_files: Iterable[str] = (),
        extra_read_prefixes: Iterable[str] = (),
    ) -> None:
        self._prefixes: tuple[str, ...] = _expand_prefixes(
            (*SENSITIVE_PREFIXES_STATIC, *extra_prefixes)
        )
        self._read_prefixes: tuple[str, ...] = _expand_prefixes(
            (*SENSITIVE_READ_PREFIXES_STATIC, *extra_read_prefixes)
        )
        self._read_files: tuple[str, ...] = tuple(
            dict.fromkeys(p for p in (*SENSITIVE_READ_FILES_STATIC, *extra_read_files) if p)
        )

    def check(self, req: GuardrailRequest) -> GuardrailVerdict | None:
        if not req.paths:
            return None
        if req.operation == "write":
            for raw in req.paths:
                normalized = normalize_path(raw)
                hit = self._matches_prefix(normalized, raw, self._prefixes)
                if hit:
                    return GuardrailVerdict(
                        decision="DENY",
                        reason=f"敏感目录硬保护：禁止写入 {hit}（凭证/系统配置）",
                        provider=self.name,
                    )
            return None

        if req.operation == "read":
            for raw in req.paths:
                normalized = normalize_path(raw)
                hit_file = self._matches_file(normalized, raw, self._read_files)
                if hit_file:
                    return GuardrailVerdict(
                        decision="DENY",
                        reason=f"敏感凭证硬保护：禁止读取 {hit_file}（密钥/凭据文件）",
                        provider=self.name,
                    )
                hit_prefix = self._matches_prefix(normalized, raw, self._read_prefixes)
                if hit_prefix:
                    return GuardrailVerdict(
                        decision="DENY",
                        reason=f"敏感凭证硬保护：禁止读取 {hit_prefix}（密钥/凭据目录）",
                        provider=self.name,
                    )
        return None

    def _matches_prefix(
        self, normalized: str, original: str, prefixes: tuple[str, ...]
    ) -> str | None:
        norm_unix = to_unix(normalized).lower()
        orig_unix = to_unix(original).lower()
        for prefix in prefixes:
            if not prefix:
                continue
            pref_unix = to_unix(prefix).lower()
            if not pref_unix.endswith("/"):
                pref_unix = pref_unix + "/"
            if norm_unix.startswith(pref_unix) or orig_unix.startswith(pref_unix):
                return prefix
            sentinel = "/" + pref_unix.lstrip("/")
            if sentinel in norm_unix or sentinel in orig_unix:
                return prefix
        return None

    def _matches_file(
        self, normalized: str, original: str, files: tuple[str, ...]
    ) -> str | None:
        norm_unix = to_unix(normalized).lower()
        orig_unix = to_unix(original).lower()
        for target in files:
            if not target:
                continue
            t_unix = to_unix(target).lower()
            if segment_endswith(norm_unix, t_unix) or segment_endswith(orig_unix, t_unix):
                return target
            sentinel = "/" + t_unix.lstrip("/")
            if segment_contains(norm_unix, sentinel) or segment_contains(orig_unix, sentinel):
                return target
        return None


__all__ = ["SensitiveContentProvider"]
