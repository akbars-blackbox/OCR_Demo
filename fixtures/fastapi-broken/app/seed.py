"""Deterministic data for the seeded-bug reproductions."""

from __future__ import annotations

from .db import db


def seed(order_count: int = 40, event_count: int = 20_000) -> None:
    db.tables.clear()
    db.reset_request()

    db.create_table("users")
    db.create_table("orders")
    # `events.session_id` is deliberately *not* indexed — seeded bug 07.
    db.create_table("events", indexed_columns={"id"})

    for user_id in range(1, 6):
        db.insert("users", user_id, {"id": user_id, "name": f"user-{user_id}", "plan": "pro"})

    for order_id in range(1, order_count + 1):
        db.insert(
            "orders",
            order_id,
            {"id": order_id, "user_id": (order_id % 5) + 1, "total_cents": order_id * 100},
        )

    for event_id in range(1, event_count + 1):
        db.insert(
            "events",
            event_id,
            {"id": event_id, "session_id": f"s-{event_id % 97}", "kind": "click"},
        )
