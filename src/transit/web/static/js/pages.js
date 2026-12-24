"use strict";
// Pipeline, events and findings pages.
// One of the site's scripts, loaded in order by index.html; they share one scope.

const HEALTH = {
  ok: ["normal", "Healthy"],
  delayed: ["delays", "Delayed"],
  failing: ["no_service", "Failing"],
};
const CHECK_LABELS = {
  feed_freshness: "Feeds published within the last 30 minutes",
  required_fields_and_unique_stations: "Required fields present, no duplicate stations",
  station_report_freshness: "Every station reported within the last 30 minutes",
  station_status_coverage: "Every listed station has a status report",
};
const numberFmt = new Intl.NumberFormat("en-CA");

function healthPill(status) {
  const [css, label] = HEALTH[status] || HEALTH.failing;
  return statusPill(css, label);
}

// Validation flags on the pipeline page (docs/ttc.md, Validation). Flagged records are kept.
const FLAG_LABELS = {
  identical_consecutive_arrival: "same predicted minute at neighbouring stations",
  out_of_order_stop_sequence: "stops listed out of order",
  feed_order_differs_from_line_order: "stops not in line order",
  arrival_time_decreasing: "later station predicted earlier",
  alert_effect_text_mismatch: "alert type disagrees with its text",
  stale_feed_timestamp: "feed clock off",
  missing_vehicle_label: "no train number",
};

