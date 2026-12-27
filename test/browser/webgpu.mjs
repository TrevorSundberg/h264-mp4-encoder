// The backend "webgpu", for the suite that every browser runs. shaders.test.mjs compares its pixels.
import assert from "node:assert/strict";
import { decode, hasFfmpeg, probe, psnr, save } from "../support/ffmpeg.mjs";
import { audioTrack, nalUnits, videoTrack } from "../support/mp4.mjs";

const bytes = base64 => new Uint8Array(Buffer.from(base64, "base64"));

/** Defines helpers in the page. */
const definePage = () => {
  window.settles = promise => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The promise never settled")), 20000); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  };
  window.open = settings => HME.createH264MP4WorkerEncoder({ width: scene.width, height: scene.height, backend: "webgpu", quantizationParameter: 20, groupOfPictures: 5, ...settings });
  /** Encodes `frames` frames that `make(i)` returns, and checks what every encoder of this kind says about itself. */
  window.encode = async (make, { frames = scene.frames, durations = [], ...settings } = {}) => {
    const encoder = await settles(open(settings));
    try {
      if (encoder.backend !== "webgpu" || encoder.workers !== 0) throw new Error(`${encoder.backend} with ${encoder.workers} workers`);
      for (let i = 0; i < frames; ++i) await settles(encoder.addFrame(await make(i), { duration: durations[i] }));
      return await settles(encoder.finalize());
    } finally {
      encoder.delete();
    }
  };
  window.raw = i => ({ data: expected(i), format: "rgba" });
  window.messageOf = promise => settles(promise).then(() => "no error", error => error.message);
  /** Counts the calls of a method until the returned function is called, which returns the count. */
  window.count = (prototype, name) => {
    const original = prototype[name];
    let calls = 0;
    prototype[name] = function (...parameters) { ++calls; return original.apply(this, parameters); };
    return () => { prototype[name] = original; return calls; };
  };
};

