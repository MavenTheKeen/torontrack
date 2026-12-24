"""Replays past Line 1 delays in the simulator and measures how far it is from what happened.

    python scripts/simulator_replays.py tune   # delays outside the draw, for finding faults
    python scripts/simulator_replays.py draw   # the three drawn delays: the published result

The rules below were committed before any delay was looked at (docs/simulator.md):

1. A candidate is a Line 1 entry in the TTC's delay log of at least MIN_DELAY minutes, from
   FIRST_DAY to LAST_DAY, at one station matched exactly or by a known former name, with a
   direction, between 7 a.m. and 10 p.m. Union and the two ends are left out: the log's
   compass direction does not settle the train's direction at Union, and the ends turn
   trains back.
2. No other Line 1 entry of that length falls between an hour before it and 90 minutes
   after it.
3. The trains were measured throughout: every ten minutes of that time has arrivals in both
   directions.
4. An earlier day with the same kind of service and no Line 1 entry of that length, at most
   four weeks before, gives the usual times. The day of the delay itself is never used.
5. DRAWN candidates are drawn with a fixed seed. The others may be used to find faults.

The model is given the arrivals measured up to the delay and the log's station, direction
and length, and nothing from later. It runs once with the delay and once without. Two simple
guesses are scored beside it: that nothing happens, and that every train yet to pass the
station is late by the logged minutes.
"""

import argparse
import json
import random
import statistics
import sys
import time
import urllib.request
from bisect import bisect_right
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

from transit.http import FeedClient
from transit.ttc.delays import parse_delays, resource_urls
from transit.ttc.realtime import TORONTO
from transit.ttc.sources import STATIC_HOST

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "src" / "transit" / "web" / "static"
SITE = "https://torontrack.skynetlab.duckdns.org"
CACHE = ROOT / ".local" / "simulator-replays"
CHARTS = ROOT / "docs" / "screenshots"

FIRST_DAY, LAST_DAY = date(2026, 10, 10), date(2026, 12, 23)
MIN_DELAY = 10
BEFORE, AFTER = timedelta(minutes=60), timedelta(minutes=90)
CALIBRATION_WINDOWS = (5, 8, 11, 14, 17, 20, 23)
HOLIDAYS = {"01-01", "07-01", "12-25", "12-26"}
SEED, DRAWN, TUNING = "torontrack line 1 replays", 3, 8
SAME_TRAIN_S = 45  # Arrivals closer than this are one train under two numbers.
LONG_GAP = 1.8  # Times the usual, as the page counts a gap as long.


def get(path: str) -> dict:
    """An API response, kept on disk: past days do not change."""
    CACHE.mkdir(parents=True, exist_ok=True)
    kept = CACHE / (path.strip("/").replace("/", "_").replace("?", "_").replace("&", "_") + ".json")
    if not kept.exists():
        time.sleep(0.55)  # Under the API's 120 requests a minute.
        with urllib.request.urlopen(SITE + path, timeout=60) as response:
            kept.write_bytes(response.read())
    return json.loads(kept.read_text(encoding="utf-8"))


def delay_log(keys: set[str]) -> list[dict]:
    kept = CACHE / "delays.csv"
    if not kept.exists():
        CACHE.mkdir(parents=True, exist_ok=True)
        client = FeedClient()
        kept.write_bytes(client.fetch_bytes(resource_urls(client)["delays"], host=STATIC_HOST))
    rows = [r for r in parse_delays(kept.read_bytes(), keys) if r["route_id"] == "1"]
    return sorted(rows, key=lambda r: (r["delay_at"], r["source_id"]))


def service_day(at: datetime) -> date:
    return (at.astimezone(TORONTO) - timedelta(hours=4)).date()


def day_kind(day: date) -> str:
    if day.strftime("%m-%d") in HOLIDAYS or day.weekday() == 6:
        return "sunday"
    return "saturday" if day.weekday() == 5 else "weekday"


def replay(day: date, direction: int, start: int) -> dict:
    return get(f"/api/replay?line=1&day={day}&direction={direction}&start={start}")


