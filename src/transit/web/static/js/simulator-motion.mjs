// How Live's trains are drawn between and across refreshes. No drawing, no reading of data.
//
// An estimate (readLive's trains, placeTrain) says where a train should be. It is a target:
// each train keeps its own drawn position and speed, and runs so as to reach its next
// station when the newest prediction says. Predictions slip, so an estimate can move back;
// the drawn train then slows down or waits, and never runs backwards.
import { placeTrain } from "./simulator-live.mjs";

const ACCEL = 1.0, BRAKE = 1.2; // m/s²
export const TOP_SPEED = 22; // m/s, about 80 km/h, as in the model.
export const FAR = 1.5; // Stations between drawn and estimated beyond which a train is moved.
const FADE_S = 0.6; // Fading out, and again fading in.
const REST_S = 12; // A train on its way to a stop aims to be there this long before it leaves.
const RENAMED_M = 400; // A new number this close to a vanished one is the same train.
const LONG_S = 5; // After a longer pause (a hidden page) nobody saw the trains: start afresh.
const TICK_S = 0.25;

// A position as a number of stations from the start, so that "far" means the same downtown
// and in the suburbs.
export function inStations(stops, pos) {
  const k = Math.min(stops.length - 2, Math.max(0, stops.findIndex((m) => m > pos) - 1));
  if (pos >= stops[stops.length - 1]) return stops.length - 1;
  return k + (pos - stops[k]) / (stops[k + 1] - stops[k]);
}

// Where a train is bound: its next station by the predicted time, or, while the data has it
// waiting at the station before, that one first.
export function goalOf(line, data, now, pos) {
  const { d } = data;
  const next = line.stopOf(d, data.next);
  if (data.from === null || data.from === undefined || !data.segment) return { stop: next, by: now };
  const from = line.stopOf(d, data.from), leaves = data.arrives - data.segment;
  if (now < leaves && pos <= line.stops[d][from] + 1) return { stop: from, by: leaves - REST_S };
  return { stop: next, by: data.arrives };
}

// The speed to hold now so as to cover `left` metres in `time` seconds and stop there,
// starting at speed `v`.
export function paceFor(left, time, v) {
  if (time <= 0) return TOP_SPEED;
  const reach = ACCEL * time + v;
  const root = reach * reach - 4 * (ACCEL * left + (v * v) / 2);
  if (root <= 0) return TOP_SPEED;
  const faster = (reach - Math.sqrt(root)) / 2;
  if (faster >= v) return Math.min(TOP_SPEED, faster);
  const slowing = time - v / ACCEL;
  return slowing <= 0 ? v : Math.min(TOP_SPEED, Math.max(0, (left - (v * v) / (2 * ACCEL)) / slowing));
}

