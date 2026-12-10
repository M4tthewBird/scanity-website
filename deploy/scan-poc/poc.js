// Scanity self-service scanning, proof of concept.
//
// The camera's picture goes to a visual SLAM (AlvaAR by default, rebuilt for Scanity so it also hands out
// its 3D map points; the 8th Wall Engine with ?engine=8w). The SLAM says where the phone is and builds a
// sparse 3D map of the room as it goes: photogrammetry, live, in low resolution. From that:
//   - first, the floor where the person stands (a level plane in the map under the phone): from then on
//     it is "up" and the base of the model, and only walls and objects are added;
//   - in the camera view, the room's points, coloured by how well they are filmed (yellow from one
//     direction, blue from several), so the user sees what is captured;
//   - a minimap (top left, can be made big): the model as it grows, a dense 3D cloud (depth from a neural
//     network on the GPU, about twice a second, scaled to the SLAM's map: dense.js) seen at an angle from
//     above, with the path and where the phone looks;
//   - live warnings (too fast, too dark, blurred, nothing to hold on to) and the tracking's state;
//   - the camera's video, recorded for Spirula (nothing else goes to post-processing).
//
// With AlvaAR the map has the right proportions but no metres (one camera cannot tell sizes), and "up"
// comes from the floor, or before it is found from the phone's accelerometer, turned into the SLAM's world
// by the camera's pose. 8th Wall gives both itself.
//
// Switches in the address: ?hustota=nizka|max (density of the cloud), ?podlaha=0 (no floor step),
// ?map=3d|3dc|2d, ?dense=0, ?engine=8w, ?res=4k, ?cell=, ?dms=, ?dlong=.

import { createDepth } from './depth.js';
import { createDense } from './dense.js';
import { findFloor } from './floor.js';

const params = new URLSearchParams(location.search);
const ENGINE = params.get('engine') === '8w' ? '8w' : 'alva';
const BLUR_DROP = Number(params.get('blur')) || 0.45;   // blurred: sharpness below this share of the recent best
const BINS = 12;                                        // directions a point can be filmed from, around "up"
const WELL = 3;                                         // from this many directions a point counts as well filmed

const $ = (id) => document.getElementById(id);
const video = $('cam');
const dots = $('dots');
const dctx = dots.getContext('2d');
const map = $('minimap');
const mctx = map.getContext('2d');
const statusEl = $('status');
const statsEl = $('stats');
const warnEl = $('warn');
const recBtn = $('rec');
const timeEl = $('time');
const coverEl = $('cover');

const trackerModule = import(ENGINE === '8w' ? './tracker-8w.js' : './tracker-alva.js');
let tracker = null;
trackerModule.then((m) => {
  tracker = m.createTracker();
  $('engine').textContent = tracker.name;
  $('credit8w').hidden = ENGINE !== '8w';
});

// the dense cloud: the depth model starts loading (about 50 MB, then cached) as the page opens.
// ?hustota=nizka for older phones, ?hustota=max for the most points (bigger depth picture, smaller voxels)
const DENSITY = {
  nizka: { step: 2, perDepth: 70, long: 280, cap: 150000, ms: 500 },
  vysoka: { step: 1, perDepth: 100, long: 364, cap: 400000, ms: 450 },
  max: { step: 1, perDepth: 130, long: 518, cap: 700000, ms: 350 },
};
const preset = DENSITY[params.get('hustota')] || DENSITY.vysoka;
const DENSE = params.get('dense') !== '0';
let depthLoad = 0, depthState = DENSE ? 'loading' : 'off';
const depth = DENSE ? createDepth({ long: Number(params.get('dlong')) || preset.long, onProgress: (f) => { depthLoad = f; } }) : null;
const dense = depth
  ? createDense(depth, { intervalMs: Number(params.get('dms')) || preset.ms, maxVoxels: preset.cap, step: preset.step, perDepth: preset.perDepth })
  : null;
depth?.ready.then(() => { depthState = 'ready'; }).catch((e) => { depthState = 'error'; console.error('depth model', e); });

let stream, camVideo;
let vw = 0, vh = 0;
let meas, mctx2;        // a small copy of the picture, for brightness and sharpness
let motionOk = false;
let project = null;     // world point -> screen, for the current frame

// ---------- state ----------
const state = {
  everTracked: false,
  tracking: false,
  R: null,              // camera-to-world rotation, row-major 3x3
  C: null,              // camera position in the world
  path: [],             // camera positions while tracked
  points: new Map(),    // map point id -> { x, y, z, bins (bitmask), live (in the current frame) }
  live: [],             // ids of the points in the current frame
  upSum: [0, 0, 0],     // accumulated "up" in the world
  ref: null,            // the first horizontal forward: the minimap's "up the screen"
  frames: 0,
  trackedFrames: 0,
  losses: 0,
  restarts: 0,
  fps: 0,
  luma: 0,
  sharp: 0,
  sharpPeak: 0,
  rot: 0,               // rotation speed, deg/s (smoothed)
  acc: null,            // the latest accelerationIncludingGravity, in the device's axes
  coverage: 0,          // share of the map's occupied cells that are well filmed
};

// The floor, found at the start where the person stands: it gives "up" (better than the accelerometer)
// and the height everything is measured from; what lies on it is left out of the model.
//   phase: 'seek' (looking for it), 'done', 'skip' (the user skipped it; heights are then guessed)
//   n: up (the floor's normal), h: its height along n, band: what counts as floor, camH: the phone's
//   height above it at the time, origin: the spot under the phone, cand/hits: the candidate and how many
//   checks in a row agreed on it
const FLOOR = params.get('podlaha') !== '0';
const floor = { phase: FLOOR ? 'seek' : 'skip', n: null, h: 0, band: 0, at: 0, cand: null, hits: 0, looking: false, doneAt: 0 };
if (params.get('debug') === '1') window.scan = { state, floor, get dense() { return dense; } };

