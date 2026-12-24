/* Trips on Lines 1 and 2: the ways to go, when each would arrive by the forecast, and when
   to leave. No drawing and no network; tested by scripts/subway_trips.py. */

import { dayKind, forecast, served, usualTimes } from "./subway-forecast.mjs";

export const LINES = ["1", "2"];
/* Seconds from one platform to the other: assumed, not measured. */
export const TRANSFERS = { "bloor-yonge": 120, "st-george": 90, spadina: 240 };
const DOORS = 15; // A train can still be caught this long after it arrives.
const PATIENCE = 20 * 60; // Ways that usually take this much longer are not offered.

/* `stations` holds each line's station keys in order; `arrivals` the measured arrivals by line
   and direction ("10" is Line 1, direction 0); `learned` the file of learned times. */
export function createTrips({ stations, arrivals, now, date, kind = dayKind(date), learned }) {
  const usual = {}, ahead = {};
  for (const line of LINES) for (const direction of "01") {
    const key = line + direction;
    usual[key] = usualTimes(learned, line, direction, kind);
    ahead[key] = forecast(arrivals[key], now, usual[key], learned, key);
  }
  const index = (key, station) => {
    const i = stations[key[0]].indexOf(station);
    return i < 0 ? -1 : key[1] === "0" ? i : usual[key].n - 1 - i;
  };
  const rideTime = (leg, t) => {
    let total = 0;
    for (let s = leg.a; s < leg.b; s += 1) total += usual[leg.key].run(s, t + total);
    return total;
  };
  const leg = (line, from, to) => {
    const a = stations[line].indexOf(from), b = stations[line].indexOf(to);
    if (a < 0 || b < 0 || a === b) return null;
    const key = line + (b > a ? "0" : "1");
    return { key, from, to, a: index(key, from), b: index(key, to) };
  };

  /* Every way with at most two changes, the usually quickest first. None if a station has had
     no train lately: a closure, or before the first train. */
  function ways(from, to) {
    const found = [], places = Object.keys(TRANSFERS);
    const add = (...legs) => {
      if (legs.some((x) => !x || !served(ahead[x.key].state, x.a) || !served(ahead[x.key].state, x.b))) return;
      // Not back over the same line the way it came.
      if (legs.length === 3 && legs[0].key === legs[2].key && legs[2].a < legs[0].b) return;
      // Line 2 is straight: going back along it never helps.
      if (legs.length === 3 && legs[0].key[0] === "2" && legs[0].key !== legs[2].key) return;
      const name = legs.map((x) => `${x.key}:${x.from}:${x.to}`).join(" ");
      if (!found.some((w) => w.name === name)) found.push({ name, legs });
    };
    for (const line of LINES) {
      const other = line === "1" ? "2" : "1";
      add(leg(line, from, to));
      for (const x of places) {
        add(leg(line, from, x), leg(other, x, to));
        for (const y of places) if (x !== y) add(leg(line, from, x), leg(other, x, y), leg(line, y, to));
      }
    }
    for (const w of found) w.usual = usually(w, now);
    found.sort((a, b) => a.usual - b.usual);
    return found.filter((w) => w.usual <= found[0].usual + PATIENCE);
  }
  function usually(way, t) {
    let total = 0;
    way.legs.forEach((x, i) => {
      if (i) total += TRANSFERS[x.from];
      total += usual[x.key].headway(t) / 2 + rideTime(x, t + total);
    });
    return total;
  }

  /* The time at each station of a leg, for drawing the ride. */
  function stopsOf(x, train, board, arrive) {
    const whole = rideTime(x, board), stops = [];
    for (let s = x.a, spent = 0; s <= x.b; s += 1) {
      const guess = board + (whole ? spent / whole : 1) * (arrive - board);
      stops.push([s, s === x.a ? board : s === x.b ? arrive : Math.max(stops.at(-1)[1], Math.min(arrive, train?.at[s] ?? guess))]);
      if (s < x.b) spent += usual[x.key].run(s, board + spent);
    }
    return stops;
  }

  /* A trip under way, with newer times for the train being ridden or waited for and for what
     follows. What has already happened stays as it was. */
  function follow(trip) {
    const legs = [];
    let t = trip.leave;
    for (const [i, x] of trip.legs.entries()) {
      if (i) t += TRANSFERS[x.from];
      if (x.arrive <= now) { legs.push(x); t = x.arrive; continue; }
      const train = ahead[x.key].trains.find((v) => v.id === x.train && !v.coming);
      const boarded = x.board <= now;
      if (!boarded && !(train && train.at[x.a] + DOORS >= t)) {
        // Not this train any more: the next one from here on.
        const rest = ride({ legs: trip.way.legs.slice(i) }, Math.max(t, now));
        legs.push(...rest.legs);
        t = rest.arrive;
        break;
      }
      const board = boarded ? x.board : Math.max(t, train.at[x.a]);
      const arrive = Math.max(now, board + 30, train?.at[x.b] ?? x.arrive);
      const stops = x.stops.map(([s, at]) => [s, at <= now ? at : Math.min(arrive, train?.at[s] ?? at)]);
      stops[stops.length - 1][1] = arrive;
      for (let k = 1; k < stops.length; k += 1) stops[k][1] = Math.max(stops[k][1], stops[k - 1][1]);
      legs.push({ ...x, board, arrive, stops });
      t = arrive;
    }
    const shift = t - trip.arrive;
    return { ...trip, legs, arrive: t, early: Math.max(now, trip.early + shift), late: Math.max(t, trip.late + shift) };
  }

  /* A trip on `way` for a rider on the platform at `leave`. */
  function ride(way, leave) {
    let t = leave;
    const legs = way.legs.map((x, i) => {
      if (i) t += TRANSFERS[x.from];
      const ready = t;
      const trains = ahead[x.key].trains.filter((v) => v.at[x.a] !== undefined && v.at[x.a] + DOORS >= t);
      trains.sort((p, q) => p.at[x.a] - q.at[x.a]);
      const train = trains[0];
      const board = train ? Math.max(t, train.at[x.a]) : t + usual[x.key].headway(t) / 2;
      const off = train?.at[x.b] ?? board + rideTime(x, board);
      t = Math.max(off, board + 30);
      return { ...x, ready, board, arrive: t, stops: stopsOf(x, train, board, t), train: train?.id ?? null, coming: Boolean(train?.coming) };
    });
    const minutes = (t - leave) / 60, slow = way.legs.some((x) => ahead[x.key].delay);
    const spread = learned.range?.[slow ? "delay" : "normal"][Math.min(3, Math.floor(minutes / 15))] ?? [0, 0];
    const between = way.legs.reduce((sum, x) => sum + usual[x.key].headway(leave), 0);
    const facts = [60, t - leave, between, leave - now, slow ? 60 : 0];
    const safe = learned.safe ? Math.max(spread[1] / 2, learned.safe.reduce((sum, c, i) => sum + c * facts[i], 0)) : spread[1];
    const wait = legs[0].board - leave;
    const waits = learned.wait?.[slow ? "delay" : "normal"][wait < 120 ? 0 : wait < 300 ? 1 : 2] ?? [0, 0];
    return {
      way, leave, legs, arrive: t, wait, slow,
      early: Math.max(t + spread[0], leave + 60), late: t + spread[1], safe: t + safe, facts,
      waitRange: [Math.max(0, wait + waits[0]), Math.max(0, wait + waits[1])],
    };
  }

  /* The usual way, and another only if it is forecast to be clearly quicker. Neither this
     choice nor leaveBy() passed its test (docs/forecaster.md), so the page uses `usual` only. */
  function advise(from, to, leave = now) {
    const all = ways(from, to).map((w) => ride(w, leave));
    if (!all.length) return null;
    // Judged only on trains already running: one still to set out is too uncertain.
    const sure = (r) => r.legs.every((x) => x.train && !x.coming);
    const others = sure(all[0]) ? all.filter(sure) : [all[0]];
    const best = others.reduce((a, b) => (b.arrive < a.arrive ? b : a));
    const gain = all[0].arrive - best.arrive, change = gain >= (learned.worthIt ?? Infinity);
    return { usual: all[0], trip: change ? best : all[0], best, gain, change, all };
  }

  /* The latest time to leave and still arrive by `deadline` nine times in ten; null if it is
     already too late for that. `safe` leaves more room than the shown range. */
  function leaveBy(from, to, deadline) {
    for (let leave = deadline - 60; leave >= now; leave -= 60) {
      const plan = advise(from, to, leave);
      if (plan && plan.trip.safe <= deadline) return { leave, ...plan };
    }
    return null;
  }
  return { ahead, usual, ways, ride, follow, advise, leaveBy, rideTime, now, kind };
}

/* Where the rider is at time `t`: at a station (`s` whole), between two, or changing. */
export function riderAt(trip, t) {
  for (const [i, x] of trip.legs.entries()) {
    if (t < x.board) return { leg: i, key: x.key, s: x.a, doing: i && t < x.ready ? "changing" : "waiting" };
    if (t < x.arrive) {
      const k = x.stops.findIndex(([, at]) => at > t), [s0, t0] = x.stops[Math.max(0, k - 1)], [s1, t1] = x.stops[Math.max(0, k)];
      return { leg: i, key: x.key, s: s0 + (s1 - s0) * (t1 > t0 ? (t - t0) / (t1 - t0) : 1), doing: "riding" };
    }
  }
  const last = trip.legs.at(-1);
  return { leg: trip.legs.length - 1, key: last.key, s: last.b, doing: "arrived" };
}
