// The simulator's model of Lines 1 and 2 (#/simulator): trains, riders and delays, with no drawing
// and no network, so tests can run it on its own (tests/test_simulator.py).
//
// Measured, from this site's own data: the track and station positions (/api/map), and the
// headways and station-to-station times (/api/replay, through `calibrate`). Everything
// about riders, and what a delay does, is simulated from the assumptions below.
//
// Directions: 0 runs in the order of the station list (Finch to Vaughan), 1 the other way.
// A "stop" k counts along a direction, a "station" i along the list, so k = i for 0.

export const STEP = 1; // Simulated seconds per step.
export const DAY_START = 6 * 3600;
export const DAY_END = 25.5 * 3600; // 1:30 a.m.
export const CAPACITY = 1100; // Riders on a full six-car train (assumed).
export const TRAIN_LENGTH_M = 138;

const ACCEL = 1.0; // m/s², starting and braking.
const TOP_SPEED = 22; // m/s, about 80 km/h.
const SEPARATION_M = 300; // Front to front: a train and its stopping margin.
const LAYOVER_S = 150; // Least time to change ends at a terminal.
const FLEET_SLACK_S = 240; // Spare time in the round trip, as schedules have.
const DWELL_BASE_S = 15;
const DWELL_MAX_S = 75;
const DOOR_FLOW = 30; // Riders a second through all of a train's doors.
const LOG_S = 5400;
const RIDE_DECAY_M = 9000; // How quickly longer rides get rarer.

// Typical headways in minutes by hour, used only when no replay could be loaded.
const TYPICAL_HEADWAY = { 5: 5.5, 6: 4, 7: 2.9, 8: 2.75, 9: 2.75, 10: 3.2, 11: 4, 12: 4.2, 13: 4, 14: 4.2, 15: 4, 16: 3.5, 17: 2.8, 18: 2.75, 19: 3.2, 20: 4.2, 21: 4.8, 22: 6, 23: 6.2, 24: 6, 25: 6 };

// Relative pull of each station, [homes, jobs and places to go]: assumptions, not counts.
const PULL = {
  finch: [10, 3], "north-york-centre": [4, 4], "sheppard-yonge": [8, 4], "york-mills": [4, 2],
  lawrence: [4, 2], eglinton: [9, 6], davisville: [4, 2], "st-clair": [4, 3], summerhill: [1.5, 1],
  rosedale: [1.5, 1], "bloor-yonge": [15, 13], wellesley: [4, 3], college: [4, 6], tmu: [4, 10],
  queen: [2, 9], king: [2, 12], union: [13, 15], "st-andrew": [2, 11], osgoode: [1.5, 5],
  "st-patrick": [2, 6], "queens-park": [2, 7], museum: [1, 2], "st-george": [9, 10],
  spadina: [4, 3], dupont: [3, 1.5], "st-clair-west": [5, 2], cedarvale: [6, 2], glencairn: [1.5, 0.7],
  "lawrence-west": [4, 1.5], yorkdale: [4, 3], wilson: [6, 2], "sheppard-west": [5, 1.5],
  "downsview-park": [1.5, 0.7], "finch-west": [5, 1.5], "york-university": [2, 6],
  "pioneer-village": [3, 1], "highway-407": [2, 0.5], "vaughan-metropolitan-centre": [8, 2],
  kipling: [9, 3], islington: [6, 3], "royal-york": [3, 1.5], "old-mill": [1.5, 0.7], jane: [3, 1],
  runnymede: [3.5, 1.5], "high-park": [2.5, 1], keele: [3, 1], "dundas-west": [5, 3], lansdowne: [4, 1.5],
  dufferin: [5, 3], ossington: [4, 2], christie: [2.5, 1.5], bathurst: [4, 3], bay: [3, 9],
  sherbourne: [4, 3], "castle-frank": [1.5, 0.7], broadview: [5, 2], chester: [1.5, 1], pape: [5, 2],
  donlands: [2.5, 1], greenwood: [2, 1], coxwell: [4, 2], woodbine: [3, 1.5], "main-street": [5, 1.5],
  "victoria-park": [6, 1.5], warden: [6, 1.5], kennedy: [11, 3],
};
// Riders on each line against Line 1: Line 2 carries a little over half as many (assumed).
const SHARE = { 1: 1, 2: 0.55 };
// Riders starting a trip per hour, and how far the flow leans from homes to jobs (1) or
// back (0), by hour of the day; straight lines in between.
const RIDERS = [[5, 4000], [6, 16000], [7, 42000], [8, 58000], [9, 44000], [10, 29000], [12, 30000], [14, 34000], [15, 42000], [16, 54000], [17, 60000], [18, 48000], [19, 32000], [21, 21000], [23, 14000], [25, 5000], [26, 3000]];
const LEAN = [[5, 0.95], [8.5, 0.9], [10, 0.65], [13, 0.5], [15.5, 0.25], [17.5, 0.12], [20, 0.25], [26, 0.2]];