// ---------- start ----------
$('start').addEventListener('click', async () => {
  const err = $('error');
  err.hidden = true;
  $('start').disabled = true;
  $('start').textContent = 'Spouštím…';
  try {
    // the motion permission has to be asked straight from the tap; without it the scan still works, but
    // "up" is guessed from how the phone is usually held, and there is no "too fast" warning
    const motion = window.DeviceMotionEvent?.requestPermission
      ? DeviceMotionEvent.requestPermission().catch(() => 'denied')
      : Promise.resolve('granted');
    if (window.DeviceOrientationEvent?.requestPermission) DeviceOrientationEvent.requestPermission().catch(() => {}); // 8th Wall needs it
    await trackerModule;
    meas = document.createElement('canvas');
    const cam = await tracker.start(onFrame);
    ({ stream, video: camVideo, width: vw, height: vh } = cam);
    motionOk = (await motion) === 'granted';
    if (motionOk) addEventListener('devicemotion', onMotion);
    const ms = 240 / Math.max(vw, vh);
    meas.width = Math.round(vw * ms);
    meas.height = Math.round(vh * ms);
    mctx2 = meas.getContext('2d', { willReadFrequently: true });
    $('intro').hidden = true;
    $('hud').hidden = false;
    keepAwake();
    addEventListener('resize', sizeCanvases);
    sizeCanvases();
  } catch (e) {
    const why = e?.message || (typeof e === 'object' ? JSON.stringify(e) : String(e));
    err.textContent = 'Nepodařilo se spustit: ' + why + (/deviceorientation|motion/i.test(why) ? ' Povolte pohybové senzory a zkuste to znovu.' : '');
    err.hidden = false;
    $('start').disabled = false;
    $('start').textContent = 'Zkusit znovu';
  }
});

async function keepAwake() {
  try {
    let lock = await navigator.wakeLock?.request('screen');
    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState === 'visible' && (!lock || lock.released)) lock = await navigator.wakeLock?.request('screen');
    });
  } catch { /* the screen may dim; not essential */ }
}

function onMotion(e) {
  const r = e.rotationRate;
  if (r) state.rot += (Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0) - state.rot) * 0.2;
  const a = e.accelerationIncludingGravity;
  if (a && a.x != null) state.acc = [a.x, a.y, a.z];
}

// ---------- small vector helpers ----------
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const mulR = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
const popcount = (n) => { let c = 0; while (n) { n &= n - 1; c++; } return c; };

// the minimap's axes: up (the floor's, or from gravity), forward (the first view, levelled) and right
function basis() {
  const up = floor.n || norm(state.upSum);
  if (!state.ref) return null;
  const r = state.ref;
  const f = norm([r[0] - dot(r, up) * up[0], r[1] - dot(r, up) * up[1], r[2] - dot(r, up) * up[2]]);
  return { up, f, right: cross(f, up) };
}

// ---------- every camera frame, from the tracker ----------
let lastFrameAt = 0;
function onFrame({ pose, points, up, project: proj }) {
  if (!$('done').hidden || !mctx2) return;
  const now = performance.now();
  if (lastFrameAt) state.fps += (1000 / (now - lastFrameAt) - state.fps) * 0.1;
  lastFrameAt = now;
  state.frames++;
  if (state.frames % 3 === 0) {
    mctx2.drawImage(camVideo, 0, 0, meas.width, meas.height);
    measurePicture(mctx2.getImageData(0, 0, meas.width, meas.height).data, meas.width, meas.height);
  }

  project = proj;
  if (pose) onPose(pose, up);
  else if (state.tracking) { state.tracking = false; state.losses++; }
  if (recording) { recStats.frames++; if (pose) recStats.tracked++; }
  readMap(points);
  seekFloor(now);
  if (dense && depthState === 'ready' && pose && state.tracking && tracker.snapshot) {
    const inView = state.live.map((id) => { const p = state.points.get(id); return [p.x, p.y, p.z]; });
    dense.offer(tracker.snapshot(), pose, inView, basis());
  }

  drawView();
  if (now - mapAt > Math.max(100, mapMs * 3)) drawMap(); // the map: about 10 times a second, less if it is slow
  updateStatus();
  updateWarning();
  updateStats();
}

// pose: camera-to-world rotation R (row-major, OpenCV camera axes: x right, y down, z forward) and the
// camera's position C; knownUp: the world's up, when the tracker knows it
function onPose({ R, C }, knownUp) {
  state.R = R;
  state.C = C;
  if (!state.tracking) { state.tracking = true; state.everTracked = true; }
  state.trackedFrames++;

  // up: the accelerometer (it measures the push against gravity, so it points up) turned from the
  // device's axes (x right, y up, z out of the screen) into the camera's, and then into the world;
  // without it, the camera's own "up" (the phone is held about upright)
  const camUp = mulR(R, [0, -1, 0]);
  let up = camUp;
  if (knownUp) up = knownUp;
  else if (state.acc) {
    const a = state.acc;
    let u = mulR(R, norm([a[0], -a[1], -a[2]]));
    if (dot(u, camUp) < 0) u = u.map((v) => -v); // some browsers report the opposite sign
    up = u;
  }
  for (let i = 0; i < 3; i++) state.upSum[i] = state.upSum[i] * 0.995 + up[i];
  if (!state.ref) state.ref = mulR(R, [0, 0, 1]);

  const last = state.path[state.path.length - 1];
  if (!last || Math.hypot(last[0] - C[0], last[1] - C[1], last[2] - C[2]) > 1e-3) {
    state.path.push(C);
    if (state.path.length > 6000) state.path.splice(0, state.path.length - 6000);
  }
}

// The map points: positions (refined by the SLAM as it goes), and for the ones in view, the direction
// they are filmed from now.
function readMap(data) {
  const n = data.length / 5;
  const pts = state.points;

  // When the SLAM gives up and starts a new map, none of its points are the ones we know: start again too.
  // (8th Wall hands out only the points in view, so there it would just mean a new part of the room.)
  if (tracker.restartsOnLoss && n > 20 && pts.size > 50) {
    let known = 0;
    for (let i = 0; i < n && known === 0; i++) if (pts.has(data[i * 5])) known++;
    if (!known) restart(true);
  }

  const B = state.tracking ? basis() : null;
  state.live.length = 0;
  for (let i = 0; i < n; i++) {
    const o = i * 5, id = data[o];
    let p = pts.get(id);
    if (!p) { p = { x: 0, y: 0, z: 0, bins: 0 }; pts.set(id, p); }
    p.x = data[o + 1]; p.y = data[o + 2]; p.z = data[o + 3];
    if (data[o + 4] && state.tracking) {
      state.live.push(id);
      if (B) {
        const d = [state.C[0] - p.x, state.C[1] - p.y, state.C[2] - p.z];
        const a = Math.atan2(dot(d, B.right), dot(d, B.f));
        p.bins |= 1 << (Math.floor(((a / (2 * Math.PI)) + 1) * BINS) % BINS);
      }
    }
  }
}

