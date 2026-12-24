"""Tests the trip advice of #/simulator on trips through past days, against the trip
planner's own rules (docs/forecaster.md; rules fixed first in docs/plan-v1.3.md).

    python scripts/subway_trips.py choose   # after subway_forecast.py choose
    python scripts/subway_trips.py final    # after subway_forecast.py final

A trip is a rider on the platform at a random station and time. The trains that ran decide
when they would have arrived. `final` writes the file of learned times the page reads.
"""

import argparse
import json

import numpy as np
import subway_forecast as forecast

TRIP = forecast.STATIC / "js" / "subway-trip.mjs"
LEARNED = forecast.STATIC / "data" / "subway-forecast.json"
TRIPS = 6  # At each moment.
MORE = 60  # And these to test only whether another way was quicker, which is rare.
SAFE = 92  # Percentile of the arrival misses that the time to leave allows for.

WORK = """(day, kind, data, mode) => {
  const out = [], stations = learned.stations, names = Object.values(stations).flat();
  let seed = [...day].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const holes = Object.values(data).flatMap((d) => d.gap), moments = { true: [], false: [] };
  const arrivalsAt = (T) => Object.fromEntries(Object.entries(data).map(([k, d]) => [k, d.a.filter((a) => a[2] <= T && a[2] > T - 7200)]));
  for (let i = 0; i < 300 && Math.min(moments.true.length, moments.false.length) < 12; i += 1) {
    const T = Math.floor((6.5 + random() * 15.5) * 3600);
    if (holes.some(([a, b]) => b > T - 3600 && a < T + 7200)) continue;
    const arrivals = arrivalsAt(T), trips = Trip.createTrips({ stations, arrivals, now: T, kind, learned });
    const slow = Object.values(trips.ahead).some((x) => x.delay);
    if (moments[slow].length < 12) moments[slow].push([T, trips]);
  }
  // What a rider leaving then would have met: the first train that came, and where it went.
  const real = (trips, way, leave) => {
    let t = leave, waited = 0, first = 0;
    for (const [i, x] of way.legs.entries()) {
      if (i) t += Trip.TRANSFERS[x.from];
      const all = data[x.key].a, on = all.find((a) => a[1] === x.a && a[2] + 15 >= t);
      if (!on || on[2] - t > 5400) return null;
      const board = Math.max(t, on[2]), least = trips.rideTime(x, board);
      waited += board - t;
      if (!i) first = board - t;
      const off = all.find((a) => a[0] === on[0] && a[1] === x.b && a[2] > board && a[2] < board + least * 3 + 1800)
        ?? all.find((a) => a[1] === x.b && a[2] >= board + least * 0.9);
      if (!off || off[2] - board > least * 3 + 3600) return null;
      t = off[2];
    }
    return { arrive: t, waited, first };
  };
  for (const slow of [true, false]) for (const [T, trips] of moments[slow]) for (let k = 0; k < tripsEach + tripsMore; k += 1) {
    let from, to;
    do { from = names[Math.floor(random() * names.length)]; to = names[Math.floor(random() * names.length)]; } while (from === to);
    const spare = 5 + random() * 20, phase = random(), advice = trips.advise(from, to);
    if (!advice) continue;
    if (k >= tripsEach) {
      const { best, gain } = advice;
      if (gain < 120) continue;
      const a = real(trips, advice.usual.way, T), b = real(trips, best.way, T);
      if (a && b) out.push({ day, T, change: [gain, a.arrive - b.arrive] });
      continue;
    }
    const lead = Math.floor(random() * 1500), then = trips.advise(from, to, T + lead), met = then && real(trips, then.trip.way, T + lead);
    const r = { day, T, slow, later: met && [met.arrive - then.trip.arrive, ...then.trip.facts], from, to, legs: advice.trip.way.legs.length, others: [] };
    const now = real(trips, advice.trip.way, T);
    if (!now) continue;
    r.now = { predicted: advice.trip.arrive - T, actual: now.arrive - T, early: advice.trip.early - T, late: advice.trip.late - T, wait: advice.trip.wait, waited: now.first, waitRange: advice.trip.waitRange, slow: advice.trip.slow, usual: advice.usual.way.usual };
    const usualReal = real(trips, advice.usual.way, T);
    if (!usualReal) continue;
    for (const o of advice.all.slice(1)) {
      const met = real(trips, o.way, T);
      if (met) r.others.push([advice.usual.arrive - o.arrive, usualReal.arrive - met.arrive]);
    }
    // Arriving by a set time, asked now. The planner: the last timetabled trip that arrives by
    // then, less half of the sum and half of the root sum of squares of each ride's wait.
    const usualWay = advice.usual.way, deadline = T + usualWay.usual + spare * 60 + 300;
    const headway = trips.usual[usualWay.legs[0].key].headway(T);
    const waits = usualWay.legs.map((x) => learned.waits90[kind === "weekday" ? "weekday" : "weekend"][x.key][band(T)]);
    const total = waits.reduce((a, b) => a + b, 0), root = Math.sqrt(waits.reduce((a, b) => a + b * b, 0));
    const buffer = Math.ceil((total + root) / 2 / 60) * 60;
    const plannerLeave = Math.max(T, deadline - phase * headway - (usualWay.usual - headway / 2) - buffer);
    const mine = trips.leaveBy(from, to, deadline);
    const score = (way, leave) => { const x = real(trips, way, leave); return x && { leave: leave - T, late: x.arrive - deadline, waited: x.waited }; };
    r.planner = score(usualWay, plannerLeave);
    r.mine = mine ? score(mine.trip.way, mine.leave) : score(advice.trip.way, T);
    r.warned = !mine;
    if (r.planner && r.mine) out.push(r);
  }
  return out;
}"""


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
        + "; const band = (t) => { const h = t / 3600; return h >= 6 && h < 10 ? 0 : h >= 10 && h < 15 ? 1"
        " : h >= 15 && h < 19 ? 2 : 3; };\n"
        + body
        + "\nconst Trip = { createTrips, TRANSFERS };\nreturn "
        + WORK
        + "; })()"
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
        diff = lambda r: (
            (  # noqa: E731
                max(-r["mine"]["late"], 0)
                + r["mine"]["waited"]
                - max(-r["planner"]["late"], 0)
                - r["planner"]["waited"]
            )
            / 60
        )
        on = lambda r: 100 * (float(r["mine"]["late"] <= 0) - float(r["planner"]["late"] <= 0))  # noqa: E731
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
    print({k: learned[k] for k in ("range", "safe", "wait", "worthIt")})


if __name__ == "__main__":
    main()
