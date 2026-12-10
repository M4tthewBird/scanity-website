AlvaAR (visual SLAM in WebAssembly), github.com/alanross/AlvaAR, commit 7796af5 (2023-07-03), GPL-3.0
(LICENSE-AlvaAR.txt). alva_ar.js (the SLAM with the wasm inside) is rebuilt from that source with Emscripten
3.1.30 and three changes:
- System::getMapPoints (bound to JS as AlvaAR.getMapPoints()): every 3D map point as [id, x, y, z,
  inCurrentFrame], for the live map shown to the user;
- System::getFramePoints no longer reads past the end of the keypoint list.
- System::setCellSize (AlvaAR.Initialize's 4th argument): the grid cell keypoints are looked for in, one
  per cell; 40 px in AlvaAR, 20 px here for about four times the points.
