"use strict";
// The Status page: every line's state first, where each is held up, then everything else.
// One of the site's scripts, loaded in order by index.html; they share one scope.

// TTC's own words for a reported problem, as the end of "Line 2 …".
const TROUBLE_TEXT = {
  no_service: "has no service on part of the line", reduced_service: "has reduced service",
  delays: "is delayed", modified_service: "has modified service",
};
const NUMBER_WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const shortLineName = (name) => name.replace(/ Line$/, "");
const joinWords = (words) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`);
const lineWords = (rows) => `${rows.length > 1 ? "Lines" : "Line"} ${joinWords(rows.map((r) => r.id))}`;
const wholeMinutes = (seconds) => Math.max(1, Math.round(seconds / 60));

// One entry per line: `confirmed` is what the TTC reports, `possible` what only this site
// has measured. The two are never counted together.
function lineStates(lineList, unusual) {
  const gaps = (unusual && unusual.subway) || [];
  const states = lineList.map((line) => {
    const { status } = line;
    const base = { id: line.id, name: shortLineName(status.name), line, spans: [] };
    const at = (key) => (line.stations || []).indexOf(key);
    const span = (keys, kind) => {
      const found = keys.map(at).filter((i) => i >= 0);
      return found.length ? [{ from: Math.min(...found), to: Math.max(...found), kind }] : [];
    };
    if (!["normal", "unknown"].includes(status.status)) {
      return { ...base, kind: "confirmed", rank: 0, label: status.label, text: status.summary, source: "TTC alert",
        spans: (line.disruptions || []).map((d) => ({ from: d.from, to: d.to, kind: "confirmed" })) };
    }
    const incidents = status.detected ? status.detected.incidents : [];
    const gap = gaps.find((g) => g.line === line.id);
    if (incidents.length || gap) {
      const text = incidents.length
        ? `${incidents[0].message}. Trains usually come every ${wholeMinutes(incidents[0].scheduled_headway_seconds)} min.`
        : `${wholeMinutes(gap.seconds)} min gap between ${gap.behind} and ${gap.ahead}, towards ${gap.towards}. Usually ${wholeMinutes(gap.usual_seconds)} min at this hour.`;
      return { ...base, kind: "possible", rank: 1, label: "Possible delay", text, source: "Our measurement. TTC has not confirmed it.",
        spans: [...incidents.flatMap((i) => span(i.station_keys || [i.station_key], "possible")),
          ...gaps.filter((g) => g.line === line.id).flatMap((g) => span(g.station_keys || [], "possible"))] };
    }
    if (status.status === "unknown") return { ...base, kind: "unknown", rank: 2, label: "No status", text: null, source: null };
    return { ...base, kind: "normal", rank: 3, label: "Normal", text: null, source: null };
  });
  return states.map((s, i) => [s, i]).sort(([a, i], [b, j]) => a.rank - b.rank || i - j).map(([s]) => s);
}

// The page's first sentence, and the one under it.
function statusSentence(states) {
  const of = (kind) => states.filter((s) => s.kind === kind);
  const [confirmed, possible, unknown] = [of("confirmed"), of("possible"), of("unknown")];
  const some = (rows, one, many) => `${lineWords(rows)} ${rows.length > 1 ? many : one}`;
  const rest = [];
  let head;
  if (confirmed.length === 1) head = `Line ${confirmed[0].id} ${TROUBLE_TEXT[confirmed[0].line.status.status] || "has a problem"}`;
  else if (confirmed.length) head = `${lineWords(confirmed)} have problems`;
  if (possible.length) {
    if (head) rest.push(`${some(possible, "may also be delayed", "may also be delayed")}.`);
    else {
      head = some(possible, "may be delayed", "may be delayed");
      rest.push("No TTC alerts.");
    }
  }
  if (unknown.length === states.length) head = "Subway status is not available";
  else if (!head) head = unknown.length ? "No subway problems reported" : `All ${NUMBER_WORDS[states.length] || states.length} lines are running normally`;
  if (unknown.length && unknown.length < states.length) rest.push(`${some(unknown, "has", "have")} no current status from the TTC.`);
  const calm = states.length - confirmed.length - possible.length - unknown.length;
  if (confirmed.length && calm) rest.push(`The other ${calm > 1 ? `${NUMBER_WORDS[calm] || calm} are` : "one is"} normal.`);
  return { head, rest: rest.join(" "), kind: confirmed.length ? "confirmed" : possible.length ? "possible" : unknown.length ? "unknown" : "normal" };
}

const STATE_PILL = { confirmed: "delays", possible: "detected", unknown: "unknown", normal: "normal" };

function statusBoard(states) {
  return el("ul", { class: "board" }, states.map((s) =>
    el("li", { class: `board-line ${s.kind}` },
      badge(s.id, { link: false }),
      el("a", { class: "name", href: `#/line/${s.id}` }, s.name),
      statusPill(STATE_PILL[s.kind], s.label),
      s.text ? el("p", { class: "board-text" }, s.text) : null,
      s.source ? el("p", { class: "board-source" }, s.source) : null)));
}

