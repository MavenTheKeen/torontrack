"""The simulator's Live mode (static/js/simulator-live.mjs) and the what-ifs that start from
it: reading and judging /api/lines/1, starting the model from given trains, and the page in
each state of the data. Uses the browser, stubs and measured line of test_simulator."""

from datetime import datetime, timedelta

import pytest

from tests.test_simulator import KEYS, RUN_S, SITE, api, browser, model, serve  # noqa: F401

NOW = datetime.fromisoformat("2026-12-17T17:42:00-05:00")  # A Thursday, in the evening peak.
LAST = len(KEYS) - 1


def lines_1(now=NOW, every=1, age=5, status="normal", trains=None) -> dict:
    """Trains halfway between stations in both directions, in the shape of /api/lines/1."""
    if trains is None:
        trains = []
        for d in (0, 1):
            for k in range(0, LAST, every):
                start, end = (LAST - k, LAST - k - 1) if d else (k, k + 1)
                trains.append(train(f"{d}{k:02}", d, start, end, RUN_S / 2, now))
    return {
        "generated_at": now.isoformat(),
        "predictions_as_of": {"as_of": (now - timedelta(seconds=age)).isoformat(), "stale": False},
        "status": {"line": "1", "status": status, "summary": "No service from A to B."},
        "trains": trains,
    }


def train(name, d, start, end, eta, now=NOW, in_service=True) -> dict:
    return {
        "train_id": name, "direction_id": d, "from_index": start, "next_index": end,
        "position": (start + end) / 2, "arrives_at": (now + timedelta(seconds=eta)).isoformat(),
        "segment_seconds": RUN_S, "in_service": in_service, "scheduled": False,
    }  # fmt: skip


def last_trains(day: str) -> dict:
    start = datetime.fromisoformat(f"{day}T00:00:00-05:00")
    row = {"line": "1", "direction": 0, "first": (start + timedelta(hours=5.5)).isoformat()}
    late = {**row, "first": (start + timedelta(hours=6)).isoformat()}
    end = (start + timedelta(hours=25.5)).isoformat()
    return {"stations": {"finch": [{**row, "last": end}], "union": [{**late, "last": end}]}}


@pytest.fixture(scope="module")
def live(model):  # noqa: F811
    model.evaluate("""async () => { window.V = await import("/static/js/simulator-live.mjs"); }""")
    return model


def test_a_train_listed_under_two_numbers_is_one_train(live):
    twice = [train("1", 0, 2, 3, 60), train("2", 0, 2, 3, 60), train("3", 0, 2, 3, 90)]
    waiting = train("4", 1, LAST, LAST - 1, 200, in_service=False)
    read = live.evaluate("(d) => V.readLive(d)", lines_1(trains=[*twice, waiting]))
    assert [t["id"] for t in read["trains"]] == ["1", "3"]
    assert read["ready"] == [0, 1]


def test_a_train_waits_then_runs_then_stands_at_its_next_station(live):
    data = lines_1(trains=[train("1", 1, 5, 4, RUN_S + 30)])
    places = live.evaluate(
        """(d) => { const r = V.readLive(d);
            return [0, 30, 105, 180, 600].map((s) => V.placeTrain(L, r.trains[0], r.at + s)); }""",
        data,
    )
    stop = LAST - 5
    assert [p["at"] for p in places] == [stop, stop, None, stop + 1, stop + 1]
    assert places[0]["leaves"] == pytest.approx(30)
    assert places[2]["pos"] == pytest.approx((stop + 0.5) * 1500)


