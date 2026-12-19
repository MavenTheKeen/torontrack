"use strict";
// The map: its style, layers and the panels of each map mode.
// One of the site's scripts, loaded in order by index.html; they share one scope.

// Map: a self-hosted street basemap (transit map-tiles; docs/map.md) with subway lines,
// estimated train positions, stations, elevator outages and every Bike Share dock.
// MapLibre and the tile reader load only when the map is opened. The visitor's location
// is used only in this page to find what is nearest; it is never sent anywhere.
const MAP_HOME = { center: [-79.385, 43.6585], zoom: 12.3 };
const MAP_FOCUS_ZOOM = 15;
// Wide enough for the regional rail network: Stratford and Kitchener to Oshawa, Niagara
// Falls to Barrie. Streets outside Toronto are in the map at regional detail only.
const MAP_BOUNDS = [[-81.2, 42.95], [-78.45, 44.55]];
const TRAIN_REFRESH_MS = 10000; // The collector polls trains and vehicles every 10 s.
// Trains and vehicles move between refreshes (motion.js). Each redraw sends them all to
// the map's worker, which re-indexes them, so they are redrawn only as often as the
// fastest of them (about 90 km/h) can move one pixel: every 70 ms at zoom 15, 280 ms at
// zoom 13. Redrawing on every frame repeated the same picture up to 60 times a second.
const MOTION_SPEED_MPS = 25;
const MOTION_MIN_MS = 16;
const MOTION_MAX_MS = 1000;
// While the map is being dragged, vehicles already sit on it; redraws only add those
// coming into view, so this often is enough.
const MOTION_PANNING_MS = 200;
const MOTION_STILL_MS = 5000; // With reduced motion.
// Sources of fixed points (stops, stations, docks) are cut into tiles up to this zoom and
// scaled up beyond it, which places a point exactly; finer tiles only used memory. Point
// sources also have no tile buffer: a point lies in one tile, so copies of those near an
// edge in the neighbouring tiles were never drawn.
const POINTS_MAXZOOM = 14;
const BIKES_REFRESH_MS = 120000; // Bike Share data changes every 15 minutes.
const WALK_METRES_PER_MIN = 80;
const TRAIN_OFFSET_M = 28; // Each direction sits a little to its own side of the line.
const MAP_MODES = { bikes: "Bikes", docks: "Docks" };
const DIRECTION_SIDE = { 0: 1, 1: -1 };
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
// Buses and streetcars. TTC's subway lines own yellow, green and purple and the site's
// brand is raspberry, so TTC buses take blue and streetcars crimson, and neighbouring
// agencies' buses (mode = agency key, transit.agencies) teal and indigo. All are always
// labelled, never told apart by colour alone.
const SURFACE_COLOURS = { bus: "#2563eb", streetcar: "#e11d48", br: "#0f766e", mi: "#4f46e5", yr: "#a21caf" };
const SURFACE_LABELS = { bus: "Bus", streetcar: "Streetcar", br: "Brampton Transit bus", mi: "MiWay bus", yr: "York Region Transit bus" };
const surfaceGlyph = (mode) => (mode === "streetcar" ? "streetcar" : "bus");
// A route's number as shown: agencies' route IDs carry their prefix ("br:511").
const routeName = (view, id) => (view.surfaceRoutes && view.surfaceRoutes.get(id)?.short_name) || String(id).replace(/^[a-z]{2}:/, "");
const OCCUPANCY = {
  EMPTY: "Empty", MANY_SEATS_AVAILABLE: "Many seats free", FEW_SEATS_AVAILABLE: "Few seats free",
  STANDING_ROOM_ONLY: "Standing room only", CRUSHED_STANDING_ROOM_ONLY: "Very crowded", FULL: "Full",
  NOT_ACCEPTING_PASSENGERS: "Not taking passengers",
};
let maplibre = null;
let activeMap = null; // { map, timers, watch, data, trains, ... } while the map page is open.

function fill(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
}

function ordinal(n) {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th";
  return `${n}${suffix}`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = el("script", { src });
    script.addEventListener("load", resolve);
    script.addEventListener("error", () => reject(new Error(`Could not load ${src}`)));
    document.head.append(script);
  });
}

async function loadMapLibrary() {
  if (maplibre) return maplibre;
  document.head.append(el("link", { rel: "stylesheet", href: "/static/vendor/maplibre-gl/maplibre-gl.css" }));
  const [lib] = await Promise.all([import("/static/vendor/maplibre-gl/maplibre-gl.mjs"), loadScript("/static/vendor/pmtiles/pmtiles.js")]);
  const protocol = new window.pmtiles.Protocol();
  lib.addProtocol("pmtiles", protocol.tile);
  maplibre = lib;
  return lib;
}

// The theme chosen on the site, or the device's (theme.js keeps <html data-theme> current).
const prefersDark = () => document.documentElement.dataset.theme === "dark";
const reduceMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// Muted streets so the transit layers carry the colour. Layer names follow the Protomaps
// basemap schema (v4) that the extract uses.
function basemapColours(dark) {
  return dark
    ? { water: "#0f151c", land: "#15171c", park: "#15201c", building: "#1c1f25", road: "#272b33", major: "#2f343d", highway: "#3a3f49", casing: "#0e1014", label: "#a6aab3", halo: "#14161b", rail: "#3e4450" }
    : { water: "#c6d4e8", land: "#eef1f6", park: "#d6e8e1", building: "#e1e6ee", road: "#ffffff", major: "#ffffff", highway: "#fbfcfd", casing: "#cfd5e1", label: "#4c5775", halo: "#f3f5f8", rail: "#a5aec2" };
}

function mapStyle(hasBasemap) {
  const c = basemapColours(prefersDark());
  const name = ["coalesce", ["get", "name:en"], ["get", "name"]];
  const width = (stops) => ["interpolate", ["exponential", 1.6], ["zoom"], ...stops];
  const roadKinds = { highway: "highway", major: "major_road", minor: "minor_road" };
  const basemap = hasBasemap
    ? [
        { id: "earth", type: "fill", source: "basemap", "source-layer": "earth", paint: { "fill-color": c.land } },
        { id: "park", type: "fill", source: "basemap", "source-layer": "landuse", filter: ["in", ["get", "kind"], ["literal", ["park", "wood", "forest", "grass", "golf_course", "nature_reserve", "cemetery", "garden", "playground", "recreation_ground", "village_green"]]], paint: { "fill-color": c.park } },
        { id: "water", type: "fill", source: "basemap", "source-layer": "water", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": c.water } },
        { id: "waterway", type: "line", source: "basemap", "source-layer": "water", filter: ["==", ["geometry-type"], "LineString"], paint: { "line-color": c.water, "line-width": width([10, 0.5, 16, 3]) } },
        { id: "buildings", type: "fill", source: "basemap", "source-layer": "buildings", minzoom: 14, paint: { "fill-color": c.building, "fill-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 15.5, 1] } },
        { id: "rail", type: "line", source: "basemap", "source-layer": "roads", filter: ["==", ["get", "kind"], "rail"], minzoom: 11, paint: { "line-color": c.rail, "line-width": 1, "line-dasharray": [3, 3] } },
        { id: "road-casing", type: "line", source: "basemap", "source-layer": "roads", filter: ["in", ["get", "kind"], ["literal", [roadKinds.highway, roadKinds.major]]], minzoom: 11, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.casing, "line-width": width([11, 1.5, 18, 22]) } },
        { id: "road-minor", type: "line", source: "basemap", "source-layer": "roads", filter: ["==", ["get", "kind"], roadKinds.minor], minzoom: 12.5, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.road, "line-width": width([12.5, 0.5, 18, 12]) } },
        { id: "road-path", type: "line", source: "basemap", "source-layer": "roads", filter: ["==", ["get", "kind"], "path"], minzoom: 15, paint: { "line-color": c.road, "line-width": width([15, 0.5, 18, 2]), "line-dasharray": [2, 1.5] } },
        { id: "road-major", type: "line", source: "basemap", "source-layer": "roads", filter: ["==", ["get", "kind"], roadKinds.major], minzoom: 10, layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.major, "line-width": width([10, 0.6, 18, 18]) } },
        { id: "road-highway", type: "line", source: "basemap", "source-layer": "roads", filter: ["==", ["get", "kind"], roadKinds.highway], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.highway, "line-width": width([8, 0.8, 18, 20]) } },
        { id: "road-label", type: "symbol", source: "basemap", "source-layer": "roads", filter: ["in", ["get", "kind"], ["literal", [roadKinds.major, roadKinds.minor]]], minzoom: 14, layout: { "symbol-placement": "line", "text-field": name, "text-font": ["Noto Sans Regular"], "text-size": 11, "text-letter-spacing": 0.02 }, paint: { "text-color": c.label, "text-halo-color": c.halo, "text-halo-width": 1.5 } },
        { id: "place-label", type: "symbol", source: "basemap", "source-layer": "places", filter: ["in", ["get", "kind"], ["literal", ["neighbourhood", "macrohood", "locality"]]], minzoom: 11, maxzoom: 15.5, layout: { "text-field": name, "text-font": ["Noto Sans Medium"], "text-size": ["interpolate", ["linear"], ["zoom"], 11, 10, 15, 13], "text-transform": "uppercase", "text-letter-spacing": 0.08, "text-max-width": 8 }, paint: { "text-color": c.label, "text-halo-color": c.halo, "text-halo-width": 1.5, "text-opacity": 0.75 } },
      ]
    : [];
  return {
    version: 8,
    glyphs: `${location.origin}/static/map/fonts/{fontstack}/{range}.pbf`,
    sources: hasBasemap
      ? { basemap: { type: "vector", url: `pmtiles://${location.origin}/map-data/toronto.pmtiles`, attribution: "© OpenStreetMap contributors · Protomaps" } }
      : {},
    layers: [{ id: "background", type: "background", paint: { "background-color": hasBasemap ? c.water : c.land } }, ...basemap],
  };
}

