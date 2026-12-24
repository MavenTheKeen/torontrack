// Run in the page by subway_forecast.py. For one day: finds each delay as it would have been
// seen, forecasts from what was known then, and compares with what followed.
(day, kind, data, mode) => {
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
}
