"""The streets each bus and streetcar pattern runs along, from TTC's shapes.txt.

A pattern's stops alone draw straight lines between stops, which cut corners on curving
streets and misplace vehicles there. Each pattern takes the shape most of its trips use;
every stop is placed on that shape in order, and the shape is cut into stop-to-stop legs.
Each point carries its position as a fractional stop index (2.5: halfway along the street
from the third stop to the fourth), the unit matching and the map already use, so the
street path is a drop-in refinement of the stop-to-stop line.

A pattern whose shape is missing, or one of whose stops lies more than STOP_FIT_M from
it, keeps its straight lines. Points within SIMPLIFY_M of the line through their
neighbours are dropped.
"""

import io
import math
import zipfile
from collections import Counter, defaultdict

from psycopg.types.json import Jsonb

from transit.ttc.matching import M_PER_DEG_LAT, M_PER_DEG_LON
from transit.ttc.static_gtfs import _rows

STOP_FIT_M = 60
SIMPLIFY_M = 6.0


def _xy(lat: float, lon: float) -> tuple[float, float]:
    return lon * M_PER_DEG_LON, lat * M_PER_DEG_LAT


def _simplify(points: list[tuple], tolerance: float) -> list[tuple]:
    """Douglas-Peucker on (x, y, pos) points; the first and last are always kept."""
    if len(points) < 3:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        (ax, ay, _), (bx, by, _) = points[a], points[b]
        dx, dy = bx - ax, by - ay
        length = math.hypot(dx, dy)
        worst, at = -1.0, -1
        for i in range(a + 1, b):
            px, py, _ = points[i]
            if length == 0:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs(dx * (ay - py) - dy * (ax - px)) / length
            if d > worst:
                worst, at = d, i
        if worst > tolerance:
            keep[at] = True
            stack += [(a, at), (at, b)]
    return [p for p, k in zip(points, keep, strict=True) if k]


def fit(stops: list[tuple], shape: list[tuple]) -> list[tuple] | None:
    """[(x, y, pos)] along `shape` [(x, y)] through `stops` [(x, y)] in order, or None
    when a stop is not on the shape. Stops are placed where they project onto the shape;
    pos is the fractional stop index, by distance along the shape between stops."""
    if len(shape) < 2 or len(stops) < 2:
        return None
    along = [0.0]
    for (ax, ay), (bx, by) in zip(shape, shape[1:], strict=False):
        along.append(along[-1] + math.hypot(bx - ax, by - ay))
    placed = []  # (segment index, fraction, distance along, x, y) per stop
    j0, f0 = 0, 0.0
    for sx, sy in stops:
        # The first stretch of shape, from the stop before onwards, that passes within
        # STOP_FIT_M of the stop; the nearest point on it. On a loop that passes the same
        # place twice, the first pass is the one in stop order.
        best = None
        for j in range(j0, len(shape) - 1):
            (ax, ay), (bx, by) = shape[j], shape[j + 1]
            dx, dy = bx - ax, by - ay
            length2 = dx * dx + dy * dy
            f = 0.0 if length2 == 0 else ((sx - ax) * dx + (sy - ay) * dy) / length2
            f = max(f0 if j == j0 else 0.0, min(1.0, f))
            px, py = ax + f * dx, ay + f * dy
            d = math.hypot(sx - px, sy - py)
            if d <= STOP_FIT_M:
                if best is None or d < best[0]:
                    best = (d, j, f, px, py)
            elif best is not None:
                break
        if best is None:
            return None
        _, j0, f0, px, py = best
        placed.append((j0, f0, along[j0] + f0 * (along[j0 + 1] - along[j0]), px, py))

    out: list[tuple] = []
    for k in range(len(placed) - 1):
        (ja, _, da, ax, ay), (jb, _, db, bx, by) = placed[k], placed[k + 1]
        span = db - da

        def pos(d, k=k, da=da, span=span):
            return k + (0.0 if span <= 0 else min(1.0, max(0.0, (d - da) / span)))

        leg = [(ax, ay, float(k))]
        leg += [(*shape[j], pos(along[j])) for j in range(ja + 1, jb + 1)]
        leg.append((bx, by, float(k + 1)))
        leg = _simplify(leg, SIMPLIFY_M)
        out += leg if not out else leg[1:]
    return out


