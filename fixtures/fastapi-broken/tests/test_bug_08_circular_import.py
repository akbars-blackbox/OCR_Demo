def test_charging_renders_an_invoice():
    from app.billing import charge

    assert charge(1, 1000) == "invoice for user 1: 1200 cents (incl. 20% tax)"
