"""Street traffic from bus and streetcar speeds.

Every vehicle position placed on its route (transit.ttc.passages) is compared with the
same vehicle's previous one. The distance between them is spread over the stop-to-stop
segments it covers, each getting its share of the time at the step's average speed; a
vehicle that has not moved adds its time, and no distance, to the segment it stands in, so
standing traffic lowers the speed. The first and last segment of a pattern are left out
because vehicles lay over there.

Totals go into 15-minute bins (normalized.ttc_segment_speeds). The live map compares the
last half hour on each segment with its usual speed for the day type and hour, built from
every completed bin, and each completed hour is also kept by area for the findings.
Speeds include time at stops, so they are lower than car speeds on the same street.
"""

import math
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

TORONTO = ZoneInfo("America/Toronto")
BIN = timedelta(minutes=15)
MAX_STEP = timedelta(minutes=2)  # Longer gaps between reports are not spread over segments.
KEEP_BINS = timedelta(days=2)
ROLL_AFTER = timedelta(minutes=20)  # A bin is complete this long after it ends.
LIVE_WINDOW = timedelta(minutes=30)
CELL = 0.01  # Degrees of latitude and longitude per area cell.

# A segment is shown when the last half hour has this much data, and compared only with a
# usual speed built from at least USUAL_MIN_STEPS steps.
LIVE_MIN_STEPS = 3
LIVE_MIN_SECONDS = 90
USUAL_MIN_STEPS = 40
# Live speed as a share of the usual: below SLOW is slow, below VERY_SLOW is very slow.
SLOW, VERY_SLOW = 0.75, 0.5


def cumulative(xy: list[tuple[float, float]]) -> list[float]:
    """Distance in metres from the first stop to each stop, along straight lines."""
    out = [0.0]
    for (ax, ay), (bx, by) in zip(xy, xy[1:], strict=False):
        out.append(out[-1] + math.hypot(bx - ax, by - ay))
    return out


def _at(dist: list[float], position: float) -> float:
    i = min(int(position), len(dist) - 2)
    return dist[i] + (position - i) * (dist[i + 1] - dist[i])


def step_segments(previous: dict, current: dict, pattern: dict) -> list[tuple]:
    """(segment index, metres, seconds) for one step of a vehicle along a pattern, or []
    when the step cannot be trusted. Positions are fractional stop indexes."""
    if previous is None or previous["pattern_id"] != pattern["pattern_id"]:
        return []
    gap = (current["reported_at"] - previous["reported_at"]).total_seconds()
    if gap <= 0 or gap > MAX_STEP.total_seconds():
        return []
    start, end = previous["position"], current["position"]
    last = len(pattern["stops"]) - 1
    if end < start or last < 3:
        return []
    dist = pattern["dist"]
    if end == start:
        i = min(int(start), last - 1)
        return [(i, 0.0, gap)] if 0 < i < last - 1 else []
    total = _at(dist, end) - _at(dist, start)
    if total <= 0:
        return []
    out = []
    for i in range(int(start), min(int(math.ceil(end)), last)):
        a, b = max(start, i), min(end, i + 1)
        metres = _at(dist, b) - _at(dist, a)
        if metres <= 0 or not 0 < i < last - 1:
            continue
        out.append((i, metres, gap * metres / total))
    return out


def bin_start(at: datetime) -> datetime:
    at = at.astimezone(UTC)
    return at - timedelta(minutes=at.minute % 15, seconds=at.second, microseconds=at.microsecond)


def add(totals: dict, pattern: dict, segments: list[tuple], at: datetime) -> None:
    """Add a step's segments to {(bin, from stop, to stop): [metres, seconds, steps]}."""
    start = bin_start(at)
    for i, metres, seconds in segments:
        key = (start, pattern["stops"][i], pattern["stops"][i + 1])
        t = totals.setdefault(key, [0.0, 0.0, 0])
        t[0] += metres
        t[1] += seconds
        t[2] += 1


