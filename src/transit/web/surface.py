"""Read queries for buses and streetcars: the stop and route network, live vehicles, and
arrivals estimated from vehicle positions.

TTC's surface feed gives positions, not predictions, and neither its trip IDs nor its
stop IDs match the published schedule. So each vehicle is matched by geometry: it is
snapped to the nearest point on one of its route's stop patterns, skipping segments that
run against its heading, and left unmatched if every pattern is more than
MATCH_DISTANCE_M away (a detour, or on its way to a garage). An arrival estimate is the
scheduled time along that pattern from the vehicle's point to the stop asked about, less
the age of its position report. Estimates are labelled as such and assume the schedule's
pace from here.
"""

from datetime import date, datetime, timedelta

from transit import forecast_motion, forecast_surface
from transit.ttc.matching import M_PER_DEG_LAT, M_PER_DEG_LON, locate, pattern_index
from transit.ttc.realtime import TORONTO

# Positions older than this are left off the map and out of estimates.
VEHICLE_FRESH = timedelta(minutes=5)
MAX_ESTIMATE = timedelta(minutes=60)
ARRIVALS_SHOWN = 10
# A route's drawn path uses its patterns that carry at least this share of the trips in
# their direction, so branches show but one-off detours do not.
PATTERN_SHARE = 0.1
PATTERNS_PER_DIRECTION = 3
# The range a route's usual pace (analytics.ttc_surface_pace) is kept within, in seconds
# of timetable per real second.
PACE_LIMITS = (0.2, 2.0)
PREDICTIONS_STALE = timedelta(minutes=3)


def network(conn, version: str) -> dict:
    """Every surface route and stop, with the routes serving each stop (for the map)."""
    routes = conn.execute(
        """SELECT route_id, short_name, long_name, mode FROM normalized.ttc_surface_routes
           WHERE feed_version = %s ORDER BY length(short_name), short_name""",
        (version,),
    ).fetchall()
    stops = conn.execute(
        """SELECT s.stop_id, s.stop_code, s.name, round(s.lat::numeric, 5)::float AS lat,
                  round(s.lon::numeric, 5)::float AS lon,
                  string_agg(DISTINCT p.route_id, ',') AS routes
           FROM normalized.ttc_surface_stops s
           JOIN normalized.ttc_surface_pattern_stops ps USING (feed_version, stop_id)
           JOIN normalized.ttc_surface_patterns p USING (feed_version, pattern_id)
           WHERE s.feed_version = %s
           GROUP BY s.stop_id, s.stop_code, s.name, s.lat, s.lon""",
        (version,),
    ).fetchall()
    return {
        "routes": [dict(r) for r in routes],
        "stop_fields": ["id", "code", "name", "lat", "lon", "routes"],
        "stops": [
            [s["stop_id"], s["stop_code"], s["name"], s["lat"], s["lon"], s["routes"].split(",")]
            for s in stops
        ],
    }


def matched_vehicles(conn, version: str, now: datetime) -> list[dict]:
    routes = pattern_index(conn, version)
    rows = conn.execute(
        """SELECT v.vehicle_id, v.route_id, coalesce(r.mode, 'bus') AS mode, v.lat, v.lon,
                  v.bearing, v.speed_mps, v.occupancy, v.reported_at
           FROM normalized.ttc_vehicles v
           LEFT JOIN normalized.ttc_surface_routes r
             ON r.feed_version = %s AND r.route_id = v.route_id
           WHERE v.reported_at > %s ORDER BY v.vehicle_id""",
        (version, now - VEHICLE_FRESH),
    ).fetchall()
    out = []
    for r in rows:
        match = locate(r["lat"], r["lon"], r["bearing"], routes.get(r["route_id"], []))
        out.append(
            {
                **r,
                "pattern": match[0] if match else None,
                "position": match[1] if match else None,
            }
        )
    return out


def _offset_at(pattern: dict, position: float) -> float:
    offsets = pattern["offsets"]
    i = min(int(position), len(offsets) - 1)
    j = min(i + 1, len(offsets) - 1)
    return offsets[i] + (position - i) * (offsets[j] - offsets[i])


# Bunching: two vehicles on the same route pattern closer together than BUNCH_SECONDS of
# timetable, on a route scheduled at least BUNCH_MIN_HEADWAY apart this hour. Vehicles
# within BUNCH_END_STOPS of either end of their pattern are left out, since buses wait
# together at terminals; so are reports older than BUNCH_FRESH.
BUNCH_SECONDS = 90
BUNCH_MIN_HEADWAY = 360
BUNCH_END_STOPS = 2
BUNCH_FRESH = timedelta(minutes=2)


def service_hour(now: datetime) -> tuple[date, int]:
    """The GTFS service day and hour (4 to 27) of a moment in Toronto."""
    local = now.astimezone(TORONTO)
    if local.hour < 4:
        return local.date() - timedelta(days=1), local.hour + 24
    return local.date(), local.hour


