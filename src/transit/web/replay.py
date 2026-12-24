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
RECENT_LINES = ("1", "2")
KEEP_DAYS = 90  # The events' retention (TTC_EVENT_RETENTION_DAYS).


def window(day: date, start_hour: int) -> tuple[datetime, datetime]:
    midnight = datetime.combine(day, time(), TORONTO)
    start = midnight + timedelta(hours=start_hour)
    return start, start + timedelta(hours=HOURS)


def recent(conn, version: str, day: date, now: datetime) -> dict:
    """The past hour's arrivals on Lines 1 and 2, all that the page's forecast works from
    (static/js/subway-forecast.mjs): [train, station, second of the service day] in time
    order, with stations counted from 0 in the direction of travel."""
    midnight = datetime.combine(day, time(), TORONTO)
    places, stations, arrivals = {}, {}, {}
    for line in RECENT_LINES:
        try:
            found = queries.line_stations(conn, version, line)
        except queries.NotFound:  # Not in this schedule: the page then shows no forecast.
            found = []
        stations[line] = [s["key"] for s in found]
        for direction in (0, 1):
            key = f"{line}{direction}"
            arrivals[key] = []
            for i, s in enumerate(found):
                if direction in s["platforms"]:
                    place = i if direction == 0 else len(found) - 1 - i
                    places[(key, s["platforms"][direction]["stop_id"])] = place
    rows = conn.execute(
        """SELECT route_id, direction_id, train_id, stop_id, predicted_arrival
           FROM normalized.ttc_train_stop_events
           WHERE route_id = ANY(%s) AND service_date = %s AND passed_at IS NOT NULL
             AND predicted_arrival >= %s AND predicted_arrival <= %s
           ORDER BY predicted_arrival, train_id, stop_id""",
        (list(RECENT_LINES), day, now - timedelta(hours=1), now),
    ).fetchall()
    for r in rows:
        key = f"{r['route_id']}{r['direction_id']}"
        if (place := places.get((key, r["stop_id"]))) is not None:
            second = round((r["predicted_arrival"] - midnight).total_seconds())
            arrivals[key].append([r["train_id"], place, second])
    return {
        "day": day.isoformat(),
        "midnight": int(midnight.timestamp()),
        "stations": stations,
        "arrivals": arrivals,
    }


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
