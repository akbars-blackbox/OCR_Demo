"""The FastAPI surface.

Every handler here is a thin wrapper over the module holding the seeded bug, so
the app is a real, runnable service and the bugs are reachable over HTTP as
well as from the tests.
"""

from __future__ import annotations

from fastapi import FastAPI

from .db import db
from .reports import build_report, events_for_session, issue_token, token_is_expired
from .schemas import parse_order
from .seed import seed
from .users import collect_warnings, get_user_plan, order_totals_for_all_users

app = FastAPI(title="taskflow-broken")


@app.on_event("startup")
def _startup() -> None:
    seed()


@app.post("/users/plan")
def read_plan(payload: dict) -> dict:
    db.reset_request()
    return {"plan": get_user_plan(payload)}


@app.post("/orders")
def create_order(payload: dict) -> dict:
    db.reset_request()
    return parse_order(payload).model_dump()


@app.get("/reports/{user_id}")
async def report(user_id: int) -> dict:
    db.reset_request()
    return {"report": await build_report(user_id)}


@app.get("/orders/totals")
def totals() -> dict:
    db.reset_request()
    return {"totals": order_totals_for_all_users()}


@app.get("/warnings/{user_id}")
def warnings(user_id: int) -> dict:
    db.reset_request()
    return {"warnings": collect_warnings(user_id)}


@app.get("/tokens/expired")
def expired() -> dict:
    db.reset_request()
    return {"expired": token_is_expired(issue_token())}


@app.get("/sessions/{session_id}/events")
def session_events(session_id: str) -> dict:
    db.reset_request()
    return {"events": len(events_for_session(session_id))}
