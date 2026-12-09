// Scanity self-service scanning, proof of concept.
//
// The camera's picture goes to a visual SLAM (AlvaAR by default, rebuilt for Scanity so it also hands out
// its 3D map points; the 8th Wall Engine with ?engine=8w). The SLAM says where the phone is and builds a
// sparse 3D map of the room as it goes: photogrammetry, live, in low resolution. From that:
//   - in the camera view, the points of the room the SLAM holds, coloured by how well they are filmed
//     (yellow from one direction, blue from several), so the user sees what is captured;
//   - a minimap from above (top left): walls and furniture as a low-resolution grid of the map points, the
//     path, and where the phone looks;
//   - live warnings (too fast, too dark, blurred, nothing to hold on to) and the tracking's state;
//   - the camera's video, recorded for Spirula (nothing else goes to post-processing).
//
// With AlvaAR the map has the right proportions but no metres (one camera cannot tell sizes), and "up"
// comes from the phone's accelerometer, turned into the SLAM's world by the camera's pose. 8th Wall gives
// both itself.

const params = new URLSearchParams(location.search);
const ENGINE = params.get('engine') === '8w' ? '8w' : 'alva';
const BLUR_DROP = Number(params.get('blur')) || 0.45;   // blurred: sharpness below this share of the recent best
const BINS = 12;                                        // directions a point can be filmed from, around "up"
const WELL = 3;                                         // from this many directions a point counts as well filmed
const GRID = 44;                                        // minimap cells across the room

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

  drawView();
  if (state.frames % 2 === 0) drawMap();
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
  map.width = 150 * mdpr;
  map.height = 150 * mdpr;
  mctx.setTransform(mdpr, 0, 0, mdpr, 0, 0);
}

const colourOf = (bins) => {
  const n = popcount(bins);
  return n >= WELL ? '36 107 253' : n === 2 ? '120 170 255' : '255 224 102';
};

// The points the SLAM sees now, projected into the camera picture (shown cropped to cover the screen),
// as soft dots: yellow = filmed from one direction so far, blue = from several. Nearer points are bigger.
function drawView() {
  dctx.clearRect(0, 0, innerWidth, innerHeight);
  if (!state.tracking || !state.live.length || !project) return;

  // depth of each point, for the dot size relative to the median
  const proj = [];
  for (const id of state.live) {
    const p = state.points.get(id);
    const q = project(p.x, p.y, p.z);
    if (q) proj.push([q[0], q[1], q[2], p.bins]);
  }
  if (!proj.length) return;
  const depths = proj.map((q) => q[2]).sort((a, b) => a - b);
  const mid = depths[depths.length >> 1];
  for (const [x, y, z, bins] of proj) {
    const r = Math.max(3, Math.min(14, 7 * mid / z));
    dctx.fillStyle = `rgb(${colourOf(bins)} / .55)`;
    dctx.beginPath();
    dctx.arc(x, y, r, 0, 2 * Math.PI);
    dctx.fill();
  }
}

