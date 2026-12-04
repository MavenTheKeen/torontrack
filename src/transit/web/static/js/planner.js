"use strict";
// Trip planner and step-by-step guidance.
// One of the site's scripts, loaded in order by index.html; they share one scope.

// Trip planner (docs/planner.md): OpenTripPlanner on the published TTC and regional
// timetables. It is optional; the map shows the Directions button only when it is running.
const PLAN_TRANSIT = "#475569";
const PLAN_MODES = { subway: "Subway", tram: "Streetcar", bus: "Bus", rail: "Train", ferry: "Ferry" };
const PLAN_NAME_M = 150;

// Ways to travel a visitor can switch off; walking is always allowed. Bike Share starts off.
const PLAN_MODE_CHOICES = [["subway", "Subway"], ["tram", "Streetcar"], ["bus", "TTC bus"], ["rail", "Regional train"], ["regional_bus", "Regional bus"], ["bike_share", "Bike Share"]];
const PLAN_DEFAULT_MODES = ["subway", "tram", "bus", "rail", "regional_bus"];
const PLAN_PREFS_KEY = "torontrack.plan";

// The travel modes and step-free choice are remembered on this device only.
function planPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(PLAN_PREFS_KEY) || "{}");
    const known = new Set(PLAN_MODE_CHOICES.map(([m]) => m));
    return {
      modes: Array.isArray(saved.modes) ? saved.modes.filter((m) => known.has(m)) : PLAN_DEFAULT_MODES,
      stepFree: saved.stepFree === true,
    };
  } catch {
    return { modes: PLAN_DEFAULT_MODES, stepFree: false };
  }
}

function savePlanPrefs(p) {
  try {
    localStorage.setItem(PLAN_PREFS_KEY, JSON.stringify({ modes: p.modes, stepFree: p.stepFree }));
  } catch {
    /* Private browsing or storage turned off: the choice lasts for this visit. */
  }
}

function newPlan() {
  const prefs = planPrefs();
  return { from: null, to: null, pick: "from", when: "now", at: "", stepFree: prefs.stepFree, modes: [...prefs.modes], query: { from: null, to: null }, result: null, chosen: 0, loading: false, error: null, seq: 0 };
}

// Suggestions for a typed place: stations and stops from the map's own data first, then
// addresses, places and intersections from /api/places, nearest the map's centre.
const SUGGEST_MS = 200;
const PLACE_KINDS = { address: "Address", intersection: "Intersection", aerodrome: "Airport", building: "Building" };

function localPlaces(view, text) {
  const query = searchKey(text);
  if (query.length < 2) return [];
  const stations = view.data.stations.filter((s) => searchKey(s.name).includes(query)).slice(0, 3)
    .map((s) => ({ name: `${s.name} station`, detail: "Subway", coord: [s.lon, s.lat] }));
  const regional = ((view.regional || {}).stations || []).filter((s) => searchKey(s.name).includes(query)).slice(0, 2)
    .map((s) => ({ name: `${s.name} GO`, detail: "Regional train", coord: [s.lon, s.lat] }));
  const stops = query.length < 3 ? [] : [...view.surfaceStops.values()].filter((s) => s[1] === query || searchKey(s[2]).includes(query)).slice(0, 3)
    .map((s) => ({ name: s[2], detail: s[1] ? `Stop ${s[1]}` : "Stop", coord: [s[4], s[3]] }));
  return [...stations, ...regional, ...stops];
}

async function findPlaces(view, text) {
  if (text.trim().length < 2) return [];
  const centre = view.me || [view.map.getCenter().lng, view.map.getCenter().lat];
  try {
    const body = await api(`/api/places?${new URLSearchParams({ q: text, near: `${centre[1].toFixed(5)},${centre[0].toFixed(5)}` })}`);
    return body.places.map((p) => ({ name: p.name, detail: [PLACE_KINDS[p.kind] || sentence(p.kind), p.detail].filter(Boolean).join(" · "), coord: [p.lon, p.lat] }));
  } catch {
    return []; // Search not built or unavailable; stations and stops still match.
  }
}

function suggestionList(items, attr) {
  return items.map((item, i) => el("li", { role: "option" }, el("button", { type: "button", [attr]: String(i) }, el("span", {}, item.name), item.detail ? el("span", { class: "muted small" }, item.detail) : null)));
}

