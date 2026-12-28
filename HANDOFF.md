# Hand-off notes for `release-2.1`

Written on 2026-12-28. This file is only for whoever continues the work. Delete it before merging. It is not part of the npm package.

## Where things are

- **Released:** 2.0.0 (npm, unpkg, demo page), which is `master` at `40b44cf`.
- **This branch:** everything for 2.1.0, finished and tested on Windows. It is not merged, not released, and `package.json` still says 2.0.0.
- **Not run yet: CI for this branch.** It starts for pull requests and for pushes to `master`, not for other branches. So the new code has not been tested on macOS, nor in Node and browsers on Linux, and the new `sanitizers` job has never run on GitHub.

## What is new

| | Where |
|---|---|
| `addAudio()` takes raw audio of any kind and encodes it as AAC or Opus, with encoders written for this project | `native/hme_audio.c`, `hme_aac.c`, `hme_opus.c`, `hme_mdct.c`, `src/audio.ts` |
| Odd widths and heights. The last column or row is repeated, so the video is one pixel larger | `native/hme_color.c`, `src/webgl.ts`, `src/converters.ts`, `src/webgpu/` |
| Pixel formats `"rgb"` and `"bgr"`, 3 bytes per pixel | `native/hme_color.c`, `src/native.ts`, `src/webgpu/encoder.ts` |
| Address, undefined behavior, memory and thread sanitizers for the C code | `scripts/sanitize.sh`, `native/test/`, `.github/workflows/ci.yml` |
| Tests that deliver worker messages in random order | `test/node/races.test.mjs` |
| The build shortens shaders, which keeps the bundles small | `scripts/build.mjs` |

Nothing was removed from the interface of 2.0.0.

## Set up another computer

```
git clone --branch release-2.1 https://github.com/TrevorSundberg/h264-mp4-encoder.git
cd h264-mp4-encoder
npm ci
npm run build
npm test
```

- The first build downloads wasi-sdk, which is 674 MB for Windows. After `Downloading ...` it prints nothing until that is done, so it can look stuck with a slow connection. If you already have wasi-sdk 35.0, set `WASI_SDK_PATH`.
- Install `ffmpeg`, or the tests that decode video are skipped.
- `npx playwright-core install firefox webkit`, then `npm run test:browser`. All browsers run headless. `node test/run.mjs browser chrome` runs only one.
- `npm run test:bundlers` installs its own packages.
- `CLANG=clang-19 npm run test:sanitizers` needs Linux, macOS or WSL, and clang 19 or newer.

## Test results

On Windows 11, with the sources of this branch:

| Suite | Passed | Failed | Skipped |
|---|---|---|---|
| Node | 283 | 0 | 0 |
| Bundlers | 25 | 0 | 0 |
| Chrome | 98 | 0 | 14 |
| Edge | 98 | 0 | 14 |
| Firefox | 73 | 0 | 39 |
| WebKit | 37 | 0 | 75 |
| WebGPU shaders | 14 | 0 | 0 |
| Sanitizers (WSL, clang 19) | 24 | 0 | 0 |

Skipped tests need features that the browser does not have there. A fresh clone of the branch built byte for byte the same `dist` and passed all Node tests.

Never tested, also in 2.0.0: real Safari, and Intel graphics.

## Next steps

1. Open a pull request to `master`. That starts CI on Linux, Windows and macOS, including the sanitizers.
2. Fix what it finds. The likeliest places are WebKit on Linux, which already needed special handling in 2.0.0, and the clang version of the `sanitizers` job.
3. Delete this file and merge.
4. On `master`: `npm version minor && git push --follow-tags`. The tag runs all tests, publishes to npm and updates the demo page. npm trusts `publish.yml` in this repository, so no login or token is needed on any computer. npm serves a new version after a few minutes, unpkg about 5 minutes later.

## Good to know before changing something

- **Speeds 0, 1, 2 and 10 are promised to give the same output as version 1.** 3 to 9 may change.
- **`backend: "webgpu"` is experimental and opt-in**, in a file of its own. `"auto"` never picks it.
- **Bundle size:** webpack warns above 244 KiB for the main and the WebGPU bundle together. They are just below, and a bundler test fails on any warning. The audio and muxer code is therefore compiled for size (`#pragma clang attribute push(__attribute__((minsize)) ...`).
- **Shaders:** `shortenShader` in `scripts/build.mjs` removes spaces and line breaks. Code that searches or replaces text in a shader must not depend on them.
- **A new pixel format** also needs new counts in `test/browser/webgpu.mjs` (lines 89 and 214, now 12 and 13).
- **Browser suites** have a limit of 20 minutes each. On a computer that was busy with other things, Chrome took more than 10.
- **Sound with `onData`:** a packet with a key frame waits for the sound that was added before it (`notes` in `src/worker-encoder.ts`). `races.test.mjs` covers this.
- **Firefox 162** prints "The execution of microtasks … was reordered" on any page that creates a `DecompressionStream`. It is not a bug of this library, and 2.0.0 has it too.
- **Licenses:** the values of the AAC tables were read from vo-aacenc (Apache 2.0), without taking code. The Opus constants are from RFC 6716 (BSD). `THIRD_PARTY_LICENSES.md` says so.

## Sound quality

ViSQOL in audio mode (1 to 5, higher is better) at about 128 kbps, on 16 excerpts of 8 seconds from the films "Sintel" and "Tears of Steel" that were not used for tuning:

| Encoder | MOS |
|---|---|
| AAC, ours | 4.52 |
| AAC, ffmpeg | 4.09 |
| AAC, Microsoft | 4.01 |
| Opus, ours | 4.55 |
| Opus, libopus at the same real size | 4.46 |

Our Opus encoder uses about 11% more than the requested bitrate on film sound. Both encoders were tuned on 15 other sounds, so compare any change on sounds that are not among those. The scripts for this were throwaway ones with fixed paths and are not in the repository.

## Tried and rejected

Sharing the motion search between GPU and CPU, one C source for both, a whole encoder in WebGL2, splitting the entropy coding, profile-guided optimization, and relaxed SIMD. All were measured, and none was worth it.

## Ideas

- CABAC, for files that are roughly 7 to 23% smaller.
- Keep Opus closer to the requested bitrate on film sound.
