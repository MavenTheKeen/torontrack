"use strict";
// Shared helpers, saved items, notifications and the Status page.
// One of the site's scripts, loaded in order by index.html; they share one scope.

// Plain DOM rendering. All API text goes through textContent, never innerHTML.

const REFRESH_MS = 20000;
const ROW = 44; // Must match --row in app.css.
const OVERLAP_ROWS = 0.45; // Trains closer than this on the diagram are nudged apart.
const main = document.getElementById("main");
const updated = document.getElementById("updated");
const timeFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto", hour: "numeric", minute: "2-digit",
});
const dayFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto", weekday: "short", month: "short", day: "numeric",
  hour: "numeric", minute: "2-digit",
});
const STATUS_ICONS = {
  normal: "✓", delays: "!", modified_service: "!", reduced_service: "!",
  no_service: "✕", detected: "?", unknown: "?",
};
// Long TTC notices fold away so the status page stays scannable.
const DESCRIPTION_SHOWN = 160;
const NOTICES_SHOWN = 2;
let lines = [];
let stationLines = new Map();
let renderSeq = 0;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "style") Object.assign(node.style, value);
    else node.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

// The oldest stored copy (sw.js) a page was built from, when the network failed.
let savedCopyAt = null;

async function api(path) {
  const response = await fetch(path, { headers: { Accept: "application/json" } });
  const saved = response.headers.get("X-Torontrack-Saved-At");
  if (saved && (!savedCopyAt || saved < savedCopyAt)) savedCopyAt = saved;
  if (response.status === 404) throw new Error("Not found");
  if (!response.ok) throw new Error(`The data service returned ${response.status}`);
  return response.json();
}

function badge(line, { link = true, small = false } = {}) {
  const meta = lines.find((l) => l.id === line) || {};
  const attrs = {
    class: small ? "badge mini" : "badge",
    style: { background: meta.color || "#777", color: meta.text_color || "#fff" },
    "aria-label": `Line ${line}`,
  };
  return link ? el("a", { ...attrs, href: `#/line/${line}` }, line) : el("span", attrs, line);
}

function statusPill(status, label) {
  return el(
    "span",
    { class: `pill ${status}` },
    el("span", { class: "icon", "aria-hidden": "true" }, STATUS_ICONS[status] || "?"),
    label,
  );
}

function staleNotice(freshness, what) {
  if (!freshness || !freshness.stale) return null;
  // "(last update 12:00 p.m.)": the time format ends in a full stop of its own.
  const when = freshness.as_of ? ` (last update ${timeFmt.format(new Date(freshness.as_of))})` : "";
  return el("p", { class: "notice", role: "status" }, `${what} may be out of date${when}.`);
}

function minutesText(seconds) {
  if (seconds < 60) return "now";
  return `${Math.round(seconds / 60)} min`;
}

function periodText(periods) {
  return periods
    .map((p) => {
      const start = p.start ? dayFmt.format(new Date(p.start)) : "now";
      const end = p.end ? dayFmt.format(new Date(p.end)) : "until further notice";
      return `${start} – ${end}`;
    })
    .join("; ");
}

function alertCard(alert) {
  return el(
    "div",
    { class: "card alert" },
    el("p", { class: "alert-head" }, alert.lines.map((l) => badge(l, { small: true })), el("span", { class: "source" }, "Reported by TTC")),
    el("p", {}, alert.header),
    alert.description
      ? alert.description.length > DESCRIPTION_SHOWN
        ? el("details", { "data-key": `alert-${alert.id}` }, el("summary", { class: "small" }, "Details"), el("p", { class: "muted" }, alert.description))
        : el("p", { class: "muted" }, alert.description)
      : null,
    alert.advance_notice
      ? el("p", { class: "muted" }, "Advance notice: dates are in the message above.")
      : alert.timing === "upcoming" && alert.periods.length
        ? el("p", { class: "muted" }, `When: ${periodText(alert.periods)}`)
        : null,
  );
}

// Reported (TTC alerts) and detected (our inference) are always labelled separately.
function statusDetails(status) {
  const detected = status.detected;
  return [
    el("p", { class: "status-line" }, statusPill(status.status, status.label), el("span", { class: "source" }, "Reported by TTC")),
    status.summary ? el("p", { class: "muted" }, status.summary) : null,
    detected
      ? el(
          "div",
          { class: "detected" },
          el("p", { class: "status-line" }, statusPill("detected", detected.label)),
          detected.incidents.map((i) =>
            el(
              "p",
              {},
              el("a", { href: `#/station/${i.station_key}` }, i.message),
              el("span", { class: "muted" }, ` · usually every ${minutesText(i.scheduled_headway_seconds)}`),
            ),
          ),
          el("p", { class: "source" }, "Detected by this site from missing train predictions"),
        )
      : null,
  ];
}

