// Compiles native/ to WebAssembly with nothing but clang.
//   build/simd.wasm    the library (128-bit SIMD), embedded in the JavaScript bundles
//   build/scalar.wasm  the same without SIMD, for very old engines
//   build/cli.wasm     a WASI command for wasmtime, wasmer, and so on (--cli)
//   build/kernels.wasm the SIMD against plain C test (--cli)
//   build/stress.wasm, build/audio.wasm
//                      the tests with hostile input (--cli)
import { execFile } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { findClang, root } from "./toolchain.mjs";

const run = promisify(execFile);
const VIDEO = ["hme_encoder.c", "hme_muxer.c", "hme_color.c"];
const AUDIO = ["hme_audio.c", "hme_mdct.c", "hme_aac.c", "hme_opus.c"];
const LIBRARY = [...VIDEO, ...AUDIO];
const COMMON = ["-std=gnu11", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-Wno-unused-function"];
// -O3 is a seventh larger and no faster. clang would also run any wasm-opt it finds in the PATH, so that builds differ.
const FAST = ["-O2", "-flto", "-DNDEBUG", "--no-wasm-opt"];
const OPTIMIZED = [...FAST, "-Wl,--strip-all"];
const SIMD = ["-msimd128"];
// A reactor has no main; the host calls _initialize once. hme_runtime.c removes the only import.
const REACTOR = ["-mexec-model=reactor", "-Wl,-z,stack-size=262144"];
// Keep function names so that profilers can attribute samples.
const PROFILE = [...FAST, "-Wl,--strip-debug"];

export async function buildNative({ cli = false } = {}) {
  const clang = await findClang();
  mkdirSync(join(root, "build"), { recursive: true });
  const compile = async (output, sources, flags) => {
    const path = join(root, "build", output);
    const { stderr } = await run(clang, ["--target=wasm32-wasip1", ...COMMON, ...flags, ...sources, "-o", path], { cwd: join(root, "native") });
    if (stderr) process.stderr.write(stderr);
    console.log(`build/${output} ${(statSync(path).size / 1024).toFixed(1)} KB`);
  };

  const jobs = [
    compile("simd.wasm", ["hme_runtime.c", ...LIBRARY], [...OPTIMIZED, ...SIMD, ...REACTOR]),
    compile("scalar.wasm", ["hme_runtime.c", ...LIBRARY], [...OPTIMIZED, ...REACTOR]),
  ];
  if (cli) {
    jobs.push(
      compile("cli.wasm", ["hme_cli.c", ...VIDEO], [...PROFILE, ...SIMD]),
      compile("kernels.wasm", ["test/kernels.c"], ["-O2", ...SIMD]),
      compile("stress.wasm", ["test/stress.c", "test/guard.c"], ["-O2", ...SIMD]),
      // Every file sees the heap for tests instead of the real one.
      compile("audio.wasm", ["test/audio.c", "test/guard.c", ...AUDIO], ["-O2", ...SIMD, "-include", "test/guard.h"]),
    );
  }
  await Promise.all(jobs);
}

if (process.argv[1] === import.meta.filename) {
  await buildNative({ cli: process.argv.includes("--cli") });
}
