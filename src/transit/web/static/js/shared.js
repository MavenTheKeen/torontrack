"use strict";
// Shared by the pages and the map: small helpers, the map's saved choices, loading scripts
// on demand, and the stop page.
// One of the site's scripts, loaded in order by index.html; they share one scope.

const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const longDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", month: "short", day: "numeric", year: "numeric" });
const tripMonthFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", month: "long", year: "numeric" });
const wasteDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" });
const wasteDay = (d) => (d === torontoDay(new Date()) ? "today" : wasteDayFmt.format(new Date(`${d}T00:00:00Z`)));

function ordinal(n) {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th";
  return `${n}${suffix}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function metres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function durationText(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function lineColour(id) {
  return (lines.find((l) => l.id === id) || {}).color || "#777";
}

function torontoDay(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(date);
}

// The map is a transit map or a food map, switched from the toolbar and remembered.
const MAP_KIND_KEY = "torontrack-map-kind";

function savedMapKind() {
  try {
    const kind = localStorage.getItem(MAP_KIND_KEY);
    return ["food", "city", "weather", "streets"].includes(kind) ? kind : "transit";
  } catch {
    return "transit";
  }
}

const mapState = { view: null, kind: savedMapKind(), food: { kinds: [true, true, true, true, true], clean: false, long: false, notable: false, other: false }, city: { skate: true, swim: true, beach: true, patio: true, events: true, now: false }, streets: { traffic: true, incidents: true, cameras: true, collisions: false, hoods: false, roadwork: true, hoodKind: "assault" }, mode: "bikes", layers: { trains: true, regional: true, buses: true, bikes: true, access: true, entrances: true, roads: false, lanes: false, events: false, parking: false, bikeParking: false } };

let activeMap = null; // { map, timers, watch, data, trains, ... } while the map page is open.

// Loads a script once; one that fails is tried again at the next call. Scripts asked for
// together run in the order given.
const loadedScripts = new Map();
function loadScript(src) {
  if (!loadedScripts.has(src)) {
    loadedScripts.set(src, new Promise((resolve, reject) => {
      const script = el("script", { src });
      script.async = false;
      script.addEventListener("load", resolve);
      script.addEventListener("error", () => {
        loadedScripts.delete(src);
        script.remove();
        reject(new Error(`Could not load ${src}`));
      });
      document.head.append(script);
    }));
  }
  return loadedScripts.get(src);
}

// The map's own scripts, over half of the site's code, load when a map is first opened.
const MAP_SCRIPTS = ["guidance.js", "motion.js", "js/map-layers.js", "js/map-streets.js", "js/planner.js", "js/map-view.js"];
const loadMapScripts = () => Promise.all(MAP_SCRIPTS.map((name) => loadScript(`/static/${name}`)));

// Decorations that never stop (the weather icons, the ring around the visitor's location,
// the ring of a train that is due) are paused in the stylesheet and stepped here. Played by
// the browser, one small icon has the page drawn 60 times a second for as long as it is
// open. Icons out of view are not stepped. PACE_IDLE steps without one end the timer.
const PACED = ".wx, .me-ring, .countdown.due .ring";
const PACE_MS = 80;
const PACE_IDLE = 125;
let pacer = 0;
let pacerIdle = 0;

function pace() {
  pacerIdle = 0;
  if (!pacer && !reduceMotion()) pacer = setInterval(paceStep, PACE_MS);
}

function paceStep() {
  if (document.visibilityState !== "visible") return;
  const nodes = document.querySelectorAll(PACED);
  pacerIdle = nodes.length ? 0 : pacerIdle + 1;
  if (pacerIdle > PACE_IDLE) {
    clearInterval(pacer);
    pacer = 0;
    return;
  }
  for (const node of nodes) {
    const box = node.getBoundingClientRect();
    if (box.bottom < 0 || box.top > innerHeight || !box.width) continue;
    for (const animation of node.getAnimations({ subtree: true })) {
      if (animation.playState === "paused") animation.currentTime += PACE_MS;
    }
  }
}

// ---- The stop page (#/stop/<id>) ----

// "Stop 1234", or "Brampton Transit stop 1001" for another agency's.
function stopKicker(stop) {
  const kind = stop.agency ? `${stop.agency} stop` : "Stop";
  return stop.code ? `${kind} ${stop.code}` : kind;
}

// How a stop's arrival times are worked out, for the TTC's stops or another agency's.
function estimateNote(stopId) {
  return String(stopId).includes(":")
    ? "Times are the agency's own predictions where it publishes them; others, marked est., are estimated from the bus's live position and the scheduled time between stops."
    : "Times are TTC's predictions where it publishes them; others, marked est., are estimated from the vehicle's live position and the scheduled time between stops.";
}

function stopArrivals(data) {
  return data.arrivals.length
    ? el(
        "ul",
        { class: "sheet-list" },
        data.arrivals.map((a) =>
          el(
            "li",
            { class: "arrival-row" },
            el("span", { class: "with-badge" }, el("span", { class: `route-pill ${a.mode || "bus"}` }, a.short_name), el("span", {}, a.towards)),
            arrivalMins(a.seconds < 60 ? 0 : Math.round(a.seconds / 60), a.source === "estimate" ? el("span", { class: "muted small" }, " est.") : a.range_seconds ? el("span", { class: "muted small" }, likelyRange({ range_minutes: a.range_seconds.map((s) => Math.round(s / 60)) })) : null),
          ),
        ),
      )
    : el("p", { class: "muted" }, "No vehicles found approaching in the next hour.");
}

// A text page for each bus or streetcar stop: the same estimates as the map's panel.
async function renderStop(id) {
  const [data, traffic] = await Promise.all([
    api(`/api/stops/${encodeURIComponent(id)}`),
    api(`/api/stops/${encodeURIComponent(id)}/traffic`).catch(() => null),
  ]);
  const routes = [];
  for (const r of data.routes) {
    let entry = routes.find((x) => x.route_id === r.route_id);
    if (!entry) routes.push((entry = { ...r, towards: [] }));
    entry.towards.push(r.towards);
  }
  return [
    el("p", { class: "eyebrow" }, stopKicker(data.stop)),
    titleRow(el("h1", {}, data.stop.name), "stop", id, data.stop.name),
    el("h2", {}, "Next vehicles"),
    el("div", { class: "card stop-next" }, stopArrivals(data)),
    el("p", { class: "muted small" }, `${estimateNote(id)} They assume the vehicle keeps the schedule's pace.`),
    el("h2", {}, "Routes at this stop"),
    el(
      "ul",
      { class: "card plain-list routes-here" },
      routes.map((r) => el("li", {}, el("span", { class: "with-badge" }, el("span", { class: `route-pill ${r.mode}` }, r.short_name), el("span", {}, `${r.long_name} towards ${r.towards.join(" or ")}`)))),
    ),
    stopTraffic(traffic, routes),
    el("p", {}, el("a", { href: `#/map` }, "Open the map")),
  ];
}