function suggestPlanPlaces(view, key, text) {
  clearTimeout(view.suggestTimer);
  const list = view.sheetBody.querySelector(`#plan-suggest-${key}`);
  if (!list) return;
  const seq = (view.suggestSeq = (view.suggestSeq || 0) + 1);
  const show = (items) => {
    view.suggestions = { key, items };
    fill(list, suggestionList(items, "data-plan-choose"));
    list.previousElementSibling?.querySelector("input")?.setAttribute("aria-expanded", String(items.length > 0));
  };
  const local = localPlaces(view, text);
  show(local);
  view.suggestTimer = setTimeout(async () => {
    const found = await findPlaces(view, text);
    if (seq === view.suggestSeq && activeMap === view) show([...local, ...found].slice(0, 9));
  }, SUGGEST_MS);
}

function textOn(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 160 ? "#141d3b" : "#ffffff";
}

function durationText(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function insidePlanner(view, [lon, lat]) {
  const [west, south, east, north] = view.planner.extent;
  return lon >= west && lon <= east && lat >= south && lat <= north;
}

// A tapped point is named after the nearest station or stop, if one is close.
function planPlace(view, coord) {
  let best = [PLAN_NAME_M, null];
  const consider = (lon, lat, name) => {
    const m = metres(coord, [lon, lat]);
    if (m < best[0]) best = [m, name];
  };
  for (const s of view.data.stations) consider(s.lon, s.lat, s.name);
  for (const s of (view.regional || {}).stations || []) consider(s.lon, s.lat, s.name);
  for (const s of view.surfaceStops.values()) consider(s[4], s[3], s[2]);
  return { coord, name: best[1] ? `Near ${best[1]}` : "Point on the map" };
}

function addPlanLayers(view) {
  const map = view.map;
  const c = prefersDark() ? { fill: "#1c1f25", ink: "#eef1f8" } : { fill: "#ffffff", ink: "#141d3b" };
  const transit = ["all", ["==", ["geometry-type"], "LineString"], ["!", ["get", "walk"]]];
  map.addSource("plan", { type: "geojson", data: featureCollection([]) });
  // An ink outline sets the trip apart from the network lines it runs along.
  map.addLayer({ id: "plan-casing", type: "line", source: "plan", filter: transit, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.ink, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 8, 16, 14] } }, "trains-halo");
  map.addLayer({ id: "plan-transit", type: "line", source: "plan", filter: transit, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 4.5, 16, 8] } }, "trains-halo");
  map.addLayer({ id: "plan-walk", type: "line", source: "plan", filter: ["all", ["==", ["geometry-type"], "LineString"], ["get", "walk"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.ink, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3, 16, 5], "line-dasharray": [0.2, 1.8] } }, "trains-halo");
  map.addLayer({ id: "plan-ends", type: "circle", source: "plan", filter: ["==", ["geometry-type"], "Point"], paint: {
    "circle-radius": 7, "circle-color": ["case", ["==", ["get", "end"], "to"], c.ink, c.fill], "circle-stroke-color": ["case", ["==", ["get", "end"], "to"], c.fill, c.ink], "circle-stroke-width": 3,
  } });
}

function drawPlan(view) {
  const p = view.plan;
  const source = view.map.getSource("plan");
  if (!source) return;
  const features = [];
  const trip = p && p.result && p.result.itineraries[p.chosen];
  for (const leg of trip ? trip.legs : []) {
    const bike = leg.mode === "bicycle";
    if (leg.path.length > 1) features.push({ type: "Feature", geometry: { type: "LineString", coordinates: leg.path }, properties: { walk: !leg.network && !bike, color: bike ? DOCK_COLOURS.ok : leg.color || PLAN_TRANSIT } });
  }
  if (p && p.from) features.push(point(p.from.coord, { end: "from" }));
  if (p && p.to) features.push(point(p.to.coord, { end: "to" }));
  source.setData(featureCollection(features));
}

function fitPlan(view) {
  const trip = view.plan.result && view.plan.result.itineraries[view.plan.chosen];
  const coords = trip ? trip.legs.flatMap((l) => l.path) : [];
  if (coords.length < 2) return;
  const lons = coords.map((c) => c[0]);
  const lats = coords.map((c) => c[1]);
  const wide = window.matchMedia("(min-width: 720px)").matches;
  view.map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], {
    padding: wide ? { top: 140, bottom: 40, left: 420, right: 60 } : { top: 140, bottom: Math.round(window.innerHeight * 0.55), left: 30, right: 30 },
    maxZoom: 16, duration: reduceMotion() ? 0 : 700,
  });
}

