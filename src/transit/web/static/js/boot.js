"use strict";
// Navigation, the data, year and explore pages, and start-up.
// One of the site's scripts, loaded in order by index.html; they share one scope.

document.addEventListener("click", (event) => {
  const link = event.target.closest && event.target.closest('main a[href^="#/line/"]');
  if (heroFrom) heroFrom.style.viewTransitionName = "";
  heroFrom = null;
  const row = link && link.closest("li, .card");
  const from = row && row.querySelector(".badge");
  if (from && document.startViewTransition && !reduceMotion()) {
    from.style.viewTransitionName = "line-hero";
    heroFrom = from;
  }
}, true);

function show(content, { refresh }) {
  const nodes = [content].flat(Infinity).filter(Boolean);
  let heroTo = null;
  const swap = () => {
    main.classList.toggle("entering", !refresh);
    nodes.forEach((node, i) => node.style && node.style.setProperty("--i", Math.min(i, 10)));
    main.replaceChildren(...nodes);
    for (const node of nodes) if (typeof node.mount === "function") node.mount();
    if (heroFrom) {
      heroTo = main.querySelector("h1 .badge");
      if (heroTo) heroTo.style.viewTransitionName = "line-hero";
    }
  };
  if (!refresh && document.startViewTransition && !reduceMotion() && !document.body.classList.contains("map-mode")) {
    // A transition is skipped when another navigation starts first; its `ready` promise
    // then rejects with an AbortError that is expected and needs no handling.
    const transition = document.startViewTransition(swap);
    transition.ready.catch(() => {});
    transition.finished.finally(() => {
      if (heroTo) heroTo.style.viewTransitionName = "";
      if (heroFrom) heroFrom.style.viewTransitionName = "";
      heroFrom = null;
    });
  } else {
    swap();
    if (heroTo) heroTo.style.viewTransitionName = "";
    if (heroFrom) heroFrom.style.viewTransitionName = "";
    heroFrom = null;
  }
}

function setHeaderHeight() {
  const bar = document.querySelector(".site-bar");
  if (bar) document.documentElement.style.setProperty("--header-h", `${bar.offsetHeight}px`);
}

// Installable app (static/sw.js). Service workers need a secure context, which localhost is.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
}

// The data tracker (#/data). Counts come from the server every refresh; in between, each
// counter climbs at its source's rate over the last 24 hours, so the page reads live
// without asking the database every second.
const DATA_GROUPS = [
  ["collected", "Collected by this site", "Read from live feeds every 10 seconds to 15 minutes, around the clock."],
  ["derived", "Measured from what was collected", "Rebuilt every 15 minutes by the dbt models."],
  ["loaded", "Loaded from open data", "Published datasets, refreshed daily when the source changes."],
];

function tickingCount(value, perDay) {
  if (!perDay) return el("span", {}, numberFmt.format(value));
  return el("span", { "data-tick": value, "data-rate": perDay / 86400, "data-at": Date.now() }, numberFmt.format(value));
}

setInterval(() => {
  for (const node of document.querySelectorAll("[data-tick]")) {
    const grown = Number(node.dataset.tick) + Number(node.dataset.rate) * ((Date.now() - Number(node.dataset.at)) / 1000);
    node.textContent = numberFmt.format(Math.floor(grown));
  }
}, 1000);

const PAGE_NAMES = { status: "Status", map: "Map", line: "Line pages", station: "Station pages", stop: "Stop pages", reliability: "Reliability", findings: "Findings", forecast: "Arrival forecasts", events: "Events", pipeline: "Pipeline status", data: "Data tracker", wrapped: "The year in data", explore: "Explore", simulator: "Line 1 simulator" };

