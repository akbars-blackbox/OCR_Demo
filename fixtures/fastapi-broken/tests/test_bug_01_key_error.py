from app.users import get_user_plan


def test_plan_defaults_when_not_supplied():
    # `plan` is optional in the API contract; a client that omits it should
    # land on the free tier.
    assert get_user_plan({"user_id": 7}) == "7:free"
