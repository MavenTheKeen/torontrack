"use strict";
// The map page: overlays, sheets, location and live refresh.
// One of the site's scripts, loaded in order by index.html; they share one scope.

function lineColour(id) {
  return (lines.find((l) => l.id === id) || {}).color || "#777";
}

function addOverlayLayers(map, data) {
  const { lines: lineFc, stations, entrances } = networkFeatures(data);
  const c = prefersDark() ? { casing: "#14161b", stationFill: "#1c1f25", stationStroke: "#eef1f8", label: "#eef1f8", halo: "#14161b", trainStroke: "#ffffff" } : { casing: "#ffffff", stationFill: "#ffffff", stationStroke: "#141d3b", label: "#141d3b", halo: "#ffffff", trainStroke: "#141d3b" };
  map.addSource("lines", { type: "geojson", data: lineFc });
  map.addSource("disruptions", { type: "geojson", data: disruptionFeatures(data) });
  map.addSource("stations", { type: "geojson", data: stations, maxzoom: POINTS_MAXZOOM, buffer: 0 });
  map.addSource("docks", { type: "geojson", data: dockFeatures(data, mapState.mode), maxzoom: POINTS_MAXZOOM, buffer: 0 });
  // Subway trains, buses and streetcars, and regional trains (moveVehicles), told apart by
  // each feature's `moving`.
  map.addSource("moving", { type: "geojson", data: featureCollection([]), buffer: 0 });
  map.addSource("me", { type: "geojson", data: featureCollection([]) });
  map.addSource("selected", { type: "geojson", data: featureCollection([]) });
  addMapIcons(map);
  map.addLayer({ id: "line-casing", type: "line", source: "lines", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.casing, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 4, 16, 12] } });
  map.addLayer({ id: "line-disruption", type: "line", source: "disruptions", layout: { "line-cap": "round", "line-join": "round" }, paint: {
    "line-color": ["match", ["get", "status"], ...Object.entries(DISRUPTION_COLOURS).flat(), DISRUPTION_COLOURS.delays],
    "line-width": ["interpolate", ["linear"], ["zoom"], 10, 9, 16, 22], "line-opacity": 0.9,
  } });
  map.addLayer({ id: "line", type: "line", source: "lines", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 2.5, 16, 8] } });
  map.addLayer({ id: "line-gap", type: "line", source: "disruptions", filter: ["==", ["get", "status"], "no_service"], paint: {
    "line-color": c.casing, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 16, 4], "line-dasharray": [1.5, 2],
  } });
  map.addLayer({ id: "docks", type: "circle", source: "docks", minzoom: 13, maxzoom: 15.5, paint: {
    "circle-color": ["match", ["get", "level"], ...Object.entries(DOCK_COLOURS).flat(), DOCK_COLOURS.unknown],
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 13, 2.5, 14, 4.5, 15.5, 6],
    "circle-stroke-color": c.casing, "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 12, 0.5, 16, 1.5],
    "circle-opacity": ["interpolate", ["linear"], ["zoom"], 13, 0, 13.6, 0.9],
    "circle-stroke-opacity": ["interpolate", ["linear"], ["zoom"], 13, 0, 13.6, 1],
  } });
  map.addLayer({ id: "dock-icon", type: "symbol", source: "docks", minzoom: 15.5, layout: {
    "icon-image": ["concat", "badge-dock-", ["get", "level"]], "icon-size": ["interpolate", ["linear"], ["zoom"], 15.5, 0.85, 18, 1.05],
    "icon-allow-overlap": true, "text-field": ["get", "label"], "text-font": ["Noto Sans Medium"], "text-size": 11,
    "text-anchor": "top", "text-offset": [0, 1.05], "text-optional": true,
  }, paint: { "text-color": c.label, "text-halo-color": c.halo, "text-halo-width": 1.6 } });
  // Stations with an elevator or escalator out of service carry a small badge at the corner.
  map.addLayer({ id: "outages", type: "symbol", source: "stations", minzoom: 11.5, filter: [">", ["get", "outages"], 0], layout: {
    "icon-image": "badge-elevator", "icon-size": ["interpolate", ["linear"], ["zoom"], 11.5, 0.65, 16, 1], "icon-offset": [14, -14],
    "icon-allow-overlap": true, "icon-ignore-placement": true,
  } });
  map.addLayer({ id: "stations", type: "circle", source: "stations", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, ["case", ["get", "major"], 4, 2.5], 16, ["case", ["get", "major"], 8, 6]],
    "circle-color": c.stationFill, "circle-stroke-color": c.stationStroke, "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 16, 2.5],
  } });
  // Station entrances appear close up, step-free ones in their own colour.
  map.addSource("entrances", { type: "geojson", data: entrances, maxzoom: POINTS_MAXZOOM, buffer: 0 });
  map.addLayer({ id: "entrances", type: "symbol", source: "entrances", minzoom: 15, layout: {
    "icon-image": ["case", ["get", "step_free"], "badge-entrance-free", "badge-entrance"], "icon-size": ["interpolate", ["linear"], ["zoom"], 15, 0.7, 18, 1],
    "icon-allow-overlap": true, "text-field": ["step", ["zoom"], "", 16.5, ["get", "name"]], "text-font": ["Noto Sans Medium"], "text-size": 11,
    "text-anchor": "top", "text-offset": [0, 1.1], "text-optional": true, "text-max-width": 8,
  }, paint: { "text-color": c.label, "text-halo-color": c.halo, "text-halo-width": 1.6, "icon-opacity": ["interpolate", ["linear"], ["zoom"], 15, 0, 15.3, 1] } });
  // A soft shadow under each train badge; later layers are placed relative to it.
  // Trains: small dots zoomed out, full icons from TRAIN_ICON_ZOOM, nothing further out
  // (motion.js SHOWN_FROM_ZOOM), as with buses.
  const trainColour = ["match", ["get", "line"], ...lines.flatMap((l) => [l.id, l.color || "#777"]), "#777"];
  map.addLayer({ id: "trains-dot", type: "circle", source: "moving", filter: ["==", ["get", "moving"], "train"], minzoom: SHOWN_FROM_ZOOM.trains, maxzoom: TRAIN_ICON_ZOOM, paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 3.2, 12.5, 4.5], "circle-color": trainColour,
    "circle-stroke-color": c.casing, "circle-stroke-width": 1,
  } });
  map.addLayer({ id: "trains-halo", type: "circle", source: "moving", filter: ["==", ["get", "moving"], "train"], minzoom: TRAIN_ICON_ZOOM, paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 7, 16, 15], "circle-color": "#000000", "circle-opacity": prefersDark() ? 0.35 : 0.12, "circle-blur": 0.6 } });
  map.addLayer({ id: "trains", type: "symbol", source: "moving", filter: ["==", ["get", "moving"], "train"], minzoom: TRAIN_ICON_ZOOM, layout: {
    "icon-image": ["concat", "badge-train-", ["get", "line"]], "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.55, 13, 0.8, 16, 1.05],
    "icon-allow-overlap": true, "icon-ignore-placement": true,
  } });
  map.addLayer({ id: "station-label", type: "symbol", source: "stations", minzoom: 10.5, filter: ["any", ["get", "major"], [">=", ["zoom"], 12.5]], layout: {
    "text-field": ["get", "name"], "text-font": ["Noto Sans Medium"], "text-size": ["interpolate", ["linear"], ["zoom"], 11, 11, 16, 14],
    "text-anchor": "left", "text-offset": [0.9, 0], "text-optional": true, "text-max-width": 9,
  }, paint: { "text-color": c.label, "text-halo-color": c.halo, "text-halo-width": 2 } });
  map.addLayer({ id: "me-accuracy", type: "fill", source: "me", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#58a6f0", "fill-opacity": 0.12 } });
  map.addLayer({ id: "me-pulse", type: "circle", source: "me", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 9, "circle-color": "#58a6f0", "circle-opacity": 0.25 } });
  map.addLayer({ id: "me", type: "circle", source: "me", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 7, "circle-color": "#58a6f0", "circle-stroke-color": "#ffffff", "circle-stroke-width": 3 } });
  map.addLayer({ id: "selected", type: "circle", source: "selected", paint: { "circle-radius": 16, "circle-color": "rgba(0,0,0,0)", "circle-stroke-color": "#58a6f0", "circle-stroke-width": 3 } });
  applyLayerToggles(map);
}

const FOOD_MAP_LAYERS = { trains: false, regional: false, buses: false, bikes: false, access: false, entrances: false, roads: false, lanes: false, events: false, parking: false, bikeParking: false };

// The key at the map's lower left, always shown: what each dot on the current map is. The
// full legends are in the panels.
const DOCK_KEY_LABELS = { ok: "3+", few: "1–2", none: "0", unknown: "No report" };