def arrivals_around(at: datetime) -> list[dict]:
    """Measured arrivals of both directions from BEFORE to AFTER a moment: one entry a
    train and station, {d, train, station, t}."""
    day = service_day(at)
    midnight = datetime(day.year, day.month, day.day, tzinfo=TORONTO)
    hour = int((at - midnight).total_seconds() // 3600)
    first, last = (at - BEFORE).timestamp(), (at + AFTER).timestamp()
    found = {}
    for start in (hour - 1, hour + 2):
        for d in (0, 1):
            for train in replay(day, d, min(25, max(4, start)))["trains"]:
                for station, t in train["arrivals"]:
                    if first <= t <= last:
                        found[(d, train["id"], station, t)] = None
    keep, latest = [], {}
    for d, train, station, t in sorted(found, key=lambda e: e[3]):
        if t - latest.get((d, station), 0) >= SAME_TRAIN_S:
            keep.append({"d": d, "train": train, "station": station, "t": t})
            latest[(d, station)] = t
    return keep


def measured_throughout(at: datetime) -> bool:
    bins = {0: set(), 1: set()}
    start = (at - BEFORE).timestamp()
    for e in arrivals_around(at):
        bins[e["d"]].add(int((e["t"] - start) // 600))
    return all(len(b & set(range(15))) == 15 for b in bins.values())


def direction_of(station: int, union: int, bound: str) -> int:
    """Direction 0 runs from Finch down to Union and up to Vaughan."""
    return int((bound == "Northbound") == (station < union))


def usual_day(day: date, bad_days: set[date]) -> date | None:
    for back in range(1, 29):
        other = day - timedelta(days=back)
        if other >= FIRST_DAY and other not in bad_days and day_kind(other) == day_kind(day):
            if other.strftime("%m-%d") not in HOLIDAYS:
                return other
    return None


def candidates(keys: list[str]) -> list[dict]:
    big = [r for r in delay_log(set(keys)) if r["min_delay"] >= MIN_DELAY]
    bad_days = {service_day(r["delay_at"]) for r in big}
    union = keys.index("union")
    found = []
    for r in big:
        at, day = r["delay_at"], service_day(r["delay_at"])
        if not FIRST_DAY <= day <= LAST_DAY or not 7 <= at.hour < 22:
            continue
        if r["station_match"] not in ("exact", "alias") or r["station_key"] not in keys:
            continue
        station = keys.index(r["station_key"])
        if r["bound"] not in ("Northbound", "Southbound") or station in (0, union, len(keys) - 1):
            continue
        near = [x for x in big if at - BEFORE <= x["delay_at"] <= at + AFTER]
        usual = usual_day(day, bad_days)
        if len(near) > 1 or usual is None or not measured_throughout(at):
            continue
        found.append(
            {
                "id": r["source_id"], "at": at, "minutes": r["min_delay"], "code": r["code"],
                "station": station, "d": direction_of(station, union, r["bound"]),
                "usual_day": usual,
            }
        )  # fmt: skip
    return found


RUN = """async ({ replays, measures, keys, seen, at, clock, station, d, minutes, seconds }) => {
    const E = await import("/static/js/simulator-engine.mjs");
    const stations = keys.map((key) => ({ key, name: key }));
    const line = E.makeLine({ stations, measures, calibration: E.calibrate(replays, measures) });
    // Each train from its last arrival before the delay, moved on at the usual pace.
    const latest = new Map();
    for (const e of seen) latest.set(`${e.d}:${e.train}`, e);
    const ids = new Map([...latest.keys()].map((key, i) => [key, -1 - i]));
    const trains = [], ready = [0, 0];
    for (const [key, e] of latest) {
        const k = line.stopOf(e.d, e.station), since = at - e.t;
        if (since > 900) continue;
        if (k === line.n - 1) { ready[1 - e.d] += since < 600 ? 1 : 0; continue; }
        const run = line.calibration.run[e.d][k], stand = Math.max(0, run - line.moving[e.d][k]);
        const share = Math.min(0.97, (since - stand) / line.moving[e.d][k]);
        const from = line.stops[e.d][k];
        trains.push({ id: ids.get(key), d: e.d, at: share <= 0 ? k : null, leaves: stand - since,
            pos: share <= 0 ? from : from + share * (line.stops[e.d][k + 1] - from) });
    }
    const log = seen.map((e) => ({ t: clock + e.t - at, d: e.d, id: ids.get(`${e.d}:${e.train}`),
        k: line.stopOf(e.d, e.station) }));
    const start = E.createSimFrom(line, { t: clock, trains, ready, log });
    const names = new Map([...ids].map(([key, id]) => [id, key.slice(2)]));
    const follow = (sim) => {
        const out = [], stood = new Map();
        sim.trains.forEach((ts, way) => ts.forEach((x) => stood.set(`${way}:${x.id}`, x.at)));
        for (let i = 0; i < seconds; i++) {
            E.step(line, sim);
            for (const way of [0, 1]) for (const x of sim.trains[way]) {
                const key = `${way}:${x.id}`;
                if (x.at !== null && x.at !== undefined && stood.get(key) !== x.at) {
                    out.push({ d: way, train: names.get(x.id) ?? `new ${x.id}`,
                        station: line.stationOf(way, x.at), t: at + sim.t - clock });
                }
                stood.set(key, x.at);
            }
        }
        return out;
    };
    const plain = follow(E.cloneSim(start));
    E.addIncident(line, start, { kind: "medical", station, direction: d, minutes });
    return { delayed: follow(start), plain, headway: line.headwayAt(clock),
        // The usual gap in each ten minutes after the delay: it widens through an evening.
        usual: Array.from({ length: 13 }, (_, i) => line.headwayAt(clock + i * 600)),
        placed: trains.filter((x) => x.d === d).length };
}"""


def gaps_after(events, at: float, d: int, stations) -> list[tuple[float, float, int]]:
    """(seconds, end, station) for each gap between trains that ends in the 90 minutes
    after the delay, at the given stations. The last arrival before it starts the first."""
    found = []
    for station in stations:
        times = sorted(e["t"] for e in events if e["d"] == d and e["station"] == station)
        first = bisect_right(times, at) - 1
        for a, b in zip(times[max(0, first) :], times[max(0, first) + 1 :], strict=False):
            if at < b <= at + AFTER.total_seconds() and b - a >= SAME_TRAIN_S:
                found.append((b - a, b, station))
    return found


def score(events, actual, at: float, d: int, stations, usual: list[float]) -> dict:
    """Misses against the measured trains, in minutes."""
    end = at + AFTER.total_seconds()
    guess = {}
    for e in events:
        if e["d"] == d and e["t"] > at:
            guess.setdefault((e["train"], e["station"]), e["t"])
    real = [e for e in actual if e["d"] == d and at < e["t"] <= end]
    misses = [
        abs(guess[(e["train"], e["station"])] - e["t"]) / 60
        for e in real
        if (e["train"], e["station"]) in guess
    ]
    before = [e for e in actual if e["t"] <= at]
    gaps = gaps_after(before + [e for e in events if e["t"] > at], at, d, stations)
    late = [g[1] for g in gaps if g[0] > LONG_GAP * usual[int((g[1] - at) // 600)]]
    return {
        "arrivals": len(misses),
        "median_miss": statistics.median(misses) if misses else None,
        "mean_miss": statistics.fmean(misses) if misses else None,
        "longest_gap": max(g[0] for g in gaps) / 60 if gaps else None,
        "even_after": (max(late) - at) / 60 if late else 0.0,
    }


def run(page, delay: dict, track: dict) -> dict:
    keys, at = track["stations"], delay["at"].timestamp()
    actual = arrivals_around(delay["at"])
    day = service_day(delay["at"])
    midnight = datetime(day.year, day.month, day.day, tzinfo=TORONTO)
    d, n = delay["d"], len(keys)
    result = page.evaluate(
        RUN,
        {
            "replays": [
                replay(delay["usual_day"], way, h) for way in (0, 1) for h in CALIBRATION_WINDOWS
            ],
            "measures": track["station_measures"], "keys": keys, "at": at,
            "seen": [e for e in actual if e["t"] <= at],
            "clock": (delay["at"] - midnight).total_seconds(),
            "station": delay["station"], "d": d, "minutes": delay["minutes"],
            "seconds": int(AFTER.total_seconds()) + 1800,
        },
    )  # fmt: skip
    # Stops from the delay to the last but one: the ends hold trains between trips.
    stations = range(1, delay["station"] + 1) if d else range(delay["station"], n - 1)
    # The guess that every train yet to pass the station is late by the logged minutes.
    passed = {
        e["train"]
        for e in actual
        if e["d"] == d
        and e["t"] <= at
        and (e["station"] < delay["station"] if d else e["station"] > delay["station"])
    }
    shift = delay["minutes"] * 60
    moved = [
        e if e["d"] != d or e["train"] in passed else {**e, "t": e["t"] + shift}
        for e in result["plain"]
    ]
    usual = result["usual"]
    guesses = {"model": result["delayed"], "nothing": result["plain"], "all_late": moved}
    return {
        **{k: v.isoformat() if isinstance(v, date) else v for k, v in delay.items()},
        "usual_headway": result["headway"] / 60,
        "trains_placed": result["placed"],
        "measured_arrivals": sum(
            e["d"] == d and at < e["t"] <= at + AFTER.total_seconds() for e in actual
        ),
        "actual": score(actual, actual, at, d, stations, usual),
        **{name: score(ev, actual, at, d, stations, usual) for name, ev in guesses.items()},
        "_events": {"actual": actual, "model": result["delayed"]},
    }


def chart(result: dict, names: list[str], path: Path) -> None:
    """Measured and simulated trains side by side, time against station."""
    at = datetime.fromisoformat(result["at"])
    t0, d, n = at.timestamp(), result["d"], len(names)
    wide, high, left, top = 430, 420, 150, 46
    start, span = t0 - 1200, 1200 + AFTER.total_seconds()
    y = lambda s: top + s / (n - 1) * high  # noqa: E731
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {left + 2 * wide + 60} '
        f'{top + high + 44}" font-family="Barlow, Arial, sans-serif" font-size="13">',
        '<rect width="100%" height="100%" fill="#0f1730"/>',
    ]
    for panel, (key, title) in enumerate((("actual", "Measured"), ("model", "Simulated"))):
        x0 = left + panel * (wide + 30)
        x = lambda t, x0=x0: x0 + (t - start) / span * wide  # noqa: E731
        out.append(f'<text x="{x0}" y="26" fill="#eef1f8" font-size="17">{title}</text>')
        for i in range(0, n):
            if i in (0, n - 1, result["station"]) or i % 6 == 0:
                out.append(f'<path d="M{x0} {y(i):.1f}h{wide}" stroke="#2c375f"/>')
                beside = i != result["station"] and abs(i - result["station"]) < 2
                if panel == 0 and not beside and i != n - 2:
                    colour = "#ff9dbb" if i == result["station"] else "#a9b4d2"
                    out.append(
                        f'<text x="{left - 8}" y="{y(i) + 4:.1f}" text-anchor="end" '
                        f'fill="{colour}">{names[i]}</text>'
                    )
        out.append(
            f'<rect x="{x(t0):.1f}" y="{y(result["station"]) - 5:.1f}" height="10" fill="#ff2f74" '
            f'opacity="0.55" width="{result["minutes"] * 60 / span * wide:.1f}"/>'
        )
        before = [e for e in result["_events"]["actual"] if e["t"] <= t0]
        events = before + [e for e in result["_events"][key] if e["t"] > t0]
        # A train back at the start of the line is on a new trip: a new line on the chart.
        trips: list[list] = []
        latest: dict[str, tuple] = {}
        for e in sorted(events, key=lambda e: e["t"]):
            if e["d"] != d or not start <= e["t"] <= start + span:
                continue
            trip, station = latest.get(e["train"], (None, None))
            if trip is None or (e["station"] - station) * (-1 if d else 1) < 0:
                trip = []
                trips.append(trip)
            trip.append((x(e["t"]), y(e["station"])))
            latest[e["train"]] = (trip, e["station"])
        for points in trips:
            line = " ".join(f"{a:.1f},{b:.1f}" for a, b in points)
            out.append(
                f'<polyline points="{line}" fill="none" stroke="#d5c82b" stroke-width="1.5"/>'
            )
        for minutes in (0, 30, 60, 90):
            label = (at + timedelta(minutes=minutes)).strftime("%I:%M %p").lstrip("0")
            anchor = "end" if minutes == 90 else "middle"
            out.append(
                f'<text x="{x(t0 + minutes * 60):.1f}" y="{top + high + 26}" fill="#a9b4d2" '
                f'text-anchor="{anchor}">{label}</text>'
            )
    path.write_text("\n".join([*out, "</svg>", ""]), encoding="utf-8")


def show(result: dict, names: list[str]) -> None:
    print(
        f"\n{result['at']} {names[result['station']]} direction {result['d']}, "
        f"{result['minutes']} min, code {result['code']}, usual times {result['usual_day']}, "
        f"{result['trains_placed']} trains placed, {result['measured_arrivals']} arrivals after"
    )
    for key in ("actual", "model", "nothing", "all_late"):
        s = result[key]
        text = {k: round(v, 1) if isinstance(v, float) else v for k, v in s.items()}
        print(f"  {key:9}{text}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("what", choices=("count", "tune", "draw"))
    what = parser.parse_args().what
    network = get("/api/map")
    track = next(line for line in network["lines"] if line["id"] == "1")
    title = {s["key"]: s["name"] for s in network["stations"]}
    names = [title[k].replace(" Metropolitan Centre", "") for k in track["stations"]]
    found = candidates(track["stations"])
    order = random.Random(SEED).sample(range(len(found)), len(found))
    drawn, others = order[:DRAWN], order[DRAWN : DRAWN + TUNING]
    print(f"{len(found)} candidates; {len(drawn)} drawn")
    if what == "count":
        return
    chosen = [found[i] for i in sorted(drawn if what == "draw" else others)]
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()

        def answer(route):
            file = STATIC / urlparse(route.request.url).path.removeprefix("/static/")
            kind = "image/svg+xml" if file.suffix == ".svg" else "text/javascript"
            route.fulfill(body=file.read_bytes(), content_type=kind)

        page.route("http://sim.test/**", answer)
        page.goto("http://sim.test/static/icon.svg")
        results = [run(page, delay, track) for delay in chosen]
        browser.close()
    for number, result in enumerate(results, 1):
        show(result, names)
        if what == "draw":
            chart(result, names, CHARTS / f"simulator-replay-{number}.svg")
    for result in results:
        result.pop("_events")
    (CACHE / f"{what}.json").write_text(json.dumps(results, indent=1), encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
