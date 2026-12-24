"""Capture the README and docs screenshots and the demo GIF from the live site.

Usage: python scripts/capture_screenshots.py [base URL]

Requires Playwright with Chromium and Pillow. Images are written to docs/screenshots.
"""

import base64
import io
import sys
from pathlib import Path

from PIL import Image
from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "https://torontrack.skynetlab.duckdns.org"
OUT = Path(__file__).resolve().parent.parent / "docs" / "screenshots"
DESKTOP = {"width": 1280, "height": 800}
PHONE = {"width": 390, "height": 844}
GIF_SIZE = (960, 600)
GIF_FRAME_MS = 140
SOCIAL = """<!doctype html><html><head><style>
@font-face {{ font-family: Barlow; src: url('{body}'); }}
@font-face {{ font-family: "Barlow Condensed"; font-weight: 700; src: url('{display}'); }}
body {{ margin: 0; height: 640px; overflow: hidden; display: grid;
  grid-template-columns: 520px 1fr; font-family: Barlow, Arial, sans-serif;
  background: #f3f5f8; color: #141d3b; }}
.text {{ padding: 72px 48px; display: flex; flex-direction: column; justify-content: center;
  gap: 22px; border-right: 6px solid #e8336d; }}
.name {{ display: flex; align-items: center; gap: 18px;
  font-family: "Barlow Condensed"; font-size: 76px; font-weight: 700; line-height: 0.95; }}
.what {{ margin: 0; font-size: 28px; line-height: 1.3; color: #141d3b; }}
.url {{ margin: 0; font-size: 20px; color: #4c5775; }}
.shot {{ background: url('{shot}') 80% 60% / auto 150%; }}
</style></head><body><div class="text">
<div class="name"><img src="{logo}" width="72" height="72">Torontrack</div>
<p class="what">Live transit, food inspections, city services, weather and findings for
Toronto, from open data.</p>
<p class="url">torontrack.skynetlab.duckdns.org</p></div><div class="shot"></div></body></html>"""


def open_map(page, kind: str) -> None:
    page.click(f".map-kind-option[data-kind={kind}]")
    page.wait_for_timeout(6000 if kind == "food" else 3000)  # The food map loads the most.
    close = page.locator(".map-sheet .sheet-close")
    if close.is_visible():  # Close a sheet the map opens by itself.
        close.click()
    page.wait_for_timeout(800)


def capture_pages(browser) -> None:
    page = browser.new_page(viewport=DESKTOP, color_scheme="light")
    page.add_init_script("localStorage.setItem('torontrack-map-kind','transit')")
    for name, route, wait in (
        ("site-home", "#/", ".board-line"),
        ("site-reliability", "#/reliability", "main h1"),
        ("site-report", "#/reliability/report", "main h1"),
        ("site-findings", "#/findings", ".finding-chart"),
        ("site-events", "#/events", "main h1"),
        ("site-line1", "#/line/1", "h1 .badge"),
        ("site-station", "#/station/bloor-yonge", "main h1"),
        ("site-replay", "#/reliability/replay", ".replay-svg"),
        ("site-developers", "#/developers", "main h1"),
    ):
        page.goto(f"{BASE}/{route}")
        page.wait_for_selector(wait, timeout=40000)
        page.wait_for_timeout(2500)
        page.screenshot(path=OUT / f"{name}.png")
    page.goto(f"{BASE}/#/map")
    page.wait_for_selector(".map-kind-option", timeout=40000)
    page.wait_for_timeout(5000)
    page.screenshot(path=OUT / "site-map.png")
    home = page.evaluate(
        "({center: activeMap.map.getCenter().toArray(), zoom: activeMap.map.getZoom()})"
    )
    # Downtown close up: Line 1's loop at Union on its track, with any alert stretches.
    page.evaluate("activeMap.map.jumpTo({center: [-79.383, 43.6515], zoom: 14.2})")
    page.wait_for_timeout(3500)
    page.screenshot(path=OUT / "site-map-downtown.png")
    page.evaluate(f"activeMap.map.jumpTo({{center: {home['center']}, zoom: {home['zoom']}}})")
    for kind in ("food", "city", "weather"):
        open_map(page, kind)
        page.screenshot(path=OUT / f"map-{kind}.png")
    page.close()
    phone = browser.new_page(viewport=PHONE, color_scheme="light", device_scale_factor=2)
    for name, route in (("phone-status", "#/"), ("phone-station", "#/station/union")):
        phone.goto(f"{BASE}/{route}")
        phone.wait_for_selector("main h1", timeout=40000)
        phone.wait_for_timeout(2500)
        phone.screenshot(path=OUT / f"{name}.png")
    phone.close()


