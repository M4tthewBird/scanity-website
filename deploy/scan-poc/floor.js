// Finding the floor in a set of map points: the plane most of them lie on that is about level (its normal
// near "up") and below the phone. RANSAC: planes through three random points, each scored by how many
// points lie on it; of the strong ones the lowest (a table top is not the floor), refined to fit all its
// points.
//
// findFloor(points, { up, C, level, tol, iterations }) -> { n, h, camH, count } | null
//   points: [[x, y, z], ...]; up: unit vector; C: the phone; level: the least cosine between the plane's
//   normal and up; tol: how far from the plane a point may be and still lie on it
//   n: the plane's normal (pointing up), h: its height along n (n·p = h on it), camH: the phone above it

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export function findFloor(points, { up, C, level = 0.94, tol, iterations = 200, minShare = 0.15, random = Math.random }) {
  const N = points.length;
  if (N < 40) return null;
  const planes = [];
  for (let it = 0; it < iterations; it++) {
    const a = points[(random() * N) | 0], b = points[(random() * N) | 0], c = points[(random() * N) | 0];
    let n = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
    if (Math.hypot(n[0], n[1], n[2]) < 1e-12) continue;
    n = norm(n);
    if (dot(n, up) < 0) n = [-n[0], -n[1], -n[2]];
    if (dot(n, up) < level) continue;
    const h = dot(n, a), camH = dot(n, C) - h;
    if (camH <= tol * 3) continue; // the phone has to be above it
    let count = 0;
    for (const p of points) if (Math.abs(dot(n, p) - h) < tol) count++;
    planes.push({ n, h, camH, count });
  }
  let best = null;
  for (const q of planes) if (!best || q.count > best.count) best = q;
  if (!best || best.count < Math.max(30, N * minShare)) return null;
  // a plane parallel to the best one, clearly lower and at least half as strong: that is the floor
  for (const q of planes) {
    if (q.count >= best.count * 0.5 && dot(q.n, best.n) > 0.985 && q.camH > best.camH + tol * 3) best = q;
  }

  // refine: through the middle of its points, across their least spread (the covariance's smallest
  // eigenvector, by power iteration on trace·I - covariance); twice, the second time with a thinner slab
  let n = best.n, h0 = best.h, m = null, count = 0;
  for (const slab of [tol, tol * 0.6]) {
    const ins = points.filter((p) => Math.abs(dot(n, p) - h0) < slab);
    if (ins.length < 20) break;
    const c = [0, 0, 0];
    for (const p of ins) { c[0] += p[0]; c[1] += p[1]; c[2] += p[2]; }
    c[0] /= ins.length; c[1] /= ins.length; c[2] /= ins.length;
    const cv = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (const p of ins) {
      const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
      for (let r = 0; r < 3; r++) for (let s = 0; s < 3; s++) cv[r * 3 + s] += d[r] * d[s];
    }
    const tr = cv[0] + cv[4] + cv[8];
    const M = cv.map((v, i) => (i % 4 === 0 ? tr : 0) - v);
    let v = n;
    for (let it = 0; it < 40; it++) v = norm([M[0] * v[0] + M[1] * v[1] + M[2] * v[2], M[3] * v[0] + M[4] * v[1] + M[5] * v[2], M[6] * v[0] + M[7] * v[1] + M[8] * v[2]]);
    if (dot(v, up) < 0) v = [-v[0], -v[1], -v[2]];
    if (dot(v, up) < level || dot(v, best.n) < 0.97) break; // a poor refinement: keep what there is
    n = v; m = c; h0 = dot(v, c); count = ins.length;
  }
  if (!m) { m = points.find((p) => Math.abs(dot(best.n, p) - best.h) < tol); count = best.count; }
  const h = dot(n, m), camH = dot(n, C) - h;
  if (camH <= tol * 3) return null;
  return { n, h, camH, count };
}