function updateDockKey(view) {
  const key = (title, items) => fill(view.dockKey, el("span", { class: "dock-key-title" }, title),
    items.map(([colour, text]) => el("span", { class: "dock-key-item" }, el("span", { class: "dock-key-dot", style: { background: colour }, "aria-hidden": "true" }), text)));
  if (mapState.kind === "weather") {
    // Two rows: the precipitation shading, and the AQHI scale from 1 to 10+.
    view.dockKey.hidden = false;
    const swatch = (colour, text, ink) => el("span", { class: "aqhi-chip", style: { background: colour, color: ink || "#ffffff" } }, text);
    fill(view.dockKey,
      el("span", { class: "dock-key-row" }, el("span", { class: "dock-key-title" }, "Rain or snow"),
        [["#a9d0f6", "Light"], ["#58a6f0", "Moderate"], ["#2f6fb8", "Heavy"], ["#1d2a52", "Very heavy"]].map(([colour, text]) =>
          el("span", { class: "dock-key-item" }, el("span", { class: "dock-key-dot square", style: { background: colour }, "aria-hidden": "true" }), text))),
      el("span", { class: "dock-key-row" }, el("span", { class: "dock-key-title" }, "Air quality"),
        el("span", { class: "aqhi-scale", role: "img", "aria-label": "Air Quality Health Index from 1, low risk, to 10 and above, very high risk" },
          AQHI_SCALE.map((colour, i) => swatch(colour, i === 10 ? "10+" : String(i + 1), i >= 3 && i <= 5 ? "#141d3b" : "#ffffff"))),
        el("span", { class: "muted" }, "low → high risk")));
    return;
  }
  if (mapState.kind === "streets") {
    view.dockKey.hidden = !mapState.streets.traffic;
    if (mapState.streets.traffic) key("Buses now", [[TRAFFIC_COLOURS.normal, "Usual"], [TRAFFIC_COLOURS.slow, "Slower"], [TRAFFIC_COLOURS.very_slow, "Much slower"]]);
    return;
  }
  // The food and city maps are keyed by the coloured chips under the search.
  view.dockKey.hidden = mapState.kind !== "transit" || !view.map;
  if (view.dockKey.hidden) return;
  const { layers } = mapState;
  const zoom = view.map.getZoom();
  const dot = (colour, kind = "") => el("span", { class: `dock-key-dot ${kind}`, style: kind === "ring" ? { borderColor: colour } : { background: colour }, "aria-hidden": "true" });
  const item = (symbol, text) => el("span", { class: "dock-key-item" }, symbol, text);
  const vehicles = zoom >= 11;
  fill(view.dockKey,
    el("span", { class: "dock-key-row" },
      layers.trains && zoom >= SHOWN_FROM_ZOOM.trains ? item(el("span", { class: "dock-key-lines", "aria-hidden": "true" }, lines.slice(0, 3).map((l) => dot(l.color))), "Train") : null,
      layers.buses && vehicles ? [
        item(dot(SURFACE_COLOURS.bus), "Bus"),
        item(dot(SURFACE_COLOURS.streetcar), "Streetcar"),
        item(dot(BUNCH_COLOUR, "ring"), "Bunched")] : null,
      layers.access && zoom >= 11.5 ? item(dot(OUTAGE_COLOUR, "square"), "Elevator out") : null,
      layers.buses && !vehicles ? el("span", {}, "Zoom in to see buses") : null),
    layers.bikes && zoom >= 13 ? el("span", { class: "dock-key-row" },
      el("span", { class: "dock-key-title" }, mapState.mode === "bikes" ? "Bikes" : "Open docks"),
      Object.entries(DOCK_COLOURS).map(([level, colour]) => item(dot(colour), DOCK_KEY_LABELS[level]))) : null);
}

function applyLayerToggles(map) {
  const show = (ids, on) => ids.forEach((id) => map.getLayer(id) && map.setLayoutProperty(id, "visibility", on ? "visible" : "none"));
  const layers = mapState.kind !== "transit" ? FOOD_MAP_LAYERS : mapState.layers;
  show(["rec", "rec-label"], mapState.kind === "city");
  show(["radar-rain", "radar-snow"], mapState.kind === "weather" && !forecastMode());
  show(["precip-grid"], mapState.kind === "weather" && forecastMode());
  show(["aqhi-dot", "aqhi-value"], mapState.kind === "weather");
  show(["beaches"], mapState.kind === "city" && mapState.city.beach);
  show(["patios"], mapState.kind === "city" && mapState.city.patio);
  show(["agenda"], mapState.kind === "city" && mapState.city.events);
  show(["eats-cluster", "eats-count", "eats", "eats-label", "eats-notable"], mapState.kind === "food");
  show(["food-other"], mapState.kind === "food" && mapState.food.other);
  // The food map leaves out the subway lines and stations as well as every transit layer.
  show(["line-casing", "line-disruption", "line", "line-gap", "stations", "station-label"], mapState.kind === "transit");
  show(["trains", "trains-halo", "trains-dot"], layers.trains);
  show(["regional-line", "regional-line-casing", "regional-stations", "regional-station-label", "regional-trains"], layers.regional);
  show(["vehicles", "vehicle-bunched", "vehicle-heading", "vehicle-icon", "vehicle-label", "bus-stops", "route-path", "route-path-casing"], layers.buses);
  show(["docks", "dock-icon"], layers.bikes);
  if (activeMap && activeMap.map === map) updateDockKey(activeMap);
  show(["outages"], layers.access);
  show(["entrances"], layers.entrances);
  show(["parking", "parking-entrances"], layers.parking);
  show(["bike-parking"], layers.bikeParking);
  show(["road-work-line", "road-closure-line", "road-closure-point", "road-icons", "road-icons-point"], layers.roads || (mapState.kind === "streets" && mapState.streets.roadwork));
  showStreets(map);
  show(["lanes", "lanes-trail"], layers.lanes);
  show(["events"], layers.events);
  if (activeMap && activeMap.map === map) loadShownLayers(activeMap);
}



function stationSheet(view, key) {
  const s = view.data.stations.find((x) => x.key === key);
  if (!s) return null;
  const statuses = view.data.lines.filter((l) => s.lines.includes(l.id)).map((l) => l.status);
  const here = [s.lon, s.lat];
  const docks = nearestDocks(view, here, 3);
  return [
    el("p", { class: "sheet-kicker" }, "Subway station"),
    el("h2", { class: "with-badge" }, s.name, el("span", { class: "badges" }, s.lines.map((l) => badge(l, { small: true })))),
    saveButton("station", s.key, s.name),
    statuses.map((st) => {
      // A disruption on another part of the line (say Eglinton to Lawrence, seen from
      // Union) is shown as elsewhere, not as this station's status.
      const elsewhere = !["normal", "unknown"].includes(st.status) && s.disrupted && !s.disrupted.includes(st.line);
      return [
        el("p", { class: "status-line" }, badge(st.line, { link: false, small: true }), elsewhere ? statusPill("normal", "Running here") : statusPill(st.status, st.label)),
        elsewhere && st.summary ? el("p", { class: "muted small" }, `Elsewhere on the line: ${st.summary}`) : null,
      ];
    }),
    s.outages.length
      ? el("div", { class: "sheet-block" }, el("p", { class: "sheet-label" }, `${plural(s.outages.length, "elevator or escalator", "elevators or escalators")} out of service`), el("ul", { class: "plain" }, s.outages.map((o) => el("li", {}, o))))
      : null,
    s.entrances && s.entrances.length
      ? el("div", { class: "sheet-block" }, el("p", { class: "sheet-label" }, plural(s.entrances.length, "entrance", "entrances")),
          el("ul", { class: "sheet-list" }, s.entrances.map((e) => el("li", {},
            el("button", { type: "button", class: "linkish", "data-entrance": `${s.key}|${e.id}` }, e.name),
            e.where ? el("span", { class: "muted small" }, sentence(e.where)) : null,
            el("span", { class: "entrance-tags" }, entranceTags(e))))))
      : null,
    docks.length ? el("div", { class: "sheet-block" }, el("p", { class: "sheet-label" }, "Nearest Bike Share"), dockList(docks, here)) : null,
    s.bike_parking ? el("p", { class: "muted small" }, bikeParkingText(s.bike_parking)) : null,
    nearbyEventsBlock(view, here),
    planHere(view, here, s.name),
    el("p", { class: "sheet-actions" }, el("a", { class: "button", href: `#/station/${s.key}` }, "Next trains and details")),
  ];
}

function dockList(docks, from) {
  return el(
    "ul",
    { class: "sheet-list" },
    docks.map((d) =>
      el(
        "li",
        {},
        el("button", { type: "button", class: "linkish", "data-dock": d.id }, d.name),
        el("span", { class: "muted small" }, d.current ? `${plural(d.bikes, "bike", "bikes")} · ${plural(d.docks, "open dock", "open docks")}` : "No current report"),
        from ? el("span", { class: "muted small" }, walkText(metres(from, [d.lon, d.lat]))) : null,
      ),
    ),
  );
}

function dockSheet(view, id) {
  const d = view.data.bike_share.docks.find((x) => x.id === id);
  if (!d) return null;
  return [
    el("p", { class: "sheet-kicker" }, "Bike Share dock"),
    el("h2", {}, d.name),
    d.current
      ? el("div", { class: "stat-row" }, el("div", { class: "stat" }, el("b", {}, d.bikes), el("span", {}, d.bikes === 1 ? "bike" : "bikes")), el("div", { class: "stat" }, el("b", {}, d.docks), el("span", {}, d.docks === 1 ? "open dock" : "open docks")), el("div", { class: "stat" }, el("b", {}, d.capacity), el("span", {}, "capacity")))
      : el("p", { class: "muted" }, "This dock has no current report, so its availability is unknown."),
    d.reported_at ? el("p", { class: "muted small" }, `Reported ${timeFmt.format(new Date(d.reported_at))}`) : null,
    view.me ? el("p", { class: "muted small" }, walkText(metres(view.me, [d.lon, d.lat]))) : null,
  ];
}

