from datetime import UTC, date, datetime, timedelta

import pytest

from transit import forecast
from transit.db import connect

NOW = datetime(2026, 12, 8, 17, 0, tzinfo=UTC)  # 12:00 in Toronto: midday on a Tuesday.


def model_with(cells=None):
    """A model in the shape fit() returns: {key: (samples, q10, q50, q90)}."""
    model = {}
    for lead in forecast.LEADS:
        model[forecast.key_at(0, lead=lead)] = (1000, -30.0, 0.0, 30.0)
        model[forecast.key_at(1, route_id="1", direction_id=0, lead=lead)] = (500, 0.0, 60.0, 120.0)
    for (stop, lead), q in (cells or {}).items():
        values = dict(
            route_id="1",
            direction_id=0,
            stop_id=stop,
            day_type="weekday",
            band="midday",
            lead=lead,
        )
        model[forecast.key_at(3, **values)] = (100, *q)
    return model


def test_lookup_uses_the_finest_group_and_never_guesses_for_an_unknown_line():
    model = model_with()
    model[forecast.key_at(3, route_id="1", direction_id=0, stop_id="s1", day_type="weekday",
                          band="midday", lead=2)] = (80, 10.0, 20.0, 30.0)  # fmt: skip
    assert forecast.lookup(model, "1", 0, "s1", "weekday", "midday", 2) == (10.0, 20.0, 30.0)
    # Another platform falls back to its line.
    assert forecast.lookup(model, "1", 0, "s2", "weekday", "midday", 2) == (0.0, 60.0, 120.0)
    # Line 2 is not in the model: no correction, not the all-lines figure.
    assert forecast.lookup(model, "2", 0, "s1", "weekday", "midday", 2) is None


def test_the_correction_fades_to_nothing_as_the_train_arrives_and_is_capped():
    model = model_with()
    assert forecast.correction(model, "1", 0, "x", "weekday", "midday", 0) == (0, 0, 0)
    assert forecast.correction(model, "1", 0, "x", "weekday", "midday", 60) == (0, 30, 60)
    assert forecast.correction(model, "1", 0, "x", "weekday", "midday", 3600) == (0, 60, 120)
    huge = {k: (n, -900.0, 900.0, 900.0) for k, (n, *_) in model.items()}
    q = forecast.correction(huge, "1", 0, "x", "weekday", "midday", 600)
    assert q == (-forecast.MAX_SHIFT, forecast.MAX_SHIFT, forecast.MAX_SHIFT)


def test_adjust_shifts_covered_lines_keeps_order_and_leaves_others_alone():
    model = model_with({("b", 5): (-200.0, -200.0, -100.0)})
    rows = [
        {"train_id": "T1", "route_id": "1", "direction_id": 0, "stop_id": "a", "stop_order": 1,
         "predicted_arrival": NOW + timedelta(minutes=4)},
        {"train_id": "T1", "route_id": "1", "direction_id": 0, "stop_id": "b", "stop_order": 2,
         "predicted_arrival": NOW + timedelta(minutes=5)},
        {"train_id": "T9", "route_id": "6", "direction_id": 0, "stop_id": "c", "stop_order": 1,
         "predicted_arrival": NOW + timedelta(minutes=5)},
    ]  # fmt: skip
    out = {r["stop_id"]: r for r in forecast.adjust(model, rows, NOW, date(2026, 12, 8))}
    a, b = out["a"], out["b"]
    assert a["ttc_arrival"] == NOW + timedelta(minutes=4)
    assert a["predicted_arrival"] == NOW + timedelta(minutes=5)  # 4 min ahead: +60 s.
    assert a["earliest"] <= a["predicted_arrival"] <= a["latest"]
    # Platform b's own correction would put it before platform a: held at a's time.
    assert b["predicted_arrival"] == a["predicted_arrival"]
    assert out["c"] == rows[2]
    assert forecast.adjust(None, rows, NOW, date(2026, 12, 8)) == rows