def scheduled_headways(conn, now: datetime) -> dict[tuple, float]:
    """{(route, direction): seconds}: the median scheduled gap this service hour, from the
    latest loaded service day on the same day of the week."""
    day, hour = service_hour(now)
    rows = conn.execute(
        """SELECT route_id, direction_id,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY scheduled_headway_seconds) AS h
           FROM analytics.ttc_surface_scheduled
           WHERE service_hour = %(hour)s AND service_date = (
                 SELECT max(service_date) FROM analytics.ttc_surface_scheduled
                 WHERE extract(isodow FROM service_date) = %(dow)s)
           GROUP BY 1, 2""",
        {"hour": hour, "dow": day.isoweekday()},
    ).fetchall()
    return {(r["route_id"], r["direction_id"]): float(r["h"]) for r in rows}


def bunched(matched: list[dict], now: datetime, headways: dict[tuple, float]) -> list[dict]:
    """Pairs of TTC vehicles running bunched now, closest first."""
    by_pattern: dict = {}
    for v in matched:
        pattern = v["pattern"]
        if not pattern or ":" in str(pattern["pattern_id"]) or now - v["reported_at"] > BUNCH_FRESH:
            continue
        last = len(pattern["offsets"]) - 1
        if not BUNCH_END_STOPS <= v["position"] <= last - BUNCH_END_STOPS:
            continue
        at = _offset_at(pattern, v["position"])
        by_pattern.setdefault(pattern["pattern_id"], []).append((at, v))
    pairs = []
    for found in by_pattern.values():
        found.sort(key=lambda item: item[0])
        for (behind_at, behind), (ahead_at, ahead) in zip(found, found[1:], strict=False):
            pattern = ahead["pattern"]
            scheduled = headways.get((ahead["route_id"], pattern["direction_id"]))
            apart = ahead_at - behind_at
            if scheduled is None or scheduled < BUNCH_MIN_HEADWAY or apart >= BUNCH_SECONDS:
                continue
            pairs.append(
                {
                    "route": ahead["route_id"],
                    "towards": pattern["towards"],
                    "vehicles": [ahead["vehicle_id"], behind["vehicle_id"]],
                    "apart_seconds": round(apart),
                    "scheduled_seconds": round(scheduled),
                }
            )
    return sorted(pairs, key=lambda b: b["apart_seconds"])


def typical_pace(conn, version: str) -> dict[tuple, float]:
    """{(route, direction, hour): pace}: how many seconds of timetable a route's vehicles
    cover per real second at that hour (Toronto time), from the dbt model
    analytics.ttc_surface_pace, which the scheduled transform rebuilds. Empty until it has
    been built for this schedule version; vehicles then move at the timetable's pace."""
    rows = conn.execute(
        """SELECT route_id, direction_id, hour, pace FROM analytics.ttc_surface_pace
           WHERE feed_version = %s""",
        (version,),
    ).fetchall()
    return {(r["route_id"], r["direction_id"], r["hour"]): float(r["pace"]) for r in rows}


def patterns(conn, version: str) -> dict:
    """Every pattern vehicles are matched to, as [lon, lat, timetable seconds] per stop, so
    the browser can move a vehicle along its route between position reports; and, where
    known, the streets it runs along as [lon, lat, fractional stop index] points."""
    index = [p for ps in pattern_index(conn, version).values() for p in ps]
    return {
        "patterns": {
            p["pattern_id"]: [
                [round(x / M_PER_DEG_LON, 5), round(y / M_PER_DEG_LAT, 5), offset]
                for (x, y), offset in zip(p["xy"], p["offsets"], strict=True)
            ]
            for p in index
        },
        "streets": {
            p["pattern_id"]: [
                [round(lon, 5), round(lat, 5), round(pos, 3)] for lat, lon, pos in p["path"]
            ]
            for p in index
            if p.get("path")
        },
    }