function trainSheet(view, id) {
  const [lineId, trainId] = id.split(":");
  const line = view.trains.lines.find((l) => l.id === lineId);
  const t = line && line.trains.find((x) => x.train_id === trainId);
  if (!t) return null;
  const towards = (line.directions.find((d) => d.direction_id === t.direction_id) || {}).towards;
  return [
    el("p", { class: "sheet-kicker" }, t.scheduled ? "Light rail train" : "Subway train"),
    el("h2", { class: "with-badge" }, badge(lineId, { small: true }), towards ? `Towards ${towards}` : `Line ${lineId}`),
    el("p", {}, t.at_station ? `At ${t.station}` : `Approaching ${t.station}`, t.at_station ? "" : el("span", { class: "muted" }, ` · ${minutesText(t.eta_seconds)}`)),
    el("p", { class: "muted small" }, t.scheduled ? "Placed by timetable: TTC publishes no live data for this line." : "Position estimated from TTC's predicted arrival times; the subway feed has no GPS positions."),
  ];
}

function nearestDocks(view, from, count) {
  return view.data.bike_share.docks
    .filter((d) => !d.current || dockCount(d, mapState.mode) > 0)
    .map((d) => [metres(from, [d.lon, d.lat]), d])
    .sort((a, b) => a[0] - b[0])
    .slice(0, count)
    .map(([, d]) => d);
}

function nearSheet(view) {
  if (!view.me) return [el("p", { class: "sheet-kicker" }, "Near you"), el("p", { class: "muted" }, "Finding your location…")];
  const stations = view.data.stations.map((s) => [metres(view.me, [s.lon, s.lat]), s]).sort((a, b) => a[0] - b[0]).slice(0, 2);
  const docks = nearestDocks(view, view.me, 3);
  return [
    el("p", { class: "sheet-kicker" }, "Near you"),
    el("h2", {}, "Closest stations, stops and docks"),
    el(
      "ul",
      { class: "sheet-list" },
      stations.map(([m, s]) =>
        el("li", {}, el("button", { type: "button", class: "linkish", "data-station": s.key }, s.name, el("span", { class: "badges" }, s.lines.map((l) => badge(l, { link: false, small: true })))), el("span", { class: "muted small" }, walkText(m))),
      ),
    ),
    view.surfaceStops.size
      ? [
          el("p", { class: "sheet-label" }, "Bus and streetcar stops"),
          el(
            "ul",
            { class: "sheet-list" },
            [...view.surfaceStops.values()]
              .map((s) => [metres(view.me, [s[4], s[3]]), s])
              .sort((a, b) => a[0] - b[0])
              .slice(0, 3)
              .map(([m, s]) => el("li", {}, el("button", { type: "button", class: "linkish", "data-stop": s[0] }, s[2]), el("span", { class: "route-pills small" }, s[5].slice(0, 6).map((r) => routePill(view, r, { button: false }))), el("span", { class: "muted small" }, walkText(m)))),
          ),
        ]
      : null,
    el("p", { class: "sheet-label" }, mapState.mode === "bikes" ? "Docks with bikes" : "Docks with open spaces"),
    dockList(docks, view.me),
    el("p", { class: "muted small" }, `Location accurate to about ${Math.round(view.accuracy)} m. It stays on this device.`),
  ];
}

function openSheet(view, kind, id) {
  const fresh = !view.selected || view.selected.kind !== kind || view.selected.id !== id;
  view.selected = { kind, id };
  view.sheetBody.classList.toggle("sheet-fresh", fresh); // Charts draw in only for a new selection.
  const content =
    kind === "station" ? stationSheet(view, id)
    : kind === "dock" ? dockSheet(view, id)
    : kind === "train" ? trainSheet(view, id)
    : kind === "vehicle" ? vehicleSheet(view, id)
    : kind === "stop" ? stopSheet(view, id, null)
    : kind === "regional-train" ? regionalTrainSheet(view, id)
    : kind === "regional-station" ? regionalStationSheet(view, id, null)
    : kind === "road" ? roadSheet(view, id)
    : kind === "lane" ? laneSheet(id)
    : kind === "entrance" ? entranceSheet(view, id)
    : kind === "parking" ? parkingSheet(view, id)
    : kind === "rack" ? rackSheet(view, id)
    : kind === "place" ? placeSheet(view, id)
    : kind === "event" ? eventSheet(view, id)
    : kind === "food" ? foodSheet()
    : kind === "eat" ? eatSheet(view, id)
    : kind === "rec" ? recSheet(view, id)
    : kind === "weather" ? weatherSheet(view)
    : kind === "segment" ? segmentSheet(view, id)
    : kind === "camera" ? cameraSheet(view, id)
    : kind === "collision" ? collisionSheet(view, id)
    : kind === "incident" ? incidentSheet(view, id)
    : kind === "hood" ? hoodSheet(view, id)
    : kind === "beach" ? beachSheet(view, id)
    : kind === "patio" ? patioSheet(view, id)
    : kind === "agenda" ? agendaSheet(view, id)
    : kind === "today" ? todaySheet(view)
    : kind === "plan" ? planSheet(view)
    : nearSheet(view);
  if (!content) return closeSheet(view);
  fill(view.sheetBody, content);
  view.sheet.classList.add("open");
  view.sheet.setAttribute("aria-hidden", "false");
  const selected = view.map.getSource("selected");
  const where =
    kind === "station" ? (() => { const s = view.data.stations.find((x) => x.key === id); return [s.lon, s.lat]; })()
    : kind === "dock" ? (() => { const d = view.data.bike_share.docks.find((x) => x.id === id); return [d.lon, d.lat]; })()
    : kind === "stop" && view.surfaceStops.get(id) ? [view.surfaceStops.get(id)[4], view.surfaceStops.get(id)[3]]
    : kind === "regional-station" ? (() => { const s = ((view.regional || {}).stations || []).find((x) => x.id === id); return s ? [s.lon, s.lat] : null; })()
    : kind === "entrance" ? (() => { const [key, eid] = id.split("|"); const s = view.data.stations.find((x) => x.key === key); const e = s && (s.entrances || []).find((x) => x.id === eid); return e ? e.point : null; })()
    : kind === "parking" ? (osmFeatures(view, "parking").find((f) => f.properties.role === "lot" && f.properties.id === id) || { geometry: {} }).geometry.coordinates || null
    : kind === "rack" ? (osmFeatures(view, "bikeParking").find((f) => f.properties.id === id) || { geometry: {} }).geometry.coordinates || null
    : kind === "place" ? (view.placeResults || [])[id]?.coord || null
    : kind === "food" ? (view.foodCoords && view.foodCoords.get(id)) || null
    : kind === "eat" ? (view.eats && view.eats.places[id] ? view.eats.places[id].slice(0, 2) : null)
    : kind === "rec" ? (() => { const p = recPlace(view, id); return p ? [p.lon, p.lat] : null; })()
    : kind === "beach" ? (() => { const p = beachPlace(view, id); return p ? [p.lon, p.lat] : null; })()
    : kind === "patio" ? (view.patios && view.patios.patios[id] ? view.patios.patios[id].slice(0, 2) : null)
    : kind === "agenda" ? (() => { const e = todaysEvents(view).find((x) => x.id === id); return e && e.lat != null ? [e.lon, e.lat] : null; })()
    : null;
  if (selected) selected.setData(featureCollection(where ? [point(where, {})] : []));
  if (where && fresh) requestAnimationFrame(() => revealPoint(view, where));
  if (kind === "stop") loadStopSheet(view, id);
  if (kind === "regional-station") loadRegionalStationSheet(view, id);
  const flows = view.map.getSource("flows");
  if (flows) flows.setData(featureCollection([]));
  if (kind === "dock") {
    // The usual bikes come first in the sheet, then the trips (and their flow lines).
    loadDockTypical(view, id).finally(() => loadDockTrips(view, id));
  }
  if (kind === "food") loadFoodSheet(view, id);
}

function sheetDrag(sheet) {
  const grip = sheet.querySelector(".sheet-grip");
  let drag = null;
  grip.addEventListener("pointerdown", (e) => {
    if (window.innerWidth >= 720) return;
    drag = { y: e.clientY, last: e.clientY, at: performance.now(), v: 0, height: sheet.offsetHeight };
    grip.setPointerCapture(e.pointerId);
    sheet.classList.add("dragging");
  });
  grip.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const now = performance.now();
    drag.v = (e.clientY - drag.last) / Math.max(1, now - drag.at);
    drag.last = e.clientY;
    drag.at = now;
    const dy = e.clientY - drag.y;
    sheet.style.transform = dy > 0 ? `translateY(${dy}px)` : "";
    sheet.style.maxHeight = dy < 0 ? `${drag.height - dy}px` : "";
  });
  const end = (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.y;
    const v = drag.v;
    drag = null;
    sheet.classList.remove("dragging");
    sheet.style.transform = "";
    sheet.style.maxHeight = "";
    if (dy > 90 || v > 0.6) {
      if (sheet.classList.contains("full")) sheet.classList.remove("full");
      else sheet.querySelector(".sheet-close").click();
    } else if (dy < -50 || v < -0.6) sheet.classList.add("full");
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
}

// Brings a selected place into the part of the map the sheet does not cover, only when it
// is hidden, so the map never moves needlessly.
function revealPoint(view, coord) {
  const map = view.map;
  const box = map.getContainer().getBoundingClientRect();
  const phone = window.innerWidth < 720;
  const pad = phone
    ? { top: 160, bottom: Math.min(view.sheet.offsetHeight, box.height * 0.62) + 24, left: 24, right: 24 }
    : { top: 170, bottom: 40, left: 412, right: 70 };
  const p = map.project(coord);
  if (p.x > pad.left && p.x < box.width - pad.right && p.y > pad.top && p.y < box.height - pad.bottom) return;
  const target = [(pad.left + box.width - pad.right) / 2, (pad.top + box.height - pad.bottom) / 2];
  const center = map.unproject([box.width / 2 + p.x - target[0], box.height / 2 + p.y - target[1]]);
  map.easeTo({ center, duration: reduceMotion() ? 0 : 650, essential: false });
}