export function webGpuTests(pageTest) {
  /** Runs `body` in the page, unless there is no graphics card for it. */
  const gpuTest = (title, body, check, argument) => pageTest(`backend "webgpu": ${title}`, async (page, t) => {
    await page.evaluate(definePage);
    const reason = await page.evaluate(async () => {
      await import("/package/dist/h264-mp4-encoder.webgpu.min.js");
      const adapter = await navigator.gpu?.requestAdapter();
      return !adapter ? "no WebGPU adapter" : adapter.info.isFallbackAdapter ? "only a software adapter" : undefined;
    });
    if (reason) return t.skip(reason);
    await check(await page.evaluate(body, argument), t);
  });

  gpuTest("all sources give the same file, also mixed", async () => {
    const { width, height } = scene;
    const [flat, deep] = [createCanvas("dom"), createCanvas("offscreen")];
    const contexts = { "2d": flat.getContext("2d"), webgl2: deep.getContext("webgl2") };
    const drawn = (type, i) => { paint[type](contexts[type], i); return contexts[type].canvas; };
    const { toYuv } = await import("/page/gpu.js");
    const i420 = i => toYuv(expected(i), width, height);
    const sources = {
      rgba: raw,
      "2D canvas": i => drawn("2d", i),
      "offscreen WebGL canvas": i => drawn("webgl2", i),
      bgra: i => {
        const data = expected(i);
        for (let at = 0; at < data.length; at += 4) [data[at], data[at + 2]] = [data[at + 2], data[at]];
        return { data, format: "bgra" };
      },
      i420: i => ({ data: i420(i), format: "i420" }),
      nv12: i => {
        const planes = i420(i);
        const pixels = width * height;
        const data = planes.slice();
        for (let at = 0; at < pixels / 4; ++at) data.set([planes[pixels + at], planes[pixels * 1.25 + at]], pixels + at * 2);
        return { data, format: "nv12" };
      },
      ImageData: i => new ImageData(expected(i), width, height),
      ImageBitmap: i => createImageBitmap(new ImageData(expected(i), width, height)),
      VideoFrame: i => new VideoFrame(drawn("2d", i), { timestamp: 0 }),
    };
    const wanted = await encode(raw);
    const result = {};
    for (const [name, make] of Object.entries(sources)) result[name] = same(await encode(make), wanted);
    const all = Object.values(sources);
    result.mixed = same(await encode(i => all[i % all.length](i % scene.frames), { frames: 18 }), await encode(i => raw(i % scene.frames), { frames: 18 }));
    return { ...result, file: toBase64(wanted) };
  }, ({ file, ...result }) => {
    assert.deepEqual(result, Object.fromEntries(Object.keys(result).map(name => [name, true])));
    assert.equal(Object.keys(result).length, 10);
    if (hasFfmpeg) assert.equal(decode(save(bytes(file)), 320, 180).length, 8);
  });

  gpuTest("a canvas can be redrawn right after addFrame, without waiting", async () => {
    const canvas = createCanvas("dom");
    const context = canvas.getContext("2d");
    const encoder = await open({ groupOfPictures: 0 });
    const pending = [];
    for (let i = 0; i < 20; ++i) {
      paint["2d"](context, i % scene.frames);
      pending.push(encoder.addFrame(canvas));
      context.fillStyle = "red";
      context.fillRect(0, 0, 320, 180);
    }
    await settles(Promise.all(pending));
    const file = await settles(encoder.finalize());
    encoder.delete();
    return same(file, await encode(i => raw(i % scene.frames), { frames: 20, groupOfPictures: 0 }));
  }, isSame => assert.equal(isSame, true));

  gpuTest("drawn sources are blended with black, and raw pixels ignore alpha", async () => {
    const { width, height } = scene;
    const pixels = alpha => new ImageData(Uint8ClampedArray.from({ length: width * height * 4 }, (_, at) => (at % 4 < 3 ? 200 : alpha)), width, height);
    const transparent = createCanvas("dom");
    transparent.getContext("2d").putImageData(pixels(128), 0, 0);
    const first = async source => encode(() => source, { frames: 1 });
    const [opaque, dark] = [await first(pixels(255)), await first({ data: new Uint8Array(width * height * 4).fill(100), format: "rgba" })];
    return {
      "canvas": same(await first(transparent), dark),
      "ImageBitmap": same(await first(await createImageBitmap(transparent)), dark),
      "VideoFrame": same(await first(new VideoFrame(transparent, { timestamp: 0 })), dark),
      "ImageData": same(await first(pixels(128)), opaque),
      "raw pixels": same(await first({ data: pixels(0).data, format: "rgba" }), opaque),
    };
  }, result => assert.deepEqual(result, { canvas: true, ImageBitmap: true, VideoFrame: true, ImageData: true, "raw pixels": true }));

  gpuTest("sizes that are not whole macroblocks, in all raw formats", async () => {
    const result = [];
    const { toYuv } = await import("/page/gpu.js");
    for (const [width, height] of [[2, 2], [16, 16], [18, 34], [98, 50], [322, 182], [1366, 768]]) {
      const pixels = i => Uint8Array.from({ length: width * height * 4 }, (_, at) => {
        const [x, y] = [(at >> 2) % width, Math.floor(at / 4 / width)];
        return 128 + 90 * Math.sin((x + i * 3) / 17 + (at & 3)) * Math.cos((y - i * 2) / 13);
      });
      const planes = i => toYuv(pixels(i), width, height);
      const files = [await encode(i => ({ data: planes(i), format: "i420" }), { width, height, frames: 7 }), await encode(i => ({ data: pixels(i), format: "rgba" }), { width, height, frames: 7 })];
      result.push({ width, height, isSame: same(...files), file: toBase64(files[0]), source: toBase64(planes(6)) });
    }
    return result;
  }, result => {
    for (const { width, height, isSame, file, source } of result) {
      assert.ok(isSame, `${width}x${height}: RGBA and I420 differ`);
      if (!hasFfmpeg) continue;
      const path = save(bytes(file));
      const [stream] = probe(path).streams;
      assert.deepEqual([stream.width, stream.height, stream.nb_frames], [width, height, "7"]);
      const quality = psnr(decode(path, width, height)[6], Buffer.from(source, "base64"));
      assert.ok(quality > 34, `${width}x${height}: ${quality.toFixed(1)} dB`);
    }
  });

  gpuTest("key frames, durations, audio and pieces for onData", async () => {
    const withKeys = async groupOfPictures => toBase64(await encode(i => raw(i % scene.frames), { frames: 45, groupOfPictures }));
    const durations = [0.5, 0.1, undefined, 0.25];
    const pieces = [];
    const encoder = await open({ onData: piece => pieces.push(piece) });
    encoder.addAudioTrack({ codec: "aac", sampleRate: 48000, numberOfChannels: 2 });
    for (let i = 0; i < 12; ++i) {
      await encoder.addFrame(raw(i % scene.frames));
      encoder.addAudioChunk(new Uint8Array(50).fill(i));
    }
    const rest = await encoder.finalize();
    encoder.delete();
    return {
      keys: { 0: await withKeys(0), 1: await withKeys(1), 20: await withKeys(undefined), 7: await withKeys(7) },
      whole: toBase64(await encode(i => raw(i % scene.frames), { frames: 12 })),
      timed: toBase64(await encode(raw, { frames: 4, durations, frameRate: 25 })),
      pieces: pieces.map(toBase64), rest: rest.length,
    };
  }, ({ keys, whole, timed, pieces, rest }) => {
    for (const [group, file] of Object.entries(keys)) {
      const { samples } = videoTrack(bytes(file));
      assert.equal(samples.length, 45);
      samples.forEach(({ isKey, data }, i) => {
        assert.equal(isKey, +group ? i % +group === 0 : i === 0, `group ${group}, frame ${i}`);
        assert.deepEqual(nalUnits(data).map(({ type }) => type), [isKey ? 5 : 1]);
      });
      if (hasFfmpeg) assert.equal(decode(save(bytes(file)), 320, 180).length, 45);
    }
    const track = videoTrack(bytes(timed));
    [0.5, 0.1, 0.04, 0.25].forEach((seconds, i) => assert.ok(Math.abs(track.samples[i].duration / track.timescale - seconds) < 0.001));
    assert.equal(rest, 0);
    assert.equal(pieces.length, 4);
    const streamed = Buffer.concat(pieces.map(piece => Buffer.from(piece, "base64")));
    const dataOf = file => videoTrack(file).samples.map(({ data }) => Buffer.from(data));
    assert.deepEqual(dataOf(streamed), dataOf(bytes(whole)));
    assert.deepEqual(audioTrack(streamed).samples.map(({ data }) => data[0]), Array.from({ length: 12 }, (_, i) => i));
  });

  gpuTest("a bitrate is met, may change, and gives the same file again", async () => {
    const noisy = i => {
      const data = expected(i % scene.frames);
      for (let at = 0, state = i + 1; at < data.length; at += 4) data[at] ^= (state = (state * 48271) % 2147483647) & 31;
      return { data, format: "rgba" };
    };
    const encoder = await open({ kbps: 500, groupOfPictures: 20 });
    for (let i = 0; i < 200; ++i) {
      if (i === 100) encoder.kbps = 1500;
      await encoder.addFrame(noisy(i));
    }
    const changing = toBase64(await encoder.finalize());
    encoder.delete();
    const [once, again] = [await encode(noisy, { kbps: 800, frames: 100, groupOfPictures: 20 }), await encode(noisy, { kbps: 800, frames: 100, groupOfPictures: 20 })];
    return { changing, once: toBase64(once), isSame: same(once, again) };
  }, ({ changing, once, isSame }) => {
    assert.ok(isSame, "The same settings gave different files");
    const rate = (file, from, to) => (videoTrack(bytes(file)).samples.slice(from, to).reduce((sum, { data }) => sum + data.length, 0) * 8 * 30) / (to - from) / 1000;
    // Whole groups, as key frames are much larger.
    for (const [file, from, to, kbps] of [[once, 0, 100, 800], [changing, 0, 100, 500], [changing, 120, 200, 1500]]) {
      assert.ok(Math.abs(rate(file, from, to) / kbps - 1) < 0.1, `${rate(file, from, to).toFixed(0)} instead of ${kbps} kbps`);
    }
  });

  gpuTest("encoders share one device and their shaders, and free their memory", async () => {
    const wanted = await encode(raw);
    const other = await encode(i => ({ data: new Uint8Array(200 * 100 * 4).fill(i * 9), format: "rgba" }), { width: 200, height: 100 });
    // From here on, everything is compiled.
    const [devices, pipelines, created, destroyed] = [[GPUAdapter, "requestDevice"], [GPUDevice, "createComputePipelineAsync"], [GPUDevice, "createBuffer"], [GPUBuffer, "destroy"]].map(([type, name]) => count(type.prototype, name));
    const files = await Promise.all([
      encode(raw), encode(raw), encode(raw), encode(i => ({ data: new Uint8Array(200 * 100 * 4).fill(i * 9), format: "rgba" }), { width: 200, height: 100 }),
      HME.createH264MP4WorkerEncoder({ width: 320, height: 180, workers: 2 }).then(async encoder => {
        for (let i = 0; i < 8; ++i) await encoder.addFrame(raw(i));
        await encoder.finalize();
        encoder.delete();
      }),
    ]);
    const abandoned = await open();
    const pending = messageOf(abandoned.addFrame(raw(0)));
    abandoned.delete();
    return {
      same: files.slice(0, 3).every(file => same(file, wanted)) && same(files[3], other),
      abandoned: await pending, devices: devices(), pipelines: pipelines(), leaked: created() - destroyed(),
    };
  }, result => assert.deepEqual(result, { same: true, abandoned: result.abandoned, devices: 0, pipelines: 0, leaked: 0 }));

  gpuTest("losing the graphics card rejects everything, and the next encoder works", async () => {
    let device;
    const { requestDevice } = GPUAdapter.prototype;
    GPUAdapter.prototype.requestDevice = async function (...parameters) { return (device = await requestDevice.apply(this, parameters)); };
    const wanted = await encode(raw);
    const result = {};
    for (const when of ["with frames on their way", "between two frames", "before finalize"]) {
      const encoder = await open();
      const bystander = await open();
      await encoder.addFrame(raw(0));
      await bystander.addFrame(raw(0));
      const pending = [];
      if (when === "with frames on their way") for (let i = 1; i < 6; ++i) pending.push(messageOf(encoder.addFrame(raw(i))));
      device.destroy();
      if (when === "between two frames") await new Promise(resolve => setTimeout(resolve, 100));
      if (when !== "before finalize") pending.push(messageOf(encoder.addFrame(raw(6))));
      const files = [encoder, bystander].map(each => settles(each.finalize()).then(toBase64, error => error.message));
      result[when] = { frames: await Promise.all(pending), files: await Promise.all(files) };
      encoder.delete();
      bystander.delete();
      result[`${when}, afterwards`] = same(await encode(raw), wanted);
    }
    return result;
  }, result => {
    for (const [name, value] of Object.entries(result)) {
      if (name.endsWith("afterwards")) {
        assert.equal(value, true, name);
        continue;
      }
      const isLost = text => /^The graphics card was lost/.test(text);
      const { frames, files: [file, other] } = value;
      assert.ok(frames.every(text => isLost(text) || text === "no error"), `${name}: ${frames.join(" | ")}`);
      // Never a file without the frames that were lost. The other encoder only had one, which may have been done.
      if (frames.length) assert.ok(isLost(file), `${name}: ${file.slice(0, 100)}`);
      for (const text of [file, other]) assert.ok(isLost(text) || videoTrack(bytes(text)).samples.length === 1, `${name}: ${text.slice(0, 100)}`);
    }
  });

  gpuTest("a graphics card that refuses commands or is out of memory", async () => {
    const result = {};
    const broken = async (name, prototype, method, replacement, act) => {
      const original = prototype[method];
      prototype[method] = replacement(original);
      result[name] = await act().finally(() => { prototype[method] = original; });
    };
    const attempt = async () => {
      const encoder = await open();
      const messages = [await messageOf(encoder.addFrame(raw(0)).then(() => encoder.finalize()))];
      encoder.delete();
      return messages[0];
    };
    await broken("no device", GPUAdapter.prototype, "requestDevice", () => () => Promise.reject(new Error("no")), () => messageOf(open()));
    await encode(raw);
    await broken("a refused command", GPUComputePassEncoder.prototype, "dispatchWorkgroups", original => function () { return original.call(this, 100000); }, attempt);
    await broken("out of memory", GPUDevice.prototype, "createBuffer", original => function (options) { return original.call(this, { ...options, size: options.label === "motion" ? 2 ** 45 : options.size }); }, () => messageOf(open()));
    result.afterwards = (await encode(raw)).length > 500 ? "fine" : "broken";
    return result;
  }, result => {
    assert.equal(result["no device"], 'The backend "webgpu" cannot start: no. Use "wasm" instead.');
    assert.match(result["a refused command"], /^The graphics card refused a command: /);
    assert.match(result["out of memory"], /^The backend "webgpu" cannot start: The graphics card (refused a command: .*|is out of memory)\. Use "wasm" instead\.$/s);
    assert.equal(result.afterwards, "fine");
  });

  gpuTest("wrong frames are refused and do not count", async () => {
    const encoder = await open();
    const closed = await createImageBitmap(new ImageData(320, 180));
    closed.close();
    const messages = [];
    for (let i = 0; i < 8; ++i) {
      for (const wrong of [createCanvas("dom", 100, 100), { data: new Uint8Array(5), format: "rgba" }, { data: new Uint8Array(5), format: "rgb" }, closed]) messages.push(await messageOf(encoder.addFrame(wrong)));
      await encoder.addFrame(raw(i));
    }
    const file = await encoder.finalize();
    messages.push(await messageOf(encoder.addFrame(raw(0))));
    encoder.delete();
    return { messages: [...new Set(messages)], isSame: same(file, await encode(raw)), tooLarge: await messageOf(open({ width: 8176, height: 8176 })) };
  }, ({ messages, isSame, tooLarge }) => {
    assert.equal(isSame, true);
    assert.equal(messages.length, 5);
    assert.ok(!messages.includes("no error"), messages.join(" | "));
    assert.match(tooLarge, /^The backend "webgpu" cannot start: 8176x8176 is too large for (this graphics card|WebGPU)\. Use "wasm" instead\.$/);
  });

  // Every way to load the library and this backend. /latest/ redirects, as unpkg does with a version like @2.
  const WEBGPU = "/package/dist/h264-mp4-encoder.webgpu.min.js";
  const LATEST = "/latest/dist/h264-mp4-encoder.min.js";
  const loaded = {
    "ES modules": { modules: ["/package/dist/index.mjs", WEBGPU] },
    "ES modules, redirected": { modules: ["/latest/dist/index.mjs", "/latest/dist/h264-mp4-encoder.webgpu.min.js"] },
    "the slim module": { modules: ["/package/dist/slim.mjs", WEBGPU] },
    "two scripts": { scripts: ["/package/dist/h264-mp4-encoder.min.js", WEBGPU] },
    "two scripts, redirected and the other way around": { scripts: ["/latest/dist/h264-mp4-encoder.webgpu.min.js", LATEST] },
    "the path of version 1 and the second script": { scripts: ["/package/embuild/dist/h264-mp4-encoder.web.js", WEBGPU] },
    "only the ES module": { modules: ["/latest/dist/index.mjs"], isMissing: true },
    "only the first script": { scripts: [LATEST], isMissing: true },
  };
  for (const [name, { modules = [], scripts = [], isMissing }] of Object.entries(loaded)) {
    pageTest(`backend "webgpu" with ${name}`, async page => {
      await page.evaluate(definePage);
      const result = await page.evaluate(async ([library, webGpu]) => {
        if (library) window.HME = await import(library);
        const run = async backend => {
          const encoder = await HME.createH264MP4WorkerEncoder({ width: 64, height: 48, backend });
          await encoder.addFrame({ data: new Uint8Array(64 * 48 * 4).fill(90), format: "rgba" });
          const { length } = await encoder.finalize();
          encoder.delete();
          return length;
        };
        const usual = await settles(run(undefined));
        if (webGpu) await import(webGpu); // Also works later, when somebody picks it.
        const result = await settles(run("webgpu")).catch(error => error.message);
        return { usual, result, hasApi: !!navigator.gpu, hasGpu: !!(await navigator.gpu?.requestAdapter()) };
      }, modules);
      assert.ok(result.usual > 500);
      if (!result.hasApi) assert.match(result.result, /^There is no WebGPU here\./);
      else if (isMissing) assert.match(result.result, /^The backend "webgpu" is a separate file\. Add import "h264-mp4-encoder\/webgpu", or a <script> with dist\/h264-mp4-encoder\.webgpu\.min\.js of version \d+\.\d+\.\d+\.$/);
      else if (result.hasGpu) assert.ok(result.result > 500, result.result);
      else assert.match(result.result, /cannot start: the browser found no graphics card/);
    }, scripts.length ? `/page/script.html?${scripts.map(src => `src=${src}`).join("&")}` : "/page/empty.html");
  }
}
