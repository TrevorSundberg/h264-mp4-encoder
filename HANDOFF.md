# Review notes for the Tower port

These notes cover the Tower port for version 2.1.0. They stay out of the npm package.

## Compatibility and publishing

The release review tightened input copies. Each copy into the encoder checks the byte count and writes through a view bounded to the destination allocation. A shared input that grows during the copy cannot extend the destination. Worker capture rejects an incomplete ImageData before it enters the buffer pool. The synchronous path keeps the dimensions used to allocate its frame storage. Audio setup releases the core handle if its wrapper cannot be allocated. Failure to queue a sound packet prevents a successful finalization of an incomplete recording.

Both factories consume supplied Wasm bytes or a successful response before returning control. Worker settings keep the original getter order. The frame paths validate byte views, including detached buffers. CommonJS exports are read-only. Creating the encoder and its settings also works with inherited read-only properties.

The synchronous encoder can finalize with the scalar and SIMD Wasm from either earlier 2.0.0 build. Twelve comparisons of multi-frame files and fragments passed. The new worker requires a core with its worker program. Deploy separate JavaScript, Wasm, worker and WebGPU files together from one version. The default entry already embeds the core and worker.

Worker methods return promises as before. Reflection reports ordinary functions for `addFrame`, `addAudio` and `finalize`, and `FS.readFile` has no own `prototype`. The public declarations, export paths and method arities match the pre-port checkout.

## What changed

