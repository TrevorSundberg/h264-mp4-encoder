# How the library is built up

This page is for a developer who opens the repository for the first time. It explains how the WebAssembly modules, the
JavaScript realm, the workers and the graphics card work together. The [guide](guide.md) describes the API.

The encoder is written in Tower and compiled to WebAssembly. Its public JavaScript factories use the loaders in Tower's SDK.

## Words used in the code

| Word | Meaning |
|---|---|
| core | The module `simd.wasm` or `scalar.wasm`: the encoder itself |
| glue | The module `glue.wasm`: everything that runs on the page and talks to JavaScript |
| realm | A JavaScript global environment: a page, an iframe, a worker, or a Node process |
| realm instance | The glue instance shared by the encoders of one loaded copy of the package in a realm |
| core instance | An instance of the core. Each synchronous encoder has one, and so does each encoding worker |
| bridge | Tower's JavaScript bridge: the functions through which Tower code uses JavaScript values |
| entry | A file that users import, such as `dist/index.mjs` |

## The WebAssembly modules

The build program in `scripts/build/` compiles the modules listed in `scripts/build/package_contents.tower`.

- **Core**, `dist/simd.wasm` and `dist/scalar.wasm`. Both come from the same source: H.264, AAC and Opus encoders,
  color conversion, the MP4 muxer and the program of the encoding workers. `simd.wasm` uses 128-bit SIMD.
  `scalar.wasm` is for engines without it; the `wasm` option selects it. The core imports nothing, so it runs in any
  WebAssembly host through its `hme_*` exports (`src/module`).