function setPlanEnd(view, key, place) {
  const p = view.plan;
  if (!insidePlanner(view, place.coord)) {
    p.error = "The planner covers Toronto, Brampton, Mississauga and York Region, north to Keswick.";
  } else {
    p[key] = place;
    p.query[key] = null; // Show the chosen place, not what was typed.
    p.error = null;
    p.pick = key === "from" && !p.to ? "to" : null;
  }
  drawPlan(view);
  if (p.from && p.to && !p.error) runPlan(view);
  else openSheet(view, "plan");
}

async function runPlan(view) {
  const p = view.plan;
  const seq = ++p.seq;
  Object.assign(p, { loading: true, error: null, result: null, chosen: 0 });
  openSheet(view, "plan");
  drawPlan(view);
  const query = new URLSearchParams({ from: `${p.from.coord[1]},${p.from.coord[0]}`, to: `${p.to.coord[1]},${p.to.coord[0]}` });
  if (p.when !== "now" && p.at) {
    query.set("at", p.at);
    if (p.when === "arrive") query.set("arrive", "true");
  }
  if (p.stepFree) query.set("step_free", "true");
  query.set("modes", p.modes.join(","));
  try {
    const result = await api(`/api/plan?${query}`);
    if (seq !== p.seq || activeMap !== view) return;
    p.result = result;
    if (!result.itineraries.length) p.error = "No trips found for that time.";
  } catch {
    if (seq !== p.seq) return;
    p.error = "The trip planner is unavailable right now. Try again in a minute.";
  }
  p.loading = false;
  if (view.selected && view.selected.kind === "plan") openSheet(view, "plan");
  drawPlan(view);
  fitPlan(view);
}

function planPill(leg) {
  const colour = leg.color || PLAN_TRANSIT;
  return el("span", { class: "plan-pill", style: { background: colour, color: textOn(colour) }, title: PLAN_MODES[leg.mode] || leg.mode }, leg.route || PLAN_MODES[leg.mode] || leg.mode);
}

function planSteps(trip, stepFree = false) {
  const steps = [];
  trip.legs.forEach((leg, i) => {
    if (leg.mode === "bicycle") {
      const turns = (leg.steps || []).filter((s) => s.street && s.action !== "depart");
      steps.push(el("li", { class: "plan-step bike" }, iconSvg("bike", { size: 20 }), el("span", {},
        el("strong", {}, `${timeFmt.format(new Date(leg.start))} `),
        `Ride a Bike Share bike ${durationText(leg.seconds)} (${numberFmt.format(Math.round(leg.metres / 10) * 10)} m)${leg.from ? ` from ${leg.from}` : ""} to ${leg.to || "your destination"}`,
        turns.length ? el("span", { class: "plan-turns" }, turns.slice(0, 4).map((s) => el("span", { class: "plan-turn" }, iconSvg(STEP_ICONS[s.action] || "straight", { size: 14 }), stepText(s)))) : null)));
      return;
    }
    if (!leg.network) {
      if (leg.seconds >= 30) {
        const turns = (leg.steps || []).filter((s) => s.street && s.action !== "depart");
        steps.push(el("li", { class: "plan-step walk" }, iconSvg("walk", { size: 20 }), el("span", {},
          `Walk ${durationText(leg.seconds)} (${numberFmt.format(Math.round(leg.metres / 10) * 10)} m) to ${leg.to || (i === trip.legs.length - 1 ? "your destination" : "the stop")}`,
          turns.length ? el("span", { class: "plan-turns" }, turns.slice(0, 4).map((s) => el("span", { class: "plan-turn" }, iconSvg(STEP_ICONS[s.action] || "straight", { size: 14 }), stepText(s)))) : null)));
      }
      return;
    }
    const door = (icon, text) => el("span", { class: "plan-door" }, iconSvg(icon, { size: 14 }), text);
    steps.push(el(
      "li",
      { class: "plan-step" },
      planPill(leg),
      el("span", {},
        leg.entrance ? door(leg.entrance.step_free ? "stepfree" : "entrance", `Enter by ${doorText(leg.entrance)}`) : null,
        leg.entrance === null && stepFree ? door("stepfree", "No step-free entrance is mapped here; check before you go") : null,
        el("strong", {}, `${timeFmt.format(new Date(leg.start))} `), `${PLAN_MODES[leg.mode] || "Transit"} from ${leg.from}`,
        leg.headsign ? el("span", { class: "muted" }, ` towards ${leg.headsign}`) : null,
        leg.delay_minutes !== null && leg.delay_minutes !== undefined ? [" · ", regionalDelay(leg.delay_minutes)] : null,
        el("br"),
        el("strong", {}, `${timeFmt.format(new Date(leg.end))} `), `Get off at ${leg.to}`,
        leg.exit ? door(leg.exit.step_free ? "stepfree" : "entrance", `Exit by ${doorText(leg.exit)}`) : null,
        leg.exit === null && stepFree ? door("stepfree", "No step-free exit is mapped here; check before you go") : null,
        // TTC's alert text starts with the station's name, so it is shown as it is.
        (leg.outages || []).flatMap((o) => o.alerts).map((text) => el("span", { class: "plan-warn" }, iconSvg("elevator", { size: 14 }), text)),
        leg.last_train ? el("span", { class: "plan-warn" }, leg.last_train === "last"
          ? "The last train of the night from here in this direction"
          : "One of the last trains of the night; the last leaves within 20 minutes") : null,
      ),
    ));
  });
  return el("ol", { class: "plan-steps" }, steps);
}

