/* Forecasts subway arrivals on one line and direction from the arrivals measured so far.
   No drawing and no network: scripts/subway_forecast.py runs this same file over past
   delays (docs/forecaster.md).

   Stations count from 0 in the direction of travel. Times are seconds of the service day.
   An arrival is [train, station, time], in time order. */

export const LAG = 30; // An arrival is known about this long after it happens.
export const HORIZON = 3600;
const LATE = 180; // How far over the usual time a train must be to count as held.
const DOUBLE = 45; // Two arrivals this close are one train under two labels.
const CLOSED = 2700; // A station with no train for this long is not being served.
const LOST = 1500; // A train not seen for this long is no longer followed.

export const dayKind = (date) => ["sunday", "weekday", "weekday", "weekday", "weekday", "weekday", "saturday"][new Date(`${date}T12:00:00Z`).getUTCDay()];

const hourOf = (t) => Math.max(5, Math.min(25, Math.floor(t / 3600)));

/* One line, direction and kind of day of the learned times. */
export function usualTimes(learned, line, direction, kind) {
  const own = learned.times[`${line}${direction}`][kind];
  const band = (t) => { const h = hourOf(t); return h < 7 ? 0 : h < 10 ? 1 : h < 15 ? 2 : h < 19 ? 3 : 4; };
  return {
    n: own.run[0].length + 1,
    run: (s, t) => own.run[band(t)][s],
    headway: (t) => own.headway[hourOf(t) - 5],
  };
}

/* Everything known at `now`: the last arrival at each station and the trains on the line,
   the one furthest along first. */
export function stateAt(arrivals, now, usual) {
  const last = new Array(usual.n).fill(-Infinity), before = new Array(usual.n).fill(-Infinity);
  const trains = new Map();
  for (const [id, s, t] of arrivals) {
    if (t > now - LAG) break;
    if (t < now - 7200) continue;
    if (t - last[s] >= DOUBLE) { before[s] = last[s]; last[s] = t; } else if (trains.get(id)?.s !== s - 1) continue;
    trains.set(id, { id, s, t });
  }
  const running = [...trains.values()]
    .filter((x) => x.s < usual.n - 1 && now - x.t < LOST + usual.run(x.s, now))
    // Overtaken: another train has since reached a later station, so this label is gone.
    .filter((x) => !(last[x.s + 1] > x.t + 30 && last[x.s] >= x.t && passedBy(arrivals, x, now)))
    .sort((a, b) => b.s - a.s || a.t - b.t);
  return { now, last, before, trains: running };
}

function passedBy(arrivals, x, now) {
  for (let i = arrivals.length - 1; i >= 0; i -= 1) {
    const [id, s, t] = arrivals[i];
    if (t > now - LAG) continue;
    if (t < x.t) return false;
    if (id !== x.id && s === x.s + 1 && t > x.t + 30) {
      // Only a train that was behind counts.
      const own = arrivals.find((a) => a[0] === id && a[1] === x.s && a[2] >= x.t);
      if (own) return true;
    }
  }
  return false;
}

/* The held train, if one is far over its usual time and nothing has reached its next station. */
export function findDelay(state, usual) {
  let worst = null;
  for (const x of state.trains) {
    if (x.s < 1 || x.s > usual.n - 4) continue;
    const over = state.now - x.t - usual.run(x.s, state.now);
    const gap = state.now - state.last[x.s + 1];
    if (over >= LATE && gap >= usual.headway(state.now) + LATE && gap < CLOSED && (!worst || over > worst.over)) worst = { train: x.id, station: x.s, over, gap };
  }
  return worst;
}

export const served = (state, s) => state.now - state.last[s] < CLOSED;

/* Predicted arrivals of the running trains and of those still to set out. `move` gives a
   train's arrival at its next station; the default is the model's. Returns, for each train,
   its times by station (undefined where it has already been). */
export function project(state, usual, { hold = 0, held = null, sep = 95, soon = 20, stretch = 0, keepGap = true } = {}) {
  const { now } = state, end = now + HORIZON + 1800, out = [];
  let ahead = null;
  const follow = (train, s0, t0, extra) => {
    const at = new Array(usual.n);
    let t = t0;
    for (let s = s0; s < usual.n - 1 && t < end; s += 1) {
      let next = t + usual.run(s, Math.max(t, now));
      if (s === s0) next = Math.max(next, now + soon) + extra;
      const lead = ahead?.[s + 1] ?? state.last[s + 1];
      if (keepGap && lead > -Infinity) {
        // A long gap means a larger crowd, so the train that ends it is slower.
        const wide = Math.min(3, (next - lead) / usual.headway(now) - 1);
        if (wide > 0) next += stretch * wide * 60;
        next = Math.max(next, lead + sep);
      }
      at[s + 1] = t = next;
    }
    out.push({ ...train, at });
    ahead = ahead ? at.map((x, i) => x ?? ahead[i]) : at;
    if (ahead.length < usual.n) ahead.length = usual.n;
  };
  for (const x of state.trains) follow(x, x.s, x.t, x.id === held ? hold : 0);
  // New trains enter where service starts, which is not the terminal during a part closure.
  const every = usual.headway(now), first = state.last.findIndex((_, s) => served(state, s));
  if (first < 0) return out;
  let start = Math.max(now + 20, state.last[first] + every);
  for (let k = 0; start < end; k += 1, start += every) {
    follow({ id: `next ${k + 1}`, s: -1, t: start, coming: true }, first, start, 0);
    out.at(-1).at[first] = start;
  }
  return out;
}

