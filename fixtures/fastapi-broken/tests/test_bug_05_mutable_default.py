from app.users import collect_warnings


def test_each_request_starts_with_an_empty_warning_list():
    first = collect_warnings(1)
    assert first == ["user 1 is over quota"]

    # A second request for the same user is a separate request.
    second = collect_warnings(1)
    assert second == ["user 1 is over quota"]
