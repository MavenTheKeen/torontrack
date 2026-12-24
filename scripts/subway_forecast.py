"""Learns the subway arrival forecast from past days and tests it on days it has not seen
(docs/forecaster.md; rules fixed first in docs/plan-v1.3.md).

    python scripts/subway_forecast.py fetch    # published arrivals, once, from /data
    python scripts/subway_forecast.py choose   # learn on the early days, test on the next
    python scripts/subway_forecast.py final    # learn on both, test on the hidden days

The forecast itself is static/js/subway-forecast.mjs, run here in headless Chromium, so the
code tested is the code visitors run. `final` writes the learned times the page uses.
"""

import argparse
import json
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from datetime import date, timedelta
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "src" / "transit" / "web" / "static"
MODULE = STATIC / "js" / "subway-forecast.mjs"
CACHE = ROOT / ".local" / "lab"
SITE = "https://torontrack.skynetlab.duckdns.org"
LEARN = (date(2026, 10, 10), date(2026, 11, 22))
CHOOSE = (date(2026, 11, 23), date(2026, 12, 5))
HIDDEN = (date(2026, 12, 6), date(2026, 12, 23))
HOLIDAYS = {date(2026, 10, 12)}  # Sunday service.
KEYS = {
    "10": "Line 1 towards Vaughan",
    "11": "Line 1 towards Finch",
    "20": "Line 2 towards Kennedy",
    "21": "Line 2 towards Kipling",
}
BANDS = 5  # Of the day, as in subway-forecast.mjs.
MIN_ARRIVALS = 20  # A delay with fewer arrivals to score says nothing.
SAMPLES = 10  # Ordinary moments a day, line and direction, to learn from.


def between(span) -> list[date]:
    return [span[0] + timedelta(n) for n in range((span[1] - span[0]).days + 1)]


def kind(day: date) -> str:
    if day in HOLIDAYS or day.weekday() == 6:
        return "sunday"
    return "saturday" if day.weekday() == 5 else "weekday"


