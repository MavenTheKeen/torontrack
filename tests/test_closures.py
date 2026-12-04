from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from tests.ttc_helpers import T0, alert_feed, static_zip
from transit.db import connect
from transit.ttc import static_gtfs, store
from transit.web import closures
from transit.web.app import create_app

NOW = datetime(2026, 12, 4, 15, 0, tzinfo=UTC)
CRLF = "\r\n"


def closure(**changes):
    return {
        "uid": "alerts_subway-1-1@torontrack",
        "start": NOW + timedelta(days=1),
        "end": NOW + timedelta(days=2),
        "lines": ["1"],
        "effect": "NO_SERVICE",
        "summary": "Line 1: No service between Bloor-Yonge and Osgoode, for planned track work",
        "description": None,
        "url": None,
        **changes,
    }


def test_the_feed_is_a_valid_calendar_with_folded_lines_and_escaped_text():
    text = closures.ics([closure()], NOW, "https://example.test")
    assert text.startswith("BEGIN:VCALENDAR" + CRLF)
    assert text.endswith("END:VCALENDAR" + CRLF)
    assert all(len(line.encode()) <= 75 for line in text.split(CRLF))
    unfolded = text.replace(CRLF + " ", "")
    assert "SUMMARY:Line 1: No service" in unfolded
    assert "DTSTART:20261205T150000Z" in unfolded
    assert "Bloor-Yonge and Osgoode\\, for planned track work" in unfolded
    assert "URL:https://example.test" in unfolded


@pytest.mark.integration
def test_only_planned_closures_are_listed(settings):
    soon, later = T0 + timedelta(days=1), T0 + timedelta(days=1, hours=8)
    payload = alert_feed(
        T0,
        [
            # Published a day ahead: planned.
            {
                "id": "1",
                "effect": "NO_SERVICE",
                "routes": ["1"],
                "start": soon,
                "end": later,
                "text": "Line 1: No service between Bloor-Yonge and Osgoode",
            },
            # Began as it was reported: an incident.
            {
                "id": "2",
                "effect": "NO_SERVICE",
                "routes": ["2"],
                "start": T0,
                "end": later,
                "text": "Line 2: No service due to a fire",
            },
            # Delays are not closures.
            {
                "id": "3",
                "effect": "SIGNIFICANT_DELAYS",
                "routes": ["1"],
                "start": soon,
                "end": later,
                "text": "Line 1: Delays",
            },
        ],
    )
    with connect(settings.database_url) as conn:
        static_gtfs.load(conn, static_gtfs.parse(static_zip()), "test://gtfs", T0)
        snapshot_id, _ = store.store_snapshot(conn, "alerts_subway", "test://", payload, T0)
        store.normalize_snapshot(conn, snapshot_id)
        found = closures.planned(conn, T0)
    assert [c["uid"].split("-")[1] for c in found] == ["1"]
    client = TestClient(create_app(settings, clock=lambda: T0))
    response = client.get("/calendar/closures.ics")
    assert response.headers["content-type"].startswith("text/calendar")
    assert "Line 1: No service" in response.text.replace(CRLF + " ", "")