function planTrips(view) {
  const p = view.plan;
  return el("ol", { class: "plan-trips" }, p.result.itineraries.map((trip, i) => {
    const transit = trip.legs.filter((l) => l.network);
    const bike = trip.legs.some((l) => l.mode === "bicycle");
    return el("li", {}, el(
      "button",
      { type: "button", class: "plan-trip", "aria-pressed": String(i === p.chosen), "data-plan-trip": String(i) },
      el("span", { class: "plan-trip-top" }, el("span", {}, `${timeFmt.format(new Date(trip.start))} – ${timeFmt.format(new Date(trip.end))}`), el("strong", {}, durationText(trip.seconds))),
      el("span", { class: "plan-pills" }, bike ? el("span", { class: "plan-pill bike", title: "Bike Share" }, iconSvg("bike", { size: 14 })) : null,
        transit.length ? transit.map(planPill) : bike ? null : el("span", { class: "muted" }, "Walk the whole way")),
      el("span", { class: "muted small" }, `${transit.length > 1 ? plural(transit.length - 1, "transfer", "transfers") : transit.length ? "No transfers" : ""}${transit.length ? " · " : ""}${numberFmt.format(Math.round(trip.walk_metres / 10) * 10)} m walking`),
      trip.on_time ? el("span", { class: "small" }, p.when === "arrive"
        ? `Leave by ${timeFmt.format(new Date(trip.on_time.leave_by))} to arrive on time about 9 times in 10`
        : `About 9 times in 10 you arrive by ${timeFmt.format(new Date(trip.on_time.arrive_by))}`) : null,
      trip.outages && trip.outages.length ? el("span", { class: "warn small" }, `Elevator or escalator out at ${trip.outages.map((o) => o.station).join(", ")}`) : null,
      trip.last_train ? el("span", { class: "warn small" }, "Depends on one of the last trains tonight") : null,
    ));
  }));
}

