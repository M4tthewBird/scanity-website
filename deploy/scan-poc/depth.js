// Depth from a single picture: Depth Anything V2 Small (Apache-2.0, onnx-community/depth-anything-v2-small)
// run by ONNX Runtime Web (MIT) on the GPU through WebGPU, or on the CPU (WebAssembly, a smaller int8
// model) where WebGPU is missing. Both are loaded from CDNs, not kept in this repo; the model is kept in the
// browser's Cache Storage after the first download.
//
// The result is relative inverse depth ("disparity", bigger = nearer) for every pixel of a small picture
// (sides multiples of 14); dense.js scales it to the SLAM's map.

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.bundle.min.mjs';
const MODEL = 'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/';
const CACHE = 'scanity-scan-poc-models';
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

async function fetchModel(file, onProgress) {
  const url = MODEL + file;
  let cache = null;
  try { cache = await caches.open(CACHE); } catch { /* no Cache Storage */ }
  const hit = cache && (await cache.match(url));
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const res = await fetch(url);
  if (!res.ok) throw new Error(`model ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (total) onProgress?.(got / total);
  }
  const bytes = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { bytes.set(p, o); o += p.length; }
  if (cache) cache.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })).catch(() => {});
  return bytes;
}

// long: the long side of the picture fed to the model
export function createDepth({ long = 364, onProgress } = {}) {
  const out = { backend: '', ready: null, width: 0, height: 0, ms: 0, run: null };
  let ort, session;

  out.ready = (async () => {
    ort = await import(ORT);
    ort.env.wasm.numThreads = 1; // GitHub Pages cannot send the headers threads need
    const gpu = !!navigator.gpu && !!(await navigator.gpu.requestAdapter().catch(() => null));
    // on the CPU, run it in a worker: there one picture takes a second or more, and on the page's own
    // thread it would stop the tracking meanwhile
    if (!gpu) ort.env.wasm.proxy = true;
    const file = gpu ? 'model_fp16.onnx' : 'model_int8.onnx';
    const bytes = await fetchModel(file, onProgress);
    session = await ort.InferenceSession.create(bytes, { executionProviders: gpu ? ['webgpu'] : ['wasm'], graphOptimizationLevel: 'all' });
    out.backend = gpu ? 'WebGPU' : 'CPU';
  })();

  // size the model input for a picture of w×h
  out.size = (w, h) => {
    const r = Math.min(w, h) / Math.max(w, h);
    const L = Math.round(long / 14) * 14, s = Math.max(14, Math.round((long * r) / 14) * 14);
    out.width = w >= h ? L : s;
    out.height = w >= h ? s : L;
  };

  // rgba: ImageData of out.width×out.height -> Float32Array of disparity, same size
  out.run = async (rgba) => {
    const W = out.width, H = out.height, n = W * H, d = rgba.data;
    const input = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) {
      input[i] = (d[i * 4] / 255 - MEAN[0]) / STD[0];
      input[n + i] = (d[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
      input[2 * n + i] = (d[i * 4 + 2] / 255 - MEAN[2]) / STD[2];
    }
    const t0 = performance.now();
    const res = await session.run({ pixel_values: new ort.Tensor('float32', input, [1, 3, H, W]) });
    const t = res.predicted_depth;
    const data = t.data instanceof Float32Array ? t.data : Float32Array.from(t.data);
    out.ms += (performance.now() - t0 - out.ms) * 0.3;
    return data;
  };

  return out;
}
