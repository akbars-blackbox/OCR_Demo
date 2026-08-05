"""Invoice rendering.

SEEDED BUG 08 — circular import (the other half). See `billing.py`.
Do not fix.
"""

from __future__ import annotations

from .billing import TAX_RATE


def format_invoice(user_id: int, total_cents: int) -> str:
    return f"invoice for user {user_id}: {total_cents} cents (incl. {TAX_RATE:.0%} tax)"
