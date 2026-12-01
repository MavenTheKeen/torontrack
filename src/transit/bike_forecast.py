"""Typical Bike Share availability at each dock by hour, from the site's own collections.

Every 15 minutes the collector stores each dock's bikes and free docks. Once a day this
summarises the last eight weeks by dock, weekday or weekend, and hour of the day in
Toronto: the median number of bikes, the middle half of the range (25th to 75th
percentile), and how often the dock was empty or full. Holidays count as the weekday they
fall on. Only reports from installed docks that were renting and returning, and that were
at most 30 minutes old when collected, are used.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

from transit.db import connect

TORONTO = ZoneInfo("America/Toronto")
WINDOW = timedelta(weeks=8)
MIN_SAMPLES = 8  # Two weeks of one weekend hour, at four collections an hour.
HOURS_SHOWN = 4


def refresh(database_url: str, now: datetime | None = None) -> dict:
    now = now or datetime.now(UTC)
    since = now - WINDOW
    with connect(database_url) as conn:
        conn.execute("DELETE FROM normalized.bike_dock_hours")
        conn.execute(
            """INSERT INTO normalized.bike_dock_hours
               SELECT o.station_id,
                      extract(isodow FROM c.collected_at AT TIME ZONE 'America/Toronto') >= 6,
                      extract(hour FROM c.collected_at AT TIME ZONE 'America/Toronto'),
                      count(*),
                      round(percentile_cont(0.25) WITHIN GROUP (ORDER BY o.num_bikes_available)),
                      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY o.num_bikes_available)),
                      round(percentile_cont(0.75) WITHIN GROUP (ORDER BY o.num_bikes_available)),
                      avg((o.num_bikes_available = 0)::int),
                      avg((o.num_docks_available = 0)::int)
               FROM normalized.observations o
               JOIN normalized.collections c USING (collection_key)
               WHERE c.collected_at >= %(since)s AND c.collected_at < %(now)s
                 AND o.is_installed AND o.is_renting AND o.is_returning
                 AND o.station_reported_at > c.collected_at - interval '30 minutes'
               GROUP BY 1, 2, 3
               HAVING count(*) >= %(min)s""",
            {"since": since, "now": now, "min": MIN_SAMPLES},
        )
        row = conn.execute(
            """SELECT count(DISTINCT station_id) AS docks, count(*) AS hours
               FROM normalized.bike_dock_hours"""
        ).fetchone()
        conn.execute(
            """INSERT INTO ops.bike_forecast_refreshes (finished_at, since, docks, hours)
               VALUES (%s, %s, %s, %s)""",
            (datetime.now(UTC), since, row["docks"], row["hours"]),
        )
    return {"status": "loaded", **row}


def typical(conn, station_id: str, now: datetime) -> dict | None:
    """This hour and the next few at the dock, each on its own kind of day."""
    local = now.astimezone(TORONTO)
    wanted = []
    for ahead in range(HOURS_SHOWN):
        at = local + timedelta(hours=ahead)
        wanted.append((at.isoweekday() >= 6, at.hour))
    rows = conn.execute(
        """SELECT weekend, hour, bikes_low, bikes_median, bikes_high, empty_share, full_share
           FROM normalized.bike_dock_hours WHERE station_id = %s""",
        (station_id,),
    ).fetchall()
    found = {(r["weekend"], r["hour"]): r for r in rows}
    shown = [
        {
            "hour": hour,
            "weekend": weekend,
            "bikes_low": r["bikes_low"],
            "bikes_median": r["bikes_median"],
            "bikes_high": r["bikes_high"],
            "empty_pct": round(100 * r["empty_share"]),
            "full_pct": round(100 * r["full_share"]),
        }
        for weekend, hour in wanted
        if (r := found.get((weekend, hour)))
    ]
    if not shown:
        return None
    last = conn.execute(
        "SELECT since FROM ops.bike_forecast_refreshes ORDER BY refresh_id DESC LIMIT 1"
    ).fetchone()
    return {"hours": shown, "since": last["since"] if last else None}
