"""How buses and streetcars move on the map between reports, tuned each night against the
previous day.

The map moves each vehicle along its pattern at its route's usual pace for the hour
(analytics.ttc_surface_pace, from 28 days of stop passages). The usual pace knows nothing
about today: a closed lane or a storm slows every bus on a street. The traffic layer
measures each stop-to-stop segment's speed over the last half hour against its usual speed
(transit.traffic). This module decides how much of that live ratio to blend into the pace:

    pace = usual pace x (live speed / usual speed) ^ weight

with one weight for buses and one for streetcars, from 0 (ignore traffic, as before) to 1
(follow it fully).

1. Each night, every pair of consecutive stop passages of the previous service day is
   replayed: the time the vehicle took between the two stops against the time each weight
   would have predicted, using only the segment speeds measured before the vehicle reached
   the first stop. The sums of absolute errors per mode and weight are stored
   (forecast.motion_days), about ten rows a day.
2. The candidate weights are those with the smallest total error over the 14 days before
   yesterday. They are tested on yesterday against the weights already live and against no
   blending, and go live only if they beat both, as the arrival corrections do
   (transit.forecast).
"""

import logging
from datetime import date, datetime, timedelta

from transit import forecast
from transit.db import connect
from transit.forecast import TORONTO

logger = logging.getLogger(__name__)

KIND = "motion_pace"
METHOD = "traffic_weighted_pace"
WEIGHTS = (0.0, 0.25, 0.5, 0.75, 1.0)
MODES = ("bus", "streetcar")
RATIO_LIMITS = (0.3, 2.0)
PACE_LIMITS = (0.4, 2.5)  # As web.surface.PACE_LIMITS.
TRAIN_DAYS = 14
MIN_TEST_STEPS = 5000
MIN_LIVE_STEPS, MIN_LIVE_SECONDS, MIN_USUAL_STEPS = 3, 90, 40  # As transit.traffic.
DAY_STARTS_HOUR = 3

# Steps between consecutive measured passages of a vehicle (passages are kept at the
# stops whose timetable times are measured, so a step often spans several segments), with
# the live and usual speeds summed over the segments in between that have both.
# The planner cannot estimate the window function, so the steps and the bins they need are
# put in analysed temporary tables first; joined directly, they ran for many minutes.
STEPS_SQL = """
CREATE TEMP TABLE motion_steps ON COMMIT DROP AS
WITH p AS (
  SELECT vehicle_id, pattern_id, route_id, direction_id, stop_id, passed_at,
         lead(stop_id) OVER w AS next_stop, lead(passed_at) OVER w AS next_at,
         lead(pattern_id) OVER w AS next_pattern
  FROM normalized.ttc_surface_passages
  WHERE passed_at >= %(start)s AND passed_at < %(end)s
  WINDOW w AS (PARTITION BY vehicle_id ORDER BY passed_at))
SELECT row_number() OVER () AS step_id, p.pattern_id, p.route_id, p.direction_id,
         a.stop_order AS from_order, b.stop_order AS to_order,
         extract(epoch FROM p.next_at - p.passed_at)::float8 AS actual,
         b.offset_seconds - a.offset_seconds AS scheduled,
         date_bin('15 minutes', p.passed_at, timestamptz '2000-01-01') AS bin,
         extract(hour FROM p.passed_at AT TIME ZONE 'America/Toronto')::int AS hour,
         CASE extract(isodow FROM p.passed_at AT TIME ZONE 'America/Toronto')
           WHEN 6 THEN 'saturday' WHEN 7 THEN 'sunday' ELSE 'weekday' END AS day_type
  FROM p
  JOIN normalized.ttc_surface_pattern_stops a
    ON a.feed_version = %(version)s AND a.pattern_id = p.pattern_id AND a.stop_id = p.stop_id
  JOIN normalized.ttc_surface_pattern_stops b
    ON b.feed_version = %(version)s AND b.pattern_id = p.pattern_id
   AND b.stop_id = p.next_stop AND b.stop_order > a.stop_order
  WHERE p.next_pattern = p.pattern_id
    AND p.next_at - p.passed_at BETWEEN interval '5 seconds' AND interval '20 minutes'
    AND b.offset_seconds > a.offset_seconds
"""

