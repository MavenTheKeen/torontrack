"""Toronto Fire Services active incidents, and the street intersections that place them.

Toronto Fire publishes the incidents its crews are attending now, with the event type, the
time of dispatch, the alarm level, the street and the two cross streets around it, and the
units sent. Medical calls give only a postal area and are left out entirely. Each incident
is placed at the middle of the block on its street between the cross streets, or at the
crossing of the two cross streets, from the City's centreline intersections.

The list is replaced on every load, so nothing is kept once an incident closes. The site
shows it with a link to Toronto Fire's page and leaves it out of the open data files.

Intersections: contains information licensed under the Open Government Licence – Toronto.
"""

import re
import xml.etree.ElementTree as ET
from datetime import UTC, datetime
from itertools import combinations

from transit import open_data
from transit.db import connect
from transit.http import FeedClient, FetchError

FEED_HOST = "www.toronto.ca"
FEED_URL = f"https://{FEED_HOST}/data/fire/livecad.xml"
INTERSECTIONS = "intersection-file-city-of-toronto"
MIN_INTERSECTIONS = 20000
SKIPPED_TYPES = ("medical",)
# The former municipality after the street: "WHEELER AVE, TT".
AREA_SUFFIX = re.compile(r",\s*[A-Z]{2}$")


def street(name: str | None) -> str | None:
    text = AREA_SUFFIX.sub("", " ".join((name or "").split()).upper()).strip()
    return text or None


def read_intersections(rows: list[dict]) -> list[tuple]:
    """(street a, street b, lon, lat) for each pair of streets meeting at an intersection,
    a before b; the first intersection seen keeps a pair."""
    out: dict[tuple, tuple] = {}
    for r in rows:
        where = open_data.point(r.get("geometry"))
        names = sorted(
            {s for s in (street(x) for x in str(r.get("INTERSECTION_DESC") or "").split("/")) if s}
        )
        if where is None or len(names) < 2:
            continue
        for a, b in combinations(names, 2):
            out.setdefault((a, b), (a, b, *where))
    return list(out.values())


def refresh_intersections(
    database_url: str, client: FeedClient, now: datetime | None = None
) -> dict:
    started = now or datetime.now(UTC)
    result = {"status": "failed"}
    with connect(database_url) as conn:
        try:
            rows = read_intersections(open_data.records(client, INTERSECTIONS, 150 << 20))
            if len(rows) < MIN_INTERSECTIONS:
                raise FetchError(f"Only {len(rows)} intersections; not loaded")
            with conn.transaction(), conn.cursor() as cur:
                cur.execute("DELETE FROM normalized.street_intersections")
                with cur.copy(
                    "COPY normalized.street_intersections (street_a, street_b, lon, lat) FROM STDIN"
                ) as copy:
                    for row in rows:
                        copy.write_row(row)
            result.update(status="loaded", rows=len(rows))
        except (FetchError, KeyError, ValueError, TypeError) as exc:
            result["error"] = str(exc)[:1000]
        open_data.log(conn, "street_intersections", started, result)
    return result


def parse(xml: bytes) -> list[dict]:
    """Incidents from the feed, medical calls left out."""
    root = ET.fromstring(xml)
    out = []
    for e in root.iter("event"):
        text = {child.tag: (child.text or "").strip() for child in e}
        kind = text.get("event_type", "")
        if not kind or kind.lower().startswith(SKIPPED_TYPES) or not text.get("event_num"):
            continue
        try:
            at = datetime.fromisoformat(text["dispatch_time"])
        except (KeyError, ValueError):
            continue
        cross = [c for c in (street(x) for x in text.get("cross_streets", "").split("/")) if c]
        units = [u for u in text.get("units_disp", "").split(",") if u.strip()]
        try:
            alarm = int(text.get("alarm_lev") or 0)
        except ValueError:
            alarm = None
        out.append(
            {
                "event_num": text["event_num"],
                "event_type": kind,
                "dispatched_at": at,
                "alarm_level": alarm,
                "street": street(text.get("prime_street")),
                "cross": cross,
                "units": len(units),
            }
        )
    return out


def place(lookup, incident: dict) -> tuple[float, float] | None:
    """(lon, lat): the middle of the block between the cross streets on the incident's
    street, or one end of it, or where the two cross streets meet."""
    s, cross = incident["street"], incident["cross"]
    ends = [lookup(s, c) for c in cross if s and c != s]
    ends = [e for e in ends if e]
    if len(ends) >= 2:
        return round((ends[0][0] + ends[1][0]) / 2, 6), round((ends[0][1] + ends[1][1]) / 2, 6)
    if ends:
        return ends[0]
    if len(cross) >= 2 and cross[0] != cross[1]:
        return lookup(cross[0], cross[1])
    return None


def refresh(database_url: str, client: FeedClient, now: datetime | None = None) -> dict:
    started = now or datetime.now(UTC)
    result = {"status": "failed"}
    with connect(database_url) as conn:
        try:
            incidents = parse(client.fetch_bytes(FEED_URL, host=FEED_HOST, max_bytes=2 << 20))

            def lookup(a, b):
                a, b = sorted((a, b))
                r = conn.execute(
                    """SELECT lon, lat FROM normalized.street_intersections
                       WHERE street_a = %s AND street_b = %s""",
                    (a, b),
                ).fetchone()
                return (r["lon"], r["lat"]) if r else None

            rows = []
            for i in incidents:
                where = place(lookup, i) or (None, None)
                rows.append(
                    (i["event_num"], i["event_type"], i["dispatched_at"], i["alarm_level"],
                     i["street"], " / ".join(i["cross"]) or None, i["units"], *where)
                )  # fmt: skip
            with conn.transaction(), conn.cursor() as cur:
                cur.execute("DELETE FROM normalized.fire_incidents")
                cur.executemany(
                    """INSERT INTO normalized.fire_incidents (event_num, event_type,
                           dispatched_at, alarm_level, street, cross_streets, units, lon, lat)
                       VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                       ON CONFLICT (event_num) DO NOTHING""",
                    rows,
                )
            result.update(status="loaded", rows=len(rows))
        except (FetchError, ET.ParseError) as exc:
            result["error"] = str(exc)[:1000]
        open_data.log(conn, "fire_incidents", started, result)
    return result


def listed(conn) -> dict:
    """The active incidents that could be placed, newest first, and how many could not."""
    rows = conn.execute(
        """SELECT * FROM normalized.fire_incidents ORDER BY dispatched_at DESC"""
    ).fetchall()
    loaded = conn.execute(
        """SELECT max(finished_at) AS at FROM ops.traffic_safety_refreshes
           WHERE source = 'fire_incidents' AND status = 'loaded'"""
    ).fetchone()["at"]
    return {
        "as_of": loaded,
        "incidents": [
            {
                "id": r["event_num"],
                "type": r["event_type"],
                "dispatched_at": r["dispatched_at"].isoformat(),
                "alarm": r["alarm_level"],
                "street": r["street"] and r["street"].title(),
                "cross": r["cross_streets"] and r["cross_streets"].title(),
                "units": r["units"],
                "point": [r["lon"], r["lat"]],
            }
            for r in rows
            if r["lon"] is not None
        ],
        "unplaced": sum(1 for r in rows if r["lon"] is None),
    }
