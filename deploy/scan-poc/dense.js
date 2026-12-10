// The dense cloud: about every half second, the camera picture the SLAM just used goes to the depth model
// (depth.js); its relative depth is scaled to the SLAM's map with the SLAM's own points in that picture,
// lifted into the map with the camera's pose, and merged into voxels (small cubes, each with the mean
// position and colour of what fell into it, and the directions it was filmed from).
//
// The depth model gives disparity up to an unknown scale and shift: 1/z = a·d + b. The SLAM points in view
// give pairs (d at their pixel, 1/z from the map), and a robust line fit gives a and b for each picture.

const BINS = 12;

export function createDense(depth, { intervalMs = 450, maxVoxels = 90000, step = 2 } = {}) {
  const dense = {
    voxels: new Map(),  // "i,j,k" -> { x, y, z, r, g, b, n, bins }
    voxel: 0,           // voxel size, in map units, set from the first fitted picture
    busy: false,
    last: 0,
    rate: 0,            // fused pictures per second (smoothed)
    fit: { n: 0, a: 0, b: 0, ok: 0, rejected: 0 },
    enabled: true,
  };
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
      fuse(disp, rgba.data, W, H, K, R, C, pairs, basis);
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
    if (!dense.voxel) dense.voxel = zMid / 70;
    const vs = dense.voxel, zMax = zs[Math.floor(zs.length * 0.95)] * 1.6, zMin = zs[0] * 0.4;
    const vox = dense.voxels;

    for (let v = step; v < H - step; v += step) {
      for (let u = step; u < W - step; u += step) {
        const i = v * W + u, d = disp[i];
        // skip depth edges (the model smears them into "flying" points between near and far)
        const dl = disp[i - step], dr = disp[i + step], du = disp[i - step * W], dd = disp[i + step * W];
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
        const key = Math.floor(wx / vs) + ',' + Math.floor(wy / vs) + ',' + Math.floor(wz / vs);
        let c = vox.get(key);
        if (!c) {
          if (vox.size >= maxVoxels) continue;
          c = { x: 0, y: 0, z: 0, r: 0, g: 0, b: 0, n: 0, bins: 0 };
          vox.set(key, c);
        }
        const k = 1 / (c.n + 1), o = i * 4;
        c.x += (wx - c.x) * k; c.y += (wy - c.y) * k; c.z += (wz - c.z) * k;
        c.r += (rgb[o] - c.r) * k; c.g += (rgb[o + 1] - c.g) * k; c.b += (rgb[o + 2] - c.b) * k;
        if (c.n < 1000) c.n++;
        if (basis) {
          const ex = C[0] - wx, ey = C[1] - wy, ez = C[2] - wz;
          const a = Math.atan2(ex * basis.right[0] + ey * basis.right[1] + ez * basis.right[2], ex * basis.f[0] + ey * basis.f[1] + ez * basis.f[2]);
          c.bins |= 1 << (Math.floor(((a / (2 * Math.PI)) + 1) * BINS) % BINS);
        }
      }
    }
  }

  dense.clear = () => { dense.voxels.clear(); dense.voxel = 0; dense.fit = { n: 0, a: 0, b: 0, ok: 0, rejected: 0 }; };
  return dense;
}