// From above: the map points binned into a coarse grid (walls and furniture show as lines of cells),
// each cell coloured by how well its points are filmed; the path; the phone and where it looks.
function drawMap() {
  const S = 150, pad = 12;
  mctx.clearRect(0, 0, S, S);
  const B = basis();
  if (!B || state.points.size < 8) {
    mctx.fillStyle = 'rgb(255 255 255 / .6)';
    mctx.font = '600 11px Manrope, sans-serif';
    mctx.textAlign = 'center';
    mctx.fillText(state.everTracked ? 'Mapuji…' : 'Hledám polohu…', S / 2, S / 2 + 4);
    return;
  }
  const to2d = (x, y, z) => [x * B.right[0] + y * B.right[1] + z * B.right[2], -(x * B.f[0] + y * B.f[1] + z * B.f[2]), x * B.up[0] + y * B.up[1] + z * B.up[2]];

  // points from above, and their height; leave out the floor and the ceiling (the lowest and highest
  // fifth of the heights) so what stays are the walls and the furniture
  const flat = [];
  const hs = [];
  for (const p of state.points.values()) { const q = to2d(p.x, p.y, p.z); q.push(p.bins); flat.push(q); hs.push(q[2]); }
  hs.sort((a, b) => a - b);
  const hLo = hs[Math.floor(hs.length * 0.2)], hHi = hs[Math.floor(hs.length * 0.8)];

  // the room's extent from the points (robust to strays) and the path
  const xs = flat.map((q) => q[0]).sort((a, b) => a - b), ys = flat.map((q) => q[1]).sort((a, b) => a - b);
  const pct = (arr, f) => arr[Math.min(arr.length - 1, Math.floor(arr.length * f))];
  let minX = pct(xs, 0.03), maxX = pct(xs, 0.97), minY = pct(ys, 0.03), maxY = pct(ys, 0.97);
  const pathFlat = state.path.map((c) => to2d(c[0], c[1], c[2]));
  for (const q of pathFlat) { minX = Math.min(minX, q[0]); maxX = Math.max(maxX, q[0]); minY = Math.min(minY, q[1]); maxY = Math.max(maxY, q[1]); }
  const extent = Math.max(maxX - minX, maxY - minY, 1e-3);
  const scale = (S - 2 * pad) / extent;
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const toMap = (q) => [S / 2 + (q[0] - cx) * scale, S / 2 + (q[1] - cy) * scale];

  // the grid
  const cell = extent / GRID;
  const cells = new Map();
  for (const q of flat) {
    if (q[2] < hLo || q[2] > hHi) continue;
    const key = Math.floor((q[0] - cx) / cell) + ',' + Math.floor((q[1] - cy) / cell);
    const c = cells.get(key);
    if (c) { c.n++; c.bins |= q[3]; } else cells.set(key, { n: 1, bins: q[3] });
  }
  const px = cell * scale;
  let occupied = 0, well = 0;
  for (const [key, c] of cells) {
    if (c.n < 2) continue;
    occupied++;
    if (popcount(c.bins) >= WELL) well++;
    const [i, j] = key.split(',').map(Number);
    mctx.fillStyle = `rgb(${c.bins ? colourOf(c.bins) : '255 255 255'} / ${c.bins ? 0.95 : 0.35})`;
    mctx.fillRect(S / 2 + i * px, S / 2 + j * px, Math.max(px, 1.5), Math.max(px, 1.5));
  }
  state.coverage = occupied ? well / occupied : 0;

  // the path
  if (pathFlat.length > 1) {
    mctx.strokeStyle = 'rgb(255 255 255 / .55)';
    mctx.lineWidth = 1.5;
    mctx.lineJoin = mctx.lineCap = 'round';
    mctx.beginPath();
    pathFlat.forEach((q, i) => { const [x, y] = toMap(q); i ? mctx.lineTo(x, y) : mctx.moveTo(x, y); });
    mctx.stroke();
  }

  // the phone and where it looks
  if (state.C) {
    const [x, y] = toMap(to2d(...state.C));
    if (state.R) {
      const f = mulR(state.R, [0, 0, 1]);
      const fx = dot(f, B.right), fy = -dot(f, B.f);
      if (Math.hypot(fx, fy) > 0.2) {
        const a = Math.atan2(fy, fx);
        const grad = mctx.createRadialGradient(x, y, 0, x, y, 26);
        grad.addColorStop(0, 'rgb(255 255 255 / .5)');
        grad.addColorStop(1, 'rgb(255 255 255 / 0)');
        mctx.fillStyle = grad;
        mctx.beginPath();
        mctx.moveTo(x, y);
        mctx.arc(x, y, 26, a - 0.55, a + 0.55);
        mctx.closePath();
        mctx.fill();
      }
    }
    mctx.fillStyle = state.tracking ? '#fff' : '#d64545';
    mctx.beginPath();
    mctx.arc(x, y, 4, 0, 2 * Math.PI);
    mctx.fill();
  }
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
    ? `${Math.round(state.fps)} fps · ${state.points.size} b.`
    :       `${tracker.name} · video ${vw}×${vh}\n` +
      `${state.fps.toFixed(0)} fps\n` +
      `sledování ${pct} % · ztráty ${state.losses} · restarty ${state.restarts}\n` +
      `body mapy ${state.points.size} · v záběru ${state.live.length}\n` +
      `ostrost ${state.sharp.toFixed(0)} · jas ${state.luma.toFixed(0)} · ` +
      (motionOk ? `otáčení ${state.rot.toFixed(0)}°/s` : 'bez senzorů');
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
