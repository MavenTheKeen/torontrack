"""Torontrack's own subway arrival times, learned from how far TTC's countdowns were off.

TTC's subway feed predicts when each train reaches each platform. The collector keeps what
the countdown said 10, 5 and 2 minutes before every arrival (migration 0039), and the
arrival itself, so every past countdown has a known error. A nightly job (`transit
forecast-train`, scheduler job `forecast`) turns those errors into corrections:

1. Score yesterday. Yesterday's arrivals are compared with TTC's countdown and with the
   correction that was live yesterday (forecast.daily_scores). Neither saw yesterday when it
   was made, so this is an honest, out-of-sample record.
2. Train a candidate on the 28 service days before yesterday: for every line, direction,
   platform, day type (weekday or weekend), time of day and lead (10, 5 or 2 minutes out),
   the 10th, 50th and 90th percentiles of the error. Small groups are shrunk toward the
   larger group above them (platform -> line and time of day -> line -> all lines), weighted
   by sample count, so a platform with few arrivals borrows from its line instead of
   following noise. This is empirical Bayes in its simplest form, chosen over a fitted model
   because every number can be read back and checked.
3. Test the candidate on yesterday, which it did not see, and promote it only if it beats
   both TTC's countdown and the live correction there. Otherwise it is kept as rejected, with
   its scores, and the live correction stays.

The web process reads the live correction once an hour and applies it to predicted
arrivals: the median shifts the time, and the 10th and 90th percentiles give a likely
range. Lines without a correction of their own (the light rail lines, which have no live
data) are left as TTC or the timetable gives them.
"""

import logging
from bisect import bisect_left
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from psycopg.types.json import Jsonb

from transit.db import connect

logger = logging.getLogger(__name__)

TORONTO = ZoneInfo("America/Toronto")
KIND = "subway_arrival"
METHOD = "shrunk_quantiles"
LEADS = (2, 5, 10)  # Minutes before arrival at which the collector keeps the countdown.
TRAIN_DAYS = 28
MIN_TRAIN_DAYS = 3
MIN_TEST_SAMPLES = 1000
SHRINK = 50  # Samples at which a group's own figure and its parent's weigh the same.
MAX_SHIFT = 300  # Seconds: a correction never moves an arrival by more than this.
MAX_ERROR = 1800  # Seconds: errors larger than this are feed faults, not countdown error.
KEEP_REJECTED_DAYS = 7  # Correction rows of models that are not live are kept this long.

# Time-of-day bands by local hour of the predicted arrival.
BANDS = (
    ("night", range(0, 5)),
    ("early", range(5, 7)),
    ("am_peak", range(7, 10)),
    ("midday", range(10, 15)),
    ("pm_peak", range(15, 19)),
    ("evening", range(19, 22)),
    ("night", range(22, 24)),
)
BAND_OF_HOUR = {h: name for name, hours in BANDS for h in hours}
BAND_SQL = (
    "CASE "
    + " ".join(
        f"WHEN hour BETWEEN {hours.start} AND {hours.stop - 1} THEN '{name}'"
        for name, hours in BANDS
    )
    + " END"
)

SAMPLES_SQL = """
    SELECT e.route_id, e.direction_id, e.stop_id, v.lead,
           CASE WHEN extract(isodow FROM e.service_date) >= 6 THEN 'weekend' ELSE 'weekday' END
             AS day_type,
           extract(hour FROM v.said AT TIME ZONE 'America/Toronto')::int AS hour,
           extract(epoch FROM e.predicted_arrival - v.said)::float8 AS error
    FROM normalized.ttc_train_stop_events e
    CROSS JOIN LATERAL (VALUES (10, e.countdown_10), (5, e.countdown_5),
                               (2, e.countdown_2)) AS v (lead, said)
    WHERE v.said IS NOT NULL AND e.passed_at IS NOT NULL
      AND e.service_date BETWEEN %(first)s AND %(last)s
      AND abs(extract(epoch FROM e.predicted_arrival - v.said)) <= %(max_error)s
"""