// ---------- the floor ----------
// A few times a second while looking for it: the map's points in view below the phone, and in them a
// plane about level with gravity, under the phone (floor.js). It counts when the same plane is found in a
// few checks, with the phone pointing down at it.
function seekFloor(now) {
  if (floor.phase !== 'seek' || !state.tracking || !state.C || now - floor.at < 250) return;
  floor.at = now;
  const up = norm(state.upSum), C = state.C;
  // Without the motion sensors "up" is only the camera's own, so the plane is searched for more loosely
  // (and then gives "up" itself).
  const loose = !motionOk && !state.acc;
  floor.looking = loose || dot(mulR(state.R, [0, 0, 1]), up) < -0.25; // the phone tilted down
  const level = loose ? 0.6 : 0.94, below = loose ? -0.2 : 0.4;

  const cand = [];
  const add = (x, y, z) => {
    const dx = x - C[0], dy = y - C[1], dz = z - C[2];
    const L = Math.hypot(dx, dy, dz);
    if (L > 0 && -(dx * up[0] + dy * up[1] + dz * up[2]) > below * L) cand.push([x, y, z, L]);
  };
  // what the phone points at now (the user is asked to point at the floor): the map's points in view;
  // the SLAM's own are measured, the dense cloud's only estimated, so that helps only on a bare floor
  const inView = (x, y, z) => { const q = project?.(x, y, z); return q && q[0] >= 0 && q[1] >= 0 && q[0] <= innerWidth && q[1] <= innerHeight; };
  for (const p of state.points.values()) if (inView(p.x, p.y, p.z)) add(p.x, p.y, p.z);
  if (cand.length < 80 && dense?.count) {
    const every = Math.max(1, Math.floor(dense.count / 6000));
    for (let i = 0; i < dense.count; i += every) if (dense.n[i] >= 2 && inView(dense.x[i], dense.y[i], dense.z[i])) add(dense.x[i], dense.y[i], dense.z[i]);
  }
  const ds = cand.map((p) => p[3]).sort((a, b) => a - b);
  const tol = (ds[ds.length >> 1] || 0) * 0.03;
  const found = findFloor(cand, { up, C, level, tol });
  floor.dbg = `${cand.length} b., rovina ${found ? found.count : 0}`;
  if (window.scan) (floor.log ||= []).push(found && { n: found.n.map((v) => +v.toFixed(3)), camH: +found.camH.toFixed(3), count: found.count, tol: +tol.toFixed(3), N: cand.length });
  if (!found) return;
  const { n, h, camH } = found;

  // the same plane as the candidate (compared by the phone's height above each; checks that find nothing
  // in between do not count against it): it is averaged in; a different one starts over
  const prev = floor.cand;
  if (prev && Math.abs(dot(prev.n, C) - prev.h - camH) < tol * 3 && dot(prev.n, n) > 0.985) {
    const w = 1 / (floor.hits + 1);
    const nn = norm(prev.n.map((v, i) => v + (n[i] - v) * w));
    const ph = dot(nn, C) - (dot(prev.n, C) - prev.h + (camH - (dot(prev.n, C) - prev.h)) * w); // the averaged height, along nn
    floor.cand = { n: nn, h: ph, camH: dot(nn, C) - ph, tol };
    floor.hits++;
  } else {
    floor.cand = { n, h, camH, tol };
    floor.hits = 1;
  }
  if (floor.hits >= 4 && floor.looking) setFloor(floor.cand, now);
}

function setFloor({ n, h, camH }, now) {
  const C = state.C, k = dot(n, C) - h;
  Object.assign(floor, {
    phase: 'done', n, h, camH, doneAt: now,
    band: camH * 0.06, // about 8 cm, with the phone held about 1.4 m above the floor
    origin: [C[0] - n[0] * k, C[1] - n[1] * k, C[2] - n[2] * k],
  });
  // the dense cloud's depth is only estimated, and its floor lies thicker and a little higher than the
  // SLAM's: a wider band (about 20 cm) for it
  dense?.setFloor({ n, h, band: camH * 0.15 });
}

// above the floor, in map units (or null without one)
const aboveFloor = (x, y, z) => (floor.n ? x * floor.n[0] + y * floor.n[1] + z * floor.n[2] - floor.h : null);
const onFloor = (x, y, z) => floor.n && aboveFloor(x, y, z) < floor.band;

function restart(bySlam) {
  if (!bySlam) tracker?.reset();
  if (bySlam) state.restarts++;
  Object.assign(state, { everTracked: false, tracking: false, R: null, C: null, path: [], ref: null, upSum: [0, 0, 0], coverage: 0 });
  state.points.clear();
  state.live.length = 0;
  dense?.clear();
  // a new map has new axes: the floor has to be found again (unless it was skipped)
  if (floor.phase === 'done') floor.phase = 'seek';
  Object.assign(floor, { n: null, h: 0, cand: null, hits: 0, origin: null });
}

// Brightness and sharpness (variance of a Laplacian) of a small copy of the picture.
function measurePicture(d, W, H) {
  const g = (x, y) => { const i = (y * W + x) * 4; return (d[i] + 2 * d[i + 1] + d[i + 2]) >> 2; };
  let sum = 0, n = 0, lsum = 0, lsq = 0;
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const c = g(x, y);
      const l = 4 * c - g(x - 1, y) - g(x + 1, y) - g(x, y - 1) - g(x, y + 1);
      sum += c; lsum += l; lsq += l * l; n++;
    }
  }
  state.luma = sum / n;
  const mean = lsum / n;
  state.sharp = Math.sqrt(Math.max(0, lsq / n - mean * mean));
  // A plain wall is never sharp, so blur is judged against what this camera just managed: a sudden drop
  // from it, with the phone moving, is motion blur.
  state.sharpPeak = Math.max(state.sharp, state.sharpPeak * 0.985);
}