def store(cur, totals: dict) -> None:
    if not totals:
        return
    cur.execute(
        """CREATE TEMP TABLE IF NOT EXISTS speed_batch (bin_start timestamptz, from_stop text,
               to_stop text, metres real, seconds real, steps integer) ON COMMIT DELETE ROWS"""
    )
    with cur.copy("COPY speed_batch FROM STDIN") as copy:
        for (start, a, b), (metres, seconds, steps) in totals.items():
            copy.write_row((start, a, b, metres, seconds, steps))
    cur.execute(
        """INSERT INTO normalized.ttc_segment_speeds AS s
               (bin_start, from_stop, to_stop, metres, seconds, steps)
           SELECT * FROM speed_batch WHERE seconds > 0
           ON CONFLICT (bin_start, from_stop, to_stop) DO UPDATE SET
               metres = s.metres + EXCLUDED.metres, seconds = s.seconds + EXCLUDED.seconds,
               steps = s.steps + EXCLUDED.steps"""
    )


def roll_up(conn, version: str, now: datetime) -> int:
    """Add completed bins to the usual speeds and the area history; drop old bins."""
    until = bin_start(now - ROLL_AFTER)
    row = conn.execute("SELECT rolled_until FROM ops.ttc_speed_rollup").fetchone()
    since = row["rolled_until"] if row else until - KEEP_BINS
    if since >= until:
        return 0
    with conn.transaction():
        cur = conn.execute(
            """INSERT INTO normalized.ttc_segment_speed_usual AS u
                   (from_stop, to_stop, day_type, hour, metres, seconds, steps)
               SELECT from_stop, to_stop,
                      CASE extract(isodow FROM bin_start AT TIME ZONE 'America/Toronto')
                          WHEN 6 THEN 'saturday' WHEN 7 THEN 'sunday' ELSE 'weekday' END,
                      extract(hour FROM bin_start AT TIME ZONE 'America/Toronto'),
                      sum(metres), sum(seconds), sum(steps)
               FROM normalized.ttc_segment_speeds
               WHERE bin_start >= %(since)s AND bin_start < %(until)s
               GROUP BY 1, 2, 3, 4
               ON CONFLICT (from_stop, to_stop, day_type, hour) DO UPDATE SET
                   metres = u.metres + EXCLUDED.metres, seconds = u.seconds + EXCLUDED.seconds,
                   steps = u.steps + EXCLUDED.steps""",
            {"since": since, "until": until},
        )
        conn.execute(
            """INSERT INTO normalized.ttc_area_speeds AS a
                   (hour_start, cell, metres, seconds, steps)
               SELECT date_trunc('hour', sp.bin_start),
                      round(((f.lat + t.lat) / 2 / %(cell)s)::numeric)::text || ':'
                          || round(((f.lon + t.lon) / 2 / %(cell)s)::numeric)::text,
                      sum(sp.metres), sum(sp.seconds), sum(sp.steps)
               FROM normalized.ttc_segment_speeds sp
               JOIN normalized.ttc_surface_stops f
                 ON f.feed_version = %(version)s AND f.stop_id = sp.from_stop
               JOIN normalized.ttc_surface_stops t
                 ON t.feed_version = %(version)s AND t.stop_id = sp.to_stop
               WHERE sp.bin_start >= %(since)s AND sp.bin_start < %(until)s
               GROUP BY 1, 2
               ON CONFLICT (hour_start, cell) DO UPDATE SET
                   metres = a.metres + EXCLUDED.metres, seconds = a.seconds + EXCLUDED.seconds,
                   steps = a.steps + EXCLUDED.steps""",
            {"since": since, "until": until, "version": version, "cell": CELL},
        )
        conn.execute(
            """INSERT INTO ops.ttc_speed_rollup (id, rolled_until) VALUES (true, %s)
               ON CONFLICT (id) DO UPDATE SET rolled_until = EXCLUDED.rolled_until""",
            (until,),
        )
        conn.execute(
            "DELETE FROM normalized.ttc_segment_speeds WHERE bin_start < %s", (now - KEEP_BINS,)
        )
    return cur.rowcount