/* The longest gap at any station from `from` onward that is open after `now`. */
export function longestGap(byStation, last, now, from, n) {
  let longest = 0;
  for (let s = from; s < n - 1; s += 1) {
    let previous = last[s];
    if (!(now - previous < CLOSED)) continue;
    for (const t of [...byStation[s]].sort((a, b) => a - b)) {
      if (t > now + HORIZON) break;
      longest = Math.max(longest, t - previous);
      previous = Math.max(previous, t);
    }
    longest = Math.max(longest, now + HORIZON - previous);
  }
  return longest;
}

export function byStation(projected, n) {
  const at = Array.from({ length: n }, () => []);
  for (const x of projected) x.at.forEach((t, s) => { if (t !== undefined) at[s].push(t); });
  return at;
}

/* How slow the line has been lately. For each pair of stations, the median time over usual
   of the last three trains in 40 minutes; for each train, its own time over usual on its
   last five. Both are capped, so that one long hold is not taken for a slow line. */
export function recentPace(arrivals, now, usual) {
  const runs = Array.from({ length: usual.n - 1 }, () => []), own = new Map(), last = new Map();
  for (const [id, s, t] of arrivals) {
    if (t > now - LAG) break;
    if (t < now - 2400) continue;
    const p = last.get(id);
    if (p && s === p[0] + 1 && t > p[1]) {
      const over = Math.max(-60, Math.min(180, t - p[1] - usual.run(p[0], t)));
      runs[p[0]].push(over);
      if (!own.has(id)) own.set(id, []);
      own.get(id).push(over);
    }
    last.set(id, [s, t]);
  }
  const middle = (v) => { const x = v.slice(-3).sort((a, b) => a - b); return x.length ? x[Math.floor(x.length / 2)] : 0; };
  return {
    stretch: runs.map(middle),
    own: (id) => { const v = (own.get(id) || []).slice(-5); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; },
  };
}

/* What the correction is worked out from, for one train at one station. */
export function clues({ state, usual, pace, delay, index, train, station, at }) {
  const ahead = (at - state.now) / 60, over = Math.max(0, state.now - train.t - usual.run(train.s, state.now)) / 60;
  let slow = 0;
  for (let s = train.s; s < station; s += 1) slow += pace.stretch[s];
  const held = delay ? state.trains.findIndex((x) => x.id === delay.train) : -1;
  const behind = held >= 0 && index > held;
  const reach = delay && train.s <= delay.station && station > delay.station;
  return [
    1, ahead, slow / 60, pace.own(train.id) / 60 * Math.min(10, station - train.s), Math.min(over, 10),
    index === held ? 1 : 0, index === held ? Math.min(delay.over / 60, 15) : 0,
    behind && reach ? Math.min(delay.over / 60, 15) / (index - held) : 0,
    behind && reach ? 1 : 0, reach ? Math.min(delay.gap / 60, 30) : 0,
    held >= 0 && index < held ? ahead : 0,
  ];
}

const dot = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0);

/* The forecast: projected arrivals, moved by what past delays (or, with no delay, ordinary
   service) taught, and kept in order. */
export function forecast(arrivals, now, usual, learned, key) {
  const state = stateAt(arrivals, now, usual), pace = recentPace(arrivals, now, usual);
  const delay = findDelay(state, usual), fix = learned.fix[key][delay ? "delay" : "normal"];
  const trains = project(state, usual, delay ? { hold: 45, held: delay.train, sep: 105, soon: 40 } : { soon: 30 });
  trains.forEach((x, index) => {
    let least = now + 5, slow = 0;
    for (let s = 0; s < usual.n; s += 1) {
      if (x.coming && s && x.at[s - 1] !== undefined) slow += pace.stretch[s - 1];
      if (x.at[s] === undefined) continue;
      const moved = x.coming
        ? x.at[s] + (slow / 60) * fix[2]
        : x.at[s] + dot(clues({ state, usual, pace, delay, index, train: x, station: s, at: x.at[s] }), fix);
      x.at[s] = least = Math.max(least, moved);
      least += 20;
    }
  });
  const result = { state, delay, trains };
  if (delay) {
    const raw = longestGap(byStation(trains, usual.n), state.last, now, delay.station + 1, usual.n);
    result.longestGap = Math.max(delay.gap, dot(gapClues(raw, delay, usual, state), learned.gap));
  }
  return result;
}

export function gapClues(raw, delay, usual, { now, last }) {
  const open = last.slice(delay.station + 1, usual.n - 1).map((t) => now - t).filter((t) => t < CLOSED);
  return [60, raw, delay.gap, Math.min(delay.over, 1200), usual.headway(now), Math.max(0, ...open)];
}