// One subway line on the Status page: a calm line is one row; a line with a problem opens
// up to show TTC's message and anything this site detected.
function statusLineCard(status, hours) {
  const calm = status.status === "normal" && !status.detected;
  const card = el("li", { class: `line-card board-row ${calm ? "calm" : "trouble"}` },
    el("div", { class: "line-card-head" },
      badge(status.line, { link: false }),
      el("a", { class: "name", href: `#/line/${status.line}` }, status.name),
      el("span", { class: "chevron", "aria-hidden": "true" }, "›")),
    el("p", { class: "status-line" }, statusPill(status.status, status.label), calm ? null : el("span", { class: "source" }, "Reported by TTC")),
    calm ? null : statusDetails(status).slice(1),
    hours && hours.length ? el("div", { class: "heat-strip mini", "aria-label": "Reliability by hour today" }, hourCells(hours)) : null);
  card.style.setProperty("--line-colour", lineColour(status.line));
  return card;
}

// Match "bloor yonge" to "Bloor-Yonge" and "queens park" to "Queen's Park".
function searchKey(text) {
  return text.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

function stationSearch(stations) {
  const search = el("input", {
    type: "search", id: "station-search", autocomplete: "off", enterkeyhint: "go",
    placeholder: "e.g. Union, Bloor-Yonge", "aria-controls": "station-results",
    "aria-describedby": "station-count",
  });
  const count = el("p", { class: "sr-only", id: "station-count", "aria-live": "polite" });
  const results = el("ul", { class: "results", id: "station-results" });
  let matches = [];
  search.addEventListener("input", () => {
    const query = searchKey(search.value);
    matches = query ? stations.filter((s) => searchKey(s.name).includes(query)).slice(0, 8) : [];
    count.textContent = query ? `${matches.length} station${matches.length === 1 ? "" : "s"} found` : "";
    results.replaceChildren(
      ...matches.map((s) =>
        el("li", {}, el("a", { href: `#/station/${s.key}` }, el("span", {}, s.name), el("span", { class: "badges" }, s.lines.map((l) => badge(l, { link: false, small: true }))))),
      ),
    );
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && matches.length) location.hash = `#/station/${matches[0].key}`;
  });
  return [el("label", { for: "station-search" }, "Find a station"), search, count, results];
}

function networkSummary(lineData, alertData) {
  const statuses = lineData.lines.map((l) => l.status);
  // A line whose status TTC does not report is not counted as affected; it is named below.
  const unknown = statuses.filter((s) => s.status === "unknown" && !s.detected).length;
  const affected = statuses.filter((s) => !["normal", "unknown"].includes(s.status) || s.detected);
  const ok = !affected.length;
  return el(
    "section",
    { class: `summary ${ok ? "ok" : "issues"}` },
    el(
      "h1",
      {},
      el("span", { class: "state-icon", "aria-hidden": "true" }, ok ? "✓" : "!"),
      ok
        ? unknown ? "Subway: no problems reported" : "Subway: all lines running normally"
        : `Subway: ${affected.length} of ${statuses.length} lines affected`,
    ),
    el(
      "p",
      { class: "muted" },
      `${plural(alertData.active.length, "active alert", "active alerts")} · ${plural(alertData.accessibility.length, "elevator or escalator", "elevators or escalators")} out of service`
        + (unknown ? ` · ${plural(unknown, "line", "lines")} without a current status` : ""),
    ),
  );
}

// Active alerts, less those already shown word for word as a line's status above.
function activeAlerts(active, lines) {
  if (!active.length) return el("p", { class: "muted" }, "No active subway or light rail alerts.");
  const shown = new Set(lines.map((l) => l.status.summary).filter(Boolean));
  const rest = active.filter((a) => !shown.has(a.header));
  return rest.length
    ? rest.map(alertCard)
    : el("p", { class: "muted" }, active.length === 1 ? "The active alert is shown with its line above." : "The active alerts are shown with their lines above.");
}

// Saved stations, stops and lines, kept only in this browser: no account, nothing sent.
// (Notifications, further down, are the one thing kept on the server, when asked for.)
const SAVED_KEY = "torontrack-saved";
const SAVED_MAX = 12;

function savedItems() {
  try {
    const items = JSON.parse(localStorage.getItem(SAVED_KEY) || "[]");
    return Array.isArray(items) ? items.filter((i) => i && ["station", "stop", "line", "street"].includes(i.kind) && i.id) : [];
  } catch {
    return [];
  }
}

