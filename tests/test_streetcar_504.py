"""The 504 King forecast test (scripts/streetcar_504.py), on made-up streetcars."""

import importlib.util
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
pd = pytest.importorskip("pandas")

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "streetcar_504.py"
spec = importlib.util.spec_from_file_location("streetcar_504", SCRIPT)
king = importlib.util.module_from_spec(spec)
spec.loader.exec_module(king)

START = pd.Timestamp("2026-11-10 06:00", tz="America/Toronto").timestamp()


def write(folder: Path, day: str, start: float, gaps: list[int], until: int = 16 * 3600):
    """One direction, two stops ten minutes apart, vehicles leaving with these gaps in turn."""
    lines, t, n = [], start, 0
    while t < start + until:
        lines += [(t, 0, "a", n, 1, 30), (t + 600, 0, "b", n, 1, 30)]
        t += gaps[n % len(gaps)]
        n += 1
    folder.mkdir(exist_ok=True)
    pd.DataFrame(sorted(lines)).to_csv(folder / f"{day}.csv.gz", header=False, index=False)


def test_bunched_gaps_are_marked_and_travel_times_learned(tmp_path, monkeypatch):
    monkeypatch.setattr(king, "DATA", tmp_path)
    write(tmp_path / "learn", "2026-11-10", START, [240, 240, 240, 60])
    d = king.load("learn")
    learned = king.learn(d)
    assert king.mark(d, learned["usual"]).mean() == pytest.approx(0.25, abs=0.01)
    assert learned["onward"][0, "a"] == [((0, "b"), 600.0)]


def test_a_row_uses_only_what_was_known_when_its_hour_began(tmp_path, monkeypatch):
    monkeypatch.setattr(king, "DATA", tmp_path)
    write(tmp_path / "learn", "2026-11-10", START, [240, 240, 240, 60])
    d = king.load("learn")
    learned = king.learn(d)
    known = ["ahead", "past_stop", "past_dir"]
    noon = START + 6 * 3600
    changed = d.copy()
    changed.loc[changed.t >= noon, "gap"] = 10.0  # Every later streetcar is bunched.
    before, after = (king.rows(x, learned).query("hour == 12") for x in (d, changed))
    assert len(before) and (after.actual == 1).all()
    pd.testing.assert_frame_equal(before[known], after[known])


def test_hours_with_a_break_in_collection_are_left_out(tmp_path, monkeypatch):
    monkeypatch.setattr(king, "DATA", tmp_path)
    write(tmp_path / "learn", "2026-11-10", START, [240])
    d = king.load("learn")
    noon = START + 6 * 3600
    gone = king.interrupted(d[(d.t < noon + 600) | (d.t > noon + 1200)])
    assert ("2026-11-10", 12) in gone and ("2026-11-10", 14) not in gone


def test_choosing_never_opens_the_hidden_days():
    source = SCRIPT.read_text(encoding="utf8")
    assert source.count('"hidden"') == 1
    assert '"choose" if args.command == "choose" else "hidden"' in source
