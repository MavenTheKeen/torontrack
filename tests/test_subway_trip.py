"""The subway forecast and My trip (static/js/subway-*.mjs, simulator-trip.mjs) in a headless
browser, on made-up trains running to the learned times. How good the forecast is on real
days is tested by scripts/subway_forecast.py and subway_trips.py (docs/forecaster.md)."""

import json
from datetime import datetime, timedelta

import pytest

from tests.test_simulator import SITE, WEB, browser, serve  # noqa: F401

LEARNED = json.loads((WEB / "static" / "js" / "subway-learned.json").read_text("utf-8"))
STATIONS = LEARNED["stations"]
MIDNIGHT = datetime.fromisoformat("2026-12-17T00:00:00-05:00")  # A Thursday.
NOW = 13 * 3600
SPACING_M = 900


def arrivals(now=NOW, held=None, missing=()) -> dict:
    """An hour of even trains. `held` is (key, station, seconds): the train that last reached
    that station has stood there for so long, and those behind it stop short of it."""
    out = {}
    for key, kinds in LEARNED["times"].items():
        run, headway = kinds["weekday"]["run"][2], kinds["weekday"]["headway"][13 - 5]
        rows = []
        if key not in missing:
            for n in range(60):
                t = NOW - 7000 + n * headway
                stopped = False
                for s in range(len(run) + 1):
                    if s:
                        t += run[s - 1]
                    if held and held[0] == key and s == held[1] + 1:
                        stopped = t > now - held[2]
                    if stopped:
                        break
                    if now - 3600 < t <= now:
                        rows.append([f"{key}-{n}", s, t])
        out[key] = sorted(rows, key=lambda a: a[2])
    return out


def recent(now=NOW, **changes) -> dict:
    return {
        "generated_at": (MIDNIGHT + timedelta(seconds=now)).isoformat(),
        "day": "2026-12-17",
        "midnight": int(MIDNIGHT.timestamp()),
        "stations": STATIONS,
        "arrivals": arrivals(now),
        **changes,
    }


@pytest.fixture(scope="module")
def trip(browser):  # noqa: F811
    page = browser.new_page()
    serve(page)
    page.goto(f"{SITE}/static/icon.svg")
    page.evaluate(
        """async () => {
            window.F = await import("/static/js/subway-forecast.mjs");
            window.T = await import("/static/js/subway-trip.mjs");
            window.learned = await (await fetch("/static/js/subway-learned.json")).json();
            window.trips = (arrivals, now) => T.createTrips({
                stations: learned.stations, arrivals, now, date: "2026-12-17", learned });
        }"""
    )
    yield page
    page.close()


def test_the_page_gets_only_what_passed_its_test():
    # The time to leave and the choice of another way failed (docs/forecaster.md).
    assert set(LEARNED) == {
        "learned_from", "tested_on", "stations", "times", "fix", "gap", "range", "wait",
    }  # fmt: skip
    assert LEARNED["learned_from"][1] < LEARNED["tested_on"][0]


def test_even_service_has_no_delay_and_a_held_train_is_found(trip):
    found = trip.evaluate(
        """([even, held, now]) => [even, held].map((a) => {
            const u = F.usualTimes(learned, "1", "0", "weekday");
            const f = F.forecast(a["10"], now, u, learned, "10");
            return { delay: f.delay, gap: f.longestGap ?? null, headway: u.headway(now),
                order: f.trains.every((x) => x.at.every((t, s) => t === undefined
                    || (t > now && (x.at[s - 1] === undefined || t > x.at[s - 1])))) };
        })""",
        [arrivals(), arrivals(held=("10", 12, 600)), NOW],
    )
    even, held = found
    assert even["delay"] is None and even["order"] and held["order"]
    assert held["delay"]["station"] == 12
    assert held["gap"] >= held["delay"]["gap"] > even["headway"] + 180


def test_ways_change_lines_where_it_helps_and_never_double_back_on_line_2(trip):
    ways = trip.evaluate(
        """([a, now]) => { const x = trips(a, now);
            return [["eglinton", "jane"], ["pape", "broadview"], ["queen", "college"]]
                .map(([p, q]) => x.ways(p, q).map((w) => w.legs.map((l) => l.key))); }""",
        [arrivals(), NOW],
    )
    assert ways[0][0] == ["10", "21"]
    assert ways[1][0] == ["21"] and ways[2][0] == ["11"]
    assert all(not (len(w) == 3 and w[0][0] == "2" and w[0] != w[2]) for w in ways[1])