function ageText(seconds) {
  if (seconds === null || seconds === undefined) return "never";
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

function healthCard(title, status, ...body) {
  return el("section", { class: "card" }, el("h3", { class: "with-link" }, title, healthPill(status)), body);
}

function checkDetail(check) {
  const d = check.details || {};
  if (check.check_name === "station_report_freshness") {
    return `${numberFmt.format(d.stale_or_future_reports)} of ${numberFmt.format(d.observed_stations)} stale`;
  }
  if (check.check_name === "station_status_coverage") {
    return `${numberFmt.format(d.observed_stations)} of ${numberFmt.format(d.metadata_stations)} reported`;
  }
  return null;
}

// The site's own availability: one square per day, from a check a minute through the
// public address.
function uptimeSection(up) {
  if (!up || !up.available) return null;
  const colour = (pct) => (pct >= 99.9 ? "var(--rel-1)" : pct >= 99 ? "var(--rel-2)" : pct >= 95 ? "var(--rel-3)" : pct >= 90 ? "var(--rel-4)" : "var(--rel-5)");
  const day = (iso) => longDayFmt.format(new Date(`${iso}T12:00:00-05:00`));
  const worst = up.days.filter((d) => d.down_minutes > 0).sort((a, b) => b.down_minutes - a.down_minutes).slice(0, 3);
  return [
    el("h2", {}, "This site"),
    el("div", { class: "card" },
      el("p", {}, el("strong", {}, `${up.pct}% available`), ` since ${day(up.since)}`),
      el("div", { class: "uptime-strip", role: "img", "aria-label": `Availability by day: ${up.pct}% over ${up.days.length} days` },
        up.days.map((d) => el("span", { class: "heat-cell", title: `${day(d.day)}: ${d.pct}%${d.down_minutes ? `, ${d.down_minutes} min unavailable` : ""}`, style: { background: colour(d.pct) } }))),
      worst.length ? el("p", { class: "small" }, "Most time unavailable: ", worst.map((d) => `${day(d.day)} (${d.down_minutes} min)`).join(", "), ".") : null,
      el("p", { class: "muted small" }, "One square per day, up to 90. A live data request is made through the public address once a minute; a failed request, or more than 3 minutes without one, counts as unavailable. Updates to the site restart it for about a minute.")),
  ];
}

async function renderPipeline() {
  const [data, uptime] = await Promise.all([api("/api/pipeline"), api("/api/uptime").catch(() => null)]);
  const { ttc, bikeshare: bikes, dbt, data: volume } = data;
  const drops = ttc.dropouts_today;
  const latest = dbt.latest;
  const dateOf = (iso) => (iso ? dayFmt.format(new Date(iso)) : "–");
  return [
    el("h1", { class: "with-link" }, "Pipeline status", healthPill(data.overall)),
    el(
      "p",
      { class: "muted" },
      "Health of the data pipelines behind this site, read from the records each step writes as it runs. ",
      "Healthy means the last success is recent; delayed or failing means data on this site may be out of date.",
    ),
    uptimeSection(uptime && uptime.uptime),
    el("h2", {}, "TTC realtime feeds"),
    el("p", { class: "muted small" }, "Subway predictions and vehicle positions are polled every 10 seconds, alerts every 30."),
    ttc.feeds.map((f) =>
      healthCard(
        f.label,
        f.status,
        el("p", {}, `Last update ${ageText(f.age_seconds)}`),
        el(
          "p",
          { class: "muted small" },
          `Last hour: ${numberFmt.format(f.last_hour.polls)} polls, ${f.last_hour.failed} failed · `,
          `${numberFmt.format(f.last_hour.rejected)} ${f.last_hour.rejected === 1 ? "record" : "records"} rejected, ${numberFmt.format(f.last_hour.flagged)} flagged by validation`,
        ),
        f.last_hour.flag_reasons.length
          ? el("p", { class: "muted small" }, `Flags: ${f.last_hour.flag_reasons.map((r) => `${FLAG_LABELS[r.issue] || r.issue} (${numberFmt.format(r.records)})`).join(", ")}. Flagged records are kept; see docs/ttc.md.`)
          : null,
      ),
    ),
    drops.snapshots
      ? el(
          "p",
          {},
          `Feed dropouts today: ${numberFmt.format(drops.dropouts)} of ${numberFmt.format(drops.snapshots)} train snapshots (${drops.pct}%) listed far fewer trains than the minutes before and were skipped, so they never blank this site.`,
        )
      : null,
    el("h2", {}, "Bike Share"),
    healthCard(
      "Dock availability",
      bikes.status,
      el("p", {}, `Last collection ${ageText(bikes.age_seconds)} · runs every 15 minutes`),
      el(
        "p",
        { class: "muted small" },
        `${numberFmt.format(bikes.succeeded_24h)} collections in the last 24 hours of ${bikes.expected_24h} expected (under 90% marks this check delayed), ${bikes.failed_attempts_24h} failed attempts`,
      ),
      el(
        "ul",
        { class: "checks" },
        bikes.quality_checks.map((c) =>
          el(
            "li",
            {},
            el("span", { class: c.passed ? "pass" : "fail", "aria-hidden": "true" }, c.passed ? "✓" : "✕"),
            el(
              "span",
              {},
              CHECK_LABELS[c.check_name] || c.check_name,
              el("span", { class: "sr-only" }, c.passed ? " (passed)" : " (failed)"),
              checkDetail(c) ? el("span", { class: "detail muted small" }, checkDetail(c)) : null,
            ),
          ),
        ),
      ),
    ),
    el("h2", {}, "Transformations"),
    healthCard(
      "dbt models and tests",
      dbt.status,
      el("p", {}, `Last successful build ${ageText(dbt.age_seconds)}`),
      latest
        ? el("p", { class: "muted small" }, `Latest build: ${latest.passed} passed, ${plural(latest.warned, "warning", "warnings")}, ${latest.failed} failed`)
        : null,
    ),
    el("h2", {}, "Weather"),
    healthCard(
      "Environment Canada hourly observations",
      data.weather.status,
      el("p", {}, `Last load ${ageText(data.weather.age_seconds)} · runs hourly`),
      el(
        "p",
        { class: "muted small" },
        data.weather.latest_observation
          ? `${numberFmt.format(data.weather.hours)} hours stored. Latest observation ${dayFmt.format(new Date(data.weather.latest_observation))}, ${ageText(data.weather.data_age_seconds)}. Environment Canada publishes each day once, the next morning, so up to ${Math.round(data.weather.data_ok_seconds / 3600)} hours is normal; older marks this check delayed.`
          : "No observations loaded yet",
      ),
    ),
    el("h2", {}, "TTC schedule"),
    healthCard(
      "Published timetable",
      data.schedule.status,
      el("p", {}, data.schedule.service_end ? `${data.schedule.expired ? "Ran out" : "Runs until"} ${shortDayFmt.format(new Date(`${data.schedule.service_end}T00:00:00Z`))}` : "No schedule loaded"),
      el("p", { class: "muted small" }, `Last checked successfully ${ageText(data.schedule.age_seconds)} · checked daily`),
      data.schedule.last_error ? el("p", { class: "muted small" }, `Latest refresh failed: ${data.schedule.last_error}`) : null,
    ),
    data.roads
      ? [
          el("h2", {}, "Road restrictions"),
          healthCard(
            "City of Toronto construction and closures",
            data.roads.status,
            el("p", {}, `Last load ${ageText(data.roads.age_seconds)} · runs every 10 minutes`),
            el("p", { class: "muted small" }, `${numberFmt.format(data.roads.in_effect)} restrictions in effect today`),
          ),
        ]
      : null,
    data.food_inspections
      ? [
          el("h2", {}, "Food inspections"),
          healthCard(
            "City of Toronto DineSafe",
            data.food_inspections.status,
            el("p", {}, `Last load ${ageText(data.food_inspections.age_seconds)} · runs daily`),
            el("p", { class: "muted small" }, `${numberFmt.format(data.food_inspections.premises)} premises. Latest inspection ${data.food_inspections.latest_inspection || "none loaded"}.`),
          ),
        ]
      : null,
    data.regional
      ? [
          el("h2", {}, "Regional trains"),
          healthCard(
            "Metrolinx live positions, delays and alerts",
            data.regional.status,
            el("p", {}, `Last successful poll ${ageText((data.regional.feeds.vehicles || {}).age_seconds)} · runs every 30 seconds`),
            el("p", { class: "muted small" }, `${numberFmt.format(data.regional.live_trains)} trains reporting now. Alerts last loaded ${ageText((data.regional.feeds.alerts || {}).age_seconds)}, every 2 minutes.`),
          ),
        ]
      : null,
    data.official_delays
      ? [
          el("h2", {}, "TTC's official delay log"),
          data.official_delays.log_reaches
            ? el("p", {}, "Latest incident in TTC's published log: ", el("strong", {}, dayFmt.format(new Date(data.official_delays.log_reaches))))
            : null,
          el(
            "p",
            { class: "muted small" },
            `Checked ${ageText(Math.round((Date.now() - new Date(data.official_delays.finished_at)) / 1000))} (${data.official_delays.status}). `,
            "The city publishes each month a few weeks after it ends; this site's observed gaps are compared with it once the months overlap.",
          ),
        ]
      : null,
    el("h2", {}, "Data collected"),
    el(
      "dl",
      { class: "card facts" },
      el("dt", {}, "Subway history since"), el("dd", {}, dateOf(volume.ttc_since)),
      el("dt", {}, "Train visits recorded"), el("dd", {}, numberFmt.format(volume.rows.ttc_train_visits ?? 0)),
      el("dt", {}, "Gaps between trains measured"), el("dd", {}, numberFmt.format(volume.rows.ttc_headways ?? 0)),
      el("dt", {}, "Bike Share history since"), el("dd", {}, dateOf(volume.bikeshare_since)),
      el("dt", {}, "Dock readings recorded"), el("dd", {}, numberFmt.format(volume.rows.bikeshare_observations ?? 0)),
      el("dt", {}, "Database size"), el("dd", {}, `${(volume.database_bytes / 1e6).toFixed(0)} MB`),
      el("dt", {}, "Schema version"), el("dd", {}, (volume.schema_version || "–").replaceAll("_", " ")),
    ),
    el("p", { class: "muted small" }, "Row counts are PostgreSQL's planner estimates, refreshed as tables are analyzed. ", el("a", { href: "#/data" }, "Live data tracker")),
  ];
}

// A periodic refresh must not throw away what the visitor is doing: typed search text,
// focus, open panels and scroll position are carried over to the new content.
function captureState() {
  const active = document.activeElement;
  const focused = active && main.contains(active) && active.id ? active : null;
  return {
    open: new Set([...main.querySelectorAll("details[data-key]")].filter((d) => d.open).map((d) => d.dataset.key)),
    search: document.getElementById("station-search")?.value || "",
    focusId: focused ? focused.id : null,
    selection: focused && typeof focused.selectionStart === "number" ? [focused.selectionStart, focused.selectionEnd] : null,
    scroll: window.scrollY,
    counts: new Map([...main.querySelectorAll("[data-count]")].map((n) => [n.dataset.count, [n.textContent, n.querySelector(".ring-fill")?.style.strokeDashoffset]])),
    moves: new Map([...main.querySelectorAll("[data-move]")].map((n) => [n.dataset.move, n.style.top])),
  };
}

function restoreState(state) {
  for (const d of main.querySelectorAll("details[data-key]")) d.open = state.open.has(d.dataset.key);
  const search = document.getElementById("station-search");
  if (search && state.search) {
    search.value = state.search;
    search.dispatchEvent(new Event("input"));
  }
  const focused = state.focusId && document.getElementById(state.focusId);
  if (focused) {
    focused.focus({ preventScroll: true });
    if (state.selection) focused.setSelectionRange(...state.selection);
  }
  window.scrollTo(0, state.scroll);
  if (reduceMotion()) return;
  for (const n of main.querySelectorAll("[data-count]")) {
    const old = state.counts.get(n.dataset.count);
    if (!old || old[0] === n.textContent) continue;
    n.classList.add("tick");
    const fill = n.querySelector(".ring-fill");
    if (fill && old[1]) {
      const to = fill.style.strokeDashoffset;
      fill.style.strokeDashoffset = old[1];
      requestAnimationFrame(() => requestAnimationFrame(() => { fill.style.strokeDashoffset = to; }));
    }
  }
  for (const n of main.querySelectorAll("[data-move]")) {
    const old = state.moves.get(n.dataset.move);
    if (!old || old === n.style.top) continue;
    const to = n.style.top;
    n.style.top = old;
    n.classList.add("moved");
    requestAnimationFrame(() => requestAnimationFrame(() => { n.style.top = to; }));
  }
}

// ---- Events page ---------------------------------------------------------------------
// What's on over the next 14 days (/api/agenda): a strip of days, then the chosen day's
// events in time order. Arena and stadium events are highlighted with the station they
// fill; exhibits and markets running most days are folded into "ongoing".
const EVENT_FILTERS = [["all", "All"], ["evening", "Evening"], ["near", "Near me"], ["free", "Free"], ["concerts", "Concerts"], ["sports", "Sports"], ["arts", "Arts & theatre"], ["community", "Festivals & community"]];
// near: the visitor's [lon, lat], asked for only when they press Near me, never stored.
const eventsState = { filter: "all", near: null, nearError: null };
// Area filter (transit.web.agenda.area_of): "all", "toronto", a Toronto district or a town;
// remembered in this browser only.
const EVENTS_AREA_KEY = "torontrack-events-area";

function eventsArea() {
  try { return localStorage.getItem(EVENTS_AREA_KEY) || "all"; } catch { return "all"; }
}

function inArea(e, area) {
  if (area === "all") return true;
  if (area === "toronto") return e.in_toronto === true;
  return e.area === area;
}

// Options for the Area menu: everywhere, all of Toronto and its districts, then each other
// town with events, busiest first. A remembered area with no events stays listed.
// The Area menu: everywhere, then Toronto and its districts, then the towns nearby.
function areaOptions(events, districts, chosen) {
  const counts = new Map();
  for (const e of events) if (e.area) counts.set(e.area, (counts.get(e.area) || 0) + 1);
  const n = (count) => numberFmt.format(count);
  const option = (value, text) => el("option", { value, selected: value === chosen ? "" : null }, text);
  const towns = [...counts.keys()].filter((a) => a !== "Toronto" && !districts.includes(a))
    .sort((a, b) => counts.get(b) - counts.get(a) || a.localeCompare(b));
  if (!["all", "toronto", ...districts, ...towns].includes(chosen)) towns.push(chosen);
  return [
    option("all", `All areas (${n(events.length)})`),
    el("optgroup", { label: "Toronto" },
      option("toronto", `All of Toronto (${n(events.filter((e) => e.in_toronto).length)})`),
      districts.filter((d) => counts.has(d) || d === chosen).map((d) => option(d, `${d} (${n(counts.get(d) || 0)})`))),
    towns.length ? el("optgroup", { label: "Nearby" }, towns.map((t) => option(t, `${t} (${n(counts.get(t) || 0)})`))) : null,
  ];
}
const EVENT_NEAR_M = 3000;
const eventHourFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "numeric", hourCycle: "h23" });
const agendaDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });

