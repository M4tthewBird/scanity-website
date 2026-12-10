// Scanity self-service scanning, proof of concept.
//
// The camera's picture goes to a visual SLAM (AlvaAR by default, rebuilt for Scanity so it also hands out
// its 3D map points; the 8th Wall Engine with ?engine=8w). The SLAM says where the phone is and builds a
// sparse 3D map of the room as it goes: photogrammetry, live, in low resolution. From that:
//   - in the camera view, the room's points, coloured by how well they are filmed (yellow from one
//     direction, blue from several), so the user sees what is captured;
//   - a minimap (top left): the model as it grows, a dense 3D cloud (depth from a neural network on
//     the GPU, about twice a second, scaled to the SLAM's map: dense.js) seen at an angle from above, with
//     the path and where the phone looks;
//   - live warnings (too fast, too dark, blurred, nothing to hold on to) and the tracking's state;
//   - the camera's video, recorded for Spirula (nothing else goes to post-processing).
//
// With AlvaAR the map has the right proportions but no metres (one camera cannot tell sizes), and "up"
// comes from the phone's accelerometer, turned into the SLAM's world by the camera's pose. 8th Wall gives
// both itself.

import { createDepth } from './depth.js';
import { createDense } from './dense.js';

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

// the dense cloud: the depth model starts loading (about 50 MB, then cached) as the page opens
const DENSE = params.get('dense') !== '0';
let depthLoad = 0, depthState = DENSE ? 'loading' : 'off';
const depth = DENSE ? createDepth({ long: Number(params.get('dlong')) || 364, onProgress: (f) => { depthLoad = f; } }) : null;
const dense = depth ? createDense(depth, { intervalMs: Number(params.get('dms')) || 450 }) : null;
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

