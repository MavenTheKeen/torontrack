from datetime import UTC, date, datetime, timedelta
from decimal import Decimal

import pytest

from transit import forecast, forecast_motion, forecast_surface, normal_service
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


def test_a_second_winning_model_retires_the_live_one(settings):
    # Regression: inserting the new live model before retiring the old one broke the
    # one-live-model index, so every nightly run after the first rolled back.
    def promote(conn, live_row):
        metrics = {"mae": 1.0, "ttc_mae": 2.0}
        return forecast.store_model(
            conn, forecast.KIND, forecast.METHOD,
            (date(2026, 11, 1), date(2026, 12, 1), date(2026, 12, 2)),
            10, {}, metrics, None, {}, True, "won", live_row,
        )  # fmt: skip

    with connect(settings.database_url) as conn:
        with conn.transaction():
            first = promote(conn, None)
        with conn.transaction():
            second = promote(conn, {"model_id": first})
        rows = conn.execute(
            "SELECT model_id, status FROM forecast.models ORDER BY model_id"
        ).fetchall()
    assert [(r["model_id"], r["status"]) for r in rows] == [(first, "retired"), (second, "live")]


# Buses and streetcars (transit.forecast_surface).


def histogram(*errors):
    counts = [0] * forecast_surface.BINS
    for e in errors:
        counts[int((e - forecast_surface.LOW) // forecast_surface.BIN)] += 1
    return counts


def test_histogram_percentiles_are_within_a_bin_of_the_exact_ones():
    counts = histogram(*range(0, 200, 2))  # 100 errors evenly from 0 to 198 s.
    q10, q50, q90 = forecast_surface.quantiles(counts)
    assert abs(q10 - 20) <= 15 and abs(q50 - 100) <= 15 and abs(q90 - 180) <= 15


def test_the_surface_model_shrinks_routes_and_is_scored_from_histograms():
    rows = [
        {"route_id": "504", "direction_id": 0, "day_type": "weekday", "band": "midday",
         "lead": 2, "counts": histogram(*([120] * 400))},
        {"route_id": "29", "direction_id": 1, "day_type": "weekday", "band": "midday",
         "lead": 2, "counts": histogram(*([0] * 10))},
    ]  # fmt: skip
    model, total = forecast_surface.fit(rows)
    assert total == 410
    busy = forecast.lookup(model, "504", 0, None, "weekday", "midday", 2)
    quiet = forecast.lookup(model, "29", 1, None, "weekday", "midday", 2)
    assert busy[1] == pytest.approx(127.5, abs=10)
    # Ten arrivals on time, pulled toward the all-routes figure of about two minutes.
    assert 60 < quiet[1] < 127.5
    scores = forecast_surface.evaluate(model, rows[:1])
    assert scores[("all", 0)]["ttc_mae"] == pytest.approx(127.5)
    assert scores[("all", 0)]["mae"] < 10
    assert forecast_surface.correction(model, "504", None, NOW, 120, NOW) is None


def test_surface_countdowns_are_recorded_once_and_paired_with_passages(settings):
    day = date(2026, 12, 7)
    start = datetime(2026, 12, 7, 15, 0, tzinfo=UTC)  # 10:00 in Toronto.
    with connect(settings.database_url) as conn:
        # One visit every 35 minutes, as a bus on a round trip; all in the midday band.
        for minute in range(0, 280, 35):
            at = start + timedelta(minutes=minute)
            conn.execute("DELETE FROM normalized.ttc_surface_predictions")
            # Vehicle 9000 is due at stop s1 in 2 minutes; it actually passes 90 s later.
            conn.execute(
                """INSERT INTO normalized.ttc_surface_predictions
                     (stop_id, trip_id, route_id, vehicle_id, predicted_arrival, snapshot_id)
                   VALUES ('s1', 't', '504', '9000', %s, 1)""",
                (at + timedelta(seconds=110),),
            )
            forecast_surface.record(conn, at)
            forecast_surface.record(conn, at + timedelta(seconds=30))  # The next poll.
            conn.execute(
                """INSERT INTO normalized.ttc_surface_passages (passed_at, route_id,
                     direction_id, stop_id, vehicle_id, pattern_id, report_gap_seconds)
                   VALUES (%s, '504', 0, 's1', '9000', 1, 20)""",
                (at + timedelta(seconds=200),),
            )
        assert (
            conn.execute("SELECT count(*) AS n FROM normalized.ttc_surface_countdowns").fetchone()[
                "n"
            ]
            == 8
        )
        assert forecast_surface.summarize_day(conn, day) == 8
        row = conn.execute("SELECT * FROM forecast.surface_error_days").fetchone()
        assert row["samples"] == 8 and row["band"] == "midday"
        q = forecast_surface.quantiles(row["counts"])
        assert q[1] == pytest.approx(90, abs=15)


def test_a_surface_candidate_is_stored_and_promoted_when_it_wins(settings):
    rows = [
        {"route_id": "504", "direction_id": 0, "day_type": "weekday", "band": "midday",
         "lead": 2, "counts": histogram(*([120] * 400))},
    ]  # fmt: skip
    model, total = forecast_surface.fit(rows)
    test_day = date(2026, 12, 7)
    with connect(settings.database_url) as conn:
        result = forecast_surface._decide(
            conn, test_day, date(2026, 11, 9), date(2026, 12, 6), model, total, None, None, rows
        )
        assert result["status"] == "promoted" and result["candidate_mae"] < result["ttc_mae"]
        live = forecast_surface.load_live(conn)
        assert forecast.lookup(live, "504", 0, None, "weekday", "midday", 2)[1] == pytest.approx(
            127.5, abs=10
        )
        record = forecast.summary(conn, forecast_surface.KIND, forecast_surface.METHOD)
        assert record["live"]["model_id"] == result["model_id"]
        assert any(d["route_id"] == "504" for d in record["daily"])


# Motion tuning (transit.forecast_motion).


def step(mode="bus", actual=120.0, scheduled=100.0, pace=1.0, live=None):
    """A replayed step; `live` is the live speed as a share of the usual speed."""
    row = {"mode": mode, "actual": actual, "scheduled": scheduled, "pace": pace,
           "live_metres": 0, "live_seconds": 0, "live_steps": 0,
           "usual_metres": 1000, "usual_seconds": 100, "usual_steps": 100}  # fmt: skip
    if live is not None:
        row.update(live_metres=1000 * live, live_seconds=100, live_steps=10)
    return row


def test_the_live_ratio_needs_enough_of_both_speeds_and_is_capped():
    assert forecast_motion.ratio(500, 100, 10, 1000, 100, 100) == 0.5
    assert forecast_motion.ratio(500, 100, 1, 1000, 100, 100) is None  # Too few live steps.
    assert forecast_motion.ratio(500, 100, 10, 1000, 100, 5) is None  # No usual yet.
    assert forecast_motion.ratio(50, 100, 10, 1000, 100, 100) == forecast_motion.RATIO_LIMITS[0]


def test_replay_accepts_the_decimal_seconds_postgresql_returns():
    # Regression: extract(epoch ...) is numeric, so the nightly run failed on Decimal - float.
    sums = forecast_motion.replay([step(actual=Decimal("200.5"), scheduled=Decimal(100))])
    assert sums[("bus", 0.0)]["abs"] == pytest.approx(100.5)


def test_replay_finds_the_weight_that_follows_slow_streets():
    # Streets running at half speed, and vehicles taking twice the timetable time.
    rows = [step(actual=200, live=0.5) for _ in range(50)] + [step(actual=100) for _ in range(50)]
    sums = forecast_motion.replay(rows)
    assert sums[("bus", 1.0)]["abs"] == 0 and sums[("bus", 0.0)]["abs"] == 50 * 100
    assert sums[("bus", 0.0)]["with_ratio"] == 50
    weights = forecast_motion.choose(sums)
    assert weights == {"bus": 1.0}
    scores = forecast_motion.score(sums, weights)
    assert scores[("all", 0)]["mae"] == 0 and scores[("all", 0)]["ttc_mae"] == 50
    assert forecast_motion.score(sums, {})[("all", 0)]["mae"] == 50


def test_vehicles_move_at_the_usual_pace_blended_with_their_street():
    assert forecast_motion.adjusted_pace(1.2, "bus", 0.5, {"bus": 1.0}) == 0.6
    assert forecast_motion.adjusted_pace(1.2, "bus", 0.5, {"bus": 0.0}) == 1.2
    assert forecast_motion.adjusted_pace(1.2, "streetcar", 0.5, {"bus": 1.0}) == 1.2
    assert forecast_motion.adjusted_pace(1.2, "bus", None, {"bus": 1.0}) == 1.2


def test_the_vehicles_feed_blends_traffic_only_with_a_live_tuning():
    from transit.web import surface

    v = {"vehicle_id": "1", "route_id": "504", "mode": "bus", "lat": 43.65, "lon": -79.38,
         "bearing": 90, "occupancy": None, "reported_at": NOW, "speed_mps": 5,
         "pattern": {"pattern_id": 7, "direction_id": 0, "towards": "East",
                     "stops": ["a", "b", "c"]},
         "position": 0.4}  # fmt: skip
    pace = {("504", 0, 12): 1.2}

    def moved(**kwargs):
        out = surface.vehicles([v], NOW, pace, **kwargs)
        row = dict(zip(out["fields"], out["vehicles"][0], strict=True))
        return row["pace"], row["pace_source"]

    assert moved() == (1.2, "usual")
    assert moved(traffic={("a", "b"): 0.5}, weights={"bus": 1.0}) == (0.6, "traffic")
    assert moved(traffic={("b", "c"): 0.5}, weights={"bus": 1.0}) == (1.2, "usual")


# Normal service (transit.normal_service).


def test_a_gap_is_unusual_only_when_rare_for_the_hour_and_well_over_the_timetable():
    normal = {("1", 0, "weekday", 12): {"p50": 240, "p90": 400, "p98": 600, "samples": 500}}
    directions = [{"direction_id": 0, "towards": "Finch"}]
    gap = {"direction_id": 0, "from_position": 3.2, "to_position": 5.0}
    day = date(2026, 12, 8)

    def check(seconds, scheduled=240):
        g = {**gap, "seconds": seconds, "scheduled_headway_seconds": scheduled}
        return normal_service.unusual_gaps("1", directions, [g], normal, day, NOW)

    found = check(900)
    assert found[0]["towards"] == "Finch" and found[0]["usual_seconds"] == 240
    assert check(500) == []  # Long against the timetable, but common at this hour.
    assert check(650, scheduled=600) == []  # Rare, but within two minutes of the timetable.
    assert normal_service.unusual_gaps("2", directions, [{**gap, "seconds": 900}], normal, day,
                                       NOW) == []  # fmt: skip


def test_a_route_is_slow_when_most_of_its_streets_are():
    segments = [{"ratio": 0.5, "routes": ["504"]} for _ in range(5)]
    segments += [{"ratio": 0.9, "routes": ["504", "29"]} for _ in range(4)]
    segments += [{"ratio": None, "routes": ["29"]}]
    slow = normal_service.slow_routes(segments)
    assert [r["route_id"] for r in slow] == ["504"] and slow[0]["segments"] == 9