function metres(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad;
  const dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function walkText(m) {
  const minutes = Math.max(1, Math.round(m / WALK_METRES_PER_MIN));
  return `${m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`} · ${minutes} min walk`;
}

function dockCount(dock, mode) {
  return mode === "bikes" ? dock.bikes : dock.docks;
}

function dockLevel(dock, mode) {
  if (!dock.current) return "unknown";
  const n = dockCount(dock, mode);
  return n === 0 ? "none" : n <= 2 ? "few" : "ok";
}

// Each line's track (from /api/map): its GTFS shape where the feed has one, else straight
// lines between its stations, with how far along it each station lies. A train's position
// is a fractional index into its line's stations (2.5 is halfway from the third station
// to the fourth), placed by distance along the track between those two stations.
const lineTracks = new Map();

function subwayTrack(line) {
  const coords = line.path.map(([lat, lon]) => [lon, lat]);
  const cum = [0];
  for (let k = 1; k < coords.length; k++) {
    const [a, b] = [coords[k - 1], coords[k]];
    cum.push(cum[k - 1] + Math.hypot((b[0] - a[0]) * 111320 * Math.cos((a[1] * Math.PI) / 180), (b[1] - a[1]) * 110540));
  }
  return { coords, cum, stops: line.station_measures || null };
}

function subwayMeasure(track, position) {
  const n = track.stops.length;
  const p = Math.max(0, Math.min(n - 1, position));
  const i = Math.min(n - 2, Math.floor(p));
  return n === 1 ? track.stops[0] : track.stops[i] + (track.stops[i + 1] - track.stops[i]) * (p - i);
}

function subwayPoint(track, m) {
  const { coords, cum } = track;
  if (m <= 0) return coords[0];
  if (m >= cum[cum.length - 1]) return coords[coords.length - 1];
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= m) lo = mid;
    else hi = mid;
  }
  const f = cum[hi] > cum[lo] ? (m - cum[lo]) / (cum[hi] - cum[lo]) : 0;
  return [coords[lo][0] + (coords[hi][0] - coords[lo][0]) * f, coords[lo][1] + (coords[hi][1] - coords[lo][1]) * f];
}

function subwaySlice(track, from, to) {
  const inside = track.coords.filter((_, k) => track.cum[k] > from && track.cum[k] < to);
  return [subwayPoint(track, from), ...inside, subwayPoint(track, to)];
}

function trainPoint(line, train, coords) {
  const track = lineTracks.get(line.id);
  let lon, lat, dx, dy;
  if (track && track.stops && track.stops.length === line.stations.length) {
    const m = subwayMeasure(track, train.position);
    [lon, lat] = subwayPoint(track, m);
    const ahead = subwayPoint(track, m + 15), behind = subwayPoint(track, m - 15);
    dx = (ahead[0] - behind[0]) * Math.cos((lat * Math.PI) / 180);
    dy = ahead[1] - behind[1];
  } else {
    // Before the map's own data has arrived: straight between the two stations.
    const keys = line.stations;
    const i = Math.max(0, Math.min(keys.length - 1, Math.floor(train.position)));
    const a = coords.get(keys[i]), b = coords.get(keys[Math.min(keys.length - 1, i + 1)]);
    if (!a || !b) return null;
    const f = Math.max(0, Math.min(1, train.position - i));
    [lon, lat] = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    dx = (b[0] - a[0]) * Math.cos((lat * Math.PI) / 180);
    dy = b[1] - a[1];
  }
  const len = Math.hypot(dx, dy) || 1;
  const side = DIRECTION_SIDE[train.direction_id] * TRAIN_OFFSET_M / 111320;
  return [lon + (-dy / len) * side / Math.cos((lat * Math.PI) / 180), lat + (dx / len) * side];
}

function featureCollection(features) {
  return { type: "FeatureCollection", features };
}

function point(coord, properties) {
  return { type: "Feature", geometry: { type: "Point", coordinates: coord }, properties };
}

function circlePolygon(center, radiusM) {
  const ring = [];
  for (let k = 0; k <= 48; k++) {
    const angle = (k / 48) * 2 * Math.PI;
    ring.push([
      center[0] + (radiusM * Math.cos(angle)) / (111320 * Math.cos((center[1] * Math.PI) / 180)),
      center[1] + (radiusM * Math.sin(angle)) / 111320,
    ]);
  }
  return { type: "Feature", geometry: { type: "Polygon", coordinates: [ring] }, properties: {} };
}

function networkFeatures(data) {
  const lines = featureCollection(
    data.lines.map((l) => ({ type: "Feature", properties: { id: l.id, color: l.color || "#777" }, geometry: { type: "LineString", coordinates: l.path.map(([lat, lon]) => [lon, lat]) } })),
  );
  lineTracks.clear();
  for (const l of data.lines) lineTracks.set(l.id, subwayTrack(l));
  const terminals = new Set(data.lines.flatMap((l) => (l.stations || []).length ? [l.stations[0], l.stations[l.stations.length - 1]] : []));
  const stations = featureCollection(
    data.stations.map((s) =>
      point([s.lon, s.lat], { key: s.key, name: s.name, major: s.lines.length > 1 || terminals.has(s.key), outages: s.outages.length }),
    ),
  );
  const entrances = featureCollection(
    data.stations.flatMap((s) => (s.entrances || []).map((e) => point(e.point, { id: `${s.key}|${e.id}`, name: e.name, step_free: e.step_free }))),
  );
  return { lines, stations, entrances, disruptions: disruptionFeatures(data) };
}

// Stretches of line under an active TTC service alert (from /api/map), drawn as a band
// of the status colour around the line; a stretch at one station runs halfway to each
// neighbour. They follow the line's track.
const DISRUPTION_COLOURS = { no_service: "#d7263d", reduced_service: "#f5a300", delays: "#f5a300", modified_service: "#f5a300" };

function disruptionFeatures(data) {
  return featureCollection(
    data.lines.flatMap((l) => {
      const track = subwayTrack(l);
      if (!track.stops) return [];
      return (l.disruptions || []).map((d) => {
        const last = track.stops.length - 1;
        const from = subwayMeasure(track, d.from === d.to ? Math.max(0, d.from - 0.5) : d.from);
        const to = subwayMeasure(track, d.from === d.to ? Math.min(last, d.to + 0.5) : d.to);
        return { type: "Feature", geometry: { type: "LineString", coordinates: subwaySlice(track, from, to) }, properties: { line: l.id, status: d.status } };
      });
    }),
  );
}

function dockFeatures(data, mode) {
  return featureCollection(
    data.bike_share.docks.map((d) => {
      const count = dockCount(d, mode);
      return point([d.lon, d.lat], { id: d.id, level: dockLevel(d, mode), label: count === null || count === undefined ? "" : String(count) });
    }),
  );
}

function trainFeatures(trains, coords, nowMs = Date.now()) {
  const features = [];
  for (const line of trains.lines) {
    for (const t of line.trains) {
      const at = trainPoint(line, { ...t, position: trainPosition(t, nowMs) }, coords);
      if (at) features.push(point(at, { id: `${line.id}:${t.train_id}`, line: line.id, at_station: t.at_station }));
    }
  }
  return features;
}

// Pairs of buses or streetcars running bunched now (surface.bunched): vehicle id -> the
// pair it is in.
const BUNCH_COLOUR = "#f08a3c";

function bunchedBy(data) {
  const out = new Map();
  for (const pair of data.bunched || []) for (const id of pair.vehicles) out.set(id, pair);
  return out;
}

function vehicleRecords(data) {
  const i = Object.fromEntries(data.fields.map((f, k) => [f, k]));
  return data.vehicles.map((v) => ({
    id: v[i.id], route: v[i.route], mode: v[i.mode], lon: v[i.lon], lat: v[i.lat], bearing: v[i.bearing], towards: v[i.towards] || "",
    occupancy: v[i.occupancy] || "", reported: v[i.reported], stopped: v[i.stopped], pattern: v[i.pattern], position: v[i.position], pace: v[i.pace],
  }));
}

// Draws every train and vehicle where motion.js estimates it is now. Only those in or near
// the view are sent to the map, which keeps a redraw cheap enough for every frame.
function moveVehicles(view) {
  const map = view.map;
  if (!map || activeMap !== view || !view.glide) return;
  const now = Date.now();
  const still = reduceMotion();
  const b = map.getBounds();
  // Vehicles a little beyond the edges are drawn too, so a short pan finds them there.
  const padLon = (b.getEast() - b.getWest()) * 0.5;
  const padLat = (b.getNorth() - b.getSouth()) * 0.5;
  const inView = (f) => {
    const [lon, lat] = f.geometry.coordinates;
    return lon > b.getWest() - padLon && lon < b.getEast() + padLon && lat > b.getSouth() - padLat && lat < b.getNorth() + padLat;
  };
  const place = (id, coord) => (still ? coord : glide(view.glide, id, coord, now));
  // Layers hidden at this zoom are not moved; a train shown again starts afresh (glide).
  const zoom = map.getZoom();
  const source = map.getSource("moving");
  if (!source) return;
  const moving = [];
  if (view.trains && shownAt("trains", zoom)) {
    view.trainFeatures = trainFeatures(view.trains, view.coords, now).map((f) => point(place(f.properties.id, f.geometry.coordinates), { ...f.properties, moving: "train" }));
    moving.push(...view.trainFeatures);
  }
  if (view.vehicles && shownAt("vehicles", zoom)) {
    // Only vehicles near the view are estimated each frame; one coming into view starts
    // afresh (motion.js glide), so it does not catch up on its time off screen.
    const near = (v) => v.lon > b.getWest() - 1.5 * padLon && v.lon < b.getEast() + 1.5 * padLon && v.lat > b.getSouth() - 1.5 * padLat && v.lat < b.getNorth() + 1.5 * padLat;
    view.vehicleFeatures = view.vehicles.filter(near).map((v) => {
      const at = vehiclePlace(v, view.patterns && view.patterns.get(v.pattern), now);
      const heading = at.bearing !== null && at.bearing !== undefined;
      const coord = place(`v:${v.id}`, at.coord);
      const bearing = heading && !still ? turn(view.glide, `v:${v.id}`, at.bearing, now) : at.bearing;
      // Only what the map's layers draw; the vehicle panel reads the rest from view.vehicles.
      return point(coord, { id: v.id, route: v.route, label: routeName(view, v.route), mode: v.mode, bearing: heading ? bearing : 0, heading, fade: at.fade, moving: "vehicle", bunched: Boolean(view.bunched && view.bunched.has(v.id)) });
    });
    moving.push(...view.vehicleFeatures.filter(inView));
  }
  if (view.regionalTrains && shownAt("regional", zoom)) {
    view.regionalTrainFeatures = view.regionalTrains.trains.map((t) => point(place(`r:${t.id}`, trackPoint(t.track, now) || [t.lon, t.lat]), { id: t.id, line: t.line, colour: t.colour || "#4b5563", moving: "regional" }));
    moving.push(...view.regionalTrainFeatures);
  }
  // One update for all three: separate sources each made the map render once more.
  source.setData(featureCollection(moving));
  if (!still) pruneGlide(view.glide, now);
}

// New data: vehicles glide from where they are drawn to their new estimates.
function newPositions(view) {
  if (!view.glide) return;
  view.glide.seq += 1;
  moveVehicles(view);
}

function stopFeatures(surface) {
  return featureCollection(surface.stops.map(([id, code, name, lat, lon, routes]) => point([lon, lat], { id, name, routes: routes.join(" ") })));
}

const DOCK_COLOURS = { ok: "#2bb39a", few: "#f08a3c", none: "#e8336d", unknown: "#9aa5bf" };
const DOCK_LEVEL_LABELS = { ok: "3 or more", few: "1 or 2", none: "None", unknown: "No recent report" };
const OUTAGE_COLOUR = "#ffc83d";
const ENTRANCE_COLOUR = "#57534e";
const STEP_FREE_COLOUR = "#0369a1";
const PARKING_COLOUR = "#4338ca";
const BIKE_PARKING_COLOUR = "#0f766e";
// Food premises by latest inspection result, in the order of /api/food's result codes.
const FOOD_LEVELS = ["pass", "conditional", "closed", "other"];
const FOOD_COLOURS = { pass: "#1f9a83", conditional: "#ffc83d", closed: "#e8336d", other: "#9aa5bf" };
const FOOD_LABELS = { pass: "Pass", conditional: "Conditional pass", closed: "Closed", other: "Other result" };
// The food map's places to eat, in the order of /api/food/places' kind codes. Each kind has
// its own icon and colour; amber and red are kept for failed inspections.
const EAT_KINDS = [
  { glyph: "food", label: "Restaurants", short: "Restaurants", one: "Restaurant", colour: "#2f6fb8" },
  { glyph: "cafe", label: "Cafés", short: "Cafés", one: "Café", colour: "#8a5a3c" },
  { glyph: "fastfood", label: "Fast food", short: "Fast food", one: "Fast food", colour: "#1f9a83" },
  { glyph: "drink", label: "Bars and pubs", short: "Bars", one: "Bar or pub", colour: "#1d2a52" },
  { glyph: "dessert", label: "Bakeries and desserts", short: "Sweets", one: "Bakery or dessert shop", colour: "#e8336d" },
];
const EAT_COLOUR = "#4c5775";
// Notable places (Wikidata): a yellow ring, drawn on top and never clustered.
const NOTABLE_COLOUR = "#ffc83d";

function mapCasing() {
  return prefersDark() ? "#14161b" : "#ffffff";
}

// Every icon the map draws, from icons.js. Subway trains take their line's colour.
function addMapIcons(map) {
  const ring = mapCasing();
  for (const [mode, colour] of Object.entries(SURFACE_COLOURS)) addBadge(map, `badge-${mode}`, surfaceGlyph(mode), colour, "#ffffff", ring);
  for (const l of lines) addBadge(map, `badge-train-${l.id}`, "subway", l.color || "#777", textOn(l.color || "#777777"), ring);
  addBadge(map, "badge-train", "subway", "#777777", "#ffffff", ring);
  for (const [level, colour] of Object.entries(DOCK_COLOURS)) addBadge(map, `badge-dock-${level}`, "bike", colour, "#ffffff", ring, { css: 24, glyph: 15 });
  addBadge(map, "badge-event-today", "event", EVENT_COLOUR, "#ffffff", ring, { css: 24, glyph: 14 });
  addBadge(map, "badge-event-week", "event", prefersDark() ? "#94a3b8" : EVENT_COLOUR, "#ffffff", ring, { css: 24, glyph: 14, hollow: true });
  addBadge(map, "badge-construction", "roadwork", ROAD_COLOURS.construction, "#141d3b", ring, { css: 24, glyph: 15 });
  addBadge(map, "badge-closure", "closure", ROAD_COLOURS.closure, "#ffffff", ring, { css: 24, glyph: 15 });
  addBadge(map, "badge-elevator", "elevator", OUTAGE_COLOUR, "#141d3b", ring, { css: 20, glyph: 13 });
  addBadge(map, "badge-entrance", "entrance", ENTRANCE_COLOUR, "#ffffff", ring, { css: 22, glyph: 14 });
  addBadge(map, "badge-entrance-free", "stepfree", STEP_FREE_COLOUR, "#ffffff", ring, { css: 22, glyph: 15 });
  addBadge(map, "badge-parking", "parking", PARKING_COLOUR, "#ffffff", ring, { css: 22, glyph: 14 });
  addBadge(map, "badge-parking-entrance", "entrance", PARKING_COLOUR, "#ffffff", ring, { css: 18, glyph: 12 });
  addBadge(map, "badge-rack", "rack", BIKE_PARKING_COLOUR, "#ffffff", ring, { css: 20, glyph: 13 });
  EAT_KINDS.forEach((k, i) => {
    addBadge(map, `badge-eat-${i}`, k.glyph, k.colour, "#ffffff", ring, { css: 22, glyph: 14 });
    addBadge(map, `badge-eat-${i}-conditional`, k.glyph, FOOD_COLOURS.conditional, "#141d3b", ring, { css: 24, glyph: 15 });
    addBadge(map, `badge-eat-${i}-closed`, k.glyph, FOOD_COLOURS.closed, "#ffffff", ring, { css: 24, glyph: 15 });
    addBadge(map, `badge-eat-${i}-notable`, k.glyph, k.colour, "#ffffff", ring, { css: 32, glyph: 16, halo: NOTABLE_COLOUR });
  });
  addBadge(map, "badge-agenda", "event", EVENT_COLOUR, "#ffffff", ring, { css: 22, glyph: 13 });
  addBadge(map, "badge-agenda-major", "event", EVENT_COLOUR, "#ffffff", ring, { css: 32, glyph: 17, halo: MAJOR_COLOUR });
  addBadge(map, "badge-patio", "patio", PATIO_COLOUR, "#ffffff", ring, { css: 22, glyph: 14 });
  for (const [state, colour] of Object.entries(BEACH_COLOURS)) addBadge(map, `badge-beach-${state}`, "beach", colour, "#ffffff", ring, { css: 26, glyph: 16, hollow: state === "off" });
  for (const [kind, colour] of Object.entries(REC_COLOURS)) {
    addBadge(map, `badge-rec-${kind}`, kind, colour, "#ffffff", ring, { css: 26, glyph: 16 });
    addBadge(map, `badge-rec-${kind}-now`, kind, colour, "#ffffff", ring, { css: 30, glyph: 17, halo: "#16a34a" });
    addBadge(map, `badge-rec-${kind}-done`, kind, colour, "#ffffff", ring, { css: 22, glyph: 13, hollow: true });
  }
  for (const level of FOOD_LEVELS) addBadge(map, `badge-food-${level}`, "food", FOOD_COLOURS[level], level === "conditional" ? "#141d3b" : "#ffffff", ring, { css: 20, glyph: 13 });
  addHeadingImage(map);
}

function addSurfaceLayers(map) {
  const c = prefersDark() ? { stop: "#1c1f25", stopStroke: "#8c8c8c", halo: "#14161b", casing: "#14161b" } : { stop: "#ffffff", stopStroke: "#4c5775", halo: "#ffffff", casing: "#ffffff" };
  const modeColour = ["match", ["get", "mode"], ...Object.entries(SURFACE_COLOURS).filter(([m]) => m !== "bus").flat(), SURFACE_COLOURS.bus];
  map.addSource("route-path", { type: "geojson", data: featureCollection([]) });
  map.addSource("bus-stops", { type: "geojson", data: featureCollection([]), maxzoom: POINTS_MAXZOOM, buffer: 0 });
  const before = "line-casing";
  map.addLayer({ id: "route-path-casing", type: "line", source: "route-path", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.casing, "line-width": ["interpolate", ["linear"], ["zoom"], 10, 5, 16, 11] } }, before);
  map.addLayer({ id: "route-path", type: "line", source: "route-path", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "colour"], "line-width": ["interpolate", ["linear"], ["zoom"], 10, 3, 16, 7], "line-opacity": 0.9 } }, before);
  map.addLayer({ id: "bus-stops", type: "circle", source: "bus-stops", minzoom: 15, paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 15, 2.5, 18, 6], "circle-color": c.stop, "circle-stroke-color": c.stopStroke, "circle-stroke-width": 1.4,
    "circle-opacity": ["interpolate", ["linear"], ["zoom"], 15, 0, 15.4, 1], "circle-stroke-opacity": ["interpolate", ["linear"], ["zoom"], 15, 0, 15.4, 1],
  } }, "outages");
  // A ring around buses and streetcars running bunched, under the vehicle itself.
  map.addLayer({ id: "vehicle-bunched", type: "circle", source: "moving", filter: ["all", ["==", ["get", "moving"], "vehicle"], ["get", "bunched"]], minzoom: 11, paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 5, 14, 10, 17, 18], "circle-color": "rgba(0,0,0,0)",
    "circle-stroke-color": BUNCH_COLOUR, "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 11, 1.5, 16, 3],
    "circle-stroke-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0, 11.5, ["get", "fade"]],
  } }, "outages");
  map.addLayer({ id: "vehicles", type: "circle", source: "moving", filter: ["==", ["get", "moving"], "vehicle"], minzoom: 11, maxzoom: 14, paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 11, 1.6, 14, 4], "circle-color": modeColour,
    "circle-stroke-color": c.casing, "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 11, 0.4, 14, 1.2],
    "circle-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0, 11.5, ["get", "fade"]], "circle-stroke-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0, 11.5, ["get", "fade"]],
  } }, "outages");
  const iconSize = ["interpolate", ["linear"], ["zoom"], 14, 0.75, 17, 1.05];
  map.addLayer({ id: "vehicle-heading", type: "symbol", source: "moving", minzoom: 14, filter: ["all", ["==", ["get", "moving"], "vehicle"], ["get", "heading"]], layout: {
    "icon-image": "heading", "icon-size": iconSize, "icon-rotate": ["get", "bearing"], "icon-rotation-alignment": "map",
    "icon-allow-overlap": true, "icon-ignore-placement": true,
  }, paint: { "icon-color": modeColour } }, "outages");
  map.addLayer({ id: "vehicle-icon", type: "symbol", source: "moving", filter: ["==", ["get", "moving"], "vehicle"], minzoom: 14, layout: {
    "icon-image": ["concat", "badge-", ["get", "mode"]], "icon-size": iconSize,
    "icon-allow-overlap": true, "icon-ignore-placement": true,
  }, paint: { "icon-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 14.3, ["get", "fade"]] } }, "outages");
  map.addLayer({ id: "vehicle-label", type: "symbol", source: "moving", filter: ["==", ["get", "moving"], "vehicle"], minzoom: 15, layout: {
    "text-field": ["get", "label"], "text-font": ["Noto Sans Medium"], "text-size": 11, "text-anchor": "left", "text-offset": [1.3, 0],
    "text-allow-overlap": false, "text-optional": true,
  }, paint: { "text-color": modeColour, "text-halo-color": c.halo, "text-halo-width": 1.8 } });
}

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

function routePill(view, routeId, { button = true } = {}) {
  const route = view.surfaceRoutes.get(routeId);
  const mode = route ? route.mode : "bus";
  const attrs = { class: `route-pill ${mode}`, title: route ? `${SURFACE_LABELS[mode]} ${route.short_name} ${route.long_name}` : routeId };
  return button ? el("button", { type: "button", ...attrs, "data-route": routeId }, route ? route.short_name : routeId) : el("span", attrs, route ? route.short_name : routeId);
}

async function showRoute(view, routeId) {
  try {
    const data = await api(`/api/routes/${encodeURIComponent(routeId)}`);
    const colour = SURFACE_COLOURS[data.route.mode] || SURFACE_COLOURS.bus;
    view.map.getSource("route-path").setData(featureCollection(data.patterns.map((p) => ({ type: "Feature", geometry: { type: "LineString", coordinates: p.path }, properties: { colour } }))));
    view.route = routeId;
    focusVehicles(view);
    const coords = data.patterns.flatMap((p) => p.path);
    if (coords.length) {
      const lons = coords.map((c) => c[0]);
      const lats = coords.map((c) => c[1]);
      view.map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: { top: 170, bottom: 260, left: 40, right: 40 }, duration: reduceMotion() ? 0 : 900, maxZoom: 15 });
    }
  } catch {
    /* The route stays unhighlighted; the panel still shows its details. */
  }
}

// While a route is shown, its own vehicles stay solid and the rest fade back.
function focusVehicles(view) {
  const map = view.map;
  // Vehicles whose report is old are faded too (fade, from motion.js).
  const strength = view.route ? ["*", ["case", ["==", ["get", "route"], view.route], 1, 0.18], ["get", "fade"]] : ["get", "fade"];
  if (map.getLayer("vehicles")) {
    map.setPaintProperty("vehicles", "circle-opacity", strength);
    map.setPaintProperty("vehicles", "circle-stroke-opacity", strength);
  }
  if (map.getLayer("vehicle-icon")) map.setPaintProperty("vehicle-icon", "icon-opacity", view.route ? strength : ["interpolate", ["linear"], ["zoom"], 13.5, 0, 14, ["get", "fade"]]);
  if (map.getLayer("vehicle-label")) map.setPaintProperty("vehicle-label", "text-opacity", strength);
}

function clearRoute(view) {
  view.route = null;
  focusVehicles(view);
  const source = view.map.getSource("route-path");
  if (source) source.setData(featureCollection([]));
}

function bunchNote(view, id) {
  const pair = view.bunched && view.bunched.get(id);
  if (!pair) return null;
  const other = pair.vehicles.find((x) => x !== id);
  const leading = pair.vehicles[0] === id;
  return el("p", { class: "warn" },
    `Bunched: ${leading ? "running just ahead of" : "running right behind"} vehicle ${other}, about ${durationText(pair.apart_seconds)} apart where the timetable has ${durationText(pair.scheduled_seconds)} between buses. `,
    el("span", { class: "muted small" }, leading ? "Riders further along may face a long wait after these two pass." : "This one usually has room; the one ahead picks up most riders."));
}

function vehicleSheet(view, id) {
  const f = (view.vehicleFeatures || []).find((x) => x.properties.id === id);
  if (!f) return null;
  const v = f.properties;
  const route = view.surfaceRoutes.get(v.route);
  return [
    el("p", { class: "sheet-kicker" }, SURFACE_LABELS[v.mode] || "Bus"),
    el("h2", { class: "with-badge" }, routePill(view, v.route, { button: false }), route ? route.long_name : `Route ${v.route}`),
    el("p", {}, v.towards ? `Towards ${v.towards}` : el("span", { class: "muted" }, "Not matched to its route right now (detour or not yet in service)")),
    v.occupancy ? el("p", { class: "muted" }, OCCUPANCY[v.occupancy] || v.occupancy) : null,
    bunchNote(view, id),
    el("p", { class: "muted small" }, `Vehicle ${id}. Position from TTC's live feed, which updates every 10 to 30 seconds; in between, the map estimates its movement along the route.`),
    el("p", { class: "sheet-actions" }, el("button", { type: "button", class: "button", "data-route": v.route }, `Show route ${route ? route.short_name : v.route}`)),
  ];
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

