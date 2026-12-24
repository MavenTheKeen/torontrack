// The simulator page (#/simulator for Line 1, #/simulator/2 for Line 2): controls, the figures, the time-distance chart
// and the clock that runs the model (simulator-engine.mjs) and the 3D view
// (simulator-scene.mjs). Loaded by boot.js only when the page is opened; `el`, `api`,
// `lines` and the other helpers are the site scripts' shared ones.
import {
  CAPACITY, CROWD_LEVELS, DAY_END, DAY_START, INCIDENTS, STEP,
  addIncident, calibrate, cloneSim, createSim, createSimFrom, crowdLevel, makeLine, step, summary,
} from "./simulator-engine.mjs";
import {
  POLL_S, dayKind, judge, lastDayLike, readLive, replayLog, serviceDay, serviceSeconds, serviceSpan,
} from "./simulator-live.mjs";
import { createMotion, nextStop } from "./simulator-motion.mjs";

const SIMULATED = ["1", "2"];
const WINDOWS = [5, 8, 11, 14, 17, 20, 23]; // Three-hour replays that cover the service day.
const SPEEDS = [10, 30, 60, 120];
const FIRST = { time: 8 * 3600, station: "bloor-yonge", kind: "medical", direction: 0 };
const CHART_S = 3000;
const CHART_LABELS = ["finch", "eglinton", "bloor-yonge", "union", "st-george", "cedarvale", "wilson", "vaughan-metropolitan-centre", "kipling", "jane", "dundas-west", "pape", "victoria-park", "kennedy"];
const HOLIDAYS = new Set(["01-01", "07-01", "12-25", "12-26"]);
const HISTORY_S = 60; // How often Live reads the arrivals measured so far today.
const FOLLOW_FAR = 9; // How close the view gets to a followed live train.
const STILL_S = 5; // With reduced motion, trains are placed again this often.
const models = new Map(); // Calibrated lines by line and kind of day, kept while the site is open.

// The last weekday before today in Toronto, holidays skipped: a normal full day.
export function lastWeekday(now = new Date()) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(now).slice(0, 10);
  const day = new Date(`${today}T12:00:00Z`);
  do day.setUTCDate(day.getUTCDate() - 1);
  while ([0, 6].includes(day.getUTCDay()) || HOLIDAYS.has(day.toISOString().slice(5, 10)));
  return day.toISOString().slice(0, 10);
}

async function loadModel(LINE, kind = "weekday") {
  const saved = `${LINE} ${kind}`;
  if (models.has(saved)) return models.get(saved);
  const map = await api("/api/map");
  // The server's date, not the device's: a wrong clock would ask for a day it does not have.
  const today = map.generated_at ? new Date(map.generated_at) : new Date();
  const day = kind === "weekday" ? lastWeekday(today) : lastDayLike(serviceDay(today.getTime() / 1000), kind);
  const replays = await Promise.allSettled(
    [0, 1].flatMap((d) => WINDOWS.map((start) => api(`/api/replay?line=${LINE}&day=${day}&direction=${d}&start=${start}`))),
  );
  const meta = map.lines.find((l) => l.id === LINE);
  if (!meta || !(meta.station_measures || []).length || !(meta.path || []).length) throw new Error("Not found");
  const calibration = calibrate(replays.filter((r) => r.status === "fulfilled").map((r) => r.value), meta.station_measures);
  const byKey = new Map(map.stations.map((s) => [s.key, s]));
  const stations = meta.stations.map((key) => ({ key, name: byKey.get(key)?.name || key }));
  const line = makeLine({ id: LINE, stations, measures: meta.station_measures, calibration });
  // The model's own trip time over a quiet midday, to set beside the measured one.
  const check = createSim(line, { time: 11 * 3600 });
  while (check.t < 13 * 3600) step(line, check);
  const trips = check.trips.map((t) => t.reduce((a, b) => a + b, 0) / t.length);
  const complete = replays.every((r) => r.status === "fulfilled");
  const result = { line, map, meta, day, trips, measured: calibration.measuredHours.length > 0 };
  if (complete) models.set(saved, result); // A partial load is tried again on the next visit.
  return result;
}

const clockText = (t) => {
  const minutes = Math.floor(t / 60) % 1440;
  const hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "a.m." : "p.m."}`;
};
const gapText = (seconds) => {
  const s = Math.round(seconds / 5) * 5;
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 && s < 600 ? ` ${s % 60} s` : ""}`;
};
const about = (n) => numberFmt.format(n < 100 ? Math.round(n / 5) * 5 : n < 1000 ? Math.round(n / 10) * 10 : Math.round(n / 100) * 100);
const hoursText = (minutes) => (minutes < 90 ? `${about(minutes)} min` : `${about(minutes / 60)} h`);

// The pages of the simulator, as links under its title.
export const viewLinks = (now) => el("nav", { class: "sim-views", "aria-label": "Simulator pages" }, [["", "Line 1"], ["/2", "Line 2"], ["/trip", "My trip"]].map(([path, name]) =>
  el("a", { href: `#/simulator${path}`, "aria-current": name === now ? "page" : null }, name)));

