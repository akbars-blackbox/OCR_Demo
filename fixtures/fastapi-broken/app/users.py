"""User-facing handlers.

Seeded bugs 01, 04 and 05 live here. Do not fix them.
"""

from __future__ import annotations

from .db import db


def get_user_plan(payload: dict) -> str:
    """SEEDED BUG 01 — unhandled KeyError.

    `plan` is optional in the request body, but this reads it directly, so any
    request that omits it raises instead of falling back to the free tier.
    """
    user_id = payload["user_id"]
    plan = payload["plan"]
    return f"{user_id}:{plan}"


def order_totals_for_all_users() -> dict[int, int]:
    """SEEDED BUG 04 — N+1 query.

    One query to list the users, then one query per user inside the loop, and
    then one more per order inside *that* loop. The pool budget catches it.
    """
    users = db.find_by("users", "plan", "pro")
    totals: dict[int, int] = {}

    for user in users:
        orders = db.find_by("orders", "user_id", user["id"])
        total = 0
        for order in orders:
            fresh = db.get("orders", order["id"])
            total += fresh["total_cents"]
        totals[user["id"]] = total

    return totals


def collect_warnings(user_id: int, warnings: list[str] = []) -> list[str]:
    """SEEDED BUG 05 — mutable default argument.

    `warnings` is created once, at function-definition time, and shared by every
    caller that does not pass one. The list therefore accumulates across
    requests, and the duplicate check below eventually rejects a legitimate
    warning.
    """
    message = f"user {user_id} is over quota"
    if message in warnings:
        raise ValueError(f"duplicate warning for user {user_id} — state leaked between requests")
    warnings.append(message)
    return warnings