function stopSheet(view, id, data) {
  const stop = view.surfaceStops.get(id);
  if (!data) {
    return [el("p", { class: "sheet-kicker" }, "Stop"), el("h2", {}, stop ? stop[2] : `Stop ${id}`), el("p", { class: "muted" }, "Finding the next vehicles…")];
  }
  const routes = [...new Set(data.routes.map((r) => r.route_id))];
  return [
    el("p", { class: "sheet-kicker" }, stopKicker(data.stop)),
    el("h2", {}, data.stop.name),
    saveButton("stop", id, data.stop.name),
    el("p", { class: "route-pills" }, routes.map((r) => routePill(view, r))),
    el("p", { class: "sheet-label" }, "Next vehicles (estimated)"),
    stopArrivals(data),
    el("p", { class: "muted small" }, estimateNote(id)),
    stop ? planHere(view, [stop[4], stop[3]], data.stop.name) : null,
    el("p", { class: "sheet-actions" }, el("a", { class: "button", href: `#/stop/${encodeURIComponent(id)}` }, "Stop page")),
  ];
}

async function loadStopSheet(view, id) {
  try {
    const data = await api(`/api/stops/${encodeURIComponent(id)}`);
    if (view.selected && view.selected.kind === "stop" && view.selected.id === id) fill(view.sheetBody, stopSheet(view, id, data));
  } catch {
    if (view.selected && view.selected.id === id) fill(view.sheetBody, el("p", { class: "muted" }, "This stop could not be loaded right now."));
  }
}

// Regional trains. Their own line colours, always with the line code in the marker,
// since Kitchener green and Line 2 green are close. Positions are live where Metrolinx
// reports the train (docs/regional.md#live-trains) and follow the timetable otherwise.
function regionalPill(code, colour, { small = false } = {}) {
  return el("span", { class: `code-pill${small ? " small" : ""}`, style: { background: colour || "#4b5563" } }, code);
}

function regionalFeatures(network) {
  const colours = new Map(network.lines.map((l) => [l.code, l.colour || "#4b5563"]));
  const lines = featureCollection(network.lines.flatMap((l) => l.paths.map((path) => ({ type: "Feature", geometry: { type: "LineString", coordinates: path }, properties: { code: l.code, colour: l.colour || "#4b5563" } }))));
  const stations = featureCollection(network.stations.map((s) => point([s.lon, s.lat], { id: s.id, name: s.name, colour: colours.get(s.lines[0]) || "#4b5563", major: s.lines.length > 1 })));
  return { lines, stations };
}

// A rounded pill drawn once and tinted per line (SDF), with the line code on top.
function addRegionalPill(map) {
  const [w, h, r] = [56, 32, 12];
  const canvas = el("canvas", { width: w, height: h });
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.beginPath();
  ctx.roundRect(4, 4, w - 8, h - 8, r);
  ctx.fill();
  map.addImage("regional-pill", ctx.getImageData(0, 0, w, h), { sdf: true, pixelRatio: 2 });
}

function addRegionalLayers(map) {
  const c = prefersDark() ? { casing: "#14161b", fill: "#1c1f25", label: "#eef1f8", halo: "#14161b" } : { casing: "#ffffff", fill: "#ffffff", label: "#141d3b", halo: "#ffffff" };
  map.addSource("regional-lines", { type: "geojson", data: featureCollection([]) });
  map.addSource("regional-stations", { type: "geojson", data: featureCollection([]), maxzoom: POINTS_MAXZOOM, buffer: 0 });
  addRegionalPill(map);
  const below = "route-path-casing";
  map.addLayer({ id: "regional-line-casing", type: "line", source: "regional-lines", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": c.casing, "line-width": ["interpolate", ["linear"], ["zoom"], 8, 2.5, 16, 8] } }, below);
  map.addLayer({ id: "regional-line", type: "line", source: "regional-lines", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["get", "colour"], "line-width": ["interpolate", ["linear"], ["zoom"], 8, 1.4, 16, 5], "line-opacity": 0.85 } }, below);
  map.addLayer({ id: "regional-stations", type: "circle", source: "regional-stations", paint: {
    "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, ["case", ["get", "major"], 3.5, 2.5], 16, ["case", ["get", "major"], 8, 6.5]],
    "circle-color": c.fill, "circle-stroke-color": ["get", "colour"], "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 8, 1.4, 16, 3],
  } }, "outages");
  map.addLayer({ id: "regional-trains", type: "symbol", source: "moving", filter: ["==", ["get", "moving"], "regional"], minzoom: SHOWN_FROM_ZOOM.regional, layout: {
    "icon-image": "regional-pill", "icon-size": ["interpolate", ["linear"], ["zoom"], 8, 0.75, 14, 1.15], "icon-allow-overlap": true, "icon-ignore-placement": true,
    "text-field": ["get", "line"], "text-font": ["Noto Sans Medium"], "text-size": ["interpolate", ["linear"], ["zoom"], 8, 7.5, 14, 11], "text-allow-overlap": true, "text-ignore-placement": true,
  }, paint: { "icon-color": ["get", "colour"], "icon-halo-color": c.casing, "icon-halo-width": 1.5, "text-color": "#ffffff" } }, "trains-halo");
  map.addLayer({ id: "regional-station-label", type: "symbol", source: "regional-stations", minzoom: 9, filter: ["any", ["get", "major"], [">=", ["zoom"], 10.5]], layout: {
    "text-field": ["get", "name"], "text-font": ["Noto Sans Regular"], "text-size": ["interpolate", ["linear"], ["zoom"], 9, 10, 16, 13],
    "text-anchor": "left", "text-offset": [0.8, 0], "text-optional": true, "text-max-width": 9,
  }, paint: { "text-color": c.label, "text-halo-color": c.halo, "text-halo-width": 2, "text-opacity": 0.85 } });
}

// "3 min late", "On time" or "1 min early" for a live train or departure.
function regionalDelay(minutes) {
  if (minutes === null || minutes === undefined) return null;
  if (minutes >= 1) return el("span", { class: "warn" }, `${minutes} min late`);
  return minutes <= -1 ? `${-minutes} min early` : "On time";
}

function regionalAlerts(alerts) {
  return alerts && alerts.length
    ? el("ul", { class: "sheet-list" }, alerts.map((a) => el("li", {}, el("strong", {}, a.header), a.description ? el("p", { class: "muted small" }, a.description) : null)))
    : null;
}

function regionalTrainSheet(view, id) {
  const data = view.regionalTrains || {};
  const t = (data.trains || []).find((x) => x.id === id);
  if (!t) return null;
  const alerts = (data.alerts || []).filter((a) => a.lines.includes(t.line));
  return [
    el("p", { class: "sheet-kicker" }, "Regional train"),
    el("h2", { class: "with-badge" }, regionalPill(t.line, t.colour), `${t.line_name} towards ${t.destination}`),
    el("p", {}, t.at_station ? `At ${t.at_station}` : t.next_station ? `Next: ${t.next_station}` : "Arriving", t.next_arrival && !t.at_station ? el("span", { class: "muted" }, ` · ${t.live ? "expected" : "scheduled"} ${timeFmt.format(new Date(t.next_arrival))}`) : ""),
    t.live ? el("p", { class: "with-dot" }, el("span", { class: "live-dot", "aria-hidden": "true" }), el("span", {}, "Live", t.delay_minutes !== null ? [" · ", regionalDelay(t.delay_minutes)] : "")) : null,
    alerts.length ? el("p", { class: "sheet-label" }, "Service alerts") : null,
    regionalAlerts(alerts),
    el("p", { class: "muted small" }, t.live ? "Position from Metrolinx's live report, moved along the track by the timetable between reports." : "No live report for this train right now, so it is placed by the published timetable."),
  ];
}

function regionalStationSheet(view, id, data) {
  const s = ((view.regional || {}).stations || []).find((x) => x.id === id);
  if (!data) {
    return [el("p", { class: "sheet-kicker" }, "Regional rail station"), el("h2", {}, s ? s.name : id), el("p", { class: "muted" }, "Loading departures…")];
  }
  return [
    el("p", { class: "sheet-kicker" }, "Regional rail station"),
    el("h2", {}, data.station.name),
    el("p", { class: "route-pills" }, data.station.lines.map((l) => el("span", { class: "with-badge small" }, regionalPill(l.code, l.colour, { small: true }), l.name))),
    data.alerts && data.alerts.length ? el("p", { class: "sheet-label" }, "Service alerts") : null,
    regionalAlerts(data.alerts),
    el("p", { class: "sheet-label" }, "Departures"),
    data.departures.length
      ? el("ul", { class: "sheet-list" }, data.departures.map((d) => el("li", { class: "arrival-row" },
        el("span", { class: "with-badge" }, regionalPill(d.line, d.colour, { small: true }), el("span", {}, d.destination, d.cancelled ? el("span", { class: "warn" }, " · Cancelled") : d.delay_minutes ? [" · ", regionalDelay(d.delay_minutes)] : "")),
        el("span", { class: "mins with-dot" }, d.live && !d.cancelled ? el("span", { class: "live-dot", "aria-hidden": "true" }) : null, d.minutes < 1 ? "Now" : d.minutes < 60 ? `${d.minutes} min` : timeFmt.format(new Date(d.departs))))))
      : el("p", { class: "muted" }, "No departures in the next three hours."),
    el("p", { class: "muted small" }, data.source === "live" ? "Times marked live are Metrolinx's predictions; the rest follow the published timetable." : "From the published timetable: no live reports for these trains right now."),
    s ? planHere(view, [s.lon, s.lat], s.name) : null,
  ];
}

async function loadRegionalStationSheet(view, id) {
  try {
    const data = await api(`/api/regional/stations/${encodeURIComponent(id)}`);
    if (view.selected && view.selected.kind === "regional-station" && view.selected.id === id) fill(view.sheetBody, regionalStationSheet(view, id, data));
  } catch {
    if (view.selected && view.selected.id === id) fill(view.sheetBody, el("p", { class: "muted" }, "This station could not be loaded right now."));
  }
}

// Road restrictions from the City of Toronto. Orange, dashed for full closures; a
// restriction outside its working hours right now is drawn faded.
const ROAD_COLOURS = { closure: "#ea580c", construction: "#f59e0b" };
const ROAD_LABELS = { closure: "Road closed", construction: "Construction" };
const DAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const longDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", month: "short", day: "numeric", year: "numeric" });

function roadFeatures(data) {
  return featureCollection(data.restrictions.map((r) => ({
    type: "Feature",
    geometry: r.path.length > 1 ? { type: "LineString", coordinates: r.path } : { type: "Point", coordinates: r.path[0] },
    properties: { id: r.restriction_id, kind: r.kind, now: r.current_impact && r.current_impact !== "None" },
  })));
}

function addRoadLayers(map) {
  map.addSource("roads", { type: "geojson", data: featureCollection([]) });
  const colour = ["match", ["get", "kind"], "closure", ROAD_COLOURS.closure, ROAD_COLOURS.construction];
  const opacity = ["case", ["get", "now"], 0.95, 0.45];
  const width = ["interpolate", ["linear"], ["zoom"], 12.5, 2, 17, 6];
  const line = (kind) => ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], kind]];
  // Dash patterns cannot vary per feature, so closures and construction are two layers.
  map.addLayer({ id: "road-work-line", type: "line", source: "roads", minzoom: 12.5, filter: line("construction"), layout: { "line-cap": "round" }, paint: { "line-color": colour, "line-opacity": opacity, "line-width": width } }, "regional-line-casing");
  map.addLayer({ id: "road-closure-line", type: "line", source: "roads", minzoom: 12.5, filter: line("closure"), paint: { "line-color": colour, "line-opacity": opacity, "line-width": width, "line-dasharray": [1.4, 0.8] } }, "regional-line-casing");
  map.addLayer({ id: "road-closure-point", type: "circle", source: "roads", minzoom: 12.5, maxzoom: 14.5, filter: ["==", ["geometry-type"], "Point"], paint: {
    "circle-color": colour, "circle-opacity": opacity, "circle-radius": ["interpolate", ["linear"], ["zoom"], 12.5, 2.5, 14.5, 4],
  } }, "regional-line-casing");
  const icon = {
    "icon-image": ["match", ["get", "kind"], "closure", "badge-closure", "badge-construction"],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 14.5, 0.8, 17, 1], "icon-allow-overlap": false, "icon-padding": 4,
  };
  const iconPaint = { "icon-opacity": ["case", ["get", "now"], 1, 0.6] };
  // Placement cannot vary per feature: one icon at the middle of each line, one per point.
  map.addLayer({ id: "road-icons", type: "symbol", source: "roads", minzoom: 14.5, filter: ["==", ["geometry-type"], "LineString"], layout: { "symbol-placement": "line-center", ...icon }, paint: iconPaint });
  map.addLayer({ id: "road-icons-point", type: "symbol", source: "roads", minzoom: 14.5, filter: ["==", ["geometry-type"], "Point"], layout: icon, paint: iconPaint });
}

function scheduleToday(schedule) {
  const today = DAY_KEYS[new Date(new Date().toLocaleString("en-US", { timeZone: "America/Toronto" })).getDay()];
  return schedule.everyday || schedule[today] || null;
}

function roadSheet(view, id) {
  const r = ((view.roads || {}).restrictions || []).find((x) => x.restriction_id === id);
  if (!r) return null;
  const hours = scheduleToday(r.schedule);
  const description = (r.description || "").replace(/^Toronto-TMC:\s*/, "");
  return [
    el("p", { class: "sheet-kicker" }, ROAD_LABELS[r.kind]),
    el("h2", {}, r.name),
    el("p", {}, r.current_impact && r.current_impact !== "None" ? `In effect now · ${r.current_impact.toLowerCase()} impact` : "Not in effect right now", hours ? el("span", { class: "muted" }, ` · today ${hours}`) : ""),
    description ? el("p", { class: "muted" }, description.length > 260 ? `${description.slice(0, 257)}…` : description) : null,
    r.routes.length
      ? el("div", { class: "sheet-block" }, el("p", { class: "sheet-label" }, "Along these bus and streetcar routes"), el("p", { class: "route-pills" }, r.routes.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).map((id) => routePill(view, id))))
      : null,
    el("p", { class: "muted small" }, `${r.directions === "ONE_DIRECTION" ? "One direction" : r.directions === "BOTH_DIRECTIONS" ? "Both directions" : ""}${r.directions ? " · " : ""}Until ${longDayFmt.format(new Date(r.ends_at))}. City of Toronto road restrictions, refreshed every 10 minutes.`),
  ];
}

// The city's cycling network, greens by how separated from traffic each segment is, with
// trails dashed. Built by `transit map-tiles` into /map-data; absent until then.
const LANE_COLOURS = { protected: "#15803d", lane: "#22c55e", trail: "#0d9488", shared: "#86efac" };
const LANE_LABELS = { protected: "Protected cycle track", lane: "Painted bike lane", trail: "Multi-use trail", shared: "Shared route (sharrows or signs)" };

