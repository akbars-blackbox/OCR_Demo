from app.reports import issue_token, token_is_expired


def test_a_freshly_issued_token_is_not_expired():
    assert token_is_expired(issue_token()) is False
