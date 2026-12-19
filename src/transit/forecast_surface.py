"""Torontrack's own bus and streetcar arrival times: the subway method (transit.forecast)
applied to TTC's surface predictions.

The collector keeps what TTC predicted for each vehicle and stop when it was first 10, 5
and 2 minutes away (normalized.ttc_surface_countdowns, a few days only). Each night the
previous service day's countdowns are paired with the stop passages measured from vehicle
positions (the same vehicle at the same stop, nearest in time), and the errors are reduced
to a histogram in 15-second bins per route, direction, time of day and lead
(forecast.surface_error_days). The pairs themselves are then no longer needed. About
270,000 countdowns a day become a few thousand histogram rows, so 28 days of history cost
megabytes rather than gigabytes.

Training sums 28 days of histograms by group (all routes, route and direction, then time
of day and day type), takes the 10th, 50th and 90th percentiles, shrinks small groups toward
the larger group above them, and is tested and promoted exactly as the subway correction is.
Percentiles and errors computed from bins are within half a bin (7.5 seconds) of the exact
figures.
"""

import logging
from datetime import date, datetime, time, timedelta

from transit import forecast
from transit.db import connect
from transit.forecast import BAND_OF_HOUR, LEADS, SHRINK, TORONTO, key_at

logger = logging.getLogger(__name__)

KIND = "surface_arrival"
METHOD = "shrunk_histogram_quantiles"
BIN = 15  # Seconds per histogram bin.
LOW, HIGH = -600, 1200  # Errors outside this range are not countdown error (detours, swaps).
BINS = (HIGH - LOW) // BIN
DAY_STARTS = time(3)  # A bus service day runs 03:00 to 03:00 Toronto time.
MIN_TEST_SAMPLES = 2000
LEVELS = forecast.LEVELS[:3]  # All routes; route and direction; time of day.

# The first time each vehicle was 10, 5 and 2 minutes from each stop: run after every
# surface trip update. A vehicle passes the same stop again only after a round trip, so a
# countdown within 30 minutes of an earlier one at the same stop is the same visit. Only
# stops where passages are measured (transit.ttc.matching.measured_stops) are kept: a
# countdown elsewhere can never be paired, and those were nine rows in ten.
RECORD_SQL = """
    INSERT INTO normalized.ttc_surface_countdowns (vehicle_id, stop_id, route_id, lead, said)
    SELECT p.vehicle_id, p.stop_id, p.route_id, l.lead, p.predicted_arrival
    FROM normalized.ttc_surface_predictions p
    CROSS JOIN (VALUES (2), (5), (10)) AS l (lead)
    WHERE p.vehicle_id IS NOT NULL
      AND (%(stops)s::text[] IS NULL OR p.stop_id = ANY(%(stops)s::text[]))
      AND p.predicted_arrival > %(at)s + make_interval(mins => l.lead - 1)
      AND p.predicted_arrival <= %(at)s + make_interval(mins => l.lead)
      AND NOT EXISTS (
        SELECT 1 FROM normalized.ttc_surface_countdowns c
        WHERE c.vehicle_id = p.vehicle_id AND c.stop_id = p.stop_id AND c.lead = l.lead
          AND c.said > p.predicted_arrival - interval '30 minutes')
"""


def record(conn, at: datetime, stops: list[str] | None = None) -> int:
    """Keep the countdowns of the surface predictions just written, as of feed time `at`,
    at `stops` only when given."""
    return conn.execute(RECORD_SQL, {"at": at, "stops": stops}).rowcount


def day_bounds(day: date) -> tuple[datetime, datetime]:
    start = datetime.combine(day, DAY_STARTS, TORONTO)
    return start, datetime.combine(day + timedelta(days=1), DAY_STARTS, TORONTO)