BINS_SQL = """
CREATE TEMP TABLE motion_bins ON COMMIT DROP AS
SELECT from_stop, to_stop, bin_start, metres, seconds, steps
  FROM normalized.ttc_segment_speeds
  WHERE bin_start >= %(start)s - interval '30 minutes' AND bin_start < %(end)s
"""

REPLAY_SQL = """
-- The two bins before the one the vehicle was in: only what was known at the time.
WITH segments AS (
  SELECT s.step_id,
         sum(coalesce(b1.metres, 0) + coalesce(b2.metres, 0)) AS live_metres,
         sum(coalesce(b1.seconds, 0) + coalesce(b2.seconds, 0)) AS live_seconds,
         sum(coalesce(b1.steps, 0) + coalesce(b2.steps, 0)) AS live_steps,
         sum(u.metres) AS usual_metres, sum(u.seconds) AS usual_seconds,
         min(u.steps) AS usual_steps
  FROM motion_steps s
  JOIN normalized.ttc_surface_pattern_stops x
    ON x.feed_version = %(version)s AND x.pattern_id = s.pattern_id
   AND x.stop_order >= s.from_order AND x.stop_order < s.to_order
  JOIN normalized.ttc_surface_pattern_stops y
    ON y.feed_version = %(version)s AND y.pattern_id = s.pattern_id
   AND y.stop_order = x.stop_order + 1
  JOIN normalized.ttc_segment_speed_usual u
    ON u.from_stop = x.stop_id AND u.to_stop = y.stop_id
   AND u.day_type = s.day_type AND u.hour = s.hour AND u.steps >= %(usual_steps)s
  LEFT JOIN motion_bins b1 ON b1.from_stop = x.stop_id AND b1.to_stop = y.stop_id
   AND b1.bin_start = s.bin - interval '15 minutes'
  LEFT JOIN motion_bins b2 ON b2.from_stop = x.stop_id AND b2.to_stop = y.stop_id
   AND b2.bin_start = s.bin - interval '30 minutes'
  WHERE b1.steps IS NOT NULL OR b2.steps IS NOT NULL
  GROUP BY s.step_id)
SELECT r.mode, s.actual, s.scheduled, pace.pace,
       coalesce(g.live_metres, 0) AS live_metres, coalesce(g.live_seconds, 0) AS live_seconds,
       coalesce(g.live_steps, 0) AS live_steps, g.usual_metres, g.usual_seconds, g.usual_steps
FROM motion_steps s
JOIN normalized.ttc_surface_routes r
  ON r.feed_version = %(version)s AND r.route_id = s.route_id
JOIN analytics.ttc_surface_pace pace
  ON pace.feed_version = %(version)s AND pace.route_id = s.route_id
 AND pace.direction_id = s.direction_id AND pace.hour = s.hour
LEFT JOIN segments g USING (step_id)
"""


def clamp(value: float, limits: tuple[float, float]) -> float:
    return min(max(value, limits[0]), limits[1])


def ratio(live_metres, live_seconds, live_steps, usual_metres, usual_seconds, usual_steps):
    """Live speed over usual speed for a segment, or None without enough of either."""
    if live_steps < MIN_LIVE_STEPS or live_seconds < MIN_LIVE_SECONDS:
        return None
    if not usual_steps or usual_steps < MIN_USUAL_STEPS or not usual_seconds or not usual_metres:
        return None
    if live_metres <= 0:
        return RATIO_LIMITS[0]
    return clamp((live_metres / live_seconds) / (usual_metres / usual_seconds), RATIO_LIMITS)


