"""What normal service looks like, learned from the collected history, and what is running
outside it right now.

Subway: each night, the 50th, 90th and 98th percentiles of the measured gaps between trains
at each line's platforms over the last 28 service days, per line, direction, day type and
hour (analytics.ttc_headways: measurable headways only, so not at terminals, not under a
minute, not spanning a collection gap and not outside service). A live gap between two
trains is unusual when it is longer than 98% of the gaps measured at that hour and at least
two minutes longer than the timetable's. Unlike the long-gap rule, which compares with the
timetable alone, this knows that some hours always run worse than scheduled, so it flags
what is rare for the hour rather than what is common.

Buses and streetcars: a route is running unusually slowly when, over its segments with
both a live and a usual speed (transit.traffic), the median live speed is under 75% of the
usual speed for the day type and hour, across at least five segments.
"""

import statistics
from datetime import date, datetime, time

from transit.db import connect
from transit.ttc.realtime import TORONTO

UNUSUAL_PERCENTILE = "p98"
MIN_SAMPLES = 200  # Measured gaps a line, direction, day type and hour needs to be judged.
TIMETABLE_MARGIN = 120  # Seconds over the scheduled headway a gap must also exceed.
SLOW_RATIO = 0.75
MIN_SEGMENTS = 5
HISTORY_DAYS = 28
ROUTES_SHOWN = 8


def day_type(service_date: date) -> str:
    weekday = service_date.isoweekday()
    return "saturday" if weekday == 6 else "sunday" if weekday == 7 else "weekday"


def refresh(database_url: str) -> dict:
    """Recompute the subway gap percentiles from the last 28 service days."""
    with connect(database_url) as conn, conn.transaction():
        conn.execute("DELETE FROM forecast.normal_headways")
        rows = conn.execute(
            """INSERT INTO forecast.normal_headways (route_id, direction_id, day_type, hour,
                 samples, p50, p90, p98, first_day, last_day)
               SELECT route_id, direction_id,
                      CASE extract(isodow FROM service_date) WHEN 6 THEN 'saturday'
                        WHEN 7 THEN 'sunday' ELSE 'weekday' END,
                      service_hour, count(*),
                      percentile_cont(0.5) WITHIN GROUP (ORDER BY headway_seconds),
                      percentile_cont(0.9) WITHIN GROUP (ORDER BY headway_seconds),
                      percentile_cont(0.98) WITHIN GROUP (ORDER BY headway_seconds),
                      min(service_date), max(service_date)
               FROM analytics.ttc_headways
               WHERE service_date >= current_date - %s
                 AND headway_seconds IS NOT NULL AND NOT is_terminal AND NOT implausible
                 AND NOT spans_collection_gap AND NOT outside_service
               GROUP BY 1, 2, 3, 4""",
            (HISTORY_DAYS,),
        ).rowcount
    return {"status": "loaded", "rows": rows}


def load(conn) -> dict:
    """{(route, direction, day_type, hour): row} with enough samples to judge."""
    rows = conn.execute(
        "SELECT * FROM forecast.normal_headways WHERE samples >= %s", (MIN_SAMPLES,)
    ).fetchall()
    return {(r["route_id"], r["direction_id"], r["day_type"], r["hour"]): r for r in rows}


def unusual_gaps(
    route_id: str,
    directions: list[dict],
    gaps: list[dict],
    normal: dict,
    service_date: date,
    now: datetime,
) -> list[dict]:
    """The live gaps on a line that are longer than nearly all gaps measured at this hour."""
    # Hours since the service day's midnight, past 23 after midnight, as in ttc_headways.
    hour = int((now - datetime.combine(service_date, time(0), TORONTO)).total_seconds() // 3600)
    towards = {d["direction_id"]: d["towards"] for d in directions}
    out = []
    for g in gaps:
        usual = normal.get((route_id, g["direction_id"], day_type(service_date), hour))
        scheduled = g.get("scheduled_headway_seconds")
        if not usual or g["seconds"] <= usual[UNUSUAL_PERCENTILE]:
            continue
        if scheduled and g["seconds"] < scheduled + TIMETABLE_MARGIN:
            continue
        out.append(
            {
                "kind": "subway_gap",
                "line": route_id,
                "direction_id": g["direction_id"],
                "towards": towards.get(g["direction_id"]),
                "seconds": g["seconds"],
                "usual_seconds": round(usual["p50"]),
                "rare_seconds": round(usual[UNUSUAL_PERCENTILE]),
                "samples": usual["samples"],
                "from_position": g["from_position"],
                "to_position": g["to_position"],
            }
        )
    return sorted(out, key=lambda u: -u["seconds"])


def slow_routes(segments: list[dict], short_names: dict | None = None) -> list[dict]:
    """Routes whose streets are running well under their usual speed right now."""
    by_route: dict[str, list[float]] = {}
    for s in segments:
        if s["ratio"] is None:
            continue
        for route in s["routes"]:
            by_route.setdefault(route, []).append(s["ratio"])
    out = []
    for route, ratios in by_route.items():
        if len(ratios) < MIN_SEGMENTS:
            continue
        median = statistics.median(ratios)
        if median < SLOW_RATIO:
            out.append(
                {
                    "kind": "route_slow",
                    "route_id": route,
                    "short_name": (short_names or {}).get(route, route),
                    "ratio": round(median, 2),
                    "segments": len(ratios),
                }
            )
    return sorted(out, key=lambda r: r["ratio"])