def summarize_day(conn, day: date) -> int:
    """Pair a service day's countdowns with measured passages and store the errors as
    histograms. Replaces that day's rows, so it can be rerun."""
    start, end = day_bounds(day)
    rows = conn.execute(
        """WITH c AS (
             SELECT vehicle_id, stop_id, route_id, lead, said
             FROM normalized.ttc_surface_countdowns WHERE said >= %(start)s AND said < %(end)s),
           p AS (
             SELECT vehicle_id, stop_id, route_id, direction_id, passed_at
             FROM normalized.ttc_surface_passages
             WHERE passed_at >= %(start)s + make_interval(secs => %(low)s)
               AND passed_at < %(end)s + make_interval(secs => %(high)s)),
           pairs AS (
             SELECT DISTINCT ON (c.vehicle_id, c.stop_id, c.lead, c.said)
                    c.route_id, p.direction_id, c.lead,
                    extract(hour FROM c.said AT TIME ZONE 'America/Toronto')::int AS hour,
                    extract(epoch FROM p.passed_at - c.said) AS error
             FROM c JOIN p USING (vehicle_id, stop_id, route_id)
             WHERE p.passed_at >= c.said + make_interval(secs => %(low)s)
               AND p.passed_at < c.said + make_interval(secs => %(high)s)
             ORDER BY c.vehicle_id, c.stop_id, c.lead, c.said,
                      abs(extract(epoch FROM p.passed_at - c.said)))
           SELECT route_id, direction_id, lead, hour,
                  floor((error - %(low)s) / %(bin)s)::int AS bin, count(*) AS n
           FROM pairs GROUP BY 1, 2, 3, 4, 5""",
        {"start": start, "end": end, "low": LOW, "high": HIGH, "bin": BIN},
    ).fetchall()
    day_type = forecast.day_type_of(day)
    hist: dict[tuple, list[int]] = {}
    for r in rows:
        key = (r["route_id"], r["direction_id"], BAND_OF_HOUR[r["hour"]], r["lead"])
        counts = hist.setdefault(key, [0] * BINS)
        counts[r["bin"]] += r["n"]
    with conn.transaction():
        conn.execute("DELETE FROM forecast.surface_error_days WHERE service_date = %s", (day,))
        with (
            conn.cursor() as cur,
            cur.copy(
                """COPY forecast.surface_error_days (service_date, route_id, direction_id,
                 day_type, band, lead, samples, counts) FROM STDIN"""
            ) as copy,
        ):
            for (route, direction, band, lead), counts in hist.items():
                copy.write_row((day, route, direction, day_type, band, lead, sum(counts), counts))
    return sum(sum(c) for c in hist.values())


def quantiles(counts: list[int], probabilities=(0.1, 0.5, 0.9)) -> tuple[float, ...]:
    """Percentiles of a histogram, interpolated within the bin they fall in."""
    total = sum(counts)
    out, cumulative, i = [], 0, 0
    for p in probabilities:
        target = p * total
        while i < len(counts) and cumulative + counts[i] < target:
            cumulative += counts[i]
            i += 1
        inside = (target - cumulative) / counts[i] if i < len(counts) and counts[i] else 0.0
        out.append(LOW + BIN * (i + inside))
    return tuple(out)


def histograms(conn, first: date, last: date) -> list[dict]:
    return conn.execute(
        """SELECT route_id, direction_id, day_type, band, lead, counts
           FROM forecast.surface_error_days WHERE service_date BETWEEN %s AND %s""",
        (first, last),
    ).fetchall()


def fit(rows: list[dict]) -> tuple[dict, int]:
    """{key: (samples, q10, q50, q90)} in forecast's key shape (stop_id always None)."""
    summed: dict[tuple, list[int]] = {}
    for r in rows:
        values = {**r, "stop_id": None}
        for level in range(len(LEVELS)):
            key = key_at(level, **values)
            counts = summed.setdefault(key, [0] * BINS)
            for i, n in enumerate(r["counts"]):
                counts[i] += n
    model, total = {}, 0
    for level in range(len(LEVELS)):
        for key, counts in summed.items():
            if sum(k is not None for k in key) != len(LEVELS[level]):
                continue
            n = sum(counts)
            q = quantiles(counts)
            if level == 0:
                total += n
            else:
                values = dict(zip(forecast.COLUMNS, key, strict=True))
                parent = model.get(key_at(level - 1, **values))
                if parent is not None:
                    w = n / (n + SHRINK)
                    q = tuple(w * a + (1 - w) * b for a, b in zip(q, parent[1:], strict=True))
            model[key] = (n, *q)
    return model, total


def evaluate(model: dict | None, rows: list[dict]) -> dict:
    """Accuracy of TTC's countdown and of the corrected time on one day's histograms, by
    route and lead and overall, with each bin's errors taken at the bin's centre."""
    groups: dict[tuple, dict] = {}
    for r in rows:
        q = model and forecast.lookup(
            model, r["route_id"], r["direction_id"], None, r["day_type"], r["band"], r["lead"]
        )
        low, mid, high = (
            tuple(max(-forecast.MAX_SHIFT, min(forecast.MAX_SHIFT, v)) for v in q)
            if q
            else (0.0, 0.0, 0.0)
        )
        for key in ((r["route_id"], r["lead"]), ("all", r["lead"]), ("all", 0)):
            g = groups.setdefault(
                key,
                {"n": 0, "ttc": 0.0, "ttc_in": 0, "model": 0.0, "model_in": 0, "cov": 0, "w": 0.0},
            )
            for i, n in enumerate(r["counts"]):
                if not n:
                    continue
                e = LOW + BIN * (i + 0.5)
                g["n"] += n
                g["ttc"] += n * abs(e)
                g["ttc_in"] += n * (abs(e) <= 60)
                g["model"] += n * abs(e - mid)
                g["model_in"] += n * (abs(e - mid) <= 60)
                g["cov"] += n * (low <= e <= high)
                g["w"] += n * (high - low)
    return {
        key: {
            "samples": g["n"],
            "ttc_mae": g["ttc"] / g["n"],
            "ttc_within_minute": g["ttc_in"] / g["n"],
            "mae": g["model"] / g["n"],
            "within_minute": g["model_in"] / g["n"],
            "coverage": g["cov"] / g["n"],
            "width": g["w"] / g["n"],
        }
        for key, g in groups.items()
        if g["n"]
    }