function closeSheet(view) {
  view.sheet.classList.remove("full");
  if (view.selected && view.selected.kind === "plan") {
    view.plan = null;
    drawPlan(view);
  }
  view.selected = null;
  view.sheet.classList.remove("open");
  view.sheet.setAttribute("aria-hidden", "true");
  const selected = view.map.getSource("selected");
  if (selected) selected.setData(featureCollection([]));
}

function flyTo(view, coord, zoom = MAP_FOCUS_ZOOM) {
  view.map.flyTo({ center: coord, zoom: Math.max(view.map.getZoom(), zoom), duration: reduceMotion() ? 0 : 900, essential: false });
}

function locate(view, button) {
  if (!("geolocation" in navigator) || !window.isSecureContext) {
    fill(view.sheetBody, el("p", { class: "sheet-kicker" }, "Near you"), el("p", {}, LOCATION_UNSUPPORTED));
    view.sheet.classList.add("open");
    return;
  }
  if (view.watch !== null && view.me) {
    flyTo(view, view.me);
    openSheet(view, "near");
    return;
  }
  button.classList.add("busy");
  openSheet(view, "near");
  let first = true;
  view.watch = watchLocation(
    (position) => {
      button.classList.remove("busy");
      button.classList.add("on");
      view.me = [position.coords.longitude, position.coords.latitude];
      view.accuracy = position.coords.accuracy;
      view.map.getSource("me").setData(featureCollection([circlePolygon(view.me, view.accuracy), point(view.me, {})]));
      if (first) {
        first = false;
        flyTo(view, view.me);
        openSheet(view, "near");
      } else if (view.selected && view.selected.kind === "near") {
        openSheet(view, "near");
      }
    },
    (error) => {
      button.classList.remove("busy");
      view.watch.stop();
      view.watch = null;
      fill(view.sheetBody, el("p", { class: "sheet-kicker" }, "Near you"), el("p", {}, locationErrorText(error)));
      view.sheet.classList.add("open");
    },
    { maximumAge: 15000 },
  );
}

function pulseMe(view) {
  if (reduceMotion()) return;
  const step = (now) => {
    if (!activeMap || activeMap !== view) return;
    if (view.me && view.map.getLayer("me-pulse")) {
      const t = (now % 2000) / 2000;
      view.map.setPaintProperty("me-pulse", "circle-radius", 9 + t * 18);
      view.map.setPaintProperty("me-pulse", "circle-opacity", 0.3 * (1 - t));
    }
    view.pulse = requestAnimationFrame(step);
  };
  view.pulse = requestAnimationFrame(step);
}