# Levels from coarsest to finest; a key holds None where the level groups a column away.
LEVELS = (
    ("lead",),
    ("route_id", "direction_id", "lead"),
    ("route_id", "direction_id", "day_type", "band", "lead"),
    ("route_id", "direction_id", "stop_id", "day_type", "band", "lead"),
)
COLUMNS = ("route_id", "direction_id", "stop_id", "day_type", "band", "lead")


def band_of(moment: datetime) -> str:
    return BAND_OF_HOUR[moment.astimezone(TORONTO).hour]


def day_type_of(service_date: date) -> str:
    return "weekend" if service_date.isoweekday() >= 6 else "weekday"


def key_at(level: int, **values) -> tuple:
    kept = LEVELS[level]
    return tuple(values[c] if c in kept else None for c in COLUMNS)


def keys_for(route_id, direction_id, stop_id, day_type, band, lead) -> list[tuple]:
    """Keys from the finest level to the coarsest."""
    values = dict(
        route_id=route_id,
        direction_id=direction_id,
        stop_id=stop_id,
        day_type=day_type,
        band=band,
        lead=lead,
    )
    return [key_at(level, **values) for level in reversed(range(len(LEVELS)))]


def fit(conn, first: date, last: date) -> tuple[dict, int]:
    """Percentiles of the countdown error per group over [first, last], shrunk toward each
    group's parent. Returns {key: (samples, q10, q50, q90)} and the number of samples."""
    sets = ", ".join("(" + ", ".join(level) + ")" for level in LEVELS)
    rows = conn.execute(
        f"""WITH s AS (SELECT *, {BAND_SQL} AS band FROM ({SAMPLES_SQL}) raw)
            SELECT route_id, direction_id, stop_id, day_type, band, lead,
                   GROUPING(route_id, day_type, stop_id) AS grouped, count(*) AS samples,
                   percentile_cont(ARRAY[0.1, 0.5, 0.9]) WITHIN GROUP (ORDER BY error) AS q
            FROM s GROUP BY GROUPING SETS ({sets})""",
        {"first": first, "last": last, "max_error": MAX_ERROR},
    ).fetchall()
    level_of = {7: 0, 3: 1, 1: 2, 0: 3}
    by_level = {level: [] for level in range(len(LEVELS))}
    for r in rows:
        by_level[level_of[r["grouped"]]].append(r)
    model, total = {}, 0
    for level in range(len(LEVELS)):
        for r in by_level[level]:
            values = {c: r[c] for c in COLUMNS}
            key = key_at(level, **values)
            q = tuple(float(x) for x in r["q"])
            n = r["samples"]
            if level == 0:
                total += n
            else:
                parent = model.get(key_at(level - 1, **values))
                if parent is not None:
                    w = n / (n + SHRINK)
                    q = tuple(
                        w * mine + (1 - w) * theirs
                        for mine, theirs in zip(q, parent[1:], strict=True)
                    )
            model[key] = (n, *q)
    return model, total


def lookup(model: dict, route_id, direction_id, stop_id, day_type, band, lead) -> tuple | None:
    """(q10, q50, q90) for one group, from the finest level the model has. A line the model
    has never seen gets nothing rather than the all-lines figure."""
    if model.get(key_at(1, route_id=route_id, direction_id=direction_id, lead=lead)) is None:
        return None
    for key in keys_for(route_id, direction_id, stop_id, day_type, band, lead):
        if key in model:
            return model[key][1:]
    return None


def correction(model: dict, route_id, direction_id, stop_id, day_type, band, seconds_ahead):
    """(q10, q50, q90) in seconds for an arrival `seconds_ahead` away, interpolated between
    the leads the model knows, and toward no correction as the train arrives."""
    minutes = max(0.0, seconds_ahead / 60)
    known = [
        (lead, lookup(model, route_id, direction_id, stop_id, day_type, band, lead))
        for lead in LEADS
    ]
    points = [(0.0, (0.0, 0.0, 0.0))] + [(float(lead), q) for lead, q in known if q]
    if len(points) == 1:
        return None
    if minutes >= points[-1][0]:
        q = points[-1][1]
    else:
        i = bisect_left([p[0] for p in points], minutes)
        (x0, q0), (x1, q1) = points[i - 1], points[i]
        f = (minutes - x0) / (x1 - x0)
        q = tuple(a + (b - a) * f for a, b in zip(q0, q1, strict=True))
    return tuple(max(-MAX_SHIFT, min(MAX_SHIFT, v)) for v in q)