238 of the 266 source-tree files are Tower. [The host files](docs/development.md#host-files) are `scripts/build.mjs`, which npm can run before a compiler is present, and `demo/index.html`, which supplies the GitHub Pages controls and styling. Type declarations, CI configuration, package metadata, documentation, licenses and test assets stay in the formats their consumers need. There is no separate JavaScript API source. Tower generates the public factories, including the option reads that must happen before the first await. Bundler and compatibility tests still create JavaScript, HTML and TypeScript consumers to exercise the real interfaces.

Run `npm ci` and `npm run build`. The first build fetches and verifies [Tower v0.2.62](https://github.com/TrevorSundberg/tower/releases/tag/v0.2.62) from [c63756475](https://github.com/TrevorSundberg/tower/commit/c63756475dd27a216094878598bbbe169965178f) and wasi-sdk 35. The five archive hashes are in `scripts/build/tower/MANIFEST`. The installer reads `toolchain.json` to launch the compiler and locate the SDK. The published Windows archive omits this file. For a verified archive without it the installer checks for the expected files and writes their paths locally. The compiler builds the native driver with `--project-root . --process`. That program uses the same release for every target. The package uses wasi-sdk's Clang and wasm-ld for link-time optimization. Sanitizer builds use unoptimized LLVM IR and Clang 19.

Tower now emits standalone HTML, a classic script or a loadable ES module. `--shell-file` locates the program in an existing page, and `--pre-js` and `--post-js` run application code around startup. The bundler fixture uses `--target browser --emit esm` directly. The demo and benchmarks use the same writer with their linked images. After building, open `build/bench/browser.html` or run `npm run bench:browser`.

The [Tower SDK change](https://github.com/TrevorSundberg/tower/commit/36e0ff4d3b40151d69b8d63c0e76c7417d69e420) supplies packed library writers, the linker and decoder, the JS test framework, loopback test server and browser support. The two WebGL state and transform feedback programs now compile from Tower, with reflected names replacing literals. The driver checks for all five shader sources before starting work. Clean and incremental builds with a missing benchmark shader both failed and named the missing file. The old incremental build had reused an obsolete module.

The WebGPU device cache keeps the current device and releases a lost one once startup, frames and loss callbacks finish. A delayed rejection cannot evict a newer compilation at the same dimensions. In a forced-GC test with mock JS devices, the old port retained 16 of 16 lost devices after both successful and rejected initialization. The C/TypeScript reference and the revised port retained zero in both cases. All three retained one healthy shared device. This measures reachable JS objects. It does not measure graphics memory. The eight new WebGPU tests also cover pending compilation, verification, readback, recovery and notification of multiple encoders. Five benchmark regressions cover argument validation and error handling.

Tower supplies the MDCT, streaming resampler, WASI file layer and child process support for native builds. The compiler now embeds the worker script as a declared input and accepts the sanitizer and build options directly. The [third-party notices](THIRD_PARTY_LICENSES.md) list the Tower code included in the package.

The current build uses Tower's `js_bound_method` and `define_forwarded` to set up encoder methods and settings. Functions keep their own settings alive when called through a proxy or saved separately. Frame capture reads the JavaScript source tag once and compares it directly.

WebGPU keyframes still process the same diagonals in order. The shader uses the dispatch dimensions to identify the short diagonals near either corner. A 1080p frame uses 20 bind-group updates across the 254 diagonals, down from 254 updates. Two more reconstruction tests exercise a single column of blocks and overlapping corner ranges.

Each realm keeps weak references to the module and the last clean core that used frame storage. A later synchronous encoder can reuse it even after a worker ran. Garbage collection can reclaim it during that gap. A synchronous encoder that never used frame storage leaves nothing in the cache. Repeated deletion while releasing a core is harmless, including when a custom WeakRef constructor calls back into the encoder.

Encoding workers now call the H.264 encoder constructor inside their own Wasm instance. Previously each worker passed seven numeric arguments back through JavaScript to the same instance. Both paths share the conversion checks for those arguments. Only a worker that receives video allocates its reusable frame messages and only one that starts audio allocates a sound packet list.

## Compiler verification

Both [the JavaScript bridge](https://github.com/TrevorSundberg/tower/commit/62423bfef727e53502f4a6071083e0707c3c95d6) and [the smaller decoder](https://github.com/TrevorSundberg/tower/commit/c63756475dd27a216094878598bbbe169965178f) reached Tower main through the full commit hooks. The latter removes the heap allocator from fixed-buffer DEFLATE decoding. Jenkins build 1519 passed on the release commit. I checked the five archive hashes against the publisher’s checksums and GitHub and inspected the published Windows compiler sources. The website still reported revision `d9eec2ad2` during verification. Newer GitHub releases exist. I kept this package pinned to the release I tested. This package takes its compiler from the GitHub release.

The v0.2.62 hooks on this computer passed all 312 Linux x64 CTests, including the recipe’s native checks, and all 240 headless browser tests in Docker with software graphics. Node passed 564 and skipped two cases requiring special builds. Both passed with those builds. The Windows host and site checks passed, including all 240 browser tests on the Radeon. I also ran the Windows browser tests on software graphics for the earlier bridge commit. That run passed all 240.

On the earlier v0.2.51 release I exercised the standalone page, custom shell, classic script and ES module in Chrome, Edge, Firefox and WebKit (16/16). From Windows I verified both macOS cross-linked executable architectures and the Linux ARM64 object. I had no Mac or ARM host for execution.

## Encoder verification

The reference is the C and TypeScript package at `d465c44`. The host runs Windows 11. Runs used Node 26.15.1 unless indicated. Browsers ran headless.

Fresh Windows x64 and Linux x64 builds used the same sources and verified Tower and wasi-sdk releases. Windows used the local tool cache and Docker used its own image. All 124 generated files compared by the build verifier matched byte for byte (9,564,407 bytes). The five generated shader modules and the worker also matched. Of 58 intermediate files, 22 LLVM bitcode objects differed in binary form. All 22 produced identical LLVM disassembly.

| Suite | Passed | Failed | Skipped |
|---|---:|---:|---:|
| Node 26.15.1 | 459 | 0 | 0 |
| Node 20.16.0 | 398 | 0 | 61 |
| Node 22.3.0 | 398 | 0 | 61 |
| Chrome 159.0.8154.113 | 99 | 0 | 13 |
| Edge 159.0.4402.78 | 99 | 0 | 13 |
| Firefox 162.0.1 | 73 | 0 | 39 |
| WebKit 27.2 | 37 | 0 | 75 |
| Shaders | 17 | 0 | 0 |
| Bundlers and TypeScript | 25 | 0 | 0 |
| Linux sanitizers | 24 | 0 | 0 |
| C output hashes | 996 | 0 | 0 |

The original 283 Node, 460 browser and 25 bundler cases were all present by name. No passing case became a skip. Of the original browser skips, 20 now pass. The browser total including shaders is 325 passed and 140 skipped. Skips cover browser-specific paths, missing WebGPU adapters, codecs and other unavailable browser features. The 61 CLI cases skipped on each older Node version exercise Node 26 WASI behavior. All ran on Node 26.

Ten additional worker cases matched C in output or error, including deliberately invalid BigInt settings, numeric strings, dimensions that need padding and temporal denoising. The restricted WASI test produced the same fragmented MP4 bytes without seek rights. Both tools rejected a header patch without seek rights. For `--loop`, the port reports a failed rewind where C returns success.

The installed package passed 258 original public Node cases and 25 original bundler cases after the harness used the new WebGPU marker. The Tower bundler tests already recognize both markers. The previous WebGL query timeout reproduced on C as well. The Tower test checks the framebuffer, draw calls and active query if even the control draw returns no result. It passed in all four browsers.

All nine Node README runs and ten Chrome examples passed. The offline demo produced a 300-frame 800×600 H.264 recording in each browser. The prepublish check accepted the matching tag and rejected a wrong tag, old script banners, missing files, empty files and directories in place of files. It does not check the version of a nonempty standalone Wasm binary. `npm audit` found no vulnerabilities. All 139 files installed from the local tarball matched the build, including 14 public artifacts and 120 Tower library sources. Both core modules have no imports and retain all 40 original exports with five additions.

An independent calculation checked the worker canvas queue against 4,480 combinations of dimensions, worker count, group size and queue size. A controlled browser test passed 20 scheduling checks with simulated workers, including frame order and rate changes.

## Performance

### 2.1.0 spot checks against C before the final input checks

I reran 12 workloads in four paired rounds each, alternating which package ran first. Tower had the lower median in all 12 and won 42 of 48 pairs. All 40 encoding pairs had matching MP4 sizes and SHA-256 hashes. Eight pairs measured Node startup from process launch. No other benchmark or build ran during these measurements.

| 1080p RGBA, median ms/frame | C sync | Tower sync | C worker | Tower worker |
|---|---:|---:|---:|---:|
| Node, speed 0 | 12.3095 | 11.9941 | 2.8908 | 2.5739 |
| Node, speed 2 | 7.7029 | 7.5567 | 2.2372 | 1.8170 |
| Node, speed 10 | 5.2310 | 5.1201 | 1.8587 | 1.4606 |
| Chrome, speed 2, raw | 7.8675 | 7.8075 | 2.6446 | 2.3529 |
| Chrome, speed 2, canvas | 16.4075 | 16.0275 | 3.8750 | 3.6437 |

The Chrome worker canvas test used 120 frames. Tower won three of its four pairs. Median Node startup took 41.35 ms for Tower and 69.66 ms for C synchronously, or 59.29 ms and 87.00 ms respectively with workers.

### Earlier full comparison

The full comparison below predates the 2.1.0 interface fixes. The final input checks changed the packaged Wasm modules. The size table uses the final package. The CPU, memory and canvas investigations describe the earlier build.

**Tower beat C in at least one matched round of all 437 measurable workloads.** Across 4,764 valid pairs Tower won 2,592, tied 499 and lost 1,673. Comparing medians, Tower was faster in 374 workloads, tied in 5 and slower in 58. A single faster observation does not establish a consistent speedup. In particular, Firefox worker startup is still slower in most rounds.

Of the 388 measurable main cases, 367 had a win on the first pass and 21 needed more measurements. The other 49 come from the 31-worker, hardware WebGPU, page startup and WebKit tests. I kept all attempts, including losses. An independent replay of 27 raw files checked the times, medians, round numbers and first winning pair for each row.

I compared the two packages in the same round with the same test, input, settings, browser or runtime, and worker count. The order alternated for paired runs. The hardware WebGPU comparison rotated through all six orders of three builds. The main suite used two to six initial pairs per workload. All measurable main workloads without a win then received 24 more pairs. The two packages ran on the same Windows 11 machine on AC power, with a Ryzen AI Max+ 395 and Radeon 8060S. The timing runs held an exclusive machine lock. A difference of at most 0.000001 ms counts as a tie. The median columns compare separate medians across all valid pairs. Some displayed values round to the same number.

| Workload | Measured | At least one win | Faster median | Tied median | Slower median | Valid pairs |
|---|---:|---:|---:|---:|---:|---:|
| Node synchronous video | 72 | 72 | 63 | 0 | 9 | 356 |
| Node worker video | 72 | 72 | 72 | 0 | 0 | 188 |
| Node requesting 31 workers | 12 | 12 | 12 | 0 | 0 | 24 |
| Node running 31 workers | 12 | 12 | 12 | 0 | 0 | 24 |
| Wasmtime CLI | 22 | 22 | 18 | 0 | 4 | 148 |
| Browser canvas | 75 | 75 | 51 | 0 | 24 | 342 |
| Browser raw pixels | 102 | 102 | 94 | 1 | 7 | 288 |
| Browser WebGPU | 12 | 12 | 11 | 0 | 1 | 28 |
| WebGPU 90-frame run, startup and first submission | 6 | 6 | 2 | 0 | 4 | 288 |
| AAC | 7 | 7 | 7 | 0 | 0 | 28 |
| Opus | 6 | 6 | 6 | 0 | 0 | 24 |
| Startup in the main suite | 8 | 8 | 7 | 0 | 1 | 56 |
| Fresh browser page, four startup calls | 16 | 16 | 8 | 4 | 4 | 2880 |
| WebKit page | 15 | 15 | 11 | 0 | 4 | 90 |
| Total | 437 | 437 | 374 | 5 | 58 | 4,764 |

The main driver checks MP4 sizes and SHA-256 for Node and the browser encoding runs. Wasmtime timing uses frame counts and output size. Another pass checked 44 complete Wasmtime files. Startup measures elapsed time. The WebKit page checks recording sizes. Its real-time tests use equal capture durations and can produce different frame counts. The separate WebGPU check compares the full recordings and input hashes. A missing adapter or a failed output check never counts as a win.

No scored pair failed output validation. Firefox provided no WebGPU adapter for either package. Six speed-2 workloads could not be compared, covering 720p, 1080p and 4K with both raw RGBA and canvas input. I excluded the 14 unavailable pairs from both the win count and the medians.

### Canvas, WebGPU and warm startup

The long canvas runs have 600 frames. For 1080p WebGPU I timed creation, submission of the first frame and encoding all 90 frames including the drain. The 48 rounds per browser include eight sets of all six orders of C, the earlier v0.2.51 build and this one. Only C and the current release build count here. On fresh pages I timed synchronous and worker encoders twice in sequence. The second synchronous startup follows a worker. Firefox and WebKit timers can report zero for very short calls. The Firefox page ran three complete sets of 120 pairs. The other browsers ran one set each.

| Same workload | Unit | C median | Tower median | Wins / ties / losses | C → Tower in first winning pair |
|---|---:|---:|---:|---:|---:|
| chrome encode/1080p/s02/worker/canvas/rgba 600f | ms/frame | 2.5910 | 2.4538 | 5 / 0 / 1 | 2.5193 → 2.4125 |
| msedge encode/1080p/s02/worker/canvas/rgba 600f | ms/frame | 2.6102 | 2.4639 | 6 / 0 / 0 | 2.6052 → 2.4680 |
| firefox encode/1080p/s02/worker/canvas/rgba 600f | ms/frame | 2.7925 | 2.7433 | 5 / 0 / 1 | 2.8250 → 2.7433 |
| chrome/webgpu-cross-check/1080p/s02/worker/raw/rgba/90f | ms/frame | 3.3194 | 2.9189 | 47 / 0 / 1 | 2.6978 → 2.6856 |
| chrome/webgpu-cross-check/1080p/s02/worker/raw/rgba/90f/create | ms | 488.6000 | 503.7000 | 13 / 0 / 35 | 472.6000 → 471.3000 |
| chrome/webgpu-cross-check/1080p/s02/worker/raw/rgba/90f/first-frame | ms | 3.2000 | 3.5000 | 6 / 3 / 39 | 3.6000 → 3.5000 |
| msedge/webgpu-cross-check/1080p/s02/worker/raw/rgba/90f | ms/frame | 3.3794 | 2.9856 | 48 / 0 / 0 | 3.4144 → 2.7333 |
| msedge/webgpu-cross-check/1080p/s02/worker/raw/rgba/90f/create | ms | 530.5500 | 540.5000 | 21 / 0 / 27 | 543.5000 → 541.0000 |
| msedge/webgpu-cross-check/1080p/s02/worker/raw/rgba/90f/first-frame | ms | 3.5000 | 3.7000 | 5 / 7 / 36 | 4.5000 → 3.5000 |
| chrome startup/320x180/sync2 | ms | 0.2000 | 0.2000 | 29 / 31 / 60 | 0.4000 → 0.3000 |
| msedge startup/320x180/sync2 | ms | 0.2000 | 0.2000 | 35 / 38 / 47 | 0.2000 → 0.1000 |
| firefox startup/320x180/sync2 | ms | 0.0000 | 0.0000 | 60 / 174 / 126 | 1.0000 → 0.0000 |
| webkit startup/320x180/sync2 | ms | 15.0000 | 0.0000 | 120 / 0 / 0 | 15.0000 → 1.0000 |

### Startup and other outliers

The first Firefox worker on the 320×180 page improved from 16 ms in the previous trial to 15 ms after the direct call inside the worker. C took 13 ms. The earlier trial had no wins in 360 pairs. The current build won two. The first winning pair took 14 ms for C and 13 ms for Tower. The longer 720p worker startup test below measures a different call and has its own win.

| Workload | Unit | C median | Tower median | Wins / ties / losses | C → Tower in first winning pair |
|---|---:|---:|---:|---:|---:|
| Firefox first worker, 320×180 | ms | 13 | 15 | 2 / 12 / 346 | 14 → 13 |
| Firefox second worker, 320×180 | ms | 13 | 15 | 5 / 44 / 311 | 15 → 14 |
| Firefox worker startup, 720p | ms | 28 | 29.5 | 1 / 7 / 20 | 30 → 29 |
| Firefox worker canvas, 720p speed 10 | ms/frame | 1.3563 | 1.4094 | 4 / 1 / 21 | 1.4563 → 1.3875 |
| WebKit page, first canvas | ms | 40.5 | 48 | 1 / 1 / 4 | 44 → 38 |
| WebKit page, eight workers | ms/frame | 3.4646 | 2.5833 | 6 / 0 / 0 | 3.4208 → 2.6208 |

### All 31 workers

In the main suite a request for 31 workers gave 21 at 720p and 10 at 1080p and 4K on both packages. The queue and group size cap the number of useful workers. The separate runs below used shorter groups and verified all 31 workers on both sides.

| Same workload | Unit | C median | Tower median | Wins / ties / losses | C → Tower in first winning pair |
|---|---:|---:|---:|---:|---:|
| node/worker31/720p/s00/rgba/240f/gop6 | ms/frame | 1.0261 | 0.8042 | 2 / 0 / 0 | 1.0363 → 0.7990 |
| node/worker31/720p/s02/rgba/240f/gop6 | ms/frame | 0.8231 | 0.5734 | 2 / 0 / 0 | 0.8167 → 0.5505 |
| node/worker31/720p/s05/rgba/240f/gop6 | ms/frame | 0.7546 | 0.5292 | 2 / 0 / 0 | 0.7574 → 0.5413 |
| node/worker31/720p/s10/rgba/240f/gop6 | ms/frame | 0.7425 | 0.5199 | 2 / 0 / 0 | 0.7332 → 0.5234 |
| node/worker31/1080p/s00/rgba/160f/gop4 | ms/frame | 1.9285 | 1.6396 | 2 / 0 / 0 | 1.8979 → 1.6700 |
| node/worker31/1080p/s02/rgba/160f/gop4 | ms/frame | 1.5155 | 1.2339 | 2 / 0 / 0 | 1.5550 → 1.2321 |
| node/worker31/1080p/s05/rgba/160f/gop4 | ms/frame | 1.4188 | 1.0977 | 2 / 0 / 0 | 1.4957 → 1.0384 |
| node/worker31/1080p/s10/rgba/160f/gop4 | ms/frame | 1.3561 | 1.0452 | 2 / 0 / 0 | 1.2842 → 1.1000 |
| node/worker31/4k/s00/rgba/60f/gop1 | ms/frame | 4.9432 | 4.0577 | 2 / 0 / 0 | 5.0269 → 4.0611 |
| node/worker31/4k/s02/rgba/60f/gop1 | ms/frame | 4.8839 | 3.9321 | 2 / 0 / 0 | 4.9266 → 3.8811 |
| node/worker31/4k/s05/rgba/60f/gop1 | ms/frame | 5.0301 | 3.8568 | 2 / 0 / 0 | 5.0870 → 3.9801 |
| node/worker31/4k/s10/rgba/60f/gop1 | ms/frame | 4.4365 | 3.4860 | 2 / 0 / 0 | 4.4671 → 3.5564 |

### Other slower medians

The table lists up to ten of the largest differences per frame from the other video cases. The complete results include slower startup and audio cases as well.

| Same workload | Unit | C median | Tower median | Wins / ties / losses | C → Tower in first winning pair |
|---|---:|---:|---:|---:|---:|
| msedge encode/4k/s00/sync/canvas/rgba | ms/frame | 86.0500 | 87.1917 | 1 / 0 / 1 | 89.0000 → 85.5000 |
| chrome encode/4k/s02/sync/canvas/rgba | ms/frame | 67.2500 | 68.3750 | 1 / 0 / 1 | 68.2667 → 67.5667 |
| msedge encode/4k/s10/sync/canvas/rgba | ms/frame | 56.9917 | 58.0750 | 1 / 0 / 1 | 57.3667 → 55.9667 |
| firefox encode/4k/s02/sync/raw/rgba | ms/frame | 36.2500 | 37.3333 | 1 / 0 / 1 | 37.3333 → 35.0000 |
| chrome encode/4k/s00/sync/canvas/rgba | ms/frame | 84.6500 | 85.5417 | 1 / 0 / 1 | 86.3333 → 83.9000 |
| firefox encode/4k/s00/worker/canvas/rgba | ms/frame | 20.6625 | 21.2000 | 1 / 0 / 1 | 21.1750 → 21.1500 |
| msedge encode/4k/s02/worker/canvas/rgba | ms/frame | 19.0475 | 19.3488 | 1 / 0 / 1 | 19.4175 → 19.3825 |
| firefox encode/4k/s05/worker/canvas/rgba | ms/frame | 17.3750 | 17.6250 | 1 / 0 / 1 | 17.6750 → 17.3000 |
| webkit page/recording/canvas | ms/frame | 21.6875 | 21.9125 | 1 / 0 / 5 | 21.7000 → 21.6500 |
| chrome encode/4k/s05/sync/canvas/rgba | ms/frame | 62.0750 | 62.2750 | 1 / 0 / 1 | 64.0167 → 63.0333 |

The review evidence in the adjacent workspace is under `C:/Sandbox/h264-tower-port/work/coord/qa17/scored/`. See `pairs.csv` for each workload’s first winning pair, the source and round, both medians and the counts. `measured.md` lists every slower median, failed output and missing measurement. `qualify/results/` and `extra/repeat/` in the parent directory keep the original attempts, input checks and power records.

### Earlier investigation of canvas capture

I traced 15,840 canvas frames in headless Chrome with eight workers at 1080p and speed 2. All arrived as RGBX. The same gap occurred with GPU conversion disabled. The time inside the encoder was slightly lower in Tower. Most of the extra time came before encoding, during submission, readback and waiting for a worker. These measurements overlap across threads, so they cannot assign the whole difference to any one operation.

The default queue could hold 16 unread 1080p frames. On frame 17 the caller had to wait for a read, but the next worker could only start at frame 21. About 97% of time waiting in `addFrame` occurred at that limit. A separate Chrome experiment varied the unread limit on the page while keeping the same codec and inputs. Each cell below is the median of eight recordings in milliseconds per frame.

| Frames | C | Tower, limit 16 | Tower, limit 20 | Tower, limit 24 |
|---|---:|---:|---:|---:|
| 120 | 3.759 | 3.841 | 3.635 | 3.634 |
| 600 | 2.505 | 2.542 | 2.394 | 2.356 |

All 64 files matched the expected hash for their length. A limit of 20 beat C and the previous Tower limit in all 16 pairs. In the 600-frame sample, peak estimated pixel payload rose from 395.5 MiB to 498.3 MiB. A limit of 24 reached 556.7 MiB and used more CPU. I chose one group of 20. The actual limit depends on resolution, group size and queue settings.

Only multi-worker Wasm canvas input can use the wider window. The engine still checks `maxQueuedFrames` and GPU backpressure. It budgets for one more submission and padded YUV rows, and keeps the original limit when the estimate exceeds 640 MiB. That estimate covers queued pixels. The process also uses browser surfaces, worker heaps and other buffers. Callers should await each `addFrame`. If they submit several mixed inputs concurrently, a later canvas promise can now settle before an earlier raw frame’s promise. The worker still encodes frames in submission order. I checked the compiled version without changing its settings. At default 1080p it allowed 21 frames including the call in progress. The odd-width, large queue, long group, raw input and 4K checks retained their original limits. All 16 files from these checks matched.

During initial testing I also compared the previous Tower build to a first version of this change without the row padding check. One Chrome recording from the previous build measured 24,451,210 bytes. The other 17 previous recordings and all 18 new recordings had the expected 24,451,381 bytes. I retained the anomalous digest (`32a1f85b6261…`). That run saved no pixels or MP4, so its cause is unknown. A separate trace of 36 long recordings found no differences in 21,600 packet lengths.

## Size, CPU and memory

| File | C bytes | Tower bytes | Tower gzip bytes |
|---|---:|---:|---:|
| h264-mp4-encoder.min.js | 168,286 | 218,792 | 163,130 |
| h264-mp4-encoder.webgpu.min.js | 79,711 | 40,668 | 33,465 |
| slim.mjs | 87,711 | 107,536 | 65,959 |
| simd.wasm | 198,338 | 233,669 | 96,396 |
| scalar.wasm | 159,237 | 207,811 | 90,575 |

Tower gzip sizes come from the build report. The production webpack fixture has a 250,000-byte warning threshold.

| Entry | JavaScript bytes | Warning count | Bytes to threshold |
|---|---:|---:|---:|
| h264-mp4-encoder | 209,374 | 0 | 40,626 |
| h264-mp4-encoder/slim | 91,344 | 0 | 158,656 |
| h264-mp4-encoder/webgpu | 249,983 | 0 | 17 |

The full and slim JavaScript entries and both core modules grew relative to C. The WebGPU companion shrank. The development WebGPU bundle measured 274,828 bytes, above the production limit. The local npm tarball measured 1,355,923 bytes compressed.

For the initial four rounds per case, process CPU includes startup and encoding across threads. The table sums the median CPU time of each case and shows the largest median resident set size. Machine load is the median across all attempts for that package.

| Workload | CPU ms, C → Tower | Peak MiB, C → Tower | Machine load, C → Tower |
|---|---:|---:|---:|
| Node sync | 6030 → 5319 | 440.4 → 429.8 | 5.1% → 5.0% |
| Node workers | 50745 → 42929 | 1587.8 → 1295.2 | 16.9% → 16.8% |
| Node AAC | 899 → 720 | 91.8 → 81.0 | 4.5% → 5.0% |
| Node Opus | 829 → 711 | 90.2 → 81.5 | 4.9% → 4.8% |

Median system load was 4.3% → 4.8% for Wasmtime and 10.3% → 10.9% for the main browser group. Synchronous RGBA at speed 0 used 720p 16.5 → 18.4 MiB, 1080p 36.5 → 40.9 MiB, 4K 142.7 → 160.4 MiB of Wasm memory. The Tower build uses about 12% more Wasm memory here even though the median peak resident set is smaller in the two Node video groups.

## Limits of this review

### Four earlier browser recordings missed the reference hash

An earlier strict comparison with the v0.2.51 build failed. The main comparison, C hash corpus, raw worker checks, long canvas runs and independent WebGPU check all passed. Four later canvas recordings had different MP4s. I kept all four, extracted the H.264 samples and used FFmpeg to compare the first changed frame. Frame numbers below start at 1.

| Browser and implementation | Workload | Expected → actual bytes | Different frames | Observed SHA-256 prefix |
|---|---|---:|---:|---|
| Edge, Tower | 1080p worker canvas, Wasm, speed 2 | 4,920,371 → 4,920,411 | 103–120 | `637ce4a866c4` |
| Edge, Tower | 4K WebGPU canvas, speed 2 | 4,521,273 → 4,521,326 | 7–20 | `ebc3e8c139d4` |
| Chrome, C | 4K WebGPU canvas, speed 2 | 4,521,273 → 4,521,276 | 19–20 | `b59bf3ba9a96` |
| Edge, C | 720p worker canvas, Wasm, speed 2 | 2,986,052 → 2,986,249 | 64–80 | `128113b95ecc` |

For the 1080p worker case, 12 of 12 C files and 11 of 12 Tower files matched. The first changed frame had identical luma, with 19 U and 18 V samples different in a 4×5 area. In the 4K sweep one Tower recording in Edge differed. All 12 subsequent Edge recordings matched, but one C recording in Chrome differed. Both 4K changes ended at the next key frame. The first changed 4K frames had differences in small areas, 253 luma samples in Edge and 20 in Chrome.

The 720p difference came from the 15-pair follow-up. At speed 2 in Edge, all 15 Tower files and 14 of 15 C files had the expected hash. In the first changed frame, 20 luma and 40 chroma samples differed. All four outliers were confined to a single group of pictures in their respective files.

I ran separate diagnostics after timing. For 64 new 1080p and 264 new 720p recordings in Edge I compared all 49,920 worker frames both after storage and just before encoding against an independent BT.709 conversion of the source pixels. All used RGBX capture. In 32 more 4K recordings, I copied back all 960 WebGPU input textures and compared them with their source bitmaps. Every comparison and all 360 recordings matched. A separate Chrome worker check compared 4,320 RGB frames across 36 recordings and all matched.

For the same sources at the three affected resolutions, all 44 raw-input attempts in the primary and supplemental comparisons also produced the expected hashes. The diagnostics change the timing. The four original runs retained MP4s but no input pixels, so they do not identify where the change began. The latest runs produced no such mismatches. Byte identity for every live canvas capture remains unproven.

### Scope

The results describe the hardware, browsers and versions above. No test used a physical Mac or ARM host. Firefox WebGPU was unavailable. Browser memory readings do not include every graphics allocation. No release was made for this encoder.