async function renderData() {
  const data = await api("/api/data");
  const collectedPerDay = data.collected_per_day;
  const growth = data.growth;
  const dayLabel = new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric" });
  return [
    el("h1", {}, "Data on this site"),
    el("p", { class: "muted" }, "Everything Torontrack has collected, measured and loaded, counted live."),
    el("div", { class: "card tracker-total" },
      el("p", { class: "tracker-number" }, tickingCount(data.total_rows, collectedPerDay)),
      el("p", { class: "muted" }, `records in all · about ${numberFmt.format(Math.round(collectedPerDay))} more a day · ${(data.database_bytes / 1e9).toFixed(1)} GB database`)),
    DATA_GROUPS.map(([group, title, note]) => {
      const sources = data.sources.filter((s) => s.group === group);
      return sources.length ? [
        el("h2", {}, title),
        el("p", { class: "muted small" }, note),
        el("ul", { class: "grid bare" }, sources.map((s) => el("li", { class: "card stat" },
          el("b", {}, tickingCount(s.rows, s.per_day)),
          el("span", {}, s.label),
          s.per_day ? el("span", {}, `+${numberFmt.format(s.per_day)} in the last 24 hours`) : null))),
      ] : null;
    }),
    growth.series.length ? [
      el("h2", {}, `Collected per day, last ${growth.days.length} days`),
      findingChart({
        kind: "lines",
        x: growth.days.map((d) => dayLabel.format(new Date(`${d}T12:00:00`))),
        y_label: "Records per day",
        series: growth.series.map((s) => ({ name: s.label, values: s.values })),
      }),
      el("p", { class: "muted small" }, "Toronto days. Today is still filling. A dip is a day the collector was down or the agency's feed was."),
    ] : null,
    data.page_views && data.page_views.pages.length ? [
      el("h2", {}, `Page views, last ${data.page_views.days} days`),
      el("p", { class: "muted small" }, "Counted by page name and day only: no cookies, no addresses, nothing about who visited. Refreshes are not counted."),
      el("ol", { class: "gaps" }, data.page_views.pages.map((p) => el("li", {}, el("strong", { class: "mins" }, numberFmt.format(p.views)), el("span", {}, PAGE_NAMES[p.page] || p.page)))),
    ] : null,
    el("p", { class: "muted small" }, "Live counts are PostgreSQL's running row counts, so they are close but not exact. Bike Share trips and 311 requests are the records the City's files describe, not table rows. ", el("a", { href: "#/pipeline" }, "Pipeline status")),
  ];
}

// The year in data (#/wrapped): one card per highlight from transit.web.wrapped.
async function renderWrapped() {
  const data = await api("/api/wrapped");
  return [
    el("p", { class: "sheet-kicker" }, "The year in data"),
    el("h1", {}, `Toronto transit in ${data.year}`),
    el("p", { class: "muted" }, "What this site saw and loaded this year, from the live feeds it has collected since October and the open data the TTC, Bike Share Toronto and the City publish."),
    el("ol", { class: "wrapped-grid" }, data.cards.map((c, i) =>
      el("li", { class: `wrapped-card wrapped-${i % 3}` },
        el("p", { class: "wrapped-kicker" }, c.kicker),
        el("p", { class: "wrapped-number" }, c.number),
        el("p", { class: "wrapped-text" }, c.text),
        c.detail ? el("p", { class: "wrapped-detail" }, c.detail) : null))),
    el("p", { class: "muted small" }, "Live collection began on October 9, 2026, so measured figures cover the weeks since then. Published datasets run as far as their sources have published. ", el("a", { href: "#/data" }, "All the data"), " · ", el("a", { href: "#/findings" }, "Findings")),
  ];
}

// The Wrapped link on the Status page, in December and early January.
function wrappedStrip() {
  const now = new Date();
  const show = now.getMonth() === 11 || (now.getMonth() === 0 && now.getDate() < 15);
  if (!show) return null;
  const year = now.getMonth() === 11 ? now.getFullYear() : now.getFullYear() - 1;
  return el("a", { class: "wrapped-strip", href: "#/wrapped" }, el("strong", {}, `Toronto transit in ${year}`), el("span", {}, "The year in data →"));
}