def test_a_ride_keeps_to_the_usual_times_when_service_is_even(trip):
    ride = trip.evaluate(
        """([a, now]) => { const x = trips(a, now), t = x.advise("eglinton", "jane");
            return { ...t.usual, headways: t.usual.way.usual, changed: t.change }; }""",
        [arrivals(), NOW],
    )
    assert ride["arrive"] - ride["leave"] == pytest.approx(ride["headways"], abs=420)
    assert ride["leave"] < ride["early"] < ride["arrive"] < ride["late"]
    assert ride["changed"] is False  # Another way is never suggested on the page.
    for leg in ride["legs"]:
        times = [t for _, t in leg["stops"]]
        assert times == sorted(times) and times[0] == leg["board"] and times[-1] == leg["arrive"]


def test_no_trip_is_offered_where_nothing_has_run(trip):
    found = trip.evaluate(
        """([a, now]) => { const x = trips(a, now);
            return [x.advise("jane", "pape"), x.advise("finch", "union")?.usual.legs.length]; }""",
        [arrivals(missing=("20",)), NOW],
    )
    assert found == [None, 1]


def test_a_trip_under_way_keeps_what_happened_and_takes_newer_times(trip):
    out = trip.evaluate(
        """([a, b, now]) => {
            const t = trips(a, now).advise("eglinton", "jane").usual;
            const mid = t.legs[0].board + 120;
            const places = [t.leave, mid, t.legs[0].arrive + 5, t.legs[1].board + 60, t.arrive + 1]
                .map((at) => T.riderAt(t, at).doing);
            const later = trips(b, now + 300).follow(t);
            return { places, board: [t.legs[0].board, later.legs[0].board],
                arrive: later.arrive - t.arrive,
                spread: later.late - later.early > 0, ahead: later.arrive > now + 300 }; }""",
        [arrivals(), arrivals(NOW + 300), NOW],
    )
    assert out["places"] == ["waiting", "riding", "changing", "riding", "arrived"]
    assert out["board"][1] == pytest.approx(out["board"][0], abs=90)
    assert abs(out["arrive"]) < 300 and out["spread"] and out["ahead"]


def answer_api(page, data):
    lines = []
    for n, (line, keys) in enumerate(STATIONS.items()):
        ends = [k.replace("-", " ").title() for k in (keys[-1], keys[0])]
        lines.append(
            {
                "id": line,
                "name": f"Line {line}",
                "color": ["#D5C82B", "#008000"][n],
                "text_color": "#000000",
                "timetable": False,
                "stations": keys,
                "directions": [{"direction_id": d, "towards": ends[d]} for d in (0, 1)],
                "station_measures": [i * SPACING_M for i in range(len(keys))],
                "path": [
                    [43.67 + n * 0.0, -79.55 + i * 0.0112] if n else [43.78 - i * 0.008, -79.41]
                    for i in range(len(keys))
                ],
            }  # fmt: skip
        )
    names = {k: k.replace("-", " ").title() for keys in STATIONS.values() for k in keys}
    stations = [
        {"key": k, "name": v, "lines": [x["id"] for x in lines if k in x["stations"]]}
        for k, v in names.items()
    ]

    def answer(route):
        url = route.request.url
        if url.endswith("/api/lines"):
            return route.fulfill(json={"lines": lines, "stations": stations})
        if url.endswith("/api/map"):
            made = {"generated_at": recent()["generated_at"], "lines": lines, "stations": stations}
            return route.fulfill(json=made)
        if url.endswith("/api/subway/recent"):
            return route.fulfill(json=data) if data else route.fulfill(status=503, body="{}")
        return route.fallback()

    page.route(f"{SITE}/api/**", answer)