function setSavedItems(items) {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(items.slice(0, SAVED_MAX)));
  } catch {
    /* Storage off (private window): saving silently does nothing. */
  }
}

const isSaved = (kind, id) => savedItems().some((i) => i.kind === kind && i.id === String(id));

// "Save" / "Saved" toggle for a station, stop or line page or panel.
function saveButton(kind, id, name) {
  const button = el("button", { type: "button", class: "save-button" });
  const show = () => {
    const saved = isSaved(kind, id);
    button.setAttribute("aria-pressed", String(saved));
    button.textContent = saved ? "Saved ✓" : "Save";
    button.title = saved ? "Remove from the Status page" : "Show on the Status page";
  };
  button.addEventListener("click", () => {
    const rest = savedItems().filter((i) => !(i.kind === kind && i.id === String(id)));
    setSavedItems(isSaved(kind, id) ? rest : [...rest, { kind, id: String(id), name }]);
    show();
  });
  show();
  return button;
}

// Notifications when a line's status changes, through the browser's own push service.
// The lines chosen are kept with the subscription on the server and mirrored here so the
// button shows its state at once.
const NOTIFY_KEY = "torontrack-notify";
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

function notifyLines() {
  try {
    const lines = JSON.parse(localStorage.getItem(NOTIFY_KEY) || "[]");
    return Array.isArray(lines) ? lines.map(String) : [];
  } catch {
    return [];
  }
}

function setNotifyLines(lines) {
  try {
    localStorage.setItem(NOTIFY_KEY, JSON.stringify(lines));
  } catch {
    /* Storage off (private window): the server still has the lines. */
  }
}

async function pushPost(body) {
  const response = await fetch("/api/push", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`The data service returned ${response.status}`);
  return response.json();
}

const keyBytes = (text) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// "Notify me" / "Notifying" toggle for a line. Hidden where the browser has no push
// (an iPhone needs the site added to the Home Screen first) or the server has no key.
// A commute time being typed survives the page's periodic refresh.
const commuteDraft = new Map();

