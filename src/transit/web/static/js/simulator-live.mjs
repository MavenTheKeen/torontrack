// Live trains for the Line 1 simulator: reads /api/lines/1, places its trains between
// refreshes, and decides whether the data can be shown and branched from. No drawing.
//
// The TTC publishes no train positions for Line 1. Every position here is an estimate from
// predicted arrivals (transit.web.queries.train_positions).
export const POLL_S = 20;
export const STALE_S = 120; // As PREDICTIONS_STALE on the server.
const GONE_S = 900; // Trains this old are no longer shown, even as they were.
const FEW_TRAINS = 0.35; // Fewer than this share of the usual trains is missing data.
const EDGE_S = 3600; // After the first and before the last train, few trains are normal.

const zone = { timeZone: "America/Toronto" };
const parts = new Intl.DateTimeFormat("en-CA", { ...zone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const dayOf = new Intl.DateTimeFormat("en-CA", { ...zone, year: "numeric", month: "2-digit", day: "2-digit" });
const HOLIDAYS = new Set(["01-01", "07-01", "12-25", "12-26"]);

// Seconds into the service day, which runs to 4 a.m.: 25 hours is 1 a.m.
export function serviceSeconds(epoch) {
  const [h, m, s] = parts.format(new Date(epoch * 1000)).split(":").map(Number);
  return (h < 4 ? h + 24 : h) * 3600 + m * 60 + s;
}
export const serviceDay = (epoch) => dayOf.format(new Date((epoch - 4 * 3600) * 1000)).slice(0, 10);

// Weekdays, Saturdays, and Sundays with the fixed-date holidays, which run Sunday service.
export function dayKind(day) {
  if (HOLIDAYS.has(day.slice(5))) return "sunday";
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
  return weekday === 0 ? "sunday" : weekday === 6 ? "saturday" : "weekday";
}

// The last day before `day` with the same kind of service, holidays skipped.
export function lastDayLike(day, kind = dayKind(day)) {
  const date = new Date(`${day}T12:00:00Z`);
  const text = () => date.toISOString().slice(0, 10);
  do date.setUTCDate(date.getUTCDate() - 1);
  while (HOLIDAYS.has(text().slice(5)) || dayKind(text()) !== kind);
  return text();
}

// A response as trains. The feed lists some trains under several numbers with the same
// place and arrival: those are one train. `ready` counts trains waiting to start.
export function readLive(data) {
  const seen = new Set();
  const trains = [];
  const ready = [0, 0];
  for (const t of data.trains || []) {
    const arrives = Date.parse(t.arrives_at) / 1000;
    const key = [t.direction_id, t.from_index, t.next_index, t.position, Math.round(arrives)].join();
    if (seen.has(key) || t.scheduled || !Number.isFinite(arrives)) continue;
    seen.add(key);
    if (!t.in_service) ready[t.direction_id] += 1;
    else trains.push({ id: t.train_id, d: t.direction_id, from: t.from_index, next: t.next_index, arrives, segment: t.segment_seconds });
  }
  return {
    at: Date.parse(data.generated_at) / 1000,
    asOf: Date.parse(data.predictions_as_of?.as_of) / 1000,
    status: data.status || {}, trains, ready,
  };
}

// Where a train is at a moment: it leaves its last station in time to reach the next as
// predicted, then stands there until newer data says otherwise. `at` is the stop it stands
// at, `leaves` how long until it goes.
export function placeTrain(line, train, now) {
  const { d } = train;
  const next = line.stopOf(d, train.next);
  if (train.from === null || train.from === undefined || !train.segment) return { pos: line.stops[d][next], at: next, leaves: 0 };
  const from = line.stopOf(d, train.from);
  const share = 1 - (train.arrives - now) / train.segment;
  if (share <= 0) return { pos: line.stops[d][from], at: from, leaves: -share * train.segment };
  if (share >= 1) return { pos: line.stops[d][next], at: next, leaves: 0 };
  return { pos: line.stops[d][from] + share * (line.stops[d][next] - line.stops[d][from]), at: null, leaves: 0 };
}

// The service hours from /api/last-trains: the first and last departure of a day (epoch
// seconds), and where the first one leaves from.
export function serviceSpan(lastTrains, line = "1") {
  let first = null, last = null;
  for (const [key, trains] of Object.entries(lastTrains.stations || {})) {
    for (const t of trains) {
      if (t.line !== line) continue;
      const a = Date.parse(t.first) / 1000, b = Date.parse(t.last) / 1000;
      if (!first || a < first.at) first = { at: a, key };
      if (!last || b > last.at) last = { at: b, key };
    }
  }
  return first && { first, last };
}

// What the page can do with the data: `show` the trains, `frozen` where they were, and
// `branch` a what-if from them. States: ok, part, stale, missing, closed.
export function judge({ line, live, now, span = null }) {
  const closed = span && (now < span.first.at || now > span.last.at + 600);
  if (closed) return { state: "closed", show: false, frozen: false, branch: false };
  if (!live || !Number.isFinite(live.asOf)) return { state: "missing", show: false, frozen: false, branch: false };
  const age = Math.max(0, now - live.asOf);
  if (age > GONE_S) return { state: "missing", show: false, frozen: false, branch: false, age };
  if (age > STALE_S) return { state: "stale", show: true, frozen: true, branch: false, age };
  const t = serviceSeconds(now);
  const usual = (line.calibration.trip[0] + line.calibration.trip[1]) / line.headwayAt(t);
  const edge = span && (now < span.first.at + EDGE_S * 1.5 || now > span.last.at - EDGE_S);
  const part = ["no_service", "reduced_service"].includes(live.status.status);
  if (!live.trains.length || (!edge && !part && live.trains.length < usual * FEW_TRAINS)) {
    return { state: "missing", show: false, frozen: false, branch: false, age };
  }
  // The model runs trains from end to end; it cannot turn them back short of a closure.
  return { state: part ? "part" : "ok", show: true, frozen: false, branch: !part, age };
}

// Arrivals of /api/replay as the simulator's log, on the service-day clock.
export function replayLog(line, replays, idOf, until = Infinity) {
  const log = [];
  for (const replay of replays) {
    for (const train of replay.trains) {
      for (const [station, time] of train.arrivals) {
        if (time <= until) log.push({ t: serviceSeconds(time), d: replay.direction, id: idOf(train.id), k: line.stopOf(replay.direction, station) });
      }
    }
  }
  return log.sort((a, b) => a.t - b.t);
}