// The network as a diagram. Each line is a path through anchor stations placed by hand and
// bare corners; the stations between two anchors are spread evenly along the path, so a new
// station on an existing line needs no change here.
const DIAGRAM = {
  1: [["finch", 210, 24], ["sheppard-yonge", 210, 66], ["eglinton", 210, 124], ["bloor-yonge", 210, 172], [210, 198], ["union", 190, 218], [170, 198], ["st-george", 170, 172], [136, 138], ["cedarvale", 136, 124], [104, 92], ["finch-west", 104, 66], ["vaughan-metropolitan-centre", 62, 24]],
  2: [["kipling", 24, 172], ["st-george", 170, 172], ["bloor-yonge", 210, 172], [286, 172], ["kennedy", 334, 124]],
  4: [["sheppard-yonge", 210, 66], ["don-mills", 296, 66]],
  5: [["mount-dennis", 60, 124], ["cedarvale", 136, 124], ["eglinton", 210, 124], ["kennedy", 334, 124]],
  6: [["humber-college", 18, 66], ["finch-west", 104, 66]],
};
const DIAGRAM_ENDS = [["1", 210, 24], ["1", 62, 24], ["2", 24, 172], ["4", 296, 66], ["5", 60, 124], ["6", 18, 66]];
const DIAGRAM_CHANGES = [[210, 66], [210, 124], [210, 172], [170, 172], [136, 124], [104, 66], [334, 124]];
const DIAGRAM_LABELS = [
  ["Vaughan", 78, 22], ["Finch", 226, 28], ["Humber College", 8, 88], ["Finch West", 114, 70], ["Sheppard-Yonge", 218, 52],
  ["Don Mills", 296, 88, "middle"], ["Mount Dennis", 28, 146], ["Cedarvale", 144, 116], ["Eglinton", 218, 116],
  ["Kennedy", 350, 112, "end"], ["Kipling", 8, 196], ["St George", 162, 192, "end"], ["Bloor-Yonge", 218, 192], ["Union", 204, 230],
];

// The points of a line's path with each station's place among them, in the line's order.
function diagramPath(id, stations) {
  const shape = DIAGRAM[id];
  if (!shape || !stations.length) return null;
  const points = shape.map((p) => (p.length === 3 ? { key: p[0], x: p[1], y: p[2] } : { x: p[0], y: p[1] }));
  let along = 0;
  points.forEach((p, i) => { if (i) along += Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y); p.at = along; });
  const index = (key) => stations.indexOf(key);
  const anchors = points.filter((p) => p.key && index(p.key) >= 0);
  if (anchors.length < 2) return null;
  if (index(anchors[0].key) > index(anchors[1].key)) anchors.reverse();
  const measures = stations.map((_, i) => {
    let k = anchors.findIndex((a) => index(a.key) >= i);
    k = k < 0 ? anchors.length - 1 : Math.max(1, k);
    const [a, b] = [anchors[k - 1], anchors[k]];
    const share = (i - index(a.key)) / (index(b.key) - index(a.key));
    return a.at + Math.max(0, Math.min(1, share)) * (b.at - a.at);
  });
  return { points, measures };
}

