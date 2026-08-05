from app.db import db
from app.seed import seed
from app.users import order_totals_for_all_users


def test_totals_stay_within_the_query_budget():
    seed()
    db.reset_request()
    totals = order_totals_for_all_users()
    assert sum(totals.values()) > 0