// More (#/explore): every part of the site past the four main tabs, in one place.
// Map entries open the map in their mode.
const EXPLORE = [
  ["Maps", [
    ["#/map", "transit", "Transit map", "Trains, buses and streetcars where they are now, with bunched buses ringed, Bike Share docks and elevator outages."],
    ["#/map", "food", "Food map", "Places to eat with their latest DineSafe inspection, how long they have been licensed, and notable places."],
    ["#/map", "city", "City map", "Drop-in skating and swimming, beach water quality, CaféTO patios and today's events."],
    ["#/map", "streets", "Streets map", "Traffic speeds from buses and streetcars, fire calls, road events, traffic cameras, serious collisions and neighbourhood crime rates."],
    ["#/map", "weather", "Weather map", "Rain and snow for the next 12 hours, the radar for the past hour, wind and air quality."],
  ]],
  ["Reliability", [
    ["#/reliability", null, "Today", "How regularly trains came on each line, hour by hour, and elevator outages."],
    ["#/reliability/report", null, "Long-term report", "Reliability since collection began, compared with TTC's own delay log."],
    ["#/reliability/card", null, "Monthly report card", "A grade for each month of subway, bus and elevator service."],
    ["#/reliability/replay", null, "Day replay", "Every train on a line over three hours of any day in the last 90, with the long gaps marked."],
    ["#/simulator", null, "Line 1 simulator", "Stop a train on a 3D Line 1 and watch the gap, the bunching and the crowds spread down the line."],
  ]],
  ["The data", [
    ["#/forecast", null, "Arrival forecasts", "Torontrack's own subway arrival times, and how they do against TTC's countdown each day."],
    ["#/findings", null, "Findings", "Sources compared: Bike Share and rain, snow and subway delays, potholes, beaches, ghost buses."],
    ["#/wrapped", null, "The year in data", "This year's highlights, from the most regular line to the busiest Bike Share dock."],
    ["#/data", null, "Data tracker", "Every record the site holds, by source, counted live."],
    ["#/pipeline", null, "Pipeline status", "Whether each feed and load is running, and the open data downloads."],
    ["#/developers", null, "Developers", "A free JSON API with no key, daily data files, a closures calendar and status badges."],
  ]],
  ["Around you", [
    ["#/map", "transit", "My street", "Search an address on the map for its garbage day, road work, 311 requests and last winter's snow complaints."],
    ["#/events", null, "Events", "Festivals, concerts and games this week, and which stations they will crowd."],
  ]],
];

function renderExplore() {
  return [
    el("h1", {}, "More"),
    el("p", { class: "muted" }, "Every map, report and data page on Torontrack."),
    EXPLORE.map(([group, items]) => [
      el("h2", {}, group),
      el("ul", { class: "explore-list" }, items.map(([href, mapKind, title, text]) => {
        const link = el("a", { href, class: "explore-item" }, el("strong", {}, title), el("span", { class: "muted small" }, text));
        if (mapKind) link.addEventListener("click", () => {
          mapState.kind = mapKind;
          try {
            localStorage.setItem(MAP_KIND_KEY, mapKind);
          } catch {
            /* Storage off: the map still opens in this mode for this visit. */
          }
        });
        return el("li", {}, link);
      })),
    ]),
  ];
}

// Pages reached from Explore keep its tab marked.
const EXPLORE_KINDS = new Set(["explore", "findings", "wrapped", "data", "pipeline", "developers", "replay", "simulator"]);

// One count per page opened, by page name only (ops.page_views); refreshes are not views.
const COUNTED = new Set(["map", "line", "station", "stop", "reliability", "findings", "events", "pipeline", "data", "wrapped", "explore", "developers", "replay", "simulator"]);

function countView(kind) {
  const page = COUNTED.has(kind) ? kind : !kind ? "status" : null;
  if (!page) return;
  fetch("/api/view", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ page }), keepalive: true }).catch(() => {});
}

