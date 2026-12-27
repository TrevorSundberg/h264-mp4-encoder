// The tests that every browser runs. Each *.test.mjs file here runs them in one browser.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { decode, hasFfmpeg, pixelAt, save } from "../support/ffmpeg.mjs";
import { rgbToYuv, yuvToRgb } from "../support/frames.mjs";
import { drawsInSoftware, launch } from "../support/browsers.mjs";
import { audioTrack, videoTrack } from "../support/mp4.mjs";
import { packageRoot, repository } from "../support/package.mjs";
import { serve } from "../support/server.mjs";
import { gpuTests } from "./gpu.mjs";
import { webCodecsTests } from "./webcodecs.mjs";
import { webGpuTests } from "./webgpu.mjs";

const CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'";
const COLORS = [[0xe4, 0x3e, 0x3e], [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255], [255, 128, 0], [255, 255, 255], [0, 0, 0], [128, 128, 128], [40, 90, 200]];

export async function runSuite(name) {
  const browser = await launch(name);
  if (typeof browser === "string") {
    test(name, { skip: browser }, () => {});
    return;
  }
  const isSoftware = await drawsInSoftware(browser);
  // Firefox is off by up to 12 in the blue of saturated colors when it plays a video, and so is
  // Chrome without a graphics card. Firefox shows the very same pixels for a file from x264, while
  // Chrome with one and ffmpeg show the right ones for both.
  // WebKit on Linux is off by up to 5.
  const tolerance = name === "firefox" || isSoftware ? 13 : name === "webkit" ? 5 : 4;
  const server = await serve(
    { "/package/": packageRoot, "/page/": join(import.meta.dirname, "page"), "/vue/": join(repository, "node_modules", "@vue", "reactivity", "dist") },
    path => {
      if (path === "/page/csp.html") return { "Content-Security-Policy": CSP };
      return path.startsWith("/latest/") ? { Location: path.replace("/latest/", "/package/") } : {};
    },
  );

  describe(`${name} ${browser.version()}`, { timeout: 600000 }, () => {
    after(async () => {
      await browser.close();
      server.close();
    });

    const open = async (path = "/page/index.html", allowErrors = false) => {
      const page = await browser.newPage();
      page.errors = [];
      page.on("pageerror", error => page.errors.push(String(error)));
      page.on("console", message => message.type() === "error" && page.errors.push(message.text()));
      await page.goto(server.origin + path);
      await page.waitForFunction(() => window.ready);
      if (!allowErrors) assert.deepEqual(page.errors, []);
      return page;
    };

    /** A test with a page of its own, on which nothing may go wrong unnoticed. */
    const pageTest = (title, run, path) => test(title, async t => {
      const page = await open(path);
      try {
        await run(page, t);
        assert.deepEqual(page.errors, []);
      } finally {
        await page.close();
      }
    });
    /** Runs `body` in the page. It returns { name: file }, and all files must equal the reference. */
    const sourceTest = (title, body, argument) => pageTest(title, async (page, t) => {
      const result = await page.evaluate(body, argument);
      if (result.skip) return t.skip(result.skip);
      for (const [kind, isSame] of Object.entries(result)) assert.equal(isSame, true, `${kind} differs from the same pixels as raw data`);
    });

    for (const src of ["/package/dist/h264-mp4-encoder.min.js", "/package/embuild/dist/h264-mp4-encoder.web.js"]) {
      pageTest(`<script src> of ${src}, with the version 1 example`, async page => {
        const [length, isArray, workerLength] = await page.evaluate(async () => {
          let result;
          await HME.createH264MP4Encoder().then(encoder => {
            encoder.width = 100;
            encoder.height = 100;
            encoder.initialize();
            encoder.addFrameRgba(new Uint8Array(encoder.width * encoder.height * 4).fill(128))
            encoder.finalize();
            result = encoder.FS.readFile(encoder.outputFilename);
            encoder.delete();
          });
          const parallel = await HME.createH264MP4WorkerEncoder({ width: 100, height: 100 });
          await parallel.addFrame({ data: new Uint8Array(40000).fill(128), format: "rgba" });
          const file = await parallel.finalize();
          parallel.delete();
          return [result.length, result instanceof Uint8Array, file.length];
        });
        assert.ok(isArray && length > 500);
        assert.equal(workerLength, length);
      }, `/page/script.html?src=${src}`);
    }

    pageTest("slim loads simd.wasm by itself", async page => {
      const files = await page.evaluate(async () => {
        const embedded = await reference();
        window.HME = await import("/package/dist/slim.mjs");
        return [same(await reference(), embedded), same(await encodeWorker((encoder, i) => encoder.addFrame({ data: expected(i), format: "rgba" })), embedded)];
      });
      assert.deepEqual(files, [true, true]);
    });

    for (const kind of ["dom", "offscreen"]) {
      for (const type of ["2d", "webgl", "webgl2"]) {
        sourceTest(`${kind} canvas with ${type}, also redrawn right after addFrame`, async ([kind, type]) => {
          if (kind === "offscreen" && typeof OffscreenCanvas === "undefined") return { skip: "no OffscreenCanvas" };
          const canvas = createCanvas(kind);
          const context = canvas.getContext(type);
          if (!context) return { skip: `no ${type} on this canvas` };
          const draw = i => paint[type](context, i);
          const wanted = await reference();
          const pending = [];
          return {
            sync: same(await encodeSync((encoder, i) => { draw(i); encoder.addFrameCanvas(canvas); }), wanted),
            worker: same(await encodeWorker((encoder, i) => { draw(i); return encoder.addFrame(canvas); }), wanted),
            "worker, canvas redrawn without waiting": same(await encodeWorker((encoder, i) => {
              draw(i);
              pending.push(encoder.addFrame(canvas));
              draw((i + 5) % 8);
            }), wanted),
          };
        }, [kind, type]);
      }
    }

    gpuTests(pageTest);

    sourceTest("a canvas from an iframe, whose classes are not the page's own", async () => {
      const iframe = document.body.appendChild(document.createElement("iframe"));
      const canvas = Object.assign(iframe.contentDocument.createElement("canvas"), { width: scene.width, height: scene.height });
      const context = canvas.getContext("2d");
      const draw = i => paint["2d"](context, i);
      const wanted = await reference();
      return {
        sync: same(await encodeSync((encoder, i) => { draw(i); encoder.addFrameCanvas(canvas); }), wanted),
        worker: same(await encodeWorker((encoder, i) => { draw(i); return encoder.addFrame(canvas); }), wanted),
      };
    });

    sourceTest("a WebGPU canvas", async () => {
      const adapter = await navigator.gpu?.requestAdapter();
      if (!adapter) return { skip: "no WebGPU adapter" };
      const device = await adapter.requestDevice();
      const canvas = createCanvas("dom");
      const context = canvas.getContext("webgpu");
      if (!context) return { skip: "no WebGPU canvas" };
      context.configure({ device, format: "rgba8unorm", usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      const draw = i => device.queue.writeTexture({ texture: context.getCurrentTexture() }, expected(i), { bytesPerRow: scene.width * 4 }, [scene.width, scene.height]);
      const wanted = await reference();
      return {
        sync: same(await encodeSync((encoder, i) => { draw(i); encoder.addFrameCanvas(canvas); }), wanted),
        worker: same(await encodeWorker((encoder, i) => { draw(i); return encoder.addFrame(canvas); }), wanted),
      };
    });

    sourceTest("ImageData and raw data", async () => {
      const wanted = await reference();
      const swapped = i => {
        const data = expected(i);
        for (let at = 0; at < data.length; at += 4) [data[at], data[at + 2]] = [data[at + 2], data[at]];
        return data;
      };
      return {
        ImageData: same(await encodeWorker((encoder, i) => encoder.addFrame(new ImageData(expected(i), scene.width, scene.height))), wanted),
        rgba: same(await encodeWorker((encoder, i) => encoder.addFrame({ data: expected(i), format: "rgba" })), wanted),
        "rgba, transferred": same(await encodeWorker((encoder, i) => encoder.addFrame({ data: expected(i), format: "rgba", transfer: true })), wanted),
        bgra: same(await encodeWorker((encoder, i) => encoder.addFrame({ data: swapped(i), format: "bgra" })), wanted),
      };
    });

    sourceTest("ImageBitmap, which stays open", async () => {
      const wanted = await reference();
      const bitmaps = await Promise.all(Array.from({ length: scene.frames }, (_, i) => createImageBitmap(new ImageData(expected(i), scene.width, scene.height))));
      return {
        ImageBitmap: same(await encodeWorker((encoder, i) => encoder.addFrame(bitmaps[i])), wanted),
        "still open": bitmaps.every(({ width }) => width === scene.width),
      };
    });

    sourceTest("VideoFrame, which stays open", async () => {
      if (typeof VideoFrame === "undefined") return { skip: "no VideoFrame" };
      const { width: codedWidth, height: codedHeight } = scene;
      const wanted = await reference();
      const canvas = createCanvas("dom");
      const context = canvas.getContext("2d");
      const frames = Array.from({ length: scene.frames }, (_, i) => {
        paint["2d"](context, i);
        return new VideoFrame(canvas, { timestamp: i });
      });
      const result = {
        "from a canvas": same(await encodeWorker((encoder, i) => encoder.addFrame(frames[i])), wanted),
        "still open": frames.every(({ format, codedWidth }) => format !== null || codedWidth > 0),
        "from RGBA data": same(await encodeWorker(async (encoder, i) => {
          const frame = new VideoFrame(expected(i), { format: "RGBA", codedWidth, codedHeight, timestamp: i });
          await encoder.addFrame(frame);
          frame.close();
        }), wanted),
      };
      frames.forEach(frame => frame.close());

      // YUV that is already as the file will be labeled must go through untouched.
      const planar = i => Uint8Array.from({ length: (codedWidth * codedHeight * 3) / 2 }, (_, at) => 40 + ((at * 7 + i * 31 + (at >> 6)) % 160));
      const colorSpace = { matrix: "bt709", primaries: "bt709", transfer: "bt709", fullRange: false };
      for (const [format, name] of [["i420", "I420"], ["nv12", "NV12"]]) {
        const raw = await encodeSync((encoder, i) => encoder.addFrame(planar(i), format));
        try {
          new VideoFrame(planar(0), { format: name, codedWidth, codedHeight, timestamp: 0, colorSpace }).close();
        } catch {
          continue; // The browser cannot create this format.
        }
        const pending = [];
        result[`from ${name} data, without waiting`] = same(await encodeWorker((encoder, i) => {
          const frame = new VideoFrame(planar(i), { format: name, codedWidth, codedHeight, timestamp: i, colorSpace });
          pending.push(encoder.addFrame(frame));
          frame.close();
        }), raw);
      }
      return result;
    });

    pageTest("a VideoFrame of YUV that is labeled differently is converted", hasFfmpeg ? async (page, t) => {
      const labels = [["bt709", false], ["bt709", true], ["smpte170m", false], ["smpte170m", true]];
      const color = COLORS[0];
      // The same color in each kind of YUV.
      const cases = labels.map(([matrix, fullRange]) => {
        const [y, u, v] = rgbToYuv(color, matrix === "bt709" ? "bt709" : "bt601");
        const wide = (value, zero, range) => ((value - zero) * 255) / range;
        return { matrix, fullRange, yuv: (fullRange ? [wide(y, 16, 219), 128 + wide(u, 128, 224), 128 + wide(v, 128, 224)] : [y, u, v]).map(Math.round) };
      });
      const files = await page.evaluate(async cases => {
        if (typeof VideoFrame === "undefined") return "no VideoFrame";
        const { width: codedWidth, height: codedHeight } = scene;
        const pixels = codedWidth * codedHeight;
        const result = [];
        for (const { matrix, fullRange, yuv: [y, u, v] } of cases) {
          const data = new Uint8Array((pixels * 3) / 2).fill(y);
          data.fill(u, pixels, (pixels * 5) / 4).fill(v, (pixels * 5) / 4);
          for (const colorSpace of ["bt709", "bt601"]) {
            result.push(toBase64(await encodeWorker(async encoder => {
              const frame = new VideoFrame(data, { format: "I420", codedWidth, codedHeight, timestamp: 0, colorSpace: { matrix, fullRange, primaries: "bt709", transfer: "bt709" } });
              await encoder.addFrame(frame);
              frame.close();
            }, { frames: 1, colorSpace })));
          }
        }
        return result;
      }, cases);
      if (typeof files === "string") return t.skip(files);
      const wrong = [];
      files.forEach((file, i) => {
        const { matrix, fullRange } = cases[i >> 1];
        const colorSpace = i % 2 ? "bt601" : "bt709";
        const [frame] = decode(save(Buffer.from(file, "base64")), 320, 180);
        const actual = yuvToRgb(pixelAt(frame, 320, 180, 160, 90), colorSpace).map(Math.round);
        if (actual.some((value, channel) => Math.abs(value - color[channel]) > 4)) wrong.push(`${matrix}, full range ${fullRange}, into ${colorSpace}: ${color} became ${actual}`);
      });
      assert.deepEqual(wrong, []);
    } : (_, t) => t.skip("ffmpeg and ffprobe are not on the PATH"));

    pageTest("images of another origin are refused, and do no harm to later frames", async page => {
      const result = await page.evaluate(async () => {
        const image = await new Promise((resolve, reject) => {
          const element = Object.assign(new Image(), { onload: () => resolve(element), onerror: () => reject(new Error("The image did not load")) });
          element.src = `http://127.0.0.1:${location.port}/page/dot.svg`; // The same server under another name.
        });
        const [canvas, tainted] = [createCanvas("dom"), createCanvas("dom")];
        const context = canvas.getContext("2d");
        tainted.getContext("2d").drawImage(image, 0, 0);
        const wanted = await reference();
        const nameOf = async use => { try { await use(); return "accepted"; } catch (error) { return error.name; } };
        const result = {};
        const cases = {
          "canvas, sync": [encodeSync, () => canvas, () => tainted, (encoder, source) => encoder.addFrameCanvas(source)],
          "canvas, worker": [encodeWorker, () => canvas, () => tainted, (encoder, source) => encoder.addFrame(source)],
          "ImageBitmap, worker": [encodeWorker, () => createImageBitmap(canvas), () => createImageBitmap(tainted), (encoder, source) => encoder.addFrame(source)],
        };
        for (const [title, [encode, good, bad, add]] of Object.entries(cases)) {
          let refused;
          const file = await encode(async (encoder, i) => {
            if (i === 2) refused = await nameOf(async () => add(encoder, await bad()));
            paint["2d"](context, i);
            await add(encoder, await good());
          });
          result[title] = [refused, same(file, wanted)];
        }
        return result;
      });
      // WebKit also logs each refusal.
      page.errors = page.errors.filter(text => !text.includes("tainted by cross-origin data"));
      const wanted = ["SecurityError", true];
      assert.deepEqual(result, { "canvas, sync": wanted, "canvas, worker": wanted, "ImageBitmap, worker": wanted });
    });

    pageTest("a canvas that a worker draws on, on the page's thread", async (page, t) => {
      const result = await page.evaluate(async () => {
        const canvas = createCanvas("dom");
        if (!canvas.transferControlToOffscreen) return;
        const worker = new Worker(URL.createObjectURL(new Blob(['onmessage = ({ data }) => { const context = data.getContext("2d"); context.fillStyle = "rgb(200, 50, 100)"; context.fillRect(0, 0, 320, 180); postMessage(0); };'])));
        document.body.append(canvas);
        const control = canvas.transferControlToOffscreen();
        const drawn = new Promise(resolve => { worker.onmessage = resolve; });
        worker.postMessage(control, [control]);
        await drawn;
        const data = new Uint8Array(320 * 180 * 4).map((_, i) => [200, 50, 100, 255][i % 4]);
        const wanted = await encodeSync(encoder => encoder.addFrameRgba(data), { frames: 1 });
        // It takes WebKit 100 ms to show what was drawn. And once per page, reading such a canvas
        // takes Firefox 10 seconds, and it is black.
        let isRight = false;
        for (let attempt = 0; attempt < 40 && !isRight; ++attempt) {
          await new Promise(resolve => setTimeout(resolve, 50));
          isRight = same(await encodeSync(encoder => encoder.addFrameCanvas(canvas), { frames: 1 }), wanted);
        }
        worker.terminate();
        return isRight;
      });
      if (result === undefined) return t.skip("no transferControlToOffscreen");
      assert.equal(result, true);
    });

    pageTest("VideoFrames that are turned or mirrored", async (page, t) => {
      const result = await page.evaluate(async () => {
        const { width, height } = scene;
        const make = (data, w, h, options) => new VideoFrame(data, { format: "RGBX", codedWidth: w, codedHeight: h, timestamp: 0, ...options });
        if (typeof VideoFrame === "undefined" || make(expected(0), width, height, { rotation: 180 }).rotation !== 180) return;
        /** Stores the scene so that it looks right again after `at` has moved each pixel. */
        const store = (i, w, h, at) => {
          const [from, to] = [new Uint32Array(expected(i).buffer), new Uint32Array(width * height)];
          for (let y = 0; y < h; ++y) for (let x = 0; x < w; ++x) to[y * w + x] = from[at(x, y)];
          return new Uint8Array(to.buffer);
        };
        const cases = {
          "rotation 90": [height, width, { rotation: 90 }, (x, y) => x * width + width - 1 - y],
          "rotation 180": [width, height, { rotation: 180 }, (x, y) => (height - 1 - y) * width + width - 1 - x],
          "rotation 270": [height, width, { rotation: 270 }, (x, y) => (height - 1 - x) * width + y],
          "flip": [width, height, { flip: true }, (x, y) => y * width + width - 1 - x],
        };
        const wanted = await reference();
        const isSame = {};
        for (const [title, [w, h, options, at]] of Object.entries(cases)) {
          isSame[title] = same(await encodeWorker(async (encoder, i) => {
            const frame = make(store(i, w, h, at), w, h, options);
            await encoder.addFrame(frame);
            frame.close();
          }), wanted);
        }
        return isSame;
      });
      if (!result) return t.skip(`${name} has no VideoFrame that can be turned`);
      assert.deepEqual(result, { "rotation 90": true, "rotation 180": true, "rotation 270": true, flip: true });
    });

    pageTest("transparent parts of anything drawn are blended with black", hasFfmpeg ? async (page, t) => {
      const alphas = [0, 0.02, 0.25, 0.5, 0.75, 0.98, 1];
      const colors = [[228, 62, 62], [30, 200, 255]];
      const files = await page.evaluate(async ({ alphas, colors }) => {
        const { width, height } = scene;
        // Every kind of source shows a white frame first, which must not shine through the second one.
        const paint2d = (context, isWhite) => {
          context.clearRect(0, 0, width, height);
          if (isWhite) {
            context.fillStyle = "#fff";
            return context.fillRect(0, 0, width, height);
          }
          alphas.forEach((alpha, i) => colors.forEach((color, row) => {
            context.fillStyle = `rgba(${color}, ${alpha})`;
            context.fillRect(i * 40, row * 90, 40, 90);
          }));
        };
        const paintGl = (gl, isWhite) => {
          const fill = (x, y, w, h, color, alpha) => {
            gl.scissor(x, y, w, h);
            gl.clearColor(...color.map(value => (value / 255) * (gl.getContextAttributes().premultipliedAlpha ? alpha : 1)), alpha);
            gl.clear(gl.COLOR_BUFFER_BIT);
          };
          gl.enable(gl.SCISSOR_TEST);
          fill(0, 0, width, height, isWhite ? [255, 255, 255] : [0, 0, 0], isWhite ? 1 : 0);
          if (!isWhite) alphas.forEach((alpha, i) => colors.forEach((color, row) => fill(i * 40, (1 - row) * 90, 40, 90, color, alpha)));
        };
        const raw = isWhite => {
          const data = new Uint8ClampedArray(width * height * 4);
          for (let i = 0; i < width * height; ++i) {
            const column = Math.floor((i % width) / 40);
            data.set(isWhite ? [255, 255, 255, 255] : [...colors[i < width * 90 ? 0 : 1], Math.round((alphas[column] ?? 0) * 255)], i * 4);
          }
          return data;
        };
        const canvasSource = (kind, type, attributes) => {
          if (kind === "offscreen" && typeof OffscreenCanvas === "undefined") return;
          const canvas = createCanvas(kind);
          const context = canvas.getContext(type, attributes);
          return context && (isWhite => { (type === "2d" ? paint2d : paintGl)(context, isWhite); return canvas; });
        };
        const canvases = {
          "2d": canvasSource("dom", "2d"),
          "2d, willReadFrequently": canvasSource("dom", "2d", { willReadFrequently: true }),
          "2d, offscreen": canvasSource("offscreen", "2d"),
          webgl: canvasSource("dom", "webgl"),
          "webgl, not premultiplied": canvasSource("dom", "webgl", { premultipliedAlpha: false }),
        };
        const others = {
          "ImageBitmap of a canvas": isWhite => createImageBitmap(canvases["2d"](isWhite)),
          "ImageBitmap of ImageData": isWhite => createImageBitmap(new ImageData(raw(isWhite), width, height)),
          "ImageBitmap, not premultiplied": isWhite => createImageBitmap(new ImageData(raw(isWhite), width, height), { premultiplyAlpha: "none" }),
        };
        if (typeof VideoFrame !== "undefined") {
          others["VideoFrame of a canvas"] = isWhite => new VideoFrame(canvases["2d"](isWhite), { timestamp: 0 });
          others["VideoFrame of RGBA"] = isWhite => new VideoFrame(raw(isWhite), { format: "RGBA", codedWidth: width, codedHeight: height, timestamp: 0 });
        }
        const settings = { frames: 2, groupOfPictures: 1, workers: 1 };
        const result = {};
        for (const [title, source] of Object.entries(canvases)) {
          if (!source) continue;
          result[`${title}, sync`] = toBase64(await encodeSync((encoder, i) => encoder.addFrameCanvas(source(!i)), { frames: 2, groupOfPictures: 1 }));
          result[`${title}, worker`] = toBase64(await encodeWorker((encoder, i) => encoder.addFrame(source(!i)), settings));
        }
        for (const [title, source] of Object.entries(others)) {
          result[title] = toBase64(await encodeWorker(async (encoder, i) => {
            const image = await source(!i);
            await encoder.addFrame(image);
            image.close();
          }, settings));
        }
        return result;
      }, { alphas, colors });
      // These browsers ignore the alpha of these sources, or get it wrong, whenever they draw them.
      const known = { firefox: ["VideoFrame of RGBA"], webkit: ["ImageBitmap, not premultiplied"] }[name] ?? (isSoftware ? ["VideoFrame of a canvas"] : []);
      const wrong = [];
      let largest = 0;
      for (const [title, file] of Object.entries(files)) {
        const frame = decode(save(Buffer.from(file, "base64")), 320, 180)[1];
        const errors = alphas.flatMap((alpha, i) => colors.map((color, row) => {
          const wanted = rgbToYuv(color.map(value => value * alpha), "bt709");
          return Math.max(...pixelAt(frame, 320, 180, i * 40 + 20, row * 90 + 45).map((value, plane) => Math.abs(value - wanted[plane])));
        }));
        if (known.includes(title)) {
          t.diagnostic(`${title}: off by up to ${Math.max(...errors).toFixed(0)}, which is how ${name} draws it`);
        } else {
          largest = Math.max(largest, ...errors);
          if (errors.some(error => error > 2.5)) wrong.push(`${title}: off by ${errors.map(error => error.toFixed(1))}`);
        }
      }
      t.diagnostic(`${Object.keys(files).length} sources, largest error ${largest.toFixed(1)} of 255`);
      assert.deepEqual(wrong, []);
    } : (_, t) => t.skip("ffmpeg and ffprobe are not on the PATH"));

    sourceTest("2D canvases that are opaque or live on the CPU", async () => {
      const wanted = await reference();
      const result = {};
      for (const attributes of [{ alpha: false }, { willReadFrequently: true }, { alpha: false, willReadFrequently: true }]) {
        const canvas = createCanvas("dom");
        const context = canvas.getContext("2d", attributes);
        const title = JSON.stringify(attributes);
        result[`${title}, sync`] = same(await encodeSync((encoder, i) => { paint["2d"](context, i); encoder.addFrameCanvas(canvas); }), wanted);
        result[`${title}, worker`] = same(await encodeWorker((encoder, i) => { paint["2d"](context, i); return encoder.addFrame(canvas); }), wanted);
      }
      return result;
    });

    pageTest("sources of the wrong size are refused", async page => {
      const messages = await page.evaluate(async () => {
        const encoder = Object.assign(await HME.createH264MP4Encoder(), { width: 320, height: 180 });
        encoder.initialize();
        const parallel = await HME.createH264MP4WorkerEncoder({ width: 320, height: 180, workers: 1 });
        const small = createCanvas("dom", 300, 180);
        small.getContext("2d").fillRect(0, 0, 9, 9);
        const messageOf = async use => { try { await use(); return "accepted"; } catch (error) { return `${error.name}: ${error.message}`; } };
        const result = [
          await messageOf(() => encoder.addFrameCanvas(small)),
          await messageOf(() => parallel.addFrame(small)),
          await messageOf(async () => parallel.addFrame(await createImageBitmap(small))),
          await messageOf(() => parallel.addFrame(new ImageData(320, 182))),
        ];
        if (typeof VideoFrame !== "undefined") result.push(await messageOf(() => parallel.addFrame(new VideoFrame(small, { timestamp: 0 }))));
        encoder.delete();
        parallel.delete();
        return result;
      });
      const text = (what, size) => `RangeError: The ${what} is ${size}, but the video is 320x180`;
      const wanted = [text("canvas", "300x180"), text("canvas", "300x180"), text("ImageBitmap", "300x180"), text("ImageData", "320x182"), text("VideoFrame", "300x180")];
      assert.deepEqual(messages, wanted.slice(0, messages.length));
    });

    for (const [width, height] of [[1280, 720], [640, 360]]) {
      pageTest(`colors in a <video> at ${width}x${height} (issue #14)`, async (page, t) => {
        const results = await page.evaluate(async ({ width, height, colors }) => {
          const canvas = createCanvas("dom", width, height);
          const context = canvas.getContext("2d");
          const [w, h] = [width / 4, height / 3];
          colors.forEach((color, i) => {
            context.fillStyle = `rgb(${color})`;
            context.fillRect((i % 4) * w, Math.floor(i / 4) * h, w, h);
          });
          const points = colors.map((_, i) => [(i % 4) * w + w / 2, Math.floor(i / 4) * h + h / 2]);
          const settings = { width, height, frames: 10, quantizationParameter: 20 };
          const options = { width, height, time: 0.15, points };
          return {
            sync: await playBack(await encodeSync(encoder => encoder.addFrameCanvas(canvas), settings), options),
            worker: await playBack(await encodeWorker(encoder => encoder.addFrame(canvas), settings), options),
          };
        }, { width, height, colors: COLORS });
        for (const [kind, { error, size, duration, pixels }] of Object.entries(results)) {
          if (error) return t.skip(`${name} cannot play H.264 here (${error})`);
          assert.deepEqual(size, [width, height]);
          assert.ok(Math.abs(duration - 10 / 30) < 0.01, `duration ${duration}`);
          const errors = pixels.map((pixel, i) => Math.max(...pixel.map((value, channel) => Math.abs(value - COLORS[i][channel]))));
          t.diagnostic(`${kind}: largest error ${Math.max(...errors)} of 255`);
          assert.ok(errors.every((value, i) => value <= (i ? tolerance : 4)), `${kind}: ${pixels.map((pixel, i) => `${COLORS[i]} became ${pixel}`).join("; ")}`);
        }
      });
    }

    sourceTest("inside Vue's reactive() and a bare Proxy (issue #19)", async () => {
      const { reactive } = await import("/vue/reactivity.esm-browser.prod.js");
      const wanted = await reference();
      const canvas = createCanvas("dom");
      const context = canvas.getContext("2d");
      const wrappers = { "reactive()": encoder => reactive({ encoder }).encoder, "new Proxy": encoder => new Proxy(encoder, {}) };
      const result = {};
      for (const [title, wrap] of Object.entries(wrappers)) {
        const encoder = wrap(await HME.createH264MP4Encoder());
        Object.assign(encoder, { width: scene.width, height: scene.height, quantizationParameter: 12, groupOfPictures: 3 });
        encoder.initialize();
        for (let i = 0; i < scene.frames; ++i) {
          paint["2d"](context, i);
          encoder.addFrameCanvas(canvas);
        }
        encoder.finalize();
        result[`sync in ${title}`] = same(encoder.FS.readFile(encoder.outputFilename), wanted);
        encoder.delete();

        const parallel = wrap(await HME.createH264MP4WorkerEncoder({ width: scene.width, height: scene.height, quantizationParameter: 12, groupOfPictures: 3, workers: 2 }));
        for (let i = 0; i < scene.frames; ++i) {
          paint["2d"](context, i);
          await parallel.addFrame(canvas);
        }
        result[`worker in ${title}`] = same(await parallel.finalize(), wanted);
        parallel.delete();
      }
      return result;
    });

    pageTest("the library inside a worker of the page", async (page, t) => {
      const result = await page.evaluate(async () => {
        if (typeof OffscreenCanvas === "undefined") return { skip: "no OffscreenCanvas" };
        const worker = new Worker("/page/nested.js", { type: "module" });
        const message = await new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => resolve(data);
          worker.onerror = event => reject(new Error(event.message || "The worker did not start"));
        });
        worker.terminate();
        if (message.error) return message;
        const wanted = await reference();
        return { sync: same(message.sync, wanted), worker: same(message.worker, wanted) };
      });
      if (result.skip) return t.skip(result.skip);
      assert.deepEqual(result, { sync: true, worker: true });
    });

    for (const [codec, webCodec] of [["aac", "mp4a.40.2"], ["opus", "opus"]]) {
      pageTest(`${codec} from a WebCodecs AudioEncoder`, async (page, t) => {
        const result = await page.evaluate(async ({ codec, webCodec }) => {
          const config = { codec: webCodec, sampleRate: 48000, numberOfChannels: 2, bitrate: 96000 };
          if (typeof AudioEncoder === "undefined") return { skip: "no AudioEncoder" };
          if (!(await AudioEncoder.isConfigSupported(config)).supported) return { skip: `AudioEncoder has no ${codec}` };
          let chunks = 0;
          const file = await encodeWorker(async (encoder, i) => {
            if (!i) {
              let failure;
              const audio = new AudioEncoder({
                output(chunk, metadata) {
                  if (!chunks++) encoder.addAudioTrack({ codec, sampleRate: 48000, numberOfChannels: 2, description: metadata.decoderConfig.description });
                  encoder.addAudioChunk(chunk);
                },
                error: error => { failure = error; },
              });
              audio.configure(config);
              const samples = Float32Array.from({ length: 48000 * 2 }, (_, at) => Math.sin(((at % 48000) * 2 * Math.PI * 440) / 48000) / 2);
              const data = new AudioData({ format: "f32-planar", sampleRate: 48000, numberOfFrames: 48000, numberOfChannels: 2, timestamp: 0, data: samples });
              audio.encode(data);
              data.close();
              await audio.flush();
              audio.close();
              if (failure) throw failure;
            }
            await encoder.addFrame({ data: expected(i % 8), format: "rgba" });
          }, { frames: 30 });
          const played = await playBack(file, { width: scene.width, height: scene.height, time: 0.5, points: [[40, 30]] });
          return { file: toBase64(file), chunks, played };
        }, { codec, webCodec });
        if (result.skip) return t.skip(result.skip);
        const file = new Uint8Array(Buffer.from(result.file, "base64"));
        assert.equal(audioTrack(file).samples.length, result.chunks);
        assert.ok(result.chunks >= 45);
        assert.equal(videoTrack(file).samples.length, 30);
        if (result.played.error) t.diagnostic(`playback: ${result.played.error}`);
        else assert.ok(Math.abs(result.played.duration - 1) < 0.1, `duration ${result.played.duration}`);
        if (hasFfmpeg) assert.equal(decode(save(file), 320, 180).length, 30);
      });
    }

    webCodecsTests(name, pageTest, isSoftware);
    webGpuTests(pageTest);

    describe("a strict Content-Security-Policy", () => {
      let page;
      before(async () => { page = await open("/page/csp.html", true); });
      after(() => page.close());
      const encode = (worker, backend) => page.evaluate(async ([worker, backend]) => {
        const frame = { data: new Uint8Array(320 * 180 * 4).fill(90), format: "rgba" };
        const attempt = (async () => {
          const encoder = await HME.createH264MP4WorkerEncoder({ width: 320, height: 180, workers: 2, worker, backend });
          await encoder.addFrame(frame);
          const { length } = await encoder.finalize();
          encoder.delete();
          return length;
        })();
        const late = new Promise(resolve => setTimeout(resolve, 60000, "never settled"));
        return Promise.race([attempt, late]).catch(error => error.message);
      }, [worker, backend]);

      test("the default worker fails with advice", async () => assert.match(String(await encode()), /host h264-mp4-encoder\/worker yourself and pass its URL as the worker option/));
      test("a hosted worker works", async () => assert.ok((await encode("/package/dist/worker.js")) > 500));
      test('the backend "webgpu" works without a hosted worker', async t => {
        if (!(await page.evaluate(async () => !!(await navigator.gpu?.requestAdapter())))) return t.skip("no WebGPU adapter");
        assert.ok((await encode(undefined, "webgpu")) > 500);
      });
      test("the synchronous encoder works", async () => {
        assert.ok(await page.evaluate(async () => {
          const encoder = Object.assign(await HME.createH264MP4Encoder(), { width: 320, height: 180 });
          encoder.initialize();
          encoder.addFrameRgba(new Uint8Array(320 * 180 * 4));
          return encoder.finalize().length;
        }) > 500);
      });
    });
  });
}