def adjust(model: dict | None, rows: list[dict], now: datetime, service_date: date) -> list[dict]:
    """Rows with route_id, direction_id, stop_id and predicted_arrival, returned with the
    arrival corrected and `earliest`, `latest` and `ttc_arrival` added. Without a model,
    or for a line it does not cover, rows come back unchanged. A train's corrected arrivals
    never run backwards along its stops."""
    if not model:
        return rows
    day_type = day_type_of(service_date)
    out, last_by_train = [], {}
    for r in sorted(rows, key=lambda r: (r.get("train_id"), r.get("stop_order", 0))):
        ahead = (r["predicted_arrival"] - now).total_seconds()
        q = correction(
            model,
            r.get("route_id"),
            r.get("direction_id"),
            r.get("stop_id"),
            day_type,
            band_of(r["predicted_arrival"]),
            ahead,
        )
        if q is None:
            out.append(r)
            continue
        ttc = r["predicted_arrival"]
        arrival = ttc + timedelta(seconds=q[1])
        train = r.get("train_id")
        if "stop_order" in r and train in last_by_train:
            arrival = max(arrival, last_by_train[train])
        if "stop_order" in r:
            last_by_train[train] = arrival
        out.append(
            {
                **r,
                "predicted_arrival": arrival,
                "ttc_arrival": ttc,
                "earliest": min(arrival, ttc + timedelta(seconds=q[0])),
                "latest": max(arrival, ttc + timedelta(seconds=q[2])),
            }
        )
    return out


def evaluate(model: dict | None, samples: list[dict]) -> dict:
    """Accuracy of TTC's countdown, and of the countdown corrected by `model`, on samples,
    by line and lead and overall."""
    groups: dict[tuple, dict] = {}

    def add(key, ttc_err, model_err, inside, width):
        g = groups.setdefault(
            key, {"n": 0, "ttc": 0.0, "ttc_in": 0, "model": 0.0, "model_in": 0, "cov": 0, "w": 0.0}
        )
        g["n"] += 1
        g["ttc"] += abs(ttc_err)
        g["ttc_in"] += abs(ttc_err) <= 60
        g["model"] += abs(model_err)
        g["model_in"] += abs(model_err) <= 60
        g["cov"] += inside
        g["w"] += width

    for s in samples:
        q = model and lookup(
            model,
            s["route_id"],
            s["direction_id"],
            s["stop_id"],
            s["day_type"],
            BAND_OF_HOUR[s["hour"]],
            s["lead"],
        )
        if q:
            q = tuple(max(-MAX_SHIFT, min(MAX_SHIFT, v)) for v in q)
            low, mid, high = q
        else:
            low = mid = high = 0.0
        e = s["error"]
        args = (e, e - mid, low <= e <= high, high - low)
        add((s["route_id"], s["lead"]), *args)
        add(("all", s["lead"]), *args)
        add(("all", 0), *args)

    def summary(g):
        n = g["n"]
        return {
            "samples": n,
            "ttc_mae": g["ttc"] / n,
            "ttc_within_minute": g["ttc_in"] / n,
            "mae": g["model"] / n,
            "within_minute": g["model_in"] / n,
            "coverage": g["cov"] / n,
            "width": g["w"] / n,
        }

    return {key: summary(g) for key, g in groups.items()}


def samples(conn, first: date, last: date) -> list[dict]:
    return conn.execute(
        SAMPLES_SQL, {"first": first, "last": last, "max_error": MAX_ERROR}
    ).fetchall()