async function route({ refresh = false } = {}) {
  let [, kind, id, part] = (location.hash || "#/").split("/");
  if (kind === "report") [kind, id] = ["reliability", "report"]; // Old links.
  if (kind === "replay") [kind, id, part] = ["reliability", "replay", id];
  const seq = ++renderSeq;
  if (!refresh && kind !== "map") {
    mapCleanup();
    document.body.classList.toggle("sim-mode", kind === "simulator");
    document.body.classList.remove("map-mode"); // Also when leaving before the map loaded.
  }
  document.body.dataset.page = kind || "status";
  const waiting = refresh ? null : setTimeout(() => seq === renderSeq && kind !== "map" && main.replaceChildren(skeleton()), 160);
  if (kind === "map") document.body.classList.remove("sim-mode");
  if (!refresh && kind === "map" && !activeMap) {
    // The map library and data take a few seconds on a phone; an empty map frame replaces
    // the previous page at once, so that page is not left showing over the map.
    document.body.classList.add("map-mode");
    main.replaceChildren(el("div", { class: "map-canvas", "aria-busy": "true" }, el("p", { class: "muted map-loading" }, "Loading map…")));
  }
  savedCopyAt = null;
  try {
    if (!lines.length) {
      const lineData = await api("/api/lines");
      lines = lineData.lines;
      stationLines = new Map(lineData.stations.map((s) => [s.key, s.lines]));
      document.getElementById("line-nav").replaceChildren(...lines.map((l) => badge(l.id)));
    }
    let content;
    if (kind === "line" && id) content = await renderLine(id);
    else if (kind === "station" && id) content = await renderStation(id);
    else if (kind === "reliability") content = id === "report" ? await renderReport() : id === "replay" ? await renderReplay(part) : id === "card" ? await renderReportCard(part) : await renderReliability();
    else if (kind === "map") content = await renderMap(id);
    else if (kind === "stop" && id) content = await renderStop(decodeURIComponent(id));
    else if (kind === "pipeline") content = await renderPipeline();
    else if (kind === "data") content = await renderData();
    else if (kind === "wrapped") content = await renderWrapped();
    else if (kind === "explore") content = renderExplore();
    else if (kind === "developers") content = await renderDevelopers();
    else if (kind === "replay") content = await renderReplay();
    else if (kind === "events") content = await renderEvents(id);
    else if (kind === "findings") content = await renderFindings();
    else if (kind === "forecast") content = await renderForecast();
    // The simulator and its 3D library load only when it is opened.
    else if (kind === "simulator") content = await (await import("/static/js/simulator.mjs")).renderSimulator();
    else content = await renderHome();
    clearTimeout(waiting);
    if (seq !== renderSeq) return; // A newer navigation or refresh finished first.
    const at = savedCopyAt && timeFmt.format(new Date(savedCopyAt));
    // Built from copies saved on an earlier visit (sw.js): said at the top, and retried.
    if (at && kind !== "map") content = [el("p", { class: "notice offline-notice", role: "status" }, `No connection. Showing data saved at ${at}; times and arrivals are not live.`), content];
    const state = refresh ? captureState() : null;
    show(content, { refresh });
    if (state) restoreState(state);
    markCurrentNav(kind, id);
    if (!refresh && !at) countView(kind);
    if (at) {
      updated.textContent = `Offline · data from ${at}`;
      updated.classList.add("warn");
    } else {
      updated.textContent = `Updated ${timeFmt.format(new Date())}`;
      updated.classList.remove("warn");
      showFreshness(kind, seq);
    }
  } catch (error) {
    clearTimeout(waiting);
    if (seq !== renderSeq) return;
    if (!activeMap) document.body.classList.remove("map-mode");
    if (refresh && main.querySelector("h1") && error.message !== "Not found") {
      // Keep the last good data on screen rather than replacing it with an error.
      updated.textContent = `Could not refresh at ${timeFmt.format(new Date())}. Showing earlier data; retrying shortly.`;
      updated.classList.add("warn");
      showRefreshNotice(updated.textContent);
      return;
    }
    const missing = error.message === "Not found";
    const why = missing
      ? "That line, station or stop does not exist. It may have been renamed in a new TTC schedule."
      : navigator.onLine === false
        ? "No connection, and this page was not saved on an earlier visit. Pages you have opened before still work offline."
        : "The data service did not answer. This page tries again every 20 seconds.";
    const again = el("button", { type: "button", class: "button" }, "Try again");
    again.addEventListener("click", () => route());
    updated.textContent = "";
    main.replaceChildren(el("div", { class: "page-error" },
      el("h1", {}, missing ? "Page not found" : "Live data is unavailable"),
      el("p", {}, why),
      el("div", { class: "page-error-actions" }, missing ? null : again, el("a", { class: "button secondary", href: "#/" }, "Service status"))));
  }
}