function notifyButton(line) {
  if (!pushSupported()) return null;
  const button = el("button", { type: "button", class: "save-button notify-button" });
  const note = el("span", { class: "muted small notify-note", role: "status" });
  // Commute check: a weekday time at which the server says whether these lines are
  // running worse than usual (push.commute_checks). Shown once notifications are on.
  const time = el("input", { type: "time", id: `commute-time-${line}`, class: "commute-time", "aria-label": "Weekday commute time" });
  time.addEventListener("input", () => commuteDraft.set(line, time.value));
  const saveTime = el("button", { type: "button", class: "button" }, "Save");
  const clearTime = el("button", { type: "button", class: "linkish" }, "Turn off");
  const timeNote = el("span", { class: "muted small", role: "status" });
  const commute = el("details", { class: "commute", "data-key": "commute" },
    el("summary", {}, "Commute check"),
    el("p", { class: "muted small" }, "Pick when you usually leave. On weekdays at that time you get a notification only if your notified lines are running worse than usual: a service alert, or trains much less regular than normal for that hour."),
    el("p", { class: "commute-row" }, time, saveTime, clearTime),
    timeNote);
  button.hidden = true;
  commute.hidden = true;
  let key = null;
  const show = () => {
    const on = notifyLines().includes(line);
    button.setAttribute("aria-pressed", String(on));
    button.textContent = on ? "Notifying ✓" : "Notify me";
    commute.hidden = !on;
  };
  const setCommute = async (value) => {
    timeNote.textContent = "";
    try {
      const current = await subscription();
      if (!current) return;
      const result = await pushPost({ endpoint: current.endpoint, commute: value });
      commuteDraft.delete(line);
      time.value = result.commute || "";
      timeNote.textContent = result.commute ? `On: weekdays at ${result.commute}.` : "Commute check off.";
    } catch {
      timeNote.textContent = "Could not save. Try again.";
    }
  };
  saveTime.addEventListener("click", () => (time.value ? setCommute(time.value) : null));
  clearTime.addEventListener("click", () => setCommute(""));
  show();
  const subscription = () => navigator.serviceWorker.ready.then((registration) => registration.pushManager.getSubscription());
  api("/api/push")
    .then(async (info) => {
      if (!info.available) return;
      key = info.key;
      button.hidden = false;
      // The browser can end a subscription by itself (permission withdrawn, data cleared).
      const current = await subscription();
      const kept = current ? await pushPost({ endpoint: current.endpoint }) : { lines: [] };
      setNotifyLines(kept.lines);
      time.value = commuteDraft.get(line) ?? (kept.commute || "");
      show();
    })
    .catch(() => {});
  button.addEventListener("click", async () => {
    button.disabled = true;
    note.textContent = "";
    try {
      const want = !notifyLines().includes(line);
      if (want && (await Notification.requestPermission()) !== "granted") {
        note.textContent = "Notifications are blocked for this site in your browser's settings.";
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      let current = await registration.pushManager.getSubscription();
      if (!current && want) current = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
      if (!current) {
        setNotifyLines([]);
        return;
      }
      const lines = want ? [...new Set([...notifyLines(), line])] : notifyLines().filter((l) => l !== line);
      const result = await pushPost({ endpoint: current.endpoint, keys: current.toJSON().keys, lines });
      setNotifyLines(result.lines);
      if (!result.lines.length) await current.unsubscribe();
      note.textContent = want ? "On. A confirmation arrives within a minute." : "Off for this line.";
    } catch {
      note.textContent = "Notifications could not be changed. Try again.";
    } finally {
      button.disabled = false;
      show();
    }
  });
  return [button, note, commute];
}

const titleRow = (heading, kind, id, name) => el("div", { class: "title-row" }, heading, kind === "line" ? notifyButton(String(id)) : null, saveButton(kind, id, name));

// The next two trains each way at a saved station.
async function savedStation(item) {
  const data = await api(`/api/stations/${encodeURIComponent(item.id)}`);
  return [
    el("a", { class: "name", href: `#/station/${item.id}` }, data.station.name),
    data.station.directions.map((d) =>
      el(
        "p",
        { class: "saved-times" },
        badge(d.line, { link: false, small: true }),
        el("span", { class: "muted" }, ` to ${d.towards} `),
        d.arrivals.length ? d.arrivals.slice(0, 2).map((a) => (a.minutes === 0 ? "Due" : `${a.minutes} min`)).join(", ") : el("span", { class: "muted" }, "none listed"),
      ),
    ),
  ];
}

// A saved street: its next collection, road work nearby and the ward's top 311 request.
async function savedStreet(item) {
  const s = await api(`/api/street?at=${encodeURIComponent(item.id)}`);
  const next = s.collection?.upcoming?.[0];
  const top = s.requests?.top?.[0];
  return [
    el("span", { class: "name" }, item.name),
    el("p", { class: "saved-times" }, next ? `Next collection ${wasteDay(next.collected_on)}: ${next.items.join(", ")}` : s.collection ? "Night collection area" : "No curbside collection listed"),
    s.road_work.length ? el("p", { class: "saved-times" }, `${plural(s.road_work.length, "road work", "road works")} within 500 m`) : null,
    top ? el("p", { class: "muted saved-times" }, `Ward ${s.ward.number}, ${s.ward.name}: most 311 requests are ${top.type.toLowerCase()} (${top.requests} in ${s.requests.days} days)`) : null,
  ];
}

// The next three vehicles at a saved stop.
async function savedStop(item) {
  const data = await api(`/api/stops/${encodeURIComponent(item.id)}`);
  return [
    el("a", { class: "name", href: `#/stop/${encodeURIComponent(item.id)}` }, data.stop.name),
    data.arrivals.length
      ? el("p", { class: "saved-times" }, data.arrivals.slice(0, 3).map((a, k) => [k ? " · " : "", el("span", { class: `route-pill ${a.mode || "bus"}` }, a.short_name), ` ${a.seconds < 60 ? "Due" : `${Math.round(a.seconds / 60)} min`}`]))
      : el("p", { class: "muted saved-times" }, "No vehicles in the next hour."),
  ];
}

async function savedRow(item, lines) {
  try {
    if (item.kind === "line") {
      const line = lines.find((l) => l.status.line === item.id);
      if (!line) return null;
      return el("li", { class: "saved-row" }, el("div", {}, el("a", { class: "name", href: `#/line/${item.id}` }, line.status.name), el("p", { class: "status-line" }, statusPill(line.status.status, line.status.label))));
    }
    return el("li", { class: "saved-row" }, el("div", {}, await (item.kind === "station" ? savedStation(item) : item.kind === "street" ? savedStreet(item) : savedStop(item))));
  } catch {
    return el("li", { class: "saved-row" }, el("div", {}, el("span", { class: "name" }, item.name || item.id), el("p", { class: "muted" }, "Not available right now.")));
  }
}

async function savedSection(lineData) {
  const items = savedItems();
  if (!items.length) return null;
  const rows = await Promise.all(items.map((i) => savedRow(i, lineData.lines)));
  return [el("h2", {}, "Saved"), el("ul", { class: "status-list saved-list" }, rows)];
}

// Outside today on the Status page: the weather brief (/api/weather/today) as a few plain
// tips, any warning in force, and Downtown's Air Quality Health Index.
const aqhiHourFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "numeric" });
const AQHI_CLASS = { Low: "ok", Moderate: "warn", High: "bad", "Very high": "bad" };
// Environment and Climate Change Canada's advice for the general population, by risk band.
const AQHI_ADVICE = {
  Low: "Ideal air for being outside",
  Moderate: "No need to change plans unless you feel symptoms",
  High: "Consider easing off strenuous activity outdoors",
  "Very high": "Reduce or reschedule strenuous activity outdoors",
};
// The official AQHI colours, 1 to 10 and 10+ (the same scale as the weather map).
const AIR_SCALE = ["#00ccff", "#0099cc", "#006699", "#ffff00", "#ffcc00", "#ff9933", "#ff6666", "#ff0000", "#cc0000", "#990000", "#660000"];
// Weather icons: small filled drawings on a 48-unit grid, animated in app.css (rain falls,
// snow drifts, rays turn, wind streams) and still when the visitor prefers reduced motion.
const WX_CLOUD = "M14 35a8 8 0 0 1-1-15.9A11 11 0 0 1 34 17.2 9 9 0 0 1 35 35z";
const WX_SUN_RAYS = [0, 45, 90, 135, 180, 225, 270, 315].map((a) => {
  const r = (a * Math.PI) / 180;
  const p = (d) => `${(24 + d * Math.cos(r)).toFixed(1)} ${(24 + d * Math.sin(r)).toFixed(1)}`;
  return `M${p(13.5)}L${p(19)}`;
}).join("");