// ---------- drawing ----------
function sizeCanvases() {
  const dpr = devicePixelRatio || 1;
  dots.width = innerWidth * dpr;
  dots.height = innerHeight * dpr;
  dctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  MAP = mapSize();
  map.style.width = map.style.height = MAP + 'px';
  const mdpr = Math.min(dpr, view.big ? 2 : 3); // the big map: fewer pixels per point, to stay quick
  map.width = MAP * mdpr;
  map.height = MAP * mdpr;
  mctx.setTransform(mdpr, 0, 0, mdpr, 0, 0);
}

const colourOf = (bins) => {
  const n = popcount(bins);
  return n >= WELL ? '36 107 253' : n === 2 ? '120 170 255' : '255 224 102';
};

// The room's points projected into the camera picture, as soft dots: yellow = filmed from one direction
// so far, blue = from several. The points the SLAM holds right now are full; points mapped earlier that
// are in view again (and not far behind what is seen now) fainter. Nearer points are bigger.
function drawView() {
  dctx.clearRect(0, 0, innerWidth, innerHeight);
  if (!state.tracking || !project) return;
  drawFloorGrid();

  const live = new Set(state.live);
  const now = [], before = [];
  for (const [id, p] of state.points) {
    if (onFloor(p.x, p.y, p.z)) continue; // the floor is done: only walls and objects get coloured
    const q = project(p.x, p.y, p.z);
    if (!q || q[0] < -20 || q[1] < -20 || q[0] > innerWidth + 20 || q[1] > innerHeight + 20) continue;
    (live.has(id) ? now : before).push([q[0], q[1], q[2], p.bins]);
  }
  if (!now.length) return;
  const depths = now.map((q) => q[2]).sort((a, b) => a - b);
  const mid = depths[depths.length >> 1], far = depths[Math.floor(depths.length * 0.9)] * 1.15;
  const dotAt = ([x, y, z, bins], alpha, size, max) => {
    dctx.fillStyle = `rgb(${colourOf(bins)} / ${alpha})`;
    dctx.beginPath();
    dctx.arc(x, y, Math.max(2, Math.min(max, size * mid / z)), 0, 2 * Math.PI);
    dctx.fill();
  };
  for (const q of before) if (q[2] <= far) dotAt(q, 0.3, 3, 7);
  for (const q of now) dotAt(q, 0.6, 6, 12);
}

// A grid on the floor around the person, in the camera view: faint while the floor is being found (where
// it is about to be), bright blue when it is found, then fading out.
function drawFloorGrid() {
  const now = performance.now();
  let plane, alpha;
  if (floor.phase === 'seek' && floor.cand && floor.hits >= 2) { plane = floor.cand; alpha = 0.18 + 0.08 * floor.hits; }
  else if (floor.phase === 'done' && now - floor.doneAt < 3200) { plane = floor; alpha = 0.85 * Math.min(1, (3200 - (now - floor.doneAt)) / 1200); }
  else return;
  const { n, h, camH } = plane;
  const C = state.C, k = dot(n, C) - h;
  const o = [C[0] - n[0] * k, C[1] - n[1] * k, C[2] - n[2] * k];
  // grid axes along the phone's view, levelled
  const f0 = mulR(state.R, [0, 0, 1]);
  let f = [f0[0] - dot(f0, n) * n[0], f0[1] - dot(f0, n) * n[1], f0[2] - dot(f0, n) * n[2]];
  if (Math.hypot(...f) < 1e-6) f = mulR(state.R, [0, -1, 0]);
  f = norm(f);
  const r = cross(f, n);
  const cell = camH * 0.36, cells = 6, half = cell * cells;
  const at = (a, b) => project(o[0] + r[0] * a + f[0] * b, o[1] + r[1] * a + f[1] * b, o[2] + r[2] * a + f[2] * b);
  dctx.lineWidth = 1.5;
  dctx.strokeStyle = `rgb(36 107 253 / ${alpha})`;
  dctx.beginPath();
  for (let i = -cells; i <= cells; i++) {
    for (const along of [false, true]) {
      // each line in short pieces, so the parts behind the camera can be left out
      let prev = null;
      for (let s = 0; s <= 16; s++) {
        const t = -half + (2 * half * s) / 16;
        const q = along ? at(i * cell, t) : at(t, i * cell);
        if (q && prev) { dctx.moveTo(prev[0], prev[1]); dctx.lineTo(q[0], q[1]); }
        prev = q;
      }
    }
  }
  dctx.stroke();
}

// ---------- the minimap: the model as it grows ----------
// The dense cloud (dense.js; before it has anything, the SLAM's own points) seen from above at an angle,
// turning with the phone so that "ahead" is up the map. Drag sideways to turn it, up and down to tilt it;
// tap to switch between the cloud in the camera's colours, the cloud coloured by how well it is filmed
// (yellow = from one direction, blue = from several), and the plan from above (a coarse grid of the walls
// and furniture, coloured the same way). The button in its corner makes it big. Once the floor is known,
// the model stands on it (a grid) and is only the walls and objects; the path, the phone with where it
// looks and the spot where the floor was found are on all of them.
const MODES = ['3d', '3dc', '2d'];
const MODE_NAME = { '3d': '3D', '3dc': '3D · pokrytí', '2d': 'plán' };
const view = { mode: MODES.includes(params.get('map')) ? params.get('map') : '3d', yaw: 0, drag: 0, pitch: 0.85, dragging: false, big: false };
let MAP = 168;
const mapSize = () => (view.big ? Math.round(Math.min(innerWidth - 24, innerHeight * 0.6, 640)) : 168);
function setBig(big) {
  view.big = big;
  document.body.classList.toggle('bigmap', big);
  $('mapbig').setAttribute('aria-label', big ? 'Zmenšit mapu' : 'Zvětšit mapu');
  sizeCanvases();
  drawMap();
}
$('mapbig').addEventListener('click', () => setBig(!view.big));
(() => {
  let x0 = 0, y0 = 0, d0 = 0, p0 = 0, moved = false;
  map.addEventListener('pointerdown', (e) => {
    map.setPointerCapture(e.pointerId);
    x0 = e.clientX; y0 = e.clientY; d0 = view.drag; p0 = view.pitch; moved = false; view.dragging = true;
  });
  map.addEventListener('pointermove', (e) => {
    if (!view.dragging) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (Math.hypot(dx, dy) > 5) moved = true;
    view.drag = d0 + (dx * 4.2) / MAP;
    view.pitch = Math.min(1.5, Math.max(0.2, p0 + (dy * 2.4) / MAP));
    if (moved) drawMap();
  });
  map.addEventListener('pointerup', () => {
    view.dragging = false;
    if (!moved) view.mode = MODES[(MODES.indexOf(view.mode) + 1) % MODES.length];
    drawMap();
  });
})();

