"use strict";
// The Streets map: bus and streetcar speeds against the usual on every stop-to-stop
// segment, Toronto Fire's active incidents and Ontario 511 road events, City traffic
// cameras, intersections with repeated serious collisions, and reported crime by
// neighbourhood against the city. Roadwork from the transit map can be shown too.
// One of the site's scripts, loaded in order by index.html; they share one scope.

const TRAFFIC_COLOURS = { normal: "#2bb39a", slow: "#f0a020", very_slow: "#e8336d", unknown: "#9aa5bf" };
const TRAFFIC_LABELS = { normal: "Usual speed", slow: "Slower than usual", very_slow: "Much slower than usual", unknown: "No usual speed yet" };
const FIRE_COLOUR = "#d9461f";
const ROAD_EVENT_COLOUR = "#f0a020";
const CAMERA_COLOUR = "#4c5775";
const COLLISION_COLOUR = "#b8174f";
// Neighbourhood rates against the city: much lower, lower, about the same, higher, much higher.
const HOOD_STEPS = [0.5, 0.8, 1.25, 2];
const HOOD_COLOURS = ["#2f6fb8", "#8fb8e8", "#d5dbe8", "#f39a5c", "#c2410c"];
const HOOD_LABELS = ["Under half the city rate", "Below the city rate", "About the city rate", "Above the city rate", "Over twice the city rate"];
const STREETS_REFRESH_MS = 60000;

function addStreetLayers(view) {
  const map = view.map;
  const ring = mapCasing();
  addBadge(map, "badge-camera", "camera", CAMERA_COLOUR, "#ffffff", ring, { css: 20, glyph: 13 });
  addBadge(map, "badge-fire", "fire", FIRE_COLOUR, "#ffffff", ring, { css: 26, glyph: 16 });
  addBadge(map, "badge-fire-big", "fire", FIRE_COLOUR, "#ffffff", ring, { css: 32, glyph: 18, halo: "#ffc83d" });
  addBadge(map, "badge-road-event", "crash", ROAD_EVENT_COLOUR, "#141d3b", ring, { css: 24, glyph: 15 });
  const c = basemapColours(prefersDark());
  const below = "trains-halo";
  map.addSource("hoods", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "hoods-fill", type: "fill", source: "hoods", paint: {
    "fill-color": ["step", ["coalesce", ["get", "ratio"], 1], ...HOOD_COLOURS.flatMap((colour, i) => (i === 0 ? [colour] : [HOOD_STEPS[i - 1], colour]))],
    "fill-opacity": ["case", ["==", ["get", "ratio"], null], 0.08, 0.38],
  } }, map.getLayer("road-casing") ? "road-casing" : undefined);
  map.addLayer({ id: "hoods-line", type: "line", source: "hoods", paint: { "line-color": prefersDark() ? "#8a93a8" : "#4c5775", "line-width": 0.8, "line-opacity": 0.6 } }, below);
  map.addSource("traffic", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "traffic-line", type: "line", source: "traffic", minzoom: 10.5, layout: { "line-cap": "round", "line-sort-key": ["get", "rank"] }, paint: {
    "line-color": ["match", ["get", "level"], "very_slow", TRAFFIC_COLOURS.very_slow, "slow", TRAFFIC_COLOURS.slow, "normal", TRAFFIC_COLOURS.normal, TRAFFIC_COLOURS.unknown],
    "line-width": ["interpolate", ["linear"], ["zoom"], 10.5, 2, 14, 4, 17, 7],
    // Traffic keeps right: each direction is drawn to the right of its line of travel.
    "line-offset": ["interpolate", ["linear"], ["zoom"], 10.5, 1, 14, 2.5, 17, 5],
    "line-opacity": ["match", ["get", "level"], "unknown", 0.45, 0.9],
  } }, below);
  map.addSource("collisions", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "collisions", type: "circle", source: "collisions", minzoom: 11, paint: {
    "circle-color": COLLISION_COLOUR, "circle-opacity": 0.7, "circle-stroke-color": c.halo, "circle-stroke-width": 1,
    "circle-radius": ["interpolate", ["linear"], ["get", "collisions"], 3, 4, 10, 8, 25, 13],
  } }, below);
  map.addSource("cameras", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "cameras", type: "symbol", source: "cameras", minzoom: 12, layout: {
    "icon-image": "badge-camera", "icon-size": ["interpolate", ["linear"], ["zoom"], 12, 0.8, 16, 1], "icon-allow-overlap": true,
  } });
  map.addSource("incidents", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "incidents", type: "symbol", source: "incidents", layout: {
    "icon-image": ["case", ["==", ["get", "source"], "fire"], ["case", [">=", ["get", "alarm"], 2], "badge-fire-big", "badge-fire"], "badge-road-event"],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.8, 16, 1], "icon-allow-overlap": true,
    "symbol-sort-key": ["case", ["==", ["get", "source"], "fire"], 0, 1],
  } });
  applyLayerToggles(map);
  loadStreets(view);
}

