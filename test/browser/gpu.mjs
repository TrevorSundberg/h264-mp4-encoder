// Tests of the conversion on the GPU, for the suite that every browser runs: in a worker, as in
// Chromium (src/gpu.ts and src/converters.ts), and inside the canvas's own context, as in Firefox
// (src/page-canvas.ts).
import assert from "node:assert/strict";
import { decode, hasFfmpeg, save } from "../support/ffmpeg.mjs";

const SIZES = [[640, 362], [642, 360], [644, 360], [646, 358], [648, 358], [650, 356], [652, 354], [654, 354], [1366, 768], [1918, 1078], [130, 1774], [30, 7682], [8174, 30], [8176, 34],
  // Odd ones, where the last column or row counts twice.
  [641, 361], [640, 361], [647, 358]];
/** Every kind of canvas is converted at both of these. */
const PICTURES = [{ colorSpace: "bt709", width: 640, height: 360 }, { colorSpace: "bt601", width: 641, height: 361 }];
const allTrue = result => assert.deepEqual(result, Object.fromEntries(Object.keys(result).map(name => [name, true])));

export function gpuTests(pageTest) {
  /** Runs `body` in the page with everything of page/gpu.js, unless `whyNot` there gives a reason. */
  const test = (group, whyNot) => (title, body, check, argument) => pageTest(`${group}: ${title}`, async (page, t) => {
    const reason = await page.evaluate(async whyNot => Object.assign(window, await import("/page/gpu.js"))[whyNot](), whyNot);
    if (reason) return t.skip(reason);
    check(await page.evaluate(body, argument), t, page);
  });
  converterTests(test("converting worker", "whyNoConverter"));
  pageContextTests(test("the canvas's own context", "whyNoPageContext"));
  snapshotTests(test("snapshots", "whyNoSnapshots"));
}

