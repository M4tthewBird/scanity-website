// The dense cloud: about twice a second, the camera picture the SLAM just used goes to the depth model
// (depth.js); its relative depth is scaled to the SLAM's map with the SLAM's own points in that picture,
// lifted into the map with the camera's pose, and merged into voxels (small cubes, each with the mean
// position and colour of what fell into it, and the directions it was filmed from).
//
// The depth model gives disparity up to an unknown scale and shift: 1/z = a·d + b. The SLAM points in view
// give pairs (d at their pixel, 1/z from the map), and a robust line fit gives a and b for each picture.
//
// The voxels live in flat typed arrays (index i: x[i], y[i], z[i], colour, count, directions), found by a
// numeric key of their cell, so hundreds of thousands stay cheap to fill and to draw. Once the floor is
// known (setFloor), what lies on it or under it is left out: the model is the walls and the objects.

const BINS = 12;
const OFF = 65536, SPAN = 131072; // cell coordinates -65536..65535 on each axis make one exact number

export function createDense(depth, { intervalMs = 450, maxVoxels = 400000, step = 1, perDepth = 100 } = {}) {
  const cap = maxVoxels;
  const dense = {
    count: 0,
    x: new Float32Array(cap), y: new Float32Array(cap), z: new Float32Array(cap),
    r: new Float32Array(cap), g: new Float32Array(cap), b: new Float32Array(cap),
    n: new Uint16Array(cap), bins: new Uint16Array(cap),
    voxel: 0,           // voxel size, in map units, set from the first fitted picture
    floor: null,        // { n: [x, y, z] up, h: the floor's height along n, band: what counts as floor }
    busy: false,
    last: 0,
    rate: 0,            // fused pictures per second (smoothed)
    fuseMs: 0,
    fit: { n: 0, a: 0, b: 0, ok: 0, rejected: 0 },
    enabled: true,
  };
  let index = new Map(); // cell key -> voxel index
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // snap: { canvas, width, height, K: { fx, fy, cx, cy } } the picture the SLAM used, in its pixels;
  // pose: { R, C }; points: [[x, y, z], ...] the SLAM's points in view; basis: the map's axes, for the
  // filming directions (or null)
  dense.offer = (snap, pose, points, basis) => {
    const now = performance.now();
    if (!dense.enabled || dense.busy || !snap || !pose || now - dense.last < intervalMs || points.length < 15) return;
    if (!depth.width) depth.size(snap.width, snap.height);
    const W = depth.width, H = depth.height;
    if (canvas.width !== W) { canvas.width = W; canvas.height = H; }
    ctx.drawImage(snap.canvas, 0, 0, W, H);
    const rgba = ctx.getImageData(0, 0, W, H);
    const sx = W / snap.width, sy = H / snap.height;
    const K = { fx: snap.K.fx * sx, fy: snap.K.fy * sy, cx: snap.K.cx * sx, cy: snap.K.cy * sy };
    const R = pose.R.slice(), C = pose.C.slice();

    // the SLAM points in this picture: pixel and inverse depth
    const pairs = [];
    for (const [x, y, z] of points) {
      const dx = x - C[0], dy = y - C[1], dz = z - C[2];
      const X = R[0] * dx + R[3] * dy + R[6] * dz, Y = R[1] * dx + R[4] * dy + R[7] * dz, Z = R[2] * dx + R[5] * dy + R[8] * dz;
      if (Z <= 1e-6) continue;
      const u = Math.round(K.fx * X / Z + K.cx), v = Math.round(K.fy * Y / Z + K.cy);
      if (u < 1 || v < 1 || u >= W - 1 || v >= H - 1) continue;
      pairs.push([u, v, 1 / Z, Z]);
    }
    if (pairs.length < 15) return;

    dense.busy = true;
    dense.last = now;
    const t0 = now;
    depth.run(rgba).then((disp) => {
      const t1 = performance.now();
      fuse(disp, rgba.data, W, H, K, R, C, pairs, basis);
      dense.fuseMs += (performance.now() - t1 - dense.fuseMs) * 0.3;
      const dt = (performance.now() - t0) / 1000;
      dense.rate += (1 / Math.max(dt, intervalMs / 1000) - dense.rate) * 0.3;
    }).catch((e) => { dense.error = String(e?.message || e); }).finally(() => { dense.busy = false; });
  };

  function fitLine(xs, ys) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    const n = xs.length;
    for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; }
    const den = n * sxx - sx * sx;
    if (Math.abs(den) < 1e-12) return null;
    const a = (n * sxy - sx * sy) / den;
    return { a, b: (sy - a * sx) / n };
  }

  // the voxel for a point, made if new (-1 when full)
  function cellOf(wx, wy, wz, vs) {
    const i = Math.floor(wx / vs), j = Math.floor(wy / vs), k = Math.floor(wz / vs);
    if (i < -OFF || i >= OFF || j < -OFF || j >= OFF || k < -OFF || k >= OFF) return -1;
    const key = ((i + OFF) * SPAN + (j + OFF)) * SPAN + (k + OFF);
    let c = index.get(key);
    if (c === undefined) {
      if (dense.count >= cap) return -1;
      c = dense.count++;
      index.set(key, c);
      dense.x[c] = dense.y[c] = dense.z[c] = dense.r[c] = dense.g[c] = dense.b[c] = 0;
      dense.n[c] = dense.bins[c] = 0;
    }
    return c;
  }

  function fuse(disp, rgb, W, H, K, R, C, pairs, basis) {
    // robust fit of 1/z = a·d + b: least squares, then again without the worst points
    let xs = pairs.map(([u, v]) => disp[v * W + u]), ys = pairs.map((p) => p[2]);
    let f = fitLine(xs, ys);
    for (let round = 0; f && round < 2; round++) {
      const res = xs.map((x, i) => Math.abs(f.a * x + f.b - ys[i]));
      const sorted = res.slice().sort((p, q) => p - q);
      const lim = Math.max(sorted[sorted.length >> 1] * 2.5, 1e-9);
      const keep = res.map((r) => r <= lim);
      xs = xs.filter((_, i) => keep[i]); ys = ys.filter((_, i) => keep[i]);
      if (xs.length < 10) { f = null; break; }
      f = fitLine(xs, ys);
    }
    if (!f || f.a <= 0) { dense.fit.rejected++; return; }
    dense.fit = { ...dense.fit, n: xs.length, a: f.a, b: f.b, ok: dense.fit.ok + 1 };

    const zs = pairs.map((p) => p[3]).sort((p, q) => p - q);
    const zMid = zs[zs.length >> 1];
    if (!dense.voxel) dense.voxel = zMid / perDepth;
    const zMax = zs[Math.floor(zs.length * 0.95)] * 1.6, zMin = zs[0] * 0.4;
    const fl = dense.floor;
    const e = Math.max(step, 2); // neighbours for the edge test

    // when full: first drop what was seen only once, then make the voxels bigger
    if (dense.count > cap * 0.97) {
      compact((i, o) => o.n[i] >= 2, dense.voxel);
      if (dense.count > cap * 0.8) compact(null, dense.voxel * 1.35);
    }
    const vs = dense.voxel;

    for (let v = e; v < H - e; v += step) {
      for (let u = e; u < W - e; u += step) {
        const i = v * W + u, d = disp[i];
        // skip depth edges (the model smears them into "flying" points between near and far)
        const dl = disp[i - e], dr = disp[i + e], du = disp[i - e * W], dd = disp[i + e * W];
        const spread = Math.max(dl, dr, du, dd, d) - Math.min(dl, dr, du, dd, d);
        if (spread > Math.abs(d) * 0.08) continue;
        const inv = f.a * d + f.b;
        if (inv <= 0) continue;
        const z = 1 / inv;
        if (z > zMax || z < zMin) continue;
        const X = (u - K.cx) / K.fx * z, Y = (v - K.cy) / K.fy * z;
        const wx = C[0] + R[0] * X + R[1] * Y + R[2] * z;
        const wy = C[1] + R[3] * X + R[4] * Y + R[5] * z;
        const wz = C[2] + R[6] * X + R[7] * Y + R[8] * z;
        if (fl && wx * fl.n[0] + wy * fl.n[1] + wz * fl.n[2] - fl.h < fl.band) continue; // the floor, or under it
        const c = cellOf(wx, wy, wz, vs);
        if (c < 0) continue;
        const k = 1 / (dense.n[c] + 1), o = i * 4;
        dense.x[c] += (wx - dense.x[c]) * k; dense.y[c] += (wy - dense.y[c]) * k; dense.z[c] += (wz - dense.z[c]) * k;
        dense.r[c] += (rgb[o] - dense.r[c]) * k; dense.g[c] += (rgb[o + 1] - dense.g[c]) * k; dense.b[c] += (rgb[o + 2] - dense.b[c]) * k;
        if (dense.n[c] < 1000) dense.n[c]++;
        if (basis) {
          const ex = C[0] - wx, ey = C[1] - wy, ez = C[2] - wz;
          const a = Math.atan2(ex * basis.right[0] + ey * basis.right[1] + ez * basis.right[2], ex * basis.f[0] + ey * basis.f[1] + ez * basis.f[2]);
          dense.bins[c] |= 1 << (Math.floor(((a / (2 * Math.PI)) + 1) * BINS) % BINS);
        }
      }
    }
  }

  // Rebuild the voxels: keep those that pass `keep`, into cells of size `vs` (merging where they meet).
  function compact(keep, vs) {
    const old = { count: dense.count };
    for (const k of ['x', 'y', 'z', 'r', 'g', 'b', 'n', 'bins']) old[k] = dense[k].slice(0, dense.count);
    index = new Map();
    dense.count = 0;
    dense.voxel = vs;
    for (let i = 0; i < old.count; i++) {
      if (keep && !keep(i, old)) continue;
      const c = cellOf(old.x[i], old.y[i], old.z[i], vs);
      if (c < 0) continue;
      const n0 = dense.n[c], n1 = old.n[i], k = n1 / (n0 + n1);
      for (const key of ['x', 'y', 'z', 'r', 'g', 'b']) dense[key][c] += (old[key][i] - dense[key][c]) * k;
      dense.n[c] = Math.min(1000, n0 + n1);
      dense.bins[c] |= old.bins[i];
    }
  }

  // The floor is known: from now on leave it out, and drop what is already on it or under it.
  dense.setFloor = (floor) => {
    dense.floor = floor;
    if (!floor) return;
    const { n, h, band } = floor;
    compact((i, o) => o.x[i] * n[0] + o.y[i] * n[1] + o.z[i] * n[2] - h >= band, dense.voxel);
  };

  dense.clear = () => {
    index = new Map();
    dense.count = 0;
    dense.voxel = 0;
    dense.floor = null;
    dense.fit = { n: 0, a: 0, b: 0, ok: 0, rejected: 0 };
  };
  return dense;
}