// A failed refresh keeps the last good page and says so where it is read first. The next
// good refresh replaces the page and the notice with it.
function showRefreshNotice(text) {
  if (activeMap) return;
  const notice = main.querySelector(".refresh-notice") || el("p", { class: "notice refresh-notice", role: "status" });
  notice.textContent = text;
  if (!notice.isConnected) main.prepend(notice);
}

// The source behind each page, as /api/pipeline reports it: [where, key, label]. The
// header then says how old that data is, not when the page was fetched, and warns when
// the source is behind. The map refreshes in place, so its header would go stale.
const PAGE_SOURCES = {
  home: ["ttc", "trips_subway", "Train times"],
  line: ["ttc", "trips_subway", "Train times"],
  station: ["ttc", "trips_subway", "Train times"],
  stop: ["ttc", "trips_surface", "Arrival times"],
  reliability: ["part", "dbt", "Figures"],
  findings: ["part", "dbt", "Figures"],
};

async function showFreshness(kind, seq) {
  const source = PAGE_SOURCES[kind || "home"];
  if (!source) return;
  let status;
  try {
    const response = await fetch("/api/pipeline", { headers: { Accept: "application/json" } });
    if (!response.ok || response.headers.get("X-Torontrack-Saved-At")) return;
    status = await response.json();
  } catch {
    return;
  }
  if (seq !== renderSeq) return;
  const [where, key, label] = source;
  const part = where === "ttc" ? (status.ttc?.feeds || []).find((f) => f.feed === key) : status[key];
  if (!part || part.age_seconds === null || part.age_seconds === undefined) return;
  const since = Math.max(0, Math.round((Date.now() - Date.parse(status.generated_at)) / 1000));
  const behind = part.status !== "ok";
  updated.textContent = `${label} ${ageText(part.age_seconds + since)}${behind ? " · behind" : ""}`;
  updated.classList.toggle("warn", behind);
}

window.addEventListener("hashchange", () => {
  route().then(() => { window.scrollTo(0, 0); main.focus({ preventScroll: true }); });
});
setInterval(() => {
  // The map refreshes its own layers in place; re-rendering would rebuild it.
  // The replay shows a past window and may be playing; re-rendering would stop it, as it
  // would the simulator.
  if (document.visibilityState !== "visible" || location.hash.startsWith("#/map") || location.hash.startsWith("#/replay") || location.hash.startsWith("#/reliability/replay") || location.hash.startsWith("#/simulator")) return;
  route({ refresh: true });
}, REFRESH_MS);
window.addEventListener("resize", setHeaderHeight);
document.getElementById("theme-switch").addEventListener("click", (event) => {
  if (!document.startViewTransition || reduceMotion()) return window.toggleTheme();
  const box = event.currentTarget.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document.documentElement.classList.add("theme-flip");
  const flip = document.startViewTransition(() => window.toggleTheme());
  flip.ready.then(() => document.documentElement.animate(
    { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
    { duration: 520, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", pseudoElement: "::view-transition-new(root)" },
  )).catch(() => {});
  flip.finished.finally(() => document.documentElement.classList.remove("theme-flip"));
});
// The page restyles itself; the map draws its colours when built, so it is rebuilt, unless
// guidance is running, which a rebuild would end.
window.addEventListener("themechange", () => {
  if (location.hash.startsWith("#/map") && !activeMap?.guide) route();
});
setHeaderHeight();
route();
