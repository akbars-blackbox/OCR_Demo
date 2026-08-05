"""Request/response models.

Seeded bug 02 lives here. Do not fix it.
"""

from __future__ import annotations

from pydantic import BaseModel


class CreateOrder(BaseModel):
    """SEEDED BUG 02 — wrong Pydantic type.

    `total_cents` is declared as `int`, but the front end sends a formatted
    decimal string like "19.99". Pydantic v2 will coerce "1999" but not
    "19.99", so every real request fails validation.
    """

    user_id: int
    total_cents: int
    currency: str = "usd"


def parse_order(payload: dict) -> CreateOrder:
    return CreateOrder(**payload)
