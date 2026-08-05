import asyncio

from app.reports import build_report


def test_report_names_the_user():
    assert asyncio.run(build_report(3)) == "user 3 spent 4200"
