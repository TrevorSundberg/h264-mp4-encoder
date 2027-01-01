# Guide

Everything beyond the [README](../README.md). All options and methods are also documented in [the type definitions](../types/index.d.ts).

- [Choosing settings](#choosing-settings)
- [Frames](#frames)
- [Encode on the current thread](#encode-on-the-current-thread)
- [Loading it](#loading-it)
- [The browser's own encoder](#the-browsers-own-encoder)
- [Encoding on the graphics card](#encoding-on-the-graphics-card)
- [Long videos](#long-videos)
- [Variable frame rate](#variable-frame-rate)
- [Audio](#audio)
- [Content Security Policy](#content-security-policy)
- [Older browsers](#older-browsers)
- [Upgrading from version 1](#upgrading-from-version-1)

## Choosing settings

| Setting | Default | |
|---|---|---|
| `speed` | 0 | 0 is the best quality per bit, 10 is the fastest. 2 to 4 are a good compromise: usually 1.5 to 2 times as fast as 0, for files 2 to 15% larger at the same quality. Of these, 3 makes the smallest files, and 4 is the fastest on camera footage. From 8 on, block edges can become visible. |
| `quantizationParameter` | 33 | 10 to 51. Lower means better quality and larger files. |
| `kbps` | 0 | A target bitrate, used instead of `quantizationParameter` unless 0. Several workers can end up to about 15% below it on videos of a few seconds. |
| `frameRate` | 30 | May be fractional, and may change until `finalize()`. |
| `groupOfPictures` | 20 | Frames between key frames. Higher is smaller, lower seeks faster. The worker encoder defaults to fewer above 1080p, down to 5 at 4K. |
| `colorSpace` | `"bt709"` | Or `"bt601"`. This selects the RGB conversion matrix and the color label in the MP4. For YUV input, choose the matrix your data already uses. |
| `workers` | cores - 1, at most 8 | Worker encoder only. |
| `backend` | `"wasm"` | Worker encoder only. Or [`"webcodecs"`, `"auto"`](#the-browsers-own-encoder) or [`"webgpu"`](#encoding-on-the-graphics-card). |
| `gpu` | `true` | Worker encoder only. Converts canvases to YUV on the graphics card where that is faster: in Chromium with WebGL2 or WebGPU in a worker, in Firefox inside the context of a WebGL2 canvas, whose state is put back. The file stays the same, and `false` turns it off. |

The width and height can be any size up to 8176. H.264 only has even sizes, so if one is odd, the last column or row of pixels is repeated, and the video is one pixel larger.


## Frames

`addFrame` takes a canvas, `OffscreenCanvas`, `ImageBitmap`, `VideoFrame`, `ImageData`, or raw pixels as `{ data, format: "rgba" | "bgra" | "rgb" | "bgr" | "i420" | "nv12" }`. Await it: that is what limits how many frames wait in memory.

Draw and add a WebGL or WebGPU canvas in the same task, or its content may already be cleared.

When constructing a `VideoFrame` from a padded buffer, use each plane's `layout` offset and stride for a crop. WebKit 27.2 on Linux can discard the origin of a `visibleRect` crop during construction, before the encoder receives the frame.

Transparent parts of a canvas, `ImageBitmap` or `VideoFrame` are normally blended with black. Raw pixels and `ImageData` ignore alpha. So do `VideoFrame` objects made from RGBA bytes in Firefox and `ImageBitmap` objects without premultiplied alpha in WebKit.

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

With npm, choose one of these imports.

```js
import * as HME from "h264-mp4-encoder"; // ES modules and TypeScript
```

```js
const HME = require("h264-mp4-encoder"); // CommonJS
```

```js
const HME = await import("h264-mp4-encoder"); // Load on demand
```

The standard entry embeds the WebAssembly and worker in the JavaScript. To load the encoder as a separate WebAssembly file, import `h264-mp4-encoder/slim`. Vite and webpack pick up the `.wasm` by themselves. With esbuild and Rollup, copy `node_modules/h264-mp4-encoder/dist/simd.wasm` next to your bundle. You can also pass your own copy to either factory as `{ wasm: url }`.

The `wasm` and `worker` options load executable code. Use files you trust. Keep these options separate from user-supplied recording settings and media.

**When upgrading**, deploy the JavaScript, Wasm, worker and optional WebGPU script from the same build. Give separately hosted files versioned URLs and update them together. On a CDN, pin all files to the same exact version.

## The browser's own encoder

`backend: "webcodecs"` uses the browser's own H.264 encoder (WebCodecs), in hardware where that works. `"auto"` uses it only where it measures faster, and carries on with ours if it fails. The default, `"wasm"`, gives the same file for the same pixels in every browser; the others do not.

```js
const encoder = await createH264MP4WorkerEncoder({ width, height, backend: "auto" });
console.log(encoder.backend); // What it chose: "wasm" or "webcodecs".
```

## Encoding on the graphics card

**Experimental.** `backend: "webgpu"` is an H.264 encoder in compute shaders. Its output may change in minor versions. We tested the Tower build in Chrome and Edge on Windows with an AMD Radeon 8060S. Only applications that select this backend need to load the separate WebGPU script (about 40 KiB, 33 KiB gzipped).

```js
import { createH264MP4WorkerEncoder } from "h264-mp4-encoder";
import "h264-mp4-encoder/webgpu"; // Or load dist/h264-mp4-encoder.webgpu.min.js with a second <script>.

const encoder = await createH264MP4WorkerEncoder({ width, height, backend: "webgpu" });
```

Whether it is faster depends on the graphics card, which the browser also uses to draw the canvas and to read it back. The table shows historical results for version 2.0.0, before the Tower port, in milliseconds per frame from a 2D canvas to the finished file. We used Chrome on an AMD Ryzen 9 5900HX laptop. Each run encoded several short videos in a row, with 150 frames at 1080p or 60 at 4K. For a current comparison, measure both backends with the same frames on the target machine.

| Graphics card | Size | `"wasm"`, `speed` 2 | `"webgpu"` |
|---|---|---|---|
| NVIDIA RTX 3070 | 1920x1080 | 5.4 | **2.4** |
| | 3840x2160 | 18 | **6.2** |
| Integrated AMD Radeon | 1920x1080 | **7.4** | 9.4 |
| | 3840x2160 | **26** | 35 |

- On a laptop with two graphics cards, the browser decides which one it uses. Chrome on Windows took the integrated one here.
- In our tests, files were between 17% smaller and 4% larger than with `speed` 2 at the same quality. They can differ between graphics cards.
- The first encoder on a page can take a few seconds to start. Encoders from the same loaded copy of the package share the device and reuse compiled shaders for up to eight recent combinations of width, height and color space.
- `groupOfPictures` defaults to 20 at every size. `maxQueuedFrames` is capped at 3. `quantizationParameter` and `kbps` work as usual. This backend ignores `speed`, `temporalDenoise`, `desiredNaluBytes`, `workers` and `gpu`.
- Encoder creation rejects if WebGPU is unavailable or the frame is too large for the graphics card. If the device is lost, for example during a driver restart, all WebGPU encoders sharing it fail. Creation can reject during startup. During encoding, `addFrame` and `finalize` reject. Create a new encoder to request a fresh device and restart the video from the beginning. You can also choose `backend: "wasm"`.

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

## Long videos

Pass `onData` to receive the file in pieces while it is encoded, instead of holding it all in memory:

```js
const encoder = await createH264MP4WorkerEncoder({ width, height, onData: piece => stream.write(piece) });
```

The pieces form a fragmented MP4, which also suits Media Source Extensions. The encoder does not await promises returned by `onData`. Handle backpressure and write errors in your application. With `onData`, `finalize()` delivers the remaining pieces and returns an empty `Uint8Array`.

## Variable frame rate

```js
await encoder.addFrame(canvas, { duration: 0.5 }); // Seconds.
```

## Audio

`addAudio` takes raw audio of any kind and encodes it as AAC or Opus:

```js
await encoder.addAudio(await audioContext.decodeAudioData(mp3));                         // An AudioBuffer
await encoder.addAudio(audioData);                                                       // A WebCodecs AudioData
await encoder.addAudio({ data: wavFile, format: "wav" });                                // A WAV file
await encoder.addAudio({ data: [left, right], sampleRate: 44100 });                      // An array for each channel
await encoder.addAudio({ data: bytes, format: "s16", sampleRate: 48000, numberOfChannels: 2 }); // Raw samples
```

The first sample plays with the first frame, and every call continues where the last one ended. Raw samples can be `u8`, `s8`, `s16`, `s24`, `s32`, `f32`, `f64`, `alaw` or `ulaw`, big-endian with `be` (`s16be`), and channel by channel with `-planar` (`f32-planar`), at 1 to 1000 kHz with 1 to 8 channels.

The default is AAC at up to 64 kbps per channel, capped at 1.5 times the sample rate in bits per second. At 16 kHz that gives 24 kbps per channel. To choose the codec and bitrate, call `addAudioTrack` first. The encoder converts all audio to the track's sample rate and channel count.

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

## Content Security Policy

A strict policy needs `script-src 'wasm-unsafe-eval'` for WebAssembly, and `worker-src blob:` for the workers. If you cannot allow `blob:`, host `h264-mp4-encoder/worker` yourself and pass `{ worker: "/path/to/worker.js" }`.

## Older browsers

The default needs Chrome 91, Firefox 113 or Safari 16.4. For older browsers, pass the URL of `h264-mp4-encoder/scalar.wasm` as `wasm`. It produces the same video, more slowly.

## Upgrading from version 1

The version 1 entry points and the old unpkg URL still work. If you [host files separately](#loading-it), update all assets together. The following behavior has changed.

- **Colors are correct.** Version 1 converted with BT.601 but did not say so in the file, so players showed HD video with shifted colors. Version 2 uses BT.709 and labels it. If you call `addFrameYuv` with BT.601 data, set `colorSpace = "bt601"`.
- **File sizes can differ a little.** That is due to the colors, too: strongly colored graphics can take up to about 17% more than before, and other videos slightly less.
- **`finalize()` returns the file.** Reading it from `FS` still works.
- **`FS` is a small in-memory store**. It has `readFile`, `writeFile`, `unlink`, `rename`, `mkdir`, `readdir` and `stat`.
- **`frameRate` is no longer rounded down** to a whole number, so 29.97 means 29.97.
- **A failure to load rejects the promise.** It used to wait forever.
- **The webpack `node: { fs: "empty" }` workaround** is no longer needed. Remove it.
- **Node 20.16, 22.3 or newer** is required to run it in Node. Bundling it for browsers has no such limit.
- **`finalize()` without a single frame throws**, instead of writing an empty video.