function showStreets(map) {
  const show = (ids, on) => ids.forEach((id) => map.getLayer(id) && map.setLayoutProperty(id, "visibility", on ? "visible" : "none"));
  const on = mapState.kind === "streets";
  const s = mapState.streets;
  show(["traffic-line"], on && s.traffic);
  show(["incidents"], on && s.incidents);
  show(["cameras"], on && s.cameras);
  show(["collisions"], on && s.collisions);
  show(["hoods-fill", "hoods-line"], on && s.hoods);
}

async function loadStreets(view, { force = false } = {}) {
  if (mapState.kind !== "streets" || !view.map || !view.map.getSource("traffic")) return;
  const s = mapState.streets;
  const fresh = (at) => at && Date.now() - at < STREETS_REFRESH_MS - 1000;
  const jobs = [];
  if (s.traffic && (force || !fresh(view.trafficAt))) {
    jobs.push(api("/api/traffic").then((data) => {
      view.traffic = data;
      view.trafficAt = Date.now();
      view.map.getSource("traffic").setData(trafficFeatures(data));
    }).catch(() => {}));
  }
  if (s.incidents && (force || !fresh(view.incidentsAt))) {
    jobs.push(api("/api/incidents").then((data) => {
      view.incidents = data;
      view.incidentsAt = Date.now();
      view.map.getSource("incidents").setData(incidentFeatures(data));
    }).catch(() => {}));
  }
  if (s.cameras && !view.cameras) {
    jobs.push(api("/api/cameras").then((data) => {
      view.cameras = data.cameras;
      view.map.getSource("cameras").setData(featureCollection(data.cameras.map(([lon, lat, id, road, cross]) => point([lon, lat], { id, road, cross }))));
    }).catch(() => {}));
  }
  if (s.collisions && !view.collisions) {
    jobs.push(api("/api/collisions").then((data) => {
      view.collisions = data.hotspots;
      view.map.getSource("collisions").setData(featureCollection(data.hotspots.map((h, i) => point(h.point, { id: i, collisions: h.collisions }))));
    }).catch(() => {}));
  }
  if (s.hoods && !view.hoods) {
    jobs.push(api("/api/neighbourhoods/safety").then((data) => {
      view.hoods = data;
      showHoods(view);
    }).catch(() => {}));
  }
  await Promise.all(jobs);
  if (view.renderChips) view.renderChips();
  if (!view.streetsTimer) {
    // Refreshes while the Streets map is open; stopped with the map's other timers.
    view.streetsTimer = setInterval(() => document.visibilityState === "visible" && loadStreets(view), STREETS_REFRESH_MS);
    (view.timers || []).push(view.streetsTimer);
  }
}

function trafficFeatures(data) {
  const rank = { very_slow: 3, slow: 2, normal: 1, unknown: 0 };
  return featureCollection(data.segments.map((s) => ({
    type: "Feature",
    geometry: { type: "LineString", coordinates: s.path },
    properties: { id: s.id, level: s.level, rank: rank[s.level] || 0 },
  })));
}

function incidentFeatures(data) {
  return featureCollection([
    ...data.fire.incidents.map((i) => point(i.point, { id: i.id, source: "fire", alarm: i.alarm || 0 })),
    ...data.road.map((e) => point(e.point, { id: e.id, source: "511", alarm: 0 })),
  ]);
}

function showHoods(view) {
  if (!view.hoods || !view.map.getSource("hoods")) return;
  const kind = mapState.streets.hoodKind;
  view.map.getSource("hoods").setData(featureCollection(view.hoods.neighbourhoods.map((h) => ({
    type: "Feature",
    geometry: h.geometry,
    properties: { id: h.id, ratio: h.kinds[kind] ? h.kinds[kind].ratio : null },
  }))));
}

