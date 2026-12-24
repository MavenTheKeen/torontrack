"""Can the bunching on 504 King be forecast from where its streetcars are? Offline test
(docs/streetcar-lab.md).

    python scripts/streetcar_504.py choose   learn, and compare versions on 30 Nov to 6 Dec
    python scripts/streetcar_504.py final    once: the same, scored on the hidden days

Reads .local/lab/passages504, exported read-only from the site's database. Only `final`
opens the hidden folder.
"""

import argparse
import json
from collections import defaultdict
from pathlib import Path

import numpy as np
import pandas as pd

LAB = Path(__file__).resolve().parents[1] / ".local" / "lab"
DATA = LAB / "passages504"
HOURS = range(7, 21)  # The hour forecast starts at each of these, so it ends by 9 p.m.
CLOSE_S, CLOSE_SHARE = 90, 0.25
SILENCE_S = 300  # Longer without any 504 passage: collection was interrupted.
LONGEST_GAP_S = 5400
SEEN_S = 1500  # A vehicle not seen for longer is not projected.
TRAVEL_S = 5400
MIN_ARRIVALS = 4
MIN_PAIRS = 20
SMOOTH = 0  # Gaps of the route average mixed into each stop and hour; 0 did best.
KEY = ["dir", "stop", "hour", "kind"]
FIXED = ["one", "route", "usual"]
LIVE = {
    "past": ["past_stop", "past_dir"],
    "projected": ["ahead", "past_stop", "past_dir"],
    "projection only": ["ahead"],
}


def load(folder: str) -> pd.DataFrame:
    parts = []
    for path in sorted((DATA / folder).glob("*.csv.gz")):
        names = ["t", "dir", "stop", "veh", "pattern", "report"]
        part = pd.read_csv(path, names=names, dtype={"stop": str, "veh": str})
        parts.append(part.assign(day=path.name[:10]))
    d = pd.concat(parts, ignore_index=True)
    at = pd.to_datetime(d.t, unit="s", utc=True).dt.tz_convert("America/Toronto")
    d["hour"] = at.dt.hour
    d["kind"] = at.dt.dayofweek.map(lambda w: "weekday" if w < 5 else "sat" if w == 5 else "sun")
    d = d.sort_values(["day", "dir", "stop", "t"], ignore_index=True)
    d["gap"] = d.groupby(["day", "dir", "stop"]).t.diff()
    d.loc[d.gap > LONGEST_GAP_S, "gap"] = np.nan
    return d


def interrupted(d: pd.DataFrame) -> set[tuple[str, int]]:
    out = set()
    for day, part in d.groupby("day"):
        t = part.sort_values("t")
        silent = t[t.t.diff() >= SILENCE_S]
        for end, gap in zip(silent.t, t.t.diff()[silent.index], strict=True):
            for at in np.arange(end - gap, end + 60, 60):
                out.add(
                    (day, pd.Timestamp(at, unit="s", tz="UTC").tz_convert("America/Toronto").hour)
                )
        hours = set(t.hour)
        out |= {(day, h) for h in range(24) if h not in hours}
    return out


def learn(d: pd.DataFrame) -> dict:
    """Usual gaps and shares, travel times, and how a projected gap turns out."""
    usual = d.groupby(KEY).gap.median()
    bunched = mark(d, usual)
    known = bunched.notna()
    route = bunched[known].mean()
    stats = bunched[known].groupby([d[k] for k in KEY]).agg(["sum", "count"])
    stats = stats[stats["count"] > 0]
    share = (stats["sum"] + SMOOTH * route) / (stats["count"] + SMOOTH)
    raw = stats["sum"] / stats["count"]
    pairs = defaultdict(list)
    for _, v in d.sort_values("t").groupby(["day", "veh"]):
        t, place = v.t.to_numpy(), list(zip(v.dir, v.stop, strict=True))
        for i in range(len(t)):
            met = set()
            for j in range(i + 1, len(t)):
                if t[j] - t[i] > TRAVEL_S:
                    break
                if place[j] not in met:
                    met.add(place[j])
                    pairs[place[i], place[j]].append(t[j] - t[i])
    travel = {k: float(np.median(v)) for k, v in pairs.items() if len(v) >= MIN_PAIRS}
    onward = defaultdict(list)
    for (a, b), s in travel.items():
        onward[a].append((b, s))
    return {"usual": usual, "route": route, "share": share, "raw": raw, "onward": onward}


def mark(d: pd.DataFrame, usual: pd.Series) -> pd.Series:
    """1 if bunched, 0 if not, missing if there is no gap or no usual one."""
    base = usual.reindex(pd.MultiIndex.from_frame(d[KEY])).to_numpy()
    limit = np.maximum(CLOSE_S, CLOSE_SHARE * base)
    gap = d.gap.to_numpy()
    out = np.where(gap < limit, 1.0, 0.0)
    out[np.isnan(gap) | np.isnan(base)] = np.nan
    return pd.Series(out, index=d.index)