async function addLaneLayers(view) {
  const map = view.map;
  map.addSource("lanes", { type: "geojson", data: featureCollection([]) });
  const colour = ["match", ["get", "kind"], ...Object.entries(LANE_COLOURS).flat(), "#22c55e"];
  const width = ["interpolate", ["linear"], ["zoom"], 11, ["match", ["get", "kind"], "shared", 0.8, 1.6], 17, ["match", ["get", "kind"], "shared", 2.5, 5]];
  map.addLayer({ id: "lanes", type: "line", source: "lanes", minzoom: 10.5, filter: ["!=", ["get", "kind"], "trail"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": colour, "line-width": width, "line-opacity": 0.85 } }, "road-work-line");
  map.addLayer({ id: "lanes-trail", type: "line", source: "lanes", minzoom: 10.5, filter: ["==", ["get", "kind"], "trail"], paint: { "line-color": colour, "line-width": width, "line-opacity": 0.85, "line-dasharray": [2, 1.2] } }, "road-work-line");
  map.addSource("flows", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "flows", type: "line", source: "flows", layout: { "line-cap": "round" }, paint: {
    "line-color": "#7c3aed", "line-opacity": 0.8,
    "line-width": ["interpolate", ["linear"], ["get", "share"], 0, 1.5, 1, 7],
  } }, "docks");
  applyLayerToggles(map);
}

// Bike lanes (~300 KB) and the live vehicles with their route patterns (~420 KB) load the
// first time their layer is shown, so the food, city and weather maps never fetch them.
function loadShownLayers(view) {
  if (!view || activeMap !== view || !view.ready) return;
  const transit = mapState.kind === "transit";
  if (transit && mapState.layers.lanes && !view.lanesLoaded) {
    view.lanesLoaded = true;
    fetch("/map-data/bike-lanes.geojson")
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => { if (data && activeMap === view) view.map.getSource("lanes").setData(data); })
      .catch(() => { view.lanesLoaded = false; });
  }
  if (transit && mapState.layers.buses && !view.vehiclesLoaded) {
    view.vehiclesLoaded = true;
    api("/api/vehicles").then((vehicles) => {
      if (activeMap !== view) return;
      view.vehicles = vehicleRecords(vehicles);
      view.bunched = bunchedBy(vehicles);
      newPositions(view);
    }).catch(() => fill(view.status, el("span", { class: "warn" }, "Buses and streetcars are unavailable right now")));
    // Route patterns let vehicles move along their routes; until they load, vehicles
    // stay at their last reported positions.
    api("/api/patterns").then((data) => {
      if (activeMap !== view) return;
      const streets = data.streets || {};
      view.patterns = new Map(Object.entries(data.patterns).map(([id, points]) => [Number(id), preparePattern(points, streets[id])]));
      moveVehicles(view);
    }).catch(() => { /* Vehicles stay at their reported positions. */ });
  }
}

function laneSheet(feature) {
  const p = feature.properties;
  return [
    el("p", { class: "sheet-kicker" }, "Cycling network"),
    el("h2", {}, p.street || LANE_LABELS[p.kind]),
    el("p", {}, LANE_LABELS[p.kind], p.infra && p.infra !== "null" ? el("span", { class: "muted" }, ` · ${p.infra}`) : ""),
    p.installed && p.installed !== "null" ? el("p", { class: "muted small" }, `Installed ${p.installed}. City of Toronto cycling network.`) : el("p", { class: "muted small" }, "City of Toronto cycling network."),
  ];
}

// Car parks, their entrances and bike parking from OpenStreetMap, built by `transit
// osm-layers` into /map-data. Each file loads the first time its layer is switched on.
const PARKING_KINDS = { surface: "Surface lot", underground: "Underground garage", "multi-storey": "Parking garage", rooftop: "Rooftop parking" };
const RACK_KINDS = { stands: "Bike stands", wall_loops: "Wheel racks", rack: "Bike rack", shed: "Bike shelter", lockers: "Bike lockers", building: "Indoor bike parking", "two-tier": "Two-tier racks", bollard: "Bike bollards", anchors: "Ground anchors" };
const OSM_SOURCES = { parking: ["parking", "parking.geojson", "Parking"], bikeParking: ["bike-parking", "bike-parking.geojson", "Bike parking"] };

function addOsmLayers(view) {
  const map = view.map;
  const c = prefersDark() ? { label: "#eef1f8", halo: "#14161b" } : { label: "#141d3b", halo: "#ffffff" };
  map.addSource("parking", { type: "geojson", data: featureCollection([]), maxzoom: POINTS_MAXZOOM, buffer: 0 });
  map.addSource("bike-parking", { type: "geojson", data: featureCollection([]), maxzoom: POINTS_MAXZOOM, buffer: 0 });
  map.addLayer({ id: "bike-parking", type: "symbol", source: "bike-parking", minzoom: 14.5, layout: {
    "icon-image": "badge-rack", "icon-size": ["interpolate", ["linear"], ["zoom"], 14.5, 0.6, 18, 1], "icon-allow-overlap": ["step", ["zoom"], false, 16.5, true],
  } }, "outages");
  map.addLayer({ id: "parking", type: "symbol", source: "parking", minzoom: 14.5, filter: ["==", ["get", "role"], "lot"], layout: {
    "icon-image": "badge-parking", "icon-size": ["interpolate", ["linear"], ["zoom"], 14.5, 0.7, 17, 1], "icon-allow-overlap": ["step", ["zoom"], false, 15.5, true],
    "text-field": ["step", ["zoom"], "", 16, ["coalesce", ["get", "name"], ["get", "operator"], ""]], "text-font": ["Noto Sans Medium"], "text-size": 11,
    "text-anchor": "top", "text-offset": [0, 1.1], "text-optional": true, "text-max-width": 8,
  }, paint: { "text-color": c.label, "text-halo-color": c.halo, "text-halo-width": 1.6 } }, "outages");
  map.addLayer({ id: "parking-entrances", type: "symbol", source: "parking", minzoom: 15.5, filter: ["==", ["get", "role"], "entrance"], layout: {
    "icon-image": "badge-parking-entrance", "icon-size": ["interpolate", ["linear"], ["zoom"], 15.5, 0.75, 18, 1], "icon-allow-overlap": true,
  } }, "outages");
  view.osm = {};
  applyLayerToggles(map);
  loadOsmLayers(view);
}

async function loadOsmLayers(view) {
  for (const [key, [source, file, label]] of Object.entries(OSM_SOURCES)) {
    if (!mapState.layers[key] || view.osm[key]) continue;
    view.osm[key] = "loading";
    try {
      const response = await fetch(`/map-data/${file}`);
      if (!response.ok) throw new Error(String(response.status));
      const data = await response.json();
      if (activeMap !== view) return;
      view.osm[key] = data;
      view.map.getSource(source).setData(data);
    } catch {
      view.osm[key] = null; // Not built yet; the next switch-on tries again.
      if (activeMap === view) fill(view.status, el("span", { class: "warn" }, `${label} layer not built yet (docs/map.md)`));
    }
  }
}

function osmFeatures(view, key) {
  const data = view.osm && view.osm[key];
  return data && data.features ? data.features : [];
}

function sentence(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function tag(text, kind = "") {
  return el("span", { class: kind ? `tag ${kind}` : "tag" }, text);
}

function entranceTags(e) {
  return [
    e.step_free ? tag("Step-free", "ok") : e.no_step_free ? tag("Stairs or escalator") : null,
    e.automatic ? tag("Automatic, no staff") : null,
    e.exit_only ? tag("Exit only", "warn") : null,
  ];
}

function doorText(e) {
  return e.where ? `${e.name} (${e.where})` : e.name;
}

function entranceSheet(view, id) {
  const [key, entranceId] = id.split("|");
  const s = view.data.stations.find((x) => x.key === key);
  const e = s && (s.entrances || []).find((x) => x.id === entranceId);
  if (!e) return null;
  return [
    el("p", { class: "sheet-kicker" }, `${s.name} station entrance`),
    el("h2", {}, e.name),
    e.where ? el("p", {}, sentence(e.where)) : null,
    el("p", { class: "entrance-tags" }, entranceTags(e)),
    s.outages.length ? el("p", { class: "warn" }, `${plural(s.outages.length, "elevator or escalator", "elevators or escalators")} out of service at this station`) : null,
    el("p", { class: "sheet-actions" }, el("button", { type: "button", class: "button secondary", "data-station": s.key }, `${s.name} station`)),
    el("p", { class: "muted small" }, "Entrances from OpenStreetMap. Step-free means an elevator or ramp is mapped from the street."),
  ];
}

function parkingSheet(view, id) {
  const features = osmFeatures(view, "parking");
  const lot = features.find((f) => f.properties.role === "lot" && f.properties.id === id);
  if (!lot) return null;
  const p = lot.properties;
  const doors = features.filter((f) => f.properties.role === "entrance" && f.properties.lot === id);
  const title = p.name || p.operator || PARKING_KINDS[p.kind] || "Parking";
  const facts = [
    p.fee === true ? "Paid" : p.fee === false ? "Free" : null,
    p.capacity ? plural(p.capacity, "space", "spaces") : null,
    p.maxheight ? `Height limit ${p.maxheight}${/^[\d.]+$/.test(p.maxheight) ? " m" : ""}` : null,
    p.park_ride ? "Park and ride" : null,
  ].filter(Boolean);
  const doorWhere = (w) => (w ? `Entrance ${w.startsWith("on ") ? w : `on the ${w}`}` : "Entrance off a lane or driveway");
  return [
    el("p", { class: "sheet-kicker" }, PARKING_KINDS[p.kind] || "Parking"),
    el("h2", {}, title),
    p.name && p.operator ? el("p", { class: "muted" }, p.operator) : null,
    facts.length ? el("p", {}, facts.join(" · ")) : null,
    p.hours ? el("p", { class: "muted small" }, `Hours: ${p.hours}`) : null,
    doors.length
      ? el("div", { class: "sheet-block" }, el("p", { class: "sheet-label" }, plural(doors.length, "entrance", "entrances")),
          el("ul", { class: "plain" }, doors.map((d) => el("li", {}, doorWhere(d.properties.where)))))
      : el("p", { class: "muted small" }, `No entrance is mapped${p.where ? `; the car park is ${p.where}` : ""}.`),
    planHere(view, lot.geometry.coordinates, title),
    el("p", { class: "muted small" }, "From OpenStreetMap. Rates and opening times change; check the signs at the entrance."),
  ];
}

function rackSheet(view, id) {
  const f = osmFeatures(view, "bikeParking").find((x) => x.properties.id === id);
  if (!f) return null;
  const p = f.properties;
  return [
    el("p", { class: "sheet-kicker" }, "Bike parking"),
    el("h2", {}, p.name || RACK_KINDS[p.kind] || "Bike parking"),
    el("p", {}, [p.capacity ? plural(p.capacity, "space", "spaces") : "Number of spaces not mapped", p.covered ? "Covered" : null, p.fee === true ? "Paid" : null].filter(Boolean).join(" · ")),
    p.operator ? el("p", { class: "muted small" }, p.operator) : null,
    el("p", { class: "muted small" }, "From OpenStreetMap."),
  ];
}

function placeSheet(view, index) {
  const item = (view.placeResults || [])[index];
  if (!item) return null;
  return [
    el("p", { class: "sheet-kicker" }, item.detail || "Place"),
    el("h2", {}, item.name),
    saveButton("street", `${item.coord[1].toFixed(3)},${item.coord[0].toFixed(3)}`, item.name),
    streetBlock(view, item.coord),
    planHere(view, item.coord, item.name),
    el("p", { class: "muted small" }, "From OpenStreetMap."),
  ];
}

const wasteDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", weekday: "long", month: "short", day: "numeric" });
const wasteDay = (d) => (d === torontoDay(new Date()) ? "today" : wasteDayFmt.format(new Date(`${d}T00:00:00Z`)));
const roadEndFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", month: "short", day: "numeric", year: "numeric" });

// My street at a place: curbside collection, road work within 500 m and the ward's most
// common 311 requests, filled in when /api/street answers.
function streetBlock(view, [lon, lat]) {
  const block = el("div", { class: "street" });
  api(`/api/street?at=${lat.toFixed(5)},${lon.toFixed(5)}`)
    .then((s) => {
      const c = s.collection;
      const r = s.requests;
      fill(block,
        c ? el("div", { class: "sheet-block" },
          el("p", { class: "sheet-label" }, "Curbside collection"),
          c.calendar
            ? el("ul", { class: "sheet-list" }, c.upcoming.map((u) => el("li", { class: "arrival-row" }, el("span", {}, wasteDay(u.collected_on)), el("span", { class: "mins" }, u.items.join(", ")))))
            : el("p", {}, "Night collection area: the city's daytime calendar does not apply here."),
          c.calendar ? el("p", { class: "muted small" }, `Calendar ${c.calendar.replace(/(\d)$/, " $1")} for houses on curbside collection; apartments and businesses may differ.`) : null) : null,
        s.road_work.length ? el("div", { class: "sheet-block" },
          el("p", { class: "sheet-label" }, "Road work within 500 m"),
          el("ul", { class: "sheet-list" }, s.road_work.slice(0, 4).map((w) => el("li", { class: "arrival-row" }, el("span", {}, w.name), el("span", { class: "mins" }, `${w.metres} m · until ${roadEndFmt.format(new Date(w.ends_at))}`))))) : null,
        s.ward && r && r.top.length ? el("div", { class: "sheet-block" },
          el("p", { class: "sheet-label" }, `311 requests in Ward ${s.ward.number}, ${s.ward.name}`),
          el("p", { class: "muted small" }, `${numberFmt.format(r.total)} in the ${r.days} days to ${inspectedOn(r.through)}; the most common:`),
          el("ul", { class: "sheet-list" }, r.top.map((t) => el("li", { class: "arrival-row" }, el("span", {}, t.type), el("span", { class: "mins" }, numberFmt.format(t.requests)))))) : null,
        s.ward && s.snow ? snowBlock(s.ward, s.snow) : null,
        s.ward || c ? el("p", { class: "muted small" }, "City of Toronto Open Data. Saving keeps this place, rounded to about 100 m, on this device only.") : null);
    })
    .catch(() => {});
  return block;
}

// Snow and ice requests to 311 from the ward last winter, against the other wards. The
// City has no open data on where its plows have been, so this is what residents reported.
function snowBlock(ward, snow) {
  const compared = snow.requests > snow.ward_median * 1.15 ? "more than" : snow.requests < snow.ward_median * 0.85 ? "fewer than" : "about as many as";
  return el("div", { class: "sheet-block" },
    el("p", { class: "sheet-label" }, `Snow and ice, winter ${snow.winter}${snow.complete ? "" : " so far"}`),
    el("p", {}, `${numberFmt.format(snow.requests)} requests to 311 from Ward ${ward.number} about uncleared snow or ice: ${compared} most wards (median ${numberFmt.format(snow.ward_median)}), ${ordinal(snow.rank)} of ${snow.wards}.`),
    el("ul", { class: "sheet-list" }, snow.groups.map((g) => el("li", { class: "arrival-row" }, el("span", {}, g.group), el("span", { class: "mins" }, numberFmt.format(g.requests))))),
    el("p", { class: "muted small" }, "A request is a report, not a measured failure: busy streets and bigger storms bring more. Wards have similar populations."));
}

function bikeParkingText(b) {
  return `Bike parking within 250 m: ${plural(b.places, "place", "places")}${b.spaces ? `, about ${b.spaces} spaces` : ""}${b.covered ? `, ${b.covered} covered` : ""}.`;
}

const tripMonthFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", month: "long", year: "numeric" });

function hourBars(hours) {
  const max = Math.max(1, ...hours.map((h) => h.departures + h.arrivals));
  const busiest = hours.reduce((a, b) => (b.departures + b.arrivals > a.departures + a.arrivals ? b : a), hours[0]);
  return el(
    "div",
    { class: "hour-bars", role: "img", "aria-label": `Weekday trips by hour; busiest ${busiest ? hourLabel(busiest.hour) : ""}` },
    hours.map((h) => el("span", { style: { height: `${Math.max(4, (100 * (h.departures + h.arrivals)) / max)}%` }, title: `${hourLabel(h.hour)}: ${numberFmt.format(h.departures)} out, ${numberFmt.format(h.arrivals)} in` })),
  );
}

function dockTripsBlock(view, id, data) {
  if (!data) return null;
  const t = data.totals;
  const busiest = data.weekday_hours.length ? data.weekday_hours.reduce((a, b) => (b.departures + b.arrivals > a.departures + a.arrivals ? b : a)) : null;
  return el(
    "div",
    { class: "sheet-block" },
    el("p", { class: "sheet-label" }, `Trips in the 12 months to ${tripMonthFmt.format(new Date(`${data.through}T00:00:00Z`))}`),
    el("p", {}, `${numberFmt.format(t.departures)} started here, ${numberFmt.format(t.arrivals)} ended here`, el("span", { class: "muted small" }, ` · ${Math.round((100 * t.member_departures) / Math.max(1, t.departures))}% members, ${Math.round((100 * t.ebike_departures) / Math.max(1, t.departures))}% e-bikes`)),
    data.weekday_hours.length ? [hourBars(data.weekday_hours), el("p", { class: "muted small" }, `Weekdays by hour; busiest at ${hourLabel(busiest.hour)}`)] : null,
    data.destinations.length
      ? [
          el("p", { class: "sheet-label" }, `Top destinations in ${data.destinations_year}`),
          el("ul", { class: "sheet-list" }, data.destinations.map((d) => el("li", { class: "arrival-row" }, d.lat ? el("button", { type: "button", class: "linkish", "data-dock": d.station_id }, d.name) : el("span", {}, d.name), el("span", { class: "mins" }, `${numberFmt.format(d.trips)}${d.typical_minutes ? ` · ${d.typical_minutes} min` : ""}`)))),
        ]
      : null,
  );
}

function showFlows(view, id, data) {
  const source = view.map.getSource("flows");
  if (!source) return;
  const from = view.data.bike_share.docks.find((d) => d.id === id);
  const destinations = (data && data.destinations.filter((d) => d.lat)) || [];
  if (!from || !destinations.length) return source.setData(featureCollection([]));
  const max = Math.max(...destinations.map((d) => d.trips));
  source.setData(featureCollection(destinations.map((d) => ({ type: "Feature", geometry: { type: "LineString", coordinates: [[from.lon, from.lat], [d.lon, d.lat]] }, properties: { share: d.trips / max } }))));
}

// The dock's usual bikes this hour and the next three, from eight weeks of the site's own
// collections (transit.bike_forecast).
function hourText(hour) {
  return hour === 0 ? "12 am" : hour < 12 ? `${hour} am` : hour === 12 ? "12 pm" : `${hour - 12} pm`;
}

function typicalRange(h) {
  if (h.bikes_high === 0) return "usually empty";
  if (h.bikes_low === h.bikes_high) return `usually ${plural(h.bikes_median, "bike", "bikes")}`;
  return `usually ${h.bikes_low} to ${h.bikes_high} bikes`;
}

function dockTypicalBlock(data) {
  return el(
    "div",
    { class: "sheet-block" },
    el("p", { class: "sheet-label" }, data.hours[0].weekend ? "Usually on weekends" : "Usually on weekdays"),
    el("ul", { class: "sheet-list" }, data.hours.map((h) =>
      el("li", {}, el("strong", {}, hourText(h.hour)), ` ${typicalRange(h)}`,
        h.empty_pct >= 25 ? el("span", { class: "warn small" }, ` · empty ${h.empty_pct}% of the time`) : null,
        h.full_pct >= 25 ? el("span", { class: "warn small" }, ` · full ${h.full_pct}% of the time`) : null))),
    el("p", { class: "muted small" }, "The middle half of what this dock had at that hour over the last eight weeks. Not a promise: a group ride or a rebalancing truck can change it."),
  );
}

async function loadDockTypical(view, id) {
  try {
    const data = await api(`/api/docks/${encodeURIComponent(id)}/typical`);
    if (!view.selected || view.selected.kind !== "dock" || view.selected.id !== id) return;
    view.sheetBody.append(dockTypicalBlock(data));
  } catch {
    /* Too new a dock, or no summary built yet. */
  }
}

async function loadDockTrips(view, id) {
  try {
    const data = await api(`/api/docks/${encodeURIComponent(id)}/trips`);
    if (!view.selected || view.selected.kind !== "dock" || view.selected.id !== id) return;
    const block = dockTripsBlock(view, id, data);
    if (block) view.sheetBody.append(block);
    showFlows(view, id, data);
  } catch {
    /* No published trips for this dock (new, or not in the city's files). */
  }
}

// City of Toronto festivals and events: today's in a solid marker, the rest of the week
// hollow. The city's calendar has no professional sports and few arena concerts.
const EVENT_COLOUR = "#141d3b";
const eventDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", weekday: "short", month: "short", day: "numeric" });
const NEARBY_EVENT_M = 700;

function torontoDay(date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(date);
}

function eventFeatures(data) {
  const today = torontoDay(new Date());
  return featureCollection(data.events.map((e) => point([e.lon, e.lat], { id: e.event_id, today: e.dates.some((d) => torontoDay(new Date(d)) === today), featured: e.featured })));
}

function addEventLayers(view) {
  const map = view.map;
  map.addSource("events", { type: "geojson", data: featureCollection([]), maxzoom: POINTS_MAXZOOM, buffer: 0 });
  map.addLayer({ id: "events", type: "symbol", source: "events", minzoom: 12, layout: {
    "icon-image": ["case", ["get", "today"], "badge-event-today", "badge-event-week"],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 12, ["case", ["get", "featured"], 0.75, 0.6], 16, ["case", ["get", "featured"], 1.1, 0.95]],
    "icon-allow-overlap": true, "symbol-sort-key": ["case", ["get", "today"], 0, 1],
  } }, "trains-halo");
  refreshEvents(view);
}

async function refreshEvents(view) {
  try {
    view.events = await api("/api/events");
    view.map.getSource("events").setData(eventFeatures(view.events));
  } catch {
    /* Events are extra context; the map works without them. */
  }
}

function addFoodLayers(view) {
  const map = view.map;
  // The food map: places to eat in numbered clusters up to zoom 14, then each with its own
  // icon, in colour only when its latest inspection was not a pass; names from zoom 16.
  const c = basemapColours(prefersDark());
  map.addSource("eats", { type: "geojson", data: featureCollection([]), cluster: true, clusterMaxZoom: 14, clusterRadius: 44 });
  map.addSource("food-other", { type: "geojson", data: featureCollection([]), maxzoom: POINTS_MAXZOOM, buffer: 0 });
  map.addLayer({ id: "eats-cluster", type: "circle", source: "eats", filter: ["has", "point_count"], paint: {
    "circle-color": EAT_COLOUR, "circle-opacity": 0.9,
    "circle-radius": ["step", ["get", "point_count"], 13, 50, 17, 250, 22, 1000, 27],
    "circle-stroke-color": mapCasing(), "circle-stroke-width": 2,
  } }, "trains-halo");
  map.addLayer({ id: "eats-count", type: "symbol", source: "eats", filter: ["has", "point_count"], layout: {
    "text-field": ["get", "point_count_abbreviated"], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-allow-overlap": true,
  }, paint: { "text-color": "#ffffff" } }, "trains-halo");
  map.addLayer({ id: "food-other", type: "symbol", source: "food-other", minzoom: 15, layout: {
    "icon-image": ["concat", "badge-food-", ["get", "level"]], "icon-size": 0.7, "icon-allow-overlap": true,
  } }, "trains-halo");
  map.addLayer({ id: "eats", type: "symbol", source: "eats", filter: ["!", ["has", "point_count"]], layout: {
    "icon-image": ["concat", "badge-eat-", ["get", "k"], ["get", "flag"]],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 14, 0.8, 18, 1.05],
    "icon-allow-overlap": true, "symbol-sort-key": ["case", ["==", ["get", "flag"], ""], 0, 1],
  } }, "trains-halo");
  map.addSource("eats-notable", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "eats-notable", type: "symbol", source: "eats-notable", layout: {
    "icon-image": ["concat", "badge-eat-", ["get", "k"], ["case", ["==", ["get", "flag"], ""], "-notable", ["get", "flag"]]],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.75, 16, 1],
    "icon-allow-overlap": true,
    "text-field": ["step", ["zoom"], "", 13, ["get", "label"]], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-anchor": "top", "text-offset": [0, 1.4],
    "text-max-width": 9, "text-optional": true,
  }, paint: { "text-color": prefersDark() ? "#fde68a" : "#713f12", "text-halo-color": c.halo, "text-halo-width": 1.8 } }, "trains-halo");
  map.addLayer({ id: "eats-label", type: "symbol", source: "eats", minzoom: 16, filter: ["!", ["has", "point_count"]], layout: {
    "text-field": ["get", "label"], "text-font": ["Noto Sans Medium"], "text-size": 11.5, "text-anchor": "top", "text-offset": [0, 1.2],
    "text-max-width": 9, "text-optional": true,
  }, paint: { "text-color": prefersDark() ? "#eef1f8" : "#141d3b", "text-halo-color": c.halo, "text-halo-width": 1.6 } }, "trains-halo");
  applyLayerToggles(map);
  loadFood(view);
}

