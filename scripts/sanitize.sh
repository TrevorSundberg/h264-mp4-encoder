#!/bin/sh
# Builds the C code for this computer and runs its tests with the sanitizers of clang, which find
#   address    memory that is outside of every allocation, freed, or never freed
#   undefined  overflows, bad shifts, conversions that do not fit, wrong alignment
#   memory     decisions that depend on memory without a value (only on Linux)
#   thread     data that two threads use at the same time
# in the plain C code as well as in the SIMD code. For Linux and macOS, and for Windows in WSL.
# CLANG is the compiler, version 19 or newer, and WORK the folder for the programs.
set -eu
cd "$(dirname "$0")/../native"
CLANG=${CLANG:-clang}
WORK=${WORK:-../build/sanitize}
mkdir -p "$WORK"
WORK=$(cd "$WORK" && pwd)

# SIMDe (MIT) stands in for the SIMD instructions of WebAssembly. It is not part of the library.
VERSION=0.8.4
SHA256=f1872cac958309907a5577647e0c13ee83d205be484f6d1324e9e4a8073e2b72
SIMDE=$WORK/simde-amalgamated-$VERSION
if [ ! -d "$SIMDE" ]; then
  curl --fail --silent --show-error --location --output "$WORK/simde.tar.xz" \
    "https://github.com/simd-everywhere/simde/releases/download/v$VERSION/simde-amalgamated-$VERSION.tar.xz"
  if command -v sha256sum > /dev/null; then ACTUAL=$(sha256sum < "$WORK/simde.tar.xz"); else ACTUAL=$(shasum -a 256 < "$WORK/simde.tar.xz"); fi
  [ "${ACTUAL%% *}" = "$SHA256" ] || { echo "SIMDe has the wrong hash: $ACTUAL"; exit 1; }
  tar -xJf "$WORK/simde.tar.xz" -C "$WORK"
fi

AUDIO="hme_audio.c hme_mdct.c hme_aac.c hme_opus.c"
export UBSAN_OPTIONS=print_stacktrace=1

failed() {
  echo "FAILED  $1"
  head -n 60 "$WORK/$1.log"
  echo "$1" >> "$WORK/failed"
}

# run <program> <log> <arguments>
run() {
  program=$1
  log=$2
  shift 2
  if "$WORK/$program" "$@" > "$WORK/$log.log" 2>&1; then echo "ok      $log"; else failed "$log"; fi
}

# check <name> <sanitizers> <simd or scalar> <parts to run side by side> <sources and flags>
check() {
  name=$1-$3-${2%%,*}
  sanitizers=$2
  [ "$3" = simd ] && kind="-D__wasm_simd128__ -Itest/portable -isystem $SIMDE" || kind=-DHME_PLAIN_C
  parts=$4
  shift 4
  if "$CLANG" -std=gnu11 -O2 -g -fno-omit-frame-pointer -Wno-unknown-attributes "-fsanitize=$sanitizers" \
      -fno-sanitize-recover=all $kind "$@" -o "$WORK/$name" -lm -lpthread > "$WORK/$name.log" 2>&1; then
    part=0
    while [ $part -lt "$parts" ]; do
      run "$name" "$name-$part" $part "$parts" &
      part=$((part + 1))
    done
    wait
  else
    failed "$name"
  fi
}

rm -f "$WORK/failed"
[ "$(uname)" = Linux ] && MEMORY=memory || MEMORY=
for sanitizers in address,undefined $MEMORY; do
  for kind in scalar simd; do
    check stress "$sanitizers" $kind 1 test/stress.c test/guard.c &
    # Every file sees the heap for tests instead of the real one.
    check audio "$sanitizers" $kind 4 -include test/guard.h test/audio.c test/guard.c $AUDIO &
  done
  check kernels "$sanitizers" simd 1 test/kernels.c &
done
wait
for kind in scalar simd; do
  check threads thread $kind 1 test/threads.c hme_encoder.c hme_color.c hme_muxer.c $AUDIO &
done
wait
[ ! -e "$WORK/failed" ]