def load_model(conn, model_id: int) -> dict:
    rows = conn.execute(
        """SELECT route_id, direction_id, stop_id, day_type, band, lead, samples, q10, q50, q90
           FROM forecast.subway_corrections WHERE model_id = %s""",
        (model_id,),
    ).fetchall()
    return {
        tuple(r[c] for c in COLUMNS): (r["samples"], r["q10"], r["q50"], r["q90"]) for r in rows
    }


def load_live(conn) -> dict | None:
    """The live subway correction, or None before the first model is promoted."""
    live = conn.execute(
        "SELECT model_id FROM forecast.models WHERE kind = %s AND status = 'live'", (KIND,)
    ).fetchone()
    return load_model(conn, live["model_id"]) if live else None


def _round(metrics: dict) -> dict:
    return {k: round(v, 4) if isinstance(v, float) else v for k, v in metrics.items()}


def store_scores(conn, kind, day, scores, live_model_id) -> None:
    """A day's record: TTC's countdown and what the site showed (the live model, if any),
    by route and lead, replacing any earlier record of that day."""
    conn.execute(
        "DELETE FROM forecast.daily_scores WHERE service_date = %s AND kind = %s", (day, kind)
    )
    live = live_model_id is not None
    for (route_id, lead), s in scores.items():
        conn.execute(
            """INSERT INTO forecast.daily_scores (service_date, kind, route_id, lead,
                 model_id, samples, ttc_mae, ttc_within_minute, mae, within_minute,
                 coverage, width)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            (
                day,
                kind,
                route_id,
                lead,
                live_model_id,
                s["samples"],
                s["ttc_mae"],
                s["ttc_within_minute"],
                s["mae"] if live else None,
                s["within_minute"] if live else None,
                s["coverage"] if live else None,
                s["width"] if live else None,
            ),
        )


def store_model(
    conn, kind, method, dates, samples, params, overall, live_overall, scores, promote, reason,
    live_row,
) -> int:  # fmt: skip
    """Record a candidate with its test scores; if promoted, retire the live model.

    The live model is retired first: only one model of a kind may be live at a time
    (models_one_live), and the check is not deferred."""
    first, last, test_day = dates
    if promote and live_row:
        conn.execute(
            """UPDATE forecast.models SET status = 'retired', retired_at = now()
               WHERE model_id = %s""",
            (live_row["model_id"],),
        )
    model_id = conn.execute(
        """INSERT INTO forecast.models (kind, method, train_from, train_to, test_date,
             samples, params, metrics, status, reason, promoted_at)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, CASE WHEN %s THEN now() END)
           RETURNING model_id""",
        (
            kind,
            method,
            first,
            last,
            test_day,
            samples,
            Jsonb(params),
            Jsonb(
                {
                    "candidate": _round(overall),
                    "live": _round(live_overall) if live_overall else None,
                    "by_line": {
                        route: _round(s)
                        for (route, lead), s in scores.items()
                        if route != "all" and lead == 2
                    },
                }
            ),
            "live" if promote else "rejected",
            reason,
            promote,
        ),
    ).fetchone()["model_id"]
    return model_id


def train(database_url: str, today: date | None = None) -> dict:
    """Score yesterday, train a candidate, test it on yesterday, and promote it if it wins."""
    today = today or datetime.now(TORONTO).date()
    test_day = today - timedelta(days=1)
    last, first = test_day - timedelta(days=1), test_day - timedelta(days=TRAIN_DAYS)
    with connect(database_url) as conn:
        coverage = conn.execute(
            """SELECT count(DISTINCT service_date) AS days FROM normalized.ttc_train_stop_events
               WHERE service_date BETWEEN %s AND %s AND countdown_2 IS NOT NULL""",
            (first, last),
        ).fetchone()
        test = samples(conn, test_day, test_day)
        if coverage["days"] < MIN_TRAIN_DAYS or len(test) < MIN_TEST_SAMPLES:
            return {
                "status": "skipped",
                "reason": f"{coverage['days']} training days and {len(test)} test samples",
            }
        live_row = conn.execute(
            "SELECT model_id FROM forecast.models WHERE kind = %s AND status = 'live'", (KIND,)
        ).fetchone()
        live = load_model(conn, live_row["model_id"]) if live_row else None
        live_scores = evaluate(live, test)
        model, total = fit(conn, first, last)
        scores = evaluate(model, test)
        overall, live_overall = scores[("all", 0)], live_scores[("all", 0)]
        beats_ttc = overall["mae"] < overall["ttc_mae"]
        beats_live = live is None or overall["mae"] <= live_overall["mae"]
        promote = beats_ttc and beats_live
        reason = (
            "beat TTC's countdown and the live correction on the test day"
            if promote
            else "did not beat TTC's countdown on the test day"
            if not beats_ttc
            else "did not beat the live correction on the test day"
        )
        with conn.transaction():
            store_scores(conn, KIND, test_day, live_scores, live_row and live_row["model_id"])
            model_id = store_model(
                conn,
                KIND,
                METHOD,
                (first, last, test_day),
                total,
                {"shrink": SHRINK, "max_shift": MAX_SHIFT, "leads": list(LEADS)},
                overall,
                live_overall if live else None,
                scores,
                promote,
                reason,
                live_row,
            )
            with conn.cursor() as cur:
                with cur.copy(
                    """COPY forecast.subway_corrections (model_id, route_id, direction_id,
                         stop_id, day_type, band, lead, samples, q10, q50, q90) FROM STDIN"""
                ) as copy:
                    for key, (n, q10, q50, q90) in model.items():
                        copy.write_row((model_id, *key, n, q10, q50, q90))
            conn.execute(
                """DELETE FROM forecast.subway_corrections c USING forecast.models m
                   WHERE c.model_id = m.model_id AND m.status <> 'live'
                     AND m.trained_at < now() - make_interval(days => %s)""",
                (KEEP_REJECTED_DAYS,),
            )
    result = {
        "status": "promoted" if promote else "rejected",
        "model_id": model_id,
        "test_day": str(test_day),
        "train_days": coverage["days"],
        "train_samples": total,
        "test_samples": len(test),
        "ttc_mae": round(overall["ttc_mae"], 1),
        "candidate_mae": round(overall["mae"], 1),
        "live_mae": round(live_overall["mae"], 1) if live else None,
        "coverage": round(overall["coverage"], 3),
    }
    logger.info("forecast %s", result)
    return result


def live_accuracy(conn, kind: str = KIND) -> dict | None:
    """How far the live model's arrival times were off on its test day, in seconds on
    average, beside TTC's countdown."""
    row = conn.execute(
        """SELECT test_date, metrics -> 'live' AS measured FROM forecast.models
           WHERE kind = %s AND status = 'live' ORDER BY model_id DESC LIMIT 1""",
        (kind,),
    ).fetchone()
    if not row or not row["measured"]:
        return None
    measured = row["measured"]
    return {
        "test_date": row["test_date"],
        "mae": measured.get("mae"),
        "ttc_mae": measured.get("ttc_mae"),
    }


def summary(conn, kind: str = KIND, method: str = METHOD, days: int = 60) -> dict:
    """The live model, recent models and the daily record of one kind, for /api/forecast."""
    models = conn.execute(
        """SELECT model_id, method, trained_at, train_from, train_to, test_date, samples,
                  params, metrics, status, reason, promoted_at, retired_at
           FROM forecast.models WHERE kind = %s ORDER BY model_id DESC LIMIT 30""",
        (kind,),
    ).fetchall()
    scores = conn.execute(
        """SELECT service_date, route_id, lead, samples, ttc_mae, ttc_within_minute, mae,
                  within_minute, coverage, width
           FROM forecast.daily_scores
           WHERE kind = %s AND service_date >= current_date - %s
           ORDER BY service_date, route_id, lead""",
        (kind, days),
    ).fetchall()
    return {
        "kind": kind,
        "method": method,
        "live": next((m for m in models if m["status"] == "live"), None),
        "models": models,
        "daily": scores,
    }
