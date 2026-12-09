# AlvaAR for the scanning proof of concept

`deploy/scan-poc/vendor/alva_ar.js` is AlvaAR (github.com/alanross/AlvaAR, commit 7796af5, GPL-3.0) rebuilt
with `alvaar-scanity.patch`, which adds `getMapPoints()` (the SLAM's 3D map points, for the live map) and
stops `getFramePoints()` reading past the end of its list.

To rebuild on Windows (Git Bash): clone AlvaAR next to `build-alva.sh` as `dl/AlvaAR` (with
`git config core.longpaths true`), apply the patch, create the missing empty
`src/libs/eigen/scripts/buildtests.in`, install emsdk 3.1.30 next to it as `emsdk/`, `pip install cmake ninja`,
then `bash build-alva.sh all` (about 20 minutes). The result is `dl/AlvaAR/dist/alva_ar.js`.