def capture_map_panels(browser) -> None:
    """The trip planner, guidance, station entrances and a Bike Share dock, on the map."""

    def open_on_map(size: dict, **options):
        page = browser.new_page(viewport=size, color_scheme="light", **options)
        page.add_init_script("localStorage.setItem('torontrack-map-kind','transit')")
        page.goto(f"{BASE}/#/map")
        page.wait_for_selector(".map-kind-option", timeout=40000)
        page.wait_for_timeout(5000)
        return page

    def dock(page, path: Path) -> None:
        page.evaluate(
            """() => {
                const docks = activeMap.data.bike_share.docks;
                const d = docks.find((x) => x.name.startsWith("York St / Queens"));
                activeMap.map.jumpTo({ center: [d.lon, d.lat], zoom: 14 });
                openSheet(activeMap, "dock", d.id); }"""
        )
        page.wait_for_timeout(4000)
        page.evaluate(
            """() => [...document.querySelectorAll(".map-sheet .sheet-label")]
                .find((x) => x.textContent.startsWith("Trips in"))?.scrollIntoView()"""
        )
        page.wait_for_timeout(500)
        page.screenshot(path=path)

    page = open_on_map(DESKTOP)
    dock(page, OUT / "site-bike-trips.png")
    page.goto(f"{BASE}/#/map/spadina")
    page.wait_for_timeout(5000)
    page.screenshot(path=OUT / "site-entrances.png")
    page.evaluate(
        """() => {
            activeMap.plan = newPlan();
            setPlanEnd(activeMap, "from", { coord: [-79.4094, 43.678], name: "Casa Loma" });
            setPlanEnd(activeMap, "to", { coord: [-79.384, 43.6525], name: "100 Queen St W" });
        }"""
    )
    page.wait_for_selector(".map-sheet .plan-trip", timeout=40000)
    page.evaluate(  # The first way with a ride, not the walk.
        """() => { const ways = activeMap.plan.result.itineraries;
            const i = ways.findIndex((t) => t.legs.some((l) => l.mode !== "WALK"));
            document.querySelectorAll(".map-sheet .plan-trip")[Math.max(0, i)].click(); }"""
    )
    page.wait_for_timeout(3000)
    page.screenshot(path=OUT / "site-planner.png")
    page.evaluate("startGuidance(activeMap, 'simulated')")
    page.wait_for_timeout(9000)
    page.screenshot(path=OUT / "site-guidance.png")
    page.close()
    phone = open_on_map(PHONE, device_scale_factor=2)
    dock(phone, OUT / "phone-dock.png")
    phone.close()


def capture_social(browser) -> None:
    """GitHub's social preview, 1280 by 640: the name, a line on what the site does, and
    the city map."""
    shot = "data:image/png;base64," + base64.b64encode((OUT / "map-city.png").read_bytes()).decode()
    icon = OUT.parent.parent / "src" / "transit" / "web" / "static" / "icon.svg"
    logo = "data:image/svg+xml;base64," + base64.b64encode(icon.read_bytes()).decode()
    page = browser.new_page(viewport={"width": 1280, "height": 640})
    fonts = OUT.parent.parent / "src" / "transit" / "web" / "static" / "fonts"

    def font(name: str) -> str:
        return "data:font/woff2;base64," + base64.b64encode((fonts / name).read_bytes()).decode()

    body = font("barlow-latin-400-normal.woff2")
    display = font("barlow-condensed-latin-700-normal.woff2")
    page.set_content(SOCIAL.format(logo=logo, shot=shot, body=body, display=display))
    page.wait_for_timeout(800)
    page.screenshot(path=OUT / "social-preview.png")
    page.close()


