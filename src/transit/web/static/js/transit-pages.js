"use strict";
// Line, station and reliability pages.
// One of the site's scripts, loaded in order by index.html; they share one scope.

// Spread trains that would overlap on the diagram sideways, away from the line.
function trainOffsets(trains) {
  const offsets = new Map();
  for (const direction of [0, 1]) {
    let previous = null;
    let shift = 0;
    for (const train of trains.filter((t) => t.direction_id === direction).sort((a, b) => a.position - b.position)) {
      shift = previous !== null && train.position - previous < OVERLAP_ROWS ? shift + 1 : 0;
      offsets.set(train, shift);
      previous = train.position;
    }
  }
  return offsets;
}

function lineDiagram(data) {
  const lineId = data.line.id;
  const last = data.stations.length - 1;
  const strip = el(
    "div",
    { class: "strip", style: { height: `${data.stations.length * ROW}px` } },
    el("div", { class: "bar", "aria-hidden": "true", style: { background: data.line.color || "#777" } }),
    el(
      "ol",
      { "aria-label": `Stations on ${data.line.name}` },
      data.stations.map((s, i) => {
        const transfers = (stationLines.get(s.key) || []).filter((l) => l !== lineId);
        return el(
          "li",
          { class: i === 0 || i === last ? "terminal" : null },
          el("a", { href: `#/station/${s.key}` }, s.name, transfers.length ? el("span", { class: "badges" }, transfers.map((l) => badge(l, { link: false, small: true }))) : null),
        );
      }),
    ),
  );
  for (const gap of data.gaps.filter((g) => g.long)) {
    const top = Math.min(gap.from_position, gap.to_position) * ROW + ROW / 2;
    const size = Math.abs(gap.to_position - gap.from_position) * ROW;
    strip.append(el("div", { class: `gap d${gap.direction_id}`, "aria-hidden": "true", style: { top: `${top}px`, height: `${Math.max(size, 24)}px` } }, `${Math.round(gap.seconds / 60)} min`));
  }
  const offsets = trainOffsets(data.trains);
  for (const train of data.trains) {
    const outward = (offsets.get(train) || 0) * 12 * (train.direction_id === 0 ? -1 : 1);
    strip.append(el("div", {
      class: `train d${train.direction_id}${train.at_station ? " at" : ""}`,
      "aria-hidden": "true",
      "data-move": `${train.train_id}-${train.direction_id}`,
      style: { top: `${train.position * ROW + ROW / 2}px`, translate: `${outward}px 0` },
      title: `Train ${train.train_id}: ${train.at_station ? "at" : "approaching"} ${train.station}`,
    }));
  }
  return strip;
}

const TIMETABLE_NOTE = "TTC publishes no live data for this line, so trains are placed by timetable.";

function directionSummary(data, dir) {
  const trains = data.trains.filter((t) => t.direction_id === dir.direction_id);
  const longGaps = data.gaps.filter((g) => g.long && g.direction_id === dir.direction_id);
  const headway = data.scheduled_headway_seconds[dir.direction_id];
  return el(
    "section",
    { class: "card" },
    el("h2", {}, `Towards ${dir.towards}`),
    el("p", { class: "muted" }, `${plural(trains.length, "train", "trains")} ${data.line.timetable ? "scheduled now" : "running"}`, headway ? `, scheduled every ${minutesText(headway)}` : ""),
    data.line.timetable ? null : longGaps.length
      ? el("p", {}, el("strong", { class: "warn" }, `Longest gap now: ${wholeMinutes(Math.max(...longGaps.map((g) => g.seconds)))} min`), longGaps.length > 1 ? `, one of ${longGaps.length} well above the schedule.` : ", well above the schedule.")
      : el("p", { class: "muted" }, "No gap well above the schedule."),
    el(
      "details",
      { "data-key": `trains-${dir.direction_id}` },
      el("summary", {}, "Train list"),
      el("ul", { class: "plain" }, trains.map((t) => el("li", {}, t.at_station ? `At ${t.station}` : `Approaching ${t.station} (${minutesText(t.eta_seconds)})`))),
    ),
  );
}

// The line page's headline numbers: trains now, the schedule, the longest gap now, and
// today's share of regular gaps and longest gap from /api/reliability.
function lineGlance(data, rel) {
  const live = !data.line.timetable;
  const headways = Object.values(data.scheduled_headway_seconds || {}).filter(Boolean);
  const longestNow = data.gaps.length ? Math.max(...data.gaps.map((g) => g.seconds)) : null;
  const hours = rel && rel.available ? rel.hourly[data.line.id] || [] : [];
  const compared = hours.reduce((n, h) => n + (h.today_compared || 0), 0);
  const regular = compared ? Math.round(hours.reduce((n, h) => n + (h.today_regular_pct || 0) * (h.today_compared || 0), 0) / compared) : null;
  const worst = rel && rel.available ? rel.longest_gaps_today.find((g) => g.route_id === data.line.id) : null;
  const tile = (value, label, note, tone) => el("li", { class: `glance-tile${tone ? ` ${tone}` : ""}` },
    el("span", { class: "glance-value" }, value), el("span", { class: "glance-label" }, label), note ? el("span", { class: "glance-note" }, note) : null);
  return el("ul", { class: "glance", "aria-label": "This line at a glance" },
    tile(String(data.trains.length), live ? "trains running now" : "trains scheduled now"),
    headways.length ? tile(minutesText(Math.round(headways.reduce((a, b) => a + b, 0) / headways.length)), "between trains, scheduled") : null,
    live && longestNow ? tile(`${Math.round(longestNow / 60)} min`, "longest gap right now", null, data.gaps.some((g) => g.long) ? "warn" : null) : null,
    regular != null ? tile(`${regular}%`, "of gaps regular today", null, regular >= 90 ? "ok" : regular >= 75 ? "warn" : "bad") : null,
    worst ? tile(`${Math.round(worst.gap_seconds / 60)} min`, "longest gap today", `at ${worst.station_name}, towards ${worst.towards}`) : null);
}

function lineToday(data, rel) {
  const hours = rel && rel.available ? rel.hourly[data.line.id] || [] : [];
  if (!hours.length) return null;
  return el("section", { class: "line-today", "aria-label": "Reliability by hour today" },
    el("h2", { class: "with-link" }, "Today, hour by hour", el("a", { class: "small", href: "#/reliability" }, "Reliability")),
    el("div", { class: "heat-strip" }, hourCells(hours)),
    el("div", { class: "heat-axis", "aria-hidden": "true" }, ["5 a.m.", "9 a.m.", "1 p.m.", "5 p.m.", "9 p.m.", "1 a.m."].map((x) => el("span", {}, x))),
    el("p", { class: "muted small" }, "Green and blue: trains came close to schedule. Yellow, orange and red: more of the gaps ran long."));
}

// The line's state in words. Normal service with a long gap is explained rather than left
// to look like a contradiction: the TTC reports trouble, a gap alone is not trouble yet.
function lineStateBand(data, unusual) {
  const [state] = lineStates([{ id: data.line.id, status: data.status, stations: data.stations.map((s) => s.key), disruptions: [] }], unusual);
  const long = data.gaps.filter((g) => g.long).sort((a, b) => b.seconds - a.seconds)[0];
  const towards = long && (data.line.directions.find((d) => d.direction_id === long.direction_id) || {}).towards;
  const text = state.text || (state.kind !== "normal" ? "The TTC's status for this line is not up to date."
    : data.line.timetable ? "No TTC alerts for this line."
      : long ? `No TTC alerts. There is one ${wholeMinutes(long.seconds)} min gap${towards ? ` towards ${towards}` : ""}, longer than scheduled${unusual ? " but not rare for this hour" : ""}.`
        : "No TTC alerts, and trains are evenly spaced.");
  return el("section", { class: `state-band ${state.kind}`, "aria-label": "Status now" },
    statusPill(STATE_PILL[state.kind], state.kind === "normal" ? "Normal service" : state.label),
    el("p", {}, text),
    state.source ? el("p", { class: "board-source" }, state.source) : null);
}

