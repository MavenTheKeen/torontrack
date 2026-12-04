"""The Developers page's endpoint list matches the app's routes."""

from datetime import date

from fastapi.testclient import TestClient

from transit.config import Settings
from transit.web import api_catalog
from transit.web.app import create_app


def app_routes():
    app = create_app(Settings(database_url="postgresql://unused@127.0.0.1:1/unused"))
    return app, {
        r.path
        for r in app.routes
        if "GET" in (getattr(r, "methods", None) or ()) and r.path.startswith(("/api/", "/health"))
    }


def test_every_get_endpoint_is_listed_or_site_only_and_nothing_else():
    _, routes = app_routes()
    listed = {path.split("?")[0] for _, path, _, _ in api_catalog.ENDPOINTS}
    assert listed.isdisjoint(api_catalog.SITE_ONLY)
    assert routes == listed | set(api_catalog.SITE_ONLY)


def test_examples_are_concrete_paths_of_their_endpoints():
    for group in api_catalog.catalog(date(2026, 12, 4))["groups"]:
        for e in group["endpoints"]:
            assert "{" not in e["example"], e
            pattern = e["path"].split("?")[0]
            assert api_catalog._matches(pattern, e["example"].split("?")[0]), e
    found = {
        e["path"]: e["example"]
        for g in api_catalog.catalog(date(2026, 12, 4))["groups"]
        for e in g["endpoints"]
    }
    assert found["/api/report-card/{month}"] == "/api/report-card/2026-11"
    assert found["/api/last-trains?day="] == "/api/last-trains?day=2026-12-04"


def test_only_public_paths_are_open_to_other_sites():
    app, _ = app_routes()
    client = TestClient(app)
    catalog = client.get("/api/catalog")
    assert catalog.headers["access-control-allow-origin"] == "*"
    assert catalog.headers["cross-origin-resource-policy"] == "cross-origin"
    assert catalog.json()["rate_limit_per_minute"] > 0
    assert api_catalog.open_path("/api/stations/union")
    assert api_catalog.open_path("/data/index.json")
    assert api_catalog.open_path("/calendar/closures.ics")
    assert not api_catalog.open_path("/api/regional/stations/UN")
    assert not api_catalog.open_path("/api/agenda")
    assert not api_catalog.open_path("/static/js/core.js")
    page = client.get("/static/js/core.js")
    assert "access-control-allow-origin" not in page.headers
    assert page.headers["cross-origin-resource-policy"] == "same-origin"


def test_a_badge_shows_the_line_and_its_status_and_escapes_text():
    from transit.web import badges

    lines = [{"line": "1", "status": "delays", "label": "Delays"}]
    image = badges.line_badge(lines, "1")
    assert image.startswith("<svg") and 'aria-label="TTC Line 1: Delays"' in image
    assert badges.COLOURS["delays"] in image
    assert badges.line_badge(lines, "9") is None
    assert "&lt;b&gt;" in badges.svg("<b>", "x", "#000")