function streetChips(rerender, view) {
  const s = mapState.streets;
  const toggle = (key) => () => {
    s[key] = !s[key];
    showStreets(view.map);
    loadStreets(view);
    updateDockKey(view);
    rerender();
  };
  const summary = view.traffic && view.traffic.summary;
  const fires = view.incidents ? view.incidents.fire.incidents.length + view.incidents.road.length : null;
  return [
    chip([badgeEl("traffic", TRAFFIC_COLOURS.very_slow, "#ffffff", { size: 20 }), summary && summary.compared ? `Traffic: ${summary.slow} slow` : "Traffic"], s.traffic, toggle("traffic"), { class: "chip kind-chip", title: "Bus and streetcar speeds against the usual" }),
    chip([badgeEl("fire", FIRE_COLOUR, "#ffffff", { size: 20 }), fires != null ? `Incidents: ${fires}` : "Incidents"], s.incidents, toggle("incidents"), { class: "chip kind-chip", title: "Toronto Fire calls and road events now" }),
    chip([badgeEl("camera", CAMERA_COLOUR, "#ffffff", { size: 20 }), "Cameras"], s.cameras, toggle("cameras"), { class: "chip kind-chip", title: "City traffic cameras, from zoom 12" }),
    chip([badgeEl("crash", COLLISION_COLOUR, "#ffffff", { size: 20 }), "Collisions"], s.collisions, toggle("collisions"), { class: "chip kind-chip", title: "Intersections with repeated serious collisions" }),
    chip([badgeEl("hood", HOOD_COLOURS[3], "#141d3b", { size: 20 }), "Neighbourhoods"], s.hoods, toggle("hoods"), { class: "chip kind-chip", title: "Reported crime against the city rate" }),
    chip([badgeEl("roadwork", ROAD_COLOURS.construction, "#141d3b", { size: 20 }), "Roadwork"], s.roadwork, () => {
      s.roadwork = !s.roadwork;
      applyLayerToggles(view.map);
      rerender();
    }, { class: "chip kind-chip" }),
  ];
}

function streetPanel(rerender, view) {
  const s = mapState.streets;
  const labels = view.hoods ? view.hoods.labels : null;
  return [
    el("div", { class: "panel-head" },
      el("p", { class: "panel-heading" }, "Streets map"),
      el("button", { type: "button", class: "panel-close", "aria-label": "Close streets map legend" }, iconSvg("close", { size: 18 }))),
    el("p", { class: "sheet-label" }, "Traffic"),
    el("p", { class: "muted small" }, "Bus and streetcar speeds over the last half hour on each stretch between stops, against the usual for this hour and day of the week. Speeds include time at stops, so streets with no TTC route show nothing."),
    el("ul", { class: "legend-list compact" }, Object.entries(TRAFFIC_LABELS).map(([level, text]) =>
      legendRow(el("span", { class: "legend-line", style: { background: TRAFFIC_COLOURS[level] } }), text))),
    el("p", { class: "sheet-label" }, "Incidents"),
    el("ul", { class: "legend-list compact" },
      legendRow(badgeEl("fire", FIRE_COLOUR, "#ffffff", { size: 20 }), "Toronto Fire call now (not medical calls); yellow ring at a second alarm or more"),
      legendRow(badgeEl("crash", ROAD_EVENT_COLOUR, "#141d3b", { size: 20 }), "Ontario 511 road event"),
      legendRow(badgeEl("camera", CAMERA_COLOUR, "#ffffff", { size: 20 }), "City traffic camera"),
      legendRow(el("span", { class: "legend-dot", style: { background: COLLISION_COLOUR } }), "Intersection with three or more collisions killing or seriously injuring someone in ten years; larger with more")),
    el("p", { class: "sheet-label" }, "Neighbourhoods"),
    el("p", { class: "muted small" }, "Reported incidents per 100,000 residents in the latest year, against the city as a whole. Areas many people visit show high rates for the same risk to any one person."),
    labels ? el("label", { class: "select-row" }, el("span", {}, "Show"),
      (() => {
        const select = el("select", {}, Object.entries(labels).map(([kind, label]) => el("option", { value: kind, selected: kind === s.hoodKind ? "selected" : null }, label)));
        select.addEventListener("change", () => {
          s.hoodKind = select.value;
          showHoods(view);
        });
        return select;
      })()) : null,
    el("ul", { class: "legend-list compact" }, HOOD_LABELS.map((text, i) =>
      legendRow(el("span", { class: "legend-dot square", style: { background: HOOD_COLOURS[i] } }), text))),
  ];
}