async function renderLine(id) {
  const [data, rel, unusual] = await Promise.all([api(`/api/lines/${encodeURIComponent(id)}`), api("/api/reliability").catch(() => null), api("/api/unusual").catch(() => null)]);
  const [dir0, dir1] = [0, 1].map((d) => data.line.directions.find((x) => x.direction_id === d));
  return [
    titleRow(el("h1", { class: "with-badge" }, badge(data.line.id, { link: false }), data.line.name), "line", data.line.id, data.line.name),
    data.line.timetable ? null : staleNotice(data.predictions_as_of, "Train predictions"),
    el("div", { class: "line-page" },
    el("div", {},
    lineStateBand(data, unusual),
    lineGlance(data, rel),
    data.line.timetable ? el("p", { class: "muted small" }, TIMETABLE_NOTE) : null,
    el("div", { class: "grid directions" }, [dir0, dir1].filter(Boolean).map((dir) => directionSummary(data, dir))),
    lineToday(data, rel),
    data.line.timetable ? null : el("nav", { class: "line-more", "aria-label": "More on this line" },
      el("a", { class: "line-more-link", href: `#/reliability/replay/${encodeURIComponent(data.line.id)}` }, el("strong", {}, "Replay a past day"), el("span", {}, "Every train over three hours, with the long gaps marked")),
      el("a", { class: "line-more-link", href: "#/reliability/report" }, el("strong", {}, "Long-term report"), el("span", {}, "Reliability since collection began, against TTC's delay log")))),
    el("div", {},
    el("h2", {}, "Where the trains are"),
    el(
      "div",
      { class: "diagram" },
      el("div", { class: "legend", "aria-hidden": "true" }, el("span", {}, dir0 ? `↓ to ${dir0.towards}` : ""), el("span", {}, dir1 ? `↑ to ${dir1.towards}` : "")),
      lineDiagram(data),
      el(
        "ul",
        { class: "key", "aria-hidden": "true" },
        el("li", {}, el("span", { class: "train d0 sample" }), "Train between stations"),
        el("li", {}, el("span", { class: "train at sample" }), "Train at a station"),
        el("li", {}, el("span", { class: "gap sample" }), "Gap well above the schedule"),
      ),
      el("p", { class: "muted small" }, data.line.timetable ? "Positions follow the timetable. The train lists give the same information as text." : "Positions are estimated from predicted arrival times. The train lists give the same information as text."),
    ))),
  ];
}

function scheduledLine(id) {
  return Boolean((lines.find((l) => l.id === id) || {}).timetable);
}

function arrivalsCard(d) {
  return el(
    "section",
    { class: "card next-trains" },
    el("h3", { class: "with-badge" }, badge(d.line, { link: false, small: true }), el("span", {}, d.platform, d.platform.includes(d.towards) ? null : el("span", { class: "muted" }, ` to ${d.towards}`))),
    d.arrivals.length
      ? el(
          "ul",
          { class: "arrivals" },
          d.arrivals.map((a, i) => el("li", {}, arrivalMins(a.minutes, null, `${d.line}-${d.platform}-${i}`), el("span", { class: "muted" }, timeFmt.format(new Date(a.arrival)), a.scheduled ? " scheduled" : "", likelyRange(a)))),
        )
      : el("p", { class: "muted" }, scheduledLine(d.line) ? "No scheduled trains right now." : "No predictions right now."),
  );
}

function bikeCard(d) {
  return el(
    "li",
    { class: "card bike" },
    el("strong", {}, d.name),
    el(
      "p",
      { class: "bike-stats" },
      el("span", {}, el("b", {}, d.bikes), d.bikes === 1 ? " bike" : " bikes"),
      el("span", {}, el("b", {}, d.docks), d.docks === 1 ? " open dock" : " open docks"),
      el("span", { class: "muted" }, `${d.distance_m} m away`),
      d.renting ? null : el("span", { class: "warn" }, "Not renting"),
    ),
  );
}

// Said once under all the platforms, not under each.
function arrivalNotes(directions) {
  const learned = directions.some((d) => d.arrivals.some((a) => a.range_minutes));
  const timetable = [...new Set(directions.filter((d) => scheduledLine(d.line)).map((d) => d.line))];
  if (!learned && !timetable.length) return null;
  return el("p", { class: "muted small" },
    learned ? ["Times are Torontrack's own forecast. ", el("a", { href: "#/forecast" }, "How accurate it is")] : null,
    timetable.length ? `${learned ? ". " : ""}Line ${joinWords(timetable)} times are from the timetable: TTC publishes no live data for ${timetable.length > 1 ? "them" : "it"}.` : null);
}

// The station's lines: one with a problem in full, as on the Status page; the rest in a word.
function stationStatus(statuses, unusual) {
  const states = lineStates(statuses.map((s) => ({ id: s.line, status: s, stations: [], disruptions: [] })), unusual);
  const trouble = states.filter((s) => s.kind !== "normal");
  const calm = states.filter((s) => s.kind === "normal");
  return [
    trouble.length ? statusBoard(trouble) : null,
    calm.length ? el("p", { class: "status-line station-calm" }, statusPill("normal", `${lineWords(calm)}: normal service`)) : null,
  ];
}

function elevatorHistoryText(h) {
  if (!h) return el("p", { class: "muted small" }, "No elevator or escalator outages here in the last 30 days.");
  const parts = [];
  if (h.elevator_hours) parts.push(`elevators ${h.elevator_hours.toLocaleString("en-CA")} h`);
  if (h.escalator_hours) parts.push(`escalators ${h.escalator_hours.toLocaleString("en-CA")} h`);
  return el("p", { class: "muted small" },
    `Out of service in the last ${h.days} days: ${parts.join(", ") || "under an hour"}, across ${plural(h.devices, "device", "devices")}.`,
    h.elevator_rank ? ` Ranks ${ordinal(h.elevator_rank)} for elevator downtime in the network.` : "");
}

// First and last train each way today, from the timetable (queries.last_trains).
function serviceSpan(span) {
  if (!span || !span.length) return null;
  return disclosure("span", el("span", { class: "fold-label" }, "First and last trains today"), null,
    el("div", { class: "table-scroll" }, el("table", { class: "hours" },
      el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "Towards"), el("th", { scope: "col" }, "First"), el("th", { scope: "col" }, "Last"))),
      el("tbody", {}, span.map((t) => el("tr", {},
        el("th", { scope: "row" }, badge(t.line, { link: false, small: true }), ` ${t.towards}`),
        el("td", {}, timeFmt.format(new Date(t.first))),
        el("td", {}, timeFmt.format(new Date(t.last)))))))),
    el("p", { class: "muted small" }, "From the TTC timetable. The last train may end before the end of the line."));
}

async function renderStation(key) {
  const [data, unusual] = await Promise.all([api(`/api/stations/${encodeURIComponent(key)}`), api("/api/unusual").catch(() => null)]);
  const station = data.station;
  const bikes = data.bike_share;
  return [
    titleRow(el("h1", { class: "with-badge" }, station.name, station.lines.map((l) => badge(l))), "station", station.key, station.name),
    stationStatus(data.line_status, unusual),
    staleNotice(data.predictions_as_of, "Train predictions"),
    el("h2", {}, "Next trains"),
    station.directions.length ? el("div", { class: "grid" }, station.directions.map(arrivalsCard)) : el("p", { class: "empty" }, "No trains are listed for this station."),
    arrivalNotes(station.directions),
    data.alerts.length ? [el("h2", {}, "Alerts at this station"), data.alerts.map(alertCard)] : null,
    el("div", { class: "folds" },
      serviceSpan(data.service_span),
      disclosure("station-elevators", el("span", { class: "fold-label" }, "Elevators and escalators"),
        data.alerts.some((a) => a.kind === "accessibility") ? "Outage, see the alert above" : "No outage now", elevatorHistoryText(data.elevator_history))),
    el("h2", { class: "with-link" }, "Nearest Bike Share", el("a", { href: `#/map/${station.key}`, class: "small" }, "View on map")),
    staleNotice(bikes, "Bike Share availability"),
    bikes.docks.length ? el("ul", { class: "grid bare" }, bikes.docks.map(bikeCard)) : el("p", { class: "empty" }, "No Bike Share data yet."),
  ];
}

