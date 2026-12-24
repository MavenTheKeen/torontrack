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
    assert found["title"].startswith("Route 0 Route 0 has")
    assert found["chart"]["x"][:2] == ["Route 0 Route 0", "Route 1 Route 1"]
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
    assert same["no_effect"] and not found["no_effect"]
    # Too few event evenings yet: no finding.
    assert (
        findings.event_crowds(FakeConn([row(True, 4, 330, 0.08), row(False, 40, 240, 0.03)]))
        is None
    )


def test_countdown_accuracy_shows_how_late_each_line_runs_against_two_minutes():
    def row(route, lead, within, late, samples=5000, last=date(2026, 12, 20)):
        return {"route_id": route, "lead": lead, "samples": samples, "within_minute": within,
                "median_late": late, "first": date(2026, 12, 5), "last": last}  # fmt: skip

    rows = [row(r, lead, w, late) for r, late in (("1", 90), ("4", 12))
            for lead, w in ((10, 0.25), (5, 0.3), (2, 0.4))]  # fmt: skip
    found = findings.countdown_accuracy(FakeConn(rows))
    assert found["title"] == (
        "When the countdown says 2 minutes, a Line 1 train typically arrives 1.5 minutes "
        "later than that"
    )
    assert found["chart"]["x"] == ["Line 1", "Line 4"]
    assert found["chart"]["series"][0]["values"] == [1.5, 0.2]
    assert found["chart"]["highlight"] == 0
    assert "30,000 subway arrivals" in found["summary"]
    assert "40% at 2" in found["summary"]
    # Too few days or too few arrivals per line: no finding yet.
    short = [dict(r, last=date(2026, 12, 7)) for r in rows]
    assert findings.countdown_accuracy(FakeConn(short)) is None
    thin = [dict(r, samples=200) if r["route_id"] == "4" else r for r in rows]
    assert findings.countdown_accuracy(FakeConn(thin)) is None


def test_bus_bunching_ranks_routes_by_bunched_share():
    day = date(2026, 11, 1)
    routes = [
        {"route_id": str(n), "short_name": str(n), "long_name": f"Route {n}", "bunched": 100 - n,
         "headways": 1000, "share": (100 - n) / 1000, "first": day, "last": date(2026, 12, 1)}
        for n in range(25)
    ]  # fmt: skip
    found = findings.bus_bunching(FakeConn(routes))
    assert found["title"].startswith("Route 0 Route 0 bunches more than any other route: 10%")
    assert found["chart"]["x"][:2] == ["Route 0 Route 0", "Route 1 Route 1"]
    assert found["stat"]["value"] == "10%"
    assert findings.bus_bunching(FakeConn(routes[:5])) is None


def test_elevator_outages_names_the_station_with_the_most_hours():
    seen = datetime(2026, 10, 9, 12, tzinfo=UTC)
    rows = [{"station_name": f"Station {n}", "outages": 3, "hours": 100 - n, "first": seen}
            for n in range(25)]  # fmt: skip
    found = findings.elevator_outages(FakeConn(rows))
    assert found["title"] == (
        "Station 0 station's elevators were out of service longer than any other station's: "
        "100 hours"
    )
    assert found["period"][0] == date(2026, 10, 9)
    assert findings.elevator_outages(FakeConn(rows[:5])) is None


def test_rain_ttc_compares_wet_and_dry_weekdays():
    day, last = date(2026, 10, 13), date(2026, 12, 5)

    def row(wet, days, long_share, headway):
        return {"wet": wet, "days": days, "long_share": long_share, "bunched_share": 0.1,
                "headway": headway, "first": day, "last": last}  # fmt: skip

    found = findings.rain_ttc(FakeConn([row(False, 29, 0.072, 244), row(True, 10, 0.074, 251)]))
    assert found["title"].startswith("Rain barely changes TTC service")
    assert found["chart"]["series"][0]["values"] == [7.2, 7.4]
    assert "3% longer" in found["summary"]
    worse = findings.rain_ttc(FakeConn([row(False, 29, 0.07, 244), row(True, 10, 0.10, 300)]))
    assert worse["title"].startswith("Rain stretches TTC service")
    assert found["no_effect"] and not worse["no_effect"]
    assert findings.rain_ttc(FakeConn([row(False, 29, 0.07, 244), row(True, 4, 0.1, 250)])) is None


