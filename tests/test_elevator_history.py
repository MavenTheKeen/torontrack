"""Elevator and escalator downtime by station over the last 30 days."""

from datetime import UTC, datetime, timedelta

from transit.web import queries

NOW = datetime(2026, 12, 1, 12, tzinfo=UTC)


class FakeConn:
    def __init__(self, rows):
        self.rows = rows

    def execute(self, sql, params=None):
        return type("R", (), {"fetchall": lambda _: self.rows})()


def outage(station, kind, text, start_hours_ago, hours=None):
    begin = NOW - timedelta(hours=start_hours_ago)
    end = None if hours is None else begin + timedelta(hours=hours)
    return {
        "station_key": station, "station_name": station.title(), "device_type": kind,
        "header_text": text, "first_seen_at": begin, "resolved_at": end, "active": end is None,
    }  # fmt: skip


def test_overlapping_alerts_count_once_and_old_outages_are_clipped():
    rows = [
        outage("a", "elevator", "A: lift 1", 50, 10),
        outage("a", "elevator", "A: lift 1", 45, 10),  # Overlaps the first: 15 h in all.
        outage("a", "elevator", "A: lift 2", 5),  # Still out: 5 h so far.
        outage("a", "escalator", "A: stairs", 3, 2),
        outage("b", "elevator", "B: lift", 40 * 24, 11 * 24),  # Only 1 day in the window.
        outage("c", "escalator", "C: stairs", 4, 4),
    ]
    history = queries.elevator_history(FakeConn(rows), NOW)
    assert history["days"] == 30
    fields = ("station_key", "elevator_hours", "escalator_hours", "devices", "elevator_rank")
    assert [tuple(s[f] for f in fields) for s in history["stations"]] == [
        ("b", 24, 0, 1, 1),
        ("a", 20, 2, 3, 2),
        ("c", 0, 4, 1, None),
    ]