@pytest.mark.parametrize(
    ("data", "clock", "expected"),
    [
        ({}, NOW, ("ok", True, True)),
        ({"age": 119}, NOW, ("ok", True, True)),
        ({"age": 180}, NOW, ("stale", True, False)),
        ({"age": 3600}, NOW, ("missing", False, False)),
        ({"trains": []}, NOW, ("missing", False, False)),
        ({"every": 5}, NOW, ("missing", False, False)),
        ({"status": "no_service"}, NOW, ("part", True, False)),
        ({"status": "reduced_service", "every": 5}, NOW, ("part", True, False)),
        ({"status": "delays"}, NOW, ("ok", True, True)),
        # Few trains are normal early, and a stray one does not open the line at 3 a.m.
        ({"every": 5}, NOW.replace(hour=5, minute=0), ("closed", False, False)),
        ({"every": 5}, NOW.replace(hour=6), ("ok", True, True)),
        ({"every": 9}, NOW.replace(hour=3), ("closed", False, False)),
    ],
)
def test_the_state_of_the_data_decides_what_can_be_done(live, data, clock, expected):
    day = (clock - timedelta(hours=4)).date().isoformat()
    verdict = live.evaluate(
        """([d, spans]) => { const live = V.readLive(d);
            return V.judge({ line: L, live, now: live.at, span: V.serviceSpan(spans) }); }""",
        [lines_1(now=clock, **data), last_trains(day)],
    )
    assert (verdict["state"], verdict["show"], verdict["branch"]) == expected


def test_no_data_at_all_is_missing(live):
    verdict = live.evaluate("V.judge({ line: L, live: null, now: 1e9 })")
    assert verdict["state"] == "missing"


def test_usual_times_come_from_the_same_kind_of_day(live):
    days = live.evaluate(
        """["2026-12-17", "2026-12-19", "2026-12-20", "2026-12-25", "2026-12-28", "2027-01-02"]
            .map((d) => [V.dayKind(d), V.lastDayLike(d)])"""
    )
    assert days == [
        ["weekday", "2026-12-16"],
        ["saturday", "2026-12-12"],
        ["sunday", "2026-12-13"],
        ["sunday", "2026-12-20"],  # Christmas Day runs Sunday service.
        ["weekday", "2026-12-24"],
        ["saturday", "2026-12-19"],
    ]


def test_the_service_clock_runs_past_midnight(live):
    at = [NOW, NOW.replace(day=18, hour=1, minute=5), NOW.replace(day=18, hour=4, minute=0)]
    clock = live.evaluate(
        "(ts) => ts.map((t) => [V.serviceSeconds(t), V.serviceDay(t)])",
        [t.timestamp() for t in at],
    )
    assert clock == [
        [17.7 * 3600, "2026-12-17"],
        [25 * 3600 + 300, "2026-12-17"],
        [4 * 3600, "2026-12-18"],
    ]


def test_the_model_starts_from_the_given_trains(live):
    out = live.evaluate(
        """(d) => {
            const r = V.readLive(d), t = V.serviceSeconds(r.at);
            const trains = r.trains.map((x, i) => (
                { id: -1 - i, d: x.d, ...V.placeTrain(L, x, r.at) }));
            const sim = E.createSimFrom(L, { t, trains, ready: r.ready });
            const start = sim.trains.map((ts) => ts.map((x) => x.pos));
            const gaps = E.summary(L, sim).gaps.map((g) => g.seconds);
            const waiting = Math.min(...sim.waiting[0].slice(0, -1));
            const twin = E.cloneSim(sim);
            let closest = Infinity;
            run(sim, 1800, (s) => s.trains.forEach((ts) => ts.forEach((x, j) => {
                if (j) closest = Math.min(closest, ts[j - 1].pos - x.pos);
            })));
            run(twin, 1800);
            return { start, gaps, waiting, closest, t: sim.t - t,
                count: sim.trains.map((x) => x.length),
                same: sim.waitSeconds === twin.waitSeconds };
        }""",
        lines_1(),
    )
    spots = [(k + 0.5) * 1500 for k in range(LAST - 1, -1, -1)]
    assert out["start"] == [pytest.approx(spots), pytest.approx(spots)]
    # Trains one station apart are one run time apart, and riders have gathered behind them.
    assert out["gaps"][1:9] == pytest.approx([RUN_S] * 8, abs=30)
    assert out["waiting"] >= 0
    assert out["closest"] >= 290  # Trains never pass through each other.
    assert out["t"] == 1800 and all(5 <= n <= 14 for n in out["count"])
    assert out["same"]


