# h264-mp4-encoder

A very fast H.264 MP4 encoder for the browser and Node, written in [Tower](https://github.com/TrevorSundberg/tower).

Record a `<canvas>` frame by frame at your chosen frame rate. Add sound and save the result as an MP4.

[**Try the demo**](https://trevorsundberg.github.io/h264-mp4-encoder/) · [Guide](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/docs/guide.md) · [How it works](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/docs/architecture.md)

```
npm install h264-mp4-encoder
```

- **Fast.** SIMD WebAssembly with up to 8 workers by default. In our [Chrome benchmark](#performance) it reached over 300 frames per second at 1080p and ran 15 to 29 times as fast as version 1.
- **Easy.** No dependencies, nothing to host, no special HTTP headers. Works with npm, unpkg, a plain `<script>`, Vite, webpack, Rollup, esbuild and Node.
- **Complete.** Video, AAC and Opus sound, streaming output, and an experimental encoder that runs on the graphics card.
- **MIT licensed.**

## Record a canvas

```js
import { createH264MP4WorkerEncoder } from "h264-mp4-encoder";

const encoder = await createH264MP4WorkerEncoder({ width: 1280, height: 720, frameRate: 60 });

for (let i = 0; i < 300; ++i) {
  drawMyAnimation(canvas, i / 60);
  await encoder.addFrame(canvas); // 2D, WebGL and WebGPU canvases all work.
}

const file = await encoder.finalize(); // A Uint8Array with the MP4.
encoder.delete();
```

Play it:

```js
video.src = URL.createObjectURL(new Blob([file], { type: "video/mp4" }));
```

## Add sound

```js
await encoder.addAudio(await audioContext.decodeAudioData(mp3)); // Before finalize().
```

## Encode raw pixels in Node

```js
import { writeFile } from "node:fs/promises";
import { createH264MP4WorkerEncoder } from "h264-mp4-encoder";

const width = 640, height = 360;
const encoder = await createH264MP4WorkerEncoder({ width, height, frameRate: 30 });

for (let i = 0; i < 90; ++i) {
  const data = new Uint8Array(width * height * 4).fill(i * 2); // RGBA, from black to gray.
  await encoder.addFrame({ data, format: "rgba" });
}

await writeFile("video.mp4", await encoder.finalize());
encoder.delete();
```

## Let it pick the fastest encoder

```js
const encoder = await createH264MP4WorkerEncoder({ width, height, backend: "auto" });
```

This uses the browser's own encoder, often in hardware, where it measures clearly faster on the device, and ours everywhere else. Without it, you always get ours, which gives the same file for the same pixels in every browser.

## Without a bundler

```html
<script src="https://unpkg.com/h264-mp4-encoder@2"></script>
<script>
  HME.createH264MP4WorkerEncoder({ width: 640, height: 480 }).then(encoder => { /* ... */ });
</script>
```

The [guide](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/docs/guide.md) covers common settings, streaming for long videos, the synchronous encoder and upgrading from version 1. See the [type definitions](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/types/index.d.ts) for all options, including `temporalDenoise` and `desiredNaluBytes`.

## Performance

We compared version 1 with an earlier Tower build in headless Chrome 159. After encoder startup, we timed drawing and encoding a 1920x1080 canvas through finalization. Times are in milliseconds per frame. Lower is better.

| `speed` | Version 1 | Tower, current thread | Tower, workers | |
|---|---|---|---|---|
| 0 (best quality) | 120 | 20 | **4.1** | 29x as fast |
| 5 | 71 | 14 | **3.1** | 23x as fast |
| 10 (fastest) | 45 | 13 | **3.0** | 15x as fast |

With workers, the synchronous part of `addFrame` took a median of about 0.1 ms per frame in these runs.

Measured on an AMD Ryzen AI Max+ 395 with 8 workers. The table shows the medians of 3 runs, with 6 frames for version 1, 40 on the current thread and 160 with workers. After a build, run `npm run bench:browser` or open `build/bench/browser.html` to [measure your machine](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/bench/README.md).

## Written in Tower

[Tower](https://github.com/TrevorSundberg/tower) compiles to native code, WebAssembly and shaders. The video and audio encoders, MP4 writer, worker threads, WebGPU shaders, tests, demo and benchmark are written in Tower. Tower generates the public JavaScript API, worker, test and benchmark scripts. The only standalone JavaScript source in this repository [starts the build](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/docs/development.md#host-files).

One source runs everywhere. This is how a pixel becomes brightness, from [`src/color/yuv.tower`](src/color/yuv.tower):

```rust
// Luma of one pixel, 16 to 235.
fn luma_of(rgb: vec(i32, 3), row: vec(i32, 3)): i32 {
    return (rgb.x * row.x + rgb.y * row.y + rgb.z * row.z + LumaBias) >> 15;
}
```

The same function is compiled into the WebAssembly, the WebGL shader and the WebGPU shader, so they all give exactly the same colors.

Good places to start reading:

| | |
|---|---|
| [`src/h264/`](src/h264/README.md) | The H.264 encoder. One source gives a SIMD and a plain build |
| [`src/audio/`](src/audio) | The AAC and Opus encoders |
| [`src/mp4/`](src/mp4) | The MP4 writer |
| [`src/webgpu/`](src/webgpu) | An H.264 encoder in compute shaders |
| [`src/api/`](src/api) | The JavaScript API and its workers |

The npm package contains the Tower sources too.

## Build it

Install Node and choose a [native build or a container](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/docs/development.md#build). The first build downloads and verifies the pinned Tower release and WASI SDK.

```
npm install
npm run build
npm test
```

The [development guide](https://github.com/TrevorSundberg/h264-mp4-encoder/blob/master/docs/development.md) covers supported systems, tests, benchmarks and releases.

## License

[MIT](LICENSE.md). [Third-party notices](THIRD_PARTY_LICENSES.md).