function planSheet(view) {
  const p = view.plan;
  const slot = (key, label) => [
    el(
      "div",
      { class: "plan-slot" },
      el("span", { class: `plan-end ${key}`, "aria-hidden": "true" }),
      el("label", { class: "plan-slot-text" }, el("span", { class: "muted small" }, label),
        el("input", {
          type: "text", class: "plan-input", "data-plan-query": key, autocomplete: "off", enterkeyhint: "search", spellcheck: "false",
          value: p.query[key] ?? (p[key] ? p[key].name : ""), role: "combobox", "aria-expanded": "false", "aria-controls": `plan-suggest-${key}`,
          placeholder: p.pick === key ? "Type an address, or tap the map" : "Address, place, station or stop",
        })),
      el("button", { type: "button", class: "chip small icon-chip", "aria-pressed": String(p.pick === key), "data-plan-pick": key, "aria-label": `Choose ${label.toLowerCase()} on the map`, title: "Choose on the map" }, iconSvg("pin", { size: 18 })),
    ),
    el("ul", { class: "plan-suggest", id: `plan-suggest-${key}`, role: "listbox", "aria-label": `${label} suggestions` }),
  ];
  const whenSelect = el("select", { "data-plan-when": "1", "aria-label": "When" },
    [["now", "Leave now"], ["depart", "Leave at"], ["arrive", "Arrive by"]].map(([value, label]) => el("option", { value, selected: p.when === value ? "selected" : null }, label)));
  const trip = p.result && p.result.itineraries[p.chosen];
  return [
    el("p", { class: "sheet-kicker" }, "Trip planner"),
    el("h2", {}, "Directions"),
    slot("from", "From"),
    slot("to", "To"),
    el("p", { class: "plan-actions" },
      el("button", { type: "button", class: "linkish small", "data-plan-me": "1" }, "Start from my location"),
      p.from || p.to ? el("button", { type: "button", class: "linkish small", "data-plan-swap": "1" }, "Swap") : null),
    el("div", { class: "plan-when" }, whenSelect, p.when !== "now" ? el("input", { type: "datetime-local", "data-plan-at": "1", value: p.at, "aria-label": "Date and time" }) : null),
    el("div", { class: "plan-modes", role: "group", "aria-label": "Travel by" },
      el("span", { class: "muted small" }, "Travel by"),
      PLAN_MODE_CHOICES.map(([mode, label]) => el("button", { type: "button", class: "chip small", "aria-pressed": String(p.modes.includes(mode)), "data-plan-mode": mode }, label))),
    el("label", { class: "plan-option" }, el("input", { type: "checkbox", "data-plan-stepfree": "1", checked: p.stepFree ? "checked" : null }), "Step-free trips: elevators and ramps, no stairs"),
    p.stepFree ? el("p", { class: "muted small" }, "Uses only stations and stops TTC lists as accessible, and lists trips without a reported elevator outage first. Elevators can fail without notice.") : null,
    p.modes.includes("bike_share") ? el("p", { class: "muted small" }, "Bike Share uses live bikes and docks at each station. A ride over 30 minutes costs extra.") : null,
    p.loading ? el("p", { class: "muted" }, "Finding trips…") : null,
    p.error ? el("p", { class: "warn" }, p.error) : null,
    p.result && p.result.itineraries.length ? [planTrips(view), trip ? [
      el("p", { class: "plan-start" },
        el("button", { type: "button", class: "button", "data-guide": "gps" }, iconSvg("navigate", { size: 18 }), "Start"),
        el("button", { type: "button", class: "button secondary", "data-guide": "simulated", title: "Run through this trip on its timetable, ten times faster" }, "Preview")),
      el("p", { class: "sheet-label" }, "Steps"), planSteps(trip, p.stepFree)] : null] : null,
    el("p", { class: "muted small" }, "TTC and neighbouring buses use live times where the feed covers the ride; regional trains use the timetable. On-time estimates come from how these TTC rides ran over the last four weeks; they do not cover subway ride times or unusual events. Walking routes, addresses and places use OpenStreetMap. Your travel choices are kept on this device."),
  ];
}

function planHere(view, coord, name) {
  if (!view.planner || !insidePlanner(view, coord)) return null;
  const data = { "data-plan-coord": coord.join(","), "data-plan-name": name };
  return el("p", { class: "plan-actions" },
    el("button", { type: "button", class: "linkish small", "data-plan-set": "from", ...data }, "Directions from here"),
    el("button", { type: "button", class: "linkish small", "data-plan-set": "to", ...data }, "Directions to here"));
}

function planFromMe(view) {
  const use = (coord) => setPlanEnd(view, "from", { coord, name: "Your location" });
  if (view.me) return use(view.me);
  if (!("geolocation" in navigator) || !window.isSecureContext) {
    view.plan.error = LOCATION_UNSUPPORTED;
    return openSheet(view, "plan");
  }
  const once = watchLocation(
    (position) => { once.stop(); use([position.coords.longitude, position.coords.latitude]); },
    (error) => { once.stop(); view.plan.error = locationErrorText(error); openSheet(view, "plan"); },
    { maximumAge: 30000 },
  );
}

// ---- Guidance mode (docs/navigation.md) -----------------------------------------------
// guidance.js decides what to show from each position; this part draws it. The position
// comes from a location source, so real GPS and the simulated preview share everything.
const GUIDE_ZOOM = 16.5;
// Vehicle positions arrive every 10 s and the server caches stop estimates for 15 s.
const LIVE_WAIT_MS = 15000;

