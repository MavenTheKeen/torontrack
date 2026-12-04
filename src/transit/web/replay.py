"""Day replay: every subway train's measured arrivals on one line, direction and three
hours of a past or current service day, for the time-distance chart on #/replay.

An arrival is a visit the train completed (passed_at set), at its final predicted time,
as the reliability measurements use. Stations are in the line's direction-0 order for
both directions, so a chart reads the same way either way.
"""

from datetime import date, datetime, time, timedelta

from transit.ttc.realtime import TORONTO
from transit.web import queries

HOURS = 3
# Service hours a window may start at: 4 a.m. to 1 a.m. the next morning.
FIRST_HOUR, LAST_HOUR = 4, 25
KEEP_DAYS = 90  # The events' retention (TTC_EVENT_RETENTION_DAYS).


def window(day: date, start_hour: int) -> tuple[datetime, datetime]:
    midnight = datetime.combine(day, time(), TORONTO)
    start = midnight + timedelta(hours=start_hour)
    return start, start + timedelta(hours=HOURS)


def replay(conn, version: str, line: str, day: date, direction: int, start_hour: int) -> dict:
    stations = queries.line_stations(conn, version, line)
    index = {
        s["platforms"][direction]["stop_id"]: i
        for i, s in enumerate(stations)
        if direction in s["platforms"]
    }
    start, end = window(day, start_hour)
    rows = conn.execute(
        """SELECT train_id, stop_id, predicted_arrival
           FROM normalized.ttc_train_stop_events
           WHERE route_id = %s AND direction_id = %s AND service_date = %s
             AND passed_at IS NOT NULL
             AND predicted_arrival >= %s AND predicted_arrival < %s
           ORDER BY train_id, predicted_arrival""",
        (line, direction, day, start, end),
    ).fetchall()
    trains: dict[str, list] = {}
    for r in rows:
        if r["stop_id"] in index:
            trains.setdefault(r["train_id"], []).append(
                [index[r["stop_id"]], int(r["predicted_arrival"].timestamp())]
            )
    return {
        "line": line,
        "day": day.isoformat(),
        "direction": direction,
        "start": start,
        "end": end,
        "stations": [{"key": s["key"], "name": s["name"]} for s in stations],
        "trains": [{"id": train, "arrivals": points} for train, points in sorted(trains.items())],
    }