// What the map draws, in the map's axes, in flat arrays: a (right), b (forward), h (up), the filming
// directions, whether the SLAM holds it now, and the colour (real: the camera's colours are known).
const cloud = { n: 0, cap: 0, real: false };
function cloudRoom(n) {
  if (cloud.cap >= n) return;
  const c = Math.max(n, Math.floor(cloud.cap * 1.5), 4096);
  for (const k of ['a', 'b', 'h']) cloud[k] = new Float32Array(c);
  for (const k of ['cr', 'cg', 'cb', 'live']) cloud[k] = new Uint8Array(c);
  cloud.bins = new Uint16Array(c);
  cloud.cap = c;
}

function buildCloud(B) {
  const { right: Rt, f: F, up: U } = B;
  const minH = floor.n ? floor.h + (dense?.floor?.band ?? floor.band) : -Infinity; // U is the floor's normal once it is known
  cloud.n = 0;
  cloud.real = false;
  if (dense && dense.count > 200) {
    const every = Math.max(1, Math.ceil(dense.count / (view.big ? 700000 : 160000)));
    cloudRoom(Math.ceil(dense.count / every) + 1);
    const { x, y, z, r, g, b, n, bins } = dense;
    for (let i = 0; i < dense.count; i += every) {
      if (n[i] < 2) continue; // seen once: likely noise
      const X = x[i], Y = y[i], Z = z[i];
      const h = X * U[0] + Y * U[1] + Z * U[2];
      if (h < minH) continue;
      const k = cloud.n++;
      cloud.a[k] = X * Rt[0] + Y * Rt[1] + Z * Rt[2];
      cloud.b[k] = X * F[0] + Y * F[1] + Z * F[2];
      cloud.h[k] = h;
      cloud.bins[k] = bins[i];
      cloud.live[k] = 0;
      cloud.cr[k] = r[i]; cloud.cg[k] = g[i]; cloud.cb[k] = b[i];
    }
    cloud.real = true;
  }
  if (cloud.n < 200) {
    cloud.n = 0;
    cloud.real = false;
    cloudRoom(state.points.size);
    const live = new Set(state.live);
    for (const [id, p] of state.points) {
      const h = p.x * U[0] + p.y * U[1] + p.z * U[2];
      if (floor.n && h < floor.h + floor.band) continue;
      const k = cloud.n++;
      cloud.a[k] = p.x * Rt[0] + p.y * Rt[1] + p.z * Rt[2];
      cloud.b[k] = p.x * F[0] + p.y * F[1] + p.z * F[2];
      cloud.h[k] = h;
      cloud.bins[k] = p.bins;
      cloud.live[k] = live.has(id) ? 1 : 0;
    }
  }
}

let mapMs = 0, mapAt = 0;
function drawMap() {
  const t0 = performance.now();
  mapAt = t0;
  const S = MAP;
  mctx.clearRect(0, 0, S, S);
  const B = basis();
  if (!B || state.points.size < 8) {
    mctx.fillStyle = 'rgb(255 255 255 / .6)';
    mctx.font = '600 11px Manrope, sans-serif';
    mctx.textAlign = 'center';
    mctx.fillText(state.everTracked ? 'Mapuji…' : 'Hledám polohu…', S / 2, S / 2 + 4);
    return;
  }
  buildCloud(B);
  const local = (v) => [dot(v, B.right), dot(v, B.f), dot(v, B.up)];
  const path = state.path.map(local);

  // the room's extent, robust to strays (from a sample), and the path
  const N = cloud.n, every = Math.max(1, Math.floor(N / 4000));
  const sample = (arr) => { const s = []; for (let i = 0; i < N; i += every) s.push(arr[i]); return s.sort((u, v) => u - v); };
  const pct = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(arr.length * f))];
  const as = sample(cloud.a), bs = sample(cloud.b), hs = sample(cloud.h);
  let minA = pct(as, 0.02), maxA = pct(as, 0.98), minB = pct(bs, 0.02), maxB = pct(bs, 0.98);
  for (const q of path) { minA = Math.min(minA, q[0]); maxA = Math.max(maxA, q[0]); minB = Math.min(minB, q[1]); maxB = Math.max(maxB, q[1]); }
  const hLo = floor.n ? floor.h : pct(hs, 0.02), hHi = pct(hs, 0.98);
  const extent = Math.max(maxA - minA, maxB - minB, (hHi - hLo) * 0.8, 1e-3);
  const ca = (minA + maxA) / 2, cb = (minB + maxB) / 2, ch = (hLo + hHi) / 2;
  state.extent = extent;

  coverage(extent, ca, cb, floor.n ? floor.h + floor.band * 1.5 : pct(hs, 0.15), pct(hs, 0.85));
  if (view.mode === '2d') drawPlan(path, extent, ca, cb, B);
  else drawModel(path, extent, ca, cb, ch, hLo, B, view.mode === '3dc');

  mctx.fillStyle = 'rgb(255 255 255 / .55)';
  mctx.font = '700 10px Manrope, sans-serif';
  mctx.textAlign = 'left';
  mctx.fillText(MODE_NAME[view.mode], 9, S - 9);
  mapMs += (performance.now() - t0 - mapMs) * 0.2;
}

