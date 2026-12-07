"""Collisions in which someone was killed or seriously injured, from Toronto Police Service.

The City's table lists each person involved in a collision; one row per collision is kept,
with who was involved by road user type (pedestrian, cyclist, motorcyclist), whether anyone
died, and the conditions. Ages, injuries and other personal details are not stored. The
police place each collision at the nearest intersection or a point along the road.

Hotspots are intersections with several such collisions over the last ten years, counted
by street names so that collisions a few metres apart at one corner count together.

Contains information licensed under the Open Government Licence – Toronto.
"""

from datetime import UTC, datetime, timedelta

from transit import open_data
from transit.db import connect
from transit.http import FeedClient, FetchError

PACKAGE = "motor-vehicle-collisions-involving-killed-or-seriously-injured-persons"
MIN_COLLISIONS = 5000
HOTSPOT_YEARS = 10
HOTSPOT_MIN = 3


def _yes(value) -> bool:
    return str(value).strip().lower() in ("true", "yes", "1")


def _street(value) -> str | None:
    text = " ".join(str(value or "").split()).upper()
    return text if text and text != "NONE" else None


def read(rows: list[dict]) -> list[tuple]:
    """One tuple per collision, in the column order of normalized.ksi_collisions."""
    out: dict[str, list] = {}
    for r in rows:
        key = str(r.get("collision_id") or "").strip()
        where = open_data.point(r.get("geometry"))
        if where is None and r.get("longitude") and r.get("latitude"):
            where = (round(float(r["longitude"]), 6), round(float(r["latitude"]), 6))
        try:
            at = datetime.fromisoformat(str(r["accdate"]))
        except (KeyError, ValueError):
            continue
        if not key or where is None:
            continue
        row = out.get(key)
        if row is None:
            out[key] = [
                key,
                at,
                _street(r.get("stname1")),
                _street(r.get("stname2")),
                str(r.get("acclass") or "").lower().startswith("fatal"),
                _yes(r.get("pedestrian")),
                _yes(r.get("cyclist")),
                _yes(r.get("motorcyclist")),
                (r.get("rdsfcond") or None),
                (r.get("light") or None),
                (r.get("neighbourhood") or None),
                *where,
            ]
        else:
            row[4] = row[4] or str(r.get("acclass") or "").lower().startswith("fatal")
            row[5] = row[5] or _yes(r.get("pedestrian"))
            row[6] = row[6] or _yes(r.get("cyclist"))
            row[7] = row[7] or _yes(r.get("motorcyclist"))
    return [tuple(v) for v in out.values()]


def refresh(database_url: str, client: FeedClient, now: datetime | None = None) -> dict:
    started = now or datetime.now(UTC)
    result = {"status": "failed"}
    with connect(database_url) as conn:
        try:
            collisions = read(open_data.records(client, PACKAGE, 120 << 20))
            if len(collisions) < MIN_COLLISIONS:
                raise FetchError(f"Only {len(collisions)} collisions; not loaded")
            with conn.transaction(), conn.cursor() as cur:
                cur.execute("DELETE FROM normalized.ksi_collisions")
                with cur.copy(
                    """COPY normalized.ksi_collisions (collision_id, occurred_at, street1,
                           street2, fatal, pedestrian, cyclist, motorcyclist, road_surface,
                           light, neighbourhood, lon, lat) FROM STDIN"""
                ) as copy:
                    for row in collisions:
                        copy.write_row(row)
            result.update(status="loaded", rows=len(collisions))
        except (FetchError, KeyError, ValueError, TypeError) as exc:
            result["error"] = str(exc)[:1000]
        open_data.log(conn, "ksi_collisions", started, result)
    return result


def hotspots(conn, now: datetime, limit: int = 300) -> list[dict]:
    """Intersections with HOTSPOT_MIN or more collisions in the last HOTSPOT_YEARS years."""
    rows = conn.execute(
        """SELECT least(street1, street2) AS a, greatest(street1, street2) AS b,
                  count(*) AS collisions, count(*) FILTER (WHERE fatal) AS fatal,
                  count(*) FILTER (WHERE pedestrian) AS pedestrian,
                  count(*) FILTER (WHERE cyclist) AS cyclist,
                  count(*) FILTER (WHERE extract(hour FROM occurred_at) >= 19
                                      OR extract(hour FROM occurred_at) < 7) AS night,
                  max(occurred_at) AS latest, avg(lon) AS lon, avg(lat) AS lat
           FROM normalized.ksi_collisions
           WHERE street1 IS NOT NULL AND street2 IS NOT NULL
             AND occurred_at >= %s
           GROUP BY 1, 2
           HAVING count(*) >= %s
           ORDER BY count(*) DESC, max(occurred_at) DESC
           LIMIT %s""",
        (now.replace(tzinfo=None) - timedelta(days=365 * HOTSPOT_YEARS), HOTSPOT_MIN, limit),
    ).fetchall()
    return [
        {
            "streets": [r["a"].title(), r["b"].title()],
            "collisions": r["collisions"],
            "fatal": r["fatal"],
            "pedestrian": r["pedestrian"],
            "cyclist": r["cyclist"],
            "night": r["night"],
            "latest": r["latest"].date().isoformat(),
            "point": [round(r["lon"], 6), round(r["lat"], 6)],
        }
        for r in rows
    ]


def by_hour(conn, since: datetime) -> list[dict]:
    """Collisions by hour of day since `since`, with those involving pedestrians or
    cyclists."""
    return [
        dict(r)
        for r in conn.execute(
            """SELECT extract(hour FROM occurred_at)::int AS hour, count(*) AS collisions,
                      count(*) FILTER (WHERE pedestrian OR cyclist) AS walking_cycling
               FROM normalized.ksi_collisions WHERE occurred_at >= %s
               GROUP BY 1 ORDER BY 1""",
            (since.replace(tzinfo=None),),
        )
    ]
