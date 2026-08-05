"""Reporting handlers.

Seeded bugs 03, 06 and 07 live here. Do not fix them.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

from .db import db


async def fetch_summary(user_id: int) -> dict:
    await asyncio.sleep(0)
    return {"user_id": user_id, "orders": 3, "total_cents": 4200}


async def build_report(user_id: int) -> str:
    """SEEDED BUG 03 — missing await.

    `fetch_summary` is a coroutine function; calling it without `await` yields a
    coroutine object, and subscripting that raises.
    """
    summary = fetch_summary(user_id)
    return f"user {summary['user_id']} spent {summary['total_cents']}"


def token_is_expired(issued_at: datetime) -> bool:
    """SEEDED BUG 06 — timezone-naive datetime comparison.

    Tokens are issued with a UTC-aware timestamp, but the expiry check builds a
    naive `datetime.now()`, and Python refuses to compare the two.
    """
    expires_at = issued_at + timedelta(hours=1)
    return datetime.now() > expires_at


def issue_token() -> datetime:
    return datetime.now(timezone.utc)


def events_for_session(session_id: str) -> list[dict]:
    """SEEDED BUG 07 — missing index causing a timeout.

    `events.session_id` has no index, so this is a full scan of a large table
    and trips the statement timeout.
    """
    return db.find_by("events", "session_id", session_id)
