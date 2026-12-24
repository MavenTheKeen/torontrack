"""The Status page in a browser with a stubbed API: what a rider reads first, for calm,
reported, unconfirmed, unknown and failing data."""

import json
from pathlib import Path
from urllib.parse import urlparse

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

STATIC = Path(__file__).resolve().parents[1] / "src" / "transit" / "web" / "static"
SITE = "http://site.test"
TYPES = {".html": "text/html", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2"}
NOW = "2026-12-23T17:00:00+00:00"
STATIONS = {
    "1": ["finch", "sheppard-yonge", "eglinton", "bloor-yonge", "union", "st-george", "cedarvale",
          "lawrence-west", "finch-west", "vaughan-metropolitan-centre"],
    "2": ["kipling", "st-george", "bloor-yonge", "broadview", "woodbine", "kennedy"],
    "4": ["sheppard-yonge", "don-mills"],
}  # fmt: skip
GAP = {
    "line": "1", "towards": "Finch", "seconds": 840, "usual_seconds": 300,
    "behind": "Cedarvale", "ahead": "Finch West", "station_keys": ["cedarvale", "finch-west"],
}  # fmt: skip


def line(route, status="normal", label="Normal service", summary=None, detected=None, spans=()):
    return {
        "id": route, "name": f"Line{route} Line", "color": "#008000", "text_color": "#FFFFFF",
        "timetable": False, "directions": [], "stations": STATIONS[route],
        "disruptions": list(spans),
        "status": {"line": route, "name": f"Line{route} Line", "status": status, "label": label,
                   "alerts": [], "summary": summary, "detected": detected},
    }  # fmt: skip


DELAY = {
    "status": "delays", "label": "Delays", "summary": "Delays between Broadview and Woodbine.",
    "spans": [{"from": 3, "to": 4, "status": "delays", "summary": ""}],
}  # fmt: skip


@pytest.fixture(scope="module")
def browser():
    with sync_api.sync_playwright() as p:
        try:
            browser = p.chromium.launch()
        except Exception as exc:  # Browser binaries not installed.
            pytest.skip(f"Chromium unavailable: {exc}")
        yield browser
        browser.close()


@pytest.fixture
def home(browser):
    """Opens the Status page with these lines; `data["fail"]` then makes the API fail."""
    pages = []

    def open_page(lines, unusual=None, width=390):
        page = browser.new_page(viewport={"width": width, "height": 844})
        pages.append(page)
        keys = sorted({k for line in lines for k in line["stations"]})
        fresh = {"as_of": NOW, "stale": False}
        data = {
            "fail": False,
            "/api/lines": {
                "generated_at": NOW,
                "lines": lines,
                "stations": [
                    {"key": k, "name": k.replace("-", " ").title(), "lines": []} for k in keys
                ],
            },
            "/api/alerts": {
                "alerts_as_of": fresh, "active": [], "upcoming": [], "accessibility": [],
            },
            "/api/unusual": unusual or {"subway": [], "routes": []},
        }  # fmt: skip

        def answer(route):
            path = urlparse(route.request.url).path
            if path.startswith("/api/"):
                if data["fail"] or path not in data:
                    return route.fulfill(status=500, body="{}")
                return route.fulfill(body=json.dumps(data[path]), content_type="application/json")
            file = STATIC / ("index.html" if path == "/" else path.removeprefix("/static/"))
            if not file.is_file():
                return route.fulfill(status=404, body="")
            return route.fulfill(
                body=file.read_bytes(), content_type=TYPES.get(file.suffix, "text/javascript")
            )

        page.errors = []
        page.on("pageerror", lambda exc: page.errors.append(str(exc)))
        page.route(f"{SITE}/**", answer)
        page.goto(f"{SITE}/")
        page.wait_for_selector("main h1")
        page.data = data
        return page

    yield open_page
    for page in pages:
        assert page.errors == []
        page.close()


def test_a_calm_network_is_said_in_one_sentence_and_every_line_is_on_the_first_screen(home):
    page = home([line("1"), line("2"), line("4")])
    assert page.locator("main h1").inner_text() == "All three lines are running normally"
    rows = page.locator(".board-line")
    assert rows.count() == 3
    last = rows.last.bounding_box()
    assert last["y"] + last["height"] < 844 - 64  # Above the phone's tab bar.
    assert page.locator(".net-trouble").count() == 0


def test_reported_and_unconfirmed_delays_are_counted_apart_and_come_first(home):
    page = home([line("1"), line("2", **DELAY), line("4")], {"subway": [GAP], "routes": []})
    assert page.locator("main h1").inner_text() == "Line 2 is delayed"
    said = page.locator(".summary p").inner_text()
    assert said.startswith("Line 1 may also be delayed. The other one is normal.")
    rows = page.locator(".board-line").all_inner_texts()
    assert "Line2" in rows[0] and "TTC alert" in rows[0]
    assert "Line1" in rows[1] and "Possible delay" in rows[1]
    assert "14 min gap" in rows[1] and "TTC has not confirmed it" in rows[1]
    # Each is marked on the diagram in its own way, and described for a screen reader.
    assert page.locator(".net-trouble.confirmed").count() == 1
    assert page.locator(".net-trouble.possible").count() == 1
    label = page.locator("svg.network").get_attribute("aria-label")
    assert "Line 2, delays: Broadview to Woodbine" in label
    assert "Line 1, possible delay: Cedarvale to Finch West" in label


def test_an_unconfirmed_delay_alone_never_reads_as_a_delay(home):
    incident = {
        "message": "No southbound train at Eglinton in 12 min", "station_key": "eglinton",
        "station_keys": ["eglinton", "bloor-yonge"], "scheduled_headway_seconds": 180,
    }  # fmt: skip
    detected = {"status": "possible_delay", "label": "Possible", "incidents": [incident]}
    page = home([line("1", detected=detected), line("2")])
    assert page.locator("main h1").inner_text() == "Line 1 may be delayed"
    assert page.locator(".summary p").inner_text().startswith("No TTC alerts.")


def test_a_line_without_a_status_is_not_called_normal(home):
    page = home([line("1"), line("2", "unknown", "Status unavailable")])
    assert page.locator("main h1").inner_text() == "No subway problems reported"
    assert "Line 2 has no current status" in page.locator(".summary p").inner_text()


def test_no_status_at_all_is_said_plainly(home):
    page = home([line(k, "unknown", "Status unavailable") for k in ("1", "2")])
    assert page.locator("main h1").inner_text() == "Subway status is not available"


def test_slow_routes_are_bars_not_sentences(home):
    routes = [{"short_name": "17", "ratio": 0.42}, {"short_name": "504", "ratio": 0.7}]
    page = home([line("1")], {"subway": [], "routes": routes})
    rows = page.locator(".speed-bars li")
    assert rows.count() == 2 and "42%" in rows.first.inner_text()
    assert page.locator(".speed-bars .streetcar").inner_text().endswith("504")


def test_a_failed_refresh_keeps_the_page_and_says_so_at_the_top(home):
    page = home([line("1")])
    page.data["fail"] = True
    page.evaluate("route({ refresh: true })")
    page.wait_for_selector(".refresh-notice")
    assert page.locator(".refresh-notice").bounding_box()["y"] < 200
    assert page.locator(".board-line").count() == 1
    page.data["fail"] = False
    page.evaluate("route({ refresh: true })")
    page.wait_for_selector(".refresh-notice", state="detached")


def test_an_unreachable_service_offers_another_try(home):
    page = home([line("1")])
    page.data["fail"] = True
    page.evaluate("route()")
    page.wait_for_selector(".page-error")
    page.data["fail"] = False
    page.get_by_role("button", name="Try again").click()
    page.wait_for_selector(".board-line")


@pytest.mark.parametrize("width", [320, 390, 768, 1440])
def test_the_page_never_scrolls_sideways(home, width):
    page = home([line("1"), line("2", **DELAY)], {"subway": [GAP], "routes": []}, width=width)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
