"""Active Drift Guard — 确定性代码/现实锚点自动验真器（Phase 2，<2ms 零子进程）。

解决 Agent 记忆系统的终极痛点「过时记忆幻觉」：
- 当项目状态卡（FACTS.md）或专题树叉（topics/*.md）中引用了具体代码/文档路径
  （如 `backend/agent.py`、`@/path/to/file.py:123`、`backend/agent.py::Agent`），
  在注入给模型或执行 AutoDream 体检前，通过纯 `os.stat()` 在亚毫秒级校验现实世界状态：
  - 🟢 `fresh`   : 文件存在，且自记忆写入以来未发生修改；
  - 🟡 `drifted` : 文件存在，但在记忆最后更新之后已被修改（细节可能漂移）；
  - 🔴 `missing` : 文件已删除或引用符号已消失（记忆大概率已失效，禁止直接复述）。

KV-Cache 纪律：
- 严禁将漂移横幅或相对年龄拼入冻结的 `stable` system 前缀；
- 动态挂载的尾部专题可直接附带紧凑验真注脚；绑定项目根卡仅在存在 🟡/🔴 异常锚点时，
  通过当轮 `<runtime-context>` 尾部块提醒模型先 `read_file` 核实再引用。
"""
from __future__ import annotations

import os
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

# 识别具备明确代码/文档后缀的路径引用（排除 URL 与纯数字/版本号）
_CODE_EXTENSIONS = (
    "py|ts|tsx|js|jsx|mjs|cjs|rs|go|java|kt|cpp|cc|c|h|hpp|cs|rb|php|swift|"
    "md|json|yaml|yml|toml|ini|sql|css|scss|html|vue|svelte|sh|ps1|bat"
)

# 1. @path/to/file.ext(:line(-line)?)?(::Symbol)?
_AT_PATH_RE = re.compile(
    rf"@([A-Za-z]:[\\/][^ \t\n`'\"<>|]+?\.(?:{_CODE_EXTENSIONS})|/?[A-Za-z0-9_.\-/\\]+?\.(?:{_CODE_EXTENSIONS}))"
    r"(?::(\d+)(?:-\d+)?)?(?:::([A-Za-z_][A-Za-z0-9_]*))?",
    re.IGNORECASE,
)

# 2. 反引号包裹的路径 `backend/agent.py` 或 `backend/agent.py::Agent` 或 `backend/agent.py:42`
_BACKTICK_PATH_RE = re.compile(
    rf"`([A-Za-z]:[\\/][^`\n]+?\.(?:{_CODE_EXTENSIONS})|[A-Za-z0-9_.\-/\\]+/[A-Za-z0-9_.\-/\\]+?\.(?:{_CODE_EXTENSIONS}))"
    r"(?::(\d+)(?:-\d+)?)?(?:::([A-Za-z_][A-Za-z0-9_]*))?`",
    re.IGNORECASE,
)

# 避免在内存文本中扫描 URL（如 https://example.com/a.json）
_URL_PREFIX_RE = re.compile(r"^[a-z]+://", re.IGNORECASE)

# 认为文件"在记忆之后修改"的宽限秒数（避免同一次写盘时间戳微小抖动误报）
_DRIFT_GRACE_SECONDS = 60.0


