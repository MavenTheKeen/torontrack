"""Measure how smoothly the simulator's Live mode draws trains, from recorded data.

    python scripts/live_motion.py record https://torontrack.skynetlab.duckdns.org --minutes 6
    python scripts/live_motion.py measure

`record` saves the changing responses of /api/lines/1 and /2 with the line's stops, reduced
to the fields Live reads. `measure` plays them through the page's own modules and prints
the numbers before and after steady motion, with and without reduced motion.
"""

import argparse
import gzip
import json
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
RECORD = ROOT / "tests" / "fixtures" / "live_lines.json.gz"
HARNESS = Path(__file__).with_name("live_motion.js")
KEPT = (
    "train_id",
    "direction_id",
    "from_index",
    "next_index",
    "position",
    "arrives_at",
    "segment_seconds",
    "in_service",
    "scheduled",
)


def reduced(body: dict) -> dict:
    return {
        "generated_at": body["generated_at"],
        "predictions_as_of": {"as_of": body["predictions_as_of"]["as_of"]},
        "status": {"status": body["status"]["status"]},
        "trains": [{k: t[k] for k in KEPT} for t in body["trains"]],
    }


def stops_of(meta: dict) -> list[list[float]]:
    """Metres from each end, as makeLine works them out."""
    measures = meta["station_measures"]
    first, last = measures[0], measures[-1]
    return [
        [round(m - first, 1) for m in measures],
        [round(last - m, 1) for m in reversed(measures)],
    ]


def save(bodies: dict[str, list[dict]], lines: dict[str, dict], path: Path = RECORD) -> None:
    record = {
        line: {"stops": stops_of(lines[line]), "snapshots": [reduced(b) for b in seen]}
        for line, seen in bodies.items()
    }
    data = json.dumps(record, separators=(",", ":")).encode()
    path.write_bytes(gzip.compress(data, mtime=0))


def record(site: str, minutes: float) -> None:
    bodies = {"1": [], "2": []}
    with httpx.Client(base_url=site, timeout=20) as client:
        lines = {m["id"]: m for m in client.get("/api/map").raise_for_status().json()["lines"]}
        end = time.monotonic() + minutes * 60
        while time.monotonic() < end:
            for line, seen in bodies.items():
                body = client.get(f"/api/lines/{line}").raise_for_status().json()
                if not seen or body["generated_at"] != seen[-1]["generated_at"]:
                    seen.append(body)
            time.sleep(5)
    save(bodies, lines)


def load() -> dict:
    return json.loads(gzip.decompress(RECORD.read_bytes()))


def measure() -> None:
    from playwright.sync_api import sync_playwright

    static = ROOT / "src" / "transit" / "web" / "static"
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()

        def answer(route):
            path = route.request.url.removeprefix("http://torontrack.test/static/")
            if path.startswith("http"):
                return route.fulfill(body="<title>-</title>", content_type="text/html")
            return route.fulfill(body=(static / path).read_bytes(), content_type="text/javascript")

        page.route("**/*", answer)
        page.goto("http://torontrack.test/")
        for line, data in load().items():
            for still in (False, True):
                for method in ("before", "after"):
                    got = page.evaluate(
                        HARNESS.read_text(), {"record": data, "method": method, "still": still}
                    )
                    print(line, "reduced" if still else "normal", method, json.dumps(got))
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    recording = commands.add_parser("record")
    recording.add_argument("site")
    recording.add_argument("--minutes", type=float, default=6)
    commands.add_parser("measure")
    args = parser.parse_args()
    if args.command == "record":
        record(args.site.rstrip("/"), args.minutes)
    else:
        measure()