def vehicles(
    matched: list[dict],
    now: datetime,
    pace: dict | None = None,
    traffic: dict | None = None,
    weights: dict | None = None,
) -> dict:
    """Every vehicle with, when matched to a pattern, what moving it needs (motion.js):
    the pattern, its fractional stop position, the report time (epoch seconds), whether it
    reported standing still, and its pace (1.0 = timetable): its route's usual pace this
    hour where measured. `pace_source` says which (usual or timetable). With a live motion
    tuning (transit.forecast_motion), the usual pace is blended with the live speed of the
    segment the vehicle is on, `traffic` {(from_stop, to_stop): live/usual}, and
    `pace_source` is "traffic"."""
    newest = max((v["reported_at"] for v in matched), default=None)
    hour = now.astimezone(TORONTO).hour
    pace = pace or {}

    def motion(v):
        if not v["pattern"]:
            return [None, None, None, None]
        key = (v["route_id"], v["pattern"]["direction_id"], hour)
        chosen, source = (pace[key], "usual") if key in pace else (1.0, "timetable")
        stops, at = v["pattern"]["stops"], int(v["position"])
        if source == "usual" and traffic and weights and at + 1 < len(stops):
            live_ratio = traffic.get((stops[at], stops[at + 1]))
            tuned = forecast_motion.adjusted_pace(chosen, v["mode"], live_ratio, weights)
            if tuned != chosen:
                chosen, source = tuned, "traffic"
        return [
            v["pattern"]["pattern_id"],
            round(v["position"], 4),
            round(min(max(chosen, PACE_LIMITS[0]), PACE_LIMITS[1]), 3),
            source,
        ]

    return {
        "as_of": newest,
        "stale": newest is None or now - newest > timedelta(minutes=2),
        "matched": sum(1 for v in matched if v["pattern"]),
        "fields": [
            "id",
            "route",
            "mode",
            "lat",
            "lon",
            "bearing",
            "towards",
            "occupancy",
            "reported",
            "stopped",
            "pattern",
            "position",
            "pace",
            "pace_source",
        ],  # fmt: skip
        "vehicles": [
            [
                v["vehicle_id"],
                v["route_id"],
                v["mode"],
                round(v["lat"], 5),
                round(v["lon"], 5),
                v["bearing"],
                v["pattern"]["towards"] if v["pattern"] else None,
                v["occupancy"],
                int(v["reported_at"].timestamp()),
                v.get("speed_mps") == 0,
                *motion(v),
            ]
            for v in matched
        ],
    }


def stop(
    conn, version: str, stop_id: str, matched: list[dict], now: datetime, model: dict | None = None
) -> dict | None:
    info = conn.execute(
        """SELECT stop_id, stop_code, name, lat, lon FROM normalized.ttc_surface_stops
           WHERE feed_version = %s AND stop_id = %s""",
        (version, stop_id),
    ).fetchone()
    if info is None:
        return None
    routes = conn.execute(
        """SELECT DISTINCT r.route_id, r.short_name, r.long_name, r.mode, p.towards
           FROM normalized.ttc_surface_pattern_stops ps
           JOIN normalized.ttc_surface_patterns p USING (feed_version, pattern_id)
           JOIN normalized.ttc_surface_routes r USING (feed_version, route_id)
           WHERE ps.feed_version = %s AND ps.stop_id = %s
           ORDER BY r.short_name, p.towards""",
        (version, stop_id),
    ).fetchall()
    short_names = {r["route_id"]: r["short_name"] for r in routes}
    towards = {}
    for r in routes:
        towards.setdefault(r["route_id"], set()).add(r["towards"])
    estimates = estimate_arrivals(matched, stop_id, short_names, now, limit=None)
    return {
        "stop": {
            "id": info["stop_id"],
            "code": info["stop_code"],
            "name": info["name"],
            "lat": info["lat"],
            "lon": info["lon"],
        },
        "routes": [dict(r) for r in routes],
        "arrivals": with_predictions(
            estimates, predictions(conn, stop_id, now), matched, short_names, towards, now, model
        ),
    }


def predictions(conn, stop_id: str, now: datetime) -> list[dict]:
    """TTC's current predictions at a stop, or none when its feed has gone stale."""
    fresh = conn.execute(
        "SELECT feed_timestamp FROM ops.ttc_feed_state WHERE feed = 'trips_surface'"
    ).fetchone()
    if not fresh or now - fresh["feed_timestamp"] > PREDICTIONS_STALE:
        return []
    return conn.execute(
        """SELECT trip_id, route_id, vehicle_id, predicted_arrival
           FROM normalized.ttc_surface_predictions
           WHERE stop_id = %s AND predicted_arrival >= %s AND predicted_arrival <= %s
           ORDER BY predicted_arrival""",
        (stop_id, now - timedelta(seconds=30), now + MAX_ESTIMATE),
    ).fetchall()