// share of the plan's occupied cells (walls and furniture, without floor and ceiling) that are well
// filmed; the cells (44 across the room) are kept for the plan
const G = 128;
const cellN = new Uint32Array(G * G), cellBins = new Uint16Array(G * G);
function coverage(extent, ca, cb, hLo, hHi) {
  const cell = extent / 44;
  cellN.fill(0);
  cellBins.fill(0);
  for (let k = 0; k < cloud.n; k++) {
    const h = cloud.h[k];
    if (h < hLo || h > hHi) continue;
    const i = Math.floor((cloud.a[k] - ca) / cell) + G / 2, j = Math.floor((cloud.b[k] - cb) / cell) + G / 2;
    if (i < 0 || j < 0 || i >= G || j >= G) continue;
    cellN[j * G + i]++;
    cellBins[j * G + i] |= cloud.bins[k];
  }
  let occupied = 0, well = 0;
  for (let c = 0; c < G * G; c++) if (cellN[c] >= 2) { occupied++; if (popcount(cellBins[c]) >= WELL) well++; }
  state.coverage = occupied ? well / occupied : 0;
  state.cell = cell;
}

function drawPlan(path, extent, ca, cb, B) {
  const S = MAP, scale = (S - 28) / extent;
  const toMap = (q) => [S / 2 + (q[0] - ca) * scale, S / 2 - (q[1] - cb) * scale];
  const px = state.cell * scale;
  for (let j = 0; j < G; j++) {
    for (let i = 0; i < G; i++) {
      const c = j * G + i;
      if (cellN[c] < 2) continue;
      const bins = cellBins[c];
      mctx.fillStyle = `rgb(${bins ? colourOf(bins) : '255 255 255'} / ${bins ? 0.95 : 0.35})`;
      mctx.fillRect(S / 2 + (i - G / 2) * px, S / 2 - (j - G / 2 + 1) * px, Math.max(px, 1.5), Math.max(px, 1.5));
    }
  }
  drawPathAndPhone(path, toMap, B, (f) => Math.atan2(-dot(f, B.f), dot(f, B.right)));
}

// The cloud from above at an angle, drawn point by point into pixels with a depth buffer (hundreds of
// thousands of points). The view turns with the phone's heading (smoothed), plus what the user dragged;
// it looks at the room's middle from behind the phone and above.
const off = document.createElement('canvas');
const octx = off.getContext('2d');
let img = null, zbuf = null;
const COVER_RGB = [null, [255, 224, 102], [120, 170, 255], [36, 107, 253]];

function drawModel(path, extent, ca, cb, ch, hLo, B, byCoverage) {
  const S = MAP;
  if (state.R) {
    const f = mulR(state.R, [0, 0, 1]);
    const fa = dot(f, B.right), fb = dot(f, B.f);
    if (Math.hypot(fa, fb) > 0.3) {
      let d = Math.atan2(fa, fb) - view.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      view.yaw += d * 0.06;
    }
  }
  const yaw = view.yaw + view.drag;
  const sy = Math.sin(yaw), cy = Math.cos(yaw);
  const sp = Math.sin(view.pitch), cp = Math.cos(view.pitch);
  const D = extent * 1.7;
  const fpx = (0.72 * S * D) / extent;
  const toScreen = (q) => {
    const A = q[0] - ca, Bq = q[1] - cb, H = q[2] - ch;
    const side = A * cy - Bq * sy, ahead = A * sy + Bq * cy;
    const zc = ahead * cp - H * sp + D;
    const yc = H * cp + ahead * sp;
    if (zc <= 1e-6) return null;
    return [S / 2 + (fpx * side) / zc, S / 2 + 8 - (fpx * yc) / zc, zc];
  };

  // the floor, as a grid under the room (brighter once it is really found)
  const half = extent * 0.55;
  mctx.strokeStyle = floor.n ? 'rgb(120 170 255 / .22)' : 'rgb(255 255 255 / .1)';
  mctx.lineWidth = 1;
  mctx.beginPath();
  for (let i = -5; i <= 5; i++) {
    const t = (i / 5) * half;
    for (const [p0, p1] of [[[ca + t, cb - half, hLo], [ca + t, cb + half, hLo]], [[ca - half, cb + t, hLo], [ca + half, cb + t, hLo]]]) {
      const s0 = toScreen(p0), s1 = toScreen(p1);
      if (!s0 || !s1) continue;
      mctx.moveTo(s0[0], s0[1]); mctx.lineTo(s1[0], s1[1]);
    }
  }
  mctx.stroke();

  // the points, into pixels
  const P = map.width, dpr = P / S;
  if (off.width !== P) { off.width = off.height = P; img = octx.createImageData(P, P); zbuf = new Float32Array(P * P); }
  const px = img.data;
  px.fill(0);
  zbuf.fill(Infinity);
  const zNear = D - extent, zFar = D + extent, zSpan = zFar - zNear;
  const base = (cloud.real ? 1.3 : 2.2) * Math.sqrt(S / 168);
  const { a: CA, b: CB, h: CH, bins: CBins, live: CL, cr: CR, cg: CG, cb: CBl } = cloud;
  for (let k = 0; k < cloud.n; k++) {
    const A = CA[k] - ca, Bq = CB[k] - cb, H = CH[k] - ch;
    const side = A * cy - Bq * sy, ahead = A * sy + Bq * cy;
    const zc = ahead * cp - H * sp + D;
    if (zc <= 1e-6) continue;
    const yc = H * cp + ahead * sp;
    const sx = (S / 2 + (fpx * side) / zc) * dpr, syy = (S / 2 + 8 - (fpx * yc) / zc) * dpr;
    const r = Math.max(1, Math.min(5, Math.round((dpr * base * D) / zc)));
    const x0 = Math.round(sx - r / 2), y0 = Math.round(syy - r / 2);
    if (x0 < 0 || y0 < 0 || x0 + r > P || y0 + r > P) continue;
    let R, Gc, Bc;
    if (CL[k]) { R = Gc = Bc = 255; }
    else if (byCoverage || !cloud.real) { const c = COVER_RGB[Math.min(3, Math.max(1, popcount(CBins[k])))]; R = c[0]; Gc = c[1]; Bc = c[2]; }
    else { R = CR[k]; Gc = CG[k]; Bc = CBl[k]; }
    const shade = 1 - 0.45 * Math.min(1, Math.max(0, (zc - zNear) / zSpan));
    R *= shade; Gc *= shade; Bc *= shade;
    for (let y = y0; y < y0 + r; y++) {
      for (let x = x0; x < x0 + r; x++) {
        const i = y * P + x;
        if (zc >= zbuf[i]) continue;
        zbuf[i] = zc;
        const o = i * 4;
        px[o] = R; px[o + 1] = Gc; px[o + 2] = Bc; px[o + 3] = 255;
      }
    }
  }
  octx.putImageData(img, 0, 0);
  mctx.drawImage(off, 0, 0, S, S);
  drawPathAndPhone(path, toScreen, B, null, toScreen);
}

