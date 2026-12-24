// The simulator's 3D view (#/simulator), drawn with three.js. It shows the state of
// a simulation (simulator-engine.mjs) and changes nothing in it.
//
// One unit is 100 m; x runs east, z south, y up. The track and stations are where they
// really are (/api/map). Trains are drawn larger than life so that they can be seen from
// a distance. The buildings and the shoreline are only scenery.
import * as THREE from "../vendor/three/three.module.min.js";
import { OrbitControls } from "../vendor/three/OrbitControls.js";
import { crowdLevel, gapAhead, targetHeadway } from "./simulator-engine.mjs";

const UNIT_M = 100;
const CARS = 6;
const CAR_LENGTH = 0.4;
const MAX_TRAINS = 160;
const PEOPLE_PER_DOT = 8;
const DOTS_PER_PLATFORM = 40;
const TRACK_STEP_M = 60;
export const CROWD_COLOURS = ["#2bb39a", "#ffc83d", "#f08a3c", "#ff4f86"];
const LONG_GAP = new THREE.Color("#ff2f74");
const SHORT_GAP = new THREE.Color("#58a6f0");
const NIGHT = { sky: new THREE.Color("#0b1126"), ground: new THREE.Color("#18213f"), water: new THREE.Color("#0e2a55") };
const DAY = { sky: new THREE.Color("#7f9cc6"), ground: new THREE.Color("#4d5f8c"), water: new THREE.Color("#3f78b4") };
// Lake Ontario's shore, simplified, west to east.
const SHORE = [[43.585, -79.56], [43.6, -79.5], [43.628, -79.476], [43.636, -79.45], [43.631, -79.425], [43.636, -79.4], [43.6385, -79.38], [43.643, -79.36], [43.648, -79.335], [43.662, -79.31], [43.672, -79.27], [43.69, -79.23]];
// Where the scenery is built up: [lat, lon, spread in km, tallest building in units].
const CLUSTERS = [[43.6485, -79.3815, 1.1, 2.6], [43.6665, -79.387, 0.9, 1.5], [43.7065, -79.3985, 0.8, 1.4], [43.7665, -79.413, 1.1, 1.4], [43.794, -79.5275, 0.8, 1.3], [43.7255, -79.4525, 0.6, 0.7]];

export const webglAvailable = () => {
  try {
    const context = document.createElement("canvas").getContext("webgl2");
    context?.getExtension("WEBGL_lose_context")?.loseContext();
    return Boolean(context);
  } catch {
    return false;
  }
};

// Always the same scenery, so the view does not change between visits.
function randomFrom(seed) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function glowTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const g = canvas.getContext("2d");
  const fade = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  fade.addColorStop(0, "rgba(255,255,255,1)");
  fade.addColorStop(0.35, "rgba(255,255,255,0.35)");
  fade.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = fade;
  g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(canvas);
}

