"""Rust 轻量常驻侧车客户端（lry-fast）。

架构定位：
- `lry-fast` 与 Tauri 桌面端共用同一份 Rust 核心库（`frontend/src-tauri/lry-fast`），
  基于 ripgrep 同款 `ignore` + `globset` + `regex` 多线程并发遍历。
- 通过单条常驻子进程 stdin/stdout JSONL 通道通信：
  - 零端口占用、零防火墙弹窗、零每次调用的进程冷启动开销（~0.2ms IPC）
  - Python 进程退出时 stdin 自动 EOF，Rust 进程立刻干净退出（无僵尸进程）
  - 若当前环境未编译/未随包携带 `lry-fast`，透明返回 None，由调用方无缝退回 `rg` / Python 兜底。
- 可设 `LIURUYAN_DISABLE_RUST_SIDECAR=1` 强制关闭（便于对照基准与回归测试）。
"""
from __future__ import annotations

import atexit
import json
import logging
import os
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

_BIN_NAME = "lry-fast.exe" if os.name == "nt" else "lry-fast"
_SEMANTIC_ERROR_PREFIXES = ("Invalid regex:", "Path not found:", "Search path not found:")


def is_rust_sidecar_enabled() -> bool:
    raw = (os.getenv("LIURUYAN_DISABLE_RUST_SIDECAR", "") or "").strip().lower()
    return raw not in ("1", "true", "yes", "on")


def find_lry_fast_bin() -> Optional[str]:
    """按优先级查找 lry-fast 二进制：环境变量 > PyInstaller _MEIPASS > vendor/ > cargo target/release/。"""
    override = (os.getenv("LIURUYAN_FAST_BIN", "") or "").strip()
    if override and Path(override).is_file():
        return override

    from .file_tools import _rg_arch_tag
    arch_tag = _rg_arch_tag()
    candidates = []

    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidates.append(Path(meipass) / "vendor" / "lry-fast" / arch_tag / _BIN_NAME)

    project_root = Path(__file__).resolve().parents[3]
    candidates.extend([
        project_root / "vendor" / "lry-fast" / arch_tag / _BIN_NAME,
        project_root / "frontend" / "src-tauri" / "lry-fast" / "target" / "release" / _BIN_NAME,
        project_root / "frontend" / "src-tauri" / "target" / "release" / _BIN_NAME,
    ])
    for cand in candidates:
        if cand.is_file():
            return str(cand)
    return None


class RustSidecarError(ValueError):
    """Rust 侧车返回的显式语义错误（如非法正则、路径不存在），不应退回其他引擎掩盖。"""


class _RustSidecarClient:
    """线程安全的单常驻进程 JSONL RPC 客户端（断线自动拉起一次）。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen] = None
        self._bin_path: Optional[str] = None
        self._req_id: int = 0

    def _spawn_locked(self) -> Optional[subprocess.Popen]:
        bin_path = find_lry_fast_bin()
        if not bin_path:
            return None
        kwargs: Dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.DEVNULL,
            "bufsize": 0,
        }
        if os.name == "nt":
            kwargs["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
        try:
            proc = subprocess.Popen([bin_path], **kwargs)
            self._proc = proc
            self._bin_path = bin_path
            return proc
        except Exception as exc:
            logger.debug("lry-fast spawn failed (%s): %s", bin_path, exc)
            self._proc = None
            return None

    def _ensure_proc_locked(self) -> Optional[subprocess.Popen]:
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        self._close_locked()
        return self._spawn_locked()

    def _close_locked(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=0.5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            if proc.stdout:
                proc.stdout.close()
        except Exception:
            pass

    def call(self, op: str, params: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        if not is_rust_sidecar_enabled():
            return None
        with self._lock:
            for attempt in range(2):
                proc = self._ensure_proc_locked()
                if proc is None or proc.stdin is None or proc.stdout is None:
                    return None
                self._req_id += 1
                req_id = self._req_id
                payload = (json.dumps({"id": req_id, "op": op, "params": params}, ensure_ascii=False) + "\n").encode("utf-8")
                try:
                    proc.stdin.write(payload)
                    proc.stdin.flush()
                    raw_line = proc.stdout.readline()
                    if not raw_line:
                        # 进程异常退出：重试拉起一次
                        self._close_locked()
                        if attempt == 0:
                            continue
                        return None
                    resp = json.loads(raw_line.decode("utf-8", errors="replace"))
                except Exception as exc:
                    logger.debug("lry-fast RPC transport error (op=%s, attempt=%d): %s", op, attempt, exc)
                    self._close_locked()
                    if attempt == 0:
                        continue
                    return None

                if resp.get("ok"):
                    return resp.get("data")
                err = str(resp.get("error") or "unknown error")
                if err.startswith(_SEMANTIC_ERROR_PREFIXES):
                    raise RustSidecarError(err)
                logger.debug("lry-fast op=%s returned error: %s", op, err)
                return None
        return None

    def shutdown(self) -> None:
        with self._lock:
            self._close_locked()


_CLIENT = _RustSidecarClient()
atexit.register(_CLIENT.shutdown)


def call_rust_op(op: str, params: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """调用 Rust 常驻侧车；不可用返回 None，语义错误抛 RustSidecarError。"""
    return _CLIENT.call(op, params)


def shutdown_rust_sidecar() -> None:
    _CLIENT.shutdown()
