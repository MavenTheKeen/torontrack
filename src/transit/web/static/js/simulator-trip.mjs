// My trip (#/simulator/trip): a ride on Lines 1 and 2 with its likely wait and arrival range,
// followed in the 3D view. The forecast is worked out here, in the browser, from the past
// hour's measured arrivals (/api/subway/recent) and a small file of learned times. Also the
// forecast that Live shows while a train is held. `el`, `api` and the other helpers are the
// site scripts' shared ones.
import { createSimFrom, makeLine } from "./simulator-engine.mjs";
import { dayKind, serviceDay, serviceSeconds } from "./simulator-live.mjs";
import { HORIZON, forecast, usualTimes } from "./subway-forecast.mjs";
import { LINES, TRANSFERS, createTrips, riderAt } from "./subway-trip.mjs";

const POLL_S = 20;
const OLD_S = 420; // No arrival anywhere for this long: the data has stopped or the lines have.
const PREVIEW = 60; // Seconds of the trip a second when it is played through.
const SAVED = "simulator-trips";
const MOST_SAVED = 6;
const FPS = 30, STILL_FPS = 12;

let learnedFile = null;
async function learnedTimes() {
  learnedFile ??= fetch("/static/js/subway-learned.json").then((r) => { if (!r.ok) throw new Error("Not found"); return r.json(); });
  try { return await learnedFile; } catch (error) { learnedFile = null; throw error; }
}

// The arrivals as the forecast takes them; null when they are too old or the stations have
// changed since the times were learned.
async function recent() {
  const [data, learned] = await Promise.all([api("/api/subway/recent"), learnedTimes()]);
  const same = LINES.every((l) => data.stations[l]?.join() === learned.stations[l].join());
  const at = Date.parse(data.generated_at) / 1000;
  const newest = Math.max(-Infinity, ...Object.values(data.arrivals).map((a) => a.at(-1)?.[2] ?? -Infinity));
  const now = at - data.midnight;
  return { data, learned, at, now, same, fresh: now - newest < OLD_S, kind: dayKind(data.day) };
}

export async function held(line, kind) {
  const { data, learned, now, same, fresh } = await recent();
  if (!same || !fresh) return [];
  const { stations } = await api("/api/map");
  const found = [];
  for (const direction of "01") {
    const key = line + direction, usual = usualTimes(learned, line, direction, kind);
    const { delay, longestGap } = forecast(data.arrivals[key], now, usual, learned, key);
    if (!delay) continue;
    const at = learned.stations[line][direction === "0" ? delay.station : usual.n - 1 - delay.station];
    found.push({ direction: Number(direction), station: stations.find((s) => s.key === at)?.name || at, gap: Math.min(longestGap, HORIZON) });
  }
  return found;
}

