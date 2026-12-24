"""Measures streetcar bunching from recorded positions, offline (docs/streetcar-lab.md).

    python scripts/streetcar_lab.py days                 which recorded days are complete
    python scripts/streetcar_lab.py measure --route 504  gaps and bunching at each stop

Reads what scripts/streetcar_record.py wrote and the TTC's published schedule file. It never
contacts this project's server, and nothing it writes is served.
"""

import argparse
import csv
import gzip
import io
import json
import math
import zipfile
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

LAB = Path(__file__).resolve().parents[1] / ".local" / "lab"
POSITIONS, SCHEDULE = LAB / "positions", LAB / "gtfs.zip"
TORONTO = ZoneInfo("America/Toronto")
METRES_PER_DEGREE = 111_320
OFF_ROUTE_M = 60  # Farther from the track than this is a diversion or a bad fix.
STALE_S = 180  # A longer silence is not bridged: the vehicle may have left the line.
CLOSE_S, CLOSE_SHARE = 90, 0.25  # Bunched: under 90 s, or under a quarter of the usual gap.
LONGEST_GAP_S = 5400  # Longer is a break in service or in the recording.
SERVICE_HOURS = range(6, 24)
MIN_HOUR_SHARE = 0.9  # Of an hour's minutes with a position, for the hour to count.
LEARN_DAYS, HIDDEN_DAYS = 5, 3  # What the plan requires before any verdict.


def xy(lat: float, lon: float) -> tuple[float, float]:
    return lon * METRES_PER_DEGREE * math.cos(math.radians(43.67)), lat * METRES_PER_DEGREE


class Track:
    """One shape, as a line that positions are placed on by distance from its start."""

    def __init__(self, points: list[tuple[float, float]]):
        self.points = [xy(*p) for p in points]
        self.at = [0.0]
        for a, b in zip(self.points, self.points[1:], strict=False):
            self.at.append(self.at[-1] + math.dist(a, b))

    def place(self, lat: float, lon: float, near: float | None = None) -> float | None:
        """Metres along the track, or None off it. `near` settles a track that passes twice."""
        x, y = xy(lat, lon)
        best = None
        for i, ((ax, ay), (bx, by)) in enumerate(zip(self.points, self.points[1:], strict=False)):
            dx, dy = bx - ax, by - ay
            length = dx * dx + dy * dy
            f = max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / length)) if length else 0.0
            off = math.hypot(ax + f * dx - x, ay + f * dy - y)
            if off > OFF_ROUTE_M:
                continue
            along = self.at[i] + f * math.sqrt(length)
            cost = off + (abs(along - near) / 20 if near is not None else 0)
            if best is None or cost < best[0]:
                best = (cost, along)
        return best and best[1]


def passages(fixes: list[tuple[int, float]], stops: list[float]) -> list[tuple[int, float]]:
    """When one trip passed each stop: (stop, time), between the fixes on either side of it.
    `fixes` are (time, metres along) in order of time."""
    out, passed = [], set()
    top = None
    for t, m in fixes:
        if top and t - top[0] <= STALE_S and m > top[1]:
            for i, stop in enumerate(stops):
                if i not in passed and top[1] < stop <= m:
                    out.append((i, top[0] + (t - top[0]) * (stop - top[1]) / (m - top[1])))
                    passed.add(i)
        if top is None or m >= top[1] or t - top[0] > STALE_S:
            top = (t, m)
    return out


def median(values: list[float]) -> float:
    values = sorted(values)
    n = len(values)
    return (values[n // 2] + values[(n - 1) // 2]) / 2


def bunching(times: dict[tuple, list[float]]) -> dict[tuple, dict]:
    """By (direction, stop, hour): gaps, the usual one, and how many followed too closely."""
    gaps = defaultdict(list)
    for (direction, stop), seen in times.items():
        seen = sorted(seen)
        for a, b in zip(seen, seen[1:], strict=False):
            if b - a <= LONGEST_GAP_S:
                hour = datetime.fromtimestamp(b, TORONTO).hour
                gaps[direction, stop, hour].append(b - a)
    out = {}
    for key, found in gaps.items():
        # The mean is trains per hour; the median is pulled down by the bunching itself.
        usual = sum(found) / len(found)
        close = sum(g < max(CLOSE_S, CLOSE_SHARE * usual) for g in found)
        out[key] = {"gaps": len(found), "usual": usual, "bunched": close}
    return out


def recorded(route: str | None = None):
    for path in sorted(POSITIONS.glob("*.csv.gz")):
        with gzip.open(path, "rt", newline="") as f:
            try:
                for row in csv.DictReader(f):
                    if route is None or row["route"] == route:
                        yield row
            except EOFError:
                pass  # The hour still being written.


def complete_days(minutes: dict) -> dict[str, bool]:
    """Days with a position in at least 90% of the minutes of every service hour."""
    return {
        day: all(len(hours.get(h, ())) >= 60 * MIN_HOUR_SHARE for h in SERVICE_HOURS)
        for day, hours in sorted(minutes.items())
    }


def days() -> dict[str, bool]:
    minutes = defaultdict(lambda: defaultdict(set))
    for row in recorded():
        at = datetime.fromtimestamp(int(row["time"]), TORONTO)
        minutes[str(at.date())][at.hour].add(at.minute)
    return complete_days(minutes)


def table(archive: zipfile.ZipFile, name: str):
    with archive.open(name) as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))