def capture_demo(browser) -> None:
    """The four maps in turn, then the findings page, as a looping GIF."""
    page = browser.new_page(viewport=DESKTOP, color_scheme="light")
    page.add_init_script("localStorage.setItem('torontrack-map-kind','transit')")
    page.goto(f"{BASE}/#/map")
    page.wait_for_selector(".map-kind-option", timeout=40000)
    page.wait_for_timeout(6000)
    frames = []

    def record(seconds: float) -> None:
        for _ in range(int(seconds * 1000 / GIF_FRAME_MS)):
            shot = Image.open(io.BytesIO(page.screenshot()))
            frames.append(shot.convert("RGB").resize(GIF_SIZE, Image.LANCZOS))
            page.wait_for_timeout(GIF_FRAME_MS // 2)

    record(3)
    for kind, seconds in (("food", 2), ("city", 2), ("weather", 4)):
        open_map(page, kind)
        record(seconds)
    page.goto(f"{BASE}/#/findings")
    page.wait_for_selector(".finding-chart", timeout=40000)
    record(2.5)
    page.close()
    save_gif(frames, "demo.gif")


def save_gif(frames: list, name: str) -> None:
    # One palette for every frame, from a sample across the whole recording.
    sample = frames[:: max(1, len(frames) // 12)]
    sheet = Image.new("RGB", (GIF_SIZE[0], GIF_SIZE[1] * len(sample)))
    for i, frame in enumerate(sample):
        sheet.paste(frame, (0, GIF_SIZE[1] * i))
    palette = sheet.quantize(colors=160, method=Image.Quantize.MEDIANCUT)
    gif = [f.quantize(palette=palette, dither=Image.Dither.NONE) for f in frames]
    gif[0].save(OUT / name, save_all=True, append_images=gif[1:],
                duration=GIF_FRAME_MS, loop=0, optimize=True)  # fmt: skip


def capture_simulator(browser, prepare=lambda page: None) -> None:
    """The simulator on both lines, My trip, and a short GIF. `prepare` may answer
    /api/subway/recent with a past day's arrivals when service is thin."""
    ready = ".sim-stage.ready .sim-label.shown"

    def open_page(route: str, size: dict, **options):
        page = browser.new_page(viewport=size, color_scheme="light", **options)
        prepare(page)
        page.goto(f"{BASE}/#/simulator{route}")
        page.wait_for_selector(".sim-stage.ready", timeout=60000)
        return page

    def choose_trip(page) -> None:
        page.wait_for_selector(".trip-steps li", timeout=40000)
        page.select_option(".trip-panel select >> nth=0", "eglinton")
        page.select_option(".trip-panel select >> nth=1", "jane")
        page.wait_for_timeout(3000)

    frames = []

    def record(page, count: int) -> None:
        for _ in range(count):
            shot = Image.open(io.BytesIO(page.screenshot()))
            frames.append(shot.convert("RGB").resize(GIF_SIZE, Image.LANCZOS))

    for route, name in (("", "simulator"), ("/2", "simulator-line-2")):
        page = open_page(route, DESKTOP)
        page.wait_for_selector(ready, timeout=60000)
        page.click(".sim-go")
        page.wait_for_selector('.sim-stage[data-phase="active"]', timeout=60000)
        if not route:
            record(page, 26)
        page.wait_for_timeout(9000)
        page.screenshot(path=OUT / f"{name}.png")
        page.close()
    page = open_page("/trip", DESKTOP)
    choose_trip(page)
    page.screenshot(path=OUT / "simulator-trip.png")
    record(page, 4)
    page.get_by_role("button", name="Play it through").click()
    record(page, 26)
    page.close()
    phone = open_page("/trip", PHONE, device_scale_factor=2)
    choose_trip(phone)
    phone.screenshot(path=OUT / "phone-trip.png")
    phone.close()
    save_gif(frames, "simulator.gif")


def main() -> None:
    with sync_playwright() as p:
        browser = p.chromium.launch()
        capture_pages(browser)
        capture_map_panels(browser)
        capture_social(browser)
        capture_demo(browser)
        capture_simulator(browser)
        browser.close()


if __name__ == "__main__":
    main()
