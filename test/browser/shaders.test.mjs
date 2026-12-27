// The shaders of the backend "webgpu", without the package around them: ffmpeg, an independent
// decoder, must show exactly the pixels that the encoder predicts the next frame from.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { build } from "esbuild";
import { launch } from "../support/browsers.mjs";
import { decode, needsFfmpeg, probe, psnr, save } from "../support/ffmpeg.mjs";
import { packageRoot, repository } from "../support/package.mjs";
import { serve } from "../support/server.mjs";

const { outputFiles } = await build({
  stdin: {
    contents: 'export * from "./src/webgpu/encoder.ts"; export * from "./src/webgpu/device.ts"; export * from "./src/container.ts"; export * from "./src/native.ts";',
    resolveDir: repository,
  },
  bundle: true, write: false, format: "iife", globalName: "GPU", target: "es2022", loader: { ".wasm": "binary" },
});

/** Runs in the page. */
const install = () => {
  const { width, height } = scene;
  /** Integer arithmetic of native/hme_color.c, on the RGBA of an opaque frame. */
  window.toI420 = (rgba, w, h) => {
    const out = new Uint8Array(w * h * 1.5);
    const dot = (at, row) => rgba[at] * row[0] + rgba[at + 1] * row[1] + rgba[at + 2] * row[2];
    for (let i = 0; i < w * h; ++i) out[i] = (dot(i * 4, [5983, 20127, 2032]) + (16 << 15) + (1 << 14)) >> 15;
    [[-3298, -11094, 14392], [14392, -13072, -1320]].forEach((row, plane) => {
      for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
          const at = (y * w + x) * 4;
          const sum = dot(at, row) + dot(at + 4, row) + dot(at + w * 4, row) + dot(at + w * 4 + 4, row);
          out[w * h + (plane * w * h) / 4 + ((y / 2) * w) / 2 + x / 2] = (sum + (128 << 17) + (1 << 16)) >> 17;
        }
      }
    });
    return out;
  };
  /** Texture that moves, with noise in a corner that no prediction can guess. */
  window.moving = (w, h, i, noise = 0.2) => {
    const data = new Uint8Array(w * h * 1.5);
    let state = i * 7919 + 1;
    const random = () => (state = (state * 48271) % 2147483647) & 255;
    const plane = (at, pw, ph, scale) => {
      for (let y = 0; y < ph; ++y) {
        for (let x = 0; x < pw; ++x) {
          const [px, py] = [x * scale + i * 2.75, y * scale - i * 1.25];
          data[at + y * pw + x] = x < pw * noise && y < ph * noise ? random() : 128 + 50 * Math.sin(px / 9) + 40 * Math.sin(py / 7 + px / 31) + 20 * Math.sin((px * py) / 400);
        }
      }
    };
    plane(0, w, h, 1);
    plane(w * h, w / 2, h / 2, 2);
    plane(w * h * 1.25, w / 2, h / 2, 2);
    return data;
  };
  window.encodeGpu = async (frames, settings = {}, { inFlight = 1, recon = false, mp4 = false } = {}) => {
    const all = { width, height, quantizationParameter: 24, groupOfPictures: 5, colorSpace: "bt709", frameRate: 30, ...settings };
    const encoder = await GPU.createShaderEncoder(await GPU.openDevice(), all.width, all.height, all);
    try {
      const pending = [];
      const recons = [];
      for (const frame of frames) {
        const source = typeof frame === "function" ? frame() : frame;
        pending.push(encoder.encode(source instanceof Uint8Array ? { bytes: source, format: "i420" } : source, () => all.quantizationParameter));
        if (pending.length >= inFlight) await pending.at(-inFlight);
        if (recon) recons.push(await encoder.reconstruction());
      }
      const units = await Promise.all(pending);
      const { sps, pps } = encoder.parameterSets;
      if (mp4) {
        const container = GPU.createContainer(await GPU.instantiate(await GPU.loadModule()), all);
        container.setVideo(sps, pps);
        for (const { data, isKey } of units) container.addVideo(data, isKey, undefined);
        return { file: container.finish(), keys: units.map(unit => unit.isKey) };
      }
      const parts = units.flatMap(({ data, isKey }) => [...(isKey ? [sps, pps] : []), data.subarray(4)]).flatMap(nal => [new Uint8Array([0, 0, 0, 1]), nal]);
      return { file: new Uint8Array(await new Blob(parts).arrayBuffer()), recons };
    } finally {
      encoder.destroy();
    }
  };
  window.moves = (w, h, count, noise) => Array.from({ length: count }, (_, i) => moving(w, h, i, noise));
  /** Moves only in a square that wanders over a still picture, and not at all in every third frame. */
  window.wanders = (w, h, count) => Array.from({ length: count }, (_, i) => {
    const step = i - (i % 3 === 2);
    const data = moving(w, h, 0);
    const change = moving(w, h, step + 1);
    for (let y = 0; y < h * 1.5; ++y) {
      for (let x = 0; x < w; ++x) {
        const [column, row] = y < h ? [x, y] : [(x % (w / 2)) * 2, ((y - h) * 4 + (x < w / 2 ? 0 : 2)) % h];
        if (column >= step * 9 && column < step * 9 + 50 && row >= step * 5 && row < step * 5 + 50) data[y * w + x] = change[y * w + x];
      }
    }
    return data;
  });
};