// the minimap's axes: up (from gravity), forward (the first view, levelled) and right
function basis() {
  const up = norm(state.upSum);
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
  if (dense && depthState === 'ready' && pose && state.tracking && tracker.snapshot) {
    const inView = state.live.map((id) => { const p = state.points.get(id); return [p.x, p.y, p.z]; });
    dense.offer(tracker.snapshot(), pose, inView, basis());
  }

  drawView();
  if (state.frames % 3 === 0) drawMap();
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

function restart(bySlam) {
  if (!bySlam) tracker?.reset();
  if (bySlam) state.restarts++;
  Object.assign(state, { everTracked: false, tracking: false, R: null, C: null, path: [], ref: null, upSum: [0, 0, 0], coverage: 0 });
  state.points.clear();
  state.live.length = 0;
  dense?.clear();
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
  const mdpr = Math.min(dpr, 3);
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

  const live = new Set(state.live);
  const now = [], before = [];
  for (const [id, p] of state.points) {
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

// ---------- the minimap: the model as it grows ----------
// The dense cloud (dense.js; before it has anything, the SLAM's own points) seen from above at an angle,
// turning with the phone so that "ahead" is up the map. Drag to turn it; tap to switch between the cloud
// in the camera's colours, the cloud coloured by how well it is filmed (yellow = from one direction, blue
// = from several), and the plan from above (a coarse grid of the walls and furniture, coloured the same
// way). The path and the phone with where it looks are on all of them.
const MAP = 168;
const MODES = ['3d', '3dc', '2d'];
const view = { mode: MODES.includes(params.get('map')) ? params.get('map') : '3d', yaw: 0, drag: 0, dragging: false };
(() => {
  let x0 = 0, d0 = 0, moved = false;
  map.addEventListener('pointerdown', (e) => { map.setPointerCapture(e.pointerId); x0 = e.clientX; d0 = view.drag; moved = false; view.dragging = true; });
  map.addEventListener('pointermove', (e) => {
    if (!view.dragging) return;
    if (Math.abs(e.clientX - x0) > 4) moved = true;
    view.drag = d0 + (e.clientX - x0) * 0.025;
  });
  map.addEventListener('pointerup', () => {
    view.dragging = false;
    if (!moved) view.mode = MODES[(MODES.indexOf(view.mode) + 1) % MODES.length];
    drawMap();
  });
})();

// items: [a (right), b (forward), h (up), bins, live, r, g, b] in the map's axes
function mapItems(B) {
  const local = (x, y, z) => [x * B.right[0] + y * B.right[1] + z * B.right[2], x * B.f[0] + y * B.f[1] + z * B.f[2], x * B.up[0] + y * B.up[1] + z * B.up[2]];
  const items = [];
  if (dense && dense.voxels.size > 200) {
    for (const v of dense.voxels.values()) {
      if (v.n < 2) continue; // seen once: likely noise
      const q = local(v.x, v.y, v.z);
      items.push([q[0], q[1], q[2], v.bins, false, v.r, v.g, v.b]);
    }
  }
  if (items.length < 200) {
    items.length = 0;
    const live = new Set(state.live);
    for (const [id, p] of state.points) { const q = local(p.x, p.y, p.z); items.push([q[0], q[1], q[2], p.bins, live.has(id), -1, 0, 0]); }
  }
  return { items, local };
}

function drawMap() {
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
  const { items, local } = mapItems(B);
  const path = state.path.map((c) => local(c[0], c[1], c[2]));

  // the room's extent, robust to strays (from a sample), and the path
  const every = Math.max(1, Math.floor(items.length / 4000));
  const sample = (k) => { const a = []; for (let i = 0; i < items.length; i += every) a.push(items[i][k]); return a.sort((u, v) => u - v); };
  const pct = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(arr.length * f))];
  const as = sample(0), bs = sample(1), hs = sample(2);
  let minA = pct(as, 0.02), maxA = pct(as, 0.98), minB = pct(bs, 0.02), maxB = pct(bs, 0.98);
  for (const q of path) { minA = Math.min(minA, q[0]); maxA = Math.max(maxA, q[0]); minB = Math.min(minB, q[1]); maxB = Math.max(maxB, q[1]); }
  const hLo = pct(hs, 0.02), hHi = pct(hs, 0.98);
  const extent = Math.max(maxA - minA, maxB - minB, (hHi - hLo) * 0.8, 1e-3);
  const ca = (minA + maxA) / 2, cb = (minB + maxB) / 2, ch = (hLo + hHi) / 2;

  coverage(items, extent, ca, cb, pct(hs, 0.15), pct(hs, 0.85));
  if (view.mode === '2d') drawPlan(items, path, extent, ca, cb, B);
  else drawModel(items, path, extent, ca, cb, ch, hLo, B, view.mode === '3dc');
}

// share of the plan's occupied cells (walls and furniture, without floor and ceiling) that are well filmed
function coverage(items, extent, ca, cb, hLo, hHi) {
  const cell = extent / 44;
  const cells = new Map();
  for (const q of items) {
    if (q[2] < hLo || q[2] > hHi) continue;
    const key = Math.floor((q[0] - ca) / cell) + ',' + Math.floor((q[1] - cb) / cell);
    const c = cells.get(key);
    if (c) { c.n++; c.bins |= q[3]; } else cells.set(key, { n: 1, bins: q[3] });
  }
  let occupied = 0, well = 0;
  for (const c of cells.values()) if (c.n >= 2) { occupied++; if (popcount(c.bins) >= WELL) well++; }
  state.coverage = occupied ? well / occupied : 0;
  state.cells = cells;
  state.cell = cell;
}

function drawPlan(items, path, extent, ca, cb, B) {
  const S = MAP, scale = (S - 28) / extent;
  const toMap = (q) => [S / 2 + (q[0] - ca) * scale, S / 2 - (q[1] - cb) * scale];
  const px = state.cell * scale;
  for (const [key, c] of state.cells) {
    if (c.n < 2) continue;
    const [i, j] = key.split(',').map(Number);
    mctx.fillStyle = `rgb(${c.bins ? colourOf(c.bins) : '255 255 255'} / ${c.bins ? 0.95 : 0.35})`;
    mctx.fillRect(S / 2 + i * px, S / 2 - (j + 1) * px, Math.max(px, 1.5), Math.max(px, 1.5));
  }
  drawPathAndPhone(path, toMap, B, (f) => Math.atan2(-dot(f, B.f), dot(f, B.right)));
}

// The cloud from above at an angle, drawn point by point into pixels with a depth buffer (tens of
// thousands of points). The view turns with the phone's heading (smoothed), plus what the user dragged;
// it looks at the room's middle from behind the phone and above.
const off = document.createElement('canvas');
const octx = off.getContext('2d');
let img = null, zbuf = null;
const COVER_RGB = { 1: [255, 224, 102], 2: [120, 170, 255], 3: [36, 107, 253] };

function drawModel(items, path, extent, ca, cb, ch, hLo, B, byCoverage) {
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
  const pitch = 0.85, sp = Math.sin(pitch), cp = Math.cos(pitch);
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

  // the floor, as a faint grid under the room
  const half = extent * 0.55;
  mctx.strokeStyle = 'rgb(255 255 255 / .1)';
  mctx.lineWidth = 1;
  for (let i = -4; i <= 4; i++) {
    const t = (i / 4) * half;
    for (const [p0, p1] of [[[ca + t, cb - half, hLo], [ca + t, cb + half, hLo]], [[ca - half, cb + t, hLo], [ca + half, cb + t, hLo]]]) {
      const s0 = toScreen(p0), s1 = toScreen(p1);
      if (!s0 || !s1) continue;
      mctx.beginPath(); mctx.moveTo(s0[0], s0[1]); mctx.lineTo(s1[0], s1[1]); mctx.stroke();
    }
  }

  // the points, into pixels
  const P = map.width, dpr = P / S;
  if (off.width !== P) { off.width = off.height = P; img = octx.createImageData(P, P); zbuf = new Float32Array(P * P); }
  const px = img.data;
  px.fill(0);
  zbuf.fill(Infinity);
  const zNear = D - extent, zFar = D + extent;
  const sparse = items.length && items[0][5] < 0;
  const base = sparse ? 2.2 : 1.4;
  for (const q of items) {
    const s = toScreen(q);
    if (!s) continue;
    const r = Math.max(1, Math.min(4, Math.round((dpr * base * D) / s[2])));
    const x0 = Math.round(s[0] * dpr - r / 2), y0 = Math.round(s[1] * dpr - r / 2);
    if (x0 < 0 || y0 < 0 || x0 + r > P || y0 + r > P) continue;
    let R, G, Bc;
    if (q[4]) { R = G = Bc = 255; }
    else if (byCoverage || q[5] < 0) { [R, G, Bc] = COVER_RGB[Math.min(3, Math.max(1, popcount(q[3])))]; }
    else { R = q[5]; G = q[6]; Bc = q[7]; }
    const shade = 1 - 0.45 * Math.min(1, Math.max(0, (s[2] - zNear) / (zFar - zNear)));
    R *= shade; G *= shade; Bc *= shade;
    for (let y = y0; y < y0 + r; y++) {
      for (let x = x0; x < x0 + r; x++) {
        const i = y * P + x;
        if (s[2] >= zbuf[i]) continue;
        zbuf[i] = s[2];
        const o = i * 4;
        px[o] = R; px[o + 1] = G; px[o + 2] = Bc; px[o + 3] = 255;
      }
    }
  }
  octx.putImageData(img, 0, 0);
  mctx.drawImage(off, 0, 0, S, S);
  drawPathAndPhone(path, toScreen, B, null, toScreen);
}

function drawPathAndPhone(path, toMap, B, headingAngle, to3d) {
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
  const local = (v) => [dot(v, B.right), dot(v, B.f), dot(v, B.up)];
  const c = local(state.C);
  const s = toMap(c);
  if (!s) return;
  if (state.R) {
    const f = mulR(state.R, [0, 0, 1]);
    // where it looks: a short cone from the phone
    const scale = Math.max(1e-3, Math.hypot(...local(f)));
    const len = 0.18 * (state.cell ? state.cell * 44 : 1) / scale;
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
  else if (state.tracking) { cls = 'ok'; text = 'Skenuji'; }
  else { cls = 'lost'; text = 'Ztracená poloha – vraťte se kousek zpět'; }
  if (statusEl.textContent !== text) statusEl.textContent = text;
  statusEl.className = 'status ' + cls;
  const cov = state.everTracked ? `${Math.round(state.coverage * 100)} %` : '';
  if (coverEl.textContent !== cov) coverEl.textContent = cov;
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
    ? `${k(dense.voxels.size)} vox`
    : `hloubka ${depth.backend} ${depth.ms.toFixed(0)} ms · ${dense.rate.toFixed(1)}/s · voxely ${k(dense.voxels.size)} · fit ${dense.fit.n}` + (dense.error ? ' · ' + dense.error.slice(0, 40) : '');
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
      (motionOk ? `otáčení ${state.rot.toFixed(0)}°/s` : 'bez senzorů') + '\n' + depthLine(false);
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
