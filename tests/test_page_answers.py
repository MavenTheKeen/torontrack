"""The Findings and Reliability pages in a browser with a stubbed API: the answer comes
first, null results come last, and the detail is there to open."""

import json
from pathlib import Path
from urllib.parse import urlparse

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

STATIC = Path(__file__).resolve().parents[1] / "src" / "transit" / "web" / "static"
SITE = "http://site.test"
TYPES = {".html": "text/html", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2"}
NOW = "2026-12-23T17:00:00+00:00"
LINES = [
    {"id": i, "name": f"Line {i} {name}", "color": "#008000", "text_color": "#FFFFFF",
     "timetable": i == "5", "directions": [], "stations": [], "disruptions": [],
     "status": {"line": i, "name": name, "status": "normal", "label": "Normal service",
                "alerts": [], "summary": None, "detected": None}}
    for i, name in (("1", "Yonge-University"), ("5", "Eglinton"))
]  # fmt: skip


def finding(key, title, value, no_effect=False):
    return {
        "id": key, "topic": "Buses", "title": title, "summary": f"Summary of {key}.",
        "stat": {"value": value, "label": "of arrivals"}, "no_effect": no_effect,
        "method": "Measured.", "period": ["2026-10-09", "2026-12-22"], "sources": ["TTC"],
        "chart": {"kind": "bars", "x": ["A", "B"], "y_label": "Share", "highlight": 1,
                  "series": [{"name": "Share", "values": [1, 2]}]},
    }  # fmt: skip


def gap(line, station, excess):
    return {
        "route_id": line, "station_key": station.lower(), "station_name": station,
        "service_hour": 8, "start": NOW, "end": NOW, "both_directions": False, "towards": "Finch",
        "gap_seconds": excess + 180, "scheduled_headway_seconds": 180, "excess_seconds": excess,
        "trains_delayed": 1,
    }  # fmt: skip


def hour(pct, compared):
    return {
        "hour": 8, "today_regular_pct": pct, "today_delays": 0, "today_headways": compared,
        "today_compared": compared, "week_compared": compared, "week_regular_pct": pct,
        "week_delays": 0, "week_median_headway_seconds": 200, "week_scheduled_headway_seconds": 200,
    }  # fmt: skip


API = {
    "/api/lines": {"generated_at": NOW, "lines": LINES, "stations": []},
    "/api/findings": {
        "generated_at": NOW,
        "findings": [
            finding("one", "Strongest", "+2.0 min"),
            finding("two", "Second", "70%"),
            finding("three", "Third", "35%"),
            finding("four", "Route 11 Bayview bunches more than any other route", "25%"),
            finding("five", "Rain barely changes TTC service", "-0.0 pts", no_effect=True),
        ],
    },
    "/api/reliability": {
        "generated_at": NOW,
        "available": True,
        "analytics_built_at": NOW,
        "coverage": {"first_day": "2026-10-09", "days": 76, "headways": 1000},
        "hourly": {"1": [hour(80, 100)], "5": [hour(10, 4)]},
        "longest_gaps_today": [gap("5", "Keelesdale", 16000), gap("1", "Union", 600)],
        "outages": {
            "active": [],
            "resolved_last_7_days": 0,
            "median_resolved_minutes": None,
            "longest_resolved_minutes": None,
        },
        "elevator_history": None,
    },
}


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
def visit(browser):
    page = browser.new_page(viewport={"width": 390, "height": 844})
    errors = []

    def answer(route):
        path = urlparse(route.request.url).path
        if path.startswith("/api/"):
            if path not in API:
                return route.fulfill(status=500, body="{}")
            return route.fulfill(body=json.dumps(API[path]), content_type="application/json")
        file = STATIC / ("index.html" if path == "/" else path.removeprefix("/static/"))
        if not file.is_file():
            return route.fulfill(status=404, body="")
        return route.fulfill(
            body=file.read_bytes(), content_type=TYPES.get(file.suffix, "text/javascript")
        )

    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.route(f"{SITE}/**", answer)

    def go(route):
        page.goto("about:blank")
        page.goto(f"{SITE}/{route}")
        # Folds are on the finished page only, not on its loading outline.
        page.wait_for_selector("main .fold", timeout=8000)
        return page

    yield go
    assert errors == []
    page.close()


def test_findings_lead_with_the_strongest_and_end_with_null_results(visit):
    page = visit("#/findings")
    assert page.locator("article.finding h2").all_inner_texts() == ["Strongest", "Second", "Third"]
    headings = page.locator("main h2").all_inner_texts()
    assert headings[-2:] == ["More findings", "No real difference"]
    # A null result is told in words: its near-zero number would read as a finding.
    assert "-0.0 pts" not in page.locator("main").inner_text()
    row = page.locator("details.fold", has_text="Route 11 Bayview")
    assert "25%" in row.locator("summary").first.inner_text()
    row.locator("summary").first.click()
    assert row.get_by_text("Summary of four.").is_visible()


def test_reliability_answers_first_without_lines_that_have_little_live_data(visit):
    page = visit("#/reliability")
    answer = page.locator(".answer").inner_text()
    # Line 5, placed by timetable, counts in neither the share nor the longest wait.
    assert "80% of gaps between subway trains were close to schedule today" in answer
    assert "Union" in answer and "Keelesdale" not in answer
    assert "Little live data" in page.locator(".fold", has_text="Eglinton").inner_text()
    assert page.locator(".fold[open]").count() == 0


def test_a_phone_sees_no_sideways_scroll_and_the_logo_keeps_its_name(visit):
    for route in ("#/findings", "#/reliability"):
        page = visit(route)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert page.get_by_role("link", name="Torontrack", exact=True).count() == 1