/** A frame of whole macroblocks, cut to its real size. */
function crop(frame, width, height) {
  const [w, h] = [Math.ceil(width / 16) * 16, Math.ceil(height / 16) * 16];
  const rows = [];
  let at = 0;
  for (const half of [1, 2, 2]) {
    for (let y = 0; y < height / half; ++y) rows.push(frame.subarray(at + (y * w) / half, at + (y * w + width) / half));
    at += (w * h) / half / half;
  }
  return Buffer.concat(rows);
}

const browser = await launch("chrome");
const isMissing = typeof browser === "string";
const server = isMissing ? undefined : await serve({ "/package/": packageRoot, "/page/": join(repository, "test", "browser", "page") });
const page = await (isMissing ? undefined : browser.newPage());
await page?.goto(`${server.origin}/page/index.html`);
await page?.waitForFunction(() => window.ready);
const hasGpu = await page?.evaluate(async () => !!(await navigator.gpu?.requestAdapter()));

describe("shaders", { timeout: 300000, skip: isMissing ? browser : !hasGpu && "There is no WebGPU" }, () => {
  after(async () => {
    await browser.close();
    server.close();
  });
  const errors = [];
  if (hasGpu) {
    page.on("pageerror", error => errors.push(String(error)));
    page.on("console", message => ["error", "warning"].includes(message.type()) && errors.push(message.text()));
  }
  const ready = hasGpu ? page.addScriptTag({ content: outputFiles[0].text }).then(() => page.evaluate(install)) : undefined;
  const gpuTest = (title, options, run) => test(title, options, async () => {
    await ready;
    errors.length = 0;
    await run();
    assert.deepEqual(errors, []);
  });

  for (const [width, height, quantizationParameter, least] of [[320, 180, 24, 36], [320, 180, 10, 42], [320, 180, 51, 15], [34, 50, 30, 30], [16, 16, 24, 30], [2, 2, 30, 20], [1282, 98, 33, 28]]) {
    gpuTest(`ffmpeg shows what the encoder expects at ${width}x${height} with a quantizer of ${quantizationParameter}`, needsFfmpeg, async () => {
      const { file, recons, sources } = await page.evaluate(async ([w, h, qp]) => {
        const frames = moves(w, h, 12);
        const result = await encodeGpu(frames, { width: w, height: h, quantizationParameter: qp }, { recon: true });
        return { file: toBase64(result.file), recons: result.recons.map(toBase64), sources: frames.map(toBase64) };
      }, [width, height, quantizationParameter]);
      const frames = decode(save(Buffer.from(file, "base64"), "h264"), width, height);
      assert.equal(frames.length, 12);
      frames.forEach((frame, i) => {
        assert.ok(crop(Buffer.from(recons[i], "base64"), width, height).equals(frame), `frame ${i} differs`);
        const quality = psnr(frame, Buffer.from(sources[i], "base64"));
        assert.ok(quality > least, `frame ${i} has ${quality.toFixed(1)} dB`);
      });
    });
  }

  gpuTest("only what changes is searched, and the rest takes almost no bits", needsFfmpeg, async () => {
    const { file, sizes, recons } = await page.evaluate(async () => {
      const frames = wanders(320, 180, 12);
      const settings = { width: 320, height: 180, groupOfPictures: 0 };
      const { file, recons } = await encodeGpu(frames, settings, { recon: true });
      const upTo = async count => (await encodeGpu(frames.slice(0, count), settings)).file.length;
      return { file: toBase64(file), sizes: [await upTo(1), await upTo(8), await upTo(9)], recons: recons.map(toBase64) };
    });
    const [key, before, after] = sizes;
    assert.ok(after - before < key / 50, `a frame without changes takes ${after - before} bytes, and the first one ${key}`);
    decode(save(Buffer.from(file, "base64"), "h264"), 320, 180).forEach((frame, i) => assert.ok(crop(Buffer.from(recons[i], "base64"), 320, 180).equals(frame), `frame ${i} differs`));
  });

  gpuTest("frames of noise, which need a second trip to the GPU", needsFfmpeg, async () => {
    const { file, recons } = await page.evaluate(async () => {
      const result = await encodeGpu(moves(320, 180, 4, 1), { quantizationParameter: 10 }, { recon: true });
      return { file: toBase64(result.file), recons: result.recons.map(toBase64) };
    });
    assert.ok(file.length > 4 * 320 * 180);
    decode(save(Buffer.from(file, "base64"), "h264"), 320, 180).forEach((frame, i) => assert.ok(crop(Buffer.from(recons[i], "base64"), 320, 180).equals(frame), `frame ${i} differs`));
  });

  gpuTest("every kind of canvas gives the file of the same pixels as I420", {}, async () => {
    const result = await page.evaluate(async () => {
      const count = [...Array(scene.frames).keys()];
      const reference = await encodeGpu(count.map(i => toI420(expected(i), scene.width, scene.height)));
      const files = {};
      for (const kind of ["2d", "webgl", "webgl2"]) {
        for (const where of ["dom", "offscreen"]) {
          const canvas = createCanvas(where);
          const context = canvas.getContext(kind);
          const { file } = await encodeGpu(count.map(i => () => (paint[kind](context, i), canvas)));
          files[`${kind} ${where}`] = same(file, reference.file);
        }
      }
      return files;
    });
    assert.deepEqual(Object.entries(result).filter(([, isSame]) => !isSame), []);
    assert.equal(Object.keys(result).length, 6);
  });

  gpuTest("a canvas in BT.601 gives the file of the same pixels as I420", {}, async () => {
    const isSame = await page.evaluate(async () => {
      const { toYuv } = await import("/page/gpu.js");
      const canvas = createCanvas("dom");
      const context = canvas.getContext("2d");
      const count = [...Array(3).keys()];
      const settings = { colorSpace: "bt601" };
      const reference = await encodeGpu(count.map(i => toYuv(expected(i), scene.width, scene.height, "bt601")), settings);
      return same((await encodeGpu(count.map(i => () => (paint["2d"](context, i), canvas)), settings)).file, reference.file);
    });
    assert.equal(isSame, true);
  });

  gpuTest("transparent canvases are blended with black", {}, async () => {
    const isSame = await page.evaluate(async () => {
      const draw = background => {
        const canvas = createCanvas("dom");
        const context = canvas.getContext("2d");
        if (background) {
          context.fillStyle = background;
          context.fillRect(0, 0, canvas.width, canvas.height);
        }
        context.fillStyle = "rgb(255 0 0 / 0.6)";
        context.fillRect(20, 20, 100, 80);
        return canvas;
      };
      return same((await encodeGpu([draw()])).file, (await encodeGpu([draw("black")])).file);
    });
    assert.equal(isSame, true);
  });

  gpuTest("frames in flight do not change the file", {}, async () => {
    const isSame = await page.evaluate(async () => {
      const frames = moves(scene.width, scene.height, 16);
      return same((await encodeGpu(frames)).file, (await encodeGpu(frames, {}, { inFlight: 5 })).file);
    });
    assert.equal(isSame, true);
  });

  gpuTest("an MP4 of it plays, with the right colors", {}, async () => {
    const { file, keys, played, points } = await page.evaluate(async () => {
      const points = [[40, 20], [120, 20], [200, 20], [280, 20], [300, 160]];
      const canvas = createCanvas("dom");
      const context = canvas.getContext("2d");
      const frames = [...Array(12).keys()].map(i => () => (paint["2d"](context, i % scene.frames), canvas));
      const { file, keys } = await encodeGpu(frames, {}, { mp4: true });
      const pixels = expected(6);
      return {
        file: toBase64(file), keys, played: await playBack(file, { ...scene, time: 6.5 / 30, points }),
        points: points.map(([x, y]) => [...pixels.subarray((y * scene.width + x) * 4, (y * scene.width + x) * 4 + 3)]),
      };
    });
    assert.deepEqual(keys, [...Array(12).keys()].map(i => i % 5 === 0));
    assert.equal(played.error, undefined);
    assert.deepEqual(played.size, [320, 180]);
    played.pixels.forEach((color, i) => color.forEach((value, c) => assert.ok(Math.abs(value - points[i][c]) <= 5, `${color} instead of ${points[i]}`)));
    if (needsFfmpeg.skip) return;
    const path = save(Buffer.from(file, "base64"));
    const [stream] = probe(path).streams;
    assert.deepEqual([stream.profile, stream.width, stream.height, stream.nb_frames], ["Constrained Baseline", 320, 180, "12"]);
    assert.equal(decode(path, 320, 180).length, 12);
  });
});