function converterTests(gpuTest) {
  const first = ["frame", "frame", "frame"];
  const byWebGl = [...first, "webgl", "webgl", "webgl", "webgl", "webgl"];

  for (const kind of ["dom", "offscreen"]) {
    for (const type of ["2d", "webgl", "webgl2"]) {
      for (const picture of PICTURES) {
        gpuTest(`${kind} canvas with ${type} in ${picture.colorSpace} at ${picture.width}x${picture.height}, also redrawn right after addFrame`, async ([kind, type, settings]) => {
          const canvas = createCanvas(kind, settings.width, settings.height);
          const context = canvas.getContext(type);
          const wanted = await encodeSync((encoder, i) => { paintNoise(context, i); encoder.addFrameCanvas(canvas); }, settings);
          const waiting = await encodeOnGpu((encoder, i) => { paintNoise(context, i); return encoder.addFrame(canvas); }, settings);
          const pending = [];
          const hasty = await encodeOnGpu((encoder, i) => {
            paintNoise(context, i);
            const added = encoder.addFrame(canvas);
            paintNoise(context, i + 100);
            if (i < FIRST) return added;
            pending.push(added);
          }, settings);
          await Promise.all(pending);
          return [waiting, hasty].map(({ file, ways }) => ({ same: same(file, wanted), ways }));
        }, result => assert.deepEqual(result, [{ same: true, ways: byWebGl }, { same: true, ways: byWebGl }]), [kind, type, picture]);
      }
    }
  }

  gpuTest("WebGPU takes over once there were enough frames", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const context = canvas.getContext("2d");
    const wanted = await encodeSync((encoder, i) => { paintNoise(context, i); encoder.addFrameCanvas(canvas); }, { ...size, frames: 30 });
    const pending = [];
    const { file, ways } = await encodeOnGpu(async (encoder, i, upgraded) => {
      paintNoise(context, i);
      const added = encoder.addFrame(canvas);
      if (i < FIRST) return added;
      pending.push(added);
      if (i === 18) await upgraded;
    }, { frames: 30, patience: 3 });
    await Promise.all(pending);
    const change = ways.indexOf("webgpu");
    return { same: same(file, wanted), before: [...new Set(ways.slice(FIRST, change))], after: [...new Set(ways.slice(change))], isInTime: change > FIRST && change <= 19 };
  }, result => assert.deepEqual(result, { same: true, before: ["webgl"], after: ["webgpu"], isInTime: true }));

  gpuTest("sizes whose rows are not a multiple of 4, 8, 16 or 256 bytes", async sizes => {
    const result = {};
    for (const [width, height] of sizes) {
      const canvas = createCanvas("dom", width, height);
      const context = canvas.getContext(height % 2 ? "webgl" : "2d");
      const wanted = [];
      const pending = [];
      const { ways, pixels } = await encodeOnGpu(async (encoder, i, upgraded) => {
        paintNoise(context, i);
        if (i >= FIRST) wanted[i] = toYuv(onBlack(canvas), width, height);
        const added = encoder.addFrame(canvas);
        if (i < FIRST) return added;
        pending.push(added);
        if (i === 9) await upgraded;
      }, { width, height, frames: 12, patience: 0.01 });
      await Promise.all(pending);
      for (const converter of ["webgl", "webgpu"]) {
        const indices = [...ways.keys()].filter(i => ways[i] === converter);
        result[`${width}x${height}, ${converter}`] = indices.length > 1 && indices.every(i => same(pixels[i], wanted[i]));
      }
    }
    return result;
  }, allTrue, SIZES);

  gpuTest("semi-transparent canvases are blended with black, within 1 of the CPU", async () => {
    // Every alpha in a column of its own, and random colors.
    const [width, height] = [512, 512];
    const random = createRandom(1);
    const image = new ImageData(width, height);
    for (let at = 0; at < image.data.length; at += 4) {
      image.data.set([random() * 256, random() * 256, random() * 256, ((at / 4) % width) >> 1], at);
    }
    const sources = {
      "2d"(canvas) { canvas.getContext("2d").putImageData(image, 0, 0); },
      webgl(canvas, attributes) {
        const gl = canvas.getContext("webgl", { preserveDrawingBuffer: true, ...attributes });
        gl.enable(gl.SCISSOR_TEST);
        for (let y = 0; y < height; y += 8) {
          for (let x = 0; x < width; x += 2) {
            const [r, g, b, a] = image.data.subarray((y * width + x) * 4).subarray(0, 4);
            const scale = gl.getContextAttributes().premultipliedAlpha ? a / 255 : 1;
            gl.scissor(x, y, 2, 8);
            gl.clearColor((r / 255) * scale, (g / 255) * scale, (b / 255) * scale, a / 255);
            gl.clear(gl.COLOR_BUFFER_BIT);
          }
        }
      },
    };
    const result = {};
    for (const [title, type, attributes] of [["2d", "2d"], ["webgl", "webgl"], ["webgl without premultiplied alpha", "webgl", { premultipliedAlpha: false }]]) {
      const canvas = createCanvas("dom", width, height);
      sources[type](canvas, attributes);
      const wanted = toYuv(onBlack(canvas), width, height);
      const pending = [];
      const { ways, pixels } = await encodeOnGpu(async (encoder, i, upgraded) => {
        const added = encoder.addFrame(canvas);
        if (i < FIRST) return added;
        pending.push(added);
        if (i === 9) await upgraded;
      }, { width, height, frames: 12, patience: 0.01 });
      await Promise.all(pending);
      for (const converter of ["webgl", "webgpu"]) {
        const index = ways.lastIndexOf(converter);
        result[`${title}, ${converter}`] = index < 0 ? "not converted" : pixels[index].reduce((most, value, i) => Math.max(most, Math.abs(value - wanted[i])), 0);
      }
    }
    return result;
  }, (result, t) => {
    t.diagnostic(`largest difference of 255: ${JSON.stringify(result)}`);
    assert.ok(Object.values(result).length === 6 && Object.values(result).every(value => value <= 1), JSON.stringify(result));
  });

  gpuTest("a converter that breaks in the middle costs no frame", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const context = canvas.getContext("webgl2");
    const settings = { ...size, frames: 18 };
    const wanted = await encodeSync((encoder, i) => { paintNoise(context, i); encoder.addFrameCanvas(canvas); }, settings);
    const result = {};
    /**
     * `change` runs in the worker and breaks a converter at its fifth frame. It works on three at
     * the same time, so the first one is done by then, and the next three may be.
     */
    const attempt = async (title, converter, change) => {
      const pending = [];
      const { file, ways } = await encodeOnGpu(async (encoder, i, upgraded) => {
        paintNoise(context, i);
        const added = encoder.addFrame(canvas);
        paintNoise(context, i + 100);
        if (i < FIRST) return added;
        pending.push(added);
        // There were enough frames until here, so WebGPU is asked for.
        if (i === 8 && converter === "webgpu") await upgraded;
      }, { ...settings, change, patience: converter === "webgpu" ? 0.01 : 1e6 });
      await Promise.all(pending);
      result[title] = same(file, wanted);
      const converted = ways.filter(way => way === converter).length;
      result[`${title}: afterwards, the frames go to the workers as before`] = (converted >= 1 && converted <= 5 && ways.at(-1) === "frame") || ways.join();
    };
    await attempt("the context is lost", "webgl", onFrame => onFrame("webgl", 4, gl => gl.getExtension("WEBGL_lose_context").loseContext()));
    await attempt("a frame is refused", "webgl", onFrame => onFrame("webgl", 4, () => {
      WebGL2RenderingContext.prototype.drawArrays = () => { throw new TypeError("no"); };
    }));
    await attempt("waiting fails", "webgl", onFrame => onFrame("webgl", 4, () => {
      WebGL2RenderingContext.prototype.clientWaitSync = function () { return this.WAIT_FAILED; };
    }));
    await attempt("reading fails", "webgl", onFrame => onFrame("webgl", 4, () => {
      WebGL2RenderingContext.prototype.getBufferSubData = () => { throw new RangeError("no"); };
    }));
    await attempt("the device is destroyed", "webgpu", onFrame => {
      const { requestDevice } = GPUAdapter.prototype;
      let device;
      GPUAdapter.prototype.requestDevice = async function (...parameters) { return (device = await requestDevice.apply(this, parameters)); };
      onFrame("webgpu", 4, () => device.destroy());
    });
    await attempt("a command is refused", "webgpu", onFrame => onFrame("webgpu", 4, () => {
      // Too small for what is copied into it.
      const { copyBufferToBuffer } = GPUCommandEncoder.prototype;
      GPUCommandEncoder.prototype.copyBufferToBuffer = function (from, _, to) { return copyBufferToBuffer.call(this, from, 0, to, 4, from.size); };
    }));
    await attempt("copyExternalImageToTexture throws", "webgpu", onFrame => onFrame("webgpu", 4, () => {
      GPUQueue.prototype.copyExternalImageToTexture = () => { throw new DOMException("no", "OperationError"); };
    }));
    await attempt("mapAsync fails", "webgpu", onFrame => onFrame("webgpu", 4, () => {
      GPUBuffer.prototype.mapAsync = () => Promise.reject(new DOMException("no", "OperationError"));
    }));
    // The last one, as the page does not start another converting worker after this.
    await attempt("the worker fails as a whole", "webgl", onFrame => onFrame("webgl", 4, () => setTimeout(() => { throw new Error("no"); })));
    return result;
  }, allTrue);

  gpuTest("without WebGL2, an adapter or a device, everything works as before", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const context = canvas.getContext("2d");
    const wanted = await encodeSync((encoder, i) => { paintNoise(context, i); encoder.addFrameCanvas(canvas); }, { ...size, frames: 14 });
    const result = {};
    const attempt = async (title, way, change) => {
      const pending = [];
      const { file, ways } = await encodeOnGpu((encoder, i) => {
        paintNoise(context, i);
        const added = encoder.addFrame(canvas);
        if (i < FIRST) return added;
        pending.push(added);
      }, { frames: 14, patience: 0.01, change });
      await Promise.all(pending);
      result[title] = (same(file, wanted) && ways.slice(FIRST).every(name => name === way)) || ways.join();
    };
    await attempt("no WebGL2", "frame", () => { OffscreenCanvas.prototype.getContext = () => null; });
    await attempt("getContext throws", "frame", () => { OffscreenCanvas.prototype.getContext = () => { throw new Error("no"); }; });
    await attempt("the shader does not compile", "frame", () => {
      const { shaderSource } = WebGL2RenderingContext.prototype;
      WebGL2RenderingContext.prototype.shaderSource = function (shader) { shaderSource.call(this, shader, "no"); };
    });
    await attempt("no adapter", "webgl", () => { GPU.prototype.requestAdapter = async () => null; });
    await attempt("requestAdapter fails", "webgl", () => { GPU.prototype.requestAdapter = () => Promise.reject(new Error("no")); });
    await attempt("requestAdapter never answers", "webgl", () => { GPU.prototype.requestAdapter = () => new Promise(() => {}); });
    await attempt("requestDevice fails", "webgl", () => { GPUAdapter.prototype.requestDevice = () => Promise.reject(new Error("no")); });
    await attempt("no pipeline", "webgl", () => { GPUDevice.prototype.createComputePipelineAsync = () => Promise.reject(new Error("no")); });
    return result;
  }, allTrue);

  gpuTest("the browser's encoder gets every frame, also those on their way when finalize() is called", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const context = canvas.getContext("2d");
    const pending = [];
    try {
      const { file, ways, sent } = await encodeOnGpu((encoder, i) => {
        context.fillStyle = `rgb(${i * 20}, ${i * 20}, ${i * 20})`;
        context.fillRect(0, 0, size.width, size.height);
        pending.push(encoder.addFrame(canvas));
        if (i < FIRST) return pending[i];
      }, { backend: "webcodecs", frames: 12, groupOfPictures: 4 });
      await Promise.all(pending);
      return { file: toBase64(file), ways, sent };
    } catch (error) {
      if (/no usable WebCodecs encoder/.test(error.message)) return { skip: error.message };
      throw error;
    }
  }, ({ skip, file, ways, sent }, t) => {
    if (skip || !hasFfmpeg) return t.skip(skip ?? "ffmpeg and ffprobe are not on the PATH");
    assert.deepEqual(ways, [...first, ...Array(9).fill("webgl")]);
    // Chrome would open a second encoder for frames after the end, and others might never return them.
    assert.deepEqual(sent.slice(-13), [...Array(12).fill("frame"), "finish"]);
    const levels = decode(save(Buffer.from(file, "base64")), 640, 360).map(frame => Math.round(((frame[640 * 180 + 320] - 16) * 255) / 219 / 20));
    assert.deepEqual(levels, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  gpuTest("delete() with frames on their way", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const context = canvas.getContext("2d");
    const messages = [];
    const pending = [];
    await encodeOnGpu((encoder, i) => {
      paintNoise(context, i);
      if (i < 6) {
        const added = encoder.addFrame(canvas);
        if (i < FIRST) return added;
        pending.push(added.then(() => "added", error => error.message));
      } else if (i === 6) {
        pending.push(encoder.finalize().then(() => "finished", error => error.message));
        encoder.delete();
      }
    }).catch(error => messages.push(error.message));
    return [...messages, (await Promise.all(pending)).at(-1)];
  }, result => assert.deepEqual(result, ["The encoder was deleted", "The encoder was deleted"]));

  gpuTest("encoders share one worker, which goes away soon after them", async () => {
    const encode = async (seed, converters) => {
      const canvas = createCanvas("dom", size.width, size.height);
      const context = canvas.getContext("2d");
      const wanted = await encodeSync((encoder, i) => { paintNoise(context, i + seed); encoder.addFrameCanvas(canvas); }, size);
      return async () => {
        const { file, ways, threads } = await encodeOnGpu((encoder, i) => { paintNoise(context, i + seed); return encoder.addFrame(canvas); }, { converters, linger: true });
        return { isRight: same(file, wanted) && ways[7] === "webgl", converters: threads.filter(({ isConverter }) => isConverter) };
      };
    };
    const starts = [await encode(0, 3), await encode(50, 3), await encode(100, 3)];
    const videos = await Promise.all(starts.map(start => start()));
    const next = await encode(150, 1);
    const last = await encode(200, 1);
    videos.push(await next());
    const converters = videos.flatMap(({ converters }) => converters);
    const isKept = !converters[0].isTerminated;
    await new Promise(resolve => setTimeout(resolve, 2500));
    const isStopped = !!converters[0].isTerminated;
    videos.push(await last());
    return {
      "all files are right": videos.every(({ isRight }) => isRight),
      "one worker": converters.length === 1,
      "still there after a video": isKept,
      "gone later": isStopped,
      "another one afterwards": videos.at(-1).converters.length === 1,
    };
  }, allTrue);

  gpuTest("other sources and gpu: false never start a converting worker", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const context = canvas.getContext("2d");
    const wide = createCanvas("dom", size.width, size.height);
    wide.getContext("2d", { colorSpace: "display-p3" }).fillRect(0, 0, 9, 9);
    const result = {};
    const sources = {
      ImageBitmap: () => createImageBitmap(canvas),
      VideoFrame: () => new VideoFrame(canvas, { timestamp: 0 }),
      ImageData: () => new ImageData(size.width, size.height),
      "raw data": () => ({ data: new Uint8Array(size.width * size.height * 4), format: "rgba" }),
      "a canvas with more colors": () => wide,
    };
    const hasNone = ({ threads }) => threads.length > 0 && !threads.some(({ isConverter }) => isConverter);
    for (const [title, create] of Object.entries(sources)) {
      result[title] = hasNone(await encodeOnGpu(async (encoder, i) => { paintNoise(context, i); await encoder.addFrame(await create()); }, { converters: 0 }));
    }
    const small = createCanvas("dom");
    result["a small canvas"] = hasNone(await encodeOnGpu((encoder, i) => { paintNoise(small.getContext("2d"), i); return encoder.addFrame(small); }, { ...scene, converters: 0 }));
    const wanted = await encodeSync((encoder, i) => { paintNoise(context, i); encoder.addFrameCanvas(canvas); }, size);
    const without = await encodeOnGpu((encoder, i) => { paintNoise(context, i); return encoder.addFrame(canvas); }, { gpu: false, converters: 0 });
    // By the clocks of the workers, reading some frames takes long, but not all.
    const quick = await encodeOnGpu((encoder, i) => { paintNoise(context, i); return encoder.addFrame(canvas); }, { copyTimes: [1000, 1, 1000], converters: 0 });
    result["a canvas in ordinary memory"] = hasNone(quick) && same(quick.file, wanted);
    result["a canvas with gpu: false"] = hasNone(without) && same(without.file, wanted);
    return result;
  }, allTrue);
}