def test_measured_arrivals_set_when_a_stop_was_last_served(live):
    last = live.evaluate(
        """() => {
            const t = 17 * 3600;
            const log = [{ t: t - 400, d: 0, id: -1, k: 3 }, { t: t + 50, d: 0, id: -2, k: 3 }];
            const trains = [{ id: -1, d: 0, pos: 6000, at: 4, leaves: 20 }];
            const sim = E.createSimFrom(L, { t, trains, log });
            return [t - sim.last[0][3], t - sim.last[0][2], sim.last[0][8], sim.log.length];
        }"""
    )
    # The arrival after the start is not used; stops without one follow the train ahead, and
    # those no train has reached stay unknown.
    assert last == [400, pytest.approx(2 * RUN_S), -1, 1]


def open_live(browser, data, clock=NOW, failing=None, size=(390, 844), still=False):  # noqa: F811
    motion = "reduce" if still else "no-preference"
    page = browser.new_page(viewport={"width": size[0], "height": size[1]}, reduced_motion=motion)
    errors = serve(page, failing=failing)

    def answer(route):
        url = route.request.url
        if "/api/last-trains" in url:
            return route.fulfill(json=last_trains(url[-10:]))
        if url.endswith("/api/lines/1"):
            return route.fulfill(json=data) if data else route.fulfill(status=503, body="{}")
        if url.endswith("/api/map"):
            return route.fulfill(json={**api(url), "generated_at": clock.isoformat()})
        return route.fallback()

    page.route(f"{SITE}/api/**", answer)
    page.goto(f"{SITE}/#/simulator")
    page.wait_for_selector(".sim-stage.ready, .sim-stage.flat", timeout=30_000)
    page.click('.sim-modes [data-mode="live"]')
    return page, errors


@pytest.mark.parametrize("size", [(1440, 900), (390, 844)])
def test_a_what_if_starts_from_the_live_trains_and_goes_back(browser, size):  # noqa: F811
    page, errors = open_live(browser, lines_1(), size=size)
    page.wait_for_selector('.sim-stage[data-live="ok"]')
    assert "18 trains running now" in page.locator(".sim-caption").inner_text()
    assert page.locator(".sim-tag").inner_text() == "Estimated positions"
    assert "5:42" in page.locator(".sim-clock").inner_text()
    assert not page.locator(".sim-crowds").is_visible()  # No rider figures in Live.
    assert "Riders" not in page.locator(".sim-figures").inner_text()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    go = page.locator(".sim-go")
    assert go.inner_text() == "What if: hold a train at Bloor Yonge"
    go.click()
    page.wait_for_selector('.sim-stage[data-phase="active"]')
    assert page.locator(".sim-tag").inner_text() == "Simulation from 5:42 p.m."
    assert page.locator(".sim-crowds").is_visible()
    page.get_by_role("button", name="Back to live").click()
    page.wait_for_selector('.sim-stage[data-live="ok"]')
    page.click('.sim-modes [data-mode="sim"]')
    assert page.locator(".sim-tag").inner_text() == "Simulation, not live"
    assert "8:0" in page.locator(".sim-clock").inner_text()
    assert errors == []
    page.close()


@pytest.mark.parametrize(
    ("data", "clock", "state", "text"),
    [
        (lines_1(age=240), NOW, "stale", "4 min old. Trains are frozen"),
        (None, NOW, "missing", "Live train data is missing"),
        (lines_1(status="no_service"), NOW, "part", "No service from A to B."),
        (
            lines_1(now=NOW.replace(day=18, hour=3), every=9),
            NOW.replace(day=18, hour=3),
            "closed",
            "The first train leaves Finch at 5:30 a.m.",
        ),
    ],
)
def test_each_state_is_said_and_the_what_if_is_off(browser, data, clock, state, text):  # noqa: F811
    page, errors = open_live(browser, data, clock)
    page.wait_for_selector(f'.sim-stage[data-live="{state}"]')
    caption = page.locator(".sim-caption").inner_text()
    assert text in caption and ".." not in caption
    assert page.locator(".sim-go").is_disabled()
    assert "simulation still works" in page.locator(".sim-branch").inner_text().lower()
    page.click('.sim-modes [data-mode="sim"]')
    assert page.locator(".sim-go").is_enabled()
    assert errors == []
    page.close()