function pointAlong(points, at) {
  const k = Math.max(1, points.findIndex((p) => p.at >= at - 0.01));
  const [a, b] = [points[k - 1], points[k]];
  const share = b.at === a.at ? 0 : (at - a.at) / (b.at - a.at);
  return [a.x + share * (b.x - a.x), a.y + share * (b.y - a.y)];
}

// The stretch between two measures, at least long enough to see.
function stretch({ points, measures }, span) {
  let [from, to] = [measures[span.from], measures[span.to]].sort((a, b) => a - b);
  const end = points[points.length - 1].at;
  if (to - from < 14) [from, to] = [Math.max(0, (from + to) / 2 - 7), Math.min(end, (from + to) / 2 + 7)];
  const inner = points.filter((p) => p.at > from && p.at < to).map((p) => [p.x, p.y]);
  const path = [pointAlong(points, from), ...inner, pointAlong(points, to)];
  return { d: `M${path.map((p) => p.map((v) => v.toFixed(1)).join(" ")).join("L")}`, middle: pointAlong(points, (from + to) / 2) };
}

function networkDiagram(states) {
  const drawn = states.map((s) => ({ ...s, path: diagramPath(s.id, s.line.stations || []) })).filter((s) => s.path).sort((a, b) => b.id - a.id);
  if (!drawn.length) return null;
  const kinds = new Set();
  const marks = drawn.flatMap((s) => s.spans.map((span) => ({ ...stretch(s.path, span), kind: span.kind }))).sort((a, b) => (a.kind === "confirmed") - (b.kind === "confirmed"));
  marks.forEach((m) => kinds.add(m.kind));
  const troubled = states.filter((s) => s.spans.length);
  const where = (s) => {
    const names = s.spans.map((span) => [span.from, span.to].map((i) => stationName(s.line.stations[i])));
    return `Line ${s.id}, ${s.label.toLowerCase()}: ${names.map(([a, b]) => (a === b ? a : `${a} to ${b}`)).join("; ")}`;
  };
  const summary = troubled.length ? troubled.map(where).join(". ") : "No trouble on any line";
  const svg = svgNode("svg", { class: "network", viewBox: "0 0 360 238", role: "img", "aria-label": `Subway diagram. ${summary}.` },
    drawn.map((s) => svgNode("path", { class: s.kind === "unknown" ? "net-line unknown" : "net-line", stroke: lineColour(s.id), d: `M${s.path.points.map((p) => `${p.x} ${p.y}`).join("L")}` })),
    marks.map((m) => svgNode("g", { class: `net-trouble ${m.kind}` }, svgNode("path", { class: "net-case", d: m.d }), svgNode("path", { class: "net-mark", d: m.d }))),
    DIAGRAM_CHANGES.map(([x, y]) => svgNode("circle", { class: "net-change", cx: x, cy: y, r: 4.6 })),
    DIAGRAM_ENDS.map(([id, x, y]) => svgNode("g", {},
      svgNode("circle", { cx: x, cy: y, r: 9, fill: lineColour(id) }),
      svgNode("text", { class: "net-number", x, y: y + 4.4, "text-anchor": "middle", fill: (lines.find((l) => l.id === id) || {}).text_color || "#fff" }, id))),
    DIAGRAM_LABELS.map(([name, x, y, anchor]) => svgNode("text", { class: "net-name", x, y, "text-anchor": anchor || "start" }, name)),
    marks.map((m) => svgNode("g", { class: `net-flag ${m.kind}` },
      svgNode("circle", { cx: m.middle[0], cy: m.middle[1], r: 8.5 }),
      svgNode("text", { x: m.middle[0], y: m.middle[1] + 4.4, "text-anchor": "middle" }, m.kind === "confirmed" ? "!" : "?"))));
  return el("section", { class: "network-panel", "aria-labelledby": "network-title" },
    el("h2", { id: "network-title", class: "with-link" }, troubled.length ? "Where it is held up" : "Subway map", el("a", { class: "small", href: "#/map" }, "Live map")),
    svg,
    el("p", { class: "network-key" }, marks.length
      ? [["confirmed", "TTC alert"], ["possible", "Possible delay, measured here"]].filter(([k]) => kinds.has(k)).map(([k, text]) => el("span", { class: k }, text))
      : troubledText(states)));
}