function pageContextTests(gpuTest) {
  const ATTRIBUTES = [{}, { alpha: false }, { antialias: false }, { alpha: false, antialias: false }, { preserveDrawingBuffer: true }, { premultipliedAlpha: false }];
  for (const kind of ["dom", "offscreen"]) {
    gpuTest(`${kind} canvas, also redrawn right after addFrame`, async ([kind, all, pictures]) => {
      if (kind === "offscreen" && typeof OffscreenCanvas === "undefined") return { skip: "no OffscreenCanvas" };
      const result = {};
      for (const attributes of all) {
        for (const settings of pictures) {
          const canvas = createCanvas(kind, settings.width, settings.height);
          const context = canvas.getContext("webgl2", attributes);
          const wanted = await encodeSync((encoder, i) => { paintNoise(context, i); encoder.addFrameCanvas(canvas); }, settings);
          const title = JSON.stringify({ ...attributes, ...settings });
          const reads = count(WebGL2RenderingContext.prototype, "getBufferSubData");
          result[title] = same(await encodeWorker((encoder, i) => { paintNoise(context, i); return encoder.addFrame(canvas); }, settings), wanted);
          const pending = [];
          result[`${title}, without waiting`] = same(await encodeWorker((encoder, i) => {
            paintNoise(context, i);
            pending.push(encoder.addFrame(canvas));
            paintNoise(context, i + 100);
          }, settings), wanted);
          await Promise.all(pending);
          // All frames but the first, which shows that the canvas has a context. Without waiting, only a few at once.
          const calls = reads();
          result[`${title}: converted`] = calls >= 7 + 3 || calls;
          result[`${title}: no error`] = context.getError() === 0;
        }
      }
      return result;
    }, (result, t) => (result.skip ? t.skip(result.skip) : allTrue(result)), [kind, ATTRIBUTES, PICTURES]);
  }

  gpuTest("sizes whose rows are not a multiple of 4, 8, 16 or 256 bytes", async sizes => {
    const result = {};
    for (const [width, height] of sizes) {
      const canvas = createCanvas("dom", width, height);
      const context = canvas.getContext("webgl2");
      const settings = { width, height, frames: 3 };
      const wanted = await encodeSync((encoder, i) => { paintNoise(context, i); encoder.addFrameCanvas(canvas); }, settings);
      const reads = count(WebGL2RenderingContext.prototype, "getBufferSubData");
      const isSame = same(await encodeWorker((encoder, i) => { paintNoise(context, i); return encoder.addFrame(canvas); }, settings), wanted);
      result[`${width}x${height}`] = isSame && reads() >= 2;
    }
    return result;
  }, allTrue, SIZES.filter(([width, height]) => width * height >= 640 * 360));

  gpuTest("every color with every alpha gives the same bytes as without the GPU", async () => {
    const [width, height] = [768, 512];
    const result = {};
    for (const premultipliedAlpha of [true, false]) {
      const canvas = createCanvas("dom", width, height);
      const gl = canvas.getContext("webgl2", { premultipliedAlpha, antialias: false });
      // Alpha differs by column and the color by row. The three thirds have different channels.
      const pixels = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; ++y) {
        for (let x = 0; x < width; ++x) {
          const alpha = x % 256;
          const color = premultipliedAlpha ? Math.min(alpha, y >> 1) : y >> 1;
          pixels.set([0, 1, 2].map(channel => (channel === x >> 8 ? color : color >> 1)), (y * width + x) * 4);
          pixels[(y * width + x) * 4 + 3] = alpha;
        }
      }
      const [texture, framebuffer] = [gl.createTexture(), gl.createFramebuffer()];
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      const settings = { width, height, frames: 3, quantizationParameter: 10 };
      const draw = () => gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      const add = encoder => { draw(); return encoder.addFrame(canvas); };
      const wanted = await encodeWorker(add, { ...settings, gpu: false });
      const reads = count(WebGL2RenderingContext.prototype, "getBufferSubData");
      result[`premultiplied: ${premultipliedAlpha}`] = same(await encodeWorker(add, settings), wanted);
      result[`premultiplied: ${premultipliedAlpha}, converted`] = reads() >= 2;
      result[`premultiplied: ${premultipliedAlpha}, not blank`] = toYuv(onBlack((draw(), canvas)), width, height).some(value => value > 200);
    }
    return result;
  }, allTrue);

  gpuTest("the state of the context is the same afterwards, whatever it was", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const gl = canvas.getContext("webgl2", { stencil: true, antialias: false });
    const names = Object.entries(Object.getOwnPropertyDescriptors(WebGL2RenderingContext)).filter(([name, { value }]) => typeof value === "number" && !/^NONE$|^IMPLEMENTATION_/.test(name));
    const indexed = gl.getExtension("OES_draw_buffers_indexed");
    const [polygons, clip, distances] = ["WEBGL_polygon_mode", "EXT_clip_control", "WEBGL_clip_cull_distance"].map(name => gl.getExtension(name));
    const drain = () => { const errors = []; for (let error; (error = gl.getError()); ) errors.push(error); return errors; };
    const simplify = value => (ArrayBuffer.isView(value) || Array.isArray(value) ? [...value].join() : value);
    /** The parameters that getParameter knows, which are most of the state. Some that are none, IMPLEMENTATION_COLOR_READ_*, can cause errors. */
    const parameters = [];
    for (const [name, { value }] of names) {
      const known = gl.getParameter(value);
      if (!drain().length && known !== undefined) parameters.push([name, value]);
    }
    /** Everything there is to ask for, with the objects themselves. */
    const readState = () => {
      const state = new Map();
      for (const [name, value] of parameters) state.set(name, simplify(gl.getParameter(value)));
      const active = gl.getParameter(gl.ACTIVE_TEXTURE);
      for (let unit = 0; unit < 8; ++unit) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        for (const name of ["TEXTURE_BINDING_2D", "TEXTURE_BINDING_3D", "TEXTURE_BINDING_2D_ARRAY", "TEXTURE_BINDING_CUBE_MAP", "SAMPLER_BINDING"]) state.set(`${name} of unit ${unit}`, gl.getParameter(gl[name]));
      }
      gl.activeTexture(active);
      const targets = [gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)];
      for (const framebuffer of [null, ...framebuffers]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        for (const name of ["READ_BUFFER", "DRAW_BUFFER0", "DRAW_BUFFER1"]) state.set(`${name} of framebuffer ${framebuffers.indexOf(framebuffer)}`, gl.getParameter(gl[name]));
      }
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, targets[0]);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, targets[1]);
      for (let i = 0; i < 4; ++i) {
        for (const name of ["VERTEX_ATTRIB_ARRAY_ENABLED", "VERTEX_ATTRIB_ARRAY_SIZE", "VERTEX_ATTRIB_ARRAY_BUFFER_BINDING", "CURRENT_VERTEX_ATTRIB"]) state.set(`${name} ${i}`, simplify(gl.getVertexAttrib(i, gl[name])));
        for (const name of ["UNIFORM_BUFFER_BINDING", "TRANSFORM_FEEDBACK_BUFFER_BINDING"]) state.set(`${name} ${i}`, gl.getIndexedParameter(gl[name], i));
        if (indexed) for (const name of ["COLOR_WRITEMASK", "BLEND_SRC_RGB", "BLEND_EQUATION_RGB"]) state.set(`${name} of draw buffer ${i}`, simplify(gl.getIndexedParameter(gl[name], i)));
      }
      if (polygons) state.set("POLYGON_MODE", gl.getParameter(polygons.POLYGON_MODE_WEBGL));
      if (clip) state.set("CLIP_ORIGIN", gl.getParameter(clip.CLIP_ORIGIN_EXT));
      if (distances) state.set("CLIP_DISTANCE0", gl.isEnabled(distances.CLIP_DISTANCE0_WEBGL));
      return state;
    };

    const program = (color, ...varyings) => {
      const result = gl.createProgram();
      const sources = { VERTEX_SHADER: "#version 300 es\nin vec4 place; out vec4 kept; void main() { kept = place; gl_Position = place; gl_PointSize = 9.; }", FRAGMENT_SHADER: `#version 300 es\nprecision highp float; out vec4 color; void main() { color = vec4(${color}); }` };
      for (const [type, source] of Object.entries(sources)) {
        const shader = gl.createShader(gl[type]);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(result, shader);
      }
      if (varyings.length) gl.transformFeedbackVaryings(result, varyings, gl.INTERLEAVED_ATTRIBS);
      gl.linkProgram(result);
      return result;
    };
    const texture = (target = gl.TEXTURE_2D) => {
      const result = gl.createTexture();
      gl.bindTexture(target, result);
      if (target === gl.TEXTURE_2D) gl.texStorage2D(target, 1, gl.RGBA8, 16, 16);
      return result;
    };
    const framebuffers = [0, 1].map(() => {
      const result = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, result);
      for (const attachment of [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]) gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, texture(), 0);
      gl.drawBuffers([gl.NONE, gl.COLOR_ATTACHMENT1]);
      gl.readBuffer(gl.COLOR_ATTACHMENT1);
      return result;
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const buffer = (target, bytes = 1024) => {
      const result = gl.createBuffer();
      gl.bindBuffer(target, result);
      gl.bufferData(target, bytes, gl.STATIC_DRAW);
      return result;
    };
    const pages = program("1, 0, 0, 1");

    /** Settings that would each spoil a conversion, or be lost by one. */
    const states = {
      "nothing set": () => {},
      program: () => gl.useProgram(pages),
      "a vertex array": () => { gl.bindVertexArray(gl.createVertexArray()); buffer(gl.ARRAY_BUFFER); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0); gl.vertexAttribDivisor(0, 1); },
      "attributes without a vertex array": () => { gl.bindVertexArray(null); buffer(gl.ARRAY_BUFFER, 4); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0); gl.vertexAttrib4f(1, 1, 2, 3, 4); },
      framebuffers: () => { gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffers[0]); gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffers[1]); },
      "one framebuffer": () => gl.bindFramebuffer(gl.READ_FRAMEBUFFER, framebuffers[0]),
      "no read buffer": () => { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.readBuffer(gl.NONE); },
      "no draw buffer": () => { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.drawBuffers([gl.NONE]); },
      textures: () => {
        gl.activeTexture(gl.TEXTURE0);
        texture();
        texture(gl.TEXTURE_3D);
        gl.activeTexture(gl.TEXTURE5);
        texture();
        texture(gl.TEXTURE_CUBE_MAP);
      },
      samplers: () => {
        for (const unit of [0, 5]) {
          const sampler = gl.createSampler();
          gl.samplerParameteri(sampler, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
          gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          gl.bindSampler(unit, sampler);
        }
      },
      "a pack buffer": () => buffer(gl.PIXEL_PACK_BUFFER, 8),
      "an unpack buffer": () => buffer(gl.PIXEL_UNPACK_BUFFER, 8),
      "uniform and copy buffers": () => { gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, buffer(gl.UNIFORM_BUFFER)); buffer(gl.COPY_READ_BUFFER); buffer(gl.COPY_WRITE_BUFFER); },
      packing: () => { gl.pixelStorei(gl.PACK_ALIGNMENT, 8); gl.pixelStorei(gl.PACK_ROW_LENGTH, 7); gl.pixelStorei(gl.PACK_SKIP_PIXELS, 3); gl.pixelStorei(gl.PACK_SKIP_ROWS, 5); },
      unpacking: () => { gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2); gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 9); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); },
      viewport: () => gl.viewport(3, -5, 77, 11),
      scissor: () => { gl.enable(gl.SCISSOR_TEST); gl.scissor(1, 2, 3, 4); },
      "an empty scissor": () => { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 0, 0); },
      culling: () => { gl.enable(gl.CULL_FACE); gl.cullFace(gl.FRONT_AND_BACK); gl.frontFace(gl.CW); },
      blending: () => { gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.ZERO, gl.ONE, gl.DST_COLOR, gl.ZERO); gl.blendEquation(gl.FUNC_REVERSE_SUBTRACT); gl.blendColor(0.1, 0.2, 0.3, 0.4); },
      "depth and stencil": () => { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.NEVER); gl.depthMask(false); gl.depthRange(0.5, 0.6); gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.NEVER, 1, 2); gl.stencilOp(gl.INVERT, gl.INCR, gl.ZERO); gl.stencilMask(3); },
      "masked colors": () => gl.colorMask(false, false, false, false),
      "a mask that keeps alpha": () => gl.colorMask(true, true, true, false),
      "a mask for each draw buffer": () => {
        if (!indexed) return;
        [[0, false, true, false, true], [1, true, false, false, false], [2, false, false, true, false], [3, true, true, true, true]].forEach(mask => indexed.colorMaskiOES(...mask));
        indexed.enableiOES(gl.BLEND, 1);
      },
      "nothing is rasterized": () => gl.enable(gl.RASTERIZER_DISCARD),
      coverage: () => { gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); gl.enable(gl.SAMPLE_COVERAGE); gl.sampleCoverage(0, false); },
      "polygon offset and hints": () => { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(3, 4); gl.disable(gl.DITHER); gl.hint(gl.GENERATE_MIPMAP_HINT, gl.NICEST); },
      "settings of extensions": () => {
        polygons?.polygonModeWEBGL(gl.FRONT_AND_BACK, polygons.LINE_WEBGL);
        clip?.clipControlEXT(clip.UPPER_LEFT_EXT, clip.ZERO_TO_ONE_EXT);
        if (distances) gl.enable(distances.CLIP_DISTANCE0_WEBGL);
      },
      "a transform feedback object": () => { gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, gl.createTransformFeedback()); gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer(gl.TRANSFORM_FEEDBACK_BUFFER)); },
    };
    const clearColor = [0.1, 0.2, 0.3, 0.4];
    gl.clearColor(...clearColor);

    // The canvas shows what is painted on another one.
    const painter = createCanvas("dom", size.width, size.height);
    const paper = painter.getContext("2d");
    const picture = gl.createTexture();
    const copy = gl.createFramebuffer();
    const reset = () => {
      polygons?.polygonModeWEBGL(gl.FRONT_AND_BACK, polygons.FILL_WEBGL);
      clip?.clipControlEXT(clip.LOWER_LEFT_EXT, clip.NEGATIVE_ONE_TO_ONE_EXT);
      if (distances) gl.disable(distances.CLIP_DISTANCE0_WEBGL);
      [gl.SCISSOR_TEST, gl.CULL_FACE, gl.BLEND, gl.DEPTH_TEST, gl.STENCIL_TEST, gl.RASTERIZER_DISCARD, gl.SAMPLE_ALPHA_TO_COVERAGE, gl.SAMPLE_COVERAGE, gl.POLYGON_OFFSET_FILL].forEach(name => gl.disable(name));
      gl.colorMask(true, true, true, true);
      for (const [name, value] of [["PACK_ALIGNMENT", 4], ["PACK_ROW_LENGTH", 0], ["PACK_SKIP_PIXELS", 0], ["PACK_SKIP_ROWS", 0], ["UNPACK_ALIGNMENT", 4], ["UNPACK_ROW_LENGTH", 0], ["UNPACK_SKIP_ROWS", 0], ["UNPACK_PREMULTIPLY_ALPHA_WEBGL", false], ["UNPACK_FLIP_Y_WEBGL", true]]) gl.pixelStorei(gl[name], value);
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readBuffer(gl.BACK);
      gl.drawBuffers([gl.BACK]);
      gl.bindVertexArray(null);
      gl.useProgram(null);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
      gl.viewport(0, 0, size.width, size.height);
    };
    const draw = i => {
      paintNoise(paper, i);
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, picture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, painter);
      gl.bindFramebuffer(gl.FRAMEBUFFER, copy);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, picture, 0);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      gl.blitFramebuffer(0, 0, size.width, size.height, 0, 0, size.width, size.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    };

    const titles = Object.keys(states);
    const settings = { ...size, frames: titles.length + 1 };
    const wanted = await encodeSync((encoder, i) => { paintNoise(paper, i); encoder.addFrameCanvas(painter); }, settings);
    const result = {};
    const compare = (title, before, after) => {
      const changed = [...before].filter(([name, value]) => !Object.is(after.get(name), value)).map(([name, value]) => `${name}: ${value} became ${after.get(name)}`);
      result[title] = !changed.length || changed;
    };
    const reads = count(WebGL2RenderingContext.prototype, "getBufferSubData");
    const file = await encodeWorker(async (encoder, i) => {
      reset();
      draw(i);
      if (!i) return encoder.addFrame(canvas); // The first frame may only show that there is a context.
      const title = titles[i - 1];
      states[title]();
      const errors = drain();
      if (errors.length) result[`${title}: errors of the test itself`] = errors;
      const before = readState();
      const added = encoder.addFrame(canvas);
      compare(title, before, readState());
      result[`${title}: no error`] = !drain().length;
      gl.enable(gl.ZERO); // An error that belongs to the page.
      await added;
      result[`${title}: the page's own error is still there`] = drain().join() === String(gl.INVALID_ENUM);
      compare(`${title}, once the frame was read`, before, readState());
    }, settings);
    result["the file is right"] = same(file, wanted);
    result["every other frame was converted"] = reads() >= titles.length;
    result["no error at the end"] = !drain().length;
    result["enough parameters"] = parameters.length > 100 || parameters.length;
    return result;
  }, (result, _, page) => {
    // WebKit also writes the errors that are part of the test to the console.
    page.errors = page.errors.filter(text => !/INVALID_ENUM: (getParameter|enable):/.test(text));
    allTrue(result);
  });

  gpuTest("where drawing would disturb the page, the canvas is captured in the usual way", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const gl = canvas.getContext("webgl2");
    const compile = (...varyings) => {
      const program = gl.createProgram();
      for (const [type, source] of [[gl.VERTEX_SHADER, "#version 300 es\nout vec4 kept; void main() { kept = vec4(gl_VertexID); gl_Position = vec4(0, 0, 0, 1); gl_PointSize = 1.; }"], [gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float; out vec4 color; void main() { color = vec4(1); }"]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
      }
      if (varyings.length) gl.transformFeedbackVaryings(program, varyings, gl.INTERLEAVED_ATTRIBS);
      gl.linkProgram(program);
      return program;
    };
    let query;
    const recorded = gl.createBuffer();
    const cases = {
      "a query": [() => gl.beginQuery(gl.ANY_SAMPLES_PASSED, (query = gl.createQuery())), async () => {
        gl.endQuery(gl.ANY_SAMPLES_PASSED);
        while (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) await new Promise(resolve => setTimeout(resolve, 5));
        return gl.getQueryParameter(query, gl.QUERY_RESULT) === 0;
      }],
      "a conservative query": [() => gl.beginQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.createQuery()), () => { gl.endQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE); return true; }],
      "transform feedback": [() => {
        gl.useProgram(compile("kept"));
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, recorded);
        gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, 64, gl.STREAM_READ);
        gl.beginTransformFeedback(gl.POINTS);
      }, () => {
        gl.drawArrays(gl.POINTS, 2, 1);
        gl.endTransformFeedback();
        const values = new Float32Array(4);
        gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, values);
        gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
        return values.join() === "2,2,2,2";
      }],
      "a program that was deleted": [() => { const program = compile(); gl.useProgram(program); gl.deleteProgram(program); }, () => { gl.drawArrays(gl.POINTS, 0, 1); return gl.getParameter(gl.CURRENT_PROGRAM) !== null; }],
      "a program that no longer links": [() => {
        const program = compile();
        gl.useProgram(program);
        gl.detachShader(program, gl.getAttachedShaders(program)[0]);
        gl.linkProgram(program);
      }, () => true],
    };
    const result = {};
    const wanted = await encodeSync((encoder, i) => { paintNoise(gl, i); encoder.addFrameCanvas(canvas); }, { ...size, frames: 3 });
    for (const [title, [begin, end]] of Object.entries(cases)) {
      let draws;
      const file = await encodeWorker(async (encoder, i) => {
        gl.useProgram(null);
        paintNoise(gl, i);
        if (i !== 1) return encoder.addFrame(canvas);
        begin();
        draws = count(WebGL2RenderingContext.prototype, "drawArrays");
        const added = encoder.addFrame(canvas);
        result[`${title}: nothing is drawn`] = draws() === 0;
        result[`${title}: still works`] = await end();
        await added;
      }, { ...size, frames: 3 });
      result[title] = same(file, wanted);
      result[`${title}: no error`] = gl.getError() || true;
    }
    return result;
  }, allTrue);

  gpuTest("a context that is lost costs only the frame on its way, and works again when it is back", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const gl = canvas.getContext("webgl2");
    canvas.addEventListener("webglcontextlost", event => event.preventDefault());
    // Without VideoFrame, addFrame reads the frame at once, so that one is not lost.
    const isAtOnce = typeof VideoFrame === "undefined";
    const seeds = isAtOnce ? [0, 1, 2, 3, 100, 4, 5, 6, 7] : [0, 1, 2, 3, 4, 5, 6, 7];
    const wanted = await encodeSync((encoder, i) => { paintNoise(gl, seeds[i]); encoder.addFrameCanvas(canvas); }, { ...size, frames: seeds.length });
    const extension = gl.getExtension("WEBGL_lose_context");
    const reads = count(WebGL2RenderingContext.prototype, "getBufferSubData");
    const messages = [];
    const add = async (encoder, i) => { paintNoise(gl, i); await encoder.addFrame(canvas); };
    const file = await encodeWorker(async (encoder, i) => {
      if (i === 4) {
        paintNoise(gl, 100);
        const added = encoder.addFrame(canvas);
        extension.loseContext();
        messages.push(await added.then(() => "added", error => error.message));
        const restored = new Promise(resolve => canvas.addEventListener("webglcontextrestored", resolve, { once: true }));
        await new Promise(resolve => setTimeout(resolve, 50));
        extension.restoreContext();
        await restored;
      }
      await add(encoder, i);
    }, size);
    const message = isAtOnce ? "added" : "The WebGL context of the canvas was lost before the frame could be read";
    // Pages often do this between the last frame and finalize().
    const other = createCanvas("dom", size.width, size.height);
    const last = other.getContext("webgl2");
    const closing = await encodeWorker(async (encoder, i) => {
      paintNoise(last, seeds[i]);
      await encoder.addFrame(other);
      if (i === seeds.length - 1) last.getExtension("WEBGL_lose_context").loseContext();
    }, { ...size, frames: seeds.length });
    return { file: same(file, wanted), message: messages.join() === message || messages, closing: same(closing, wanted), reads: reads() >= 12, error: gl.getError() };
  }, result => assert.deepEqual(result, { file: true, message: true, closing: true, reads: true, error: 0 }));

  gpuTest("a converter that cannot be created changes nothing", async () => {
    const result = {};
    const prototype = WebGL2RenderingContext.prototype;
    for (const [title, name, create] of [
      ["the shader does not compile", "shaderSource", original => function (shader) { original.call(this, shader, "no"); }],
      ["the framebuffer is not complete", "checkFramebufferStatus", () => () => 0],
      ["no memory for a buffer", "getBufferParameter", () => () => 0],
      ["32-bit numbers", "getParameter", original => function (name) { return name === this.IMPLEMENTATION_COLOR_READ_TYPE ? this.UNSIGNED_INT : original.call(this, name); }],
      ["the texture would be too large", "getParameter", original => function (name) { return name === this.MAX_TEXTURE_SIZE ? 256 : original.call(this, name); }],
    ]) {
      const canvas = createCanvas("dom", size.width, size.height);
      const gl = canvas.getContext("webgl2");
      const wanted = await encodeSync((encoder, i) => { paintNoise(gl, i); encoder.addFrameCanvas(canvas); }, size);
      const reads = count(prototype, "getBufferSubData");
      const restore = replace(prototype, name, create);
      const file = await encodeWorker((encoder, i) => { paintNoise(gl, i); return encoder.addFrame(canvas); }, size);
      restore();
      result[title] = same(file, wanted) && reads() === 0;
      result[`${title}: no error`] = gl.getError() === 0;
    }
    return result;
  }, allTrue);

  gpuTest("a canvas without a context does not get one, and gpu: false keeps out of all contexts", async () => {
    const result = {};
    if (typeof VideoFrame !== "undefined") {
      // Without VideoFrame, such a canvas has always got a 2D context.
      const blank = createCanvas("dom", size.width, size.height);
      await encodeWorker(encoder => encoder.addFrame(blank), size);
      result["the page can still choose its type"] = !!blank.getContext("webgl2");
    }
    const canvas = createCanvas("dom", size.width, size.height);
    const gl = canvas.getContext("webgl2");
    const calls = ["getParameter", "copyTexSubImage2D", "drawArrays", "createTexture"].map(name => count(WebGL2RenderingContext.prototype, name));
    const file = await encodeWorker((encoder, i) => { paintNoise(gl, i); return encoder.addFrame(canvas); }, { ...size, gpu: false });
    result["gpu: false"] = calls.map(end => end()).join() === "0,0,0,0";
    result["the same file"] = same(file, await encodeWorker((encoder, i) => { paintNoise(gl, i); return encoder.addFrame(canvas); }, size));
    return result;
  }, allTrue);

  gpuTest("everything in the page's context is deleted with the encoder, also with frames on their way", async () => {
    const canvas = createCanvas("dom", size.width, size.height);
    const gl = canvas.getContext("webgl2");
    paintNoise(gl, 0);
    const kinds = ["Texture", "Framebuffer", "Program", "VertexArray", "Buffer"];
    const counters = kinds.map(kind => [kind, count(WebGL2RenderingContext.prototype, `create${kind}`), count(WebGL2RenderingContext.prototype, `delete${kind}`)]);
    const fences = [count(WebGL2RenderingContext.prototype, "fenceSync"), count(WebGL2RenderingContext.prototype, "deleteSync")];
    await encodeWorker((encoder, i) => { paintNoise(gl, i); return encoder.addFrame(canvas); }, size);
    const encoder = await HME.createH264MP4WorkerEncoder({ ...size, workers: 1 });
    await encoder.addFrame(canvas);
    paintNoise(gl, 1);
    await encoder.addFrame(canvas);
    paintNoise(gl, 2);
    const late = encoder.addFrame(canvas).then(() => "added", error => error.message);
    encoder.delete();
    const result = { late: (await late) !== "added" || typeof VideoFrame === "undefined", "no error": gl.getError() === 0 };
    for (const [kind, created, deleted] of counters) {
      const [made, gone] = [created(), deleted()];
      result[kind] = (made > 0 && made === gone) || [made, gone].join();
    }
    const [made, gone] = fences.map(end => end());
    result.fences = made === gone || [made, gone].join();
    return result;
  }, allTrue);

  gpuTest("a canvas that was already shown is empty, as in the usual way", async () => {
    const result = {};
    for (const preserveDrawingBuffer of [false, true]) {
      const files = [];
      for (const gpu of [false, true]) {
        const canvas = document.body.appendChild(createCanvas("dom", size.width, size.height));
        const gl = canvas.getContext("webgl2", { preserveDrawingBuffer });
        files.push(await encodeWorker(async (encoder, i) => {
          paintNoise(gl, i);
          if (i > 2) for (let frame = 0; frame < 3; ++frame) await new Promise(resolve => requestAnimationFrame(resolve));
          await encoder.addFrame(canvas);
        }, { ...size, frames: 5, gpu }));
        canvas.remove();
      }
      result[`preserveDrawingBuffer: ${preserveDrawingBuffer}`] = same(...files);
    }
    return result;
  }, allTrue);
}

