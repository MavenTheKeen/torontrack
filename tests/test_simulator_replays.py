"""The scoring of past delays replayed in the simulator (scripts/simulator_replays.py)."""

import importlib.util
from datetime import date
from pathlib import Path

import pytest

pytest.importorskip("playwright.sync_api")
SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "simulator_replays.py"
spec = importlib.util.spec_from_file_location("simulator_replays", SCRIPT)
replays = importlib.util.module_from_spec(spec)
spec.loader.exec_module(replays)


def event(train, station, minute, d=0):
    return {"d": d, "train": train, "station": station, "t": minute * 60}


def test_the_compass_direction_turns_at_union():
    # Stations in order from Finch (0) through Union (22) to Vaughan (37).
    way = replays.direction_of
    assert [way(5, 22, "Southbound"), way(5, 22, "Northbound")] == [0, 1]
    assert [way(30, 22, "Northbound"), way(30, 22, "Southbound")] == [0, 1]


def test_usual_times_never_come_from_the_day_or_a_bad_day():
    day = date(2026, 11, 11)
    assert replays.usual_day(day, {date(2026, 11, 10)}) == date(2026, 11, 9)
    assert replays.usual_day(date(2026, 11, 14), set()) == date(2026, 11, 7)
    assert replays.usual_day(replays.FIRST_DAY, set()) is None


def test_misses_and_gaps_are_measured_after_the_delay_only():
    actual = [event("a", 3, -2), event("b", 3, 10), event("b", 4, 13), event("c", 3, 14)]
    guess = [event("b", 3, 12), event("b", 4, 14), event("new 1", 3, 15)]
    result = replays.score(guess, actual, 0, 0, [3, 4], [180] * 13)
    assert result["arrivals"] == 2  # Train c was not in the guess, so it is not scored.
    assert result["mean_miss"] == pytest.approx(1.5)
    assert result["longest_gap"] == pytest.approx(14)  # From the last arrival before it.
    assert result["even_after"] == pytest.approx(12)
    itself = replays.score(actual, actual, 0, 0, [3, 4], [180] * 13)
    assert itself["mean_miss"] == 0 and itself["longest_gap"] == pytest.approx(12)
