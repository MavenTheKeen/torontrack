"""The measuring step of the streetcar lab (scripts/streetcar_lab.py), on made-up vehicles."""

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "streetcar_lab.py"
spec = importlib.util.spec_from_file_location("streetcar_lab", SCRIPT)
lab = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lab)

NOON = 1_797_872_400  # 21 December 2026, 12:00 in Toronto.


def test_a_position_is_placed_along_the_track_and_dropped_when_off_it():
    track = lab.Track([(43.65, -79.40), (43.65, -79.38), (43.66, -79.38)])
    corner = track.place(43.65, -79.38)
    assert corner == pytest.approx(track.at[1])
    assert track.place(43.655, -79.38) == pytest.approx((track.at[1] + track.at[2]) / 2, rel=0.01)
    assert track.place(43.655, -79.39) is None


def test_a_track_that_passes_twice_uses_where_the_vehicle_was():
    track = lab.Track([(43.65, -79.40), (43.65, -79.38), (43.65, -79.40)])
    early, late = track.place(43.65, -79.395, 0), track.place(43.65, -79.395, track.at[-1])
    assert early < track.at[1] < late


def test_stops_are_passed_once_and_silences_are_not_bridged():
    fixes = [(0, 0), (60, 300), (75, 290), (120, 600), (600, 1500), (660, 1800)]
    assert lab.passages(fixes, [150, 300, 450, 1000, 1650]) == [
        (0, pytest.approx(30)),
        (1, pytest.approx(60)),
        (2, pytest.approx(90)),
        (4, pytest.approx(630)),
    ]


def test_bunching_is_a_gap_under_90_seconds_or_a_quarter_of_the_usual():
    even = [NOON + 600 * i for i in range(6)]
    paired = [NOON + t for t in (0, 60, 1200, 1260, 2400, 2460)]
    found = lab.bunching({("0", "even"): even, ("0", "paired"): paired})
    assert found["0", "even", 12] == {"gaps": 5, "usual": 600, "bunched": 0}
    assert found["0", "paired", 12]["bunched"] == 3
    assert not lab.bunching({("0", "break"): [NOON, NOON + lab.LONGEST_GAP_S + 1]})


def test_a_day_counts_only_when_every_service_hour_was_recorded():
    whole = {h: set(range(60)) for h in lab.SERVICE_HOURS}
    broken = {**whole, 17: set(range(40))}
    assert lab.complete_days({"a": whole, "b": broken}) == {"a": True, "b": False}
