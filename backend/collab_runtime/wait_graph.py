"""Exact topological wait-graph deadlock detector (all & any modes).

Inspired by ClawMinions' wait-graph verification, extended to handle both
direct peer waits (`agent_id`) and task waits (`task:<task_id>`).
"""

from __future__ import annotations

from collections import deque
from typing import Dict, Iterable, List, Tuple

from .models import WaitMode


class WaitCycleError(ValueError):
    """Raised when a proposed wait edge creates an unresolvable wait cycle."""


WaitGraph = Dict[str, Tuple[List[str], WaitMode]]


def assert_resolvable(waits: WaitGraph) -> None:
    """Propagate reachable exits once per edge.

    - An `any`-wait becomes resolvable as soon as 1 dependency is outside the
      waiting set (or already resolved).
    - An `all`-wait becomes resolvable once every dependency is resolved.
    - Anything still stuck in `remaining` after propagation forms a closed cycle.
    """
    dependents: Dict[str, List[str]] = {}
    remaining: Dict[str, int] = {}
    ready: deque[str] = deque()

    for waiter_id, (deps, mode) in waits.items():
        uniq_deps = list(dict.fromkeys(deps))
        needed = 1 if mode == "any" else len(uniq_deps)
        for dep in uniq_deps:
            if dep not in waits:
                needed -= 1
                continue
            dependents.setdefault(dep, []).append(waiter_id)
        if needed > 0:
            remaining[waiter_id] = needed
        else:
            ready.append(waiter_id)

    while ready:
        resolved = ready.popleft()
        for peer in dependents.get(resolved, ()):
            needed = remaining.get(peer)
            if needed is None:
                continue
            if needed > 1:
                remaining[peer] = needed - 1
            else:
                remaining.pop(peer, None)
                ready.append(peer)

    if remaining:
        cycle_members = ", ".join(sorted(remaining.keys()))
        raise WaitCycleError(
            f"Cyclic wait detected involving: {cycle_members}. "
            "Cannot wait on peers who are waiting back on you."
        )


def resolve_task_dep_to_actor(
    target: str,
    task_owners: Dict[str, str],
) -> str:
    """Map `task:<id>` to its owning agent_id for cycle checks when owned."""
    if target.startswith("task:"):
        tid = target[len("task:") :]
        owner = task_owners.get(tid)
        if owner:
            return owner
    return target


def build_effective_wait_graph(
    existing_waits: Dict[str, Tuple[List[str], WaitMode]],
    proposed_actor: str,
    proposed_targets: Iterable[str],
    proposed_mode: WaitMode,
    task_owners: Dict[str, str],
) -> WaitGraph:
    """Construct actor-level wait graph combining existing waits + proposal."""
    graph: WaitGraph = {}
    for actor_id, (deps, mode) in existing_waits.items():
        mapped = [resolve_task_dep_to_actor(d, task_owners) for d in deps]
        graph[actor_id] = (mapped, mode)
    proposed_mapped = [
        resolve_task_dep_to_actor(d, task_owners) for d in proposed_targets
    ]
    graph[proposed_actor] = (proposed_mapped, proposed_mode)
    return graph