def open_trip(browser, data, size=(390, 844), path="trip", scheme="light"):  # noqa: F811
    width, height = size
    context = browser.new_context(
        viewport={"width": width, "height": height}, color_scheme=scheme, reduced_motion="reduce"
    )
    page = context.new_page()
    errors = serve(page)
    answer_api(page, data)
    page.goto(f"{SITE}/#/simulator/{path}")
    return page, errors


@pytest.mark.parametrize(("size", "scheme"), [((1440, 900), "light"), ((390, 844), "dark")])
def test_my_trip_shows_wait_range_and_steps_and_saves_on_the_device(browser, size, scheme):  # noqa: F811
    axe = pytest.importorskip("axe_playwright_python.sync_playwright").Axe()
    page, errors = open_trip(browser, recent(), size, scheme=scheme)
    page.wait_for_selector(".trip-steps li")
    page.select_option(".trip-panel select >> nth=0", "eglinton")
    page.select_option(".trip-panel select >> nth=1", "jane")
    text = page.locator(".trip-result").inner_text()
    assert "Arrive" in text and "Likely wait" in text and "Change at Bloor Yonge to Line 2" in text
    assert "leave by" not in text.lower() and "quicker" not in text.lower()
    assert page.locator(".sim-tag").inner_text() == "Estimated"
    page.get_by_role("button", name="Save trip").click()
    assert page.locator(".trip-use").all_inner_texts() == ["Eglinton to Jane"]
    page.reload()
    page.wait_for_selector(".trip-steps li")
    assert page.locator(".trip-panel select").first.input_value() == "eglinton"
    page.get_by_role("button", name="Start this trip now").click()
    assert page.locator('.trip-steps [aria-current="step"]').count() == 1
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    found = axe.run(page).response["violations"]
    assert [v["id"] for v in found if v["impact"] in ("serious", "critical")] == []
    page.get_by_role("button", name="Remove Eglinton to Jane").click()
    assert page.evaluate("localStorage.getItem('simulator-trips')") == "[]"
    assert errors == []
    page.context.close()


@pytest.mark.parametrize(
    ("data", "text"),
    [
        (None, "cannot be read right now"),
        (
            recent(generated_at=(MIDNIGHT + timedelta(seconds=NOW + 900)).isoformat()),
            "No train has",
        ),
        (recent(stations={**STATIONS, "2": STATIONS["2"][1:]}), "list of stations has changed"),
        (recent(arrivals=arrivals(missing=("10", "11"))), "No forecast for this trip"),
    ],
)
def test_no_forecast_is_made_up_when_the_data_cannot_give_one(browser, data, text):  # noqa: F811
    page, errors = open_trip(browser, data)
    page.wait_for_function(
        "(t) => document.querySelector('.trip-arrive')?.textContent.includes(t)", arg=text
    )
    assert not page.locator(".trip-steps").is_visible()
    assert page.get_by_role("button", name="Start this trip now").is_disabled()
    assert errors == []
    page.context.close()


def test_a_held_train_is_said_on_the_trip_and_in_live(browser):  # noqa: F811
    page, errors = open_trip(browser, recent(arrivals=arrivals(held=("10", 8, 600))))
    page.wait_for_selector(".trip-warning:not([hidden])")
    warning = page.locator(".trip-warning").inner_text()
    assert "Line 1 train towards Vaughan Metropolitan Centre has not moved on from" in warning
    found = page.evaluate(
        """async () => (await import("/static/js/simulator-trip.mjs")).held("1", "weekday")"""
    )
    assert len(found) == 1 and found[0]["direction"] == 0 and found[0]["gap"] > 600
    assert errors == []
    page.context.close()


def test_line_2_has_its_own_simulator_and_other_lines_do_not(browser):  # noqa: F811
    page, errors = open_trip(browser, recent(), path="2")
    page.wait_for_selector(".sim-stage.ready, .sim-stage.flat", timeout=30_000)
    assert page.locator("h1").inner_text() == "Line 2 simulator"
    assert page.locator(".sim-views [aria-current]").inner_text() == "Line 2"
    assert page.locator(".sim-change").get_attribute("href") == "#/simulator"
    page.click(".sim-go")
    page.wait_for_selector('.sim-stage[data-phase="active"]')
    page.goto(f"{SITE}/#/simulator/9")
    page.wait_for_selector(".page-error")
    assert errors == []
    page.context.close()