const clockText = (t) => {
  const minutes = Math.round(t / 60) % 1440, hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "a.m." : "p.m."}`;
};
const rangeText = (a, b) => {
  const low = Math.floor(a / 60), high = Math.max(low + 1, Math.ceil(b / 60));
  return `${low} to ${high} min`;
};

function savedTrips() {
  try {
    const saved = JSON.parse(localStorage.getItem(SAVED) || "[]");
    return Array.isArray(saved) ? saved.filter((x) => x && typeof x.from === "string" && typeof x.to === "string").slice(0, MOST_SAVED) : [];
  } catch { return []; }
}
const keepTrips = (list) => { try { localStorage.setItem(SAVED, JSON.stringify(list)); return true; } catch { return false; } };

export async function renderTrip(links) {
  const [map, learned] = await Promise.all([api("/api/map"), learnedTimes()]);
  const metas = Object.fromEntries(LINES.map((id) => [id, map.lines.find((l) => l.id === id)]));
  if (LINES.some((id) => !metas[id]?.path?.length)) throw new Error("Not found");
  const nameOf = new Map(map.stations.map((s) => [s.key, s.name]));
  const name = (key) => nameOf.get(key) || key;
  const all = [...new Set(LINES.flatMap((id) => learned.stations[id]))].sort((a, b) => name(a).localeCompare(name(b)));
  const towards = (key) => metas[key[0]].directions.find((x) => x.direction_id === Number(key[1]))?.towards || "";
  const place = (key, s) => (key[1] === "0" ? s : learned.stations[key[0]].length - 1 - s); // In the station list.

  const first = savedTrips()[0] || { from: "finch", to: "union" };
  const state = {
    from: all.includes(first.from) ? first.from : all[0], to: all.includes(first.to) ? first.to : all[1],
    kind: "weekday", trips: null, plan: null, following: null, preview: null, offset: null, problem: "loading", note: "",
  };
  const line = lineOf("1", "weekday");
  function lineOf(id, kind) {
    const usual = [0, 1].map((d) => learned.times[`${id}${d}`][kind]);
    const run = usual.map((u) => u.run[2]);
    const headway = Object.fromEntries(usual[0].headway.map((s, i) => [i + 5, (s + usual[1].headway[i]) / 2]));
    const stations = learned.stations[id].map((key) => ({ key, name: name(key) }));
    return makeLine({ id, stations, measures: metas[id].station_measures, calibration: { run, headway, trip: run.map((r) => r.reduce((a, b) => a + b, 0)) } });
  }

  // ---- The view ----
  const canvas = el("canvas", { class: "sim-canvas", role: "img", "aria-label": "3D view of the trip over Lines 1 and 2. The steps on this page say the same in text." });
  const labels = el("div", { class: "sim-labels", "aria-hidden": "true" });
  const clock = el("span", { class: "sim-clock" });
  const tag = el("span", { class: "sim-tag" }, "Estimated");
  const wide = el("button", { type: "button", class: "sim-tool" }, "Whole trip");
  const near = el("button", { type: "button", class: "sim-tool" }, "Follow the rider");
  const caption = el("p", { class: "sim-caption", "aria-hidden": "true" });
  const announce = el("p", { class: "sr-only", role: "status" });

  // ---- The form ----
  const choices = (chosen) => all.map((key) => el("option", { value: key, selected: key === chosen ? "" : null }, name(key)));
  const from = el("select", {}, choices(state.from));
  const to = el("select", {}, choices(state.to));
  const swap = el("button", { type: "button", class: "button secondary small" }, "Swap");
  const save = el("button", { type: "button", class: "button secondary small" }, "Save trip");
  const savedList = el("ul", { class: "trip-saved" });
  const field = (label, control) => el("label", { class: "sim-field" }, el("span", {}, label), control);
  const arrival = el("p", { class: "trip-arrive" });
  const wait = el("p", { class: "trip-wait" });
  const warning = el("p", { class: "small trip-warning", hidden: "" });
  const steps = el("ol", { class: "trip-steps" });
  const start = el("button", { type: "button", class: "button" });
  const play = el("button", { type: "button", class: "button secondary" });
  const result = el("div", { class: "trip-result" }, arrival, wait, warning, steps, el("div", { class: "sim-act" }, start, play));
  const panel = el("form", { class: "sim-panel trip-panel", "aria-label": "Your trip" },
    el("div", { class: "sim-pair" }, field("From", from), field("To", to)),
    el("div", { class: "trip-tools" }, swap, save), savedList, result);
  panel.addEventListener("submit", (event) => event.preventDefault());

  const stage = el("section", { class: "sim-stage", "aria-label": "Your trip in 3D" }, canvas, labels,
    el("div", { class: "sim-top" },
      el("div", { class: "sim-title" }, el("h1", {}, "My trip"), tag), links,
      el("div", { class: "sim-time" }, clock, el("span", { class: "sim-tools" }, wide, near))),
    el("div", { class: "sim-foot" }, caption));
  const root = el("div", { class: "sim-page trip-page" },
    el("div", { class: "sim-main" }, stage, panel), announce,
    el("section", { class: "sim-below sim-method" },
      el("h2", {}, "How good are these times?"),
      el("p", {}, "Every time here is an estimate, worked out from the trains this site measured in the past hour. It was tested on 2,501 made-up trips over 18 days in December that it had not learned from, half of them starting while a train was held. The real arrival fell inside the range 78% of the time, against the 80% it aims for. The estimate was 2.9 minutes off on average."),
      el("p", {}, `Trains are followed on Lines 1 and 2 only. The walk between platforms is assumed: ${Object.entries(TRANSFERS).map(([key, s]) => `${s / 60} min at ${name(key)}`).join(", ")}. Times count from the platform, so add your walk into the station.`),
      el("p", { class: "muted small" }, "Saved trips stay on this device. ", el("a", { href: "https://github.com/MavenTheKeen/torontrack/blob/main/docs/forecaster.md" }, "How the forecast works and how it was tested"))));

  let view = null, sim = null, others = [], timer = 0, previous = null, slot = null, told = 0, builtAt = -Infinity;
  const say = (text) => { if (announce.textContent !== text) announce.textContent = text; };
  const now = () => (state.offset === null ? null : performance.now() / 1000 + state.offset);
  // The moment shown: the clock's, or the preview's own.
  const shown = () => (state.preview ? state.preview.t : now());
  const trip = () => state.following || state.plan;

  function showSaved() {
    const saved = savedTrips();
    savedList.hidden = !saved.length;
    savedList.replaceChildren(...saved.map((x) => {
      const use = el("button", { type: "button", class: "trip-use" }, `${name(x.from)} to ${name(x.to)}`);
      use.addEventListener("click", () => choose(x.from, x.to));
      const drop = el("button", { type: "button", class: "trip-drop", "aria-label": `Remove ${name(x.from)} to ${name(x.to)}` }, "×");
      drop.addEventListener("click", () => { keepTrips(savedTrips().filter((y) => y.from !== x.from || y.to !== x.to)); showSaved(); save.focus(); });
      return el("li", {}, use, drop);
    }));
    save.disabled = state.from === state.to || saved.some((x) => x.from === state.from && x.to === state.to);
  }

  function choose(a, b) {
    Object.assign(state, { from: a, to: b, following: null, preview: null });
    from.value = a;
    to.value = b;
    showSaved();
    replan(true);
  }

  function replan(moved = false) {
    const { trips } = state;
    if (!trips || state.problem) { state.plan = null; } else if (state.following) {
      state.following = trips.follow(state.following);
    } else if (!state.preview || moved) {
      state.plan = state.from === state.to ? null : trips.advise(state.from, state.to)?.usual ?? null;
    }
    if (moved || state.drawn !== trip()?.way.name) drawTrip();
    tell();
    if (moved) say(`${arrival.textContent} ${wait.textContent}`);
  }

  function drawTrip() {
    const t = trip();
    state.drawn = t?.way.name;
    if (!view) return;
    const legs = t ? t.legs.map((x) => ({ line: x.key[0], from: place(x.key, x.a), to: place(x.key, x.b) })) : [];
    const stops = t ? [...t.legs.map((x) => ({ line: x.key[0], at: place(x.key, x.a), text: name(x.from) })), { line: t.legs.at(-1).key[0], at: place(t.legs.at(-1).key, t.legs.at(-1).b), text: name(t.legs.at(-1).to) }] : [];
    view.showTrip(legs, stops);
    if (t) view.seeTrip(); else view.showAll();
  }

  const problemText = () => ({
    loading: "Getting the measured trains.",
    missing: `The measured trains cannot be read right now. Trying again every ${POLL_S} seconds.`,
    old: "No train has been measured on Line 1 or 2 in the last few minutes. Either the subway is closed or the data has stopped.",
    changed: "The TTC's list of stations has changed since these times were learned, so no forecast is shown.",
  })[state.problem];

  function tell() {
    const t = trip(), at = shown();
    clock.textContent = at === null ? "" : clockText(at);
    start.textContent = state.following ? "Stop following" : "Start this trip now";
    play.textContent = state.preview ? "Stop the preview" : "Play it through";
    start.disabled = !t || Boolean(state.preview);
    play.disabled = !t || Boolean(state.following);
    near.disabled = wide.disabled = !t;
    tag.textContent = state.preview ? "Preview of an estimate" : "Estimated";
    steps.hidden = !t;
    if (!t) {
      arrival.textContent = state.from === state.to ? "Pick two different stations." : state.problem ? problemText() : "No forecast for this trip right now: one of its stations has had no train in the last 45 minutes.";
      wait.textContent = "";
      warning.hidden = true;
      caption.textContent = "";
      return;
    }
    arrival.replaceChildren("Arrive ", el("strong", {}, `${clockText(t.early)} to ${clockText(t.late)}`), `, most likely about ${clockText(t.arrive)}`);
    const w = t.waitRange, due = t.legs[0].board - (now() ?? t.leave);
    wait.textContent = state.following ? "" : `Next train in ${due < 45 ? "under a minute" : `about ${Math.round(due / 60)} min`}. Likely wait ${rangeText(w[0], w[1])}.`;
    const notes = [];
    for (const key of new Set(t.legs.map((x) => x.key))) {
      const f = state.trips.ahead[key];
      if (f.delay) notes.push(`A Line ${key[0]} train towards ${towards(key)} has not moved on from ${name(learned.stations[key[0]][place(key, f.delay.station)])}. A gap of up to about ${Math.round(f.longestGap / 60)} min is forecast down the line, so the range is wider.`);
      const status = lines.find((l) => l.id === key[0])?.status;
      if (["no_service", "reduced_service"].includes(status?.status) && !notes.some((n) => n.includes(status.summary))) notes.push(`TTC notice for Line ${key[0]}: ${status.summary} The forecast does not take it into account.`);
    }
    warning.hidden = !notes.length;
    warning.textContent = notes.join(" ");
    const place3 = at === null ? null : riderAt(t, at);
    const rows = t.legs.flatMap((x, i) => [
      i ? [`Change at ${name(x.from)} to Line ${x.key[0]}`, `about ${TRANSFERS[x.from] / 60} min between platforms`, i, "changing"] : null,
      [`Line ${x.key[0]} towards ${towards(x.key)} from ${name(x.from)}`, `train about ${clockText(x.board)}`, i, "waiting"],
      [`Get off at ${name(x.to)}`, `about ${clockText(x.arrive)}, ${plural(x.b - x.a, "stop", "stops")}`, i, "riding"],
    ].filter(Boolean));
    const active = state.following || state.preview;
    steps.replaceChildren(...rows.map(([text, note, i, doing]) => el("li", { "aria-current": active && place3?.leg === i && place3.doing === doing ? "step" : null }, el("strong", {}, text), el("small", {}, note))));
    caption.textContent = active ? doingText(t, place3) : `${name(state.from)} to ${name(state.to)}: about ${Math.max(1, Math.round((t.arrive - t.leave) / 60))} min.`;
    if (state.following && place3?.doing === "arrived") { say(`You should be at ${name(state.to)}.`); state.following = null; replan(); }
  }

  function doingText(t, p) {
    const x = t.legs[p.leg];
    if (p.doing === "arrived") return `At ${name(state.to)}.`;
    if (p.doing === "changing") return `Changing to Line ${x.key[0]} at ${name(x.from)}.`;
    if (p.doing === "waiting") return `Waiting at ${name(x.from)} for the train at about ${clockText(x.board)}`;
    return `On Line ${x.key[0]}. Next: ${name(learned.stations[x.key[0]][place(x.key, Math.min(x.b, Math.floor(p.s) + 1))])}.`;
  }

  async function poll() {
    clearTimeout(timer);
    if (!root.isConnected) return;
    if (document.visibilityState === "visible") {
      try {
        const r = await recent();
        state.offset = Math.max(state.offset ?? -Infinity, r.now - performance.now() / 1000);
        state.kind = r.kind;
        state.problem = !r.same ? "changed" : !r.fresh ? "old" : null;
        state.trips = state.problem ? null : createTrips({ stations: learned.stations, arrivals: r.data.arrivals, now: r.now, date: r.data.day, kind: r.kind, learned });
        state.readAt = now();
      } catch {
        if (!state.trips || now() - state.readAt > 120) Object.assign(state, { problem: "missing", trips: null });
      }
      if (state.problem && state.following) state.following = null;
      builtAt = -Infinity;
      replan(state.first !== false);
      state.first = false;
    }
    timer = setTimeout(poll, POLL_S * 1000);
  }

  // Trains at a moment: each between its last station and the next by the forecast.
  function trainsAt(t) {
    const base = [], rest = [];
    for (const [key, f] of Object.entries(state.trips?.ahead || {})) {
      const n = learned.stations[key[0]].length, d = Number(key[1]);
      f.trains.forEach((x, i) => {
        const times = x.at.flatMap((at, s) => (at === undefined ? [] : [[s, at]]));
        if (!x.coming) times.unshift([x.s, Math.min(x.t, times[0]?.[1] ?? x.t)]);
        const k = times.findIndex(([, at]) => at > t);
        if (k < 1) return; // Not out yet, or finished.
        const [s0, t0] = times[k - 1], [s1, t1] = times[k], s = s0 + ((s1 - s0) * Math.max(0, t - t0)) / Math.max(1, t1 - t0);
        if (key[0] === "1") {
          const whole = Math.min(n - 2, Math.floor(s)), stops = line.stops[d];
          base.push({ id: i + 1, d, pos: stops[whole] + (s - whole) * (stops[whole + 1] - stops[whole]), at: null, leaves: 0 });
        } else rest.push({ line: key[0], d, at: d ? n - 1 - s : s });
      });
    }
    return { base, rest };
  }

  function frame(at) {
    if (!root.isConnected) {
      observer.disconnect();
      seen.disconnect();
      clearTimeout(timer);
      view?.dispose();
      view = null;
      return;
    }
    requestAnimationFrame(frame);
    const dt = previous === null ? 0 : Math.min(0.1, (at - previous) / 1000);
    previous = at;
    if (state.preview) {
      state.preview.t += dt * PREVIEW;
      if (state.preview.t > state.plan.arrive + 90) { state.preview = null; tell(); view?.seeTrip(); }
    }
    const t = shown();
    if (at - told > 500 && (state.preview || state.following || at - told > 5000)) { told = at; tell(); }
    const next = Math.floor((at * (state.preview ? FPS : STILL_FPS)) / 1000);
    if (!view || t === null || stage.dataset.offscreen === "yes" || (next === slot && !view.cameraMoving())) return;
    slot = next;
    const { base, rest } = trainsAt(t);
    others = rest;
    if (Math.abs(t - builtAt) > 5 || !sim || sim.trains.flat().length !== base.length) {
      builtAt = t;
      sim = createSimFrom(line, { t, trains: base });
      for (const waiting of sim.waiting) waiting.fill(0);
    } else {
      const drawn = new Map(sim.trains.flatMap((x, d) => x.map((v) => [`${d} ${v.id}`, v])));
      for (const x of base) { const v = drawn.get(`${x.d} ${x.id}`); if (v) Object.assign(v, { pos: x.pos, was: x.pos, at: null, v: 10 }); }
    }
    const rider = trip() ? riderAt(trip(), t) : null;
    view.draw(sim, { now: at, dt, others, rider: rider && { line: rider.key[0], at: place(rider.key, rider.s) } });
  }

  for (const [control, field] of [[from, "from"], [to, "to"]]) control.addEventListener("change", () => choose(field === "from" ? control.value : state.from, field === "to" ? control.value : state.to));
  swap.addEventListener("click", () => choose(state.to, state.from));
  save.addEventListener("click", () => {
    const kept = keepTrips([{ from: state.from, to: state.to }, ...savedTrips()].slice(0, MOST_SAVED));
    showSaved();
    say(kept ? "Trip saved on this device." : "This browser does not allow saving.");
  });
  const ride = () => {
    view?.follow({ d: "rider", id: "rider" });
    stage.scrollIntoView({ block: "nearest", behavior: reduceMotion() ? "auto" : "smooth" });
  };
  start.addEventListener("click", () => {
    state.following = state.following ? null : state.trips.advise(state.from, state.to)?.usual ?? null;
    replan();
    if (state.following) { ride(); say("Following your trip."); } else view?.seeTrip();
  });
  play.addEventListener("click", () => {
    state.preview = state.preview ? null : { t: state.plan.leave };
    tell();
    if (state.preview) { if (!reduceMotion()) ride(); say("Playing the trip through, a minute a second."); } else view?.seeTrip();
  });
  wide.addEventListener("click", () => view?.seeTrip());
  near.addEventListener("click", ride);

  const layout = () => {
    const beside = window.matchMedia("(min-width: 960px)").matches;
    view?.resize({ left: beside ? panel.offsetWidth + 24 : 0, top: beside ? 24 : stage.querySelector(".sim-top").offsetHeight, bottom: stage.querySelector(".sim-foot").offsetHeight });
  };
  const observer = new ResizeObserver(layout);
  const seen = new IntersectionObserver(([entry]) => { stage.dataset.offscreen = entry.isIntersecting ? "no" : "yes"; });

  root.mount = async () => {
    root.dataset.mode = "trip";
    showSaved();
    tell();
    seen.observe(stage);
    observer.observe(stage);
    requestAnimationFrame(frame);
    poll();
    try {
      const three = await import("./simulator-scene.mjs");
      if (!root.isConnected) return;
      if (!three.webglAvailable()) throw new Error("no WebGL");
      view = three.createScene({ canvas, labels, line, map, colour: metas["1"].color, reduceMotion, onPick: () => {} });
      layout();
      view.start();
      drawTrip();
      stage.classList.add("ready");
    } catch {
      stage.classList.add("flat");
      stage.append(el("p", { class: "sim-flat" }, "The 3D view needs WebGL, which this browser does not offer here. The times and steps still work."));
    }
  };
  return [root];
}