function windowTexture(random) {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 128;
  const g = canvas.getContext("2d");
  g.fillStyle = "#000";
  g.fillRect(0, 0, 64, 128);
  for (let y = 4; y < 124; y += 8) {
    for (let x = 4; x < 60; x += 8) {
      const lit = random();
      if (lit < 0.42) continue;
      g.fillStyle = lit > 0.9 ? "#ffe2a0" : lit > 0.7 ? "#a98d5c" : "#3b4a78";
      g.fillRect(x, y, 4, 4);
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function createScene({ canvas, labels, line, map, colour, onPick, reduceMotion }) {
  const phone = Math.min(window.innerWidth, window.innerHeight) < 600;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, phone ? 1.75 : 2));
  const scene = new THREE.Scene();
  scene.background = NIGHT.sky.clone();
  scene.fog = new THREE.Fog(NIGHT.sky.clone(), 160, 620);
  const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 900);

  const meta = map.lines.find((l) => l.id === line.id);
  const lat0 = 43.72, lon0 = -79.455;
  const kx = (Math.cos((lat0 * Math.PI) / 180) * 111320) / UNIT_M, kz = 110574 / UNIT_M;
  const place = (lat, lon) => new THREE.Vector2((lon - lon0) * kx, (lat0 - lat) * kz);

  // ---- The track as points every TRACK_STEP_M, with its direction at each. ----
  const raw = meta.path.map(([lat, lon]) => place(lat, lon));
  const along = [0];
  for (let i = 1; i < raw.length; i++) along.push(along[i - 1] + raw[i].distanceTo(raw[i - 1]) * UNIT_M);
  const first = meta.station_measures[0];
  const measured = meta.station_measures[line.n - 1];
  const stretch = Math.max(1, measured / along[along.length - 1]); // The two distance formulas differ slightly.
  const samples = Math.ceil(line.length / TRACK_STEP_M) + 1;
  const spacing = line.length / (samples - 1);
  const track = [];
  for (let s = 0, i = 1; s < samples; s++) {
    const m = (first + s * spacing) / stretch;
    while (i < raw.length - 1 && along[i] < m) i++;
    const share = Math.min(1, Math.max(0, (m - along[i - 1]) / (along[i] - along[i - 1] || 1)));
    track.push(raw[i - 1].clone().lerp(raw[i], share));
  }
  // Round the corners a little; stations stay within a few metres.
  for (let pass = 0; pass < 2; pass++) {
    const copy = track.map((p) => p.clone());
    for (let s = 1; s < samples - 1; s++) track[s].set((copy[s - 1].x + 2 * copy[s].x + copy[s + 1].x) / 4, (copy[s - 1].y + 2 * copy[s].y + copy[s + 1].y) / 4);
  }
  const heading = track.map((_, s) => {
    const a = track[Math.max(0, s - 1)], b = track[Math.min(samples - 1, s + 1)];
    return new THREE.Vector2(b.x - a.x, b.y - a.y).normalize();
  });
  const TURN = 0.29; // Toronto's streets run about 17 degrees off north.
  const SIDE = 0.42;
  // A point at `pos` metres along direction d, on that direction's own (right-hand) side.
  const spot = { x: 0, z: 0, hx: 0, hz: 0 };
  function pointAt(d, pos, side = SIDE) {
    const s = Math.min(samples - 1.001, Math.max(0, (d ? line.length - pos : pos) / spacing));
    const i = Math.floor(s), f = s - i;
    const a = track[i], b = track[i + 1], ha = heading[i], hb = heading[i + 1];
    const sign = d ? -1 : 1;
    const hx = (ha.x + (hb.x - ha.x) * f) * sign, hz = (ha.y + (hb.y - ha.y) * f) * sign;
    spot.x = a.x + (b.x - a.x) * f - hz * side;
    spot.z = a.y + (b.y - a.y) * f + hx * side;
    spot.hx = hx;
    spot.hz = hz;
    return spot;
  }

  // ---- Light, ground and water ----
  const sun = new THREE.DirectionalLight("#cfdcff", 1.1);
  sun.position.set(-60, 120, 80);
  const ambient = new THREE.HemisphereLight("#8fa8e8", "#1a2140", 1.2);
  scene.add(sun, ambient);
  const shore = SHORE.map(([lat, lon]) => place(lat, lon));
  const ground = new THREE.MeshLambertMaterial({ color: NIGHT.ground });
  const water = new THREE.MeshPhongMaterial({ color: NIGHT.water, shininess: 90, specular: "#4a6aa8" });
  const flat = (geometry, material, y) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = y;
    scene.add(mesh);
    return mesh;
  };
  flat(new THREE.PlaneGeometry(1400, 1400), water, -0.3);
  const land = new THREE.Shape();
  land.moveTo(-700, 700);
  land.lineTo(-700, -shore[0].y - 60);
  shore.forEach((p) => land.lineTo(p.x, -p.y));
  land.lineTo(700, -shore[shore.length - 1].y + 200);
  land.lineTo(700, 700);
  flat(new THREE.ShapeGeometry(land), ground, 0);
  const grid = new THREE.GridHelper(400, 80, "#2b3a68", "#1b2748");
  grid.material.transparent = true;
  grid.material.opacity = 0.22;
  grid.rotation.y = TURN;
  grid.position.set(0, 0.02, -80);
  scene.add(grid);

  // ---- The other lines, for bearings ----
  for (const other of map.lines) {
    if (other.id === line.id || !(other.path || []).length) continue;
    const points = other.path.map(([lat, lon]) => { const p = place(lat, lon); return new THREE.Vector3(p.x, 0.06, p.y); });
    scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), new THREE.LineBasicMaterial({ color: other.color, transparent: true, opacity: 0.55 })));
  }

  // ---- Scenery: buildings, denser and taller around the real centres ----
  const random = randomFrom(7);
  const onLand = (p) => {
    for (let i = 1; i < shore.length; i++) {
      if (p.x >= shore[i - 1].x && p.x <= shore[i].x) return p.y < shore[i - 1].y + ((shore[i].y - shore[i - 1].y) * (p.x - shore[i - 1].x)) / (shore[i].x - shore[i - 1].x) - 1.2;
    }
    return true;
  };
  const clear = (p, room) => track.every((t) => Math.abs(t.x - p.x) > room || Math.abs(t.y - p.y) > room);
  // One building at most on each cell of a street grid, likelier and taller near a centre.
  const CELL = phone ? 1.45 : 1.15;
  const wanted = phone ? 2600 : 5200;
  const centres = CLUSTERS.map(([lat, lon, km, height]) => ({ at: place(lat, lon), reach: km * 9, height }));
  const blocks = [];
  for (let u = -75; u < 75; u += CELL) {
    for (let v = -95; v < 105; v += CELL) {
      const p = new THREE.Vector2(u * Math.cos(TURN) + v * Math.sin(TURN), v * Math.cos(TURN) - u * Math.sin(TURN));
      const chance = random(), rise = random(), wide = 0.55 + random() * 0.3, deep = 0.55 + random() * 0.3;
      const pull = centres.map((c) => Math.exp(-((p.distanceTo(c.at) / c.reach) ** 2)) * c.height);
      const strong = Math.max(...pull);
      if (chance > 0.16 + strong * 0.7 || blocks.length >= wanted) continue;
      const tall = 0.1 + rise ** 3 * 0.35 + strong * (0.12 + rise ** 2.4);
      if (onLand(p) && clear(p, 1 + wide * CELL * 0.6)) blocks.push([p, wide * CELL, tall, deep * CELL]);
    }
  }
  const windows = windowTexture(random);
  const facade = new THREE.MeshLambertMaterial({ color: "#3b4875", emissive: "#ffffff", emissiveMap: windows, emissiveIntensity: 0.6 });
  const roof = new THREE.MeshLambertMaterial({ color: "#4a588c" });
  const buildings = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), [facade, facade, roof, roof, facade, facade], blocks.length);
  const m4 = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const scaleV = new THREE.Vector3();
  const posV = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0);
  const tilt = quaternion.clone().setFromAxisAngle(UP, TURN);
  blocks.forEach(([p, wide, tall, deep], i) => buildings.setMatrixAt(i, m4.compose(posV.set(p.x, 0, p.y), tilt, scaleV.set(wide, tall, deep))));
  scene.add(buildings);
  // The CN Tower: 553 m, at its place and height.
  const concrete = new THREE.MeshLambertMaterial({ color: "#8f9cc4", emissive: "#2a3560" });
  const tower = new THREE.Group();
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.2, 3.5, 10).translate(0, 1.75, 0), concrete);
  const pod = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.2, 0.22, 20).translate(0, 3.45, 0), new THREE.MeshBasicMaterial({ color: "#e8336d" }));
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.05, 2, 8).translate(0, 4.5, 0), concrete);
  tower.add(shaft, pod, mast);
  const cn = place(43.6426, -79.3871);
  tower.position.set(cn.x, 0, cn.y);
  scene.add(tower);

  // ---- The track, one ribbon a direction, coloured by the gap in front of each train ----
  const lineColour = new THREE.Color(colour);
  const calm = lineColour.clone().multiplyScalar(0.75);
  // `across` lists each strip's points from side to side: [offset from the track, brightness].
  function ribbon(d, across, y, additive) {
    const wide = across.length;
    const position = new Float32Array(samples * wide * 3);
    const colours = new Float32Array(samples * wide * 3);
    const index = [];
    for (let s = 0; s < samples; s++) {
      across.forEach(([offset], a) => {
        const p = pointAt(d, s * spacing, SIDE + offset);
        position.set([p.x, y, p.z], (s * wide + a) * 3);
        if (!s || !a) return;
        const here = s * wide + a, before = here - wide;
        index.push(before - 1, here - 1, before, before, here - 1, here);
      });
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    const attribute = new THREE.BufferAttribute(colours, 3).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("color", attribute);
    geometry.setIndex(index);
    scene.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: additive, depthWrite: !additive, fog: !additive, blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending })));
    return { across, colours, attribute };
  }
  const ribbons = [0, 1].map((d) => [ribbon(d, [[-0.15, 1], [0.15, 1]], 0.1, false), ribbon(d, [[-1, 0], [-0.45, 0.12], [0, 0.34], [0.45, 0.12], [1, 0]], 0.07, true)]);

  // ---- Stations, their crowds and the people on the platforms ----
  // Shading fixed into the shape, so a crowd's colour is the same at any hour and matches the key.
  function shaded(geometry) {
    const normal = geometry.attributes.normal;
    const tones = new Float32Array(normal.count * 3);
    for (let i = 0; i < normal.count; i++) tones.fill(normal.getY(i) > 0.5 ? 1 : 0.68 + 0.2 * normal.getX(i), i * 3, i * 3 + 3);
    geometry.setAttribute("color", new THREE.BufferAttribute(tones, 3));
    return geometry;
  }
  const white = new THREE.MeshBasicMaterial({ color: "#eef1f8" });
  const discs = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.62, 0.62, 0.12, 28), white, line.n);
  const inner = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.4, 0.4, 0.14, 24), new THREE.MeshBasicMaterial({ color: "#141d3b" }), line.n);
  const columns = new THREE.InstancedMesh(shaded(new THREE.CylinderGeometry(0.34, 0.34, 1, 24).translate(0, 0.5, 0)), new THREE.MeshBasicMaterial({ vertexColors: true }), line.n * 2);
  const people = new THREE.InstancedMesh(new THREE.CapsuleGeometry(0.018, 0.05, 2, 6).translate(0, 0.045, 0), new THREE.MeshLambertMaterial({ color: "#ffe6b8", emissive: "#ffb978", emissiveIntensity: 0.35 }), line.n * 2 * DOTS_PER_PLATFORM);
  columns.frustumCulled = people.frustumCulled = discs.frustumCulled = inner.frustumCulled = false;
  scene.add(discs, inner, columns, people);
  const stationAt = line.stations.map((_, i) => {
    const p = pointAt(0, line.stops[0][i], 0);
    return new THREE.Vector3(p.x, 0.12, p.z);
  });
  const crowdHeight = new Float32Array(line.n * 2);

  // ---- Trains ----
  const carBody = new THREE.InstancedMesh(new THREE.BoxGeometry(0.3, 0.3, CAR_LENGTH * 0.94).translate(0, 0.15, 0), new THREE.MeshLambertMaterial({ color: "#f3f5fb", emissive: "#8d97b8", emissiveIntensity: 0.55 }), MAX_TRAINS * CARS);
  const carGlass = new THREE.InstancedMesh(new THREE.BoxGeometry(0.31, 0.1, CAR_LENGTH * 0.8).translate(0, 0.19, 0), new THREE.MeshBasicMaterial({ color: "#ffdf9a" }), MAX_TRAINS * CARS);
  const carRoof = new THREE.InstancedMesh(new THREE.BoxGeometry(0.2, 0.03, CAR_LENGTH * 0.9).translate(0, 0.31, 0), new THREE.MeshBasicMaterial({ color: "#ffffff" }), MAX_TRAINS * CARS);
  // A train fading in or out is drawn as a finer and finer pattern of dots: solid parts need
  // no sorting that way.
  const fades = new THREE.InstancedBufferAttribute(new Float32Array(MAX_TRAINS * CARS).fill(1), 1);
  for (const mesh of [carBody, carGlass, carRoof]) {
    mesh.geometry.setAttribute("fade", fades);
    mesh.material.onBeforeCompile = (shader) => {
      shader.vertexShader = `attribute float fade;\nvarying float vFade;\n${shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\nvFade = fade;")}`;
      shader.fragmentShader = `varying float vFade;\n${shader.fragmentShader.replace("#include <clipping_planes_fragment>", "#include <clipping_planes_fragment>\nif (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) >= vFade) discard;")}`;
    };
  }
  const halo = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ map: glowTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }), MAX_TRAINS);
  for (const mesh of [carBody, carGlass, carRoof, halo]) {
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    scene.add(mesh);
  }
  const HELD = new THREE.Color("#ff2f74");
  const LIT = new THREE.Color("#ffd98a");
  const drawn = []; // Trains as last drawn: { d, id, x, z }.

  // ---- Marker over a station with a delay ----
  const alarm = new THREE.Group();
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 26, 24, 1, true).translate(0, 13, 0), new THREE.MeshBasicMaterial({ color: "#ff2f74", transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending }));
  const rings = [0, 1, 2].map(() => {
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.94, 1, 56).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: "#ff2f74", transparent: true, side: THREE.DoubleSide, depthWrite: false }));
    alarm.add(ring);
    return ring;
  });
  alarm.add(beam);
  alarm.visible = false;
  scene.add(alarm);
  const chosen = new THREE.Mesh(new THREE.RingGeometry(0.85, 1.05, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: "#ffc83d", side: THREE.DoubleSide }));
  scene.add(chosen);

  // ---- A trip: its path over any line, the rider, and the trains of the other line ----
  const routes = new Map();
  function routeOf(id) {
    if (routes.has(id)) return routes.get(id);
    const { path, station_measures: at } = map.lines.find((l) => l.id === id);
    const points = path.map(([lat, lon]) => place(lat, lon)), reach = [0];
    for (let i = 1; i < points.length; i++) reach.push(reach[i - 1] + points[i].distanceTo(points[i - 1]) * UNIT_M);
    const longer = Math.max(1, at[at.length - 1] / reach[reach.length - 1]);
    const found = {
      // Metres along the path of a place between stations, counted as in the list.
      metres: (i) => { const k = Math.min(at.length - 2, Math.max(0, Math.floor(i))); return at[k] + (i - k) * (at[k + 1] - at[k]); },
      point(m, side = 0) {
        const want = Math.min(reach[reach.length - 1], Math.max(0, m / longer));
        let i = 1;
        while (i < points.length - 1 && reach[i] < want) i++;
        const a = points[i - 1], b = points[i], span = reach[i] - reach[i - 1] || 1, share = (want - reach[i - 1]) / span;
        const hx = ((b.x - a.x) * UNIT_M) / span, hz = ((b.y - a.y) * UNIT_M) / span;
        return { x: a.x + (b.x - a.x) * share - hz * side, z: a.y + (b.y - a.y) * share + hx * side, hx, hz };
      },
    };
    routes.set(id, found);
    return found;
  }
  const trip = { group: new THREE.Group(), points: [] };
  const pin = new THREE.Group();
  pin.add(
    new THREE.Mesh(new THREE.SphereGeometry(0.75, 20, 14).translate(0, 3.1, 0), new THREE.MeshBasicMaterial({ color: "#ffc83d" })),
    new THREE.Mesh(new THREE.ConeGeometry(0.5, 2.4, 20).rotateX(Math.PI).translate(0, 1.5, 0), new THREE.MeshBasicMaterial({ color: "#ffc83d" })));
  pin.visible = false;
  scene.add(trip.group, pin);
  let tripNames = [];
  const wipe = (group) => { for (const node of [...group.children]) { node.geometry.dispose(); node.material.dispose(); group.remove(node); } };
  // `legs` are { line, from, to } with places in the station list; `names` { line, at, text }.
  function showTrip(legs, stops) {
    wipe(trip.group);
    trip.points = [];
    for (const n of tripNames) n.node.remove();
    for (const x of legs) {
      const route = routeOf(x.line), a = route.metres(x.from), b = route.metres(x.to);
      const count = Math.max(2, Math.ceil(Math.abs(b - a) / 120));
      const points = Array.from({ length: count + 1 }, (_, i) => { const p = route.point(a + ((b - a) * i) / count); return new THREE.Vector3(p.x, 0.32, p.z); });
      trip.points.push(...points);
      const tone = new THREE.Color(map.lines.find((l) => l.id === x.line).color).lerp(new THREE.Color("#ffffff"), 0.35);
      trip.group.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), count * 2, 0.17, 8), new THREE.MeshBasicMaterial({ color: tone, transparent: true, opacity: 0.85 })));
    }
    tripNames = stops.map((s) => {
      const node = document.createElement("span");
      node.className = "sim-label chosen";
      node.textContent = s.text;
      labels.append(node);
      const p = routeOf(s.line).point(routeOf(s.line).metres(s.at));
      return { node, key: s.text, at: new THREE.Vector3(p.x, 0.5, p.z), wide: s.text.length * 6.6 + 14 };
    });
  }

  // ---- Station names, as page text over the canvas ----
  const names = line.stations.map((s) => {
    const node = document.createElement("span");
    node.className = "sim-label";
    node.textContent = s.name;
    labels.append(node);
    return { node, wide: s.name.length * 6.6 + 14, shown: null };
  });
  const always = ["union", "bloor-yonge", "finch", "vaughan-metropolitan-centre", "eglinton", "st-george", "sheppard-yonge", "wilson", "cedarvale", "finch-west", "kipling", "kennedy", "spadina", "pape", "jane", "victoria-park", "dundas-west"];
  const priority = line.stations.map((s, i) => [i, always.includes(s.key) ? always.indexOf(s.key) : 20 + i]).sort((a, b) => a[1] - b[1]).map(([i]) => i);

  // ---- Camera ----
  const projected = new THREE.Vector3();
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = 1.42;
  controls.minDistance = 7;
  controls.maxDistance = 420;
  controls.zoomToCursor = true;
  if (window.matchMedia("(pointer: coarse)").matches) canvas.style.touchAction = "pan-y"; // The page still scrolls past the view.
  let glide = null;
  // The camera is moving during a glide, while it is dragged, and as a drag settles.
  let dragging = false, movedAt = -Infinity;
  const cameraAt = new THREE.Vector3();
  const cameraMoving = () => Boolean(glide) || dragging || performance.now() - movedAt < 250;
  controls.addEventListener("end", () => { dragging = false; });
  let following = null;
  controls.addEventListener("start", () => { dragging = true; glide = null; if (!trainsFirst) following = null; });
  const box = { w: 1, h: 1, left: 0, top: 0, bottom: 0 };
  // The whole line, fitted to the part of the canvas the panels leave open: try, measure
  // where the track lands on the screen, correct, and repeat.
  function overview(shape = track.map((p) => [p.x, p.y])) {
    const toward = new THREE.Vector3(0.06, 0.7, 0.72).normalize();
    const target = new THREE.Vector3(0, 0, 0);
    let far = 220;
    const probe = camera.clone();
    probe.clearViewOffset();
    probe.updateProjectionMatrix();
    const open = { x0: box.left + 40, x1: box.w - 40, y0: box.top + 24, y1: box.h - box.bottom - 6 };
    for (let round = 0; round < 14; round++) {
      probe.position.copy(target).addScaledVector(toward, far);
      probe.lookAt(target);
      probe.updateMatrixWorld();
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (let s = 0; s < shape.length; s += shape.length > 400 ? 8 : 1) {
        projected.set(shape[s][0], 0, shape[s][1]).project(probe);
        const x = ((projected.x + 1) / 2) * box.w, y = ((1 - projected.y) / 2) * box.h;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      const unit = (2 * far * Math.tan((probe.fov * Math.PI) / 360)) / box.h;
      target.x += ((x0 + x1) / 2 - (open.x0 + open.x1) / 2) * unit;
      target.z += (((y0 + y1) / 2 - (open.y0 + open.y1) / 2) * unit) / 0.7;
      const tight = Math.max((x1 - x0) / Math.max(80, open.x1 - open.x0), (y1 - y0) / Math.max(80, open.y1 - open.y0));
      far = Math.min(420, Math.max(60, far * (1 + (tight - 1) * 0.7)));
    }
    return { target, position: target.clone().addScaledVector(toward, far) };
  }
  // Move a close view so its subject sits in the middle of the open part.
  function centred(target, from, far) {
    const unit = (2 * far * Math.tan((camera.fov * Math.PI) / 360)) / box.h;
    const shifted = target.clone();
    shifted.x -= (box.left / 2) * unit;
    shifted.z += (((box.bottom - box.top) / 2) * unit) / Math.max(0.4, from.y);
    return { target: shifted, position: shifted.clone().addScaledVector(from, far) };
  }
  function flyTo(to, ms = 1600) {
    following = null;
    if (reduceMotion()) {
      camera.position.copy(to.position);
      controls.target.copy(to.target);
      glide = null;
      return;
    }
    glide = { from: camera.position.clone(), fromTarget: controls.target.clone(), to, begun: performance.now(), ms };
  }
  function flyToStation(i, far = 34) {
    flyTo(centred(stationAt[i], new THREE.Vector3(0.18, 0.62, 0.78).normalize(), far));
  }

  function resize({ left = 0, top = 0, bottom = 0 } = {}) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    Object.assign(box, { w, h, left, top, bottom });
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  // ---- Picking: the nearest train or station to a tap ----
  function toScreen(x, y, z) {
    projected.set(x, y, z).project(camera);
    return { x: ((projected.x + 1) / 2) * box.w, y: ((1 - projected.y) / 2) * box.h, visible: projected.z < 1 };
  }
  let down = null, trainsFirst = false;
  const pressed = (event) => { down = { x: event.clientX, y: event.clientY }; };
  const released = (event) => {
    if (!down || Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) return;
    const bounds = canvas.getBoundingClientRect();
    const at = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    let best = { far: 26 };
    stationAt.forEach((p, i) => {
      const s = toScreen(p.x, p.y, p.z);
      const far = Math.hypot(s.x - at.x, s.y - at.y);
      if (s.visible && far < best.far) best = { far, station: i };
    });
    // In Live a train can be picked from any distance.
    const near = camera.position.distanceTo(controls.target) < 90;
    if (near || trainsFirst) {
      for (const t of drawn) {
        const s = toScreen(t.x, 0.2, t.z);
        const far = Math.hypot(s.x - at.x, s.y - at.y) + (trainsFirst ? -6 : 4);
        if (s.visible && far < best.far) best = { far, train: t };
      }
    }
    if (best.station !== undefined || best.train) onPick(best);
  };
  canvas.addEventListener("pointerdown", pressed);
  canvas.addEventListener("pointerup", released);

  const mixed = new THREE.Color();
  function paintTrack(sim) {
    const headway = targetHeadway(line, sim);
    for (const d of [0, 1]) {
      const trains = sim.trains[d];
      const shades = new Array(samples);
      let j = trains.length - 1;
      // From the terminal on: each stretch belongs to the next train to run along it.
      const gaps = trains.map((t, k) => gapAhead(line, sim, d, t, trains[k - 1]) / headway);
      for (let s = 0; s < samples; s++) {
        const pos = s * spacing;
        while (j >= 0 && trains[j].pos < pos) j--;
        // The train behind this point is the one after j.
        const ratio = j + 1 < trains.length ? gaps[j + 1] : 1;
        shades[s] = ratio;
      }
      for (let s = 0; s < samples; s++) {
        const ratio = shades[s];
        mixed.copy(calm);
        let strength = 0.6;
        if (ratio > 1.4) {
          const share = Math.min(1, (ratio - 1.4) / 0.9);
          mixed.lerp(LONG_GAP, share);
          strength += share * 0.3;
        } else if (ratio < 0.6) {
          const share = Math.min(1, (0.6 - ratio) / 0.25);
          mixed.lerp(SHORT_GAP, share);
          strength += share * 0.6;
        }
        ribbons[d].forEach(({ across, colours }, layer) => across.forEach(([, bright], a) => {
          const by = layer ? bright * strength : bright;
          colours.set([mixed.r * by, mixed.g * by, mixed.b * by], (s * across.length + a) * 3);
        }));
      }
      for (const { attribute } of ribbons[d]) attribute.needsUpdate = true;
    }
  }

  function paintSky(t) {
    const hour = (t / 3600) % 24;
    const rise = Math.min(1, Math.max(0, (hour - 6.2) / 2.6)), set = Math.min(1, Math.max(0, (hour - 16.5) / 3));
    const day = Math.max(0, Math.min(rise, 1 - set)) * 0.55; // Never full daylight: the line has to glow.
    scene.background.copy(NIGHT.sky).lerp(DAY.sky, day);
    scene.fog.color.copy(scene.background);
    ground.color.copy(NIGHT.ground).lerp(DAY.ground, day);
    water.color.copy(NIGHT.water).lerp(DAY.water, day);
    sun.intensity = 0.8 + day * 2.4;
    ambient.intensity = 0.85 + day * 1.9;
    facade.emissiveIntensity = 0.9 - day * 1.1;
  }

  function placeLabels(selected, alarmAt) {
    const taken = [];
    for (const { node, at, wide } of tripNames) {
      const s = toScreen(at.x, at.y, at.z);
      const x = s.x, y = s.y + 16;
      const shown = s.visible && x > box.left + wide / 2 && x < box.w - wide / 2 && y > box.top && y < box.h - box.bottom - 10;
      if (shown) {
        taken.push([x - wide / 2, y - 11, x + wide / 2, y + 11]);
        node.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`;
      }
      node.classList.toggle("shown", shown);
    }
    const order = [alarmAt, selected, ...priority].filter((i, k, all) => i !== null && i !== undefined && all.indexOf(i) === k);
    for (const i of order) {
      const { node, wide } = names[i];
      const top = Math.max(crowdHeight[i * 2], crowdHeight[i * 2 + 1]);
      const s = toScreen(stationAt[i].x, 0.5 + top, stationAt[i].z);
      const x = s.x, y = s.y - 12;
      const inside = s.visible && x > box.left + wide / 2 && x < box.w - wide / 2 && y > box.top && y < box.h - box.bottom - 10;
      const rect = [x - wide / 2, y - 11, x + wide / 2, y + 11];
      const free = inside && !tripNames.some((n) => n.key === line.stations[i].name) && !taken.some((r) => rect[0] < r[2] && rect[2] > r[0] && rect[1] < r[3] && rect[3] > r[1]);
      if (free) {
        taken.push(rect);
        node.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`;
      }
      node.classList.toggle("shown", free);
      node.classList.toggle("alarm", i === alarmAt);
      node.classList.toggle("chosen", i === selected);
    }
  }

  let frames = 0;
  // `between` is how far the clock is into the current step, for smooth motion.
  function draw(sim, { between = 1, selected = null, now = performance.now(), dt = 0.016, others = [], rider = null } = {}) {
    frames += 1;
    if (glide) {
      const share = Math.min(1, (now - glide.begun) / glide.ms);
      const eased = share < 0.5 ? 4 * share ** 3 : 1 - (-2 * share + 2) ** 3 / 2;
      camera.position.lerpVectors(glide.from, glide.to.position, eased);
      controls.target.lerpVectors(glide.fromTarget, glide.to.target, eased);
      if (share === 1) glide = null;
    }
    const far = camera.position.distanceTo(controls.target);
    scene.fog.near = far * 0.95;
    scene.fog.far = far * 2.7;
    const size = Math.min(2.3, Math.max(0.62, far / 85));
    const long = Math.min(1.2, Math.max(0.62, far / 85));
    drawn.length = 0;
    let c = 0, h = 0;
    const addCar = (p, stopped, fade = 1) => {
      quaternion.setFromAxisAngle(UP, Math.atan2(p.hx, p.hz));
      m4.compose(posV.set(p.x, 0.12, p.z), quaternion, scaleV.set(size, size, long));
      carBody.setMatrixAt(c, m4);
      carGlass.setMatrixAt(c, m4);
      carRoof.setMatrixAt(c, m4);
      carRoof.setColorAt(c, mixed.set(stopped ? "#ff2f74" : "#ffffff"));
      fades.array[c] = fade;
      c += 1;
    };
    const addHalo = (p, stopped, fade = 1) => {
      const pulse = stopped ? 1.35 + 0.35 * Math.sin(now / 180) : 1;
      m4.compose(posV.set(p.x, 0.11, p.z), quaternion.identity(), scaleV.setScalar(3.1 * long * pulse));
      halo.setMatrixAt(h, m4);
      halo.setColorAt(h, mixed.copy(stopped ? HELD : LIT).multiplyScalar((stopped ? 1 : 0.32) * fade));
      h += 1;
    };
    for (const d of [0, 1]) {
      for (const train of sim.leaving ? [...sim.trains[d], ...sim.leaving.filter((t) => t.d === d)] : sim.trains[d]) {
        if (h >= MAX_TRAINS) break;
        const pos = train.was + (train.pos - train.was) * between;
        const stopped = !train.estimated && (train.held || (train.v < 0.5 && (train.at === null || train.at === undefined))); // In Live, only waiting for its estimate.
        for (let car = 0; car < CARS; car++) {
          const p = pointAt(d, Math.max(0, pos - car * CAR_LENGTH * UNIT_M * long + CAR_LENGTH * UNIT_M));
          addCar(p, stopped, train.fade);
        }
        const p = pointAt(d, Math.max(0, pos - CAR_LENGTH * UNIT_M * long * 1.5));
        addHalo(p, stopped, train.fade);
        drawn.push({ d, id: train.id, x: p.x, z: p.z });
      }
    }
    // The other line's trains: { line, d, at } with `at` a place in its station list.
    for (const x of others) {
      if (h >= MAX_TRAINS) break;
      const route = routeOf(x.line), way = x.d ? -1 : 1, head = route.metres(x.at);
      for (let car = 0; car < CARS; car++) addCar(route.point(head - way * (car - 1) * CAR_LENGTH * UNIT_M * long, SIDE * way), false);
      addHalo(route.point(head, SIDE * way), false);
    }
    // The rider: { line, at }. Followed like a train, under the direction "rider".
    pin.visible = Boolean(rider);
    if (rider) {
      const p = routeOf(rider.line).point(routeOf(rider.line).metres(rider.at));
      pin.position.set(p.x, 0.3, p.z);
      pin.scale.setScalar(Math.min(1.7, Math.max(0.4, far / 85)));
      drawn.push({ d: "rider", id: "rider", x: p.x, z: p.z });
    }
    carBody.count = carGlass.count = carRoof.count = c;
    halo.count = h;
    fades.needsUpdate = true;
    for (const mesh of [carBody, carGlass, carRoof, halo]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }

    // Crowds: a column a platform, and people once the view is close enough to see them.
    const disc = Math.min(2.1, Math.max(0.75, far / 95));
    const rise = Math.min(2, Math.max(0.3, far / 80));
    const near = far < 80;
    people.visible = near;
    let q = 0;
    for (let i = 0; i < line.n; i++) {
      const at = stationAt[i];
      m4.compose(posV.set(at.x, 0.12, at.z), quaternion.identity(), scaleV.set(disc, 1, disc));
      discs.setMatrixAt(i, m4);
      inner.setMatrixAt(i, m4);
      for (const d of [0, 1]) {
        const k = line.stopOf(d, i);
        const riders = sim.waiting[d][k];
        const want = Math.max(0.03, (riders / 48) * rise);
        const slot = i * 2 + d;
        crowdHeight[slot] += (want - crowdHeight[slot]) * Math.min(1, dt * 7);
        const p = pointAt(d, line.stops[d][k], SIDE + 0.62 * disc);
        m4.compose(posV.set(p.x, 0.1, p.z), quaternion.identity(), scaleV.set(disc * 0.95, crowdHeight[slot], disc * 0.95));
        columns.setMatrixAt(slot, m4);
        columns.setColorAt(slot, mixed.set(CROWD_COLOURS[crowdLevel(riders)]));
        if (!near) continue;
        const count = Math.min(DOTS_PER_PLATFORM, Math.ceil(riders / PEOPLE_PER_DOT));
        for (let j = 0; j < count; j++) {
          const back = ((j * 37) % 140) - 70;
          const spotAt = pointAt(d, line.stops[d][k] + back, SIDE + 0.24 + ((j * 13) % 5) * 0.035);
          people.setMatrixAt(q++, m4.compose(posV.set(spotAt.x, 0.12, spotAt.z), quaternion.identity(), scaleV.setScalar(1)));
        }
      }
    }
    people.count = q;
    discs.instanceMatrix.needsUpdate = inner.instanceMatrix.needsUpdate = columns.instanceMatrix.needsUpdate = people.instanceMatrix.needsUpdate = true;
    if (columns.instanceColor) columns.instanceColor.needsUpdate = true;

    const live = sim.incidents.find((x) => sim.t < x.until);
    alarm.visible = Boolean(live);
    if (live) {
      alarm.position.copy(stationAt[live.station]);
      const spread = Math.min(9, 3 + far / 26);
      rings.forEach((ring, r) => {
        const phase = reduceMotion() ? (r + 1) / 3 : (now / 1600 + r / 3) % 1;
        ring.scale.setScalar(0.5 + phase * spread);
        ring.material.opacity = 0.9 * (1 - phase);
      });
      beam.scale.set(disc, 1, disc);
    }
    chosen.visible = selected !== null;
    if (selected !== null) {
      chosen.position.copy(stationAt[selected]).setY(0.14);
      chosen.scale.setScalar(disc);
    }

    controls.zoomToCursor = !following; // It would pull the view off the train.
    if (following) {
      const train = drawn.find((t) => t.d === following.d && t.id === following.id);
      if (!train) following = null;
      else {
        const shift = posV.set(train.x - following.x, 0, train.z - following.z);
        Object.assign(following, { x: train.x, z: train.z });
        controls.target.add(shift);
        camera.position.add(shift);
        if (glide) for (const v of [glide.from, glide.fromTarget, glide.to.position, glide.to.target]) v.add(shift);
      }
    }
    if (frames % 6 === 1) paintTrack(sim);
    if (frames % 20 === 1) paintSky(sim.t);
    controls.update();
    // Following a train moves the camera with it, which the usual rate shows well enough.
    if (!following && camera.position.distanceToSquared(cameraAt) > far * far * 1e-8) movedAt = performance.now();
    cameraAt.copy(camera.position);
    renderer.render(scene, camera);
    placeLabels(selected, live ? live.station : null);
  }

  return {
    draw, resize, flyToStation, cameraMoving,
    // Another day's usual times on the same track.
    useLine(next) { line = next; },
    showAll: (ms) => flyTo(overview(), ms),
    showTrip,
    seeTrip: (ms) => trip.points.length && flyTo(overview(trip.points.map((p) => [p.x, p.z])), ms),
    pickTrainsFirst(on) { trainsFirst = on; },
    // The train being followed, or null once the view is dragged or moved elsewhere.
    followed: () => following && { d: following.d, id: following.id },
    unfollow() { following = null; },
    follow(train, far = 18, ms = 0) {
      const at = drawn.find((t) => t.d === train.d && t.id === train.id);
      if (!at) return;
      const to = centred(new THREE.Vector3(at.x, 0.2, at.z), new THREE.Vector3(0.2, 0.5, 0.8).normalize(), far);
      if (ms && !reduceMotion()) glide = { from: camera.position.clone(), fromTarget: controls.target.clone(), to, begun: performance.now(), ms };
      else {
        glide = null;
        camera.position.copy(to.position);
        controls.target.copy(to.target);
      }
      following = { d: train.d, id: train.id, x: at.x, z: at.z };
    },
    start() {
      const { target, position } = overview();
      camera.position.copy(position);
      controls.target.copy(target);
      controls.update();
    },
    stationOnScreen: (i) => toScreen(stationAt[i].x, stationAt[i].y, stationAt[i].z),
    dispose() {
      controls.dispose();
      canvas.removeEventListener("pointerdown", pressed);
      canvas.removeEventListener("pointerup", released);
      scene.traverse((node) => {
        node.geometry?.dispose();
        for (const material of [node.material].flat()) if (material) { material.map?.dispose(); material.emissiveMap?.dispose(); material.dispose(); }
      });
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}
