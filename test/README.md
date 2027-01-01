# Tests

The build compiles the Tower tests to WebAssembly and generates their Node launcher at `build/test/run.mjs`.

```
npm run build               # the package, the native tests and the Tower tests (build/test)
npm test                    # the node suite
npm run test:browser        # the browser suite
npm run test:bundlers       # installs test/bundlers/package.json, then the bundlers suite
npm run test:sanitizers     # the native tests with clang's sanitizers (Linux, or the build container)
```

Build again after a change: the tests run what is in `build/` and `dist/`.

## The kinds

| Directory | What it tests |
|---|---|
| `node/` | The package in Node: its interface, errors, files, sound, threads, the command line encoder and the WebAssembly exports. `kernels_test.tower` also runs five of the native tests, and `sources_test.tower` the tests that stand beside the sources (`src/**/*_test.tower`). |
| `browser/` | The package in Chrome, Edge, Firefox and WebKit (one file each, all with the tests of `suite.tower`), and the WebGPU shaders in Chrome. The code that runs in the page is in `page/`. |
| `bundlers/` | Package imports built with esbuild, Rollup, Vite and webpack. A Tower app (`page/page.tower`) exercises each bundle in Chrome. `typed_consumer.tower` generates temporary type probes and imports for five TypeScript configurations. The Node tests use those compiled imports to run both encoder APIs. |
| `native/` | Programs that use the encoders and the muxer without JavaScript: SIMD kernels against plain ones, hostile input, failing allocations, recorded hashes, threads. |
| `support/` | Package snapshots, ffmpeg, an MP4 reader, synthetic frames and sound. |
| `fixtures/` | One second of a 440 Hz tone in AAC and in Opus. |

`build/kernels.wasm`, `inter.wasm`, `stress.wasm`, `audio.wasm` and `muxer_hashes.wasm` are native tests built for
WASI, which `npm test` runs. `encoder_hashes`, `opus`, `numbers` and `threads` run only with `npm run test:sanitizers`.

## How a test is built and started

- `scripts/build/tests.tower` compiles `<suite>/<name>_test.tower` to `build/test/<suite>/<name>_test.wasm`, and
  `browser/page/page.tower` to the module that the test pages load. A new `_test.tower` file needs no registration.
- `scripts/build/test_pages.tower` generates the browser documents and their worker entry points in
  `build/test/browser/page/`. The server mounts that directory at `/page/`. The bundler tests write the app's
  HTML and static imports directly into each temporary project so the real bundler resolves the package.
- A test beside a source (`src/**/<name>_test.tower`) has a function `register` that adds its tests. A new one is
  imported and listed in `node/sources_test.tower`.
- A test file exports `test_main`, which registers its tests with `describe()` and `test()` of
  `library.js.testing`. Tower also supplies assertions, the loopback server and the file runner.
- `build/test/run.mjs` loads a module with Tower's JavaScript bridge. Without a file it loads the runner,
  `build/test/run.wasm`, compiled from `test/run.tower`. The runner discovers tests in `test/` and starts each
  compiled test in a Node process of its own, four at a time.
- The runner first copies the files that npm would publish into an empty project. The tests load the package from there.
- A test waits for promises in a fiber, which needs JavaScript Promise Integration. On Node versions without
  that support the launcher selects the `.asyncify.wasm` variant. `HME_TEST_ASYNCIFY=1` forces this in any Node.

## Run a part

```
node build/test/run.mjs node settings                          # files of the suite whose name contains "settings"
node build/test/run.mjs browser chrome                         # one browser
node build/test/run.mjs node --name-pattern "sample rate"      # tests (or suites) whose name matches
node build/test/run.mjs node --skip-pattern "bitrate"          # all but those
node build/test/run.mjs build/test/node/settings_test.wasm     # one file, without the runner
npm run test:sanitizers -- stress                              # native tests whose name starts with "stress"
```

`--package DIR` tests the package of another checkout. The tests, their launcher and the fixtures still come
from this checkout. `--file-timeout SECONDS` changes the time limit of a file
(600 for `node`, 1500 for the others, 0 for none).

## What is skipped

- **ffmpeg and ffprobe** are not both on the `PATH`: tests that are only about what a decoder says are skipped, with
  the reason. Others leave out that check and still pass, so install ffmpeg before you trust a result.
- **A browser** is not installed: its file is one skipped test. Chrome and Edge are the installed ones.
  `npx playwright-core install firefox webkit` gets the other two. The bundler tests that run an app need Chrome and
  fail without it.
- **A feature** is missing in the browser or on the machine, such as WebGPU, `VideoFrame` or a hardware H.264 encoder:
  the tests of it are skipped, with the reason. `HME_TEST_NO_GPU=1` turns the graphics card off, except in WebKit.
- **Node before 26:** the command line cases are skipped, as their results depend on Node's WASI.

## Recorded results

Some tests compare with results that were recorded once and are known to be good:

| File | What is recorded | From |
|---|---|---|
| `native/encoder_hashes.tower` | Hashes of H.264 streams | the earlier implementation |
| `native/muxer_hashes.tower` | Hashes of MP4 headers and return values | the earlier implementation |
| `node/hostile_test.tower` | One hash for each of `simd.wasm` and `scalar.wasm` | the earlier implementation |
| `node/cli_test.tower` | Exit status, output and file hashes of the command | the earlier implementation, with Node 26 |
| `node/reentrant_sync_test.tower` | Logs of calls, with a hash of every piece | the earlier implementation |
| `native/numbers.tower` | Hashes of what `strtoul`, `strtod` and `printf` give | the C library of wasi-libc |

The earlier implementation is this library at commit `d465c44`. A match shows that the output is still the same. That the output is right is what the tests with
ffmpeg and the browsers show.

A difference means that the output changed. If that is not intended, fix the code and leave the hash alone. After an
intended change, print the new values and say in the commit why they changed:

- `encoder_hashes.tower` and `muxer_hashes.tower`: set `PrintTable` to true.
- `hostile_test.tower`: run it with `HME_HOSTILE_RECORD=1`.
- The other two in `node/`: the failed assertion shows the new value.