def load_model(conn, model_id: int) -> dict:
    rows = conn.execute(
        """SELECT route_id, direction_id, day_type, band, lead, samples, q10, q50, q90
           FROM forecast.surface_corrections WHERE model_id = %s""",
        (model_id,),
    ).fetchall()
    return {
        (r["route_id"], r["direction_id"], None, r["day_type"], r["band"], r["lead"]): (
            r["samples"],
            r["q10"],
            r["q50"],
            r["q90"],
        )
        for r in rows
    }


def load_live(conn) -> dict | None:
    live = conn.execute(
        "SELECT model_id FROM forecast.models WHERE kind = %s AND status = 'live'", (KIND,)
    ).fetchone()
    return load_model(conn, live["model_id"]) if live else None


def correction(model, route_id, direction_id, at: datetime, seconds_ahead: float, now: datetime):
    """(q10, q50, q90) seconds for a bus or streetcar due `seconds_ahead` from now, or None."""
    if not model or direction_id is None:
        return None
    service_day = (now.astimezone(TORONTO) - timedelta(hours=DAY_STARTS.hour)).date()
    return forecast.correction(
        model,
        route_id,
        direction_id,
        None,
        forecast.day_type_of(service_day),
        forecast.band_of(at),
        seconds_ahead,
    )


def train(database_url: str, today: date | None = None) -> dict:
    """Summarise yesterday, score it, train a candidate on the 28 days before, and promote
    it if it beats TTC's countdown and the live correction on yesterday."""
    today = today or datetime.now(TORONTO).date()
    test_day = today - timedelta(days=1)
    last, first = test_day - timedelta(days=1), test_day - timedelta(days=forecast.TRAIN_DAYS)
    with connect(database_url) as conn:
        summarized = summarize_day(conn, test_day)
        days = conn.execute(
            """SELECT count(DISTINCT service_date) AS n FROM forecast.surface_error_days
               WHERE service_date BETWEEN %s AND %s""",
            (first, last),
        ).fetchone()["n"]
        if days < forecast.MIN_TRAIN_DAYS or summarized < MIN_TEST_SAMPLES:
            return {
                "status": "skipped",
                "reason": f"{days} training days and {summarized} test samples",
            }
        test = histograms(conn, test_day, test_day)
        live_row = conn.execute(
            "SELECT model_id FROM forecast.models WHERE kind = %s AND status = 'live'", (KIND,)
        ).fetchone()
        live = load_model(conn, live_row["model_id"]) if live_row else None
        model, total = fit(histograms(conn, first, last))
        return _decide(conn, test_day, first, last, model, total, live, live_row, test)


def _decide(conn, test_day, first, last, model, total, live, live_row, test) -> dict:
    live_scores, scores = evaluate(live, test), evaluate(model, test)
    overall, live_overall = scores[("all", 0)], live_scores[("all", 0)]
    beats_ttc = overall["mae"] < overall["ttc_mae"]
    promote = beats_ttc and (live is None or overall["mae"] <= live_overall["mae"])
    reason = (
        "beat TTC's countdown and the live correction on the test day"
        if promote
        else "did not beat TTC's countdown on the test day"
        if not beats_ttc
        else "did not beat the live correction on the test day"
    )
    with conn.transaction():
        forecast.store_scores(conn, KIND, test_day, live_scores, live_row and live_row["model_id"])
        model_id = forecast.store_model(
            conn,
            KIND,
            METHOD,
            (first, last, test_day),
            total,
            {"shrink": SHRINK, "bin_seconds": BIN, "leads": list(LEADS)},
            overall,
            live_overall if live else None,
            scores,
            promote,
            reason,
            live_row,
        )
        with (
            conn.cursor() as cur,
            cur.copy(
                """COPY forecast.surface_corrections (model_id, route_id, direction_id, day_type,
                 band, lead, samples, q10, q50, q90) FROM STDIN"""
            ) as copy,
        ):
            for (route, direction, _, day_type, band, lead), (n, q10, q50, q90) in model.items():
                copy.write_row((model_id, route, direction, day_type, band, lead, n, q10, q50, q90))
        conn.execute(
            """DELETE FROM forecast.surface_corrections c USING forecast.models m
               WHERE c.model_id = m.model_id AND m.status <> 'live'
                 AND m.trained_at < now() - make_interval(days => %s)""",
            (forecast.KEEP_REJECTED_DAYS,),
        )
    result = {
        "status": "promoted" if promote else "rejected",
        "model_id": model_id,
        "test_day": str(test_day),
        "train_samples": total,
        "test_samples": overall["samples"],
        "ttc_mae": round(overall["ttc_mae"], 1),
        "candidate_mae": round(overall["mae"], 1),
        "live_mae": round(live_overall["mae"], 1) if live else None,
        "coverage": round(overall["coverage"], 3),
    }
    logger.info("surface forecast %s", result)
    return result