export function createMotion() {
  const trains = new Map(); // By the page's own number for the train, kept if the TTC renames it.
  const leaving = []; // Trains no longer in the data, fading out where they were.
  let clock = null;

  function put(line, train, now) {
    const place = placeTrain(line, train.data, now);
    Object.assign(train, { pos: place.pos, v: 0, at: place.at, leaves: place.leaves, moving: false });
    // One already under way is drawn at its pace, not started from rest.
    if (place.at === null) {
      const goal = goalOf(line, train.data, now, place.pos);
      train.v = Math.min(TOP_SPEED, (line.stops[train.d][goal.stop] - place.pos) / Math.max(1, goal.by - now));
    }
  }

  // The newest estimates. `idOf` numbers a train by its name in the data.
  function accept(line, estimates, now, idOf) {
    const fresh = new Map(estimates.map((data) => [idOf(data.id), data]));
    const known = new Map([...trains.values()].map((t) => [t.name, t]));
    const kept = new Set(), strangers = [];
    for (const [name, data] of fresh) {
      const train = known.get(name);
      if (train && train.d === data.d) { train.data = data; kept.add(train.id); } else strangers.push([name, data]);
    }
    for (const [name, data] of strangers) {
      const { pos } = placeTrain(line, data, now);
      let same = null, near = RENAMED_M;
      for (const t of trains.values()) {
        const off = Math.abs(t.pos - pos);
        if (t.d === data.d && !kept.has(t.id) && off < near) { same = t; near = off; }
      }
      if (same) { Object.assign(same, { name, data }); kept.add(same.id); continue; }
      // A number is only used again for the same train, or once its old train is gone.
      let id = name;
      while (trains.has(id)) id -= 100000;
      const train = { id, name, d: data.d, data, fade: 0, moving: false, placed: 0 }; // `placed` counts the times it was moved.
      put(line, train, now);
      trains.set(id, train);
      kept.add(id);
    }
    for (const [id, train] of trains) {
      if (kept.has(id)) continue;
      trains.delete(id);
      leaving.push(train);
    }
  }

  function run(line, train, now, dt) {
    const stops = line.stops[train.d];
    const place = placeTrain(line, train.data, now);
    train.leaves = place.leaves;
    if (Math.abs(inStations(stops, place.pos) - inStations(stops, train.pos)) > FAR) train.moving = true;
    if (train.moving) {
      train.fade = Math.max(0, train.fade - dt / FADE_S);
      train.v = 0;
      if (train.fade === 0) { put(line, train, now); train.placed += 1; }
      return;
    }
    train.fade = Math.min(1, train.fade + dt / FADE_S);
    const goal = goalOf(line, train.data, now, train.pos);
    const left = stops[goal.stop] - train.pos;
    if (Math.abs(left) < 0.5 && train.v < 1.5) {
      Object.assign(train, { pos: Math.max(train.pos, stops[goal.stop]), v: 0, at: goal.stop });
      return;
    }
    // Ahead of its estimate: it brakes and waits there.
    const wanted = left <= 0 ? 0 : paceFor(left, goal.by - now, train.v);
    let v = Math.min(train.v + ACCEL * dt, Math.max(train.v - BRAKE * dt, wanted));
    if (left > 0) v = Math.min(v, Math.sqrt(2 * ACCEL * left));
    const pos = train.pos + v * dt;
    train.v = v;
    train.pos = Math.min(line.length, left > 0 ? Math.min(stops[goal.stop], pos) : pos);
    if (v > 0) train.at = null;
  }

  return {
    accept,
    // Moves every train to `now`. With stale data `frozen` holds them all where they are.
    advance(line, now, { frozen = false } = {}) {
      const passed = clock === null ? 0 : now - clock;
      clock = now;
      if (passed < 0) return;
      if (passed > LONG_S) {
        leaving.length = 0;
        if (!frozen) for (const train of trains.values()) { put(line, train, now); train.fade = 1; }
        return;
      }
      if (frozen) {
        for (const train of trains.values()) Object.assign(train, { v: 0, fade: 1, moving: false });
        leaving.length = 0;
        return;
      }
      const ticks = Math.max(1, Math.ceil(passed / TICK_S)), dt = passed / ticks;
      for (let i = 1; i <= ticks; i++) for (const train of trains.values()) run(line, train, now - passed + i * dt, dt);
      for (const train of leaving) train.fade -= passed / FADE_S;
      for (let i = leaving.length - 1; i >= 0; i--) if (leaving[i].fade <= 0) leaving.splice(i, 1);
    },
    trains: () => [...trains.values()],
    leaving: () => leaving,
    get: (id) => trains.get(id),
    clear() { trains.clear(); leaving.length = 0; clock = null; },
  };
}

// What to say about a train being followed: the station it stands at or runs to next, and
// the seconds until it leaves or arrives by the newest prediction.
export function nextStop(line, train, now) {
  const { d, data } = train;
  const goal = goalOf(line, data, now, train.pos);
  if (train.at !== null && train.at !== undefined) {
    const next = train.at < line.n - 1 ? train.at + 1 : null;
    // Its departure is known only while the data has it waiting there.
    const waits = goal.stop === train.at && data.next !== undefined && line.stopOf(d, data.next) === next;
    return { standing: true, station: line.stationOf(d, train.at), next: next === null ? null : line.stationOf(d, next), seconds: waits ? Math.max(0, data.arrives - now) : null };
  }
  const ahead = line.stops[d].findIndex((m) => m > train.pos);
  const stop = ahead < 0 ? line.n - 1 : ahead;
  // A train running late to its last stop has no predicted time for that one any more.
  return { standing: false, station: line.stationOf(d, stop), next: null, seconds: stop === line.stopOf(d, data.next) ? Math.max(0, data.arrives - now) : null };
}