def day_type(at: datetime) -> str:
    weekday = at.astimezone(TORONTO).isoweekday()
    return "saturday" if weekday == 6 else "sunday" if weekday == 7 else "weekday"


def level(ratio: float | None) -> str:
    if ratio is None:
        return "unknown"
    return "very_slow" if ratio < VERY_SLOW else "slow" if ratio < SLOW else "normal"


def kmh(metres: float, seconds: float) -> float:
    return round(metres / seconds * 3.6, 1)


def live(conn, version: str, now: datetime) -> list[dict]:
    """Each segment with enough data in the last half hour: its stops, the live and usual
    speeds in km/h, and how the live speed compares."""
    local = now.astimezone(TORONTO)
    rows = conn.execute(
        """WITH recent AS (
             SELECT from_stop, to_stop, sum(metres) AS metres, sum(seconds) AS seconds,
                    sum(steps) AS steps
             FROM normalized.ttc_segment_speeds
             WHERE bin_start >= %(since)s
             GROUP BY 1, 2
             HAVING sum(steps) >= %(min_steps)s AND sum(seconds) >= %(min_seconds)s
           ),
           routes AS (
             SELECT a.stop_id AS from_stop, b.stop_id AS to_stop,
                    array_agg(DISTINCT p.route_id ORDER BY p.route_id) AS routes
             FROM normalized.ttc_surface_pattern_stops a
             JOIN normalized.ttc_surface_pattern_stops b
               ON b.feed_version = a.feed_version AND b.pattern_id = a.pattern_id
              AND b.stop_order = a.stop_order + 1
             JOIN normalized.ttc_surface_patterns p
               ON p.feed_version = a.feed_version AND p.pattern_id = a.pattern_id
             WHERE a.feed_version = %(version)s
             GROUP BY 1, 2
           )
           SELECT r.from_stop, r.to_stop, r.metres, r.seconds, r.steps,
                  u.metres AS usual_metres, u.seconds AS usual_seconds, u.steps AS usual_steps,
                  f.name AS from_name, f.lat AS from_lat, f.lon AS from_lon,
                  t.name AS to_name, t.lat AS to_lat, t.lon AS to_lon, ro.routes
           FROM recent r
           JOIN normalized.ttc_surface_stops f
             ON f.feed_version = %(version)s AND f.stop_id = r.from_stop
           JOIN normalized.ttc_surface_stops t
             ON t.feed_version = %(version)s AND t.stop_id = r.to_stop
           LEFT JOIN normalized.ttc_segment_speed_usual u
             ON u.from_stop = r.from_stop AND u.to_stop = r.to_stop
            AND u.day_type = %(day_type)s AND u.hour = %(hour)s
           LEFT JOIN routes ro ON ro.from_stop = r.from_stop AND ro.to_stop = r.to_stop""",
        {
            "since": now - LIVE_WINDOW,
            "min_steps": LIVE_MIN_STEPS,
            "min_seconds": LIVE_MIN_SECONDS,
            "version": version,
            "day_type": day_type(now),
            "hour": local.hour,
        },
    ).fetchall()
    out = []
    for r in rows:
        speed = kmh(r["metres"], r["seconds"])
        usual = (
            kmh(r["usual_metres"], r["usual_seconds"])
            if r["usual_steps"] and r["usual_steps"] >= USUAL_MIN_STEPS and r["usual_seconds"]
            else None
        )
        ratio = round(speed / usual, 2) if usual else None
        out.append(
            {
                "id": f"{r['from_stop']}-{r['to_stop']}",
                "from": r["from_name"],
                "to": r["to_name"],
                "path": [
                    [round(r["from_lon"], 6), round(r["from_lat"], 6)],
                    [round(r["to_lon"], 6), round(r["to_lat"], 6)],
                ],
                "kmh": speed,
                "usual_kmh": usual,
                "ratio": ratio,
                "level": level(ratio),
                "routes": r["routes"] or [],
            }
        )
    return out