// Starts at 5 p.m. or later: when the last train home matters.
function isEvening(e) {
  return !e.ongoing && !e.all_day && !e.time_tbd && Boolean(e.starts_at) && Number(eventHourFmt.format(new Date(e.starts_at))) >= 17;
}

function eventShortDay(d) {
  return agendaDayFmt.format(new Date(`${d}T12:00:00Z`));
}

// The same event on several days has one id per day: city:<event>:<start>.
function eventSeries(e) {
  return e.id.replace(/:[^:]*$/, "");
}

function eventRuns(e, ctx) {
  const dates = ctx.runs.get(eventSeries(e));
  if (!dates || dates.length < 2) return null;
  const last = dates[dates.length - 1];
  const until = last === ctx.days[ctx.days.length - 1] ? `until at least ${eventShortDay(last)}` : `until ${eventShortDay(last)}`;
  if (e.ongoing) return `Runs ${until}`;
  return dates.length === ctx.days.length ? `Every day ${until}` : `On ${dates.length} days, ${until}`;
}

// The last train each way from the event's station, for evening and major-venue events.
function eventHome(e, ctx) {
  const s = e.station;
  if (!ctx.home || !s || s.kind !== "subway" || !s.key || !(isEvening(e) || (e.major && !e.ongoing))) return null;
  const trains = ctx.home[s.key];
  if (!trains || !trains.length) return null;
  const byLine = new Map();
  for (const t of trains) byLine.set(t.line, [...(byLine.get(t.line) || []), `${t.towards} ${timeFmt.format(new Date(t.last))}`]);
  const text = `Last trains from ${s.name}: ${[...byLine].map(([line, list]) => `Line ${line} to ${list.join(", to ")}`).join("; ")}`;
  return text.endsWith(".") ? text : `${text}.`; // Times end in "a.m." or "p.m." already.
}

// Today only: a line serving the event's station that is not running normally now.
function eventLineTrouble(e, ctx) {
  if (!ctx.lineStatus || !e.station || e.station.kind !== "subway" || e.ongoing) return [];
  return (e.station.lines || [])
    .map((line) => [line, ctx.lineStatus.get(line)])
    .filter(([, status]) => status && status.status !== "normal")
    .map(([line, status]) => el("span", { class: "tag warn" }, `Line ${line}: ${status.label}`));
}

