AlvaAR (visual SLAM in WebAssembly), github.com/alanross/AlvaAR, commit 7796af5 (2023-07-03), GPL-3.0
(LICENSE-AlvaAR.txt). alva_ar.js (the SLAM with the wasm inside) is rebuilt from that source with Emscripten
3.1.30 and two changes:
- System::getMapPoints (bound to JS as AlvaAR.getMapPoints()): every 3D map point as [id, x, y, z,
  inCurrentFrame], for the live map shown to the user;
- System::getFramePoints no longer reads past the end of the keypoint list.