function wxSun({ x = 0, y = 0, scale = 1 } = {}) {
  return svgNode("g", { transform: `translate(${x} ${y}) scale(${scale})` },
    svgNode("g", { class: "wx-rays" }, svgNode("path", { d: WX_SUN_RAYS, class: "wx-ray" })),
    svgNode("circle", { cx: 24, cy: 24, r: 9, class: "wx-sun" }));
}
const wxCloud = (dy = 0, extra = "") => svgNode("g", { transform: `translate(0 ${dy})` }, svgNode("path", { d: WX_CLOUD, class: `wx-cloud ${extra}` }));
const wxDrops = (cls) => [14, 22, 30].map((x, k) => svgNode("path", { d: `M${x + 2} 32l-2.5 7`, class: `wx-drop ${cls}`, "data-k": k }));
const wxFlakes = () => [15, 24, 33].map((x, k) => svgNode("circle", { cx: x, cy: 36, r: 3, class: "wx-flake", "data-k": k }));

const WX_ICONS = {
  sun: () => [wxSun()],
  moon: () => [svgNode("path", { d: "M30 8a16 16 0 1 0 10 26A13 13 0 0 1 30 8z", class: "wx-moon" })],
  partly: () => [wxSun({ x: -2, y: -4, scale: 0.7 }), wxCloud(5, "wx-drift")],
  cloud: () => [svgNode("path", { d: WX_CLOUD, class: "wx-cloud wx-back", transform: "translate(6 -6) scale(0.8)" }), wxCloud(2, "wx-drift")],
  fog: () => [wxCloud(-4), ...[34, 40].map((y, k) => svgNode("path", { d: `M10 ${y}h28`, class: "wx-fog", "data-k": k }))],
  rain: () => [wxCloud(-6), ...wxDrops("wx-rain")],
  "freezing-rain": () => [wxCloud(-6), ...wxDrops("wx-rain wx-ice")],
  snow: () => [wxCloud(-6), ...wxFlakes()],
  thunderstorms: () => [wxCloud(-6), svgNode("path", { d: "M27 22l-9 13h6l-4 11 13-15h-6l4-9z", class: "wx-bolt" })],
  wind: () => ["M6 16h22a5 5 0 1 0-5-5", "M6 25h32a5 5 0 1 1-5 5", "M6 34h16"].map((d, k) => svgNode("path", { d, class: "wx-wind", "data-k": k })),
  cold: () => [
    svgNode("path", { d: "M20 30V9a4 4 0 0 1 8 0v21a8 8 0 1 1-8 0z", class: "wx-glass" }),
    svgNode("rect", { x: 22, y: 14, width: 4, height: 20, rx: 2, class: "wx-mercury" }),
    svgNode("circle", { cx: 24, cy: 36, r: 5, class: "wx-bulb" }),
    ...[[35, 12], [38, 20]].map(([x, y], k) => svgNode("path", { d: `M${x} ${y - 3}v6M${x - 2.6} ${y - 1.5}l5.2 3M${x - 2.6} ${y + 1.5}l5.2-3`, class: "wx-sparkle", "data-k": k })),
  ],
  hot: () => [wxSun()],
  umbrella: () => [
    svgNode("g", { class: "wx-sway" },
      svgNode("path", { d: "M6 24a18 18 0 0 1 36 0c-3-2-6-2-9 0-3-2-6-2-9 0-3-2-6-2-9 0-3-2-6-2-9 0z", class: "wx-canopy" }),
      svgNode("path", { d: "M24 24v13a4 4 0 0 1-8 0", class: "wx-handle" })),
    ...[10, 38].map((x, k) => svgNode("path", { d: `M${x} 31l-1.5 4.5`, class: "wx-drop wx-rain", "data-k": k })),
  ],
  bus: () => [
    svgNode("g", { class: "wx-bob" },
      svgNode("rect", { x: 9, y: 8, width: 30, height: 30, rx: 5, class: "wx-bus" }),
      svgNode("path", { d: "M13 14h22v10H13z", class: "wx-bus-glass" }),
      svgNode("circle", { cx: 16, cy: 31, r: 2, class: "wx-bus-glass" }),
      svgNode("circle", { cx: 32, cy: 31, r: 2, class: "wx-bus-glass" })),
    svgNode("path", { d: "M14 38v4M34 38v4", class: "wx-bus-wheel" }),
  ],
  air: () => [
    svgNode("path", { d: "M10 38C10 20 22 9 40 8c1 18-10 30-28 30z", class: "wx-leaf" }),
    svgNode("path", { d: "M12 36C20 28 27 21 34 14", class: "wx-vein" }),
    ...["M4 18h10", "M4 26h7"].map((d, k) => svgNode("path", { d, class: "wx-breeze", "data-k": k })),
  ],
  warning: () => [
    svgNode("path", { d: "M24 5 45 42H3z", class: "wx-warn" }),
    svgNode("path", { d: "M24 18v12M24 35.5v.5", class: "wx-warn-mark" }),
  ],
};