def read(archive: zipfile.ZipFile, trip_patterns: dict[str, int]) -> dict[int, list[tuple]]:
    """{pattern_id: [(lat, lon)]}: the shape most of each pattern's trips use."""
    votes: dict[int, Counter] = defaultdict(Counter)
    for r in _rows(archive, "trips.txt"):
        pattern = trip_patterns.get(r["trip_id"])
        if pattern is not None and r.get("shape_id"):
            votes[pattern][r["shape_id"]] += 1
    chosen = {p: c.most_common(1)[0][0] for p, c in votes.items()}
    wanted = set(chosen.values())
    points: dict[str, list] = defaultdict(list)
    if "shapes.txt" in archive.namelist():
        for r in _rows(archive, "shapes.txt"):
            if r["shape_id"] in wanted:
                points[r["shape_id"]].append(
                    (
                        int(r["shape_pt_sequence"]),
                        float(r["shape_pt_lat"]),
                        float(r["shape_pt_lon"]),
                    )
                )
    shapes = {s: [(lat, lon) for _, lat, lon in sorted(p)] for s, p in points.items()}
    return {p: shapes[s] for p, s in chosen.items() if s in shapes}


def paths(
    zip_bytes: bytes, trip_patterns: dict[str, int], pattern_stops: dict[int, list[tuple]]
) -> dict[int, list[list]]:
    """{pattern_id: [[lat, lon, pos]]} for the patterns whose stops fit their shape.
    `pattern_stops` gives each pattern's stops in order as (lat, lon)."""
    shapes = read(zipfile.ZipFile(io.BytesIO(zip_bytes)), trip_patterns)
    out = {}
    for pattern, stops in pattern_stops.items():
        shape = shapes.get(pattern)
        if not shape:
            continue
        fitted = fit([_xy(*s) for s in stops], [_xy(*p) for p in shape])
        if fitted:
            out[pattern] = [
                [round(y / M_PER_DEG_LAT, 6), round(x / M_PER_DEG_LON, 6), round(pos, 4)]
                for x, y, pos in fitted
            ]
    return out


def stored(conn, feed_version: str) -> bool:
    return (
        conn.execute(
            "SELECT 1 FROM normalized.ttc_surface_pattern_shapes WHERE feed_version = %s LIMIT 1",
            (feed_version,),
        ).fetchone()
        is not None
    )


def load(conn, zip_bytes: bytes, feed_version: str) -> dict:
    """Store the street paths of a loaded version's patterns; returns counts."""
    trip_patterns = {
        r["trip_id"]: r["pattern_id"]
        for r in conn.execute(
            "SELECT trip_id, pattern_id FROM normalized.ttc_surface_trips WHERE feed_version = %s",
            (feed_version,),
        ).fetchall()
    }
    pattern_stops: dict[int, list[tuple]] = defaultdict(list)
    for r in conn.execute(
        """SELECT ps.pattern_id, s.lat, s.lon
           FROM normalized.ttc_surface_pattern_stops ps
           JOIN normalized.ttc_surface_stops s USING (feed_version, stop_id)
           WHERE ps.feed_version = %s ORDER BY ps.pattern_id, ps.stop_order""",
        (feed_version,),
    ).fetchall():
        pattern_stops[r["pattern_id"]].append((r["lat"], r["lon"]))
    found = paths(zip_bytes, trip_patterns, pattern_stops)
    with conn.transaction(), conn.cursor() as cur:
        cur.executemany(
            """INSERT INTO normalized.ttc_surface_pattern_shapes (feed_version, pattern_id, path)
               VALUES (%s, %s, %s) ON CONFLICT DO NOTHING""",
            [(feed_version, p, Jsonb(path)) for p, path in found.items()],
        )
    return {"patterns": len(pattern_stops), "with_streets": len(found)}
