from app.db import db
from app.reports import events_for_session
from app.seed import seed


def test_session_events_come_back_within_the_statement_timeout():
    seed()
    db.reset_request()
    events = events_for_session("s-42")
    assert len(events) > 0