def predicted_seconds(scheduled: float, pace: float, live_ratio: float | None, weight: float):
    adjusted = clamp(pace, PACE_LIMITS) * (live_ratio**weight if live_ratio else 1.0)
    return scheduled / clamp(adjusted, PACE_LIMITS)


def replay(rows) -> dict:
    """{(mode, weight): {"n", "abs", "within", "with_ratio"}} over replayed steps."""
    sums = {
        (m, w): {"n": 0, "abs": 0.0, "within": 0, "with_ratio": 0} for m in MODES for w in WEIGHTS
    }
    for r in rows:
        live_ratio = ratio(
            r["live_metres"],
            r["live_seconds"],
            r["live_steps"],
            r["usual_metres"],
            r["usual_seconds"],
            r["usual_steps"],
        )
        for w in WEIGHTS:
            s = sums[(r["mode"], w)]
            error = abs(
                predicted_seconds(float(r["scheduled"]), float(r["pace"]), live_ratio, w)
                - float(r["actual"])
            )
            s["n"] += 1
            s["abs"] += error
            s["within"] += error <= 60
            s["with_ratio"] += live_ratio is not None
    return sums


def day_bounds(day: date):
    start = datetime(day.year, day.month, day.day, DAY_STARTS_HOUR, tzinfo=TORONTO)
    return start, start + timedelta(days=1)