function icsText(e) {
  const esc = (s) => String(s).replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, "\\n");
  const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Torontrack//Events//EN", "BEGIN:VEVENT",
    `UID:${e.id.replace(/[^\w.-]/g, "-")}@torontrack`, `DTSTAMP:${stamp(new Date())}`];
  if (e.all_day || e.time_tbd || !e.starts_at) {
    const next = new Date(`${e.date}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    out.push(`DTSTART;VALUE=DATE:${e.date.replaceAll("-", "")}`, `DTEND;VALUE=DATE:${next.toISOString().slice(0, 10).replaceAll("-", "")}`);
  } else {
    // Listings give a start only; two hours is a placeholder end the visitor can change.
    const start = new Date(e.starts_at);
    out.push(`DTSTART:${stamp(start)}`, `DTEND:${stamp(new Date(start.getTime() + 2 * 3600000))}`);
  }
  out.push(`SUMMARY:${esc(e.name)}`);
  const where = [e.venue, e.address].filter(Boolean).join(", ");
  if (where) out.push(`LOCATION:${esc(where)}`);
  if (e.url) out.push(`URL:${e.url}`);
  out.push("END:VEVENT", "END:VCALENDAR");
  return `${out.join("\r\n")}\r\n`;
}

// Made in the browser: nothing is sent anywhere.
function downloadIcs(e) {
  const url = URL.createObjectURL(new Blob([icsText(e)], { type: "text/calendar" }));
  const name = e.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "event";
  const link = el("a", { href: url, download: `${name}.ics`, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
const dayLongFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "long", month: "long", day: "numeric" });
const dayShortFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "short" });
const dayDateFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", month: "long", day: "numeric" });

function dayName(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  if (iso === days[0]) return { short: "Today", long: `Today, ${dayDateFmt.format(d)}` };
  if (iso === days[1]) return { short: "Tmrw", long: `Tomorrow, ${dayDateFmt.format(d)}` };
  return { short: dayShortFmt.format(d), long: dayLongFmt.format(d) };
}

function stationText(s) {
  if (!s) return null;
  return `${s.name}${s.kind === "regional" ? " (regional)" : ""}, ${s.walk_min} min walk`;
}

function eventTime(e) {
  if (e.all_day) return "All day";
  return e.time_tbd || !e.starts_at ? "Time TBA" : timeFmt.format(new Date(e.starts_at));
}

function agendaItem(e, ctx) {
  const { categories } = ctx;
  const runs = eventRuns(e, ctx);
  const home = eventHome(e, ctx);
  const away = ctx.near && e.lat != null ? metres(ctx.near, [e.lon, e.lat]) : null;
  const crowd = e.major && e.station
    ? `Expect crowds at ${e.station.name} ${e.time_tbd ? "around the event" : `before ${eventTime(e)}`} and when it ends.`
    : null;
  return el(
    "li",
    { class: `agenda-item${e.major ? " major" : ""}` },
    el("p", { class: "agenda-time" }, eventTime(e), e.sessions > 1 ? el("span", { class: "muted small agenda-sessions" }, `${e.sessions} times`) : null),
    el(
      "div",
      { class: "agenda-body" },
      el("p", { class: "agenda-title" }, e.name),
      el(
        "p",
        { class: "agenda-tags" },
        el("span", { class: `tag cat-${e.category}` }, categories[e.category] || "Event"),
        e.major ? el("span", { class: "tag major" }, "Major venue") : null,
        e.free ? el("span", { class: "tag free" }, "Free") : null,
        e.status ? el("span", { class: "tag warn" }, e.status === "postponed" ? "Postponed" : "Rescheduled") : null,
        eventLineTrouble(e, ctx),
      ),
      el("p", { class: "muted small" }, [away != null ? `${(away / 1000).toFixed(1)} km away` : null, e.venue, stationText(e.station)].filter(Boolean).join(" · ")),
      runs ? el("p", { class: "muted small" }, runs) : null,
      crowd ? el("p", { class: "agenda-crowd small" }, crowd) : null,
      home ? el("p", { class: "agenda-home small" }, home) : null,
      el(
        "p",
        { class: "agenda-actions" },
        el("button", { type: "button", class: "button small", "data-event-go": e.id }, iconSvg("directions", { size: 16 }), "Get there"),
        e.url ? el("a", { class: "linkish small", href: e.url, target: "_blank", rel: "noopener" }, e.source === "ticketmaster" ? "Tickets" : "Website") : null,
        el("button", { type: "button", class: "linkish small", "data-event-ics": e.id }, "Add to calendar"),
      ),
    ),
  );
}

// Findings: what the collected data shows when sources are compared (transit.findings).
const findingDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", month: "short", year: "numeric" });

function arrivalMins(minutes, extra = null, key = null) {
  const share = Math.max(0, Math.min(1, minutes / 10));
  const fill = svgNode("circle", { class: "ring-fill", cx: 10, cy: 10, r: 7.5, pathLength: 1 });
  fill.style.strokeDashoffset = (1 - share).toFixed(3); // Through the CSSOM: the CSP allows no style attributes.
  return el("span", { class: `mins countdown${minutes === 0 ? " due" : ""}`, "data-count": key },
    svgNode("svg", { class: "ring", viewBox: "0 0 20 20", "aria-hidden": "true" },
      svgNode("circle", { class: "ring-track", cx: 10, cy: 10, r: 7.5 }), fill),
    el("span", { class: "count" }, minutes === 0 ? "Due" : `${minutes} min`), extra);
}

function svgNode(name, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) if (v != null) node.setAttribute(k, v);
  for (const child of children.flat()) if (child != null) node.append(child);
  return node;
}

function niceMax(value) {
  if (!(value > 0)) return 1; // All zero (or nothing yet): a scale of 0 would divide by zero.
  const step = 10 ** Math.floor(Math.log10(value || 1));
  return Math.ceil(value / step) * step;
}

// A small chart for one finding: lines or vertical bars in SVG, or horizontal bars in HTML.
function findingChart(c) {
  const all = c.series.flatMap((s) => s.values).filter((v) => v != null);
  const max = niceMax(Math.max(...all));
  const legend = c.series.length > 1
    ? el("ul", { class: "chart-legend" }, c.series.map((s, i) => el("li", { class: `series-${i}` }, s.name)))
    : null;
  if (c.kind === "hbars") {
    return el("div", { class: "finding-chart" },
      el("p", { class: "muted small chart-y" }, c.y_label),
      el("ul", { class: "hbars", "aria-label": c.y_label }, c.x.map((label, i) => {
        const v = c.series[0].values[i];
        return el("li", { class: i === c.highlight ? "hot" : null, style: { "--k": i } }, el("span", { class: "hbar-label" }, label),
          el("span", { class: "hbar-track" }, hbarFill((100 * v) / max)),
          el("span", { class: "hbar-value" }, numberFmt.format(v)));
      })));
  }
  // Drawn at the width it is shown, so text stays at its CSS size on a phone and a desktop.
  const W = Math.round(Math.max(300, Math.min(640, (main.clientWidth || 640) - 40))), H = 230, L = 58, R = 8, T = 22, B = c.x_label ? 52 : 32;
  const x = (i) => L + ((W - L - R) * (i + 0.5)) / c.x.length;
  const y = (v) => T + (H - T - B) * (1 - v / max);
  const grid = [0, 0.25, 0.5, 0.75, 1].map((f) => svgNode("g", {},
    svgNode("line", { x1: L, x2: W - R, y1: y(max * f), y2: y(max * f), class: "grid" }),
    svgNode("text", { x: L - 6, y: y(max * f) + 4, "text-anchor": "end", class: "tick" }, numberFmt.format(Math.round(max * f)))));
  const every = Math.ceil(c.x.length / (W < 480 ? 4 : 6)); // Fewer labels on a narrow chart.
  const labels = c.x.map((label, i) => (i % every ? null : svgNode("text", { x: x(i), y: H - B + 20, "text-anchor": "middle", class: "tick" }, label)));
  let marks;
  if (c.kind === "bars") {
    const width = Math.min(72, ((W - L - R) / c.x.length) * 0.6);
    const few = c.x.length <= 6; // Every bar labelled when there are few; else only the highlighted one.
    marks = c.series[0].values.map((v, i) => {
      if (v == null) return null;
      const x0 = x(i) - width / 2, top = y(v), r = Math.min(4, width / 2, y(0) - top);
      const hot = c.highlight == null || i === c.highlight;
      const group = svgNode("g", {},
        svgNode("path", { d: `M${x0},${y(0)}V${top + r}Q${x0},${top} ${x0 + r},${top}H${x0 + width - r}Q${x0 + width},${top} ${x0 + width},${top + r}V${y(0)}Z`, class: `bar series-0${hot ? "" : " dim"}` },
          svgNode("title", {}, `${c.x[i]}: ${numberFmt.format(v)}`)),
        few || i === c.highlight ? svgNode("text", { x: x(i), y: top - 6, "text-anchor": "middle", class: `bar-value${hot ? " hot" : ""}` }, numberFmt.format(v)) : null);
      group.style.setProperty("--k", i); // A property, not a style attribute: the CSP allows it.
      return group;
    });
  } else {
    marks = c.series.map((s, k) => {
      const runs = [];
      let run = [];
      s.values.forEach((v, i) => {
        if (v == null) { if (run.length) runs.push(run); run = []; } else run.push(`${x(i)},${y(v)}`);
      });
      if (run.length) runs.push(run);
      return svgNode("g", { class: `series-${k}` },
        runs.map((r) => svgNode("polyline", { points: r.join(" "), class: "line", pathLength: 1 })),
        s.values.map((v, i) => (v == null ? null : svgNode("circle", { cx: x(i), cy: y(v), r: 3.5, class: "dot" }, svgNode("title", {}, `${s.name}, ${c.x[i]}: ${numberFmt.format(v)}`)))));
    });
  }
  const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart", role: "img", "aria-label": `${c.y_label} by ${c.x_label || "group"}` },
    grid, labels, marks,
    c.x_label ? svgNode("text", { x: (L + W - R) / 2, y: H - 8, "text-anchor": "middle", class: "axis-label" }, c.x_label) : null);
  return el("div", { class: "finding-chart" }, el("p", { class: "muted small chart-y" }, c.y_label), svg, legend);
}

function hbarFill(percent) {
  const bar = el("span", { class: "hbar", style: { width: `${percent}%` } });
  bar.style.setProperty("--w", `${percent}%`);
  return bar;
}

const findingsSeen = new Set(); // Drawn once per visit; a refresh does not replay them.

const findingObserver = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => entries.forEach((e) => {
      if (e.isIntersecting) {
        e.target.classList.add("in-view");
        findingObserver.unobserve(e.target);
      }
    }), { threshold: 0.6, rootMargin: "0px 0px -8% 0px" })
  : null;

// The chart, the figures in words and the method: what a finding rests on.
function findingBody(f) {
  const [first, last] = f.period.map((d) => findingDayFmt.format(new Date(`${String(d).slice(0, 10)}T00:00:00Z`)));
  const chart = findingChart(f.chart);
  if (findingObserver && !findingsSeen.has(f.id)) {
    findingsSeen.add(f.id);
    findingObserver.observe(chart);
  } else chart.classList.add("in-view");
  return [
    el("p", {}, f.summary),
    chart,
    el("details", { class: "finding-method", "data-key": `method-${f.id}` },
      el("summary", {}, "How this was worked out"),
      el("p", {}, f.method),
      el("p", { class: "muted small" }, `${first} to ${last}. Sources: ${f.sources.join("; ")}.`)),
  ];
}

const FINDINGS_OPEN = 3; // The strongest are shown in full; the rest open from their headline.

function findingCard(f) {
  return el("article", { class: "finding", id: `finding-${f.id}` },
    f.stat ? el("p", { class: "finding-stat" }, el("strong", {}, f.stat.value), el("span", {}, f.stat.label)) : null,
    el("h2", {}, f.title),
    findingBody(f));
}

function findingRow(f) {
  return disclosure(`finding-${f.id}`,
    [f.stat && !f.no_effect ? el("strong", { class: "finding-figure" }, f.stat.value) : null, el("span", { class: "fold-label" }, f.title)],
    null, findingBody(f));
}

async function renderFindings() {
  const data = await api("/api/findings");
  const strong = data.findings.filter((f) => !f.no_effect);
  const none = data.findings.filter((f) => f.no_effect);
  const [lead, ...rest] = strong.slice(0, FINDINGS_OPEN);
  const others = strong.slice(FINDINGS_OPEN);
  return [
    el("h1", {}, "Findings"),
    el("p", { class: "muted" }, "Transit, weather and city data compared, recomputed from the stored records."),
    data.findings.length ? null : el("p", { class: "empty" }, "Findings appear once enough data has been collected."),
    lead ? findingCard(lead) : null,
    rest.length ? el("div", { class: "finding-pair" }, rest.map(findingCard)) : null,
    others.length ? [el("h2", {}, "More findings"), el("div", { class: "folds finding-folds" }, others.map(findingRow))] : null,
    none.length ? [
      el("h2", {}, "No real difference"),
      el("p", { class: "muted" }, "Comparisons that came out about even."),
      el("div", { class: "folds finding-folds" }, none.map(findingRow)),
    ] : null,
  ];
}

// Torontrack's own subway arrival times (transit.forecast): how they did each day against
// TTC's countdown, and every model tried, promoted or not.
function missText(seconds) {
  if (seconds == null) return "–";
  return seconds < 90 ? `${Math.round(seconds)} s` : `${(seconds / 60).toFixed(1)} min`;
}

const FORECAST_STATUS = { live: "Live", retired: "Replaced", rejected: "Not promoted" };

function forecastDay(d) {
  return shortDayFmt.format(new Date(`${String(d).slice(0, 10)}T00:00:00Z`));
}

// How far off each source was, as two bars on one scale.
function missBars(rows, max) {
  return el("ul", { class: "miss-bars" }, rows.map(([name, seconds, own]) => el("li", { class: own ? "own" : null },
    el("span", {}, name), el("span", { class: "miss-track", "aria-hidden": "true" }, el("i", { style: { width: `${(100 * (seconds || 0)) / max}%` } })), el("strong", {}, missText(seconds)))));
}

// The latest scored day, or the day the live correction was tested on before any is scored.
function forecastScore(data) {
  const scored = data.daily.filter((d) => d.route_id === "all" && d.lead === 0 && d.mae != null);
  const last = scored[scored.length - 1];
  if (last) return { ttc: last.ttc_mae, ours: last.mae, coverage: last.coverage, day: last.service_date, note: `Average over ${numberFmt.format(last.samples)} countdowns on ${forecastDay(last.service_date)}, scored the next night.` };
  const test = data.live && data.live.metrics.candidate;
  return test ? { ttc: test.ttc_mae, ours: test.mae, coverage: test.coverage, day: null, note: `On ${forecastDay(data.live.test_date)}, the day the live correction was tested on.` } : null;
}

// One kind of forecast (subway, or buses and streetcars): how far off it was, the daily
// record, the leads by route, and every model tried.
function forecastSection(data, key, title, max, routeCell, routesNote, routeRows) {
  if (!data.models.length) {
    return [el("h2", {}, title), el("p", { class: "empty" }, "The first correction is trained overnight once three days of arrivals have been collected.")];
  }
  const totals = data.daily.filter((d) => d.route_id === "all" && d.lead === 0);
  const shown = forecastScore(data);
  const day = (shown && shown.day) || (totals[totals.length - 1] || {}).service_date;
  const byRoute = routeRows(data.daily.filter((d) => d.service_date === day && d.lead === 2 && d.route_id !== "all"));
  let chart = null;
  if (totals.length >= 2) {
    chart = findingChart({
      kind: "line",
      x: totals.map((d) => forecastDay(d.service_date).replace(/^\w+,? /, "")),
      series: [
        { name: "TTC countdown", values: totals.map((d) => Math.round(d.ttc_mae)) },
        { name: "Torontrack", values: totals.map((d) => (d.mae == null ? null : Math.round(d.mae))) },
      ],
      y_label: "Average miss in seconds, each day",
    });
    chart.classList.add("in-view", "miss-chart");
  }
  return el("section", { class: "forecast-kind" },
    el("h2", {}, title),
    shown ? [
      missBars([["TTC countdown", shown.ttc, false], ["Torontrack", shown.ours, true]], max),
      el("p", { class: "muted small" }, shown.note, shown.coverage == null ? "" : ` ${Math.round(100 * shown.coverage)}% of arrivals fell inside the likely range.`),
    ] : null,
    chart,
    el("div", { class: "folds" },
      byRoute.length ? disclosure(`forecast-routes-${key}`, el("span", { class: "fold-label" }, "By route, two minutes out"), null,
        el("p", { class: "muted small" }, `When the countdown said 2 minutes, on ${forecastDay(day)}. ${routesNote}`),
        el("div", { class: "table-scroll" }, el("table", { class: "hours" },
          el("thead", {}, el("tr", {}, ["Route", "Arrivals", "TTC miss", "Our miss"].map((h) => el("th", { scope: "col" }, h)))),
          el("tbody", {}, byRoute.map((d) => el("tr", {},
            el("td", {}, routeCell(d.route_id)),
            el("td", {}, numberFmt.format(d.samples)),
            el("td", {}, missText(d.ttc_mae)),
            el("td", {}, missText(d.mae)))))))) : null,
      disclosure(`forecast-models-${key}`, el("span", { class: "fold-label" }, "Every model tried"), plural(data.models.length, "model", "models"),
        el("p", { class: "muted small" }, "Each night's candidate, tested on the day after its training data. Average miss over every countdown that day."),
        el("div", { class: "table-scroll", tabindex: "0", role: "region", "aria-label": `Every ${title.toLowerCase()} model tried` }, el("table", { class: "hours model-table" },
          el("thead", {}, el("tr", {}, ["Tested on", "Result", "TTC", "Candidate", "Why"].map((h) => el("th", { scope: "col" }, h)))),
          el("tbody", {}, data.models.map((m) => el("tr", {},
            el("td", {}, forecastDay(m.test_date).replace(/^\w+,? /, "")),
            el("td", {}, FORECAST_STATUS[m.status] || m.status),
            el("td", {}, missText(m.metrics.candidate.ttc_mae)),
            el("td", {}, missText(m.metrics.candidate.mae)),
            el("td", { class: "small" }, m.reason)))))))));
}

// How buses and streetcars move between reports: the nightly replay of the usual pace,
// with and without the live street speed blended in (transit.forecast_motion).
function motionFold(data) {
  const label = el("span", { class: "fold-label" }, "Moving vehicles on the map");
  const intro = el("p", {}, "Between reports, the map moves each bus and streetcar at its route's usual pace for the hour. Each night the previous day is replayed stop by stop to test how much of the street's live speed, measured over the half hour before, to blend into that pace.");
  if (!data || !data.models.length) {
    return disclosure("forecast-motion", label, "Not scored yet", intro, el("p", { class: "muted" }, "The first replay is scored once street speeds have a usual figure to compare with, after about a week of collection."));
  }
  const m = data.models[0];
  const c = m.metrics.candidate;
  const names = { bus: "buses", streetcar: "streetcars" };
  const weights = data.live && data.live.params ? Object.entries(data.live.params.weights || {}) : [];
  return disclosure("forecast-motion", label, FORECAST_STATUS[m.status] || m.status, intro,
    el("p", {}, `Replay of ${forecastDay(m.test_date)}: off by ${missText(c.ttc_mae)} a stop at the usual pace alone, ${missText(c.mae)} with live street speed. Result: ${m.reason}.`),
    weights.length ? el("p", { class: "muted small" }, `Live blend of street speed: ${weights.map(([mode, w]) => `${names[mode] || mode} ${Math.round(100 * w)}%`).join(", ")}.`) : null);
}

async function renderForecast() {
  const data = await api("/api/forecast");
  const subway = forecastScore(data.subway);
  const surface = forecastScore(data.surface);
  const max = Math.max(1, ...[subway, surface].filter(Boolean).flatMap((s) => [s.ttc || 0, s.ours || 0]));
  return [
    el("h1", {}, "Arrival forecasts"),
    subway && subway.ours != null
      ? el("section", { class: "answer" },
          el("h2", {}, `Our subway times miss by ${missText(subway.ours)}. TTC's countdown misses by ${missText(subway.ttc)}`),
          el("p", {}, "Each night the site learns how far off the countdown was and corrects the next day's. A correction goes live only if it beats both the countdown and the one already live."))
      : el("p", {}, "Each night the site learns how far off TTC's countdown was and corrects the next day's times."),
    el("div", { class: "forecast-kinds" },
      forecastSection(data.subway, "subway", "Subway", max, (id) => badge(id, { small: true }), "", (rows) => rows),
      forecastSection(data.surface, "surface", "Buses and streetcars", max, (id) => el("span", { class: "route-pill bus" }, id),
        "The ten routes where the correction helped most.",
        (rows) => rows.filter((d) => d.mae != null && d.samples >= 50).sort((x, y) => (y.ttc_mae - y.mae) - (x.ttc_mae - x.mae)).slice(0, 10))),
    el("h2", {}, "How it works"),
    el("div", { class: "folds" },
      disclosure("forecast-method", el("span", { class: "fold-label" }, "How the forecast learns"), null,
        el("p", {}, "Every night the site takes each of the previous day's arrivals and compares it with what TTC's countdown said 10, 5 and 2 minutes before. For every group of arrivals (line or route, direction, weekday or weekend, time of day, and minutes out; on the subway also the platform) the model keeps the 10th, 50th and 90th percentile of how late vehicles arrived against the countdown, over the last 28 days."),
        el("p", {}, "Groups with few arrivals lean on the larger group above them, in proportion to how few they have, so one odd evening does not move their times. The middle figure shifts the arrival; the outer two give the likely range. Corrections fade to nothing as a vehicle reaches the stop and never move a time by more than five minutes."),
        el("p", {}, "Bus and streetcar arrivals are measured from vehicle positions as each stop is passed, and their errors are kept as daily histograms in 15-second steps, so figures are within a few seconds of exact."),
        el("p", { class: "muted small" }, "Light rail lines have no live data and keep their timetable times.")),
      motionFold(data.motion)),
  ];
}