// The time the fastest vehicle takes to move a pixel at this zoom and latitude.
function motionGap(map) {
  const metresPerPixel = (40075016.7 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
  return Math.min(MOTION_MAX_MS, Math.max(MOTION_MIN_MS, (metresPerPixel / MOTION_SPEED_MPS) * 1000));
}

// Redraws moving vehicles once they can have moved a pixel (motionGap), and at most every
// MOTION_PANNING_MS while the map moves; with reduced motion, every MOTION_STILL_MS.
// Nothing is redrawn while the tab is hidden.
function animateVehicles(view) {
  if (reduceMotion()) {
    view.timers.push(setInterval(() => { if (document.visibilityState === "visible") moveVehicles(view); }, MOTION_STILL_MS));
    return;
  }
  let last = 0;
  const step = (now) => {
    if (activeMap !== view) return;
    if (document.visibilityState !== "visible") {
      view.animations.vehicles = requestAnimationFrame(step);
      return;
    }
    const gap = view.map.isMoving() ? Math.max(MOTION_PANNING_MS, motionGap(view.map)) : motionGap(view.map);
    if (now - last >= gap) {
      last = now;
      moveVehicles(view);
    }
    view.animations.vehicles = requestAnimationFrame(step);
  };
  view.animations = view.animations || {};
  view.animations.vehicles = requestAnimationFrame(step);
}

function mapCleanup() {
  if (!activeMap) return;
  const view = activeMap;
  if (view.guide) {
    view.guide.source.stop();
    clearInterval(view.guide.liveTimer);
    view.guide.wakeLock?.release?.().catch(() => {});
  }
  activeMap = null;
  view.timers.forEach(clearInterval);
  Object.values(view.animations || {}).forEach(cancelAnimationFrame);
  cancelAnimationFrame(view.pulse);
  view.watch?.stop();
  mapState.view = { center: view.map.getCenter().toArray(), zoom: view.map.getZoom() };
  view.map.remove();
  document.body.classList.remove("map-mode");
}

function coordsOf(data) {
  return new Map(data.stations.map((s) => [s.key, [s.lon, s.lat]]));
}

async function refreshTrains(view) {
  if (document.visibilityState !== "visible") return;
  try {
    const [trains, vehicles] = await Promise.all([api("/api/trains"), view.vehiclesLoaded ? api("/api/vehicles") : null]);
    view.trains = trains;
    if (vehicles) {
      view.vehicles = vehicleRecords(vehicles);
      view.bunched = bunchedBy(vehicles);
    }
    newPositions(view);
    refreshRegional(view);
    if (view.selected && view.selected.kind === "stop") loadStopSheet(view, view.selected.id);
    else if (view.selected && view.selected.kind === "vehicle") openSheet(view, "vehicle", view.selected.id);
    fill(view.status, view.trains.predictions_as_of.stale ? el("span", { class: "warn" }, "Train predictions may be out of date") : [el("span", { class: "live-dot", "aria-hidden": "true" }), `Live · ${timeFmt.format(new Date())}`]);
  } catch {
    fill(view.status, el("span", { class: "warn" }, "Could not refresh trains; retrying"));
  }
}

async function refreshRegional(view) {
  try {
    view.regionalTrains = await api("/api/regional/trains");
    newPositions(view);
    if (view.selected && view.selected.kind === "regional-train") openSheet(view, "regional-train", view.selected.id);
  } catch {
    /* Keep the last positions; the next refresh tries again. */
  }
}

async function refreshRoads(view) {
  try {
    view.roads = await api("/api/roads");
    view.map.getSource("roads").setData(roadFeatures(view.roads));
  } catch {
    /* Roadwork is extra context; the map works without it. */
  }
}

async function refreshNetwork(view) {
  if (document.visibilityState !== "visible") return;
  try {
    view.data = await api("/api/map");
    view.coords = coordsOf(view.data);
    const network = networkFeatures(view.data);
    view.map.getSource("stations").setData(network.stations);
    view.map.getSource("disruptions").setData(network.disruptions);
    view.map.getSource("entrances").setData(network.entrances);
    view.map.getSource("docks").setData(dockFeatures(view.data, mapState.mode));
    refreshRoads(view);
    if (view.selected) openSheet(view, view.selected.kind, view.selected.id);
  } catch {
    /* Keep showing the last data; the next refresh tries again. */
  }
}

// Each switchable layer, in the order the panel lists them.
const MAP_LAYERS = [
  { key: "trains", label: "Subway", note: "Estimated train positions", icon: () => badgeEl("subway", lineColour("1"), textOn(lineColour("1"))) },
  { key: "regional", label: "Regional trains", note: "Live where reported", icon: () => badgeEl("regional", "#4b5563", "#ffffff") },
  { key: "buses", label: "Buses and streetcars", note: "Live positions and stops", icon: () => badgeEl("bus", SURFACE_COLOURS.bus, "#ffffff") },
  { key: "bikes", label: "Bike Share", note: "Live bikes or open docks", icon: () => badgeEl("bike", DOCK_COLOURS.ok, "#ffffff") },
  { key: "access", label: "Elevator outages", note: "Stations with an elevator or escalator out", icon: () => badgeEl("elevator", OUTAGE_COLOUR, "#141d3b") },
  { key: "entrances", label: "Station entrances", note: "Close up; step-free ones in blue", icon: () => badgeEl("entrance", ENTRANCE_COLOUR, "#ffffff") },
  { key: "roads", label: "Roadwork", note: "Construction and road closures", icon: () => badgeEl("roadwork", ROAD_COLOURS.construction, "#141d3b") },
  { key: "events", label: "Events", note: "Festivals and events this week", icon: () => badgeEl("event", EVENT_COLOUR, "#ffffff") },
  { key: "lanes", label: "Bike lanes", note: "City cycling network", icon: () => badgeEl("lane", LANE_COLOURS.protected, "#ffffff") },
  { key: "bikeParking", label: "Bike parking", note: "Racks, shelters and lockers", icon: () => badgeEl("rack", BIKE_PARKING_COLOUR, "#ffffff") },
  { key: "parking", label: "Parking", note: "Public car parks and their entrances", icon: () => badgeEl("parking", PARKING_COLOUR, "#ffffff") },
];

function lineSwatch(colour, { dashed = false, dotted = false } = {}) {
  return el("span", { class: `swatch-line${dashed ? " dashed" : ""}${dotted ? " dotted" : ""}`, style: { borderColor: colour }, "aria-hidden": "true" });
}

function legendRow(symbol, text) {
  return el("li", {}, el("span", { class: "legend-symbol" }, symbol), el("span", {}, text));
}

function mapLegend() {
  const surface = Object.entries(SURFACE_LABELS);
  return el(
    "div",
    { class: "map-legend" },
    el("p", { class: "panel-heading" }, "Legend"),
    el("ul", { class: "legend-list" },
      lines.map((l) => legendRow(badgeEl("subway", l.color || "#777", textOn(l.color || "#777777"), { size: 22 }), `Line ${l.id} train (${l.timetable ? "placed by timetable" : "estimated position"})`)),
      surface.map(([mode, label]) => legendRow(badgeEl(surfaceGlyph(mode), SURFACE_COLOURS[mode], "#ffffff", { size: 22 }), `${label}, with the pointer showing its heading`)),
      legendRow(el("span", { class: "swatch-pill" }, "LW"), "Regional train, live where Metrolinx reports it, else by timetable"),
      legendRow(el("span", { class: "swatch-station", "aria-hidden": "true" }), "Station"),
      legendRow(el("span", { class: "swatch-disruption no-service", "aria-hidden": "true" }), "Stretch of line with no service (TTC alert)"),
      legendRow(el("span", { class: "swatch-disruption delays", "aria-hidden": "true" }), "Stretch of line with delays, reduced or modified service (TTC alert)"),
      legendRow(badgeEl("elevator", OUTAGE_COLOUR, "#141d3b", { size: 20 }), "Elevator or escalator out of service"),
      legendRow(el("span", { class: "swatch-bunched", "aria-hidden": "true" }), "Bus or streetcar running bunched: under 90 seconds behind another on a route scheduled 6 or more minutes apart"),
    ),
    el("p", { class: "muted small" }, "Between updates, trains, buses and streetcars move along their routes by estimate: subway trains to TTC's predicted arrival, buses at their route's usual pace from their last report, regional trains along their timetable from their last live report. A faded bus or streetcar has not reported for over two and a half minutes."),
    el("p", { class: "panel-subheading" }, "Entrances and parking"),
    el("ul", { class: "legend-list compact" },
      legendRow(badgeEl("entrance", ENTRANCE_COLOUR, "#ffffff", { size: 20 }), "Station entrance"),
      legendRow(badgeEl("stepfree", STEP_FREE_COLOUR, "#ffffff", { size: 20 }), "Step-free entrance"),
      legendRow(badgeEl("parking", PARKING_COLOUR, "#ffffff", { size: 20 }), "Car park"),
      legendRow(badgeEl("entrance", PARKING_COLOUR, "#ffffff", { size: 18 }), "Car park entrance"),
      legendRow(badgeEl("rack", BIKE_PARKING_COLOUR, "#ffffff", { size: 20 }), "Bike parking")),
    el("p", { class: "panel-subheading" }, mapState.mode === "bikes" ? "Bike Share: bikes available" : "Bike Share: open docks"),
    el("ul", { class: "legend-list compact" },
      Object.entries(DOCK_COLOURS).map(([level, colour]) => legendRow(badgeEl("bike", colour, "#ffffff", { size: 20 }), DOCK_LEVEL_LABELS[level]))),
    el("p", { class: "panel-subheading" }, "Roads and bike lanes"),
    el("ul", { class: "legend-list compact" },
      legendRow(lineSwatch(ROAD_COLOURS.construction), "Construction"),
      legendRow(lineSwatch(ROAD_COLOURS.closure, { dashed: true }), "Road closed"),
      Object.entries(LANE_COLOURS).map(([kind, colour]) => legendRow(lineSwatch(colour, { dashed: kind === "trail" }), LANE_LABELS[kind]))),
    el("p", { class: "panel-subheading" }, "Other"),
    el("ul", { class: "legend-list compact" },
      legendRow(badgeEl("event", EVENT_COLOUR, "#ffffff", { size: 20 }), "Event today"),
      legendRow(badgeEl("event", prefersDark() ? "#94a3b8" : EVENT_COLOUR, "#ffffff", { size: 20, hollow: true }), "Event later this week"),
      legendRow(el("span", { class: "swatch-me", "aria-hidden": "true" }), "Your location"),
      legendRow(lineSwatch(prefersDark() ? "#eef1f8" : "#141d3b"), "Planned trip")),
  );
}

// Safety information for riders. It is reference only: numbers are plain text, and the
// site never calls or messages anyone. Checked against ttc.ca and the services' own pages,
// October 2026.
const SAFETY_TTC = [
  ["Yellow emergency alarm", "On subway trains, beside the doors. It alerts the operator, and Transit Control calls 911."],
  ["Designated Waiting Area", "On every subway platform: brighter lighting, cameras, an intercom to TTC staff and a phone that calls 911 for free."],
  ["Request Stop", "On buses from 9 pm to 5 am, if you are travelling alone: ask the operator at least one stop ahead to let you off between stops. You leave by the front doors. Not on streetcars."],
  ["Report a safety concern", "Text TTC Transit Control at 647-496-1940, or use the SafeTTC app."],
];
const SAFETY_LINES = [
  ["Toronto Police, non-emergency", "416-808-2222, or *877 from most mobile phones"],
  ["Assaulted Women's Helpline", "416-863-0511 or 1-866-863-0511; 24 hours, free and anonymous"],
  ["Victim Services Toronto", "416-808-7066"],
  ["Toronto Community Crisis Service", "211, for a mental health crisis that does not need police"],
  ["Suicide Crisis Helpline", "Call or text 988; 24 hours"],
];

function safetyItems(items) {
  return el("ul", { class: "safety-list" }, items.map(([title, text]) => el("li", {}, el("strong", {}, title), el("span", {}, text))));
}

function safetyPanel(view) {
  const from = view.guide?.fix ? [view.guide.fix.lon, view.guide.fix.lat] : view.me;
  const nearest = from ? view.data.stations.map((s) => [metres(from, [s.lon, s.lat]), s]).sort((a, b) => a[0] - b[0])[0] : null;
  return [
    el("div", { class: "panel-head" },
      el("p", { class: "panel-heading" }, "Safety"),
      el("button", { type: "button", class: "panel-close", "aria-label": "Close safety" }, iconSvg("close", { size: 18 }))),
    el("div", { class: "safety-urgent" },
      el("p", { class: "safety-big" }, "In danger now: call 911"),
      el("p", {}, "Free from any phone. Tell them where you are; the nearest cross streets help.")),
    el("p", { class: "panel-subheading" }, "On the TTC"),
    safetyItems(SAFETY_TTC),
    nearest ? el("p", { class: "muted small" }, `Nearest subway station: ${nearest[1].name}, ${walkText(nearest[0])}.`) : null,
    el("p", { class: "panel-subheading" }, "Support"),
    safetyItems(SAFETY_LINES),
    el("p", { class: "muted small" }, "For reference only: this site does not call or message anyone."),
  ];
}

function layerSwitch(on, label, onClick) {
  const button = el("button", { type: "button", class: "switch", role: "switch", "aria-checked": String(on), "aria-label": label }, el("span", { class: "switch-knob", "aria-hidden": "true" }));
  button.addEventListener("click", onClick);
  return button;
}

function chip(label, pressed, onClick, extra = {}) {
  const button = el("button", { type: "button", class: "chip", "aria-pressed": String(pressed), ...extra }, label);
  button.addEventListener("click", onClick);
  return button;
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

async function renderMap(focusKey) {
  const [data, trains, hasBasemap] = await Promise.all([
    api("/api/map"),
    api("/api/trains"),
    fetch("/map-data/toronto.json", { method: "HEAD" }).then((r) => r.ok).catch(() => false),
  ]);
  const lib = await loadMapLibrary();
  const container = el("div", { class: "map-canvas", role: "region", "aria-label": "Map of subway and regional train lines and trains, buses, streetcars and their stops, and Bike Share docks" });
  const sheetBody = el("div", { class: "sheet-body", "aria-live": "polite" });
  const closeButton = el("button", { type: "button", class: "sheet-close", "aria-label": "Close" }, "×");
  const sheet = el("aside", { class: "map-sheet", "aria-hidden": "true" }, el("div", { class: "sheet-grip", "aria-hidden": "true" }), closeButton, sheetBody);
  sheetDrag(sheet);
  const status = el("p", { class: "map-status", "aria-live": "polite" });
  const locateButton = el("button", { type: "button", class: "map-fab locate", "aria-label": "Show where I am and what is nearest", title: "Near me" }, iconSvg("locate", { size: 22 }));
  const planButton = el("button", { type: "button", class: "map-fab plan", "aria-label": "Directions", title: "Directions", hidden: "hidden" }, iconSvg("directions", { size: 22 }));
  const layersButton = el("button", { type: "button", class: "map-tool", "aria-label": "Layers and legend", "aria-expanded": "false", "aria-controls": "map-layers", title: "Layers and legend" }, iconSvg("layers", { size: 22 }));
  const layersPanel = el("aside", { class: "map-panel", id: "map-layers", "aria-label": "Layers and legend", hidden: "hidden" });
  const safetyButton = el("button", { type: "button", class: "map-fab safety", "aria-label": "Safety", "aria-expanded": "false", "aria-controls": "map-safety", title: "Safety" }, iconSvg("shield", { size: 22 }));
  const safetyPanelEl = el("aside", { class: "map-panel safety", id: "map-safety", "aria-label": "Safety", hidden: "hidden" });
  // The transit map and the food map, switched like the light and dark themes.
  const kindButtons = { transit: ["subway", "Transit"], food: ["food", "Food"], city: ["park", "City"], streets: ["traffic", "Streets"], weather: ["cloud", "Weather"] };
  for (const [kind, [glyph, label]] of Object.entries(kindButtons)) {
    kindButtons[kind] = el("button", { type: "button", class: "map-kind-option", "aria-pressed": "false", "data-kind": kind }, iconSvg(glyph, { size: 18 }), label);
  }
  const kindThumb = el("span", { class: "map-kind-thumb", "aria-hidden": "true" });
  const kindSwitch = el("div", { class: "map-kind has-thumb", role: "group", "aria-label": "Map" }, kindThumb, kindButtons.transit, kindButtons.food, kindButtons.city, kindButtons.streets, kindButtons.weather);
  // The highlight follows the pressed option; it moves only after the first placement.
  const placeThumb = () => {
    const on = Object.values(kindButtons).find((b) => b.getAttribute("aria-pressed") === "true");
    if (!on || !on.offsetWidth) return;
    kindThumb.style.width = `${on.offsetWidth}px`;
    kindThumb.style.transform = `translateX(${on.offsetLeft - 3}px)`;
    requestAnimationFrame(() => kindThumb.classList.add("ready"));
  };
  new MutationObserver(placeThumb).observe(kindSwitch, { subtree: true, attributes: true, attributeFilter: ["aria-pressed"] });
  if ("ResizeObserver" in window) new ResizeObserver(placeThumb).observe(kindSwitch);
  const search = el("input", { type: "search", id: "map-search", name: "q", class: "map-search", placeholder: "Stations, routes, places", "aria-label": "Search stations, stops, routes, addresses, places or restaurants", autocomplete: "off", enterkeyhint: "go" });
  const results = el("ul", { class: "map-results" });
  const modeGroup = el("span", { class: "chip-group", role: "group", "aria-label": "Show Bike Share" });
  const kindChips = el("div", { class: "chips food-kinds", role: "group", "aria-label": "Places to eat shown", hidden: "hidden" });
  const toolbar = el("div", { class: "map-toolbar" }, el("div", { class: "map-search-row" }, el("div", { class: "map-search-wrap" }, search, results), layersButton), kindSwitch, kindChips);
  const guideTop = el("div", { class: "guide-card", "aria-live": "polite" });
  const dockKey = el("div", { class: "dock-key", hidden: "hidden" });
  const foot = el("div", { class: "map-foot" }, dockKey, status);
  const guideBar = el("div", { class: "guide-bar" });
  const page = el("div", { class: "map-page" }, container, toolbar, layersPanel, safetyPanelEl, guideTop, guideBar, safetyButton, planButton, locateButton, foot, sheet, hasBasemap ? null : el("p", { class: "map-note" }, "Street map not built yet: run the map-tiles tool (docs/map.md)."));

  const view = {
    map: null, dockKey, timers: [], watch: null, data, trains, coords: coordsOf(data), sheet, sheetBody, status, me: null, accuracy: 0, selected: null,
    pulse: 0, trainFeatures: null, vehicleFeatures: null, surfaceStops: new Map(), surfaceRoutes: new Map(), route: null,
    regional: null, regionalTrains: null, regionalTrainFeatures: null, roads: null, events: null,
    planner: null, plan: null, guide: null, page, guideTop, guideBar,
  };

  const renderKind = () => {
    const food = mapState.kind === "food";
    const transit = mapState.kind === "transit";
    for (const [kind, button] of Object.entries(kindButtons)) button.setAttribute("aria-pressed", String(mapState.kind === kind));
    safetyButton.hidden = !transit;
    search.placeholder = food ? "Restaurants, places" : transit ? "Stations, routes, places" : "Places, addresses";
    layersButton.setAttribute("aria-label", food ? "Food map filters" : transit ? "Layers and legend" : mapState.kind === "weather" ? "Weather map legend" : mapState.kind === "streets" ? "Streets map legend" : "City map filters");
    layersButton.title = transit ? "Layers and legend" : "Filters";
  };
  kindSwitch.addEventListener("click", (event) => {
    const kind = event.target.closest("[data-kind]")?.dataset.kind;
    if (!kind || kind === mapState.kind) return;
    if (kind !== "transit") setSafetyOpen(false);
    mapState.kind = kind;
    try {
      localStorage.setItem(MAP_KIND_KEY, mapState.kind);
    } catch {
      /* Private browsing: the choice lasts for this visit. */
    }
    renderKind();
    renderChips();
    search.value = "";
    fill(results);
    if (view.map) {
      applyLayerToggles(view.map);
      loadFood(view);
      loadCity(view);
      if (view.selected) closeSheet(view);
      loadWeather(view, { open: true });
      loadStreets(view);
      updateDockKey(view);
    }
  });
  renderKind();

  const renderChips = () => {
    view.renderChips = renderChips;
    kindChips.hidden = mapState.kind === "transit";
    if (mapState.kind === "weather") {
      fill(kindChips, weatherChips(renderChips, view));
      fill(layersPanel, weatherPanel());
      layersPanel.querySelector(".panel-close").addEventListener("click", () => setLayersOpen(false));
      return;
    }
    if (mapState.kind === "streets") {
      fill(kindChips, streetChips(renderChips, view));
      fill(layersPanel, streetPanel(renderChips, view));
      layersPanel.querySelector(".panel-close").addEventListener("click", () => setLayersOpen(false));
      return;
    }
    if (mapState.kind === "city") {
      fill(kindChips, cityChips(renderChips, view));
      fill(layersPanel, cityPanel(renderChips, view));
      layersPanel.querySelector(".panel-close").addEventListener("click", () => setLayersOpen(false));
      return;
    }
    if (mapState.kind === "food") {
      fill(kindChips, foodKindChips(renderChips, view));
      fill(layersPanel, foodPanel(renderChips, view));
      layersPanel.querySelector(".panel-close").addEventListener("click", () => setLayersOpen(false));
      return;
    }
    fill(modeGroup, Object.entries(MAP_MODES).map(([mode, label]) =>
      chip(label, mapState.mode === mode, () => {
        mapState.mode = mode;
        view.map.getSource("docks").setData(dockFeatures(view.data, mode));
        updateDockKey(view);
        renderChips();
        if (view.selected) openSheet(view, view.selected.kind, view.selected.id);
      }, { class: "chip small" }),
    ));
    fill(layersPanel,
      el("div", { class: "panel-head" },
        el("p", { class: "panel-heading" }, "Layers"),
        el("button", { type: "button", class: "panel-close", "aria-label": "Close layers" }, iconSvg("close", { size: 18 }))),
      el("ul", { class: "layer-list" }, MAP_LAYERS.map((layer) => el(
        "li",
        { class: mapState.layers[layer.key] ? "layer on" : "layer" },
        layer.icon(),
        el("span", { class: "layer-text" }, el("span", { class: "layer-label" }, layer.label), el("span", { class: "muted small" }, layer.note),
          layer.key === "bikes" && mapState.layers.bikes ? modeGroup : null),
        layerSwitch(mapState.layers[layer.key], layer.label, () => {
          mapState.layers[layer.key] = !mapState.layers[layer.key];
          applyLayerToggles(view.map);
          loadOsmLayers(view);
          loadFood(view);
          renderChips();
        }),
      ))),
      mapLegend(),
    );
    layersPanel.querySelector(".panel-close").addEventListener("click", () => setLayersOpen(false));
  };
  const setLayersOpen = (open) => {
    if (open) setSafetyOpen(false);
    layersPanel.hidden = !open;
    layersButton.setAttribute("aria-expanded", String(open));
    layersButton.classList.toggle("on", open);
    if (open) layersPanel.querySelector(".switch")?.focus();
  };
  const setSafetyOpen = (open) => {
    if (open) {
      setLayersOpen(false);
      fill(safetyPanelEl, safetyPanel(view));
      safetyPanelEl.querySelector(".panel-close").addEventListener("click", () => setSafetyOpen(false));
    }
    safetyPanelEl.hidden = !open;
    safetyButton.setAttribute("aria-expanded", String(open));
    safetyButton.classList.toggle("on", open);
    if (open) safetyPanelEl.querySelector(".panel-close").focus();
  };
  view.setSafetyOpen = setSafetyOpen;
  layersButton.addEventListener("click", () => setLayersOpen(layersPanel.hidden));
  safetyButton.addEventListener("click", () => setSafetyOpen(safetyPanelEl.hidden));
  page.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !layersPanel.hidden) {
      setLayersOpen(false);
      layersButton.focus();
    } else if (event.key === "Escape" && !safetyPanelEl.hidden) {
      setSafetyOpen(false);
      safetyButton.focus();
    }
  });

  search.addEventListener("input", () => {
    const query = searchKey(search.value);
    clearTimeout(view.placeTimer);
    if (!query) return fill(results);
    const typed = search.value;
    view.placeTimer = setTimeout(async () => {
      const [found, food] = await Promise.all([findPlaces(view, typed), findFood(view, typed)]);
      if (search.value !== typed || !(found.length || food.length)) return;
      view.placeResults = found.slice(0, 5);
      view.foodResults = food;
      results.querySelectorAll(".place-result").forEach((n) => n.remove());
      const placeItems = suggestionList(view.placeResults, "data-place");
      const foodItems = suggestionList(food, "data-food");
      const items = mapState.kind === "food" ? [...foodItems, ...placeItems] : [...placeItems, ...foodItems];
      results.append(...items.map((li) => { li.classList.add("place-result"); return li; }));
    }, SUGGEST_MS);
    const transit = mapState.kind === "transit";
    const stations = !transit ? [] : view.data.stations.filter((s) => searchKey(s.name).includes(query)).slice(0, 4);
    const regionalStations = !transit ? [] : ((view.regional || {}).stations || []).filter((s) => searchKey(s.name).includes(query)).slice(0, 3);
    const routes = !transit ? [] : [...view.surfaceRoutes.values()].filter((r) => r.short_name === query || searchKey(`${r.short_name} ${r.long_name}`).startsWith(query)).slice(0, 3);
    const stops = !transit || query.length < 3 ? [] : [...view.surfaceStops.values()].filter((s) => s[1] === query || searchKey(s[2]).includes(query)).slice(0, 5);
    fill(
      results,
      stations.map((s) => el("li", {}, el("button", { type: "button", "data-station": s.key }, s.name, el("span", { class: "badges" }, s.lines.map((l) => badge(l, { link: false, small: true })))))),
      regionalStations.map((s) => el("li", {}, el("button", { type: "button", "data-regional-station": s.id }, s.name, el("span", { class: "badges" }, s.lines.map((code) => regionalPill(code, (view.regional.lines.find((l) => l.code === code) || {}).colour, { small: true })))))),
      routes.map((r) => el("li", {}, el("button", { type: "button", "data-route": r.route_id }, `${r.short_name} ${r.long_name}`, el("span", { class: `route-pill ${r.mode}` }, SURFACE_LABELS[r.mode])))),
      stops.map((s) => el("li", {}, el("button", { type: "button", "data-stop": s[0] }, s[2], el("span", { class: "muted small" }, s[1] ? `Stop ${s[1]}` : "")))),
    );
  });
  search.addEventListener("keydown", (event) => {
    const first = results.querySelector("button");
    if (event.key === "Enter" && first) first.click();
    if (event.key === "Escape") { search.value = ""; fill(results); }
  });
  page.addEventListener("input", (event) => {
    const input = event.target.closest("[data-plan-query]");
    if (!input || !view.plan) return;
    view.plan.query[input.dataset.planQuery] = input.value;
    suggestPlanPlaces(view, input.dataset.planQuery, input.value);
  });
  page.addEventListener("keydown", (event) => {
    const input = event.target.closest("[data-plan-query]");
    if (!input || event.key !== "Enter") return;
    event.preventDefault();
    const first = view.sheetBody.querySelector(`#plan-suggest-${input.dataset.planQuery} button`);
    if (first) first.click();
  });
  page.addEventListener("change", (event) => {
    if (!view.plan) return;
    if (event.target.matches("[data-plan-when]")) {
      view.plan.when = event.target.value;
      if (view.plan.when !== "now" && !view.plan.at) {
        const local = new Date(Date.now() - new Date().getTimezoneOffset() * 60000);
        view.plan.at = local.toISOString().slice(0, 16);
      }
    } else if (event.target.matches("[data-plan-at]")) {
      view.plan.at = event.target.value;
    } else if (event.target.matches("[data-plan-stepfree]")) {
      view.plan.stepFree = event.target.checked;
      savePlanPrefs(view.plan);
    } else return;
    if (view.plan.from && view.plan.to) runPlan(view);
    else openSheet(view, "plan");
  });
  page.addEventListener("click", (event) => {
    if (event.target.closest("[data-safety]")) return view.setSafetyOpen(safetyPanelEl.hidden);
    const guideAction = event.target.closest("[data-guide], [data-guide-end], [data-guide-recenter], [data-guide-replan]");
    if (guideAction) {
      const d = guideAction.dataset;
      if (d.guide) startGuidance(view, d.guide);
      else if (d.guideEnd) stopGuidance(view);
      else if (d.guideRecenter && view.guide) {
        view.guide.follow = true;
        if (view.guide.fix) onGuideFix(view, view.guide, view.guide.fix);
      } else if (d.guideReplan && view.guide?.fix) {
        const fix = view.guide.fix;
        stopGuidance(view, { keepPlan: true });
        view.plan.from = { coord: [fix.lon, fix.lat], name: "Your location" };
        runPlan(view);
      }
      return;
    }
    const choose = event.target.closest("[data-plan-choose]");
    if (choose && view.plan && view.suggestions) {
      const { key, items } = view.suggestions;
      const item = items[Number(choose.dataset.planChoose)];
      view.plan.query[key] = null;
      view.suggestions = null;
      return setPlanEnd(view, key, { coord: item.coord, name: item.name });
    }
    const modeChip = event.target.closest("[data-plan-mode]");
    if (modeChip && view.plan) {
      const mode = modeChip.dataset.planMode;
      view.plan.modes = view.plan.modes.includes(mode) ? view.plan.modes.filter((m) => m !== mode) : [...view.plan.modes, mode];
      savePlanPrefs(view.plan);
      return view.plan.from && view.plan.to ? runPlan(view) : openSheet(view, "plan");
    }
    const agendaHit = event.target.closest("[data-agenda]");
    if (agendaHit) {
      const e = todaysEvents(view).find((x) => x.id === agendaHit.dataset.agenda);
      if (e && e.lat != null) flyTo(view, [e.lon, e.lat], 15);
      return openSheet(view, "agenda", agendaHit.dataset.agenda);
    }
    const foodHit = event.target.closest("[data-food]");
    if (foodHit && view.foodResults) {
      const item = view.foodResults[Number(foodHit.dataset.food)];
      search.value = "";
      fill(results);
      flyTo(view, item.coord, 17);
      return openSheet(view, "food", item.id);
    }
    const placeHit = event.target.closest("[data-place]");
    if (placeHit && view.placeResults) {
      const item = view.placeResults[Number(placeHit.dataset.place)];
      search.value = "";
      fill(results);
      flyTo(view, item.coord, 16.5);
      return openSheet(view, "place", Number(placeHit.dataset.place));
    }
    const planAction = event.target.closest("[data-plan-pick], [data-plan-me], [data-plan-swap], [data-plan-trip], [data-plan-set]");
    if (planAction) {
      const d = planAction.dataset;
      if (d.planSet) {
        view.plan = view.plan || newPlan();
        return setPlanEnd(view, d.planSet, { coord: d.planCoord.split(",").map(Number), name: d.planName });
      }
      if (d.planPick) view.plan.pick = view.plan.pick === d.planPick ? null : d.planPick;
      else if (d.planMe) return planFromMe(view);
      else if (d.planSwap) {
        [view.plan.from, view.plan.to] = [view.plan.to, view.plan.from];
        view.plan.query = { from: null, to: null };
        if (view.plan.from && view.plan.to) return runPlan(view);
        drawPlan(view);
      } else if (d.planTrip) {
        view.plan.chosen = Number(d.planTrip);
        drawPlan(view);
        fitPlan(view);
      }
      return openSheet(view, "plan");
    }
    const entrance = event.target.closest("[data-entrance]");
    if (entrance) {
      const [key, eid] = entrance.dataset.entrance.split("|");
      const e = (view.data.stations.find((x) => x.key === key)?.entrances || []).find((x) => x.id === eid);
      if (e) flyTo(view, e.point, 17);
      return openSheet(view, "entrance", entrance.dataset.entrance);
    }
    const station = event.target.closest("[data-station]");
    const dock = event.target.closest("[data-dock]");
    const stop = event.target.closest("[data-stop]");
    const route = event.target.closest("[data-route]");
    const regionalStation = event.target.closest("[data-regional-station]");
    const cityEvent = event.target.closest("[data-event]");
    if (cityEvent) {
      const e = view.events.events.find((x) => x.event_id === cityEvent.dataset.event);
      flyTo(view, [e.lon, e.lat], 15.5);
      return openSheet(view, "event", e.event_id);
    }
    if (stop || route || regionalStation) {
      search.value = "";
      fill(results);
    }
    if (regionalStation) {
      const s = view.regional.stations.find((x) => x.id === regionalStation.dataset.regionalStation);
      if (!mapState.layers.regional) { mapState.layers.regional = true; applyLayerToggles(view.map); renderChips(); }
      flyTo(view, [s.lon, s.lat], 13);
      openSheet(view, "regional-station", s.id);
    } else if (stop) {
      const s = view.surfaceStops.get(stop.dataset.stop);
      if (s) flyTo(view, [s[4], s[3]], 16.5);
      openSheet(view, "stop", stop.dataset.stop);
    } else if (route) {
      if (!mapState.layers.buses) { mapState.layers.buses = true; applyLayerToggles(view.map); renderChips(); }
      showRoute(view, route.dataset.route);
    } else if (station) {
      const s = view.data.stations.find((x) => x.key === station.dataset.station);
      search.value = "";
      fill(results);
      flyTo(view, [s.lon, s.lat]);
      openSheet(view, "station", s.key);
    } else if (dock) {
      const d = view.data.bike_share.docks.find((x) => x.id === dock.dataset.dock);
      flyTo(view, [d.lon, d.lat], 16);
      openSheet(view, "dock", d.id);
    }
  });
  closeButton.addEventListener("click", () => {
    clearRoute(view);
    closeSheet(view);
  });
  locateButton.addEventListener("click", () => locate(view, locateButton));
  planButton.addEventListener("click", () => {
    view.plan = view.plan || newPlan();
    openSheet(view, "plan");
  });

  page.mount = () => {
    mapCleanup();
    document.body.classList.add("map-mode");
    const start = mapState.view || MAP_HOME;
    const map = new lib.Map({
      container, style: mapStyle(hasBasemap), center: start.center, zoom: start.zoom, minZoom: 8, maxZoom: 18.5,
      maxBounds: MAP_BOUNDS, attributionControl: false, dragRotate: false, pitchWithRotate: false,
      // Labels appear without a fade: the fade kept the map repainting for 200 ms after
      // every vehicle redraw, which with moving vehicles meant without pause.
      fadeDuration: 0,
      // Tiles are kept for 3 zoom levels around the current one rather than 5: every
      // source keeps its own, and the map's memory went past 700 MB on a large screen.
      maxTileCacheZoomLevels: 3,
      // The canvas and its buffers grow with the square of the pixel ratio; past 2 (most
      // phones are 3) the extra sharpness is hard to see but uses 2.25 times the memory.
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    });
    map.touchZoomRotate.disableRotation();
    map.addControl(new lib.NavigationControl({ showCompass: false }), "bottom-right");
    map.addControl(new lib.AttributionControl({ compact: true, customAttribution: "Data: TTC, Bike Share Toronto, City of Toronto and Toronto Parking Authority (OGL – Toronto); regional rail data provided with the permission of Metrolinx; Brampton Transit data: City of Brampton (CC BY 4.0); MiWay data: City of Mississauga Terms of Use; contains public transit Information made available under YRT's Open Data Licence" }), "bottom-left");
    view.map = map;
    activeMap = view;
    renderChips();
    map.on("zoomend", () => updateDockKey(view));
    map.on("load", () => {
      addOverlayLayers(map, view.data);
      addSurfaceLayers(map);
      addRegionalLayers(map);
      addRoadLayers(map);
      addLaneLayers(view);
      addOsmLayers(view);
      addEventLayers(view);
      addFoodLayers(view);
      addCityLayers(view);
      addWeatherLayers(view);
      addStreetLayers(view);
      addPlanLayers(view);
      addGuideLayers(view);
      // Panning by hand stops the camera following the traveller until Recenter.
      map.on("dragstart", () => {
        if (view.guide && view.guide.follow) {
          view.guide.follow = false;
          renderGuidance(view);
        }
      });
      api("/api/plan/status").then((status) => {
        if (activeMap !== view || !status.available) return;
        view.planner = status;
        planButton.hidden = false;
        // "Get there" from the Events page: plan a trip to the venue.
        const trip = mapState.pendingTrip;
        if (trip) {
          mapState.pendingTrip = null;
          map.jumpTo({ center: trip.coord, zoom: Math.max(map.getZoom(), 14) });
          view.plan = newPlan();
          setPlanEnd(view, "to", trip);
        }
      }).catch(() => { /* No planner: the map works without directions. */ });
      applyLayerToggles(map);
      refreshRoads(view);
      Promise.all([api("/api/regional"), api("/api/regional/trains")]).then(([network, trains]) => {
        if (activeMap !== view) return;
        view.regional = network;
        view.regionalTrains = trains;
        const { lines: regionalLines, stations: regionalStations } = regionalFeatures(network);
        map.getSource("regional-lines").setData(regionalLines);
        map.getSource("regional-stations").setData(regionalStations);
        newPositions(view);
      }).catch(() => { /* The rest of the map works without regional trains. */ });
      view.glide = newGlide();
      moveVehicles(view);
      animateVehicles(view);
      // The stop list is ~190 KB compressed, so it loads after the map is on screen.
      api("/api/surface").then((surface) => {
        if (activeMap !== view) return;
        view.surfaceRoutes = new Map(surface.routes.map((r) => [r.route_id, r]));
        view.surfaceStops = new Map(surface.stops.map((s) => [s[0], s]));
        map.getSource("bus-stops").setData(stopFeatures(surface));
      }).catch(() => fill(status, el("span", { class: "warn" }, "Buses and streetcars are unavailable right now")));
      view.ready = true;
      loadShownLayers(view);
      fill(status, [el("span", { class: "live-dot", "aria-hidden": "true" }), `Live · ${timeFmt.format(new Date())}`]);
      for (const layer of ["incidents", "cameras", "collisions", "traffic-line", "hoods-fill", "stations", "docks", "dock-icon", "trains", "vehicles", "vehicle-icon", "bus-stops", "regional-trains", "regional-stations", "road-work-line", "road-closure-line", "road-closure-point", "road-icons", "road-icons-point", "lanes", "lanes-trail", "events", "eats", "eats-notable", "eats-cluster", "food-other", "rec", "beaches", "patios", "agenda", "aqhi-dot", "outages", "entrances", "parking", "parking-entrances", "bike-parking"]) {
        map.on("mouseenter", layer, () => { map.getCanvas().style.cursor = "pointer"; });
        map.on("mouseleave", layer, () => { map.getCanvas().style.cursor = ""; });
      }
      map.on("click", (event) => {
        if (view.guide) return;
        if (view.plan && view.plan.pick && view.selected && view.selected.kind === "plan") {
          return setPlanEnd(view, view.plan.pick, planPlace(view, [event.lngLat.lng, event.lngLat.lat]));
        }
        // A finger-sized box, so small stops and vehicles are easy to hit.
        const box = [[event.point.x - 8, event.point.y - 8], [event.point.x + 8, event.point.y + 8]];
        const layers = ["incidents", "cameras", "collisions", "trains", "trains-dot", "regional-trains", "events", "agenda", "rec", "beaches", "patios", "aqhi-dot", "eats-notable", "eats", "eats-cluster", "food-other", "entrances", "stations", "outages", "parking-entrances", "parking", "bike-parking", "regional-stations", "vehicle-icon", "vehicles", "bus-stops", "dock-icon", "docks", "road-icons", "road-icons-point", "road-work-line", "road-closure-line", "road-closure-point", "lanes", "lanes-trail", "traffic-line", "hoods-fill"].filter((l) => map.getLayer(l) && map.getLayoutProperty(l, "visibility") !== "none");
        const hit = map.queryRenderedFeatures(box, { layers });
        if (!hit.length) {
          clearRoute(view);
          return closeSheet(view);
        }
        const f = hit.sort((a, b) => layers.indexOf(a.layer.id) - layers.indexOf(b.layer.id))[0];
        if (f.layer.id === "stations") openSheet(view, "station", f.properties.key);
        else if (f.layer.id === "docks" || f.layer.id === "dock-icon") openSheet(view, "dock", f.properties.id);
        else if (f.layer.id === "outages") openSheet(view, "station", f.properties.key);
        else if (f.layer.id === "entrances") openSheet(view, "entrance", f.properties.id);
        else if (f.layer.id === "parking") openSheet(view, "parking", f.properties.id);
        else if (f.layer.id === "parking-entrances") openSheet(view, "parking", f.properties.lot);
        else if (f.layer.id === "bike-parking") openSheet(view, "rack", f.properties.id);
        else if (f.layer.id === "bus-stops") openSheet(view, "stop", f.properties.id);
        else if (f.layer.id === "regional-trains") openSheet(view, "regional-train", f.properties.id);
        else if (f.layer.id === "regional-stations") openSheet(view, "regional-station", f.properties.id);
        else if (f.layer.id.startsWith("road-")) openSheet(view, "road", f.properties.id);
        else if (f.layer.id.startsWith("lanes")) openSheet(view, "lane", f);
        else if (f.layer.id === "events") openSheet(view, "event", f.properties.id);
        else if (f.layer.id === "food-other") openSheet(view, "food", f.properties.id);
        else if (f.layer.id === "rec") openSheet(view, "rec", f.properties.id);
        else if (f.layer.id === "aqhi-dot") openSheet(view, "weather");
        else if (f.layer.id === "incidents") openSheet(view, "incident", f.properties.id);
        else if (f.layer.id === "cameras") openSheet(view, "camera", f.properties.id);
        else if (f.layer.id === "collisions") openSheet(view, "collision", f.properties.id);
        else if (f.layer.id === "traffic-line") openSheet(view, "segment", f.properties.id);
        else if (f.layer.id === "hoods-fill") openSheet(view, "hood", f.properties.id);
        else if (f.layer.id === "beaches") openSheet(view, "beach", f.properties.id);
        else if (f.layer.id === "patios") openSheet(view, "patio", f.properties.id);
        else if (f.layer.id === "agenda") openSheet(view, "agenda", f.properties.id);
        else if (f.layer.id === "eats" || f.layer.id === "eats-notable") f.properties.pid ? openSheet(view, "food", f.properties.pid) : openSheet(view, "eat", f.properties.id);
        else if (f.layer.id === "eats-cluster") {
          map.getSource("eats").getClusterExpansionZoom(f.properties.cluster_id)
            .then((zoom) => map.easeTo({ center: f.geometry.coordinates, zoom: zoom + 0.3, duration: reduceMotion() ? 0 : 500 }))
            .catch(() => {});
        }
        else if (f.layer.id === "vehicles" || f.layer.id === "vehicle-icon") openSheet(view, "vehicle", f.properties.id);
        else openSheet(view, "train", f.properties.id);
      });
      if (focusKey) {
        const s = view.data.stations.find((x) => x.key === focusKey);
        if (s) {
          map.jumpTo({ center: [s.lon, s.lat], zoom: MAP_FOCUS_ZOOM });
          openSheet(view, "station", s.key);
        }
      }
      pulseMe(view);
      // Compact attribution opens expanded on narrow screens; start it collapsed.
      container.querySelector(".maplibregl-ctrl-attrib")?.classList.remove("maplibregl-compact-show");
    });
    view.timers.push(setInterval(() => refreshTrains(view), TRAIN_REFRESH_MS));
    view.timers.push(setInterval(() => refreshNetwork(view), BIKES_REFRESH_MS));
  };
  return page;
}
