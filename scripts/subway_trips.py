"""Tests the trip advice of #/simulator on trips through past days, against the trip
planner's own rules (docs/forecaster.md; rules fixed first in docs/plan-v1.3.md).

    python scripts/subway_trips.py choose   # after subway_forecast.py choose
    python scripts/subway_trips.py final    # after subway_forecast.py final

A trip is a rider on the platform at a random station and time. The trains that ran decide
when they would have arrived. `final` writes the file of learned times the page reads.
"""

import argparse
import json
from pathlib import Path

import numpy as np
import subway_forecast as forecast

TRIP = forecast.STATIC / "js" / "subway-trip.mjs"
LEARNED = forecast.STATIC / "js" / "subway-learned.json"
# Only what passed: the time to leave and the choice of another way did not.
SHOWN = ("stations", "times", "fix", "gap", "range", "wait")
TRIPS = 6  # At each moment.
MORE = 60  # And these to test only whether another way was quicker, which is rare.
SAFE = 92  # Percentile of the arrival misses that the time to leave allows for.

WORK = Path(__file__).with_name("subway_trips_test.js").read_text(encoding="utf8")


def waits(days) -> dict:
    """The planner's 90th percentile wait: each day's, averaged over the last 28 days."""
    found = {}
    for day in days[-28:]:
        k = "weekday" if forecast.kind(day) == "weekday" else "weekend"
        for key, data in forecast.load(day).items():
            last, gaps = {}, {}
            for _, s, t in data["a"]:
                gap = t - last.get(s, t)
                if 60 <= gap < 3600:
                    h = forecast.hour(t)
                    part = 0 if 6 <= h <= 9 else 1 if 10 <= h <= 14 else 2 if 15 <= h <= 18 else 3
                    gaps.setdefault(part, []).append(gap)
                last[s] = t
            for part, v in gaps.items():
                # Riders arrive evenly, so a gap is met in proportion to its length.
                v = np.sort(v)
                grid = np.arange(0, 3600, 5)
                beyond = np.array([np.maximum(v - w, 0).sum() for w in grid]) / v.sum()
                wait90 = grid[int(np.argmax(beyond <= 0.1))]
                found.setdefault((k, key, part), []).append(wait90)
    return {
        k: {
            key: [round(float(np.mean(found[(k, key, p)]))) for p in range(4)]
            for key in forecast.KEYS
        }
        for k in ("weekday", "weekend")
    }


def work(learned: dict) -> str:
    """The test with the trip module loaded beside the forecast."""
    source = TRIP.read_text(encoding="utf8")
    start = source.index("import {")
    end = source.index("\n", source.index('from "./subway-forecast.mjs"'))
    body = (source[:start] + source[end:]).replace("export ", "")
    return (
        "(() => { const { dayKind, forecast, served, usualTimes } = M; const tripsEach = "
        + str(TRIPS)
        + f"; const tripsMore = {MORE}"
        + "; const band = (t) => { const h = t / 3600;"
        " return h >= 6 && h < 10 ? 0 : h >= 10 && h < 15 ? 1 : h >= 15 && h < 19 ? 2 : 3; };\n"
        + body
        + "\nconst Trip = { createTrips, TRANSFERS };\nconst work =\n"
        + WORK
        + ";\nreturn work; })()"
    )


def percentile_fit(x: np.ndarray, y: np.ndarray, share: float) -> np.ndarray:
    """Coefficients of the level that `share` of the misses stay under."""
    b = np.zeros(x.shape[1])
    for _ in range(200):
        left = y - x @ b
        v = np.where(left > 0, share, 1 - share) / np.maximum(np.abs(left), 5)
        a = x * v[:, None]
        b = np.linalg.solve(a.T @ x + 1e-3 * np.eye(x.shape[1]), a.T @ y)
    return b