- **Glue**, `build/glue.wasm`, from `src/api/glue.tower`. It holds the public API, the checks of the options, the
  container, the capture of canvases and the converter worker, and a second copy of the MP4 muxer (see "The number of
  memories"). It is compiled without SIMD, so it starts in every engine and can load the core that fits. That is why it
  is a separate module: something must run before the core is chosen, downloaded and compiled.
- **WebGPU driver**, `build/webgpu.wasm`, from `src/webgpu/module.tower`. Only `dist/h264-mp4-encoder.webgpu.min.js`
  carries it, so that only those who use this backend load it.
- **Decoder**, `build/decoder.wasm`. The tiny entry in `src/lib/compression/inflate_module.tower` imports Tower's
  `library.wasm_unpack`. Its exported functions accept the packed text, decode it through `library.embedded_text`
  and return the uncompressed bytes in the decoder's WebAssembly memory.

The command line, the demo, the benchmarks and some tests are modules of their own. They are not part of the library.

## From the import to the first encoder

`scripts/build/package_files.tower` uses Tower's `library.javascript_package` to generate the internal factories
in `build/templates/packed.js`. The public factories in `build/templates/entry.js` capture caller-owned inputs
before startup yields. Tower links both with `library/js/packed.mjs` and `library/js/bridge.mjs` from the SDK
to produce ES module, CommonJS and classic script entries.

`library.packed_module` compresses the glue and core with DEFLATE, encodes them as base91 text and checks
the result with the runtime decoder. The main entries embed both modules. The slim entry embeds the glue and
uses `new URL("./simd.wasm", import.meta.url)` so bundlers can discover the separate core.

Importing the library leaves WebAssembly compilation until the first factory call.

1. Both factories start compiling supplied Wasm bytes or reading a successful `Response` before the first
   `await`. The worker factory first reads the video settings, backend, worker count and queue limit in the
   original API's order. The engine reads `gpu`, `worker` and `groupOfPictures` later from the caller's object.
2. Tower's `packedLibrary` compiles the decoder, which is embedded as plain base64, and unpacks the glue with it.
3. While the glue compiles, it unpacks the embedded core and starts compiling that too. The slim entry and calls
   that supply `wasm` skip this step.
4. It starts the glue in the decoder's memory. The decoder instance is no longer needed, so the page keeps one
   memory.
5. It calls `hme_realm_start` in `src/api/realm.tower` with the version, the text or URL of the core, any
   compilation already in progress and the functions to unpack and instantiate more modules.
6. The factory invokes `hme_create_encoder` or `hme_create_worker_encoder`.

Calls through the same loaded copy of the package share the startup promise. A second copy in the same
realm starts independently. If startup fails, the next call tries again.

The realm instance keeps the state of its encoders (`src/api/encoders.tower`). The functions of an
encoder object carry a number. A late callback with the number of a state that has been freed finds nothing.

The realm's handles are roots of the garbage collector. JavaScript cannot collect what they lead to. `onData` and
the `worker` option can usually reach the encoder object, so the realm keeps them only while needed.

- The state of a worker encoder is freed after `finalize()`, `delete()` or a failure.
- The synchronous encoder holds its properties object only while a method runs. Call `delete()` to release
  the encoder predictably. Otherwise cleanup depends on `FinalizationRegistry` and garbage collection.

Tower's `js_bound_method` and `define_forwarded` keep the settings alive through the JavaScript functions that use
them. Extracting a method or an accessor keeps it working without tying the object's lifetime to the realm.

## How Tower talks to JavaScript

Tower's bridge connects `library/js.tower` to `library/js/bridge.mjs`. A `JsValue` in Tower holds a small number
that identifies a JavaScript value. For example, `compile_bytes` in `src/api/loader.tower` calls
`WebAssembly.compile(bytes)` and returns a promise.

```tower
fn compile_bytes(bytes: JsValue): JsValue {
    var compiled = js_global("WebAssembly").call1("compile", bytes);
    if compiled.failed() { compiled = js_rejected(js_exception()); }
    return compiled.then(null, compile_failed, 0);
}
```

These rules explain most of the code.

- When JavaScript calls Tower, every value that the call uses is released when the call returns. `keep()` holds a value
  for longer, and `release()` lets go of it. "Kept" in a comment means this.
- A JavaScript exception does not unwind Tower code. The operation returns a failed value and the exception stays
  *pending*. `js_exception()` takes it. An export that returns a failed value throws the exception to its caller.
- The encoder chains callbacks with `then` and keeps their state in structs. The pinned compiler also supports
  `async fn` and `await` through `library.js_await`. The encoder uses the base bridge. The demo and benchmark
  scripts include the `await.mjs` extension and the tests use `fibers.mjs`.
- Numbers for a `JsValue` are valid in one instance only. Instances exchange JavaScript values, never these numbers.

The core has no bridge on the page. The realm instance calls its exports (`src/api/native.tower`) and copies frames
into its memory and packets out of it. Encoded media stays in JavaScript `Uint8Array`s until the file is complete.

For synchronous encoding, `src/api/frames.tower` installs five core exports in the function table of the
realm instance. Tower then calls them directly on each frame. If the table cannot grow or the exports cannot
be installed, calls go through JavaScript.

## The worker encoder

`createH264MP4WorkerEncoder` divides the video into groups of pictures. A group starts with a key frame and refers to
nothing outside itself, so each worker can encode whole groups alone. The packets come back in any order, and the realm
instance adds them to the file in the right one (`src/api/worker_encoder_engine.tower`).

Built-in workers take their slots in the order they become ready. They keep those slots for every group of pictures,
so a change in bitrate preserves the rate-control history for each slot. This gives the earliest workers the extra
groups in a partial round. Workers supplied by URL or factory keep their creation order.

Each worker has its own memory. Frames travel in messages, as transferred objects or buffers. No `SharedArrayBuffer` is
used, so a page needs no special HTTP headers. The messages are described in `src/api/protocol.tower`.

A worker runs one core instance and nothing else. The worker's program (`src/api/worker.tower`) is part of the core
module and encodes in the same instance and the same memory. This program needs the bridge, but the core may import
nothing. `scripts/build/wasm_build.tower` calls Tower's `wasm_connect_bridge` in `library.wasm_package` after
linking the core.

1. Each bridge import of the worker program becomes a call through a slot at the end of the core's function table.
2. A tiny connector module, which imports the bridge, is stored inside the core in the custom section `hme.bridge`.
3. Tower's `library/js/worker.mjs` starts the core, then fills the slots from the connector.

`prepare_worker` in `scripts/build/package_files.tower` uses `js_worker_adapter` to configure the SDK worker with
the section names `hme.bridge` and `hme.memory` and the converter timeout. The `hme.memory` section records how
many pages of memory the glue initially needs. Tower's packaging library links `build/templates/worker.js` with the
SDK worker and writes `build/worker.js`. The build passes it to Tower with `--embed-text worker=build/worker.js`.
The glue imports this script as `embedded.worker`. The same worker is available separately as `dist/worker.js`.

In Chromium, encoders from the same loaded copy can share one more worker. It converts canvas frames to YUV on
the graphics card and runs the glue module (`src/browser/gpu.tower`, `src/browser/converters.tower`).

## The number of memories

WebKit gives a process only about nine fast WebAssembly memories, those with guard pages. Code that uses any later
memory must check every access and runs about three times slower. A memory counts until it has been garbage collected.
This is the reason for several decisions:

- Encoders from the same loaded copy share the realm instance, which starts in the decoder's memory.
- A worker has one instance and one memory for video, sound and measurements.
- A worker encoder makes no core instance on the page. Its container uses the copy of the MP4 muxer in the glue, so it
  runs in the realm instance. The container of a synchronous encoder uses the muxer of that encoder's core instance.
- When a synchronous encoder releases a clean core with allocated frame storage, the realm keeps weak references
  to the module and the exports (`src/api/spare_core.tower`). The next synchronous encoder can reuse that storage
  only for the same module. Nothing holds the idle memory open while workers are running.

A WebAssembly memory never shrinks. The realm instance therefore stores only small structs, with one exception: the
muxer's tables for the file of a worker encoder. They need up to about 17 bytes for each frame, so 0.5 MB for 30,000
frames, and later encoders use that memory again. A fragmented file (`onData`) needs almost nothing. Whatever else
grows with the video is in a core instance or in JavaScript, and goes away with its encoder.

## The WebGPU backend

`backend: "webgpu"` is a separate H.264 encoder in compute shaders. Tower compiles `src/webgpu/shaders.tower`
with `--emit wgsl-module --entries-per-module 2`. Each group of up to two entry points shares one WGSL source
in `src/generated/webgpu_shaders.tower`. The driver creates a shader module for the group, builds the pipelines
it needs for the video, uploads or copies frames into a texture and reads back the compressed bits.

`h264-mp4-encoder.webgpu.min.js` registers the packed driver under a global symbol that includes the package
version. The realm finds it there, unpacks it and starts it with its own bridge (`src/webgpu/registry.tower`).
This backend uses the same audio encoders and MP4 container as the others.

### Sharing and losing a device

`src/webgpu/device.tower` shares one device per loaded copy of the package. It caches up to eight pipeline
compilations by width, height and color matrix. Encoders requesting the same configuration can wait for the
same promise. A failed compilation leaves the cache so a later call can retry. A late rejection only removes
the matching promise.

On device loss the driver clears the current device before notifying listeners. A new encoder can then request
a fresh device while the old encoders handle the failure. Startup checks for loss before using the pipelines
and again when verification finishes. The old device record and its cache stay alive until notifications,
encoders, pending frames and error callbacks finish. The driver then releases the old record and its cached
programs. Restart the affected video from the beginning.

`test/node/webgpu_loss_test.tower` uses a simulated device to control the order of loss, compilation and
readback. The browser test in `test/browser/page/webgpu_page.tower` destroys a real WebGPU device and checks
that another encoder can start.

### Canvas conversion and WebGL state

The ordinary encoder can also use WebGL2 or WebGPU to convert canvas pixels (`src/browser/`).
`test/browser/page/gpu_context_shader.tower` defines the page's two vertex and two fragment shaders in Tower.
The build emits them as GLSL in `src/generated/gpu_context_shader.tower`. The context test uses a vertex
attribute, a vertex output and point size to check that capture preserves the page's WebGL state. The transform
feedback test reads the generated output name from the binding information before linking the program.

## Why some JavaScript remains

The npm build starts in `scripts/build.mjs` so it can fetch and run the pinned Tower compiler on a clean machine.
The package exposes its JavaScript factories before WebAssembly loads. The build generates these entry points,
the WebGPU registration and the legacy CommonJS alias from Tower code. `demo/index.html` supplies the GitHub
Pages layout. See the [list of generated files](development.md#generated-files).
