#!/bin/bash
# Builds AlvaAR's dependencies and AlvaAR itself to WebAssembly on Windows (Git Bash), following
# src/libs/build.sh, with Ninja in place of make and only the OpenCV modules AlvaAR links.
#   bash build-alva.sh [libs|slam|all]
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
EM="$HERE/emsdk"
export EMSDK="$(cygpath -m "$EM")" EM_CONFIG="$(cygpath -m "$EM/.emscripten")"
export PATH="$EM/upstream/emscripten:$EM/node/24.19.0_64bit:$EM/python/3.13.3_64bit:$HOME/AppData/Roaming/Python/Python312/Scripts:$PATH"
export EMSDK_PYTHON="$(cygpath -m "$EM/python/3.13.3_64bit/python.exe")" EMSDK_NODE="$(cygpath -m "$EM/node/24.19.0_64bit/node.exe")"
export CMAKE_GENERATOR=Ninja
ROOT="$HERE/dl/AlvaAR/src"
LIBS="$ROOT/libs"
OUT="$LIBS/build"
FLAGS="-O3 -std=c++17"
COMMON=(-DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_STANDARD=17 -DBUILD_SHARED_LIBS=OFF -DCMAKE_POLICY_VERSION_MINIMUM=3.5)
step() { echo; echo "=== $1 ($(date +%H:%M:%S))"; }

libs() {
  step eigen
  rm -rf "$LIBS/eigen/build" "$OUT/eigen"; mkdir -p "$LIBS/eigen/build"; cd "$LIBS/eigen/build"
  emcmake cmake .. "${COMMON[@]}" -DCMAKE_INSTALL_PREFIX="$OUT/eigen" -DBUILD_TESTING=OFF -DEIGEN_BUILD_DOC=OFF
  ninja install

  step opencv
  rm -rf "$LIBS/opencv/build" "$OUT/opencv"; mkdir -p "$LIBS/opencv/build"; cd "$LIBS/opencv/build"
  emcmake cmake .. "${COMMON[@]}" -DENABLE_PIC=FALSE -DCPU_BASELINE= -DCPU_DISPATCH= -DCV_TRACE=OFF \
    -DBUILD_LIST=core,imgproc,calib3d,features2d,flann,objdetect,video \
    -DWITH_EIGEN=OFF -DWITH_IPP=OFF -DWITH_TBB=OFF -DWITH_OPENCL=OFF -DWITH_ITT=OFF -DWITH_LAPACK=OFF \
    -DWITH_PTHREADS_PF=OFF -DCV_ENABLE_INTRINSICS=OFF -DWITH_QUIRC=OFF -DWITH_PROTOBUF=OFF -DWITH_ADE=OFF \
    -DWITH_JPEG=OFF -DWITH_PNG=OFF -DWITH_TIFF=OFF -DWITH_WEBP=OFF -DWITH_OPENEXR=OFF -DWITH_JASPER=OFF -DWITH_OPENJPEG=OFF \
    -DBUILD_ZLIB=ON -DBUILD_TESTS=OFF -DBUILD_PERF_TESTS=OFF -DBUILD_EXAMPLES=OFF -DBUILD_DOCS=OFF -DBUILD_opencv_apps=OFF \
    -DBUILD_opencv_js=OFF -DBUILD_opencv_python3=OFF -DBUILD_opencv_java=OFF \
    -DCMAKE_C_FLAGS="-s USE_PTHREADS=0 -s DISABLE_EXCEPTION_CATCHING=0" -DCMAKE_CXX_FLAGS="-s USE_PTHREADS=0 -s DISABLE_EXCEPTION_CATCHING=0"
  ninja
  mkdir -p "$OUT/opencv"; cp -r "$LIBS/opencv/build/." "$OUT/opencv/"

  step sophus
  rm -rf "$LIBS/Sophus/build" "$OUT/Sophus"; mkdir -p "$LIBS/Sophus/build"; cd "$LIBS/Sophus/build"
  emcmake cmake .. "${COMMON[@]}" -DCMAKE_INSTALL_PREFIX="$OUT/Sophus" -DEIGEN3_INCLUDE_DIR="$LIBS/eigen" -DBUILD_TESTS=OFF -DBUILD_EXAMPLES=OFF
  ninja install

  step ceres
  rm -rf "$LIBS/ceres-solver/build" "$OUT/ceres-solver"; mkdir -p "$LIBS/ceres-solver/build"; cd "$LIBS/ceres-solver/build"
  emcmake cmake .. "${COMMON[@]}" -DCMAKE_INSTALL_PREFIX="$OUT/ceres-solver" -DCMAKE_CXX_FLAGS="$FLAGS" -DCMAKE_C_FLAGS="$FLAGS" \
    -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF -DBUILD_BENCHMARKS=OFF -DEIGENSPARSE=ON -DCERES_THREADING_MODEL=NO_THREADS -DMINIGLOG=ON \
    -DGFLAGS=OFF -DSUITESPARSE=OFF -DCXSPARSE=OFF -DLAPACK=OFF -DEigen3_DIR="$OUT/eigen/share/eigen3/cmake"
  ninja install
  find "$OUT/ceres-solver/include" -type f -name '*.h' -exec sed -i 's#glog/logging.h#ceres/internal/miniglog/glog/logging.h#g' {} +

  step opengv
  rm -rf "$LIBS/opengv/build" "$OUT/opengv"; mkdir -p "$LIBS/opengv/build"; cd "$LIBS/opengv/build"
  emcmake cmake .. "${COMMON[@]}" -DCMAKE_INSTALL_PREFIX="$OUT/opengv" -DCMAKE_CXX_FLAGS="$FLAGS" -DCMAKE_C_FLAGS="$FLAGS" -DEIGEN_INCLUDE_DIR="$LIBS/eigen" -DBUILD_TESTS=OFF
  ninja opengv && ninja install || true
  ls "$OUT/opengv/lib" "$OUT/ceres-solver/lib" "$OUT/opencv/lib"
}

slam() {
  step slam
  rm -rf "$ROOT/slam/build"; mkdir -p "$ROOT/slam/build"; cd "$ROOT/slam/build"
  emcmake cmake .. -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DCMAKE_BUILD_TYPE=Release
  ninja
  ninja install
  ls -la "$ROOT/../dist/alva_ar.js"
}

case "${1:-all}" in
  libs) libs ;;
  slam) slam ;;
  *) libs; slam ;;
esac
echo; echo "=== done ($(date +%H:%M:%S))"
