"""The 504 King simulation (scripts/streetcar_504_sim.py), on made-up streetcars."""

import importlib.util
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
pd = pytest.importorskip("pandas")

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "streetcar_504_sim.py"
spec = importlib.util.spec_from_file_location("streetcar_504_sim", SCRIPT)
sim = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sim)

MIDNIGHT = pd.Timestamp("2026-12-01", tz="America/Toronto").timestamp()
VERSION = {"depends": True, "held": None}


def link(slow=0.0, stays=1.0, held=0.0, joins=()) -> dict:
    """Ten minutes to the next stop, with running times spread evenly by up to `slow`."""
    spread = np.linspace(-slow, slow, len(sim.QUANTILES))
    return {
        "run": pd.Series(dtype=float), "all": 600.0, "cuts": np.zeros(sim.AHEAD - 1),
        "table": np.tile(spread, (len(sim.GAP_BINS) + 1, sim.AHEAD, 1)), "any": spread,
        "stays": np.full((4, len(sim.GAP_BINS) + 1), stays), "joins": pd.Series(dict(joins)),
        "floor": 5.0, "held": held,
    }  # fmt: skip


def run(made: dict, **options):
    times = np.tile(MIDNIGHT + 8 * 3600 + 200.0 * np.arange(100), (50, 1))
    usual = dict.fromkeys(range(24), 200.0)
    rng = np.random.default_rng(1)
    return times, sim.simulate(times, made, usual, "weekday", MIDNIGHT, VERSION, rng, **options)


def test_even_streetcars_with_steady_running_stay_even():
    times, there = run(link())
    assert np.allclose(there, times + 600)
    n, share, wait = sim.measures(there, np.full(24, 90.0), MIDNIGHT)[0]
    assert n > 20 and share == 0 and wait == pytest.approx(100)


def test_uneven_running_makes_bunches_and_longer_waits():
    _, there = run(link(slow=0.4))
    _, share, wait = sim.measures(there, np.full(24, 90.0), MIDNIGHT)[0]
    assert share > 0.15 and wait > 115


def test_streetcars_that_are_held_never_pass_the_one_in_front():
    free, held = (run(link(slow=0.6, held=h), ordered=True)[1] for h in (0.0, 1.0))
    assert sim.overtakes(free) > 0.1 and sim.overtakes(held) == 0


def test_streetcars_leave_and_join_at_the_learned_rates():
    _, fewer = run(link(stays=0.6))
    assert np.mean(~np.isnan(fewer)) == pytest.approx(0.6, abs=0.03)
    _, more = run(link(joins={9: 5.0}))
    assert (~np.isnan(more)).sum(1).mean() == pytest.approx(105, abs=1.5)


def test_the_first_stop_is_all_it_gets_from_the_day():
    source = SCRIPT.read_text(encoding="utf8")
    assert "now = {v: np.tile(at[stops[0]], (RUNS, 1)) for v in versions}" in source
    assert 'folder = "choose" if args.command == "choose" else "hidden"' in source
    assert 'args.command == "final" and out.exists()' in source