function addGuideLayers(view) {
  const map = view.map;
  const ratio = 2;
  const size = 34 * ratio;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2 - 2 * ratio, 0, 2 * Math.PI);
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2 - 4.5 * ratio, 0, 2 * Math.PI);
  ctx.fillStyle = "#58a6f0";
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(size / 2, 7 * ratio);
  ctx.lineTo(size / 2 + 7 * ratio, 25 * ratio);
  ctx.lineTo(size / 2, 20.5 * ratio);
  ctx.lineTo(size / 2 - 7 * ratio, 25 * ratio);
  ctx.closePath();
  ctx.fillStyle = "#ffffff";
  ctx.fill();
  map.addImage("guide-me", ctx.getImageData(0, 0, size, size), { pixelRatio: ratio });
  map.addSource("guide-me", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "guide-me", type: "symbol", source: "guide-me", layout: {
    "icon-image": "guide-me", "icon-rotate": ["get", "heading"], "icon-rotation-alignment": "map",
    "icon-allow-overlap": true, "icon-ignore-placement": true,
  } });
}

async function requestWakeLock(guide) {
  try {
    guide.wakeLock = await navigator.wakeLock?.request("screen");
  } catch {
    /* Not supported or not allowed: the screen may dim; guidance still works. */
  }
}

function startGuidance(view, kind) {
  const p = view.plan;
  const trip = p && p.result && p.result.itineraries[p.chosen];
  if (!trip) return;
  stopGuidance(view, { keepPlan: true });
  const source = kind === "simulated" ? simulatedLocationSource(trip) : browserLocationSource();
  const guide = { trip, source, state: newGuidance(trip), follow: true, info: null, wakeLock: null, live: null, liveTimer: null, alerted: new Set(), error: null };
  view.guide = guide;
  view.sheet.classList.remove("open");
  view.page.classList.add("guiding");
  renderGuidance(view);
  requestWakeLock(guide);
  source.start((fix) => onGuideFix(view, guide, fix), (error) => {
    guide.error = error.message;
    renderGuidance(view);
  });
}

function stopGuidance(view, { keepPlan = false } = {}) {
  const guide = view.guide;
  if (!guide) return;
  guide.source.stop();
  clearInterval(guide.liveTimer);
  guide.wakeLock?.release?.().catch(() => {});
  view.guide = null;
  view.page.classList.remove("guiding");
  const source = view.map.getSource("guide-me");
  if (source) source.setData(featureCollection([]));
  view.map.easeTo({ bearing: 0, duration: reduceMotion() ? 0 : 500 });
  if (!keepPlan && view.plan) openSheet(view, "plan");
}

function onGuideFix(view, guide, fix) {
  if (view.guide !== guide) return;
  const info = updateGuidance(guide.state, fix);
  guide.info = info;
  guide.fix = fix;
  const heading = fix.heading ?? guide.lastHeading ?? 0;
  if (fix.heading !== null && fix.heading !== undefined && (fix.speed ?? 1) > 0.5) guide.lastHeading = fix.heading;
  view.map.getSource("guide-me").setData(featureCollection([point([fix.lon, fix.lat], { heading })]));
  if (guide.follow) {
    view.map.easeTo({
      center: [fix.lon, fix.lat], zoom: Math.max(view.map.getZoom(), GUIDE_ZOOM), bearing: guide.lastHeading ?? 0,
      padding: { top: 150, bottom: 150 }, duration: reduceMotion() ? 0 : 900,
    });
  }
  // A buzz when it is time to act: the stop before yours, and arrival.
  const cue = info.phase === "ride" && info.stopsLeft === 1 ? `last-stop-${info.legIndex}` : info.phase === "arrived" ? "arrived" : null;
  if (cue && !guide.alerted.has(cue)) {
    guide.alerted.add(cue);
    navigator.vibrate?.([200, 100, 200]);
  }
  watchLiveArrivals(view, guide, info);
  renderGuidance(view);
  if (info.phase === "arrived") guide.source.stop();
}

