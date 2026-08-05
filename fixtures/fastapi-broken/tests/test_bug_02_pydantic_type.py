from app.schemas import parse_order


def test_accepts_a_formatted_amount():
    # The checkout form posts amounts as decimal strings.
    order = parse_order({"user_id": 1, "total_cents": "19.99"})
    assert order.total_cents == 1999