// "2026-12-07T10:01:42", Toronto time as published, to "10:01 a.m.".
function dispatchClock(local) {
  const [h, m] = local.slice(11, 16).split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "a.m." : "p.m."}`;
}

function segmentSheet(view, id) {
  const s = ((view.traffic || {}).segments || []).find((x) => x.id === id);
  if (!s) return null;
  const change = s.ratio ? Math.round((1 / s.ratio - 1) * 100) : null;
  return [
    el("p", { class: "sheet-kicker" }, "Traffic"),
    el("h2", {}, `${s.from} to ${s.to}`),
    el("p", { class: "status-line" }, el("span", { class: "legend-line", style: { background: TRAFFIC_COLOURS[s.level] } }), TRAFFIC_LABELS[s.level]),
    el("p", {}, `${s.kmh} km/h over the last half hour`, s.usual_kmh ? el("span", { class: "muted" }, ` · usually ${s.usual_kmh} km/h at this hour`) : null),
    change != null && Math.abs(change) >= 5 ? el("p", { class: "muted" }, `A bus takes about ${Math.abs(change)}% ${change > 0 ? "longer" : "less time"} than usual here.`) : null,
    s.routes.length ? el("div", { class: "sheet-block" }, el("p", { class: "sheet-label" }, "Routes on this stretch"), el("p", { class: "route-pills" }, s.routes.map((r) => routePill(view, r)))) : null,
    el("p", { class: "muted small" }, "From TTC bus and streetcar positions; speeds include time at stops."),
  ];
}

function cameraSheet(view, id) {
  const cam = (view.cameras || []).find((c) => c[2] === id);
  if (!cam) return null;
  const img = el("img", { class: "camera-image", src: `/api/cameras/${id}.jpg?t=${Math.floor(Date.now() / 60000)}`, alt: `Traffic camera at ${cam[3]}${cam[4] ? ` and ${cam[4]}` : ""}`, width: "352", height: "240", loading: "lazy" });
  img.addEventListener("error", () => img.replaceWith(el("p", { class: "muted" }, "The image is not available right now.")));
  return [
    el("p", { class: "sheet-kicker" }, "Traffic camera"),
    el("h2", {}, cam[4] ? `${cam[3]} at ${cam[4]}` : cam[3]),
    img,
    el("p", { class: "muted small" }, "City of Toronto, refreshed about once a minute."),
  ];
}

function collisionSheet(view, id) {
  const h = (view.collisions || [])[id];
  if (!h) return null;
  return [
    el("p", { class: "sheet-kicker" }, "Serious collisions"),
    el("h2", {}, h.streets.join(" and ")),
    el("p", {}, `${h.collisions} collisions in ten years killed or seriously injured someone`, h.fatal ? `, ${h.fatal} of them fatal` : "", "."),
    el("p", { class: "muted" }, `Of these, ${h.pedestrian} involved a pedestrian and ${h.cyclist} a cyclist; ${h.night} happened between 7 p.m. and 7 a.m.`),
    el("p", { class: "muted small" }, `Latest: ${longDayFmt.format(new Date(`${h.latest}T12:00:00`))}. Toronto Police Service, City of Toronto Open Data.`),
  ];
}

function incidentSheet(view, id) {
  const data = view.incidents;
  if (!data) return null;
  const f = data.fire.incidents.find((i) => i.id === id);
  if (f) {
    const where = [f.street, f.cross ? `between ${f.cross.replace(" / ", " and ")}` : null].filter(Boolean).join(" ");
    return [
      el("p", { class: "sheet-kicker" }, "Toronto Fire"),
      el("h2", {}, f.type),
      el("p", {}, where || "Location not given"),
      el("p", { class: "muted" }, `Dispatched ${dispatchClock(f.dispatched_at)} · ${plural(f.units, "unit", "units")}${f.alarm ? ` · alarm level ${f.alarm}` : ""}`),
      el("p", { class: "muted small" }, "Toronto Fire Services active incidents; placed between the cross streets given, so the point is approximate. Medical calls are not shown."),
    ];
  }
  const e = data.road.find((x) => x.id === id);
  if (!e) return null;
  return [
    el("p", { class: "sheet-kicker" }, "Ontario 511"),
    el("h2", {}, e.road || "Road event"),
    e.description ? el("p", {}, e.description) : null,
    el("p", { class: "muted" }, [e.severity ? `${e.severity} impact` : null, e.lanes].filter(Boolean).join(" · ")),
    el("p", { class: "muted small" }, "Ontario 511, Ministry of Transportation of Ontario."),
  ];
}

function hoodSheet(view, id) {
  const data = view.hoods;
  const h = data && data.neighbourhoods.find((x) => x.id === id);
  if (!h) return null;
  const rows = Object.entries(data.labels).filter(([kind]) => h.kinds[kind]).map(([kind, label]) => {
    const k = h.kinds[kind];
    const city = data.city[kind];
    return el("tr", {},
      el("th", { scope: "row" }, label),
      el("td", {}, k.incidents == null ? "–" : numberFmt.format(k.incidents)),
      el("td", {}, k.rate == null ? "–" : numberFmt.format(Math.round(k.rate))),
      el("td", {}, city && city.rate ? numberFmt.format(Math.round(city.rate)) : "–"));
  });
  return [
    el("p", { class: "sheet-kicker" }, `Neighbourhood, ${data.year}`),
    el("h2", {}, h.name),
    h.population ? el("p", { class: "muted" }, `${numberFmt.format(h.population)} residents`) : null,
    el("div", { class: "table-scroll" }, el("table", { class: "hours" },
      el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "Reported"), el("th", { scope: "col" }, "Count"), el("th", { scope: "col" }, "Per 100,000"), el("th", { scope: "col" }, "City"))),
      el("tbody", {}, rows))),
    el("p", { class: "muted small" }, "Past reports to Toronto Police Service by where the incident happened, per resident. Places many people visit show high rates; this is not a forecast. City of Toronto Open Data."),
  ];
}
