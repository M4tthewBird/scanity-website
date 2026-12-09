// Tracking with the 8th Wall Engine (the distributed binary from Niantic Spatial, loaded from jsDelivr,
// not kept in this repo; licence: https://github.com/8thwall/engine/blob/main/LICENSE). Visual-inertial
// SLAM: it uses the motion sensors, its world is in metres ("absolute" scale) with y up, and it gives
// "world points", the 3D points it tracks. The engine opens the camera itself (on iPhones at about
// 960×720) and draws it into a canvas; its camera stream is recorded for Spirula. With ?hires=1 the
// stream is asked for more resolution once running (untested: the engine may not like it).
//
// Same interface as tracker-alva.js.

const ENGINE = 'https://cdn.jsdelivr.net/npm/@8thwall/engine-binary@1.0.0/dist/xr.js';
const params = new URLSearchParams(location.search);

function loadEngine() {
  return new Promise((resolve, reject) => {
    if (window.XR8) return resolve(window.XR8);
    window.addEventListener('xrloaded', () => resolve(window.XR8), { once: true });
    const s = document.createElement('script');
    s.src = ENGINE;
    s.async = true;
    s.crossOrigin = 'anonymous';
    s.dataset.preloadChunks = 'slam';
    s.onerror = () => reject(new Error('Knihovnu 8th Wall se nepodařilo načíst.'));
    document.head.appendChild(s);
  });
}

// quaternion -> row-major rotation matrix
function rotation({ x, y, z, w }) {
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
  ];
}

export function createTracker() {
  const canvas = document.getElementById('xrcanvas');
  const enginePromise = loadEngine();
  let onFrame, XR8;

  async function start(cb) {
    onFrame = cb;
    XR8 = await enginePromise;
    canvas.hidden = false;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    canvas.width = innerWidth * dpr;
    canvas.height = innerHeight * dpr;

    let resolveCam, rejectCam;
    const cam = new Promise((r, j) => { resolveCam = r; rejectCam = j; });
    let stream = null;

    XR8.XrController.configure({ scale: 'absolute', enableWorldPoints: true, disableWorldTracking: false });
    XR8.addCameraPipelineModules([
      XR8.GlTextureRenderer.pipelineModule(),
      XR8.XrController.pipelineModule(),
      {
        name: 'scanity',
        onCameraStatusChange: ({ status, stream: s, video, reason }) => {
          if (status === 'hasStream') stream = s;
          if (status === 'hasVideo') {
            const track = stream?.getVideoTracks()[0];
            if (params.get('hires') === '1' && track) track.applyConstraints({ width: { ideal: 1920 }, height: { ideal: 1440 } }).catch(() => {});
            const set = track?.getSettings() || {};
            resolveCam({ stream, video, width: set.width || video.videoWidth, height: set.height || video.videoHeight });
          }
          if (status === 'failed') rejectCam(new Error('Kamera se nespustila' + (reason ? ` (${reason})` : '') + '.'));
        },
        onException: (e) => rejectCam(new Error('8th Wall: ' + (e?.message || JSON.stringify(e)))),
        onUpdate: ({ processCpuResult }) => {
          const r = processCpuResult?.reality;
          if (!r) return;
          const ok = r.trackingStatus === 'NORMAL' && r.position && r.rotation;
          let pose = null;
          if (ok) {
            // the engine's camera looks down -z with y up; turned to OpenCV's axes (y down, z forward)
            const R3 = rotation(r.rotation);
            pose = { R: R3.map((v, i) => (i % 3 === 0 ? v : -v)), C: [r.position.x, r.position.y, r.position.z], R3 };
          }
          const wp = r.worldPoints || [];
          const points = new Float32Array(wp.length * 5);
          wp.forEach((p, i) => { points.set([p.id, p.position.x, p.position.y, p.position.z, 1], i * 5); });
          onFrame({ pose, points, up: [0, 1, 0], project: pose ? projector(pose, r.intrinsics) : null });
        },
      },
    ]);
    XR8.run({
      canvas,
      verbose: params.get('verbose') === '1',
      allowedDevices: params.get('desktop') === '1' ? XR8.XrConfig.device().ANY : XR8.XrConfig.device().MOBILE_AND_HEADSETS,
    });
    const timeout = new Promise((_, j) => setTimeout(() => j(new Error('8th Wall nespustil kameru do 25 s.')), 25000));
    return Promise.race([cam, timeout]);
  }

  // world point -> screen, through the engine's projection matrix (made for this canvas)
  function projector({ R3, C }, P) {
    return (x, y, z) => {
      const dx = x - C[0], dy = y - C[1], dz = z - C[2];
      const X = R3[0] * dx + R3[3] * dy + R3[6] * dz, Y = R3[1] * dx + R3[4] * dy + R3[7] * dz, Z = R3[2] * dx + R3[5] * dy + R3[8] * dz;
      const w = P[3] * X + P[7] * Y + P[11] * Z + P[15];
      if (w <= 1e-6) return null;
      const nx = (P[0] * X + P[4] * Y + P[8] * Z + P[12]) / w, ny = (P[1] * X + P[5] * Y + P[9] * Z + P[13]) / w;
      return [(nx + 1) / 2 * innerWidth, (1 - ny) / 2 * innerHeight, w];
    };
  }

  return { name: '8th Wall', restartsOnLoss: false, start, reset: () => XR8?.XrController.recenter() };
}
