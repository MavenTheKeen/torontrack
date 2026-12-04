"""The year in Toronto transit and city data (#/wrapped): one card per highlight.

Each card is built on its own, so a source with no data for the year (or a table not built
yet) leaves out its card instead of the page. Live collection began on 2026-10-09; cards
from it say so. Published datasets cover what the source has published so far: Bike Share
trips run some months behind, TTC's delay log a month or so.
"""

from __future__ import annotations

import logging
from datetime import date, datetime

from transit.web import pipeline, queries

log = logging.getLogger(__name__)
LINES = ("1", "2", "4", "5", "6")


def _fmt(n: float) -> str:
    return f"{round(n):,}"


def _day(d: date, long: bool = False) -> str:
    return f"{d:%B} {d.day}" if long else f"{d:%b} {d.day}"


def _span(first: date, last: date) -> str:
    return _day(first) if first == last else f"{_day(first)} to {_day(last)}"


def records(conn, year: int) -> dict | None:
    totals = pipeline.data_totals(conn)
    rows = sum(totals["rows"].values())
    for _, _, sql in pipeline.SUMMED:
        rows += conn.execute(sql).fetchone()["n"]
    since = totals["collecting_since"]
    return {
        "id": "records",
        "kicker": "This site",
        "number": _fmt(rows),
        "text": "records of transit and city data collected, measured and loaded",
        "detail": f"Live collection since {_day(since, long=True)}." if since else None,
    }


def subway_lines(conn, year: int) -> list[dict]:
    rows = conn.execute(
        """SELECT route_id, sum(regular_headways)::float / nullif(sum(compared_headways), 0)
                  AS regular, sum(compared_headways) AS gaps,
                  min(service_date) AS first, max(service_date) AS last
           FROM analytics.ttc_headway_reliability_hourly
           WHERE extract(year FROM service_date) = %s AND route_id = ANY(%s)
           GROUP BY 1 HAVING sum(compared_headways) >= 1000 ORDER BY 2 DESC""",
        (year, list(LINES)),
    ).fetchall()
    if len(rows) < 2:
        return []
    best, worst = rows[0], rows[-1]
    period = _span(min(r["first"] for r in rows), max(r["last"] for r in rows))
    return [
        {
            "id": "best-line",
            "kicker": "Most regular subway line",
            "number": f"Line {best['route_id']}",
            "text": f"{round(100 * best['regular'])}% of gaps between trains were regular",
            "detail": f"Within 1.5 times the scheduled gap, {period}, "
            f"from {_fmt(best['gaps'])} measured gaps.",
        },
        {
            "id": "worst-line",
            "kicker": "Least regular subway line",
            "number": f"Line {worst['route_id']}",
            "text": f"{round(100 * worst['regular'])}% of gaps between trains were regular",
            "detail": f"{period}, from {_fmt(worst['gaps'])} measured gaps.",
        },
    ]


def worst_day(conn, year: int) -> dict | None:
    row = conn.execute(
        """SELECT service_date, route_id, sum(long_gaps) AS long_gaps
           FROM analytics.ttc_headway_reliability_hourly
           WHERE extract(year FROM service_date) = %s AND route_id = ANY(%s)
           GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 1""",
        (year, list(LINES)),
    ).fetchone()
    if not row or not row["long_gaps"]:
        return None
    return {
        "id": "worst-day",
        "kicker": "Roughest day on the subway",
        "number": _day(row["service_date"]),
        "text": f"Line {row['route_id']} had {_fmt(row['long_gaps'])} long gaps between trains",
        "detail": "A long gap is over twice the scheduled one and at least 5 minutes over it.",
    }


def delay_cause(conn, year: int) -> dict | None:
    rows = conn.execute(
        """SELECT coalesce(c.description, d.code, 'No code') AS cause,
                  sum(d.min_delay) AS minutes, max(d.delay_at) AS last
           FROM normalized.ttc_official_delays d
           LEFT JOIN normalized.ttc_delay_codes c USING (code)
           WHERE d.min_delay > 0
             AND extract(year FROM d.delay_at AT TIME ZONE 'America/Toronto') = %s
           GROUP BY 1 ORDER BY 2 DESC""",
        (year,),
    ).fetchall()
    if not rows:
        return None
    total = sum(r["minutes"] for r in rows)
    lead = rows[0]
    through = max(r["last"] for r in rows)
    return {
        "id": "delay-cause",
        "kicker": "Subway delay, by TTC's own log",
        "number": f"{_fmt(total / 60)} hours",
        "text": f"of delay logged; the top cause was {lead['cause'].lower()}",
        "detail": f"{round(100 * lead['minutes'] / total)}% of the minutes. Log through "
        f"{_day(through, long=True)}.",
    }


def ghost_buses(conn, year: int) -> dict | None:
    row = conn.execute(
        """SELECT sum(scheduled_trips * (1 - delivered)) AS missing,
                  sum(scheduled_trips) AS scheduled, min(service_date) AS first,
                  max(service_date) AS last
           FROM analytics.ttc_surface_delivery_daily
           WHERE stops >= 3 AND extract(year FROM service_date) = %s""",
        (year,),
    ).fetchone()
    if not row or not row["scheduled"]:
        return None
    return {
        "id": "ghost-buses",
        "kicker": "Ghost buses and streetcars",
        "number": _fmt(row["missing"]),
        "text": "scheduled trips never showed up on the live vehicle feed",
        "detail": f"{round(100 * float(row['missing']) / float(row['scheduled']))}% of "
        f"scheduled service, {_span(row['first'], row['last'])}. A tracker switched off "
        "looks the same as a cancelled trip.",
    }