const troubledText = (states) => (states.some((s) => s.kind === "confirmed") ? "The alert does not say which stations." : "Nothing is held up right now. A delay is marked here on the stretch it affects.");
const stationName = (key) => stationNames.get(key) || key;
let stationNames = new Map();

// Buses and streetcars well under their usual speed: a bar each, the slowest first.
function slowRoutes(unusual) {
  const routes = (unusual && unusual.routes) || [];
  if (!routes.length) return null;
  return el("section", { class: "slow-routes" },
    el("h2", { class: "with-link" }, "Slow routes right now", el("a", { class: "small", href: "#/forecast" }, "How we know")),
    el("ul", { class: "speed-bars" }, routes.map((r) => {
      const pct = Math.round(100 * r.ratio);
      return el("li", {},
        el("span", { class: `route-pill ${/^[35]\d\d$/.test(r.short_name) ? "streetcar" : "bus"}` }, el("span", { class: "sr-only" }, "Route "), r.short_name),
        el("span", { class: "speed-track", "aria-hidden": "true" }, el("span", { class: "speed-fill", style: { width: `${pct}%` } })),
        el("strong", {}, `${pct}%`));
    })),
    el("p", { class: "muted small" }, "Bus and streetcar speed now, as a share of the usual for this hour."));
}

// The weather as one line that opens into the full card.
function weatherRow(today, air) {
  const card = outsideCard(today, air);
  if (!card) return null;
  const tip = today && (today.warnings[0] ? today.warnings[0].title : today.tips[0] ? today.tips[0].text.split(": ")[0] : null);
  const quality = air && air.stations.length ? `Air quality ${Math.round(air.stations[0].aqhi)}` : null;
  return disclosure("home-weather", [
    today ? wxIcon(conditionIcon(today.condition), "wx wx-row") : null,
    el("span", { class: "row-label" }, today && today.temperature != null ? `${Math.round(today.temperature)}°, ${(today.condition || "Toronto").toLowerCase()}` : quality),
  ], tip || (today ? quality : null), card);
}

// A row that opens. With nothing inside it is a plain row that says so.
function disclosure(key, label, value, ...content) {
  const head = [el("span", { class: "row-head" }, label), value ? el("span", { class: "row-value" }, value) : null];
  if (!content.flat(Infinity).filter(Boolean).length) return el("div", { class: "home-row empty-row" }, head);
  return el("details", { class: "home-row", "data-key": key }, el("summary", {}, head), el("div", { class: "row-body" }, content));
}

function closuresRow(upcoming) {
  const calendar = el("p", { class: "small" }, el("a", { href: `webcal://${location.host}/calendar/closures.ics` }, "Add closures to your calendar"));
  return disclosure("home-closures", el("span", { class: "row-label" }, "Planned closures"), upcoming.length ? String(upcoming.length) : "None announced",
    upcoming.map(alertCard), calendar);
}

function elevatorsRow(accessibility) {
  return disclosure("home-accessibility", el("span", { class: "row-label" }, "Elevators and escalators"), accessibility.length ? `${accessibility.length} out of service` : "All working",
    accessibility.length ? el("ul", { class: "plain" }, accessibility.map((a) => el("li", {}, a.header))) : null);
}