function hourLabel(hour) {
  const h = hour % 24;
  const label = `${h % 12 || 12} ${h < 12 ? "a.m." : "p.m."}`;
  return hour >= 24 ? `${label} (late)` : label;
}

function meter(pct) {
  if (pct === null || pct === undefined) return el("span", { class: "muted" }, "–");
  return el(
    "span",
    { class: "meter", role: "img", "aria-label": `${pct}%` },
    el("span", { class: "fill", style: { width: `${pct}%` } }),
    el("span", { class: "value", "aria-hidden": "true" }, `${pct}%`),
  );
}

function outageText(minutes) {
  const h = Math.floor(minutes / 60);
  return h ? `${h} h ${minutes % 60} min` : `${minutes} min`;
}

function gapList(gaps) {
  if (!gaps.length) return el("p", { class: "muted" }, "No long delays measured today.");
  return el(
    "ol",
    { class: "gaps" },
    gaps.map((g) =>
      el(
        "li",
        {},
        el("strong", { class: "mins" }, `+${Math.round(g.excess_seconds / 60)} min`),
        el(
          "span",
          {},
          `${Math.round(g.gap_seconds / 60)} min gap at `,
          el("a", { href: `#/station/${g.station_key}` }, g.station_name),
          g.both_directions ? " in both directions" : ` to ${g.towards}`,
          el("span", { class: "muted" }, ` · ${timeFmt.format(new Date(g.start))}–${timeFmt.format(new Date(g.end))} · usually every ${minutesText(g.scheduled_headway_seconds)}`, g.trains_delayed > 1 ? ` · ${g.trains_delayed} trains delayed` : ""),
        ),
      ),
    ),
  );
}

// Share of regular gaps by hour of service, as coloured cells: green when trains came as
// scheduled, through amber, to red when many gaps were long. Hours not yet run are blank.
const HOURS_SHOWN = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25];
const hourName = (h) => { const x = h % 24; return x === 0 ? "midnight" : x === 12 ? "noon" : x < 12 ? `${x} a.m.` : `${x - 12} p.m.`; };

function reliabilityColour(pct) {
  if (pct == null) return null;
  return pct >= 90 ? "var(--rel-1)" : pct >= 80 ? "var(--rel-2)" : pct >= 65 ? "var(--rel-3)" : pct >= 50 ? "var(--rel-4)" : "var(--rel-5)";
}

// Fewer measured gaps than this and a percentage is shown faded, with its count: one late
// train in five gaps is 80%, which says little about the hour.
const FEW_GAPS = 10;

function thinNote(pct, compared) {
  return pct != null && compared != null && compared < FEW_GAPS
    ? el("span", { class: "muted small thin-note" }, ` from ${compared} ${compared === 1 ? "gap" : "gaps"}`)
    : null;
}

function hourCells(hours, { week = false } = {}) {
  const by = new Map(hours.map((h) => [h.hour, h]));
  return HOURS_SHOWN.map((hour, k) => {
    const h = by.get(hour) || by.get(hour % 24);
    const pct = h ? (week ? h.week_regular_pct : h.today_headways ? h.today_regular_pct : null) : null;
    const colour = reliabilityColour(pct);
    const compared = h ? (week ? h.week_compared : h.today_compared) : null;
    const thin = pct != null && compared != null && compared < FEW_GAPS;
    return el("span", { class: `heat-cell${colour ? "" : " empty"}${thin ? " thin" : ""}`, style: { "--k": k, background: colour || "" },
      title: pct == null ? `${hourName(hour)}: no trains measured` : `${hourName(hour)}: ${pct}% of gaps regular${h.today_delays ? `, ${h.today_delays} long gaps` : ""}${thin ? ` (only ${compared} gaps measured)` : ""}` });
  });
}

// The scale the squares are coloured by.
function heatLegend() {
  return el("div", { class: "heat-legend" }, el("span", { class: "muted small" }, "Gaps close to schedule:"),
    [["var(--rel-1)", "90%+"], ["var(--rel-2)", "80%"], ["var(--rel-3)", "65%"], ["var(--rel-4)", "50%"], ["var(--rel-5)", "less"]].map(([c, t]) =>
      el("span", { class: "heat-key small" }, el("span", { class: "heat-cell", style: { background: c } }), t)),
    el("span", { class: "heat-key small" }, el("span", { class: "heat-cell thin", style: { background: "var(--rel-1)" } }), `faded: under ${FEW_GAPS} gaps`));
}

// A line's share of regular gaps today, weighted by how many were measured each hour.
function regularToday(hours) {
  const compared = hours.reduce((n, h) => n + (h.today_compared || 0), 0);
  return { compared, regular: hours.reduce((n, h) => n + (h.today_regular_pct || 0) * (h.today_compared || 0), 0) };
}

// The first few items of a ranking, with the rest one press away.
function topList(key, items, shown = 5) {
  return [
    el("ol", { class: "gaps" }, items.slice(0, shown)),
    items.length > shown ? el("details", { class: "more-items", "data-key": `more-${key}` }, el("summary", {}, `Show ${items.length - shown} more`), el("ol", { class: "gaps" }, items.slice(shown))) : null,
  ];
}

const foldLabel = (...text) => el("span", { class: "fold-label" }, text);

function hourTable(hours) {
  if (!hours.length) return el("p", { class: "muted" }, "No data yet.");
  return el("div", { class: "table-scroll" }, el(
    "table",
    { class: "hours" },
    el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "Hour"), el("th", { scope: "col" }, "Today"), el("th", { scope: "col" }, "Last 7 days"), el("th", { scope: "col" }, "Delays today"))),
    el(
      "tbody",
      {},
      hours.map((h) =>
        el("tr", {}, el("th", { scope: "row" }, hourLabel(h.hour)), el("td", {}, meter(h.today_regular_pct), thinNote(h.today_regular_pct, h.today_compared)), el("td", {}, meter(h.week_regular_pct), thinNote(h.week_regular_pct, h.week_compared)), el("td", {}, h.today_delays)),
      ),
    ),
 ));
}

function outageItem(o) {
  return el(
    "li",
    {},
    el("a", { href: `#/station/${o.station_key}` }, o.station_name),
    el("span", { class: "muted" }, ` ${o.device_type}`),
    el("span", { class: "mins" }, o.began_before_collection ? `≥ ${outageText(o.duration_minutes)}` : outageText(o.duration_minutes)),
  );
}

// Open-data downloads listed from /api/datasets (the export's index.json).
const fileDayFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric",
});