/** Canvases of any type in Firefox, as an ImageBitmap that the worker reads. */
function snapshotTests(gpuTest) {
  gpuTest("no canvas becomes a VideoFrame on the page, unless with gpu: false", async () => {
    const result = {};
    for (const kind of ["dom", "offscreen"]) {
      for (const type of ["2d", "webgl", "webgl2"]) {
        const canvas = createCanvas(kind);
        const context = canvas.getContext(type);
        if (!context) continue; // No WebGL on this machine.
        const draw = i => paint[type](context, i);
        const wanted = await reference();
        const Real = VideoFrame;
        let made = 0;
        window.VideoFrame = class extends Real { constructor(...parameters) { super(...parameters); ++made; } };
        const add = (encoder, i) => { draw(i); return encoder.addFrame(canvas); };
        const isSame = same(await encodeWorker(add), wanted);
        result[`${kind} ${type}`] = isSame && !made;
        result[`${kind} ${type}, gpu: false`] = same(await encodeWorker(add, { gpu: false }), wanted) && made === scene.frames;
        window.VideoFrame = Real;
      }
    }
    return result;
  }, allTrue);

  gpuTest("a canvas that a worker draws on", async () => {
    const result = {};
    for (const type of ["2d", "webgl", "webgl2"]) {
      if (!createCanvas("offscreen").getContext(type)) continue; // No WebGL on this machine.
      const canvas = createCanvas("dom");
      document.body.append(canvas);
      const script = `onmessage = ({ data: [canvas, type] }) => {
        const context = canvas.getContext(type);
        const draw = () => {
          if (type === "2d") {
            context.fillStyle = "rgb(200, 50, 100)";
            context.fillRect(0, 0, canvas.width, canvas.height);
          } else {
            context.clearColor(200 / 255, 50 / 255, 100 / 255, 1);
            context.clear(context.COLOR_BUFFER_BIT);
          }
          requestAnimationFrame(draw);
        };
        draw();
      };`;
      const url = URL.createObjectURL(new Blob([script]));
      const worker = new Worker(url);
      const control = canvas.transferControlToOffscreen();
      worker.postMessage([control, type], [control]);
      const probe = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
      const start = performance.now();
      do {
        if (performance.now() - start > 30000) throw new Error(`Nothing was drawn with ${type}`);
        await new Promise(requestAnimationFrame);
        probe.drawImage(canvas, 0, 0);
      } while (probe.getImageData(0, 0, 1, 1).data[0] !== 200);
      const add = encoder => encoder.addFrame(canvas);
      // Once per page, however it is read, such a canvas takes Firefox 10 seconds and is black.
      for (let attempt = 0; attempt < 3 && !result[type]; ++attempt) result[type] = same(await encodeWorker(add), await encodeWorker(add, { gpu: false }));
      worker.terminate();
      URL.revokeObjectURL(url);
      canvas.remove();
    }
    return result;
  }, allTrue);

  gpuTest("a canvas with an image of another origin is refused, and the video goes on without it", async () => {
    // The same server under another name.
    const image = await new Promise((resolve, reject) => {
      const element = Object.assign(new Image(), { onload: () => resolve(element), onerror: () => reject(new Error("The image did not load")) });
      element.src = `http://127.0.0.1:${location.port}/page/dot.svg`;
    });
    const wanted = await reference();
    const result = {};
    for (const gpu of [true, false]) {
      const [canvas, other, fresh] = [createCanvas("dom"), createCanvas("dom"), createCanvas("dom")];
      const errors = [];
      const taint = async (encoder, canvas) => {
        canvas.getContext("2d").drawImage(image, 0, 0);
        errors.push(await encoder.addFrame(canvas).then(() => "none", error => error.name));
      };
      const file = await encodeWorker(async (encoder, i) => {
        if (i === 2) await taint(encoder, fresh);
        const source = i === 3 ? other : canvas;
        paint["2d"](source.getContext("2d"), i);
        await encoder.addFrame(source);
        if (i === 5) await taint(encoder, other);
      }, { gpu });
      result[`gpu: ${gpu}`] = { same: same(file, wanted), errors };
    }
    return result;
  }, result => {
    const refused = { same: true, errors: ["SecurityError", "SecurityError"] };
    assert.deepEqual(result, { "gpu: true": refused, "gpu: false": refused });
  });
}
