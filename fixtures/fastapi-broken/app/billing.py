"""Billing.

SEEDED BUG 08 — circular import (this half).

`billing` imports `invoices` at module scope, and `invoices` imports
`billing` at module scope. Whichever is imported first is still
partially initialised when the other tries to read a name off it, so the
import fails with "cannot import name ... from partially initialized module".
Do not fix.
"""

from __future__ import annotations

from .invoices import format_invoice

TAX_RATE = 0.2


def charge(user_id: int, cents: int) -> str:
    total = round(cents * (1 + TAX_RATE))
    return format_invoice(user_id, total)