def test_evaluate_compares_the_countdown_with_the_corrected_time():
    model = model_with()
    sample = {"route_id": "1", "direction_id": 0, "stop_id": "z", "day_type": "weekday",
              "hour": 12, "lead": 2}  # fmt: skip
    scores = forecast.evaluate(model, [{**sample, "error": 60.0}, {**sample, "error": 90.0}])
    total = scores[("all", 0)]
    assert total["samples"] == 2
    assert total["ttc_mae"] == 75 and total["mae"] == 15
    assert total["ttc_within_minute"] == 0.5 and total["within_minute"] == 1
    assert total["coverage"] == 1 and total["width"] == 120
    assert scores[("1", 2)]["samples"] == 2


def add_arrivals(conn, day: date, late: float, count: int = 400):
    """Line 1 arrivals at two platforms, each `late` seconds after the 2-, 5- and
    10-minute countdowns, with some spread."""
    with conn.cursor() as cur:
        for i in range(count):
            arrival = datetime(day.year, day.month, day.day, 16, 0, tzinfo=UTC) + timedelta(
                seconds=20 * i
            )
            spread = (i % 5 - 2) * 10
            said = arrival - timedelta(seconds=late + spread)
            cur.execute(
                """INSERT INTO normalized.ttc_train_stop_events (service_date, train_id,
                     stop_id, route_id, direction_id, stop_order, predicted_arrival,
                     first_seen_at, last_seen_at, last_snapshot_id, last_trip_id, passed_at,
                     countdown_10, countdown_5, countdown_2)
                   VALUES (%s, %s, %s, '1', 0, %s, %s, %s, %s, 1, 't', %s, %s, %s, %s)""",
                (
                    day,
                    f"T{i}",
                    f"s{i % 2}",
                    i % 2 + 1,
                    arrival,
                    arrival - timedelta(minutes=15),
                    arrival - timedelta(seconds=5),
                    arrival + timedelta(seconds=30),
                    said,
                    said,
                    said,
                ),
            )


def test_training_promotes_only_a_model_that_beats_the_countdown_on_an_unseen_day(settings):
    today = date(2026, 12, 8)
    with connect(settings.database_url) as conn:
        # Not enough history yet.
        add_arrivals(conn, today - timedelta(days=1), 90)
        assert forecast.train(settings.database_url, today)["status"] == "skipped"
        for back in range(2, 6):
            add_arrivals(conn, today - timedelta(days=back), 90)

    first = forecast.train(settings.database_url, today)
    assert first["status"] == "promoted"
    assert first["candidate_mae"] < first["ttc_mae"]
    with connect(settings.database_url) as conn:
        live = forecast.load_live(conn)
        assert forecast.lookup(live, "1", 0, "s0", "weekday", "midday", 2)[1] == pytest.approx(90)
        scores = conn.execute(
            "SELECT * FROM forecast.daily_scores WHERE route_id = 'all' AND lead = 0"
        ).fetchone()
        assert scores["mae"] is None and scores["ttc_mae"] > 0  # No live model yesterday.
        # The next day the countdown is right, so the old correction would hurt; a new
        # candidate trained on 90-second days cannot beat TTC there either.
        add_arrivals(conn, today, 0)

    second = forecast.train(settings.database_url, today + timedelta(days=1))
    assert second["status"] == "rejected"
    with connect(settings.database_url) as conn:
        statuses = conn.execute(
            "SELECT status, reason FROM forecast.models ORDER BY model_id"
        ).fetchall()
        assert [s["status"] for s in statuses] == ["live", "rejected"]
        assert "TTC" in statuses[1]["reason"]
        day = conn.execute(
            """SELECT mae, ttc_mae FROM forecast.daily_scores
               WHERE service_date = %s AND route_id = 'all' AND lead = 0""",
            (today,),
        ).fetchone()
        assert day["mae"] > day["ttc_mae"]  # The record shows the live model lost that day.
        record = forecast.summary(conn)
        assert record["live"]["model_id"] == first["model_id"]
        assert len(record["models"]) == 2