async function loadEats(view) {
  if (view.eats) return showEats(view);
  if (view.eatsLoading) return;
  view.eatsLoading = true;
  try {
    view.eats = await api("/api/food/places");
    view.notableByPid = new Map();
    for (const p of view.eats.places) if (p[4] && p[8] != null) view.notableByPid.set(p[4], view.eats.notable[p[8]]);
    for (const p of view.eats.places) if (p[4]) rememberFood(view, p[4], [p[0], p[1]]);
    for (const p of view.eats.other) rememberFood(view, p[0], [p[2], p[1]]);
    showEats(view);
  } catch {
    /* Tried again the next time the food map opens. */
  } finally {
    view.eatsLoading = false;
  }
}

// The food map's places after its filters: kinds, clean records only, other premises.
function showEats(view) {
  if (!view.eats || !view.map) return;
  const f = mapState.food;
  const flag = (code) => (code === 1 ? "-conditional" : code === 2 ? "-closed" : "");
  const features = [];
  const notable = [];
  const long = new Date().getFullYear() - LONG_RUNNING;
  view.eats.places.forEach(([lon, lat, name, k, pid, code, clean, since, star], i) => {
    const old = since && since <= long;
    if (!f.kinds[k] || (f.clean && !clean) || (f.long && !old) || (f.notable && star == null)) return;
    const label = old ? `${name}\nsince ${since}` : name;
    (star == null ? features : notable).push(point([lon, lat], { id: i, k, name, label, pid: pid || "", flag: pid ? flag(code) : "" }));
  });
  view.map.getSource("eats")?.setData(featureCollection(features));
  view.map.getSource("eats-notable")?.setData(featureCollection(notable));
  const other = f.other ? view.eats.other.filter((p) => !f.clean || p[4]).map(([id, lat, lon, code]) => point([lon, lat], { id, level: FOOD_LEVELS[code] || "other" })) : [];
  view.map.getSource("food-other")?.setData(featureCollection(other));
}

function eatSheet(view, i) {
  const p = view.eats && view.eats.places[i];
  if (!p) return null;
  const [lon, lat, name, k, , , , , star] = p;
  return [
    el("p", { class: "sheet-kicker" }, EAT_KINDS[k].one),
    el("h2", {}, name),
    star != null ? notableBlock(view.eats.notable[star]) : null,
    el("p", {}, "No Toronto Public Health inspection matched this place by name. It may be inspected under another name."),
    planHere(view, [lon, lat], name),
    el("p", { class: "muted small" }, "From OpenStreetMap."),
  ];
}

const CLEAN_RECORD = "Latest result a pass, and no significant or crucial infraction in two years";
// Years at one address, under one name, for the food map's long-running filter and labels.
const LONG_RUNNING = 20;

function foodPanel(rerender, view) {
  const f = mapState.food;
  const row = (icon, label, note, on, change) => el("li", { class: on ? "layer on" : "layer" }, icon,
    el("span", { class: "layer-text" }, el("span", { class: "layer-label" }, label), note ? el("span", { class: "muted small" }, note) : null),
    layerSwitch(on, label, () => { change(); showEats(view); applyLayerToggles(view.map); rerender(); }));
  const result = (level, size) => badgeEl("food", FOOD_COLOURS[level], level === "conditional" ? "#141d3b" : "#ffffff", size ? { size } : undefined);
  return [
    el("div", { class: "panel-head" },
      el("p", { class: "panel-heading" }, "Food map"),
      el("button", { type: "button", class: "panel-close", "aria-label": "Close food map filters" }, iconSvg("close", { size: 18 }))),
    el("p", { class: "muted small" }, "Places to eat from OpenStreetMap, with Toronto Public Health's latest inspection and the city's business licences where the names match. Numbers show how many places an area has; zoom in for each place, and closer for names."),
    el("p", { class: "panel-subheading" }, "Places"),
    el("ul", { class: "layer-list" }, EAT_KINDS.map((k, i) => row(badgeEl(k.glyph, k.colour, "#ffffff"), k.label, null, f.kinds[i], () => { f.kinds[i] = !f.kinds[i]; }))),
    el("p", { class: "panel-subheading" }, "Inspections"),
    el("ul", { class: "layer-list" },
      row(result("pass"), "Clean record only", CLEAN_RECORD, f.clean, () => { f.clean = !f.clean; }),
      row(badgeEl("notable", NOTABLE_COLOUR, "#141d3b"), "Notable only", "Places with a Wikipedia article or a Michelin Guide award, from Wikidata; always shown, with a gold ring", f.notable, () => { f.notable = !f.notable; }),
      row(badgeEl("clock", EAT_KINDS[0].colour, "#ffffff"), "Long-running only", `Licensed at the same address under the same name for ${LONG_RUNNING} years or more; their names show the year`, f.long, () => { f.long = !f.long; }),
      row(result("other"), "Other inspected premises", "Grocers, institutional kitchens and places not on the map, close up", f.other, () => { f.other = !f.other; })),
    el("ul", { class: "legend-list compact" },
      legendRow(badgeEl("food", EAT_KINDS[0].colour, "#ffffff", { size: 20 }), "Colour of its kind: passed its latest inspection, or none matched"),
      legendRow(result("conditional", 20), "Latest inspection: conditional pass"),
      legendRow(result("closed", 20), "Latest inspection: closed")),
  ];
}

// The city map: drop-in skating and swimming today at city rinks, pools and community
// centres (transit.recreation). A place is ringed in green while a session is on, and drawn
// hollow once its last session of the day has ended.
const REC_COLOURS = { skate: "#2f6fb8", swim: "#1f9a83" };
const REC_LABELS = { skate: "Skating", swim: "Swimming" };
// Beaches: green when the latest result met Toronto's E. coli standard, red when not, and
// hollow grey out of season (more than three days since any beach was sampled).
const BEACH_COLOURS = { safe: "#2bb39a", unsafe: "#e8336d", off: "#9aa5bf" };
const PATIO_COLOUR = "#f08a3c";
// Today's events on the city map: city festivals and events and ticketed events from the
// Events page's agenda. Events at a major venue (arenas and stadiums) are ringed in yellow
// and named at every zoom.
const MAJOR_COLOUR = "#ffc83d";

function addCityLayers(view) {
  const map = view.map;
  const c = basemapColours(prefersDark());
  map.addSource("rec", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "rec", type: "symbol", source: "rec", layout: {
    "icon-image": ["concat", "badge-rec-", ["get", "kind"], ["get", "state"]],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.75, 16, 1],
    "icon-allow-overlap": true, "symbol-sort-key": ["get", "rank"],
    "text-field": ["step", ["zoom"], "", 13, ["get", "label"]], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-anchor": "top", "text-offset": [0, 1.3],
    "text-max-width": 10, "text-optional": true,
  }, paint: { "text-color": prefersDark() ? "#eef1f8" : "#141d3b", "text-halo-color": c.halo, "text-halo-width": 1.6 } }, "trains-halo");
  map.addSource("agenda", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "agenda", type: "symbol", source: "agenda", layout: {
    "icon-image": ["case", ["get", "major"], "badge-agenda-major", "badge-agenda"],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.8, 16, 1], "icon-allow-overlap": true,
    "symbol-sort-key": ["case", ["get", "major"], 0, 1],
    "text-field": ["step", ["zoom"], ["case", ["get", "major"], ["get", "name"], ""], 15, ["get", "name"]],
    "text-font": ["Noto Sans Medium"], "text-size": ["case", ["get", "major"], 12.5, 11.5], "text-anchor": "top", "text-offset": [0, 1.4],
    "text-max-width": 10, "text-optional": true,
  }, paint: { "text-color": prefersDark() ? "#eef1f8" : "#141d3b", "text-halo-color": c.halo, "text-halo-width": 1.6 } }, "trains-halo");
  map.addSource("patios", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "patios", type: "symbol", source: "patios", minzoom: 13, layout: {
    "icon-image": "badge-patio", "icon-size": ["interpolate", ["linear"], ["zoom"], 13, 0.7, 17, 1], "icon-allow-overlap": true,
    "text-field": ["step", ["zoom"], "", 16, ["get", "name"]], "text-font": ["Noto Sans Medium"], "text-size": 11.5, "text-anchor": "top", "text-offset": [0, 1.2],
    "text-max-width": 9, "text-optional": true,
  }, paint: { "text-color": prefersDark() ? "#eef1f8" : "#141d3b", "text-halo-color": c.halo, "text-halo-width": 1.6 } }, "trains-halo");
  map.addSource("beaches", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "beaches", type: "symbol", source: "beaches", layout: {
    "icon-image": ["concat", "badge-beach-", ["get", "state"]],
    "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 0.8, 16, 1], "icon-allow-overlap": true,
    "text-field": ["step", ["zoom"], "", 12, ["get", "name"]], "text-font": ["Noto Sans Medium"], "text-size": 12, "text-anchor": "top", "text-offset": [0, 1.3],
    "text-max-width": 10, "text-optional": true,
  }, paint: { "text-color": prefersDark() ? "#eef1f8" : "#141d3b", "text-halo-color": c.halo, "text-halo-width": 1.6 } }, "trains-halo");
  applyLayerToggles(map);
  loadCity(view);
}

async function loadCity(view) {
  if (mapState.kind !== "city" || !view.map) return;
  const today = torontoDay(new Date());
  if (!view.rec || view.rec.day !== today) {
    try {
      [view.rec, view.beaches, view.patios, view.agenda] = await Promise.all([api("/api/recreation"), api("/api/beaches"), api("/api/patios"), api("/api/agenda").catch(() => null)]);
    } catch {
      return; /* Tried again the next time the city map opens. */
    }
  }
  showCity(view);
  if (view.renderChips) view.renderChips(); // The Today chip needs the agenda.
}

const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function nowMinutes() {
  const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Toronto", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()).split(":");
  return Number(h) * 60 + Number(m);
}

// A place's sessions after the city map's filters.
function recSessions(place) {
  const f = mapState.city;
  return place.sessions.filter((s) => f[s.kind]);
}

function showCity(view) {
  if (!view.rec || !view.map) return;
  const now = nowMinutes();
  const features = [];
  for (const p of view.rec.places) {
    const sessions = recSessions(p);
    if (!sessions.length) continue;
    const on = sessions.find((s) => minutesOf(s.starts) <= now && now < minutesOf(s.ends));
    const next = sessions.find((s) => minutesOf(s.starts) > now);
    if (mapState.city.now && !on) continue;
    const kind = (on || next || sessions[0]).kind;
    const state = on ? "-now" : next ? "" : "-done";
    const label = on ? `${p.name}\n${REC_LABELS[on.kind]} until ${clockText(on.ends)}` : next ? `${p.name}\n${REC_LABELS[next.kind]} at ${clockText(next.starts)}` : p.name;
    features.push(point([p.lon, p.lat], { id: p.id, kind, state, label, rank: on ? 0 : next ? 1 : 2 }));
  }
  view.map.getSource("rec")?.setData(featureCollection(features));
  view.map.getSource("agenda")?.setData(featureCollection(todaysEvents(view).filter((e) => e.lat != null).map((e) =>
    point([e.lon, e.lat], { id: e.id, name: e.name, major: Boolean(e.major) }))));
  view.map.getSource("patios")?.setData(featureCollection(view.patios ? view.patios.patios.map(([lon, lat, name], i) => point([lon, lat], { id: i, name })) : []));
  const b = view.beaches;
  view.map.getSource("beaches")?.setData(featureCollection(!b ? [] : b.beaches.filter((x) => x.recent.length).map((x) =>
    point([x.lon, x.lat], { id: x.id, name: x.name, state: !b.in_season ? "off" : x.recent[0].safe ? "safe" : "unsafe" }))));
  applyLayerToggles(view.map);
}

// Today's agenda events, major ones first, then by start time.
function todaysEvents(view) {
  const today = torontoDay(new Date());
  const all = (view.agenda && view.agenda.events) || [];
  return all.filter((e) => e.date === today && e.status !== "cancelled")
    .sort((a, b) => (b.major - a.major) || (b.featured - a.featured) || String(a.starts_at).localeCompare(String(b.starts_at)));
}

function agendaWhen(e) {
  if (e.all_day || e.ongoing) return e.ongoing && !e.all_day ? `Ongoing, today from ${timeFmt.format(new Date(e.starts_at))}` : "All day";
  if (e.time_tbd) return "Time to be announced";
  return timeFmt.format(new Date(e.starts_at));
}

function agendaRow(view, e) {
  return el("li", { class: "arrival-row" },
    el("button", { type: "button", class: "link-button", "data-agenda": e.id }, e.major ? el("strong", {}, e.name) : e.name),
    el("span", { class: "mins" }, agendaWhen(e)));
}

function agendaSheet(view, id) {
  const e = todaysEvents(view).find((x) => x.id === id);
  if (!e) return null;
  const category = view.agenda.categories[e.category] || "Event";
  return [
    el("p", { class: "sheet-kicker" }, e.major ? `${category} · major venue` : category),
    el("h2", {}, e.name),
    el("p", {}, `Today · ${agendaWhen(e)}`),
    e.venue ? el("p", { class: "muted small" }, [e.venue, e.address].filter(Boolean).join(", ")) : null,
    e.station ? el("p", { class: "small" }, `Nearest station: ${e.station.name}, about ${e.station.walk_min} min walk${e.major ? "; expect crowds before and after" : ""}.`) : null,
    e.lat != null ? planHere(view, [e.lon, e.lat], e.name) : null,
    e.url ? el("p", {}, el("a", { href: e.url, target: "_blank", rel: "noopener" }, e.source === "ticketmaster" ? "Tickets and details" : "Event page")) : null,
    el("p", {}, el("a", { href: "#/events" }, "All events this week")),
  ];
}

