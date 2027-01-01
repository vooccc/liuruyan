"""Directed peer contact graph and two-tier FIFO mailboxes.

Key properties:
- Explicit contact graph: peers only message connected endpoints (defaults to
  full mesh inside a room, or custom topology for restricted roles/games).
- Two-tier urgency: `urgent=True` schedules a wake; `urgent=False` buffers
  silently until the recipient naturally wakes (cuts redundant LLM wakes).
- Crash-safe requeue: `requeue_front()` puts uncheckpointed claimed messages
  back at the head of the queue in exact original order.
"""

from __future__ import annotations

from collections import deque
from typing import Any, Deque, Dict, Iterable, List, Optional, Set

from .models import CollabMessage, SYSTEM_ENDPOINT, USER_ENDPOINT


class MailboxError(ValueError):
    """Raised on invalid mailbox operations or disconnected peers."""


class MailboxHub:
    """In-memory peer mailboxes with contact graph and urgency inspection."""

    def __init__(self) -> None:
        self._queues: Dict[str, Deque[CollabMessage]] = {}
        self._contacts: Dict[str, Set[str]] = {}
        # Reserved endpoints always exist in contact graph
        self._contacts[USER_ENDPOINT] = set()
        self._contacts[SYSTEM_ENDPOINT] = set()

    def add_member(self, member_id: str) -> None:
        if member_id not in self._queues:
            self._queues[member_id] = deque()
        if member_id not in self._contacts:
            self._contacts[member_id] = set()
        # System can always deliver control notices to any member
        self._contacts[SYSTEM_ENDPOINT].add(member_id)
        self._contacts[member_id].add(SYSTEM_ENDPOINT)

    def connect(self, a: str, b: str) -> None:
        if a not in self._contacts or b not in self._contacts:
            raise MailboxError(f"Unknown mailbox endpoint: {a!r} <-> {b!r}")
        if a == b:
            return
        self._contacts[a].add(b)
        self._contacts[b].add(a)

    def connect_mesh(self, member_ids: Iterable[str]) -> None:
        ids = list(member_ids)
        for mid in ids:
            self.add_member(mid)
        for i, a in enumerate(ids):
            for b in ids[i + 1 :]:
                self.connect(a, b)

    def connected(self, a: str, b: str) -> bool:
        if a == b:
            return True
        if a in (SYSTEM_ENDPOINT, USER_ENDPOINT) or b in (SYSTEM_ENDPOINT, USER_ENDPOINT):
            # System & user bypass peer-to-peer isolation when delivering inbound
            if a == SYSTEM_ENDPOINT or a == USER_ENDPOINT:
                return b in self._queues
            return b in self._contacts.get(a, set())
        return b in self._contacts.get(a, set())

    def contacts(self, member_id: str) -> List[str]:
        return sorted(
            peer
            for peer in self._contacts.get(member_id, set())
            if peer not in (SYSTEM_ENDPOINT, USER_ENDPOINT)
        )

    def enqueue(self, msg: CollabMessage) -> None:
        if msg.to_id not in self._queues:
            raise MailboxError(f"Unknown recipient mailbox: {msg.to_id!r}")
        if msg.from_id not in (SYSTEM_ENDPOINT, USER_ENDPOINT):
            if not self.connected(msg.from_id, msg.to_id):
                raise MailboxError(
                    f"Member {msg.from_id!r} is not connected to {msg.to_id!r}"
                )
        self._queues[msg.to_id].append(msg)

    def pending_count(self, member_id: str) -> int:
        return len(self._queues.get(member_id, ()))

    def has_urgent(self, member_id: str) -> bool:
        q = self._queues.get(member_id)
        return bool(q and any(m.urgent for m in q))

    def oldest_urgent_ts(self, member_id: str) -> Optional[float]:
        q = self._queues.get(member_id)
        if not q:
            return None
        for m in q:
            if m.urgent:
                return m.timestamp
        return None

    def peek(self, member_id: str) -> List[CollabMessage]:
        return list(self._queues.get(member_id, ()))

    def drain(self, member_id: str) -> List[CollabMessage]:
        q = self._queues.get(member_id)
        if not q:
            return []
        drained = list(q)
        q.clear()
        return drained

    def requeue_front(self, member_id: str, messages: List[CollabMessage]) -> None:
        if not messages:
            return
        q = self._queues.get(member_id)
        if q is None:
            raise MailboxError(f"Unknown recipient mailbox: {member_id!r}")
        existing_ids = {m.id for m in q}
        for msg in reversed(messages):
            if msg.id not in existing_ids:
                q.appendleft(msg)
                existing_ids.add(msg.id)

    def drop_transient_only(self, member_id: str) -> int:
        """If a member's queue holds ONLY transient system notices, drop them."""
        q = self._queues.get(member_id)
        if not q:
            return 0
        if all(m.transient for m in q):
            count = len(q)
            q.clear()
            return count
        return 0

    def demote_matching_urgent(
        self,
        member_id: str,
        predicate: Any,
    ) -> int:
        """Demote matching urgent messages to urgent=False without dropping them."""
        q = self._queues.get(member_id)
        if not q:
            return 0
        demoted = 0
        for msg in q:
            if msg.urgent and predicate(msg):
                msg.urgent = False
                demoted += 1
        return demoted

    def snapshot(self) -> Dict[str, Any]:
        return {
            "queues": {
                mid: [m.to_dict() for m in q] for mid, q in self._queues.items()
            },
            "contacts": {
                mid: sorted(peers)
                for mid, peers in self._contacts.items()
                if mid not in (SYSTEM_ENDPOINT, USER_ENDPOINT)
            },
        }

    def hydrate(self, data: Optional[Dict[str, Any]]) -> None:
        if not isinstance(data, dict):
            return
        raw_queues = data.get("queues") or {}
        for mid, items in raw_queues.items():
            self.add_member(str(mid))
            self._queues[str(mid)] = deque(
                CollabMessage.from_dict(item) for item in (items or [])
            )
        raw_contacts = data.get("contacts") or {}
        for mid, peers in raw_contacts.items():
            self.add_member(str(mid))
            for peer in peers or []:
                if peer in self._contacts:
                    self.connect(str(mid), str(peer))