// While waiting for a TTC bus or streetcar, show the live estimate for that stop and route.
function watchLiveArrivals(view, guide, info) {
  const leg = info.leg;
  const wanted = info.phase === "wait" && guide.source.kind === "gps" && leg && leg.network === "ttc" && ["bus", "tram"].includes(leg.mode) && info.stopId;
  const key = wanted ? `${info.stopId}:${leg.route}` : null;
  if (key === guide.liveKey) return;
  guide.liveKey = key;
  guide.live = null;
  clearInterval(guide.liveTimer);
  if (!key) return;
  const load = async () => {
    try {
      const data = await api(`/api/stops/${encodeURIComponent(info.stopId)}`);
      if (view.guide !== guide || guide.liveKey !== key) return;
      const next = data.arrivals.filter((a) => a.short_name === leg.route).sort((a, b) => a.seconds - b.seconds)[0];
      guide.live = next ? { seconds: next.seconds, at: Date.now() } : { none: true };
      renderGuidance(view);
    } catch {
      /* The scheduled time stays on screen. */
    }
  };
  load();
  guide.liveTimer = setInterval(load, LIVE_WAIT_MS);
}

function guideLegPill(leg, current, done) {
  const cls = `guide-leg${current ? " current" : ""}${done ? " done" : ""}`;
  if (leg.mode === "bicycle") return el("span", { class: cls, title: "Bike Share" }, iconSvg("bike", { size: 16 }));
  if (!leg.network) return el("span", { class: cls, title: "Walk" }, iconSvg("walk", { size: 16 }));
  const colour = leg.color || PLAN_TRANSIT;
  return el("span", { class: cls }, el("span", { class: "plan-pill", style: { background: colour, color: textOn(colour) } }, leg.route || PLAN_MODES[leg.mode]));
}

function renderGuidance(view) {
  const guide = view.guide;
  if (!guide) return;
  const info = guide.info;
  const top = view.guideTop;
  const bar = view.guideBar;
  if (guide.error) {
    fill(top, el("div", { class: "guide-main" }, iconSvg("locate", { size: 30 }), el("div", { class: "guide-text" }, el("p", { class: "guide-title" }, "Location unavailable"), el("p", { class: "guide-detail" }, guide.error))));
  } else if (!info) {
    fill(top, el("div", { class: "guide-main" }, iconSvg("locate", { size: 30 }), el("div", { class: "guide-text" }, el("p", { class: "guide-title" }, "Finding your location…"))));
  } else {
    let detail = info.detail;
    if (info.phase === "arrived") detail = view.plan?.to?.name || detail;
    if (info.phase === "wait" && guide.live) {
      detail = guide.live.none
        ? `No ${info.leg.route} on its way to this stop right now`
        : `Next ${info.leg.route} ${guide.live.seconds < 60 ? "is arriving" : `in ${Math.round(guide.live.seconds / 60)} min`} · live estimate`;
    }
    fill(top,
      el("div", { class: `guide-main phase-${info.phase}` },
        el("span", { class: "guide-icon" }, iconSvg(info.icon, { size: 30 })),
        el("div", { class: "guide-text" },
          info.distance !== undefined && info.phase === "walk" ? el("p", { class: "guide-distance" }, distanceText(info.distance)) : null,
          el("p", { class: "guide-title" }, info.title),
          el("p", { class: "guide-detail" }, detail))),
      info.offRoute ? el("p", { class: "guide-offroute" }, "You seem to be off the route.", el("button", { type: "button", class: "linkish", "data-guide-replan": "1" }, "Re-plan from here")) : null,
    );
  }
  const legs = guide.trip.legs;
  const current = info ? info.legIndex : 0;
  fill(bar,
    el("div", { class: "guide-legs" }, legs.map((leg, i) => guideLegPill(leg, i === current && info?.phase !== "arrived", i < current || info?.phase === "arrived"))),
    el("div", { class: "guide-row" },
      el("span", { class: "guide-eta" }, el("strong", {}, timeFmt.format(new Date(guide.trip.end))), " arrival", guide.source.kind === "simulated" ? el("span", { class: "guide-preview" }, "Preview") : null),
      guide.follow ? null : el("button", { type: "button", class: "button secondary small", "data-guide-recenter": "1" }, iconSvg("navigate", { size: 16 }), "Recenter"),
      el("button", { type: "button", class: "button secondary small", "data-safety": "1", "aria-label": "Safety" }, iconSvg("shield", { size: 16 })),
      el("button", { type: "button", class: "button danger small", "data-guide-end": "1" }, info?.phase === "arrived" ? "Done" : "End")),
  );
}
