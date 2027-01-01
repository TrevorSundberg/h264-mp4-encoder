# Development

## Build

Install Node, curl and tar, then run `npm ci` and `npm run build`. The first native build downloads the [Tower release](https://github.com/TrevorSundberg/tower/releases) pinned in `scripts/build/tower/MANIFEST` and wasi-sdk 35. The build checks the SHA-256 digests before extracting the tools into `.toolchain`. The container caches its tools in the image.

The repository manifest selects the release and the archive digest for each platform. Inside the extracted release, `toolchain.json` describes the host platform, executable, optional driver and Tower SDK directory. All paths in that file are relative to the release root. When the pinned archive lacks this file, the installer checks the three paths and writes the equivalent metadata after verifying the archive digest. A custom H264_TOWER_HOME must supply the metadata itself.

`scripts/build.mjs` reads this file and starts Tower directly, without a shell. Tower compiles the native build program, encoder, shaders and tests. The build program uses the same Tower command and SDK for its child processes. The separate wasi-sdk supplies clang and wasm-ld.

- **Windows x64** and **macOS x64 or arm64** use the tools that ship with the OS for downloading and unpacking the archives.
- **Linux x64 or arm64** also needs the glibc development files (`apt install libc6-dev` on Ubuntu). Native sanitizer tests need Linux x64 with clang 19 and its sanitizer runtimes.
- **Docker or Podman** builds the image in `scripts/build/Dockerfile` for other hosts. Set `H264_BUILD_ENVIRONMENT=container` to request this path explicitly or `H264_BUILD_ENVIRONMENT=native` to require a native build.

CI uses the Linux container for published files. Native Windows, macOS (Intel and Apple silicon) and Linux arm64 jobs compare the package, all test files, WebAssembly modules, benchmarks and demo with the Linux x64 build byte for byte.

| Command | |
|---|---|
| `npm run build` | The package (`dist`, `embuild/dist`), tests, demo, benchmark and command-line encoder |
| `npm run build:native` | Compile the WebAssembly modules and prepare the test files, without assembling the package, demo or benchmark pages |
| `npm test` | The tests in Node. Install both `ffmpeg` and `ffprobe` on the `PATH` for decoder checks |
| `npm run test:browser` | Chrome and Edge if installed, Firefox and WebKit after `npx playwright-core install firefox webkit`. All headless |
| `npm run test:bundlers` | Small apps with Vite, webpack, Rollup, esbuild and TypeScript |
| `npm run test:sanitizers` | The native tests with address, memory and thread sanitizers, on Linux or in the container |
| `npm run bench:browser` | Run the [browser benchmark](../bench/README.md) headless and print JSON |

After a full build, open `build/demo/index.html` or `build/bench/browser.html` directly in a browser. For command-line runs from the repository root, use the generated launchers.

```sh
node build/bench/browser_driver.mjs --browser chrome --speed 5
node build/test/run.mjs browser chrome
node build/test/run.mjs node --package ../another-checkout
node scripts/build.mjs --check
```

`--package` selects another built package while keeping this checkout's tests and fixtures. The publish workflow uses `--check` to verify the entry points in `package.json` with the generated test runner. Neither command rebuilds the package.

### Local tools and compiler options

- Set `H264_TOWER_HOME` to the root of an unpacked Tower release with a schema 1 `toolchain.json` for your host. The container accepts a `linux-x64` release and mounts it read-only. Unset the variable to use the pinned release.
- Set `WASI_SDK` to use a local wasi-sdk for a native build. For a custom compiler and linker set `CLANG` and `WASM_LD` together. A container needs paths that exist inside the container.
- `H264_WASM_PIPELINE` chooses `lto`, `ir` or `object`. The default with wasi-sdk is `lto`. With a custom clang or linker the default is `object`. See `scripts/build/wasm_build.tower` for the compiler and linker flags.
- The default build disables SLP vectorization in Tower and lets wasi-sdk do it during link-time optimization. `H264_SLP=on` also enables that optimization in Tower. The container forwards `H264_SLP`, `H264_WASM_PIPELINE`, `CLANG` and `WASM_LD`.

The release CLI uses [LLVM 20](https://github.com/llvm/llvm-project/blob/1e57ee22ca274b663eeb279fd86e7010a8441c99/cmake/Modules/LLVMVersion.cmake). For the encoder, Tower emits optimized IR and wasi-sdk 35 finishes the build with link-time optimization. The sanitizer tests use `--emit llvm`, `--array-bounds checked` and `--sanitize address`, `memory` or `thread`. Clang 19 then optimizes with `-O2` and applies the matching `-fsanitize` instrumentation. LLVM 20 can introduce instructions such as `icmp samesign` during optimization that Clang 19 cannot parse.

### Command-line encoder

The command-line encoder runs in a WASI Preview 1 runtime. It accepts sequential input and can write fragmented MP4 to a stream. Use a seekable input for `--loop` and a seekable output for a regular MP4.

```
wasmtime --dir . build/cli.wasm --width 1920 --height 1080 --speed 5 input.yuv output.mp4
```

## Where things are

| | |
|---|---|
| `src/h264/`, `src/audio/`, `src/mp4/`, `src/color/` | The H.264, AAC and Opus encoders, the MP4 writer, color conversion |
| `src/module/` | What becomes `simd.wasm` and `scalar.wasm` |
| `src/api/`, `src/browser/` | The JavaScript API and its workers. Canvas capture, WebGL, WebGPU and WebCodecs |
| `src/webgpu/` | The H.264 encoder in compute shaders, and its driver |
| `src/cli/`, `src/lib/` | The command-line encoder, shared helpers |
| `scripts/build/` | The Tower build and the list of outputs in `package_contents.tower` |
| `types/` | The TypeScript declarations of the package |
| `test/`, `bench/`, `demo/` | Tests ([more](../test/README.md)), benchmarks, the demo page |

[architecture.md](architecture.md) explains how the parts work together.

## Host files

Two hand-written host files remain.

| File | Reason |
|---|---|
| `scripts/build.mjs` | Node prepares the pinned compiler and starts the Tower build, directly or in the container |
| `demo/index.html` | The GitHub Pages demo's markup, styles and script tags. Its behavior lives in `demo/demo.tower` |

`types/` contains declarations for TypeScript consumers. The Dockerfile, GitHub workflows, package manifests and lockfiles configure external tools.

## Generated files

Edit the Tower sources and rebuild to change these files. The output list and shader inputs live in `scripts/build/package_contents.tower`.

| Output | Source |
|---|---|
| `build/templates/` | `scripts/build/package_files.tower` uses Tower's `library.javascript_package` to generate the public factories in `entry.js` and internal factories in `packed.js`, configure `worker.js`, register the WebGPU module in `webgpu.js` and forward the legacy Node import in `embuild-node.js` |
| `dist/index.mjs`, `dist/index.js`, `dist/slim.mjs` and the classic scripts in `dist/` | The builder links the templates with Tower's runtime, inserts the version and packed WebAssembly, and writes each module format. The slim entry uses a URL for `simd.wasm` |
| `src/generated/*.tower` | Tower emits shader source and binding information with `--emit glsl-module` or `--emit wgsl-module`. This includes the WebGL context tests from `test/browser/page/gpu_context_shader.tower` |
| `build/test/run.mjs`, `build/test/browser/page/tower.mjs` and `tower-worker.js` | `scripts/build/tests.tower` uses `library.js_launchers` for Node, ES modules and classic workers. It copies the SDK runtime to `build/test/js/` |
| Other pages and scripts in `build/test/browser/page/` | `scripts/build/test_pages.tower` uses `library.browser_output` for the fixtures served at `/page/`. The strict Content Security Policy page loads a separate `csp.js` |
| `build/demo/demo.js`, `build/bench/browser_page.js` and `build/bench/browser_driver.mjs` | `scripts/build/package_files.tower` passes the linked WebAssembly in `build/programs/` to `library.browser_output`. The pages use classic scripts and the Node driver uses an ES module |
| `build/bench/browser.html` | `scripts/build/benchmark_page.tower` supplies controls and script URLs to Tower's `browser_page` writer |

The tests use `library.js.values` to construct JavaScript data, `library.js.testing` to register suites and `library.js.assertions` to check results. `library.js.test_runner` runs files in separate Node processes. `library.js.test_server` serves browser fixtures on the loopback interface. This repository selects the files, prepares the package under test and defines its HTTP routes and headers.

On Node versions without JavaScript Promise Integration, the launcher selects an `.asyncify.wasm` variant. To create these variants, `scripts/build/wasm_build.tower` uses Tower's `library.wasm_package` to export the stack pointer, then runs Binaryen with the Node executable that started the build.

The bundler tests generate real HTML, static JavaScript imports and TypeScript consumers in temporary projects. `tower test/bundlers/page/page.tower --project-root . --target browser --emit esm --entry app_main -o build/test/bundlers/app.mjs` packages `test/bundlers/page/page.tower` as `build/test/bundlers/app.mjs`. This module receives the bundled encoder exports and embeds its own Wasm, so the test can detect the slim package’s separate Wasm request. See the [test guide](../test/README.md) for individual test commands.

## Rules

- **Speeds 0, 1, 2 and 10 keep their output**, a promise since version 1. 3 to 9 may change.
- **The interface of versions 1 and 2 stays.** So do the published file names.
- **No shared memory.** The package must work on pages without special HTTP headers.
- **Bundle size.** webpack warns above 244 KiB for the main and the WebGPU bundle together. The production test fails on any warning.
- **WebGPU is experimental and opt-in**, in a file of its own. `"auto"` never picks it.
- **Shaders** live in Tower source. Register new inputs in `generators` in `scripts/build/package_contents.tower`. Missing inputs fail the build even if a previous output is still in `src/generated/`. Never hand-edit the generated files.
- **Function names.** Two functions with the same name in one program get the path of their file into the name section of `build/cli.wasm`, and CI then finds different files on Windows and Linux. Give them different names.
- **A new pixel format** also needs new counts in `test/browser/webgpu.tower`.
- To update **Tower**, change the release tag and all five SHA-256 digests in `scripts/build/tower/MANIFEST`. Compare the resulting Windows, macOS and Linux package files.
- **Sound quality.** Both audio encoders were tuned with ViSQOL, a model of hearing. Compare changes on sounds that were not used for tuning. On 16 film excerpts at about 128 kbps, AAC scores 4.52 of 5 (ffmpeg's AAC 4.09) and Opus 4.55 (libopus 4.46 at the same size).

## Tried and rejected

Sharing the motion search between GPU and CPU, a whole encoder in WebGL2, splitting the entropy coding, profile-guided optimization, and relaxed SIMD. All were measured, and none was worth it.

## Ideas

- CABAC, for files that are roughly 7 to 23% smaller.
- Keep Opus closer to the requested bitrate on film sound. It uses about 11% more there.

## Release

Use the intended release version in place of `2.1.0` in these commands.

1. Check `package.json` and `package-lock.json`. Only if the version needs a bump, run `npm version 2.1.0 --no-git-tag-version` and include both files in the pull request.
2. Merge to `master` after CI passes. Node and bundler tests run on Linux, Windows and macOS. The browser suite, older Node versions and sanitizers run on Ubuntu.
3. On the tested `master` commit, create the matching annotated tag once with `git tag -a v2.1.0 -m "Release 2.1.0"` and push it with `git push origin v2.1.0`.

The tag runs all tests again, publishes to npm and updates the demo page. npm trusts `publish.yml` in this repository, so no login or token is needed. npm serves a new version after a few minutes, unpkg about 5 minutes later.