async function renderEvents(dayParam) {
  const data = await api("/api/agenda");
  const { days, categories } = data;
  const day = days.includes(dayParam) ? dayParam : days[0];
  const f = eventsState.filter === "near" && !eventsState.near ? "all" : eventsState.filter;
  const near = f === "near" ? eventsState.near : null;
  const area = eventsArea();
  const districts = data.districts || [];
  const [home, lineData] = await Promise.all([
    api(`/api/last-trains?day=${day}`).catch(() => null),
    day === days[0] ? api("/api/lines").catch(() => null) : null,
  ]);
  const runs = new Map();
  for (const e of data.events) runs.set(eventSeries(e), [...(runs.get(eventSeries(e)) || []), e.date]);
  for (const [key, dates] of runs) runs.set(key, [...new Set(dates)].sort());
  const ctx = {
    categories, runs, days, near,
    home: home ? home.stations : null,
    lineStatus: lineData ? new Map(lineData.lines.map((l) => [l.id, l.status])) : null,
  };
  const keep = (e) => {
    if (!inArea(e, area)) return false;
    if (f === "all") return true;
    if (f === "free") return e.free === true;
    if (f === "evening") return isEvening(e);
    if (f === "near") return e.lat != null && metres(near, [e.lon, e.lat]) <= EVENT_NEAR_M;
    return e.category === f;
  };
  const shown = data.events.filter(keep);
  const counts = new Map(days.map((d) => [d, { all: 0, major: 0 }]));
  for (const e of shown) {
    const c = counts.get(e.date);
    if (!c || e.ongoing) continue;
    c.all += 1;
    if (e.major) c.major += 1;
  }
  const onDay = shown.filter((e) => e.date === day);
  const timed = onDay.filter((e) => !e.ongoing);
  if (near) timed.sort((a, b) => metres(near, [a.lon, a.lat]) - metres(near, [b.lon, b.lat]));
  const ongoing = onDay.filter((e) => e.ongoing);
  const majorCount = timed.filter((e) => e.major).length;
  const page = el(
    "div",
    { class: "events-page" },
    el("h1", {}, "Events"),
    el("p", { class: "muted" }, "What's on in Toronto and nearby over the next two weeks, and the station to get there."),
    el("label", { class: "select-row event-area" },
      el("span", {}, "Area"),
      el("select", { "data-event-area": "1" }, areaOptions(data.events, districts, area))),
    el(
      "div",
      { class: "chips event-filters", role: "group", "aria-label": "Show" },
      EVENT_FILTERS.map(([key, label]) => el("button", { type: "button", class: "chip small", "aria-pressed": String(f === key), "data-event-filter": key }, label)),
    ),
    eventsState.nearError ? el("p", { class: "muted small", role: "status" }, eventsState.nearError) : null,
    near ? el("p", { class: "muted small" }, `Within ${EVENT_NEAR_M / 1000} km of you, nearest first. Your location stays on this device.`) : null,
    el(
      "nav",
      { class: "day-strip", "aria-label": "Days" },
      days.map((d) => {
        const c = counts.get(d);
        const name = dayName(d, days);
        return el(
          "a",
          { class: `day${c.major ? " has-major" : ""}`, href: `#/events/${d}`, "aria-current": d === day ? "date" : null },
          el("span", { class: "day-name" }, name.short),
          el("span", { class: "day-num" }, String(Number(d.slice(8)))),
          // Read after the visible day, so a screen reader's name starts with what is shown.
          el("span", { class: "sr-only" }, `, ${plural(c.all, "event", "events")}`),
          el("span", { class: "day-dots", "aria-hidden": "true" }, Array.from({ length: Math.min(3, Math.ceil(c.all / 4)) }, () => el("i"))),
        );
      }),
    ),
    el("h2", { class: "agenda-day" }, dayName(day, days).long),
    majorCount ? el("p", { class: "muted small" }, `${plural(majorCount, "event", "events")} at a major venue: stations nearby will be busy.`) : null,
    timed.length
      ? el("ol", { class: "agenda" }, timed.map((e) => agendaItem(e, ctx)))
      : el("p", { class: "muted" }, f === "all" && area === "all" ? "Nothing listed for this day yet." : "Nothing of this kind listed for this day."),
    ongoing.length
      ? el(
          "details",
          { class: "card ongoing", "data-key": "ongoing" },
          el("summary", {}, plural(ongoing.length, "ongoing exhibit, market or program", "ongoing exhibits, markets and programs")),
          el("ol", { class: "agenda" }, ongoing.map((e) => agendaItem(e, ctx))),
        )
      : null,
    el(
      "p",
      { class: "muted small" },
      "Festivals and community events: City of Toronto festivals and events calendar, under the Open Government Licence – Toronto.",
      data.sources.ticketmaster ? " Concerts, games and shows: Ticketmaster; tickets are sold on Ticketmaster." : "",
      " Walking times are straight-line estimates. Last trains are from the TTC timetable.",
    ),
  );
  page.addEventListener("change", (event) => {
    const select = event.target.closest("[data-event-area]");
    if (!select) return;
    try { localStorage.setItem(EVENTS_AREA_KEY, select.value); } catch { /* Private mode: the choice lasts this visit. */ }
    route({ refresh: true });
  });
  page.addEventListener("click", (event) => {
    const ics = event.target.closest("[data-event-ics]");
    if (ics) {
      const e = data.events.find((x) => x.id === ics.dataset.eventIcs);
      if (e) downloadIcs(e);
      return;
    }
    const filter = event.target.closest("[data-event-filter]");
    if (filter && filter.dataset.eventFilter === "near" && !eventsState.near) {
      eventsState.nearError = null;
      if (!navigator.geolocation) {
        eventsState.nearError = "This browser cannot share a location.";
        route({ refresh: true });
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          eventsState.near = [pos.coords.longitude, pos.coords.latitude];
          eventsState.filter = "near";
          route({ refresh: true });
        },
        () => {
          eventsState.nearError = "Location is off or was not allowed, so events cannot be sorted by distance.";
          route({ refresh: true });
        },
        { timeout: 10000, maximumAge: 300000 },
      );
      return;
    }
    if (filter) {
      eventsState.nearError = null;
      eventsState.filter = filter.dataset.eventFilter;
      route({ refresh: true });
      return;
    }
    const go = event.target.closest("[data-event-go]");
    if (go) {
      const e = data.events.find((x) => x.id === go.dataset.eventGo);
      if (!e) return;
      // The map picks this up once its trip planner is ready (renderMap).
      mapState.pendingTrip = { coord: [e.lon, e.lat], name: e.venue || e.name };
      location.hash = "#/map";
    }
  });
  return page;
}

