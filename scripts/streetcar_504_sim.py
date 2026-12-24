"""Does a simulation of 504 King reproduce how gaps grow along the route? Offline test, the
second and last (docs/streetcar-lab.md, rules in docs/plan-v1.3.md).

    python scripts/streetcar_504_sim.py choose   compare versions on 30 Nov to 6 Dec
    python scripts/streetcar_504_sim.py final    once: VERSION on the hidden days

For each day it gets only the times streetcars passed the first measured stop.
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import streetcar_504 as king

SINCE = "2026-11-05"  # The measured stops changed then.
LINES = {0: ["4187", "15640"], 1: ["15637", "4190", "4169"]}
PERIODS = [(7, 10), (10, 13), (13, 16), (16, 19), (19, 22)]
RUNS = 200
RECENT = "2026-11-23"  # The share of passages lost changed then: learned from this week.
AHEAD = 12  # Groups by how slow the streetcar in front was.
MIN_GAPS = 15
LONGEST_RUN_S = 2400
GAP_BINS = [0.25, 0.5, 0.8, 1.2, 1.8]  # Gap ahead, in usual gaps.
QUANTILES = np.linspace(0.0025, 0.9975, 200)
VERSIONS = {
    "independent": {"depends": False, "held": 0},
    "depends on the gap ahead": {"depends": True, "held": 0},
    "and no overtaking": {"depends": True, "held": 1},
    "and overtaking as measured": {"depends": True, "held": None},
}
VERSION = "and overtaking as measured"
MATCH = {"share": 2.0, "wait": 5.0}  # Points, and percent.


def links(d: pd.DataFrame, a: str, b: str) -> pd.DataFrame:
    """Every pass of `a`, with when the same streetcar reached `b` if it did."""
    d = d.sort_values("t")
    end = d[d.stop == b][["t", "day", "veh"]].assign(reached=lambda x: x.t)
    start = d[d.stop == a]
    return pd.merge_asof(
        start, end, on="t", by=["day", "veh"], direction="forward", tolerance=LONGEST_RUN_S
    ).sort_values(["day", "t"], ignore_index=True)


def run_time(run: pd.Series, every: float, kind: str, clock: np.ndarray) -> np.ndarray:
    """The usual running time, changing evenly from the middle of one hour to the next."""
    by_hour = [run.get((kind, h), np.nan) for h in range(24)]
    by_hour = [every if np.isnan(v) else v for v in by_hour]
    return np.interp(clock, 3600 * (np.arange(24) + 0.5), by_hour)


def learn(d: pd.DataFrame) -> dict:
    out = {"usual": d.groupby(king.KEY).gap.median(), "links": {}}
    for direction, stops in LINES.items():
        part = d[d.dir == direction]
        for a, b in zip(stops, stops[1:], strict=False):
            x = links(part, a, b)
            x["run"] = x.reached - x.t
            run = x.groupby(["kind", "hour"]).run.median()
            clock = x.t - [pd.Timestamp(v, tz="America/Toronto").timestamp() for v in x.day]
            every = float(x.run.median())
            usual_run = np.empty(len(x))
            for kind in x.kind.unique():
                k = (x.kind == kind).to_numpy()
                usual_run[k] = run_time(run, every, kind, clock[k])
            x["slow"] = np.log(x.run / usual_run)
            usual = out["usual"].reindex(pd.MultiIndex.from_frame(x[king.KEY])).to_numpy()
            x["bin"] = np.digitize(x.gap / usual, GAP_BINS)
            before = x.groupby("day").slow.shift()
            cuts = np.nanquantile(x.slow, np.arange(1, AHEAD) / AHEAD)
            x["ahead"] = np.digitize(before.fillna(0), cuts)
            known = x.dropna(subset=["slow", "gap"])
            table = np.empty((len(GAP_BINS) + 1, AHEAD, len(QUANTILES)))
            for i in range(len(GAP_BINS) + 1):
                for j in range(AHEAD):
                    cell = known[(known.bin == i) & (known.ahead == j)].slow
                    cell = cell if len(cell) >= 40 else known[known.bin == i].slow
                    table[i, j] = np.quantile(cell, QUANTILES)
            arrived = part[part.stop == b]
            day_hours = x.hour.between(PERIODS[0][0] - 1, PERIODS[-1][1])  # Nights differ.
            late, late_there = x[(x.day >= RECENT) & day_hours], arrived[arrived.day >= RECENT]
            joined = late_there[~late_there.t.isin(late.reached)]
            # Two branches part before 4169 and take turns, so the last two matter.
            stays = late.reached.notna().to_numpy()
            one = late.groupby("day").reached.shift().notna().to_numpy()
            two = late.groupby("day").reached.shift(2).notna().to_numpy()
            state, size = 2 * two + one, late.bin.to_numpy()
            out["links"][a, b] = {
                "run": run,
                "all": float(x.run.median()),
                "table": table,
                "any": np.quantile(known.slow, QUANTILES),
                "cuts": cuts,
                "stays": np.array(
                    [
                        [
                            (stays[(state == s) & (size == i)].sum() + 5 * stays.mean())
                            / (((state == s) & (size == i)).sum() + 5)
                            for i in range(len(GAP_BINS) + 1)
                        ]
                        for s in range(4)
                    ]
                ),
                "joins": joined.groupby("hour").size() / late.day.nunique(),
                "floor": float(arrived.gap.quantile(0.02)),
            }
            link, free = out["links"][a, b], VERSIONS["depends on the gap ahead"]
            passed = np.zeros(2)
            for day, today in x.groupby("day"):
                kind = today.kind.iloc[0]
                usual_here = {
                    h: out["usual"].get((direction, a, h, kind), np.nan) for h in range(24)
                }
                midnight = pd.Timestamp(day, tz="America/Toronto").timestamp()
                times = np.tile(today.t.to_numpy(), (10, 1))
                rng = np.random.default_rng(504)
                link["held"] = 0
                made = simulate(times, link, usual_here, kind, midnight, free, rng, ordered=True)
                passed += overtakes(today.reached.to_numpy()[None]), overtakes(made)
            link["held"] = float(np.clip(1 - passed[0] / passed[1], 0, 1))
    return out


def overtakes(there: np.ndarray) -> float:
    """How often a streetcar arrives before the one that was in front of it."""
    step = np.diff(there, axis=1)
    return float((step[~np.isnan(step)] < 0).mean())


def simulate(
    times: np.ndarray,
    link: dict,
    usual,
    kind: str,
    midnight: float,
    version: dict,
    rng,
    ordered: bool = False,
):
    """Times at the next stop, one row a run, from times at this one. Missing sorts last."""
    runs, n = times.shape
    out = np.full((runs, n), np.nan)
    last_here, last_there = np.full(runs, -np.inf), np.full(runs, -np.inf)
    before = np.zeros(runs)
    pick = rng.integers(0, len(QUANTILES), (runs, n))
    chance, stayed = rng.random((runs, n)), np.full(runs, 3)
    held = link["held"] if version["held"] is None else version["held"]
    behind = rng.random((runs, n)) < held
    row = np.arange(runs)
    hour = np.clip((np.nan_to_num(times) - midnight) // 3600, 0, 23).astype(int)
    usual_run = run_time(link["run"], link["all"], kind, np.nan_to_num(times) - midnight)
    usual_by_hour = np.array([usual.get(h, np.nan) for h in range(24)])
    usual_by_hour = np.where(np.isnan(usual_by_hour), np.nanmedian(usual_by_hour), usual_by_hour)
    for i in range(n):
        t, here = times[:, i], ~np.isnan(times[:, i])
        h = hour[:, i]
        size = np.digitize((np.nan_to_num(t) - last_here) / usual_by_hour[h], GAP_BINS)
        if version["depends"]:
            slow = link["table"][size, np.digitize(before, link["cuts"]), pick[row, i]]
        else:
            slow = link["any"][pick[row, i]]
        there = t + usual_run[:, i] * np.exp(slow)
        # One that would pass the streetcar in front stays behind it this often.
        there = np.where(behind[:, i], np.maximum(there, last_there + link["floor"]), there)
        goes = chance[:, i] < link["stays"][stayed, size]
        stayed = np.where(here, 2 * (stayed % 2) + goes, stayed).astype(int)
        there = np.where(here & goes, there, np.nan)
        out[:, i] = there
        seen = ~np.isnan(there)
        last_there = np.where(seen, there, last_there)
        last_here, before = np.where(here, t, last_here), np.where(seen, slow, before)
    if ordered:
        return out
    joins = [
        np.where(
            np.arange(limit := int(3 * mean + 5)) < rng.poisson(mean, (runs, 1)),
            midnight + 3600 * (h + rng.random((runs, limit))),
            np.nan,
        )
        for h, mean in link["joins"].items()
    ]
    return np.sort(np.concatenate([out, *joins], axis=1), axis=1)


def measures(times: np.ndarray, limit_by_hour: np.ndarray, midnight: float) -> list[tuple]:
    """(gaps, share bunched, average wait) for each period, averaged over the runs."""
    gap = np.diff(times, axis=1)
    hour = (np.nan_to_num(times[:, 1:], nan=midnight - 3600) - midnight) // 3600
    ok = (gap <= king.LONGEST_GAP_S) & (hour >= 0) & (hour < 24)
    close = gap < limit_by_hour[np.clip(hour, 0, 23).astype(int)]
    out = []
    for lo, hi in PERIODS:
        use = ok & (hour >= lo) & (hour < hi)
        n = use.sum(1)
        g = np.where(use, gap, 0.0)
        with np.errstate(invalid="ignore", divide="ignore"):
            share, wait = (close & use).sum(1) / n, (g**2).sum(1) / (2 * g.sum(1))
        out.append((n.mean(), np.nanmean(share) if n.any() else np.nan,
                    np.nanmean(wait) if n.any() else np.nan))  # fmt: skip
    return out


def day_rows(d: pd.DataFrame, learned: dict, versions: dict, seed: int = 504) -> pd.DataFrame:
    skip, out = king.interrupted(d), []
    for day, today in d.groupby("day"):
        rng = np.random.default_rng([seed, int(day.replace("-", ""))])
        midnight, kind = pd.Timestamp(day, tz="America/Toronto").timestamp(), today.kind.iloc[0]
        for direction, stops in LINES.items():
            at = {
                s: np.sort(today[(today.dir == direction) & (today.stop == s)].t.to_numpy())
                for s in stops
            }
            if any(len(v) < 2 for v in at.values()):
                continue
            usual = {
                s: {h: learned["usual"].get((direction, s, h, kind), np.nan) for h in range(24)}
                for s in stops
            }
            now = {v: np.tile(at[stops[0]], (RUNS, 1)) for v in versions}
            same = at[stops[0]]
            for a, b in zip(stops, stops[1:], strict=False):
                link = learned["links"][a, b]
                share_of = np.array(list(usual[b].values())) * king.CLOSE_SHARE
                limit = np.fmax(king.CLOSE_S, share_of)
                real = measures(at[b][None], limit, midnight)
                same = same + link["all"]
                found = {"unchanged": measures(same[None], limit, midnight)}
                for name, version in versions.items():
                    now[name] = simulate(now[name], link, usual[a], kind, midnight, version, rng)
                    found[name] = measures(now[name], limit, midnight)
                for i, (lo, hi) in enumerate(PERIODS):
                    if real[i][0] < MIN_GAPS or any((day, h) in skip for h in range(lo, hi)):
                        continue
                    row = {"day": day, "kind": kind, "stop": b, "period": lo, "n": real[i][0]}
                    row |= {"share actual": 100 * real[i][1], "wait actual": real[i][2]}
                    for name, values in found.items():
                        row |= {f"share {name}": 100 * values[i][1], f"wait {name}": values[i][2]}
                    out.append(row)
    return pd.DataFrame(out)


def score(r: pd.DataFrame, past: pd.DataFrame, name: str) -> dict:
    """Misses, differences from each baseline with whole days resampled, and the match."""
    key = ["stop", "period", "kind"]
    for m in MATCH:
        mean = past.groupby(key)[f"{m} actual"].mean()
        fallback = past.groupby(["stop", "period"])[f"{m} actual"].mean()
        own = mean.reindex(pd.MultiIndex.from_frame(r[key])).to_numpy()
        other = fallback.reindex(pd.MultiIndex.from_frame(r[key[:2]])).to_numpy()
        r[f"{m} usual day"] = np.where(np.isnan(own), other, own)
    days, code = np.unique(r.day, return_inverse=True)
    pick = np.random.default_rng(504).integers(0, len(days), (4000, len(days)))
    total = np.bincount(code, r.n)
    out, ok = {"days": len(days), "rows": len(r)}, True
    for m, allowed in MATCH.items():
        sums = {
            k: np.bincount(code, (r[f"{m} {k}"] - r[f"{m} actual"]).abs() * r.n)
            for k in (name, "unchanged", "usual day")
        }
        out[m] = {"miss": {k: round(v.sum() / total.sum(), 2) for k, v in sums.items()}}
        for k in ("unchanged", "usual day"):
            d = (sums[name] - sums[k])[pick].sum(1) / total[pick].sum(1)
            low, high = np.percentile(d, [2.5, 97.5])
            out[m][f"against {k}"] = [round(float(low), 2), round(float(high), 2)]
            ok &= bool(high < 0)
        for stop, g in r.groupby("stop"):
            real, made = (np.average(g[f"{m} {k}"], weights=g.n) for k in ("actual", name))
            off = made - real if m == "share" else 100 * (made / real - 1)
            out[m][f"stop {stop}"] = {"measured": round(real, 2), "simulated": round(made, 2)}
            ok &= bool(abs(off) <= allowed)
    return out | {"passed": ok}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("command", choices=["choose", "final"])
    args = parser.parse_args()
    out = king.LAB / f"504-sim-{args.command}.json"
    if args.command == "final" and out.exists():
        sys.exit("The hidden days have been opened already.")
    past = king.load("learn")
    past = past[past.day >= SINCE]
    learned = learn(past)
    before = day_rows(past, learned, {})
    folder = "choose" if args.command == "choose" else "hidden"
    versions = VERSIONS if args.command == "choose" else {VERSION: VERSIONS[VERSION]}
    rows = day_rows(king.load(folder), learned, versions)
    text = json.dumps({v: score(rows.copy(), before, v) for v in versions}, indent=1)
    out.write_text(text, encoding="utf8")
    print(text)


if __name__ == "__main__":
    main()