function drawPathAndPhone(path, toMap, B, headingAngle, to3d) {
  const local = (v) => [dot(v, B.right), dot(v, B.f), dot(v, B.up)];
  // where the floor was found: where the person stood at the start
  if (floor.origin) {
    const s = toMap(local(floor.origin));
    if (s) {
      mctx.strokeStyle = 'rgb(120 170 255 / .9)';
      mctx.lineWidth = 1.5;
      mctx.beginPath();
      if (to3d) mctx.ellipse(s[0], s[1], 6, 6 * Math.sin(view.pitch), 0, 0, 2 * Math.PI);
      else mctx.arc(s[0], s[1], 6, 0, 2 * Math.PI);
      mctx.stroke();
    }
  }
  if (path.length > 1) {
    mctx.strokeStyle = 'rgb(255 255 255 / .5)';
    mctx.lineWidth = 1.2;
    mctx.lineJoin = mctx.lineCap = 'round';
    mctx.beginPath();
    let started = false;
    for (const q of path) { const s = toMap(q); if (!s) continue; started ? mctx.lineTo(s[0], s[1]) : mctx.moveTo(s[0], s[1]); started = true; }
    mctx.stroke();
  }
  if (!state.C) return;
  const c = local(state.C);
  const s = toMap(c);
  if (!s) return;
  // in 3D, a line down to the floor under the phone: where the person stands
  if (to3d && floor.n) {
    const g = to3d([c[0], c[1], floor.h]);
    if (g) {
      mctx.strokeStyle = 'rgb(255 255 255 / .45)';
      mctx.lineWidth = 1;
      mctx.setLineDash([2, 3]);
      mctx.beginPath(); mctx.moveTo(s[0], s[1]); mctx.lineTo(g[0], g[1]); mctx.stroke();
      mctx.setLineDash([]);
      mctx.fillStyle = 'rgb(255 255 255 / .55)';
      mctx.beginPath(); mctx.ellipse(g[0], g[1], 3.5, 3.5 * Math.sin(view.pitch), 0, 0, 2 * Math.PI); mctx.fill();
    }
  }
  if (state.R) {
    const f = mulR(state.R, [0, 0, 1]);
    // where it looks: a short cone from the phone
    const scale = Math.max(1e-3, Math.hypot(...local(f)));
    const len = 0.18 * (state.extent || 1) / scale;
    let a;
    if (to3d) {
      const tip = to3d([c[0] + dot(f, B.right) * len, c[1] + dot(f, B.f) * len, c[2] + dot(f, B.up) * len]);
      a = tip ? Math.atan2(tip[1] - s[1], tip[0] - s[0]) : null;
    } else a = headingAngle(f);
    if (a != null) {
      const grad = mctx.createRadialGradient(s[0], s[1], 0, s[0], s[1], 24);
      grad.addColorStop(0, 'rgb(255 255 255 / .55)');
      grad.addColorStop(1, 'rgb(255 255 255 / 0)');
      mctx.fillStyle = grad;
      mctx.beginPath();
      mctx.moveTo(s[0], s[1]);
      mctx.arc(s[0], s[1], 24, a - 0.55, a + 0.55);
      mctx.closePath();
      mctx.fill();
    }
  }
  mctx.fillStyle = state.tracking ? '#fff' : '#d64545';
  mctx.strokeStyle = '#246bfd';
  mctx.lineWidth = 2;
  mctx.beginPath();
  mctx.arc(s[0], s[1], 4, 0, 2 * Math.PI);
  mctx.fill();
  mctx.stroke();
}

function updateStatus() {
  let cls = '', text;
  if (!state.everTracked) text = 'Pomalu posuňte telefon do strany';
  else if (state.tracking && floor.phase === 'seek') text = 'Hledám podlahu';
  else if (state.tracking) { cls = 'ok'; text = 'Skenuji'; }
  else { cls = 'lost'; text = 'Ztracená poloha – vraťte se kousek zpět'; }
  if (statusEl.textContent !== text) statusEl.textContent = text;
  statusEl.className = 'status ' + cls;
  const cov = state.everTracked ? `${Math.round(state.coverage * 100)} %` : '';
  if (coverEl.textContent !== cov) coverEl.textContent = cov;
  updateGuide();
}

// The first step, in a card above the record button: find the floor where the person stands. It can be
// skipped (then the model keeps the floor, and "up" comes from the accelerometer alone).
const guideEl = $('guide'), guideText = $('guideText'), guideBar = $('guideBar');
$('skipFloor').addEventListener('click', () => { floor.phase = 'skip'; });
function updateGuide() {
  const now = performance.now();
  let text = '', ok = false, progress = 0;
  if (floor.phase === 'seek') {
    if (!state.everTracked || !floor.looking) text = 'Namiřte telefon na podlahu u svých nohou a pomalu s ním posuňte do strany.';
    else text = 'Pomalu přejíždějte telefonem nad podlahou, než se na ní objeví modrá mřížka.';
    progress = Math.min(1, floor.hits / 4);
  } else if (floor.phase === 'done' && now - floor.doneAt < 2800) {
    text = 'Podlaha je nalezená. Teď pomalu obejděte místnost a natáčejte stěny a předměty.';
    ok = true;
    progress = 1;
  }
  guideEl.hidden = !text;
  if (!text) return;
  if (guideText.textContent !== text) guideText.textContent = text;
  guideEl.classList.toggle('ok', ok);
  $('skipFloor').hidden = ok;
  guideBar.style.transform = `scaleX(${progress})`;
}