// The list behind the "Today" chip: the day's major and featured events, then a count.
function todaySheet(view) {
  const events = todaysEvents(view);
  const big = events.filter((e) => e.major || e.featured);
  return [
    el("p", { class: "sheet-kicker" }, "Happening today"),
    el("h2", {}, big.length ? `${plural(big.length, "big event", "big events")} today` : "Today in Toronto"),
    big.length ? el("ul", { class: "sheet-list" }, big.slice(0, 12).map((e) => agendaRow(view, e))) : el("p", { class: "muted" }, "No events at major venues today."),
    events.length > big.length ? el("p", { class: "small" }, `${plural(events.length - big.length, "other event", "other events")} on the map. `, el("a", { href: "#/events" }, "Browse all events")) : null,
    el("p", { class: "muted small" }, "City of Toronto festivals and events, and ticketed events from Ticketmaster; a major venue is an arena or stadium."),
  ];
}

function patioSheet(view, id) {
  const p = view.patios && view.patios.patios[id];
  if (!p) return null;
  const [lon, lat, name, address, kind] = p;
  return [
    el("p", { class: "sheet-kicker" }, `CaféTO patio${kind ? ` · ${kind.toLowerCase()}` : ""}`),
    el("h2", {}, name),
    address ? el("p", { class: "muted small" }, address) : null,
    planHere(view, [lon, lat], name),
    el("p", { class: "muted small" }, "Licensed under the city's CaféTO program; curb-lane and sidewalk patios are seasonal. City of Toronto Open Data."),
  ];
}

const beachPlace = (view, id) => (view.beaches ? view.beaches.beaches.find((x) => x.id === Number(id)) : null);

function beachSheet(view, id) {
  const b = view.beaches;
  const x = beachPlace(view, id);
  if (!x) return null;
  const [latest] = x.recent;
  const verdict = (d) => el("span", { class: `tag ${d.safe ? "ok" : "bad"}` }, d.safe ? "Safe for swimming" : "Unsafe for swimming");
  return [
    el("p", { class: "sheet-kicker" }, "Beach water quality"),
    el("h2", {}, x.name),
    b.in_season
      ? el("p", {}, verdict(latest), ` ${inspectedOn(latest.day)}`)
      : el("p", {}, `The sampling season is over; the last sample was taken on ${inspectedOn(latest.day)}.`),
    el("ul", { class: "sheet-list" }, x.recent.map((d) => el("li", { class: "arrival-row" }, el("span", {}, inspectedOn(d.day)), el("span", { class: "mins" }, `${numberFmt.format(d.ecoli)} E. coli · `, d.safe ? "met the standard" : "over the standard")))),
    planHere(view, [x.lon, x.lat], x.name),
    el("p", { class: "muted small" }, `E. coli per 100 mL, the geometric mean of the beach's sampling sites; Toronto posts a beach as unsafe above ${b.threshold} (Ontario and Canada use 200). Samples are taken in the morning and results arrive the next day. Toronto Public Health, City of Toronto Open Data.`),
  ];
}

function clockText(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return timeFmt.format(new Date(2000, 0, 1, h, m));
}

const recPlace = (view, id) => (view.rec ? view.rec.places.find((p) => p.id === Number(id)) : null);

function recSheet(view, id) {
  const p = recPlace(view, id);
  if (!p) return null;
  const now = nowMinutes();
  const ages = ([low, high]) => (low && high && high < 99 ? `ages ${low} to ${high}` : low ? `ages ${low}+` : null);
  return [
    el("p", { class: "sheet-kicker" }, "Drop-in today"),
    el("h2", {}, p.name),
    p.address ? el("p", { class: "muted small" }, p.address) : null,
    el("ul", { class: "sheet-list" }, p.sessions.map((s) => {
      const on = minutesOf(s.starts) <= now && now < minutesOf(s.ends);
      const over = minutesOf(s.ends) <= now;
      return el("li", { class: `arrival-row${over ? " muted" : ""}` },
        el("span", {}, badgeEl(s.kind, REC_COLOURS[s.kind], "#ffffff", { size: 18 }), ` ${s.title}`, ages(s.ages) ? el("span", { class: "muted small" }, ` · ${ages(s.ages)}`) : null),
        el("span", { class: "mins" }, on ? `now, until ${clockText(s.ends)}` : `${clockText(s.starts)} to ${clockText(s.ends)}`));
    })),
    planHere(view, [p.lon, p.lat], p.name),
    p.url ? el("p", {}, el("a", { href: p.url, target: "_blank", rel: "noopener" }, "Facility page on toronto.ca")) : null,
    el("p", { class: "muted small" }, "Drop-in programs as the city publishes them, refreshed weekly; check the facility page for closures. City of Toronto Open Data."),
  ];
}

function cityChips(rerender, view) {
  const f = mapState.city;
  const toggle = (key) => () => {
    f[key] = !f[key];
    if (!f.skate && !f.swim) { f.skate = true; f.swim = true; }
    showCity(view);
    rerender();
  };
  return [
    ...Object.entries(REC_LABELS).map(([kind, label]) => chip([badgeEl(kind, REC_COLOURS[kind], "#ffffff", { size: 20 }), label], f[kind], toggle(kind), { class: "chip kind-chip" })),
    chip([badgeEl("beach", BEACH_COLOURS.safe, "#ffffff", { size: 20 }), "Beaches"], f.beach, () => { f.beach = !f.beach; showCity(view); rerender(); }, { class: "chip kind-chip" }),
    chip([badgeEl("event", EVENT_COLOUR, "#ffffff", { size: 20 }), "Events"], f.events, () => { f.events = !f.events; showCity(view); rerender(); }, { class: "chip kind-chip", title: "Today's events" }),
    (() => {
      const today = todaysEvents(view);
      const major = today.filter((e) => e.major || e.featured).length; // As in the Today list.
      return today.length ? chip([badgeEl("event", EVENT_COLOUR, "#ffffff", { size: 20 }), major ? `Today: ${plural(major, "big event", "big events")}` : `Today: ${today.length}`], false, () => openSheet(view, "today"), { class: "chip kind-chip", title: "What is on today" }) : null;
    })(),
    chip([badgeEl("patio", PATIO_COLOUR, "#ffffff", { size: 20 }), "Patios"], f.patio, () => { f.patio = !f.patio; showCity(view); rerender(); }, { class: "chip kind-chip", title: "CaféTO patios, from zoom 13" }),
    chip([badgeEl("clock", "#16a34a", "#ffffff", { size: 20 }), "On now"], f.now, toggle("now"), { class: "chip kind-chip", title: "Only places with a session on now" }),
  ];
}

function cityPanel(rerender, view) {
  return [
    el("div", { class: "panel-head" },
      el("p", { class: "panel-heading" }, "City map"),
      el("button", { type: "button", class: "panel-close", "aria-label": "Close city map filters" }, iconSvg("close", { size: 18 }))),
    el("p", { class: "muted small" }, "Drop-in skating and swimming today at city rinks, pools and community centres. Use the chips under the search to choose what is shown."),
    el("ul", { class: "legend-list compact" },
      legendRow(badgeEl("skate", REC_COLOURS.skate, "#ffffff", { size: 20 }), "Skating later today"),
      legendRow(badgeEl("swim", REC_COLOURS.swim, "#ffffff", { size: 20 }), "Swimming later today"),
      legendRow(badgeEl("clock", "#16a34a", "#ffffff", { size: 20 }), "Green ring: a session is on now"),
      legendRow(badgeEl("swim", REC_COLOURS.swim, "#ffffff", { size: 20, hollow: true }), "Hollow: today's sessions are over"),
      legendRow(badgeEl("beach", BEACH_COLOURS.safe, "#ffffff", { size: 20 }), "Beach: latest sample met the E. coli standard"),
      legendRow(badgeEl("beach", BEACH_COLOURS.unsafe, "#ffffff", { size: 20 }), "Beach: latest sample over the standard"),
      legendRow(badgeEl("beach", BEACH_COLOURS.off, "#ffffff", { size: 20, hollow: true }), "Beach: out of the sampling season"),
      legendRow(badgeEl("patio", PATIO_COLOUR, "#ffffff", { size: 20 }), "CaféTO patio, shown when zoomed in"),
      legendRow(badgeEl("event", EVENT_COLOUR, "#ffffff", { size: 20 }), "Event today; a yellow ring marks a major venue")),
  ];
}

// The weather map: ECCC's rain and snow radar for the last hour, played as a loop, the
// Air Quality Health Index at each Toronto station, and a card with the conditions,
// forecast, warnings and what the findings say this weather tends to do.
const RADAR_STEP_MS = 650;
// The official AQHI colour scale (Environment and Climate Change Canada): blues for low
// risk (1 to 3), yellows and orange for moderate (4 to 6), reds for high (7 to 10) and dark
// red above 10. AQHI_COLOURS gives each risk band its middle colour.
const AQHI_SCALE = ["#00ccff", "#0099cc", "#006699", "#ffff00", "#ffcc00", "#ff9933", "#ff6666", "#ff0000", "#cc0000", "#990000", "#660000"];
const aqhiColour = (aqhi) => AQHI_SCALE[Math.max(1, Math.min(11, Math.round(aqhi))) - 1];
const aqhiInk = (aqhi) => (Math.round(aqhi) >= 4 && Math.round(aqhi) <= 6 ? "#141d3b" : "#ffffff");
const AQHI_COLOURS = { Low: AQHI_SCALE[1], Moderate: AQHI_SCALE[4], High: AQHI_SCALE[7], "Very high": AQHI_SCALE[10] };
const radarTimeFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "numeric", minute: "2-digit" });
const radarUrl = (kind, at) => `/api/radar/${kind}/${Math.round(Date.parse(at) / 1000)}.png`;
const RADAR_CORNERS = [[-80.1, 44.15], [-78.7, 44.15], [-78.7, 43.25], [-80.1, 43.25]];
// The forecast: ECCC's HRDPS model, hour by hour for the next twelve hours. Precipitation is
// drawn as a soft surface through the model's grid points (a heatmap weighted by each
// point's amount, its radius two grid cells so neighbouring points blend); wind as
// particles that drift with it.
const FORECAST_STEP_MS = 1100;
const PRECIP_STEPS = [0.1, "#a9d0f6", 0.5, "#58a6f0", 2, "#2f6fb8", 5, "#1d2a52", 10, "#e8336d"];
const forecastMode = () => mapState.weatherMode !== "radar";

function addWeatherLayers(view) {
  const map = view.map;
  // Radar layers are added with their first frame (showRadarFrame): an image source needs one.
  map.addSource("precip-grid", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "precip-grid", type: "heatmap", source: "precip-grid", paint: {
    "heatmap-weight": ["interpolate", ["linear"], ["get", "mm"], 0.1, 0.15, 0.5, 0.35, 2, 0.6, 5, 0.85, 10, 1],
    "heatmap-intensity": 0.4,
    "heatmap-color": ["interpolate", ["linear"], ["heatmap-density"],
      0, "rgba(169,208,246,0)", 0.08, "rgba(169,208,246,0.45)", 0.3, "rgba(88,166,240,0.6)",
      0.6, "rgba(47,111,184,0.7)", 0.85, "rgba(29,42,82,0.75)", 1, "rgba(232,51,109,0.8)"],
    "heatmap-opacity": 0.85,
  } }, "trains-halo");
  map.addSource("aqhi", { type: "geojson", data: featureCollection([]) });
  map.addLayer({ id: "aqhi-dot", type: "circle", source: "aqhi", paint: {
    "circle-radius": 18, "circle-color": ["get", "colour"], "circle-stroke-color": mapCasing(), "circle-stroke-width": 2,
  } }, "trains-halo");
  map.addLayer({ id: "aqhi-value", type: "symbol", source: "aqhi", layout: {
    "text-field": ["format", ["get", "value"], {}, "\n", {}, "AQHI", { "font-scale": 0.6 }], "text-font": ["Noto Sans Medium"], "text-size": 13, "text-line-height": 1, "text-allow-overlap": true,
  }, paint: { "text-color": ["get", "ink"] } }, "trains-halo");
  applyLayerToggles(map);
  if (mapState.kind === "weather") loadWeather(view, { open: true });
}

async function loadWeather(view, { open = false } = {}) {
  if (mapState.kind !== "weather" || !view.map) {
    stopRadar(view);
    stopWind(view);
    stopClouds(view);
    return;
  }
  try {
    const [w, air, found] = await Promise.all([api("/api/weather"), api("/api/air").catch(() => null), api("/api/findings").catch(() => null)]);
    view.weather = w.weather;
    view.air = air && air.air;
    view.findings = found ? found.findings : [];
  } catch {
    return; /* Tried again the next time the weather map opens. */
  }
  const stations = (view.air && view.air.stations) || [];
  view.map.getSource("aqhi")?.setData(featureCollection(stations.filter((s) => s.point).map((s) =>
    point(s.point, { value: Math.round(s.aqhi) > 10 ? "10+" : String(Math.round(s.aqhi)), colour: aqhiColour(s.aqhi), ink: aqhiInk(s.aqhi), name: s.name }))));
  const frames = (view.weather && view.weather.radar.frames) || { rain: [], snow: [] };
  view.radarFrames = frames.rain.length >= frames.snow.length ? frames.rain : frames.snow;
  for (const kind of ["rain", "snow"]) for (const at of frames[kind]) new Image().src = radarUrl(kind, at); // Preload the loop.
  view.radarIndex = Math.max(0, view.radarFrames.length - 1);
  const grid = view.weather && view.weather.grid;
  view.gridHours = grid ? grid.hours.filter((h) => Date.parse(h.at) > Date.now() - 3600e3) : [];
  view.gridIndex = 0;
  view.precipCells = new Map();
  showRadarFrame(view);
  showForecastHour(view);
  startWind(view);
  startClouds(view);
  if (!forecastMode() && !reduceMotion() && mapState.weatherPlaying !== false) startRadar(view);
  if (open && view.weather) openSheet(view, "weather");
  if (view.renderChips) view.renderChips();
}

// Shows frame `view.radarIndex` of each kind: the frame at that time, or the nearest earlier.
function showRadarFrame(view) {
  const frames = (view.weather && view.weather.radar.frames) || { rain: [], snow: [] };
  const at = view.radarFrames && view.radarFrames[view.radarIndex];
  for (const kind of ["rain", "snow"]) {
    const list = frames[kind].filter((t) => !at || Date.parse(t) <= Date.parse(at) + 1000);
    const pick = list[list.length - 1];
    const id = `radar-${kind}`;
    const source = view.map.getSource(id);
    if (pick && !source) {
      view.map.addSource(id, { type: "image", url: radarUrl(kind, pick), coordinates: RADAR_CORNERS });
      view.map.addLayer({ id, type: "raster", source: id, paint: { "raster-opacity": 0.78, "raster-fade-duration": 0 } }, "trains-halo");
      applyLayerToggles(view.map);
    } else if (pick) {
      source.updateImage({ url: radarUrl(kind, pick) });
    }
    if (view.map.getLayer(id)) view.map.setPaintProperty(id, "raster-opacity", pick ? 0.78 : 0);
  }
  const label = view.page.querySelector(".radar-time");
  if (label && !forecastMode()) label.textContent = at ? `Radar ${radarTimeFmt.format(new Date(at))}` : "No radar";
}

// The forecast hour on the map: its precipitation cells, and the wind the particles follow.
function forecastHour(view) {
  const hours = view.gridHours || [];
  return forecastMode() ? hours[view.gridIndex] : hours[0];
}

function showForecastHour(view) {
  const hour = forecastHour(view);
  const grid = view.weather && view.weather.grid;
  if (!grid || !hour) {
    view.map.getSource("precip-grid")?.setData(featureCollection([]));
    return;
  }
  if (!view.precipRadius) {
    // Two grid cells, in pixels, at each zoom (a cell's width doubles with each zoom level).
    const cellPx = (zoom) => (grid.dx * 512 * 2 ** zoom) / 360;
    view.map.setPaintProperty("precip-grid", "heatmap-radius", ["interpolate", ["exponential", 2], ["zoom"], 6, 2 * cellPx(6), 16, 2 * cellPx(16)]);
    view.precipRadius = true;
  }
  if (!view.precipCells.has(hour.at)) {
    const cells = [];
    hour.precip.forEach((mm, i) => {
      if (mm < 0.1) return;
      const x = grid.west + (i % grid.width + 0.5) * grid.dx;
      const y = grid.north - (Math.floor(i / grid.width) + 0.5) * grid.dy;
      cells.push(point([x, y], { mm }));
    });
    view.precipCells.set(hour.at, featureCollection(cells));
  }
  const cells = view.precipCells.get(hour.at);
  view.map.getSource("precip-grid")?.setData(cells);
  const label = view.page.querySelector(".radar-time");
  if (label && forecastMode()) label.textContent = forecastLabel(view);
}

// Wind particles on a canvas over the map. Each particle drifts with the forecast wind at its
// position (bilinear in the model grid) at a screen speed proportional to the wind speed, and
// leaves a fading trail; faster wind is drawn in the brand colour. One particle per 4,800
// square pixels, at most 800. With reduced motion the streaks are drawn once, without
// moving.
const WIND_FRAME_MS = 33;

function windAt(grid, hour, lon, lat) {
  const gx = (lon - grid.west) / grid.dx - 0.5;
  const gy = (grid.north - lat) / grid.dy - 0.5;
  if (gx < 0 || gy < 0 || gx > grid.width - 1 || gy > grid.height - 1) return null;
  const x0 = Math.floor(gx), y0 = Math.floor(gy);
  const x1 = Math.min(x0 + 1, grid.width - 1), y1 = Math.min(y0 + 1, grid.height - 1);
  const fx = gx - x0, fy = gy - y0;
  const mix = (a) => {
    const i = (x, y) => a[y * grid.width + x];
    return (i(x0, y0) * (1 - fx) + i(x1, y0) * fx) * (1 - fy) + (i(x0, y1) * (1 - fx) + i(x1, y1) * fx) * fy;
  };
  return [mix(hour.u), mix(hour.v)];
}