def summary(segments: list[dict]) -> dict:
    """How much of the measured network is slow, by length-free segment counts."""
    compared = [s for s in segments if s["ratio"] is not None]
    slow = [s for s in compared if s["level"] in ("slow", "very_slow")]
    return {
        "segments": len(segments),
        "compared": len(compared),
        "slow": len(slow),
        "very_slow": sum(1 for s in compared if s["level"] == "very_slow"),
    }


UPSTREAM_STOPS = 6


def upstream(conn, version: str, stop_id: str, segments: list[dict]) -> list[dict]:
    """For each route and direction through a stop, how the segments over the last
    UPSTREAM_STOPS stops before it compare with usual: the measured length, the live and
    usual time over it, and the slowest segment."""
    by_id = {s["id"]: s for s in segments}
    rows = conn.execute(
        """SELECT p.route_id, p.direction_id, p.towards, here.stop_order AS here,
                  array_agg(ps.stop_id ORDER BY ps.stop_order) AS stops
           FROM normalized.ttc_surface_pattern_stops here
           JOIN normalized.ttc_surface_patterns p
             ON p.feed_version = here.feed_version AND p.pattern_id = here.pattern_id
           JOIN normalized.ttc_surface_pattern_stops ps
             ON ps.feed_version = here.feed_version AND ps.pattern_id = here.pattern_id
            AND ps.stop_order BETWEEN here.stop_order - %(n)s AND here.stop_order
           WHERE here.feed_version = %(version)s AND here.stop_id = %(stop)s
           GROUP BY p.pattern_id, p.route_id, p.direction_id, p.towards, here.stop_order, p.trips
           ORDER BY p.trips DESC""",
        {"n": UPSTREAM_STOPS, "version": version, "stop": stop_id},
    ).fetchall()
    out, seen = [], set()
    for r in rows:
        key = (r["route_id"], r["direction_id"])
        if key in seen:
            continue
        seen.add(key)
        parts = [by_id.get(f"{a}-{b}") for a, b in zip(r["stops"], r["stops"][1:], strict=False)]
        parts = [p for p in parts if p and p["usual_kmh"]]
        if not parts:
            continue
        # Lengths from the speeds: time = length / speed, the length shared by both.
        length = sum(_length(p["path"]) for p in parts)
        live_s = sum(_length(p["path"]) / (p["kmh"] / 3.6) for p in parts if p["kmh"] > 0)
        usual_s = sum(_length(p["path"]) / (p["usual_kmh"] / 3.6) for p in parts)
        if not live_s or not usual_s:
            continue
        ratio = round(usual_s / live_s, 2)
        slowest = min(parts, key=lambda p: p["ratio"] or 1)
        out.append(
            {
                "route": r["route_id"],
                "towards": r["towards"],
                "metres": round(length),
                "minutes": round(live_s / 60, 1),
                "usual_minutes": round(usual_s / 60, 1),
                "ratio": ratio,
                "level": level(ratio),
                "slowest": {
                    "from": slowest["from"],
                    "to": slowest["to"],
                    "ratio": slowest["ratio"],
                },
            }
        )
    if out:
        ids = list({x for o in out for x in (o["slowest"]["from"], o["slowest"]["to"])})
        names = {
            r["stop_id"]: r["name"]
            for r in conn.execute(
                "SELECT stop_id, name FROM normalized.ttc_surface_stops"
                " WHERE feed_version = %s AND stop_id = ANY(%s)",
                (version, ids),
            )
        }
        for o in out:
            o["slowest"]["from_name"] = names.get(o["slowest"]["from"])
            o["slowest"]["to_name"] = names.get(o["slowest"]["to"])
    return out


def _length(path: list[list[float]]) -> float:
    (lon1, lat1), (lon2, lat2) = path
    dx = (lon2 - lon1) * 111_320 * math.cos(math.radians((lat1 + lat2) / 2))
    return math.hypot(dx, (lat2 - lat1) * 111_130)