// The condition text from ECCC ("Mostly Cloudy", "Chance of flurries") to an icon.
function conditionIcon(condition, at) {
  const text = (condition || "").toLowerCase();
  const hour = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "numeric", hourCycle: "h23" }).format(at || new Date()));
  const night = hour < 7 || hour >= 17;
  if (text.includes("thunder")) return "thunderstorms";
  if (text.includes("freezing") || text.includes("ice pellet")) return "freezing-rain";
  if (text.includes("snow") || text.includes("flurr")) return "snow";
  if (/rain|shower|drizzle/.test(text)) return "rain";
  if (/fog|mist|haze|smoke/.test(text)) return "fog";
  if (/partly|mix of sun|mainly sunny|few clouds|mainly clear/.test(text)) return night ? "cloud" : "partly";
  if (text.includes("cloud") || text.includes("overcast")) return "cloud";
  return night ? "moon" : "sun";
}

const TIP_ICON_KIND = { rain: "umbrella", thunderstorms: "umbrella" };

function wxIcon(kind, cls = "wx") {
  return svgNode("svg", { class: `${cls} wx-${kind}`, viewBox: "0 0 48 48", "aria-hidden": "true", focusable: "false" },
    (WX_ICONS[kind] || WX_ICONS.warning)());
}

function tipIcon(kind) {
  return wxIcon(TIP_ICON_KIND[kind] || kind, "wx tip-icon");
}

function tipText(text) {
  const at = text.indexOf(": ");
  const head = at < 0 ? text : text.slice(0, at);
  const rest = at < 0 ? null : text.slice(at + 2);
  return el("span", { class: "tip-text" }, el("strong", {}, head), rest ? el("span", {}, rest.charAt(0).toUpperCase() + rest.slice(1)) : null);
}

function weatherMapLink(text) {
  const link = el("a", { href: "#/map" }, text);
  link.addEventListener("click", () => {
    mapState.kind = "weather";
    try { localStorage.setItem(MAP_KIND_KEY, "weather"); } catch { /* private mode */ }
  });
  return link;
}

// A ten-step strip in the AQHI colours with a marker at the reading; 10+ sits past the end.
function airScale(aqhi) {
  const step = 22, gap = 2, width = 11 * step;
  const at = Math.max(1, Math.min(11, Math.round(aqhi)));
  const x = (at - 1) * step + (step - gap) / 2;
  return svgNode("svg", { class: "air-scale", viewBox: `0 0 ${width} 24`, "aria-hidden": "true", focusable: "false" },
    AIR_SCALE.map((colour, k) => svgNode("rect", {
      x: k * step, y: 10, width: step - gap, height: 8, rx: 2, fill: colour, class: k + 1 === at ? "air-step on" : "air-step",
    })),
    svgNode("path", { d: `M${x - 5} 1h10l-5 6z`, class: "air-marker" }));
}