// What can go wrong. `both` stops or slows the two directions; `slow` leaves trains moving
// at that share of their speed for `span` stations either side.
export const INCIDENTS = {
  medical: { name: "Medical emergency", minutes: 10, both: false, text: "A train is held at the platform until help arrives." },
  doors: { name: "Door problem", minutes: 4, both: false, text: "A train cannot leave until its doors close." },
  signals: { name: "Signal problem", minutes: 20, both: true, slow: 0.25, span: 3, text: "Trains crawl in both directions for three stations either side." },
  emergency: { name: "Emergency on the track", minutes: 20, both: true, text: "Power is cut: nothing passes the station either way." },
};

// Riders waiting on one platform, from quiet to packed. The top step is around two riders
// a square metre on a 150 m platform.
export const CROWD_LEVELS = [
  { name: "Quiet", upTo: 120 },
  { name: "Busy", upTo: 300 },
  { name: "Crowded", upTo: 650 },
  { name: "Packed", upTo: Infinity },
];
export const crowdLevel = (riders) => CROWD_LEVELS.findIndex((l) => riders < l.upTo);

function interpolate(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i];
    if (x <= x1) {
      const [x0, y0] = points[i - 1];
      return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return points[points.length - 1][1];
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const sum = (values) => values.reduce((a, b) => a + b, 0);

// Shortest time between two stops that far apart, start and stop included.
export function shortestRun(metres) {
  const reach = (TOP_SPEED * TOP_SPEED) / ACCEL;
  return metres <= reach ? 2 * Math.sqrt(metres / ACCEL) : metres / TOP_SPEED + TOP_SPEED / ACCEL;
}

// Cruising speed that covers the distance in the time, start and stop included.
function cruiseSpeed(metres, seconds) {
  const root = (ACCEL * seconds) ** 2 - 4 * ACCEL * metres;
  return Math.min(TOP_SPEED, root <= 0 ? Math.sqrt(ACCEL * metres) : (ACCEL * seconds - Math.sqrt(root)) / 2);
}

// Headways by hour and station-to-station times from /api/replay responses: medians, so a
// few held trains or missed arrivals do not set the pace.
export function calibrate(replays, measures) {
  const n = measures.length;
  const runs = [0, 1].map(() => Array.from({ length: n - 1 }, () => []));
  const gaps = new Map();
  let arrivals = 0;
  for (const replay of replays) {
    const start = Date.parse(replay.start) / 1000;
    // The window's first hour as a service day counts them: 25 is 1 a.m.
    const first = Number(replay.start.slice(11, 13)) + (replay.start.slice(0, 10) > replay.day ? 24 : 0);
    const at = new Map();
    for (const train of replay.trains) {
      train.arrivals.forEach(([station, time], j) => {
        arrivals += 1;
        if (!at.has(station)) at.set(station, []);
        at.get(station).push(time);
        const next = train.arrivals[j + 1];
        if (!next) return;
        const took = next[1] - time;
        const step = replay.direction ? -1 : 1;
        const k = replay.direction ? n - 1 - station : station;
        if (next[0] - station === step && took > 20 && took < 900 && runs[replay.direction][k]) runs[replay.direction][k].push(took);
      });
    }
    for (const times of at.values()) {
      times.sort((a, b) => a - b);
      for (let j = 1; j < times.length; j++) {
        const gap = times[j] - times[j - 1];
        if (gap < 45 || gap > 3600) continue; // One train under two labels, or a break in service.
        const hour = first + Math.floor((times[j - 1] - start) / 3600);
        if (!gaps.has(hour)) gaps.set(hour, []);
        gaps.get(hour).push(gap);
      }
    }
  }
  const MIN_SAMPLES = 5;
  let measuredRuns = 0;
  const run = runs.map((byStop, d) => byStop.map((took, k) => {
    const i = d ? n - 2 - k : k;
    if (took.length >= MIN_SAMPLES) {
      measuredRuns += 1;
      return median(took);
    }
    return shortestRun(measures[i + 1] - measures[i]) * 1.25 + 28;
  }));
  const headway = {};
  const measuredHours = [];
  for (const [hour, typical] of Object.entries(TYPICAL_HEADWAY)) {
    const seen = gaps.get(Number(hour)) || [];
    if (seen.length >= 40) measuredHours.push(Number(hour));
    headway[hour] = seen.length >= 40 ? Math.max(90, median(seen)) : typical * 60;
  }
  return { run, headway, measuredHours, arrivals, runsMeasured: measuredRuns / (2 * (n - 1)), trip: run.map(sum) };
}

export function makeLine({ id = "1", stations, measures, calibration }) {
  const n = stations.length;
  const length = measures[n - 1] - measures[0];
  const stops = [
    measures.map((m) => m - measures[0]),
    [...measures].reverse().map((m) => measures[n - 1] - m),
  ];
  const hours = Object.entries(calibration.headway).map(([h, s]) => [Number(h) + 0.5, s]).sort((a, b) => a[0] - b[0]);
  const line = {
    id, stations, n, length, stops, calibration,
    headwayAt: (t) => interpolate(hours, t / 3600),
    stationOf: (d, k) => (d ? n - 1 - k : k),
    stopOf: (d, i) => (d ? n - 1 - i : i),
  };
  const flows = new Map();
  line.flowsAt = (t) => {
    const slot = Math.round(t / 600);
    if (!flows.has(slot)) flows.set(slot, riderFlows(line, slot / 6));
    return flows.get(slot);
  };
  // Stops take a usual time within each measured run; the rest is spent moving.
  const usual = line.flowsAt(13 * 3600);
  line.moving = [0, 1].map((d) => calibration.run[d].map((seconds, k) => {
    const dwell = Math.min(DWELL_MAX_S, DWELL_BASE_S + (usual.through[d][k] / 3600) * 200 / DOOR_FLOW);
    return Math.max(shortestRun(stops[d][k + 1] - stops[d][k]), seconds - dwell);
  }));
  line.cruise = [0, 1].map((d) => line.moving[d].map((seconds, k) => cruiseSpeed(stops[d][k + 1] - stops[d][k], seconds)));
  line.roundTrip = calibration.trip[0] + calibration.trip[1] + 2 * LAYOVER_S + FLEET_SLACK_S;
  line.fleetFor = (headway) => Math.ceil(line.roundTrip / headway);
  // Usual running time from the start of the line to a point along it.
  const reached = calibration.run.map((run) => run.reduce((all, s) => [...all, all[all.length - 1] + s], [0]));
  line.timeAt = (d, pos) => interpolate(stops[d].map((m, k) => [m, reached[d][k]]), pos);
  return line;
}

// Riders an hour at each platform and the share of a train that gets off at each stop, for
// one time of day: trips start by the pull of homes or jobs, end by the other, and long
// rides are rarer.
function riderFlows(line, hour) {
  const { n, stations } = line;
  const lean = interpolate(LEAN, hour);
  const pull = stations.map((s) => PULL[s.key] || [2, 2]);
  const from = pull.map(([home, work]) => lean * home + (1 - lean) * work);
  const to = pull.map(([home, work]) => (1 - lean) * home + lean * work);
  const scale = (interpolate(RIDERS, hour) * (SHARE[line.id] ?? 1)) / sum(from);
  const at = line.stops[0];
  const board = [new Float64Array(n), new Float64Array(n)];
  const off = [new Float64Array(n), new Float64Array(n)];
  for (let i = 0; i < n; i++) {
    const want = at.map((m, j) => (j === i ? 0 : to[j] * Math.exp(-Math.abs(m - at[i]) / RIDE_DECAY_M)));
    const all = sum(want);
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const riders = (from[i] * scale * want[j]) / all;
      const d = j > i ? 0 : 1;
      board[d][line.stopOf(d, i)] += riders;
      off[d][line.stopOf(d, j)] += riders;
    }
  }
  const alight = off.map((left, d) => {
    let aboard = 0;
    return Array.from(left, (riders, k) => {
      const share = aboard > 0 ? Math.min(1, riders / aboard) : 0;
      aboard += board[d][k] - riders;
      return share;
    });
  });
  return { board, alight, through: board.map((b, d) => Array.from(b, (x, k) => x + off[d][k])) };
}

