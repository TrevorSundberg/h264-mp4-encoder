# h264-mp4-encoder

Encode H.264 MP4 files directly in the browser or in Node. Made for recording a `<canvas>` frame by frame, without dropping any, at any frame rate.

- **Pure WebAssembly.** Built with [wasi-sdk](https://github.com/WebAssembly/wasi-sdk) and clang, using SIMD. No Emscripten and no npm dependencies. The H.264 encoder is [minih264](https://github.com/lieff/minih264), compiled in.
- **Parallel.** An optional worker encoder spreads the work over all cores and keeps your page responsive. It needs no `SharedArrayBuffer` and no special HTTP headers.
- **With sound.** Raw audio of any kind becomes AAC or Opus, with encoders written for this library.
- **Works everywhere.** npm, unpkg, a plain `<script>`, Vite, webpack, Rollup, esbuild and Node, with nothing to configure.
- **MIT licensed.**

[See the demo](https://trevorsundberg.github.io/h264-mp4-encoder/)

```
npm install h264-mp4-encoder
```

## Record a canvas

```js
import { createH264MP4WorkerEncoder } from "h264-mp4-encoder";

const encoder = await createH264MP4WorkerEncoder({
  width: canvas.width,
  height: canvas.height,
  frameRate: 60,
});

for (let i = 0; i < 300; ++i) {
  drawMyAnimation(canvas, i / 60);
  await encoder.addFrame(canvas); // 2D, WebGL and WebGPU canvases all work.
}

const file = await encoder.finalize(); // A Uint8Array.
encoder.delete();

video.src = URL.createObjectURL(new Blob([file], { type: "video/mp4" }));
```

`addFrame` also takes an `OffscreenCanvas`, `ImageBitmap`, `VideoFrame`, `ImageData`, or raw pixels as `{ data, format: "rgba" | "bgra" | "rgb" | "bgr" | "i420" | "nv12" }`. Await it: that is what limits how many frames wait in memory.

Draw and add a WebGL or WebGPU canvas in the same task, or its content may already be cleared.

A video cannot be transparent. Transparent parts of a canvas, `ImageBitmap` or `VideoFrame` are blended with black. Raw pixels and `ImageData` ignore alpha.

## Performance

Milliseconds per 1920x1080 frame on a laptop with 8 cores (AMD Ryzen 9 5900HX). Lower is better.

Recording a 2D canvas in Chrome 159, from drawing it to the finished file:

| `speed` | Version 1 | Version 2, current thread | Workers, 60 frames | Workers, 300 frames |
|---|---|---|---|---|
| 0 | 339 | 42 | 16 | 8.8 |
| 5 | 203 | 29 | 11 | 5.5 |
| 10 | 129 | 28 | 10 | 5.5 |

The page itself is held up for about 0.4 ms per frame with workers. Longer recordings are faster because starting takes a moment, and because Chromium then converts frames on the graphics card.

Encoding RGBA pixels of camera footage in Node 22:

| `speed` | Version 1 | Version 2, current thread | Workers |
|---|---|---|---|
| 0 | 364 | 34 | 8.3 |
| 5 | 171 | 14 | 4.2 |
| 10 | 86 | 12 | 3.9 |

These are medians of 3 runs, in which the versions took turns while other programs used about a third of the processor. For the same YUV input, `speed` 0, 1, 2 and 10 give the same size and quality as in version 1. `node bench/browser.mjs` measures your own machine.

## Encode on the current thread

The version 1 interface. Simpler, but slower, and it blocks while encoding.

```js
import { createH264MP4Encoder } from "h264-mp4-encoder";

const encoder = await createH264MP4Encoder();
encoder.width = 100;
encoder.height = 100;
encoder.initialize();
encoder.addFrameRgba(new Uint8Array(encoder.width * encoder.height * 4).fill(128)); // Alpha is ignored.
encoder.addFrameCanvas(canvas);
const file = encoder.finalize();
encoder.delete();
```

## Loading it

```html
<script src="https://unpkg.com/h264-mp4-encoder@2"></script>
<script>
  HME.createH264MP4WorkerEncoder({ width: 640, height: 480 }).then(encoder => { /* ... */ });
</script>
```

```js
import * as HME from "h264-mp4-encoder";        // ES modules and TypeScript
const HME = require("h264-mp4-encoder");        // CommonJS
const HME = await import("h264-mp4-encoder");   // Only when needed
```

The WebAssembly is embedded in the JavaScript, so there is no second file to host. To load it as a separate file instead, which is smaller and compiles from cache, import `h264-mp4-encoder/slim`. Vite and webpack pick up the `.wasm` by themselves. With esbuild and Rollup, copy `node_modules/h264-mp4-encoder/dist/simd.wasm` next to your bundle. You can also pass your own copy to either function as `{ wasm: url }`.

## Choosing settings

| Setting | Default | |
|---|---|---|
| `speed` | 0 | 0 is the best quality per bit, 10 is the fastest. 2 to 4 are a good compromise: usually 1.5 to 2 times as fast as 0, for files 2 to 15% larger at the same quality. Of these, 3 makes the smallest files, and 4 is the fastest on camera footage. From 8 on, block edges can become visible. |
| `quantizationParameter` | 33 | 10 to 51. Lower means better quality and larger files. |
| `kbps` | 0 | A target bitrate, used instead of `quantizationParameter` unless 0. Several workers can end up to about 15% below it on videos of a few seconds. |
| `frameRate` | 30 | May be fractional, and may change until `finalize()`. |
| `groupOfPictures` | 20 | Frames between key frames. Higher is smaller, lower seeks faster. The worker encoder defaults to fewer above 1080p, down to 5 at 4K. |
| `colorSpace` | `"bt709"` | Or `"bt601"`. Only matters if you supply YUV yourself. |
| `workers` | cores - 1, at most 8 | Worker encoder only. |
| `backend` | `"wasm"` | Worker encoder only. Or [`"webcodecs"`, `"auto"`](#the-browsers-own-encoder) or [`"webgpu"`](#encoding-on-the-graphics-card). |
| `gpu` | `true` | Worker encoder only. Converts canvases to YUV on the graphics card where that is faster: in Chromium with WebGL2 or WebGPU in a worker, in Firefox inside the context of a WebGL2 canvas, whose state is put back. The file stays the same, and `false` turns it off. |

The width and height can be any size up to 8176. H.264 only has even sizes, so if one is odd, the last column or row of pixels is repeated, and the video is one pixel larger.

Everything else is documented in [the type definitions](src/types.ts).

### The browser's own encoder

`backend: "webcodecs"` uses the browser's own H.264 encoder (WebCodecs), in hardware where that works. `"auto"` uses it only where it measures faster, and carries on with ours if it fails. The default, `"wasm"`, gives the same file for the same pixels in every browser; the others do not.

```js
const encoder = await createH264MP4WorkerEncoder({ width, height, backend: "auto" });
console.log(encoder.backend); // What it chose: "wasm" or "webcodecs".
```

### Encoding on the graphics card

**Experimental.** `backend: "webgpu"` is an H.264 encoder in compute shaders. It was only tested in Chrome and Edge on Windows, with one NVIDIA and one AMD graphics card, and its output may still change in minor versions. It is a separate file of 78 KB (27 KB compressed), so that only those who use it load it:

```js
import { createH264MP4WorkerEncoder } from "h264-mp4-encoder";
import "h264-mp4-encoder/webgpu"; // Or a second <script>: https://unpkg.com/h264-mp4-encoder@2/dist/h264-mp4-encoder.webgpu.min.js

const encoder = await createH264MP4WorkerEncoder({ width, height, backend: "webgpu" });
```

Whether it is faster depends on the graphics card. Milliseconds per frame from a 2D canvas to the finished file, in Chrome on the laptop from above. These are several short videos in a row, of 150 frames at 1080p and 60 at 4K, so `"wasm"` takes longer than in the 300 frames above. It also depends on the graphics card, which the browser uses to draw the canvas and to read it back:

| Graphics card | Size | `"wasm"`, `speed` 2 | `"webgpu"` |
|---|---|---|---|
| NVIDIA RTX 3070 | 1920x1080 | 5.4 | **2.4** |
| | 3840x2160 | 18 | **6.2** |
| Integrated AMD Radeon | 1920x1080 | **7.4** | 9.4 |
| | 3840x2160 | **26** | 35 |

- On a laptop with two graphics cards, the browser decides which one it uses. Chrome on Windows took the integrated one here.
- In our tests, files were between 17% smaller and 4% larger than with `speed` 2 at the same quality. They can differ between graphics cards.
- The first encoder of a page takes 1 to 3 seconds to start. Later ones of the same size start at once.
- `speed`, `workers` and `gpu` have no effect. `quantizationParameter`, `kbps` and everything else in the table work as usual, but `groupOfPictures` is 20 at every size.
- Without WebGPU, or if the frame is too large for the graphics card, creating the encoder rejects. If the graphics card is lost halfway, for example because its driver restarts, `addFrame` and `finalize` reject, and you have to start that video again.

For many videos, you can use the graphics card and the processor at the same time:

```js
const queue = [...videos];
const work = async backend => {
  while (queue.length) {
    const { width, height, frames, save } = queue.shift();
    const encoder = await createH264MP4WorkerEncoder({ width, height, backend, speed: 2 });
    for await (const data of frames) await encoder.addFrame({ data, format: "i420" });
    save(await encoder.finalize());
    encoder.delete();
  }
};
await Promise.all([work("webgpu"), work("wasm")]);
```

This pays off for raw frames from memory with a fast graphics card: with the NVIDIA card, it was 1.4 times as fast as the better one alone, at 1080p and at 4K. With the integrated card, it was less than 1.1 times as fast. With canvases, all of which the browser draws and reads in one process, it was hardly faster or even slower, so use the better one alone.

### Long videos

Pass `onData` to receive the file in pieces while it is encoded, instead of holding it all in memory:

```js
const encoder = await createH264MP4WorkerEncoder({ width, height, onData: piece => stream.write(piece) });
```

The result is a fragmented MP4, which also suits Media Source Extensions.

### Variable frame rate

```js
await encoder.addFrame(canvas, { duration: 0.5 }); // Seconds.
```

### Audio

`addAudio` takes raw audio of any kind and encodes it as AAC or Opus:

```js
await encoder.addAudio(await audioContext.decodeAudioData(mp3));                         // An AudioBuffer
await encoder.addAudio(audioData);                                                       // A WebCodecs AudioData
await encoder.addAudio({ data: wavFile, format: "wav" });                                // A WAV file
await encoder.addAudio({ data: [left, right], sampleRate: 44100 });                      // An array for each channel
await encoder.addAudio({ data: bytes, format: "s16", sampleRate: 48000, numberOfChannels: 2 }); // Raw samples
```

The first sample plays with the first frame, and every call continues where the last one ended. Raw samples can be `u8`, `s8`, `s16`, `s24`, `s32`, `f32`, `f64`, `alaw` or `ulaw`, big-endian with `be` (`s16be`), and channel by channel with `-planar` (`f32-planar`), at 1 to 1000 kHz with 1 to 8 channels.

The default is AAC, which plays everywhere, at 64 kbps for each channel. To choose, call `addAudioTrack` first. All audio is converted to its rate and channels, even if they change on the way:

```js
encoder.addAudioTrack({ codec: "opus", sampleRate: 48000, numberOfChannels: 2, bitrate: 96000 });
```

- The worker encoder does this in a thread of its own. The other one does it before `addAudio` returns.
- AAC has 8 to 48 kHz here, and no layout for 4 and 7 channels, which become 5 and 8. Opus always has 48 kHz.
- With `onData`, call `addAudio`, or `addAudioTrack` with a `bitrate`, before the second group of pictures.

AAC or Opus that is already encoded, for example by the browser's `AudioEncoder`, goes in with `addAudioChunk`:

```js
let hasTrack = false;
const audioEncoder = new AudioEncoder({
  output(chunk, metadata) {
    if (!hasTrack) {
      hasTrack = true;
      encoder.addAudioTrack({ codec: "opus", sampleRate: 48000, numberOfChannels: 2, description: metadata.decoderConfig.description });
    }
    encoder.addAudioChunk(chunk);
  },
  error: console.error,
});
audioEncoder.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
// Call audioEncoder.encode(...), then `await audioEncoder.flush()` before `encoder.finalize()`.
```

### Content Security Policy

A strict policy needs `script-src 'wasm-unsafe-eval'` for WebAssembly, and `worker-src blob:` for the workers. If you cannot allow `blob:`, host `h264-mp4-encoder/worker` yourself and pass `{ worker: "/path/to/worker.js" }`.

### Older browsers

The default needs Chrome 91, Firefox 113 or Safari 16.4. For older browsers, pass the URL of `h264-mp4-encoder/scalar.wasm` as `wasm`. It produces the same video, more slowly.

## Upgrading from version 1

Existing code works unchanged, whichever way it imports the package, and the old unpkg URL still works. What is different:

- **Colors are correct.** Version 1 converted with BT.601 but did not say so in the file, so players showed HD video with shifted colors. Version 2 uses BT.709 and labels it. If you call `addFrameYuv` with BT.601 data, set `colorSpace = "bt601"`.
- **File sizes can differ a little.** That is due to the colors, too: strongly colored graphics can take up to about 17% more than before, and other videos slightly less.
- **`finalize()` returns the file.** Reading it from `FS` still works.
- **`FS` is a small in-memory store**, no longer Emscripten's. It has `readFile`, `writeFile`, `unlink`, `rename`, `mkdir`, `readdir` and `stat`.
- **`frameRate` is no longer rounded down** to a whole number, so 29.97 means 29.97.
- **A failure to load rejects the promise.** It used to wait forever.
- **The webpack `node: { fs: "empty" }` workaround** is no longer needed. Remove it.
- **Node 20.16, 22.3 or newer** is required to run it in Node. Bundling it for browsers has no such limit.
- **`finalize()` without a single frame throws**, instead of writing an empty video.

## Building

You need Node, and nothing else: the build downloads a pinned wasi-sdk and checks its hash. Set `WASI_SDK_PATH` to use your own.

```
npm install
npm run build
npm test
```

`npm run test:browser` runs in Chrome and Edge if they are installed, and in Firefox and WebKit after `npx playwright-core install firefox webkit`. Tests that decode video are skipped without `ffmpeg` on the `PATH`.

`npm run test:bundlers` builds and runs small apps with Vite, webpack, Rollup, esbuild and TypeScript.

`npm run test:sanitizers` runs the C code, both plain and SIMD, under clang's address, undefined behavior, memory and thread sanitizers. It needs clang 19 or newer (`CLANG=clang-19`) on Linux or macOS, or WSL on Windows.

| | |
|---|---|
| `src/` | The TypeScript API, workers and canvas capture |
| `src/webgpu/` | The H.264 encoder in WebGPU compute shaders |
| `native/` | The C code: AAC and Opus encoders, MP4 muxer, color conversion and the glue around minih264 |
| `native/third_party/minih264/` | The H.264 encoder, with our changes |
| `demo/` | The demo page. The build puts a ready-to-host copy in `build/demo` |
| `bench/` | Browser benchmarks. Open `bench/browser.html` after a build, or run `node bench/browser.mjs` |

`npm run build:native` also builds `build/cli.wasm`, a command-line encoder for any WASI runtime. Use it to profile without a browser:

```
wasmtime --dir . build/cli.wasm --width 1920 --height 1080 --speed 5 input.yuv output.mp4
```

## License

[MIT](LICENSE.md). The H.264 encoder is [minih264](https://github.com/lieff/minih264), which is in the public domain. [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) lists everything compiled in, all of it public domain, MIT or BSD, and has a note on H.264 and AAC patents.