def hour(t: float) -> int:
    return max(5, min(25, int(t // 3600)))


def band(h: int) -> int:
    return 0 if h < 7 else 1 if h < 10 else 2 if h < 15 else 3 if h < 19 else 4


def fetch() -> None:
    """The published daily files, one at a time, and each line's stations in order."""
    import httpx

    folder = CACHE / "headways"
    folder.mkdir(parents=True, exist_ok=True)
    with httpx.Client(base_url=SITE, timeout=60) as client:
        for line in "12":
            path = CACHE / f"stations-{line}.json"
            if not path.exists():
                r = client.get(
                    "/api/replay",
                    params={"line": line, "day": CHOOSE[0], "direction": 0, "start": 8},
                )
                stations = [s["key"] for s in r.raise_for_status().json()["stations"]]
                path.write_text(json.dumps(stations))
        index = client.get("/data/index.json").raise_for_status().json()
        files = next(d for d in index["datasets"] if d["name"] == "ttc-headways")["files"]
        for f in files:
            path = folder / f"{f['day']}.parquet"
            if not path.exists():
                data = client.get("/data/" + f["files"]["parquet"]["path"]).raise_for_status()
                path.write_bytes(data.content)
                time.sleep(0.5)


def load(day: date) -> dict:
    """Arrivals of one service day by line and direction: [train, station, second], with
    stations counted from 0 in the direction of travel, and the collector's own gaps."""
    path = CACHE / "days" / f"{day}.json"
    if path.exists():
        return json.loads(path.read_text())
    import pandas as pd

    table = pd.read_parquet(CACHE / "headways" / f"{day}.parquet")
    midnight = pd.Timestamp(day, tz="America/Toronto")
    table["t"] = (table.arrived_at - midnight).dt.total_seconds()
    table["from"] = (table.previous_arrival_at - midnight).dt.total_seconds()
    out = {}
    for key in KEYS:
        stations = json.loads((CACHE / f"stations-{key[0]}.json").read_text())
        x = table[(table.route_id == key[0]) & (table.direction_id == int(key[1]))]
        x = x[x.station_key.isin(stations)]
        s = x.station_key.map(stations.index)
        x = x.assign(s=s if key[1] == "0" else len(stations) - 1 - s).sort_values(["t", "s"])
        holes = x[x.spans_collection_gap]
        out[key] = {
            "a": [[str(i), int(s), round(t)] for i, s, t in zip(x.train_id, x.s, x.t, strict=True)],
            "gap": sorted(
                {(round(a), round(b)) for a, b in zip(holes["from"], holes.t, strict=True)}
            ),
        }
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(out))
    return out


def usual_times(days: list[date]) -> dict:
    """Median time to the next station by part of the day, and median gap by hour."""
    runs, gaps = {}, {}
    for day in days:
        k = kind(day)
        for key, data in load(day).items():
            by_train, by_station = {}, {}
            for train, s, t in data["a"]:
                before = by_train.get(train)
                if before and s == before[0] + 1 and 20 < t - before[1] < 1200:
                    at = (key, k, before[0], band(hour(before[1])))
                    runs.setdefault(at, []).append(t - before[1])
                by_train[train] = (s, t)
                last = by_station.get(s)
                if last is None or t - last >= 45:
                    if last and t - last < 3600:
                        gaps.setdefault((key, k, hour(t)), []).append(t - last)
                    by_station[s] = t
    times = {}
    for key in KEYS:
        n = len(json.loads((CACHE / f"stations-{key[0]}.json").read_text()))
        times[key] = {}
        for k in ("weekday", "saturday", "sunday"):

            def run(s, b, key=key, k=k):
                found = runs.get((key, k, s, b), [])
                if len(found) < 20:
                    found = [t for c in range(BANDS) for t in runs.get((key, k, s, c), [])]
                return round(float(np.median(found)))

            hours = [gaps.get((key, k, h), []) for h in range(5, 26)]
            known = {i: round(float(np.median(v))) for i, v in enumerate(hours) if len(v) >= 40}
            times[key][k] = {
                "run": [[run(s, b) for s in range(n - 1)] for b in range(BANDS)],
                "headway": [known[min(known, key=lambda j, i=i: abs(j - i))] for i in range(21)],
            }
    return times


# Runs in the page. For one day: finds each delay as it would have been seen, forecasts from
# what was known then, and compares with what followed.
WORK = """(day, kind, data, mode) => {
  const out = [];
  for (const key of Object.keys(data)) {
    const usual = M.usualTimes(learned, key[0], key[1], kind), all = data[key].a, holes = data[key].gap;
    const clear = (T) => !holes.some(([a, b]) => b > T - 3600 && a < T + 3600);
    const known = (T) => all.filter((a) => a[2] <= T && a[2] > T - 7200);
    const moments = [];
    let wait = 0;
    for (let T = 6.5 * 3600; T < 24 * 3600; T += 30) {
      if (T < wait || !clear(T)) continue;
      const delay = M.findDelay(M.stateAt(known(T), T, usual), usual);
      if (delay) { moments.push([T, delay]); wait = T + 3600; }
    }
    if (mode === "learn") for (let i = 0; i < samples; i += 1) {
      const T = Math.floor((6.5 + ((i + ((day.charCodeAt(9) * 7 + key.charCodeAt(0) * 3 + key.charCodeAt(1)) % 10) / 10) * 17.5) / samples) * 3600);
      if (clear(T) && !M.findDelay(M.stateAt(known(T), T, usual), usual)) moments.push([T, null]);
    }
    for (const [T, delay] of moments) {
      const past = known(T), state = M.stateAt(past, T, usual);
      const truth = [], seen = new Set(), at = state.last.map(() => []);
      for (const [id, s, t] of all) {
        if (t <= T - M.LAG) continue;
        if (t > T + M.HORIZON) break;
        if (t - (at[s].at(-1) ?? state.last[s]) >= 45) at[s].push(t);
        const i = state.trains.findIndex((x) => x.id === id);
        if (i >= 0 && s > state.trains[i].s && !seen.has(id + " " + s)) { seen.add(id + " " + s); truth.push([i, s, t]); }
      }
      const from = delay ? delay.station + 1 : 1;
      const r = { key, day, T, delay, n: truth.length, headway: usual.headway(T), gap: M.longestGap(at, state.last, T, from, usual.n) };
      const plain = M.project(state, usual, { keepGap: false });
      if (mode === "learn") {
        const pace = M.recentPace(past, T, usual);
        const model = M.project(state, usual, delay ? { hold: 45, held: delay.train, sep: 105, soon: 40 } : { soon: 30 });
        r.rows = truth.filter(([i, s]) => model[i].at[s] !== undefined).map(([i, s, t]) => {
          const p = model[i].at[s];
          return [t - p, ...M.clues({ state, usual, pace, delay, index: i, train: state.trains[i], station: s, at: p })];
        });
      } else {
        const held = state.trains.findIndex((x) => x.id === delay.train);
        const late = (d) => plain.map((x, i) => {
          if (x.coming) return { ...x, at: x.at.map((t) => t === undefined ? t : t + d) };
          if (i < held) return x;
          const own = new Array(usual.n);
          for (let s = x.s, t = x.t; s < usual.n - 1; s += 1) { t += usual.run(s, T); own[s + 1] = Math.max(T, t + d); }
          return { ...x, at: own };
        });
        const f = M.forecast(past, T, usual, learned, key);
        const arms = { model: f.trains, nothing: plain, late: late(delay.over), later: late(delay.over + learned.rest) };
        r.arms = {};
        for (const [name, trains] of Object.entries(arms)) {
          let sum = 0, count = 0;
          for (const [i, s, t] of truth) { const p = trains[i].at[s]; if (p !== undefined) { sum += Math.abs(p - t); count += 1; } }
          const gap = name === "model" ? f.longestGap : M.longestGap(M.byStation(trains, usual.n), state.last, T, from, usual.n);
          r.arms[name] = [sum / Math.max(1, count), gap];
        }
      }
      if (mode === "learn" && delay && learned.fix[key]) {
        const f = M.forecast(past, T, usual, learned, key);
        r.gapClues = M.gapClues(M.longestGap(M.byStation(f.trains, usual.n), state.last, T, from, usual.n), delay, usual, state);
        const next = at[from].at(0);
        r.rest = next === undefined ? 3600 : next - T;
      }
      out.push(r);
    }
  }
  return out;
}"""


def _page(job) -> list:
    days, learned, mode, work = job
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()
        page.evaluate(
            """async ([source, learned, samples]) => {
                 const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
                 window.M = await import(url); window.learned = learned; window.samples = samples;
               }""",
            [MODULE.read_text(encoding="utf8"), learned, SAMPLES],
        )
        page.evaluate(f"() => {{ window.work = {work}; }}")
        call = "([day, kind, data, mode]) => work(day, kind, data, mode)"
        found = [
            row
            for day in days
            for row in page.evaluate(call, [str(day), kind(day), load(day), mode])
        ]
        browser.close()
    return found


def run(days: list[date], learned: dict, mode: str, work: str = WORK, pages: int = 10) -> list:
    jobs = [(days[i::pages], learned, mode, work) for i in range(pages) if days[i::pages]]
    with ProcessPoolExecutor(len(jobs)) as pool:
        rows = [row for part in pool.map(_page, jobs) for row in part]
    return sorted(rows, key=lambda r: (r["day"], r.get("key", ""), r["T"]))


def least_absolute(x: np.ndarray, y: np.ndarray, weight: np.ndarray) -> np.ndarray:
    """Coefficients with the smallest weighted sum of absolute misses."""
    b = np.zeros(x.shape[1])
    for _ in range(80):
        v = weight / np.maximum(np.abs(y - x @ b), 5)
        a = x * v[:, None]
        b = np.linalg.solve(a.T @ x + 1e-3 * np.eye(x.shape[1]), a.T @ y)
    return b


def learn(days: list[date]) -> dict:
    learned = {"times": usual_times(days), "fix": {}, "gap": [0, 1, 0, 0, 0, 0], "rest": 0}
    rows = [r for r in run(days, learned, "learn") if r["n"] >= MIN_ARRIVALS]
    for key in KEYS:
        learned["fix"][key] = {}
        for name in ("normal", "delay"):
            mine = [r for r in rows if r["key"] == key and bool(r["delay"]) == (name == "delay")]
            table = np.concatenate([np.array(r["rows"]) for r in mine])
            weight = np.concatenate([np.full(len(r["rows"]), 1 / len(r["rows"])) for r in mine])
            fix = least_absolute(table[:, 1:], table[:, 0], weight)
            learned["fix"][key][name] = [round(float(c), 2) for c in fix]
    rows = [r for r in run(days, learned, "learn") if r.get("gapClues") and r["n"] >= MIN_ARRIVALS]
    # One rule for both lines: too few delays in one direction to learn six numbers from.
    x = np.array([r["gapClues"] for r in rows], float)
    fix = least_absolute(x, np.array([r["gap"] for r in rows]), 1 / np.maximum(300, x[:, 1]))
    learned["gap"] = [round(float(c), 4) for c in fix]
    learned["rest"] = round(float(np.median([r["rest"] for r in rows])))
    return learned


def interval(rows: list, value) -> tuple[float, float]:
    """95% interval of a mean over delays, resampling whole days."""
    days = {}
    for r in rows:
        days.setdefault(r["day"], []).append(value(r))
    sums = np.array([(sum(v), len(v)) for v in days.values()])
    pick = np.random.default_rng(1).integers(0, len(sums), (4000, len(sums)))
    totals = sums[pick].sum(axis=1)
    low, high = np.percentile(totals[:, 0] / totals[:, 1], [2.5, 97.5])
    return float(low), float(high)


def report(rows: list, learning_offset: dict | None = None) -> dict:
    """Misses in minutes by line; `passed` is the rule in docs/plan-v1.3.md."""
    out = {}
    for line in "12":
        mine = [r for r in rows if r["key"][0] == line and r["n"] >= MIN_ARRIVALS]

        def miss(r, arm, what):
            value = r["arms"][arm][what]
            return (value if what == 0 else abs(value - r["gap"])) / 60

        entry = {"delays": len(mine), "days": len({r["day"] for r in mine}), "passed": True}
        for what, name in enumerate(("arrivals", "longest_gap")):
            means = {
                arm: round(float(np.mean([miss(r, arm, what) for r in mine])), 2)
                for arm in ("model", "nothing", "late", "later")
            }
            entry[name] = means
            for arm in ("nothing", "late", "later"):
                low, high = interval(
                    mine, lambda r, arm=arm, what=what: miss(r, "model", what) - miss(r, arm, what)
                )
                entry[name][f"against_{arm}"] = [round(low, 2), round(high, 2)]
                entry["passed"] &= high < 0
        entry["directions"] = {
            KEYS[k]: [
                round(float(np.mean([miss(r, arm, what) for r in mine if r["key"] == k])), 2)
                for what in (0, 1)
                for arm in ("model", "nothing", "late")
            ]
            for k in KEYS
            if k[0] == line
        }
        out[f"line_{line}"] = entry
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["fetch", "choose", "final"])
    command = parser.parse_args().command
    if command == "fetch":
        fetch()
        return
    if command == "choose":
        learned, test = learn(between(LEARN)), between(CHOOSE)
    else:
        learned, test = learn(between((LEARN[0], CHOOSE[1]))), between(HIDDEN)
    rows = run(test, learned, "test")
    result = report(rows)
    (CACHE / f"{command}-learned.json").write_text(json.dumps(learned, separators=(",", ":")))
    (CACHE / f"{command}-rows.json").write_text(json.dumps(rows))
    (CACHE / f"{command}.json").write_text(json.dumps(result, indent=1))
    json.dump(result, sys.stdout, indent=1)


if __name__ == "__main__":
    main()
