"""Open every page of the site in a phone-sized browser and report what is wrong.

For each page: JavaScript errors, failed API responses, an error page, and
accessibility problems found by axe-core (serious and critical only). A screenshot of each
page is saved. Used by tests/test_pages.py against a local server in CI, and by hand
against the live site:

    python scripts/page_check.py https://torontrack.skynetlab.duckdns.org --out artifacts/pages

Needs the `browser` dependency group (uv sync --group browser) and
`playwright install chromium`. Exits 1 when any page has a problem.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

PAGES = {
    "status": "#/",
    "line": "#/line/1",
    "reliability": "#/reliability",
    "findings": "#/findings",
    "forecast": "#/forecast",
    "data": "#/data",
    "wrapped": "#/wrapped",
    "explore": "#/explore",
    "pipeline": "#/pipeline",
    "events": "#/events",
    "developers": "#/developers",
    "replay": "#/reliability/replay/2",
    "simulator": "#/simulator",
    "simulator-line-2": "#/simulator/2",
    "simulator-trip": "#/simulator/trip",
    "map": "#/map",
}
PHONE = {"width": 390, "height": 844}
SERIOUS = ("serious", "critical")
# Layers whose files a deployment builds separately (docs/map.md); a test server has none.
OPTIONAL = ("/map-data/", "/tiles/", ".pmtiles")


def check_page(page, base: str, name: str, route: str, out: Path | None) -> dict:
    from axe_playwright_python.sync_playwright import Axe

    errors: list[str] = []
    failed: list[str] = []
    page.on("pageerror", lambda exc: errors.append(f"pageerror: {exc}"))
    page.on(
        "console",
        lambda msg: (
            errors.append(f"console: {msg.text}")
            if msg.type == "error" and "Failed to load resource" not in msg.text
            else None
        ),
    )
    page.on(
        "response",
        # A server error or a request the site itself built wrong. 404 and 503 are how the
        # API says a source has no data yet or an optional service is off.
        lambda r: (
            failed.append(f"{r.status} {r.url}")
            if r.status in (400, 405, 422) or (r.status >= 500 and r.status != 503)
            else None
        ),
    )
    page.goto(f"{base}/{route}", wait_until="networkidle", timeout=60_000)
    page.wait_for_timeout(1500 if name != "map" else 4000)
    unavailable = page.locator("main .page-error").count() > 0
    failed = [f for f in failed if not any(o in f for o in OPTIONAL)]
    problems = []
    if name != "map":  # The map canvas is checked by its own tests; axe cannot read WebGL.
        results = Axe().run(page)
        for v in results.response["violations"]:
            if v["impact"] in SERIOUS:
                targets = [", ".join(n["target"]) for n in v["nodes"][:3]]
                problems.append(f"{v['impact']} {v['id']}: {v['help']} ({'; '.join(targets)})")
    if out:
        out.mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(out / f"{name}.png"), full_page=name != "map")
    return {
        "page": name,
        "errors": errors,
        "failed_requests": failed,
        "unavailable": unavailable,
        "accessibility": problems,
    }


def check_site(base: str, out: Path | None = None, pages: dict | None = None) -> list[dict]:
    from playwright.sync_api import sync_playwright

    base = base.rstrip("/")
    reports = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for scheme in ("light", "dark"):
            context = browser.new_context(
                viewport=PHONE, device_scale_factor=2, color_scheme=scheme, is_mobile=True
            )
            for name, route in (pages or PAGES).items():
                if scheme == "dark" and name == "map":
                    continue
                page = context.new_page()
                report = check_page(page, base, name, route, out / scheme if out else None)
                report["scheme"] = scheme
                reports.append(report)
                page.close()
            context.close()
        browser.close()
    return reports


def bad(report: dict) -> bool:
    return bool(
        report["errors"]
        or report["failed_requests"]
        or report["unavailable"]
        or report["accessibility"]
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("base", help="Site address, such as http://127.0.0.1:8000")
    parser.add_argument("--out", type=Path, help="Folder for screenshots")
    args = parser.parse_args()
    reports = check_site(args.base, args.out)
    for r in reports:
        if bad(r):
            print(json.dumps(r, indent=1))
    print(f"{sum(map(bad, reports))} of {len(reports)} page views have problems")
    return 1 if any(map(bad, reports)) else 0


if __name__ == "__main__":
    sys.exit(main())