// What the next 12 hours of the Downtown forecast hold, compared with the reading now.
function airOutlook(now, forecast) {
  const hours = (forecast || []).slice(0, 12);
  if (!hours.length) return null;
  const peak = hours.reduce((a, b) => (b.aqhi > a.aqhi ? b : a));
  const low = hours.reduce((a, b) => (b.aqhi < a.aqhi ? b : a));
  if (Math.round(peak.aqhi) > Math.round(now)) return `Rising to ${Math.round(peak.aqhi)} around ${aqhiHourFmt.format(new Date(peak.at))}`;
  if (Math.round(low.aqhi) < Math.round(now)) return `Easing to ${Math.round(low.aqhi)} around ${aqhiHourFmt.format(new Date(low.at))}`;
  return "Steady through the next 12 hours";
}

function airPanel(main, forecast) {
  const value = Math.round(main.aqhi);
  const outlook = airOutlook(main.aqhi, forecast);
  return el("div", { class: `air-panel ${AQHI_CLASS[main.risk] || ""}` },
    wxIcon("air", "wx air-icon"),
    el("div", { class: "air-body" },
      el("p", { class: "air-head" },
        el("span", {}, "Air quality"),
        el("span", { class: "air-value" }, value > 10 ? "10+" : String(value)),
        el("span", { class: `tag ${AQHI_CLASS[main.risk] || ""}` }, `${main.risk} risk`)),
      airScale(main.aqhi),
      el("p", { class: "muted small air-note" },
        [AQHI_ADVICE[main.risk], outlook, `${main.name}, ${aqhiHourFmt.format(new Date(main.observed_at))}`].filter(Boolean).join(" · "))));
}

function outsideCard(today, air) {
  const main = air && air.stations.length ? air.stations[0] : null;
  if (!today && !main) return null;
  const facts = today ? [
    today.feels_like != null ? `Feels like ${today.feels_like}°` : null,
    ...today.periods.map((p) => `${p.name} ${/night/i.test(p.name) ? "low" : "high"} ${Math.round(p.temperature)}°`),
  ].filter(Boolean) : [];
  const tips = today ? today.tips : [];
  return el("section", { class: "outside", id: "outside", "aria-labelledby": "outside-title" },
    el("h2", { id: "outside-title", class: "with-link" }, "Outside today", el("span", { class: "small" }, weatherMapLink("Weather map"))),
    today ? el("div", { class: "outside-now" },
      wxIcon(conditionIcon(today.condition), "wx wx-now"),
      today.temperature != null ? el("span", { class: "outside-temp" }, `${Math.round(today.temperature)}°`) : null,
      el("div", {},
        el("p", { class: "outside-condition" }, today.condition || "Toronto"),
        facts.length ? el("p", { class: "muted small" }, facts.join(" · ")) : null)) : null,
    tips.length || (today && today.warnings.length)
      ? el("ul", { class: "outside-tips" },
          today.warnings.map((w) => el("li", { class: "tip warning" }, tipIcon("warning"),
            el("span", { class: "tip-text" }, w.url ? el("a", { href: w.url, target: "_blank", rel: "noopener" }, el("strong", {}, w.title)) : el("strong", {}, w.title), el("span", {}, "In force, from Environment Canada")))),
          tips.map((tip) => el("li", { class: `tip ${tip.kind}` }, tipIcon(tip.kind), tipText(tip.text))))
      : today ? el("p", { class: "muted small" }, "Nothing to plan around: mild, dry and calm for the next 12 hours.") : null,
    main ? airPanel(main, air.forecast) : null,
    el("p", { class: "muted small" }, "Environment and Climate Change Canada forecast for the next 12 hours; air quality on the Air Quality Health Index, 1 to 10+."));
}

// In-page sections of the Status page, so a phone can jump past the line list.
function statusJump(sections) {
  // The router owns the hash, so these scroll rather than navigate.
  const jump = (event, id) => {
    event.preventDefault();
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    target.querySelector("h2")?.setAttribute("tabindex", "-1");
    target.querySelector("h2")?.focus({ preventScroll: true });
  };
  return el("nav", { class: "status-jump", "aria-label": "Sections of this page" },
    sections.filter(Boolean).map(([id, label, count]) => {
      const link = el("a", { href: `#/`, "data-jump": id }, label, count ? el("span", { class: "count" }, String(count)) : null);
      link.addEventListener("click", (event) => jump(event, id));
      return link;
    }));
}