def elevators(conn, year: int, now: datetime) -> dict | None:
    start = datetime(year, 1, 1, tzinfo=now.tzinfo)
    history = queries.elevator_history(conn, now, since=start)
    stations = [s for s in history["stations"] if s["elevator_hours"]]
    if not stations:
        return None
    top = stations[0]
    return {
        "id": "elevators",
        "kicker": "Most elevator downtime",
        "number": top["station_name"],
        "text": f"elevators out of service for {_fmt(top['elevator_hours'])} hours",
        "detail": "From TTC accessibility alerts since collection began; several elevators "
        "at a station add up.",
    }


def bike_share(conn, year: int) -> list[dict]:
    total = conn.execute(
        """SELECT sum(departures) AS trips, max(trip_date) AS last
           FROM normalized.bikeshare_trip_station_days
           WHERE extract(year FROM trip_date) = %s""",
        (year,),
    ).fetchone()
    if not total or not total["trips"]:
        return []
    dock = conn.execute(
        """WITH names AS (SELECT DISTINCT ON (station_id) station_id, name
                          FROM normalized.station_versions
                          ORDER BY station_id, station_version_id DESC)
           SELECT d.station_id, n.name, sum(d.departures + d.arrivals) AS trips
           FROM normalized.bikeshare_trip_station_days d LEFT JOIN names n USING (station_id)
           WHERE extract(year FROM d.trip_date) = %s
           GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 1""",
        (year,),
    ).fetchone()
    day = conn.execute(
        """SELECT trip_date, sum(departures) AS trips FROM normalized.bikeshare_trip_station_days
           WHERE extract(year FROM trip_date) = %s GROUP BY 1 ORDER BY 2 DESC LIMIT 1""",
        (year,),
    ).fetchone()
    cards = [
        {
            "id": "bike-trips",
            "kicker": "Bike Share",
            "number": _fmt(total["trips"]),
            "text": "trips taken",
            "detail": f"Through {_day(total['last'], long=True)}, as far as Bike Share "
            f"Toronto has published. Busiest day: {_day(day['trip_date'], long=True)}, "
            f"{_fmt(day['trips'])} trips.",
        }
    ]
    if dock and dock["name"]:
        cards.append(
            {
                "id": "bike-dock",
                "kicker": "Busiest Bike Share dock",
                "number": dock["name"],
                "text": f"{_fmt(dock['trips'])} trips started or ended here",
                "detail": None,
            }
        )
    return cards


def service_requests(conn, year: int) -> dict | None:
    rows = conn.execute(
        """SELECT request_type, sum(requests) AS n, max(day) AS last
           FROM normalized.service_requests_daily WHERE extract(year FROM day) = %s
           GROUP BY 1 ORDER BY 2 DESC""",
        (year,),
    ).fetchall()
    if not rows:
        return None
    return {
        "id": "requests",
        "kicker": "311",
        "number": _fmt(sum(r["n"] for r in rows)),
        "text": f"service requests; the most common was {rows[0]['request_type'].lower()}",
        "detail": f"Through {_day(max(r['last'] for r in rows), long=True)}.",
    }


def food(conn, year: int) -> dict | None:
    row = conn.execute(
        """SELECT count(*) AS n, count(*) FILTER (WHERE status = 'Pass') AS passed
           FROM normalized.food_inspections WHERE extract(year FROM inspected_on) = %s""",
        (year,),
    ).fetchone()
    if not row or not row["n"]:
        return None
    return {
        "id": "food",
        "kicker": "DineSafe",
        "number": _fmt(row["n"]),
        "text": "food safety inspections",
        "detail": f"{round(100 * row['passed'] / row['n'])}% ended in a pass.",
    }


def weather(conn, year: int) -> list[dict]:
    rows = conn.execute(
        """(SELECT 'cold' AS kind, observed_at, temp_c AS value FROM normalized.weather_hourly
            WHERE extract(year FROM observed_at) = %(y)s AND temp_c IS NOT NULL
            ORDER BY temp_c LIMIT 1)
           UNION ALL
           (SELECT 'hot', observed_at, coalesce(humidex, temp_c) FROM normalized.weather_hourly
            WHERE extract(year FROM observed_at) = %(y)s AND temp_c IS NOT NULL
            ORDER BY coalesce(humidex, temp_c) DESC LIMIT 1)""",
        {"y": year},
    ).fetchall()
    found = {r["kind"]: r for r in rows}
    if len(found) < 2:
        return []
    cold, hot = found["cold"], found["hot"]
    return [
        {
            "id": "weather",
            "kicker": "Weather downtown",
            "number": f"{cold['value']:.0f} to {hot['value']:.0f} °C",
            "text": f"from the coldest hour ({_day(cold['observed_at'])}) to the hottest "
            f"({_day(hot['observed_at'])})",
            "detail": "The hottest counts the humidex where reported.",
        }
    ]


def year_wrapped(conn, year: int, now: datetime) -> dict:
    cards: list[dict] = []
    for build in (
        lambda: records(conn, year),
        lambda: subway_lines(conn, year),
        lambda: worst_day(conn, year),
        lambda: delay_cause(conn, year),
        lambda: ghost_buses(conn, year),
        lambda: elevators(conn, year, now),
        lambda: bike_share(conn, year),
        lambda: service_requests(conn, year),
        lambda: food(conn, year),
        lambda: weather(conn, year),
    ):
        try:
            with conn.transaction():
                found = build()
        except Exception:  # One missing source leaves out its card, not the page.
            log.warning("Wrapped card failed", exc_info=True)
            continue
        if isinstance(found, list):
            cards.extend(found)
        elif found:
            cards.append(found)
    return {"year": year, "cards": cards}