// The same train at the same stop always gets the same small variation, so a run with a
// delay and its twin without one differ only by the delay.
function variation(id, k) {
  let h = (id * 374761393 + k * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function createSim(line, { time = 8 * 3600, headway = null, warmup = true } = {}) {
  const sim = {
    t: time, headway, // A set headway in seconds, or null to follow the measured day.
    trains: [[], []], // Front train first.
    pool: [[], []], // Times at which trains at each terminal are ready to leave.
    due: [time, time],
    started: [0, 0],
    waiting: [new Float64Array(line.n), new Float64Array(line.n)],
    last: [new Float64Array(line.n).fill(-1), new Float64Array(line.n).fill(-1)],
    incidents: [],
    log: [],
    waitSeconds: 0, // Rider-seconds spent on platforms.
    leftBehind: 0,
    trips: [[], []],
  };
  if (!warmup) return sim;
  // Start with trains spread along the line, then let it settle, so the first thing a
  // visitor sees is a normal service.
  const settle = 2400;
  sim.t = time - settle;
  sim.due = [sim.t, sim.t];
  const gap = targetHeadway(line, sim);
  for (const d of [0, 1]) {
    const flows = line.flowsAt(sim.t);
    let at = 0;
    const spots = [];
    for (let k = 0; k < line.n - 1; k++) {
      const took = line.calibration.run[d][k];
      for (let due = Math.ceil(at / gap) * gap; due < at + took; due += gap) if (due > 0) spots.push([k, (due - at) / took]);
      at += took;
    }
    for (const [k, share] of spots.reverse()) {
      const from = line.stops[d][k];
      const pos = from + share * (line.stops[d][k + 1] - from);
      const ahead = sim.trains[d][sim.trains[d].length - 1];
      if (ahead && ahead.pos - pos < SEPARATION_M) continue;
      sim.trains[d].push({ id: --sim.started[d], pos, was: pos, v: line.cruise[d][k], next: k + 1, dwell: 0, load: 350, gap, since: null });
    }
    for (let k = 0; k < line.n; k++) {
      sim.waiting[d][k] = (flows.board[d][k] / 3600) * gap * 0.5;
      sim.last[d][k] = sim.t - gap * 0.5;
    }
    sim.started[d] = 0;
  }
  while (sim.t < time) step(line, sim);
  sim.log = sim.log.filter((e) => e.t > time - LOG_S);
  sim.waitSeconds = 0;
  sim.leftBehind = 0;
  return sim;
}

// A simulation that starts from given trains instead of a settled service: `trains` are
// { id, d, pos, at, leaves } with `at` the stop a train stands at or null, and `ready` counts
// the trains waiting to start at each end. When a stop was last served comes from `log`
// (arrivals before `t`) or, failing that, from how far on the train ahead is. Riders are the
// model's own: those who would have gathered since, and a usual load.
export function createSimFrom(line, { t, trains, ready = [0, 0], log = [], headway = null }) {
  const sim = createSim(line, { time: t, headway, warmup: false });
  const past = log.filter((e) => e.t <= t && e.t > t - LOG_S);
  sim.log = past;
  const gap = targetHeadway(line, sim);
  const flows = line.flowsAt(t);
  for (const d of [0, 1]) {
    const own = trains.filter((x) => x.d === d).sort((a, b) => b.pos - a.pos);
    for (const e of past) if (e.d === d) sim.last[d][e.k] = Math.max(sim.last[d][e.k], e.t);
    for (let k = 0; k < line.n; k++) {
      if (sim.last[d][k] < 0) {
        const ahead = own.filter((x) => x.pos >= line.stops[d][k]).pop();
        if (ahead) sim.last[d][k] = t - (line.timeAt(d, ahead.pos) - line.timeAt(d, line.stops[d][k]));
      }
      const since = sim.last[d][k] < 0 ? gap / 2 : t - sim.last[d][k];
      sim.waiting[d][k] = k < line.n - 1 ? (flows.board[d][k] / 3600) * since : 0;
    }
    own.forEach((x, j) => {
      const standing = x.at !== null && x.at !== undefined;
      const next = standing ? x.at : Math.max(1, line.stops[d].findIndex((m) => m > x.pos));
      let load = 0;
      for (let k = 0; k < next; k++) load = Math.min(CAPACITY, load * (1 - flows.alight[d][k]) + (flows.board[d][k] / 3600) * gap);
      sim.trains[d].push({
        id: x.id, pos: x.pos, was: x.pos, next, load, since: null,
        gap: j ? line.timeAt(d, own[j - 1].pos) - line.timeAt(d, x.pos) : gap,
        v: standing ? 0 : line.cruise[d][next - 1],
        at: standing ? x.at : null, dwell: standing ? Math.min(DWELL_MAX_S, Math.max(1, x.leaves || 0)) : 0,
      });
    });
    sim.pool[d] = Array(ready[d]).fill(t);
    sim.due[d] = sim.last[d][0] < 0 ? t : Math.max(t, sim.last[d][0] + gap);
  }
  return sim;
}

export function targetHeadway(line, sim) {
  return sim.headway || line.headwayAt(sim.t);
}

// `minutes` replaces the kind's own length, for replaying a delay that was logged.
export function addIncident(line, sim, { kind, station, direction = 0, minutes = INCIDENTS[kind].minutes }) {
  const incident = { kind, station, direction, from: sim.t, until: sim.t + minutes * 60 };
  sim.incidents.push(incident);
  return incident;
}

// A copy that can run on by itself: "the same service without the delay".
export const cloneSim = (sim) => ({ ...structuredClone(sim), log: [], quiet: true });

function held(line, sim, d, k) {
  const i = line.stationOf(d, k);
  return sim.incidents.some((x) => sim.t < x.until && !INCIDENTS[x.kind].slow && x.station === i && (INCIDENTS[x.kind].both || x.direction === d));
}

function speedShare(line, sim, d, k) {
  let share = 1;
  for (const x of sim.incidents) {
    const type = INCIDENTS[x.kind];
    if (type.slow && sim.t < x.until && Math.abs(line.stationOf(d, k) - x.station) <= type.span) share = Math.min(share, type.slow);
  }
  return share;
}

function arrive(line, sim, d, train, flows) {
  const k = train.next;
  train.pos = line.stops[d][k];
  train.v = 0;
  const off = k === line.n - 1 ? train.load : train.load * flows.alight[d][k];
  train.load -= off;
  if (sim.last[d][k] >= 0) train.gap = sim.t - sim.last[d][k];
  sim.last[d][k] = sim.t;
  const on = Math.min(sim.waiting[d][k], CAPACITY - train.load);
  const lingering = 6 * (variation(train.id, k) - 0.5);
  train.dwell = Math.min(DWELL_MAX_S, DWELL_BASE_S + (off + on) / DOOR_FLOW + lingering);
  train.at = k;
  if (!sim.quiet) sim.log.push({ t: sim.t, d, id: train.id, k });
}

export function step(line, sim) {
  const flows = line.flowsAt(sim.t);
  const headway = targetHeadway(line, sim);
  const fleet = line.fleetFor(headway);
  sim.t += STEP;
  for (const d of [0, 1]) {
    const { board } = flows;
    const waiting = sim.waiting[d];
    let total = 0;
    for (let k = 0; k < line.n - 1; k++) {
      waiting[k] += (board[d][k] / 3600) * STEP;
      total += waiting[k];
    }
    sim.waitSeconds += total * STEP;
    const trains = sim.trains[d];
    for (let j = 0; j < trains.length; j++) {
      const train = trains[j];
      const ahead = trains[j - 1];
      train.was = train.pos;
      if (train.at !== undefined && train.at !== null) {
        const k = train.at;
        if (k < line.n - 1) {
          const on = Math.min(waiting[k], CAPACITY - train.load, DOOR_FLOW * 1.5 * STEP);
          waiting[k] -= on;
          train.load += on;
        }
        train.dwell -= STEP;
        train.held = held(line, sim, d, k);
        if (train.dwell > 0 || train.held) continue;
        if (k === line.n - 1) {
          train.done = true;
          continue;
        }
        if (waiting[k] > 1 && train.load > CAPACITY - 1) sim.leftBehind += waiting[k];
        train.at = null;
        train.next = k + 1;
        if (!sim.quiet) sim.log.push({ t: sim.t, d, id: train.id, k });
      }
      const left = line.stops[d][train.next] - train.pos;
      const share = speedShare(line, sim, d, train.next - 1);
      let v = Math.min(train.v + ACCEL * STEP, line.cruise[d][train.next - 1] * share, Math.sqrt(2 * ACCEL * left));
      if (ahead) v = Math.min(v, Math.sqrt(2 * ACCEL * Math.max(0, ahead.pos - SEPARATION_M - train.pos)));
      train.v = v;
      train.slowed = share < 1;
      if (left - v * STEP < 2) arrive(line, sim, d, train, flows);
      else train.pos += v * STEP;
    }
    // Trains that finished change ends, unless fewer are now needed and another is there.
    while (trains.length && trains[0].done) {
      const train = trains.shift();
      if (train.since !== null) sim.trips[d] = [...sim.trips[d].slice(-19), sim.t - train.since];
      const running = trains.length + sim.trains[1 - d].length + sim.pool[0].length + sim.pool[1].length;
      if (running < fleet || !sim.pool[1 - d].length) sim.pool[1 - d].push(sim.t + LAYOVER_S);
    }
    dispatch(line, sim, d, headway, fleet);
  }
  sim.incidents = sim.incidents.filter((x) => sim.t < x.until + 3600);
  if (sim.log.length && sim.log[0].t < sim.t - LOG_S - 600) sim.log = sim.log.filter((e) => e.t > sim.t - LOG_S);
}

// A train leaves a terminal every headway if one is there; when none is, because the line
// is late, the gap carries over to the way back.
function dispatch(line, sim, d, headway, fleet) {
  // A shorter headway takes effect now, not after the old one runs out.
  sim.due[d] = Math.min(sim.due[d], sim.t + headway);
  if (sim.t < sim.due[d]) return;
  const trains = sim.trains[d];
  const last = trains[trains.length - 1];
  if (last && last.pos < SEPARATION_M) return;
  const ready = sim.pool[d].findIndex((at) => at <= sim.t);
  const running = trains.length + sim.trains[1 - d].length + sim.pool[0].length + sim.pool[1].length;
  if (ready >= 0) sim.pool[d].splice(ready, 1);
  else if (running >= fleet) return;
  const train = { id: ++sim.started[d], pos: 0, was: 0, v: 0, next: 0, dwell: 0, load: 0, gap: headway, since: sim.t };
  trains.push(train);
  arrive(line, sim, d, train, line.flowsAt(sim.t));
  // Late departures run a little closer together until the timetable is met again.
  sim.due[d] = Math.max(sim.due[d] + headway, sim.t + 0.8 * headway);
}

// The gap in front of a train, in seconds: how long after the train ahead it will reach the
// next stop. A held train's gap therefore grows while it stands.
export function gapAhead(line, sim, d, train, ahead) {
  const standing = train.at !== undefined && train.at !== null;
  const k = standing ? train.at + 1 : train.next;
  // Until the train ahead has been there itself, the gap last measured stands.
  const passed = !ahead || ahead.next > k || ahead.at === k;
  if (k >= line.n || !passed || sim.last[d][k] < 0) return train.gap;
  const coming = standing ? line.moving[d][train.at] : (line.stops[d][k] - train.pos) / line.cruise[d][k - 1];
  return sim.t + coming - sim.last[d][k];
}

// What the page shows, in one pass.
export function summary(line, sim, twin = null) {
  const headway = targetHeadway(line, sim);
  const gaps = [];
  for (const d of [0, 1]) {
    sim.trains[d].forEach((train, j) => {
      const seconds = gapAhead(line, sim, d, train, sim.trains[d][j - 1]);
      const k = train.at ?? train.next;
      gaps.push({ d, train: train.id, seconds, k, station: line.stationOf(d, k) });
    });
  }
  let waiting = 0;
  let busiest = { riders: 0, station: 0, d: 0 };
  for (const d of [0, 1]) {
    for (let k = 0; k < line.n - 1; k++) {
      const riders = sim.waiting[d][k];
      waiting += riders;
      if (riders > busiest.riders) busiest = { riders, station: line.stationOf(d, k), d };
    }
  }
  const longest = gaps.reduce((a, b) => (b.seconds > a.seconds ? b : a), { seconds: 0, station: 0, d: 0 });
  return {
    headway, waiting, busiest, longest, gaps,
    trains: sim.trains[0].length + sim.trains[1].length,
    held: sim.trains[0].concat(sim.trains[1]).filter((t) => t.held || (t.v < 0.5 && (t.at === null || t.at === undefined))).length,
    bunched: gaps.filter((g) => g.seconds < headway * 0.5).length,
    late: gaps.filter((g) => g.seconds > headway * 1.8).length,
    extraWaitMinutes: twin ? Math.max(0, (sim.waitSeconds - twin.waitSeconds) / 60) : 0,
    extraLeftBehind: twin ? Math.max(0, sim.leftBehind - twin.leftBehind) : 0,
  };
}