function sizeText(bytes) {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

const fileMonthFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", month: "long", year: "numeric" });
const fileRangeFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

function downloadRow(f) {
  return el(
    "li",
    {},
    el("span", {}, f.day ? fileDayFmt.format(new Date(`${f.day}T00:00:00Z`)) : "All to date", f.partial ? " (partial day)" : ""),
    el("span", { class: "muted small" }, `${numberFmt.format(f.rows)} rows`),
    el(
      "span",
      { class: "links" },
      el("a", { href: `/data/${f.files.parquet.path}`, download: "" }, `Parquet, ${sizeText(f.files.parquet.bytes)}`),
      el("a", { href: `/data/${f.files.csv.path}`, download: "" }, `CSV, ${sizeText(f.files.csv.bytes)}`),
    ),
  );
}

// "22 days, 9 Oct to 30 Oct 2026 · 1,034,215 rows" for a dataset of daily files.
function coverageText(files) {
  const days = files.filter((f) => f.day).map((f) => f.day).sort();
  const rows = numberFmt.format(files.reduce((sum, f) => sum + f.rows, 0));
  if (!days.length) return `${rows} rows`;
  const at = (day) => fileRangeFmt.format(new Date(`${day}T00:00:00Z`));
  return `${plural(days.length, "day", "days")}, ${at(days[0])} to ${at(days[days.length - 1])} · ${rows} rows`;
}

// Files older than the first week, one collapsed list per month, newest month first, so
// the list stays short however long collection runs.
function earlierFiles(name, files) {
  const months = new Map();
  for (const f of files) {
    const key = f.day.slice(0, 7);
    if (!months.has(key)) months.set(key, []);
    months.get(key).push(f);
  }
  return [...months].map(([key, list]) =>
    el(
      "details",
      { class: "month", "data-key": `files-${name}-${key}` },
      el("summary", {}, `${fileMonthFmt.format(new Date(`${key}-01T00:00:00Z`))} · ${plural(list.length, "file", "files")}`),
      el("ul", { class: "downloads" }, list.map(downloadRow)),
    ),
  );
}

function downloadSection(sets) {
  if (!sets.available) return null;
  const shown = 7;
  return [
    el("h2", { id: "download" }, "Download the data"),
    el(
      "p",
      { class: "muted" },
      "Daily files from this project's own collection, free to reuse with attribution. ",
      "Parquet for analysis tools, gzipped CSV for spreadsheets.",
    ),
    el("div", { class: "folds" }, sets.datasets
      .filter((d) => d.files.length)
      .map((d) =>
        disclosure(
          `dataset-${d.name}`,
          el("span", { class: "fold-label" }, d.title),
          plural(d.files.length, "file", "files"),
          el("p", { class: "dataset-coverage" }, coverageText(d.files)),
          el("p", { class: "muted small" }, d.description, d.day ? ` One file per day (${d.day}).` : ""),
          el("ul", { class: "downloads" }, d.files.slice(0, shown).map(downloadRow)),
          d.files.length > shown ? earlierFiles(d.name, d.files.slice(shown)) : null,
          el(
            "details",
            { "data-key": `columns-${d.name}` },
            el("summary", {}, "Columns"),
            el("dl", { class: "facts columns" }, Object.entries(d.columns).map(([name, text]) => [el("dt", {}, el("code", {}, name)), el("dd", {}, text)])),
          ),
        ),
      )),
    el(
      "p",
      { class: "muted small" },
      sets.licence,
      " ",
      el("a", { href: sets.licence_url }, "Licence terms"),
      ". Row counts and SHA-256 checksums for every file are in ",
      el("a", { href: "/data/index.json" }, "index.json"),
      ".",
    ),
  ];
}

// One Reliability tab with four views: today's measurements, the long-term report, the
// monthly report card and the day replay.
function reliabilityHeader(current) {
  const views = [["today", "#/reliability", "Today"], ["report", "#/reliability/report", "Long term"], ["card", "#/reliability/card", "Monthly"], ["replay", "#/reliability/replay", "Replay"]];
  return [
    el("h1", {}, "Reliability"),
    el("nav", { class: "view-tabs", "aria-label": "Reliability views" },
      views.map(([key, href, label]) => el("a", { href, "aria-current": key === current ? "page" : null }, label))),
  ];
}

async function renderReliability() {
  const data = await api("/api/reliability");
  if (!data.available) {
    return [
      ...reliabilityHeader("today"),
      el("p", { class: "empty" }, "Nothing has been measured yet. Figures appear after the first scheduled build."),
    ];
  }
  const coverage = data.coverage;
  const outages = data.outages;
  const rows = lines.map((line) => {
    const hours = data.hourly[line.id] || [];
    const { compared, regular } = regularToday(hours);
    const gaps = data.longest_gaps_today.filter((g) => g.route_id === line.id);
    return { line, hours, compared, regular, pct: compared ? Math.round(regular / compared) : null, gaps };
  }).filter((r) => r.hours.length);
  // A line placed by timetable has too few live arrivals to speak for the network.
  const live = rows.filter((r) => !r.line.timetable && r.compared);
  const all = live.reduce((n, r) => n + r.compared, 0);
  const worst = live.flatMap((r) => r.gaps).sort((a, b) => b.excess_seconds - a.excess_seconds)[0];
  const share = all ? Math.round(live.reduce((n, r) => n + r.regular, 0) / all) : null;
  return [
    ...reliabilityHeader("today"),
    el("section", { class: "answer" },
      el("h2", {}, share === null ? "No subway trains have been measured yet today" : `${share}% of gaps between subway trains were close to schedule today`),
      worst ? el("p", {}, `Longest wait: ${wholeMinutes(worst.gap_seconds)} min at `, el("a", { href: `#/station/${worst.station_key}` }, worst.station_name), ` on Line ${worst.route_id}, where trains usually come every ${wholeMinutes(worst.scheduled_headway_seconds)} min.`) : null),
    el("ul", { class: "day-board" }, rows.map((r) => el("li", {},
      badge(r.line.id),
      el("span", { class: "day-name-line" }, shortLineName(r.line.name)),
      el("strong", { class: "day-share" }, r.pct === null ? "–" : `${r.pct}%`, el("span", { class: "sr-only" }, " of gaps close to schedule")),
      el("div", { class: "heat-strip", "aria-hidden": "true" }, hourCells(r.hours))))),
    el("div", { class: "heat-axis day-axis", "aria-hidden": "true" }, ["5 a.m.", "9 a.m.", "1 p.m.", "5 p.m.", "9 p.m.", "1 a.m."].map((t) => el("span", {}, t))),
    heatLegend(),
    el("h2", {}, "Each line today"),
    el("div", { class: "folds" }, rows.map((r) => disclosure(`today-${r.line.id}`,
      [badge(r.line.id, { link: false, small: true }), foldLabel(shortLineName(r.line.name))],
      r.line.timetable ? "Little live data" : r.gaps.length ? `Longest delay +${wholeMinutes(r.gaps[0].excess_seconds)} min` : "No long delays",
      r.line.timetable ? el("p", {}, "TTC publishes few live arrivals for this line, so a long gap here can mean missing data, not a missing train.") : null,
      el("h3", {}, "Longest delays"), gapList(r.gaps),
      el("h3", {}, "Hour by hour"), hourTable(r.hours)))),
    el("h2", {}, "Elevators and escalators"),
    el("p", {}, el("strong", {}, `${outages.active.length} out of service now. `), outages.median_resolved_minutes === null ? "" : `Half of the ${outages.resolved_last_7_days} fixed in the last 7 days were back within ${outageText(outages.median_resolved_minutes)}.`),
    el("div", { class: "folds" },
      disclosure("outages", foldLabel("Out of service now"), outages.active.length ? String(outages.active.length) : "None",
        outages.active.length ? [el("ul", { class: "outages" }, outages.active.map(outageItem)), el("p", { class: "muted small" }, "≥ means the outage had already started when collection began.")] : null),
      data.elevator_history && data.elevator_history.stations.length
        ? disclosure("outage-history", foldLabel(`Most time out, last ${data.elevator_history.days} days`), data.elevator_history.stations[0].station_name,
            el("ol", { class: "gaps" }, data.elevator_history.stations.map((s) =>
              el("li", {}, el("strong", { class: "mins" }, `${s.elevator_hours.toLocaleString("en-CA")} h`),
                el("span", {}, el("a", { href: `#/station/${s.station_key}` }, s.station_name),
                  s.escalator_hours ? el("span", { class: "detail muted small" }, `escalators ${s.escalator_hours.toLocaleString("en-CA")} h`) : null)))),
            el("p", { class: "muted small" }, "Elevator hours, then escalators, from TTC alerts. Overlapping alerts for one device count once; several devices add up."))
        : null,
      disclosure("today-method", foldLabel("How this is measured"), null,
        el("p", {}, `From ${numberFmt.format(coverage.headways)} gaps between trains since ${coverage.first_day}, when collection started.`),
        el("p", {}, "A gap is close to schedule when it is within 1.5 times the scheduled one. A long gap is over twice the schedule and at least 5 minutes more. Overlapping long gaps on a line count as one delay, ranked by minutes over the schedule. The ends of lines are left out."),
        data.analytics_built_at ? el("p", { class: "muted small" }, `Figures updated ${timeFmt.format(new Date(data.analytics_built_at))}`) : null)),
    el("p", { class: "download-link" }, el("a", { href: "#/data" }, "Download the data"), " as daily Parquet and CSV files."),
  ];
}

// Reliability report: every measured gap since collection began. Excess wait time (EWT)
// is the average extra wait, beyond what the schedule promises, for a rider who turns up
// at a random moment; see transit/web/report.py.
const DAY_TYPE_LABELS = { weekday: "Weekday", saturday: "Saturday", sunday: "Sunday", holiday: "Holiday" };
// The range a forecast arrival is likely to fall in (transit.forecast), when it is wider
// than the minute shown.
function likelyRange(a) {
  if (!a.range_minutes) return null;
  const [low, high] = a.range_minutes;
  return high > low ? ` · likely ${low} to ${high} min` : null;
}

const shortDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" });
const EARLY_DAYS = 14; // Below this many days, the page says results are preliminary.

function ewtText(seconds) {
  return seconds === null || seconds === undefined ? "–" : `${seconds} s`;
}

// A table with a column a line and a bar under each value, so lines compare across and
// groups compare down. Lines with nothing measured are left out (named once by the caller).
function ewtTable(rowKeys, labelOf, find, heading) {
  const measured = lines.filter((l) => rowKeys.some((k) => find(k, l.id)));
  const max = Math.max(1, ...rowKeys.flatMap((k) => measured.map((l) => find(k, l.id))).filter(Boolean).map((v) => v.ewt_seconds));
  const cell = (line, row) => (!row ? el("td", { class: "muted" }, "–")
    : el("td", { title: `${row.long_pct}% long gaps, ${numberFmt.format(row.gaps)} gaps measured` },
        ewtText(row.ewt_seconds),
        el("span", { class: "cell-bar", "aria-hidden": "true" }, el("i", { style: { width: `${Math.max(0, (100 * row.ewt_seconds) / max)}%` } }))));
  return el("div", { class: "table-scroll", tabindex: "0", role: "region", "aria-label": heading },
    el("table", { class: "matrix" },
      el("caption", { class: "sr-only" }, heading),
      el("thead", {}, el("tr", {}, el("td"), measured.map((l) => el("th", { scope: "col" }, badge(l.id, { link: false, small: true }))))),
      el("tbody", {}, rowKeys.map((k) => el("tr", {}, el("th", { scope: "row" }, labelOf(k)), measured.map((l) => cell(l.id, find(k, l.id))))))));
}

const routeTitle = (r) => [el("span", { class: `route-pill ${r.mode}` }, el("span", { class: "sr-only" }, "Route "), r.short_name || r.route_id), r.long_name || ""];
const rankRow = (value, name, detail) => el("li", {}, el("strong", { class: "mins" }, value), el("span", {}, el("span", { class: "with-badge" }, name), detail ? el("span", { class: "detail muted small" }, detail) : null));
const isoDay = (iso) => longDayFmt.format(new Date(`${iso}T12:00:00Z`));

function maxHours(rows, conditions) {
  return Math.max(0, ...rows.filter((w) => w.conditions === conditions).map((w) => w.hours));
}

// Bike Share ridership from the city's monthly open data: every trip, summarized.
function bikeTripsFold(b) {
  if (!b) return null;
  const recent = b.months.slice(-12);
  const max = Math.max(...recent.map((m) => m.trips));
  const copied = b.files.filter((f) => f.end_name_copied > f.trips * 0.1);
  return disclosure("report-bikes", foldLabel("Bike Share trips"), `${(b.trips / 1e6).toFixed(1)} million`,
    el("p", {}, `${numberFmt.format(b.trips)} trips from ${isoDay(b.first_trip)} to ${isoDay(b.last_trip)}, from the city's monthly ridership data.`),
    el("ol", { class: "bars" }, recent.map((m) => el("li", {}, el("span", { class: "bar-label" }, tripMonthFmt.format(new Date(`${m.month}T00:00:00Z`))), el("span", { class: "bar", style: { width: `${(100 * m.trips) / max}%` } }), el("span", { class: "bar-value" }, numberFmt.format(m.trips), el("span", { class: "detail muted small" }, `${m.member_pct}% members, ${m.ebike_pct}% e-bike`))))),
    el("h3", {}, "Busiest docks, last 12 months"),
    topList("docks", b.busiest_docks.map((d) => rankRow(numberFmt.format(d.trips), d.name))),
    el("h3", {}, `Most popular trips in ${b.routes_year}`),
    topList("bike-routes", b.popular_routes.map((r) => rankRow(numberFmt.format(r.trips), `${r.start_name} → ${r.end_name}`, r.typical_minutes ? `about ${r.typical_minutes} min` : null))),
    copied.length
      ? el("p", { class: "muted small" }, `Data note: in the ${copied.map((f) => f.year).join(" and ")} file${copied.length > 1 ? "s" : ""}, most trips list the start dock's name as the end dock's name although the dock numbers differ, so dock names here come from start records and the live feed.`)
      : null);
}

// Buses and streetcars: headways measured from live positions at stops along each route.
function surfaceSection(s) {
  if (!s || !s.headways) return null;
  const worst = s.routes_ranked[0];
  return [
    el("h2", {}, "Buses and streetcars"),
    el("p", {}, el("strong", {}, `Riders wait ${missText(s.ewt_seconds)} longer than scheduled on average. `),
      `${s.bunched_pct}% of vehicles arrive bunched with the one ahead and ${s.long_pct}% leave a long gap.`),
    s.days < EARLY_DAYS ? el("p", { class: "notice" }, `Early results: bus and streetcar gaps have been measured for ${plural(s.days, "day", "days")}.`) : null,
    el("div", { class: "folds" },
      disclosure("report-routes", foldLabel("Routes with the most extra wait"), worst ? `Route ${worst.short_name || worst.route_id}, ${missText(worst.ewt_seconds)}` : "Not ranked yet",
        s.routes_ranked.length
          ? topList("routes", s.routes_ranked.map((r) => rankRow(missText(r.ewt_seconds), routeTitle(r), `${r.bunched_pct}% bunched, ${r.long_pct}% long gaps, ${numberFmt.format(r.headways)} gaps measured`)))
          : el("p", { class: "muted" }, `Routes are ranked once they have ${s.route_min_headways} measured gaps.`)),
      s.trips ? tripsFold(s.trips) : null,
      s.delivery ? deliveryFold(s.delivery) : null,
      closuresFold(s.closures),
      disclosure("report-surface-method", foldLabel("How buses are measured"), null,
        el("p", {}, `${numberFmt.format(s.headways)} gaps on ${s.routes} routes over ${plural(s.days, "day", "days")}, on routes scheduled at least every 15 minutes. Bunched means under a quarter of the scheduled gap.`),
        el("p", {}, "Gaps are timed where vehicles pass stops about every 10 scheduled minutes along each route, from TTC's live positions (to within about 20 seconds), and exclude terminals, where buses queue by design."))),
  ];
}

// Scheduled trips one by one: those no vehicle reported running.
function tripsFold(t) {
  return disclosure("report-trips", foldLabel("Scheduled trips not seen"), `${t.unseen_pct}% of trips`,
    el("p", {}, `${t.days < 7 ? `Since ${isoDay(t.first_day)}` : "Over the last 7 days"}, ${numberFmt.format(t.unseen)} of ${numberFmt.format(t.scheduled)} scheduled bus and streetcar trips had no vehicle report running them. Another ${t.short_pct}% were reported for less than half their scheduled length.`),
    t.routes_ranked.length ? topList("trips", t.routes_ranked.map((r) => rankRow(`${r.unseen_pct}%`, routeTitle(r), `${numberFmt.format(r.unseen)} of ${numberFmt.format(r.scheduled)} scheduled trips not seen`))) : null,
    el("p", { class: "muted small" }, `A trip not seen was most likely not run, but a vehicle with its tracker off, or running under another trip ID, looks the same. Routes are ranked once they have ${t.route_min_trips} scheduled trips measured.`));
}

// Scheduled service that never appeared on the live feed, with the limits of that reading.
function deliveryFold(d) {
  return disclosure("report-delivery", foldLabel("Service missing from the live feed"), `${d.missing_pct}% missing`,
    el("p", {}, `Over the last ${plural(d.days, "day", "days")}, about ${d.missing_pct}% of scheduled service did not appear on the live feed, and ${plural(d.empty_hours, "hour", "hours")} on a route and direction had vehicles scheduled and none seen.`),
    d.routes_ranked.length ? [el("h3", {}, "Least of its schedule seen"), topList("delivery", d.routes_ranked.map((r) => rankRow(`${r.seen_pct}%`, routeTitle(r), `about ${plural(r.missing_per_day, "trip", "trips")} a day not seen${r.empty_hours ? `, ${plural(r.empty_hours, "empty hour", "empty hours")}` : ""}`)))] : null,
    d.worst_days.length ? [el("h3", {}, "Days well below a route's usual level"), topList("worst-days", d.worst_days.map((w) => rankRow(`${w.seen_pct}%`, routeTitle(w), `${shortDayFmt.format(new Date(`${w.service_date}T00:00:00Z`))}, usually ${w.usual_pct}%`)))] : null,
    el("p", { class: "muted small" }, "This is not proof of cancellation: a vehicle with its tracker off or on a detour looks the same. A route that ran in full usually reads 95 to 100%. A route with no vehicle seen all day is not counted."));
}

// Weekdays with a high-impact road restriction along the route against weekdays without,
// on the same routes.
function closuresFold(c) {
  if (!c) return null;
  const label = foldLabel("Road closures and construction");
  if (!c.with || !c.without) {
    return disclosure("report-closures", label, "Not enough data", el("p", { class: "muted" }, `A route is compared once it has ${c.min_days} weekdays with a high-impact restriction along it and ${c.min_days} without.`));
  }
  const row = (text, side) => rankRow(ewtText(side.ewt_seconds), text, `${side.bunched_pct}% bunched, ${side.long_pct}% long gaps, ${plural(side.route_days, "route-day", "route-days")}`);
  return disclosure("report-closures", label, `${ewtText(c.with.ewt_seconds)} with, ${ewtText(c.without.ewt_seconds)} without`,
    el("p", {}, `Extra wait on ${plural(c.with.route_directions, "route direction", "route directions")} that had weekdays both with and without a high-impact City of Toronto road restriction along them.`),
    el("ul", { class: "gaps" }, row("With a restriction", c.with), row("Without", c.without)),
    el("p", { class: "muted small" }, "A comparison, not proof of cause: restrictions are more common on busy streets, and other things change from day to day."));
}

const cardMonthFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", month: "long", year: "numeric" });
const monthName = (month) => cardMonthFmt.format(new Date(`${month}-01T00:00:00Z`));
const secondsText = (s) => (s === null || s === undefined ? "not measured" : s <= 0 ? "no extra wait" : ewtText(s));

function cardRow(letter, title, detail) {
  return el("li", {}, gradeMark(letter), el("span", {}, title, el("span", { class: "detail muted small" }, detail)));
}

const gradeMark = (letter) => el("strong", { class: `grade grade-${(letter || "none").toLowerCase()}`, "aria-label": letter ? `Grade ${letter}` : "Not graded", role: "img" }, letter || "–");

function cardRoute(r) {
  return cardRow(r.grade, el("span", { class: "with-badge" }, routeTitle(r)), `${secondsText(r.ewt_seconds)} · ${r.bunched_pct}% bunched, ${r.long_pct}% long gaps`);
}

// A month's measurements, graded on this project's own scale.
async function renderReportCard(month) {
  const { months } = await api("/api/report-card");
  if (!months.length) {
    return [...reliabilityHeader("card"), el("p", {}, "The first report card appears when the first measured month has ended.")];
  }
  const chosen = months.includes(month) ? month : months[0];
  const data = await api(`/api/report-card/${chosen}`);
  const c = data.coverage;
  const s = data.surface;
  const o = data.official;
  const scale = data.grades.map((g) => `${g.grade} up to ${g.up_to_seconds} s`).join(", ");
  const graded = data.lines.filter((l) => l.grade);
  const tile = (letter, name, detail, was) => el("li", {}, gradeMark(letter), el("div", {}, el("p", { class: "with-badge" }, name), el("p", { class: "muted small" }, detail), was ? el("p", { class: "muted small" }, was) : null));
  return [
    ...reliabilityHeader("card"),
    el("section", { class: "answer" },
      el("h2", {}, monthName(chosen)),
      graded.length ? el("p", {}, `${graded.map((l) => `Line ${l.route_id}: ${l.grade}`).join(". ")}.${s && s.grade ? ` Buses and streetcars: ${s.grade}.` : ""}`) : null),
    months.length > 1
      ? el("nav", { class: "chip-row", "aria-label": "Months" }, months.map((m) => el("a", { class: "chip small", href: `#/reliability/card/${m}`, "aria-current": m === chosen ? "page" : null }, monthName(m))))
      : null,
    c.days < c.days_in_month || c.not_collected_hours > 0
      ? el("p", { class: "muted small" }, `Measured on ${c.days} of ${c.days_in_month} days${c.not_collected_hours > 0 ? `, with ${c.not_collected_hours} hours not collected` : ""}.`)
      : null,
    el("ul", { class: "grade-tiles" },
      data.lines.map((l) => tile(l.grade, [badge(l.route_id, { small: true }), `Line ${l.route_id}`],
        l.grade ? `${secondsText(l.ewt_seconds)}${l.ewt_seconds > 0 ? " extra wait" : ""}, ${l.regular_pct}% of gaps close to schedule` : `Needs ${data.min_days} measured days to be graded`,
        l.previous_grade ? `Month before: ${l.previous_grade}` : null)),
      s ? tile(s.grade, "Buses and streetcars", `${secondsText(s.ewt_seconds)} extra wait over ${s.routes} routes, ${s.bunched_pct}% bunched`) : null),
    el("div", { class: "folds" },
      s && s.worst.length ? disclosure("card-worst", foldLabel("Routes with the most extra wait"), `Route ${s.worst[0].short_name || s.worst[0].route_id}`, el("ol", { class: "gaps" }, s.worst.map(cardRoute))) : null,
      s && s.best.length ? disclosure("card-best", foldLabel("Routes with the least extra wait"), `Route ${s.best[0].short_name || s.best[0].route_id}`, el("ol", { class: "gaps" }, s.best.map(cardRoute))) : null,
      data.service_seen
        ? disclosure("card-seen", foldLabel("Scheduled service seen"), `${data.service_seen.seen_pct}%`,
            el("p", {}, `${data.service_seen.seen_pct}% of scheduled bus and streetcar service was seen on the live feed, with ${plural(data.service_seen.empty_hours, "hour", "hours")} on a route and direction with vehicles scheduled and none seen. A vehicle with its tracker off looks the same as one that did not run.`))
        : null,
      data.elevators.outages
        ? disclosure("card-elevators", foldLabel("Elevator and escalator alerts"), numberFmt.format(data.elevators.outages),
            el("p", {}, `TTC posted ${plural(data.elevators.outages, "elevator or escalator alert", "elevator and escalator alerts")} this month, and half cleared within ${durationText(data.elevators.median_minutes * 60)}. One device can have several alerts.`))
        : null,
      disclosure("card-official", foldLabel("TTC's own delay log"), o.published ? "Compared" : "Not published yet",
        o.published
          ? o.lines.length
            ? el("ol", { class: "gaps" }, o.lines.map((l) => rankRow(numberFmt.format(l.incidents), `Line ${l.route_id}: incidents TTC logged with a gap between trains`, l.seen_pct === null ? "None could be checked" : `This project saw the gap behind ${l.seen_pct}% of those it could check`)))
            : el("p", { class: "muted" }, "TTC's log has no incidents this project could compare for this month.")
          : el("p", { class: "muted" }, `TTC publishes its log some time after a month ends${o.through ? `; it currently runs to ${shortDayFmt.format(new Date(`${o.through}T00:00:00Z`))}` : ""}. The comparison appears here once it covers this month.`)),
      disclosure("card-method", foldLabel("How grades work"), null,
        el("p", {}, `Graded by extra wait: how much longer than the schedule promises a rider who turns up at a random moment waits on average. ${scale}, F beyond that.`),
        el("p", {}, "The same scale applies to every mode, and less frequent routes find it harder to score well. These grades and the scale are this project's own, from predicted arrivals and live positions. They are not TTC statistics."))),
  ];
}

async function renderReport() {
  const data = await api("/api/report");
  if (!data.available || !data.lines.length) {
    return [...reliabilityHeader("report"), el("p", { class: "empty" }, "The report appears after the first scheduled build with measured gaps.")];
  }
  const c = data.coverage;
  const pick = (rows, key) => (k, line) => rows.find((r) => r[key] === k && r.route_id === line);
  const periods = data.period_labels.filter((p) => data.periods.some((r) => r.period === p.key));
  const missing = data.period_labels.filter((p) => !periods.includes(p));
  const rainHours = maxHours(data.weather, "rain");
  const dates = [...new Set(data.daily.map((d) => d.service_date))].sort().reverse();
  const weekday = data.lines.filter((l) => l.days === "weekday").sort((a, b) => b.ewt_seconds - a.ewt_seconds);
  const [most, least] = [weekday[0], weekday[weekday.length - 1]];
  const unmeasured = lines.filter((l) => !data.lines.some((r) => r.route_id === l.id));
  const busiest = data.periods.length ? [...data.periods].sort((a, b) => b.ewt_seconds - a.ewt_seconds)[0] : null;
  const platform = data.stations[0];
  const dayLabel = (d) => {
    const day = data.daily.find((r) => r.service_date === d);
    return [shortDayFmt.format(new Date(`${d}T00:00:00Z`)), day.day_type === "weekday" ? null : el("span", { class: "detail muted small" }, DAY_TYPE_LABELS[day.day_type] || day.day_type)];
  };
  const byDay = (list) => ewtTable(list, dayLabel, pick(data.daily, "service_date"), "Extra wait by day and line");
  return [
    ...reliabilityHeader("report"),
    most
      ? el("section", { class: "answer" },
          el("h2", {}, `On weekdays, Line ${most.route_id} riders wait ${most.ewt_seconds} s longer than scheduled`),
          el("p", {}, least !== most ? `Line ${least.route_id} is the closest to schedule, at ${ewtText(least.ewt_seconds)}. ` : "", `Averages over ${c.days} days since ${isoDay(c.first_day)}.`))
      : null,
    c.days < EARLY_DAYS
      ? el("p", { class: "notice" }, `Early results: with ${c.days} days of data, one bad day moves these numbers. They firm up over the coming weeks.`)
      : null,
    el("h2", {}, "Extra wait by line"),
    ewtTable(["weekday", "weekend"], (k) => (k === "weekday" ? "Weekdays" : "Weekends, holidays"), pick(data.lines, "days"), "Extra wait by line"),
    unmeasured.length ? el("p", { class: "muted small" }, `${lineWords(unmeasured)}: not measured, as TTC publishes too little live data.`) : null,
    el("div", { class: "folds" },
      disclosure("report-periods", foldLabel("Time of day, weekdays"), busiest ? `Worst: Line ${busiest.route_id}, ${data.period_labels.find((p) => p.key === busiest.period).label.toLowerCase()}` : null,
        ewtTable(periods.map((p) => p.key), (k) => {
          const p = data.period_labels.find((x) => x.key === k);
          return [p.label, el("span", { class: "detail muted small" }, p.hours)];
        }, pick(data.periods, "period"), "Extra wait by time of day and line"),
        missing.length ? el("p", { class: "muted small" }, `Not measured on a weekday yet: ${missing.map((p) => p.label.toLowerCase()).join(", ")}.`) : null),
      platform
        ? disclosure("report-platforms", foldLabel("Platforms with the most extra wait"), platform.station_name,
            topList("platforms", data.stations.map((s) => rankRow(missText(s.ewt_seconds),
              [badge(s.route_id, { small: true }), el("span", {}, el("a", { href: `#/station/${s.station_key}` }, s.station_name), ` ${s.platform.replace(/^\w+/, (w) => w.toLowerCase())}`)],
              `${s.long_pct}% long gaps, ${numberFmt.format(s.gaps)} gaps measured`))),
            el("p", { class: "muted small" }, `Platforms with at least ${data.station_min_gaps} measured gaps. The ends of lines are left out because trains wait there by design.`))
        : null,
      disclosure("report-days", foldLabel("Day by day"), plural(dates.length, "day", "days"),
        byDay(dates.slice(0, 14)),
        dates.length > 14 ? el("details", { class: "more-items", "data-key": "report-days-more" }, el("summary", {}, `Show ${dates.length - 14} earlier days`), byDay(dates.slice(14))) : null),
      data.weather.length
        ? disclosure("report-rain", foldLabel("Rain and dry hours"), `${rainHours} rainy hours`,
            ewtTable(["dry", "rain"], (k) => [k === "dry" ? "Dry" : "Rain", el("span", { class: "detail muted small" }, `${numberFmt.format(maxHours(data.weather, k))} hours`)], pick(data.weather, "conditions"), "Extra wait in dry and rainy hours by line"),
            el("p", { class: "muted small" }, "Each hour is matched to Environment Canada's observation at Toronto City, downtown.", rainHours < 24 ? " Too few rainy hours so far to say whether rain changes anything." : ""))
        : null,
      bikeTripsFold(data.bike_trips),
      disclosure("report-method", foldLabel("How this is measured"), null,
        el("p", {}, "Extra wait is how much longer than the schedule promises a rider who arrives at a random moment waits on average. Uneven gaps raise it even when trains run as often as scheduled. Below zero means waits were shorter than scheduled."),
        el("p", {}, "Gaps are measured between inferred train arrivals at each platform and compared with that platform's scheduled gap for the hour. Gaps spanning a collector outage, at the ends of lines, or caused by work trains outside service hours are excluded.", c.outage_hours ? ` ${c.outage_hours} hours when the collector was down are left out, not estimated.` : ""),
        el("p", {}, el("a", { href: "https://github.com/MavenTheKeen/torontrack/blob/main/docs/reliability.md" }, "Full definitions")))),
    surfaceSection(data.surface),
  ];
}

// Day replay (#/reliability/replay, or #/replay): a time-distance chart of every train on a line for three hours of
// a day, from /api/replay. Each line is a train; the steeper, the faster. Rows are stations
// in the line's order; a red bar on a row is a gap between trains far longer than usual.
const replayState = { line: "1", day: null, direction: 0, start: 16 };
const REPLAY_PLAY_MS = 30000;
// A gap is marked when it is over twice the station's median gap in the window, and over 8
// minutes, so a quiet late evening is not all red.
const REPLAY_GAP_MIN = 480;

function replayGaps(data) {
  const byStation = new Map();
  for (const t of data.trains) for (const [i, at] of t.arrivals) byStation.set(i, [...(byStation.get(i) || []), at]);
  const gaps = [];
  for (const [i, times] of byStation) {
    times.sort((a, b) => a - b);
    const spans = times.slice(1).map((t, k) => [times[k], t]);
    if (spans.length < 3) continue;
    const sorted = spans.map(([a, b]) => b - a).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    for (const [a, b] of spans) if (b - a > Math.max(2 * median, REPLAY_GAP_MIN)) gaps.push({ station: i, from: a, to: b });
  }
  return gaps.sort((a, b) => (b.to - b.from) - (a.to - a.from));
}

function replayChart(data, gaps, colour) {
  // Drawn at its size on screen, so labels stay readable; a phone scrolls it sideways.
  const W = Math.max(720, Math.min(1070, main.clientWidth - 48)), L = 158, R = 24, top = 28, rowH = 18;
  const n = data.stations.length;
  const H = top + rowH * (n - 1) + 24;
  const t0 = Date.parse(data.start) / 1000, t1 = Date.parse(data.end) / 1000;
  const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const y = (i) => top + i * rowH;
  const ticks = [];
  for (let t = Math.ceil(t0 / 1800) * 1800; t <= t1; t += 1800) ticks.push(t);
  const paths = [];
  for (const train of data.trains) {
    let run = [];
    const flush = () => { if (run.length > 1) paths.push(svgNode("polyline", { class: "replay-train", stroke: colour, points: run.map(([i, t]) => `${x(t).toFixed(1)},${y(i)}`).join(" ") }, svgNode("title", {}, `Train ${train.id}`))); run = []; };
    for (const point of train.arrivals) {
      const last = run[run.length - 1];
      if (last && (Math.abs(point[0] - last[0]) > 3 || point[1] - last[1] > 900)) flush();
      run.push(point);
    }
    flush();
  }
  const cursor = svgNode("line", { class: "replay-cursor", x1: L, x2: L, y1: top - 10, y2: H - 18 });
  const svg = svgNode("svg", { viewBox: `0 0 ${W} ${H}`, class: "replay-svg", role: "img", "aria-label": `Time-distance chart of ${data.trains.length} trains` },
    ticks.flatMap((t) => [svgNode("line", { class: "replay-grid", x1: x(t), x2: x(t), y1: top - 6, y2: H - 18 }),
      svgNode("text", { class: "replay-label", x: x(t), y: 12, "text-anchor": "middle" }, timeFmt.format(new Date(t * 1000)))]),
    data.stations.map((s, i) => svgNode("text", { class: "replay-label", x: L - 8, y: y(i) + 4, "text-anchor": "end" }, s.name.replace("Metropolitan Centre", "Metro Ctr"))),
    gaps.map((g) => svgNode("line", { class: "replay-gap", x1: x(g.from), x2: x(g.to), y1: y(g.station), y2: y(g.station) },
      svgNode("title", {}, `${durationText(g.to - g.from)} gap at ${data.stations[g.station].name}, ${timeFmt.format(new Date(g.from * 1000))}`))),
    paths,
    cursor);
  return { svg, cursor, x, t0, t1 };
}

function replayPlay(chart, button, readout, data) {
  const begun = performance.now();
  button.disabled = true;
  const frame = (now) => {
    if (!chart.svg.isConnected) return;
    const share = Math.min(1, (now - begun) / REPLAY_PLAY_MS);
    const t = chart.t0 + share * (chart.t1 - chart.t0);
    chart.cursor.setAttribute("x1", chart.x(t));
    chart.cursor.setAttribute("x2", chart.x(t));
    const moving = data.trains.filter((tr) => tr.arrivals.length && tr.arrivals[0][1] <= t && t <= tr.arrivals[tr.arrivals.length - 1][1]).length;
    readout.textContent = `${timeFmt.format(new Date(t * 1000))} · ${plural(moving, "train", "trains")} on the line`;
    if (share < 1) requestAnimationFrame(frame);
    else button.disabled = false;
  };
  requestAnimationFrame(frame);
}

async function renderReplay(lineParam) {
  if (lineParam && lineParam !== replayState.line && lines.some((l) => l.id === lineParam && !l.timetable)) {
    Object.assign(replayState, { line: lineParam, direction: 0 });
  }
  const { line, direction, start } = replayState;
  // Without a day the server picks yesterday, a full day, by its own clock.
  const data = await api(`/api/replay?line=${line}&direction=${direction}&start=${start}${replayState.day ? `&day=${replayState.day}` : ""}`);
  replayState.day = data.day;
  const meta = lines.find((l) => l.id === line) || { directions: [] };
  const gaps = replayGaps(data);
  const chart = replayChart(data, gaps, meta.color || "#777");
  const readout = el("p", { class: "muted small", "aria-live": "polite" }, "Press play to run the three hours in 30 seconds.");
  const play = el("button", { type: "button", class: "button small" }, "Play");
  play.addEventListener("click", () => replayPlay(chart, play, readout, data));
  const worst = gaps[0];
  const field = (label, control) => el("label", { class: "replay-field" }, el("span", { class: "small muted" }, label), control);
  const select = (key, options) => {
    const node = el("select", { "data-replay": key }, options.map(([value, text]) => el("option", { value: String(value), selected: String(value) === String(replayState[key]) ? "" : null }, text)));
    return node;
  };
  const form = el("div", { class: "replay-controls" },
    field("Line", select("line", lines.filter((l) => !l.timetable).map((l) => [l.id, `Line ${l.id}`]))),
    field("Day", el("input", { type: "date", "data-replay": "day", value: data.day, min: data.first_day, max: data.last_day })),
    field("Direction", select("direction", meta.directions.map((d) => [d.direction_id, `Towards ${d.towards}`]))),
    field("From", select("start", Array.from({ length: 22 }, (_, k) => [k + 4, hourLabel(k + 4)]))));
  form.addEventListener("change", (event) => {
    const key = event.target.dataset.replay;
    if (!key) return;
    replayState[key] = key === "day" || key === "line" ? event.target.value : Number(event.target.value);
    if (key === "line") {
      replayState.direction = 0;
      history.replaceState(null, "", `#/reliability/replay/${encodeURIComponent(replayState.line)}`);
    }
    route({ refresh: true });
  });
  return [
    ...reliabilityHeader("replay"),
    el("section", { class: "answer" },
      el("h2", {}, !data.trains.length ? "No trains were measured in these hours"
        : worst ? `Longest gap: ${durationText(worst.to - worst.from)} at ${data.stations[worst.station].name}` : "No unusual gaps in these hours"),
      data.trains.length ? el("p", {}, `${plural(data.trains.length, "train", "trains")} on Line ${line}, ${isoDay(data.day)}${worst ? `. The gap began at ${timeFmt.format(new Date(worst.from * 1000))}` : "."}`) : null),
    form,
    el("p", { class: "agenda-actions" }, play, readout),
    el("div", { class: "replay-chart", tabindex: "0", role: "region", "aria-label": "Replay chart; scroll sideways on a small screen" }, chart.svg),
    el("ul", { class: "replay-key small muted" }, el("li", { class: "train-key" }, "A train: the steeper, the faster"), el("li", { class: "gap-key" }, "A gap over twice the usual at that station")),
    el("p", { class: "muted small" }, "Arrivals are inferred from TTC's predictions. The last 90 days are kept."),
  ];
}
