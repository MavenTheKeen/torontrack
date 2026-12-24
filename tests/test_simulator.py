"""The Line 1 simulator (static/js/simulator*.mjs) in a headless browser: the model on its
own, and the page against a stubbed API under the site's Content Security Policy.

Skipped where Playwright's browser is not installed.
"""

import json
import re
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

WEB = Path(__file__).resolve().parents[1] / "src" / "transit" / "web"
SITE = "http://sim.test"
TYPES = {".html": "text/html", ".css": "text/css", ".svg": "image/svg+xml"}
POLICY = re.search(r'Security-Policy"\] = \((.*?)\)', (WEB / "app.py").read_text("utf-8"), re.S)
CSP = "".join(re.findall(r'"([^"]*)"', POLICY[1]))

KEYS = [
    "finch", "lawrence", "eglinton", "st-clair", "bloor-yonge", "queen", "union", "st-george",
    "wilson", "vaughan-metropolitan-centre",
]  # fmt: skip
SERVER_TIME = "2026-10-09T13:00:00+00:00"  # A Friday, unlike the device's own date.
SPACING_M, RUN_S, HEADWAY_S = 1500, 150, 180
MEASURES = [i * SPACING_M for i in range(len(KEYS))]


def replay(day: str, direction: int, start: int, headway: int = HEADWAY_S) -> dict:
    """Three hours of perfectly even trains, in the shape of /api/replay."""
    begin = datetime.fromisoformat(f"{day}T00:00:00-05:00") + timedelta(hours=start)
    order = list(range(len(KEYS)))[:: -1 if direction else 1]
    first = int(begin.timestamp())
    trains = []
    for n in range(3 * 3600 // headway - 10):
        leaves = first + n * headway
        arrivals = [[i, leaves + k * RUN_S] for k, i in enumerate(order)]
        trains.append({"id": str(n), "arrivals": arrivals})
    return {"day": day, "direction": direction, "start": begin.isoformat(), "trains": trains}


def api(url: str) -> dict:
    path, query = urlparse(url).path, parse_qs(urlparse(url).query)
    directions = [
        {"direction_id": 0, "towards": "Vaughan Metropolitan Centre"},
        {"direction_id": 1, "towards": "Finch"},
    ]
    line = {
        "id": "1", "name": "Yonge-University", "color": "#D5C82B", "text_color": "#000000",
        "timetable": False, "directions": directions,
    }  # fmt: skip
    if path == "/api/lines":
        return {"lines": [line], "stations": [{"key": k, "lines": ["1"]} for k in KEYS]}
    if path == "/api/map":
        path_points = [[43.78 - m / 111_000, -79.41] for m in MEASURES]
        stations = [{"key": k, "name": k.replace("-", " ").title(), "lines": ["1"]} for k in KEYS]
        track = {"path": path_points, "station_measures": MEASURES, "stations": KEYS}
        return {"generated_at": SERVER_TIME, "lines": [{**line, **track}], "stations": stations}
    if path == "/api/replay":
        return replay(query["day"][0], int(query["direction"][0]), int(query["start"][0]))
    return {}


@pytest.fixture(scope="module")
def browser():
    with sync_api.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except Exception as exc:  # Browser binaries not installed.
            pytest.skip(f"Chromium unavailable: {exc}")
        yield browser
        browser.close()


def serve(page, failing: str | None = None):
    """The site's own files and policy, with the API stubbed. Returns the errors seen."""
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.on(
        "console",
        lambda m: errors.append(m.text) if "Content Security Policy" in m.text else None,
    )

    def answer(route):
        path = urlparse(route.request.url).path
        headers = {"Content-Security-Policy": CSP}
        if path.startswith("/api/"):
            if failing and path.startswith(failing):
                return route.fulfill(status=503, body="{}", headers=headers)
            return route.fulfill(json=api(route.request.url), headers=headers)
        file = WEB / "static" / ("index.html" if path == "/" else path.removeprefix("/static/"))
        if not file.is_file():
            return route.fulfill(status=404, body="")
        kind = TYPES.get(file.suffix, "text/javascript")
        return route.fulfill(body=file.read_bytes(), content_type=kind, headers=headers)

    page.route(f"{SITE}/**", answer)
    return errors


@pytest.fixture(scope="module")
def model(browser):
    """A page with the engine and a calibrated line as `E` and `L`, and small helpers."""
    page = browser.new_page()
    serve(page)
    page.goto(f"{SITE}/static/icon.svg")
    day = "2026-12-17"
    replays = [replay(day, d, h) for d in (0, 1) for h in (5, 8, 11, 14, 17, 20, 23)]
    page.evaluate(
        """async ([replays, measures, keys]) => {
            window.E = await import("/static/js/simulator-engine.mjs");
            window.C = E.calibrate(replays, measures);
            const stations = keys.map((key) => ({ key, name: key }));
            window.L = E.makeLine({ stations, measures, calibration: C });
            window.run = (sim, seconds, each = () => {}) => {
                for (let i = 0; i < seconds; i++) { E.step(L, sim); each(sim); }
                return sim;
            };
        }""",
        [replays, MEASURES, KEYS],
    )
    yield page
    page.close()


def test_the_scripts_policy_is_the_site_s_own():
    assert "script-src 'self'" in CSP and "unsafe" not in CSP


def test_headways_and_run_times_come_from_the_measured_trains(model):
    found = model.evaluate("C")
    assert found["headway"]["8"] == found["headway"]["25"] == HEADWAY_S
    assert all(run == RUN_S for way in found["run"] for run in way)
    assert found["runsMeasured"] == 1


def test_missed_and_doubled_arrivals_do_not_set_the_pace(model):
    data = replay("2026-12-17", 0, 8)
    data["trains"] = [t for n, t in enumerate(data["trains"]) if n % 7]  # Some missed.
    ghost = data["trains"][3]  # One train reported under two labels.
    data["trains"].append(
        {"id": "ghost", "arrivals": [[i, at + 10] for i, at in ghost["arrivals"]]}
    )
    headway = model.evaluate("([r, m]) => E.calibrate([r], m).headway", [data, MEASURES])
    assert headway["8"] == HEADWAY_S
    # An hour with no trains falls back to a typical value rather than to nothing.
    assert headway["20"] > 0


def test_normal_service_stays_even_and_keeps_measured_times(model):
    out = model.evaluate(
        """() => {
            const sim = E.createSim(L, { time: 8 * 3600 });
            let closest = Infinity, worst = 0, fullest = 0, least = Infinity;
            run(sim, 7200, (s) => {
                for (const trains of s.trains) trains.forEach((t, j) => {
                    if (j) closest = Math.min(closest, trains[j - 1].pos - t.pos);
                    fullest = Math.max(fullest, t.load);
                    least = Math.min(least, t.load);
                });
                if (s.t % 60 === 0) worst = Math.max(worst, E.summary(L, s).longest.seconds);
            });
            const mean = (x) => x.reduce((a, b) => a + b, 0) / x.length;
            return { closest, worst, fullest, least, trips: sim.trips.map(mean) };
        }"""
    )
    assert out["closest"] > 250  # A train is 138 m long.
    assert out["worst"] < 1.8 * HEADWAY_S
    assert 0 <= out["least"] and out["fullest"] <= 1100.001
    measured = RUN_S * (len(KEYS) - 1)
    assert all(abs(trip / measured - 1) < 0.08 for trip in out["trips"])


def test_a_delay_opens_a_gap_that_travels_with_crowds_and_bunching(model):
    out = model.evaluate(
        """() => {
            const sim = E.createSim(L, { time: 8 * 3600 });
            const twin = E.cloneSim(sim);
            E.addIncident(L, sim, { kind: "medical", station: 4, direction: 0 });
            const seen = [];
            for (let minute = 1; minute <= 25; minute++) {
                run(sim, 60); run(twin, 60);
                const s = E.summary(L, sim, twin);
                seen.push({ ...s, next: sim.waiting[0][5], usual: twin.waiting[0][5] });
            }
            return { seen, twin: E.summary(L, twin).longest.seconds };
        }"""
    )
    during, after, later = out["seen"][8], out["seen"][13], out["seen"][19]
    assert during["held"] >= 2
    assert during["next"] > 2 * during["usual"]  # The platform past the delay fills up.
    assert after["longest"]["seconds"] > 600 and after["bunched"] >= 1
    assert after["longest"]["d"] == later["longest"]["d"] == 0
    assert later["longest"]["station"] > after["longest"]["station"] >= 4
    assert later["extraWaitMinutes"] > during["extraWaitMinutes"] > 0
    assert out["twin"] < 1.8 * HEADWAY_S  # The same service without the delay is untouched.


def test_without_a_delay_the_copy_stays_identical(model):
    same = model.evaluate(
        """() => {
            const sim = E.createSim(L, { time: 12 * 3600 });
            const twin = E.cloneSim(sim);
            run(sim, 3600); run(twin, 3600);
            return sim.waitSeconds === twin.waitSeconds && sim.waitSeconds > 0;
        }"""
    )
    assert same


def test_an_emergency_stops_both_ways_and_signals_only_slow(model):
    out = model.evaluate(
        """() => ["emergency", "signals"].map((kind) => {
            const sim = E.createSim(L, { time: 17 * 3600 });
            E.addIncident(L, sim, { kind, station: 4 });
            const from = sim.t;
            run(sim, 900);
            return [0, 1].map((d) => {
                const k = L.stopOf(d, 5 - 2 * d); // The stop just past the delay, that way.
                return sim.log.filter((e) => e.d === d && e.k === k && e.t > from + 300).length;
            });
        })"""
    )
    assert out[0] == [0, 0]
    assert all(count > 0 for count in out[1])


def test_a_set_headway_changes_how_many_trains_run(model):
    few, many = model.evaluate(
        """[600, 120].map((headway) => {
            const s = E.summary(L, E.createSim(L, { time: 12 * 3600, headway }));
            return { trains: s.trains, waiting: s.waiting };
        })"""
    )
    assert many["trains"] > 3 * few["trains"]
    assert few["waiting"] > 3 * many["waiting"]


@pytest.mark.parametrize("size", [(1440, 900), (390, 844)])
def test_the_page_runs_a_delay_from_one_button(browser, size):
    page = browser.new_page(viewport={"width": size[0], "height": size[1]})
    errors = serve(page)
    page.goto(f"{SITE}/#/simulator")
    page.wait_for_selector(".sim-stage.ready, .sim-stage.flat", timeout=30_000)
    assert page.locator("h1").inner_text() == "Line 1 simulator"
    assert "Simulation, not live" in page.locator(".sim-stage").inner_text()
    go = page.locator(".sim-go")
    box = go.bounding_box()
    assert box["y"] + box["height"] <= size[1]  # In view without scrolling.
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    go.click()
    page.wait_for_selector('.sim-stage[data-phase="active"]')
    assert "Medical emergency at Bloor Yonge" in page.locator(".sim-caption").inner_text()
    assert page.locator(".sim-crowds li").count() == len(KEYS)
    # Leaving stops the simulation cleanly.
    page.evaluate("location.hash = '#/explore'")
    page.wait_for_selector(".explore-list")
    page.wait_for_timeout(300)
    assert page.locator("body.sim-mode").count() == 0
    assert errors == []
    page.close()


def test_the_sliders_set_the_hour_and_the_headway(browser):
    page = browser.new_page()
    errors = serve(page)
    page.goto(f"{SITE}/#/simulator")
    page.wait_for_selector(".sim-stage.ready, .sim-stage.flat", timeout=30_000)
    set_slider = (
        "(n, v) => { n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); }"
    )
    hour, headway = page.locator(".sim-panel input[type=range]").all()
    hour.evaluate(set_slider, "72")
    page.locator(".sim-clock", has_text="6:0").wait_for()
    headway.evaluate(set_slider, "600")
    assert page.locator(".sim-field output").last.inner_text() == "10 min"
    page.click(".sim-link")
    assert page.locator(".sim-field output").last.inner_text() == "3 min"
    assert errors == []
    page.close()


def test_without_replays_the_page_says_its_values_are_typical(browser):
    page = browser.new_page()
    serve(page, failing="/api/replay")
    page.goto(f"{SITE}/#/simulator")
    page.wait_for_selector(".sim-method")
    text = page.locator(".sim-method").inner_text()
    assert "Typical values" in text and "could not be loaded" in text
    page.close()


def test_the_last_weekday_skips_weekends_and_holidays(browser):
    page = browser.new_page()
    serve(page)
    page.goto(f"{SITE}/")
    days = page.evaluate(
        """async () => {
            const { lastWeekday } = await import("/static/js/simulator.mjs");
            return ["2026-12-16T15:00", "2026-12-14T15:00", "2026-12-28T15:00", "2026-12-17T03:00"]
                .map((t) => lastWeekday(new Date(`${t}:00Z`)));
        }"""
    )
    # The last is still the evening of the 16th in Toronto.
    assert days == ["2026-12-15", "2026-12-11", "2026-12-24", "2026-12-15"]
    page.close()


def test_the_fixture_is_json(model):  # Playwright passes it as JSON; NaN would become null.
    json.dumps(model.evaluate("C"), allow_nan=False)


def test_the_measured_day_follows_the_server_s_clock(browser):
    page = browser.new_page()
    serve(page)
    asked = []
    page.on("request", lambda r: asked.append(r.url) if "/api/replay" in r.url else None)
    page.goto(f"{SITE}/#/simulator")
    page.wait_for_selector(".sim-method")
    assert len(asked) == 14
    assert {parse_qs(urlparse(url).query)["day"][0] for url in asked} == {"2026-10-08"}
    page.close()
