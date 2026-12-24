// Run in the page by subway_trips.py. For one day: sends riders from random stations at random
// times, and compares the forecast and the planner's rules with the trains that ran.
(day, kind, data, mode) => {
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
}