def rows(d: pd.DataFrame, learned: dict) -> pd.DataFrame:
    """One row for each direction, stop and hour, with what was known when the hour began."""
    d = d.assign(bunched=mark(d, learned["usual"]))
    # What each past gap adds to or takes from the usual share for its stop and hour.
    expected = learned["share"].reindex(pd.MultiIndex.from_frame(d[KEY])).to_numpy()
    d["over"] = d.bunched - np.where(np.isnan(expected), learned["route"], expected)
    skip, out = interrupted(d), []
    for day, today in d.groupby("day"):
        today = today.sort_values("t")
        midnight = pd.Timestamp(day, tz="America/Toronto").timestamp()
        kind = today.kind.iloc[0]
        for hour in HOURS:
            if (day, hour) in skip or (day, hour - 1) in skip:
                continue
            start = midnight + hour * 3600
            before = today[today.t < start]
            past = before[(before.t >= start - 3600) & before.bunched.notna()]
            by_stop = past.groupby(["dir", "stop"]).over.agg(["sum", "count"])
            by_dir = past.groupby("dir").over.agg(["sum", "count"])
            last = before[before.t >= start - SEEN_S].groupby("veh").tail(1)
            coming = defaultdict(list)
            for t, direction, stop in zip(last.t, last.dir, last.stop, strict=True):
                for place, spent in learned["onward"].get((direction, stop), ()):
                    at = max(t + spent, start)
                    if at < start + 3600:
                        coming[place].append(at)
            latest = before.groupby(["dir", "stop"]).t.last()
            during = today[(today.t >= start) & (today.t < start + 3600) & today.bunched.notna()]
            for (direction, stop), seen in during.groupby(["dir", "stop"]).bunched:
                if len(seen) < MIN_ARRIVALS:
                    continue
                key = (direction, stop, hour, kind)
                usual = learned["share"].get(key, learned["route"])
                limit = max(CLOSE_S, CLOSE_SHARE * learned["usual"].get(key, 0))
                times = sorted(coming[direction, stop])
                if (direction, stop) in latest.index:
                    times = [latest[direction, stop], *times]
                gaps = np.diff(times)
                # A projected gap is uncertain, so a near miss counts in part.
                close = 1 / (1 + (gaps / (1.5 * limit)) ** 2)
                n, c = by_dir.loc[direction] if direction in by_dir.index else (0, 0)
                m, k = (
                    by_stop.loc[(direction, stop)] if (direction, stop) in by_stop.index else (0, 0)
                )
                out.append(
                    {
                        "day": day,
                        "kind": kind,
                        "hour": hour,
                        "dir": direction,
                        "stop": stop,
                        "n": len(seen),
                        "actual": seen.mean(),
                        "one": 1.0,
                        "route": learned["route"],
                        "usual": usual,
                        "raw": learned["raw"].get(key, learned["route"]),
                        "ahead": (close.sum() + 4 * usual) / (len(gaps) + 4) - usual,
                        "past_stop": m / (k + 6),
                        "past_dir": n / (c + 10),
                    }  # fmt: skip
                )
    return pd.DataFrame(out)


def fit(r: pd.DataFrame, columns: list[str]) -> np.ndarray:
    """Weights with the smallest average miss, by reweighted least squares."""
    x, y, w = r[columns].to_numpy(), r.actual.to_numpy(), r.n.to_numpy(float)
    weight = w.copy()
    for _ in range(60):
        a = x * weight[:, None]
        b = np.linalg.solve(a.T @ x + 1e-6 * np.eye(x.shape[1]), a.T @ y)
        weight = w / np.maximum(np.abs(y - x @ b), 0.01)
    return b


def crossfitted(d: pd.DataFrame) -> pd.DataFrame:
    """Rows of the learning days, each learned without its own week."""
    week = pd.to_datetime(d.day).dt.isocalendar().week
    return pd.concat(rows(d[week == w], learn(d[week != w])) for w in sorted(week.unique()))


def compare(r: pd.DataFrame, methods: dict[str, np.ndarray]) -> dict:
    """Average miss of each method, and the first against each other with whole days resampled."""
    w = r.n.to_numpy(float)
    miss = {k: np.abs(np.clip(v, 0, 1) - r.actual.to_numpy()) * w for k, v in methods.items()}
    days, code = np.unique(r.day, return_inverse=True)
    total = np.bincount(code, w)
    by_day = {k: np.bincount(code, v) for k, v in miss.items()}
    pick = np.random.default_rng(504).integers(0, len(days), (4000, len(days)))
    first = next(iter(methods))
    out = {"days": len(days), "rows": len(r), "miss": {}, "difference": {}}
    for k, v in by_day.items():
        out["miss"][k] = round(100 * v.sum() / total.sum(), 2)
        if k != first:
            d = 100 * (by_day[first] - v)[pick].sum(1) / total[pick].sum(1)
            out["difference"][k] = [round(float(q), 2) for q in np.percentile(d, [2.5, 97.5])]
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("command", choices=["choose", "final"])
    parser.add_argument("--version", choices=LIVE, default="projected")
    args = parser.parse_args()
    past = load("learn")
    learned, train = learn(past), crossfitted(past)
    test = rows(load("choose" if args.command == "choose" else "hidden"), learned)

    def forecast(columns):
        return test[columns].to_numpy() @ fit(train, columns)

    fixed = [c for c in FIXED if c != "route"]  # Constant once learned, as `one` is.
    result = {}
    for name in LIVE if args.command == "choose" else [args.version]:
        methods = {
            name: forecast(fixed + LIVE[name]),
            "without positions": forecast(fixed),
            "route average": test.route.to_numpy(),
            "same stop and hour": test.raw.to_numpy(),
        }
        result[name] = compare(test, methods)
        result[name]["weights"] = dict(
            zip(fixed + LIVE[name], fit(train, fixed + LIVE[name]).round(3).tolist(), strict=True)
        )
    result["weekdays"] = int(test[test.kind == "weekday"].day.nunique())
    result["learning weekdays"] = int(train[train.kind == "weekday"].day.nunique())
    text = json.dumps(result, indent=1)
    (LAB / f"504-{args.command}.json").write_text(text, encoding="utf8")
    print(text)


if __name__ == "__main__":
    main()
