// Tracking with AlvaAR: visual SLAM in WebAssembly, run here on our own camera stream (so the video for
// Spirula is recorded at the camera's full resolution). The library is rebuilt for Scanity to also hand
// out its 3D map points (see vendor/README.md). One camera cannot tell sizes, so the world has no metres,
// and its axes are the first camera's: "up" has to come from the accelerometer.
//
// The tracker interface (shared with tracker-8w.js):
//   start(onFrame) -> { stream, video, width, height }   after it, onFrame(frame) runs for every camera frame
//   frame = { pose: { R (camera-to-world, row-major, OpenCV axes: x right, y down, z forward), C } | null,
//             points: Float32Array of [id, x, y, z, inView] * n, up: [x, y, z] | null,
//             project(x, y, z) -> [screenX, screenY, depth] | null }
//   reset(), name, restartsOnLoss (the map is replaced when tracking is lost for good),
//   snapshot() -> { canvas, width, height, K: { fx, fy, cx, cy } } the current picture, for the dense cloud
//   (optional: 8th Wall has none, so no dense cloud there)

const params = new URLSearchParams(location.search);
const WANT_4K = params.get('res') === '4k';
const PROC_LONG = Number(params.get('proc')) || 640; // the long side of the picture the SLAM sees
const CELL = Number(params.get('cell')) || 20;        // one keypoint per this many pixels square (AlvaAR's own: 40)

export function createTracker() {
  const video = document.getElementById('cam');
  const alvaModule = import('./vendor/alva_ar.js'); // 4 MB: start loading while the intro is read
  let alva, proc, pctx, vw, vh, pw, ph, onFrame;

  async function start(cb) {
    onFrame = cb;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: WANT_4K ? 3840 : 1920 },
        height: { ideal: WANT_4K ? 2160 : 1080 },
        frameRate: { ideal: 30 },
      },
    });
    video.hidden = false;
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', r, { once: true })));
    vw = video.videoWidth;
    vh = video.videoHeight;
    const s = PROC_LONG / Math.max(vw, vh);
    pw = Math.round(vw * s);
    ph = Math.round(vh * s);
    proc = document.createElement('canvas');
    proc.width = pw;
    proc.height = ph;
    pctx = proc.getContext('2d', { willReadFrequently: true });
    const { AlvaAR } = await alvaModule;
    alva = await AlvaAR.Initialize(pw, ph, shortSideFov(), CELL);
    loop();
    return { stream, video, width: vw, height: vh };
  }

  // The iPhone 17 Pro's main camera is 24 mm (about 74° across the long side). The SLAM wants the field of
  // view of the picture's short side.
  function shortSideFov() {
    const halfLong = Math.tan((74 / 2) * Math.PI / 180);
    const ratio = Math.min(vw, vh) / Math.max(vw, vh);
    return (2 * Math.atan(halfLong * ratio) * 180) / Math.PI;
  }

  function loop() {
    const next = () => (video.requestVideoFrameCallback ? video.requestVideoFrameCallback(loop) : requestAnimationFrame(loop));
    if (document.hidden) return void next();
    pctx.drawImage(video, 0, 0, pw, ph);
    const e = alva.findCameraPose(pctx.getImageData(0, 0, pw, ph));
    // AlvaAR's pose is camera-to-world: rotation row-major in [0..2], [4..6], [8..10], position in [12..14]
    const pose = e ? { R: [e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]], C: [e[12], e[13], e[14]] } : null;
    onFrame({ pose, points: alva.getMapPoints(), up: null, project: pose ? projector(pose) : null });
    next();
  }

  // world point -> screen, through the camera's intrinsics and the cover-crop of the shown video
  function projector({ R, C }) {
    const { fx, fy, cx, cy } = alva.intrinsics;
    const s = Math.max(innerWidth / vw, innerHeight / vh);
    const ox = (innerWidth - vw * s) / 2, oy = (innerHeight - vh * s) / 2;
    const k = (vw / pw) * s;
    return (x, y, z) => {
      const dx = x - C[0], dy = y - C[1], dz = z - C[2];
      const X = R[0] * dx + R[3] * dy + R[6] * dz, Y = R[1] * dx + R[4] * dy + R[7] * dz, Z = R[2] * dx + R[5] * dy + R[8] * dz;
      if (Z <= 1e-6) return null;
      return [ox + (fx * X / Z + cx) * k, oy + (fy * Y / Z + cy) * k, Z];
    };
  }

  // the picture the SLAM just used, in its pixels, for the depth model (valid until the next frame)
  const snapshot = () => ({ canvas: proc, width: pw, height: ph, K: alva.intrinsics });

  return { name: 'AlvaAR', restartsOnLoss: true, start, snapshot, reset: () => alva?.reset() };
}