def learn_ranges(learned: dict, rows: list) -> None:
    """The 80% ranges, and how much quicker another way must look before it is suggested."""
    changes = np.array([r["change"] for r in rows if "change" in r])
    rows = [r for r in rows if "change" not in r]
    learned["range"], learned["wait"] = {}, {}
    table = np.array([r["later"] for r in rows if r["later"]], float)
    safe = percentile_fit(table[:, 1:], table[:, 0], SAFE / 100)
    learned["safe"] = [round(float(c), 3) for c in safe]
    for name in ("normal", "delay"):
        mine = [r["now"] for r in rows if r["now"]["slow"] == (name == "delay")]
        miss = np.array([r["actual"] - r["predicted"] for r in mine])
        size = np.array([min(3, r["predicted"] // 900) for r in mine])
        learned["range"][name] = [
            [round(float(q)) for q in np.percentile(miss[size == i], [10, 90])] for i in range(4)
        ]
        miss = np.array([r["waited"] - r["wait"] for r in mine])
        size = np.array([0 if r["wait"] < 120 else 1 if r["wait"] < 300 else 2 for r in mine])
        learned["wait"][name] = [
            [round(float(q)) for q in np.percentile(miss[size == i], [10, 90])] for i in range(3)
        ]
    for least in range(120, 901, 60):
        saved = changes[changes[:, 0] >= least][:, 1]
        print(least, len(saved), np.sum(saved > 60), np.sum(saved < -60), np.median(saved) / 60)
        if np.mean(saved > 60) >= 0.6 and np.sum(saved > 60) >= 3 * np.sum(saved < -60):
            break
    learned["worthIt"] = least


def report(rows: list, worth_it: float) -> dict:
    changes = [r["change"] for r in rows if "change" in r and r["change"][0] >= worth_it]
    rows = [r for r in rows if "change" not in r]
    out = {"trips": len(rows), "days": len({r["day"] for r in rows})}
    for name, pick in (("all", None), ("during_delays", True), ("ordinary", False)):
        mine = [r for r in rows if pick is None or r["slow"] == pick]

        def stats(who, mine=mine):
            late = np.array([r[who]["late"] for r in mine])
            waited = np.array([r[who]["waited"] for r in mine])
            return {
                "on_time_percent": round(float(np.mean(late <= 0) * 100), 1),
                "extra_minutes": round(float(np.mean(np.maximum(-late, 0) + waited) / 60), 2),
                "minutes_late_when_late": round(float(np.mean(late[late > 0]) / 60), 1),
            }

        low = [r["now"]["early"] <= r["now"]["actual"] <= r["now"]["late"] for r in mine]
        wait = [
            r["now"]["waitRange"][0] - 1 <= r["now"]["waited"] <= r["now"]["waitRange"][1] + 1
            for r in mine
        ]
        miss = np.array([abs(r["now"]["actual"] - r["now"]["predicted"]) for r in mine])
        plain = np.array([abs(r["now"]["actual"] - r["now"]["usual"]) for r in mine])

        def extra(r, who):
            return max(-r[who]["late"], 0) + r[who]["waited"]

        def diff(r):
            return (extra(r, "mine") - extra(r, "planner")) / 60

        def on(r):
            return 100 * (float(r["mine"]["late"] <= 0) - float(r["planner"]["late"] <= 0))

        warned = [r for r in mine if r["warned"]]
        out[name] = {
            "trips": len(mine),
            "forecast": stats("mine"),
            "planner": stats("planner"),
            "on_time_difference_95": [round(v, 1) for v in forecast.interval(mine, on)],
            "extra_minutes_difference_95": [round(v, 2) for v in forecast.interval(mine, diff)],
            "arrival_range_holds_percent": round(100 * float(np.mean(low)), 1),
            "wait_range_holds_percent": round(100 * float(np.mean(wait)), 1),
            "arrival_miss_minutes": round(float(miss.mean() / 60), 2),
            "usual_time_miss_minutes": round(float(plain.mean() / 60), 2),
            "too_late_warnings": len(warned),
            "too_late_warnings_false": sum(r["planner"]["late"] <= 0 for r in warned),
        }
    saved = np.array([c[1] for c in changes]) if changes else np.zeros(1)
    out["other_way"] = {
        "suggested": len(changes),
        "faster": int(np.sum(saved > 60)),
        "about_the_same": int(np.sum(np.abs(saved) <= 60)),
        "slower": int(np.sum(saved < -60)),
        "median_minutes_saved": round(float(np.median(saved) / 60), 1),
        "false_alarm_percent": round(100 * float(np.mean(saved <= 60)), 1),
    }
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["choose", "final"])
    command = parser.parse_args().command
    last = forecast.LEARN[1] if command == "choose" else forecast.CHOOSE[1]
    days = forecast.between((forecast.LEARN[0], last))
    learned = json.loads((forecast.CACHE / f"{command}-learned.json").read_text())
    learned["stations"] = {
        line: json.loads((forecast.CACHE / f"stations-{line}.json").read_text()) for line in "12"
    }
    learned["waits90"] = waits(days)
    learn_ranges(learned, forecast.run(days, learned, "learn", work(learned)))
    test = forecast.CHOOSE if command == "choose" else forecast.HIDDEN
    rows = forecast.run(forecast.between(test), learned, "test", work(learned))
    result = report(rows, learned["worthIt"])
    (forecast.CACHE / f"{command}-trips.json").write_text(json.dumps(result, indent=1))
    (forecast.CACHE / f"{command}-trip-rows.json").write_text(json.dumps(rows))
    (forecast.CACHE / f"{command}-learned-trips.json").write_text(
        json.dumps(learned, separators=(",", ":"))
    )
    print(json.dumps(result, indent=1))
    if command == "final":
        page = {
            "learned_from": [str(d) for d in (forecast.LEARN[0], forecast.CHOOSE[1])],
            "tested_on": [str(d) for d in forecast.HIDDEN],
            **{k: learned[k] for k in SHOWN},
        }
        LEARNED.write_text(json.dumps(page, separators=(",", ":")) + "\n", newline="\n")
    print({k: learned[k] for k in ("range", "safe", "wait", "worthIt")})


if __name__ == "__main__":
    main()
