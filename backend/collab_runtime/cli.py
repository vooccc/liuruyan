"""Ultra-thin stdlib CLI allowing external native agents to collaborate in Liuruyan autonomous runs.

Zero third-party imports, <50ms startup, protocol-agnostic (works identically across
ACP, Codex App Server, Claude SDK, and any CLI agent).

Usage:
    python -m backend.collab_runtime.cli --ctx <ctx_json> status
    python -m backend.collab_runtime.cli --ctx <ctx_json> send --to <id_or_name> --content <text> [--artifact <name>...]
    python -m backend.collab_runtime.cli --ctx <ctx_json> board list
    python -m backend.collab_runtime.cli --ctx <ctx_json> board claim --task <task_id>
    python -m backend.collab_runtime.cli --ctx <ctx_json> board complete --task <task_id> [--note <text>] [--artifact <name>...]
    python -m backend.collab_runtime.cli --ctx <ctx_json> board write-artifact --name <file.md> (--content <text> | --content-file <path>) [--summary <text>]
    python -m backend.collab_runtime.cli --ctx <ctx_json> board read-artifact --name <file.md>
    python -m backend.collab_runtime.cli --ctx <ctx_json> board create-task --title <title> [--owner <id>] [--description <text>]
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional

BRIDGE_TOKEN_HEADER = "X-Collab-Bridge-Token"
BRIDGE_ACTOR_HEADER = "X-Collab-Actor-Id"


def _load_ctx(ctx_path: str) -> Dict[str, str]:
    p = Path(ctx_path)
    if not p.is_file():
        raise SystemExit(f"Error: collab bridge context not found: {ctx_path}")
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception as exc:
        raise SystemExit(f"Error: invalid collab bridge context: {exc}") from exc
    for key in ("base_url", "run_id", "actor_id", "token"):
        if not data.get(key):
            raise SystemExit(f"Error: missing {key!r} in bridge context")
    return {k: str(data[k]) for k in ("base_url", "run_id", "actor_id", "token")}


def _request_json(
    ctx: Dict[str, str],
    method: str,
    suffix: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 15.0,
) -> Dict[str, Any]:
    url = f"{ctx['base_url'].rstrip('/')}/social/collab-runs/{ctx['run_id']}/bridge/{suffix.lstrip('/')}"
    body_bytes = None
    headers = {
        BRIDGE_TOKEN_HEADER: ctx["token"],
        BRIDGE_ACTOR_HEADER: ctx["actor_id"],
        "Accept": "application/json",
    }
    if payload is not None:
        body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    req = urllib.request.Request(url, data=body_bytes, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw) if raw.strip() else {"ok": True}
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        try:
            detail = json.loads(err_body).get("detail", err_body)
        except Exception:
            detail = err_body or str(exc)
        raise SystemExit(f"HTTP {exc.code}: {detail}") from exc
    except Exception as exc:
        raise SystemExit(f"Request failed: {exc}") from exc


def _resolve_text_arg(text: Optional[str], text_file: Optional[str], field_name: str) -> str:
    if text_file:
        if text_file == "-":
            val = sys.stdin.read()
        else:
            val = Path(text_file).read_text(encoding="utf-8")
    elif text is not None:
        val = text
    else:
        raise SystemExit(f"Error: either --{field_name} or --{field_name}-file is required")
    return val


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="lry-collab",
        description="Liuruyan lightweight autonomous collaboration CLI (status / send / board).",
    )
    parser.add_argument("--ctx", required=True, help="Path to ephemeral per-run bridge context JSON")
    sub = parser.add_subparsers(dest="command", required=True)

    # 1. status
    sub.add_parser("status", help="Inspect teammates, tasks, and shared artifact local paths")

    # 2. send
    p_send = sub.add_parser("send", help="Send a direct message/handoff to a teammate or lead")
    p_send.add_argument("--to", required=True, action="append", help="Recipient agent_id, name, or 'all' (repeatable)")
    p_send.add_argument("--content", default=None, help="Concise message body")
    p_send.add_argument("--content-file", default=None, help="Read message body from file (or '-' for stdin)")
    p_send.add_argument("--artifact", action="append", default=[], help="Attached shared artifact name (repeatable)")
    p_send.add_argument("--no-urgent", action="store_true", help="Send non-urgently without immediately waking recipient")

    # 3. board
    p_board = sub.add_parser("board", help="Interact with shared task board and shared artifacts")
    bsub = p_board.add_subparsers(dest="board_cmd", required=True)

    bsub.add_parser("list", help="List tasks and shared artifacts")

    p_claim = bsub.add_parser("claim", help="Claim an open task")
    p_claim.add_argument("--task", required=True, help="Task ID")

    p_done = bsub.add_parser("complete", help="Mark your task completed")
    p_done.add_argument("--task", required=True, help="Task ID")
    p_done.add_argument("--note", default="", help="Concise completion note")
    p_done.add_argument("--artifact", action="append", default=[], help="Deliverable artifact name(s)")

    p_create = bsub.add_parser("create-task", help="Create a new board task")
    p_create.add_argument("--title", required=True, help="Task title")
    p_create.add_argument("--description", default="", help="Task description")
    p_create.add_argument("--owner", default=None, help="Assignee agent_id or name")
    p_create.add_argument("--optional", action="store_true", help="Mark task as optional (not blocking finish)")

    p_write = bsub.add_parser("write-artifact", help="Write or update a shared artifact")
    p_write.add_argument("--name", required=True, help="Artifact filename, e.g. review.md")
    p_write.add_argument("--content", default=None, help="Artifact text content")
    p_write.add_argument("--content-file", default=None, help="Read artifact content from file (or '-')")
    p_write.add_argument("--summary", default="", help="One-line artifact summary")
    p_write.add_argument("--expected-version", type=int, default=None, help="Optional CAS expected version")

    p_read = bsub.add_parser("read-artifact", help="Read a shared artifact")
    p_read.add_argument("--name", required=True, help="Artifact filename")

    return parser


def main(argv: Optional[list[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    ctx = _load_ctx(args.ctx)

    if args.command == "status":
        res = _request_json(ctx, "GET", "status")
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "send":
        content = _resolve_text_arg(args.content, args.content_file, "content").strip()
        if not content:
            raise SystemExit("Error: message content cannot be empty")
        to_val: Any = args.to[0] if len(args.to) == 1 else list(args.to)
        payload: Dict[str, Any] = {
            "to": to_val,
            "content": content,
            "artifact_refs": list(args.artifact or []),
        }
        if args.no_urgent:
            payload["urgent"] = False
        res = _request_json(ctx, "POST", "send", payload)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.command == "board":
        bcmd = args.board_cmd
        if bcmd == "list":
            payload = {"action": "list"}
        elif bcmd == "claim":
            payload = {"action": "claim_task", "task_id": args.task}
        elif bcmd == "complete":
            payload = {
                "action": "complete_task",
                "task_id": args.task,
                "note": args.note,
                "artifact_refs": list(args.artifact or []),
            }
        elif bcmd == "create-task":
            payload = {
                "action": "create_task",
                "title": args.title,
                "description": args.description,
                "owner_id": args.owner,
                "required": not bool(args.optional),
            }
        elif bcmd == "write-artifact":
            content = _resolve_text_arg(args.content, args.content_file, "content")
            payload = {
                "action": "write_artifact",
                "artifact_name": args.name,
                "artifact_content": content,
                "artifact_summary": args.summary,
                "expected_version": args.expected_version,
            }
        elif bcmd == "read-artifact":
            payload = {"action": "read_artifact", "artifact_name": args.name}
        else:
            raise SystemExit(f"Error: unknown board subcommand {bcmd!r}")

        res = _request_json(ctx, "POST", "board", payload)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
