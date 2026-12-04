"""Findings computed from stored data: checked on synthetic weather and Bike Share days."""

from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from transit import findings
from transit.db import connect

TORONTO = ZoneInfo("America/Toronto")
NOW = datetime(2026, 11, 12, 15, 0, tzinfo=UTC)


def seed(conn, days: int = 120) -> None:
    """Alternate cold (high 2 °C) and warm (high 27 °C) days; every other pair is wet. Wet
    days have exactly 25% fewer trips than dry days at the same temperature."""
    response = conn.execute(
        """INSERT INTO raw.weather_responses (fetched_at, url, payload)
           VALUES (now(), 'test', '{}') RETURNING response_id"""
    ).fetchone()["response_id"]
    start = date(2025, 4, 1)  # No daylight-saving change in the 120 days.
    with conn.cursor() as cur:
        for i in range(days):
            day = start + timedelta(days=i)
            temp = 2 if i % 2 else 27
            wet = (i // 2) % 2 == 1
            midnight = datetime(day.year, day.month, day.day, tzinfo=TORONTO)
            for hour in range(24):
                cur.execute(
                    """INSERT INTO normalized.weather_hourly (climate_id, observed_at,
                           station_name, temp_c, precip_mm, response_id)
                       VALUES ('6158355', %s, 'TORONTO CITY', %s, %s, %s)""",
                    (
                        midnight.astimezone(UTC) + timedelta(hours=hour),
                        temp,
                        0.1 if wet else 0,
                        response,
                    ),
                )
            trips = (1000 if temp == 2 else 3000) * (0.75 if wet else 1)
            cur.execute(
                """INSERT INTO normalized.bikeshare_trip_station_days (trip_date, station_id,
                       departures, arrivals, member_departures, ebike_departures, round_trips)
                   VALUES (%s, '1', %s, 0, 0, 0, 0)""",
                (day, int(trips)),
            )


@pytest.mark.integration
def test_bikeshare_rain_compares_like_with_like(settings):
    with connect(settings.database_url) as conn:
        conn.execute("TRUNCATE normalized.weather_hourly, raw.weather_responses CASCADE")
        conn.execute("TRUNCATE normalized.bikeshare_trip_station_days")
        seed(conn)
        found = findings.bikeshare_rain(conn)
        assert found["title"] == "A wet day costs Bike Share about 25% of its trips"
        assert "3.0 times the trips" in found["summary"]
        dry, wet = found["chart"]["series"]
        assert found["chart"]["x"][0] == "0 to 5" and dry["values"][0] == 1000
        assert wet["values"][-1] == 2250
        # No delay log, 311 or inspections: those findings are left out, not shown empty.
        listed = findings.all_findings(conn, NOW.date())
    assert [f["id"] for f in listed] == ["bikeshare-weather"]

    from fastapi.testclient import TestClient

    from transit.config import Settings
    from transit.web.app import create_app

    client = TestClient(create_app(Settings(settings.database_url), clock=lambda: NOW))
    body = client.get("/api/findings").json()
    assert [f["id"] for f in body["findings"]] == ["bikeshare-weather"]


class FakeConn:
    def __init__(self, *results):
        self.results = list(results)

    def execute(self, sql, params=None):
        rows = self.results.pop(0)
        return type("R", (), {"fetchall": lambda _: rows, "fetchone": lambda _: rows[0]})()


def test_ghost_routes_ranks_the_share_not_seen():
    day = date(2026, 11, 1)
    routes = [
        {"route_id": str(n), "short_name": str(n), "long_name": f"Route {n}", "days": 30,
         "missing": 0.5 - n / 100, "empty_hours": n, "first": day, "last": date(2026, 11, 30)}
        for n in range(25)
    ]  # fmt: skip
    found = findings.ghost_routes(FakeConn(routes, [{"missing": 0.07}]))
    assert found["title"].startswith("The 0 Route 0 has")
    assert found["chart"]["x"][:2] == ["0 Route 0", "1 Route 1"]
    assert found["chart"]["series"][0]["values"][:2] == [50, 49]
    assert "7% across all routes" in found["summary"]
    assert found["period"] == [day, date(2026, 11, 30)]
    assert findings.ghost_routes(FakeConn(routes[:5], [{"missing": 0.07}])) is None


def test_event_crowds_compares_event_evenings_once_there_are_enough():
    day = date(2026, 12, 1)

    def row(crowd, nights, median, long_share):
        return {"crowd": crowd, "gaps": 500, "nights": nights, "median": median,
                "long_share": long_share, "first": day, "last": date(2027, 1, 30)}  # fmt: skip

    found = findings.event_crowds(FakeConn([row(True, 12, 330, 0.08), row(False, 40, 240, 0.03)]))
    assert (
        found["title"]
        == "Line 1 downtown gaps are 1.5 min longer when arena and stadium crowds leave"
    )
    assert found["chart"]["series"][0]["values"] == [4.0, 5.5]
    assert "8% of the total against 3%" in found["summary"]
    same = findings.event_crowds(FakeConn([row(True, 12, 250, 0.03), row(False, 40, 240, 0.03)]))
    assert same["title"].endswith("runs about as usual when arena and stadium crowds leave")
    # Too few event evenings yet: no finding.
    assert (
        findings.event_crowds(FakeConn([row(True, 4, 330, 0.08), row(False, 40, 240, 0.03)]))
        is None
    )


def test_countdown_accuracy_needs_enough_arrivals_at_each_lead():
    day = date(2026, 12, 5)

    def row(lead, within, late=0.2, samples=5000):
        return {"lead": lead, "samples": samples, "within_minute": within, "late": late,
                "median_off": 30, "first": day, "last": date(2026, 12, 20)}  # fmt: skip

    found = findings.countdown_accuracy(FakeConn([row(10, 0.55), row(5, 0.78), row(2, 0.93)]))
    assert found["title"].endswith("within a minute of that 78% of the time")
    assert found["chart"]["series"][0]["values"] == [55, 78, 93]
    assert "15,000 subway arrivals" in found["summary"]
    few = [row(10, 0.55), row(5, 0.78, samples=200), row(2, 0.93)]
    assert findings.countdown_accuracy(FakeConn(few)) is None