function startWind(view) {
  const grid = view.weather && view.weather.grid;
  if (!grid || !view.map || mapState.weatherWind === false) return stopWind(view);
  const container = view.map.getContainer();
  let canvas = container.querySelector(".wind-canvas");
  if (!canvas) {
    canvas = el("canvas", { class: "wind-canvas", "aria-hidden": "true" });
    container.appendChild(canvas);
  }
  canvas.hidden = false;
  if (view.wind) return; // Already running.
  const ctx = canvas.getContext("2d");
  const dark = prefersDark();
  const colours = dark ? ["rgba(238,241,248,0.5)", "rgba(238,241,248,0.85)", "rgba(255,111,154,0.95)"]
    : ["rgba(76,87,117,0.45)", "rgba(20,29,59,0.75)", "rgba(232,51,109,0.9)"];
  const state = { particles: [], last: 0, frame: 0 };
  view.wind = state;
  const resize = () => {
    const ratio = window.devicePixelRatio || 1;
    canvas.width = container.clientWidth * ratio;
    canvas.height = container.clientHeight * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    const count = Math.min(800, Math.round(container.clientWidth * container.clientHeight / 4800));
    state.particles = Array.from({ length: count }, () => spawn({}));
  };
  const spawn = (p) => {
    const b = view.map.getBounds();
    p.lon = Math.max(b.getWest(), grid.west) + Math.random() * (Math.min(b.getEast(), grid.west + grid.width * grid.dx) - Math.max(b.getWest(), grid.west));
    p.lat = Math.max(b.getSouth(), grid.north - grid.height * grid.dy) + Math.random() * (Math.min(b.getNorth(), grid.north) - Math.max(b.getSouth(), grid.north - grid.height * grid.dy));
    p.age = Math.floor(Math.random() * 140);
    return p;
  };
  // One step of every particle; returns segments by colour.
  const step = () => {
    const hour = forecastHour(view);
    const segments = [[], [], []];
    if (!hour) return segments;
    const zoom = view.map.getZoom();
    for (const p of state.particles) {
      const wind = windAt(grid, hour, p.lon, p.lat);
      if (!wind || ++p.age > 140) {
        spawn(p);
        p.age = 0;
        continue;
      }
      const [u, v] = wind;
      const speed = Math.hypot(u, v);
      const metresPerPixel = 40075016 * Math.cos(p.lat * Math.PI / 180) / (512 * 2 ** zoom);
      const scale = 0.22 * metresPerPixel / 111320;
      const from = view.map.project([p.lon, p.lat]);
      p.lon += u * scale / Math.cos(p.lat * Math.PI / 180);
      p.lat += v * scale;
      const to = view.map.project([p.lon, p.lat]);
      segments[speed * 3.6 < 12 ? 0 : speed * 3.6 < 28 ? 1 : 2].push(from.x, from.y, to.x, to.y);
    }
    return segments;
  };
  const draw = (segments) => {
    ctx.lineWidth = 1.2;
    ctx.lineCap = "round";
    segments.forEach((list, i) => {
      if (!list.length) return;
      ctx.strokeStyle = colours[i];
      ctx.beginPath();
      for (let k = 0; k < list.length; k += 4) {
        ctx.moveTo(list[k], list[k + 1]);
        ctx.lineTo(list[k + 2], list[k + 3]);
      }
      ctx.stroke();
    });
  };
  const still = () => { // Reduced motion: short streaks, drawn once.
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const p of state.particles) p.age = 0;
    for (let i = 0; i < 12; i += 1) draw(step());
  };
  const tick = (time) => {
    if (view.wind !== state) return;
    if (mapState.kind !== "weather") return stopWind(view);
    state.raf = requestAnimationFrame(tick);
    if (document.hidden || time - state.last < WIND_FRAME_MS) return;
    state.last = time;
    ctx.save();
    ctx.globalCompositeOperation = "destination-in";
    ctx.fillStyle = "rgba(0,0,0,0.955)"; // Fade the trails.
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    draw(step());
  };
  state.onMove = () => ctx.clearRect(0, 0, canvas.width, canvas.height);
  state.onMoveEnd = () => {
    for (const p of state.particles) spawn(p);
    if (reduceMotion()) still();
  };
  state.onResize = () => {
    resize();
    if (reduceMotion()) still();
  };
  view.map.on("move", state.onMove);
  view.map.on("moveend", state.onMoveEnd);
  view.map.on("resize", state.onResize);
  resize();
  if (reduceMotion()) still();
  else state.raf = requestAnimationFrame(tick);
}

function stopWind(view) {
  const state = view.wind;
  if (state) {
    cancelAnimationFrame(state.raf);
    view.map.off("move", state.onMove);
    view.map.off("moveend", state.onMoveEnd);
    view.map.off("resize", state.onResize);
    view.wind = null;
  }
  const canvas = view.map && view.map.getContainer().querySelector(".wind-canvas");
  if (canvas) {
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
    canvas.hidden = true;
  }
}

// Clouds from the forecast's total cover, drawn on a canvas under the wind. Each point's
// cloudiness is a fixed noise pattern (soft blobs a few kilometres across) shown wherever
// it exceeds one minus the cover there, so 100% cover is overcast and 30% is scattered
// patches; the pattern drifts with the wind at the map's centre, sped up CLOUD_TIME times.
// It is drawn at a quarter of the screen's resolution and scaled up, which also softens it.
const CLOUD_FRAME_MS = 100;
const CLOUD_SCALE = 4;
const CLOUD_TIME = 240;
const CLOUD_NOISE_M = 220; // Metres per noise pixel: the 128-pixel pattern repeats every 28 km.
let cloudPattern = null;

function cloudNoise() {
  if (cloudPattern) return cloudPattern;
  const N = 128;
  const out = new Float32Array(N * N);
  let total = 0;
  for (const [period, weight] of [[32, 0.5], [16, 0.27], [8, 0.15], [4, 0.08]]) {
    const cells = N / period;
    const lattice = Array.from({ length: cells * cells }, () => Math.random());
    const at = (i, j) => lattice[((j + cells) % cells) * cells + ((i + cells) % cells)];
    const ease = (t) => t * t * (3 - 2 * t);
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const gx = x / period, gy = y / period;
        const i = Math.floor(gx), j = Math.floor(gy);
        const fx = ease(gx - i), fy = ease(gy - j);
        const top = at(i, j) * (1 - fx) + at(i + 1, j) * fx;
        const bottom = at(i, j + 1) * (1 - fx) + at(i + 1, j + 1) * fx;
        out[y * N + x] += weight * (top * (1 - fy) + bottom * fy);
      }
    }
    total += weight;
  }
  for (let k = 0; k < out.length; k++) out[k] /= total;
  cloudPattern = { N, values: out };
  return cloudPattern;
}

function noiseAt(pattern, x, y) {
  const { N, values } = pattern;
  const fx0 = ((x % N) + N) % N, fy0 = ((y % N) + N) % N;
  const x0 = Math.floor(fx0), y0 = Math.floor(fy0);
  const x1 = (x0 + 1) % N, y1 = (y0 + 1) % N;
  const fx = fx0 - x0, fy = fy0 - y0;
  return (values[y0 * N + x0] * (1 - fx) + values[y0 * N + x1] * fx) * (1 - fy) + (values[y1 * N + x0] * (1 - fx) + values[y1 * N + x1] * fx) * fy;
}

function gridValue(grid, values, lon, lat) {
  const gx = (lon - grid.west) / grid.dx - 0.5;
  const gy = (grid.north - lat) / grid.dy - 0.5;
  if (gx < -0.5 || gy < -0.5 || gx > grid.width - 0.5 || gy > grid.height - 0.5) return null;
  const cx = Math.max(0, Math.min(grid.width - 1, gx)), cy = Math.max(0, Math.min(grid.height - 1, gy));
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const x1 = Math.min(x0 + 1, grid.width - 1), y1 = Math.min(y0 + 1, grid.height - 1);
  const fx = cx - x0, fy = cy - y0;
  const v = (x, y) => values[y * grid.width + x];
  return (v(x0, y0) * (1 - fx) + v(x1, y0) * fx) * (1 - fy) + (v(x0, y1) * (1 - fx) + v(x1, y1) * fx) * fy;
}

function startClouds(view) {
  const grid = view.weather && view.weather.grid;
  if (!grid || !view.map || mapState.weatherClouds === false) return stopClouds(view);
  const container = view.map.getContainer();
  let canvas = container.querySelector(".cloud-canvas");
  if (!canvas) {
    canvas = el("canvas", { class: "cloud-canvas", "aria-hidden": "true" });
    const wind = container.querySelector(".wind-canvas");
    if (wind) container.insertBefore(canvas, wind);
    else container.appendChild(canvas);
  }
  canvas.hidden = false;
  if (view.clouds) return;
  const ctx = canvas.getContext("2d");
  const pattern = cloudNoise();
  const dark = prefersDark();
  const tint = dark ? [214, 220, 232] : [96, 108, 132];
  const strength = dark ? 0.4 : 0.3;
  const state = { offX: 0, offY: 0, last: 0 };
  view.clouds = state;
  state.draw = () => {
    const hour = forecastHour(view);
    const w = Math.max(1, Math.ceil(container.clientWidth / CLOUD_SCALE));
    const h = Math.max(1, Math.ceil(container.clientHeight / CLOUD_SCALE));
    if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h];
    if (!hour || !hour.cloud) return ctx.clearRect(0, 0, w, h);
    const nw = view.map.unproject([0, 0]), se = view.map.unproject([container.clientWidth, container.clientHeight]);
    const mx = 111320 * Math.cos((nw.lat * Math.PI) / 180), my = 110540;
    const image = ctx.createImageData(w, h);
    const px = image.data;
    for (let y = 0; y < h; y++) {
      const lat = nw.lat + ((se.lat - nw.lat) * (y + 0.5)) / h;
      for (let x = 0; x < w; x++) {
        const lon = nw.lng + ((se.lng - nw.lng) * (x + 0.5)) / w;
        const cover = gridValue(grid, hour.cloud, lon, lat);
        if (!cover) continue;
        const n = noiseAt(pattern, (lon * mx - state.offX) / CLOUD_NOISE_M, (lat * my - state.offY) / CLOUD_NOISE_M);
        const edge = 1 - cover / 100;
        const t = Math.max(0, Math.min(1, (n - edge + 0.18) / 0.3));
        // Texture: thicker where the pattern is high, so even full cover shows cloud shapes.
        const alpha = t * t * (3 - 2 * t) * Math.max(0, Math.min(1, 1.9 * n - 0.35)) * strength;
        if (alpha < 0.01) continue;
        const k = (y * w + x) * 4;
        px[k] = tint[0];
        px[k + 1] = tint[1];
        px[k + 2] = tint[2];
        px[k + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(image, 0, 0);
  };
  const tick = (time) => {
    if (view.clouds !== state) return;
    if (mapState.kind !== "weather") return stopClouds(view);
    state.raf = requestAnimationFrame(tick);
    if (document.hidden || time - state.last < CLOUD_FRAME_MS) return;
    const seconds = state.last ? (time - state.last) / 1000 : 0;
    state.last = time;
    const hour = forecastHour(view);
    const centre = view.map.getCenter();
    const wind = hour && windAt(grid, hour, centre.lng, centre.lat);
    if (wind) {
      state.offX += wind[0] * seconds * CLOUD_TIME;
      state.offY += wind[1] * seconds * CLOUD_TIME;
    }
    state.draw();
  };
  state.onMoveEnd = () => state.draw();
  view.map.on("moveend", state.onMoveEnd);
  if (reduceMotion()) state.draw();
  else state.raf = requestAnimationFrame(tick);
}

function stopClouds(view) {
  const state = view.clouds;
  if (state) {
    cancelAnimationFrame(state.raf);
    view.map.off("moveend", state.onMoveEnd);
    view.clouds = null;
  }
  const canvas = view.map && view.map.getContainer().querySelector(".cloud-canvas");
  if (canvas) {
    canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
    canvas.hidden = true;
  }
}

function startRadar(view) {
  stopRadar(view);
  if (forecastMode()) {
    const count = (view.gridHours || []).length;
    if (count < 2) return;
    view.radarTimer = setInterval(() => {
      if (mapState.kind !== "weather") return stopRadar(view);
      view.gridIndex = (view.gridIndex + 1) % count;
      showForecastHour(view);
      if (reduceMotion() && view.wind) view.wind.onMoveEnd();
    }, FORECAST_STEP_MS);
    return;
  }
  if (!view.radarFrames || view.radarFrames.length < 2) return;
  view.radarTimer = setInterval(() => {
    if (mapState.kind !== "weather") return stopRadar(view);
    // Hold the newest frame a little longer, so the loop reads as "up to now".
    view.radarIndex = view.radarIndex >= view.radarFrames.length - 1 ? 0 : view.radarIndex + 1;
    showRadarFrame(view);
  }, RADAR_STEP_MS);
}

function stopRadar(view) {
  if (view.radarTimer) clearInterval(view.radarTimer);
  view.radarTimer = null;
}

function forecastLabel(view) {
  const hour = forecastHour(view);
  if (!hour) return "Forecast";
  const dry = view.gridHours.every((h) => !h.precip.some((mm) => mm >= 0.1));
  return `${view.gridIndex ? radarTimeFmt.format(new Date(hour.at)) : "Now"}${dry ? " · dry" : ""}`;
}

// The forecast hour is chosen with a slider; the past hour's radar plays as a loop.
function forecastSlider(view) {
  const count = (view.gridHours || []).length;
  if (count < 2) return el("span", { class: "chip kind-chip radar-time", "aria-live": "off" }, "Forecast");
  const input = el("input", { type: "range", min: "0", max: String(count - 1), step: "1", value: String(view.gridIndex || 0), "aria-label": "Forecast hour" });
  input.addEventListener("input", () => {
    view.gridIndex = Number(input.value);
    showForecastHour(view);
    if (reduceMotion() && view.wind) view.wind.onMoveEnd();
    if (view.clouds) view.clouds.draw();
  });
  return el("label", { class: "chip kind-chip forecast-slider" }, el("span", { class: "radar-time", "aria-live": "off" }, forecastLabel(view)), input);
}

function weatherChips(rerender, view) {
  const playing = Boolean(view.radarTimer);
  return [
    forecastMode() ? forecastSlider(view) : [
      chip([iconSvg(playing ? "close" : "right", { size: 16 }), playing ? "Pause" : "Play"], playing, () => {
        if (view.radarTimer) {
          stopRadar(view);
          mapState.weatherPlaying = false;
        } else {
          mapState.weatherPlaying = true;
          startRadar(view);
        }
        rerender();
      }, { class: "chip kind-chip", title: "Play or pause the loop" }),
      el("span", { class: "chip kind-chip radar-time", "aria-live": "off" }, "Radar")],
    ...[["radar", "Past hour", "Rain and snow on the radar over the last hour"], ["forecast", "Next 12 hours", "Forecast precipitation and wind, hour by hour"]].map(([mode, label, title]) =>
      chip(label, (mode === "radar") !== forecastMode(), () => {
        mapState.weatherMode = mode;
        view.gridIndex = 0;
        applyLayerToggles(view.map);
        showRadarFrame(view);
        showForecastHour(view);
        stopRadar(view);
        if (!forecastMode() && !reduceMotion() && mapState.weatherPlaying !== false) startRadar(view);
        if (view.wind && reduceMotion()) view.wind.onMoveEnd();
        rerender();
      }, { class: "chip kind-chip", title })),
    chip("Clouds", mapState.weatherClouds !== false, () => {
      mapState.weatherClouds = mapState.weatherClouds === false;
      if (mapState.weatherClouds) startClouds(view);
      else stopClouds(view);
      rerender();
    }, { class: "chip kind-chip", title: "Show the forecast cloud cover, drifting with the wind" }),
    chip("Wind", mapState.weatherWind !== false, () => {
      mapState.weatherWind = mapState.weatherWind === false;
      if (mapState.weatherWind) startWind(view);
      else stopWind(view);
      rerender();
    }, { class: "chip kind-chip", title: "Show the wind as moving particles" }),
    chip([iconSvg("cloud", { size: 16 }), "Details"], false, () => openSheet(view, "weather"), { class: "chip kind-chip" }),
  ];
}

function weatherPanel() {
  return [
    el("div", { class: "panel-head" },
      el("p", { class: "panel-heading" }, "Weather map"),
      el("button", { type: "button", class: "panel-close", "aria-label": "Close weather map legend" }, iconSvg("close", { size: 18 }))),
    el("p", { class: "muted small" }, "Next 12 hours: precipitation and wind from Environment Canada's high-resolution forecast model, hour by hour. Past hour: rain and snow from the radar, every six minutes, with stronger colours for heavier precipitation. Moving lines follow the forecast wind; the faster the wind, the faster and darker they move, and above about 28 km/h they turn raspberry. Circles are the Air Quality Health Index at each Toronto station."),
    el("ul", { class: "legend-list compact" }, [[0.1, "Light, under 0.5 mm an hour"], [0.5, "Moderate, 0.5 to 2 mm"], [2, "Heavy, 2 to 5 mm"], [5, "Very heavy, 5 mm or more"]].map(([mm, text]) =>
      legendRow(el("span", { class: "legend-dot", style: { background: PRECIP_STEPS[PRECIP_STEPS.indexOf(mm) + 1], borderRadius: "3px" } }), `Forecast precipitation: ${text.charAt(0).toLowerCase()}${text.slice(1)}`))),
    el("ul", { class: "legend-list compact" }, Object.entries(AQHI_COLOURS).map(([risk, colour]) => legendRow(el("span", { class: "legend-dot", style: { background: colour } }), `Air quality: ${risk.toLowerCase()} risk`))),
    el("p", { class: "muted small" }, "Environment and Climate Change Canada (MSC GeoMet), Open Government Licence – Canada. Images are served from this site."),
  ];
}

// Twelve hours at a glance: temperature as a line, chance of precipitation as bars.
function hourChart(hours) {
  const temps = hours.map((h) => h.temperature).filter((t) => t != null);
  if (hours.length < 3 || !temps.length) return null;
  const W = 320, H = 86, top = 18, base = 70;
  const lo = Math.min(...temps) - 1, hi = Math.max(...temps) + 1;
  const x = (i) => 10 + (i * (W - 20)) / (hours.length - 1);
  const y = (t) => base - ((t - lo) / (hi - lo)) * (base - top);
  const bars = hours.map((h, i) => {
    const chance = h.precip_chance || 0;
    const bar = svgNode("rect", { class: "rain-bar", x: x(i) - 7, y: base - (chance / 100) * (base - top), width: 14, height: (chance / 100) * (base - top), rx: 2 });
    bar.style.setProperty("--k", i);
    return bar;
  });
  const points = hours.map((h, i) => (h.temperature == null ? null : `${x(i).toFixed(1)},${y(h.temperature).toFixed(1)}`)).filter(Boolean);
  const warmest = hours.reduce((a, h, i) => (h.temperature != null && (a < 0 || h.temperature > hours[a].temperature) ? i : a), -1);
  return el("figure", { class: "hour-chart chart-draw" },
    svgNode("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Temperature and chance of precipitation over the next hours" },
      bars,
      svgNode("polyline", { class: "temp-line", points: points.join(" "), pathLength: 1 }),
      warmest >= 0 ? svgNode("text", { class: "temp-label", x: x(warmest), y: y(hours[warmest].temperature) - 6, "text-anchor": "middle" }, `${Math.round(hours[warmest].temperature)}°`) : null,
      svgNode("line", { class: "chart-base", x1: 0, x2: W, y1: base, y2: base })));
}

// Inspections over time: one mark per inspection, placed by date, coloured by result and
// as tall as its number of infractions.
function inspectionTimeline(inspections) {
  if (inspections.length < 2) return null;
  const days = inspections.map((i) => Date.parse(`${String(i.inspected_on).slice(0, 10)}T12:00:00Z`));
  const first = Math.min(...days), last = Math.max(...days, first + 864e5);
  const most = Math.max(1, ...inspections.map((i) => i.infractions.length));
  const W = 320, H = 54;
  const marks = inspections.map((i, k) => {
    const level = foodLevel(i.status);
    const height = 8 + (i.infractions.length / most) * (H - 22);
    const mark = svgNode("rect", { class: `inspect-mark ${level}`, x: 8 + ((days[k] - first) / (last - first)) * (W - 22), y: H - 12 - height, width: 6, height, rx: 2 });
    mark.style.setProperty("--k", k);
    return svgNode("g", {}, svgNode("title", {}, `${inspectedOn(i.inspected_on)}: ${i.status}, ${plural(i.infractions.length, "infraction", "infractions")}`), mark);
  });
  const year = (t) => new Date(t).getUTCFullYear();
  return el("figure", { class: "inspect-timeline chart-draw" },
    svgNode("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Inspection results over time" },
      svgNode("line", { class: "chart-base", x1: 0, x2: W, y1: H - 12, y2: H - 12 }), marks,
      svgNode("text", { class: "tick", x: 4, y: H - 1 }, String(year(first))),
      svgNode("text", { class: "tick", x: W - 4, y: H - 1, "text-anchor": "end" }, String(year(last)))));
}

const hourShortFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "numeric" });

// What the findings say this weather tends to do, for the coming day.
function weatherEffects(page, findings) {
  const by = Object.fromEntries((findings || []).map((f) => [f.id, f]));
  const soon = page.hourly.slice(0, 18);
  const daily = page.daily.slice(0, 2);
  const wet = soon.some((h) => (h.precip_chance || 0) >= 60) || daily.some((d) => d.precip.length);
  const snow = daily.some((d) => d.precip.some((p) => /snow|flurr/i.test(p))) || soon.some((h) => /snow|flurr/i.test(h.condition || ""));
  const temps = soon.map((h) => h.temperature).filter((t) => t != null);
  const freezeThaw = temps.length && Math.min(...temps) < 0 && Math.max(...temps) > 0;
  const month = new Date().getMonth() + 1;
  const effects = [];
  const add = (id, text) => by[id] && effects.push(el("li", {}, text, " ", el("a", { href: `#/findings` }, "Finding")));
  if (wet && !snow) add("bikeshare-weather", `Rain is in the forecast. On wet days Bike Share has about ${by["bikeshare-weather"]?.numbers.wet_fewer_pct}% fewer trips than on dry days at the same temperature.`);
  if (snow) add("snow-delays", `Snow is possible. On snowy winter days, subway delays have added up to about ${by["snow-delays"]?.numbers.snow_more_minutes_pct}% more delay time.`);
  if (wet && month >= 6 && month <= 9) add("beach-rain", `After heavy rain, beaches fail the E. coli standard far more often (${by["beach-rain"]?.numbers.wet_unsafe_pct}% of beach days after 10 mm, against ${by["beach-rain"]?.numbers.dry_unsafe_pct}% after a dry day).`);
  if (freezeThaw) add("potholes", "Temperatures cross zero: freeze-thaw days are followed by more pothole reports.");
  return effects;
}

// The Air Quality Health Index: what the numbers on the weather map mean, and each station's.
const AQHI_BANDS = [
  ["Low", "1 to 3", "Ideal for outdoor activities."],
  ["Moderate", "4 to 6", "No need to change outdoor plans unless you have symptoms; people at higher risk may want to do less."],
  ["High", "7 to 10", "Consider doing less strenuous activity outdoors, especially if you have symptoms."],
  ["Very high", "Above 10", "Reduce or reschedule strenuous activity outdoors."],
];

function airSection(air) {
  const stations = (air && air.stations) || [];
  if (!stations.length) return null;
  return [
    el("p", { class: "sheet-label" }, "Air quality (AQHI)"),
    el("p", { class: "muted small" }, "The numbers in the circles on the map are the Air Quality Health Index at each Toronto monitoring station: the health risk from air pollution, from 1 (low) to 10 and above (very high)."),
    el("ul", { class: "plain small aqhi-list" }, stations.map((s) => el("li", {},
      el("span", { class: "legend-dot", style: { background: aqhiColour(s.aqhi) }, "aria-hidden": "true" }),
      el("span", {}, el("strong", {}, `${Math.round(s.aqhi)} `), `${s.name} · ${s.risk.toLowerCase()} risk`)))),
    el("ul", { class: "plain small aqhi-bands" }, AQHI_BANDS.map(([risk, range, advice]) => el("li", {},
      el("span", { class: "legend-dot", style: { background: AQHI_COLOURS[risk] }, "aria-hidden": "true" }),
      el("span", {}, el("strong", {}, `${range}, ${risk.toLowerCase()}: `), advice)))),
  ];
}

function weatherSheet(view) {
  const w = view.weather;
  if (!w || !w.page) return [el("p", { class: "sheet-kicker" }, "Weather"), el("p", {}, "The forecast is not available right now.")];
  const p = w.page;
  const round = (t) => (t == null ? "–" : `${Math.round(t)}°`);
  const effects = weatherEffects(p, view.findings);
  return [
    el("p", { class: "sheet-kicker" }, "Weather in Toronto"),
    el("div", { class: "weather-now" },
      el("span", { class: "weather-temp" }, round(p.temperature)),
      el("span", {}, el("strong", {}, p.condition || ""), el("br"), el("span", { class: "muted small" },
        [p.feels_like != null ? `Feels like ${round(p.feels_like)}` : null, p.wind_kmh != null ? `wind ${p.wind_dir ? `${p.wind_dir} ` : ""}${p.wind_kmh} km/h${p.gust_kmh ? `, gusts ${p.gust_kmh}` : ""}` : null, p.humidity != null ? `humidity ${p.humidity}%` : null].filter(Boolean).join(" · ")))),
    p.warnings.length ? p.warnings.map((x) => el("p", { class: "notice" }, el("strong", {}, x.description || x.type || "Weather warning"), x.url ? [" ", el("a", { href: x.url, target: "_blank", rel: "noopener" }, "Details")] : null)) : null,
    el("p", { class: "sheet-label" }, "Next 12 hours"),
    hourChart(p.hourly.slice(0, 12)),
    el("ul", { class: "chart-key small" },
      el("li", { class: "temp" }, "Temperature"),
      el("li", { class: "rain" }, "Chance of rain or snow")),
    el("ol", { class: "hour-strip", "aria-label": "Next hours: temperature and chance of precipitation" }, p.hourly.slice(0, 12).map((h) => el("li", {},
      el("span", { class: "muted small" }, hourShortFmt.format(new Date(h.at))),
      el("strong", {}, round(h.temperature)),
      el("span", { class: "small", title: "Chance of precipitation" }, h.precip_chance ? `${h.precip_chance}%` : "")))),
    airSection(view.air),
    effects.length ? [el("p", { class: "sheet-label" }, "What this weather tends to do"), el("ul", { class: "plain small effects" }, effects)] : null,
    el("ul", { class: "plain small daily" }, p.daily.slice(0, 4).map((d) => el("li", {}, el("strong", {}, `${d.name}: `), d.summary))),
    el("p", { class: "muted small" }, "Environment and Climate Change Canada city page forecast for Toronto; precipitation percentages are its chance of precipitation."),
  ];
}

// The food map's kind chips under the search. With every kind shown, a tap shows only that
// kind; after that, taps add or remove kinds, and removing the last shows them all again.
function foodKindChips(rerender, view) {
  const kinds = mapState.food.kinds;
  return EAT_KINDS.map((k, i) => chip([badgeEl(k.glyph, k.colour, "#ffffff", { size: 20 }), k.short], kinds[i], () => {
    if (kinds.every(Boolean)) kinds.forEach((_, j) => { kinds[j] = j === i; });
    else kinds[i] = !kinds[i];
    if (!kinds.some(Boolean)) kinds.fill(true);
    showEats(view);
    rerender();
  }, { class: "chip kind-chip", title: k.label })).concat(
    chip([badgeEl("notable", NOTABLE_COLOUR, "#141d3b", { size: 20 }), "Notable"], mapState.food.notable, () => {
      mapState.food.notable = !mapState.food.notable;
      showEats(view);
      rerender();
    }, { class: "chip kind-chip", title: "Notable places only" }));
}

function rememberFood(view, id, coord) {
  view.foodCoords = view.foodCoords || new Map();
  view.foodCoords.set(id, coord);
}

function loadFood(view) {
  if (mapState.kind === "food") return loadEats(view);
}

function foodLevel(status) {
  return status === "Pass" ? "pass" : status === "Conditional Pass" ? "conditional" : status === "Closed" ? "closed" : "other";
}

function inspectedOn(day) {
  return fileRangeFmt.format(new Date(`${day}T00:00:00Z`));
}

async function findFood(view, text) {
  if (text.trim().length < 3) return [];
  const centre = view.me || [view.map.getCenter().lng, view.map.getCenter().lat];
  try {
    const body = await api(`/api/food/search?${new URLSearchParams({ q: text, near: `${centre[1].toFixed(5)},${centre[0].toFixed(5)}` })}`);
    return body.premises.map((p) => {
      rememberFood(view, p.premises_id, [p.lon, p.lat]);
      return { id: p.premises_id, name: p.name, detail: `${p.status} on ${inspectedOn(p.inspected_on)} · ${p.address}`, coord: [p.lon, p.lat] };
    });
  } catch {
    return [];
  }
}

function foodStatus(status) {
  const level = foodLevel(status);
  return el("span", { class: `tag${level === "pass" ? " free" : level === "conditional" ? " warn" : level === "closed" ? " bad" : ""}` }, status);
}

const SEVERITY_LABELS = { crucial: "Crucial", significant: "Significant", minor: "Minor", "not applicable": "" };

function infractionRow(f) {
  const court = f.outcome ? [f.outcome, f.fine ? `$${numberFmt.format(Number(f.fine))}` : null].filter(Boolean).join(", ") : null;
  return el("li", { class: "arrival-row" }, el("span", {}, f.infraction, court ? el("span", { class: "muted small" }, ` · ${court}`) : null), el("span", { class: "mins" }, SEVERITY_LABELS[f.severity] || ""));
}

function foodSheet() {
  return [el("p", { class: "sheet-kicker" }, "Food inspection"), el("p", { class: "muted small" }, "Loading inspections…")];
}

function foodSheetBody(view, p) {
  const [latest, ...earlier] = p.inspections;
  return [
    el("p", { class: "sheet-kicker" }, "Food inspection"),
    el("h2", {}, p.name),
    el("p", { class: "muted small" }, p.address),
    p.licensed_since ? el("p", { class: "sheet-label" }, licensedSince(p.licensed_since)) : null,
    view.notableByPid?.has(p.premises_id) ? notableBlock(view.notableByPid.get(p.premises_id)) : null,
    latest
      ? el("div", { class: "sheet-block" },
          el("p", { class: "sheet-label" }, `Latest inspection: ${inspectedOn(latest.inspected_on)}`),
          el("p", {}, foodStatus(latest.status), latest.infractions.length ? ` ${plural(latest.infractions.length, "infraction", "infractions")}` : " No infractions"),
          latest.infractions.length ? el("ul", { class: "sheet-list" }, latest.infractions.map(infractionRow)) : null)
      : null,
    inspectionTimeline(p.inspections),
    earlier.length
      ? [
          el("p", { class: "sheet-label" }, "Earlier inspections"),
          el("ul", { class: "sheet-list" }, earlier.map((i) => el("li", { class: "arrival-row" }, el("span", {}, `${inspectedOn(i.inspected_on)} `, foodStatus(i.status)), el("span", { class: "mins" }, i.infractions.length ? plural(i.infractions.length, "infraction", "infractions") : "None")))),
        ]
      : null,
    p.inspections_total > p.inspections.length ? el("p", { class: "muted small" }, `${p.inspections_total} inspections on record; the latest ${p.inspections.length} are shown.`) : null,
    p.listed ? null : el("p", { class: "muted small" }, "No longer in the city's current list of food premises."),
    planHere(view, [p.lon, p.lat], p.name),
    el("p", { class: "muted small" }, "Each result is from its inspection date; premises are inspected again, and a closed premises reopens once it passes. Toronto Public Health DineSafe, City of Toronto Open Data."),
    p.licensed_since ? el("p", { class: "muted small" }, "Licensed since: the earliest city business licence at this address under a matching name; a new owner keeping the name keeps the year. Municipal Licensing and Standards, City of Toronto Open Data.") : null,
  ];
}

// A notable place's line on its card: Michelin awards, opening year, Wikipedia article.
function notableBlock(n) {
  const facts = [n.awards, n.opened ? `Opened ${n.opened}` : null].filter(Boolean).join(" · ");
  return el("div", { class: "sheet-block notable" },
    el("p", { class: "sheet-label" }, badgeEl("notable", NOTABLE_COLOUR, "#141d3b", { size: 20 }), " Notable place", facts ? ` · ${facts}` : ""),
    n.wikipedia ? el("p", {}, el("a", { href: n.wikipedia, target: "_blank", rel: "noopener" }, "Read about it on Wikipedia")) : null);
}

function licensedSince(day) {
  const year = Number(day.slice(0, 4));
  const years = new Date().getFullYear() - year;
  return years >= 1 ? `Licensed here since ${year} (${plural(years, "year", "years")})` : `Licensed here since ${year}`;
}

async function loadFoodSheet(view, id) {
  const current = () => view.selected && view.selected.kind === "food" && view.selected.id === id;
  try {
    const p = await api(`/api/food/${encodeURIComponent(id)}`);
    if (!current()) return;
    rememberFood(view, id, [p.lon, p.lat]);
    fill(view.sheetBody, foodSheetBody(view, p));
    view.map.getSource("selected")?.setData(featureCollection([point([p.lon, p.lat], {})]));
  } catch {
    if (current()) fill(view.sheetBody, el("p", { class: "sheet-kicker" }, "Food inspection"), el("p", {}, "Inspection results are unavailable right now."));
  }
}

function eventWhen(e) {
  const today = torontoDay(new Date());
  const first = e.dates.find((d) => torontoDay(new Date(d)) === today);
  // An event given without a start time is dated at local midnight: show no time for it.
  const midnight = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(d)) === "00:00";
  if (first) return midnight(first) ? "Today" : `Today, ${timeFmt.format(new Date(first))}`;
  return e.dates.slice(0, 3).map((d) => eventDayFmt.format(new Date(d))).join(", ") + (e.dates.length > 3 ? "…" : "");
}

function eventSheet(view, id) {
  const e = ((view.events || {}).events || []).find((x) => x.event_id === id);
  if (!e) return null;
  return [
    el("p", { class: "sheet-kicker" }, e.categories.slice(0, 2).join(" · ") || "Event"),
    el("h2", {}, e.name),
    el("p", {}, eventWhen(e), e.free ? el("span", { class: "muted" }, " · free") : ""),
    e.venue || e.address ? el("p", { class: "muted" }, [e.venue, e.address].filter(Boolean).join(", ")) : null,
    e.website ? el("p", { class: "sheet-actions" }, el("a", { class: "button", href: e.website, target: "_blank", rel: "noopener noreferrer" }, "Event details")) : null,
    planHere(view, [e.lon, e.lat], e.name),
    el("p", { class: "muted small" }, "City of Toronto festivals and events calendar."),
  ];
}

function nearbyEvents(view, from) {
  const today = torontoDay(new Date());
  return ((view.events || {}).events || [])
    .filter((e) => e.dates.some((d) => torontoDay(new Date(d)) === today))
    .map((e) => [metres(from, [e.lon, e.lat]), e])
    .filter(([m]) => m <= NEARBY_EVENT_M)
    .sort((a, b) => a[0] - b[0])
    .slice(0, 3);
}

function nearbyEventsBlock(view, from) {
  const near = nearbyEvents(view, from);
  if (!near.length) return null;
  return el(
    "div",
    { class: "sheet-block" },
    el("p", { class: "sheet-label" }, "Events nearby today"),
    el("ul", { class: "sheet-list" }, near.map(([m, e]) => el("li", {}, el("button", { type: "button", class: "linkish", "data-event": e.event_id }, e.name), el("span", { class: "muted small" }, `${eventWhen(e)} · ${walkText(m)}`)))),
  );
}