// one warning at a time, the most important first; shown at least a moment, so it does not flicker
let warnText = '', warnSince = 0, clearSince = 0;
function updateWarning() {
  const now = performance.now();
  let w = '';
  if (state.luma && state.luma < 40) w = 'Je tu tma – rozsviťte';
  else if (state.rot > 110) w = 'Zpomalte';
  else if (state.sharpPeak > 12 && state.sharp < state.sharpPeak * BLUR_DROP && state.rot > 40) w = 'Rozmazané – držte telefon klidněji';
  else if (state.everTracked && state.tracking && state.live.length < 25 && state.frames > 30) w = 'Namiřte na něco s detaily';

  if (w) {
    clearSince = 0;
    if (w !== warnText && (!warnText || now - warnSince > 1200)) { warnText = w; warnSince = now; }
  } else if (warnText) {
    if (!clearSince) clearSince = now;
    if (now - clearSince > 700 && now - warnSince > 1200) warnText = '';
  }
  if (warnText) warnEl.textContent = warnText;
  warnEl.classList.toggle('on', !!warnText);
}

function depthLine(short) {
  if (!dense) return short ? '' : 'husté mračno vypnuté';
  if (depthState === 'loading') return `hloubka ${Math.round(depthLoad * 100)} %`;
  if (depthState === 'error') return 'hloubka: chyba';
  if (!tracker?.snapshot) return short ? '' : `husté mračno jen s AlvaAR`;
  const k = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 1e4 ? 0 : 1) + 'k' : String(n));
  return short
    ? `${k(dense.count)} vox`
    : `hloubka ${depth.backend} ${depth.ms.toFixed(0)} ms + ${dense.fuseMs.toFixed(0)} ms · ${dense.rate.toFixed(1)}/s\n` +
      `voxely ${k(dense.count)} / ${k(preset.cap)} · fit ${dense.fit.n} · mapa ${mapMs.toFixed(0)} ms` + (dense.error ? '\n' + dense.error.slice(0, 40) : '');
}

let statsMin = true;
statsEl.classList.add('min');
statsEl.addEventListener('click', () => { statsMin = !statsMin; statsEl.classList.toggle('min', statsMin); });
let statsAt = 0;
function updateStats() {
  const now = performance.now();
  if (now - statsAt < 250) return;
  statsAt = now;
  const pct = state.frames ? Math.round((state.trackedFrames / state.frames) * 100) : 0;
  statsEl.textContent = statsMin
    ? `${Math.round(state.fps)} fps · ${state.points.size} b. · ${depthLine(true)}`
    :       `${tracker.name} · video ${vw}×${vh}\n` +
      `${state.fps.toFixed(0)} fps\n` +
      `sledování ${pct} % · ztráty ${state.losses} · restarty ${state.restarts}\n` +
      `body mapy ${state.points.size} · v záběru ${state.live.length}\n` +
      `ostrost ${state.sharp.toFixed(0)} · jas ${state.luma.toFixed(0)} · ` +
      (motionOk ? `otáčení ${state.rot.toFixed(0)}°/s` : 'bez senzorů') + '\n' +
      `podlaha ${floor.phase === 'done' ? 'nalezena' : floor.phase === 'skip' ? 'přeskočena' : 'hledám ' + floor.hits + '/4 · ' + (floor.dbg || '')}\n` +
      depthLine(false);
}

// ---------- start again ----------
$('reset').addEventListener('click', () => {
  restart(false);
  Object.assign(state, { frames: 0, trackedFrames: 0, losses: 0, restarts: 0 });
});

// ---------- recording the video for Spirula ----------
let recorder = null, recording = false, chunks = [], recStart = 0, recTimer = 0, recUrl = '';
const recStats = { frames: 0, tracked: 0 };

function pickType() {
  const types = ['video/mp4;codecs=hvc1', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  return types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
}

recBtn.addEventListener('click', () => (recording ? stopRec() : startRec()));

function startRec() {
  if (!window.MediaRecorder) { alert('Tento prohlížeč neumí natáčet video.'); return; }
  const mimeType = pickType();
  chunks = [];
  recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: vw * vh > 3e6 ? 50_000_000 : 25_000_000 });
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = showResult;
  recorder.start(1000);
  recording = true;
  recStats.frames = recStats.tracked = 0;
  recStart = Date.now();
  recBtn.classList.add('on');
  recBtn.setAttribute('aria-label', 'Zastavit');
  recTimer = setInterval(tick, 500);
  tick();
}

function stopRec() {
  recording = false;
  clearInterval(recTimer);
  recBtn.classList.remove('on');
  recBtn.setAttribute('aria-label', 'Natáčet');
  recorder.stop();
}

function tick() {
  const s = Math.floor((Date.now() - recStart) / 1000);
  timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function showResult() {
  const type = recorder.mimeType || chunks[0]?.type || 'video/mp4';
  const blob = new Blob(chunks, { type });
  const ext = type.includes('webm') ? 'webm' : 'mp4';
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const name = `scanity-sken-${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}.${ext}`;
  if (recUrl) URL.revokeObjectURL(recUrl);
  recUrl = URL.createObjectURL(blob);
  const secs = Math.round((Date.now() - recStart) / 1000);
  const pct = recStats.frames ? Math.round((recStats.tracked / recStats.frames) * 100) : 0;
  $('summary').textContent =
    `${Math.floor(secs / 60)} min ${secs % 60} s, ${(blob.size / 1e6).toFixed(0)} MB (${vw}×${vh}, ${type.split(';')[0]}). ` +
    `Poloha byla známá po ${pct} % natáčení, dobře nasnímáno ${Math.round(state.coverage * 100)} % zmapovaných míst.`;
  const save = $('save');
  save.href = recUrl;
  save.download = name;
  const file = new File([blob], name, { type });
  const share = $('share');
  share.hidden = !navigator.canShare?.({ files: [file] });
  share.onclick = () => navigator.share({ files: [file] }).catch(() => {});
  $('done').hidden = false;
}

$('again').addEventListener('click', () => {
  $('done').hidden = true;
  timeEl.textContent = '0:00';
});