def with_predictions(estimates, predicted, matched, short_names, towards, now, model=None):
    """The operator's predictions where it has them (TTC's, or a neighbouring agency's),
    our estimates for other vehicles. A prediction replaces the estimate for the same
    vehicle; `source` says which each time is (prediction or estimate). With a live
    correction (transit.forecast_surface), a TTC prediction for a vehicle matched to a
    pattern is corrected and given a likely range in `range_seconds`."""
    by_vehicle = {v["vehicle_id"]: v for v in matched}
    arrivals, seen = [], set()
    for p in predicted:
        if p["route_id"] not in short_names or (p["vehicle_id"], p["route_id"]) in seen:
            continue
        seen.add((p["vehicle_id"], p["route_id"]))
        v = by_vehicle.get(p["vehicle_id"])
        pattern = v["pattern"] if v and v["route_id"] == p["route_id"] else None
        names = towards.get(p["route_id"], set())
        seconds = (p["predicted_arrival"] - now).total_seconds()
        q = forecast_surface.correction(
            model,
            p["route_id"],
            pattern and pattern["direction_id"],
            p["predicted_arrival"],
            seconds,
            now,
        )
        extra = {}
        if q:
            extra = {
                "ttc_seconds": max(0, round(seconds)),
                "range_seconds": [max(0, round(seconds + q[0])), max(0, round(seconds + q[2]))],
            }
            seconds += q[1]
        arrivals.append(
            {
                "vehicle_id": p["vehicle_id"],
                "route_id": p["route_id"],
                "short_name": short_names[p["route_id"]],
                "mode": v["mode"] if v else None,
                "towards": pattern["towards"]
                if pattern
                else (next(iter(names)) if len(names) == 1 else ""),
                "occupancy": v["occupancy"] if v else None,
                "seconds": max(0, round(seconds)),
                "source": "prediction",
                **extra,
            }
        )
    arrivals += [
        {**e, "source": "estimate"}
        for e in estimates
        if (e["vehicle_id"], e["route_id"]) not in seen
    ]
    arrivals.sort(key=lambda a: (a["seconds"], a["vehicle_id"] or ""))
    return arrivals[:ARRIVALS_SHOWN]


def estimate_arrivals(
    matched: list[dict], stop_id: str, short_names: dict, now: datetime, limit=ARRIVALS_SHOWN
):
    """The next vehicles due at a stop: scheduled time along each matched vehicle's
    pattern from its position to the stop, less the age of its report."""
    arrivals = []
    for v in matched:
        pattern = v["pattern"]
        order = pattern["order"].get(stop_id) if pattern else None
        if order is None or order < v["position"]:
            continue
        scheduled = pattern["offsets"][order] - _offset_at(pattern, v["position"])
        if scheduled > MAX_ESTIMATE.total_seconds():
            continue
        age = (now - v["reported_at"]).total_seconds()
        arrivals.append(
            {
                "vehicle_id": v["vehicle_id"],
                "route_id": v["route_id"],
                "short_name": short_names.get(v["route_id"], v["route_id"]),
                "mode": v["mode"],
                "towards": pattern["towards"],
                "occupancy": v["occupancy"],
                "seconds": max(0, round(scheduled - age)),
            }
        )
    arrivals.sort(key=lambda a: (a["seconds"], a["vehicle_id"]))
    return arrivals[:limit]


def main_patterns(patterns: list[dict]) -> list[dict]:
    """The patterns a route's drawn path uses: by trips, at least PATTERN_SHARE of their
    direction's and at most PATTERNS_PER_DIRECTION per direction."""
    shown, per_direction = [], {}
    for p in patterns:
        count = per_direction.get(p["direction_id"], 0)
        if p["share"] >= PATTERN_SHARE and count < PATTERNS_PER_DIRECTION:
            per_direction[p["direction_id"]] = count + 1
            shown.append(p)
    return shown


def route(conn, version: str, route_id: str) -> dict | None:
    meta = conn.execute(
        """SELECT route_id, short_name, long_name, mode FROM normalized.ttc_surface_routes
           WHERE feed_version = %s AND route_id = %s""",
        (version, route_id),
    ).fetchone()
    if meta is None:
        return None
    patterns = conn.execute(
        """SELECT pattern_id, direction_id, towards, trips,
                  trips::float / sum(trips) OVER (PARTITION BY direction_id) AS share
           FROM normalized.ttc_surface_patterns
           WHERE feed_version = %s AND route_id = %s
           ORDER BY direction_id, trips DESC""",
        (version, route_id),
    ).fetchall()
    shown = main_patterns(patterns)
    paths = {}
    for r in conn.execute(
        """SELECT ps.pattern_id, round(s.lon::numeric, 5)::float AS lon,
                  round(s.lat::numeric, 5)::float AS lat
           FROM normalized.ttc_surface_pattern_stops ps
           JOIN normalized.ttc_surface_stops s USING (feed_version, stop_id)
           WHERE ps.feed_version = %s AND ps.pattern_id = ANY(%s)
           ORDER BY ps.pattern_id, ps.stop_order""",
        (version, [p["pattern_id"] for p in shown]),
    ):
        paths.setdefault(r["pattern_id"], []).append([r["lon"], r["lat"]])
    return {
        "route": dict(meta),
        "patterns": [
            {
                "direction_id": p["direction_id"],
                "towards": p["towards"],
                "trips": p["trips"],
                "path": paths.get(p["pattern_id"], []),
            }
            for p in shown
        ],
    }