def format_memory_age(mtime_ts: Optional[float], *, now_ts: Optional[float] = None) -> str:
    """将 UNIX 时间戳转为模型一眼理解的人话年龄标签（替代冰冷 ISO 日期）。"""
    if not mtime_ts or mtime_ts <= 0:
        return "未知时间"
    now = now_ts if now_ts is not None else time.time()
    delta = max(0.0, now - float(mtime_ts))
    if delta < 300:
        return "刚刚"
    if delta < 3600:
        return f"{int(delta // 60)}分钟前"
    if delta < 86400:
        return f"{int(delta // 3600)}小时前"
    days = int(delta // 86400)
    if days < 30:
        return f"{days}天前"
    months = max(1, days // 30)
    if months < 12:
        return f"{months}个月前"
    return f"{months // 12}年前"


def _normalize_raw_path(raw: str) -> str:
    cleaned = (raw or "").strip().strip("`'\"()[]")
    # 去掉前导 ./
    if cleaned.startswith("./") or cleaned.startswith(".\\"):
        cleaned = cleaned[2:]
    return cleaned


def extract_file_anchors(text: str, *, max_anchors: int = 12) -> List[Dict[str, Any]]:
    """从 Markdown 记忆正文中提取可验证的文件/符号锚点（去重保序）。"""
    if not text:
        return []
    anchors: List[Dict[str, Any]] = []
    seen: set[tuple[str, Optional[str]]] = set()

    def _add(raw_path: str, line_str: Optional[str], symbol: Optional[str]) -> None:
        if len(anchors) >= max_anchors:
            return
        norm = _normalize_raw_path(raw_path)
        if not norm or _URL_PREFIX_RE.match(norm):
            return
        # 跳过纯通配符/占位符路径
        if "*" in norm or "<" in norm or "{" in norm:
            return
        key = (norm.replace("\\", "/").lower(), symbol)
        if key in seen:
            return
        seen.add(key)
        anchors.append({
            "path": norm,
            "line": int(line_str) if line_str and line_str.isdigit() else None,
            "symbol": symbol or None,
        })

    for m in _AT_PATH_RE.finditer(text):
        _add(m.group(1), m.group(2), m.group(3))
    for m in _BACKTICK_PATH_RE.finditer(text):
        _add(m.group(1), m.group(2), m.group(3))

    return anchors


def _resolve_anchor_path(raw_path: str, workspace_root: Optional[Path]) -> Optional[Path]:
    p = Path(raw_path)
    if p.is_absolute():
        return p
    if workspace_root is None:
        return None
    try:
        candidate = (workspace_root / p).resolve()
        # 防止 ../ 路径越界出工作区
        candidate.relative_to(workspace_root.resolve())
        return candidate
    except (OSError, ValueError):
        return None


def _check_symbol_exists(path: Path, symbol: str) -> bool:
    """轻量符号存在性核验（单文件 ≤ 256KB 直接子串查，零 AST 解析开销）。"""
    try:
        st = path.stat()
        if st.st_size > 256 * 1024:
            return True  # 超大文件跳过内容读，避免拖慢 <2ms 预算
        content = path.read_text(encoding="utf-8", errors="ignore")
        return bool(re.search(rf"\b{re.escape(symbol)}\b", content))
    except OSError:
        return False


def verify_anchors(
    text: str,
    workspace_root: Optional[Path | str],
    *,
    doc_mtime: Optional[float] = None,
    max_anchors: int = 12,
) -> Dict[str, Any]:
    """对记忆正文中的所有代码/文件锚点执行确定性验真。

    Returns:
        {
            "total": int,
            "fresh": list[dict],
            "drifted": list[dict],
            "missing": list[dict],
            "status": "clean" | "drifted" | "missing" | "none",
        }
    """
    anchors = extract_file_anchors(text, max_anchors=max_anchors)
    if not anchors:
        return {"total": 0, "fresh": [], "drifted": [], "missing": [], "status": "none"}

    ws_path: Optional[Path] = None
    if workspace_root:
        try:
            cand = Path(workspace_root)
            if cand.exists() and cand.is_dir():
                ws_path = cand
        except OSError:
            ws_path = None

    fresh: List[Dict[str, Any]] = []
    drifted: List[Dict[str, Any]] = []
    missing: List[Dict[str, Any]] = []

    for anc in anchors:
        resolved = _resolve_anchor_path(anc["path"], ws_path)
        if resolved is None:
            # 无工作区且为相对路径 → 无法判定，不误报为 missing
            continue
        try:
            st = resolved.stat()
        except OSError:
            missing.append({**anc, "reason": "file_missing"})
            continue

        if anc.get("symbol") and not _check_symbol_exists(resolved, anc["symbol"]):
            missing.append({**anc, "reason": "symbol_missing"})
            continue

        if doc_mtime and doc_mtime > 0 and st.st_mtime > (float(doc_mtime) + _DRIFT_GRACE_SECONDS):
            drifted.append({
                **anc,
                "file_mtime": st.st_mtime,
                "reason": "modified_after_memory",
            })
        else:
            fresh.append({**anc, "file_mtime": st.st_mtime})

    checked_total = len(fresh) + len(drifted) + len(missing)
    if checked_total == 0:
        status = "none"
    elif missing:
        status = "missing"
    elif drifted:
        status = "drifted"
    else:
        status = "clean"

    return {
        "total": checked_total,
        "fresh": fresh,
        "drifted": drifted,
        "missing": missing,
        "status": status,
    }


def format_drift_guard_note(
    report: Dict[str, Any],
    *,
    label: str = "",
    doc_mtime: Optional[float] = None,
    only_on_alert: bool = False,
) -> str:
    """将验真结果渲染为单行紧凑注脚，供尾部挂载或工具返回附带。"""
    status = report.get("status", "none")
    if only_on_alert and status not in ("drifted", "missing"):
        return ""
    if status == "none" and not doc_mtime:
        return ""

    parts: List[str] = []
    if report.get("fresh"):
        parts.append(f"🟢 {len(report['fresh'])} 处文件未变")
    if report.get("drifted"):
        names = "、".join(d["path"] for d in report["drifted"][:3])
        parts.append(f"🟡 {names} 在记忆更新后有改动（引用细节前请先核实）")
    if report.get("missing"):
        names = "、".join(
            f"{m['path']}::{m['symbol']}" if m.get("symbol") else m["path"]
            for m in report["missing"][:3]
        )
        parts.append(f"🔴 {names} 已不存在（该记忆条目可能已失效，禁止直接复述）")

    age_str = f"更新于 {format_memory_age(doc_mtime)}" if doc_mtime else ""
    prefix_bits = [b for b in (label, age_str) if b]
    prefix = f"[现实锚点验真 · {' / '.join(prefix_bits)}]" if prefix_bits else "[现实锚点验真]"
    if not parts:
        return f"> {prefix}" if age_str and not only_on_alert else ""
    return f"> {prefix} " + " | ".join(parts)