// Routes that share the last few stops have the same figures: one row for them all.
function sameStretch(routes) {
  const rows = new Map();
  for (const t of routes) {
    const key = [t.metres, t.minutes, t.usual_minutes].join();
    if (rows.has(key)) rows.get(key)[1].push(t.route);
    else rows.set(key, [t, [t.route]]);
  }
  return [...rows.values()];
}

// The street on the way in: how fast buses covered the last few stops before this one,
// against the usual for the hour (/api/stops/{id}/traffic).
function stopTraffic(traffic, routes) {
  if (!traffic || !traffic.routes.length) return null;
  const pill = (routeId) => {
    const r = routes.find((x) => x.route_id === routeId);
    return el("span", { class: `route-pill ${r ? r.mode : "bus"}` }, r ? r.short_name : routeId);
  };
  return [
    el("h2", {}, "Traffic on the way in"),
    el("ul", { class: "card plain-list" }, sameStretch(traffic.routes).map(([t, ids]) => {
      const pct = Math.round((1 / t.ratio - 1) * 100);
      const pace = pct >= 5 ? `taking ${pct}% longer than usual` : pct <= -5 ? `${-pct}% quicker than usual` : "about the usual pace";
      const slow = t.slowest.ratio && t.slowest.ratio < 0.75 && t.slowest.from_name
        ? `Slowest: ${t.slowest.from_name} to ${t.slowest.to_name}.` : "";
      return el("li", {},
        el("span", { class: "with-badge" }, ids.map(pill),
          el("span", {}, `${ids.length > 1 ? "On the same streets" : `Towards ${t.towards}`}: ${pace}, ${t.minutes} min over the last ${(t.metres / 1000).toFixed(1)} km (usually ${t.usual_minutes}).`)),
        slow ? el("p", { class: "muted small" }, slow) : null);
    })),
    el("p", { class: "muted small" }, "Measured from bus and streetcar positions over the last half hour."),
  ];
}
