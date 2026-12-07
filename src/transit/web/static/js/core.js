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
const TIP_ICONS = {
  cold: ["M10 14V5a2 2 0 1 1 4 0v9a4 4 0 1 1-4 0z", "M12 11v5"],
  hot: ["M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z", "M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"],
  rain: ["M3 12a9 9 0 0 1 18 0z", "M12 12v6a2 2 0 0 1-4 0"],
  thunderstorms: ["M3 12a9 9 0 0 1 18 0z", "M12 12v6a2 2 0 0 1-4 0"],
  snow: ["M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9", "M9.5 4.5L12 6l2.5-1.5M9.5 19.5L12 18l2.5 1.5"],
  "freezing-rain": ["M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"],
  wind: ["M3 8h11a3 3 0 1 0-3-3", "M3 12h16a3 3 0 1 1-3 3", "M3 16h7"],
  warning: ["M12 3l10 18H2z", "M12 10v5M12 18v.5"],
};

function tipIcon(kind) {
  return svgNode("svg", { class: "tip-icon", viewBox: "0 0 24 24", "aria-hidden": "true" },
    (TIP_ICONS[kind] || TIP_ICONS.warning).map((d) => svgNode("path", { d })));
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
    main ? el("p", { class: "outside-air" }, "Air quality ",
      el("span", { class: `tag ${AQHI_CLASS[main.risk] || ""}` }, `${Math.round(main.aqhi)} · ${main.risk.toLowerCase()} risk`),
      el("span", { class: "muted small" }, ` ${main.name}, ${aqhiHourFmt.format(new Date(main.observed_at))}`)) : null,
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

async function renderHome() {
  const [lineData, alertData, airData, weatherData, rel, dataTotals] = await Promise.all([api("/api/lines"), api("/api/alerts"), api("/api/air").catch(() => null), api("/api/weather/today").catch(() => null), api("/api/reliability").catch(() => null), api("/api/data").catch(() => null)]);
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
    staleNotice(alertData.alerts_as_of, "TTC alerts"),
    outside,
    saved,
    section("lines",
      el("h2", {}, "Subway lines"),
      el("ul", { class: "line-cards" }, lineData.lines.map((l) => statusLineCard(l.status, hourly[l.status.line]))),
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
    el("div", { class: "status-extras" }, dataTotals ? dataStrip(dataTotals) : null, wrappedStrip()),
  ];
}