// Developers: the public API from /api/catalog (transit.web.api_catalog), with a "Try it"
// that shows the start of each example response, and the other ways to use the data.
const TRY_LINES = 40;

function codeBlock(text) {
  // Focusable, so a keyboard can scroll a long line into view.
  return el("pre", { class: "code", tabindex: "0" }, el("code", {}, text));
}

async function tryEndpoint(button) {
  const out = button.closest(".api-endpoint").querySelector(".api-output");
  button.disabled = true;
  try {
    const response = await fetch(button.dataset.try, { headers: { Accept: "application/json" } });
    const type = response.headers.get("Content-Type") || "";
    const body = type.includes("json") ? JSON.stringify(await response.json(), null, 2) : await response.text();
    const lines = body.split("\n");
    const shown = lines.slice(0, TRY_LINES).join("\n") + (lines.length > TRY_LINES ? `\n… ${numberFmt.format(lines.length - TRY_LINES)} more lines` : "");
    out.replaceChildren(el("p", { class: "muted small" }, `HTTP ${response.status} · ${sizeText(body.length)}`), codeBlock(shown));
  } catch (error) {
    out.replaceChildren(el("p", { class: "muted small" }, `Could not load it: ${error.message}`));
  } finally {
    button.disabled = false;
  }
}

async function renderDevelopers() {
  const data = await api("/api/catalog");
  const origin = location.origin;
  const lineIds = lines.length ? lines.map((l) => l.id) : ["1", "2", "4"];
  const page = el(
    "div",
    { class: "developers-page" },
    el("h1", {}, "Developers"),
    el("p", { class: "lead" }, "Everything on this site is open: a JSON API with no key or sign-up, daily data files, a calendar of planned closures and status badges. Build on it."),
    el("section", { class: "card" },
      el("h2", {}, "Start"),
      codeBlock(`curl ${origin}/api/status`),
      codeBlock(`const res = await fetch("${origin}/api/stations/union");\nconst { station } = await res.json();\nconsole.log(station.directions[0].arrivals);`),
      el("ul", { class: "small" },
        el("li", {}, `No key. Other sites may call it from the browser (CORS is open on the endpoints below).`),
        el("li", {}, `Up to ${data.rate_limit_per_minute} requests a minute from one address; more get HTTP 429 with Retry-After.`),
        el("li", {}, `Responses are rebuilt at most every ${data.cache_seconds} seconds. Each has generated_at; poll no faster than that.`),
        el("li", {}, "Times are ISO 8601 with their offset. Fields may be added; a field is not removed or renamed without a note in the source repository."),
        el("li", {}, "Show the attribution field of each response where you use its data. TTC, Bike Share Toronto and City of Toronto data are under the Open Government Licence – Toronto. Not affiliated with any of them."),
      ),
    ),
    data.groups.map((g) => el("section", { class: "api-group" },
      el("h2", {}, g.name),
      el("ul", { class: "bare api-list" }, g.endpoints.map((e) => el("li", { class: "api-endpoint card" },
        el("p", { class: "api-path" }, el("code", {}, `GET ${e.path}`)),
        el("p", { class: "small" }, e.summary),
        el("p", { class: "agenda-actions" },
          el("button", { type: "button", class: "button small", "data-try": e.example }, "Try it"),
          el("a", { class: "linkish small", href: e.example, target: "_blank", rel: "noopener" }, e.example)),
        el("div", { class: "api-output", "aria-live": "polite" })))))),
    el("section", { class: "api-group" },
      el("h2", {}, "Calendar of planned closures"),
      el("p", { class: "small" }, "Planned subway and light rail closures from TTC's alerts, as a calendar your app keeps up to date."),
      codeBlock(`${origin}/calendar/closures.ics`),
      el("p", {}, el("a", { class: "button small", href: `webcal://${location.host}/calendar/closures.ics` }, "Subscribe"))),
    el("section", { class: "api-group" },
      el("h2", {}, "Status badges"),
      el("p", { class: "small" }, "A line's status as a small image, for a README or another site. It updates with the line."),
      el("p", { class: "badge-row" }, lineIds.map((id) => el("img", { src: `/badge/line/${id}.svg`, alt: `TTC Line ${id} status`, height: 20 }))),
      codeBlock(`<img src="${origin}/badge/line/1.svg" alt="TTC Line 1 status">`),
      codeBlock(`![TTC Line 1 status](${origin}/badge/line/1.svg)`)),
    el("section", { class: "api-group" },
      el("h2", {}, "Data files"),
      el("p", { class: "small" }, "Every measured gap between trains, Bike Share availability and elevator outages, as daily Parquet and CSV files with column descriptions. ",
        el("a", { href: "#/data" }, "Downloads"), " · ", el("a", { href: "/data/index.json" }, "index.json"))),
    el("details", { class: "card" },
      el("summary", {}, "Used by this site only"),
      el("ul", { class: "small" }, data.site_only.map((o) => el("li", {}, el("code", {}, o.path), ` – ${o.reason}`)))),
  );
  page.addEventListener("click", (event) => {
    const button = event.target.closest("[data-try]");
    if (button) tryEndpoint(button);
  });
  return page;
}

function markCurrentNav(kind, id) {
  for (const link of document.querySelectorAll("#line-nav a, nav.primary a, .tabs a")) {
    const href = link.getAttribute("href");
    // Findings has its own place in the desktop bar; on a phone it is under More.
    const more = href === "#/explore" && EXPLORE_KINDS.has(kind) && !(kind === "findings" && link.closest("nav.primary"));
    const current = kind
      ? (kind === "line" && href === `#/line/${id}`) || href === `#/${kind}` || more
      : href === "#/";
    if (current) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function skeleton() {
  return el("div", { class: "skeleton", "aria-hidden": "true" },
    el("div", { class: "sk-title" }), el("div", { class: "sk-line" }), Array.from({ length: 5 }, () => el("div", { class: "sk-row" })));
}

// Swap in new content. Navigations cross-fade (View Transitions, where supported) and
// stagger their sections in; periodic refreshes replace content without any motion.
let heroFrom = null; // The badge a visitor clicked, which glides into the next page's heading.