def schedule(route: str) -> tuple[dict, dict, dict]:
    """The route's trips, tracks and stops along each track."""
    with zipfile.ZipFile(SCHEDULE) as archive:
        trips = {
            r["trip_id"]: (r["direction_id"], r["shape_id"])
            for r in table(archive, "trips.txt")
            if r["route_id"] == route
        }
        points = defaultdict(list)
        shapes = {shape for _, shape in trips.values()}
        for r in table(archive, "shapes.txt"):
            if r["shape_id"] in shapes:
                where = float(r["shape_pt_lat"]), float(r["shape_pt_lon"])
                points[r["shape_id"]].append((int(r["shape_pt_sequence"]), where))
        tracks = {s: Track([p for _, p in sorted(found)]) for s, found in points.items()}
        example = {}
        for trip, (_, shape) in trips.items():
            example.setdefault(shape, trip)
        wanted = {trip: shape for shape, trip in example.items()}
        order = defaultdict(list)
        for r in table(archive, "stop_times.txt"):
            if r["trip_id"] in wanted:
                order[wanted[r["trip_id"]]].append((int(r["stop_sequence"]), r["stop_id"]))
        places = {
            r["stop_id"]: (r["stop_name"], float(r["stop_lat"]), float(r["stop_lon"]))
            for r in table(archive, "stops.txt")
            if r["stop_lat"].strip() and r["stop_lon"].strip()
        }
    stops = {}
    for shape, found in order.items():
        near, along = 0.0, []
        for _, stop in sorted(found):
            name, lat, lon = places[stop]
            m = tracks[shape].place(lat, lon, near)
            if m is not None:
                along.append((stop, name, m))
                near = m
        stops[shape] = along
    return trips, tracks, stops


def measure(route: str) -> dict:
    trips, tracks, stops = schedule(route)
    fixes, seen, unknown, off = defaultdict(dict), 0, 0, 0
    last = {}
    for row in recorded(route):
        seen += 1
        if row["trip"] not in trips:
            unknown += 1
            continue
        shape = trips[row["trip"]][1]
        key = row["trip"], row["vehicle"]
        m = tracks[shape].place(float(row["lat"]), float(row["lon"]), last.get(key))
        if m is None:
            off += 1
            continue
        last[key] = m
        fixes[key][int(row["time"])] = m
    times, names = defaultdict(list), {}
    for (trip, _), found in fixes.items():
        direction, shape = trips[trip]
        along = stops[shape]
        for i, at in passages(sorted(found.items()), [m for *_, m in along]):
            times[direction, along[i][0]].append(at)
            names[along[i][0]] = along[i][1]
    rows = [
        {"direction": d, "stop": s, "name": names[s], "hour": h, **found}
        for (d, s, h), found in sorted(bunching(times).items())
    ]
    return {
        "route": route,
        "positions": seen,
        "trip_not_in_schedule": unknown,
        "off_route": off,
        "passages": sum(map(len, times.values())),
        "rows": rows,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("command", choices=["days", "measure"])
    parser.add_argument("--route", default="504")
    args = parser.parse_args()
    found = days()
    whole = sum(found.values())
    need = LEARN_DAYS + HIDDEN_DAYS
    for day, ok in found.items():
        print(day, "complete" if ok else "incomplete")
    print(f"{whole} complete days of the {need} needed: {'enough' if whole >= need else 'BLOCKED'}")
    if args.command == "days":
        return
    result = measure(args.route)
    out = LAB / f"bunching-{args.route}.json"
    out.write_text(json.dumps(result, indent=1), encoding="utf8")
    gaps = sum(r["gaps"] for r in result["rows"])
    close = sum(r["bunched"] for r in result["rows"])
    print({k: v for k, v in result.items() if k != "rows"})
    if gaps:
        print(f"{gaps} gaps, {100 * close / gaps:.1f}% bunched")
    if whole < need:
        print("A look at the method only. Not a result: too few days, and none held back.")


if __name__ == "__main__":
    main()
