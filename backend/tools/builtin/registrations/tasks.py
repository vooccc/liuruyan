"""会话执行计划 / 待办工具注册（`todo_write`）。

声明式整表工具 `todo_write`：
- 单次调用即可建完所有步骤并把首个步骤置为 `in_progress`，可与首个业务工具同轮发出；
- 默认按 `(session_id, agent_id)` 隔离整表替换；多角色共享协作时传 `merge=true` 局部 upsert。
"""


def register(registry):
    from ..task_tools import _handle_todo_write

    registry.register(
        name="todo_write",
        description=(
            "Create or update the live execution plan / checklist shown to the user.\n\n"
            "WHEN TO USE:\n"
            "✓ Multi-step work with 3+ distinct steps (refactors, investigations, multi-file edits)\n"
            "✓ User explicitly asks to plan or track progress\n\n"
            "WHEN NOT TO USE:\n"
            "✗ Single-step or trivial actions (fix typo, quick lookup) — just do it\n"
            "✗ Pure Q&A, explanation, or casual chat\n\n"
            "HOW TO USE (IMPORTANT):\n"
            "1. Pass the FULL ordered `todos` array in ONE call — creates all steps AND marks the first "
            "step `in_progress` immediately (call it in the same turn as your first action tool; no extra turn needed).\n"
            "2. Call `todo_write` again when advancing steps: mark the finished step `completed` and the next `in_progress` "
            "in a single call.\n"
            "3. Re-planning (inserting, splitting, or removing steps) is just sending the new ordered list.\n"
            "4. Multiple `in_progress` items are allowed when running parallel subagents or multi-role work.\n"
            "5. Multi-role collaboration: default `merge=false` replaces only your own role's list in this session "
            "(never clobbers other roles). Set `merge=true` to upsert only specific items on a shared session board "
            "and optionally set `owner`.\n"
            "6. Pass `todos: []` to clear your list."
        ),
        input_schema={
            "type": "object",
            "properties": {
                "todos": {
                    "type": "array",
                    "description": (
                        "Ordered list of plan items (aim for 3–8 concise steps). "
                        "Each call replaces your list atomically unless `merge=true`."
                    ),
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {
                                "type": "string",
                                "description": "Optional stable step key (e.g. '1', 'install-pnpm') for matching across updates.",
                            },
                            "title": {
                                "type": "string",
                                "description": "Short imperative step title (2–8 words, e.g. 'Install pnpm@12.5.1').",
                            },
                            "status": {
                                "type": "string",
                                "enum": ["pending", "in_progress", "completed", "failed"],
                                "description": "Current status of this step.",
                            },
                            "description": {
                                "type": "string",
                                "description": "Optional detail or failure reason (displayed while active).",
                            },
                            "priority": {
                                "type": "string",
                                "enum": ["high", "medium", "low"],
                                "description": "Optional priority level (default: 'medium').",
                            },
                            "owner": {
                                "type": "string",
                                "description": "Optional role/agent ID responsible for this step (multi-role collaboration).",
                            },
                        },
                        "required": ["title", "status"],
                    },
                },
                "merge": {
                    "type": "boolean",
                    "description": (
                        "Default false (replace your role's full list). Set true in multi-role shared sessions "
                        "to upsert only the listed items by id/title without affecting other roles' items."
                    ),
                },
            },
            "required": ["todos"],
        },
        arg_aliases={
            "tasks": "todos",
            "items": "todos",
            "steps": "todos",
            "plan": "todos",
        },
        handler=_handle_todo_write,
        run_inline=True,
    )