def replay_day(conn, day: date, version: str) -> int:
    """Replay one service day and store its error sums. Returns the number of steps."""
    start, end = day_bounds(day)
    params = {"start": start, "end": end, "version": version, "usual_steps": MIN_USUAL_STEPS}
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(STEPS_SQL, params)
        cur.execute(BINS_SQL, params)
        cur.execute("CREATE INDEX ON motion_bins (from_stop, to_stop, bin_start)")
        cur.execute("ANALYZE motion_steps")
        cur.execute("ANALYZE motion_bins")
        sums = replay(cur.execute(REPLAY_SQL, params))
    with conn.transaction():
        conn.execute("DELETE FROM forecast.motion_days WHERE service_date = %s", (day,))
        for (mode, weight), s in sums.items():
            if s["n"]:
                conn.execute(
                    """INSERT INTO forecast.motion_days (service_date, mode, weight, steps,
                         abs_error, within_minute, with_ratio)
                       VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                    (day, mode, weight, s["n"], s["abs"], s["within"], s["with_ratio"]),
                )
    return sum(s["n"] for (_, w), s in sums.items() if w == 0.0)


def day_sums(conn, first: date, last: date) -> dict:
    rows = conn.execute(
        """SELECT mode, weight, sum(steps) AS n, sum(abs_error) AS abs,
                  sum(within_minute) AS within, sum(with_ratio) AS with_ratio
           FROM forecast.motion_days WHERE service_date BETWEEN %s AND %s
           GROUP BY 1, 2""",
        (first, last),
    ).fetchall()
    return {(r["mode"], float(r["weight"])): r for r in rows}


def choose(sums: dict) -> dict:
    """The weight with the smallest mean error for each mode with data."""
    weights = {}
    for mode in MODES:
        options = [(sums[(mode, w)]["abs"] / sums[(mode, w)]["n"], w) for w in WEIGHTS
                   if (mode, w) in sums and sums[(mode, w)]["n"]]  # fmt: skip
        if options:
            weights[mode] = min(options)[1]
    return weights


def score(sums: dict, weights: dict) -> dict:
    """Mean error of `weights` (missing modes at 0) against no blending, per mode and in
    all, in the shape forecast.store_scores records."""
    out, total = {}, {"n": 0, "base": 0.0, "base_in": 0, "abs": 0.0, "in": 0}
    for mode in MODES:
        base, chosen = sums.get((mode, 0.0)), sums.get((mode, weights.get(mode, 0.0)))
        if not base or not chosen or not base["n"]:
            continue
        n = base["n"]
        out[(mode, 0)] = {
            "samples": n,
            "ttc_mae": float(base["abs"]) / n,
            "ttc_within_minute": float(base["within"]) / n,
            "mae": float(chosen["abs"]) / n,
            "within_minute": float(chosen["within"]) / n,
            "coverage": None,
            "width": None,
        }
        total["n"] += n
        total["base"] += float(base["abs"])
        total["base_in"] += float(base["within"])
        total["abs"] += float(chosen["abs"])
        total["in"] += float(chosen["within"])
    if total["n"]:
        n = total["n"]
        out[("all", 0)] = {
            "samples": n,
            "ttc_mae": total["base"] / n,
            "ttc_within_minute": total["base_in"] / n,
            "mae": total["abs"] / n,
            "within_minute": total["in"] / n,
            "coverage": None,
            "width": None,
        }
    return out


def load_live(conn) -> dict | None:
    """{mode: weight} of the live tuning, or None before the first is promoted."""
    row = conn.execute(
        "SELECT params FROM forecast.models WHERE kind = %s AND status = 'live'", (KIND,)
    ).fetchone()
    return row["params"]["weights"] if row else None


def train(database_url: str, version: str, today: date | None = None) -> dict:
    today = today or datetime.now(TORONTO).date()
    test_day = today - timedelta(days=1)
    last, first = test_day - timedelta(days=1), test_day - timedelta(days=TRAIN_DAYS)
    with connect(database_url) as conn:
        steps = replay_day(conn, test_day, version)
        history = day_sums(conn, first, last)
        if not history or steps < MIN_TEST_STEPS:
            return {
                "status": "skipped",
                "reason": f"{steps} steps replayed, history {bool(history)}",
            }
        test = day_sums(conn, test_day, test_day)
        live_row = conn.execute(
            "SELECT model_id, params FROM forecast.models WHERE kind = %s AND status = 'live'",
            (KIND,),
        ).fetchone()
        live = live_row["params"]["weights"] if live_row else None
        weights = choose(history)
        scores, live_scores = score(test, weights), score(test, live or {})
        overall, live_overall = scores[("all", 0)], live_scores[("all", 0)]
        beats_base = overall["mae"] < overall["ttc_mae"]
        promote = beats_base and (live is None or overall["mae"] <= live_overall["mae"])
        reason = (
            "beat the usual pace alone and the live tuning on the test day"
            if promote
            else "did not beat the usual pace alone on the test day"
            if not beats_base
            else "did not beat the live tuning on the test day"
        )
        with conn.transaction():
            forecast.store_scores(
                conn, KIND, test_day, live_scores, live_row and live_row["model_id"]
            )
            model_id = forecast.store_model(
                conn,
                KIND,
                METHOD,
                (first, last, test_day),
                int(sum(float(history[(m, 0.0)]["n"]) for m in MODES if (m, 0.0) in history)),
                {"weights": weights, "ratio_limits": list(RATIO_LIMITS)},
                overall,
                live_overall if live else None,
                scores,
                promote,
                reason,
                live_row,
            )
    result = {
        "status": "promoted" if promote else "rejected",
        "model_id": model_id,
        "weights": weights,
        "test_day": str(test_day),
        "test_steps": steps,
        "usual_pace_mae": round(overall["ttc_mae"], 1),
        "candidate_mae": round(overall["mae"], 1),
        "live_mae": round(live_overall["mae"], 1) if live else None,
    }
    logger.info("motion tuning %s", result)
    return result


def adjusted_pace(pace: float, mode: str, live_ratio: float | None, weights: dict | None):
    """The pace to move a vehicle at, given its segment's live ratio and the live tuning."""
    weight = (weights or {}).get(mode, 0.0)
    if not live_ratio or not weight:
        return pace
    return pace * clamp(live_ratio, RATIO_LIMITS) ** weight