// The site's running total of records, ticking at the collection rate (renderData).
function dataStrip(data) {
  const since = data.collecting_since ? new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric", year: "numeric", timeZone: "America/Toronto" }).format(new Date(data.collecting_since)) : null;
  return el("a", { class: "data-strip", href: "#/data" },
    el("span", { class: "data-strip-number" }, tickingCount(data.total_rows, data.collected_per_day)),
    el("span", { class: "data-strip-label" }, "records of Toronto transit and city data, and counting"),
    el("span", { class: "data-strip-meta" }, `+${numberFmt.format(data.collected_per_day)} a day${since ? ` · collecting since ${since}` : ""} · See the data →`));
}

// Service outside its learned normal right now (transit.normal_service). Shown only when
// something is.
function unusualCard(data) {
  if (!data || (!data.subway.length && !data.routes.length)) return null;
  const mins = (s) => Math.round(s / 60);
  return el("div", { class: "card unusual" },
    el("h3", {}, "Running unusually now"),
    el("ul", { class: "plain" },
      data.subway.map((u) => el("li", {}, badge(u.line, { small: true }), ` Towards ${u.towards}: a ${mins(u.seconds)}-minute gap between ${u.behind} and ${u.ahead}. At this hour gaps are usually ${mins(u.usual_seconds)} minutes and rarely over ${mins(u.rare_seconds)}.`)),
      data.routes.map((r) => el("li", {}, el("span", { class: "route-pill bus" }, r.short_name), ` Streets on this route are running at ${Math.round(100 * r.ratio)}% of their usual speed for the hour.`))),
    el("p", { class: "muted small" }, "Compared with what the site has measured at this hour over the last four weeks. ", el("a", { href: "#/forecast" }, "How the site learns")));
}

async function renderHome() {
  const [lineData, alertData, airData, weatherData, rel, dataTotals, unusual] = await Promise.all([api("/api/lines"), api("/api/alerts"), api("/api/air").catch(() => null), api("/api/weather/today").catch(() => null), api("/api/reliability").catch(() => null), api("/api/data").catch(() => null), api("/api/unusual").catch(() => null)]);
  const hourly = rel && rel.available ? rel.hourly : {};
  const accessibility = alertData.accessibility;
  const saved = await savedSection(lineData);
  const outside = outsideCard(weatherData && weatherData.today, airData && airData.air);
  const section = (id, ...children) => el("section", { class: "status-section", id }, children);
  return [
    networkSummary(lineData, alertData),
    statusJump([
      outside ? ["outside", "Outside"] : null,
      ["lines", "Lines"],
      ["alerts", "Alerts", alertData.active.length],
      ["closures", "Closures", alertData.upcoming.length],
      ["elevators", "Elevators", accessibility.length],
    ]),
    el("div", { class: "status-extras" }, dataTotals ? dataStrip(dataTotals) : null, wrappedStrip()),
    staleNotice(alertData.alerts_as_of, "TTC alerts"),
    outside,
    saved,
    section("lines",
      el("h2", {}, "Subway lines"),
      el("ul", { class: "line-cards" }, lineData.lines.map((l) => statusLineCard(l.status, hourly[l.status.line]))),
      unusualCard(unusual),
      Object.keys(hourly).length ? el("p", { class: "muted small" }, "Squares: today's service hour by hour, green when trains came as scheduled. ", el("a", { href: "#/reliability" }, "Reliability")) : null),
    section("find", stationSearch(lineData.stations)),
    section("alerts",
      el("h2", {}, "Active alerts"),
      activeAlerts(alertData.active, lineData.lines)),
    section("closures",
      el("h2", { class: "with-link" }, "Planned closures and notices",
        el("a", { class: "small", href: `webcal://${location.host}/calendar/closures.ics` }, "Add to calendar")),
      alertData.upcoming.length
        ? [
            alertData.upcoming.slice(0, NOTICES_SHOWN).map(alertCard),
            alertData.upcoming.length > NOTICES_SHOWN
              ? el("details", { class: "more", "data-key": "more-notices" }, el("summary", {}, `Show ${alertData.upcoming.length - NOTICES_SHOWN} more`), alertData.upcoming.slice(NOTICES_SHOWN).map(alertCard))
              : null,
          ]
        : el("p", { class: "muted" }, "None announced.")),
    section("elevators",
      el("h2", {}, "Elevators and escalators"),
      accessibility.length
        ? el(
            "details",
            { class: "card", "data-key": "home-accessibility" },
            el("summary", {}, `${accessibility.length} out of service`),
            el("ul", { class: "plain" }, accessibility.map((a) => el("li", {}, a.header))),
          )
        : el("p", { class: "muted" }, "No outages reported.")),
  ];
}