// TTC alerts not already shown word for word on the board.
function otherAlerts(active, lineList) {
  const shown = new Set(lineList.map((l) => l.status.summary).filter(Boolean));
  const rest = active.filter((a) => !shown.has(a.header));
  return rest.length ? el("section", {}, el("h2", {}, "More TTC alerts"), rest.map(alertCard)) : null;
}

// What the site has measured itself, for a visitor who came to see the work.
function proofBand(totals, figures) {
  if (!totals) return null;
  const since = totals.collecting_since ? new Intl.DateTimeFormat("en-CA", { month: "long", day: "numeric", timeZone: "America/Toronto" }).format(new Date(totals.collecting_since)) : null;
  const { headways, forecast, uptime } = figures || {};
  const big = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} million` : numberFmt.format(n));
  const facts = [
    ["#/data", tickingCount(totals.total_rows, totals.collected_per_day), `records kept${since ? ` since ${since}` : ""}, and counting`],
    forecast && forecast.mae && forecast.ttc_mae ? ["#/forecast", `${Math.round(forecast.mae)} s`, `average miss of our subway arrival times. TTC's countdown: ${Math.round(forecast.ttc_mae)} s`] : null,
    headways && headways.headways ? ["#/reliability/report", big(headways.headways), `gaps between trains measured over ${headways.days} days`] : null,
    uptime && uptime.pct ? ["#/pipeline", `${uptime.pct}%`, "of the time online, checked every minute"] : null,
  ].filter(Boolean);
  return el("section", { class: "proof", "aria-labelledby": "proof-title" },
    el("h2", { id: "proof-title" }, "Measured here, around the clock"),
    el("ul", { class: "proof-facts" }, facts.map(([href, number, text]) =>
      el("li", {}, el("a", { href }, el("strong", {}, number), el("span", {}, text))))),
    el("p", { class: "proof-links" },
      el("a", { href: "#/findings" }, "What the data shows"),
      el("a", { href: "#/simulator" }, "3D Line 1 simulator"),
      wrappedSeason() ? el("a", { href: "#/wrapped" }, `Toronto transit in ${wrappedSeason()}`) : null,
      el("a", { href: "https://github.com/MavenTheKeen/torontrack" }, "How it is built")));
}

async function renderHome() {
  const maybe = (path) => api(path).catch(() => null);
  const [lineData, alertData, airData, weatherData, totals, unusual, figures] = await Promise.all([
    api("/api/lines"), api("/api/alerts"), maybe("/api/air"), maybe("/api/weather/today"), maybe("/api/data"), maybe("/api/unusual"), maybe("/api/highlights"),
  ]);
  const saved = await savedSection(lineData);
  stationNames = new Map(lineData.stations.map((s) => [s.key, s.name]));
  const states = lineStates(lineData.lines, unusual);
  const sentence = statusSentence(states);
  return [
    el("section", { class: `summary ${sentence.kind}` },
      el("h1", {}, sentence.head),
      el("p", { class: "muted" }, `${sentence.rest ? `${sentence.rest} ` : ""}Checked at ${timeFmt.format(new Date(lineData.generated_at))}`)),
    staleNotice(alertData.alerts_as_of, "TTC alerts"),
    el("div", { class: "home-top" },
      el("div", {}, statusBoard(states), el("div", { class: "home-search" }, stationSearch(lineData.stations))),
      networkDiagram(states)),
    el("div", { class: "home-more" },
      el("div", {}, otherAlerts(alertData.active, lineData.lines), saved, slowRoutes(unusual)),
      el("div", { class: "home-rows" }, weatherRow(weatherData && weatherData.today, airData && airData.air), closuresRow(alertData.upcoming), elevatorsRow(alertData.accessibility))),
    proofBand(totals, figures),
  ];
}
