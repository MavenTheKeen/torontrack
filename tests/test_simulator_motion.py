"""How Live draws trains between and across refreshes (static/js/simulator-motion.mjs), on
data recorded from /api/lines/1 and /2 on 24 December 2026 (scripts/live_motion.py), and
following one train on the page. Uses the browser and stubs of test_simulator_live."""

import gzip
import json
from pathlib import Path

import pytest

from tests.test_simulator import RUN_S, browser, model  # noqa: F401
from tests.test_simulator_live import lines_1, live, open_live, train  # noqa: F401

ROOT = Path(__file__).resolve().parents[1]
RECORD = json.loads(gzip.decompress((ROOT / "tests/fixtures/live_lines.json.gz").read_bytes()))
MEASURE = (ROOT / "scripts/live_motion.js").read_text(encoding="utf-8")

# One train through a list of [second, trains] refreshes: its place every quarter second.
PLAY = """async ({ refreshes, seconds, frozenAt = Infinity }) => {
  const { createMotion } = await import("/static/js/simulator-motion.mjs");
  const motion = createMotion(), places = [];
  const reads = refreshes.map(([s, data]) => [s, V.readLive(data)]);
  const start = reads[0][1].at;
  for (let i = 0; i <= seconds * 4; i++) {
    const s = i / 4;
    if (reads.length && s >= reads[0][0]) {
      motion.accept(L, reads.shift()[1].trains, start + s, (x) => -Number(x));
    }
    motion.advance(L, start + s, { frozen: s >= frozenAt });
    places.push(motion.trains().map((t) => ({ ...t })));
  }
  return places;
}"""


def play(live, refreshes, seconds, **rest):  # noqa: F811
    data = [[s, lines_1(trains=trains)] for s, trains in refreshes]
    return live.evaluate(PLAY, {"refreshes": data, "seconds": seconds, **rest})


def positions(places):
    return [p[0]["pos"] for p in places]


@pytest.mark.parametrize("still", [False, True], ids=["normal", "reduced-motion"])
@pytest.mark.parametrize("line", ["1", "2"])
def test_recorded_trains_never_reverse_or_jump(live, line, still):  # noqa: F811
    args = {"record": RECORD[line], "still": still}
    before = live.evaluate(MEASURE, {**args, "method": "before"})
    after = live.evaluate(MEASURE, {**args, "method": "after"})
    assert before["backwardMoves"] > 40 and before["jumps"] > 80  # The fault is in the record.
    assert after["backwardMoves"] == 0 and after["backwardMetres"] == 0
    assert after["jumps"] == 0 and after["topSpeed"] <= 22.01
    assert after["stoppedShare"] < before["stoppedShare"] / 1.8
    assert after["stoppedBetween"] < 0.01
    assert after["fadedMoves"] <= 5
    assert after["offMetres"] < 300  # Still where the data says, to a fraction of a station.


def test_a_prediction_that_slips_slows_the_train(live):  # noqa: F811
    # Halfway with 75 s to go; 10 s later the same station is 100 s away: 500 m back.
    slip = [[0, [train("1", 0, 5, 6, RUN_S / 2)]], [10, [train("1", 0, 5, 6, 110)]]]
    places = play(live, slip, 130)
    pos = positions(places)
    assert all(b >= a for a, b in zip(pos, pos[1:], strict=False))
    assert 0 < places[120][0]["v"] < places[38][0]["v"]
    arrived = next(i for i, p in enumerate(places) if p[0]["at"] == 6) / 4
    assert arrived == pytest.approx(110, abs=4)


def test_a_train_far_from_its_estimate_fades_and_is_moved(live):  # noqa: F811
    far = [[0, [train("1", 0, 2, 3, RUN_S / 2)]], [10, [train("1", 0, 6, 7, RUN_S / 2 + 10)]]]
    places = play(live, far, 14)
    moved = next(
        i
        for i, (a, b) in enumerate(zip(places, places[1:], strict=False))
        if b[0]["pos"] - a[0]["pos"] > 100
    )
    assert places[moved + 1][0]["fade"] == 0
    assert places[-1][0]["fade"] == 1


def test_a_train_stops_only_where_the_data_has_it(live):  # noqa: F811
    # Drawn short of station 6 when the data already has it on its way to 7: no stop at 6.
    on = [[0, [train("1", 0, 5, 6, 40)]], [20, [train("1", 0, 6, 7, 20 + RUN_S - 15)]]]
    passing = play(live, on, 60)
    assert all(p[0]["v"] > 2 for p in passing[20:])
    assert passing[-1][0]["pos"] > 6 * 1500
    # The data has it waiting at 6 for another minute: it stops there.
    waits = [[0, [train("1", 0, 5, 6, 40)]], [20, [train("1", 0, 6, 7, 20 + RUN_S + 60)]]]
    assert play(live, waits, 75)[-1][0]["at"] == 6


def test_stale_data_moves_nothing(live):  # noqa: F811
    pos = positions(play(live, [[0, [train("1", 0, 5, 6, RUN_S / 2)]]], 40, frozenAt=20))
    assert pos[79] > pos[40]
    assert len(set(pos[80:])) == 1


def test_a_train_the_ttc_renumbers_stays_the_same_train(live):  # noqa: F811
    renamed = [[0, [train("1", 0, 5, 6, 75)]], [10, [train("2", 0, 5, 6, 75)]]]
    places = play(live, renamed, 20)
    assert {t["id"] for p in places for t in p} == {-1}


@pytest.mark.parametrize("still", [False, True], ids=["normal", "reduced-motion"])
@pytest.mark.parametrize("size", [(1440, 900), (390, 844)])
def test_a_train_can_be_followed(browser, size, still):  # noqa: F811
    page, errors = open_live(browser, lines_1(), size=size, still=still)
    page.wait_for_selector('.sim-stage[data-live="ok"]')
    panel = page.locator(".sim-follow")
    assert panel.is_hidden()
    page.get_by_role("button", name="Follow a train").click()
    panel.wait_for()
    assert "Next: " in panel.inner_text()
    count = panel.locator("strong").inner_text
    first = count()
    page.wait_for_function(
        "t => document.querySelector('.sim-follow strong').textContent !== t", arg=first
    )
    assert count() < first
    assert page.locator(".sim-tag").inner_text() == "Estimated positions"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.wait_for_timeout(1200)  # The camera has settled on the train.
    page.get_by_role("button", name="Stop following").click()
    assert panel.is_hidden()
    # The train is still in the open middle of the view: a click there follows it again.
    spots = page.evaluate("""() => {
      const s = document.querySelector(".sim-canvas").getBoundingClientRect(), out = [];
      for (let y = 0.25; y < 0.75; y += 0.03) for (let x = 0.3; x < 0.8; x += 0.05) {
        const at = [s.left + x * s.width, s.top + y * s.height];
        if (document.elementFromPoint(...at)?.matches(".sim-canvas")) out.push(at);
      }
      return out;
    }""")
    for x, y in spots:
        page.mouse.click(x, y)
        page.wait_for_timeout(50)
        if panel.is_visible():
            break
    assert panel.is_visible()
    assert errors == []
    page.close()