export async function renderSimulator(which) {
  if (which === "trip") return (await import("./simulator-trip.mjs")).renderTrip(viewLinks("My trip"));
  const LINE = which || "1";
  if (!SIMULATED.includes(LINE)) throw new Error("Not found");
  const base = await loadModel(LINE);
  const { map, meta, day, trips, measured } = base;
  let { line } = base; // Live and its what-ifs use the usual times of a day like today.
  const towards = [0, 1].map((d) => meta.directions.find((x) => x.direction_id === d)?.towards || line.stations[d ? 0 : line.n - 1].name);
  const state = {
    sim: null, twin: null, incident: null, phase: "normal",
    station: Math.max(0, line.stations.findIndex((s) => s.key === FIRST.station)),
    kind: FIRST.kind, direction: FIRST.direction, headway: null, speed: 60, playing: !reduceMotion(),
    debt: 0, begun: null, worst: 0,
    mode: "sim", // "sim", "live", or "whatif": a simulation that began from live trains.
    from: 0,
  };
  const rebuild = (time) => {
    state.sim = createSim(line, { time, headway: state.headway });
    Object.assign(state, { twin: null, incident: null, phase: "normal", debt: 0, worst: 0, begun: null });
  };
  rebuild(FIRST.time);

  // ---- The view and what floats on it ----
  const canvas = el("canvas", { class: "sim-canvas", role: "img", "aria-label": `3D view of Line ${LINE} with its trains and the crowds at each station. The figures, the chart and the station list on this page say the same in text.` });
  const labels = el("div", { class: "sim-labels", "aria-hidden": "true" });
  const clock = el("span", { class: "sim-clock" });
  const play = el("button", { type: "button", class: "sim-round" });
  const speed = el("select", { "aria-label": "Speed" }, SPEEDS.map((x) => el("option", { value: x, selected: x === state.speed ? "" : null }, `${x}×`)));
  const wide = el("button", { type: "button", class: "sim-tool" }, "Whole line");
  const ride = el("button", { type: "button", class: "sim-tool" }, "Follow a train");
  const followTexts = [el("span", {}), el("b", {}), el("strong", {})];
  const unfollow = el("button", { type: "button", class: "sim-tool" }, "Stop following");
  const follow = el("div", { class: "sim-follow", hidden: "" }, el("p", {}, followTexts), unfollow);
  const caption = el("p", { class: "sim-caption", "aria-hidden": "true" });
  const outlook = el("p", { class: "sim-outlook", hidden: "" });
  const announce = el("p", { class: "sr-only", role: "status" });
  const figure = (label, note) => {
    const value = el("b", {});
    const small = el("small", {}, note);
    const name = el("span", {}, label);
    return { node: el("div", { class: "sim-figure" }, name, value, small), name, value, small };
  };
  const figures = {
    gap: figure("Longest gap", ""),
    held: figure("Stopped", ""),
    waiting: figure("Riders waiting", "simulated"),
    extra: figure("Extra waiting", "simulated"),
  };
  const key = el("div", { class: "sim-key", "aria-hidden": "true" },
    el("span", { class: "k-long" }, "Long gap"), el("span", { class: "k-usual" }, "Usual"), el("span", { class: "k-short" }, "Bunched"));

  // ---- Controls ----
  const go = el("button", { type: "button", class: "button sim-go" });
  const clear = el("button", { type: "button", class: "button secondary small" }, "Start over");
  const kinds = el("div", { class: "sim-kinds", role: "radiogroup", "aria-label": "Kind of delay" }, Object.entries(INCIDENTS).map(([id, type]) => {
    const input = el("input", { type: "radio", name: "sim-kind", value: id, checked: id === state.kind ? "" : null });
    return el("label", { class: "sim-kind" }, input, el("span", {}, type.name, el("small", {}, `${type.minutes} min, ${type.both ? "both ways" : "one way"}`)));
  }));
  const kindNote = el("p", { class: "muted small" });
  const branchNote = el("p", { class: "small sim-branch", hidden: "" });
  const change = el("a", { class: "small sim-change", hidden: "" });
  const stationPick = el("select", {}, line.stations.map((s, i) => el("option", { value: i, selected: i === state.station ? "" : null }, s.name)));
  const directionPick = el("select", {}, [0, 1].map((d) => el("option", { value: d, selected: d === state.direction ? "" : null }, `Towards ${towards[d]}`)));
  const time = el("input", { type: "range", min: DAY_START / 900, max: DAY_END / 900 - 2, step: 1, value: FIRST.time / 900 });
  const timeText = el("output", {});
  const headway = el("input", { type: "range", min: 90, max: 900, step: 15 });
  const headwayText = el("output", {});
  const usual = el("button", { type: "button", class: "sim-link" });
  const field = (label, control, extra) => el("label", { class: "sim-field" }, el("span", {}, label, extra), control);

  const timeField = field("Time of day", time, timeText);
  const headwayField = field("Time between trains", headway, headwayText);

  const chart = el("canvas", { class: "sim-chart", role: "img", "aria-label": "Time-distance chart of the last 50 minutes: each line is a train, and an empty wedge is a gap." });
  const chartPick = el("div", { class: "sim-switch", role: "group", "aria-label": "Direction on the chart" }, [0, 1].map((d) =>
    el("button", { type: "button", "data-direction": d }, `To ${towards[d] === "Vaughan Metropolitan Centre" ? "Vaughan" : towards[d]}`)));

  const rows = line.stations.map((s, i) => {
    const cells = [0, 1].map((d) => {
      const bar = el("i", {});
      const text = el("span", {});
      return { node: el("span", { class: `sim-platform to-${d}` }, el("span", { class: "sim-bar", "aria-hidden": "true" }, bar), text), bar, text };
    });
    const button = el("button", { type: "button", "aria-pressed": "false" }, el("strong", {}, s.name), cells.map((c) => c.node));
    button.addEventListener("click", () => { choose(i); view?.flyToStation(i); stage.scrollIntoView({ block: "nearest", behavior: reduceMotion() ? "auto" : "smooth" }); });
    return { node: el("li", {}, button), button, cells };
  });

  const panel = el("form", { class: "sim-panel", "aria-label": "Simulator controls" },
    el("div", { class: "sim-act" }, go, clear),
    branchNote, kinds, kindNote,
    el("div", { class: "sim-pair" }, field("Station", stationPick), field("Direction", directionPick)),
    change,
    timeField, headwayField, usual);
  panel.addEventListener("submit", (event) => event.preventDefault());

  const tag = el("span", { class: "sim-tag" });
  const modePick = el("div", { class: "sim-modes", role: "group", "aria-label": "What to show" }, [["live", "Live"], ["sim", "Simulation"]].map(([id, name]) =>
    el("button", { type: "button", class: "sim-tool", "data-mode": id }, name)));
  const stage = el("section", { class: "sim-stage", "aria-label": "Simulation" },
    canvas, labels,
    el("div", { class: "sim-top" },
      el("div", { class: "sim-title" }, el("h1", {}, `Line ${LINE} simulator`), modePick, tag),
      viewLinks(`Line ${LINE}`),
      el("div", { class: "sim-time" }, play, clock, speed, el("span", { class: "sim-tools" }, wide, ride)),
      follow),
    el("div", { class: "sim-foot" }, key, caption, outlook, el("div", { class: "sim-figures" }, Object.values(figures).map((f) => f.node))));
  const calibration = line.calibration;
  const trip = (seconds) => `${Math.round(seconds / 60)} min`;
  const dayText = new Intl.DateTimeFormat("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));

  const crowds = el("section", { class: "sim-below" },
    el("h2", {}, "Crowding by station"),
    el("p", { class: "muted small" }, "Simulated riders waiting on each platform, not a count of real people. ", el("span", { class: "sim-legend" }, CROWD_LEVELS.map((l, i) => el("span", { class: `level-${i}` }, l.upTo === Infinity ? `${l.name}: more` : `${l.name}: under ${l.upTo}`)))),
    el("div", { class: "sim-crowd-head", "aria-hidden": "true" }, el("span", {}, "Station"), el("span", {}, `To ${towards[0].replace(" Metropolitan Centre", "")}`), el("span", {}, `To ${towards[1].replace(" Metropolitan Centre", "")}`)),
    el("ol", { class: "sim-crowds" }, rows.map((r) => r.node)));

  const root = el("div", { class: "sim-page" },
    el("div", { class: "sim-main" }, stage, panel),
    announce,
    el("section", { class: "sim-below" },
      el("div", { class: "sim-chart-head" }, el("h2", {}, "How the gap travels"), chartPick),
      el("p", { class: "muted small" }, "Each line is a train; time runs left to right and stations top to bottom. An empty wedge is a gap, and lines close together are bunched trains. Red marks the delay."),
      el("div", { class: "sim-chart-wrap" }, chart)),
    crowds,
    el("section", { class: "sim-below sim-method" },
      el("h2", {}, "What is real and what is simulated"),
      el("div", { class: "sim-two" },
        el("div", {}, el("h3", {}, measured ? "Measured" : "Typical values"),
          measured
            ? el("p", {}, `From ${numberFmt.format(calibration.arrivals)} train arrivals this site measured on ${dayText}: the usual time between trains in each hour, and the time from each station to the next. The track and stations are the TTC's published ones.`)
            : el("p", {}, "The measured trains could not be loaded, so the times between trains and between stations are typical values. The track and stations are the TTC's published ones."),
          el("p", {}, `End to end, ${measured ? "measured" : "expected"}: `, el("strong", {}, `${trip(calibration.trip[0])} towards ${towards[0]}, ${trip(calibration.trip[1])} back`), ". In this simulation, without delays: ", el("strong", {}, `${trip(trips[0])} and ${trip(trips[1])}`), ".")),
        el("div", {}, el("h3", {}, "Simulated"),
          el("p", {}, `Everything about riders: how many arrive, where they go, the crowds, and a train that is full at ${numberFmt.format(CAPACITY)}. So are the delays, how long trains stop, and how they turn back at the ends. They follow plain assumptions, not passenger counts.`),
          el("p", {}, "Trains are drawn larger than life. The buildings and shoreline are scenery."))),
      el("h3", {}, "Estimated, in Live"),
      el("p", {}, "The TTC does not publish where its subway trains are. Live works each position out from the TTC's predicted arrivals and moves the train towards its next station until newer data comes. It shows no riders, because nobody publishes them. A what-if starts from those estimated positions, and everything after that moment is simulated. The forecast shown when a train is held is separate from the simulation. On 18 days it had not seen, its arrival times were 2.1 minutes off on average on Line 1 and 2.6 on Line 2, and its longest gap 3.9 and 3.1.",
        LINE === "1" ? " The what-if model was replayed against three past Line 1 delays picked by draw: 1.6 to 3.1 minutes off on arrival times." : " The what-if model has not been replayed against past Line 2 delays."),
      el("p", { class: "muted small" }, el("a", { href: `#/reliability/replay/${LINE}` }, "See the measured trains in the day replay"), " · ", el("a", { href: "https://github.com/MavenTheKeen/torontrack/blob/main/docs/simulator.md" }, "How the simulator works"))));

  let view = null;
  let chartDirection = state.direction;

  // ---- Live ----
  const live = {
    data: null, verdict: { state: "loading", show: false, frozen: false, branch: false },
    offset: null, // Server time less this page's own running clock, both in seconds.
    span: null, spanDay: null, next: null, log: [], readAt: 0, ids: new Map(), motion: createMotion(),
    placedAt: 0, toService: 0, timer: 0,
  };
  const liveNow = () => (live.offset === null ? null : performance.now() / 1000 + live.offset);
  // Trains are followed and charted by number; live ones are negative, so that they never
  // meet the numbers the model gives the trains it sends out.
  const idOf = (name) => {
    if (!live.ids.has(name)) live.ids.set(name, -1 - live.ids.size);
    return live.ids.get(name);
  };
  const emptySim = (t) => createSim(line, { time: t, warmup: false });
  // The trains as drawn (simulator-motion.mjs), in the shape the model starts from.
  const placed = () => live.motion.trains().map(({ id, d, pos, at, leaves }) => ({ id, d, pos, at, leaves }));

  // Why a what-if cannot start now, or null when it can.
  function branchBlock() {
    const { state: s, branch } = live.verdict;
    if (s === "loading") return "Waiting for the live trains.";
    if (s === "closed") return `Line ${LINE} is closed for the night. The simulation still works.`;
    if (s === "part") return "Not available while part of the line is closed: the model cannot turn trains back partway. The simulation still works.";
    if (!branch) return "Not available until the live data is up to date again. The simulation still works.";
    if (state.sim.t > DAY_END - 1800) return "Too close to the end of service to simulate from here.";
    return null;
  }

  function branchFromLive() {
    if (branchBlock()) return false;
    const now = liveNow();
    const t = Math.round(now + live.toService);
    state.sim = createSimFrom(line, { t, trains: placed(), ready: live.data.ready, log: live.log });
    Object.assign(state, { mode: "whatif", from: t, twin: null, incident: null, phase: "normal", debt: 0, worst: 0, begun: null, headway: null });
    clearTimeout(live.timer);
    applyMode();
    return true;
  }

  function setMode(mode) {
    if (mode === state.mode) return;
    state.mode = mode;
    state.headway = null;
    if (mode === "sim") {
      clearTimeout(live.timer);
      line = base.line;
      rebuild(Number(time.value) * 900);
      say("Simulation.");
    } else {
      Object.assign(state, { sim: emptySim(state.sim.t), twin: null, incident: null, phase: "normal", debt: 0 });
      live.verdict = { state: "loading", show: false, frozen: false, branch: false };
      live.motion.clear();
      poll();
    }
    view?.useLine(line);
    view?.showAll();
    applyMode();
    tell();
  }

  function applyMode() {
    const { mode } = state;
    root.dataset.mode = mode;
    view?.pickTrainsFirst(mode === "live");
    if (mode !== "live") follow.hidden = true;
    root.dataset.line = LINE;
    tag.textContent = mode === "live" ? "Estimated positions" : mode === "whatif" ? `Simulation from ${clockText(state.from)}` : "Simulation, not live";
    for (const b of modePick.children) b.setAttribute("aria-pressed", String((b.dataset.mode === "live") === (mode === "live")));
    for (const node of [timeField, headwayField, usual]) node.hidden = mode !== "sim";
    for (const node of [play, speed, crowds]) node.hidden = mode === "live";
    const names = mode === "live" ? ["Longest gap", "Trains running", "Usual gap", "Data"] : ["Longest gap", "Stopped", "Riders waiting", "Extra waiting"];
    Object.values(figures).forEach((f, i) => { f.name.textContent = names[i]; f.node.classList.remove("bad"); });
    figures.waiting.small.textContent = mode === "live" ? "" : "simulated";
    stage.dataset.live = mode === "live" ? live.verdict.state : "";
    if (mode !== "live") outlook.hidden = true;
    describe();
  }

  async function poll() {
    clearTimeout(live.timer);
    if (state.mode !== "live" || !root.isConnected) return;
    if (document.visibilityState === "visible") {
      try {
        savedCopyAt = null;
        const data = await api(`/api/lines/${LINE}`);
        // The service worker answers with a stored copy when the network fails.
        if (savedCopyAt) throw new Error("Not live");
        const read = readLive(data);
        live.offset = Math.max(live.offset ?? -Infinity, read.at - performance.now() / 1000);
        await context(liveNow());
        if (state.mode !== "live") return;
        accept(read);
        await foresee(kindToday());
      } catch {
        /* The last data is kept; judge() says when it is too old. */
        if (live.verdict.state === "loading") live.verdict = { state: "missing", show: false, frozen: false, branch: false };
      }
    }
    if (state.mode === "live" && root.isConnected) live.timer = setTimeout(poll, POLL_S * 1000);
  }

  const kindToday = () => dayKind(serviceDay(liveNow()));
  // While a train is held, the forecast of the longest gap that follows, in each direction.
  async function foresee(kind) {
    let text = "";
    if (["ok", "part"].includes(live.verdict.state)) {
      try {
        const { held } = await import("./simulator-trip.mjs");
        text = (await held(LINE, kind)).map((x) => `A train towards ${towards[x.direction]} has not moved on from ${x.station}. Forecast: a gap of up to about ${Math.round(x.gap / 60)} min down the line in the next hour.`).join(" ");
      } catch { /* Live works without the forecast. */ }
    }
    if (state.mode !== "live") return;
    outlook.hidden = !text;
    if (text && text !== outlook.textContent) outlook.textContent = text;
  }

  // What the trains are judged against: the day's service hours, its usual times, and the
  // arrivals measured so far. Live still works without any one of them.
  async function context(now) {
    const today = serviceDay(now);
    const kind = dayKind(today);
    const jobs = [];
    if (live.spanDay !== today) {
      const tomorrow = serviceDay(now + 86400);
      const hours = (day) => api(`/api/last-trains?day=${day}`).then((data) => serviceSpan(data, LINE));
      jobs.push(hours(today).then((span) => Object.assign(live, { span, spanDay: today })));
      jobs.push(hours(tomorrow).then((next) => { live.next = next; }));
    }
    jobs.push(loadModel(LINE, kind).then((m) => { if (state.mode === "live" && line !== m.line) { line = m.line; view?.useLine(line); } }));
    if (now - live.readAt > HISTORY_S) {
      const start = Math.min(25, Math.max(4, Math.floor(serviceSeconds(now) / 3600) - 1));
      jobs.push(Promise.all([0, 1].map((d) => api(`/api/replay?line=${LINE}&day=${today}&direction=${d}&start=${start}`))).then((replays) => {
        Object.assign(live, { log: replayLog(line, replays, idOf), readAt: now });
      }));
    }
    await Promise.allSettled(jobs);
  }

  // New estimates: each drawn train runs on towards its own (simulator-motion.mjs).
  function accept(read) {
    const now = liveNow();
    live.data = read;
    live.toService = serviceSeconds(now) - now;
    live.verdict = judge({ line, live: read, now, span: live.span });
    if (!live.verdict.show) { live.motion.clear(); state.sim = emptySim(now + live.toService); return; }
    live.motion.accept(line, read.trains, now, idOf);
    live.motion.advance(line, now, { frozen: live.verdict.frozen });
    state.sim = createSimFrom(line, { t: now + live.toService, trains: placed(), log: live.log });
    for (const waiting of state.sim.waiting) waiting.fill(0);
    live.placedAt = 0;
    moveLive();
  }

  function moveLive() {
    const now = liveNow();
    if (now === null) return;
    const { sim } = state;
    sim.t = now + live.toService;
    if (!live.verdict.show || !live.data) return;
    live.motion.advance(line, now, { frozen: live.verdict.frozen });
    const still = reduceMotion();
    if (still && now - live.placedAt < STILL_S) return;
    live.placedAt = now;
    sim.leaving = still ? [] : live.motion.leaving().map((t) => ({ ...t, was: t.pos, estimated: true }));
    const drawn = new Map(sim.trains.flat().map((t) => [t.id, t]));
    for (const place of live.motion.trains()) {
      const train = drawn.get(place.id);
      if (!train) continue;
      const { pos } = place;
      if (place.at !== null && place.at !== train.at) sim.last[place.d][place.at] = sim.t;
      const next = place.at ?? Math.max(1, line.stops[place.d].findIndex((m) => m > pos));
      Object.assign(train, { pos, was: pos, at: place.at, next, v: place.v, fade: still ? 1 : place.fade, estimated: true });
    }
    for (const trains of sim.trains) trains.sort((a, b) => b.pos - a.pos);
  }

  const ageText = (seconds) => (seconds < 60 ? `${Math.round(seconds / 5) * 5} s old` : `${Math.floor(seconds / 60)} min old`);
  function liveText(count) {
    const { state: s, age } = live.verdict;
    if (s === "loading") return "Getting the live trains.";
    if (s === "closed") {
      const now = liveNow();
      const first = live.span && now < live.span.first.at ? live.span.first : live.next?.first;
      const from = first && line.stations.find((x) => x.key === first.key)?.name;
      return `Line ${LINE} is closed for the night.${first ? ` The first train leaves ${from || "the terminal"} at ${clockText(serviceSeconds(first.at))}` : ""}`;
    }
    if (s === "missing") return `Live train data is missing right now. Trying again every ${POLL_S} seconds.`;
    if (s === "stale") return `The live data is ${ageText(age)}. Trains are frozen where they were.`;
    if (s === "part") return `The TTC reports a closure or reduced service on Line ${LINE}. ${live.data.status.summary || ""}`.trim();
    return `${plural(count, "train", "trains")} running now, placed by estimate from the TTC's predicted arrivals.`;
  }

  // Close behind one train, with its next station and the time to it.
  function followTrain(train) {
    if (state.mode !== "live") { view?.follow(train); return; }
    view?.follow(train, FOLLOW_FAR, 900);
    live.told = null;
    tellFollowed();
  }
  function tellFollowed() {
    const target = state.mode === "live" && live.verdict.show ? view?.followed() : null;
    const train = target && live.motion.get(target.id);
    follow.hidden = !train;
    if (!train) return;
    const name = (i) => line.stations[i].name;
    const { standing, station, next, seconds } = nextStop(line, train, liveNow());
    const time = seconds === null || live.verdict.frozen ? null : `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
    const count = live.verdict.frozen ? "Waiting for newer data" : time === null ? "" : seconds < 1 ? "Due now" : time;
    const place = standing ? (next === null || time === null ? `At ${name(station)}` : `At ${name(station)}. Next: ${name(next)}`) : `Next: ${name(station)}`;
    const texts = [`Train towards ${towards[train.d]}`, place, count];
    texts.forEach((text, i) => { if (followTexts[i].textContent !== text) followTexts[i].textContent = text; });
    if (live.told !== place) { live.told = place; say(`${texts[0]}. ${place}.`); }
  }

  function tellLive() {
    const now = liveNow();
    if (now !== null && live.data) {
      const verdict = judge({ line, live: live.data, now, span: live.span });
      if (verdict.show !== live.verdict.show && !verdict.show) { live.motion.clear(); state.sim = emptySim(state.sim.t); }
      live.verdict = verdict;
    }
    const s = summary(line, state.sim);
    const { state: is, show, age } = live.verdict;
    const text = liveText(s.trains);
    clock.textContent = now === null ? "" : clockText(state.sim.t);
    caption.textContent = text;
    if (stage.dataset.live !== is) {
      stage.dataset.live = is;
      say(text);
      describe();
    }
    stage.dataset.phase = "normal";
    figures.gap.value.textContent = show ? gapText(s.longest.seconds) : "–";
    figures.gap.small.textContent = show ? `at ${line.stations[s.longest.station].name}` : "";
    figures.gap.node.classList.toggle("bad", show && s.late > 0);
    figures.held.value.textContent = show ? String(s.trains) : "–";
    figures.held.small.textContent = show ? "estimated positions" : "";
    figures.waiting.value.textContent = is === "closed" ? "–" : gapText(s.headway);
    figures.waiting.small.textContent = is === "closed" ? "" : "at this hour";
    figures.extra.value.textContent = age === undefined ? "–" : ageText(age);
    figures.extra.small.textContent = "";
    figures.extra.node.classList.toggle("bad", is === "stale" || is === "missing");
  }

  function choose(i) {
    state.station = i;
    stationPick.value = String(i);
    describe();
  }
  const sentenceName = () => line.stations[state.station].name;
  function describe() {
    const type = INCIDENTS[state.kind];
    const act = `${type.slow ? "Slow trains near" : type.both ? "Stop trains at" : "Hold a train at"} ${sentenceName()}`;
    go.textContent = state.phase === "active" ? "Delay in progress" : state.mode === "live" ? `What if: ${act[0].toLowerCase()}${act.slice(1)}` : act;
    const blocked = state.mode === "live" ? branchBlock() : null;
    go.disabled = state.phase === "active" || Boolean(blocked);
    branchNote.hidden = state.mode !== "live";
    branchNote.textContent = blocked || "Starts a simulation from the trains as they are now. Nothing real is affected.";
    clear.textContent = state.mode === "whatif" ? "Back to live" : "Start over";
    kindNote.textContent = type.text;
    directionPick.disabled = type.both;
    const other = SIMULATED.find((id) => id !== LINE);
    change.hidden = !map.lines.find((l) => l.id === other)?.stations?.includes(line.stations[state.station].key);
    change.href = `#/simulator${other === "1" ? "" : `/${other}`}`;
    change.textContent = `Riders change here for Line ${other}. See Line ${other}`;
    clear.hidden = state.phase === "normal" && state.mode !== "whatif";
    rows.forEach((r, i) => r.button.setAttribute("aria-pressed", String(i === state.station)));
  }
  function controlsText() {
    timeText.textContent = clockText(Number(time.value) * 900);
    const now = state.headway || line.headwayAt(state.sim.t);
    if (!state.headway) headway.value = String(Math.round(now / 15) * 15);
    headwayText.textContent = gapText(state.headway || now);
    headway.setAttribute("aria-valuetext", headwayText.textContent);
    time.setAttribute("aria-valuetext", timeText.textContent);
    usual.textContent = state.headway ? `Use the ${measured ? "measured" : "typical"} time for this hour (${gapText(line.headwayAt(state.sim.t))})` : `Set to the ${measured ? "measured" : "typical"} time for this hour`;
    usual.disabled = !state.headway;
  }
  function playText() {
    play.setAttribute("aria-label", state.playing ? "Pause" : "Play");
    play.classList.toggle("paused", !state.playing);
  }
  const say = (text) => { announce.textContent = text; };

  function trigger() {
    if (state.phase === "active") return;
    if (state.mode === "live" && !branchFromLive()) return;
    // A second delay is measured against the same undisturbed service as the first.
    if (!state.twin) {
      state.sim.waitSeconds = 0;
      state.sim.leftBehind = 0;
      state.twin = cloneSim(state.sim);
    }
    state.incident = addIncident(line, state.sim, { kind: state.kind, station: state.station, direction: state.direction });
    Object.assign(state, { phase: "active", playing: true, begun: performance.now(), worst: 0 });
    if (!INCIDENTS[state.kind].both) setChart(state.direction);
    view?.flyToStation(state.station, 46);
    playText();
    describe();
    say(`${INCIDENTS[state.kind].name} at ${sentenceName()}.`);
  }
  function setChart(d) {
    chartDirection = d;
    for (const b of chartPick.children) b.setAttribute("aria-pressed", String(Number(b.dataset.direction) === d));
  }

  go.addEventListener("click", trigger);
  clear.addEventListener("click", () => { if (state.mode === "whatif") { setMode("live"); return; } rebuild(Number(time.value) * 900); view?.showAll(); describe(); say("Started over with normal service."); });
  kinds.addEventListener("change", (event) => { state.kind = event.target.value; describe(); });
  stationPick.addEventListener("change", () => { choose(Number(stationPick.value)); view?.flyToStation(state.station); });
  directionPick.addEventListener("change", () => { state.direction = Number(directionPick.value); setChart(state.direction); });
  // Both sliders restart from a settled service: a new hour or headway would otherwise
  // take an hour of simulated time to reach the whole line.
  const restart = () => { rebuild(Number(time.value) * 900); describe(); controlsText(); };
  time.addEventListener("input", restart);
  headway.addEventListener("input", () => { state.headway = Number(headway.value); restart(); });
  usual.addEventListener("click", () => { state.headway = null; restart(); });
  speed.addEventListener("change", () => { state.speed = Number(speed.value); });
  play.addEventListener("click", () => {
    if (!state.playing && state.sim.t >= DAY_END) {
      if (state.mode === "whatif") { setMode("live"); return; }
      restart();
    }
    state.playing = !state.playing;
    playText();
  });
  wide.addEventListener("click", () => view?.showAll());
  ride.addEventListener("click", () => {
    // The train behind the longest gap: the one with the most to show.
    const { longest } = summary(line, state.sim);
    if (longest.train) followTrain({ d: longest.d, id: longest.train });
  });
  unfollow.addEventListener("click", () => { view?.unfollow(); tellFollowed(); ride.focus(); });
  chartPick.addEventListener("click", (event) => { const b = event.target.closest("button"); if (b) setChart(Number(b.dataset.direction)); });

  modePick.addEventListener("click", (event) => { const b = event.target.closest("button"); if (b) setMode(b.dataset.mode); });

  function narrate(s) {
    const place = (i) => line.stations[i].name;
    const type = state.incident && INCIDENTS[state.incident.kind];
    if (state.phase === "active") {
      const left = Math.max(0, Math.ceil((state.incident.until - state.sim.t) / 60));
      return type.slow
        ? `${type.name} near ${place(state.incident.station)}: trains are crawling. ${left} min to go.`
        : `${type.name} at ${place(state.incident.station)}. ${plural(s.held, "train is", "trains are")} stopped. ${left} min to go.`;
    }
    if (state.phase === "ripple") {
      const bunched = s.bunched ? ` ${plural(s.bunched, "train is", "trains are")} bunched behind it.` : "";
      return `Moving again, but a ${gapText(s.longest.seconds)} gap is now at ${place(s.longest.station)}, heading for ${towards[s.longest.d]}.${bunched}`;
    }
    if (state.phase === "recovered") return `Even again. The delay cost riders about ${hoursText(s.extraWaitMinutes)} of extra waiting in all, against the same service without it.`;
    if (state.sim.t >= DAY_END) return state.mode === "whatif" ? "End of service. Go back to live to start again." : "End of service. Pick a time of day to start again.";
    return `Normal service: a train about every ${gapText(s.headway)}. Stop one and see what happens.`;
  }

  function tell() {
    if (state.mode === "live") { tellLive(); return; }
    const s = summary(line, state.sim, state.twin);
    if (state.phase === "active" && state.sim.t >= state.incident.until) {
      state.phase = "ripple";
      view?.showAll(2600);
      describe();
      say(`${INCIDENTS[state.incident.kind].name} over. The gap is moving down the line.`);
    } else if (state.phase === "ripple" && s.late === 0 && state.sim.t > state.incident.until + 300) {
      state.phase = "recovered";
      describe();
      say(narrate(s));
    }
    clock.textContent = clockText(state.sim.t);
    caption.textContent = narrate(s);
    stage.dataset.phase = state.phase;
    figures.gap.value.textContent = gapText(s.longest.seconds);
    figures.gap.small.textContent = `at ${line.stations[s.longest.station].name}`;
    figures.gap.node.classList.toggle("bad", s.late > 0);
    figures.held.value.textContent = String(s.held);
    figures.held.small.textContent = `of ${s.trains} trains`;
    figures.held.node.classList.toggle("bad", s.held > 0);
    figures.waiting.value.textContent = about(s.waiting);
    figures.extra.value.textContent = state.twin ? hoursText(s.extraWaitMinutes) : "0 min";
    figures.extra.small.textContent = s.extraLeftBehind >= 10 ? `${about(s.extraLeftBehind)} left behind` : "simulated";
    figures.extra.node.classList.toggle("bad", s.extraWaitMinutes > 60);
    rows.forEach((row, i) => row.cells.forEach((cell, d) => {
      const riders = state.sim.waiting[d][line.stopOf(d, i)];
      const end = i === (d ? 0 : line.n - 1);
      const level = crowdLevel(riders);
      cell.bar.style.transform = `scaleX(${Math.min(1, riders / 800).toFixed(3)})`;
      cell.bar.className = `level-${level}`;
      cell.text.textContent = end ? "Last stop" : `${Math.round(riders / 5) * 5} · ${CROWD_LEVELS[level].name}`;
    }));
    controlsText();
  }

  // ---- The time-distance chart ----
  function drawChart() {
    const w = chart.clientWidth, h = chart.clientHeight;
    if (!w || !h) return;
    const scale = Math.min(2, window.devicePixelRatio || 1);
    if (chart.width !== Math.round(w * scale) || chart.height !== Math.round(h * scale)) {
      chart.width = Math.round(w * scale);
      chart.height = Math.round(h * scale);
    }
    const g = chart.getContext("2d");
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.clearRect(0, 0, w, h);
    const { sim } = state;
    const d = chartDirection;
    const L = w < 520 ? 84 : 128, R = 14, T = 12, B = 24;
    const t1 = sim.t, t0 = t1 - CHART_S;
    const x = (t) => L + ((t - t0) / CHART_S) * (w - L - R);
    // Stations keep their true spacing, top to bottom along the list in both directions.
    const y = (pos) => T + ((d ? line.length - pos : pos) / line.length) * (h - T - B);
    g.font = "12px Barlow, sans-serif";
    g.textBaseline = "middle";
    g.lineWidth = 1;
    line.stations.forEach((s, i) => {
      const at = y(line.stops[d][line.stopOf(d, i)]);
      const named = CHART_LABELS.includes(s.key);
      g.strokeStyle = named ? "rgba(169,180,210,0.26)" : "rgba(169,180,210,0.09)";
      g.beginPath(); g.moveTo(L, at); g.lineTo(w - R, at); g.stroke();
      if (!named) return;
      g.fillStyle = "#a9b4d2";
      g.textAlign = "right";
      g.fillText(s.key === "vaughan-metropolitan-centre" ? "Vaughan" : s.name, L - 8, at);
    });
    g.textAlign = "center";
    const every = w < 520 ? 1200 : 600;
    for (let t = Math.ceil(t0 / every) * every; t <= t1; t += every) {
      if (x(t) < L + 24 || x(t) > w - R - 24) continue;
      g.fillStyle = "#a9b4d2";
      g.fillText(clockText(t), x(t), h - 9);
    }
    g.save();
    g.beginPath(); g.rect(L, 0, w - L - R + 4, h - B + 4); g.clip();
    for (const incident of sim.incidents) {
      const type = INCIDENTS[incident.kind];
      if (!type.both && incident.direction !== d) continue;
      const at = y(line.stops[d][line.stopOf(d, incident.station)]);
      const tall = type.slow ? 44 : 12;
      g.fillStyle = "rgba(255,47,116,0.32)";
      g.fillRect(x(incident.from), at - tall / 2, x(Math.min(t1, incident.until)) - x(incident.from), tall);
    }
    const runs = new Map();
    for (const e of sim.log) {
      if (e.d !== d || e.t < t0 - 900) continue;
      if (!runs.has(e.id)) runs.set(e.id, []);
      runs.get(e.id).push([e.t, line.stops[d][e.k]]);
    }
    for (const train of sim.trains[d]) {
      if (!runs.has(train.id)) runs.set(train.id, []);
      runs.get(train.id).push([sim.t, train.pos, true]);
    }
    g.lineWidth = 1.8;
    g.lineJoin = "round";
    g.strokeStyle = meta.color;
    for (const points of runs.values()) {
      g.beginPath();
      points.forEach(([t, pos], j) => (j ? g.lineTo(x(t), y(pos)) : g.moveTo(x(t), y(pos))));
      g.stroke();
      const last = points[points.length - 1];
      if (last[2]) {
        g.fillStyle = "#ffffff";
        g.beginPath(); g.arc(x(last[0]), y(last[1]), 2.6, 0, Math.PI * 2); g.fill();
      }
    }
    g.restore();
  }

  // ---- The clock ----
  // The 3D view is the costly part. It is drawn on every frame only while the camera moves;
  // otherwise PLAY_FPS times a second, and PAUSED_FPS for the halos and rings when paused.
  const PLAY_FPS = 30, PAUSED_FPS = 12;
  let previous = null, told = 0, drawnAt = 0, slot = null;
  function frame(now) {
    if (!root.isConnected) {
      observer.disconnect();
      clearTimeout(live.timer);
      view?.dispose();
      view = null;
      return;
    }
    requestAnimationFrame(frame);
    // Back from a hidden page: read the trains now, not at the next turn.
    if (state.mode === "live" && previous !== null && now - previous > 5000) poll();
    const dt = previous === null ? 0 : Math.min(0.1, (now - previous) / 1000);
    previous = now;
    if (state.mode === "live") moveLive();
    else if (state.playing) {
      state.debt += dt * state.speed;
      while (state.debt >= STEP && state.sim.t < DAY_END) {
        step(line, state.sim);
        if (state.twin) step(line, state.twin);
        state.debt -= STEP;
      }
      if (state.sim.t >= DAY_END) {
        state.playing = false;
        state.debt = 0;
        playText();
      }
    }
    const next = Math.floor((now * ((state.mode === "live" ? !reduceMotion() : state.playing) ? PLAY_FPS : PAUSED_FPS)) / 1000);
    if (view && stage.dataset.offscreen !== "yes" && (next !== slot || view.cameraMoving())) {
      slot = next;
      view.draw(state.sim, { between: state.mode === "live" ? 1 : Math.min(1, state.debt / STEP), selected: state.station, now, dt: Math.min(0.1, (now - drawnAt) / 1000) });
      drawnAt = now;
    }
    if (now - told > 200) {
      told = now;
      tell();
      tellFollowed();
      drawChart();
    }
  }
  const layout = () => {
    // On a wide screen the panel covers the view's left side and the figures its foot.
    const beside = window.matchMedia("(min-width: 960px)").matches;
    view?.resize({ left: beside ? panel.offsetWidth + 24 : 0, top: beside ? 24 : stage.querySelector(".sim-top").offsetHeight, bottom: stage.querySelector(".sim-foot").offsetHeight });
  };
  const observer = new ResizeObserver(layout);
  const seen = new IntersectionObserver(([entry]) => { stage.dataset.offscreen = entry.isIntersecting ? "no" : "yes"; });

  root.mount = async () => {
    setChart(chartDirection);
    describe();
    playText();
    applyMode();
    tell();
    seen.observe(stage);
    observer.observe(stage);
    requestAnimationFrame(frame);
    try {
      const three = await import("./simulator-scene.mjs");
      if (!root.isConnected) return;
      if (!three.webglAvailable()) throw new Error("no WebGL");
      view = three.createScene({
        canvas, labels, line, map, colour: meta.color, reduceMotion,
        onPick: (hit) => { if (hit.train) followTrain(hit.train); else { choose(hit.station); view.flyToStation(hit.station); } },
      });
      view.useLine(line);
      view.pickTrainsFirst(state.mode === "live");
      layout();
      view.start();
      stage.classList.add("ready");
    } catch {
      stage.classList.add("flat");
      stage.append(el("p", { class: "sim-flat" }, "The 3D view needs WebGL, which this browser does not offer here. The simulation still runs: use the controls, the chart and the station list."));
    }
  };
  return [root];
}