def test_weather_traffic_compares_trip_times_with_dry_weekdays():
    day, last = date(2026, 10, 13), date(2026, 12, 5)

    def row(kind, days, pace):
        return {"kind": kind, "days": days, "pace": pace, "first": day, "last": last}

    found = findings.weather_traffic(
        FakeConn([row("dry", 25, 0.95), row("rain", 8, 0.90), row("snow", 3, 0.80)])
    )
    assert found["title"] == "Buses and streetcars take 19% longer on snowy weekdays"
    assert found["chart"]["x"] == ["Dry weekdays", "Wet weekdays", "Snowy weekdays"]
    assert found["chart"]["series"][0]["values"] == [0, 5.6, 18.7]
    assert found["numbers"] == {"rain_longer_pct": 5.6, "snow_longer_pct": 18.7}
    same = findings.weather_traffic(FakeConn([row("dry", 25, 0.95), row("rain", 8, 0.951)]))
    assert same["title"] == "Buses and streetcars take about as long on wet weekdays as on dry ones"
    assert "took the same time as on 25 dry ones" in same["summary"]
    assert same["no_effect"] and not found["no_effect"]
    assert findings.weather_traffic(FakeConn([row("dry", 25, 0.95)])) is None
    assert findings.weather_traffic(FakeConn([row("dry", 5, 0.95), row("rain", 8, 0.9)])) is None


def test_comparisons_that_found_nothing_come_last(monkeypatch):
    def fixed(name, no_effect=None):
        result = {"id": name} if no_effect is None else {"id": name, "no_effect": no_effect}
        return lambda *args: result

    builders = ["countdown_accuracy", "snow_delays", "beach_rain", "bikeshare_rain",
                "ghost_routes", "bus_bunching", "elevator_outages", "collision_hotspots",
                "delay_causes", "potholes", "food_age", "event_crowds"]  # fmt: skip
    for name in builders:
        monkeypatch.setattr(findings, name, fixed(name))
    monkeypatch.setattr(findings, "weather_traffic", fixed("weather_traffic", False))
    monkeypatch.setattr(findings, "rain_ttc", fixed("rain_ttc", True))
    monkeypatch.setattr(findings, "event_traffic", fixed("event_traffic", True))
    order = [f["id"] for f in findings.all_findings(None, date(2026, 12, 24))]
    assert order[0] == "countdown_accuracy"
    assert order[-3:] == ["event_crowds", "rain_ttc", "event_traffic"]


def test_event_traffic_needs_ten_event_evenings():
    day, last = date(2026, 10, 13), date(2026, 12, 5)

    def row(event, days, pace):
        return {"event": event, "days": days, "pace": pace, "first": day, "last": last,
                "routes": 12}  # fmt: skip

    found = findings.event_traffic(FakeConn([row(False, 40, 0.9), row(True, 12, 0.8)]))
    assert found["title"].endswith("take 12% longer on event evenings")
    assert "the 12 routes" in found["summary"]
    assert findings.event_traffic(FakeConn([row(False, 40, 0.9), row(True, 9, 0.8)])) is None


def test_collision_hotspots_rank_intersections():
    rows = [
        {"a": "FINCH AVE W", "b": "WESTON RD", "n": 24, "walking_cycling": 6},
        {"a": "BLOOR ST W", "b": "DUFFERIN ST", "n": 20, "walking_cycling": 14},
    ]
    total = {"n": 9000, "wc": 4500, "wc_dark": 2250, "first": date(2016, 12, 3),
             "last": date(2026, 11, 30)}  # fmt: skip
    found = findings.collision_hotspots(FakeConn(rows, [total]), date(2026, 12, 7))
    assert found["title"].startswith("Finch Ave W and Weston Rd has had the most")
    assert found["stat"]["value"] == "50%"
    assert "50% of those happened in the dark" in found["summary"]
    assert found["chart"]["series"][0]["values"] == [24, 20]


def test_a_change_that_rounds_to_zero_has_no_sign():
    assert findings._signed(-0.04, 1) == "0" and findings._signed(0.3) == "0"
    assert findings._signed(-0.4, 1) == "-0.4" and findings._signed(26.2) == "+26"
